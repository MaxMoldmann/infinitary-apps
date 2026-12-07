import { X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { parsePairingLink } from "@shared/devices";
import type { FmEvent } from "@shared/events";
import type { RepoView } from "@shared/repos";
import { resolveTakingWork } from "@shared/workComputer";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { setDeviceAbility } from "./abilityChanges";
import { createKeyIdentity } from "./identity";
import { DevicePairing } from "./pairing";

/**
 * The captain turning Can take work off for a computer (docs/devices.md,
 * "What a computer can do"; outside request #341): no new task is placed
 * there, its projects run on the first mate's computer after, and Activity
 * says what changed and on which computer's window. The real pairing over a
 * scratch folder; the projects are a stand-in that keeps what it was told.
 */

const made: DevicePairing[] = [];
afterEach(() => {
  for (const pairing of made.splice(0)) pairing.dispose();
});

function joined(names: string[]) {
  const pairing = new DevicePairing({
    dir: join(scratchDir("ability-changes-"), "devices"),
    onProblem: () => {},
    interfaces: () => ({}),
    ownUid: 501,
  });
  made.push(pairing);
  const ids = names.map((name) => {
    const key = createKeyIdentity(name);
    const outcome = pairing.claim(
      {
        code: parsePairingLink(pairing.invite({ kind: "mac" }).link).code,
        kind: "mac",
        name,
        user: { name: "builder", uid: 502 },
      },
      {
        headers: {},
        socket: {
          remoteAddress: "192.168.1.30",
          getPeerX509Certificate: () => new X509Certificate(key.cert),
        },
      } as unknown as IncomingMessage,
    );
    if (!outcome.ok) throw new Error(outcome.reason);
    return outcome.grant.deviceId;
  });
  return { pairing, ids };
}

function projects(runsOn: Record<string, string | null>) {
  const kept = new Map(Object.entries(runsOn));
  return {
    kept,
    list: () =>
      [...kept].map(([id, on]) => ({ id, ...(on ? { runsOn: on } : {}) }) as unknown as RepoView),
    setRunsOn: (id: string, deviceId: string | null) => {
      kept.set(id, deviceId);
      return { id, name: id, ...(deviceId ? { runsOn: deviceId } : {}) } as unknown as RepoView;
    },
  };
}

describe("turning off Can take work", () => {
  it("moves the computer's projects to the first mate's computer and says so in Activity", () => {
    const { pairing, ids } = joined(["Mac mini", "MacBook Air"]);
    const [mini, air] = ids as [string, string];
    const repos = projects({ site: mini, app: air, notes: null });
    const events: FmEvent[] = [];

    const answer = setDeviceAbility(
      { devices: pairing, repos, broadcastEvent: (event) => events.push(event) },
      mini,
      "work",
      false,
      air,
    );

    expect(answer).toEqual({ ok: true });
    expect(Object.fromEntries(repos.kept)).toEqual({ site: null, app: air, notes: null });
    expect(events).toEqual([
      {
        type: "device_ability",
        deviceId: mini,
        name: "Mac mini",
        ability: "work",
        on: false,
        changedOn: "MacBook Air",
      },
      // Settings, another computer's window and the phone read a project's Runs on again on this.
      expect.objectContaining({
        type: "repo_runs_on",
        repoId: "site",
        name: "site",
        runsOn: null,
        text: "site runs on this computer now. Its next task starts here.",
      }),
    ]);
    // A new task named for it is refused with the way to turn it back on.
    expect(() => resolveTakingWork("Mac mini", pairing.list())).toThrow(
      "Mac mini takes no work. Turn on Can take work for it in Settings → Devices.",
    );
    expect(resolveTakingWork("MacBook Air", pairing.list())).toBe(air);

    // Turned on from this computer: no projects move back, and Activity names no window.
    setDeviceAbility(
      { devices: pairing, repos, broadcastEvent: (event) => events.push(event) },
      mini,
      "work",
      true,
      undefined,
    );
    expect(Object.fromEntries(repos.kept)).toEqual({ site: null, app: air, notes: null });
    expect(events.at(-1)).toEqual({
      type: "device_ability",
      deviceId: mini,
      name: "Mac mini",
      ability: "work",
      on: true,
    });
    expect(resolveTakingWork("Mac mini", pairing.list())).toBe(mini);
  });

  it("changes nothing and says nothing when the switch is refused", () => {
    const { pairing, ids } = joined(["Mac mini"]);
    const [mini] = ids as [string];
    const repos = projects({ site: mini });
    const events: FmEvent[] = [];
    const turn = (ability: "control" | "work") =>
      setDeviceAbility(
        { devices: pairing, repos, broadcastEvent: (event) => events.push(event) },
        mini,
        ability,
        false,
        undefined,
      );

    expect(turn("control")).toEqual({ ok: true });
    expect(turn("work")).toEqual({ ok: false, refused: "last" });
    expect(Object.fromEntries(repos.kept)).toEqual({ site: mini });
    expect(events.map((event) => event.type === "device_ability" && event.ability)).toEqual([
      "control",
    ]);
  });
});

/**
 * The captain turning off Can take work for the computer that runs the first
 * mate (docs/devices.md, "The first mate's own computer"; outside request
 * #341): projects set to run there go to Automatic, one kept only there stays
 * and its tasks wait, the switch turns with no other computer taking work,
 * and its Can control never turns.
 */
describe("turning off Can take work for the first mate's computer", () => {
  function kept(repos: Record<string, { runsOn?: string; origin?: string; kind?: string }>) {
    const shapes = new Map(Object.entries(repos));
    return {
      shapes,
      list: () => [...shapes].map(([id, repo]) => ({ id, name: id, ...repo }) as RepoView),
      setRunsOn: (id: string, deviceId: string | null) => {
        const { runsOn: _, ...rest } = shapes.get(id) ?? {};
        shapes.set(id, { ...rest, ...(deviceId ? { runsOn: deviceId } : {}) });
        return { id, name: id, ...shapes.get(id) } as RepoView;
      },
    };
  }

  it("sends projects set to run there to Automatic and keeps one that exists only there", () => {
    const { pairing, ids } = joined(["Mac mini"]);
    const [mini] = ids as [string];
    const repos = kept({
      site: { origin: "https://example.com/site.git" },
      app: { origin: "https://example.com/app.git", runsOn: mini },
      notes: {},
      personal: { kind: "personal" },
    });
    const events: FmEvent[] = [];
    const options = {
      devices: pairing,
      repos,
      broadcastEvent: (event: FmEvent) => events.push(event),
      ownComputerName: "MacBook Pro",
    };

    expect(setDeviceAbility(options, "this", "control", false, undefined)).toEqual({
      ok: false,
      refused: "fixed",
    });
    expect(setDeviceAbility(options, "this", "work", false, mini)).toEqual({ ok: true });

    expect(pairing.homeTakesWork()).toBe(false);
    expect(pairing.homeAbilities()).toEqual({
      control: { on: true, fixed: "runs-first-mate" },
      work: { on: false },
    });
    expect(Object.fromEntries([...repos.shapes].map(([id, repo]) => [id, repo.runsOn]))).toEqual({
      site: "automatic",
      app: mini,
      notes: undefined,
      personal: undefined,
    });
    expect(events).toEqual([
      {
        type: "device_ability",
        deviceId: "this",
        name: "MacBook Pro",
        ability: "work",
        on: false,
        changedOn: "Mac mini",
      },
      expect.objectContaining({ type: "repo_runs_on", repoId: "site", runsOn: "automatic" }),
    ]);

    // With this computer off, the last other computer that takes work still turns off,
    // and its projects go to Automatic rather than to a computer that takes no work.
    expect(setDeviceAbility(options, mini, "work", false, undefined)).toEqual({ ok: true });
    expect(repos.shapes.get("app")?.runsOn).toBe("automatic");
  });

  it("keeps the switch across a restart of the first mate", () => {
    const dir = join(scratchDir("home-work-"), "devices");
    const open = () => {
      const pairing = new DevicePairing({
        dir,
        onProblem: () => {},
        interfaces: () => ({}),
        ownUid: 501,
      });
      made.push(pairing);
      return pairing;
    };
    const first = open();
    expect(first.homeTakesWork()).toBe(true);
    expect(first.setHomeWork(false)).toEqual({ ok: true });
    first.dispose();
    expect(open().homeTakesWork()).toBe(false);
  });
});
