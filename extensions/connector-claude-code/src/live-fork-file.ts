import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createPrivateFileParts, LOCAL_FORK_FILE_DIR, LOCAL_FORK_FILE_MAX_BYTES, LOCAL_FORK_FILE_TOKEN } from "@cotal-ai/core";
import { exactClaudeTranscriptLines, isClaudeSessionId, type ClaudeLocalStore } from "./saved-session-record.js";
import { claudeTranscriptLines } from "./transcript-file.js";

export class LiveForkTooLarge extends Error {
  constructor(readonly bytes: number) { super("The live transcript is too large to copy."); }
}

export function withLiveForkDestination<T>(token: string, use: (output: ReturnType<typeof createPrivateFileParts>, assertCurrent: () => void) => Promise<T>): Promise<T> {
  if (!LOCAL_FORK_FILE_TOKEN.test(token)) throw new Error("Invalid live fork token.");
  const owner = process.getuid!();
  const home = realpathSync(userInfo().homedir);
  const account = lstatSync(home);
  if (!account.isDirectory() || account.uid !== owner || (account.mode & 0o022) !== 0) throw new Error("Uncontrolled home directory.");
  const root = join(home, LOCAL_FORK_FILE_DIR), dir = join(root, token);
  const assertPrivate = (info: BigIntStats) => {
    if (!info.isDirectory() || info.uid !== BigInt(owner) || (info.mode & 0o777n) !== 0o700n) throw new Error("Uncontrolled live fork directory.");
  };
  assertPrivate(lstatSync(root, { bigint: true }));
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  return (async () => {
    try {
      const pinned = `/proc/self/fd/${fd}`;
      const before = fstatSync(fd, { bigint: true });
      assertPrivate(before);
      const assertCurrent = () => {
        const after = lstatSync(dir, { bigint: true });
        assertPrivate(after);
        if (after.dev !== before.dev || after.ino !== before.ino || realpathSync(pinned) !== dir) throw new Error("The live fork directory moved.");
      };
      assertCurrent();
      const output = createPrivateFileParts(join(pinned, "snapshot"));
      try { return await use(output, assertCurrent); }
      finally { output.discard(); }
    } finally { closeSync(fd); }
  })();
}

/** Hash the entire transcript and optionally stage it; a changed file never publishes its stage. */
export function scanLiveClaudeSource(store: ClaudeLocalStore, cwd: string, session: string, destination?: ReturnType<typeof createPrivateFileParts>) {
  if (!isClaudeSessionId(session) || realpathSync(store.project) !== store.project) throw new Error("Invalid transcript store.");
  const fd = openSync(join(store.project, `${session}.jsonl`), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n || before.size <= 0n)
      throw new Error("Invalid transcript file.");
    const size = Number(before.size);
    if (size > LOCAL_FORK_FILE_MAX_BYTES) throw new LiveForkTooLarge(size);
    const hash = createHash("sha256");
    const lines = claudeTranscriptLines(fd, before.size, hash, performance.now() + 8_000, destination?.write);
    if (!exactClaudeTranscriptLines(lines, cwd, session)) throw new Error("The transcript does not belong to this session and directory.");
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error("The transcript changed during the copy.");
    return { revision: hash.digest("hex"), size };
  } finally { closeSync(fd); }
}
