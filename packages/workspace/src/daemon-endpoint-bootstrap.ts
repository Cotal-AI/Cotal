/**
 * The signer holder's start-up for an endpoint the delivery daemon serves (A1, plan section 2, E1).
 *
 * Order matters and is the plan's: the daemon starts first and binds Plane-3 and the delivery-admin
 * rail with the endpoint `unbound`. Only then does this run, because registration's barrier verify-
 * evicts a superseded serve family through that same rail, so a registration before the daemon had no
 * eviction oracle to call. Then:
 *
 *  1. load or create the persisted instance id and serve identity (the same on every start, so a
 *     restart is a takeover of the same registration);
 *  2. register and mint the serve credential behind the issuance fence (`registerDaemonEndpoint`), and
 *     mint the endpoint's store credentials;
 *  3. write every credential to the store the daemon reads;
 *  4. ask the daemon to adopt, with a fresh adoption op id; the daemon re-derives the grant, checks the
 *     candidate's rows, binds and answers what bound;
 *  5. write `ready` only when that answer names the credential just minted and the op id just sent.
 *
 * Any failure throws, so the caller (`ensureDelivery`) reports the endpoint loudly unbound. Nothing
 * here falls back to serving without the daemon's proof.
 */
import {
  ARTIFACTS_ENDPOINT, artifactsClusterArtifacts, artifactsContractArtifactValues,
  GateReconcileRefused, mintCreds, mintLifecycleUid, newIdentity, type ControlReply, type Profile, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import { setTimeout as delay } from "node:timers/promises";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND,
  daemonEndpointKey, DAEMON_ENDPOINT_SERVE_CREDS_KIND, loadOrCreateDaemonEndpointInstanceId,
  loadOrCreateDaemonEndpointServeIdentity, readDaemonEndpointInstanceId,
} from "./daemon-endpoint-material.js";
import {
  healDaemonEndpointGate, healDaemonEndpointServe, observeDaemonEndpointGate, registerDaemonEndpoint, remintDaemonEndpointServe, writeDaemonEndpointReady,
  type DaemonEndpointContract, type DaemonEndpointTarget,
} from "./daemon-endpoint-registration.js";
import { eligibleAtMs, HealNotYetEligible, LEGACY_FREEZE_REFUSAL, PostReopenFailure, ReadyWriteFailed } from "./daemon-endpoint-heal.js";
import { DELIVERY_ADMIN_BOOT_WAIT_MS, isUnansweredDeliveryAdmin, untilDeliveryAdminAnswers, withScopedEndpoint } from "./endpoint-evict.js";

/** A store credential a served endpoint needs beside its serve credential: the profile it is minted
 *  under and the material kind it is written to. Its nkey is fresh on every mint. */
export interface DaemonEndpointStoreCred {
  profile: Profile;
  kind: string;
}

/** What one delivery-served endpoint needs from the signer holder. */
export interface DaemonEndpointBootstrap extends DaemonEndpointContract {
  storeCreds: readonly DaemonEndpointStoreCred[];
}

/** The endpoints the signer holder can bootstrap for a delivery daemon, by the name `--serve` takes. */
export const DAEMON_ENDPOINT_BOOTSTRAPS: Readonly<Record<string, () => DaemonEndpointBootstrap>> = Object.freeze({
  [ARTIFACTS_ENDPOINT]: () => ({
    endpoint: ARTIFACTS_ENDPOINT,
    cluster: artifactsClusterArtifacts(),
    artifactValues: artifactsContractArtifactValues,
    storeCreds: [
      { profile: "artifact-data" as const, kind: ARTIFACT_DATA_CREDS_KIND },
      { profile: "artifact-sweeper" as const, kind: ARTIFACT_SWEEPER_CREDS_KIND },
    ],
  }),
});

/** Parse the endpoint names `cotal up --serve` takes: comma-separated, deduplicated, each one an
 *  endpoint the signer holder can bootstrap. Throws naming the unknown names and the known ones. */
export function parseServeEndpoints(raw: string): string[] {
  const names = [...new Set(raw.split(",").map((n) => n.trim()).filter((n) => n.length > 0))];
  if (names.length === 0) throw new Error("--serve needs an endpoint name (for example --serve artifacts)");
  const unknown = names.filter((n) => !Object.hasOwn(DAEMON_ENDPOINT_BOOTSTRAPS, n));
  if (unknown.length)
    throw new Error(`--serve ${unknown.join(",")}: the delivery daemon serves only ${Object.keys(DAEMON_ENDPOINT_BOOTSTRAPS).join(", ")}`);
  return names;
}

/** A daemon whose lease is ready but whose start-up has not finished refuses an adoption with this
 *  text, adopting nothing. The launcher returns as soon as the lease is ready, so the first adoption
 *  can land in that window; it is waited out like an unanswered rail, not reported as a failure. */
const STILL_STARTING = /has not finished starting; nothing adopted/;

class DaemonStillStarting extends Error {}

/** Send one delivery-admin request on a scoped, short-lived `endpoint-evictor` credential: the one
 *  profile that publishes exactly that rail and nothing else. */
async function deliveryAdmin(
  target: { space: string; servers: string; auth: SpaceAuth; tls?: boolean },
  op: string,
  args: Record<string, unknown>,
  log: (line: string) => void,
): Promise<ControlReply> {
  let last: ControlReply | undefined;
  try {
    return await untilDeliveryAdminAnswers(DELIVERY_ADMIN_BOOT_WAIT_MS, async (requestMs) => {
      const reply = await withScopedEndpoint({ space: target.space, servers: target.servers, auth: target.auth, tlsRequired: target.tls }, "endpoint-evictor", `delivery-endpoint-${op}`,
        (ep) => ep.requestDeliveryAdmin(op, args, requestMs(20_000)));
      if (!reply.ok && STILL_STARTING.test(reply.error ?? "")) { last = reply; throw new DaemonStillStarting(reply.error); }
      return reply;
    },
    (reason, delayMs) => log(`• ${String(args.endpoint)}: waiting for the delivery daemon's admin rail (${reason}); retrying in ${delayMs}ms`),
    (e) => e instanceof DaemonStillStarting || isUnansweredDeliveryAdmin(e));
  } catch (e) {
    // The wait ended while the daemon was still starting: its own refusal is the answer.
    if (e instanceof DaemonStillStarting && last !== undefined) return last;
    throw e;
  }
}

/** Register a delivery-served endpoint, hand its credentials to the daemon, and write `ready` on the
 *  daemon's proof. Returns the epoch it bound at. */
export async function bootstrapDaemonEndpoint(
  target: HandOverTarget,
  endpoint: DaemonEndpointBootstrap,
): Promise<{ epoch: number; instanceId: string }> {
  return handOver(target, endpoint, "register");
}

type HandOverTarget = {
  auth: SpaceAuth; servers: string; space: string; tls?: boolean; store: SecretStore; log: (line: string) => void;
  /** Test seams, never set by a CLI or daemon option: the executors' and the serve credential's lifetimes. */
  registrationExecutorTtlSec?: number; serveCredentialTtlSec?: number;
};

/** Renew a delivery-served endpoint's three credentials (the manager's renewal pass): re-mint the serve
 *  credential for the same registration at the current epoch behind the fence, re-mint the store
 *  credentials, and have the daemon adopt them. The daemon binds the candidate only after its own
 *  checks, and keeps the last-good connection serving on any refusal; `ready` is rewritten only when
 *  it reports this exact credential bound. Throws on any refusal, so the caller records it loudly. */
export async function renewDaemonEndpoint(
  target: HandOverTarget,
  endpoint: DaemonEndpointBootstrap,
): Promise<{ epoch: number; instanceId: string }> {
  return handOver(target, endpoint, "renew");
}

async function handOver(
  target: HandOverTarget,
  endpoint: DaemonEndpointBootstrap,
  mode: "register" | "renew",
): Promise<{ epoch: number; instanceId: string }> {
  const { store, space } = target;
  const name = endpoint.endpoint;
  const instanceId = await loadOrCreateDaemonEndpointInstanceId(store, space, name);
  const serveIdentity = await loadOrCreateDaemonEndpointServeIdentity(store, space, name);
  const reg: DaemonEndpointTarget = { auth: target.auth, servers: target.servers, space, tls: target.tls, instanceId, serveIdentity, log: target.log, store,
    ...(target.registrationExecutorTtlSec !== undefined ? { registrationExecutorTtlSec: target.registrationExecutorTtlSec } : {}),
    ...(target.serveCredentialTtlSec !== undefined ? { serveCredentialTtlSec: target.serveCredentialTtlSec } : {}) };
  if (mode === "register") {
    await healBeforeRegistering(reg, name);
    return adoptMinted(target, endpoint, reg, await registerDaemonEndpoint(reg, endpoint), "registered");
  }
  const { minted, healed } = await renewOrHeal(reg, endpoint);
  try {
    return await adoptMinted(target, endpoint, reg, minted, healed ? "healed" : "renewed");
  } catch (e) {
    if (e instanceof ReadyWriteFailed) throw e;
    throw new PostReopenFailure(name, healed, minted.grant.epoch, (e as { step?: string }).step ?? "the daemon's adoption", e);
  }
}

/** The renewal owner's gate poll: one read of a served endpoint's gate in a short read-only executor
 *  session. `undefined` when this space has no instance of the endpoint. */
export async function readDaemonEndpointGate(
  target: HandOverTarget,
  name: string,
): Promise<Awaited<ReturnType<typeof observeDaemonEndpointGate>> | undefined> {
  const instanceId = await readDaemonEndpointInstanceId(target.store, target.space, name);
  if (instanceId === undefined) return undefined;
  // Loading the serve identity creates it on first use; the poll keeps that effect though the gate read needs no identity.
  await loadOrCreateDaemonEndpointServeIdentity(target.store, target.space, name);
  return observeDaemonEndpointGate({ auth: target.auth, servers: target.servers, space: target.space, tls: target.tls, instanceId, log: target.log, store: target.store }, name);
}

/** A renewal reads the gate first (SPEC 13.1): open re-mints, an attributed freeze heals and re-mints in
 *  one repair session, and a legacy freeze or any other state refuses. */
async function renewOrHeal(reg: DaemonEndpointTarget, endpoint: DaemonEndpointBootstrap): Promise<{ minted: Awaited<ReturnType<typeof remintDaemonEndpointServe>>; healed: boolean }> {
  const name = endpoint.endpoint;
  const gate = await observeDaemonEndpointGate(reg, name);
  if (gate.state === "open") return { minted: await remintDaemonEndpointServe(reg, endpoint), healed: false };
  if (gate.state === "other") throw new Error(`${name}/${reg.instanceId}: the issuance gate is ${gate.detail}, so nothing is re-minted; a restart re-registers`);
  if (!gate.freeze.executor) throw new Error(`${name}/${reg.instanceId}: ${LEGACY_FREEZE_REFUSAL}; nothing is re-minted`);
  try {
    return { minted: await healDaemonEndpointServe(reg, endpoint, gate.freeze), healed: true };
  } catch (e) {
    if (e instanceof GateReconcileRefused && e.condition === "not-yet-eligible" && e.eligibleAt !== undefined)
      throw new HealNotYetEligible(e.eligibleAt, `${name}/${reg.instanceId}: ${e.message}`);
    throw e;
  }
}

/** A bootstrap that finds an attributed freeze waits for its eligibility with no executor open, heals
 *  it in its own repair session, and only then registers in a fresh one (SPEC 13.1). A legacy freeze is
 *  left to the registration's freeze-holder-gone repair, as before. */
async function healBeforeRegistering(reg: DaemonEndpointTarget, name: string): Promise<void> {
  for (;;) {
    const gate = await observeDaemonEndpointGate(reg, name);
    if (gate.state !== "frozen" || !gate.freeze.executor) return;
    const wait = eligibleAtMs(gate.freeze.executor) - Date.now();
    if (wait > 0) {
      reg.log(`• ${name}: the issuance gate is frozen by an earlier registration; waiting until ${new Date(Date.now() + wait).toISOString()} for its executor's bound, then healing it`);
      await delay(wait);
      continue;
    }
    try {
      await healDaemonEndpointGate(reg, name, gate.freeze);
      return;
    } catch (e) {
      // The broker's clock can trail the local one; its eligibility time is the one that counts.
      if (!(e instanceof GateReconcileRefused && e.condition === "not-yet-eligible" && e.eligibleAt !== undefined)) throw e;
      reg.log(`• ${name}: ${e.message}; waiting`);
      await delay(Math.max(1000, e.eligibleAt - Date.now()));
    }
  }
}

/** Write the store credentials and the serve credential, have the daemon adopt them, and write `ready`
 *  on its proof. A failure names the step that failed. */
async function adoptMinted(
  target: HandOverTarget, endpoint: DaemonEndpointBootstrap, reg: DaemonEndpointTarget,
  minted: Awaited<ReturnType<typeof remintDaemonEndpointServe>>, verb: "registered" | "renewed" | "healed",
): Promise<{ epoch: number; instanceId: string }> {
  const { store, space, log } = target;
  const name = endpoint.endpoint;
  const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { step: label }); }
  };
  await step("the store credentials", async () => {
    for (const cred of endpoint.storeCreds)
      await store.put(daemonEndpointKey(space, name, cred.kind), await mintCreds(target.auth, newIdentity(), cred.profile));
    await store.put(daemonEndpointKey(space, name, DAEMON_ENDPOINT_SERVE_CREDS_KIND), minted.creds);
  });
  const s = await step("the daemon's adoption", () => adoptAndConfirm(target, name, reg.instanceId));
  try {
    await writeDaemonEndpointReady(reg, name, minted, { epoch: s.epoch, credentialFingerprint: s.credentialFingerprint });
  } catch (e) {
    throw new ReadyWriteFailed(name, s.epoch, e);
  }
  log(`✓ ${name}: ${verb}, bound by the delivery daemon at epoch ${s.epoch}, ready`);
  return { epoch: s.epoch, instanceId: reg.instanceId };
}

/** Ask the daemon to adopt the stored credentials and confirm it reports this adoption bound. */
async function adoptAndConfirm(target: HandOverTarget, name: string, instanceId: string): Promise<{ epoch: number; credentialFingerprint: string }> {
  const adoptionOpId = mintLifecycleUid();
  const adopted = await deliveryAdmin(target, "adoptEndpointCreds", { endpoint: name, adoptionOpId }, target.log);
  if (!adopted.ok) throw new Error(`${name}: the delivery daemon did not bind the credential just minted: ${adopted.error}`);
  const reply = await deliveryAdmin(target, "serveState", { endpoint: name }, target.log);
  if (!reply.ok) throw new Error(`${name}: the delivery daemon did not report its serve state: ${reply.error}`);
  const state = reply.data as { bound?: boolean; state?: { epoch?: unknown; credentialFingerprint?: unknown; adoptionOpId?: unknown; instanceId?: unknown } } | undefined;
  const s = state?.state;
  if (state?.bound !== true || s === undefined || typeof s.epoch !== "number" || typeof s.credentialFingerprint !== "string")
    throw new Error(`${name}: the delivery daemon reports it unbound after adoption (${JSON.stringify(state ?? null)}); ready was not written`);
  if (s.adoptionOpId !== adoptionOpId || s.instanceId !== instanceId)
    throw new Error(`${name}: the delivery daemon reports a bind from another adoption (op ${String(s.adoptionOpId)}), not the one just sent; ready was not written`);
  return { epoch: s.epoch, credentialFingerprint: s.credentialFingerprint };
}

/** Ask the delivery daemon one read-only question about the `artifacts` endpoint (`serveState` or
 *  `artifactHolders`), once, with a short wait: an operator command reports a daemon that does not
 *  answer rather than waiting for one to start. Throws when the rail is unanswered or the daemon
 *  refuses, with its own text. */
export async function askArtifactsEndpoint(
  target: { space: string; servers: string; auth: SpaceAuth; tls?: boolean },
  op: "serveState" | "artifactHolders",
): Promise<unknown> {
  const reply = await withScopedEndpoint({ space: target.space, servers: target.servers, auth: target.auth, tlsRequired: target.tls }, "endpoint-evictor", `artifacts-${op}`,
    (ep) => ep.requestDeliveryAdmin(op, { endpoint: ARTIFACTS_ENDPOINT }, 20_000));
  if (!reply.ok) throw new Error(reply.error ?? `${op}: the delivery daemon refused`);
  return reply.data;
}
