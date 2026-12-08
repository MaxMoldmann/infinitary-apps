import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { mcpOwnAppReturn } from "@shared/integrations";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { integrationKeys } from "../../../../../tests/helpers/integrationKeys";
import { serveSignInNotes } from "../../../../../tests/helpers/mcpSignInStandIn";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { hostEnv } from "../../../hostEnv";
import { openInMemoryDatabase } from "../../../storage/db";
import { seedTask } from "../../../tasks/seedTask";
import { TaskService } from "../../../tasks/taskService";
import { atUtilityQos } from "../../../utilityQos";
import { IntegrationSettingsStore, IntegrationsService } from "../../index";
import { mcpIntegration } from "./mcpIntegration";
import { exchangeForm } from "./ownApp";
import type { McpSavedSignIn } from "./store";

/**
 * Signing in to a web MCP server with the person's own app (INF-6451's
 * goal: "For web MCP servers that won't register Infinitary themselves
 * (such as Slack, Asana, HubSpot, Box and GitHub), let the person enter
 * their own app's ID and secret, kept in Secrets, and sign in with it").
 * The stand-in's sign-in has no registration address and knows one app the
 * person registered there by hand, which returns to one fixed address.
 */

vi.setConfig({ testTimeout: 10_000 });

vi.mock("../../../utilityQos", async (importOriginal) =>
  (await import("../../../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const task = { kind: "task", taskId: "task-1" } as const;
const APP_ID = "1234567890.0987654321";
const APP_SECRET = "own-app-secret-5f1c9e";
const closing: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** A port nothing on this computer listens on now, as the fixed return port stands in for. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function ownAppWorld(
  app: { secret?: string; clientAuth?: "client_secret_basic" | "client_secret_post" } = {},
) {
  const port = await freePort();
  const root = scratchDir("mcp-own-app-");
  const secrets = integrationKeys();
  const standIn = await serveSignInNotes("modern", {
    register: false,
    ...(app.clientAuth ? { clientAuth: app.clientAuth } : {}),
    ownApp: {
      id: APP_ID,
      redirect: mcpOwnAppReturn(port),
      ...(app.secret ? { secret: app.secret } : {}),
    },
  });
  const pages: string[] = [];
  let browsed: Promise<string> | undefined;
  const db = openInMemoryDatabase();
  const tasks = new TaskService({ db, strict: true });
  seedTask(tasks, { id: task.taskId, title: "Keep the week's notes", status: "idle" });
  let service: IntegrationsService | undefined;
  const binding = mcpIntegration({
    root,
    env: () => hostEnv(),
    belowUi: (file, args) => atUtilityQos(file, args),
    cwd: () => root,
    version: "0.0.0-test",
    changed: () => service?.changed(),
    keys: secrets.keys,
    open: async (page) => {
      pages.push(page);
      browsed = standIn.browse(page);
    },
    ownAppPort: port,
  });
  const integrations = new IntegrationsService({
    bindings: [binding],
    store: new IntegrationSettingsStore(root),
    asks: {
      keep: (taskId, ask) => tasks.delivery.keepWriteAsk(taskId, ask),
      take: (taskId, askId) => tasks.delivery.takeWriteAsk(taskId, askId),
      record: (taskId, askId, outcome) =>
        tasks.delivery.recordWriteAskOutcome(taskId, askId, outcome),
    },
  });
  service = integrations;
  closing.push(
    () => standIn.close(),
    () => {
      db.close();
    },
    () => integrations.dispose(),
  );
  return {
    service: integrations,
    root,
    port,
    secrets,
    standIn,
    pages,
    browsed: () => browsed,
    add: async (typed: { clientId: string; clientSecret?: string }) => {
      const added = await integrations.add(
        "mcp",
        { name: "Notes", runs: standIn.url },
        true,
        undefined,
        typed,
      );
      await browsed;
      return added;
    },
    list: () =>
      integrations.call(task, "Notes", "list_notes", {}, "To perform the task’s requested action."),
    row: () => integrations.view().integrations.find((one) => one.id === "mcp-notes"),
  };
}

describe("an MCP server that signs in only with the person's own app", () => {
  it("signs in with the app's ID alone, returning to the fixed address, with no registration", async () => {
    const world = await ownAppWorld();
    const { view } = await world.add({ clientId: ` ${APP_ID} ` });
    const page = new URL(world.pages[0] ?? "");
    expect(page.searchParams.get("client_id")).toBe(APP_ID);
    expect(page.searchParams.get("redirect_uri")).toBe(`http://localhost:${world.port}/callback`);
    expect(await world.browsed()).toContain("Signed in to Notes.");
    // The only client the sign-in knows is the person's own: nothing registered itself.
    expect([...world.standIn.clients.keys()]).toEqual([APP_ID]);
    expect(view.integrations.find((one) => one.id === "mcp-notes")?.health).toBe("ok");
    const entries = await world.secrets.entries();
    expect(entries.map((entry) => entry.label)).toEqual(["Notes sign-in"]);
    expect(JSON.parse(readFileSync(join(world.root, "mcp-sign-in-apps.json"), "utf8"))).toEqual({
      servers: ["mcp-notes"],
    });
    allowIntegrationReads(world.service);
    expect((await world.list()).refused).toBeUndefined();
  });

  it.each(["client_secret_basic", "client_secret_post"] as const)(
    "keeps the app's secret in Secrets alone and renews with it (%s)",
    async (clientAuth) => {
      const world = await ownAppWorld({ secret: APP_SECRET, clientAuth });
      await world.add({ clientId: APP_ID, clientSecret: APP_SECRET });
      const entries = await world.secrets.entries();
      expect(entries.map((entry) => entry.label).sort()).toEqual([
        "Notes sign-in",
        "Notes sign-in app",
      ]);
      expect(entries.every((entry) => !entry.discoverable)).toBe(true);
      const reads = [
        readFileSync(join(world.root, "mcp.json"), "utf8"),
        readFileSync(join(world.root, "mcp-sign-ins.json"), "utf8"),
        readFileSync(join(world.root, "mcp-sign-in-apps.json"), "utf8"),
        JSON.stringify(world.service.view()),
        JSON.stringify(world.service.show("Notes")),
      ];
      for (const read of reads) expect(read).not.toContain(APP_SECRET);
      // The sign-ins file keeps only fields an earlier build reads, so it still renews this one.
      const saved = JSON.parse(reads[1] ?? "") as { signIns: Record<string, unknown>[] };
      expect(saved.signIns[0]).not.toHaveProperty("ownApp");
      expect(saved.signIns[0]).toMatchObject({ clientId: APP_ID, clientAuth });

      allowIntegrationReads(world.service);
      world.standIn.expireAccess();
      expect((await world.list()).refused).toBeUndefined();
      expect(world.standIn.renewals).toHaveLength(1);
      expect(world.secrets.cards).toEqual([]);
    },
  );

  it.each(["client_secret_basic", "client_secret_post"] as const)(
    "signs in again with the same app, its secret added inside Secrets with no card (%s)",
    async (clientAuth) => {
      const world = await ownAppWorld({ secret: APP_SECRET, clientAuth });
      await world.add({ clientId: APP_ID, clientSecret: APP_SECRET });
      const app = (await world.secrets.entries()).find(
        (entry) => entry.label === "Notes sign-in app",
      );
      world.standIn.signOutThere();
      allowIntegrationReads(world.service);
      expect((await world.list()).refused).toBe("refused");
      expect(world.row()?.health).toBe("needs_reauth");

      const view = await world.service.signInAgain("mcp-notes");
      expect(await world.browsed()).toContain("Signed in to Notes.");
      expect(view.integrations.find((one) => one.id === "mcp-notes")?.health).toBe("ok");
      expect(new URL(world.pages[1] ?? "").searchParams.get("client_id")).toBe(APP_ID);
      // The app's secret keeps its one entry; the lasting key is the new sign-in's.
      const entries = await world.secrets.entries();
      expect(entries).toHaveLength(2);
      expect(entries.find((entry) => entry.label === "Notes sign-in app")?.ref).toBe(app?.ref);
      expect((await world.secrets.keys.view()).history.map((item) => item.reason)).toContain(
        m.integrationsMcpSignInReason({ name: "Notes" }),
      );
      expect(world.secrets.cards).toEqual([]);
      allowIntegrationReads(world.service);
      expect((await world.list()).refused).toBeUndefined();

      await world.service.remove("mcp-notes");
      expect(await world.secrets.entries()).toEqual([]);
      expect(existsSync(join(world.root, "mcp-sign-in-apps.json"))).toBe(false);
    },
  );

  it("names the port and its program when the fixed return port is taken", async () => {
    const world = await ownAppWorld();
    const taken: Server = createServer();
    await new Promise<void>((resolve) => taken.listen(world.port, "127.0.0.1", resolve));
    closing.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
    await expect(world.add({ clientId: APP_ID })).rejects.toThrow(
      `Port ${world.port} on this computer, where Notes's sign-in returns, is in use by another program or sign-in. Close it, then connect again.`,
    );
    expect(world.pages).toEqual([]);
    expect(world.service.view().integrations).toEqual([]);
    expect(await world.secrets.entries()).toEqual([]);
  });
});

/**
 * The rule the Secrets broker's `exchange` keeps (docs/integrations.md, "An
 * app of the person's own"): the kept app secret is added only to a trade of
 * a code for keys for that app and its resource, back to the fixed return
 * address, carrying no field such a trade does not send. Every case below:
 * each of the trade's six fields absent, right or wrong, with and without
 * one foreign field, for a sign-in with and without a kept secret.
 */
describe("the trade a kept app secret is added to", () => {
  const returnTo = mcpOwnAppReturn(47613);
  const signIn: McpSavedSignIn = {
    id: "mcp-notes",
    issuer: "https://sign-in.example",
    resource: "https://notes.example/",
    token: "https://sign-in.example/token",
    clientId: APP_ID,
    clientAuth: "client_secret_post",
    clientKey: "secret-ref-1",
    signedInAt: 1,
    ownApp: true,
  };
  const fields: [name: string, right: string, wrong: unknown][] = [
    ["grant_type", "authorization_code", "refresh_token"],
    ["code", "code-7f3a", ""],
    ["code_verifier", "verifier-9c1d", 42],
    ["redirect_uri", returnTo, "https://elsewhere.example/callback"],
    ["client_id", APP_ID, "another-app"],
    ["resource", "https://notes.example/", "https://elsewhere.example/"],
  ];
  // Fields that may be left out of a trade; the others must be there and right.
  const optional = new Set(["code_verifier", "client_id", "resource"]);

  it("is added only to a whole trade back to the fixed return address, for every case", () => {
    let cases = 0;
    let accepted = 0;
    for (let combo = 0; combo < 3 ** fields.length; combo++) {
      for (const foreign of [undefined, ["client_secret", "x"], ["scope", "chat:write"]] as const) {
        for (const kept of [true, false]) {
          const sent: Record<string, unknown> = {};
          let whole = kept && foreign === undefined;
          let state = combo;
          for (const [name, right, wrong] of fields) {
            const pick = state % 3;
            state = Math.floor(state / 3);
            if (pick === 1) sent[name] = right;
            if (pick === 2) {
              sent[name] = wrong;
              whole = false;
            }
            if (pick === 0 && !optional.has(name)) whole = false;
          }
          if (foreign) sent[foreign[0]] = foreign[1];
          const form = exchangeForm(
            sent,
            kept ? signIn : { ...signIn, clientKey: undefined },
            returnTo,
          );
          cases++;
          if (!whole) {
            expect(form, JSON.stringify({ sent, kept })).toBeUndefined();
            continue;
          }
          accepted++;
          const { client_id: _id, ...rest } = sent;
          expect(form, JSON.stringify(sent)).toEqual(rest);
        }
      }
    }
    // 3^6 field cases, three foreign-field cases, kept or not; 2^3 of them are whole trades.
    expect(cases).toBe(729 * 3 * 2);
    expect(accepted).toBe(8);
  });
});
