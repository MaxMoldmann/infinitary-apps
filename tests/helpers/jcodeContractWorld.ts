import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBundledJcode } from "../../scripts/ensure-bundled-jcode";
import { createJcodeSessionFactory } from "../../src/core/jcode/jcodeSession";
import { BoundsWatcher } from "../../src/core/session/bounds";
import type { ModelSession, SessionFactory } from "../../src/core/session/session";
import { type StubApi, type StubReply, servedByJcodeStub } from "./jcodeStub";
import { manualClock } from "./manualClock";
import { socketScratchDir } from "./scratchDirs";
import type { ContractWorld } from "./sessionContract";

/**
 * Jcode's world for the session contract (`tests/helpers/sessionContract.ts`):
 * the real daemon in a private instance, on a stub OpenAI-compatible
 * provider (`jcodeStub.ts`), with no provider login inherited and telemetry
 * off. Nothing is mocked inside the runtime; the stub provider is local, and
 * the only network access is ensureBundledJcode fetching a missing Jcode
 * release archive before the world starts.
 *
 * The instance home is the world's own, one per case: the seat and its
 * crewmates share that one home and daemon (task 4), so each case's
 * conversations start in Jcode's store fresh and a resume finds the same
 * store its token names. It goes under `/tmp` by its short name because the
 * daemon's own sockets live in it, and a socket's whole path must fit in 104
 * bytes (`socketScratchDir`).
 */

const PROVIDER = "infinitary-stub";
const MODEL = "stub-1";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The model the stub serves, as the daemon's runtime reports it. */
export const JCODE_CONTRACT_MODEL = { provider: PROVIDER, id: MODEL } as const;

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch {
    return [];
  }
}

/** The contract stamps the records under a directory hold. */
function contractEntries(dir: string): Record<string, unknown>[] {
  return filesUnder(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line) as { type?: string; customType?: string; data?: unknown })
    .filter((entry) => entry.type === "custom" && entry.customType === "fm-contract")
    .map((entry) => entry.data as Record<string, unknown>);
}

let vendoredRuntime: Promise<void> | undefined;

/**
 * The contract world runs the runtime the packaged app ships, never the SDK's
 * older bundled fallback: a fresh worktree has no gitignored vendor/jcode tree
 * until postinstall runs, and jcodeBinary would otherwise fall back silently.
 */
function ensureVendoredRuntime(): Promise<void> {
  vendoredRuntime ??= ensureBundledJcode().catch((error: unknown) => {
    vendoredRuntime = undefined;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The Jcode contract world could not prepare the vendored runtime: ${reason}`, {
      cause: error,
    });
  });
  return vendoredRuntime;
}

export async function jcodeContractWorld(api: StubApi): Promise<ContractWorld> {
  await ensureVendoredRuntime();
  const root = socketScratchDir("jcode-contract-");
  const homeDir = join(root, "home");
  const instanceHome = join(root, "instance");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(instanceHome, { recursive: true, mode: 0o700 });
  const writeStubConfig = (home: string): void => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "config.toml"),
      `[provider]
default_provider = "${PROVIDER}"
default_model = "${MODEL}"

[providers.${PROVIDER}]
type = "openai-compatible"
base_url = "${api.url}/v1"
api_key = "stub-key"
requires_api_key = true
model_catalog = false
models = [{ id = "${MODEL}", context_window = 128000, input = ["text"] }]

[tools]
auto_background_timeout_ms = 0
`,
    );
  };
  // One daemon home serves every session of a case, so the stub provider's
  // config is written there once before the first open.
  let prepared = false;
  const prepareHome = (): void => {
    if (prepared) return;
    prepared = true;
    writeStubConfig(instanceHome);
  };
  const sessionsDir = join(root, "firstmate", "sessions");
  const first = api.requests.length;
  const clock = manualClock();
  // Whether a session currently holds no daemon connection: true at detach
  // and after its dispose settles, false while it runs a prompt.
  const holdsNothing = new Map<ModelSession, boolean>();
  const confirmed = (session: ModelSession): void => {
    holdsNothing.set(session, true);
  };
  const base: SessionFactory = new BoundsWatcher(clock).factory(
    createJcodeSessionFactory({
      home: instanceHome,
      enabled: () => true,
      // Test the runtime the packaged app ships, not the SDK's older bundled fallback.
      binaryLocation: { packaged: false, resourcesDir: "", projectRoot },
    }),
  );
  const factory: SessionFactory = {
    ...base,
    open: async (spec) => {
      prepareHome();
      const session = await base.open(spec);
      holdsNothing.set(session, false);
      void session.closed().then(() => confirmed(session));
      const detach = session.detach.bind(session);
      session.detach = async () => {
        await detach();
        confirmed(session);
      };
      const prompt = session.prompt.bind(session);
      session.prompt = async (...args) => {
        holdsNothing.set(session, false);
        return await prompt(...args);
      };
      return session;
    },
  };
  return {
    factory,
    advance: clock.advance,
    binding: { backend: "jcode" },
    foreignBinding: { backend: "claude", accountId: "acct_claude" },
    model: { provider: PROVIDER, id: MODEL },
    homeDir,
    jcodeHome: instanceHome,
    paths: {
      firstmateHomeDir: homeDir,
      firstmateSessionsDir: sessionsDir,
      firstmateClaudeDir: join(root, "claude"),
    },
    answer: (reply) => api.answer(reply as StubReply),
    reached: async () => {
      if (api.requests.length === first) await api.nextRequest();
    },
    // The steer's frame is written before `softInterruptWithId` resolves, so
    // the daemon holds it by the time the session says it does.
    holds: async () => {},
    served: () => api.requests.slice(first).map(servedByJcodeStub),
    records: () => filesUnder(root).filter((name) => name.endsWith(".jsonl")),
    stamps: async () => contractEntries(sessionsDir),
    released: () => [...holdsNothing.values()].every((idle) => idle),
  };
}
