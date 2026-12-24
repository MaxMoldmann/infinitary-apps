import { expect, it } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { HomeDevices } from "../devices/homeDevices";
import { JCODE_CONTROL_PROFILE } from "../jcode/jcodeSession";
import { appPathsFor } from "../paths";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import type { HomePersonalSet } from "../session/homePersonalSet";
import type { SessionFactories } from "../session/session";
import { TaskService } from "../tasks/taskService";
import { startHomePlacedSessions } from "./homePlacedSessions";
import { WorkDevices } from "./workDevices";

it("gives a home that lists jcode-on-computers its Jcode placed profile without the local dev switch", async () => {
  const db = freshDatabase();
  try {
    const root = scratchDir("infinitary-home-placed-jcode-");
    const placed = startHomePlacedSessions({
      tasks: new TaskService({ db, now: () => Date.now() }),
      paths: appPathsFor(root),
      beforeAct: async () => {},
      homeDevices: {
        work: new WorkDevices(),
        pairing: { list: () => [], ownKeyPlacedIn: () => false },
        signIns: {
          signInsOf: async () => null,
          lastSaid: () => null,
          refresh: async () => false,
        },
        sshConnections: { state: () => undefined },
        reachOf: () => undefined,
        updatingOf: () => false,
      } as unknown as HomeDevices,
      browsers: () => undefined,
      sessionFactories: {
        pi: {
          backend: "pi",
          controlProfile: PI_CONTROL_PROFILE,
          open: async () => {
            throw new Error("not used in this case");
          },
        },
      } satisfies SessionFactories,
      repos: { get: () => undefined, list: () => [] },
      workspace: {
        ensureDefaultRepo: async () => root,
        dispatchBase: async () => ({ sha: "0".repeat(40), ref: "main", fetch: "none" }),
      },
      folderMissing: () => "missing",
      quotaCatalogModels: () => [],
      scheduleWorkPresentation: () => {},
      broadcastEvent: () => {},
      now: () => 0,
      homePersonalSet: { onChange: () => {} } as unknown as HomePersonalSet,
      selectors: () => computerSelectors(() => null),
    });
    const profiles = (placed as unknown as { options: { profiles: Record<string, unknown> } })
      .options.profiles;
    expect(profiles.jcode).toBe(JCODE_CONTROL_PROFILE);
  } finally {
    db.close();
  }
});
