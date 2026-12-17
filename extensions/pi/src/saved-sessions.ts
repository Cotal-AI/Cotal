import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { LaunchOpts, SavedSessionInfo, SavedSessionList, SavedSessionListOpts } from "@cotal-ai/core";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";

const exec = promisify(execFile);
const SAVED_SESSIONS_MIN_PI = [0, 84, 3] as const;
const MAX_SESSIONS = 256;
/** The largest Pi session a saved-session fork copies. A longer one is not listed. */
const MAX_FORK_BYTES = 8 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const FORK_REF = /^pfr1_[A-Za-z0-9_-]{24}$/;
/** A live seat's store, as the Manager names it for a fork of that seat. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const unsupported = (): SavedSessionList => ({ supported: false, reason: "pi lists saved sessions only from an installed 0.84.3 or newer package" });

function isQualifiedPiVersion(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:$|-)/.exec(version);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    const have = Number(parts[i + 1]), need = SAVED_SESSIONS_MIN_PI[i]!;
    if (have !== need) return have > need;
  }
  return true;
}

/** Runs in a child Node with Pi's own package. It picks the session folder as Pi's startup does
 *  (`PI_CODING_AGENT_SESSION_DIR`, then the settings' `sessionDir`, then the agent folder's default)
 *  and lists it with `SessionManager.list`. The default folder is named explicitly, because Pi creates
 *  it when asked for it by default. Only rows recorded for exactly `cwd` are kept. */
const READER = `
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [pkg, cwd, max, maxBytes] = process.argv.slice(1);
const pi = await import(pathToFileURL(join(pkg, "dist", "index.js")).href);
const config = await import(pathToFileURL(join(pkg, "dist", "config.js")).href);
const agentDir = resolve(pi.getAgentDir());
const fromEnv = process.env[config.ENV_SESSION_DIR];
const configured = (fromEnv ? config.expandTildePath(fromEnv) : undefined) ?? pi.SettingsManager.create(cwd, agentDir).getSessionDir();
const dir = resolve(configured ?? join(agentDir, "sessions", "--" + resolve(cwd).replace(/^[/\\\\]/, "").replace(/[/\\\\:]/g, "-") + "--"));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const sessions = [];
for (const row of await pi.SessionManager.list(cwd, dir)) {
  if (row.cwd !== cwd || statSync(row.path).size > Number(maxBytes)) continue;
  if (sessions.length === Number(max)) break;
  sessions.push({ id: row.path, updatedAt: row.modified.toISOString(), revision: sha(readFileSync(row.path)) });
}
process.stdout.write(JSON.stringify({ store: sha(JSON.stringify([agentDir, dir])), sessions }) + "\\n");
`;

/** The installed Pi package behind a resolved `pi` binary, when it is a qualified build. */
function piPackage(bin: string | undefined): string | undefined {
  if (!bin || !isAbsolute(bin)) return undefined;
  let dir: string;
  try { dir = dirname(realpathSync(bin)); } catch { return undefined; }
  for (let up = 0; up < 4; up++, dir = dirname(dir)) {
    let manifest: { name?: unknown; version?: unknown };
    try { manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); } catch { continue; }
    return typeof manifest.name === "string" && /^(@[a-z0-9-]+\/)?pi-coding-agent$/.test(manifest.name) &&
      isQualifiedPiVersion(manifest.version) ? dir : undefined;
  }
  return undefined;
}

/** Whether this process is a qualified Pi build, read from the package of the Pi that is running,
 *  not from the copy of Pi's module an extension resolves. */
export function runsQualifiedPi(): boolean {
  return piPackage(process.argv[1]) !== undefined;
}

function project(value: unknown): SavedSessionList {
  const listing = value as { store?: unknown; sessions?: unknown } | null;
  if (typeof listing?.store !== "string" || !HEX.test(listing.store) || !Array.isArray(listing.sessions) || listing.sessions.length > MAX_SESSIONS)
    throw new Error("pi returned an invalid saved-session listing");
  const sessions: SavedSessionInfo[] = [];
  for (const row of listing.sessions as Record<string, unknown>[]) {
    if (typeof row?.id !== "string" || !isAbsolute(row.id) || !row.id.endsWith(".jsonl") || row.id.length > 512 || typeof row.revision !== "string" || !HEX.test(row.revision) ||
        typeof row.updatedAt !== "string" || Number.isNaN(Date.parse(row.updatedAt))) continue;
    // The id is the session file, so a fork never goes through Pi's lookup by id, which can search
    // other projects. A Pi session's name and first message are the person's own text; neither
    // reaches the Manager.
    sessions.push({ id: row.id, title: "Pi session", updatedAt: row.updatedAt, revision: row.revision, state: "saved" });
  }
  return { supported: true, store: listing.store, sessions };
}

/** The sessions Pi saved for exactly `cwd`, read with the installed Pi's own session manager in the
 *  environment a seat started there gets. Starts no model and writes no session. */
export async function listPiSavedSessions(opts: SavedSessionListOpts): Promise<SavedSessionList> {
  const pkg = piPackage(opts.resolvedBinaries?.pi);
  if (!pkg || !isAbsolute(opts.cwd)) return unsupported();
  try {
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", READER, pkg, opts.cwd, String(MAX_SESSIONS), String(MAX_FORK_BYTES)], {
      cwd: opts.cwd, env: launchEnv({ envAllow: opts.envAllow, path: opts.resolvedPath }), timeout: 10_000, maxBuffer: 256 * 1024, windowsHide: true,
    });
    return project(JSON.parse(stdout.trim().split("\n").at(-1) ?? ""));
  } catch {
    throw new Error("pi did not provide a usable saved-session listing");
  }
}

/** Refuses before any launch work a saved-session or live fork the Manager did not admit for this
 *  directory, and a retained fork reference: the seat reopens its own Pi session, never the reference. */
export function checkPiResumeSource(opts: Pick<LaunchOpts, "cwd" | "resume" | "resumeFromHandle" | "resumeSource">): void {
  if (opts.resume !== undefined && FORK_REF.test(opts.resume))
    throw new Error("pi connector: a saved-session fork is recorded by reference only and cannot be launched again from it");
  const source = opts.resumeSource;
  if (source === undefined && opts.resumeFromHandle !== true) return;
  if (!source || opts.resumeFromHandle !== true || !opts.resume || !isAbsolute(opts.resume) || !opts.resume.endsWith(".jsonl") ||
      source.cwd !== opts.cwd || !HEX.test(source.revision) || !(source.snapshot ? LIVE_STORE : HEX).test(source.store))
    throw new Error("pi connector: a saved-session fork needs the approved local directory, store and revision");
}

/** A live seat's session, as the Manager captured it from that seat at the approved revision. */
export function approvedPiSnapshot(snapshot: Uint8Array, revision: string, cwd: string): string {
  const bytes = Buffer.from(snapshot);
  const text = bytes.toString("utf8");
  let header: { type?: unknown; cwd?: unknown } | undefined;
  try { header = JSON.parse(text.slice(0, text.indexOf("\n"))) as typeof header; } catch { header = undefined; }
  if (!bytes.length || bytes.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || sha256(bytes) !== revision || !Buffer.from(text, "utf8").equals(bytes) ||
      header?.type !== "session" || header.cwd !== cwd)
    throw new Error("pi connector: the approved live session does not match this launch");
  return text;
}

/** The approved session's text, read once and checked against the revision it was listed at. */
export function approvedPiSource(path: string, revision: string): string {
  let bytes: Buffer;
  try {
    if (statSync(path).size > MAX_FORK_BYTES) throw new Error("too large");
    bytes = readFileSync(path);
  } catch {
    throw new Error("pi connector: the saved session changed or is gone since it was listed; list the saved sessions again");
  }
  const text = bytes.toString("utf8");
  if (sha256(bytes) !== revision || !Buffer.from(text, "utf8").equals(bytes))
    throw new Error("pi connector: the saved session changed or is gone since it was listed; list the saved sessions again");
  return text;
}
