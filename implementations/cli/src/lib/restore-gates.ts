import { randomInt } from "node:crypto";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import {
  ARTIFACTS_ENDPOINT, DEV_OWNER, assertAuthStoreConfig, dialerFor, epAuthBucket, isStreamNotFound, mintCreds, newIdentity,
  epgateKey, parseEndpointGate, parseServiceSpec, parseServiceStatus, principalKey, provisionEndpointGateOpen, readSvcRecordLeader, RECORD_KINDS,
  recordSpecKey, recordStatusKey, serveIssuanceGateKv, standaloneConnectOpts,
} from "@cotal-ai/core";
import {
  getSpaceAuth, loadManagerInstanceIdentity, readDaemonEndpointInstanceId, readDaemonEndpointServeId,
  restoreGateEndpoints, workspaceSecretStore, type MaintenanceReadyRecord, type RestoreGateEndpoint, type RestoreGateProof, type RestoreGateProofs,
} from "@cotal-ai/workspace";
import { connectIsolatedBroker, type IsolatedBroker } from "./isolated-broker.js";

type GateIdentity = { instanceId: string; principal: string };
type Identities = Record<RestoreGateEndpoint, GateIdentity | null>;
type Evidence = { revision: number; statusEpoch?: number; gateEpoch?: number };
type StoreEvidence = Record<RestoreGateEndpoint, Evidence | null>;

async function openGateStore(nc: Parameters<typeof jetstreamManager>[0], space: string): Promise<KV> {
  const bucket = epAuthBucket(space);
  const jsm = await jetstreamManager(nc, { checkAPI: false });
  assertAuthStoreConfig((await jsm.streams.info(`KV_${bucket}`)).config, space);
  return new Kvm(nc).open(bucket, { allow_direct: false });
}

export async function restoreGateIdentities(root: string, space: string, open: boolean): Promise<Identities> {
  const manager = loadManagerInstanceIdentity(root, space);
  const store = workspaceSecretStore(root);
  const files = open ? undefined : await readDaemonEndpointInstanceId(store, space, ARTIFACTS_ENDPOINT);
  const serveId = open ? undefined : await readDaemonEndpointServeId(store, space, ARTIFACTS_ENDPOINT);
  return {
    manager: manager ? { instanceId: manager.instanceId, principal: principalKey(DEV_OWNER, manager.serveIdentity.id).key } : null,
    artifacts: files && serveId ? { instanceId: files, principal: principalKey(DEV_OWNER, serveId).key } : null,
  };
}

async function observeSourceStatus(jsm: JetStreamManager, space: string, key: string) {
  try { return await readSvcRecordLeader(jsm, space, key); }
  catch (error) {
    if (isStreamNotFound((error as Error).cause)) return undefined;
    throw error;
  }
}

function assertOrdinaryGate(gate: { principal: string; authorityFamily?: string; state: string }, endpoint: string, identity: GateIdentity): void {
  if (gate.principal !== identity.principal || gate.authorityFamily !== undefined || gate.state === "retired")
    throw new Error(`${endpoint}/${identity.instanceId}: the issuance gate conflicts with the retained serving identity`);
}

export async function readRestoreGateEvidence(broker: IsolatedBroker, space: string, ids: Identities): Promise<StoreEvidence> {
  const evidence: StoreEvidence = { manager: null, artifacts: null };
  if (!ids.manager && !ids.artifacts) return evidence;
  const nc = await connectIsolatedBroker(broker, await broker.addLogin({ profile: "restore-gate-read" }));
  try {
    const jsm = await jetstreamManager(nc, { checkAPI: false });
    for (const endpoint of restoreGateEndpoints) {
      const identity = ids[endpoint];
      if (!identity) continue;
      const { instanceId } = identity;
      const spec = await readSvcRecordLeader(jsm, space, recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]));
      if (spec && !("deleted" in spec) && parseServiceSpec(spec.value, { endpoint }).owner !== DEV_OWNER)
        throw new Error(`${endpoint}/${instanceId}: the stored spec belongs to a different owner`);
      const status = spec && await readSvcRecordLeader(jsm, space, recordStatusKey(RECORD_KINDS.svc, [endpoint, instanceId]));
      evidence[endpoint] = {
        revision: spec?.revision ?? 0,
        ...(status && !("deleted" in status) ? { statusEpoch: parseServiceStatus(status.value).epoch } : {}),
      };
    }
    return evidence;
  } finally { await nc.close(); }
}

export function reportUnreadableSourceEpochs(): void {
  console.error("The replaced store's service epochs could not all be read. Restore will use the clock and the evidence it could read.");
}

export async function readReplacedGateEvidence(broker: IsolatedBroker, space: string, ids: Identities): Promise<StoreEvidence | undefined> {
  let nc;
  try {
    nc = await connectIsolatedBroker(broker, await broker.addLogin({ profile: "restore-gate-read" }));
    const jsm = await jetstreamManager(nc, { checkAPI: false });
    let authKv: KV | undefined;
    try { authKv = await openGateStore(nc, space); }
    catch (error) { if (!isStreamNotFound(error)) throw error; }
    const evidence: StoreEvidence = { manager: null, artifacts: null };
    let unreadable = false;
    for (const endpoint of restoreGateEndpoints) {
      const identity = ids[endpoint];
      if (!identity) continue;
      try {
        const { instanceId } = identity;
        const status = await observeSourceStatus(jsm, space, recordStatusKey(RECORD_KINDS.svc, [endpoint, instanceId]));
        const gate = authKv && await serveIssuanceGateKv(authKv, space, { endpoint, instanceId }).observe();
        if (gate) assertOrdinaryGate(gate, endpoint, identity);
        evidence[endpoint] = {
          revision: 0,
          ...(status && !("deleted" in status) ? { statusEpoch: parseServiceStatus(status.value).epoch } : {}),
          ...(gate ? { gateEpoch: gate.processEpoch } : {}),
        };
      } catch { unreadable = true; }
    }
    if (unreadable) reportUnreadableSourceEpochs();
    return evidence;
  } catch {
    reportUnreadableSourceEpochs();
    return undefined;
  } finally { await nc?.close().catch(() => {}); }
}

function retainedGateIdentities(ids: Identities, evidence: StoreEvidence): Identities | undefined {
  const retained = {
    manager: evidence.manager?.revision ? ids.manager : null,
    artifacts: evidence.artifacts?.revision ? ids.artifacts : null,
  };
  return retained.manager || retained.artifacts ? retained : undefined;
}

export async function inspectRestoredGateHistory(broker: IsolatedBroker, root: string, journal: MaintenanceReadyRecord, onlyRegistry: boolean) {
  if (onlyRegistry) return undefined;
  const identities = await restoreGateIdentities(root, journal.space, journal.mode === "open");
  const evidence = await readRestoreGateEvidence(broker, journal.space, identities);
  const retained = retainedGateIdentities(identities, evidence);
  return retained && { identities: retained, evidence };
}

export function chooseRestoreGateProofs(ids: Identities, target: StoreEvidence, source: StoreEvidence | undefined, times: readonly string[]): RestoreGateProofs {
  const now = Date.now();
  const safeTime = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && Number.isSafeInteger(ms * 1024 + 1023);
  if (!safeTime(now)) throw new Error("local clock is outside the safe restore epoch range");
  const base = Math.max(now, ...times.map((time) => Date.parse(time)).filter(safeTime)) * 1024;
  // The final millisecond bucket must reserve its highest value for the first registration.
  const suffixLimit = Math.min(1024, Number.MAX_SAFE_INTEGER - base);
  const result: Record<RestoreGateEndpoint, RestoreGateProofs[RestoreGateEndpoint]> = { manager: null, artifacts: null };
  for (const endpoint of restoreGateEndpoints) {
    const identity = ids[endpoint];
    if (!identity) continue;
    const restored = target[endpoint];
    if (!restored) throw new Error(`${endpoint}/${identity.instanceId}: missing restored registration proof`);
    if (restored.revision === 0) continue;
    const replaced = source?.[endpoint];
    const older = [restored.statusEpoch, replaced?.statusEpoch, replaced?.gateEpoch];
    // If all newer evidence was lost, clock and randomness cannot prove non-reuse. This does not revoke old credentials.
    const processEpoch = Math.max(base + randomInt(suffixLimit), ...older.map((epoch) => epoch === undefined ? 0 : epoch + 1));
    if (!Number.isSafeInteger(processEpoch + 1))
      throw new Error(`${endpoint}/${identity.instanceId}: restore epoch ${processEpoch} leaves no safe successor`);
    result[endpoint] = { ...identity, processEpoch, registrationRevision: restored.revision };
  }
  return result;
}

export async function applyRestoreGateProofs(broker: IsolatedBroker, space: string, identities: Identities, proofs: RestoreGateProofs): Promise<void> {
  for (const endpoint of restoreGateEndpoints) {
    const proof = proofs[endpoint];
    if (proof) checkIdentity(endpoint, identities[endpoint], proof);
  }
  const current = await readRestoreGateEvidence(broker, space, proofs);
  for (const endpoint of restoreGateEndpoints) {
    const proof = proofs[endpoint];
    if (!proof) continue;
    const { instanceId, principal, processEpoch, registrationRevision } = proof;
    const nc = await connectIsolatedBroker(broker, await broker.addLogin({ profile: "restore-gate-create", endpoint, instanceId }));
    try {
      const kv = await openGateStore(nc, space);
      if (await checkRecordedGate(kv, space, endpoint, proof)) continue;
      if (current[endpoint]?.revision !== registrationRevision)
        throw new Error(`${endpoint}/${instanceId}: restored spec revision ${current[endpoint]?.revision} conflicts with recorded revision ${registrationRevision} for restore epoch ${processEpoch}`);
      const currentStatusEpoch = current[endpoint]?.statusEpoch;
      if (currentStatusEpoch !== undefined && currentStatusEpoch >= processEpoch)
        throw new Error(`${endpoint}/${instanceId}: restored status epoch ${currentStatusEpoch} conflicts with recorded restore epoch ${processEpoch}`);
      await provisionEndpointGateOpen(kv, { endpoint, instanceId, principal, priorRegistration: { processEpoch, registrationRevision } });
    } finally { await nc.close(); }
  }
}

function checkIdentity(endpoint: string, identity: GateIdentity | null, proof: RestoreGateProof): void {
  if (!identity || proof.instanceId !== identity.instanceId || proof.principal !== identity.principal)
    throw new Error(`${endpoint}/${proof.instanceId}: retained identity conflicts with the recorded restore gate proof`);
}

async function checkRecordedGate(kv: KV, space: string, endpoint: RestoreGateEndpoint, proof: RestoreGateProof): Promise<boolean> {
  const { instanceId } = proof;
  const gate = await serveIssuanceGateKv(kv, space, { endpoint, instanceId }).observe();
  if (!gate) return false;
  verifyRecordedGate(gate, endpoint, proof);
  return true;
}

function verifyRecordedGate(gate: ReturnType<typeof parseEndpointGate>, endpoint: RestoreGateEndpoint, proof: RestoreGateProof): void {
  const { instanceId, processEpoch, registrationRevision } = proof;
  assertOrdinaryGate(gate, endpoint, proof);
  const valid = gate.processEpoch === processEpoch ? gate.registrationRevision === registrationRevision
    : gate.processEpoch > processEpoch && gate.registrationRevision > registrationRevision;
  if (!valid)
    throw new Error(`${endpoint}/${instanceId}: gate epoch ${gate.processEpoch} and revision ${gate.registrationRevision} conflict with restore epoch ${processEpoch} and revision ${registrationRevision}`);
}

/** A bound listener can only be verified. New seed writes happen on the stopped target. */
export async function verifyLiveRestoreGates(attempt: { root: string; space: string; server: string; mode: string }, proofs: RestoreGateProofs, tls: boolean): Promise<void> {
  const { root, space, server } = attempt;
  const ids = await restoreGateIdentities(root, space, attempt.mode === "open");
  const auth = attempt.mode === "open" ? undefined : await getSpaceAuth(workspaceSecretStore(root), space);
  if (attempt.mode !== "open" && !auth) throw new Error(`restore of ${space} has no retained trust material`);
  const identity = newIdentity();
  const creds = auth ? await mintCreds(auth, identity, "restore", { restore: { operation: "authority-evidence" } }) : undefined;
  const nc = await dialerFor(server)({ servers: server, ...standaloneConnectOpts({ creds, tls }), reconnect: false });
  try {
    const bucket = epAuthBucket(space);
    const jsm = await jetstreamManager(nc, { checkAPI: false });
    for (const endpoint of restoreGateEndpoints) {
      const proof = proofs[endpoint];
      if (!proof) continue;
      checkIdentity(endpoint, ids[endpoint], proof);
      const key = epgateKey(endpoint, proof.instanceId);
      try {
        const row = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
        if (row === null) throw new Error("the recorded gate is missing");
        if (row.header?.get("KV-Operation")) throw new Error("the gate carries a deletion marker");
        verifyRecordedGate(parseEndpointGate(row.data, key), endpoint, proof);
      } catch (error) {
        throw new Error(`${endpoint}/${proof.instanceId}: could not establish the recorded restore gate at epoch ${proof.processEpoch}: ${(error as Error).message}`, { cause: error });
      }
    }
  } finally { await nc.close(); }
}
