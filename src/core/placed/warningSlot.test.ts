import { join } from "node:path";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { LoadLine } from "./loadLine";
import { processesFromPs } from "./processResources";

/**
 * The captain asked that at least one agent can start a run while macOS
 * reports warning. Fixture: the recorded Mac process identities from
 * processResources.test.ts, and the 11:32:53 PM MacBook page counts that
 * memoryUsed.test.ts owns. Failure: the first claim stays waiting, a second
 * starts, its reason is not pressure, or one warning reading with measured room starts both
 * runs that were already waiting.
 */
const PAGE = 16_384;
const pages = {
  free: 12_451,
  speculative: 3_279,
  inactive: 553_947,
  purgeable: 23_061,
  fileBacked: 353_399,
};
const identities =
  processesFromPs(`  118 1 118 1:17.87 45040 Tue Oct 27 11:03:36 2026
  119 1 119 0:01.46 6320 Tue Oct 27 11:03:36 2026
`) ?? [];
const lines: LoadLine[] = [];
afterEach(() => {
  for (const line of lines.splice(0)) line.dispose();
});

function macWarning(): Extract<ResourceObservation, { status: "sampled" }> {
  return {
    epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
    sequence: 1,
    status: "sampled",
    sampleMs: 2000,
    cpu: { logicalCpus: 10, idleFraction: 1 },
    memory: {
      totalBytes: 25_769_803_776,
      freeBytes: pages.free * PAGE,
      speculativeBytes: pages.speculative * PAGE,
      inactiveBytes: pages.inactive * PAGE,
      purgeableBytes: pages.purgeable * PAGE,
      fileBackedBytes: pages.fileBacked * PAGE,
      memoryPressure: "warning",
    },
  };
}

it("starts one run while macOS reports warning and holds the next for pressure", async () => {
  const rows = identities.map((row) => ({ ...row }));
  const line = new LoadLine({
    stateFile: join(scratchDir("warning-slot-"), "holds.json"),
    now: () => 0,
    processes: async () => rows,
    groupExists: () => true,
  });
  lines.push(line);
  line.observe(macWarning(), rows);
  const first = rows[0];
  const second = rows[1];
  if (!first || !second) throw new Error("The recorded process identity is missing");
  const demand = { cpu: 1, memoryBytes: 1024 ** 3 };
  expect((await line.forTask("first-agent").claim({ pid: first.pid, demand })).state).toBe(
    "running",
  );
  expect(await line.forTask("second-agent").claim({ pid: second.pid, demand })).toMatchObject({
    state: "waiting",
    reason: "pressure",
  });
});

it("starts only the first waiting run when a warning reading still has measured room", async () => {
  const rows = identities.map((row) => ({ ...row }));
  const line = new LoadLine({
    stateFile: join(scratchDir("warning-slot-waiting-"), "holds.json"),
    now: () => 0,
    processes: async () => rows,
    groupExists: () => true,
  });
  lines.push(line);
  const first = rows[0];
  const second = rows[1];
  if (!first || !second) throw new Error("The recorded process identity is missing");
  const demand = { cpu: 1, memoryBytes: 1024 ** 3 };
  expect((await line.forTask("first-agent").claim({ pid: first.pid, demand })).reason).toBe(
    "unavailable",
  );
  expect((await line.forTask("second-agent").claim({ pid: second.pid, demand })).reason).toBe(
    "unavailable",
  );
  // The other admission tests' 24 GB reading, with 16 GB available, so both
  // asks fit measured room. Warning must still start only one.
  line.observe(
    {
      epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
      sequence: 1,
      status: "sampled",
      sampleMs: 2000,
      cpu: { logicalCpus: 14, idleFraction: 1 },
      memory: {
        totalBytes: 24 * 1024 ** 3,
        freeBytes: 16 * 1024 ** 3,
        availableBytes: 16 * 1024 ** 3,
        memoryPressure: "warning",
      },
    },
    rows,
  );
  const runs = line.snapshot().runs;
  expect(runs.filter((run) => run.state === "running")).toHaveLength(1);
  expect(runs.find((run) => run.state === "waiting")).toMatchObject({ reason: "pressure" });
});
