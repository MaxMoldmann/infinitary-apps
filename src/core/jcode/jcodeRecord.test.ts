import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HistoryMessage } from "@1jehuang/jcode-sdk";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { JcodeRecord } from "./jcodeRecord";

function messagesOf(path: string): { role: string; text: string }[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } },
    )
    .filter((entry) => entry.type === "message")
    .map((entry) => {
      const content = entry.message?.content;
      const text = Array.isArray(content)
        ? content.map((part) => (part as { text?: string }).text ?? "").join("")
        : "";
      return { role: entry.message?.role ?? "", text };
    });
}

describe("the Jcode record", () => {
  it("resumes past a skipped file-touch notice without appending the rows the notice followed again", () => {
    const dir = scratchDir("jcode-record-resume-");
    const path = join(dir, "session_a.jsonl");
    const first = new JcodeRecord(path, "session_a", dir, () => 1_000);
    first.sync([
      { role: "user", content: "first question" },
      { role: "file_activity", content: "File activity: peer changed a.ts" },
      { role: "assistant", content: "first answer" },
    ]);
    const reopened = new JcodeRecord(path, "session_a", dir, () => 2_000);
    reopened.sync([
      { role: "user", content: "first question" },
      { role: "file_activity", content: "File activity: peer changed a.ts" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ] as HistoryMessage[]);
    expect(readFileSync(path, "utf8")).not.toContain("File activity:");
    expect(messagesOf(path)).toEqual([
      { role: "user", text: "first question" },
      { role: "assistant", text: "first answer" },
      { role: "user", text: "second question" },
      { role: "assistant", text: "second answer" },
    ]);
  });
});
