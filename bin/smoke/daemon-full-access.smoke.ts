/**
 * Full access for Claude Code from the app's window (`bin/daemon/desktop-full-access.ts`,
 * `bin/daemon/full-access-review.ts`): the public command only takes away, and one yes to one open question gives.
 *
 * The app is played by a copy of Node with the app's name, beside the copy that stands for the app's own Node. It passes its input on to
 * the program it starts, as the app does. What the app's own window does with it needs the installed app.
 *
 * Run: pnpm smoke:daemon-full-access
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSuite, withDeadline } from "@cotal-ai/smoke-kit";
import { forTerminal } from "../../desktop/src/model.js";
import { FULL_ACCESS_RESET_TEXT, FULL_ACCESS_TEXT, fullAccessPath, readFullAccess, setFullAccess, type FullAccessChoice } from "@cotal-ai/workspace";

const { check, finish } = createSuite();
const dist = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist"), review = join(dist, "daemon", "full-access-review.js");
const root = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "cotal-full-access-app-")));
const home = join(root, "home"), other = join(root, "other-home"), file = fullAccessPath(home);
const exe = process.platform === "win32" ? ".exe" : "";
/** An installation: the app, and the Node it brings. */
function install(folder: string): { app: string; node: string } {
  const at = join(root, folder), app = join(at, `cotal-desktop${exe}`), node = join(at, `cotal-node${exe}`);
  mkdirSync(at);
  for (const program of [app, node]) copyFileSync(process.execPath, program);
  return { app, node };
}
/** What the app lets its programs see, and where this test keeps the choice. */
const env = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(["PATH", "HOME", "USER", "LANG", "SystemRoot", "windir", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "ComSpec", "PATHEXT"].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  COTAL_HOME: home, DO_NOT_TRACK: "1", ...more,
});

interface Frame { ok: boolean; result?: { choice?: string; record?: string; ticket?: string; text?: string[]; saved?: boolean }; error?: { code: string; message: string; detail?: { recovery?: string } } }
class Program {
  readonly frames: Frame[] = [];
  readonly ended: Promise<unknown>;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly child: ChildProcess) {
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", line => { this.frames.push(JSON.parse(line) as Frame); this.wake(); });
    this.ended = once(child, "close").then(() => this.wake());
  }
  private wake(): void { for (const go of this.waiting.splice(0)) go(); }
  /** The answer number `n`, or undefined if it ended without one. */
  async frame(n: number): Promise<Frame | undefined> {
    const until = Date.now() + 60_000;
    while (this.frames.length < n && this.child.exitCode === null && Date.now() < until) await Promise.race([new Promise<void>(go => { this.waiting.push(go); }), new Promise(go => setTimeout(go, 250))]);
    if (this.frames.length < n) await withDeadline(this.ended, 5_000, "the program's end");
    return this.frames[n - 1];
  }
  say(line: string): void { this.child.stdin!.write(`${line}\n`); }
  /** The app closes the question. */
  close(): void { this.child.stdin!.end(); }
  /** How many answers it gave by its end. */
  async end(): Promise<number | "still open"> { return (await withDeadline(this.ended.then(() => "ended"), 15_000, "the program's end")) === "ended" ? this.frames.length : "still open"; }
}

const started: ChildProcess[] = [];
/** Runs `args` under a program that passes its input and output on, as the app does. */
function under(app: string, args: string[], more?: Record<string, string>): Program {
  const child = spawn(app, [join(root, "app.mjs"), ...args], { env: env(more), stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  started.push(child);
  return new Program(child);
}
const look = (at = home) => readFullAccess(at);
const saved = () => existsSync(file) ? readFileSync(file, "utf8") : undefined;
/** What `cotal daemon desktop` answers, which anybody may run. */
function bridge(request: Record<string, unknown>, at = home, flags: string[] = []): Frame {
  const ran = spawnSync(process.execPath, [join(dist, "cotal.js"), "daemon", "desktop", ...flags], { input: `${JSON.stringify({ op: "full-access", ...request })}\n`, encoding: "utf8", env: env({ COTAL_HOME: at }), windowsHide: true, timeout: 60_000 });
  return JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as Frame;
}
const record = (at = home) => bridge({}, at).result?.record ?? "";

try {
  writeFileSync(join(root, "app.mjs"), `import { spawn } from "node:child_process";
const [program, ...args] = process.argv.slice(2);
spawn(program, args, { stdio: "inherit", windowsHide: true }).on("close", code => process.exit(code ?? 1));
`);
  // The clock of the program and its long timer, as the test sets them.
  writeFileSync(join(root, "clock.mjs"), `import { readFileSync } from "node:fs";
const now = Date.now, later = globalThis.setTimeout;
Date.now = () => now() + Number(readFileSync(${JSON.stringify(join(root, "later"))}, "utf8"));
if (process.env.SHORT_TIMER) globalThis.setTimeout = (run, ms, ...args) => later(run, ms === 900_000 ? 200 : ms, ...args);
`);
  const here = install("here"), elsewhere = install("elsewhere");
  const ask = (choice: string, name: string, more?: Record<string, string>, { app, node } = here) => under(app, [node, review, choice, name], more);
  /** An open question, or a word for what came instead. */
  const opened = async (choice: string, name = record(), more?: Record<string, string>) => { const program = ask(choice, name, more), first = await program.frame(1); return { program, first, ticket: first?.result?.ticket ?? "none" }; };

  // The public command -------------------------------------------------------------------------------------------------------------
  const none = bridge({});
  check("a computer where nobody chose is undecided, and has a name for that", none.ok && none.result?.choice === "undecided" && /^[0-9a-f]{64}$/.test(none.result.record ?? "") && saved() === undefined, none);
  for (const [what, request] of [["an Allow", { choice: "allowed", record: none.result!.record }], ["one without a record", { choice: "allowed" }], ["a ticket", { choice: "undecided", record: none.result!.record, ticket: "any" }], ["a Reset that names nothing", { choice: "undecided" }]] as const) {
    const answer = bridge(request);
    check(`the public command doesn't know ${what}, and changes nothing`, !answer.ok && answer.error?.code === "BAD_REQUEST" && saved() === undefined, answer);
  }
  // This choice is not one background service's, so a request that names one is refused, whatever it names.
  for (const target of ["elsewhere", join(root, "elsewhere-home"), home]) for (const request of [{}, { choice: "never" }]) {
    const answer = bridge(request, home, ["--daemon-home", target]);
    check(`${"choice" in request ? "a Never" : "a read"} with --daemon-home ${target === home ? "for the Cotal home" : target === "elsewhere" ? "and a relative folder" : "and another folder"} is refused, and changes nothing`, !answer.ok && answer.error?.code === "USAGE_INVALID" && answer.error.message.includes("--daemon-home") && saved() === undefined && !existsSync(join(root, "elsewhere-home")), answer);
  }
  for (const choice of ["never", "damaged", "undecided"] as const) {
    if (choice === "damaged") writeFileSync(file, "{ not json"); else setFullAccess(choice, home);
    const before = saved(), answer = bridge({ choice: "undecided", record: record() });
    check(`its Reset lets nobody start again where the choice is ${choice}`, answer.ok && answer.result?.saved === false && saved() === before, answer);
  }
  setFullAccess("allowed", home);
  const first = record();
  setFullAccess("allowed", home);
  const stale = bridge({ choice: "undecided", record: first });
  check("nor does it end an Allowed that came after the one it names", stale.result?.saved === false && stale.result.choice === "allowed" && look().choice === "allowed", stale);
  const reset = bridge({ choice: "undecided", record: record() });
  check("control: the Allowed that it names it ends", reset.result?.saved === true && reset.result.choice === "undecided" && look().choice === "undecided", reset);
  setFullAccess("never", home);
  const no = saved(), again = bridge({ choice: "never" });
  check("Never is written again where it stands already", again.result?.saved === true && look().choice === "never" && saved() !== no, again);
  check("what it answers says how things stand now", again.result?.record === record() && again.result?.record !== first);

  // The question --------------------------------------------------------------------------------------------------------------------
  rmSync(file);
  let { program, first: shown, ticket } = await opened("allowed");
  check("the question opens on a computer where nobody chose, with the whole text", shown?.ok === true && JSON.stringify(shown.result?.text) === JSON.stringify(FULL_ACCESS_TEXT) && ticket.length === 36, shown);
  check("and nothing is saved before the answer", saved() === undefined);
  program.say(ticket);
  const yes = await program.frame(2);
  check("its ticket saves the yes", yes?.result?.saved === true && yes.result.choice === "allowed" && look().choice === "allowed", yes);
  const given = saved();
  program.say(ticket);
  check("the program ends with its one answer, and a second one changes nothing", await program.end() === 2 && saved() === given);

  rmSync(file);
  ({ program, ticket } = await opened("allowed"));
  setFullAccess("never", home);
  program.say(ticket);
  const late = await program.frame(2);
  check("a Never that was the first decision of all, made while the question was open, stays", late?.result?.saved === false && late.result.choice === "never" && look().choice === "never", late);

  for (const [from, then] of [["never", "never"], ["undecided", "allowed"], ["never", "undecided"]] as [FullAccessChoice, FullAccessChoice][]) for (const choice of ["allowed", "undecided"]) {
    setFullAccess(from, home);
    ({ program, ticket } = await opened(choice));
    setFullAccess(then, home);
    const before = saved();
    program.say(ticket);
    const answer = await program.frame(2);
    check(`a yes to ${choice}, asked about ${from}, doesn't replace the ${then} that came after`, ticket !== "none" && answer?.result?.saved === false && saved() === before, answer);
  }
  for (const [from, write] of [["Never", () => setFullAccess("never", home)], ["a damaged file", () => writeFileSync(file, "{ not json")]] as const) {
    write();
    ({ program, first: shown, ticket } = await opened("undecided"));
    check(`the way back from ${from} says that agents can start again without asking`, JSON.stringify(shown?.result?.text) === JSON.stringify([FULL_ACCESS_RESET_TEXT]), shown);
    program.say(ticket);
    const answer = await program.frame(2);
    check(`and a yes to it is saved`, answer?.result?.saved === true && look().choice === "undecided", answer);
  }

  // What answers nothing -------------------------------------------------------------------------------------------------------------
  setFullAccess("never", home);
  const stands = saved(), kept = () => saved() === stands;
  let last = "";
  for (const [what, line] of [["another word", () => "yes"], ["an empty line", () => ""], ["the ticket of another question", () => last], ["a ticket with something behind it", () => `${ticket} yes`]] as const) {
    ({ program, ticket } = await opened("allowed"));
    program.say(line());
    const answer = await program.frame(2);
    check(`${what} answers nothing, and ends the question`, answer?.error?.code === "CONFLICT" && await program.end() === 2 && kept(), answer);
    last = ticket;
  }
  program = ask("allowed", record());
  for (const line of ["yes", "y", "allowed", "true"]) program.say(line);
  program.close();
  check("input that was there before the question answers nothing", (await program.frame(2))?.error?.code === "CONFLICT" && await program.end() === 2 && kept(), program.frames);
  ({ program, ticket } = await opened("allowed"));
  check("control: the question is open", ticket !== "none");
  program.close();
  check("a question that the app closes ends without a word", await program.end() === 1 && kept(), program.frames);

  const clock = ["--import", pathToFileURL(join(root, "clock.mjs")).href], later = (ms: number) => writeFileSync(join(root, "later"), String(ms));
  const LATE = "This question was open for too long. Nothing was saved.";
  for (const [minutes, counts] of [[14, true], [16, false], [-1, false]] as const) {
    setFullAccess("never", home);
    later(0);
    program = under(here.app, [here.node, ...clock, review, "allowed", record()]);
    ticket = (await program.frame(1))?.result?.ticket ?? "none";
    later(minutes * 60_000);
    program.say(ticket);
    const answer = await program.frame(2);
    check(`a yes ${minutes} minutes later ${counts ? "still counts" : "doesn't count, whatever the timer did"}`, ticket !== "none" && (counts ? answer?.result?.saved === true : answer?.error?.code === "CONFLICT" && (answer.error.message === LATE) === (minutes === 16)) && look().choice === (counts ? "allowed" : "never"), answer);
  }
  later(0);
  program = under(here.app, [here.node, ...clock, review, "allowed", record()], { SHORT_TIMER: "1" });
  check("a question that nobody answers ends by itself, and says why", (await program.frame(1))?.result?.ticket !== undefined && await program.end() === 2 && program.frames[1]?.error?.code === "CONFLICT" && program.frames[1].error.message === LATE && look().choice === "never", program.frames);

  // Who may ask ----------------------------------------------------------------------------------------------------------------------
  setFullAccess("never", home);
  const never = saved(), unasked = async (what: string, run: Program, code: string) => {
    const answer = await run.frame(1);
    check(`no question opens ${what}`, answer?.error?.code === code && answer.error.detail?.recovery === "check-again" && await run.end() === 1 && saved() === never, answer);
  };
  for (const key of ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"]) await unasked(`in an agent's session (${key})`, ask("allowed", record(), { [key]: "one" }), "USAGE_INVALID");
  const direct = spawn(process.execPath, [review, "allowed", record()], { env: env(), stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  started.push(direct);
  await unasked("for another program than the app", new Program(direct), "USAGE_INVALID");
  await unasked("for the app of another installation", ask("allowed", record(), {}, { app: elsewhere.app, node: here.node }), "USAGE_INVALID");
  await unasked("for a program of another name beside the app's Node", under(here.node, [here.node, review, "allowed", record()]), "USAGE_INVALID");
  await unasked("for something else than these two choices", ask("never", record()), "USAGE_INVALID");
  ({ first: shown } = await opened("allowed", "0".repeat(64)));
  check("a window that shows an older decision gets the one that stands there, and no question", shown?.ok === true && shown.result?.ticket === undefined && shown.result?.saved === false && shown.result.record === record(), shown);
  // The same bytes in both folders, so only the folder tells the two apart.
  mkdirSync(dirname(fullAccessPath(other)), { recursive: true });
  copyFileSync(file, fullAccessPath(other));
  const both = [bridge({}), bridge({}, other)], [mine, theirs] = both.map(({ ok, result }) => ok && /^[0-9a-f]{64}$/.test(result?.record ?? "") ? result!.record! : undefined);
  if (mine === undefined || theirs === undefined) throw new Error(`The two folders weren't both read: ${JSON.stringify(both)}`);
  ({ first: shown } = await opened("allowed", theirs));
  check("so does one that names the same decision in another folder", look(other).saved === never && mine !== theirs && shown?.result?.ticket === undefined && shown?.result?.saved === false && saved() === never, { mine, theirs, shown });
  const own = await opened("allowed", mine);
  check("control: the name of the one in this folder opens the question", own.ticket !== "none", own.first);
  own.program.close();
  await own.program.end();

  // A save that fails ------------------------------------------------------------------------------------------------------------------
  mkdirSync(`${file}.lock`);
  const blocked = bridge({ choice: "never" });
  rmSync(`${file}.lock`, { recursive: true });
  check("a Never that a stray lock keeps out changed nothing, and says what to do in words that the window shows", blocked.error?.code === "OPERATION_FAILED" && blocked.error.message.startsWith("Nothing was changed. Cotal couldn't save it in its own folder.") && !forTerminal(blocked.error.message) && blocked.error.detail?.recovery === "check-again" && saved() === never, blocked);

  // A file that can't be opened --------------------------------------------------------------------------------------------------------
  rmSync(file);
  mkdirSync(file);
  const shut = bridge({});
  check("a file that can't be opened has no name, so nothing can be asked about it", shut.ok && shut.result?.choice === "unreadable" && shut.result.record === undefined, shut);
  const about = await opened("allowed", "0".repeat(64));
  check("and no question opens about it", about.first?.error?.code === "TARGET_UNAVAILABLE" && await about.program.end() === 1, about.first);
  const failed = bridge({ choice: "never" });
  check("a Never that can't be written there leaves open what stands there, because nobody could read it, and asks for a look", failed.error?.code === "OPERATION_UNKNOWN" && failed.error.detail?.recovery === "check-again" && bridge({}).result?.choice === "unreadable", failed);
} finally {
  for (const child of started) child.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
finish();
