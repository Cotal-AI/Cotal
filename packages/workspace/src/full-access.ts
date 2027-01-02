/**
 * Whether Claude Code may run on this computer without its terminal and without asking for anything
 * (`permission-mode=bypassPermissions`). Claude shows its warning about that in a terminal only, so
 * Cotal shows it once and keeps the person's answer here, for this user of this computer.
 *
 * One of three values. "undecided" is how every computer begins: a start that a person asks for is
 * refused, and one that an agent or a workflow run of this computer asks for goes ahead. "allowed"
 * needs a person who has read the whole text. "never" refuses every start. The Manager reads it at
 * every launch, and nothing it read before counts for a later one.
 *
 * It keeps a choice. It is no barrier: any program of the same user can write this file.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, userCotalDir } from "./cotal-home.js";

export type FullAccessChoice = "undecided" | "allowed" | "never";

/** The choice as somebody read it, with the bytes that held it. No two decisions leave the same bytes. */
export interface FullAccessRecord { readonly choice: FullAccessChoice | "unreadable"; readonly saved: string | undefined }

const FILE = "full-access.json";

/** What a person reads before they allow it, a paragraph each. A change of it asks everybody again. */
export const FULL_ACCESS_TEXT: readonly string[] = [
  "Claude Code's own warning: \"In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands. This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged. By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.\"",
  "Agents with Full access run any command as you, without asking. That reaches files outside the project folder, the accounts you are signed in to on this computer, and services on the internet.",
  "Who can start them: everyone who may start agents on this computer. That includes people in your spaces who have that right, their agents, workflow runs and schedules.",
  "Your answer covers every later start, restart and wake of Claude Code without a terminal, for your account on this computer. Claude Code in a terminal is not part of it and asks by itself.",
  "Cotal doesn't isolate these agents. Trusting a folder doesn't limit them either. Your answer is kept in a file that other programs you run could change.",
];
/** What a person reads before agents may start with it again, where the choice was Never or couldn't be read. */
export const FULL_ACCESS_RESET_TEXT = "Agents and workflow runs that Cotal started on this computer can then start Claude Code with Full access again, without asking you.";
const TEXT = createHash("sha256").update(FULL_ACCESS_TEXT.join("\n")).digest("hex");

export function fullAccessPath(home: string = homeCotalDir()): string {
  return join(home, "daemon", FILE);
}

/** Whether both are the same decision. */
export const sameFullAccess = (one: FullAccessRecord, other: FullAccessRecord): boolean => one.choice === other.choice && one.saved === other.saved;

/** The choice as it is now. "unreadable" is none of the three: nothing starts on it. */
export const fullAccessChoice = (home: string = homeCotalDir()): FullAccessChoice | "unreadable" => readFullAccess(home).choice;

export function readFullAccess(home: string = homeCotalDir()): FullAccessRecord {
  let saved: string;
  try { saved = readFileSync(fullAccessPath(home), "utf8"); }
  catch (error) { return { choice: (error as NodeJS.ErrnoException).code === "ENOENT" ? "undecided" : "unreadable", saved: undefined }; }
  return { choice: decision(saved), saved };
}

function decision(text: string): FullAccessChoice | "unreadable" {
  let saved: { v?: unknown; choice?: unknown; text?: unknown } | null;
  try { saved = JSON.parse(text) as typeof saved; }
  catch { return "unreadable"; }
  if (saved?.v !== 1) return "unreadable";
  if (saved.choice === "never" || saved.choice === "undecided") return saved.choice;
  // Only the whole digest of a text can be an older one. Anything else says nothing about what was agreed to.
  if (saved.choice !== "allowed" || typeof saved.text !== "string" || !/^[0-9a-f]{64}$/.test(saved.text)) return "unreadable";
  return saved.text === TEXT ? "allowed" : "undecided";
}

/** Keep a person's choice. Only this computer's own app and command call it, after they asked. `replaces`
 *  is the record they saw as they answered: where a later decision stands there by now, that one stays and
 *  this returns false, also when it says the same. So a reset is kept as a decision too. */
export function setFullAccess(choice: FullAccessChoice, home: string = homeCotalDir(), replaces?: FullAccessRecord): boolean {
  const path = fullAccessPath(home);
  mkSecretDir(join(home, "daemon"));
  const lock = acquireLock(`${path}.lock`, { label: "the choice about Full access", waitMs: 10_000 });
  try {
    if (replaces !== undefined && !sameFullAccess(readFullAccess(home), replaces)) return false;
    writeSecretFileAtomic(path, `${JSON.stringify({ v: 1, choice, ...(choice === "allowed" ? { text: TEXT } : {}), at: new Date().toISOString(), id: randomUUID() })}\n`);
    return true;
  } finally { lock.release(); }
}

/** Why a launch with Full access does not start on the choice in `home`, and where a person changes it. The Cotal app changes only the one in
 *  the usual folder, so it is named only for that. */
export function fullAccessRefusal(choice: Exclude<FullAccessChoice, "allowed"> | "unreadable", home: string = homeCotalDir()): string {
  const app = home === userCotalDir(), elsewhere = `${app ? "" : "Use the COTAL_HOME of this Manager for that command. "}Or choose another permission mode.`;
  if (choice === "never") return `Full access for Claude Code is set to Never on this computer. ${app ? "The Cotal app's Settings or " : ""}\`cotal host full-access allow\` there changes that. ${elsewhere}`;
  if (choice === "unreadable") return `This computer's choice about Full access for Claude Code can't be read, so nothing starts with it. ${app ? "Open the Cotal app's Settings or run" : "Run"} \`cotal host full-access\` there. ${elsewhere}`;
  return `Nobody has allowed Full access for Claude Code on this computer yet. ${app ? "Allow it there once, in the Cotal app's Settings or with" : "Run"} \`cotal host full-access allow\`${app ? "" : " there once"}, then start the agent again. ${elsewhere}`;
}
