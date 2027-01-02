/** The desktop app's agent applications: the harness each installed connector runs, whether this
 *  account's PATH finds it, and its maker's installer and sign-in. The webview names a connector and
 *  nothing else; every command comes from that connector's cached install declaration. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { registry, type Connector, type ConnectorSetupProvider, type ConnectorStatusRow, type ExtensionRef, type HarnessInstall, type HarnessInstaller, type LaunchObstacle } from "@cotal-ai/core";
import { cliVersion } from "@cotal-ai/cli/version";
import { runConnectorPersonalSetup, setupProviderAvailable } from "@cotal-ai/cli/connector-setup";
import { alternateCodexIdentity, checkedHarnessInstall, cmdSpawnSpec, codexReplacementIdentity, CommandFailure, desktopAppCopy, desktopAppOf, extensionConnectors, extensionsManifestPath, findMesh, homeCotalDir, isCommandFailure, loadExtensionsManifest, materializeFromManifest, OFFICIAL_CONNECTORS, ownedAlternateWindowsCodexFolder, readCodexReplacementJournal, reserveAlternateWindowsCodexFolder, resolveOnPath, saveCodexSelection, unmanagedLimit, verifiedCodexReplacementVersion, windowsCodexSelection, type DesktopAppCopy } from "@cotal-ai/workspace";
import { giveAppKey } from "./agent-app-key.js";
import { installedVersion, statusReading, type AccountReading } from "./agent-app-status.js";
import { appSignOutRunning, appSignOutState, ownSignInLives, readSignOutInventory, stopReviewedAppAgents, type AppSignOutAgents, type AppSignOutRequest, type AppSignOutResult } from "./agent-app-sign-out.js";
import { providerKeysFor } from "./agent-app-provider-keys.js";
import { ownSignIns, signOutOwnSignIn, type OwnSignIn } from "./own-sign-ins.js";
import { appCopyIdentity, maintainAgentApp, maintenanceOffers, recordAgentAppInstall } from "./agent-app-maintenance.js";
import { withPathChange } from "./agent-app-admission.js";
import { cancelled, stopIfCancelled } from "./cancelled.js";
import type { DaemonPaths } from "./endpoint.js";
import { discoverDesktopApplicationPath, serviceApplicationPath } from "./desktop-path.js";
import { codexReplaceBlocked, codexReplacementFailure, codexWindowsInstaller, replaceStandaloneCodex, requireOlderCodexFolder } from "./desktop-codex-replace.js";
import type { SignInAttempt } from "./agent-app-sign-in-attempts.js";
import { ElsewhereSignInFailure, signInCodexElsewhere } from "./agent-app-sign-in-elsewhere.js";
import type { AgentAppApproval } from "./protocol.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS } from "./worker-protocol.js";
import { windowsPowerShellModules } from "./windows-powershell-modules.js";
import { signedInWith, type AppAccountRefusal, type AppAccountStart, type AppUse } from "./remote-agent-app-account-contract.js";
import type { AppManagementStart } from "./remote-agent-app-contract.js";
import type { AppLook } from "./remote-agent-app-service.js";
import type { ChangeWork } from "./remote-agent-app-work.js";

export type AgentAppState = "signed-in" | "installed" | "signed-out" | "auth-unknown" | "missing";

/** One application row the app shows. */
export interface AgentApp {
  readonly name: string;
  readonly title: string;
  readonly maker?: string;
  readonly state: AgentAppState;
  readonly version?: string;
  readonly selectedByUpdate?: true;
  readonly pendingCodexUpdate?: string;
  /** Required executables this account's PATH does not find. */
  readonly missing?: readonly string[];
  /** The desktop app whose own copy this row is about, where the command is not installed by itself. With `unread`, the one that may have it. */
  readonly desktopApp?: "Claude" | "ChatGPT";
  /** With `missing`: what could not be read of that desktop app, so that Cotal can't tell whether its copy is there. */
  readonly unread?: string;
  /** No agent of this kind can start in a space on this system: never, or only in a terminal that the person starts it in. */
  readonly unmanaged?: "never" | "terminal";
  /** What the connector says keeps its agents from starting on this computer. */
  readonly obstacle?: LaunchObstacle;
  /** The maker's installer for this system: where it downloads from, and the executables it needs
   *  that PATH does not find yet. */
  readonly install?: { readonly source: string; readonly needs?: readonly string[] };
  /** Whether the app can start the harness's own sign-in. */
  readonly signIn?: true;
  readonly update?: true;
  readonly remove?: true;
  /** Cotal installed this copy, but it has another version now, as when the app updated itself. An update through Cotal brings Remove back. */
  readonly removeAfterUpdate?: true;
  readonly signOut?: true;
  /** Agents that don't use this sign-in and have one for themselves. */
  readonly ownSignIns?: readonly OwnSignIn[];
  /** The folders of such sign-ins whose agent Cotal can't tell. */
  readonly unreadSignIns?: readonly string[];
  /** The npm package of a connector that is not Cotal's own, so the person sees who declared the
   *  installer before choosing Install. Absent for an official connector. */
  readonly package?: string;
  /** What the connector's own setup provider says about this person's chats. Absent when the connector declares no provider. */
  readonly chats?: { readonly title: string; readonly explain?: string; readonly rows?: readonly ConnectorStatusRow[]; readonly setup?: true };
}

interface Declared { readonly name: string; readonly pkg: string; readonly requires: readonly string[]; readonly install?: HarnessInstall; readonly unmanagedOn?: Connector["unmanagedOn"]; readonly setup?: ExtensionRef | null }
type Emit = (line: string) => void;
type ApprovalOutput = { url: (line: string) => string | undefined; local: boolean };
const installerTimeoutMs = 15 * 60_000;

/** Use the shared pin only for the official Codex connector's declared Codex command. */
export function desktopAppBinary(app: Pick<Declared, "name" | "pkg">, command: string): string {
  return codexSelection(app, command)?.executable ?? command;
}

function codexSelection(app: Pick<Declared, "name" | "pkg">, command: string) {
  if (app.name === "codex" && app.pkg === OFFICIAL_CONNECTORS.codex && command === "codex") return windowsCodexSelection();
}

/** The program inside the maker's desktop app, which a space's agents run where PATH finds no command of that name. Nothing here
 *  installs, updates or removes it. */
function appCopy(app: Declared, path: string): DesktopAppCopy {
  const env = { ...process.env, PATH: path };
  return resolveOnPath(app.name, env) ? {} : desktopAppCopy(app, app.name, env);
}

/** The program that one of the app's commands starts. */
function programOf(app: Declared, command: string, copy: DesktopAppCopy): string {
  return command === app.name && copy.executable || desktopAppBinary(app, command);
}

/** The Windows system directory, from which PowerShell and taskkill run. Never a PATH lookup. */
function systemRoot(): string | undefined {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return root && win32.isAbsolute(root) ? root : undefined;
}

const system = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : undefined;

/** The maker's installer for this system, for an app whose agents can start in a space here. */
const installerHere = (app: Declared): HarnessInstaller | undefined => system && !unmanagedLimit(app) ? app.install?.installers[system] : undefined;

/** Every installed connector that runs an external harness, with its checked install declaration. The list on disk is renewed when
 *  a space connects. Until then an older version wrote it, so for Cotal's own connectors this version's list says where their agents
 *  can't start and what a removal deletes, and gives the installer that is missing from the one on disk. */
function declaredApps(): readonly Declared[] {
  if (!existsSync(extensionsManifestPath())) return shippedInstallers()?.apps ?? [];
  const apps = recordedApps();
  const official = (app: Declared) => Object.hasOwn(OFFICIAL_CONNECTORS, app.name) && OFFICIAL_CONNECTORS[app.name] === app.pkg;
  if (!apps.some(official)) return apps;
  const shipped = shippedInstallers()?.apps ?? [];
  return apps.map(app => {
    const ours = official(app) ? shipped.find(({ name, pkg }) => name === app.name && pkg === app.pkg) : undefined;
    return ours ? { ...app, install: installOf(app.install, ours.install), unmanagedOn: ours.unmanagedOn } : app;
  });
}

/** An older list may name more than its app's own files, such as the folder that holds somebody's settings beside them. */
function installOf(recorded: HarnessInstall | undefined, ours: HarnessInstall | undefined): HarnessInstall | undefined {
  if (!recorded) return ours;
  const { remove: _older, ...install } = recorded;
  return ours?.remove ? { ...install, remove: ours.remove } : install;
}

function recordedApps(): readonly Declared[] {
  return loadExtensionsManifest().extensions.flatMap(ext => extensionConnectors(ext).map(connector => ({ connector, pkg: ext.pkg })))
    .filter(({ connector }) => connector.requires.length > 0)
    .map(({ connector, pkg }) => ({ name: connector.name, pkg, requires: connector.requires, ...(connector.setup ? { setup: connector.setup } : {}), ...(connector.unmanagedOn ? { unmanagedOn: connector.unmanagedOn } : {}), ...(connector.install === undefined ? {} : { install: checkedHarnessInstall(connector.name, connector.requires, connector.install) }) }));
}

function declared(name: string): Declared {
  const app = declaredApps().find(candidate => candidate.name === name);
  if (!app) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no installed connector runs an application named ${name}`);
  return app;
}

/** Use the same seeded installer directories as the background service. */
export async function accountPath(): Promise<string> {
  const { path } = await discoverDesktopApplicationPath();
  return process.platform === "win32" ? path : serviceApplicationPath(path);
}

/** One line of a child's output as the app may show it: no terminal codes, control characters or tokens. */
export function shownLine(raw: string): string {
  const line = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g, "").replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>")
    .replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** How long a stopped run waits, after its child has exited, for the child's output to close. */
const OUTPUT_GRACE_MS = 1_000;

interface Ran { readonly code: number | null; readonly timedOut: boolean; readonly cancelled?: boolean; readonly tail: readonly string[]; readonly blockedFolder?: string; readonly codexRoot?: string }
/** What was stopped before it was started. */
const NOT_STARTED: Ran = { code: null, timedOut: false, cancelled: true, tail: [] };

/** Run a child with no terminal and report each output line. A failed spawn rejects with Node's error without reading streams,
 *  piping input or starting any watches. On POSIX the child leads its own session, so a script that looks for
 *  /dev/tty finds none. The first time limit, cancel or lost caller fixes the stop's cause when it comes. If Cotal has not seen
 *  the child's own exit by then, it kills the child at once: its whole process group on Linux and macOS, and on Windows as
 *  kill() below does. The run then reports a time limit as timed out and a cancel as cancelled unless the child exited with code
 *  0; a lost caller sets no flag, and the run reports the code the child exited with, null when a signal ended it, as the kill
 *  does on Linux and macOS. If Cotal has seen the exit, it sends no signal and the run reports the child's own exit. A child
 *  whose exit Cotal has not seen yet when the stop comes, for example while the event loop is busy, is still stopped, even if it
 *  had already exited. Once a stop has come and the child has exited, the run settles when its output closes, or OUTPUT_GRACE_MS
 *  later with what it has read, whichever is first; with no stop, it settles once the child has exited and closed its output.
 *  This side of the child's output is never closed: after the settle, output that arrives is read and dropped, so a process the
 *  child started keeps running and can keep writing. A cancel that is already there starts no child. `work` is told before the child starts, and then its number. Exported for the smoke only. */
export function run(file: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number; emit?: Emit; approval?: ApprovalOutput; input?: NodeJS.ReadableStream; verbatim?: boolean; signal?: AbortSignal; work?: ChangeWork }): Promise<Ran> {
  if (opts.signal?.aborted) return Promise.resolve(NOT_STARTED);
  return new Promise((resolve, reject) => {
    const posixGroup = process.platform !== "win32";
    opts.work?.starting();
    const child = spawn(file, args, { env: opts.env, stdio: [opts.input ? "pipe" : "ignore", "pipe", "pipe"], detached: posixGroup, windowsHide: true, windowsVerbatimArguments: opts.verbatim === true });
    child.once("error", error => {
      if (child.pid !== undefined) {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(grace); clearInterval(watch); opts.signal?.removeEventListener("abort", cancel);
      }
      reject(error);
    });
    if (child.pid === undefined) return;
    opts.work?.started(child.pid);
    const tail: string[] = [];
    // The stop's cause: the first time limit, cancel or lost caller, fixed when it comes.
    let stoppedBy: "time-limit" | "cancel" | "caller-gone" | undefined;
    let exited = false, killed = false, settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number | null = null;
    let partial = "";
    let blockedFolder: string | undefined;
    const take = (chunk: Buffer) => {
      const parts = (partial + chunk.toString("utf8")).split(/\r\n|\r|\n/);
      partial = parts.pop() ?? "";
      if (partial.length > 4096) { parts.push(partial); partial = ""; }
      for (const part of parts) {
        const line = shownLine(part);
        if (!line) continue;
        const plain = stripVTControlCharacters(part).trim();
        if (plain.length <= 4096 && plain.startsWith(codexReplaceBlocked)) blockedFolder = plain.slice(codexReplaceBlocked.length).trim();
        tail.push(line); if (tail.length > 40) tail.shift();
        if (opts.approval) {
          const url = opts.approval.url(part);
          if (url) opts.emit?.(url);
          else if (opts.approval.local && !/https:\/\//i.test(plain)) opts.emit?.(line);
        } else opts.emit?.(line);
      }
    };
    child.stdout!.on("data", take); child.stderr!.on("data", take);
    if (opts.input) opts.input.pipe(child.stdin!).on("error", () => undefined);
    // The first stop fixes its cause. Before Cotal has seen the child's exit, it kills the child at once; after, it sends no
    // signal. Once a stop has come and the child has exited, in either order, the run settles when its output closes, or
    // OUTPUT_GRACE_MS later with what it has read: a process the child started can keep the output open for as long as it runs.
    // The grace path settles through setImmediate, so at least one poll runs after the timer.
    const armGrace = () => { grace ??= setTimeout(() => setImmediate(() => settle(exitCode)), OUTPUT_GRACE_MS); };
    const stop = (cause: NonNullable<typeof stoppedBy>) => {
      if (stoppedBy || settled) return;
      stoppedBy = cause;
      if (exited) { armGrace(); return; }
      killed = true; kill();
    };
    const kill = () => {
      try {
        if (posixGroup && child.pid) process.kill(-child.pid, "SIGKILL");
        else if (child.pid && systemRoot()) spawn(win32.join(systemRoot()!, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
        else child.kill("SIGKILL");
      } catch { /* already ended */ }
    };
    const timer = setTimeout(() => stop("time-limit"), opts.timeoutMs);
    // Before Cotal has seen the login's own exit, a cancel kills as the time limit does: the login's process group on Linux and
    // macOS; on Windows it starts `taskkill /T /F` on the login's process tree and does not wait for it, or, when SystemRoot is
    // unset, kills only the login's own process. The run then settles by the rule above: when the output closes after the
    // login's exit, or OUTPUT_GRACE_MS after it. Once Cotal has seen that exit, a cancel, like the time limit, signals nothing,
    // and the run settles with the login's own exit.
    const cancel = () => stop("cancel");
    // The app waits on this bridge. When the app is gone, nothing waits on the installer or sign-in either, so it stops instead
    // of outliving the app, as the time limit and a cancel stop it: before Cotal has seen the child's own exit by killing its
    // group, and after that by settling with that exit, as above, while the child's output is left open and read.
    const caller = process.ppid;
    const watch = setInterval(() => { try { process.kill(caller, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") stop("caller-gone"); } }, 2_000);
    // Settles once. The tail is copied, so a line read later does not change what the caller holds, and the line handler is
    // detached, so a later line is neither kept nor emitted. The read ends stay open, read and dropped, and do not keep the
    // process alive.
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(grace); clearInterval(watch); opts.signal?.removeEventListener("abort", cancel);
      if (partial.trim()) take(Buffer.from("\n"));
      // A piped stdout or stderr is a net.Socket (lib/internal/child_process.js createSocket), which has unref().
      for (const stream of [child.stdout, child.stderr] as Socket[]) { stream.off("data", take); stream.on("data", () => undefined); stream.unref(); }
      const stopped = killed && stoppedBy !== undefined;
      resolve({ code, timedOut: stopped && stoppedBy === "time-limit", cancelled: stopped && stoppedBy === "cancel" && code !== 0, tail: [...tail], blockedFolder });
    };
    child.once("exit", code => { exited = true; exitCode = code; if (stoppedBy) armGrace(); });
    child.once("close", code => settle(code));
    opts.signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** Run an executable found on `path`, through cmd.exe when Windows finds a batch shim. */
function runFound(command: string, args: readonly string[], path: string, timeoutMs: number, emit?: Emit, approval?: ApprovalOutput, signal?: AbortSignal, work?: ChangeWork): Promise<Ran> {
  const env = { ...process.env, PATH: path };
  const spec = cmdSpawnSpec(process.platform === "win32" ? command : resolveOnPath(command, env) ?? command, args, env);
  return run(spec.file, spec.args, { env, timeoutMs, verbatim: spec.windowsVerbatimArguments, ...(emit ? { emit } : {}), ...(approval ? { approval } : {}), ...(signal ? { signal } : {}), work });
}

async function versionOf(command: string, path: string, timeoutMs = 10_000): Promise<string | undefined> {
  try {
    const ran = await runFound(command, ["--version"], path, timeoutMs);
    return !ran.timedOut && ran.code === 0 ? /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(ran.tail.join(" "))?.[0] : undefined;
  } catch { return undefined; }
}

async function accountOf(app: Declared, path: string, copy: DesktopAppCopy): Promise<AccountReading> {
  const status = app.install?.signIn?.status;
  try { return status ? await statusReading(status, programOf(app, status[0]!, copy), path) : { reading: "unknown" }; }
  catch { return { reading: "unknown" }; }
}

/** Whether the harness says it is signed in: true, or false only on the signed-out reading its status command is known to give,
 *  and undefined for anything else, including a command that could not run or did not finish. */
async function signedIn(app: Declared, path: string, copy: DesktopAppCopy): Promise<boolean | undefined> {
  const { reading } = await accountOf(app, path, copy);
  return reading === "in" ? true : reading === "out" ? false : undefined;
}

async function setupProvider(ref: ExtensionRef): Promise<ConnectorSetupProvider> {
  const loaded = registry.all().find(ext => ext.kind === ref.kind && ext.name === ref.name);
  return (loaded ?? await materializeFromManifest<ConnectorSetupProvider>(ref)) as ConnectorSetupProvider;
}

/** The provider's own words and status rows. Reading them never runs the setup. A provider that cannot be read leaves no rows. */
async function chatsOf(app: Declared, resolvedPath: string): Promise<AgentApp["chats"]> {
  if (!app.setup) return undefined;
  try {
    const provider = await setupProvider(app.setup);
    const action = provider.connector;
    if (!action) return undefined;
    let rows: readonly ConnectorStatusRow[] | undefined;
    try { rows = provider.status?.({ version: cliVersion(), skillsRemedy: "run Set up chats", resolvedPath }); } catch { rows = undefined; }
    // The action is offered only where running it would not be refused for this provider's own platform or readiness limit.
    let available = false;
    try { available = setupProviderAvailable(provider, resolvedPath); } catch { available = false; }
    return { title: action.title, explain: action.explain, ...(rows ? { rows } : {}), ...(available ? { setup: true as const } : {}) };
  } catch { return { title: "Set up chats" }; }
}

/** What the connector itself says is in the way of its agents here. Its package is loaded by now where it has a setup for the person's
 *  own chats, and Cotal has set up its connectors, which it does for the first space. It is not loaded for this alone. On Windows a Codex
 *  sign-in says nothing about its agents without that check, so the row says why it wasn't made. A command comes only from Cotal's own
 *  connectors: the person is told to run it as an administrator. */
async function obstacleOf(app: Declared, signed: boolean | undefined, found: { resolvedBinaries: Record<string, string>; resolvedPath: string }): Promise<LaunchObstacle | undefined> {
  const unchecked = system === "win32" && app.pkg === OFFICIAL_CONNECTORS.codex && signed !== false
    ? { reason: existsSync(extensionsManifestPath()) ? "Cotal couldn't check whether Windows lets Codex agents use your sign-in. The next agent you start shows it."
      : "Once you connect a space, Cotal checks whether Windows lets Codex agents use your sign-in." } : undefined;
  const connector = registry.all().find(ext => ext.kind === "connector" && ext.name === app.name) as Connector | undefined;
  if (!connector?.launchObstacle) return unchecked;
  try {
    const says = await connector.launchObstacle(found), reason = typeof says?.reason === "string" ? says.reason.trim() : "";
    if (!says || !reason) return undefined;
    const command = Object.hasOwn(OFFICIAL_CONNECTORS, app.name) && OFFICIAL_CONNECTORS[app.name] === app.pkg ? says.command : undefined;
    return { reason, ...(says.setting === "windows-developer-mode" ? { setting: says.setting } : {}), ...(command ? { command } : {}) };
  } catch { return unchecked; }
}

/** `copy` is looked for once, so the version and the sign-in are those of one program. A caller that must not count it passes none. */
async function row(app: Declared, path: string, { verifiedCodexVersion, copy = appCopy(app, path), paths }: { verifiedCodexVersion?: string; copy?: DesktopAppCopy; paths?: DaemonPaths } = {}): Promise<AgentApp> {
  const env = { ...process.env, PATH: path };
  const selected = codexSelection(app, app.requires[0]!);
  const missing = app.requires.filter(command => !resolveOnPath(programOf(app, command, copy), env));
  const installer = installerHere(app);
  const pending = !selected?.updated && canReplaceCodex(app, installer) && win32.isAbsolute(process.env.LOCALAPPDATA ?? "")
    ? pendingCodexReplacement(folder(installer.binDir)) : undefined;
  const needs = installer?.needs?.filter(command => !resolveOnPath(command, env));
  const unmanaged = unmanagedLimit(app), own = await ownSignIns(homeCotalDir(), app.name).catch(() => ({ list: [], unread: [] }));
  const base = {
    ...(own.list.length ? { ownSignIns: own.list } : {}), ...(own.unread.length ? { unreadSignIns: own.unread } : {}),
    ...(unmanaged ? { unmanaged } : {}),
    name: app.name, title: app.install?.title ?? app.name, ...(app.install ? { maker: app.install.maker } : {}),
    ...(selected?.updated ? { selectedByUpdate: true as const } : {}),
    ...(pending ? { pendingCodexUpdate: pending.folder } : {}),
    ...(installer ? { install: { source: new URL(installer.script).host, ...(needs?.length ? { needs } : {}) } } : {}),
    ...(app.install?.signIn ? { signIn: true as const } : {}),
    ...(Object.hasOwn(OFFICIAL_CONNECTORS, app.name) && OFFICIAL_CONNECTORS[app.name] === app.pkg ? {} : { package: app.pkg }),
  };
  if (missing.length) return { ...base, state: "missing", missing, ...(copy.unread ? { unread: copy.unread, desktopApp: copy.desktop?.app } : {}) };
  const [version, signed] = await Promise.all([
    selected?.updated && verifiedCodexVersion ? verifiedCodexVersion : versionOf(programOf(app, app.requires[0]!, copy), path),
    signedIn(app, path, copy),
  ]);
  const programs = app.requires.flatMap(name => { const file = resolveOnPath(programOf(app, name, copy), env); return file ? [[name, file]] : []; });
  const chats = await chatsOf(app, path), obstacle = await obstacleOf(app, signed, { resolvedBinaries: Object.fromEntries(programs), resolvedPath: path });
  const signOut = !!signOutTarget(app, path, copy);
  const primary = app.requires[0]!;
  const program = paths && !copy.desktop ? resolveOnPath(programOf(app, primary, copy), env) : undefined;
  const offers = paths && program && !desktopAppOf(primary, program) ? maintenanceOffers(app, paths, version, program) : {};
  if (unmanaged) delete offers.update;
  return { ...base, ...offers, ...(signOut ? { signOut: true as const } : {}), ...(copy.executable ? { desktopApp: copy.desktop?.app } : {}), ...(version ? { version } : {}), ...(chats ? { chats } : {}), ...(obstacle ? { obstacle } : {}), state: signed === true ? "signed-in" : signed === false ? "signed-out" : app.install?.signIn?.status ? "auth-unknown" : "installed" };
}

function canReplaceCodex(app: Declared, installer: HarnessInstaller | undefined): installer is HarnessInstaller {
  return system === "win32" && app.name === "codex" && app.pkg === OFFICIAL_CONNECTORS.codex
    && installer?.script === codexWindowsInstaller && installer.binDir === "%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin";
}

function pendingCodexReplacement(folder: string) {
  const alternate = alternateCodexIdentity();
  if (alternate) return alternate;
  const root = readCodexReplacementJournal(folder);
  if (!root) return;
  const identity = codexReplacementIdentity(folder, root);
  if (identity) return { folder, identity };
}

/** Read only the official harness executables. Never run a sign-in, setup or chat probe here. */
export async function agentAppVersions(checkTarget: () => void): Promise<import("./protocol.js").AgentAppVersions> {
  const path = await accountPath();
  checkTarget();
  const apps = declaredApps().filter(app => Object.hasOwn(OFFICIAL_CONNECTORS, app.name) && OFFICIAL_CONNECTORS[app.name] === app.pkg);
  if (new Set(apps.map(app => app.name)).size !== apps.length) throw new Error("Ambiguous application inventory");
  return { apps: await Promise.all(apps.map(async app => {
    const { name } = app;
    // Hermes is provisioned at launch. Its required binary is uv, whose version says nothing about Hermes.
    if (name === "hermes" || app.requires[0] !== name) return { name, state: "unreported" as const };
    const executable = resolveOnPath(desktopAppBinary(app, name), { ...process.env, PATH: path });
    if (!executable) {
      // The Manager runs the desktop app's copy, or refuses it because it remembers an installed command that is gone. This look can't tell.
      const copy = appCopy(app, path);
      return { name, state: copy.executable || copy.unread ? "unreported" as const : "missing" as const };
    }
    const version = await installedVersion(name, executable, path);
    return version ? { name, state: "installed" as const, version } : { name, state: "unreported" as const };
  })) };
}

/** Every agent application and where it stands on this account. */
export async function agentApps(paths?: DaemonPaths): Promise<AgentApp[]> {
  const path = await accountPath();
  return await Promise.all(declaredApps().map(app => row(app, path, { paths })));
}

function userHome(home?: string): string {
  return home ?? (process.env.HOME || homedir());
}

/** `~/` and `%NAME%\` in a declared folder, made absolute for this account. */
function folder(binDir: string, home = userHome()): string {
  if (binDir.startsWith("~/")) return posix.join(home, ...binDir.slice(2).split("/"));
  const match = /^%([A-Z]+)%\\(.+)$/.exec(binDir);
  const base = match ? process.env[match[1]!] : undefined;
  if (!base || !win32.isAbsolute(base)) throw new CommandFailure("refused", "UNSUPPORTED", `the folder ${binDir} cannot be found on this account`);
  return win32.join(base, match![2]!);
}

function validPosixBinDir(binDir: unknown): binDir is string {
  return typeof binDir === "string" && /^~((?:\/[A-Za-z0-9._-]+)+)$/.test(binDir)
    && !binDir.slice(2).split("/").some(part => part === "." || part === "..");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface ShippedInstallers {
  readonly installers: Record<string, Partial<Record<"darwin" | "linux", string>>>;
  readonly apps?: readonly Declared[];
}

function shippedInstallers(): ShippedInstallers | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const parent = dirname(here);
  const binRoot = basename(parent) === "dist" ? dirname(parent) : parent;
  const file = join(binRoot, "dist", "daemon", "seeded-installers.json");
  const corrupt = (cause?: unknown) => new CommandFailure(
    "refused", "DEPENDENCY_UNAVAILABLE",
    `the seeded connector installer list at ${file} is corrupt or unreadable. Reinstall Cotal and run the command again`,
    { remedy: "reinstall this Cotal installation and run the command again", ...(cause === undefined ? {} : { cause }) },
  );
  let data: unknown;
  try {
    // lstat distinguishes a missing packaged file from a broken link.
    if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
    if (!statSync(file).isFile()) throw new Error("not a regular file");
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) { throw corrupt(error); }
  if (!isRecord(data) || data.v !== 1 || !isRecord(data.installers)) throw corrupt();
  const entries = Object.values(data.installers);
  if (!entries.length || entries.some(entry => !isRecord(entry) || Object.entries(entry)
    .some(([os, dir]) => (os !== "linux" && os !== "darwin") || !validPosixBinDir(dir)))) throw corrupt();
  return { installers: data.installers as ShippedInstallers["installers"], ...(data.apps === undefined ? {} : { apps: data.apps as readonly Declared[] }) };
}

/** The absolute per-user installer folders declared by this OS's seeded and installed connectors. */
export function serviceAgentAppBinDirs(os: "darwin" | "linux", home = userHome()): string[] {
  const dirs: string[] = [];
  for (const installer of Object.values(shippedInstallers()?.installers ?? {})) {
    const binDir = installer[os];
    if (binDir) dirs.push(folder(binDir, home));
  }
  try {
    for (const app of declaredApps()) {
      const binDir = app.install?.installers[os]?.binDir;
      if (validPosixBinDir(binDir)) dirs.push(folder(binDir, home));
    }
  } catch { /* fall back to shipped declarations */ }
  return [...new Set(dirs.filter(dir => dir.startsWith("/") && dir.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(dir)))];
}

/** Run the maker's installer: on macOS and Linux its script is downloaded with curl and piped to the
 *  shell the maker names, as its instructions say; on Windows PowerShell downloads and runs it.
 *  If curl does not start, refuse the download without starting the shell. If the shell does not start,
 *  stop the curl that was going to feed it.
 *  The installer runs with the PATH the account has once the app adds its folder (prepended on macOS
 *  and Linux as the startup line does, appended on Windows as the user PATH is), so an installer
 *  that checks the PATH it runs with does not stop to ask about it with no terminal. One that reads
 *  the stored user PATH (Codex on Windows) still adds its folder there itself.
 *  curl and the shell are still found on the account's own PATH.
 *  `signal` ends the installer and its download at once. */
async function runInstaller(installer: HarnessInstaller, path: string, { emit, replacement, alternate, signal, work }: { emit?: Emit; replacement?: Emit; alternate?: string; signal?: AbortSignal; work?: ChangeWork } = {}): Promise<Ran> {
  if (signal?.aborted) return NOT_STARTED;
  const env = { ...process.env, PATH: path, ...installer.env };
  const dir = folder(installer.binDir);
  const installerEnv = { ...env, PATH: process.platform === "win32" ? `${path.replace(/;+$/, "")};${dir}` : `${dir}:${path}` };
  const timeoutMs = installerTimeoutMs;
  if (process.platform === "win32") {
    const root = systemRoot();
    if (!root) throw new CommandFailure("refused", "UNSUPPORTED", "the Windows system directory is unavailable; no installer was run");
    const powershell = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // The desktop sidecar starts with a reduced environment; OpenAI's script checks $env:OS.
    const windowsEnv = { ...installerEnv, OS: "Windows_NT" };
    // Windows PowerShell finds its own commands without this. One inherited from PowerShell 7 hides some of them, such as Get-FileHash.
    for (const key of Object.keys(windowsEnv)) if (key.toUpperCase() === "PSMODULEPATH") delete (windowsEnv as NodeJS.ProcessEnv)[key];
    if (installer.script === codexWindowsInstaller) {
      const codexHome = process.env.CODEX_HOME?.trim();
      for (const key of Object.keys(windowsEnv)) if (key.toUpperCase() === "CODEX_HOME") delete (windowsEnv as NodeJS.ProcessEnv)[key];
      if (codexHome && win32.isAbsolute(codexHome)) Object.assign(windowsEnv, { CODEX_HOME: codexHome });
    }
    // A script that stops by throwing leaves its own sentence as the last line, not a PowerShell error record.
    const fetch = installer.script === codexWindowsInstaller
      ? `try { $installer = irm '${installer.script}' -ErrorAction Stop } catch { throw "Could not download OpenAI’s Codex installer: $($_.Exception.Message)" }; $installer | iex`
      : `irm '${installer.script}' | iex`;
    // Windows PowerShell redraws its progress bar for every block it downloads. Nobody sees it here, and it slows a large download many times over.
    const command = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { ${fetch} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    if (replacement) {
      // ConPTY builds its environment block from these entries verbatim, including differently cased Path keys.
      const replaceEnv = Object.fromEntries(Object.entries(windowsEnv).filter(([key]) => key === "PATH" || key.toUpperCase() !== "PATH"));
      Object.assign(replaceEnv, { CODEX_NON_INTERACTIVE: "0", CODEX_INSTALL_DIR: dir, CODEX_INSTALL_DAEMON_ONLY: "0", CODEX_INSTALL_DEFER_SELECTION: "0" });
      return await replaceStandaloneCodex(powershell, win32.join(root, "System32", "taskkill.exe"), command, dir, replaceEnv, timeoutMs, replacement, shownLine, signal);
    }
    if (alternate) Object.assign(windowsEnv, { CODEX_NON_INTERACTIVE: "1", CODEX_INSTALL_DIR: alternate, CODEX_INSTALL_DAEMON_ONLY: "0", CODEX_INSTALL_DEFER_SELECTION: "0" });
    return await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { env: windowsEnv, timeoutMs, signal, work, ...(emit ? { emit } : {}) });
  }
  const curl = resolveOnPath("curl", env);
  const shell = resolveOnPath(installer.shell ?? "sh", env);
  if (!curl || !shell) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${!curl ? "curl" : installer.shell} is not on this account's PATH, and the installer needs it`);
  const download = spawn(curl, ["-fsSL", "--proto", "=https", "--tlsv1.2", installer.script], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const downloaded = new Promise<number | null>(resolve => {
    download.once("error", () => resolve(-1));
    if (download.pid !== undefined) download.once("close", resolve);
  });
  if (download.pid === undefined) {
    await downloaded;
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the installer could not be downloaded from ${installer.script}`);
  }
  let downloadError = "";
  download.stderr.on("data", (chunk: Buffer) => { downloadError = shownLine(chunk.toString("utf8")) || downloadError; });
  const waitForDownload = async () => {
    const timer = new AbortController();
    try { return await Promise.race([downloaded, delay(OUTPUT_GRACE_MS, undefined, { signal: timer.signal })]); }
    finally { timer.abort(); }
  };
  let code: number | null | undefined;
  let ran: Ran | undefined;
  let sent = false;
  try {
    ran = await run(shell, [], { env: installerEnv, timeoutMs, signal, work, ...(emit ? { emit } : {}), input: download.stdout });
    // The shell reads the end of its script only after curl's output has ended. A shell that ended before that ended by itself.
    sent = download.stdout.readableEnded;
  } finally {
    // Curl runs outside the installer's process group, so stopping the shell does not stop the download.
    if (ran === undefined || ran.cancelled) download.kill("SIGKILL");
    code = await waitForDownload();
    if (code === undefined && ran !== undefined) {
      download.kill("SIGKILL");
      code = await waitForDownload();
    }
    if (code === undefined) {
      download.stdout.destroy();
      download.stderr.destroy();
      download.unref();
    }
  }
  // The installer's own result stands when a stop or another signal ended it, or when it exited before curl's output ended.
  // Otherwise the download is refused unless curl exited 0. `code` is undefined when curl has not closed, which a process it
  // started can cause by keeping its error output open, so curl's own exit decides then.
  if (!ran.timedOut && !ran.cancelled && ran.code !== null && sent && (code ?? download.exitCode) !== 0) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the installer could not be downloaded from ${installer.script}${downloadError ? `: ${downloadError}` : ""}`);
  return ran;
}

/** The startup files the account's login shell reads, for the shells whose PATH grammar is known.
 *  A bash login shell reads the first of ~/.bash_profile, ~/.bash_login and ~/.profile, and a
 *  terminal's bash reads ~/.bashrc, so bash gets the line in both. A new ~/.profile is never shadowed
 *  by creating a ~/.bash_profile. */
function shellStartupFiles(): { files: string[]; line: (dir: string) => string } {
  const shell = basename(userInfo().shell ?? "");
  const home = homedir();
  const quoted = (dir: string) => dir.startsWith(`${home}/`) ? `"$HOME/${dir.slice(home.length + 1)}"` : `"${dir}"`;
  const exportLine = (dir: string) => `export PATH=${quoted(dir).slice(0, -1)}:$PATH"`;
  if (shell === "zsh") return { files: [join(home, ".zshrc")], line: exportLine };
  if (shell === "bash") {
    const login = [".bash_profile", ".bash_login", ".profile"].map(name => join(home, name)).find(file => existsSync(file)) ?? join(home, ".profile");
    return { files: [login, join(home, ".bashrc")], line: exportLine };
  }
  if (shell === "fish") return { files: [join(home, ".config", "fish", "conf.d", "cotal-path.fish")], line: dir => `fish_add_path --global ${quoted(dir)}` };
  throw new CommandFailure("refused", "UNSUPPORTED", `Cotal cannot add a folder to PATH for the login shell ${shell || "(none)"}`, { remedy: "add the folder to PATH in your shell's startup file, then choose Check again" });
}

/** Put `dir` on this account's PATH the way the makers' instructions do: the user PATH on Windows,
 *  the login shell's startup files elsewhere. Returns where it wrote. */
async function addToAccountPath(dir: string): Promise<string> {
  if (process.platform === "win32") {
    const root = systemRoot();
    if (!root) throw new CommandFailure("refused", "UNSUPPORTED", "the Windows system directory is unavailable; PATH was not changed");
    // The folder travels in the environment and the script as -EncodedCommand, so nothing in either
    // passes through command-line quoting. The
    // value is read raw and written back with its own registry type, so %VAR% entries stay as they
    // are ([Environment]::SetEnvironmentVariable would expand them and store REG_SZ); running
    // programs are then told the environment changed, as that call would have done.
    const script = [
      windowsPowerShellModules("Utility"),
      "$d = $env:COTAL_ADD_PATH",
      "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
      "try {",
      "  $p = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
      "  $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }",
      "  $have = @($p -split ';' | Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\') })",
      "  $added = -not ($have -contains $d.TrimEnd('\\'))",
      "  if ($added) { $key.SetValue('Path', $(if ($p) { $p.TrimEnd(';') + ';' + $d } else { $d }), $kind) }",
      "} finally { $key.Close() }",
      "if ($added) {",
      "  Add-Type -Namespace Cotal -Name UserEnvironment -MemberDefinition '[DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'",
      "  $result = [UIntPtr]::Zero",
      "  [void][Cotal.UserEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)",
      "}",
    ].join("\n");
    const ran = await run(win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env: { ...process.env, COTAL_ADD_PATH: dir }, timeoutMs: 30_000 });
    if (ran.code !== 0) throw new CommandFailure("failed", "OPERATION_FAILED", `the user PATH could not be changed: ${ran.tail.at(-1) ?? `exit ${ran.code}`}`);
    return "your user PATH";
  }
  const startup = shellStartupFiles();
  const line = startup.line(dir);
  for (const file of startup.files) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.split(/\r?\n/).includes(line)) continue;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}\n# Added by Cotal so the agent applications it installs are found\n${line}\n`, { mode: 0o600 });
  }
  return startup.files.map(file => file.replace(`${homedir()}/`, "~/")).join(" and ");
}

/** Install one application with its maker's installer, then make sure this account's PATH finds it. */
async function installAgentApp(app: Declared, download: Emit, { emit, replace, signal, paths, work }: { emit?: Emit; replace?: true; signal?: AbortSignal; paths?: DaemonPaths; work?: ChangeWork } = {}) {
  const { name } = app;
  const installer = installerHere(app);
  const canReplace = canReplaceCodex(app, installer);
  if (replace && !canReplace) throw codexReplacementFailure("This installation of Cotal cannot replace the older Codex. Choose Check again.", "", "check-again");
  if (!app.install || !installer) throw new CommandFailure("refused", "UNSUPPORTED", `Cotal doesn't install ${app.install?.title ?? name} on this operating system`);
  if (canReplace) {
    const dir = folder(installer.binDir);
    const alternate = ownedAlternateWindowsCodexFolder();
    const savedVersion = alternate && verifiedCodexReplacementVersion(alternate);
    if (savedVersion) return { app: await row(app, await accountPath(), { verifiedCodexVersion: savedVersion }) };
    const resumed = pendingCodexReplacement(dir);
    if (resumed && (replace || resumed.folder === alternate)) return await finishCodexReplacement(app, resumed.folder, "", download, resumed.identity);
    if (alternate || mixedCodexFolder(dir)) return await installSeparateCodex(app, installer, download, signal);
  }
  if (replace) {
    const dir = folder(installer.binDir);
    const savedVersion = verifiedCodexReplacementVersion(dir);
    if (savedVersion) return { app: await row(app, await accountPath(), { verifiedCodexVersion: savedVersion }) };
    requireOlderCodexFolder(dir);
  }
  const before = await accountPath();
  const missingNeeds = installer.needs?.filter(command => !resolveOnPath(command, { ...process.env, PATH: before })) ?? [];
  if (missingNeeds.length) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the ${app.install.title} installer needs ${missingNeeds.join(" and ")} on PATH`, { native: { code: "INSTALLER_NEEDS", detail: missingNeeds.join(",") } });
  // Name what is downloaded: Hermes runs through uv, so its installer is uv's.
  const installs = app.requires.every(command => command === app.name) ? app.install.title : new Intl.ListFormat("en", { type: "conjunction" }).format(app.requires);
  stopIfCancelled(signal);
  download(shownLine(`Downloading the ${installs} installer from ${new URL(installer.script).host}`));
  const ran = await runInstaller(installer, before, { ...(replace ? { replacement: download } : { emit }), signal, work });
  if (ran.cancelled) throw cancelled(`You stopped the installation of ${app.install.title}.`);
  if (ran.timedOut) throw new CommandFailure("failed", "OPERATION_FAILED", `the ${app.install.title} installer did not finish within 15 minutes and was stopped`, { native: { code: "INSTALLER_FAILED", detail: ran.tail.join("\n") } });
  // On Windows the last line is the reason the script gave; elsewhere the output is in Details.
  const reason = process.platform === "win32" && ran.tail.length ? `: ${ran.tail.at(-1)}` : "";
  if (ran.code !== 0) {
    if (canReplace && ran.blockedFolder !== undefined) {
      const reported = ran.blockedFolder;
      if (reported.toLowerCase() !== folder(installer.binDir).toLowerCase()) {
        throw codexReplacementFailure("OpenAI’s installer found older Codex in a different folder. Choose Check again.", shownLine(`${codexReplaceBlocked} ${reported}`), "check-again");
      }
      requireOlderCodexFolder(reported);
      throw new CommandFailure("failed", "OPERATION_FAILED", "An older standalone Codex installation blocks setup.", { native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: reported } } });
    }
    throw new CommandFailure("failed", "OPERATION_FAILED", `the ${app.install.title} installer ${ran.code === null ? "was stopped before it finished" : `stopped with exit code ${ran.code}`}${reason}`, { native: { code: "INSTALLER_FAILED", detail: ran.tail.join("\n") } });
  }
  if (replace) {
    const dir = folder(installer.binDir);
    return await finishCodexReplacement(app, dir, ran.tail.join("\n"), download, ran.codexRoot ? codexReplacementIdentity(dir, ran.codexRoot) : undefined);
  }
  let path = await accountPath();
  let pathAdded: string | undefined;
  const unresolved = () => app.requires.filter(command => !resolveOnPath(command, { ...process.env, PATH: path }));
  if (unresolved().length) {
    const dir = folder(installer.binDir);
    const inFolder = unresolved().every(command => resolveOnPath(command, { ...process.env, PATH: dir }));
    if (!inFolder) throw new CommandFailure("failed", "OPERATION_FAILED", `the ${app.install.title} installer finished, but ${unresolved().join(" and ")} is not on PATH or in ${dir}`, { native: { code: "INSTALLER_FAILED", detail: ran.tail.join("\n") } });
    // Two installers can finish at the same moment, and each change of PATH reads it before it writes it.
    pathAdded = await (paths ? withPathChange(paths, () => addToAccountPath(dir)) : addToAccountPath(dir));
    emit?.(`Added ${dir} to PATH in ${pathAdded}`);
    path = await accountPath();
    if (unresolved().length) throw new CommandFailure("failed", "OPERATION_FAILED", `${app.install.title} is installed in ${dir} and Cotal added it to PATH in ${pathAdded}, but your login shell still does not find it`, { remedy: `add ${dir} to PATH in the startup file your login shell reads, then choose Check again` });
  }
  return { app: await row(app, path), ...(pathAdded ? { pathAdded } : {}) };
}

/** What a change that Cotal Cloud asked for would meet right now. It only reads: no sign-in, setup or chat probe runs. A copy that the
 *  change would replace or remove is named, so that its owner's yes counts for exactly that one. */
export async function lookAtAppForCloud({ name, action, precondition }: AppManagementStart, paths: DaemonPaths): Promise<AppLook> {
  const app = officialApp(name);
  if (!app || !system) return { refused: "not-available" };
  const installer = installerHere(app), declaration = action === "install" ? installer : app.install?.[action]?.[system];
  if (!declaration || action === "update" && unmanagedLimit(app)) return { refused: "not-available" };
  const path = await accountPath(), env = { ...process.env, PATH: path }, found = (command: string) => resolveOnPath(command, env);
  const primary = app.requires[0]!, program = found(desktopAppBinary(app, primary));
  const lacks = (needs: HarnessInstaller | undefined) => needs?.needs?.some(command => !found(command)) || system !== "win32" && (!found("curl") || !found(needs?.shell ?? "sh"));
  if (action === "install") {
    if (precondition.state !== "missing" || program) return { refused: "precondition-changed" };
    const copy = appCopy(app, path);
    if (copy.unread) return { refused: "state-unreadable" };
    if (copy.executable) return { refused: "precondition-changed" };
    const dir = folder(installer!.binDir);
    if (canReplaceCodex(app, installer) && (pendingCodexReplacement(dir) || mixedCodexFolder(dir))) return { refused: "not-available" };
    if (lacks(installer)) return { refused: "requirements-missing" };
    // The installer writes over a copy that is in its folder and that PATH doesn't find.
    const there = resolveOnPath(primary, { ...env, PATH: dir });
    return there ? { copy: appCopyIdentity(paths, name, there, undefined) } : {};
  }
  if (precondition.state !== "installed" || !program) return { refused: "precondition-changed" };
  for (const command of app.requires) {
    const file = found(desktopAppBinary(app, command)), owner = file && desktopAppOf(command, file, env);
    if (owner) return { refused: owner.unread === undefined ? "not-available" : "state-unreadable" };
  }
  const version = await installedVersion(name, program, path);
  if (!version) return { refused: "state-unreadable" };
  if (version !== precondition.version) return { refused: "precondition-changed" };
  if (action === "update") return (declaration as { kind: string }).kind === "installer" && lacks(installer) ? { refused: "requirements-missing" } : {};
  return maintenanceOffers(app, paths, version, program).remove ? { copy: appCopyIdentity(paths, name, program, version) } : { refused: "not-installed-by-cotal" };
}

/** Cotal's own connector of this name. Cotal Cloud can change no other app. */
function officialApp(name: string): Declared | undefined {
  const matches = declaredApps().filter(app => app.name === name), app = matches[0];
  return app && matches.length === 1 && Object.hasOwn(OFFICIAL_CONNECTORS, name) && OFFICIAL_CONNECTORS[name] === app.pkg ? app : undefined;
}

/** Whether a sign-in, an API key or a sign-out that Cotal Cloud asked for can begin, and for a sign-out what the app is signed in with. It asks
 *  the app for its state and changes nothing. */
export async function lookAtAccountForCloud({ name, action }: Pick<AppAccountStart, "name" | "action">): Promise<{ readonly refused?: AppAccountRefusal; readonly use?: AppUse }> {
  const app = officialApp(name);
  if (app && action === "set-key" && !keySignIn(app)) return { refused: "unsupported" };
  if (!app || !(action === "sign-in" ? deviceSignIn(app) : accountLogout(app))) return { refused: "not-available" };
  const path = await accountPath(), copy = appCopy(app, path);
  if (copy.unread) return { refused: "state-unreadable" };
  if (app.requires.some(command => !resolveOnPath(programOf(app, command, copy), { ...process.env, PATH: path }))) return { refused: "not-installed" };
  // A key that Cotal could not take out again is not set either.
  if (action !== "sign-in" && !signOutTarget(app, path, copy)) return { refused: "not-available" };
  const { reading, use } = await accountOf(app, path, copy);
  if (reading === "unknown") return { refused: "state-unreadable" };
  if (action === "sign-out") return reading === "out" ? { refused: "already-signed-out" } : { use };
  return reading === "in" ? { refused: signedInWith(use) } : {};
}

/** What the app itself says about its sign-in right now. */
export async function appAccount(name: string): Promise<AccountReading> {
  const app = officialApp(name);
  if (!app) return { reading: "unknown" };
  const path = await accountPath();
  return accountOf(app, path, appCopy(app, path));
}

/** Give this API key to the app's own sign-in, and say whether the app took it. Somebody can have signed in to the app on the computer itself, or
 *  the person can have taken it back, so both are looked at last. Nothing comes between that look and the app's start. */
export async function giveKeyToApp(name: string, key: string, work: ChangeWork, signal: AbortSignal): Promise<{ readonly refused: AppAccountRefusal } | { readonly took: boolean }> {
  const app = officialApp(name), entry = app && keySignIn(app);
  if (!app || !entry) return { refused: "not-available" };
  const path = await accountPath(), copy = appCopy(app, path), [command, ...args] = entry.argv, program = resolveOnPath(programOf(app, command!, copy), { ...process.env, PATH: path });
  if (!program) return { refused: "not-installed" };
  const { reading, use } = await accountOf(app, path, copy);
  if (reading !== "out") return { refused: reading === "in" ? signedInWith(use) : "state-unreadable" };
  if (signal.aborted) return { refused: "cancelled" };
  return { took: await giveAppKey(program, args, path, key, work) };
}

function mixedCodexFolder(dir: string): boolean {
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder?.isDirectory() || folder.isSymbolicLink()) return false;
  const known = new Set(["codex.exe", "rg.exe", "codex-command-runner.exe", "codex-windows-sandbox.exe", "codex-windows-sandbox-setup.exe"]);
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.some(entry => !entry.isFile() || !known.has(entry.name.toLowerCase()));
}

async function installSeparateCodex(app: Declared, installer: HarnessInstaller, progress: Emit, signal?: AbortSignal) {
  let dir: string;
  try { dir = reserveAlternateWindowsCodexFolder(); }
  catch (error) { throw separateCodexFailure(String(error), (error as NodeJS.ErrnoException).code === "ENOSPC"); }
  const path = await accountPath();
  progress("Downloading the Codex installer from chatgpt.com");
  progress("Installing Codex in its own folder, so your other files stay where they are.");
  let ran: Ran;
  try { ran = await runInstaller(installer, path, { alternate: dir, signal }); }
  catch (error) { throw separateCodexFailure(String(error), (error as NodeJS.ErrnoException).code === "ENOSPC"); }
  if (ran.cancelled) throw cancelled("You stopped the installation of Codex.");
  if (ran.code !== 0 || ran.timedOut) throw separateCodexFailure(ran.tail.join("\n"), false, ran.timedOut);
  return await finishCodexReplacement(app, dir, ran.tail.join("\n"), progress, alternateCodexIdentity()?.identity);
}

function separateCodexFailure(detail: string, diskFull = false, stoppedUnconfirmed = false) {
  const reason = diskFull || /disk is full|not enough space|ENOSPC/i.test(detail) ? "There is not enough free disk space."
    : /could not download|download failed|connection.*(?:failed|closed|reset)|internet connection/i.test(detail) ? "The download failed." : "The installer stopped before finishing.";
  return codexReplacementFailure(`Cotal couldn't finish installing Codex. ${reason}`, detail, stoppedUnconfirmed ? "check-again" : undefined);
}

async function finishCodexReplacement(app: Declared, dir: string, detail: string, progress: Emit, identity: ReturnType<typeof codexReplacementIdentity>) {
  try {
    if (!identity) throw new Error("OpenAI’s standalone Codex executable was not found at the expected location");
    progress("Verifying the updated Codex executable…");
    const executable = win32.join(dir, "codex.exe");
    const path = await accountPath();
    const version = await versionOf(executable, path, 60_000);
    if (version !== identity.version) throw new Error("The new Codex did not report the expected version");
    try { saveCodexSelection(dir, version, identity); }
    catch (error) {
      throw codexReplacementFailure("Codex was verified, but Cotal couldn’t save the update. Try again to finish saving it.", shownLine(String(error)));
    }
    return { app: await row(app, path, { verifiedCodexVersion: version }) };
  } catch (error) {
    if (error instanceof CommandFailure && error.native?.code === "CODEX_REPLACE_FAILED") throw error;
    throw codexReplacementFailure("Codex was replaced, but Cotal couldn’t verify that Windows can find it.", `${detail}\n${shownLine(String(error))}`);
  }
}

/** The sentence for a sign-in a cancel stopped, on the service's reply and the bridge's alike. */
export const SIGN_IN_CANCELLED = "The sign-in was cancelled. Nothing was signed in.";
/** The sentence for a sign-in its time limit stopped, on both replies too. */
export const SIGN_IN_TIMED_OUT = "The sign-in wasn’t finished within 10 minutes, so Cotal stopped it.";

/** The app's own sign-in that a person approves on another device. Cotal checks the address and the code of exactly this one. */
function deviceSignIn(app: Declared) {
  const elsewhere = app.install?.signIn?.elsewhere;
  return app.name === "codex" && app.pkg === OFFICIAL_CONNECTORS.codex && elsewhere?.kind === "device-code" ? elsewhere : undefined;
}

/** The app's own sign-in that takes an API key on its standard input. */
function keySignIn(app: Declared) {
  const key = app.install?.signIn?.key;
  return key?.kind === "stdin" ? key : undefined;
}

async function signInAgentAppElsewhere(name: string, attempt: SignInAttempt | undefined, approve: ((approval: AgentAppApproval) => void) | undefined, work?: ChangeWork): Promise<AgentApp> {
  const app = declaredApps().find(candidate => candidate.name === name);
  const declaration = app && deviceSignIn(app);
  if (!app || !declaration || !attempt || !approve)
    throw new ElsewhereSignInFailure("refused", "UNSUPPORTED", "This agent app does not support signing in on another device through the background service.");
  const path = await accountPath(), copy = appCopy(app, path);
  if (copy.unread && !attempt.signal.aborted) throw new ElsewhereSignInFailure("refused", "DEPENDENCY_UNAVAILABLE", `Cotal can't tell whether Codex is installed: ${copy.unread}`);
  const [command, ...args] = declaration.argv;
  if (!(await signInCodexElsewhere(programOf(app, command!, copy), args, path, attempt, approve, work))) {
    attempt.stoppedByCancel();
    throw new CommandFailure("refused", "USAGE_INVALID", SIGN_IN_CANCELLED, { native: { code: "CANCELLED" } });
  }
  const fresh = await row(app, path);
  if (fresh.state !== "signed-in") throw new ElsewhereSignInFailure("failed", "OPERATION_FAILED", "Codex did not report that it was signed in. Try signing in again.");
  return fresh;
}

/** Start the harness's own browser sign-in and wait for it to finish, then check it. Through the service, `attempt` names this
 *  sign-in for `agent-app-sign-in-cancel`. A cancel that comes before Cotal has seen the login's exit kills the login, as
 *  run() kills it, and the sign-in refuses as cancelled once run() settles after the login's exit, unless it exited with code
 *  0, or at once if the login had not started. A login its time limit stopped first fails as timed out. A login whose exit
 *  Cotal saw before a cancel or its time limit ends on its own exit code. With neither, the sign-in ends once the login has
 *  exited and closed its output. A failed spawn instead passes through Node's error. */
async function signInAgentApp(name: string, emit: Emit, service: boolean, attempt?: SignInAttempt, signal = attempt?.signal): Promise<AgentApp> {
  const app = declared(name);
  const login = app.install?.signIn?.login;
  if (!login) throw new CommandFailure("refused", "UNSUPPORTED", `${app.install?.title ?? name} has no sign-in the app can start`);
  const path = await accountPath(), copy = appCopy(app, path);
  if (copy.unread && !signal?.aborted) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `Cotal can't tell whether ${app.install!.title} is installed: ${copy.unread}`);
  const ran = signal?.aborted ? undefined : await runFound(programOf(app, login[0]!, copy), login.slice(1), path,
    AGENT_APP_SIGN_IN_TIMEOUT_MS, emit, { url: line => daemonAppApproval(name, line), local: !service }, signal);
  if (!ran || ran.cancelled) {
    attempt?.stoppedByCancel();
    throw new CommandFailure("refused", "USAGE_INVALID", SIGN_IN_CANCELLED, { native: { code: "CANCELLED" } });
  }
  if (ran.timedOut) throw new CommandFailure("failed", "OPERATION_FAILED", SIGN_IN_TIMED_OUT, { native: { code: "TIMED_OUT", detail: ran.tail.join("\n") } });
  if (ran.code !== 0) throw new CommandFailure("failed", "OPERATION_FAILED", `${app.install!.title} sign-in stopped with exit code ${ran.code}`, { native: { code: "SIGN_IN_FAILED", detail: ran.tail.join("\n") } });
  // The app may have got a new copy, or a command was installed, while the person signed in.
  return await row(app, path);
}

/** Fixed maker commands for the stock standalone copies whose status Cotal can interpret. */
function accountLogout(app: Declared): readonly string[] | undefined {
  if (app.name === "claude" && app.pkg === OFFICIAL_CONNECTORS.claude && app.install?.signIn?.status.join(" ") === "claude auth status") return ["auth", "logout"];
  if (app.name === "codex" && app.pkg === OFFICIAL_CONNECTORS.codex && app.install?.signIn?.status.join(" ") === "codex login status") return ["logout"];
}

/** The copy of an app that Cotal can sign out, and how. A maker's desktop app keeps its own sign-in. */
function signOutTarget(app: Declared, path: string, copy: DesktopAppCopy) {
  const argv = accountLogout(app), status = app.install?.signIn?.status, command = status?.[0];
  const program = command && resolveOnPath(programOf(app, command, copy), { ...process.env, PATH: path });
  return argv && status && command && program && !copy.desktop && !desktopAppOf(command, program) ? { argv, status, program } : undefined;
}

async function signOutAgentApp(req: AppSignOutRequest, progress: Emit, mutation?: AgentAppMutationContext): Promise<AgentAppResult> {
  const agents = mutation?.signOutAgents, signal = mutation?.signal;
  const app = declared(req.name), path = await accountPath(), copy = appCopy(app, path), target = signOutTarget(app, path, copy);
  if ("own" in req) {
    stopIfCancelled(signal);
    progress("Signing out…");
    await signOutOwnSignIn(app.name, req.own, { home: agents?.home ?? homeCotalDir(), path: async () => path, stop: agents?.stop });
    return { app: await row(app, path, { copy, paths: mutation?.paths }) };
  }
  if (!agents || !target) throw new CommandFailure("refused", "UNSUPPORTED", "Cotal can't sign out this copy of the agent app. Use its own sign-out.");
  const { argv, status, program } = target;
  const profileKey = req.name === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const profile = Object.entries(process.env).find(([key]) => process.platform === "win32" ? key.toUpperCase() === profileKey : key === profileKey)?.[1]?.trim();
  // The row reads Claude Code's own folder, and the agents would use this one. A sign-out has to mean the same sign-in as both.
  if (profile && req.name === "claude")
    throw new CommandFailure("refused", "UNSUPPORTED", "Cotal can't sign out Claude Code here, because CLAUDE_CONFIG_DIR names another folder for its sign-in. Nothing was changed. Sign out with claude auth logout in a terminal that has the same setting.");
  if (profile && !(process.platform === "win32" ? win32.isAbsolute(profile) && !/^[\\/](?![\\/])/.test(profile) : posix.isAbsolute(profile)))
    throw new CommandFailure("refused", "UNSUPPORTED", "Cotal can't confirm that this app uses the same profile here and in your terminal. Use its own sign-out.");
  let envSignIn = false;
  let logoutEnv = process.env;
  if (app.name === "claude") {
    try {
      const names = new Set(providerKeysFor(status).map(name => name.toUpperCase()));
      envSignIn = Object.entries(process.env).some(([key, value]) => names.has(key.toUpperCase()) &&
        /^(?:ANTHROPIC_.*(?:API_KEY|AUTH_TOKEN|IDENTITY_TOKEN(?:_FILE)?)|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_.*))$/i.test(key) && !!value?.trim() && value !== "0");
      logoutEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !names.has(key.toUpperCase())));
    } catch { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "Cotal couldn't confirm the Claude Code sign-in settings. Nothing was changed."); }
  }
  if ("stop" in req) {
    progress("Checking and stopping the affected agents…");
    await stopReviewedAppAgents(req, agents, signal);
    stopIfCancelled(signal);
    progress("Signing out on this computer…");
    // Cancel ends the wait, not the maker command once it has started. Its output stays private.
    const env = { ...logoutEnv, PATH: path };
    const spec = cmdSpawnSpec(program, argv, env);
    await run(spec.file, spec.args, { env, timeoutMs: 30_000, verbatim: spec.windowsVerbatimArguments, work: mutation?.work }).catch(() => undefined);
  } else stopIfCancelled(signal);
  progress("Checking sign-in and running agents…");
  const signedOut = async (codexHome?: string) => {
    try { return (await statusReading(status, program, path, codexHome)).reading === "out"; }
    catch { return false; }
  };
  const inventory = await readSignOutInventory(agents);
  // Once the maker's command ran, its result is told to the end. A look ends when nobody waits for it any more.
  const signOut = await appSignOutState(req.name, { rows: inventory.rows, home: agents.home, signedOut, envSignIn, ...("check" in req ? { signal } : {}) });
  const updated = await row(app, path, { copy, paths: mutation?.paths });
  const terminalOut = !signOut.remaining.includes("your terminal sign-in");
  const finalRows = await readSignOutInventory(agents);
  const final = appSignOutRunning(req.name, finalRows.rows, await ownSignInLives(agents.home, app.name));
  const state = updated.state === "missing" ? updated.state : terminalOut && updated.state !== "signed-in" ? "signed-out" : updated.state === "signed-out" ? "auth-unknown" : updated.state;
  const remaining = terminalOut && state === "signed-in" ? ["your terminal sign-in", ...signOut.remaining] : signOut.remaining;
  return { app: { ...updated, state }, signOut: { remaining, ...final, ...(finalRows.notice ? { inventoryNotice: finalRows.notice } : {}) } };
}

/** Run the connector's own personal setup once, then read the app again. A failure keeps the provider's message and remedy. */
async function setUpChats(name: string, space: string | undefined, emit: Emit, signal: AbortSignal | undefined): Promise<AgentApp> {
  const app = declared(name);
  if (!app.setup) throw new CommandFailure("refused", "UNSUPPORTED", `${app.install?.title ?? name} has no chat setup the app can run`);
  // The one resolution of the supplied space: the run below uses this entry and never looks the space up again.
  const entry = space === undefined ? undefined : findMesh(space);
  if (space !== undefined && !entry) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `this computer has no space named ${space}; chats were not set up`);
  const path = await accountPath();
  try {
    const provider = await setupProvider(app.setup);
    stopIfCancelled(signal);
    emit(`Setting up chats for ${app.install?.title ?? name}`);
    await runConnectorPersonalSetup(provider, entry, what => emit(shownLine(what)), path);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure("failed", "OPERATION_FAILED", shownLine(error instanceof Error ? error.message : String(error)));
  }
  return await row(app, path);
}

export type AgentAppRequest =
  | AppSignOutRequest
  | { readonly op: "agent-apps"; readonly refresh?: boolean }
  | { readonly op: "agent-app-install"; readonly name: string; readonly replace?: true }
  | { readonly op: "agent-app-update"; readonly name: string }
  | { readonly op: "agent-app-remove"; readonly name: string }
  | { readonly op: "agent-app-sign-in"; readonly name: string; readonly elsewhere?: true }
  | { readonly op: "agent-app-setup"; readonly name: string; readonly space?: string };
export type AppManagement = "service" | "local" | "other-copy" | "checking" | "foreground" | "unrecorded-service" | "no-user-services" | "version-conflict" | "older-service";
type ServiceRefresh = { readonly state: "refreshed" } | { readonly state: "pending"; readonly reason: "agents-running" | "apps-changing" | "generation-pending" | "unconfirmed" | "another-installation" };
export type AgentAppResult = ({ readonly apps: readonly AgentApp[]; readonly management: AppManagement }
  | { readonly app: AgentApp; readonly pathAdded?: string; readonly otherCopy?: true; readonly signOut?: AppSignOutResult }) & { readonly serviceRefresh?: ServiceRefresh; readonly serviceOwner?: { readonly kind: "app" | "cli" } };

/** Only the authenticated service tells the bridge what its running PATH does not yet find. */
export type ServiceAppResult = AgentAppResult & { readonly serviceAppPickup?: true; readonly serviceRefreshNeeded?: true; readonly serviceAppDirs?: readonly string[] };

export interface AgentAppMutationContext {
  readonly signOutAgents?: AppSignOutAgents;
  readonly paths: DaemonPaths;
  readonly runningAgents?: (app: string) => Promise<number | undefined>;
  /** The person stopped this change, or the request that asked for it went away. */
  readonly signal?: AbortSignal;
  readonly work?: ChangeWork;
}

/** The new daemon hop must not relay arbitrary child output. Keep only the two existing local
 * browser flows' known authorization addresses. Never accept a callback URL as an approval link. */
export function daemonAppApproval(name: string, line: string): string | undefined {
  const candidate = /https:\/\/[^\s"'<>]+/.exec(line)?.[0];
  if (!candidate || candidate.length > 4096) return undefined;
  try {
    const url = new URL(candidate);
    const claude = ["claude.ai", "platform.claude.com", "console.anthropic.com"];
    if (url.username || url.password || url.hash || url.port || url.pathname !== "/oauth/authorize") return undefined;
    if (!(name === "claude" && claude.includes(url.hostname)) && !(name === "codex" && url.hostname === "auth.openai.com")) return undefined;
    // Claude Code also prints a short address: one value with no name, which stands for the whole request.
    if (name === "claude" && url.hostname === "claude.ai" && /^\?z-[A-Za-z0-9_-]{43}$/.test(url.search)) return url.href;
    const keys = [...url.searchParams.keys()];
    if (keys.length !== new Set(keys).size || keys.some(key => ![
      "client_id", "redirect_uri", "response_type", "scope", "code_challenge", "code_challenge_method",
      "state", "code", "id_token_add_organizations", "codex_cli_simplified_flow", "originator",
    ].includes(key)) || (url.searchParams.has("code") && !(name === "claude" && url.searchParams.get("code") === "true"))) return undefined;
    if (url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256") return undefined;
    if (!["client_id", "state", "code_challenge"].every(key => /^[A-Za-z0-9._~-]{1,256}$/.test(url.searchParams.get(key) ?? ""))) return undefined;
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
    if (redirect.username || redirect.password || redirect.search || redirect.hash) return undefined;
    const loopback = redirect.protocol === "http:" && ["localhost", "127.0.0.1"].includes(redirect.hostname) && !!redirect.port;
    const expectedRedirect = name === "claude"
      ? (redirect.protocol === "https:" && !redirect.port && claude.includes(redirect.hostname) && redirect.pathname === "/oauth/code/callback") || (loopback && redirect.pathname === "/callback")
      : loopback && redirect.pathname === "/auth/callback";
    if (expectedRedirect) return url.href;
  } catch { /* not a browser approval URL */ }
  return undefined;
}

function serviceAppDirs(app: Declared, path: string): string[] {
  return app.requires.flatMap(command => {
    const binary = desktopAppBinary(app, command);
    if (resolveOnPath(binary)) return [];
    const executable = resolveOnPath(binary, { ...process.env, PATH: path });
    return executable ? [dirname(executable)] : [];
  });
}

function servicePickup(dirs: readonly string[]) {
  return dirs.length ? { serviceRefreshNeeded: true as const, serviceAppDirs: [...new Set(dirs)] } : {};
}

/** One host operation core. The bridge may refresh the service after the terminal reply. */
export async function agentAppRequest(req: AgentAppRequest, management: "service" | "local", progress: Emit, mutation?: AgentAppMutationContext,
  attempt?: SignInAttempt, approve?: (approval: AgentAppApproval) => void): Promise<ServiceAppResult> {
  if (req.op === "agent-apps") {
    if (management === "local") return { apps: await agentApps(), management };
    if (!req.refresh) return { apps: await agentApps(mutation?.paths), management, serviceAppPickup: true };
    const declared = declaredApps();
    const path = await accountPath();
    const apps = await Promise.all(declared.map(app => row(app, path, { paths: mutation?.paths })));
    const dirs = declared.flatMap((app, i) => apps[i]!.state === "missing" || apps[i]!.unmanaged ? [] : serviceAppDirs(app, path));
    return { apps, management, serviceAppPickup: true, ...servicePickup(dirs) };
  }
  if (req.op === "agent-app-sign-out") return signOutAgentApp(req, progress, mutation);
  if (req.op === "agent-app-sign-in") return { app: req.elsewhere
    ? await signInAgentAppElsewhere(req.name, attempt, approve, mutation?.work)
    : await signInAgentApp(req.name, progress, management === "service", attempt, attempt?.signal ?? mutation?.signal) };
  stopIfCancelled(mutation?.signal);
  if (req.op === "agent-app-setup") return { app: await setUpChats(req.name, req.space, progress, mutation?.signal) };
  if (req.op === "agent-app-update" || req.op === "agent-app-remove") {
    if (!mutation) throw new CommandFailure("refused", "UNSUPPORTED", "This agent app operation requires the background service.");
    const app = declared(req.name);
    // As with an install: nothing here can use the newer copy.
    if (req.op === "agent-app-update" && unmanagedLimit(app)) throw new CommandFailure("refused", "UNSUPPORTED", `Cotal doesn't update ${app.install?.title ?? app.name} on this operating system`);
    const path = await accountPath();
    for (const command of app.requires) {
      const program = resolveOnPath(desktopAppBinary(app, command), { ...process.env, PATH: path }), owner = program === undefined ? undefined : desktopAppOf(command, program), title = app.install?.title ?? app.name;
      if (owner) throw owner.unread === undefined
        ? new CommandFailure("refused", "UNSUPPORTED", `This copy of ${title} belongs to the ${owner.desktop.app} desktop app, which updates it itself. Cotal doesn't change it.`)
        : new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `Cotal can't tell whether this copy of ${title} belongs to the ${owner.desktop.app} desktop app, because a folder can't be read. Nothing was changed.`);
    }
    let started = false;
    const fresh = await maintainAgentApp(app, req.op === "agent-app-update" ? "update" : "remove", {
      paths: mutation.paths, path, signal: mutation.signal,
      program: resolveOnPath(desktopAppBinary(app, app.requires[0]!), { ...process.env, PATH: path }),
      run: (argv, runPath) => { started = true; return runFound(desktopAppBinary(app, argv[0]!), argv.slice(1), runPath, installerTimeoutMs, undefined, undefined, mutation.signal, mutation.work); },
      rerunInstaller: async (target, runPath) => {
        const installer = system ? target.install?.installers[system] : undefined;
        if (!installer) throw new CommandFailure("refused", "UNSUPPORTED", `${target.install?.title ?? target.name} has no installer for this operating system`);
        started = true;
        return runInstaller(installer, runPath, { ...(management === "local" ? { emit: progress } : {}), signal: mutation.signal, work: mutation.work });
      },
      fresh: async (_target, runPath, anyVersion) => {
        const current = await row(app, runPath, { copy: {} });
        if (!anyVersion && current.state !== "missing" && !current.version) throw new Error(started ? "installed version unavailable after change" : "installed version unavailable");
        return current;
      },
      runningAgents: mutation.runningAgents ?? (async () => undefined),
    });
    const { otherCopy, ...current } = fresh as AgentApp & { readonly otherCopy?: true };
    const primary = app.requires[0]!;
    const program = resolveOnPath(desktopAppBinary(app, primary), { ...process.env, PATH: path });
    return { app: { ...current, ...(current.state !== "missing" && program && !desktopAppOf(primary, program) ? maintenanceOffers(app, mutation.paths, current.version, program) : {}) }, ...(otherCopy ? { otherCopy } : {}) };
  }
  try {
    const replace = req.op === "agent-app-install" ? req.replace : undefined;
    const installed = await installAgentApp(declared(req.name), progress, { ...(management === "local" ? { emit: progress } : {}), replace, signal: mutation?.signal, paths: mutation?.paths, work: mutation?.work });
    if (!replace && mutation && installed.app.state !== "missing" && installed.app.version) recordAgentAppInstall(mutation.paths, req.name, installed.app.version);
    return installed;
  } catch (error) {
    if (isCommandFailure(error) && (management === "local" || mutation ||
        error.native?.code === "CODEX_REPLACE_REQUIRED" || error.native?.code === "CODEX_REPLACE_FAILED")) throw error;
    throw new CommandFailure("failed", "OPERATION_FAILED", "The agent app operation could not finish.");
  }
}
