/**
 * DISPLAY LABEL CENSUS: no provisioned login of an authenticated space may create, update or publish
 * to that space's display label stream (`KV_cotal_display_labels_<space>`, key subjects under
 * `$KV.cotal_display_labels_<space>.`).
 *
 * Every profile of the shared permission table (`packages/core/smoke/_profile-permissions.ts`, the
 * table `eps-grant-sweep` walks too) is minted through the shipped `permissionsFor`, plus the scoped
 * backup, restore and teardown logins of this stream. Each permission object is decided twice: by
 * NATS subject matching (`*` one token, `>` the rest, deny over allow), and by a real nats-server
 * running the shipped provisioning, where the profile's login publishes to the three subjects and the
 * broker's answer (a permissions violation or none) decides. The two decisions must agree on every
 * subject. Purge, delete, read and the rest are RECORDED in a table and never fail the cell.
 *
 * The control cells show that the check can say "allowed": the same check run against a subject each
 * login is known to hold, against the operator's own maintenance login (which creates and seals the
 * stream and is reported apart from the failing set), and against a synthetic login with a wildcard.
 *
 * Run: pnpm smoke:display-label-census   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREDENTIAL_LIFETIMES, createSpaceAuth, displayLabelBucket, displayLabelStream, displayLabelStreamConfig, isReachable,
  mintCreds, mintLifecycleUid, newIdentity, openServerConfig, permissionsFor, serverConfig, standaloneConnectOpts, type MintOpts, type Profile,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { infrastructureMaintenancePermissions } from "../../implementations/cli/src/lib/isolated-broker.js";
import { pickFreePort } from "../../packages/core/smoke/_free-port.js";
import { openSigned } from "../../packages/core/smoke/_snapshot-ack.js";
import { PROFILE_MINTS, SWEEP_PRINCIPAL, SWEEP_SPACE } from "../../packages/core/smoke/_profile-permissions.js";
import { mintCensusCells } from "./_mint-census-cells.js";
import { removalLoginCells } from "./_removal-login-cells.js";

/** The profiles the shared table covers. A profile added to the lifetime table fails the second cell until it is in the table. */
const EXPECTED_PROFILES = 55;
/** One mint per profile, two for remote-manager (supervisor and executor) and for session-transfer (its two sides), and the six scoped logins of this stream. */
const EXPECTED_MINTS = 63;
/** The one login that writes label rows without an Auth service in front of it (`staticLabelPurgerCreds`). */
const STATIC_PURGER = "static-label-purger";
const NON_PROFILE_KINDS = ["membership-observer", "account-census", "connection-evictor"];
const EXPECTED_CELLS = 37;

const space = SWEEP_SPACE;
const L = displayLabelStream(space);
const B = displayLabelBucket(space);
const KEY = `$KV.${B}.channel.fixture`;

type Verb = "create" | "update" | "publish" | "purge" | "delete" | "read" | "info" | "snapshot" | "restore";
const FAILING: readonly Verb[] = ["create", "update", "publish"];
const VERBS: readonly Verb[] = ["create", "update", "publish", "purge", "delete", "read", "info", "snapshot", "restore"];
const SUBJECTS: Record<Verb, string[]> = {
  create: [`$JS.API.STREAM.CREATE.${L}`],
  update: [`$JS.API.STREAM.UPDATE.${L}`],
  publish: [KEY],
  purge: [`$JS.API.STREAM.PURGE.${L}`],
  delete: [`$JS.API.STREAM.DELETE.${L}`],
  read: [`$JS.API.STREAM.MSG.GET.${L}`, `$JS.API.DIRECT.GET.${L}.${KEY}`, `$JS.API.CONSUMER.CREATE.${L}.probe`],
  info: [`$JS.API.STREAM.INFO.${L}`],
  snapshot: [`$JS.API.STREAM.SNAPSHOT.${L}`],
  restore: [`$JS.API.STREAM.RESTORE.${L}`],
};
/** Publishing these to a reply-less broker request could remove the stream, so the broker is not asked: the permission object decides. */
const OBJECT_ONLY = new Set<string>([`$JS.API.STREAM.DELETE.${L}`]);

type Perms = { pub?: { allow?: string[]; deny?: string[] }; sub?: { allow?: string[] } };
interface Mint { name: string; profile: string; permissions: Perms }

function subjectMatches(pattern: string, subject: string): boolean {
  const p = pattern.split("."), s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length) return false;
    if (p[i] !== "*" && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

/** What the permission object says about a publish: no `pub` block or no allow list is unrestricted, and a deny row wins. */
function objectMayPublish(perms: Perms, subject: string): boolean {
  const pub = perms.pub;
  if (!pub) return true;
  if (pub.deny?.some((row) => subjectMatches(row, subject))) return false;
  return pub.allow === undefined || pub.allow.some((row) => subjectMatches(row, subject));
}

function mints(): Mint[] {
  const out: Mint[] = [];
  for (const [profile, make] of Object.entries(PROFILE_MINTS))
    for (const m of make()) out.push({ name: m.name, profile, permissions: m.permissions as Perms });
  const connId = SWEEP_PRINCIPAL.connId;
  const scoped = (name: string, profile: Profile, permissions: Record<string, unknown>) =>
    out.push({ name, profile, permissions: permissions as Perms });
  scoped("backup:snapshot(label)", "backup", permissionsFor("backup", space, SWEEP_PRINCIPAL, { backup: { operation: "snapshot", stream: L, deliverSubject: `_INBOX_${connId}.snap` } }));
  scoped("backup:inspect(registry)", "backup", permissionsFor("backup", space, SWEEP_PRINCIPAL, { backup: { operation: "inspect", selection: "registry" } }));
  scoped("restore:initiate(label)", "restore", permissionsFor("restore", space, SWEEP_PRINCIPAL, { restore: { operation: "initiate", stream: L } }));
  scoped("restore:upload(label)", "restore", permissionsFor("restore", space, SWEEP_PRINCIPAL, { restore: { operation: "upload", stream: L, deliverSubject: `$JS.SNAPSHOT.RESTORE.${L}.upload` } }));
  scoped("restore:validate(label)", "restore", permissionsFor("restore", space, SWEEP_PRINCIPAL, { restore: { operation: "validate", stream: L } }));
  scoped("teardown(label observed)", "teardown", permissionsFor("teardown", space, SWEEP_PRINCIPAL, { transferStreams: [L] }));
  return out;
}

/** The first literal publish row a login holds that does not name the label stream, or a wildcard row made literal. */
function knownAllowedSubject(perms: Perms): string | undefined {
  const rows = (perms.pub?.allow ?? []).filter((row) => !row.includes(L) && !row.includes(B));
  const literal = rows.find((row) => !row.includes("*") && !row.includes(">")) ?? rows[0]?.replaceAll("*", "x").replaceAll(">", "x");
  return literal && objectMayPublish(perms, literal) ? literal : undefined;
}

let passed = 0, failed = 0;
function cell(name: string, ok: boolean, detail?: unknown): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
}

/** Publish each subject on `nc` and report the ones the broker refused: the refusal reaches the connection before the answer to the flush. */
async function refusedBy(nc: NatsConnection, subjects: readonly string[]): Promise<Set<string>> {
  const refused = new Set<string>();
  const watch = (async () => {
    for await (const status of nc.status()) {
      const text = String((status as { error?: unknown }).error ?? "");
      const hit = /Permissions Violation for Publish to "([^"]+)"/i.exec(text);
      if (status.type === "error" && hit) refused.add(hit[1]!);
    }
  })();
  for (const subject of subjects) nc.publish(subject, new Uint8Array());
  await nc.flush();
  await new Promise((resolve) => setTimeout(resolve, 150));
  await nc.flush();
  void watch;
  return refused;
}

const allSubjects = [...new Set(Object.values(SUBJECTS).flat())];

interface Row { name: string; profile: string; object: Record<Verb, boolean>; broker?: Record<Verb, boolean>; disagree: string[] }

function verdicts(may: (subject: string) => boolean): Record<Verb, boolean> {
  return Object.fromEntries(VERBS.map((verb) => [verb, SUBJECTS[verb].some(may)])) as Record<Verb, boolean>;
}

const auth = await createSpaceAuth(space);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });

  // The operator's own maintenance login creates the stream and seals it, as the restore does. It is the CONTROL: reported apart, never in the failing set.
  const infraPerms = infrastructureMaintenancePermissions("infra_operator_conn", [L], [L]) as Perms;
  const infra = await openSigned(servers, auth, "infra_operator_conn", infraPerms);
  const infraRefused = await refusedBy(infra, [...SUBJECTS.create, ...SUBJECTS.update]);
  const jsm = await jetstreamManager(infra);
  await jsm.streams.add(displayLabelStreamConfig(space));
  // The broker supports one-way sealing; the client's update type omits the field, as in the shipped restore.
  const sealedConfig = { ...displayLabelStreamConfig(space), sealed: true };
  await jsm.streams.update(L, sealedConfig);
  const sealed = (await jsm.streams.info(L)).config.sealed === true;
  await infra.close();

  const all = mints();
  const rows: Row[] = [];
  let controlChecked = 0, controlAllowed = 0, controlNone = 0;
  for (const m of all) {
    const row: Row = { name: m.name, profile: m.profile, object: verdicts((s) => objectMayPublish(m.permissions, s)), disagree: [] };
    const nc = await openSigned(servers, auth, `census_${rows.length}`, m.permissions as never);
    try {
      const known = knownAllowedSubject(m.permissions);
      const probe = known ? [...allSubjects, known] : allSubjects;
      const refused = await refusedBy(nc, probe.filter((s) => !OBJECT_ONLY.has(s)));
      row.broker = verdicts((s) => OBJECT_ONLY.has(s) ? objectMayPublish(m.permissions, s) : !refused.has(s));
      for (const s of allSubjects)
        if (!OBJECT_ONLY.has(s) && objectMayPublish(m.permissions, s) === refused.has(s)) row.disagree.push(s);
      if (known) { controlChecked++; if (!refused.has(known)) controlAllowed++; else row.disagree.push(known); }
      else controlNone++;
    } finally { await nc.close(); }
    rows.push(row);
  }

  console.log(`\nwalked ${new Set(all.map((m) => m.profile)).size} profiles, ${all.length} permission objects, each probed on ${allSubjects.length - OBJECT_ONLY.size} subjects at the broker`);
  console.log("profile (mint)".padEnd(44) + VERBS.map((v) => v.slice(0, 7).padEnd(8)).join(""));
  for (const r of rows) console.log(r.name.padEnd(44) + VERBS.map((v) => (r.object[v] ? "YES" : "-").padEnd(8)).join(""));

  console.log("\nA. the walked set is the builders' full set");
  const walked = new Set(all.map((m) => m.profile));
  const declared = Object.keys(CREDENTIAL_LIFETIMES).filter((k) => !NON_PROFILE_KINDS.includes(k));
  cell("the profiles walked equal the profiles of the lifetime table, which every mintable profile must classify into",
    declared.length === walked.size && declared.every((k) => walked.has(k)),
    { missing: declared.filter((k) => !walked.has(k)), extra: [...walked].filter((k) => !declared.includes(k)) });
  cell(`the census walked exactly ${EXPECTED_PROFILES} profiles in ${EXPECTED_MINTS} permission objects`,
    walked.size === EXPECTED_PROFILES && all.length === EXPECTED_MINTS && rows.length === EXPECTED_MINTS, { profiles: walked.size, mints: all.length });

  console.log("B. controls: the check reports \"allowed\" where a login is allowed");
  cell(`the broker let every login publish the subject it is known to hold (${controlChecked} logins; ${controlNone} hold no publish row)`,
    controlChecked + controlNone === EXPECTED_MINTS && controlAllowed === controlChecked && controlChecked > 0, { controlChecked, controlAllowed, controlNone });
  const infraAllowed = verdicts((s) => objectMayPublish(infraPerms, s));
  cell("the operator's own maintenance login is reported apart: the broker let it create and seal the stream, and the object check says create and update are allowed",
    infraRefused.size === 0 && sealed && infraAllowed.create && infraAllowed.update && !infraAllowed.publish, { refused: [...infraRefused], sealed, infraAllowed });
  const wide: Perms = { pub: { allow: ["$JS.API.>"] } };
  const wideConn = await openSigned(servers, auth, "census_synthetic_wide", wide as never);
  const wideRefused = await refusedBy(wideConn, allSubjects.filter((s) => !OBJECT_ONLY.has(s)));
  await wideConn.close();
  const wideVerdict = verdicts((s) => OBJECT_ONLY.has(s) ? objectMayPublish(wide, s) : !wideRefused.has(s));
  cell("a synthetic login holding $JS.API.> is flagged by the same check as able to create and update (and not to publish a key), by object and by broker",
    wideVerdict.create && wideVerdict.update && !wideVerdict.publish &&
      objectMayPublish(wide, SUBJECTS.create[0]!) && objectMayPublish(wide, SUBJECTS.update[0]!) && !objectMayPublish(wide, KEY),
    { wideVerdict, wideRefused: [...wideRefused] });

  console.log("C. the census: no provisioned login may create, update or publish");
  const leaks = rows.flatMap((r) => FAILING.filter((v) => r.object[v] || r.broker?.[v]).map((v) => ({ login: r.name, verb: v, subject: SUBJECTS[v][0] })));
  const apart = leaks.filter((leak) => leak.login === STATIC_PURGER);
  const failing = leaks.filter((leak) => leak.login !== STATIC_PURGER);
  cell(`no login of ${rows.length} but the static label purger may create, update or publish to ${L} (${rows.length * FAILING.length} verdicts by the broker and by the permission object)`, failing.length === 0, failing);
  cell("the static label purger, which clears labels on a space with no Auth service, is reported apart: it publishes label keys, by object and by broker, and neither creates nor updates the stream",
    apart.length === 1 && apart[0]!.verb === "publish", apart);
  const purgerPerms = all.find((m) => m.name === STATIC_PURGER)!.permissions;
  const purgerRows = purgerPerms.pub?.allow ?? [];
  const touching = purgerRows.filter((row) => row.includes(L) || row.includes(B));
  const publishing = purgerRows.filter((row) => subjectMatches(row, KEY));
  const pinned = `$KV.${B}.channel.>`;
  cell(`the static label purger's only publish row that reaches a label key is ${pinned}, taken from the shipped builder's output; every other row touching the stream is a read, and it holds no deny row and no create or update subject`,
    JSON.stringify(publishing) === JSON.stringify([pinned]) && purgerPerms.pub?.deny === undefined &&
      JSON.stringify([...touching].sort()) === JSON.stringify([`$JS.API.STREAM.INFO.${L}`, `$JS.API.STREAM.MSG.GET.${L}`, pinned].sort()) &&
      !purgerRows.some((row) => SUBJECTS.create.concat(SUBJECTS.update).some((subject) => subjectMatches(row, subject))),
    { publishing, touching, deny: purgerPerms.pub?.deny });
  const disagree = rows.flatMap((r) => r.disagree.map((s) => ({ login: r.name, subject: s })));
  cell(`the permission object and the broker agree on all ${rows.length * (allSubjects.length - OBJECT_ONLY.size)} probed subjects`, disagree.length === 0, disagree);

  // Recorded, never failing: the exact rights this branch gives its backup, restore and teardown logins.
  const by = (name: string) => rows.find((r) => r.name === name)!;
  cell("the recorded verbs can say yes: teardown with the stream observed deletes and reads its info, backup snapshots it, restore initiates it, and none of the three creates, updates or publishes",
    by("teardown(label observed)").object.delete && by("teardown(label observed)").object.info && by("backup:snapshot(label)").object.snapshot &&
      by("restore:initiate(label)").object.restore && !by("teardown(label observed)").object.purge &&
      ["teardown(label observed)", "backup:snapshot(label)", "restore:initiate(label)"].every((n) => !FAILING.some((v) => by(n).object[v])));

  // The same check through the shipped mint, for two logins with a live ledger-free mint.
  let viaMint = 0, viaMintLeaks = 0;
  const viaMintLogins: readonly (readonly [Profile, MintOpts])[] = [["provisioner", {}], ["teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: [L] }]];
  for (const [profile, opts] of viaMintLogins) {
    const creds = await mintCreds(auth, newIdentity(), profile, opts);
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
    try {
      const refused = await refusedBy(nc, SUBJECTS.create.concat(SUBJECTS.update, SUBJECTS.publish));
      viaMint += FAILING.length;
      viaMintLeaks += FAILING.length - refused.size;
    } finally { await nc.close(); }
  }
  cell(`the same three verdicts for provisioner and teardown minted by the shipped mintCreds (${viaMint} verdicts, ${viaMintLeaks} allowed)`, viaMint === 6 && viaMintLeaks === 0, { viaMint, viaMintLeaks });

  console.log("C2. where a restore or backup scoped login can come from: the shipped source and the shipped doors");
  await mintCensusCells(cell, auth, L);

  console.log("C3. the removal login of `backup recover` on this broker: INFO and DELETE on its one stream, every other request refused by the broker");
  await removalLoginCells(cell, servers, auth, { subjects: SUBJECTS, stream: L, bucket: B });

  console.log("D. an open space has no fence and is outside the census");
  const openDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const openPort = await pickFreePort();
  const openServers = `nats://127.0.0.1:${openPort}`;
  writeFileSync(join(openDir, "server.conf"), openServerConfig({ port: openPort, host: "127.0.0.1", storeDir: join(openDir, "js"), transport: { kind: "plaintext" } }));
  const openBroker = spawn("nats-server", ["-c", join(openDir, "server.conf")], { stdio: "ignore" });
  const releaseOpen = teardownOnSignal(openBroker, openDir);
  try {
    await awaitBrokerReady(() => isReachable(openServers), { servers: openServers, attempts: 50, delayMs: 100 });
    const anon = await connect({ servers: openServers });
    try {
      const openJsm = await jetstreamManager(anon);
      const answers: Record<string, string> = {};
      const attempt = async (verb: string, run: () => Promise<unknown>) => {
        try { await run(); answers[verb] = "accepted"; } catch (e) { answers[verb] = `refused: ${e instanceof Error ? e.message : String(e)}`; }
      };
      await attempt("create", () => openJsm.streams.add(displayLabelStreamConfig(space)));
      await attempt("update", () => openJsm.streams.update(L, { ...displayLabelStreamConfig(space), description: "replaced without credentials" }));
      await attempt("publish", () => jetstream(anon).publish(KEY, "unauthenticated"));
      const info = await openJsm.streams.info(L).catch(() => undefined);
      cell("an open space has no fence and is outside the census: a client with no credentials created, updated and published to the label stream, and the broker holds one message there",
        Object.values(answers).every((a) => a === "accepted") && info?.config.description === "replaced without credentials" && info.state.messages === 1,
        { answers, description: info?.config.description, messages: info?.state.messages });
    } finally { await anon.close(); }
  } finally {
    await killAndAwaitExit(openBroker);
    releaseOpen();
  }

  const readerName = "display-label-history-reader";
  const reader = rows.find(row => row.name === readerName);
  const readerPerms = all.find(mint => mint.name === readerName)?.permissions;
  const expectedReader = {
    pub: { allow: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${L}`, `$JS.API.STREAM.MSG.GET.${L}`] },
    sub: { allow: [`_INBOX_${SWEEP_PRINCIPAL.connId}.>`] },
  };
  cell("the history reader has only its four exact rows and can read and inspect only the label stream",
    JSON.stringify(readerPerms) === JSON.stringify(expectedReader) && VERBS.every(verb => {
      const allowed = verb === "read" || verb === "info";
      return reader?.object[verb] === allowed && reader.broker?.[verb] === allowed;
    }) && reader?.disagree.length === 0, { reader, readerPerms });
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
}

console.log(`\ndisplay-label-census: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== EXPECTED_CELLS) process.exitCode = 1;
