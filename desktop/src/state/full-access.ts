import { failureOf } from "../failures";
import { codeOf, uncertain, type Answer, type Options } from "../lib/bridge";
import { Store } from "../lib/store";
import { DaemonRefusal, type Frame } from "../model";
import type { Context } from "./context";

/** What a question can lead to. Never needs none, and neither does the way from Allowed back to Not decided. */
export type Asked = "allowed" | "undecided";
export interface FullAccessState {
  /** What the last read said. "unreadable" without a `record` is a file that can't be opened, so no question can be about it. */
  readonly choice?: "undecided" | "allowed" | "never" | "unreadable";
  readonly record?: string;
  /** Nobody knows what applies now: the last read failed, or nobody saw how a change ended. The next read settles it. */
  readonly lost?: boolean;
  /** A program that was told to end a save hasn't, so that save may still come after everything that is read. The app can't tell when that is
   *  over, so it is said for as long as the window is there. */
  readonly late?: true;
  /** The question that is open, with the text that came with it. */
  readonly question?: { readonly choice: Asked; readonly text: readonly string[] };
  /** Why there is no question any more, or why a choice wasn't saved, although nothing failed. */
  readonly note?: string;
}

const KEY = "full-access";
const CHANGED = "Another choice was saved in the meantime, so nothing was changed.";

const unknownAnswer = () => new DaemonRefusal("OPERATION_FAILED", "Cotal's own program gave an answer that this window doesn't know.");
const known = (choice: unknown): choice is NonNullable<FullAccessState["choice"]> => choice === "undecided" || choice === "allowed" || choice === "never" || choice === "unreadable";
const isText = (text: unknown): text is readonly string[] => Array.isArray(text) && text.length > 0 && text.every(part => typeof part === "string" && part.trim() !== "");
/** The same failure with a button that only looks, where the usual one would offer to do it once more. */
const lookNext = (error: unknown): unknown => error instanceof DOMException || codeOf(error) === "CANCELLED" || failureOf(error, "").next !== "retry" ? error
  : new DaemonRefusal("OPERATION_FAILED", failureOf(error, "").text, undefined, undefined, { recovery: "check-again" });

/** Whether Claude Code may run here without its terminal and without asking. What gives more than there is needs a question of its own, and
 *  only that question's program can save it: the app starts it with the question and ends it with the question.
 *
 *  One thing happens here at a time. While a question opens or is open, or a choice is being saved, nothing is read beside it. When that is
 *  over, however it ended, the choice is read again, and only what a read said is shown as the choice. Only Never is sent at once, whatever runs. */
export class FullAccess extends Store<FullAccessState> {
  /** What the person began last, or the read that runs by itself. The next one takes its place, and then nothing it still brings counts. */
  private turn = new AbortController();
  /** The question that is opening or open. `ticket` is what an open one takes as its answer. It is nowhere else, and is used once. */
  private asking: { ticket?: string } | undefined;
  /** Settles once the app has answered for every program that was told to change the choice. Unset while none is, so that a read goes out at once. */
  private changing: Promise<unknown> | undefined;
  constructor(private readonly app: Context) { super({}); }

  /** Read it by itself: for a page that shows it, and after what ended here. Answers whether the choice is known now. */
  async look(): Promise<boolean> {
    const { operations } = this.app;
    if (this.get().question || operations.busy(KEY)) return false;
    const { signal } = this.next();
    if (!await this.read({ signal, background: true }).then(() => true, () => false)) return false;
    // Nobody saw how something ended here. Now it is known what came of it.
    if (operations.of(KEY)?.unseen) operations.dismiss(KEY);
    return true;
  }

  /** Read it because the person asked. */
  async check(): Promise<void> {
    if (this.app.operations.busy(KEY)) return;
    this.next();
    await this.app.operations.run(KEY, { label: "Reading your choice…", failure: "Cotal couldn't read this choice", look: true }, ({ signal }) => this.read({ signal }));
  }

  /** Ask the person. The text and the ticket come from the program that will save the answer. */
  async ask(choice: Asked): Promise<void> {
    const { bridge, operations } = this.app, { record } = this.get();
    if (record === undefined || operations.busy(KEY)) return;
    const turn = this.next(), asking: { ticket?: string } = this.asking = {};
    this.set({ note: undefined });
    let end!: (said: Frame) => void;
    const ended = new Promise<Frame>(resolve => { end = resolve; });
    const overtaken = await operations.run(KEY, { label: "Opening the question…", failure: "This question couldn't be opened", again: () => void this.check() }, async ({ signal }) => {
      const { choice: asked, ticket, text, saved } = await bridge.command("open_full_access_review", { choice, record, onEnd: this.app.native.channel(end) }, signal).catch(error => { throw lookNext(error); });
      // There is no question: another decision stands there than the one that this window shows.
      if (saved === false && ticket === undefined) return !signal.aborted;
      // One that opened after the person had left, or that doesn't say clearly what it is about, is over.
      if (signal.aborted || saved !== undefined || typeof ticket !== "string" || asked !== "allowed" && asked !== "undecided" || !isText(text)) {
        if (typeof ticket === "string") this.shut(ticket);
        signal.throwIfAborted();
        throw lookNext(unknownAnswer());
      }
      asking.ticket = ticket;
      // What the page asks is what the program holds, whatever was asked for.
      this.set({ question: { choice: asked, text } });
      void ended.then(said => this.over(asking, said));
      return false;
    });
    if (turn.signal.aborted || this.get().question) return;
    this.asking = undefined;
    await this.settle(overtaken === true);
  }

  /** The program of this question has ended before there was a yes, and says why: its time is up, or the app closed it, as an update does.
   *  It has saved nothing. A yes until then gets the same words, so only now the app lets go of the question. One that was answered or left
   *  by then, and one that opened after it, is none of its business. */
  private over(asking: { ticket?: string }, { error }: Frame): void {
    if (this.asking !== asking) return;
    this.drop();
    this.set({ note: error?.message });
    void this.look();
  }

  /** The yes to the open question. It goes out once. */
  async answer(): Promise<void> {
    const ticket = this.asking?.ticket;
    if (ticket === undefined) return;
    this.forget();
    await this.save(signal => this.app.bridge.command("answer_full_access_review", { ticket }, signal));
  }

  /** The person left the question, or can't see it any more. Whatever was asked is over. */
  close(): void {
    if (!this.asking) return;
    if (this.asking.ticket === undefined) return this.app.operations.end(KEY);
    this.drop();
    void this.look();
  }

  /** Always sent at once, whatever stands there by now, and saved as a decision of its own. What still runs here gives way. */
  never(): Promise<void> {
    this.drop();
    this.app.operations.giveWay(KEY);
    return this.save(signal => this.app.bridge.request({ op: "full-access", choice: "never" }, { signal }), () => this.never());
  }

  /** From Allowed it only takes away, so it needs no question. It ends that one decision and no later one. */
  async reset(): Promise<void> {
    const { record } = this.get();
    if (record !== undefined) await this.save(signal => this.app.bridge.request({ op: "full-access", choice: "undecided", record }, { signal }));
  }

  /** `again` does the same once more after a failure that changed nothing. Without it a failure only offers a look, since what the person
   *  chose was about one decision, and another one may stand there by then. */
  private async save(send: (signal: AbortSignal) => Promise<Answer>, again?: () => Promise<void>): Promise<void> {
    const { operations } = this.app;
    if (operations.busy(KEY)) return;
    const turn = this.next();
    this.set({ note: undefined });
    const saved = await operations.run(KEY, { label: "Saving your choice…", failure: "Your choice wasn't saved", again: error => void (again && failureOf(error, "").next === "retry" ? again() : this.check()) }, ({ signal }) => {
      // The app answers once the program that had the choice has ended, or says that it couldn't end it. That one may still save its choice,
      // whatever was begun after it.
      const sent = send(signal);
      void sent.catch(error => { if (error instanceof DaemonRefusal && error.detail?.stillRunning === true) this.set({ late: true }); });
      const ended: Promise<unknown> = this.changing = Promise.allSettled([this.changing, sent]).then(() => { if (this.changing === ended) this.changing = undefined; });
      return again ? sent : sent.catch(error => { throw lookNext(error); });
    });
    if (turn.signal.aborted) return;
    // Nobody saw how it ended. The row says so, and its button looks.
    const unseen = uncertain(operations.of(KEY)?.error);
    this.set({ choice: undefined, record: undefined, lost: unseen });
    if (!unseen) await this.settle(saved?.saved === false);
  }

  /** Read what stands there now that something ended. `overtaken`: another decision kept the person's own from being saved. */
  private async settle(overtaken: boolean): Promise<void> {
    if (await this.look() && overtaken && this.get().record !== undefined) this.set({ note: CHANGED });
  }

  private async read({ signal, background }: Options & { readonly signal: AbortSignal }): Promise<void> {
    try {
      // What was told to stop may still save its choice until the app has answered for it.
      if (this.changing) await Promise.race([this.changing, new Promise<never>((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); })]);
      const { choice, record } = await this.app.bridge.request({ op: "full-access" }, { signal, background });
      signal.throwIfAborted();
      if (!known(choice)) throw unknownAnswer();
      this.set({ choice, record: typeof record === "string" ? record : undefined, lost: false });
    } catch (error) {
      // One that was stopped tells nothing. After any other failure nobody knows what applies, also where the page showed a choice before.
      if (!signal.aborted) this.set({ choice: undefined, record: undefined, lost: true });
      throw error;
    }
  }

  private next(): AbortController { this.turn.abort(); return this.turn = new AbortController(); }
  private forget(): void { this.asking = undefined; this.set({ question: undefined }); }
  private drop(): void {
    const ticket = this.asking?.ticket;
    this.forget();
    if (ticket !== undefined) this.shut(ticket);
  }
  /** Ends this one question and no later one. */
  private shut(ticket: string): void { void this.app.native.invoke("close_full_access_review", { ticket }).catch(() => undefined); }
}
