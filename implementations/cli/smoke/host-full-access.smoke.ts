/**
 * `cotal host full-access`: only a person in a terminal can allow Full access for Claude Code, after
 * the whole text, and nothing answers for them. The real command runs in a real terminal and without one.
 *
 * Run: pnpm smoke:host-full-access
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { FULL_ACCESS_TEXT, fullAccessChoice, fullAccessPath, setFullAccess, type FullAccessChoice } from "@cotal-ai/workspace";
import { COTAL, cotalPty, screen, wait } from "./_console-pty.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-host-full-access-")), home = join(root, "home"), COLS = 100, ROWS = 60;
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !name.startsWith("COTAL_")) env[name] = value;
// Nothing here skips the preparation of connectors. A source checkout refuses it, so a command that needed it would fail here.
Object.assign(env, smokeTelemetryOff, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: home, COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1" });
for (const name of ["CI", "NO_COLOR"]) delete env[name];
const choice = (): FullAccessChoice | "unreadable" => fullAccessChoice(home);
const flat = (text: string): string => text.replace(/[│┃|◆◇●○]/g, " ").replace(/\s+/g, " ");

/** Without a terminal, as a script, another program or an agent's tool starts it. */
const cotal = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((done) => {
  const child = execFile(process.execPath, ["--import", import.meta.resolve("tsx"), COTAL, ...args], { env, cwd: root, timeout: 90_000 },
    (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr }));
  child.stdin?.end("y\ny\n");
});
const piped = (args: string[]) => cotal(["host", "full-access", ...args]);

/** In a terminal. `keys` are typed once the question stands there, and `question` is what the person could read by then. */
async function terminal(args: string[], keys?: string, extra: Record<string, string> = {}, meanwhile?: () => void): Promise<{ code: number | undefined; text: string; asked: boolean; question: string }> {
  const pty = cotalPty(["host", "full-access", ...args], { cwd: root, env: { ...env, ...extra }, cols: COLS, rows: ROWS });
  let raw = "", code: number | undefined, asked = false, question = "";
  pty.onData((data) => { raw += data; });
  pty.onExit((exit) => { code = exit.exitCode; });
  const shown = async (): Promise<string> => flat(await screen(raw, COLS, ROWS));
  try {
    for (const end = Date.now() + 90_000; code === undefined && Date.now() < end; await wait(100)) {
      if (asked || !(await shown()).includes("type y to confirm")) continue;
      asked = true;
      await wait(200);
      question = await shown();
      meanwhile?.();
      if (keys !== undefined) pty.write(keys);
    }
  } finally { if (code === undefined) pty.kill(); }
  return { code, text: await shown(), asked, question };
}

try {
  const seed = await cotal(["ext", "seed"]);
  check("control: connectors can't be prepared here", seed.code !== 0 && /from a source checkout/.test(seed.stderr), seed);
  const unset = await piped([]);
  check("the command shows a computer where nobody chose, and changes nothing", unset.code === 0 && /Not decided/.test(unset.stdout) && choice() === "undecided", unset);
  const machine = await piped(["--json"]);
  check("--json names the choice", machine.code === 0 && (JSON.parse(machine.stdout) as { result?: { choice?: string } }).result?.choice === "undecided", machine);

  for (const [what, args] of [["no terminal", ["allow"]], ["--json", ["allow", "--json"]], ["a made-up --yes", ["allow", "--yes"]]] as const) {
    const refused = await piped([...args]);
    check(`allow with ${what} is refused, though its input says yes`, refused.code === 1 && choice() === "undecided", refused);
  }
  for (const flag of ["--json", "--yes"]) {
    const refused = await terminal(["allow", flag], "y\r");
    check(`and allow ${flag} is refused in a terminal too, before it asks`, refused.code === 1 && !refused.asked && choice() === "undecided", refused);
  }
  for (const name of ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"]) {
    const agent = await terminal(["allow"], "y\r", { [name]: "a".repeat(26) });
    check(`allow from an agent's session is refused (${name})`, agent.code === 1 && !agent.asked && /an agent can't answer for you/.test(agent.text) && choice() === "undecided", agent);
  }

  const no = await terminal(["allow"], "\r");
  check("in a terminal, Enter alone keeps No", no.asked && no.code === 0 && /Nothing was changed/.test(no.text) && choice() === "undecided", no);
  const stopped = await terminal(["allow"], "\u0003");
  check("and so does Ctrl-C", stopped.asked && stopped.code === 0 && /Nothing was changed/.test(stopped.text) && choice() === "undecided", stopped);
  const yes = await terminal(["allow"], "y\r");
  check("a typed yes allows it", yes.asked && yes.code === 0 && choice() === "allowed", yes);
  const missing = FULL_ACCESS_TEXT.filter((paragraph) => !yes.question.includes(flat(paragraph)));
  check("the whole text stood there before the answer", missing.length === 0, { missing, question: yes.question });
  const again = await terminal(["allow"]);
  check("allowing it again asks nothing", !again.asked && again.code === 0 && /Allowed/.test(again.text), again);

  const back = await piped(["reset"]);
  check("taking a yes back needs no question", back.code === 0 && choice() === "undecided", back);
  const late = await terminal(["allow"], "y\r", {}, () => setFullAccess("never", home));
  check("a Never that comes while the question stands there outlasts the yes, and the command says so", late.asked && late.code === 2 && /changed while the command ran/.test(late.text) && choice() === "never", late);
  setFullAccess("allowed", home);
  const never = await piped(["never"]);
  check("and neither does Never", never.code === 0 && choice() === "never" && /Agents that already run keep going/.test(never.stdout), never);
  const first = readFileSync(fullAccessPath(home), "utf8"), repeated = await piped(["never"]);
  check("a Never is written also where it stands there already, so it outlasts whatever was asked before it", repeated.code === 0 && choice() === "never" && readFileSync(fullAccessPath(home), "utf8") !== first, repeated);

  // Not decided lets agents start such agents again, so leaving Never is a yes of its own.
  const quiet = await piped(["reset"]);
  check("leaving Never without a terminal is refused", quiet.code === 1 && choice() === "never", quiet);
  const kept = await terminal(["reset"], "\r");
  check("in a terminal it says that agents can start again, and Enter keeps Never", kept.asked && /Agents and workflow runs that Cotal started on this computer can then start Claude Code with Full access again/.test(kept.text) && choice() === "never", kept);
  const left = await terminal(["reset"], "y\r");
  check("a typed yes leaves Never", left.asked && left.code === 0 && choice() === "undecided", left);
  setFullAccess("never", home);
  const older = await terminal(["reset"], "y\r", {}, () => { setFullAccess("undecided", home); setFullAccess("never", home); });
  check("a yes about an earlier Never doesn't end one that was set again since", older.asked && older.code === 2 && /changed while the command ran/.test(older.text) && choice() === "never", older);

  // A list of connectors that can't be read stops other commands before they begin.
  const list = join(root, "config", "cotal", "extensions", "extensions.json");
  mkdirSync(dirname(list), { recursive: true, mode: 0o700 });
  writeFileSync(list, "{ not json", { mode: 0o600 });
  setFullAccess("allowed", home);
  const other = await cotal(["trust"]);
  check("control: another command stops at a list of connectors that can't be read", other.code !== 0 && /extensions/.test(other.stderr), other);
  const without = await piped(["never"]);
  check("Never works with that list", without.code === 0 && choice() === "never", without);
  rmSync(dirname(list), { recursive: true });

  writeFileSync(fullAccessPath(home), "{ not json");
  const broken = await piped([]);
  check("a file that can't be read is shown as that, and stays as it is", broken.code === 0 && /can't be read/.test(broken.stdout) && choice() === "unreadable", broken);
  const repaired = await piped(["reset"]);
  check("and only a person in a terminal replaces it with Not decided", repaired.code === 1 && choice() === "unreadable", repaired);
  const denied = await piped(["never"]);
  check("Never replaces it at once", denied.code === 0 && choice() === "never", denied);

  const wrong = await piped(["later"]);
  check("another word is refused with the usage", wrong.code === 1 && /full-access \[allow \| never \| reset\]/.test(wrong.stderr) && choice() === "never", wrong);
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
