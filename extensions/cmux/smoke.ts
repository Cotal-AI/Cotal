/**
 * Security smoke for @cotal-ai/cmux — proves the pane launcher never exposes the agent's env secrets:
 * the script is written 0o600 inside a fresh 0o700 dir (not a world-readable /tmp file at a
 * predictable path), and the secret env VALUES live only in that owner-only file, never in the
 * returned `bash <path>` command. Exercises paneCommand directly, so it needs no cmux CLI and runs in
 * CI. Run: pnpm smoke:cmux
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registry } from "@cotal-ai/core";
import * as cmuxPkg from "./src/index.js";
import { CmuxRuntime, paneCommand } from "./src/runtime.js";
import { waitForWorkspaceExit } from "./src/driver.js";

// The cmux launcher contract is POSIX by construction: a bash script written 0o600 inside a
// 0o700 dir. On Windows those modes are a no-op and bash is not the shell; secret-at-rest
// hardening there is asserted by smoke:secret-fs (NTFS ACLs). Scope, loudly and counted, rather
// than fail on a contract the platform cannot express.
if (process.platform === "win32") {
  console.log("  \u2713 win32: cmux launcher contract is POSIX-scoped; NTFS hardening is asserted by smoke:secret-fs");
  process.exit(0);
}


let passed = 0;
let failed = 0;
function ok(label: string, val: unknown): void {
  if (val) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}`);
    failed++;
  }
}

async function rejects(label: string, fn: () => Promise<unknown>, pattern?: RegExp): Promise<void> {
  try {
    await fn();
    ok(`${label} (expected rejection)`, false);
  } catch (err) {
    ok(label, !pattern || pattern.test((err as Error).message));
  }
}

const SECRET = "leak-canary-cmux-DO-NOT-LEAK";
const envRoot = mkdtempSync(join(tmpdir(), "cotal-cmux-env-"));
const previousEnvTmp = process.env.TMPDIR;
try {
  process.env.TMPDIR = envRoot;
  for (const name of ["$(touch MARKER)X", "`touch MARKER`X", "A;true", "A=B", "A B", "A\n", "1NAME", ""]) {
    let message = "";
    let launch: ReturnType<typeof paneCommand> | undefined;
    try { launch = paneCommand({ command: "/bin/true", env: { [name]: "1" } }); }
    catch (error) { message = (error as Error).message; }
    if (launch) rmSync(launch.dir, { recursive: true, force: true });
    ok(`unsafe env name is refused (${JSON.stringify(name)})`,
      message === `cmux: refusing to render unsafe env var name ${JSON.stringify(name)}`);
    ok("unsafe env name creates no launcher files", readdirSync(envRoot).length === 0);
  }
  const literal = "$(touch MARKER) 'quoted' `touch OTHER_MARKER`\nnext line";
  const launch = paneCommand({
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify([process.env.NAME,process.env._name2]))"],
    env: { NAME: literal, _name2: "valid" },
    cwd: envRoot,
  });
  const output = execFileSync("bash", ["-c", launch.command], { cwd: envRoot, encoding: "utf8", timeout: 5_000 });
  ok("valid env names preserve literal values",
    output === JSON.stringify([literal, "valid"]));
  ok("shell syntax in an env value does not execute", !existsSync(join(envRoot, "MARKER")) && !existsSync(join(envRoot, "OTHER_MARKER")));
  ok("executed launcher removes its directory", !existsSync(launch.dir));
} finally {
  if (previousEnvTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousEnvTmp;
  rmSync(envRoot, { recursive: true, force: true });
}

const cmd = paneCommand({ command: "/bin/echo", args: ["hi"], env: { COTAL_CONTROL_KEY: SECRET }, cwd: "/tmp" }).command;

ok("paneCommand returns a `bash <path>` invocation", /^bash '\/.*\/launch\.sh'$/.test(cmd));
const scriptPath = cmd.replace(/^bash\s+'|'$/g, "");
ok("launcher script is 0o600 (owner-only, never world-readable)", (statSync(scriptPath).mode & 0o777) === 0o600);
ok("launcher dir is 0o700 (owner-only)", (statSync(dirname(scriptPath)).mode & 0o777) === 0o700);
ok("returned command does NOT contain the secret (no argv leak)", !cmd.includes(SECRET));
ok("secret lives in the launcher script (read from the file, not the command line)", readFileSync(scriptPath, "utf8").includes(SECRET));

try {
  rmSync(dirname(scriptPath), { recursive: true, force: true });
} catch {
  /* best-effort cleanup */
}

ok("package exports CmuxRuntime and cmuxRuntimeProvider, not cmuxTerminalProvider", "CmuxRuntime" in cmuxPkg && "cmuxRuntimeProvider" in cmuxPkg && !("cmuxTerminalProvider" in cmuxPkg));
ok("importing @cotal-ai/cmux registers runtime/cmux and no terminal provider", registry.has("runtime", "cmux") && !registry.has("terminal", "cmux") && registry.all("terminal").length === 0);
{
  let refusal = "";
  try { registry.resolve("terminal", "cmux"); } catch (e) { refusal = (e as Error).message; }
  ok("resolving 'terminal/cmux' throws", refusal === 'no terminal registered for "cmux"');
}

if ((process.platform as NodeJS.Platform) !== "win32") {
  const stubDir = mkdtempSync(join(tmpdir(), "cotal-cmux-wait-"));
  // The extension is load-bearing. This stub is written under TMPDIR and its body is CommonJS,
  // and node picks the module system for an extensionless file from the nearest package.json
  // above it. With TMPDIR pointing inside a "type": "module" package the stub is read as ESM
  // and its require() call throws, which failed the suite by where TMPDIR happened to point.
  const stub = join(stubDir, "cmux-stub.cjs");
  const state = join(stubDir, "workspace-open");
  const previousBin = process.env.CMUX_BUNDLED_CLI_PATH;
  const previousTmp = process.env.TMPDIR;
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const id = "11111111-1111-4111-8111-111111111111";
if (args.includes("ping")) process.exit(0);
if (args.includes("new-workspace")) { fs.writeFileSync(state, "open"); process.stdout.write(id); process.exit(0); }
if (args.includes("list-workspaces")) { if (fs.existsSync(state)) process.stdout.write("workspace:77 " + id + " cotal-stop-agent"); process.exit(0); }
if (args.includes("close-workspace")) { fs.rmSync(state, { force: true }); process.stdout.write("OK"); process.exit(0); }
process.stdout.write("OK");
`,
    { mode: 0o700 },
  );
  try {
    process.env.CMUX_BUNDLED_CLI_PATH = stub;
    process.env.TMPDIR = stubDir;
    writeFileSync(state, "open");
    setTimeout(() => rmSync(state, { force: true }), 5);
    await waitForWorkspaceExit("11111111-1111-4111-8111-111111111111", {
      timeoutMs: 500,
      pollMs: 1,
    });
    ok("waitForWorkspaceExit resolves on authoritative disappearance", true);

    writeFileSync(state, "open");
    await rejects(
      "waitForWorkspaceExit times out while the workspace still exists",
      () => waitForWorkspaceExit("11111111-1111-4111-8111-111111111111", {
        timeoutMs: 50,
        pollMs: 1,
      }),
      /did not close within 50ms/,
    );

    process.env.CMUX_BUNDLED_CLI_PATH = join(stubDir, "missing-cmux");
    await rejects(
      "waitForWorkspaceExit fails loud when cmux state is unknown",
      () => waitForWorkspaceExit("11111111-1111-4111-8111-111111111111", {
        timeoutMs: 50,
        pollMs: 1,
      }),
      /couldn't prove workspace/,
    );
    process.env.CMUX_BUNDLED_CLI_PATH = stub;

    const handle = new CmuxRuntime().spawn(
      "stop-agent",
      { command: "/bin/sleep", args: ["30"], env: {} },
      "/tmp",
    );
    ok("cmux runtime handle implements waitForExit", typeof handle.waitForExit === "function");
    // Declared, not discovered by catching the throw from attach(): a caller reads this to decide
    // whether to ask for an attach at all, so a foreground `cotal spawn` on this runtime launches
    // the seat and stops there instead of failing on an attach that cannot open.
    ok("the runtime declares that it streams no terminal", new CmuxRuntime().streamsTerminal === false);
    ok("cmux handle reports running from exact workspace inventory", handle.status() === "running");
    handle.stop({ graceful: false });
    await handle.waitForExit!();
    ok("cmux stop -> waitForExit proves workspace disappearance", handle.status() === "exited");
    ok("stub workspace was closed", !existsSync(state));

    // A later manager has only the handle's reference. It takes the agent back by its process, whatever cmux says of the tab.
    writeFileSync(
      stub,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
if (args.includes("new-workspace")) {
  fs.writeFileSync(state, "open");
  const { command } = JSON.parse(args[args.indexOf("--layout") + 1]).pane.surfaces[0];
  require("node:child_process").spawn("sh", ["-c", command], { detached: true, stdio: "ignore" }).unref();
  process.stdout.write("OK workspace:77");
} else if (args.includes("list-workspaces")) process.stdout.write(fs.existsSync(state) ? "workspace:77 11111111-1111-4111-8111-111111111111 cotal-kept-agent" : "");
else if (args.includes("close-workspace")) fs.rmSync(state, { force: true });
`,
      { mode: 0o700 },
    );
    // An ended program stays listed until its parent collects it, and signal 0 still reaches it then. So its state is read.
    const lives = (pid: number): boolean => /^[^ZX]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    const keptSeat = async () => {
      const seat = new CmuxRuntime().spawn("kept-agent", { command: "sleep", args: ["300"], env: { PATH: process.env.PATH ?? "" } }, "/tmp");
      await seat.referenceReady!();
      return { seat, pid: Number(seat.reference!.id.split(".").at(-4)) };
    };
    const closing = await keptSeat();
    ok("the reference names the tab by its lasting id and the agent's own process",
      closing.seat.reference!.id.startsWith(`11111111-1111-4111-8111-111111111111.${closing.pid}.`) && execFileSync("ps", ["-o", "args=", "-p", String(closing.pid)], { encoding: "utf8" }).trim() === "sleep 300");
    const taken = new CmuxRuntime().adopt(closing.seat.reference!);
    taken.stop({ graceful: false });
    await taken.waitForExit!();
    ok("another runtime takes the agent back by it, and a stop there ends the agent and closes its tab", !lives(closing.pid) && !existsSync(state) && closing.seat.status() === "exited");
    const moved = await keptSeat();
    rmSync(state);
    ok("an agent whose tab cmux no longer lists is taken back while its process runs", new CmuxRuntime().adopt(moved.seat.reference!).status() === "running");
    process.env.CMUX_BUNDLED_CLI_PATH = join(stubDir, "missing-cmux");
    const ended = await new CmuxRuntime().reap(moved.seat.reference!);
    ok("and it is ended by its reference when cmux does not answer", ended.outcome === "reaped" && ended.detail.includes("its tab could not be closed") && !lives(moved.pid));
  } finally {
    if (previousBin === undefined) delete process.env.CMUX_BUNDLED_CLI_PATH;
    else process.env.CMUX_BUNDLED_CLI_PATH = previousBin;
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    rmSync(stubDir, { recursive: true, force: true });
  }
}

// Name validation runs before the runtime checks whether cmux is reachable.
for (const dashed of ["-reviewer", "--reviewer"]) {
  let refusal = "";
  try { new CmuxRuntime().spawn(dashed, { command: "true", args: [], env: {} }, "/tmp"); }
  catch (error) { refusal = (error as Error).message; }
  ok(`spawn refuses an agent name that begins with - (${dashed})`, refusal.includes("not starting with -"));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
console.log("CMUX SMOKE COMPLETE");
if (failed > 0) process.exit(1);
