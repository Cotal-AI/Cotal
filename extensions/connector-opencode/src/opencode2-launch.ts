import { briefing, configFromEnv, controlFromEnv, eventPlaneArmed, scrubLaunchMaterial } from "@cotal-ai/connector-core";
import { LAUNCH_MATERIAL_ENV } from "@cotal-ai/core";
import { isAbsolute } from "node:path";
import { nativeHeaders } from "./native-rows2.js";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
import { qualifiedOpenCode2Version } from "./opencode-line.js";
import { forkApprovedOpenCodeSession, takeApprovedForkSource } from "./approved-fork2.js";
import { continuationTargetFromEnv, lookupSession, resolveContinuation, sessionStatePathFromEnv } from "./session-continuation.js";
import { scrubTuiEndpoint, tuiEndpointFromEnv } from "./tui-control.js";

interface RootSession { id?: string | undefined; directory?: string | undefined }
type Launch = ReturnType<typeof readLaunch> & { root?: Promise<RootSession>; bootSent?: true };
// An edited local plugin gets a new module instance in the same server process.
const custodyKey = Symbol.for("cotal.opencode2.launch");
const custody = globalThis as { [custodyKey]?: { key: string; launch: Launch } };

export function clearOpencode2Launch(): void {
  delete custody[custodyKey];
}

function readLaunch() {
  const config = configFromEnv();
  const eventsArmed = eventPlaneArmed(config);
  const control = controlFromEnv();
  const tuiEndpoint = tuiEndpointFromEnv();
  const sessionStatePath = sessionStatePathFromEnv();
  const target = continuationTargetFromEnv();
  const forkSource = takeApprovedForkSource();
  if (forkSource && (!control || !sessionStatePath || target)) throw new Error("opencode connector: an approved fork requires a new managed seat");
  scrubTuiEndpoint();
  scrubLaunchMaterial();
  config.connector = "opencode";
  return { config, eventsArmed, control, tuiEndpoint, sessionStatePath, target, forkSource, header: nativeHeaders() };
}

/** A host reload can run setup again in the same process. It reuses the already parsed launch,
 *  without restoring the material file or passing its secrets back through the environment. */
export function opencode2Launch(serverUrl: string): Launch {
  const uid = process.env.COTAL_LIFECYCLE_UID?.trim();
  if (!uid || !qualifiedOpenCode2Version(process.env.COTAL_OPENCODE_VERSION)) return readLaunch();
  const key = JSON.stringify([serverUrl, uid, process.env.COTAL_SPACE, process.env.COTAL_NAME,
    process.env.COTAL_ID, process.env.COTAL_AGENT_FILE]);
  const retained = custody[custodyKey];
  if (retained?.key === key && !process.env[LAUNCH_MATERIAL_ENV]) return retained.launch;
  const launch = readLaunch();
  Object.defineProperty(custody, custodyKey, { value: { key, launch }, configurable: true });
  if (!retained) process.once("exit", clearOpencode2Launch);
  return launch;
}

function rootInfo({ data }: { data?: { id?: string; location?: { directory?: unknown } } }): RootSession {
  const directory = data?.location?.directory;
  return { id: data?.id, directory: typeof directory === "string" && isAbsolute(directory) ? directory : undefined };
}

async function lookupRoot(api: OpenCodeApi, id: string): Promise<RootSession | undefined> {
  const found = await lookupSession((path) => api<Parameters<typeof rootInfo>[0]>(path, undefined, 10_000),
    (sid) => `/api/session/${encodeURIComponent(sid)}`, id);
  return found && rootInfo(found);
}

/** Start a root once. A reload checks the exact original ID at the same native location. A missing
 *  root or ambiguous create result does not authorize another create. */
export async function resolveOpencode2Root(launch: Launch, api: OpenCodeApi, title: string): Promise<RootSession> {
  if (!launch.root) {
    const source = launch.forkSource;
    launch.forkSource = undefined;
    if (source) launch.root = forkApprovedOpenCodeSession(api, source);
    else if (launch.target) launch.root = resolveContinuation(launch.target, (id) => lookupRoot(api, id));
    else launch.root = api<Parameters<typeof rootInfo>[0]>("/api/session", { method: "POST", body: JSON.stringify({ title }) }, 10_000).then(rootInfo);
    return launch.root;
  }
  const root = await launch.root;
  if (!root.id) throw new Error("opencode connector: original native session could not be established");
  const next = await resolveContinuation({ reopenSession: root.id }, (id) => lookupRoot(api, id));
  if (next.directory !== root.directory) throw new Error("opencode connector: original native session moved to another location");
  return next;
}

const INSTRUCTION_KEY = "cotal-persona";
const MAX_INSTRUCTION_BYTES = 256 * 1024;

/** Prove the exact root has the additive instructions before announcing it or joining the mesh. */
export async function provisionOpencode2Instructions(
  api: OpenCodeApi, root: RootSession, config: Launch["config"], persona: string, version: string | undefined, signal: AbortSignal,
): Promise<void> {
  const refusal = `OpenCode ${version?.trim() || "(unknown version)"}: the agent's instructions could not be given to it`;
  if (!root.id) throw new Error(`${refusal}: OpenCode returned no session ID`);
  const value = [persona, briefing(config, "opencode")].filter(Boolean).join("\n\n");
  const size = Buffer.byteLength(JSON.stringify(value));
  if (size > MAX_INSTRUCTION_BYTES) throw new Error(`${refusal}: ${size} bytes exceeds the ${MAX_INSTRUCTION_BYTES}-byte limit`);
  const path = `/api/experimental/session/${encodeURIComponent(root.id)}/instructions/entries`;
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    await api(`${path}/${INSTRUCTION_KEY}`, { method: "PUT", body: JSON.stringify({ value }), redirect: "error", signal: requestSignal }, undefined, MAX_INSTRUCTION_BYTES);
    const answer = await api<{ data?: unknown }>(path, { redirect: "error", signal: requestSignal }, undefined, 4 * MAX_INSTRUCTION_BYTES);
    const entries = Array.isArray(answer?.data) ? answer.data.filter((entry) => entry?.key === INSTRUCTION_KEY) : [];
    if (entries.length === 1 && entries[0].value === value) return;
  } catch (error) {
    // Error response bodies can contain the submitted text. Report only the status or failed check.
    const detail = error instanceof OpenCodeHttpError ? `OpenCode returned HTTP ${error.status}` : "the instruction write or read-back failed";
    throw new Error(`${refusal}: ${detail}`);
  }
  throw new Error(`${refusal}: OpenCode did not return the stored instructions`);
}
