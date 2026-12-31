/**
 * A Claude resume carried between hosts (docs/design/resume-transfer.md sections 7 and 10): finding
 * a session's transcript on the operator's host, and launching its fork in a seat-private config home
 * on the manager's host.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { npmProgram } from "@cotal-ai/connector-core";
import { writePrivateRecord, type ResumeTranscriptLocator, type McpServerSpec } from "@cotal-ai/core";

/** The project directory name a carried seat's transcripts live under (`CLAUDE_CODE_PROJECT_DIR_NAME`). */
const SEAT_PROJECT = "seat";
/** The fork record a carried seat writes in its home (design section 9). */
const FORK_RECORD = "cotal-fork.json";
/** The first Claude release that honours `CLAUDE_CODE_PROJECT_DIR_NAME`. */
const MIN_VERSION = [2, 1, 234] as const;
/** The manager keeps a fork title of at most this many characters. */
const MAX_TITLE = 1024;

function configDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

/** Every regular `*.jsonl` file one level under `projects/`. Linked project directories and files are
 *  skipped, so a link cycle in the tree is never followed. */
function transcripts(env: NodeJS.ProcessEnv): string[] {
  const projects = join(configDir(env), "projects");
  let dirs: string[];
  try {
    dirs = readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(projects, d.name));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return dirs.flatMap((dir) => unlessDenied([], () =>
    readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(dir, f.name))));
}

/** `read`, or `denied` for a folder or file this account may not read, as one that another account's Claude left. */
function unlessDenied<T>(denied: T, read: () => T): T {
  try {
    return read();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return denied;
    throw e;
  }
}

/** The session's name: the last title the operator gave it with `/rename`. Every line is parsed,
 *  since a writer may escape any character of the row's type and a raw-text match would miss it. */
function titleOf(path: string): string | undefined {
  let title: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    try {
      const entry = JSON.parse(line) as { type?: unknown; customTitle?: unknown };
      if (entry.type === "custom-title" && typeof entry.customTitle === "string") title = entry.customTitle;
    } catch {
      // A torn last line is the session still being written, not a title.
    }
  }
  return title;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export const claudeResumeTranscript: ResumeTranscriptLocator = {
  find(id, env) {
    const all = transcripts(env);
    const held = all.filter((p) => basename(p) === `${id}.jsonl`);
    if (held.length > 0) {
      const digests = new Set(held.map(sha256));
      if (digests.size > 1)
        throw new Error(`session ${id} is held by ${digests.size} different transcripts on this host (${held.join(", ")}); remove the stale copy`);
      const title = titleOf(held[0]);
      if (title !== undefined && title.length > MAX_TITLE)
        throw new Error(`session ${id} has a title of ${title.length} characters; a carried session's title is at most ${MAX_TITLE}`);
      return { path: held[0], ...(title ? { title } : {}) };
    }
    const named = all.filter((p) => unlessDenied(undefined, () => titleOf(p)) === id);
    if (named.length === 0) return undefined;
    const rows = named.map((p) => {
      const sid = basename(p, ".jsonl");
      return `  ${hostname()} ${sid} sha256:${sha256(p)} ${lstatSync(p).mtime.toISOString()}`;
    });
    throw new Error(`"${id}" is a session name, not a session id; resume by id:\n${rows.join("\n")}`);
  },
};

function versionAtLeast(text: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (v[i] !== MIN_VERSION[i]) return v[i] > MIN_VERSION[i];
  return true;
}

/**
 * Refuse a carried launch this host cannot run, before anything is written: a Claude that ignores
 * `CLAUDE_CODE_PROJECT_DIR_NAME`, or a seat environment with no credential a fresh home can use.
 */
export function refuseCarriedLaunch(binary: string, seatEnv: Record<string, string>): void {
  const version = execFileSync(npmProgram(binary, process.env), ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (!versionAtLeast(version))
    throw new Error(`claude connector: a carried resume needs Claude ${MIN_VERSION.join(".")} or later (CLAUDE_CODE_PROJECT_DIR_NAME); this host runs ${version.trim()}`);
  refuseUnsignedCarry(seatEnv, false);
}

/** Refuse a carried launch whose seat environment has no credential that a fresh home can use. An API key is one only for a seat
 *  without Claude's terminal: the terminal asks once whether to use the key. */
export function refuseUnsignedCarry(seatEnv: Record<string, string>, headless: boolean): void {
  const provider = Object.keys(seatEnv).some((k) => k.startsWith("CLAUDE_CODE_USE_") && seatEnv[k] !== "" && seatEnv[k] !== "0");
  if (seatEnv.CLAUDE_CODE_OAUTH_TOKEN || seatEnv.ANTHROPIC_AUTH_TOKEN || provider || (headless && seatEnv.ANTHROPIC_API_KEY)) return;
  throw new Error(
    "claude connector: a carried resume runs in a seat-private Claude home that holds no login" +
      (seatEnv.ANTHROPIC_API_KEY ? ", and ANTHROPIC_API_KEY alone needs an approval that home cannot remember" : "") +
      "; run `claude setup-token`, set CLAUDE_CODE_OAUTH_TOKEN where that manager is started and list the name under spawn.env in its Cotal config; the manager has it from its next start",
  );
}

/** Where a carried seat writes its fork record: the manager's {@link LaunchSpec.resumeRecordPath}. */
export function carriedForkRecord(home: string): string {
  return join(home, FORK_RECORD);
}

/** Fill the seat's home: the carried transcript where `--resume` finds it, and the first-run state a
 *  fresh home would otherwise prompt for, trusting the authorized launch directory. Neither file is
 *  written through a symlink: the state takes the private open, and the transcript copy refuses a
 *  name that already exists. */
export function placeCarried(home: string, transcript: string, resume: string | undefined, cwd: string, server: McpServerSpec): Record<string, string> {
  // The mesh server is declared in this private user config too: Claude Code binds the seat's wake
  // channel only to a server its own configuration names (see assertChannelServerDeclared), and a
  // carried home starts with none. Same name as the launch's `--mcp-config` entry, so one process runs.
  writePrivateRecord(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: { [cwd]: { hasTrustDialogAccepted: true } }, mcpServers: { cotal: server } }));
  return placeCarriedTranscript(home, transcript, resume);
}

/** Copy the carried transcript to where `--resume` finds it in the seat's home, and name that home. A seat without Claude's terminal
 *  needs no more: Claude asks nothing on a first run there, so no answer is written in the person's place. */
export function placeCarriedTranscript(home: string, transcript: string, resume: string | undefined): Record<string, string> {
  if (resume !== undefined) {
    const dir = join(home, "projects", SEAT_PROJECT);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileSync(transcript, join(dir, `${resume}.jsonl`), constants.COPYFILE_EXCL);
  }
  return { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_PROJECT_DIR_NAME: SEAT_PROJECT, ...(resume !== undefined ? { COTAL_CLAUDE_CARRIED: resume } : {}) };
}

/**
 * Write a carried seat's fork record once Claude has forked: the digest of the transcript its
 * `--resume` read, which the manager holds to the carried claim before it records the seat's
 * provenance. Claude starts the fork as `source: "fork"`, a new session whose `transcript_path` sits
 * in the project `--resume` searches first, and the source is hashed there. Any other start writes
 * nothing, which the manager refuses; a later fork of the same seat keeps the first record.
 */
export function recordCarriedFork(env: NodeJS.ProcessEnv, ev: Record<string, unknown>): void {
  const source = env.COTAL_CLAUDE_CARRIED;
  if (!source || !env.CLAUDE_CONFIG_DIR || ev.source !== "fork") return;
  const project = join(env.CLAUDE_CONFIG_DIR, "projects", SEAT_PROJECT);
  if (typeof ev.session_id !== "string" || ev.session_id === source || ev.transcript_path !== join(project, `${ev.session_id}.jsonl`)) return;
  writeForkRecord(env.CLAUDE_CONFIG_DIR, source);
}

/** The same record for a seat without Claude's terminal, where Claude reports no session start. The seat calls this once Claude has
 *  answered its first request: Claude loads the conversation that `--resume` names before that, and ends when its home holds none. */
export function recordAnsweredFork(env: NodeJS.ProcessEnv): void {
  if (env.COTAL_CLAUDE_CARRIED && env.CLAUDE_CONFIG_DIR) writeForkRecord(env.CLAUDE_CONFIG_DIR, env.COTAL_CLAUDE_CARRIED);
}

function writeForkRecord(home: string, source: string): void {
  const transcript = join(home, "projects", SEAT_PROJECT, `${source}.jsonl`);
  const title = titleOf(transcript);
  try {
    writeFileSync(carriedForkRecord(home), JSON.stringify({ source, ...(title ? { title } : {}), transcriptSha256: sha256(transcript) }), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}
