import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { hasSeatSignIn, readSeatSignIn } from "@cotal-ai/core/seat-sign-in";
import { namedSeatHomeDir } from "@cotal-ai/core/seat-store";
import { CommandFailure, commandIsCotalSupervisor, localProcessPathCandidates, MANAGER_PIDFILE, probeLiveness, readContainedRecord, readMeshRegistry, readProcessCommand, readProcessRecord, verifyIdentityPin } from "@cotal-ai/workspace";
import { stopIfCancelled } from "./cancelled.js";
import { withScopedCotalHome } from "./logout-local-inputs.js";
import { daemonManagerRoots } from "./manager-root.js";
import { ownSignIns } from "./own-sign-ins.js";
import type { HostedAgents } from "./protocol.js";

export type AppSignOutTarget = { readonly space: string; readonly lifecycleUid: string };
export type AppSignOutResult = { readonly remaining: readonly string[]; readonly running: readonly AppSignOutTarget[]; readonly inventoryUnknown: boolean; readonly inventoryNotice?: string };
export type AppSignOutRequest = { readonly op: "agent-app-sign-out"; readonly name: "claude" | "codex" } &
  ({ readonly check: true } | { readonly stop: readonly AppSignOutTarget[] } | { readonly own: string });

/** The name of the folder in which an agent keeps a sign-in of its own, as the list of them gives it. It is only compared, never opened. */
export const isOwnSignInId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_-]{1,80}$/.test(value);

export type AppSignOutAgents = {
  /** The folder in which this service lists its spaces and runs their Managers. */
  readonly home: string;
  inventory(): Promise<readonly HostedAgents[]>;
  stop(space: string, lifecycleUid: string): Promise<void>;
};

/** Review carries only lifecycle identities already presented to this operator by the desktop. */
export function signOutTargets(value: unknown): value is AppSignOutTarget[] {
  return Array.isArray(value) && value.length <= 256 && value.every(target => target !== null && typeof target === "object" &&
    Object.keys(target).length === 2 && typeof target.space === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(target.space) &&
    typeof target.lifecycleUid === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(target.lifecycleUid)) &&
    new Set(value.map(({ space, lifecycleUid }) => `${space}\0${lifecycleUid}`)).size === value.length;
}

function inventoryRefusal(message: string): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", message, { native: { code: "SIGN_OUT_INCOMPLETE" } });
}

function matchesApp(application: string, app: string): boolean {
  return application === app || (app === "claude" && application === "claude-code");
}

/** The lives of the agents that don't use the person's own sign-in of an app, or nothing where that can't be told. Signing out of that one
 *  leaves them as they are. */
export async function ownSignInLives(home: string, app: string): Promise<ReadonlySet<string> | undefined> {
  try { return new Set((await ownSignIns(home, app)).list.flatMap(({ lifecycleUid }) => lifecycleUid ?? [])); }
  catch { return undefined; }
}

/** The running agents that use an app, or nothing where one of them can't be told. Those in `but` are left out. */
export function runningAppAgents(rows: readonly HostedAgents[] | undefined, app: string, but?: ReadonlySet<string>): (AppSignOutTarget & { readonly id?: string })[] | undefined {
  if (!rows || rows.some(row => row.state !== "read" || !Array.isArray(row.agents))) return undefined;
  const found: (AppSignOutTarget & { readonly id?: string })[] = [];
  for (const row of rows) if (row.state === "read") for (const agent of row.agents) {
    if (!matchesApp(agent.application, app) || agent.state !== "running") continue;
    if (!agent.lifecycleUid) return undefined;
    if (but?.has(agent.lifecycleUid)) continue;
    found.push({ space: row.space, lifecycleUid: agent.lifecycleUid, ...(agent.id ? { id: agent.id } : {}) });
  }
  return found;
}

const running = (rows: readonly HostedAgents[] | undefined, app: string, own: ReadonlySet<string> | undefined): AppSignOutTarget[] | undefined =>
  (own && runningAppAgents(rows, app, own))?.map(({ space, lifecycleUid }) => ({ space, lifecycleUid }));

type SignOutInventory = { readonly rows?: readonly HostedAgents[]; readonly notice?: string };

function unconfirmedSupervisor(root: string, space: string): boolean {
  return localProcessPathCandidates(MANAGER_PIDFILE, { root, space }).some(file => {
    try {
      const record = readContainedRecord(root, file);
      if (record.state !== "content") return record.state === "unread";
      // That Manager ended, and another program may have its number now. Windows gives no command to tell them apart.
      const { kind } = verifyIdentityPin(file);
      if (kind === "gone" || kind === "mismatch") return false;
      const { state } = readProcessRecord(file, commandIsCotalSupervisor, probeLiveness, readProcessCommand);
      return state === "alive" || state === "unknown" || state === "unattributable";
    } catch { return true; }
  });
}

const spacesOf = (home: string) => withScopedCotalHome(home, () => readMeshRegistry());

export async function readSignOutInventory(agents: Pick<AppSignOutAgents, "home" | "inventory">): Promise<SignOutInventory> {
  try {
    const { entries, unusable } = spacesOf(agents.home);
    const terminal = entries.find(({ space, root }) => unconfirmedSupervisor(root, space));
    if (terminal) return { notice: `Agents may be running in ${terminal.space}, which was started in a terminal. Stop it there, then choose Check again.` };
    return unusable.length ? {} : { rows: await agents.inventory() };
  } catch { return {}; }
}

export async function stopReviewedAppAgents(req: AppSignOutRequest & { stop: readonly AppSignOutTarget[] }, agents: AppSignOutAgents, signal?: AbortSignal): Promise<void> {
  const before = await readSignOutInventory(agents), own = await ownSignInLives(agents.home, req.name);
  const current = running(before.rows, req.name, own);
  stopIfCancelled(signal);
  if (!current) throw inventoryRefusal(before.notice ?? "Cotal can't confirm which agents are running. No sign-out was started. Choose Check again.");
  const reviewed = new Set(req.stop.map(agent => `${agent.space}\0${agent.lifecycleUid}`));
  if (current.some(agent => !reviewed.has(`${agent.space}\0${agent.lifecycleUid}`)))
    throw inventoryRefusal("The running agents changed. No sign-out was started. Choose Check again.");
  for (const { space, lifecycleUid } of current) {
    stopIfCancelled(signal);
    try { await agents.stop(space, lifecycleUid); }
    catch { throw inventoryRefusal("Cotal could not confirm Stop with your current permissions. No sign-out was started. Choose Check again."); }
  }
  const after = await readSignOutInventory(agents);
  const left = running(after.rows, req.name, own);
  stopIfCancelled(signal);
  if (!left || left.length) throw inventoryRefusal(after.notice ?? "Cotal can't confirm that all affected agents have stopped. No sign-out was started. Choose Check again.");
}

const UNREAD_SPACES = "Codex agent profiles in spaces Cotal couldn't read";
const UNREAD_PROFILES = "Codex agent profiles Cotal couldn't read";
const UNCHECKED_PROFILES = "additional Codex agent profiles Cotal couldn't check";
const UNKNOWN_PROFILE = "an agent whose profile Cotal couldn't identify";
const TERMINAL_SIGN_IN = "your terminal sign-in";
const ENVIRONMENT_SIGN_IN = "Claude Code sign-in from the environment, which Cotal can't remove";

/** What a sign-out left behind, without a name of an agent or a folder. The app's own sign-in is not among them. */
export type AppSignOutGap = "environment-sign-in" | "agent-profile-copy" | "state-unreadable";
export function appSignOutGaps(remaining: readonly string[]): AppSignOutGap[] {
  const unread = [UNREAD_SPACES, UNREAD_PROFILES, UNCHECKED_PROFILES, UNKNOWN_PROFILE];
  return [...new Set(remaining.filter(left => left !== TERMINAL_SIGN_IN).map(left => left === ENVIRONMENT_SIGN_IN ? "environment-sign-in" : unread.includes(left) ? "state-unreadable" : "agent-profile-copy"))];
}

/** What a sign-out state is read from. `signal` ends a look between two reads. */
export type AppSignOutLook = {
  readonly rows: readonly HostedAgents[] | undefined;
  readonly home: string;
  readonly signedOut: (codexHome?: string) => Promise<boolean>;
  readonly envSignIn: boolean;
  readonly signal?: AbortSignal;
};

function ownLabel(agentHome: string): string {
  try {
    const found = readSeatSignIn(agentHome);
    if (found) return `${found.name}, which has a Codex sign-in of its own`;
  } catch { /* It can't be read whose it is. */ }
  return UNKNOWN_PROFILE;
}

async function codexCopies({ rows, home, signedOut, signal }: AppSignOutLook): Promise<string[]> {
  let registry: ReturnType<typeof readMeshRegistry>;
  try { registry = spacesOf(home); } catch { return [UNREAD_SPACES]; }
  const remaining = new Set<string>(registry.unusable.length ? [UNREAD_SPACES] : []);
  // An agent's profile is below the folder its Manager runs in: the one of its space, or one that this service keeps for a space.
  const roots = new Set<string>();
  for (const { root, catalogRoot } of registry.entries) for (const folder of [root, catalogRoot ?? root])
    if (isAbsolute(folder)) roots.add(folder); else remaining.add(UNREAD_SPACES);
  try { for (const folder of await daemonManagerRoots(home)) roots.add(folder); } catch { remaining.add(UNREAD_PROFILES); }
  const known = new Map<string, string>(), allRead = rows?.every(row => row.state === "read") === true;
  for (const row of rows ?? []) if (row.state === "read") for (const agent of row.agents) if (agent.application === "codex") for (const root of roots) {
    try { known.set(await realpath(namedSeatHomeDir(root, "codex", row.space, agent.name)), agent.name); } catch { /* No confirmed match. */ }
  }
  const checks: { readonly home: string; readonly label: string }[] = [];
  for (const root of roots) {
    const folder = join(root, ".cotal", "codex");
    try {
      for (const part of [join(root, ".cotal"), folder]) if (!(await lstat(part)).isDirectory()) throw new Error("not a directory");
      for (const item of await readdir(folder, { withFileTypes: true })) {
        if (!item.isDirectory() && !item.isSymbolicLink()) continue;
        const actual = item.isDirectory() ? await realpath(join(folder, item.name)).catch(() => undefined) : undefined;
        if (actual && hasSeatSignIn(actual)) { remaining.add(ownLabel(actual)); continue; }
        // A link isn't followed, so nobody knows whose profile it is.
        const label = actual && (known.get(actual) ?? (allRead ? "a Codex agent profile that no running Codex agent uses" : undefined)) || UNKNOWN_PROFILE;
        if (actual) checks.push({ home: actual, label });
        else remaining.add(label);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") remaining.add(UNREAD_PROFILES);
    }
  }
  // Keep the maker probes bounded in parallel. Profiles beyond the operation budget are unconfirmed.
  if (checks.length > 256) remaining.add(UNCHECKED_PROFILES);
  for (let at = 0; at < Math.min(checks.length, 256); at += 8) {
    stopIfCancelled(signal);
    const chunk = checks.slice(at, at + 8);
    const results = await Promise.all(chunk.map(({ home }) => signedOut(home)));
    for (const [index, checked] of results.entries()) if (!checked) remaining.add(chunk[index]!.label);
  }
  return [...remaining];
}

export async function appSignOutState(app: "claude" | "codex", look: AppSignOutLook): Promise<AppSignOutResult> {
  const remaining = await look.signedOut() ? [] : [TERMINAL_SIGN_IN];
  if (app === "claude" && look.envSignIn) remaining.push(ENVIRONMENT_SIGN_IN);
  if (app === "codex") remaining.push(...await codexCopies(look));
  stopIfCancelled(look.signal);
  return { remaining, ...appSignOutRunning(app, look.rows, await ownSignInLives(look.home, app)) };
}

export function appSignOutRunning(app: string, rows: readonly HostedAgents[] | undefined, own: ReadonlySet<string> | undefined): Pick<AppSignOutResult, "running" | "inventoryUnknown"> {
  const live = running(rows, app, own);
  return { running: live ?? [], inventoryUnknown: live === undefined };
}
