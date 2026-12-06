/** The `s3` artifact store as an operator installs it: the packed package added with `cotal ext add`,
 * the space bound to `s3` in the mesh's own store, and `cotal up --serve artifacts` through the real
 * CLI. The delivery daemon finds the store in the extension manifest, loads it, proves the bucket, and
 * serves a put and a fetch by link against versitygw on loopback. Before the install, the same binding
 * stops the daemon with the named refusal.
 *
 * Uses a private home and root on allocated loopback ports, starts no agents (`--no-manager`), and
 * needs nats-server and versitygw on PATH. Run: pnpm smoke:artifact-store-s3-install:live */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { S3Client, CreateBucketCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  ARTIFACTS_CAPABILITY, CotalEndpoint, DEV_OWNER, confirmAttach, fetchArtifact, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, putArtifact,
} from "@cotal-ai/core";
import { getSpaceAuth, workspaceSecretStore, writeArtifactStoreS3Material } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";

const EXPECTED = 5;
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
const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-s3-install-")));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const home = join(base, "home"), mesh = join(base, "mesh");
for (const p of [home, mesh, join(mesh, ".cotal"), join(home, "xdg"), join(home, "runtime"), join(home, "machine"), join(base, "pack"), join(base, "vgw", "data"), join(base, "vgw", "meta")])
  mkdirSync(p, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const env = { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "machine"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", npm_config_cache: join(base, "npm-cache"), COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" };
// No run of this suite reports usage: not the CLI it spawns, nor the agents it runs in this process.
process.env.COTAL_TELEMETRY = "off";
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_HOME = env.COTAL_HOME;
process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
process.env.HOME = env.HOME;
const space = "s3-install";
const server = `nats://127.0.0.1:${await freePort()}`;
const cli = (args: string[], ms = 120_000) => foregroundCliProbe(cliEntry, tsx, mesh, env, args, ms);

const vgwPort = await freePort();
const ACCESS = "a4install", SECRET = randomBytes(18).toString("hex");
const vgw: ChildProcess = spawn("versitygw", ["--port", `127.0.0.1:${vgwPort}`, "posix", "--sidecar", join(base, "vgw", "meta"), join(base, "vgw", "data")],
  { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ROOT_ACCESS_KEY: ACCESS, ROOT_SECRET_KEY: SECRET }, stdio: "ignore" });
const endpoint = `http://127.0.0.1:${vgwPort}`;
const bucket = "a4-install";
const admin = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET } });
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let started = false;
const endpoints: CotalEndpoint[] = [];

try {
  for (let i = 0; i < 100; i++) { try { await admin.send(new CreateBucketCommand({ Bucket: bucket })); break; } catch { await wait(200); } }
  const material = { config: { endpoint, region: "us-east-1", bucket, forcePathStyle: true },
    credentials: Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])) };

  // Without the store installed: the mesh comes up, then the space is bound to s3 and up is asked to
  // serve artifacts. The daemon stops with the named refusal.
  const plain = await cli(["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  started = plain.code === 0;
  const store = workspaceSecretStore(mesh);
  await writeArtifactStoreS3Material(store, space, material);
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await cli(["down", "--yes"], 60_000);
  const before = await cli(["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 180_000);
  check("before the install, a space bound to s3 stops the delivery daemon with the named refusal",
    started && before.code !== 0 && /no artifact store "s3" is registered/.test(before.out + before.err), { code: before.code, err: before.err.slice(-600) });
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await cli(["down", "--yes"], 60_000);

  // The packed package, added as an operator adds it.
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", join(base, "pack"), join(wt, "extensions", "artifact-store-s3")],
    { cwd: base, env, encoding: "utf8", shell: process.platform === "win32" });
  const tgz = join(base, "pack", packed.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "");
  // The published contents, unpacked: `cotal ext add` takes a package folder or a registry name.
  const unpacked = join(base, "pack", "artifact-store-s3");
  mkdirSync(unpacked, { recursive: true });
  const untar = spawnSync("tar", ["xzf", tgz, "-C", unpacked, "--strip-components=1"], { encoding: "utf8" });
  const added = untar.status === 0 ? await cli(["ext", "add", unpacked], 300_000) : { code: 1, out: "", err: untar.stderr };
  check("cotal ext add installs the packed store and records that it provides artifact-store s3",
    packed.status === 0 && added.code === 0 && /artifact-store:s3/.test(added.out + added.err), { pack: packed.stderr.slice(-400), add: (added.out + added.err).slice(-800) });

  // Up again: the daemon loads the store from the manifest, proves the bucket and binds.
  const up = await cli(["up", "--detach", "--server", server, "--space", space, "--no-manager", "--serve", "artifacts"], 240_000);
  check("cotal up --serve artifacts loads the installed store and binds the endpoint",
    up.code === 0 && /artifacts: registered, bound by the delivery daemon at epoch \d+, ready/.test(up.err), up.err.slice(-800));

  // A real agent puts and fetches; the bytes land in the bucket, never in the broker.
  const auth = (await getSpaceAuth(store, space))!;
  const channel = "work.s3";
  const agent = async (actor: string) => {
    const uid = mintLifecycleUid();
    const id = newIdentity();
    const provId = newIdentity();
    const prov = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, provId, "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false,
      card: { id: provId.id, name: "prov", role: "provisioner", kind: "agent" } });
    prov.on("error", () => {});
    await prov.start();
    endpoints.push(prov);
    await provisionAgentDurables(prov, { owner: DEV_OWNER, actor, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers: server, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    await ep.start();
    endpoints.push(ep);
    return ep;
  };
  const alice = await agent("alice"), bob = await agent("bob");
  const bytes = randomBytes(200_000);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const put = await putArtifact(alice, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
  const post = await alice.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest, size: bytes.length }] });
  await confirmAttach(alice, { digest, channel, seq: post.seq });
  const got = await fetchArtifact(bob, digest, channel);
  check("an agent puts and another fetches through the installed store, and the digest verifies",
    put.digest === digest && createHash("sha256").update(got.bytes).digest("hex") === digest.slice(7));
  const keys = ((await admin.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "objects/" }))).Contents ?? []).map((c) => c.Key!).filter((k) => !k.includes("=proof"));
  check("the bytes sit in the bucket", keys.length === 1 && keys[0]!.includes(digest.slice(7)), keys);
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
console.log(`artifact-store-s3-install: ${passed} passed, ${failed} failed`);
emitSentinel({ cells: passed + failed, passed, failed });
if (failed > 0 || passed !== EXPECTED) { if (passed + failed !== EXPECTED) console.error(`expected ${EXPECTED} cells, ran ${passed + failed}`); process.exitCode = 1; }
