import { applyRequest, findings, planButton, planFailure, planQuestion, planRequest, readPlan, readSteps, type Handover, type Plan, type PlanButton } from "../fixes-model";
import { codeOf } from "../lib/bridge";
import { Store } from "../lib/store";
import { DaemonRefusal, forTerminal } from "../model";
import type { Part } from "../question";
import type { Context } from "./context";
import type { Service } from "./service";

/** What is wrong, and the one button that puts it right. */
export interface Fix {
  readonly plan: Plan;
  readonly found: readonly string[];
  readonly button?: PlanButton;
  readonly question?: readonly Part[];
  /** The person chose the button and has more to know before it goes ahead. */
  readonly asking: boolean;
}

const HERE = "";
/** The work of one row: its way out, and where its progress is said. */
interface Work { readonly signal: AbortSignal; readonly line: (line: string) => void }

/** What Cotal finds wrong on this computer. It is looked for by itself, and only the person's button changes anything. */
export class Fixes extends Store<{ readonly all: Readonly<Record<string, Fix>> }> {
  /** An update that is still handing the service over. */
  handover: () => Handover | undefined = () => undefined;
  /** Something was put right, so what other parts of the window know may be older than that. */
  applied: () => void = () => {};
  /** What the person calls a space. */
  label: (space: string) => string = space => space;
  constructor(private readonly app: Context, private readonly service: Service) { super({ all: {} }); }

  of(space = HERE): Fix | undefined { return this.get().all[space]; }

  /** Look for what is wrong with the service, or with one space. `pressed` is the button the person chose before this look. */
  async look(space = HERE, signal?: AbortSignal, pressed?: string): Promise<Fix | undefined> {
    const plan = readPlan(await this.app.bridge.request(planRequest(space || undefined, this.handover()), { signal }), this.app.facts.get().platform), before = this.of(space);
    // A question that is open stays open while what it asks about is still all there is.
    if (before?.asking && JSON.stringify(before.plan) === JSON.stringify(plan)) return before;
    const found = findings(plan.steps, this.label);
    const fix: Fix | undefined = found.length ? { plan, found, asking: false, button: planButton(plan), question: planQuestion(plan, { name: this.label, pressed }) } : undefined;
    this.put(space, fix);
    return fix;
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

  /** The button on a space's own row already said what it does. It goes ahead when that is still the one change there is, and asks first
   *  when there is another, or more to know. */
  settle(space: string, pressed: string, doing: string): Promise<void> {
    return this.run(space, doing, async work => {
      const fix = await this.look(space, work.signal, pressed);
      if (!fix?.button) throw new DaemonRefusal("OPERATION_FAILED", fix ? fix.found.join(" ") : "Cotal found nothing it can change here. Check again in a moment.");
      if (fix.question) this.put(space, { ...fix, asking: true });
      else if (fix.button.act === "apply") await this.apply(space, fix, work);
    });
  }

  dismiss(space = HERE): void {
    const fix = this.of(space);
    if (space) this.put(space, undefined); else if (fix) this.put(space, { ...fix, asking: false });
  }

  private run(space: string, label: string, work: (work: Work) => Promise<void>): Promise<void> {
    return this.app.operations.run(space ? `space:${space}` : "fix", { label, failure: "This didn't finish" },
      ({ signal, update }) => work({ signal, line: line => { if (!forTerminal(line)) update({ line }); } }));
  }

  private async apply(space: string, fix: Fix, { signal, line }: Work): Promise<void> {
    this.put(space, undefined);
    let changed = false;
    try {
      const result = await this.app.bridge.request(applyRequest(fix.plan, space || undefined, this.handover()), { signal, onEvent: frame => { if (frame.line) line(frame.line); } });
      const failed = planFailure(readSteps(Array.isArray(result.steps) ? result.steps : [], this.app.facts.get().platform));
      if (failed) throw new DaemonRefusal("OPERATION_FAILED", failed);
    } catch (error) {
      if (signal.aborted || codeOf(error) !== "PLAN_CHANGED") throw error;
      changed = true;
    } finally {
      await this.service.read();
      // What is left, if anything, is shown with its own button. A space's row says it by itself, except what it would do instead.
      if (!space) await this.look().catch(() => undefined);
      else if (changed) await this.look(space, signal, "").then(next => { if (next?.question) this.put(space, { ...next, asking: true }); });
      this.applied();
    }
  }

  private put(space: string, fix: Fix | undefined): void {
    const { [space]: _, ...all } = this.get().all;
    this.set({ all: fix ? { ...all, [space]: fix } : all });
  }
}
