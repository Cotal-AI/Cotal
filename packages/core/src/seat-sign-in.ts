/**
 * A harness sign-in that belongs to one agent and not to the person's own programs. It lies in the agent's seat home
 * ({@link namedSeatHomeDir}), and a mark beside it says what may happen to it. The state of the mark is the name of its
 * file and every step is one rename, so when two programs reach for it only one of them gets it:
 *
 *   signing-in                 the person is signing in, in the terminal of the command that asked for it
 *   waiting-<time>             signed in, for the one start that this same command makes, until then
 *   life-<lifecycle uid>       it serves this life of the agent and no other
 *   ending                     no start may use it any more, and it has to go
 *   removing-<pid>-<time>      a program is removing it
 *
 * A mark that can't be read belongs to nobody: nothing starts with the sign-in and nothing is deleted. A life that got one
 * keeps a note of it in its seat store, which goes with that life. So once the sign-in is gone, the agent doesn't go on with
 * another one. The mark keeps agents apart. It is no protection against other programs of the same account on this computer.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileReplacer } from "./replace-file.js";
import { hardenPrivate, writePrivateRecord } from "./secret-fs.js";
import { namedSeatHomeDir, seatStoreDir } from "./seat-store.js";

const FOLDER = ".cotal-own-sign-in";
/** The agent's program that reads the sign-in. It is the proof that nobody reads it any more. */
const HOLDER = "holder.json";
/** The note in a life's seat store that it got a sign-in of its own. It says nothing else. */
const NOTE = "own-sign-in.json";
const LIFE = /^[a-z0-9]{26,32}$/;
/** The name of a file that lies in the seat home itself. */
const FILE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SIGN_IN_WITHIN_MS = 60 * 60_000;
const START_WITHIN_MS = 10 * 60_000;
const REMOVE_WITHIN_MS = 5 * 60_000;

export type SeatSignInState =
  | { readonly kind: "signing-in" | "ending" }
  | { readonly kind: "waiting"; readonly until: number }
  | { readonly kind: "life"; readonly lifecycleUid: string }
  | { readonly kind: "removing"; readonly pid: number; readonly since: number };

export interface SeatSignIn {
  /** The agent's seat home. */
  readonly home: string;
  /** The mark, under the name of its state. */
  readonly file: string;
  readonly state: SeatSignInState;
  readonly space: string;
  readonly name: string;
  /** The file in the seat home that the harness keeps the sign-in in. */
  readonly credentials: string;
  /** The command in which the person signed in, and when that began. */
  readonly pid: number;
  readonly at: number;
}

/** There is a mark, and it doesn't say whose the sign-in is. */
export class SeatSignInUnreadable extends Error {
  constructor() { super("Cotal can't read which agent this sign-in belongs to"); }
}

function fileOf(state: SeatSignInState): string {
  if (state.kind === "waiting") return `waiting-${state.until}.json`;
  if (state.kind === "life") return `life-${state.lifecycleUid}.json`;
  return state.kind === "removing" ? `removing-${state.pid}-${state.since}.json` : `${state.kind}.json`;
}

function stateOf(file: string): SeatSignInState | undefined {
  if (file === "signing-in.json" || file === "ending.json") return { kind: file === "ending.json" ? "ending" : "signing-in" };
  const waiting = /^waiting-(\d{13})\.json$/.exec(file);
  if (waiting) return { kind: "waiting", until: Number(waiting[1]) };
  const life = /^life-([a-z0-9]+)\.json$/.exec(file)?.[1];
  if (life && LIFE.test(life)) return { kind: "life", lifecycleUid: life };
  const removing = /^removing-(\d{1,10})-(\d{13})\.json$/.exec(file);
  return removing ? { kind: "removing", pid: Number(removing[1]), since: Number(removing[2]) } : undefined;
}

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const number = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Whether this process has ended for certain. A number that another program got since counts as running. */
function ended(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return codeOf(error) === "ESRCH";
  }
}

/** Whether the agent of this seat home has a mark, without reading it. */
export function hasSeatSignIn(home: string): boolean {
  try {
    lstatSync(join(home, FOLDER));
    return true;
  } catch (error) {
    return codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR";
  }
}

function contentOf(home: string, file: string): Pick<SeatSignIn, "space" | "name" | "credentials" | "pid" | "at"> | undefined {
  const there = lstatSync(file);
  if (!there.isFile() || there.size > 4_096) return undefined;
  const { version, space, name, credentials, pid, at } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (version !== 1 || typeof space !== "string" || typeof name !== "string" || typeof credentials !== "string" || !FILE.test(credentials) || !number(pid) || !number(at)) return undefined;
  return namedSeatHomeDir(rootOf(home), basename(dirname(home)), space, name) === resolve(home) ? { space, name, credentials, pid, at } : undefined;
}

/** The mark in a seat home, or undefined where there is none. Throws {@link SeatSignInUnreadable}. */
export function readSeatSignIn(home: string): SeatSignIn | undefined {
  const folder = join(home, FOLDER);
  for (let attempt = 0; hasSeatSignIn(home); attempt++) {
    try {
      const names = lstatSync(folder).isDirectory() ? readdirSync(folder).filter((name) => name !== HOLDER) : [];
      const state = names.length === 1 ? stateOf(names[0]!) : undefined, file = join(folder, names[0] ?? "");
      const content = state && contentOf(home, file);
      if (content) return { home, file, state, ...content };
    } catch { /* It may have been renamed in between. */ }
    // While another program takes a step, the folder can show both names or none.
    if (attempt === 10) throw new SeatSignInUnreadable();
    pause(20);
  }
  return undefined;
}

/** Take one step, or answer undefined when another program took one first. */
function step(found: SeatSignIn, state: SeatSignInState): SeatSignIn | undefined {
  const file = join(dirname(found.file), fileOf(state));
  try {
    fileReplacer(1_000)(found.file, file);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
  return { ...found, file, state };
}

/** An agent of this name has used another sign-in in its seat home. It may still run, and that one may be the person's own. */
export class SeatSignInTaken extends Error {
  constructor() { super("An agent with this name already used another sign-in here"); }
}

/** Mark the seat home of an agent that doesn't exist yet, before the person signs in. Throws where a mark already is. */
export function beginSeatSignIn(root: string, subdir: string, space: string, name: string, credentials: string): SeatSignIn {
  const home = namedSeatHomeDir(root, subdir, space, name), made = join(home, `${FOLDER}-new-${process.pid}`);
  if (lstatSync(join(home, credentials), { throwIfNoEntry: false })) throw new SeatSignInTaken();
  mkdirSync(home, { recursive: true });
  hardenPrivate(home, "dir");
  rmSync(made, { recursive: true, force: true });
  mkdirSync(made, { mode: 0o700 });
  const at = Date.now(), state = { kind: "signing-in" } as const;
  try {
    writePrivateRecord(join(made, fileOf(state)), `${JSON.stringify({ version: 1, space, name, credentials, pid: process.pid, at })}\n`);
    // A folder never takes the place of one that holds something, so of two commands only one gets here.
    renameSync(made, join(home, FOLDER));
  } catch (error) {
    rmSync(made, { recursive: true, force: true });
    throw error;
  }
  return { home, file: join(home, FOLDER, fileOf(state)), state, space, name, credentials, pid: process.pid, at };
}

/** The person has signed in. From here the sign-in waits for its start, and not for long. */
export const awaitSeatStart = (found: SeatSignIn): SeatSignIn | undefined => step(found, { kind: "waiting", until: Date.now() + START_WITHIN_MS });

/** The folder that a seat home lies in two levels below. */
const rootOf = (home: string): string => resolve(home, "..", "..", "..");

/** Tie a waiting sign-in to the life that its start was given. False when it waited too long or is being removed. */
export function bindSeatSignIn(found: SeatSignIn, lifecycleUid: string): boolean {
  if (found.state.kind !== "waiting" || Date.now() > found.state.until) return false;
  // The note comes first. Whatever becomes of the sign-in from here, this life goes on with no other one.
  const store = seatStoreDir(rootOf(found.home), lifecycleUid);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writePrivateRecord(join(store, NOTE), "{}\n");
  return step(found, { kind: "life", lifecycleUid }) !== undefined;
}

/** Whether this life had a sign-in of its own that is gone. Then it doesn't start any more. */
export function seatSignInLost(home: string, lifecycleUid: string | undefined): boolean {
  if (lifecycleUid === undefined || !LIFE.test(lifecycleUid) || hasSeatSignIn(home)) return false;
  try {
    lstatSync(join(seatStoreDir(rootOf(home), lifecycleUid), NOTE));
    return true;
  } catch (error) {
    return codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR";
  }
}

/** From here no start may use it. {@link removeSeatSignIn} then takes it away. */
export const endSeatSignIn = (found: SeatSignIn): SeatSignIn | undefined => step(found, { kind: "ending" });

export type SeatSignInClaim = "mine" | "signing-in" | "waiting" | "ending" | "other-life" | "gone" | "lost" | "unreadable";

/** Called by the agent's own program before it uses the sign-in in its seat home: whether that one is this life's, or why not, or
 *  undefined where there is none and this life never had one. A start can be faster than the command that asked for it, so a waiting one gets `withinMs`. */
export async function claimSeatSignIn(home: string, lifecycleUid: string | undefined, withinMs: number): Promise<SeatSignInClaim | undefined> {
  const until = Date.now() + withinMs;
  for (let seen = false; ; seen = true) {
    let found: SeatSignIn | undefined;
    try { found = readSeatSignIn(home); } catch { return "unreadable"; }
    if (!found) return seatSignInLost(home, lifecycleUid) ? "lost" : seen ? "gone" : undefined;
    const { state } = found;
    if (state.kind === "signing-in") return "signing-in";
    if (state.kind === "ending" || state.kind === "removing") return "ending";
    if (state.kind === "life") {
      if (state.lifecycleUid !== lifecycleUid) return "other-life";
      // Whoever removes it looks for this after its own step. So either that one sees it, or the mark has changed by now.
      try { writePrivateRecord(join(dirname(found.file), HOLDER), `${JSON.stringify({ pid: process.pid, up: Math.floor(uptime()) })}\n`); } catch { /* The next look says why. */ }
      if (existsSync(found.file) && holder(found) === process.pid) return "mine";
    } else if (Date.now() >= until) return "waiting";
    await new Promise((done) => setTimeout(done, 100));
    if (Date.now() >= until + 1_000) return "unreadable";
  }
}

/** The program that holds the sign-in: its number, undefined where none ever did, or "unknown". */
function holder(found: SeatSignIn): number | "ended" | "unknown" | undefined {
  let text: string;
  try { text = readFileSync(join(dirname(found.file), HOLDER), "utf8"); } catch (error) { return codeOf(error) === "ENOENT" ? undefined : "unknown"; }
  try {
    const { pid, up } = JSON.parse(text) as Record<string, unknown>;
    if (!number(pid) || !number(up)) return "unknown";
    // A computer that has been up for less time than it had been then was restarted since. The clock can't say that, because it can be set.
    return uptime() < up || ended(pid) ? "ended" : pid;
  } catch {
    return "unknown";
  }
}

/** Whether nobody can finish what this mark says is going on. */
function abandoned({ state, pid, at }: SeatSignIn): boolean {
  if (state.kind === "signing-in") return ended(pid) || Date.now() > at + SIGN_IN_WITHIN_MS;
  if (state.kind === "waiting") return ended(pid) || Date.now() > state.until;
  return state.kind === "removing" && (ended(state.pid) || Date.now() > state.since + REMOVE_WITHIN_MS);
}

/** Remove a sign-in that is ending from this computer, once its agent's program has ended for certain: first the file, then the mark.
 *  The harness's own sign-out never runs for it, because at the maker that can end every other sign-in of the same account too.
 *  "left" says that it stays as it is, because it isn't ending, or another program has it, or the file is held. */
export function removeSeatSignIn(found: SeatSignIn): "removed" | "in-use" | "left" {
  if (found.state.kind !== "ending" && !(found.state.kind === "removing" && abandoned(found))) return "left";
  const held = holder(found);
  if (held !== undefined && held !== "ended") return "in-use";
  const mine = step(found, { kind: "removing", pid: process.pid, since: Date.now() });
  if (!mine) return "left";
  const gone = join(mine.home, `${FOLDER}-gone-${process.pid}`);
  try {
    rmSync(join(mine.home, mine.credentials), { force: true });
    fileReplacer(1_000)(dirname(mine.file), gone);
  } catch {
    try { endSeatSignIn(mine); } catch { /* It is taken up again once its time is over. */ }
    return "left";
  }
  rmSync(gone, { recursive: true, force: true });
  return "removed";
}

/** Whether this one has to go: it is ending, or nobody will finish what it waits for. One that serves an agent never does. */
export function seatSignInOwed(found: SeatSignIn): SeatSignIn | undefined {
  if (found.state.kind === "ending") return found;
  if (!abandoned(found)) return undefined;
  return found.state.kind === "removing" ? found : endSeatSignIn(found);
}

/** The marks of every seat home under `<root>/.cotal`, also of spaces and agents that nobody knows any more, and the seat homes whose
 *  mark can't be read. No link is followed. */
export function findSeatSignIns(root: string): { readonly found: SeatSignIn[]; readonly unread: string[] } {
  const folders = (at: string): string[] => {
    try { return readdirSync(at, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => join(at, item.name)); }
    catch { return []; }
  };
  const found: SeatSignIn[] = [], unread: string[] = [];
  for (const home of folders(join(resolve(root), ".cotal")).flatMap(folders).filter(hasSeatSignIn)) {
    try { const one = readSeatSignIn(home); if (one) found.push(one); } catch { unread.push(home); }
  }
  return { found, unread };
}

/** Those of them that can be read. */
export const listSeatSignIns = (root: string): SeatSignIn[] => findSeatSignIns(root).found;
