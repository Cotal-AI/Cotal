/**
 * `cotal spawn --own-sign-in`: the person signs in to the agent app for one agent, in this terminal, and the manager of this computer's
 * background service starts that agent with it. It is there for a computer on which agents can't use the person's own sign-in.
 *
 * The app gets the terminal directly, so its link and code are seen by nobody else. Core's seat-sign-in.ts marks whose the sign-in is: first
 * it waits for this launch alone, then it is tied to the life that the manager names when it accepts. If that doesn't happen, it goes again.
 */
import { awaitSeatStart, beginSeatSignIn, bindSeatSignIn, endSeatSignIn, namedSeatHomeDir, readSeatSignIn, removeSeatSignIn, removeSeatStore, SeatSignInTaken,
  seatSignInOwed, type Connector, type FlagValues, type SeatOwnSignIn, type SeatSignIn } from "@cotal-ai/core";
import { CommandFailure, daemonManagerRoot, homeCotalDir, inputDisabledByFlag, installedProviderPackage, resolvedWindowsCodex, resolveMeshTarget } from "@cotal-ai/workspace";
import { materializeExtension } from "../ext-loader.js";
import { namePresence, whereAgentRuns } from "../lib/manager-choice.js";
import { harnessPrograms } from "../lib/spawn-defaults.js";
import { readUpdateManagerIdentity } from "../lib/update-managers.js";
import { c, stderrLine } from "../ui.js";
import type { spawnFlags } from "./spawn-flags.js";
import { launchManagedPersona, type OwnSignInLaunch } from "./spawn-managed-launch.js";

type SpawnValues = FlagValues<typeof spawnFlags>;

const refuse = (message: string, remedy?: string, code: "USAGE_INVALID" | "UNSUPPORTED" | "CONFLICT" | "TARGET_UNAVAILABLE" | "DEPENDENCY_UNAVAILABLE" | "PERMISSION_DENIED" = "USAGE_INVALID"): CommandFailure =>
  new CommandFailure("refused", code, message, { ...(remedy ? { remedy } : {}), selfContained: true });

/** What can be told from the command line alone. An agent finds its own identity in its environment, and it has no person's terminal. That
 *  keeps an agent from starting this by mistake. It is no protection, because a program can take those variables away. */
export function checkOwnSignIn(values: SpawnValues): void {
  if (!values["own-sign-in"]) return;
  if (["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE", "COTAL_NAME", "COTAL_ID", "COTAL_ACCEPTED_TOKEN"].some((key) => process.env[key]))
    throw refuse("only a person can sign in to an agent app, in a terminal of their own", "ask the person who uses this computer to start this agent", "PERMISSION_DENIED");
  const beside = (["foreground", "on", "creds", "json", "plain", "dry-run", "live-only", "expires-in", "expires-at", "enrollment-file", "resume"] as const).filter((flag) => values[flag] !== undefined && values[flag] !== false);
  if (beside.length) throw refuse(`--own-sign-in starts a new agent through the background service on this computer, and it can't be combined with --${beside.join(" or --")}`, `omit --${beside.join(" and --")}`);
  if (!values.name?.trim() || !(values.agent ?? values.harness)?.trim()) throw refuse("--own-sign-in needs the agent's name and its app", "add --name <name> and --agent <app>, such as --agent codex");
  if (inputDisabledByFlag() || !process.stdin.isTTY || !process.stdout.isTTY) throw refuse("--own-sign-in needs a terminal in which you can sign in", "run it in a terminal window, without --no-input");
}

/** The manager that the background service runs for the space. That service also looks after a sign-in which nobody came to use. */
function managerHere(space: string): { root: string; instanceId: string } {
  const root = daemonManagerRoot(space, homeCotalDir());
  try { return { root, instanceId: readUpdateManagerIdentity(root, space) }; }
  catch { throw refuse(`the background service on this computer runs no agents in space "${space}"`, "connect this computer to the space first, then start the agent again", "TARGET_UNAVAILABLE"); }
}

/** An agent that runs or sleeps under this name keeps it, and it works in the folder that the sign-in would go to. So nobody signs in for
 *  one that can't start, or while the space doesn't list the manager that would start it. One that is listed and doesn't answer counts as
 *  free here: no start follows then, and the sign-in goes again. */
async function refuseTakenName(target: { space: string; server?: string }, manager: string, name: string): Promise<void> {
  let taken: "online" | "asleep" | undefined;
  try {
    taken = await namePresence(target, name);
    if (!taken) {
      const { runsOn, custodian } = await whereAgentRuns(target, name, manager);
      if (runsOn) taken = "online";
      else if (!custodian) throw new Error("the manager of this computer isn't listed");
    }
  } catch { throw refuse(`Cotal couldn't check whether space "${target.space}" already has an agent named "${name}"`, "try again in a moment", "TARGET_UNAVAILABLE"); }
  if (taken) throw refuse(`an agent named "${name}" ${taken === "asleep" ? "is asleep and still holds its name" : "is already running"} in space "${target.space}"`, "end that agent first, or choose another --name", "CONFLICT");
}

/** Take away what an earlier command or agent of this name left, if it has to go anyway. */
async function clearEarlier(home: string, name: string, own: SeatOwnSignIn, signOut: () => Promise<void>): Promise<void> {
  let found: SeatSignIn | undefined;
  try { found = readSeatSignIn(home); }
  catch { throw refuse(`Cotal can't read which agent the sign-in for "${name}" belongs to, so it changed nothing`, "choose another --name", "CONFLICT"); }
  if (!found) return;
  const owed = seatSignInOwed(found);
  if (owed && await removeSeatSignIn(owed, own.credentials, signOut) === "removed") return;
  if (found.state.kind === "life") throw refuse(`an agent named "${name}" already has a sign-in of its own in this space`, "end that agent first, or choose another --name", "CONFLICT");
  throw refuse(owed ? `the sign-in of an earlier agent named "${name}" hasn't been removed yet` : `another command is already signing in for an agent named "${name}"`, "try again in a moment, or choose another --name", "CONFLICT");
}

/** End a sign-in that no agent came to use, and wait a few seconds for a program that still had it. */
async function giveUp(found: SeatSignIn, own: SeatOwnSignIn, signOut: () => Promise<void>): Promise<boolean> {
  // Its state may have moved on. Another program that has it already finishes on its own.
  const now = readSeatSignIn(found.home);
  if (!now || now.pid !== found.pid || now.at !== found.at) return now === undefined;
  const ending = now.state.kind === "ending" || now.state.kind === "removing" ? now : endSeatSignIn(now);
  for (const until = Date.now() + 5_000; ending;) {
    const done = await removeSeatSignIn(ending, own.credentials, signOut);
    if (done === "removed") return true;
    if (done === "left" || Date.now() > until) return false;
    await new Promise((next) => setTimeout(next, 250));
  }
  return false;
}

/** The app itself, and which of its programs to run: as for a launch in this terminal. */
async function appFor(agent: string) {
  const connector = await materializeExtension<Connector>({ kind: "connector", name: agent });
  const own = connector.ownSignIn, title = connector.install?.title ?? connector.name;
  if (!own) throw refuse(`${title} agents can't have a sign-in of their own`, "omit --own-sign-in", "UNSUPPORTED");
  const unavailable = own.unavailable();
  if (unavailable) throw refuse(unavailable, "omit --own-sign-in", "UNSUPPORTED");
  const { binaries, missing } = harnessPrograms(connector, installedProviderPackage(connector));
  if (missing.length) throw refuse(`${title} isn't installed on this computer`, `install ${title} first`, "DEPENDENCY_UNAVAILABLE");
  return { own, title, programs: { resolvedBinaries: { ...resolvedWindowsCodex().resolvedBinaries, ...binaries } } };
}

export async function spawnWithOwnSignIn(values: SpawnValues, positionals: string[], events: boolean | undefined, launchOptions: Record<string, string> | undefined): Promise<void> {
  const name = values.name!.trim(), agent = values.agent!.trim();
  const target = resolveMeshTarget(process.cwd(), { space: values.space, server: values.server });
  // Without sign-in nothing confirms there which agent a life belongs to.
  if (target.mode === "open") throw refuse(`space "${target.space}" runs without sign-in, and an agent can't have a sign-in of its own there`, "use a space that people sign in to", "UNSUPPORTED");
  const manager = managerHere(target.space), { own, title, programs } = await appFor(agent);
  const home = namedSeatHomeDir(manager.root, agent, target.space, name), signOut = (): Promise<void> => own.signOut(home, programs);
  let signedIn: SeatSignIn | undefined, life: string | undefined, bound = false;
  const launch: OwnSignInLaunch = {
    async signIn() {
      await refuseTakenName({ space: target.space, server: values.server }, manager.instanceId, name);
      await clearEarlier(home, name, own, signOut);
      for (const line of [
        `You are about to sign in to ${title} for "${name}" only. Your own ${title} sign-in isn't used or changed.`,
        `It lasts as long as this agent. When you end "${name}" for good, Cotal signs it out and deletes it. It can't be renewed for the same agent.`,
      ]) stderrLine("", line, c.dim);
      try { signedIn = beginSeatSignIn(manager.root, agent, target.space, name, own.credentials); }
      catch (error) {
        if (error instanceof SeatSignInTaken) throw refuse(`an agent named "${name}" has already used another ${title} sign-in in this space`, "choose another --name", "CONFLICT");
        throw error;
      }
      try { await own.signIn(home, programs); }
      catch (error) { throw refuse(`${(error as Error).message} No agent was started.`, "run the command again", "UNSUPPORTED"); }
      signedIn = awaitSeatStart(signedIn) ?? signedIn;
    },
    accepted({ managerInstanceId, allocation }) {
      if (!signedIn || managerInstanceId !== manager.instanceId || allocation?.name !== name) return;
      life = allocation.lifecycleUid;
      try { bound = bindSeatSignIn(signedIn, life); } catch { /* The agent then finds that it isn't its own and doesn't start. */ }
    },
  };
  let over = false;
  try {
    await launchManagedPersona({ ...values, on: manager.instanceId }, positionals, events, launchOptions, undefined, launch);
  } catch (error) {
    // An agent that may be running keeps its sign-in. Its end takes that away.
    over = error instanceof CommandFailure && (error.outcome === "refused" || (error.outcome === "failed" && error.native?.code === "failed"));
    throw error;
  } finally {
    // That life never began, and its Manager may have cleaned up before the note of this sign-in was there.
    if (over && life) removeSeatStore(manager.root, life);
    if (signedIn && (over || !bound)) {
      const gone = await giveUp(signedIn, own, signOut).catch(() => false);
      stderrLine("", gone ? `The ${title} sign-in for "${name}" was deleted from this computer again.` : `The ${title} sign-in for "${name}" can't be used any more. Cotal hasn't deleted it yet.`, c.dim);
    }
  }
}
