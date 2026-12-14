/**
 * What a person is told about their agents while the background service is stopped and a held seat
 * still runs (`bin/smoke/held-seat-service-portrait.smoke.ts`).
 *
 * A real daemon is installed as a user service under a daemon home of its own, hosts a Manager, and starts one
 * model-free stand-in seat under a custodian. The service is stopped through the bridge request Settings sends,
 * and the suite reads what the bridge says about the service, the held census and the seat's process.
 *
 * It runs only on a disposable Linux machine whose user service manager answers: the hosted `linux-cell` with
 * `user_scope`. Anywhere else it prints one gated line and exits 0. The stand-in uses fixture credentials issued by
 * a local fixture auth service. No real harness login and no real account token is on the machine.
 *
 * Lines (a line after one it depends on that did not pass is NOT REACHED, which is neither passed nor failed):
 *  - R0  control: a user service manager answers, and the stand-in seat runs under a custodian with one census entry;
 *  - R0b control: the daemon unit this suite installed is the one named from its daemon home;
 *  - S1  after the bridge stop the reply says stopped, the seat's process is alive by its recorded pid and start
 *        token, and the held census lists exactly one held seat;
 *  - S2  the service portrait at that moment says stopped and has its own entry for the one held seat, read again beside the same held child
 *        (a census that cannot be read, or no longer shows that child, leaves S2 and S2b NOT REACHED);
 *  - S2b the words Settings shows for that portrait say that agents are running and name the held seat, where S2 found the seat's own entry
 *        (without S2's match it is NOT REACHED, since a generic heading over some other agent says nothing about this seat);
 *  - S3  the next start adopts the seat: the same process, and the portrait lists it;
 *  - G   guard: the login has as many `cotal-seat-*` units after the run as before it.
 *
 * Predicted at main: R0, R0b and S1 pass. S2 and S2b fail: the stopped portrait is built from live Manager units
 * only, so a held seat's Manager, which is stopped, adds no line, and Settings then says no agents are running.
 * S3 is not predicted, since what the next start does with the held seat is what it measures.
 *
 * Before the daemon starts, the suite seeds the connector store and adds the stand-in with its own two commands, with the checkout-seed opt-in set in those two
 * commands' environment only. That is preparation, not a diagnostic: the Manager then finds the store seeded and does not run a seed of its own.
 *
 * A value import from `bin/daemon` beside the auth fixture loads the auth package twice, once built and once from source, and both copies register
 * the auth service, so the process ends at import before any cell prints a line. A typecheck cannot see it, since it loads neither copy.
 *
 * Every printed value is a fixed label, a count or a word from a closed list. The unit-file directory listing
 * names files only. Nothing printed names a seat, a space, an identity or a path.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { drainSeats, processStartToken } from "@cotal-ai/seat";
import { runBounded, writeStandInConnector, type BoundedCommandResult } from "@cotal-ai/smoke-kit";
import { prepareUpdateParticipant } from "../../implementations/auth/smoke/update-participant.fixture.js";

const repo = resolve(import.meta.dirname, "../..");
const cli = join(repo, "bin", "dist", "cotal.js");
// The desktop file reads `document` only inside its functions, and this tree has no DOM library, so it is loaded by a
// computed path the typecheck does not follow, and only by the cell that needs the words Settings shows.
const settingsAgentsLine = async (portrait: unknown): Promise<{ heading: "none-running" | "lists-agents" | "other"; names: readonly string[] }> => {
  const { servicePortraitCopy } = await import(pathToFileURL(join(repo, "desktop/src/service-manage.ts")).href) as {
    servicePortraitCopy(value: unknown): { agents: string | null; names: readonly string[] };
  };
  const copy = servicePortraitCopy(portrait);
  const heading = copy.agents === "No agents are running." ? "none-running" : copy.agents === "Agents running now:" ? "lists-agents" : "other";
  return { heading, names: Array.isArray(copy.names) ? copy.names : [] };
};
const LINES = [
  "R0 control: a user service manager answers, and the stand-in seat runs under a custodian with one census entry",
  "R0b control: the daemon unit this suite installed is the one named from its daemon home",
  "S1 after the bridge stop the reply says stopped, the seat's process is alive by its recorded pid and start token, and the held census lists one held seat",
  "S2 the service portrait at that moment says stopped and has its own entry for the one held seat, read again beside the same held child",
  "S2b the words Settings shows for that portrait say that agents are running and name the held seat, where S2 found the seat's own entry",
  "S3 the next start adopts the seat: the same process, and the portrait lists it",
  "G guard: the login has as many cotal-seat units after the run as before it",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const passed = (line: Line): boolean => graded.get(line) === true;
class NotReached extends Error {}
const need = (line: Line): void => { if (!passed(line)) throw new NotReached(line); };

const GATED = "GATED the suite needs a Linux machine whose user service manager answers; nothing was started";
const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
const uid = typeof process.getuid === "function" ? process.getuid() : -1;
if (process.platform !== "linux" || !hosted || uid <= 0 || !process.env.XDG_RUNTIME_DIR) {
  console.log(GATED);
  process.exit(0);
}
const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const userEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const userctl = (args: string[]) => systemctl ? spawnSync(systemctl, ["--user", ...args], { env: userEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }) : undefined;
const seatUnits = (): string[] | undefined => {
  const listed = userctl(["list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"]);
  return listed?.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean).sort() : undefined;
};
const unitsBefore = seatUnits();
if (unitsBefore === undefined) { console.log(GATED); process.exit(0); }

const unitDirectory = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user");
const listUnitFiles = (): string[] => { try { return readdirSync(unitDirectory).filter((name) => /^cotal-/.test(name)).sort(); } catch { return []; } };
/** A unit file name is printed as one of the two forms the product's own check accepts (`isOwnedUnitName`), with the hash replaced by its length, and any other name as `other`. */
const unitFileForm = (name: string): string =>
  /^cotal-daemon\.service$/.test(name) ? "cotal-daemon.service" : /^cotal-daemon-[0-9a-f]{16}\.service$/.test(name) ? "cotal-daemon-<16 hex>.service"
    : /^cotal-[0-9a-f]{64}\.service$/.test(name) ? "cotal-<64 hex>.service" : "other";
const printListing = (when: string, files: string[], seats: string[] | undefined): void =>
  console.log(`INFO ${when}: unit files named cotal-* ${files.length} [${files.map(unitFileForm).join(", ")}], cotal-seat units ${seats?.length ?? "unread"}`);
const filesBefore = listUnitFiles();
printListing("before", filesBefore, unitsBefore);

// The installed unit carries no COTAL_HOME and no COTAL_SEAT_ROOT, so the daemon and its Manager use the account's
// default Cotal home and its seats folder. That is only safe on a disposable account, so a home that already exists is
// left alone and the suite stops.
const cotalHome = join(homedir(), ".cotal");
if (existsSync(cotalHome)) { console.log(GATED); process.exit(0); }
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-held-portrait-")));
const daemonHome = join(root, "daemon-home");
const seatRoot = join(cotalHome, "seats");
const project = join(root, "project");
const fixtureEnv: NodeJS.ProcessEnv = { ...process.env, HOME: homedir(), COTAL_HOME: cotalHome, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
  TMPDIR: root, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
delete fixtureEnv.COTAL_SEAT_ROOT; delete fixtureEnv.GH_TOKEN; delete fixtureEnv.GITHUB_TOKEN;
for (const dir of [daemonHome, join(project, ".cotal")]) mkdirSync(dir, { recursive: true, mode: 0o700 });

// Preparation only: a checkout writes the seed store when told it is a sandbox. The variable is in the environment of the two preparation commands and never in the
// daemon's, a unit file or a drop-in, so the Manager finds the store seeded and does not seed it itself.
const preparationEnv: NodeJS.ProcessEnv = { ...fixtureEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" };
delete preparationEnv.COTAL_SKIP_CONNECTOR_SEED;
const run = (argv: string[], timeoutMs = 120_000, env: NodeJS.ProcessEnv = fixtureEnv): Promise<BoundedCommandResult> => runBounded(process.execPath, [cli, ...argv], { cwd: project, env, timeoutMs });
const json = (text: string): any => { try { return JSON.parse(text); } catch { return undefined; } };
/** A value printed only if it is one of a closed list: `absent` for no value and `other` for any value outside the list. */
const closedWord = (value: unknown, words: readonly string[]): string => value === undefined || value === null ? "absent" : typeof value === "string" && words.includes(value) ? value : "other";
const OUTCOMES = ["ok", "no-op", "refused", "unknown", "partial", "failed"] as const;
/** The envelope's own error codes (packages/workspace/src/output.ts: USAGE_CODES, BOUNDARY_CODES and the three operation codes). */
const ERROR_CODES = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "AUTH_REQUIRED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS", "DEPENDENCY_UNAVAILABLE",
  "UNSUPPORTED", "CONFLICT", "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_PARTIAL", "OPERATION_FAILED"] as const;
/** The native codes the setup and status paths put under `error.cause.code` (bin/daemon/setup.ts, command.ts, guidance.ts, and the endpoint's refusals). Any other value prints as `other`. */
const CAUSE_CODES = ["ACCOUNT_DESIRED", "ANOTHER_INSTALLATION", "BAD_FIELD", "CREDENTIAL_EXPIRED", "IDP_MISMATCH", "LOCAL-STATE-ERROR", "NO_AVAILABLE_CONNECTOR", "NOT_ANSWERING",
  "NOT_REGISTERED", "NOT_REQUESTED", "NOT_SIGNED_IN", "NOT_USER_AUTH", "RUNNING_WITHOUT_UNIT", "UNAVAILABLE", "WORKER_LAUNCH_FAILED", "NOT_RUNNING", "NO_RUNTIME_DIR",
  "PEER_NOT_LOCK_OWNER", "PEER_UID_MISMATCH", "UNSUPPORTED_PLATFORM", "STARTING", "ANSWERING", "RESTARTING", "REFUSED", "STOPPING", "STOPPED"] as const;
/** The top-level fields of the daemon's status result (bin/daemon/protocol.ts, `DaemonStatus`). A key outside this list is counted and not named. */
const STATUS_KEYS = ["logoutCleanupProgress", "serviceIdentityRepair", "hostedHandoff", "runtimeNotice", "vitals", "vitalsError", "computer", "computerNameWarning", "diskFull", "update",
  "account", "reconnectNotSaved", "generation", "managers", "agents", "state", "protocol", "version", "pid", "startedAt", "uptimeMs"] as const;
/** The status result's key names from the list above, sorted, and how many keys fell outside it. */
const statusKeyNames = (status: object): string => {
  const keys = Object.keys(status);
  const known = keys.filter((key) => (STATUS_KEYS as readonly string[]).includes(key)).sort();
  return `${known.join(",")}${keys.length > known.length ? `+${keys.length - known.length}-unlisted` : ""}`;
};
/** Why a hosted Manager has not started, as the stable code its status row carries (bin/daemon/manager-start-failure.ts, the keys of `failures`). The row's reason and next-step text are not printed. */
const STARTUP_FAILURES = ["connector-setup-failed", "connector-generation-mismatch", "sign-in-required", "folder-protection", "update-pending", "space-unavailable", "permission-denied",
  "local-state-error", "manager-cleanup-repair-required", "start-failed", "service-manager-silent"] as const;
/** The availability words of a service portrait (desktop/src/service-manage.ts, `ServicePortrait`) and the states of the stop and start replies (bin/daemon/desktop.ts). */
const AVAILABILITY = ["running", "stopped", "absent", "unknown"] as const;
const POWER_STATES = ["needs-confirm", "stopped", "start-requested"] as const;
const errorCode = (value: unknown): string => closedWord(value, ERROR_CODES);
const causeCode = (value: unknown): string => closedWord(value, CAUSE_CODES);
/** What a connector-setup refusal says about the seed child the daemon ran for the Manager (bin/daemon/generation.ts, runInstalledSeed, and manager.ts:901).
 *  The reason is `<CONNECTOR_SETUP_REFUSAL>: replacement connector reconciliation failed (<cause>)[: <last stderr line>]`, where the cause is `exit <n>`,
 *  `signal <name>` or `timed out after <ms>ms, signal <name>`. Only that exact prefix is matched, and only a fixed word and a bounded exit number leave this function:
 *  the reason, the stderr line and any other matched text are read in memory and never kept or printed. A reason that does not match is `unclassified`, which is
 *  not a statement that the child never ran. */
// Written out here, not imported: `CONNECTOR_SETUP_REFUSAL` lives in bin/daemon/protocol.ts, which value-imports `@cotal-ai/auth`, and the fixture above loads the same package
// from its source. Two copies of it in one process register the auth service twice and the process ends at import. The sentence is the one at bin/daemon/protocol.ts:31.
const CONNECTOR_SETUP_REFUSAL_SENTENCE = "hosted connector reconciliation failed";
function classifySeedFailure(reason: unknown): { cause: "child-exited" | "child-killed-by-signal" | "child-timed-out" | "unclassified"; exit: number | null } {
  const prefix = `${CONNECTOR_SETUP_REFUSAL_SENTENCE}: replacement connector reconciliation failed (`;
  if (typeof reason !== "string" || !reason.startsWith(prefix)) return { cause: "unclassified", exit: null };
  // The parenthesis must close: a sentence cut short, or one with no cause, is malformed and stays unclassified.
  const rest = reason.slice(prefix.length), close = rest.indexOf(")");
  if (close < 0) return { cause: "unclassified", exit: null };
  const cause = rest.slice(0, close);
  const exited = /^exit (\d{1,3})$/.exec(cause);
  if (exited) return { cause: "child-exited", exit: Number(exited[1]) };
  if (/^timed out after \d+ms, signal [A-Za-z]+$/.test(cause)) return { cause: "child-timed-out", exit: null };
  if (/^signal [A-Za-z]+$/.test(cause)) return { cause: "child-killed-by-signal", exit: null };
  return { cause: "unclassified", exit: null };
}
/** The step words setup puts first on each progress line it writes to stderr. */
const SETUP_STEPS = ["service", "account", "discover", "sign-in", "connect", "manager", "register", "connectors"] as const;
/** The last setup step that wrote a progress line, as one of those words: where setup had got to, with no other text read or printed. */
const lastSetupStep = (stderr: string): string => {
  const steps = stderr.split("\n").map((line) => /^([a-z-]+):/.exec(line)?.[1]).filter((word): word is typeof SETUP_STEPS[number] => (SETUP_STEPS as readonly string[]).includes(word ?? ""));
  return steps.at(-1) ?? "none";
};
/** How long the Manager gets to answer, read by status, after a setup that did not return it answering. */
const SETUP_BUDGET_MS = 90_000;
/** How long the portrait's agents get to become readable after the one start, once the service answers. */
const INVENTORY_BUDGET_MS = 60_000;
/** The states of a seat inventory entry (packages/seat/src/reap.ts, `SeatInventoryEntry.state`). Only the count of each is printed. */
const SEAT_STATES = ["live-child", "held", "ended", "childless", "drained", "refused"] as const;
const bridge = async (body: Record<string, unknown>): Promise<any> => {
  const out = await runBounded("/bin/sh", ["-c", 'printf \'%s\\n\' "$2" | "$0" "$1" daemon desktop --daemon-home "$3"', process.execPath, cli, JSON.stringify(body), daemonHome],
    { cwd: project, env: fixtureEnv, timeoutMs: 175_000 });
  return out.stdout.split("\n").map(json).find((row) => row?.event === "result");
};
const until = async (read: () => Promise<boolean> | boolean, budgetMs: number): Promise<boolean> => {
  const deadline = Date.now() + budgetMs;
  do { if (await read()) return true; await sleep(500); } while (Date.now() < deadline);
  return read();
};
const unitName = `cotal-daemon-${createHash("sha256").update(daemonHome).digest("hex").slice(0, 16)}.service`;
const seatName = "held_portrait_seat";
let closeParticipant: (() => Promise<void>) | undefined;
let installed = false;
let fatal = false;
let seatPid: number | undefined;
let seatStart: string | undefined;
const report: Record<string, unknown> = {};

/** One read of the seat census: whether it could be read, and its held rows. An unreadable census is `failed` and never an empty one. */
const censusNow = async (): Promise<{ read: "ok" | "failed"; held: Array<{ id: string; name?: string; childPid?: number }> }> => {
  try { return { read: "ok", held: (await drainSeats(seatRoot)).filter((entry) => entry.state === "held").map(({ id, name, childPid }) => ({ id, name, childPid })) }; }
  catch { return { read: "failed", held: [] }; }
};
const portrait = async (): Promise<{ availability: string; agents: number | null; raw: unknown }> => {
  const value = (await bridge({ op: "service" }))?.result;
  return { availability: typeof value?.availability === "string" ? value.availability : "unread", agents: Array.isArray(value?.agents) ? value.agents.length : null, raw: value };
};
/** The seat's own label in a portrait, or undefined unless exactly one line of kind `agent` carries it (the managed name, or `<name> in <space title>`) and the same label
 *  appears exactly once in `agents`. A host line (`<title>'s agent host`) is never the seat, even when its title makes the label start the same way, and a duplicate is not one. */
const seatLabelOf = (raw: unknown): string | undefined => {
  const value = raw as { agents?: unknown; lines?: unknown } | undefined;
  const lines = Array.isArray(value?.lines) ? value.lines as Array<{ label?: unknown; kind?: unknown }> : [];
  const own = lines.filter((line) => line?.kind === "agent" && typeof line.label === "string" && (line.label === seatName || line.label.startsWith(`${seatName} in `)));
  const label = own.length === 1 ? own[0]!.label as string : undefined;
  const agents = Array.isArray(value?.agents) ? value.agents : [];
  return label !== undefined && agents.filter((entry) => entry === label).length === 1 ? label : undefined;
};

try {
  // Two readers need the one fixture sign-in: the daemon started with a daemon home reads its sessions from that home, and the CLI's spawn reads the Cotal home. The
  // fixture saves it to both, each by the product's own save, so neither home holds a copied file.
  closeParticipant = await prepareUpdateParticipant({ env: fixtureEnv as Record<string, string>, project, cotalHome, report, label: "held-portrait", sessionHome: [daemonHome, cotalHome] });
  const space = (report.participant as { space?: string } | undefined)?.space;
  if (!space || !/^[A-Za-z0-9_-]{1,64}$/.test(space)) throw new NotReached(LINES[0]);
  // Presence only, never content: whether each home holds a session file, and whether this process carries any of the four names that make the CLI's spawn act as a seat.
  console.log(`INFO R0 sign-in ${JSON.stringify({ sessionInCli: existsSync(join(cotalHome, "idp-sessions.json")), sessionInDaemonHome: existsSync(join(daemonHome, "idp-sessions.json")),
    seatIdentityInEnv: ["COTAL_NAME", "COTAL_ID", "COTAL_LIFECYCLE_UID", "COTAL_ACCEPTED_TOKEN"].some((name) => Boolean(fixtureEnv[name])) })}`);
  const connector = writeStandInConnector(join(root, "connector"), {
    harness: "held-portrait-stand-in", packageName: "cotal-held-portrait-stand-in", version: "0.0.0", coreEntry: join(repo, "packages/core/dist/index.js"),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME! },
    afterStart: `import('node:fs').then(({ writeFileSync }) => writeFileSync(${JSON.stringify(join(root, "seat.pid"))}, String(process.pid), { mode: 0o600 }));`,
  });
  const seeded = await run(["ext", "seed"], 900_000, preparationEnv);
  const added = await run(["ext", "add", connector], 120_000, preparationEnv);
  const exitWord = (result: BoundedCommandResult): number | string => result.timeout ? "timeout" : result.exit ?? "none";
  console.log(`INFO R0 prepare ${JSON.stringify({ seedExit: exitWord(seeded), addExit: exitWord(added) })}`);
  const plan = json((await run(["daemon", "install", "--dry-run", "--json", "--daemon-home", daemonHome])).stdout)?.result;
  const planned = plan?.unit === unitName && plan?.state === "would-install";
  if (added.exit !== 0 || !planned) throw new NotReached(LINES[0]);
  const install = await run(["daemon", "install", "--json", "--daemon-home", daemonHome]);
  installed = install.exit === 0;
  const receipt = json(existsSync(join(daemonHome, "service-unit.json")) ? readFileSync(join(daemonHome, "service-unit.json"), "utf8") : "{}");
  const unitState = userctl(["show", unitName, "--property=LoadState", "--value"])?.stdout.trim();
  const named = installed && receipt?.unit === unitName && unitState === "loaded" && listUnitFiles().includes(unitName);
  const setupRun = await run(["daemon", "setup", "--space", space, "--json", "--daemon-home", daemonHome]);
  const setupEnvelope = json(setupRun.stdout);
  let managerRow = setupEnvelope?.result?.manager as { state?: string; instanceId?: string } | undefined;
  // Setup refuses a Manager that is not answering yet and names its state in the error's cause code, so the Manager is read again by status within a budget.
  const settled = (row: { state?: string; instanceId?: string } | undefined): boolean => row?.state === "answering" && typeof row.instanceId === "string";
  let polls = 0;
  // What the last status read looked like, as numbers and words. Status is read without --space: with it, a space that has no Manager row is a refusal and not a row.
  const lastStatus: { exit: number | "timeout" | "none"; outcome: string; code: string; causeCode: string; resultObject: boolean; managerRows: number | null; keys: string;
    startupFailure: string; restarts: number | null; hasReason: boolean; seedCause: string; seedExit: number | null } =
    { exit: "none", outcome: "absent", code: "absent", causeCode: "absent", resultObject: false, managerRows: null, keys: "", startupFailure: "absent", restarts: null, hasReason: false, seedCause: "unclassified", seedExit: null };
  // Only a Manager that has not answered yet is worth waiting for. Setup names that as LIFECYCLE_BLOCKED with the Manager's state as its cause (setup.ts, managerNotAnswering);
  // any other refusal is a prerequisite that waiting does not change, so status is read once and the run says so.
  const waitsForManager = !settled(managerRow) && setupEnvelope?.error?.code === "LIFECYCLE_BLOCKED" && ["STARTING", "RESTARTING", "STOPPING"].includes(setupEnvelope?.error?.cause?.code);
  if (!settled(managerRow)) {
    await until(async () => {
      polls++;
      const read = await run(["daemon", "status", "--json", "--daemon-home", daemonHome], 30_000);
      const envelope = json(read.stdout);
      const status = envelope?.result;
      lastStatus.exit = read.timeout ? "timeout" : read.exit ?? "none";
      // A refusal and an answered empty list are different: the first has an error and a null result, the second a result with no row.
      lastStatus.outcome = closedWord(envelope?.outcome, OUTCOMES);
      lastStatus.code = errorCode(envelope?.error?.code);
      lastStatus.causeCode = causeCode(envelope?.error?.cause?.code);
      lastStatus.resultObject = status !== null && typeof status === "object" && !Array.isArray(status);
      lastStatus.keys = lastStatus.resultObject ? statusKeyNames(status) : "";
      const rows = Array.isArray(status?.managers) ? status.managers as Array<{ space?: string; state?: string; instanceId?: string }> : undefined;
      lastStatus.managerRows = rows?.length ?? null;
      managerRow = rows?.find((row) => row.space === space);
      // Why the Manager has not started, as the product's own stable code; the row's reason and next-step sentences are never printed, only whether a reason is present.
      const failure = managerRow as { startupFailure?: unknown; restarts?: unknown; reason?: unknown } | undefined;
      lastStatus.startupFailure = closedWord(failure?.startupFailure, STARTUP_FAILURES);
      lastStatus.restarts = typeof failure?.restarts === "number" && Number.isSafeInteger(failure.restarts) ? failure.restarts : null;
      lastStatus.hasReason = typeof failure?.reason === "string" && failure.reason.length > 0;
      const seed = classifySeedFailure(failure?.reason);
      lastStatus.seedCause = seed.cause;
      lastStatus.seedExit = seed.exit;
      return settled(managerRow) || !waitsForManager;
    }, SETUP_BUDGET_MS);
  }
  const instanceId = settled(managerRow) ? managerRow!.instanceId : undefined;
  const answering = instanceId !== undefined;
  const managerWord = closedWord(managerRow?.state, ["answering", "starting", "restarting", "refused", "stopping", "stopped"]);
  // The two fields are read separately: a known boundary code at the top is never replaced by an unlisted cause code beneath it.
  const setupCode = errorCode(setupEnvelope?.error?.code);
  const setupCauseCode = causeCode(setupEnvelope?.error?.cause?.code);
  const setupOutcome = closedWord(setupEnvelope?.outcome, OUTCOMES);
  const setupStep = lastSetupStep(setupRun.stderr);
  const spawned = answering ? await run(["spawn", "--harness", "held-portrait-stand-in", "--on", instanceId!, "--name", seatName, "--detach", "--no-events", "--space", space, "--json"]) : undefined;
  // The marker is waited for only after a spawn that exited 0, and the wait is recorded apart from whether the marker was there.
  const markerWaitRan = spawned?.exit === 0;
  const appeared = markerWaitRan && await until(() => existsSync(join(root, "seat.pid")), 30_000);
  seatPid = appeared ? Number(readFileSync(join(root, "seat.pid"), "utf8")) : undefined;
  seatStart = seatPid ? processStartToken(seatPid) : undefined;
  // An unreadable census is told apart from an empty one: the read failing is its own word, and no entry is invented.
  let censusRead: "ok" | "failed" = "ok";
  const entries = await drainSeats(seatRoot).catch(() => { censusRead = "failed"; return []; });
  const custodied = entries.filter((entry) => entry.state === "live-child").length;
  // The fixture child's identity in the census, established once here and required at every later read: the one live-child row must carry the seat's name, and its child pid
  // must be the pid the stand-in wrote itself. Only then is a later row taken to be this child; without it S1 and S2 are NOT REACHED and the receipt says which part failed.
  const liveRow = custodied === 1 ? entries.find((entry) => entry.state === "live-child") : undefined;
  const fixtureRow = liveRow !== undefined && liveRow.name === seatName && liveRow.childPid !== undefined && liveRow.childPid === seatPid ? { name: liveRow.name, childPid: liveRow.childPid } : undefined;
  const spawnEnvelope = json(spawned?.stdout ?? "");
  // The facts behind R0 print as short lines of their own, each under the 330 characters a receipt filter keeps, before the cell's own line.
  console.log(`INFO R0 setup ${JSON.stringify({ installed, setupExit: setupRun.timeout ? "timeout" : setupRun.exit, setupOutcome, setupCode, setupCauseCode, setupStep })}`);
  console.log(`INFO R0 manager ${JSON.stringify({ managerState: managerWord, managerStartupFailure: lastStatus.startupFailure, managerRestarts: lastStatus.restarts, managerHasReason: lastStatus.hasReason,
    seedCause: lastStatus.seedCause, seedExit: lastStatus.seedExit })}`);
  console.log(`INFO R0 status ${JSON.stringify({ statusPolls: polls, statusExit: lastStatus.exit, statusOutcome: lastStatus.outcome, statusCode: lastStatus.code, statusCauseCode: lastStatus.causeCode,
    statusResultObject: lastStatus.resultObject, statusManagerRows: lastStatus.managerRows })}`);
  console.log(`INFO R0 status-keys ${lastStatus.keys}`);
  // The seat's own steps, as closed words and counts: the one spawn the suite makes (never repeated), the marker wait, and the census read. No child text and no id.
  console.log(`INFO R0 spawn ${JSON.stringify({ spawnRan: spawned !== undefined, spawnExit: spawned === undefined ? "none" : spawned.timeout ? "timeout" : spawned.exit ?? "none", spawnStartError: spawned?.error !== undefined,
    spawnOutputCut: spawned?.truncated === true, spawnOutcome: closedWord(spawnEnvelope?.outcome, OUTCOMES), spawnCode: errorCode(spawnEnvelope?.error?.code), spawnCauseCode: causeCode(spawnEnvelope?.error?.cause?.code) })}`);
  console.log(`INFO R0 marker ${JSON.stringify({ markerWaitRan, markerObserved: appeared === true, censusRead, censusEntries: entries.length,
    censusStates: Object.fromEntries(SEAT_STATES.map((state) => [state, entries.filter((entry) => entry.state === state).length])) })}`);
  grade(LINES[0], userctl(["show-environment"])?.status === 0 && answering && appeared === true && seatStart !== undefined && custodied === 1,
    { userManager: true, hostedManager: answering, seatStarted: appeared === true, censusEntries: entries.length, custodied });
  need(LINES[0]);
  grade(LINES[1], named, { installed, receiptNamesUnit: receipt?.unit === unitName, loaded: unitState === "loaded", fileListed: listUnitFiles().includes(unitName) });
  need(LINES[1]);
  printListing("after install", listUnitFiles(), seatUnits());
  console.log(`INFO R0 fixture-row ${JSON.stringify({ oneLiveRow: liveRow !== undefined, rowNameIsSeatName: liveRow?.name === seatName, rowChildIsSeatPid: liveRow?.childPid !== undefined && liveRow.childPid === seatPid, mapped: fixtureRow !== undefined })}`);
  // Nothing is stopped unless the census row for this run's seat is known to be the process the stand-in wrote itself; otherwise S1 and what follows cannot say which seat they saw.
  if (fixtureRow === undefined) throw new NotReached(LINES[2]);

  // The seat's label is read from a portrait that says running, before the stop, and S2 and S3 compare against it. Without it they have nothing to match and read NOT REACHED.
  const runningBefore = await portrait();
  const knownLabel = runningBefore.availability === "running" ? seatLabelOf(runningBefore.raw) : undefined;
  console.log(`INFO R0 label ${JSON.stringify({ availability: closedWord(runningBefore.availability, AVAILABILITY), oneAgentLineForSeat: knownLabel !== undefined })}`);

  const first = await bridge({ op: "stop" });
  const confirmed = first?.ok === true && first.result?.state === "needs-confirm"
    ? await bridge({ op: "stop", confirm: true, agents: (first.result.lines ?? []).map((line: { id: string }) => line.id) }) : first;
  const stopped = confirmed?.ok === true && confirmed.result?.state === "stopped";
  const alive = seatStart !== undefined && processStartToken(seatPid!) === seatStart;
  let census = await censusNow();
  const held = await until(async () => { census = await censusNow(); return census.read === "ok" && census.held.length === 1; }, 15_000);
  const firstHeldId = held ? census.held[0]!.id : undefined;
  // The held row must be the row established at R0: the same child pid and the same name, not merely one held row.
  const isFixtureRow = (row: { name?: string; childPid?: number } | undefined): boolean => row !== undefined && row.childPid === fixtureRow.childPid && row.name === fixtureRow.name;
  const heldIsFixture = held && isFixtureRow(census.held[0]);
  grade(LINES[2], stopped && alive && heldIsFixture, { stopReply: confirmed?.ok === true ? closedWord(confirmed.result?.state, POWER_STATES) : "refused", seatAlive: alive, censusRead: census.read, heldCount: census.held.length,
    heldChildIsFixtureChild: census.held[0]?.childPid === fixtureRow.childPid, heldNameIsFixtureName: census.held[0]?.name === fixtureRow.name });
  need(LINES[2]);

  // S2 and S2b need a fresh, readable observation of the same single held fixture child, and a portrait that says stopped and could be read. Without that the cells
  // have nothing to grade and read NOT REACHED: an empty portrait beside a census that could not be read is no result.
  const stoppedView = await portrait();
  const again = await censusNow();
  const sameHeldChild = again.read === "ok" && again.held.length === 1 && firstHeldId !== undefined && again.held[0]!.id === firstHeldId && isFixtureRow(again.held[0]) && seatStart !== undefined && processStartToken(seatPid!) === seatStart;
  const observed = sameHeldChild && stoppedView.availability === "stopped" && stoppedView.agents !== null && knownLabel !== undefined;
  console.log(`INFO S2 observation ${JSON.stringify({ censusRead: again.read, heldRows: again.held.length, sameHeldChild, availability: closedWord(stoppedView.availability, AVAILABILITY), agentsRead: stoppedView.agents !== null, labelKnown: knownLabel !== undefined })}`);
  if (observed) {
    const sameLabel = seatLabelOf(stoppedView.raw) === knownLabel;
    grade(LINES[3], sameLabel, { availability: "stopped", portraitAgents: stoppedView.agents, oneAgentLineForSeat: sameLabel, heldRows: again.held.length });
    // S2b is graded only where S2 found the right agent, and then on the words Settings shows: a heading that lists agents, and the seat's own label among the names it lists.
    // A generic heading over some other agent proves nothing about this seat.
    if (sameLabel) {
      const shown = await settingsAgentsLine(stoppedView.raw);
      const namesSeat = shown.names.filter((name) => name === knownLabel).length === 1;
      grade(LINES[4], shown.heading === "lists-agents" && namesSeat, { settingsAgentsLine: shown.heading, settingsNamesSeat: namesSeat, heldRows: again.held.length });
    }
  }

  // S3 needs the label read before the stop. Without it there is nothing to match, so the cell reads NOT REACHED and the service is not started again.
  if (knownLabel !== undefined) {
    const started = await bridge({ op: "start" });
    const back = await until(async () => (await portrait()).availability === "running", 60_000);
    const sameProcess = seatStart !== undefined && processStartToken(seatPid!) === seatStart;
    // The service answers before its hosted Manager does, and until the Manager answers the portrait's agents are unread (null), not empty. The first read after the service is back
    // is kept as the initial sample. Reads then repeat, only reads and never the start, until the agents are readable or the budget ends; the last portrait is the one graded.
    const initial = await portrait();
    let after = initial, reads = 1;
    const readable = await until(async () => { after = await portrait(); reads++; return after.availability === "running" && after.agents !== null; }, INVENTORY_BUDGET_MS);
    const statusRow = (json((await run(["daemon", "status", "--json", "--daemon-home", daemonHome], 30_000)).stdout)?.result?.managers as Array<{ space?: string; state?: string }> | undefined)?.find((row) => row.space === space);
    console.log(`INFO S3 inventory ${JSON.stringify({ initialAgentsRead: initial.agents !== null, readable, reads, managerState: closedWord(statusRow?.state, ["answering", "starting", "restarting", "refused", "stopping", "stopped"]) })}`);
    // A start that is accepted, with the service back, the seat the same process, and agents that never became readable says nothing about whether the seat is listed: not reached.
    if (!readable && started?.ok === true && back && sameProcess) throw new NotReached(LINES[5]);
    const finalRunning = after.availability === "running", listsSeat = seatLabelOf(after.raw) === knownLabel;
    grade(LINES[5], started?.ok === true && back && finalRunning && sameProcess && listsSeat, { startReply: started?.ok === true ? "accepted" : "refused", serviceBack: back, finalPortraitRunning: finalRunning, sameProcess, oneAgentLineForSeat: listsSeat, portraitAgents: after.agents });
  }
} catch (error) {
  if (!(error instanceof NotReached)) { fatal = true; console.log(`FATAL ${error instanceof Error ? error.name : "error"}`); }
} finally {
  // Everything below touches only what this run created, by an exact recorded name or pid and start token.
  if (installed) {
    const gone = spawnSync(process.execPath, [cli, "daemon", "uninstall", "--yes", "--json", "--daemon-home", daemonHome], { cwd: project, env: fixtureEnv, encoding: "utf8", timeout: 120_000 });
    console.log(`INFO uninstall by the recorded unit: ${gone.status === 0 ? "done" : "refused"}`);
  }
  for (const entry of await drainSeats(seatRoot).catch(() => [])) {
    if (entry.childPid !== undefined && entry.state !== "drained") {
      const start = processStartToken(entry.childPid);
      if (start !== undefined && entry.childPid === seatPid && start === seatStart) { try { process.kill(entry.childPid, "SIGTERM"); } catch { /* already gone */ } }
    }
  }
  await until(() => seatUnits()?.length === unitsBefore.length, 30_000);
  await closeParticipant?.().catch(() => undefined);
  const files = listUnitFiles();
  const seats = seatUnits();
  printListing("after", files, seats);
  grade(LINES[6], seats !== undefined && seats.length === unitsBefore.length && files.length === filesBefore.length && !files.includes(unitName),
    { seatUnitsBefore: unitsBefore.length, seatUnitsAfter: seats?.length ?? null, unitFilesBefore: filesBefore.length, unitFilesAfter: files.length });
  rmSync(root, { recursive: true, force: true });
}

console.log("INFO the stand-in used fixture credentials; no real harness login and no real account token was on this machine");
let ok = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const value = graded.get(line);
  if (value === undefined) { notReached++; console.log(`NOT REACHED ${line}`); } else if (value) ok++; else failed++;
}
console.log(`held-seat-service-portrait: ${ok} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
