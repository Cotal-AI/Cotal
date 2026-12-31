/** On Windows, a remote user mesh with no Manager on this machine is not read for custody. `cotal update` answers that no manager runs here and
 * goes on, as it does on Linux and macOS, and does not stop on the exchange's refusal that the owner has no manager candidate. Controls keep
 * "none here" from standing for an unknown: a supervisor of the space running makes the read ask the exchange, and a Manager recorded for the
 * space makes it say a manager runs here and ask for that instance. The supervisor stand-in only has the shape of a supervisor's command line;
 * a cell shows it holds no listener and no connection. The recorded Manager is a separate process, recorded the way the recorded-Manager listing
 * reads one, and no answering Manager. The exchange and the sign-in service are stand-ins on loopback, with no broker and no real account.
 * Twelve cells are graded on Windows; one that cannot be reached counts as failed. Output is labels only. Run as one file:
 * pnpm exec tsx implementations/cli/smoke/update-remote-custody-win32.smoke.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel, skipSuite, privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

if (process.platform !== "win32") skipSuite("update remote custody on Windows: Windows required");

const LABEL = "win32 remote custody:";
const CELLS = {
  mesh: "the recorded mesh is a remote user mesh",
  quiet: "control: no supervisor of this space is listed before any control",
  supervisor: "control: with a supervisor of this space running, the read asks the sign-in service and the exchange for the manager-caller view",
  listener: "control: the connection listing shows this process's own listener",
  silent: "the supervisor stand-in holds no listener and no connection, so it cannot serve",
  ended: "control: after the supervisor stand-in ends, no supervisor of this space is listed",
  absent: "control: before it is recorded, the Manager instance is not returned by the recorded-Manager listing",
  recorded: "control: after it is recorded, the recorded-Manager listing returns exactly that instance",
  here: "control: with a recorded Manager, the read says a manager runs here, does not answer none, and asks the exchange for that instance",
  none: "with no Manager here, the continuity read returns none and does not stop on the exchange's refusal",
  says: "the read says no manager runs here, and does not say one runs here",
  unasked: "with no Manager here, the read did not ask the sign-in service or the exchange",
} as const;
type Cell = keyof typeof CELLS;

let passed = 0, failed = 0, stray = 0;
const graded = new Set<Cell>();
/** Counts one cell and prints its label only; the result tells the caller whether the cells that depend on it may be asked. */
const check = (cell: Cell, ok: boolean): boolean => {
  graded.add(cell);
  if (ok) { passed++; console.log(`  ✓ ${LABEL} ${CELLS[cell]}`); } else { failed++; console.error(`  ✗ ${LABEL} ${CELLS[cell]}`); }
  return ok;
};
const notReached = (cell: Cell, why: string): void => console.log(`  NOT REACHED ${LABEL} ${CELLS[cell]}: ${why}`);
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const stopped = (what: string): void => { failed++; console.error(`  ✗ ${LABEL} ${what}; nothing it printed is shown`); };
process.on("unhandledRejection", () => { stray++; });
process.on("uncaughtException", () => { stray++; });

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const FAKE_BEARER = `${b64({ alg: "none" })}.${b64({ sub: "fake-owner", act: { actor: "cli", lifecycleUid: "fake-lifecycle" } })}.fake-signature`;
const NO_MANAGER = "manager-caller selection found no manager candidate for owner fake-owner";
const FAKE_INSTANCE = "0123456789abcdefghijklmnop";
const FAKE_GREETING = 'INFO {"server_id":"fake","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n';

const calls = { token: 0, base: 0, manager: 0 };
const managerInstances: (string | null)[] = [];
const snapshot = () => ({ ...calls, instances: managerInstances.length });
const since = (before: ReturnType<typeof snapshot>) => ({
  token: calls.token - before.token, base: calls.base - before.base, manager: calls.manager - before.manager, instances: managerInstances.slice(before.instances),
});
const body = async (request: IncomingMessage): Promise<string> => { let text = ""; for await (const chunk of request) text += chunk; return text; };

/** The sign-in service answers GET /api/auth/token with a proof. The exchange answers a base request with a bearer and a manager-caller
 *  request with the refusal the real service gives when the owner has no manager, and notes which instance the request named. */
function standIn(): HttpServer {
  return createHttpServer((request, response) => {
    const reply = (status: number, payload: object) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(payload)); };
    if (request.method === "GET" && request.url === "/api/auth/token") { calls.token++; reply(200, { token: "fake-idp-proof-not-a-secret" }); return; }
    if (request.method === "POST" && request.url === "/exchange") {
      body(request).then(text => {
        let parsed: { view?: unknown; managerInstanceId?: unknown } = {};
        try { parsed = JSON.parse(text) as typeof parsed; } catch { parsed = {}; }
        if (parsed.view === "manager-caller") { calls.manager++; managerInstances.push(typeof parsed.managerInstanceId === "string" ? parsed.managerInstanceId : null); reply(401, { error: NO_MANAGER }); }
        else { calls.base++; reply(200, { token: FAKE_BEARER }); }
      }).catch(() => { try { reply(500, { error: "stand-in could not read the request" }); } catch { /* the request is gone */ } });
      return;
    }
    reply(404, { error: "not found" });
  });
}

const listen = (server: Server): Promise<void> => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
});

/** The number of rows each process has in the connection listing, or undefined when the listing could not be read. A row is a listener or a connection. */
function connectionRows(): Map<number, number> | undefined {
  const system = process.env.SystemRoot;
  if (!system) return undefined;
  const listing = spawnSync(join(system, "System32", "netstat.exe"), ["-ano"], { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (listing.error || listing.status !== 0) return undefined;
  const rows = new Map<number, number>();
  for (const line of listing.stdout.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (!/^(?:TCP|UDP)/i.test(columns[0] ?? "")) continue;
    const pid = Number(columns.at(-1));
    if (Number.isInteger(pid)) rows.set(pid, (rows.get(pid) ?? 0) + 1);
  }
  return rows;
}

const saved = { out: process.stdout.write, err: process.stderr.write, log: console.log, error: console.error, warn: console.warn };
/** Run `work` with every output held: what it printed is looked at here and never shown. A throw is reported as `ok: false`, its text kept unseen. */
async function held<T>(work: () => T | Promise<T>): Promise<{ ok: boolean; value: T | undefined; text: string }> {
  const lines: string[] = [];
  const hold = (chunk: unknown): boolean => { lines.push(String(chunk)); return true; };
  process.stdout.write = hold as typeof process.stdout.write;
  process.stderr.write = hold as typeof process.stderr.write;
  console.log = console.error = console.warn = (...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); };
  try { return { ok: true, value: await work(), text: lines.join("\n") }; }
  catch { return { ok: false, value: undefined, text: lines.join("\n") }; }
  finally { process.stdout.write = saved.out; process.stderr.write = saved.err; console.log = saved.log; console.error = saved.error; console.warn = saved.warn; }
}

/** End a process this suite started, by its handle, and wait for its exit. */
async function end(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill();
  await Promise.race([gone, sleep(10_000)]);
}

/** Start a process whose command line is `node -e <timer> <extra...>`: it runs a timer and nothing else. */
async function timer(extra: readonly string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(function(){},1e9)", ...extra], { stdio: "ignore" });
  child.on("error", () => { stray++; });
  await once(child, "spawn");
  return child;
}

let root: string | undefined;
let web: HttpServer | undefined;
let broker: Server | undefined;
let supervisorStandIn: ChildProcess | undefined;
let managerStandIn: ChildProcess | undefined;
try {
  root = mkdtempSync(join(tmpdir(), "cotal-update-remote-custody-win32-"));
  const home = join(root, "home"), config = join(root, "config"), project = join(root, "project");
  for (const path of [home, config, project, join(project, ".cotal", "auth")]) mkdirSync(path, { recursive: true });
  const cotalHome = join(home, ".cotal");
  process.env.COTAL_HOME = cotalHome;
  process.env.XDG_CONFIG_HOME = config;
  process.env.DO_NOT_TRACK = "1";
  for (const name of Object.keys(process.env)) if (name.startsWith("COTAL_") && name !== "COTAL_HOME") delete process.env[name];
  const workspace = await import("@cotal-ai/workspace");
  const { saveIdpSession } = await import("@cotal-ai/auth");
  const { readManagerContinuity } = await import("../src/commands/update.js");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  const { recordedUpdateManagers } = await import("../src/lib/update-managers.js");
  const space = `update-remote-win32-${process.pid}`;
  const read = async () => {
    const before = snapshot();
    const result = await held(() => readManagerContinuity({ space }));
    return { outcome: result.ok ? String(result.value) : "refused", text: result.text, seen: since(before) };
  };
  const mayServe = (): boolean | undefined => { try { return supervisorMayServe(space); } catch { return undefined; } };
  const recordedNow = async (): Promise<{ ok: boolean; instances: string[]; pids: number[] }> => {
    const result = await held(() => recordedUpdateManagers({ space }));
    const list = result.value ?? [];
    return { ok: result.ok, instances: list.map(manager => manager.instanceId), pids: list.map(manager => manager.pid) };
  };

  web = standIn();
  // The broker greets like a NATS server and then hangs up. One that answers nothing is swept as offline, and an offline mesh with no Manager
  // is skipped by a later line on every platform, which would hide the line under test.
  broker = createServer(socket => { socket.on("error", () => {}); socket.end(FAKE_GREETING); });
  broker.on("error", () => { stray++; });
  web.on("error", () => { stray++; });
  await listen(web);
  await listen(broker);
  const base = `http://127.0.0.1:${(web.address() as { port: number }).port}`, idp = `${base}/api/auth`;
  const state = workspace.userAuthStateDir(project, space);
  mkdirSync(state, { recursive: true });
  const sentinel = join(state, "sentinel.creds");
  writeFileSync(sentinel, "synthetic-sentinel-not-used");
  saveIdpSession(cotalHome, idp, { token: "fake-session-token-not-a-secret", sub: "fake-owner", expiresAt: Date.now() / 1000 + 3600 });
  workspace.recordMesh({
    space, server: `nats://127.0.0.1:${(broker.address() as { port: number }).port}`, root: project, mode: "user", origin: "manual",
    ts: new Date().toISOString(),
    userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: base }, sentinelCredsPath: sentinel },
  });
  workspace.setCurrent(space);

  const entry = workspace.readMeshRegistry().entries.find(row => row.space === space);
  const registered = check("mesh", entry?.mode === "user" && entry.userAuth?.remote === true);
  const quiet = registered && check("quiet", mayServe() === false);
  if (!registered) notReached("quiet", "the mesh was not recorded as a remote user mesh");
  else if (!quiet) notReached("supervisor", "a supervisor that may serve this space is listed, or the process listing could not be read, so the controls cannot be told from it");
  let alone: Awaited<ReturnType<typeof read>> | undefined;
  if (quiet) alone = await read();

  // Control: a supervisor-shaped process of this space makes the read take the local branch and ask the exchange.
  let askedControl = false;
  let endedFirst = false;
  if (quiet) {
    supervisorStandIn = await timer([process.argv[1]!, "supervise", "--space", space]);
    let seen: boolean | undefined = false;
    for (let attempt = 0; attempt < 6 && seen === false; attempt++) { seen = mayServe(); if (seen === false) await sleep(500); }
    if (seen !== true) notReached("supervisor", "the process listing never showed the supervisor stand-in as serving this space");
    else {
      const control = await read();
      askedControl = check("supervisor", control.seen.manager >= 1 && control.seen.token >= 1 && control.seen.base >= 1);
    }
    const rows = connectionRows();
    if (rows === undefined) notReached("listener", "the connection listing could not be read");
    else if (!check("listener", (rows.get(process.pid) ?? 0) > 0)) notReached("silent", "the listing did not show a listener this process holds, so its silence about the stand-in proves nothing");
    else check("silent", (rows.get(supervisorStandIn.pid!) ?? 0) === 0);
    await end(supervisorStandIn);
    supervisorStandIn = undefined;
    let after: boolean | undefined = true;
    for (let attempt = 0; attempt < 6 && after !== false; attempt++) { after = mayServe(); if (after !== false) await sleep(500); }
    endedFirst = check("ended", after === false);
  }

  // Control: a Manager recorded for the space, as a separate process with no supervisor shape, so only its record can make the read local.
  let recordedHere = false;
  if (quiet && askedControl && !endedFirst) notReached("absent", "the supervisor stand-in was still listed, so a recorded Manager could not be told from it");
  if (quiet && askedControl && endedFirst) {
    managerStandIn = await timer([]);
    const before = await recordedNow();
    const absent = check("absent", before.ok && !before.instances.includes(FAKE_INSTANCE));
    const pidfile = workspace.canonicalLocalProcessPath(workspace.MANAGER_PIDFILE, { root: project, space });
    workspace.writePidPair(pidfile, managerStandIn.pid!);
    writeFileSync(join(project, ".cotal", "auth", `manager-instance.${workspace.spaceKey(space)}.json`),
      JSON.stringify({ instanceId: FAKE_INSTANCE, serveIdentity: { id: "fake-identity", seed: "fake-seed" } }));
    const listed = await recordedNow();
    const returned = absent && check("recorded", listed.ok && listed.instances.length === 1 && listed.instances[0] === FAKE_INSTANCE && listed.pids[0] === managerStandIn.pid);
    if (!returned) notReached("here", "the recorded-Manager listing did not return exactly the recorded instance, so a read could not be tied to it");
    else {
      const present = await read();
      recordedHere = check("here", present.outcome !== "none" && present.text.includes("a manager for this mesh runs on this machine") &&
        !present.text.includes("manager runs elsewhere") && present.seen.manager >= 1 && present.seen.instances.length >= 1 && present.seen.instances.every(id => id === FAKE_INSTANCE));
    }
    await end(managerStandIn);
    managerStandIn = undefined;
  }

  if (!alone || !askedControl || !recordedHere) {
    for (const cell of ["none", "says", "unasked"] as const) notReached(cell, "a control was not reached, so a read that ends without the exchange could stand for an unknown");
  } else {
    check("none", alone.outcome === "none");
    check("says", !alone.text.includes("a manager for this mesh runs on this machine") && /manager runs elsewhere|no manager|no custody/i.test(alone.text));
    check("unasked", alone.seen.token === 0 && alone.seen.base === 0 && alone.seen.manager === 0);
  }
} catch {
  stopped("the suite stopped on an unexpected error");
} finally {
  try { await end(supervisorStandIn); await end(managerStandIn); } catch { stopped("a stand-in process could not be ended"); }
  try { web?.close(); broker?.close(); } catch { stopped("a stand-in server could not be closed"); }
  try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { stopped("the private folder could not be removed"); }
}
for (const cell of Object.keys(CELLS) as Cell[]) {
  if (graded.has(cell)) continue;
  failed++;
  console.error(`  ✗ ${LABEL} ${CELLS[cell]}: not graded`);
}
if (stray > 0) stopped("a stand-in or process raised an error nothing handled");
console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
