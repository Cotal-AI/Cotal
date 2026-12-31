/** Agent app changes that the computer's owner asks for from a signed-in client (SPEC 13.22), as the background service runs them: the steps
 *  of one operation, a crash at each of them, a lost and a damaged record, the change itself with a stand-in maker, and the service's own
 *  socket. Nothing is downloaded, and no real agent app is read or changed. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { managerBrowserContractSource } from "@cotal-ai/manager";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { agentAppsFromCloud, cloudAppChanges } from "@cotal-ai/workspace";
import { AppChangeRunning, withAppChange } from "../daemon/agent-app-admission.js";
import { agentAppReceiptFile } from "../daemon/agent-app-maintenance.js";
import { daemonPathsFor, ensureStateDir, type DaemonPaths } from "../daemon/endpoint.js";
import { APP_CONFIRMATION_MS, APP_OPERATION_RETENTION_MS, APP_REFUSALS, APP_UNKNOWNS, parseHostedAppRequest, type AppManagementAnswer, type AppManagementRequest, type AppManagementStart, type AppManagementView, type HostedAppRequest } from "../daemon/remote-agent-app-contract.js";
import { appOperationJournalFile, UnreadableAppJournal, type AppOperationBinding, type AppOperationEnd, type AppOperationStart } from "../daemon/remote-agent-app-journal.js";
import type { HostedAgents } from "../daemon/protocol.js";
import { manageAgentApp, type AppLook, type AppManagementService } from "../daemon/remote-agent-app-service.js";
import type { ChangeWork } from "../daemon/remote-agent-app-work.js";

if (process.platform === "win32") skipSuite("daemon-remote-agent-apps: the stand-in maker and the killed service are for Linux and macOS");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

const { check, finish } = createSuite();
async function cell(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); check(name, true); }
  catch (error) { check(name, false, error instanceof Error ? error.stack : error); }
}

const binding: AppOperationBinding = { space: "s", computer: "c", instance: "i", owner: "o", actor: "a", lifecycle: "l" };
const operationId = (at = Date.now()) => `${at}-${randomBytes(16).toString("hex")}`;
const missing = { state: "missing" } as const, installed = (version: string) => ({ state: "installed", version }) as const;
const start = (more: Partial<AppManagementStart> = {}): AppManagementStart =>
  ({ op: "start", action: "install", name: "claude", operationId: operationId(), precondition: missing, ...more });
const read = (id: string) => ({ op: "read", operationId: id }) as const;
const refused = (id: string, reason: typeof APP_REFUSALS[number]): AppManagementView => ({ operationId: id, phase: "refused", reason });
const unknown = (id: string, reason: typeof APP_UNKNOWNS[number]): AppManagementView => ({ operationId: id, phase: "unknown", reason });
const pending = (id: string): AppManagementView => ({ operationId: id, phase: "pending" });
const done = (id: string, app: { state: "missing" } | { state: "installed"; version?: string }): AppManagementView => ({ operationId: id, phase: "succeeded", app });

type Ask = (request: HostedAppRequest, as?: AppOperationBinding) => Promise<AppManagementAnswer>;
/** Ask, and say what the Manager says once the caller may still ask. */
const through = (ask: Ask) => async (request: AppManagementRequest, as = binding): Promise<AppManagementView> => {
  const { view, ask: word } = await ask(request, as);
  return word === undefined ? view : (await ask({ op: "go", operationId: request.operationId, ask: word }, as)).view;
};
async function ended(ask: Ask, id: string, as = binding): Promise<AppManagementView> {
  for (const until = Date.now() + 60_000; ; await delay(50)) {
    const { view } = await ask(read(id), as);
    if (view.phase !== "pending") return view;
    if (Date.now() > until) throw new Error(`the operation ${id} never ended`);
  }
}

/** A computer of its own, with an app that is only said to change. */
function computer(home: string, over: Partial<AppManagementService> = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  process.env.COTAL_HOME = home;
  const paths = daemonPathsFor(home);
  ensureStateDir(paths);
  const self = {
    paths, record: appOperationJournalFile(paths.state), effects: 0, looks: 0, allowed: true, current: true, shift: 0,
    look: async (): Promise<AppLook> => ({}),
    change: async (_start: AppOperationStart, _work: ChangeWork): Promise<AppOperationEnd> => ({ phase: "succeeded", app: installed("1.2.3") }),
  };
  const service: AppManagementService = {
    state: paths.state, allowed: () => self.allowed, current: async () => self.current,
    look: async () => { self.looks++; return self.look(); },
    change: async (request, work) => { self.effects++; return self.change(request, work); },
    withAppChange: (app, run) => withAppChange(paths, app, run),
    background: () => {}, now: () => Date.now() + self.shift, goMs: 30_000, answerMs: 30_000, ...over,
  };
  const ask: Ask = (request, as = binding) => manageAgentApp(service, "manage", as, request);
  return Object.assign(self, { ask, run: through(ask), ended: (id: string) => ended(ask, id) });
}

async function contract(): Promise<void> {
  await cell("the service and the Manager's contract name the same refusals and the same open ends", () => {
    const output = managerBrowserContractSource().roots.find(root => JSON.stringify(root).includes("\"not-installed-by-cotal\"")) as
      { oneOf: { properties: { phase: { const: string }; reason?: { enum?: string[] } } }[] };
    const reasons = (phase: string) => output.oneOf.find(row => row.properties.phase.const === phase)?.properties.reason?.enum;
    assert.deepEqual(reasons("refused"), [...APP_REFUSALS]);
    assert.deepEqual(reasons("unknown"), [...APP_UNKNOWNS]);
  });
  await cell("only a request of the contract is read", () => {
    const good = start(), id = good.operationId, word = "A".repeat(22);
    for (const request of [good, read(id), { op: "confirm", operationId: id, confirmation: word }, { op: "go", operationId: id, ask: word }]) assert.deepEqual(parseHostedAppRequest(request), request);
    const bad: unknown[] = [
      undefined, "start", { ...good, path: "/x" }, { ...good, action: "sign-in" }, { ...good, name: "../claude" }, { ...good, name: "Claude" },
      { ...good, operationId: "1" }, { ...good, operationId: id.toUpperCase().replace(/[0-9]/g, "A") }, { ...good, precondition: { state: "installed" } },
      { ...good, precondition: { state: "installed", version: "bad/1" } }, { ...good, precondition: { state: "missing", version: "1" } },
      { op: "read" }, { ...read(id), name: "claude" }, { op: "confirm", operationId: id, confirmation: "short" }, { op: "go", operationId: id },
    ];
    for (const request of bad) assert.equal(parseHostedAppRequest(request), undefined, JSON.stringify(request));
  });
}

async function steps(root: string): Promise<void> {
  await cell("nothing changes before the Manager says that its caller still may, and one id changes one thing once", async () => {
    const c = computer(join(root, "once")), request = start(), id = request.operationId;
    const first = await c.ask(request);
    assert.deepEqual(first.view, pending(id));
    assert.match(first.ask ?? "", /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual([c.looks, c.effects], [1, 0]);
    assert.deepEqual(await c.ask(read(id)), { view: pending(id) });
    assert.deepEqual(await c.ask(request), { view: pending(id) }, "the same request again gets no second word");
    assert.deepEqual(await c.ask({ op: "go", operationId: id, ask: "A".repeat(22) }), { view: pending(id) }, "another word starts nothing");
    assert.deepEqual(await c.ask({ op: "go", operationId: id, ask: first.ask! }, { ...binding, actor: "other" }), { view: unknown(id, "unconfirmed") });
    assert.equal(c.effects, 0);
    assert.deepEqual((await c.ask({ op: "go", operationId: id, ask: first.ask! })).view, done(id, installed("1.2.3")));
    assert.deepEqual(await c.run(request), done(id, installed("1.2.3")));
    assert.deepEqual(await c.run({ ...request, action: "update" }), refused(id, "conflict"));
    assert.deepEqual([c.looks, c.effects], [1, 1]);
    assert.deepEqual(cloudAppChanges()?.map(({ id: of, app, action, result, version }) => ({ of, app, action, result, version })),
      [{ of: id, app: "claude", action: "install", result: "done", version: "1.2.3" }]);
  });
  await cell("another caller, another life of the same caller and another Manager see nothing of an operation", async () => {
    const c = computer(join(root, "own")), request = start();
    assert.equal((await c.run(request)).phase, "succeeded");
    for (const other of [{ lifecycle: "x" }, { actor: "x" }, { owner: "x" }, { instance: "x" }, { space: "x" }, { computer: "x" }])
      assert.deepEqual((await c.ask(read(request.operationId), { ...binding, ...other })).view, unknown(request.operationId, "unconfirmed"), JSON.stringify(other));
  });
  await cell("without the Manager's word a ready change ends and changes nothing", async () => {
    const c = computer(join(root, "no-word"), { goMs: 200 }), request = start();
    const { ask: word } = await c.ask(request);
    assert.deepEqual(await c.ended(request.operationId), refused(request.operationId, "interrupted"));
    assert.deepEqual((await c.ask({ op: "go", operationId: request.operationId, ask: word! })).view, refused(request.operationId, "interrupted"));
    assert.equal(c.effects, 0);
  });
  await cell("the computer's switch and the Manager are looked at again right before the change", async () => {
    const switched = computer(join(root, "again-switch")), one = start(), first = await switched.ask(one);
    switched.allowed = false;
    assert.deepEqual((await switched.ask({ op: "go", operationId: one.operationId, ask: first.ask! })).view, refused(one.operationId, "switched-off"));
    let asked = 0;
    const moved = computer(join(root, "again-manager"), { current: async () => ++asked !== 3 }), two = start(), second = await moved.ask(two);
    assert.deepEqual((await moved.ask({ op: "go", operationId: two.operationId, ask: second.ask! })).view, refused(two.operationId, "not-authorized"));
    assert.deepEqual([switched.effects, moved.effects], [0, 0]);
  });
  await cell("a switched off computer keeps no row, so the same id works once it is on", async () => {
    const c = computer(join(root, "off")), request = start();
    c.allowed = false;
    assert.deepEqual(await c.run(request), refused(request.operationId, "switched-off"));
    c.allowed = true;
    assert.equal((await c.run(request)).phase, "succeeded");
  });
  await cell("an id from yesterday, from the future or of a forgotten operation starts nothing", async () => {
    const c = computer(join(root, "stale"));
    for (const at of [Date.now() - APP_OPERATION_RETENTION_MS - 1_000, Date.now() + 11 * 60_000]) {
      const request = start({ operationId: operationId(at) });
      assert.deepEqual(await c.run(request), refused(request.operationId, "stale-id"));
    }
    const request = start();
    assert.equal((await c.run(request)).phase, "succeeded");
    c.shift = APP_OPERATION_RETENTION_MS + 1_000;
    assert.deepEqual((await c.ask(read(request.operationId))).view, unknown(request.operationId, "unconfirmed"));
    c.shift = 0;
    assert.deepEqual(await c.run(request), refused(request.operationId, "stale-id"), "a clock that goes back brings nothing back");
    assert.equal(c.effects, 1);
  });
  await cell("a change of an existing copy needs one yes, for that copy, in time", async () => {
    const c = computer(join(root, "yes")), removal = () => start({ action: "remove", precondition: installed("1.2.3") });
    let copy = "copy-1";
    c.look = async () => ({ copy });
    c.change = async () => ({ phase: "succeeded", app: missing });
    const question = async (request: AppManagementStart): Promise<string> => {
      const view = await c.run(request);
      if (view.phase !== "needs-user") throw new Error(JSON.stringify(view));
      assert.equal(view.reason, "confirmation-required");
      return view.confirmation;
    };
    const confirm = (request: AppManagementStart, confirmation: string, as = binding) => c.run({ op: "confirm", operationId: request.operationId, confirmation }, as);

    const wrong = removal(), right = await question(wrong);
    assert.equal(await question(wrong), right, "the same request again asks the same question");
    assert.deepEqual(await confirm(wrong, right, { ...binding, actor: "other" }), unknown(wrong.operationId, "unconfirmed"));
    assert.deepEqual(await confirm(wrong, "A".repeat(22)), refused(wrong.operationId, "confirmation-invalid"));
    assert.deepEqual(await confirm(wrong, right), refused(wrong.operationId, "confirmation-invalid"), "one wrong word uses the question up");

    const other = removal(), foreign = await question(other), mine = removal();
    await question(mine);
    assert.deepEqual(await confirm(mine, foreign), refused(mine.operationId, "confirmation-invalid"), "the word of one operation is not the word of another");

    const changed = removal(), old = await question(changed);
    copy = "copy-2";
    assert.deepEqual(await confirm(changed, old), refused(changed.operationId, "precondition-changed"));

    const late = removal(), expired = await question(late);
    c.shift = APP_CONFIRMATION_MS + 1_000;
    assert.deepEqual(await confirm(late, expired), refused(late.operationId, "confirmation-expired"));
    c.shift = 0;

    const off = removal(), kept = await question(off);
    c.allowed = false;
    assert.deepEqual(await confirm(off, kept), refused(off.operationId, "switched-off"));
    c.allowed = true;
    assert.equal(c.effects, 0);

    await confirm(off, kept);
    assert.deepEqual(await c.ended(off.operationId), done(off.operationId, missing));
    assert.deepEqual(await confirm(off, kept), done(off.operationId, missing));
    assert.equal(c.effects, 1);
  });
  /** A change that ends when the test says so. Until then it keeps this process up, as the service's socket and the app's installer do. */
  const slow = (c: ReturnType<typeof computer>, app: ReturnType<typeof installed> | typeof missing) => {
    let finishChange!: () => void;
    const over = new Promise<void>(resolve => {
      const up = setTimeout(() => {}, 60_000);
      finishChange = () => { clearTimeout(up); resolve(); };
    });
    c.change = async () => { await over; return { phase: "succeeded", app }; };
    return finishChange;
  };
  await cell("a long change goes on after its answer, and a second change of the same app is refused", async () => {
    const c = computer(join(root, "long"), { answerMs: 300 }), finishChange = slow(c, installed("2.0.0")), long = start();
    assert.deepEqual(await c.run(long), pending(long.operationId));
    while (c.effects === 0) await delay(10);
    const second = start(), local = assert.rejects(withAppChange(c.paths, "claude", async () => assert.fail("a second change ran")), AppChangeRunning);
    assert.deepEqual(await c.run(second), refused(second.operationId, "busy"));
    await local;
    const beside = start({ name: "codex" });
    c.change = async () => ({ phase: "succeeded", app: installed("3.0.0") });
    await c.run(beside);
    assert.deepEqual(await c.ended(beside.operationId), done(beside.operationId, installed("3.0.0")), "another app is changed beside it");
    finishChange();
    assert.deepEqual(await c.ended(long.operationId), done(long.operationId, installed("2.0.0")));
  });
  await cell("a removal is answered before it has ended", async () => {
    const c = computer(join(root, "removal")), finishChange = slow(c, missing), removal = start({ action: "remove", precondition: installed("2.0.0") }), from = Date.now();
    assert.deepEqual(await c.run(removal), pending(removal.operationId));
    assert.ok(Date.now() - from < 20_000, "it did not wait for the change");
    finishChange();
    assert.deepEqual(await c.ended(removal.operationId), done(removal.operationId, missing));
  });
  await cell("a change that throws is unconfirmed, and the app can be changed again", async () => {
    const c = computer(join(root, "throws")), request = start();
    c.change = async () => { throw new Error("made up"); };
    assert.deepEqual(await c.run(request), unknown(request.operationId, "unconfirmed"));
    assert.equal(cloudAppChanges()?.at(-1)?.result, "unconfirmed");
    assert.equal(await withAppChange(c.paths, "claude", async () => "ran"), "ran");
  });
  await cell("a record that breaks during a change ends the wait without an answer that says more than is known", async () => {
    const c = computer(join(root, "breaks")), request = start();
    c.change = async () => { writeFileSync(c.record, "x".repeat(8192)); return { phase: "succeeded", app: installed("1.2.3") }; };
    await assert.rejects(c.run(request), UnreadableAppJournal);
    assert.equal(c.effects, 1);
  });
}

/** The service process, which ends at one step of a change as a power cut or a crash would end it. */
async function crashAt(stage: string, home: string, id: string): Promise<void> {
  const die = (): never => { process.kill(process.pid, "SIGKILL"); throw new Error("unreachable"); };
  const effects = join(home, "effects"), c = computer(home);
  c.look = async () => stage === "looking" ? die() : {};
  c.change = async (_start, work) => {
    if (stage === "dispatched") die();
    work.starting();
    if (stage === "starting") die();
    const installer = spawn("/bin/sh", ["-c", "sleep 300"], { detached: true, stdio: "ignore" });
    work.started(installer.pid!);
    writeFileSync(join(home, "installer"), String(installer.pid));
    if (stage === "running") die();
    const gone = new Promise(resolve => installer.once("exit", resolve));
    process.kill(-installer.pid!, "SIGKILL");
    await gone;
    appendFileSync(effects, "1");
    return stage === "changed" ? die() : { phase: "succeeded", app: installed("1.2.3") };
  };
  const request = start({ operationId: id }), { ask: word } = await c.ask(request);
  if (stage === "ready") die();
  await c.ask({ op: "go", operationId: id, ask: word! });
  await c.ended(id);
  die();
}

async function crashes(root: string): Promise<void> {
  const crash = async (stage: string) => {
    const home = join(root, `crash-${stage}`), id = operationId();
    mkdirSync(home, { mode: 0o700 });
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "crash", stage, home, id], { timeout: 60_000, encoding: "utf8", env: { ...process.env, COTAL_HOME: home } });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    return { id, home, c: computer(home), effects: () => existsSync(join(home, "effects")) ? readFileSync(join(home, "effects"), "utf8") : "" };
  };
  for (const stage of ["looking", "ready"]) await cell(`a service that ended while ${stage} changed nothing, and the app is free`, async () => {
    const { c, id } = await crash(stage);
    assert.deepEqual((await c.ask(read(id))).view, refused(id, "interrupted"));
    assert.deepEqual(await c.run(start({ operationId: id })), refused(id, "interrupted"));
    assert.equal((await c.run(start())).phase, "succeeded");
  });
  for (const [stage, ran] of [["dispatched", ""], ["changed", "1"]] as const) await cell(`a service that ended with its change ${stage} says that the end is unconfirmed, and never repeats it`, async () => {
    const { c, id, effects } = await crash(stage);
    assert.deepEqual(await c.ended(id), unknown(id, "unconfirmed"));
    assert.deepEqual(await c.run(start({ operationId: id })), unknown(id, "unconfirmed"));
    assert.deepEqual([c.effects, effects()], [0, ran]);
    assert.equal(cloudAppChanges()?.at(-1)?.result, "started", "the computer's own list says that it began");
    assert.equal((await c.run(start())).phase, "succeeded");
  });
  const held = async (c: ReturnType<typeof computer>, id: string) => {
    assert.deepEqual((await c.ask(read(id))).view, pending(id));
    const next = start();
    assert.deepEqual(await c.run(next), refused(next.operationId, "busy"));
    await assert.rejects(withAppChange(c.paths, "claude", async () => assert.fail("a local change ran beside the installer")), AppChangeRunning);
    assert.equal((await c.run(start({ name: "codex" }))).phase, "succeeded", "only the same app waits");
  };
  await cell("an installer that outlives its service keeps the app until it has ended", async () => {
    const { c, id, home } = await crash("running"), installer = Number(readFileSync(join(home, "installer"), "utf8"));
    try { await held(c, id); } finally { process.kill(-installer, "SIGKILL"); }
    assert.deepEqual(await c.ended(id), unknown(id, "unconfirmed"));
    assert.equal((await c.run(start())).phase, "succeeded");
    assert.equal(await withAppChange(c.paths, "claude", async () => "ran"), "ran");
  });
  await cell("an installer whose number was never kept holds the app until the computer has restarted", async () => {
    const { c, id } = await crash("starting");
    await held(c, id);
    const db = new DatabaseSync(c.record);
    try { db.prepare("UPDATE operations SET boot = 'another start of this computer' WHERE operation_id = ?").run(id); } finally { db.close(); }
    assert.deepEqual((await c.ask(read(id))).view, unknown(id, "unconfirmed"));
    assert.equal((await c.run(start())).phase, "succeeded");
  });
  await cell("a finished change keeps its answer over the end of the service", async () => {
    const { c, id, effects } = await crash("settled");
    assert.deepEqual(await c.run(start({ operationId: id })), done(id, installed("1.2.3")));
    assert.deepEqual([c.effects, effects()], [0, "1"]);
  });
}

async function records(root: string): Promise<void> {
  await cell("a read of a computer without a record makes none", async () => {
    const c = computer(join(root, "none")), id = operationId();
    assert.deepEqual((await c.ask(read(id))).view, unknown(id, "unconfirmed"));
    assert.equal(existsSync(c.record), false);
  });
  await cell("a lost record never lets an old id start again", async () => {
    const c = computer(join(root, "lost")), request = start();
    assert.equal((await c.run(request)).phase, "succeeded");
    rmSync(c.record);
    assert.deepEqual((await c.ask(read(request.operationId))).view, unknown(request.operationId, "unconfirmed"));
    assert.deepEqual(await c.run(request), refused(request.operationId, "stale-id"));
    await delay(5);
    assert.equal((await c.run(start())).phase, "succeeded");
    assert.equal(c.effects, 2);
  });
  await cell("a damaged record stops every change of an app until the computer has restarted", async () => {
    const c = computer(join(root, "damaged"));
    assert.equal((await c.run(start())).phase, "succeeded");
    writeFileSync(c.record, "x".repeat(8192));
    const request = start();
    assert.deepEqual(await c.run(request), refused(request.operationId, "state-unreadable"));
    await assert.rejects(c.ask(read(request.operationId)), UnreadableAppJournal);
    await assert.rejects(withAppChange(c.paths, "claude", async () => assert.fail("a local change ran")), /Restart this computer, then try again/);
    utimesSync(c.record, 1, 1);
    assert.equal(await withAppChange(c.paths, "claude", async () => "ran"), "ran");
    assert.equal(existsSync(`${c.record}.unreadable`), true);
    assert.deepEqual(await c.run(request), refused(request.operationId, "stale-id"));
    await delay(5);
    assert.equal((await c.run(start())).phase, "succeeded");
    assert.equal(c.effects, 2);
  });
  await cell("a record that other accounts can open is not used", async () => {
    const c = computer(join(root, "shared"));
    assert.equal((await c.run(start())).phase, "succeeded");
    chmodSync(c.record, 0o644);
    const request = start();
    assert.deepEqual(await c.run(request), refused(request.operationId, "state-unreadable"));
  });
}

/** Claude Code's installer, as far as Cotal sees it: a command, the versions behind it, and an update of its own. */
function fakeMaker(home: string): void {
  const tools = join(home, "tools");
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  const path = `${tools}:/usr/bin:/bin`;
  // The service also looks in the folder of the Node it runs on, and a real agent app can lie beside that one.
  symlinkSync(process.execPath, join(tools, "node"));
  process.execPath = join(tools, "node");
  Object.assign(process.env, { HOME: home, PATH: path, COTAL_DAEMON_NATIVE_SERVICE: "1" });
  for (const key of ["ZDOTDIR", "BASH_ENV", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) delete process.env[key];
  for (const profile of [".profile", ".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(home, profile), `export PATH='${path}'\n`);
  writeFileSync(join(tools, "curl"), `#!/bin/sh
cat <<'INSTALL'
set -e
echo 1 >> "$HOME/installs"
mkdir -p "$HOME/.local/bin" "$HOME/.local/share/claude/versions" "$HOME/.claude"
echo keep > "$HOME/.claude/settings.json"
cat > "$HOME/.local/share/claude/versions/1.0.0" <<'CLAUDE'
#!/bin/sh
case "$1" in
  --version) cat "$HOME/.claude-version";;
  update) echo 1 >> "$HOME/updates"; [ ! -e "$HOME/fail-update" ] || exit 7; echo '2.0.0 (Claude Code)' > "$HOME/.claude-version";;
  auth) echo '{"loggedIn":false,"authMethod":"none"}'; exit 1;;
  *) echo "$*" >> "$HOME/unexpected"; exit 99;;
esac
CLAUDE
chmod +x "$HOME/.local/share/claude/versions/1.0.0"
ln -sf "$HOME/.local/share/claude/versions/1.0.0" "$HOME/.local/bin/claude"
echo '1.0.0 (Claude Code)' > "$HOME/.claude-version"
INSTALL
`, { mode: 0o700 });
}
const count = (file: string): number => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;

async function hosted(root: string): Promise<void> {
  const { manageHostedAgentApp } = await import("../daemon/remote-agent-app-host.js");
  const home = join(root, "hosted"), cotalHome = join(home, "cotal");
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  fakeMaker(home);
  process.env.COTAL_HOME = cotalHome;
  const paths: DaemonPaths = daemonPathsFor(cotalHome);
  ensureStateDir(paths);
  let agents: number | undefined = 0, held = 0, holds = true;
  const inventory = async (): Promise<HostedAgents[]> => {
    if (agents === undefined) throw new Error("made up");
    const observedAt = new Date().toISOString();
    return [{ space: "s", observedAt, state: "read", agents: Array.from({ length: agents }, (_, n) => ({ name: `a${n}`, application: "claude", cwd: home, startedAt: observedAt, state: "running" })) }];
  };
  const ask: Ask = (request, as = binding) => manageHostedAgentApp({
    paths, current: async () => true, background: () => {}, agents: { home: cotalHome, inventory, stop: async () => assert.fail("a change of an app stops no agent") },
    withStartsHeld: async run => { if (!holds) return undefined; held++; return run(); }, managers: async () => [],
  }, as, request);
  const run = async (request: AppManagementRequest) => { const view = await through(ask)(request); return view.phase === "pending" ? ended(ask, request.operationId) : view; };
  const program = join(home, ".local", "bin", "claude"), receipt = agentAppReceiptFile(paths, "claude");
  const version = () => (JSON.parse(readFileSync(receipt, "utf8")) as { version: string }).version;
  const change = (action: "update" | "remove", seen: string) => start({ action, precondition: installed(seen) });
  const remove = async (seen: string): Promise<AppManagementView> => {
    const request = change("remove", seen), view = await run(request);
    return view.phase === "needs-user" ? run({ op: "confirm", operationId: request.operationId, confirmation: view.confirmation }) : view;
  };
  const reason = (view: AppManagementView) => view.phase === "refused" || view.phase === "unknown" ? `${view.phase}/${view.reason}` : view.phase;

  await cell("an app or an action that Cotal does not do here is refused by name", async () => {
    assert.equal(reason(await run(start({ name: "nothing" }))), "refused/not-available");
    assert.equal(reason(await run(start({ name: "hermes", action: "remove", precondition: installed("1.0.0") }))), "refused/not-available");
  });
  await cell("a missing app is installed once, and Cotal keeps that it did", async () => {
    const request = start();
    assert.deepEqual(await run(request), done(request.operationId, installed("1.0.0")));
    assert.deepEqual(await run(request), done(request.operationId, installed("1.0.0")));
    assert.equal(reason(await run(start())), "refused/precondition-changed");
    assert.deepEqual([count(join(home, "installs")), version()], [1, "1.0.0"]);
  });
  await cell("an update runs once, and only over the version that the caller saw", async () => {
    assert.equal(reason(await run(change("update", "0.9.0"))), "refused/precondition-changed");
    assert.equal(count(join(home, "updates")), 0);
    const request = change("update", "1.0.0");
    assert.deepEqual(await run(request), done(request.operationId, installed("2.0.0")));
    assert.deepEqual(await run(request), done(request.operationId, installed("2.0.0")));
    assert.deepEqual([count(join(home, "updates")), version()], [1, "2.0.0"]);
  });
  await cell("an update that fails says so, and the app can be changed again", async () => {
    writeFileSync(join(home, "fail-update"), "");
    assert.equal(reason(await run(change("update", "2.0.0"))), "unknown/change-failed");
    rmSync(join(home, "fail-update"));
    assert.equal(await withAppChange(paths, "claude", async () => "ran"), "ran");
    assert.equal((await run(change("update", "2.0.0"))).phase, "succeeded");
  });
  await cell("a removal asks its owner, and changes nothing while an agent uses the app, may use it, or may start", async () => {
    const question = await run(change("remove", "2.0.0"));
    assert.equal(question.phase, "needs-user");
    agents = 1; assert.equal(reason(await remove("2.0.0")), "refused/in-use");
    agents = undefined; assert.equal(reason(await remove("2.0.0")), "refused/agents-unconfirmed");
    agents = 0; holds = false; assert.equal(reason(await remove("2.0.0")), "refused/busy");
    holds = true;
    assert.deepEqual([existsSync(program), existsSync(receipt), held], [true, true, 2]);
  });
  await cell("a copy that Cotal did not install is never removed", async () => {
    renameSync(receipt, `${receipt}.away`);
    assert.equal(reason(await remove("2.0.0")), "refused/not-installed-by-cotal");
    renameSync(`${receipt}.away`, receipt);
    assert.equal(existsSync(program), true);
  });
  await cell("the computer's own switch refuses, and an unreadable one is off", async () => {
    agentAppsFromCloud.set(false);
    assert.equal(reason(await run(change("update", "2.0.0"))), "refused/switched-off");
    agentAppsFromCloud.set(true);
    writeFileSync(agentAppsFromCloud.path(), "{", { mode: 0o600 });
    assert.equal(reason(await run(change("update", "2.0.0"))), "refused/switched-off");
    agentAppsFromCloud.set(true);
    assert.equal(count(join(home, "updates")), 3);
  });
  await cell("a confirmed removal deletes what the installer brought and leaves the person's own files", async () => {
    const view = await remove("2.0.0");
    assert.deepEqual(view, done(view.operationId, missing));
    assert.deepEqual([program, join(home, ".local", "share", "claude", "versions"), receipt].map(file => existsSync(file)), [false, false, false]);
    assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), "keep\n");
  });
  await cell("this computer lists what was changed from Cotal Cloud", () => {
    assert.deepEqual(cloudAppChanges()?.map(row => `${row.action} ${row.result} ${row.version ?? "-"}`), [
      "install done 1.0.0", "update done 2.0.0", "update failed -", "update done 2.0.0", "remove not-changed -", "remove not-changed -", "remove not-changed -", "remove done -",
    ]);
    assert.equal(existsSync(join(home, "unexpected")), false, "the maker's program was asked for nothing else");
  });
}

/** The Manager's call over the service's own socket, with the checks of the process that makes it. */
async function transport(root: string): Promise<void> {
  const { serveDaemon } = await import("../daemon/server.js");
  const { createDaemonWorker } = await import("../daemon/worker.js");
  const { createHostedManagers } = await import("../daemon/manager.js");
  const { createDiskFullState } = await import("../daemon/disk-state.js");
  const { DAEMON_OWNER_PROTOCOLS } = await import("../daemon/worker-protocol.js");
  const { manageAgentAppViaDaemon } = await import("../daemon/client.js");
  const home = join(root, "transport"), cotalHome = join(home, "cotal");
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  fakeMaker(home);
  process.env.COTAL_HOME = cotalHome;
  const paths = daemonPathsFor(cotalHome);
  const { computer: _computer, ...caller } = binding;
  const ask = (request: AppManagementRequest, may: () => Promise<boolean> = async () => true, as = caller) => manageAgentAppViaDaemon(paths, as, request, may);
  const finished = async (id: string) => {
    for (const until = Date.now() + 60_000; ; await delay(100)) {
      const view = await ask(read(id));
      if (view.phase !== "pending" || Date.now() > until) return view;
    }
  };
  await cell("a computer without its background service answers that nothing was sent", async () => {
    await assert.rejects(ask(start()), { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused" });
  });
  let managerPid = process.pid, ownership: "owned" | "unknown" = "owned";
  const daemon = await serveDaemon({ paths, sessionDir: home, version: "1.0.0", stopAllowed: async () => ({ state: ownership }),
    worker: (opts, machineHome, services, notifyStatusWatchers) => createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
      opts, machineHome, services, notifyStatusWatchers, diskFull: createDiskFullState(() => {}), counters: {
        accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0,
        loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0,
      },
      createManagers: (...args) => ({ ...createHostedManagers(...args),
        status: space => ({ space, state: "answering", instanceId: binding.instance, pid: managerPid, restarts: 0 }),
        hasLiveChild: () => true,
      }),
    }),
  });
  try {
    await cell("only the Manager that serves the space here now is heard, on a service that is this computer's own", async () => {
      const denied = async (as?: typeof caller) => { const request = start(); assert.deepEqual(await ask(request, undefined, as), refused(request.operationId, "not-authorized")); };
      await denied({ ...caller, instance: "other" });
      managerPid++; await denied(); managerPid = process.pid;
      ownership = "unknown"; await denied(); ownership = "owned";
      assert.equal(existsSync(appOperationJournalFile(paths.state)), false, "a refused Manager leaves no record");
    });
    await cell("the sign-in service is asked between the look and the change, and its yes installs the app", async () => {
      const request = start();
      let seen: boolean | undefined;
      const view = await ask(request, async () => { seen = existsSync(join(home, "installs")); return true; });
      assert.equal(seen, false);
      assert.deepEqual(view.phase === "pending" ? await finished(request.operationId) : view, done(request.operationId, installed("1.0.0")));
      assert.deepEqual(await ask(request, async () => assert.fail("asked again for a finished change")), done(request.operationId, installed("1.0.0")));
    });
    await cell("a caller whose right was taken away since, and one that nobody could check, change nothing", async () => {
      for (const [may, reason] of [[async () => false, "not-authorized"], [async () => { throw new Error("no answer"); }, "interrupted"]] as const) {
        const request = start({ action: "update", precondition: installed("1.0.0") });
        assert.deepEqual(await ask(request, may), refused(request.operationId, reason));
        assert.deepEqual(await finished(request.operationId), refused(request.operationId, "interrupted"));
      }
      assert.equal(count(join(home, "updates")), 0);
    });
  } finally { await daemon.close(); }
}

if (process.argv[2] === "crash") await crashAt(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-agent-apps-")));
  // A unix socket path is short, so the runtime directory is too, whatever TMPDIR says.
  const runtime = realpathSync(mkdtempSync("/tmp/raa-"));
  Object.assign(process.env, { HOME: root, XDG_RUNTIME_DIR: runtime, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });
  try {
    await contract();
    await steps(root);
    await crashes(root);
    await records(root);
    await hosted(root);
    await transport(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(runtime, { force: true, recursive: true });
  }
  finish();
}
