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
 * requests is fine, a repeat that sends more is a regression the cell names with its split.
 *
 * Fewer requests must not mean fewer checks, so the same file proves that a space which is wrong or
 * partly missing is reconciled or refused exactly as before, and that every config ends where a first
 * setup puts it. The state digest each cell prints is the same on any commit that ends in the same
 * state, so two runs can be compared.
 *
 * Run: pnpm smoke:space-setup-existing   (needs nats-server on PATH; part of smoke:ci)
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  anycastBucket,
  artifactAttachBucket,
  chatStream,
  createSpaceAuth,
  endpointPlaneStreamNames,
  isReachable,
  membershipBucket,
  mintCreds,
  newIdentity,
  openServerConfig,
  presenceBucket,
  serverConfig,
  setupSpaceStreams,
  spaceDeletionStreams,
  standaloneConnectOpts,
  taskStream,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";

/** Requests a second setup of an existing space may send: the 45 the repeat needs, plus two. The 45 are
 *  one account check; six for the message streams (five reads, the task add); three reads of the TTL
 *  buckets; three adds of the registries; two reads of the membership bucket; one read of the anycast
 *  bucket; fifteen for the endpoint plane (eight adds, seven reads); six for the three TTL reconciles
 *  (a config read and a canary read each); two reads of the artifact store; six reads of the artifact
 *  index buckets (two each). Twelve of them are adds the broker answers with success. */
const REPEAT_BOUND = 47;
/** Streams a space owns with no plugin channels: six message streams, eight buckets, fifteen endpoint
 *  plane streams, the artifact store and three index buckets. */
const SPACE_STREAMS = 33;
/** Spelled out rather than imported, so a test cannot read the value out of the code it grades. */
const LEGACY_MEMBERSHIP_MAX_BYTES = 64 * 1024 * 1024;
const MEMBERSHIP_VALUE_CEILING = 256 * 1024;
const PRESENCE_MAX_AGE_NS = 6_000 * 1_000_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { check, finish, passed, failed } = createSuite();

interface Rig { servers: string; creds?: string }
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
    await body({ servers, creds });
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

interface Measured { requests: number; errors: number; split: Record<string, number>; watched: number }

async function measured(rig: Rig, run: () => Promise<void>, watch: boolean): Promise<Measured> {
  const before = await apiOf(rig);
  const split: Record<string, number> = {};
  let watched = 0;
  const spy = watch ? await connect({ servers: rig.servers }) : undefined;
  const sub = spy?.subscribe("$JS.API.>", {
    callback: (_err, msg) => { watched++; const verb = verbOf(msg.subject); split[verb] = (split[verb] ?? 0) + 1; },
  });
  await spy?.flush();
  try { await run(); await spy?.flush(); } finally { sub?.unsubscribe(); await spy?.close(); }
  const after = await apiOf(rig);
  return { requests: after.total - before.total - 1, errors: after.errors - before.errors, split, watched };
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
async function trySetup(rig: Rig, space: string): Promise<string> {
  try { await setupSpaceStreams({ servers: rig.servers, space, creds: rig.creds }); return ""; }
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
  if (watch) check(`${label}: the $JS.API.> subscription saw as many requests as the account counter`, run.watched === run.requests, { counter: run.requests, watched: run.watched });

  const moved = diffSnapshots(first, await snapshot(rig, names), true);
  check(`${label}: the second setup leaves every config identical, field by field, and writes no message`, moved.length === 0, moved);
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
  await refusesIndexDrift(rig, space, names, baseline);
  await refusesHistoryDrift(rig, space, names, baseline);
  await rebuildsMissing(rig, space, names, baseline);
}

console.log("a repeated setup of an existing space (open mode):");
await onBroker("open", (rig) => repeatedSetup("open", rig, "ssrepeat", true));

console.log("\na repeated setup of an existing space (auth mode, the provisioner credential):");
const AUTH_SPACE = `ssauth${randomUUID().slice(0, 6)}`;
await onBroker({ authSpace: AUTH_SPACE }, (rig) => repeatedSetup("auth", rig, AUTH_SPACE, false));

console.log("\nreconcile, refusal and rebuild end where they ended before (open mode):");
await onBroker("open", (rig) => repairCells(rig, "ssrepair"));

console.log(`\nspace-setup-existing: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
