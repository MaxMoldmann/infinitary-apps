import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ApiEvent, HistoryMessage, JcodeClient, SdkTool } from "@1jehuang/jcode-sdk";
import type { ShellAuditBody } from "@shared/auditEvents";
import { FIRSTMATE_SESSION_ID } from "@shared/observe";
import {
  FIRSTMATE_MAX_OUTPUT_TOKENS,
  type ServedInstructions,
  type ServedState,
} from "../orchestrator/seat";
import { hostPlatform } from "../platform";
import { modelTurnsErrorMessage } from "../session/bounds";
import { projectInstructions } from "../session/projectResources";
import {
  admits,
  type ControlProfile,
  JCODE_TOKEN,
  LOCAL_MACHINE_ID,
  type ModelSession,
  SAFE_STOP_BLOCKED_TEXT,
  type SafeStopOptions,
  type SafeStopOutcome,
  type SessionEvent,
  type SessionFactory,
  type SessionImage,
  type SessionRenewal,
  type SessionResume,
  type SessionSpec,
  StoppedBeforeStartError,
  type ThinkingLevel,
} from "../session/session";
import { ShellCalls } from "../session/shellCalls";
import { jcodeWindowsBashTool } from "./jcodeBashTool";
import {
  acquireJcodeInstance,
  JCODE_BINARY_ENV,
  type JcodeBinaryLocation,
  type JcodeInstance,
  jcodeDaemonHome,
  jcodeEnabled,
  releaseJcodeInstance,
  removeJcodeSessionEnv,
  writeJcodeSessionEnv,
} from "./jcodeInstance";
import {
  jcodeAllOutputCaps,
  jcodeOutputCapEnv,
  jcodePrefixFor,
  jcodeRowFor,
  jcodeServedRef,
} from "./jcodeProviders";
import { contractKey, JcodeRecord } from "./jcodeRecord";
import {
  JCODE_CODING_TOOLS,
  JCODE_EXCHANGE_TOOLS,
  JCODE_WINDOWS_CODING_TOOLS,
  jcodeToolsOf,
} from "./jcodeTools";

/** A routed provider's own dial, or every dial when the model names no Jcode provider. */
function outputCaps(provider: string | undefined, tokens: number): Record<string, string> {
  const row = provider ? jcodeRowFor(provider) : undefined;
  return row ? jcodeOutputCapEnv(row, tokens) : jcodeAllOutputCaps(tokens);
}

/**
 * The Jcode backend's factory and session: task 1 of the plan the captain
 * approved on the INA-7 card (2026-12-07), with task 3's first mate seat. It
 * serves the crewmate's rolling coding session and the seat's rolling
 * typed-tool session; the question's one-shot is a later step and is refused
 * here rather than half-served.
 *
 * One private daemon per shared home (`jcodeInstance.ts`), holding the seat
 * and its crewmates, each session with its own connection and shell env, and
 * the app's own record beside it (`jcodeRecord.ts`): a steer is a soft
 * interrupt the model reads at its next safe point, a stop is the daemon's
 * cancel, and the app's tools are Jcode custom tools inside the 60-second
 * callback deadline (`jcodeTools.ts`).
 */

/**
 * What Jcode can honestly deliver on the control plane: native mid-turn
 * steer through soft interrupts, a turn-granular cancel, no quota event, and
 * the daemon's own background work, which the host sees but cannot prove
 * stopped. A failure is the daemon's prose (`turn_stopped`), which the one
 * prose classifier reads; the harness protocol carries no provider status as
 * a typed field (`docs/jcode-client.md`).
 */
/** The failure a turn reports when its connection closes before the daemon ends it. */
// i18n-exempt: a turn's failure text, as the SDK's own transport prose beside it; a person reads crewProblem's line
const JCODE_CONNECTION_CLOSED_TEXT = "The Jcode daemon closed its connection.";
/** The failure a turn reports when its event stream ends before the daemon ends it. */
// i18n-exempt: a turn's failure text, as the SDK's own transport prose beside it; a person reads crewProblem's line
const JCODE_STREAM_CLOSED_TEXT = "The Jcode daemon closed its event stream.";

export const JCODE_CONTROL_PROFILE: ControlProfile = {
  steer: "native",
  interruptGranularity: "turn",
  quotaEvents: false,
  backgroundWork: "client",
  failureSignals: "text",
};

export { JCODE_TOKEN };

export type JcodeSessionDeps = {
  /** The dev root the shared instance home sits under; a bound account's home replaces it. */
  home: string;
  /** The isolated home of a bound Jcode account (`{ via: "jcode-home" }`). */
  accountHome?: (accountId: string) => string | undefined;
  /** How a bound Jcode account signed in; a key account's models carry its key provider's prefix. */
  accountKind?: (accountId: string) => "oauth" | "api_key" | undefined;
  /** Admission, read at every open: the dev switch. */
  enabled?: () => boolean;
  /**
   * Where this build keeps the vendored tree. Absent, only an absolute
   * `INFINITARY_JCODE_BINARY` names the binary.
   */
  binaryLocation?: JcodeBinaryLocation;
  /** The host platform; a test names win32 to read the Windows bash path. */
  platform?: string;
  /** Git Bash lookup on Windows; defaults to the app's own (`windowsBash`). */
  gitBash?: () => string | undefined;
  log?: (line: string) => void;
};

type Stop = {
  asked: true;
  /** Calls the model has asked for whose result has not arrived. */
  asked_calls: Set<string>;
  settled: Promise<void>;
  settle: () => void;
  withdrawn: boolean;
  /** The cut has been asked, by the stop's own settle or by the last call's callback; it is asked once. */
  cut: boolean;
};

type RunningTurn = {
  kind: "running";
  text: string;
  usage: { input: number; output: number } | undefined;
  /** The daemon's own words for a failure; the app's own cut adds its words on top. */
  failure: string | undefined;
  abort: { failure?: string } | undefined;
  ended: Promise<void>;
  close: () => void;
  stop: Stop | undefined;
};

type IdleTurn = { kind: "idle" };

/** One prompt or steer the daemon read, waiting for the record row that shows it. */
type PendingRead = { text: string; order?: string; sha: string };

/** One steer the app holds for a turn that never came. */
type HeldSteer = { text: string; images?: SessionImage[]; order?: string };

export class JcodeSession implements ModelSession {
  get controlProfile(): ControlProfile {
    return JCODE_CONTROL_PROFILE;
  }

  private client: JcodeClient | undefined;
  private attaching: Promise<void> | undefined;
  private instance: JcodeInstance | undefined;
  private id: string | undefined;
  /** The conversation the task's token names, so a detach reattaches the same one. */
  private conversation: string | undefined;
  private turn: RunningTurn | IdleTurn = { kind: "idle" };
  private life: "open" | "disposed" = "open";
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private readonly held: HeldSteer[] = [];
  private readonly steers = new Map<string, { text: string; order?: string; delivered: boolean }>();
  private readonly reads: PendingRead[] = [];
  private record: JcodeRecord | undefined;
  private model: { provider: string; id: string } | undefined;
  private thinking: ThinkingLevel | "off";
  private served: ServedInstructions | undefined;
  /** The served instruction sha the current conversation was created with. */
  private openedServedSha: string | undefined;
  /** The canonical contract key the current conversation was created under. */
  private openedContract: string | undefined;
  /** Model requests the open prompt has made; the seat's model-turn cap counts them. */
  private modelRequests = 0;
  private renewed: SessionRenewal | undefined;
  /** A stop that met a prompt before its turn started: nothing of it runs. */
  private stopAtStart = false;
  private starting = false;
  private iterator: AsyncIterator<ApiEvent> | undefined;
  /** The transport-error listener this session added to its daemon's connection. */
  private onClientError: ((error: Error) => void) | undefined;
  /** The close listener: a connection that closes under a turn ends it. */
  private onClientClose: ((error?: Error) => void) | undefined;
  private readonly toolArgs = new Map<string, { name: string; args: string }>();
  private readonly toolNames = new Map<string, string>();
  private readonly shellInputs = new Map<string, { name: string; input?: unknown }>();
  private readonly shellCalls: ShellCalls;
  private lettingGo: Promise<void> | undefined;
  private readonly closedPromise: Promise<void>;

  private constructor(
    private readonly spec: SessionSpec,
    private readonly deps: JcodeSessionDeps,
  ) {
    this.thinking = spec.thinking.level;
    this.served = spec.instructions.served;
    this.conversation = this.resumeId();
    this.shellCalls = new ShellCalls({ workingCopy: spec.cwd });
    this.closedPromise = new Promise<void>((resolve) => {
      this.onStopped = resolve;
    });
  }

  static async open(spec: SessionSpec, deps: JcodeSessionDeps): Promise<JcodeSession> {
    const session = new JcodeSession(spec, deps);
    await session.attach();
    return session;
  }

  get sessionId(): string {
    return this.id ?? "";
  }

  resume(): SessionResume | undefined {
    if (this.spec.shape.turns !== "rolling") return undefined;
    return this.id ? { backend: "jcode", sessionId: this.id } : undefined;
  }

  recordPath(): string | undefined;
  recordPath(options: { refresh?: boolean }): string | undefined | Promise<string | undefined>;
  recordPath(options?: { refresh?: boolean }): string | undefined | Promise<string | undefined> {
    if (!this.record) return undefined;
    if (!options?.refresh) return this.record.path;
    return this.refreshRecord().then(() => this.record?.path);
  }

  modelRef(): { provider: string; id: string } | undefined {
    return this.model;
  }

  modelLabel(): string | undefined {
    return this.model?.id;
  }

  isStreaming(): boolean {
    return this.turn.kind === "running";
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  shellCommands(listener: (body: ShellAuditBody) => void): () => void {
    return this.shellCalls.listen(listener);
  }

  async prompt(text: string, images?: SessionImage[], order?: string): Promise<void> {
    if (this.life === "disposed") throw new Error("This Jcode session was disposed.");
    this.starting = true;
    try {
      await this.attach();
      if (this.stopAtStart) {
        this.stopAtStart = false;
        throw new StoppedBeforeStartError();
      }
      if (this.turn.kind === "running")
        throw new Error("A Jcode session takes one prompt at a time.");
      await this.renewIfContractChanged();
      if (this.stopAtStart) {
        this.stopAtStart = false;
        throw new StoppedBeforeStartError();
      }
      const client = this.requireClient();
      this.modelRequests = 0;
      const turn = this.startTurn();
      this.starting = false;
      const read: PendingRead = { text, order, sha: sha256(text) };
      this.reads.push(read);
      try {
        await client.sendMessage(this.id ?? "", text, toJcodeImages(images), {
          waitForAccept: true,
        });
      } catch (error) {
        // The daemon never took the words: the owner sends them again, and the
        // read goes with them so a later turn never names words no model read.
        const at = this.reads.indexOf(read);
        if (at >= 0) this.reads.splice(at, 1);
        turn.failure = error instanceof Error ? error.message : String(error);
        this.turn = { kind: "idle" };
        turn.close();
        throw error;
      }
      await turn.ended;
    } finally {
      this.starting = false;
      this.stopAtStart = false;
    }
  }

  async steer(text: string, images?: SessionImage[], order?: string): Promise<void> {
    if (this.life === "disposed") throw new Error("This Jcode session was disposed.");
    await this.attach();
    const turn = this.turn;
    if (turn.kind !== "running" || turn.stop?.asked === true) {
      this.held.push({ text, images, order });
      return;
    }
    const clientId = `steer-${this.steers.size + 1}-${sha256(`${text}\u0000${order ?? ""}`).slice(0, 8)}`;
    this.steers.set(clientId, { text, order, delivered: false });
    const jcodeImages = toJcodeImages(images);
    await this.requireClient().softInterruptWithId(this.id ?? "", text, {
      clientId,
      ...(jcodeImages ? { images: jcodeImages } : {}),
    });
  }

  takeUndeliveredSteers(): string[] {
    return this.held.splice(0).map((steer) => steer.text);
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.thinking = level;
    if (this.id) void this.applyThinking();
  }

  reasoning(): undefined {
    return undefined;
  }

  serveInstructions(instructions: ServedInstructions): void {
    if (this.served?.text === instructions.text && this.served.sha === instructions.sha) return;
    this.served = instructions;
  }

  takeRenewal(): SessionRenewal | undefined {
    const renewal = this.renewed;
    this.renewed = undefined;
    return renewal;
  }

  /**
   * Jcode's daemon history carries no entry ids to locate a prompt against, and
   * its record is rebuilt only at each turn's end; like Antigravity's, the
   * handle names no served prefix rather than guessing one.
   */
  servedState(): ServedState | undefined {
    return undefined;
  }

  async abort(failure?: string): Promise<void> {
    if (this.life === "disposed") return;
    const turn = this.turn;
    if (turn.kind !== "running") return;
    turn.abort = { failure };
    this.cut();
    await turn.ended;
  }

  async stopSafely(options?: SafeStopOptions): Promise<SafeStopOutcome> {
    if (this.life === "disposed") return "stopped";
    const turn = this.turn;
    if (turn.kind !== "running") {
      // A prompt still opening has not reached its model: nothing of it runs.
      if (this.starting) this.stopAtStart = true;
      options?.waiting?.([]);
      return "stopped";
    }
    if (options?.signal?.aborted) return "withdrawn";
    let stop = turn.stop;
    if (!stop) {
      let settle: () => void = () => {};
      stop = {
        asked: true,
        asked_calls: new Set(),
        settled: new Promise<void>((resolve) => {
          settle = resolve;
        }),
        settle,
        withdrawn: false,
        cut: false,
      };
      turn.stop = stop;
      for (const callId of this.toolNames.keys()) stop.asked_calls.add(callId);
    }
    const current = stop;
    const running = this.runningCalls();
    options?.waiting?.(running);
    const held = running.length > 0;
    if (current.asked_calls.size === 0) current.settle();
    let withdraw: () => void = () => {};
    const withdrawn = new Promise<"withdrawn">((resolve) => {
      withdraw = () => {
        current.withdrawn = true;
        resolve("withdrawn");
      };
      options?.signal?.addEventListener("abort", withdraw, { once: true });
    });
    const outcome = await Promise.race([
      current.settled.then(async (): Promise<SafeStopOutcome> => {
        if (current.withdrawn) return "withdrawn";
        // One report per change: the first call named the calls, and this one
        // says they are done, only when there were any.
        if (held) options?.waiting?.([]);
        // The turn may have ended while the stop waited - disposed, or ended
        // by the daemon - and then there is nothing left to cut.
        if (this.turn === turn && !current.cut) {
          current.cut = true;
          turn.abort = {};
          this.cut();
        }
        await turn.ended;
        return "stopped";
      }),
      withdrawn,
    ]);
    options?.signal?.removeEventListener("abort", withdraw);
    if (outcome === "withdrawn") {
      // The stop was withdrawn, so the turn carries on as it was: calls the
      // model asks for next run, and a later steer is delivered.
      if (turn.stop === current) turn.stop = undefined;
      options?.waiting?.(this.runningCalls());
      return "withdrawn";
    }
    return outcome;
  }

  async detach(): Promise<void> {
    if (this.turn.kind === "running") throw new Error("A Jcode session detaches only at idle.");
    await this.letGo();
  }

  dispose(): void {
    if (this.life === "disposed") return;
    this.life = "disposed";
    // Closing the client ends the events iterator without ending the turn it
    // was reading, so a prompt awaiting that turn would never settle: end the
    // turn, write its record and tell its owner first, then let the instance
    // go and resolve `closed`, so an owner that waits on `closed` never misses
    // the disposed turn's record or usage.
    void (async () => {
      try {
        await this.endTurn();
      } finally {
        this.shellCalls.close();
        await this.letGo();
        this.onStopped();
      }
    })();
  }

  closed(): Promise<void> {
    return this.closedPromise;
  }

  private onStopped: () => void = () => {};

  // ---- the instance and its one session ------------------------------------

  private requireClient(): JcodeClient {
    if (!this.client) throw new Error("The Jcode instance is not running.");
    return this.client;
  }

  private resumeId(): string | undefined {
    if (this.spec.shape.turns !== "rolling") return undefined;
    const resume = this.spec.shape.record.resume;
    return resume?.backend === "jcode" ? resume.sessionId : undefined;
  }

  private async attach(): Promise<void> {
    if (this.client && this.id) return;
    if (this.life === "disposed") throw new Error("This Jcode session was disposed.");
    this.attaching ??= this.openInstance().finally(() => {
      this.attaching = undefined;
    });
    await this.attaching;
  }

  private async openInstance(): Promise<void> {
    // One daemon holds the seat and its crewmates; each open dials its own
    // connection and takes a hold on that shared daemon, so two sessions
    // never share one connection's attached session and tool callbacks.
    const seatEnv: Record<string, string> = {
      // Jcode has no per-session output bound in its API; this is the
      // daemon's own cap for the provider requests, applied from the seat
      // spec's `maxOutputTokens`. It reads it for every compatible route,
      // as the contract's stub provider measured. The daemon is shared
      // with the seat's crewmates and fixes the cap at launch, so a
      // crewmate opening the home first passes the seat's default. Each
      // provider has its own dial (`outputCapEnv`); Grok Build has none, so
      // its requests keep Jcode's own cap.
      ...outputCaps(
        this.spec.model?.provider,
        this.spec.bounds?.request?.maxOutputTokens ?? FIRSTMATE_MAX_OUTPUT_TOKENS,
      ),
      // Jcode extracts memories by calling the model again when a
      // conversation closes, outside the app's turn, bounds and tool
      // surface; the app owns memory as typed tools, so keep it off.
      JCODE_MEMORY_ENABLED: "0",
    };
    // The seat environment names output caps only. A relative process value
    // would make jcodeBinary return no path and skip the vendored tree.
    const installed = process.env[JCODE_BINARY_ENV];
    if (seatEnv[JCODE_BINARY_ENV] === undefined && installed && isAbsolute(installed)) {
      seatEnv[JCODE_BINARY_ENV] = installed;
    }
    const instance = await acquireJcodeInstance({
      home: this.deps.home,
      workingDir: this.spec.cwd,
      ...(this.deps.binaryLocation ? { binaryLocation: this.deps.binaryLocation } : {}),
      env: seatEnv,
    });
    this.instance = instance;
    try {
      this.client = instance.client;
      // The SDK's own "error" channel carries transport faults, and an
      // unlistened one is fatal to the process; the session holds it as the
      // running turn's failure instead. The SDK reports a lost transport on
      // "close" and ends the events iterator, so a turn the connection was
      // reading ends as failed there; the turn never gets its `turn_done`.
      this.onClientError = (error: Error) => this.failTurn(error.message);
      instance.client.on("error", this.onClientError);
      this.onClientClose = (error?: Error) =>
        this.failClosedTurn(error?.message ?? JCODE_CONNECTION_CLOSED_TEXT);
      instance.client.on("close", this.onClientClose);
      const resumed = this.conversation
        ? await instance.client.attachSession(this.conversation).catch(() => undefined)
        : undefined;
      if (resumed) {
        this.id = resumed.session_id;
        // The SDK's tool policy and its callbacks belong to the connection
        // that registered them and are not saved with the transcript, so a
        // resumed conversation registers them again: without this none of the
        // app's tools runs, and the daemon's default policy turns its own
        // swarm, browser, schedule, memory, todo and search tools back on.
        await instance.client.configureTools(this.id, {
          enabled: this.daemonTools(),
          custom: this.customTools(),
        });
      } else {
        const created = await instance.client.createSession({
          workingDir: this.spec.cwd,
          systemPrompt: await this.instructions(),
          tools: { enabled: this.daemonTools(), custom: this.customTools() },
        });
        this.id = created.session_id;
        this.conversation = created.session_id;
      }
      // On macOS and Linux the shared daemon's bash wrapper finds this
      // session's own shell here: its task's commit name, AXI channel and
      // command search path. Windows uses the app's Git Bash tool instead
      // (`jcodeBashTool.ts`).
      writeJcodeSessionEnv(this.deps.home, this.id, this.spec.shell);
      // A routed model is named by the app; a provider that has no dial for
      // it is the daemon's refusal, not a session that silently keeps another.
      const before = await instance.client.getRuntimeInfo(this.id);
      if (this.spec.model) {
        // Jcode resolves a bare model id through every provider it knows, so a
        // name two providers share can pick one the account has no credential
        // for. A Jcode account's models all come from its own provider, so name
        // that provider explicitly (its row's prefix), even when the runtime
        // reports the same bare id on another provider.
        const row = jcodeRowFor(this.spec.model.provider);
        const accountId = this.spec.binding.accountId;
        const prefix = row
          ? jcodePrefixFor(row, (accountId && this.deps.accountKind?.(accountId)) || "oauth")
          : undefined;
        const named =
          prefix && !this.spec.model.id.startsWith(`${prefix}:`)
            ? `${prefix}:${this.spec.model.id}`
            : this.spec.model.id;
        if (row || before.model !== this.spec.model.id)
          await instance.client.setModel(this.id, named);
      }
      if (this.thinking !== "off") await this.applyThinking();
      this.startListening();
      const runtime = await instance.client.getRuntimeInfo(this.id);
      this.model =
        runtime.provider && runtime.model
          ? jcodeServedRef(this.spec.model, { provider: runtime.provider, id: runtime.model })
          : this.spec.model;
      if (this.spec.shape.turns === "rolling") {
        this.record = new JcodeRecord(
          JcodeRecord.pathIn(this.spec.shape.record.dir, this.id),
          this.id,
          this.spec.cwd,
        );
        const stamp = this.spec.shape.record.stamp;
        if (resumed) {
          // A resumed conversation's record holds the contract it was created
          // under; any changed field renews at the next prompt, leaving this
          // record as it was.
          const recorded = this.record.lastContract()?.instructions_sha;
          this.openedServedSha = typeof recorded === "string" ? recorded : undefined;
          this.openedContract = this.record.matchesContract(stamp, this.served?.sha)
            ? contractKey(stamp, this.served?.sha)
            : undefined;
        } else {
          this.record.stamp(stamp, this.served?.sha);
          this.openedServedSha = this.served?.sha;
          this.openedContract = contractKey(stamp, this.served?.sha);
        }
        await this.refreshRecord();
      }
    } catch (error) {
      const onError = this.onClientError;
      const onClose = this.onClientClose;
      this.onClientError = undefined;
      this.onClientClose = undefined;
      if (this.client && onError) this.client.off("error", onError);
      if (this.client && onClose) this.client.off("close", onClose);
      await releaseJcodeInstance(instance).catch(() => {});
      this.instance = undefined;
      this.client = undefined;
      throw error;
    }
  }

  /** Every prompt the daemon serves: the app's own, then the working copy's instructions. */
  private async instructions(): Promise<string> {
    const project = await projectInstructions({ cwd: this.spec.cwd });
    // i18n-exempt: prompt text served to the model, which stays English (docs/i18n.md).
    const projectText = project
      ? `\n\nThe working copy's own instructions are at ${project.path}:\n\n${project.content}`
      : "";
    const served = this.served ? `\n\n${this.served.text}` : "";
    return this.spec.instructions.base + projectText + served;
  }

  /**
   * A changed contract starts a new conversation, as Claude's does: Jcode
   * fixes a session's system prompt and tools when it is created and persists
   * them for its resume. The earlier conversation's record stays where it is,
   * and the next open stamps the contract it serves (`takeRenewal`).
   */
  private async renewIfContractChanged(): Promise<void> {
    if (!this.id) return;
    const stamp = this.spec.shape.turns === "rolling" ? this.spec.shape.record.stamp : undefined;
    const contract = contractKey(stamp, this.served?.sha);
    const contractChanged = contract !== undefined && contract !== this.openedContract;
    const servedChanged = this.served !== undefined && this.served.sha !== this.openedServedSha;
    if (!contractChanged && !servedChanged) return;
    const from = this.id;
    await this.letGoSession();
    // Release this connection and its hold before dialling the fresh one: a
    // Jcode connection carries one session, while the shared daemon stays up
    // for the seat's crewmates and serves this renewal a new conversation.
    await this.dropInstance();
    // A system prompt is fixed when a session is created, so the next open
    // creates one; the previous conversation stays named in the renewal.
    this.conversation = undefined;
    this.renewed = { from, changed: ["prompt", "instructions"] };
    await this.attach();
  }

  private async applyThinking(): Promise<void> {
    if (!this.client || !this.id || this.thinking === "off") return;
    // Jcode's effort set is per-provider and it reports what the provider
    // says; a provider with no dial is not a failed open.
    await this.client.setReasoningEffort(this.id, this.thinking).catch(() => {});
  }

  /** Cut the running turn through the daemon's cancel, if there is one to cut. */
  private cut(): void {
    if (!this.client || !this.id) {
      this.turn.kind === "running" && this.endTurn();
      return;
    }
    const sessionId = this.id;
    const client = this.client;
    void client.cancel(sessionId).catch((error: unknown) => {
      // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
      this.deps.log?.(`a Jcode cancel did not take: ${String(error)}`);
      this.turn.kind === "running" && this.endTurn();
    });
  }

  // ---- the daemon's events -------------------------------------------------

  private startListening(): void {
    const client = this.requireClient();
    const iterator = client.events(this.id);
    this.iterator = iterator;
    void (async () => {
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          this.handle(next.value);
        }
      } catch {
        // Closing the connection ends this iterator; the close path reports it.
      }
      this.failClosedTurn(JCODE_STREAM_CLOSED_TEXT);
    })();
  }

  private handle(event: ApiEvent): void {
    switch (event.ev) {
      case "connection_phase":
        if (event.phase === "sending request") {
          this.modelRequests += 1;
          this.emit({ type: "request_started" });
        }
        return;
      case "tool_start": {
        this.toolNames.set(event.call_id, event.name);
        this.toolArgs.set(event.call_id, { name: event.name, args: "" });
        if (this.turn.kind === "running") this.turn.stop?.asked_calls.add(event.call_id);
        this.emit({
          type: "tool_start",
          taskId: this.spec.owner,
          callId: event.call_id,
          toolName: event.name,
        });
        return;
      }
      case "tool_input_delta": {
        const held = this.toolArgs.get(event.call_id);
        if (held) held.args += event.delta;
        return;
      }
      case "tool_exec": {
        const held = this.toolArgs.get(event.call_id);
        const input = this.shellInputs.get(event.call_id)?.input;
        this.noteShellStart(event.call_id, event.name, held?.args, input);
        return;
      }
      case "tool_call": {
        this.shellInputs.set(event.call_id, { name: event.name, input: event.input });
        this.noteShellStart(event.call_id, event.name, undefined, event.input);
        return;
      }
      case "tool_done": {
        const name = this.toolNames.get(event.call_id) ?? event.name;
        const held = this.toolArgs.get(event.call_id);
        const input = this.shellInputs.get(event.call_id)?.input;
        this.toolNames.delete(event.call_id);
        this.toolArgs.delete(event.call_id);
        this.shellInputs.delete(event.call_id);
        if (name === "bash")
          this.noteShellEnd(event.call_id, name, held?.args, input, event.output, event.error);
        this.recordToolCall(event.call_id, name, held?.args ?? "", event.output, event.error);
        if (this.turn.kind === "running") {
          const stop = this.turn.stop;
          if (stop) {
            stop.asked_calls.delete(event.call_id);
            if (stop.asked_calls.size === 0) stop.settle();
          }
        }
        this.emit({
          type: "tool_end",
          taskId: this.spec.owner,
          callId: event.call_id,
          toolName: name,
          isError: event.error !== undefined,
        });
        return;
      }
      case "token_usage": {
        const turn = this.turn;
        if (turn.kind !== "running") return;
        turn.usage = {
          input: (turn.usage?.input ?? 0) + event.input,
          output: (turn.usage?.output ?? 0) + event.output,
        };
        return;
      }
      case "text_delta": {
        const turn = this.turn;
        // Words the daemon streams after a safe stop's cut was asked are not the
        // stopped turn's answer: the daemon may have started its next step first.
        if (turn.kind === "running" && turn.stop?.cut !== true) turn.text += event.text;
        return;
      }
      case "soft_interrupt_injected": {
        for (const clientId of event.client_ids) {
          const steer = this.steers.get(clientId);
          if (!steer) continue;
          steer.delivered = true;
          this.reads.push({ text: steer.text, order: steer.order, sha: sha256(steer.text) });
        }
        return;
      }
      case "turn_stopped": {
        const turn = this.turn;
        if (turn.kind !== "running") return;
        // An interrupt is the app's own cut, whose words (if any) are the app's.
        if (event.reason !== "interrupted") turn.failure ??= event.message;
        return;
      }
      case "error": {
        const turn = this.turn;
        if (turn.kind === "running") turn.failure ??= event.message;
        return;
      }
      case "turn_done": {
        if (this.turn.kind === "running") {
          void this.endTurn(event.pending_soft_interrupts ?? 0);
        }
        return;
      }
      case "model_info": {
        if (event.provider && event.model) {
          const served = { provider: event.provider, id: event.model };
          this.model = jcodeServedRef(this.spec.model, served);
        }
        return;
      }
      case "wake_requested": {
        // In external wake mode Jcode does not start a turn or queue the
        // message: the app receives this typed request and wakes the owner
        // through its own lane so the exchange stays on the record.
        if (event.reason === "communication_delivery") {
          this.emit({
            type: "crewmate_announcement",
            reason: event.reason,
            notification: event.notification,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private failTurn(message: string): void {
    const turn = this.turn;
    if (turn.kind === "running") turn.failure ??= message;
  }

  /**
   * A connection that closed under a running turn: the daemon sends no
   * `turn_done` for it any more, so the turn ends here with the fault as its
   * failure and the prompt awaiting it settles.
   */
  private failClosedTurn(message: string): void {
    const turn = this.turn;
    if (turn.kind !== "running") return;
    turn.failure ??= message;
    void this.endTurn();
  }

  // ---- one turn's life -----------------------------------------------------

  private startTurn(): RunningTurn {
    let close: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      close = resolve;
    });
    const turn: RunningTurn = {
      kind: "running",
      text: "",
      usage: undefined,
      failure: undefined,
      abort: undefined,
      ended,
      close,
      stop: undefined,
    };
    this.turn = turn;
    return turn;
  }

  /**
   * Close the turn the daemon ended: its history becomes the record, each
   * input it read is named by the row that holds it, and its owner hears the
   * answer, the failure, or nothing when the cut was the app's own.
   */
  private async endTurn(pendingSoftInterrupts = 0): Promise<void> {
    const turn = this.turn;
    if (turn.kind !== "running") return;
    this.turn = { kind: "idle" };
    // A safe stop waiting on this turn settles with it: the turn is over, and
    // `stopSafely` sees `this.turn` changed so it skips its cut.
    turn.stop?.settle();
    // A turn can end with queued steers the model never saw. The daemon keeps
    // them for the next turn, but the owner hands undelivered steers back
    // itself, so clear the daemon's queue first and let them return once.
    const undelivered = [...this.steers.values()].filter((steer) => !steer.delivered);
    if (pendingSoftInterrupts > 0 && undelivered.length > 0 && this.client && this.id) {
      await this.client.cancelSoftInterrupts(this.id).catch((error: unknown) => {
        // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
        this.deps.log?.(`the Jcode pending steers did not clear: ${String(error)}`);
      });
    }
    await this.refreshRecord();
    this.nameReads();
    const usage = turn.usage;
    this.emit({
      type: "turn_end",
      taskId: this.spec.owner,
      ...(usage ? { usage: { input: usage.input, output: usage.output } } : {}),
    });
    const failure = turn.abort?.failure ?? turn.failure;
    if (failure !== undefined) {
      this.emit({ type: "turn_failed", taskId: this.spec.owner, error: failure });
      this.emit({ type: "turn_closed" });
    } else {
      this.emit({ type: "turn_closed", ...(turn.text ? { text: turn.text } : {}) });
    }
    for (const [clientId, steer] of this.steers) {
      if (!steer.delivered) this.held.push({ text: steer.text, order: steer.order });
      this.steers.delete(clientId);
    }
    turn.close();
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private runningCalls(): { callId: string; toolName: string }[] {
    return [...this.toolNames].map(([callId, toolName]) => ({ callId, toolName }));
  }

  // ---- the app's own tools, as Jcode custom tools --------------------------

  private customTools(): SdkTool[] {
    const tools = this.usesWindowsBash()
      ? [
          ...this.spec.tools,
          jcodeWindowsBashTool({
            cwd: this.spec.cwd,
            owner: this.spec.owner,
            ...(this.spec.shell ? { shell: this.spec.shell } : {}),
            ...(this.deps.gitBash ? { findBash: this.deps.gitBash } : {}),
          }),
        ]
      : this.spec.tools;
    return jcodeToolsOf(tools, {
      beforeRun: (callId) => this.beforeToolRun(callId),
      afterRun: (callId) => this.afterToolRun(callId),
    });
  }

  /**
   * A Windows coding session replaces Jcode's cmd.exe `bash` with the app's
   * Git Bash tool (`jcodeBashTool.ts`); a fenced reader has no shell and the
   * seat keeps its typed tools alone.
   */
  private usesWindowsBash(): boolean {
    return (
      !this.spec.fenced &&
      this.spec.builtins === "coding" &&
      (this.deps.platform ?? hostPlatform()) === "win32"
    );
  }

  /**
   * The seat's model-turn cap (`maxModelTurns`): after the last allowed
   * request's tools have run, cancel the turn while the daemon still waits on
   * the callback, so no next model request leaves. The failure names the cap
   * once the daemon's end of the turn arrives.
   */
  private async stopAtModelTurnCap(): Promise<void> {
    const cap = this.spec.bounds?.request?.maxModelTurns ?? 0;
    if (cap <= 0 || this.modelRequests < cap) return;
    const turn = this.turn;
    if (turn.kind !== "running" || turn.stop?.asked === true || turn.abort !== undefined) return;
    turn.abort = { failure: modelTurnsErrorMessage(cap) };
    const client = this.client;
    const id = this.id;
    if (!client || !id) {
      if (this.turn.kind === "running") void this.endTurn();
      return;
    }
    this.modelRequests = 0;
    try {
      await client.cancel(id);
    } catch (error: unknown) {
      // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
      this.deps.log?.(`a Jcode cancel at the model-turn cap did not take: ${String(error)}`);
      if (this.turn === turn) void this.endTurn();
    }
  }

  /**
   * After an app tool's callback has run, and before its answer goes back: the
   * safe stop's cut lands here when this call is the last one the stop waits
   * on, while the daemon still waits on the callback. The cut that waits for
   * the daemon's `tool_done` would race the daemon's next model step.
   */
  private async afterToolRun(callId: string): Promise<void> {
    await this.cutWhenLastCall(callId);
    await this.stopAtModelTurnCap();
  }

  /** Cuts the turn once, for a safe stop whose only call still waiting is `callId`. */
  private async cutWhenLastCall(callId: string): Promise<void> {
    const turn = this.turn;
    if (turn.kind !== "running") return;
    const stop = turn.stop;
    if (!stop || stop.cut || ![...stop.asked_calls].every((asked) => asked === callId)) return;
    stop.cut = true;
    turn.abort = {};
    // The SDK's cancel aborts every callback still running, and it sends no
    // result for an aborted callback. This call's result is returned after this
    // hook, so the cancel waits one event-loop turn for that result to reach the
    // daemon first.
    setImmediate(() => void this.sendSafeStopCut(turn));
  }

  private async sendSafeStopCut(turn: RunningTurn): Promise<void> {
    if (this.turn !== turn) return;
    const client = this.client;
    const id = this.id;
    if (!client || !id) {
      void this.endTurn();
      return;
    }
    try {
      await client.cancel(id);
    } catch (error: unknown) {
      // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
      this.deps.log?.(`a Jcode cancel at the safe stop did not take: ${String(error)}`);
      if (this.turn === turn) void this.endTurn();
    }
  }

  /**
   * The daemon's own tools this session may use. A fenced reader gets none of
   * Jcode's coding tools (`docs/agents-reach.md`): they include bash, edit and
   * write, and its `read` has no path fence. It keeps only the app's own bound
   * tools, which obey the fence themselves.
   */
  private daemonTools(): string[] {
    if (this.spec.fenced) return [];
    if (this.spec.builtins === "coding") {
      const coding = this.usesWindowsBash() ? JCODE_WINDOWS_CODING_TOOLS : JCODE_CODING_TOOLS;
      return [...coding, ...JCODE_EXCHANGE_TOOLS];
    }
    // The seat keeps its typed tools alone except Jcode's one messaging tool:
    // the harness has no request for a direct message between agents.
    if (this.spec.owner === FIRSTMATE_SESSION_ID) return [...JCODE_EXCHANGE_TOOLS];
    return [];
  }

  /**
   * A call the model asks for while a stop stands never runs, and the model
   * reads why when its turn carries on: the blocked words are the result the
   * next request carries (INF-2223's approved plan).
   */
  private async beforeToolRun(callId: string): Promise<string | undefined> {
    const turn = this.turn;
    if (turn.kind !== "running" || !turn.stop?.asked) return undefined;
    await this.cutWhenLastCall(callId);
    return SAFE_STOP_BLOCKED_TEXT;
  }

  /** Start one bash call's shell audit record as soon as its command is known. */
  private noteShellStart(
    callId: string,
    name: string,
    rawArgs: string | undefined,
    input: unknown,
  ): void {
    if (name !== "bash") return;
    let parsed: unknown = input;
    if (parsed === undefined && rawArgs) {
      try {
        parsed = JSON.parse(rawArgs);
      } catch {
        parsed = undefined;
      }
    }
    if (!parsed || typeof parsed !== "object") return;
    const args = parsed as { command?: unknown; description?: unknown };
    if (typeof args.command !== "string") return;
    this.shellCalls.started(callId, {
      command: args.command,
      ...(typeof args.description === "string" ? { description: args.description } : {}),
    });
  }

  /** Report one bash call's end, reading the exit status each tool's answer carries. */
  private noteShellEnd(
    callId: string,
    name: string,
    rawArgs: string | undefined,
    input: unknown,
    output: string,
    error: string | undefined,
  ): void {
    this.noteShellStart(callId, name, rawArgs, input);
    const exit = jcodeShellExit(output, error, this.usesWindowsBash());
    if (exit !== undefined) this.shellCalls.answered(callId, { exitCode: exit });
    const failed =
      error !== undefined || exit === undefined || (typeof exit === "number" && exit !== 0);
    this.shellCalls.ended(callId, failed);
  }

  private recordToolCall(
    callId: string,
    name: string,
    rawArgs: string,
    output: string,
    error: string | undefined,
  ): void {
    if (!this.record) return;
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawArgs ? JSON.parse(rawArgs) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      // A torn or non-JSON fragment is recorded as no arguments, not as a failure.
    }
    this.record.toolCall(callId, name, args);
    this.record.toolResult(callId, name, error ?? output, error !== undefined);
  }

  // ---- the record ----------------------------------------------------------

  private async refreshRecord(): Promise<void> {
    if (!this.record || !this.client || !this.id) return;
    const history: HistoryMessage[] | undefined = await this.client
      .getHistory(this.id)
      .catch(() => undefined);
    // A read that failed says nothing about the conversation: syncing an empty
    // list would reset the record's cursor and rewrite every row after it.
    if (!history) return;
    this.record.sync(history);
  }

  /** Each prompt and steer the daemon read, by the record row that holds it. */
  private nameReads(): void {
    if (!this.record) {
      this.reads.length = 0;
      return;
    }
    for (const read of this.reads.splice(0)) {
      const entry = this.record.entryOf(read.text);
      this.emit({
        type: "input_read",
        textSha256: read.sha,
        ...(entry ? { entry: `id:${this.id}/${entry}` } : {}),
        ...(read.order ? { order: read.order } : {}),
      });
    }
  }

  // ---- letting go ----------------------------------------------------------

  /**
   * Let the client and its iterator go, and keep the conversation's name: a
   * disposed session still answers `resume`, `sessionId` and `recordPath` with
   * the session it served, so its task keeps the token and the file after the
   * last turn. A renewal clears the conversation itself, beside this call.
   */
  private async letGoSession(): Promise<void> {
    removeJcodeSessionEnv(this.deps.home, this.id);
    const iterator = this.iterator;
    this.iterator = undefined;
    try {
      await iterator?.return?.();
    } catch (error) {
      // A stream that already ended in error rejects its return; nothing of it
      // is left to release, and letting go must not fail its caller, so
      // dispose still resolves closed.
      // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
      this.deps.log?.(`a Jcode event stream did not close cleanly: ${String(error)}`);
    }
    const client = this.client;
    const onError = this.onClientError;
    const onClose = this.onClientClose;
    this.client = undefined;
    this.onClientError = undefined;
    this.onClientClose = undefined;
    // A listener left on the connection would keep this session reachable
    // for as long as the connection lives.
    if (client && onError) client.off("error", onError);
    if (client && onClose) client.off("close", onClose);
  }

  private async letGo(): Promise<void> {
    let work = this.lettingGo;
    if (!work) {
      work = (async () => {
        await this.letGoSession();
        await this.dropInstance();
      })();
      this.lettingGo = work;
    }
    try {
      await work;
    } finally {
      // A detached session may be reattached, which starts another instance:
      // the next let-go runs again rather than awaiting this finished one.
      if (this.lettingGo === work) this.lettingGo = undefined;
    }
  }

  /** Release this session's hold on the shared daemon; it stops when no session holds it. */
  private async dropInstance(): Promise<void> {
    const instance = this.instance;
    this.instance = undefined;
    if (!instance) return;
    await releaseJcodeInstance(instance).catch((error: unknown) =>
      // i18n-exempt: a diagnostic line the app's log keeps, never shown in the window.
      this.deps.log?.(`a Jcode instance did not stop cleanly: ${String(error)}`),
    );
  }
}

/**
 * The exit status a Jcode bash result carries: Jcode's native bash appends
 * `Exit code: <n>` only when it is non-zero (and no error with no suffix
 * exited 0); the app's Windows tool starts its answer with `exit <n>` or
 * `exit by signal`. Undefined when the answer names no exit status.
 */
export function jcodeShellExit(
  output: string,
  error: string | undefined,
  windows: boolean,
): number | null | undefined {
  if (windows) {
    if (/^exit by signal(?:\s|\n|$)/.test(output)) return null;
    const code = /^exit (\d+)(?: \([^\n]*\))?(?:\n|$)/.exec(output);
    return code ? Number(code[1]) : undefined;
  }
  const native = /(?:^|\n)Exit code:\s*(-?\d+)\s*$/.exec(output.trimEnd());
  if (native) return Number(native[1]);
  return error === undefined ? 0 : undefined;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function toJcodeImages(images?: SessionImage[]): [string, string][] | undefined {
  return images?.map((image) => [image.mimeType, image.data] as [string, string]);
}

/** The factory: one backend, its profile, and the specs this step refuses. */
export function createJcodeSessionFactory(deps: JcodeSessionDeps): SessionFactory {
  const enabled = deps.enabled ?? (() => jcodeEnabled());
  return {
    backend: "jcode",
    controlProfile: JCODE_CONTROL_PROFILE,
    async open(spec: SessionSpec): Promise<ModelSession> {
      if (!enabled()) {
        throw new Error("This checkout switched Jcode off with INFINITARY_JCODE=0.");
      }
      if (spec.binding.backend !== "jcode") {
        throw new Error(`A Jcode session cannot serve a ${spec.binding.backend} binding.`);
      }
      if (spec.machine !== LOCAL_MACHINE_ID) {
        throw new Error(`A Jcode session cannot run on machine ${spec.machine}.`);
      }
      if (spec.shape.turns === "one") {
        throw new Error(
          spec.builtins === "coding"
            ? "A Jcode session serves the coding built-ins on a rolling session only."
            : "A Jcode session serves the first mate's rolling seat only, not a one-shot.",
        );
      }
      if (!admits(JCODE_CONTROL_PROFILE, spec.needs)) {
        throw new Error("A Jcode session cannot steer the way this session needs.");
      }
      // A fenced reader opens like any crewmate and gets none of Jcode's
      // coding tools, only the app's bound tools (`daemonTools`).
      const accountId = spec.binding.accountId;
      const accountHome = accountId ? deps.accountHome?.(accountId) : undefined;
      if (accountId && !accountHome) {
        throw new Error("This Jcode account has no isolated home to run in.");
      }
      // One daemon holds the seat and its crewmates: the account's one home
      // (or the dev root's) is the daemon home for every session it serves,
      // and each session's own shell rides `writeJcodeSessionEnv` instead of
      // a separate daemon per task.
      return await JcodeSession.open(spec, {
        ...deps,
        home: jcodeDaemonHome(deps.home, accountHome),
      });
    },
  };
}
