/**
 * ADOPTION E2E, cross-process (W3 3a), on a real broker: nats-server 2.12 or newer on PATH, else it skips
 * with that reason. The full product surface end-to-end, not simulation. A real
 * `cotal deliver` daemon + a real broker + the real manager renewal PRIMITIVES (remintDaemonCreds +
 * requestDeliveryAdmin + writeRenewalRecord, the exact sequence Manager.renewDaemonCreds wires) + the
 * packaged `cotal doctor auth` BINARY reading the record the real daemon's real reply produced.
 *
 *  HAPPY:   a trusted re-sign the daemon broker-ACCEPTS  → record ok:true  → `doctor auth` exit 0, "recorded-acceptance".
 *  REFUSED: a rogue (untrusted-operator, same nkey) delivery cred in the daemon's store, which the daemon's
 *           reload preflight REFUSES → record ok:false → `doctor auth` exit 5 (failed), "not broker-accepted" — the
 *           ORIGINAL false-green (daemon never re-authenticated, doctor said healthy), now caught.
 *  --fix:   `doctor auth --fix` on the refused state does NOT erase it to green (a local re-sign is no proof).
 *
 *  D1:      `remintDaemonCreds` issues the plugin stream rows exactly on a switched-on space, after one record
 *           read over a copy of the delivery credential for the same nkey, without those rows, that lives at
 *           most 60 s; the form that reads no record issues none. No `delivery-mode-reader` profile mints.
 *  D2:      the same three space states through `ensureDelivery` and through `cotal up`.
 *  D3:      a record that cannot be read stops each of the three with a named reason and leaves the file's bytes.
 *           The renewal is also driven with no broker to dial and with its connection cut at the read.
 *  D4:      `remintDaemonCreds` takes two exact `record` shapes and refuses any other, a Proxy, a getter or one that
 *           throws when read, before it reads the store. A change to the record after the call has no effect.
 *
 * NOT covered here (3b): the membership feed's conn-B PASSIVE source re-read on an incidental reconnect.
 * This exercises the EXPLICIT reload path for both components + the packaged doctor binary.
 *
 * NOTE: runs the BUILT dist — `pnpm build` first.
 * Run: pnpm smoke:adoption-doctor-e2e   (prints one ✓ or ✗ line per check and a final pass count)
 */
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import {
  CotalEndpoint, PLUGIN_FANOUT_DURABLE, createSpaceAuth, credsClaims, credsFingerprint,
  isReachable, meetsBrokerFloor, mintConnectionEvictorCreds, mintCreds, mintMembershipObserverCreds,
  newIdentity, openChannelRegistry, pluginChannelStream, serverConfig,
  setupSpaceStreams, type Identity, type Profile, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import {
  authDir, canonicalLocalProcessPath, deliveryCredsKey, DELIVERY_CREDS_KIND, DELIVERY_PIDFILE, getSpaceAuth,
  remintDaemonCreds, saveSpaceAuth, spaceMaterialDir, workspaceSecretStore, writeRenewalRecord,
} from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, recordSmokeSandbox, SMOKE_BROKER_TOKEN, teardownOnSignal, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";
import { PLUGIN_CHANNEL_PROJECTION_KEY } from "../../../packages/core/src/plugin-channel-projection.js";
import { pluginChannelSpaceStateSubject } from "../../../packages/core/src/plugin-channel-space-state.js";
import { pickFreePort } from "./_free-port.js";

const probe = spawnSync("nats-server", ["--version"], { encoding: "utf8" });
const version = probe.status === 0 ? /\d+\.\d+\.\d+/.exec(probe.stdout)?.[0] : undefined;
if (version === undefined || !meetsBrokerFloor(version)) {
  const found = probe.error?.message ?? (version ?? `no version, --version exited ${probe.status}`);
  console.log(`SKIP adoption-doctor-e2e: needs nats-server 2.12 or newer on PATH (found: ${found})`);
  process.exit(0);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const repoRoot = join(import.meta.dirname, "..", "..", "..");
const cotalJs = join(repoRoot, "bin", "dist", "cotal.js");
let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown) => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const until = async (c: () => boolean, ms: number, step = 200) => { const d = Date.now() + ms; while (!c() && Date.now() < d) await wait(step); return c(); };

const runDoctor = (root: string, fix = false) => {
  const r = spawnSync(process.execPath, [cotalJs, "doctor", "auth", ...(fix ? ["--fix"] : [])], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
// The admin responder has a brief re-arm window after boot / after a swap; retry on no-responders.
async function adminReq(ep: CotalEndpoint, op: string, args: Record<string, unknown>): Promise<{ ok: boolean; error?: string; data?: unknown }> {
  let last: Error | undefined;
  for (let i = 0; i < 12; i++) { try { return await ep.requestDeliveryAdmin(op, args, 15_000); } catch (e) { last = e as Error; await wait(500); } }
  throw last ?? new Error("adminReq: no attempts ran");
}

const cleanups: Array<() => void> = [];

/** A real auth broker for one fresh space, with its streams. It is torn down with the run. */
async function startBroker(label: string) {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const space = `${label}-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  // Owned, so a SIGNALLED run takes the broker and its store dir with it. `cleanups` drains in a
  // `finally` and this suite registers no signal handler at all, so before this line a SIGINT left
  // both behind. The SIGKILL below stays SIGKILL on purpose: measured on one fixture, 20 trials each,
  // SIGTERM then an immediate rmSync hit ENOTEMPTY 3 times and SIGKILL zero, because SIGTERM asks for
  // a graceful shutdown and a graceful shutdown flushes JetStream into the tree being walked.
  const releaseBroker = teardownOnSignal(srv, dir);
  cleanups.push(() => { srv.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); releaseBroker(); });
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(servers)) { up = true; break; } await wait(200); }
  if (!up) throw new Error("nats-server did not come up");
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  return { port, servers, space, auth, dir };
}

// ---- D: the delivery credential follows the space's plugin channel record ----------------------

const STATES = [
  { name: "never on", record: undefined, rows: 0 },
  { name: "switched on", record: { version: 1, enabled: true, epoch: 1 }, rows: 8 },
  { name: "switched off at a later epoch, history kept", record: { version: 1, enabled: false, epoch: 2 }, rows: 0 },
];

const expectedRows = (space: string, count: number): string[] => {
  const s = pluginChannelStream(space);
  return count === 0 ? [] : [
    `$JS.ACK.${s}.${PLUGIN_FANOUT_DURABLE}.>`, `$JS.API.CONSUMER.CREATE.${s}`, `$JS.API.CONSUMER.CREATE.${s}.>`,
    `$JS.API.CONSUMER.DELETE.${s}.>`, `$JS.API.CONSUMER.DURABLE.CREATE.${s}.${PLUGIN_FANOUT_DURABLE}`,
    `$JS.API.CONSUMER.INFO.${s}.>`, `$JS.API.CONSUMER.MSG.NEXT.${s}.>`, `$JS.API.STREAM.INFO.${s}`,
  ].sort();
};
const pluginRows = (creds: string, space: string): string[] =>
  (credsClaims(creds).nats?.pub?.allow ?? []).filter((row) => row.includes(pluginChannelStream(space))).sort();
const holdsRows = (creds: string, space: string, count: number): boolean =>
  JSON.stringify(pluginRows(creds, space)) === JSON.stringify(expectedRows(space, count));

/** Write the space's record the way its auth service would, with the plugin stream and the channel
 *  projection a switched space has. A value that is no record is written as it is. */
async function writeRecord(servers: string, auth: SpaceAuth, record: { version: number; enabled?: boolean; epoch?: number }): Promise<void> {
  const id = newIdentity();
  const creds = await mintCreds(auth, id, "provisioner", { pluginChannelsEnabled: true, initializePluginChannelState: true });
  await setupSpaceStreams({ servers, space: auth.space, creds, pluginChannels: true });
  const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${id.id}` });
  try {
    await (await jetstreamManager(nc)).jetstream().publish(pluginChannelSpaceStateSubject(auth.space), JSON.stringify(record));
    if (record.enabled !== undefined)
      await (await openChannelRegistry(nc, auth.space)).put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: record.enabled, epoch: record.epoch }));
  } finally {
    await nc.close();
  }
}

const jwtClaims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as
  { sub: string; iat: number; exp?: number; nats?: { pub?: { allow?: string[] }; sub?: { allow?: string[] } } };
const shortLived = (c: { iat: number; exp?: number }): boolean => c.exp !== undefined && c.exp - c.iat <= 60;

/** A plaintext relay in front of the broker that keeps what each client sent, so a check can read the
 *  credential a connection presented, what it published and whether it is still open. A connection that
 *  has sent `cutOn` is dropped. */
async function recordingRelay(port: number, cutOn?: string) {
  const seen: { sent: string; open: boolean }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port });
    const row = { sent: "", open: true };
    seen.push(row);
    sockets.add(client).add(upstream);
    client.on("data", (d: Buffer) => {
      row.sent += d.toString("latin1");
      if (cutOn !== undefined && row.sent.includes(cutOn)) client.destroy();
    });
    client.on("close", () => { row.open = false; upstream.destroy(); });
    upstream.on("close", () => client.destroy());
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { servers: `nats://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** The connections opened since `from` that presented a credential living 60 s or less. */
const readConnections = (seen: { sent: string; open: boolean }[], from: number) => seen.slice(from).flatMap((row) => {
  const line = /CONNECT (\{.*\})\r\n/.exec(row.sent)?.[1];
  const jwt = line ? (JSON.parse(line) as { jwt?: string }).jwt : undefined;
  if (!jwt) return [];
  const claims = jwtClaims(jwt);
  return shortLived(claims) ? [{ row, claims, jwt }] : [];
});
const publishesOnlyTheRecordRead = (sent: string, space: string): boolean => {
  const published = sent.match(/^H?PUB [^\r\n]*/gm) ?? [];
  const subject = pluginChannelSpaceStateSubject(space);
  const bucket = subject.split(".")[1]!;
  return published.length === 1 && published[0]!.startsWith(`PUB $JS.API.STREAM.MSG.GET.KV_${bucket} `) && sent.includes(subject);
};
/** Files under `root` that hold a user credential living 60 s or less. */
const shortLivedOnDisk = (root: string): number => readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .filter((entry) => {
    let text: string;
    try { text = readFileSync(join(entry.parentPath, entry.name), "utf8"); }
    catch (error) {
      // A running broker renames its store files away between the listing and the read.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const jwt = /BEGIN NATS USER JWT-----\s+([\w.-]+)/.exec(text)?.[1];
    return jwt !== undefined && shortLived(jwtClaims(jwt));
  }).length;

/** A private workspace holding the space's signer and the daemon's membership material. */
async function stageRoot(auth: SpaceAuth): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "cotal-e2e-doc-d-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".cotal", "auth"), { recursive: true });
  saveSpaceAuth(authDir(root), auth);
  const spaceDir = spaceMaterialDir(root, auth.space);
  mkdirSync(spaceDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(spaceDir, "membership-observer.creds"), await mintMembershipObserverCreds(auth, newIdentity()), { mode: 0o600 });
  writeFileSync(join(spaceDir, "connection-evictor.creds"), await mintConnectionEvictorCreds(auth, newIdentity()), { mode: 0o600 });
  writeFileSync(join(spaceDir, "membership.json"), JSON.stringify({ accountId: auth.account.pub }), { mode: 0o600 });
  return root;
}

/** The rows and lifetime of the credential a renewal of a switched-on space presented for its read. */
async function readCredentialCells(auth: SpaceAuth, id: Identity, jwt: string | undefined, issued: string): Promise<void> {
  const read = jwt ? jwtClaims(jwt) : undefined;
  const off = credsClaims(await mintCreds(auth, id, "delivery")).nats;
  const rows = (nats: { pub?: { allow?: string[] }; sub?: { allow?: string[] } } | undefined) =>
    JSON.stringify([nats?.pub?.allow, nats?.sub?.allow]);
  check("D1 read credential: its rows are the delivery profile's without plugin channels, and the written one has others",
    read?.sub === id.id && rows(read.nats) === rows(off) && rows(credsClaims(issued).nats) !== rows(off),
    read?.nats);
  const lifetime = read?.exp === undefined ? undefined : read.exp - read.iat;
  const written = credsClaims(issued);
  check("D1 read credential: it lives at most 60 s, and the written one lives longer",
    lifetime !== undefined && lifetime > 0 && lifetime <= 60 && written.exp! - written.iat! > 60,
    { lifetime, written: written.exp! - written.iat! });
}

async function renewalCells(): Promise<void> {
  const b = await startBroker("d-renew");
  const relay = await recordingRelay(b.port);
  const root = await stageRoot(b.auth);
  const id = newIdentity();
  const path = join(spaceMaterialDir(root, b.space), DELIVERY_CREDS_KIND);
  writeFileSync(path, await mintCreds(b.auth, id, "delivery", { expiresInSeconds: 300 }), { mode: 0o600 });
  const base = workspaceSecretStore(root);
  let mark = 0, openAtWrite = -1;
  const store: SecretStore = {
    get: (key) => base.get(key),
    create: (key, value) => base.create(key, value),
    delete: (key) => base.delete(key),
    // The renewal waits on this write, so a read connection it had not closed by now stays open.
    put: async (key, value) => {
      await wait(100);
      openAtWrite = readConnections(relay.seen, mark).filter((c) => c.row.open).length;
      await base.put(key, value);
    },
  };
  const renew = async (record: { servers: string; tls: boolean } | { recordUnread: true }) => {
    mark = relay.seen.length;
    openAtWrite = -1;
    const results = await remintDaemonCreds(root, b.space, store, record);
    return { row: results.find((r) => r.file === DELIVERY_CREDS_KIND), reads: readConnections(relay.seen, mark), issued: readFileSync(path, "utf8") };
  };
  const read = { servers: relay.servers, tls: false };

  for (const state of STATES) {
    if (state.record) await writeRecord(b.servers, b.auth, state.record);
    const { row, reads, issued } = await renew(read);
    check(`D1 renewal, ${state.name}: the re-signed delivery credential holds ${state.rows} plugin stream rows`,
      row?.ok === true && holdsRows(issued, b.space, state.rows), { row, rows: pluginRows(issued, b.space) });
    check(`D1 renewal, ${state.name}: 1 read credential for the same nkey reads only the record, is closed before the write and is in no file`,
      reads.length === 1 && reads[0]!.claims.sub === id.id && credsClaims(issued).sub === id.id &&
      publishesOnlyTheRecordRead(reads[0]!.row.sent, b.space) && openAtWrite === 0 && shortLivedOnDisk(root) === 0,
      { reads: reads.length, openAtWrite, onDisk: shortLivedOnDisk(root) });
  }

  const removed = await mintCreds(b.auth, id, "delivery-mode-reader" as string as Profile).then(() => "issued", (e: Error) => e.message);
  const kept = await mintCreds(b.auth, id, "delivery").then(() => "issued", (e: Error) => e.message);
  check("D1 removed profile: 1 delivery-mode-reader mint is refused as unhandled and 1 delivery mint issues",
    /unhandled profile "delivery-mode-reader"/.test(removed) && kept === "issued", { removed, kept });

  await writeRecord(b.servers, b.auth, { version: 1, enabled: true, epoch: 3 });
  const on = await renew(read);
  await readCredentialCells(b.auth, id, on.reads[0]?.jwt, on.issued);
  const before = relay.seen.length;
  const unread = await renew({ recordUnread: true });
  check("D1 renewal, record not read, switched on: it re-signs with 0 plugin stream rows over 0 connections",
    unread.row?.ok === true && holdsRows(unread.issued, b.space, 0) && relay.seen.length === before,
    { row: unread.row, rows: pluginRows(unread.issued, b.space).length, connections: relay.seen.length - before });
  const control = await renew(read);
  check("D1 renewal, record not read, control: the same space read from the broker gives 8 rows",
    control.row?.ok === true && holdsRows(control.issued, b.space, 8), control.row);

  await writeRecord(b.servers, b.auth, { version: 2 });
  const bytes = readFileSync(path);
  const refused = await renew(read);
  await wait(100);
  check("D3 renewal: an unreadable record stops the mint with the named reason and leaves the file's bytes",
    refused.row?.ok === false && /delivery credential not issued/.test(refused.row.error ?? "") && readFileSync(path).equals(bytes), refused.row);
  check("D3 renewal: the 1 read connection of a refused mint is closed",
    refused.reads.length === 1 && !refused.reads[0]!.row.open, refused.reads.length);
  await writeRecord(b.servers, b.auth, { version: 1, enabled: false, epoch: 4 });
  // `iat` has whole seconds, and two re-signs of one nkey within one second can be identical bytes.
  await wait(1100);
  const readable = await renew(read);
  check("D3 renewal, control: with a readable record the same call replaces the file",
    readable.row?.ok === true && !readFileSync(path).equals(bytes), readable.row);
}

/** No broker to dial, then a connection that drops when the read is sent. */
async function readFailureCells(): Promise<void> {
  const b = await startBroker("d-read");
  const cut = await recordingRelay(b.port, "$JS.API.STREAM.MSG.GET.");
  const root = await stageRoot(b.auth);
  const path = join(spaceMaterialDir(root, b.space), DELIVERY_CREDS_KIND);
  writeFileSync(path, await mintCreds(b.auth, newIdentity(), "delivery", { expiresInSeconds: 300 }), { mode: 0o600 });
  const bytes = readFileSync(path);
  const renew = async (servers: string) =>
    (await remintDaemonCreds(root, b.space, undefined, { servers, tls: false })).find((r) => r.file === DELIVERY_CREDS_KIND);
  const kept = (row: Awaited<ReturnType<typeof renew>>) =>
    row?.ok === false && /delivery credential not issued/.test(row.error ?? "") && readFileSync(path).equals(bytes);

  const undialled = await renew(`nats://127.0.0.1:${await pickFreePort()}`);
  check("D3 renewal: a broker that cannot be dialled stops the mint and leaves the file's bytes", kept(undialled), undialled);
  const unread = await renew(cut.servers);
  check("D3 renewal: 1 read that is sent and fails stops the mint and leaves the file's bytes",
    kept(unread) && cut.seen.filter((c) => c.sent.includes("$JS.API.STREAM.MSG.GET.")).length === 1, unread);

  const absent = await renew(b.servers);
  check("D3 renewal, control: with the broker reachable and the record absent the same call writes 0 plugin stream rows",
    absent?.ok === true && !readFileSync(path).equals(bytes) && holdsRows(readFileSync(path, "utf8"), b.space, 0), absent);
}

/** A broker, a root with both daemon credentials, and a `remintDaemonCreds` call that counts what it
 *  touched. `change` runs while the call is suspended. A rejected call is an outcome a check fails on. */
async function recordCalls(label: string) {
  const b = await startBroker(label);
  const relay = await recordingRelay(b.port);
  const root = await stageRoot(b.auth);
  const dir = spaceMaterialDir(root, b.space);
  const path = join(dir, DELIVERY_CREDS_KIND), membership = join(dir, "membership-rw.creds");
  writeFileSync(path, await mintCreds(b.auth, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(membership, await mintCreds(b.auth, newIdentity(), "membership-rw"), { mode: 0o600 });
  const base = workspaceSecretStore(root);
  let gets = 0, puts = 0;
  const store: SecretStore = {
    get: (key) => { gets++; return base.get(key); },
    create: (key, value) => base.create(key, value),
    delete: (key) => base.delete(key),
    put: (key, value) => { puts++; return base.put(key, value); },
  };
  const call = async (record: unknown, change?: () => void) => {
    gets = 0;
    puts = 0;
    const mark = relay.seen.length;
    const pending = remintDaemonCreds(root, b.space, store, record as Parameters<typeof remintDaemonCreds>[3]);
    change?.();
    const results = await pending.catch((e: unknown) => [{ file: "rejected", ok: false, error: String(e) }]);
    return { results, gets, puts, connections: relay.seen.length - mark };
  };
  const refused = (o: Awaited<ReturnType<typeof call>>) =>
    o.results.length === 2 && o.gets === 0 && o.puts === 0 && o.connections === 0 &&
    o.results.every((r) => !r.ok && /record must be exactly/.test(r.error ?? ""));
  const renewed = (o: Awaited<ReturnType<typeof call>>, connections: number) =>
    o.results.length === 2 && o.results.every((r) => r.ok) && o.gets > 0 && o.puts === 2 && o.connections === connections;
  const bytes = () => readFileSync(path, "utf8") + readFileSync(membership, "utf8");
  return { b, relay, path, call, refused, renewed, bytes };
}

/** A refused call reads nothing from the store, so it has no signer to mint with. */
async function recordShapeCells(): Promise<void> {
  const { relay, call, refused, renewed } = await recordCalls("d-shape");
  type Outcome = Awaited<ReturnType<typeof call>>;
  const unread = { recordUnread: true };
  const broker = { servers: relay.servers, tls: false };
  const cases = [
    { name: "recordUnread false", bad: [{ recordUnread: false }], control: unread, connections: 0 },
    { name: "recordUnread inherited", bad: [Object.create(unread)], control: unread, connections: 0 },
    { name: "recordUnread not a boolean", bad: [{ recordUnread: "true" }, { recordUnread: 1 }], control: unread, connections: 0 },
    {
      name: "both shapes, extra keys or no shape",
      bad: [{ ...unread, ...broker }, { ...unread, extra: 1 }, { ...broker, extra: 1 }, { ...broker, tls: "false" },
        { servers: broker.servers }, Object.create(broker), Object.assign(Object.create(unread), broker),
        Object.assign(Object.create(broker), { "servers,tls": true }), {}, undefined],
      control: broker,
      connections: 1,
    },
  ];
  for (const { name, bad, control, connections } of cases) {
    const outcomes: Outcome[] = [];
    for (const record of bad) outcomes.push(await call(record));
    check(`D4 record shape, ${name}: ${bad.length} refused for both files with 0 store reads, 0 writes and 0 connections`,
      outcomes.every(refused), outcomes);
    const accepted = await call(control);
    check(`D4 record shape, ${name}, control: the exact shape re-signs 2 files over ${connections} connections`,
      renewed(accepted, connections), accepted);
  }
}

/** Records that throw when they are read, and records that change while the call is suspended. */
async function recordAccessCells(): Promise<void> {
  const { b, relay, path, call, refused, renewed, bytes } = await recordCalls("d-access");
  await writeRecord(b.servers, b.auth, { version: 1, enabled: true, epoch: 1 });
  const broker = { servers: relay.servers, tls: false };
  const boom = (): never => { throw new Error("the caller's record throws"); };
  const getter = (base: object, name: string, get: () => unknown) => Object.defineProperty({ ...base }, name, { enumerable: true, get });
  const unread = { recordUnread: true };
  const throwing = [
    { name: "a Proxy whose ownKeys throws", bad: new Proxy({ ...broker }, { ownKeys: boom }), control: broker, connections: 1 },
    { name: "a throwing getter on recordUnread", bad: getter({}, "recordUnread", boom), control: unread, connections: 0 },
    { name: "a throwing getter on servers", bad: getter({ tls: false }, "servers", boom), control: broker, connections: 1 },
    { name: "a prototype whose has trap throws", bad: Object.assign(Object.create(new Proxy({}, { has: boom })), broker), control: broker, connections: 1 },
  ];
  for (const { name, bad, control, connections } of throwing) {
    const before = bytes();
    const outcome = await call(bad);
    check(`D4 record access, ${name}: refused for both files with 0 store reads, 0 writes, 0 connections and the last-good bytes`,
      refused(outcome) && bytes() === before, outcome);
    const accepted = await call(control);
    check(`D4 record access, ${name}, control: the plain record re-signs 2 files over ${connections} connections`,
      renewed(accepted, connections), accepted);
  }

  let ran = 0;
  const answer = <T>(value: T): T => { ran++; return value; };
  // Claims the keys of `values` on an empty target, and with `described` their descriptors too.
  const claim = (values: Record<string, unknown>, described: boolean) => new Proxy({}, {
    ownKeys: () => answer(Object.keys(values)),
    get: (_target, key) => answer(values[key as string]),
    ...(described ? {
      getOwnPropertyDescriptor: (_target: object, key: string | symbol) =>
        answer({ configurable: true, enumerable: true, writable: true, value: values[key as string] }),
    } : {}),
  });
  const forged = [
    { name: "a Proxy that claims recordUnread", bad: [claim(unread, false)], control: unread, connections: 0 },
    { name: "a Proxy that claims servers and tls", bad: [claim(broker, false)], control: broker, connections: 1 },
    { name: "a Proxy that claims the keys and their descriptors", bad: [claim(unread, true), claim(broker, true)], control: broker, connections: 1 },
    { name: "a Proxy with no traps", bad: [new Proxy({ ...broker }, {})], control: broker, connections: 1 },
    {
      name: "a getter in place of a value",
      bad: [getter({}, "recordUnread", () => answer(true)), getter({ tls: false }, "servers", () => answer(relay.servers))],
      control: broker,
      connections: 1,
    },
  ];
  for (const { name, bad, control, connections } of forged) {
    const before = bytes();
    ran = 0;
    const outcomes: Awaited<ReturnType<typeof call>>[] = [];
    for (const record of bad) outcomes.push(await call(record));
    check(`D4 record own data, ${name}: ${bad.length} refused for both files with 0 store reads, 0 writes, 0 connections, the last-good bytes and none of its code run`,
      outcomes.every(refused) && bytes() === before && ran === 0, { outcomes, ran });
    const accepted = await call(control);
    check(`D4 record own data, ${name}, control: the plain record re-signs 2 files over ${connections} connections`,
      renewed(accepted, connections), accepted);
  }

  const changes: { name: string; change: (record: Record<string, unknown>) => void }[] = [
    { name: "recordUnread added", change: (record) => { record.recordUnread = true; } },
    { name: "servers replaced", change: (record) => { record.servers = "nats://127.0.0.1:1"; } },
  ];
  for (const { name, change } of changes) {
    const control = await call({ ...broker });
    check(`D4 record change, ${name}, control: unchanged, the call reads once and writes 8 plugin stream rows`,
      renewed(control, 1) && holdsRows(readFileSync(path, "utf8"), b.space, 8), control);
    const record: Record<string, unknown> = { ...broker };
    const changed = await call(record, () => change(record));
    check(`D4 record change, ${name} after the call: the value passed is used, with 1 read and 8 plugin stream rows`,
      renewed(changed, 1) && holdsRows(readFileSync(path, "utf8"), b.space, 8), changed);
  }
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function launcherCells(): Promise<void> {
  const b = await startBroker("d-launch");
  const relay = await recordingRelay(b.port);
  const root = await stageRoot(b.auth);
  writeFileSync(join(spaceMaterialDir(root, b.space), "membership-rw.creds"), await mintCreds(b.auth, newIdentity(), "membership-rw"), { mode: 0o600 });
  const record = canonicalLocalProcessPath(DELIVERY_PIDFILE, { root, space: b.space });
  const recordedPid = () => existsSync(record) ? Number(readFileSync(record, "utf8").trim()) : undefined;
  const stop = async () => {
    const pid = recordedPid();
    if (pid === undefined || !alive(pid)) return;
    process.kill(pid, "SIGTERM");
    if (!await until(() => !alive(pid), 10_000)) throw new Error(`the delivery daemon ${pid} did not stop`);
  };
  cleanups.push(() => { const pid = recordedPid(); if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL"); });
  const cwd = process.cwd(), entry = process.argv[1]!;
  process.chdir(root);
  // The launcher re-execs this entry as the daemon.
  process.argv[1] = cotalJs;
  try {
    const { ensureDelivery } = await import(pathToFileURL(join(repoRoot, "implementations", "cli", "dist", "lib", "delivery-proc.js")).href) as
      { ensureDelivery: (o: { space: string; server: string }) => Promise<{ running: boolean }> };
    const launch = () => ensureDelivery({ space: b.space, server: relay.servers });
    const path = join(root, ".cotal", deliveryCredsKey(b.space, { injected: false, root }));

    for (const state of STATES) {
      if (state.record) await writeRecord(b.servers, b.auth, state.record);
      const mark = relay.seen.length;
      await launch();
      const reads = readConnections(relay.seen, mark);
      const issued = readFileSync(path, "utf8");
      check(`D2 ensureDelivery, ${state.name}: the written credential holds ${state.rows} plugin stream rows`,
        holdsRows(issued, b.space, state.rows), pluginRows(issued, b.space));
      check(`D2 ensureDelivery, ${state.name}: 1 read credential for the same nkey reads only the record and is in no file`,
        reads.length === 1 && reads[0]!.claims.sub === credsClaims(issued).sub && !reads[0]!.row.open &&
        publishesOnlyTheRecordRead(reads[0]!.row.sent, b.space) && shortLivedOnDisk(root) === 0,
        { reads: reads.length, onDisk: shortLivedOnDisk(root) });
      await stop();
    }

    await writeRecord(b.servers, b.auth, { version: 2 });
    const bytes = readFileSync(path);
    const refusal = await launch().then(() => "", (e: Error) => e.message);
    check("D3 ensureDelivery: an unreadable record stops it with the named reason, the file's bytes unchanged and no daemon started",
      /delivery credential not issued/.test(refusal) && readFileSync(path).equals(bytes) && !(recordedPid() !== undefined && alive(recordedPid()!)), refusal);
    await writeRecord(b.servers, b.auth, { version: 1, enabled: false, epoch: 4 });
    const readable = await launch();
    check("D3 ensureDelivery, control: with a readable record the same call replaces the file and starts the daemon",
      readable.running && !readFileSync(path).equals(bytes), readable);
    await stop();
  } finally {
    process.chdir(cwd);
    process.argv[1] = entry;
  }
}

async function upCells(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "cotal-e2e-doc-up-home-"));
  const root = mkdtempSync(join(tmpdir(), "cotal-e2e-doc-up-root-"));
  const configDir = join(home, "xdg");
  let anchor: SmokeSandboxAnchor | undefined;
  const space = `d-up-${randomUUID().slice(0, 8)}`;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
  };
  const cli = (cwd: string, ...args: string[]) => {
    const options = { cwd, env, encoding: "utf8" as const, timeout: 180_000 };
    assertSmokeSandboxDown(anchor, args, options);
    const r = spawnSync(process.execPath, [cotalJs, ...args], options);
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
  const must = (run: { status: number | null; out: string }, what: string) => {
    if (run.status !== 0) throw new Error(`${what} exited ${run.status}: ${run.out.slice(-1500)}`);
  };
  must(cli(home, "space", "create", space, "--root", root, "--json"), "space create");
  anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
  cleanups.push(() => {
    if (cli(root, "down", "--yes", "--json").status !== 0) { console.log(`  ✗ cleanup: down did not stop the stack; its folders stay`); return; }
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const server = `nats://127.0.0.1:${await pickFreePort()}`;
  const path = join(root, ".cotal", deliveryCredsKey(space, { injected: false, root }));
  const stopDelivery = () => must(cli(root, "service", "stop", "stack-delivery", "--space", space, "--yes", "--json"), "service stop stack-delivery");
  const up = () => cli(root, "up", "--no-manager", "--json");
  must(cli(root, "up", "--server", server, "--no-manager", "--json"), "the first up");
  const auth = (await getSpaceAuth(workspaceSecretStore(root), space))!;

  for (const state of STATES) {
    if (state.record) {
      stopDelivery();
      await writeRecord(server, auth, state.record);
      must(up(), `up, ${state.name}`);
    }
    const issued = readFileSync(path, "utf8");
    check(`D2 cotal up, ${state.name}: the written credential holds ${state.rows} plugin stream rows and no 60 s credential is in the root`,
      holdsRows(issued, space, state.rows) && shortLivedOnDisk(root) === 0, pluginRows(issued, space));
  }

  stopDelivery();
  await writeRecord(server, auth, { version: 2 });
  const bytes = readFileSync(path);
  const refused = up();
  check("D3 cotal up: an unreadable record stops it with the named reason and leaves the file's bytes",
    refused.status !== 0 && refused.out.includes("delivery credential not issued") && readFileSync(path).equals(bytes),
    { status: refused.status, out: refused.out.slice(-800) });
  await writeRecord(server, auth, { version: 1, enabled: false, epoch: 4 });
  const readable = up();
  check("D3 cotal up, control: with a readable record the same command replaces the file",
    readable.status === 0 && !readFileSync(path).equals(bytes), { status: readable.status, out: readable.out.slice(-800) });
}

try {
  const { servers, space, auth, dir } = await startBroker("e2e-doc");
  const rogue = await createSpaceAuth(space);
  const obs = await mintMembershipObserverCreds(auth, newIdentity());
  const evictor = await mintConnectionEvictorCreds(auth, newIdentity());

  // The CONNECTOR SEED STORE lives under `globalConfigDir()`, so it is the operator's real
  // `~/.config/cotal` unless XDG_CONFIG_HOME says otherwise. Every `cotal` command here — the
  // delivery daemon and each `doctor auth` — runs the seed reconcile, which REFUSES outright when
  // the store's generation is newer than the binary being run. On a box whose store was stamped by
  // a later release than the tip under test, three cells red with "this cotal X is older than the
  // seed store's generation Y", which looks exactly like a behaviour red and is not one. Isolated,
  // the suite grades the code and nothing else.
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");
  mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
  process.env.COTAL_HOME = join(dir, "cotal-home");
  // The daemon `ensureDelivery` starts from this process inherits it.
  process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

  const root = mkdtempSync(join(tmpdir(), "cotal-e2e-doc-root-"));
  mkdirSync(join(root, ".cotal", "auth"), { recursive: true });
  saveSpaceAuth(authDir(root), auth);
  const dlvId = newIdentity();
  // A POST-P7 root: all five kinds are staged in this space's segment, which is where a real `up`
  // leaves them. Flat would be a PRE-P7 root, and this suite must not be one — `remintDaemonCreds`
  // is the renewal owner and deliberately does NOT migrate (`segmentedKey`, not the resolvers), so a
  // flat staging would make every leg here `skipped: "missing-file"` and the adoption cells would
  // grade a renewal that never happened. Migration itself is covered where it belongs, on the boot
  // path, by `sys-rotation-e2e.smoke.ts`.
  const spaceDir = spaceMaterialDir(root, space);
  mkdirSync(spaceDir, { recursive: true, mode: 0o700 });
  const deliveryCredsPath = join(spaceDir, "delivery.creds");
  writeFileSync(deliveryCredsPath, await mintCreds(auth, dlvId, "delivery", { expiresInSeconds: 300 }), { mode: 0o600 });
  writeFileSync(join(spaceDir, "membership-rw.creds"), await mintCreds(auth, newIdentity(), "membership-rw", { expiresInSeconds: 600 }), { mode: 0o600 });
  writeFileSync(join(spaceDir, "membership-observer.creds"), obs, { mode: 0o600 });
  writeFileSync(join(spaceDir, "connection-evictor.creds"), evictor, { mode: 0o600 });
  writeFileSync(join(spaceDir, "membership.json"), JSON.stringify({ accountId: auth.account.pub }), { mode: 0o600 });

  let out = "";
  const daemon = spawn(process.execPath, [cotalJs, "deliver", "--space", space, "--server", servers, "--creds", deliveryCredsPath], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" },
  });
  daemon.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
  daemon.stderr!.on("data", (d: Buffer) => { out += d.toString(); });
  cleanups.push(() => { daemon.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); });
  check("real delivery daemon boots", await until(() => out.includes("delivery daemon up"), 15_000), out.slice(-300));
  check("membership feed starts from the staged root", await until(() => out.includes("membership feed up"), 8_000), out.slice(-300));

  const supId = newIdentity();
  const ep = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, supId, "supervisor"), card: { id: supId.id, name: "sup", kind: "endpoint" }, consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  ep.on("error", () => {});
  await ep.start();
  cleanups.push(() => { void ep.stop?.(); });

  // HAPPY
  const results = await remintDaemonCreds(root, space, undefined, { servers, tls: false });
  const expected: { delivery?: string; membership?: string } = {};
  for (const r of results.filter((x) => x.ok)) { if (r.file === DELIVERY_CREDS_KIND && r.fingerprint) expected.delivery = r.fingerprint; else if (r.fingerprint) expected.membership = r.fingerprint; }
  const okReply = await adminReq(ep, "reloadCreds", { expected });
  writeRenewalRecord(root, space, { ts: new Date().toISOString(), owner: "manager", results, adoption: okReply.ok ? { ok: true, detail: okReply.data } : { ok: false, error: okReply.error, detail: okReply.data } });
  const okData = okReply.data as { delivery?: { brokerAccepted?: unknown }; membership?: { brokerAccepted?: unknown } };
  check("real daemon broker-ACCEPTED the trusted delivery re-sign", okReply.ok === true && okData?.delivery?.brokerAccepted !== undefined, JSON.stringify(okReply).slice(0, 300));
  check("real daemon broker-ACCEPTED the trusted membership re-sign", okData?.membership?.brokerAccepted !== undefined, JSON.stringify(okReply).slice(0, 300));
  const dHappy = runDoctor(root);
  check("`cotal doctor auth` BINARY exits 0 on the broker-accepted renewal", dHappy.code === 0, `code=${dHappy.code} ${dHappy.out.slice(-200)}`);
  check("`cotal doctor auth` renders the recorded broker acceptance (not a false 'daemon adopted')", /Broker acceptance at that pass:\s+recorded-acceptance/.test(dHappy.out) && !/\bdaemon adopted\b/.test(dHappy.out), dHappy.out.slice(-300));

  // REFUSED (the original false-green, now caught)
  const rogueCred = await mintCreds(rogue, dlvId, "delivery", { expiresInSeconds: 300 });
  writeFileSync(deliveryCredsPath, rogueCred, { mode: 0o600 });
  const refusedReply = await adminReq(ep, "reloadCreds", { expected: { delivery: credsFingerprint(rogueCred) } });
  writeRenewalRecord(root, space, { ts: new Date().toISOString(), owner: "manager", results: [{ file: DELIVERY_CREDS_KIND, ok: true }], adoption: refusedReply.ok ? { ok: true, detail: refusedReply.data } : { ok: false, error: refusedReply.error, detail: refusedReply.data } });
  check("real daemon REFUSED the rogue re-sign (reply ok:false, no brokerAccepted)", refusedReply.ok === false && (refusedReply.data as { delivery?: { brokerAccepted?: unknown } })?.delivery?.brokerAccepted === undefined, JSON.stringify(refusedReply).slice(0, 300));
  const dRefused = runDoctor(root);
  check("`cotal doctor auth` BINARY exits 5 on the broker-refused renewal (no false green)", dRefused.code === 5, `code=${dRefused.code} ${dRefused.out.slice(-250)}`);
  check("`cotal doctor auth` names the refusal, not auth: healthy", /refused by the broker|not broker-accepted/.test(dRefused.out) && !/auth: healthy/.test(dRefused.out), dRefused.out.slice(-300));

  const dFix = runDoctor(root, true);
  check("`cotal doctor auth --fix` does NOT erase the refusal to green (still exit 5)", dFix.code === 5, `code=${dFix.code} ${dFix.out.slice(-250)}`);

  await renewalCells();
  await readFailureCells();
  await recordShapeCells();
  await recordAccessCells();
  await launcherCells();
  await upCells();

  console.log(`\n${fail ? "✗" : "✓"} E2E DOCTOR-BINARY ${pass}/${pass + fail}`);
} finally {
  for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } }
  await wait(300);
}
process.exit(fail ? 1 : 0);
