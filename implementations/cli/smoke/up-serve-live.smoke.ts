/** The files endpoint of a new space, and `cotal up --serve`, through the real CLI (A1, E9). A bare `cotal up` of a
 * new space serves files. `--serve none` switches them off, also for the start after `cotal down`, and a running
 * daemon refuses it. A root that cannot serve them starts without and says why. The shipped path, not a harness that
 * calls the bootstrap directly: the launcher passes `--serve` to the daemon it starts, registers the
 * endpoint from the root's signer once the daemon answers, and reports success only after the daemon
 * proves it bound. The decision is recorded on the mesh entry, so a relaunch without the flag keeps
 * serving: a bare `cotal up` after the daemon was killed starts a new one with `--serve artifacts` and
 * binds it again at a later epoch. A start over a daemon that serves files never cuts it: it leaves the registration alone,
 * and renews a credential past half its life while files are being sent. Its broker revocations do not pile up: once a superseded serve key's one
 * JWT has expired, the next takeover prunes its entry and does not add it back. On a root that retained no system
 * seed nothing can end the request credential issued before, so the same bare up refuses to register it, names
 * the rotation, and leaves the rest of the mesh up; after that rotation it is served again. On a prepared root the controller-owned stack takes the same flag:
 * its delivery member's saved definition carries it, and up returns only after the endpoint bound. What an earlier start
 * served because nobody chose does not become a choice there: a later start that cannot serve files goes on without them.
 *
 * On a mesh that is already up, another set than the running daemon serves is refused, with the restart named.
 *
 * Also refused before anything starts: an unknown endpoint name, `--serve` with `--open`, and `--serve`
 * with `-f`.
 *
 * Uses a private home and root on an allocated loopback port, starts no agents (`--no-manager`), and
 * retains the sandbox and logs. Needs nats-server on PATH. Run: pnpm smoke:up-serve:live */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  accountRevocations, ARTIFACT_CHUNK_MAX, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, DEV_OWNER, isReachable, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, putArtifact,
  type SecretStore,
} from "@cotal-ai/core";
import {
  bootstrapDaemonEndpoint, canonicalLocalProcessPath, DAEMON_ENDPOINT_BOOTSTRAPS, DAEMON_ENDPOINT_INSTANCE_KIND, DAEMON_ENDPOINT_REQUEST_CREDS_KIND, DAEMON_ENDPOINT_SERVE_CREDS_KIND, daemonEndpointKey, DELIVERY_PIDFILE, ensureDaemonEndpoint, findMesh, getSpaceAuth, parsePid, readProcessCommand, recordMesh, renewDaemonEndpoint, REVOCATION_PRUNE_MARGIN_SEC, SERVE_CHOICE_RECORD, singleUseKeyKey, systemSigningSeedKey, workspaceSecretStore,
} from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { servedOrWithout } from "../src/lib/delivery-proc.js";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";

const EXPECTED = 33;
const wt = resolve(import.meta.dirname, "../../..");
const cliEntry = join(wt, "bin/cotal.ts");
const tsx = import.meta.resolve("tsx");
const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-up-serve-")));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let passed = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  assert.ok(ok, `${name}${detail === undefined ? "" : `\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

const home = join(base, "home"), mesh = join(base, "mesh");
for (const p of [home, mesh, join(mesh, ".cotal"), join(home, "xdg"), join(home, "runtime"), join(home, "machine")]) mkdirSync(p, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const port = await freePort();
assert.notEqual(port, 4222);
const space = "up-serve";
const server = `nats://127.0.0.1:${port}`;
const env = { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "machine"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
// The registry this process reads (`findMesh`) is the sandbox's, not the caller's.
process.env.COTAL_HOME = env.COTAL_HOME;
const logs: Record<string, { code: number | null; out: string; err: string }> = {};
const cli = async (name: string, args: string[], ms = 120_000) => (logs[name] = await foregroundCliProbe(cliEntry, tsx, mesh, env, args, ms));
const daemonPid = () => parsePid(readFileSync(canonicalLocalProcessPath(DELIVERY_PIDFILE, { root: mesh, space }), "utf8"));
const daemonArgv = (pid: number) => { const c = readProcessCommand(pid); return c.kind === "command" ? c.command : `(${c.kind})`; };

/** Ask the running daemon what it serves, on a scoped evictor credential minted from the root's signer. */
type ServeState = { bound?: boolean; state?: { epoch: number; instanceId: string; credentialFingerprint: string } };
async function serveState(root = mesh, sp = space, srv = server): Promise<ServeState> {
  const auth = (await getSpaceAuth(workspaceSecretStore(root), sp))!;
  const id = newIdentity();
  const ep = new CotalEndpoint({ space: sp, servers: srv, creds: await mintCreds(auth, id, "endpoint-evictor", { expiresInSeconds: 120 }),
    card: { id: id.id, name: "up-serve-probe", kind: "endpoint" }, channels: [], consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  ep.on("error", () => {});
  try {
    await ep.start();
    const r = await ep.requestDeliveryAdmin("serveState", { endpoint: ARTIFACTS_ENDPOINT }, 10_000);
    return r.ok ? r.data as ServeState : {};
  } finally { await ep.stop().catch(() => {}); }
}

console.log(`up-serve retained evidence: ${base}`);
const ctlRoot = join(base, "controller"), ctlSpace = "up-serve-ctl";
mkdirSync(ctlRoot, { recursive: true, mode: 0o700 });
const ctlSandbox = recordSmokeSandbox({ root: ctlRoot, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const ctlPort = await freePort();
const ctlServer = `nats://127.0.0.1:${ctlPort}`;
let started = false, ctlStarted = false;
try {
  // ---- refused before anything starts ----
  const unknown = await cli("unknown", ["up", "--server", server, "--space", space, "--no-manager", "--serve", "nothing"], 30_000);
  check("an unknown endpoint name is refused, naming the ones the daemon serves, and nothing starts",
    unknown.code !== 0 && /--serve nothing: the delivery daemon serves only artifacts/.test(unknown.err) && findMesh(space) === undefined, unknown.err);
  const open = await cli("open", ["up", "--server", server, "--space", space, "--no-manager", "--open", "--serve", "artifacts"], 30_000);
  check("--serve with --open is refused, since an open mesh runs no delivery daemon",
    open.code !== 0 && /open mesh \(--open\) runs none/.test(open.err) && findMesh(space) === undefined, open.err);
  writeFileSync(join(mesh, "cotal.yaml"), "space: up-serve\n", { mode: 0o600 });
  const manifest = await cli("manifest", ["up", "-f", "cotal.yaml", "--serve", "artifacts"], 30_000);
  check("--serve with -f is refused, since a manifest launch does not take it",
    manifest.code !== 0 && /--serve cannot be combined with --file/.test(manifest.err) && findMesh(space) === undefined, manifest.err);

  const down = async (name: string) => {
    assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
    await cli(name, ["down", "--yes"], 60_000);
    started = false;
  };

  // ---- nobody chose: a new space serves files ----
  const fresh = await cli("fresh", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  started = true;
  const files = await serveState();
  check("a new space serves files without a flag, bound before up returns, and its record keeps that",
    fresh.code === 0 && files.bound === true && /--serve artifacts/.test(daemonArgv(daemonPid()!)) && JSON.stringify(findMesh(space)?.serve) === JSON.stringify(["artifacts"]), { err: fresh.err, files, mesh: findMesh(space) });
  const stop = await cli("stop", ["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "none"], 60_000);
  check("--serve none on a running mesh that serves files is refused and names the restart; files stay on",
    stop.code !== 0 && /can't change --serve/.test(stop.err) && /cotal up --serve none/.test(stop.err) && (await serveState()).bound === true, stop.err);
  await down("downFresh");

  // ---- switched off ----
  const plain = await cli("plain", ["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "none"], 180_000);
  started = true;
  check("--serve none starts the space without files, says nothing about them, and its record keeps that",
    plain.code === 0 && (await serveState()).bound !== true && !/--serve /.test(daemonArgv(daemonPid()!)) && !/without files/.test(plain.err) && JSON.stringify(findMesh(space)?.serve) === "[]", { err: plain.err, mesh: findMesh(space) });
  const late = await cli("late", ["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 180_000);
  check("--serve artifacts on a running mesh that serves none is refused and names the restart; the mesh keeps running without files",
    late.code !== 0 && /can't change --serve/.test(late.err) && /cotal up --serve artifacts/.test(late.err) && await isReachable(server) && (await serveState()).bound !== true && JSON.stringify(findMesh(space)?.serve) === "[]", { late: late.err, code: late.code });
  await down("downOff");
  const stillOff = await cli("stillOff", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  started = true;
  check("after cotal down a later bare up keeps them off", stillOff.code === 0 && (await serveState()).bound !== true && JSON.stringify(findMesh(space)?.serve) === "[]", { err: stillOff.err, mesh: findMesh(space) });
  await down("downStillOff");

  // ---- the shipped start: daemon launched with --serve, endpoint registered and bound ----
  const up = await cli("up", ["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 180_000);
  started = true;
  check("cotal up --serve artifacts succeeds and says the daemon bound it", up.code === 0 && /artifacts: registered, bound by the delivery daemon at epoch \d+, ready/.test(up.err), up.err);
  const first = await serveState();
  check("the daemon reports artifacts bound", first.bound === true && typeof first.state?.epoch === "number", first);
  const pid1 = daemonPid()!;
  check("the daemon process was launched with --serve artifacts", /--serve artifacts/.test(daemonArgv(pid1)), daemonArgv(pid1));
  check("the mesh record keeps the decision", JSON.stringify(findMesh(space)?.serve) === JSON.stringify(["artifacts"]), findMesh(space));

  // ---- a relaunch without the flag keeps serving ----
  process.kill(pid1, "SIGKILL");
  for (let i = 0; i < 100 && alive(pid1); i++) await wait(50);
  const again = await cli("refresh", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  const pid2 = daemonPid()!;
  check("a bare cotal up after the daemon died starts a new one with --serve artifacts, from the record",
    again.code === 0 && pid2 !== pid1 && alive(pid2) && /--serve artifacts/.test(daemonArgv(pid2)), { err: again.err, argv: daemonArgv(pid2) });
  const second = await serveState();
  check("the new daemon re-registers artifacts as a takeover and binds it at a later epoch",
    second.bound === true && second.state!.epoch > first.state!.epoch && second.state!.instanceId === first.state!.instanceId, { first, second });
  check("the record still keeps the decision after the bare up", JSON.stringify(findMesh(space)?.serve) === JSON.stringify(["artifacts"]), findMesh(space));
  const untouched = await cli("untouched", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000), stillSecond = await serveState();
  check("a bare cotal up over a daemon that serves files leaves its registration alone",
    untouched.code === 0 && /artifacts: the running delivery daemon already serves it/.test(untouched.err) && stillSecond.bound === true && stillSecond.state!.epoch === second.state!.epoch, { err: untouched.err, stillSecond });

  // ---- a repeated start, 13 hours later: the credential is past half its life ----
  const store = workspaceSecretStore(mesh);
  const revokedNow = async () => accountRevocations((await getSpaceAuth(store, space))!.account.jwt);
  const trust = (await getSpaceAuth(store, space))!;
  const said13h: string[] = [];
  const target = { auth: trust, servers: server, space, store, log: (line: string) => { said13h.push(line); } };
  const files13h = DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!(), in13h = () => Date.now() + 13 * 3_600_000;
  const provisionerId = newIdentity(), senderId = newIdentity(), uid = mintLifecycleUid(), who = { owner: DEV_OWNER, actor: "sender" }, reads = ["work.files"];
  const provisioner = new CotalEndpoint({ space, servers: server, creds: await mintCreds(trust, provisionerId, "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  const sender = new CotalEndpoint({ space, servers: server, lifecycleUid: uid, channels: [], allowSubscribe: reads, watchChannels: false, watchPresence: false, registerPresence: false,
    creds: await mintCreds(trust, senderId, "agent", { principal: who, lifecycleUid: uid, allowSubscribe: reads, allowPublish: reads, capabilities: [ARTIFACTS_CAPABILITY] }),
    card: { id: senderId.id, ...who, name: who.actor, kind: "agent" } });
  try {
    for (const ep of [provisioner, sender]) ep.on("error", () => {});
    await provisioner.start();
    await provisionAgentDurables(provisioner, { ...who, lifecycleUid: uid }, { subscribe: [], allowSubscribe: reads });
    await sender.start();
    /** Upload one file whose second half waits for `step`, and small files one after another while `step` runs. */
    const sendAcross = async (step: () => Promise<void>) => {
      const body = randomBytes(3 * ARTIFACT_CHUNK_MAX), meta = { name: "a.bin", mediaType: "application/octet-stream" };
      let running: Promise<void> | undefined, over = false, small = 0;
      const sent = await putArtifact(sender, { size: body.length, read: async (offset, length) => {
        // The first read is the whole file, for its digest. A later offset is the upload itself.
        if (offset > 0 && running === undefined) {
          running = step().finally(() => { over = true; });
          running.catch(() => {});
          while (!over) { assert.equal((await putArtifact(sender, randomBytes(64), meta)).size, 64); small++; await wait(20); }
          await running;
        }
        return body.subarray(offset, offset + length);
      } }, meta);
      return { whole: sent.digest === `sha256:${createHash("sha256").update(body).digest("hex")}`, small };
    };
    const revokedBefore = Object.keys(await revokedNow()).sort();
    const renewedAcross = await sendAcross(() => ensureDaemonEndpoint(target, files13h, in13h));
    const renewed = await serveState(), revokedAfter = Object.keys(await revokedNow()).sort();
    check("a start 13 hours later renews the credential at the same epoch, revokes no key, and every upload across it finishes",
      renewed.bound === true && renewed.state!.epoch === second.state!.epoch && renewed.state!.credentialFingerprint !== stillSecond.state!.credentialFingerprint
        && JSON.stringify(revokedAfter) === JSON.stringify(revokedBefore) && renewedAcross.whole && renewedAcross.small > 0, { renewedAcross, renewed, stillSecond, revokedBefore, revokedAfter, said13h });
    // The first thing a renewal stores after its mint is the request reader's credential.
    const refusedKey = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_REQUEST_CREDS_KIND);
    const storeWith = (put: SecretStore["put"]): SecretStore => ({ ...(store.identity ? { identity: store.identity } : {}), get: (k) => store.get(k), create: (k, v) => store.create(k, v), delete: (k) => store.delete(k), put });
    const refusing = storeWith(async (k, v) => { if (k === refusedKey) throw new Error("the store refused"); await store.put(k, v); });
    said13h.length = 0;
    await ensureDaemonEndpoint({ ...target, store: refusing }, files13h, in13h);
    const kept13h = await serveState();
    check("when that renewal fails, the start says why and leaves the daemon serving on the credential it has",
      kept13h.bound === true && kept13h.state!.epoch === renewed.state!.epoch && kept13h.state!.credentialFingerprint === renewed.state!.credentialFingerprint
        && said13h.some((line) => /^! artifacts: its credential was not renewed \(the store refused\)\. The running delivery daemon serves it until /.test(line)) && !said13h.some((line) => /registered/.test(line)), { kept13h, renewed, said13h });
    // The manager renews at half life too, so its pass and a repeated start can meet.
    const overtaken = storeWith(async (k, v) => {
      if (k === refusedKey) { await renewDaemonEndpoint(target, files13h); throw new Error("the store refused"); }
      await store.put(k, v);
    });
    said13h.length = 0;
    await ensureDaemonEndpoint({ ...target, store: overtaken }, files13h, in13h);
    const other = await serveState();
    check("when another renewal finished while this one failed, the start leaves the newer credential serving, at the same epoch and with no key revoked",
      other.bound === true && other.state!.epoch === renewed.state!.epoch && other.state!.credentialFingerprint !== kept13h.state!.credentialFingerprint
        && JSON.stringify(Object.keys(await revokedNow()).sort()) === JSON.stringify(revokedAfter)
        && said13h.some((line) => /^• artifacts: this renewal did not finish \(the store refused\), and the running delivery daemon already serves a newer credential$/.test(line)), { other, kept13h, said13h });
    // Its new credential is stored for two seconds before the daemon is asked to take it.
    let storedNow!: () => void;
    const stored = new Promise<void>((r) => { storedNow = r; }), servedKey = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_SERVE_CREDS_KIND);
    const slow = storeWith(async (k, v) => { await store.put(k, v); if (k === servedKey) { storedNow(); await wait(2_000); } });
    const renewing = renewDaemonEndpoint({ ...target, store: slow }, files13h);
    await Promise.race([stored, renewing]);
    said13h.length = 0;
    await Promise.all([ensureDaemonEndpoint(target, files13h), renewing]);
    const settled = await serveState();
    check("a start in the middle of another renewal waits for it, and registers nothing",
      settled.bound === true && settled.state!.epoch === renewed.state!.epoch && settled.state!.credentialFingerprint !== other.state!.credentialFingerprint
        && JSON.stringify(Object.keys(await revokedNow()).sort()) === JSON.stringify(revokedAfter)
        && said13h.includes("• artifacts: the running delivery daemon already serves it"), { settled, other, said13h });
    await bootstrapDaemonEndpoint(target, files13h);
    const registered = await serveState(), revokedByIt = Object.keys(await revokedNow()).filter((k) => !revokedAfter.includes(k));
    check("control: registering it again in the same place moves the epoch and revokes the key it was served on",
      registered.bound === true && registered.state!.epoch > renewed.state!.epoch && revokedByIt.length > 0, { registered, renewed, revokedByIt });
  } finally {
    for (const ep of [sender, provisioner]) await ep.stop().catch(() => {});
  }

  // ---- a takeover's revocations do not pile up: a spent serve key's entry is pruned, never re-added ----
  // The daemon records each serve key it mints, which signs one JWT. Moving those records' expiry into the
  // past stands in for the time it takes them to expire.
  const firstRevoked = Object.keys(await revokedNow());
  const records = await Promise.all(firstRevoked.map(async (k) => store.get(singleUseKeyKey(space, k))));
  check("the first takeover revoked the superseded serve key, which the daemon recorded as single-use",
    firstRevoked.length > 0 && records.every((r) => r !== undefined && Number.isSafeInteger((JSON.parse(r) as { exp: number }).exp)), { firstRevoked, records });
  for (const k of firstRevoked) await store.put(singleUseKeyKey(space, k), JSON.stringify({ v: 1, exp: Math.floor(Date.now() / 1000) - REVOCATION_PRUNE_MARGIN_SEC - 60 }));
  const pid2a = daemonPid()!;
  process.kill(pid2a, "SIGKILL");
  for (let i = 0; i < 100 && alive(pid2a); i++) await wait(50);
  const spentUp = await cli("spent", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  const afterSpent = await serveState();
  const nowRevoked = await revokedNow();
  check("a later takeover prunes the spent entries, does not add them back, revokes the newly superseded key, and binds at a later epoch",
    spentUp.code === 0 && afterSpent.bound === true && afterSpent.state!.epoch > second.state!.epoch
      && firstRevoked.every((k) => nowRevoked[k] === undefined) && Object.keys(nowRevoked).length > 0, { err: spentUp.err, firstRevoked, nowRevoked, afterSpent });

  // ---- a root created before system seeds were retained ----
  // Without a retained seed nothing can sign the claim that ends the earlier request credential (SPEC 13.2), so
  // the takeover is refused before it replaces anything, with the rotation open to this one-space root.
  await workspaceSecretStore(mesh).delete(systemSigningSeedKey(space));
  const pid2b = daemonPid()!;
  process.kill(pid2b, "SIGKILL");
  for (let i = 0; i < 100 && alive(pid2b); i++) await wait(50);
  const unseeded = await cli("unseeded", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  const third = await serveState();
  const said = `${unseeded.out}\n${unseeded.err}`;
  check("on a root that retained no system seed a bare up does not register artifacts, names the rotation, and leaves the mesh up",
    unseeded.code !== 0 && third.bound !== true && alive(daemonPid()!) && await isReachable(server)
      && /cannot end the request credentials issued before, so the endpoint is not registered: no space of this root retained/.test(said) && /`cotal down`, then `cotal up --rotate-sys`/.test(said),
    { code: unseeded.code, err: unseeded.err, third });
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  logs.downUnseeded = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["down", "--yes"], 60_000);
  started = false;
  const rotated = await cli("rotated", ["up", "--detach", "--server", server, "--space", space, "--no-manager", "--rotate-sys", "--serve", "artifacts"], 180_000);
  started = true;
  const fourth = await serveState();
  check("after that rotation artifacts is served again, at a later epoch", rotated.code === 0 && fourth.bound === true && fourth.state!.epoch > afterSpent.state!.epoch, { err: rotated.err, fourth });
  const lastServed = findMesh(space)!;
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  logs.downLegacy = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["down", "--yes"], 60_000);
  started = false;

  // ---- nobody chose, on a root that retained no system seed: messages come up, files do not ----
  // The entry is what a computer leaves that went off without `cotal down`: an earlier start served files, which is no choice.
  rmSync(canonicalLocalProcessPath(SERVE_CHOICE_RECORD, { root: mesh, space }));
  recordMesh({ ...lastServed, serve: ["artifacts"] });
  await workspaceSecretStore(mesh).delete(systemSigningSeedKey(space));
  const without = await cli("without", ["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  started = true;
  check("a root that retained no system seed starts without files, says why and how to get them, and succeeds",
    without.code === 0 && (await serveState()).bound !== true && /runs without files: .*kept no system signing seed/.test(without.err) && /cotal up --rotate-sys --serve artifacts/.test(without.err) && findMesh(space)?.serve === undefined, { code: without.code, err: without.err, mesh: findMesh(space) });

  // ---- the registration itself fails: only a start that nobody asked to serve goes on ----
  const running = findMesh(space)!;
  const broken = async () => { throw new Error("the store refused"); };
  recordMesh({ ...running, serve: ["artifacts"] });
  await assert.rejects(servedOrWithout(space, false, broken), /the store refused/);
  check("a failed registration ends a start that was asked to serve, and the mesh keeps the choice", findMesh(space)?.serve?.[0] === "artifacts");
  const printed: string[] = [], print = console.error;
  console.error = (line: string) => { printed.push(line); };
  try { await servedOrWithout(space, true, broken); } finally { console.error = print; }
  check("a failed registration nobody asked for leaves the start running without files, says why, and the next start tries again",
    printed.length === 1 && printed[0] === `! space "${space}" runs without files: the store refused. Messages and agents work as before.` && findMesh(space)?.serve === undefined && findMesh(space)?.server === running.server, printed);
  await down("downWithout");

  // ---- the controller-owned route: a prepared root starts as exact controller members ----
  const prepared = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["space", "create", ctlSpace, "--root", ctlRoot], 60_000);
  logs.prepared = prepared;
  assert.equal(prepared.code, 0, prepared.err);
  const ctlUp = logs.ctlUp = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["up", "--detach", "--no-manager", "--server", ctlServer, "--space", ctlSpace], 180_000);
  ctlStarted = true;
  const ctlState = await serveState(ctlRoot, ctlSpace, ctlServer);
  check("on a controller-owned root, a bare cotal up starts the delivery member serving files, bound before up returns",
    ctlUp.code === 0 && existsSync(join(ctlRoot, ".cotal", "stack-controller.json")) && ctlState.bound === true, { err: ctlUp.err, ctlState });
  const ctlAgain = logs.ctlAgain = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["up", "--detach", "--no-manager", "--server", ctlServer, "--space", ctlSpace], 180_000);
  const ctlStill = await serveState(ctlRoot, ctlSpace, ctlServer);
  check("and so does a second cotal up on that root", ctlAgain.code === 0 && /artifacts: the running delivery daemon already serves it/.test(ctlAgain.err)
    && ctlStill.bound === true && ctlStill.state!.epoch === ctlState.state!.epoch, { err: ctlAgain.err, ctlStill });
  const deliveryDefinition = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["service", "show", "stack-delivery", "--space", ctlSpace, "--json"], 30_000);
  const ctlPid = parsePid(readFileSync(canonicalLocalProcessPath(DELIVERY_PIDFILE, { root: ctlRoot, space: ctlSpace }), "utf8"));
  // `service show` reports options by count, never by value; the running member's argv is the evidence.
  check("the delivery member's saved definition carries the decision, and its process runs with --serve artifacts",
    deliveryDefinition.code === 0 && /"optionCount":4/.test(deliveryDefinition.out) && ctlPid !== undefined && /__service-delivery .*--serve artifacts/.test(daemonArgv(ctlPid)),
    { show: deliveryDefinition.out.slice(0, 800), argv: ctlPid === undefined ? "(no pid)" : daemonArgv(ctlPid) });

  // ---- nobody chose there either, and files cannot be registered: a damaged entry stands in for any such cause ----
  assertSmokeSandboxDown(ctlSandbox, ["down", "--yes"], { cwd: ctlRoot, env });
  logs.ctlStop = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["down", "--yes"], 60_000);
  const ctlStore = workspaceSecretStore(ctlRoot), instanceKey = daemonEndpointKey(ctlSpace, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_INSTANCE_KIND);
  const instance = (await ctlStore.get(instanceKey))!;
  await ctlStore.put(instanceKey, "not an instance id");
  const ctlUpAgain = (name: string) => foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["up", "--detach", "--no-manager", "--server", ctlServer, "--space", ctlSpace], 180_000).then((r) => (logs[name] = r));
  const ctlOff = await ctlUpAgain("ctlOff");
  const ctlUnserved = await serveState(ctlRoot, ctlSpace, ctlServer);
  check("a later start of that root that cannot serve files goes on without them and says why, since what an earlier start served is no choice",
    ctlOff.code === 0 && /runs without files: /.test(ctlOff.err) && ctlUnserved.bound !== true && await isReachable(ctlServer)
      && !existsSync(canonicalLocalProcessPath(SERVE_CHOICE_RECORD, { root: ctlRoot, space: ctlSpace })), { code: ctlOff.code, err: ctlOff.err, ctlUnserved });
  const ctlStillOff = await ctlUpAgain("ctlStillOff");
  await ctlStore.put(instanceKey, instance);
  const ctlOn = await ctlUpAgain("ctlOn");
  const ctlServed = await serveState(ctlRoot, ctlSpace, ctlServer);
  check("a cotal up over that running stack tries again: it says the same while the cause lasts, and serves files once it is gone",
    ctlStillOff.code === 0 && /runs without files: /.test(ctlStillOff.err) && ctlOn.code === 0 && ctlServed.bound === true, { stillOff: { code: ctlStillOff.code, err: ctlStillOff.err }, on: { code: ctlOn.code, err: ctlOn.err }, ctlServed });
} finally {
  try {
    if (started) {
      assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
      logs.down = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["down", "--yes"], 60_000);
    }
    if (ctlStarted) {
      assertSmokeSandboxDown(ctlSandbox, ["down", "--yes"], { cwd: ctlRoot, env });
      logs.ctlDown = await foregroundCliProbe(cliEntry, tsx, ctlRoot, env, ["down", "--yes"], 60_000);
    }
  } finally {
    for (const [name, log] of Object.entries(logs)) writeFileSync(join(base, `${name}.json`), JSON.stringify(log), { mode: 0o600 });
  }
}
if (passed !== EXPECTED) throw new Error(`expected ${EXPECTED} cells, ran ${passed}`);
console.log(`up-serve: ${passed} passed, 0 failed`);
emitSentinel({ cells: passed, passed, failed: 0 });
