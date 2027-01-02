/** The checks for a command that only the signed-in owner of this computer may ask of its Manager (SPEC 13.22). */
import { EpEnvelopeError, isIssuedCaller, type EpEffectOutcome, type EpErrorCode, type EpServeContext } from "@cotal-ai/core";
import type { ManagerConfig } from "./manager-config.js";

const unchecked = "This computer could not check with the sign-in service whether you may make this request. Try again.";
const signedOut = "This computer is no longer signed in to Cotal, so it could not check whether you may make this request. Sign in again there, in the Cotal app or with `cotal login`.";
const refuse = (code: EpErrorCode, message: string, outcome: EpEffectOutcome = "not-executed"): never => {
  throw new EpEnvelopeError(code, message, undefined, outcome);
};

export interface OwnerRequests {
  /** Ask the sign-in service now whether this caller may make this request. */
  authorize(ctx: EpServeContext): Promise<void>;
  /** Whether the caller of an earlier request still holds the right to it. `undefined` where the sign-in service can't tell, as when the
   *  sign-in that made the request has expired since. */
  stillHeld(ctx: EpServeContext): Promise<boolean | undefined>;
  /** Ask it once more right before the reply leaves, and withhold the reply otherwise. `check` runs last. */
  beforeReply(ctx: EpServeContext, outcome?: EpEffectOutcome, check?: () => void): void;
}

export function ownerRequests(config: Readonly<ManagerConfig>, localExecution: () => boolean, said: { readonly denied: string; readonly unavailable: string }): OwnerRequests {
  const authorize = async ({ subject, requestSubject, identity }: EpServeContext): Promise<void> => {
    const remote = config.remoteAuthority;
    if (config.pooled || !remote?.authorizeSkills || !localExecution()) return refuse("unimplemented", said.unavailable);
    const { caller } = subject;
    if (subject.route !== "inst" || subject.instanceId !== identity.instanceId || subject.instanceId !== remote.instanceId ||
        identity.epoch !== remote.serveGrant.epoch || caller.owner !== remote.owner || !isIssuedCaller(caller) || !requestSubject)
      return refuse("permission-denied", said.denied);
    let allowed;
    try { allowed = await remote.authorizeSkills(requestSubject); }
    catch (error) {
      console.error("The computer could not confirm its owner's request:", error);
      // Only the host's own refusal says something about the caller. An outage or a late answer says nothing.
      const code = (error as { code?: unknown } | null)?.code;
      if (!(error instanceof EpEnvelopeError && code === "permission-denied"))
        return refuse("unavailable", code === "signed-out" || code === "session-rejected" ? signedOut : unchecked);
    }
    if (!allowed) refuse("permission-denied", said.denied);
  };
  return {
    authorize,
    stillHeld: async ({ requestSubject }) => requestSubject ? await config.remoteAuthority?.authorizeSkills?.(requestSubject).catch(() => undefined) : undefined,
    beforeReply(ctx, outcome = "not-executed", check) {
      const withheld = (error: unknown) => error instanceof EpEnvelopeError ? refuse(error.code, error.message, outcome) : undefined;
      if (ctx.request.replyExpected && !ctx.beforeReply) refuse("internal", "The computer could not confirm the reply.", outcome);
      ctx.beforeReply?.(async () => {
        try { await authorize(ctx); }
        catch (error) { withheld(error); return refuse("internal", "The computer could not confirm the reply.", outcome); }
        return () => {
          try { check?.(); }
          catch (error) { withheld(error); throw error; }
        };
      });
    },
  };
}
