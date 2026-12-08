/**
 * `cotal setup` asks for the destination, the application, the runtimes, the project folder and the
 * space. This suite drives the built binary in a sandboxed home whose connectors are seeded once,
 * with a PATH that holds `codex` and `tmux` (stand-ins) and not `claude` or `cmux`. A stand-in npm
 * registry serves the tmux and herdr runtimes packed from this checkout.
 *
 * Scripted: every input is a flag, a missing one is refused before anything is written with the
 * missing flags to add to the original command, a bad space name or harness gets a remedy, Cloud is
 * refused with the route a Cloud space takes today, and a refusal leaves the sandbox as it was. A local space is prepared
 * the way `space create` prepares it, its default persona lands in the project's `.cotal/agents`,
 * and the application becomes the space's `harness` preference, and yours when you have none. A
 * rerun changes nothing. A harness
 * whose host tool is missing leaves the rest saved and the result partial. A self-hosted space is
 * one registered here, whose root is the project, or one registered from a connection file; either
 * way the persona lands in the catalog `cotal spawn` reads for that space. Without `--runtime` no
 * runtime beyond `pty` is set up. A named runtime is installed at this cotal's version and its
 * provider is asked whether it answers; an unknown name or a missing host tool is refused before
 * anything is written, and a runtime left unnamed is never removed.
 *
 * On a terminal: Cloud can be chosen, a Cloud space registered here is set up in the project folder
 * the terminal asks for, every answer is shown before the save,
 * Change asks again with the answers kept, Cancel saves nothing, and a missing project folder is
 * created only after the operator agrees. Installed runtimes and those whose host tool is found
 * start selected, and a selected runtime whose host tool is missing is reported and not installed.
 *
 * Needs `nats-server` on PATH. Linux and macOS run the terminal cells under a pty.
 *
 * Run: pnpm smoke:setup-destination
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, listenOn, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { clean, nodePty, wait, type Pty } from "./_console-pty.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const home = mkdtempSync(join(tmpdir(), "cotal-setup-destination-"));
// Set before the workspace is imported: it reads COTAL_HOME on each call.
process.env.COTAL_HOME = join(home, ".cotal");
const xdg = join(home, ".config");
process.env.XDG_CONFIG_HOME = xdg;
mkdirSync(process.env.COTAL_HOME, { recursive: true });
const { COTAL_CLOUD_IDP, findMesh, findPreparedSpace, loadExtensionsManifest, loadMeshes, readPreferences, recordMesh, resolveMeshTarget, resolveOnPath } = await import("@cotal-ai/workspace");
const { loadAgentFile } = await import("@cotal-ai/core");
const { userExchangeIssuer } = await import("../src/commands/meshes-add.js");
const { check, finish } = createSuite();

// A PATH with node, nats-server and stand-ins for `codex` and `tmux`, and no `claude` or `cmux`.
// `herdr` 0.7.0, older than the runtime drives, and `orca`, which the registry does not serve, are
// put on PATH only for the cells that name them.
const bin = join(home, "bin");
const more = join(home, "bin-more");
mkdirSync(bin);
mkdirSync(more);
const natsServer = resolveOnPath("nats-server");
if (!natsServer) {
  console.error("needs nats-server on PATH");
  process.exit(1);
}
symlinkSync(natsServer, join(bin, process.platform === "win32" ? "nats-server.exe" : "nats-server"));
// Do not expose ambient POSIX tools: `/usr/bin/orca` can be the GNOME screen reader.
if (process.platform !== "win32") {
  symlinkSync(process.execPath, join(bin, "node"));
  for (const name of ["npm", "sh", "ps", "mkdir", ...(process.platform === "linux" ? ["getent", "python3"] : [])]) {
    const executable = resolveOnPath(name);
    if (!executable) throw new Error(`setup fixture requires ${name} on the host PATH`);
    symlinkSync(executable, join(bin, name));
  }
}
function tool(dir: string, name: string, out = ""): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${out ? `echo ${out}\n` : ""}exit 0\n`);
  chmodSync(join(dir, name), 0o755);
  writeFileSync(join(dir, `${name}.cmd`), `@${out ? `echo ${out}` : "exit /b 0"}\r\n`);
}
const codexStandIn = join(bin, "codex-fixture.cjs");
writeFileSync(codexStandIn, `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const state = path.join(process.env.HOME, ".codex-fixture.json");
const saved = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : {};
if (args.join(" ") === "plugin marketplace list") console.log(saved.market ? "cotal-mesh" : "");
else if (args.join(" ") === "plugin marketplace list --json") {
  console.log(JSON.stringify({ marketplaces: saved.market ? [{ name: "cotal-mesh", root: saved.market }] : [] }));
}
else if (args.slice(0, 3).join(" ") === "plugin marketplace add") {
  saved.market = args[3]; fs.writeFileSync(state, JSON.stringify(saved));
} else if (args.join(" ") === "plugin add cotal@cotal-mesh") {
  saved.version = JSON.parse(fs.readFileSync(path.join(saved.market, "plugins/cotal/.codex-plugin/plugin.json"), "utf8")).version;
  fs.writeFileSync(state, JSON.stringify(saved));
} else if (args[0] === "plugin" && args[1] === "list") {
  if (args.join(" ") !== "plugin list --marketplace cotal-mesh") process.exit(1);
  if (saved.version) console.log("cotal@cotal-mesh  installed  " + saved.version);
}
`);
writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${codexStandIn}" "$@"\n`, { mode: 0o755 });
writeFileSync(join(bin, "codex.cmd"), `@"${process.execPath}" "${codexStandIn}" %*\r\n`);
tool(bin, "tmux");
tool(more, "herdr", "herdr 0.7.0");
tool(more, "orca");
// CMUX_BUNDLED_CLI_PATH names the cmux tool inside a cmux terminal, so it is dropped with the rest.
const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && !["FORCE_COLOR", "NO_COLOR", "PATH", "CMUX_BUNDLED_CLI_PATH"].includes(k)));
const env: Record<string, string> = {
  ...(HOST_ENV as Record<string, string>),
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: xdg,
  COTAL_HOME: process.env.COTAL_HOME,
  COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_SKIP_ASSIST: "1",
  COTAL_NO_UPDATE_CHECK: "1",
  DO_NOT_TRACK: "1",
  PATH: [bin, ...(process.platform === "win32" ? [join(process.execPath, "..")] : [])].join(delimiter),
  TERM: "xterm-256color",
};
const commandPrefix = resolveOnPath("cotal", env) ? "cotal" : "pnpm cotal";
if (process.platform !== "win32") {
  check("the baseline PATH exposes the real node/npm and only the declared harness/runtime tools",
    resolveOnPath("node", env) !== undefined && resolveOnPath("npm", env) !== undefined &&
      ["orca", "orca-ide", "herdr", "claude", "cmux"].every((name) => resolveOnPath(name, env) === undefined));
}

// An open broker, one that refuses a bare connect, and a stand-in exchange for a bundle's pins.
const brokers: ReturnType<typeof spawn>[] = [];
const ptys: Pty[] = [];
async function broker(extra: string[]): Promise<string> {
  const port = await freePort();
  const b = spawn(natsServer!, ["-a", "127.0.0.1", "-p", String(port), "-sd", mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)), ...extra], { stdio: "ignore" });
  teardownOnSignal(b);
  brokers.push(b);
  return `nats://127.0.0.1:${port}`;
}
const AUTH_LIVE = await broker(["--user", "u", "--pass", "p"]);
const exchange = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") return void res.end(JSON.stringify({ ok: true, issuer: userExchangeIssuer("hosted") }));
  if (req.url === "/jwks") return void res.end(JSON.stringify({ keys: [{ kid: "k1", kty: "RSA" }] }));
  res.statusCode = 404;
  res.end("{}");
});
const exchangeUrl = `http://127.0.0.1:${await listenOn(exchange, await freePort())}`;
process.on("exit", () => {
  for (const b of brokers) b.kill("SIGKILL");
  for (const p of ptys) p.kill();
  exchange.close();
  rmSync(home, { recursive: true, force: true });
});
const { isReachable } = await import("@cotal-ai/core");
for (let i = 0; i < 50 && !(await isReachable(AUTH_LIVE)); i++) await wait(100);

const run = (args: string[], cwd = home, extraEnv: Record<string, string> = {}) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
const json = async (args: string[], cwd = home, extraEnv: Record<string, string> = {}) => {
  const r = await run([...args, "--json"], cwd, extraEnv);
  let envelope: Record<string, any> | undefined;
  try {
    envelope = JSON.parse(r.stdout);
  } catch {
    envelope = undefined;
  }
  return { ...r, env: envelope };
};
const shown = (r: { status: number | null; stdout: string; stderr: string }) => ({ status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 600) });
const refused = (r: Awaited<ReturnType<typeof json>>, exit: number, code: string) => r.status === exit && r.env?.outcome === "refused" && r.env.error?.code === code;
/** Every file under the home except the seeded extensions, so a refusal can be shown to write nothing. */
function files(dir = home): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const rel = relative(home, path);
    if (rel === join(".config", "cotal", "extensions") || rel === join(".config", "cotal", "seed") || rel === "bin") continue;
    if (statSync(path).isDirectory()) out.push(`${rel}/`, ...files(path));
    else out.push(rel);
  }
  return out.sort();
}
const project = (name: string) => {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const harnessOf = (space: string) => readPreferences().spaces[space]?.harness;
const literal = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

// The connectors setup offers, seeded once into this sandbox.
const seeded = spawnSync(process.execPath, [BIN, "ext", "seed"], { cwd: home, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "", COTAL_ALLOW_CHECKOUT_SEED: "1" }, encoding: "utf8", timeout: 300_000 });
if (seeded.status !== 0) {
  console.error(`✗ seeding the connectors failed: ${seeded.stderr.slice(-800)}`);
  process.exit(1);
}

// Status qualifies the interactive command and points scripts to setup help.
{
  const state = join(home, ".codex-fixture.json");
  for (const label of ["not installed", "stale"]) {
    if (label === "stale") writeFileSync(state, JSON.stringify({ version: "0.0.0+fixture" }));
    const status = await run(["status", "--plain"]);
    const row = status.stdout.split("\n").find(line => line.startsWith("  Codex plugin:"));
    check(`headless status points a ${label} Codex plugin to scripted setup help`, status.status === 0 &&
      row?.trim().replace(/\s+/g, " ") === `Codex plugin: ${label} - run \`cotal setup\` in a terminal, or see \`cotal setup --help\` for scripted setup`, row ?? shown(status));
  }
  rmSync(state);
}

// A stand-in npm registry serving the official tmux and herdr runtimes, packed from this checkout,
// at this cotal's version, beside a newer `latest` that has no tarball, so an install that resolves
// to the newest fails. Every other package is not found. Set after the seed, so only the runtime
// installs read it.
const REPO = join(import.meta.dirname, "..", "..", "..");
const installationDocs = readFileSync(join(REPO, "docs", "cli-installation.mdx"), "utf8");
const setupDocs = readFileSync(join(REPO, "docs", "self-hosted-mesh.mdx"), "utf8");
check("the unattended Windows setup guide uses the cmd shim and accepts the npx install prompt",
  /^```powershell\nnpx\.cmd -y cotal-ai setup --destination local .* --no-input\nnpx\.cmd -y cotal-ai up .*\n```$/m.test(setupDocs));
const VERSION = (JSON.parse(readFileSync(join(REPO, "bin", "package.json"), "utf8")) as { version: string }).version;
const NEWER = "99.0.0";
const packed = mkdtempSync(join(tmpdir(), "cotal-setup-runtimes-"));
const served = new Map<string, { manifest: Record<string, unknown>; file: string; integrity: string; shasum: string }>();
for (const name of ["tmux", "herdr"]) {
  const dir = join(REPO, "extensions", name);
  const pack = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packed, dir], { encoding: "utf8", shell: process.platform === "win32" });
  if (pack.status !== 0) {
    console.error(`✗ packing ${dir} failed: ${pack.stderr.slice(-800)}`);
    process.exit(1);
  }
  const [info] = JSON.parse(pack.stdout) as { name: string; version: string; filename: string; integrity: string; shasum: string }[];
  if (info!.version !== VERSION) {
    console.error(`✗ ${info!.name} is ${info!.version} and this cotal is ${VERSION}`);
    process.exit(1);
  }
  served.set(info!.name, { manifest: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), file: info!.filename, integrity: info!.integrity, shasum: info!.shasum });
}
const registryServer = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? "").split("?")[0]!.slice(1));
  const tarball = [...served.values()].find((p) => path === `tarballs/${p.file}`);
  if (tarball) return void res.end(readFileSync(join(packed, tarball.file)));
  const pkg = served.get(path);
  if (!pkg) {
    res.statusCode = 404;
    return void res.end(JSON.stringify({ error: "not found" }));
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({
    _id: path,
    name: path,
    "dist-tags": { latest: NEWER },
    versions: {
      [VERSION]: { ...pkg.manifest, _id: `${path}@${VERSION}`, dist: { tarball: `${registry}/tarballs/${pkg.file}`, integrity: pkg.integrity, shasum: pkg.shasum } },
      [NEWER]: { ...pkg.manifest, version: NEWER, _id: `${path}@${NEWER}`, dist: { tarball: `${registry}/tarballs/missing-${NEWER}.tgz`, integrity: pkg.integrity, shasum: pkg.shasum } },
    },
  }));
});
const registry = `http://127.0.0.1:${await listenOn(registryServer, await freePort())}`;
Object.assign(env, { npm_config_registry: `${registry}/`, npm_config_cache: join(packed, "cache"), npm_config_update_notifier: "false" });
process.on("exit", () => {
  registryServer.close();
  rmSync(packed, { recursive: true, force: true });
});
const withMore = { PATH: [more, env.PATH].join(delimiter) };
const installed = (pkg: string) => loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);

const FULL = (space: string, dir: string, harness = "codex") => ["setup", "--destination", "local", "--harness", harness, "--project", dir, "--space", space];

if (process.getuid && process.getuid() !== 0) {
  const dir = project("p-readonly");
  chmodSync(dir, 0o500);
  try {
    const setup = await json([...FULL("readonly-test", dir), "--yes"], dir);
    check("setup recommends --project for a writable destination", refused(setup, 2, "PERMISSION_DENIED")
      && setup.env?.error?.remedy?.endsWith("pass --project <dir>") && !existsSync(join(dir, ".cotal")), shown(setup));
    const create = await json(["space", "create", "readonly-test", "--root", dir], dir);
    check("space create recommends --root for a writable destination", refused(create, 2, "PERMISSION_DENIED")
      && create.env?.error?.remedy?.endsWith("pass --root <dir>") && !existsSync(join(dir, ".cotal")), shown(create));
  } finally { chmodSync(dir, 0o700); }
}

// ── A script names every input, and a refusal writes nothing ──────────────────────────────────────
{
  const dirs = { cloud: project("p-cloud"), mars: project("p-mars"), harness: project("p-harness"), name: project("p-name"), file: project("p-file"), runtime: project("p-runtime") };
  const blocker = join(home, "project-blocker");
  writeFileSync(blocker, "keep");
  const before = files();
  const missing = await json(["setup", "--destination", "local"]);
  check("a script missing inputs is USAGE_INVALID, exit 1, naming each missing flag",
    refused(missing, 1, "USAGE_INVALID") && /--harness, --project, --space/.test(missing.env?.error?.message ?? "") && missing.env?.error?.remedy === "repeat your original setup command, adding `--harness <connector> --project <dir> --space <name>` with your values", shown(missing));
  for (const value of ["", "   "]) {
    const blank = await json([...FULL("empty-project", value), "--configure-only", "--yes"], dirs.name);
    check(`setup refuses a ${value.length ? "whitespace-only" : "zero-length"} project before preparing a folder`,
      refused(blank, 1, "USAGE_INVALID") && blank.env?.error?.message === "--project cannot be empty" && /--project \./.test(blank.env.error.remedy ?? "")
      && !existsSync(join(dirs.name, value, ".cotal")) && findPreparedSpace("empty-project") === undefined, shown(blank));
  }
  const missingHosted = await json(["setup", "--destination", "self-hosted", "--harness", "codex", "--space", "ok1"]);
  check("a self-hosted setup missing only --project keeps its other inputs",
    refused(missingHosted, 1, "USAGE_INVALID") && /pass --project$/.test(missingHosted.env?.error?.message ?? "")
      && missingHosted.env?.error?.remedy === "repeat your original setup command, adding `--project <dir>` with your values", shown(missingHosted));
  const yes = await run(["setup", "--yes"], home);
  check("setup --yes alone lists both destination choices and the missing flags without command help",
    yes.status === 1 && /pass --destination, --harness, --project, --space/.test(yes.stderr) &&
    yes.stderr.includes("--destination <local|self-hosted> --harness <connector>") && !/^Usage$/m.test(yes.stderr), shown(yes));
  const cloud = await json(FULL("c1", dirs.cloud).map((a) => (a === "local" ? "cloud" : a)));
  check("--destination cloud keeps the original setup options when correcting the destination",
    refused(cloud, 2, "UNSUPPORTED") && /no separate Cloud destination/.test(cloud.env?.error?.message ?? "") && /If your Cloud space is missing, sign in with `cotal login`.*original setup command, replace `--destination cloud` with `--destination self-hosted`.*--space <name>.*keep your other options/.test(cloud.env?.error?.remedy ?? ""), shown(cloud));
  const cloudAlone = await json(["setup", "--destination", "cloud"]);
  check("--destination cloud alone names the missing scripted inputs without changing the refusal", refused(cloudAlone, 2, "UNSUPPORTED") && /--space <name>.*--harness <connector>.*--project <dir>/.test(cloudAlone.env?.error?.remedy ?? ""), shown(cloudAlone));
  const mars = await json(FULL("m1", dirs.mars).map((a) => (a === "local" ? "mars" : a)));
  check("an unknown destination is USAGE_INVALID", refused(mars, 1, "USAGE_INVALID") && /local or self-hosted/.test(mars.env?.error?.message ?? ""), shown(mars));
  const harness = await json(FULL("h1", dirs.harness, "nope"));
  check("an unknown harness is USAGE_INVALID, naming the installed ones and cotal ext add",
    refused(harness, 1, "USAGE_INVALID") && /no harness "nope"; known harnesses: .*codex/.test(harness.env?.error?.message ?? "") && /`cotal ext add <npm-package>`/.test(harness.env?.error?.remedy ?? ""), shown(harness));
  const absent = await json(FULL("a1", join(home, "absent")));
  check("a script's project folder must exist: USAGE_INVALID", refused(absent, 1, "USAGE_INVALID") && /is not a directory/.test(absent.env?.error?.message ?? "") && !existsSync(join(home, "absent")), shown(absent));
  for (const path of [blocker, join(blocker, "child")]) {
    const blocked = await json([...FULL("blocked-project", path), "--yes", "--configure-only"]);
    check(`setup refuses a ${path === blocker ? "file" : "path beneath a file"} before preparing the space`, refused(blocked, 1, "USAGE_INVALID") &&
      blocked.env?.error?.remedy === "pass an existing directory with --project" && readFileSync(blocker, "utf8") === "keep" && findPreparedSpace("blocked-project") === undefined, shown(blocked));
  }
  const name = await json(FULL("bad name", dirs.name));
  check("a space name that is not a token is USAGE_INVALID, with the name respelled as the remedy",
    refused(name, 1, "USAGE_INVALID") && name.env?.error?.remedy === "pass --space bad_name, or another name of letters, digits, - and _", shown(name));
  const homeProject = await json(FULL("h2", home));
  check("the home folder is no project: CONFLICT naming --project", refused(homeProject, 2, "CONFLICT") && /--project <dir>/.test(homeProject.env?.error?.remedy ?? ""), shown(homeProject));
  const fileLocal = await json([...FULL("f1", dirs.file), "--connection-file", join(home, "x.json")]);
  check("--connection-file with a local destination is USAGE_INVALID", refused(fileLocal, 1, "USAGE_INVALID"), shown(fileLocal));
  const runtime = await json([...FULL("r1", dirs.runtime), "--runtime", "bogus"]);
  check("an unknown --runtime is USAGE_INVALID, naming the runtimes setup offers",
    refused(runtime, 1, "USAGE_INVALID") && /--runtime bogus is not a runtime: pass pty, orca, tmux, cmux, herdr/.test(runtime.env?.error?.message ?? ""), shown(runtime));
  const noTool = await json([...FULL("r2", dirs.runtime), "--runtime", "cmux"]);
  check("a --runtime whose host tool is not on PATH is DEPENDENCY_UNAVAILABLE, naming the tool",
    refused(noTool, 2, "DEPENDENCY_UNAVAILABLE") && /the cmux runtime drives cmux, which is not on PATH/.test(noTool.env?.error?.message ?? "") && installed("@cotal-ai/cmux") === undefined, shown(noTool));
  check("no refusal wrote anything", JSON.stringify(files()) === JSON.stringify(before), { before, after: files() });
}

// ── A local space ─────────────────────────────────────────────────────────────────────────────────
{
  const dir = project("research");
  const first = await json(FULL("research", dir));
  const r = first.env?.result;
  const written = (r?.written ?? []).map((w: { what: string }) => w.what);
  check("a local setup is ok, exit 0, and prepares the space as space create does",
    first.status === 0 && first.env?.outcome === "ok" && r?.spaceState === "created" && findPreparedSpace("research")?.root === dir && existsSync(join(dir, ".cotal")), shown(first));
  check("it lists what it wrote: the prepared space, the default persona and the harness preference",
    ["prepared space", "default persona", "harness preference of research"].every((w) => written.includes(w)), written);
  const runtimes = (r?.runtimes ?? []) as { name: string; state: string; selected: boolean; tool: { found: string | null } | null }[];
  check("without --runtime only pty is set up, and each official runtime is listed with its host tool",
    runtimes.map((x) => `${x.name}:${x.state}:${x.selected}`).join() === "pty:built-in:true,orca:left-out:false,tmux:left-out:false,cmux:left-out:false,herdr:left-out:false"
      && runtimes.find((x) => x.name === "tmux")?.tool?.found === "tmux" && runtimes.find((x) => x.name === "cmux")?.tool?.found === null && installed("@cotal-ai/tmux") === undefined, runtimes);
  const persona = join(dir, ".cotal", "agents", "default.md");
  check("the default persona lands in the project's .cotal/agents and parses", existsSync(persona) && loadAgentFile(persona).name === "default_agent");
  check("the application is the space's harness preference", harnessOf("research") === "codex", readPreferences().spaces);
  check("with no harness of your own, setup records the application as yours and lists the write",
    readPreferences().defaults.harness === "codex" && written.includes("your harness preference"), { defaults: readPreferences().defaults, written });
  check("the next command is cotal up in the project", r?.next?.command === `${commandPrefix} up` && r.next.cwd === dir, r?.next);
  const space = await json(["space"]);
  check("cotal space lists it as prepared in the project", space.env?.result?.prepared?.some((p: { space: string; root: string }) => p.space === "research" && p.root === dir), shown(space));

  const before = files();
  const again = await json(FULL("research", dir));
  check("a rerun refreshes the Codex plugin, exits 0, and creates no new files",
    again.status === 0 && again.env?.outcome === "ok" && again.env.result.actions.length === 1 && again.env.result.actions[0].action === "codex-plugin" && again.env.result.spaceState === "prepared" && again.env.result.written.length === 0 && JSON.stringify(files().filter((f) => !f.endsWith("setup.log"))) === JSON.stringify(before.filter((f) => !f.endsWith("setup.log"))), shown(again));
  const plain = await run([...FULL("research", dir), "--plain"]);
  check("its plain report names the refreshed setup and already prepared space", plain.status === 0 && /set up research for codex/.test(plain.stdout) && /already prepared/.test(plain.stdout), shown(plain));

  const startedRoot = project("started-here");
  recordMesh({ space: "startedspace", server: "nats://127.0.0.1:4997", root: startedRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const started = await json(FULL("startedspace", startedRoot));
  check("a past local registration with an offline broker is reported as stopped and kept",
    started.status === 0 && started.env?.result.spaceState === "stopped" && started.env.result.next.command === `${commandPrefix} up` && started.env.result.next.cwd === startedRoot && findPreparedSpace("startedspace") === undefined, shown(started));

  const other = await json(FULL("research2", dir));
  check("a second space in the same project is CONFLICT", refused(other, 2, "CONFLICT") && /already the root of "research"/.test(other.env?.error?.message ?? ""), shown(other));
  check("...and its next step inspects the existing space or creates the new one in another folder",
    other.env?.error?.remedy === 'inspect what uses this folder with `cotal space show research --json`; to create "research2", choose another folder with --project <dir>', other.env?.error);
  const moved = await json(FULL("research", project("elsewhere")));
  check("the same space in another folder is CONFLICT, naming where it is prepared", refused(moved, 2, "CONFLICT") && literal(`already prepared in ${dir}`).test(moved.env?.error?.message ?? ""), shown(moved));
}

{
  const dir = project("corrected-name");
  const base = ["setup", "--destination", "local", "--harness", "codex", "--project", dir];
  const bad = await json([...base, "--space=-my.space"]);
  const remedy = bad.env?.error?.remedy;
  check("a respelled local name does not start with a hyphen",
    refused(bad, 1, "USAGE_INVALID") && remedy === "pass --space my_space, or another name of letters, digits, - and _", shown(bad));
  const retry = await json([...base, "--space", /^pass --space ([^,]+),/.exec(remedy ?? "")?.[1] ?? "", "--yes"]);
  check("the suggested name can be used as a flag value and prepared",
    retry.status === 0 && retry.env?.result?.space === "my_space" && retry.env.result.spaceState === "created", shown(retry));
  const long = await json([...base, `--space=${"a".repeat(64)}.`]);
  check("setup does not suggest a concrete name too long for a local space",
    refused(long, 1, "USAGE_INVALID") && /^choose a name/.test(long.env?.error?.remedy ?? ""), shown(long));
}

if (process.platform !== "win32") {
  const original = project("workshop's original");
  const other = project("workshop-other");
  const setup = ["setup", "--destination", "local", "--harness", "codex", "--space", "workshop", "--yes", "--configure-only", "--plain"];
  const prepared = await run([...setup, "--project", "."], original);
  check("configure-only prepares the original project", prepared.status === 0, shown(prepared));
  const mismatch = await run([...setup, "--project", "."], other);
  const option = /rerun setup with `(--project [^`]+)`, or choose another --space name/.exec(mismatch.stderr)?.[1];
  check("configure-only refuses another root without writing or suggesting startup or forget", mismatch.status === 2 && option !== undefined && !existsSync(join(other, ".cotal")) && !/cotal (?:up|space forget)/.test(mismatch.stderr), shown(mismatch));
  if (option !== undefined) {
    const retry = spawnSync("sh", ["-c", `exec "$@" ${option}`, "setup-retry", process.execPath, BIN, ...setup], { cwd: other, env, encoding: "utf8", timeout: 180_000 });
    check("the printed project option works as written from the other directory", retry.status === 0 && /already prepared/.test(retry.stdout), shown(retry));
  }
}

// A confirmed scripted local setup creates its explicitly named project folder.
{
  const parent = join(home, "new-project");
  const dir = join(parent, "nested");
  const previousUmask = process.umask(0o000);
  const creating = json([...FULL("new-project", dir), "--yes"]);
  process.umask(previousUmask);
  const created = await creating;
  check("--yes creates a missing local project and prepares its default persona",
    created.status === 0 && findPreparedSpace("new-project")?.root === dir &&
      existsSync(join(dir, ".cotal", "agents", "default.md")) &&
      created.env?.result?.written?.some((w: { what: string }) => w.what === "project folder"), shown(created));
  if (process.platform !== "win32")
    check("setup makes each missing project directory private under umask 000", created.status === 0 && [parent, dir].every((path) => (statSync(path).mode & 0o777) === 0o700));
  const file = join(home, "project-file");
  writeFileSync(file, "keep");
  const rejected = await json([...FULL("project-file", file), "--yes"]);
  check("--yes still refuses an existing non-directory without changing it",
    refused(rejected, 1, "USAGE_INVALID") && readFileSync(file, "utf8") === "keep", shown(rejected));
}

// ── A harness whose host tool is missing ──────────────────────────────────────────────────────────
if (process.platform !== "win32") {
  const example = installationDocs.split(/^```/m)
    .find((block) => block.startsWith("bash\n") && /^cotal setup --destination local .* --no-input$/m.test(block))
    ?.slice("bash\n".length);
  const dir = join(home, "scripted-research");
  check("the documented local example starts without its project folder", example !== undefined && !existsSync(dir));
  if (example !== undefined) {
    const runExample = spawnSync("sh", ["-ec", `node=$1; cli=$2
cotal() { "$node" "$cli" "$@"; }
${example.replaceAll("research", "scripted-research")}`, "setup-example", process.execPath, BIN],
    { cwd: home, env, encoding: "utf8", timeout: 180_000 });
    check("the documented local example creates its folder and saves preparation before reporting missing Claude",
      runExample.status === 4 && /saved scripted-research; claude is not set up yet/.test(runExample.stdout) &&
      existsSync(join(dir, ".cotal", "agents", "default.md")), shown(runExample));
  }
} else {
  const example = installationDocs.split(/^```/m)
    .find((block) => block.startsWith("powershell\n") && /^cotal\.cmd setup --destination local .* --no-input$/m.test(block))
    ?.slice("powershell\n".length);
  const dir = join(home, "scripted research");
  check("the documented PowerShell example starts without its project folder", example !== undefined && !existsSync(dir));
  if (example !== undefined) {
    const script = `$ErrorActionPreference = 'Stop'
Set-Variable HOME $env:HOME -Force
$env:Path = "$env:SETUP_EXAMPLE_BIN;$env:Path"
${example.replace("'research'", "'scripted research'").replace("--space research", "--space ps-research")}
exit $LASTEXITCODE`;
    writeFileSync(join(bin, "cotal.cmd"), `@"${process.execPath}" "${BIN}" %*\r\n`);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const runExample = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Restricted", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { cwd: home, env: { ...env, SETUP_EXAMPLE_BIN: bin }, encoding: "utf8", timeout: 180_000 });
    rmSync(join(bin, "cotal.cmd"));
    check("the documented PowerShell example saves preparation under Restricted in a path with spaces",
      runExample.status === 4 && /saved ps-research; claude is not set up yet/.test(runExample.stdout) &&
      existsSync(join(dir, ".cotal", "agents", "default.md")), shown(runExample));
  }
}

{
  const dir = project("p-claude");
  const intake = await openTelemetryIntake();
  const partial = await json(FULL("claudespace", dir, "claude"), home, {
    DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url,
  }).finally(async () => {
    await intake.waitForCommand();
    await new Promise<void>(resolve => intake.server.close(() => resolve()));
  });
  const events = intake.received.filter(row => row.event === "command"), [event] = events;
  check("an unavailable setup application sends only a fixed diagnostic", events.length === 1 && event?.command === "setup" &&
    event.outcome === "error" && event.exitCode === 4 && event.errorCode === "OPERATION_PARTIAL" &&
    event.errorMessage === "the selected agent application was unavailable during setup" && event.errorStack === null &&
    !JSON.stringify(event).includes(dir) && !JSON.stringify(event).includes("claudespace"));
  check("a harness not on PATH is partial, exit 4, naming the tool",
    partial.status === 4 && partial.env?.outcome === "partial" && partial.env.error?.code === "OPERATION_PARTIAL" && /claude is unavailable/.test(partial.env.error.message) && partial.env.result.harness.missing.join() === "claude", shown(partial));
  check("and the rest is saved: the space, the persona and the preference",
    findPreparedSpace("claudespace")?.root === dir && existsSync(join(dir, ".cotal", "agents", "default.md")) && harnessOf("claudespace") === "claude");
  check("a later setup with another application leaves your own harness as it was",
    readPreferences().defaults.harness === "codex" && !partial.env?.result.written.some((w: { what: string }) => w.what === "your harness preference"), readPreferences().defaults);
  const human = await run(FULL("claudespace", dir, "claude"));
  check("its report does not call the space set up", human.status === 4 && /saved claudespace; claude is not set up yet/.test(human.stdout) && !/already set up/.test(human.stdout), shown(human));
  check("missing application setup points to dependency repair before startup",
    partial.env?.result.next.command === "install or repair claude, then run the same setup again" && /Next\s+install or repair claude/.test(human.stdout), shown(human));
  writeFileSync(join(more, "claude"), "#!/bin/sh\necho claude-banner\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(more, "claude.cmd"), "@echo claude-banner\r\n@exit /b 1\r\n");
  const unhealthy = await run(FULL("claudespace", dir, "claude"), home, { PATH: [more, env.PATH].join(delimiter) });
  check("a present but unhealthy application is unavailable, not missing from PATH",
    unhealthy.status === 4 && /application:\s+claude · unavailable/.test(unhealthy.stdout) && !/claude not on PATH/.test(unhealthy.stdout), shown(unhealthy));
  rmSync(join(more, "claude"));
  rmSync(join(more, "claude.cmd"));
}

// Headless status uses the saved project and harness rather than a command that needs a terminal.
if (process.platform !== "win32") {
  const dir = project("headless pi project");
  const headlessPath = project("headless-bin");
  for (const name of ["node", "npm", "nats-server", "sh", "ps"])
    symlinkSync(resolveOnPath(name, env)!, join(headlessPath, name));
  const headless = { PATH: headlessPath };
  const setup = await run(["setup", "--destination", "local", "--harness", "pi", "--project", ".", "--space", "headless-pi", "--configure-only", "--no-input"], dir, headless);
  check("headless setup saves preparation when pi is missing", setup.status === 4 && harnessOf("headless-pi") === "pi", shown(setup));
  const status = await run(["status"], dir, headless);
  const command = status.stdout.split("\n").map((line) => line.trim()).find((line) => line.includes(" setup --destination local --harness pi "));
  check("headless status gives the install guide and a complete setup command", status.status === 0 && command?.includes(`--project '${dir}' --space headless-pi --configure-only --no-input`) === true && status.stdout.includes("https://docs.cotal.ai/docs/connect-pi/"), shown(status));
  if (command) {
    const cotalBin = project("headless-launcher");
    writeFileSync(join(cotalBin, "cotal"), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(cotalBin, "pnpm"), `#!/bin/sh\nexec "$@"\n`, { mode: 0o755 });
    const follow = (path: string) => spawnSync("/bin/sh", ["-c", command], { cwd: dir, env: { ...env, PATH: [cotalBin, path].join(delimiter) }, encoding: "utf8", timeout: 60_000 });
    const missing = follow(headlessPath);
    check("following the printed command reaches application setup instead of refusing for missing flags", missing.status === 4 && /pi.*PATH/.test(missing.stderr), missing.stderr);
    const piBin = project("headless-pi-bin");
    writeFileSync(join(piBin, "pi"), "#!/bin/sh\necho 0.79.10\n", { mode: 0o755 });
    const completed = follow([piBin, headlessPath].join(delimiter));
    check("after installing pi the same command completes without starting the space", completed.status === 0 && /Configure only/.test(completed.stdout) && findPreparedSpace("headless-pi")?.root === dir, completed.stderr);
  }
}

// ── A self-hosted space ───────────────────────────────────────────────────────────────────────────
{
  const teamRoot = project("team");
  recordMesh({ space: "team", server: "nats://127.0.0.1:4999", root: teamRoot, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const hosted = (space: string, dir: string, extra: string[] = []) => ["setup", "--destination", "self-hosted", "--harness", "codex", "--project", dir, "--space", space, ...extra];
  const notTeam = project("not-team");
  const before = files();
  const elsewhere = await json(hosted("team", notTeam));
  check("a project other than the registration's root is CONFLICT, naming the root", refused(elsewhere, 2, "CONFLICT") && elsewhere.env?.error?.remedy === `pass \`--project ${teamRoot}\``, shown(elsewhere));
  const unknown = await json(hosted("nobody", teamRoot));
  check("an unregistered space with no connection file is TARGET_NOT_FOUND", refused(unknown, 2, "TARGET_NOT_FOUND") && /--connection-file/.test(unknown.env?.error?.remedy ?? ""), shown(unknown));
  const missingBundle = await json(hosted("nobody", notTeam, ["--connection-file", "./absent.json", "--no-input"]));
  check("setup names the unreadable connection file and tells the caller what to pass",
    refused(missingBundle, 1, "USAGE_INVALID") && missingBundle.env?.error?.message === "cannot read --connection-file ./absent.json (ENOENT)" &&
      missingBundle.env.error.remedy === "pass the path to the exported connection bundle with `--connection-file`", shown(missingBundle));
  const local = await json(hosted("research", join(home, "research")));
  check("a space prepared here is not self-hosted: CONFLICT", refused(local, 2, "CONFLICT") && /--destination local/.test(local.env?.error?.remedy ?? ""), shown(local));
  check("those refusals wrote nothing", JSON.stringify(files()) === JSON.stringify(before));

  const intake = await openTelemetryIntake();
  try {
    const marker = "fixture-folder-marker", wrongRoot = project(`other ${marker}`);
    const wrong = await json(hosted("team", wrongRoot), notTeam, { DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url });
    await intake.waitForCommand();
    const event = intake.received.find(row => row.event === "command");
    check("a hosted project mismatch names the requested folder only locally", refused(wrong, 2, "CONFLICT") && wrong.stdout.includes(marker) &&
      event?.errorCode === "CONFLICT" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(intake.received).includes(marker), shown(wrong));
  } finally { intake.server.close(); }
  const ok = await json(hosted("team", teamRoot));
  const target = resolveMeshTarget(home, { space: "team" });
  check("a registered space is set up where spawn reads its personas",
    ok.status === 0 && ok.env?.result.spaceState === "registered" && existsSync(join(target.personaRoot, "default.md")) && target.root === teamRoot, { run: shown(ok), personaRoot: target.personaRoot });
  check("its next command is spawn in that space", ok.env?.result.next.command === `${commandPrefix} spawn --space team` && ok.env.result.next.cwd === null, ok.env?.result.next);

  const catalogCustodyRoot = project("catalog-custody");
  const catalogProject = project("catalog-project");
  const sentinelCredsPath = join(catalogCustodyRoot, ".cotal", "auth", "spaces", "catalog-team", "user-auth", "sentinel.creds");
  mkdirSync(join(sentinelCredsPath, ".."), { recursive: true });
  writeFileSync(sentinelCredsPath, "fixture-sentinel", { mode: 0o600 });
  recordMesh({
    space: "catalog-team", server: "nats://127.0.0.1:4997", root: catalogCustodyRoot, catalogRoot: catalogCustodyRoot,
    mode: "user", origin: "catalog", catalogOwner: "fixture-account", catalogId: "catalog-space", catalogSlug: "catalog-team",
    userAuth: { provider: "cotal", idp: { url: "https://idp.example.test", issuer: "https://idp.example.test", audience: "cotal-mesh" }, endpoints: { url: "https://auth.example.test" }, remote: true, sentinelCredsPath },
    ts: new Date(0).toISOString(),
  });
  const bound = await json(hosted("catalog-team", catalogProject));
  const boundEntry = findMesh("catalog-team");
  const boundTarget = resolveMeshTarget(home, { space: "catalog-team" });
  check("a discovered signed-in space binds its project root without moving catalog custody",
    bound.status === 0 && bound.env?.result.spaceState === "bound" && boundEntry?.root === catalogProject && boundEntry.catalogRoot === catalogCustodyRoot &&
      boundEntry.userAuth?.sentinelCredsPath === sentinelCredsPath && existsSync(sentinelCredsPath), { run: shown(bound), entry: boundEntry });
  check("the bound project is the persona root while the catalog sentinel remains outside it",
    boundTarget.root === catalogProject && boundTarget.personaRoot === join(catalogProject, ".cotal", "agents") &&
      existsSync(join(boundTarget.personaRoot, "default.md")) && !sentinelCredsPath.startsWith(catalogProject), boundTarget);
  const boundAgain = await json(hosted("catalog-team", catalogProject));
  check("the same discovered project binding refreshes the plugin without rebinding", boundAgain.status === 0 && boundAgain.env?.outcome === "ok" && boundAgain.env.result.actions.length === 1 && boundAgain.env.result.actions[0].action === "codex-plugin" && boundAgain.env.result.spaceState === "registered", shown(boundAgain));
  const otherCatalogProject = project("catalog-project-other");
  const rebound = await json(hosted("catalog-team", otherCatalogProject));
  check("a discovered space already bound to another project refuses instead of moving again",
    refused(rebound, 2, "CONFLICT") && rebound.env?.error?.remedy === `pass \`--project ${catalogProject}\`` && findMesh("catalog-team")?.root === catalogProject, shown(rebound));
  const controlProject = join(process.env.COTAL_HOME!, "catalog-project");
  mkdirSync(controlProject, { recursive: true });
  recordMesh({ ...boundEntry!, space: "catalog-control", root: catalogCustodyRoot, catalogRoot: catalogCustodyRoot, catalogSlug: "catalog-control", userAuth: { ...boundEntry!.userAuth!, sentinelCredsPath } });
  const control = await json(hosted("catalog-control", controlProject));
  check("a discovered space still refuses a project inside the Cotal control directory",
    refused(control, 2, "CONFLICT") && findMesh("catalog-control")?.root === catalogCustodyRoot && !existsSync(join(controlProject, ".cotal")), shown(control));

  const userRoot = project("hosted-root");
  const bundle = {
    space: "hosted",
    server: AUTH_LIVE,
    tlsRequired: false,
    userAuth: { provider: "cotal", idp: { url: "https://idp.example.test/", issuer: "https://idp.example.test/", audience: "cotal-mesh" }, endpoints: { url: exchangeUrl } },
    sentinelCreds: "-----BEGIN NATS USER JWT-----\nsentinel-material\n------END NATS USER JWT------",
  };
  const file = join(home, "hosted.json");
  writeFileSync(file, JSON.stringify(bundle));
  const wrongName = await json(hosted("other", userRoot, ["--connection-file", file]));
  check("a connection file for another space is CONFLICT", refused(wrongName, 2, "CONFLICT") && /"hosted"/.test(wrongName.env?.error?.message ?? "") && findMesh("other") === undefined, shown(wrongName));
  const help = await run(["setup", "--help"]);
  check("setup help labels the self-hosted connection-file example as prompting in a terminal",
    help.status === 0 && help.stdout.replace(/\s+/g, " ").includes("cotal setup --destination self-hosted --connection-file <bundle.json> asks for the remaining inputs in a terminal"), shown(help));
  const setupLine = /^cotal setup --destination self-hosted .*--connection-file .*$/m;
  const block = installationDocs.split(/^```/m).find((block) => block.startsWith("bash\n") && setupLine.test(block));
  const example = setupLine.exec(block ?? "")?.[0];
  check("the installation docs show a scripted self-hosted connection-file example", example !== undefined, { example });
  if (process.platform !== "win32" && block !== undefined) {
    const dir = join(home, "scripted-hosted-research");
    check("the documented self-hosted example starts without its project or bundle",
      !existsSync(dir) && !existsSync(join(home, "scripted-hosted-research.json")));
    const runExample = spawnSync("sh", ["-ec", `node=$1; cli=$2
cotal() { "$node" "$cli" "$@"; }
${block.slice("bash\n".length).replaceAll("research", "scripted-hosted-research")}`, "setup-example", process.execPath, BIN],
    { cwd: home, env, encoding: "utf8", timeout: 180_000 });
    const folder = statSync(dir, { throwIfNoEntry: false });
    check("the documented self-hosted example creates a private project and reaches the connection file check",
      runExample.status === 1 && folder !== undefined && folder.isDirectory() && (folder.mode & 0o777) === 0o700 &&
      /cannot read --connection-file .*scripted-hosted-research\.json \(ENOENT\)/.test(runExample.stderr) &&
      runExample.stderr.includes("pass the path to the exported connection bundle with `--connection-file`"), shown(runExample));
  }
  const substitutions: Record<string, string> = { claude: "codex", "~/research": userRoot, research: "hosted", "./research.json": file };
  const exampleArgs = (example ?? "").trim().split(/\s+/).slice(1).map((word) => substitutions[word] ?? word);
  const added = await json(exampleArgs);
  check("the documented self-hosted example runs without a terminal and registers the space with the project as its root",
    added.status === 0 && added.env?.result.spaceState === "added" && findMesh("hosted")?.root === userRoot && findMesh("hosted")?.mode === "user" && added.env.result.written.some((w: { what: string }) => w.what === "space registration"), shown(added));
  check("and its persona lands where spawn reads for that space", existsSync(join(resolveMeshTarget(home, { space: "hosted" }).personaRoot, "default.md")));
  const again = await json(hosted("hosted", userRoot, ["--connection-file", file]));
  check("the same connection file refreshes the plugin without registering again", again.status === 0 && again.env?.outcome === "ok" && again.env.result.actions.length === 1 && again.env.result.actions[0].action === "codex-plugin" && again.env.result.spaceState === "registered", shown(again));
  writeFileSync(join(home, "moved.json"), JSON.stringify({ ...bundle, server: "nats://127.0.0.1:4998" }));
  const moved = await json(hosted("hosted", userRoot, ["--connection-file", join(home, "moved.json")]));
  const advice = moved.env?.error?.remedy ?? "";
  const inspect = /`cotal (space show hosted --json)`/.exec(advice);
  const inspected = inspect && await run(inspect[1]!.split(" "), notTeam);
  check("a conflicting bundle points to the unchanged registration before suggesting a retry", refused(moved, 2, "CONFLICT") && inspected?.status === 0 && inspected.stdout.includes(AUTH_LIVE) && advice.includes("without --connection-file") && !advice.includes("space forget") && findMesh("hosted")?.server === AUTH_LIVE, shown(moved));
}

// ── Runtimes ──────────────────────────────────────────────────────────────────────────────────────
type Row = { name: string; state: string; selected: boolean; reachable: boolean | null; package: string | null; tool: { names: string[]; found: string | null } | null };
const rows = (r: Awaited<ReturnType<typeof json>>): Row[] => r.env?.result?.runtimes ?? [];
const row = (r: Awaited<ReturnType<typeof json>>, name: string) => rows(r).find((x) => x.name === name);
async function scriptedRuntimeInstalls() {
  const dir = project("rt");
  const added = await json([...FULL("rt", dir), "--runtime", "tmux"]);
  check("a named runtime is added at this cotal's version and its provider answers",
    added.status === 0 && added.env?.outcome === "ok" && row(added, "tmux")?.state === "added" && row(added, "tmux")?.reachable === true && row(added, "tmux")?.package === "@cotal-ai/tmux"
      && installed("@cotal-ai/tmux")?.version === VERSION && installed("@cotal-ai/tmux")?.spec === `@cotal-ai/tmux@${VERSION}`, { run: shown(added), installed: installed("@cotal-ai/tmux") });
  check("the install is listed among the writes, and its progress goes to stderr",
    added.env?.result.written.some((w: { what: string }) => w.what === "tmux runtime") && /added @cotal-ai\/tmux/.test(added.stderr), shown(added));
  const listed = await json(["runtimes"]);
  check("cotal runtimes reports it installed and reachable", listed.env?.result?.items?.some((x: { name: string; state: string; reachable: boolean }) => x.name === "tmux" && x.state === "installed" && x.reachable === true), shown(listed));
  const again = await json([...FULL("rt", dir), "--runtime", "tmux"]);
  check("naming it again refreshes the plugin and finds the runtime set up", again.status === 0 && again.env?.outcome === "ok" && again.env.result.actions.length === 1 && again.env.result.actions[0].action === "codex-plugin" && row(again, "tmux")?.state === "set-up" && row(again, "tmux")?.reachable === true, shown(again));
  const bare = await run(["ext", "add", "@cotal-ai/tmux"]);
  check("ext add of a first-party name with no version installs this cotal's version, not the registry's newest",
    bare.status === 0 && installed("@cotal-ai/tmux")?.version === VERSION && installed("@cotal-ai/tmux")?.spec === `@cotal-ai/tmux@${VERSION}`, { run: shown(bare), installed: installed("@cotal-ai/tmux") });

  const orca = await json([...FULL("rt", dir), "--runtime", "orca"], home, withMore);
  check("a runtime that does not install is left out, the result is partial, and the others stay",
    orca.status === 4 && row(orca, "orca")?.state === "left-out" && row(orca, "orca")?.selected === true && /the orca runtime did not install/.test(orca.env?.error?.message ?? "")
      && installed("@cotal-ai/orca") === undefined && installed("@cotal-ai/tmux") !== undefined, shown(orca));
  check("failed runtime setup points to repair from the invoking folder instead of starting the stack",
    orca.env?.result?.next?.command === "fix it, then run the same setup again" && realpathSync(orca.env.result.next.cwd) === realpathSync(home), shown(orca));
  const bundled = await json([...FULL("rt", dir), "--runtime", "cmux"], home, { CMUX_BUNDLED_CLI_PATH: join(more, "orca") });
  check("the variable a driver reads for its tool counts as the tool",
    bundled.status === 4 && row(bundled, "cmux")?.tool?.found === join(more, "orca") && /the cmux runtime did not install/.test(bundled.env?.error?.message ?? ""), shown(bundled));
  const none = await json(FULL("rt", dir));
  check("setup without --runtime removes none", none.status === 0 && rows(none).filter((x) => x.state === "set-up").map((x) => x.name).join() === "tmux" && installed("@cotal-ai/tmux") !== undefined, shown(none));
}

// ── On a terminal ─────────────────────────────────────────────────────────────────────────────────
function terminal(cwd: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const pty = nodePty([BIN, "setup", ...args], { cwd, env: { ...env, ...extraEnv }, cols: 140, rows: 40 });
  ptys.push(pty);
  const s = { raw: "", code: undefined as number | undefined, text: () => clean(s.raw) };
  pty.onData((d) => (s.raw += d));
  pty.onExit((e) => (s.code = e.exitCode));
  // A session that missed a question is off script: its later questions would only time out one by
  // one, so they are not waited for, and the session is stopped instead of awaited.
  let lost = false;
  const at = async (marker: string, from = 0): Promise<boolean> => {
    for (const t0 = Date.now(); Date.now() - t0 < (lost ? 0 : 90_000); await wait(100)) if (s.text().indexOf(marker, from) >= 0) return true;
    return s.text().indexOf(marker, from) >= 0;
  };
  // Output already answered: a question asked again is looked for after it.
  let cursor = 0;
  /** Waits for `marker` past the last answered question, then sends `keys`. */
  const answer = async (marker: string, keys: string): Promise<boolean> => {
    const found = await at(marker, cursor);
    if (found) cursor = s.text().indexOf(marker, cursor) + marker.length;
    else lost = true;
    await wait(250);
    pty.write(keys);
    return found;
  };
  const exited = async (): Promise<boolean> => {
    if (lost && s.code === undefined) pty.kill();
    for (const t0 = Date.now(); Date.now() - t0 < 120_000; await wait(100)) if (s.code !== undefined) return !lost;
    return false;
  };
  return { s, at, answer, exited, write: (keys: string) => pty.write(keys), cursor: () => cursor };
}
const ENTER = "\r";
const DOWN = "\x1b[B";
const DESTINATION = "Where does your space run?";
const APPLICATION = "Which application do your agents run in?";
const RUNTIMES = "Which runtimes do your agents run in?";
const PROJECT = "Project folder";
const SPACE_NAME = "Space name";
const SAVE = "Save it?";
// After a successful save the terminal offers startup separately, with No selected.
const START_LOCAL = "Start this local space and open the default agent?";
const START_HOSTED = "Launch the default agent on the registered space's manager?";

// Exercise the Quickstart's keys before the scripted checks install tmux in this home.
if (process.platform !== "win32") {
  const config = join(xdg, "cotal");
  const previousMode = statSync(config).mode & 0o777;
  const dirToCancel = project("pty-unsafe-cancel");
  const before = files();
  chmodSync(config, 0o777);
  try {
    const guided = terminal(dirToCancel, ["--configure-only"]);
    const prompted = await guided.answer(DESTINATION, "\x03");
    const exited = await guided.exited();
    check("unsafe preferences do not replace guided setup prompts or the cancellation exit",
      prompted && exited && guided.s.code === 130 && JSON.stringify(files()) === JSON.stringify(before) && !existsSync(join(dirToCancel, ".cotal")),
      { code: guided.s.code, out: guided.s.text().slice(-600) });
  } finally {
    chmodSync(config, previousMode);
  }
  const dir = project("pty-only");
  const t = terminal(dir, ["--configure-only"]);
  await t.answer(DESTINATION, ENTER);
  await t.answer(APPLICATION, ENTER);
  const checked = await t.at("◼ tmux (not set up · tmux found)");
  const frame = t.s.text().slice(t.s.text().lastIndexOf(RUNTIMES));
  check("only tmux starts checked when its tool is found but the extension is absent",
    checked && !/[◻◼] pty\b/.test(frame) && frame.match(/◼ \w+/g)?.join() === "◼ tmux" && installed("@cotal-ai/tmux") === undefined, frame);
  // The cursor starts on orca. Move to tmux and press Space before confirming.
  await t.answer(RUNTIMES, DOWN + " " + ENTER);
  await t.answer(PROJECT, ENTER);
  await t.answer(SPACE_NAME, ENTER);
  check("clearing every checked runtime with Space leaves only pty in the review",
    (await t.at(SAVE)) && /^│  runtimes +pty +│$/m.test(t.s.text()), t.s.text().slice(-900));
  await t.answer(SAVE, ENTER);
  check("saving prepares the project without installing tmux",
    (await t.exited()) && t.s.code === 0 && findPreparedSpace("pty-only")?.root === dir && installed("@cotal-ai/tmux") === undefined,
    { code: t.s.code, out: t.s.text().slice(-900) });
}
await scriptedRuntimeInstalls();

if (process.platform !== "win32") {
  {
    const dir = project("pty-cloud");
    const setupFiles = () => files().filter(path => path !== join(".cotal", "telemetry.json"));
    const before = setupFiles();
    const intake = await openTelemetryIntake();
    try {
      const t = terminal(dir, ["--configure-only"], {
        DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url,
      });
      check("a terminal is asked where the space runs, with Cloud among the choices", (await t.at(DESTINATION)) && /○ Cloud/.test(t.s.text()), t.s.text().slice(-600));
      t.write(DOWN);
      await wait(300);
      t.write(DOWN);
      await wait(500);
      const frame = t.s.text().slice(t.s.text().lastIndexOf(DESTINATION));
      check("Cloud can be chosen on a terminal, and with no Cloud space here it offers the sign-in", /● Cloud \(sign in to Cotal Cloud and choose your space\)/.test(frame.slice(frame.lastIndexOf("Local"))), frame.slice(-400));
      t.write("\x03");
      const exited = await t.exited(), after = setupFiles();
      check("Ctrl-C leaves setup before sign-in with exit 130 and saves nothing", exited && t.s.code === 130 && JSON.stringify(after) === JSON.stringify(before), { code: t.s.code, added: after.filter(f => !before.includes(f)), removed: before.filter(f => !after.includes(f)) });
      await intake.waitForCommand();
      const events = intake.received.filter(event => event.event === "command"), [event] = events;
      check("cancelling the setup prompt sends only a fixed diagnostic", events.length === 1 && event?.command === "setup" && event.exitCode === 130 &&
        event.outcome === "error" && event.errorCode === null && event.errorMessage === "a guided prompt was cancelled" &&
        event.errorStack === null && !JSON.stringify(event).includes(dir));
    } finally {
      await new Promise<void>(resolve => intake.server.close(() => resolve()));
    }
  }
  {
    const dir = project("pty-local");
    const t = terminal(dir);
    const asked = [
      await t.answer(DESTINATION, ENTER),
      await t.answer(APPLICATION, ENTER),
      await t.answer(RUNTIMES, ENTER),
      await t.answer(PROJECT, ENTER),
      await t.answer(SPACE_NAME, ENTER),
    ];
    check("the terminal asks destination, application, runtimes, project and space in turn", asked.every(Boolean), t.s.text().slice(-900));
    check("the answers are shown before the save",
      (await t.at(SAVE)) && t.s.text().includes(`project      ${dir}`) && /space\s+pty-local/.test(t.s.text()) && /application\s+codex/.test(t.s.text()) && /runtimes\s+pty, tmux/.test(t.s.text()), t.s.text().slice(-900));
    check("nothing is written before the save", findPreparedSpace("pty-local") === undefined);
    await t.answer(SAVE, ENTER);
    check("after the save the terminal offers to start, and Enter alone keeps No",
      (await t.at(START_LOCAL, t.cursor())) && /type y to confirm; Enter keeps No/.test(t.s.text().slice(t.cursor())), t.s.text().slice(-600));
    await t.answer(START_LOCAL, ENTER);
    check("saving prepares the space and records the application", (await t.exited()) && t.s.code === 0 && findPreparedSpace("pty-local")?.root === dir && harnessOf("pty-local") === "codex" && existsSync(join(dir, ".cotal", "agents", "default.md")), { code: t.s.code, out: t.s.text().slice(-900) });
  }
  {
    const dir = project("pty-change");
    const before = files();
    const t = terminal(dir, ["--space", "kept"]);
    await t.answer(DESTINATION, ENTER);
    await t.answer(APPLICATION, ENTER);
    await t.answer(RUNTIMES, ENTER);
    await t.answer(PROJECT, ENTER);
    check("a space given as a flag is not asked", (await t.at(SAVE)) && !t.s.text().includes(SPACE_NAME) && /space\s+kept/.test(t.s.text()), t.s.text().slice(-700));
    await t.answer(SAVE, DOWN + ENTER);
    const asked = [await t.answer(DESTINATION, ENTER), await t.answer(APPLICATION, ENTER), await t.answer(RUNTIMES, ENTER), await t.answer(PROJECT, ENTER), await t.answer(SPACE_NAME, ENTER)];
    const reviewed = await t.at(SAVE, t.cursor());
    const second = t.s.text().slice(t.cursor());
    check("Change asks every question again, with the answers so far as the defaults", asked.every(Boolean) && reviewed && /space\s+kept/.test(second) && /application\s+codex/.test(second), second.slice(-700));
    await t.answer(SAVE, DOWN + DOWN + ENTER);
    check("Cancel saves nothing and exits 0", (await t.exited()) && t.s.code === 0 && /nothing was saved/.test(t.s.text()) && JSON.stringify(files()) === JSON.stringify(before), { code: t.s.code, out: t.s.text().slice(-500) });
  }
  {
    const work = project("pty-work");
    const fresh = join(home, "pty-fresh");
    const t = terminal(work);
    await t.answer(DESTINATION, ENTER);
    await t.answer(APPLICATION, ENTER);
    await t.answer(RUNTIMES, ENTER);
    await t.answer(PROJECT, "\x7f".repeat(work.length + 2) + fresh + ENTER);
    check("a project folder that does not exist is offered for creation", (await t.at("does not exist. Create it?")) && !existsSync(fresh), t.s.text().slice(-600));
    await t.answer("Create it?", ENTER);
    await t.answer(SPACE_NAME, ENTER);
    check("the review says it is created on save", (await t.at(SAVE)) && /\(created on save\)/.test(t.s.text()) && !existsSync(fresh), t.s.text().slice(-600));
    await t.answer(SAVE, ENTER);
    await t.answer(START_LOCAL, ENTER);
    check("saving creates it and prepares the space there", (await t.exited()) && t.s.code === 0 && statSync(fresh).isDirectory() && findPreparedSpace("pty-fresh")?.root === fresh, { code: t.s.code, out: t.s.text().slice(-600) });
  }
  {
    const t = terminal(project("pty-hosted"));
    await t.answer(DESTINATION, DOWN + ENTER);
    await t.answer(APPLICATION, ENTER);
    await t.answer(RUNTIMES, ENTER);
    check("self-hosted offers the registered spaces and a connection file", (await t.at("Which space?")) && /team/.test(t.s.text()) && /Register one from a connection file/.test(t.s.text()), t.s.text().slice(-700));
    const registered = loadMeshes().filter((m) => m.origin === "manual" || m.origin === "catalog").map((m) => m.space);
    await t.answer("Which space?", DOWN.repeat(registered.indexOf("team")) + ENTER);
    check("a registered space takes its root as the project, unasked", (await t.at(SAVE, t.cursor())) && t.s.text().includes(`project      ${join(home, "team")}`) && !t.s.text().includes(PROJECT), t.s.text().slice(-700));
    await t.answer(SAVE, ENTER);
    await t.answer(START_HOSTED, ENTER);
    check("and saving sets it up", (await t.exited()) && t.s.code === 0, { code: t.s.code, out: t.s.text().slice(-500) });
  }
  for (const [cloudLabel, cloudIdp] of [["canonical", COTAL_CLOUD_IDP], ["legacy", "https://cloud.cotal.ai/api/auth"]] as const) {
    const custody = project(`cloud-custody-${cloudLabel}`);
    const creds = join(custody, ".cotal", "auth", "spaces", "cloud-team", "user-auth", "sentinel.creds");
    mkdirSync(join(creds, ".."), { recursive: true });
    writeFileSync(creds, "fixture-sentinel", { mode: 0o600 });
    recordMesh({
      space: "cloud-team", server: "nats://127.0.0.1:4997", root: custody, catalogRoot: custody,
      mode: "user", origin: "catalog", catalogOwner: "cloud-fixture-account", catalogId: "cloud-space", catalogSlug: "cloud-team", catalogName: "Cloud team", catalogRole: "owner",
      userAuth: { provider: "cotal", idp: { url: cloudIdp, issuer: "https://cloud.cotal.ai", audience: "cotal-mesh" }, endpoints: { url: "https://auth.example.test" }, remote: true, sentinelCredsPath: creds },
      ts: new Date(0).toISOString(),
    });
    const dir = project(`pty-cloud-space-${cloudLabel}`);
    const t = terminal(dir);
    await t.at(DESTINATION);
    t.write(DOWN + DOWN);
    await wait(500);
    const frame = t.s.text().slice(t.s.text().lastIndexOf(DESTINATION));
    check(`${cloudLabel}: with a Cloud space registered here the Cloud choice names the account's spaces`, /● Cloud \(a space of your Cotal Cloud account\)/.test(frame.slice(frame.lastIndexOf("Local"))), frame.slice(-400));
    await t.answer(DESTINATION, ENTER);
    check(`${cloudLabel}: Cloud with one space asks for the project folder next, without a sign-in or a space question`,
      (await t.at("Project folder (your agents work in it)")) && !/Which Cloud space\?|Approve sign-in/.test(t.s.text()), t.s.text().slice(-600));
    await t.answer(PROJECT, ENTER);
    await t.answer(APPLICATION, ENTER);
    await t.answer(RUNTIMES, ENTER);
    check("the review names Cloud, its space and the project folder",
      (await t.at(SAVE)) && /destination\s+Cloud/.test(t.s.text()) && /space\s+cloud-team/.test(t.s.text()) && t.s.text().includes(`project      ${dir}`), t.s.text().slice(-700));
    check("nothing is bound before the save", findMesh("cloud-team")?.root === custody);
    await t.answer(SAVE, ENTER);
    await t.answer(START_HOSTED, ENTER);
    check("saving binds the Cloud space to the project and leaves its credentials where the sign-in put them",
      (await t.exited()) && t.s.code === 0 && findMesh("cloud-team")?.root === dir && findMesh("cloud-team")?.catalogRoot === custody && existsSync(creds) && existsSync(join(dir, ".cotal", "agents", "default.md")), { code: t.s.code, entry: findMesh("cloud-team"), out: t.s.text().slice(-700) });
    const again = terminal(project(`pty-cloud-elsewhere-${cloudLabel}`));
    await again.answer(DESTINATION, DOWN + DOWN + ENTER);
    await again.answer(APPLICATION, ENTER);
    await again.answer(RUNTIMES, ENTER);
    check("a Cloud space bound to a project keeps it, unasked", (await again.at(SAVE)) && again.s.text().includes(`project      ${dir}`) && !again.s.text().includes(PROJECT), again.s.text().slice(-700));
    await again.answer(SAVE, DOWN + DOWN + ENTER);
    check("and Cancel there saves nothing", (await again.exited()) && again.s.code === 0 && findMesh("cloud-team")?.root === dir, { code: again.s.code, out: again.s.text().slice(-400) });
  }
  {
    const dir = project("pty-runtimes");
    // herdr and orca are on PATH here and not installed; tmux is installed; cmux is neither.
    const t = terminal(dir, ["--destination", "local", "--harness", "codex", "--project", dir, "--space", "pty-rt"], withMore);
    const asked = await t.at(RUNTIMES);
    await wait(500);
    const listed = t.s.text().slice(t.s.text().lastIndexOf("Runtimes"));
    const frame = t.s.text().slice(t.s.text().lastIndexOf(RUNTIMES));
    check("before the question every runtime is listed with its state and host tool, pty as built in",
      asked && /pty\s+built in, always set up/.test(listed) && /orca\s+not set up · orca found/.test(listed) && /tmux\s+set up · tmux found/.test(listed) && /cmux\s+not set up · cmux not on PATH/.test(listed) && /herdr\s+not set up · herdr found/.test(listed), listed.slice(0, 900));
    check("installed runtimes and those whose tool was found start selected",
      /◼ orca\b/.test(frame) && /◼ tmux\b/.test(frame) && /◼ herdr\b/.test(frame) && /◻ cmux\b/.test(frame), frame.slice(0, 900));
    // The cursor starts on orca: leave orca, tmux and herdr, choose cmux.
    await t.answer(RUNTIMES, " " + DOWN + " " + DOWN + " " + DOWN + " " + ENTER);
    const reviewed = await t.at(SAVE, t.cursor());
    const text = t.s.text();
    const at = text.lastIndexOf(`◇  ${RUNTIMES}`);
    const answer = at < 0 ? "" : text.slice(at + RUNTIMES.length + 3, text.indexOf("Your setup", at));
    check("the answer names the runtimes chosen, and the review lists them",
      reviewed && /\bcmux\b/.test(answer) && !/found|PATH|set up/.test(answer) && /runtimes\s+pty, cmux/.test(text.slice(t.cursor())), { answer, tail: text.slice(-700) });
    await t.answer(SAVE, ENTER);
    check("a chosen runtime whose host tool is missing is reported and not installed, and those left out are kept",
      (await t.exited()) && t.s.code === 4 && /the cmux runtime is not ready/.test(t.s.text()) && /the cmux runtime needs cmux on PATH/.test(t.s.text()) && !/installing @cotal-ai\/cmux/.test(t.s.text())
        && installed("@cotal-ai/cmux") === undefined && installed("@cotal-ai/tmux") !== undefined, { code: t.s.code, out: t.s.text().slice(-900) });
  }
}

// ── A runtime whose provider does not answer, after the terminal cells so it is not preselected there
{
  const dir = join(home, "rt");
  const herdr = await json([...FULL("rt", dir), "--runtime", "herdr"], home, withMore);
  check("a runtime whose provider does not answer is added, and the result is partial, exit 4",
    herdr.status === 4 && herdr.env?.outcome === "partial" && row(herdr, "herdr")?.state === "added" && row(herdr, "herdr")?.reachable === false
      && /the herdr runtime is set up but does not answer here/.test(herdr.env.error?.message ?? "") && installed("@cotal-ai/herdr")?.version === VERSION, shown(herdr));
  check("a runtime left unnamed stays set up", row(herdr, "tmux")?.state === "set-up" && row(herdr, "tmux")?.selected === false && installed("@cotal-ai/tmux") !== undefined, rows(herdr));
  const plain = await run([...FULL("rt", dir), "--runtime", "herdr", "--plain"], home, withMore);
  check("its report names the runtime that is not ready", plain.status === 4 && /set up rt for codex; the herdr runtime is not ready/.test(plain.stdout) && /herdr - already set up - does not answer/.test(plain.stdout), shown(plain));
  check("the plain Next gives the runtime check from the partial receipt", /Next\s+make sure herdr works here/.test(plain.stdout) && herdr.env?.result.next.command === herdr.env?.error?.remedy, shown(plain));
  const none = await json(FULL("rt", dir));
  check("a rerun without --runtime removes neither", none.status === 0 && rows(none).filter((x) => x.state === "set-up").map((x) => x.name).join() === "tmux,herdr" && installed("@cotal-ai/herdr") !== undefined, shown(none));
}

{
  const dir = project("blocked-persona");
  const agents = join(dir, ".cotal", "agents");
  mkdirSync(join(dir, ".cotal"), { mode: 0o700 });
  writeFileSync(agents, "keep this file");
  const args = [...FULL("blocked-persona", "."), "--configure-only", "--yes"];
  const blocked = await json(args, dir);
  const saved = findPreparedSpace("blocked-persona");
  const writes = blocked.env?.changed;
  check("a blocked persona directory reports the saved space as partial, with its write and a way to retry",
    blocked.status === 4 && blocked.env?.outcome === "partial" && blocked.env.error?.code === "OPERATION_PARTIAL"
      && blocked.env.target?.space === "blocked-persona" && blocked.env.target?.path === agents
      && blocked.env.error.message.includes('prepared space "blocked-persona" is saved')
      && blocked.env.error.remedy === `move the file at ${agents} aside, then run the same setup again`
      && saved?.root === dir && writes?.length === 1 && writes[0]?.what === "prepared space" && existsSync(writes[0].path)
      && readFileSync(agents, "utf8") === "keep this file", shown(blocked));
  renameSync(agents, `${agents}.saved`);
  const retried = await json(args, dir);
  check("rerunning configure-only after moving the file seeds the persona and keeps the prepared record",
    retried.status === 0 && retried.env?.result?.spaceState === "prepared" && retried.env.result.startup?.state === "not-requested"
      && saved !== undefined && findPreparedSpace("blocked-persona")?.ts === saved.ts && existsSync(join(agents, "default.md")), shown(retried));
}

{
  const dir = project("blocked-demo");
  const agents = join(dir, ".cotal", "agents");
  const path = join(agents, "david.md");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "keep"), "untouched");
  const args = [...FULL("blocked-demo", "."), "--yes", "--demo"];
  const blocked = await json(args, dir);
  check("a directory blocking a demo persona refuses before writing space or personas",
    refused(blocked, 2, "CONFLICT") && blocked.env?.target?.space === "blocked-demo" && blocked.env.target.path === path
      && blocked.env.error.message.includes(path) && blocked.env.error.remedy === `move the directory at ${path} aside, then run the same setup again`
      && findPreparedSpace("blocked-demo") === undefined && !existsSync(join(agents, "default.md"))
      && readFileSync(join(path, "keep"), "utf8") === "untouched", shown(blocked));
  renameSync(path, `${path}.saved`);
  const retried = await json(args, dir);
  check("moving the directory aside lets setup prepare the space and seed the demo team",
    retried.status === 0 && findPreparedSpace("blocked-demo")?.root === dir
      && ["default", "david", "sven", "me"].every((name) => existsSync(join(agents, `${name}.md`))), shown(retried));
}

{
  const dir = project("blocked-log");
  const path = join(dir, ".cotal", "setup.log");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const args = [...FULL("blocked-log", "."), "--configure-only", "--yes"];
  const blocked = await json(args, dir);
  const saved = findPreparedSpace("blocked-log");
  check("a blocked setup log reports the saved preparation and the path to repair",
    blocked.status === 4 && blocked.env?.outcome === "partial" && blocked.env.error?.code === "OPERATION_PARTIAL"
      && blocked.env.target?.space === "blocked-log" && blocked.env.target.path === path
      && blocked.env.error.remedy === `check and repair the log path ${path}, then run the same setup again`
      && blocked.env.changed?.map((write: { what: string }) => write.what).join(", ") === "prepared space, default persona, harness preference of blocked-log"
      && saved?.root === dir, shown(blocked));
  const unchanged = await json(args, dir);
  check("the same blocked log fails with no changes on a retry",
    unchanged.status === 5 && unchanged.env?.outcome === "failed" && unchanged.env.error?.code === "OPERATION_FAILED"
      && !unchanged.env.changed?.length, shown(unchanged));
  renameSync(path, `${path}.saved`);
  const retried = await json(args, dir);
  check("moving the directory aside lets setup finish without replacing preparation",
    retried.status === 0 && retried.env?.result?.spaceState === "prepared" && saved !== undefined
      && findPreparedSpace("blocked-log")?.ts === saved.ts && existsSync(path), shown(retried));
}

if (process.platform !== "win32") {
  const oldBin = project("old-bin");
  const probed = join(oldBin, "nats-server.probed");
  writeFileSync(join(oldBin, "nats-server"), `#!/bin/sh\nif [ "$1" != --version ]; then exit 1; fi\necho probed > "$0.probed"\necho 'nats-server: v2.9.0'\n`, { mode: 0o755 });
  const path = { PATH: [oldBin, env.PATH].join(delimiter) };
  const dir = project("brokerless");
  const prepared = await json([...FULL("brokerless", dir), "--configure-only", "--yes"], dir, path);
  check("configure-only saves the default persona without probing the old broker",
    prepared.status === 0 && prepared.env?.result?.startup?.state === "not-requested" && !existsSync(probed)
      && existsSync(join(dir, ".cotal", "agents", "default.md")), shown(prepared));
  const startDir = project("broker-required");
  const started = await json([...FULL("broker-required", startDir), "--start", "--detach", "--yes"], startDir, path);
  check("explicit startup still refuses the old broker before writing the project",
    refused(started, 2, "DEPENDENCY_UNAVAILABLE") && /reports version 2\.9\.0/.test(started.env?.error?.message ?? "")
      && existsSync(probed) && !existsSync(join(startDir, ".cotal")), shown(started));
}

// Keeping --yes matters: this local project does not exist until the corrected invocation creates it.
{
  const dir = join(home, "setup retry project");
  const original = ["setup", "--destination", "local", "--harness", "codex", "--project", dir, "--yes", "--configure-only"];
  const missing = await json(original);
  const addition = missing.env?.error?.remedy?.match(/`(--space) <name>`/)?.[1];
  check("the refusal names only the missing space and creates no project", refused(missing, 1, "USAGE_INVALID") && addition === "--space" && !existsSync(dir), shown(missing));
  const retried = addition ? await json([...original, addition, "setup-retry"]) : undefined;
  check("adding the printed option prepares the intended project without starting it", retried?.status === 0 && retried.env?.result?.startup?.state === "not-requested"
    && findPreparedSpace("setup-retry")?.root === dir && harnessOf("setup-retry") === "codex" && existsSync(join(dir, ".cotal", "agents", "default.md")) && !existsSync(join(dir, ".cotal", "stack-controller.json")), retried && shown(retried));
}
finish();
process.exit(process.exitCode ?? 0);
