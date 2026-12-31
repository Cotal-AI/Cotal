import { EpEnvelopeError } from "./endpoint-error.js";
import type { EpServeContext } from "./endpoint-serve.js";
import { isIssuedCaller, parseEpSubject } from "./endpoint-subjects.js";
import { checkedEndpointEffect } from "./checked-endpoint-receiver.js";

const MAX_WAIT_MS = 700;
const MAX_SUBJECT_LENGTH = 1024;
const MAX_ANSWER_BYTES = 4096;
const checkedRequests = new WeakMap<EpServeContext, "first" | "multiple">();
const explicitLoopbackPort = /^http:\/\/127\.0\.0\.1:[0-9]+(?:\/|$)/i;

async function admissionDecision(response: Response, subject: string): Promise<"admitted" | "refused" | undefined> {
  if ((response.status !== 200 && response.status !== 403) || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "") ||
      !response.headers.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store")) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(MAX_ANSWER_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > bytes.length) return;
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const answer = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))) as { decision?: unknown; subject?: unknown } | null;
  if (answer === null || typeof answer !== "object" || Object.keys(answer).sort().join() !== "decision,subject" || answer.subject !== subject) return;
  if (answer.decision === "refused") return "refused";
  if (response.status === 200 && answer.decision === "admitted") return "admitted";
}

/** After the last wait, ask the private authority directly before each effect, including successive
 *  effects of one request. Pass the original handler context and the service's current access bearer.
 *  Only an explicit refusal is permission-denied. Once checks share a context, neither can say
 *  that nothing ran, even if the first check finishes last.
 *  No answer or bearer is logged or cached. */
export async function assertServiceRequestAdmitted(ctx: EpServeContext, options: { loopbackUrl: string; accessBearer: string }): Promise<void> {
  const checked = checkedEndpointEffect(ctx);
  if (checked) return checked();
  checkedRequests.set(ctx, checkedRequests.has(ctx) ? "multiple" : "first");
  const outcome = () => checkedRequests.get(ctx) === "first" ? "not-executed" : "unknown";
  const unavailable = () => new EpEnvelopeError("unavailable", "could not ask for request admission", undefined, outcome());
  const started = performance.now();
  let decision: Awaited<ReturnType<typeof admissionDecision>>;
  try {
    const subject = ctx.requestSubject;
    const parsed = subject && subject.length <= MAX_SUBJECT_LENGTH ? parseEpSubject(subject) : undefined;
    if (!subject || parsed?.plane !== "request" || parsed.route !== "inst" || !isIssuedCaller(parsed.caller) ||
        parsed.endpoint !== ctx.identity.endpoint || parsed.instanceId !== ctx.identity.instanceId || !options.accessBearer) throw unavailable();
    const url = new URL(options.loopbackUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !explicitLoopbackPort.test(options.loopbackUrl) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw unavailable();
    url.pathname = "/service-endpoint-authority";
    const requestDeadline = ctx.receivedAtMonotonicMs !== undefined && ctx.request.deadlineMs !== undefined
      ? ctx.receivedAtMonotonicMs + ctx.request.deadlineMs : Infinity;
    const deadline = Math.min(started + MAX_WAIT_MS, requestDeadline);
    const remaining = deadline - performance.now();
    if (!(remaining > 0)) throw unavailable();
    const signal = AbortSignal.timeout(Math.ceil(remaining));
    const response = await fetch(url, { method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ request: { operation: "admit-request", subject }, proof: { kind: "service-access", token: options.accessBearer } }) });
    decision = await admissionDecision(response, subject);
    if (signal.aborted || performance.now() >= deadline) throw unavailable();
  } catch { throw unavailable(); }
  if (decision === "refused") throw new EpEnvelopeError("permission-denied", "request admission refused", undefined, outcome());
  if (decision !== "admitted") throw unavailable();
}
