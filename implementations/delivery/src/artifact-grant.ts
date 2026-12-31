import {
  ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, ARTIFACTS_SHARE_COMMAND, ARTIFACTS_UNSHARE_COMMAND,
  AmbiguousAclAlias, EpEnvelopeError, principalKey, resolveAuthProvider, type EpCommandDef,
} from "@cotal-ai/core";
import { userAuthStateDir } from "@cotal-ai/workspace";
import { fenceRefusals } from "./artifact-verbs.js";
import type { ServeScope } from "./endpoint-bind.js";
import type { ArtifactGrantReader, ServedEndpointContext } from "./served-endpoints.js";

const MAX_GRANT_LOOKUP_MS = 2_000;
const fileSharerCommands = new Set<string>([
  ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, ARTIFACTS_SHARE_COMMAND, ARTIFACTS_UNSHARE_COMMAND,
]);

export function fileSharerGrantReader(delivery: ServedEndpointContext["delivery"]): ArtifactGrantReader {
  return async ({ caller, command }) => {
    if (!fileSharerCommands.has(command)) return "denied";
    const row = await delivery.aclForAlias(principalKey(caller.owner, caller.actor).key);
    return row?.lifecycleUid === caller.lifecycleUid && row.fileSharer === true ? "allowed" : "denied";
  };
}

export function localArtifactGrantReader(root: string, space: string): ArtifactGrantReader {
  // Path resolution never migrates state here. The grant reader needs the shared lock in that directory.
  const dir = userAuthStateDir(root, space, { readOnly: true });
  return async ({ caller: { owner, actor, lifecycleUid }, command, deadline, signal }) =>
    resolveAuthProvider().decideCurrentArtifactsGrant?.(dir, { owner, actor, uid: lifecycleUid }, { command, deadline, signal, space }) ?? "unavailable";
}

export function checkArtifactGrant(scope: ServeScope, read: ArtifactGrantReader, handler: EpCommandDef["handler"],
  onDenied?: (ctx: Parameters<EpCommandDef["handler"]>[0]) => void): EpCommandDef["handler"] {
  return async (ctx) => {
    await fenceRefusals(scope, async () => {
      scope.fence.check(scope.generation, "the file grant check");
      const start = ctx.receivedAtMonotonicMs ?? performance.now();
      const deadline = start + Math.min(ctx.request.deadlineMs ?? MAX_GRANT_LOOKUP_MS, MAX_GRANT_LOOKUP_MS);
      const remaining = Math.ceil(deadline - performance.now());
      const unavailable = () => new EpEnvelopeError("unavailable", "the current file grant could not be verified", undefined, "not-executed");
      if (remaining <= 0) throw unavailable();
      const { owner, actor, uid: lifecycleUid } = ctx.subject.caller;
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let decision: Awaited<ReturnType<ArtifactGrantReader>>;
      try {
        const expired = new Promise<"unavailable">(resolve => {
          timeout = setTimeout(() => { controller.abort(); resolve("unavailable"); }, remaining);
        });
        decision = await Promise.race([read({ caller: { owner, actor, lifecycleUid }, command: ctx.subject.command, signal: controller.signal, deadline }), expired]);
      } catch (error) {
        if (error instanceof AmbiguousAclAlias)
          throw new EpEnvelopeError("failed-precondition", `${ctx.subject.command}: two live lifecycles hold your alias; an operator must retire one`, undefined, "not-executed");
        throw unavailable();
      } finally {
        clearTimeout(timeout);
      }
      if (performance.now() >= deadline) throw unavailable();
      if (decision === "denied") {
        onDenied?.(ctx);
        throw new EpEnvelopeError("permission-denied", "the caller's current grant does not permit file access", undefined, "not-executed");
      }
      if (decision !== "allowed") throw unavailable();
      scope.fence.check(scope.generation, "the file operation after its grant check");
    });
    return handler(ctx);
  };
}
