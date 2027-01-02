/** The sign-ins that single agents of this computer have for themselves (core's seat-sign-in.ts). Their Manager ends one together with its
 *  agent. The service finishes what a Manager or a command left, and the person can sign one out under Agent apps. */
import { basename, dirname } from "node:path";
import { registry, type Connector, type SeatOwnSignIn } from "@cotal-ai/core";
import { endSeatSignIn, findSeatSignIns, removeSeatSignIn, seatSignInOwed, type SeatSignIn } from "@cotal-ai/core/seat-sign-in";
import { CommandFailure, materializeFromManifest } from "@cotal-ai/workspace";
import { pause } from "./cancelled.js";
import { daemonManagerRoots } from "./manager-root.js";

const LOOK_MS = 60_000;
/** How long a person's own sign-out waits for the last of the agent's program. */
const AGENT_GONE_MS = 20_000;

/** One of them, as Agent apps lists it. */
export interface OwnSignIn {
  readonly id: string;
  readonly space: string;
  readonly agent: string;
  /** The life of the agent that it serves. Absent while it waits for its start or for its removal. */
  readonly lifecycleUid?: string;
}

/** Only Managers of the background service have such agents. Their folders are read from the disk, so a space that isn't listed any more counts too. */
async function signIns(home: string): Promise<{ readonly found: SeatSignIn[]; readonly unread: string[] }> {
  const all = (await daemonManagerRoots(home)).map(findSeatSignIns);
  return { found: all.flatMap(({ found }) => found), unread: all.flatMap(({ unread }) => unread) };
}

/** A seat home lies in the folder of its connector's name. */
const appOfHome = (home: string): string => basename(dirname(home));
const appOf = ({ home }: SeatSignIn): string => appOfHome(home);
const lifeOf = ({ state }: SeatSignIn): string | undefined => state.kind === "life" ? state.lifecycleUid : undefined;

/** `unread` has the folders of those whose agent can't be told. */
export async function ownSignIns(home: string, app: string): Promise<{ readonly list: OwnSignIn[]; readonly unread: string[] }> {
  const { found, unread } = await signIns(home);
  return { unread: unread.filter(folder => appOfHome(folder) === app), list: found.filter(one => appOf(one) === app).map(one => {
    const lifecycleUid = lifeOf(one);
    return { id: basename(one.home), space: one.space, agent: one.name, ...(lifecycleUid ? { lifecycleUid } : {}) };
  }) };
}

/** What the connector brings for it, or nothing where it can't be loaded or has none. Then the sign-in stays and is listed. */
async function connectorPart(app: string): Promise<SeatOwnSignIn | undefined> {
  try {
    const loaded = registry.all().find(ext => ext.kind === "connector" && ext.name === app) ?? await materializeFromManifest({ kind: "connector", name: app });
    return (loaded as Connector).ownSignIn;
  } catch { return undefined; }
}

/** `path` is where the apps of this account are found. */
async function remove(one: SeatSignIn, path: () => Promise<string>): Promise<Awaited<ReturnType<typeof removeSeatSignIn>> | "no-connector"> {
  const part = await connectorPart(appOf(one));
  return part ? removeSeatSignIn(one, part.credentials, async () => part.signOut(one.home, { resolvedPath: await path() })) : "no-connector";
}

/** Finish every one that is ending, and every one that was made for a start which nobody can make any more. One that serves an agent stays,
 *  whatever became of that agent: whether it ended for good is for its Manager to say. One that can't be changed now doesn't keep the others. */
export async function clearOwnSignIns(home: string, path: () => Promise<string>): Promise<void> {
  const failed: unknown[] = [];
  for (const one of (await signIns(home)).found) {
    try {
      const owed = seatSignInOwed(one);
      if (owed) await remove(owed, path);
    } catch (error) { failed.push(error); }
  }
  if (failed.length) throw failed[0];
}

export function watchOwnSignIns(home: string, path: () => Promise<string>, log: (line: string) => void): { readonly close: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined, closed = false, said = false;
  const again = (): void => { if (!closed) timer = setTimeout(() => { void look(); }, LOOK_MS).unref(); };
  const look = async (): Promise<void> => {
    try { await clearOwnSignIns(home, path); said = false; }
    catch (error) {
      if (!said) log(`daemon: not every sign-in that an agent had for itself could be removed yet: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
      said = true;
    }
    again();
  };
  again();
  return { close: () => { closed = true; clearTimeout(timer); } };
}

/** The person removed this space from this computer, so its agents don't come back. What is marked here is then taken away by the service.
 *  The removal stands either way: one that can't be marked stays and is listed. */
export async function endOwnSignInsOf(home: string, space: string): Promise<void> {
  const { found } = await signIns(home).catch(() => ({ found: [] }));
  for (const one of found) {
    if (one.space !== space || one.state.kind === "removing") continue;
    try { endSeatSignIn(one); } catch { /* As said above. */ }
  }
}

/** Sign one out because the person asked for it. Its agent is stopped for good first. Where that can't be confirmed, no start can use the
 *  sign-in any more, and it goes once the agent's program has ended. */
export async function signOutOwnSignIn(app: string, id: string, { home, path, stop }: {
  readonly home: string; readonly path: () => Promise<string>; readonly stop?: (space: string, lifecycleUid: string) => Promise<void>;
}): Promise<void> {
  const look = async (): Promise<SeatSignIn | undefined> => (await signIns(home)).found.find(one => appOf(one) === app && basename(one.home) === id);
  const first = await look(), life = first && lifeOf(first);
  if (!first) return;
  // One that is asleep or has ended has nothing to stop.
  if (life && stop) await stop(first.space, life).catch(() => {});
  for (const until = Date.now() + AGENT_GONE_MS; ;) {
    const now = await look();
    // Its Manager was faster, and a new one may lie there already.
    if (!now || now.pid !== first.pid || now.at !== first.at) return;
    const ending = now.state.kind === "ending" || now.state.kind === "removing" ? now : endSeatSignIn(now);
    const done = ending && await remove(ending, path);
    if (done === "removed") return;
    if (done === "no-connector" || Date.now() > until) throw new CommandFailure("unknown", "OPERATION_UNKNOWN",
      `No agent can start with this sign-in any more, but it is still on this computer, because ${done === "no-connector"
        ? "Cotal can't load its part for this app right now. Cotal keeps trying." : `${first.name} may still be running. It goes when that agent has ended.`}`);
    await pause(500);
  }
}
