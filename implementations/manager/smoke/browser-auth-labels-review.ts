import type { createSuite } from "@cotal-ai/smoke-kit";

type Bind = { instanceId: string; epoch: number };
type Reply = { ok: boolean; data?: unknown; error?: { code: string; outcome?: string; details?: Record<string, unknown>[] } };
type Result = { outcome?: string; reply?: Reply; thrown?: boolean; code?: string; message?: string };
type HeldRead = { observed: (Result & { cancelled?: boolean }) | null; elapsedMs: number; deadlineMs: number; timeout?: number; reads: number };
type OpenBudget = { deadline?: HeldRead; hashSettled?: boolean; hashReads?: number; readAborted?: HeldRead };
export type ReviewResult = {
  allowed?: { openBudget?: OpenBudget; responder?: Bind; sent: { binds: unknown[] } };
  denied?: Record<string, { responder?: Bind; sent?: { binds: unknown[] } }>;
  inbox?: { opened?: boolean; violation?: string };
  release?: Result;
  handoff?: { boundTo?: Bind; successor?: Bind; result?: Result; published?: number; lastBind?: Bind; readback?: Result;
    invalidOutput?: { altered: boolean; observation: Result } };
};

export function gradeReview(suite: ReturnType<typeof createSuite>, result: ReviewResult,
  fixture: { directStatus: number; wrapperFinished: boolean; channel: string }) {
  const budget = result.allowed?.openBudget;
  const deadline = budget?.deadline;
  suite.check("browser open times out while the accepted read is still pending", deadline?.observed?.code === "deadline-exceeded" &&
    deadline.observed.outcome === "not-executed" && deadline.reads === 1 && deadline.timeout !== undefined &&
    deadline.timeout > 0 && deadline.timeout < deadline.deadlineMs && deadline.elapsedMs < deadline.deadlineMs + 200, deadline);
  suite.check("cancelling an open during hashing settles promptly and sends no accepted-row read",
    budget?.hashSettled === true && budget.hashReads === 0, budget);
  const abort = budget?.readAborted;
  suite.check("browser open cancels while the accepted read is still pending", abort?.observed?.cancelled === true &&
    abort.reads === 1 && abort.elapsedMs < abort.deadlineMs / 2, abort);
  suite.check("browser wrapper's descendant completes its final profile write after the wrapper exits", fixture.wrapperFinished);
  suite.check("stock exchange refuses Origin and a named connection still needs the scoped request inbox",
    fixture.directStatus === 403 && result.inbox?.opened === false && !!result.inbox.violation?.match(/^_INBOX\./), { status: fixture.directStatus, inbox: result.inbox });
  suite.check("post-commit channel-read withdrawal returns an error reply with the executed effect",
    result.release?.outcome === "error-reply" && result.release.reply?.ok === false &&
    result.release.reply.error?.code === "permission-denied" && result.release.reply.error.outcome === "executed", result.release);
  const handles = [result.allowed, result.denied?.["no-tags"], result.denied?.["no-read"]];
  suite.check("every label frame binds to the instance and epoch that answered its describe", handles.every(handle =>
    handle?.responder !== undefined && handle.sent !== undefined && handle.sent.binds.length > 0 &&
    handle.sent.binds.every(bind => sameBind(bind as Bind | undefined, handle.responder))), handles.map(h => ({ responder: h?.responder, binds: h?.sent?.binds })));
  gradeHandoff(suite, result.handoff, fixture.channel);
  const bad = result.handoff?.invalidOutput;
  suite.check("the browser caller rejects bad output at its consuming boundary", bad?.altered === true &&
    bad.observation.thrown === true && bad.observation.code === "internal" && !!bad.observation.message?.includes("output"), bad);
}

function sameBind(a: Bind | undefined, b: Bind | undefined) {
  return !!a && !!b && a.instanceId === b.instanceId && a.epoch === b.epoch;
}

function gradeHandoff(suite: ReturnType<typeof createSuite>, handoff: ReviewResult["handoff"], channel: string) {
  const error = handoff?.result?.reply?.error;
  const detail = error?.details?.find(d => d.kind === "ai.cotal.ep.bind-refused");
  suite.check("a successor refuses the old browser bind before effect, with no retry or write",
    !!handoff?.boundTo && !!handoff.successor && handoff.boundTo.instanceId === handoff.successor.instanceId &&
    handoff.successor.epoch > handoff.boundTo.epoch && sameBind(handoff.lastBind, handoff.boundTo) && handoff.published === 1 &&
    handoff.result?.outcome === "refused-before-effect" && error?.code === "expired" && error.outcome === "not-executed" &&
    sameBind(detail?.boundTo as Bind | undefined, handoff.boundTo) && sameBind(detail?.servedBy as Bind | undefined, handoff.successor) &&
    handoff.readback?.reply?.ok === true && JSON.stringify(handoff.readback.reply.data) === JSON.stringify({ channel, labelVersion: 3, labels: [] }), handoff);
}
