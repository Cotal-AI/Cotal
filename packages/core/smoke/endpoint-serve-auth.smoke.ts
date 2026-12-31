/**
 * v0.4 serve-credential confinement smoke (SPEC §13.9 serve rows; the D4 half of the split
 * serve-cred/D14 gate) — a real JWT-auth broker proves the DEDICATED `endpoint-serve` profile
 * minted from an `authorizeServeGrant`-branded ARTIFACT:
 *   - minting is gated on registry authorization over VERIFIED cluster bytes: a raw value, a
 *     structural copy, an agent-profile fold, and foreign name/instance/command grants all
 *     REFUSE at the mint;
 *   - the mint context is BOUND and FRESH: a foreign space, a foreign principal, a stale
 *     (un-re-verified) artifact, a superseded epoch, and a re-registered instance all refuse —
 *     every successful mint rides its own fresh registry fence;
 *   - a registered instance serves and replies THROUGH the restricted credential on all three
 *     rails (one/all/inst) plus the DERIVED describe, and the positive serve connection is
 *     watched for async violations (none may occur);
 *   - class-rail admission is queue-qualified ONLY and queue-pinned, per registered
 *     endpoint + command; the profile carries NO agent baseline (chat denied);
 *   - another instance's rail, an unregistered command, and a foreign endpoint are DENIED;
 *   - egress (reply/epe/ept-schedule/epr) is epoch-pinned: the wrong epoch and the timer
 *     `.armed` phase are DENIED; the own epoch-pinned timer `.fire` READ is granted, any
 *     other instance's or epoch's is not;
 *   - an ordinary caller credential cannot subscribe the class rail, publish unminted rails,
 *     or forge the instance's epe/ept/epr egress;
 *   - the admin profile's god-view is the MESSAGING plane only: chat/inst/svc subscribe, the
 *     space-wide `>` and the ep request rails are DENIED.
 * The `$JS.API` bind rows (effects/pool durables) and the full cross-resource D32 audit remain
 * the recorded D14 gate.
 *
 * Run: pnpm smoke:ep-serve:auth   (needs nats-server on PATH; part of smoke:ci)
 */
import { randomUUID } from "node:crypto";
import { matchesMainPermissions } from "./_off-channel-main.js";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import type { KV } from "@nats-io/kv";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  isReachable, createSpaceAuth, mintCreds, serverConfig, newIdentity, EpEnvelopeError, mintGeneration,
  serveEndpoint, compileContract, contractDigest, registerServiceInstance, authorizeServeGrant,
  completeFrozenRegistrationFromSpec,
  finalizeServeIssuance, credentialIdOf,
  epRequestSubject, epCallerReplyFilter, epServeFilter, epClassQueueGroup, spacePrefix,
  type EpCaller, type EndpointReply, type EpCommandDef,
  type DescribeAnswer, type ServiceNameAuthority, type EpServeGrant,
  type EpIssuanceGate, type EpIssuanceBarrier, type IssuedStore,
} from "../src/index.js";
import { makeIssuanceGate, type IssuanceGateInit } from "./_issuance-gate.js";
import { PLUGIN_CHANNEL_ROOT, pluginChannelSubject } from "../src/plugin-channel-route.js";

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rejects = async (n: string, fn: () => Promise<unknown>, code?: string) => {
  try { await fn(); c(n, false, "no throw"); } catch (e) {
    c(n, code === undefined || (e instanceof EpEnvelopeError && e.code === code), `code ${(e as EpEnvelopeError).code ?? (e as Error).message}`);
  }
};

const PORT = 12000 + Math.floor(Math.random() * 8000);
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `epsauth${randomUUID().slice(0, 6).replace(/-/g, "")}`;
const IID = "a".repeat(26);
const IID_B = "b".repeat(26);
const EPOCH = 2;
const UID = "c".repeat(26);
const caller: EpCaller = { owner: "u_abc", actor: "worker", uid: UID };

const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

const contract = compileContract({ root: { type: "object", properties: { n: { type: "number" } }, additionalProperties: false } });
const D = contract.closureDigest;
// The §13.7 cluster document: the digest-verified authority for the served surface. The store
// holds BOTH the manifest (at the closure digest) and the root document (at its artifact digest).
const DOC = {
  urn: "ai.cotal.manager", revision: 1, attributes: [], events: [],
  commands: [{ name: "status", class: "ephemeral", targeted: false, capability: "manager.call", inputDigest: D, outputDigest: D }],
};
const DOC_ROOT = contractDigest(DOC);
const DC = contractDigest({ v: 1, root: DOC_ROOT, members: [] });
const store = new Map<string, unknown>([[DC, { v: 1, root: DOC_ROOT, members: [] }], [DOC_ROOT, DOC]]);
const readClusterArtifact = (d: string) => store.get(d);
/** register-with-required-governance-policy: the registrar's governed-continuity policy is
 *  REQUIRED and closed for this revision, so every registration threads the canonical governed
 *  set + the store reader (these clusters declare no governed traits, so the endpoint governance
 *  head just stays empty). */
const regSvc = (kvArg: KV, a: Omit<Parameters<typeof registerServiceInstance>[1], "readClusterArtifact">) =>
  registerServiceInstance(kvArg, { ...a, readClusterArtifact });

/** In-process KV stub carrying the registration the PROVISIONER authorizes against — the
 *  broker's job in this smoke is enforcing the minted ROWS; the registry read itself is the
 *  provisioner's trusted seam (its broker-side grant is the D14 gate). */
function memKv(): KV {
  const store2 = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
  let seq = 0;
  return {
    get: async (k: string) => store2.get(k),
    put: async (k: string, v: Uint8Array, o?: { previousSeq?: number }) => {
      if (o?.previousSeq === 0 && store2.has(k)) throw new Error(`wrong last sequence: ${k} exists`);
      store2.set(k, { value: v, revision: ++seq, operation: "PUT" });
      return seq;
    },
    update: async (k: string, v: Uint8Array, expected: number) => {
      if (store2.get(k)?.revision !== expected) throw new Error("wrong last sequence");
      store2.set(k, { value: v, revision: ++seq, operation: "PUT" });
      return seq;
    },
  } as unknown as KV;
}

/** The shared in-memory §13.1 gate (`./_issuance-gate.ts`) in this smoke's space; a per-gate `space`
 *  override tests cross-space refusal. */
const makeGate = (init: Omit<IssuanceGateInit, "space"> & { space?: string }) => makeIssuanceGate({ ...init, space: init.space ?? space });

/** Connect with `creds`, run `op`, and classify: any async permission/authorization violation
 *  (connection status or subscription callback) ⇒ "denied"; silence ⇒ "allowed". */
async function probe(creds: string, id: string, op: (nc: NatsConnection) => void | Promise<void>, graceMs = 500): Promise<"allowed" | "denied"> {
  const nc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${id}`,
    maxReconnectAttempts: 0,
  });
  let denied = false;
  void (async () => {
    for await (const s of nc.status()) {
      // The violation rides a {type:"error", error:{name:"PermissionViolationError"}} event.
      if (/permission|authorization/i.test(JSON.stringify(s))) denied = true;
    }
  })().catch(() => {});
  try {
    await op(nc);
    await nc.flush().catch(() => { denied = true; });
    await wait(graceMs);
  } finally {
    await nc.close().catch(() => {});
  }
  return denied ? "denied" : "allowed";
}

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(SERVERS); if (!up) await wait(100); }
  if (!up) throw new Error("auth broker did not come up");

  // ---- authorize the serve artifact against the REGISTERED service ----
  const NAR = 0; // the name-authority binding revision the mock reports for "manager"
  const authority: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: NAR }) };
  const kv = memKv();
  const svcSpec = { endpoint: "manager", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
  // The provisioner-created gate (§13.1) the registration barrier writes behind: open, pre-registration.
  const regGate = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: NAR });
  const reg = await regSvc(kv, { space, spec: svcSpec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: regGate.barrier });
  c("registration ran the barrier: it froze+reopened the gate at the new registrationRevision",
    regGate.coord().state === "open" && regGate.coord().registrationRevision === reg.registrationRevision && regGate.coord().generation === 1);
  const serveGrant = await authorizeServeGrant(kv, {
    space, endpoint: "manager", instanceId: IID, epoch: EPOCH,
    holder: { owner: "u_op" }, authority, readProcessEpoch: () => EPOCH, readClusterArtifact,
  });
  c("a registered instance's serve artifact authorizes for minting (verified full surface, bound space/owner, name-authority coordinate)",
    serveGrant.commands.length === 1 && serveGrant.commands[0] === "status" && serveGrant.space === space && serveGrant.owner === "u_op"
    && serveGrant.registrationRevision === reg.registrationRevision && serveGrant.nameAuthorityRevision === NAR);
  await rejects("a FOREIGN NAME cannot authorize a mintable serve artifact (holder is not the registered owner)",
    () => authorizeServeGrant(kv, { space, endpoint: "manager", instanceId: IID, epoch: EPOCH, holder: { owner: "u_evil" }, authority, readProcessEpoch: () => EPOCH, readClusterArtifact }), "permission-denied");
  await rejects("a FOREIGN INSTANCE cannot authorize (unregistered)",
    () => authorizeServeGrant(kv, { space, endpoint: "manager", instanceId: IID_B, epoch: EPOCH, holder: { owner: "u_op" }, authority, readProcessEpoch: () => EPOCH, readClusterArtifact }), "failed-precondition");

  // ---- the durable issuance gate is the mint fence (SPEC 13.1); it binds epoch + reg rev + name authority ----
  const gate = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
  const mintServe = (over: Record<string, unknown> = {}) => mintCreds(auth, newIdentity(), "endpoint-serve", {
    principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam, ...over,
  } as Parameters<typeof mintCreds>[3]);
  const mintThrows = async (opts: Parameters<typeof mintCreds>[3], profile: Parameters<typeof mintCreds>[2] = "endpoint-serve") => {
    try { await mintCreds(auth, newIdentity(), profile, opts); return false; } catch { return true; }
  };
  c("a RAW unbranded serve value refuses at the mint",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: { endpoint: "manager", instanceId: IID, epoch: EPOCH, commands: ["status"] } as unknown as EpServeGrant, serveIssuance: gate.seam }));
  c("a STRUCTURAL COPY of the authorized artifact refuses at the mint",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: { ...serveGrant } as EpServeGrant, serveIssuance: gate.seam }));
  c("the AGENT profile refuses serve rows (a serve credential is never an agent-baseline cred)",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam }, "agent"));
  c("NON-AGENT profiles refuse an extraneous serve artifact too (early-return arms must not silently ignore it)",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam }, "supervisor")
    && await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam }, "observer"));
  c("the endpoint-serve profile without an artifact refuses",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, serveIssuance: gate.seam }));
  c("the endpoint-serve profile without the issuance gate refuses (the release fence is mandatory)",
    await mintThrows({ principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant }));
  // SERVING-PRINCIPAL BINDING (§13.1, the endpoint issuance gate): a SIBLING ACTOR under the
  // registered owner passes authorizeServeGrant's owner check but must NOT win the real gate (whose
  // principal is u_op.mgr).
  // The mint refuses before staging, so no active epcred row is written and no JWT releases.
  c("a SIBLING ACTOR under the registered owner cannot win the gate (mint binds to epgate.principal, not just the owner), and writes NO row",
    await mintThrows({ principal: { owner: "u_op", actor: "evil" }, endpointServe: serveGrant, serveIssuance: gate.seam }) && gate.active() === 0);

  // ---- mint the restricted profiles (each mint wins its own CAS on the open gate) ----
  const serveId = newIdentity();
  const serveCreds = await mintCreds(auth, serveId, "endpoint-serve", {
    principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam, pluginChannelsEnabled: true,
  });
  const pluginChannel = `${PLUGIN_CHANNEL_ROOT}.linear.inbox`;
  c("a routed serve-only login cannot publish on a plugin channel",
    await probe(serveCreds, serveId.id, (nc) => nc.publish(pluginChannelSubject(space, "u_op", "mgr", pluginChannel))) === "denied");
  c("a routed serve-only login cannot subscribe to a plugin channel",
    await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(pluginChannelSubject(space, "*", "*", pluginChannel)); }) === "denied");
  c("the mint STAGED its credential-ledger row and WON the gate CAS (one active row)",
    gate.active() === 1 && gate.revoked() === 0);
  c("the staged ledger row carries the NORMATIVE §13.1 fields (per-JWT credentialId + nkey credentialKey, holderPrincipal, lifecycleUid, ['root'] lineage, state, exp)",
    (() => { const r = [...gate.rows.values()][0]; return r.credentialId === credentialIdOf(serveCreds)
      && typeof r.credentialKey === "string" && r.credentialKey !== r.credentialId
      && r.holderPrincipal === "u_op.mgr" && r.lifecycleUid === IID
      && Array.isArray(r.sourceChain) && r.sourceChain.length === 1 && r.sourceChain[0] === "root" && r.state === "active" && typeof r.exp === "number"
      && r.registrationRevision === reg.registrationRevision && r.nameAuthorityRevision === NAR; })());
  c("a SECOND mint from the same artifact writes a DISTINCT per-JWT ledger row (renewal never overwrites)",
    (await mintServe()).includes("USER JWT") && gate.active() === 2 && new Set([...gate.rows.keys()]).size === 2);
  {
    const creds = await mintServe({ pluginChannelsEnabled: false });
    const jwt = /BEGIN NATS USER JWT-+\s+(\S+)/.exec(creds)![1];
    const { nats, sub: connectionId } = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    const rows = JSON.parse(JSON.stringify({ pub: nats.pub, sub: nats.sub }).replaceAll(space, "FIXTURE_SPACE").replaceAll(connectionId, "FIXTURE_CONN"));
    c("off-state endpoint-serve JWT matches main's complete permission rows", matchesMainPermissions("endpointServe", rows));
  }
  c("the issuance gate stage is create-only/idempotent (re-staging the SAME row keeps ONE row; a differing row for the same id conflicts)",
    (() => {
      const before = gate.rows.size; const r = [...gate.rows.values()][0];
      gate.seam.stage({ ...r }); // idempotent: identical row, no new entry
      let conflicted = false;
      try { gate.seam.stage({ ...r, holderPrincipal: "u_evil.x" }); } catch { conflicted = true; }
      return gate.rows.size === before && conflicted;
    })());

  // ---- D14: the §13.9 bind rows ride the minted credential (journal class + owned pools) ----
  const decodeJwtRows = (creds: string): { pub: string[]; sub: string[] } => {
    const jwt = /BEGIN NATS USER JWT-+\s+(\S+)/.exec(creds)![1];
    const payload = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const nats = (JSON.parse(Buffer.from(payload, "base64").toString()) as { nats: { pub: { allow: string[] }; sub: { allow: string[] } } }).nats;
    return { pub: nats.pub.allow, sub: nats.sub.allow };
  };
  {
    const ephRows = decodeJwtRows(serveCreds);
    c("an EPHEMERAL-ONLY poolless serve credential carries NO JetStream rows at all (default-deny both directions)",
      ephRows.pub.every((r) => !r.startsWith("$JS.")));
    const DOC_J = {
      urn: "ai.cotal.jobsrv", revision: 1, attributes: [], events: [],
      // The ceiling is a MUST on a JOURNAL-class command, marker or no marker: the class is what
      // makes it receive submissions, and the canonicalizer must read its bounds from the
      // digest-verified surface rather than a constant.
      commands: [{
        name: "submitjob", class: "journal", targeted: false, capability: "jobsrv.call",
        inputDigest: D, outputDigest: D, admissionCeiling: { maxBytes: 65536, maxDepth: 16, maxItems: 256 },
      }],
    };
    const DOCJ_ROOT = contractDigest(DOC_J);
    const DCJ = contractDigest({ v: 1, root: DOCJ_ROOT, members: [] });
    store.set(DCJ, { v: 1, root: DOCJ_ROOT, members: [] });
    store.set(DOCJ_ROOT, DOC_J);
    const jRegGate = makeGate({ endpoint: "jobsrv", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: NAR });
    const jReg = await regSvc(kv, { space, spec: { endpoint: "jobsrv", owner: "u_op", clusterDigests: [DCJ], protocol: { v: 1 } }, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: jRegGate.barrier });
    const jGrant = await authorizeServeGrant(kv, {
      space, endpoint: "jobsrv", instanceId: IID, epoch: EPOCH,
      holder: { owner: "u_op" }, authority, readProcessEpoch: () => EPOCH, readClusterArtifact, pools: ["pb", "pa"],
    });
    const jMintGate = makeGate({ endpoint: "jobsrv", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: jReg.registrationRevision, nameAuthorityRevision: NAR, principal: "u_op.job" });
    const jRows = decodeJwtRows(await mintCreds(auth, newIdentity(), "endpoint-serve", {
      principal: { owner: "u_op", actor: "job" }, endpointServe: jGrant, serveIssuance: jMintGate.seam,
    }));
    const has = (r: string) => jRows.pub.includes(r);
    c("a JOURNAL+POOLS serve credential carries EXACTLY the bind rows: the shared effects durable + each owned pool + one $JS.API.INFO, all name-literal, bind-only",
      has(`$JS.API.CONSUMER.INFO.EPF_${space}.eff_jobsrv`) && has(`$JS.API.CONSUMER.MSG.NEXT.EPF_${space}.eff_jobsrv`) && has(`$JS.ACK.EPF_${space}.eff_jobsrv.>`)
      && has(`$JS.API.CONSUMER.INFO.EPW_${space}.pool_jobsrv_pa`) && has(`$JS.API.CONSUMER.MSG.NEXT.EPW_${space}.pool_jobsrv_pa`) && has(`$JS.ACK.EPW_${space}.pool_jobsrv_pa.>`)
      && has(`$JS.API.CONSUMER.INFO.EPW_${space}.pool_jobsrv_pb`) && has(`$JS.API.CONSUMER.MSG.NEXT.EPW_${space}.pool_jobsrv_pb`) && has(`$JS.ACK.EPW_${space}.pool_jobsrv_pb.>`)
      && has("$JS.API.INFO")
      && jRows.pub.filter((r) => r.startsWith("$JS.")).length === 10
      && !jRows.pub.some((r) => r.includes("CONSUMER.CREATE") || r.includes("CONSUMER.DELETE") || r.includes("STREAM.")));
  }

  // ---- mint context binding (space + principal) ----
  await rejects("a FOREIGN PRINCIPAL cannot mint from the artifact (the minted principal IS the registered owner)",
    () => mintServe({ principal: { owner: "u_evil", actor: "mgr" } }), "permission-denied");
  {
    const foreign = await createSpaceAuth("foreignspace");
    await rejects("a CROSS-SPACE mint refuses (the artifact binds its space)",
      () => mintCreds(foreign, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: gate.seam }), "permission-denied");
  }

  // ---- the durable fence: the three currency dimensions + missing/retired gates (SPEC 13.1) ----
  // A gate whose epoch / reg-rev / name-authority-rev has already advanced past the artifact's is
  // `expired` at observe; the mint never reaches the CAS.
  {
    const drifted = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 2, processEpoch: EPOCH + 1, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    await rejects("EPOCH DRIFT: the gate is at a newer processEpoch than the artifact; mint refuses, releases nothing",
      () => mintServe({ serveIssuance: drifted.seam }), "expired");
    c("…and the drifted mint staged NO surviving row (it never reached the CAS)", drifted.active() === 0 && drifted.revoked() === 0);
  }
  {
    const reReg = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision + 1, nameAuthorityRevision: NAR });
    await rejects("RE-REGISTRATION DRIFT: the gate is at a newer registrationRevision; mint refuses (superseded surface)",
      () => mintServe({ serveIssuance: reReg.seam }), "expired");
  }
  {
    const nameDrift = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR + 1 });
    await rejects("NAME-AUTHORITY DRIFT: the gate is at a newer nameAuthorityRevision; mint refuses (a name transfer superseded the owner)",
      () => mintServe({ serveIssuance: nameDrift.seam }), "expired");
  }
  {
    const missing: EpIssuanceGate = { observe: () => null, stage: () => { throw new Error("unreached"); }, commit: () => { throw new Error("unreached"); }, revoke: () => {} };
    await rejects("a MISSING (null) gate refuses the mint (a serve cred never mints against a missing gate)",
      () => mintServe({ serveIssuance: missing }), "expired");
    const retired = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    retired.retire();
    await rejects("a RETIRED gate refuses the mint (minting is closed for the lifecycle)",
      () => mintServe({ serveIssuance: retired.seam }), "expired");
  }
  {
    const frozenGate = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    c("a barrier's freeze is a revision-pinned CAS (the WRONG expected revision returns null, no token)", frozenGate.barrier.freeze(999) === null);
    c("…and the barrier's freeze at the CURRENT revision returns a fencing token", typeof frozenGate.freezeNow() === "number");
    await rejects("a FROZEN gate refuses the mint (a barrier won the single-key serialization)",
      () => mintServe({ serveIssuance: frozenGate.seam }), "expired");
  }
  // Parked-mint-vs-barrier: the mint observes an OPEN gate, then a barrier CAS-freezes it (the
  // revision advances) before the mint's revision-pinned commit. The CAS loses, the staged row is
  // revoked, and NO credential is released. This is the mint-loses side of the single-key race.
  {
    const raceGate = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    let barrierWon = false;
    const racing: EpIssuanceGate = {
      observe: raceGate.seam.observe,
      stage: (row) => { raceGate.seam.stage(row); barrierWon = raceGate.freezeNow() !== null; }, // barrier freezes between stage and commit
      commit: raceGate.seam.commit,
      revoke: raceGate.seam.revoke,
    };
    let released = "";
    try { released = await mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: serveGrant, serveIssuance: racing }); } catch { /* expected */ }
    c("parked-mint-vs-barrier: the barrier's freeze wins the CAS, the mint releases NOTHING and revokes its staged row",
      barrierWon && released === "" && raceGate.active() === 0 && raceGate.revoked() === 1);
  }
  // Mint-WINS-then-barrier-enumerates-and-evicts: the mint commits its row (active), THEN a
  // barrier freezes, enumerates the family, revokes the released credential by holderPrincipal,
  // and reopens at the successor coordinate. This is the eviction half the §13.1 ledger exists for.
  {
    const g = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    await finalizeServeIssuance(g.seam, serveGrant, { credentialId: "sha256:" + "a".repeat(64), credentialKey: newIdentity().id, holderActor: "mgr", sourceChain: ["root"], exp: 111 });
    c("a mint that wins the CAS on an open, current gate commits its row (the positive fence path)",
      g.active() === 1 && g.revoked() === 0);
    const before = g.coord();
    const token = await g.freezeNow();
    if (token === null) throw new Error("barrier freeze should win");
    const family = await g.barrier.enumerate();
    for (const row of family) if (row.state === "active") await g.barrier.revoke(row);
    if (!(await g.barrier.evict([...new Set(family.filter((r) => r.state === "revoked").map((r) => r.holderPrincipal))])).every(Boolean))
      throw new Error("evict should verify gone");
    const reopened = await g.barrier.reopen(token, { generation: before.generation + 1, processEpoch: before.processEpoch, registrationRevision: before.registrationRevision + 1, nameAuthorityRevision: before.nameAuthorityRevision });
    c("mint-wins→barrier enumerates→revokes→VERIFIED-evicts the released credential by holderPrincipal",
      family.length === 1 && family[0].holderPrincipal === "u_op.mgr" && g.active() === 0 && g.revoked() === 1 && g.evicted.includes("u_op.mgr"));
    c("…and the TOKEN-pinned reopen advanced the gate to the successor registrationRevision (a superseded re-mint would now lose)",
      reopened === true && g.coord().state === "open" && g.coord().registrationRevision === before.registrationRevision + 1);
  }
  // The REAL re-registration writer participates in the SAME gate (distsys/security finding 1):
  // register → mint (active) → re-register through registerServiceInstance (which freezes,
  // evicts, reopens) → the released credential is revoked and the pre-re-registration artifact
  // can no longer mint. No hand-driven barrier: the exported writer does it.
  {
    const kv2 = memKv();
    const authority2: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec2 = { endpoint: "reg2", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg2", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    const r1 = await regSvc(kv2, { space, spec: spec2, instanceId: IID, registrant: { owner: "u_op" }, authority: authority2, barrier: g.barrier });
    const grant2 = await authorizeServeGrant(kv2, { space, endpoint: "reg2", instanceId: IID, epoch: EPOCH, holder: { owner: "u_op" }, authority: authority2, readProcessEpoch: () => EPOCH, readClusterArtifact });
    await mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: grant2, serveIssuance: g.seam });
    c("a serve credential minted against the current registration is ACTIVE on the gate", g.active() === 1 && g.revoked() === 0);
    const r2 = await regSvc(kv2, { space, spec: spec2, instanceId: IID, registrant: { owner: "u_op" }, authority: authority2, barrier: g.barrier });
    c("re-registration through the REAL writer revoked + VERIFIED-evicted the superseded credential and advanced the gate",
      g.active() === 0 && g.revoked() === 1 && g.evicted.includes("u_op.mgr") && g.coord().registrationRevision === r2.registrationRevision && r2.registrationRevision > r1.registrationRevision);
    await rejects("STALE-SURFACE probe closed: a mint from the pre-re-registration artifact now refuses (registrationRevision advanced)",
      () => mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: grant2, serveIssuance: g.seam }), "expired");
  }
  // registerServiceInstance barrier BRANCHES: a registration never proceeds on a null/frozen/
  // retired gate or a lost freeze, and an aborted registration restores the gate to OPEN at its
  // ORIGINAL coordinate (so a mid-flight mint's revision pin still loses, never a stuck-frozen gate).
  {
    const kv3 = memKv();
    const auth3: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec3 = { endpoint: "reg3", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const nullBarrier: EpIssuanceBarrier = { observe: () => null, freeze: () => { throw new Error("unreached"); }, enumerate: () => [], revoke: () => {}, evict: () => { throw new Error("unreached"); }, reopen: () => { throw new Error("unreached"); } };
    await rejects("registration against a MISSING gate refuses failed-precondition (the provisioner creates the gate)",
      () => regSvc(kv3, { space, spec: spec3, instanceId: IID, registrant: { owner: "u_op" }, authority: auth3, barrier: nullBarrier }), "failed-precondition");
    const gfrozen = makeGate({ endpoint: "reg3", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    gfrozen.freezeNow();
    await rejects("registration against a FROZEN gate refuses conflict (another barrier holds the key)",
      () => regSvc(kv3, { space, spec: spec3, instanceId: IID, registrant: { owner: "u_op" }, authority: auth3, barrier: gfrozen.barrier }), "conflict");
    const gretired = makeGate({ endpoint: "reg3", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    gretired.retire();
    await rejects("registration against a RETIRED gate refuses failed-precondition (permanently closed, a re-read cannot help)",
      () => regSvc(kv3, { space, spec: spec3, instanceId: IID, registrant: { owner: "u_op" }, authority: auth3, barrier: gretired.barrier }), "failed-precondition");
    const glost = makeGate({ endpoint: "reg3", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    const lostBarrier: EpIssuanceBarrier = { ...glost.barrier, freeze: () => null };
    await rejects("registration whose freeze LOSES the CAS refuses conflict (a concurrent barrier won the key)",
      () => regSvc(kv3, { space, spec: spec3, instanceId: IID, registrant: { owner: "u_op" }, authority: auth3, barrier: lostBarrier }), "conflict");
    // cross-space registration refusal (mirror the mint-side crossSpace probe): the `(space, endpoint,
    // instanceId)` gate-identity check is not mint-only - a gate constructed for ANOTHER space refuses a
    // registration too, so a composition mixup can't drive a space-A registration through a space-B gate.
    const gCrossSpace = makeGate({ space: "otherspace", endpoint: "reg3", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await rejects("registration against a gate for ANOTHER space refuses internal (full (space, endpoint, instance) identity, §13.1)",
      () => regSvc(kv3, { space, spec: spec3, instanceId: IID, registrant: { owner: "u_op" }, authority: auth3, barrier: gCrossSpace.barrier }), "internal");
    // abort path: a re-registration that fails ownership stability AFTER the freeze must reopen.
    const authAcme: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_acme", revision: 0 }) };
    const specAcme = { endpoint: "com.acme.reg", owner: "u_acme", clusterDigests: [DC], protocol: { v: 1 as const } };
    const gabort = makeGate({ endpoint: "com.acme.reg", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await regSvc(kv3, { space, spec: specAcme, instanceId: IID, registrant: { owner: "u_acme" }, authority: authAcme, barrier: gabort.barrier });
    const openCoord = gabort.coord();
    const authEvil: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_evil", revision: 0 }) };
    await rejects("a re-registration changing ownership is rejected AFTER the freeze (ownership stability)",
      () => regSvc(kv3, { space, spec: { ...specAcme, owner: "u_evil" }, instanceId: IID, registrant: { owner: "u_evil" }, authority: authEvil, barrier: gabort.barrier }), "permission-denied");
    const afterAbort = gabort.coord();
    c("the aborted registration restored the gate to OPEN at the ORIGINAL coordinate (freeze happened, reopen-on-abort ran, revision advanced)",
      afterAbort.state === "open" && afterAbort.registrationRevision === openCoord.registrationRevision
      && afterAbort.generation === openCoord.generation + 1 && afterAbort.revision > openCoord.revision);
  }
  // GATE IDENTITY `(endpoint, lifecycleUid)`: a gate for a DIFFERENT instance token, OR the SAME
  // instance token under a DIFFERENT endpoint (the token is unique only within (space, endpoint),
  // distsys CROSS_ENDPOINT_GATE_ALIAS), is refused — a serve credential mints only against its OWN
  // gate (§13.1). serveGrant is for manager/IID.
  {
    const wrongInstance = makeGate({ endpoint: "manager", lifecycleUid: IID_B, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    await rejects("a gate for a DIFFERENT instance token refuses the mint (gate identity binding, §13.1)",
      () => mintServe({ serveIssuance: wrongInstance.seam }), "internal");
    const crossEndpoint = makeGate({ endpoint: "delivery", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    await rejects("a gate for the SAME instance token under a DIFFERENT endpoint refuses (the token is unique only within (space, endpoint), §13.1)",
      () => mintServe({ serveIssuance: crossEndpoint.seam }), "internal");
    // Defense-in-depth (the per-space auth KV is the production boundary): a gate constructed for
    // ANOTHER space is refused too, so a composition mixup can't release space-A authority through
    // a space-B gate.
    const crossSpace = makeGate({ space: "otherspace", endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    await rejects("a gate constructed for ANOTHER space refuses the mint (full (space, endpoint, instance) identity, §13.1)",
      () => mintServe({ serveIssuance: crossSpace.seam }), "internal");
  }
  // REOPEN is TOKEN-pinned: only the completing barrier (holding its freeze token) reopens; a
  // stale/duplicate reopen with the same token loses and never clobbers the newer gate.
  {
    const g = makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: 5, nameAuthorityRevision: NAR });
    const token = await g.freezeNow();
    if (token === null) throw new Error("freeze should win");
    const first = await g.barrier.reopen(token, { generation: 2, processEpoch: EPOCH, registrationRevision: 6, nameAuthorityRevision: NAR });
    const stale = await g.barrier.reopen(token, { generation: 99, processEpoch: EPOCH, registrationRevision: 999, nameAuthorityRevision: NAR });
    c("reopen is token-pinned: the completing reopen wins, a STALE reopen with the same token loses and leaves the newer gate intact",
      first === true && stale === false && g.coord().registrationRevision === 6);
  }
  // AMBIGUOUS spec write (committed then ack lost): read-back classifies the commit and completes
  // THIS freeze (never reopens the old coordinate while the spec may have advanced).
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    const flakyKv = {
      get: async (k: string) => backing.get(k),
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        if (k.startsWith("govern.")) return seq; // the governance slot-take commits cleanly first
        throw new Error("ack lost after the write committed"); // the SPEC write is the ambiguous one
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
    } as unknown as KV;
    const auth4: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec4 = { endpoint: "reg4", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg4", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    let recovered4: { registrationRevision: number } | Error | undefined;
    try {
      recovered4 = await regSvc(flakyKv, { space, spec: spec4, instanceId: IID, registrant: { owner: "u_op" }, authority: auth4, barrier: g.barrier });
    } catch (e) {
      recovered4 = e as Error;
    }
    c("an AMBIGUOUS first spec-write (committed then ack lost) read-back completes the same freeze rather than leaving a stuck gate",
      !(recovered4 instanceof Error) && recovered4.registrationRevision > 0 && g.coord().state === "open" && g.coord().registrationRevision === recovered4.registrationRevision && g.coord().processEpoch === EPOCH,
      recovered4 instanceof Error ? recovered4.message : g.coord());
  }
  // #1243: after a completed first registration, a RE-registration spec UPDATE can commit and then
  // lose the ack. Leaving the gate frozen exits the manager; boot self-heal abort-reopens; the next
  // registration freezes a NEW coordinate. Recovery must complete THIS op from the committed spec
  // so takeover converges without `cotal reconcile-gate`. CONTROL: the same KV without the lost
  // ack still completes (the existing happy re-registration cell above).
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    let loseSpecAck = false;
    const kv1243 = {
      get: async (k: string) => backing.get(k),
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        if (loseSpecAck && k.endsWith(".spec")) throw new Error("ack lost after the write committed");
        return seq;
      },
    } as unknown as KV;
    const auth1243: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec1243 = { endpoint: "reg1243", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg1243", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    const first = await regSvc(kv1243, { space, spec: spec1243, instanceId: IID, registrant: { owner: "u_op" }, authority: auth1243, barrier: g.barrier });
    const openAfterFirst = g.coord();
    c("#1243 CONTROL: first registration without a lost ack leaves the gate open",
      openAfterFirst.state === "open" && first.registrationRevision > 0, openAfterFirst);
    loseSpecAck = true;
    const genBefore = g.coord().generation;
    let recovered: { registrationRevision: number } | Error | undefined;
    try {
      recovered = await regSvc(kv1243, { space, spec: spec1243, instanceId: IID, registrant: { owner: "u_op" }, authority: auth1243, barrier: g.barrier });
    } catch (e) {
      recovered = e as Error;
    }
    const after = g.coord();
    const specRow = [...backing.entries()].find(([k]) => k.endsWith(".spec") && k.startsWith("svc.reg1243."));
    c("#1243: a committed-then-lost-ack re-registration spec-write is still in the store",
      specRow !== undefined && specRow[1].revision > first.registrationRevision, specRow?.[1].revision);
    c("#1243: that same attempt completes the freeze (gate open, epoch advanced, spec revision adopted) rather than exiting 1 with a new frozen coordinate",
      !(recovered instanceof Error)
      && after.state === "open"
      && after.processEpoch === EPOCH + 1
      && after.registrationRevision === specRow?.[1].revision
      && after.generation === genBefore + 1,
      { recovered: recovered instanceof Error ? recovered.message : recovered, after, genBefore });
  }
  // Phase-3 no-commit: the spec UPDATE throws BEFORE storing. Read-back shows the prior revision.
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    let failSpec = false;
    const kv = {
      get: async (k: string) => backing.get(k),
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        if (failSpec && k.endsWith(".spec")) throw new Error("broker refused the spec write");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
    } as unknown as KV;
    const authority: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec = { endpoint: "regnc", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "regnc", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    const first = await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    failSpec = true;
    await rejects("#1243 no-commit: a spec UPDATE that never stored stays unavailable",
      () => regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier }), "unavailable");
    c("#1243 no-commit: the gate stays frozen at the pre-write registrationRevision",
      g.coord().state === "frozen" && g.coord().registrationRevision === first.registrationRevision, g.coord());
  }
  // Recovery-read failure after a committed write: stay frozen (never treat unread as no-commit).
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    let loseSpecAck = false;
    let failSpecGet = false;
    let baselineRev = 0;
    const kv = {
      get: async (k: string) => {
        const cur = backing.get(k);
        if (failSpecGet && k.endsWith(".spec") && cur && cur.revision > baselineRev)
          throw new Error("spec read-back unavailable");
        return cur;
      },
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        if (loseSpecAck && k.endsWith(".spec")) throw new Error("ack lost after the write committed");
        return seq;
      },
    } as unknown as KV;
    const authority: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec = { endpoint: "regrf", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "regrf", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    const first = await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    baselineRev = first.registrationRevision;
    loseSpecAck = true;
    failSpecGet = true;
    await rejects("#1243 recovery-read failure: a committed spec whose read-back throws stays unavailable",
      () => regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier }), "unavailable");
    const frozen = g.coord();
    c("#1243 recovery-read failure: the gate stays frozen (unread is not no-commit)",
      frozen.state === "frozen" && frozen.registrationRevision === first.registrationRevision, frozen);
    failSpecGet = false;
    const finished = await completeFrozenRegistrationFromSpec(kv, {
      endpoint: "regrf", instanceId: IID, barrier: g.barrier, freezeToken: frozen.revision,
      gate: {
        generation: frozen.generation, processEpoch: frozen.processEpoch,
        registrationRevision: frozen.registrationRevision, nameAuthorityRevision: frozen.nameAuthorityRevision,
      },
    });
    c("#1243 next-boot analogue: completeFrozenRegistrationFromSpec finishes the same freeze after a later readable spec",
      finished.completed && g.coord().state === "open" && g.coord().registrationRevision === finished.registrationRevision && g.coord().processEpoch === EPOCH + 1, { finished, after: g.coord() });
  }
  // Phase-3b: spec committed; governance promote commits then loses the ack. Read-back
  // completes (the slot is retained through reopen; this cell is lost-promote-ack only).
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    let losePromoteAck = false;
    let governWritesAfterArm = 0;
    const kv = {
      get: async (k: string) => backing.get(k),
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        if (losePromoteAck && k.startsWith("govern.")) {
          governWritesAfterArm++;
          // Slot-take is the first govern write of the re-registration; the promote is the second.
          if (governWritesAfterArm === 2) throw new Error("ack lost after the promote committed");
        }
        return seq;
      },
    } as unknown as KV;
    const authority: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec = { endpoint: "regp3b", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "regp3b", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    losePromoteAck = true;
    const r = await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    c("#1243 Phase-3b: a committed-then-lost-ack governance promote read-back completes the same freeze",
      r.registrationRevision > 0 && g.coord().state === "open" && g.coord().processEpoch === EPOCH + 1, g.coord());
  }
  // After retain-through-reopen, the slot-clear is the RELEASE (post Phase 4), not the promote.
  // A committed-then-lost-ack release still completes: the gate is already open, and a leftover
  // slot is behind the live generation (orphaned, not in-flight).
  {
    const backing = new Map<string, { value: Uint8Array; revision: number; operation: "PUT" }>();
    let seq = 0;
    let loseReleaseAck = false;
    let governWritesAfterArm = 0;
    const kv = {
      get: async (k: string) => backing.get(k),
      put: async (k: string, v: Uint8Array) => {
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        return seq;
      },
      update: async (k: string, v: Uint8Array, expected: number) => {
        const cur = backing.get(k);
        if (!cur || cur.revision !== expected) throw new Error("wrong last sequence");
        backing.set(k, { value: v, revision: ++seq, operation: "PUT" });
        if (loseReleaseAck && k.startsWith("govern.")) {
          governWritesAfterArm++;
          // Slot-take, then promote, then release: the third govern write of the re-registration.
          if (governWritesAfterArm === 3) throw new Error("ack lost after the release committed");
        }
        return seq;
      },
    } as unknown as KV;
    const authority: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec = { endpoint: "regrel", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "regrel", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    loseReleaseAck = true;
    const r = await regSvc(kv, { space, spec, instanceId: IID, registrant: { owner: "u_op" }, authority, barrier: g.barrier });
    c("#1243 lost-release-ack: a committed-then-lost-ack slot release still completes (gate already open)",
      r.registrationRevision > 0 && g.coord().state === "open" && g.coord().processEpoch === EPOCH + 1, g.coord());
  }
  // VERIFIED EVICTION is fail-closed: a re-registration whose cluster-wide eviction cannot be
  // verified leaves the gate frozen, no new spec published (old authority never published-over).
  {
    const kv5 = memKv();
    const auth5: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec5 = { endpoint: "reg5", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg5", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await regSvc(kv5, { space, spec: spec5, instanceId: IID, registrant: { owner: "u_op" }, authority: auth5, barrier: g.barrier });
    const grant5 = await authorizeServeGrant(kv5, { space, endpoint: "reg5", instanceId: IID, epoch: EPOCH, holder: { owner: "u_op" }, authority: auth5, readProcessEpoch: () => EPOCH, readClusterArtifact });
    await mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: grant5, serveIssuance: g.seam });
    const rrBefore = g.coord().registrationRevision;
    g.setEvictOk(false); // cluster-wide eviction cannot be verified gone
    await rejects("re-registration whose VERIFIED EVICTION fails leaves the gate frozen, no new spec (fail-closed, §13.1)",
      () => regSvc(kv5, { space, spec: spec5, instanceId: IID, registrant: { owner: "u_op" }, authority: auth5, barrier: g.barrier }), "unavailable");
    c("…and the gate stayed FROZEN at the OLD registrationRevision (old authority is never published-over)",
      g.coord().state === "frozen" && g.coord().registrationRevision === rrBefore);
  }
  // REGISTRATION name-authority drift: the name-authority decision is made UNDER the frozen gate,
  // and the authorized revision must equal the frozen gate's nameAuthorityRevision. If a transfer
  // advanced the gate past the revision the owner is authorized at, registration refuses (conflict)
  // rather than writing a spec for a name the owner may no longer hold (engineer's 42feb0d residual).
  {
    const kv7 = memKv();
    const auth7: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 3 }) }; // owner authorized at revision 3
    const spec7 = { endpoint: "reg7", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg7", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 4 }); // a completed transfer left the gate at 4
    await rejects("registration refuses when the frozen gate's nameAuthorityRevision drifted past the authority's (a transfer raced the registration writer)",
      () => regSvc(kv7, { space, spec: spec7, instanceId: IID, registrant: { owner: "u_op" }, authority: auth7, barrier: g.barrier }), "conflict");
    c("…and the racy registration wrote nothing: the gate reopened at its ORIGINAL coordinate",
      g.coord().state === "open" && g.coord().nameAuthorityRevision === 4 && g.coord().registrationRevision === 0);
  }
  // FULL-FAMILY eviction: an ALREADY-revoked row (a leftover from a prior partially-failed barrier)
  // whose connection may still be live must ALSO be verified-evicted, not skipped (§13.1). A
  // re-registration verified-evicts the distinct principals of the ENTIRE enumerated family.
  {
    const kv8 = memKv();
    const auth8: ServiceNameAuthority = { authorize: (_n, o) => ({ authorized: o === "u_op", revision: 0 }) };
    const spec8 = { endpoint: "reg8", owner: "u_op", clusterDigests: [DC], protocol: { v: 1 as const } };
    const g = makeGate({ endpoint: "reg8", lifecycleUid: IID, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: 0 });
    await regSvc(kv8, { space, spec: spec8, instanceId: IID, registrant: { owner: "u_op" }, authority: auth8, barrier: g.barrier });
    const grant8 = await authorizeServeGrant(kv8, { space, endpoint: "reg8", instanceId: IID, epoch: EPOCH, holder: { owner: "u_op" }, authority: auth8, readProcessEpoch: () => EPOCH, readClusterArtifact });
    await mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: grant8, serveIssuance: g.seam }); // active row: u_op.mgr
    const co = g.coord();
    g.seam.stage({ credentialId: "sha256:" + "b".repeat(64), credentialKey: newIdentity().id, holderPrincipal: "u_op.old", endpoint: "reg8", lifecycleUid: IID, sourceChain: ["root"], state: "revoked", generation: co.generation, processEpoch: EPOCH, registrationRevision: co.registrationRevision, nameAuthorityRevision: 0 }); // already-revoked leftover
    await regSvc(kv8, { space, spec: spec8, instanceId: IID, registrant: { owner: "u_op" }, authority: auth8, barrier: g.barrier });
    c("re-registration verified-evicts the distinct principals of the FULL family, including an ALREADY-revoked row's principal (a partial-barrier leftover)",
      g.evicted.includes("u_op.mgr") && g.evicted.includes("u_op.old"));
  }
  // SOURCE-CHAIN grammar (§13.2 id bound {1,64}): the exported finalizeServeIssuance refuses a
  // malformed §13.1 issuance lineage BEFORE observe/stage, so a bad chain never enters the ledger.
  {
    const freshGate = () => makeGate({ endpoint: "manager", lifecycleUid: IID, generation: 1, processEpoch: EPOCH, registrationRevision: reg.registrationRevision, nameAuthorityRevision: NAR });
    const finalizeWith = (g: ReturnType<typeof makeGate>, chain: string[]) =>
      finalizeServeIssuance(g.seam, serveGrant, { credentialId: "sha256:" + "c".repeat(64), credentialKey: newIdentity().id, holderActor: "mgr", sourceChain: chain });
    await rejects("sourceChain [owner, actor] refuses (principal components are not a §13.1 lineage)", () => finalizeWith(freshGate(), ["u_op", "mgr"]), "internal");
    await rejects("sourceChain ['handle.x'] refuses (a handle step needs .<issuer>.<id>)", () => finalizeWith(freshGate(), ["handle.x"]), "internal");
    await rejects("sourceChain ['handle.x.'] refuses (empty second segment)", () => finalizeWith(freshGate(), ["handle.x."]), "internal");
    await rejects("sourceChain ['session.x.y'] refuses (a session step is one segment)", () => finalizeWith(freshGate(), ["session.x.y"]), "internal");
    await rejects("sourceChain with a 65-char id refuses (the id bound is {1,64}, SPEC 13.2)", () => finalizeWith(freshGate(), ["session." + "A".repeat(65)]), "internal");
    await rejects("an EMPTY sourceChain refuses (a lineage is non-empty)", () => finalizeWith(freshGate(), []), "internal");
    const accepts = async (chain: string[]) => { const g = freshGate(); let threw = false; try { await finalizeWith(g, chain); } catch { threw = true; } return !threw && g.active() === 1; };
    c("sourceChain ['root'] is accepted (root serve mint)", await accepts(["root"]));
    c("sourceChain ['handle.<issuer>.<id>'] with UPPERCASE record-grammar ids is accepted", await accepts(["handle.Issuer_1.Id-2"]));
    c("sourceChain ['session.<sessionId>'] with a 64-char id is accepted", await accepts(["session." + "S".repeat(64)]));
    // Each member below is well formed, so only the shape of the whole chain can refuse it. The accepted
    // chain of two handles is the control: more than one member is not a fault by itself.
    c("sourceChain with two different handles is accepted (a full handle chain)", await accepts(["handle.k1.parent", "handle.k1.leaf"]));
    for (const chain of [["root", "root"], ["root", "handle.k1.leaf"], ["root", "session.s1"], ["handle.k1.leaf", "session.s1"], ["session.s1", "session.s2"], ["handle.k1.leaf", "handle.k1.leaf"]])
      await rejects(`sourceChain ${JSON.stringify(chain)} refuses (none of the three §13.1 lineages)`, () => finalizeWith(freshGate(), chain), "failed-precondition");
  }

  const callerId = newIdentity();
  const callerCreds = await mintCreds(auth, callerId, "agent", {
    principal: { owner: "u_abc", actor: "worker" },
    lifecycleUid: UID,
    endpointCapabilities: [
      { endpoint: "manager", command: "status", routes: ["one", "all"], instanceId: IID },
      { endpoint: "manager", command: "describe", routes: ["one"] },
    ],
  });

  for (const rail of ["ep", "ep.v1"]) {
    for (const route of ["all.manager.status", `inst.manager.${IID}.status`]) {
      c(`unqualified serve grant permits native queue subscription: ${rail}.${route}`,
        (await probe(serveCreds, serveId.id, (nc) => {
          nc.subscribe(`${spacePrefix(space)}.${rail}.${route}.>`, { queue: `manager.${IID}.${EPOCH}`, callback: () => {} });
        })) === "allowed");
    }
  }

  // ---- POSITIVE: the instance serves and the caller calls, both through restricted creds.
  // The serve connection is WATCHED: a granted-rows serve loop must produce zero async
  // permission violations (a silent denial here would fake the positive path).
  const serveViolations: string[] = [];
  const serveNc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(serveCreds)),
    inboxPrefix: `_INBOX_${serveId.id}`,
  });
  void (async () => {
    for await (const s of serveNc.status()) {
      if (/permission|authorization/i.test(JSON.stringify(s))) serveViolations.push(JSON.stringify(s));
    }
  })().catch(() => {});
  const statusDef: EpCommandDef = {
    command: "status",
    contract: { input: contract, output: contract },
    handler: () => ({ n: 1 }),
  };
  const handle = serveEndpoint(serveNc, space, serveGrant, [statusDef], { public: true });
  await serveNc.flush();
  let boundOk = false;
  try { await handle.bound(); boundOk = true; } catch (e) { boundOk = false; console.log("    bound() refused:", (e as Error).message); }
  c("bound() resolves when the broker accepted every serve subscription of the real serve credential", boundOk);
  // The control: the same branded grant served on a connection whose credential holds no serve row.
  // The broker refuses each subscription, and bound() must say so rather than read as served.
  const bareId = newIdentity();
  const bareNc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(await mintCreds(auth, bareId, "probe", {}))),
    inboxPrefix: `_INBOX_${bareId.id}`,
  });
  const bareHandle = serveEndpoint(bareNc, space, serveGrant, [statusDef], { public: true });
  let bareRefusal: unknown;
  try { await bareHandle.bound(); } catch (e) { bareRefusal = e; }
  c("bound() rejects with permission-denied when the broker refused a serve subscription",
    bareRefusal instanceof EpEnvelopeError && bareRefusal.code === "permission-denied", bareRefusal);
  await bareHandle.stop();
  await bareNc.close();

  const callerNc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(callerCreds)),
    inboxPrefix: `_INBOX_${callerId.id}`,
  });
  const replies: EndpointReply[] = [];
  callerNc.subscribe(epCallerReplyFilter(space, caller), {
    callback: (_e, m) => { replies.push(JSON.parse(new TextDecoder().decode(m.data)) as EndpointReply); },
  });
  await callerNc.flush();
  let nonceN = 0;
  const nonce = () => `n${String(nonceN++).padStart(23, "0")}`;
  const statusReq = () => JSON.stringify({
    v: 1, id: "req-1", op: { endpoint: "manager", command: "status", inputDigest: D, outputDigest: D },
    class: "ephemeral", replyExpected: true, deadlineMs: 2000, args: { n: 7 }, from: { id: "u_abc.worker", name: "w" },
  });
  const call = async (subject: string, body: string) => {
    callerNc.publish(subject, new TextEncoder().encode(body));
    await callerNc.flush();
    for (let i = 0; i < 40 && replies.length === 0; i++) await wait(50);
    return replies.shift();
  };
  const rOne = await call(epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command: "status", caller, nonce: nonce() }), statusReq());
  c("the restricted serve credential answers the ONE rail through the restricted caller",
    rOne?.ok === true && (rOne.data as { n: number }).n === 1, JSON.stringify(rOne));
  const rInst = await call(epRequestSubject(space, { route: { mode: "inst", instanceId: IID }, endpoint: "manager", command: "status", caller, nonce: nonce() }), statusReq());
  c("the INSTANCE rail serves through the instance-pinned grant pair",
    rInst?.ok === true, JSON.stringify(rInst));
  const rAll = await call(epRequestSubject(space, { route: { mode: "all" }, endpoint: "manager", command: "status", caller, nonce: nonce() }), statusReq());
  c("the SCATTER rail serves through the plain per-command grant",
    rAll?.ok === true, JSON.stringify(rAll));
  const rDesc = await call(epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command: "describe", caller, nonce: nonce() }),
    JSON.stringify({ v: 1, id: "req-d", op: { endpoint: "manager", command: "describe" }, class: "ephemeral", replyExpected: true, deadlineMs: 2000, from: { id: "u_abc.worker", name: "w" } }));
  c("the DERIVED describe grant serves without ever being minted explicitly",
    rDesc?.ok === true && (rDesc.data as DescribeAnswer).public === true
    && (rDesc.data as DescribeAnswer).descriptor.clusters[0].commands.includes("status"),
    JSON.stringify(rDesc));
  // Renewal overlap: two connections for A and one distinct instance B.
  const overlapConnections: NatsConnection[] = [];
  const overlapHandles: ReturnType<typeof serveEndpoint>[] = [];
  const dispatched = { a: 0, b: 0 };
  const startOverlap = async (creds: string, grant: EpServeGrant, which: "a" | "b") => {
    const nc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(new TextEncoder().encode(creds)) });
    overlapConnections.push(nc);
    void (async () => {
      for await (const s of nc.status()) {
        if (/permission|authorization/i.test(JSON.stringify(s))) serveViolations.push(JSON.stringify(s));
      }
    })().catch(() => {});
    overlapHandles.push(serveEndpoint(nc, space, grant, [{ ...statusDef, handler: () => {
      dispatched[which]++;
      return { n: 1 };
    } }], { public: true }));
    await nc.flush();
  };
  await handle.stop();
  await startOverlap(serveCreds, serveGrant, "a");
  await startOverlap(serveCreds, serveGrant, "a");
  const bRegGate = makeGate({ endpoint: "manager", lifecycleUid: IID_B, generation: 0, processEpoch: EPOCH, registrationRevision: 0, nameAuthorityRevision: NAR });
  const bReg = await regSvc(kv, { space, spec: svcSpec, instanceId: IID_B, registrant: { owner: "u_op" }, authority, barrier: bRegGate.barrier });
  const bGrant = await authorizeServeGrant(kv, { space, endpoint: "manager", instanceId: IID_B, epoch: EPOCH, holder: { owner: "u_op" }, authority, readProcessEpoch: () => EPOCH, readClusterArtifact });
  const bGate = makeGate({ endpoint: "manager", lifecycleUid: IID_B, generation: 1, processEpoch: EPOCH, registrationRevision: bReg.registrationRevision, nameAuthorityRevision: NAR });
  const bCreds = await mintCreds(auth, newIdentity(), "endpoint-serve", { principal: { owner: "u_op", actor: "mgr" }, endpointServe: bGrant, serveIssuance: bGate.seam });
  await startOverlap(bCreds, bGrant, "b");
  // The trusted issuance seam is fixture-local, like the registry above. Broker permissions
  // still come from the actual agent profile, with no manually widened rows.
  const generation = mintGeneration(Math.floor(Date.now() / 1000) + 3600);
  const issuedCreds = await mintCreds(auth, newIdentity(), "agent", {
    principal: { owner: caller.owner, actor: caller.actor }, lifecycleUid: UID,
    expiresInSeconds: 600,
    endpointCapabilities: [{ endpoint: "manager", command: "status", routes: ["one", "all"], instanceId: IID }],
    issued: { generation, acceptedToken: "2".repeat(32) },
    issuance: { mode: "renew", store: { confirm: async () => {} } as unknown as IssuedStore, accepted: memKv(), sources: [] },
  });
  const fixturePublisher = await connect({ servers: SERVERS, authenticator: credsAuthenticator(new TextEncoder().encode(issuedCreds)) });
  try {
  for (const versioned of [false, true]) {
  for (const mode of ["all", "inst", "one"] as const) {
    dispatched.a = 0;
    dispatched.b = 0;
    const requestCaller = versioned ? { ...caller, generation } : caller;
    const publisher = versioned ? fixturePublisher : callerNc;
    publisher.publish(epRequestSubject(space, { route: mode === "inst" ? { mode, instanceId: IID } : { mode }, endpoint: "manager", command: "status", caller: requestCaller, nonce: nonce() }), new TextEncoder().encode(statusReq()));
    await publisher.flush();
    await wait(300);
    c(`overlap ${versioned ? "v1" : "legacy"} ${mode}: native distribution dispatch counts ${JSON.stringify(dispatched)}`,
      mode === "all" ? dispatched.a === 1 && dispatched.b === 1
        : mode === "inst" ? dispatched.a === 1 && dispatched.b === 0
          : dispatched.a + dispatched.b === 1, JSON.stringify(dispatched));
  }
  }
  } finally {
    await fixturePublisher.close();
    for (const h of overlapHandles) await h.stop();
    for (const nc of overlapConnections) await nc.close();
  }
  await wait(200);
  c("the positive serve connection observed ZERO async permission violations",
    serveViolations.length === 0, serveViolations[0]);
  await serveNc.close();
  await callerNc.close();

  // ---- DENY: class-rail admission ----
  const p = spacePrefix(space);
  const q = epClassQueueGroup("manager");
  c("serve cred: PLAIN class-rail subscribe is denied (queue-qualified only, §13.9)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(epServeFilter(space, "one", "manager"), { callback: () => {} }); })) === "denied");
  c("serve cred: its own queue-qualified class subscribe is allowed",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.status.>`, { queue: q, callback: () => {} }); })) === "allowed");
  c("serve cred: the WRONG queue group on its own class rail is denied (the grant pins the queue)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.status.>`, { queue: "otherq", callback: () => {} }); })) === "denied");
  c("serve cred: the derived describe class rail is queue-subscribable",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.describe.>`, { queue: q, callback: () => {} }); })) === "allowed");
  c("serve cred: an UNREGISTERED command's class rail is denied (per-command rows)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.stop.>`, { queue: q, callback: () => {} }); })) === "denied");
  c("serve cred: a FOREIGN endpoint's class rail is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.one.delivery.status.>`, { queue: epClassQueueGroup("delivery"), callback: () => {} }); })) === "denied");
  c("serve cred: ANOTHER instance's inst rail is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ep.inst.manager.${IID_B}.status.>`, { callback: () => {} }); })) === "denied");
  c("serve cred: NO agent baseline rides along (chat subscribe is denied)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.chat.>`, { callback: () => {} }); })) === "denied");

  // ---- timer fire: the own epoch-pinned READ is granted, nothing else ----
  c("serve cred: its OWN epoch-pinned timer .fire read is granted (§13.9 Timer fire consume)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ept.manager.${IID}.${EPOCH}.*.fire`, { callback: () => {} }); })) === "allowed");
  c("serve cred: another EPOCH's timer .fire read is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ept.manager.${IID}.${EPOCH + 1}.*.fire`, { callback: () => {} }); })) === "denied");
  c("serve cred: another INSTANCE's timer .fire read is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.subscribe(`${p}.ept.manager.${IID_B}.${EPOCH}.*.fire`, { callback: () => {} }); })) === "denied");

  // ---- DENY: epoch-pinned egress ----
  const NONCE = "n".repeat(24);
  const replyTail = `u_abc.worker.${UID}.${NONCE}`;
  c("serve cred: reply publish at its OWN epoch is allowed",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.ep.reply.manager.${IID}.${EPOCH}.${replyTail}`, new Uint8Array(0)); })) === "allowed");
  c("serve cred: reply publish at ANOTHER epoch is denied (epoch-pinned attribution)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.ep.reply.manager.${IID}.${EPOCH + 1}.${replyTail}`, new Uint8Array(0)); })) === "denied");
  c("serve cred: event publish at its own epoch is allowed",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.epe.manager.${IID}.${EPOCH}.progress`, new Uint8Array(0)); })) === "allowed");
  c("serve cred: event publish at another epoch is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.epe.manager.${IID}.${EPOCH + 1}.progress`, new Uint8Array(0)); })) === "denied");
  c("serve cred: a timer SCHEDULE request at its own epoch is allowed",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.ept.manager.${IID}.${EPOCH}.t1.schedule`, new Uint8Array(0)); })) === "allowed");
  c("serve cred: the timer .armed phase is denied (only the timer writer arms, ADR-51 closure)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.ept.manager.${IID}.${EPOCH}.t1.armed`, new Uint8Array(0)); })) === "denied");
  c("serve cred: the timer .fire phase PUBLISH is denied (fire is a read, no credential fires)",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.ept.manager.${IID}.${EPOCH}.t1.fire`, new Uint8Array(0)); })) === "denied");
  c("serve cred: record-write ingress at its own epoch is allowed",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.epr.manager.${IID}.${EPOCH}.svc.${IID}`, new Uint8Array(0)); })) === "allowed");
  c("serve cred: record-write ingress at another epoch is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.epr.manager.${IID}.${EPOCH + 1}.svc.${IID}`, new Uint8Array(0)); })) === "denied");
  c("serve cred: another INSTANCE's record ingress is denied",
    (await probe(serveCreds, serveId.id, (nc) => { nc.publish(`${p}.epr.manager.${IID_B}.${EPOCH}.svc.${IID_B}`, new Uint8Array(0)); })) === "denied");

  // ---- DENY: the caller credential holds no serve-side authority ----
  c("caller cred: the class rail is not subscribable, queue or plain (nonces stay private)",
    (await probe(callerCreds, callerId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.status.>`, { queue: q, callback: () => {} }); })) === "denied"
    && (await probe(callerCreds, callerId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.status.>`, { callback: () => {} }); })) === "denied");
  c("caller cred: an UNMINTED command's request publish is denied (default-deny per capability)",
    (await probe(callerCreds, callerId.id, (nc) => { nc.publish(`${p}.ep.one.manager.stop.u_abc.worker.${UID}.${NONCE}`, new Uint8Array(0)); })) === "denied");
  c("caller cred: a reply-rail publish (forged responder) is denied",
    (await probe(callerCreds, callerId.id, (nc) => { nc.publish(`${p}.ep.reply.manager.${IID}.${EPOCH}.${replyTail}`, new Uint8Array(0)); })) === "denied");
  c("caller cred: forging the instance's EVENT plane is denied",
    (await probe(callerCreds, callerId.id, (nc) => { nc.publish(`${p}.epe.manager.${IID}.${EPOCH}.progress`, new Uint8Array(0)); })) === "denied");
  c("caller cred: forging the instance's timer SCHEDULE request is denied",
    (await probe(callerCreds, callerId.id, (nc) => { nc.publish(`${p}.ept.manager.${IID}.${EPOCH}.t1.schedule`, new Uint8Array(0)); })) === "denied");
  c("caller cred: forging the instance's record-write ingress is denied",
    (await probe(callerCreds, callerId.id, (nc) => { nc.publish(`${p}.epr.manager.${IID}.${EPOCH}.svc.${IID}`, new Uint8Array(0)); })) === "denied");

  // ---- the admin god-view is the MESSAGING plane only (SPEC 13.9/13.11) ----
  const adminId = newIdentity();
  const adminCreds = await mintCreds(auth, adminId, "admin", {});
  c("admin cred: the space-wide `>` subscribe is denied (no plane-crossing god sub)",
    (await probe(adminCreds, adminId.id, (nc) => { nc.subscribe(`${p}.>`, { callback: () => {} }); })) === "denied");
  c("admin cred: an ep.one request rail subscribe is denied (reply nonces stay protected)",
    (await probe(adminCreds, adminId.id, (nc) => { nc.subscribe(`${p}.ep.one.manager.status.>`, { callback: () => {} }); })) === "denied");
  c("admin cred: the chat plane stays subscribable (the enumerated messaging god-view)",
    (await probe(adminCreds, adminId.id, (nc) => { nc.subscribe(`${p}.chat.>`, { callback: () => {} }); })) === "allowed");
  c("admin cred: the unicast (inst) plane stays subscribable",
    (await probe(adminCreds, adminId.id, (nc) => { nc.subscribe(`${p}.inst.>`, { callback: () => {} }); })) === "allowed");
  c("admin cred: the anycast (svc) plane stays subscribable",
    (await probe(adminCreds, adminId.id, (nc) => { nc.subscribe(`${p}.svc.>`, { callback: () => {} }); })) === "allowed");
} finally {
  srv.kill("SIGKILL");
  await new Promise<void>((resolve) => { srv.once("exit", () => resolve()); setTimeout(resolve, 3000); });
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}

console.log(`\nENDPOINT SERVE AUTH SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${ok} passed, ${fail} failed)`);
process.exit(fail > 0 ? 1 : 0);
