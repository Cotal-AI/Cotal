/** A real hosted child that dies before readiness reports its exit in plain words and retains its final diagnostic. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { recordMesh, removeMeshes, spaceSegment } from "@cotal-ai/workspace";
import { IdpLoginCancelled, saveIdpSession } from "@cotal-ai/auth";
import { createHostedManagers } from "../daemon/manager.js";
import { clearWithdrawal, daemonManagerIntentFile } from "../daemon/manager-withdrawal.js";
import { createServer, type AddressInfo } from "node:net";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { DAEMON_PROTOCOL_VERSION, daemonPathsFor } from "../daemon/endpoint.js";
import { platformManagerHost } from "../daemon/manager-host-platform.js";
import { ManagerUnitIdentityTimeout } from "../daemon/manager-unit.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { DESKTOP_FEED } from "../daemon/desktop-latest.js";
import { createLoginCoordinator } from "../daemon/login.js";
import { createServiceConnections } from "../daemon/service.js";
import { DAEMON_OWNER_PROTOCOLS } from "../daemon/worker-protocol.js";
privateUserHome();

const home = realpathSync(mkdtempSync(join(tmpdir(), "manager-startup-")));
const oldConfig = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(home, "config");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });
const oldHome = process.env.COTAL_HOME, oldArgv = process.argv[1], oldExec = [...process.execArgv];
process.env.COTAL_HOME = home;
process.argv[1] = resolve("bin/cotal.ts");
const control = join(home, "startup-mode");
writeFileSync(control, "crash");
const launches = join(home, "exit-launches");
const chosen = join(home, "register-again");
// Two spaces whose host exits at every start. `mixed-proof` cycles three different endings; `timeout-proof`
// ends every start the same way: a typed failure frame, then the authority timeout line.
const payload = `import { appendFileSync, readFileSync } from 'node:fs';
if (process.argv.includes('__machine-manager')) {
  const mode = () => readFileSync(${JSON.stringify(control)}, 'utf8');
  const space = process.argv[process.argv.indexOf('--space') + 1];
  if (space === 'mixed-proof' || space === 'timeout-proof') {
    const file = ${JSON.stringify(launches)} + '-' + space;
    let n = 0;
    try { n = readFileSync(file, 'utf8').length; } catch {}
    appendFileSync(file, 'x');
    const refused = 'manager startup: requesting remote authority for fixture\\n✗ remote supervision for space "' + space + '" was refused: timeout.\\n';
    const step = space === 'timeout-proof' ? 1 : n % 3;
    if (step === 0) process.stderr.write('Error: Cannot find module node-pty (synthetic crash)\\n', () => process.exit(3));
    else if (step === 1) process.send({ kind: 'manager-start-failure', code: 'space-unavailable' }, () => process.stderr.write(refused, () => process.exit(1)));
    else process.stderr.write(refused, () => process.exit(1));
  } else if (mode().startsWith('refused:')) {
    const at = process.argv.indexOf('--register-again');
    appendFileSync(${JSON.stringify(chosen)}, (at < 0 ? 'nothing' : process.argv[at + 1]) + '\\n');
    process.send({ kind: 'manager-refusal', reason: 'the space refused this Manager', terminal: true, status: 403, code: 'permission-denied', ...JSON.parse(mode().slice(8)) }, () => process.exit(1));
  }
  else if (mode() === 'outage') process.send({ kind: 'manager-start-failure', code: 'space-unavailable' }, () => process.exit(1));
  else {
    process.stderr.write('Error: Cannot find module node-pty (synthetic crash)\\n');
    const timer = setInterval(() => { if (mode() === 'crash') { clearInterval(timer); process.exit(3); } }, 50);
    setTimeout(() => process.exit(3), 5000).unref();
  }
  await new Promise(() => {});
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(payload)}`);
const managers = createHostedManagers(home);
let closeBroker = () => {};
const lookup = dns.lookup, promiseLookup = dns.promises.lookup;
const missing = "startup-proof.invalid";
// The computer counts as offline only when the release address can't be looked up either.
const offline = new Set([missing, new URL(DESKTOP_FEED).hostname]);
const dnsFailure = () => Object.assign(new Error("fixture lookup failed"), { code: "ENOTFOUND" });
dns.lookup = ((host: string, ...args: unknown[]) => {
  if (!offline.has(host)) return Reflect.apply(lookup, dns, [host, ...args]);
  const done = args.at(-1) as (error: Error) => void;
  queueMicrotask(() => done(dnsFailure()));
}) as typeof dns.lookup;
dns.promises.lookup = ((host: string, ...args: unknown[]) => offline.has(host)
  ? Promise.reject(dnsFailure()) : Reflect.apply(promiseLookup, dns.promises, [host, ...args])) as typeof promiseLookup;
syncBuiltinESMExports();
try {
  const idp = "http://127.0.0.1:1";
  recordMesh({ space: "startup-proof", server: `nats://${missing}:4222`, root: home, mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  saveIdpSession(home, idp, { token: "synthetic-session", sub: "fixture", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const view = await managers.start("startup-proof");
  // The reason a person reads names the exit; the Manager's own stderr line stays in lastExit.
  assert.equal(view.reason, "Manager exited (code 3)");
  assert.match(String(view.lastExit), /^Manager exited \(code 3\): .*Cannot find module node-pty \(synthetic crash\)/);
  assert.equal(view.pid, undefined);
  console.log("PASS genuine hosted startup exit: plain reason, code and final stderr in lastExit, no live PID");

  writeFileSync(control, "outage");
  assert.deepEqual((await managers.start("startup-proof")).connection,
    { state: "offline", reason: `this computer cannot look up ${missing} (ENOTFOUND)` });
  writeFileSync(control, "hold");
  const restart = managers.start("startup-proof");
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !managers.hasLiveChild("startup-proof")) await pause(25);
    const starting = managers.status("startup-proof");
    assert.equal(starting.state, "starting");
    assert.ok(starting.pid);
    assert.equal(starting.connection, undefined, "new child does not inherit the previous launch's outage");
  } finally { writeFileSync(control, "crash"); }
  const crashed = await restart;
  assert.equal(crashed.state, "restarting");
  assert.match(crashed.lastExit ?? "", /^Manager exited \(code 3\)/);
  assert.equal(crashed.connection, undefined, "a non-network crash does not restore the previous outage");
  console.log("PASS hosted outage is cleared on relaunch and a later crash cannot restore it");

  // A 403 names its next step from the host's typed reason. A host that sends none, or one this build does not
  // know, gets a next step that is true for any refusal, never the scope one (#12663).
  for (const [answer, next] of [
    [{ refusal: "scope-missing" }, /^ask the space owner to grant your cli actor the supervise scope, then run `cotal daemon setup --space startup-proof`$/],
    [{ refusal: "instance-owned-by-another" }, /^sign in with the account that registered this computer's Manager, using `cotal daemon login --idp http:\/\/127\.0\.0\.1:1`, then run /],
    [{}, /^ask the space owner to help with this refusal, then run `cotal daemon setup --space startup-proof`$/],
    [{ refusal: "a-later-kind" }, /^ask the space owner to help with this refusal, then run /],
  ] as const) {
    writeFileSync(control, `refused:${JSON.stringify(answer)}`);
    const refused = await managers.start("startup-proof");
    assert.equal(refused.state, "refused");
    assert.equal(refused.reason, "the space refused this Manager", "the host's own sentence stays the reason");
    assert.match(refused.next ?? "", next, JSON.stringify(answer));
  }
  console.log("PASS a refused start names the next step for the host's typed reason and a neutral one without it");

  // The Manager names the instance that the space refused without a reason. The person can have that one replaced, and only their own
  // start says so, to one launch.
  const launchedWith = () => readFileSync(chosen, "utf8").trim().split("\n").at(-1);
  const refusing = async (answer: object, again?: string) => {
    writeFileSync(control, `refused:${JSON.stringify(answer)}`);
    const { state, refusedInstance, next } = await managers.start("startup-proof", undefined, undefined, again);
    assert.equal(state, "refused");
    return { refusedInstance, next, with: launchedWith() };
  };
  const named = await refusing({ instanceId: "refused-instance" }), offered = /^choose Register again on this space in the app, or run `cotal daemon repair`; if the space refuses that too, /;
  assert.deepEqual([named.refusedInstance, named.with], ["refused-instance", "nothing"]);
  assert.match(named.next ?? "", offered);
  assert.equal(JSON.parse(readFileSync(join(home, "daemon", spaceSegment("startup-proof"), "manager-refusal.json"), "utf8")).refusedInstance, "refused-instance", "the next service still knows it");
  assert.equal((await refusing({ instanceId: "refused-instance" })).with, "nothing", "a start by itself asks for no new registration");
  const second = await refusing({}, "refused-instance");
  assert.deepEqual([second.refusedInstance, second.with], [undefined, "refused-instance"], "the space refused the new one too");
  assert.match(second.next ?? "", /^ask the space owner to help with this refusal, then run /);
  assert.equal((await refusing({ instanceId: "refused-instance" })).with, "nothing", "the choice counts for one launch");
  for (const other of [{ status: 400, code: "start-failed" }, { status: 401, code: "sign-in-required" }, { status: 404, code: "start-failed" }])
    assert.equal((await refusing({ instanceId: "refused-instance", ...other })).refusedInstance, undefined, JSON.stringify(other));
  writeFileSync(control, "crash");
  assert.equal((await managers.start("startup-proof")).refusedInstance, undefined, "a start that fails another way offers it no more");
  await refusing({});
  writeFileSync(control, "crash");
  console.log("PASS an instance refused without a reason can be replaced, by the person's own start and once");

  // A host that exits at every start. The row says how many exits in a row, never a reason that belongs
  // to only some of them, and the agent list says the host is not running yet, not "could not read".
  // The broker answers its greeting, so the service sees it up and the failure is the host's alone.
  const broker = createServer(socket => { socket.on("error", () => {}); socket.write("INFO {}\r\n"); });
  closeBroker = () => broker.close();
  await new Promise<void>(done => broker.listen(0, "127.0.0.1", done));
  for (const space of ["mixed-proof", "timeout-proof"])
    recordMesh({ space, server: `nats://127.0.0.1:${(broker.address() as AddressInfo).port}`, root: home, mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  const exited = async (space: string) => {
    writeFileSync(`${launches}-${space}`, "");
    await managers.start(space);
    const until = Date.now() + 30_000;
    while (Date.now() < until && (readFileSync(`${launches}-${space}`, "utf8").length < 3 || managers.status(space).restarts < 3)) await pause(25);
    assert.ok(readFileSync(`${launches}-${space}`, "utf8").length >= 3, `${space}: the host exited at start at least three times`);
    const row = managers.status(space) as unknown as Record<string, unknown>;
    assert.ok(row.state === "starting" || row.state === "restarting", `${space}: still retried, not refused: ${String(row.state)}`);
    assert.equal(row.connection, undefined, `${space}: the broker is up, so this is not a connection loss`);
    return row;
  };
  // The setup above is asserted. The claims below are collected, so one run names every one that fails.
  const unmet: string[] = [];
  const claim = (ok: boolean, what: string, got: unknown) => { if (!ok) unmet.push(`${what} (got ${JSON.stringify(got) ?? "undefined"})`); };
  const counted = (space: string, row: Record<string, unknown>) => {
    const count = row.exitsInARow;
    claim(typeof count === "number" && count >= 3 && count <= readFileSync(`${launches}-${space}`, "utf8").length, `${space}: the row counts the exits in a row`, count);
  };

  const mixed = await exited("mixed-proof");
  counted("mixed-proof", mixed);
  claim(mixed.startupFailure === undefined, "mixed-proof: exits for three different reasons carry no single reason", mixed.startupFailure);
  const listed = (await managers.agents()).find(entry => entry.space === "mixed-proof") as unknown as Record<string, unknown>;
  claim(listed.state === "unreadable", "mixed-proof: an old app still reads the agent row as unreadable", listed.state);
  claim(listed.starting === true, "mixed-proof: the agent row says the host is not running yet", listed.starting);

  const same = await exited("timeout-proof");
  assert.match(String(same.lastExit), /remote supervision for space "timeout-proof" was refused: timeout/, "the raw line stays in lastExit");
  counted("timeout-proof", same);
  claim(same.startupFailure === "space-unavailable", "timeout-proof: every counted exit gave one code, so the row carries it while the host is retried", same.startupFailure);

  assert.deepEqual(unmet, [], "a host that exits at every start must report its exits in a row");
  console.log("PASS a host that exits at every start reports the count, a reason only when every counted exit had it, and a not-running-yet agent list");
  // Both spaces are still being retried. Stop them here, so a retry cannot fire into the installed-app cells below.
  await managers.close();
  closeBroker(); closeBroker = () => {};

  if (process.platform === "linux") await preProcessStartRows(home, idp);
  if (process.platform === "linux" || process.platform === "darwin") {
    process.execArgv.splice(0, process.execArgv.length, ...oldExec);
    const { createHostedManagers: createInstalledManagers } = await import(new URL("../dist/daemon/manager.js", import.meta.url).href) as typeof import("../daemon/manager.js");
    const { createDaemonWorker: createInstalledWorker } = await import(new URL("../dist/daemon/worker.js", import.meta.url).href) as typeof import("../daemon/worker.js");
    const { platformManagerHost: installedHost } = await import(new URL("../dist/daemon/manager-host-platform.js", import.meta.url).href) as typeof import("../daemon/manager-host-platform.js");
    const app = join(home, "app");
    const entry = join(app, "dist", "cotal.js");
    const version = JSON.parse(readFileSync(stamp, "utf8")).generation as string;
    mkdirSync(join(app, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(app, "desktop-runtime.json"), "{}");
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "cotal-ai", type: "module", version, bin: { cotal: "./dist/cotal.js" } }));
    const repairAttempts = join(home, "app-repair-attempts");
    const repairPlan = join(home, "app-repair-plan");
    // At the installed CLI subprocess boundary, record the repair argv and control its result.
    writeFileSync(entry, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      if (process.argv.slice(2).join(" ") !== "ext seed --repair") process.exit(61);
      appendFileSync(${JSON.stringify(repairAttempts)}, "repair\\n");
      const target = readFileSync(${JSON.stringify(repairPlan)}, "utf8");
      if (!target) { console.error("fixture repair could not replace the connector"); process.exit(1); }
      writeFileSync(target, JSON.stringify({ version: ${JSON.stringify(version)} }));`);
    writeFileSync(repairPlan, "");
    writeFileSync(repairAttempts, "");
    const launched = join(home, "app-launched");
    writeFileSync(join(app, "dist", "cotal-program.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(launched)}, "started");`);
    const key = Symbol.for("cotal.execution.identity");
    Reflect.set(globalThis, key, Object.freeze({ logicalEntry: entry, loadedEntry: entry }));
    const durableIntent = daemonManagerIntentFile("startup-proof", home);
    mkdirSync(join(durableIntent, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(durableIntent, JSON.stringify({ v: 1, space: "startup-proof" }), { mode: 0o600 });
    const appManagers = createInstalledManagers(home, version);
    try {
      const refusal = await appManagers.start("startup-proof");
      assert.equal(refusal.state, "refused");
      assert.equal(refusal.startupFailure, "connector-generation-mismatch");
      assert.match(refusal.reason ?? "", /no selected connector set/);
      assert.equal(refusal.next, "Open the Cotal app on this computer and choose Set up agent apps again.");
      assert.equal(refusal.restarts, 0);
      assert.equal(refusal.pid, undefined);
      assert.equal(readFileSync(repairAttempts, "utf8"), "repair\n");
      assert.match(refusal.reason ?? "", /fixture repair could not replace the connector/);
      assert.equal(existsSync(launched), false);
      for (const store of ["daemon-runtimes", "app-manager-runtimes"]) assert.equal(existsSync(join(home, "daemon", store)), false);
    } finally { await appManagers.close(); }
    const restored = createInstalledManagers(home, version);
    try {
      const refusal = join(durableIntent, "..", "manager-refusal.json");
      const before = readFileSync(refusal, "utf8");
      await restored.resume();
      assert.equal(readFileSync(refusal, "utf8"), before);
      assert.equal(restored.status("startup-proof").startupFailure, "connector-generation-mismatch");
      assert.equal(readFileSync(repairAttempts, "utf8"), "repair\n", "automatic resume does not repeat the refused repair");
      const set = join(globalConfigDir(), "installs", createHash("sha256").update(entry).digest("hex"), "sets", version);
      const selection = join(set, "cotal");
      mkdirSync(join(selection, "extensions"), { recursive: true, mode: 0o700 });
      mkdirSync(join(selection, "seed"), { mode: 0o700 });
      writeFileSync(join(set, "selection.json"), JSON.stringify({ v: 1, entry, version, root: selection }), { mode: 0o600 });
      writeFileSync(join(selection, "seed", "stamp.json"), JSON.stringify({ generation: version }));
      const pkg = "@cotal-ai/connector-claude-code";
      writeFileSync(join(selection, "extensions", "extensions.json"), JSON.stringify({ extensions: [{
        pkg, version, source: "seeded", commands: [], provides: [{ kind: "connector", name: "claude" }],
      }] }));
      const installed = join(selection, "extensions", "node_modules", pkg);
      mkdirSync(installed, { recursive: true, mode: 0o700 });
      const installedManifest = join(installed, "package.json");
      writeFileSync(installedManifest, JSON.stringify({ name: pkg, version: "0.0.0" }));
      writeFileSync(repairPlan, installedManifest);
      const skew = await restored.start("startup-proof");
      assert.notEqual(skew.startupFailure, "connector-generation-mismatch");
      assert.equal(readFileSync(repairAttempts, "utf8"), "repair\nrepair\n");
      assert.equal(JSON.parse(readFileSync(installedManifest, "utf8")).version, version);
      assert.ok(existsSync(launched), skew.lastExit ?? skew.reason ?? "the Manager child did not start");
      assert.equal(readFileSync(launched, "utf8"), "started");
    } finally { await restored.close(); }
    // A sign-in prepares what the first Manager waits for, and starts none.
    const stores = ["daemon-runtimes", "app-manager-runtimes"].map(name => join(home, "daemon", name)), copies = () => stores.flatMap(store => existsSync(store) ? readdirSync(store) : []);
    for (const store of stores) rmSync(store, { recursive: true, force: true });
    rmSync(launched);
    const early = createInstalledManagers(home, version);
    try {
      early.prepare();
      assert.ok(early.connectorWriteBusy(), "a stop that keeps the agents waits for it");
      const until = Date.now() + 60_000;
      while (early.connectorWriteBusy() && Date.now() < until) await pause(25);
      const kept = copies();
      assert.equal(kept.length, 1, `one copy of the program: ${kept.join()}`);
      assert.deepEqual([existsSync(launched), early.hasLiveChild("startup-proof")], [false, false]);
      const begun = await early.start("startup-proof");
      assert.ok(existsSync(launched), begun.lastExit ?? begun.reason ?? "the Manager child did not start");
      assert.deepEqual(copies(), kept, "the start uses that copy");
    } finally { await early.close(); }
    console.log("PASS what the first Manager waits for is prepared ahead, without a start");
    // Connectors that have to be set up first, which takes two seconds here, or fails.
    const unfinished = join(globalConfigDir(), "installs", createHash("sha256").update(entry).digest("hex"), "sets", version, "cotal", "seed", "reconcile.cursor.json");
    const broken = join(home, "app-seed-broken");
    writeFileSync(entry, `import { existsSync, rmSync } from "node:fs";
      if (process.argv.slice(2).join(" ") !== "ext seed" || existsSync(${JSON.stringify(broken)})) process.exit(61);
      setTimeout(() => rmSync(${JSON.stringify(unfinished)}), 2_000);`);
    const again = () => { writeFileSync(unfinished, "{}"); rmSync(launched, { force: true }); };
    const slow = createInstalledManagers(home, version), space = "startup-proof";
    const turnedOff = async () => { await slow.disconnect(space, { local: true }); clearWithdrawal(home, space); };
    const shown = async (wanted: () => boolean) => { for (const end = Date.now() + 30_000; Date.now() < end && !wanted();) await pause(25); assert.ok(wanted(), JSON.stringify(slow.status(space))); };
    try {
      for (const [before, prepare] of [
        [undefined, async () => {}],
        ["stopped", turnedOff],
        ["refused", async () => { await turnedOff(); again(); writeFileSync(broken, ""); await slow.start(space); rmSync(broken); }],
      ] as const) {
        await prepare();
        if (before) assert.equal(slow.status(space).state, before);
        again();
        const seen: string[] = [];
        let over = false;
        const starting = slow.start(space).finally(() => { over = true; });
        while (!over) {
          const { state, startupPhase } = slow.status(space), now = startupPhase ? `${state}, ${startupPhase.kind}` : state;
          if (seen.at(-1) !== now) seen.push(now);
          await pause(25);
        }
        const begun = await starting;
        assert.ok(existsSync(launched), begun.lastExit ?? begun.reason ?? "the Manager child did not start");
        assert.deepEqual(seen.slice(0, 3), ["starting", "starting, connectors", "starting"], `it is on its way, and says what it waits for while that lasts (${before ?? "first"})`);
      }
      console.log("PASS a start says what it waits for when that takes more than a moment, however the space stood before");
      // An update holds the service back meanwhile, and then doesn't happen.
      await turnedOff();
      again();
      const starting = slow.start(space);
      await shown(() => slow.status(space).startupPhase?.kind === "connectors");
      const preparing = slow.prepareGenerationRestart("fixture");
      assert.equal((await starting).state, "restarting");
      await preparing;
      assert.equal(existsSync(launched), false, "nothing starts while the update holds it back");
      await slow.abortGenerationRestart("fixture");
      await shown(() => existsSync(launched));
      console.log("PASS a start that an update held back goes on after it");
    } finally { await slow.close(); }
    // A sign-in is called off, and the service ends or hands over, while what it began ahead of any Manager still runs.
    const runtime = mkdtempSync(join(tmpdir(), "mgr-")), { assertAvailable } = installedHost;
    installedHost.assertAvailable = async () => {};
    try {
      for (const way of process.platform === "linux" ? ["close", "handover"] as const : ["close"] as const) {
        rmSync(join(home, "daemon", spaceSegment(space)), { recursive: true, force: true });
        for (const store of stores) rmSync(store, { recursive: true, force: true });
        again();
        const services = createServiceConnections(home), noop = () => {};
        const worker = await createInstalledWorker(DAEMON_OWNER_PROTOCOLS, {
          opts: { paths: daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime }), sessionDir: home, version, independentManagerUnits: way === "handover",
            login: createLoginCoordinator({ sessionDir: home, establish: ({ signal }) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new IdpLoginCancelled()))) }) },
          machineHome: home, services, diskFull: createDiskFullState(noop), notifyStatusWatchers: noop,
          counters: { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0,
            connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0 },
        });
        try {
          worker.start(() => false, async () => {});
          await worker.settled();
          let attempt = "";
          worker.handle({ v: DAEMON_PROTOCOL_VERSION, id: "sign-in", op: "login-start", idp }, { write: async () => {}, replyTask: noop, loginStarted: id => { attempt = id; }, loginFinished: noop, restartOwner: () => "" });
          assert.equal((await worker.cancelLogin(attempt)).outcome, "cancelled");
          assert.equal(existsSync(unfinished), true, "the connectors are still being set up");
          if (way === "handover") {
            // From here the service looks like an installation that keeps its Managers over an update.
            Reflect.deleteProperty(globalThis, key);
            const end = await worker.quiesce().then(() => "handed over", (error: Error) => error.message);
            assert.equal(existsSync(unfinished), false, `the next service takes over only after that: ${end}`);
            assert.equal(end, "handed over");
            worker.resume();
          }
        } finally { await worker.close(() => false); await services.close(); Reflect.set(globalThis, key, Object.freeze({ logicalEntry: entry, loadedEntry: entry })); }
        assert.equal(existsSync(unfinished), false, `${way}: the service ends only after that`);
        // Only a service that ends its Managers with it copies the program in this checkout, so nothing can be seen of the handover here.
        if (way === "close") assert.deepEqual(copies(), [], "nothing further begins");
      }
      console.log("PASS the service neither ends nor hands over while something is prepared ahead of a first Manager");
    } finally { installedHost.assertAvailable = assertAvailable; rmSync(runtime, { recursive: true, force: true }); Reflect.deleteProperty(globalThis, key); }
    console.log("PASS failed connector repair persists a refusal without launching or retrying");
    console.log("PASS successful connector repair permits the Manager launch");
  }
} finally {
  await managers.close();
  closeBroker();
  dns.lookup = lookup;
  dns.promises.lookup = promiseLookup;
  syncBuiltinESMExports();
  process.argv[1] = oldArgv;
  process.execArgv.splice(0, process.execArgv.length, ...oldExec);
  if (oldHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = oldHome;
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldConfig;
  rmSync(home, { recursive: true, force: true });
}

/** Fake the native unit boundary; the service's launch, retry, and status paths are real. */
async function preProcessStartRows(home: string, idp: string): Promise<void> {
  const identitySpace = "identity-wait", diskSpace = "disk-wait";
  for (const space of [identitySpace, diskSpace]) {
    recordMesh({ space, server: "nats://127.0.0.1:4222", root: home, mode: "user", origin: "manual",
      ts: new Date().toISOString(), userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  }
  const runtime = mkdtempSync(join(tmpdir(), "mgr-"));
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  const diskFull = createDiskFullState(() => {});
  const hosted = createHostedManagers(home, undefined, undefined, undefined, { failed: diskFull.observe, wrote: diskFull.wrote }, paths);
  const native = { prepareLaunch: platformManagerHost.prepareLaunch, launch: platformManagerHost.launch, inactive: platformManagerHost.inactive, reap: platformManagerHost.reap };
  let preparations = 0, rechecks = 0;
  let inactive = false, looked: Promise<void> | undefined;
  const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  try {
    platformManagerHost.prepareLaunch = async where => {
      if (where.file === platformManagerHost.location(home, diskSpace, paths).file) { preparations++; throw full; }
    };
    platformManagerHost.launch = async () => { throw new ManagerUnitIdentityTimeout(); };
    platformManagerHost.inactive = async () => {
      rechecks++;
      await looked;
      if (inactive) return true;
      throw new Error("fixture: native unit identity is still unconfirmed");
    };
    platformManagerHost.reap = () => {};
    const before = Date.now();
    await hosted.start(identitySpace);
    const first = hosted.status(identitySpace);
    for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(hosted.start(identitySpace), /identity is still unconfirmed/);
    assert.ok(rechecks >= 3);
    const identity = hosted.status(identitySpace);
    assert.equal(identity.state, "starting");
    assert.equal(identity.reason, new ManagerUnitIdentityTimeout().message);
    assert.equal(identity.exitsInARow, undefined);
    assert.ok(typeof first.unitUnconfirmedSince === "number" && first.unitUnconfirmedSince >= before && first.unitUnconfirmedSince <= Date.now());
    assert.equal(identity.unitUnconfirmedSince, first.unitUnconfirmedSince, "rechecks keep the initial failure time");
    await assert.rejects(hosted.start(diskSpace), error => error === full);
    const deadline = Date.now() + 15_000;
    while ((preparations < 2 || hosted.status(diskSpace).state !== "restarting") && Date.now() < deadline) await pause(25);
    assert.ok(preparations >= 2, "the disk-full attempt is automatically retried");
    const disk = hosted.status(diskSpace);
    assert.equal(disk.state, "restarting");
    assert.equal(disk.exitsInARow, undefined);
    assert.equal(disk.unitUnconfirmedSince, undefined);
    assert.ok(diskFull.full());
    const rows = { identity, disk };
    console.log(`  COUNT pre_process_start_rows ${JSON.stringify(rows)}`);
    assert.ok(first.state === "starting" && !first.pid);
    // The unit later reports inactive. Adoption frees the retained unit, then starts again.
    inactive = true;
    // Until then it isn't known whether an agent host runs, so a status read waits for that.
    let found = () => {}, read = false;
    looked = new Promise(resolve => { found = resolve; });
    const lookedBefore = rechecks, attaching = hosted.attachUnits();
    const asked = hosted.refresh(identitySpace).then(() => { read = true; });
    for (const end = Date.now() + 15_000; rechecks === lookedBefore && Date.now() < end;) await pause(25);
    assert.ok(rechecks > lookedBefore, "the running agent hosts are being looked for");
    await pause(100);
    assert.equal(read, false, "it waits for the adoption");
    found();
    await Promise.all([attaching, asked]);
    await hosted.disconnect(identitySpace, { local: true });
    assert.equal(hosted.status(identitySpace).state, "stopped");
    assert.equal(hosted.status(identitySpace).unitUnconfirmedSince, undefined);
    await hosted.disconnect(diskSpace, { local: true });
    console.log("PASS unconfirmed unit keeps its first failure time across rechecks and clears it on removal");
    console.log("PASS disk full keeps its existing reason and automatic retry without the unit signal");
  } finally {
    await hosted.close();
    Object.assign(platformManagerHost, native);
    removeMeshes([identitySpace, diskSpace]);
    for (const space of [identitySpace, diskSpace]) rmSync(join(home, "daemon", spaceSegment(space)), { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  }
}
