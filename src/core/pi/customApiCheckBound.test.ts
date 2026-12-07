// Intent: the approved plan part level-check-time (INF-9929) for outside issue
// #352: each reasoning level gets its own 60 seconds, and a model's check never
// runs past (levels + 1) x 60 seconds, where levels is how many reasoning
// levels the check may test, at least one; for Find when checking, the listed
// levels or Low, Medium and High, whichever are more.
//
// Bounded check: every subject below, from no level to all six, against every
// way a gateway can run out the clock - silent from each request on, sending
// headers and then never ending from each request on, or answering each
// request just under or just over a minute - on a fake clock, with the real
// check, Pi's readers and the frame guard.
import { CUSTOM_LISTED_LEVELS, type CustomListedLevel } from "@shared/customApi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startTimedGateway,
  type TimedGatewayOptions,
} from "../../../tests/helpers/timedClaudeGateway";
import { type CustomConnectionCandidate, checkCustomApiModel } from "./customApiCheck";
import { customCapabilities, customStatedCapabilities } from "./customApiModels";

const BASE = "http://127.0.0.1:9/v1";
const MINUTE = 60_000;
/** More requests than any subject below sends, so every request is a stall point. */
const MOST_REQUESTS = 20;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Subject = { name: string; candidate: CustomConnectionCandidate; levels: number };

function candidate(
  protocol: CustomConnectionCandidate["protocol"],
  extra: Partial<CustomConnectionCandidate> = {},
): CustomConnectionCandidate {
  return {
    protocol,
    model: "claude-gateway-model",
    baseUrl: BASE,
    mode: "local",
    credential: { kind: "bearer", key: "lab-key-not-a-real-key-0123456789" },
    credentialRevision: "lab-revision",
    limits: { context: 200_000, output: 32_000 },
    storage: { kind: "no-store" },
    ...extra,
  };
}

/** A Messages line whose stated reasoning offers exactly these levels. */
function stated(levels: readonly CustomListedLevel[]) {
  const map = Object.fromEntries(
    CUSTOM_LISTED_LEVELS.map((level) => [level, levels.includes(level) ? level : null]),
  );
  return customStatedCapabilities("anthropic-messages", {
    discovered: "messages",
    thinkingLevelMap: { off: "none", ...map } as never,
    compat: { forceAdaptiveThinking: true },
  });
}

const subjects: Subject[] = [];
for (let count = 0; count <= CUSTOM_LISTED_LEVELS.length; count++) {
  const levels = CUSTOM_LISTED_LEVELS.slice(0, count);
  subjects.push({
    name: `Messages offering ${count} levels`,
    candidate: candidate("anthropic-messages", count ? { capabilities: stated(levels) } : {}),
    levels: count,
  });
  for (const protocol of ["anthropic-messages", "openai-completions"] as const)
    subjects.push({
      name: `Find on ${protocol} with ${count} listed levels`,
      candidate: candidate(protocol, {
        findReasoning: true,
        ...(count ? { listedLevels: levels } : {}),
      }),
      levels: Math.max(3, count),
    });
}
subjects.push({
  name: "Messages with the Claude Opus 5.5 profile",
  candidate: candidate("anthropic-messages", {
    capabilities: customCapabilities(
      "anthropic-messages",
      "anthropic/claude-opus-5-5",
      undefined,
      BASE,
    ),
  }),
  levels: 5,
});

const gateways: [string, Omit<TimedGatewayOptions, "protocol">][] = [
  ["answers each request in just under a minute", { latencyMs: MINUTE - 1 }],
  ["answers each request in just over a minute", { latencyMs: MINUTE + 1 }],
];
for (let from = 1; from <= MOST_REQUESTS; from++) {
  gateways.push([`goes silent from request ${from}`, { latencyMs: 1_000, stallFrom: from }]);
  gateways.push([
    `never ends its reply from request ${from}`,
    { latencyMs: 1_000, hangsFrom: from },
  ]);
}

/** How long, on the fake clock, the check took to resolve or reject. */
async function runningTime(subject: Subject, options: Omit<TimedGatewayOptions, "protocol">) {
  const gateway = startTimedGateway({ protocol: subject.candidate.protocol as never, ...options });
  const started = Date.now();
  let ms: number | undefined;
  checkCustomApiModel(subject.candidate, undefined, () => gateway.transport).then(
    () => {
      ms = Date.now() - started;
    },
    () => {
      ms = Date.now() - started;
    },
  );
  for (let step = 0; ms === undefined && step < 5_000; step++)
    await vi.advanceTimersToNextTimerAsync();
  return { ms, requests: gateway.requests.length };
}

describe("a model's check never runs past (levels + 1) x 60 seconds", () => {
  for (const subject of subjects)
    it(subject.name, async () => {
      const bound = (Math.max(1, subject.levels) + 1) * MINUTE;
      const over: string[] = [];
      let most = 0;
      for (const [gateway, options] of gateways) {
        const { ms, requests } = await runningTime(subject, options);
        most = Math.max(most, requests);
        if (ms === undefined || ms > bound) over.push(`${gateway}: ${ms ?? "never"} ms`);
      }
      expect(over).toEqual([]);
      // Every request the subject sent was a stall point.
      expect(most).toBeLessThan(MOST_REQUESTS);
    });
});
