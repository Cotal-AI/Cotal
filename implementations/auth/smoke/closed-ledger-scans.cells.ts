import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { createAccount } from "@nats-io/nkeys";
import {
  EpEnvelopeError, contractDigest, createEndpointStreams, mintLifecycleUid, parseLedgerRow, serviceEndpointActor, uidReservationKey,
} from "@cotal-ai/core";
import { finalizeAgentMint, markLedgerRowRevoked, stageAgentMint, credRowKey, enumerateAgentFamily } from "../src/credential-ledger.js";
import { activateLifecycle, openLifecycleRegistry, registryScanner, registryStores, type LifecycleRegistry } from "../src/lifecycle-registry.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { bindAgentLinkIncarnation, reserveAgentLinkJournal } from "../src/agent-link-authority.js";
import type { LinkAuthorization, LinkCustody, LinkPlan, LinkTarget } from "../src/agent-link-rows.js";
import { enumerateAgentLinkJournals, enumerateRootRows } from "../src/closed-ledger-scans.js";

type Check = (name: string, value: boolean) => void;
type Rejects = (name: string, fn: () => Promise<unknown>, code?: string) => Promise<void>;
const enc = new TextEncoder();
const dec = new TextDecoder();
const OWNER = `u_${"d".repeat(26)}`;
const AGENT_A = `ag_${"a".repeat(26)}`;
const AGENT_B = `ag_${"b".repeat(26)}`;
const AGENT_C = `ag_${"c".repeat(26)}`;
const AGENT_D = `ag_${"d".repeat(26)}`;
const OP_A1 = "a".repeat(32);
const OP_A2 = "b".repeat(32);

async function openSpace(nc: NatsConnection, space: string): Promise<LifecycleRegistry> {
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), space);
  return openLifecycleRegistry(nc, space, makeLedgerScannerOverConnection(nc, space));
}

async function refusal(fn: () => Promise<unknown>): Promise<{ code: string | undefined; message: string } | undefined> {
  try { await fn(); } catch (e) { return { code: e instanceof EpEnvelopeError ? e.code : undefined, message: (e as Error).message }; }
  return undefined;
}

/** One activated lifecycle with a finalized root row; `revoke` overwrites it revoked. */
async function plainRoot(reg: LifecycleRegistry, actor: string, revoke: boolean): Promise<{ lifecycleUid: string; key: string }> {
  const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner: OWNER, actor, managerInstance: "scan-manager" });
  const staged = await stageAgentMint(reg, { lifecycleUid, credentialId: mintLifecycleUid(), holderPrincipal: `${OWNER}.${actor}`, sourceChain: ["root"], exp: Date.now() + 60_000 });
  await finalizeAgentMint(reg, staged);
  if (revoke) await markLedgerRowRevoked(registryStores(reg).authKv, staged.rowKey);
  return { lifecycleUid, key: staged.rowKey };
}

interface Custody { lifecycleUid: string; key: string; digest: string; holder: string }

/** A service UID reservation and its native root row, written as the custody writer writes them. */
async function seedCustody(reg: LifecycleRegistry, options: { reservation: boolean; mirrorDigest?: string }): Promise<Custody> {
  const { authKv, recordsKv, space } = registryStores(reg);
  const lifecycleUid = mintLifecycleUid(), instanceId = mintLifecycleUid(), endpoint = "org.example.scan";
  const accountPublicKey = createAccount().getPublicKey();
  const actor = serviceEndpointActor({ accountPublicKey, space, owner: OWNER, endpoint, instanceId });
  const reservation = {
    v: 1, kind: "native-service-uid", native: { accountPublicKey, space, lifecycleUid },
    assignment: { owner: OWNER, actor, endpoint, instanceId, duty: "serve" },
    creation: { operationId: mintLifecycleUid(), requestDigest: contractDigest({ scan: lifecycleUid }) },
  };
  const digest = contractDigest(reservation), holder = `${OWNER}.${actor}`, credentialId = mintLifecycleUid();
  if (options.reservation) await recordsKv.put(uidReservationKey(lifecycleUid), enc.encode(JSON.stringify(reservation)));
  const key = credRowKey(lifecycleUid, credentialId);
  const row = { credentialId, holderPrincipal: holder, lifecycleUid, sourceChain: ["root"], state: "active", exp: Date.now() + 60_000,
    serviceCustody: { v: 1, uidDigest: options.mirrorDigest ?? digest } };
  await authKv.put(key, enc.encode(JSON.stringify(row)));
  return { lifecycleUid, key, digest, holder };
}

async function checkRootRows(reg: LifecycleRegistry, check: Check, rejects: Rejects): Promise<void> {
  const live = await plainRoot(reg, "scan1", false);
  const gone = await plainRoot(reg, "scan2", true);
  const all = await enumerateRootRows(reg);
  const byKey = new Map(all.roots.map(r => [r.key, r]));
  check("G17-a every root row is returned once, whichever lifecycle holds it", all.roots.length === 2 && byKey.has(live.key) && byKey.has(gone.key));
  check("G17-a a row overwritten revoked reads its current last", byKey.get(gone.key)?.row.state === "revoked" && byKey.get(live.key)?.row.state === "active");
  const family = await enumerateAgentFamily(reg, gone.lifecycleUid);
  check("G17-a control: the one-lifecycle family read returns the same row for that lifecycle",
    family.length === 1 && family[0]!.key === gone.key && family[0]!.revision === byKey.get(gone.key)!.revision);

  const { authKv } = registryStores(reg);
  const strays = [`epcred.ep.${live.lifecycleUid}.${mintLifecycleUid()}`, `conn.${live.lifecycleUid}.${mintLifecycleUid()}.srv.1`,
    "stage.stray", `bysrc.k.i.${live.lifecycleUid}.${mintLifecycleUid()}`, "credential-ledger-stray"];
  for (const key of strays) await authKv.put(key, enc.encode("{}"));
  const raw = (await registryScanner(reg).scanCredentialRoots()).map(e => e.key);
  check("G17-d no row outside the cred. prefix is returned", !raw.some(key => strays.includes(key)) && raw.every(key => key.startsWith("cred.")));
  check("G17-d control: the cred. rows are returned", raw.includes(live.key) && raw.includes(gone.key) && raw.length === 2);

  const custody = await seedCustody(reg, { reservation: true });
  const split = await enumerateRootRows(reg);
  const found = split.custody.find(r => r.key === custody.key);
  check("G17-c a service-native root is in the custody list", split.custody.length === 1 && found?.row.state === "active"
    && found.row.holderPrincipal === custody.holder && found.row.lifecycleUid === custody.lifecycleUid && found.row.serviceCustody.uidDigest === custody.digest);
  check("G17-c the custody row is not in the roots list", !split.roots.some(r => r.key === custody.key));
  check("G17-c control: a plain root of the same family is in roots", split.roots.some(r => r.key === live.key) && split.roots.length === 2);
  const bytes = (await authKv.get(custody.key))!.value;
  await rejects("G17-c control: the ledger row parser still refuses the custody row", async () => parseLedgerRow(bytes, custody.key), "internal");
}

async function checkRootRefusals(nc: NatsConnection, check: Check): Promise<void> {
  const noReservation = await openSpace(nc, "scan-no-uid");
  await seedCustody(noReservation, { reservation: false });
  const missing = await refusal(() => enumerateRootRows(noReservation));
  check("G17-c a custody row with no UID reservation refuses failed-precondition", missing?.code === "failed-precondition" && missing.message.includes("no UID reservation"));

  const wrongMirror = await openSpace(nc, "scan-bad-mirror");
  await seedCustody(wrongMirror, { reservation: true, mirrorDigest: contractDigest("another reservation") });
  const mirror = await refusal(() => enumerateRootRows(wrongMirror));
  check("G17-c a custody row whose mirror names another reservation refuses failed-precondition", mirror?.code === "failed-precondition");

  const garbled = await openSpace(nc, "scan-bad-plain");
  await registryStores(garbled).authKv.put(credRowKey(mintLifecycleUid(), mintLifecycleUid()), enc.encode('{"junk":1}'));
  const plain = await refusal(() => enumerateRootRows(garbled));
  check("G17-c a row neither parser takes refuses failed-precondition", plain?.code === "failed-precondition" && plain.message.includes("neither an agent-family root nor a service-native root"));
  const control = await openSpace(nc, "scan-clean");
  await plainRoot(control, "scan1", false);
  check("G17-c control: a space with only valid rows enumerates", (await enumerateRootRows(control)).roots.length === 1);
}

async function checkMarkers(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-markers");
  const { authKv } = registryStores(reg);
  await plainRoot(reg, "scan1", false);
  check("G17-b control: before a marker the root rows enumerate", (await enumerateRootRows(reg)).roots.length === 1);
  const key = credRowKey(mintLifecycleUid(), mintLifecycleUid());
  await authKv.put(key, enc.encode("{}"));
  await authKv.delete(key);
  const del = await refusal(() => enumerateRootRows(reg));
  check("G17-b a DEL marker under cred. refuses failed-precondition", del?.code === "failed-precondition" && del.message.includes("DEL marker"));
  await authKv.purge(key);
  const purge = await refusal(() => enumerateRootRows(reg));
  check("G17-b a PURGE marker under cred. refuses failed-precondition", purge?.code === "failed-precondition" && purge.message.includes("PURGE marker"));
}

function planFor(reg: LifecycleRegistry, agentUid: string, operationId: string, lifecycleUid: string, actor: string, linkSeq: number): LinkPlan {
  const target: LinkTarget = { space: reg.space, agentUid, operationId, owner: OWNER, actor, lifecycleUid };
  const authorization: LinkAuthorization = {
    kind: "owner", principalRef: "fixture-installation", requestDigest: contractDigest(target), proofDigest: contractDigest(`proof-${agentUid}-${operationId}`),
  };
  const custody: LinkCustody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance: "fixture-manager", originalDelegation: { kind: "independent" } };
  return { ...target, authorization, custody, expectedIdentityRevision: linkSeq === 1 ? 0 : 1, linkSeq };
}

async function journal(reg: LifecycleRegistry, agentUid: string, operationId: string, actor: string, linkSeq: number, bind: boolean): Promise<string> {
  const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner: OWNER, actor, managerInstance: "fixture-manager" });
  const plan = planFor(reg, agentUid, operationId, lifecycleUid, actor, linkSeq);
  await reserveAgentLinkJournal(reg, plan);
  if (bind) await bindAgentLinkIncarnation(reg, plan, plan.authorization.proofDigest, plan.custody);
  return lifecycleUid;
}

async function checkJournals(nc: NatsConnection, check: Check, rejects: Rejects): Promise<void> {
  const reg = await openSpace(nc, "scan-journals");
  const { authKv } = registryStores(reg);
  const lifecycleA1 = await journal(reg, AGENT_A, OP_A1, "linka1", 1, true);
  const lifecycleA2 = await journal(reg, AGENT_A, OP_A2, "linka2", 2, false);
  await journal(reg, AGENT_B, "c".repeat(32), "linkb1", 1, false);
  await authKv.put(`agentlinkwinner.${AGENT_A}`, enc.encode("{}"));
  const found = await enumerateAgentLinkJournals(reg, AGENT_A);
  const stages = found.map(j => j.journal.stage).sort();
  check("G17-e both journals of one ID are returned under the two actor aliases they name",
    found.length === 2 && stages[0] === "bound" && stages[1] === "reserved"
    && new Set(found.map(j => j.journal.actor)).size === 2 && new Set(found.map(j => j.journal.lifecycleUid)).size === 2
    && found.some(j => j.journal.lifecycleUid === lifecycleA1 && j.journal.linkSeq === 1) && found.some(j => j.journal.lifecycleUid === lifecycleA2 && j.journal.linkSeq === 2));
  const raw = (await registryScanner(reg).scanAgentLinkJournals(AGENT_A)).map(e => e.key);
  check("G17-e the binding, reservation and winner rows and another ID's journal are not returned",
    raw.length === 2 && raw.every(key => key.startsWith(`agentlinkjournal.${AGENT_A}.`)));
  const other = await enumerateAgentLinkJournals(reg, AGENT_B);
  check("G17-e control: the other ID returns its own one journal", other.length === 1 && other[0]!.journal.agentUid === AGENT_B);

  for (const bad of ["", "ag_short", `ag_${"A".repeat(26)}`, `ag_${"a".repeat(25)}.`, `ag_${"a".repeat(25)}>`, `${AGENT_A}.x`]) {
    const refused = await refusal(() => registryScanner(reg).scanAgentLinkJournals(bad));
    check(`G17-f the id ${JSON.stringify(bad)} is refused before any filter is built`, refused?.code === "failed-precondition" && refused.message.includes("canonical permanent agent ID"));
  }
  check("G17-f control: a well-formed ID with no journals returns none", (await enumerateAgentLinkJournals(reg, AGENT_C)).length === 0);

  const body = JSON.parse(dec.decode((await authKv.get(`agentlinkjournal.${AGENT_A}.${OP_A1}`))!.value)) as Record<string, unknown>;
  await authKv.put(`agentlinkjournal.${AGENT_C}.${"e".repeat(32)}`, enc.encode(JSON.stringify({ ...body, operationId: "e".repeat(32) })));
  await rejects("G17-g a journal body naming another agent ID than its key refuses", () => enumerateAgentLinkJournals(reg, AGENT_C), "failed-precondition");
  await authKv.put(`agentlinkjournal.${AGENT_D}.${"f".repeat(32)}`, enc.encode(JSON.stringify({ ...body, agentUid: AGENT_D })));
  await rejects("G17-g a journal body naming another operation than its key refuses", () => enumerateAgentLinkJournals(reg, AGENT_D), "failed-precondition");
  check("G17-g control: the intact journals of the other ID still parse", (await enumerateAgentLinkJournals(reg, AGENT_A)).length === 2);
}

async function checkSealed(nc: NatsConnection, reg: LifecycleRegistry, check: Check): Promise<void> {
  const scanner = registryScanner(reg);
  const assign = (member: "scanCredentialRoots" | "scanAgentLinkJournals"): unknown => {
    try { Object.assign(scanner, { [member]: async () => [] }); } catch (e) { return e; }
    return undefined;
  };
  const denied = assign("scanCredentialRoots"), deniedJournals = assign("scanAgentLinkJournals");
  check("G17-h assigning either new member of the frozen scanner throws a TypeError", denied instanceof TypeError && deniedJournals instanceof TypeError && Object.isFrozen(scanner));
  const sibling = makeLedgerScannerOverConnection(nc, reg.space);
  const keys = (rows: { key: string; seq: number }[]) => JSON.stringify(rows.map(r => `${r.key}@${r.seq}`));
  const alone = keys(await scanner.scanCredentialRoots());
  const [first, second, stage] = await Promise.all([scanner.scanCredentialRoots(), sibling.scanCredentialRoots(), sibling.scanStageFamily()]);
  check("G17-h two same-space scanners running concurrently with a stage scan return the set a lone scan returns",
    keys(first) === alone && keys(second) === alone && Array.isArray(stage));
  check("G17-h control: the existing stage scan on the same scanner still answers", Array.isArray(await scanner.scanStageFamily()));
}

export async function checkClosedLedgerScans(
  nc: NatsConnection,
  check: Check,
  rejects: Rejects,
): Promise<void> {
  const reg = await openSpace(nc, "scan-roots");
  await checkRootRows(reg, check, rejects);
  await checkSealed(nc, reg, check);
  await checkRootRefusals(nc, check);
  await checkMarkers(nc, check);
  await checkJournals(nc, check, rejects);
}
