import { randomUUID } from "node:crypto";
import { SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";
import * as m from "@shared/i18n/messages.generated";
import { youTrackMcpAddress, youTrackWhoAddress } from "@shared/youtrack";
import { z } from "zod";
import { httpSecretBroker } from "../../../secrets/httpBroker";
import { readSaved, saveWhole } from "../../savedFile";
import type { IntegrationKeys } from "../../secrets";
import {
  guardedMcpFetch,
  holdMcpDestination,
  type McpFetch,
  type McpResolver,
} from "./guardedFetch";
import { McpConnectError, McpSignedOutError, unavailableWords } from "./mcpRefusals";
import type { McpSavedServer } from "./store";

/**
 * YouTrack's rows (docs/integrations.md, "YouTrack"): which saved MCP
 * servers are a YouTrack instance reached with a permanent token, where that
 * token is kept in Secrets, and what sends it. The marks live in
 * `mcp-youtrack.json` beside `mcp.json`, a file of its own, because a build
 * that does not know them reads `mcp.json` strictly and lists no server at
 * all on a field it does not know.
 */

const YOUTRACK_FILE = "mcp-youtrack.json";
/** The broker that sends a row's token, registered once with Secrets. */
const YOUTRACK_BROKER = "mcp-youtrack-token";
/**
 * What one request to an instance may take, so a caller cannot use the token
 * for anything but MCP: the 2026-07-28 revision names its method and tool in
 * `mcp-*` headers, which a server that reads them refuses to answer without.
 */
const sent = (name: string): boolean =>
  name === "accept" || name === "content-type" || /^mcp-[a-z0-9-]+$/.test(name);
/** The longest a request waits; a tool call on an instance can be slow. */
const REQUEST_MS = 120_000;

const rowSchema = z
  .object({
    id: z.string().min(1).max(48),
    /** The instance's address without a trailing slash: its MCP server is `/mcp` beneath it. */
    base: z.string().min(1).max(2048),
    /** The Secrets entry that keeps the token. */
    token: z.string().min(1).max(200),
    /** Who the token is, as the instance answered when it was kept. */
    account: z.string().min(1).max(100).optional(),
    /** The instance refused the token: nothing is sent with it until a new one is kept. */
    signedOut: z.literal(true).optional(),
  })
  .strict();
export type SavedYouTrackRow = z.infer<typeof rowSchema>;
const fileSchema = z.object({ rows: z.array(rowSchema) }).strict();

/** The marked rows' file; its one writer is `mcpYouTrack`. */
export class YouTrackStore {
  constructor(readonly root: string) {}

  /** Every row, none when there is no file, or undefined, with a warning, when it cannot be read whole. */
  read(): SavedYouTrackRow[] | undefined {
    let raw: string;
    try {
      raw = readSaved(this.root, YOUTRACK_FILE);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
    try {
      return fileSchema.parse(JSON.parse(raw)).rows;
    } catch {
      console.warn("[integrations] the YouTrack rows file could not be read; no token is sent");
      return undefined;
    }
  }

  write(rows: readonly SavedYouTrackRow[]): void {
    saveWhole(this.root, YOUTRACK_FILE, { rows });
  }
}

export type YouTrackWays = {
  root: string;
  keys: IntegrationKeys | undefined;
  resolve?: McpResolver;
  restrict: () => boolean;
  servers: () => readonly McpSavedServer[];
  serversReadWhole: boolean;
  nameOf: (id: string) => string;
  networkOf: (id: string) => NonNullable<McpSavedServer["network"]>;
  setHealth: (id: string, health: McpSavedServer["health"]) => void;
  /** Stop a row's running link, so the next use starts one under what is kept now. */
  stop: (id: string) => Promise<void>;
  changed: () => void;
};

export type YouTrackWho = { account: string };

/**
 * The refusal words of a token or an address, thrown by `whoIs` before
 * anything is kept. Each is the person's, so the form shows them as they are.
 */
function refusal(words: string): McpConnectError {
  return new McpConnectError(words);
}

export function mcpYouTrack(ways: YouTrackWays) {
  const store = new YouTrackStore(ways.root);
  const launched = store.read();
  let saved: SavedYouTrackRow[] = launched ?? [];
  /** Rows being added or given a new token: their token is in Secrets, their file entry is not yet. */
  const pending = new Map<string, SavedYouTrackRow>();
  const nothing = (): McpFetch => async () => {
    throw new McpConnectError(m.integrationsYouTrackNoSecrets());
  };

  const rowOf = (id: string): SavedYouTrackRow | undefined =>
    saved.find((row) => row.id === id) ?? pending.get(id);
  const write = (next: SavedYouTrackRow[]) => {
    // A file that could not be read is left as it is, so rows it holds are not lost to a write.
    if (launched !== undefined) store.write(next);
    saved = next;
  };

  /**
   * Ask the instance who a token is, before the token is kept: the answer
   * is also how the address is known to be YouTrack, since every YouTrack
   * answers `/api/users/me` with the person's `login`.
   */
  const whoIs = async (
    base: string,
    token: string,
    network: NonNullable<McpSavedServer["network"]>,
  ): Promise<YouTrackWho> => {
    const url = youTrackWhoAddress(base);
    let response: Response;
    try {
      response = await guardedMcpFetch(
        holdMcpDestination(base, network, ways.restrict()),
        ways.resolve,
        undefined,
        true,
      )(url, {
        headers: {
          // i18n-exempt: the HTTP authorization scheme YouTrack names for a permanent token
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw refusal(m.integrationsYouTrackUnreachable({ address: base }));
    }
    const body: unknown = await response.json().catch(() => undefined);
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (response.ok && typeof record.login === "string") {
      const name = typeof record.name === "string" && record.name.trim() ? record.name : undefined;
      return { account: (name ? `${name} (${record.login})` : record.login).slice(0, 100) };
    }
    // YouTrack answers a refused token with a JSON error of its own; another server's 401 has none.
    if ((response.status === 401 || response.status === 403) && typeof record.error === "string")
      throw refusal(m.integrationsYouTrackTokenRefused());
    throw refusal(m.integrationsYouTrackNotYouTrack({ address: base }));
  };

  /** The request a use names, bound to one row's token and its MCP address alone. */
  const resolve = (input: unknown) => {
    const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const row = typeof given.server === "string" ? rowOf(given.server) : undefined;
    if (!row || row.signedOut) return undefined;
    const address = youTrackMcpAddress(row.base);
    if (given.url !== address) return undefined;
    if (given.method !== "POST" && given.method !== "DELETE") return undefined;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      (given.headers && typeof given.headers === "object" ? given.headers : {}) as Record<
        string,
        unknown
      >,
    ))
      if (sent(name) && typeof value === "string") headers[name] = value;
    const name = ways.nameOf(row.id);
    return {
      url: address,
      method: given.method,
      headers,
      ...(typeof given.body === "string" ? { body: given.body } : {}),
      credentials: {
        token: {
          ref: row.token,
          // i18n-exempt: the HTTP authorization scheme YouTrack names for a permanent token
          delivery: { kind: "header" as const, name: "authorization", prefix: "Bearer " },
        },
      },
      operation: m.integrationsYouTrackUseOperation({ name }),
      read: false,
      result: m.integrationsYouTrackUseResult(),
    };
  };

  let registered = false;
  const register = (keys: IntegrationKeys) => {
    if (registered) return;
    registered = true;
    keys.registerBroker(
      httpSecretBroker({
        id: YOUTRACK_BROKER,
        label: m.integrationsYouTrackUseLabel(),
        signIn: true,
        resolve,
        send: (url, init) => {
          const row = saved
            .concat([...pending.values()])
            .find((each) => youTrackMcpAddress(each.base) === url);
          const network = row ? ways.networkOf(row.id) : "public";
          return guardedMcpFetch(
            holdMcpDestination(url, network, ways.restrict()),
            ways.resolve,
            undefined,
            true,
          )(url, { ...init, signal: AbortSignal.timeout(REQUEST_MS) });
        },
      }),
    );
  };

  /** The words a signed-out row refuses a call in: the person pastes a new token. */
  const signedOutError = (id: string): McpSignedOutError =>
    // i18n-exempt: words served to the crew, which stay English
    new McpSignedOutError(
      `${ways.nameOf(id)}: YouTrack refused this row's token. Nothing is sent until the person pastes a new permanent token in Settings, Integrations.`,
    );

  /**
   * YouTrack refused a row's token: marked in memory at once so nothing more
   * is sent with it even if the file write fails, then kept, and the row asks
   * for a new token. The token stays in Secrets until a new one replaces it.
   */
  const refused = (id: string) => {
    const row = saved.find((each) => each.id === id);
    if (!row || row.signedOut) return;
    const next = saved.map((each) =>
      each.id === id ? { ...each, signedOut: true as const } : each,
    );
    saved = next;
    ways.setHealth(id, "needs_reauth");
    void ways.stop(id);
    try {
      write(next);
    } catch (error) {
      console.warn("[integrations] could not save a refused YouTrack token", error);
    }
    ways.changed();
  };

  return {
    /** False when the mark file could not be read: no row is then added or given a token, since its mark would not reach disk. */
    writable: () => launched !== undefined,
    has: (id: string) => rowOf(id) !== undefined,
    /** The marked rows, for the sweep of a token no row names. */
    rows: () => saved,
    rowOf,
    /** Hold a row being added or given a token before it is saved, so its first requests carry the token. */
    hold: (row: SavedYouTrackRow) => {
      pending.set(row.id, row);
    },
    release: (id: string) => {
      pending.delete(id);
    },
    whoIs,
    /** Mark a connected row: written before its server is, so a stop between leaves a row nothing lists, which the sweep forgets. */
    keep: (row: SavedYouTrackRow) => {
      write([...saved.filter((each) => each.id !== row.id), row]);
      pending.delete(row.id);
    },
    /** A new token for a row: the earlier one's reference answers, for Secrets to forget. */
    replace: (id: string, token: string, account: string | undefined): string | undefined => {
      const earlier = saved.find((each) => each.id === id)?.token;
      write(
        saved.map((each) =>
          each.id === id
            ? {
                id,
                base: each.base,
                token,
                ...(account ? { account } : {}),
              }
            : each,
        ),
      );
      return earlier;
    },
    /** Forget a row, answering its token's reference. */
    forget: (id: string): string | undefined => {
      const row = saved.find((each) => each.id === id);
      if (row) write(saved.filter((each) => each.id !== id));
      return row?.token;
    },
    /** Tokens no saved server has a row for, when both files read whole: a stop between the two writes. */
    orphans: (): string[] =>
      launched !== undefined && ways.serversReadWhole
        ? saved
            .filter((row) => !ways.servers().some((server) => server.id === row.id))
            .map((row) => row.token)
        : [],
    dropOrphans: () => {
      const gone = saved.filter((row) => !ways.servers().some((server) => server.id === row.id));
      if (gone.length > 0 && launched !== undefined && ways.serversReadWhole)
        write(saved.filter((row) => !gone.includes(row)));
    },
    register,
    /**
     * The fetch a row's MCP link goes through. Each request is one use of the
     * token through Secrets, which sends it to the row's MCP address alone and
     * hands back only the response; a row that asks for a new token sends
     * nothing. YouTrack's server sends nothing unasked, so the link's
     * listening stream is answered 405, which the protocol allows.
     */
    fetchOf: (id: string): McpFetch => {
      const keys = ways.keys;
      if (!keys?.shown()) return nothing();
      register(keys);
      return async (input, init = {}) => {
        const row = rowOf(id);
        if (!row || row.signedOut) throw signedOutError(id);
        const url = new URL(typeof input === "string" ? input : input.href).href;
        const method = (init.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 405 });
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((value, name) => {
          headers[name.toLowerCase()] = value;
        });
        const used = await keys.use({
          id: randomUUID(),
          reason: m.integrationsYouTrackUseReason({ name: ways.nameOf(id) }),
          broker: YOUTRACK_BROKER,
          input: {
            server: id,
            url,
            method,
            headers,
            ...(typeof init.body === "string" ? { body: init.body } : {}),
          },
        });
        const response = used.state === "completed" ? used.result : undefined;
        if (!(response instanceof Response)) {
          // A use that ran and failed may have reached the instance; any other did not start.
          if (used.state === "unknown")
            // i18n-exempt: words served to the crew, which stay English
            throw new Error("the request to YouTrack failed on its way");
          throw new McpConnectError(unavailableWords(used.why, ways.nameOf(id), "sign-in"));
        }
        if (response.status === 401) refused(id);
        return response;
      };
    },
    /** A 401 that ended a request of a YouTrack row: the row asks for a new token. */
    outBy: (id: string, error: unknown): McpConnectError | undefined => {
      if (error instanceof McpSignedOutError) return error;
      if (
        error instanceof UnauthorizedError ||
        (SdkHttpError.isInstance(error) && error.status === 401)
      ) {
        refused(id);
        return signedOutError(id);
      }
      return undefined;
    },
    signedOutError,
  };
}

export type YouTrackRows = ReturnType<typeof mcpYouTrack>;
