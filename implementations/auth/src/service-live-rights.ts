import {
  ARTIFACTS_COMMANDS, ARTIFACTS_ENDPOINT, ARTIFACTS_UNSHARE_COMMAND,
  EpEnvelopeError, assertDerivedOwnerToken, assertValidOwnerToken, type KickTarget, type ParsedEpRequest, type ReadRules,
} from "@cotal-ai/core";
import { registryLinkReader } from "./agent-link-reader.js";
import { chatConnectChecks } from "./chat-session-authority.js";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { readConnectionAdmission } from "./connection-records.js";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { findManagedActor } from "./ledger.js";
import { isMediatedChannelProfile } from "./live-channel-admission.js";
import { requiredFileRight } from "./live-native-restriction.js";
import { observeGate, readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { liveDenied, liveUnavailable, type LiveRightsAuthority, type LiveRightsPolicy, type LiveRightsPerson } from "./live-rights-policy.js";
import type { LiveCapability, LiveChannelRight, LiveRight, LiveRightsTarget } from "./live-rights-records.js";
import { askLiveRights, editLiveRights, observeLiveChannelReads, readLiveArtifactAccess, readLiveCapability, readLiveChannel, readLiveRights, readLiveRightsAsk, readLiveRightsRestrictions, reviewLiveRights, type LiveRightsEdit } from "./live-rights.js";

/** Host policy is read before each operation and covers the recipient, reviewer and connection cutover. */
export type LiveRightsChannelPolicy = (target: LiveRightsTarget) => Promise<Omit<LiveRightsPolicy, "pluginChannelsEnabled">>;

interface LiveRightsServiceOptions {
  space: string;
  dir: string;
  registry: LifecycleRegistry;
  reader(): ConnectReader;
  assertServing(): void;
  liveRightsChannelPolicy: LiveRightsChannelPolicy;
  /** Issuer-owned proof of one immutable, exclusive channel profile for the lifecycle. */
  channelAdmission?: (target: LiveRightsTarget) => Promise<boolean>;
  claimManagerNonce?: (target: LiveRightsTarget, nonce: string) => Promise<"claimed" | "used" | "unavailable">;
}

/** Use the existing per-command capability split after the service attributes the request. */
export function liveFileCapability(endpoint: string, command: string): LiveCapability | undefined {
  if (endpoint !== ARTIFACTS_ENDPOINT || command === ARTIFACTS_UNSHARE_COMMAND || !ARTIFACTS_COMMANDS.includes(command)) return undefined;
  return requiredFileRight(command);
}

export function serviceLiveRights(options: LiveRightsServiceOptions, readRules?: ReadRules) {
  const { dir, space, registry, liveRightsChannelPolicy, assertServing } = options;
  const { jsm } = registryStores(registry);
  const chat = chatConnectChecks({ dir, space, registry, now: Date.now });
  const links = registryLinkReader(registry);
  async function checkReadRules<T>(target: LiveRightsTarget, answer: Promise<T>): Promise<T> {
    const result = await answer;
    const decision = await readRules!.decide(target).catch(() => { throw liveUnavailable(); });
    if (decision === "undecided") throw liveUnavailable();
    if (decision === "denied") throw liveDenied("You are not authorized for this operation.");
    return result;
  }
  async function checkedDecision<T>(target: LiveRightsTarget, answer: Promise<T>) {
    try { return await checkReadRules(target, answer); }
    catch (error) {
      return { decision: error instanceof EpEnvelopeError && error.code === "permission-denied" ? "denied" as const : "unavailable" as const };
    }
  }
  const authority: LiveRightsAuthority = {
    dir, space,
    async observe(target) {
      assertServing();
      try {
        if (chatSessionAliasPresent(dir, target.owner, target.actor))
          await chat.observeReads(target.owner, target.actor, target.lifecycleUid, true).then(evidence => {
            if (evidence.pinProblem) throw liveDenied("The chat's original parent is no longer current.");
          });
        const managed = findManagedActor(dir, target.owner, target.actor);
        if (managed?.agentUid !== undefined && (await links.linkedAgent(target))?.agentUid !== managed.agentUid) return "ended";
        const [policy, pluginChannelsEnabled] = await Promise.all([liveRightsChannelPolicy(target), chat.pluginChannelsEnabled()]);
        const [head, gate] = await Promise.all([
          readLifecycleHeadForOperation(registry, target.owner, target.actor), observeGate(registry, target.lifecycleUid),
        ]);
        assertServing();
        if (head?.mapping.lifecycleUid !== target.lifecycleUid || head.mapping.state !== "active" || gate?.row.state !== "open") return "ended";
        const mediatedChannels = policy.mediatedChannels === true && options.channelAdmission !== undefined && await options.channelAdmission(target);
        return { ...policy, pluginChannelsEnabled, mediatedChannels };
      } catch (error) {
        if (error instanceof EpEnvelopeError && error.code === "permission-denied") return "ended";
        throw error;
      }
    },
  };
  return {
    channelProfile: async (target: LiveRightsTarget): Promise<"native" | "mediated" | "unavailable"> => {
      try {
        if (target.space !== space) return "unavailable";
        const row = findManagedActor(dir, target.owner, target.actor);
        const admitted = isMediatedChannelProfile(dir, target);
        if (row?.lifecycleUid === target.lifecycleUid && row.channelProfile === "service-checked" && !admitted) return "unavailable";
        return admitted ? "mediated" : "native";
      } catch { return "unavailable"; }
    },
    ...(options.claimManagerNonce ? { claimManagerNonce: (target: LiveRightsTarget, nonce: string) => {
      assertServing();
      return options.claimManagerNonce!(target, nonce);
    } } : {}),
    resolveLiveRightsCaller: async ({ owner, actor, serverId, cid, mediatedChannels, mediatedManagerIngress, mediatedArtifactIngress, generation }: KickTarget & {
      owner: string; actor: string; mediatedChannels?: true; mediatedManagerIngress?: true; mediatedArtifactIngress?: true; generation?: string;
    }): Promise<LiveRightsTarget> => {
      try { assertDerivedOwnerToken(owner); assertValidOwnerToken(actor); }
      catch { throw liveDenied("The broker did not attribute a valid principal to this connection."); }
      try {
        assertServing();
        const head = await readLifecycleHeadForOperation(registry, owner, actor);
        if (head?.mapping.state !== "active" || !head.mapping.currentCredentialId)
          throw liveDenied("This connection has no active root credential.");
        const { lifecycleUid, currentCredentialId } = head.mapping;
        const admission = await readConnectionAdmission(jsm, space, lifecycleUid, currentCredentialId, { serverId, cid });
        if (admission === undefined || (mediatedChannels === true && !admission.mediatedChannels) ||
            (mediatedManagerIngress === true && !admission.mediatedManagerIngress) ||
            (mediatedArtifactIngress === true && (!admission.mediatedArtifactIngress || generation === undefined)) ||
            (generation !== undefined && generation !== admission.generation))
          throw liveDenied("This connection is not admitted for the current lifecycle.");
        await authorizeNativeCredential(options.reader(), { owner, actor, uid: lifecycleUid, credid: currentCredentialId }, Date.now, true);
        assertServing();
        return { space, owner, actor, lifecycleUid };
      } catch (error) {
        if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw error;
        throw liveUnavailable();
      }
    },
    readLiveChannel: (target: LiveRightsTarget, action: LiveChannelRight["action"], channel: string) => {
      const answer = readLiveChannel(authority, target, action, channel);
      return readRules ? checkedDecision(target, answer) : answer;
    },
    observeChannelReads: (target: LiveRightsTarget) => {
      const answer = observeLiveChannelReads(authority, target);
      return readRules ? checkReadRules(target, answer) : answer;
    },
    readLiveCapability: (target: LiveRightsTarget, capability: LiveCapability) => readLiveCapability(authority, target, capability),
    readLiveArtifactAccess: (target: LiveRightsTarget, capability: "artifacts-read" | "artifacts", channel?: { name: string; action: LiveChannelRight["action"] }) => {
      const answer = readLiveArtifactAccess(authority, target, capability, channel);
      return readRules ? checkedDecision(target, answer) : answer;
    },
    readLiveFileCommand: (target: LiveRightsTarget, endpoint: string, command: string) => {
      const required = liveFileCapability(endpoint, command);
      if (required === undefined) return Promise.resolve({ decision: "denied" as const });
      const answer = readLiveCapability(authority, target, required);
      return readRules ? checkedDecision(target, answer) : answer;
    },
    readLiveManagerCommand: (target: LiveRightsTarget, request: ParsedEpRequest) => {
      const { caller } = request;
      if (target.owner !== caller.owner || target.actor !== caller.actor || target.lifecycleUid !== caller.uid || request.endpoint !== "manager" || request.target !== null)
        return Promise.resolve({ decision: "denied" as const });
      const required = request.command === "spawn" ? "spawn" : request.command === "run-start" ? "run" : undefined;
      return required === undefined ? Promise.resolve({ decision: "denied" as const }) : readLiveCapability(authority, target, required);
    },
    current: (target: LiveRightsTarget) => readLiveRights(authority, target),
    restrictions: (target: LiveRightsTarget) => readLiveRightsRestrictions(authority, target),
    ask: (caller: LiveRightsTarget, rights: readonly LiveRight[], reason: string) => askLiveRights(authority, caller, rights, reason),
    ownAsk: (caller: LiveRightsTarget, askId: string) => readLiveRightsAsk(authority, caller, askId),
    review: (target: LiveRightsTarget, person: LiveRightsPerson) => reviewLiveRights(authority, target, person),
    edit: (target: LiveRightsTarget, person: LiveRightsPerson, edit: LiveRightsEdit) => editLiveRights(authority, target, person, edit),
  };
}

export type ServiceLiveRights = ReturnType<typeof serviceLiveRights>;

/** Host-facing route for channel mediation, which requires proof of a mediated connection. */
export function liveChannelAuthority(service: ServiceLiveRights) {
  return {
    resolveLiveRightsCaller: (connection: KickTarget & { owner: string; actor: string; generation?: string }) =>
      service.resolveLiveRightsCaller({ ...connection, mediatedChannels: true }),
    readLiveChannel: service.readLiveChannel,
    channelProfile: service.channelProfile,
  };
}

/** Host wiring for the dedicated file reader; an ordinary native caller does not satisfy this admission. */
export function liveArtifactAuthority(service: ServiceLiveRights) {
  return {
    authority: {
      resolveLiveRightsCaller: (connection: KickTarget & { owner: string; actor: string; generation?: string }) =>
        service.resolveLiveRightsCaller({ ...connection, mediatedArtifactIngress: true }),
    },
    readAccess: service.readLiveArtifactAccess,
  };
}
