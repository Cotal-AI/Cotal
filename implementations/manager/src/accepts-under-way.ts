/** Submissions of a goal while its acceptance is under way. */
import { EpEnvelopeError, submissionFingerprint, type EpServeContext } from "@cotal-ai/core";

/** One acceptance at a time for each goal. An acceptance waits for the broker when that goes away under it, and its
 *  caller sends the same submission again meanwhile (SPEC 13.6). That one gets the same acceptance: a second one beside
 *  the first would take the goal from it, and the first would then withdraw the index entry that both rely on. */
export class AcceptsUnderWay<T> {
  private readonly open = new Map<string, { fingerprint: string; acceptance: Promise<T> }>();

  /** Run `accept` for the goal `key`, or wait for the acceptance of it that is under way. */
  async join(key: string, ctx: EpServeContext, accept: () => Promise<T>): Promise<T> {
    const { fingerprint } = submissionFingerprint(ctx.request as unknown, ctx.subject);
    const first = this.open.get(key);
    if (first !== undefined && first.fingerprint !== fingerprint)
      throw new EpEnvelopeError("failed-precondition", `goal "${ctx.request.id}" is being accepted under a different submission; one goalId never carries two specs (SPEC 13.6)`, undefined, "not-executed");
    if (first !== undefined) return await first.acceptance;
    const acceptance = accept();
    this.open.set(key, { fingerprint, acceptance });
    try { return await acceptance; } finally { this.open.delete(key); }
  }
}
