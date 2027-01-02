/**
 * LIVE: a controller stack is settled from process evidence instead of wedging its root.
 *
 *  1. Crash mid-start. An `up` killed while delivery waits for readiness leaves an applying
 *     operation. `status` names the half-started stack and leads Next with the `up --root
 *     <root> --no-manager` that finishes it. `down --dry-run` exits 0 and names the settlement, `down --yes` settles it and stops
 *     the broker, and a second `down --yes` is a no-op. `ps` on the `--no-manager` stack is a known
 *     refusal.
 *  2. Broker crash after start. The `up` that adds the manager and `service status` list the broker's
 *     client and websocket listeners and the manager's console, and `status` lists the members by
 *     definition. With the space's service instance folder unwritable, `down --yes` and `up` refuse
 *     naming it and stop nothing; a wildcard configuration lists them
 *     on every interface and names the plaintext ones. `service add` refuses a broker `--server`
 *     that is no broker address, by preset or `--file`, quoting it unless it may hold a credential, and
 *     starting such a definition saved earlier names its `server` option. The next `up` restarts the broker from its
 *     records. After a manager crash, the next `up` relaunches the manager over the pidfile the
 *     killed process left. Once delivery is killed, `status` reads its ready row as stale instead of
 *     bound. The `down --yes` that stops it prints one receipt: the mesh once, the members in stop
 *     order with their results, and `cotal up` as the next step.
 *  2b. A `ps` while an `up` is still starting the manager says it is starting. Once that `up` is
 *     killed, `ps` gives the no-manager refusal again.
 *  3. Busy port on a first `up`. It refuses CONFLICT naming the address and the bind error and
 *     launches nothing; once the port is free the same `up` starts. A second space whose first `up`
 *     finds that stack's broker answering refuses CONFLICT naming the address and that space, with a
 *     next step to another `--server`; its `down` stops nothing, `reset space` finds nothing to reset,
 *     and its next `up` starts at another address. Once it ran, a third space's broker at that
 *     address makes its bare `up` name stopping that space, and it keeps the address. A first `up`
 *     refused at a port another program holds names another `--server`, records no broker instance
 *     and pins nothing: `down --yes` stops nothing and the next `up` starts at another address. The
 *     refusal says the stack started no member. When another process binds the websocket port `up`
 *     chose before the broker binds it, the broker exits and `up` launches it again on a new port the
 *     manager is given, also when the broker writes its own `--log-file`; a process that takes every
 *     port it chooses fails the `up` after four relaunches, which it names.
 *     A running broker keeps its file store cap; a stopped
 *     one takes a new `--max-file-store`. With no stream reservations, a recorded one-byte cap lets
 *     the empty streams start, then delivery's first write fails and keeps the broker as a partial
 *     start, whose Next, like `status`'s, names only a larger cap; stopping that broker lets a
 *     replacement cap apply. After replacement, `status` reads the stack as stopped, with its last
 *     operation, and names the broker-only restart. Once a space holds
 *     more than its cap, `send` refuses `DEPENDENCY_UNAVAILABLE` naming the store and the cap,
 *     `status` shows the store full and names only the larger-cap route, and `down` and `service stop
 *     stack-manager` refuse the same way before any stop, because the manager's stop needs an
 *     issuance record, which down's dry run predicts. Both say that `history clear` purges all channel
 *     history and name the manager's SIGTERM that keeps it. After that clear `send` stores again. When
 *     the manager instead ends on its own host's SIGTERM, `down` stops the rest and keeps the delivery
 *     credential, because the full store refused the daemon's release, and the next `up` with a larger
 *     cap waits out that lease and starts every member with the history kept. Left over its cap, the
 *     store ends the delivery daemon once its lease lapses: its log quotes the refused create and
 *     names no other daemon, `status` says the full store refuses its lease, and `up` fails naming
 *     the store, quoting that line, and giving only the SIGTERM and larger-cap route. After
 *     `history clear` makes room it starts the daemon. A store that refused a
 *     write for permission makes the broker disable JetStream: `down`, `service stop stack-manager`
 *     and `up` refuse `DEPENDENCY_UNAVAILABLE` naming the logged failure and the manager's SIGTERM on
 *     its host, `status` leads with that SIGTERM, and once it ends the manager `down` and `up` work.
 *     A write refused for size under the file-size limit the stack started with leaves JetStream
 *     enabled: once the credential issuance stream cannot grow, `down` refuses
 *     `DEPENDENCY_UNAVAILABLE` naming the unanswered stop, the logged failure and the manager's
 *     SIGTERM instead of a bare timeout, and once that SIGTERM ends the manager `down` works. Damage the broker
 *     logged in a stored file since it started makes `history` and `up` warn `STORE_DAMAGE_LOGGED` in its
 *     words, and the history read stays complete. A project folder renamed while its stack runs: the broker names
 *     its store relative to the root, so it does not create the old path again; `send`, `up` and
 *     `status --space` from the renamed folder name the move and the way back, `status` there offers
 *     no `clean store`, and after the move back `down` stops it.
 *     Stopped and moved again, `up`, `send`, `history` and `status` there all name moving it back.
 *     Status there, and in a copy, does not offer `clean store`, which refuses in both.
 *     With its journal removed after `down`, as the way out of a damaged one says, `up` starts at the
 *     address its saved broker definition names and warns; with no definition either, it refuses and
 *     asks for `--server`.
 *     A store folder belongs to one space. A first `up --store-dir` on a folder another space's
 *     journal records refuses CONFLICT and writes no journal. A folder that already holds another
 *     space's streams, as an earlier release allowed, still starts from the recorded store with a
 *     STORE_SHARED warning, and `reset store`, its dry run, `reset space` and `clean store` refuse it
 *     CONFLICT with the hand-removal step and remove nothing. A recorded store removed by hand starts
 *     empty with a STORE_MISSING warning.
 *  4. Orphan manager. With the broker suspended under a live manager, confirmed `down` resumes its
 *     exact owned process and stops the stack; `up` refuses TARGET_UNAVAILABLE with `kill -CONT`
 *     before it writes the journal or records the broker's readiness again. With the broker
 *     killed under a live manager, `down` refuses before any stop
 *     and names `cotal up --space`, from the operator's shell and from a managed seat's; following
 *     it, `up` then `down` stop both. While the broker is live, its refusal of a seat's credential
 *     is kept as it is. `down delivery manager --dry-run` previews both stack members, a set naming
 *     `nats`, `broker` or `stack-broker` refuses whole with one code, message and bare `down` for
 *     each, in a dry run and a stop, and `down manager delivery --yes` stops both
 *     with each requested name in its target. `down manager` stops `stack-manager` through the service
 *     stop and `up` starts it again; the broker stop then names its stack members. Under umask
 *     0002 the delivery-aware marker is 0600. After a clean down, a group-writable `.cotal/auth`
 *     makes `reset space --dry-run` name it and its repair. A `down` after every member crashed
 *     exits 0 and keeps the delivery credential, and the reset preview then names `cotal up` and
 *     `cotal down`. That `up` starts a new delivery daemon that acquires the shard after the old lease expires.
 *  5. An unconfirmed native manager stop. The manager is frozen when its stop request is published,
 *     so the first `down` reports the stop unknown and the manager record stays `stopping` under that
 *     request. While the manager runs, `down` refuses `LIFECYCLE_BLOCKED` naming the instance and the
 *     request, and `service start` refuses before any readiness probe and keeps the record. After it
 *     is killed `down` still refuses and nothing is stopped or cleaned up; `up` refuses the same way
 *     and launches no manager. `down --abandon-stop <request> --yes` refuses while the manager runs,
 *     without `--yes` and for another request. Once the manager is gone it abandons the request,
 *     records the manager failed with a warning and stops the stack, which `up` starts again. In a
 *     second stack the unconfirmed stop is a `--with-agents` one, and abandoning it also removes the
 *     shutdown intent that stop armed, so a later `down` stops the restarted manager.
 *  7. A native manager stop that completes after `down` stopped waiting. The manager is frozen once
 *     it publishes its accepted receipt, so the first `down` reports the stop unknown, then resumed,
 *     so it records the stop completed and exits. The next bare `down` settles the record `stopped`
 *     from that receipt, releases the stop reservation and stops the rest of the stack; in a second
 *     stack the next bare `up` settles it the same way and starts a manager that a later `down` stops.
 *     In a third, the manager is frozen once its stop request appears and resumed after that `down`
 *     exited, so it refuses the request and keeps running. The next bare `up` settles the refusal and
 *     reuses that manager, and the next `down` stops the stack.
 *  6. An interrupted redefinition. An `up` whose `--max-sessions` redefines the manager is killed
 *     while the replacement manager is frozen before its readiness is recorded. The next bare `down`
 *     adopts the journaled replacement and stops it; in a second stack the next bare `up` adopts it
 *     and reuses it, and its notice says the earlier up was interrupted with every member running.
 *     After a `down`, a bare `up` there keeps the `--max-sessions` that redefined it.
 *     A live manager accepts its existing ceiling and refuses a higher or lower one before any
 *     journal, definition, instance or registration changes, including its default ceiling of 64.
 *  8. An upgrade. Each member record pins its built-in adapter at the release that wrote it. With
 *     every pin set to an earlier release and another declaration, as a changed option description
 *     makes, `service logs` reads the broker, `down` stops the running stack, `up` starts it again
 *     and a later `down` stops it.
 *  9. A `down` killed mid-stop. Killed while the broker's record is `stopping`, it leaves a broker
 *     that is gone under an unconfirmed request: `status` names that member and request, the next
 *     `down` refuses and names `down --abandon-stop <request> --yes`, which records the broker failed
 *     with a warning, and
 *     `up` then `down` cycle the stack. Killed while the manager's record is `stopping` and before
 *     its request is published, the next bare `down` stops the stack and releases the reservation
 *     that killed `down` took. Killed while delivery's record is `stopping`, with delivery's process
 *     then ended as the down's signal ends it, it leaves delivery gone under an unconfirmed request:
 *     `status` leads Next with `down --abandon-stop <request> --yes`, and its `Delivery responder`
 *     row names the block instead of `up`. Its blocked line labels that stop request and the
 *     operation, and `down --abandon-stop` given the operation ID refuses `TARGET_NOT_FOUND`, naming
 *     that stop request and its command, and abandons nothing. Without `--yes` it refuses the same
 *     way. Its fields label the operation ID `Given ID`, and `--json` keeps it as `target.requestId`.
 *     Once that stop is abandoned and the stack stopped, abandoning it again refuses
 *     `TARGET_NOT_FOUND`, says no member retains a stop request and names `cotal up`.
 * 10. A repeated `down --with-agents --yes`. After one that completed it is a no-op, exit 0. After a
 *     `down` without `--with-agents` it still refuses `LIFECYCLE_BLOCKED`.
 * 10b. After a clean whole-stack stop removed delivery's credential, `down delivery --dry-run` exits
 *     0, `down delivery --yes` is a no-op and `down manager delivery --dry-run` exits 0.
 * 11. A first `up` under `ulimit -n 32`. Its broker cannot create the space's streams, so the `up`
 *     stops that broker again and fails `OPERATION_FAILED`, naming the open-file limit. The next `up`
 *     under the normal limit starts the stack.
 * 12. A `down --yes` in a folder whose `.cotal` this account cannot write refuses `PERMISSION_DENIED`
 *     before the plan, naming the folder, and stops nothing. Once it is writable, `down` stops it.
 * 13. An `up` interrupted while its broker readies, before it registers the space. It exits 130
 *     naming the broker's pid and `cotal down --yes`. The broker keeps running unregistered, so the
 *     next `up` refuses `LIFECYCLE_BLOCKED` naming its pid and `cotal down --yes`, and starts
 *     nothing; following it, `down --yes` then `up` start the stack. A `down` interrupted while it
 *     waits on a frozen manager exits 130 naming the members still running and `cotal down --yes`.
 *     An `up --no-manager` then leaves the manager record the full `up` wrote gone: `status` offers
 *     no restart for it, and once delivery is killed its restart Next keeps `--no-manager`, so
 *     following it starts no manager.
 * 13b. The same interruption of an `up --no-manager`. It names `cotal down --yes`, then
 *     `cotal up --no-manager`, and the `down --yes` that settles it names `up --no-manager` as its
 *     Next. Following it starts no manager.
 * 14. An `up` stopped after it recorded its broker's launch and before it recorded the child. The
 *     `COTAL_SMOKE_HOLD_AFTER_LAUNCH_RECORD` hold keeps the launch in that window; a listener that
 *     holds the port is refused before any launch is recorded. Interrupted there by SIGINT or
 *     SIGHUP, the `up` exits 130 or 129 and records the launch failed, so `down --yes` settles it.
 *     Killed there, it leaves a record that names no process: `down --yes` refuses
 *     `LIFECYCLE_BLOCKED` naming `down --abandon-launch <instance> --yes`, which refuses without
 *     `--yes` and for another instance, then records the broker failed with a warning. Each stack
 *     then starts and stops.
 * 15. An `up` killed while its broker is frozen, before it registered the space. `status` says the
 *     last up has no recorded outcome, names the half-started stack under the selected space and
 *     leads Next with `down --yes`, then `up --root <root>`, since the next `up` reuses the broker and
 *     cannot finish it; it offers no bare `up`, and `--json` names the space and root. With the space
 *     selected, the Spaces block calls it prepared, not started, never stopped, and
 *     `meshes.currentStopped` is false while its broker runs. `ps` refuses
 *     `TARGET_UNAVAILABLE` and names `cotal status` in the root. `down` settles that up and stops the
 *     broker, `up` then starts the stack and registers the space, and `down` stops it, after which the
 *     Spaces block and `meshes.currentStopped` call it stopped.
 * 16. A `down` interrupted while it waits on a frozen delivery daemon it signalled. It exits 130 naming
 *     `cotal down --abandon-stop <request> --yes` with the stop's request. Once the daemon exits,
 *     `down --yes` refuses `LIFECYCLE_BLOCKED` naming the same command, which stops the rest of the
 *     stack.
 * 17. An `up` interrupted while it writes a new space's trust material, held there by
 *     `COTAL_SMOKE_HOLD_IN_SPACE_AUTH` with part of it written. It exits 130, and the next `up`
 *     writes all of it again and starts the stack, delivery included.
 * 18. An `up` signalled the moment it makes the root's maintenance folder, for the lock of its
 *     recovery check, before it reaches the stack. It keeps the CLI's startup notice until its own
 *     takes over, so it exits 130 with a notice, and the next `up` starts the stack.
 * 19. A `down` interrupted after the broker it signalled exited and before it saw that exit, held
 *     there by `COTAL_SMOKE_HOLD_AFTER_BROKER_SIGNAL`. It exits 130 saying `up` and `down` refuse until
 *     `cotal down --abandon-stop <request> --yes`, and offers no `cotal down --yes`. `status` names the
 *     block and leads Next with that command, with the space selected and with another one selected,
 *     where the block shows under `This folder's space`, with no folder note under the heading in its
 *     text or `--json`, and nothing names `cotal up` for it. `ps` there still heads with the folder note,
 *     which names `status`. `up` and `down --yes` there refuse naming it; following it records the broker
 *     failed, after which the note names `cotal up` again and the stack cycles.
 *
 * Sandboxes COTAL_HOME and every project root, and signals only pids its own stack records name.
 * Run: pnpm smoke:stack-settle:live
 */
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync, type Stats } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { assertSmokeSandboxDown, assertSmokeSandboxTargetDown, createSuite, freePort, listenOn, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";
import { CotalEndpoint, deliveryLeaseHolderFor, idFromCreds, LEASE_TTL_MS, leaseKey, mintCreds, mintLifecycleUid, newIdentity, openDeliveryRegistry, type DeliveryLeaseInfo } from "@cotal-ai/core";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { agentLifecycleSecretFilePaths, canonicalLocalProcessPath, codeSpan, shellPath, deliveryCredsKey, findMesh, getSpaceAuth, isCommandFailure, processStopped, resolveOnPath, workspaceSecretStore, MANAGER_DELIVERY_AWARE_MARKER, MANAGER_PIDFILE, MANAGER_SHUTDOWN_INTENT, readServiceStopReceipts, readServiceStopRequest, spaceKey, spaceSegment, stopReservationPath, acquireMaintenanceLock, releaseMaintenanceLock, type NativeServiceStopRequest } from "@cotal-ai/workspace";
import { execWords } from "../src/lib/exec-words.js";
import { findNatsServer } from "../src/lib/nats-bin.js";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
// One process per command, so a SIGKILL reaches the CLI itself and not a wrapper.
const TSX_IMPORT = import.meta.resolve("tsx");
const home = mkdtempSync(join(tmpdir(), "cotal-stack-settle-home with spaces-"));
// A --store-dir outside the Cotal home, which is a control directory.
const storeDirs = mkdtempSync(join(tmpdir(), "cotal-stack-settle-stores-"));
// Project folders outside it too: a project folder may not be in a control directory.
const projects = mkdtempSync(join(tmpdir(), "cotal-stack-settle-projects-"));
const configDir = join(home, "xdg");
// The CLI children must not inherit a managed session's mesh identity from whatever runs this
// suite; they get only the private home and the values set below.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
// Set before the stores are imported; they read COTAL_HOME on each call.
process.env.COTAL_HOME = home;
const env = { ...process.env, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
const { observeServiceProcess, serviceInstances, serviceInstanceStore } = await import("../src/lib/service-instances.js");
const { readStackJournal, stackJournalPath } = await import("../src/lib/stack-journal.js");
const { serviceDefinitionStore } = await import("../src/lib/service-definitions.js");
// Registers the broker adapter, which a definition saved from this process is checked against.
await import("../src/lib/broker-service.js");
const { definitionListeners, exposedPlaintext, listenerRow } = await import("../src/lib/stack-listeners.js");

const { check, finish } = createSuite();
const anchors = new Map<string, SmokeSandboxAnchor>();
const roots: string[] = [];
const owned = new Set<number>();

type Envelope = { outcome: string; target?: Record<string, unknown>; result?: Record<string, unknown>; warnings?: { code: string; message?: string; target?: Record<string, unknown> }[]; error?: { code: string; message: string; remedy?: string; cause?: { code?: string; detail?: string } } };
type Run = { status: number | null; signal: NodeJS.Signals | null; ms: number; stdout: string; stderr: string; env?: Envelope };
const cliAs = (childEnv: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Run => {
  const options = { cwd, env: childEnv, encoding: "utf8" as const, timeout: 180_000 };
  if (args[0] === "down" && args[1] === "web") assertSmokeSandboxTargetDown(anchors.get(cwd), args, options);
  else assertSmokeSandboxDown(anchors.get(cwd), args, options);
  const began = Date.now();
  const run = spawnSync(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], options);
  let parsed: Envelope | undefined;
  try { parsed = JSON.parse(run.stdout) as Envelope; } catch { parsed = undefined; }
  return { status: run.status, signal: run.signal, ms: Date.now() - began, stdout: run.stdout, stderr: run.stderr, env: parsed };
};
const cli = (cwd: string, ...args: string[]): Run => cliAs(env, cwd, ...args);
const launcherAt = (cwd: string): string | undefined => /^\s{2}(.+) <command> \[options\]$/m.exec(cli(cwd).stdout)?.[1];
/** `cli` without blocking this process, so a watcher in it can act while the command runs. */
const cliAsync = (cwd: string, ...args: string[]): Promise<Run> => {
  assertSmokeSandboxDown(anchors.get(cwd), args, { cwd, env });
  const began = Date.now();
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
  return new Promise((done) => child.once("close", (status, signal) => {
    clearTimeout(timer);
    let parsed: Envelope | undefined;
    try { parsed = JSON.parse(stdout) as Envelope; } catch { parsed = undefined; }
    done({ status, signal, ms: Date.now() - began, stdout, stderr, env: parsed });
  }));
};
const shown = (run: Run) => ({ status: run.status, signal: run.signal, ms: run.ms, outcome: run.env?.outcome, error: run.env?.error, stderr: run.stderr.slice(-1500) });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(20); }
  return cond();
};
const pollLocalRecord = (ready: () => boolean): boolean => {
  try { return ready(); }
  catch (error) {
    if (isCommandFailure(error) && error.code === "CONFLICT" && error.message === "the local record source changed while it was read") return false;
    throw error;
  }
};

async function pollAcrossJournalReplacement(journal: Stats | undefined, poll: () => Promise<boolean>): Promise<boolean> {
  if (!journal) return poll();
  const fstat = fs.fstatSync;
  const restore = () => { fs.fstatSync = fstat; syncBuiltinESMExports(); };
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let overlapped = false;
  fs.fstatSync = ((fd: number, ...options: unknown[]) => {
    const before = Reflect.apply(fstat, fs, [fd, ...options]);
    if (before?.dev !== journal.dev || before.ino !== journal.ino) return before;
    restore();
    // Keep the real descriptor open until the foreground child replaces its directory entry.
    const deadline = Date.now() + 15_000;
    while (fstat(fd).nlink !== 0 && Date.now() < deadline) Atomics.wait(tick, 0, 0, 1);
    overlapped = fstat(fd).nlink === 0;
    return before;
  }) as typeof fstat;
  syncBuiltinESMExports();
  try {
    const ready = await poll();
    check("the foreground restart poll reaches completion after an overlapping journal write", overlapped && ready);
    return ready;
  } finally { restore(); }
}

/** The pinned pid of a stack definition's single instance, read from its own record. */
const pidOf = (space: string, definition: string): number | null => {
  try { return serviceInstances(space, definition)[0]?.record.value.process?.pid ?? null; } catch { return null; }
};
/** The pid of a stack definition's running instance, beside any stopped one an earlier stop left. */
const runningPidOf = (space: string, definition: string): number | null =>
  serviceInstances(space, definition).find((row) => observeServiceProcess(row.record.value) === "running")?.record.value.process?.pid ?? null;
const track = (space: string) => {
  for (const definition of ["stack-broker", "stack-auth", "stack-delivery", "stack-manager"]) {
    const pid = pidOf(space, definition);
    if (pid !== null) owned.add(pid);
  }
};
const gone = (space: string, definition: string) => serviceInstances(space, definition).every((row) => observeServiceProcess(row.record.value) !== "running");
const exited = (child: ChildProcess) => new Promise<void>((done) => child.exitCode !== null || child.signalCode !== null ? done() : child.once("exit", () => done()));

const shardZero = async (root: string, space: string) => {
  const creds = await workspaceSecretStore(root).get(deliveryCredsKey(space, { injected: false, root }));
  if (creds === undefined) return undefined;
  const nc = await connect({ servers: findMesh(space)!.server, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
  try {
    const row = await (await openDeliveryRegistry(nc, space)).get(leaseKey(0));
    if (row?.operation !== "PUT") return undefined;
    const { holder, acquiredAt, ready } = row.json<DeliveryLeaseInfo>();
    return { holder, acquiredAt, ready, own: holder === deliveryLeaseHolderFor(creds), expiresAt: row.created.getTime() + LEASE_TTL_MS };
  } finally { await nc.close(); }
};

const prepare = (space: string): string => {
  const root = join(projects, space);
  // Not group-writable under the umask step 4 sets: avoid depending on the host's private-group
  // proof and ACL reader (getfacl, or python3 when getfacl is absent).
  mkdirSync(root, { mode: 0o755 });
  const created = cli(home, "space", "create", space, "--root", root, "--json");
  check(`space create ${space} prepares its root`, created.status === 0, shown(created));
  anchors.set(root, recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir }));
  roots.push(root);
  return root;
};

async function checkStoppedReservation(): Promise<void> {
  const holder = "stopped-reservation", holderRoot = join(projects, holder);
  mkdirSync(join(holderRoot, ".cotal"), { recursive: true, mode: 0o700 });
  anchors.set(holderRoot, recordSmokeSandbox({ root: holderRoot, cotalHome: home, xdgConfigHome: configDir }));
  roots.push(holderRoot);
  const port = await freePort(), server = `nats://127.0.0.1:${port}`;
  const started = cli(holderRoot, "up", "--detach", "--open", "--server", server);
  const stopped = cli(holderRoot, "down", "--yes");
  check("legacy down leaves the other space registered at the stopped address",
    started.status === 0 && stopped.status === 0 && findMesh(holder)?.server === server, { started: shown(started), stopped: shown(stopped) });

  const probe = createServer();
  await listenOn(probe, port);
  await new Promise<void>((done) => probe.close(() => done()));

  const space = "reserved-address", root = prepare(space);
  const refused = cli(root, "up", "--foreground", "--open", "--server", server);
  const retry = /`(?:pnpm )?cotal (up --foreground --open --server nats:\/\/127\.0\.0\.1:(\d+))`/.exec(refused.stderr);
  check("a first foreground start refuses the stopped reservation and names a checked alternate",
    refused.status === 2 && refused.stderr.includes("CONFLICT") && refused.stderr.includes(`space ${holder} in ${holderRoot} reserves ${server}`)
    && retry !== null && Number(retry[2]) !== port && !refused.stderr.includes("inspect the stack's members")
    && pidOf(space, "stack-broker") === null, shown(refused));
  if (!retry || Number(retry[2]) === port) return;

  const retried = cliAsync(root, ...retry[1]!.split(" "));
  const ready = await until(() => pollLocalRecord(() => runningPidOf(space, "stack-broker") !== null && runningPidOf(space, "stack-manager") !== null
    && readStackJournal(root)?.journal.operation.phase === "completed"), 60_000);
  track(space);
  const startedAt = findMesh(space)?.server;
  const down = cli(root, "down", "--yes", "--json");
  const result = await retried;
  check("running the suggested foreground command starts both members and keeps the stopped reservation",
    ready && down.status === 0 && result.status === 0 && result.stdout.includes("Foreground stack lifetime")
    && startedAt === `nats://127.0.0.1:${retry[2]}` && findMesh(holder)?.server === server,
    { ...shown(result), down: shown(down) });
}

/** Publish 900 KB messages over an operator credential until the broker refuses one; the refusal. */
const fillStore = async (root: string, space: string): Promise<unknown> => {
  const auth = (await getSpaceAuth(workspaceSecretStore(root), space))!;
  const id = newIdentity();
  const filler = new CotalEndpoint({ space, servers: findMesh(space)!.server, creds: await mintCreds(auth, id, "operator"), card: { id: id.id, name: "filler", kind: "endpoint" }, consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  filler.on("error", () => {});
  await filler.start();
  let refused: unknown;
  try { for (let i = 0; i < 120 && refused === undefined; i++) await filler.multicast("x".repeat(900_000), { channel: "general" }).catch((error: unknown) => { refused = error; }); }
  finally { await filler.stop().catch(() => {}); }
  return refused;
};

/** How many messages `channel` holds, read in this process as `history` counts them, over a
 *  provisioner credential, which may read the stream's state. A CLI read of 900 KB messages prints
 *  more than a child's output buffer takes. */
const channelMessages = async (root: string, space: string, channel: string): Promise<number | undefined> => {
  const auth = (await getSpaceAuth(workspaceSecretStore(root), space))!;
  const id = newIdentity();
  const reader = new CotalEndpoint({ space, servers: findMesh(space)!.server, creds: await mintCreds(auth, id, "provisioner"), card: { id: id.id, name: "counter", kind: "endpoint" }, consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  reader.on("error", () => {});
  await reader.start();
  try { return (await reader.listChannels()).find((row) => row.channel === channel)?.messages; }
  finally { await reader.stop().catch(() => {}); }
};

process.on("exit", () => {
  for (const pid of owned) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  rmSync(home, { recursive: true, force: true });
  rmSync(storeDirs, { recursive: true, force: true });
  rmSync(projects, { recursive: true, force: true });
});

async function checkDownDuringForegroundStart(): Promise<void> {
  const space = "foreground-first", root = prepare(space), port = await freePort();
  const bin = join(root, "bin"), probed = join(bin, "probed"), resume = join(bin, "resume");
  const journalPath = join(root, ".cotal", "stack-controller.json");
  const broker = await findNatsServer();
  mkdirSync(bin);
  // Hold the real broker's version probe before any instance is recorded, then let the real startup finish.
  writeFileSync(join(bin, "nats-server"), `#!/bin/sh
set -eu
: > ${shellPath(probed)}
while [ ! -e ${shellPath(resume)} ]; do sleep .02; done
ln -sf ${shellPath(broker.path)} "$0"
exec "$0" "$@"
`, { mode: 0o700 });
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--foreground", "--open", "--no-manager", "--server", `nats://127.0.0.1:${port}`], {
    cwd: root, env: { ...env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
  try {
    if (!await until(() => existsSync(probed), 20_000)) throw new Error("the foreground start did not reach its broker version probe");
    const before = readFileSync(journalPath, "utf8");
    const refused = cli(root, "down", "--yes", "--json");
    check("down during first foreground startup says to wait, without changing the journal or stopping a member",
      refused.status === 2 && refused.env?.error?.code === "TARGET_UNAVAILABLE" &&
      refused.env.error.remedy === "wait for startup to finish, then retry `cotal down --yes`" &&
      readFileSync(journalPath, "utf8") === before && serviceInstances(space, "stack-broker").length === 0, shown(refused));
    writeFileSync(resume, "");
    const started = await until(() => out.includes("Controller stack started") || child.exitCode !== null, 30_000);
    if (!started || !out.includes("Controller stack started")) throw new Error(`the foreground start did not report completion: ${out}\n${err}`);
    track(space);
    const stopped = cli(root, "down", "--yes", "--json");
    check("the same down stops the stack after foreground startup completes", stopped.status === 0 && gone(space, "stack-broker"), shown(stopped));
  } finally {
    writeFileSync(resume, "");
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      if (!await until(() => child.exitCode !== null || child.signalCode !== null, 15_000)) child.kill("SIGKILL");
      await exited(child);
    }
    track(space);
  }
}

try {
  // 1 + 2. Crash mid-start, then a broker crash after a completed start (B2-01, LA-03, LA-04, B2-04, B2-09).
  {
    const space = "settle";
    const root = prepare(space);
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json"], { cwd: root, env, stdio: "ignore" });
    // Freeze delivery once its process is pinned, so the up is provably mid-readiness when it dies.
    const pinned = await until(() => pidOf(space, "stack-delivery") !== null, 120_000);
    const delivery = pidOf(space, "stack-delivery");
    if (delivery !== null) process.kill(delivery, "SIGSTOP");
    track(space);
    check("the up still waits on delivery readiness when it is killed", pinned && child.exitCode === null, { pinned, exitCode: child.exitCode });
    child.kill("SIGKILL");
    await exited(child);
    if (delivery !== null) process.kill(delivery, "SIGKILL");
    await until(() => gone(space, "stack-delivery"), 10_000);
    check("the killed up left its operation applying", readStackJournal(root)?.journal.operation.phase === "applying", readStackJournal(root)?.journal.operation);
    const half = cli(root, "status", "--json");
    const unfinished = (half.env?.result?.folder as { stackUnfinished?: { kind?: string; running?: string[]; stopped?: string[]; noManager?: boolean } | null } | undefined)?.stackUnfinished;
    check("status names the half-started stack: the broker runs and delivery did not start", half.status === 0 && unfinished?.kind === "up" && unfinished.running?.join() === "broker" && unfinished.stopped?.join() === "delivery" && unfinished.noManager === true, shown(half));
    const halfShown = cli(root, "status");
    const halfNext = halfShown.stdout.slice(halfShown.stdout.indexOf("\nNext\n") + 6).split("\n")[0] ?? "";
    check("its first Next finishes that up, keeping --no-manager", halfShown.stdout.includes("Half started · the last up ended before delivery started; broker runs") && halfNext.includes(`up --root ${root} --no-manager`) && halfNext.includes("Finish starting the stack: the last up ended before delivery started"), { next: halfNext, ...shown(halfShown) });

    const preview = cli(root, "down", "--dry-run", "--json");
    check("down --dry-run on the unsettled root exits 0 and names the settlement", preview.status === 0 && preview.env?.outcome === "ok" && preview.env.result?.settlesOperation !== null, shown(preview));
    const stopped = cli(root, "down", "--yes", "--json");
    const broker = pidOf(space, "stack-broker");
    check("down --yes settles the earlier operation and stops the live broker", stopped.status === 0 && Boolean(stopped.env?.warnings?.some((warning) => warning.code === "OPERATION_SETTLED")) && (broker === null || !alive(broker)), shown(stopped));
    const again = cli(root, "down", "--yes", "--json");
    check("a second down --yes is a no-op", again.status === 0 && again.env?.outcome === "no-op", shown(again));
    for (const [flag, name] of [["--open", "open"], ["--user-auth", "user auth"]] as const) {
      const pinned = cli(root, "up", flag, "--no-manager", "--json");
      const firstStart = flag === "--user-auth" ? `${flag} --idp <auth base URL>` : flag;
      check(`up ${flag} on the stopped static-auth root refuses CONFLICT, exit 2, and names another folder for ${name}`,
        pinned.status === 2 && pinned.env?.error?.code === "CONFLICT" && Boolean(pinned.env.error.remedy?.includes(`for ${name} run \`cotal space create <space>\`, then \`cotal up ${firstStart} --no-manager\`, in another folder`)), shown(pinned));
    }

    // A bare up adds the manager, so the restart keeps --no-manager for the ps refusal.
    const restarted = cli(root, "up", "--no-manager", "--json");
    track(space);
    check("up --no-manager starts the settled stack again", restarted.status === 0, shown(restarted));
    const ps = cli(root, "ps", "--json");
    check("ps on a --no-manager stack refuses TARGET_UNAVAILABLE, exit 2", ps.status === 2 && ps.env?.error?.code === "TARGET_UNAVAILABLE" && !ps.env.error.message.includes("SPEC"), shown(ps));
    check("...and its native detail says the manager has no live instance, with no spec rule in it",
      ps.env?.error?.cause?.detail === 'failed-precondition: service "manager" has no live registered instances' && ps.env.error.remedy === `start the stack's manager with bare \`cotal up\` in ${realpathSync(root)}; a stack started with --no-manager has none`, shown(ps));
    const noManager = () => (cli(root, "status", "--json").env?.result?.folder as { noManager?: boolean } | undefined)?.noManager;
    check("status on that stack reports that it runs no manager by choice", noManager() === true);
    const added = cli(root, "up", "--json");
    track(space);
    check("bare up adds the manager to the running stack", added.status === 0 && pidOf(space, "stack-manager") !== null, shown(added));
    // #7057: on the running stack, `manager start` reports its manager running and starts no second
    // one, as the docs say. `manager restart` refused with `cotal up` as its Next, which reuses the
    // running manager; it names the stop and the `up` that restart it.
    const managerPid = pidOf(space, "stack-manager");
    const startRunning = cli(root, "manager", "start", "--space", space, "--json");
    check("manager start on the running stack reports its manager running, exit 0, and starts nothing",
      startRunning.status === 0 && startRunning.env?.outcome === "no-op" && pidOf(space, "stack-manager") === managerPid, shown(startRunning));
    const elsewhere = join(projects, "unrelated");
    mkdirSync(elsewhere);
    const otherSpace = "otherselected";
    prepare(otherSpace);
    const picked = cli(elsewhere, "use", otherSpace);
    check("fixture: a different space is selected outside both projects", picked.status === 0, shown(picked));
    const restartRunning = cli(elsewhere, "manager", "restart", "--space", space, "--yes", "--json");
    const remedy = restartRunning.env?.error?.remedy?.match(/^stop it with `([^`]+)`, then run `([^`]+)` to start it again with its stack$/);
    const stopWords = remedy?.[1] ? execWords(remedy[1]) : [];
    const upWords = remedy?.[2] ? execWords(remedy[2]) : [];
    const scoped = JSON.stringify(stopWords) === JSON.stringify(["cotal", "manager", "stop", "--space", space, "--yes"])
      && JSON.stringify(upWords) === JSON.stringify(["cotal", "up", "--root", realpathSync(root), "--space", space]);
    check("manager restart from another folder refuses without stopping, and both remedy commands pin the original target",
      restartRunning.status === 2 && restartRunning.env?.error?.code === "LIFECYCLE_BLOCKED"
        && scoped
        && managerPid !== null && pidOf(space, "stack-manager") === managerPid && alive(managerPid), shown(restartRunning));
    if (scoped) {
      const stopped = cli(elsewhere, ...stopWords.slice(1), "--json");
      const brokerPid = pidOf(space, "stack-broker");
      check("the printed stop stops only the named space's manager", stopped.status === 0 && stopped.env?.target?.space === space && gone(space, "stack-manager") && brokerPid !== null && alive(brokerPid), shown(stopped));
      const broughtUp = cli(elsewhere, ...upWords.slice(1), "--json");
      track(space);
      const replacement = pidOf(space, "stack-manager");
      check("the printed up restarts that manager from the explicit project root", broughtUp.status === 0 && pidOf(space, "stack-broker") === brokerPid && replacement !== null && replacement !== managerPid && alive(replacement), shown(broughtUp));
    }
    const cleared = cli(elsewhere, "use", "--clear");
    check("fixture: the alternate selection is cleared", cleared.status === 0, shown(cleared));
    // The rows followed the store's order, by random instance ID, so they moved whenever a member
    // started under a new one.
    const statusInstances = (cli(root, "status", "--json").env?.result?.services as { instances?: { definition: string; instanceId: string }[] } | undefined)?.instances ?? [];
    check("status lists the stack's instances by definition, then instance",
      JSON.stringify(statusInstances.map((row) => row.definition)) === JSON.stringify(["stack-broker", "stack-delivery", "stack-manager"]), statusInstances);
    // A service record folder this account cannot write left every member running after an unknown
    // first stop, and failed up with no cause. Both refuse before any effect now, naming it.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const instancesDir = join(home, "services", Buffer.from(space).toString("hex"), "instances");
      chmodSync(instancesDir, 0o500);
      try {
        const stop = cli(root, "down", "--yes", "--json");
        const running = ["stack-broker", "stack-delivery", "stack-manager"].every((definition) => { const pid = pidOf(space, definition); return pid !== null && alive(pid); });
        check("down --yes with an unwritable instances folder refuses PERMISSION_DENIED, exit 2, naming it and chmod, and stops nothing",
          stop.status === 2 && stop.env?.error?.code === "PERMISSION_DENIED" && stop.env.error.message.includes(instancesDir) && Boolean(stop.env.error.remedy?.includes(`chmod u+w ${shellPath(instancesDir)}`)) && running, shown(stop));
        chmodSync(instancesDir, 0o400);
        const start = cli(root, "up", "--json");
        const repair = start.env?.error?.remedy?.match(/^make it writable with (.+), then run /)?.[1];
        const words = repair ? execWords(repair) : [];
        const repaired = words.length === 3 && words[0] === "chmod" && words[1] === "u+wx" && words[2] === instancesDir && spawnSync("chmod", words.slice(1)).status === 0;
        check("up refuses until the printed repair restores write and search access", start.status === 2 && start.env?.error?.code === "PERMISSION_DENIED" && repaired && cli(root, "up", "--json").status === 0, shown(start));
      } finally { chmodSync(instancesDir, 0o700); }
    }
    // The receipt and service status name every listener the stack opened: the broker's client and
    // websocket listeners and the manager's console, here all on loopback.
    type Listed = Parameters<typeof exposedPlaintext>[0];
    const listed = added.env?.result?.listeners as Listed | null | undefined;
    const brokerListed = cli(root, "service", "status", "stack-broker", "--space", space, "--json").env?.result?.listeners as Listed | undefined;
    const consoleListed = cli(root, "service", "status", "stack-manager", "--space", space, "--json").env?.result?.listeners as Listed | undefined;
    check("up's receipt and service status list the broker's client and websocket listeners and the manager's console, on loopback",
      JSON.stringify(listed?.map((l) => [l.name, l.host, l.name === "client" ? l.port : typeof l.port, l.reach, l.encrypted])) === JSON.stringify([["client", "127.0.0.1", port, "loopback", false], ["websocket", "127.0.0.1", "number", "loopback", false], ["console", "127.0.0.1", "object", "loopback", false]])
        && JSON.stringify(brokerListed) === JSON.stringify(listed?.slice(0, 2)) && JSON.stringify(consoleListed) === JSON.stringify(listed?.slice(2)), { listed, brokerListed, consoleListed });
    // A wildcard bind, as `up --host 0.0.0.0` renders it, reaches every interface, and the report says
    // which listeners are plaintext there. No socket is opened for this.
    const wildConfig = join(home, "wildcard-server.conf");
    writeFileSync(wildConfig, "host: 0.0.0.0\nport: 4999\nmax_control_line: 1\nwebsocket {\n  host: 0.0.0.0\n  port: 5000\n  no_tls: true\n}\n");
    const definitionOf = (adapter: string, options: Record<string, unknown>) => ({ name: "x", record: { revision: 1, value: { launch: { type: "adapter", adapter, options } } } }) as unknown as Parameters<typeof definitionListeners>[0];
    const wild = [...definitionListeners(definitionOf("nats-broker", { config: wildConfig })) ?? [], ...definitionListeners(definitionOf("manager-service", { "console-host": "0.0.0.0" })) ?? []];
    check("a wildcard bind lists every listener on every interface and names the plaintext ones",
      JSON.stringify(wild.map(listenerRow)) === JSON.stringify([["Broker client", "0.0.0.0:4999 · every interface · plaintext"], ["Broker websocket", "0.0.0.0:5000 · every interface · plaintext"], ["Manager console", "0.0.0.0, on a port the manager picks when it starts · every interface · plaintext HTTP"]])
        && exposedPlaintext(wild) === "The broker client, broker websocket and manager console listeners are plaintext and reachable from other machines, so what crosses them is not encrypted."
        && exposedPlaintext(listed ?? []) === undefined, wild);
    check("...and status no longer reports the stack as manager-less", noManager() === false);

    // A broker definition's address is checked when it is added, as its paths are. A start applied
    // the address rules only after it recorded an instance, and named neither the option nor the value.
    // The stack's own broker configuration and binary, which pass the path checks.
    const stackLaunch = serviceDefinitionStore(space).read("stack-broker")?.record.value.launch;
    const [brokerConfig, brokerBinary] = stackLaunch?.type === "adapter" ? [String(stackLaunch.options.config), String(stackLaunch.options.binary)] : ["", ""];
    const addBroker = (name: string, server: string) => cli(root, "service", "add", name, "--preset", "broker", "--root", root, "--config", brokerConfig, "--binary", brokerBinary, "--server", server, "--json");
    const word = addBroker("bad-word", "hallo welt");
    check('service add --preset broker refuses --server "hallo welt" USAGE_INVALID, exit 1, without echoing it, and saves nothing',
      word.status === 1 && word.env?.error?.code === "USAGE_INVALID" && word.env.error.message === '--server is not a valid URL (expected something like nats://127.0.0.1:4222); the command did not run' && serviceDefinitionStore(space).read("bad-word") === undefined, shown(word));
    const credential = addBroker("bad-cred", "nats://user:secret@127.0.0.1:4999");
    check("an address with a credential is refused without printing it",
      credential.status === 1 && credential.env?.error?.code === "USAGE_INVALID" && credential.env.error.message === "--server must not embed credentials; the command did not run" && !`${credential.stdout}${credential.stderr}`.includes("secret") && serviceDefinitionStore(space).read("bad-cred") === undefined, shown(credential));
    const brokerFile = (server: string) => ({ schemaVersion: 1 as const, space, launch: { type: "adapter" as const, adapter: "nats-broker", options: { root, config: brokerConfig, binary: brokerBinary, server } }, readiness: { type: "adapter" as const, timeoutMs: 30_000 } });
    const badFile = join(home, "bad-server.json");
    writeFileSync(badFile, JSON.stringify(brokerFile("nats://127.0.0.1:4999x")));
    const imported = cli(root, "service", "add", "bad-file", "--file", badFile, "--json");
    check("service add --file refuses that address SCHEMA_INVALID, exit 1, naming launch.options.server and the value",
      imported.status === 1 && imported.env?.error?.code === "SCHEMA_INVALID" && imported.env.error.message.startsWith(`the definition's launch.options.server "nats://127.0.0.1:4999x": `) && serviceDefinitionStore(space).read("bad-file") === undefined, shown(imported));
    // Saved as an older CLI saved it, before the check.
    serviceDefinitionStore(space).commit("old-broker", undefined, brokerFile("hallo welt"));
    const oldStart = cli(root, "service", "start", "old-broker", "--json");
    check("starting a definition saved before the check refuses UNSUPPORTED, exit 2, naming its server option and value and how to add it again",
      oldStart.status === 2 && oldStart.env?.error?.code === "UNSUPPORTED" && oldStart.env.error.message.includes(`the definition's server option "hallo welt": the broker address must be one nats:// or tls:// URL`)
        && Boolean(oldStart.env.error.remedy?.startsWith(`remove it with \`cotal service remove old-broker --space ${space} --yes\`, then add it again`)), shown(oldStart));
    const oldRemoved = cli(root, "service", "remove", "old-broker", "--yes", "--json");
    check("rig: the old definition and its failed instance are removed", oldRemoved.status === 0 && serviceDefinitionStore(space).read("old-broker") === undefined, shown(oldRemoved));

    const crashed = pidOf(space, "stack-broker");
    if (crashed !== null) process.kill(crashed, "SIGKILL");
    await until(() => gone(space, "stack-broker"), 10_000);
    const repaired = cli(root, "up", "--json");
    track(space);
    const replacement = pidOf(space, "stack-broker");
    check("up after a broker crash restarts the broker from its records", repaired.status === 0 && replacement !== null && replacement !== crashed && alive(replacement), shown(repaired));
    // A killed manager leaves its pidfile behind; the relaunched one claims the slot once that
    // process is proven gone.
    const census = cli(root, "ps", "--json");
    const managerId = (census.env?.result?.managers as { instanceId?: string }[] | undefined)?.[0]?.instanceId;
    check("rig: ps names the stack manager's instance", typeof managerId === "string", shown(census));
    const crashedManager = pidOf(space, "stack-manager");
    if (crashedManager !== null) process.kill(crashedManager, "SIGKILL");
    await until(() => gone(space, "stack-manager"), 10_000);
    // Its record outlives it. A pin to it waits out the describe and nothing was sent, so the launch
    // is refused; a pin the registry does not list is refused before any describe.
    const deadPin = cli(root, "spawn", "nobody", "-d", "--on", String(managerId), "--json");
    check("spawn -d --on the killed manager refuses TARGET_UNAVAILABLE, exit 2, saying nothing was launched, with the rail's detail as its cause",
      deadPin.status === 2 && deadPin.env?.error?.code === "TARGET_UNAVAILABLE" && deadPin.env.error.message === `manager instance ${managerId} did not answer, so the launch was not sent and nothing was launched`
        && Boolean(deadPin.env.error.cause?.detail?.includes("no describe reply")), shown(deadPin));
    const absent = "abcdefghijklmnopqrstuvwxyz12";
    const absentPin = cli(root, "spawn", "nobody", "-d", "--on", absent, "--json");
    check("spawn -d --on an id no manager registered refuses TARGET_NOT_FOUND before any describe, naming the one running",
      absentPin.status === 2 && absentPin.env?.error?.code === "TARGET_NOT_FOUND" && absentPin.env.error.message === `--on ${absent} names no manager running for space ${space}; the one running is ${managerId}. Nothing was sent`
        && absentPin.env.error.remedy === `run it again with --on ${managerId}, or without --on` && absentPin.env.error.cause === undefined, shown(absentPin));
    const relaunched = cli(root, "up", "--json");
    track(space);
    const manager = pidOf(space, "stack-manager");
    check("up after a manager crash relaunches the manager over the pidfile its process left", crashedManager !== null && relaunched.status === 0 && relaunched.env?.outcome === "ok" && manager !== null && manager !== crashedManager && alive(manager), { ...shown(relaunched), crashedManager, manager });
    // A killed delivery daemon cannot release shard 0, so its ready row, which names this folder's
    // credential, outlives it until the bucket TTL. Status reads that row as the dead daemon's.
    const responder = () => (cli(root, "status", "--json").env?.result?.selected as { deliveryResponder?: string } | undefined)?.deliveryResponder;
    const liveResponder = responder();
    const killedDelivery = pidOf(space, "stack-delivery");
    if (killedDelivery !== null) process.kill(killedDelivery, "SIGKILL");
    await until(() => gone(space, "stack-delivery"), 10_000);
    const deadResponder = responder();
    check("status reads the live daemon's ready row as bound and a killed daemon's as stale", killedDelivery !== null && liveResponder === "bound" && deadResponder === "stale", { killedDelivery, liveResponder, deadResponder });
    const finalDown = cli(root, "down", "--yes", "--plain");
    check("down --yes stops the repaired stack", finalDown.status === 0 && (replacement === null || !alive(replacement)), shown(finalDown));
    // The receipt names the mesh once, lists the members in the stop order with their results, and
    // ends with one Next; --yes prints no plan, impact or broker scope ahead of it.
    const rows = finalDown.stdout.split("\n").filter((line) => /^ {2}(manager|delivery|broker) /.test(line)).map((line) => line.trim().split(/\s+/));
    check("down --yes prints one receipt: the mesh once, members in stop order with results, and cotal up as the Next",
      finalDown.stdout.startsWith(`Mesh: ${space}\n`) && finalDown.stdout.split("Mesh: ").length === 2 && !/stop plan|stop impact|stop scope/.test(finalDown.stdout)
        && JSON.stringify(rows.map((row) => [row[0], row.slice(2).join(" ")])) === JSON.stringify([["manager", "stopped"], ["delivery", "already stopped"], ["broker", "stopped"]])
        && /\nNext\n  (?:pnpm )?cotal up  Start the stack again from its journal and saved definitions$/.test(finalDown.stdout.trimEnd()), finalDown.stdout);
  }

  if (process.platform === "linux") await checkDownDuringForegroundStart();

  // 2b. A ps while an up is still starting the manager. Delivery is frozen once pinned, so the up
  // waits on its readiness with the manager planned.
  {
    const space = "starting";
    const root = prepare(space);
    const other = join(projects, "settle");
    const selected = cli(other, "use", "settle", "--json");
    check("the caller selects a different stopped space", selected.status === 0, shown(selected));
    const server = `nats://127.0.0.1:${await freePort()}`;
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", server, "--json"], { cwd: root, env, stdio: "ignore" });
    const pinned = await until(() => pidOf(space, "stack-delivery") !== null, 120_000);
    const delivery = pidOf(space, "stack-delivery");
    if (delivery !== null) process.kill(delivery, "SIGSTOP");
    track(space);
    const manager = () => readStackJournal(root)?.journal.members.find((row) => row.role === "manager")?.state;
    const starting = cli(other, "ps", "--space", space, "--server", server, "--plain");
    const retry = /run `([^`]+)` again once/.exec(starting.stderr)?.[1];
    check("ps while a different space's manager starts refuses and keeps the target and format in its retry",
      pinned && child.exitCode === null && manager() === "planned" && starting.status === 2 && starting.stderr.includes("TARGET_UNAVAILABLE") &&
        starting.stderr.includes("the stack's manager is starting") && retry === `cotal ps --plain --space ${space} --server ${server}`, { ...shown(starting), manager: manager() });
    child.kill("SIGKILL");
    await exited(child);
    const dead = cli(root, "ps", "--space", space, "--json");
    check("...and once that up is killed, ps says no manager is running", dead.status === 2 && dead.env?.error?.message === "no manager is running for this space, so it has no managed agents to list", shown(dead));
    if (delivery !== null) process.kill(delivery, "SIGKILL");
    await until(() => gone(space, "stack-delivery"), 10_000);
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes settles that up and stops its broker", stopped.status === 0, shown(stopped));
    const up = cli(root, "up", "--space", space, "--server", server, "--json");
    track(space);
    const retried = retry ? cli(other, ...execWords(retry).slice(1)) : undefined;
    check("the printed retry reads the intended roster once the manager is ready", up.status === 0 && retried?.status === 0
      && retried.stdout.includes(`Mesh: ${space}\n`) && retried.stdout.includes("No managed agents."), retried);
    const down = cli(root, "down", "--yes", "--space", space, "--json");
    check("the startup retry stack stops", down.status === 0, shown(down));
    const cleared = cli(other, "use", "--clear", "--json");
    check("the caller clears its selection", cleared.status === 0, shown(cleared));
  }

  await checkStoppedReservation();

  // 3. A busy port on the first up (B2-02).
  {
    const space = "busyport";
    const root = prepare(space);
    const squatter = createServer();
    const port = await listenOn(squatter, await freePort());
    const refused = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    track(space);
    check("a busy port refuses CONFLICT, exit 2, naming the address and bind error", refused.status === 2 && refused.env?.error?.code === "CONFLICT" && refused.env.error.message.includes(`127.0.0.1:${port}`) && refused.env.error.message.includes("address already in use"), shown(refused));
    // The bind probe is closed on the refusal path too, so the command exits on its own and promptly.
    check("the refused up exits by itself well inside its timeout", refused.signal === null && refused.status !== null && refused.ms < 60_000, shown(refused));
    check("no broker was launched over the busy port", pidOf(space, "stack-broker") === null, serviceInstances(space, "stack-broker").map((row) => row.record.value.state));
    await new Promise<void>((done) => squatter.close(() => done()));
    const started = cli(root, "up", "--json");
    track(space);
    check("once the port is free, bare up starts the stack", started.status === 0, shown(started));
    // Another stack's broker answers at the address: a second space's first up refuses before its
    // broker is prepared. That stack never launched a member, so its journal pins nothing.
    const other = "heldport";
    const second = prepare(other);
    const blocked = cli(second, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    check("a first up where another stack's broker answers refuses CONFLICT, exit 2, naming the address and its space", blocked.status === 2 && blocked.env?.error?.code === "CONFLICT" && blocked.env.error.message.includes(`something already answers at the stack's broker address nats://127.0.0.1:${port}, where space ${space} is registered`), shown(blocked));
    const alternatePort = /\bcotal up --server nats:\/\/127\.0\.0\.1:(\d+) --no-manager --json`/.exec(blocked.env?.error?.remedy ?? "")?.[1];
    check("its next step keeps the options with another port, or stops that space", alternatePort !== undefined && Number(alternatePort) !== port && blocked.env?.error?.remedy?.includes(`stop space ${space} with \`cotal down\` from `) === true, shown(blocked));
    const nothing = cli(second, "down", "--yes", "--json");
    check("down of that never-started stack stops nothing and exits 0", nothing.status === 0 && nothing.env?.outcome === "no-op", shown(nothing));
    const reset = cli(second, "reset", "space", other, "--dry-run", "--json");
    check("reset space finds nothing to reset there and names cotal up", reset.status === 2 && reset.env?.error?.code === "TARGET_NOT_FOUND" && Boolean(reset.env.error.remedy?.includes("cotal up")), shown(reset));
    // A space with neither a registration nor a stopped stack, as a legacy root's down leaves one, is
    // cleared with clean from its root, and each reset preview names its own clean preview.
    for (const [kind, clean] of [["space", "cotal clean all --dry-run"], ["store", "cotal clean store --dry-run"]] as const) {
      const unregistered = cli(second, "reset", kind, "neverregistered", "--dry-run", "--json");
      check(`reset ${kind} of a space with no registration or stack names ${clean} from its root`, unregistered.status === 2 && unregistered.env?.error?.code === "TARGET_NOT_FOUND" && Boolean(unregistered.env.error.remedy?.includes(`run \`${clean}\` from that root`)), shown(unregistered));
    }
    const movedPort = await freePort();
    const moved = cli(second, "up", "--server", `nats://127.0.0.1:${movedPort}`, "--no-manager", "--max-payload", "262144", "--json");
    track(other);
    check("its next up starts at another address", moved.status === 0, shown(moved));
    const launcher = launcherAt(second);
    const confirmation = cli(second, "down", "--space", other, "--json");
    const retry = `${launcher} down --space ${other} --json`;
    const remedy = confirmation.env?.error?.remedy;
    check("the whole-stack confirmation and preview keep the explicit space and JSON",
      confirmation.status === 1 && confirmation.env?.outcome === "refused" && confirmation.env.error?.code === "USAGE_INVALID"
      && launcher !== undefined && remedy === `run \`${retry} --yes\` to stop it. \`${retry} --dry-run\` shows what it stops`, shown(confirmation));
    if (launcher !== undefined && remedy?.startsWith(`run \`${retry} --yes\``)) {
      const follow = (command: string) => cli(second, ...command.slice(launcher.length + 1).split(" "));
      const commands = [...remedy.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
      const preview = follow(commands[1]!);
      check("the printed preview produces JSON for the same space without signalling",
        preview.status === 0 && preview.env?.target?.space === other && preview.env.result?.signalled === false && !gone(other, "stack-broker"), shown(preview));
      const confirmed = follow(commands[0]!);
      check("the printed confirmation produces a JSON stop receipt for the same space",
        confirmed.status === 0 && confirmed.env?.target?.space === other && confirmed.env.result?.kind === "controller-stack-stop" && gone(other, "stack-broker"), shown(confirmed));
      const restarted = cli(second, "up", "--no-manager", "--json");
      track(other);
      check("restart the broker-only stack for the text stop receipt", restarted.status === 0, shown(restarted));
    }
    const down = cli(second, "down", "--yes", "--plain");
    const restart = /^  (.+?) {2}Start the stack again from its journal and saved definitions$/m.exec(down.stdout)?.[1];
    const expectedRestart = `${launcher} up --no-manager`;
    check("down --yes tells the operator to restart the broker-only stack without a manager", down.status === 0 && launcher !== undefined && restart === expectedRestart, shown(down));
    const retire = cli(second, "down", "--yes", "--with-agents", "--plain");
    const retireRestart = /^  (.+?) {2}Start the stack without a manager$/m.exec(retire.stdout)?.[1];
    check("retirement on a stopped low-payload stack that never ran a manager is a no-op and names the broker-only restart",
      retire.status === 0 && retire.stdout.includes("Nothing was stopped.") && launcher !== undefined && retireRestart === expectedRestart, shown(retire));
    const bare = cli(second, "up", "--plain");
    check("bare up still refuses to add a manager below its payload floor", bare.status === 1 && bare.stderr.includes("--max-payload 262144 is below 263168 bytes"), shown(bare));
    if (launcher !== undefined && retireRestart === expectedRestart) {
      const resumed = cli(second, ...retireRestart.slice(launcher.length + 1).split(" "), "--json");
      track(other);
      check("the printed restart starts the same broker without a manager", resumed.status === 0 && pidOf(other, "stack-broker") !== null && pidOf(other, "stack-manager") === null, shown(resumed));
      check("down --yes stops the restarted stack", cli(second, "down", "--yes", "--json").status === 0);
    }

    const brokerOnly = "broker-only";
    const brokerRoot = prepare(brokerOnly);
    const normalPayload = cli(brokerRoot, "up", "--open", "--no-manager", "--server", `nats://127.0.0.1:${await freePort()}`, "--max-payload", "1048576", "--json");
    track(brokerOnly);
    const normalStop = cli(brokerRoot, "down", "--yes", "--json");
    const repeated = cli(brokerRoot, "down", "--yes", "--plain");
    const stoppedPreview = cli(brokerRoot, "down", "--space", brokerOnly, "--dry-run", "--plain");
    const noOpRestart = (run: Run) => /^  (.+?) {2}Start the stack without a manager$/m.exec(run.stdout)?.[1];
    check("repeated down and its stopped preview keep the broker-only restart even when the payload permits a manager",
      normalPayload.status === 0 && normalStop.status === 0 && repeated.status === 0 && stoppedPreview.status === 0
      && noOpRestart(repeated) === expectedRestart && noOpRestart(stoppedPreview) === expectedRestart,
      { start: shown(normalPayload), stop: shown(normalStop), repeated: repeated.stdout, preview: stoppedPreview.stdout });

    const occupant = createServer();
    await listenOn(occupant, movedPort);
    let foregroundRetry: string | undefined;
    try {
      const status = cli(second, "status", "--space", other, "--json");
      const history = cli(second, "history", "--space", other, "general", "--json");
      const remedy = `stop the process listening on 127.0.0.1:${movedPort}, then run \`${expectedRestart}\` in ${realpathSync(second)}; this stack keeps its recorded address`;
      const selected = status.env?.result?.selected as { message?: string } | undefined;
      const hints = status.env?.result?.hints as string[] | undefined;
      check("status names the stopped stack's occupied address and how to free it", status.status === 0 && selected?.message?.includes(`another process holds that address 127.0.0.1:${movedPort}`) === true && hints?.includes(remedy) === true && !hints.some((hint) => hint.startsWith("start it again with")), shown(status));
      check("history refuses the stopped stack and names the same address and remedy", history.status === 2 && history.env?.error?.code === "TARGET_UNAVAILABLE" && history.env.error.message.includes(`another process holds that address 127.0.0.1:${movedPort}`) && history.env.error.remedy === remedy, shown(history));
      const retry = cli(second, "up", "--no-manager", "--json");
      check("an occupied broker-only background restart keeps --no-manager in its retry",
        retry.status === 2 && retry.env?.error?.remedy === remedy.replace(`\` in ${realpathSync(second)};`, ` --json\` from ${realpathSync(second)};`), shown(retry));
      const policy = cli(second, "up", "--no-manager", "--max-payload", "2097152", "--json");
      check("a blocked payload change calls for the original startup command", policy.status === 2 && policy.env?.error?.code === "CONFLICT" &&
        policy.env.error.remedy?.includes("repeat your original startup command from the same folder with the same options") === true, shown(policy));
      const journalBefore = readStackJournal(second)?.sha256;
      const foreground = cli(second, "up", "--foreground", "--no-manager");
      const output = foreground.stdout + foreground.stderr;
      foregroundRetry = /then run `([^`]+)` from .*; this stack keeps its recorded address/.exec(output)?.[1];
      check("an occupied foreground broker-only restart keeps both flags without changing the journal",
        foreground.status === 2 && foregroundRetry === `${launcher} up --foreground --no-manager`
        && journalBefore !== undefined && readStackJournal(second)?.sha256 === journalBefore, { status: foreground.status, output });
      const after = cli(second, "status", "--space", other, "--json");
      const afterSelected = after.env?.result?.selected as { message?: string } | undefined;
      const afterHints = after.env?.result?.hints as string[] | undefined;
      check("status keeps the occupied address diagnosis after a refused restart",
        retry.status === 2 && retry.env?.error?.code === "CONFLICT" && after.status === 0
        && afterSelected?.message?.includes(`another process holds that address 127.0.0.1:${movedPort}`) === true
        && afterHints?.includes(remedy) === true && !afterHints.some((hint) => hint.startsWith("start it again with")),
        { retry: shown(retry), status: shown(after) });
      check("the read commands leave the independent listener and stopped broker alone", occupant.listening && gone(other, "stack-broker"));
    } finally {
      await new Promise<void>((done) => occupant.close(() => done()));
    }
    // A cross-folder remedy names the `cotal` on PATH, else this process's own node and loader, so the read runs with a launcher first on PATH.
    const historyLauncher = mkdtempSync(join(home, "launcher-"));
    writeFileSync(join(historyLauncher, "cotal"), `#!/bin/sh\nexec ${shellPath(process.execPath)} --import ${shellPath(TSX_IMPORT)} ${shellPath(CLI)} "$@"\n`, { mode: 0o700 });
    const free = cliAs({ ...env, PATH: `${historyLauncher}${delimiter}${process.env.PATH ?? ""}` }, second, "history", "--space", other, "general", "--json");
    check("history goes back to ordinary stopped-stack guidance when the address is clear", free.status === 2 && free.env?.error?.remedy?.startsWith("start it again with `cotal up --no-manager` in ") === true, shown(free));
    if (launcher !== undefined && foregroundRetry === `${launcher} up --foreground --no-manager`) {
      const previousOperation = readStackJournal(second)?.journal.operation.id;
      const journalBefore = process.platform === "linux" ? statSync(stackJournalPath(second)) : undefined;
      const started = cliAsync(second, ...execWords(foregroundRetry.slice(launcher.length + 1)));
      const ready = await pollAcrossJournalReplacement(journalBefore, () => until(() => pollLocalRecord(() => {
        const operation = readStackJournal(second)?.journal.operation;
        return operation?.kind === "up" && operation.phase === "completed" && operation.id !== previousOperation;
      }), 30_000));
      track(other);
      check("the printed foreground retry starts only the broker at its recorded address", ready
        && readStackJournal(second)?.journal.server === `nats://127.0.0.1:${movedPort}`
        && runningPidOf(other, "stack-broker") !== null && runningPidOf(other, "stack-manager") === null);
      const stopped = cli(second, "down", "--yes", "--json");
      const released = await started;
      check("down stops the retried stack and releases the foreground terminal", stopped.status === 0
        && released.status === 0 && released.stderr.includes("Foreground stack released"), { stopped: shown(stopped), released: shown(released) });
    }
    // Once it ran, it keeps that address, so a broker another space started there must stop first.
    const third = "takenport";
    const taker = prepare(third);
    const took = cli(taker, "up", "--server", `nats://127.0.0.1:${movedPort}`, "--no-manager", "--json");
    track(third);
    const keeps = cli(second, "up", "--no-manager", "--json");
    check("a stack that ran names stopping the space at its address and keeps that address", took.status === 0 && keeps.status === 2 && keeps.env?.error?.code === "CONFLICT" && keeps.env.error.message.includes(`where space ${third} is registered`) && Boolean(keeps.env.error.remedy?.startsWith(`stop space ${third} with \`cotal down\` from `) && keeps.env.error.remedy.endsWith("; this stack keeps its recorded address")), { took: shown(took), keeps: shown(keeps) });
    check("down --yes stops the space that took the address", cli(taker, "down", "--yes", "--json").status === 0);
    const back = cli(second, "up", "--no-manager", "--json");
    track(other);
    check("bare up then starts the moved stack at its recorded address", back.status === 0, shown(back));
    check("down --yes stops the moved stack again", cli(second, "down", "--yes", "--json").status === 0);
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes stops it", stopped.status === 0, shown(stopped));
  }

  // 3c. A recorded one-byte file store cap, as an earlier release accepted, starts empty streams
  // without reservations. Delivery's first write fills it, so the broker is kept until a scoped down.
  {
    const space = "smallcap";
    const root = prepare(space);
    const first = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--max-file-store", "134217728", "--json");
    track(space);
    check("up with a 128 MiB cap starts", first.status === 0, shown(first));
    const running = cli(root, "up", "--no-manager", "--max-file-store", "268435456", "--json");
    check("a running broker keeps its cap: CONFLICT, naming the stop that lets a new one apply", running.status === 2 && running.env?.error?.code === "CONFLICT" && Boolean(running.env.error.remedy?.includes("a new --max-file-store applies once the broker is stopped with `cotal down --yes`")), shown(running));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    const path = join(root, ".cotal", "stack-controller.json");
    const journal = JSON.parse(readFileSync(path, "utf8")) as { broker: Record<string, unknown> };
    writeFileSync(path, JSON.stringify({ ...journal, broker: { ...journal.broker, maxFileStore: 1 } }));
    const failed = cli(root, "up", "--no-manager", "--json");
    track(space);
    check("bare up with a 1-byte recorded cap keeps the broker after delivery's first write fails: OPERATION_PARTIAL, exit 4, naming the full store and only the larger-cap route, as the new space has no history a purge could free",
      failed.status === 4 && failed.env?.error?.code === "OPERATION_PARTIAL" && failed.env.error.message.includes("started members were kept and nothing was retried") && failed.env.error.message.includes("is full at its --max-file-store cap of 1 bytes")
        && failed.env.error.remedy === `from ${root}, run \`cotal down --yes\` and \`cotal up --max-file-store <bytes>\` with a larger cap; the store keeps its history`, shown(failed));
    const capPlain = cli(root, "status", "--plain");
    const capNext = capPlain.stdout.slice(capPlain.stdout.indexOf("\nNext\n"));
    check("status's Next on that store names down --yes and a larger cap, and no history clear", capNext.includes("down --yes") && capNext.includes("up --max-file-store <bytes>") && !capNext.includes("history clear"), capPlain.stdout);
    const partialDown = cli(root, "down", "--yes", "--json");
    check("down --yes stops the broker kept by the partial startup before its cap is changed", partialDown.status === 0, shown(partialDown));
    const fixed = cli(root, "up", "--no-manager", "--max-file-store", "134217728", "--json");
    track(space);
    check("up with a new cap on the stopped broker records it and starts", fixed.status === 0 && (JSON.parse(readFileSync(path, "utf8")) as { broker: { maxFileStore?: number } }).broker.maxFileStore === 134217728, shown(fixed));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    // With another space selected, the note on what this folder holds names the bare up that starts it.
    const folderNote = (run: Run) => run.env?.warnings?.find((warning) => warning.code === "FOLDER_SPACE_NOT_RUNNING" && warning.target?.space === space);
    const stoppedStatus = cli(root, "status", "--space", space, "--json");
    const stoppedSelected = stoppedStatus.env?.result?.selected as { message?: string } | undefined;
    const hints = (stoppedStatus.env?.result?.hints ?? []) as string[];
    const launcher = launcherAt(root);
    check("status says the stack is stopped after a completed down and names a broker-only restart",
      stoppedStatus.status === 0 && Boolean(stoppedSelected?.message?.includes(`"${space}" is stopped; its last operation, \`cotal down\`, completed`))
        && launcher !== undefined && hints.includes(`start it again with \`${launcher} up --no-manager\` in ${root}`), { selected: stoppedSelected, hints, launcher });
    const notedDown = cli(root, "status", "--json");
    check("with another space selected, the folder note names a bare up after a completed down",
      notedDown.status === 0 && notedDown.env?.target?.space !== space && folderNote(notedDown)?.message === `this folder holds the stopped space "${space}"; restart it with \`cotal up\``, { ...shown(notedDown), target: notedDown.env?.target, note: folderNote(notedDown) });
  }

  // 3f. A space over its file store cap. The broker refuses every write and stores nothing.
  {
    const space = "fullcap";
    const root = prepare(space);
    const up = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--max-file-store", "70000000", "--json");
    track(space);
    check("up with a 70 MB cap starts", up.status === 0, shown(up));
    const store = readStackJournal(root)!.journal.broker!.storeDir;
    const refused = await fillStore(root, space);
    check("rig: the broker refuses a publish once the store is over its cap", (refused as { code?: unknown } | undefined)?.code === 10023, String(refused));
    const sent = cli(root, "send", "-c", "general", "after the store filled", "--json");
    check("send on a full store refuses DEPENDENCY_UNAVAILABLE, exit 2, naming the store and the cap and directing recovery to the selected broker", sent.status === 2 && sent.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && sent.env.error.message === `the broker's JetStream store ${store} is full at its --max-file-store cap of 70000000 bytes, so it refused the message; nothing was stored` && sent.env.error.cause?.code === "10023" && sent.env.error.remedy === "increase JetStream storage capacity on the selected broker, or ask its operator to do so, then retry the original send", shown(sent));
    const status = cli(root, "status", "--json");
    const full = status.env?.result?.store as { state?: string; used?: number; cap?: number; path?: string } | undefined;
    check("status --json shows the store full with its bytes, cap and path", status.status === 0 && full?.state === "full" && full.cap === 70000000 && (full.used ?? 0) > 70000000 && full.path === store, { status: status.status, store: full });
    const components = cli(root, "status", "--components");
    check("component health grades a reachable broker with a full store not-serving", components.status !== 0 && /broker\s+not-serving/.test(components.stdout) && components.stdout.includes("store full:"), shown(components));
    const plain = cli(root, "status", "--plain");
    const fullNext = plain.stdout.slice(plain.stdout.indexOf("\nNext\n"));
    check("status shows a full Store row, and its Next names the larger cap and no history clear", /Store: +full - \d+ bytes stored, over its --max-file-store cap of 70000000/.test(plain.stdout) && fullNext.includes("up --max-file-store <bytes>") && !fullNext.includes("history clear"), plain.stdout);
    const stopRefused = `the broker's JetStream store ${store} is full at its --max-file-store cap of 70000000 bytes, and stopping the manager needs a credential whose issuance record the full store cannot take; no member was stopped`;
    const managerStop = cli(root, "service", "stop", "stack-manager", "--space", space, "--yes", "--json");
    const managerPid = pidOf(space, "stack-manager");
    check("service stop stack-manager on a full store refuses DEPENDENCY_UNAVAILABLE, exit 2, naming the store, history clear and what it purges, and the SIGTERM that keeps the history, and the manager runs on",
      managerStop.status === 2 && managerStop.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && managerStop.env.error.message === `the broker's JetStream store ${store} is full at its --max-file-store cap of 70000000 bytes, and stopping stack-manager needs a credential whose issuance record the full store cannot take; nothing was stopped`
        && managerStop.env.error.remedy === `make room with \`cotal history clear --space ${space} --yes\`, which purges all of this space's channel history, then run \`cotal svc stop stack-manager --space ${space} --yes\`; to keep that history, end it on this host with kill -TERM ${managerPid}, which stops its agents by its default policy` && managerPid !== null && alive(managerPid), shown(managerStop));
    const preview = cli(root, "down", "--dry-run", "--json");
    check("down --dry-run predicts the full-store refusal of the manager's stop", preview.status === 0 && (preview.env?.result?.blockedBy as { code?: string; message?: string } | null)?.code === "DEPENDENCY_UNAVAILABLE" && (preview.env?.result?.blockedBy as { message?: string }).message === stopRefused && Boolean(preview.env?.warnings?.some((w) => w.code === "DEPENDENCY_UNAVAILABLE")), shown(preview));
    const manager = pidOf(space, "stack-manager");
    // Down stops the manager first, and a stop records its own operation in the stack journal, so a
    // refusal that leaves the manager running and the journal on the up stopped nothing. The delivery
    // daemon says nothing here: it exits on its own once its lease lapses on the full store (3i),
    // and a loaded host reaches that before this line.
    const operation = readStackJournal(root)?.journal.operation.id;
    const down = cli(root, "down", "--yes", "--json");
    const after = { manager, managerAlive: manager !== null && alive(manager), operationBefore: operation, operationAfter: readStackJournal(root)?.journal.operation.id, delivery: gone(space, "stack-delivery") ? "gone" : "running" };
    check("down --yes on a full store refuses DEPENDENCY_UNAVAILABLE, exit 2, before any stop, naming history clear and what it purges, then the SIGTERM route that keeps the history", down.status === 2 && down.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && down.env.error.message === stopRefused && down.env.error.cause?.code === "10023" && down.env.error.remedy === `make room with \`cotal history clear --yes\`, which purges all of this space's channel history, then run \`cotal down\`; to keep that history, end the manager on this host with kill -TERM ${manager}, which stops its agents by its default policy, then run \`cotal down\`, and \`cotal up --max-file-store <bytes>\` with a larger cap` && after.managerAlive && operation !== undefined && after.operationAfter === operation, { ...shown(down), ...after });
    check("history clear --yes makes room", cli(root, "history", "clear", "--yes", "--json").status === 0);
    check("down --dry-run then names no refusal", cli(root, "down", "--dry-run", "--json").env?.result?.blockedBy === null);
    const again = cli(root, "send", "-c", "general", "after the clear", "--json");
    check("send stores again once room is made", again.status === 0, shown(again));
    check("status no longer shows the store full", (cli(root, "status", "--json").env?.result?.store as { state?: string } | undefined)?.state !== "full");
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3g. A space over its cap stopped by the route its down refusal names to keep the history: the
  // manager ends on its own host's SIGTERM, so down needs no new credential, and the full store
  // refuses the delivery daemon's release, so its lease row stays.
  {
    const space = "fullkeep";
    const root = prepare(space);
    const up = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--max-file-store", "70000000", "--json");
    track(space);
    check("up with a 70 MB cap starts", up.status === 0, shown(up));
    const refused = await fillStore(root, space);
    check("rig: the broker refuses a publish once the store is over its cap", (refused as { code?: unknown } | undefined)?.code === 10023, String(refused));
    const before = await channelMessages(root, space, "general");
    const manager = pidOf(space, "stack-manager");
    if (manager !== null) process.kill(manager, "SIGTERM");
    check("rig: the manager exits on SIGTERM", manager !== null && await until(() => !alive(manager), 30_000), manager);
    const down = cli(root, "down", "--yes", "--json");
    check("down --yes stops the rest and keeps the delivery credential, as the full store refused the daemon's release",
      down.status === 0 && down.env?.result?.cleanup === "registration-removed-delivery-credential-kept", shown(down));
    const again = cli(root, "up", "--max-file-store", "134217728", "--json");
    track(space);
    check("up with a larger cap right after waits out that lease and starts every member", again.status === 0 && again.env?.outcome === "ok", shown(again));
    const after = await channelMessages(root, space, "general");
    check("the history is kept", typeof before === "number" && before > 0 && after === before, { before, after });
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3i. A space over its cap ends its delivery daemon. The lease key expires and the broker refuses
  // the create that would take it again, which says nothing of another daemon. The up that would
  // start the daemon again names the full store and the line the daemon logged.
  {
    const space = "fulllease";
    const root = prepare(space);
    const up = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--max-file-store", "70000000", "--json");
    track(space);
    check("up with a 70 MB cap starts", up.status === 0, shown(up));
    const store = readStackJournal(root)!.journal.broker!.storeDir;
    const refused = await fillStore(root, space);
    check("rig: the broker refuses a publish once the store is over its cap", (refused as { code?: unknown } | undefined)?.code === 10023, String(refused));
    check("the delivery daemon exits once its lease lapses on the full store", await until(() => gone(space, "stack-delivery"), 120_000));
    const logs = cli(root, "service", "logs", "stack-delivery", "--json");
    check("its log quotes the broker's refusal of the new lease and names no other daemon",
      /could not re-acquire it \(insufficient resources\); it serves only under its lease, so it exits/.test(logs.stdout) && !/taken shard/.test(logs.stdout), logs.stdout.slice(-1200));
    const plain = cli(root, "status", "--plain");
    check("status says the full store refuses the delivery lease", plain.stdout.includes("the full store refuses its lease"), plain.stdout);
    const managerPid = pidOf(space, "stack-manager");
    // Its Next names the route up names, which keeps the history behind a larger cap.
    const routes = plain.stdout.slice(plain.stdout.indexOf("\nNext\n") + 6).split("\n").slice(0, 3).map((line) => line.trim().split(/ {2,}/)[0] ?? "");
    const wanted = [`kill -TERM ${managerPid}`, "down --yes", "up --max-file-store <bytes>"];
    check("status's Next names kill -TERM to the manager, down --yes and up with a larger cap",
      managerPid !== null && routes.length === wanted.length && routes.every((route, i) => route.endsWith(wanted[i]!)), { routes, stdout: plain.stdout });
    const restart = cli(root, "up", "--json");
    check("up fails OPERATION_FAILED, exit 5, quoting the daemon's line and naming the full store, then only the SIGTERM and larger-cap route that keeps the history",
      restart.status === 5 && restart.env?.error?.code === "OPERATION_FAILED"
        && restart.env.error.message.includes("the last line it logged is: ✗ delivery: acquiring the lease for shard 0 failed: insufficient resources. Not binding.")
        && restart.env.error.message.includes(`the broker's JetStream store ${store} is full at its --max-file-store cap of 70000000 bytes, so it refuses every write`)
        && restart.env.error.remedy === `from ${root}, end the manager on this host with kill -TERM ${managerPid}, which stops its agents by its default policy, then run \`cotal down --yes\` and \`cotal up --max-file-store <bytes>\` with a larger cap; the store keeps its history`
        && managerPid !== null, shown(restart));
    check("history clear --yes makes room", cli(root, "history", "clear", "--yes", "--json").status === 0);
    const again = cli(root, "up", "--json");
    track(space);
    check("up then starts the delivery daemon", again.status === 0 && !gone(space, "stack-delivery"), shown(again));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3j. Damage the broker logged in a stored file since it started. The line is nats-server's own
  // warning, tagged with the running broker's pid and added to its log, so no store is damaged.
  {
    const space = "damagelog";
    const root = prepare(space);
    const up = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--json");
    track(space);
    check("up starts the stack", up.status === 0, shown(up));
    check("send stores one message", cli(root, "send", "-c", "general", "before the damage", "--json").status === 0);
    const log = (cli(root, "status", "--json").env?.result?.store as { log?: string } | undefined)?.log;
    const broker = pidOf(space, "stack-broker");
    const line = `Filestore [CHAT_${space}] indexCacheBuf corrupt record state in .cotal/nats/jetstream/A/streams/CHAT_${space}/msgs/1.blk: dlen 2147483193 slen 65451 index 2592 rl 2147483215 lbuf 5184`;
    if (log && broker !== null) appendFileSync(log, `[${broker}] 2026/10/25 01:28:58.973104 [WRN] ${line}\n`);
    const read = cli(root, "history", "general", "--json");
    const window = read.env?.result?.window as { read?: number } | undefined;
    check("history warns STORE_DAMAGE_LOGGED in the broker's words, and stays ok and complete with the message it holds",
      log !== undefined && broker !== null && read.status === 0 && read.env?.outcome === "ok" && (read.env as { completeness?: string }).completeness === "complete" && window?.read === 1
        && Boolean(read.env?.warnings?.find((warning) => warning.code === "STORE_DAMAGE_LOGGED")?.message?.includes(line)), shown(read));
    const again = cli(root, "up", "--json");
    check("up on the running stack warns the same", again.status === 0 && Boolean(again.env?.warnings?.find((warning) => warning.code === "STORE_DAMAGE_LOGGED")?.message?.includes(line)), shown(again));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3h. A store that stopped taking writes under a running broker. nats-server disables JetStream
  // after a write refused for permission, so the manager's stop cannot be recorded until the broker
  // restarts, and the way out ends the manager's process on its host. Root bypasses the mode.
  if (process.getuid?.() !== 0) {
    const space = "latched";
    const root = prepare(space);
    const up = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--json");
    track(space);
    check("up starts", up.status === 0, shown(up));
    check("a first message is stored", cli(root, "send", "-c", "general", "before the store stopped taking writes", "--json").status === 0);
    const storeDir = readStackJournal(root)!.journal.broker!.storeDir;
    const jetstream = join(storeDir, "jetstream");
    const stored = await channelMessages(root, space, "general");
    spawnSync("chmod", ["-R", "a-w", jetstream]);
    let refused: unknown;
    try { refused = await fillStore(root, space); } finally { spawnSync("chmod", ["-R", "u+w", jetstream]); }
    const store = cli(root, "status", "--json").env?.result?.store as { state?: string; cause?: string; jetStreamDisabled?: boolean } | undefined;
    check("rig: a write the store refused for permission made the broker disable JetStream",
      refused !== undefined && store?.state === "write-failed" && /permission denied$/.test(store.cause ?? "") && store.jetStreamDisabled === true, { refused: String(refused), store });
    const managerPid = pidOf(space, "stack-manager");
    const remedy = `end the manager on this host with kill -TERM ${managerPid}, which stops its agents by its default policy, then run \`cotal down\`; make ${storeDir} writable by this account again, as chmod -R u+w ${storeDir} does, then run \`cotal up\``;
    const plain = cli(root, "status", "--plain");
    check("status leads Next with the manager's SIGTERM, then down, and up once the store is writable again",
      /^Next\n +kill -TERM \d+ /m.test(plain.stdout) && plain.stdout.includes(`kill -TERM ${managerPid}`) && plain.stdout.includes(`First make ${storeDir} writable by this account again, as chmod -R u+w ${storeDir} does; then up starts the broker again with the history it kept`), plain.stdout);
    const preview = cli(root, "down", "--dry-run", "--json");
    check("down --dry-run predicts the refusal", preview.status === 0 && (preview.env?.result?.blockedBy as { code?: string } | null)?.code === "DEPENDENCY_UNAVAILABLE", shown(preview));
    const down = cli(root, "down", "--yes", "--json");
    check("down --yes refuses DEPENDENCY_UNAVAILABLE, exit 2, before any stop, naming the logged failure and the way out",
      down.status === 2 && down.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && /permission denied, and disabled JetStream until it restarts, so stopping the manager needs a credential whose issuance record the broker cannot store; no member was stopped$/.test(down.env.error.message ?? "")
        && down.env.error.remedy === remedy && managerPid !== null && alive(managerPid) && !gone(space, "stack-delivery"), shown(down));
    const stop = cli(root, "service", "stop", "stack-manager", "--space", space, "--yes", "--json");
    check("service stop stack-manager refuses the same way and the manager runs on",
      stop.status === 2 && stop.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && stop.env.error.remedy === remedy && managerPid !== null && alive(managerPid), shown(stop));
    const again = cli(root, "up", "--json");
    check("up refuses DEPENDENCY_UNAVAILABLE with the same way out", again.status === 2 && again.env?.error?.code === "DEPENDENCY_UNAVAILABLE" && again.env.error.remedy === remedy, shown(again));
    if (managerPid !== null) process.kill(managerPid, "SIGTERM");
    check("rig: the manager exits on SIGTERM", managerPid !== null && await until(() => !alive(managerPid), 30_000), managerPid);
    check("down --yes then stops the other members", cli(root, "down", "--yes", "--json").status === 0);
    const restarted = cli(root, "up", "--json");
    track(space);
    check("up then starts the stack with JetStream", restarted.status === 0, shown(restarted));
    const kept = await channelMessages(root, space, "general");
    check("every message stored before the failure is kept", stored !== undefined && stored >= 1 && kept !== undefined && kept >= stored, { stored, kept });
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3h2. A store write refused for size under the file-size limit the stack started with. nats-server
  // keeps JetStream enabled, so once the credential issuance stream cannot grow, the manager's stop
  // waits out its request deadline. down names the logged failure and the way out, not a bare timeout.
  {
    const space = "sizecapped";
    const root = prepare(space);
    // 400 blocks of 512 bytes leave room for every stream up creates. The largest holds the endpoint contracts, about
    // 250 blocks. Each ps below adds about 14 to the issuance stream.
    const limited = spawnSync("/bin/sh", ["-c", 'ulimit -f 400 && exec "$@"', "sh", process.execPath, "--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--json"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
    track(space);
    check(`${space}: up under ulimit -f 400 starts the stack`, limited.status === 0, { status: limited.status, stdout: limited.stdout.slice(0, 3000), stderr: limited.stderr.slice(-1500) });
    // Each ps takes a control credential whose issuance record the broker stores.
    let filled: Run | undefined;
    for (let i = 0; i < 80 && filled === undefined; i++) { const ps = cli(root, "ps", "--json"); if (ps.status !== 0) filled = ps; }
    const store = cli(root, "status", "--json").env?.result?.store as { state?: string; cause?: string; jetStreamDisabled?: boolean } | undefined;
    check("rig: the issuance stream reached the file-size limit and the broker kept JetStream enabled",
      filled !== undefined && store?.state === "write-failed" && store.jetStreamDisabled === false && (store.cause ?? "").includes(`KV_cotal_issued_${space}`) && /file too large$/.test(store.cause ?? ""),
      { filled: filled && shown(filled), store });
    const managerPid = pidOf(space, "stack-manager");
    const down = cli(root, "down", "--yes", "--json");
    const nativeDetail = down.env?.error?.cause?.detail;
    const timeout = nativeDetail === "timeout";
    check("down --yes refuses DEPENDENCY_UNAVAILABLE, exit 2, naming the failed issuance, logged cause and manager's SIGTERM, and stops nothing",
      down.status === 2 && down.env?.error?.code === "DEPENDENCY_UNAVAILABLE"
        && (timeout ? /^the manager's stop got no answer \(timeout\),/.test(down.env.error.message)
          : typeof nativeDetail === "string" && nativeDetail.includes(`KV_cotal_issued_${space}`) && /file too large$/.test(nativeDetail) && down.env.error.message.startsWith(`the manager's stop was refused (${nativeDetail}),`))
        && /and the broker logged a store write failure at .+: file too large; no member was stopped$/.test(down.env.error.message)
        && down.env.error.message.includes(`KV_cotal_issued_${space}`)
        && (down.env.error.remedy ?? "").startsWith(`end the manager on this host with kill -TERM ${managerPid}, which stops its agents by its default policy, then run \`cotal down\`; `)
        && managerPid !== null && alive(managerPid) && !gone(space, "stack-delivery") && !gone(space, "stack-broker"), shown(down));
    if (managerPid !== null && alive(managerPid)) process.kill(managerPid, "SIGTERM");
    check("rig: the manager exits on SIGTERM", managerPid !== null && await until(() => !alive(managerPid), 30_000), managerPid);
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes then stops the other members", stopped.status === 0 && gone(space, "stack-delivery") && gone(space, "stack-broker"), shown(stopped));
  }

  // 3h3. A file-size limit too small for the endpoint contracts, so the manager cannot store them and does not start.
  {
    const space = "sizeshort";
    const root = prepare(space);
    const short = spawnSync("/bin/sh", ["-c", 'ulimit -f 200 && exec "$@"', "sh", process.execPath, "--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--json"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
    track(space);
    const error = (JSON.parse(short.stdout) as { error?: { message?: string; remedy?: string } }).error;
    check("an up whose broker cannot store the contracts names the failed write, its cause and the way out",
      short.status === 4 && /; the broker logged a store write failure at \d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d: write .+: file too large\)/.test(error?.message ?? "")
        && (error?.remedy ?? "").startsWith(`from ${root}, run \`cotal down\`; fix what failed the write to `) && (error?.remedy ?? "").endsWith("file too large, then run `cotal up`"), { status: short.status, error });
    check("down --yes stops what it left", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3e. A journal removed after `down` dropped the registration, as the way out of a damaged one
  // says. The saved broker definition names the address; with none, a root that ran refuses.
  {
    const space = "unjournaled";
    const root = prepare(space);
    const server = `nats://127.0.0.1:${await freePort()}`;
    const first = cli(root, "up", "--server", server, "--no-manager", "--json");
    track(space);
    check("up --no-manager starts the stack to unjournal", first.status === 0, shown(first));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    const journalPath = join(root, ".cotal", "stack-controller.json");
    rmSync(journalPath);
    const recovered = cli(root, "up", "--no-manager", "--json");
    track(space);
    check("bare up with no journal or registration starts at the address its saved broker definition names, and warns STACK_ADDRESS_RECOVERED",
      recovered.status === 0 && readStackJournal(root)?.journal.server === server && Boolean(recovered.env?.warnings?.some((warning) => warning.code === "STACK_ADDRESS_RECOVERED")), shown(recovered));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    rmSync(journalPath);
    const records = join(home, "services", Buffer.from(space).toString("hex"));
    for (const row of serviceInstances(space, "stack-broker")) rmSync(join(records, "instances", `${Buffer.from(row.record.value.instanceId).toString("hex")}.json`));
    rmSync(join(records, "definitions", `${Buffer.from("stack-broker").toString("hex")}.json`));
    const startup = ["up", "--no-manager", "--json"];
    const refused = cli(root, ...startup);
    check("without a saved broker definition, up asks to add the original address to the same command",
      refused.status === 1 && refused.env?.error?.code === "USAGE_INVALID" && refused.env.error.remedy === "repeat the same startup command, adding `--server <url>` with the address it ran at" && !existsSync(journalPath), shown(refused));
    const named = cli(root, ...startup, "--server", server);
    track(space);
    check("the retry starts the broker at its original address without a manager", named.status === 0 && findMesh(space)?.server === server && runningPidOf(space, "stack-broker") !== null && gone(space, "stack-manager"), shown(named));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
  }

  for (const open of [false, true]) {
    const space = open ? "recover-open-store" : "recover-auth-store", root = prepare(space);
    const store = join(projects, `${space}-history`);
    mkdirSync(store, { mode: 0o700 });
    const first = cli(root, "up", ...(open ? ["--open"] : []), "--store-dir", store, "--server", `nats://127.0.0.1:${await freePort()}`, "--json");
    track(space);
    check(`custom store starts, open=${open}`, first.status === 0, shown(first));
    check("custom store stops before journal recovery", cli(root, "down", "--yes", "--json").status === 0);
    rmSync(join(root, ".cotal", "stack-controller.json"));
    const recovered = cli(root, "up", "--json");
    track(space);
    const journal = readStackJournal(root)?.journal;
    check(`saved definition recovery retains mode and store, open=${open}`, recovered.status === 0 && journal?.mode === (open ? "open" : "auth") && journal.broker?.storeDir === store && !existsSync(join(root, ".cotal", "nats")), shown(recovered));
    check("recovered custom stack stops", cli(root, "down", "--yes", "--json").status === 0);
  }

  // 3d. A project folder renamed while its stack runs.
  {
    const space = "renamed";
    const root = prepare(space);
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--json");
    track(space);
    check("up starts the stack", started.status === 0, shown(started));
    check("its broker configuration names the store relative to the root", readFileSync(join(root, ".cotal", "auth", "server.conf"), "utf8").includes(`jetstream { store_dir: ${JSON.stringify(join(".cotal", "nats"))}`));
    const moved = `${root}-renamed`;
    renameSync(root, moved);
    const send = cli(moved, "send", "--space", space, "-c", "general", "after the move", "--json");
    check("send from the renamed folder refuses CONFLICT, naming the move and the way back", send.status === 2 && send.env?.error?.code === "CONFLICT" && send.env.error.message.includes(`was started in ${root}`) && send.env.error.message.endsWith("so this folder was moved from there") && send.env.error.remedy === `move this folder back to ${root}, then run the command again there`, shown(send));
    const up = cli(moved, "up", "--json");
    check("up there refuses CONFLICT, saying the folder was moved", up.status === 2 && up.env?.error?.code === "CONFLICT" && up.env.error.message.includes(`recorded at ${root}, so this folder was moved from there`), shown(up));
    const running = cli(moved, "status", "--space", space, "--json"), bare = cli(moved, "status", "--json");
    const selected = running.env?.result?.selected as { code?: string; message?: string } | undefined, hints = (running.env?.result?.hints as string[] | undefined) ?? [];
    check("status --space there says the folder was moved and names the way back", selected?.code === "moved-folder" && Boolean(selected.message?.endsWith("so this folder was moved from there")) && hints.includes(`move this folder back to ${root}, then run the command again there`), { selected, hints });
    check("status there offers no clean store, which refuses in a moved folder", bare.status === 0 && !((bare.env?.result?.hints as string[] | undefined) ?? []).some((hint) => hint.includes("clean store")), bare.env?.result?.hints);
    // The stack's own clients create consumers within seconds; a broker that named its store by the
    // old absolute path created that path again for them.
    await sleep(10_000);
    check("the running broker did not create the old path again", !existsSync(root), existsSync(root) ? readdirSync(root, { recursive: true }) : []);
    renameSync(moved, root);
    check("after the move back, down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    // Stopped and moved again: every command offers moving back or adopting the new location.
    renameSync(root, moved);
    const pathWithoutCotal = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !resolveOnPath(join(resolve(moved, dir), "cotal"))).join(delimiter);
    const launcherDir = mkdtempSync(join(home, "launcher-"));
    writeFileSync(join(launcherDir, "cotal"), `#!/bin/sh\nexec ${shellPath(process.execPath)} --import ${shellPath(TSX_IMPORT)} ${shellPath(CLI)} "$@"\n`, { mode: 0o700 });
    const status = checkMovedStackRemedies(root, moved, space, pathWithoutCotal, "pnpm cotal");
    checkMovedStackRemedies(root, moved, space, `${launcherDir}${delimiter}${pathWithoutCotal}`, "cotal");
    renameSync(moved, root);
    // A copy keeps the journal too. Clean store refuses in both, so status does not offer it there.
    const copy = `${root}-copy`;
    spawnSync("cp", ["-a", root, copy]);
    const copyStatus = cli(copy, "status", "--space", space, "--json");
    rmSync(copy, { recursive: true, force: true });
    const offersNoReset = (r: Run) => {
      const result = r.env?.result as { folder?: { storedState?: boolean }; hints?: string[] } | undefined;
      return result?.folder?.storedState === false && Array.isArray(result.hints) && !result.hints.some((hint) => hint.includes("clean store"));
    };
    check("status in the moved folder and in a copy offers no clean store for the stack's store", offersNoReset(status) && offersNoReset(copyStatus), { moved: shown(status), copy: shown(copyStatus) });
  }

  // 3g. A store folder belongs to one space. The shared pair an earlier release allowed is made here
  // by copying a stopped broker's account tree into another space's recorded store.
  {
    const shared = join(storeDirs, "shared");
    const owner = "storeowner", other = "storeother", late = "storelate";
    const ownerRoot = prepare(owner), otherRoot = prepare(other), lateRoot = prepare(late);
    const first = cli(ownerRoot, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--store-dir", shared, "--json");
    track(owner);
    check("up --store-dir starts on a folder no other space uses", first.status === 0, shown(first));
    check("down --yes stops it", cli(ownerRoot, "down", "--yes", "--json").status === 0);
    const refused = cli(lateRoot, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--store-dir", shared, "--json");
    check("a first up --store-dir on that folder refuses CONFLICT, exit 2, naming the space, its root and its streams, and writes no journal",
      refused.status === 2 && refused.env?.error?.code === "CONFLICT" && refused.env.error.message.includes(`is the store of space ${owner} at ${ownerRoot} (streams CHAT_${owner}, DM_${owner}, TASK_${owner})`) && !existsSync(join(lateRoot, ".cotal", "stack-controller.json")), shown(refused));
    const second = cli(otherRoot, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--json");
    track(other);
    check("another space starts on its own store", second.status === 0, shown(second));
    check("down --yes stops it", cli(otherRoot, "down", "--yes", "--json").status === 0);
    const accounts = join(otherRoot, ".cotal", "nats", "jetstream");
    for (const account of readdirSync(accounts)) spawnSync("cp", ["-a", join(accounts, account), join(shared, "jetstream", account)]);
    const tenants = `space ${other} (streams CHAT_${other}, DM_${other}, TASK_${other})`;
    const warned = cli(ownerRoot, "up", "--no-manager", "--json");
    track(owner);
    const sharedWarning = warned.env?.warnings?.find((warning) => warning.code === "STORE_SHARED");
    check("bare up on its recorded store, which holds another space's streams, starts and warns STORE_SHARED, naming them",
      warned.status === 0 && Boolean(sharedWarning?.message?.startsWith(`the store ${shared} also belongs to ${tenants}; a store folder belongs to one space`)), shown(warned));
    check("down --yes stops it", cli(ownerRoot, "down", "--yes", "--json").status === 0);
    const handRemoval = `once neither does, stop both with \`cotal down\` and remove ${shared} by hand`;
    const preview = cli(ownerRoot, "reset", "store", owner, "--dry-run", "--json");
    const verdict = preview.env?.result?.applyVerdict as { offered?: boolean; code?: string; reason?: string; remedy?: string } | undefined;
    check("reset store --dry-run does not offer it: CONFLICT, naming the other space's streams and the hand removal",
      preview.status === 0 && verdict?.offered === false && verdict.code === "CONFLICT" && Boolean(verdict.reason?.includes(`also belongs to ${tenants}`) && verdict.remedy?.endsWith(handRemoval)), shown(preview));
    const removals = [cli(ownerRoot, "reset", "store", owner, "--yes", "--json"), cli(ownerRoot, "reset", "space", owner, "--dry-run", "--json"), cli(ownerRoot, "reset", "space", owner, "--yes", "--json")];
    check("reset store --yes, reset space --dry-run and reset space --yes refuse CONFLICT, exit 2, with the hand removal",
      removals.every((run) => run.status === 2 && run.env?.error?.code === "CONFLICT" && run.env.error.message.includes(`also belongs to ${tenants}`) && Boolean(run.env.error.remedy?.endsWith(handRemoval))), removals.map(shown));
    const cleaned = [cli(ownerRoot, "clean", "store", "--dry-run", "--store-dir", shared), cli(ownerRoot, "clean", "store", "--force", "--store-dir", shared)];
    check("clean store and its dry run refuse CONFLICT, exit 2, naming the other space",
      cleaned.every((run) => run.status === 2 && run.stderr.includes(`also belongs to ${tenants}`)), cleaned.map(shown));
    check("both spaces' account trees are still in the folder", readdirSync(join(shared, "jetstream")).length === 2, readdirSync(shared, { recursive: true }));
    rmSync(shared, { recursive: true, force: true });
    const missing = cli(ownerRoot, "up", "--no-manager", "--json");
    track(owner);
    check("with its recorded store removed by hand, bare up starts it empty and warns STORE_MISSING",
      missing.status === 0 && Boolean(missing.env?.warnings?.some((warning) => warning.code === "STORE_MISSING" && warning.message === `the recorded store ${shared} is missing, so the broker opens a new empty store there and this space's history starts empty`)), shown(missing));
    check("down --yes stops it", cli(ownerRoot, "down", "--yes", "--json").status === 0);
  }

  // 3b. A first up refused at a port another program holds pins nothing.
  {
    const space = "heldfirst";
    const root = prepare(space);
    const holder = createServer();
    const port = await listenOn(holder, await freePort());
    const refused = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    track(space);
    check("a first up at a port another program holds refuses CONFLICT, exit 2, naming the address and bind error", refused.status === 2 && refused.env?.error?.code === "CONFLICT" && refused.env.error.message.includes(`127.0.0.1:${port}`) && refused.env.error.message.includes("address already in use"), shown(refused));
    check("the refusal says the stack started no member", Boolean(refused.env?.error?.message.startsWith("the controller stack started no member (broker: ")) && !refused.env?.error?.message.includes("started members were kept"), shown(refused));
    const retry = /\bcotal up --server nats:\/\/127\.0\.0\.1:(\d+) --no-manager --json`/.exec(refused.env?.error?.remedy ?? "");
    check("its next step keeps the options with another port, or stops that program", !!retry && Number(retry[1]) !== port && refused.env?.error?.remedy?.includes(`stop the process listening on 127.0.0.1:${port}`) === true, shown(refused));
    const status = cli(root, "status", "--space", space, "--json");
    const selected = status.env?.result?.selected as { code?: string; message?: string } | undefined;
    const hints = (status.env?.result?.hints as string[] | undefined) ?? [];
    const statusRetry = /`--server nats:\/\/127\.0\.0\.1:(\d+)` and all other options unchanged/.exec(hints.join("\n"));
    check("status keeps the prepared verdict and names how to free or change the refused first-start address",
      status.status === 0 && selected?.code === "not-started" && selected.message?.includes(`"${space}" is prepared but not started; another process holds that address 127.0.0.1:${port}`) === true && !!statusRetry && Number(statusRetry[1]) !== port && hints.some((hint) => hint.includes(`stop the process listening on 127.0.0.1:${port}, then repeat your original startup command from the same folder`)) && !hints.some((hint) => /`(?:pnpm )?cotal up\b/.test(hint)), shown(status));
    const bareRetry = cli(root, "up", "--no-manager", "--json");
    check("retrying without a server override refuses at the same address", bareRetry.status === 2 && bareRetry.env?.error?.code === "CONFLICT" && bareRetry.env.error.message.includes(`127.0.0.1:${port}`), shown(bareRetry));
    check("no broker instance was recorded", serviceInstances(space, "stack-broker").length === 0, serviceInstances(space, "stack-broker").map((row) => row.record.value.state));
    const nothing = cli(root, "down", "--yes", "--json");
    check("down --yes there stops nothing and exits 0", nothing.status === 0 && nothing.env?.outcome === "no-op", shown(nothing));
    // Nor a mode: the refused up asked for static auth, and the next one may ask for an open stack.
    const moved = cli(root, "up", "--server", `nats://127.0.0.1:${statusRetry?.[1] ?? await freePort()}`, "--open", "--no-manager", "--json");
    track(space);
    check("the next up starts at another address while the program still holds the first", moved.status === 0, shown(moved));
    check("and in the open mode it asked for, which the refused up did not pin", moved.env?.result !== undefined && JSON.stringify(moved.env.result).includes('"mode":"open"'), shown(moved));
    check("down --yes stops it", cli(root, "down", "--yes", "--json").status === 0);
    await new Promise<void>((done) => holder.close(() => done()));
  }

  // 3k. The websocket port `up` chose is free when it is chosen, but nothing holds it until the broker
  //     binds it. A process that binds it first, as one on a busy host can, takes it from the broker.
  {
    const configOf = (root: string) => join(root, ".cotal", "auth", "server.conf");
    const wsPortIn = (config: string) => Number(/^websocket \{\n  host: .+\n  port: (\d+)$/m.exec(readFileSync(config, "utf8"))?.[1]);
    const holders: ReturnType<typeof createServer>[] = [];
    // Bind the websocket port each broker configuration `up` writes at `root` names, once it is
    // written: only the first one, or every one.
    const takeWebsocketPorts = (root: string, every: boolean) => {
      const config = configOf(root), before = statSync(config, { throwIfNoEntry: false })?.mtimeMs;
      const taken: number[] = [];
      const timer = setInterval(() => {
        let port: number;
        try { if (statSync(config).mtimeMs === before) return; port = wsPortIn(config); } catch { return; }
        if (!port || taken.includes(port)) return;
        taken.push(port);
        const holder = createServer();
        holders.push(holder);
        holder.on("error", () => { /* the broker bound it first; holder.listening stays false */ });
        holder.listen(port, "127.0.0.1");
        if (!every) clearInterval(timer);
      }, 1);
      return { taken, stop: () => clearInterval(timer) };
    };
    // A first up whose websocket port another process takes starts on a new one, which the manager is given.
    const takenOnce = async (space: string, ...args: string[]) => {
      const root = prepare(space);
      const once = takeWebsocketPorts(root, false);
      const started = await cliAsync(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, ...args, "--json");
      once.stop();
      track(space);
      const listed = (started.env?.result?.listeners as { name: string; port: unknown }[] | undefined)?.find((listener) => listener.name === "websocket")?.port;
      const managerLaunch = serviceDefinitionStore(space).read("stack-manager")?.record.value.launch;
      const holder = holders.at(-1);
      check(`${space}: up starts the stack when another process took the websocket port it chose first, on a newly chosen port the manager is given`,
        started.status === 0 && started.env?.outcome === "ok" && once.taken.length === 1 && holder?.listening === true && typeof listed === "number" && listed !== once.taken[0]
          && wsPortIn(configOf(root)) === listed && managerLaunch?.type === "adapter" && managerLaunch.options["ws-port"] === listed,
        { up: shown(started), taken: once.taken, holding: holder?.listening, listed, manager: managerLaunch });
      check(`${space}: down --yes stops it`, cli(root, "down", "--yes", "--json").status === 0);
      return root;
    };
    const root = await takenOnce("wstaken");
    // With --log-file the broker logs the failed bind there instead of in its startup log.
    const logFile = join(storeDirs, "wstakenlog-broker.log");
    await takenOnce("wstakenlog", "--log-file", logFile);
    check("wstakenlog: the broker's own log names the bind the taken port failed", readFileSync(logFile, "utf8").includes("[FTL] Unable to listen for websocket connections: "));
    const every = takeWebsocketPorts(root, true);
    const failed = await cliAsync(root, "up", "--json");
    every.stop();
    track("wstaken");
    check("a process that takes every websocket port up chooses fails the up after four relaunches, which the failure names",
      failed.status !== 0 && failed.env?.error?.code === "OPERATION_FAILED" && every.taken.length === 5 && holders.every((holder) => holder.listening)
        && failed.env.error.message.includes(`Unable to listen for websocket connections: listen tcp 127.0.0.1:${every.taken[4]}: bind: address already in use`)
        && failed.env.error.message.endsWith("; the broker was launched again on 4 other websocket ports and nothing else was retried"),
      { up: shown(failed), taken: every.taken });
    check("no broker runs after it", gone("wstaken", "stack-broker"));
    check("down --yes there exits 0", cli(root, "down", "--yes", "--json").status === 0);
    await Promise.all(holders.map((holder) => new Promise<void>((done) => holder.close(() => done()))));
  }

  // 4. An orphan manager, member names and the delivery-aware marker (B2-01, B2-03, B2-07, B2-08).
  {
    process.umask(0o002);
    const space = "orphan";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    check("up starts the stack with its manager", started.status === 0, shown(started));
    const marker = canonicalLocalProcessPath(MANAGER_DELIVERY_AWARE_MARKER, { root, space });
    check("the delivery-aware marker is 0600 under umask 0002", (statSync(marker).mode & 0o777) === 0o600, (statSync(marker).mode & 0o777).toString(8));
    check("the marker is a regular file, not a link", lstatSync(marker).isFile(), lstatSync(marker).isSymbolicLink());

    // Several names in one down resolve each preset name to its member, whichever comes first.
    const setPreview = cli(root, "down", "delivery", "manager", "--space", space, "--dry-run", "--json");
    const previewMembers = (setPreview.env?.target?.members ?? []) as { name: string; requested?: string }[];
    check("down delivery manager --dry-run previews stack-delivery and stack-manager, each with its requested name",
      setPreview.status === 0 && setPreview.env?.result?.kind === "service-set-stop-preview"
        && JSON.stringify(previewMembers.map((member) => [member.name, member.requested])) === JSON.stringify([["stack-delivery", "delivery"], ["stack-manager", "manager"]]), shown(setPreview));
    const setManager = runningPidOf(space, "stack-manager"), setDelivery = runningPidOf(space, "stack-delivery");
    const otherRoot = join(projects, "settle");
    const brokerNext = (output: string) => `a set of names never stops the broker; to preview stopping the whole stack, run \`cotal down --dry-run --space=${space}${output}\` in ${realpathSync(root)}`;
    const unknown = cli(otherRoot, "down", "stack-manager", "nats", "--space", space, "--yes", "--json");
    check("a broker name refuses the whole set and offers a preview in the selected space's project",
      unknown.status === 2 && unknown.env?.error?.code === "TARGET_NOT_FOUND" && unknown.env.target?.name === "nats"
        && unknown.env.error.message === `nats matches no service a set of names can stop in space ${space}; no service was stopped`
        && unknown.env.error.remedy === brokerNext(" --json")
        && setManager !== null && alive(setManager) && setDelivery !== null && alive(setDelivery), shown(unknown));
    // broker and stack-broker reach the saved stack-broker, and refuse as nats does wherever they stand.
    for (const set of [["delivery", "broker", "--dry-run"], ["manager", "broker", "--yes"], ["delivery", "stack-broker", "--yes"], ["manager", "stack-broker", "--dry-run"], ["broker", "delivery", "--yes"]]) {
      const name = set.find((word) => word.endsWith("broker"))!;
      const named = cli(root, "down", ...set, "--space", space, "--json");
      check(`down ${set.join(" ")} --json refuses as nats does, with its code and whole-stack preview`,
        named.status === 2 && named.env?.error?.code === "TARGET_NOT_FOUND" && named.env.target?.name === name
          && named.env.error.message === `${name} matches no service a set of names can stop in space ${space}; no service was stopped`
          && named.env.error.remedy === brokerNext(" --json")
          && setManager !== null && alive(setManager) && setDelivery !== null && alive(setDelivery), shown(named));
    }
    const plainBroker = cli(root, "down", "delivery", "stack-broker", "--space", space, "--yes");
    const plainText = `${plainBroker.stdout}${plainBroker.stderr}`;
    check("the text refusal names the same code and preview, with no stop policy wording",
      plainBroker.status === 2 && plainText.includes(`stack-broker matches no service a set of names can stop in space ${space}; no service was stopped`)
        && plainText.includes("TARGET_NOT_FOUND") && plainText.includes(brokerNext("")) && !plainText.includes("kernel-exit") && !plainText.includes("UNSUPPORTED"), plainText);
    const previewArgs = /`cotal (down --dry-run [^`]+)`/.exec(unknown.env?.error?.remedy ?? "")?.[1];
    const whole = previewArgs ? cli(root, ...execWords(previewArgs)) : undefined;
    check("the printed preview reaches the requested stack and leaves its members running", whole?.status === 0 && whole.env?.target?.space === space && setManager !== null && alive(setManager) && setDelivery !== null && alive(setDelivery), whole && shown(whole));
    const alias = cli(otherRoot, "down", "nats", "--space", space, "--dry-run", "--json");
    const memberArgs = /`cotal (down stack-broker --dry-run [^`]+)`/.exec(alias.env?.error?.remedy ?? "")?.[1];
    const memberPlan = memberArgs ? cli(otherRoot, ...execWords(memberArgs)) : undefined;
    check("a refused member preview suggests only the selected broker preview",
      alias.status === 2 && !alias.env?.error?.remedy?.includes("`cotal down`") && memberPlan?.status === 0
        && memberPlan.env?.result?.kind === "service-operation-preview" && memberPlan.env.target?.space === space
        && memberPlan.env.target.name === "stack-broker" && setManager !== null && alive(setManager), shown(alias));
    for (const names of [["web"], ["nosuch"], ["manager", "nosuch"]]) {
      const missing = cli(names[0] === "web" ? root : otherRoot, "down", ...names, "--space", space, "--dry-run", "--json");
      check(`missing ${names.join(" ")} preview stays a scoped inventory read`, missing.status === 2
        && missing.env?.error?.code === "TARGET_NOT_FOUND" && missing.env.target?.space === space
        && missing.env?.error?.remedy === `list this space's saved definitions with \`cotal service --space ${space} --json\``, shown(missing));
    }
    const unknownOne = cli(otherRoot, "down", "nosuch", "--space", space, "--yes", "--json");
    const unknownSet = cli(otherRoot, "down", "delivery", "nosuch", "--space", space, "--yes", "--json");
    const remedy = unknownSet.env?.error?.remedy;
    check("a missing name refuses the whole set and names the same scoped inventory as single named down",
      unknownSet.status === 2 && unknownSet.env?.error?.code === "TARGET_NOT_FOUND" && unknownSet.env.target?.space === space && unknownSet.env.target.name === "nosuch"
        && unknownSet.env.error.message === `nosuch matches no saved definition or preset in space ${space}; no service was stopped`
        && remedy === `list this space's saved definitions with \`cotal service --space ${space}\`` && remedy === unknownOne.env?.error?.remedy
        && setManager !== null && alive(setManager) && setDelivery !== null && alive(setDelivery), { set: shown(unknownSet), one: shown(unknownOne) });
    const plainSet = cli(otherRoot, "down", "delivery", "nosuch", "--space", space, "--yes", "--plain");
    const remedyArgs = /list this space's saved definitions with `(?:pnpm )?cotal ([^`]+)`/.exec(plainSet.stderr)?.[1];
    const scopedInventory = remedyArgs ? cli(otherRoot, ...execWords(remedyArgs), "--json") : undefined;
    check("running the printed inventory command from another project opens the refused set's space",
      plainSet.status === 2 && plainSet.stderr.includes("TARGET_NOT_FOUND") && remedyArgs === `service --space ${space}`
        && scopedInventory?.status === 0 && scopedInventory.env?.target?.space === space, { plain: shown(plainSet), inventory: scopedInventory?.env?.target });
    const setStop = cli(root, "down", "manager", "delivery", "--space", space, "--yes", "--json");
    const stopMembers = (setStop.env?.target?.members ?? []) as { name: string; requested?: string }[];
    check("down manager delivery --yes stops stack-manager and stack-delivery, and its target keeps each requested name",
      setStop.status === 0 && setStop.env?.outcome === "ok" && setStop.env.result?.kind === "service-set-stop"
        && JSON.stringify(stopMembers.map((member) => [member.name, member.requested])) === JSON.stringify([["stack-manager", "manager"], ["stack-delivery", "delivery"]])
        && gone(space, "stack-manager") && gone(space, "stack-delivery"), shown(setStop));
    const setRestarted = cli(root, "up", "--json");
    const restartedPids = ["stack-manager", "stack-delivery"].map((definition) => runningPidOf(space, definition));
    for (const pid of restartedPids) if (pid !== null) owned.add(pid);
    check("up starts both again", setRestarted.status === 0 && restartedPids.every((pid) => pid !== null), shown(setRestarted));

    // A named stop resolves the selected space, and an earlier section's stopped space stays selected.
    // `manager` is a preset name, so it reaches the stack's own member through the service stop.
    const firstManager = runningPidOf(space, "stack-manager");
    const presetName = cli(root, "down", "manager", "--space", space, "--yes", "--json");
    check("down manager on a controller stack stops stack-manager through the service stop and names it",
      presetName.status === 0 && presetName.env?.outcome === "ok" && presetName.env.result?.kind === "service-stop" && presetName.env.target?.requested === "manager" && presetName.env.target?.name === "stack-manager"
        && gone(space, "stack-manager") && firstManager !== null && await until(() => !alive(firstManager), 10_000), shown(presetName));
    // The stack's own start brings the manager back; the stopped record stays beside the new one.
    const restarted = cli(root, "up", "--json");
    let manager = serviceInstances(space, "stack-manager").find((row) => observeServiceProcess(row.record.value) === "running")?.record.value.process?.pid ?? null;
    if (manager !== null) owned.add(manager);
    const states = Object.fromEntries(((restarted.env?.result?.members ?? []) as { role: string; state: string }[]).map((member) => [member.role, member.state]));
    check("up then starts the manager again and reuses the broker and delivery",
      restarted.status === 0 && states.manager === "started" && states.broker === "reused" && states.delivery === "reused" && manager !== null && manager !== firstManager, { states, ...shown(restarted) });
    const brokerFirst = cli(root, "down", "stack-broker", "--space", space, "--yes", "--json");
    check("the broker stop refusal names its stack dependants", brokerFirst.status === 2 && brokerFirst.env?.error?.code === "LIFECYCLE_BLOCKED" && brokerFirst.env.error.message.includes("stack-manager") && !brokerFirst.env.error.message.includes("legacy"), shown(brokerFirst));

    let broker = pidOf(space, "stack-broker");
    // A managed seat's shell dials the broker with its own credential first. The seat context is set
    // by hand, with a credential from another root of this suite that this broker does not trust.
    const uid = mintLifecycleUid();
    const seatCreds = agentLifecycleSecretFilePaths(root, space, "settle-seat", uid).creds;
    const foreign = roots.find((other) => other !== root);
    const foreignCreds = foreign ? readdirSync(join(foreign, ".cotal"), { recursive: true, encoding: "utf8" }).find((path) => path.endsWith(".creds")) : undefined;
    check("another root of this suite holds a credential the seat can present", foreign !== undefined && foreignCreds !== undefined, roots);
    mkdirSync(dirname(seatCreds), { recursive: true, mode: 0o700 });
    if (foreign && foreignCreds) copyFileSync(join(foreign, ".cotal", foreignCreds), seatCreds);
    const seat = { ...env, COTAL_NAME: "settle-seat", COTAL_ID: "settle-seat", COTAL_LIFECYCLE_UID: uid, COTAL_SPACE: space, COTAL_ACCEPTED_TOKEN: "settle-token" };
    const rejected = cliAs(seat, root, "down", "--yes", "--json");
    check("a live broker's refusal of a managed seat's credential is kept, not reported as a registry mismatch, and nothing stops", rejected.status !== 0 && rejected.env?.error?.message === "Authorization Violation" && broker !== null && alive(broker) && manager !== null && alive(manager), shown(rejected));
    // Up and an unconfirmed down leave the suspended broker alone; a confirmed down resumes it.
    if (broker !== null) process.kill(broker, "SIGSTOP");
    const hungAt = Date.now();
    const hung = cli(root, "down", "--json");
    const hungMs = Date.now() - hungAt;
    // Up refuses the same way, before it writes the journal or records the broker's readiness again.
    const readyAt = () => serviceInstances(space, "stack-broker")[0]?.record.value.adapterReadiness?.observedAt;
    const readyBefore = readyAt(), journalBefore = readStackJournal(root)?.sha256;
    const upAt = Date.now();
    const upHung = cli(root, "up", "--json");
    const upMs = Date.now() - upAt;
    const readyAfter = readyAt(), journalAfter = readStackJournal(root)?.sha256;
    check("up with a suspended broker refuses within 10s naming its pid and kill -CONT, and records nothing",
      upMs < 10_000 && upHung.status === 2 && upHung.env?.error?.code === "TARGET_UNAVAILABLE" && Boolean(upHung.env.error.message.includes(`pid ${broker}`))
        && ["cotal", "pnpm cotal"].some((prefix) => upHung.env?.error?.remedy === `resume it with kill -CONT ${broker} and run \`${prefix} up\` again`) && readyBefore !== undefined && readyAfter === readyBefore && journalAfter === journalBefore,
      { upMs, readyBefore, readyAfter, journalChanged: journalAfter !== journalBefore, ...shown(upHung) });
    check("unconfirmed down with a suspended broker refuses within 10s, before any read through it", hungMs < 10_000, { hungMs });
    check("unconfirmed down leaves its broker suspended and its manager running", hung.status === 1 && broker !== null && processStopped(broker) && manager !== null && alive(manager), shown(hung));
    const resumed = cli(root, "down", "--yes", "--json");
    check("confirmed down resumes its suspended broker and stops the manager before the broker",
      resumed.status === 0 && resumed.env?.outcome === "ok" && broker !== null && !alive(broker) && manager !== null && !alive(manager)
        && gone(space, "stack-delivery") && serviceInstances(space, "stack-broker")[0]?.record.value.kernelStop?.observation === "exact-process-exit", shown(resumed));
    const resumedStart = cli(root, "up", "--json");
    track(space);
    broker = runningPidOf(space, "stack-broker");
    manager = runningPidOf(space, "stack-manager");
    check("up starts the stack again for the dead-broker refusal", resumedStart.status === 0 && broker !== null && manager !== null, shown(resumedStart));
    if (broker !== null) process.kill(broker, "SIGKILL");
    await until(() => gone(space, "stack-broker"), 10_000);
    const blocked = cli(root, "down", "--yes", "--with-agents", "--json");
    const recovery = blocked.env?.error?.remedy ?? "";
    check("down with a dead broker keeps the space, agent policy, confirmation and format in its recovery", blocked.status === 2 && recovery.includes(`cotal up --space ${space} --json\``) && recovery.includes(`cotal down --with-agents --yes --space ${space} --json\``) && manager !== null && alive(manager), shown(blocked));
    const seatBlocked = cliAs(seat, root, "down", "--yes", "--json");
    check("a managed seat's down with a dead broker refuses the same way, not as a raw dial error", seatBlocked.status === 2 && Boolean(seatBlocked.env?.error?.remedy?.includes(`cotal up --space ${space}`)) && manager !== null && alive(manager), shown(seatBlocked));
    rmSync(seatCreds, { force: true });
    const repaired = cli(root, "up", "--json");
    track(space);
    check("up restarts the broker while the manager keeps running", repaired.status === 0 && manager !== null && alive(manager), shown(repaired));
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes then stops the manager and the broker", stopped.status === 0 && await until(() => manager === null || !alive(manager), 30_000), shown(stopped));

    // After a clean down the stopped stack is a reset target, so the identity scope check runs.
    const auth = join(root, ".cotal", "auth");
    chmodSync(auth, 0o775);
    const widened = cli(root, "reset", "space", space, "--dry-run", "--json");
    check("reset space --dry-run names a group-writable path and its repair", widened.status === 2 && widened.env?.error?.code === "CONFLICT" && Boolean(widened.env.error.message.includes(auth)) && Boolean(widened.env.error.remedy?.includes(`chmod go-w ${auth}`)), shown(widened));
    chmodSync(auth, 0o700);
    const preview = cli(root, "reset", "space", space, "--dry-run", "--json");
    check("reset space --dry-run succeeds once the path is owner-only", preview.status === 0, shown(preview));

    const again = cli(root, "up", "--json");
    track(space);
    check("bare up starts the stack again", again.status === 0, shown(again));
    const deliveryBefore = runningPidOf(space, "stack-delivery");
    if (deliveryBefore !== null) process.kill(deliveryBefore, "SIGKILL");
    const deliveryGone = deliveryBefore !== null && await until(() => gone(space, "stack-delivery"), 10_000);
    // Read the final row after the daemon cannot renew it and before killing its broker.
    const deadLease = await shardZero(root, space);
    check("the crashed delivery daemon left its ready lease", deliveryGone && deadLease?.own === true && deadLease.ready, { deliveryBefore, deadLease });
    const members = ["stack-broker", "stack-manager"].map((definition) => runningPidOf(space, definition));
    for (const pid of members) if (pid !== null) process.kill(pid, "SIGKILL");
    await until(() => members.every((pid) => pid === null || !alive(pid)), 10_000);
    const settled = cli(root, "down", "--yes", "--json");
    check("down --yes records every crashed member as stopped and exits 0", settled.status === 0 && ["ok", "no-op"].includes(settled.env?.outcome ?? ""), shown(settled));
    // That down recorded every crashed member as already stopped, so the reset, which removes the
    // store rather than keeps it, is offered without a restart.
    const afterCrash = cli(root, "reset", "store", space, "--dry-run", "--json");
    const verdict = afterCrash.env?.result?.applyVerdict as { offered?: boolean; remedy?: string | null } | undefined;
    check("reset store --dry-run after crashes and down --yes offers the apply", afterCrash.status === 0 && verdict?.offered === true, shown(afterCrash));
    // A reset that finds the root's maintenance lock held, as by an `up` started at the same time,
    // names the holder's pid as whole-stack commands do, and removes nothing.
    const held = acquireMaintenanceLock(root);
    try {
      for (const verb of ["store", "space"]) {
        const raced = cli(root, "reset", verb, space, "--yes", "--json");
        check(`reset ${verb} refuses a held maintenance lock by its holder's pid`, raced.status === 2 && raced.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(raced.env.error.message.includes(`(pid ${process.pid})`)) && raced.env.target?.holderPid === process.pid, shown(raced));
      }
    } finally { releaseMaintenanceLock(held); }
    const stillOffered = cli(root, "reset", "store", space, "--dry-run", "--json");
    check("...and those refusals removed nothing", stillOffered.status === 0 && (stillOffered.env?.result?.applyVerdict as { offered?: boolean } | undefined)?.offered === true, shown(stillOffered));
    // That down kept the killed daemon's credential. The lease can expire during the reset checks
    // or broker startup. In either case the replacement must acquire shard 0 after its expiry.
    check("down --yes after a delivery crash keeps the delivery credential", settled.env?.result?.cleanup === "registration-removed-delivery-credential-kept", settled.env?.result?.cleanup);
    const recovered = cli(root, "up");
    track(space);
    const delivery = runningPidOf(space, "stack-delivery");
    const replacementLease = recovered.status === 0 ? await shardZero(root, space) : undefined;
    check("up after the crash and down starts a different delivery daemon that acquires the expired shard", recovered.status === 0 && delivery !== null && delivery !== deliveryBefore && deadLease?.own === true
      && replacementLease?.own === true && replacementLease.ready && replacementLease.holder !== deadLease.holder
      && replacementLease.acquiredAt !== undefined && replacementLease.acquiredAt >= deadLease.expiresAt, { ...shown(recovered), delivery, deliveryBefore, deadLease, replacementLease });
    const recoveredDown = cli(root, "down", "--yes", "--json");
    check("down --yes stops the recovered stack and removes the credential", recoveredDown.status === 0 && recoveredDown.env?.result?.cleanup === "delivery-credential-and-registration-removed", shown(recoveredDown));
  }

  // 5. A native manager stop that was submitted and never confirmed (B2-1). The manager is frozen
  //    the moment its stop request file appears, before it acts on the signal that follows, so no
  //    terminal receipt can come. It is killed after the checks made while it runs.
  {
    const space = "unconfirmed";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    check("up starts the stack whose manager stop is left unconfirmed", started.status === 0, shown(started));
    const manager = serviceInstances(space, "stack-manager")[0];
    const pid = manager?.record.value.process?.pid ?? null;
    const states = serviceInstanceStore(space).directory();
    let frozen = false;
    const watcher = states && pid !== null ? watch(states, (_event, name) => {
      if (frozen || !String(name ?? "").endsWith(".stop.json")) return;
      frozen = true;
      try { process.kill(pid, "SIGSTOP"); } catch { /* the checks below report it */ }
    }) : undefined;
    const first = await cliAsync(root, "down", "--yes", "--json");
    watcher?.close();
    check("the manager was frozen once its stop request was published", frozen && pid !== null && alive(pid), { frozen, pid });
    check("the first down reports the manager stop unknown", first.status !== 0 && first.env?.outcome === "unknown" && first.env.error?.code === "OPERATION_UNKNOWN", shown(first));
    let request: string | undefined;
    try { request = manager && states ? readServiceStopRequest({ space, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, stateDirectory: states })?.requestId : undefined; } catch { request = undefined; }
    const record = () => serviceInstances(space, "stack-manager").map((row) => ({ instanceId: row.name, state: row.record.value.state, requestId: row.record.value.requestId }));
    const held = () => { const rows = record(); return request !== undefined && rows.length === 1 && rows[0]!.instanceId === manager?.name && rows[0]!.state === "stopping" && rows[0]!.requestId === request; };
    check("the manager record stays stopping under its published request", held(), { request, record: record() });
    // Each refusal names the instance and the request, and its remedy is the exact status command.
    const names = (run: Run) => run.status === 2 && run.env?.error?.code === "LIFECYCLE_BLOCKED" && run.env.target?.instanceId === manager?.name && run.env.target?.requestId === request && Boolean(run.env.error.remedy?.includes(`cotal service status stack-manager --instance ${manager?.name} --space ${space}`));
    const delivery = pidOf(space, "stack-delivery"), broker = pidOf(space, "stack-broker");
    const whileRunning = cli(root, "down", "--yes", "--json");
    check("while the frozen manager runs, down refuses naming its instance and request", names(whileRunning) && pid !== null && alive(pid) && held(), shown(whileRunning));
    // A public start on the live retained instance refuses before any readiness probe or record write.
    const serviceStart = cli(root, "service", "start", "stack-manager", "--space", space, "--json");
    check("while the frozen manager runs, service start refuses the controller member and leaves its retained stop unchanged", serviceStart.status === 2 && serviceStart.env?.outcome === "refused" && serviceStart.env.error?.code === "LIFECYCLE_BLOCKED" && serviceStart.env.error.message === "stack-manager is a member of this space's controller stack, and a start of it by itself does not register the space; nothing was started" && serviceStart.env.error.remedy === `start the stack with \`cotal up --root ${realpathSync(root)} --space ${space}\`` && pid !== null && alive(pid) && held(), { ...shown(serviceStart), target: serviceStart.env?.target, record: record() });
    const abandonLive = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--json");
    check("while the frozen manager runs, down --abandon-stop refuses and abandons nothing", abandonLive.status === 2 && abandonLive.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(abandonLive.env.error.message.includes("still runs")) && pid !== null && alive(pid) && held(), shown(abandonLive));
    if (pid !== null) process.kill(pid, "SIGKILL");
    await until(() => gone(space, "stack-manager"), 10_000);
    const afterExit = cli(root, "down", "--yes", "--json");
    check("after the manager exits, down still refuses naming its instance and request", names(afterExit) && held(), shown(afterExit));
    check("its remedy names the abandon command for that request", Boolean(afterExit.env?.error?.remedy?.includes(`cotal down --abandon-stop ${request} --yes`)), shown(afterExit));
    check("no member was stopped and no registration was removed", delivery !== null && alive(delivery) && broker !== null && alive(broker) && findMesh(space) !== undefined, { delivery, broker, registered: findMesh(space) !== undefined });
    const restart = cli(root, "up", "--json");
    check("after the manager exits, up refuses the same way and launches no manager", names(restart) && held(), shown(restart));
    const unacknowledged = cli(root, "down", "--abandon-stop", request ?? "none", "--json");
    check("down --abandon-stop without --yes is a usage error, exit 1, and abandons nothing", unacknowledged.status === 1 && unacknowledged.env?.error?.code === "USAGE_INVALID" && held(), shown(unacknowledged));
    const another = cli(root, "down", "--abandon-stop", randomUUID(), "--yes", "--json");
    check("down --abandon-stop naming another request refuses TARGET_NOT_FOUND and abandons nothing", another.status === 2 && another.env?.error?.code === "TARGET_NOT_FOUND" && held() && alive(delivery!) && alive(broker!), shown(another));
    const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
    const markerHeld = () => { try { return lstatSync(marker).isFile(); } catch { return false; } };
    const abandoned = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--json");
    const after = serviceInstances(space, "stack-manager")[0]?.record.value;
    const requestGone = states !== undefined && !readdirSync(states).some((name) => name.endsWith(".stop.json"));
    const warned = abandoned.env?.warnings?.find((warning) => warning.code === "STOP_ABANDONED");
    check("down --abandon-stop abandons the request, records the manager failed with a warning and stops the stack", abandoned.status === 0 && abandoned.env?.outcome === "ok" && warned?.target?.requestId === request && !markerHeld() && requestGone && after?.state === "failed" && gone(space, "stack-delivery") && gone(space, "stack-broker") && findMesh(space) === undefined, { ...shown(abandoned), warned, marker: markerHeld(), requestGone, state: after?.state });
    const again = cli(root, "up", "--json");
    const relaunched = pidOf(space, "stack-manager");
    check("up then starts the stack with a new manager", again.status === 0 && again.env?.outcome === "ok" && relaunched !== null && relaunched !== pid && alive(relaunched), { ...shown(again), relaunched });
    const stopped = cli(root, "down", "--yes", "--json");
    check("and down stops it", stopped.status === 0 && stopped.env?.outcome === "ok" && gone(space, "stack-manager") && findMesh(space) === undefined, shown(stopped));
  }
  {
    // The unconfirmed stop is a --with-agents one, so it also armed the manager's shutdown intent.
    const space = "unconfirmedagents";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const manager = serviceInstances(space, "stack-manager")[0];
    const pid = manager?.record.value.process?.pid ?? null;
    const states = serviceInstanceStore(space).directory();
    const hook = join(home, "freeze-unconfirmedagents-manager.cjs");
    const frozenMarker = join(home, "unconfirmedagents-manager-frozen");
    let first: Run;
    let frozen = false;
    if (pid !== null) {
      writeFreezeBeforeSigtermHook(hook, frozenMarker, pid);
      const downEnv: NodeJS.ProcessEnv = {
        ...env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ""}--require ${JSON.stringify(hook)}`,
      };
      try {
        first = cliAs(downEnv, root, "down", "--with-agents", "--yes", "--json");
        frozen = existsSync(frozenMarker);
      } finally {
        rmSync(hook, { force: true });
        rmSync(frozenMarker, { force: true });
      }
    } else {
      first = cli(root, "down", "--with-agents", "--yes", "--json");
    }
    const intent = canonicalLocalProcessPath(MANAGER_SHUTDOWN_INTENT, { root, space });
    const armed = () => { try { return lstatSync(intent).isFile(); } catch { return false; } };
    if (pid !== null) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error: unknown) {
        if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
    await until(() => gone(space, "stack-manager"), 10_000);
    const stopContext = manager && states
      ? { space, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, stateDirectory: states }
      : undefined;
    let stopRequest: NativeServiceStopRequest | undefined;
    try { stopRequest = stopContext ? readServiceStopRequest(stopContext) : undefined; } catch { stopRequest = undefined; }
    const request = stopRequest?.requestId;
    const receipts = stopContext ? readStopReceiptPhases(stopContext, stopRequest) : [];
    const isArmed = armed();
    const detail = { up: shown(started), frozen, first: shown(first), request, receipts, armed: isArmed };
    if (!frozen || receipts.includes("accepted")) {
      check(`${space}: setup missed: the manager was not held before the --with-agents stop reached it`, false, detail);
    } else {
      check(
        `${space}: the unconfirmed --with-agents stop leaves its shutdown intent armed after the manager exits`,
        started.status === 0 && frozen && first.env?.outcome === "unknown" && request !== undefined && isArmed,
        detail,
      );
    }
    const abandoned = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--json");
    check(`${space}: down --abandon-stop removes that intent with the request and stops the stack`, abandoned.status === 0 && abandoned.env?.outcome === "ok" && !armed() && gone(space, "stack-broker") && findMesh(space) === undefined, { ...shown(abandoned), armed: armed() });
    const again = cli(root, "up", "--json");
    const stopped = cli(root, "down", "--yes", "--json");
    check(`${space}: up starts a new manager, and down stops it with no earlier intent in the way`, again.status === 0 && stopped.status === 0 && stopped.env?.outcome === "ok" && gone(space, "stack-manager"), { up: shown(again), down: shown(stopped) });
  }

  // The same down must see completion when the manager exits between the receipt read and PID check.
  for (const releaseOn of ["accepted", "failed"]) {
    if (process.platform !== "linux") break;
    const space = `stopreceiptwindow${releaseOn}`;
    const root = prepare(space);
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--json");
    track(space);
    const manager = serviceInstances(space, "stack-manager")[0];
    const pid = manager?.record.value.process?.pid;
    const states = serviceInstanceStore(space).directory();
    check(`${space}: up records a running manager`, started.status === 0 && pid !== undefined && states !== undefined, shown(started));
    if (manager && pid !== undefined && states !== undefined) {
      const hook = join(home, "hold-stop-reader.cjs");
      const crossed = join(home, `stop-reader-crossed-${releaseOn}`);
      // Only the down process loads this hook. It returns real I/O results without changing the
      // manager's receipts, stop policy or PID verdict. Resume after either a missing accepted
      // receipt or the two missing terminal receipts.
      writeFileSync(hook, `
        const fs = require("node:fs");
        const { syncBuiltinESMExports } = require("node:module");
        const pid = ${pid};
        const kill = process.kill.bind(process);
        const open = fs.openSync;
        const word = new Int32Array(new SharedArrayBuffer(4));
        function waitFor(ready) {
          const deadline = Date.now() + 20000;
          while (!ready()) {
            if (Date.now() >= deadline) throw new Error("manager stop race barrier timed out");
            Atomics.wait(word, 0, 0, 5);
          }
        }
        let paused = false;
        let missingCompletion;
        process.kill = function (target, signal) {
          if (target === pid && signal === "SIGTERM" && !paused) {
            kill(pid, "SIGSTOP");
            paused = true;
            waitFor(() => {
              const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
              return stat[stat.lastIndexOf(")") + 2] === "T";
            });
          }
          return kill(target, signal);
        };
        process.on("exit", () => { if (paused) try { kill(pid, "SIGCONT"); } catch {} });
        fs.openSync = function (path, ...args) {
          try { return open(path, ...args); }
          catch (error) {
            if (paused && error.code === "ENOENT" && typeof path === "string" && path.startsWith(${JSON.stringify(states + "/")})) {
              if (path.endsWith(".completed.json")) missingCompletion = path;
              const releaseOn = ${JSON.stringify(releaseOn)};
              if (releaseOn === "accepted" && path.endsWith(".accepted.json") ||
                  releaseOn === "failed" && missingCompletion && path === missingCompletion.replace(/\\.completed\\.json$/, ".failed.json")) {
                const completion = path.replace(/\\.(accepted|failed)\\.json$/, ".completed.json");
                kill(pid, "SIGCONT");
                paused = false;
                waitFor(() => {
                  try { kill(pid, 0); return false; } catch (probe) { if (probe.code === "ESRCH") return true; throw probe; }
                });
                if (fs.existsSync(completion)) fs.writeFileSync(${JSON.stringify(crossed)}, "");
              }
            }
            throw error;
          }
        };
        syncBuiltinESMExports();
      `);
      const first = cliAs({ ...env, NODE_OPTIONS: `--require ${JSON.stringify(hook)}` }, root, "down", "--yes", "--json");
      const request = readServiceStopRequest({ space, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, stateDirectory: states });
      const stopped = serviceInstances(space, "stack-manager")[0]?.record.value;
      check(`${space}: first down confirms the manager's returned stop after the receipt-read race and stops delivery and broker`,
        existsSync(crossed) && first.status === 0 && first.env?.outcome === "ok" && request !== undefined &&
        stopped?.state === "stopped" && stopped.nativeStop?.requestId === request.requestId && stopped.nativeStop.nativeStop === "returned" &&
        !alive(pid) && gone(space, "stack-delivery") && gone(space, "stack-broker"), { crossed: existsSync(crossed), first: shown(first), stopped: stopped?.nativeStop });
    }
  }

  // 7. A native manager stop the manager completes after `down` stopped waiting for it. It is frozen
  //    once its accepted receipt appears, past the first down's wait, then resumed.
  const lateReceipt = async (space: string, freezeOn: ".accepted.json" | ".stop.json") => {
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const manager = serviceInstances(space, "stack-manager")[0];
    const pid = manager?.record.value.process?.pid ?? null;
    const states = serviceInstanceStore(space).directory();
    let frozen = false;
    const watcher = states && pid !== null ? watch(states, (_event, name) => {
      if (frozen || !String(name ?? "").endsWith(freezeOn)) return;
      frozen = true;
      try { process.kill(pid, "SIGSTOP"); } catch { /* the checks below report it */ }
    }) : undefined;
    const first = await cliAsync(root, "down", "--yes", "--json");
    watcher?.close();
    let request: string | undefined;
    try { request = manager && states ? readServiceStopRequest({ space, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, stateDirectory: states })?.requestId : undefined; } catch { request = undefined; }
    const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
    const markerHeld = () => { try { return lstatSync(marker).isFile(); } catch { return false; } };
    check(`${space}: the first down reports the manager stop unknown and keeps its reservation`, started.status === 0 && frozen && first.env?.outcome === "unknown" && first.env.error?.code === "OPERATION_UNKNOWN" && request !== undefined && markerHeld(), { up: shown(started), frozen, first: shown(first), request, marker: markerHeld() });
    if (pid !== null) process.kill(pid, "SIGCONT");
    const receipt = (phase: string) => states !== undefined && readdirSync(states).some((name) => name.endsWith(`.${phase}.json`));
    if (freezeOn === ".accepted.json") {
      // A resumed manager's stop has taken over 30 s while another stack suite ran alongside.
      const exitedLate = pid !== null && await until(() => !alive(pid), 90_000);
      check(`${space}: the resumed manager records its stop completed and exits`, exitedLate && receipt("completed"), { exitedLate, completed: receipt("completed") });
    } else {
      const refused = await until(() => receipt("refused"), 30_000);
      check(`${space}: the resumed manager refuses the request its exited down published and keeps running`, refused && !receipt("accepted") && pid !== null && alive(pid), { refused, accepted: receipt("accepted"), alive: pid !== null && alive(pid) });
    }
    const settled = (row = serviceInstances(space, "stack-manager").find((entry) => entry.name === manager?.name)) => row?.record.value.state === "stopped" && row.record.value.nativeStop?.requestId === request && row.record.value.nativeStop?.nativeStop === "returned";
    return { root, pid, markerHeld, settled };
  };
  {
    const { root, markerHeld, settled } = await lateReceipt("latedown", ".accepted.json");
    const recovered = cli(root, "down", "--yes", "--json");
    check("bare down settles the late-completed manager stop from its receipt and stops the rest of the stack", recovered.status === 0 && recovered.env?.outcome === "ok" && settled() && !markerHeld() && gone("latedown", "stack-delivery") && gone("latedown", "stack-broker") && findMesh("latedown") === undefined, { ...shown(recovered), settled: settled(), marker: markerHeld() });
  }
  {
    const { root, pid, markerHeld } = await lateReceipt("lateup", ".accepted.json");
    const recovered = cli(root, "up", "--json");
    track("lateup");
    // The up relaunches the settled instance, so its record is running again; the settlement shows
    // as the earlier operation settled, the released reservation and a manager under a new pid.
    const relaunched = pidOf("lateup", "stack-manager");
    check("bare up settles the late-completed manager stop from its receipt and starts a manager", recovered.status === 0 && recovered.env?.outcome === "ok" && Boolean(recovered.env.warnings?.some((warning) => warning.code === "OPERATION_SETTLED")) && !markerHeld() && relaunched !== null && relaunched !== pid && alive(relaunched), { ...shown(recovered), warnings: recovered.env?.warnings, marker: markerHeld(), relaunched, pid });
    const stopped = cli(root, "down", "--yes", "--json");
    check("down then stops the relaunched manager under a new reservation", stopped.status === 0 && stopped.env?.outcome === "ok" && gone("lateup", "stack-manager") && !markerHeld(), shown(stopped));
  }
  {
    const { root, pid, markerHeld } = await lateReceipt("laterefused", ".stop.json");
    const states = serviceInstanceStore("laterefused").directory();
    const requestGone = () => states !== undefined && !readdirSync(states).some((name) => name.endsWith(".stop.json"));
    const reused = cli(root, "up", "--json");
    const row = serviceInstances("laterefused", "stack-manager")[0]?.record.value;
    check("bare up settles the refused manager stop, removes its request and reuses the running manager", reused.status === 0 && ["ok", "no-op"].includes(reused.env?.outcome ?? "") && !markerHeld() && requestGone() && row?.state === "running" && row.process?.pid === pid && pid !== null && alive(pid), { ...shown(reused), marker: markerHeld(), requestGone: requestGone(), state: row?.state, pid: row?.process?.pid, frozenPid: pid });
    const stopped = cli(root, "down", "--yes", "--json");
    check("down then stops that manager and the rest of the stack", stopped.status === 0 && stopped.env?.outcome === "ok" && gone("laterefused", "stack-manager") && !markerHeld() && findMesh("laterefused") === undefined, shown(stopped));
  }

  // 6. A redefinition cut off before its replacement's readiness is recorded (B2-2). After a clean up
  //    and down, an up with --max-sessions changes the manager definition, so it retires the stopped
  //    manager instance with the old definition and launches a replacement. Once the replacement's
  //    process is pinned it is frozen, so its readiness cannot be recorded, and the up is killed; the
  //    replacement then resumes and serves with nothing recording it.
  {
    const space = "sessionceiling", root = prepare(space);
    const first = cli(root, "up", "--open", "--server", `nats://127.0.0.1:${await freePort()}`, "--max-sessions", "8", "--json");
    track(space);
    check("the open controller manager starts at eight sessions", first.status === 0, shown(first));
    const manager = serviceInstances(space, "stack-manager")[0];
    for (const requested of [12, 4]) {
      const journal = readStackJournal(root)?.sha256;
      const definition = serviceDefinitionStore(space).read("stack-manager");
      const registration = JSON.stringify(findMesh(space));
      const changed = cli(root, "up", "--max-sessions", String(requested), "--json");
      check(`a live ceiling change from eight to ${requested} refuses with its actual value and stop/start remedy`,
        changed.status === 2 && changed.env?.outcome === "refused" && changed.env.error?.code === "LIFECYCLE_BLOCKED" &&
        changed.env.error.message.includes("uses --max-sessions 8") && changed.env.error.remedy === `stop the stack with \`cotal down --yes\`, then run \`cotal up --max-sessions ${requested}\``, shown(changed));
      check("the refused ceiling leaves the journal, saved definition, instance and registration unchanged",
        readStackJournal(root)?.sha256 === journal && serviceDefinitionStore(space).read("stack-manager")?.record.revision === definition?.record.revision &&
        serviceInstances(space, "stack-manager")[0]?.record.revision === manager?.record.revision && JSON.stringify(findMesh(space)) === registration &&
        manager?.record.value.process !== undefined && alive(manager.record.value.process.pid));
    }
    for (const args of [[], ["--max-sessions", "8"]]) {
      const same = cli(root, "up", ...args, "--json");
      check("a bare or matching ceiling refresh reuses the same manager", same.status === 0 && same.env?.outcome === "no-op" && serviceInstances(space, "stack-manager")[0]?.name === manager?.name, shown(same));
    }
    const down = cli(root, "down", "--yes", "--json");
    const changed = cli(root, "up", "--max-sessions", "4", "--json");
    track(space);
    const launch = serviceDefinitionStore(space).read("stack-manager")?.record.value.launch;
    check("after the requested stop, a lower ceiling applies to the replacement definition and registration", down.status === 0 && changed.status === 0 && launch?.type === "adapter" && launch.options["max-sessions"] === 4 && findMesh(space)?.maxSessions === 4, { down: shown(down), up: shown(changed) });
    const stopped = cli(root, "down", "--yes", "--json");
    check("the session-ceiling stack stops cleanly", stopped.status === 0 && gone(space, "stack-manager"), shown(stopped));
  }
  const interruptRedefinition = async (space: string): Promise<{ root: string; replacement?: string }> => {
    const root = prepare(space);
    const port = await freePort();
    const first = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const retired = serviceInstances(space, "stack-manager")[0]?.name;
    if (space === "redefdown") {
      const same = cli(root, "up", "--max-sessions", "64", "--json");
      check("an explicit default ceiling reuses a manager started without the flag", same.status === 0 && same.env?.outcome === "no-op" && serviceInstances(space, "stack-manager")[0]?.name === retired, shown(same));
      const changed = cli(root, "up", "--max-sessions", "32", "--json");
      check("changing an implicit default ceiling refuses naming 64", changed.status === 2 && changed.env?.error?.code === "LIFECYCLE_BLOCKED" && changed.env.error.message.includes("uses --max-sessions 64"), shown(changed));
    }
    const clean = cli(root, "down", "--yes", "--json");
    check(`${space}: a clean up and down leave the manager instance a redefinition retires`, first.status === 0 && clean.status === 0 && retired !== undefined, { up: shown(first), down: shown(clean) });
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--max-sessions", "32", "--json"], { cwd: root, env, stdio: "ignore" });
    const launched = () => { try { return serviceInstances(space, "stack-manager").find((row) => row.name !== retired && row.record.value.process !== undefined); } catch { return undefined; } };
    const pinned = await until(() => launched() !== undefined, 120_000);
    const replacement = launched();
    const pid = replacement?.record.value.process?.pid;
    if (pid !== undefined) process.kill(pid, "SIGSTOP");
    track(space);
    const journal = readStackJournal(root)?.journal, row = journal?.members.find((member) => member.role === "manager");
    check(`${space}: the up is killed after the redefinition and before the replacement's readiness is recorded`, pinned && child.exitCode === null && journal?.operation.kind === "up" && journal.operation.phase === "applying" && row !== undefined && row.instanceId !== replacement?.name, { pinned, exitCode: child.exitCode, operation: journal?.operation, manager: row });
    child.kill("SIGKILL");
    await exited(child);
    if (pid !== undefined) process.kill(pid, "SIGCONT");
    // Asked in its own space: an unqualified ps resolves the registry's selected space, which an
    // earlier section can leave pointing at another stack.
    const last: { ps?: Run } = {};
    const serving = await until(() => { last.ps = cli(root, "ps", "--space", space, "--json"); return last.ps.status === 0 && last.ps.env?.target?.space === space; }, 60_000);
    check(`${space}: the resumed replacement manager serves`, serving, { replacement: replacement?.name, ps: last.ps && { ...shown(last.ps), target: last.ps.env?.target, managers: last.ps.env?.result?.managers } });
    return { root, replacement: replacement?.name };
  };
  {
    const { root, replacement } = await interruptRedefinition("redefdown");
    const recovered = cli(root, "down", "--yes", "--json");
    const row = readStackJournal(root)?.journal.members.find((member) => member.role === "manager");
    check("bare down after the interrupted redefinition adopts the journaled replacement and stops it", recovered.status === 0 && recovered.env?.outcome === "ok" && Boolean(recovered.env.warnings?.some((warning) => warning.code === "OPERATION_SETTLED")) && row?.instanceId === replacement && row?.state === "stopped" && gone("redefdown", "stack-manager"), shown(recovered));
  }
  {
    const { root, replacement } = await interruptRedefinition("redefup");
    const recovered = cli(root, "up", "--json");
    track("redefup");
    const journal = readStackJournal(root)?.journal, row = journal?.members.find((member) => member.role === "manager");
    const notice = recovered.env?.warnings?.find((warning) => warning.code === "OPERATION_SETTLED")?.message ?? "";
    check("its notice says the earlier up was interrupted with every member running, not that it failed", /^the earlier up \S+ was interrupted before it recorded an outcome; every member is running \(broker, delivery, manager\)$/.test(notice), recovered.env?.warnings);
    check("bare up after the interrupted redefinition adopts the journaled replacement and reuses it", recovered.status === 0 && row?.instanceId === replacement && row?.state === "reused" && journal?.operation.phase === "completed" && serviceInstances("redefup", "stack-manager").length === 1, shown(recovered));
    const stopped = cli(root, "down", "--yes", "--json");
    check("down then stops the recovered stack", stopped.status === 0 && gone("redefup", "stack-manager"), shown(stopped));
    // The session ceiling stays with the manager's saved definition, so a bare up does not drop it.
    const again = cli(root, "up", "--json");
    track("redefup");
    const launch = serviceDefinitionStore("redefup").read("stack-manager")?.record.value.launch;
    check("a bare up after down keeps the --max-sessions 32 an earlier up set, in the definition and the registration",
      again.status === 0 && launch?.type === "adapter" && launch.options["max-sessions"] === 32 && findMesh("redefup")?.maxSessions === 32 &&
        serviceInstances("redefup", "stack-manager").some((row) => observeServiceProcess(row.record.value) === "running"),
      { ...shown(again), options: launch?.type === "adapter" ? launch.options : undefined, registered: findMesh("redefup")?.maxSessions });
    const last = cli(root, "down", "--yes", "--json");
    check("down stops it again", last.status === 0 && gone("redefup", "stack-manager"), shown(last));
  }

  // 8. An upgrade: this release controls member records an earlier release wrote under another
  // declaration of each built-in adapter.
  {
    const root = prepare("upgraded");
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track("upgraded");
    const pinEarlier = () => {
      let pinned = 0;
      for (const row of serviceInstances("upgraded")) {
        const adapter = row.record.value.adapter;
        if (!adapter) continue;
        serviceInstanceStore("upgraded").commit(row.name, row, { ...row.record.value, adapter: { ...adapter, version: "0.0.1", declarationSha256: "0".repeat(64) } });
        pinned++;
      }
      return pinned;
    };
    check("upgraded: every running member's record now pins an earlier release and declaration", started.status === 0 && pinEarlier() >= 3, shown(started));
    const logs = cli(root, "service", "logs", "stack-broker");
    check("service logs reads the broker such a record pins", logs.status === 0, shown(logs));
    const stopped = cli(root, "down", "--yes", "--json");
    check("down stops a running stack whose member records an earlier release wrote", stopped.status === 0 && gone("upgraded", "stack-manager") && gone("upgraded", "stack-broker"), shown(stopped));
    check("upgraded: the stopped members' records pin an earlier release again", pinEarlier() >= 3, serviceInstances("upgraded").map((row) => row.record.value.adapter?.version));
    const restarted = cli(root, "up", "--json");
    track("upgraded");
    check("up starts that stopped stack again", restarted.status === 0 && serviceInstances("upgraded", "stack-manager").some((row) => observeServiceProcess(row.record.value) === "running"), shown(restarted));
    const final = cli(root, "down", "--yes", "--json");
    check("a later down stops it", final.status === 0 && gone("upgraded", "stack-manager"), shown(final));
  }

  // 9. A down killed mid-stop, once the named member's record reads `stopping`.
  const killDownAt = async (root: string, space: string, definition: string): Promise<string | undefined> => {
    const broker = definition === "stack-broker";
    const childEnv = broker ? { ...env, COTAL_SMOKE_HOLD_AFTER_BROKER_SIGNAL: "1" } : env;
    assertSmokeSandboxDown(anchors.get(root), ["down", "--yes", "--json"], { cwd: root, env: childEnv });
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "down", "--yes", "--json"], { cwd: root, env: childEnv, stdio: "ignore" });
    // A read that meets down's own write of the record refuses CONFLICT; the poll takes that as not yet.
    const read = () => {
      try { return serviceInstances(space, definition)[0]?.record.value; }
      catch (error) { if (isCommandFailure(error) && error.code === "CONFLICT") return undefined; throw error; }
    };
    let request: string | undefined;
    if (broker) {
      // Wait for the real stop signal to take effect while down is held before it records the exit.
      await until(() => {
        const seen = read();
        if (seen?.state === "stopping" && observeServiceProcess(seen) === "gone") request = seen.requestId;
        return request !== undefined || child.exitCode !== null || child.signalCode !== null;
      }, 120_000);
    } else {
      const end = Date.now() + 120_000;
      let seen = read();
      while (Date.now() < end && child.exitCode === null && seen?.state !== "stopping") { await sleep(2); seen = read(); }
      request = seen?.state === "stopping" ? seen.requestId : undefined;
    }
    child.kill("SIGKILL");
    await exited(child);
    return child.signalCode === "SIGKILL" ? request : undefined;
  };
  {
    const space = "killedbroker";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    check(`${space}: up starts the stack`, started.status === 0, shown(started));
    const request = await killDownAt(root, space, "stack-broker");
    check(`${space}: the killed down left the broker stopping under its request, with its process gone`, request !== undefined && serviceInstances(space, "stack-broker")[0]?.record.value.state === "stopping" && gone(space, "stack-broker"), { request });
    const status = cli(root, "status", "--space", space, "--json");
    const block = (status.env?.result?.folder as { stackBlock?: { definition?: string; reason?: string; route?: { kind?: string; requestId?: string } } | null } | undefined)?.stackBlock;
    check(`${space}: status names the broker as what keeps up and down from settling, with that request to abandon`, (status.status === 0 || status.status === 4) && block?.definition === "stack-broker" && block.route?.kind === "abandon" && block.route.requestId === request && Boolean(block.reason?.includes("process is gone")), { ...shown(status), block });
    const refused = cli(root, "down", "--yes", "--json");
    check(`${space}: the next down refuses and names the abandon command for that request`, refused.status === 2 && refused.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(refused.env.error.remedy?.includes(`cotal down --abandon-stop ${request} --yes`)), shown(refused));
    const abandoned = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--json");
    const warned = abandoned.env?.warnings?.find((warning) => warning.code === "STOP_ABANDONED");
    check(`${space}: down --abandon-stop records the broker failed with a warning`, abandoned.status === 0 && warned?.target?.requestId === request && serviceInstances(space, "stack-broker")[0]?.record.value.state === "failed", { ...shown(abandoned), warned });
    const restarted = cli(root, "up", "--json");
    track(space);
    const final = cli(root, "down", "--yes", "--json");
    check(`${space}: up then down cycle the stack`, restarted.status === 0 && final.status === 0 && gone(space, "stack-broker") && gone(space, "stack-manager"), { up: shown(restarted), down: shown(final) });
  }
  {
    const space = "killedmanager";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    check(`${space}: up starts the stack`, started.status === 0, shown(started));
    const manager = serviceInstances(space, "stack-manager")[0], states = serviceInstanceStore(space).directory();
    const request = await killDownAt(root, space, "stack-manager");
    let published: boolean;
    try { published = manager !== undefined && states !== undefined && readServiceStopRequest({ space, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, stateDirectory: states }) !== undefined; } catch { published = true; }
    check(`${space}: the killed down left the manager stopping with no request published`, request !== undefined && !published && serviceInstances(space, "stack-manager")[0]?.record.value.state === "stopping", { request, published });
    const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
    const stopped = cli(root, "down", "--yes", "--json");
    let reserved = true;
    try { lstatSync(marker); } catch { reserved = false; }
    check(`${space}: the next bare down stops the stack and releases that down's reservation`, stopped.status === 0 && gone(space, "stack-manager") && gone(space, "stack-broker") && !reserved, { ...shown(stopped), reserved });
    const restarted = cli(root, "up", "--json");
    track(space);
    const final = cli(root, "down", "--yes", "--json");
    check(`${space}: up then down cycle the stack`, restarted.status === 0 && final.status === 0 && gone(space, "stack-manager"), { up: shown(restarted), down: shown(final) });
  }
  {
    const space = "killeddelivery";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    check(`${space}: up starts the stack`, started.status === 0, shown(started));
    const request = await killDownAt(root, space, "stack-delivery");
    // The record reads `stopping` before the down signals delivery, so the killed down may not have
    // signalled it yet. Its process ends here, as that signal would end it.
    const delivery = pidOf(space, "stack-delivery");
    if (delivery !== null && alive(delivery)) process.kill(delivery, "SIGTERM");
    await until(() => gone(space, "stack-delivery"), 10_000);
    const status = cli(root, "status");
    const responder = status.stdout.split("\n").find((line) => line.includes("Delivery responder:")) ?? "";
    const next = status.stdout.slice(status.stdout.indexOf("\nNext\n") + 6).split("\n")[0] ?? "";
    check(`${space}: status leads Next with abandoning delivery's stop, and its delivery row names the block instead of up`,
      request !== undefined && status.stdout.includes("Stack blocked · ") && next.includes(`down --abandon-stop ${request} --yes`) && responder.includes("NOT BOUND") && !responder.includes("start it with") && (responder.includes("refuses until the stack block is cleared") || responder.includes("DEAD daemon")),
      { request, next, responder, stdout: status.stdout.slice(-3000) });
    const operation = readStackJournal(root)?.journal.operation.id;
    const blocked = status.stdout.split("\n").find((line) => line.includes("Stack blocked · ")) ?? "";
    check(`${space}: its blocked line labels the stop request Next names, and the operation it also names`,
      request !== undefined && operation !== undefined && operation !== request && blocked.includes(`with stop request ${request} `) && blocked.includes(`(operation ${operation})`), { request, operation, blocked });
    const unconfirmed = cli(root, "down", "--abandon-stop", operation ?? "none", "--plain");
    check(`${space}: without --yes, down --abandon-stop with the operation ID refuses TARGET_NOT_FOUND the same way, before it asks for --yes`,
      unconfirmed.status === 2 && unconfirmed.stderr.includes("TARGET_NOT_FOUND") && unconfirmed.stderr.includes(`stack-delivery retains stop request ${request};`) && unconfirmed.stderr.includes(`cotal down --abandon-stop ${request} --yes`) && !unconfirmed.stderr.includes("needs --yes") && serviceInstances(space, "stack-delivery")[0]?.record.value.state === "stopping", { ...shown(unconfirmed), operation });
    const wrong = cli(root, "down", "--abandon-stop", operation ?? "none", "--yes", "--plain");
    check(`${space}: down --abandon-stop with the operation ID refuses TARGET_NOT_FOUND, naming the stop request and its command, and abandons nothing`,
      wrong.status === 2 && wrong.stderr.includes("TARGET_NOT_FOUND") && wrong.stderr.includes(`stack-delivery retains stop request ${request};`) && wrong.stderr.includes(`cotal down --abandon-stop ${request} --yes`) && serviceInstances(space, "stack-delivery")[0]?.record.value.state === "stopping", { ...shown(wrong), operation });
    check(`${space}: that refusal's fields label the operation ID as the ID it was given, not as the original request`,
      operation !== undefined && new RegExp(`Given ID: +${operation}\n`).test(wrong.stderr) && !wrong.stderr.includes("Original request"), { ...shown(wrong), operation });
    const wrongJson = cli(root, "down", "--abandon-stop", operation ?? "none", "--yes", "--json");
    check(`${space}: under --json that refusal still carries the given ID as target.requestId`,
      wrongJson.status === 2 && wrongJson.env?.error?.code === "TARGET_NOT_FOUND" && operation !== undefined && wrongJson.env.target?.requestId === operation && serviceInstances(space, "stack-delivery")[0]?.record.value.state === "stopping", { ...shown(wrongJson), target: wrongJson.env?.target, operation });
    const abandoned = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--json");
    const final = cli(root, "down", "--yes", "--json");
    check(`${space}: abandoning that stop lets down stop the stack`, abandoned.status === 0 && final.status === 0 && gone(space, "stack-broker") && gone(space, "stack-manager"), { abandoned: shown(abandoned), final: shown(final) });
    const again = cli(root, "down", "--abandon-stop", request ?? "none", "--yes", "--plain");
    const againNext = again.stderr.includes("\nNext\n") ? again.stderr.slice(again.stderr.indexOf("\nNext\n") + 6) : "";
    check(`${space}: abandoning that stop again once the stack stopped refuses TARGET_NOT_FOUND, says no member retains a stop request, and names cotal up with no placeholder`,
      again.status === 2 && again.stderr.includes("TARGET_NOT_FOUND") && again.stderr.includes("no member of this stack retains a stop request; nothing was abandoned") && againNext.includes("`cotal up`") && !again.stderr.includes("<definition>") && !again.stderr.includes("<id>"), shown(again));
  }

  // 10. A repeated down --with-agents.
  {
    const space = "repeatreap";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const reaped = cli(root, "down", "--with-agents", "--yes", "--json");
    const again = cli(root, "down", "--with-agents", "--yes", "--json");
    check(`${space}: a repeat of a completed down --with-agents is a no-op, exit 0`, started.status === 0 && reaped.status === 0 && again.status === 0 && again.env?.outcome === "no-op", { up: shown(started), first: shown(reaped), again: shown(again) });
    const restarted = cli(root, "up", "--json");
    track(space);
    const spared = cli(root, "down", "--yes", "--json");
    const refused = cli(root, "down", "--with-agents", "--yes", "--json");
    check(`${space}: after a down without --with-agents it still refuses LIFECYCLE_BLOCKED`, restarted.status === 0 && spared.status === 0 && refused.status === 2 && refused.env?.error?.code === "LIFECYCLE_BLOCKED", { up: shown(restarted), down: shown(spared), refused: shown(refused) });
  }

  // 10b. Named stops of a member a clean whole-stack stop already stopped (#7111). That stop removed
  // delivery's launch credential, and a stop reads only the adapter's declaration.
  {
    const space = "namedafter";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const stopped = cli(root, "down", "--yes", "--json");
    const creds = join(root, ".cotal", spaceSegment(space), "delivery.creds");
    check(`${space}: the whole-stack stop removed delivery's credential`, started.status === 0 && stopped.status === 0 && gone(space, "stack-delivery") && !existsSync(creds), { up: shown(started), down: shown(stopped) });
    const preview = cli(root, "down", "delivery", "--space", space, "--dry-run", "--json");
    const stop = cli(root, "down", "delivery", "--space", space, "--yes", "--json");
    const setPreview = cli(root, "down", "manager", "delivery", "--space", space, "--dry-run", "--json");
    check(`${space}: down delivery previews and stops the stopped member, and a set preview names both, without that credential`,
      preview.status === 0 && preview.env?.outcome === "ok" && stop.status === 0 && stop.env?.outcome === "no-op" && setPreview.status === 0 && !existsSync(creds),
      { preview: shown(preview), stop: shown(stop), set: shown(setPreview) });
  }

  // 11. A first up under a low open-file limit. Which step runs out first depends on how many files
  // the CLI's Node runtime holds open: on Node 22 the broker starts and cannot create the space's
  // streams, so it is stopped again; on Node 24 the CLI cannot run the nats-server version check, so
  // nothing starts. Either way the failure is a known one, and down has nothing to refuse.
  {
    const space = "fewfiles";
    const root = prepare(space);
    const port = await freePort();
    const limited = spawnSync("/bin/sh", ["-c", 'ulimit -n 32 && exec "$@"', "sh", process.execPath, "--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--json"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
    let failed: Envelope | undefined;
    try { failed = JSON.parse(limited.stdout) as Envelope; } catch { failed = undefined; }
    track(space);
    check(`${space}: under ulimit -n 32 the up fails OPERATION_FAILED, exit 5, names the open-file limit, and leaves no broker running`,
      limited.status === 5 && failed?.error?.code === "OPERATION_FAILED" && /ran out of open files/.test(failed.error.message) && (failed.error.remedy ?? "").includes("ulimit -n") && gone(space, "stack-broker"),
      { status: limited.status, envelope: failed, stderr: limited.stderr.slice(-1500) });
    const recovered = cli(root, "up", "--json");
    track(space);
    const stopped = cli(root, "down", "--yes", "--json");
    check(`${space}: the next up under the normal limit starts the stack, and down stops it`, recovered.status === 0 && stopped.status === 0 && gone(space, "stack-broker"), { up: shown(recovered), down: shown(stopped) });
  }

  // 12. A down in a folder whose .cotal this account cannot write. Root bypasses the mode.
  if (process.getuid?.() !== 0) {
    const space = "readonly";
    const root = prepare(space);
    const port = await freePort();
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    track(space);
    const dir = join(root, ".cotal"), journal = readFileSync(join(dir, "stack-controller.json"), "utf8");
    chmodSync(dir, 0o500);
    let refused: Run;
    try { refused = cli(root, "down", "--yes", "--json"); }
    finally { chmodSync(dir, 0o700); }
    check(`${space}: down --yes with an unwritable .cotal refuses PERMISSION_DENIED, exit 2, naming it, and stops nothing`,
      started.status === 0 && refused.status === 2 && refused.env?.error?.code === "PERMISSION_DENIED" && (refused.env.error.message ?? "").includes(dir) &&
        (refused.env.error.remedy ?? "").includes(`chmod u+w ${dir}`) && !gone(space, "stack-broker") && readFileSync(join(dir, "stack-controller.json"), "utf8") === journal,
      { up: shown(started), down: shown(refused) });
    const stopped = cli(root, "down", "--yes", "--json");
    check(`${space}: once it is writable, down --yes stops the stack`, stopped.status === 0 && gone(space, "stack-broker"), shown(stopped));
  }

  // 13. An up interrupted before it registers the space leaves its broker running unregistered.
  {
    const space = "stranded";
    const root = prepare(space), caller = mkdtempSync(join(projects, "caller-"));
    const launcher = mkdtempSync(join(home, "launcher-"));
    writeFileSync(join(launcher, "cotal"), `#!/bin/sh\nexec ${shellPath(process.execPath)} --import ${shellPath(TSX_IMPORT)} ${shellPath(CLI)} "$@"\n`, { mode: 0o700 });
    const childEnv = { ...env, PATH: `${launcher}${delimiter}${process.env.PATH ?? ""}` };
    const port = await freePort(), args = ["up", "--root", `../${space}`, "--space", space, "--server", `nats://127.0.0.1:${port}`, "--json"];
    const stop = codeSpan(`cd ${shellPath(root)} && cotal down --yes`);
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd: caller, env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
    let upErr = "";
    child.stderr!.on("data", (chunk: Buffer) => { upErr += chunk.toString(); });
    // Freeze the broker once its process is pinned, so the up is provably waiting on it when it dies.
    const pinned = await until(() => pidOf(space, "stack-broker") !== null, 120_000);
    const broker = pidOf(space, "stack-broker");
    if (broker !== null) process.kill(broker, "SIGSTOP");
    track(space);
    check("the up still waits on broker readiness when it is interrupted", pinned && child.exitCode === null, { pinned, exitCode: child.exitCode });
    child.kill("SIGINT");
    await exited(child);
    check("the interrupted up from another folder exits 130 and scopes its stop to the owning project", child.exitCode === 130 && upErr.includes(`its broker keeps running as pid ${broker}`) && upErr.includes(stop), { exitCode: child.exitCode, stderr: upErr.slice(-400) });
    if (broker !== null) process.kill(broker, "SIGCONT");
    check("the killed up left its broker running and the space unregistered", broker !== null && alive(broker) && findMesh(space) === undefined, { broker, registered: findMesh(space) !== undefined });
    const blocked = cli(root, "up", "--json");
    check("the next up refuses LIFECYCLE_BLOCKED naming the broker's pid and down --yes, and starts nothing",
      blocked.status === 2 && blocked.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(blocked.env.error.message.includes(`pid ${broker}`)) && Boolean(blocked.env.error.remedy?.includes("cotal down --yes")) && pidOf(space, "stack-delivery") === null && broker !== null && alive(broker), shown(blocked));
    const retry = cliAs(childEnv, caller, ...args);
    check("the same retry from the invoking folder names the same project-scoped stop", retry.status === 2 && retry.env?.error?.code === "LIFECYCLE_BLOCKED" && retry.env.error.remedy?.includes(stop) === true, shown(retry));
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes stops that broker", stopped.status === 0 && await until(() => broker === null || !alive(broker), 10_000), shown(stopped));
    const started = cliAs(childEnv, caller, ...args);
    check("restarting from the invoking folder leaves it untouched", readdirSync(caller).length === 0);
    track(space);
    check("up then starts the whole stack", started.status === 0 && pidOf(space, "stack-manager") !== null, shown(started));
    // A frozen manager holds the down in its impact read, which holds the root's maintenance lock.
    const manager = pidOf(space, "stack-manager");
    if (manager !== null) process.kill(manager, "SIGSTOP");
    assertSmokeSandboxDown(anchors.get(root), ["down", "--yes"], { cwd: root, env });
    const stopping = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "down", "--yes"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let downErr = "";
    stopping.stderr!.on("data", (chunk: Buffer) => { downErr += chunk.toString(); });
    // The down installs its handler before it takes the lock, so a lock this down owns, and a margin,
    // put the signal inside the stop.
    const lockFile = join(root, ".cotal", "maintenance", "lock.json");
    const held = await until(() => { try { return JSON.parse(readFileSync(lockFile, "utf8")).owner?.pid === stopping.pid; } catch { return false; } }, 60_000);
    await sleep(200);
    stopping.kill("SIGINT");
    await exited(stopping);
    if (manager !== null) process.kill(manager, "SIGCONT");
    check("a down interrupted on a frozen manager exits 130 naming the members still running and cotal down --yes", held && stopping.exitCode === 130 && downErr.includes("broker, delivery, manager are still running") && downErr.includes("cotal down --yes"), { held, exitCode: stopping.exitCode, stderr: downErr.slice(-400) });
    const last = cli(root, "down", "--yes", "--json");
    check("and down --yes stops it", last.status === 0, shown(last));
    // The manager record the full up wrote stays, gone, under an up that leaves the manager out.
    const without = cli(root, "up", "--no-manager", "--json");
    track(space);
    const statusNext = () => { const run = cli(root, "status"); return { run, next: run.stdout.slice(run.stdout.indexOf("\nNext\n") + 6).split("\n")[0] ?? "" }; };
    const running = statusNext();
    check("status on that --no-manager stack offers no restart for the earlier manager record", without.status === 0 && running.run.status === 0 && gone(space, "stack-manager") && !running.run.stdout.includes("Restart this stack's stopped members"), { next: running.next, ...shown(running.run) });
    const delivery = pidOf(space, "stack-delivery");
    if (delivery !== null && alive(delivery)) process.kill(delivery, "SIGKILL");
    await until(() => gone(space, "stack-delivery"), 10_000);
    const crashed = statusNext();
    check("with its delivery gone, the restart Next keeps --no-manager", crashed.next.includes(`up --root ${root} --no-manager`) && crashed.next.includes("Restart this stack's stopped members"), { next: crashed.next, ...shown(crashed.run) });
    const restarted = cli(root, "up", "--root", root, "--no-manager", "--json");
    track(space);
    check("following it restarts delivery and starts no manager", restarted.status === 0 && !gone(space, "stack-delivery") && gone(space, "stack-manager"), shown(restarted));
    const end = cli(root, "down", "--yes", "--json");
    check("and down --yes stops that stack", end.status === 0, shown(end));
  }

  // 13b. The same interruption of an up given --no-manager. Bare up adds the manager, so each route
  // keeps the flag.
  {
    const space = "stranded-nm";
    const root = prepare(space);
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let upErr = "";
    child.stderr!.on("data", (chunk: Buffer) => { upErr += chunk.toString(); });
    const pinned = await until(() => pidOf(space, "stack-broker") !== null, 120_000);
    const broker = pidOf(space, "stack-broker");
    if (broker !== null) process.kill(broker, "SIGSTOP");
    track(space);
    check("the --no-manager up still waits on broker readiness when it is interrupted", pinned && child.exitCode === null, { pinned, exitCode: child.exitCode });
    child.kill("SIGINT");
    await exited(child);
    if (broker !== null) process.kill(broker, "SIGCONT");
    check("the interrupted --no-manager up exits 130 naming cotal down --yes, then cotal up --no-manager", child.exitCode === 130 && upErr.includes(`its broker keeps running as pid ${broker}. Run \`cotal down --yes\`, then \`cotal up --no-manager\`.`), { exitCode: child.exitCode, stderr: upErr.slice(-400) });
    const nextOf = (run: Run) => run.stdout.slice(run.stdout.indexOf("\nNext\n") + 6).split("\n")[0] ?? "";
    const stopped = cli(root, "down", "--yes");
    check("down --yes stops that broker and its Next keeps --no-manager", stopped.status === 0 && nextOf(stopped).includes("up --no-manager") && await until(() => broker === null || !alive(broker), 10_000), { next: nextOf(stopped), ...shown(stopped) });
    const started = cli(root, "up", "--no-manager", "--json");
    track(space);
    check("following it starts the stack with no manager", started.status === 0 && pidOf(space, "stack-delivery") !== null && pidOf(space, "stack-manager") === null, shown(started));
    const last = cli(root, "down", "--yes", "--json");
    check("and down --yes stops it", last.status === 0, shown(last));
  }

  // 14. An up stopped between recording its broker's launch and recording the child.
  for (const [signal, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGKILL", null]] as const) {
    const space = `launch-${signal.slice(3).toLowerCase()}`;
    const root = prepare(space);
    // The smoke hold keeps the recorded launch from starting its child until the signal lands.
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json"], { cwd: root, env: { ...env, COTAL_SMOKE_HOLD_AFTER_LAUNCH_RECORD: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    let upErr = "";
    child.stderr!.on("data", (chunk: Buffer) => { upErr += chunk.toString(); });
    const broker = () => { try { return serviceInstances(space, "stack-broker")[0]; } catch { return undefined; } };
    const unpinned = await until(() => { const row = broker(); return row !== undefined && row.record.value.state === "starting" && row.record.value.process === undefined; }, 120_000);
    child.kill(signal);
    await exited(child);
    const row = broker();
    const record = { state: row?.record.value.state, process: row?.record.value.process ?? null, exitCode: child.exitCode, signal: child.signalCode, stderr: upErr.slice(-400) };
    if (code !== null) {
      check(`${signal} after the broker launch is recorded: up exits ${code} and records that launch failed, with no process`, unpinned && child.exitCode === code && row?.record.value.state === "failed" && row.record.value.process === undefined && upErr.includes("Interrupted before any member"), record);
      const settled = cli(root, "down", "--yes", "--json");
      check(`${signal}: down --yes settles the earlier up`, settled.status === 0 && Boolean(settled.env?.warnings?.some((warning) => warning.code === "OPERATION_SETTLED")), shown(settled));
    } else {
      check("a kill after the broker launch is recorded leaves a broker record that names no process", unpinned && child.signalCode === "SIGKILL" && row !== undefined && observeServiceProcess(row.record.value) === "unresolved-launch", record);
      const instance = row?.name ?? "none";
      const refused = cli(root, "down", "--yes", "--json");
      check("down --yes refuses LIFECYCLE_BLOCKED, exit 2, naming down --abandon-launch for that instance", refused.status === 2 && refused.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(refused.env.error.remedy?.includes(`cotal down --abandon-launch ${instance} --yes`)), shown(refused));
      const unacknowledged = cli(root, "down", "--abandon-launch", instance, "--json");
      check("down --abandon-launch without --yes is a usage error, exit 1, and records nothing", unacknowledged.status === 1 && unacknowledged.env?.error?.code === "USAGE_INVALID" && broker()?.record.value.state === "starting", shown(unacknowledged));
      const another = cli(root, "down", "--abandon-launch", randomUUID(), "--yes", "--json");
      check("down --abandon-launch naming another instance refuses TARGET_NOT_FOUND and records nothing", another.status === 2 && another.env?.error?.code === "TARGET_NOT_FOUND" && broker()?.record.value.state === "starting", shown(another));
      const abandoned = cli(root, "down", "--abandon-launch", instance, "--yes", "--json");
      check("down --abandon-launch records the broker failed with a LAUNCH_ABANDONED warning", abandoned.status === 0 && Boolean(abandoned.env?.warnings?.some((warning) => warning.code === "LAUNCH_ABANDONED" && warning.target?.instanceId === instance)) && broker()?.record.value.state === "failed", shown(abandoned));
    }
    const started = cli(root, "up", "--no-manager", "--json");
    track(space);
    check(`${signal}: up then starts the stack`, started.status === 0 && pidOf(space, "stack-delivery") !== null, shown(started));
    const last = cli(root, "down", "--yes", "--json");
    check(`${signal}: and down --yes stops it`, last.status === 0, shown(last));
  }

  // 15. An up cut off before it registered the space.
  {
    const space = "cutup";
    const root = prepare(space);
    // Selected, so status also names it under Spaces, where an unregistered selection is shown.
    check(`${space}: use selects it`, cli(root, "use", space, "--json").status === 0);
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--json"], { cwd: root, env, stdio: "ignore" });
    // Freeze the broker once its process is pinned, so the up cannot reach the space's registration.
    const pinned = await until(() => pidOf(space, "stack-broker") !== null, 120_000);
    const broker = pidOf(space, "stack-broker");
    if (broker !== null) process.kill(broker, "SIGSTOP");
    track(space);
    const starting = cli(root, "status", "--components", "--space", space);
    check(`${space}: status tells the operator to wait while the startup writer is alive`,
      pinned && child.exitCode === null && starting.status === 1 && starting.stdout.includes("Startup in progress") && starting.stdout.includes("Wait for startup to finish, then check again")
      && !starting.stdout.includes(" down --yes") && !starting.stdout.includes("last up ended"), { ...shown(starting), stdout: starting.stdout });
    const outside = cli(projects, "status", "--plain", "--space", space);
    const outsideHealth = cli(projects, "status", "--components", "--space", space);
    const startupMessage = `"${space}" is prepared and its stack is starting`;
    const outsideNext = outside.stdout.split("\nNext\n")[1]?.split("\n")[0] ?? "";
    check(`${space}: status outside the project reports the same live writer and leads with waiting`,
      outside.status === 0 && outside.stdout.includes(startupMessage) && outside.stdout.includes("Startup in progress") &&
      ["cotal", "pnpm cotal"].some((cmd) => outsideNext.trimStart().startsWith(`${cmd} status --space ${space} `)) &&
      outsideNext.includes("Wait for startup to finish, then check again") && !outside.stdout.includes("has no recorded outcome"), outside.stdout);
    check(`${space}: component status outside the project keeps exit 1 and shows the active startup`,
      outsideHealth.status === 1 && outsideHealth.stdout.split("\nComponent Health\n")[1]?.includes(`absent · not-started · ${startupMessage}`), outsideHealth.stdout);
    const startingJson = cli(root, "status", "--space", space, "--json");
    const startingFolder = startingJson.env?.result?.folder as Record<string, unknown> | undefined;
    check(`${space}: status --json reports no interrupted operation and adds no startup field`,
      startingJson.status === 0 && startingFolder?.stackBlock === null && startingFolder.stackUnfinished === null && !Object.hasOwn(startingFolder, "stackStarting"), { ...shown(startingJson), folder: startingFolder });
    child.kill("SIGKILL");
    await exited(child);
    if (broker !== null) process.kill(broker, "SIGCONT");
    check(`${space}: the up killed while its broker is frozen left its operation applying and registered no space`, pinned && readStackJournal(root)?.journal.operation.phase === "applying" && findMesh(space) === undefined, { pinned, registered: findMesh(space) !== undefined });
    const cut = `"${space}" is prepared, and the last up of its stack in ${root} has no recorded outcome`;
    const outsideCut = cli(projects, "status", "--plain", "--space", space);
    check(`${space}: outside status names settlement instead of waiting when the writer is gone`,
      outsideCut.status === 0 && outsideCut.stdout.includes(cut) && !outsideCut.stdout.includes("Startup in progress") &&
      ["cotal", "pnpm cotal"].some((cmd) => outsideCut.stdout.includes(`run \`${cmd} status\` in ${root}, which names the step that finishes or settles it`)), outsideCut.stdout);
    const status = cli(root, "status");
    const [first, second] = status.stdout.slice(status.stdout.indexOf("\nNext\n") + 6).split("\n");
    check(`${space}: status names the half-started stack under the selected space and leads Next with down, then the up that starts it again`,
      status.stdout.includes(cut) && status.stdout.includes("Half started · the last up ended before delivery and manager started; broker runs") && Boolean(first?.includes("down --yes") && first.includes("it ended before it registered the space, so up cannot finish it")) && Boolean(second?.includes(`up --root ${root}`) && second.includes("Then start the stack again")) && !status.stdout.includes("start it with"),
      { first, second, stdout: status.stdout.slice(-3000) });
    check(`${space}: the Spaces block calls the selection prepared, not started, and not stopped, while its broker runs`,
      status.stdout.includes(`Selected space '${space}' is prepared, not started`) && !status.stdout.includes(`Selected space '${space}' is stopped`), { stdout: status.stdout.slice(0, 2500) });
    const json = cli(root, "status", "--json");
    const meshes = json.env?.result?.meshes as { currentStopped?: boolean; currentPrepared?: boolean } | undefined;
    check(`${space}: status --json says the selection is prepared and not a stopped stack`, meshes?.currentPrepared === true && meshes.currentStopped === false, meshes);
    const selected = json.env?.result?.selected as { resolved?: boolean; code?: string; space?: string; root?: string } | undefined;
    const hints = (json.env?.result?.hints ?? []) as string[];
    check(`${space}: status --json names that prepared space and its root, and no hint names up`, selected?.resolved === false && selected.code === "not-started" && selected.space === space && selected.root === root && !hints.some((hint) => hint.includes(" up")), { selected, hints });
    const ps = cli(root, "ps", "--json");
    check(`${space}: ps refuses TARGET_UNAVAILABLE, says the last up has no outcome and names status in the root`, ps.status === 2 && ps.env?.error?.code === "TARGET_UNAVAILABLE" && ps.env.error.message === cut && ps.env.error.remedy === `run \`${launcherAt(root)} status\` in ${root}, which names the step that finishes or settles it`, shown(ps));
    const settled = cli(root, "down", "--yes", "--json");
    check(`${space}: down settles that up and stops its broker`, settled.status === 0 && gone(space, "stack-broker"), shown(settled));
    const restarted = cli(root, "up", "--root", root, "--json");
    track(space);
    check(`${space}: up then starts the stack and registers the space`, restarted.status === 0 && findMesh(space) !== undefined && !gone(space, "stack-manager"), shown(restarted));
    const stopped = cli(root, "down", "--yes", "--json");
    check(`${space}: down stops it`, stopped.status === 0 && gone(space, "stack-broker") && gone(space, "stack-manager"), shown(stopped));
    const after = cli(root, "status"), afterJson = cli(root, "status", "--json");
    check(`${space}: once a completed down stopped it, the Spaces block calls it stopped and status --json says so`,
      after.stdout.includes(`Selected space '${space}' is stopped`) && (afterJson.env?.result?.meshes as { currentStopped?: boolean } | undefined)?.currentStopped === true, { stdout: after.stdout.slice(0, 2500) });
  }

  // 16. A down interrupted while it waits on a delivery daemon it signalled.
  {
    const space = "abandon";
    const root = prepare(space);
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--json");
    track(space);
    const delivery = pidOf(space, "stack-delivery");
    check("a manager-free stack starts", started.status === 0 && delivery !== null, shown(started));
    // A stopped daemon holds the SIGTERM, so the down waits on its exit with the stop recorded.
    if (delivery !== null) process.kill(delivery, "SIGSTOP");
    assertSmokeSandboxDown(anchors.get(root), ["down", "--yes"], { cwd: root, env });
    const stopping = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "down", "--yes"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let downErr = "";
    stopping.stderr!.on("data", (chunk: Buffer) => { downErr += chunk.toString(); });
    const record = () => serviceInstances(space, "stack-delivery")[0]?.record.value;
    const signalled = await until(() => pollLocalRecord(() => record()?.state === "stopping"), 60_000);
    const request = record()?.requestId;
    stopping.kill("SIGINT");
    await exited(stopping);
    if (delivery !== null) process.kill(delivery, "SIGCONT");
    check("a down interrupted while the delivery it signalled is frozen exits 130 naming down --abandon-stop with that stop's request",
      signalled && stopping.exitCode === 130 && downErr.includes("The stop of delivery is not confirmed") && downErr.includes(`cotal down --abandon-stop ${request} --yes`), { signalled, request, exitCode: stopping.exitCode, stderr: downErr.slice(-500) });
    check("the resumed daemon exits on the signal it held", await until(() => delivery === null || !alive(delivery), 10_000), { delivery });
    const refused = cli(root, "down", "--yes", "--json");
    check("down --yes then refuses LIFECYCLE_BLOCKED naming the same down --abandon-stop", refused.status === 2 && refused.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(refused.env.error.remedy?.includes(`cotal down --abandon-stop ${request} --yes`)), shown(refused));
    const abandoned = cli(root, "down", "--abandon-stop", String(request), "--yes", "--json");
    check("and down --abandon-stop with that request stops the rest of the stack", abandoned.status === 0 && Boolean(abandoned.env?.warnings?.some((warning) => warning.code === "STOP_ABANDONED")) && gone(space, "stack-broker"), shown(abandoned));
  }

  // 17. An up interrupted while it writes a new space's trust material.
  {
    const space = "fresh-auth";
    const root = prepare(space);
    const port = await freePort();
    const held = join(root, ".cotal", spaceSegment(space), "membership-observer.creds");
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json"], { cwd: root, env: { ...env, COTAL_SMOKE_HOLD_IN_SPACE_AUTH: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    let upErr = "";
    child.stderr!.on("data", (chunk: Buffer) => { upErr += chunk.toString(); });
    const holding = await until(() => existsSync(held), 120_000);
    child.kill("SIGINT");
    await exited(child);
    check("an up interrupted while it writes a new space's trust material exits 130", holding && child.exitCode === 130, { holding, exitCode: child.exitCode, stderr: upErr.slice(-400) });
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    track(space);
    check("the next up writes it again and starts the stack, delivery included", started.status === 0 && pidOf(space, "stack-delivery") !== null, shown(started));
    const last = cli(root, "down", "--yes", "--json");
    check("and down --yes stops it", last.status === 0, shown(last));
  }

  // 18. An up signalled during its recovery check, before its own notice exists.
  {
    const space = "recovery-lock";
    const root = prepare(space);
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let upErr = "", signalled = false;
    child.stderr!.on("data", (chunk: Buffer) => { upErr += chunk.toString(); });
    const watcher = watch(join(root, ".cotal"), (_event, file) => { if (file === "maintenance" && !signalled) { signalled = true; child.kill("SIGINT"); } });
    await exited(child);
    watcher.close();
    check("an up signalled as it makes its maintenance folder exits 130 with a notice", signalled && child.exitCode === 130 && /^Interrupted /m.test(upErr), { signalled, exitCode: child.exitCode, signal: child.signalCode, stderr: upErr.slice(-400) });
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${port}`, "--no-manager", "--json");
    track(space);
    check("the next up starts the stack", started.status === 0 && pidOf(space, "stack-delivery") !== null, shown(started));
    const last = cli(root, "down", "--yes", "--json");
    check("and down --yes stops it", last.status === 0, shown(last));
  }

  // 19. A down interrupted after its broker exited and before it saw that exit.
  {
    const space = "brokergone", other = "brokergone-other";
    const root = prepare(space), otherRoot = prepare(other);
    const started = cli(root, "up", "--server", `nats://127.0.0.1:${await freePort()}`, "--no-manager", "--json");
    track(space);
    check(`${space}: a manager-free stack starts`, started.status === 0, shown(started));
    assertSmokeSandboxDown(anchors.get(root), ["down", "--yes"], { cwd: root, env });
    const stopping = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "down", "--yes"], { cwd: root, env: { ...env, COTAL_SMOKE_HOLD_AFTER_BROKER_SIGNAL: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    let downErr = "";
    stopping.stderr!.on("data", (chunk: Buffer) => { downErr += chunk.toString(); });
    const record = () => serviceInstances(space, "stack-broker")[0]?.record.value;
    const held = await until(() => pollLocalRecord(() => record()?.state === "stopping" && gone(space, "stack-broker")), 60_000);
    const request = record()?.requestId;
    stopping.kill("SIGINT");
    await exited(stopping);
    check(`${space}: a down interrupted once the broker it signalled exited exits 130, names the block and --abandon-stop, and offers no down --yes`,
      held && stopping.exitCode === 130 && downErr.includes(`no member is running. The stop of broker is not confirmed, so up and down refuse until \`cotal down --abandon-stop ${request} --yes\` finishes the stop.`) && !downErr.includes("`cotal down --yes`"),
      { held, request, exitCode: stopping.exitCode, stderr: downErr.slice(-600) });
    const nextOf = (out: string) => out.includes("\nNext\n") ? out.slice(out.indexOf("\nNext\n") + 6) : "";
    const selected = cli(home, "use", space);
    const own = cli(root, "status");
    check(`${space}: with it selected, status names the block, leads Next with --abandon-stop and names no cotal up`,
      selected.status === 0 && own.stdout.includes("Stack blocked · ") && nextOf(own.stdout).split("\n")[0]!.includes(`cotal down --abandon-stop ${request} --yes`) && !/cotal up\b/.test(nextOf(own.stdout)),
      { request, stdout: own.stdout.slice(-2500) });
    const switched = cli(home, "use", other);
    const away = cli(root, "status");
    const awayNext = nextOf(away.stdout);
    check(`${space}: with another space selected, status there names the block under this folder's space and leads Next with --abandon-stop`,
      switched.status === 0 && new RegExp(`^This folder's space .* ${space}$`, "m").test(away.stdout) && away.stdout.includes("Stack blocked · ") && awayNext.split("\n")[0]!.includes(`cotal down --abandon-stop ${request} --yes`),
      { request, stdout: away.stdout.slice(-2500) });
    // The folder note sends to status, which is this report, so status leaves it out.
    const selectionNote = `the selected space applies here; this folder's space "${space}" is reached with --space ${space} or \`cotal use --clear\``;
    check(`${space}: with another space selected, status there does not send to cotal status, still names the block under this folder's space with --abandon-stop first in Next, and offers no cotal up for it`,
      !away.stdout.includes(`this folder holds the space "${space}"`) && !away.stdout.includes("run `cotal status`") && new RegExp(`^This folder's space .* ${space}$`, "m").test(away.stdout) && away.stdout.includes("Stack blocked · ")
        && awayNext.split("\n")[0]!.includes(`cotal down --abandon-stop ${request} --yes`) && !away.stdout.includes("restart it with") && awayNext.split("\n").filter((line) => /cotal up\b/.test(line)).every((line) => line.includes(otherRoot)),
      { stdout: away.stdout.slice(0, 600), next: awayNext });
    const awayJson = cli(root, "status", "--json");
    const note = awayJson.env?.warnings?.find((warning) => warning.code === "FOLDER_SPACE_NOT_RUNNING");
    check(`${space}: status --json carries the block and, as its text, no folder note`,
      (awayJson.env?.result?.folder as { stackBlock?: { route?: { requestId?: string } } | null } | undefined)?.stackBlock?.route?.requestId === request && note === undefined,
      { note, folder: awayJson.env?.result?.folder });
    // ps shows no block, so its folder note still names status.
    const listed = cli(root, "ps");
    check(`${space}: ps preserves the explicit selection and names how to reach the folder space`,
      listed.stderr.includes(`Mesh: ${other}\n  ${selectionNote}\n`), { ...shown(listed), stdout: listed.stdout.slice(0, 600) });
    const up = cli(root, "up", "--json"), down = cli(root, "down", "--yes", "--json");
    check(`${space}: up and down --yes there refuse LIFECYCLE_BLOCKED naming that --abandon-stop`,
      [up, down].every((run) => run.status === 2 && run.env?.error?.code === "LIFECYCLE_BLOCKED" && Boolean(run.env.error.remedy?.includes(`cotal down --abandon-stop ${request} --yes`))) && gone(space, "stack-broker"),
      { up: shown(up), down: shown(down) });
    const rooted = cli(otherRoot, "up", "--root", root, "--space", space, "--json");
    check(`${space}: a startup refusal from another folder changes to the blocked root before abandoning the stop`,
      rooted.status === 2 && rooted.env?.error?.code === "LIFECYCLE_BLOCKED" && rooted.env.error.remedy?.includes(codeSpan(`cd ${shellPath(root)} && cotal down --abandon-stop ${request} --yes`)) === true, shown(rooted));
    const abandoned = cli(root, "down", "--abandon-stop", String(request), "--yes", "--json");
    check(`${space}: down --abandon-stop abandons that stop with a warning and records the broker failed`,
      abandoned.status === 0 && Boolean(abandoned.env?.warnings?.some((warning) => warning.code === "STOP_ABANDONED" && warning.target?.requestId === request)) && record()?.state === "failed", shown(abandoned));
    const after = cli(root, "status");
    check(`${space}: status preserves the explicit selection after the folder stop settles`, after.stdout.includes(selectionNote) && after.stdout.includes(`Selected space '${other}' is prepared, not started`) && !after.stdout.includes("Stack blocked"), { stdout: after.stdout.slice(0, 1500) });
    const restarted = cli(root, "up", "--json");
    track(space);
    const final = cli(root, "down", "--yes", "--json");
    check(`${space}: up then down cycle the stack`, restarted.status === 0 && final.status === 0 && gone(space, "stack-broker"), { up: shown(restarted), down: shown(final) });
  }
  // An open broker-only stack needs no manager read, but its SIGTERM still needs it resumed.
  if (process.platform === "linux") {
    const space = "suspended-open", root = prepare(space), port = await freePort();
    const started = cli(root, "up", "--open", "--no-manager", "--server", `nats://127.0.0.1:${port}`, "--json");
    track(space);
    const broker = runningPidOf(space, "stack-broker");
    check("the open broker-only stack starts", started.status === 0 && broker !== null, shown(started));
    if (broker !== null) process.kill(broker, "SIGSTOP");
    check("its owned broker is suspended", broker !== null && await until(() => processStopped(broker), 5000));
    const before = readStackJournal(root)?.sha256;
    const preview = cli(root, "down", "--dry-run", "--json");
    check("a suspended broker's dry run leaves it suspended and writes no journal",
      preview.status === 0 && broker !== null && processStopped(broker) && readStackJournal(root)?.sha256 === before, shown(preview));
    const unconfirmed = cli(root, "down", "--json");
    check("down without confirmation leaves the broker suspended and writes no journal",
      unconfirmed.status === 1 && broker !== null && processStopped(broker) && readStackJournal(root)?.sha256 === before, shown(unconfirmed));
    const blocked = cli(root, "down", "--with-agents", "--yes", "--json");
    check("a broker-only stop with an agent policy refuses without resuming the broker",
      blocked.status === 2 && blocked.env?.error?.code === "LIFECYCLE_BLOCKED" && broker !== null && processStopped(broker), shown(blocked));
    check("the refusal explains that no manager was started and names the stop without agent retirement",
      blocked.env?.error?.message.includes("started without a manager") === true && blocked.env.error.remedy?.includes("cotal down --yes") === true, shown(blocked));
    const stopped = cli(root, "down", "--yes", "--json");
    const members = stopped.env?.result?.members as { role: string; state: string }[] | undefined;
    check("confirmed down resumes and stops its open broker with an exact-exit receipt",
      stopped.status === 0 && stopped.env?.outcome === "ok" && (stopped.env.result?.operation as { phase?: string } | undefined)?.phase === "completed"
        && members?.find((member) => member.role === "broker")?.state === "stopped" && broker !== null && !alive(broker)
        && serviceInstances(space, "stack-broker")[0]?.record.value.kernelStop?.observation === "exact-process-exit", shown(stopped));
  }
} finally {
  for (const root of roots) cli(root, "down", "--yes", "--json");
}
finish();

function checkMovedStackRemedies(root: string, moved: string, space: string, path: string, launcher: string): Run {
  const run = (...args: string[]) => cliAs({ ...env, PATH: path }, moved, ...args, "--json");
  const way = `move this folder back to ${root}, then run the command again there; or, to run it from this folder, forget it with ${codeSpan(`${launcher} space forget ${space}`)}, then run ${codeSpan(`${launcher} space create ${space} --adopt --root ${shellPath(moved)}`)}`;
  const routes = [run("up"), run("send", "--space", space, "-c", "general", "after the stop"), run("history", "general", "--space", space)];
  const status = run("status", "--space", space);
  const follow = run("history", "general", "--space", space, "--follow");
  check(`stopped and moved, up, send and history offer moving back or adoption with ${launcher}`, routes.every((r) => r.status === 2 && r.env?.error?.remedy === way), routes.map(shown));
  check(`status --space there names the same step with ${launcher}`, status.status === 0 && ((status.env?.result?.hints as string[] | undefined) ?? []).includes(way), status.env?.result?.hints ?? shown(status));
  check(`history --follow there names the same step with ${launcher}`, follow.status === 2 && follow.stdout.includes(JSON.stringify(way)), follow.stdout || shown(follow));
  return status;
}

/** Preload hook for `down`: freezes the manager and confirms stopped state `T` before sending `SIGTERM`. */
function writeFreezeBeforeSigtermHook(hookPath: string, markerPath: string, pid: number): void {
  writeFileSync(hookPath, `
    const fs = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const { syncBuiltinESMExports } = require("node:module");
    const pid = ${pid};
    const marker = ${JSON.stringify(markerPath)};
    const kill = process.kill.bind(process);
    const word = new Int32Array(new SharedArrayBuffer(4));
    function stopped() {
      if (process.platform === "linux") {
        const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
        return stat[stat.lastIndexOf(")") + 2] === "T";
      }
      if (process.platform === "darwin") {
        const out = spawnSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" });
        return out.status === 0 && typeof out.stdout === "string" && out.stdout.trim().startsWith("T");
      }
      throw new Error("cannot confirm SIGSTOP state on " + process.platform);
    }
    function waitForStopped() {
      const deadline = Date.now() + 20000;
      while (!stopped()) {
        if (Date.now() >= deadline) throw new Error("manager SIGSTOP barrier timed out");
        Atomics.wait(word, 0, 0, 5);
      }
    }
    let frozen = false;
    process.kill = function (target, signal) {
      if (target === pid && signal === "SIGTERM" && !frozen) {
        kill(pid, "SIGSTOP");
        waitForStopped();
        frozen = true;
        fs.writeFileSync(marker, "");
      }
      return kill(target, signal);
    };
    syncBuiltinESMExports();
  `);
}

/** Read every stop-receipt phase present for one manager launch, verifying against the stop request when available. */
function readStopReceiptPhases(
  context: { space: string; instanceId: string; launchRequestId: string; stateDirectory: string },
  stopRequest: NativeServiceStopRequest | undefined,
): string[] {
  if (stopRequest) {
    try { return readServiceStopReceipts(context, stopRequest).map((row) => row.phase); }
    catch { /* fall back to phase filenames below so diagnostics still list present receipts */ }
  }
  const prefix = `.${spaceKey(context.instanceId)}.${spaceKey(context.launchRequestId)}.`;
  const phases: string[] = [];
  try {
    for (const file of readdirSync(context.stateDirectory)) {
      if (!file.startsWith(prefix)) continue;
      const phase = /\.(accepted|refused|completed|failed)\.json$/.exec(file)?.[1];
      if (phase !== undefined && !phases.includes(phase)) phases.push(phase);
    }
  } catch { /* directory unreadable */ }
  return phases;
}
