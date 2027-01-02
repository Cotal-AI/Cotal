import { setTimeout as delay } from "node:timers/promises";
import { isCredentialTransportUrl, readIssuedSubjectPermissions, type ChannelAccess, type CotalEndpoint } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";

const activeCalls = new WeakMap<MeshAgent, number>();
const pendingBinds = new WeakMap<MeshAgent, Promise<void>>();
const notices = new WeakMap<MeshAgent, string>();
const RECONNECT_FLOOR_MS = 5_000;
const MATERIAL_RETRY_MS = 60_000;
const ADMISSION_RETRY_MS = 30_000;
const MAX_ADMISSION_RETRY_MS = 600_000;

/** Hold the whole tool, including the gaps between artifact chunks. */
export async function withChannelAccessCall<T>(agent: MeshAgent, call: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  const pending = pendingBinds.get(agent);
  if (pending) {
    let cancel: (() => void) | undefined;
    try {
      await Promise.race([pending, new Promise<never>((_, reject) => {
        cancel = () => reject(signal?.reason);
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
      })]);
    } finally { if (cancel) signal?.removeEventListener("abort", cancel); }
  }
  signal?.throwIfAborted();
  const active = activeCalls.get(agent);
  if (active === undefined) return call();
  activeCalls.set(agent, active + 1);
  try { return await call(); }
  finally { activeCalls.set(agent, (activeCalls.get(agent) ?? 1) - 1); }
}

export function takeChannelAccessNotice(agent: MeshAgent): string | undefined {
  const notice = notices.get(agent);
  notices.delete(agent);
  return notice;
}

interface AccessMaterial {
  url: string;
  headers: { "content-type": string; authorization?: string };
  proof: { owner: string; actor: string; actorToken: string };
}

function parseMaterial(output: string, agent: MeshAgent): AccessMaterial | undefined {
  if (output === "unsupported") return undefined;
  try {
    const material = JSON.parse(output) as AccessMaterial;
    const url = new URL(material.url);
    const { headers, proof } = material;
    if (!isCredentialTransportUrl(url) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/exchange/access") ||
        headers["content-type"] !== "application/json" ||
        (headers.authorization !== undefined && (typeof headers.authorization !== "string" || !/^Bearer [^\s]+$/.test(headers.authorization))) ||
        proof.owner !== agent.config.userAuth?.owner || proof.actor !== agent.config.userAuth?.actor ||
        typeof proof.actorToken !== "string" || !proof.actorToken) return undefined;
    return { url: url.toString(), headers: { "content-type": "application/json", ...(headers.authorization ? { authorization: headers.authorization } : {}) },
      proof: { owner: proof.owner, actor: proof.actor, actorToken: proof.actorToken } };
  } catch { return undefined; }
}

class AccessRequestFailed extends Error {
  constructor(readonly reloadMaterial: boolean, readonly retryAfterSeconds?: number) { super("Channel access check failed"); }
}

async function accessRequest(material: AccessMaterial, path: "" | "/admitted", query: object, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${material.url}${path}`, { method: "POST", headers: material.headers, redirect: "error",
      body: JSON.stringify({ ...query, ...material.proof }), signal: AbortSignal.any([signal, AbortSignal.timeout(path ? 10_000 : 40_000)]) });
  } catch (error) {
    throw new AccessRequestFailed(!signal.aborted && error instanceof TypeError);
  }
  if (response.status === 200) return response.json();
  await response.body?.cancel();
  if (response.status === 404) return "unsupported";
  if (response.status === 204) return "unchanged";
  const retryAfter = response.headers.get("retry-after");
  const retry = retryAfter && /^\d{1,5}$/.test(retryAfter) ? Number(retryAfter) : undefined;
  const retryAfterSeconds = response.status === 503 ? Math.max(30, retry ?? 0) + Math.random() * 10 : response.status === 429 ? retry : undefined;
  throw new AccessRequestFailed(response.status === 401 || response.status === 403, retryAfterSeconds);
}

function describeWidening(before: ChannelAccess, after: ChannelAccess, isolated: boolean): string | undefined {
  const read = after.read.filter(channel => !before.canRead(channel, isolated)).map(channel => `#${channel}`);
  const post = after.post.filter(channel => !before.canPost(channel, isolated)).map(channel => `#${channel}`);
  const parts = [...(read.length ? [`read ${read.join(", ")}`] : []), ...(post.length ? [`post to ${post.join(", ")}`] : [])];
  return parts.length ? `You can now ${parts.join(" and ")}.` : undefined;
}

function holdAccessCalls(agent: MeshAgent, stopping: AbortSignal): { signal: AbortSignal; end: () => void } {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const lifetime = new AbortController();
  pendingBinds.set(agent, pending);
  const end = () => {
    clearTimeout(timeout);
    stopping.removeEventListener("abort", end);
    if (pendingBinds.get(agent) === pending) pendingBinds.delete(agent);
    release();
    lifetime.abort();
  };
  const timeout = setTimeout(end, RECONNECT_FLOOR_MS);
  stopping.addEventListener("abort", end, { once: true });
  if (stopping.aborted) end();
  return { signal: lifetime.signal, end };
}

function channelAccessReader(agent: MeshAgent, ep: CotalEndpoint, lifecycleUid: string, signal: AbortSignal, wireEpoch: () => number) {
  let lastAccess: ChannelAccess | undefined;
  let admittedEpoch: number | undefined;
  const notice = async (access: AccessMaterial, requestSignal = signal): Promise<number | "unchanged" | "unsupported"> => {
    if (!lastAccess) return "unchanged";
    const { read, post, partialRead, partialPost } = lastAccess;
    const answer = await accessRequest(access, "", { lifecycleUid,
      allowSubscribe: [...read, ...(partialRead ?? [])], allowPublish: [...post, ...(partialPost ?? [])] }, requestSignal);
    if (answer === "unsupported" || answer === "unchanged") return answer;
    const revision = (answer as { revision?: unknown } | null)?.revision;
    if (!answer || typeof answer !== "object" || Object.keys(answer).length !== 1 || typeof revision !== "number" ||
        !Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid channel access answer");
    return revision;
  };

  const adopt = async (access: AccessMaterial, requestSignal = signal): Promise<boolean | "unsupported"> => {
    const epoch = wireEpoch();
    const [wire] = ep.nativeConnections();
    if (!wire) return false;
    const caller = await ep.listingCaller();
    if (!caller || requestSignal.aborted) return false;
    const answer = await accessRequest(access, "/admitted", { lifecycleUid, ...wire, generation: caller.generation }, requestSignal);
    if (requestSignal.aborted || epoch !== wireEpoch()) return false;
    if (answer === "unsupported") return answer;
    const permissions = readIssuedSubjectPermissions(answer);
    if (!ep.installChannelAccess(wire, permissions)) return false;
    const current = ep.channelAccess();
    if (lastAccess) {
      const message = describeWidening(lastAccess, current, ep.channelRoutingMode() === "isolated");
      if (message) notices.set(agent, message);
    }
    lastAccess = current;
    admittedEpoch = epoch;
    return true;
  };

  return { notice, adopt, hasAccess: () => lastAccess !== undefined, admittedEpoch: () => admittedEpoch };
}

async function watchChannelAccess(agent: MeshAgent, ep: CotalEndpoint, lifecycleUid: string, loadMaterial: (signal: AbortSignal) => Promise<string>,
  signal: AbortSignal, wireEpoch: () => number, pauseRightsWatch: () => Promise<() => void>): Promise<void> {
  let unsupported: { epoch: number; retryAt: number } | undefined;
  let nextAttempt = 0;
  let reconnectFloor = 0;
  let adoptionBackoff = ADMISSION_RETRY_MS;
  let lastAttemptedRevision: number | undefined;
  let deferredRevision: number | undefined;
  let probeDelay = 1_000;
  let noAdmissionUntil = 0;
  let failedAdmissionEpoch: number | undefined;
  let access: AccessMaterial | undefined;
  let materialRetryAt = 0;
  let mayLoad = true;
  const reader = channelAccessReader(agent, ep, lifecycleUid, signal, wireEpoch);
  const isBusy = () => (activeCalls.get(agent) ?? 0) > 0;
  const markUnsupported = () => { unsupported = { epoch: wireEpoch(), retryAt: performance.now() + MAX_ADMISSION_RETRY_MS }; };
  const deferAdoption = () => {
    nextAttempt = performance.now() + adoptionBackoff;
    adoptionBackoff = Math.min(MAX_ADMISSION_RETRY_MS, adoptionBackoff * 2);
  };
  const refresh = async (access: AccessMaterial, revision: number) => {
    while (isBusy()) await delay(250, undefined, { signal });
    await delay(Math.max(0, nextAttempt - performance.now()), undefined, { signal });
    if (signal.aborted || !agent.transportConnected) return;
    const epoch = wireEpoch();
    let hold: ReturnType<typeof holdAccessCalls> | undefined;
    let readable: boolean | "unsupported" = false;
    let failed = false;
    let checkedAdmission = false;
    // Delivery's own read-only watch can outlast the quiet window. End its reply wait before
    // draining; on resume it reads a fresh view whether or not the transport changed.
    const resumeRightsWatch = await pauseRightsWatch();
    try {
      if (signal.aborted || !agent.transportConnected) return;
      if (epoch === wireEpoch()) {
        await ep.refreshCredsRequestSafe({ isBusy, holdNewCalls: () => { hold = holdAccessCalls(agent, signal); }, stillWidening: async () => {
          if (signal.aborted || epoch !== wireEpoch()) return false;
          const answer = await reader.notice(access, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
          if (answer === "unsupported") markUnsupported();
          return answer === revision;
        } });
      }
      const requestSignal = hold?.signal ?? signal;
      if (hold && epoch !== wireEpoch()) {
        while (!agent.transportConnected && !requestSignal.aborted) {
          await delay(25, undefined, { signal: requestSignal }).catch(() => undefined);
        }
      }
      if (epoch !== wireEpoch() && agent.transportConnected && !requestSignal.aborted) {
        checkedAdmission = true;
        try { readable = await reader.adopt(access, requestSignal); }
        catch (error) {
          if (error instanceof AccessRequestFailed && error.reloadMaterial) throw error;
          // Failed admission gets the same bounded adoption backoff as a negative read.
        }
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const tried = hold !== undefined;
      hold?.end();
      reconnectFloor = performance.now() + RECONNECT_FLOOR_MS;
      nextAttempt = reconnectFloor;
      // The native reconnect can return before the endpoint finishes binding. In that case the
      // watch reads admission when transport comes up, without treating the unfinished bind as a failure.
      const attempted = tried || epoch !== wireEpoch();
      if (!signal.aborted && attempted) {
        lastAttemptedRevision = revision;
        deferredRevision = undefined;
      }
      const observedReconnect = checkedAdmission && attempted;
      if (!signal.aborted && (observedReconnect || tried && failed)) {
        if (readable !== true) {
          deferAdoption();
          noAdmissionUntil = nextAttempt;
          failedAdmissionEpoch = wireEpoch();
          deferredRevision = revision;
        } else {
          failedAdmissionEpoch = undefined;
          deferredRevision = undefined;
        }
        if (readable === "unsupported") markUnsupported();
      }
      resumeRightsWatch();
    }
  };

  while (!signal.aborted) {
    try {
      if (!agent.connected || !agent.transportConnected) { await delay(250, undefined, { signal }); continue; }
      if (unsupported) {
        if (unsupported.epoch === wireEpoch() || performance.now() < unsupported.retryAt) { await delay(1_000, undefined, { signal }); continue; }
        unsupported = undefined;
        if (!access) mayLoad = true;
      }
      if (mayLoad && performance.now() >= materialRetryAt) {
        materialRetryAt = performance.now() + MATERIAL_RETRY_MS;
        mayLoad = false;
        access = parseMaterial(await loadMaterial(signal), agent);
        if (!access) { markUnsupported(); continue; }
      }
      if (!access) {
        await delay(1_000, undefined, { signal });
        continue;
      }
      if (reader.admittedEpoch() !== wireEpoch() && (failedAdmissionEpoch !== wireEpoch() || performance.now() >= noAdmissionUntil)) {
        noAdmissionUntil = performance.now() + ADMISSION_RETRY_MS;
        failedAdmissionEpoch = wireEpoch();
        const admitted = await reader.adopt(access).catch((error: unknown) => {
          if (!reader.hasAccess() || error instanceof AccessRequestFailed && error.reloadMaterial) throw error;
          return false;
        });
        if (admitted === "unsupported") { markUnsupported(); continue; }
        if (admitted) {
          // Only the next notice can settle a pending widening or report a new one.
          deferredRevision = undefined;
          failedAdmissionEpoch = undefined;
          nextAttempt = reconnectFloor;
        }
      }
      if (!reader.hasAccess()) { await delay(1_000, undefined, { signal }); continue; }
      if (performance.now() < nextAttempt) { await delay(Math.min(1_000, nextAttempt - performance.now()), undefined, { signal }); continue; }
      const answer = await reader.notice(access);
      probeDelay = 1_000;
      if (answer === "unsupported") markUnsupported();
      else if (answer === "unchanged") {
        lastAttemptedRevision = undefined;
        deferredRevision = undefined;
        adoptionBackoff = ADMISSION_RETRY_MS;
      } else {
        if (answer === lastAttemptedRevision && answer !== deferredRevision) {
          deferredRevision = answer;
          deferAdoption();
        } else {
          if (answer !== lastAttemptedRevision) adoptionBackoff = ADMISSION_RETRY_MS;
          await refresh(access, answer);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if ((error instanceof AccessRequestFailed && error.reloadMaterial) || !access) mayLoad = true;
      const retryAfter = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
      await delay(retryAfter === undefined ? probeDelay : 1_000 * retryAfter, undefined, { signal });
      probeDelay = Math.min(60_000, probeDelay * 2);
    }
  }
}

export function trackChannelAccess(agent: MeshAgent, ep: CotalEndpoint, loadMaterial: (signal: AbortSignal) => Promise<string>,
  pauseRightsWatch: () => Promise<() => void>): void {
  const lifecycleUid = agent.config.lifecycleUid;
  if (!lifecycleUid || ep.mediatedChannels) return;
  const stop = new AbortController();
  const { signal } = stop;
  let started = false;
  let epoch = 0;
  agent.on("transport", ({ connected }: { connected: boolean }) => { if (!connected) epoch++; });
  agent.on("connection", ({ connected }: { connected: boolean }) => {
    if (connected && !started && !signal.aborted) {
      started = true;
      activeCalls.set(agent, 0);
      void watchChannelAccess(agent, ep, lifecycleUid, loadMaterial, signal, () => epoch, pauseRightsWatch).catch(() => {}).finally(() => {
        activeCalls.delete(agent);
        pendingBinds.delete(agent);
      });
    }
  });
  agent.once("stopping", () => stop.abort());
}
