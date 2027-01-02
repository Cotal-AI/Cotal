/** Removes the service's private copies of older versions of Cotal that nothing uses any more (./manager-runtime-worker.ts makes them).
 *
 *  A copy serves more than the service and its Managers. An agent renews its sign-in with the program in it for as long as it lives, and what a setup
 *  wrote for Claude Code and the other apps names the Node in it, so an open chat uses that path too. Everything that can't be read keeps the copies. */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { acquireLock, fileReplacer } from "@cotal-ai/core";
import { claimGlobalNpmUpdateLock, connectorSetHeld, readUpdateRecovery } from "@cotal-ai/workspace";
import { executionDescriptorPath, executionRecord, type ExecutionDescriptor } from "../cotal.js";
import { removeOwned } from "../execution-retire.js";
import { checkDir } from "./endpoint.js";
import { sourceEditFile } from "./install-source-edit.js";
import { retainedManagerNode } from "./manager-runtime-node.js";
import { namedKeys, runningPrograms, Stopped, type Programs } from "./running-programs.js";
import { servicePolicyRepairFile, serviceRepairFile } from "./service-repair.js";

const windows = process.platform === "win32";
/** Where Windows keeps them, a folder and a key are short, because its paths have a limit. */
const STORES = windows ? ["mr"] : ["daemon-runtimes", "app-manager-runtimes"];
const KEY = windows ? /^[a-f0-9]{24}$/ : /^[a-f0-9]{64}$/;
/** What a removal renames a copy to: first aside, from where it can still come back, then gone, which only gets deleted. */
const RENAMED = /^\.(aside|gone)-([a-f0-9]{24}|[a-f0-9]{64})$/;
/** An open chat goes on naming the copy after its Cotal tools have ended. */
const GRACE_MS = 7 * 86_400_000;
/** The clock can have been set while a chat was open. */
const SLACK_MS = 3_600_000;

export interface OldRuntimes {
  /** Cotal's home, whose service this is. */
  readonly home: string;
  /** The service's folder. */
  readonly state: string;
  /** The installed package. */
  readonly installed: string;
  /** The Node this service runs on. */
  readonly node?: string;
  /** This service's version, where the service runs from the installation and only its Managers from copies. */
  readonly version?: string;
  readonly now?: number;
  readonly programs?: (keys: readonly string[]) => Programs;
  readonly units?: () => readonly string[];
  readonly setups?: () => readonly string[];
}

export interface RuntimeCleanUp {
  readonly removed: readonly string[];
  readonly kept: readonly { readonly version: string; readonly reason: string }[];
  /** Why nothing was removed at all. */
  readonly stopped?: string;
}

const absent = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Every file below `folder` with one of these names. No link is followed. */
function filesNamed(folder: string, wanted: (file: string) => boolean): string[] {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }); }
  catch (error) { if (absent(error)) return []; throw new Stopped(`${folder} could not be read`); }
  return entries.flatMap(entry => entry.isDirectory() ? filesNamed(join(folder, entry.name), wanted) : wanted(entry.name) ? [join(folder, entry.name)] : []);
}

/** The files in which a setup by Cotal names a program of Cotal, where the service itself finds them when it renews them after an update. */
export function setupFiles(cotalHome: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const own = (variable: string, fallback: string) => (env[variable]?.trim() || fallback).replace(/^~(?=$|[/\\])/, home);
  const config = own("XDG_CONFIG_HOME", join(home, ".config")), claude = env.CLAUDE_CONFIG_DIR?.trim(), codex = own("CODEX_HOME", join(home, ".codex"));
  const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming"), claudeDesktop = process.platform === "darwin" ? join(home, "Library", "Application Support") : windows ? appData : config;
  const plugins = own("CLAUDE_CODE_PLUGIN_CACHE_DIR", join(claude || join(home, ".claude"), "plugins"));
  const folders = [...["claude-plugin", "codex-plugin", "opencode-plugin"].map(folder => join(cotalHome, folder)), ...[plugins, join(codex, "plugins")].map(folder => join(folder, "cache", "cotal-mesh"))];
  return [
    ...folders.flatMap(folder => filesNamed(folder, file => [".mcp.json", "hooks.json", "cli.json"].includes(file))),
    join(claude || home, ".claude.json"),
    join(claudeDesktop, "Claude", "claude_desktop_config.json"),
    join(codex, "config.toml"),
    join(own("HERMES_HOME", join(home, ".hermes")), "plugins", "cotal-connected", "setup.json"),
    join(own("PI_CODING_AGENT_DIR", join(home, ".pi", "agent")), "extensions", "cotal", "cli.json"),
    join(own("T3CODE_HOME", join(home, ".t3")), "userdata", "settings.json"),
    windows ? join(appData, "Zed", "settings.json") : join(process.platform === "darwin" ? join(home, ".config") : config, "zed", "settings.json"),
  ];
}

/** The start lines that the system has for this account's Cotal. systemd's are read where it saves and loads them. On macOS and Windows the service writes
 *  down what it has the system start, its own line beside it and a Manager's in the folder of its space. */
function unitFiles(home: string): string[] {
  const entries = (folder: string): string[] => {
    try { return readdirSync(folder).map(entry => join(folder, entry)); }
    catch (error) { if (absent(error)) return []; throw error; }
  };
  if (process.platform !== "linux") return [
    ...process.platform === "darwin" ? entries(join(homedir(), "Library", "LaunchAgents")).filter(file => basename(file).startsWith("ai.cotal.")) : [],
    ...entries(join(home, "daemon")).filter(folder => basename(folder).startsWith("space.")).flatMap(entries).filter(file => /\.(?:json|plist|xml)$/.test(file)),
  ];
  const loaded = `/run/user/${process.getuid!()}/systemd`;
  return [systemdUserUnitDirectory(), join(loaded, "transient"), join(loaded, "user")].flatMap(folder =>
    entries(folder).filter(file => basename(file).startsWith("cotal")).flatMap(file => file.endsWith(".d") ? filesNamed(file, () => true) : [file]));
}

function namedIn(files: readonly string[], keys: readonly string[], into: Set<string>): void {
  for (const file of files) {
    try { namedKeys(readFileSync(file, "utf8"), keys, into); }
    catch (error) { if (!absent(error)) throw new Stopped(`${file} could not be read`); }
  }
}

const LAUNCHER = /^(?:daemon|manager)-(?:[a-f0-9]{24}|[a-f0-9]{64})\.mjs$/;

/** One private copy of a version. */
export interface Copy {
  readonly store: string;
  readonly key: string;
  readonly path: string;
  readonly version: string | undefined;
  /** The installed programs that it was made for. */
  readonly entries: readonly string[];
  readonly made: number;
  /** When a service of its version last said that it runs. */
  readonly served: number;
}

/** Whether `path` is a folder that only this account can change. */
function ownFolder(path: string): boolean {
  const info = lstatSync(path);
  if (!info.isDirectory()) return false;
  if (!windows) return info.uid === process.getuid!();
  try { checkDir(path); return true; } catch { return false; }
}

function readCopy(home: string, store: string, key: string): Copy | undefined {
  const folder = join(home, "daemon", store), path = join(folder, key);
  if (!ownFolder(path)) return undefined;
  const entries = new Set<string>(), served = lstatSync(path).mtimeMs;
  let version: string | undefined, made = served;
  try {
    // Only on Linux does a copied file have a time of its own. Elsewhere the launcher written with it says when the copy was made, and without one it can be of any age.
    const launchers = readdirSync(path).filter(file => LAUNCHER.test(file)).map(file => join(path, file)), written = [...process.platform === "linux" ? [retainedManagerNode(path)] : [], ...launchers];
    made = written.length ? Math.min(made, ...written.map(file => lstatSync(file).mtimeMs)) : 0;
    let root = join(path, "runtime");
    for (const launcher of launchers) {
      const header = /\{value:Object\.freeze\(([^\n]+)\)\}\);\n/.exec(readFileSync(launcher, "utf8"));
      const identity = JSON.parse(header![1]!) as { logicalEntry: string; loadedEntry: string };
      entries.add(identity.logicalEntry);
      root = dirname(dirname(identity.loadedEntry));
    }
    const named: unknown = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    if (typeof named === "string" && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(named)) version = named;
  } catch { version = undefined; }
  return { store: folder, key, path, version, entries: [...entries], made, served };
}

/** The stores of this home that are there, checked as folders that only this account can use. */
function stores(home: string): string[] {
  return STORES.filter(store => {
    const folder = join(home, "daemon", store);
    if (!lstatSync(folder, { throwIfNoEntry: false })) return false;
    checkDir(folder);
    return true;
  });
}

const copies = (home: string): Copy[] => stores(home).flatMap(store => readdirSync(join(home, "daemon", store)).filter(key => KEY.test(key)).flatMap(key => readCopy(home, store, key) ?? []));

/** The installed version and the one that its update can go back to. For an installation by npm both come from the record that a way back uses: the
 *  package folder itself keeps the version of the first installation, and is the way back only while the record names no other. `back` says whether there
 *  is such a record. The app from a Linux package keeps none: a person goes back there by installing the older package. */
function selectedVersions(installed: string): { readonly versions: ReadonlySet<string>; readonly back: boolean } {
  try {
    const { version } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { version: string }, record = executionDescriptorPath(installed);
    if (existsSync(join(installed, "desktop-runtime.json")) || !lstatSync(record, { throwIfNoEntry: false })) return { versions: new Set([version]), back: false };
    const { generation, previous } = executionRecord(record) as ExecutionDescriptor;
    return { versions: new Set([generation.version, previous?.version ?? version]), back: true };
  } catch { throw new Stopped("the installed version, or the one that an update can go back to, could not be read"); }
}

/** Every copy with the reason why it stays, or none, by everything but the programs that run. */
function lookAtRecords(place: OldRuntimes): { readonly reasons: Map<Copy, string | undefined>; readonly replaced: (version: string) => number | undefined; readonly made: (version: string) => number } {
  const all = copies(place.home).sort((a, b) => a.made - b.made), keys = all.map(copy => copy.key), now = place.now ?? Date.now(), { versions: selected, back } = selectedVersions(place.installed), named = new Set<string>();
  namedIn((place.units ?? (() => unitFiles(place.home)))(), keys, named);
  // The service's own records beside it can name a copy that a repair or a move still needs.
  namedIn(readdirSync(place.state).filter(file => file.endsWith(".json")).map(file => join(place.state, file)), keys, named);
  namedIn((place.setups ?? (() => setupFiles(place.home)))(), keys, named);
  const spans = new Map<string, { made: number; served: number }>();
  for (const { version, made, served } of all) if (version !== undefined) {
    const span = spans.get(version);
    spans.set(version, { made: Math.min(made, span?.made ?? made), served: Math.max(served, span?.served ?? served) });
  }
  /** When a version was replaced: another one had come, and its own service didn't say any more that it runs. */
  const replaced = (version: string): number | undefined => {
    const { made, served } = spans.get(version)!, later = [...spans.values()].map(span => span.made).filter(at => at > made);
    return later.length ? Math.max(Math.min(...later), served) : undefined;
  };
  // Without a record of the version to go back to, the one that was replaced last stays.
  const before = back ? undefined : [...spans.keys()].filter(version => !selected.has(version)).map(version => [version, replaced(version) ?? Infinity] as const).sort((a, b) => b[1] - a[1])[0]?.[0];
  const own = dirname(place.node ?? process.execPath);
  const why = ({ path, key, version, entries }: Copy): string | undefined => {
    if (path === own) return "the background service runs it";
    if (version === undefined) return "its version could not be read";
    if ((entries.length ? entries : [join(place.installed, "dist", "cotal.js")]).some(entry => connectorSetHeld(entry, version))) return "a Manager or an agent started under it still runs, or its end could not be shown";
    if (named.has(key)) return "a start line or an app's setup names it";
    if (selected.has(version)) return "it is installed, or an update can go back to it";
    if (version === before) return "it is the version before";
    const end = replaced(version);
    if (end === undefined) return "no newer version has a copy yet";
    return now - end < GRACE_MS ? "it was replaced less than 7 days ago" : undefined;
  };
  return { reasons: new Map(all.map(copy => [copy, why(copy)])), replaced, made: version => spans.get(version)!.made };
}

const free = (reasons: ReadonlyMap<Copy, string | undefined>): Copy[] => [...reasons].filter(([, reason]) => reason === undefined).map(([copy]) => copy);

/** Why the programs that run keep each of these copies, or nothing. */
function lookAtPrograms(place: OldRuntimes, found: readonly Copy[], { replaced, made }: Pick<ReturnType<typeof lookAtRecords>, "replaced" | "made">): (copy: Copy) => string | undefined {
  const { used, chats, signIns = [], unread } = (place.programs ?? runningPrograms)(found.map(copy => copy.key));
  if (unread !== undefined) throw new Stopped(`the program ${unread} could not be looked at`);
  return ({ key, version }) => {
    if (used.has(key)) return "a program uses it";
    const end = replaced(version!)!;
    if (chats.some(at => at > made(version!) - SLACK_MS && at < end + SLACK_MS)) return "a chat from the time when it was installed is still open";
    if (signIns.some(at => at < end + SLACK_MS)) return "a sign-in to this computer from before it was replaced is still open";
    return undefined;
  };
}

/** Every copy with the reason why it stays, or none. This only reads. Reading what runs takes seconds on Windows, so it happens only for a copy that nothing else keeps. */
export function lookAtRuntimes(place: OldRuntimes): Map<Copy, string | undefined> {
  const { reasons, ...times } = lookAtRecords(place), found = free(reasons);
  if (found.length) {
    const why = lookAtPrograms(place, found, times);
    for (const copy of found) reasons.set(copy, why(copy));
  }
  return reasons;
}

/** Windows moves a folder while a program runs from it or has loaded a library of it, but it lets nobody write to such a file. */
function loaded(folder: string): boolean {
  if (!windows) return false;
  try { for (const file of filesNamed(folder, file => /\.(?:exe|dll|node)$/i.test(file))) closeSync(openSync(file, "r+")); return false; }
  catch { return true; }
}

/** What a removal that was cut off left: a copy that was only set aside comes back, unless it was made again. The rest goes into `trash`. */
function resume(home: string, trash: string[]): void {
  const faults: unknown[] = [];
  for (const store of stores(home)) {
    const folder = join(home, "daemon", store);
    for (const file of readdirSync(folder)) {
      const [, state, key] = RENAMED.exec(file) ?? [], path = join(folder, file);
      if (!key) continue;
      // One that can't be moved now doesn't keep the others from coming back.
      try {
        if (state === "gone") trash.push(path);
        else if (existsSync(join(folder, key))) trash.push(gone(folder, key));
        else move(path, join(folder, key));
      } catch (error) { faults.push(error); }
    }
  }
  if (faults.length) throw faults[0];
}

/** Windows can refuse a move for a moment, such as while a virus scanner reads a file. */
const move = (from: string, to: string): void => fileReplacer(2_000)(from, to);

function gone(folder: string, key: string): string {
  const path = join(folder, `.gone-${key}`);
  if (existsSync(path)) remove(path);
  move(join(folder, `.aside-${key}`), path);
  return path;
}

/** On Windows the folder above lets in nobody else, and a file can be held open for a moment. */
function remove(path: string): void {
  if (windows) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  else removeOwned(path);
}

/** Runs `work` under the lock that an installation, a repair and an update of the service hold too, and only while none of them is unfinished. */
function held(place: OldRuntimes, work: () => void): void {
  const { state, installed } = place, releases: (() => void)[] = [];
  try {
    const lock = acquireLock(join(state, "service-repair.lock"), { waitMs: 0, label: "service-repair" });
    releases.push(() => lock.release());
    if (!existsSync(join(installed, "desktop-runtime.json"))) releases.push(claimGlobalNpmUpdateLock(dirname(installed)));
    if (readUpdateRecovery() !== undefined || [serviceRepairFile(state), servicePolicyRepairFile(state), sourceEditFile(state)].some(file => lstatSync(file, { throwIfNoEntry: false })))
      throw new Stopped("an update or a repair is not finished");
    work();
  } finally { for (const release of releases.reverse()) release(); }
}

/** Notes in the time of a copy that its version still runs: the copy that this service runs from, or those of its version. */
function noteRunning({ home, node, version, now = Date.now() }: OldRuntimes): void {
  const own = dirname(node ?? process.execPath), isCopy = STORES.some(store => dirname(own) === join(home, "daemon", store)) && KEY.test(basename(own));
  for (const path of isCopy ? [own] : version === undefined ? [] : copies(home).filter(copy => copy.version === version).map(copy => copy.path)) utimesSync(path, now / 1000, now / 1000);
}

/** Sets aside each of `found` that nothing keeps by now, looks at the programs once more, and brings back what one of them uses. */
function setAside(place: OldRuntimes, found: readonly Copy[], trash: string[], reasons: Map<Copy, string | undefined>): string[] {
  const { reasons: again, ...times } = lookAtRecords(place), aside: Copy[] = [], removed: string[] = [], faults: unknown[] = [];
  let why: ((copy: Copy) => string | undefined) | undefined;
  try {
    for (const copy of found) {
      const now = [...again].find(([{ path }]) => path === copy.path);
      if (!now || now[1] !== undefined) { reasons.set(copy, now?.[1]); continue; }
      try { renameSync(copy.path, join(copy.store, `.aside-${copy.key}`)); aside.push(copy); }
      catch (error) {
        if (!windows) throw error;
        reasons.set(copy, "a program has a file or a folder of it open");
      }
    }
    if (aside.length) why = lookAtPrograms(place, aside, times);
  } finally {
    for (const copy of aside) {
      const { store, key, path, version } = copy, from = join(store, `.aside-${key}`);
      // One that can't be moved now doesn't keep the others from coming back. The next pass brings it back.
      try {
        const reason = why ? why(copy) ?? (loaded(from) ? "a program has a file of it loaded" : undefined) : "it could not be looked at again";
        if (reason === undefined) { trash.push(gone(store, key)); removed.push(version!); }
        else { move(from, path); reasons.set(copy, reason); }
      } catch (error) { faults.push(error); }
    }
  }
  if (faults.length) throw faults[0];
  return removed;
}

/** One pass. What a pass before left and the renaming need the lock. The first look and the deletion of what was renamed happen without it, so nobody waits for them. */
export function removeOldRuntimes(place: OldRuntimes): RuntimeCleanUp {
  const trash: string[] = [];
  let removed: string[] = [];
  try {
    held(place, () => { noteRunning(place); resume(place.home, trash); });
    const reasons = lookAtRuntimes(place), found = free(reasons);
    if (found.length) held(place, () => { removed = setAside(place, found, trash, reasons); });
    const stay = [...reasons].flatMap(([{ version, key }, reason]) => reason === undefined ? [] : [{ version: version ?? key.slice(0, 9), reason }]);
    return { removed: [...new Set(removed)], kept: stay.filter((one, at) => stay.findIndex(({ version, reason }) => version === one.version && reason === one.reason) === at) };
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return { removed, kept: [], stopped: error.message };
  } finally { for (const path of trash) remove(path); }
}
