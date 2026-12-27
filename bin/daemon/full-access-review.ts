/**
 * One question about Full access for Claude Code, asked in the app's window and answered once: allow it,
 * or go back to Not decided from Never or from a damaged file. This is no command. The app starts it for
 * the question and ends it with the question (`desktop/src-tauri/src/full_access.rs`).
 *
 *     node full-access-review.js <allowed | undecided> <the decision that stands in the window>
 *
 * What is asked is fixed before anything is shown: the choice, the file, the decision in it and the text.
 * The answer is a ticket that only this process and that window know, and it brings nothing else. So an
 * answer to another question, or one that was written beforehand, changes nothing.
 *
 * It is no barrier against another program of the same account, which could write the file itself.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, win32 } from "node:path";
import { createInterface } from "node:readline";
import { FULL_ACCESS_RESET_TEXT, FULL_ACCESS_TEXT, readFullAccess, setFullAccess } from "@cotal-ai/workspace";
import { fullAccessFailed, fullAccessStands, recordName } from "./desktop-full-access.js";

const OPEN_MS = 15 * 60_000;

const say = (frame: unknown): void => { process.stdout.write(`${JSON.stringify(frame)}\n`); };
const refuse = (code: "USAGE_INVALID" | "CONFLICT" | "TARGET_UNAVAILABLE", message: string): void =>
  say({ v: 1, event: "result", ok: false, error: { code, message, detail: { recovery: "check-again" } } });

/** The program that runs as this process, or undefined when that can't be told. */
function programOf(pid: number): string | undefined {
  if (process.platform === "linux") return readlinkSync(`/proc/${pid}/exe`);
  if (process.platform !== "win32") {
    const read = spawnSync("/bin/ps", ["-ww", "-o", "comm=", "-p", String(pid)], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    return read.status === 0 ? read.stdout.trim() || undefined : undefined;
  }
  const root = process.env.SystemRoot ?? "";
  if (!win32.isAbsolute(root)) return undefined;
  // As base64, because a path can hold letters that the console's own code page doesn't have.
  const script = `[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Diagnostics.Process]::GetProcessById(${pid}).MainModule.FileName)))`;
  const read = spawnSync(win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  return read.status === 0 && read.stdout ? Buffer.from(read.stdout.trim(), "base64").toString("utf8") : undefined;
}

/** Whether the app of this installation started this process: its program stands beside the Node that the app brings. */
function startedByTheApp(): boolean {
  try {
    const app = programOf(process.ppid);
    return app !== undefined && /^cotal-desktop(\.exe)?$/i.test(basename(app)) && realpathSync.native(dirname(app)) === realpathSync.native(dirname(process.execPath));
  } catch { return false; }
}

/** The next line of the input. `null` when none came in time, and undefined when the question was closed. */
function answer(): Promise<string | null | undefined> {
  const lines = createInterface({ input: process.stdin });
  let late: NodeJS.Timeout | undefined;
  return new Promise<string | null | undefined>(resolve => {
    late = setTimeout(resolve, OPEN_MS, null);
    lines.once("line", resolve).once("close", () => resolve(undefined));
  }).finally(() => { clearTimeout(late); lines.close(); process.stdin.destroy(); });
}

async function review(choice: string | undefined, record: string | undefined): Promise<void> {
  if (choice !== "allowed" && choice !== "undecided" || record === undefined) return refuse("USAGE_INVALID", "This isn't a command. Cotal's window starts it.");
  if (process.env.COTAL_LIFECYCLE_UID || process.env.COTAL_MANAGER_INSTANCE) return refuse("USAGE_INVALID", "This is an agent's session, and an agent can't answer for you.");
  if (!startedByTheApp()) return refuse("USAGE_INVALID", "Cotal couldn't confirm that its own window asked. Nothing was changed. Quit Cotal, open it again, then choose once more.");
  const before = readFullAccess(), name = recordName(before);
  if (name === undefined) return refuse("TARGET_UNAVAILABLE", "Cotal can't open the file with this choice, so it can't be allowed now. Nothing was changed.");
  if (name !== record) return say(fullAccessStands(false));
  const ticket = randomUUID(), opened = Date.now();
  say({ v: 1, event: "result", ok: true, result: { choice, ticket, text: choice === "allowed" ? FULL_ACCESS_TEXT : [FULL_ACCESS_RESET_TEXT] } });
  const answered = await answer();
  if (answered === undefined) return;
  // A computer that slept wakes a timer late, so the clock decides too. Only this program knows the time limit, and it says when that is
  // over. The app then closes the question and shows what this said.
  const open = Date.now() - opened;
  if (answered === null || open > OPEN_MS) return refuse("CONFLICT", "This question was open for too long. Nothing was saved.");
  if (answered !== ticket || open < 0) return refuse("CONFLICT", "This question is no longer open. Nothing was changed.");
  try { say(fullAccessStands(setFullAccess(choice, undefined, before))); }
  catch (error) { say(fullAccessFailed(error, before)); }
}

await review(process.argv[2], process.argv[3]);
