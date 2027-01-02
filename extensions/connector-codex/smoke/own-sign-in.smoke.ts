/**
 * A Codex sign-in that one agent has for itself. The mark beside it says which life of the agent may use it, and every
 * step of the mark is one rename (core's seat-sign-in.ts). The connector signs in and out in the agent's own folder,
 * and the agent's program uses what lies there only when the mark names its own life (own-sign-in.ts).
 *
 * Codex is a stand-in here: Node itself, with a file that it loads first. It writes down how it was called. Every
 * sign-in is made up. The agent's program is the real host, which ends right after it prepared the folder. A real Codex
 * with its model, the command line and the background service are shown by a trial on Windows.
 *
 * Run: pnpm smoke:codex-own-sign-in
 */
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { awaitSeatStart, beginSeatSignIn, bindSeatSignIn, claimSeatSignIn, endSeatSignIn, hasSeatSignIn, findSeatSignIns, readSeatSignIn, removeSeatSignIn, removeSeatStore,
  SeatSignInTaken, SeatSignInUnreadable, seatSignInOwed, type SeatSignIn } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/index.js";
import { codexSeatHome } from "../src/session.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-own-sign-in-")));
const space = "s", AUTH = "auth.json", MADE_UP = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "made-up" });
const ANOTHER = "b".repeat(26);
/** Every agent has a life of its own. */
const lifeOf = (name: string): string => createHash("sha256").update(name).digest("hex").slice(0, 26);
const own = codexConnector.ownSignIn!;

const thrown = (body: () => unknown): Error | undefined => { try { body(); return undefined; } catch (error) { return error as Error; } };
const rejected = async (body: () => Promise<unknown>): Promise<Error | undefined> => { try { await body(); return undefined; } catch (error) { return error as Error; } };
const begin = (name: string): SeatSignIn => beginSeatSignIn(root, "codex", space, name, AUTH);
/** Someone signed in for an agent of this name, and its start hasn't come yet. */
function waiting(name: string): SeatSignIn {
  const one = begin(name);
  writeFileSync(join(one.home, AUTH), MADE_UP);
  return awaitSeatStart(one)!;
}
/** The same, after the Manager named the agent's life. */
function serving(name: string): SeatSignIn {
  const one = waiting(name);
  if (!bindSeatSignIn(one, lifeOf(name))) throw new Error("the sign-in couldn't be tied to this life");
  return readSeatSignIn(one.home)!;
}
const kindOf = (home: string): string | undefined => readSeatSignIn(home)?.state.kind;
const there = (home: string): boolean => existsSync(join(home, AUTH));
/** Give the mark another state by hand, as time or another program would. */
function rename(one: SeatSignIn, file: string): SeatSignIn {
  renameSync(one.file, join(dirname(one.file), file));
  return readSeatSignIn(one.home)!;
}
const ended = childProcess.spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;

const saved = new Map(Object.entries(process.env));
const person = join(root, "person");
mkdirSync(person);
writeFileSync(join(person, AUTH), "the person's own");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.CODEX_HOME = person;

try {
  console.log("the mark");
  {
    const one = begin("first"), state = readSeatSignIn(one.home)!;
    check("while someone signs in, the mark says so and names the command", state.state.kind === "signing-in" && state.pid === process.pid && state.space === space && state.name === "first", state);
    check("a second command for the same name gets nothing and leaves the first one as it is", !!thrown(() => begin("first")) && readSeatSignIn(one.home)?.at === state.at && readdirSync(one.home).length === 1, readdirSync(one.home));
    check("the folder and the mark are for this account only", process.platform === "win32" || ((lstatSync(one.home).mode & 0o077) === 0 && (lstatSync(one.file).mode & 0o077) === 0));
    const next = awaitSeatStart(one)!;
    check("signed in, it waits for its start, ten minutes at most", next.state.kind === "waiting" && next.state.until > Date.now() + 9 * 60_000 && next.state.until <= Date.now() + 10 * 60_000, next.state);
    const bound = JSON.stringify({ kind: "life", lifecycleUid: lifeOf("first") });
    check("the start's answer ties it to that life", bindSeatSignIn(next, lifeOf("first")) && JSON.stringify(readSeatSignIn(one.home)?.state) === bound);
    check("and to no second one", !bindSeatSignIn(next, ANOTHER) && JSON.stringify(readSeatSignIn(one.home)?.state) === bound);
    check("one that serves a life never has to go by itself", seatSignInOwed(readSeatSignIn(one.home)!) === undefined && await removeSeatSignIn(readSeatSignIn(one.home)!, AUTH, async () => { throw new Error("never"); }) === "left");
  }
  {
    const home = codexSeatHome(root, space, "used-before");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, AUTH), "somebody's");
    check("a folder that holds another sign-in is not taken over", thrown(() => begin("used-before")) instanceof SeatSignInTaken && readFileSync(join(home, AUTH), "utf8") === "somebody's" && !hasSeatSignIn(home));
  }
  {
    const late = rename(waiting("late"), `waiting-${Date.now() - 1_000}.json`);
    check("one that waited too long is tied to nothing", !bindSeatSignIn(late, lifeOf("late")) && kindOf(late.home) === "waiting");
    check("and has to go", seatSignInOwed(late)?.state.kind === "ending");
    const one = waiting("raced");
    check("of a start and a removal only the first gets it: the removal", endSeatSignIn(one)?.state.kind === "ending" && !bindSeatSignIn(one, lifeOf("raced")) && kindOf(one.home) === "ending");
    const other = waiting("raced-2");
    check("or the start", bindSeatSignIn(other, lifeOf("raced-2")) && endSeatSignIn(other) === undefined && kindOf(other.home) === "life");
    const left = begin("left"), text = JSON.parse(readFileSync(left.file, "utf8")) as Record<string, unknown>;
    check("one whose command still runs stays", seatSignInOwed(left) === undefined && kindOf(left.home) === "signing-in");
    writeFileSync(left.file, JSON.stringify({ ...text, pid: ended }));
    check("one whose command ended in between has to go", seatSignInOwed(readSeatSignIn(left.home)!)?.state.kind === "ending");
  }

  console.log("who may use it");
  {
    const one = serving("claims"), { home } = one, mine = lifeOf("claims");
    check("an agent without one is told that there is none", await claimSeatSignIn(codexSeatHome(root, space, "nobody"), lifeOf("nobody"), 0) === undefined);
    check("the agent of this life gets it", await claimSeatSignIn(home, mine, 0) === "mine");
    check("also after a restart", await claimSeatSignIn(home, mine, 0) === "mine");
    check("another agent of the same name doesn't", await claimSeatSignIn(home, ANOTHER, 0) === "other-life");
    check("and neither does a start without a life", await claimSeatSignIn(home, undefined, 0) === "other-life");
    const ending = endSeatSignIn(one)!;
    check("once it is ending, its own agent doesn't get it either", await claimSeatSignIn(home, mine, 0) === "ending");
    check("it stays while a program still uses it", await removeSeatSignIn(ending, AUTH, async () => { throw new Error("never"); }) === "in-use" && there(home) && kindOf(home) === "ending");
    check("nobody starts while someone is signing in", await claimSeatSignIn(begin("busy").home, lifeOf("busy"), 0) === "signing-in");
    const early = waiting("early"), before = Date.now();
    setTimeout(() => bindSeatSignIn(early, lifeOf("early")), 400);
    check("a start that is faster than its command waits for it", await claimSeatSignIn(early.home, lifeOf("early"), 10_000) === "mine" && Date.now() - before >= 300);
    check("another start that came in between doesn't get it", await claimSeatSignIn(waiting("between").home, ANOTHER, 300) === "waiting");
  }

  console.log("a mark that can't be read");
  {
    const broken: [string, (one: SeatSignIn) => void][] = [
      ["is no JSON", (one) => writeFileSync(one.file, "{")],
      ["is empty", (one) => writeFileSync(one.file, "")],
      ["has a name that says nothing", (one) => renameSync(one.file, join(dirname(one.file), "something.json"))],
      ["was copied from another agent's folder", (one) => writeFileSync(one.file, readFileSync(one.file, "utf8").replace(one.name, "first"))],
      ["says two things", (one) => writeFileSync(join(dirname(one.file), "ending.json"), readFileSync(one.file))],
      ["is a folder without anything in it", (one) => rmSync(one.file)],
      ["is a file", (one) => { rmSync(dirname(one.file), { recursive: true }); writeFileSync(dirname(one.file), ""); }],
    ];
    for (const [index, [how, breakIt]] of broken.entries()) {
      const one = serving(`broken-${index}`), { home } = one;
      breakIt(one);
      const before = readdirSync(home, { recursive: true }).join();
      check(`one that ${how} lets nobody start and isn't touched`, hasSeatSignIn(home) && await claimSeatSignIn(home, lifeOf(one.name), 0) === "unreadable" && thrown(() => readSeatSignIn(home)) instanceof SeatSignInUnreadable
        && !!thrown(() => begin(`broken-${index}`)) && there(home) && readdirSync(home, { recursive: true }).join() === before, readdirSync(home, { recursive: true }));
    }
    const { found, unread } = findSeatSignIns(root), listed = found.map(({ name }) => name);
    check("the list has the others, and of these the folders", listed.includes("first") && listed.includes("claims") && !listed.some((name) => name.startsWith("broken-"))
      && unread.sort().join() === broken.map((_, index) => codexSeatHome(root, space, `broken-${index}`)).sort().join(), { listed, unread });
    const elsewhere = join(root, "elsewhere");
    beginSeatSignIn(elsewhere, "codex", space, "behind-a-link", AUTH);
    symlinkSync(join(elsewhere, ".cotal", "codex"), join(root, ".cotal", "linked"), "junction");
    check("and follows no link", !findSeatSignIns(root).found.some(({ name }) => name === "behind-a-link") && findSeatSignIns(elsewhere).found.length === 1);
  }

  console.log("the removal");
  {
    const one = endSeatSignIn(serving("goes"))!, order: string[] = [];
    check("the app's own sign-out comes first, then the file, then the mark", await removeSeatSignIn(one, AUTH, async () => { order.push(there(one.home) ? "file there" : "file gone", String(kindOf(one.home))); }) === "removed"
      && order.join() === "file there,removing" && readdirSync(one.home).length === 0, { order, left: readdirSync(one.home) });
    check("the agent that had it goes on with no other one", await claimSeatSignIn(one.home, lifeOf("goes"), 0) === "lost");
    check("a new agent with this name isn't kept from starting", await claimSeatSignIn(one.home, lifeOf("goes-2"), 0) === undefined);
    const late = waiting("too-late");
    await removeSeatSignIn(endSeatSignIn(late)!, AUTH, async () => {});
    check("an agent whose sign-in was taken away before its start could have it gets no other one either", !bindSeatSignIn(late, lifeOf("too-late")) && await claimSeatSignIn(late.home, lifeOf("too-late"), 0) === "lost");
    removeSeatStore(root, lifeOf("goes"));
    check("what says so goes together with that life", await claimSeatSignIn(one.home, lifeOf("goes"), 0) === undefined);
    check("afterwards someone can sign in for that name again", begin("goes").state.kind === "signing-in");
    const failing = endSeatSignIn(serving("fails"))!;
    check("a sign-out that fails keeps nothing here", await removeSeatSignIn(failing, AUTH, async () => { throw new Error("no answer from the maker"); }) === "removed" && readdirSync(failing.home).length === 0);
    const taken = endSeatSignIn(serving("taken"))!, busy = rename(taken, `removing-${process.pid}-${Date.now()}.json`);
    check("while one program removes it, another keeps out", seatSignInOwed(busy) === undefined && await removeSeatSignIn(busy, AUTH, async () => { throw new Error("never"); }) === "left" && there(busy.home));
    const gone = rename(busy, `removing-${ended}-${Date.now()}.json`);
    check("one whose remover ended is finished by the next", seatSignInOwed(gone) === gone && await removeSeatSignIn(gone, AUTH, async () => {}) === "removed" && readdirSync(gone.home).length === 0);
    if (process.platform !== "win32") {
      const linked = serving("linked");
      rmSync(join(linked.home, AUTH));
      symlinkSync(join(person, AUTH), join(linked.home, AUTH));
      let asked = false;
      check("a link to the person's own sign-in is taken away, and nobody is signed out", await removeSeatSignIn(endSeatSignIn(linked)!, AUTH, async () => { asked = true; }) === "removed" && !asked && readFileSync(join(person, AUTH), "utf8") === "the person's own");
    }
  }

  console.log("Codex's own sign-in and sign-out");
  const standIn = join(root, "stand-in.cjs"), calls = join(root, "calls.txt");
  // Node makes a full path of the first word that is no option of its own, and that is Codex's setting here.
  writeFileSync(standIn, `
    const fs = require("node:fs"), path = require("node:path");
    const args = [...process.execArgv, ...process.argv.slice(1, 2).map((word) => path.basename(word)), ...process.argv.slice(2)];
    const home = process.env.CODEX_HOME, mode = process.env.STAND_IN_CODEX, auth = path.join(home, "auth.json");
    fs.appendFileSync(process.env.STAND_IN_CALLS, JSON.stringify({ args, home, cwd: process.cwd(), secrets: Object.keys(process.env).filter((key) => /^(COTAL_|CODEX_ACCESS_TOKEN$|CODEX_API_KEY$)/i.test(key)) }) + "\\n");
    console.log("stand-in: open https://example.invalid/made-up-link");
    // Node would go on to its own work after this file, so this stands still.
    if (mode === "hangs") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    else {
      if (args.at(-1) === "login" && mode === "signs-in") fs.writeFileSync(auth, ${JSON.stringify(MADE_UP)});
      if (args.at(-1) === "logout") fs.rmSync(auth, { force: true });
      process.exit(mode === "refuses" ? 1 : 0);
    }
  `);
  interface Call { args: string[]; home: string; cwd: string; secrets: string[] }
  /** Run `body` with the stand-in as Codex, in an environment that holds an access token and an agent's identity. */
  async function withCodex<T>(mode: string, body: () => Promise<T>): Promise<{ result: T; calls: Call[] }> {
    const here = { COTAL_CODEX_BIN: process.execPath, NODE_OPTIONS: `--require ${JSON.stringify(standIn)}`, STAND_IN_CODEX: mode, STAND_IN_CALLS: calls, COTAL_NAME: "somebody", CODEX_ACCESS_TOKEN: "made-up", CODEX_API_KEY: "made-up" };
    const before = { ...process.env };
    writeFileSync(calls, "");
    Object.assign(process.env, here);
    try { return { result: await body(), calls: readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call) }; }
    finally { for (const key of Object.keys(here)) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; }
  }
  {
    const one = begin("codex"), said: string[] = [], write = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { said.push(String(chunk)); return (write as (...all: unknown[]) => boolean).call(process.stdout, chunk, ...rest); }) as typeof process.stdout.write;
    const login = await withCodex("signs-in", () => own.signIn(one.home, {})).finally(() => { process.stdout.write = write; });
    const [call] = login.calls;
    check("the sign-in runs in the agent's folder and keeps itself in a file there", login.calls.length === 1 && call!.args.join(" ") === `-c cli_auth_credentials_store="file" login` && call!.home === one.home && call!.cwd === one.home && there(one.home), login.calls);
    check("it gets no access token and no agent's identity from the environment", call!.secrets.length === 0, call!.secrets);
    check("what it prints goes to the terminal and not through Cotal", !said.join("").includes("made-up-link"), said);
    check("the variables are still there for whoever else needs them", process.env.CODEX_HOME === person);
    const logout = await withCodex("signs-out", () => own.signOut(one.home, {}));
    check("the sign-out does the same there", logout.calls.length === 1 && logout.calls[0]!.args.join(" ") === `-c cli_auth_credentials_store="file" logout` && logout.calls[0]!.home === one.home && logout.calls[0]!.secrets.length === 0 && !there(one.home), logout.calls);
    const refused = await withCodex("refuses", () => rejected(() => own.signIn(one.home, {})));
    check("a sign-in that is broken off says so", refused.result?.message === "The sign-in to Codex wasn't finished.", refused.result?.message);
    const keychain = await withCodex("keeps-it-elsewhere", () => rejected(() => own.signIn(one.home, {})));
    check("one that left no file in the folder is no sign-in for an agent", !!keychain.result?.message.startsWith("Codex doesn't keep its sign-in in a file on this computer"), keychain.result?.message);
    const before = Date.now(), hangs = await withCodex("hangs", () => own.signOut(one.home, {})), took = Date.now() - before;
    check("a sign-out that gets no answer ends after fifteen seconds", hangs.calls.length === 1 && took >= 14_000 && took < 40_000, took);
  }

  console.log("where the person's own sign-in can't be linked");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  {
    const real = { spawnSync: childProcess.spawnSync, platform: process.platform, systemRoot: process.env.SystemRoot };
    const put = (target: object, name: string, value: unknown): void => { Object.defineProperty(target, name, { value, configurable: true, enumerable: true, writable: true }); };
    const key = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock";
    /** On a Windows where Developer Mode is on or off, and for an account that may make no link. */
    const onWindows = <T>(mode: "on" | "off", body: () => T): T => {
      put(process, "platform", "win32");
      process.env.SystemRoot = "C:\\Windows";
      put(childProcess, "spawnSync", (program: string) => ({ status: 0, stderr: "", stdout: program.endsWith("\\whoami.exe")
        ? `"SeChangeNotifyPrivilege","Bypass traverse checking","Enabled"\r\n` : `\r\n${key}\r\n    AllowDevelopmentWithoutDevLicense    REG_DWORD    ${mode === "on" ? "0x1" : "0x0"}\r\n\r\n` }));
      syncBuiltinESMExports();
      try { return body(); } finally {
        put(process, "platform", real.platform);
        put(childProcess, "spawnSync", real.spawnSync);
        if (real.systemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = real.systemRoot;
        syncBuiltinESMExports();
      }
    };
    const seat = (name: string) => ({ root, space, name });
    const asks = (name?: string): string | undefined => onWindows("off", () => codexConnector.launchUnavailable!({ cwd: workspace, ...(name ? { seat: seat(name) } : {}) }));
    const launches = (name: string): string | undefined => onWindows("off", () => thrown(() => codexConnector.buildLaunch({ space, name, workspaceRoot: root, events: false, validateOnly: true })))?.message;
    check("an agent without one is refused, and the refusal names this way", !!asks("nobody")?.includes("connect-codex/#own-sign-in") && launches("nobody") === asks("nobody"), asks("nobody"));
    check("so is a start that names no agent", asks() === asks("nobody"));
    check("an agent that has one isn't", asks("first") === undefined && launches("first") === undefined, { asked: asks("first"), launched: launches("first") });
    check("neither is one whose mark can't be read: its own program decides", asks("broken-0") === undefined && launches("broken-0") === undefined);
    const asleep = serving("asleep");
    await removeSeatSignIn(endSeatSignIn(asleep)!, AUTH, async () => {});
    const goesOn = (mode: "on" | "off"): string | undefined => onWindows(mode, () => codexConnector.launchUnavailable!({ cwd: workspace, seat: { ...seat("asleep"), lifecycleUid: lifeOf("asleep") } }));
    check("an agent that was signed out while it slept isn't woken, also where it could use the person's own sign-in by now", goesOn("off") === goesOn("on") && !!goesOn("on")?.includes("This agent's own Codex sign-in is gone.") && goesOn("on")!.includes("also ends its conversation"), [goesOn("off"), goesOn("on")]);
    check("a new agent with its name is asked about like any other", asks("asleep") === asks("nobody"));
    check("signing in for one agent is offered there", onWindows("off", own.unavailable) === undefined);
    check("and not where agents can use the person's own sign-in", !!onWindows("on", own.unavailable)?.includes("they don't need one of their own"));
    if (real.platform !== "win32") check("as on this computer", !!own.unavailable()?.includes("they don't need one of their own"));
  }

  console.log("the agent's program");
  {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COTAL_")));
    const PREPARED = "Codex session state path does not match this lifecycle";
    /** The last line that the host wrote before it ended. */
    const host = (name: string, life: string): string => childProcess.spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/host-main.ts", import.meta.url))], {
      cwd: workspace, encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...clean, CODEX_HOME: person, COTAL_HOME: join(root, "cotal"), COTAL_SPACE: space, COTAL_NAME: name, COTAL_LIFECYCLE_UID: life, COTAL_CODEX_HOME: root, COTAL_CODEX_SESSION_STATE: join(root, "another-agents-file") },
    }).stderr.trimEnd().split(/\r?\n/).at(-1)!;
    const keeps = (home: string): boolean => lstatSync(join(home, AUTH)).isFile() && readFileSync(join(home, AUTH), "utf8") === MADE_UP;
    const one = serving("agent");
    const first = host("agent", lifeOf("agent"));
    check("the agent of this life keeps the sign-in in its folder", first.includes(PREPARED) && keeps(one.home), first);
    const second = host("agent", lifeOf("agent"));
    check("also when it starts again", second.includes(PREPARED) && keeps(one.home), second);
    const stranger = host("agent", ANOTHER);
    check("another agent with this name doesn't start", stranger.includes("The Codex sign-in for this name belongs to another agent.") && keeps(one.home), stranger);
    const soon = waiting("soon"), unbound = host("soon", lifeOf("soon"));
    check("an agent that nobody signed in for doesn't get one that waits for another start", unbound.includes("it belongs to another start") && keeps(soon.home) && kindOf(soon.home) === "waiting", unbound);
    const unread = host("broken-0", lifeOf("broken-0")), { home } = { home: codexSeatHome(root, space, "broken-0") };
    check("where the mark can't be read, nothing starts and nothing is deleted", unread.includes("It started nothing and deleted nothing.") && keeps(home) && hasSeatSignIn(home), unread);
    const lost = serving("lost");
    rmSync(join(lost.home, AUTH));
    const without = host("lost", lifeOf("lost"));
    check("an agent whose sign-in is gone says what it takes, and doesn't take the person's own", without.includes("This agent's own Codex sign-in is gone.") && without.includes("also ends its conversation") && !there(lost.home), without);
    const slept = codexSeatHome(root, space, "asleep"), woken = host("asleep", lifeOf("asleep"));
    check("neither does one that was signed out while it slept", woken.includes("This agent's own Codex sign-in is gone.") && !there(slept), woken);
    const ending = endSeatSignIn(readSeatSignIn(one.home)!)!, late = host("agent", lifeOf("agent"));
    check("once it is ending, its agent doesn't start", late.includes("hasn't been removed yet") && keeps(one.home), late);
    let asked = "";
    check("with the agent's program ended, it goes", await removeSeatSignIn(ending, own.credentials, async () => { asked = basename(one.home); }) === "removed" && asked === basename(one.home) && !there(one.home) && !hasSeatSignIn(one.home));
  }
  check("the person's own sign-in is what it was", readFileSync(join(person, AUTH), "utf8") === "the person's own" && readdirSync(person).length === 1, readdirSync(person));
} finally {
  for (const key of Object.keys(process.env)) if (!saved.has(key)) delete process.env[key];
  for (const [key, value] of saved) process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
}
finish();
