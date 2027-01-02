import { ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY, mayFetchArtifacts, TAGS_CAPABILITY, type CotalEndpoint } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import type { AgentConfig } from "./config.js";
import { readOwnLiveRights, rightsQuestionPace, watchOwnLiveRights, type LiveRightsResult } from "./live-rights-client.js";
import { err, type CotalToolSpec } from "./tool-specs-shared.js";

// Supervisor and worker bundles can load separate connector copies for a running seat.
const sessionCapabilities = Symbol.for("cotal.session-capabilities");
type SessionState = { mediatedArtifacts: boolean; bearer?: readonly string[]; rights?: LiveRightsResult; tagsInGap?: boolean; ask?: boolean };
type Session = MeshAgent & { [sessionCapabilities]?: SessionState };
const fileWrite = "cotal_artifact_send", fileRead = "cotal_artifact_fetch";
const spawnTools = new Set(["cotal_spawn", "cotal_persona", "cotal_personas"]);
const runTools = new Set(["cotal_run", "cotal_run_status", "cotal_run_list"]);
const isStartCapability = (capability: string) => capability === "spawn" || capability === "run";
const isFileCapability = (capability: string) => capability === ARTIFACTS_CAPABILITY || capability === ARTIFACTS_READ_CAPABILITY;

export function trackSessionCapabilities(agent: MeshAgent, endpoint: CotalEndpoint, onChange: () => void): (() => Promise<() => void>) | undefined {
  const session: Session = agent;
  const state: SessionState = session[sessionCapabilities] = { mediatedArtifacts: endpoint.mediatedArtifacts };
  let watch: AbortController | undefined;
  let watching = false;
  let pendingRead: Promise<LiveRightsResult> | undefined;
  let paused = false;
  let renewedFor: readonly string[] | undefined;
  let renewing = false;
  let answered = false;
  const checkedLive = endpoint.mediatedArtifacts || agent.config.mediatedCapabilityIngress === true || agent.config.mediatedManagerIngress === true;
  // A host without live rights never answers. A session whose calls are not checked live then keeps what its sign-in grants.
  const unread = (): LiveRightsResult => checkedLive || answered ? "unavailable" : undefined;
  // Such a session asks ever more rarely. The pause outlives the connection, because each sign-in renewal opens a new one.
  const idlePace = rightsQuestionPace(300_000);
  const change = () => {
    onChange();
    agent.emit("capabilities-changed");
  };
  endpoint.on("bearer-scope", (capabilities: readonly string[]) => {
    if (sameCapabilities(state.bearer, capabilities)) return;
    state.bearer = capabilities;
    change();
  });
  if (!agent.config.userAuth) return;
  if (agent.config.mediatedManagerIngress) state.rights = "unavailable";
  const start = () => {
    if (watch || watching || paused || !agent.connected || !agent.transportConnected || agent.stopping) return;
    const active = watch = new AbortController();
    watching = true;
    const { signal } = active;
    let askRevision: number | undefined;
    void watchOwnLiveRights(async (revision, signal) => {
      pendingRead = readOwnLiveRights(endpoint, revision, signal);
      try { return await pendingRead; }
      finally { pendingRead = undefined; }
    }, signal, checkedLive ? rightsQuestionPace(5_000) : idlePace, async (rights) => {
      if (signal.aborted) return;
      const before = currentCapabilities(agent);
      const wasUnavailable = state.rights === "unavailable";
      if (rights && rights !== "unavailable") {
        answered = true;
        state.rights = { ...rights, scope: [...new Set(rights.scope)].sort() };
        state.tagsInGap = rights.scope.includes(TAGS_CAPABILITY);
      } else state.rights = rights === undefined && !agent.config.mediatedManagerIngress ? undefined : unread();
      const current = currentCapabilities(agent);
      if (!sameCapabilities(before, current) || wasUnavailable !== (state.rights === "unavailable")) change();
      if (rights && rights !== "unavailable" && rights.revision !== askRevision) {
        const offered = await agent.config.liveRightAskTransport?.canAsk(endpoint).catch(() => undefined);
        if (signal.aborted) return;
        if (offered !== undefined) askRevision = rights.revision;
        if (state.ask !== offered) { state.ask = offered; change(); }
      }
      if (agent.config.mediatedCapabilityIngress || !rights || rights === "unavailable" || sameCapabilities(renewedFor, rights.scope) ||
          !rights.scope.some(capability => !isStartCapability(capability) && !state.bearer?.includes(capability) &&
            (!endpoint.mediatedArtifacts || !isFileCapability(capability)))) return;
      const renewingScope = rights.scope;
      renewedFor = renewingScope;
      renewing = true;
      try {
        await endpoint.refreshCredsRequestSafe();
      } catch {
        if (renewedFor === renewingScope) renewedFor = undefined;
        // The next view reply retries; the current grant and service checks still govern all calls.
      } finally {
        renewing = false;
      }
    }).catch(() => {
      if (!signal.aborted) { state.rights = unread(); change(); }
    }).finally(() => {
      watching = false;
      if (signal.aborted) start();
    });
  };
  agent.on("connection", start);
  const markTransportUnavailable = (preserveRenewal = false) => {
    const lostAsk = state.ask === true;
    const lostRights = !preserveRenewal && state.rights !== undefined && state.rights !== "unavailable";
    if (lostAsk) state.ask = false;
    if (lostRights) state.rights = "unavailable";
    if (lostAsk || lostRights) change();
  };
  agent.on("transport", ({ connected }: { connected: boolean }) => {
    if (connected) start();
    else {
      watch?.abort();
      watch = undefined;
      if (!paused) markTransportUnavailable(renewing);
    }
  });
  return async () => {
    paused = true;
    watch?.abort();
    watch = undefined;
    // The watch's update can itself be awaiting credential renewal. Only its read owns a reply.
    await pendingRead?.catch(() => undefined);
    return () => {
      paused = false;
      if (agent.transportConnected) start();
      else markTransportUnavailable();
    };
  };
}

function sameCapabilities(prior: readonly string[] | undefined, current: readonly string[] | undefined): boolean {
  return prior === current || (current !== undefined && prior?.length === current.length && prior.every((item, index) => item === current[index]));
}

export function sessionLiveRights(agent: MeshAgent): LiveRightsResult {
  return (agent as Session)[sessionCapabilities]?.rights;
}

export function sessionUsesMediatedArtifacts(agent: MeshAgent): boolean {
  return (agent as Session)[sessionCapabilities]?.mediatedArtifacts === true;
}

export function canSessionAsk(agent: MeshAgent): boolean {
  return agent.connected && agent.transportConnected && sessionLiveRights(agent) !== "unavailable" && (agent as Session)[sessionCapabilities]?.ask === true;
}

export const LIVE_RIGHT_ASK_TOOL = "cotal_ask_right";

function currentCapabilities(agent: MeshAgent, config = agent.config): readonly string[] | undefined {
  const state = (agent as Session)[sessionCapabilities];
  if (!state?.rights) return state?.bearer;
  const live = state.rights === "unavailable" ? [] : state.rights.scope;
  if (config?.mediatedCapabilityIngress && !config.mediatedManagerIngress) return live;
  const native = state.bearer ?? [];
  const canUse = (capability: string) => (state.mediatedArtifacts && isFileCapability(capability)) || native.includes(capability);
  if (config?.mediatedManagerIngress) return live.filter(capability => isStartCapability(capability) || canUse(capability));
  // Sessions on native Manager routes keep the start tools their standing bearer grants, and while no answer comes the tags tool,
  // unless the last answer was without it.
  return [...live.filter(capability => !isStartCapability(capability) && canUse(capability)),
    ...native.filter(capability => isStartCapability(capability) || (state.rights === "unavailable" && state.tagsInGap !== false && capability === TAGS_CAPABILITY))];
}

export function currentToolConfig(agent: MeshAgent, config: AgentConfig): AgentConfig {
  const capabilities = currentCapabilities(agent, config);
  const bearer = (agent as Session)[sessionCapabilities]?.bearer;
  return { ...config, ...(capabilities === undefined ? {} : { capabilities: [...capabilities] }),
    ...(config.mediatedManagerIngress ? { standingManagerCapabilities: bearer ?? [] } : {}),
    ...(sessionUsesMediatedArtifacts(agent) ? { mediatedArtifacts: true } : {}), liveRightsAsk: canSessionAsk(agent) };
}

/** A credential-free description for fixed tool catalogs that run in a separate process. */
export function fixedToolCatalogConfig(config: AgentConfig): AgentConfig {
  return config.userAuth === undefined ? config : { ...config, capabilities: [...new Set([...(config.capabilities ?? []), "spawn", "run", ARTIFACTS_CAPABILITY])] };
}

function missingCapability(name: string, capabilities: readonly string[]): string | undefined {
  if (name === fileRead && !mayFetchArtifacts(capabilities)) return ARTIFACTS_READ_CAPABILITY;
  if (name === fileWrite && !capabilities.includes(ARTIFACTS_CAPABILITY)) return ARTIFACTS_CAPABILITY;
  if (spawnTools.has(name) && !capabilities.includes("spawn")) return "spawn";
  if (runTools.has(name) && !capabilities.includes("run")) return "run";
  return undefined;
}

export function managerToolOffered(config: AgentConfig, name: string, canSpawn: boolean, canRun: boolean): boolean {
  const native = config.standingManagerCapabilities;
  if (spawnTools.has(name)) return canSpawn && (name === "cotal_spawn" || native === undefined || native.includes("spawn"));
  if (runTools.has(name)) return canRun && (name === "cotal_run" || native === undefined || native.includes("run"));
  return true;
}

export function guardSessionTool(spec: CotalToolSpec, fixed: boolean): CotalToolSpec {
  if (spec.name !== fileRead && spec.name !== fileWrite && !spawnTools.has(spec.name) && !runTools.has(spec.name)) return spec;
  return { ...spec, run(agent, config, args, call) {
    const usesLiveView = config.mediatedCapabilityIngress || spec.name === fileRead || spec.name === fileWrite;
    if (config.userAuth && usesLiveView && sessionLiveRights(agent) === "unavailable") return err("This session's current grant could not be verified.");
    const current = currentCapabilities(agent, config) ?? (fixed ? [] : undefined);
    const missing = config.userAuth && current !== undefined ? missingCapability(spec.name, current) : undefined;
    if (config.mediatedManagerIngress && !missing) {
      const base = (agent as Session)[sessionCapabilities]?.bearer ?? [];
      if (spec.name !== "cotal_spawn" && spawnTools.has(spec.name) && !base.includes("spawn")) return err("This operation needs spawn on the standing credential.");
      if (runTools.has(spec.name) && !(spec.name === "cotal_run" && args?.verb === "start") && !base.includes("run")) return err("This operation needs run on the standing credential.");
    }
    return missing === undefined ? spec.run(agent, config, args, call) : err(`This session's current grant does not include ${missing}.`);
  } };
}
