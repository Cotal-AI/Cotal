import { applyRequest, findings, planButton, planFailure, planQuestion, planRequest, readPlan, readSteps, type Handover, type Plan, type PlanButton } from "../fixes-model";
import { codeOf } from "../lib/bridge";
import { Store } from "../lib/store";
import { DaemonRefusal, forTerminal } from "../model";
import type { Context } from "./context";
import type { Service } from "./service";

/** What is wrong, and the one button that puts it right. */
export interface Fix {
  readonly plan: Plan;
  readonly found: readonly string[];
  readonly button?: PlanButton;
  readonly question?: { readonly text: string; readonly items: readonly string[] };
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
  constructor(private readonly app: Context, private readonly service: Service) { super({ all: {} }); }

  of(space = HERE): Fix | undefined { return this.get().all[space]; }

  /** Look for what is wrong with the service, or with one space. */
  async look(space = HERE, signal?: AbortSignal): Promise<Fix | undefined> {
    const plan = readPlan(await this.app.bridge.request(planRequest(space || undefined, this.handover()), { signal }), this.app.facts.get().platform);
    const found = findings(plan.steps);
    const fix: Fix | undefined = found.length ? { plan, found, asking: false, button: planButton(plan), question: planQuestion(plan) } : undefined;
    this.put(space, fix);
    return fix;
  }

  /** The button beside what was found. */
  choose(space = HERE): Promise<void> {
    const fix = this.of(space);
    if (fix?.button?.act !== "apply") return Promise.resolve();
    if (fix.question && !fix.asking) { this.put(space, { ...fix, asking: true }); return Promise.resolve(); }
    return this.run(space, fix.button.doing, work => this.apply(space, fix, work));
  }

  /** The button on a space's own row already said what it does, so it goes ahead unless there is more to know. */
  settle(space: string, doing: string): Promise<void> {
    return this.run(space, doing, async work => {
      const fix = await this.look(space, work.signal);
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
    try {
      const result = await this.app.bridge.request(applyRequest(fix.plan, space || undefined, this.handover()), { signal, onEvent: frame => { if (frame.line) line(frame.line); } });
      const failed = planFailure(readSteps(Array.isArray(result.steps) ? result.steps : [], this.app.facts.get().platform));
      if (failed) throw new DaemonRefusal("OPERATION_FAILED", failed);
    } catch (error) {
      if (signal.aborted || codeOf(error) !== "PLAN_CHANGED") throw error;
    } finally {
      await this.service.read();
      // What is left, if anything, is shown with its own button. A space's row says it by itself.
      if (!space) await this.look().catch(() => undefined);
      this.applied();
    }
  }

  private put(space: string, fix: Fix | undefined): void {
    const { [space]: _, ...all } = this.get().all;
    this.set({ all: fix ? { ...all, [space]: fix } : all });
  }
}
