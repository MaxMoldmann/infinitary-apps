import type { SdkTool } from "@1jehuang/jcode-sdk";
import type { BoundTool } from "../session/tools";

/**
 * Jcode's own coding tools a crewmate keeps beside the app's bound tools.
 * The set is the one the session contract's crewmate case names (read, bash,
 * edit, write), which is also the reach a Pi or Claude crewmate has through
 * its coding set. Everything else the runtime offers - its browser, schedule,
 * memory, todo and search tools - is a capability the app owns as a typed
 * tool, so it stays off rather than starting work outside the task, the
 * worktree and the record.
 */
export const JCODE_CODING_TOOLS = ["read", "bash", "edit", "write"] as const;

/**
 * A coding session's Jcode tools on Windows: `bash` is replaced by the app's
 * own Git Bash custom tool (`jcodeBashTool.ts`), which carries the session's
 * task shell environment; read, edit and write stay Jcode's own.
 */
export const JCODE_WINDOWS_CODING_TOOLS = JCODE_CODING_TOOLS.filter((name) => name !== "bash");

/**
 * Jcode's agent-to-agent messaging tool, admitted on the seat and its
 * crewmates by the approved Jcode plan. It is the one
 * non-app tool the seat carries: the harness has no client request for a
 * direct message, so the first mate reaches a crewmate only through this
 * tool, and the app records the delivered message and its answer when each
 * end notes it with its typed tools. A fenced reader and the coding tools of
 * the seat stay off (`jcodeSession.ts`).
 */
export const JCODE_EXCHANGE_TOOLS = ["swarm"] as const;

/**
 * The longest a custom tool's answer may take. It is the SDK's own ceiling -
 * `timeoutMs` 1..60000, default 60000 - not a number the app chooses: a
 * callback still running at 60 seconds is reported to the model as the tool
 * error "SDK tool callback timed out", and the turn carries on. The app's
 * slower tools must answer inside it, which INA-9 measured rather than raised
 * (`docs/jcode-client.md`).
 */
export const JCODE_TOOL_DEADLINE_MS = 60_000;

/**
 * What one custom tool's callback asks the session before it runs. A call's
 * end is the daemon's own report, never the callback's answer: a stop that cut
 * the turn then would record a finished call as an error.
 */
export type JcodeToolHooks = {
  /** The blocked words a stop answers with, or undefined to run the call. */
  beforeRun?: (callId: string, name: string) => string | undefined | Promise<string | undefined>;
  /**
   * Runs after a call's own work and before its result is handed back to
   * the daemon: the seat's model-turn cap cancels there, while the daemon
   * still waits on the callback, so no next request leaves.
   */
  afterRun?: (callId: string, name: string) => void | Promise<void>;
};

/**
 * The app's one tool spec, as a Jcode custom tool: the same name, description
 * and JSON Schema the model reads on every other backend, run through the
 * same callback. Jcode's tool result is one text answer, so a tool's pictures
 * and structured details stay on the backends that carry them.
 */
export function jcodeToolsOf(tools: readonly BoundTool[], hooks?: JcodeToolHooks): SdkTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as unknown as Record<string, unknown>,
    timeoutMs: JCODE_TOOL_DEADLINE_MS,
    execute: async (input, context) => {
      const blocked = await hooks?.beforeRun?.(context.callId, tool.name);
      if (blocked !== undefined) return { output: "", error: blocked };
      let result: { output: string; error?: string };
      try {
        const output = await tool.run(input, context.signal);
        result = { output: output.text };
      } catch (error) {
        result = { output: "", error: error instanceof Error ? error.message : String(error) };
      }
      await hooks?.afterRun?.(context.callId, tool.name);
      return result;
    },
  }));
}
