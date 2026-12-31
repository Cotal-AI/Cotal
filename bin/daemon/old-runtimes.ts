/** Removes the service's private copies of older versions of Cotal that nothing uses any more (./manager-runtime-worker.ts makes them). Linux only.
 *
 *  A copy serves more than the service and its Managers. An agent renews its sign-in with the program in it for as long as it lives, and what a setup
 *  wrote for Claude Code and the other apps names the Node in it, so an open chat uses that path too. Everything that can't be read keeps the copies. */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { acquireLock } from "@cotal-ai/core";
import { claimGlobalNpmUpdateLock, connectorSetHeld, readUpdateRecovery } from "@cotal-ai/workspace";
import { executionDescriptorPath, executionRecord, type ExecutionDescriptor } from "../cotal.js";
import { removeOwned } from "../execution-retire.js";
import { checkDir } from "./endpoint.js";
import { sourceEditFile } from "./install-source-edit.js";
import { servicePolicyRepairFile, serviceRepairFile } from "./service-repair.js";

const STORES = ["daemon-runtimes", "app-manager-runtimes"] as const;
const KEY = /^[a-f0-9]{64}$/;
/** What a removal renames a copy to: first aside, from where it can still come back, then gone, which only gets deleted. */
const RENAMED = /^\.(aside|gone)-([a-f0-9]{64})$/;
const COPY = /(daemon-runtimes|app-manager-runtimes)\/(?:\.(?:aside|gone)-)?([a-f0-9]{64})/g;
/** An open chat goes on naming the copy after its Cotal tools have ended. */
const GRACE_MS = 7 * 86_400_000;
/** The clock can have been set while a chat was open. */
const SLACK_MS = 3_600_000;
/** The names that a program started from a copy can have in /proc: Node's own, those of Node's main thread, the broker, and Cotal's scripts. */
const OURS = /^(?:cotal|node|MainThread|nats-server)/;
/** The chat apps whose hooks name a copy by its path. */
const CHATS = new Set(["claude", "codex"]);

export interface Programs {
  /** The copies that a program of this account names, as `<store>/<key>`. */
  readonly used: ReadonlySet<string>;
  /** When each open chat was started. */
  readonly chats: readonly number[];
  /** A program that can't be looked at and that may be Cotal's. */
  readonly unread?: string;
}

export interface OldRuntimes {
  /** Cotal's home, whose service this is. */
  readonly home: string;
  /** The service's folder. */
  readonly state: string;
  /** The installed package. */
  readonly installed: string;
  /** The Node this service runs on. */
  readonly node?: string;
  readonly now?: number;
  readonly programs?: () => Programs;
  readonly units?: () => readonly string[];
  readonly setups?: () => readonly string[];
}

export interface RuntimeCleanUp {
  readonly removed: readonly string[];
  readonly kept: readonly { readonly version: string; readonly reason: string }[];
  /** Why nothing was removed at all. */
  readonly stopped?: string;
}

class Stopped extends Error {}

const absent = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function name(text: string, into: Set<string>): void {
  for (const [, store, key] of text.matchAll(COPY)) into.add(`${store}/${key}`);
}

/** What the programs of this account name, in their files, their folder, their memory map, their command line and their environment. It is only compared. */
export function runningPrograms(proc = "/proc", uid = process.getuid!()): Programs {
  const used = new Set<string>(), chats: number[] = [];
  let unread: string | undefined;
  const boot = Number(/^btime (\d+)$/m.exec(readFileSync(join(proc, "stat"), "utf8"))![1]);
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    const at = (file: string) => join(proc, pid, file);
    let comm: string | undefined;
    try {
      if (Number(/^Uid:\s+(\d+)/m.exec(readFileSync(at("status"), "utf8"))?.[1]) !== uid) continue;
      comm = readFileSync(at("comm"), "utf8").trim();
      if (CHATS.has(comm)) {
        const stat = readFileSync(at("stat"), "utf8");
        // The 22nd field, counted behind the program's name, in hundredths of a second since the start of the system.
        chats.push((boot + Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) / 100) * 1000);
      }
      for (const link of ["exe", "cwd"]) name(readlinkSync(at(link)), used);
      for (const file of ["maps", "cmdline", "environ"]) name(readFileSync(at(file), "latin1"), used);
    } catch (error) {
      if (absent(error) || (error as NodeJS.ErrnoException).code === "ESRCH") continue; // It has ended.
      if (comm === undefined || OURS.test(comm)) unread ??= comm ?? "a program without a readable name";
    }
  }
  return { used, chats, ...(unread === undefined ? {} : { unread }) };
}

/** Every file below `folder` with one of these names. No link is followed. */
function filesNamed(folder: string, wanted: (file: string) => boolean): string[] {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }); }
  catch (error) { if (absent(error)) return []; throw new Stopped(`${folder} could not be read`); }
  return entries.flatMap(entry => entry.isDirectory() ? filesNamed(join(folder, entry.name), wanted) : wanted(entry.name) ? [join(folder, entry.name)] : []);
}

/** The files in which a setup by Cotal names a program of Cotal, where the service itself finds them when it renews them after an update. */
export function setupFiles(cotalHome: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const own = (variable: string, fallback: string) => (env[variable]?.trim() || fallback).replace(/^~(?=$|\/)/, home);
  const config = own("XDG_CONFIG_HOME", join(home, ".config")), claude = env.CLAUDE_CONFIG_DIR?.trim(), codex = own("CODEX_HOME", join(home, ".codex"));
  const plugins = own("CLAUDE_CODE_PLUGIN_CACHE_DIR", join(claude || join(home, ".claude"), "plugins"));
  const folders = [...["claude-plugin", "codex-plugin", "opencode-plugin"].map(folder => join(cotalHome, folder)), ...[plugins, join(codex, "plugins")].map(folder => join(folder, "cache", "cotal-mesh"))];
  return [
    ...folders.flatMap(folder => filesNamed(folder, file => [".mcp.json", "hooks.json", "cli.json"].includes(file))),
    join(claude || home, ".claude.json"),
    join(config, "Claude", "claude_desktop_config.json"),
    join(codex, "config.toml"),
    join(own("HERMES_HOME", join(home, ".hermes")), "plugins", "cotal-connected", "setup.json"),
    join(own("PI_CODING_AGENT_DIR", join(home, ".pi", "agent")), "extensions", "cotal", "cli.json"),
    join(own("T3CODE_HOME", join(home, ".t3")), "userdata", "settings.json"),
    join(config, "zed", "settings.json"),
  ];
}

/** The start lines that systemd has for this account's Cotal, saved and loaded. */
function unitFiles(): string[] {
  const loaded = `/run/user/${process.getuid!()}/systemd`;
  return [systemdUserUnitDirectory(), join(loaded, "transient"), join(loaded, "user")].flatMap(folder => {
    try { return readdirSync(folder).filter(entry => entry.startsWith("cotal")).flatMap(entry => entry.endsWith(".d") ? filesNamed(join(folder, entry), () => true) : [join(folder, entry)]); }
    catch (error) { if (absent(error)) return []; throw error; }
  });
}

function namedIn(files: readonly string[], into: Set<string>): void {
  for (const file of files) {
    try { name(readFileSync(file, "utf8"), into); }
    catch (error) { if (!absent(error)) throw new Stopped(`${file} could not be read`); }
  }
}

/** One private copy of a version. */
export interface Copy {
  readonly id: string;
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

function readCopy(home: string, store: string, key: string): Copy | undefined {
  const folder = join(home, "daemon", store), path = join(folder, key), info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid!()) return undefined;
  const entries = new Set<string>();
  let version: string | undefined, made = info.mtimeMs;
  try {
    made = Math.min(made, lstatSync(join(path, "cotal-node")).mtimeMs);
    let root = join(path, "runtime");
    for (const launcher of readdirSync(path).filter(file => /^(?:daemon|manager)-[a-f0-9]{64}\.mjs$/.test(file))) {
      const header = /\{value:Object\.freeze\(([^\n]+)\)\}\);\n/.exec(readFileSync(join(path, launcher), "utf8"));
      const identity = JSON.parse(header![1]!) as { logicalEntry: string; loadedEntry: string };
      entries.add(identity.logicalEntry);
      root = dirname(dirname(identity.loadedEntry));
    }
    const named: unknown = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    if (typeof named === "string" && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(named)) version = named;
  } catch { version = undefined; }
  return { id: `${store}/${key}`, store: folder, key, path, version, entries: [...entries], made, served: info.mtimeMs };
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

function look(place: OldRuntimes): Programs {
  const programs = (place.programs ?? runningPrograms)();
  if (programs.unread !== undefined) throw new Stopped(`the program ${programs.unread} could not be looked at`);
  return programs;
}

/** Every copy with the reason why it stays, or none. This only reads. */
export function lookAtRuntimes(place: OldRuntimes): Map<Copy, string | undefined> {
  const all = copies(place.home).sort((a, b) => a.made - b.made), programs = look(place), now = place.now ?? Date.now(), { versions: selected, back } = selectedVersions(place.installed), named = new Set<string>();
  namedIn((place.units ?? unitFiles)(), named);
  // The service's own records beside it can name a copy that a repair or a move still needs.
  namedIn(readdirSync(place.state).filter(file => file.endsWith(".json")).map(file => join(place.state, file)), named);
  namedIn((place.setups ?? (() => setupFiles(place.home)))(), named);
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
  return new Map(all.map(copy => {
    const { version, id } = copy;
    const why = (): string | undefined => {
      if (copy.path === own) return "the background service runs it";
      if (version === undefined) return "its version could not be read";
      if (programs.used.has(id)) return "a program uses it";
      if ((copy.entries.length ? copy.entries : [join(place.installed, "dist", "cotal.js")]).some(entry => connectorSetHeld(entry, version))) return "a Manager or an agent started under it still runs, or its end could not be shown";
      if (named.has(id)) return "a start line or an app's setup names it";
      if (selected.has(version)) return "it is installed, or an update can go back to it";
      const end = replaced(version);
      if (version === before) return "it is the version before";
      if (end === undefined) return "no newer version has a copy yet";
      if (now - end < GRACE_MS) return "it was replaced less than 7 days ago";
      if (programs.chats.some(at => at > spans.get(version)!.made - SLACK_MS && at < end + SLACK_MS)) return "a chat from the time when it was installed is still open";
      return undefined;
    };
    return [copy, why()];
  }));
}

/** What a removal that was cut off left: a copy that was only set aside comes back, unless it was made again. The rest is deleted. */
function resume(home: string): string[] {
  return stores(home).flatMap(store => {
    const folder = join(home, "daemon", store);
    return readdirSync(folder).flatMap(file => {
      const [, state, key] = RENAMED.exec(file) ?? [], path = join(folder, file);
      if (!key) return [];
      if (state === "aside" && !existsSync(join(folder, key))) { renameSync(path, join(folder, key)); return []; }
      return [state === "gone" ? path : gone(folder, key)];
    });
  });
}

function gone(folder: string, key: string): string {
  const path = join(folder, `.gone-${key}`);
  if (existsSync(path)) removeOwned(path);
  renameSync(join(folder, `.aside-${key}`), path);
  return path;
}

/** One pass. Reading and renaming happen under the lock that an installation, a repair and an update of the service hold too; the deletion of what was
 *  renamed comes after it, so nobody waits for that. */
export function removeOldRuntimes(place: OldRuntimes): RuntimeCleanUp {
  const { home, state, installed } = place, now = place.now ?? Date.now(), own = dirname(place.node ?? process.execPath);
  if (process.platform !== "linux") return { removed: [], kept: [] };
  const releases: (() => void)[] = [], trash: string[] = [], removed: string[] = [];
  let kept: RuntimeCleanUp["kept"] = [];
  try {
    const lock = acquireLock(join(state, "service-repair.lock"), { waitMs: 0, label: "service-repair" });
    releases.push(() => lock.release());
    if (!existsSync(join(installed, "desktop-runtime.json"))) releases.push(claimGlobalNpmUpdateLock(dirname(installed)));
    if (readUpdateRecovery() !== undefined || [serviceRepairFile(state), servicePolicyRepairFile(state), sourceEditFile(state)].some(file => lstatSync(file, { throwIfNoEntry: false })))
      throw new Stopped("an update or a repair is not finished");
    if (STORES.some(store => dirname(own) === join(home, "daemon", store)) && KEY.test(basename(own))) utimesSync(own, now / 1000, now / 1000);
    trash.push(...resume(home));
    const found = lookAtRuntimes(place), free = [...found].filter(([, reason]) => reason === undefined).map(([copy]) => copy);
    const stay = [...found].flatMap(([{ version, key }, reason]) => reason === undefined ? [] : [{ version: version ?? key.slice(0, 9), reason }]);
    kept = stay.filter((one, at) => stay.findIndex(({ version, reason }) => version === one.version && reason === one.reason) === at);
    const aside: typeof free = [];
    let after: Programs | undefined;
    try {
      for (const copy of free) { renameSync(copy.path, join(copy.store, `.aside-${copy.key}`)); aside.push(copy); }
      if (aside.length) after = look(place);
    } finally {
      for (const { id, store, key, path, version } of aside) {
        if (after && !after.used.has(id)) { trash.push(gone(store, key)); removed.push(version!); }
        else renameSync(join(store, `.aside-${key}`), path);
      }
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return { removed, kept: [], stopped: error.message };
  } finally {
    for (const release of releases.reverse()) release();
    for (const path of trash) removeOwned(path);
  }
  return { removed: [...new Set(removed)], kept };
}
