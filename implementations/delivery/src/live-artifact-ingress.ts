import {
  ARTIFACTS_READ_CAPABILITY, EpEnvelopeError, liveChannelName, resolveLiveRightsRequest,
  type EpCommandDef, type EpServeContext, type LiveChannelDecision, type LiveRightsAdmission, type LiveRightsCallerAuthority, type LiveRightsTarget,
} from "@cotal-ai/core";
import type { ServeScope } from "./endpoint-bind.js";

export interface LiveArtifactIngress extends LiveRightsAdmission {
  credential(): Promise<string>;
  commands: readonly string[];
  authority: LiveRightsCallerAuthority;
  readAccess(target: LiveRightsTarget, capability: "artifacts-read" | "artifacts", channel?: ChannelRight): Promise<LiveChannelDecision>;
}

type Check = () => Promise<void>;
type ChannelRight = { name: string; action: "read" | "post" };
const activeChecks = new WeakMap<EpServeContext, { check: Check; replyResource?: Check }>();
const unavailable = () => new EpEnvelopeError("unavailable", "the current file authority could not be verified", undefined, "not-executed");

export function liveArtifactCheck(ctx: EpServeContext): Check | undefined { return activeChecks.get(ctx)?.check; }

export function recheckFileResourceBeforeReply(ctx: EpServeContext, check: Check): void {
  const active = activeChecks.get(ctx);
  if (active) active.replyResource = check;
}

export function liveArtifactDefinition(scope: ServeScope, admission: LiveArtifactIngress, original: EpCommandDef,
  onDenied?: (ctx: EpServeContext) => void): EpCommandDef {
  return { ...original, handler: async ctx => {
    if (!ctx.request.replyExpected || ctx.request.deadlineMs === undefined)
      throw new EpEnvelopeError("bad-request", "a dedicated file request must be a bounded call", undefined, "not-executed");
    const fetches = original.command === "fetch-begin" || original.command === "fetch-chunk";
    const reads = fetches || original.command === "list";
    const posts = original.command === "confirm-attach" || original.command === "pin";
    const hasChannel = posts || original.command === "list" || fetches && ctx.request.args?.channel !== undefined;
    const channel: ChannelRight | undefined = hasChannel ? { name: liveChannelName(ctx.request.args?.channel), action: posts ? "post" : "read" } : undefined;
    const capability = original.command === "unshare" ? undefined : fetches ? ARTIFACTS_READ_CAPABILITY : "artifacts";
    const check = () => checkRight(scope, admission, ctx, capability, channel);
    await checkRight(scope, admission, ctx, capability, channel, onDenied);
    const active: { check: Check; replyResource?: Check } = { check };
    if (reads || original.command === "put-begin") {
      if (!ctx.beforeReply) throw unavailable();
      ctx.beforeReply(async () => {
        await active.replyResource?.();
        try { await check(); }
        catch (error) {
          if (original.command === "put-begin" && error instanceof EpEnvelopeError)
            throw new EpEnvelopeError(error.code, error.message, error.details, "executed");
          throw error;
        }
        return () => scope.fence.check(scope.generation, "the dedicated file reply", original.command === "put-begin" ? "unknown" : "not-executed");
      });
    }
    activeChecks.set(ctx, active);
    try { return await original.handler(ctx); }
    finally { activeChecks.delete(ctx); }
  } };
}

async function checkRight(scope: ServeScope, admission: LiveArtifactIngress, ctx: EpServeContext,
  capability: "artifacts-read" | "artifacts" | undefined, channel: ChannelRight | undefined, onDenied?: (ctx: EpServeContext) => void): Promise<void> {
  const end = (ctx.receivedAtMonotonicMs ?? performance.now()) + ctx.request.deadlineMs!;
  const remaining = Math.min(2_000, Math.floor(end - performance.now()));
  if (remaining <= 0) throw unavailable();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const limit = new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(unavailable()), remaining); });
    const rights = async () => {
      const target = await resolveLiveRightsRequest(admission, admission.authority, ctx);
      return capability === undefined ? { decision: "allowed" } : admission.readAccess(target, capability, channel);
    };
    const decision = await Promise.race([rights(), limit]);
    if (performance.now() >= end) throw unavailable();
    scope.fence.check(scope.generation, "the dedicated file operation");
    if (decision?.decision === "denied") {
      onDenied?.(ctx);
      throw new EpEnvelopeError("permission-denied", "the current file or channel right does not permit this request", undefined, "not-executed");
    }
    if (decision?.decision !== "allowed") throw unavailable();
  } catch (error) {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw error;
    throw unavailable();
  } finally { clearTimeout(deadline); }
}
