import { spawn } from "node:child_process";
import { existsSync, openSync, closeSync, readFileSync, readSync, statSync, rmSync } from "node:fs";
import {
  DEFAULT_SERVER,
  LEASE_TTL_MS,
  awaitDeadDeliveryLease,
  mintCreds,
  newIdentity,
  openPrivateAppend,
  waitForDeliveryLease,
  deliveryLeaseHolderFor,
  type SpaceAuth,
} from "@cotal-ai/core";
import { DELIVERY_PROCESS, DELIVERY_CREDS_KIND, DELIVERY_LOGFILE, DELIVERY_PIDFILE, DAEMON_ENDPOINT_BOOTSTRAPS, authDir, bootstrapDaemonEndpoint, ensureDaemonEndpoint, canonicalLocalProcessPath, commandIsCotalDelivery, deliveryCredsKey, findCotalRoot, findMesh, mintDeliveryCreds, getSpaceAuth, listSpaceAccounts, localProcessPath, parsePid, probeLiveness, readProcessCommand, readProcessRecord, reclaimDeadPreUpgradeRecord, recordMesh, segmentedKey, stopReservationPath, type LivenessProbe, type LocalProcessContext, type ProcessRecord, type ProcessRecordState, workspaceSecretStore, writePidPair } from "@cotal-ai/workspace";
import { daemonArgv, displayCmd, withSpaceProgram } from "./self-exec.js";
import { resolveRuntimeSpace } from "./status.js";
import { cotalRoot } from "./paths.js";
import { clearManagerArtifacts, ensureManager, managerHasDeliveryMarker, managerRecordState, recordSeams, stopManager, type ManagerStartOpts, type RecordSeams } from "./manager-proc.js";
import { stopLocalProcess } from "./local-process-stop.js";
import { RESPONDER_UNBOUND_CONSEQUENCE } from "./delivery-responder.js";
import { seedBeforeLaunch } from "../seed/launch.js";

/** The space this folder's commands mean, and the per-space record paths over it. The daemon is
 *  minted a space-scoped cred and binds that space's durables, so a root-scoped record gave one root
 *  one daemon by filename; every helper below therefore takes the space it is answering about. */
const folderSpace = (): string => resolveRuntimeSpace(process.cwd());
const ctx = (space: string): LocalProcessContext => ({ root: cotalRoot(), space });
/** Intentional manager omission, pinned to the broker incarnation that started without it. */
export const MANAGER_OMITTED = "manager.{space}.not-started";
/** READ-resolving: also names a pre-segmentation `delivery.pid` when that is what is on disk. */
const PID_PATH = (space: string = folderSpace(), root: string = cotalRoot()): string => localProcessPath(DELIVERY_PIDFILE, { root, space });
// The daemon's cred goes through the secret-store seam; its key comes from workspace's per-kind
// resolver (P7 §2 rule 1) — never a hand-composed path or a copied literal. The kind is per-SPACE
// now, so the file is `.cotal/space.<hex>/delivery.creds`.
const credsStore = () => workspaceSecretStore(findCotalRoot());
/** The keys a teardown must clear for this space: the segmented one this CLI writes, and the flat
 *  pre-P7 one a root no post-P7 `up` has touched still holds. Built with {@link segmentedKey}, not
 *  the migrating resolver — a deleter must not move material into the path it is about to remove. */
const deliveryCredsKeysToClear = (space: string) => [segmentedKey(DELIVERY_CREDS_KIND, space), DELIVERY_CREDS_KIND];

/** `tls` is the broker's transport decision, propagated to the daemon's argv. It is not optional
 *  information the daemon can do without: it cannot derive the transport itself (see the note at
 *  the argv site), and omitting it leaves a standing-credential daemon connecting
 *  plaintext-capable to a TLS broker while looking entirely healthy.
 *  `wsPort` is the broker's loopback websocket listener (P2 item 6), forwarded to the manager.
 *  `noManager` (#1417) is broker-only mode: ensure the delivery daemon and NOT the manager. The
 *  caller that sets it has already refused it against a live manager (a refresh under the flag
 *  exits non-zero before reaching here), so this side never silently KEEPS or STOPS one either.
 *  `onDeliveryExit` hears the exit of a daemon this process launches; only a caller that outlives
 *  the launch (foreground `up`) can act on it.
 *  `open` is the mesh's mode, decided by the caller. An open mesh runs no delivery daemon, whatever
 *  trust material the root still holds from an earlier static stack. */
type Opts = { space?: string; server?: string; tls?: boolean; open?: boolean; spawn?: string[]; runtime?: string; launch?: string; attachHost?: string; resumeAttempt?: string; resumeCommit?: { path: string; sha256: string }; wsPort?: number; maxSessions?: number; managerName?: string; managerSeatCap?: ManagerStartOpts["managerSeatCap"]; managerMaxAgents?: ManagerStartOpts["managerMaxAgents"]; noManager?: boolean; onDeliveryExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** Endpoints the delivery daemon also serves. Not given: what the mesh's record says, else none. */
  serve?: readonly string[];
  /** Nobody chose `serve`: when it does not come up, say so and go on without it. */
  servesByDefault?: true;
  /** The broker ran before this start. A daemon that also did keeps what it already serves. */
  brokerRan?: true };

/** Said when nobody chose to serve files and this start does not. */
export const filesOff = (space: string, why: string): string => `! space "${space}" runs without files: ${why}. Messages and agents work as before.`;

/** Run `bind`, which registers what this start serves. When nobody chose that and it fails, say so, go on without, and
 *  answer false. */
export async function servedOrWithout(space: string, byDefault: boolean, bind: () => Promise<void>): Promise<boolean> {
  try { await bind(); return true; }
  catch (e) {
    if (!byDefault) throw e;
    // Not a choice that a later start has to keep: the next one tries again.
    const mesh = findMesh(space);
    if (mesh) recordMesh({ ...mesh, serve: undefined });
    console.error(filesOff(space, (e as Error).message));
    return false;
  }
}

/** The recorded daemon, attributed by {@link readProcessRecord} to a `cotal deliver` process.
 *  Same order as {@link managerRecordState}: the space and root, then the test seams. */
function deliveryRecordState(
  space: string = folderSpace(),
  root: string = cotalRoot(),
  seams: RecordSeams = {},
): ProcessRecord {
  const given = recordSeams(seams);
  return readProcessRecord(
    PID_PATH(space, root),
    commandIsCotalDelivery,
    given.probe ?? probeLiveness,
    given.readCommand ?? readProcessCommand,
  );
}

/** {@link deliveryRecordState}'s verdict alone, for the callers that only branch on it. */
export function deliveryLiveness(
  space: string = folderSpace(),
  root: string = cotalRoot(),
  seams: RecordSeams = {},
): ProcessRecordState {
  return deliveryRecordState(space, root, seams).state;
}

/** True only if the daemon is PROVABLY running. Callers that ACT on the answer take
 *  {@link deliveryLiveness} instead; this cannot express "cannot tell". */
export function deliveryUp(space: string = folderSpace(), root: string = cotalRoot()): boolean {
  return deliveryLiveness(space, root) === "alive";
}

/** Whether `cotal down` is stopping, or has stopped, the space's dead daemon: a live process holds the
 *  `.stopping` reservation `down` takes before its first signal, or the record is gone. A missing record
 *  proves a stop only for a daemon that cannot remove its own (one killed by a signal, or a launch that
 *  never bound), which the caller establishes. The reservation is read first because `down` releases it
 *  only after removing the record, so a stop that completes between the two reads is still seen. */
export function deliveryStoppedByDown(space: string = folderSpace()): boolean {
  const p = PID_PATH(space);
  let stopper: number | undefined;
  try {
    stopper = parsePid(readFileSync(stopReservationPath(p), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return (stopper !== undefined && probeLiveness(stopper) !== "dead") || !existsSync(p);
}



/** True when this folder holds a space account, the trust a daemon's credential is minted from. It
 *  does not say the mesh is authed: an open `up` leaves a static stack's accounts in place. */
function hasAuth(): boolean {
  return listSpaceAccounts(authDir(findCotalRoot())).length > 0;
}

/** The cutover preflight's verdict, THREE-VALUED, because the boolean it replaced was read before the
 *  refusal boundary and therefore defeated it.
 *
 *  `managerUp()` folds `unknown` to false, so an unattributable manager with no marker (which IS the
 *  old Plane-3-hosting shape) read as "no old manager", the preflight skipped, and `ensureDelivery`
 *  went on to mint a credential, write a pidfile and start a second daemon. Only afterwards did
 *  `ensureManager` throw. Everything the refusal was supposed to prevent had already happened, and
 *  the daemon's own lease cannot help: it is a delivery-daemon-only mechanism and can neither prove
 *  nor exclude an old manager still hosting Plane 3.
 *
 *  A guard that runs after the work is not a guard, so this one takes the tri-state directly and the
 *  caller refuses BEFORE anything is minted, written or started. */
function oldHostingManagerVerdict(
  record: ProcessRecord,
  space: string,
  probe: LivenessProbe,
  root: string,
): "stop-it" | "proceed" | "indeterminate" {
  if (record.state === "unknown" || record.state === "unattributable") return "indeterminate";
  if (record.state !== "alive") return "proceed"; // dead or absent: nothing is hosting Plane 3
  // Alive: the marker decides, for the pid this record attributed. A delivery-aware manager removes its
  // marker just before it exits, so a missing marker on a pid that has died since was that exit.
  const pid = record.pid;
  return managerHasDeliveryMarker(pid, space, root) || probe(pid) === "dead" ? "proceed" : "stop-it";
}

/** Cutover preflight — the FIRST action, BEFORE the daemon can bind: stop any old Plane-3-hosting
 *  manager (live `manager.pid` without the delivery-aware marker) so it never double-binds the
 *  daemon's durables. A delivery-aware (this-build) manager is left running. No-op on a fresh install. */
export async function stopOldHostingManagerIfPresent(
  probe: LivenessProbe = probeLiveness,
  space: string = folderSpace(),
  root: string = cotalRoot(),
): Promise<void> {
  // The refusal quotes this record and never reads the file again: the manager removes its record on
  // exit and a start replaces it, so a second read can find it gone or holding other content.
  const record = managerRecordState(space, root, { probe });
  if (record.state === "absent") return;
  const verdict = oldHostingManagerVerdict(record, space, probe, root);
  // FIRST action, before any mint/write/start, so the refusal actually fences the daemon: an old
  // Plane-3-hosting manager behind an indeterminate record is still bound to fanout/reader, and a
  // daemon started anyway would double-bind them; the daemon's own lease cannot detect that.
  if (verdict === "indeterminate") {
    const p = record.path;
    if (record.state === "unattributable")
      throw new Error(
        `the manager pidfile at ${p} holds content that is not a pid (${JSON.stringify(record.content)}), so it names no process and cotal cannot tell whether a manager still runs. Nothing was started over it.\n` +
          `NEXT: confirm yourself that no manager runs for this folder, because one that does not answer on the mesh may still be running, then remove that file and re-run.`,
      );
    throw new Error(
      `the recorded manager pid (${record.pid}) cannot be attributed, so cotal cannot tell whether a manager still runs: the kernel answered neither "running" nor "no such process" (a seccomp filter or LSM policy does this inside some sandboxes). Nothing was started over it.\n` +
        `NEXT: verify the process yourself (\`ps -p <pid>\`). If it is gone, remove \`${p}\` and re-run. If it is running, stop it with \`cotal down\` first.`,
    );
  }
  if (verdict === "stop-it") {
    // The verdict is `stop-it` only for an alive record. The state names that record's pid; a record
    // that is not alive is not the process the preflight decided to stop.
    if (record.state !== "alive")
      throw new Error("the delivery cutover preflight judged a manager record whose state is not alive; refusing to stop it or start the daemon");
    const pid = record.pid;
    console.error("• stopping an old Plane-3-hosting manager before starting the delivery daemon (cutover preflight)");
    // stopManager THROWS rather than reporting a stop it did not achieve (a refused stop, or a process
    // whose death it could not confirm). Letting that throw propagate is the point: the daemon must not
    // start beside a manager still bound to Plane 3. A false result means the judged record changed
    // or disappeared, not that this manager stopped. Refuse rather than treating a successor's marker
    // as proof that the predecessor released Plane 3, and leave the successor's artifacts untouched.
    if (!await stopManager(space, { pid, root }))
      throw new Error(
        `the manager record changed or disappeared during the delivery cutover preflight (judged pid ${pid}); refusing to start the daemon. Retry once the manager restart has completed.`,
      );
    clearManagerArtifacts(space, root);
  }
}

/** Start the delivery daemon detached (pid in `.cotal/delivery.<spaceKey>.pid`, output to
 *  `.cotal/delivery.<spaceKey>.log`), stopped by `cotal down`. Re-execs this CLI's hidden
 *  `__daemon-deliver`, the `deliver` entry without its deprecation warning, under the daemon node
 *  flags ({@link daemonArgv}); the daemon loads the
 *  pre-minted scoped `delivery.creds` (written by {@link ensureDelivery}) — it never sees the signer. */
export function startDeliveryDetached(o: Opts = {}, argv?: readonly string[]): number {
  const space = o.space ?? folderSpace();
  // First, for the reason startManagerDetached states: a `selfArgv` refusal (#1629) must not reclaim a
  // pre-upgrade record, or leave a delivery log and a leaked descriptor behind. Then, as there,
  // reclaim a provably dead pre-upgrade record before claiming the canonical slot, and refuse rather
  // than start a second daemon beside a live one.
  const [node, ...self] = argv ?? daemonArgv();
  reclaimDeadPreUpgradeRecord(DELIVERY_PIDFILE, ctx(space));
  const fd = openPrivateAppend(canonicalLocalProcessPath(DELIVERY_LOGFILE, ctx(space)));
  const args = [
    ...self,
    "__daemon-deliver",
    "--space",
    space,
    "--server",
    o.server ?? DEFAULT_SERVER,
    // Propagate the broker's transport decision. The daemon cannot derive it: an INJECTED-store
    // (hosted) daemon learns everything from argv and the store by design, and a workstation daemon
    // resolves the recorded mesh itself (#756) without a transport-requirement API of its own - so
    // the launcher, which DOES know, tells it in both compositions.
    //
    // Without this the daemon connects plaintext-capable to a TLS broker and nothing looks wrong,
    // because it still upgrades on the server's INFO. It holds a STANDING credential and reconnects
    // unattended, so that exposure would repeat on every reconnect with nobody watching.
    ...(o.tls ? ["--tls"] : []),
    ...(o.serve?.length ? ["--serve", o.serve.join(",")] : []),
  ];
  // Internal child re-exec (the `up` that reached here already seeded); the delivery daemon does not
  // launch agents, so it skips the connector seed on boot (a direct `cotal deliver` still seeds).
  const child = spawn(node, args, { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, windowsHide: true });
  closeSync(fd);
  if (o.onDeliveryExit) child.on("exit", o.onDeliveryExit);
  child.unref();
  const pidPath = canonicalLocalProcessPath(DELIVERY_PIDFILE, ctx(space)); // canonical, never a pre-upgrade name
  const pid = child.pid;
  if (!pid) throw new Error("delivery daemon spawned with no pid");
  // #969/#1238: publish the pair by rename so a later teardown never sees a torn pairing.
  writePidPair(pidPath, pid);
  return pid;
}

/** The `✗` failure lines a daemon wrote to its log from byte `from` on, without the shard-release
 *  notice: the reason one launch gave for exiting. An unreadable log gives no reason. */
function loggedFailure(path: string, from: number): string | undefined {
  let text: string;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from)).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return undefined; }
  const lines = text.split("\n").map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""))
    .filter((line) => line.startsWith("\u2717 ") && !line.includes("releasing the shard"))
    .map((line) => line.slice(2).trim());
  return lines.length ? lines.join("; ") : undefined;
}

/** Make the server-side delivery daemon available (auth mode only). FAILS CLOSED: refuses to launch
 *  while an old Plane-3-hosting manager is live (the preflight should have stopped it) so the daemon
 *  never double-binds. Mints a SCOPED `delivery` cred from the local signer ONCE, writes it to
 *  `.cotal/delivery.creds` (0600), and launches the daemon WITHOUT signer access. Best-effort — callers
 *  treat it as non-fatal (a missing daemon degrades durable delivery, never live).
 *
 *  RETURNS TWO FACTS, NOT ONE (#1576). `running` is about the PROCESS; `responderBound` is about the
 *  `ctl.delivery` responder, which is what spawn, retirement and the durable backstop actually require. They are not
 *  the same question, and collapsing them into one boolean is how a mesh came to report healthy for
 *  22 hours while none of those three operations could complete. `responderBound` is false when the
 *  readiness wait elapsed without the lease flipping ready, and absent when no daemon applies. */
export async function ensureDelivery(
  o: Opts = {},
  probe: LivenessProbe = probeLiveness,
): Promise<{ running: boolean; started?: boolean; pid?: number; responderBound?: boolean }> {
  if (o.open || !hasAuth()) return { running: false }; // open dev mode — no daemon, agents are live-only

  const space = o.space ?? folderSpace();
  const root = cotalRoot();
  // The endpoints to serve: the caller's, else the decision `cotal up --serve` recorded for this mesh.
  // Every relaunch (a foreground restart of a dead daemon, a refused `down --preserve` cut, a repair)
  // comes through here without the operator's flags, so reading the record here keeps them all.
  o = { ...o, serve: o.serve ?? findMesh(space)?.serve };
  if (oldHostingManagerVerdict(managerRecordState(space, root, { probe }), space, probe, root) === "stop-it") {
    console.error(
      "✗ delivery: an old Plane-3-hosting manager is still live (no delivery-aware marker). Refusing to start the daemon - run `cotal down` first, then retry.",
    );
    return { running: false };
  }
  const auth = (await getSpaceAuth(credsStore(), space))!;
  const id = newIdentity();
  const server = o.server ?? DEFAULT_SERVER;
  const delivery = deliveryRecordState(space, cotalRoot(), { probe });
  // Same refusals as the manager: a record nobody can attribute must not be silently reused (a daemon
  // reported running that is not there) nor silently replaced (two daemons on one fanout).
  if (delivery.state === "unattributable")
    throw new Error(
      `the delivery daemon pidfile at ${delivery.path} holds content that is not a pid (${JSON.stringify(delivery.content)}).\n` +
        `Refusing to start a daemon over it: that record may front a live daemon nobody can identify, and starting a second would put two daemons on one fanout.\n` +
        `NEXT: find and stop that process, then remove \`${delivery.path}\` by hand.`,
    );
  if (delivery.state === "unknown")
    throw new Error(
      `the recorded delivery daemon pid (${delivery.pid}) cannot be attributed: the kernel answered neither "running" nor "no such process".\n` +
        `A seccomp filter or LSM policy that intercepts \`kill(pid, 0)\` does this, so it is expected inside some sandboxes and containers.\n` +
        `Cotal will not guess: reusing it would report a daemon that is not there, and starting a second would put two daemons on one fanout.\n` +
        `NEXT: verify the process yourself (\`ps -p <pid>\`). If it is gone, remove \`${delivery.path}\` and re-run. If it is running, use it or stop it.`,
    );
  // A NEW launch's cred is the daemon's own, written to disk in the shape the space's record asks for;
  // the daemon reads the file and never holds the signer. A reuse mints a throwaway probe cred that is
  // never written, and the running daemon keeps its own creds file.
  const creds = delivery.state === "alive" ? await mintCreds(auth, id, "delivery")
    : await mintDeliveryCreds(auth, id, { servers: server, tls: o.tls === true });
  let launched: number | undefined;
  let logStart = 0;
  if (delivery.state !== "alive") {
    const credsKey = deliveryCredsKey(space, { injected: false, root: findCotalRoot() });
    // #4092: no daemon is recorded alive here, but the one before it may still hold shard 0. A daemon
    // that was SIGKILLed, or that exited because its broker went away, cannot release its row, and a
    // replacement started inside the remaining TTL loses the create and refuses to bind. The row
    // names the previous daemon by the credential this folder handed it, which is still on disk until
    // the put below replaces it. When the row names that credential, the holder is this folder's dead
    // daemon, so wait for the bucket TTL to remove the row rather than start a daemon that will lose.
    // A row written again during the wait has a live holder, and that is refused.
    const previous = await credsStore().get(credsKey);
    if (previous !== undefined) {
      const recorded = delivery.state === "dead" || delivery.state === "foreign" ? ` (pid ${delivery.pid})` : "";
      const waited = await awaitDeadDeliveryLease({
        servers: server,
        space,
        creds,
        tls: o.tls === true,
        deadHolder: deliveryLeaseHolderFor(previous),
        ttlMs: LEASE_TTL_MS,
        onWait: (ms) =>
          console.error(`• delivery: shard 0 is still leased to this folder's previous delivery daemon${recorded}, which is not running; waiting ${Math.ceil(ms / 1000)}s for the lease to expire`),
      });
      if (waited === "rewritten")
        throw new Error(
          `the shard-0 delivery lease for space "${space}" names this folder's previous delivery daemon, and it was written again while waiting for it to expire, so a live daemon holds it.\n` +
            `Refusing to start a second daemon: two daemons on one shard split its durables.\n` +
            `NEXT: find the process running \`cotal deliver --space ${space}\` and stop it or keep it; \`cotal down\` does not reach a daemon this folder has no record of.`,
        );
    }
    // The store's put hardens `.cotal/` first (the cred is born under a private ACL, no race) and
    // lands it atomically — same path and bytes as before the seam.
    // Through the per-kind RESOLVER (not `segmentedKey`): this is the absent-means-mint writer for
    // the kind, so on a root whose cred is still flat the material must move here, before the put —
    // otherwise the daemon that is about to start reads the canonical location, finds nothing, and
    // this write lands a SECOND live delivery cred beside the one the flat file still holds.
    await credsStore().put(credsKey, creds);
    logStart = statSync(canonicalLocalProcessPath(DELIVERY_LOGFILE, ctx(space)), { throwIfNoEntry: false })?.size ?? 0;
    await seedBeforeLaunch();
    launched = await withSpaceProgram((argv) => startDeliveryDetached({ ...o, space, server }, argv));
  }
  // ALWAYS wait for the daemon to be READY (lease flipped ready AFTER it bound ctl.delivery) before
  // returning — for a fresh launch AND a reused live daemon — so agents the manager spawns next find the
  // responder for their boot self-join. Non-fatal on timeout: the boot self-join reconciles with backoff,
  // which is the real safety net for a slow start or a later outage.
  //
  // WHOSE readiness matters. A fresh launch waits for THE DAEMON IT JUST STARTED, so the wait cannot
  // be answered by some other daemon's - or a dead one's - leftover `ready:true` record. A reuse
  // adopts a daemon that was already running and cannot know its id, so it waits for any.
  //
  // THROUGH `deliveryLeaseHolderFor`, NOT `id.id`. This asked for the bare nkey, while the daemon's
  // endpoint stamps the PRINCIPAL dot-form into the row, so the comparison could never be true: every
  // fresh launch ran the full 8s timeout and then reported a ready daemon as not-ready. It failed in
  // the safe direction, which is why it went unnoticed, but the #837 guarantee this argument exists
  // to enforce was not actually in force - it was defeated by always-false rather than by accepting
  // anything. Found in review (#1318), where the same two namespaces were confused a third time.
  const ready = await waitForDeliveryLease({ servers: server, space, creds, id: id.id, holder: launched !== undefined ? deliveryLeaseHolderFor(creds) : undefined });
  // A launch we performed whose process is GONE is not a slow start, and reporting it as one is the
  // #837 false-green: the daemon lost the single-flight CAS to a live-or-stale lease and exited (it
  // says so in `.cotal/delivery.log`), while this returned `running: true` over a pidfile fronting a
  // dead pid. No fallback — the caller hears it.
  if (!ready && launched !== undefined && probe(launched) === "dead") {
    // The daemon's own reason first. A start-up failure is not a lost lease, and calling every exit
    // one sent a restored store's real error to a wait that could never help.
    const log = canonicalLocalProcessPath(DELIVERY_LOGFILE, ctx(space));
    const reason = loggedFailure(log, logStart);
    throw new Error(
      `the delivery daemon started for space "${space}" (pid ${launched}) exited without becoming ready, and the shard-0 lease is not held by it.\n` +
        (reason
          ? `It logged this reason: ${reason}\n`
          : `It logged no failure for this start. That is what a lost single-flight CAS looks like: another daemon holds the lease, or a crashed holder's lease has not yet expired (it does after ${LEASE_TTL_MS / 1000}s).\n`) +
        `Refusing to report a daemon that is not running. Its log is ${log}.\n` +
        (reason ? `NEXT: resolve the logged reason, then re-run.` : `NEXT: read that log; if no other daemon is running, wait for the stale lease to expire and re-run.`),
    );
  }
  if (!ready)
    // #1576. THIS USED TO PRINT A PROMISE AND RETURN SUCCESS, and that combination is the defect.
    // The promise was true — `reconcileBootJoin` really does retry with capped backoff and really
    // does establish the memberships once a daemon binds — but it was the ONLY thing said, at info
    // level, once, and it described the RECOVERY rather than the state. A reporter's fleet then ran
    // 22 hours in exactly this condition: `cotal up` alive, systemctl green, and spawn, retirement
    // and join all failing, with nothing anywhere naming the responder.
    //
    // So the line now names the CONSEQUENCE first (what does not work while this holds), then the
    // recovery, and it says the wait is open-ended rather than implying it has been handled. The
    // reconcile keeps its sentence because an operator who respawns agents over this loses live
    // sessions for nothing — the daemon re-mints and the agents rejoin on their own.
    console.error(
      `! delivery daemon started but its responder is NOT BOUND yet (the shard-0 lease has not flipped ready) - ${RESPONDER_UNBOUND_CONSEQUENCE}.\n` +
        `  This does not time out on its own: the boot durable joins retry with backoff and WILL reconcile when the responder binds, however long that takes, and agents rejoin WITHOUT being respawned.\n` +
        `  Check it with \`${displayCmd()} status --components\` (delivery row) and read ${canonicalLocalProcessPath(DELIVERY_LOGFILE, ctx(space))} for the daemon's own reason.`,
    );
  // The endpoints asked for (plan section 2, E1): the daemon is up and answers delivery-admin, so the
  // registration barrier has its eviction oracle.
  if (o.serve?.length) {
    const serve = o.serve;
    await servedOrWithout(space, o.servesByDefault === true, () => bootstrapServedEndpoints(serve, ready, o.brokerRan === true && launched === undefined, { auth, server, space, tls: o.tls === true }));
  }
  // The caller hears WHICH of the two states it got. `running` still means "a daemon process is
  // there" (unchanged for every existing caller), but a caller that needs the responder — anything
  // that is about to spawn, retire or join — can now ask instead of assuming, which it could not do
  // when this returned a bare `running: true` over an admittedly unbound responder.
  return { running: true, started: launched !== undefined, ...(launched !== undefined ? { pid: launched } : {}), responderBound: ready };
}

export { DELIVERY_PROCESS } from "@cotal-ai/workspace";

/** Register each asked-for endpoint, hand the daemon its credentials, and write `ready` on the daemon's
 *  proof. A failure is loud and the caller hears it: an asked-for endpoint that did not bind is never
 *  reported as served. A responder not yet bound is not a refusal here: each bootstrap waits, bounded,
 *  for the daemon's delivery-admin rail and for its start-up to finish, and fails loud when that wait
 *  ends. On a loaded host the lease wait can end first while the daemon is still coming up. With `ran`, the
 *  broker and the daemon ran before this start, and an endpoint the daemon already serves is not registered again. */
async function bootstrapServedEndpoints(serve: readonly string[], ready: boolean, ran: boolean, t: { auth: SpaceAuth; server: string; space: string; tls: boolean }): Promise<void> {
  if (!ready) console.error(`• delivery: waiting for the daemon to answer before registering ${serve.join(", ")}`);
  for (const name of serve) {
    const spec = DAEMON_ENDPOINT_BOOTSTRAPS[name];
    if (spec === undefined) throw new Error(`--serve ${name}: the delivery daemon serves only ${Object.keys(DAEMON_ENDPOINT_BOOTSTRAPS).join(", ")}`);
    await (ran ? ensureDaemonEndpoint : bootstrapDaemonEndpoint)({ auth: t.auth, servers: t.server, space: t.space, tls: t.tls, store: credsStore(), log: (line) => console.error(line) }, spec());
  }
}

/** Remove this space's delivery credentials after its required process stops have succeeded. */
export async function removeDeliveryCredentials(space: string): Promise<void> {
  for (const k of deliveryCredsKeysToClear(space)) await credsStore().delete(k);
}

/** Stop the space's delivery daemon, then drop its creds from the store. Whole-stack down defers
 *  credential removal until the broker and every other required component have stopped. */
export async function stopDelivery(space: string = folderSpace(), options: { preserveCredentials?: boolean } = {}): Promise<void> {
  await stopLocalProcess(DELIVERY_PROCESS, ctx(space));
  if (!options.preserveCredentials) await removeDeliveryCredentials(space);
}

/** Bring up the control plane in the correct cutover order: OLD-manager preflight → delivery daemon
 *  (auth only, fails closed on a live old manager) → manager (lifecycle, writes the delivery-aware
 *  marker). The manager no longer depends on the daemon (it hosts no Plane-3), so the daemon is started
 *  first only to close the old-manager double-bind window and so freshly-spawned agents find the
 *  `ctl.delivery` responder for their boot self-join (a miss honest-degrades to live-only).
 *  `noManager` (#1417) stops after the daemon: a broker-only host gets delivery (auth mode) and no
 *  manager, so there is no manager pidfile to leave stale and no slot to strand. The preflight still
 *  runs above it — an old Plane-3-hosting manager must not double-bind the daemon's durables even on a
 *  host that wants no manager of its own. */
export async function ensureControlPlane(
  o: Opts = {},
  afterDelivery?: () => Promise<void>,
): Promise<{
  running: boolean;
  started?: boolean;
  pid?: number;
  delivery?: { started: boolean; pid?: number };
  responderBound?: boolean;
}> {
  // One space for all three steps. The preflight used to resolve its own from the cwd while the two
  // ensures took `o.space`; with per-space records that would preflight one tenant's manager and then
  // start another's.
  const space = o.space ?? folderSpace();
  await stopOldHostingManagerIfPresent(probeLiveness, space);
  // The delivery answer is CARRIED, not discarded (#1576). This used to drop `ensureDelivery`'s
  // result on the floor and return only the manager's, so `cotal up` had no way to say that the
  // dependency every spawn/retirement/join needs had not come up — the boot line inside
  // `ensureDelivery` was the only trace, and it read as a progress note.
  const delivery = await ensureDelivery({ ...o, space });
  // User-auth startup needs delivery's claim-liveness oracle, before a manager can connect.
  // This phase also runs in broker-only mode; it is not a manager-start callback.
  if (afterDelivery) await afterDelivery();
  const deliveryStarted = { started: delivery.started ?? false, ...(delivery.pid !== undefined ? { pid: delivery.pid } : {}) };
  const omitted = canonicalLocalProcessPath(MANAGER_OMITTED, ctx(space));
  if (o.noManager) {
    const brokerPath = canonicalLocalProcessPath("nats.pid", ctx(space));
    const brokerPid = existsSync(brokerPath) ? parsePid(readFileSync(brokerPath, "utf8")) : undefined;
    if (brokerPid !== undefined) writePidPair(omitted, brokerPid);
    return { running: false, delivery: deliveryStarted, responderBound: delivery.responderBound };
  }
  rmSync(omitted, { force: true });
  rmSync(`${omitted}.identity`, { force: true });
  // `started`/`pid` distinguish a manager `ensureManager` just launched from one it found already
  // alive (#883) — carried through unchanged so the caller can name a restore instead of reprinting
  // the same line for both.
  const manager = await ensureManager({ ...o, space });
  return { ...manager, delivery: deliveryStarted, responderBound: delivery.responderBound };
}
