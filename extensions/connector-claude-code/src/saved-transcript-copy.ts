import { createHash } from "node:crypto";
import { claudeRowScope } from "./saved-session-record.js";
import { assertClaudeTranscriptDigest, claudeTranscriptDeadline, claudeTranscriptLines, writeTranscriptBytes } from "./transcript-file.js";

/** The native journal is scoped by its top-level sessionId. Message IDs and parent links stay
 * together in the new session; nested references and message text keep their original bytes.
 * `recordedCwd` is given for a session of another computer: the folder there, which every message has
 * to name. The copy names `cwd` in its place, and in place of any other folder a record is headed with. */
export function copyClaudeSavedTranscript(input: number, size: bigint, output: number, cwd: string, source: string, destination: string,
  expectedRevision?: string, local?: { checkOwner?: () => void }, recordedCwd?: string): void {
  const deadline = local ? null : claudeTranscriptDeadline();
  const checkOwner = local?.checkOwner;
  const hash = createHash("sha256");
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let exact = false;
  for (const line of claudeTranscriptLines(input, size, hash, deadline, undefined, checkOwner)) {
    const row = line ? JSON.parse(line) as Record<string, unknown> | null : null;
    const matches = claudeRowScope(row, recordedCwd ?? cwd, source);
    if (matches === false) throw new Error("a Claude message belongs to another session or directory");
    exact ||= matches === true;
    let next = row?.sessionId === source ? changeField(line, "sessionId", source, destination) : line;
    if (recordedCwd !== undefined && typeof row?.cwd === "string") next = changeField(next, "cwd", row.cwd, cwd);
    const bytes = Buffer.from(`${next}\n`);
    pending.push(bytes);
    pendingBytes += bytes.length;
    if (pendingBytes >= 256 * 1024) {
      writeTranscriptBytes(output, Buffer.concat(pending, pendingBytes));
      pending.length = 0;
      pendingBytes = 0;
    }
  }
  if (!exact) throw new Error("the Claude transcript has no message for this session and directory");
  if (pendingBytes) writeTranscriptBytes(output, Buffer.concat(pending, pendingBytes));
  const revision = hash.digest("hex");
  if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error("the live Claude transcript no longer matches the approved revision");
  assertClaudeTranscriptDigest(input, size, revision, deadline, checkOwner);
}

/** Locate the top-level field in already valid JSON so a fork does not reserialize the rest of the record. */
function changeField(line: string, name: "sessionId" | "cwd", source: string, destination: string): string {
  const tokens = /["{}\[\]:,]/g;
  const stringEnd = /["\\]/g;
  const colon = /\s*:/y;
  const fieldLength = 6 * name.length + 2;
  const sourceLength = 6 * source.length + 2;
  let depth = 0, field = false, start = 0, result = "";
  for (let token = tokens.exec(line); token !== null; token = tokens.exec(line)) {
    const symbol = token[0];
    if (symbol === '"') {
      const end = endOfString(line, token.index + 1, stringEnd);
      tokens.lastIndex = end;
      if (depth !== 1) continue;
      const length = end - token.index;
      if (field && length <= sourceLength && JSON.parse(line.slice(token.index, end)) === source) {
        result += line.slice(start, token.index) + JSON.stringify(destination);
        start = end;
      }
      colon.lastIndex = end;
      field = length <= fieldLength && colon.test(line) && JSON.parse(line.slice(token.index, end)) === name;
    } else if (symbol === "{" || symbol === "[") {
      depth++;
      field = false;
    } else if (symbol === "}" || symbol === "]") {
      depth--;
    } else if (symbol === ",") {
      field = false;
    }
  }
  if (!start) throw new Error(`the Claude record has no ${name} to change`);
  return result + line.slice(start);
}

function endOfString(line: string, start: number, stringEnd: RegExp): number {
  stringEnd.lastIndex = start;
  for (let token = stringEnd.exec(line); token !== null; token = stringEnd.exec(line)) {
    if (token[0] === '"') return stringEnd.lastIndex;
    stringEnd.lastIndex++;
  }
  throw new Error("an unterminated Claude record string");
}
