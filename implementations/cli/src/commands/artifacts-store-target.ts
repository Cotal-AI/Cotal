/**
 * What `cotal artifacts store` acts on: the space's root on this machine, its secret store, the store
 * extension, and the delivery daemon's answers. Shared by `show`, `bind` and `unbind`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_STORE_KIND, isReachable, type ArtifactStore, type ArtifactStoreInspection, type SecretStore, type SpaceAuth } from "@cotal-ai/core";
import {
  CommandFailure, askArtifactsEndpoint, folderSpaceHeld, getSpaceAuth, isUnansweredDeliveryAdmin, isWorkspaceTargetError, preparedSpaceAt, recordOperationSpace,
  resolveMeshTarget, storeAccounts, targetErrorCode, workspaceSecretStore,
} from "@cotal-ai/workspace";
import { materializeExtension } from "../ext-loader.js";
import { readStackJournal } from "../lib/stack-journal.js";

/** The space a command acts on, resolved from this machine's records. */
export interface StoreTarget {
  root: string;
  space: string;
  server: string;
  tls: boolean;
  mode: "auth" | "open" | "user";
  store: SecretStore;
  auth: SpaceAuth | undefined;
  /** Prepared or stopped by this folder's own records. */
  held: "prepared" | "stopped" | undefined;
}

/** Resolve the root as `revoke` does: `--space` by name first; without it, a folder whose own space is
 *  stopped or prepared is that space even while another is selected; otherwise the selection. */
export async function storeTarget(values: { space?: string }): Promise<StoreTarget> {
  const held = values.space === undefined ? folderSpaceHeld(process.cwd()) : undefined;
  let root: string, space: string, server = "", tls = false, mode: StoreTarget["mode"] = "auth", state = held?.state;
  if (held !== undefined) ({ root, space } = held);
  else {
    try {
      const t = resolveMeshTarget(process.cwd(), { ...(values.space ? { space: values.space } : {}), readOnly: true });
      ({ root, space, server } = t); tls = t.tlsRequired; mode = t.mode as StoreTarget["mode"];
    } catch (error) {
      if (!isWorkspaceTargetError(error)) throw error;
      const d = error.details;
      // A stopped root names its space as `space`, or, run from that root with --space, as `stackSpace`.
      const named = d.space ?? (values.space !== undefined && d.stackSpace === values.space ? d.stackSpace : undefined);
      // A root that is gone, or a stack that runs under another Cotal home, is not this command's to write.
      if (error.code !== "not-started" || d.root === undefined || named === undefined || d.rootMissing === true || d.home !== undefined)
        throw new CommandFailure("refused", targetErrorCode(error.code), `${error.message}; nothing was changed`, { remedy: "run it from the space's project folder, or name it with --space" });
      root = d.root; space = named; state = "stopped";
    }
  }
  if (!existsSync(root)) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `space ${space}'s root ${root} does not exist; nothing was changed`, { target: { space, root } });
  // A stopped open space records its mode only in its stack journal or its open broker config.
  if (state !== undefined && (readStackJournal(root)?.journal.mode === "open" || existsSync(join(root, ".cotal", "server-open.conf")))) mode = "open";
  recordOperationSpace(space);
  if (mode === "open") throw new CommandFailure("refused", "UNSUPPORTED", `space ${space} is an open space, which runs no delivery daemon, so it has no artifact store; nothing was changed`, { target: { space } });
  const store = workspaceSecretStore(root);
  const auth = await getSpaceAuth(store, space);
  return { root, space, server, tls, mode, store, auth, held: state };
}

/** A space that never started: a prepared record and no broker data in its store folder. A prepared
 *  record alone is not proof; the store folder is read too. */
export function neverStarted(t: StoreTarget): boolean {
  if (t.held !== "prepared" && preparedSpaceAt(t.root) === undefined) return false;
  const dir = readStackJournal(t.root)?.journal.broker?.storeDir ?? join(t.root, ".cotal", "nats");
  return !existsSync(dir) || storeAccounts(dir).length === 0;
}

/** Refuse a root this machine cannot bind from: no local trust material, unless the space never started
 *  (its trust is made at its first `up`). */
export function assertLocalAuthority(t: StoreTarget, never: boolean): void {
  if (t.auth === undefined && !never)
    throw new CommandFailure("refused", "PERMISSION_DENIED", `space ${t.space} has no trust material at ${t.root}; nothing was changed`, { target: { space: t.space, root: t.root }, remedy: "run this on the broker host, from the space's root" });
}

/** The store's provider, through the core interface only. */
export async function storeProvider(name: string): Promise<ArtifactStore> {
  try { return await materializeExtension<ArtifactStore>({ kind: ARTIFACT_STORE_KIND, name }); }
  catch (error) {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the ${name} artifact store is not available here (${(error as Error).message.split("\n")[0]}); nothing was changed`, { remedy: `cotal ext add @cotal-ai/artifact-store-${name}` });
  }
}

/** An in-memory material reader over exactly these bytes. */
export function memoryMaterial(entries: Record<string, string | undefined>): { material: (kind: string) => Promise<string | undefined> } {
  return { material: async (kind) => entries[kind] };
}

/** `inspect`, with a refusal that names the field and never a value. */
export async function inspectMaterial(provider: ArtifactStore, space: string, entries: Record<string, string | undefined>): Promise<ArtifactStoreInspection> {
  if (provider.inspect === undefined) throw new CommandFailure("refused", "UNSUPPORTED", `the ${provider.name} artifact store cannot be bound from the command line`);
  try { return await provider.inspect(space, memoryMaterial(entries)); }
  catch (error) { throw new CommandFailure("refused", "USAGE_INVALID", `${(error as Error).message.replace(/; nothing was started$/, "")}; nothing was changed`); }
}

/** What the daemon says the index holds. */
export interface Holders {
  marker: { configId: string; generation: string } | null;
  live: number;
  capped: boolean;
  consistent: boolean;
  serving: string | null;
  refused?: string;
}

const isHolders = (v: unknown): v is Holders => {
  const o = v as Record<string, unknown> | null;
  return o !== null && typeof o === "object" && typeof o.live === "number" && typeof o.capped === "boolean" && typeof o.consistent === "boolean"
    && (o.marker === null || (typeof (o.marker as Record<string, unknown>)?.configId === "string"));
};

/** Why the daemon gave no answer. `offline` only when the broker itself is not up: no recorded server,
 *  or no broker answering at it. A live broker whose daemon is silent, refuses, or fails its scan is
 *  not offline: the daemon may be starting or stuck, and the index may still hold anything. */
export interface Unanswered { unanswered: string; offline: boolean }

/** Ask the daemon, or why it gave no answer. */
export async function askHolders(t: StoreTarget): Promise<Holders | Unanswered> {
  if (t.auth === undefined || t.server === "") return { unanswered: "the mesh is not running", offline: true };
  // The space's own TLS requirement: a plaintext probe can read a TLS-first broker as down.
  if (!(await isReachable(t.server, t.tls ? { tls: true } : {}))) return { unanswered: "no broker answers at the space's server", offline: true };
  try {
    const data = await askArtifactsEndpoint({ space: t.space, servers: t.server, auth: t.auth, tls: t.tls }, "artifactHolders");
    if (!isHolders(data)) return { unanswered: "the delivery daemon gave an answer this command does not read", offline: false };
    return data;
  } catch (error) {
    const why = isUnansweredDeliveryAdmin(error) ? "the broker is up but the delivery daemon does not answer" : (error as Error).message.split("\n")[0]!;
    return { unanswered: why, offline: false };
  }
}

/** The daemon's `serveState`, or undefined when it cannot be asked. */
export async function askServeState(t: StoreTarget): Promise<Record<string, unknown> | undefined> {
  if (t.auth === undefined || t.server === "") return undefined;
  try { return await askArtifactsEndpoint({ space: t.space, servers: t.server, auth: t.auth, tls: t.tls }, "serveState") as Record<string, unknown>; }
  catch { return undefined; }
}

/** R6: the daemon must answer before the index can be judged. */
export function unansweredRefusal(t: StoreTarget, why: string): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `the delivery daemon cannot say what space ${t.space}'s artifact index holds (${why}); nothing was changed`, { target: { space: t.space }, remedy: "start the mesh with `cotal up --serve artifacts`, then run this again" });
}
