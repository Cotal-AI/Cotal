/**
 * Keeps a running agent's managed skills equal to its list. The list is changed outside the agent, in
 * a folder of the agent's own store. This class notices the change, has the harness take it at a safe
 * step, reads the harness's own list back and writes what it found, so nobody has to guess whether a
 * skill is really gone. Each connector supplies the three things that differ: how its harness takes a
 * new set, how it lists its skills, and when it is safe to ask.
 */
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { rejectionText } from "@cotal-ai/core";
import { reportSkills, SKILL_REPORT_FORMAT, SKILL_VIEW_FORMAT, type SkillReport, type SkillReportState, type SkillView } from "@cotal-ai/core/agent-selection";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";

/** The env name a launch passes the agent's skill folder in. */
export const SKILLS_DIR_ENV = "COTAL_SKILLS_DIR";

/** Thrown by {@link SkillHarness.apply} when this harness version cannot change skills while it runs. */
export class SkillsNeedRestart extends Error {}

/** A native turn took the seat before a change could be applied. */
export class SkillsBusy extends Error {}

export interface SkillHarness {
  /** The harness and version, as the report names it. */
  harness: string;
  /** Whether a change may be applied now, which is between turns. */
  idle(): boolean;
  /** Make the harness offer the view's skills and no other managed ones. A person's own skills stay.
   *  Throwing leaves the set the harness had. */
  apply(view: SkillView): Promise<void>;
  /** The skills the harness itself lists now, managed or not, or undefined when it cannot say. */
  list(): Promise<{ name: string; path?: string; other?: true }[] | undefined>;
  /** Where this connector puts its links, when that is outside the agent's own skill folder. */
  links?: string;
}

/** Read a view, or undefined while there is none. */
export function readSkillView(dir: string): SkillView | undefined {
  const path = join(dir, "view.json");
  if (!existsSync(path)) return undefined;
  const view = JSON.parse(readFileSync(path, "utf8")) as SkillView;
  if (view?.format !== SKILL_VIEW_FORMAT || !Number.isSafeInteger(view.revision) || !Array.isArray(view.skills)) throw new Error(`${path} is not a ${SKILL_VIEW_FORMAT} file`);
  return view;
}

/** The real path. For something that is gone, the real path of the nearest folder that is left. */
function real(path: string): string {
  try { return realpathSync(path); }
  catch { return dirname(path) === path ? path : join(real(dirname(path)), basename(path)); }
}

/** Whether a path the harness listed is one of Cotal's own copies: in the package store, or in the
 *  agent's own skill folder, where a connector may keep links to the store. A link that was taken out
 *  of `links` leads nowhere any more, so there its place decides. */
export function managedSkillPath(path: string, store: string, dir: string, links?: string): boolean {
  const at = real(path);
  const inside = (root: string) => at === real(root) || at.startsWith(real(root) + sep);
  return inside(store) || inside(dir) || links !== undefined && !existsSync(path) && inside(links);
}

const READ_BACKS = 5;

export class SkillSync {
  private applied: number;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  /** A revision that failed or needs a restart is reported once and not tried again. */
  private settledRevision?: number;
  private readBacks = 0;

  /** `launched` is the revision of the view the launch gave the harness, and `given` its skill names. */
  constructor(private readonly dir: string, private readonly harness: SkillHarness, launched: number, private readonly pollMs = 1000, given: Iterable<string> = []) {
    this.applied = launched;
    this.given = new Set(given);
  }

  /** Start watching. The first pass reports what the harness offers from its launch. What an earlier
   *  process of this agent reported says nothing about this one, so it goes first. */
  start(): void {
    if (this.written === undefined) rmSync(join(this.dir, "report.json"), { force: true });
    this.readBacks = READ_BACKS;
    this.timer = setInterval(() => void this.settle(), this.pollMs);
    this.timer.unref();
    void this.settle();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Whether a new turn needs to wait for this sync. */
  get pending(): boolean {
    if (this.running) return true;
    try {
      const revision = readSkillView(this.dir)?.revision;
      return revision !== undefined && revision !== this.applied && revision !== this.settledRevision;
    } catch { return false; } // The watcher reports an unreadable view; it must not block a turn.
  }

  /** What a turn waits for before it starts, or undefined when no change waits. A connector awaits it
   *  before it takes anything for the turn, so a skill that was switched off is gone before the agent
   *  reads again, and a Stop never meets a turn that is taken and not running yet. */
  beforeTurn(): Promise<void> | undefined {
    return this.pending ? this.settle() : undefined;
  }

  /** A catalog that reloads asynchronously gets a bounded read back before the next request. */
  async settleBeforeTurn(): Promise<void> {
    await this.settle();
    for (let reads = 0; this.readBacks > 0 && this.harness.idle() && reads < READ_BACKS; reads++) {
      await delay(250);
      await this.settle();
    }
  }

  /** Apply a waiting change now if the harness is idle. A pass already under way may have seen the
   *  last turn still running, so this looks once more after it. It never throws. */
  settle(): Promise<void> {
    if (this.running) return this.running.then(() => this.settle());
    return this.running = this.pass().catch((error: unknown) => {
      console.error(`could not update this agent's skills: ${rejectionText(error)}`);
    }).finally(() => { this.running = undefined; });
  }

  private async pass(): Promise<void> {
    const view = readSkillView(this.dir);
    if (!view) return;
    if (view.revision === this.applied) {
      if (this.readBacks > 0 && this.harness.idle()) await this.readBack(view);
      return;
    }
    if (view.revision === this.settledRevision) return;
    if (!this.harness.idle()) return this.report(view, "waiting", { skills: this.last });
    try { await this.harness.apply(view); }
    catch (error) {
      if (error instanceof SkillsBusy) return this.report(view, "waiting", { skills: this.last });
      this.settledRevision = view.revision;
      if (error instanceof SkillsNeedRestart) return this.report(view, "needs-restart", { skills: this.last, reason: rejectionText(error) });
      // What the harness lists now is better evidence than what it listed before the failure.
      const listed = await this.harness.list().catch(() => undefined);
      if (listed) this.last = this.compare(view, listed).skills;
      return this.report(view, "failed", { skills: this.last, reason: rejectionText(error) });
    }
    this.applied = view.revision;
    this.readBacks = READ_BACKS;
    await this.readBack(view);
  }

  private last: SkillReport["skills"] = [];
  /** Every name this process was given, so a skill the harness lists without a path is not taken for a built-in one. */
  private readonly given: Set<string>;

  private compare(view: SkillView, listed: NonNullable<Awaited<ReturnType<SkillHarness["list"]>>>): ReturnType<typeof reportSkills> {
    const folder = (path: string) => real(basename(path) === "SKILL.md" ? dirname(path) : path);
    return reportSkills(view, listed, (path) => managedSkillPath(path, view.store, this.dir, this.harness.links), (actual, wanted) => folder(actual) === folder(wanted), this.given);
  }

  /** Read the harness's list and say whether it shows the view it took. A list that does not is read
   *  again on the next passes, because a harness that watches a folder needs a moment. */
  private async readBack(view: SkillView): Promise<void> {
    this.readBacks -= 1;
    for (const { name } of view.skills) this.given.add(name);
    let listed: Awaited<ReturnType<SkillHarness["list"]>>;
    try { listed = await this.harness.list(); }
    catch (error) { return this.report(view, "unconfirmed", { skills: this.last, reason: `${this.harness.harness} did not give its skill list: ${rejectionText(error)}` }); }
    if (!listed) return this.report(view, "unconfirmed", { skills: this.last, reason: `${this.harness.harness} does not give its skill list` });
    const { skills, missing, left } = this.compare(view, listed);
    this.last = skills;
    const problems = [missing.length ? `not listed as chosen: ${missing.join(", ")}` : "", left.length ? `still listed: ${left.join(", ")}` : ""].filter(Boolean);
    if (!problems.length) this.readBacks = 0;
    this.report(view, problems.length ? "unconfirmed" : "listed", { skills, ...(problems.length ? { reason: problems.join("; ") } : {}) });
  }

  private written?: string;

  private report(view: SkillView, state: SkillReportState, found: { skills: SkillReport["skills"]; reason?: string }): void {
    const body = { format: SKILL_REPORT_FORMAT, revision: view.revision, applied: this.applied, state, harness: this.harness.harness, ...found } satisfies Omit<SkillReport, "checkedAt">;
    // A waiting change is looked at every pass. Only a new fact is written.
    if (state === "waiting" && this.written === JSON.stringify(body)) return;
    this.written = JSON.stringify(body);
    writeSecretFileAtomic(join(this.dir, "report.json"), `${JSON.stringify({ ...body, checkedAt: Date.now() }, null, 2)}\n`);
  }
}

/** The standing guidance the launcher wrote for this agent, or undefined when its owner chose none. */
export function seatGuidance(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env[SKILLS_DIR_ENV]?.trim();
  if (!dir || !existsSync(join(dir, "guidance.md"))) return undefined;
  return readFileSync(join(dir, "guidance.md"), "utf8").trim() || undefined;
}

/** The sync for this process, or undefined in a session no Cotal launch gave a skill folder. */
export function skillSyncFromEnv(harness: SkillHarness, env: NodeJS.ProcessEnv = process.env): SkillSync | undefined {
  const dir = env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return undefined;
  const launched = Number(env.COTAL_SKILLS_REVISION ?? "0");
  return new SkillSync(dir, harness, launched, undefined, env.COTAL_SKILLS_NAMES?.split(",").filter(Boolean));
}

/** The env a launch sets so the seat process finds its skill folder. */
export function skillsEnv(skills: { dir?: string; view: SkillView } | undefined): Record<string, string> {
  return skills?.dir === undefined ? {} : { [SKILLS_DIR_ENV]: skills.dir, COTAL_SKILLS_REVISION: String(skills.view.revision), COTAL_SKILLS_NAMES: skills.view.skills.map(({ name }) => name).join(",") };
}
