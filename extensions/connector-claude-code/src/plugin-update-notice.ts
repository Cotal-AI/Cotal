import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";

const RELEASE = /^(\d{1,9}\.\d{1,9}\.\d{1,9})$/;

function installedRelease(root: string): string | undefined {
  const { version } = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown };
  return typeof version === "string" && /^(\d{1,9}\.\d{1,9}\.\d{1,9})\+[0-9a-f]{12}$/.exec(version)?.[1] || undefined;
}

/** Claude launches a fresh command hook for each event, so the baseline lives with the session ID. */
export function pluginUpdateNotice(event: unknown, reply: string): string {
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  const e = event as { hook_event_name?: unknown; session_id?: unknown; transcript_path?: unknown; agent_id?: unknown } | null;
  if (!root || !isAbsolute(root) || e?.agent_id !== undefined || typeof e?.session_id !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(e.session_id) || typeof e.transcript_path !== "string" ||
      !isAbsolute(e.transcript_path) || basename(e.transcript_path) !== `${e.session_id}.jsonl`) return reply;
  const hook = e.hook_event_name;
  if (hook !== "SessionStart" && hook !== "SessionEnd" && hook !== "UserPromptSubmit") return reply;
  const uid = process.getuid?.();
  const dir = join(tmpdir(), `cotal-claude-updates-${uid ?? "local"}`);
  const state = lstatSync(dir, { throwIfNoEntry: false });
  if (state && (!state.isDirectory() || uid !== undefined && (state.uid !== uid || (state.mode & 0o077) !== 0))) return reply;
  const file = join(dir, e.session_id);
  const sent = `${file}.sent`;
  if (hook === "SessionEnd") {
    rmSync(file, { force: true });
    rmSync(sent, { force: true });
    return reply;
  }
  if (hook === "SessionStart") {
    const release = installedRelease(root);
    if (release && !lstatSync(file, { throwIfNoEntry: false })) {
      mkSecretDir(dir);
      writeFileSync(file, release, { flag: "wx", mode: 0o600 });
    }
    return reply;
  }
  const previous = lstatSync(file, { throwIfNoEntry: false });
  if (!previous?.isFile() || previous.size > 29 || lstatSync(sent, { throwIfNoEntry: false })) return reply;
  const loaded = readFileSync(file, "utf8");
  const current = installedRelease(root);
  if (!RELEASE.test(loaded) || !current) return reply;
  const parts = loaded.split(".").map(Number);
  const difference = current.split(".").map((part, i) => Number(part) - parts[i]!).find(Boolean);
  if (difference === undefined || difference <= 0) return reply;
  const result = JSON.parse(reply || "{}") as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  const notice = `This conversation is running Cotal plugin ${loaded}. Restart this conversation to load the installed version ${current}.`;
  const systemMessage = [result.systemMessage, notice].filter(Boolean).join("\n");
  const extra = result.hookSpecificOutput;
  const additionalContext = [extra?.additionalContext, notice].filter(Boolean).join("\n\n");
  writeFileSync(sent, "", { flag: "wx", mode: 0o600 });
  return JSON.stringify({ ...result, systemMessage, hookSpecificOutput: { ...extra, hookEventName: hook, additionalContext } });
}
