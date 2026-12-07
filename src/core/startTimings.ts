import { performance } from "node:perf_hooks";

/**
 * Records how long each named core start step took and writes one `[start]`
 * line per step (plus total) to stdout / `run.log` (INF-9443, INF-9464).
 */
export class StartTimings {
  private readonly startedAt: number;
  private lastAt: number;

  constructor(
    private readonly log: (line: string) => void = (line) => console.info(line),
    private readonly now: () => number = () => performance.now(),
  ) {
    this.startedAt = this.now();
    this.lastAt = this.startedAt;
  }

  /** Records elapsed time since the previous mark (or start). */
  mark(step: string): number {
    const at = this.now();
    const durationMs = Math.max(0, at - this.lastAt);
    this.lastAt = at;
    this.log(`[start] ${step}: ${Math.round(durationMs)} ms`);
    return durationMs;
  }

  /** Records total elapsed time since `StartTimings` was constructed. */
  finish(): number {
    const durationMs = Math.max(0, this.now() - this.startedAt);
    this.log(`[start] total: ${Math.round(durationMs)} ms`);
    return durationMs;
  }
}

/**
 * The moments of a window's launch, in the order a launch reaches them, each
 * with the words its `[launch]` line names it by. The process's start is the
 * zero every moment is counted from.
 */
// i18n-exempt: log line words, read in the window's output by whoever measures a launch, never shown
export const LAUNCH_MARKS = {
  appReady: "app ready",
  windowCreated: "window created",
  firstFrame: "first frame",
  firstMateConnected: "first mate connected",
} as const;
export type LaunchMark = keyof typeof LAUNCH_MARKS;

/**
 * Records when the window's process reached each moment of its launch, in
 * milliseconds from the process's start, and writes one `[launch]` line per
 * moment, as `StartTimings` does for the core's steps. Each moment counts
 * once: a window opened again later, or a first mate that welcomes the
 * window again, is not the launch.
 */
export class LaunchMarks {
  private readonly reached = new Map<LaunchMark, number>();

  /**
   * `now` reads milliseconds since the process started: Node's
   * `performance.now()` counts from its own start, so nothing in the
   * process runs before zero.
   */
  constructor(
    private readonly log: (line: string) => void = (line) => console.info(line),
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Records `mark` the first time it comes, and answers its time from the process's start. */
  mark(mark: LaunchMark): number {
    const kept = this.reached.get(mark);
    if (kept !== undefined) return kept;
    const at = Math.max(0, this.now());
    this.reached.set(mark, at);
    this.log(`[launch] ${LAUNCH_MARKS[mark]}: ${Math.round(at)} ms`);
    return at;
  }

  /** Each moment reached so far, by its time from the process's start. */
  read(): Partial<Record<LaunchMark, number>> {
    return Object.fromEntries(this.reached);
  }
}
