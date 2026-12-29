import { assertSubscribeWithin, EpEnvelopeError, eventChannel, eventChannelPrincipal, grantOverreach, intersectReadLists, parsePrincipalKey, patternInAllow, rejectionText, resolveAuthProvider, type AgentDef, type UserAuthGrant, type EpCaller, type RunAdmission } from "@cotal-ai/core";
import { CLI_USER_ACTOR, findMesh, userAuthStateDir, workspaceSecretStore, type CredentialFailure } from "@cotal-ai/workspace";
import type { StartAgentOpts } from "./seat-types.js";
import type { StaticSpawnBound } from "./seat-launch.js";

type LaunchChannelAuthority = {
  userMode: boolean;
  hosted?: { owner: string; agentBearerExchangeUrl: string };
  root: string;
  space: string;
  spawner?: string;
  admission?: RunAdmission;
  bound: StaticSpawnBound;
  pluginChannelsEnabled: boolean;
  caller?: EpCaller;
  adminReach(caller: EpCaller): Promise<boolean>;
};

type ChannelLists = NonNullable<StartAgentOpts["callerAcl"]>;

/** Use the starter's channel authority only for a persona that explicitly opts in. */
async function starterChannelAccess(opts: StartAgentOpts, input: LaunchChannelAuthority): Promise<ChannelLists & { mayDelegateEvents: boolean }> {
  const { userMode, hosted, spawner, admission, bound, pluginChannelsEnabled, caller, root, space } = input;
  const starter = admission?.caller ?? (spawner ? parsePrincipalKey(spawner) : null);
  if (!userMode) {
    if (bound.kind === "exempt") return { allowSubscribe: [">"], allowPublish: [">"], mayDelegateEvents: true };
    throw new Error("channelAccess: starter needs an operator launch on a fixed-credential space. Use a persona with channel lists within your credential instead.");
  }
  if (opts.delegatedIntent)
    throw new Error("channelAccess: starter needs the hosted launch to authorize the starter's channel lists before the Manager starts it. Use a persona with explicit channel lists.");
  if (opts.runId !== undefined && admission === undefined)
    throw new Error("channelAccess: starter needs the workflow's admission to start a helper. Use the Manager that hosts the run or a persona with explicit channel lists.");
  let channels: ChannelLists | undefined;
  if (starter && hosted === undefined) {
    channels = await resolveAuthProvider().actorGrant({ dir: userAuthStateDir(root, space), owner: starter.owner, actor: starter.actor,
      standing: { space, pluginChannelsEnabled } });
  } else if (hosted && starter?.owner === hosted.owner && caller?.owner === hosted.owner && opts.served !== undefined) {
    if (starter.actor === CLI_USER_ACTOR && (admission !== undefined || caller.actor === CLI_USER_ACTOR)) {
      channels = await hostedInteractiveGrant(space, hosted);
    } else if (!admission && caller.actor === starter.actor && caller.actor !== CLI_USER_ACTOR && opts.callerAcl !== undefined) {
      const admin = await input.adminReach(caller).catch((error: unknown) => { throw launchCredentialRefusal(error); });
      // The host checks the report against the observed non-admin parent before enrolling.
      if (!admin) channels = opts.callerAcl;
    }
  }
  if (!channels || !starter)
    throw new Error("channelAccess: starter could not read the starter's channel grant on this Manager. Use a Manager that can read the grant or a persona with explicit channel lists.");
  if (admission) {
    const isolated = pluginChannelsEnabled || hosted !== undefined;
    channels = {
      allowSubscribe: intersectReadLists(channels.allowSubscribe, admission.delegation?.allowSubscribe ?? [], isolated),
      allowPublish: intersectReadLists(channels.allowPublish, admission.delegation?.allowPublish ?? [], isolated),
    };
  }
  return {
    allowSubscribe: channels.allowSubscribe.filter(ch => eventChannelPrincipal(ch) === null),
    allowPublish: channels.allowPublish.filter(ch => eventChannelPrincipal(ch) === null),
    mayDelegateEvents: patternInAllow(channels.allowPublish, eventChannel(starter), pluginChannelsEnabled),
  };
}

/** The current grant of the person who owns this hosted Manager, read with their own sign-in. */
export async function hostedInteractiveGrant(space: string, hosted: NonNullable<LaunchChannelAuthority["hosted"]>): Promise<UserAuthGrant | undefined> {
  // The daemon's persona catalog can live outside the mesh registration's credential root.
  const mesh = findMesh(space);
  if (!mesh || mesh.mode !== "user" || !mesh.userAuth?.remote || mesh.userAuth.endpoints?.url !== hosted.agentBearerExchangeUrl)
    return undefined;
  try {
    const { authority } = await resolveAuthProvider().userCredentials({
      dir: userAuthStateDir(mesh.root, space), store: workspaceSecretStore(mesh.root), space, actor: CLI_USER_ACTOR,
    });
    if (authority?.owner === hosted.owner) return authority.grant;
  } catch (error) {
    throw launchCredentialRefusal(error);
  }
}

/** Both the hosted admin precheck and the starter exchange can need the Manager's login. */
export function launchCredentialRefusal(error: unknown): EpEnvelopeError {
  if (error instanceof EpEnvelopeError) return error;
  const failure = error as { code?: CredentialFailure; remedy?: string; retryAfterSeconds?: number; status?: number } | null | undefined;
  const { code, remedy, retryAfterSeconds, status } = failure ?? {};
  const message = rejectionText(error);
  const refused = (code: "unauthenticated" | "permission-denied" | "unavailable", guidance = remedy) =>
    new EpEnvelopeError(code, guidance ? `${message}. ${guidance}` : message, undefined, "not-executed");
  if (code === "signed-out" || code === "session-rejected") return refused("unauthenticated");
  if (code === "rate-limited" || status === 429) {
    const wait = typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? `Retry in ${Math.ceil(retryAfterSeconds)}s` : "Wait for the rate limit to clear, then retry";
    return refused("unavailable", remedy ? `${wait} (${remedy})` : wait);
  }
  if (code === "refused") return refused("permission-denied");
  if (status === 401) return refused("unauthenticated");
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) return refused("permission-denied");
  return refused("unavailable", remedy ?? "Check the space's auth service, then retry the launch");
}

/** Resolve the lists as a unit so the grant, connector and launch record use the same result. */
export async function resolveSeatChannels(def: AgentDef, opts: StartAgentOpts, authority: LaunchChannelAuthority) {
  const { bound, pluginChannelsEnabled } = authority;
  // The legacy caller report only fills a persona with no channel fields. Static launches verify
  // its entries against the caller's evidence. Neither policy inherits a joined set or a concrete
  // event channel.
  const legacyChannels = def.subscribe !== undefined || def.allowSubscribe !== undefined || def.allowPublish !== undefined;
  const heldChannels = (field: keyof ChannelLists, channels: string[]) => {
    const own = channels.filter(ch => eventChannelPrincipal(ch) === null);
    return bound.kind === "bounded" ? own.filter(ch => grantOverreach(authority.space, bound.caller, bound.ceiling, { [field]: [ch] }, pluginChannelsEnabled).length === 0) : own;
  };
  const starter = def.channelAccess === "starter" ? await starterChannelAccess(opts, authority) : undefined;
  const scoped = starter ?? (!legacyChannels && opts.callerAcl && bound.kind !== "none" ? {
    allowSubscribe: heldChannels("allowSubscribe", opts.callerAcl.allowSubscribe),
    allowPublish: heldChannels("allowPublish", opts.callerAcl.allowPublish),
  } : undefined);
  const ownSubscribe = opts.subscribe ?? def.subscribe;
  const subscribe = opts.join?.length ? [...new Set([...(ownSubscribe ?? []), ...opts.join])] : ownSubscribe;
  const allowSubscribe = opts.allowSubscribe ?? def.allowSubscribe ?? scoped?.allowSubscribe ?? [];
  const allowPublish = opts.allowPublish ?? def.allowPublish ?? scoped?.allowPublish;
  if (starter && authority.userMode) {
    assertSubscribeWithin(subscribe ?? [], allowSubscribe, pluginChannelsEnabled);
    for (const [field, list] of [["allowSubscribe", allowSubscribe], ["allowPublish", allowPublish ?? []]] as const) {
      const outside = list.find(entry => !patternInAllow(starter[field], entry, pluginChannelsEnabled || authority.hosted !== undefined));
      if (outside !== undefined)
        throw new Error(`channelAccess: starter cannot grant ${field} ${JSON.stringify(outside)} outside the starter's channel grant.`);
    }
  }
  return { ownSubscribe, subscribe, allowSubscribe, allowPublish, mayDelegateEvents: starter?.mayDelegateEvents ?? true };
}
