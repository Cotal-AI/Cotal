/**
 * LIVE e2e for `cotal up --detach` — the stage-2b claim the docs make ("start the mesh + delivery
 * daemon + manager") exercised as REAL usage: the actual binary as subprocesses, a real JWT-authed
 * broker on an isolated port, and the control plane answering a real `cotal ps`.
 *
 *  1. `up --detach` (auth default) brings up ALL THREE: nats-server, delivery daemon, manager —
 *     pid files written, processes alive, the delivery-aware marker bound to the manager pid.
 *  2. a real `cotal ps` is ANSWERED by the detached manager (control plane reachable, creds minted
 *     from this folder's auth — the exact "spawn --detach works right after up" promise), and with
 *     no agents it lists that manager's instance id, which `ps --on` takes. With no connector
 *     installed, an unpinned `spawn -d` is refused and names that manager and the `cotal ext add` to run. Its
 *     `Managed launch` plan is on stdout and only the refusal is on stderr. A `spawn -d` pinned to
 *     that manager is refused by it, and the manager's log holds one line naming that request's
 *     id, the persona and the reason the caller got.
 *  2b. a refresh whose delivery launch LOSES the single-flight lease exits non-zero and says so,
 *     instead of reporting a healthy control plane over a child that is already dead (#837).
 *  3. `cotal down` stops all three: pid files gone, processes dead, port closed.
 *  3b. A SIGINT to that bare `down --yes` names the members it stopped and those still running and
 *     exits 130: after the heading, in each member's stop (the stop finishes and prints its line
 *     first, and `status` reads no stale pidfile), and twice in the manager's stop (at once).
 *  3c. #3892: in a fresh open root, a refresh ensures the manager as the first boot did. Healthy
 *     refreshes with and without `--runtime` exit 0, keep the manager pid and print no line about
 *     starting a stopped stack. Once that manager is retired, a `--no-manager` refresh stays
 *     broker-only, and a refresh over a manager pidfile that holds no pid exits 1 with the degraded
 *     report with or without `--runtime`. The report names no internal component and wraps on an
 *     80-column terminal. `down` refuses that pidfile too, so its Next first asks the operator to
 *     confirm that no manager runs for the folder, which this fixture knows because it retired the
 *     manager itself, then names removing the file and a bare `cotal up`, which restores the manager.
 *  3d. In the first root, which still holds the static stack's accounts, an open `up --detach` exits
 *     0 and starts no delivery daemon, and its `down` stops the broker and manager and nothing else.
 *  3e. Static and open boots then alternate in that root, twice. Every boot exits 0 with a manager
 *     that answers `ps`, a static boot runs one delivery daemon and an open boot none, and every
 *     `down` leaves no broker, manager or delivery daemon of the space running.
 *  4. #1307: Ctrl-C on a FOREGROUND `up` follows the same sparing rule as bare `down`. One managed
 *     seat (a shim `claude` on PATH: a real core-dist endpoint that joins presence and stays alive)
 *     runs on the in-process pty runtime, so it cannot outlive the manager: after the SIGINT the
 *     manager, broker and seat are gone, the report names the seat as stopped with the manager,
 *     and the process exits within a bounded time.
 *
 * Sandboxes COTAL_HOME + a temp project root; tears down via `cotal down` + own-pid SIGTERM only —
 * never pkill, so a co-running broker on :4222 is untouched. Needs `nats-server` on PATH. On a host
 * other stacks share, set COTAL_SMOKE_SHARED_HOST=1: the default-port cells then skip rather than
 * start an open broker on a free :4222.
 * Run: pnpm smoke:up-stack:live
 */
import { spawn as spawnProc, spawnSync, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { renderDetachedSummary } from "../../implementations/cli/src/lib/up-report.js";
import { readStackJournal } from "../../implementations/cli/src/lib/stack-journal.js";
import { shellWord } from "../../implementations/cli/src/lib/endpoint-errors.js";
import { clean, cotalPty } from "../../implementations/cli/smoke/_console-pty.js";
import { assertSmokeSandboxDown, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { canonicalLocalProcessPath, deliveryCredsKey, DELIVERY_PIDFILE, displayWidth, MANAGER_DELIVERY_AWARE_MARKER, MANAGER_LOGFILE, MANAGER_PIDFILE, MANAGER_SPARE_CAPABILITY, readMaintenanceLockHolder, resolveOnPath, workspaceSecretStore } from "@cotal-ai/workspace";

// Ephemeral OS-assigned port: no fixed-port collision across back-to-back / concurrent runs.
const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const DEFAULT_SERVER = "nats://127.0.0.1:4222";
const WT = resolve(import.meta.dirname, "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");

const home = mkdtempSync(join(tmpdir(), "cotal-upstack-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-upstack-root-"));
const autoRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-auto-"));
const occupantRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-occupant-"));
const warningRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-warning-"));
const openRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-open-"));
const clonedRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-cloned-"));
const fakeBin = mkdtempSync(join(tmpdir(), "cotal-upstack-bin-"));
const configDir = join(home, "xdg");
const anchors = new Map([
  [root, recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir })],
  [autoRoot, recordSmokeSandbox({ root: autoRoot, cotalHome: home, xdgConfigHome: configDir })],
  [occupantRoot, recordSmokeSandbox({ root: occupantRoot, cotalHome: home, xdgConfigHome: configDir })],
  [warningRoot, recordSmokeSandbox({ root: warningRoot, cotalHome: home, xdgConfigHome: configDir })],
  [clonedRoot, recordSmokeSandbox({ root: clonedRoot, cotalHome: home, xdgConfigHome: configDir })],
]);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1",
};

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const cliWithTimeout = (cwd: string, timeout: number, ...args: string[]) => {
  const options = { cwd, env, encoding: "utf8" as const, timeout };
  assertSmokeSandboxDown(anchors.get(cwd), args, options);
  return spawnSync(TSX, [CLI, ...args], options);
};
const cliIn = (cwd: string, ...args: string[]) => cliWithTimeout(cwd, 120_000, ...args);
const cliInEnv = (cwd: string, extraEnv: NodeJS.ProcessEnv, ...args: string[]) => {
  const options = { cwd, env: { ...env, ...extraEnv }, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(anchors.get(cwd), args, options);
  return spawnSync(TSX, [CLI, ...args], options);
};
const cli = (...args: string[]) => cliIn(root, ...args);
type AcpReply = { id: number; result?: { authMethods?: unknown[]; stopReason?: string }; error?: { code: number; message: string; data?: { details?: string } } };
async function withAcp<T>(cwd: string, test: (rpc: (method: string, params: object) => Promise<AcpReply>) => Promise<T>, server?: string): Promise<T> {
  const child = spawnProc(process.execPath, ["--import", join(WT, "implementations/acp/dist/index.js"), join(WT, "bin/dist/cotal.js"), "acp", "--space", basename(cwd), ...(server ? ["--server", server] : [])],
    { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise((done) => child.once("close", done));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
  let id = 0;
  try {
    return await test(async (method, params) => {
      const requestId = ++id;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
      for (let line = await lines.next(); !line.done; line = await lines.next()) {
        const reply = JSON.parse(line.value) as AcpReply;
        if (reply.id === requestId) return reply;
      }
      throw new Error(`ACP closed before answering ${method}`);
    });
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(deadline);
  }
}
function acpOnOpenSpace(server?: string) {
  return withAcp(openRoot, async (rpc) => {
    const init = await rpc("initialize", { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } } });
    const opened = await rpc("session/new", { cwd: openRoot, mcpServers: [] });
    return { init: init.result, refusal: opened.error };
  }, server);
}
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** The rows of a report's last Next section, each as its command and description. */
const nextRows = (stdout: string) => {
  const lines = plain(stdout).trimEnd().split("\n");
  return lines.slice(lines.lastIndexOf("Next") + 1).map((line) => /^ {2}(\S.*?) {2,}(\S.*)$/.exec(line)?.slice(1));
};
/** The first line under Next, for a Next that states a check before its commands. */
const nextCheck = (stdout: string) => {
  const lines = plain(stdout).trimEnd().split("\n");
  return lines[lines.lastIndexOf("Next") + 1]?.trim();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidOf = (file: string) => Number(readFileSync(join(root, ".cotal", file), "utf8").trim());
// The runtime records are per-space now, so their names come from the SHIPPED expansion rather than
// a literal. This suite ups without `--space`, so a new project's space takes its folder's name.
const SPACE = basename(root);
const record = (template: string) => canonicalLocalProcessPath(template, { root, space: SPACE });
const recordName = (template: string) => record(template).slice(join(root, ".cotal").length + 1);
const portOpenAt = (port: number) =>
  new Promise<boolean>((res) => {
    const s = createConnection({ host: "127.0.0.1", port }, () => { s.destroy(); res(true); });
    s.on("error", () => res(false));
    s.setTimeout(400, () => { s.destroy(); res(false); });
  });
const portOpen = () => portOpenAt(PORT);
/** The pids of the running `daemon` processes for `space`, read from the process table (Linux). */
const daemonsOf = (daemon: "__daemon-deliver" | "__daemon-manager", space: string) => readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).filter((entry) => {
  try {
    const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
    const at = argv.indexOf(daemon);
    return at >= 0 && argv[at + 1] === "--space" && argv[at + 2] === space;
  } catch {
    return false;
  }
}).map(Number);
const deliveryDaemons = (space: string) => daemonsOf("__daemon-deliver", space);

const pids: number[] = [];
let startedOccupant = false;
try {
  const launchers = ["cotal", "pnpm cotal"];
  ok("detached summary omits unavailable mode-dependent components", launchers.some((launcher) => renderDetachedSummary({
    pid: 42,
    delivery: false,
    authService: false,
    manager: false,
  }) === `✓ running in the background: nats-server (pid 42) - stop with: \`${launcher} down\``));
  ok("detached summary reports partial component availability independently", launchers.some((launcher) => renderDetachedSummary({
    pid: 42,
    delivery: true,
    authService: false,
    manager: false,
  }) === `✓ running in the background: nats-server (pid 42), delivery daemon - stop with: \`${launcher} down\``));
  // Bare `down` refuses the machine home, so the home stack's summary names the stop that works.
  ok("a machine-home summary names down --preserve-state, the stop that reaches the home stack", launchers.some((launcher) => renderDetachedSummary({
    pid: 42,
    delivery: true,
    authService: false,
    manager: true,
    machineHome: true,
  }) === `✓ running in the background: nats-server (pid 42), delivery daemon, manager - stop with: \`${launcher} down --preserve-state\``));
  // With no manager, --preserve-state refuses until one serves the space, so the summary names both steps.
  ok("a machine-home summary with no manager names cotal up before down --preserve-state", launchers.some((launcher) => renderDetachedSummary({
    pid: 42,
    delivery: true,
    authService: false,
    manager: false,
    machineHome: true,
  }) === `✓ running in the background: nats-server (pid 42), delivery daemon - stop with: \`${launcher} up\` to start its manager, then \`${launcher} down --preserve-state\``));

  // Default-port collision: `up` without an explicit `--server` should allocate a free port and
  // record it, not fail with "use --server ...:<port>". If the developer already has a real :4222
  // broker, leave it alone; otherwise start a sandbox occupant and tear it down below. The default
  // address is fixed, so that occupant is an open broker on :4222 that any client on the host can
  // join while it runs. COTAL_SMOKE_SHARED_HOST=1 says other stacks share this host, so a free :4222
  // skips these cells instead.
  const defaultFree = !(await portOpenAt(4222));
  if (defaultFree && process.env.COTAL_SMOKE_SHARED_HOST === "1") {
    console.log("  - skipped: the default-port collision cells, because COTAL_SMOKE_SHARED_HOST=1 and :4222 is free, so they would start an open broker there");
  } else {
    if (defaultFree) {
      const occupant = cliIn(occupantRoot, "up", "--detach", "--open");
      ok("default-port occupant starts for auto-port regression", occupant.status === 0, occupant.stdout + occupant.stderr);
      startedOccupant = true;
    }
    const auto = cliIn(autoRoot, "up", "--detach", "--open", "--space", "auto");
    ok("up --detach auto-selects a free port when :4222 is occupied", auto.status === 0, auto.stdout + auto.stderr);
    const autoEntry = JSON.parse(readFileSync(join(home, "meshes", "space.6175746f.json"), "utf8")) as { server: string };
    ok("auto-port mesh is not recorded on the default server", autoEntry.server !== DEFAULT_SERVER, autoEntry);
    ok("auto-port mesh broker is reachable", await portOpenAt(Number(new URL(autoEntry.server).port)), autoEntry);
    cliIn(autoRoot, "down", "--yes");
    if (startedOccupant) cliIn(occupantRoot, "down", "--yes");
  }

  // The warning needs a real invocation id, 32 hex characters, and the unit's MainPID equal to the
  // up process. up runs systemctl as its own direct child, so the fake's $PPID is that pid.
  const invocationId = "0123456789abcdef0123456789abcdef";
  const fakeSystemctl = join(fakeBin, "systemctl");
  writeFileSync(fakeSystemctl, `#!/bin/sh\nprintf '%s\\n' 'Type=oneshot' 'RemainAfterExit=yes' 'Id=cotal-warning.service' 'InvocationID=${invocationId}' "MainPID=$PPID"\n`);
  chmodSync(fakeSystemctl, 0o755);
  const warned = cliInEnv(warningRoot, {
    INVOCATION_ID: invocationId,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
  }, "up", "--detach", "--open", "--space", "warning", "--server", `nats://127.0.0.1:${await freePort()}`);
  const warnedOutput = plain(warned.stdout + warned.stderr);
  ok("up --detach keeps starting under the false-green unit shape", warned.status === 0, warnedOutput);
  ok("up --detach warns about the exact systemd unit", warnedOutput.includes("cotal-warning.service is Type=oneshot with RemainAfterExit=yes"), warnedOutput);
  ok("up --detach warning names the operator guide section", warnedOutput.includes("Supervising the detached stack"), warnedOutput);
  cliIn(warningRoot, "down", "--yes");

  // 1) the full stack comes up from ONE command, JWT-authed by default.
  const up = cli("up", "--detach", "--server", SERVER);
  ok("up --detach exits 0", up.status === 0, up.stdout + up.stderr);
  ok(
    "auth up reports the exact running component set",
    /^✓ running in the background: nats-server \(pid \d+\), delivery daemon, manager - stop with: `(?:pnpm )?cotal down`$/m.test(plain(up.stdout)),
    up.stdout,
  );
  ok("old generic background wording is absent", !/mesh running in the background/.test(up.stdout), up.stdout);
  const upText = plain(up.stdout);
  ok("the receipt begins with the mesh it started", upText.startsWith(`Mesh: ${SPACE}\n\n`), up.stdout);
  ok("it says the new project's space is named after its folder", upText.includes(`This new project's space is named after its folder, "${SPACE}"`), up.stdout);
  ok("it ends with a Next that launches an agent and stops the stack", launchers.some((launcher) =>
    new RegExp(`\nNext\n\\s+${launcher} spawn --space ${SPACE}\\s+Launch your default agent\n\\s+${launcher} down\\s+Stop the stack\\s*$`).test(upText)), up.stdout);
  for (const [file, label] of [["nats.pid", "nats-server"], [recordName(DELIVERY_PIDFILE), "delivery daemon"], [recordName(MANAGER_PIDFILE), "manager"]] as const) {
    const pid = pidOf(file);
    pids.push(pid);
    ok(`${label} is up (${file} + alive)`, Number.isFinite(pid) && alive(pid), pid);
  }
  ok("delivery-aware marker is bound to the manager pid", pidOf(recordName(MANAGER_DELIVERY_AWARE_MARKER)) === pidOf(recordName(MANAGER_PIDFILE)));
  // The launcher starts each daemon under the daemon node flag: it is among the node flags before
  // the entry script, which is what the daemon's own process.execArgv holds.
  if (process.platform === "linux") {
    for (const [file, label] of [[recordName(DELIVERY_PIDFILE), "delivery daemon"], [recordName(MANAGER_PIDFILE), "manager"]] as const) {
      const argv = readFileSync(`/proc/${pidOf(file)}/cmdline`, "utf8").split("\0").filter(Boolean);
      const entry = argv.indexOf(CLI);
      ok(`the ${label} runs under node --max-semi-space-size=1`, entry > 0 && argv.slice(1, entry).includes("--max-semi-space-size=1"), argv);
    }
  }
  ok("auth material was provisioned (.cotal/auth)", existsSync(join(root, ".cotal", "auth")));
  const persona = join(root, ".cotal", "agents", "default.md");
  ok("up --detach writes the default persona into the root's catalog and says so", existsSync(persona) && /wrote default persona: .*default\.md/.test(plain(up.stdout)), up.stdout);

  // 2) the manager ANSWERS a real `cotal ps` — no pre-arranged creds, resolved from the folder's
  //    auth + the sandboxed mesh registry, exactly as an operator would run it. Retried while the
  //    detached manager finishes booting (tsx compile + broker connect).
  let answered = false;
  let last = { stdout: "", stderr: "" };
  for (let i = 0; i < 15 && !answered; i++) {
    const r = cli("ps");
    last = { stdout: r.stdout, stderr: r.stderr };
    answered = r.status === 0 && /^\s*No managed agents\.$/m.test(r.stdout);
    if (!answered) await sleep(2000);
  }
  ok("cotal ps is answered by the detached manager", answered, last);
  // With no agents, `ps` still lists the manager that answered by the instance id `--on` takes.
  const listed = /^Manager\n\s+instance:\s+([a-z0-9]{26,32})$/m.exec(plain(last.stdout))?.[1];
  const census = (() => { try { return (JSON.parse(cli("ps", "--json").stdout) as { result?: { managers?: { instanceId: string }[] } }).result?.managers; } catch { return undefined; } })();
  const pinned = listed ? cli("ps", "--on", listed) : undefined;
  ok("with no agents, ps lists the answering manager's instance id, and ps --on takes it",
    listed !== undefined && census?.length === 1 && census[0]?.instanceId === listed && pinned?.status === 0 && plain(pinned.stdout).includes(`instance: ${listed}`), { stdout: last.stdout, census, pinned: pinned?.stdout ?? pinned?.stderr });
  // No connector is installed, so the manager leaves the class queue and the broker answers an
  // unpinned launch with no responders: a refusal that says why and what to add, never an unknown.
  const unserved = cli("spawn", "-d");
  const unservedOut = plain(unserved.stdout + unserved.stderr);
  ok("an unpinned spawn -d with no agent application refuses DEPENDENCY_UNAVAILABLE, exit 2, naming the manager and the cotal ext add",
    unserved.status === 2 && unservedOut.includes(`no manager of yours takes unpinned launches: none has an agent application installed (manager ${listed} on host `)
      && /Code:\s+DEPENDENCY_UNAVAILABLE/.test(unservedOut) && /Native outcome:\s+not-executed/.test(unservedOut) && /`cotal ext add [^`]+`, then restart that manager/.test(unservedOut),
    { status: unserved.status, out: unservedOut });
  // The plan a managed launch prints is this command's report, so it goes to stdout; only the refusal is on stderr.
  ok("its Managed launch plan is on stdout, and stderr holds the refusal without it",
    /Managed launch\n/.test(plain(unserved.stdout)) && !/Managed launch\n/.test(plain(unserved.stderr)) && /Request refused/.test(plain(unserved.stderr)), { stdout: unserved.stdout, stderr: unserved.stderr });
  // A launch pinned to this manager reaches it, and the manager refuses it: it has no agent application.
  const pinnedSpawn = cli("spawn", "-d", "--on", String(listed));
  const pinnedErr = plain(pinnedSpawn.stderr);
  const request = /Original request:\s+([0-9a-f-]{36})/.exec(pinnedErr)?.[1];
  const reason = /Request refused\n\s+(.+)\n/.exec(pinnedErr)?.[1];
  ok("a spawn -d pinned to that manager is refused DEPENDENCY_UNAVAILABLE, exit 2, with its plan on stdout and its request id on stderr",
    pinnedSpawn.status === 2 && /Code:\s+DEPENDENCY_UNAVAILABLE/.test(pinnedErr) && request !== undefined && reason !== undefined && /Managed launch\n/.test(plain(pinnedSpawn.stdout)), { stdout: pinnedSpawn.stdout, stderr: pinnedErr });
  const logged = readFileSync(record(MANAGER_LOGFILE), "utf8").split("\n").filter((line) => request !== undefined && line.includes(request));
  ok("the manager logs one correlated refusal with the persona, native code and missing-connector reason",
    logged.length === 1 && logged[0]!.includes(`! spawn request ${request} for persona "default" refused (failed-precondition): `) && /no connector "claude"(?: installed - add it with | - install its integration with )/.test(logged[0]!), logged);

  // 2b) #837: a delivery launch that LOSES the single-flight lease is not a healthy control plane.
  //     Drop the pidfile - the operator-visible shape of a lost record - while the real daemon keeps
  //     running and keeps renewing its READY lease. The refresh sees no daemon, starts a second one,
  //     and that one loses the CAS and exits. `up` used to wait for ANY ready lease, find the FIRST
  //     daemon's, and report a healthy control plane over a child that was already dead.
  //     A LIVE holder rather than a SIGKILLed one's expiring record: the same code path, with no
  //     dependence on how much of the bucket TTL is left by the time the refresh reaches its CAS.
  //     The folder's delivery credential goes too. While it is on disk, the refresh recognises the
  //     row as held by this folder's previous daemon and waits it out instead of launching (#4092,
  //     covered by smoke:up-crash-repair-lease:live), so this cell would never reach the launch.
  const deliveryPidFile = record(DELIVERY_PIDFILE);
  const liveDelivery = readFileSync(deliveryPidFile, "utf8");
  const deliveryIdentityFile = `${deliveryPidFile}.identity`;
  const liveDeliveryIdentity = readFileSync(deliveryIdentityFile, "utf8");
  const secrets = workspaceSecretStore(root);
  const credsKey = deliveryCredsKey(SPACE, { injected: false, root });
  const liveDeliveryCreds = (await secrets.get(credsKey))!;
  rmSync(deliveryPidFile);
  rmSync(deliveryIdentityFile);
  await secrets.delete(credsKey);
  const lost = cli("up", "--server", SERVER);
  const lostOut = plain(lost.stdout + lost.stderr);
  ok("a refresh whose delivery launch loses the single-flight lease exits non-zero", lost.status !== 0, lostOut);
  ok("the refresh says the daemon it started exited without becoming ready", /exited without becoming ready/.test(lostOut), lostOut);
  ok("the daemon that HOLDS the lease is left running", alive(Number(liveDelivery.trim())), liveDelivery);
  // The losing launch overwrote the record and the credential with its own; put back the ones that
  // belong to the daemon that is actually serving, which `down` needs to stop it.
  writeFileSync(deliveryPidFile, liveDelivery);
  writeFileSync(deliveryIdentityFile, liveDeliveryIdentity);
  await secrets.put(credsKey, liveDeliveryCreds);

  // 2c) #1417: a refresh under --no-manager of a space whose manager is LIVE refuses rather than
  //     silently keeping or stopping it, the same way --runtime and --max-sessions refuse on a live
  //     manager. This stack has no manager-only stop, so the remedy is the whole-stack route.
  const refused = cli("up", "--server", SERVER, "--no-manager");
  const refusedOut = plain(refused.stdout + refused.stderr);
  ok("a --no-manager refresh against a live manager exits non-zero", refused.status !== 0, refusedOut);
  ok("the refusal says no command stops only the manager and names the whole-stack route",
    /no command that stops only its manager; `cotal down` stops the whole stack, then `cotal up --no-manager --space [^`]+` starts it broker-only/.test(refusedOut), refusedOut);
  ok("the manager the refresh refused to touch is left running", alive(pidOf(recordName(MANAGER_PIDFILE))), recordName(MANAGER_PIDFILE));

  // 2d) #883: a refresh that RESTORES a missing manager must say so, distinctly from a refresh that
  //     finds everything already running — the two used to print the byte-identical summary line.
  const managerPidFile = record(MANAGER_PIDFILE);
  const preRestartPid = pidOf(recordName(MANAGER_PIDFILE));
  process.kill(preRestartPid, "SIGTERM");
  let managerDead = false;
  for (let i = 0; i < 24 && !managerDead; i++) {
    await sleep(500);
    managerDead = !alive(preRestartPid);
  }
  ok("the manager is dead before the restore refresh", managerDead, preRestartPid);
  // The same refresh also writes back a default persona that went missing.
  rmSync(persona);
  const restored = cli("up", "--server", SERVER);
  const restoredOut = plain(restored.stdout + restored.stderr);
  ok("a refresh that restores a missing manager exits 0", restored.status === 0, restoredOut);
  const restoreMatch = /✓ restored in the background: manager \(pid (\d+)\)/.exec(restoredOut);
  ok("the refresh names the restored manager with a pid", restoreMatch !== null, restoredOut);
  const restoredPid = Number(restoreMatch?.[1]);
  ok("the restored pid is alive", alive(restoredPid), restoredPid);
  ok("the restored pid matches the new pidfile", pidOf(recordName(MANAGER_PIDFILE)) === restoredPid, {
    restoredPid,
    pidfile: pidOf(recordName(MANAGER_PIDFILE)),
  });
  pids[pids.indexOf(preRestartPid)] = restoredPid;
  ok("the refresh writes back the missing default persona and says so", existsSync(persona) && /wrote default persona:/.test(restoredOut), restoredOut);

  // 2e) the SAME refresh, run again with nothing to heal, must print only the already-running line
  //     and NOT the restore line - the no-op case this defect used to make indistinguishable from 2d.
  const editedPersona = `${readFileSync(persona, "utf8")}\nYou review pull requests.\n`;
  writeFileSync(persona, editedPersona);
  const noop = cli("up", "--server", SERVER);
  const noopOut = plain(noop.stdout + noop.stderr);
  ok("a no-op refresh exits 0", noop.status === 0, noopOut);
  ok("a no-op refresh does not print the restore line", !/✓ restored in the background: manager/.test(noopOut), noopOut);
  ok(
    "a no-op refresh prints the already-running line",
    new RegExp(`✓ mesh "${SPACE}" already running at`).test(noopOut),
    noopOut,
  );
  // A refresh is a receipt like a launch: it names its mesh first and ends with the steps to take.
  // It used to print the green line alone, so `up` in a running project answered without saying
  // which mesh it reached or what to do next.
  ok(
    "a no-op refresh names its mesh before the already-running line",
    plain(noop.stdout).startsWith(`Mesh: ${SPACE}\n\n✓ mesh "${SPACE}" already running at`),
    plain(noop.stdout),
  );
  ok(
    "a no-op refresh ends with the Next a launch ends with: spawn, because its manager runs, and the stop",
    /\nNext\n\s+(pnpm )?cotal spawn --space \S+\s+Launch your default agent\n\s+\1cotal down\s+Stop the stack\s*$/.test(plain(noop.stdout)),
    plain(noop.stdout),
  );
  ok("the manager pidfile is unchanged by the no-op refresh", pidOf(recordName(MANAGER_PIDFILE)) === restoredPid, managerPidFile);
  ok("a no-op refresh leaves an edited default persona byte-identical and prints no write", readFileSync(persona, "utf8") === editedPersona && !/wrote default persona/.test(noopOut), noopOut);

  // 3) down stops the whole stack, symmetric with up. Poll: the SIGTERM'd manager/daemon shut
  //    down gracefully, which can take a few seconds on slow CI.
  const down = cli("down", "--yes");
  ok("down exits 0", down.status === 0, down.stdout + down.stderr);
  ok("its stop lines follow the mesh heading and end with the step that starts it again", plain(down.stdout).startsWith(`Mesh: ${SPACE}\n\n✓ stopped`) && /\nNext\n\s+(?:pnpm )?cotal up\s+Start it again\s*$/.test(plain(down.stdout)), down.stdout);
  let dead = false;

  for (let i = 0; i < 24 && !dead; i++) {
    await sleep(500);
    dead = pids.every((p) => !alive(p)) && !(await portOpen());
  }
  ok("all pid files removed by down", [join(root, ".cotal", "nats.pid"), record(DELIVERY_PIDFILE), record(MANAGER_PIDFILE)].every((f) => !existsSync(f)));
  const retireAfterPlain = cli("down", "--yes", "--with-agents");
  ok("down --with-agents still refuses after a plain legacy stop",
    retireAfterPlain.status === 2 && /LIFECYCLE_BLOCKED/.test(retireAfterPlain.stdout + retireAfterPlain.stderr), plain(retireAfterPlain.stdout + retireAfterPlain.stderr));
  ok("all three processes are dead + broker port closed", dead, pids.filter(alive));

  // A space named after its folder keeps its registration after down, so another folder of the same
  // name is refused and does not take the name over, and a bare up starts it again on the retained
  // launcher, where the registration would otherwise have sent it to the controller stack.
  const keptFile = join(home, "meshes", `space.${Buffer.from(SPACE).toString("hex")}.json`);
  const kept = existsSync(keptFile) ? JSON.parse(readFileSync(keptFile, "utf8")) as { root: string; server: string } : undefined;
  ok("down keeps the registration of a space named after its folder", kept?.root === realpathSync(root) && kept.server === SERVER, kept);
  const twin = join(mkdtempSync(join(tmpdir(), "cotal-upstack-twin-")), SPACE);
  mkdirSync(twin);
  const twinUp = cliIn(twin, "up", "--detach", "--server", `nats://127.0.0.1:${await freePort()}`);
  if (twinUp.status === 0) cliIn(twin, "down", "--yes");
  ok("a bare up in another folder of the same name refuses CONFLICT, exit 2, naming this one, and writes nothing",
    twinUp.status === 2 && /Code:\s+CONFLICT/.test(plain(twinUp.stderr)) && plain(twinUp.stderr).includes(`"${SPACE}" is already registered at ${SERVER} for ${realpathSync(root)}`) && !existsSync(join(twin, ".cotal")), twinUp.stdout + twinUp.stderr);
  rmSync(resolve(twin, ".."), { recursive: true, force: true });
  // Its address is kept with the name: another folder's up given that address is refused as an
  // occupied one is, and starts nothing there.
  const other = mkdtempSync(join(tmpdir(), "cotal-upstack-other-"));
  const otherUp = cliIn(other, "up", "--detach", "--server", SERVER);
  if (otherUp.status === 0) cliIn(other, "down", "--yes");
  ok("another folder's up at this stopped space's address refuses CONFLICT, exit 2, naming this one, and writes nothing",
    otherUp.status === 2 && /Code:\s+CONFLICT/.test(plain(otherUp.stderr)) && plain(otherUp.stderr).includes(`${SERVER} is the broker address of "${SPACE}", registered for ${realpathSync(root)}; nothing was started`) && !existsSync(join(other, ".cotal")), otherUp.stdout + otherUp.stderr);
  // A manifest names its broker in `broker.servers`, and that address is held by the same rule, so
  // `up -f` is refused there too and its next step names the field to change.
  const manifestRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-manifest-"));
  writeFileSync(join(manifestRoot, "cotal.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: upstackmanifest\nbroker:\n  servers: ${SERVER}\n  auth: false\nchannels:\n  general:\n    description: address reservation cell\n`, { mode: 0o600 });
  const manifestUp = cliIn(manifestRoot, "up", "-f", "cotal.yaml");
  if (manifestUp.status === 0) cliIn(manifestRoot, "down", "--yes");
  ok("an up -f whose broker.servers is this stopped space's address refuses CONFLICT, exit 2, naming this one and broker.servers, and writes nothing",
    manifestUp.status === 2 && /Code:\s+CONFLICT/.test(plain(manifestUp.stderr)) &&
      plain(manifestUp.stderr).includes(`${SERVER} is the broker address of "${SPACE}", registered for ${realpathSync(root)}; nothing was started`) &&
      plain(manifestUp.stderr).includes("point broker.servers in cotal.yaml at another address") &&
      plain(manifestUp.stderr).includes(`cotal status --space ${SPACE}`) && !existsSync(join(manifestRoot, ".cotal")), manifestUp.stdout + manifestUp.stderr);
  const restart = cli("up", "--detach", "--server", SERVER);
  if (existsSync(join(root, ".cotal", "nats.pid"))) pids.push(pidOf("nats.pid"));
  ok("a bare up starts it again on the retained launcher, with no stack journal",
    restart.status === 0 && /^✓ running in the background: nats-server \(pid \d+\), delivery daemon, manager - stop with: `(?:pnpm )?cotal down`$/m.test(plain(restart.stdout)) && !existsSync(join(root, ".cotal", "stack-controller.json")),
    restart.stdout + restart.stderr);
  const previewAt = (server: string) => cliIn(manifestRoot, "up", "-f", "cotal.yaml", "--server", server, "--dry-run");
  const refusedPreview = previewAt(SERVER), advice = plain(refusedPreview.stderr);
  ok("a manifest preview at the running stack's address names its registration and keeps the retry read-only",
    refusedPreview.status === 2 && advice.includes(`registered for ${realpathSync(root)}; nothing was started`)
      && advice.includes("choose another address for --server and repeat the same --dry-run") && !advice.includes("space forget"), advice);
  const freeServer = `nats://127.0.0.1:${await freePort()}`, retriedPreview = previewAt(freeServer);
  ok("repeating the preview at another address plans the stack without starting it",
    retriedPreview.status === 0 && retriedPreview.stdout.includes(freeServer) && !existsSync(join(manifestRoot, ".cotal")), retriedPreview.stdout + retriedPreview.stderr);
  rmSync(manifestRoot, { recursive: true, force: true });
  // A read of a registration whose address this running stack serves is refused by the holder's
  // name, and the record stays: deleting it would leave its folder naming no space at all, and the
  // address is held rather than reused.
  const heldRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-held-"));
  const heldFile = join(home, "meshes", `space.${Buffer.from("upstackheld").toString("hex")}.json`);
  writeFileSync(heldFile, `${JSON.stringify({ space: "upstackheld", server: SERVER, root: heldRoot, mode: "open", origin: "up", ts: new Date().toISOString() })}\n`, { mode: 0o600 });
  const heldRead = cliIn(heldRoot, "ps", "--space", "upstackheld");
  ok("a read of another space registered at this running stack's address refuses CONFLICT, names this space as the holder, and keeps that registration",
    heldRead.status === 2 && /Code:\s+CONFLICT/.test(plain(heldRead.stderr)) &&
      plain(heldRead.stderr).includes(`"${SPACE}" is registered at that address`) &&
      plain(heldRead.stderr).includes("the registry entry was kept") &&
      plain(heldRead.stderr).includes(`cotal space forget ${SPACE}`) && existsSync(heldFile), heldRead.stdout + heldRead.stderr);
  rmSync(heldFile, { force: true });
  rmSync(heldRoot, { recursive: true, force: true });
  const retired = cli("down", "--yes", "--with-agents");
  ok("down --with-agents stops the restarted legacy stack", retired.status === 0, plain(retired.stdout + retired.stderr));
  const retiredRetry = cli("down", "--yes", "--with-agents");
  ok("repeating down --with-agents on the stopped legacy stack is a no-op",
    retiredRetry.status === 0 && /Nothing was stopped/.test(retiredRetry.stdout), plain(retiredRetry.stdout + retiredRetry.stderr));
  // The kept registration does not make the stopped stack look like one to stop.
  const again = cli("down");
  ok("a second down reports the stack not running, names cotal up, and exits 0",
    again.status === 0 && plain(again.stdout).includes(`The stack in ${realpathSync(root)} is not running`) && /cotal up\s+Start it/.test(plain(again.stdout)), again.stdout + again.stderr);

  // 3c) #3892: an open refresh ensures the manager under the decision its first boot followed, so its
  //     exit status follows the manager's health, not whether it carried `--runtime`. A bare refresh
  //     used to skip the ensure and exit 0 over a manager pidfile that the `--runtime` refresh
  //     reported degraded. Its own root, which holds no trust material from an earlier stack.
  const openServer = `nats://127.0.0.1:${await freePort()}`;
  const openRecord = (template: string) => canonicalLocalProcessPath(template, { root: openRoot, space: basename(openRoot) });
  const openManagerPid = () => Number(readFileSync(openRecord(MANAGER_PIDFILE), "utf8").trim());
  const openRefresh = (...extra: string[]) => cliIn(openRoot, "up", "--detach", "--open", "--server", openServer, ...extra);
  ok("the fresh project has no .cotal before startup", !existsSync(join(openRoot, ".cotal")));
  const openBoot = openRefresh();
  if (existsSync(join(openRoot, ".cotal"))) anchors.set(openRoot, recordSmokeSandbox({ root: openRoot, cotalHome: home, xdgConfigHome: configDir }));
  ok("a fresh open up --detach starts the broker and manager", openBoot.status === 0 && /^✓ running in the background: nats-server \(pid \d+\), manager - stop with: `(?:pnpm )?cotal down`$/m.test(plain(openBoot.stdout)), plain(openBoot.stdout + openBoot.stderr));
  // `up` made this folder's `.cotal`, so it trusts the folder to declare MCP servers, spawn.env names
  // and persona launch options.
  const trustedRoots = (): string[] => {
    try { return (JSON.parse(readFileSync(join(configDir, "cotal", "trusted-projects.json"), "utf8")) as { roots: string[] }).roots; }
    catch { return []; }
  };
  ok("up in a new folder trusts the folder whose .cotal it made", trustedRoots().includes(realpathSync(openRoot)), { roots: trustedRoots(), stderr: plain(openBoot.stderr) });
  const openManager = openManagerPid();
  pids.push(Number(readFileSync(join(openRoot, ".cotal", "nats.pid"), "utf8").trim()), openManager);
  for (const extra of [[], ["--runtime", "pty"]]) {
    const healthy = openRefresh(...extra);
    ok(`a healthy open refresh${extra.length ? " with --runtime" : ""} exits 0, keeps the manager pid and says nothing about starting a stopped stack`,
      healthy.status === 0 && openManagerPid() === openManager && alive(openManager) && !/control plane degraded/.test(healthy.stderr) && !/stopped stack/.test(healthy.stdout), plain(healthy.stdout + healthy.stderr));
  }
  process.kill(openManager, "SIGTERM");
  for (let i = 0; i < 24 && alive(openManager); i++) await sleep(500);
  ok("the open manager is retired before the refreshes over its record", !alive(openManager) && !existsSync(openRecord(MANAGER_PIDFILE)), openManager);
  const openBrokerOnly = openRefresh("--no-manager");
  ok("a --no-manager open refresh stays broker-only and exits 0",
    openBrokerOnly.status === 0 && !existsSync(openRecord(MANAGER_PIDFILE)) && !/restored in the background/.test(openBrokerOnly.stdout), plain(openBrokerOnly.stdout + openBrokerOnly.stderr));
  const acpOpen = await acpOnOpenSpace();
  ok("ACP offers no terminal sign-in on an open space", acpOpen.init?.authMethods?.length === 0, acpOpen);
  // With no manager on the reachable space, the new thread starts this machine's manager there and
  // reads its lists only once the broker it dialed lists that manager as running here. No connector
  // is installed, so the thread then fails on that manager's empty list.
  ok("ACP starts this machine's manager on the reachable space's broker and reads that manager's lists", acpOpen.refusal?.code === -32603 &&
    acpOpen.refusal.data?.details === "no application can run a session: the manager offers none", acpOpen);
  const acpManagerStop = cliIn(openRoot, "manager", "stop", "--space", basename(openRoot), "--yes", "--json");
  ok("the manager ACP started stops with manager stop",acpManagerStop.status === 0 && JSON.parse(acpManagerStop.stdout).outcome === "ok",
    plain(acpManagerStop.stdout + acpManagerStop.stderr));
  const override = `nats://127.0.0.1:${await freePort()}`;
  const acpOverride = await acpOnOpenSpace(override);
  ok("ACP dials the explicit broker instead of the recorded one", acpOverride.refusal?.message.includes(`nothing answered at ${override}`) === true &&
    acpOverride.refusal.message.includes(`recorded broker at ${openServer}`), acpOverride);
  if (process.platform === "linux") {
    // Only the Node libc evidence is simulated. The built CLI and broker are real.
    const preload = join(fakeBin, "libc.cjs");
    writeFileSync(preload, `
const getReport = process.report.getReport.bind(process.report);
process.report.getReport = () => {
  const report = getReport();
  report.header.glibcVersionRuntime = process.env.SMOKE_LIBC === 'musl' ? undefined : '2.44.9000';
  report.header.glibcVersionCompiler = process.env.SMOKE_LIBC === 'musl' ? undefined : '2.39';
  return report;
};
`);
    const preparedRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-musl-"));
    const preparedSpace = basename(preparedRoot);
    anchors.set(preparedRoot, recordSmokeSandbox({ root: preparedRoot, cotalHome: home, xdgConfigHome: configDir }));
    try {
      const prepare = cliIn(preparedRoot, "space", "create", preparedSpace, "--root", preparedRoot);
      ok("the isolated musl space is prepared", prepare.status === 0, prepare.stdout + prepare.stderr);
      const controller = spawnSync(process.execPath, ["--require", preload, join(WT, "bin/dist/cotal.js"), "up", "--detach", "--open", "--space", preparedSpace, "--server", `nats://127.0.0.1:${await freePort()}`], {
        cwd: preparedRoot, env: { ...env, SMOKE_LIBC: "musl" }, encoding: "utf8", timeout: 120_000,
      });
      const refusedOutput = plain(controller.stdout + controller.stderr);
      ok("up names glibc without launching a manager child on musl",
        controller.status === 4 && /before a child launch: Cotal's built-in PTY runtime requires glibc/.test(refusedOutput) && !/OPERATION_UNKNOWN/.test(refusedOutput)
        && !existsSync(canonicalLocalProcessPath(MANAGER_PIDFILE, { root: preparedRoot, space: preparedSpace })), refusedOutput);
    } finally {
      cliIn(preparedRoot, "down", "--yes", "--space", preparedSpace);
      rmSync(preparedRoot, { recursive: true, force: true });
    }
    const run = (libc: string) => spawnSync(process.execPath, ["--require", preload, join(WT, "bin/dist/cotal.js"), "supervise", "--space", basename(openRoot), "--server", openServer], {
      cwd: openRoot, env: { ...env, SMOKE_LIBC: libc }, encoding: "utf8", timeout: 15_000,
    });
    const refused = run("musl");
    ok("the built PTY manager refuses musl before starting",
      refused.status === 1 && refused.signal === null && /built-in PTY runtime requires glibc/.test(refused.stderr) && !existsSync(openRecord(MANAGER_PIDFILE)), refused.stderr);
    const supported = spawnProc(process.execPath, ["--require", preload, join(WT, "bin/dist/cotal.js"), "supervise", "--space", basename(openRoot), "--server", openServer], {
      cwd: openRoot, env: { ...env, SMOKE_LIBC: "glibc" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    supported.stdout.on("data", chunk => { output += chunk; });
    supported.stderr.on("data", chunk => { output += chunk; });
    const running = () => supported.exitCode === null && supported.signalCode === null;
    try {
      const deadline = Date.now() + 15_000;
      while (!/manager up/.test(output) && running() && Date.now() < deadline) await sleep(50);
      ok("a multi-component glibc version starts the built PTY manager", /manager up/.test(output) && running(), plain(output));
    } finally {
      await killAndAwaitExit(supported, "SIGTERM");
    }
  }
  writeFileSync(openRecord(MANAGER_PIDFILE), "not-a-pid");
  // `down` refuses that record as well, so the Next names the steps that work in this state: the
  // check only the operator can make, then removing the file and refreshing. Its report uses no
  // internal names.
  const removal = `rm ${shellWord(openRecord(MANAGER_PIDFILE))}`;
  const recordCheck = "The manager pidfile names no process, so cotal cannot check whether a manager still runs for this folder, and one that does not answer on the mesh may still be running. Confirm yourself that none runs before you remove that file.";
  const recoveryNext = launchers.map((launcher) => JSON.stringify([[removal, "Remove it once no manager runs for this folder"], [`${launcher} up`, "Then start the manager"]]));
  for (const extra of [[], ["--runtime", "pty"]]) {
    const degraded = openRefresh(...extra);
    const degradedOut = plain(degraded.stdout + degraded.stderr);
    ok(`an open refresh${extra.length ? " with --runtime" : ""} over a manager pidfile that holds no pid exits 1 with the degraded line, and its Next states the operator's check, then removes that file and refreshes instead of a down that refuses it`,
      degraded.status === 1 && degradedOut.includes(`! control plane degraded: the manager pidfile at ${openRecord(MANAGER_PIDFILE)} holds content that is not a pid ("not-a-pid")`) &&
        nextCheck(degraded.stdout) === recordCheck && recoveryNext.includes(JSON.stringify(nextRows(degraded.stdout).slice(1))) && !/stopped stack/.test(degraded.stdout) && !/cutover preflight|Plane-3|fanout\/reader/.test(degradedOut), degradedOut);
  }
  // On an 80-column terminal the report wraps as every other warning does. Only the words wider than
  // the line stay whole: the pidfile path, and the Next command that removes it.
  let wrapped = "";
  const terminal = cotalPty(["up", "--detach", "--open", "--server", openServer], { cwd: openRoot, env: env as Record<string, string>, cols: 80, rows: 200 });
  terminal.onData((data) => { wrapped += data; });
  const terminalExit = await new Promise<number>((done) => terminal.onExit((e) => done(e.exitCode)));
  const wrappedLines = clean(wrapped).split(/\r?\n/);
  // The degraded report is its `!` line and the indented lines under it; Next runs to the end.
  const reportAt = wrappedLines.findIndex((line) => line.startsWith("! control plane degraded: the manager pidfile at"));
  const reportEnd = wrappedLines.findIndex((line, i) => i > reportAt && !line.startsWith("  "));
  const reportLines = [...wrappedLines.slice(reportAt, reportEnd), ...wrappedLines.slice(wrappedLines.lastIndexOf("Next"))];
  ok("on an 80-column terminal the degraded report and its Next fit every line but the pidfile path and its rm command",
    terminalExit === 1 && reportAt >= 0 && reportEnd - reportAt > 3 &&
      reportLines.every((line) => displayWidth(line) <= 80 || [openRecord(MANAGER_PIDFILE), removal].includes(line.trim())), wrappedLines);
  // The check the Next asks for: no answer on the mesh would show it, but this fixture retired the
  // manager itself and saw it exit.
  ok("the manager this fixture retired is still gone before the file is removed", !alive(openManager), openManager);
  rmSync(openRecord(MANAGER_PIDFILE));
  const openHealed = cliIn(openRoot, "up");
  const openHealedPid = Number(/✓ restored in the background: manager \(pid (\d+)\)/.exec(plain(openHealed.stdout))?.[1]);
  if (openHealedPid) pids.push(openHealedPid);
  ok("the Next's bare cotal up restores the missing manager and exits 0",
    openHealed.status === 0 && alive(openHealedPid) && openManagerPid() === openHealedPid && !/stopped stack/.test(openHealed.stdout), plain(openHealed.stdout + openHealed.stderr));
  const openRootDown = cliIn(openRoot, "down", "--yes");
  for (let i = 0; i < 24 && alive(openHealedPid); i++) await sleep(500);
  ok("down stops the open root's stack", openRootDown.status === 0 && !alive(openHealedPid), plain(openRootDown.stdout + openRootDown.stderr));

  // A folder that arrived with a `.cotal`, as a cloned repository does, is not trusted by `up`, which
  // did not make it.
  {
    const cloned = clonedRoot;
    mkdirSync(join(cloned, ".cotal", "agents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cloned, ".cotal", "config.json"), JSON.stringify({ spawn: { env: ["COTAL_STACK_TRUST_PROBE"] } }));
    const space = basename(cloned);
    const prepared = cliIn(cloned, "space", "create", space, "--root", cloned);
    ok("the cloned root can be prepared without trusting its existing .cotal", prepared.status === 0 && !trustedRoots().includes(realpathSync(cloned)), plain(prepared.stdout + prepared.stderr));
    const args = ["up", "--detach", "--space", space, "--server", `nats://127.0.0.1:${await freePort()}`, "--json"];
    const clonedUp = cliIn(cloned, ...args);
    const before = readStackJournal(cloned)?.journal.members;
    const broker = before?.find((row) => row.role === "broker")?.process?.pid ?? 0;
    if (broker) pids.push(broker);
    const result = clonedUp.stdout ? JSON.parse(clonedUp.stdout) : undefined;
    ok("up in an untrusted clone keeps the broker, refuses the manager, and gives the trust command as the next step",
      result?.error?.code === "OPERATION_PARTIAL" && result.error.remedy?.includes(`\`cotal trust ${realpathSync(cloned)}\``)
      && broker > 0 && alive(broker) && !trustedRoots().includes(realpathSync(cloned))
      && before?.find((row) => row.role === "manager")?.state === "refused",
      { status: clonedUp.status, out: plain(clonedUp.stdout + clonedUp.stderr).slice(-1000) });
    const trusted = cliIn(cloned, "trust", cloned);
    const retried = cliIn(cloned, ...args);
    const manager = readStackJournal(cloned)?.journal.members.find((row) => row.role === "manager")?.process?.pid ?? 0;
    if (manager) pids.push(manager);
    ok("trusting the clone lets the same up invocation start its manager",
      trusted.status === 0 && retried.status === 0 && manager > 0 && alive(manager), plain(retried.stdout + retried.stderr).slice(-1000));
    cliIn(cloned, "down", "--yes");
  }

  const homeRecord = openRecord("stack-home.json");
  const intactHome = readFileSync(homeRecord);
  const restoreHome = "restore the intact stack-home record before retrying";
  // Earlier starts leave registrations and a current selection. Reproduce the unregistered path.
  const reportHome = mkdtempSync(join(home, "stack-home-report-"));
  const readOpenStack = (...args: string[]) => cliInEnv(openRoot, { COTAL_HOME: reportHome }, ...args);
  try {
    writeFileSync(homeRecord, '{"home":\n');
    for (const args of [["status"], ["status", "--components"], ["ps", "--plain"]]) {
      const r = readOpenStack(...args);
      const text = plain(r.stdout + r.stderr);
      ok(`${args.join(" ")} names the malformed stack-home record and its recovery`,
        r.status !== 0 && text.includes(homeRecord) && text.includes("malformed") && text.includes(restoreHome) && !text.includes("OPERATION_UNKNOWN"), text);
      if (args[0] === "status") ok("status still reports the machine", text.includes("This machine"), text);
    }
    const r = readOpenStack("status", "--json");
    const report = JSON.parse(r.stdout);
    ok("JSON status retains machine data but does not resolve the damaged stack", r.status === 4 &&
      report.completeness === "partial" && report.result?.machine && report.result.selected?.resolved === false &&
      report.result.selected.code === "SCHEMA_INVALID" && report.result.hints.includes(restoreHome) &&
      report.warnings.some((w: { code: string; target?: { path?: string } }) => w.code === "SCHEMA_INVALID" && w.target?.path === homeRecord), report);
    ok("inspection leaves the malformed record untouched", readFileSync(homeRecord, "utf8") === '{"home":\n');
  } finally {
    writeFileSync(homeRecord, intactHome);
  }
  const openRestored = readOpenStack("status");
  ok("after restoration status names the last-run broker again", openRestored.status === 0 && openRestored.stdout.includes(openServer), openRestored.stdout + openRestored.stderr);

  // Open mode in the SAME root retains static-auth files from the prior boot. Reporting follows the
  // effective live mode, not stale on-disk auth material: broker + manager, never delivery/auth-service.
  // The mode also decides what starts: no delivery daemon, so the next down has none to stop.
  ok("static auth material remains before the open-mode reporting check", existsSync(join(root, ".cotal", "auth")));
  const open = cli("up", "--detach", "--open", "--server", SERVER);
  ok("open up --detach exits 0", open.status === 0, open.stdout + open.stderr);
  const openStack = [pidOf("nats.pid"), pidOf(recordName(MANAGER_PIDFILE))];
  pids.push(...openStack);
  ok("an open up over static accounts starts no delivery daemon",
    !existsSync(record(DELIVERY_PIDFILE)) && (process.platform !== "linux" || deliveryDaemons(SPACE).length === 0),
    { pidfile: existsSync(record(DELIVERY_PIDFILE)), daemons: process.platform === "linux" ? deliveryDaemons(SPACE) : "not read" });
  ok(
    "open up reports the exact running component set",
    /^✓ running in the background: nats-server \(pid \d+\), manager - stop with: `(?:pnpm )?cotal down`$/m.test(plain(open.stdout)),
    open.stdout,
  );
  ok("open summary omits auth-only components", !/running in the background:.*(?:delivery daemon|user-auth service)/.test(open.stdout), open.stdout);
  ok("a folder that now names its space gets no default-space note", !/names no space/.test(open.stdout), open.stdout);
  const openDown = cli("down", "--yes");
  ok("open down exits 0", openDown.status === 0, openDown.stdout + openDown.stderr);
  for (let i = 0; i < 24 && openStack.some(alive); i++) await sleep(500);
  ok("open down stops the broker and manager, names no delivery daemon, and leaves nothing running",
    !openStack.some(alive) && !(await portOpen()) && !/stopped delivery daemon/.test(plain(openDown.stdout)) && (process.platform !== "linux" || deliveryDaemons(SPACE).length === 0),
    { openStack, alive: openStack.filter(alive), out: plain(openDown.stdout) });

  // 3e) Static and open boots alternate in this root. An open boot used to run its manager on the
  //     static stack's accounts, so it minted credentials into the open account's registry. The next
  //     open boot could then re-register only by verify-evicting them through a delivery daemon that
  //     an open mesh does not run: it exited 1 after about a minute and its manager was gone.
  for (let round = 1; round <= 2; round++) {
    for (const mode of ["static", "open"] as const) {
      const cell = `round ${round}, ${mode}`;
      const boot = cli("up", "--detach", ...(mode === "open" ? ["--open"] : []), "--server", SERVER);
      ok(`${cell}: up --detach exits 0`, boot.status === 0, plain(boot.stdout + boot.stderr));
      const deliveryPid = existsSync(record(DELIVERY_PIDFILE)) ? pidOf(recordName(DELIVERY_PIDFILE)) : undefined;
      const stack = [pidOf("nats.pid"), pidOf(recordName(MANAGER_PIDFILE)), ...(deliveryPid === undefined ? [] : [deliveryPid])];
      pids.push(...stack);
      const answers = (r: { status: number | null; stdout: string }) => r.status === 0 && /^\s*No managed agents\.$/m.test(r.stdout);
      let ps = cli("ps");
      for (let i = 0; i < 14 && !answers(ps); i++) {
        await sleep(2000);
        ps = cli("ps");
      }
      ok(`${cell}: the manager answers ps`, answers(ps), plain(ps.stdout + ps.stderr));
      const delivery = process.platform === "linux" ? deliveryDaemons(SPACE) : undefined;
      ok(`${cell}: the boot runs ${mode === "static" ? "one delivery daemon" : "no delivery daemon"}`,
        mode === "static"
          ? deliveryPid !== undefined && (delivery === undefined || (delivery.length === 1 && delivery[0] === deliveryPid))
          : deliveryPid === undefined && (delivery === undefined || delivery.length === 0),
        { deliveryPid, daemons: delivery ?? "not read" });
      const stop = cli("down", "--yes");
      ok(`${cell}: down exits 0`, stop.status === 0, plain(stop.stdout + stop.stderr));
      for (let i = 0; i < 24 && stack.some(alive); i++) await sleep(500);
      const left = process.platform === "linux" ? [...deliveryDaemons(SPACE), ...daemonsOf("__daemon-manager", SPACE)] : [];
      ok(`${cell}: down leaves no broker, manager or delivery daemon of the space running`,
        !stack.some(alive) && !(await portOpen()) && left.length === 0, { stack, alive: stack.filter(alive), left });
    }
  }

  // 4) #1417 broker-only boot: `up --detach --no-manager` starts broker + delivery daemon (auth
  //    mode) and NO manager — no manager pidfile, no manager process, no stale slot to leave —
  //    while the broker and the delivery daemon answer; `down` then stops what actually ran.
  const brokerOnly = cli("up", "--detach", "--no-manager", "--server", SERVER);
  const brokerOnlyOut = plain(brokerOnly.stdout);
  ok("broker-only up --detach exits 0", brokerOnly.status === 0, brokerOnly.stdout + brokerOnly.stderr);
  ok(
    "broker-only up reports the exact running component set (no manager)",
    /^✓ running in the background: nats-server \(pid \d+\), delivery daemon - stop with: `(?:pnpm )?cotal down`$/m.test(brokerOnlyOut),
    brokerOnly.stdout,
  );
  ok("broker-only boot writes no manager pidfile", !existsSync(record(MANAGER_PIDFILE)), record(MANAGER_PIDFILE));
  ok("broker-only boot writes no delivery-aware marker", !existsSync(record(MANAGER_DELIVERY_AWARE_MARKER)), record(MANAGER_DELIVERY_AWARE_MARKER));
  const boDeliveryPid = pidOf(recordName(DELIVERY_PIDFILE));
  pids.push(boDeliveryPid);
  ok("the delivery daemon is up and alive under the flag", Number.isFinite(boDeliveryPid) && alive(boDeliveryPid), boDeliveryPid);
  ok("the broker still answers under the flag", await portOpen());
  const boStatus = plain(cli("status", "--plain").stdout);
  ok("broker-only status keeps Manager as not started even in a root where an earlier manager ran",
    /Manager\s+not started/.test(boStatus) && !/which exited/.test(boStatus), boStatus);
  // An empty manager registry is a refusal before any manager is asked. It used to fail
  // OPERATION_FAILED, exit 5, as if ps itself had failed. A registration is not proof of a process,
  // so it says no more than the registry showed and names nothing to remove.
  const emptyPs = cli("ps", "--json");
  const emptyError = (() => { try { return (JSON.parse(emptyPs.stdout) as { error?: { code?: string; message?: string; remedy?: string; cause?: { detail?: string } } }).error; } catch { return undefined; } })();
  ok("ps on the broker-only stack refuses TARGET_UNAVAILABLE, exit 2, saying no manager is registered and not that none runs",
    emptyPs.status === 2 && emptyError?.code === "TARGET_UNAVAILABLE" &&
      emptyError.message?.startsWith("no manager is registered for this space, so no roster request was sent.") === true &&
      emptyError.message.includes("this does not show that no manager process runs") &&
      emptyError.cause?.detail === 'failed-precondition: service "manager" has no live registered instances' &&
      emptyError.remedy === `start the stack's manager with bare \`cotal up\` in ${realpathSync(root)}; a stack started with --no-manager has none`,
    emptyPs.stdout + emptyPs.stderr);
  // Bare `cotal up` starts the manager only in the stack's own root. From another folder it would act
  // on that folder's stack, so the step names the root, and a machine that only registered the
  // space is not told to run `cotal up` at all.
  const remedyOf = (r: ReturnType<typeof cli>) => { try { return (JSON.parse(r.stdout) as { error?: { code?: string; remedy?: string } }).error; } catch { return undefined; } };
  const elsewherePs = cliIn(autoRoot, "ps", "--space", SPACE, "--json");
  ok("ps --space from another folder names the stack's root in its step",
    elsewherePs.status === 2 && remedyOf(elsewherePs)?.code === "TARGET_UNAVAILABLE" &&
      remedyOf(elsewherePs)?.remedy === `start the stack's manager with bare \`cotal up\` in ${realpathSync(root)}; a stack started with --no-manager has none`,
    elsewherePs.stdout + elsewherePs.stderr);
  const clientHome = mkdtempSync(join(tmpdir(), "cotal-upstack-client-"));
  const clientEnv = { COTAL_HOME: clientHome, XDG_CONFIG_HOME: join(clientHome, "xdg") };
  const registered = cliInEnv(clientHome, clientEnv, "space", "add", SPACE, "--server", SERVER, "--root", root);
  ok("another Cotal home registers the space with space add", registered.status === 0, registered.stdout + registered.stderr);
  const clientPs = cliInEnv(clientHome, clientEnv, "ps", "--space", SPACE, "--json");
  ok("ps where the space is only registered keeps TARGET_UNAVAILABLE, exit 2, and names no local cotal up",
    clientPs.status === 2 && remedyOf(clientPs)?.code === "TARGET_UNAVAILABLE" &&
      remedyOf(clientPs)?.remedy === "start this space's manager where its stack runs; a stack started with --no-manager has none",
    clientPs.stdout + clientPs.stderr);
  const localRuns = cliIn(autoRoot, "run", "list", "--space", SPACE, "--json");
  ok("the workflow list from another project names the broker-only stack's folder",
    localRuns.status === 2 && remedyOf(localRuns)?.code === "TARGET_UNAVAILABLE" && remedyOf(localRuns)?.remedy?.includes(`bare \`cotal up\` in ${realpathSync(root)};`) === true, localRuns.stdout);
  const clientRuns = cliInEnv(clientHome, clientEnv, "run", "list", "--space", SPACE, "--json");
  ok("the workflow list on a manually registered space points to the host, not a local start",
    clientRuns.status === 2 && remedyOf(clientRuns)?.code === "TARGET_UNAVAILABLE" && remedyOf(clientRuns)?.remedy === "start this space's manager where its stack runs; a stack started with --no-manager has none", clientRuns.stdout);
  rmSync(clientHome, { recursive: true, force: true });
  // --preserve-state takes its inventory from a manager. With none serving the space it refuses
  // before any stop, where it used to stop the delivery daemon and then wait on a manager that never ran.
  // The 30 s watchdog guards against hangs; the refusal checks distinguish the old 10 s describe wait.
  const refusalWatchdogMs = 30_000;
  const preserveStarted = Date.now();
  const noManagerPreserve = cliWithTimeout(root, refusalWatchdogMs, "down", "--preserve-state");
  const noManagerPreserveOut = plain(noManagerPreserve.stdout + noManagerPreserve.stderr);
  ok("a broker-only down --preserve-state refuses TARGET_UNAVAILABLE, exit 2, naming cotal up first",
    noManagerPreserve.status === 2 && /no manager serves this space/.test(noManagerPreserveOut) && /Code:\s+TARGET_UNAVAILABLE/.test(noManagerPreserveOut)
      && /start this stack's manager with `cotal up`, then run `cotal down --preserve-state` again/.test(noManagerPreserveOut),
    { status: noManagerPreserve.status, ms: Date.now() - preserveStarted, out: noManagerPreserveOut });
  const maintenanceFiles = ["journal.json", "resume.json", "prepare-intent.json", "commit-intent.json"].filter((name) => existsSync(join(root, ".cotal", "maintenance", "v1", name)));
  ok("that refusal stopped nothing: delivery and the broker still run, and no maintenance journal or intent was written",
    alive(boDeliveryPid) && await portOpen() && maintenanceFiles.length === 0, { boDeliveryPid, maintenanceFiles });
  const spawnStarted = Date.now();
  const noManagerSpawn = cliWithTimeout(root, refusalWatchdogMs, "spawn", "-d");
  const noManagerSpawnOut = plain(noManagerSpawn.stdout + noManagerSpawn.stderr);
  const noManagerSpawnText = noManagerSpawnOut.replace(/\s+/g, " ");
  ok("a broker-only spawn -d refuses TARGET_UNAVAILABLE, exit 2, before submitting the launch and names bare cotal up",
    noManagerSpawn.status === 2 && noManagerSpawnText.includes("no live manager is registered for this space to launch an agent. A manager may still be starting or unable to register") &&
      noManagerSpawnText.includes("Code: TARGET_UNAVAILABLE") &&
      noManagerSpawnText.includes('Native detail: failed-precondition: service "manager" has no live registered instances') &&
      noManagerSpawnText.includes("start the stack's manager with bare `cotal up`"),
    { status: noManagerSpawn.status, ms: Date.now() - spawnStarted, out: noManagerSpawnOut });
  const brokerOnlyDown = cli("down", "--yes");
  ok("broker-only down exits 0", brokerOnlyDown.status === 0, brokerOnlyDown.stdout + brokerOnlyDown.stderr);
  let boDead = false;
  for (let i = 0; i < 24 && !boDead; i++) {
    await sleep(500);
    boDead = !alive(boDeliveryPid) && !(await portOpen());
  }
  ok("broker-only down stops broker + delivery daemon", boDead, { boDeliveryPid });
  ok("broker-only down leaves no manager pidfile behind", !existsSync(record(MANAGER_PIDFILE)));

  // 3b) A signal to the retained launcher's bare `down --yes` ends the stop where it is and names the
  //     members it stopped and those still running. One that lands after a member was signalled waits
  //     for that member's exit, so its stop line comes first and `status` reads no stale pidfile; a
  //     second one ends the stop at once. Each member's window is held open on any host by freezing
  //     the member (SIGSTOP) as its stop reservation appears, before it can exit.
  type Member = "manager" | "delivery" | "nats";
  const MEMBERS: Member[] = ["manager", "delivery", "nats"];
  const LABEL: Record<Member, string> = { manager: "manager", delivery: "delivery daemon", nats: "nats-server" };
  const ROW: Record<Member, string> = { manager: "Manager", delivery: "Delivery", nats: "Broker" };
  const until = async (cond: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(2);
    return cond();
  };
  const interruptedDown = async (window: "heading" | Member, signals: 1 | 2 = 1) => {
    const name = `${window === "heading" ? "after the heading" : `in the ${LABEL[window]}'s stop`}${signals === 2 ? ", twice" : ""}`;
    const irRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-intr-"));
    anchors.set(irRoot, recordSmokeSandbox({ root: irRoot, cotalHome: home, xdgConfigHome: configDir }));
    const irSpace = basename(irRoot);
    const file: Record<Member, string> = {
      manager: canonicalLocalProcessPath(MANAGER_PIDFILE, { root: irRoot, space: irSpace }),
      delivery: canonicalLocalProcessPath(DELIVERY_PIDFILE, { root: irRoot, space: irSpace }),
      nats: join(irRoot, ".cotal", "nats.pid"),
    };
    let frozen: number | undefined;
    try {
      const irUp = cliIn(irRoot, "up", "--detach", "--server", `nats://127.0.0.1:${await freePort()}`);
      ok(`${name}: up --detach starts the retained launcher`, irUp.status === 0, irUp.stdout + irUp.stderr);
      const pid = Object.fromEntries(MEMBERS.map((m) => [m, Number(readFileSync(file[m], "utf8").trim())])) as Record<Member, number>;
      pids.push(...Object.values(pid));
      const options = { cwd: irRoot, env };
      assertSmokeSandboxDown(anchors.get(irRoot), ["down", "--yes"], options);
      // Node with the tsx loader, not the tsx CLI: that parent relays each signal and SIGKILLs a
      // child that does not acknowledge it within 30 ms, so each signal here reaches the down once.
      const downProc = spawnProc(process.execPath, ["--import", import.meta.resolve("tsx"), CLI, "down", "--yes"], { ...options, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      downProc.stdout?.on("data", (b: Buffer) => void (out += b.toString()));
      downProc.stderr?.on("data", (b: Buffer) => void (err += b.toString()));
      const exited = new Promise<number | null>((res) => downProc.once("exit", (code) => res(code)));
      if (window === "heading") {
        ok(`${name}: down prints its heading`, await until(() => plain(out).includes(`Mesh: ${irSpace}`), 60_000), out + err);
        downProc.kill("SIGINT");
      } else {
        ok(`${name}: down reserves the ${LABEL[window]}'s stop`, await until(() => existsSync(`${file[window]}.stopping`), 60_000), out + err);
        process.kill(pid[window], "SIGSTOP");
        frozen = pid[window];
        downProc.kill("SIGINT");
        await sleep(1500);
        ok(`${name}: the signal waits for the signalled ${LABEL[window]} to exit`, downProc.exitCode === null && !new RegExp(`stopped ${LABEL[window]} \\(pid`).test(plain(out)), out + err);
        if (signals === 2) downProc.kill("SIGINT");
        else { process.kill(frozen, "SIGCONT"); frozen = undefined; }
      }
      const code = await Promise.race([exited, sleep(30_000).then(() => "timeout" as const)]);
      ok(`${name}: down exits 130`, code === 130, { code, out, err });
      if (frozen !== undefined) {
        ok(`${name}: the second signal ended the stop with the ${LABEL[window as Member]} still running`, alive(frozen), frozen);
        process.kill(frozen, "SIGCONT");
        frozen = undefined;
      }
      // The stop lines are the members this down stopped, and the notice names them and the rest.
      const stopped = MEMBERS.filter((m) => new RegExp(`✓ stopped ${LABEL[m]} \\(pid ${pid[m]}\\)`).test(plain(out)));
      const expected = window === "heading" || signals === 2 ? [] : MEMBERS.slice(0, MEMBERS.indexOf(window) + 1);
      ok(`${name}: it prints the stop line of each member it stopped, and only those`, stopped.join() === expected.join(), out);
      ok(`${name}: each member it stopped is gone with its pidfile`, stopped.every((m) => !alive(pid[m]) && !existsSync(file[m])), stopped);
      const running = MEMBERS.filter((m) => !stopped.includes(m));
      const done = stopped.length ? `${stopped.map((m) => LABEL[m]).join(", ")} ${stopped.length === 1 ? "was" : "were"} stopped` : "no member was stopped";
      const left = running.length ? `${running.map((m) => LABEL[m]).join(", ")} ${running.length === 1 ? "is" : "are"} still running` : "no member is running";
      const next = signals === 2 ? `The stop of ${LABEL[window as Member]} is not confirmed. Run \`cotal down --yes\` to finish the stop.` : running.length ? "Run `cotal down --yes` to finish the stop." : "Run `cotal up` to start it again.";
      const notice = `Interrupted while stopping the stack in ${realpathSync(irRoot)}; ${done}, and ${left}. ${next}`;
      ok(`${name}: the notice names the members it stopped, the ones still running and the next step`, plain(err).includes(notice), { notice, err });
      if (signals === 1) ok(`${name}: the members it did not stop are still running`, running.every((m) => alive(pid[m])), running);
      else await until(() => !alive(pid[window as Member]), 15_000);
      // A folder's stopped space is not selected on its own, so status names it.
      const st = plain(cliIn(irRoot, "status", "--space", irSpace).stdout);
      ok(`${name}: status reads no stale pidfile or exited broker, and marks the stopped members`,
        stopped.every((m) => new RegExp(`${ROW[m]}\\s+○ ${m === "manager" && running.includes("nats") ? "stopped" : "not started"}`).test(st)) && !/stale pidfile|broker.*which exited/.test(st), st);
      const finish = cliIn(irRoot, "down", "--yes");
      ok(`${name}: cotal down --yes finishes the stop`, finish.status === 0 && await until(() => MEMBERS.every((m) => !alive(pid[m])), 20_000), finish.stdout + finish.stderr);
    } finally {
      if (frozen !== undefined) { try { process.kill(frozen, "SIGCONT"); } catch { /* gone */ } }
      cliIn(irRoot, "down", "--yes");
      rmSync(irRoot, { recursive: true, force: true });
    }
  };
  await interruptedDown("heading");
  await interruptedDown("manager");
  await interruptedDown("delivery");
  await interruptedDown("nats");
  await interruptedDown("manager", 2);

  // 4) #1307: Ctrl-C on a FOREGROUND up stops the stack and reports the managed seat, exactly like
  //    bare down. The default pty runtime keeps the seat's PTY inside the manager process, so the
  //    seat stops with the manager and is reported as stopped, never as spared (#2440). The seat is
  //    a shim `claude` first on PATH (the manager resolves requires:["claude"] at boot): a real
  //    core-dist endpoint that joins presence under the manager-minted creds, so the detached spawn
  //    resolves readiness and ps lists it. Its env names ride the documented spawn.env allow-list
  //    (the seat env is otherwise stripped to the fixed OS boundary).
  const fgPort = await freePort();
  const fgServer = `nats://127.0.0.1:${fgPort}`;
  const fgBin = mkdtempSync(join(tmpdir(), "cotal-upstack-fgbin-"));
  const fgOut = mkdtempSync(join(tmpdir(), "cotal-upstack-fgout-"));
  const fgRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-fgroot-"));
  anchors.set(fgRoot, recordSmokeSandbox({ root: fgRoot, cotalHome: home, xdgConfigHome: configDir }));
  const fgSeatPidFile = join(fgOut, "seat.pid");
  const modelsProbe = process.env.COTAL_SMOKE_MODELS_PROBE;
  if (modelsProbe !== undefined && modelsProbe !== "claude" && modelsProbe !== "jcode") throw new Error("COTAL_SMOKE_MODELS_PROBE must be claude or jcode");
  const probePids = join(fgOut, "model-probe-pids");
  const stallModelProbe = `
    require('node:fs').appendFileSync(${JSON.stringify(probePids)}, String(process.pid) + '\\n');
    const parent = process.ppid;
    const checkParent = () => { if (process.ppid !== parent) process.exit(0); };
    process.stdin.resume();
    process.stdin.once('end', checkParent);
    setInterval(checkParent, 100);
    setTimeout(() => process.exit(0), 60_000);
  `;
  const coreDist = resolve(WT, "packages", "core", "dist", "index.js");
  const shimBody = join(fgOut, "claude-shim-body.js");
  // A REAL mesh endpoint as the seat: presence join is what makes the detached spawn's readiness
  // resolve (a bare keepalive rides the 30s backstop into an uncertain non-success). It first prints
  // the claude connector's startup confirmation prompt, as Claude does: the pty runtime stops a seat
  // whose prompt has not appeared 15s after launch, which on a slow host lands before `ps` (#2462).
  writeFileSync(shimBody, [
    "process.stdout.write('WARNING: Loading development channels\\n');",
    "const fs=require('node:fs');const {pathToFileURL}=require('node:url');",
    "const p=process.env.COTAL_LAUNCH_MATERIAL;",
    "let m={};try{m=JSON.parse(fs.readFileSync(p,'utf8'))}catch{}",
    "fs.writeFileSync(process.env.PIDFILE,String(process.pid));",
    "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint,serverExchange})=>{",
    "let channel=true;const control={path:process.env.COTAL_CONTROL_SOCKET,token:m.controlKey,version:m.controlVersion};",
    "const controlServer=require('node:net').createServer(socket=>serverExchange(socket,control,({request,seal})=>{",
    "const frame=JSON.parse(request);const reply=frame.op==='wake-channel'&&typeof frame.active==='boolean'",
    "?{ok:true,active:(channel=frame.active)}:frame.op==='wake-status'",
    "?{ok:true,connectorVersion:'fixture',channelActive:channel,commandReaderAttached:false,commandReaderAwaiting:false}:{ok:false};",
    "socket.end(seal(JSON.stringify(reply)).line);}));",
    "await new Promise((resolve,reject)=>{controlServer.once('error',reject);controlServer.listen(control.path,resolve);});",
    "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:m.servers,",
    "creds:m.creds?fs.readFileSync(m.creds,'utf8'):undefined,",
    "lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,",
    "registerPresence:true,watchPresence:false,",
    "card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent'}});",
    "ep.on('error',()=>{});await ep.start();",
    "process.stdin.on('data',data=>{fs.appendFileSync(process.env.PIDFILE+'.input',data);",
    "void ep.setStatus('working').then(()=>setTimeout(()=>void ep.setStatus('idle'),500));});",
    "setInterval(()=>{},1000);});",
  ].join(""));
  writeFileSync(join(fgBin, "claude"), modelsProbe === undefined ? "#!/usr/bin/env node\nrequire(process.env.SHIM_BODY);\n" : `#!${process.execPath}
if (process.argv.includes('--no-session-persistence')) {
  if (${JSON.stringify(modelsProbe)} === 'claude') {
    process.stdin.once('end', () => process.exit(0));
    ${stallModelProbe}
  }
  else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:request.request_id,response:{models:[],applied:{model:'fixture',ultracode:false,ultracodeAvailable:false}}}}) + '\\n');
  });
} else require(process.env.SHIM_BODY);
`);
  chmodSync(join(fgBin, "claude"), 0o755);
  if (modelsProbe !== undefined) {
    const probes = {
      codex: `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        if (request.id) console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,result:request.method === 'model/list' ? {data:[{id:'fixture'}]} : {}}));
      });`,
      opencode: `console.log(process.argv.includes('--version') ? '1.2.3' : 'fixture/model');`,
      uv: `console.log(JSON.stringify({provider:'fixture',models:['fixture'],efforts:['low']}));`,
      pi: `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        console.log(JSON.stringify({type:'response',id:request.id,success:true,data:request.type === 'get_available_models' ? {models:[{provider:'fixture',id:'model'}]} : {levels:['low']}}));
      });`,
      // Jcode closes stdin on purpose before any answer. Parent exit, not that EOF, ends the stall.
      jcode: modelsProbe === "jcode" ? `if (process.argv[2] === 'model') { ${stallModelProbe} } else console.log('0.1.0');` :
        `console.log(JSON.stringify({provider:'fixture',models:['fixture'],routes:[{model:'fixture',provider:'fixture',available:true}]}));`,
    };
    for (const [file, body] of Object.entries(probes)) writeFileSync(join(fgBin, file), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    symlinkSync(process.execPath, join(fgBin, "node"));
    for (const name of ["npm", "nats-server"]) {
      const binary = resolveOnPath(name);
      if (binary) symlinkSync(binary, join(fgBin, name));
    }
    for (const dir of ["/usr/bin", "/bin"]) {
      if (!existsSync(dir)) continue;
      for (const file of ["git", "npm", "nats-server", "env", "sh", "bash", "ps", "uname", "stty", "sleep", "cat", "curl"]) {
        const link = join(fgBin, file);
        const target = join(dir, file);
        if (!existsSync(link) && existsSync(target)) symlinkSync(target, link);
      }
    }
  }
  mkdirSync(join(fgRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(fgRoot, ".cotal", "agents", "seat.md"), "---\nname: seat\nrole: worker\nsubscribe: []\nallowPublish: []\n---\nA supervised seat that exists to be spared.\n");
  writeFileSync(join(fgRoot, ".cotal", "config.json"), JSON.stringify({ spawn: { env: ["CORE_DIST", "PIDFILE", "SHIM_BODY"] } }));
  // A project config that names spawn.env applies only in a folder the operator trusts.
  const fgTrust = cliIn(fgRoot, "trust", fgRoot);
  ok("the foreground project folder is trusted", fgTrust.status === 0, plain(fgTrust.stderr));
  // Seeding installs the connector, not Claude's user configuration. Declare its wake-channel
  // server in this project so the shim launch does not depend on the host's Claude setup.
  writeFileSync(join(fgRoot, ".mcp.json"), JSON.stringify({
    mcpServers: { cotal: { command: process.execPath, args: [resolve(WT, "extensions", "connector-claude-code", "dist", "seat.cjs")] } },
  }));
  const fgEnv = {
    ...env, PATH: modelsProbe === undefined ? `${fgBin}:${process.env.PATH ?? ""}` : fgBin,
    CORE_DIST: coreDist, PIDFILE: fgSeatPidFile, SHIM_BODY: shimBody,
  };
  let fgUp: ChildProcess | undefined;
  let fgSeatPid: number | undefined;
  let fgManagerPid: number | undefined;
  try {
    // The manager's spawn rail needs a connector inventory: seed the built-ins into this sandbox
    // config (the documented checkout opt-in), or boot reports "no connector available" and the
    // detached spawn finds no responder on the class rail. The seed installs through npm, so a host
    // without npm on PATH fails here, by name, rather than at the spawn.
    const fgSeed = cliInEnv(fgRoot, { ...fgEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" }, "ext", "seed", "--repair");
    ok("the checkout connector seed succeeds", fgSeed.status === 0, plain(fgSeed.stderr));
    fgUp = spawnProc(TSX, [CLI, "up", "--foreground", "--server", fgServer], { cwd: fgRoot, env: fgEnv, stdio: ["ignore", "pipe", "pipe"] });
    let fgOutText = "";
    fgUp.stdout?.on("data", (b: Buffer) => void (fgOutText += b.toString()));
    fgUp.stderr?.on("data", (b: Buffer) => void (fgOutText += b.toString()));
    const fgRecord = (template: string) => canonicalLocalProcessPath(template, { root: fgRoot, space: basename(fgRoot) });
    let managerUpSeen = false;
    for (let i = 0; i < 60 && !managerUpSeen; i++) {
      await sleep(1000);
      try { managerUpSeen = /✓ manager up/.test(readFileSync(fgRecord(MANAGER_LOGFILE), "utf8")); } catch { /* not yet */ }
    }
    ok("foreground up reached manager up (manager log)", managerUpSeen);
    fgManagerPid = Number(readFileSync(fgRecord(MANAGER_PIDFILE), "utf8").trim());
    ok("foreground manager is a live process", Number.isFinite(fgManagerPid) && alive(fgManagerPid), fgManagerPid);
    const spawnSeat = cliInEnv(fgRoot, fgEnv, "spawn", "seat", "--detach", "--no-events", "--name", "bard");
    ok("detached spawn of the shim seat succeeds", spawnSeat.status === 0 && plain(spawnSeat.stdout).includes("Agent joined") && /^\s*Agent:\s+bard$/m.test(plain(spawnSeat.stdout)), spawnSeat.stdout + spawnSeat.stderr);
    for (let i = 0; i < 50 && fgSeatPid === undefined; i++) {
      try { fgSeatPid = Number(readFileSync(fgSeatPidFile, "utf8").trim()) || undefined; } catch { /* not yet */ }
      if (fgSeatPid === undefined) await sleep(200);
    }
    ok("the seat is a live OS process", fgSeatPid !== undefined && alive(fgSeatPid), fgSeatPid);
    const fgPs = cliInEnv(fgRoot, fgEnv, "ps");
    ok("cotal ps lists the managed seat", /bard/.test(plain(fgPs.stdout)), fgPs.stdout + fgPs.stderr);
    let catalogEvidence: { status: number | null; elapsedMs: number; stdout: string; stderr: string } | undefined;
    if (modelsProbe !== undefined) {
      const catalogStarted = performance.now();
      const catalog = cliInEnv(fgRoot, fgEnv, "models", "--json");
      catalogEvidence = { elapsedMs: Math.round(performance.now() - catalogStarted), status: catalog.status, stdout: catalog.stdout, stderr: catalog.stderr };
    }
    const prose = "/despawn is an example, please explain the syntax";
    const proseReply = await withAcp(fgRoot, async (rpc) => {
      await rpc("initialize", { protocolVersion: 1 });
      const loadStarted = performance.now();
      const load = await rpc("session/load", { sessionId: "bard", cwd: fgRoot, mcpServers: [] });
      if (catalogEvidence) {
        const evidence = { slow: modelsProbe, catalog: catalogEvidence, loadMs: Math.round(performance.now() - loadStarted), loadError: load.error };
        console.log("Model catalog and ACP load evidence", JSON.stringify(evidence));
        if (modelsProbe === "jcode") {
          const result = JSON.parse(catalogEvidence.stdout);
          const rows = result.result?.items as { agent: string; error?: string; models?: unknown[] }[] | undefined;
          ok("a slow connector leaves a partial catalog with successful peers", catalogEvidence.status === 4 && result.completeness === "partial" &&
            !!rows?.some(row => row.agent === "jcode" && row.error) &&
            ["opencode", "codex", "hermes", "pi"].every(name => rows?.some(row => row.agent === name && !row.error && row.models?.length)), evidence);
        }
      }
      ok("ACP loads the running seat", load.result !== undefined, load);
      return rpc("session/prompt", { sessionId: "bard", prompt: [{ type: "text", text: prose }] });
    });
    const inputFile = `${fgSeatPidFile}.input`;
    ok("ACP forwards prose beginning with /despawn without stopping the seat", proseReply.result?.stopReason === "end_turn" &&
      alive(fgSeatPid!) && existsSync(inputFile) && readFileSync(inputFile, "utf8").includes(prose), proseReply);

    // Ctrl-C. Bounded wait: the handler must finish its awaited teardown and end the process.
    fgUp.kill("SIGINT");
    const fgExited = await new Promise<boolean>((res) => {
      const timer = setTimeout(() => res(false), 45_000);
      fgUp?.once("exit", () => { clearTimeout(timer); res(true); });
    });
    ok("foreground up exits within a bounded time after SIGINT", fgExited);
    for (let i = 0; i < 20 && alive(fgManagerPid); i++) await sleep(500);
    ok("the manager is gone after Ctrl-C", !alive(fgManagerPid), fgManagerPid);
    ok("the broker is gone after Ctrl-C", !(await portOpenAt(fgPort)));
    ok("the in-process seat stops with the manager on Ctrl-C", fgSeatPid !== undefined && !alive(fgSeatPid), fgSeatPid);
    ok("the report names the seat as stopped with the manager and claims no spared agent",
      /stopped 1 managed agent that ran inside the manager process:/.test(plain(fgOutText)) &&
      /bard/.test(plain(fgOutText)) &&
      !/left \d+ managed agents? running/.test(plain(fgOutText)),
      fgOutText);
  } finally {
    if (fgUp && alive(fgUp.pid ?? 0)) { try { fgUp.kill("SIGKILL"); } catch { /* gone */ } }
    if (fgSeatPid !== undefined && alive(fgSeatPid)) { try { process.kill(fgSeatPid, "SIGKILL"); } catch { /* gone */ } }
    cliIn(fgRoot, "down", "--with-agents", "--yes");
    const probes = existsSync(probePids) ? readFileSync(probePids, "utf8").trim().split("\n").map(Number) : [];
    const probesGone = probes.length > 0 && await until(() => probes.every(pid => !alive(pid)), 5_000);
    rmSync(fgBin, { recursive: true, force: true });
    rmSync(fgOut, { recursive: true, force: true });
    rmSync(fgRoot, { recursive: true, force: true });
    if (modelsProbe !== undefined && probes.length > 0) ok("no stalled model probe survives fixture shutdown", probesGone, probes.filter(alive));
  }

  // 4b) #1307 round 2: the spare-capability assert is the SIGNAL GATE. With the capability file
  //     removed (the shape of a manager that cannot prove it can detach), Ctrl-C must print the
  //     bare-stop refusal with the reap route, signal NOTHING (manager and broker stay alive, no
  //     spared report), release the latch, and leave the stack running; `cotal down --with-agents`
  //     from "another terminal" ends the run. The broker-exit handler then ends the up process.
  const rgPort = await freePort();
  const rgBin = mkdtempSync(join(tmpdir(), "cotal-upstack-rgbin-"));
  const rgOut = mkdtempSync(join(tmpdir(), "cotal-upstack-rgout-"));
  const rgRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-rgroot-"));
  anchors.set(rgRoot, recordSmokeSandbox({ root: rgRoot, cotalHome: home, xdgConfigHome: configDir }));
  const rgEnv = {
    ...env, PATH: `${rgBin}:${process.env.PATH ?? ""}`,
    CORE_DIST: coreDist, PIDFILE: join(rgOut, "seat.pid"), SHIM_BODY: shimBody,
  };
  let rgUp: ChildProcess | undefined;
  try {
    const rgSeed = cliInEnv(rgRoot, { ...rgEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" }, "ext", "seed", "--repair");
    ok("the refusal rig's checkout connector seed succeeds", rgSeed.status === 0, plain(rgSeed.stderr));
    rgUp = spawnProc(TSX, [CLI, "up", "--foreground", "--server", `nats://127.0.0.1:${rgPort}`], { cwd: rgRoot, env: rgEnv, stdio: ["ignore", "pipe", "pipe"] });
    let rgOutText = "";
    rgUp.stdout?.on("data", (b: Buffer) => void (rgOutText += b.toString()));
    rgUp.stderr?.on("data", (b: Buffer) => void (rgOutText += b.toString()));
    const rgRecord = (template: string) => canonicalLocalProcessPath(template, { root: rgRoot, space: basename(rgRoot) });
    // Foreground startup reads the spare capability before releasing its maintenance lock.
    const rgStartupFinished = () => {
      try {
        return /✓ manager up/.test(readFileSync(rgRecord(MANAGER_LOGFILE), "utf8")) &&
          readMaintenanceLockHolder(rgRoot)?.operation !== "foreground up";
      } catch { return false; }
    };
    const rgStartupDeadline = Date.now() + 60_000;
    while (!rgStartupFinished() && Date.now() < rgStartupDeadline) await sleep(200);
    ok("refusal rig: foreground up finished starting", rgStartupFinished(), plain(rgOutText));
    const rgManagerPid = Number(readFileSync(rgRecord(MANAGER_PIDFILE), "utf8").trim());
    // The shape under test: a pinned manager whose spare capability is NOT proven.
    rmSync(rgRecord(MANAGER_SPARE_CAPABILITY), { force: true });
    rgUp.kill("SIGINT");
    // The stop prints its refusal only after its own round trip to the manager, which a loaded host
    // slows, so the output is polled up to a deadline. Then the would-be teardown gets a moment to
    // betray itself before the gate is checked.
    const refusal = () => /refusing bare manager stop/.test(plain(rgOutText)) && /cotal down --with-agents/.test(plain(rgOutText));
    for (let i = 0; i < 120 && !refusal(); i++) await sleep(500);
    ok("the refusal names the bare-stop rule and the reap route", refusal(), rgOutText);
    await sleep(3000);
    ok("the refusal gate leaves the manager and broker running",
      alive(rgManagerPid) && (await portOpenAt(rgPort)) && rgUp !== undefined && alive(rgUp.pid ?? 0),
      { manager: rgManagerPid, managerAlive: alive(rgManagerPid), upAlive: rgUp ? alive(rgUp.pid ?? 0) : false });
    ok("no spared report is printed on the refusal path", !/left \d+ managed agent/.test(plain(rgOutText)), rgOutText);
    // The operator's route ends the run: down --with-agents, then up exits via the broker-exit path.
    const rgDown = cliInEnv(rgRoot, rgEnv, "down", "--with-agents", "--yes");
    ok("the operator's cotal down --with-agents exits 0", rgDown.status === 0, plain(rgDown.stdout + rgDown.stderr));
    const rgExited = await new Promise<boolean>((res) => {
      const timer = setTimeout(() => res(false), 45_000);
      rgUp?.once("exit", () => { clearTimeout(timer); res(true); });
    });
    ok("up exits after the operator's cotal down --with-agents", rgExited);
    for (let i = 0; i < 20 && alive(rgManagerPid); i++) await sleep(500);
    ok("the refusal rig's manager is gone after down --with-agents", !alive(rgManagerPid), rgManagerPid);
  } finally {
    if (rgUp && alive(rgUp.pid ?? 0)) { try { rgUp.kill("SIGKILL"); } catch { /* gone */ } }
    cliIn(rgRoot, "down", "--with-agents", "--yes");
    rmSync(rgBin, { recursive: true, force: true });
    rmSync(rgOut, { recursive: true, force: true });
    rmSync(rgRoot, { recursive: true, force: true });
  }

  // 5) Default stack status and ps recovery lines: no-app setup recommendation (#7597), named
  //    agent status flag validation (#7554), hung/killed manager ps classification (#7616), and
  //    SIGTERM manager status recovery (#7568).
  const recPort = await freePort();
  const recRoot = mkdtempSync(join(tmpdir(), "cotal-upstack-recroot-"));
  const noAgentBin = mkdtempSync(join(tmpdir(), "cotal-upstack-noagentbin-"));
  anchors.set(recRoot, recordSmokeSandbox({ root: recRoot, cotalHome: home, xdgConfigHome: configDir }));
  try {
    symlinkSync(process.execPath, join(noAgentBin, "node"));
    const natsBin = resolveOnPath("nats-server");
    if (natsBin) symlinkSync(natsBin, join(noAgentBin, "nats-server"));
    for (const dir of ["/usr/bin", "/bin"]) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        if (["claude", "opencode", "codex", "uv", "jcode", "pi", "node", "nats-server"].includes(entry)) continue;
        const target = join(dir, entry), link = join(noAgentBin, entry);
        if (!existsSync(link)) { try { symlinkSync(target, link); } catch { /* skip broken link */ } }
      }
    }
    const recSpace = basename(recRoot);
    const recRecord = (template: string) => canonicalLocalProcessPath(template, { root: recRoot, space: recSpace });
    const recBoot = cliIn(recRoot, "up", "--detach", "--server", `nats://127.0.0.1:${recPort}`);
    ok("recovery rig: up --detach starts the default stack", recBoot.status === 0, plain(recBoot.stdout + recBoot.stderr));
    let recAnswered = false;
    for (let i = 0; i < 15 && !recAnswered; i++) {
      recAnswered = cliIn(recRoot, "ps").status === 0;
      if (!recAnswered) await sleep(2000);
    }
    ok("recovery rig: detached manager answers ps", recAnswered);

    const noAppEnv = { PATH: noAgentBin };
    const noAppStatus = plain(cliInEnv(recRoot, noAppEnv, "status", "--plain").stdout);
    const noAppStatusNext = noAppStatus.split("\nNext\n")[1] ?? "";
    ok("with seeded connectors and no agent binary on PATH, status recommends setup instead of spawn",
      /Agent applications:\s+not set up/.test(noAppStatus) && /setup --help\s+See setup flags for scripts/.test(noAppStatusNext) && !/\bspawn\s+Open your default agent/.test(noAppStatusNext), noAppStatus);
    const noAppPs = plain(cliInEnv(recRoot, noAppEnv, "ps", "--plain").stdout);
    const noAppPsNext = noAppPs.split("\nNext\n")[1] ?? "";
    ok("with seeded connectors and no agent binary on PATH, empty ps recommends setup instead of spawn",
      /setup --help\s+See setup flags for scripts/.test(noAppPsNext) && !/\bspawn\s+Launch your default agent/.test(noAppPsNext), noAppPs);

    writeFileSync(join(noAgentBin, "uv"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    for (const command of ["status", "ps"]) {
      const result = cliInEnv(recRoot, { ...noAppEnv, COTAL_DEFAULT_AGENT: "claude" }, command, "--plain");
      const output = plain(result.stdout);
      const next = output.split("\nNext\n")[1] ?? "";
      ok(`${command} explains the missing Claude default even with Hermes available`,
        result.status === 0 && (command === "status" ? /Agent applications:\s+hermes/.test(output) : output.includes("No managed agents.")) &&
        next.includes("needs claude on PATH") && next.includes("https://docs.cotal.ai/docs/connect-claude/") && !/\bcotal spawn\b/.test(next), output);
    }

    for (const badArgs of [["status", "nosuch", "--json", "--plain"], ["status", "nosuch", "--wide", "--json"], ["status", "nosuch", "--verbose", "--json"]]) {
      const bad = cliIn(recRoot, ...badArgs);
      ok(`${badArgs.join(" ")} fails USAGE_INVALID before querying managers`, bad.status === 1 && /"USAGE_INVALID"/.test(bad.stdout), bad.stdout + bad.stderr);
    }

    let recMgrPid = Number(readFileSync(recRecord(MANAGER_PIDFILE), "utf8").trim());
    pids.push(recMgrPid, Number(readFileSync(join(recRoot, ".cotal", "nats.pid"), "utf8").trim()), Number(readFileSync(recRecord(DELIVERY_PIDFILE), "utf8").trim()));
    process.kill(recMgrPid, "SIGSTOP");
    try {
      for (const psArgs of [["ps", "--plain"], ["ps", "--slots", "--plain"]] as const) {
        const hungPs = cliIn(recRoot, ...psArgs);
        const hungOut = plain(hungPs.stdout + hungPs.stderr);
        ok(`${psArgs.join(" ")} on a suspended manager names its pid and how to resume it`,
          hungPs.status === 2 && hungOut.includes(`this space's stack manager (pid ${recMgrPid}) is suspended`) && hungOut.includes(`kill -CONT ${recMgrPid}`) && !hungOut.includes("kill -KILL"), hungOut);
      }
    } finally {
      process.kill(recMgrPid, "SIGCONT");
    }

    process.kill(recMgrPid, "SIGTERM");
    ok("default-stack manager exits and removes its pidfile on SIGTERM", await until(() => !alive(recMgrPid) && !existsSync(recRecord(MANAGER_PIDFILE)), 15_000));
    const termStatus = plain(cliIn(recRoot, "status", "--plain").stdout);
    const termNextFirst = termStatus.split("\nNext\n")[1]?.split("\n")[0] ?? "";
    ok("after SIGTERM to the manager, status marks Manager stopped and puts cotal up first under Next",
      /Manager\s+stopped/.test(termStatus) && /up\s+Restart this folder's manager, which exited/.test(termNextFirst), termStatus);

    const recHeal = cliIn(recRoot, "up");
    ok("bare up restores the SIGTERM-stopped manager", recHeal.status === 0 && existsSync(recRecord(MANAGER_PIDFILE)), plain(recHeal.stdout + recHeal.stderr));
    recMgrPid = Number(readFileSync(recRecord(MANAGER_PIDFILE), "utf8").trim());
    pids.push(recMgrPid);
    process.kill(recMgrPid, "SIGKILL");
    ok("restored manager exits on SIGKILL with its pidfile left behind", await until(() => !alive(recMgrPid), 10_000) && existsSync(recRecord(MANAGER_PIDFILE)));
    for (const psArgs of [["ps", "--plain"], ["ps", "--slots", "--plain"]] as const) {
      const deadPs = cliIn(recRoot, ...psArgs);
      const deadOut = plain(deadPs.stdout + deadPs.stderr);
      ok(`${psArgs.join(" ")} after SIGKILL to a default-stack manager says no manager runs and names bare cotal up`,
        deadPs.status === 2 && deadOut.includes("no manager is running for this space, so it has no managed agents to list") && deadOut.includes(`start the stack's manager with bare \`cotal up\` in ${realpathSync(recRoot)}; a stack started with --no-manager has none`), deadOut);
    }
  } finally {
    cliIn(recRoot, "down", "--yes");
    rmSync(noAgentBin, { recursive: true, force: true });
    rmSync(recRoot, { recursive: true, force: true });
  }

  console.log(`\nUP-STACK LIVE SMOKE OK ✅ (${pass} checks)`);
} finally {
  cliIn(root, "down", "--yes");
  cliIn(autoRoot, "down", "--yes");
  if (startedOccupant) cliIn(occupantRoot, "down", "--yes");
  cliIn(warningRoot, "down", "--yes");
  if (anchors.has(openRoot)) cliIn(openRoot, "down", "--yes");
  cliIn(clonedRoot, "down", "--yes");
  for (const p of pids) if (alive(p)) { try { process.kill(p, "SIGTERM"); } catch { /* gone */ } }
  rmSync(home, { recursive: true, force: true });
  for (const d of [root, autoRoot, occupantRoot, warningRoot, openRoot, clonedRoot, fakeBin]) rmSync(d, { recursive: true, force: true });
}
