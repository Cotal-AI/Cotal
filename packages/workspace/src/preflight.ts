import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import { dialerFor, mintCreds, newIdentity, probeConnect, isReachable, slowConnectWithin, token } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { brokerAddressKey, brokerUrlKey, canonicalRoot, readCurrentSelection, loadMeshes } from "./mesh-registry.js";
import { isGenuineSpace, type MeshTarget } from "./mesh-target.js";
import { stoppedLoopbackListener, hasNonNatsExecutable, parsePid, parseRecord, probeLiveness, readPidfile, assertRecordIdentity } from "./pid.js";
import { localProcessPath, NATS_PIDFILE } from "./local-process.js";
import { findCotalRoot, stackJournalPath } from "./auth-paths.js";
import { readLocalRecordSource, decodeLocalJson } from "./protected-records.js";
import { isCommandFailure } from "./output.js";
import { projectRootProblem } from "./prepared-spaces.js";

/**
 * Liveness verification for a resolved mesh target — the companion to {@link resolveMeshTarget}
 * ("which mesh") that answers "is it actually up, and does the registry still reflect reality".
 *
 * Lives in `@cotal-ai/workspace` (beside the registry and target resolution, over core's
 * `probeConnect`) so every surface shares ONE preflight rule instead of re-deriving it: the CLI's
 * `connectOrExit` and the manager's control commands both wrap these helpers. It owns the MECHANICS
 * only — the classify decision and the probe — never the I/O or the copy: the canonical `cotal …`
 * wording is {@link renderWorkspaceError}'s job, colour and `process.exit` stay at each call site,
 * and pruning is the caller's explicit act, not a side effect of probing.
 */

/** The ways a preflight fails. Each also carries whether the target OWNS its registry
 *  entry (→ prune): `fromRegistry` means the server+mode came from a registry record (incl. a
 *  `local-recorded` project matched by root), so a definitive failure is a stale-entry signal. */
export type PreflightFailure =
  | "unreachable"
  | "registry-creds-rejected"
  | "registry-open-now-auth"
  | "creds-rejected"
  | "open-wants-auth"
  | "stale-auth"
  /** The listener answered but does not offer the required TLS. Its unauthenticated greeting
   *  cannot establish mesh identity or justify deleting a registration. */
  | "tls-unsupported"
  | "auth-unsupported"
  | "jetstream-unsupported"
  | "non-nats-listener"
  /** A TLS-required NATS listener still greets (INFO.tls_required) but the TLS probe could not
   *  complete the handshake — typically a private CA without `NODE_EXTRA_CA_CERTS`. NEVER a prune
   *  signal: INFO is unauthenticated shape evidence, not peer identity; conservatively keep the
   *  record and repair client trust rather than re-register. */
  | "tls-trust"
  /** The credentialed probe (and its confirm re-probe) ran out of their own budget before the dial
   *  concluded — no refusal, no INFO evidence, nothing to diagnose about trust or the credential.
   *  NEVER a prune signal: a slow or jittery link is not a dead broker (#851). Distinct from
   *  `tls-trust`, whose evidence is an actual plaintext INFO greeting; a bare timeout has none, so
   *  it must not borrow that verdict's CA guidance. */
  | "slow-link"
  /** A stopped loopback listener with no evidence that it is another program. Not a prune signal. */
  | "broker-stopped"
  /** A broker answered at this record's address and refused the credentials, and another registered
   *  space names that same address, so the broker answering is that space's. NEVER a prune signal:
   *  the entry is not stale, its address is held, and deleting it is the destructive reading of a
   *  recoverable conflict. It also leaves the folder with no record of its own space, after which
   *  nothing there names the space its commands meant. Free the address or move this space. */
  | "address-held";

/** Pure decision tree — separated from I/O so the whole branch tree is unit-testable (it's the
 *  riskiest logic: a wrong branch prunes a LIVE registry entry). Only a registry-OWNED source
 *  (`registry`/`current`/`flag-space`/`local-recorded`) is ever pruned. A non-registry source —
 *  `flag-server`/`local-space`, a raw `--creds` connection, or `flag-space-override` (a `--space`
 *  whose `--server` overrides the recorded broker) — is NEVER pruned: the probed endpoint is
 *  operator-supplied, so a failure there is the user's to diagnose, not a stale-registry signal. */
export function classifyPreflightFailure(
  source: MeshTarget["source"],
  reason: "auth-required" | "stale-auth" | "unreachable" | "timeout" | "tls-unsupported",
  hasAuth: boolean,
  inferred = false,
  heldBy?: string,
): { prune: boolean; kind: PreflightFailure } {
  // A timeout is never a stale-entry signal, whatever the source: the dial ran out of its own
  // budget, which says nothing about whether the broker is actually gone (#851).
  if (reason === "timeout") return { prune: false, kind: "slow-link" };
  if (reason === "tls-unsupported") return { prune: false, kind: "tls-unsupported" };
  // `flag-space-override` and `flag-server` are deliberately absent: the probe hit an operator-named
  // endpoint, not the registry-recorded broker, so its failure must not delete the recorded entry.
  const fromRegistry =
    source === "registry" ||
    source === "current" ||
    source === "flag-space" ||
    source === "local-recorded";
  if (reason === "unreachable") return { prune: fromRegistry, kind: "unreachable" };
  // STALE-AUTH (D5 slice 6): the broker is UP and answered — only the presented CREDENTIAL is dead
  // (bounded lifetime / credential death). NEVER a prune signal, whatever the source: deleting a
  // live mesh's registry entry because a cred expired would misdirect the repair (the fix is
  // `doctor auth`, not re-registration) — the same misdiagnosis class as the gate-1 prune bug.
  if (reason === "stale-auth") return { prune: false, kind: "stale-auth" };
  // An `inferred` auth-required read no rejection, only an auth greeting and a reset handshake. Like
  // the tls-trust read in `preflightTarget`, that unauthenticated evidence names the failure but
  // never deletes a record.
  // A broker IS answering here, and another registered space names this exact address, so the one
  // that answered is that space's. The rejection then says whose broker holds the address, not that
  // this record is stale, and the prune below would delete a sound record of a running space.
  if (fromRegistry && heldBy !== undefined) return { prune: false, kind: "address-held" };
  if (fromRegistry && hasAuth) return { prune: !inferred, kind: "registry-creds-rejected" };
  if (fromRegistry) return { prune: !inferred, kind: "registry-open-now-auth" };
  if (hasAuth) return { prune: false, kind: "creds-rejected" };
  return { prune: false, kind: "open-wants-auth" };
}

/** The other registered space whose broker address is this target's, if one is recorded. Compared
 *  by {@link brokerAddressKey}, so the two records name one listener however each spelled it. A row
 *  with an address this cannot take apart is skipped: an unreadable address proves no conflict. */
function addressHolder(target: MeshTarget): string | undefined {
  const key = brokerAddressKey(target.server);
  if (key === undefined) return undefined;
  return loadMeshes().find((m) => m.space !== target.space && brokerAddressKey(m.server) === key)?.space;
}

/** Probe a resolved target and, on failure, classify it — WITHOUT touching the registry. Returns the
 *  decision (incl. whether the caller SHOULD prune); the caller owns the `removeMesh` + message +
 *  exit. Probes with `probeCreds` when given (the caller's `--creds`/minted creds); otherwise mints
 *  a throwaway identity from the target's own trust material to test mere liveness. If the caller
 *  handles a PID path error, keep probing the address without inferring local process state. */
export async function preflightTarget(
  target: MeshTarget,
  probeCreds?: string,
  onUnreadablePidfile?: (path: string, error: Error, code: "EACCES" | "EPERM" | "EISDIR" | "ELOOP") => void,
): Promise<{ ok: true } | { ok: false; kind: PreflightFailure; prune: boolean; pid?: number; heldBy?: string }> {
  // A user-mode target has no probe credential by design (its auth is a per-connect bearer) — a
  // credless probe would be DENIED by the callout and misclassified as a stale registry entry
  // (prune:true). Callers own the user connect; reaching here with one is a caller bug, fail loud.
  if (target.mode === "user")
    throw new Error("preflightTarget: a user-mode target cannot be credless-probed - the caller owns the user connect (see preflightOrExit's user branch)");
  const creds =
    probeCreds ?? (target.auth ? await mintCreds(target.auth, newIdentity(), "probe") : undefined);
  // A local address accepting TCP is occupied, even when it never sends a NATS greeting.
  // Do not prescribe a restart that cannot bind that address, or delete its registration.
  const plain = /^nats:\/\//i.test(target.server) && !target.tlsRequired;
  let ownBroker = false;
  // Local process records describe the recorded broker, not an explicit alternate address.
  if (plain && target.origin === "up" && (target.recordedServer === undefined || brokerUrlKey(target.recordedServer) === brokerUrlKey(target.server))) {
    let brokerGone = false;
    if (existsSync(stackJournalPath(target.root))) {
      try {
        const bytes = readLocalRecordSource(stackJournalPath(target.root), 64 * 1024);
        const journal = bytes === undefined ? undefined : decodeLocalJson(bytes) as { space?: string; root?: string; server?: string; members?: { role?: string; state?: string; process?: { pid: number; token: string } }[] };
        const broker = journal?.space === target.space && journal.root === target.root && Array.isArray(journal.members) ? journal.members.find(member => member.role === "broker") : undefined;
        brokerGone = broker !== undefined && (broker.state === "stopped" || broker.state === "already-stopped" || broker.process !== undefined && assertRecordIdentity(broker.process).kind === "gone");
        ownBroker = !brokerGone && broker?.process !== undefined && assertRecordIdentity(broker.process).kind === "match" && journal?.server !== undefined && brokerAddressKey(journal.server) === brokerAddressKey(target.server);
      } catch (error) {
        if (!isCommandFailure(error) || !["PERMISSION_DENIED", "SCHEMA_INVALID", "CONFLICT"].includes(error.code)) throw error;
        // Unusable local evidence does not prove the broker is gone. Keep the live probe below;
        // status reports the journal's read failure separately as a warning.
      }
    } else if (projectRootProblem(target.root) !== "not-directory") {
      const path = localProcessPath(NATS_PIDFILE, { root: target.root, space: target.space });
      let rawPid: string | undefined | null = null;
      try {
        rawPid = readPidfile(path);
      } catch (error) {
        if (!onUnreadablePidfile || !(error instanceof Error)) throw error;
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EACCES" && code !== "EPERM" && code !== "EISDIR" && code !== "ELOOP") throw error;
        onUnreadablePidfile(path, error, code);
      }
      if (rawPid !== null) {
        const pid = rawPid === undefined ? undefined : parsePid(rawPid);
        brokerGone = rawPid === undefined || pid !== undefined && probeLiveness(pid) === "dead";
        const record = rawPid === undefined ? undefined : parseRecord(rawPid);
        const registered = loadMeshes().find(mesh => mesh.space === target.space && mesh.root === target.root);
        ownBroker = record?.kind === "record" && assertRecordIdentity(record.record).kind === "match" && registered !== undefined && brokerAddressKey(registered.server) === brokerAddressKey(target.server);
      }
    }
    const host = new URL(target.server).hostname;
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    ownBroker = ownBroker && loopback;
    if (brokerGone && loopback) {
      let connected = false;
      const info = await readNatsInfoGreeting(target.server, 1_000, () => { connected = true; });
      if (connected && info === null && stoppedLoopbackListener(target.server) === undefined)
        return { ok: false, kind: "non-nats-listener", prune: false };
    }
  }
  // THE RECORDED TLS REQUIREMENT IS PART OF THE PROBE, not decoration on the record.
  //
  // Without it this probe connects to ANY broker on the recorded address, including a plaintext one
  // substituted for the TLS broker the record describes — and reports `ok`. Two independent testers
  // drove exactly that: record a TLS mesh, kill its broker, start a plaintext `nats-server` on the
  // same port, and `cotal status` returned rc=0 and "connection ok".
  //
  // That is worse than a missing feature. A tool that is silent about a substitution is a gap; one
  // that AFFIRMATIVELY REPORTS HEALTHY is a hazard, because the operator's rational response to a
  // green check is to stop looking. The recorded requirement is the only thing that can tell those
  // two brokers apart, since the plaintext one answers perfectly well.
  const auth = { ...(creds ? { creds } : {}), ...(target.tlsRequired ? { tls: true as const } : {}) };
  let probe = await probeConnect(target.server, auth);
  if (probe.ok) return await checkBrokerFeatures(target, plain, ownBroker);
  // A stopped listener never answers. Only a readable foreign executable rules out NATS.
  const stopped = probe.reason === "timeout" ? stoppedLoopbackListener(target.server) : undefined;
  if (stopped !== undefined) return { ok: false, kind: hasNonNatsExecutable(stopped) ? "non-nats-listener" : "broker-stopped", prune: false, pid: stopped };
  // CONFIRM BEFORE CONDEMNING. `probeConnect`'s default budget is 1s, and this is a CREDENTIALED
  // connect: TCP, INFO, then the JWT exchange — several round trips. A perfectly healthy broker
  // across a slow or jittery link (a relayed overlay VPN, a loaded host) misses that routinely.
  // A liveness miss no longer deletes the record, but a mismatch still does, and a false
  // unreachable still reports the mesh as down. The observed failure mode was a live mesh
  // reported as "no mesh running (stale registry entry - removed)" because the handshake needed
  // more than a second. A first failure only makes it a candidate; re-probe with a budget that
  // fits a real network.
  probe = await probeConnect(target.server, { ...auth, timeoutMs: PREFLIGHT_CONFIRM_TIMEOUT_MS });
  if (probe.ok) return await checkBrokerFeatures(target, plain, ownBroker);

  // TLS-REQUIRED + "unreachable" is often NOT a dead broker. Other transport failures,
  // including certificate verification, can still be `unreachable`. Against a
  // private-CA mesh without `NODE_EXTRA_CA_CERTS`, the TLS handshake fails while the broker is
  // live and still greets with plaintext INFO advertising `tls_required`. Classifying that as
  // unreachable + prune DELETES a healthy tlsRequired registry entry — durable state destroyed on
  // a recoverable trust error. This branch introduced tlsRequired meshes, so the mis-prune is in
  // scope. A `timeout` reason (#851) is excluded from this branch entirely: it never reached a
  // conclusive answer, so the INFO read below would only re-manufacture a trust verdict for a
  // latency problem — `classifyPreflightFailure` routes it straight to `slow-link` instead.
  //
  // Discriminator must be stronger than bare liveness. A *different* broker on the recorded port
  // (the classic plaintext-substitute case this file's own comment documents) also answers INFO —
  // bare `isReachable` alone would mis-label that as tls-trust and keep a stale record. Only an
  // INFO that still advertises `tls_required: true` is shape evidence consistent with the record
  // (a TLS-required NATS listener, not a plaintext substitute). INFO is unauthenticated and is NOT
  // peer identity. Anything else falls through to the normal unreachable/prune path.
  //
  // CONFIRM BEFORE CONDEMNING applies here too: a single 1s INFO read on a slow/jittery link would
  // miss a live TLS greeting and fall through to prune — recreating the S10 data-loss under load.
  // First miss only makes it a candidate; a second, longer read must also miss before we prune.
  if (target.tlsRequired && probe.reason === "unreachable") {
    const info =
      (await readNatsInfoGreeting(target.server)) ??
      (await readNatsInfoGreeting(target.server, PRUNE_CONFIRM_TIMEOUT_MS));
    if (info?.tls_required === true)
      return { ok: false, kind: "tls-trust", prune: false };
  }

  const inferred = probe.reason === "auth-required" && probe.inferred === true;
  const heldBy = probe.reason === "auth-required" ? addressHolder(target) : undefined;
  const { prune, kind } = classifyPreflightFailure(target.source, probe.reason, Boolean(target.auth), inferred, heldBy);
  return { ok: false, kind, prune, ...(kind === "address-held" && heldBy !== undefined ? { heldBy } : {}) };
}

/** A successful connect to an open substitute does not prove the recorded broker's features. */
async function checkBrokerFeatures(target: MeshTarget, plain: boolean, ownBroker: boolean): Promise<{ ok: true } | { ok: false; kind: PreflightFailure; prune: false }> {
  if (!plain) return { ok: true };
  const info = await readNatsInfoGreeting(target.server) ?? await readNatsInfoGreeting(target.server, PRUNE_CONFIRM_TIMEOUT_MS);
  if (info === null) return { ok: false, kind: "slow-link", prune: false };
  if (target.mode === "auth" && info.auth_required !== true)
    return { ok: false, kind: "auth-unsupported", prune: false };
  // Our running broker can disable JetStream after a store write failure. Let the request's
  // existing store diagnosis name that local cause and its repair, not a foreign-broker remedy.
  if (info.jetstream !== true && !ownBroker)
    return { ok: false, kind: "jetstream-unsupported", prune: false };
  return { ok: true };
}

/** Read the pre-auth NATS INFO greeting (plaintext, before any STARTTLS). Returns null if nothing
 *  usable answered. Used to distinguish a TLS-required NATS listener from a plaintext substitute
 *  without a TLS handshake. It does NOT establish mesh identity — INFO is unauthenticated. */
export async function readNatsInfoGreeting(
  server: string,
  timeoutMs = 1_000,
  onConnect?: () => void,
): Promise<{ tls_required?: boolean; auth_required?: boolean; jetstream?: boolean; server_name?: string } | null> {
  let host: string;
  let port: number;
  try {
    const u = new URL(server.includes("://") ? server : `nats://${server}`);
    host = u.hostname.replace(/^\[(.*)\]$/, "$1");
    port = u.port ? Number(u.port) : 4222;
    if (!host || !Number.isFinite(port)) return null;
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const sock = createConnection({ host, port, ...slowConnectWithin(timeoutMs) });
    if (onConnect) sock.once("connect", onConnect);
    let buf = "";
    let done = false;
    const finish = (v: { tls_required?: boolean } | null) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => finish(null));
    sock.on("error", () => finish(null));
    sock.on("close", () => finish(null));
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\r\n");
      if (nl < 0) {
        if (buf.length > 4096) finish(null);
        return;
      }
      const line = buf.slice(0, nl);
      const brace = line.indexOf("{");
      if (!/^INFO\b/.test(line) || brace < 0) return finish(null);
      try {
        const j = JSON.parse(line.slice(brace)) as { tls_required?: boolean };
        finish(j);
      } catch {
        finish(null);
      }
    });
  });
}

/** Confirm a missed TCP+INFO liveness probe with a longer budget before reporting offline.
 *  This probe holds no credentials and cannot establish a mismatch or authorize deletion. */
const PRUNE_CONFIRM_TIMEOUT_MS = 5_000;

/** The confirming budget for a single target's preflight. Larger than {@link PRUNE_CONFIRM_TIMEOUT_MS}
 *  because this probe completes an AUTH HANDSHAKE, not just a TCP+INFO liveness check. Exported so
 *  {@link renderWorkspaceError}'s `slow-link` sentence can name the real budget instead of a copy. */
export const PREFLIGHT_CONFIRM_TIMEOUT_MS = 8_000;

/** A credential-free broker observation, not proof of a space's identity or access. */
export type BrokerCheck = "reachable" | "unreachable" | "slow-link" | "broker-stopped";

/** Confirm a missed broker probe without flattening a timeout into a refused connection. */
export async function brokerCheck(server: string, tlsRequired = false): Promise<BrokerCheck> {
  const auth = tlsRequired ? { tls: true as const } : {};
  if (await isReachable(server, auth)) return "reachable";
  const stopped = stoppedLoopbackListener(server);
  if (stopped !== undefined) return hasNonNatsExecutable(stopped) ? "unreachable" : "broker-stopped";
  const probe = await probeConnect(server, { ...auth, timeoutMs: PRUNE_CONFIRM_TIMEOUT_MS });
  if (probe.ok || probe.reason === "auth-required" || probe.reason === "stale-auth") return "reachable";
  return probe.reason === "timeout" ? "slow-link" : "unreachable";
}

/** What one sweep did. `offline` is the entries whose broker is gone but whose record STAYS —
 *  every origin, because a liveness miss is not a deletion. A surface that lists meshes renders
 *  that as a state instead of probing every broker a second time. */
export interface MeshSweep {
  /** Spaces kept despite a dead broker. */
  offline: string[];
  /** Inventory verdicts for unchecked open registrations. An unreadable inventory supplies neither. */
  openInventory?: { served: string[]; unserved: string[] };
}

/** A bare connection cannot establish which spaces an open broker serves. */
export async function openSpaceNames(server: string, tlsRequired: boolean): Promise<string[]> {
  const nc = await dialerFor(server)({ servers: server, timeout: 2000, reconnect: false, ...(tlsRequired ? { tls: {} } : {}) });
  try {
    const names = new Set<string>();
    for await (const stream of (await jetstreamManager(nc)).streams.names()) {
      const space = /^(?:CHAT_|KV_cotal_presence_)(.+)$/.exec(stream)?.[1];
      if (space) names.add(space);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  } finally {
    await nc.close();
  }
}

/** Whether `server` answers a liveness probe. A first miss is confirmed with a second, longer probe
 *  before it counts, so a slow link reads as live. A miss whose loopback listener is a stopped
 *  process counts at once. */
export async function brokerAnswers(server: string): Promise<boolean> {
  if (await isReachable(server)) return true;
  // A stopped broker never answers, so the longer confirm is not spent on it.
  return stoppedLoopbackListener(server) === undefined && await isReachable(server, { timeoutMs: PRUNE_CONFIRM_TIMEOUT_MS });
}

/** Sweep liveness without deleting records. Catalog entries are not probed. Given the `--server` a
 *  command resolves with, only the records at that address are probed: that resolve reads no other
 *  record's liveness. Other explicitly requested checks, such as status --all, have their own scope. */
export async function pruneStaleMeshes(server?: string, scope: "brokers" | "targets" = "brokers"): Promise<MeshSweep> {
  const resolveTargets = scope === "targets" && server === undefined;
  const selection = resolveTargets ? readCurrentSelection() : undefined;
  const root = resolveTargets && selection?.source !== "explicit" ? findCotalRoot() : undefined;
  const project = root !== undefined && isGenuineSpace(root) ? canonicalRoot(root) : undefined;
  const useFallbackInventory = resolveTargets && selection === undefined && project === undefined;
  const sweep: MeshSweep = { offline: [] };
  const entries = loadMeshes().filter((m) => server === undefined || m.server === server);
  await Promise.all(
    entries.map(async (m) => {
      // A catalog snapshot is registry preparation, not broker discovery. Catalog-owned entries are
      // never pruned from liveness and must not be probed here either: `meshes`, `use`, and a
      // space-less control command may prepare hundreds of registrations, while only the command's
      // selected target is allowed to connect.
      if (m.origin === "catalog") return;
      if (await brokerAnswers(m.server)) return;
      sweep.offline.push(m.space);
    }),
  );
  const folder = selection?.source === "adopted" && project !== undefined
    ? entries.filter((m) => canonicalRoot(m.root) === project) : [];
  if (useFallbackInventory || (folder.length > 0 && !folder.some((m) => m.space === selection?.space))) {
    const candidates = (useFallbackInventory ? entries : folder).filter((m) => !sweep.offline.includes(m.space));
    const inventories = new Map<string, Promise<string[] | undefined>>();
    const openInventory = { served: [] as string[], unserved: [] as string[] };
    // Even one folder registration competes with the adopted selection. A lone fallback does not.
    if (!useFallbackInventory || candidates.length > 1) await Promise.all(candidates.map(async (m) => {
      if (m.origin === "catalog" || m.mode !== "open" || !m.unchecked) return;
      const tls = m.tlsRequired === true;
      const key = `${tls}:${brokerUrlKey(m.server)}`;
      let inventory = inventories.get(key);
      if (!inventory) {
        inventory = openSpaceNames(m.server, tls).catch(() => undefined);
        inventories.set(key, inventory);
      }
      const names = await inventory;
      if (names !== undefined) (names.includes(token(m.space)) ? openInventory.served : openInventory.unserved).push(m.space);
    }));
    sweep.openInventory = openInventory;
  }
  return sweep;
}
