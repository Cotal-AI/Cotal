import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { SavedSessionList, SavedSessionListOpts } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";
import { claudeReleaseRefusal } from "./claude-release.js";
import { CLAUDE_PROVIDER_KEYS } from "./provider-keys.js";
import { checkClaudeProject, claudeLocalStore, claudeProjectIdentity, claudeRecordRevision, hasClaudeProjectOverride } from "./saved-session-record.js";
import { listClaudeSavedSessions } from "./saved-sessions.js";
import { hasSessionPackage, NO_SESSION_PACKAGE } from "./session-package.js";

const exec = promisify(execFile);
const READ_TIMEOUT_MS = 10_000;
const MAX_READER_BYTES = 512 * 1024;
/** The oldest Claude Code whose local store and session rows this reader was run against. A later release is
 *  taken to keep its store where this one does and in the same form; nothing here notices when one does not.
 *  A row it cannot match to a transcript is left out, and a fork reads the whole transcript before it starts. */
const SAVED_SESSIONS_FLOOR = [2, 1, 332] as const;
const REPORTED = /^(\S+) \(Claude Code\)$/;

/** Only these values select the local Linux store. Do not give the independent SDK reader shell
 * preload variables, provider credentials, MCP keys or seat credentials. */
function readerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    HOME: env.HOME,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
    DO_NOT_TRACK: "1",
  };
}

export async function stoppedClaudeRevision(opts: SavedSessionListOpts & { id: string; store: string }, reader: string): Promise<string | undefined> {
  if (!hasSessionPackage(reader)) return undefined;
  const env = launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath });
  const store = claudeLocalStore(opts.cwd, env);
  if (!store?.initialized || store.identity !== opts.store) return undefined;
  const { gap, folder } = checkClaudeProject(store.project, opts.folderWriterGap);
  if (gap !== undefined) return undefined;
  const revision = await claudeRecordRevision(store, opts.cwd, opts.id);
  return claudeProjectIdentity(store.project) === folder && claudeLocalStore(opts.cwd, env)?.identity === store.identity ? revision : undefined;
}

/** Read the launch profile through a connector-owned child. Neither its path nor the profile's
 * store identity is a public option. */
export async function readClaudeSavedSessionProfile(opts: SavedSessionListOpts, reader: string, source?: NodeJS.ProcessEnv): Promise<SavedSessionList> {
  const env = launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath }, source);
  const bin = opts.resolvedBinaries?.claude;
  if (process.platform !== "linux" || !bin || !isAbsolute(bin) || !isAbsolute(reader))
    return { supported: false as const, reason: "Saved sessions need a resolved Claude Code binary and reader on Linux" };
  if (!hasSessionPackage(reader))
    return { supported: false as const, reason: `Saved sessions need ${NO_SESSION_PACKAGE}` };
  if (hasClaudeProjectOverride(env))
    return { supported: false as const, reason: "Saved sessions require the default local Claude Code project store" };
  const storeEnv = readerEnv(env);
  const store = claudeLocalStore(opts.cwd, storeEnv);
  if (!store) return { supported: false as const, reason: "Claude Code does not have a qualified local saved-session store here" };
  // A check that could not read its evidence rejects: it does not say that there is no store.
  const { folder, gap } = checkClaudeProject(store.project, opts.folderWriterGap);
  if (gap !== undefined)
    return { supported: false, reason: `Saved sessions require a Claude project store writable only by the host user, and the store ${gap}` };
  try {
    const { stdout: version } = await exec(bin, ["--version"], {
      cwd: opts.cwd, env: { ...storeEnv, PATH: env.PATH }, timeout: READ_TIMEOUT_MS, maxBuffer: 4096, windowsHide: true,
    });
    const reported = REPORTED.exec(version.trim())?.[1];
    const refusal = reported === undefined ? "the program did not report a Claude Code release" : claudeReleaseRefusal(reported, SAVED_SESSIONS_FLOOR);
    if (refusal !== undefined)
      return { supported: false as const, reason: `Saved sessions need Claude Code ${SAVED_SESSIONS_FLOOR.join(".")} or later: ${refusal}` };
    const sessions = await listClaudeSavedSessions(opts.cwd, store, async ({ dir, limit }) => {
      const { stdout } = await exec(process.execPath, [reader, dir, String(limit)], {
        cwd: dir, env: storeEnv, timeout: READ_TIMEOUT_MS, maxBuffer: MAX_READER_BYTES, windowsHide: true,
      });
      return JSON.parse(stdout);
    });
    if (claudeProjectIdentity(store.project) !== folder || claudeLocalStore(opts.cwd, storeEnv)?.identity !== store.identity) throw new Error("Claude Code changed store during listing");
    return { supported: true as const, store: store.identity, sessions };
  } catch {
    // Subprocess diagnostics can include private paths or output. Do not return them to the caller.
    throw new Error("Claude Code did not provide a usable saved-session listing");
  }
}
