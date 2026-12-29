import { authorizeLiveChannel, EpEnvelopeError, observeAccountLivenessWithCreds, resolvePublisherServer,
  type EpServeContext, type LiveChannelAdmission, type LiveChannelAuthority } from "@cotal-ai/core";
import type { ScanTarget } from "./evict-exec.js";
import { loadSysPair, observerTenancyProblem } from "./sys-creds.js";

export function channelAdmission(
  servers: string, scanTarget: ScanTarget, authority: LiveChannelAuthority, expectedServerIds: ReadonlySet<string>,
): LiveChannelAdmission {
  return {
    space: scanTarget.source.space,
    authority,
    async serverIdFor(publisher) {
      const { observer } = await loadSysPair(scanTarget.source, "observer");
      if (!observer || observerTenancyProblem(observer, scanTarget.expectedAccount)) return undefined;
      const sweep = await observeAccountLivenessWithCreds({
        servers, tls: scanTarget.tls, observerCreds: observer, accountId: scanTarget.expectedAccount,
      });
      return resolvePublisherServer(sweep, expectedServerIds, publisher);
    },
  };
}

/** Old file handlers consult the channel authority too; only known native profiles use the ACL mirror. */
export async function authorizeArtifactChannel(admission: LiveChannelAdmission, context: EpServeContext, channel: string, guard: () => void): Promise<boolean> {
  const { owner, actor, uid } = context.subject.caller;
  const profile = await admission.authority.channelProfile({ space: admission.space, owner, actor, lifecycleUid: uid });
  if (profile === "native") return false;
  if (profile !== "mediated") throw new EpEnvelopeError("unavailable", "the channel admission could not be verified", undefined, "not-executed");
  await authorizeLiveChannel(admission, context, "read", channel);
  context.beforeReply?.(async () => {
    await authorizeLiveChannel(admission, context, "read", channel);
    return guard;
  });
  return true;
}
