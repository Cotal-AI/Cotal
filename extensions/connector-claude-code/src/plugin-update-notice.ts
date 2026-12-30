import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { processStartToken } from "@cotal-ai/core/advisory-lock";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import { win32CreationAsset } from "./win32-creation-asset.js";

const RELEASE = /^(\d{1,9}\.\d{1,9}\.\d{1,9})$/;

function installedRelease(root: string): string | undefined {
  const { version } = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown };
  // The Git marketplace stamps the release alone. Setup appends an asset digest.
  const release = typeof version === "string" ? /^(\d{1,9}\.\d{1,9}\.\d{1,9})(?:\+[0-9a-f]{12})?$/.exec(version)?.[1] : undefined;
  return release === "0.0.0" ? undefined : release;
}

/** Use Claude's PID, not the command hook's PID or its launching shell. Never guess an identity. */
function processKey(root: string): string | undefined {
  const raw = process.env.CLAUDE_PID;
  if (!raw || !/^\d{1,10}$/.test(raw)) return undefined;
  const pid = Number(raw);
  if (pid <= 1 || pid > 0x7fffffff) return undefined;
  const start = process.platform === "win32" ? windowsStartToken(pid) : processStartToken(pid);
  if (!start) return undefined;
  // Linux start ticks are relative to boot. A temp directory can survive a reboot.
  const boot = process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : "";
  return createHash("sha256").update(JSON.stringify([root, pid, start, boot])).digest("hex");
}

function windowsStartToken(pid: number): string | undefined {
  // Resolve beside the shipped hook: Claude runs the plugin without the connector's npm dependencies.
  const binding: { creationToken(pid: number): string | undefined } = require(join(__dirname, "..", win32CreationAsset));
  return binding.creationToken(pid);
}

/** A new Claude process gets a fresh baseline even if it resumes the same conversation ID. */
export function pluginUpdateNotice(event: unknown, reply: string): string {
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  const e = event as { hook_event_name?: unknown; session_id?: unknown; transcript_path?: unknown; agent_id?: unknown; source?: unknown; reason?: unknown } | null;
  if (!root || !isAbsolute(root) || e?.agent_id !== undefined || typeof e?.session_id !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(e.session_id) || typeof e.transcript_path !== "string" ||
      !isAbsolute(e.transcript_path) || basename(e.transcript_path) !== `${e.session_id}.jsonl`) return reply;
  const hook = e.hook_event_name;
  if (hook !== "SessionStart" && hook !== "SessionEnd" && hook !== "UserPromptSubmit") return reply;
  const key = processKey(root);
  if (!key) return reply;
  const uid = process.getuid?.();
  const dir = join(tmpdir(), `cotal-claude-updates-${uid ?? "local"}`);
  const state = lstatSync(dir, { throwIfNoEntry: false });
  if (state && (!state.isDirectory() || uid !== undefined && (state.uid !== uid || (state.mode & 0o077) !== 0))) return reply;
  const file = join(dir, key);
  const sent = `${file}.sent`;
  if (hook === "SessionEnd") {
    // SessionEnd also fires on conversation switches. Only a known exit retires this state.
    if (e.reason === "prompt_input_exit" || e.reason === "logout") {
      rmSync(file, { force: true });
      rmSync(sent, { force: true });
    }
    return reply;
  }
  if (hook === "SessionStart") {
    // In-app resume uses the same host as the previous conversation, so its baseline wins.
    if (e.source !== "startup" && e.source !== "resume" && e.source !== "fork" ||
        lstatSync(file, { throwIfNoEntry: false })) return reply;
    const release = installedRelease(root);
    if (release) {
      // Recheck the ACL on Windows in case an earlier directory creation stopped before hardening.
      if (!state || process.platform === "win32") mkSecretDir(dir);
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
  const result = JSON.parse(reply || "{}") as { decision?: unknown; systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  // No turn starts for a refused prompt, so the notice waits for the next one.
  if (result.decision === "block") return reply;
  const notice = `This conversation is running Cotal plugin ${loaded}. Restart this conversation to load the installed version ${current}.`;
  const systemMessage = [result.systemMessage, notice].filter(Boolean).join("\n");
  const extra = result.hookSpecificOutput;
  const additionalContext = [extra?.additionalContext, notice].filter(Boolean).join("\n\n");
  writeFileSync(sent, "", { flag: "wx", mode: 0o600 });
  return JSON.stringify({ ...result, systemMessage, hookSpecificOutput: { ...extra, hookEventName: hook, additionalContext } });
}
