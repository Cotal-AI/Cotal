/**
 * LIVE e2e for `cotal ext` (CLI rework stage 3): fixture extension packages are built on the fly
 * and driven through the REAL binary as subprocesses (sandboxed XDG_CONFIG_HOME/COTAL_HOME):
 *
 *  A. add: installs into the cotal-owned prefix, links OUR core, imports once, verifies the
 *     registration LANDED, caches the command surface (+ provenance lines).
 *  B. cache-only surface: with the installed package's code made to THROW, `--help` and
 *     `__complete` still work (they never import); running the command fails LOUD.
 *  C. run: the real command executes with LIVE specs (flag + positional through the kernel);
 *     re-add is a clean refresh; a corrupt manifest is ONE red line, not a stack dump.
 *  D. version-skew: on-disk version ≠ manifest pin → loud error prescribing re-add.
 *  E. failed adds are loud AND rolled back: builtin name collision, ext-vs-ext name collision
 *     (checked against the manifest cache — the sibling is never imported), @cotal-ai/* as a
 *     regular dependency, missing core peerDep, an @cotal-ai/* peer the binary doesn't carry,
 *     zero registrations. A multi-peer extension gets BOTH core and workspace linked (E2).
 *  F. non-command providers: runtime-only install + lazy supervise resolution; a contributed
 *     local process is not a named `down` target, and only bare `down` stops it, with the stack.
 *  E3. aliases: an extension's alias runs its command; an alias or name a built-in or another
 *     installed extension already claims fails the add.
 *  G. remove: commands leave the surface; the manifest empties.
 * Run: pnpm smoke:ext:live   (needs npm on PATH)
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { hostPackageDir, recordMesh } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, privateUserHome, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { openTelemetryIntake } from "../../implementations/cli/smoke/_telemetry-intake.js";

// macOS commonly exposes tmpdir() through /var -> /private/var (and this harness may add another
// alias). The CLI canonicalizes cwd, so register the same physical root or extension removal sees
// two contexts and tries to reserve the same provider pidfile twice.
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cotal-ext-sb-")));
const configDir = join(sandbox, "xdg");
const home = join(sandbox, "home");
mkdirSync(configDir, { recursive: true });
mkdirSync(home, { recursive: true });
// The in-process registry write in F goes to the same sandboxed home as the CLI's; it is read per call.
process.env.COTAL_HOME = home;
// COTAL_HOME isolates only the registry; CLI project-root resolution still walks for `.cotal`.
mkdirSync(join(sandbox, ".cotal"), { recursive: true });
const sandboxAnchor = recordSmokeSandbox({ root: sandbox, cotalHome: home, xdgConfigHome: configDir });

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

// Isolate this THIRD-PARTY extension suite from built-in-connector seeding (its own suite covers
// that): with the opt-out set, a fresh prefix stays empty so the add/remove/manifest assertions below
// speak only about the fixture packages.
const env = { ...process.env, XDG_CONFIG_HOME: configDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1" };
const realNode = spawnSync("which", ["node"], { encoding: "utf8" }).stdout.trim();
const tsxCli = resolve(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
const binCotal = resolve(import.meta.dirname, "..", "cotal.ts");
const cotal = (args: string[], { timeout = 180_000, extraEnv = {} }: { timeout?: number; extraEnv?: NodeJS.ProcessEnv } = {}) => {
  const options = { encoding: "utf8" as const, env: { ...env, ...extraEnv }, cwd: sandbox, timeout };
  assertSmokeSandboxDown(sandboxAnchor, args, options);
  return spawnSync(realNode, [tsxCli, binCotal, ...args], options);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `cotal ext add` installs the fixture from the real registry, so every refusal assertion below is
 *  also satisfiable by npm failing to RESOLVE a `@cotal-ai/*` package at the workspace version. The
 *  exit status is 1 either way, and only stderr tells the two apart.
 *
 *  That is not hypothetical. On 2026-10-01 the `live` job ran between the `chore(release): version
 *  packages` merge and the publish finishing, npm answered ETARGET for `@cotal-ai/core@0.58.0`, and
 *  the cell reddened against a refusal path the command never reached. 0.58.0 was on the registry as
 *  `latest` within the hour and a re-run was green, so the product was never in question; what cost
 *  time was a failure message pointing at `ext add`.
 *
 *  So name it. This still FAILS rather than passing, because the assertion genuinely was not
 *  measured and a green here would be a lie, but it fails saying which package could not be resolved
 *  and that the fix is to re-run after the release publishes.
 *
 *  ETARGET only, and the wording is measured off npm rather than recalled: `npm error notarget No
 *  matching version found for <pkg>@<version>.` A missing PACKAGE answers E404 instead, and that is
 *  deliberately NOT matched here. The versions under test belong to published packages, so an E404
 *  for one of them would mean it had been unpublished, which is a real finding and has to stay a
 *  plain loud failure. */
const UNPUBLISHED = /[Nn]o matching version found for (@cotal-ai\/[^@\s]+@[^\s"\\]+)/;
const refusedBecause = (name: string, r: { status: number | null; stderr: string }, reason: RegExp) => {
  const stderr = r.stderr ?? "";
  const miss = UNPUBLISHED.exec(stderr);
  if (miss !== null && !reason.test(stderr))
    throw new Error(
      `UNMEASURED: ${name}: npm could not resolve ${miss[1].replace(/\.$/, "")}, so the refusal `
      + `under test was never reached. That is the publish window after a version commit rather `
      + `than a product failure: re-run this job once the release has published. `
      + `stderr tail: ${stderr.slice(-200)}`,
    );
  ok(name, r.status === 1 && reason.test(stderr), stderr.slice(-300));
};

const target = cotal(["meshes", "add", "main", "--server", "nats://127.0.0.1:1", "--root", sandbox, "--mode", "open", "--force"]);
ok("fixture mesh target is registered", target.status === 0, target.stderr);

/** Build a fixture extension package on disk. `index` is its module body. */
function fixture(name: string, index: string, pkgJson: Record<string, unknown> = {}): string {
  const dir = join(sandbox, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name,
        version: "1.0.0",
        type: "module",
        main: "index.js",
        peerDependencies: { "@cotal-ai/core": "*" },
        ...pkgJson,
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, "index.js"), index);
  return dir;
}

const GOOD = `import { registry } from "@cotal-ai/core";
registry.register({
  kind: "command",
  name: "hello-ext",
  group: "Extensions",
  summary: "fixture extension command",
  flags: [{ name: "shout", type: "boolean", description: "upper-case it" }],
  positionals: "[<who>]",
  run: async (args) => {
    const who = args.positionals[0] ?? "world";
    const msg = "hello " + who;
    console.log(args.values.shout ? msg.toUpperCase() : msg);
  },
});
`;

const extDir = join(configDir, "cotal", "extensions");
const manifestPath = join(extDir, "extensions.json");
const installedIndex = join(extDir, "node_modules", "cotal-ext-fixture", "index.js");
const installedPkg = join(extDir, "node_modules", "cotal-ext-fixture", "package.json");
const goodFixture = fixture("local extension", GOOD, { name: "cotal-ext-fixture", main: "./index", bin: { "fixture-bin": "bin.js" } });

// -- empty state ---------------------------------------------------------------------------------
ok("ext list starts empty", /No extensions installed\./.test(cotal(["ext", "list"]).stdout));

{
  const inventory = () => existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : undefined;
  const before = inventory();
  for (const setting of ["package_lock_only", "dry_run"]) {
    const r = cotal(["ext", "add", goodFixture], { extraEnv: { [`npm_config_${setting}`]: "true", npm_config_offline: "true" } });
    ok(`${setting}: npm success without package files gives recovery advice and keeps the inventory unchanged`,
      r.status === 5 && r.stderr.includes("OPERATION_FAILED") && r.stderr.includes("npm completed without installing cotal-ext-fixture") &&
      r.stderr.includes("package-lock-only") && r.stderr.includes("dry-run") &&
      !r.stderr.includes("unexpected version") && !existsSync(installedPkg) && inventory() === before, r.stderr.slice(-400));
  }
}

{
  const core = "@cotal-ai/core";
  const { version } = JSON.parse(readFileSync(join(hostPackageDir(core), "package.json"), "utf8")) as { version: string };
  const name = "demo-wrong-peer";
  const pkg = "cotal-wrong-peer-demo";
  const marker = join(sandbox, "wrong-peer-imported");
  const body = `import { writeFileSync } from "node:fs";
import { registry } from "@cotal-ai/core";
writeFileSync(${JSON.stringify(marker)}, "imported");
registry.register({ kind: "command", name: ${JSON.stringify(name)}, summary: "Print a greeting", run() { console.log("peer ran"); } });`;
  const incompatible = fixture(pkg, body, { peerDependencies: { [core]: ">=99.0.0" } });
  const operand = `./${pkg}`;
  const list = () => cotal(["ext", "list", "--json"]);
  const inventory = list().stdout;
  const wrong = cotal(["ext", "add", operand]);
  ok("a cleanly importing package with an incompatible core range is refused",
    wrong.status === 1 && wrong.stdout === "" && wrong.stderr.startsWith(`✗ ${pkg} declares ${core} ">=99.0.0"`)
      && wrong.stderr.includes(`${core} ${version}`) && wrong.stderr.includes("`npm view cotal-ai versions --json`"), wrong);
  ok("a fresh refusal does not create the extension root or expose or import the command",
    !existsSync(extDir) && !existsSync(marker) && list().stdout === inventory && cotal([name]).status !== 0);
  ok("a fresh refusal leaves no staging or rollback files",
    readdirSync(join(configDir, "cotal")).every((entry) => !entry.startsWith(".extensions.")));

  const compatible = fixture("cotal-ext-compatible-core", body, { peerDependencies: { [core]: version } });
  const added = cotal(["ext", "add", compatible]);
  ok("an exact compatible peer installs and its command runs",
    added.status === 0 && added.stdout.includes("added cotal-ext-compatible-core@1.0.0") && cotal([name]).stdout.trim() === "peer ran", added);
  const prior = list().stdout;
  const files = ["package.json", "package-lock.json", "extensions.json"].map((file) => join(extDir, file));
  const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const before = files.map(hash);
  const inode = statSync(extDir).ino;
  rmSync(marker);
  const metadata = join(incompatible, "package.json");
  const manifest = JSON.parse(readFileSync(metadata, "utf8"));
  writeFileSync(metadata, JSON.stringify({ ...manifest, name: "cotal-ext-compatible-core", peerDependenciesMeta: { [core]: { optional: true } } }));
  const retry = cotal(["ext", "add", operand]);
  ok("an optional incompatible core is refused on re-add",
    retry.status === 1 && retry.stdout === "" && retry.stderr.startsWith(`✗ cotal-ext-compatible-core declares ${core} ">=99.0.0"`)
      && retry.stderr.includes(`${core} ${version}`) && retry.stderr.includes("`npm view cotal-ai versions --json`"), retry);
  ok("the refused re-add preserves the live root, manifest and npm metadata and discards its stage",
    statSync(extDir).ino === inode && files.every((file, i) => hash(file) === before[i]) && list().stdout === prior
      && !existsSync(marker) && !existsSync(join(extDir, "node_modules", pkg))
      && readdirSync(join(configDir, "cotal")).every((entry) => !entry.startsWith(".extensions.")));
  const invalid = cotal(["ext", "add", fixture("cotal-ext-invalid-core", body, { peerDependencies: { [core]: "nightly" } })]);
  ok("an unparseable core range is refused with its declaration",
    invalid.status === 1 && invalid.stdout === "" && invalid.stderr.includes('"nightly", which is not a valid version range') && invalid.stderr.includes(version), invalid);
  ok("the compatible install still removes", cotal(["ext", "remove", "cotal-ext-compatible-core"]).status === 0);
}

{
  const pinned = "0.1.0";
  const official = "@cotal-ai/tmux";
  const thirdParty = "cotal-ext-registry-peer";
  const command = "registry-peer";
  const body = GOOD.replace('name: "hello-ext"', `name: "${command}"`);
  const packages = [official, thirdParty].map((name, i) => {
    const base = fixture(`registry-peer-${i}/package`, body, {
      name, version: pinned, peerDependencies: { "@cotal-ai/core": pinned },
    });
    const archive = execFileSync("tar", ["-czf", "-", "-C", join(base, ".."), "package"]);
    const meta = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
    return { name, base, meta, archive, integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}` };
  });
  let origin: string;
  const requests = new Set<string>();
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? "");
    requests.add(path);
    const index = packages.findIndex(({ name }, i) => path === `/${name}` || path === `/package-${i}.tgz`);
    const pkg = packages[index];
    if (!pkg) { res.writeHead(404).end(); return; }
    if (path.endsWith(".tgz")) { res.end(pkg.archive); return; }
    const dist = { tarball: `${origin}/package-${index}.tgz`, integrity: pkg.integrity };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ name: pkg.name, versions: { [pinned]: { ...pkg.meta, dist } } }));
  });
  try {
    await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("loopback registry has no TCP port");
    origin = `http://127.0.0.1:${address.port}`;
    const npmrc = join(sandbox, "peer-registry.npmrc");
    writeFileSync(npmrc, `@cotal-ai:registry=${origin}\n`);
    const addRegistry = (name: string) => promisify(execFile)(realNode, [tsxCli, binCotal, "ext", "add", `${name}@${pinned}`], {
      cwd: sandbox, timeout: 180_000,
      env: { ...env, npm_config_userconfig: npmrc, npm_config_registry: origin, npm_config_fetch_retries: "0" },
    });
    const added = await addRegistry(official);
    const manifest = readFileSync(manifestPath, "utf8");
    const pin = JSON.parse(manifest).extensions.find((entry: { pkg: string }) => entry.pkg === official);
    const peer = join(extDir, "node_modules", official, "node_modules", "@cotal-ai", "core");
    ok("an explicit older first-party registry pin installs and links the bundled core",
      requests.has("/package-0.tgz") && added.stdout.includes(`added ${official}@${pinned}`)
        && pin?.version === pinned && pin.provides.some((entry: { name: string }) => entry.name === command)
        && realpathSync(peer) === realpathSync(hostPackageDir("@cotal-ai/core")), added);
    const refused = await addRegistry(thirdParty).then(() => undefined, (error: { code?: number; stderr?: string }) => error);
    ok("an incompatible third-party registry package is refused before replacing the inventory",
      requests.has("/package-1.tgz") && refused?.code === 1 && refused.stderr?.includes(`${thirdParty} declares @cotal-ai/core "${pinned}"`) === true
        && readFileSync(manifestPath, "utf8") === manifest, refused);
    const local = cotal(["ext", "add", packages[0]!.base]);
    ok("a local build is checked even when its name matches an official package",
      local.status === 1 && local.stderr.includes(`${official} declares @cotal-ai/core "${pinned}"`)
        && readFileSync(manifestPath, "utf8") === manifest, local);
    ok("the pinned registry package still removes", cotal(["ext", "remove", official]).status === 0);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

// -- A: add --------------------------------------------------------------------------------------
{
  writeFileSync(join(goodFixture, "bin.js"), "#!/usr/bin/env node\n");
  const r = cotal(["ext", "add", goodFixture]);
  ok("add resolves an extensionless npm main", r.status === 0, r.stderr.slice(-400));
  ok("add names the contributed command", /hello-ext/.test(r.stdout), r.stdout);
  ok("manifest written + announced", existsSync(manifestPath) && /→ wrote extensions manifest/.test(r.stderr), r.stderr.slice(-300));
  ok("core is linked to OUR copy", /→ wrote @cotal-ai\/core link/.test(r.stderr));
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  ok("manifest pins name@version + caches flags and provider keys", m.extensions[0].version === "1.0.0" && m.extensions[0].commands[0].flags[0].name === "shout" && m.extensions[0].provides[0].kind === "command", m.extensions[0]);
  const run = cotal(["hello-ext"]);
  ok("a later command resolves the same npm main", run.status === 0 && run.stdout.trim() === "hello world", run);
}

{
  const damaged = fixture("damaged extension", GOOD, {
    name: "cotal-ext-fixture", version: "2.0.0", scripts: { postinstall: "node damage.js" },
  });
  writeFileSync(join(damaged, "damage.js"), `import { realpathSync, writeFileSync } from "node:fs";
if (realpathSync(".") === ${JSON.stringify(damaged)}) throw new Error("the fixture must install a staged copy");
writeFileSync("package.json", "{ bad metadata");\n`);
  const files = [manifestPath, installedPkg, installedIndex, join(damaged, "package.json")];
  const before = files.map((file) => readFileSync(file));
  const intake = await openTelemetryIntake();
  const telemetryEnv: NodeJS.ProcessEnv = {
    ...env, DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url,
    npm_config_offline: "true", npm_config_legacy_peer_deps: "true", npm_config_ignore_scripts: "false",
  };
  privateUserHome(telemetryEnv); // `COTAL_HOME` does not move the telemetry settings.
  try {
    const r = await promisify(execFile)(realNode, [tsxCli, binCotal, "ext", "add", damaged], {
      cwd: sandbox, timeout: 180_000, env: telemetryEnv,
    }).then(({ stderr }) => ({ code: 0, stderr }), (error: { code: number; stderr: string }) => error);
    await intake.waitForCommand();
    const event = intake.received.find((row) => row.event === "command" && row.command === "ext" && row.subcommand === "add");
    ok("an invalid staged package manifest is refused with local recovery and no inventory change",
      r.code === 1 && r.stderr.includes("SCHEMA_INVALID") && r.stderr.includes("npm installed an invalid package.json for cotal-ext-fixture") &&
      r.stderr.includes("No change to installed extensions was applied") && r.stderr.includes("corrected package or an intact release") &&
      files.every((file, index) => readFileSync(file).equals(before[index]!)), r.stderr.slice(-600));
    ok("an invalid staged package manifest omits its details from telemetry",
      event?.exitCode === 1 && event.outcome === "refused" && event.errorCode === "SCHEMA_INVALID" && event.errorMessage === null &&
      event.errorStack === null && !JSON.stringify(event).includes("cotal-ext-fixture"));
  } finally { await new Promise<void>((resolve) => intake.server.close(() => resolve())); }
}

{
  const pkg = "cotal-ext-plural-kind";
  const name = "hello-ext-typo";
  const path = fixture(pkg, GOOD.replace('kind: "command"', 'kind: "commands"').replace('name: "hello-ext"', `name: "${name}"`));
  const add = cotal(["ext", "add", path]);
  ok("add reports a plural kind as a registry entry and explains how to register a command",
    add.status === 0 && add.stdout.includes(`added ${pkg}@1.0.0`) && !add.stdout.includes(`provides: commands:${name}`)
      && add.stdout.includes(`Registered commands:${name} in the registry only.`) && add.stdout.includes("Use kind `command`"), add);
  const list = cotal(["ext", "list"]);
  ok("list retains the extension and its original registry contribution",
    list.status === 0 && list.stdout.includes(pkg) && list.stdout.includes(`commands:${name}`), list);
  const help = cotal(["help"]);
  const run = cotal([name]);
  ok("a plural kind does not add a CLI command", help.status === 0 && !help.stdout.includes(name)
    && run.status === 1 && run.stderr.includes(`unknown command: ${name}`) && run.stdout === "", run);
  ok("the extension with the plural kind still removes cleanly", cotal(["ext", "remove", pkg]).status === 0);
}

// -- B: cache-only help/complete; run fails loud while broken -------------------------------------
{
  const good = readFileSync(installedIndex, "utf8");
  writeFileSync(installedIndex, 'throw new Error("BOOM — cache must not import me");\n');
  // Help lists every command group, extensions included, under the entry screen.
  const help = cotal(["help"]);
  ok("help lists the extension command WITHOUT importing it", help.status === 0 && /hello-ext/.test(help.stdout), help.stdout.slice(-400));
  const comp = cotal(["__complete", "hello-ext", "--"]);
  ok("<TAB> offers cached flags WITHOUT importing", comp.status === 0 && /--shout/.test(comp.stdout), comp.stdout);
  const run = cotal(["hello-ext"]);
  ok("running the broken extension fails loud, naming it", run.status === 1 && /cotal-ext-fixture/.test(run.stderr) && /BOOM/.test(run.stderr), run.stderr.slice(0, 300));
  if (process.platform !== "win32") {
    const retry = /`(?:pnpm )?cotal (ext add [^`]+)`/.exec(run.stderr)?.[1];
    ok("the import error prints a reinstall command", retry !== undefined, run.stderr);
    // Use the smoke's launcher but let the shell parse the printed arguments unchanged.
    const readded = spawnSync("sh", ["-c", `"$@" ${retry}`, "sh", realNode, tsxCli, binCotal], {
      encoding: "utf8", env, cwd: sandbox, timeout: 180_000,
    });
    ok("the printed reinstall command accepts a path with spaces", readded.status === 0 && /added cotal-ext-fixture/.test(readded.stdout), readded.stderr);
  } else {
    writeFileSync(installedIndex, good);
  }
}

// -- B2: a peer link left by another Cotal host is rebound before lazy import -----------------------
{
  const peer = join(extDir, "node_modules", "cotal-ext-fixture", "node_modules", "@cotal-ai", "core");
  const foreign = join(sandbox, "foreign-core");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "package.json"), JSON.stringify({ name: "@cotal-ai/core", version: "1.0.0", type: "module", exports: "./index.js" }));
  writeFileSync(join(foreign, "index.js"), "export const registry = { register() {} };\n");
  rmSync(peer, { recursive: true, force: true });
  symlinkSync(foreign, peer, "junction");
  const rebound = cotal(["hello-ext", "host-switch"]);
  const hostCore = realpathSync(resolve(import.meta.dirname, "..", "..", "packages", "core"));
  ok(
    "lazy load rebinds a peer link left by another Cotal host",
    rebound.status === 0 && /hello host-switch/.test(rebound.stdout) && realpathSync(peer) === hostCore,
    rebound.stdout + rebound.stderr,
  );
}

// -- B3: a competing load waits on the closure through rebind + complete module evaluation ----------
{
  const ready = join(sandbox, "materialize-ready");
  const release = join(sandbox, "materialize-release");
  const peer = join(extDir, "node_modules", "cotal-ext-fixture", "node_modules", "@cotal-ai", "core");
  const good = readFileSync(installedIndex, "utf8");
  writeFileSync(
    installedIndex,
    `import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { registry } from "@cotal-ai/core";
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
while (!existsSync(${JSON.stringify(release)})) await sleep(10);
registry.register({ kind: "command", name: "hello-ext", summary: "barrier", run: async () => console.log("barrier-ok") });
`,
  );
  let stdout = "";
  let stderr = "";
  const first = spawn(realNode, [tsxCli, binCotal, "hello-ext"], { env, cwd: sandbox, timeout: 30_000 });
  first.stdout.on("data", (data) => (stdout += data.toString()));
  first.stderr.on("data", (data) => (stderr += data.toString()));
  const firstDone = new Promise<number | null>((resolve) => first.on("close", resolve));
  let secondDone: Promise<number | null> | undefined;
  let secondStdout = "";
  let secondStderr = "";
  let firstStatus: number | null = null;
  let secondStatus: number | null = null;
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(ready) && Date.now() < deadline) await sleep(20);
    ok("first materializer reaches top-level await while holding the prefix lock", existsSync(ready), stderr);
    const owner = readFileSync(ready, "utf8");
    const peerBefore = lstatSync(peer);
    const second = spawn(realNode, [tsxCli, binCotal, "hello-ext"], { env, cwd: sandbox, timeout: 30_000 });
    second.stdout.on("data", (data) => (secondStdout += data.toString()));
    second.stderr.on("data", (data) => (secondStderr += data.toString()));
    let secondClosed = false;
    secondDone = new Promise<number | null>((resolve) => second.on("close", (status) => { secondClosed = true; resolve(status); }));
    const notice = `waiting for another cotal command (pid ${owner}) to finish changing this installation`;
    const waitDeadline = Date.now() + 10_000;
    while (!secondClosed && !secondStderr.includes(notice) && Date.now() < waitDeadline) await sleep(20);
    ok("a competing materializer announces the closure holder and stays waiting",
      !secondClosed && secondStderr.includes(notice) && secondStdout === "", secondStdout + secondStderr);
    ok("the waiting materializer neither rebinds the peer nor evaluates the module",
      lstatSync(peer).ino === peerBefore.ino && lstatSync(peer).mtimeMs === peerBefore.mtimeMs
        && realpathSync(peer) === realpathSync(resolve(import.meta.dirname, "..", "..", "packages", "core"))
        && readFileSync(ready, "utf8") === owner, secondStderr);
  } finally {
    writeFileSync(release, "release");
    firstStatus = await firstDone;
    if (secondDone) secondStatus = await secondDone;
    writeFileSync(installedIndex, good);
  }
  ok("the lock holder completes after its module evaluation barrier releases", firstStatus === 0 && /barrier-ok/.test(stdout), stdout + stderr);
  ok("the waiting materializer resumes successfully after the holder releases",
    secondStatus === 0 && /barrier-ok/.test(secondStdout), secondStdout + secondStderr);
}

// -- C: run with LIVE specs ------------------------------------------------------------------------
{
  const r = cotal(["hello-ext", "bob", "--shout"]);
  ok("extension command runs through the kernel", r.status === 0 && r.stdout.includes("HELLO BOB"), r.stdout + r.stderr.slice(-200));
  const bad = cotal(["hello-ext", "--nope"]);
  ok("unknown flag on an extension command is a usage error (live specs)", bad.status === 1 && /Unknown option/.test(bad.stderr), bad.stderr.slice(0, 200));
}

// -- C2: re-adding an installed extension is a clean refresh (manifest keeps ONE entry) ------------
{
  const r = cotal(["ext", "add", goodFixture]);
  ok("re-add of the same extension exits 0", r.status === 0, r.stderr.slice(-300));
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  ok("re-add keeps one manifest entry at the same pin", m.extensions.length === 1 && m.extensions[0].version === "1.0.0", m.extensions);
  ok("successful re-add preserves npm relative bin symlinks", existsSync(join(extDir, "node_modules", ".bin", "fixture-bin")));
}

// -- C2b: old command-only manifests remain usable and still participate in collision checks -------
{
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  delete m.extensions[0].provides;
  writeFileSync(manifestPath, JSON.stringify(m, null, 2));
  const help = cotal(["help"]);
  const completion = cotal(["__complete", "hello-ext", "--"]);
  const run = cotal(["hello-ext", "legacy"]);
  ok("legacy command-only manifest still renders, completes, and dispatches", help.status === 0 && /hello-ext/.test(help.stdout) && completion.status === 0 && /--shout/.test(completion.stdout) && run.status === 0 && /hello legacy/.test(run.stdout), help.stdout + completion.stdout + run.stdout + run.stderr);
}

// -- C3: a corrupt manifest is fatal-and-loud as ONE red line (never a stack dump, never a
//        silently-shrunk surface) ------------------------------------------------------------------
{
  const good = readFileSync(manifestPath, "utf8");
  writeFileSync(manifestPath, "{ not json");
  const r = cotal(["--help"]);
  ok("corrupt manifest fails every invocation", r.status === 1, r.status);
  ok("...as one red line naming the manifest and the repair command", /corrupt extensions manifest/.test(r.stderr) && /cotal ext seed --repair/.test(r.stderr), r.stderr.slice(0, 300));
  ok("...not an unhandled-rejection stack dump", !/ModuleJob|at async/.test(r.stderr), r.stderr.slice(0, 300));
  writeFileSync(manifestPath, good);
}

// -- D: version skew -------------------------------------------------------------------------------
{
  const meta = JSON.parse(readFileSync(installedPkg, "utf8"));
  writeFileSync(installedPkg, JSON.stringify({ ...meta, version: "9.9.9" }, null, 2));
  const r = cotal(["hello-ext"]);
  ok("version skew fails loud, prescribing re-add", r.status === 1 && /9\.9\.9/.test(r.stderr) && /ext add/.test(r.stderr), r.stderr.slice(0, 300));
  writeFileSync(installedPkg, JSON.stringify(meta, null, 2));
}

// -- E: failed adds are loud + rolled back ---------------------------------------------------------
{
  // The mutation lock is now a JSON owner FILE (the shared advisory-lock primitive), not a bare PID
  // string. A LIVE owner blocks (fail-fast: "mutation is in progress"); a dead owner is reclaimed; an
  // unreadable path (a stray directory) fails loud fast rather than busy-spinning.
  const mutationLock = join(configDir, "cotal", ".extensions.lock");
  const ownerFile = (pid: number) => JSON.stringify({ pid, nonce: "smoke", ts: 1 });
  writeFileSync(mutationLock, ownerFile(process.pid)); // a live owner (this process)
  const locked = cotal(["ext", "add", fixture("cotal-ext-locked", GOOD.replace('name: "hello-ext"', 'name: "locked-ext"'))]);
  ok("concurrent extension mutation fails loud", locked.status === 1 && /mutation is in progress/.test(locked.stderr), locked.stderr);
  const lockedRun = cotal(["hello-ext"]);
  ok("lazy extension import refuses a concurrent prefix mutation", lockedRun.status === 1 && /install\/remove is in progress/.test(lockedRun.stderr), lockedRun.stderr);
  rmSync(mutationLock, { force: true });

  const deadOwner = spawnSync(realNode, ["-e", ""], { encoding: "utf8" }).pid ?? 2147483646;
  writeFileSync(mutationLock, ownerFile(deadOwner));
  const staleRun = cotal(["hello-ext", "stale-lock"]);
  ok("lazy extension import ignores a dead owner's stale mutation lock", staleRun.status === 0 && /hello stale-lock/.test(staleRun.stdout), staleRun.stdout + staleRun.stderr);
  const staleClaim = cotal(["ext", "remove", "not-installed"]);
  ok("extension mutation reclaims a dead owner's stale lock", staleClaim.status === 0 && /already absent/.test(staleClaim.stdout) && !existsSync(mutationLock), staleClaim.stdout + staleClaim.stderr);

  mkdirSync(mutationLock); // a stray directory where the lock file belongs → unreadable
  // Observe the real lock read without including CLI startup in the assertion.
  const probe = join(sandbox, "count-lock-reads.cjs");
  const countFile = join(sandbox, "lock-read-count");
  writeFileSync(probe, `
const fs = require("node:fs");
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = function (path, ...args) {
  if (path === ${JSON.stringify(mutationLock)}) reads++;
  return read.call(this, path, ...args);
};
require("node:module").syncBuiltinESMExports();
process.on("exit", () => {
  if (reads > 0) fs.writeFileSync(${JSON.stringify(countFile)}, String(reads));
});
`);
  const unreadable = cotal(["ext", "add", fixture("cotal-ext-unreadable-lock", GOOD.replace('name: "hello-ext"', 'name: "unreadable-lock"'))], {
    timeout: 30_000,
    extraEnv: { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${JSON.stringify(probe)}`].filter(Boolean).join(" ") },
  });
  const lockReads = existsSync(countFile) ? readFileSync(countFile, "utf8") : "none recorded";
  ok("an unreadable mutation lock fails loud instead of retrying", unreadable.status === 1 && unreadable.stderr.includes(`advisory lock path ${mutationLock} is unreadable`) && lockReads === "1",
    { stderr: unreadable.stderr, error: unreadable.error?.message, lockReads });
  rmSync(mutationLock, { recursive: true, force: true });

  const priorManifest = readFileSync(manifestPath, "utf8");
  const badUpdate = fixture("cotal-ext-bad-update", GOOD, {
    name: "cotal-ext-fixture",
    dependencies: { "@cotal-ai/core": "*" },
    peerDependencies: undefined,
  });
  const update = cotal(["ext", "add", badUpdate]);
  const stillRuns = cotal(["hello-ext", "rollback"]);
  ok("failed same-name re-add restores the working package", update.status === 1 && stillRuns.status === 0 && /hello rollback/.test(stillRuns.stdout), update.stderr + stillRuns.stderr);
  ok("failed same-name re-add restores the prior manifest", readFileSync(manifestPath, "utf8") === priorManifest, readFileSync(manifestPath, "utf8"));

  const collide = fixture("cotal-ext-collide", GOOD.replace('name: "hello-ext"', 'name: "spawn"'));
  const r1 = cotal(["ext", "add", collide]);
  ok("builtin-name collision fails the add", r1.status === 1 && /cotal-ext-collide/.test(r1.stderr), r1.stderr.slice(-300));
  const r1b = cotal(["ext", "list"]);
  ok("collision add rolled back (not listed)", !/collide/.test(r1b.stdout), r1b.stdout);

  const dep = fixture("cotal-ext-dep", GOOD, { dependencies: { "@cotal-ai/core": "*" }, peerDependencies: undefined });
  const r2 = cotal(["ext", "add", dep]);
  refusedBecause("core-as-dependency fails with the exact reason", r2, /regular dependency/);

  const nopeer = fixture("cotal-ext-nopeer", GOOD, { peerDependencies: undefined });
  const r3 = cotal(["ext", "add", nopeer]);
  refusedBecause("missing core peerDep fails with the exact reason", r3, /peerDependency/);

  const empty = fixture("cotal-ext-empty", "export {};\n");
  const r4 = cotal(["ext", "add", empty]);
  ok("zero registrations fails the add", r4.status === 1 && /registered no extensions/.test(r4.stderr), r4.stderr.slice(-300));

  // ext-vs-ext: another package contributing the installed fixture's command name. The registry
  // can't see the installed (unimported) sibling, so add() must check the manifest cache.
  // Peer generalization (stage 4): ANY @cotal-ai/* regular dep fails; an @cotal-ai/* peer the
  // binary doesn't carry fails; a workspace peer is LINKED and importable.
  const wsdep = fixture("cotal-ext-wsdep", GOOD, { dependencies: { "@cotal-ai/workspace": "*" } });
  const r6 = cotal(["ext", "add", wsdep]);
  refusedBecause("@cotal-ai/* as a regular dependency fails with the exact reason", r6, /must be peerDependencies/);

  const alien = fixture("cotal-ext-alien", GOOD, { peerDependencies: { "@cotal-ai/core": "*", "@cotal-ai/nonexistent": "*" } });
  const r7 = cotal(["ext", "add", alien]);
  ok("an @cotal-ai/* peer the binary doesn't carry fails loud", r7.status === 1 && /@cotal-ai\/nonexistent/.test(r7.stderr) && /does not carry/.test(r7.stderr), r7.stderr.slice(-300));

  const sibling = fixture("cotal-ext-sibling", GOOD);
  const r5 = cotal(["ext", "add", sibling]);
  ok(
    "ext-vs-ext name collision fails the add, naming BOTH extensions",
    r5.status === 1 && /cotal-ext-sibling/.test(r5.stderr) && /cotal-ext-fixture/.test(r5.stderr) && /hello-ext/.test(r5.stderr),
    r5.stderr.slice(-400),
  );
  const r5b = cotal(["ext", "list"]);
  ok("ext-vs-ext collision rolled back (not listed)", !/sibling/.test(r5b.stdout), r5b.stdout);
}

// -- E3: aliases. An extension's alias runs its command, and a word another provider claims fails the
// add, whether a built-in or an installed extension (read from its manifest cache) holds it --------
{
  const aliased = (name: string, aliases: string[]) => `import { registry } from "@cotal-ai/core";
registry.register({
  kind: "command",
  name: "${name}",
  aliases: ${JSON.stringify(aliases)},
  group: "Extensions",
  summary: "fixture with an alias",
  positionals: "[<who>]",
  run: async (args) => { console.log("${name} " + (args.positionals[0] ?? "world")); },
});
`;
  const added = cotal(["ext", "add", fixture("cotal-ext-aliased", aliased("alias-ext", ["ax"]))]);
  ok("an extension that declares an alias installs", added.status === 0, added.stderr.slice(-400));
  const viaAlias = cotal(["ax", "there"]);
  ok("the alias runs the extension's command", viaAlias.status === 0 && viaAlias.stdout.includes("alias-ext there"), viaAlias.stdout + viaAlias.stderr.slice(-200));
  const help = cotal(["help"]);
  ok("help lists the alias beside its command", /alias-ext, ax/.test(help.stdout), help.stdout.slice(-600));
  const builtin = cotal(["ext", "add", fixture("cotal-ext-claims-sp", aliased("other-ext", ["sp"]))]);
  ok("an alias a built-in claims fails the add", builtin.status === 1 && /cotal-ext-claims-sp/.test(builtin.stderr) && /command:sp/.test(builtin.stderr), builtin.stderr.slice(-300));
  const sibling = cotal(["ext", "add", fixture("cotal-ext-claims-ax", aliased("third-ext", ["ax"]))]);
  ok(
    "an alias an installed extension claims fails the add, naming both",
    sibling.status === 1 && /cotal-ext-claims-ax/.test(sibling.stderr) && /cotal-ext-aliased/.test(sibling.stderr) && /"ax"/.test(sibling.stderr),
    sibling.stderr.slice(-400),
  );
  const nameOnAlias = cotal(["ext", "add", fixture("cotal-ext-name-ax", aliased("ax", []))]);
  ok("a name an installed extension claims as its alias fails the add", nameOnAlias.status === 1 && /cotal-ext-name-ax/.test(nameOnAlias.stderr) && /cotal-ext-aliased/.test(nameOnAlias.stderr), nameOnAlias.stderr.slice(-400));
  const listed = cotal(["ext", "list"]).stdout;
  ok("the refused adds rolled back", !/claims-sp|claims-ax|name-ax/.test(listed), listed);
  const removed = cotal(["ext", "remove", "cotal-ext-aliased"]);
  ok("the aliased extension removes", removed.status === 0, removed.stderr.slice(-200));
  const gone = cotal(["ax"]);
  ok("a removed extension's alias is unknown again", gone.status === 1 && /unknown command: ax/.test(gone.stderr), gone.stderr.slice(0, 200));
}


// -- E4: a refused NEW package is staged, so the live prefix is never replaced ------------------
{
  const live = fixture("cotal-ext-live-link", GOOD.replace('name: "hello-ext"', 'name: "live-link"'));
  const added = cotal(["ext", "add", live]);
  ok("a package is installed before the refused new add", added.status === 0, added.stderr.slice(-300));
  const link = join(extDir, "node_modules", "cotal-ext-live-link");
  const files = ["package.json", "package-lock.json", "extensions.json"].map((name) => join(extDir, name));
  const linkBefore = { ino: statSync(link).ino, dev: statSync(link).dev, target: realpathSync(link) };
  const links = (dir: string): { path: string; ino: number; dev: number; target: string }[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [{ path, ino: stat.ino, dev: stat.dev, target: realpathSync(path) }];
      return stat.isDirectory() ? links(path) : [];
    });
  const linksBefore = links(join(extDir, "node_modules"));
  ok("the refusal identity census includes pre-existing peer links", linksBefore.length > 0);
  const filesBefore = files.map((path) => ({ path, ino: statSync(path).ino, dev: statSync(path).dev, sha: createHash("sha256").update(readFileSync(path)).digest("hex") }));
  const refused = fixture("cotal-ext-refused-new", GOOD, { peerDependencies: undefined });
  const add = cotal(["ext", "add", refused]);

  ok(
    "a new package without the core peer exits 1 with that reason",
    add.status === 1 && /cotal-ext-refused-new does not declare @cotal-ai\/core as a peerDependency/.test(add.stderr),
    add.stderr.slice(-400),
  );
  const linkAfter = statSync(link);
  ok("the refused new add leaves the live package inode and target", linkBefore.ino === linkAfter.ino && linkBefore.dev === linkAfter.dev && linkBefore.target === realpathSync(link));
  ok("the refused new add preserves every pre-existing link inode and target", linksBefore.every((before) => {
    const after = lstatSync(before.path);
    return after.isSymbolicLink() && before.ino === after.ino && before.dev === after.dev && before.target === realpathSync(before.path);
  }), { links: linksBefore.length });
  for (const file of filesBefore) {
    const after = statSync(file.path);
    const sha = createHash("sha256").update(readFileSync(file.path)).digest("hex");
    ok("refused new add leaves " + file.path.split("/").pop() + " inode and bytes", file.ino === after.ino && file.dev === after.dev && file.sha === sha, { before: file.ino, after: after.ino, shaSame: file.sha === sha });
  }
  const leftovers = readdirSync(join(configDir, "cotal")).filter((name) => name.startsWith(".extensions.stage-") || name.startsWith(".extensions.rollback-"));
  ok("the refused new add leaves no stage or rollback directory", leftovers.length === 0, leftovers);
  const removed = cotal(["ext", "remove", "cotal-ext-live-link"]);
  ok("the pre-existing package still removes after the refusal", removed.status === 0, removed.stderr.slice(-200));
}

// -- E2: a multi-peer extension — the linked workspace peer is importable at run time -------------
{
  const GOODWS = `import { registry } from "@cotal-ai/core";
import { c } from "@cotal-ai/workspace";
registry.register({
  kind: "command",
  name: "ws-ext",
  group: "Extensions",
  summary: "fixture using a linked workspace peer",
  run: async () => { console.log(c.bold("WS-OK")); },
});
`;
  const wspeer = fixture("cotal-ext-wspeer", GOODWS, {
    peerDependencies: { "@cotal-ai/core": "*", "@cotal-ai/workspace": "*" },
  });
  const r = cotal(["ext", "add", wspeer]);
  ok("multi-peer add exits 0 (core + workspace linked)", r.status === 0 && /→ wrote @cotal-ai\/workspace link/.test(r.stderr), r.stderr.slice(-400));
  const run = cotal(["ws-ext"]);
  ok("the extension imports the LINKED workspace peer at run time", run.status === 0 && run.stdout.includes("WS-OK"), run.stdout + run.stderr.slice(-200));
  const failedSibling = cotal(["ext", "add", fixture("cotal-ext-peer-rollback", "export {};\n")]);
  ok("a failed sibling add rolls back", failedSibling.status === 1 && /registered no extensions/.test(failedSibling.stderr), failedSibling.stderr);
  const afterRollback = cotal(["ws-ext"]);
  ok("failed add rollback preserves older private peer links", afterRollback.status === 0 && afterRollback.stdout.includes("WS-OK"), afterRollback.stdout + afterRollback.stderr);
}

// -- F: non-command providers + whole-stack process shutdown ---------------------------------------
{
  const loaded = join(sandbox, "runtime-loaded");
  const PROVIDERS = `import { writeFileSync } from "node:fs";
import { registry } from "@cotal-ai/core";
writeFileSync(${JSON.stringify(loaded)}, "loaded");
registry.register(
  {
    kind: "runtime",
    name: "fixture-runtime",
    available: () => true,
    create: () => ({ kind: "fixture-runtime", spawn: () => { throw new Error("unused"); } }),
  },
  {
    kind: "runtime",
    name: "fixture-unavailable",
    available: () => false,
    create: () => ({ kind: "fixture-unavailable", spawn: () => { throw new Error("unused"); } }),
  },
  {
    kind: "local-process",
    name: "fixture-worker",
    label: "fixture worker",
    order: 35,
    pidFile: "fixture.pid",
    artifacts: ["fixture.secret"],
  },
);
`;
  const providers = fixture("cotal-ext-providers", PROVIDERS);
  const added = cotal(["ext", "add", providers]);
  ok("runtime-only extension add exits 0", added.status === 0, added.stderr.slice(-400));
  const retainedPeer = cotal(["ws-ext"]);
  ok("adding a core-only extension preserves older workspace peer links", retainedPeer.status === 0 && retainedPeer.stdout.includes("WS-OK"), retainedPeer.stdout + retainedPeer.stderr);
  ok("multi-peer extension still removes cleanly", cotal(["ext", "remove", "cotal-ext-wspeer"]).status === 0);
  ok("add reports every provider kind", /runtime:fixture-runtime/.test(added.stdout) && /local-process:fixture-worker/.test(added.stdout), added.stdout);
  const providerManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerEntry = providerManifest.extensions.find((entry: { pkg: string }) => entry.pkg === "cotal-ext-providers");
  ok("local-process metadata is cached declaratively", providerEntry.localProcesses[0].pidFile === "fixture.pid" && providerEntry.localProcesses[0].artifacts[0] === "fixture.secret", providerEntry);
  rmSync(loaded, { force: true });
  const downCompletion = cotal(["__complete", "down", ""]);
  ok("down completion offers saved services, never installed process providers, and imports nothing", downCompletion.status === 0 && !/fixture-worker/.test(downCompletion.stdout) && !existsSync(loaded), downCompletion.stdout + downCompletion.stderr);
  const supervise = cotal(["supervise", "--runtime", "fixture-runtime", "--server", "nats://127.0.0.1:1"]);
  ok("supervise lazy-loads an installed runtime provider", supervise.status === 1 && existsSync(loaded) && /Can't reach NATS/.test(supervise.stderr) && !/unknown runtime/.test(supervise.stderr), supervise.stderr.slice(-400));

  const unavailableManifest = join(sandbox, "unavailable.yaml");
  // The sandbox is main's root, and a folder runs only its own space, so the manifest names main.
  // It also names the fixture target, so the start never reaches the default 4222.
  writeFileSync(unavailableManifest, `apiVersion: cotal/v1\nkind: Mesh\nspace: main\nbroker:\n  servers: nats://127.0.0.1:1\nruntime: fixture-unavailable\nchannels: {}\n`);
  const unavailable = cotal(["up", "-f", unavailableManifest]);
  ok("up -f rejects an unavailable extension runtime before starting the broker", unavailable.status === 2 && /DEPENDENCY_UNAVAILABLE/.test(unavailable.stderr) && /not reachable/.test(unavailable.stderr) && !existsSync(join(sandbox, ".cotal", "nats.pid")), unavailable.stderr.slice(-400));

  mkdirSync(join(sandbox, ".cotal"), { recursive: true });
  const daemon = (childCode = "setInterval(() => {}, 1000)"): number => {
    const code = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { detached: true, stdio: "ignore" }); c.unref(); console.log(c.pid);`;
    return Number(spawnSync(realNode, ["-e", code], { encoding: "utf8" }).stdout.trim());
  };
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  // A named `down` is a service stop. An installed provider's process, a core component and a typo
  // are all unknown saved services here, so each refuses before any process is signalled or any
  // artifact deleted.
  const fixturePid = daemon();
  writeFileSync(join(sandbox, ".cotal", "fixture.pid"), String(fixturePid));
  writeFileSync(join(sandbox, ".cotal", "fixture.secret"), "keep");
  const liveRemoval = cotal(["ext", "remove", "cotal-ext-providers"]);
  ok("remove preserves a live process and gives a readable refusal",
    liveRemoval.status === 1 && liveRemoval.stderr.includes(`stop pid ${fixturePid}, then retry`)
      && !liveRemoval.stderr.includes("\\u000a") && alive(fixturePid)
      && readFileSync(join(sandbox, ".cotal", "fixture.pid"), "utf8") === String(fixturePid),
    liveRemoval.stderr);
  for (const raw of ["", "not-a-pid", "0", "2147483648", `removing:${process.pid}`]) {
    writeFileSync(join(sandbox, ".cotal", "fixture.pid"), raw);
    const refused = cotal(["ext", "remove", "cotal-ext-providers"]);
    ok(`remove preserves unattributable or reserved record ${JSON.stringify(raw)}`,
      refused.status === 1 && /UNATTRIBUTABLE|extension-removal reservation/.test(refused.stderr)
        && readFileSync(join(sandbox, ".cotal", "fixture.pid"), "utf8") === raw,
      refused.stderr);
  }
  writeFileSync(join(sandbox, ".cotal", "fixture.pid"), String(fixturePid));
  for (const name of ["fixture-worker", "manager", "nats", "managre"]) {
    const named = cotal(["down", name]);
    const reason = name === "manager" ? /no manager has been started/ : /no saved service definition resolves this name/;
    ok(`named down ${name} refuses without an owned service and signals nothing`,
      named.status === 2 && reason.test(named.stderr) && alive(fixturePid) && existsSync(join(sandbox, ".cotal", "fixture.secret")),
      named.stdout + named.stderr);
  }

  // Only bare `down` reaches an extension's process, together with the stack, and it needs the
  // stack's own `up` registration. `meshes add` above recorded a manual one, so this replaces it.
  recordMesh({ space: "main", server: "nats://127.0.0.1:1", root: sandbox, mode: "open", origin: "up", ts: "2026-07-27T00:00:00.000Z" });

  // A refused component stops the sweep before the broker, and keeps its artifacts and the registration.
  const reservationOwner = daemon();
  writeFileSync(join(sandbox, ".cotal", "fixture.pid"), `removing:${reservationOwner}`);
  const reservedDown = cotal(["down", "--yes"]);
  ok("bare down never signals a removal reservation or deletes its artifacts",
    reservedDown.status === 1 && /removal is in progress/.test(reservedDown.stderr) && alive(reservationOwner) && existsSync(join(sandbox, ".cotal", "fixture.secret")),
    reservedDown.stdout + reservedDown.stderr);
  try { process.kill(reservationOwner, "SIGTERM"); } catch { /* gone */ }

  writeFileSync(join(sandbox, ".cotal", "fixture.pid"), String(fixturePid));
  const whole = cotal(["down", "--yes"]);
  ok("bare down stops an installed extension's process with the stack and clears its artifacts",
    whole.status === 0 && !alive(fixturePid) && !existsSync(join(sandbox, ".cotal", "fixture.pid")) && !existsSync(join(sandbox, ".cotal", "fixture.secret")),
    whole.stdout + whole.stderr);
  const exited = await new Promise<number>((resolve, reject) => {
    const child = spawn(realNode, ["-e", "process.exit(0)"], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 && child.pid ? resolve(child.pid) : reject(new Error(`child exit ${code}`)));
  });
  ok("the stale record names a real process proven gone", !alive(exited));
  const otherRoot = join(sandbox, "other-root");
  mkdirSync(join(otherRoot, ".cotal"), { recursive: true });
  recordMesh({ space: "other", server: "nats://127.0.0.1:1", root: otherRoot, mode: "open", ts: "2026-07-27T00:00:00.000Z" });
  const stalePaths = [sandbox, otherRoot].map((root) => join(root, ".cotal", "fixture.pid"));
  for (const path of stalePaths) writeFileSync(path, String(exited));
  const staleRemoved = cotal(["ext", "remove", "cotal-ext-providers"]);
  ok("remove reclaims proven-dead pidfiles in the current and registered roots",
    staleRemoved.status === 0 && stalePaths.every((path) => !existsSync(path)), staleRemoved.stdout + staleRemoved.stderr);
  ok("dead-pid removal drops the provider from the installed manifest",
    !JSON.parse(readFileSync(manifestPath, "utf8")).extensions.some((entry: { pkg: string }) => entry.pkg === "cotal-ext-providers"));

  // A provider whose records sit in a folder of their own: remove reserves that folder before the
  // process has ever run, and under a group-writable umask, which the binary inherits, it is 0700.
  const nested = fixture("cotal-ext-nested", `import { registry } from "@cotal-ai/core";
registry.register({ kind: "local-process", name: "nested-worker", label: "nested worker", order: 36, pidFile: "nested-worker/{space}.pid" });
`);
  ok("an extension with a nested process record adds", cotal(["ext", "add", nested]).status === 0);
  const previousUmask = process.umask(0o002);
  const nestedRemoved = cotal(["ext", "remove", "cotal-ext-nested"]);
  process.umask(previousUmask);
  const folder = join(sandbox, ".cotal", "nested-worker");
  ok("under umask 0002, remove creates the provider's record folder 0700",
    nestedRemoved.status === 0 && (process.platform === "win32" || (statSync(folder).mode & 0o777) === 0o700), nestedRemoved.stderr.slice(-300));
}

// -- G: remove -------------------------------------------------------------------------------------
{
  const r = cotal(["ext", "remove", "cotal-ext-fixture"]);
  ok("remove exits 0", r.status === 0, r.stderr.slice(-200));
  const gone = cotal(["hello-ext"]);
  ok("removed command is unknown again", gone.status === 1 && /unknown command: hello-ext/.test(gone.stderr), gone.stderr.slice(0, 150));
  ok("ext list is empty again", /No extensions installed\./.test(cotal(["ext", "list"]).stdout));
}

console.log(`\next live e2e: ${pass} checks passed`);
