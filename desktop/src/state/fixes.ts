import { applyRequest, findings, folderAction, folderStep, planButtons, planOutcome, planQuestion, planRequest, readPlan, waitsFor, type Handover, type Plan, type PlanButton } from "../fixes-model";
import { codeOf } from "../lib/bridge";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { DaemonRefusal, forTerminal } from "../model";
import type { Part } from "../question";
import type { Context } from "./context";
import type { Service } from "./service";

/** What is wrong, and the buttons that put it right. */
export interface Fix {
  readonly plan: Plan;
  readonly found: readonly string[];
  /** What Cotal would do, or else the first thing the person can do. */
  readonly button?: PlanButton;
  /** What else the person can do about the rest of it. */
  readonly others: readonly PlanButton[];
  readonly question?: readonly Part[];
  /** The person chose the button and has more to know before it goes ahead. */
  readonly asking: boolean;
  readonly askingFolder?: true;
  /** Nothing could be checked yet, and what was found says why. Cotal looks again by itself. */
  readonly waits?: true;
}

export interface FixesState {
  readonly all: Readonly<Record<string, Fix>>;
  /** Why Cotal couldn't look for problems, once trying again by itself didn't help. */
  readonly unread?: unknown;
}

const HERE = "", WAIT_MS = 5_000, MISSED_MS = 10_000, MISSES = 3;
/** The work of one row: its way out, and where its progress is said. */
interface Work { readonly signal: AbortSignal; readonly line: (line: string) => void }

/** What Cotal finds wrong on this computer. It is looked for by itself, and only the person's button changes anything. */
export class Fixes extends Store<FixesState> {
  /** An update that is still handing the service over. */
  handover: () => Handover | undefined = () => undefined;
  /** Something was put right, so what other parts of the window know may be older than that. */
  applied: () => void = () => {};
  /** What the person calls a space. */
  label: (space: string) => string = space => space;
  private asked = 0;
  /** The last answer taken for each place, by when it was asked for. */
  private readonly taken = new Map<string, number>();
  private later: ReturnType<typeof setTimeout> | undefined;
  private misses = 0;
  private triedRemoved = false;
  /** What the window says about a folder question that counted for nothing any more. The next press takes it back, and so does a later look
   *  that finds the folder in order. */
  private outdated: number | undefined;
  constructor(private readonly app: Context, private readonly service: Service) { super({ all: {} }); }

  of(space = HERE): Fix | undefined { return this.get().all[space]; }

  /** Look for what is wrong with the service, or with one space. `pressed` is the button the person chose before this look. */
  async look(space = HERE, signal?: AbortSignal, pressed?: string): Promise<Fix | undefined> {
    const n = ++this.asked;
    const plan = readPlan(await this.app.bridge.request(planRequest(space || undefined, this.handover()), { signal }), this.app.facts.get().platform), before = this.of(space);
    // A later check has already said more than this one.
    if (n < (this.taken.get(space) ?? 0)) return before;
    this.taken.set(space, n);
    const wait = waitsFor(plan);
    if (space === HERE) { this.misses = 0; this.set({ unread: undefined }); this.lookLater(wait !== undefined); }
    // A question that is open stays open while what it asks about is still all there is.
    if (before?.asking && JSON.stringify(before.plan) === JSON.stringify(plan)) return before;
    const found = wait === undefined ? findings(plan.steps, this.label) : [wait, ...findings(plan.steps, this.label)], [button, ...others] = planButtons(plan, this.app.facts.get().platform);
    if (space === HERE && this.outdated !== undefined && !plan.steps.some(({ step, outcome }) => outcome !== "ok" && (step === "folder-permissions" || step === "cotal-home"))) this.takeBack();
    const fix: Fix | undefined = found.length ? { plan, found, asking: false, button, others, question: planQuestion(plan, { name: this.label, pressed }), ...(wait === undefined ? {} : { waits: true }) } : undefined;
    this.put(space, fix);
    return fix;
  }

  private takeBack(): void {
    if (this.outdated !== undefined) this.app.untell(this.outdated);
    this.outdated = undefined;
  }

  private lookLater(waits: boolean): void {
    clearTimeout(this.later);
    if (waits) this.later = setTimeout(() => { if (this.of()?.waits) void this.look().catch(() => this.lookLater(true)); }, WAIT_MS);
  }

  /** The package the service is registered with was removed and nothing runs, so this app takes the service over. It looks once for each opening
   *  of the window, and goes ahead only where nothing else is changed and no agent stops with it. Anything else is the card, with its button. */
  async takeOverRemoved(): Promise<void> {
    if (this.triedRemoved) return;
    this.triedRemoved = true;
    const fix = await this.look().catch(() => undefined), owner = fix?.plan.steps.find(step => step.step === "service-owner");
    if (!fix || fix.button?.act !== "apply" || owner?.removed !== true || owner.consent !== "takeover" || owner.keepsAgents || owner.agentsUnknown || owner.agents?.length) return;
    if (fix.plan.steps.some(step => step !== owner && step.outcome !== "ok" && step.outcome !== "unchecked")) return;
    await this.run(HERE, "Moving the background service to this app…", work => this.apply(HERE, fix, work));
  }

  /** The look nobody asked for. One that fails is tried a few times more, and after that Settings offers it. */
  async watch(again = false): Promise<void> {
    if (!again) this.misses = 0;
    try { await this.look(); }
    catch (error) {
      clearTimeout(this.later);
      if (++this.misses > MISSES) this.set({ unread: error });
      else this.later = setTimeout(() => void this.watch(true), MISSED_MS);
    }
  }

  /** The person's own look. */
  check(): Promise<void> {
    return this.app.operations.run("fix", { label: "Checking this computer…", failure: "Cotal couldn't check this computer" }, async ({ signal }) => { await this.look(HERE, signal); });
  }

  /** The button beside what was found. `shown` is what the person saw when they pressed it. When a check has found something else by then,
   *  that is on the page now with its own button, and nothing is sent. */
  choose(space = HERE, shown = this.of(space)): Promise<void> {
    const fix = this.of(space);
    if (fix !== shown || fix?.button?.act !== "apply") return Promise.resolve();
    if (fix.question && !fix.asking) {
      // What is wrong can be known before the spaces' own names are, so the question is worded when it is asked.
      this.put(space, { ...fix, asking: true, question: planQuestion(fix.plan, { name: this.label }) });
      return Promise.resolve();
    }
    return this.run(space, fix.button.doing, work => this.apply(space, fix, work));
  }

  chooseFolder(shown: Fix): Promise<void> {
    const folder = folderStep(shown.plan);
    if (shown !== this.of() || !folder?.digest) return Promise.resolve();
    if (!shown.askingFolder) {
      this.put(HERE, { ...shown, asking: true, askingFolder: true });
      return Promise.resolve();
    }
    return this.run(HERE, folderAction(this.app.facts.get().platform).doing, work => this.apply(HERE, shown, work, folder.digest));
  }

  /** The button on a space's own row already said what it does. It goes ahead when that is still the one change there is, and asks first
   *  when there is another, or more to know. `stands` says by the service's last word whether what the button is for is still wrong. */
  settle(space: string, pressed: string, doing: string, stands: () => boolean = () => true): Promise<void> {
    return this.run(space, doing, async work => {
      const fix = await this.settled(space, pressed, work);
      // The service puts some things right by itself. The row says so then, and nothing failed.
      if (!fix && await this.service.read({ signal: work.signal }) && !stands()) return;
      if (!fix?.button || fix.button.act === "folder") throw new DaemonRefusal("OPERATION_FAILED", fix ? fix.found.join(" ") : "Cotal found nothing it can change here. Check again in a moment.");
      if (fix.question) this.put(space, { ...fix, asking: true });
      else if (fix.button.act === "apply") await this.apply(space, fix, work);
    });
  }

  dismiss(space = HERE): void {
    const fix = this.of(space);
    if (space) this.put(space, undefined); else if (fix) this.put(space, { ...fix, asking: false, askingFolder: undefined });
  }

  /** What is wrong, once nothing else changes the service. That ends by itself, so whoever pressed a button waits for it on their row. */
  private async settled(space: string, pressed: string, { signal, line }: Work): Promise<Fix | undefined> {
    let fix = await this.look(space, signal, pressed);
    for (; fix?.waits; fix = await this.look(space, signal, pressed)) { line(fix.found[0]!); await pause(WAIT_MS, signal); }
    return fix;
  }

  /** The button on a change that didn't finish. Nothing the person said before counts any more: Cotal reads what is wrong now and asks
   *  about that. */
  private again(space: string): Promise<void> {
    return this.run(space, "Checking…", async work => {
      const fix = await this.settled(space, "", work);
      if (fix?.question) this.put(space, { ...fix, asking: true });
    });
  }

  private run(space: string, label: string, work: (work: Work) => Promise<void>): Promise<void> {
    return this.app.operations.run(space ? `space:${space}` : "fix", { label, failure: "This didn't finish", again: () => void this.again(space) },
      ({ signal, update }) => work({ signal, line: line => { if (!forTerminal(line)) update({ line }); } }));
  }

  private async apply(space: string, fix: Fix, { signal, line }: Work, folderDigest?: string): Promise<void> {
    this.put(space, undefined);
    this.takeBack();
    let more = false, outdated: number | undefined;
    // Windows answers about its folder with the command that restores the old access list, on a line of its own.
    const windowsFolder = folderDigest !== undefined && this.app.facts.get().platform === "win32";
    const tell = (lines: readonly string[]) => { const [text = "", command] = windowsFolder ? lines.join(" ").split("\n") : [lines.join(" ")]; this.app.tell(text, false, command); };
    try {
      const request = folderDigest ? { op: "repair-apply", digest: folderDigest, consent: ["fix-file-access"] }
        : applyRequest(fix.plan, space || undefined, this.handover());
      const { done, failed, unchecked, yours, ...left } = planOutcome(await this.app.bridge.request(request, { signal, onEvent: frame => { if (frame.line) line(frame.line); } }), this.label);
      if (done.length) this.service.putRight();
      if (folderDigest && unchecked && done.length) tell(done);
      if (failed && !(folderDigest && unchecked)) throw new DaemonRefusal("OPERATION_FAILED", [...done, done.length ? "The next step didn't finish." : "", failed].filter(Boolean).join(" "));
      if (unchecked) throw new DaemonRefusal("OPERATION_UNKNOWN", folderDigest ? failed ?? "Cotal couldn't check this computer again. Check again." : [...done, "Cotal couldn't check this computer again, so it can't tell whether that was all."].join(" "));
      // The card says what is left on this computer. A space has none, so what only the person can do about it is said here.
      const said = [...done, ...space ? yours : []];
      if (said.length) tell(said);
      more = left.more;
    } catch (error) {
      if (signal.aborted || codeOf(error) !== "PLAN_CHANGED") throw error;
      if (folderDigest)
        outdated = this.app.tell("Something changed since this check, or it's more than 10 minutes old. Check again. Nothing was changed.", true);
      more = true;
    } finally {
      await this.service.read();
      // What is left, if anything, is shown with its own button. A space's row asks about what Cotal would do there next.
      if (!space) await this.watch();
      else if (more) await this.look(space, signal, "").then(next => { if (next?.question) this.put(space, { ...next, asking: true }); });
      this.applied();
      this.outdated ??= outdated;
    }
  }

  private put(space: string, fix: Fix | undefined): void {
    const { [space]: _, ...all } = this.get().all;
    this.set({ all: fix ? { ...all, [space]: fix } : all });
  }
}
