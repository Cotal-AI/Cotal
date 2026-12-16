/** Personal lifecycle capture uses ordinary command hooks. The native security guard intentionally
 * keeps classic.* out of user modules; it still permits these unchanged command-hook events. */
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { controlCall, MAX_CONTROL_REQUEST_BYTES } from "@cotal-ai/core/control-exchange";
import { nativeSocketPath, wakeSockets } from "./wake-paths.js";
import { NATIVE_ID, PERSONAL_LIFECYCLE, personalRoutes, personalSession } from "./personal-hook-routes.js";
import { scopeOf, toolCalls } from "./prompt-hook-evidence.js";

function stateFile(session: string): string {
  if (!NATIVE_ID.test(session)) throw new Error("invalid native session identity");
  const root = join(tmpdir(), `cotal-claude-native-${process.getuid?.() ?? "local"}`);
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())))
    throw new Error("native session state is not this user's private directory");
  mkSecretDir(root);
  return join(root, `${session}.json`);
}

function readRecord(file: string): Record<string, unknown> | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isFile() || st.size > 16_384 || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)))
    throw new Error("native session state is not an owner-private bounded regular file");
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid native session state");
  return value as Record<string, unknown>;
}

function transcriptMatches(session: string, path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && basename(path) === `${session}.jsonl`;
}

export function readPersonalBinding(session: string): Record<string, unknown> {
  const event = readRecord(stateFile(session));
  if (!event || event.session_id !== session || !transcriptMatches(session, event.transcript_path))
    throw new Error("no native command-hook transcript binding for this session");
  return event;
}

async function forwardLegacy(event: Record<string, unknown>, paths: string[]): Promise<void> {
  if (!paths.length) throw new Error("no local native lifecycle server");
  await Promise.all(paths.map((path) => new Promise<void>((resolve, reject) => {
    const socket = createConnection(nativeSocketPath(path));
    let reply = "";
    socket.setEncoding("utf8");
    socket.setTimeout(2_000, () => socket.destroy(new Error("native lifecycle relay timed out")));
    socket.on("connect", () => socket.write(`${JSON.stringify({ op: "native", event })}\n`));
    socket.on("data", (data: string) => { reply += data; if (reply.length > 128) socket.destroy(); });
    socket.on("error", reject);
    socket.on("close", () => {
      try { if (JSON.parse(reply).ok === true) resolve(); else reject(new Error("native lifecycle binding refused")); }
      catch { reject(new Error("native lifecycle binding was not confirmed")); }
    });
  })));
}

/** The native module supplies its host pid. Keep it separate so simultaneous command hooks cannot
 * overwrite the route while saving newer metadata. No identity is inferred from a lone server. */
export async function bindPersonalSession(event: Record<string, unknown>, hostPid: number): Promise<void> {
  const session = event.session_id;
  if (typeof session !== "string" || !Number.isInteger(hostPid) || hostPid <= 0)
    throw new Error("invalid native lifecycle binding");
  const previous = readPersonalBinding(session);
  const bound = personalSession(previous);
  if (!bound || bound.path !== event.transcript_path)
    throw new Error("native lifecycle binding does not match the command hook");
  writeSecretFileAtomic(`${stateFile(session)}.host`, JSON.stringify({ hostPid }));
  const routes = personalRoutes(session, bound.path, hostPid);
  const modern = new Set(routes.map((route) => route.serverPid));
  const legacy = wakeSockets(hostPid, modern);
  const results = await Promise.allSettled([
    ...routes.map((route) => route.bound ? Promise.resolve() : acknowledge(route.endpoint, { ...previous, cotal_personal_binding: true })),
    ...(legacy.length ? [forwardLegacy(event, legacy)] : []),
  ]);
  if (!results.some((result) => result.status === "fulfilled")) throw new Error("native lifecycle binding was not confirmed");
}

async function acknowledge(endpoint: Parameters<typeof controlCall>[0], event: Record<string, unknown>): Promise<void> {
  const reply = await controlCall(endpoint, { event }, { timeoutMs: ACK_MS, maxReplyBytes: 128 });
  if (JSON.parse(reply).ok !== true) throw new Error("native lifecycle relay refused");
}

const METADATA = ["hook_event_name", "session_id", "transcript_path", "cwd", "source", "notification_type", "error", "model"] as const;
const ACK_MS = 1200;

function safeLifecycle(event: Record<string, unknown>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of METADATA)
    if (typeof event[key] === "string" && event[key].length <= 4096) safe[key] = event[key];
  if (JSON.stringify(safe).length > 8192) throw new Error("native command-hook metadata is too large");
  return safe;
}

function batchEvidence(event: Record<string, unknown>) {
  if (!Array.isArray(event.tool_calls) || event.tool_calls.length > 256) return undefined;
  return toolCalls(event).filter((call) => call.tool.length <= 256);
}

/** Ordinary hooks deliver bounded metadata. Only a permission uses the held-reply path. */
export async function observePersonalHook(value: unknown): Promise<void> {
  const native = personalSession(value);
  if (!native) return;
  const { event, path, session } = native;
  const name = event.hook_event_name!;
  const scope = scopeOf(event);
  const main = event.agent_id === undefined;
  if (main ? !PERSONAL_LIFECYCLE.has(name) : !scope || scope.length > 128 || (name !== "PostToolBatch" && name !== "SubagentStop")) return;
  const safe = safeLifecycle(event);
  const file = main ? stateFile(session) : undefined;
  const previous = file && readRecord(file);
  if (previous && previous.transcript_path !== path)
    throw new Error("native command hook changed its session transcript");
  if (file) writeSecretFileAtomic(file, JSON.stringify(safe));
  const target = file ? readRecord(`${file}.host`) : undefined;
  const hostPid = target?.hostPid;
  if (target && (typeof hostPid !== "number" || !Number.isSafeInteger(hostPid) || hostPid <= 0)) throw new Error("invalid native lifecycle host");
  const routes = personalRoutes(session, path);
  const siblings = typeof hostPid === "number" ? personalRoutes(session, path, hostPid) : [];
  const endpoints = new Map([...siblings, ...routes].map((route) => [route.endpoint.path, route]));
  const batch = endpoints.size > 0 && name === "PostToolBatch" ? batchEvidence(event) : undefined;
  const proven = { ...safe, ...(scope ? { agent_id: scope } : {}), ...(batch ? { cotal_prompt_batch: batch } : {}) };
  const evidence = [...endpoints.values()].flatMap((route) => route.bound ? [acknowledge(route.endpoint, proven)] :
    main && name !== "SessionEnd" ? [acknowledge(route.endpoint, { ...safe, cotal_personal_binding: true })] : []);
  if (typeof hostPid === "number") {
    const provenPids = new Set([...endpoints.values()].filter((route) => route.hostPid === hostPid).map((route) => route.serverPid));
    const legacy = wakeSockets(hostPid, provenPids);
    if (legacy.length) evidence.push(forwardLegacy(safe, legacy));
  }
  const results = await Promise.allSettled(evidence);
  if (file && name === "SessionEnd" && ((!target && !results.length) || results.some((result) => result.status === "fulfilled"))) {
    try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (target) {
      try { unlinkSync(`${file}.host`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}

/** Ask every bound host whether it can hold this dialog, then send its input to only one. */
export async function personalPermission(value: unknown) {
  const native = personalSession(value);
  if (!native || native.event.hook_event_name !== "PermissionRequest") return undefined;
  const { event, path, session } = native;
  const routes = personalRoutes(session, path);
  if (!routes.length) return undefined;
  const safe = safeLifecycle(event);
  const scope = scopeOf(event);
  if ((event.agent_id !== undefined && (!scope || scope.length > 128)) || typeof event.tool_name !== "string" || event.tool_name.length > 256) return undefined;
  const mcp = (event.mcp_server as { name?: unknown } | null | undefined)?.name;
  const hold = { ...safe, ...(scope ? { agent_id: scope } : {}), tool_name: event.tool_name, tool_input: event.tool_input,
    ...(typeof mcp === "string" && mcp.length <= 256 ? { mcp_server: { name: mcp } } : {}) };
  if (Buffer.byteLength(JSON.stringify({ event: hold, handoff: true })) > MAX_CONTROL_REQUEST_BYTES) return undefined;
  const candidates = await Promise.allSettled(routes.map(async (route) => {
    await acknowledge(route.endpoint, { ...safe, hook_event_name: "CotalPromptRoute" });
    return route;
  }));
  const ready = candidates.find((candidate) => candidate.status === "fulfilled");
  return ready?.status === "fulfilled" ? { endpoint: ready.value.endpoint, event: hold } : undefined;
}
