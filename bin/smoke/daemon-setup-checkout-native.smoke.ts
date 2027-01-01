/**
 * `cotal daemon setup --space <space>` run from this source checkout (`node bin/dist/cotal.js`, a
 * pnpm workspace whose `bin/node_modules/@cotal-ai/*` are links out of the package) installs the
 * native user service and starts the space's hosted Manager. It installs a real service in the
 * account's own home, so it runs only on a disposable GitHub-hosted runner, through the Native cell
 * workflow.
 *
 * Cells:
 *  1. setup from the checkout ends with the hosted Manager answering. On Windows a checkout is not
 *     supported yet: setup refuses plainly, naming the link the private runtime copy cannot follow;
 *  2. the runtime decision for a checkout layout does not ask for a private runtime copy. On Windows
 *     it still asks for one, which is why setup there refuses;
 *  3. the runtime decision for an installed layout still selects the private runtime copy (skipped on
 *     Linux, which never copies a package whose dependencies live outside it). It shows the selection
 *     only; whether the copy refuses a link that leaves the package is not exercised here;
 *  5. the macOS hosted Manager's LaunchAgent bootstrap is the verified checkout's own
 *     `dist/daemon/manager-launchd-entry.js` only for the verified checkout entry, and only when it
 *     resolves inside that package; any other vector keeps the retained copy's bootstrap; a missing
 *     bootstrap still refuses, and one whose real path cannot be resolved refuses as unverifiable;
 *  6. a Manager that is not answering yet (starting) gives the same reason, remedy and code, and says
 *     the service answered and setup could not confirm an answering Manager, without claiming none;
 *  4. when setup's Manager start is refused, the refusal says the background service answered and
 *     setup could not confirm an answering Manager. After cell 1 the service is uninstalled and the
 *     space's Manager cleanup record is replaced by a folder, which a Manager start refuses before it
 *     launches anything; setup then installs the service again and meets that refusal.
 *
 * Run: through .github/workflows/native-cell.yml with suite bin/smoke/daemon-setup-checkout-native.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { spaceSegment } from "@cotal-ai/workspace";

const { check, finish, failed } = createSuite();
const repo = resolve(import.meta.dirname, "../..");
const windows = process.platform === "win32";
const cli = join(repo, "bin/dist/cotal.js");

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  skipSuite("checkout daemon setup installs a native user service in the account's own home; run it through the Native cell workflow");
const cotalHome = windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal");
const configRoot = windows ? process.env.APPDATA! : join(homedir(), ".config");
if (existsSync(cotalHome)) skipSuite("this runner account already has Cotal state from an earlier step");
assert(existsSync(cli), "the checkout CLI is built (pnpm --filter cotal-ai... build)");
assert(existsSync(join(repo, "pnpm-workspace.yaml")), "this suite runs from the source checkout");

/** The runner needs a broker and, on Linux, a user manager that outlives the step. */
function prepareRunner(): void {
  if (process.platform === "linux") {
    const uid = String(process.getuid!());
    for (const argv of [["loginctl", "enable-linger", process.env.USER!], ["systemctl", "start", `user@${uid}.service`]])
      assert.equal(spawnSync("sudo", argv, { encoding: "utf8" }).status, 0, argv.join(" "));
    process.env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
  }
  if (spawnSync("nats-server", ["--version"]).status === 0) return;
  const version = "v2.14.0", os = windows ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const archive = `nats-server-${version}-${os}-${process.arch === "arm64" ? "arm64" : "amd64"}`, ext = windows ? "zip" : "tar.gz";
  const work = mkdtempSync(join(tmpdir(), "nats-"));
  const base = `https://github.com/nats-io/nats-server/releases/download/${version}`;
  for (const [url, to] of [[`${base}/${archive}.${ext}`, `nats.${ext}`], [`${base}/SHA256SUMS`, "SHA256SUMS"]])
    assert.equal(spawnSync("curl", ["-fsSL", url!, "-o", join(work, to!)]).status, 0, `download ${url}`);
  const sum = readFileSync(join(work, "SHA256SUMS"), "utf8").split("\n").find(line => line.endsWith(` ${archive}.${ext}`))?.split(/\s+/)[0];
  const got = spawnSync(process.execPath, ["-e", `process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(${JSON.stringify(join(work, `nats.${ext}`))})).digest('hex'))`], { encoding: "utf8" }).stdout;
  assert.equal(got, sum, "nats-server archive checksum");
  const unpack = windows ? spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", join(work, `nats.${ext}`), "-C", work])
    : spawnSync("tar", ["-xzf", join(work, `nats.${ext}`), "-C", work]);
  assert.equal(unpack.status, 0, "unpack nats-server");
  process.env.PATH = [join(work, archive), process.env.PATH].join(delimiter);
}

type Call = { exit: number | null; stdout: string; stderr: string };
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-checkout-setup-")));
const project = join(root, "project");
for (const dir of [project, cotalHome, join(root, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "XDG_CONFIG_HOME" && key.toLowerCase() !== "path")),
  HOME: homedir(), TMPDIR: join(root, "tmp"), DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
  // A person's shell has only absolute PATH entries; the service setup refuses a relative one.
  PATH: (process.env.PATH ?? "").split(delimiter).filter(entry => entry !== "" && isAbsolute(entry)).join(delimiter),
};
const transcript: string[] = [];
const cotal = (label: string, argv: string[], extra: NodeJS.ProcessEnv = {}) => new Promise<Call>(done => {
  const child = spawn(process.execPath, [cli, ...argv], { cwd: project, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  child.once("close", exit => {
    clearTimeout(timer);
    transcript.push(`$ ${label}: cotal ${argv.join(" ")}\n${stdout}${stderr}[exit ${exit}]\n`);
    done({ exit, stdout, stderr });
  });
});
const envelope = (row: Call): { result?: { manager?: { state?: string } }; error?: { code?: string; message?: string } } => {
  try { return JSON.parse(row.stdout); } catch { return {}; }
};

/** The hosted-runtime decision for a CLI at `layout`, in a child process: the execution identity is
 *  process-global and set once. Prints whether the decision asked for a private runtime copy. */
function decision(layout: "checkout" | "installed"): { asked?: boolean; error?: string } {
  const base = realpathSync.native(mkdtempSync(join(root, `${layout}-`)));
  const pkg = layout === "checkout" ? join(base, "bin") : join(base, "lib", "node_modules", "cotal-ai");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.0", type: "module", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(pkg, "dist", "cotal.js"), "");
  if (layout === "checkout") writeFileSync(join(base, "pnpm-workspace.yaml"), "packages: []\n");
  const entry = join(pkg, "dist", "cotal.js");
  const probe = join(base, "decide.mts");
  writeFileSync(probe, [
    `Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, launchEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} }) });`,
    `const { retainedManagerRuntime } = await import(${JSON.stringify(pathToFileURL(join(repo, "bin/daemon/manager-runtime-node.ts")).href)});`,
    `let asked = false;`,
    `retainedManagerRuntime(${JSON.stringify(pkg)}, ${JSON.stringify(entry)}, ${JSON.stringify(entry)}, true, false, async () => { asked = true; return ${JSON.stringify(entry)}; });`,
    `process.stdout.write(JSON.stringify({ asked }));`,
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--import", "tsx", probe], { cwd: repo, encoding: "utf8", timeout: 60_000 });
  try { return JSON.parse(run.stdout); } catch { return { error: `${run.stdout}${run.stderr}`.slice(-1500) }; }
}

type Launch = "checkout" | "retained" | "retained-homebrew" | "checkout-missing" | "package-not-checkout" | "checkout-parent-link" | "checkout-leaf-loop";
/** `managerLaunchdArgv` in a child process, for a Manager vector of shape `shape`. The checkout shapes set
 *  the process's execution identity to the checkout entry, as a checkout CLI does. */
function bootstrapOf(shape: Launch): { bootstrap?: string; sibling?: string; error?: string } {
  const base = realpathSync.native(mkdtempSync(join(root, `launchd-${shape}-`)));
  const retained = shape.startsWith("retained");
  // Homebrew's Node.js isn't copied, so it doesn't stand beside the launcher.
  const node = shape === "retained" ? join(base, "cotal-node") : process.execPath;
  const pkg = retained ? join(base, "runtime") : join(base, shape === "package-not-checkout" ? "cotal-ai" : "bin");
  const entry = retained ? join(base, "manager-launcher.mjs") : join(pkg, "dist", "cotal.js");
  const sibling = join(pkg, "dist", "daemon", "manager-launchd-entry.js");
  mkdirSync(join(pkg, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.0", type: "module", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(pkg, "dist", "cotal.js"), "");
  if (shape.startsWith("checkout")) writeFileSync(join(base, "pnpm-workspace.yaml"), "packages: []\n");
  if (shape === "checkout-parent-link") {
    // dist/daemon is a link to a folder outside the package that holds a regular bootstrap file.
    const outside = join(base, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "manager-launchd-entry.js"), "");
    symlinkSync(outside, join(pkg, "dist", "daemon"), "dir");
  } else {
    mkdirSync(join(pkg, "dist", "daemon"), { recursive: true, mode: 0o700 });
    // A link to itself: its real path cannot be resolved, and the failure is not a missing file.
    if (shape === "checkout-leaf-loop") symlinkSync(sibling, sibling);
    else if (shape !== "checkout-missing") writeFileSync(sibling, "");
  }
  const probe = join(base, "argv.mts");
  writeFileSync(probe, [
    ...(shape.startsWith("checkout") || shape === "package-not-checkout"
      ? [`Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, launchEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} }) });`]
      : []),
    `const { managerLaunchdArgv } = await import(${JSON.stringify(pathToFileURL(join(repo, "bin/daemon/manager-launchd-definition.ts")).href)});`,
    `try {`,
    `  const argv = managerLaunchdArgv(${JSON.stringify(node)}, [${JSON.stringify(entry)}, "__machine-manager", "--space", "s"], ${JSON.stringify(base)}, "ai.cotal.manager.${"0".repeat(64)}");`,
    `  process.stdout.write(JSON.stringify({ bootstrap: argv.find(arg => arg.endsWith("/manager-launchd-entry.js")) }));`,
    `} catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); }`,
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--import", "tsx", probe], { cwd: repo, encoding: "utf8", timeout: 60_000 });
  try { return { ...JSON.parse(run.stdout), sibling }; } catch { return { error: `${run.stdout}${run.stderr}`.slice(-1500), sibling }; }
}

/** Setup's refusal for a Manager that has not answered, built by setup's own code in a child process. */
function notAnswering(): { message?: string; remedy?: string; code?: string; nativeCode?: string; error?: string } {
  const base = realpathSync.native(mkdtempSync(join(root, "not-answering-")));
  const probe = join(base, "refusal.mts");
  writeFileSync(probe, [
    `const setup = await import(${JSON.stringify(pathToFileURL(join(repo, "bin/daemon/setup.ts")).href)});`,
    `try {`,
    `  const failure = setup.managerNotAnswering({ space: "s1", state: "starting", restarts: 0, reason: "waiting for the hosted Manager to initialize and register", next: "wait, then read the space's status" }, "unit.one", "s1", undefined);`,
    `  process.stdout.write(JSON.stringify({ message: failure.message, remedy: failure.remedy, code: failure.code, nativeCode: failure.native?.code }));`,
    `} catch (error) { process.stdout.write(JSON.stringify({ error: String(error?.message ?? error) })); }`,
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--import", "tsx", probe], { cwd: repo, encoding: "utf8", timeout: 60_000 });
  try { return JSON.parse(run.stdout); } catch { return { error: `${run.stdout}${run.stderr}`.slice(-1500) }; }
}

const windowsUnit = (stderr: string): string => /service: (\S+)/.exec(stderr)?.[1] ?? "";
/** The sentence setup ends a Manager refusal with. */
const unconfirmed = (unit: string, space: string) => `The background service ${unit} answered. Setup could not confirm an answering Manager for ${space} on this computer.`;

let closeParticipant: (() => Promise<void>) | undefined;
let installed = false;
try {
  console.log("[2] the runtime decision for a checkout layout");
  const checkout = decision("checkout");
  if (windows) check("2W a Windows checkout is not supported yet: its hosted Manager still asks for a private runtime copy", checkout.asked === true, checkout);
  else check("2 a checkout's hosted Manager runs from the checkout, with no private runtime copy", checkout.asked === false, checkout);

  console.log("[3] the runtime decision for an installed layout");
  if (process.platform === "linux") console.log("  SKIP 3: Linux runs a package whose dependencies live outside it without a private copy, so it never walks such a link");
  else {
    const layout = decision("installed");
    check("3 an installed package's hosted Manager still selects the private runtime copy", layout.asked === true, layout);
  }

  console.log("[5] the macOS hosted Manager's LaunchAgent bootstrap");
  if (process.platform !== "darwin") console.log("  SKIP 5: only macOS launches hosted Managers as LaunchAgents");
  else {
    const checkout = bootstrapOf("checkout"), retained = bootstrapOf("retained"), missing = bootstrapOf("checkout-missing");
    const other = bootstrapOf("package-not-checkout"), parentLink = bootstrapOf("checkout-parent-link");
    check("5a the verified checkout's Manager runs that checkout's own LaunchAgent bootstrap", checkout.bootstrap === checkout.sibling, checkout);
    check("5b a Manager launched from a retained copy runs the copy's bootstrap", retained.bootstrap === retained.sibling, retained);
    const brewed = bootstrapOf("retained-homebrew");
    check("5b a Manager on Homebrew's Node.js, which isn't copied, runs the bootstrap beside its launcher", brewed.bootstrap === brewed.sibling, brewed);
    check("5c a missing bootstrap still refuses", /LaunchAgent entry is missing/.test(missing.error ?? ""), missing);
    check("5d a dist/cotal.js vector that is not the verified checkout entry does not take the package's sibling bootstrap",
      other.bootstrap !== other.sibling && /LaunchAgent entry is missing/.test(other.error ?? ""), other);
    check("5e a checkout whose dist/daemon is a link out of the package refuses its bootstrap", parentLink.bootstrap === undefined && parentLink.error !== undefined, parentLink);
    // realpath and a lexical lstat walk the same folders, and a leaf lstat never reports a link as a regular file,
    // so no ordinary state lets an unresolvable bootstrap pass the leaf check. The cell pins the refusal instead.
    const loop = bootstrapOf("checkout-leaf-loop");
    check("5f a bootstrap whose real path cannot be resolved refuses as unverifiable, not as missing",
      loop.bootstrap === undefined && loop.error === "The hosted Manager LaunchAgent entry's location could not be verified (ELOOP)", loop);
  }

  console.log("[6] a Manager that has not answered yet is not reported as absent");
  const starting = notAnswering();
  check("6 a starting Manager keeps its reason, remedy and code, and says only that setup could not confirm an answering Manager",
    starting.message === `waiting for the hosted Manager to initialize and register. ${unconfirmed("unit.one", "s1")}`
      && starting.remedy === "wait, then read the space's status" && starting.code === "LIFECYCLE_BLOCKED" && starting.nativeCode === "STARTING"
      && !/has no Manager/.test(starting.message ?? ""), starting);

  prepareRunner();
  const { prepareUpdateParticipant } = await import("../../implementations/auth/smoke/update-participant.fixture.js");
  const report: Record<string, unknown> = {};
  closeParticipant = await prepareUpdateParticipant({ env: { ...env, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: configRoot }, project, cotalHome, report, label: "checkout-setup" });
  const space = (report.participant as { space: string }).space;
  const fixture = join(root, "standin");
  mkdirSync(fixture, { mode: 0o700 });
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "cotal-checkout-setup-standin", version: "0.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
  writeFileSync(join(fixture, "index.js"), `import {registry} from '@cotal-ai/core';registry.register({kind:'connector',name:'checkout-standin',requires:['node'],buildLaunch:()=>({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('COTAL_')))})});`);
  // Preparation only, as the update rigs do: a checkout writes the seed store when told it is a sandbox.
  env.COTAL_ALLOW_CHECKOUT_SEED = "1";
  for (const [label, argv] of [["seed published connectors", ["ext", "seed"]], ["register stand-in connector", ["ext", "add", fixture]]] as const) {
    const row = await cotal(label, [...argv]);
    assert.equal(row.exit, 0, `${label}: ${row.stdout}${row.stderr}`);
  }

  console.log("[1] setup from the checkout starts the space's Manager");
  const setup = await cotal("setup from the checkout", ["daemon", "setup", "--space", space, "--json"]);
  installed = true;
  if (windows) {
    const refusal = envelope(setup).error;
    check("1W on Windows, setup from a checkout is not supported yet and refuses plainly, naming the link the private copy cannot follow and the running service",
      setup.exit === 2 && refusal?.code === "LIFECYCLE_BLOCKED" && !!refusal.message?.startsWith("execution inventory link escapes its package: node_modules/@cotal-ai/")
        && refusal.message.endsWith(unconfirmed(windowsUnit(setup.stderr), space)), { exit: setup.exit, error: refusal });
  } else check("1 setup from the checkout exits 0 with the hosted Manager answering",
    setup.exit === 0 && envelope(setup).result?.manager?.state === "answering", { exit: setup.exit, error: envelope(setup).error, stderr: setup.stderr.slice(-1500) });

  console.log("[4] a refused Manager start names the service setup left running");
  const removed = await cotal("uninstall before the refused setup", ["daemon", "uninstall", "--yes", "--json"]);
  assert.equal(removed.exit, 0, `uninstall: ${removed.stdout}${removed.stderr}`);
  installed = false;
  const cleanupRecord = join(cotalHome, "daemon", spaceSegment(space), "manager-cleanup.json");
  rmSync(cleanupRecord, { force: true });
  mkdirSync(cleanupRecord, { recursive: true, mode: 0o700 });
  const refused = await cotal("setup with a refused Manager", ["daemon", "setup", "--space", space, "--json"]);
  installed = true;
  const unit = /service: (\S+)/.exec(refused.stderr)?.[1];
  const error = envelope(refused).error;
  check("4 control: setup refused the planted Manager start and installed the service",
    refused.exit === 2 && error?.code === "LIFECYCLE_BLOCKED" && unit !== undefined, { exit: refused.exit, error, unit });
  check("4 the refusal says the service answered and setup could not confirm an answering Manager, keeping the Manager's reason",
    unit !== undefined && !!error?.message?.startsWith("invalid hosted Manager cleanup record: ") && error.message.endsWith(unconfirmed(unit, space)), error);
  rmSync(cleanupRecord, { recursive: true, force: true });
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  if (installed) await cotal("uninstall native service", ["daemon", "uninstall", "--yes", "--json"]);
  await closeParticipant?.().catch(error => console.log(`  cleanup: ${(error as Error).message}`));
  rmSync(cotalHome, { recursive: true, force: true });
  rmSync(join(configRoot, windows ? "Cotal" : "cotal"), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  if (failed()) console.log(`\n--- transcript ---\n${transcript.join("\n")}`);
  finish();
  process.exit();
}
