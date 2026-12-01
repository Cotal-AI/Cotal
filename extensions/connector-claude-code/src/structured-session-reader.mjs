import { dirname, isAbsolute, join } from "node:path";
import { getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk";

const MAX_ITEMS = 257;
const [kind, dir, sessionId, ...extra] = process.argv.slice(2);
if (extra.length || dir !== process.cwd() || !isAbsolute(dir)) {
  throw new Error("Structured read requires the child working directory");
}

if (kind === "sessions" && sessionId === undefined) {
  const rows = await listSessions({ dir, includeWorktrees: false, includeProgrammatic: true, limit: MAX_ITEMS });
  process.stdout.write(JSON.stringify(rows.map(({ sessionId, cwd, lastModified, archived }) => ({ sessionId, cwd, lastModified, archived }))));
} else if (kind === "history" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId ?? "")) {
  const home = process.env.HOME;
  if (!home || home !== process.env.CLAUDE_CONFIG_DIR || home !== process.env.TMPDIR || !isAbsolute(home)) {
    throw new Error("Structured history requires an isolated profile");
  }
  const project = join(home, "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
  if (dirname(project) !== join(home, "projects")) throw new Error("Invalid isolated project key");
  const rows = await getSessionMessages(sessionId, { dir, includeSystemMessages: false, limit: MAX_ITEMS });
  process.stdout.write(JSON.stringify(rows));
} else {
  throw new Error("Unsupported structured session read");
}
