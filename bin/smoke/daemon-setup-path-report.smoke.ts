/** `cotal daemon setup` progress lines for an already-installed unit across no-refresh, refresh+restart, and refresh+failed-restart. */
import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { generationOf, holdLifetime } from "../daemon/lifetime.js";

if (process.platform !== "linux") skipSuite("daemon-setup-path-report: Linux recording supervisor only");
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const cliEntry = join(repo, "bin/dist/cotal.js");
const version = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
const root = mkdtempSync(join(tmpdir(), "dspr-"));
/** The process of the agent host that answers. */
const HOST_PID = 4242;

const idpServer = createHttpServer((_req, res) => { res.writeHead(404).end("{}"); });
await new Promise<void>(resolve => idpServer.listen(0, "127.0.0.1", resolve));
const idp = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}/api/auth`;

interface CellOptions {
  readonly name: string;
  readonly refreshWanted: boolean;
  readonly startFails: boolean;
  readonly workflowProtocolSkew?: boolean;
}
const workflowWait = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space alpha to finish, which can take days if the run is paused.";

async function setupCli(dir: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, [cliEntry, "daemon", "setup", ...args], {
    cwd: dir, env: smokeTelemetryEnv(env), stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL",
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
  return { code, stdout, stderr };
}

/** The app's setup over its bridge, stopped once `reached`. */
async function cancelledSetup(dir: string, env: NodeJS.ProcessEnv, reached: () => boolean) {
  const child = spawn(process.execPath, [cliEntry, "daemon", "desktop"], {
    cwd: dir, env: smokeTelemetryEnv(env), stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL",
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const closed = new Promise<void>((resolve, reject) => { child.once("close", () => resolve()); child.once("error", reject); });
  child.stdin.write(`${JSON.stringify({ op: "setup", space: "alpha", idp })}\n`);
  for (const end = Date.now() + 30_000; !reached();) {
    assert.ok(Date.now() < end && child.exitCode === null, `setup didn't get that far: ${stdout}\n${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const from = performance.now();
  child.stdin.write('{"cancel":true}\n');
  await closed;
  const { ok, error } = stdout.trim().split("\n").map(line => JSON.parse(line)).find(frame => frame.event === "result");
  return { ok, native: error?.native, took: performance.now() - from };
}

async function checkDisabledSetup(dir: string, env: NodeJS.ProcessEnv, unit: string) {
  const warning = `The service is not enabled at boot and will not start automatically after a restart. Linger is off, so it will not keep running after logout. Ask an administrator to run \`sudo loginctl enable-linger smoke\`, then run \`systemctl --user enable --now ${unit}\` yourself.`;
  for (const args of [[], ["--space", "alpha"]]) {
    const label = args.length ? "space setup" : "account setup";
    const json = await setupCli(dir, env, ...args, "--json");
    assert.equal(json.code, 0, `${label}: ${json.stdout}\n${json.stderr}`);
    const doc = JSON.parse(json.stdout);
    assert.equal(doc.outcome, "ok", label);
    assert.equal(doc.result.unit, unit, label);
    assert.deepEqual(doc.warnings, [{ code: "TARGET_UNAVAILABLE", target: args.length ? { space: "alpha" } : { idp }, message: warning }], label);
    const plain = await setupCli(dir, env, ...args, "--plain");
    assert.equal(plain.code, 0, `${label}: ${plain.stdout}\n${plain.stderr}`);
    assert.ok(plain.stderr.includes(warning), `${label}: ${plain.stderr}`);
    assert.doesNotMatch(plain.stdout, /restarts on its own|reconnects after a restart/, label);
    if (args.length) assert.match(plain.stdout, /daemon service-status --space alpha/, label);
  }
}

async function runCell(opts: CellOptions): Promise<void> {
  const dir = join(root, opts.name);
  const home = join(dir, "home"), cotalHome = join(dir, "cotal"), config = join(dir, "config");
  const runtime = join(dir, "rt"), native = join(dir, "native"), extraBin = join(dir, "extra-bin"), scratch = join(dir, "tmp");
  for (const path of [home, cotalHome, config, runtime, native, extraBin, scratch]) mkdirSync(path, { recursive: true, mode: 0o700 });

  const basePath = [...new Set([native, ...(process.env.PATH ?? "").split(":").filter(isAbsolute)])].join(":");
  if (opts.refreshWanted) {
    writeFileSync(join(extraBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  const env: NodeJS.ProcessEnv = {
    PATH: opts.refreshWanted ? `${extraBin}:${basePath}` : basePath,
    HOME: home,
    USER: "smoke",
    LOGNAME: "smoke",
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_RUNTIME_DIR: runtime,
    TMPDIR: scratch,
    COTAL_HOME: cotalHome,
    COTAL_ALLOW_CHECKOUT_SEED: "1",
    COTAL_SKIP_CONNECTOR_SEED: "1",
    COTAL_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
  };
  // The app's setup takes the login shell's PATH, and a computer's own start files can replace the one that is handed over.
  for (const file of [".profile", ".zprofile"]) writeFileSync(join(home, file), `PATH='${env.PATH}'; export PATH\n`);

  const paths = daemonPaths(env, cotalHome);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });

  const unit = "cotal-daemon.service";
  const unitPath = join(config, "systemd", "user", unit);
  mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
  const initialUnit = [
    "[Unit]",
    "Description=Cotal machine daemon",
    "",
    "[Service]",
    "Type=notify",
    "NotifyAccess=all",
    "TimeoutStartSec=60",
    `Environment=PATH="${basePath}"`,
    "Environment=COTAL_DAEMON_NATIVE_SERVICE=1",
    `ExecStart="${process.execPath}" "${cliEntry}" "daemon" "serve"`,
    "Restart=always",
    "RestartSec=2",
    "TimeoutStopSec=90",
    "KillMode=mixed",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  writeFileSync(unitPath, initialUnit, { mode: 0o600 });
  const receiptPath = join(paths.state, "service-unit.json");
  writeFileSync(receiptPath, `${JSON.stringify({
    v: 1,
    mechanism: "systemd-user",
    unit,
    unitPath,
    unitSha256: createHash("sha256").update(initialUnit).digest("hex"),
    installedAt: new Date().toISOString(),
  })}\n`, { mode: 0o600 });

  const nativeCalls: string[] = [];
  const ops: string[] = [];
  let restarted = false;
  let catalogRefresh: "ok" | "failed" = "ok";
  /** What the space answers, and whether its agent host runs before setup asks for a start. */
  let spaceAnswer: Record<string, unknown> = { outcome: "ready-to-host" }, hostRuns = true;
  /** What the agent host says beside that it answers. */
  let hostSays: Record<string, unknown> = {};
  /** How the agent host stands when it is asked for the first time, where that differs from later. */
  let stoodBefore: Record<string, unknown> | undefined;
  /** The service started before an update, so it doesn't know the question about an agent host, though its worker is of this version. */
  let olderOwner = false;
  /** The request that gets no answer, what the service says when one is to be taken back, and the numbers of both. */
  let held: string | undefined, takesBack: "ok" | "refused" | "unknown-field" | "unknown" | "nothing" = "ok", switchedOn: string | undefined, startedBy: string | undefined, undone: string[] = [];

  const lifetime = holdLifetime(paths.lock);
  const daemon = createSocketServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    peer.on("data", chunk => {
      buffer += chunk;
      for (let nl; (nl = buffer.indexOf("\n")) !== -1;) {
        const req = JSON.parse(buffer.slice(0, nl)) as { id: string; v: number; op: string; hosting?: true; enabled?: boolean; undoes?: string };
        buffer = buffer.slice(nl + 1);
        ops.push(req.op);
        if (olderOwner && req.hosting !== undefined) {
          ops.push("hosting refused");
          peer.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "UNKNOWN_FIELD", message: 'unknown request field "hosting"' } })}\n`);
          continue;
        }
        if (req.op === "space-intent" && req.enabled) switchedOn = req.id;
        if (req.op === "manager-start") startedBy = req.id;
        if (req.undoes !== undefined) {
          undone.push(req.undoes);
          if (takesBack === "nothing") continue;
          if (takesBack !== "ok") {
            peer.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: takesBack === "refused" ? { code: "OPERATION_FAILED", message: "it stays on" }
              : takesBack === "unknown" ? { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "nobody can say" } : { code: "UNKNOWN_FIELD", message: 'unknown request field "undoes"' } })}\n`);
            continue;
          }
        } else if (req.op === held) continue;
        if (opts.workflowProtocolSkew && req.op === "managers-prepare-restart") {
          peer.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false,
            error: { code: "GENERATION_PENDING", message: workflowWait, remedy: workflowWait } })}\n`);
          continue;
        }
        if (req.op === "spaces") {
          peer.write(`${JSON.stringify({
            v: DAEMON_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            result: { spaces: [{ space: "alpha", label: "Alpha", mode: "user", idp }], signedInProviders: [idp], failedProviders: catalogRefresh === "ok" ? [] : [idp], refresh: catalogRefresh },
          })}\n`);
          continue;
        }
        const connectors = opts.refreshWanted && !restarted
          ? [{ agent: "claude", state: "unavailable", reason: "claude harness needs claude on PATH" }]
          : [{ agent: "claude", state: "available" }];
        const managers = [{ space: "alpha", state: "answering", pid: HOST_PID, instanceId: "mgr_1", connectors, ...hostSays }];
        if (req.op === "manager-start") hostRuns = true;
        const stood = req.op === "manager-status" ? stoodBefore : undefined;
        if (stood) stoodBefore = undefined;
        const spaceResult = req.op === "connect-check" ? { space: "alpha", ...spaceAnswer }
          : req.op === "manager-status" || req.op === "manager-start" ? stood ?? (hostRuns ? managers[0] : { space: "alpha", state: "stopped" })
          : undefined;
        const account = {
          idpUrl: idp,
          sub: "user_1",
          label: "smoke@example.test",
          computer: "smoke-host",
          machineId: "11111111-1111-4111-8111-111111111111",
          mode: "account",
          hostSupport: "supported",
          lastRegistration: new Date().toISOString(),
          spaces: [{ space: "alpha", desired: true, observed: "answering" }],
        };
        peer.write(`${JSON.stringify({
          v: DAEMON_PROTOCOL_VERSION,
          id: req.id,
          ok: true,
          result: spaceResult ?? {
            state: "ready",
            version,
            protocol: DAEMON_PROTOCOL_VERSION + (opts.workflowProtocolSkew ? 1 : 0),
            pid: process.pid,
            managers,
            account: { ...account, accounts: [account] },
          },
        })}\n`);
      }
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));

  const control = createHttpServer((req, res) => {
    nativeCalls.push(req.url!);
    if (req.url === "/start") {
      if (opts.startFails) {
        res.writeHead(500).end("unit start denied by fixture");
        return;
      }
      restarted = true;
    }
    res.end("ok");
  });
  await new Promise<void>(resolve => control.listen(0, "127.0.0.1", resolve));
  const controlPort = (control.address() as AddressInfo).port;

  writeFileSync(join(native, "systemctl"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});
  process.exit(0);
}
if (args.includes("show") && args.includes("--property=UnitFileState") && args.includes("--value")) {
  console.log(${JSON.stringify(opts.refreshWanted ? "enabled" : "disabled")});
  process.exit(0);
}
const op = ["daemon-reload", "enable", "stop", "start"].find(op => args.includes(op));
if (!op) process.exit(99);
fetch(${JSON.stringify(`http://127.0.0.1:${controlPort}/`)} + op).then(async r => {
  if (!r.ok) { console.error(await r.text()); process.exit(1); }
}).catch(() => process.exit(99));
`, { mode: 0o700 });
  writeFileSync(join(native, "loginctl"), `#!${process.execPath}
const op = process.argv[2];
if (op === "show-user") {
  console.log(${JSON.stringify(opts.refreshWanted ? "Linger=yes" : "Linger=no")});
  process.exit(0);
}
if (op !== "enable-linger") process.exit(99);
fetch(${JSON.stringify(`http://127.0.0.1:${controlPort}/enable-linger`)}).then(r => {
  if (!r.ok) process.exit(1);
}).catch(() => process.exit(99));
`, { mode: 0o700 });

  try {
    const { code, stdout, stderr } = await setupCli(dir, env, "--json");
    const serviceLines = stderr.trim().split("\n").filter(line => line.startsWith("service: "));
    const diskUnit = readFileSync(unitPath, "utf8");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as { unitSha256: string };

    assert.ok(!stderr.includes("it was left as it is"), `${opts.name}: setup must never print the untrue 'it was left as it is' claim: ${stderr}`);
    assert.ok(!stderr.includes("refreshed the pinned PATH from this invocation"), `${opts.name}: old refresh wording removed: ${stderr}`);

    if (opts.workflowProtocolSkew) {
      assert.equal(code, 0, stdout + stderr);
      const report = JSON.parse(stdout);
      assert.equal(report.outcome, "ok");
      assert.ok(report.result.steps.some((step: { step: string; outcome: string; detail: string }) => step.step === "install" && step.outcome === "pending" && step.detail === workflowWait));
      assert.ok(stderr.split(/\r?\n/).includes(workflowWait), stderr);
      assert.ok(ops.includes("managers-prepare-restart"));
      assert.deepEqual(nativeCalls, []);
      assert.equal(diskUnit, initialUnit);
      console.log("  ✓ workflow-protocol-skew: setup reports pending and leaves the daemon running");
      return;
    }

    if (!opts.refreshWanted) {
      assert.equal(code, 0, `${opts.name}: expected exit 0: ${stdout}\n${stderr}`);
      assert.deepEqual(serviceLines, [
        `service: ${unit} is already installed`,
        `service: the daemon answers at ${paths.socket}`,
      ], `${opts.name}: exact service progress lines when no refresh is planned`);
      assert.deepEqual(nativeCalls, [], `${opts.name}: no native reload/stop/start calls`);
      assert.equal(diskUnit, initialUnit, `${opts.name}: unit file untouched when no refresh runs`);
      const doc = JSON.parse(stdout) as { result: { steps: { step: string; outcome: string; detail: string }[] } };
      assert.deepEqual(
        doc.result.steps.filter(step => step.step === "install"),
        [{ step: "install", outcome: "already-installed", detail: `${unit} is already installed` }],
      );
      await checkDisabledSetup(dir, env, unit);
      assert.ok(ops.includes("space-intent") && ops.includes("manager-start"), "setup turned the space on and started its agent host");
      assert.ok(!ops.includes("register") && !ops.includes("service-connect"), "setup asks for no service registration of this computer");
      // The agent host is stopped, and the space isn't the one that this computer knew, or Cotal can't tell.
      for (const older of [false, true]) {
        olderOwner = older;
        const service = older ? "a service that started before the update" : "a service of this version";
        const asked = older ? ["connect-check", "hosting refused", "connect-check"] : ["connect-check"];
        const questions = (from: number) => ops.slice(from).filter(op => op === "connect-check" || op === "hosting refused");
        hostRuns = false;
        for (const [answer, native] of [
          [{ outcome: "account-mismatch", pinnedAccountPublicKey: "A", observedAccountPublicKey: "B", message: "another account" }, "ACCOUNT_MISMATCH"],
          [{ outcome: "local-state-error", reason: "saved-service-request", message: "the record can't be read" }, "SAVED_SERVICE_REQUEST"],
        ] as const) {
          spaceAnswer = answer;
          const from = ops.length, refused = await setupCli(dir, env, "--space", "alpha", "--json"), doc = JSON.parse(refused.stdout);
          assert.deepEqual([refused.code, doc.outcome, doc.error?.code, doc.error?.cause?.code], [2, "refused", "CONFLICT", native], `${service}: ${refused.stdout}`);
          assert.deepEqual(ops.slice(from).filter(op => !["status", "spaces", "connect-check", "hosting refused"].includes(op)), [], `${service}, ${native}: the space was not turned on and no start was asked for`);
          assert.deepEqual(questions(from), asked, `${service}, ${native}: the space was asked`);
          assert.doesNotMatch(refused.stderr, /^(connect|manager|connectors):/m, `${service}, ${native}: no line says that anything was started`);
        }
        spaceAnswer = { outcome: older ? "ready-to-register" : "ready-to-host" };
        const startsFrom = ops.length, started = await setupCli(dir, env, "--space", "alpha", "--json");
        assert.deepEqual([started.code, JSON.parse(started.stdout).result?.state], [0, "connected"], `${service}: ${started.stdout}`);
        assert.deepEqual(questions(startsFrom), asked, `${service}: the space was asked`);
        assert.ok(ops.slice(startsFrom).includes("space-intent") && ops.slice(startsFrom).includes("manager-start"), `${service}, the control: with the space it knew, setup starts the stopped agent host`);
        assert.ok(!ops.slice(startsFrom).includes("register"), `${service}: setup asks for no service registration of this computer`);
        console.log(`  ✓ ${service}: a space that isn't the one this computer knew, or that can't be told, is neither turned on nor started`);
      }
      olderOwner = false;
      // The agent host answers once the space is on. Only one that ran before is asked to look for its agent apps again.
      for (const [stood, before] of [
        [{ state: "answering", pid: HOST_PID }, true],
        [{ state: "starting", pid: HOST_PID }, true],
        [{ state: "stopped" }, false],
        [{ state: "starting", pid: HOST_PID + 1 }, false],
      ] as const) {
        spaceAnswer = { outcome: "ready-to-host" };
        stoodBefore = { space: "alpha", ...stood };
        const from = ops.length, done = await setupCli(dir, env, "--space", "alpha", "--json");
        assert.deepEqual([done.code, JSON.parse(done.stdout).result?.state], [0, "connected"], done.stdout);
        assert.deepEqual(ops.slice(from).filter(op => op === "space-intent" || op.startsWith("manager")),
          ["manager-status", "space-intent", "manager-status", ...(before ? ["manager-start"] : [])], `the host was ${JSON.stringify(stood)} before`);
      }
      console.log("  ✓ an agent host that ran before is asked to look again, whatever it was doing, and one that setup started isn't");
      // An agent host that has lost its space keeps the list of agent apps from before.
      const connection = { state: "unreachable", reason: "the broker did not answer" }, broken = [{ agent: "claude", state: "unavailable", reason: "the manifest is damaged" }];
      for (const [label, says, line, applications] of [
        ["lost, with an old failure", { connection, connectors: broken }, "not checked while the space can't be reached", undefined],
        ["lost, with an agent app", { connection }, "1 available", undefined],
        ["connected, with the failure", { connectors: broken }, "the manifest is damaged", { outcome: "unavailable", detail: "the manifest is damaged" }],
      ] as const) {
        hostSays = says;
        const done = await setupCli(dir, env, "--space", "alpha", "--json"), result = JSON.parse(done.stdout).result as { state: string; launchReady: boolean; steps: { step: string; outcome: string; detail: string }[] };
        assert.deepEqual([done.code, result.state, result.launchReady], [0, "connection" in says ? "connecting" : "connected", false], `${label}: ${done.stdout}`);
        assert.deepEqual(done.stderr.split(/\r?\n/).filter(one => one.startsWith("connectors: ")), [`connectors: ${line}`], `${label}: ${done.stderr}`);
        const step = result.steps.find(one => one.step === "applications");
        assert.deepEqual(step && { outcome: step.outcome, detail: step.detail }, applications, label);
      }
      hostSays = {};
      console.log("  ✓ while the space can't be reached, setup shows no old failure of an agent app");
      // The app's Cancel, at each request that turning a space on waits for.
      for (const [at, answer, nothingOn] of [
        ["manager-status", "ok", true],
        ["space-intent", "ok", true],
        ["manager-start", "ok", true],
        ["space-intent", "refused", false],
        ["space-intent", "unknown-field", false],
        // The service hasn't seen the request yet, or it started anew meanwhile.
        ["space-intent", "unknown", false],
        ["manager-start", "unknown", false],
        ["space-intent", "nothing", false],
      ] as const) {
        held = at; takesBack = answer; hostRuns = false; switchedOn = startedBy = undefined; undone = [];
        const from = ops.length, { ok, native, took } = await cancelledSetup(dir, env, () => ops.slice(from).includes(at)), label = `${at}, ${answer}`;
        assert.deepEqual([ok, native], [false, { code: "CANCELLED", ...(nothingOn ? { detail: { turnedOn: false } } : {}) }], label);
        assert.deepEqual(undone, at === "manager-status" ? [] : [switchedOn], `${label}: it names the request that turned the space on, once`);
        assert.equal(ops.slice(from).includes("space-intent"), at !== "manager-status", label);
        assert.equal(startedBy, at === "manager-start" ? switchedOn : undefined, `${label}: the start carries that request's name too`);
        assert.ok(took < (answer === "nothing" ? 10_000 : 5_000), `${label}: Cancel took ${Math.round(took)} ms`);
      }
      held = undefined;
      console.log("  ✓ Cancel ends each wait at once, has the service take the space back, and says that nothing is on only where the service said so");
      const discoveryAt = ops.length;
      const missingSetup = await setupCli(dir, env, "--space", "absent", "--json");
      const missing = JSON.parse(missingSetup.stdout).error;
      assert.equal(missingSetup.code, 2);
      assert.equal(missing.code, "TARGET_NOT_FOUND");
      catalogRefresh = "failed";
      const failedSetup = await setupCli(dir, env, "--space", "absent", "--json");
      const failed = JSON.parse(failedSetup.stdout).error;
      assert.equal(failedSetup.code, 2);
      assert.equal(failed.code, "DEPENDENCY_UNAVAILABLE");
      assert.ok(ops.slice(discoveryAt).every(op => ["status", "spaces", "connect-check"].includes(op)), "catalog refusals request no registration, sign-in, or Manager start");
      console.log("  ✓ catalog refusals preserve both exit codes and make no setup request after discovery");
      assert.match(missing.remedy, /`cotal daemon spaces`/, "an absent space points to listing the current catalog");
      assert.match(failed.remedy, /`cotal daemon spaces --refresh`/, "an incomplete catalog gives a refresh check");
      assert.doesNotMatch(missing.remedy + failed.remedy, /`cotal daemon setup\b/, "neither refusal asks to rerun the same setup immediately");
      console.log("  ✓ missing space and incomplete catalog suggest different read checks");
      assert.deepEqual(nativeCalls, [], `${opts.name}: observing disabled autostart does not change the service`);
      console.log(`  ✓ ${opts.name}: prints '${unit} is already installed' and leaves unit untouched`);
      return;
    }

    if (!opts.startFails) {
      assert.equal(code, 0, `${opts.name}: expected exit 0: ${stdout}\n${stderr}`);
      assert.deepEqual(serviceLines, [
        `service: ${unit} is already installed`,
        `service: the daemon answers at ${paths.socket}`,
        "service: waiting for hosted Managers to confirm readiness and an idle restart fence; readiness observation waits up to 15s",
        `service: updating ${unit} pinned PATH`,
        `service: restarted ${unit} with the updated PATH`,
      ], `${opts.name}: exact line order when refresh and restart both succeed`);
      assert.deepEqual(nativeCalls, ["/daemon-reload", "/stop", "/start"], `${opts.name}: reload, stop, start ran in order`);
      assert.ok(diskUnit.includes(`Environment=PATH="${[extraBin, basePath, join(home, ".local/bin"), join(home, ".opencode/bin"), join(home, ".pi/agent/bin")].join(":")}"`), `${opts.name}: unit file pins new PATH directory`);
      assert.equal(receipt.unitSha256, createHash("sha256").update(diskUnit).digest("hex"), `${opts.name}: receipt matches updated unit`);
      const doc = JSON.parse(stdout) as { result: { steps: { step: string; outcome: string; detail: string }[] } };
      assert.deepEqual(
        doc.result.steps.filter(step => step.step === "install"),
        [
          { step: "install", outcome: "already-installed", detail: `${unit} is already installed` },
          { step: "install", outcome: "path-refreshed", detail: `restarted ${unit} with the updated PATH` },
        ],
      );
      console.log(`  ✓ ${opts.name}: prints updating before rewrite and restarted after restart succeeds`);
      return;
    }

    assert.equal(code, 3, `${opts.name}: expected exit 3 on native start failure: ${stdout}\n${stderr}`);
    assert.deepEqual(serviceLines, [
      `service: ${unit} is already installed`,
      `service: the daemon answers at ${paths.socket}`,
      "service: waiting for hosted Managers to confirm readiness and an idle restart fence; readiness observation waits up to 15s",
      `service: updating ${unit} pinned PATH`,
    ], `${opts.name}: exact line order when refresh succeeds and restart fails (no 'restarted' line)`);
    assert.ok(!stderr.includes(`restarted ${unit} with the updated PATH`), `${opts.name}: must not claim unit restarted when start failed`);
    assert.deepEqual(nativeCalls, ["/daemon-reload", "/stop", "/start"], `${opts.name}: reload, stop, start attempted`);
    assert.ok(ops.includes("managers-abort-restart"), `${opts.name}: aborts restart fence after native failure`);
    assert.ok(diskUnit.includes(`Environment=PATH="${[extraBin, basePath, join(home, ".local/bin"), join(home, ".opencode/bin"), join(home, ".pi/agent/bin")].join(":")}"`), `${opts.name}: unit rewrite already occurred after 'updating' line`);
    assert.equal(receipt.unitSha256, createHash("sha256").update(diskUnit).digest("hex"), `${opts.name}: receipt matches rewritten unit`);
    const doc = JSON.parse(stdout) as { outcome: string; error?: { code: string; message: string } };
    assert.equal(doc.outcome, "unknown");
    assert.equal(doc.error?.code, "OPERATION_UNKNOWN");
    assert.equal(doc.error?.message, "the native daemon start did not confirm completion (unit start denied by fixture. Last evidence: no startup checkpoint received); it was not retried");
    console.log(`  ✓ ${opts.name}: prints updating before rewrite, omits restarted on failure, and preserves refusal`);
  } finally {
    await new Promise<void>(resolve => daemon.close(() => resolve()));
    lifetime.release();
    await new Promise<void>(resolve => control.close(() => resolve()));
    if (existsSync(paths.socket)) rmSync(paths.socket, { force: true });
  }
}

try {
  await runCell({ name: "no-refresh", refreshWanted: false, startFails: false });
  await runCell({ name: "refresh-and-restart-succeed", refreshWanted: true, startFails: false });
  await runCell({ name: "refresh-succeeds-restart-fails", refreshWanted: true, startFails: true });
  await runCell({ name: "workflow-protocol-skew", refreshWanted: false, startFails: false, workflowProtocolSkew: true });
} finally {
  await new Promise<void>(resolve => idpServer.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed: counted.cells(), failed: 0 });
