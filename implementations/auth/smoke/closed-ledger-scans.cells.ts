import { headers, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { createAccount } from "@nats-io/nkeys";
import {
  EpEnvelopeError, contractDigest, createEndpointStreams, epAuthBucket, mintLifecycleUid, parseLedgerRow, serviceEndpointActor, uidReservationKey,
} from "@cotal-ai/core";
import { finalizeAgentMint, markLedgerRowRevoked, stageAgentMint, credRowKey, enumerateAgentFamily } from "../src/credential-ledger.js";
import { activateLifecycle, openLifecycleRegistry, registryScanner, registryStores, type LifecycleRegistry } from "../src/lifecycle-registry.js";
import { makeLedgerScannerOverConnection, type RawScanEntry } from "../src/ledger-scanner.js";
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

interface SeedOptions { reservation: boolean; mirrorDigest?: string; marked?: boolean; credentialId?: string }

/** A service UID reservation and its native root row, written as the custody writer writes them. */
async function seedCustody(reg: LifecycleRegistry, options: SeedOptions): Promise<Custody> {
  const { authKv, recordsKv, space } = registryStores(reg);
  const lifecycleUid = mintLifecycleUid(), instanceId = mintLifecycleUid(), endpoint = "org.example.scan";
  const accountPublicKey = createAccount().getPublicKey();
  const actor = serviceEndpointActor({ accountPublicKey, space, owner: OWNER, endpoint, instanceId });
  const reservation = {
    v: 1, kind: "native-service-uid", native: { accountPublicKey, space, lifecycleUid },
    assignment: { owner: OWNER, actor, endpoint, instanceId, duty: "serve" },
    creation: { operationId: mintLifecycleUid(), requestDigest: contractDigest({ scan: lifecycleUid }) },
  };
  const digest = contractDigest(reservation), holder = `${OWNER}.${actor}`, credentialId = options.credentialId ?? mintLifecycleUid();
  if (options.reservation) await recordsKv.put(uidReservationKey(lifecycleUid), enc.encode(JSON.stringify(reservation)));
  const key = `cred.${lifecycleUid}.${credentialId}`;
  const row = { credentialId, holderPrincipal: holder, lifecycleUid, sourceChain: ["root"], state: "active", exp: Date.now() + 60_000 };
  const body = options.marked === false ? row : { ...row, serviceCustody: { v: 1, uidDigest: options.mirrorDigest ?? digest } };
  await authKv.put(key, enc.encode(JSON.stringify(body)));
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
  const { mapping: { lifecycleUid: junkUid } } = await activateLifecycle(garbled, { owner: OWNER, actor: "scan1", managerInstance: "scan-manager" });
  await registryStores(garbled).authKv.put(credRowKey(junkUid, mintLifecycleUid()), enc.encode('{"junk":1}'));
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

const FRESH_AGENTS = ["e", "f", "g", "h", "i", "j", "k"].map(ch => `ag_${ch.repeat(26)}`);

async function checkUnmarkedAndMarked(nc: NatsConnection, check: Check): Promise<void> {
  const unmarked = await openSpace(nc, "scan-unmarked");
  await plainRoot(unmarked, "scan1", false);
  check("G17-j control: an ordinary lifecycle with an unmarked root enumerates", (await enumerateRootRows(unmarked)).roots.length === 1);
  await seedCustody(unmarked, { reservation: true, marked: false });
  const noMarker = await refusal(() => enumerateRootRows(unmarked));
  check("G17-j a row under a service reservation without the serviceCustody marker refuses failed-precondition",
    noMarker?.code === "failed-precondition" && noMarker.message.includes("no serviceCustody marker"));

  const ordinary = await openSpace(nc, "scan-marked-ordinary");
  const plain = await plainRoot(ordinary, "scan1", false);
  check("G17-j control: the same ordinary lifecycle enumerates before its row is marked", (await enumerateRootRows(ordinary)).roots.length === 1);
  const { authKv } = registryStores(ordinary);
  const row: Record<string, unknown> = JSON.parse(dec.decode((await authKv.get(plain.key))!.value));
  await authKv.put(plain.key, enc.encode(JSON.stringify({ ...row, serviceCustody: { v: 1, uidDigest: contractDigest("elsewhere") } })));
  const marked = await refusal(() => enumerateRootRows(ordinary));
  check("G17-j a serviceCustody marker on a row of an ordinary reservation refuses failed-precondition",
    marked?.code === "failed-precondition" && marked.message.includes("has no service reservation"));
}

async function checkDescendants(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-descend");
  const root = await plainRoot(reg, "scan1", false);
  const holderPrincipal = `${OWNER}.scan1`, exp = Date.now() + 60_000;
  const derived: string[] = [];
  for (const sourceChain of [["session.sidone"], ["session.sidtwo"]]) {
    derived.push((await stageAgentMint(reg, { lifecycleUid: root.lifecycleUid, credentialId: mintLifecycleUid(), holderPrincipal, sourceChain, exp })).rowKey);
  }
  const handleId = mintLifecycleUid(), handleKey = credRowKey(root.lifecycleUid, handleId);
  const handleRow = { credentialId: handleId, holderPrincipal, lifecycleUid: root.lifecycleUid, sourceChain: ["handle.k1.h1"], state: "active", exp };
  await registryStores(reg).authKv.put(handleKey, enc.encode(JSON.stringify(handleRow)));
  derived.push(handleKey);
  const all = await enumerateRootRows(reg);
  check("G17-k roots holds only the row whose lineage is exactly the root", all.roots.length === 1 && all.roots[0]!.key === root.key
    && all.roots[0]!.row.sourceChain.length === 1 && all.roots[0]!.row.sourceChain[0] === "root");
  check("G17-k the session and handle rows are returned in descendants and not in roots",
    all.descendants.length === 3 && derived.every(key => all.descendants.some(d => d.key === key)) && !all.roots.some(r => derived.includes(r.key)));
  const family = await enumerateAgentFamily(reg, root.lifecycleUid);
  check("G17-k control: the one-lifecycle family read returns exactly the roots and descendants together",
    family.length === 4 && [...all.roots, ...all.descendants].every(r => family.some(f => f.key === r.key && f.revision === r.revision)));
}

async function checkCustodyKeys(nc: NatsConnection, check: Check): Promise<void> {
  const ok = await openSpace(nc, "scan-ckey-ok");
  await seedCustody(ok, { reservation: true });
  check("G17-l control: a service root whose credential id is a lifecycle token enumerates", (await enumerateRootRows(ok)).custody.length === 1);
  let index = 0;
  for (const credentialId of ["x", "foo.bar", "a".repeat(300)]) {
    const reg = await openSpace(nc, `scan-ckey-${index++}`);
    await seedCustody(reg, { reservation: true, credentialId });
    const refused = await refusal(() => enumerateRootRows(reg));
    check(`G17-l a service root keyed by ${JSON.stringify(credentialId.slice(0, 8))} (${credentialId.length} chars) refuses failed-precondition`,
      refused?.code === "failed-precondition" && refused.message.includes("the service root"));
  }
}

function delegatedBody(reg: LifecycleRegistry, agentUid: string, operationId: string): Record<string, unknown> {
  const plan = planFor(reg, agentUid, operationId, mintLifecycleUid(), "linkd1", 1);
  const parents = [{ owner: OWNER, actor: "parent1", lifecycleUid: mintLifecycleUid() }];
  return { v: 1, ...plan, stage: "reserved", custody: { ...plan.custody, originalDelegation: { kind: "delegated", parents, scope: ["ZZZ"], allowSubscribe: ["a"], allowPublish: ["b"] } } };
}

async function checkJournalBytes(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-jbytes");
  const { authKv } = registryStores(reg);
  const text = JSON.stringify(delegatedBody(reg, AGENT_A, OP_A1)), bytes = enc.encode(text);
  await authKv.put(`agentlinkjournal.${AGENT_A}.${OP_A1}`, bytes);
  const found = await enumerateAgentLinkJournals(reg, AGENT_A);
  check("G17-m control: a delegated journal with valid bytes enumerates", found.length === 1 && found[0]!.journal.custody.originalDelegation.kind === "delegated");
  const other = JSON.stringify(delegatedBody(reg, AGENT_B, OP_A2)), broken = enc.encode(other);
  broken[other.indexOf("ZZZ")] = 0xff;
  check("G17-m the broken fixture is invalid UTF-8 that a replacing decoder reads as U+FFFD", dec.decode(broken).includes("\ufffd"));
  await authKv.put(`agentlinkjournal.${AGENT_B}.${OP_A2}`, broken);
  const refused = await refusal(() => enumerateAgentLinkJournals(reg, AGENT_B));
  check("G17-m a journal with an invalid UTF-8 byte refuses failed-precondition", refused?.code === "failed-precondition");
}

function journalParts(reg: LifecycleRegistry, agentUid: string): { plan: LinkPlan; valid: Record<string, unknown> } {
  const plan = planFor(reg, agentUid, OP_A1, mintLifecycleUid(), "linkr1", 1);
  return { plan, valid: { v: 1, ...plan, stage: "reserved" } };
}

const journalBody = (reg: LifecycleRegistry, agentUid: string): Record<string, unknown> => journalParts(reg, agentUid).valid;

type JournalDefect = (valid: Record<string, unknown>, plan: LinkPlan) => unknown;

async function checkJournalRows(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-jrows");
  const { authKv } = registryStores(reg);
  const control = FRESH_AGENTS[6]!;
  await authKv.put(`agentlinkjournal.${control}.${OP_A1}`, enc.encode(JSON.stringify(journalBody(reg, control))));
  check("G17-n control: a well-formed journal of a fresh agent enumerates", (await enumerateAgentLinkJournals(reg, control)).length === 1);
  const cases: Array<[string, JournalDefect, string]> = [
    ["a body that is not JSON", () => "{bad", "does not decode as JSON"],
    ["an owner that is not derived", valid => ({ ...valid, owner: "local" }), "invalid derived owner token"],
    ["an actor that is not a valid token", valid => ({ ...valid, actor: "bad-actor" }), "invalid owner/actor token"],
    ["a malformed lifecycleUid", valid => ({ ...valid, lifecycleUid: "shortlife" }), 'lifecycleUid "shortlife" is not a valid lifecycle token'],
    ["a malformed custody incarnation", (valid, plan) => ({ ...valid, custody: { ...plan.custody, incarnation: "shortinc" } }),
      'lifecycleUid "shortinc" is not a valid lifecycle token'],
  ];
  for (const [index, [name, defect, expected]] of cases.entries()) {
    const agentUid = FRESH_AGENTS[index]!, key = `agentlinkjournal.${agentUid}.${OP_A1}`;
    const { plan, valid } = journalParts(reg, agentUid);
    await authKv.put(key, enc.encode(JSON.stringify(valid)));
    check(`G17-n control: the well-formed journal enumerates before ${name}`, (await enumerateAgentLinkJournals(reg, agentUid)).length === 1);
    const made = defect(valid, plan);
    await authKv.put(key, enc.encode(typeof made === "string" ? made : JSON.stringify(made)));
    const refused = await refusal(() => enumerateAgentLinkJournals(reg, agentUid));
    check(`G17-n a journal with ${name} refuses failed-precondition naming that defect`, refused?.code === "failed-precondition" && refused.message.includes(expected));
  }
}

const ordinaryReservation = (mintedBy: string): string => JSON.stringify({ owner: OWNER, actor: "scan1", mintedBy });

function rootBody(lifecycleUid: string, credentialId: string, sourceChain: string[]): string {
  return JSON.stringify({ credentialId, holderPrincipal: `${OWNER}.scan1`, lifecycleUid, sourceChain, state: "active", exp: Date.now() + 60_000 });
}

interface Seeded { lifecycleUid: string; credentialId: string; text: string }

/** An ordinary reservation and a valid root row under it, both written raw so that either can then be damaged. */
async function seedOrdinary(reg: LifecycleRegistry): Promise<Seeded> {
  const { authKv, recordsKv } = registryStores(reg);
  const lifecycleUid = mintLifecycleUid(), credentialId = mintLifecycleUid();
  const text = rootBody(lifecycleUid, credentialId, ["root"]);
  await recordsKv.put(uidReservationKey(lifecycleUid), enc.encode(ordinaryReservation("scan-manager")));
  await authKv.put(credRowKey(lifecycleUid, credentialId), enc.encode(text));
  return { lifecycleUid, credentialId, text };
}

async function checkRowFailures(nc: NatsConnection, check: Check): Promise<void> {
  const ok = await openSpace(nc, "scan-rowfail-ok");
  await plainRoot(ok, "scan1", false);
  await seedCustody(ok, { reservation: true });
  const both = await enumerateRootRows(ok);
  check("G17-n control: a space with a valid root and a valid service root enumerates", both.roots.length === 1 && both.custody.length === 1);
  const badKey = await openSpace(nc, "scan-rowfail-key");
  const seeded = await seedOrdinary(badKey);
  check("G17-n control: the valid row under its own cred. key enumerates", (await enumerateRootRows(badKey)).roots.length === 1);
  const short = `cred.short.${seeded.credentialId}`;
  await registryStores(badKey).authKv.put(short, enc.encode(seeded.text));
  const shortKey = await refusal(() => enumerateRootRows(badKey));
  check("G17-n a cred. key whose lifecycle segment is not a lifecycle token refuses failed-precondition naming the key",
    shortKey?.code === "failed-precondition" && shortKey.message.includes(`the root key ${short}`) && shortKey.message.includes("not a valid lifecycle token"));
  const reservations: Array<[string, string, string, string[]]> = [
    ["scan-rowfail-json", "not json", "a reservation that is not JSON", ["cannot be read", "does not decode as JSON"]],
    ["scan-rowfail-lone", ordinaryReservation("\ud800"), "a reservation holding a lone surrogate", ["lone surrogate"]],
  ];
  for (const [space, damaged, name, expected] of reservations) {
    const reg = await openSpace(nc, space);
    const row = await seedOrdinary(reg);
    check(`G17-n control: the valid row enumerates before ${name}`, (await enumerateRootRows(reg)).roots.length === 1);
    const uidKey = uidReservationKey(row.lifecycleUid);
    await registryStores(reg).recordsKv.put(uidKey, enc.encode(damaged));
    const refused = await refusal(() => enumerateRootRows(reg));
    check(`G17-n ${name} refuses failed-precondition naming the reservation`,
      refused?.code === "failed-precondition" && refused.message.includes(uidKey) && expected.every(part => refused.message.includes(part)));
  }
}

async function checkLineages(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-lineage");
  const root = await plainRoot(reg, "scan1", false);
  const { authKv } = registryStores(reg);
  const credentialId = mintLifecycleUid(), key = credRowKey(root.lifecycleUid, credentialId);
  const handles = ["handle.k1.h1", "handle.k1.h2"];
  const put = (chain: string[]): Promise<unknown> => authKv.put(key, enc.encode(rootBody(root.lifecycleUid, credentialId, chain)));
  await put(handles);
  const good = await enumerateRootRows(reg);
  check("G17-p control: the exact root and a full handle chain file as a root and a descendant",
    good.roots.length === 1 && good.roots[0]!.key === root.key && good.descendants.length === 1 && good.descendants[0]!.key === key);
  const refused: Array<[string, string[]]> = [
    ["the root twice", ["root", "root"]],
    ["the root and a handle", ["root", "handle.k1.h1"]],
    ["a duplicate handle", ["handle.k1.h1", "handle.k1.h1"]],
    ["a handle and a session", ["handle.k1.h1", "session.sidone"]],
    ["the root and a session", ["root", "session.sidtwo"]],
    ["two sessions", ["session.sidone", "session.sidtwo"]],
  ];
  for (const [name, chain] of refused) {
    await put(chain);
    const bad = await refusal(() => enumerateRootRows(reg));
    check(`G17-p a lineage of ${name} refuses failed-precondition naming the lineage`,
      bad?.code === "failed-precondition" && bad.message.includes("carries the sourceChain") && bad.message.includes(JSON.stringify(chain)));
    await put(handles);
    const back = await enumerateRootRows(reg);
    check(`G17-p control: the same row with its handle chain restored enumerates after ${name}`, back.roots.length === 1 && back.descendants.length === 1);
  }
}

async function forge(nc: NatsConnection, reg: LifecycleRegistry, key: string, data: string, fields: Record<string, string>): Promise<void> {
  const hdr = headers();
  for (const [name, value] of Object.entries(fields)) hdr.set(name, value);
  await jetstream(nc).publish(`$KV.${epAuthBucket(reg.space)}.${key}`, enc.encode(data), { headers: hdr });
}

const MARKER_CASES: Array<[string, Record<string, string>, string]> = [
  ["KV-Operation DEL", { "KV-Operation": "DEL" }, "carries a DEL marker"],
  ["an unknown KV-Operation", { "KV-Operation": "BOGUS" }, "carries a BOGUS marker"],
  ["Nats-Marker-Reason MaxAge with data", { "Nats-Marker-Reason": "MaxAge" }, 'carries the marker reason "MaxAge"'],
  ["an unknown Nats-Marker-Reason with data", { "Nats-Marker-Reason": "Bogus" }, 'carries the marker reason "Bogus"'],
];

async function rawRootEntry(reg: LifecycleRegistry, key: string): Promise<RawScanEntry | undefined> {
  return (await registryScanner(reg).scanCredentialRoots()).find(e => e.key === key);
}

async function checkExpiryMarker(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-mk-expiry");
  const root = await plainRoot(reg, "scan1", false);
  const credentialId = mintLifecycleUid(), key = credRowKey(root.lifecycleUid, credentialId);
  const text = rootBody(root.lifecycleUid, credentialId, ["root"]);
  await registryStores(reg).authKv.put(key, enc.encode(text));
  check("G17-o control: the row that is about to expire is a live root before its marker", (await enumerateRootRows(reg)).roots.length === 2);
  const maxAge = { "Nats-Marker-Reason": "MaxAge" };
  await forge(nc, reg, key, text, maxAge);
  const withBody = await refusal(() => enumerateRootRows(reg));
  check("G17-o control: the same key and header with a body refuses with the marker message",
    withBody?.code === "failed-precondition" && withBody.message.includes('carries the marker reason "MaxAge"'));
  await forge(nc, reg, key, "", maxAge);
  const raw = await rawRootEntry(reg, key);
  check("G17-o an empty MaxAge marker under cred. reaches the scan as an empty expiry marker", raw?.op === undefined && raw?.markerReason === "MaxAge" && raw.data.length === 0);
  const rows = await enumerateRootRows(reg);
  check("G17-o that expiry marker is skipped and the live root still enumerates",
    rows.roots.length === 1 && rows.roots[0]!.key === root.key && rows.descendants.length === 0 && rows.custody.length === 0);
}

async function checkRootMarkers(nc: NatsConnection, check: Check): Promise<void> {
  for (const [index, [name, fields, message]] of MARKER_CASES.entries()) {
    const reg = await openSpace(nc, `scan-mk-${index}`);
    const root = await plainRoot(reg, "scan1", false);
    const credentialId = mintLifecycleUid(), key = credRowKey(root.lifecycleUid, credentialId);
    const text = rootBody(root.lifecycleUid, credentialId, ["root"]);
    await registryStores(reg).authKv.put(key, enc.encode(text));
    check(`G17-o control: the valid row without the ${name} header enumerates`, (await enumerateRootRows(reg)).roots.length === 2);
    await forge(nc, reg, key, text, fields);
    const raw = await rawRootEntry(reg, key);
    const refused = await refusal(() => enumerateRootRows(reg));
    check(`G17-o a cred. message carrying ${name} reaches the scan on a valid row and refuses failed-precondition with the marker message`,
      raw !== undefined && raw.data.length > 0 && (raw.op ?? raw.markerReason) === Object.values(fields)[0]
      && refused?.code === "failed-precondition" && refused.message.includes(message));
  }
  await checkExpiryMarker(nc, check);
}

async function checkJournalMarkers(nc: NatsConnection, check: Check): Promise<void> {
  const reg = await openSpace(nc, "scan-mk-journal");
  const { authKv } = registryStores(reg);
  const control = FRESH_AGENTS[6]!;
  await authKv.put(`agentlinkjournal.${control}.${OP_A1}`, enc.encode(JSON.stringify(journalBody(reg, control))));
  const cases: Array<[string, boolean]> = [["an empty MaxAge marker", true], ["a MaxAge reason with data", false]];
  for (const [index, [name, empty]] of cases.entries()) {
    const agentUid = FRESH_AGENTS[index]!, key = `agentlinkjournal.${agentUid}.${OP_A1}`;
    const text = JSON.stringify(journalBody(reg, agentUid));
    await authKv.put(key, enc.encode(text));
    check(`G17-o control: the valid journal enumerates before ${name}`, (await enumerateAgentLinkJournals(reg, agentUid)).length === 1);
    await forge(nc, reg, key, empty ? "" : text, { "Nats-Marker-Reason": "MaxAge" });
    const raw = (await registryScanner(reg).scanAgentLinkJournals(agentUid)).find(e => e.key === key);
    const refused = await refusal(() => enumerateAgentLinkJournals(reg, agentUid));
    check(`G17-o ${name} under agentlinkjournal. refuses failed-precondition with the marker message`,
      raw?.markerReason === "MaxAge" && (raw.data.length === 0) === empty
      && refused?.code === "failed-precondition" && refused.message.includes('carries the marker reason "MaxAge"'));
  }
  check("G17-o control: another agent's well-formed journal still enumerates", (await enumerateAgentLinkJournals(reg, control)).length === 1);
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
  await checkUnmarkedAndMarked(nc, check);
  await checkDescendants(nc, check);
  await checkLineages(nc, check);
  await checkCustodyKeys(nc, check);
  await checkJournalBytes(nc, check);
  await checkJournalRows(nc, check);
  await checkRowFailures(nc, check);
  await checkRootMarkers(nc, check);
  await checkJournalMarkers(nc, check);
}
