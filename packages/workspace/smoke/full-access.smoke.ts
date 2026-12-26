/**
 * The person's choice about Full access for Claude Code on this computer (`cotal host full-access`):
 * the three values, the text it was given for, and a file that says neither.
 *
 * Run: pnpm smoke:full-access
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { FULL_ACCESS_TEXT, fullAccessChoice, fullAccessPath, fullAccessRefusal, setFullAccess } from "../src/index.js";

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-full-access-")), path = fullAccessPath(home);
const saved = (): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
try {
  check("a computer where nobody chose is undecided, and reading writes nothing", fullAccessChoice(home) === "undecided" && !existsSync(path));
  setFullAccess("allowed", home);
  check("a yes is kept", fullAccessChoice(home) === "allowed", saved());
  check("only this user can read or change its file", process.platform === "win32" || (statSync(path).mode & 0o777) === 0o600, statSync(path).mode);
  check("the file holds the choice, which text it was given for and when, and nothing else", Object.keys(saved()).sort().join() === "at,choice,text,v", saved());

  const yes = saved();
  writeFileSync(path, JSON.stringify({ ...yes, text: "0".repeat(64) }));
  check("a yes to another text counts for nothing, so the person is asked again", fullAccessChoice(home) === "undecided");
  setFullAccess("never", home);
  check("a no is kept, without a text it would depend on", fullAccessChoice(home) === "never" && saved().text === undefined, saved());
  writeFileSync(path, JSON.stringify({ ...saved(), text: "0".repeat(64) }));
  check("so a changed text doesn't end a no", fullAccessChoice(home) === "never");

  const odd: [string, string][] = [["no JSON", "{ not json"], ["an empty file", ""], ["another version", JSON.stringify({ ...yes, v: 2 })], ["an unknown choice", JSON.stringify({ ...yes, choice: "always" })],
    ["no choice", JSON.stringify({ v: 1 })], ["a yes to no text", JSON.stringify({ v: 1, choice: "allowed" })], ["a yes with an empty digest", JSON.stringify({ ...yes, text: "" })],
    ["a yes with part of a digest", JSON.stringify({ ...yes, text: String(yes.text).slice(1) })], ["a yes with something else for a digest", JSON.stringify({ ...yes, text: "z".repeat(64) })], ["null", "null"], ["a list", "[]"]];
  for (const [what, value] of odd) {
    writeFileSync(path, value);
    check(`a file with ${what} is neither a yes nor undecided`, fullAccessChoice(home) === "unreadable", fullAccessChoice(home));
  }
  rmSync(path);
  mkdirSync(path);
  check("and so is a folder in its place", fullAccessChoice(home) === "unreadable", fullAccessChoice(home));
  rmSync(path, { recursive: true });

  setFullAccess("never", home);
  setFullAccess("undecided", home);
  check("a reset takes the file away", !existsSync(path) && fullAccessChoice(home) === "undecided");
  setFullAccess("undecided", home);
  check("a reset of a computer where nobody chose does nothing", fullAccessChoice(home) === "undecided");
  setFullAccess("never", home);
  check("a change for a choice that no longer stands there leaves the newer one", !setFullAccess("undecided", home, "allowed") && !setFullAccess("allowed", home, "undecided") && fullAccessChoice(home) === "never", saved());
  check("and one for the choice that does stand there is made", setFullAccess("allowed", home, "never") && fullAccessChoice(home) === "allowed" && setFullAccess("undecided", home, "allowed") && fullAccessChoice(home) === "undecided");
  check("nothing else is left beside it", !existsSync(path) && !existsSync(`${path}.lock`));

  // What a person reads. Claude's own warning is quoted whole, and nothing promises what Cotal does not do.
  const text = FULL_ACCESS_TEXT.join("\n");
  const warning = "In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands. "
    + "This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged. "
    + "By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.";
  check("the text begins with Claude Code's warning, word for word as Claude Code 2.1.358 shows it", FULL_ACCESS_TEXT[0] === `Claude Code's own warning: "${warning}"`, FULL_ACCESS_TEXT[0]);
  check("it says who can start such agents, what the answer covers and that Cotal isolates nothing",
    ["people in your spaces who have that right, their agents, workflow runs and schedules", "every later start, restart and wake", "Claude Code in a terminal is not part of it", "Cotal doesn't isolate these agents"].every((part) => text.includes(part)), text);
  for (const choice of ["undecided", "never"] as const) check(`a refusal while it is ${choice} names the command that changes it`, fullAccessRefusal(choice).includes("cotal host full-access allow"), fullAccessRefusal(choice));
  check("a refusal over an unreadable file names the command that shows it", fullAccessRefusal("unreadable").includes("cotal host full-access"), fullAccessRefusal("unreadable"));
} finally { rmSync(home, { recursive: true, force: true }); }
finish();
