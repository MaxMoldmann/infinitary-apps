/**
 * Rows marked `listsByCli` read their ids from the CLI, under every Jcode id the
 * row signs in with (Grok's `grok-build` for the subscription, `xai` for a
 * pasted key), and no daemon starts for the read.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { JcodeAccountBackend } from "./jcodeAccountBackend";

const daemon = vi.hoisted(() => ({ acquired: 0 }));

vi.mock("./jcodeInstance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./jcodeInstance")>()),
  acquireJcodeInstance: async () => {
    daemon.acquired += 1;
    throw new Error("no daemon may start to list these models");
  },
}));

describe.skipIf(process.platform === "win32")("Grok's model list through the Jcode CLI", () => {
  it("asks both Jcode ids, merges what they list and starts no daemon", async () => {
    const dir = scratchDir("jcgrok-");
    const log = join(dir, "args.log");
    const binary = join(dir, "jcode");
    // `jcode model list --provider <id> --json` as the pinned runtime printed it.
    const listing = (provider: string, models: string[]) =>
      JSON.stringify({
        provider,
        models,
        routes: models.map((model) => ({
          provider,
          model,
          method: "grok-build-acp",
          available: true,
        })),
      });
    writeFileSync(
      binary,
      `#!/bin/sh
echo "$@" >> '${log}'
case "$4" in
  grok-build) echo '${listing("Grok Build", ["grok-4.6"])}' ;;
  xai) echo '${listing("xAI", ["grok-4.5"])}' ;;
  *) exit 1 ;;
esac
`,
    );
    chmodSync(binary, 0o755);
    const backend = new JcodeAccountBackend({ env: { INFINITARY_JCODE_BINARY: binary } });
    expect(await backend.modelsOf(dir, "xai")).toEqual(["grok-4.6", "grok-4.5"]);
    const asked = readFileSync(log, "utf8").trim().split("\n").sort();
    expect(asked).toEqual([
      "model list --provider grok-build --json",
      "model list --provider xai --json",
    ]);
    expect(daemon.acquired).toBe(0);
  });
});

describe.skipIf(process.platform === "win32")(
  "OpenRouter's model list through the Jcode CLI",
  () => {
    it("lists the downloaded catalog right after a fresh sign-in and starts no daemon", async () => {
      const dir = scratchDir("jcor-");
      const log = join(dir, "args.log");
      const binary = join(dir, "jcode");
      const models = ["deepseek/deepseek-v4.1-flash", "anthropic/claude-opus-5.6"];
      const listing = JSON.stringify({
        provider: "OpenRouter",
        models,
        routes: models.map((model) => ({
          provider: "auto",
          model,
          method: "openrouter",
          available: true,
        })),
      });
      writeFileSync(
        binary,
        `#!/bin/sh
echo "$JCODE_HOME $@" >> '${log}'
echo '${listing}'
`,
      );
      chmodSync(binary, 0o755);
      const home = join(dir, "account");
      const backend = new JcodeAccountBackend({
        env: { INFINITARY_JCODE_BINARY: binary },
        setApiKey: async () => {},
      });
      await backend.login({
        providerId: "openrouter",
        accountId: "fresh",
        dir: home,
        type: "api_key",
        bridge: {
          prompt: async () => "sk-or-test",
          notify: () => {},
          openExternal: async () => {},
        },
      });
      expect(await backend.modelsOf(home, "openrouter")).toEqual(models);
      expect(readFileSync(log, "utf8").trim()).toBe(
        `${home} model list --provider openrouter --json`,
      );
      expect(daemon.acquired).toBe(0);
    });
  },
);
