/**
 * A first prompt to a Claude Code seat of the packed release becomes a turn.
 *
 * It installs a release the way a person does: `npm install -g --prefix <private prefix> cotal-ai@<version>`,
 * install scripts on, from a read-only registry on loopback that serves that release's own archives and passes
 * every other request to the public npm registry (scripts/automatic-update-platform-baseline.mjs,
 * candidateRegistry). The installed CLI starts a private mesh with the broker the install brought, its Manager
 * launches one Claude Code seat on the pinned Claude Code against a local scripted model, and the owner's client
 * from the installed package sends one turn once the seat's card says it takes turns.
 *
 *  - the packed release: its seat joins and serves turns, and its first owner turn starts a run the model receives.
 *    Its archives are the pack's, each checked against the sha256 its publish plan recorded.
 *  - the baseline: the published release the pin file names (turnBaseline), whose plugin's hooks module Claude
 *    Code refuses. Every one of its first-party archives is fetched from the registry and checked against the sha512
 *    the pin records before the overlay serves it. In that release a seat's card says it takes turns only once the
 *    hooks module's command reader has said hello to the seat's command socket, so with the hooks module refused its
 *    seat joins and never says so. Its seat must join, its card must not say it takes turns within the same limit,
 *    and an owner turn sent anyway must start no run the model receives. A seat that never joins is NOT REACHED.
 *    scripts/pin-claude-turn-baseline.mjs writes those pins.
 *
 * Inputs: CLAUDE_LOAD_BIN (the absolute path of the pinned `claude`, whose version must equal the pin) and
 * CLAUDE_LOAD_PACK_DIR (a Changesets pack directory whose publish-plan.json names every package of the release).
 * Either missing, or a pack with no publish plan, is NOT REACHED and a failure.
 *
 * Its own limits add up to 25 minutes at worst (per release: archives 2, the public registry answers 0.5,
 * install 3, start the mesh 2, a seat joins 2, its turn 1, stop the mesh 2). The install limit is 180 s: the first
 * measured run on an otherwise idle machine took 13 s and 10 s, and the margin is for a loaded one. Each install
 * prints its elapsed seconds.
 *
 * Prints fixed labels and counts only: nothing Claude Code, npm or the CLI printed, no path, no URL.
 * Run: pnpm smoke:claude-turn
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { startMockProvider, type MockProvider } from "../../packages/workspace/smoke/live-conformance/mock-provider.js";

const EXPECTED = 3;
const MODEL = "claude-turn-model";
const REGISTRY = "https://registry.npmjs.org/";
let passed = 0, failed = 0, notReachedCount = 0;
const grade = (label: string, verdict: boolean | undefined, detail?: Record<string, string | number | boolean>): void => {
  if (verdict === true) passed++; else if (verdict === false) failed++; else notReachedCount++;
  const word = verdict === undefined ? "NOT REACHED" : verdict ? "PASS" : "FAIL";
  console.log(`${word} claude turn: ${label}${verdict === true || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};
class NotReached extends Error {}
const notReached = (label: string, detail?: Record<string, string | number | boolean>): never => {
  grade(label, undefined, detail);
  throw new NotReached(label);
};
const until = async <T>(read: () => T | undefined, ms: number): Promise<T | undefined> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((wake) => setTimeout(wake, 250))) {
    const value = read();
    if (value) return value;
  }
  return read();
};
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes);

type PlanEntry = { name: string; version: string; archive: string; sha256: string };
/** The overlay's input: `packages` written as the manifest it reads beside the archives already in `into`. */
function writeManifest(into: string, packages: PlanEntry[]): string {
  writeFileSync(join(into, "manifest.json"), JSON.stringify({ source: "0".repeat(40), packages }));
  const cotal = packages.find((pkg) => pkg.name === "cotal-ai");
  if (!cotal) notReached("setup (the release names cotal-ai)");
  return cotal!.version;
}

/** Every package of the pack's publish plan, its tarball checked against the recorded sha256 and copied under its
 *  basename into `into`. Returns the release's version. */
function packedRelease(packDir: string, into: string): string {
  const planFile = join(packDir, "publish-plan.json");
  if (!existsSync(planFile)) notReached("setup (the pack holds its publish plan)");
  let groups: unknown = undefined;
  try { groups = (JSON.parse(readFileSync(planFile, "utf8")) as { plan?: unknown }).plan; } catch { notReached("setup (the pack's publish plan is JSON)"); }
  const rows = (Array.isArray(groups) ? groups.flat() : []) as ({ name?: unknown; version?: unknown; tarball?: { path?: unknown; integrity?: unknown } } | null)[];
  if (!rows.length) notReached("setup (the publish plan names packages)");
  const pack = realpathSync(packDir), packages: PlanEntry[] = [];
  for (const row of rows) {
    const path = typeof row?.tarball?.path === "string" ? resolvePath(packDir, row.tarball.path) : "";
    const real = path && existsSync(path) ? realpathSync(path) : "";
    const within = real ? relative(pack, real) : "";
    const integrity = typeof row?.tarball?.integrity === "string" ? row.tarball.integrity : "";
    if (typeof row?.name !== "string" || typeof row.version !== "string" || !within || within.startsWith("..") || isAbsolute(within) || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(integrity))
      notReached("setup (every publish plan entry names a tarball inside the pack with its sha256)");
    const bytes = readFileSync(real);
    if (`sha256-${sha256(bytes).digest("base64")}` !== integrity) notReached("setup (every tarball matches the integrity its publish plan recorded)", { integrity: "mismatch" });
    copyFileSync(real, join(into, basename(real)));
    packages.push({ name: row!.name as string, version: row!.version as string, archive: basename(real), sha256: sha256(bytes).digest("hex") });
  }
  return writeManifest(into, packages);
}

/** Every first-party archive of the pinned baseline release, fetched from the registry and checked against its pinned
 *  sha512 before it is written into `into`. Returns the release's version. */
async function baselineRelease(pinned: { version?: unknown; integrity?: Record<string, unknown> } | undefined, into: string): Promise<string> {
  const version = pinned?.version, integrity = pinned?.integrity ?? {};
  if (typeof version !== "string" || !Object.keys(integrity).length) notReached("baseline: setup (the pin file names the baseline release and its archives)");
  const packages: PlanEntry[] = [];
  for (const [name, want] of Object.entries(integrity)) {
    if (typeof want !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(want)) notReached("baseline: setup (every pinned archive has a sha512 integrity)");
    const leaf = name.split("/").at(-1)!, archive = `${leaf}-${version}.tgz`;
    const response = await fetch(`${REGISTRY}${name}/-/${archive}`, { signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    const bytes = response?.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
    if (!bytes) notReached("baseline: setup (the registry serves every pinned archive)", { registry: "unreachable or refused" });
    if (`sha512-${createHash("sha512").update(bytes!).digest("base64")}` !== want) notReached("baseline: setup (every archive matches its pinned integrity)", { integrity: "mismatch" });
    const file = `${name.replace("/", "-").replace("@", "")}-${version}.tgz`;
    writeFileSync(join(into, file), bytes!);
    packages.push({ name, version: version as string, archive: file, sha256: sha256(bytes!).digest("hex") });
  }
  return writeManifest(into, packages);
}

type Run = { joined: boolean; serving: boolean; sent: boolean; started: boolean; received: boolean };
type Overlay = { url: string; close(): Promise<unknown> };
const overlayFor = async (directory: string): Promise<Overlay> => {
  const { candidateRegistry } = await import(pathToFileURL(join(import.meta.dirname, "../../scripts/automatic-update-platform-baseline.mjs")).href) as
    { candidateRegistry(directory: string, direction: "B", upstream: string): Promise<Overlay> };
  return candidateRegistry(directory, "B", REGISTRY);
};

/** Run a child without blocking this process, and end it by its own handle at `ms`. The overlay answers
 *  npm from this process, so a synchronous spawn of anything that reaches npm would leave every request
 *  unanswered until the child's limit. */
const run = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, ms: number) =>
  new Promise<{ status: number | null; timedOut: boolean; started: boolean; seconds: number }>((done) => {
    const at = Date.now(), child = spawn(file, args, { ...options, stdio: "ignore" });
    let timedOut = false, started = false;
    const end = (status: number | null) => { clearTimeout(timer); done({ status, timedOut, started, seconds: Math.round((Date.now() - at) / 1000) }); };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, ms);
    child.once("spawn", () => { started = true; });
    child.once("error", () => end(null));
    child.once("close", (status) => end(status));
  });

/** Install the release `archives` holds, in a private home of its own under `base`, start its mesh, launch one Claude
 *  Code seat and send it one first turn. `label` prefixes its setup lines. */
async function firstTurn(label: string, archives: string, version: string, bin: string, provider: MockProvider, base: string): Promise<Run> {
  const dirs = { home: join(base, "home"), config: join(base, "config"), cotal: join(base, "cotal"), project: join(base, "project"), prefix: join(base, "prefix"), npmCache: join(base, "npm-cache"), tmp: join(base, "tmp"), claude: join(base, "claude-bin") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The pinned claude is found on PATH by the Manager, as an operator's own would be.
  symlinkSync(bin, join(dirs.claude, "claude"));
  const overlay = await overlayFor(archives);
  let down: (() => Promise<void>) | undefined, closed = false;
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: [join(dirs.prefix, "bin"), dirs.claude, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: dirs.home, XDG_CONFIG_HOME: dirs.config, COTAL_HOME: dirs.cotal, TMPDIR: dirs.tmp,
      npm_config_registry: overlay.url, npm_config_cache: dirs.npmCache, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false",
      COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1", ANTHROPIC_BASE_URL: provider.url.replace(/\/v1$/, ""), ANTHROPIC_AUTH_TOKEN: "mock",
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      ...smokeTelemetryOff,
    };
    const answers = await fetch(`${REGISTRY}cotal-ai/latest`, { signal: AbortSignal.timeout(30_000) }).then((response) => response.ok, () => false);
    if (!answers) notReached(`${label}: setup (the public registry answers)`);
    const installed = await run("npm", ["install", "-g", "--prefix", dirs.prefix, `cotal-ai@${version}`], { cwd: dirs.tmp, env }, 180_000);
    const packageRoot = join(dirs.prefix, "lib", "node_modules", "cotal-ai"), cli = join(packageRoot, "dist", "cotal.js");
    if (installed.status !== 0 || !existsSync(cli)) {
      // The overlay records each request's path, not its answer, so a request it passed upstream is counted, not judged.
      const rows = await overlay.close().then((list) => Array.isArray(list) ? list as { path?: unknown }[] : undefined, () => undefined);
      closed = true;
      notReached(`${label}: setup (the release installs from its archives with npm)`, {
        started: installed.started, timedOut: installed.timedOut, seconds: installed.seconds, status: installed.status ?? -1,
        overlayRequests: rows?.length ?? -1, upstreamRequests: rows ? rows.filter((row) => typeof row.path === "string" && !row.path.startsWith("__candidate/")).length : -1,
      });
    }
    console.log(`claude turn: ${label}: installSeconds=${installed.seconds}`);
    const cotal = (args: string[]) => run(process.execPath, [cli, ...args], { cwd: dirs.project, env }, 120_000);
    profile(dirs.home, dirs.config);
    const space = `turn${process.pid}${label === "baseline" ? "b" : "c"}`, server = `nats://127.0.0.1:${await freePort()}`;
    writeFileSync(join(dirs.project, "mesh.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker: { servers: "${server}" }\nchannels:\n  general: { description: First turn. }\n`);
    const anchor = recordSmokeSandbox({ root: dirs.project, cotalHome: dirs.cotal, xdgConfigHome: dirs.config });
    const up = await cotal(["up", "-f", join(dirs.project, "mesh.yaml"), "--server", server, "--detach"]);
    if (up.status !== 0) notReached(`${label}: setup (the installed CLI starts a private mesh)`, { timedOut: up.timedOut, status: up.status ?? -1 });
    down = async () => { const args = ["down", "--yes"]; assertSmokeSandboxDown(anchor, args, { cwd: dirs.project, env }); await cotal(args); };
    // The owner's client is the installed release's own.
    const owner = await import(pathToFileURL(join(packageRoot, "node_modules", "@cotal-ai", "workspace", "dist", "owner-session", "index.js")).href) as
      typeof import("../../packages/workspace/src/owner-session/index.js");
    Object.assign(process.env, { HOME: dirs.home, XDG_CONFIG_HOME: dirs.config, COTAL_HOME: dirs.cotal });
    process.chdir(dirs.project);
    const mesh = await owner.openLiveMesh({ space, server, log: () => {}, stop: () => {}, startManager: async () => "", recordedManager: async () => undefined });
    try { return await seatTurn(mesh, join(dirs.project, "seat"), provider, label === "baseline"); }
    finally { await mesh.close().catch(() => {}); }
  } finally {
    try { await down?.(); } catch { console.log(`claude turn: ${label}: the private mesh could not be stopped`); }
    if (!closed) await overlay.close().catch(() => {});
  }
}

/** A Claude Code profile as an operator's would be after its first start, and the names the Manager passes to seats. */
function profile(home: string, config: string): void {
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } } }), { mode: 0o600 });
  mkdirSync(join(home, ".claude"), { mode: 0o700 });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }), { mode: 0o600 });
  mkdirSync(join(config, "cotal"), { recursive: true, mode: 0o700 });
  writeFileSync(join(config, "cotal", "config.json"), JSON.stringify({ spawn: { env: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL"] } }));
}

type OwnerMesh = Awaited<ReturnType<typeof import("../../packages/workspace/src/owner-session/index.js").openLiveMesh>>;
/** One Claude Code seat, and one owner turn once its card says it takes turns. */
async function seatTurn(mesh: OwnerMesh, cwd: string, provider: MockProvider, sendUnserved: boolean): Promise<Run> {
  const token = `FIRST${process.hrtime.bigint().toString(36).toUpperCase()}`;
  const frames: boolean[] = [];
  const stopFollow = mesh.followFrames((frame) => { if (frame.plane === "events") frames.push(frame.events.some((event) => event.type === "RUN_STARTED")); });
  try {
    mkdirSync(cwd, { mode: 0o700 });
    const seat = await mesh.spawn({ name: "claude-turn", agent: "claude", model: MODEL, cwd }).catch(() => undefined);
    const serving = seat ? Boolean(await until(() => mesh.served(seat)?.turn === true || undefined, 120_000)) : false;
    if (!seat || (!serving && !sendUnserved)) return { joined: Boolean(seat), serving, sent: false, started: false, received: false };
    const at = Date.now(), seen = frames.length;
    const sent = await mesh.agentCall(seat, "turn", { text: `Reply with the token. ECHO:${token}` }).then(() => true, () => false);
    const started = sent ? Boolean(await until(() => frames.slice(seen).some(Boolean) || undefined, 60_000)) : false;
    const received = provider.requests().some((request) => request.at >= at && request.text.includes(token));
    await mesh.despawn(seat).catch(() => {});
    return { joined: true, serving, sent, started, received };
  } finally { stopFollow(); }
}

const root = mkdtempSync(join(tmpdir(), "claude-turn-"));
let provider: MockProvider | undefined;
try {
  const bin = process.env.CLAUDE_LOAD_BIN, packDir = process.env.CLAUDE_LOAD_PACK_DIR;
  const pinFile = JSON.parse(readFileSync(join(import.meta.dirname, "claude-load-pin.json"), "utf8")) as { claudeCode?: unknown; turnBaseline?: { version?: unknown; integrity?: Record<string, unknown> } };
  if (!bin || !isAbsolute(bin) || !existsSync(bin)) notReached("setup (CLAUDE_LOAD_BIN names the pinned claude)");
  if (!packDir || !isAbsolute(packDir) || !existsSync(packDir)) notReached("setup (CLAUDE_LOAD_PACK_DIR names the pack)");
  mkdirSync(join(root, "version"), { mode: 0o700 });
  const claudeVersion = spawnSync(bin!, ["--version"], { cwd: join(root, "version"), env: { PATH: process.env.PATH ?? "", HOME: join(root, "version"), ...smokeTelemetryOff }, encoding: "utf8", timeout: 30_000 }).stdout?.trim().split(/\s/)[0];
  if (typeof pinFile.claudeCode !== "string" || claudeVersion !== pinFile.claudeCode) notReached("setup (the claude given is the pinned version)");
  provider = await startMockProvider([MODEL]);

  const candidate = join(root, "candidate-archives");
  mkdirSync(candidate, { mode: 0o700 });
  const packed = await firstTurn("packed release", candidate, packedRelease(packDir!, candidate), bin!, provider, join(root, "candidate"));
  grade("the packed release's Claude Code seat joins and serves turns", packed.serving, { joined: packed.joined, serving: packed.serving });
  if (packed.serving) grade("the packed release's first owner turn starts a run the model receives", packed.sent && packed.started && packed.received,
    { sent: packed.sent, runStarted: packed.started, modelReceived: packed.received });
  else grade("the packed release's first owner turn starts a run the model receives", undefined);

  const baselineArchives = join(root, "baseline-archives");
  mkdirSync(baselineArchives, { mode: 0o700 });
  const baselineVersion = await baselineRelease(pinFile.turnBaseline, baselineArchives).catch((error) => { if (error instanceof NotReached) return undefined; throw error; });
  const label = `baseline: the ${String(pinFile.turnBaseline?.version)} release's seat never takes turns and its first owner turn reaches no model`;
  if (baselineVersion === undefined) grade(label, undefined);
  else {
    const baseline = await firstTurn("baseline", baselineArchives, baselineVersion, bin!, provider, join(root, "baseline")).catch((error) => { if (error instanceof NotReached) return undefined; throw error; });
    if (!baseline?.joined) grade(label, undefined, { joined: false });
    else grade(label, !baseline.serving && !baseline.started && !baseline.received,
      { serving: baseline.serving, sent: baseline.sent, runStarted: baseline.started, modelReceived: baseline.received });
  }
} catch (error) {
  if (!(error instanceof NotReached)) grade("the cells ran to their end", false, { error: (error as Error).name });
} finally {
  await provider?.close().catch(() => {});
  try { rmSync(root, { recursive: true, force: true }); } catch { console.log("claude turn: the scratch folder could not be removed"); }
}
const complete = passed === EXPECTED && failed === 0 && notReachedCount === 0;
console.log(`claude turn: ${passed}/${EXPECTED} graded lines passed${complete ? "" : `; ${passed} passed, ${failed} failed, ${notReachedCount} not reached`}`);
process.exitCode = complete ? 0 : 1;
