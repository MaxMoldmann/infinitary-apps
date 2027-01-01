import type { IncomingMessage, ServerResponse } from "node:http";
import { type NotesHttpServer, type StandInEra, serveNotesHttp } from "./mcpStandIn";

/** A token a YouTrack profile might hand out; the stand-in instance takes it until a test moves `valid`. */
export const YOUTRACK_TOKEN = "perm:bWlh.NjEtMQ==.8Qk3ZxT2vYw9LmC4pRb7Yd1HnUe5Jg";
/** A second token, for an instance that revoked the first or a token it never made. */
export const YOUTRACK_NEXT_TOKEN = "perm:bWlh.NjEtMg==.Zp4Hc8Ls2Vt6NqA9Rw3Ed7KyMb1XuF";

export type YouTrackSeen = { path: string; bearer: string | undefined };

export type YouTrackStandIn = {
  http: NotesHttpServer;
  /** The instance's address, as a person writes it: no `/mcp` on the end. */
  address: string;
  state: {
    /** The token the instance takes; any other is refused as YouTrack refuses one. */
    valid: string;
    /** Every request that reached it, with the bearer it carried. */
    seen: YouTrackSeen[];
    /** False: the address answers as some other web server does, with no JSON. */
    asYouTrack: boolean;
  };
};

/**
 * A YouTrack instance as its own API and MCP server answer (docs/integrations.md,
 * "YouTrack"): `/api/users/me` says whose the valid token is, and the MCP
 * server at `/mcp` takes the same token as a bearer, the notes stand-in's tools
 * behind it. The two answers are what the app reads to know an address is
 * YouTrack and a token is refused.
 */
export async function serveYouTrack(
  era: StandInEra,
  who = { login: "mia", name: "Mia Lind" },
): Promise<YouTrackStandIn> {
  const state: YouTrackStandIn["state"] = { valid: YOUTRACK_TOKEN, seen: [], asYouTrack: true };
  const bearerOf = (request: IncomingMessage) =>
    /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  const refuse = (reply: ServerResponse) => {
    reply.writeHead(401, { "content-type": "application/json" });
    reply.end(JSON.stringify({ error: "Unauthorized", error_description: "Invalid token" }));
  };
  const http = await serveNotesHttp(
    era,
    () => [],
    (request, reply) => {
      if (!request.url?.startsWith("/api/users/me")) return false;
      state.seen.push({ path: "/api/users/me", bearer: bearerOf(request) });
      if (!state.asYouTrack) {
        reply.writeHead(404, { "content-type": "text/html" });
        reply.end("<html>Not here</html>");
      } else if (bearerOf(request) !== state.valid) refuse(reply);
      else {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify(who));
      }
      return true;
    },
    undefined,
    (reply, _body, bearer) => {
      state.seen.push({ path: "/mcp", bearer });
      if (bearer === state.valid) return false;
      refuse(reply);
      return true;
    },
  );
  return { http, address: http.url.replace(/\/mcp$/, ""), state };
}
