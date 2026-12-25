/**
 * The CLI's anonymous usage telemetry, driven through the built binary against a local HTTP intake
 * in a sandboxed home: one `command` event per command and one `install` event per UTC day at
 * `regular`, the exact `minimal` shape, nothing at `off` and under the environment opt-outs, no
 * argument or flag value in any body, the typed error code of a refusal, `cotal telemetry` itself
 * silent, an intake that never answers adding no more than its timeout and changing no exit code,
 * the refusals of a bad `COTAL_TELEMETRY` and a malformed settings file, `ci` false under `CI=false`
 * and `CI=0`, and the one-time notice under a real pty. No broker is started.
 *
 * Run: pnpm smoke:telemetry
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { acquireLock, createSpaceAuth, mintLifecycleUid } from "@cotal-ai/core";
import { assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, listenOn, onFreePort } from "@cotal-ai/smoke-kit";
import { acquireMaintenanceLock, authDir, canonicalLocalProcessPath, CommandFailure, ConnectRefusal, maintenancePaths, MANAGER_PIDFILE, MeshTargetError, recordEnvironmentOptOut, releaseMaintenanceLock, renewalRecordPath, saveSpaceAuth, spaceSegment, userAuthStateDir } from "@cotal-ai/workspace";
import { scrubErrorText, telemetryErrorText } from "../src/telemetry.js";
import { liveServicesRefusal } from "../src/commands/down-services.js";
import { cardsWithoutLiveDelivery, invalidTeamChannelCards } from "../src/lib/team-deploy-inspection.js";
import { recordedProcessRefusal } from "../src/commands/service-registry.js";
import { membershipConversionRefusal } from "../src/commands/up-stores.js";
import { clean, cotalPty, wait } from "./_console-pty.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";
import { checkTelemetryExitLatency } from "./_telemetry-exit-latency.js";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();
const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR" && k !== "DO_NOT_TRACK" && k !== "CI"));
const homes: string[] = [];
const servers: Server[] = [];
process.on("exit", () => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
  for (const server of servers) server.close();
});

type Body = Record<string, unknown>;
const { server: intake, received, url, waitForCommand } = await openTelemetryIntake();
servers.push(intake);
// A black hole: it accepts the connection and never answers, so the client's timeout is what ends the send.
const blackHole = createServer(() => {});
servers.push(blackHole);
const blackHolePort = await onFreePort((p) => listenOn(blackHole, p));

/** A fresh sandboxed home with its own project dir; `run` executes the built binary in it. */
function sandbox(projectName = "project") {
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-"));
  homes.push(home);
  const project = join(home, projectName);
  mkdirSync(project);
  const env = { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", COTAL_TELEMETRY_URL: url, SHELL: "/bin/zsh", TERM_PROGRAM: "smoke-term" };
  const settingsPath = join(home, ".cotal", "telemetry.json");
  // Asynchronous, so the intake in this process keeps answering while the child runs.
  const run = async (args: string[], extra: Record<string, string | undefined> = {}, entry = [BIN], input?: string, node = process.execPath) => {
    const before = received.length;
    const started = Date.now();
    const childEnv: NodeJS.ProcessEnv = { ...env, ...extra };
    const options = { cwd: project, env: childEnv };
    // This suite owns no stack. It inspects shutdown diagnostics but must never run a shutdown.
    assertSmokeSandboxDown(undefined, args, options);
    // Stdin ends at once unless the check gives it input, so a child reads end-of-file as from /dev/null.
    const child = spawn(node, [...entry, ...args], { ...options, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
    child.stdin.end(input);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    const elapsed = Date.now() - started;
    if (options.env.COTAL_TELEMETRY_URL === url && !["1", "true"].includes(options.env.DO_NOT_TRACK?.toLowerCase() ?? "") &&
      options.env.COTAL_TELEMETRY_DISABLED !== "1" && options.env.COTAL_TELEMETRY !== "off" && args[0] !== "telemetry" && existsSync(settingsPath)) {
      try {
        if (options.env.COTAL_TELEMETRY || settings().level !== "off") await waitForCommand(before);
      } catch { /* The malformed settings cases assert their refusal below. */ }
    }
    let envelope: Body | undefined;
    try { envelope = JSON.parse(stdout) as Body; } catch { envelope = undefined; }
    return { status, stdout, stderr, envelope, elapsed, sent: received.slice(before) };
  };
  const settings = () => JSON.parse(readFileSync(settingsPath, "utf8")) as Body;
  return { home, project, env, settingsPath, run, settings };
}
/** The text of each string or template literal that starts with `✗ `, with each interpolation as `${}`. */
function failureLiterals(source: string): string[] {
  const read = (at: number): { text: string; end: number } => {
    const quote = source[at]!;
    let text = "", i = at + 1;
    while (i < source.length && source[i] !== quote) {
      if (source[i] === "\\") { text += source[i + 1]; i += 2; continue; }
      if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
        let depth = 1;
        i += 2;
        while (depth > 0 && i < source.length) {
          const ch = source[i]!;
          if (ch === "\"" || ch === "'" || ch === "`") { i = read(i).end; continue; }
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
          i++;
        }
        text += "${}";
        continue;
      }
      text += source[i++];
    }
    return { text, end: i + 1 };
  };
  const found: string[] = [];
  for (let i = 0; i < source.length; i++) {
    if ((source[i] === "\"" || source[i] === "`") && source.startsWith("✗ ", i + 1)) found.push(read(i).text.slice(2));
  }
  return found;
}
const shown = (r: { status: number | null; stdout: string; stderr: string }) => ({ status: r.status, stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400) });
const keysOf = (body: Body | undefined) => (body ? Object.keys(body).sort().join(",") : "");
const sameKeys = (body: Body | undefined, keys: readonly string[]) => keysOf(body) === [...keys].sort().join(",");

// Settle: the intake records a body when the request ends, which can land a tick after the child exits.
const settled = () => wait(150);

const COMMON = ["v", "installId", "level", "event", "version", "os", "arch", "node", "ci"];
const MINIMAL = [...COMMON, "command", "outcome", "exitCode", "durationMs"];
const REGULAR = [...MINIMAL, "account", "subcommand", "flags", "errorCode", "errorMessage", "errorStack", "interactive", "shell", "terminal"];
const INSTALL = [...COMMON, "account", "osRelease", "packageManager", "installMethod", "connectors", "extensions", "runtimes", "meshes", "hostedMesh", "uptimeDays"];

{
  const s = sandbox("private-node-only"), node = join(s.project, process.platform === "win32" ? "node.exe" : "node");
  // An empty PATH alone still allows the npm bundled with the invoking Node.
  copyFileSync(process.execPath, node);
  for (const level of ["regular", "minimal"]) {
    const r = await s.run(["update", "--self"], { PATH: s.project, COTAL_TELEMETRY: level, COTAL_NO_UPDATE_CHECK: "1" }, [BIN], undefined, node);
    const events = r.sent.filter(body => body.event === "command"), [event] = events;
    check(`self-update reports missing npm at ${level} without sending the search path`,
      r.status === 1 && r.stderr.includes("npm is not on PATH") && events.length === 1 && event?.exitCode === 1 && event.outcome === "error" &&
      !JSON.stringify(r.sent).includes("private-node-only") && (level === "minimal" ? sameKeys(event, MINIMAL) :
        event.errorCode === "DEPENDENCY_UNAVAILABLE" && event.errorMessage === "npm is not on PATH" && event.errorStack === null), shown(r));
  }
}

{
  const s = sandbox(), space = "fixture-policy-space", role = "fixture-reviewer";
  const allowed = "fixture-allowed-model", model = "fixture-denied-model";
  const server = `nats://127.0.0.1:${await freePort()}`, file = join(s.project, "fixture-persona.md");
  mkdirSync(join(s.project, ".cotal"), { recursive: true });
  writeFileSync(join(s.project, ".cotal", "config.json"), JSON.stringify({ modelPolicy: { [role]: { models: [allowed] } } }));
  writeFileSync(file, `---\nname: policy-probe\nrole: ${role}\n---\nFixture.\n`);
  const added = await s.run(["space", "add", space, "--mode", "open", "--server", server, "--root", s.project, "--force", "--json"], { COTAL_TELEMETRY: "off" });
  check("prepare the isolated model policy registration", added.status === 0);
  for (const level of ["regular", "minimal"]) {
    const r = await s.run(["spawn", "--foreground", "--file", file, "--server", server, "--harness", "claude", "--model", model], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(row => row.event === "command"), [event] = events;
    check(`foreground model policy explains the refusal locally at ${level}`, r.status === 1 && r.stderr.includes(`modelPolicy.${role}`) && r.stderr.includes(allowed) && r.stderr.includes("The seat was not launched"));
    check(`foreground model policy reports a refusal without policy details at ${level}`, events.length === 1 && event?.command === "spawn" && event.exitCode === 1 && event.outcome === "refused" &&
      (level === "minimal" ? sameKeys(event, MINIMAL) : event.errorCode === "USAGE_INVALID" && event.errorMessage === "the local model policy refused the foreground launch" && event.errorStack === null) &&
      ![file, space, role, allowed, model].some(value => JSON.stringify(r.sent).includes(value)));
  }
}

{
  const s = sandbox("private-inventory-root"), space = "private-inventory-space";
  const prepared = await s.run(["space", "create", space, "--root", s.project, "--json"], { COTAL_TELEMETRY: "off" });
  const args = ["service", "list", "--space", space, "--json"];
  const clean = await s.run(args, { COTAL_TELEMETRY: "regular" });
  const [cleanEvent] = clean.sent.filter(row => row.event === "command");
  check("readable service inventory has no failure diagnostic", prepared.status === 0 && clean.status === 0 && clean.envelope?.completeness === "complete" && cleanEvent?.errorCode === null && cleanEvent.errorMessage === null);
  const record = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: s.project, space });
  mkdirSync(record, { recursive: true });
  for (const level of ["regular", "minimal"]) {
    const r = await s.run(args, { COTAL_TELEMETRY: level });
    const events = r.sent.filter(row => row.event === "command"), [event] = events;
    check(`unreadable service inventory remains partial at ${level}`, r.status === 4 && r.envelope?.completeness === "partial" &&
      (r.envelope.error as Body | undefined)?.code === "OPERATION_PARTIAL" && (r.envelope.warnings as Body[] | undefined)?.some(w => w.code === "LOCAL_PROCESS_UNREADABLE") === true && lstatSync(record).isDirectory());
    check(`unreadable service inventory sends no local details at ${level}`, events.length === 1 && event?.command === "service" && event.exitCode === 4 && event.outcome === "error" &&
      ![s.project, space].some(value => JSON.stringify(r.sent).includes(value)) && (level === "minimal" ? sameKeys(event, MINIMAL) :
        event.errorCode === "OPERATION_PARTIAL" && event.errorMessage === "a local process record could not be read for the service inventory" && event.errorStack === null));
  }
}

{
  const s = sandbox("private-whoami-root"), space = "private-whoami-space";
  const recorded = `nats://127.0.0.1:${await freePort()}`;
  const alternate = recorded.replace("127.0.0.1", "127.0.0.2");
  const added = await s.run(["space", "add", space, "--mode", "open", "--server", recorded, "--root", s.project, "--force", "--json"]);
  check("prepare an unchecked identity registration", added.status === 0 && recorded !== alternate);
  for (const [address, warning, diagnostic] of [
    [recorded, "MODE_NOT_CHECKED", "the registered identity mode was not checked against the broker"],
    [alternate, "BROKER_NOT_PROBED", "the selected space is not registered at the requested broker address"],
  ] as const) {
    for (const level of ["regular", "minimal"]) {
      const r = await s.run(["whoami", "--space", space, "--server", address, "--json"], { COTAL_TELEMETRY: level });
      const events = r.sent.filter(row => row.event === "command"), [event] = events;
      const payload = JSON.stringify(r.sent);
      check(`partial whoami preserves the local ${warning} warning at ${level}`, r.status === 4 && r.envelope?.completeness === "partial" &&
        (r.envelope.error as Body | undefined)?.code === "OPERATION_PARTIAL" && (r.envelope.warnings as Body[] | undefined)?.some(w => w.code === warning) === true);
      check(`partial whoami reports ${warning} safely at ${level}`, events.length === 1 && event?.command === "whoami" && event.exitCode === 4 && event.outcome === "error" &&
        ![s.project, space, recorded, alternate].some(detail => payload.includes(detail)) && (level === "minimal" ? sameKeys(event, MINIMAL)
          : event.errorCode === "OPERATION_PARTIAL" && event.errorMessage === diagnostic && event.errorStack === null),
        { exit: r.status, eventCount: events.length, outcome: event?.outcome, code: event?.errorCode, blankMessage: event?.errorMessage === null });
    }
  }
}

for (const [renewalUnreadable, level] of [[false, "regular"], [true, "regular"], [true, "minimal"]] as const) {
  const s = sandbox("fixture-private-doctor-root"), space = "fixture-private-doctor-space";
  const record = renewalRecordPath(s.project, space), marker = "fixture private invalid renewal contents";
  mkdirSync(join(s.project, ".cotal"), { recursive: true });
  if (renewalUnreadable) {
    mkdirSync(authDir(s.project), { recursive: true, mode: 0o700 });
    saveSpaceAuth(authDir(s.project), await createSpaceAuth(space));
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, marker, { mode: 0o600 });
  }
  const r = await s.run(["doctor", "auth", "--json"], { COTAL_TELEMETRY: level });
  const events = r.sent.filter(row => row.event === "command"), [event] = events;
  const result = r.envelope?.result as Body | undefined, repair = result?.repair as Body | undefined;
  const diagnosis = renewalUnreadable ? "the credential renewal record could not be read" : "no local credential scope was established";
  const payload = JSON.stringify(r.sent);
  check(`partial doctor auth distinguishes ${renewalUnreadable ? "unreadable renewal" : "missing scope"} at ${level}`,
    r.status === 4 && r.envelope?.outcome === "partial" && (r.envelope.error as Body | undefined)?.code === "OPERATION_PARTIAL" &&
    r.envelope.completeness === (renewalUnreadable ? "partial" : "not-checked") && repair?.requested === false &&
    (renewalUnreadable ? (result?.renewal as Body | undefined)?.state === "unreadable" && readFileSync(record, "utf8") === marker : result?.credentialScope === "not-established") &&
    events.length === 1 && event?.command === "doctor" && event.outcome === "error" && event.exitCode === 4 &&
    !payload.includes(s.project) && !payload.includes(space) && !payload.includes(marker) && (level === "minimal" ? sameKeys(event, MINIMAL)
      : event.subcommand === "auth" && event.errorCode === "OPERATION_PARTIAL" && event.errorMessage === diagnosis && event.errorStack === null),
    { exit: r.status, outcome: event?.outcome, code: event?.errorCode });
}

{
  const marker = "fixture-private-login-approval";
  let port: number, status: number, reply: string, polls: number, grants = 0, grantStatus = 200;
  const provider = createServer((req, res) => {
    req.resume();
    const grant = req.url === `/api/${marker}/device/code`;
    if (!grant && req.url !== `/api/${marker}/device/token`) { res.writeHead(404).end(); return; }
    if (grant) grants++; else polls++;
    const verification = `http://127.0.0.1:${port}/${marker}`;
    res.writeHead(grant ? grantStatus : status, { "content-type": "application/json" }).end(JSON.stringify(grant && grantStatus === 200 ? {
      device_code: marker, user_code: marker, verification_uri: verification,
      verification_uri_complete: `${verification}?code=${marker}`, expires_in: 2.5, interval: 1,
    } : { error: reply, error_description: marker }));
  });
  servers.push(provider);
  port = await onFreePort(p => listenOn(provider, p));
  for (const [label, pollStatus, pollReply, level] of [
    ["local deadline", 400, "authorization_pending", "regular"],
    ["provider expiry", 400, "expired_token", "regular"],
    ["provider expiry", 400, "expired_token", "minimal"],
    ["provider denial", 400, "access_denied", "regular"],
    ["provider denial", 400, "access_denied", "minimal"],
    ["unanswered provider", 503, "fixture_unavailable", "regular"],
  ] as const) {
    status = pollStatus; reply = pollReply; polls = 0;
    const r = await sandbox().run(["login", "--idp", `http://127.0.0.1:${port}/api/${marker}`, "--no-browser", "--plain"], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(row => row.event === "command"), [event] = events;
    const denied = pollReply === "access_denied";
    const diagnostic = denied ? "the device approval was denied" : "the device code expired before approval";
    const local = denied ? "the sign-in was denied at the verification page" : "the device code expired";
    check(`login keeps ${label} classified at ${level}`, polls > 0 && events.length === 1 && event?.command === "login" &&
      event.outcome === "refused" && event.exitCode === r.status && (pollStatus === 400
        ? r.status === 1 && r.stderr.includes(local) && r.stderr.includes(marker) &&
          !JSON.stringify(r.sent).includes(marker) && (level === "minimal" ? sameKeys(event, MINIMAL)
            : event.errorCode === (denied ? "PERMISSION_DENIED" : "AUTH_REQUIRED") && event.errorMessage === diagnostic && event.errorStack === null)
        : r.status === 2 && r.stderr.includes("answered HTTP 503 while waiting for approval") && event.errorCode === "DEPENDENCY_UNAVAILABLE"),
    { exit: r.status, polls, outcome: event?.outcome, code: event?.errorCode });
  }
  grantStatus = 400;
  reply = "invalid_client";
  for (const level of ["regular", "minimal"]) {
    grants = 0; polls = 0;
    const s = sandbox();
    const r = await s.run(["login", "--idp", `http://127.0.0.1:${port}/api/${marker}`, "--no-browser", "--plain"], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(row => row.event === "command"), [event] = events;
    const local = r.status === 1 && r.stderr.includes("refused the device authorization") && r.stderr.includes(marker) &&
      !existsSync(join(s.home, ".cotal", "idp-sessions.json"));
    check(`login classifies refusal before device approval at ${level}`, local && grants === 1 && polls === 0 &&
      events.length === 1 && event?.command === "login" && event.exitCode === 1 && event.outcome === "error" &&
      !JSON.stringify(r.sent).includes(marker) && (level === "minimal" ? sameKeys(event, MINIMAL)
        : event.errorCode === "OPERATION_FAILED" && event.errorMessage === "the provider refused to start device authorization" && event.errorStack === null),
    { exit: r.status, local, grants, polls, count: events.length, outcome: event?.outcome, code: event?.errorCode });
  }
}

for (const level of ["regular", "minimal"]) {
  const s = sandbox(), runtime = join(s.home, "runtime"), space = "fixture-private-update-space";
  mkdirSync(runtime, { mode: 0o700 });
  const r = await s.run(["update", "--space", space], { COTAL_TELEMETRY: level, COTAL_NO_UPDATE_CHECK: "1", XDG_RUNTIME_DIR: runtime });
  const commands = r.sent.filter(row => row.event === "command"), [event] = commands;
  check(`update keeps the continuity target refusal classified at ${level}`,
    r.status === 1 && r.stderr.includes("running manager continuity check:") && r.stderr.includes(space) &&
    !r.stdout.includes("Built-in connectors and extensions") && commands.length === 1 && event?.command === "update" &&
    event.exitCode === 1 && event.outcome === "refused" && !JSON.stringify(r.sent).includes(space) && (level === "minimal"
      ? sameKeys(event, MINIMAL)
      : event.errorCode === "TARGET_NOT_FOUND" && event.errorMessage === "the Manager continuity check could not access its target" && event.errorStack === null),
    { exit: r.status, outcome: event?.outcome, code: event?.errorCode, diagnostic: event?.errorMessage });
}

{
  const s = sandbox(), marker = "fixture-private-subcommand", word = `unlisted-wrong"${marker}`;
  for (const [label, command, parent, json] of [
    ["text", "space", [], false], ["JSON", "space", [], true], ["nested", "endpoint", ["work"], false],
  ] as const) {
    const r = await s.run([command, ...parent, word, ...(json ? ["--json"] : [])]);
    const events = r.sent.filter(row => row.event === "command");
    const [event] = events;
    const error = r.envelope?.error as Body | undefined;
    const local = json ? r.stderr === "" && error?.code === "USAGE_INVALID" && typeof error.message === "string" && error.message.includes(word)
      : r.stdout === "" && r.stderr.includes(word);
    const sentMarker = JSON.stringify(r.sent).includes(marker);
    check(`an unknown subcommand keeps the refused word local (${label})`, r.status === 1 && local && !sentMarker && events.length === 1 &&
      event?.command === command && event.subcommand === (parent[0] ?? null) && event.outcome === "refused" && event.exitCode === 1 &&
      event.errorCode === "USAGE_INVALID" && event.errorMessage === "unknown subcommand" && event.errorStack === null,
      { status: r.status, local, sentMarker, events: events.length });
  }
}

{
  const s = sandbox(), file = "fixture-private-workflow.cotal.js";
  writeFileSync(join(s.project, file), "const = ;");
  const r = await s.run(["run", "validate", file, "--json"]), event = r.sent.find(row => row.event === "command");
  check("invalid workflow findings stay local while telemetry matches the refusal", r.status === 1 && r.envelope?.outcome === "refused" && r.stdout.includes("SCHEMA_INVALID") && r.stdout.includes(file) &&
    event?.outcome === "refused" && event.errorCode === "SCHEMA_INVALID" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(file), shown(r));
}

{
  const s = sandbox("private workflow root"), space = "stopped-workflow", dir = join(s.env.COTAL_HOME, "meshes");
  const file = join(dir, `${spaceSegment(space)}.json`), server = `nats://127.0.0.1:${await freePort()}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ space, root: s.project, server, mode: "open", origin: "up", ts: new Date().toISOString() }), { mode: 0o600 });
  writeFileSync(join(s.project, "test.cotal.js"), 'log("fixture");');
  const r = await s.run(["run", "start", "test.cotal.js", "--space", space, "--json"]);
  const event = r.sent.find(row => row.event === "command");
  check("a refused workflow start masks the entire known project path in telemetry", r.status === 2 && r.stdout.includes(s.project.replaceAll("\\", "\\\\")) &&
    event?.exitCode === 2 && event.errorCode === "TARGET_UNAVAILABLE" && typeof event.errorMessage === "string" &&
    event.errorMessage.includes("recorded at <path> but not running") && !JSON.stringify(r.sent).includes("workflow root"), shown(r));
}

if (process.platform === "linux") {
  const s = sandbox(), runtime = mkdtempSync(join(tmpdir(), "d private-suffix-"));
  homes.push(runtime);
  const r = await s.run(["daemon", "status", "--json"], { XDG_RUNTIME_DIR: runtime });
  const error = r.envelope?.error as Body | undefined;
  const event = r.sent.find(row => row.event === "command");
  check("a refused daemon status keeps its full socket path and recovery advice local",
    r.status === 2 && error?.code === "TARGET_UNAVAILABLE" && typeof error.remedy === "string" && r.stdout.includes(runtime) &&
    event?.outcome === "refused" && event.errorCode === "TARGET_UNAVAILABLE" &&
    event.errorMessage === "no daemon answered at the selected local endpoint" && event.errorStack === null &&
    !JSON.stringify(r.sent).includes("private-suffix"), shown(r));
}

if (process.platform === "linux") {
  const s = sandbox(), marker = "private-socket-suffix", runtime = mkdtempSync(join(tmpdir(), `d ${marker}-`));
  homes.push(runtime);
  const dir = join(runtime, "cotal"), path = join(dir, "daemon.sock");
  mkdirSync(dir, { mode: 0o700 });
  let connections = 0;
  const listener = createSocketServer(socket => { connections++; socket.destroy(); });
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(path, resolve));
  try {
    chmodSync(path, 0o600);
    const before = lstatSync(path);
    const r = await s.run(["daemon", "serve", "--json"], { XDG_RUNTIME_DIR: runtime });
    const after = lstatSync(path, { throwIfNoEntry: false });
    const error = r.envelope?.error as Body | undefined;
    const event = r.sent.find(row => row.event === "command");
    check("daemon serve refuses an unrecorded socket after one probe, preserving it and reporting local recovery",
      r.status === 2 && error?.code === "CONFLICT" && typeof error.message === "string" && error.message.includes(path) &&
      error.message.includes("a connect to it was answered") && (error.cause as Body | undefined)?.code === "ALREADY_RUNNING" &&
      typeof error.remedy === "string" && error.remedy.startsWith("find that process with `ss -xlp` or `fuser ") &&
      error.remedy.includes(path) && error.remedy.endsWith("and stop it; then run `cotal daemon serve` again") &&
      connections === 1 && after?.isSocket() === true && after.dev === before.dev && after.ino === before.ino &&
      after.mode === before.mode && after.uid === before.uid, { ...shown(r), connections, remedy: error?.remedy });
    check("daemon serve reports an occupied endpoint without sending its socket path, UID or stack",
      event?.command === "daemon" && event.subcommand === "serve" && event.outcome === "refused" && event.exitCode === 2 &&
      event.errorCode === "CONFLICT" && event.errorMessage === "the selected daemon endpoint was already occupied" &&
      event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}

if (process.platform !== "win32") {
  const s = sandbox(), cfg = join(s.home, "fixture-update-config");
  mkdirSync(cfg);
  chmodSync(cfg, 0o707);
  const r = await s.run(["update"], { XDG_CONFIG_HOME: cfg }), event = r.sent.find(row => row.event === "command");
  check("update reports a config folder permission refusal without collecting its path", r.status === 1 && r.stderr.includes("config folder protection:") && r.stderr.includes("chmod o-w") && r.stderr.includes("fixture-update-config") &&
    event?.outcome === "refused" && event.errorCode === "PERMISSION_DENIED" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes("fixture-update-config"), shown(r));
}

{
  const s = sandbox(), dir = join(s.env.COTAL_HOME, "meshes"), name = "fixture private registration.json";
  const file = join(dir, name), runtimeDir = join(s.home, "runtime");
  mkdirSync(dir, { recursive: true });
  mkdirSync(runtimeDir, { mode: 0o700 });
  writeFileSync(file, "{", { mode: 0o600 });
  const r = await s.run(["update"], { npm_config_offline: "true", XDG_RUNTIME_DIR: runtimeDir });
  const event = r.sent.find(row => row.event === "command");
  check("update reports a blocked Manager continuity check without collecting the registry path",
    r.status === 1 && r.stderr.includes("running manager continuity check:") && r.stderr.includes(name) &&
    !r.stdout.includes("Built-in connectors and extensions") && readFileSync(file, "utf8") === "{" &&
    event?.outcome === "refused" && event.errorCode === "SCHEMA_INVALID" &&
    event.errorMessage === "the mesh registry could not be read during the Manager continuity check" &&
    event.errorStack === null && !JSON.stringify(r.sent).includes(name), shown(r));
}

{
  // An update child whose parent pid is not its launcher refuses before it reads npm or the network.
  // Nothing records a failure on that path, so the event carries the line the person saw.
  const s = sandbox(), version = (JSON.parse(readFileSync(join(dirname(BIN), "..", "package.json"), "utf8")) as { version: string }).version;
  const r = await s.run(["update"], { COTAL_UPDATE_TARGET_VERSION: version, COTAL_UPDATE_PARENT: "1", npm_config_offline: "true" });
  const event = r.sent.find(row => row.event === "command" && row.command === "update");
  const line = "invalid global update child binding: parent pid does not match the launching process; refusing to mutate extensions";
  check("a failed update without a recorded failure reports the fixed reason for the line it printed",
    r.status === 1 && r.stderr.includes(line) && event?.outcome === "error" && event.exitCode === 1 &&
    event.errorCode === "OPERATION_FAILED" && event.errorMessage === "invalid global update child binding" && event.errorStack === null,
    { ...shown(r), code: event?.errorCode, diagnostic: event?.errorMessage });
}

for (const unmatched of [false, true]) {
  // The printed line carries a private-scope package and a registry host without a scheme, which
  // the generic masker cannot recognise. The event carries a fixed reason or none, never the line.
  const s = sandbox();
  const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-printed-reason.fixture.ts")];
  mkdirSync(s.env.XDG_CONFIG_HOME, { mode: 0o700 });
  const r = await s.run([], { COTAL_TELEMETRY: "regular", SMOKE_PRINTED_REASON: unmatched ? "unmatched" : "mapped", APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
  const event = r.sent.find(row => row.event === "command" && row.command === "update"), sent = JSON.stringify(r.sent);
  check(unmatched ? "a failed update whose printed line has no known reason sends its code only" : "a failed update sends the fixed reason of its printed line's leading words and none of its values",
    r.status === 1 && r.stderr.includes("@private-scope/agent-tools from registry.internal:4873") &&
    r.stderr.includes(unmatched ? "✗ @cotal-ai/fixture-extension: could not verify" : "✗ could not read installed extensions: connector installs: staged pre-install check refused:") &&
    event?.outcome === "error" && event.exitCode === 1 && event.errorCode === "OPERATION_FAILED" && event.errorStack === null &&
    event.errorMessage === (unmatched ? null : "could not read installed extensions") &&
    !sent.includes("private-scope") && !sent.includes("registry.internal"),
    { ...shown(r), code: event?.errorCode, diagnostic: event?.errorMessage });
}

{
  // The same visible staged refusal from the parent's own timeout and from a child's stderr. Only a type the
  // parent set selects the timeout reason; words a child printed select nothing beyond the first level.
  const events: Record<string, Record<string, unknown> | undefined> = {};
  const line = "staged pre-install check refused: selected execution did not confirm cotal-ai@99.0.0: entry verification timed out after 300 seconds; no installed packages were replaced";
  let sameLine = true;
  for (const source of ["parent", "child"]) {
    const s = sandbox();
    const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-staged-reason.fixture.ts")];
    mkdirSync(s.env.XDG_CONFIG_HOME, { mode: 0o700 });
    const r = await s.run([], { COTAL_TELEMETRY: "regular", SMOKE_STAGED_SOURCE: source, APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
    sameLine &&= r.status === 1 && r.stderr.includes(line);
    events[source] = r.sent.find(row => row.event === "command" && row.command === "update");
  }
  check("a staged timeout's reason comes from the parent's typed timeout, never from the same words on a child's stderr",
    sameLine && events.parent?.errorCode === "OPERATION_FAILED" && events.child?.errorCode === "OPERATION_FAILED" &&
    events.parent?.errorMessage === "staged pre-install check refused: entry verification timed out" &&
    events.child?.errorMessage === "staged pre-install check refused",
    { sameLine, parent: events.parent?.errorMessage, child: events.child?.errorMessage });
}

{
  // A line whose leading words come from a value (here the daemon's generation wait) cannot select a reason,
  // even when it starts with another failure's opening words.
  const s = sandbox();
  const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-value-reason.fixture.ts")];
  mkdirSync(s.env.XDG_CONFIG_HOME, { mode: 0o700 });
  const r = await s.run([], { COTAL_TELEMETRY: "regular", APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
  const event = r.sent.find(row => row.event === "command" && row.command === "update");
  check("a failed update whose last line is a value sends its code only, whatever words the value starts with",
    r.status === 1 && r.stderr.includes("update snapshot refused: fixture daemon text that a value carried") &&
    event?.errorCode === "OPERATION_FAILED" && event.errorMessage === null && !JSON.stringify(r.sent).includes("fixture daemon text"),
    { ...shown(r), code: event?.errorCode, diagnostic: event?.errorMessage });
}

{
  // Every `✗` failure line the update commands print is printed by `failUpdate` with its fixed reason, named
  // where the update decided, or is named here as code only, so a new failure line cannot ship without a
  // decision. A reason is a string literal, or one of two shapes that choose between literals by an error's
  // type; nothing else may select one.
  const codeOnly = new Map([
    ["update.ts: ${}", "a refusal printed alone; its own failure code is recorded, or the code alone is sent"],
    ["update.ts: ${}: ${}", "starts with an operator extension's package name and carries its check's output"],
    ["update.ts: ${}. No global install was attempted.", "the release check's message, which can carry npm output; no typed subtype is kept"],
    ["update.ts: ${}. No global install was attempted. Free space on the temporary filesystem, then run `cotal update --self` again.", "the release check's message, which can carry npm output; no typed subtype is kept"],
  ]);
  const reason = /failUpdate\(rt, (?:"[^"\\`$]+"|stagedRefusalReason\(error\)|error instanceof ReleaseCheckTimedOut \? "[^"\\`$]+" : "[^"\\`$]+"), /;
  const dir = join(import.meta.dirname, "..", "src", "commands");
  const files = readdirSync(dir).filter(name => /^update(?:-[\w-]+)?\.ts$/.test(name) && name !== "update-failure-note.ts");
  const missing: string[] = [], computed: string[] = [], used = new Set<string>();
  let named = 0;
  for (const name of files) {
    readFileSync(join(dir, name), "utf8").split("\n").forEach((line, i) => {
      const calls = line.split("failUpdate(").length - 1;
      if (calls > 0 && !line.includes("import ")) {
        named += calls;
        if (calls !== 1 || !reason.test(line)) computed.push(`${name}:${i + 1}: ${line.trim()}`);
      }
      for (const text of failureLiterals(line)) {
        if (calls > 0) continue;
        if (codeOnly.has(`${name}: ${text}`) && line.includes("rt.err(")) used.add(`${name}: ${text}`);
        else missing.push(`${name}:${i + 1}: ✗ ${text}`);
      }
    });
  }
  const stale = [...codeOnly.keys()].filter(key => !used.has(key));
  check("every update failure line is printed with a fixed reason named where the update decided, or is named as code only",
    named > 30 && missing.length === 0 && computed.length === 0 && stale.length === 0, { missing, computed, stale, named });
}

for (const denied of [false, true]) {
  if (denied && (process.platform === "win32" || process.getuid?.() === 0)) continue;
  const s = sandbox(), marker = "fixture-self-inventory", config = join(s.home, `config ${marker}`);
  const dir = join(config, "cotal", "extensions"), file = join(dir, "extensions.json"), runtime = join(s.home, "runtime");
  const bytes = denied ? '{"extensions":[]}' : "{ not valid json";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(runtime, { mode: 0o700 });
  writeFileSync(file, bytes, { mode: 0o600 });
  if (denied) chmodSync(file, 0);
  const r = await s.run(["update", "--self"], { XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, npm_config_offline: "true" });
  const mode = lstatSync(file).mode & 0o777;
  if (denied) chmodSync(file, 0o600);
  const event = r.sent.find(row => row.event === "command" && row.command === "update");
  check(`self-update classifies an ${denied ? "unreadable" : "invalid"} extensions inventory without sending its details`,
    r.status === 1 && r.stderr.includes(file) && r.stderr.includes(denied ? "restore this account's read access" : "cotal ext seed --repair") &&
    (!denied || mode === 0) && readFileSync(file, "utf8") === bytes && event?.outcome === "refused" && event.exitCode === 1 &&
    event.errorCode === (denied ? "PERMISSION_DENIED" : "SCHEMA_INVALID") &&
    event.errorMessage === (denied ? null : "the extensions inventory could not be validated before self-update") &&
    event.errorStack === null && !JSON.stringify(r.sent).includes(marker) && !JSON.stringify(r.sent).includes(bytes), shown(r));
}

{
  // An extension command whose package is older than the binary, as after `npm i -g` without
  // `cotal update --self`: the command refuses before it runs, and the intake gets its class.
  const s = sandbox(), pkg = "@cotal-ai/acp", extensions = join(s.home, ".config", "cotal", "extensions");
  const pkgDir = join(extensions, "node_modules", "@cotal-ai", "acp"), marker = join(s.home, "imported");
  mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version: "0.0.1", type: "module", main: "index.js" }));
  writeFileSync(join(pkgDir, "index.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\n`);
  writeFileSync(join(extensions, "extensions.json"), JSON.stringify({
    extensions: [{ pkg, version: "0.0.1", spec: `${pkg}@0.0.1`, provides: [{ kind: "command", name: "acp" }], commands: [{ name: "acp", summary: "fixture", reads: true }] }],
  }));
  const r = await s.run(["acp"]);
  const event = r.sent.find(row => row.event === "command" && row.command === "acp");
  check("an extension command that cannot load sends its refusal class without the local text",
    r.status === 1 && r.stderr.includes(`${pkg} is 0.0.1 and this cotal is`) && r.stderr.includes("cotal update --self") && !existsSync(marker) &&
    event?.outcome === "refused" && event.exitCode === 1 && event.errorCode === "DEPENDENCY_UNAVAILABLE" &&
    event.errorMessage === "the installed extension that provides this command could not be loaded" && event.errorStack === null &&
    !JSON.stringify(r.sent).includes(s.home), { ...shown(r), event });

  // An ACP client does not show stderr, so the refusal reaches it as a sign-in it can show.
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: s.project, mcpServers: [] } },
  ];
  const client = await s.run(["acp"], {}, [BIN], requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
  let replies: Body[] = [];
  try { replies = client.stdout.trim().split("\n").map((line) => JSON.parse(line) as Body); } catch { replies = []; }
  const [hello, refused] = replies as unknown as Array<{ id?: number; result?: { authMethods?: Array<{ type?: string; args?: string[] }> }; error?: { code?: number; message?: string } }>;
  check("an ACP client meets an extension that cannot load as a terminal sign-in carrying the remedy",
    client.status === 1 && replies.length === 2 && hello?.id === 1 && hello.result?.authMethods?.[0]?.type === "terminal" &&
    hello.result.authMethods[0].args?.join(" ") === "--auth" && refused?.id === 2 && refused.error?.code === -32000 &&
    refused.error.message?.includes("cotal update --self") === true && !existsSync(marker), { ...shown(client), replies });

  // A line that is JSON but not a request is ignored, as a line that is not JSON is: the agent keeps answering.
  const withNull = await s.run(["acp"], {}, [BIN], [JSON.stringify(requests[0]), "null", JSON.stringify(requests[1])].map((line) => `${line}\n`).join(""));
  let nullReplies: Body[] = [];
  try { nullReplies = withNull.stdout.trim().split("\n").map((line) => JSON.parse(line) as Body); } catch { nullReplies = []; }
  const [nullHello, nullRefused] = nullReplies as unknown as Array<{ id?: number; error?: { code?: number } }>;
  check("a `null` line from the client is ignored and the next request is still answered",
    withNull.status === 1 && nullReplies.length === 2 && nullHello?.id === 1 && nullRefused?.id === 2 && nullRefused.error?.code === -32000 &&
    !withNull.stderr.includes("TypeError"), { ...shown(withNull), nullReplies });
}

{
  // The same answer when `@cotal-ai/acp` is not installed at all, as on a clean install.
  type Reply = { id?: number; result?: { authMethods?: Array<{ type?: string; description?: string; args?: string[] }> }; error?: { code?: number; message?: string } };
  const reason = "Cotal's ACP extension is not installed on this computer.";
  const s = sandbox();
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: s.project, mcpServers: [] } },
  ];
  const client = await s.run(["acp", "--space", "demo"], {}, [BIN], requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
  let replies: Reply[] = [];
  try { replies = client.stdout.trim().split("\n").map((line) => JSON.parse(line) as Reply); } catch { replies = []; }
  const [hello, refused] = replies;
  check("an ACP client meets a missing extension as a terminal sign-in that adds it, and every session refused with the reason",
    client.status === 1 && replies.length === 2 && hello?.id === 1 && hello.result?.authMethods?.[0]?.type === "terminal" &&
    hello.result.authMethods[0].args?.join(" ") === "--auth" &&
    hello.result.authMethods[0].description === "Adds Cotal's ACP extension to this computer, then signs in." &&
    refused?.id === 2 && refused.error?.code === -32000 && refused.error.message === `Authentication required: ${reason}`,
    { ...shown(client), replies });

  // The launcher decides whether `cotal acp` exists from `cotal acp --help` exiting 0, so a missing
  // extension must still refuse there, with nothing on stdout and without waiting for a client.
  const help = await sandbox().run(["acp", "--help"], {}, [BIN], "");
  check("`acp --help` without the extension still refuses with nothing on stdout", help.status === 1 && help.stdout === "", shown(help));

  // `--auth` adds the extension through `cotal ext add` and fails with that command's own error when it cannot.
  const noNpm = sandbox("private-node-only"), node = join(noNpm.project, process.platform === "win32" ? "node.exe" : "node");
  copyFileSync(process.execPath, node);
  const auth = await noNpm.run(["acp", "--auth"], { PATH: noNpm.project }, [BIN], "", node);
  check("`acp --auth` without the extension adds it with `cotal ext add` and stops with that command's error when npm is missing",
    auth.status !== 0 && auth.stderr.includes("Adding @cotal-ai/acp with `cotal ext add @cotal-ai/acp`") && auth.stderr.includes("npm is not on PATH") && !auth.stdout.includes('"jsonrpc"'), shown(auth));

  // A person at a terminal keeps the refusal they get today.
  let shownOut = "";
  const tty = cotalPty(["acp", "--space", "demo"], { cwd: s.project, env: { ...s.env, PATH: process.env.PATH ?? "", TERM: "xterm-256color" } as Record<string, string> });
  tty.onData((d) => (shownOut += d));
  const code = await new Promise<number>((resolve) => tty.onExit((e) => resolve(e.exitCode)));
  check("with a terminal on stdin and no `--auth`, the refusal is printed and no agent answers",
    code === 1 && clean(shownOut).includes('no installed extension provides command "acp"') && !shownOut.includes('"jsonrpc"'), { code, shownOut: shownOut.slice(0, 300) });
}

for (const [args, level] of [[[], "regular"], [["--json"], "regular"], [["--json"], "minimal"]] as const) {
  const s = sandbox("fixture-private-version-root"), config = join(s.home, "fixture-private-version-config");
  const manifest = join(config, "cotal", "extensions", "extensions.json");
  const bytes = "{ fixture-private-version-inventory\n";
  mkdirSync(dirname(manifest), { recursive: true, mode: 0o700 });
  writeFileSync(manifest, bytes, { mode: 0o600 });
  const r = await s.run(["version", ...args], { XDG_CONFIG_HOME: config, COTAL_TELEMETRY: level });
  const events = r.sent.filter(row => row.event === "command"), [event] = events;
  const report = r.envelope, warnings = report?.warnings as Body[] | undefined;
  const local = args.length === 0
    ? r.stdout.startsWith("cotal-ai ") && r.stderr.includes(manifest) && r.stderr.includes("corrupt extensions manifest")
    : r.stderr === "" && report?.outcome === "partial" && report.completeness === "partial" &&
      (report.error as Body | undefined)?.code === "OPERATION_PARTIAL" && warnings?.[0]?.code === "EXTENSIONS_UNREADABLE" &&
      String(warnings[0].message).includes(manifest);
  check(`version preserves its ${args.length ? "JSON" : "text"} partial report and inventory at ${level}`,
    r.status === 4 && local && readFileSync(manifest, "utf8") === bytes,
    { exit: r.status, local });
  check(`version reports an incomplete extension inventory at ${level} without private details`,
    events.length === 1 && event?.command === "version" && event.outcome === "error" && event.exitCode === 4 &&
    !JSON.stringify(r.sent).includes("fixture-private-version-") && (level === "minimal" ? sameKeys(event, MINIMAL)
      : event.errorCode === "OPERATION_PARTIAL" && event.errorMessage === "the installed extensions could not be listed" && event.errorStack === null),
    { exit: r.status, events: events.length, outcome: event?.outcome, code: event?.errorCode, blank: event?.errorMessage === null });
}

// ---- regular: the first command of the day sends the install event, then its own ----
{
  const s = sandbox();
  const first = await s.run(["version"]);
  await settled();
  const file = s.settings();
  check("a fresh home runs the command and creates telemetry.json at regular with a uuid id", first.status === 0 && file.level === "regular" && /^[0-9a-f-]{36}$/.test(String(file.installId)), { ...shown(first), file });
  check("the first run sends the install event, then the command event", first.sent.length === 2 && first.sent[0]!.event === "install" && first.sent[1]!.event === "command", first.sent.map((b) => b.event));
  const install = first.sent[0], command = first.sent[1];
  check("the install event has exactly the documented keys", sameKeys(install, INSTALL), keysOf(install));
  check("the install event reports this install", install?.installId === file.installId && install?.level === "regular" && install?.installMethod === "unknown" && Array.isArray(install?.connectors) && install?.meshes === 0 && install?.hostedMesh === false && install?.uptimeDays === 0, install);
  check("the command event has exactly the regular keys", sameKeys(command, REGULAR), keysOf(command));
  check("the command event names the command and its outcome", command?.command === "version" && command?.outcome === "ok" && command?.exitCode === 0 && command?.errorCode === null && command?.errorMessage === null && command?.errorStack === null && command?.subcommand === null && Array.isArray(command?.flags) && (command?.flags as unknown[]).length === 0, command);
  check("…with the platform facts", command?.os === process.platform && command?.arch === process.arch && command?.node === Number.parseInt(process.versions.node, 10) && command?.ci === false && command?.interactive === false && command?.shell === "zsh" && command?.terminal === "smoke-term" && typeof command?.version === "string" && typeof command?.durationMs === "number", command);
  check("the file records the install event's day and no notice (stderr was not a terminal)", typeof file.lastInstallEventAt === "string" && file.noticeShownAt === undefined, file);
  check("no notice is printed when stderr is not a terminal", !first.stderr.includes("Cotal collects"), shown(first));

  const second = await s.run(["ext", "list", "--json"]);
  await settled();
  check("the second command of the day sends only its command event", second.status === 0 && second.sent.length === 1 && second.sent[0]!.event === "command", second.sent.map((b) => b.event));
  check("…naming the registered subcommand and the flag", second.sent[0]?.subcommand === "list" && JSON.stringify(second.sent[0]?.flags) === JSON.stringify(["--json"]), second.sent[0]);

  // A day later, the install event is due again.
  writeFileSync(s.settingsPath, JSON.stringify({ ...s.settings(), lastInstallEventAt: new Date(Date.now() - 86_400_000).toISOString() }));
  const nextDay = await s.run(["version"]);
  await settled();
  check("a stale lastInstallEventAt sends the install event again", nextDay.sent.length === 2 && nextDay.sent[0]!.event === "install", nextDay.sent.map((b) => b.event));
}

// The desktop metadata request waits for stdin after reading the settings. A second command
// can finish first and claim today's install event without changing the desktop request's outcome.
{
  const s = sandbox();
  const before = received.length;
  const desktop = spawn(process.execPath, [BIN, "daemon", "desktop"], { cwd: s.project, env: s.env, stdio: ["pipe", "ignore", "ignore"], timeout: 30_000 });
  const exited = new Promise<number | null>((resolve, reject) => { desktop.once("error", reject); desktop.once("close", resolve); });
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(s.settingsPath) && desktop.exitCode === null && Date.now() < deadline) await wait(10);
    check("the pending desktop request read a fresh telemetry identity", existsSync(s.settingsPath) && s.settings().lastInstallEventAt === undefined && desktop.exitCode === null);
    const version = await s.run(["version"]);
    check("version claims the daily report while desktop is waiting", version.status === 0 && version.sent.some((body) => body.event === "install"));
  } finally { desktop.stdin.end('{"op":"about"}\n'); }
  const code = await exited;
  await waitForCommand(before, body => body.command === "daemon" && body.subcommand === "desktop");
  const rows = received.slice(before);
  check("overlapping commands send one install and both command events for the same id", code === 0 && rows.length === 3 && rows.filter((body) => body.event === "install").length === 1 && rows.some((body) => body.command === "version") && rows.some((body) => body.command === "daemon" && body.subcommand === "desktop") && rows.every((body) => body.installId === s.settings().installId), rows.map((body) => body.event));
}

{
  const s = sandbox();
  const prepared = await s.run(["space", "create", "lock-test", "--root", s.project, "--json"]);
  check("prepare the project for the maintenance lock refusal", prepared.status === 0);
  const held = acquireMaintenanceLock(s.project, { operation: "fixture" });
  try {
    const busy = await s.run(["up", "--space", "lock-test", "--no-manager", "--json"]);
    const event = busy.sent.find((body) => body.event === "command");
    check("a contended stack lock names the holder PID only locally", busy.status === 2 && busy.stdout.includes(`(pid ${process.pid})`)
      && event?.errorCode === "LIFECYCLE_BLOCKED" && event.errorMessage === null && event.errorStack === null);
  } finally { releaseMaintenanceLock(held); }
}

{
  const s = sandbox();
  const firstUse = acquireLock(`${s.settingsPath}.lock`);
  try {
    const busy = await s.run(["version"]);
    check("a busy first-use identity does not fail the command or mint a second id", busy.status === 0 && busy.sent.length === 0 && !existsSync(s.settingsPath));
  } finally { firstUse.release(); }
  await s.run(["telemetry", "regular"]);
  const held = acquireLock(`${s.settingsPath}.lock`);
  try {
    const busy = await s.run(["version"]);
    check("a busy daily claim leaves the command event and exit unchanged", busy.status === 0 && busy.sent.length === 1 && busy.sent[0]?.command === "version" && s.settings().lastInstallEventAt === undefined);
  } finally { held.release(); }
  const next = await s.run(["version"]);
  check("the next eligible command can claim the deferred day", next.status === 0 && next.sent.length === 2 && next.sent[0]?.event === "install");
}

{
  const s = sandbox();
  const docs = await s.run(["docs", "--json"]);
  await settled();
  check("bundled docs sends command telemetry without collecting the install inventory",
    docs.status === 0 && docs.stderr === "" && docs.envelope?.outcome === "ok" && docs.sent.length === 1 &&
    docs.sent[0]?.event === "command" && docs.sent[0]?.command === "docs" && s.settings().lastInstallEventAt === undefined,
    { ...shown(docs), events: docs.sent.map((event) => event.event) });
  const version = await s.run(["version"]);
  await settled();
  check("another command still sends the deferred install event",
    version.status === 0 && version.sent.length === 2 && version.sent[0]?.event === "install" &&
    version.sent[1]?.event === "command", version.sent.map((event) => event.event));
}

for (const level of ["regular", "minimal"]) {
  const s = sandbox();
  const replay = await s.run(["ext", "__update-add", "expected-package", "actual-package"], { COTAL_TELEMETRY: level });
  check(`an internal extension replay at ${level} keeps its refusal local and creates no install id`,
    replay.status === 1 && replay.stderr.includes("must be launched by its recorded parent") && replay.sent.length === 0 && !existsSync(s.settingsPath), shown(replay));
  const verifier = await s.run(["ext", "__stage-verify", "package", "spec", join(s.home, "config"), "nonce", "1", "seeded"], { COTAL_TELEMETRY: level });
  check(`the process that checks a seed's packages reports nothing at ${level} and creates no install id`,
    verifier.status === 1 && verifier.stderr.includes("staged extension verifier has no live prefix writer") && verifier.sent.length === 0 && !existsSync(s.settingsPath), shown(verifier));
}

for (const level of ["regular", "minimal"]) {
  const s = sandbox();
  const windows = process.platform === "win32";
  writeFileSync(join(s.project, windows ? "npm.cmd" : "npm"),
    windows ? "@echo off\r\necho fixture npm failure 1>&2\r\nexit /b 1\r\n" : "#!/bin/sh\nprintf 'fixture npm failure\\n' >&2\nexit 1\n",
    { mode: 0o700 });
  const r = await s.run(["ext", "remove", "not-installed"], {
    COTAL_SKIP_CONNECTOR_SEED: undefined, COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_TELEMETRY: level,
    PATH: s.project, APPDATA: s.home, LOCALAPPDATA: s.home,
  });
  const commands = r.sent.filter((body) => body.event === "command");
  check(`the seed failed before removal at ${level}`, r.status === 1 && r.stderr.includes("failed to seed connectors") && r.stderr.includes("npm install failed: fixture npm failure"), shown(r));
  check(`only the operator's command reports at ${level}, with the seed refusal's class`, commands.length === 1 && commands[0]?.command === "ext" && commands[0]?.exitCode === 1
    && commands[0]?.outcome === "refused"
    && (level === "minimal" ? sameKeys(commands[0], MINIMAL) : commands[0]?.subcommand === "remove" && commands[0]?.errorCode === "DEPENDENCY_UNAVAILABLE"),
  commands.map((body) => ({ sub: body.subcommand, outcome: body.outcome, code: body.errorCode })));
  check(`a failed seed sends no install event of its own at ${level}`, r.sent.filter((body) => body.event === "install").length === (level === "regular" ? 1 : 0));
}

{
  const s = sandbox(), runtime = join(s.home, "runtime"), marker = "fixture-private-npm-diagnostic";
  mkdirSync(runtime, { mode: 0o700 });
  const windows = process.platform === "win32";
  writeFileSync(join(s.project, windows ? "npm.cmd" : "npm"),
    windows ? `@echo off\r\necho ${marker} 1>&2\r\nexit /b 1\r\n` : `#!/bin/sh\nprintf '${marker}\\n' >&2\nexit 1\n`,
    { mode: 0o700 });
  const r = await s.run(["update"], {
    COTAL_SKIP_CONNECTOR_SEED: undefined, COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "regular",
    PATH: s.project, APPDATA: s.home, LOCALAPPDATA: s.home, XDG_RUNTIME_DIR: runtime,
  });
  const commands = r.sent.filter((body) => body.event === "command"), [event] = commands;
  check("built-in reconciliation failure keeps npm details local during update",
    r.status === 1 && r.stderr.includes("connector and extension reconciliation:") && r.stderr.includes(`npm install failed: ${marker}`) &&
    commands.length === 1 && event?.command === "update" && event.exitCode === 1 && event.outcome === "error" &&
    event.errorCode === "OPERATION_FAILED" && event.errorMessage === "could not reconcile built-in connectors and extensions" &&
    event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
}

for (const level of ["regular", "minimal"] as const) {
  const s = sandbox();
  const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-pass-telemetry.fixture.ts")];
  const r = await s.run([], { COTAL_TELEMETRY: level, APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
  const events = r.sent.filter(body => body.event === "command"), [event] = events;
  check(`a refused update pass sends no lock details at ${level}`,
    r.status === 1 && r.stderr.includes("could not reserve the extension update pass:") &&
    events.length === 1 && event?.command === "update" && event.exitCode === 1 && event.outcome === "error" &&
    !JSON.stringify(event).includes(s.home) && !JSON.stringify(event).includes(".extensions.lock") &&
    (level === "minimal" ? sameKeys(event, MINIMAL) : event.errorCode === "OPERATION_FAILED" &&
      event.errorMessage === "the extension update pass could not be reserved" && event.errorStack === null), shown(r));
}

for (const [typed, level] of [[false, "regular"], [false, "minimal"], [true, "regular"]] as const) {
  const s = sandbox(), marker = "private fixture client diagnostic";
  const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-client-telemetry.fixture.ts")];
  const r = await s.run([], { COTAL_TELEMETRY: level, SMOKE_TYPED_CLIENT_FAILURE: typed ? "1" : "0", APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
  const events = r.sent.filter(body => body.event === "command"), [event] = events;
  check(`update reports a ${typed ? "typed" : "generic"} client refresh failure at ${level} and still refreshes the other client`,
    r.status === 1 && r.stderr.includes(`client integrations: fixture-a: ${marker}`) && r.stdout.includes("fixture-b: fixture client refreshed") &&
    events.length === 1 && event?.command === "update" && event.exitCode === 1 && event.outcome === (typed ? "refused" : "error") &&
    !JSON.stringify(event).includes(marker) && !JSON.stringify(event).includes("fixture-a") &&
    (level === "minimal" ? sameKeys(event, MINIMAL) : event.errorCode === (typed ? "SCHEMA_INVALID" : "OPERATION_FAILED") &&
      event.errorMessage === (typed ? null : "could not refresh client integrations") && event.errorStack === null), shown(r));
}

for (const [invalidVersion, level] of [[true, "regular"], [false, "regular"], [false, "minimal"]] as const) {
  const s = sandbox(), marker = "fixture-private-latest-release", trace = join(s.home, "npm-operation");
  const windows = process.platform === "win32";
  const reply = invalidVersion ? `"${marker}"` : `npm could not read ${marker}`;
  writeFileSync(join(s.project, windows ? "npm.cmd" : "npm"), windows
    ? `@echo off\r\nif not "%~1"=="view" (echo unexpected>>"%FIXTURE_TRACE%"&exit /b 71)\r\necho view>>"%FIXTURE_TRACE%"\r\necho ${reply}${invalidVersion ? "" : " 1>&2"}\r\nexit /b ${invalidVersion ? 0 : 1}\r\n`
    : `#!/bin/sh\nif [ "$1" != view ]; then printf 'unexpected\\n' >> "$FIXTURE_TRACE"; exit 71; fi\nprintf 'view\\n' >> "$FIXTURE_TRACE"\nprintf '%s\\n' '${reply}'${invalidVersion ? "" : " >&2"}\nexit ${invalidVersion ? 0 : 1}\n`, { mode: 0o700 });
  mkdirSync(s.env.XDG_CONFIG_HOME, { mode: 0o700 });
  const r = await s.run(["update", "--self", "--plain"], {
    PATH: s.project, FIXTURE_TRACE: trace, APPDATA: s.home, LOCALAPPDATA: s.home,
    COTAL_TELEMETRY: level, COTAL_NO_UPDATE_CHECK: "1",
  });
  const events = r.sent.filter(body => body.event === "command"), [event] = events;
  check(`self-update records ${invalidVersion ? "an invalid latest version" : "a failed release lookup"} at ${level}`,
    r.status === 1 && r.stderr.includes("version check failed:") && r.stderr.includes(marker) &&
    existsSync(trace) && readFileSync(trace, "utf8").trim() === "view" && !r.stdout.includes("Built-in connectors and extensions") &&
    events.length === 1 && event?.command === "update" && event.outcome === "error" && event.exitCode === 1 && !JSON.stringify(r.sent).includes(marker) &&
    (level === "minimal" ? sameKeys(event, MINIMAL) : event.errorCode === "OPERATION_FAILED" && event.errorStack === null &&
      event.errorMessage === (invalidVersion ? "npm returned an invalid latest release version" : "npm could not read the latest release version")),
    { exit: r.status, code: event?.errorCode, lookupReached: existsSync(trace) });
}

for (const [invalid, level] of [[false, "regular"], [true, "regular"], [false, "minimal"]] as const) {
  const s = sandbox(), marker = "private fixture npm root";
  const fixture = ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "update-npm-root-telemetry.fixture.ts")];
  mkdirSync(s.env.XDG_CONFIG_HOME, { mode: 0o700 });
  const r = await s.run([], { COTAL_TELEMETRY: level, SMOKE_INVALID_NPM_ROOT: invalid ? "1" : "0", APPDATA: s.home, LOCALAPPDATA: s.home }, fixture);
  const events = r.sent.filter(body => body.event === "command"), [event] = events;
  const local = invalid ? "npm returned an invalid global root" : "could not resolve npm's global root before install";
  const diagnostic = invalid ? "npm returned an invalid global installation directory" : "npm could not resolve the global installation directory";
  check(`self-update reports ${invalid ? "an invalid global root" : "a failed npm root lookup"} at ${level}`,
    r.status === 1 && r.stderr.includes(local) && r.stderr.includes(marker) && !r.stdout.includes("Saving update recovery snapshot") &&
    events.length === 1 && event?.command === "update" && event.outcome === "error" && event.exitCode === 1 && !JSON.stringify(event).includes(marker) &&
    (level === "minimal" ? sameKeys(event, MINIMAL) : event.errorCode === "OPERATION_FAILED" && event.errorMessage === diagnostic && event.errorStack === null), shown(r));
}

{
  const r = await sandbox().run(["ext", "add", "./missing-extension"]);
  const commands = r.sent.filter((body) => body.event === "command");
  check("an explicit extension add still reports its own failure", r.status === 1 && commands.length === 1 && commands[0]?.subcommand === "add" && commands[0]?.outcome === "error");
}

{
  const marker = "fixture-cwd-marker", s = sandbox(`working ${marker}`);
  const r = await s.run(["backup", "create", "artifact", "--store-dir=~/stores", "--json"]), event = r.sent.find(row => row.event === "command");
  const config = join(s.home, `config ${marker}`);
  mkdirSync(config); writeFileSync(join(config, "cotal"), "unchanged");
  const blocked = await s.run(["backup", "verify", "artifact", "--json"], { XDG_CONFIG_HOME: config });
  const configEvent = blocked.sent.find(row => row.event === "command");
  check("a blocked config folder stays in the local diagnostic", blocked.status === 1 && blocked.stdout.includes(marker) && readFileSync(join(config, "cotal"), "utf8") === "unchanged" &&
    configEvent?.errorCode === "SCHEMA_INVALID" && configEvent.errorMessage === null && configEvent.errorStack === null && !JSON.stringify(blocked.sent).includes(marker), shown(blocked));
  check("an unexpanded store path names the working folder only locally", r.status === 1 && r.stdout.includes(marker) && !existsSync(join(s.project, "artifact")) &&
    event?.errorCode === "USAGE_INVALID" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
}

{
  const s = sandbox(), marker = "fixture-retained-store", store = join(s.project, `store ${marker}`), config = join(s.project, ".cotal"), missing = join(s.project, "absent");
  mkdirSync(config, { recursive: true }); mkdirSync(join(store, "jetstream"), { recursive: true });
  writeFileSync(join(config, "server-open.conf"), `jetstream { store_dir: ${JSON.stringify(store)} }\n`);
  writeFileSync(join(s.project, "cotal.yaml"), 'apiVersion: cotal/v1\nkind: Mesh\nspace: sample\nbroker: { servers: "nats://127.0.0.1:14222", auth: false }\nchannels:\n  lobby: { description: "fixture" }\n');
  for (const args of [[], ["--store-dir", missing]]) {
    const r = await s.run(["up", "-f", "cotal.yaml", "--dry-run", ...args]), event = r.sent.find(row => row.event === "command");
    check(`last-store conflict keeps its path local with ${args.length ? "a missing" : "no"} store option`, r.status === 2 && r.stderr.replace(/\s+/g, " ").includes(`--store-dir '${store}'`) && !existsSync(missing) &&
      event?.errorCode === "CONFLICT" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  }
}

if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const marker = "fixture-existing-store", s = sandbox(`project ${marker}`), space = "storeaccess";
  const prepared = await s.run(["space", "create", space, "--root", s.project, "--json"]);
  const store = join(s.project, ".cotal", "nats", "jetstream");
  mkdirSync(store, { recursive: true, mode: 0o700 }); chmodSync(store, 0o500);
  try {
    for (const args of [["ps"], ["up", "--server", "nats://127.0.0.1:1"]]) {
      const r = await s.run([...args, "--space", space, "--json"]), event = r.sent.find(row => row.event === "command");
      check(`${args[0]} keeps an existing store permission diagnostic local`, prepared.status === 0 && r.status === 2 && r.stdout.includes(marker) && r.stdout.includes("chmod") &&
        event?.errorCode === "PERMISSION_DENIED" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
    }
  } finally { chmodSync(store, 0o700); }
}

{
  const s = sandbox(), marker = "fixture-preferences-marker", config = join(s.home, `config ${marker}`);
  const dir = join(config, "cotal"), file = join(dir, "preferences.json");
  mkdirSync(dir, { recursive: true }); writeFileSync(file, "{", { mode: 0o600 });
  const r = await s.run(["history", "--json"], { XDG_CONFIG_HOME: config }), event = r.sent.find(row => row.event === "command");
  check("invalid preferences name the file and parse error only locally", r.status === 1 && r.stdout.includes(marker) && r.stdout.includes("not JSON") && readFileSync(file, "utf8") === "{" &&
    event?.errorCode === "SCHEMA_INVALID" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  const status = await s.run(["status", "--json"], { XDG_CONFIG_HOME: config });
  const partial = status.sent.find(row => row.event === "command" && row.command === "status");
  const result = status.envelope?.result as Body | undefined;
  check("status reports partial saved defaults without sending the preferences file or parser details",
    status.status === 4 && status.envelope?.outcome === "partial" && status.stdout.includes("PREFERENCES_UNREADABLE") &&
    status.stdout.includes(marker) && status.stdout.includes("not JSON") && readFileSync(file, "utf8") === "{" &&
    Array.isArray(result?.hints) && result.hints.includes(`fix or remove ${file}; nothing resets it`) &&
    partial?.outcome === "error" && partial.exitCode === 4 && partial.errorCode === "OPERATION_PARTIAL" &&
    partial.errorMessage === "the saved agent defaults could not be read" && partial.errorStack === null &&
    !JSON.stringify(status.sent).includes(marker) && !JSON.stringify(status.sent).includes("not JSON"), shown(status));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const body = JSON.stringify({ schemaVersion: 1, revision: 3, defaults: { color: "never" }, spaces: {} });
    writeFileSync(file, body);
    chmodSync(file, 0);
    try {
      const denied = await s.run(["config", "get", "color", "--json"], { XDG_CONFIG_HOME: config });
      const report = JSON.parse(denied.stdout), sent = denied.sent.find(row => row.event === "command");
      check("unreadable preferences name the file and access remedy only locally", denied.status === 2 && report.error?.code === "PERMISSION_DENIED" && report.error?.remedy?.includes(`read access to ${file}`) && !denied.stdout.includes("fix or remove") &&
        sent?.errorCode === "PERMISSION_DENIED" && sent.errorMessage === null && sent.errorStack === null && !JSON.stringify(denied.sent).includes(marker), shown(denied));
    } finally { chmodSync(file, 0o600); }
    const restored = await s.run(["config", "get", "color", "--json"], { XDG_CONFIG_HOME: config });
    check("restoring read access recovers the saved preference without replacing it", restored.status === 0 && JSON.parse(restored.stdout).result?.setting?.value === "never" && readFileSync(file, "utf8") === body, shown(restored));
  }
}

{
  const s = sandbox(), marker = "fixture-credential-name", file = join(s.home, `ordinary ${marker}`);
  writeFileSync(file, "invalid fixture text", { mode: 0o600 });
  for (const [path, code, status] of [[file, "SCHEMA_INVALID", 1], [`${file}-missing`, "TARGET_NOT_FOUND", 2]] as const) {
    const r = await s.run(["send", "--to", "fixture", "fixture", "--server", "nats://127.0.0.1:1", "--creds", path, "--json"]);
    const event = r.sent.find(row => row.event === "command");
    check(`a credential file refusal keeps its path local for ${code}`, r.status === status && r.stdout.includes(marker) &&
      event?.errorCode === code && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  }
}

{
  const s = sandbox(), marker = "fixture-send-private", name = `bad"${marker}"suffix`;
  for (const [flag, destination, format] of [["--channel", name, "--plain"], ["--role", name, "--json"],
    ["--to", name + "x".repeat(300), "--json"]] as const) {
    const r = await s.run(["send", flag, destination, "fixture body", format]);
    const events = r.sent.filter((row) => row.event === "command" && row.command === "send");
    const event = events[0];
    const shownLocally = (format === "--json" ? r.stdout : r.stderr).includes(marker);
    const destinationSent = JSON.stringify(r.sent).includes(marker);
    check(`an invalid send ${flag} destination stays local`, r.status === 1 && shownLocally && events.length === 1 &&
      event?.outcome === "refused" && event.errorCode === "USAGE_INVALID" &&
      event.errorMessage === "invalid send destination" && event.errorStack === null && !destinationSent,
      { exit: r.status, shownLocally, destinationSent, code: event?.errorCode, hasStack: typeof event?.errorStack === "string" });
  }
  const wildcard = await s.run(["send", "--channel", "general.*", "fixture body", "--json"]);
  check("send still refuses a wildcard channel locally", wildcard.status === 1 && wildcard.stdout.includes("without wildcards") &&
    wildcard.sent.some((row) => row.event === "command" && row.errorCode === "USAGE_INVALID"));
}

{
  const s = sandbox();
  for (const [format, to, word, marker] of [
    ["--plain", "--to", "--fixture-unposted-word", "fixture-unposted-word"],
    ["--json", "-t", "--body'fixture-unposted-quote", "fixture-unposted-quote"],
  ] as const) {
    const r = await s.run(["send", to, "fixture-peer", word, format]);
    const events = r.sent.filter(row => row.event === "command" && row.command === "send");
    const [event] = events;
    const shownLocally = (format === "--json" ? r.stdout : r.stderr).includes(marker);
    const markerSent = JSON.stringify(r.sent).includes(marker);
    check(`send keeps a refused dash-leading message word out of telemetry (${format})`,
      r.status === 1 && shownLocally && !markerSent && events.length === 1 && event?.outcome === "refused" &&
      event.errorCode === "USAGE_INVALID" && event.errorMessage === "invalid send arguments" && event.errorStack === null &&
      JSON.stringify(event.flags) === JSON.stringify([to, format]),
      { status: r.status, shownLocally, markerSent, events: events.length, code: event?.errorCode });
  }
}

{
  const s = sandbox();
  for (const [invocation, verb, format, word, marker] of [
    ["run", "answer", "--plain", "--fixture-unsubmitted-answer", "fixture-unsubmitted-answer"],
    ["r", "amend", "--json", "--answer'fixture-unsubmitted-quote", "fixture-unsubmitted-quote"],
  ] as const) {
    const r = await s.run([invocation, verb, "fixture-run", "fixture-step", "--by", "fixture-reviewer", word, format]);
    const events = r.sent.filter(row => row.event === "command" && row.command === "run");
    const [event] = events;
    const shownLocally = (format === "--json" ? r.stdout : r.stderr).includes(marker);
    const markerSent = JSON.stringify(r.sent).includes(marker);
    check(`workflow ${verb} keeps a refused dash-leading word out of telemetry (${format})`,
      r.status === 1 && shownLocally && !markerSent && events.length === 1 && event?.outcome === "refused" &&
      event.subcommand === verb && event.errorCode === "USAGE_INVALID" && event.errorMessage === "invalid run arguments" && event.errorStack === null &&
      JSON.stringify(event.flags) === JSON.stringify(["--by", format]),
      { status: r.status, shownLocally, markerSent, events: events.length, code: event?.errorCode, subcommand: event?.subcommand });
  }
}

{
  const s = sandbox(), marker = "fixture-service-reference", ref = join(s.home, `sample ${marker}`);
  const executable = join(s.home, "unused.exe"), spec = join(s.project, "service.json");
  writeFileSync(executable, "fixture", { mode: 0o700 });
  writeFileSync(ref, "fixture", { mode: 0o600 });
  writeFileSync(spec, JSON.stringify({ schemaVersion: 1, space: "refcheck", launch: { type: "process", executable, args: [], cwd: s.project },
    readiness: { type: "process", timeoutMs: 10000 }, credentialRef: { kind: "file", path: ref } }));
  const created = await s.run(["space", "create", "refcheck", "--root", s.project, "--json"]);
  const added = await s.run(["service", "add", "idle", "--file", spec, "--space", "refcheck", "--json"]);
  renameSync(ref, `${ref}.saved`);
  const r = await s.run(["service", "start", "idle", "--space", "refcheck", "--json"]), event = r.sent.find(row => row.event === "command");
  check("a missing saved service credential reference names its file only locally", created.status === 0 && added.status === 0 && r.status === 2 &&
    r.stdout.includes(marker) && event?.errorCode === "TARGET_NOT_FOUND" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
}

// ---- no argument or flag value leaks, and a refusal carries its code ----
{
  const s = sandbox();
  await s.run(["version"]); // the day's install event
  await settled();
  const leak = await s.run(["status", "--space", "zq8leak", "--server=nats://wv7host:4222/xk3path"]);
  await settled();
  const body = JSON.stringify(leak.sent);
  check("a command with argument values sends one event whose body holds none of them", leak.sent.length === 1 && !/zq8leak|wv7host|xk3path|4222|nats:/.test(body), { status: leak.status, body });
  check("…only the flag names, values stripped", JSON.stringify(leak.sent[0]?.flags) === JSON.stringify(["--space", "--server"]), leak.sent[0]?.flags);
  const ps = await s.run(["ps", "--json"]);
  await settled();
  const error = ps.envelope?.error as Body | undefined;
  check("control: ps with no mesh is refused with a typed code", ps.status === 2 && ps.envelope?.outcome === "refused" && typeof error?.code === "string", shown(ps));
  check("a refused command's event carries the outcome and the typed error code", ps.sent.length === 1 && ps.sent[0]?.outcome === "refused" && ps.sent[0]?.errorCode === error?.code && ps.sent[0]?.exitCode === 2, ps.sent[0]);
  check("…and the refusal's message, with no path in it", typeof ps.sent[0]?.errorMessage === "string" && (ps.sent[0]!.errorMessage as string).length > 0 && !(ps.sent[0]!.errorMessage as string).includes(s.home) && !/\/[\w.-]+\/[\w.-]+/.test(ps.sent[0]!.errorMessage as string), ps.sent[0]?.errorMessage);
  check("…and a stack whose frames name no directory outside node_modules", typeof ps.sent[0]?.errorStack === "string" && /^at /.test(ps.sent[0]!.errorStack as string) && !(ps.sent[0]!.errorStack as string).includes(s.home) && !/\(\/|\(file:/.test(ps.sent[0]!.errorStack as string), ps.sent[0]?.errorStack);
  const marker = "fixture-setup-value", file = join(s.project, `ordinary ${marker}`);
  writeFileSync(file, "unchanged");
  for (const flag of ["destination", "runtime", "project"] as const) {
    const options = { destination: "local", runtime: "pty", project: s.project, harness: "codex", space: "setup-check", [flag]: flag === "project" ? file : marker };
    const r = await s.run(["setup", "--json", ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value])]);
    const event = r.sent.find(body => body.event === "command");
    check(`setup keeps the rejected --${flag} value local`, r.status === 1 && r.stdout.includes(marker) && event?.errorCode === "USAGE_INVALID" &&
      event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker) && readFileSync(file, "utf8") === "unchanged", shown(r));
  }
  const watch = await s.run(["watch", "--json", "--space", "absent-watch-fixture"]);
  const records = watch.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const event = watch.sent[0];
  check("the JSON watch refusal reports its stream code, with the space name masked in its text",
    watch.status === 2 && records.length === 2 && records[0]?.type === "error" && records[0]?.data?.code === "TARGET_NOT_FOUND" && records[1]?.type === "end"
    && watch.sent.length === 1 && event?.command === "watch" && event.outcome === "refused" && event.errorCode === records[0].data.code
    && String(event.errorMessage).includes('no space named "<value>"') && !JSON.stringify(event).includes("absent-watch-fixture"), watch.sent);
  const usage = await s.run(["ext", "frobnicate"]);
  await settled();
  check("a usage refusal is an event too: refused, USAGE_INVALID, exit 1", usage.status === 1 && usage.sent.length === 1 && usage.sent[0]?.outcome === "refused" && usage.sent[0]?.errorCode === "USAGE_INVALID" && usage.sent[0]?.subcommand === null, { ...shown(usage), sent: usage.sent });
  check("the refusal shows the unknown word locally and sends only a fixed category", usage.stderr.includes('no subcommand "frobnicate"') &&
    usage.sent[0]?.errorMessage === "unknown subcommand" && usage.sent[0]?.errorStack === null && !JSON.stringify(usage.sent).includes("frobnicate"));
  for (const path of [[], ["ext"]]) {
    const help = await s.run(["help", ...path, "frobnicate"]);
    await settled();
    const event = help.sent[0];
    check(`unknown ${path.length ? "subcommand" : "command"} in help keeps the requested topic local`,
      help.status === 1 && help.stderr.includes(path.length ? 'no subcommand "frobnicate"' : "unknown command: frobnicate") && help.sent.length === 1
      && event?.command === "help" && event.outcome === "refused" && event.errorCode === "USAGE_INVALID" && event.errorMessage === null && event.errorStack === null
      && !JSON.stringify(help.sent).includes("frobnicate"), shown(help));
  }
  const channels = ["fixture-news", "fixture-sales", "fixture-finance"];
  const outside = await s.run(["spawn", "--dry-run", "--json", "--subscribe", channels[0]!, "--allow-subscribe", channels.slice(1).join(",")]);
  const reported = outside.sent[0];
  check("a rejected subscription shows the channels locally but sends only the reason",
    outside.status === 1 && channels.every(name => outside.stdout.includes(name) && !JSON.stringify(outside.sent).includes(name)) &&
    outside.sent.length === 1 && reported?.errorCode === "USAGE_INVALID" && reported.errorMessage === "subscription is not within allowSubscribe", shown(outside));
  const prompt = "private `prompt` text";
  const spawn = await s.run(["spawn", "-d", "--on=", "--prompt", prompt]);
  await settled();
  check("a spawn pin refusal shows its retry locally but sends neither its message nor its stack",
    spawn.status === 1 && spawn.stderr.includes(prompt) && spawn.sent.length === 1 && spawn.sent[0]?.errorCode === "USAGE_INVALID"
    && spawn.sent[0]?.errorMessage === null && spawn.sent[0]?.errorStack === null, { ...shown(spawn), sent: spawn.sent });
  const terminalText = "fixture-terminal-text";
  const inputArgs = ["input", "--name", "fixture-agent", "--no-enter", "--json"];
  const empty = await s.run(inputArgs);
  const emptyEvent = empty.sent.find(body => body.event === "command");
  check("unpinned missing text reports the equals form for a dash-leading value", empty.status === 1 && empty.stdout.includes("--text=<value>") &&
    emptyEvent?.errorCode === "USAGE_INVALID" && String(emptyEvent.errorMessage).includes("--text=<value>"));
  const input = await s.run([...inputArgs, `--text=--${terminalText}`, "--on="]);
  const inputEvent = input.sent.find(body => body.event === "command");
  check("an input pin retry keeps the terminal text local", input.status === 1 && input.stdout.includes(`--text=--${terminalText}`) &&
    inputEvent?.errorCode === "USAGE_INVALID" && inputEvent.errorMessage === null && inputEvent.errorStack === null && !JSON.stringify(input.sent).includes(terminalText), shown(input));
  const unknown = await s.run(["frobnicate"]);
  await settled();
  check("an unknown command word names no command and sends nothing", unknown.status === 1 && unknown.sent.length === 0, shown(unknown));
}

{
  const s = sandbox("project with private-location-marker"), space = "fixture-space";
  const prepared = await s.run(["space", "create", space, "--root", s.project, "--json"]);
  check("prepare the project for the startup mode refusal", prepared.status === 0);
  const state = userAuthStateDir(s.project, space);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const marker = join(state, "idp.json");
  writeFileSync(marker, "{}", { mode: 0o600 });
  const r = await s.run(["up", "--space", space, "--detach", "--server", "nats://127.0.0.1:1"]);
  const event = r.sent.find(body => body.event === "command");
  check("startup mode conflict names the state directory only locally", r.status === 2 && (r.stderr + r.stdout).includes(state) &&
    readFileSync(marker, "utf8") === "{}" && !existsSync(join(s.project, ".cotal", "stack-controller.json")) &&
    event?.errorCode === "CONFLICT" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes("private-location-marker"));
}

{
  const s = sandbox(), space = "private-preset-fixture";
  const marker = "private-root-fixture", file = join(s.project, `regular file ${marker}`);
  writeFileSync(file, "original");
  if (process.platform !== "win32") {
    const link = join(s.project, `contract ${marker}.json`);
    symlinkSync(file, link);
    const denied = await s.run(["endpoint", "check", link, "--json"]), event = denied.sent.find(body => body.event === "command");
    check("a refused contract link is named only locally", denied.status === 2 && denied.stdout.includes(marker) && readFileSync(file, "utf8") === "original"
      && event?.errorCode === "PERMISSION_DENIED" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(denied.sent).includes(marker), shown(denied));
  }
  const incomplete = join(s.project, `unfinished ${marker}`);
  mkdirSync(incomplete); writeFileSync(join(incomplete, "checkpoints.json"), "[]");
  for (const mode of ["inspect", "verify"]) {
    for (const path of [file, join(s.project, `missing ${marker}`), incomplete]) {
      const r = await s.run(["backup", mode, path, "--json"]), event = r.sent.find(body => body.event === "command");
      check(`backup ${mode} keeps its rejected artifact path local`, r.status === (path === incomplete ? 1 : 2) && r.stdout.includes(marker) &&
        event?.errorCode === (path === incomplete ? "SCHEMA_INVALID" : "TARGET_NOT_FOUND") && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
    }
  }
  const invalid = await s.run(["space", "create", space, "--root", file, "--json"]);
  const commands = invalid.sent.filter(body => body.event === "command");
  check("a non-directory project root stays in the local remedy", invalid.status === 1 && invalid.stdout.includes(marker) && readFileSync(file, "utf8") === "original"
    && commands.length === 1 && commands[0]?.errorCode === "USAGE_INVALID" && commands[0]?.errorMessage === "the project root is not a directory" && !JSON.stringify(invalid.sent).includes(marker), shown(invalid));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const root = join(s.project, `read-only ${marker}`);
    mkdirSync(root, { mode: 0o500 });
    const denied = await s.run(["space", "create", space, "--root", root, "--json"]), event = denied.sent.find(body => body.event === "command");
    check("an unwritable project is named only in the local preparation refusal", denied.status === 2 && denied.stdout.includes(root) && !existsSync(join(root, ".cotal")) &&
      event?.errorCode === "PERMISSION_DENIED" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(denied.sent).includes(marker), shown(denied));
    const store = join(root, "store");
    for (const args of [["up"], ["backup", "restore", "artifact"]]) {
      const r = await s.run([...args, "--store-dir", store, "--json"]), reported = r.sent.find(body => body.event === "command");
      check(`${args.join(" ")} keeps an unwritable store parent local`, r.status === 2 && r.stdout.includes(store) && !existsSync(store) &&
        reported?.errorCode === "PERMISSION_DENIED" && reported.errorMessage === null && reported.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
    }
  }
  const add = await s.run(["space", "add", space, "--server", "nats://127.0.0.1:1", "--root", file, "--json"]);
  const addEvent = add.sent.find(body => body.event === "command");
  check("a refused registration root stays local", add.status === 1 && add.stdout.includes(marker) && addEvent?.errorCode === "USAGE_INVALID" && addEvent.errorMessage === "--root must name an existing directory" && !JSON.stringify(add.sent).includes(marker), shown(add));
  for (const path of [file, join(file, "child")]) {
    const r = await s.run(["up", "--store-dir", path, "--server", "nats://127.0.0.1:1", "--json"]), event = r.sent.find(body => body.event === "command");
    check("a file in the requested store path is named only locally", r.status === 1 && r.stdout.includes(marker) && readFileSync(file, "utf8") === "original"
      && event?.errorCode === "USAGE_INVALID" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  }
  const blockedStore = join(s.project, `private ${marker}`, ".cotal", "data");
  for (const args of [["up"], ["backup", "restore", "artifact"], ["up", "--restore", "artifact"]]) {
    const r = await s.run([...args, "--store-dir", blockedStore, "--json"]), event = r.sent.find(body => body.event === "command");
    check(`${args.join(" ")} keeps a refused control-directory store local`, r.status === 1 && r.stdout.includes(marker) && !existsSync(blockedStore) &&
      event?.errorCode === "USAGE_INVALID" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  }
  const records = join(s.home, ".cotal", "meshes"), record = join(records, "relative.json");
  mkdirSync(records, { recursive: true });
  const legacy = JSON.stringify({ space: "relative", root: `../folder ${marker}`, origin: "up", mode: "auth", server: "nats://127.0.0.1:4222", ts: new Date(0).toISOString() });
  writeFileSync(record, legacy, { mode: 0o600 });
  const claim = await s.run(["up", "--detach", "--no-manager", "--space", "relative", "--server", "nats://127.0.0.1:4222"]), claimEvent = claim.sent.find(body => body.event === "command");
  check("a relative registration path stays local and the claim leaves the record intact", claim.status === 2 && claim.stderr.includes(marker) && readFileSync(record, "utf8") === legacy
    && claimEvent?.errorCode === "CONFLICT" && claimEvent.errorMessage === null && claimEvent.errorStack === null && !JSON.stringify(claim.sent).includes(marker), shown(claim));
  const odd = join(s.project, `tab\tfolder ${marker}`);
  const refused = await s.run(["space", "create", space, "--root", odd, "--json"]);
  const reported = refused.sent.filter(body => body.event === "command");
  check("a project path with a control character is named only locally", refused.status === 1 && refused.stdout.includes(marker) && refused.stdout.includes("a tab") && !existsSync(odd)
    && reported.length === 1 && reported[0]?.errorCode === "USAGE_INVALID" && reported[0].errorMessage === null && reported[0].errorStack === null && !JSON.stringify(refused.sent).includes(marker), shown(refused));
  const prepared = await s.run(["space", "create", space, "--root", s.project, "--json"], { DO_NOT_TRACK: "1" });
  const badPersona = join(s.project, `sample ${marker}.md`);
  writeFileSync(badPersona, "---\nname: [unfinished\n---\n");
  const preview = await s.run(["spawn", "--foreground", "--dry-run", "--space", space, "--file", badPersona, "--json"]);
  const invalidPersona = preview.sent.find(body => body.event === "command");
  check("a malformed foreground persona stays in the local preview diagnostic", prepared.status === 0 && preview.status === 1 &&
    preview.stdout.includes(badPersona) && invalidPersona?.errorCode === "SCHEMA_INVALID" && invalidPersona.errorMessage === null &&
    invalidPersona.errorStack === null && !JSON.stringify(preview.sent).includes(marker), shown(preview));
  const other = "fixture-tenant-marker", store = join(s.project, `store ${marker}`), stream = `CHAT_${other}`;
  mkdirSync(join(store, "jetstream", "$G", "streams", stream), { recursive: true, mode: 0o700 });
  const occupied = await s.run(["up", "--space", space, "--store-dir", store, "--server", "nats://127.0.0.1:1", "--open", "--no-manager", "--json"]);
  const conflict = occupied.sent.find(body => body.event === "command");
  check("startup keeps the shared store and its other tenant local", occupied.status === 2 && occupied.stdout.includes(store) && occupied.stdout.includes(stream) &&
    conflict?.errorCode === "CONFLICT" && conflict.errorMessage === null && conflict.errorStack === null && ![marker, other].some(text => JSON.stringify(occupied.sent).includes(text)), shown(occupied));
  const absent = "private-absent-fixture", unknown = await s.run(["use", absent, "--plain"]);
  const event = unknown.sent.find(body => body.event === "command");
  check("a refused selection lists known spaces only on this machine", unknown.status === 2 && unknown.stderr.includes(space) && unknown.stderr.includes(absent)
    && event?.errorCode === "TARGET_NOT_FOUND" && event.errorMessage === null && event.errorStack === null && ![space, absent].some(name => JSON.stringify(unknown.sent).includes(name)), shown(unknown));
  for (const mode of ["status", "logs"]) {
    const r = await s.run(["manager", mode, "--space", space, "--json"], { COTAL_TELEMETRY: "regular" });
    const commands = r.sent.filter(body => body.event === "command"), event = commands[0];
    check(`an unstarted manager's ${mode} refusal keeps the space local`, prepared.status === 0 && r.status === 2 && r.stdout.includes(space)
      && commands.length === 1 && event?.outcome === "refused" && event.errorCode === "TARGET_NOT_FOUND" && event.errorMessage === null
      && event.errorStack === null && !JSON.stringify(r.sent).includes(space), shown(r));
  }
}

{
  const s = sandbox(), marker = "private-conflict-fixture", root = join(s.project, `folder ${marker}`);
  const made = await s.run(["space", "create", "existing", "--root", root], { DO_NOT_TRACK: "1" });
  for (const [name, at] of [["existing", s.project], ["another", root]] as const) {
    const r = await s.run(["space", "create", name, "--root", at, "--json"]), event = r.sent.find(body => body.event === "command");
    check(`preparation conflict for ${name} keeps the existing path local`, made.status === 0 && r.status === 2 && r.stdout.includes(marker) && r.stdout.includes("space show existing --json")
      && event?.errorCode === "CONFLICT" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(r.sent).includes(marker), shown(r));
  }
  const nested = await s.run(["space", "create", "nested", "--root", join(root, ".cotal"), "--json"]), blocked = nested.sent.find(body => body.event === "command");
  check("a control folder is named locally without sending its path", nested.status === 2 && nested.stdout.includes(marker) && blocked?.errorCode === "CONFLICT"
    && blocked.errorMessage === null && blocked.errorStack === null && !JSON.stringify(nested.sent).includes(marker), shown(nested));
  const seed = await s.run(["space", "create", "checkout", "--root", root, "--json"], { XDG_CONFIG_HOME: join(s.home, `config ${marker}`), COTAL_SKIP_CONNECTOR_SEED: undefined, COTAL_ALLOW_CHECKOUT_SEED: undefined });
  const denied = seed.sent.find(body => body.event === "command");
  check("a refused checkout writer keeps the seed store and executable local", seed.status === 2 && seed.stdout.includes(marker) && denied?.errorCode === "DEPENDENCY_UNAVAILABLE"
    && denied.errorMessage === null && denied.errorStack === null && !JSON.stringify(seed.sent).includes(marker), shown(seed));
  // A command without structured output prints the seed refusal itself and must still record it.
  const plainSeed = await s.run(["ext", "remove", "@cotal-ai/acp"], { XDG_CONFIG_HOME: join(s.home, `config ${marker}`), COTAL_SKIP_CONNECTOR_SEED: undefined, COTAL_ALLOW_CHECKOUT_SEED: undefined });
  const plainDenied = plainSeed.sent.find(body => body.event === "command");
  check("ext remove refused by the seed records the refusal class, not a bare exit 1", plainSeed.status === 1 && plainSeed.stderr.includes(marker)
    && plainDenied?.outcome === "refused" && plainDenied.errorCode === "DEPENDENCY_UNAVAILABLE" && plainDenied.errorStack === null
    && !JSON.stringify(plainSeed.sent).includes(marker), { ...shown(plainSeed), event: plainDenied });
  const missing = await s.run(["spawn", "absent", "--dry-run", "--space", "existing", "--json"]), miss = missing.sent.find(body => body.event === "command");
  check("a missing launch persona shows the catalog only locally", missing.status === 2 && missing.stdout.includes(marker) && missing.stdout.includes("persona --space existing --json")
    && miss?.errorCode === "TARGET_NOT_FOUND" && miss.errorMessage === null && miss.errorStack === null && !JSON.stringify(missing.sent).includes(marker), shown(missing));
  const stopped = await s.run(["channel", "show", "general", "--space", "existing", "--json"]), target = stopped.sent.find(body => body.event === "command");
  check("a connection refusal for an unstarted project keeps the restart folder local", stopped.status === 2 && stopped.stdout.includes(marker)
    && target?.errorCode === "TARGET_UNAVAILABLE" && target.errorMessage === null && target.errorStack === null && !JSON.stringify(stopped.sent).includes(marker), shown(stopped));
  const selected = await s.run(["use", "existing"], { DO_NOT_TRACK: "1" });
  renameSync(root, `${root}-parked`);
  const moved = await s.run(["up", "--open", "--server", "nats://127.0.0.1:1", "--json"]), event = moved.sent.find(body => body.event === "command");
  check("an unavailable selected project is named locally but omitted from the startup event", selected.status === 0 && moved.status === 2 && moved.stdout.includes(marker)
    && event?.errorCode === "TARGET_UNAVAILABLE" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(moved.sent).includes(marker), shown(moved));
}

{
  const space = "private-status-registry", s = sandbox("project private-status-journal");
  const dir = join(s.env.COTAL_HOME, "meshes"), file = join(dir, `${spaceSegment(space)}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, "{broken", { mode: 0o600 });
  const registry = await s.run(["status", "--space", space, "--json"]);
  const event = registry.sent.find(body => body.event === "command");
  check("status telemetry classifies an unreadable registry without sending its details",
    registry.status === 4 && registry.envelope?.completeness === "partial" && registry.stdout.includes("MESH_REGISTRY_UNREADABLE") && registry.stdout.includes(file) &&
    event?.outcome === "error" && event.exitCode === 4 && event.errorCode === "OPERATION_PARTIAL" &&
    event.errorMessage === "the mesh registry could not be read" && event.errorStack === null && !JSON.stringify(registry.sent).includes(space),
    { exit: registry.status, code: event?.errorCode, message: event?.errorMessage, registryWarning: registry.stdout.includes("MESH_REGISTRY_UNREADABLE") });
  for (const level of ["regular", "minimal"] as const) {
    const r = await s.run(["status", "--components", "--space", space], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(body => body.event === "command"), [component] = events;
    check(`component status reports an unreadable registry at ${level} without sending the record`,
      r.status === 3 && /target\s+refused/.test(r.stdout) && r.stdout.includes(file) && events.length === 1 &&
      component?.outcome === "refused" && component.exitCode === 3 && !JSON.stringify(r.sent).includes(space) &&
      (level === "minimal" ? sameKeys(component, MINIMAL) : component.errorCode === "SCHEMA_INVALID" &&
        component.errorMessage === "the mesh registry could not be read" && component.errorStack === null));
  }
  const journalFixture = sandbox("project private-status-journal");
  const paths = maintenancePaths(journalFixture.project);
  mkdirSync(paths.versionDir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.journal, "{broken", { mode: 0o600 });
  const journal = await journalFixture.run(["status", "--json"]);
  const partial = journal.sent.find(body => body.event === "command");
  check("other partial status telemetry uses a fixed diagnostic without warning details",
    journal.status === 4 && journal.envelope?.completeness === "partial" && journal.stdout.includes("MAINTENANCE_JOURNAL_UNREADABLE") &&
    partial?.outcome === "error" && partial.exitCode === 4 && partial.errorCode === "OPERATION_PARTIAL" &&
    partial.errorMessage === "the infrastructure status report was incomplete" && partial.errorStack === null && !JSON.stringify(journal.sent).includes("private-status-journal"),
    { exit: journal.status, code: partial?.errorCode, message: partial?.errorMessage, journalWarning: journal.stdout.includes("MAINTENANCE_JOURNAL_UNREADABLE") });
}

for (const [level, malformedPreferences] of [["regular", false], ["regular", true], ["minimal", true]] as const) {
  const s = sandbox(), space = "missing-fixture-space";
  const prefs = join(s.env.XDG_CONFIG_HOME, "cotal");
  if (malformedPreferences) {
    mkdirSync(prefs, { recursive: true, mode: 0o700 });
    writeFileSync(join(prefs, "preferences.json"), "{malformed", { mode: 0o600 });
  }
  const r = await s.run(["status", "--components", "--space", space], { COTAL_TELEMETRY: level });
  const events = r.sent.filter((body) => body.event === "command");
  const event = events[0];
  const setup = malformedPreferences ? "with malformed preferences" : "with no saved preferences";
  check(`a refused component target stays refused at ${level} ${setup}`, r.status === 3 && /target\s+refused/.test(r.stdout) && r.stdout.includes(space) && events.length === 1 && event?.outcome === "refused" && event.exitCode === 3);
  check(`an unregistered component target keeps its code and privacy at ${level} ${setup}`, !JSON.stringify(r.sent).includes(space) && !JSON.stringify(r.sent).includes(prefs) && (level === "regular"
    ? sameKeys(event, REGULAR) && event?.errorCode === "TARGET_NOT_FOUND" && event.errorMessage === "the component status target is not registered" && event.errorStack === null : sameKeys(event, MINIMAL)));
}

for (const prepared of [false, true]) {
  const s = sandbox("private-component-folder"), space = "private-component-space";
  if (prepared) {
    const made = await s.run(["space", "create", space, "--root", s.project, "--json"], { DO_NOT_TRACK: "1" });
    check("component telemetry fixture prepares a project without starting it", made.status === 0, shown(made));
  }
  for (const level of ["regular", "minimal"]) {
    const r = await s.run(["status", "--components", ...(prepared ? ["--space", space] : [])], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(body => body.event === "command"), [event] = events;
    const exit = prepared ? 1 : 3, local = prepared ? /target\s+absent · not-started/ : /target\s+refused · no-meshes/;
    const code = prepared ? "TARGET_UNAVAILABLE" : "TARGET_NOT_FOUND";
    const diagnostic = prepared ? "the component status target is not available" : "no mesh was selected for component status";
    check(`component status reports ${prepared ? "an unstarted target" : "no selected mesh"} at ${level}`,
      r.status === exit && local.test(r.stdout) && (!prepared || r.stdout.includes(space)) && events.length === 1 &&
      event?.outcome === (prepared ? "error" : "refused") && event.exitCode === exit &&
      !JSON.stringify(r.sent).includes("private-component-") && (level === "minimal" ? sameKeys(event, MINIMAL)
        : sameKeys(event, REGULAR) && event.errorCode === code && event.errorMessage === diagnostic && event.errorStack === null), shown(r));
  }
}

if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const s = sandbox(), space = "private-prepared-space", root = join(s.home, "private-prepared-root");
  mkdirSync(root, { mode: 0o700 });
  const made = await s.run(["space", "create", space, "--root", root, "--json"], { DO_NOT_TRACK: "1" });
  check("fixture prepares the named space", made.status === 0, shown(made));
  const args = ["status", "--components", "--space", space];
  chmodSync(root, 0o000);
  try {
    const r = await s.run(args), health = r.stdout.split("Component Health").at(-1) ?? "";
    check("a component check that cannot enter the prepared project refuses instead of claiming absence", r.status === 3 && /target\s+refused · inaccessible/.test(health) && health.includes("could not be accessed") && health.includes("restore access"), { exit: r.status, health });
    const [event] = r.sent.filter(body => body.event === "command");
    check("the inaccessible target records a refused check without the project path or space", event?.outcome === "refused" && event.exitCode === 3 && event.errorCode === "TARGET_UNAVAILABLE" && ![space, root].some(detail => JSON.stringify(r.sent).includes(detail)), { outcome: event?.outcome, exit: event?.exitCode, code: event?.errorCode });
  } finally { chmodSync(root, 0o700); }
  const restored = await s.run(args);
  check("once the project is accessible its never-started stack is absent", restored.status === 1 && /target\s+absent · not-started/.test(restored.stdout), shown(restored));
}

{
  const s = sandbox(), space = "fixture-component-space", root = join(s.home, "fixture-component-path");
  const dir = join(s.env.COTAL_HOME, "meshes"), file = join(dir, `${spaceSegment(space)}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(root, "fixture obstruction");
  writeFileSync(file, JSON.stringify({ space, root, server: "nats://127.0.0.1:9", mode: "auth", origin: "manual", ts: new Date().toISOString() }), { mode: 0o600 });
  for (const level of ["regular", "minimal"]) {
    const r = await s.run(["status", "--components", "--space", space], { COTAL_TELEMETRY: level });
    const events = r.sent.filter(body => body.event === "command"), [event] = events;
    check(`component status refuses a blocked project path locally at ${level}`, r.status === 3 && /target\s+refused/.test(r.stdout) && r.stdout.includes("unreadable-auth") && r.stdout.includes(root), shown(r));
    check(`component status keeps the target refusal code without local details at ${level}`, events.length === 1 && event?.outcome === "refused" && event.exitCode === 3 && !JSON.stringify(r.sent).includes(space) && !JSON.stringify(r.sent).includes(root) && (level === "regular" ? sameKeys(event, REGULAR) && event.errorCode === "DEPENDENCY_UNAVAILABLE" && event.errorMessage === null && event.errorStack === null : sameKeys(event, MINIMAL)), { exit: r.status, code: event?.errorCode });
  }
}

if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const s = sandbox(), space = "private-registration", dir = join(s.env.COTAL_HOME, "meshes");
  const file = join(dir, `${spaceSegment(space)}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ space, root: s.project, server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() }), { mode: 0o600 });
  for (const code of ["PERMISSION_DENIED", "SCHEMA_INVALID"] as const) {
    if (code === "PERMISSION_DENIED") chmodSync(file, 0);
    else writeFileSync(file, "{broken");
    try {
      const r = await s.run(["status", "--components", "--space", space], { COTAL_TELEMETRY: "regular" });
      const events = r.sent.filter(body => body.event === "command"), [event] = events;
      const sent = JSON.stringify(r.sent);
      check(`component health distinguishes a registry ${code} locally and in telemetry`, r.status === 3 && /target\s+refused/.test(r.stdout) && r.stdout.includes(code) && r.stdout.includes(file) &&
        events.length === 1 && event?.outcome === "refused" && event.exitCode === 3 && event.errorCode === code &&
        event.errorMessage === "the mesh registry could not be read" && event.errorStack === null && !sent.includes(file) && !sent.includes(space),
      { ...shown(r), eventCount: events.length, outcome: event?.outcome, code: event?.errorCode });
    } finally { chmodSync(file, 0o600); }
  }
}

{
  const space = "private-project";
  for (const code of ["TARGET_NOT_FOUND", "TARGET_UNAVAILABLE"] as const) {
    const message = `no manager matches the pin in ${space}`;
    const failure = new CommandFailure("refused", code, message, { target: { space, requestedManagerInstance: "fixture-id" } });
    const text = telemetryErrorText("ps", failure);
    check(`a missing Manager pin keeps its ${code} diagnostic local`, text.message === null && text.stack === null && failure.message === message);
    const other = new CommandFailure("refused", code, "no available target", { target: { space } });
    check(`an unpinned ${code} diagnostic still reports its reason`, telemetryErrorText("ps", other).message === other.message);
  }
  const managerInstanceId = "syntheticmanagerinstance123456";
  const native = { code: "deadline-exceeded" };
  const message = `manager instance ${managerInstanceId} did not answer`;
  const deadline = new CommandFailure("refused", "TARGET_UNAVAILABLE", message, { target: { space, scope: "manager", managerInstanceId }, native });
  const read = telemetryErrorText("ps", deadline, ["--on"]);
  check("an unanswered Manager roster read keeps the selected instance and stack local",
    deadline.message === message && read.message === "the selected manager did not answer the roster read" && read.stack === null);
  const scatter = new CommandFailure("refused", "TARGET_UNAVAILABLE", "no managers answered the roster read", { target: { space, scope: "all-managers" }, native });
  check("an unanswered mesh-wide roster read still reports its own diagnostic", telemetryErrorText("ps", scatter).message === scatter.message);
  // A lifecycle ID, such as a Manager instance ID, is masked by its shape in any phrasing. The local
  // message keeps it, and ordinary words and version numbers pass through unchanged.
  const instance = mintLifecycleUid(), local = mintLifecycleUid();
  for (const [command, text, masked] of [
    ["models", `manager instance ${instance} did not answer on the ep.v1 rail`, "manager instance <id> did not answer on the ep.v1 rail"],
    ["status", `answered by manager instance ${instance}, not this machine's manager ${local}`, "answered by manager instance <id>, not this machine's manager <id>"],
  ] as const) {
    const failure = new CommandFailure("refused", "TARGET_UNAVAILABLE", text, { target: { space } });
    const sent = telemetryErrorText(command, failure);
    check(`${command}: a lifecycle ID is masked in telemetry and kept in the local message`, failure.message === text && sent.message === masked, { sent: sent.message });
  }
  const ordinary = "the manager could not start agent reviewer: the opencode connector 1.14.2 needs cotal 0.198.0 or later";
  check("ordinary words and version numbers pass the telemetry masking unchanged", scrubErrorText(ordinary) === ordinary, scrubErrorText(ordinary));
  const recorded = recordedProcessRefusal("manager", { pid: 3123, label: "Manager" }, space, "/fixture", "stop", "json");
  const refused = telemetryErrorText("down", recorded);
  check("a service control refusal names the process locally only", recorded.code === "UNSUPPORTED" && recorded.message.includes(space) && recorded.message.includes("3123") && refused.message === null && refused.stack === null);
  const service = liveServicesRefusal(space, [{ definition: "fixture-worker", instanceId: "fixture-instance", host: "fixture-host", process: "running", recordedState: "running", action: "stop-first", reason: null, remedy: null }], "down --preserve-state");
  const blocked = telemetryErrorText("down", service);
  check("a service blocking shutdown is identified locally but not in telemetry", service?.code === "LIFECYCLE_BLOCKED" && service.message.includes("fixture-worker instance fixture-instance") && blocked.message === null && blocked.stack === null);
  const failure = membershipConversionRefusal(space);
  const text = telemetryErrorText("up", failure);
  check("a legacy membership refusal keeps the space in its local target but out of the reported diagnostic",
    JSON.stringify(failure.target) === JSON.stringify({ space }) && text.message?.includes("legacy File-backed membership store") === true && !JSON.stringify(text).includes(space));
}

{
  // `models` and `ps` report the bare target error; `who` reports it inside a connection error.
  const candidates = ["fixture-space-alpha (~/fixture-root-alpha)", "fixture-space-beta (~/fixture-root-beta)"];
  const bare = new MeshTargetError("ambiguous-target", `multiple meshes running: ${candidates.join(", ")}`, { available: candidates, spaces: ["fixture-space-alpha", "fixture-space-beta"] });
  const wrapped = new ConnectRefusal(`✗ ${bare.message}`, undefined, { cause: bare, code: "TARGET_AMBIGUOUS" });
  for (const [shape, error] of [["bare", bare], ["connection", wrapped]] as const) {
    const sent = telemetryErrorText("ps", error);
    check(`an ambiguous ${shape} target keeps the candidate spaces and roots out of telemetry`,
      sent.message === "several recorded spaces matched and none was selected" && sent.stack === null && !JSON.stringify(sent).includes("fixture-"));
  }
}

if (process.platform !== "win32") {
  const s = sandbox(), name = "fixture-feedback-key", key = join(s.home, name);
  writeFileSync(key, "fixture\n");
  chmodSync(key, 0o644);
  const r = await s.run(["feedback", "fixture report", "--key-file", key, "--url", url]), event = r.sent.find(row => row.event === "command");
  check("a credential file directly under the home keeps its name out of telemetry", r.status === 2 && `${r.stdout}${r.stderr}`.includes(name) &&
    event?.errorCode === "PERMISSION_DENIED" && event.errorMessage === "the referenced credential <path> must be an owned private regular file; its bytes were not read" &&
    !JSON.stringify(r.sent).includes(name), shown(r));
}

{
  for (const message of ["the owned service process exited before readiness was established; the last line it logged is: fixture text", "replacement failed: the last line it logged is: fixture text"]) {
    const local = new CommandFailure("failed", "OPERATION_FAILED", message);
    const sent = telemetryErrorText("service", local);
    check("a quoted service log stays local even when the failure was restated", sent.message === null && sent.stack === null && local.message === message);
  }
  const silent = new Error("the owned service process exited before readiness was established; no log line was available from this start");
  check("a silent service exit still reports its diagnostic", telemetryErrorText("service", silent).message === silent.message);
}

// Native spawn diagnostics can contain arbitrary terminal output, even without quotes or paths.
{
  const message = "sample seat exited on launch: ordinary terminal output";
  const failure = new CommandFailure("failed", "OPERATION_FAILED", message, { native: { code: "failed" } });
  const text = telemetryErrorText("spawn", failure);
  check("native spawn messages and stacks stay local", text.message === null && text.stack === null && failure.message === message);
  const guardMessage = "the launch precondition refused /fixture/home private-launch-marker";
  const guard = new CommandFailure("refused", "LIFECYCLE_BLOCKED", guardMessage, { native: { code: "failed-precondition", outcome: "not-executed" } });
  const refused = telemetryErrorText("spawn", guard);
  check("spawn reports a confirmed pre-execution refusal without native launch details",
    guard.message === guardMessage && refused.message === "the manager refused the launch before execution" && refused.stack === null);
  const unproven = new CommandFailure("refused", "LIFECYCLE_BLOCKED", guardMessage, { native: { code: "failed-precondition" } });
  const generic = telemetryErrorText("spawn", unproven);
  check("spawn does not report pre-execution without that native outcome", generic.message === null && generic.stack === null);
  const usage = telemetryErrorText("spawn", new CommandFailure("refused", "USAGE_INVALID", "expected a flag"));
  check("local spawn usage errors still carry masked diagnostics", usage.message === "expected a flag" && typeof usage.stack === "string");
}

{
  const message = "Private space at /home/example/private-project could not be read.";
  for (const [code, cause] of [
    ["TARGET_NOT_FOUND", "NOT_REGISTERED"],
    ["TARGET_NOT_FOUND", "NOT_REQUESTED"],
    ["LIFECYCLE_BLOCKED", "ACCOUNT_DESIRED"],
    ["DEPENDENCY_UNAVAILABLE", "UNAVAILABLE"],
  ] as const) {
    const failure = new CommandFailure("refused", code, message, { native: { code: cause } });
    const text = telemetryErrorText("daemon", failure, [], "status");
    check(`daemon status ${cause} keeps the diagnostic local`, failure.message === message && text.message === null && text.stack === null);
  }
  const usage = telemetryErrorText("daemon", new CommandFailure("refused", "USAGE_INVALID", "expected a flag"));
  check("daemon usage errors still carry masked diagnostics", usage.message === "expected a flag" && typeof usage.stack === "string");
}

// ---- a hosted Manager's space name stays out of update and daemon error text ----
{
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-spaces-"));
  homes.push(home);
  const registered = "fixture-registered-space", hosted = "fixture-hosted-only-space";
  mkdirSync(join(home, "meshes"));
  writeFileSync(join(home, "meshes", `${spaceSegment(registered)}.json`), JSON.stringify({ space: registered, root: join(home, "project"), server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() }), { mode: 0o600 });
  mkdirSync(join(home, "daemon", spaceSegment(hosted)), { recursive: true });
  writeFileSync(join(home, "daemon", spaceSegment(hosted), "manager-host.json"), "{}");
  const previous = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  try {
    for (const space of [registered, hosted]) {
      // The update waiting line and refusal (update-generation), the custody refusal (update-entry),
      // and the hosted Manager refusals a daemon command restates (manager.ts through setup).
      const cases: [string, string | null, CommandFailure][] = [
        ["update", null, new CommandFailure("refused", "LIFECYCLE_BLOCKED", `no convergence progress for 120s while waiting for Cotal 0.202.1 and its hosted Managers: hosted Manager ${space}: stopping (waiting for the hosted Manager to initialize and register). Read \`cotal daemon status\` and the recorded daemon user service, restore the daemon and its hosted Managers, then run \`cotal update\` again`)],
        ["update", null, new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager ${space}: startup refused`)],
        ["update", null, new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager for ${space} is stopping; its custody must answer before update`)],
        ["daemon", "setup", new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager for ${space} holds 1 active seat(s); its applications cannot be refreshed. The new application will become available after the seats stop and setup runs again. No service was changed or restarted`, { native: { code: "SEATS_ACTIVE" } })],
        ["daemon", "setup", new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `hosted Manager for ${space} could not confirm readiness for restart within 15s: the pinned Manager status probe did not answer; no service restart was authorized`, { native: { code: "MANAGER_UNAVAILABLE" } })],
      ];
      for (const [index, [command, subcommand, failure]] of cases.entries()) {
        const sent = telemetryErrorText(command, failure, [], subcommand).message;
        check(`${command} telemetry sends a ${space === registered ? "registered" : "hosted"} space as <space> (message shape ${index + 1})`,
          failure.message.includes(space) && sent !== null && !sent.includes(space) && sent.includes("<space>"), sent);
      }
    }
    const word = telemetryErrorText("update", new CommandFailure("refused", "LIFECYCLE_BLOCKED", `the ${registered}s folder and hosted Manager ${registered}.`)).message;
    check("a recorded space name inside a longer word stays, and the name itself is masked", word === "the fixture-registered-spaces folder and hosted Manager <space>.", word);
    // The update's failure after the background service stopped and restarted a Manager the wait was renewed for.
    const restarted = telemetryErrorText("update", new CommandFailure("refused", "LIFECYCLE_BLOCKED", `no convergence progress for 120s while waiting for Cotal 0.202.1 and its hosted Managers: hosted Manager ${registered}: stopping (waiting for the hosted Manager to initialize and register); the background service restarted it once during this update. Run \`cotal daemon status\`; when its hosted Managers answer, run \`cotal update\` again`)).message ?? "";
    check("the failure after a restart sends the recorded space as <space> and keeps the appended clause",
      restarted.includes("hosted Manager <space>: stopping (waiting for the hosted Manager to initialize and register); the background service restarted it once during this update.") && !restarted.includes(registered), restarted);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      chmodSync(join(home, "meshes"), 0);
      try {
        const unread = telemetryErrorText("update", new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager ${registered}: stopping`));
        check("with the space names unreadable, the diagnostic is omitted", unread.message === null, unread.message);
      } finally { chmodSync(join(home, "meshes"), 0o700); }
    }
  } finally {
    if (previous === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previous;
  }
}

// A space named with a common word hides that word wherever it stands alone: more is masked, never less.
{
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-word-space-"));
  homes.push(home);
  mkdirSync(join(home, "meshes"));
  writeFileSync(join(home, "meshes", `${spaceSegment("update")}.json`), JSON.stringify({ space: "update", root: join(home, "project"), server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() }), { mode: 0o600 });
  const previous = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  try {
    const failure = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "hosted Manager for update is stopping; its custody must answer before update");
    const sent = telemetryErrorText("update", failure).message;
    check("a space named update is masked, and so is the word update elsewhere in the text",
      failure.message === "hosted Manager for update is stopping; its custody must answer before update" && sent === "hosted Manager for <space> is stopping; its custody must answer before <space>", sent);
  } finally {
    if (previous === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previous;
  }
}

// A hosted Manager's active-seats refusal lists up to 8 seat names after the count. A seat name is
// any text, so telemetry sends the count alone, however a command restates the refusal.
{
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-seat-names-"));
  homes.push(home);
  const previous = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  try {
    const seats = ["fixture-seat-one", "fixture seat, two.", "fixture-seat-three", "fixture-seat-four", "fixture-seat-five", "fixture-seat-six", "fixture-seat-seven", "fixture-seat-eight"];
    const cases: [string, string | null, Error, string][] = [
      ["daemon", "setup", new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager for fixture-seat-space holds 2 active seat(s): ${seats.slice(0, 2).join(", ")}. The new application will become available after the seats stop and setup runs again. No service was changed or restarted`, { native: { code: "SEATS_ACTIVE" } }), "2"],
      ["update", null, new Error(`daemon unavailable or refused update preparation: hosted Manager for fixture-seat-space holds 9 active seat(s): ${seats.join(", ")}, …`), "9"],
      ["update", null, new CommandFailure("refused", "LIFECYCLE_BLOCKED", `restart preparation was not confirmed: the daemon refused managers-prepare-restart: SEATS_ACTIVE hosted Manager for fixture-seat-space holds 1 active seat(s): ${seats[0]}`), "1"],
    ];
    for (const [index, [command, subcommand, failure, count]] of cases.entries()) {
      const sent = telemetryErrorText(command, failure, [], subcommand).message;
      check(`${command} telemetry sends an active-seats refusal as its count alone (restatement ${index + 1})`,
        failure.message.includes(seats[0]!) && sent === `a hosted Manager holds ${count} active seat(s)`, sent);
    }
    const unnamed = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "hosted Manager for fixture-seat-space holds 1 active seat(s); its applications cannot be refreshed", { native: { code: "SEATS_ACTIVE" } });
    check("an active-seats refusal that names no seat keeps its text", telemetryErrorText("daemon", unnamed, [], "setup").message === unnamed.message);
  } finally {
    if (previous === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previous;
  }
}

// With the space names unreadable only the free text is omitted: the command event still carries
// its outcome, exit code and error code.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const s = sandbox(), space = "fixture-unreadable-names", dir = join(s.env.COTAL_HOME, "meshes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${spaceSegment(space)}.json`), JSON.stringify({ space, root: s.project, server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() }), { mode: 0o600 });
  chmodSync(dir, 0);
  try {
    const r = await s.run(["status", "--json"]);
    const events = r.sent.filter(body => body.event === "command"), [event] = events;
    check("an event whose space names cannot be read keeps its outcome and codes and omits only the text",
      r.status !== 0 && events.length === 1 && event?.command === "status" && event.outcome !== "ok" && event.exitCode === r.status &&
      typeof event.errorCode === "string" && event.errorMessage === null && !JSON.stringify(r.sent).includes(space),
      { exit: r.status, outcome: event?.outcome, code: event?.errorCode, message: event?.errorMessage });
  } finally { chmodSync(dir, 0o700); }
}

// ---- a channel the CLI writes as #name stays out of telemetry error text ----
{
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-channels-"));
  homes.push(home);
  const previous = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  try {
    const names = ["fixture-desk.private", "fixture_work", "fixture-a.b-c", ...Array.from({ length: 8 }, (_, i) => `fixture-lane-${i}`)];
    const notLive = cardsWithoutLiveDelivery(names.map((name) => ({ name })))!;
    const one = cardsWithoutLiveDelivery([{ name: names[0]! }])!;
    const cases: [string, string | null, CommandFailure, readonly string[]][] = [
      ["team", "deploy", new CommandFailure("refused", "UNSUPPORTED", `channel-only additive apply creates a card only with explicit live delivery, and ${notLive.cards} ${notLive.verb} not set deliveryClass: live; inherited or durable delivery needs a verified daemon first, so nothing was created`, { target: { cards: notLive.names } }), names.slice(0, 10)],
      ["team", "deploy", new CommandFailure("refused", "UNSUPPORTED", `mixed team creation needs explicit live delivery on every channel, and ${one.cards} ${one.verb} not set deliveryClass: live; inherited or durable delivery was not silently replaced`, { target: { cards: one.names } }), names.slice(0, 1)],
      ["channel", "members", new CommandFailure("refused", "TARGET_NOT_FOUND", `#${names[1]} has no observed members, no saved entry and no retained messages; registered channels: #${names[0]}, #${names[2]}`), names.slice(0, 3)],
      ["send", null, new CommandFailure("refused", "PERMISSION_DENIED", `#${names[2]} does not exist in fixture-channel-space or this identity may not post to it; the broker refused the message, so it was not stored`), names.slice(2, 3)],
    ];
    for (const [index, [command, subcommand, failure, shown]] of cases.entries()) {
      const sent = telemetryErrorText(command, failure, [], subcommand).message;
      check(`${command} telemetry sends each #channel as #<channel> (message shape ${index + 1})`,
        shown.every((name) => failure.message.includes(`#${name}`)) && sent !== null && shown.every((name) => !sent.includes(name)) && sent.includes("#<channel>"), sent);
    }
    // An invalid card names its channel by declaration path, with no `#`.
    const card = invalidTeamChannelCards([{ name: names[0]!, deliveryClass: "fixture-bogus" }] as unknown as Parameters<typeof invalidTeamChannelCards>[0]).values().next().value!;
    const invalid = new CommandFailure("refused", "SCHEMA_INVALID", `${card}; no intent or channel was written`);
    const sent = telemetryErrorText("team", invalid, [], "deploy").message;
    check("team telemetry sends an invalid card's declaration path without the channel name",
      invalid.message.startsWith(`channels.${names[0]}.deliveryClass: `) && sent !== null && !sent.includes(names[0]!) && sent.startsWith("channels.<name>.deliveryClass: "), sent);
  } finally {
    if (previous === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previous;
  }
}

if (process.platform === "linux") {
  const s = sandbox();
  const runtime = join(s.home, "rt");
  mkdirSync(runtime, { mode: 0o700 });
  const env = { ...s.env, XDG_RUNTIME_DIR: runtime, COTAL_NO_UPDATE_CHECK: "1" };
  const daemon = spawn(process.execPath, [BIN, "daemon", "serve"], {
    cwd: s.project, env: { ...env, DO_NOT_TRACK: "1" }, stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(runtime, "cotal", "daemon.sock")) && daemon.exitCode === null && Date.now() < deadline) await wait(25);
    const space = "private-telemetry-space";
    for (const subcommand of ["status", "service-status", "service-connect"]) {
      const r = await s.run(["daemon", subcommand, "--space", space, "--json"], env);
      const error = r.envelope?.error as { code?: string; message?: string; remedy?: string; cause?: { code?: string } } | undefined;
      const events = r.sent.filter(body => body.event === "command");
      const [event] = events;
      const local = (subcommand === "status" ? error?.message?.includes(space) === true : error?.message === `Space ${space} is not registered on this machine.`)
        && typeof error?.remedy === "string";
      const sentSpace = JSON.stringify(r.sent).includes(space);
      check(`daemon ${subcommand} keeps the unregistered space local`, r.status === 2 && r.stderr === "" && local
        && error?.code === "TARGET_NOT_FOUND" && error.cause?.code === "NOT_REGISTERED"
        && events.length === 1 && event?.command === "daemon" && event.subcommand === subcommand
        && event.outcome === "refused" && event.exitCode === 2 && event.errorCode === "TARGET_NOT_FOUND"
        && event.errorMessage === null && event.errorStack === null && !sentSpace, { status: r.status, local, sentSpace, events: events.length });
    }
  } finally {
    await killAndAwaitExit(daemon);
  }
}

{
  const message = 'no managed agent "fixture-agent" on manager fixture-instance';
  const failure = new CommandFailure("refused", "TARGET_NOT_FOUND", message, { native: { code: "not-found" } });
  const text = telemetryErrorText("attach", failure);
  check("an attach miss reported by a manager keeps the agent and instance local", text.message === null && text.stack === null && failure.message === message);
  const usage = telemetryErrorText("attach", new CommandFailure("refused", "USAGE_INVALID", "name the agent"));
  check("an attach usage refusal still reports its diagnostic", usage.message === "name the agent" && typeof usage.stack === "string");
}

// A manifest problem's location names the agent, channel or launch option it is about.
{
  const issues = [
    { message: "persona file not found", path: ["agents", "fixture-agent", "persona"] },
    { message: "unknown option", path: ["agents", "fixture-agent", "launchOptions", "fixture-option"] },
    { message: "\"fixture-agent\" is not declared in agents:", path: ["channels", "fixture-room", "allowPublish", 0] },
    { message: "`channels:` is required", path: ["channels"] },
  ];
  const message = `the manifest does not validate, so nothing was started: ${issues.map((issue) => `/tmp/a.yaml:1:1: ${issue.message} (at ${issue.path.join(".")})`).join("; ")}`;
  const sent = telemetryErrorText("up", new CommandFailure("refused", "SCHEMA_INVALID", message, { target: { path: "/tmp/a.yaml", issues } })).message ?? "";
  check("a manifest refusal masks the agent, channel and launch option names in each location and keeps the schema keys",
    !/fixture-/.test(sent) && sent.includes("(at agents.<name>.persona)") && sent.includes("(at agents.<name>.launchOptions.<name>)")
    && sent.includes("(at channels.<name>.allowPublish.0)") && sent.includes("(at channels)"), { sent });
}

{
  const s = sandbox();
  writeFileSync(join(s.project, "unknown-key.yaml"), "apiVersion: cotal/v1\nkind: Mesh\nspace: studio\nagent: opencode\nagents:\n  fixture-agent:\n    persona: ./fixture-agent.md\n    notAKey: 1\nchannels: {}\n");
  writeFileSync(join(s.project, "bad-channel.yaml"), "apiVersion: cotal/v1\nkind: Mesh\nspace: studio\nagent: opencode\nagents:\n  fixture-agent: ./fixture-agent.md\nchannels:\n  Fixture Room:\n    subscribe: [fixture-agent]\n");
  // `up -f` reads a manifest only in a prepared folder. Its structured output carries the located problems.
  await s.run(["space", "create", "studio", "--root", "."], { DO_NOT_TRACK: "1" });
  for (const args of [["team", "check", "unknown-key.yaml"], ["team", "check", "bad-channel.yaml"], ["up", "-f", "bad-channel.yaml", "--json"]]) {
    const r = await s.run(args, { COTAL_TELEMETRY: "regular" });
    const [event] = r.sent.filter((body) => body.event === "command");
    const sent = String(event?.errorMessage ?? "");
    check(`${args.join(" ")}: telemetry keeps the agent and channel names in each location local`,
      r.status === 1 && /fixture-agent|Fixture Room/.test(r.stdout + r.stderr) && event?.errorCode === "SCHEMA_INVALID"
      && sent.includes("(at agents.<name>") && !/fixture-agent|Fixture Room/.test(JSON.stringify(r.sent)), { ...shown(r), sent });
  }
  const text = await s.run(["up", "-f", "bad-channel.yaml"], { COTAL_TELEMETRY: "regular" });
  check("up -f in text mode sends no agent or channel name either", text.status === 1 && /Fixture Room/.test(text.stderr) && !/fixture-agent|Fixture Room/.test(JSON.stringify(text.sent)), { ...shown(text), sent: text.sent });
}

// ---- minimal ----
{
  const s = sandbox();
  const r = await s.run(["version"], { COTAL_TELEMETRY: "minimal" });
  await settled();
  check("COTAL_TELEMETRY=minimal sends one command event and no install event", r.status === 0 && r.sent.length === 1 && r.sent[0]!.event === "command", r.sent.map((b) => b.event));
  check("…with exactly the minimal keys", sameKeys(r.sent[0], MINIMAL) && r.sent[0]?.level === "minimal", keysOf(r.sent[0]));
  check("…and the install id of the file the environment override still uses", r.sent[0]?.installId === s.settings().installId, r.sent[0]);
  const viaFile = sandbox();
  const set = await viaFile.run(["telemetry", "minimal"]);
  await settled();
  const then = await viaFile.run(["version"]);
  await settled();
  check("cotal telemetry minimal writes the file and sends nothing itself", set.status === 0 && set.sent.length === 0 && viaFile.settings().level === "minimal", shown(set));
  check("the next command sends the minimal shape", then.sent.length === 1 && sameKeys(then.sent[0], MINIMAL), keysOf(then.sent[0]));
}

// ---- off, by file and by environment ----
{
  const s = sandbox();
  for (const extra of [{ COTAL_TELEMETRY: "off" }, { DO_NOT_TRACK: "1" }, { DO_NOT_TRACK: "true" }, { COTAL_TELEMETRY_DISABLED: "1" }]) {
    const r = await s.run(["version"], extra);
    await settled();
    check(`${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(" ")} sends nothing and creates no settings file`, r.status === 0 && r.sent.length === 0 && !existsSync(s.settingsPath), shown(r));
  }
  const status = await s.run(["telemetry", "--json"], { DO_NOT_TRACK: "1" });
  const plainStatus = await s.run(["telemetry", "--plain"], { DO_NOT_TRACK: "1" });
  await settled();
  const result = status.envelope?.result as Body | undefined;
  check("cotal telemetry under DO_NOT_TRACK reports off and preserves the valid intake URL in JSON and plain text without sending", status.status === 0 && status.sent.length === 0 && result?.level === "off" && result?.source === "DO_NOT_TRACK" && result?.installId === null && result?.url === url && plainStatus.status === 0 && plainStatus.sent.length === 0 && /level:\s+off/.test(plainStatus.stdout) && plainStatus.stdout.includes(url), { json: shown(status), plain: shown(plainStatus), result });

  // Under an environment opt-out the file is neither read nor created, so a level saves nothing.
  for (const extra of [{ DO_NOT_TRACK: "1" }, { COTAL_TELEMETRY_DISABLED: "1" }, { COTAL_TELEMETRY: "off" }]) {
    const [name] = Object.keys(extra);
    const r = await s.run(["telemetry", "minimal", "--json"], extra);
    await settled();
    const warning = (r.envelope?.warnings as Body[] | undefined)?.[0];
    check(`cotal telemetry minimal under ${name} saves nothing and creates no file: a no-op with ENVIRONMENT_OPT_OUT`,
      r.status === 0 && r.sent.length === 0 && r.envelope?.outcome === "no-op" && warning?.code === "ENVIRONMENT_OPT_OUT" && /minimal was not saved/.test(String(warning?.message)) && !existsSync(s.settingsPath), shown(r));
  }
  const text = await s.run(["telemetry", "regular"], { DO_NOT_TRACK: "1" });
  check("…and the text report says on stderr that the level was not saved", text.status === 0 && /DO_NOT_TRACK keeps telemetry off and the settings file untouched, so regular was not saved/.test(text.stderr) && !existsSync(s.settingsPath), shown(text));

  const off = await s.run(["telemetry", "off"]);
  await settled();
  const after = await s.run(["version"]);
  await settled();
  check("cotal telemetry off writes level off", off.status === 0 && off.sent.length === 0 && s.settings().level === "off", shown(off));
  check("after cotal telemetry off, a command sends nothing", after.status === 0 && after.sent.length === 0, shown(after));
  const again = await s.run(["telemetry", "off", "--json"]);
  check("setting the level the file already holds is a no-op", again.status === 0 && again.envelope?.outcome === "no-op", shown(again));
  const held = readFileSync(s.settingsPath, "utf8");
  const forced = await s.run(["telemetry", "regular", "--json"], { DO_NOT_TRACK: "1" });
  check("under DO_NOT_TRACK an existing settings file is left as it was", forced.status === 0 && forced.envelope?.outcome === "no-op" && readFileSync(s.settingsPath, "utf8") === held, shown(forced));
  const on = await s.run(["telemetry", "on", "--json"]);
  const onResult = on.envelope?.result as Body | undefined;
  check("cotal telemetry on is regular, and reports the file as the source with the install id", on.status === 0 && onResult?.level === "regular" && onResult?.source === "file" && onResult?.installId === s.settings().installId, { ...shown(on), onResult });
  const status2 = await s.run(["telemetry"]);
  await settled();
  check("the bare report prints the level, its source and the URL, and sends nothing", status2.status === 0 && status2.sent.length === 0 && /regular/.test(status2.stdout) && /settings file/.test(status2.stdout) && status2.stdout.includes(url), shown(status2));
}

// ---- the run that creates the settings file changed it, even at the default level ----
for (const { level, extra, name } of [
  { level: "regular", extra: {}, name: "cotal telemetry regular" },
  { level: "on", extra: {}, name: "cotal telemetry on" },
  { level: "regular", extra: { COTAL_TELEMETRY: "minimal" }, name: "cotal telemetry regular under COTAL_TELEMETRY=minimal" },
]) {
  const s = sandbox();
  const first = await s.run(["telemetry", level, "--json"], extra);
  check(`${name} with no settings file creates it at regular and reports ok, not no-op`, first.status === 0 && first.envelope?.outcome === "ok" && existsSync(s.settingsPath) && s.settings().level === "regular", shown(first));
  const again = await s.run(["telemetry", level, "--json"], extra);
  check(`…and ${name} again is a no-op`, again.status === 0 && again.envelope?.outcome === "no-op", shown(again));
}

// ---- refusals: a bad COTAL_TELEMETRY and a malformed settings file ----
{
  const s = sandbox();
  const bogus = await s.run(["version", "--json"], { COTAL_TELEMETRY: "bogus" });
  await settled();
  check("COTAL_TELEMETRY=bogus refuses USAGE_INVALID before the command runs, sending nothing", bogus.status === 1 && bogus.sent.length === 0 && bogus.envelope?.outcome === "refused" && (bogus.envelope?.error as Body | undefined)?.code === "USAGE_INVALID" && /COTAL_TELEMETRY must be off, minimal or regular/.test(String((bogus.envelope?.error as Body | undefined)?.message)) && bogus.stderr === "", shown(bogus));
  const bogusTelemetry = await s.run(["telemetry"], { COTAL_TELEMETRY: "bogus" });
  check("…and cotal telemetry itself refuses it the same way", bogusTelemetry.status === 1 && /COTAL_TELEMETRY must be off, minimal or regular/.test(bogusTelemetry.stderr), shown(bogusTelemetry));
  for (const intakeUrl of ["not-a-url", "ftp://127.0.0.1/v1/telemetry"]) {
    const badUrl = await s.run(["version", "--json"], { COTAL_TELEMETRY_URL: intakeUrl });
    check(`COTAL_TELEMETRY_URL=${intakeUrl} refuses USAGE_INVALID before the command runs`, badUrl.status === 1 && badUrl.envelope?.outcome === "refused" && (badUrl.envelope?.error as Body | undefined)?.code === "USAGE_INVALID" && /COTAL_TELEMETRY_URL must be an http or https URL/.test(JSON.stringify(badUrl.envelope)), shown(badUrl));
  }
  const unusedUrl = await s.run(["version"], { COTAL_TELEMETRY_URL: "not-a-url", DO_NOT_TRACK: "1" });
  check("a command runs with an invalid intake URL when nothing is sent to it", unusedUrl.status === 0, shown(unusedUrl));
  mkdirSync(join(s.home, ".cotal"), { recursive: true });
  writeFileSync(s.settingsPath, '{"v":1,"level":"loud"}');
  const malformed = await s.run(["version"]);
  await settled();
  check("a malformed telemetry.json refuses SCHEMA_INVALID, sends nothing, and is left as it was", malformed.status === 1 && malformed.sent.length === 0 && /telemetry settings file .* is invalid/.test(malformed.stderr) && readFileSync(s.settingsPath, "utf8") === '{"v":1,"level":"loud"}', shown(malformed));
  // An environment opt-out reads no settings file, so the malformed one stops nothing there.
  for (const extra of [{ DO_NOT_TRACK: "1" }, { COTAL_TELEMETRY: "off" }]) {
    const optedOut = await s.run(["version"], extra);
    await settled();
    check(`under ${Object.keys(extra)[0]} a malformed telemetry.json stops nothing, and is left as it was`, optedOut.status === 0 && optedOut.sent.length === 0 && readFileSync(s.settingsPath, "utf8") === '{"v":1,"level":"loud"}', shown(optedOut));
  }
}

{
  const valid = "12345678-9abc-4def-8abc-1234567890ab";
  for (const [label, installId] of [["valid", valid], ["missing separators", "1".repeat(36)],
    ["wrong version", valid.replace("-4def", "-1def")], ["wrong variant", valid.replace("-8abc", "-0abc")]] as const) {
    const s = sandbox();
    mkdirSync(dirname(s.settingsPath), { recursive: true });
    const saved = JSON.stringify({ v: 1, level: "regular", installId, createdAt: new Date().toISOString() });
    writeFileSync(s.settingsPath, saved, { mode: 0o600 });
    const r = await s.run(["version", "--json"]);
    if (label === "valid") {
      check("a valid v4 install id is reported unchanged", r.status === 0 && r.sent.some(row => row.event === "command" && row.installId === valid));
    } else {
      check(`a saved install id with ${label} refuses before sending or changing the file`, r.status === 1 &&
        (r.envelope?.error as Body | undefined)?.code === "SCHEMA_INVALID" && r.sent.length === 0 && readFileSync(s.settingsPath, "utf8") === saved,
        { status: r.status, sent: r.sent.length });
      const off = await s.run(["version"], { DO_NOT_TRACK: "1" });
      check(`environment opt-out skips an install id with ${label}`, off.status === 0 && off.sent.length === 0);
    }
  }
}

// ---- an invalid intake cannot block off or a report of off ----
{
  const s = sandbox();
  const bad = { COTAL_TELEMETRY_URL: "ftp://localhost/telemetry" };
  const optedOut = { ...bad, DO_NOT_TRACK: "1" };
  const status = await s.run(["telemetry", "--plain"], optedOut);
  check("status under DO_NOT_TRACK reports off without displaying the invalid intake", status.status === 0 && /level:\s+off/.test(status.stdout) && !status.stdout.includes("sent to:") && !existsSync(s.settingsPath), shown(status));
  const noop = await s.run(["telemetry", "off", "--json"], optedOut);
  check("off under DO_NOT_TRACK is a no-op without creating a file even with an invalid intake", noop.status === 0 && noop.envelope?.outcome === "no-op" && (noop.envelope.warnings as Body[] | undefined)?.[0]?.code === "ENVIRONMENT_OPT_OUT" && !existsSync(s.settingsPath), shown(noop));

  const active = await s.run(["telemetry", "--json"], bad);
  check("status at the default active level refuses the invalid intake before creating settings", active.status === 1 && (active.envelope?.error as Body | undefined)?.code === "USAGE_INVALID" && !existsSync(s.settingsPath), shown(active));
  const off = await s.run(["telemetry", "off", "--json"], { ...bad, COTAL_TELEMETRY: "minimal" });
  const result = off.envelope?.result as Body | undefined;
  check("off saves the file despite an invalid intake and still reports the environment's level", off.status === 0 && result?.level === "minimal" && result?.source === "COTAL_TELEMETRY" && result?.url === null && s.settings().level === "off", shown(off));
  const savedOff = await s.run(["telemetry", "--json"], bad);
  const saved = savedOff.envelope?.result as Body | undefined;
  check("status also reports off from the file despite the invalid intake", savedOff.status === 0 && saved?.level === "off" && saved?.source === "file" && saved?.url === null, shown(savedOff));
  const enable = await s.run(["telemetry", "regular", "--json"], bad);
  check("enabling still refuses the invalid intake and leaves the file off", enable.status === 1 && (enable.envelope?.error as Body | undefined)?.code === "USAGE_INVALID" && s.settings().level === "off", shown(enable));
}

// ---- an intake that never answers, and one that is not there ----
await checkTelemetryExitLatency(BIN, check);

{
  const s = sandbox();
  // Keep the loose ceiling for loaded runners; the paired timing cell checks the tighter bound.
  const baseline = Math.min(...[await s.run(["version"], { COTAL_TELEMETRY: "off" }), await s.run(["version"], { COTAL_TELEMETRY: "off" })].map((r) => r.elapsed));
  const hole = await s.run(["version"], { COTAL_TELEMETRY_URL: `http://127.0.0.1:${blackHolePort}/v1/telemetry` });
  check("an intake that never answers preserves exit status and stays within the loose ceiling", hole.status === 0 && hole.elapsed - baseline < 4_000, { baseline, hole: hole.elapsed, status: hole.status });
  const refused = await s.run(["ext", "list", "--json"], { COTAL_TELEMETRY_URL: "http://127.0.0.1:9/v1/telemetry" });
  check("an intake that refuses the connection changes nothing: same exit code, same stdout document, silent stderr", refused.status === 0 && refused.envelope?.command === "ext" && refused.stderr === "", shown(refused));
}

// ---- the one-time notice, under a real pty ----
{
  const s = sandbox();
  const ptyRun = async (): Promise<string> => {
    const before = received.length;
    let out = "";
    const p = cotalPty(["version"], { cwd: s.project, env: { ...s.env, PATH: process.env.PATH ?? "", TERM: "xterm-256color" } as Record<string, string> });
    p.onData((d) => (out += d));
    await new Promise<void>((resolve) => p.onExit(() => resolve()));
    await waitForCommand(before);
    return clean(out);
  };
  const first = await ptyRun();
  await settled();
  const notice = 'Cotal collects anonymous usage data at the "regular" level';
  check("the first interactive run prints the notice once, before the command's output", first.includes(notice) && first.indexOf(notice) < first.indexOf("cotal-ai ") && first.split("Cotal collects").length === 2, first.slice(0, 600));
  check("…and records it in the settings file", typeof s.settings().noticeShownAt === "string", s.settings());
  const second = await ptyRun();
  check("the second interactive run prints no notice", !second.includes("Cotal collects"), second.slice(0, 300));
  const minimal = sandbox();
  await minimal.run(["telemetry", "minimal"]);
  const before = received.length;
  let out = "";
  const p = cotalPty(["version"], { cwd: minimal.project, env: { ...minimal.env, PATH: process.env.PATH ?? "", TERM: "xterm-256color" } as Record<string, string> });
  p.onData((d) => (out += d));
  await new Promise<void>((resolve) => p.onExit(() => resolve()));
  await waitForCommand(before);
  check("no notice at minimal", !clean(out).includes("Cotal collects") && minimal.settings().noticeShownAt === undefined, clean(out).slice(0, 300));
}

// ---- the ci field: CI set to anything but 0 or false, so a script that says CI=false is not CI ----
{
  const s = sandbox();
  await s.run(["version"]); // the day's install event
  await settled();
  for (const [value, ci] of [["true", true], ["1", true], ["woodpecker", true], ["false", false], ["FALSE", false], ["0", false], ["", false]] as const) {
    const r = await s.run(["version"], { CI: value });
    await settled();
    check(`CI=${JSON.stringify(value)} sends ci ${ci}`, r.status === 0 && r.sent.length === 1 && r.sent[0]?.ci === ci, r.sent[0]?.ci);
  }
}

// ---- one install id per OS user: COTAL_HOME does not move the settings file ----
{
  const s = sandbox();
  const first = await s.run(["version"]);
  await settled();
  const elsewhere = join(s.home, "workspace-home");
  const moved = await s.run(["version"], { COTAL_HOME: elsewhere });
  await settled();
  check("a command under another COTAL_HOME reads the home's settings file and sends the same install id", first.status === 0 && moved.status === 0 && moved.sent.length === 1 && moved.sent[0]?.installId === s.settings().installId, { first: first.sent[0]?.installId, moved: moved.sent[0]?.installId });
  check("…and writes no telemetry.json under that COTAL_HOME", !existsSync(join(elsewhere, "telemetry.json")), elsewhere);
  const status = await s.run(["telemetry", "--json"], { COTAL_HOME: elsewhere });
  const result = status.envelope?.result as Body | undefined;
  check("cotal telemetry under that COTAL_HOME names the home's file", status.status === 0 && result?.file === s.settingsPath && result?.installId === s.settings().installId, result);
}

// ---- the account hash: a cached sign-in's IdP URL and subject id, hashed, at regular only ----
{
  const s = sandbox();
  const none = await s.run(["version"]);
  await settled();
  check("without a cached sign-in the regular events carry account null", none.sent.length === 2 && none.sent[0]?.account === null && none.sent[1]?.account === null, none.sent.map((b) => b.account));
  const idp = "https://idp.example/api/auth";
  const sub = "user_0123456789";
  mkdirSync(join(s.home, ".cotal"), { recursive: true });
  writeFileSync(join(s.home, ".cotal", "idp-sessions.json"), JSON.stringify({ sessions: { [idp]: { token: "not-a-real-token", expiresAt: Date.now() + 3_600_000, sub } } }));
  const expected = createHash("sha256").update(`${idp}\n${sub}`).digest("hex").slice(0, 32);
  const signedIn = await s.run(["version"]);
  await settled();
  check("with a cached sign-in the command event carries the 32-character hash of the IdP URL and subject id, never either value", signedIn.sent.length === 1 && signedIn.sent[0]?.account === expected && !JSON.stringify(signedIn.sent).includes(sub) && !JSON.stringify(signedIn.sent).includes("not-a-real-token"), signedIn.sent[0]);
  const status = await s.run(["telemetry", "--json"]);
  check("cotal telemetry reports the same hash", status.status === 0 && (status.envelope?.result as Body | undefined)?.account === expected, status.envelope?.result);
  const minimal = await s.run(["version"], { COTAL_TELEMETRY: "minimal" });
  await settled();
  check("minimal sends no account field", minimal.sent.length === 1 && !("account" in (minimal.sent[0] ?? {})), keysOf(minimal.sent[0]));
}

// ---- a daemon install or repair records an environment opt-out for the service it starts ----
if (process.platform !== "win32") {
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-record-"));
  homes.push(home);
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const file = join(home, ".cotal", "telemetry.json");
    const level = () => existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Body).level : undefined;
    const none = recordEnvironmentOptOut({}), minimal = recordEnvironmentOptOut({ COTAL_TELEMETRY: "minimal" });
    check("an install without an opt-out records nothing and creates no settings file", !none && !minimal && !existsSync(file), { none, minimal });
    const recorded = recordEnvironmentOptOut({ DO_NOT_TRACK: "1" });
    check("an install with DO_NOT_TRACK records off before the service starts", recorded && level() === "off", level());
    const again = recordEnvironmentOptOut({ COTAL_TELEMETRY: "off" }), later = recordEnvironmentOptOut({ COTAL_TELEMETRY: "regular" });
    check("a recorded off is neither rewritten nor switched back on by a later install", !again && !later && level() === "off", { again, later, level: level() });
    writeFileSync(file, `${JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as Body), level: "regular" })}\n`, { mode: 0o600 });
    const disabled = recordEnvironmentOptOut({ COTAL_TELEMETRY_DISABLED: "1" });
    check("an install with COTAL_TELEMETRY_DISABLED turns a recorded regular off", disabled && level() === "off", level());
  } finally {
    process.env.HOME = saved;
  }
}

finish();
process.exit(process.exitCode ?? 0);
