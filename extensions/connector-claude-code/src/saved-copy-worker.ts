import { fsyncSync, readFileSync } from "node:fs";
import { copyClaudeSavedTranscript } from "./saved-transcript-copy.js";
import { exactClaudeTranscriptLines, isClaudeSessionId } from "./saved-session-record.js";
import { ClaudeTranscriptSizeError, claudeTranscriptLines } from "./transcript-file.js";

// Only descriptors inherited from the launcher are usable. The worker never opens a transcript by name.
try {
  const { size, owner, cwd, source, destination, revision, recordedCwd } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof size !== "string" || !/^[1-9]\d*$/.test(size) || !Number.isSafeInteger(owner) || typeof cwd !== "string" ||
    !isClaudeSessionId(source) || (destination !== undefined && !isClaudeSessionId(destination)) ||
    [revision, recordedCwd].some((value) => value !== undefined && typeof value !== "string")) throw new Error("invalid worker input");
  const checkOwner = () => {
    if (process.ppid !== owner) throw new Error("the launch process exited");
  };
  if (destination !== undefined) {
    copyClaudeSavedTranscript(3, BigInt(size), 4, cwd, source, destination, revision, { checkOwner }, recordedCwd);
    fsyncSync(4);
  } else if (!exactClaudeTranscriptLines(claudeTranscriptLines(3, BigInt(size), undefined, null, undefined, checkOwner), cwd, source)) {
    throw new Error("unexpected transcript scope");
  }
  checkOwner();
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") process.stdout.write("disk\n");
  else if (error instanceof ClaudeTranscriptSizeError) process.stdout.write(`record\n${error.message}\n`);
  process.exitCode = 1;
}
