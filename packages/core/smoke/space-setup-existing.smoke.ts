/**
 * Setting up a space that already exists is cheap, and it ends in the state it started in.
 *
 * `setupSpaceStreams` runs once per space before a service listens, so what one call costs on a space
 * whose assets all exist is paid once per space at every start. Each cell here counts the JetStream API
 * requests of the SECOND call on a throwaway broker. The count is the account's own `api.total` from
 * `$JS.API.INFO`, read before and after on a separate connection. The server adds one to it for every
 * API response it sends, errors included, and the read does not count itself, so the requests of the
 * call are `after - before - 1`. In open mode a subscription on `$JS.API.>` sees the same requests, which
 * gives the per-subject split and cross-checks the counter.
 *
 * The bound is the expected count plus two. It is an upper bound on purpose: a repeat that sends fewer
 * requests is fine, a repeat that sends more is a regression the cell names with its split. The open
 * mode subscription also names each request, so the same cells prove that a repeat asks about each of
 * the space's streams exactly once, adds none of them, and that a third call asks again as the second did.
 *
 * Fewer requests must not mean fewer checks, so the same file proves that a space which is wrong or
 * partly missing is reconciled or refused exactly as before, that a stream whose read the broker
 * refuses is refused and never taken for an absent one, that a stream changed during a call is read
 * again afterwards, and that every config ends where a first setup puts it. The state digest each
 * cell prints is the same on any commit that ends in the same state, so two runs can be compared.
 *
 * Run: pnpm smoke:space-setup-existing   (needs nats-server on PATH; part of smoke:ci)
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JetStreamApiCodes, JetStreamApiError, jetstreamManager, RetentionPolicy, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { encodeUser, fmtCreds, fromPublic, fromSeed } from "@nats-io/jwt";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  anycastBucket,
  artifactAttachBucket,
  channelBucket,
  chatStream,
  createSpaceAuth,
  endpointPlaneStreamNames,
  endpointDataStreamConfigs,
  epjStreamName,
  eptReqStreamName,
  eptStreamName,
  epwStreamName,
  isReachable,
  membershipBucket,
  mintCreds,
  nativeNkeySigner,
  newIdentity,
  openServerConfig,
  permissionsFor,
  presenceBucket,
  recordsBucket,
  serverConfig,
  setupSpaceStreams,
  spaceDeletionStreams,
  spaceMessageStreamConfigs,
  spaceRegistryStreamConfigs,
  standaloneConnectOpts,
  taskStream,
  type SpaceAuth,
} from "../src/index.js";
import { addUnlessSettled } from "../src/settled-adds.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";

/** Requests a second setup of an existing space may send: the 34 the repeat needs, plus two. The 34 are
 *  one account check and one read of each of the 33 streams. Twelve streams are only added today (the
 *  task stream, the three registries and the eight endpoint data streams) and are read instead, so a
 *  create is skipped only when the read shows the config as it should be. The other 21 are read once
 *  each: five message streams, three TTL buckets (one read answers the config and the canary), the
 *  membership and anycast buckets, the seven endpoint stores, the artifact store and the three
 *  artifact index buckets. With no space-wide list there is no cheaper proof: each stream is a request. */
const REPEAT_BOUND = 36;
/** Streams a space owns with no plugin channels: six message streams, eight buckets, fifteen endpoint
 *  plane streams, the artifact store and three index buckets. */
const SPACE_STREAMS = 33;
/** Spelled out rather than imported, so a test cannot read the value out of the code it grades. */
const LEGACY_MEMBERSHIP_MAX_BYTES = 64 * 1024 * 1024;
const MEMBERSHIP_VALUE_CEILING = 256 * 1024;
/** A message cap no stream of a space carries, planted to make a stream differ from its definition. */
const DRIFT_MAX_MSGS = 123_456;
const NS_PER_HOUR = 3_600_000_000_000;
const PRESENCE_MAX_AGE_NS = 6_000 * 1_000_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { check, finish, passed, failed } = createSuite();

interface Rig { servers: string; creds?: string; auth?: SpaceAuth }
interface Snap { config: Record<string, unknown>; lastSeq: number }
type Snapshot = Map<string, Snap>;

async function onBroker(what: "open" | { authSpace: string }, body: (rig: Rig) => Promise<void>): Promise<void> {
  const port = await pickFreePort();
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const servers = `nats://127.0.0.1:${port}`;
  const auth = what === "open" ? undefined : await createSpaceAuth(what.authSpace);
  const conf = join(dir, "server.conf");
  const storeDir = join(dir, "js");
  writeFileSync(conf, auth
    ? serverConfig(auth, [auth], { port, host: "127.0.0.1", storeDir, transport: { kind: "plaintext" } })
    : openServerConfig({ port, host: "127.0.0.1", storeDir, transport: { kind: "plaintext" } }));
  const broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
    if (!up) throw new Error(`broker never came up on ${port}`);
    const creds = auth ? await mintCreds(auth, newIdentity(), "provisioner") : undefined;
    await body({ servers, creds, auth });
  } finally {
    broker.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    release();
  }
}

const dial = (rig: Rig): Promise<NatsConnection> =>
  connect({ servers: rig.servers, ...standaloneConnectOpts({ creds: rig.creds, tls: false }) });

async function withJsm<T>(rig: Rig, fn: (jsm: JetStreamManager) => Promise<T>): Promise<T> {
  const nc = await dial(rig);
  try { return await fn(await jetstreamManager(nc)); } finally { await nc.close(); }
}

/** The account's request and error counters. `checkAPI: false` keeps the reader from adding a request
 *  of its own before the one it reads. */
async function apiOf(rig: Rig): Promise<{ total: number; errors: number }> {
  const nc = await dial(rig);
  try {
    const { api } = await (await jetstreamManager(nc, { checkAPI: false })).getAccountInfo();
    return { total: api.total, errors: api.errors };
  } finally { await nc.close(); }
}

const verbOf = (subject: string): string => {
  const t = subject.split(".");
  return t[2] === "INFO" ? "INFO" : `${t[2]}.${t[3]}`;
};

interface Measured { requests: number; errors: number; split: Record<string, number>; watched: number; subjects: string[] }

async function measured(rig: Rig, run: () => Promise<void>, watch: boolean): Promise<Measured> {
  const before = await apiOf(rig);
  const split: Record<string, number> = {};
  const subjects: string[] = [];
  let watched = 0;
  const spy = watch ? await connect({ servers: rig.servers }) : undefined;
  const sub = spy?.subscribe("$JS.API.>", {
    callback: (_err, msg) => { watched++; subjects.push(msg.subject); const verb = verbOf(msg.subject); split[verb] = (split[verb] ?? 0) + 1; },
  });
  await spy?.flush();
  try { await run(); await spy?.flush(); } finally { sub?.unsubscribe(); await spy?.close(); }
  const after = await apiOf(rig);
  return { requests: after.total - before.total - 1, errors: after.errors - before.errors, split, watched, subjects };
}

/** The streams the requests ask about other than exactly once, each with its count. A stream the space
 *  does not own counts too. */
function notAskedOnce(names: readonly string[], subjects: readonly string[]): string[] {
  const asked = new Map<string, number>();
  for (const subject of subjects) {
    const t = subject.split("."), name = t[4];
    if (t[2] === "STREAM" && (t[3] === "INFO" || t[3] === "CREATE") && name !== undefined) asked.set(name, (asked.get(name) ?? 0) + 1);
  }
  const wanted = new Set(names);
  return [...names, ...[...asked.keys()].filter((name) => !wanted.has(name))]
    .filter((name) => asked.get(name) !== 1)
    .map((name) => `${name} x${asked.get(name) ?? 0}`);
}

/** A stream config as read, without the `_nats.`-prefixed metadata entries: the server writes those
 *  itself, and no caller's configuration is among them. Every other field is kept as read. */
function ownConfig(config: unknown): Record<string, unknown> {
  const out = { ...(config as Record<string, unknown>) };
  const metadata = out.metadata;
  if (metadata && typeof metadata === "object")
    out.metadata = Object.fromEntries(Object.entries(metadata).filter(([key]) => !key.startsWith("_nats.")));
  return out;
}

const snapshot = (rig: Rig, names: readonly string[]): Promise<Snapshot> =>
  withJsm(rig, async (jsm) => {
    const out: Snapshot = new Map();
    for (const name of names) {
      const si = await jsm.streams.info(name);
      out.set(name, { config: ownConfig(si.config), lastSeq: si.state.last_seq });
    }
    return out;
  });

const listNames = (rig: Rig): Promise<string[]> =>
  withJsm(rig, async (jsm) => {
    const out: string[] = [];
    for await (const s of jsm.streams.list()) out.push(s.config.name);
    return out;
  });

/** Every stream and every config field that differs, so a failed cell names what moved. */
function diffSnapshots(a: Snapshot, b: Snapshot, writes: boolean): string[] {
  const out: string[] = [];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(name), y = b.get(name);
    if (!x || !y) { out.push(`${name}: absent ${x ? "after" : "before"}`); continue; }
    for (const key of new Set([...Object.keys(x.config), ...Object.keys(y.config)]))
      if (JSON.stringify(x.config[key]) !== JSON.stringify(y.config[key]))
        out.push(`${name}.${key}: ${JSON.stringify(x.config[key])} -> ${JSON.stringify(y.config[key])}`);
    if (writes && x.lastSeq !== y.lastSeq) out.push(`${name}.last_seq: ${x.lastSeq} -> ${y.lastSeq}`);
  }
  return out;
}

const digestOf = (snap: Snapshot): string =>
  createHash("sha256")
    .update(JSON.stringify([...snap.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, s]) => [name, s.config])))
    .digest("hex")
    .slice(0, 16);

/** Run `setupSpaceStreams` and RETURN its refusal, so a refusal is a graded claim and not a crash. */
async function trySetup(rig: Rig, space: string, creds = rig.creds): Promise<string> {
  try { await setupSpaceStreams({ servers: rig.servers, space, creds }); return ""; }
  catch (e) { return (e as Error).message; }
}

async function repeatedSetup(label: string, rig: Rig, space: string, watch: boolean): Promise<void> {
  const names = spaceDeletionStreams(space);
  check(`${label}: the space declares its ${SPACE_STREAMS} streams (the rig, stated)`, names.length === SPACE_STREAMS, names.length);
  await setupSpaceStreams({ servers: rig.servers, space, creds: rig.creds });
  const first = await snapshot(rig, names);
  console.log(`  · ${label}: first-setup state digest ${digestOf(first)}`);

  const run = await measured(rig, () => setupSpaceStreams({ servers: rig.servers, space, creds: rig.creds }), watch);
  const detail = watch ? `${run.requests} requests ${JSON.stringify(run.split)}` : `${run.requests} requests (the provisioner may not subscribe to $JS.API.>, so no split here)`;
  console.log(`  · ${label}: second setup sent ${detail}, api.errors +${run.errors}`);
  check(`${label}: a second setup of an existing space sends at most ${REPEAT_BOUND} requests`, run.requests <= REPEAT_BOUND, detail);
  check(`${label}: ...and none of them is answered with an error`, run.errors === 0, run.errors);
  if (watch) {
    check(`${label}: the $JS.API.> subscription saw as many requests as the account counter`, run.watched === run.requests, { counter: run.requests, watched: run.watched });
    const off = notAskedOnce(names, run.subjects);
    check(`${label}: each of the ${SPACE_STREAMS} streams is asked about exactly once, none twice`, off.length === 0, off);
    check(`${label}: a space that is already settled is sent no STREAM.CREATE`, (run.split["STREAM.CREATE"] ?? 0) === 0, run.split);
  }

  const moved = diffSnapshots(first, await snapshot(rig, names), true);
  check(`${label}: the second setup leaves every config identical, field by field, and writes no message`, moved.length === 0, moved);

  const third = await measured(rig, () => setupSpaceStreams({ servers: rig.servers, space, creds: rig.creds }), watch);
  check(`${label}: a third setup sends as many requests as the second, so nothing is kept from the call before`,
    third.requests === run.requests, { second: run.requests, third: third.requests });
}

const configOf = (snap: Snapshot, name: string): Record<string, unknown> => snap.get(name)?.config ?? {};

async function reconcilesDrift(rig: Rig, space: string, names: string[], baseline: Snapshot): Promise<void> {
  const presence = `KV_${presenceBucket(space)}`, membership = `KV_${membershipBucket(space)}`;
  await withJsm(rig, async (jsm) => {
    await jsm.streams.update(presence, { max_age: 0 });
    await jsm.streams.update(membership, { max_bytes: LEGACY_MEMBERSHIP_MAX_BYTES, max_msg_size: -1 });
  });
  const planted = await snapshot(rig, names);
  check("drift: the presence bucket carries no expiry and the membership bucket the legacy cap (the rig, stated)",
    configOf(planted, presence).max_age === 0 && configOf(planted, membership).max_bytes === LEGACY_MEMBERSHIP_MAX_BYTES
      && configOf(planted, membership).max_msg_size === -1);
  const refusal = await trySetup(rig, space);
  const healed = await snapshot(rig, names);
  check("drift: setup reconciles both and succeeds", refusal === "", refusal);
  check("drift: the presence bucket is back at its 6 s max_age", configOf(healed, presence).max_age === PRESENCE_MAX_AGE_NS, configOf(healed, presence).max_age);
  check("drift: the membership bucket is back at max_bytes -1 and the native value ceiling",
    configOf(healed, membership).max_bytes === -1 && configOf(healed, membership).max_msg_size === MEMBERSHIP_VALUE_CEILING,
    { max_bytes: configOf(healed, membership).max_bytes, max_msg_size: configOf(healed, membership).max_msg_size });
  const moved = diffSnapshots(baseline, healed, false);
  check("drift: every config equals the first setup's, field by field", moved.length === 0, moved);
  console.log(`  · drift: repaired state digest ${digestOf(healed)}`);
}

async function refusesIndexDrift(rig: Rig, space: string, names: string[], baseline: Snapshot): Promise<void> {
  const bucket = artifactAttachBucket(space), stream = `KV_${bucket}`;
  await withJsm(rig, (jsm) => jsm.streams.update(stream, { allow_direct: true }));
  const refusal = await trySetup(rig, space);
  check("index drift: an artifact index bucket that allows Direct Get is refused with the drift sentence",
    refusal.includes(`artifact index store ${stream} has drifted`) && refusal.includes("allow_direct is not false"), refusal || "NOT REFUSED");
  check("index drift: the refused bucket is left as it was, never repaired",
    configOf(await snapshot(rig, names), stream).allow_direct === true);
  await withJsm(rig, (jsm) => jsm.streams.update(stream, { allow_direct: false }));
  const again = await trySetup(rig, space);
  const moved = diffSnapshots(baseline, await snapshot(rig, names), false);
  check("index drift: once the bucket is right again setup succeeds and every config equals the first setup's",
    again === "" && moved.length === 0, { again, moved });
}

async function refusesHistoryDrift(rig: Rig, space: string, names: string[], baseline: Snapshot): Promise<void> {
  const chat = chatStream(space);
  await withJsm(rig, (jsm) => jsm.streams.update(chat, { max_msgs: 5000 }));
  const refusal = await trySetup(rig, space);
  check("history drift: a CHAT stream with a message cap is refused as not canonical",
    refusal.includes("config is not canonical") && refusal.includes("max_msgs=5000"), refusal || "NOT REFUSED");
  check("history drift: the refused stream is left as it was, never repaired",
    configOf(await snapshot(rig, names), chat).max_msgs === 5000);
  await withJsm(rig, (jsm) => jsm.streams.update(chat, { max_msgs: -1 }));
  const again = await trySetup(rig, space);
  const moved = diffSnapshots(baseline, await snapshot(rig, names), false);
  check("history drift: once the stream is right again setup succeeds and every config equals the first setup's",
    again === "" && moved.length === 0, { again, moved });
}

/** The streams a repeat reads or adds, whichever it does: each must still refuse a config that differs. */
async function refusesAddDrift(rig: Rig, space: string, names: string[], baseline: Snapshot): Promise<void> {
  const targets: Array<[string, string]> = [
    ["task stream", taskStream(space)],
    ["channel registry", `KV_${channelBucket(space)}`],
    ["endpoint submission stream", epjStreamName(space)],
  ];
  for (const [what, stream] of targets) {
    await withJsm(rig, (jsm) => jsm.streams.update(stream, { max_msgs: DRIFT_MAX_MSGS }));
    const refusal = await trySetup(rig, space);
    check(`add drift: a ${what} with a message cap is refused`, refusal !== "", "NOT REFUSED");
    check(`add drift: the refused ${what} is left as it was, never repaired`,
      configOf(await snapshot(rig, names), stream).max_msgs === DRIFT_MAX_MSGS);
    await withJsm(rig, (jsm) => jsm.streams.update(stream, { max_msgs: -1 }));
    const again = await trySetup(rig, space);
    const moved = diffSnapshots(baseline, await snapshot(rig, names), false);
    check(`add drift: once the ${what} is right again setup succeeds and every config equals the first setup's`,
      again === "" && moved.length === 0, { again, moved });
  }
}

/** A stream changed by the call itself is read again after the change, once, and not from what the call read first. */
async function rereadsAfterChange(rig: Rig, space: string, names: string[]): Promise<void> {
  const membership = `KV_${membershipBucket(space)}`;
  await withJsm(rig, (jsm) => jsm.streams.update(membership, { max_bytes: LEGACY_MEMBERSHIP_MAX_BYTES, max_msg_size: -1 }));
  const planted = configOf(await snapshot(rig, names), membership);
  check("fresh read: the membership bucket carries the legacy cap (the rig, stated)",
    planted.max_bytes === LEGACY_MEMBERSHIP_MAX_BYTES && planted.max_msg_size === -1, planted);
  let refusal: string = "NOT RUN";
  const run = await measured(rig, async () => { refusal = await trySetup(rig, space); }, true);
  const own = run.subjects.filter((subject) => subject.endsWith(`.${membership}`)).map((subject) => verbOf(subject));
  const at = own.indexOf("STREAM.UPDATE");
  const reads = (part: string[]) => part.filter((verb) => verb === "STREAM.INFO").length;
  check("fresh read: setup reconciles it and succeeds", refusal === "", refusal);
  check(`fresh read: the call sends at most ${REPEAT_BOUND + 3} requests, the repeat's plus the update's own read, the update and the read after it`,
    run.requests <= REPEAT_BOUND + 3, `${run.requests} requests ${JSON.stringify(run.split)}`);
  check("fresh read: the bucket is updated once, read at most twice before that (one read of the call and the update's own), and read again after it",
    at >= 0 && own.filter((verb) => verb === "STREAM.UPDATE").length === 1 && reads(own.slice(0, at)) <= 2 && reads(own.slice(at + 1)) >= 1, own);
  const healed = configOf(await snapshot(rig, names), membership);
  check("fresh read: the membership bucket is back at max_bytes -1 and the native value ceiling",
    healed.max_bytes === -1 && healed.max_msg_size === MEMBERSHIP_VALUE_CEILING, healed);
}

type Permissions = { pub: { allow: string[]; deny?: string[] }; sub: { allow: string[]; deny?: string[] } };

/** A provisioner credential, with the one `STREAM.INFO` row of `denied` taken out when it names one. */
async function provisionerWithout(auth: SpaceAuth, space: string, denied?: string): Promise<string> {
  const identity = newIdentity();
  const perms = permissionsFor("provisioner", space, { owner: "local", actor: identity.id, connId: identity.id }, {}) as unknown as Permissions;
  const allow = perms.pub.allow.filter((row) => row !== `$JS.API.STREAM.INFO.${denied}`);
  if (denied !== undefined && allow.length === perms.pub.allow.length) throw new Error(`the provisioner holds no STREAM.INFO row for ${denied}`);
  const jwt = await encodeUser("setup-unreadable", fromPublic(identity.id), fromPublic(auth.account.pub),
    { pub: { ...perms.pub, allow }, sub: perms.sub },
    { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)) });
  return new TextDecoder().decode(fmtCreds(jwt, fromSeed(new TextEncoder().encode(identity.seed))));
}

/** A read the broker refuses says nothing about the stream, so setup stops there and adds nothing in its
 *  place. These three are read today, one of them (the records store) through a catch that turns any
 *  failure into "absent" before the create reads it again, so the cell guards the shape a fix can break. */
async function refusesUnreadable(rig: Rig, space: string): Promise<void> {
  if (!rig.auth) throw new Error("the rig holds no account authority to mint a credential from");
  const control = await trySetup(rig, space, await provisionerWithout(rig.auth, space));
  check("unreadable: the same credential with every row settles the space (the control)", control === "", control);
  for (const stream of [`KV_${presenceBucket(space)}`, `KV_${membershipBucket(space)}`, `KV_${recordsBucket(space)}`]) {
    const refusal = await trySetup(rig, space, await provisionerWithout(rig.auth, space, stream));
    check(`unreadable: a read of ${stream} that the broker refuses is refused by setup, not taken for an absent stream`,
      refusal !== "", "SETUP SUCCEEDED");
  }
}

type Flag = "allow_direct" | "allow_rollup_hdrs" | "allow_msg_schedules";
type Def = Partial<StreamConfig> & { name: string };

/** The config the broker answers to STREAM.INFO, read raw. The client fills in some absent booleans
 *  itself (`allow_rollup_hdrs`, `deny_delete`, `deny_purge`, `sealed`), which would hide what the broker left out. */
async function rawConfig(rig: Rig, stream: string): Promise<Record<string, unknown>> {
  const nc = await dial(rig);
  try {
    const reply = await nc.request(`$JS.API.STREAM.INFO.${stream}`, new Uint8Array(), { timeout: 5000 });
    const body = reply.json<{ config?: Record<string, unknown> }>();
    if (!body.config) throw new Error(`STREAM.INFO.${stream} answered without a config`);
    return body.config;
  } finally { await nc.close(); }
}

/** The definition setup holds for `name`, from the same functions setup calls. */
function definitionOf(space: string, name: string): Def {
  const found = ([...spaceMessageStreamConfigs(space), ...spaceRegistryStreamConfigs(space), ...endpointDataStreamConfigs(space)] as unknown as Def[])
    .find((def) => def.name === name);
  if (!found) throw new Error(`setup holds no definition for ${name}`);
  return found;
}

/** Put `def` in place of the stream of its name: the way to plant a config the broker will not update to. */
const replant = (rig: Rig, def: Def): Promise<void> =>
  withJsm(rig, async (jsm) => { await jsm.streams.delete(def.name); await jsm.streams.add(def); });

/** The twelve streams a repeat adds today and the fix reads instead: the task stream, the three
 *  registries and the eight endpoint data streams. */
const addedStreams = (space: string): string[] =>
  [taskStream(space), ...spaceRegistryStreamConfigs(space).map((def) => def.name), ...endpointDataStreamConfigs(space).map((def) => def.name)];

/** Print, for each of the twelve, the keys its definition declares that the broker's STREAM.INFO leaves
 *  out. A stream whose read lacks a declared key cannot be shown equal to its definition by that key. The
 *  list is a measurement, so it is printed and not asserted. */
async function printsAbsentKeys(rig: Rig, space: string): Promise<void> {
  let answered = 0;
  for (const name of addedStreams(space)) {
    const read = await rawConfig(rig, name);
    answered++;
    const absent = Object.keys(definitionOf(space, name)).filter((key) => !(key in read));
    console.log(`  · info-absent ${name}: ${absent.length ? absent.join(", ") : "none"}`);
  }
  check(`definition: all ${addedStreams(space).length} streams answered STREAM.INFO with a config`, answered === addedStreams(space).length, answered);
}

interface Arm {
  arm: string;
  name: (space: string) => string;
  change: (def: Def) => Partial<StreamConfig>;
  /** Whether the read shows the planted drift, so a refusal that also repaired it is caught. */
  left: (config: Record<string, unknown>, planted: Def) => boolean;
  flag?: Flag;
}

const flagOff = (flag: Flag, name: (space: string) => string): Arm => ({
  arm: `${flag} off`, name, flag,
  change: () => ({ [flag]: false }) as unknown as Partial<StreamConfig>,
  left: (config) => config[flag] !== true,
});

/** Each arm plants one way a stream can differ from its definition, then sets the space up again and
 *  expects the broker's refusal, as before. A stream is planted by delete and add, because the broker
 *  will not update a retention or an option that cannot be turned off.
 *
 *  Read what the flag arms prove: the broker sends `allow_direct` and `allow_rollup_hdrs` as an
 *  explicit false, and the validator replaces an absent `allow_msg_schedules` with its own inert
 *  default, so none of the three reaches the branch that fills an absent declared field with the
 *  expected value. They are cells for explicit drift. The branch itself is covered by the cell that
 *  calls the validator's settled test directly. */
async function refusesDriftedDefinitions(rig: Rig, space: string): Promise<void> {
  const first = await trySetup(rig, space);
  check("definition: the first setup succeeds (the rig, stated)", first === "", first);
  if (first !== "") return;
  await printsAbsentKeys(rig, space);
  const channels = (s: string) => `KV_${channelBucket(s)}`, ept = (s: string) => eptStreamName(s);
  const arms: Arm[] = [
    flagOff("allow_direct", channels),
    flagOff("allow_rollup_hdrs", channels),
    flagOff("allow_msg_schedules", ept),
    { arm: "other subjects", name: (s) => epwStreamName(s),
      change: (def) => {
        const subject = def.subjects?.[0]?.replace(/\.epw\.>$/, ".epwx.>");
        if (!subject || subject === def.subjects?.[0]) throw new Error("the work pool subject is not the one this cell moves");
        return { subjects: [subject] };
      },
      left: (config, planted) => JSON.stringify(config.subjects) === JSON.stringify(planted.subjects) },
    { arm: "retention limits", name: (s) => epwStreamName(s),
      change: () => ({ retention: RetentionPolicy.Limits }),
      left: (config) => config.retention === RetentionPolicy.Limits },
    { arm: "an hour more max_age", name: (s) => eptReqStreamName(s),
      change: (def) => ({ max_age: (def.max_age ?? 0) + NS_PER_HOUR }),
      left: (config, planted) => config.max_age === planted.max_age },
    { arm: "allow_direct on where off is declared", name: (s) => epwStreamName(s),
      change: () => ({ allow_direct: true }),
      left: (config) => config.allow_direct === true },
  ];
  for (const arm of arms) {
    const stream = arm.name(space), def = definitionOf(space, stream);
    if (arm.flag === "allow_msg_schedules" && (await rawConfig(rig, stream)).allow_msg_schedules !== true) {
      console.log(`  · SKIP ${arm.arm}: the broker does not know the field`);
      continue;
    }
    const planted: Def = { ...def, ...arm.change(def) };
    try { await replant(rig, planted); }
    catch (e) {
      console.log(`  · NOT REACHED ${arm.arm}: ${(e as Error).message}`);
      check(`definition: ${arm.arm} could be planted on ${stream}`, false, (e as Error).message);
      await replant(rig, def).catch(() => undefined);
      continue;
    }
    if (arm.flag) console.log(`  · info-when-off ${arm.flag}: ${arm.flag in await rawConfig(rig, stream) ? "present" : "absent"}`);
    const refusal = await trySetup(rig, space);
    check(`definition: ${stream} with ${arm.arm} is refused, as the broker refuses the add`, refusal !== "", "NOT REFUSED");
    check(`definition: the refused ${stream} is left as planted, never repaired`, arm.left(await rawConfig(rig, stream), planted));
    await replant(rig, def);
    const again = await trySetup(rig, space);
    check(`definition: once ${stream} is as defined again setup succeeds (${arm.arm})`, again === "", again);
  }
}

/** The entry a repeat uses for each of the twelve streams it reads instead of adds, called as the product calls it
 *  with a stand-in stream manager that answers one read and records whether an add was sent. The live arms above
 *  show setup reaches it. What they cannot show is a read that LEAVES OUT a declared option, which a real broker
 *  only does for the two it omits when they are off, so the reads here are a definition with one key taken out. */
async function addSent(desired: Def, read: Record<string, unknown> | undefined): Promise<boolean> {
  let sent = false;
  const jsm = {
    streams: {
      info: async () => {
        if (read === undefined) throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: "stream not found" });
        return { config: read };
      },
      add: async () => { sent = true; return {}; },
    },
  } as unknown as JetStreamManager;
  await addUnlessSettled(jsm, desired as Def & { name: string });
  return sent;
}

/** The read of `desired` with `keys` taken out, as a broker that omitted them would answer. */
const without = (desired: Def, ...keys: string[]): Record<string, unknown> => {
  const read = { ...desired } as Record<string, unknown>;
  for (const key of keys) delete read[key];
  return read;
};

async function settledCells(space: string): Promise<void> {
  const registry = spaceRegistryStreamConfigs(space)[0] as unknown as Def;
  const partial = endpointDataStreamConfigs(space).find((def) => def.name === epwStreamName(space)) as unknown as Def;
  for (const [what, desired] of [["a registry stream", registry], ["a partial endpoint definition", partial]] as const) {
    check(`settled: ${what}, a read equal to its definition sends no add (the control)`, !(await addSent(desired, without(desired))));
    check(`settled: ${what}, a stream that is absent is added`, await addSent(desired, undefined));
    check(`settled: ${what}, a read that leaves out a declared scalar sends the add`, await addSent(desired, without(desired, "retention")));
    check(`settled: ${what}, a read without no_ack and discard_new_per_subject, which a broker omits when they are off, sends no add`,
      !(await addSent(desired, without(desired, "no_ack", "discard_new_per_subject"))));
  }
  const enabled = { ...registry, no_ack: true, discard_new_per_subject: true } as Def;
  for (const key of ["allow_direct", "allow_rollup_hdrs"])
    check(`settled: a read that leaves out ${key}, which the definition enables, sends the add`, await addSent(registry, without(registry, key)));
  for (const key of ["no_ack", "discard_new_per_subject"])
    check(`settled: a read that leaves out ${key}, when the definition enables it, sends the add`, await addSent(enabled, without(enabled, key)));
}

async function rebuildsMissing(rig: Rig, space: string, names: string[], baseline: Snapshot): Promise<void> {
  const gone = [taskStream(space), `KV_${anycastBucket(space)}`, `KV_${artifactAttachBucket(space)}`, ...endpointPlaneStreamNames(space)];
  await withJsm(rig, async (jsm) => { for (const name of gone) await jsm.streams.delete(name); });
  const left = await listNames(rig);
  check("partial: the planted space lacks the task stream, the anycast bucket, an index bucket and the endpoint plane (the rig, stated)",
    gone.every((name) => !left.includes(name)), left.filter((name) => gone.includes(name)));
  const refusal = await trySetup(rig, space);
  check("partial: setup recreates what is missing and succeeds", refusal === "", refusal);
  const rebuilt = await snapshot(rig, names);
  const moved = diffSnapshots(baseline, rebuilt, false);
  check("partial: every config equals the first setup's, field by field", moved.length === 0, moved);
  console.log(`  · partial: rebuilt state digest ${digestOf(rebuilt)}`);
}

async function repairCells(rig: Rig, space: string): Promise<void> {
  const names = spaceDeletionStreams(space);
  const first = await trySetup(rig, space);
  check("repair: the first setup succeeds (the rig, stated)", first === "", first);
  if (first !== "") return;
  const baseline = await snapshot(rig, names);
  await reconcilesDrift(rig, space, names, baseline);
  await rereadsAfterChange(rig, space, names);
  await refusesIndexDrift(rig, space, names, baseline);
  await refusesHistoryDrift(rig, space, names, baseline);
  await refusesAddDrift(rig, space, names, baseline);
  await rebuildsMissing(rig, space, names, baseline);
}

console.log("the test a repeat applies to a stream it reads instead of adds:");
await settledCells("sssettled");

console.log("a repeated setup of an existing space (open mode):");
await onBroker("open", (rig) => repeatedSetup("open", rig, "ssrepeat", true));

console.log("\na repeated setup of an existing space (auth mode, the provisioner credential):");
const AUTH_SPACE = `ssauth${randomUUID().slice(0, 6)}`;
await onBroker({ authSpace: AUTH_SPACE }, async (rig) => {
  await repeatedSetup("auth", rig, AUTH_SPACE, false);
  console.log("\na read the broker refuses is not an absent stream (auth mode, the provisioner credential):");
  await refusesUnreadable(rig, AUTH_SPACE);
});

console.log("\nreconcile, refusal and rebuild end where they ended before (open mode):");
await onBroker("open", (rig) => repairCells(rig, "ssrepair"));

console.log("\na stream that differs from its definition is still refused, and what the broker leaves out of STREAM.INFO (open mode):");
await onBroker("open", (rig) => refusesDriftedDefinitions(rig, "ssflags"));

console.log(`\nspace-setup-existing: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
