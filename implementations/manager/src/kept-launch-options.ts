/**
 * The launch options that a start request named, kept so that the agent can sleep and wake. A value can be a key, so the
 * agent's record names each option and never holds its value. The values go into this computer's secret store, under the
 * Manager's instance and the agent's lifecycle, with a random salt. What the record holds of them is a digest over salt and
 * values. It is in the NAME of a private file beside the inline snapshots, which the record lists with the agent's others,
 * so a Manager from before this still reads the record, and refuses the options by name.
 *
 * A wake gets every value back as it was, or it is refused: an agent that lost a permission map or a tool limit would have
 * more than it was started with. No value, and not the digest either, is in an answer, an error or a log.
 */
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ensureDirNoSymlink, realDirNoSymlink, rejectionText, unlinkFileNoFollow } from "@cotal-ai/core";
import { recordedClaudePermissionMode, saveClaudePermissionMode } from "./claude-permission-mode.js";
import { inlineOpenCodePermissionForLaunch } from "./inline-opencode-permission.js";
import { inlinePersonaDir } from "./launch.js";
import type { ManagerConfig } from "./manager-config.js";
import { withTimeout } from "./manager-timeout.js";
import type { ManagerResumeAgent } from "./manager.js";
import { readSeatRecord } from "./resume.js";
import type { ManagedAgent, ManagedLaunch } from "./seat-types.js";

type Store = Pick<ManagerConfig, "secrets" | "workspaceRoot">;
/** What the launch of a running agent says about the options its record can't hold. */
export type KeptLaunch = Pick<ManagedLaunch, "claudePermissionMode" | "launchOptionsDigest">;

const STORE_ANSWER_MS = 5_000;
const NOTE = "The values of this agent's launch options are in this computer's secret store. Cotal reads nothing in this file.\n";

const storeKey = (instanceId: string, lifecycleUid: string): string => `auth/launch-options/${instanceId}/${lifecycleUid}.json`;
const filePrefix = (instanceId: string, lifecycleUid: string): string => `${lifecycleUid}.launch-options.${instanceId}.`;
const filePath = (root: string, instanceId: string, lifecycleUid: string, digest: string): string =>
  join(inlinePersonaDir(root), `${filePrefix(instanceId, lifecycleUid)}${digest}`);
/** A file error's own words name the path, and one of these files has the digest in it. */
const cause = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? rejectionText(error);
const digestOf = (salt: string, options: string): string => createHash("sha256").update(Buffer.from(salt, "hex")).update(options).digest("hex");

/** Why an agent whose options were kept can't be started with them. `gone`: they never come back. */
export class KeptOptionsError extends Error {
  constructor(message: string, readonly gone: boolean) { super(message); }
}

/** Keep what the start request named and the record can't hold: a Claude Code permission mode by its name, and everything
 *  else in the secret store. The agent starts whatever comes of it. Without a kept value it can't sleep, and says so. */
export async function keepLaunchOptions(
  store: Store, instanceId: string,
  start: { name: string; lifecycleUid: string; connector: string; unresolved: readonly string[]; options?: Record<string, unknown>; inline?: Record<string, unknown> },
): Promise<KeptLaunch> {
  const { name, lifecycleUid, connector, unresolved, options } = start;
  const claudePermissionMode = saveClaudePermissionMode(store.workspaceRoot, lifecycleUid, connector, unresolved, options);
  if (claudePermissionMode) return { claudePermissionMode };
  // The agent's inline snapshot holds these itself.
  if (!unresolved.length || inlineOpenCodePermissionForLaunch(connector, start.inline)) return {};
  try {
    const kept = Object.fromEntries(unresolved.map((key) => [key, options![key]])), text = JSON.stringify(kept);
    if (!isDeepStrictEqual(JSON.parse(text), kept)) throw new Error("a value of them can't be written down");
    const salt = randomBytes(32).toString("hex"), launchOptionsDigest = digestOf(salt, text);
    // The file comes first: it is what a later cleanup finds the entry by.
    ensureDirNoSymlink(store.workspaceRoot, ".cotal", "run", "inline");
    writeFileSync(filePath(store.workspaceRoot, instanceId, lifecycleUid, launchOptionsDigest), NOTE, { mode: 0o600, flag: "wx" });
    const key = storeKey(instanceId, lifecycleUid), write = store.secrets.put(key, JSON.stringify({ v: 1, salt, options: text }));
    let late = false;
    // Nobody reads what a store writes after the wait for it is over.
    void write.then(() => late ? store.secrets.delete(key) : undefined).catch(() => {});
    try { await withTimeout(write, STORE_ANSWER_MS, "the secret store did not answer"); }
    catch (error) { late = true; throw error; }
    return { launchOptionsDigest };
  } catch (error) {
    console.error(`! ${name}: its launch options (${unresolved.join(", ")}) could not be kept, so it can't sleep: ${cause(error)}`);
    return {};
  }
}

/** The digest that an agent's record names. Undefined unless the record lists one file for this lifecycle's options, and
 *  that one is of the Manager that reads it. Another Manager on this computer gets nothing. */
function recordedDigest(root: string, instanceId: string, { identity: { lifecycleUid }, dependencies }: Pick<ManagerResumeAgent, "identity" | "dependencies">): string | undefined {
  const [file, ...more] = dependencies.filter(namesLaunchOptions(root));
  const prefix = filePrefix(instanceId, lifecycleUid), name = file === undefined ? "" : basename(file);
  const digest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  return more.length === 0 && /^[0-9a-f]{64}$/.test(digest) ? digest : undefined;
}

const namesLaunchOptions = (root: string) => (path: string): boolean =>
  dirname(resolve(path)) === resolve(inlinePersonaDir(root)) && basename(path).includes(".launch-options.");

/** What an agent's record says about the options that it can't hold. */
export const recordedKeptLaunch = (root: string, instanceId: string, entry: ManagerResumeAgent): KeptLaunch =>
  ({ claudePermissionMode: recordedClaudePermissionMode(root, entry), launchOptionsDigest: recordedDigest(root, instanceId, entry) });

/** The file that the record of a running agent lists for its options. */
export const keptOptionsFile = (root: string, instanceId: string, { lifecycleUid, launch: { launchOptionsDigest } }: ManagedAgent): string[] =>
  launchOptionsDigest ? [filePath(root, instanceId, lifecycleUid, launchOptionsDigest)] : [];

/** The entry without that file, for what leaves this computer or ends in an error text. */
export const withoutKeptOptions = (root: string, entry: ManagerResumeAgent): ManagerResumeAgent => {
  const names = namesLaunchOptions(root);
  return entry.dependencies.some(names) ? { ...entry, dependencies: entry.dependencies.filter((path) => !names(path)) } : entry;
};

async function readOptions(store: Store, instanceId: string, agent: { name: string; lifecycleUid: string; digest: string; unresolved: readonly string[] }): Promise<Record<string, unknown>> {
  const { name, lifecycleUid, digest, unresolved } = agent, named = `the launch options ${name} was started with (${unresolved.join(", ")})`;
  let text: string | undefined;
  try { text = await withTimeout(store.secrets.get(storeKey(instanceId, lifecycleUid)), STORE_ANSWER_MS, "it did not answer"); }
  catch (error) { throw new KeptOptionsError(`${named} could not be read from this computer's secret store: ${cause(error)}`, false); }
  try {
    const { v, salt, options } = JSON.parse(text ?? "null") as Record<string, unknown>;
    if (v === 1 && typeof salt === "string" && typeof options === "string" && digestOf(salt, options) === digest) {
      const kept = JSON.parse(options) as Record<string, unknown>;
      if (isDeepStrictEqual(Object.keys(kept).sort(), [...unresolved].sort())) return kept;
    }
  } catch { /* The parser's own words can quote a value. */ }
  throw new KeptOptionsError(`${named} are not in this computer's secret store any more as they were, and it isn't started with a part of them`, true);
}

/** The values for a wake, or undefined where the record names none of this Manager's. */
export async function wakeLaunchOptions(store: Store, instanceId: string, entry: ManagerResumeAgent): Promise<Record<string, unknown> | undefined> {
  const digest = recordedDigest(store.workspaceRoot, instanceId, entry);
  return digest === undefined ? undefined
    : readOptions(store, instanceId, { name: entry.name, lifecycleUid: entry.identity.lifecycleUid, digest, unresolved: entry.launch.unresolvedLaunchOptionKeys ?? [] });
}

/** Whether a wake could start this agent from its record as far as its launch options go. */
export const recordsLaunchOptions = (root: string, instanceId: string, entry: ManagerResumeAgent): boolean => recordedDigest(root, instanceId, entry) !== undefined;

/** Why a running agent can't be started again with the options its start named. Asked before anything stops it. */
export async function launchOptionsLost(store: Store, instanceId: string, { name, agent, lifecycleUid, launch }: ManagedAgent): Promise<KeptOptionsError | undefined> {
  const { unresolvedLaunchOptionKeys: unresolved, launchOptionsDigest: digest, claudePermissionMode, source } = launch;
  if (!unresolved?.length || claudePermissionMode) return undefined;
  if (digest === undefined) {
    // Its snapshot is checked with the record's other files.
    if (agent === "opencode" && source.kind === "inline" && unresolved.length === 1 && unresolved[0] === "permission") return undefined;
    return new KeptOptionsError(`the options it was started with were not kept (${unresolved.join(", ")}), so it could not come back with them`, true);
  }
  try { await readOptions(store, instanceId, { name, lifecycleUid, digest, unresolved }); }
  catch (error) { return error as KeptOptionsError; }
  return undefined;
}

/** Forget the options of an agent that ended. `named` says that its start named some, or that nobody knows. The entry then
 *  goes also without its file, which the agent can remove. The file goes after the entry, so one that is left names an
 *  entry to remove. */
export async function forgetLaunchOptions(store: Store, instanceId: string, lifecycleUid: string, named: boolean): Promise<void> {
  if (named) await store.secrets.delete(storeKey(instanceId, lifecycleUid));
  for (const file of optionFiles(store.workspaceRoot).filter((name) => name.startsWith(filePrefix(instanceId, lifecycleUid)))) {
    if (!named) await store.secrets.delete(storeKey(instanceId, lifecycleUid));
    try { unlinkFileNoFollow(join(inlinePersonaDir(store.workspaceRoot), file)); }
    catch { throw new Error("the file that names them could not be removed"); }
  }
}

/** Remove what an earlier process of this Manager left for agents that no record names any more. */
export async function forgetLeftLaunchOptions(config: Store & Pick<ManagerConfig, "space" | "startedAtMs">, instanceId: string): Promise<void> {
  const { workspaceRoot: root, space } = config;
  const left = optionFiles(root).filter((name) => name.includes(`.launch-options.${instanceId}.`) && writtenBefore(join(inlinePersonaDir(root), name), config.startedAtMs));
  if (!left.length) return;
  const records = realDirNoSymlink(root, ".cotal", "seat-records", space), named = new Set<string>();
  // A record that can't be read ends this here: its agent may still need its options.
  for (const file of records ? readdirSync(records) : []) if (file.endsWith(".json")) named.add(readSeatRecord(root, space, file.slice(0, -".json".length))?.agent.identity.lifecycleUid ?? "");
  for (const uid of new Set(left.map((name) => name.slice(0, name.indexOf("."))))) if (!named.has(uid)) await forgetLaunchOptions(config, instanceId, uid, true);
}

/** False for a file that is gone. The error would name the path. */
function writtenBefore(path: string, at: number): boolean {
  try { return statSync(path).mtimeMs < at; }
  catch { return false; }
}

function optionFiles(root: string): string[] {
  const dir = realDirNoSymlink(root, ".cotal", "run", "inline");
  return dir ? readdirSync(dir).filter((name) => name.includes(".launch-options.")) : [];
}
