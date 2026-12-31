export const managerStartupSilenceMs = 90_000;

const completedWork = [
  /^manager registration: read (\d+) of (\d+) retained credential rows$/,
  /^manager registration: revoked (\d+) of (\d+) superseded credential rows$/,
  /^manager registration: verified (\d+) of (\d+) contract artifacts$/,
  /^manager registration: verified eviction for (\d+) superseded holders$/,
  /^manager startup: examined (\d+) of (\d+) predecessor goals$/,
];

/** The part of its start that an agent host is in. The desktop app has a sentence for each. */
export type ManagerStartStep = "asking" | "checking" | "clearing" | "joining" | "resuming";

/** The lines that belong to each part. A line that counts also says how far that part is. */
const steps: readonly (readonly [ManagerStartStep, RegExp])[] = [
  ["asking", /^manager startup: requesting remote authority /],
  ["checking", /^manager registration: verif(?:ying|ied) (?:(\d+) of )?(\d+) contract artifacts/],
  ["clearing", /^manager registration: (?:read|revoked) (\d+) of (\d+) (?:retained|superseded) credential rows$/],
  ["joining", /^manager startup: activating registered instance /],
  ["resuming", /^manager startup: (?:reconciling|examined (\d+) of (\d+)) predecessor goals$/],
];

/** Observations are local to one launch, including the high-water mark of work that can retry. */
export class ManagerStartProgress {
  private readonly started = performance.now();
  private readonly startedAt = new Date().toISOString();
  private lastProgress = this.started;
  private readonly stages = new Set<string>();
  private readonly completed = new Map<number, number>();
  private progress = 0;
  private sealed = false;
  private at?: { step: ManagerStartStep; done?: number; total?: number };
  lastLine?: string;
  lastEvidence?: string;

  milestone(stage: string): boolean {
    if (this.sealed || this.stages.has(stage)) return false;
    this.stages.add(stage);
    return this.advance(stage);
  }

  line(line: string): boolean {
    if (this.sealed || !this.counts(line)) return false;
    for (const [step, pattern] of steps) {
      const match = pattern.exec(line);
      if (match) this.at = { step, ...(match[1] === undefined ? {} : { done: Number(match[1]), total: Number(match[2]) }) };
    }
    return true;
  }

  /** Whether a line is progress. A repeated line, a count that doesn't rise and one that can't be right are none. */
  private counts(line: string): boolean {
    for (const [kind, pattern] of completedWork.entries()) {
      const match = pattern.exec(line);
      if (!match) continue;
      const done = Number(match[1]), total = match[2] === undefined ? done : Number(match[2]);
      if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done > total || done <= (this.completed.get(kind) ?? 0)) return false;
      this.completed.set(kind, done);
      this.lastLine = line;
      return this.advance(line);
    }
    const stage = line.replace(/\s+/g, " ").replace(/\d+/g, "#");
    if (!this.milestone(stage)) return false;
    this.lastEvidence = this.lastLine = line;
    return true;
  }

  private advance(evidence: string): true {
    this.lastProgress = performance.now();
    this.lastEvidence = evidence;
    this.progress++;
    return true;
  }

  silent(): boolean { return performance.now() - this.lastProgress >= managerStartupSilenceMs; }
  seal(): void { this.sealed = true; }

  status() {
    return { progress: this.progress, elapsedSeconds: Math.floor((performance.now() - this.started) / 1000), lastLine: this.lastLine, startedAt: this.startedAt, ...this.at };
  }
}
