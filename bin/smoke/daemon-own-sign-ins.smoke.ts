/**
 * The sign-ins that single agents have for themselves, as the background service looks after them (`bin/daemon/own-sign-ins.ts`).
 * It finishes what a Manager or a command left, ends those of a space that the person removed, and signs one out when the
 * person asks. The ordinary sign-out of the app leaves their agents alone. The folders are the service's own. The app and
 * its sign-out are stand-ins, every sign-in is made up, and an agent's program is a real process that takes its sign-in
 * as the real one does.
 *
 * Run: pnpm smoke:daemon-own-sign-ins
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { registry, type Connector } from "@cotal-ai/core";
import { awaitSeatStart, beginSeatSignIn, bindSeatSignIn, claimSeatSignIn, endSeatSignIn, hasSeatSignIn, readSeatSignIn, type SeatSignIn } from "@cotal-ai/core/seat-sign-in";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { isCommandFailure } from "@cotal-ai/workspace";
import { appSignOutState, ownSignInLives, stopReviewedAppAgents } from "../daemon/agent-app-sign-out.js";
import { parseDesktopRequest } from "../daemon/desktop.js";
import { daemonManagerRoot } from "../daemon/manager-root.js";
import { clearOwnSignIns, endOwnSignInsOf, ownSignIns, signOutOwnSignIn } from "../daemon/own-sign-ins.js";
import { parseRequest, type HostedAgents } from "../daemon/protocol.js";

const { check, finish } = createSuite();
const user = privateUserHome();
const home = join(user.dir, "service"), person = join(user.dir, "person"), AUTH = "auth.json";
for (const dir of [home, person]) mkdirSync(dir, { mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(user.dir, "config");
writeFileSync(join(person, AUTH), "the person's own");
const path = async (): Promise<string> => process.env.PATH ?? "";

const signedOut: string[] = [];
registry.register({
  kind: "connector", name: "codex", requires: ["node"], buildLaunch: () => ({ command: "true", args: [], env: {} }),
  ownSignIn: { credentials: AUTH, unavailable: () => undefined, signIn: async () => {}, signOut: async (folder) => { signedOut.push(basename(folder)); } },
} as Connector);

let lives = 0;
const lifeOf = new Map<string, string>();
/** Someone signed in for an agent, and its start hasn't come yet. */
function waiting(space: string, name: string, app = "codex"): SeatSignIn {
  const one = beginSeatSignIn(daemonManagerRoot(space, home), app, space, name, AUTH);
  writeFileSync(join(one.home, AUTH), "made up");
  return awaitSeatStart(one)!;
}
function serving(space: string, name: string, app?: string): SeatSignIn {
  const one = waiting(space, name, app), life = `${"l".repeat(24)}${String(++lives).padStart(2, "0")}`;
  lifeOf.set(name, life);
  if (!bindSeatSignIn(one, life)) throw new Error("the sign-in couldn't be tied to this life");
  return readSeatSignIn(one.home)!;
}
const gone = ({ home: folder }: SeatSignIn): boolean => !hasSeatSignIn(folder) && readdirSync(folder).length === 0;
const stays = ({ home: folder }: SeatSignIn, kind: string): boolean => readSeatSignIn(folder)?.state.kind === kind && existsSync(join(folder, AUTH));
const rename = (one: SeatSignIn, file: string): void => renameSync(one.file, join(dirname(one.file), file));
const names = (list: readonly { agent: string }[]): string => list.map(({ agent }) => agent).sort().join();

const program = join(user.dir, "agent.mjs");
writeFileSync(program, `const { claimSeatSignIn } = await import(process.argv[2]);\nconsole.log(await claimSeatSignIn(process.argv[3], process.argv[4], 5000));\nsetInterval(() => {}, 1000);\n`);
const programs: ChildProcess[] = [];
/** The agent's program, once it has its sign-in. */
async function runs(one: SeatSignIn): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), program, pathToFileURL(join(import.meta.dirname, "..", "..", "packages", "core", "src", "seat-sign-in.ts")).href, one.home, lifeOf.get(one.name)!],
    { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  programs.push(child);
  const [said] = await once(child.stdout!, "data") as [Buffer];
  if (said.toString().trim() !== "mine") throw new Error(`the agent's program didn't get its sign-in: ${said}`);
  return child;
}
async function ends(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
}

try {
  console.log("the repeated look");
  {
    const asleep = serving("acme", "asleep"), ended = serving("acme", "ended"), left = serving("left-space", "left"), now = waiting("acme", "now"), late = waiting("acme", "late"), closed = waiting("acme", "closed"), other = serving("acme", "other-app", "another");
    endSeatSignIn(ended);
    rename(late, `waiting-${Date.now() - 1_000}.json`);
    const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
    writeFileSync(closed.file, JSON.stringify({ ...JSON.parse(readFileSync(closed.file, "utf8")) as object, pid: dead }));
    const broken = serving("acme", "broken");
    writeFileSync(broken.file, "{");
    const { list, unread } = await ownSignIns(home, "codex");
    check("the list has every one of this app, also of a space that isn't on this computer any more", names(list) === "asleep,closed,ended,late,left,now", names(list));
    check("with the life that each one serves", list.find(({ agent }) => agent === "asleep")?.lifecycleUid === lifeOf.get("asleep") && list.find(({ agent }) => agent === "now")?.lifecycleUid === undefined, list);
    check("and the folder of one that can't be read", unread.join() === broken.home, unread);
    await clearOwnSignIns(home, path);
    check("an agent that sleeps keeps its sign-in, whoever looks", stays(asleep, "life") && stays(left, "life"));
    check("one whose agent ended for good goes, after the app's own sign-out", gone(ended) && signedOut.includes(basename(ended.home)), { left: readdirSync(ended.home), signedOut });
    check("so does one that nobody came to use in time, and one whose command ended", gone(late) && gone(closed), [readdirSync(late.home), readdirSync(closed.home)]);
    check("one that waits for its start stays", stays(now, "waiting"));
    check("one that can't be read stays as it is", readFileSync(broken.file, "utf8") === "{" && existsSync(join(broken.home, AUTH)));
    check("another app's isn't this app's matter", stays(other, "life"));
    check("the person's own sign-in is what it was", readFileSync(join(person, AUTH), "utf8") === "the person's own");
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const stuck = serving("acme", "stuck"), next = serving("zebra", "next");
    endSeatSignIn(stuck);
    endSeatSignIn(next);
    chmodSync(dirname(stuck.file), 0o500);
    const failed = await clearOwnSignIns(home, path).then(() => undefined, (error: NodeJS.ErrnoException) => error.code);
    check("one that can't be changed doesn't keep the others", failed === "EACCES" && gone(next) && existsSync(join(stuck.home, AUTH)), { failed, left: readdirSync(next.home) });
    chmodSync(dirname(stuck.file), 0o700);
    await clearOwnSignIns(home, path);
    check("and goes at the next look", gone(stuck), readdirSync(stuck.home));
  }

  console.log("a space that the person removes");
  {
    const first = serving("notes", "first"), second = waiting("notes", "second"), elsewhere = serving("acme", "elsewhere");
    await endOwnSignInsOf(home, "notes");
    check("no agent can start with a sign-in of that space any more", stays(first, "ending") && stays(second, "ending") && await claimSeatSignIn(first.home, lifeOf.get("first"), 0) === "ending");
    check("those of other spaces stay", stays(elsewhere, "life"));
    await clearOwnSignIns(home, path);
    check("and the next look removes them", gone(first) && gone(second), [readdirSync(first.home), readdirSync(second.home)]);
  }

  console.log("Sign out, for one agent");
  {
    const one = serving("acme", "running"), child = await runs(one), asked: string[] = [];
    await signOutOwnSignIn("codex", basename(one.home), { home, path, stop: async (space, life) => { asked.push(`${space} ${life}`); await ends(child); } });
    check("its agent is stopped for good, and then the sign-in goes", asked.join() === `acme ${lifeOf.get("running")}` && gone(one) && signedOut.at(-1) === basename(one.home), { asked, left: readdirSync(one.home) });
    const sleeper = serving("acme", "sleeper");
    await signOutOwnSignIn("codex", basename(sleeper.home), { home, path, stop: async () => { throw new Error("no such agent runs here"); } });
    check("one that sleeps has nothing to stop, and its sign-in goes", gone(sleeper), readdirSync(sleeper.home));
    check("afterwards it doesn't go on with another one", await claimSeatSignIn(sleeper.home, lifeOf.get("sleeper"), 0) === "lost");
    const before = readdirSync(daemonManagerRoot("acme", home), { recursive: true }).length;
    await signOutOwnSignIn("codex", "acme-nobody-0123456789ab", { home, path, stop: async () => { throw new Error("never"); } });
    check("one that isn't there any more changes nothing", readdirSync(daemonManagerRoot("acme", home), { recursive: true }).length === before);
  }
  {
    const one = serving("acme", "stubborn"), child = await runs(one), began = Date.now();
    const failure = await signOutOwnSignIn("codex", basename(one.home), { home, path, stop: async () => { throw new Error("the stop wasn't confirmed"); } }).then(() => undefined, (error: unknown) => error);
    check("where the stop can't be confirmed, the answer says what is left", isCommandFailure(failure) && failure.code === "OPERATION_UNKNOWN" && failure.message.includes("No agent can start with this sign-in any more") && failure.message.includes("stubborn may still be running") && Date.now() - began < 40_000, failure);
    check("the sign-in stays while the agent's program runs", stays(one, "ending") && !signedOut.includes(basename(one.home)));
    await ends(child);
    await clearOwnSignIns(home, path);
    check("and goes once that program has ended", gone(one), readdirSync(one.home));
    const unloaded = serving("acme", "unloaded", "not-installed"), why = await signOutOwnSignIn("not-installed", basename(unloaded.home), { home, path }).then(() => undefined, (error: unknown) => error);
    check("where the app's part is missing, the answer says that", isCommandFailure(why) && why.message.includes("Cotal can't load its part for this app") && stays(unloaded, "ending"), why);
  }

  console.log("the app's ordinary sign-out");
  {
    const one = serving("acme", "writer"), agent = { application: "codex", state: "running", cwd: home, startedAt: new Date().toISOString() } as const;
    const rows = (...agents: { name: string; lifecycleUid: string }[]): HostedAgents[] => [{ state: "read", space: "acme", observedAt: new Date().toISOString(), agents: agents.map((who) => ({ ...agent, ...who })) }];
    const both = rows({ name: "writer", lifecycleUid: lifeOf.get("writer")! }, { name: "reader", lifecycleUid: "reader" });
    const state = await appSignOutState("codex", { rows: both, home, signedOut: async () => true, envSignIn: false });
    check("names an agent with a sign-in of its own as what is left", state.remaining.includes("writer, which has a Codex sign-in of its own"), state.remaining);
    check("and counts only the others among the agents to stop", JSON.stringify(state.running) === JSON.stringify([{ space: "acme", lifecycleUid: "reader" }]), state.running);
    let live = both;
    const stopped: string[] = [];
    await stopReviewedAppAgents({ op: "agent-app-sign-out", name: "codex", stop: [{ space: "acme", lifecycleUid: "reader" }] }, { home, inventory: async () => live, stop: async (_space, life) => { stopped.push(life); live = rows({ name: "writer", lifecycleUid: lifeOf.get("writer")! }); } });
    check("it stops those and leaves that one running", stopped.join() === "reader" && stays(one, "life"), stopped);
    check("their lives are what tells them apart", (await ownSignInLives(home, "codex"))?.has(lifeOf.get("writer")!) === true && !(await ownSignInLives(home, "codex"))?.has("reader"));
  }

  console.log("the request");
  {
    const own = "acme-writer-0123456789ab", request = { op: "agent-app-sign-out", name: "codex", own } as const;
    const line = (body: object): boolean => parseRequest(JSON.stringify({ v: 1, id: "proof", appVersion: "0.256.0", op: "agent-app-sign-out", name: "codex", ...body })).ok;
    check("the window can ask for one of them", JSON.stringify(parseDesktopRequest(request)) === JSON.stringify(request) && line({ own }));
    check("and for nothing else beside it", !line({ own, check: true }) && !line({ own, stop: [] }));
    const refused = ["../other", "a/b", "", "A B", "x".repeat(81), 7, null].map((bad) => { try { parseDesktopRequest({ ...request, own: bad }); return false; } catch { return !line({ own: bad }); } });
    check("a name that is no folder of an agent is refused", refused.every(Boolean), refused);
  }
} finally {
  await Promise.all(programs.map(ends));
  rmSync(home, { recursive: true, force: true });
  user.restore();
}
finish();
