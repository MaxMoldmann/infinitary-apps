import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { fencedSpans } from "@shared/outsideData";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { integrationKeys } from "../../../../../tests/helpers/integrationKeys";
import {
  closeOpened,
  opened,
  serviceIn,
  task,
} from "../../../../../tests/helpers/mcpIntegrationHome";
import {
  type NotesHttpServer,
  SAMPLE_NOTES,
  type StandInEra,
  serveNotesHttp,
} from "../../../../../tests/helpers/mcpStandIn";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";

vi.setConfig({ testTimeout: 15_000 });

afterEach(closeOpened);

// INA-36's plan, part youtrack-connection, from the captain: "built a
// connection to jetbrains youtrack". The stand-in below answers as a
// YouTrack instance does: `/api/users/me` says whose token it is, and its
// MCP server at `/mcp` takes the same token as a bearer and refuses any other.
describe.each(["legacy", "modern"] as const)(
  "a YouTrack instance connected with a permanent token (%s MCP)",
  (era) => {
    /** A token a YouTrack profile might hand out; the stand-in checks it. */
    const TOKEN = "perm:bWlh.NjEtMQ==.8Qk3ZxT2vYw9LmC4pRb7Yd1HnUe5Jg";
    const NEXT_TOKEN = "perm:bWlh.NjEtMg==.Zp4Hc8Ls2Vt6NqA9Rw3Ed7KyMb1XuF";

    type Seen = { path: string; bearer: string | undefined };

    /** A YouTrack instance as the stand-in serves it: who the valid token is, and every request that reached it. */
    async function instance(era: StandInEra, who = { login: "mia", name: "Mia Lind" }) {
      const state = { valid: TOKEN, seen: [] as Seen[], asYouTrack: true };
      const bearerOf = (request: IncomingMessage) =>
        /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      const refuse = (reply: ServerResponse) => {
        reply.writeHead(401, { "content-type": "application/json" });
        reply.end(JSON.stringify({ error: "Unauthorized", error_description: "Invalid token" }));
      };
      const http: NotesHttpServer = await serveNotesHttp(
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
      return { http, state, address: http.url.replace(/\/mcp$/, "") };
    }

    async function world(era: StandInEra) {
      const root = scratchDir("youtrack-row-");
      const secrets = integrationKeys();
      const one = serviceIn(root, secrets.keys);
      const started: NotesHttpServer[] = [];
      opened.push({
        service: one.service,
        close: () => {
          one.close();
          for (const http of started) void http.close();
        },
      });
      const open = async (who?: { login: string; name: string }) => {
        const served = await instance(era, who);
        started.push(served.http);
        return served;
      };
      return { ...one, root, secrets, open };
    }

    const rowOf = (service: ReturnType<typeof serviceIn>["service"], id: string) =>
      service.view().integrations.find((row) => row.id === id);
    const saved = (root: string, file: string) => readFileSync(join(root, file), "utf8");

    it("connects a row as that person, with the server's tools as actions that each ask, and one hidden key", async () => {
      const { service, root, secrets, open } = await world(era);
      const youtrack = await open();
      const { id } = await service.add("mcp", {
        name: "Work tracker",
        youtrack: { address: youtrack.address, token: TOKEN },
      });
      expect(rowOf(service, id)).toMatchObject({
        kind: "mcp",
        name: "Work tracker",
        health: "ok",
        account: "Mia Lind (mia)",
        youtrack: true,
      });
      expect(rowOf(service, id)?.actions.map(({ name, rule }) => ({ name, rule }))).toEqual([
        { name: "list_notes", rule: "ask" },
        { name: "get_note", rule: "ask" },
        { name: "add_note", rule: "ask" },
        { name: "read_resource", rule: "ask" },
      ]);
      const [entry, ...others] = await secrets.entries();
      expect(others).toEqual([]);
      expect(entry).toMatchObject({
        label: m.integrationsYouTrackKeyLabel({ name: "Work tracker" }),
        discoverable: false,
      });
      // The token sits in Secrets alone; no saved file of the app holds it.
      for (const file of ["mcp.json", "mcp-youtrack.json"])
        expect(saved(root, file)).not.toContain(TOKEN);
      // The saved MCP server list, which an older build reads strictly, gains no field of YouTrack's.
      expect(saved(root, "mcp.json").toLowerCase()).not.toContain("youtrack");
      expect(JSON.parse(saved(root, "mcp-youtrack.json"))).toEqual({
        rows: [{ id, base: youtrack.address, token: entry?.ref, account: "Mia Lind (mia)" }],
      });
    });

    it("fences a read's answer as data from outside and asks before a change", async () => {
      const { service, tasks, open } = await world(era);
      const youtrack = await open();
      const { id } = await service.add("mcp", {
        name: "Work tracker",
        youtrack: { address: youtrack.address, token: TOKEN },
      });
      allowIntegrationReads(service);
      const read = await service.call(task, "Work tracker", "list_notes", {}, "Read the issues.");
      expect(read.refused).toBeUndefined();
      const [span, ...more] = fencedSpans(read.text);
      expect(more).toEqual([]);
      expect(span).toMatchObject({ label: "mcp-data", closed: true });
      expect(span?.words).toContain(SAMPLE_NOTES[0]);
      // A change the person has not allowed waits on their approval card, and is not run first.
      const asked = await service.call(
        task,
        "Work tracker",
        "add_note",
        { text: "Close DEMO-4" },
        "Note it down.",
      );
      expect(asked).toMatchObject({ refused: "refused", asking: expect.any(String) });
      expect(tasks.get(task.taskId)?.delivery?.writeAsks?.[0]).toMatchObject({
        id: asked.asking,
        kind: "integration",
        action: "add_note",
      });
      expect(youtrack.http.book.notes).not.toContain("Close DEMO-4");
      expect(rowOf(service, id)?.health).toBe("ok");
    });

    describe("at the connect form", () => {
      it("says the address is no YouTrack and keeps no row and no key", async () => {
        const { service, root, secrets, open } = await world(era);
        const elsewhere = await open();
        elsewhere.state.asYouTrack = false;
        await expect(
          service.add("mcp", {
            name: "Not it",
            youtrack: { address: elsewhere.address, token: TOKEN },
          }),
        ).rejects.toThrow(m.integrationsYouTrackNotYouTrack({ address: elsewhere.address }));
        expect(service.view().integrations).toEqual([]);
        expect(await secrets.entries()).toEqual([]);
        expect(elsewhere.state.seen.filter(({ path }) => path === "/mcp")).toEqual([]);
        expect(() => saved(root, "mcp-youtrack.json")).toThrow();
      });

      it("says the token was refused and keeps no row and no key", async () => {
        const { service, secrets, open } = await world(era);
        const youtrack = await open();
        await expect(
          service.add("mcp", {
            name: "Work tracker",
            youtrack: { address: youtrack.address, token: NEXT_TOKEN },
          }),
        ).rejects.toThrow(m.integrationsYouTrackTokenRefused());
        expect(service.view().integrations).toEqual([]);
        expect(await secrets.entries()).toEqual([]);
        expect(youtrack.state.seen.filter(({ path }) => path === "/mcp")).toEqual([]);
      });

      it("refuses an address that holds a credential or is no web address", async () => {
        const { service, secrets } = await world(era);
        for (const address of ["not an address", "https://user:pw@example.youtrack.cloud"])
          await expect(
            service.add("mcp", { name: "Bad", youtrack: { address, token: TOKEN } }),
          ).rejects.toThrow(m.integrationsYouTrackBadAddress());
        expect(await secrets.entries()).toEqual([]);
      });
    });

    it("stops sending a refused token, asks for a new one, and ends Always allow when one is pasted", async () => {
      const { service, secrets, root, open } = await world(era);
      const youtrack = await open();
      const { id } = await service.add("mcp", {
        name: "Work tracker",
        youtrack: { address: youtrack.address, token: TOKEN },
      });
      allowIntegrationReads(service);
      expect(rowOf(service, id)?.actions.find(({ name }) => name === "list_notes")?.rule).toBe(
        "allow",
      );
      const [earlier] = await secrets.entries();

      // YouTrack revokes the token; the next call meets its refusal.
      youtrack.state.valid = NEXT_TOKEN;
      const refused = await service.call(
        task,
        "Work tracker",
        "list_notes",
        {},
        "Read the issues.",
      );
      expect(refused.refused).toBeDefined();
      expect(rowOf(service, id)?.health).toBe("needs_reauth");
      expect(JSON.parse(saved(root, "mcp-youtrack.json")).rows[0]).toMatchObject({
        id,
        signedOut: true,
      });

      // Nothing more goes out with the refused token, whichever way the row is asked.
      const sent = youtrack.state.seen.length;
      const again = await service.call(task, "Work tracker", "list_notes", {}, "Read them again.");
      expect(again.refused).toBeDefined();
      expect(youtrack.state.seen.length).toBe(sent);

      // A new token restores the row, forgets the old key and ends every earlier Always allow.
      await service.keepYouTrackToken(id, NEXT_TOKEN);
      expect(rowOf(service, id)).toMatchObject({ health: "ok", account: "Mia Lind (mia)" });
      expect(rowOf(service, id)?.actions.find(({ name }) => name === "list_notes")?.rule).toBe(
        "ask",
      );
      const [entry, ...others] = await secrets.entries();
      expect(others).toEqual([]);
      expect(entry?.ref).not.toBe(earlier?.ref);
      expect(saved(root, "mcp-youtrack.json")).not.toContain("signedOut");
      expect(saved(root, "mcp-youtrack.json")).not.toContain(NEXT_TOKEN);
    });

    it("keeps the old key and row when a pasted token is refused too", async () => {
      const { service, secrets, open } = await world(era);
      const youtrack = await open();
      const { id } = await service.add("mcp", {
        name: "Work tracker",
        youtrack: { address: youtrack.address, token: TOKEN },
      });
      const [earlier] = await secrets.entries();
      await expect(service.keepYouTrackToken(id, NEXT_TOKEN)).rejects.toThrow(
        m.integrationsYouTrackTokenRefused(),
      );
      const [kept, ...others] = await secrets.entries();
      expect(others).toEqual([]);
      expect(kept?.ref).toBe(earlier?.ref);
      expect(rowOf(service, id)?.health).toBe("ok");
    });

    it("gives a second instance its own row, name, rules and key", async () => {
      const { service, secrets, open } = await world(era);
      const mine = await open();
      const theirs = await open({ login: "sam", name: "Sam Ortiz" });
      const first = await service.add("mcp", {
        name: "Work tracker",
        youtrack: { address: mine.address, token: TOKEN },
      });
      const second = await service.add("mcp", {
        name: "Client tracker",
        youtrack: { address: theirs.address, token: TOKEN },
      });
      expect(first.id).not.toBe(second.id);
      expect(rowOf(service, first.id)).toMatchObject({ account: "Mia Lind (mia)" });
      expect(rowOf(service, second.id)).toMatchObject({
        name: "Client tracker",
        account: "Sam Ortiz (sam)",
      });
      expect(await secrets.entries()).toHaveLength(2);
      // A rule set on one row leaves the other alone.
      service.setRule(first.id, "list_notes", true, rowOf(service, first.id)?.runsRevision);
      expect(
        rowOf(service, second.id)?.actions.find(({ name }) => name === "list_notes")?.rule,
      ).toBe("ask");
      await service.remove(first.id);
      expect(await secrets.entries()).toHaveLength(1);
      expect(rowOf(service, second.id)?.health).toBe("ok");
    });
  },
);
