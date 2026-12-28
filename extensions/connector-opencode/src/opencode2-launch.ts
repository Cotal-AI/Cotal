import { briefing, configFromEnv, controlFromEnv, eventPlaneArmed, materialConsent, scrubLaunchMaterial } from "@cotal-ai/connector-core";
import type { McpConsent } from "@cotal-ai/core";
import { LAUNCH_MATERIAL_ENV, readLaunchMaterial } from "@cotal-ai/core";
import { isAbsolute } from "node:path";
import { nativeHeaders } from "./native-rows2.js";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
import { qualifiedOpenCode2Version } from "./opencode-line.js";
import { forkApprovedOpenCodeSession, takeApprovedForkSource } from "./approved-fork2.js";
import { continuationTargetFromEnv, lookupSession, resolveContinuation, sessionStatePathFromEnv } from "./session-continuation.js";
import { scrubTuiEndpoint, tuiEndpointFromEnv } from "./tui-control.js";
import { SEAT_CREDENTIAL_PROOF_ENV, SEAT_CREDENTIAL_REFUSAL_ENV } from "./seat-own-env.js";
import { readCredentialCustodyRefusal } from "./credential-eligibility.js";

export interface ModelRef { providerID: string; id: string; variant?: string }

/** Whether `stored`, the model a session answers, is `ref`: the same provider and model, and the same variant with none read as `default`. */
export function storesModel(stored: { providerID?: unknown; id?: unknown; variant?: unknown } | undefined, ref: ModelRef): boolean {
  return stored?.providerID === ref.providerID && stored.id === ref.id && (stored.variant ?? "default") === (ref.variant ?? "default");
}

/** `model` is the model the session stores, as the server answered it. */
interface RootSession { id?: string | undefined; directory?: string | undefined; workspaceID?: unknown; model?: ModelRef }
type Launch = ReturnType<typeof readLaunch> & { root?: Promise<RootSession>; bootSent?: true };
// An edited local plugin gets a new module instance in the same server process.
const custodyKey = Symbol.for("cotal.opencode2.launch");
const custody = globalThis as { [custodyKey]?: { key: string; launch: Launch } };

export function clearOpencode2Launch(): void {
  delete custody[custodyKey];
}

function readLaunch() {
  const config = configFromEnv();
  const path = process.env[LAUNCH_MATERIAL_ENV];
  const proof = process.env[SEAT_CREDENTIAL_PROOF_ENV];
  delete process.env[SEAT_CREDENTIAL_PROOF_ENV];
  const credentialCustody = Boolean(config.userAuth && path && proof && proof === config.lifecycleUid &&
    readLaunchMaterial(path).userAuth?.managerOwnerMatch === true);
  const credentialRefusal = config.userAuth && !credentialCustody
    ? readCredentialCustodyRefusal(path ? process.env[SEAT_CREDENTIAL_REFUSAL_ENV] : undefined) ?? "owner" : undefined;
  delete process.env[SEAT_CREDENTIAL_REFUSAL_ENV];
  const eventsArmed = eventPlaneArmed(config);
  const control = controlFromEnv();
  const tuiEndpoint = tuiEndpointFromEnv();
  const sessionStatePath = sessionStatePathFromEnv();
  const target = continuationTargetFromEnv();
  const forkSource = takeApprovedForkSource();
  if (forkSource && (!control || !sessionStatePath || target)) throw new Error("opencode connector: an approved fork requires a new managed seat");
  // Only a Cotal launch reads the consent. Its proof is the launch material as parsed, carrying this
  // seat's control key: only a connector's buildLaunch writes it (materialEnv), and it is scrubbed
  // here, so a shell the seat runs never inherits it. A link, a hand configuration and a pointer that
  // does not parse are off, whatever their env holds.
  const mcpConsent: McpConsent = control ? materialConsent(process.env) : "off";
  scrubTuiEndpoint();
  scrubLaunchMaterial();
  config.connector = "opencode";
  return { config, credentialCustody, credentialRefusal, eventsArmed, control, tuiEndpoint, sessionStatePath, target, forkSource, mcpConsent, header: nativeHeaders() };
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

function rootInfo({ data }: { data?: { id?: string; location?: { directory?: unknown; workspaceID?: unknown }; model?: { providerID?: unknown; id?: unknown; variant?: unknown } } }): RootSession {
  const { directory, workspaceID } = data?.location ?? {};
  const stored = data?.model;
  const model = typeof stored?.providerID === "string" && typeof stored.id === "string"
    ? { providerID: stored.providerID, id: stored.id, ...(typeof stored.variant === "string" ? { variant: stored.variant } : {}) }
    : undefined;
  return { id: data?.id, directory: typeof directory === "string" && isAbsolute(directory) ? directory : undefined, workspaceID, ...(model ? { model } : {}) };
}

async function lookupRoot(api: OpenCodeApi, id: string): Promise<RootSession | undefined> {
  const found = await lookupSession((path) => api<Parameters<typeof rootInfo>[0]>(path, undefined, 10_000),
    (sid) => `/api/session/${encodeURIComponent(sid)}`, id);
  return found && rootInfo(found);
}

/** The launch's pinned model as OpenCode names a model, split at the first slash, or undefined when the launch pins none. */
export function pinnedModelRef(config: { model?: string | undefined; variant?: string | undefined }): ModelRef | undefined {
  if (!config.model) return undefined;
  const slash = config.model.indexOf("/");
  if (slash < 1 || slash === config.model.length - 1) throw new Error(`opencode connector: the pinned model "${config.model}" is not provider/model`);
  return { providerID: config.model.slice(0, slash), id: config.model.slice(slash + 1), ...(config.variant ? { variant: config.variant } : {}) };
}

function withoutPin(ref: ModelRef, code?: string): Error {
  return new Error(`opencode connector: OpenCode returned a session without the pinned model ${ref.providerID}/${ref.id}${code ? ` (${code})` : ""}`);
}

/** One call made for the pin. A failure ends as the fixed sentence with its status or `no answer`: the server's own words stay out of the error, which reaches the seat's log. */
async function pinCall<T>(ref: ModelRef, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw withoutPin(ref, e instanceof OpenCodeHttpError ? `HTTP ${e.status}` : "no answer");
  }
}

/** The session as the server stores it, or the fixed sentence when it does not store the pin. */
function requireStored(ref: ModelRef, root: RootSession | undefined): RootSession {
  if (!root || !storesModel(root.model, ref)) throw withoutPin(ref);
  return root;
}

function requireSameRoot(original: RootSession, current: RootSession): void {
  if (current.id !== original.id) throw new Error("opencode connector: OpenCode did not confirm the original native session ID");
  if (current.directory !== original.directory || current.workspaceID !== original.workspaceID)
    throw new Error("opencode connector: original native session moved to another location");
}

/** A session that stores no model gets the pin once and is read back; one that stores a model keeps it. */
async function pinSession(api: OpenCodeApi, ref: ModelRef | undefined, root: RootSession): Promise<RootSession> {
  const id = root.id;
  if (!ref || root.model || !id) return root;
  await pinCall(ref, () => api(`/api/session/${encodeURIComponent(id)}/model`, { method: "POST", body: JSON.stringify({ model: ref }) }, 10_000));
  const stored = await pinCall(ref, () => lookupRoot(api, id));
  if (stored) requireSameRoot(root, stored);
  return requireStored(ref, stored);
}

/** Start a root once. A reload checks the exact original ID at the same native location. A missing
 *  root or ambiguous create result does not authorize another create. A launch that pins a model
 *  stores it on the session, and a session the server answers without it ends the launch. */
export async function resolveOpencode2Root(launch: Launch, api: OpenCodeApi, title: string, directory?: string): Promise<RootSession> {
  if (!launch.root) {
    const source = launch.forkSource;
    launch.forkSource = undefined;
    const ref = pinnedModelRef(launch.config);
    if (source) launch.root = forkApprovedOpenCodeSession(api, source).then(async (fork) => {
      if (!ref) return fork;
      const current = await pinCall(ref, () => lookupRoot(api, fork.id));
      if (!current) throw withoutPin(ref);
      requireSameRoot(fork, current);
      return pinSession(api, ref, current);
    });
    else if (launch.target) launch.root = resolveContinuation(launch.target, (id) => lookupRoot(api, id)).then((root) => pinSession(api, ref, root));
    else {
      const create = () => api<Parameters<typeof rootInfo>[0]>("/api/session", { method: "POST", body: JSON.stringify({ title, ...(directory && {location: {directory}}), ...(ref ? { model: ref } : {}) }) }, 10_000).then(rootInfo);
      launch.root = ref ? pinCall(ref, create).then((root) => requireStored(ref, root)) : create();
    }
    return launch.root;
  }
  const root = await launch.root;
  if (!root.id) throw new Error("opencode connector: original native session could not be established");
  const next = await resolveContinuation({ reopenSession: root.id }, (id) => lookupRoot(api, id));
  requireSameRoot(root, next);
  return pinSession(api, pinnedModelRef(launch.config), next);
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
