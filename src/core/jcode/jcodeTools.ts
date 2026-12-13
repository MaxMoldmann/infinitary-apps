import type { SdkTool } from "@1jehuang/jcode-sdk";
import type { SessionSpec } from "../session/session";
import type { BoundTool } from "../session/tools";

/**
 * Jcode's own coding tools a crewmate keeps beside the app's bound tools.
 * The set is the one the session contract's crewmate case names (read, bash,
 * edit, write), which is also the reach a Pi or Claude crewmate has through
 * its coding set. Everything else the runtime offers - its swarm, browser,
 * schedule, memory, todo and search tools - is a capability the app owns as a
 * typed tool, so it stays off rather than starting work outside the task, the
 * worktree and the record.
 */
export const JCODE_CODING_TOOLS = ["read", "bash", "edit", "write"] as const;

/**
 * The built-in tools a session enables. A fenced session (`SessionSpec.fenced`,
 * an unsafe data reader) keeps none: the app cannot confine Jcode's own read
 * to the working copy the way the Pi and Claude fences confine theirs, so the
 * fence takes the whole set away and leaves the app's own tools. An empty
 * list, not an absent one, because the SDK reads an absent `enabled` as the
 * daemon's configured defaults.
 */
export function jcodeBuiltinTools(spec: Pick<SessionSpec, "fenced">): string[] {
  return spec.fenced ? [] : [...JCODE_CODING_TOOLS];
}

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
  beforeRun?: (callId: string, name: string) => string | undefined;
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
      const blocked = hooks?.beforeRun?.(context.callId, tool.name);
      if (blocked !== undefined) return { output: "", error: blocked };
      try {
        const output = await tool.run(input, context.signal);
        return { output: output.text };
      } catch (error) {
        return { output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));
}
