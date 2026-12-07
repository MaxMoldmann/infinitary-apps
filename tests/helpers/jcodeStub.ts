import { createServer, type Server, type ServerResponse } from "node:http";

/**
 * The stub this backend's harness plays the model with: an OpenAI-compatible
 * chat-completions endpoint that streams the same replies the session
 * contract asks for (`ContractReply`), in the dialect Jcode's
 * `openai-compatible` provider speaks (`docs/jcode-client.md`).
 *
 * Nothing reaches the network: the daemon is pointed at this server by its
 * own `config.toml` in the harness's private home, and no provider key is
 * the person's.
 */

export type StubReply =
  | { text: string }
  /**
   * `repeat` asks for one more call once the conversation already holds a tool
   * result, which a resumed conversation always does; the handler that runs
   * that call is what such a case measures. It clears itself with the call it
   * asks for, so the turn ends on `answer` rather than calling again forever.
   */
  | { tool: string; answer: string; args?: Record<string, unknown>; repeat?: boolean }
  | "loop"
  | "hang"
  | { refuse: 401 | 403 };

export type StubRequest = {
  /** The parsed body; `raw` keeps the text for the tool-result check. */
  body: Record<string, unknown>;
  raw: string;
};

export type StubApi = {
  url: string;
  requests: StubRequest[];
  answer: (reply: StubReply) => void;
  /** Resolves when the request that has not arrived yet does. */
  nextRequest: () => Promise<void>;
  /** Requests answered and finished so far. */
  answered: () => number;
  close: () => Promise<void>;
};

type ChatMessage = { role?: string; content?: unknown; tool_calls?: unknown[] };

function messagesOf(body: Record<string, unknown>): ChatMessage[] {
  const messages = body.messages;
  return Array.isArray(messages) ? (messages as ChatMessage[]) : [];
}

function toolNameIn(body: Record<string, unknown>, wanted: string): string | undefined {
  const tools = body.tools;
  if (!Array.isArray(tools)) return undefined;
  for (const tool of tools as { function?: { name?: string } }[]) {
    const name = tool.function?.name;
    if (name === wanted) return name;
  }
  return undefined;
}

/** Whether the conversation already holds a tool result for this turn's call. */
function hasToolResult(body: Record<string, unknown>): boolean {
  return messagesOf(body).some(
    (message) =>
      message.role === "tool" ||
      (Array.isArray(message.tool_calls) && message.tool_calls.length > 0),
  );
}

export async function startJcodeStub(): Promise<StubApi> {
  const requests: StubRequest[] = [];
  const waiters: (() => void)[] = [];
  let reply: StubReply = { text: "left" };
  let answered = 0;
  const open = new Set<ServerResponse>();

  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    if (request.url?.startsWith("/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "stub-1", object: "model" }] }));
      return;
    }
    requests.push({ body, raw });
    for (const waiter of waiters.splice(0)) waiter();
    play(reply, body, response);
    response.on("close", () => {
      open.delete(response);
      answered += 1;
    });
  });

  function play(script: StubReply, body: Record<string, unknown>, response: ServerResponse): void {
    if (typeof script === "object" && "refuse" in script) {
      response.writeHead(script.refuse, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            message: script.refuse === 401 ? "Invalid API key" : "Permission denied",
            type: script.refuse === 401 ? "authentication_error" : "permission_error",
            code: script.refuse,
          },
        }),
      );
      return;
    }
    open.add(response);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    if (script === "hang") {
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-stub",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
        })}\n\n`,
      );
      return;
    }
    const base = {
      id: "chatcmpl-stub",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: body.model ?? "stub-1",
    };
    if (
      script === "loop" ||
      (typeof script === "object" &&
        "tool" in script &&
        (script.repeat === true || !hasToolResult(body)))
    ) {
      if (typeof script === "object" && "tool" in script) script.repeat = false;
      const wanted = script === "loop" ? "look_up" : script.tool;
      const name = toolNameIn(body, wanted) ?? wanted;
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${requests.length}`,
                    type: "function",
                    function: {
                      name,
                      arguments: JSON.stringify(
                        typeof script === "object" && "args" in script ? (script.args ?? {}) : {},
                      ),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        })}\n\n`,
      );
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    const text = typeof script === "object" && "tool" in script ? script.answer : script.text;
    response.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      })}\n\n`,
    );
    response.write("data: [DONE]\n\n");
    response.end();
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    answer: (next) => {
      reply = next;
    },
    nextRequest: async () => {
      const seen = requests.length;
      while (requests.length === seen) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
    },
    answered: () => answered,
    close: async () => {
      for (const response of open) response.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** One request as the contract's `ServedRequest` reads it. */
export function servedByJcodeStub(request: StubRequest): {
  system: string;
  tools: number;
  maxOutputTokens: number | undefined;
  thinking: boolean;
  coding: boolean;
  said: string;
} {
  const messages = messagesOf(request.body);
  const system = messages.find((message) => message.role === "system");
  const tools = (Array.isArray(request.body.tools) ? request.body.tools : []) as {
    function?: { name?: string };
  }[];
  const names = new Set(tools.map((tool) => (tool.function?.name ?? "").toLowerCase()));
  return {
    system: JSON.stringify(typeof system?.content === "string" ? system.content : ""),
    tools: names.size,
    maxOutputTokens:
      typeof request.body.max_tokens === "number" ? request.body.max_tokens : undefined,
    thinking: request.body.reasoning_effort !== undefined,
    coding: ["read", "bash", "edit", "write"].every((name) => names.has(name)),
    said: JSON.stringify(messages.filter((message) => message.role !== "system")),
  };
}
