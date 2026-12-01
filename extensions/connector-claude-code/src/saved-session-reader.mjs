import { isAbsolute } from "node:path";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";

const [dir, count, ...extra] = process.argv.slice(2);
const limit = Number(count);
if (extra.length || dir !== process.cwd() || !isAbsolute(dir) || !Number.isSafeInteger(limit) || limit < 1 || limit > 257) {
  throw new Error("Saved-session listing requires the child working directory and a bounded count");
}

const rows = await listSessions({ dir, limit, includeWorktrees: false, includeProgrammatic: false });
// The parent verifies folder and transcript identity. Do not send conversation text across this pipe.
process.stdout.write(JSON.stringify(rows.map(({ sessionId, cwd, lastModified, archived }) => ({
  sessionId, cwd, lastModified, archived,
}))));
