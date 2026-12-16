/**
 * Jcode launch Node.js floor enforcement (`extensions/connector-jcode/package.json` `engines.node`):
 * - `JCODE_NODE_ENGINES` matches `package.json` `engines.node` as the single source of truth.
 * - On verified Node v22.12.0 (downloaded from nodejs.org and sha256-checked against SHASUMS256.txt),
 *   importing `@cotal-ai/connector-jcode` succeeds, while `jcodeConnector.buildLaunch` refuses with the
 *   specific version message before `dist/host.js` or `jcode` is ever spawned.
 * - On the current Node control runtime, `jcodeConnector.buildLaunch` builds `dist/host.js` on
 *   `process.execPath` and the spawned Jcode host completes orientation readiness and publishes live
 *   mesh presence on a local broker.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, clientExchange, isReachable, mintLifecycleUid, seedChannelRegistry, type ControlEndpoint } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, emitSentinel, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { JCODE_NODE_ENGINES, jcodeNodeRefusal } from "../src/node-floor.js";

const NODE_VERSION = "v22.12.0";
const DIST_BASE = `https://nodejs.org/dist/${NODE_VERSION}`;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const pkgJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
const distIndexUrl = new URL("../dist/index.js", import.meta.url);
const distIndexPath = fileURLToPath(distIndexUrl);
const distHostPath = fileURLToPath(new URL("../dist/host.js", import.meta.url));
const fakeJcodePath = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url));

assert.ok(existsSync(distIndexPath), `built entry missing: ${distIndexPath}`);
assert.ok(existsSync(distHostPath), `built host bundle missing: ${distHostPath}`);
if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) {
  throw new Error(`jcode-node-floor smoke expects linux x64 or arm64, got ${process.platform}-${process.arch}`);
}

const archiveBase = `node-${NODE_VERSION}-linux-${process.arch}`;
const archiveName = `${archiveBase}.tar.gz`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function expectedSha256(shasumsText: string, filename: string): string {
  for (const raw of shasumsText.split("\n")) {
    const match = /^([a-f0-9]{64})\s+\*?(\S+)$/.exec(raw.trim());
    if (match && match[2] === filename) return match[1]!;
  }
  throw new Error(`filename ${filename} not found in SHASUMS256.txt`);
}

function requestControlShutdown(ep: ControlEndpoint): Promise<void> {
  return new Promise((resolve) => {
    const socket = connectSocket(ep.path);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve();
    }, 5_000);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on("error", () => resolve());
    socket.on("connect", () => {
      clientExchange(
        socket,
        ep,
        { op: "shutdown" },
        () => {
          socket.destroy();
          resolve();
        },
        { maxReplyBytes: 1024 },
      );
    });
  });
}

let passed = 0;
let failed = 0;
const check = (name: string, cond: boolean, detail?: unknown): void => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
};

const root = mkdtempSync(join(tmpdir(), `cotal-jcode-floor-${SMOKE_BROKER_TOKEN}`));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const nats = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(nats, root);

let operator: CotalEndpoint | undefined;
let child: ChildProcess | undefined;
const artifacts: string[] = [];
let hostStderr = "";

try {
  const declaredEngines = (JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { engines?: { node?: string } }).engines?.node;
  check(
    "single source of truth: JCODE_NODE_ENGINES equals package.json engines.node",
    JCODE_NODE_ENGINES === declaredEngines && JCODE_NODE_ENGINES === ">=22.13.0 <23 || >=23.4.0",
    { JCODE_NODE_ENGINES, declaredEngines },
  );

  const shimDir = join(root, "bin");
  const shim = join(shimDir, "jcode");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeJcodePath}" "$@"\n`);
  chmodSync(shim, 0o755);

  const shasums = (await fetchBytes(`${DIST_BASE}/SHASUMS256.txt`)).toString("utf8");
  const expectedHash = expectedSha256(shasums, archiveName);
  const tarball = await fetchBytes(`${DIST_BASE}/${archiveName}`);
  const actualHash = createHash("sha256").update(tarball).digest("hex");
  check("Node v22.12.0 archive sha256 matches SHASUMS256.txt", actualHash === expectedHash, { actualHash, expectedHash });

  const nodeDir = join(root, "node2212");
  mkdirSync(nodeDir, { recursive: true });
  const tarballPath = join(nodeDir, archiveName);
  writeFileSync(tarballPath, tarball);
  execFileSync("tar", ["xzf", tarballPath, "-C", nodeDir]);
  const node2212 = join(nodeDir, archiveBase, "bin", "node");
  const targetVer = execFileSync(node2212, ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
  check("unpacked target binary reports Node 22.12.0", targetVer === "22.12.0", targetVer);

  const refusedWork = join(root, "refused-work");
  const refusedHome = join(root, "refused-home");
  const refusedLog = join(root, "refused-fake.jsonl");
  mkdirSync(refusedWork, { recursive: true });
  mkdirSync(refusedHome, { recursive: true, mode: 0o700 });

  const childProbeScript = `
    import { spawnSync } from "node:child_process";
    const mod = await import("@cotal-ai/connector-jcode");
    let validateOnlyError = null;
    try {
      mod.jcodeConnector.buildLaunch({ space: "jcodefloor", name: "refusedseat", events: false, validateOnly: true });
    } catch (e) {
      validateOnlyError = e instanceof Error ? e.message : String(e);
    }
    let launchError = null;
    let spawned = false;
    try {
      const spec = mod.jcodeConnector.buildLaunch({
        space: "jcodefloor",
        name: "refusedseat",
        events: false,
        cwd: ${JSON.stringify(refusedWork)},
        workspaceRoot: ${JSON.stringify(refusedWork)},
        resolvedBinaries: { jcode: ${JSON.stringify(shim)} },
      });
      spawned = true;
      spawnSync(spec.command, spec.args, { cwd: ${JSON.stringify(refusedWork)}, env: { ...spec.env, FAKE_JCODE_LOG: ${JSON.stringify(refusedLog)} }, timeout: 3000 });
    } catch (e) {
      launchError = e instanceof Error ? e.message : String(e);
    }
    console.log(JSON.stringify({ imported: Boolean(mod.jcodeConnector), validateOnlyError, launchError, spawned }));
  `;

  const res2212 = spawnSync(node2212, ["--input-type=module", "-e", childProbeScript], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: refusedHome,
      TMPDIR: refusedHome,
    },
  });
  check("Node 22.12.0 loads @cotal-ai/connector-jcode cleanly without crashing on import", res2212.status === 0, {
    status: res2212.status,
    stderr: res2212.stderr,
  });
  const parsed2212 = res2212.status === 0
    ? (JSON.parse(res2212.stdout.trim()) as { imported: boolean; validateOnlyError: string | null; launchError: string | null; spawned: boolean })
    : undefined;
  const expectedRefusal = `jcode connector requires Node.js ${JCODE_NODE_ENGINES} (built-in node:sqlite), but the launch runtime is Node.js 22.12.0`;
  check(
    "Node 22.12.0 buildLaunch (validateOnly and full) throws the specific version-floor refusal",
    parsed2212?.imported === true &&
      parsed2212.validateOnlyError === expectedRefusal &&
      parsed2212.launchError === expectedRefusal &&
      jcodeNodeRefusal("22.12.0") === expectedRefusal,
    { parsed2212, expectedRefusal },
  );
  check(
    "Node 22.12.0 refusal prevents dist/host.js and jcode from ever spawning",
    parsed2212?.spawned === false && !existsSync(refusedLog),
    { spawned: parsed2212?.spawned, refusedLogExists: existsSync(refusedLog) },
  );

  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  const space = "jcodefloor";
  await seedChannelRegistry({
    servers,
    space,
    file: { defaults: { replay: false }, channels: { team: { replay: false } } },
  });
  operator = new CotalEndpoint({
    space,
    servers,
    card: { id: "operator", name: "operator", kind: "agent" },
    channels: ["team"],
  });
  operator.on("error", () => {});
  let joinedPeerId: string | undefined;
  operator.on("presence", (event: { type: string; presence: { card: { id: string; name: string } } }) => {
    if (event.type !== "offline" && event.presence.card.name === "floorseat") {
      joinedPeerId = event.presence.card.id;
    }
  });
  await operator.start();

  const controlWork = join(root, "control-work");
  const controlHome = join(root, "control-home");
  const sourceJcodeHome = join(root, "source-jcode");
  const controlLog = join(root, "control-fake.jsonl");
  mkdirSync(controlWork, { recursive: true });
  mkdirSync(controlHome, { recursive: true, mode: 0o700 });
  mkdirSync(sourceJcodeHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(sourceJcodeHome, "auth.json"), "floor-control-token", { mode: 0o600 });

  const built = (await import(distIndexUrl.href)) as typeof import("../src/index.js");
  const priorTui = process.env.COTAL_JCODE_TUI;
  process.env.COTAL_JCODE_TUI = "0";
  let spec: ReturnType<typeof built.jcodeConnector.buildLaunch>;
  try {
    spec = built.jcodeConnector.buildLaunch({
      space,
      name: "floorseat",
      id: "floorseat",
      lifecycleUid: mintLifecycleUid(),
      servers,
      workspaceRoot: controlWork,
      cwd: controlWork,
      events: false,
      subscribe: ["team"],
      allowSubscribe: ["team"],
      allowPublish: ["team"],
      resolvedBinaries: { jcode: shim },
    });
  } finally {
    if (priorTui === undefined) delete process.env.COTAL_JCODE_TUI;
    else process.env.COTAL_JCODE_TUI = priorTui;
  }
  artifacts.push(...(spec.artifacts ?? []));

  check(
    `control (${process.version}) buildLaunch targets process.execPath and built dist/host.js`,
    spec.command === process.execPath && spec.args.length === 1 && spec.args[0] === distHostPath,
    { command: spec.command, args: spec.args },
  );

  child = spawn(spec.command, spec.args, {
    cwd: controlWork,
    env: {
      ...spec.env,
      HOME: controlHome,
      XDG_CONFIG_HOME: join(controlHome, "config"),
      COTAL_HOME: join(controlHome, "cotal"),
      JCODE_HOME: sourceJcodeHome,
      FAKE_JCODE_LOG: controlLog,
      PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    hostStderr += chunk.toString();
  });

  const readLogEntries = (): Array<{ ev?: string }> =>
    existsSync(controlLog)
      ? readFileSync(controlLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { ev?: string })
      : [];

  await waitFor("control Jcode seat readiness and mesh presence", () =>
    joinedPeerId !== undefined && readLogEntries().some((e) => e.ev === "orientation_done") ? true : undefined,
  );

  check(
    `control (${process.version}) spawns dist/host.js, completes orientation readiness, and joins mesh presence`,
    joinedPeerId !== undefined && child.exitCode === null && readLogEntries().some((e) => e.ev === "orientation_done"),
    { joinedPeerId, exitCode: child.exitCode, events: readLogEntries().map((e) => e.ev) },
  );

  if (spec.control) {
    await requestControlShutdown(spec.control);
    await Promise.race([once(child, "exit"), sleep(10_000)]);
  }
} catch (error) {
  if (hostStderr) process.stderr.write(`\nCONTROL HOST STDERR:\n${hostStderr.slice(-4000)}\n`);
  throw error;
} finally {
  await operator?.stop().catch(() => {});
  if (child) await killAndAwaitExit(child);
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  await killAndAwaitExit(nats);
  releaseBroker();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "JCODE-NODE-FLOOR SMOKE OK" : "JCODE-NODE-FLOOR SMOKE FAILED"}  (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
