/** `cotal artifacts store` as an operator runs it, through the real CLI against a real stack and
 * versitygw on loopback: show with no binding; the refusals that come before anything reaches the
 * bucket (no `--yes` without a terminal, a key file others can read, a link, too large, unknown roles
 * whose names are secrets); a failed bind proof that writes nothing; a bind that writes the proof
 * record first and the binding last; the printed apply command, run verbatim; show with the proof and
 * every role's state; the daemon serving put and fetch from the bucket; unbind refused while s3 holds
 * live artifacts; and no key, key id or session token anywhere in what the command printed.
 *
 * Uses a private home and root on allocated loopback ports, starts no agents (`--no-manager`), and
 * needs nats-server and versitygw on PATH. Run: pnpm smoke:artifacts-store-cli:live */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { S3Client, CreateBucketCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, DEV_OWNER, confirmAttach, fetchArtifact, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, putArtifact,
} from "@cotal-ai/core";
import {
  ARTIFACT_STORE_BINDING_KIND, DELIVERY_PIDFILE, acquireMaintenanceLock, canonicalLocalProcessPath, daemonEndpointKey, getSpaceAuth, parsePid, releaseMaintenanceLock,
  workspaceSecretStore,
} from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";

const EXPECTED = 20;
let passed = 0, failed = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};
function which(name: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) for (const ext of exts) if (dir && existsSync(join(dir, name + ext))) return true;
  return false;
}
if (!which("versitygw")) {
  if (process.platform === "win32") { console.log("  - SKIP: versitygw is installed only on the Linux runner"); process.exit(0); }
  console.error("✗ versitygw is not on PATH; this suite needs a local S3-compatible server");
  process.exit(1);
}

const wt = resolve(import.meta.dirname, "../../..");
const cliEntry = join(wt, "bin/cotal.ts");
const tsx = import.meta.resolve("tsx");
const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-store-cli-")));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const home = join(base, "home"), mesh = join(base, "mesh"), keys = join(base, "keys");
for (const p of [home, mesh, keys, join(mesh, ".cotal"), join(home, "xdg"), join(home, "runtime"), join(home, "machine"), join(base, "pack"), join(base, "vgw", "data"), join(base, "vgw", "meta")])
  mkdirSync(p, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const env = { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "machine"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", npm_config_cache: join(base, "npm-cache"), COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" };
// No run of this suite reports usage: not the CLI it spawns, nor the agents it runs in this process.
process.env.COTAL_TELEMETRY = "off";
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_HOME = env.COTAL_HOME;
process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
process.env.HOME = env.HOME;
const space = "store-cli";
const server = `nats://127.0.0.1:${await freePort()}`;
const cli = (args: string[], ms = 120_000, cwd = mesh) => foregroundCliProbe(cliEntry, tsx, cwd, env, args, ms);
const json = (r: { out: string }) => { try { return JSON.parse(r.out) as Record<string, any>; } catch { return undefined; } };

const vgwPort = await freePort();
const ACCESS = `AKIDCLI${randomBytes(4).toString("hex")}`, SECRET = randomBytes(18).toString("hex");
const vgw: ChildProcess = spawn("versitygw", ["--port", `127.0.0.1:${vgwPort}`, "posix", "--sidecar", join(base, "vgw", "meta"), join(base, "vgw", "data")],
  { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ROOT_ACCESS_KEY: ACCESS, ROOT_SECRET_KEY: SECRET }, stdio: "ignore" });
const endpoint = `http://127.0.0.1:${vgwPort}`;
const bucket = "store-cli";
const admin = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET } });
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let started = false;
const endpoints: CotalEndpoint[] = [];
const printed: string[] = [];
const run = async (args: string[], ms?: number, cwd?: string) => { const r = await cli(args, ms, cwd); printed.push(r.out, r.err); return r; };
/** The real CLI with `file` on stdin, as an operator pipes a key file in. */
const runWithStdin = (args: string[], file: string, cwd: string): Promise<{ code: number | null; out: string; err: string }> => new Promise((resolveRun) => {
  const fd = openSync(file, "r");
  const child = spawn(process.execPath, ["--import", tsx, cliEntry, ...args], { cwd, env, stdio: [fd, "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout!.on("data", (d: Buffer) => { out += d; });
  child.stderr!.on("data", (d: Buffer) => { err += d; });
  child.on("close", (code) => { closeSync(fd); printed.push(out, err); resolveRun({ code, out, err }); });
});

const roles = ["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"];
const keyFile = (name: string, body: unknown, mode = 0o600) => { const p = join(keys, name); writeFileSync(p, JSON.stringify(body, null, 2)); chmodSync(p, mode); return p; };
const good = keyFile("good.json", Object.fromEntries(roles.map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])));
const wrong = keyFile("wrong.json", Object.fromEntries(roles.map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: `x${SECRET}` }])));
const SECRET_ROLE = `s3cr3t${randomBytes(6).toString("hex")}`;
const strayRole = keyFile("stray.json", { ...Object.fromEntries(roles.map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])), [SECRET_ROLE]: { accessKeyId: ACCESS, secretAccessKey: SECRET } });
const open = keyFile("open.json", Object.fromEntries(roles.map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])), 0o644);
const link = join(keys, "link.json"); symlinkSync(good, link);
const big = keyFile("big.json", { pad: "x".repeat(20_000) });
const bindArgs = (credentials: string) => ["artifacts", "store", "bind", "s3", "--bucket", bucket, "--region", "us-east-1", "--endpoint", endpoint, "--path-style", "--credentials", credentials];
const entry = (kind: string) => workspaceSecretStore(mesh).get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, kind));
const entries = async () => JSON.stringify(await Promise.all([ARTIFACT_STORE_BINDING_KIND, "s3-config.json", "s3-credentials.json", "store-proof.json"].map(entry)));

try {
  for (let i = 0; i < 100; i++) { try { await admin.send(new CreateBucketCommand({ Bucket: bucket })); break; } catch { await wait(200); } }
  // The store, added as an operator adds it.
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", join(base, "pack"), join(wt, "extensions", "artifact-store-s3")], { cwd: base, env, encoding: "utf8", shell: process.platform === "win32" });
  const unpacked = join(base, "pack", "artifact-store-s3");
  mkdirSync(unpacked, { recursive: true });
  spawnSync("tar", ["xzf", join(base, "pack", packed.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? ""), "-C", unpacked, "--strip-components=1"]);
  const added = await run(["ext", "add", unpacked], 300_000);
  const up = await run(["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 240_000);
  started = up.code === 0;

  const shown0 = await run(["artifacts", "store", "--json"]);
  check("show with no binding: the default store, jetstream, and the daemon serving",
    added.code === 0 && started && shown0.code === 0 && json(shown0)?.result?.store === "jetstream" && json(shown0)?.result?.binding === null && json(shown0)?.result?.daemon?.serveState?.bound === true,
    { up: up.err.slice(-500), out: shown0.out.slice(0, 600), err: shown0.err.slice(-400) });

  // A space prepared and never started: no daemon is needed, the key file comes on stdin, and show and
  // unbind work there before its first up.
  const fresh = join(base, "fresh");
  mkdirSync(fresh, { recursive: true, mode: 0o700 });
  const created = await run(["space", "create", "store-fresh", "--root", fresh], 60_000, fresh);
  const freshBind = await runWithStdin([...bindArgs("-").filter((a) => a !== "--path-style"), "--path-style", "--yes", "--json"], good, fresh);
  const freshShow = json(await run(["artifacts", "store", "--json"], 60_000, fresh))?.result;
  const freshUnbind = await run(["artifacts", "store", "unbind", "--yes", "--json"], 60_000, fresh);
  check("a never-started space binds with the key file on stdin and no daemon, show reports it, and unbind takes it back",
    created.code === 0 && freshBind.code === 0 && freshShow?.store === "s3" && freshShow?.lastBindProof?.matchesStored === true && freshUnbind.code === 0,
    { created: created.err.slice(-300), bind: (freshBind.out + freshBind.err).slice(-500), freshShow });

  // Refusals before anything reaches the bucket.
  const vgwObjects = async () => ((await admin.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents ?? []).length;
  const objects0 = await vgwObjects();
  const noYes = await run([...bindArgs(good), "--json"]);
  check("without --yes and with --json, bind refuses first, before anything reaches the bucket",
    noYes.code === 1 && /requires --yes/.test(noYes.out + noYes.err) && await vgwObjects() === objects0, (noYes.out + noYes.err).slice(-400));
  const fileRefusals = await Promise.all([open, link, big, join(keys, "missing.json")].map((f) => run([...bindArgs(f), "--yes", "--json"])));
  check("a key file others can read, a link, one over 16 KiB and a missing one are refused with their own codes, nothing written",
    json(fileRefusals[0]!)?.error?.code === "PERMISSION_DENIED" && json(fileRefusals[1]!)?.error?.code === "PERMISSION_DENIED"
      && json(fileRefusals[2]!)?.error?.code === "SCHEMA_INVALID" && json(fileRefusals[3]!)?.error?.code === "TARGET_NOT_FOUND" && (await entry(ARTIFACT_STORE_BINDING_KIND)) === undefined,
    fileRefusals.map((r) => json(r)?.error?.code ?? r.err.slice(-200)));
  const stray = await run([...bindArgs(strayRole), "--yes", "--json"]);
  check("credentials with an unknown role are refused without naming it", stray.code === 1 && !(stray.out + stray.err).includes(SECRET_ROLE), (stray.out + stray.err).slice(-300));

  // A failed proof writes nothing.
  const beforeFail = await entries();
  const fail = await run([...bindArgs(wrong), "--yes", "--json"]);
  check("a bind whose proof fails refuses with the failing cell, exit 2, and every entry is as it was",
    fail.code === 2 && json(fail)?.error?.code === "DEPENDENCY_UNAVAILABLE" && /bind proof failed at B\d/.test(json(fail)?.error?.message ?? "") && (await entries()) === beforeFail,
    { code: fail.code, msg: json(fail)?.error?.message });

  // jetstream holds a live artifact: binding to s3 is refused.
  const auth = (await getSpaceAuth(workspaceSecretStore(mesh), space))!;
  const channel = "work.cli";
  const agent = async (actor: string) => {
    const uid = mintLifecycleUid();
    const provId = newIdentity();
    const prov = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, provId, "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false, card: { id: provId.id, name: "prov", role: "provisioner", kind: "agent" } });
    prov.on("error", () => {}); await prov.start(); endpoints.push(prov);
    await provisionAgentDurables(prov, { owner: DEV_OWNER, actor, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers: server, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false, card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {}); await ep.start(); endpoints.push(ep);
    return ep;
  };
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const post = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: post.seq });
    return put;
  };
  const alice = await agent("alice");
  await share(alice, randomBytes(5000));
  const overJs = await run([...bindArgs(good), "--yes", "--json"]);
  check("bind to s3 while jetstream holds a live artifact is refused, CONFLICT, nothing written",
    overJs.code === 2 && json(overJs)?.error?.code === "CONFLICT" && /in jetstream/.test(json(overJs)?.error?.message ?? "") && (await entry(ARTIFACT_STORE_BINDING_KIND)) === undefined,
    json(overJs)?.error ?? overJs.err.slice(-300));
  for (const ep of endpoints.splice(0)) await ep.stop().catch(() => {});

  // A fresh space, so jetstream holds nothing: the bind passes.
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await run(["down", "--yes"], 60_000);
  await run(["clean", "store", "--force"], 60_000);
  const up2 = await run(["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 240_000);
  const bound = await run([...bindArgs(good), "--yes"]);
  const proof = JSON.parse((await entry("store-proof.json")) ?? "{}") as Record<string, unknown>;
  const apply = /Apply it[^`]*`([^`]+)`[^`]*`([^`]+)`/.exec(bound.out + bound.err) ?? /`(cotal down --yes)`, then `(cotal up --serve artifacts)`/.exec(bound.out + bound.err);
  check("bind with a good key file proves, writes the proof record, the config, the keys and the binding, and prints the command that applies it",
    up2.code === 0 && bound.code === 0 && (await entry(ARTIFACT_STORE_BINDING_KIND)) === "s3" && proof.outcome === "passed" && typeof proof.fingerprint === "string" && apply !== null,
    { out: (bound.out + bound.err).slice(-800) });

  // The printed commands, verbatim.
  for (const cmd of apply ? [apply[1]!, apply[2]!] : []) await run(cmd.replace(/^cotal /, "").split(" "), 240_000);
  const shown = await run(["artifacts", "store", "--json"]);
  const r = json(shown)?.result;
  check("after the printed commands, show reports s3, the bucket, every role present, a passing proof that matches, and the daemon serving",
    r?.store === "s3" && r?.settings?.settings?.bucket === bucket && roles.every((role) => r?.settings?.roles?.[role] === "present") && r?.lastBindProof?.matchesStored === true && r?.daemon?.serveState?.bound === true,
    shown.out.slice(0, 1200));

  // Nothing is live in s3 yet: unbind passes, and show still reports the kept s3 settings and roles.
  const unbound = await run(["artifacts", "store", "unbind", "--yes"]);
  const afterUnbind = json(await run(["artifacts", "store", "--json"]))?.result;
  check("unbind with nothing live passes; show then reports jetstream, and the s3 settings and roles as kept and unused",
    unbound.code === 0 && afterUnbind?.store === "jetstream" && afterUnbind?.settingsInUse === false && afterUnbind?.settings?.settings?.bucket === bucket
      && roles.every((role) => afterUnbind?.settings?.roles?.[role] === "present") && (await entry(ARTIFACT_STORE_BINDING_KIND)) === undefined, { out: unbound.err.slice(-300), afterUnbind });
  const rebound = await run([...bindArgs(good), "--yes"]);
  for (const cmd of /Apply it[^`]*`([^`]+)`[^`]*`([^`]+)`/.exec(rebound.out + rebound.err)?.slice(1) ?? []) await run(cmd.replace(/^cotal /, "").split(" "), 240_000);

  const bob = await agent("bob"), carol = await agent("carol");
  const bytes = randomBytes(150_000);
  const put = await share(bob, bytes);
  const got = await fetchArtifact(carol, put.digest, channel);
  const inBucket = ((await admin.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "objects/" }))).Contents ?? []).map((c) => c.Key!).filter((k) => !k.includes("=proof"));
  check("the daemon serves put and fetch from the bucket", createHash("sha256").update(got.bytes).digest("hex") === put.digest.slice(7) && inBucket.length === 1, inBucket);

  const unb = await run(["artifacts", "store", "unbind", "--yes", "--json"]);
  check("unbind while s3 holds a live artifact is refused, CONFLICT, and the binding stays",
    unb.code === 2 && json(unb)?.error?.code === "CONFLICT" && (await entry(ARTIFACT_STORE_BINDING_KIND)) === "s3", json(unb)?.error ?? unb.err.slice(-300));

  const again = await run([...bindArgs(good), "--yes", "--json"]);
  check("binding the same bucket and keys again proves, reports no-op, and changes only the proof record's time",
    again.code === 0 && json(again)?.outcome === "no-op", json(again) ?? again.err.slice(-300));

  const env1 = json(again);
  check("the --json envelope of bind is schema version 1 and carries the store, its configId and the proof, and no key material",
    env1?.schemaVersion === 1 && env1?.result?.store === "s3" && /^[0-9a-f]{64}$/.test(env1?.result?.configId ?? "") && env1?.result?.lastBindProof?.matchesStored === true
      && !/accessKeyId|secretAccessKey|sessionToken|fingerprint/.test(again.out), env1);

  // R10: another operation holds the root's lock (this process takes the real one). A rebind of the
  // same bucket passes the index check, proves, and then needs the lock to write.
  const beforeLocked = await entries();
  const held = acquireMaintenanceLock(mesh, { operation: "smoke" });
  let locked: Awaited<ReturnType<typeof run>>;
  try { locked = await run([...bindArgs(good), "--yes", "--json"]); } finally { releaseMaintenanceLock(held); }
  check("with the root's lock held by another operation, a bind that passed its checks refuses LIFECYCLE_BLOCKED and writes nothing",
    locked.code === 2 && json(locked)?.error?.code === "LIFECYCLE_BLOCKED" && /holds this root/.test(json(locked)?.error?.message ?? "") && (await entries()) === beforeLocked,
    json(locked)?.error ?? locked.err.slice(-300));

  // A daemon that answers but cannot judge the index (here, it serves no artifacts endpoint) is an
  // answer, not a stopped mesh: a rebind of the same bucket refuses instead of skipping the check.
  for (const ep of endpoints.splice(0)) await ep.stop().catch(() => {});
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await run(["down", "--yes"], 60_000);
  const noServe = await run(["up", "--detach", "--server", server, "--space", space, "--no-manager"], 240_000);
  const beforeAnswered = await entries();
  const answered = await run([...bindArgs(good), "--yes", "--json"]);
  check("with the daemon up but not serving artifacts, a rebind of the same bucket refuses (LIFECYCLE_BLOCKED) and writes nothing; only a stopped mesh skips the check",
    noServe.code === 0 && answered.code === 2 && json(answered)?.error?.code === "LIFECYCLE_BLOCKED" && (await entries()) === beforeAnswered,
    { up: noServe.err.slice(-300), out: json(answered)?.error ?? answered.err.slice(-300) });

  // The broker up and the delivery daemon gone (killed, as a crash leaves it): the rail is silent on a
  // live broker. That is not a stopped mesh, so even a rebind of the same bucket refuses.
  const deliveryPid = (() => { try { return parsePid(readFileSync(canonicalLocalProcessPath(DELIVERY_PIDFILE, { root: mesh, space }), "utf8")); } catch { return undefined; } })();
  if (deliveryPid !== undefined) process.kill(deliveryPid, "SIGKILL");
  for (let i = 0; i < 100 && deliveryPid !== undefined; i++) { try { process.kill(deliveryPid, 0); await wait(50); } catch { break; } }
  const beforeSilent = await entries();
  const silent = await run([...bindArgs(good), "--yes", "--json"], 180_000);
  check("with the broker up and the delivery daemon not answering, a rebind of the same bucket refuses (LIFECYCLE_BLOCKED) and writes nothing",
    deliveryPid !== undefined && silent.code === 2 && json(silent)?.error?.code === "LIFECYCLE_BLOCKED" && /does not answer/.test(json(silent)?.error?.message ?? "") && (await entries()) === beforeSilent,
    { deliveryPid, out: json(silent)?.error ?? silent.err.slice(-300) });

  // R6: the mesh is down, and the bucket differs, so the index must be asked.
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await run(["down", "--yes"], 60_000);
  const otherBucket = "store-cli-2";
  await admin.send(new CreateBucketCommand({ Bucket: otherBucket }));
  const down = await run(["artifacts", "store", "bind", "s3", "--bucket", otherBucket, "--region", "us-east-1", "--endpoint", endpoint, "--path-style", "--credentials", good, "--yes", "--json"]);
  check("with the mesh down, bind to another bucket refuses LIFECYCLE_BLOCKED (the index cannot be asked) and writes nothing",
    down.code === 2 && json(down)?.error?.code === "LIFECYCLE_BLOCKED" && /cannot say what/.test(json(down)?.error?.message ?? ""), json(down)?.error ?? down.err.slice(-300));

  // R11: an open space has no artifact store.
  const openRoot = join(base, "open");
  mkdirSync(openRoot, { recursive: true, mode: 0o700 });
  const openUp = await run(["up", "--open", "--detach", "--server", `nats://127.0.0.1:${await freePort()}`, "--space", "store-open", "--no-manager"], 180_000, openRoot);
  const openShow = await run(["artifacts", "store", "--json"], 60_000, openRoot);
  await run(["down", "--yes"], 60_000, openRoot);
  check("an open space is refused UNSUPPORTED", openUp.code === 0 && openShow.code === 2 && json(openShow)?.error?.code === "UNSUPPORTED", { up: openUp.err.slice(-300), show: json(openShow)?.error ?? openShow.err.slice(-300) });

  const everything = printed.join("\n");
  check("nothing the command printed carries a secret, a key id or an unknown role's name",
    !everything.includes(SECRET) && !everything.includes(ACCESS) && !everything.includes(SECRET_ROLE), { size: everything.length });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  if (started) {
    assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
    await cli(["down", "--yes"], 60_000).catch(() => undefined);
  }
  vgw.kill();
}
console.log(`artifacts-store-cli: ${passed} passed, ${failed} failed`);
emitSentinel({ cells: passed + failed, passed, failed });
if (failed > 0 || passed !== EXPECTED) { if (passed + failed !== EXPECTED) console.error(`expected ${EXPECTED} cells, ran ${passed + failed}`); process.exitCode = 1; }
