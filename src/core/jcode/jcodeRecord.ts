import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HistoryMessage } from "@1jehuang/jcode-sdk";
import type { ContractStamp } from "../session/session";

/**
 * The app's own record of a Jcode conversation, written in the Pi session
 * dialect (a `session` header, then `message` and `custom` entries) so every
 * reader of a rolling session's record reads a Jcode-served turn through the
 * one reader (`src/core/storage/sessionReader.ts`).
 *
 * The record is built from what the daemon reports - its history, read at
 * each turn's end, and the stream's tool calls - as Antigravity's is built
 * from its program's stream. Jcode's own store is read only by the retention
 * sweep and purge (`jcodeStore.ts`), never for credentials.
 *
 * History carries no call id or tool name (`HistoryMessage` is a role and
 * one string), so a tool result is written when the stream reports it, with
 * the call it answers; a history `tool` row whose words a written result
 * already holds is that result and is not written twice.
 */

type Entry = Record<string, unknown>;
type Part =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

const PI_SESSION_VERSION = 3;
const CONTRACT_ENTRY = "fm-contract";
const HISTORY_CURSOR_ENTRY = "jcode-history-read";

export class JcodeRecord {
  private leaf: string | null = null;
  private open: { parts: Part[]; at: string } | undefined;
  /** The canonical stamp this record last holds, from an earlier open or this one. */
  private stamped: string | null = null;
  /** The newest contract entry this record holds: the one it opened with, or the one it stamped. */
  private recorded: Record<string, unknown> | undefined;
  /** Full history rows already read, including any the record leaves out, so a reopen appends only what is new. */
  private read = 0;
  /** The entry that holds each prompt or steer, so the owner can name the row it read. */
  private readonly rows = new Map<string, string>();
  /** Tool results the stream wrote, whose history rows must not be written again. */
  private readonly writtenResults: string[] = [];

  constructor(
    readonly path: string,
    readonly sessionId: string,
    cwd: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path) || statSync(path).size === 0) {
      this.append({
        type: "session",
        version: PI_SESSION_VERSION,
        id: sessionId,
        timestamp: this.iso(),
        cwd,
      });
    } else {
      this.leaf = lastEntryId(path);
      this.read = historyCursor(path) ?? conversationRows(path);
      this.recorded = lastContractData(path);
      this.stamped = this.recorded ? JSON.stringify(canonicalStamp(this.recorded)) : null;
    }
  }

  /** `<dir>/<sessionId>.jsonl`: the file name the one reader and the task record expect. */
  static pathIn(dir: string, sessionId: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.startsWith(".")) {
      throw new Error(`A Jcode conversation id this app cannot name a file by: ${sessionId}`);
    }
    return join(dir, `${sessionId}.jsonl`);
  }

  /**
   * The contract that served the turns after it, once per change, in the
   * snake_case shape every other backend's record stamps beside the
   * captain's served `instructions_sha` (`docs/sequences.md`).
   */
  stamp(stamp: ContractStamp | undefined, instructionsSha?: string): void {
    if (!stamp) return;
    const data = contractData(stamp, instructionsSha);
    const key = JSON.stringify(canonicalStamp(data));
    if (key === this.stamped) return;
    this.stamped = key;
    this.recorded = data;
    this.entry({ type: "custom", customType: CONTRACT_ENTRY, data });
  }

  /** Whether the newest contract this record holds matches this stamp and served instructions sha. */
  matchesContract(stamp: ContractStamp | undefined, instructionsSha?: string): boolean {
    if (!stamp) return true;
    return contractKey(stamp, instructionsSha) === this.stamped;
  }

  /** The newest contract entry this record holds, from the open or from its stamp. */
  lastContract(): Record<string, unknown> | undefined {
    return this.recorded ? { ...this.recorded } : undefined;
  }

  /** A call the model asked for, before its result: the assistant message that carried it. */
  toolCall(id: string, name: string, args: Record<string, unknown>): void {
    this.parts().push({ type: "toolCall", id, name, arguments: args });
  }

  /** A call's result, and the assistant message that asked for it. */
  toolResult(id: string, name: string, text: string, isError: boolean): void {
    this.flush({ stopReason: "toolUse" });
    this.writtenResults.push(text);
    this.message({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError,
    });
  }

  /**
   * Append the history rows this record has not written: a prompt, a steer
   * the model read, an answer, and a tool row the stream did not already
   * write. `read` counts rows in Jcode's full history, including rows the
   * record keeps out, and is persisted in a cursor entry so a reopened
   * conversation continues where the full history left off rather than at
   * its written-row count. Jcode returns a file-touch notice as a
   * `file_activity` row; writing only the three conversation roles keeps
   * that notice, another agent's account to this model, out of the task's
   * record.
   */
  sync(messages: readonly HistoryMessage[]): void {
    for (let index = this.read; index < messages.length; index += 1) {
      const message = messages[index];
      if (!message) continue;
      this.flushIfOpen();
      if (message.role === "tool") {
        const at = this.writtenResults.indexOf(message.content);
        if (at >= 0) {
          this.writtenResults.splice(at, 1);
          continue;
        }
        this.message({
          role: "toolResult",
          content: [{ type: "text", text: message.content }],
          isError: false,
        });
        continue;
      }
      if (message.role === "user") {
        const id = this.message({
          role: "user",
          content: [{ type: "text", text: message.content }],
        });
        this.rows.set(message.content, id);
        continue;
      }
      if (message.role === "assistant") {
        this.message({
          role: "assistant",
          content: [{ type: "text", text: message.content }],
          ...(message.response_stats
            ? {
                usage: {
                  input: message.response_stats.input_tokens,
                  output: message.response_stats.output_tokens,
                },
              }
            : {}),
          stopReason: "stop",
        });
      }
    }
    if (messages.length !== this.read) {
      this.read = messages.length;
      this.entry({
        type: "custom",
        customType: HISTORY_CURSOR_ENTRY,
        data: { read: this.read },
      });
    }
  }

  /** The entry holding a prompt or steer this record wrote, by its words. */
  entryOf(text: string): string | undefined {
    return this.rows.get(text);
  }

  private flushIfOpen(): void {
    if (this.open) this.flush({ stopReason: "stop" });
  }

  private parts(): Part[] {
    this.open ??= { parts: [], at: this.iso() };
    return this.open.parts;
  }

  private flush(extra: Entry = {}): void {
    const open = this.open;
    this.open = undefined;
    if (!open || open.parts.length === 0) return;
    this.message({ role: "assistant", content: open.parts, ...extra }, open.at);
  }

  private message(body: Entry, at?: string): string {
    return this.entry({
      type: "message",
      message: { ...body, timestamp: Date.parse(at ?? this.iso()) },
    });
  }

  private entry(fields: Entry): string {
    const id = randomBytes(4).toString("hex");
    this.append({ ...fields, id, parentId: this.leaf, timestamp: this.iso() });
    this.leaf = id;
    return id;
  }

  private append(entry: Entry): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

/**
 * The history rows an existing record already holds. An assistant message
 * whose parts carry a tool call was written from the stream, not from
 * history, so it is not one of them; every other message row is.
 */
function conversationRows(path: string): number {
  let rows = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (entry.type !== "message") continue;
      const content = entry.message?.content;
      const toolCall =
        Array.isArray(content) &&
        content.some((part) => (part as { type?: string })?.type === "toolCall");
      if (!toolCall) rows += 1;
    } catch {
      // A torn line is not a row.
    }
  }
  return rows;
}

/** The contract fields every backend's stamp records, in this backend's snake_case dialect. */
function contractData(stamp: ContractStamp, instructionsSha?: string): Record<string, unknown> {
  return {
    version: stamp.version,
    prompt_sha: stamp.promptSha,
    ...(instructionsSha ? { instructions_sha: instructionsSha } : {}),
    tools_sha: stamp.toolsSha,
  };
}

/** The canonical key of a contract stamp, so resume compares every field, not instructions alone. */
export function contractKey(
  stamp: ContractStamp | undefined,
  instructionsSha?: string,
): string | undefined {
  return stamp ? JSON.stringify(canonicalStamp(contractData(stamp, instructionsSha))) : undefined;
}

/** Only the keys the contract stamp reads, so an older entry's extra fields never defeat the compare. */
function canonicalStamp(data: Record<string, unknown>): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  for (const key of ["version", "prompt_sha", "instructions_sha", "tools_sha"]) {
    if (data[key] !== undefined) canonical[key] = data[key];
  }
  return canonical;
}

/** The newest full-history cursor an earlier open wrote, when it has one. */
function historyCursor(path: string): number | undefined {
  let found: number | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        customType?: string;
        data?: unknown;
      };
      if (entry.type !== "custom" || entry.customType !== HISTORY_CURSOR_ENTRY) continue;
      const read =
        entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
          ? (entry.data as Record<string, unknown>).read
          : undefined;
      if (typeof read === "number" && Number.isInteger(read) && read >= 0) found = read;
    } catch {
      // A torn line is not a cursor.
    }
  }
  return found;
}

/** The newest `fm-contract` entry in a record this app wrote earlier. */
function lastContractData(path: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        customType?: string;
        data?: unknown;
      };
      if (entry.type !== "custom" || entry.customType !== CONTRACT_ENTRY) continue;
      if (entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
        found = entry.data as Record<string, unknown>;
      }
    } catch {
      // A torn line is not a row.
    }
  }
  return found;
}

function lastEntryId(path: string): string | null {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index] ?? "") as Entry;
      if (typeof entry.id === "string" && entry.type !== "session") return entry.id;
    } catch {
      // A torn last line is skipped.
    }
  }
  return null;
}
