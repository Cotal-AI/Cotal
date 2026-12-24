export const managerStartupSilenceMs = 90_000;

const completedWork = [
  /^manager registration: read (\d+) of (\d+) retained credential rows$/,
  /^manager registration: revoked (\d+) of (\d+) superseded credential rows$/,
  /^manager registration: verified (\d+) of (\d+) contract artifacts$/,
  /^manager registration: verified eviction for (\d+) superseded holders$/,
  /^manager startup: examined (\d+) of (\d+) predecessor goals$/,
];

/** Observations are local to one launch, including the high-water mark of work that can retry. */
export class ManagerStartProgress {
  private readonly started = performance.now();
  private lastProgress = this.started;
  private readonly stages = new Set<string>();
  private readonly completed = new Map<number, number>();
  private progress = 0;
  private sealed = false;
  lastLine?: string;
  lastEvidence?: string;

  milestone(stage: string): boolean {
    if (this.sealed || this.stages.has(stage)) return false;
    this.stages.add(stage);
    return this.advance(stage);
  }

  line(line: string): boolean {
    if (this.sealed) return false;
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
    return { progress: this.progress, elapsedSeconds: Math.floor((performance.now() - this.started) / 1000), lastLine: this.lastLine };
  }
}
