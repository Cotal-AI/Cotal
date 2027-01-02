/**
 * The manager service preset with a roster, and in the foreground. The first cells need no broker:
 * the adapter declaration, the roster path protection, the native child's launch argv and its
 * one-time roster parse, and the private `.cotal` a launch makes in a registered root that has none,
 * which a refused launch does not make and a link standing there does not lose. On Linux the live
 * cell then saves the preset over a broker-only open stack,
 * runs `service start --foreground`, waits for the roster boot, sends SIGINT to the CLI alone and
 * requires exit 130 with the native stop recorded on the instance. A foreground manager whose
 * process group gets SIGTERM, and one whose native child crashes, must leave a record the next start
 * relaunches, and the CLI must not tell the person to kill a process that already exited. A
 * foreground CLI killed after its manager confirmed the stop leaves a record that `manager start`,
 * `manager stop` and `service remove` each settle from that receipt, and refuse while the manager
 * it names still runs. A stop no receipt settles is refused until `--abandon-stop` gives it up. A corrupt
 * seat-cap record then fails the native child at boot: the line it logs last names the record and
 * the one step that clears it, the background refusal quotes that line and its log holds it, and a foreground start
 * prints that line on stderr after its Mesh heading and lifetime notice and says its output went
 * there. On an 80-column pty that line wraps at 80 columns, each continuation under the text.
 *
 * A start with `--idle-exit` records it on the instance and never in the saved definition, and with
 * no agents the manager stops itself: status shows the stop and the next start, and the log says why.
 * A later start without the flag runs with none. The flag is refused off start and on another service.
 *
 * Bare `cotal down` on that legacy root then refuses while the saved service runs: its dry run lists
 * the running manager, warns with the refusal and changes nothing, `down --preserve-state` and bare
 * `down` refuse and name the running manager and its stop, and an unreadable service record refuses
 * with the manager and broker still running. After the named `service stop`, bare `down` skips the
 * stopped manager, stops the broker and keeps its definition.
 *
 * Every directory is a sandbox this suite removes; teardown stops the manager if it still runs, then
 * `cotal down` stops the stack it started.
 *
 * Run: pnpm smoke:manager-preset:live
 */
import { spawn as spawnProc, spawnSync, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SMOKE_BROKER_TOKEN, assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, openTelemetryIntake, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { clean, cotalPty } from "../../implementations/cli/smoke/_console-pty.js";

const WT = join(import.meta.dirname, "..", "..");
const TSX_LOADER = import.meta.resolve("tsx");
const BIN = join(WT, "bin", "cotal.ts");
const home = mkdtempSync(join(tmpdir(), "cotal-manager-preset-home-"));
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}manager-preset-root-`));
// Two roots a registration names before any command wrote there: one with no `.cotal`, and one
// whose `.cotal` is a link to the main root's.
const fresh = mkdtempSync(join(tmpdir(), "cotal-manager-preset-fresh-"));
const linkedRoot = mkdtempSync(join(tmpdir(), "cotal-manager-preset-linked-"));
const xdg = join(home, "xdg");
for (const dir of [join(root, ".cotal"), xdg]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const anchor = recordSmokeSandbox({ root, cotalHome: join(home, ".cotal"), xdgConfigHome: xdg });
process.env.COTAL_HOME = join(home, ".cotal");
process.env.XDG_CONFIG_HOME = xdg;
const { isReachable, parseCommandArgs, registry } = await import("@cotal-ai/core");
type Command = import("@cotal-ai/core").Command;
type LocalProcess = import("@cotal-ai/workspace").LocalProcess;
const { assertRecordIdentity, canonicalLocalProcessPath, findMesh, identityRecord, isCommandFailure, MANAGER_PIDFILE, MANAGER_SHUTDOWN_INTENT, MAX_IDLE_EXIT_SECONDS, publishServiceIdleExit, readServiceIdleExit, readServiceStopReceipts, readServiceStopRequest, recordMesh, removeMesh, serviceStopRequestPath, spaceKey, stopReservationPath, validateServiceAdapterPaths } = await import("@cotal-ai/workspace");
const { managerServiceChild } = await import("../../implementations/manager/src/service-child.js");
const { serviceInstanceStore, serviceInstances } = await import("../../implementations/cli/src/lib/service-instances.js");
const { serviceDefinitionStore } = await import("../../implementations/cli/src/lib/service-definitions.js");
const { planBareDownServices } = await import("../../implementations/cli/src/commands/down-services.js");
await import("@cotal-ai/manager");

const { check, finish } = createSuite();
const skip = (what: string, why: string) => console.log(`  - SKIP ${what}: ${why}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const describe = (error: unknown) => isCommandFailure(error) ? `${error.code}: ${error.message}` : `thrown: ${String(error)}`;
/** The refusal a call throws, as `CODE: message`, or undefined when it returns. */
const refusal = (fn: () => unknown): string | undefined => {
  try { fn(); return undefined; }
  catch (error) { return describe(error); }
};
/** The refusal an async call rejects with, or undefined when it resolves. */
const rejection = async (fn: () => unknown): Promise<string | undefined> => {
  try { await fn(); return undefined; }
  catch (error) { return describe(error); }
};

const rosters = join(root, "rosters");
mkdirSync(rosters, { mode: 0o700 });
// One entry whose connector is not installed: its boot fails by name, which proves the manager read it.
const roster = join(rosters, "roster.yaml");
writeFileSync(roster, "agents:\n  - { name: ghost, agent: nosuchconnector }\n");
chmodSync(roster, 0o644);
const misspelt = join(rosters, "misspelt.yaml");
writeFileSync(misspelt, "agents:\n  - { name: ghost, agent: claude, share_tools: [] }\n");
chmodSync(misspelt, 0o644);
const loose = join(rosters, "loose.yaml");
writeFileSync(loose, "agents: []\n");
chmodSync(loose, 0o666);
const link = join(rosters, "link.yaml");
symlinkSync("roster.yaml", link);

// ---- The adapter declares the roster path and the foreground mode ------------------------------
const adapter = registry.all<LocalProcess>("local-process").find((row) => row.name === "manager-service");
const declaration = adapter?.service;
const properties = (declaration?.optionsSchema as { properties?: Record<string, { type?: string }> } | undefined)?.properties ?? {};
check("the manager adapter declares the foreground mode", declaration?.capabilities.foreground === true, declaration?.capabilities);
check("the manager adapter declares roster as a protected file option", declaration?.paths?.roster === "file" && properties.roster?.type === "string", declaration?.paths);

if (process.platform !== "linux" || !adapter || !declaration) skip("the roster path, launch and child cells", "the native manager child is Linux-only");
else {
  check("a protected absolute roster file is accepted", refusal(() => validateServiceAdapterPaths(declaration, { root, roster })) === undefined);
  const relative = refusal(() => validateServiceAdapterPaths(declaration, { root, roster: "roster.yaml" }));
  check("a relative roster path is refused", relative?.includes("absolute") === true, relative);
  const writable = refusal(() => validateServiceAdapterPaths(declaration, { root, roster: loose }));
  check("a roster others can write is refused", writable?.startsWith("PERMISSION_DENIED") === true, writable);
  const linked = refusal(() => validateServiceAdapterPaths(declaration, { root, roster: link }));
  check("a symlinked roster is refused without link paths in the diagnostic message", linked?.startsWith("PERMISSION_DENIED") === true && linked.includes("crosses a symlink") && !linked.includes(link) && !linked.includes("roster.yaml"), linked);
  const missing = refusal(() => validateServiceAdapterPaths(declaration, { root, roster: join(rosters, "missing.yaml") }));
  check("a missing roster is refused", missing?.startsWith("DEPENDENCY_UNAVAILABLE") === true, missing);

  // A registered offline space for the launch and child cells; it is forgotten before the live cell.
  const OFFLINE = "managerpresetoffline";
  const offlineServer = `nats://127.0.0.1:${await freePort()}`;
  recordMesh({ space: OFFLINE, server: offlineServer, root, mode: "open", ts: new Date().toISOString() });
  const stateDirectory = join(root, "state");
  mkdirSync(stateDirectory, { mode: 0o700 });
  const context = {
    space: OFFLINE, definition: "mgr", definitionRevision: "1", instanceId: randomUUID(), launchRequestId: randomUUID(), stateDirectory,
    cliInvocation: [process.execPath, BIN], options: { root, runtime: "pty", roster },
  };
  const built = await Promise.resolve().then(() => adapter.buildServiceLaunch!(context)).then((plan) => plan.args, describe);
  const args = typeof built === "string" ? [] : built;
  const at = args.indexOf("--roster");
  check("the launch passes the roster to the native child", args.includes("__service-manager") && at > 0 && args[at + 1] === roster, built);
  const resumed = await rejection(() => adapter.buildServiceLaunch!({ ...context, attempt: { kind: "maintenance-resume", attemptId: "resume1" } }));
  check("a resumed launch takes no roster", resumed?.includes("boots no roster") === true, resumed);
  // The definition that `cotal team boot` saves keeps the team's launch, and an update starts that Manager through an attempt.
  const launch = join(root, "launch.json");
  writeFileSync(launch, JSON.stringify({ apiVersion: "cotal-launch/v1", space: OFFLINE, runId: "a1b2c3d4e5f60718", agents: [] }), { mode: 0o600 });
  const team = { ...context, options: { root, runtime: "pty", launch, "launch-sha256": createHash("sha256").update(readFileSync(launch)).digest("hex") } };
  const planned = (at: Parameters<NonNullable<typeof adapter.buildServiceLaunch>>[0]) => Promise.resolve().then(() => adapter.buildServiceLaunch!(at)).then((plan) => plan.args, describe);
  const booted = await planned(team);
  check("control: a start passes the saved team launch to the native child", typeof booted !== "string" && booted[booted.indexOf("--launch") + 1] === launch, booted);
  const moved = await planned({ ...team, attempt: { kind: "maintenance-resume", attemptId: "resume1" } });
  check("a resumed start of the same definition passes the attempt and no team launch",
    typeof moved !== "string" && moved[moved.indexOf("--resume-attempt") + 1] === "resume1" && !moved.includes("--launch") && !moved.includes("--launch-sha256"), moved);
  const idleBuilt = await Promise.resolve().then(() => adapter.buildServiceLaunch!({ ...context, managerIdleExit: 600 })).then((plan) => plan.args, describe);
  const idleArgs = typeof idleBuilt === "string" ? [] : idleBuilt;
  check("a start with --idle-exit passes it to the native child, and one without passes none", idleArgs[idleArgs.indexOf("--idle-exit") + 1] === "600" && !args.includes("--idle-exit"), idleBuilt);

  const child = registry.resolve<Command>("command", "__service-manager");
  const childArgs = (extra: string[]) => parseCommandArgs(child, [
    "--root", root, "--space", OFFLINE, "--server", offlineServer, "--runtime", "pty",
    "--service-instance", randomUUID(), "--launch-request", randomUUID(), "--state-directory", stateDirectory, ...extra,
  ]);
  const parsed = (() => { try { return managerServiceChild(childArgs(["--roster", roster])).roster ?? []; } catch (error) { return describe(error); } })();
  check("the native child parses the roster once at validation",
    typeof parsed !== "string" && JSON.stringify(parsed.map((entry) => [entry.name, entry.agent])) === JSON.stringify([["ghost", "nosuchconnector"]]), parsed);
  const idleChild = (() => { try { return managerServiceChild(childArgs(["--idle-exit", "600"])).idleExitSeconds; } catch (error) { return describe(error); } })();
  check("the native child reads its idle exit in seconds", idleChild === 600, idleChild);
  const badIdle = ["0", "1.5", "-1", String(MAX_IDLE_EXIT_SECONDS + 1)].map((value) => refusal(() => managerServiceChild(childArgs(["--idle-exit", value]))));
  check("the native child refuses an idle exit that is not a whole number of seconds in range", badIdle.every((r) => r?.startsWith("USAGE_INVALID") === true), badIdle);
  const receipt = { space: OFFLINE, instanceId: context.instanceId, launchRequestId: context.launchRequestId, stateDirectory };
  const self = identityRecord(process.pid) as { pid: number; token: string };
  publishServiceIdleExit(receipt, 600);
  check("an idle-exit receipt reads back for its own launch and process", readServiceIdleExit(receipt, self)?.idleSeconds === 600);
  check("  and is refused for another process, never read as this one's", refusal(() => readServiceIdleExit(receipt, { pid: self.pid, token: "0" }))?.startsWith("SCHEMA_INVALID") === true);
  check("  and a launch that left none reads as none", readServiceIdleExit({ ...receipt, launchRequestId: randomUUID() }, self) === undefined);
  const invalid = refusal(() => managerServiceChild(childArgs(["--roster", misspelt])));
  check("a roster with an unknown key is refused by name", invalid?.startsWith("SCHEMA_INVALID") === true && invalid.includes("share_tools is not a roster key"), invalid);
  const relativeChild = refusal(() => managerServiceChild(childArgs(["--roster", "roster.yaml"])));
  check("the native child refuses a relative roster", relativeChild?.startsWith("USAGE_INVALID") === true, relativeChild);
  const resumedChild = refusal(() => managerServiceChild(childArgs(["--roster", roster, "--resume-attempt", "resume1"])));
  check("the native child refuses a roster on a resumed launch", resumedChild?.startsWith("USAGE_INVALID") === true && resumedChild.includes("boots no roster"), resumedChild);
  removeMesh(OFFLINE);

  // A root that only `space add --root` registered has no `.cotal`. The launch makes it, private,
  // only after its refusals, and never replaces a link that stands there.
  const FRESH = "managerpresetfresh", LINKED = "managerpresetlinked";
  recordMesh({ space: FRESH, server: offlineServer, root: fresh, mode: "open", ts: new Date().toISOString() });
  recordMesh({ space: LINKED, server: offlineServer, root: linkedRoot, mode: "open", ts: new Date().toISOString() });
  const freshContext = { ...context, space: FRESH, instanceId: randomUUID(), launchRequestId: randomUUID(), options: { root: fresh, runtime: "pty" } };
  const refusedFresh = await rejection(() => adapter.buildServiceLaunch!({ ...freshContext, options: { ...freshContext.options, roster }, attempt: { kind: "maintenance-resume", attemptId: "resume1" } }));
  check("a refused launch in a root with no .cotal makes none", refusedFresh?.includes("boots no roster") === true && !existsSync(join(fresh, ".cotal")), refusedFresh);
  const freshBuilt = await rejection(() => adapter.buildServiceLaunch!(freshContext));
  const made = lstatSync(join(fresh, ".cotal"), { throwIfNoEntry: false });
  check("a launch in a registered root with no .cotal makes it, a directory private to you", freshBuilt === undefined && made?.isDirectory() === true && (made.mode & 0o777) === 0o700, { freshBuilt, mode: made?.mode.toString(8) });
  const freshArgs = (space: string, at: string) => parseCommandArgs(child, [
    "--root", at, "--space", space, "--server", offlineServer, "--runtime", "pty",
    "--service-instance", randomUUID(), "--launch-request", randomUUID(), "--state-directory", stateDirectory,
  ]);
  const freshChild = refusal(() => managerServiceChild(freshArgs(FRESH, fresh)));
  check("  and the native child then accepts that root", freshChild === undefined, freshChild);
  symlinkSync(join(root, ".cotal"), join(linkedRoot, ".cotal"));
  await rejection(() => adapter.buildServiceLaunch!({ ...freshContext, space: LINKED, options: { root: linkedRoot, runtime: "pty" } }));
  const linkedChild = refusal(() => managerServiceChild(freshArgs(LINKED, linkedRoot)));
  check("a root whose .cotal is a link keeps it, and the native child refuses it as a link",
    lstatSync(join(linkedRoot, ".cotal")).isSymbolicLink() && linkedChild?.startsWith("PERMISSION_DENIED") === true && linkedChild.includes("is a symbolic link"), linkedChild);
  removeMesh(FRESH);
  removeMesh(LINKED);
}

// ---- A foreground manager with a roster stops on SIGINT through its native stop ----------------
const SPACE = "managerpreset";
const SERVER = `nats://127.0.0.1:${await freePort()}`;
const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_") || key === "INVOCATION_ID") delete env[key];
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" });
function cotal(args: string[], timeout = 120_000) {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(process.execPath, ["--import", TSX_LOADER, BIN, ...args], options);
}
const out = (r: ReturnType<typeof cotal>) => `${r.stdout ?? ""}${r.stderr ?? ""}`;

async function checkForegroundManagerSignal(space: string): Promise<void> {
  const { server: intake, url, received, waitForCommand } = await openTelemetryIntake();
  const child = spawnProc(process.execPath, ["--import", TSX_LOADER, BIN, "manager", "start", "--foreground", "--space", space], {
    cwd: root, env: { ...env, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: url, DO_NOT_TRACK: undefined, CI: undefined }, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const current = () => serviceInstances(space, "manager")[0]?.record.value;
  try {
    const ready = () => current()?.state === "running" && /Owned (?:service )?process running/.test(output);
    for (let i = 0; i < 300 && child.exitCode === null && child.signalCode === null && !ready(); i++) await sleep(200);
    check("the foreground Manager reports readiness before its CLI receives SIGTERM", ready() && child.exitCode === null);
    if (!ready() || !child.kill("SIGTERM")) return;
    const code = await Promise.race([closed, sleep(90_000).then(() => "timeout" as const)]);
    const row = current();
    check("SIGTERM keeps the foreground Manager exit 143 and native stop receipt",
      code === 143 && row?.state === "stopped" && row.nativeStop?.nativeStop === "returned",
      { exit: code, stopped: row?.state === "stopped", native: row?.nativeStop?.nativeStop === "returned" });
    await waitForCommand();
    const events = received.filter(event => event.event === "command" && event.command === "manager"), [event] = events;
    check("foreground Manager SIGTERM records a fixed signal diagnostic without service details",
      events.length === 1 && event?.subcommand === "start" && event.outcome === "error" && event.exitCode === 143 &&
      event.errorMessage === "foreground service received SIGTERM" && event.errorStack === null &&
      !JSON.stringify(events).includes(root) && !JSON.stringify(events).includes(space),
      { events: events.length, outcome: event?.outcome, exit: event?.exitCode, blank: event?.errorMessage === null });
  } finally {
    if (current()?.state === "running") cotal(["manager", "stop", "--space", space, "--yes"]);
    await killAndAwaitExit(child, "SIGTERM");
    intake.close();
  }
}

/** A foreground Manager that ends without its controller's stop: a SIGTERM sent to its whole process
 *  group, which the native child also receives and acts on, and a crash of the native child. Either
 *  way the next start relaunches it, as it does after a background Manager crashes. */
async function checkForegroundExitWithoutStop(space: string): Promise<void> {
  const current = () => serviceInstances(space, "manager")[0]?.record.value;
  for (const ending of ["group SIGTERM", "child crash"] as const) {
    const child = spawnProc(process.execPath, ["--import", TSX_LOADER, BIN, "manager", "start", "--foreground", "--space", space], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: ending === "group SIGTERM",
    });
    const closed = new Promise<number | null>(resolve => child.once("close", resolve));
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    try {
      const ready = () => current()?.state === "running" && /Owned (?:service )?process running/.test(output);
      for (let i = 0; i < 300 && child.exitCode === null && child.signalCode === null && !ready(); i++) await sleep(200);
      const pid = current()?.process?.pid;
      check(`the foreground Manager is ready before its ${ending}`, ready() && child.exitCode === null && pid !== undefined);
      if (!ready() || pid === undefined || child.pid === undefined) return;
      process.kill(ending === "group SIGTERM" ? -child.pid : pid, ending === "group SIGTERM" ? "SIGTERM" : "SIGKILL");
      const code = await Promise.race([closed, sleep(90_000).then(() => "timeout" as const)]);
      const row = current();
      const settled = row?.state === "failed" || row?.state === "stopped" && row.nativeStop?.nativeStop === "returned";
      check(`after a ${ending} the foreground CLI exits ${ending === "group SIGTERM" ? 143 : 5} and settles the instance as failed or natively stopped, without telling the person to kill an exited process`,
        code === (ending === "group SIGTERM" ? 143 : 5) && settled && !output.includes("did not answer its endpoint"),
        { code, state: row?.state, native: row?.nativeStop?.nativeStop ?? null, tail: output.slice(-1200) });
      const next = cotal(["manager", "start", "--space", space, "--json"]);
      check(`after a ${ending} the next manager start relaunches it`, next.status === 0 && current()?.state === "running", out(next));
    } finally {
      if (current()?.state === "running") cotal(["manager", "stop", "--space", space, "--yes"]);
      await killAndAwaitExit(child, "SIGTERM");
    }
  }
}

function launchPreview(space: string): void {
  for (const args of [["manager", "start", "--help"], ["help", "manager", "start"]]) {
    const help = cotal(args);
    check(`${args.join(" ")} lists the foreground and dry-run switches separately`, help.status === 0
      && /\[--foreground\]\s+\[--dry-run\]/.test(help.stdout), out(help));
  }
  const preview = ["manager", "start", "--space", space, "--dry-run", "--json"];
  const hostPreview = [...preview, "--console-port", "0"];
  const badHost = cotal([...hostPreview, "--console-host", "bad host"]);
  const hostError = JSON.parse(badHost.stdout).error;
  check("a fresh manager preview refuses an invalid --console-host and gives a replacement",
    badHost.status === 1 && hostError?.code === "USAGE_INVALID" && hostError.message.includes("--console-host")
      && hostError.remedy?.includes("`--console-host 127.0.0.1`")
      && !serviceDefinitionStore(space).read("manager") && !serviceInstances(space, "manager").length, out(badHost));
  const hostRetry = cotal([...hostPreview, "--console-host", "127.0.0.1"]);
  const hostResult = JSON.parse(hostRetry.stdout).result;
  check("the replacement host previews the same start without saving or allocating",
    hostRetry.status === 0 && hostResult?.dryRun === true && hostResult.saved === false && hostResult.allocated === false
      && !serviceDefinitionStore(space).read("manager") && !serviceInstances(space, "manager").length, out(hostRetry));
  const args = [...preview, "--foreground"];
  const launch = join(root, "absent-launch.json");
  const spec = JSON.stringify({ apiVersion: "cotal-launch/v1", space, runId: "preview", agents: [] });
  const digest = createHash("sha256").update(spec).digest("hex");
  for (const [supplied, required] of [[["--launch", launch], "--launch-sha256"], [["--launch-sha256", digest], "--launch"]] as const) {
    const run = cotal([...args, ...supplied]);
    const { error } = JSON.parse(run.stdout);
    check(`manager preview with only ${supplied[0]} names ${required} before checking the file`,
      run.status === 1 && error?.code === "USAGE_INVALID" && error.message.startsWith(`${supplied[0]} requires ${required} `), out(run));
  }
  const retryArgs = [...args, "--launch", launch, "--launch-sha256", digest];
  const missing = cotal(retryArgs);
  const { error } = JSON.parse(missing.stdout);
  check("manager preview names the missing launch specification and how to correct both flags",
    missing.status === 2 && error?.code === "TARGET_NOT_FOUND" && error.message.includes(`the --launch specification ${launch} does not exist`)
      && error.remedy?.includes("absolute path") && error.remedy.includes("matching SHA-256 in `--launch-sha256`")
      && error.remedy.includes("keeping all other arguments and flags unchanged"), out(missing));
  check("refused previews neither save the manager nor allocate an instance", !serviceDefinitionStore(space).read("manager") && !serviceInstances(space, "manager").length);
  writeFileSync(launch, spec, { mode: 0o600 });
  const retry = cotal([...retryArgs, "--console-host", "127.0.0.1"]);
  const { result } = JSON.parse(retry.stdout);
  check("the corrected launch preview succeeds without saving or starting a manager",
    retry.status === 0 && result?.dryRun === true && result.saved === false && result.allocated === false
      && !serviceDefinitionStore(space).read("manager") && !serviceInstances(space, "manager").length, out(retry));
  const status = cotal(["manager", "status", "--space", space, "--json"]);
  const receipt = JSON.parse(status.stdout);
  check("launch previews leave no manager history in the broker-only space", status.status === 2
    && receipt.error?.code === "TARGET_NOT_FOUND" && receipt.error.message.includes("no manager has been started"), out(status));
}
const ptyEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
function malformedRosterStart(space: string): void {
  const start = ["manager", "start", "--foreground", "--space", space, "--runtime", "pty", "--roster", misspelt];
  const untouched = () => !serviceDefinitionStore(space).read("manager") && !serviceInstances(space, "manager").length;
  const preview = cotal([...start, "--dry-run", "--json"]);
  const { result, warnings } = JSON.parse(preview.stdout);
  check("a malformed roster preview reports the invalid key and no planned save, without writing or allocating",
    preview.status === 0 && result?.definitionWouldBeSaved === false && result.allocated === false
      && warnings?.some((warning: { code: string; message: string }) => warning.code === "SCHEMA_INVALID" && warning.message.includes("share_tools is not a roster key"))
      && untouched(), out(preview));
  const attempt = cotal(start);
  check("a malformed roster start fails before saving a definition or launching the native child",
    attempt.status === 5 && out(attempt).includes("share_tools is not a roster key")
      && !out(attempt).includes("Foreground service lifetime") && untouched(), out(attempt));
  const show = cotal(["service", "show", "manager", "--space", space, "--json"]);
  check("service show still finds no definition after the malformed start", show.status === 2 && JSON.parse(show.stdout).error?.code === "TARGET_NOT_FOUND", out(show));
}

const started: ChildProcess[] = [];
async function interruptedStopAfterReboot(space: string, cutBeforePublication = false): Promise<void> {
  const store = serviceInstanceStore(space), start = ["manager", "start", "--space", space, "--runtime", "pty"];
  const stop = ["manager", "stop", "--space", space, "--yes", "--with-agents", "--json"];
  const current = () => serviceInstances(space, "manager")[0];
  const ready = async (preload?: string) => {
    const child = spawnProc(process.execPath, [...(preload ? ["--require", preload] : []), "--import", TSX_LOADER, BIN, ...start, "--foreground"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    started.push(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output = (output + data).slice(-4000); });
    const done = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    for (let i = 0; i < 300 && child.exitCode === null && child.signalCode === null; i++) {
      if (current()?.record.value.state === "running") return { child, done };
      await sleep(100);
    }
    assert.fail(`foreground manager did not reach readiness: ${output}`);
  };
  const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
  const intent = canonicalLocalProcessPath(MANAGER_SHUTDOWN_INTENT, { root, space });
  const interrupt = join(root, "interrupt-stop.cjs");
  let original: import("@cotal-ai/workspace").ProcessIdentityRecord | undefined;
  try {
    // Freeze the foreground CLI after it creates the reservation, before it can publish the handoff.
    if (cutBeforePublication) writeFileSync(interrupt, `
      const fs = require("node:fs"), link = fs.linkSync;
      fs.linkSync = (from, to) => {
        link(from, to);
        if (to === ${JSON.stringify(marker)}) process.kill(process.pid, "SIGSTOP");
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const first = await ready(cutBeforePublication ? interrupt : undefined);
    const initial = current()!;
    original = initial.record.value.process!;
    assert.equal(assertRecordIdentity(original).kind, "match");
    let cut: ReturnType<typeof cotal> | undefined;
    if (cutBeforePublication) {
      assert.ok(first.child.kill("SIGTERM"));
      const frozen = () => existsSync(marker) && /^State:\s*T/m.test(readFileSync(`/proc/${first.child.pid}/status`, "utf8"));
      for (let i = 0; i < 200 && !frozen(); i++) await sleep(50);
      assert.ok(frozen(), "foreground CLI must pause at its stop reservation");
      assert.equal(readFileSync(marker, "utf8"), String(first.child.pid));
      process.kill(original.pid, "SIGKILL");
      assert.ok(first.child.kill("SIGKILL"));
    } else {
      // The handoff and intent are published before this signal to the native child.
      writeFileSync(interrupt, `const kill = process.kill.bind(process); process.kill = (pid, signal) => kill(pid, pid === ${original.pid} && signal === "SIGTERM" ? "SIGKILL" : signal);`);
      cut = spawnSync(process.execPath, ["--require", interrupt, "--import", TSX_LOADER, BIN, ...stop], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    }
    const retained = current()!;
    const context = { ...retained.record.value, stateDirectory: store.directory()! };
    const request = readServiceStopRequest(context);
    if (cutBeforePublication) {
      check("foreground SIGTERM interrupted before publication leaves a stopping record and only its reservation",
        retained.record.value.state === "stopping" && request === undefined && existsSync(marker) && !existsSync(intent), retained.record.value);
    } else {
      check("an interrupted native stop leaves its published request, reservation, and intent",
        cut?.status === 3 && JSON.parse(cut.stdout).error?.code === "OPERATION_UNKNOWN" && retained.record.value.state === "stopping"
        && request?.requestId === retained.record.value.requestId && existsSync(marker) && existsSync(intent), cut && out(cut));
    }
    assert.ok(first.child.exitCode !== null || await Promise.race([first.done.then(() => true), sleep(5000).then(() => false)]));
    const refused = cotal([...start, "--json"]);
    check(`the same boot refuses a replacement after an interrupted ${cutBeforePublication ? "unpublished" : "published"} stop`,
      refused.status === (cutBeforePublication ? 3 : 2) && JSON.parse(refused.stdout).error?.code === (cutBeforePublication ? "OPERATION_UNKNOWN" : "LIFECYCLE_BLOCKED")
      && current()?.hash === retained.hash, out(refused));
    const { error } = JSON.parse(refused.stdout);
    check("the replacement refusal describes only the stop evidence available", cutBeforePublication
      ? error.message.includes("terminal stop was not confirmed") && !error.message.includes("retained stop request") && error.remedy.includes(`inspect the original instance with \`cotal service status manager --instance ${initial.name} --space ${space}\``)
      : error.message.includes("native stop request is retained") && error.remedy.includes("inspect the original request"));
    // Model a reboot followed by a CLI upgrade in the private instance record.
    const { host, adapter } = retained.record.value;
    assert.ok(host.platform !== "win32");
    assert.ok(adapter?.name === "manager-service" && adapter.package === null && adapter.version !== "0.166.1");
    store.commit(retained.name, retained, { ...retained.record.value, host: { ...host, boot: randomUUID() }, adapter: { ...adapter, version: "0.166.1", declarationSha256: "0".repeat(64) } });
    const statusArgs = ["manager", "status", "--instance", initial.name, "--space", space, "--json"];
    const prior = cotal(statusArgs);
    const previous = JSON.parse(prior.stdout).result;
    check("status reads the earlier release's stopping Manager on a previous boot without a native stop receipt",
      prior.status === 0 && previous?.observedProcess === "previous-boot" && previous.recordedState === "stopping"
      && previous.adapter?.version === "0.166.1" && previous.nativeStop === null, out(prior));
    const restarted = await ready();
    const result = JSON.parse(cotal(statusArgs).stdout).result;
    check(`one foreground start replaces the previous-boot Manager after a ${cutBeforePublication ? "stop cut before publication" : "published stop"}`,
      result?.observedProcess === "running" && result.readinessObservation === "endpoint-serving" && result.launchRequestId !== initial.record.value.launchRequestId
      && result.adapter?.version === adapter.version && result.nativeStop === null && !readServiceStopRequest(context)
      && existsSync(marker) === cutBeforePublication && !existsSync(intent), result);
    const cleanStop = cotal(stop);
    check(cutBeforePublication ? "the replacement stops natively with the old unpublished reservation still present at submission" : "the replacement accepts a new native stop",
      cleanStop.status === 0 && current()?.record.value.nativeStop?.nativeStop === "returned" && !existsSync(marker), out(cleanStop));
    assert.ok(await Promise.race([restarted.done.then(() => true), sleep(5000).then(() => false)]));
  } finally {
    // This cell owns this preset instance. Do not leave it or its retained artifacts in the broker fixture.
    const final = current();
    const target = final?.record.value.process;
    for (const pin of [original, target]) if (pin && assertRecordIdentity(pin).kind === "match") process.kill(pin.pid, "SIGKILL");
    if (final) store.commit(final.name, final, undefined);
    rmSync(marker, { force: true });
    rmSync(intent, { force: true });
    cotal(["service", "remove", "manager", "--space", space, "--yes"]);
  }
}
/** Start a foreground Manager whose CLI runs `onStop` in place of the SIGTERM that hands a stop over. */
async function foregroundManager(space: string, onStop: string) {
  const preload = join(root, "stopper.cjs");
  writeFileSync(preload, `const kill = process.kill.bind(process); process.kill = (pid, signal) => { if (signal !== "SIGTERM") return kill(pid, signal); ${onStop} return true; };`);
  const child = spawnProc(process.execPath, ["--require", preload, "--import", TSX_LOADER, BIN, "manager", "start", "--foreground", "--space", space, "--runtime", "pty"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  started.push(child);
  const done = new Promise((resolve) => child.once("exit", resolve));
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  const current = () => serviceInstances(space, "manager")[0];
  // The CLI handles a signal only once it has printed its receipt.
  const ready = () => current()?.record.value.state === "running" && /Owned (?:service )?process running/.test(output);
  for (let i = 0; i < 600 && child.exitCode === null && !ready(); i++) await sleep(100);
  const row = current(), pin = row?.record.value.process;
  assert.ok(row && pin && ready(), `the foreground manager must be running before its CLI is stopped: ${output.slice(-1500)}`);
  const context = { ...row.record.value, stateDirectory: serviceInstanceStore(space).directory()! };
  const request = () => readServiceStopRequest(context);
  const completed = () => { const asked = request(); return asked !== undefined && readServiceStopReceipts(context, asked).some((entry) => entry.phase === "completed"); };
  return { child, done, row, pin, context, request, completed, current, alive: () => assertRecordIdentity(pin).kind === "match" };
}

/** A foreground CLI killed after its Manager confirmed the stop, and before the CLI recorded it, as a
 *  service manager that kills the whole job leaves it. The receipt is on disk, so the next start, stop
 *  or remove settles the record from it. */
async function stopperKilledAfterReceipt(space: string): Promise<void> {
  const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
  for (const verb of ["start", "stop", "remove"] as const) {
    // The CLI freezes itself as it hands the stop over, so it never reads the receipt.
    const { child, done, row, request, completed, current, alive } = await foregroundManager(space, `kill(pid, signal); kill(process.pid, "SIGSTOP");`);
    child.kill("SIGTERM");
    for (let i = 0; i < 300 && !(completed() && !alive()); i++) await sleep(100);
    child.kill("SIGKILL");
    await done;
    check(`a CLI killed before it recorded a confirmed stop leaves the record stopping beside its receipt (${verb})`,
      completed() && current()?.record.value.state === "stopping" && existsSync(marker), current()?.record.value);
    const run = cotal(verb === "remove" ? ["service", "remove", "manager", "--space", space, "--yes", "--json"] : ["manager", verb, "--space", space, ...(verb === "stop" ? ["--yes"] : []), "--json"]);
    const after = current()?.record.value;
    check(`${verb === "remove" ? "service remove" : `manager ${verb}`} then settles that stop from its receipt`, run.status === 0 && !existsSync(marker)
      && (verb === "start" ? after?.state === "running" && after.launchRequestId !== row.record.value.launchRequestId
        : verb === "stop" ? after?.state === "stopped" && after.nativeStop?.nativeStop === "returned" && after.nativeStop.requestId === request()?.requestId
        : after === undefined && serviceDefinitionStore(space).read("manager") === undefined), { out: out(run), after });
    if (verb === "start") cotal(["manager", "stop", "--space", space, "--yes"]);
  }
}

/** A `completed` receipt beside a Manager that still runs settles nothing: only the exact process's
 *  exit completes the stop, so no second Manager starts beside the first and its record stays. */
async function receiptBesideLiveManager(space: string): Promise<void> {
  // The CLI publishes the stop and freezes without signalling, so the Manager runs on.
  const { child, done, pin, context, request, completed, current, alive } = await foregroundManager(space, `kill(process.pid, "SIGSTOP");`);
  try {
    child.kill("SIGTERM");
    for (let i = 0; i < 300 && !request(); i++) await sleep(100);
    child.kill("SIGKILL");
    await done;
    const asked = request();
    assert.ok(asked, "the CLI must publish its stop request before it freezes");
    for (const phase of ["accepted", "completed"])
      writeFileSync(serviceStopRequestPath(context).replace(/stop\.json$/, `${spaceKey(asked.requestId)}.${phase}.json`), `${JSON.stringify({ ...asked, phase, observedAt: new Date().toISOString(), cleanup: "not-checked" })}\n`, { mode: 0o600 });
    const retained = current();
    check("a completed receipt can stand beside a Manager that still runs", completed() && alive() && retained?.record.value.state === "stopping", retained?.record.value);
    for (const args of [["manager", "start", "--space", space], ["manager", "stop", "--space", space, "--yes"], ["service", "remove", "manager", "--space", space, "--yes"]]) {
      const run = cotal([...args, "--json"]);
      check(`  ${args.slice(0, 2).join(" ")} refuses, and the Manager and its record are unchanged`,
        run.status === 2 && JSON.parse(run.stdout).error?.code === "LIFECYCLE_BLOCKED" && alive() && current()?.hash === retained?.hash && serviceInstances(space, "manager").length === 1, out(run));
    }
    process.kill(pin.pid, "SIGKILL");
    for (let i = 0; i < 100 && alive(); i++) await sleep(50);
    const settled = cotal(["manager", "stop", "--space", space, "--yes", "--json"]);
    check("  and once that exact process is gone, the same receipt settles the stop", settled.status === 0 && current()?.record.value.nativeStop?.requestId === asked.requestId, out(settled));
  } finally {
    if (alive()) process.kill(pin.pid, "SIGKILL");
    cotal(["service", "remove", "manager", "--space", space, "--yes"]);
  }
}
/** A stop its Manager never confirmed, because both it and the CLI that sent the stop were killed,
 *  stays refused until a person gives it up by its request ID. Only then does a start relaunch it. */
async function unconfirmedStopGivenUp(space: string): Promise<void> {
  const { child, done, row, request, current, alive } = await foregroundManager(space, `kill(pid, "SIGKILL"); kill(process.pid, "SIGKILL");`);
  child.kill("SIGTERM");
  await done;
  for (let i = 0; i < 100 && alive(); i++) await sleep(50);
  const asked = request();
  assert.ok(asked && !alive(), "the CLI must publish its stop request before both processes are killed");
  const marker = stopReservationPath(canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space }));
  const giveUp = `cotal service stop manager --instance ${row.name} --space ${space} --abandon-stop ${asked.requestId} --yes`;
  const start = ["manager", "start", "--space", space, "--json"], retained = current();
  const held = () => current()?.hash === retained?.hash && request()?.requestId === asked.requestId && existsSync(marker);
  const refused = cotal(start);
  check("a stop its Manager never confirmed is refused, and the refusal names the command that gives it up",
    refused.status === 2 && JSON.parse(refused.stdout).error?.remedy?.includes(`\`${giveUp}\``) && held(), out(refused));
  const abandon = (id: string, ...flags: string[]) => cotal(["manager", "stop", "--space", space, "--abandon-stop", id, "--json", ...flags]);
  const other = abandon(randomUUID(), "--yes");
  check("  another request ID is refused with the one it retains, and nothing changes",
    other.status === 2 && JSON.parse(other.stdout).error?.code === "TARGET_NOT_FOUND" && JSON.parse(other.stdout).error.remedy.includes(giveUp) && held(), out(other));
  const unconfirmed = abandon(asked.requestId);
  check("  it needs --yes, and nothing changes without it", unconfirmed.status === 1 && JSON.parse(unconfirmed.stdout).error?.code === "USAGE_INVALID" && held(), out(unconfirmed));
  const given = cotal(giveUp.split(" ").slice(1).concat("--json"));
  const receipt = given.status === 0 ? JSON.parse(given.stdout) : undefined;
  check("  that command gives the stop up, says what stays unconfirmed, and records the Manager failed",
    receipt?.result?.kind === "service-stop-abandoned" && receipt.warnings?.some((warning: { code: string }) => warning.code === "STOP_ABANDONED") && current()?.record.value.state === "failed" && request() === undefined && !existsSync(marker), out(given));
  const next = cotal(start);
  check("  and the next start relaunches it", next.status === 0 && current()?.record.value.state === "running", out(next));
  cotal(["manager", "stop", "--space", space, "--yes"]);
  cotal(["service", "remove", "manager", "--space", space, "--yes"]);
}

let stackUp = false;
/** An unreadable instance record a cell plants; teardown removes it so the final down can run. */
let planted: string | undefined;
/** The background manager instance; teardown stops it if it still runs, since bare down refuses then. */
let liveInstance: string | undefined;
try {
  if (process.platform !== "linux") skip("the foreground manager cell", "the native manager child is Linux-only");
  else {
    const up = cotal(["up", "--detach", "--open", "--no-manager", "--space", SPACE, "--server", SERVER]);
    stackUp = up.status === 0;
    check("a broker-only open stack starts", stackUp, out(up));
    launchPreview(SPACE);
    malformedRosterStart(SPACE);
    const manager = ["manager", "start", "--space", SPACE, "--json"];
    const stopManager = ["manager", "stop", "--space", SPACE, "--yes", "--with-agents"];
    const launch = join(root, "absent-launch.json");
    const digest = createHash("sha256").update(readFileSync(launch)).digest("hex");
    try {
      const initial = cotal([...manager, "--launch", launch, "--launch-sha256", digest]);
      check("a manager starts with the correct launch digest", initial.status === 0, out(initial));
      const stopped = cotal(stopManager);
      check("the manager stops before the override", stopped.status === 0, out(stopped));
      const definition = () => serviceDefinitionStore(SPACE).read("manager");
      const instances = () => serviceInstances(SPACE, "manager");
      const before = definition(), stoppedBefore = instances();
      const malformed = cotal([...manager, "--roster", misspelt]);
      check("a malformed roster override preserves the saved definition and stopped instance",
        malformed.status === 5 && JSON.parse(malformed.stdout).error?.message.includes("share_tools is not a roster key")
          && before !== undefined && stoppedBefore.length === 1
          && JSON.stringify(definition()?.record) === JSON.stringify(before.record)
          && JSON.stringify(instances().map((row) => row.record)) === JSON.stringify(stoppedBefore.map((row) => row.record)), out(malformed));
      const wrong = cotal([...manager, "--launch", launch, "--launch-sha256", "0".repeat(64)]);
      const { error } = JSON.parse(wrong.stdout);
      check("a mismatched digest refuses without replacing the definition or stopped instance",
        wrong.status === 2 && error?.code === "CONFLICT"
          && before !== undefined && stoppedBefore.length === 1 && stoppedBefore[0]?.record.value.state === "stopped"
          && JSON.stringify(definition()?.record) === JSON.stringify(before.record)
          && JSON.stringify(instances().map((row) => row.record)) === JSON.stringify(stoppedBefore.map((row) => row.record)), out(wrong));
      check("the digest refusal explains how to keep the saved launch or apply the override",
        error?.remedy?.includes("omit both `--launch` and `--launch-sha256`") === true
          && error.remedy.includes("matching SHA-256 in `--launch-sha256`"), out(wrong));
      const retry = cotal(manager);
      check("plain start still uses the saved launch digest and reaches readiness", retry.status === 0 && instances()[0]?.record.value.state === "running", out(retry));
    } finally {
      cotal(stopManager);
      cotal(["service", "remove", "manager", "--space", SPACE, "--yes"]);
    }
    await interruptedStopAfterReboot(SPACE);
    await interruptedStopAfterReboot(SPACE, true);
    await stopperKilledAfterReceipt(SPACE);
    await receiptBesideLiveManager(SPACE);
    await unconfirmedStopGivenUp(SPACE);
    await checkForegroundManagerSignal(SPACE);
    await checkForegroundExitWithoutStop(SPACE);
    const add =cotal(["service", "add", "mgr", "--preset", "manager", "--space", SPACE, "--root", root, "--runtime", "pty", "--roster", roster]);
    check("service add saves the manager preset with its roster", add.status === 0, out(add));
    const fg = spawnProc(process.execPath, ["--import", TSX_LOADER, BIN, "service", "start", "mgr", "--space", SPACE, "--foreground"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    started.push(fg);
    const exited = new Promise<number | null>((resolve) => fg.once("exit", (code) => resolve(code)));
    let text = "";
    fg.stdout.on("data", (chunk) => { text += chunk; });
    fg.stderr.on("data", (chunk) => { text += chunk; });
    const running = () => serviceInstances(SPACE, "mgr")[0]?.record.value.state === "running";
    for (let i = 0; i < 240 && fg.exitCode === null && !(running() && text.includes("✗ ghost: ")); i++) await sleep(500);
    check("the foreground manager reaches native readiness and stays in the foreground", running() && fg.exitCode === null, text.slice(-1500));
    check("the foreground manager boots the roster it was given", text.includes("✗ ghost: "), text.slice(-1500));
    fg.kill("SIGINT");
    const code = await Promise.race([exited, sleep(90_000).then(() => "timeout" as const)]);
    check("SIGINT to the CLI stops the foreground manager with exit 130", code === 130, { code, tail: text.slice(-1500) });
    const row = serviceInstances(SPACE, "mgr")[0]?.record.value;
    check("the instance records the native stop the manager returned", row?.state === "stopped" && row.nativeStop?.nativeStop === "returned", row);

    // ---- A manager that fails at boot names its cause ---------------------------------------------
    const capRecord = join(root, ".cotal", `manager.${spaceKey(SPACE)}.seat-cap.json`);
    writeFileSync(capRecord, JSON.stringify({ version: 1, seatCap: 0 }), { mode: 0o600 });
    const supervise = cotal(["supervise", "--space", SPACE, "--server", SERVER, "--runtime", "pty"]);
    check("supervise names the invalid saved seat cap and how to recover",
      supervise.status === 1 && supervise.stderr.includes(`✗ the manager seat-cap record ${capRecord} holds neither a positive integer nor "unlimited"\n  Next: remove or repair that record, then start the manager again`), out(supervise));

    // The controller does not read the recorded seat cap, so a corrupt record fails the native child
    // inside its own startup, with a classified failure that wraps the record's refusal.
    writeFileSync(capRecord, "not a record\n", { mode: 0o600 });
    // The line names the record and ends in the one step that clears it.
    const cause = `✗ the manager did not start: OPERATION_UNKNOWN: the native manager child did not confirm startup; cause: SCHEMA_INVALID: the manager seat-cap record ${capRecord} is not valid JSON; next: remove or repair that record, then start the manager again\n`;
    const failed = cotal(["service", "start", "mgr", "--space", SPACE]);
    check("a manager that fails at boot logs its cause and next step last, and the refusal quotes it",
      failed.status === 5 && out(failed).includes(`exited before readiness was established (exit code 3, signal none); the last line it logged is: ${cause}`), out(failed));
    const failedId = /cotal service logs mgr --instance (\S+) --space /.exec(out(failed))?.[1];
    const failedLog = cotal(["service", "logs", "mgr", "--instance", failedId ?? "none", "--space", SPACE]);
    check("  and the log the refusal names holds that line", failedLog.status === 0 && out(failedLog).includes(cause), out(failedLog));
    const fgFailed = cotal(["service", "start", "mgr", "--space", SPACE, "--foreground"]);
    check("a foreground manager that fails at boot prints its cause here, and the refusal says its output went here, not to its log",
      fgFailed.status === 5 && fgFailed.stderr.includes(cause)
        && out(fgFailed).includes("exited before readiness was established (exit code 3, signal none); its output went to this terminal and was not captured in its log")
        && !out(fgFailed).includes("its log records the cause") && !out(fgFailed).includes("cotal service logs"), out(fgFailed));
    // The parent's Mesh header and lifetime notice come before the child starts, on the stream its line and the refusal use.
    const order = [`Mesh: ${SPACE}\n`, "Foreground service lifetime", cause, `Mesh: ${SPACE}\n`, "exited before readiness was established"]
      .reduce<number[]>((at, text) => [...at, fgFailed.stderr.indexOf(text, (at.at(-1) ?? -1) + 1)], []);
    check("  and its stderr reads the Mesh header and lifetime notice, then the child's line, then the refusal",
      order.every((at) => at >= 0), fgFailed.stderr);
    // On a terminal the child wraps that line as the CLI wraps its own: at the terminal's width, each
    // continuation under the text, a word wider than the line kept whole.
    const tty = cotalPty(["service", "start", "mgr", "--space", SPACE, "--foreground"], { cwd: root, env: { ...ptyEnv, LC_ALL: "C.UTF-8" }, cols: 80, rows: 40 });
    let screen = "";
    tty.onData((data) => { screen += data; });
    const ttyCode = await Promise.race([new Promise<number>((resolve) => tty.onExit((e) => resolve(e.exitCode))), sleep(120_000).then(() => { tty.kill(); return "timeout" as const; })]);
    const shown = clean(screen).replace(/\r/g, "").split("\n");
    const first = shown.findIndex((line) => line.startsWith("✗ the manager did not start: "));
    const end = shown.findIndex((line, i) => i > first && !line.startsWith("  "));
    const wrapped = first < 0 ? [] : shown.slice(first, end < 0 ? undefined : end);
    check("on an 80-column terminal a foreground manager's line wraps at 80 columns, each continuation under the text",
      ttyCode === 5 && wrapped.length > 1 && wrapped.every((line) => line.length <= 80 || !line.trim().includes(" ")) && wrapped.slice(1).every((line) => /^ {2}\S/.test(line))
        && wrapped.map((line) => line.trim()).join(" ") === cause.trim(), { ttyCode, screen: clean(screen) });
    rmSync(capRecord);

    // ---- --idle-exit applies to one start: the manager stops itself once it holds no agents --------
    const misplaced = cotal(["service", "stop", "mgr", "--space", SPACE, "--idle-exit", "5", "--yes"]);
    check("--idle-exit on anything but start is a usage refusal", misplaced.status !== 0 && out(misplaced).includes("--idle-exit belongs to start"), out(misplaced));
    writeFileSync(join(root, "idleother.sh"), "#!/bin/sh\n: > idleother-started\n", { mode: 0o700 });
    const other = cotal(["service", "add", "idleother", "--exec", "./idleother.sh", "--space", SPACE]);
    assert.equal(other.status, 0, out(other));
    const otherStart = cotal(["service", "start", "idleother", "--space", SPACE, "--idle-exit", "5"]);
    check("--idle-exit on another service is refused before anything launches",
      otherStart.status === 1 && out(otherStart).includes("--idle-exit belongs to the manager") && serviceInstances(SPACE, "idleother").length === 0 && !existsSync(join(root, "idleother-started")), out(otherStart));
    cotal(["service", "remove", "idleother", "--space", SPACE, "--yes"]);
    const idle = cotal(["service", "start", "mgr", "--space", SPACE, "--idle-exit", "2"]);
    const idleRow = serviceInstances(SPACE, "mgr")[0]?.record.value;
    const saved = serviceDefinitionStore(SPACE).read("mgr")?.record.value.launch;
    check("a start with --idle-exit records it on the instance only, never in the saved definition",
      idle.status === 0 && idleRow?.managerIdleExit === 2 && saved?.type === "adapter" && !("idle-exit" in saved.options), { out: out(idle), saved });
    check("  and its status shows it", out(idle).includes("after 2 s with no agents"), out(idle));
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 60 && idleRow?.process && alive(idleRow.process.pid); i++) await sleep(500);
    const idleStatus = cotal(["service", "status", "mgr", "--space", SPACE]);
    check("a manager that holds no agents stops itself, and status says so and names the next start",
      idleStatus.status === 0 && /Stopped:\s+by itself at \S+, after 2 s with no agents/.test(out(idleStatus)) && out(idleStatus).includes(`cotal service start mgr --space ${SPACE}`) && !out(idleStatus).includes("no recorded stop"), out(idleStatus));
    const idleLog = cotal(["service", "logs", "mgr", "--space", SPACE]);
    check("  and its log says why", out(idleLog).includes("manager: no agents for 2 s; stopping"), out(idleLog));
    const stopping = cotal(["service", "start", "mgr", "--space", SPACE, "--idle-exit", "600"]);
    const stoppedEarly = cotal(["service", "stop", "mgr", "--space", SPACE, "--yes"]);
    const stoppedStatus = cotal(["service", "status", "mgr", "--space", SPACE]);
    check("a manager stopped before its idle exit shows no idle exit row once stopped",
      stopping.status === 0 && out(stopping).includes("after 600 s with no agents") && stoppedEarly.status === 0 && !out(stoppedStatus).includes("Idle exit") && !out(stoppedStatus).includes("by itself"), out(stoppedStatus));

    // ---- Bare down refuses while the space's service runs, and skips it once stopped -------------
    // This start's manager reads spawn.env: a name set where it starts reaches it, while an
    // Object.prototype member, which a seat never gets, does not.
    const spawnConfig = join(xdg, "cotal", "config.json");
    mkdirSync(dirname(spawnConfig), { recursive: true, mode: 0o700 });
    writeFileSync(spawnConfig, JSON.stringify({ spawn: { env: ["SMOKE_SPAWN_PROBE", "constructor", "toString"] } }), { mode: 0o600 });
    env.SMOKE_SPAWN_PROBE = "1";
    const start = cotal(["service", "start", "mgr", "--space", SPACE]);
    delete env.SMOKE_SPAWN_PROBE;
    rmSync(spawnConfig);
    const live = serviceInstances(SPACE, "mgr")[0];
    liveInstance = live?.name;
    const liveState = () => live ? serviceInstanceStore(SPACE).read(live.name)?.record.value.state : undefined;
    check("service start runs the saved manager in the background", start.status === 0 && liveState() === "running", out(start));
    check("  and a start without --idle-exit after an idle exit runs with none", live?.record.value.managerIdleExit === undefined && !out(start).includes("Idle exit"), out(start));
    // The controller starts the preset's native child under the daemon node flag: it is among the
    // node flags before the entry script, which is what the child's own process.execArgv holds.
    const childPid = live ? serviceInstanceStore(SPACE).read(live.name)?.record.value.process?.pid : undefined;
    const childArgv = childPid ? readFileSync(`/proc/${childPid}/cmdline`, "utf8").split("\0").filter(Boolean) : [];
    const childEntry = childArgv.indexOf(BIN);
    check("the controller runs the manager preset under node --max-semi-space-size=1", childEntry > 0 && childArgv.slice(1, childEntry).includes("--max-semi-space-size=1"), childArgv);
    const childNames = childPid ? readFileSync(`/proc/${childPid}/environ`, "utf8").split("\0").map((entry) => entry.slice(0, entry.indexOf("="))) : [];
    check("the started manager gets a spawn.env name set where it starts, and no Object.prototype member it lists",
      childNames.includes("SMOKE_SPAWN_PROBE") && !childNames.some((name) => ["constructor", "toString"].includes(name)), childNames);
    const stopCommand = `cotal service stop mgr --instance ${live?.name} --space ${SPACE} --yes`;
    const preview = cotal(["down", "--dry-run", "--json"]);
    let checks: { definition?: string; instanceId?: string; action?: string }[] = [], warnings: { code?: string; message?: string }[] = [];
    try {
      const doc = JSON.parse(preview.stdout) as { result?: { serviceChecks?: typeof checks }; warnings?: typeof warnings };
      checks = doc.result?.serviceChecks ?? []; warnings = doc.warnings ?? [];
    } catch { /* the cell reports the output */ }
    const stoppedManager = serviceInstances(SPACE, "manager").find(row => row.record.value.nativeStop?.nativeStop === "returned");
    check("bare down --dry-run distinguishes the stopped Manager and running service, warns that the real stop would refuse, and changes nothing",
      preview.status === 4 && checks.length === 2 && !!stoppedManager && checks.some(row => row.definition === "manager" && row.instanceId === stoppedManager.name && row.action === "already-stopped")
        && checks.some(row => row.definition === "mgr" && row.instanceId === live?.name && row.action === "stop-first")
        && warnings.some((w) => w.code === "LIFECYCLE_BLOCKED" && w.message?.startsWith("the real stop would refuse: ") && w.message.includes(stopCommand))
        && liveState() === "running" && await isReachable(SERVER), out(preview));
    const preserve = cotal(["down", "--preserve-state"]);
    check("down --preserve-state refuses while the service runs, names it and its stop, and stops nothing",
      preserve.status === 2 && out(preserve).includes("LIFECYCLE_BLOCKED") && out(preserve).includes(`mgr instance ${live?.name}: running`)
        && out(preserve).includes(stopCommand)
        && liveState() === "running" && await isReachable(SERVER), out(preserve));
    planted = join(serviceInstanceStore(SPACE).directory()!, `${spaceKey("planted")}.json`);
    writeFileSync(planted, "not a record\n", { mode: 0o600 });
    const blocked = cotal(["down"]);
    check("bare down refuses an unreadable service record with the service and the broker still running",
      blocked.status === 1 && out(blocked).includes("SCHEMA_INVALID") && out(blocked).includes(`cotal service list --space ${SPACE}`)
        && liveState() === "running" && await isReachable(SERVER), out(blocked));
    rmSync(planted);
    planted = undefined;
    const refused = cotal(["down"]);
    check("bare down refuses while the service runs, names its stop then down, and stops nothing",
      refused.status === 2 && out(refused).includes("LIFECYCLE_BLOCKED") && out(refused).includes(`mgr instance ${live?.name}: running`)
        && out(refused).includes(`\`${stopCommand}\`, then repeat your original shutdown command from this project folder with the same options`) && !out(refused).includes("Service stopped")
        && liveState() === "running" && await isReachable(SERVER) && findMesh(SPACE) !== undefined, out(refused));
    const stop = cotal(stopCommand.split(" ").slice(1));
    check("the stop the refusal names stops the service", stop.status === 0 && liveState() === "stopped", out(stop));

    // A start whose wait ran out leaves its record `unknown`; here its manager then dies on its own.
    const again = cotal(["service", "start", "mgr", "--space", SPACE]);
    const restarted = serviceInstances(SPACE, "mgr").find((row) => row.record.value.state === "running");
    const store = serviceInstanceStore(SPACE), id = restarted?.name ?? "", pid = restarted?.record.value.process?.pid;
    const planned = () => planBareDownServices(SPACE).find((row) => row.instanceId === id);
    const recorded = (state: "unknown" | "stopping") => {
      const row = store.read(id)!, { adapterReadiness: _confirmed, ...value } = row.record.value;
      store.commit(id, row, { ...value, state, readiness: "not-checked" });
    };
    if (pid) {
      recorded("unknown");
      check("an unconfirmed start whose process runs blocks bare down", planned()?.action === "blocked", planned());
      process.kill(pid, "SIGKILL");
      for (const until = Date.now() + 10_000; planned()?.process === "running" && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
      recorded("stopping");
      const unsettled = planned();
      check("an unsettled stop of a gone process blocks bare down and names the stop that settles it",
        unsettled?.action === "blocked" && unsettled.remedy === `settle it with \`cotal service stop mgr --instance ${id} --space ${SPACE} --yes\``, unsettled);
      recorded("unknown");
      check("an unconfirmed start whose process is gone does not block bare down", planned()?.action === "already-stopped", planned());
    } else check("the service starts again for the unconfirmed start", false, out(again));
    const down = cotal(["down", "--yes"]);
    stackUp = down.status !== 0;
    check("bare down skips the stopped service and stops the broker",
      down.status === 0 && !out(down).includes("Service stopped") && !out(down).includes("Service was not running") && (liveState() === "stopped" || live?.name === id)
        && !(await isReachable(SERVER)) && findMesh(SPACE) === undefined, out(down));
    check("  and keeps the saved definition", serviceDefinitionStore(SPACE).read("mgr") !== undefined);
  }
} catch (e) {
  check(`suite ran without throwing: ${e instanceof Error ? e.message : String(e)}`, false, e instanceof Error ? e.stack : e);
} finally {
  for (const child of started) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  if (planted) rmSync(planted, { force: true });
  if (stackUp) {
    if (liveInstance && serviceInstanceStore(SPACE).read(liveInstance)?.record.value.state === "running") {
      const stop = cotal(["service", "stop", "mgr", "--instance", liveInstance, "--space", SPACE, "--yes"]);
      check("teardown stops the background manager", stop.status === 0, out(stop));
    }
    // Bare down stops the stack recorded at this root; it takes no --space.
    const down = cotal(["down", "--yes"]);
    check("cotal down stops the sandboxed stack", down.status === 0, out(down));
  }
  for (const dir of [home, root, fresh, linkedRoot]) rmSync(dir, { recursive: true, force: true });
  finish();
  process.exit(process.exitCode ?? 0);
}
