/**
 * The local ACTOR LEDGER — the server-side authority over which (owner, actor) pairs may run agents
 * in this space, and with what capability scope + channel ACL (plan gate 4: "define the local actor
 * ledger + channel ACL resolver used by both the IdP bridge and callout permission supplier").
 *
 * This is THE single authorization source on the user-auth path — both trust boundaries read it:
 *  - the IdP bridge's `authorizeActor` (Plane 1, bearer MINT time): is this actor granted, and what
 *    `scope`/`parent` does its bearer carry;
 *  - the callout's `authorizeActor` + `AclResolver` (Plane 2, CONNECT time): is the actor STILL
 *    granted (a revoked row kills new connects even while an old bearer lives), has its granted scope
 *    been narrowed since the bearer was minted, and what channel read/post ACL + role gets minted.
 *
 * TWO DISJOINT ROW SPACES, split by construction (the gate-1 review convergence): `actors/` holds
 * INTERACTIVE rows (written by `cotal actor grant`, exchanged via a human IdP proof) and
 * `managed-actors/` holds MANAGED-AGENT rows (written only by the spawn path, carrying the hash of
 * the per-agent secret, exchanged only via that secret). The IdP path reads only the interactive
 * space and the agent path only the managed space, so no corruption, partial write, or misrepair
 * can reclassify a managed child as human-exchangeable — the fail-open class is unrepresentable,
 * not detected. Writers refuse a duplicate (owner, actor) across the two spaces; the CONNECT
 * boundary (which must serve bearers minted by either path) reads both through ONE helper that
 * fails closed on a duplicate.
 *
 * There is NO allow-by-default anywhere: a missing row is a deny, an empty ledger denies everyone.
 * Rows are keyed (owner, actor); the owner is the opaque derived `u_…` token — the ledger holds no
 * IdP subject/email (grant-time derivation maps sub → owner; an optional operator label is for
 * `list` legibility only). Reads are FRESH per call (the delivery-daemon posture): a grant/revoke is
 * live at the very next exchange/connect with no daemon restart.
 *
 * Storage is ONE FILE PER ROW (`<space>/<owner>.<actor>.json`, atomic tmp+rename writes) — the mesh
 * registry's lost-update posture: concurrent grant/revoke (an operator command racing the manager's
 * spawn-time grant) never read-modify-write a shared file, and a crash damages at most one row.
 * UNLIKE the mesh registry, a corrupt row FAILS CLOSED with a thrown sentence — an auth ledger never
 * skips what it cannot read (a "skipped" row would silently revoke or, in a list, silently hide a
 * live grant from the operator).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import {
  acquireLock,
  withSynchronousLockAsync,
  type CurrentGrantReadOptions,
  assertDerivedOwnerToken,
  assertLifecycleToken,
  assertManagedGrantCustody,
  assertValidChannel,
  assertValidOwnerToken,
  canonicalJson,
  capabilityWithin,
  EpEnvelopeError,
  eventChannel,
  isDerivedOwner,
  isLinkOperationId,
  isSessionTransferGrant,
  mintLifecycleUid,
  mkSecretDir,
  parseActorLedgerSource,
  parsePrincipalKey,
  patternInAllow,
  sameManagedGrantCustody,
  sessionTransferOf,
  SESSION_TRANSFER_MAX_MS,
  TAGS_CAPABILITY,
  writeSecretFile,
  writeSecretFileAtomic,
  type IssuedSourceRef,
  type ManagedGrantCustody,
  type RunDelegation,
  type SessionTransferSide,
} from "@cotal-ai/core";
import { widenGrantCommand } from "./grant-command.js";
import { ledgerRowFilename } from "./actor-row-filename.js";
import { inheritedRestrictions, narrowedStandingGrant } from "./live-native-restriction.js";
import { grantCovers } from "./live-rights-records.js";
import { captureGrantOccurrence, clearGrantOccurrence, dropGrantOccurrence, dropGrantRecords, grantFileIdentity, readGrantOccurrence, recordGrantOccurrence, type GrantOccurrence } from "./managed-parent-admission.js";
import { assertManagedParentContinuity, assertManagedParentEdge, type ManagedParentEdge } from "./managed-parent-edge.js";
import { assertAttestedRestriction, attestedGrantWithin, grantCutWithin, grantWithin, interactiveGrantWidens, restrictAttestedGrant, type AttestedGrantRestriction } from "./managed-attested-restriction.js";
import { eventReadAcl } from "./managed-event-reads.js";
import { assertRecordedStartChain, recordedStartChain, sameStartChain, type StartEntry } from "./spawner-chain.js";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { grantReadFailure, GrantUnreadable } from "./grant-unreadable.js";
import { writeRevocationTombstone } from "./managed-revocations.js";
import type { ActorGrant } from "./idp.js";
import type { ValidatedUserToken } from "./token.js";
import type { AclResolver } from "./permissions.js";
import { isAgentUid } from "./agent-uid-check.js";
import { assertLinkHolds, type LinkReader } from "./agent-link-reader.js";

const ACTORS_DIR = "actors";
const MANAGED_DIR = "managed-actors";
const LEDGER_VER = 1;
const LINKED_LEDGER_VER = 2;
const RESTRICTED_LEDGER_VER = 3;

/** The two row spaces. The KIND is the directory — never a field a partial write could flip. */
export type ActorKind = "interactive" | "managed-agent";

/** One granted (owner, actor) row — everything the two trust boundaries mint from. */
export interface ActorRow {
  /** The opaque derived owner (`u_…`) this actor belongs to. */
  owner: string;
  /** The agent-instance id under that owner. */
  actor: string;
  /** Capability scope the bearer carries (`act.scope`, e.g. `["spawn"]`). Explicit HERE: this layer
   *  invents no default. The CLI above it does, so read the caveat on {@link ActorRow.allowSubscribe}. */
  scope: string[];
  /** Channel read ACL minted at connect. Explicit HERE: this layer invents no default.
   *
   *  LAYERS ABOVE DO, and that is the part a reader of this line will get wrong. Two of them:
   *
   *   - `runActor` (`commands.ts`), behind `cotal actor grant --full`, fills every flag the
   *     operator omits with the WIDEST value: `>` read, `>` post, `spawn,run,tags,artifacts,role:default` scope.
   *     Without `--full` it refuses an omitted flag, because a grant is an upsert of the whole row
   *     and a dropped flag would widen a narrow row rather than leave it alone.
   *   - the spawn paths (`manager.ts`, the CLI's `spawn.ts`) fall back to `[]` for BOTH sets: an
   *     omitted read set is NO channel, not `general`. The post set is `[]` too, except where a
   *     spawn derives an events grant, which is appended to whatever the caller passed. Narrower,
   *     not wider, so not a hazard, but a reader asking "does anything default these before they
   *     land here" must be told both.
   *
   *  Name the flag: without it the grant refuses, and under `--full` the row gets `>`. */
  allowSubscribe: string[];
  /** Channel post ACL minted at connect. Explicit HERE (empty = cannot post anywhere), with the
   *  same caveat as {@link ActorRow.allowSubscribe}: `cotal actor grant --full` supplies `>` for an
   *  omitted `--allow-publish`. */
  allowPublish: string[];
  /** Durable restriction used by every native credential mint and renewal. */
  eventPayloads?: false;
  /** Role (scopes the TASK-queue consumer), when the actor serves one. */
  role?: string;
  /** The spawning principal (`<owner>.<actor>` dot-form) when the ledger records one (audit link). */
  parent?: string;
  originalDelegation?: ManagedParentEdge;
  /** The entities that started this one, nearest starter first and root last (SPEC 15.3), recorded once
   *  by the authority at the managed row's admission. A launch with no starter records `[]`. Absent on a
   *  row written before it was recorded and on a child of a starter with no recorded chain: never a
   *  partial chain. */
  startChain?: StartEntry[];
  /** Starts at the first restriction and advances on later writes to this lifecycle. */
  restrictionRevision?: number;
  /** Operator-chosen display label for `list` legibility (e.g. "david laptop"). NEVER the IdP
   *  subject/email — the ledger stays as non-PII as the wire. */
  label?: string;
  /** SHA-256 hex of the per-agent exchange secret. REQUIRED in a managed-agent row (its space's
   *  defining shape), REFUSED in an interactive row (readRow fails closed on either violation).
   *  The plaintext secret is returned ONCE at grant time and never persisted. */
  tokenHash?: string;
  /** The incarnation's lifecycle UID (SPEC §13.1): the value the auth callout mints this agent's
   *  lifecycle-keyed grants from (`dm_…-<uid>`/`dlv_…-<uid>`/`chathist_…-<uid>`), rotated with the
   *  row on each (re)spawn — a same-name successor's row carries a fresh uid, so a stale bearer's
   *  next mint can never name the successor's broker resources. Absent on legacy/interactive rows:
   *  the callout refuses to mint agent creds without one (the v0.4 hard cut). */
  lifecycleUid?: string;
  /** Who holds this managed lifecycle, recorded by the writer that granted it: a manager on this
   *  host attesting its own logical instance id, the auth service enrolling for an authenticated
   *  remote manager, or a foreground spawn with no manager. REQUIRED on every managed row written
   *  by this version, REFUSED on an interactive row. A managed row written before this field
   *  existed reads with it absent; a reader that needs the binding must refuse such a row rather
   *  than infer one. */
  custody?: ManagedGrantCustody;
  /** Permanent agent and link operation coordinates on a version 2 managed grant. */
  agentUid?: string;
  linkOperationId?: string;
  /** Set by the enrollment that gave this name out for one side of a saved session's transfer (SPEC 13.22), and by
   *  nothing else. The name's rights, its end and its cleanup follow this record. A name of that form without it is an
   *  agent's from before such names were reserved. */
  sessionTransfer?: { transfer: string; side: SessionTransferSide };
  /** ISO timestamp of the grant (audit). */
  grantedAt: string;
}

interface RowFile extends ActorRow {
  ver: number;
  /** Private to the ledger. A revoke removes this pin together with the interactive row. */
  serviceTenure?: string;
}

type ActorGrantInput = Omit<ActorRow, "grantedAt" | "agentUid" | "linkOperationId" | "originalDelegation" | "startChain" | "restrictionRevision">;

function spaceDir(dir: string, kind: ActorKind): string {
  return join(dir, kind === "interactive" ? ACTORS_DIR : MANAGED_DIR);
}

function assertRowSpaceDirectory(dir: string, kind: ActorKind): string | undefined {
  const path = spaceDir(dir, kind);
  let stat: Stats | undefined;
  try { stat = lstatSync(path, { throwIfNoEntry: false }); } catch (e) { throw grantReadFailure(e); }
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new GrantUnreadable(`${path}: actor row space must be a real directory, not a symlink or non-directory`);
  return path;
}

/** The row's filename IS its principal dot-form + `.json` — both segments are grammar-asserted
 *  (owner `u_` + base32, actor a plain token), so the name is filesystem-safe by construction. */
function rowPath(dir: string, kind: ActorKind, owner: string, actor: string): string {
  assertDerivedOwnerToken(owner);
  assertValidOwnerToken(actor);
  return join(spaceDir(dir, kind), `${owner}.${actor}.json`);
}

/** An upsert protects readable authority markers without authorizing from the old row. */
function managedRowAuthorityPin(dir: string, owner: string, actor: string): "linked" | "delegation" | undefined {
  const path = rowPath(dir, "managed-agent", owner, actor);
  try {
    if (!assertRowSpaceDirectory(dir, "managed-agent")) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const current = JSON.parse(readFileSync(fd, "utf8")) as RowFile | null;
      if (current?.ver === RESTRICTED_LEDGER_VER) return "delegation";
      if (current !== null && Object.hasOwn(current, "originalDelegation")) return "delegation";
      return current?.ver === LINKED_LEDGER_VER ? "linked" : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    // If the version cannot be read, leave repair to the normal atomic upsert.
    return undefined;
  }
}

/** Read + validate one row file against ITS space's shape. FAIL-CLOSED: unreadable/malformed/
 *  unknown-version/wrong-shape throws a sentence naming the file — never a skip, never a
 *  reclassification (an interactive row carrying a token hash was written by the wrong path; a
 *  managed row without a valid one has a corrupted grant — both deny with the repair). */
function readRow(dir: string, path: string, kind: ActorKind) {
  let parsed: RowFile;
  let fd: number | undefined;
  let readIdentity: string | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("actor grant must be a regular non-symlink file");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) throw new Error("actor grant must be a regular non-symlink file");
    parsed = JSON.parse(readFileSync(fd, "utf8")) as RowFile;
    if (parsed?.ver === RESTRICTED_LEDGER_VER) readIdentity = grantFileIdentity(fstatSync(fd, { bigint: true }));
    const linked = parsed?.ver === LINKED_LEDGER_VER || (parsed?.ver === RESTRICTED_LEDGER_VER &&
      (Object.hasOwn(parsed, "agentUid") || Object.hasOwn(parsed, "linkOperationId")));
    if (linked) {
      if (kind !== "managed-agent" || parsed.custody === undefined || !isAgentUid(parsed.agentUid)
        || typeof parsed.lifecycleUid !== "string" || !isLinkOperationId(parsed.linkOperationId))
        throw new Error("invalid linked managed-agent grant");
      assertLifecycleToken(parsed.lifecycleUid);
    } else if (parsed?.ver === LEDGER_VER || parsed?.ver === RESTRICTED_LEDGER_VER) assertUnlinkedRow(parsed);
  } catch (e) {
    throw new GrantUnreadable(`${path}: unreadable actor grant (${e instanceof Error ? e.message : String(e)}) - fix or remove the row; a broken row denies its actor and fails ledger listings`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (parsed === null || typeof parsed !== "object" || ![LEDGER_VER, LINKED_LEDGER_VER, RESTRICTED_LEDGER_VER].includes(parsed.ver))
    throw new GrantUnreadable(`${path}: unknown actor-grant version ${String((parsed as { ver?: unknown })?.ver)} - refusing to guess at an authorization row`);
  assertDerivedOwnerToken(parsed.owner);
  if (parsed.eventPayloads !== undefined && parsed.eventPayloads !== false)
    throw new GrantUnreadable(`${path}: eventPayloads restriction must be false`);
  assertValidOwnerToken(parsed.actor);
  if (!Array.isArray(parsed.scope) || !Array.isArray(parsed.allowSubscribe) || !Array.isArray(parsed.allowPublish))
    throw new GrantUnreadable(`${path}: actor grant is missing explicit scope/allowSubscribe/allowPublish lists`);
  if (kind === "interactive" && parsed.tokenHash !== undefined)
    throw new GrantUnreadable(`${path}: an interactive grant must not carry an agent token hash - it was written by the wrong path; remove the row and re-grant (\`cotal actor grant\`)`);
  if (kind === "managed-agent" && !(typeof parsed.tokenHash === "string" && /^[0-9a-f]{64}$/.test(parsed.tokenHash)))
    throw new GrantUnreadable(`${path}: managed-agent grant has a missing/corrupted secret hash - respawn the agent (\`cotal spawn\`) to rewrite it`);
  if (kind === "interactive" && parsed.custody !== undefined)
    throw new GrantUnreadable(`${path}: an interactive grant must not carry managed custody - it was written by the wrong path; remove the row and re-grant (\`cotal actor grant\`)`);
  if (kind === "managed-agent" && parsed.custody !== undefined) {
    try { assertManagedGrantCustody(parsed.custody); }
    catch (e) { throw new GrantUnreadable(`${path}: managed-agent grant has a malformed custody record (${e instanceof Error ? e.message : String(e)}) - respawn the agent to rewrite it`); }
  }
  assertAttestedRowAsRead(parsed, kind, path);
  if (Object.hasOwn(parsed, "startChain")) {
    try { assertRecordedStartChain(parsed, kind); }
    catch (e) { throw new GrantUnreadable(`${path}: unreadable actor grant (${e instanceof Error ? e.message : String(e)}) - fix or remove the row; a broken row denies its actor and fails ledger listings`); }
  }
  const { ver: _ver, serviceTenure, ...row } = parsed;
  return { row, serviceTenure, occurrenceConfirmed: parsed.ver !== RESTRICTED_LEDGER_VER ||
    captureGrantOccurrence(dir, { owner: parsed.owner, actor: parsed.actor, uid: parsed.lifecycleUid! }, readIdentity)?.grantOccurrence === parsed.originalDelegation!.grantOccurrence };
}

function assertAttestedRowAsRead(row: RowFile, kind: ActorKind, path: string): void {
  const restricted = row.ver === RESTRICTED_LEDGER_VER;
  if ((restricted || Object.hasOwn(row, "restrictionRevision")) &&
      (kind !== "managed-agent" || !Number.isSafeInteger(row.restrictionRevision) || row.restrictionRevision! < 1 ||
        (!restricted && Object.hasOwn(row, "originalDelegation"))))
    throw new GrantUnreadable(`${path}: invalid managed grant restriction revision`);
  if (row.restrictionRevision !== undefined) {
    try { assertGrantRowAsRead(row); }
    catch { throw new GrantUnreadable(`${path}: restricted grant has malformed effective fields`); }
  }
  if (!restricted && !Object.hasOwn(row, "originalDelegation")) return;
  if (kind !== "managed-agent" || row.custody?.kind !== "remote-manager")
    throw new GrantUnreadable(`${path}: original delegation requires hosted managed custody`);
  const edge = row.originalDelegation;
  if (!restricted) return assertManagedParentEdge(edge, row);
  if (!edge?.ceiling) throw new GrantUnreadable(`${path}: restricted grant is missing its original delegation ceiling`);
  try {
    assertManagedParentEdge(edge, { ...row, ...edge.ceiling, role: edge.ceiling.role });
    assertGrantRowAsRead({ owner: row.owner, actor: row.actor, ...edge.ceiling });
  } catch {
    throw new GrantUnreadable(`${path}: restricted grant has an invalid original delegation or ceiling`);
  }
  // Persisted restrictions can include foreign event entries admitted by channel-pattern
  // containment. Keep those rows readable and revocable; edits check literal event coverage.
  if (!grantWithin(edge.ceiling, row)) throw new GrantUnreadable(`${path}: the restriction exceeds the original grant`);
}

/** Every granted row in BOTH spaces, read fresh, tagged with its kind. Missing dirs = EMPTY ledger
 *  (deny-all). A row that cannot be read throws (fail closed) rather than being silently omitted
 *  from an authorization listing. */
export function loadActorLedger(dir: string): Array<ActorRow & { kind: ActorKind }> {
  const out: Array<ActorRow & { kind: ActorKind }> = [];
  const principals = new Set<string>();
  for (const kind of ["interactive", "managed-agent"] as const) {
    const d = assertRowSpaceDirectory(dir, kind);
    if (!d) continue;
    let names: string[];
    try { names = readdirSync(d); } catch (e) { throw grantReadFailure(e); }
    for (const f of names.filter((f) => f.endsWith(".json")).sort()) {
      const { row, occurrenceConfirmed } = readRow(dir, join(d, f), kind);
      if (!occurrenceConfirmed) throw new GrantUnreadable(`${f}: the restricted grant's original occurrence is unconfirmed`);
      const expected = ledgerRowFilename(row.owner, row.actor);
      if (f !== expected)
        throw new Error(`${join(d, f)}: actor grant filename does not match its principal (expected ${expected}) - refusing a ledger state runtime lookup would ignore`);
      const principal = `${row.owner}.${row.actor}`;
      if (principals.has(principal))
        throw new Error(`actor "${row.actor}" is granted in BOTH the interactive and managed row spaces - a broken ledger denies`);
      principals.add(principal);
      out.push({ ...row, kind });
    }
  }
  return out;
}

/** The managed rows that record a session transfer (SPEC 13.22) whose time is over. The file's name is read first, so a
 *  large ledger costs one directory read. A row that can't be read is left for the next look. */
export function endedSessionTransfers(dir: string, now = Date.now()): { owner: string; actor: string; lifecycleUid: string }[] {
  const d = assertRowSpaceDirectory(dir, "managed-agent");
  if (!d) return [];
  let names: string[];
  try { names = readdirSync(d); } catch (e) { throw grantReadFailure(e); }
  return names.flatMap((file) => {
    const [owner, actor] = file.replace(/\.json$/, "").split(".");
    if (owner === undefined || actor === undefined || sessionTransferOf(actor) === undefined) return [];
    let row: ActorRow | undefined;
    try { row = findManagedActor(dir, owner, actor); } catch { return []; }
    return row?.lifecycleUid !== undefined && !sessionTransferStands(row, now) ? [{ owner, actor, lifecycleUid: row.lifecycleUid }] : [];
  });
}

/** Find one row in ONE space, reading only that row's file. Undefined = not granted there. A
 *  corrupt file for THIS principal throws — deny with the reason, not a miss. */
function findStored(dir: string, kind: ActorKind, owner: string, actor: string) {
  const p = rowPath(dir, kind, owner, actor);
  if (!assertRowSpaceDirectory(dir, kind)) return undefined;
  let present: Stats | undefined;
  try { present = lstatSync(p, { throwIfNoEntry: false }); } catch (e) { throw grantReadFailure(e); }
  if (!present) return undefined;
  const stored = readRow(dir, p, kind);
  const { row } = stored;
  if (row.owner !== owner || row.actor !== actor)
    throw new GrantUnreadable(
      `${p}: actor grant principal "${row.owner}.${row.actor}" does not match requested canonical principal "${owner}.${actor}" - refusing to authenticate one row as another`,
    );
  return stored;
}

function findIn(dir: string, kind: ActorKind, owner: string, actor: string, forRevocation = false): ActorRow | undefined {
  const stored = findStored(dir, kind, owner, actor);
  if (stored && !stored.occurrenceConfirmed && !forRevocation)
    throw new GrantUnreadable(`The restricted grant of ${owner}.${actor} has an unconfirmed original occurrence.`);
  return stored?.row;
}

/** Read both coordinates from one file snapshot, never from the managed parent sidecar. */
export function serviceAppointmentPin(dir: string, owner: string, actor: "cli" | "web") {
  const stored = findStored(dir, "interactive", owner, actor);
  if (!stored?.row.lifecycleUid || stored.row.parent || !isLinkOperationId(stored.serviceTenure))
    throw new Error("inactive or unverified interactive grant");
  return { actor, uid: assertLifecycleToken(stored.row.lifecycleUid), tenure: stored.serviceTenure };
}

export function findInteractiveActor(dir: string, owner: string, actor: string): ActorRow | undefined {
  return findIn(dir, "interactive", owner, actor);
}

export function findManagedActor(dir: string, owner: string, actor: string): ActorRow | undefined {
  return findIn(dir, "managed-agent", owner, actor);
}

/** Retirement only: a structurally valid restricted row can be removed without its occurrence pin. */
export function findManagedActorForRetirement(dir: string, owner: string, actor: string): ActorRow | undefined {
  return findIn(dir, "managed-agent", owner, actor, true);
}

/** The CONNECT boundary's unified read — a bearer minted by EITHER exchange path authorizes here,
 *  so both spaces are consulted. A (owner, actor) present in BOTH is a broken ledger (the writers
 *  refuse it; only manual tampering produces it) and DENIES, fail-closed, naming both files. */
export function findActorUnified(dir: string, owner: string, actor: string): (ActorRow & { kind: ActorKind }) | undefined {
  const interactive = findIn(dir, "interactive", owner, actor);
  const managed = findIn(dir, "managed-agent", owner, actor);
  // THE THIRD SPACE: a principal present in `chat-sessions/` AND in either grant space is a
  // broken ledger and denies. A chat row is never returned here: it is not an actor grant, and its
  // connect authority is the chat arm's closed reader plus the holder index (chat-session-row.ts).
  if ((interactive || managed) && chatSessionAliasPresent(dir, owner, actor))
    throw new GrantUnreadable(
      `actor "${actor}" is present in BOTH the chat-session row space and a grant row space - a broken ledger denies; a chat alias is never an interactive or managed grant`,
    );
  if (interactive && managed)
    throw new GrantUnreadable(
      `actor "${actor}" is granted in BOTH the interactive and managed row spaces - a broken ledger denies; remove one of ${rowPath(dir, "interactive", owner, actor)} / ${rowPath(dir, "managed-agent", owner, actor)}`,
    );
  if (interactive) return { ...interactive, kind: "interactive" };
  if (managed) return { ...managed, kind: "managed-agent" };
  return undefined;
}

function writeRow(dir: string, kind: ActorKind, row: ActorRow, keepOccurrence: boolean | GrantOccurrence = false): void {
  const path = rowPath(dir, kind, row.owner, row.actor);
  const previous = typeof keepOccurrence === "object" ? keepOccurrence
    : keepOccurrence && row.lifecycleUid ? captureGrantOccurrence(dir, { owner: row.owner, actor: row.actor, uid: row.lifecycleUid }) : undefined;
  mkSecretDir(dir);
  mkSecretDir(spaceDir(dir, kind));
  const tmp = `${path}.${process.pid}.tmp`;
  const stored: RowFile = { ...row, ver: row.agentUid === undefined ? LEDGER_VER : LINKED_LEDGER_VER };
  if (kind === "interactive" && (row.actor === "cli" || row.actor === "web") && row.lifecycleUid && !row.parent) {
    // All writers hold the grant lock. Publish the pin in the same rename as the row,
    // including on relabel. A repaired, removed or replaced grant starts a new tenure.
    let prior;
    try { prior = findStored(dir, kind, row.owner, row.actor); }
    catch (error) { if (!(error instanceof GrantUnreadable)) throw error; }
    stored.serviceTenure = prior?.row.lifecycleUid === row.lifecycleUid && !prior.row.parent && isLinkOperationId(prior.serviceTenure)
      ? prior.serviceTenure : randomBytes(16).toString("hex");
  }
  writeSecretFile(tmp, JSON.stringify(stored, null, 2));
  if (!keepOccurrence) (row.originalDelegation ? clearGrantOccurrence : dropGrantOccurrence)(dir, row.owner, row.actor); // An attested start needs its own record and stops here.
  renameSync(tmp, path);
  if (previous) recordGrantOccurrence(dir, previous, path);
  else if (!keepOccurrence && row.lifecycleUid) recordGrantOccurrence(dir, { owner: row.owner, actor: row.actor, lifecycleUid: row.lifecycleUid,
    grantOccurrence: row.originalDelegation?.grantOccurrence ?? randomBytes(16).toString("hex") }, path);
}

/** An alias present in the chat-session row space is never written as an interactive or managed
 *  grant. (The ordinary-name `chat_` prefix reservation lives at the static manager's admission
 *  boundary, not here.) */
function assertNotChatAlias(dir: string, owner: string, actor: string, writer: string): void {
  if (chatSessionAliasPresent(dir, owner, actor))
    throw new Error(`${writer}: actor "${actor}" is a chat session - a chat session is admitted only by the auth service, never granted; pick another actor name`);
}

function assertUnlinkedRow(row: ActorGrantInput): void {
  if (Object.hasOwn(row, "agentUid") || Object.hasOwn(row, "linkOperationId"))
    throw new Error("agentUid and linkOperationId require a version 2 managed-agent grant");
}

function assertRowInputs(row: ActorGrantInput): void {
  assertUnlinkedRow(row);
  if (Object.hasOwn(row, "serviceTenure")) throw new Error("service tenure is authority-written");
  if (Object.hasOwn(row, "originalDelegation")) throw new Error("original delegation is authority-written");
  if (Object.hasOwn(row, "restrictionRevision")) throw new Error("restriction revision is authority-written");
  if (row.eventPayloads !== undefined && row.eventPayloads !== false)
    throw new Error("grantActor: eventPayloads restriction must be false");
  if (row.parent !== undefined) {
    const parts = row.parent.split(".");
    if (parts.length !== 2) throw new Error(`grantActor: parent "${row.parent}" is not a principal (<owner>.<actor>)`);
    assertDerivedOwnerToken(parts[0]);
    assertValidOwnerToken(parts[1]);
  }
  if (!Array.isArray(row.scope) || !Array.isArray(row.allowSubscribe) || !Array.isArray(row.allowPublish))
    throw new Error("grantActor: explicit scope/allowSubscribe/allowPublish lists are required");
  assertRowEntries(row);
}

/** The entry rules of a grant's lists and role, shared by the write boundary and the check of a row as read. */
function assertRowEntries(row: Pick<ActorGrantInput, "scope" | "allowSubscribe" | "allowPublish" | "role">): void {
  // Policy-grammar validation at the WRITE boundary (mirroring the mint chokepoint's re-assert in
  // core `permissionsFor`): a row's ACL lists are the delegation envelope for everything under it,
  // so a malformed entry (`a.>.b`) must never be stored where containment would later read it.
  for (const ch of [...row.allowSubscribe, ...row.allowPublish]) assertValidChannel(ch);
  // Scope entries are capability TOKENS (compared by equality, embedded in bearers and repair
  // commands) — an open vocabulary (`spawn`, `admin`, `role:<r>`, …), but a closed grammar: no
  // whitespace, no shell/subject metacharacters, nothing `--scope` CSV can't round-trip.
  for (const s of row.scope)
    if (!/^[A-Za-z0-9_:-]+$/.test(s))
      throw new Error(`grantActor: scope entry "${s}" must be a plain capability token ([A-Za-z0-9_:-])`);
  // The role is embedded in `role:<r>` capability tokens and `svc_<role>` durable names — same
  // closed grammar, validated where it enters the ledger.
  if (row.role !== undefined && !/^[A-Za-z0-9_-]+$/.test(row.role))
    throw new Error(`grantActor: role "${row.role}" must be a plain token ([A-Za-z0-9_-])`);
}

/** Checks a grant row as read, at runtime: scope and both channel lists are arrays of strings and a role, when present, is a string; then the write
 *  boundary's entry rules apply. A fault throws a plain Error naming the field. */
export function assertGrantRowAsRead(row: Pick<ActorRow, "owner" | "actor" | "scope" | "allowSubscribe" | "allowPublish" | "role">): void {
  const who = `${row.owner}.${row.actor}`;
  for (const field of ["scope", "allowSubscribe", "allowPublish"] as const) {
    const list: unknown = row[field];
    if (!Array.isArray(list) || list.some(entry => typeof entry !== "string"))
      throw new Error(`grant row of "${who}": ${field} must be a list of strings`);
  }
  if (row.role !== undefined && typeof row.role !== "string") throw new Error(`grant row of "${who}": role must be a string`);
  try { assertRowEntries(row); }
  catch (error) { throw new Error(`grant row of "${who}" is malformed: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Grant (or update — an upsert, so re-granting narrows/widens in place) an INTERACTIVE (owner,
 *  actor) row. Refuses a token hash (that's the managed space's shape, written only by the spawn
 *  path) and refuses to shadow an existing managed-agent row — the two spaces stay disjoint at the
 *  write, so the read sides never disambiguate.
 *
 *  NOT attenuated by design: interactive rows are OPERATOR-authored (the local `cotal actor grant`
 *  CLI is the only writer), and the operator is the authority the envelope rule bottoms out in. An
 *  optional `parent` here is an audit link only — do not build a delegated-USER write path on this
 *  function; user-authored delegation belongs in the managed space, where the chain walk enforces
 *  the envelope (an interactive row that carries a parent still gets link-checked when a managed
 *  chain passes THROUGH it). */
export function grantActor(dir: string, row: ActorGrantInput, expected?: ActorRow | null): ActorRow {
  return withManagedGrantTransaction(dir, (tx) => {
    assertStoredGrant(dir, "interactive", row, expected);
    return tx.grantInteractive(row);
  });
}

/** The proposed grant is not a pure widening of the stored one, or the stored grant's occurrence is not confirmed.
 *  Nothing was written; {@link grantActor} can still write the grant, as a new occurrence. */
export class InteractiveGrantNotWidened extends Error {}

/** Make a person's grant wider and keep its occurrence, so the agents it started keep the rights that rest on their
 *  recorded parent link. Within one occurrence a grant only ever grows: an agent admitted under it can never be beyond
 *  it later, and a cut always starts a new occurrence, so nothing from before the cut comes back. */
export function widenInteractiveGrant(dir: string, row: ActorGrantInput, expected: ActorRow): ActorRow {
  return withManagedGrantTransaction(dir, (tx) => {
    assertRowInputs(row);
    const stored = tx.read(row.owner, row.actor);
    if (!expected || stored?.kind !== "interactive")
      throw new StoredGrantChanged(`there is no interactive grant of ${row.owner}.${row.actor} as it was read, so nothing was written; read it again`);
    const { kind: _kind, ...current } = stored;
    assertStoredGrant(dir, "interactive", row, expected, current);
    if (!interactiveGrantWidens(current, row))
      throw new InteractiveGrantNotWidened(`the proposed grant of ${row.owner}.${row.actor} takes something away or changes more than its rights and label, so nothing was written`);
    const occurrence = readGrantOccurrence(dir, { owner: row.owner, actor: row.actor, uid: current.lifecycleUid! });
    if (!occurrence)
      throw new InteractiveGrantNotWidened(`the occurrence of the stored grant of ${row.owner}.${row.actor} is not confirmed, so there is none to keep and nothing was written`);
    const full: ActorRow = { ...row, grantedAt: new Date().toISOString() };
    writeRow(dir, "interactive", full, occurrence);
    return full;
  });
}

/** True when the occurrence of a stored grant is confirmed. A stop between the two writes of a grant, a restored file or a
 *  moved folder leaves a grant without one, and an agent started under it gets no recorded parent link. Throws when that
 *  can't be read. It takes no lock, so only {@link confirmGrantOccurrence} may act on the answer. */
export function grantOccurrenceConfirmed(dir: string, row: Pick<ActorRow, "owner" | "actor" | "lifecycleUid">): boolean {
  return row.lifecycleUid !== undefined && readGrantOccurrence(dir, { owner: row.owner, actor: row.actor, uid: row.lifecycleUid }) !== undefined;
}

/** Write a person's grant again, unchanged and with a new occurrence, when the stored one is not confirmed. Decided and
 *  written under the grant lock, so a grant that another process is still writing is never taken for one without an
 *  occurrence. Nothing is written when the occurrence is confirmed, when the grant is not the one the caller read
 *  ({@link StoredGrantChanged}), or when anything can't be read. */
export function confirmGrantOccurrence(dir: string, expected: ActorRow): "confirmed" | "written" {
  return withManagedGrantTransaction(dir, (tx) => {
    const stored = tx.read(expected.owner, expected.actor);
    if (stored?.kind !== "interactive" || stored.lifecycleUid === undefined)
      throw new StoredGrantChanged(`there is no interactive grant of ${expected.owner}.${expected.actor} with a lifecycle, so nothing was written; read it again`);
    const { kind: _kind, ...current } = stored;
    assertStoredGrant(dir, "interactive", expected, expected, current);
    if (grantOccurrenceConfirmed(dir, current)) return "confirmed";
    tx.grantInteractive(current);
    return "written";
  });
}

/** The stored grant is not the one the caller read, or there is none any more. Nothing was written. */
export class StoredGrantChanged extends Error {}

/** A caller that decided on a row it read earlier passes that row as `expected`, or `null` when it read none. The
 *  write then replaces only exactly that row, grant time included, so it can't undo a revoke, a new start or a
 *  narrower grant in between. It compares what is stored, not its history: a row written again with the same fields in
 *  the same millisecond is the same row. Left out or `undefined`, nothing is expected and the write is unconditional. */
function assertStoredGrant(dir: string, kind: ActorKind, row: Pick<ActorRow, "owner" | "actor">, expected: ActorRow | null | undefined,
  stored = expected === undefined ? undefined : findIn(dir, kind, row.owner, row.actor)): void {
  if (expected === undefined) return;
  // The fields as the file holds them: none that is undefined, and not the kind, which is the directory.
  const fields = ({ kind: _kind, ...read }: ActorRow & { kind?: ActorKind }) => canonicalJson(JSON.parse(JSON.stringify(read)));
  const same = stored === undefined || expected === null
    ? stored === undefined && expected === null
    : ((expected as { kind?: ActorKind }).kind ?? kind) === kind && fields(stored) === fields(expected);
  if (!same)
    throw new StoredGrantChanged(`the grant of ${row.owner}.${row.actor} is no longer the one this change was made for, so nothing was written; read it again`);
}

function rawGrantInteractive(dir: string, row: ActorGrantInput): ActorRow {
  assertRowInputs(row);
  assertNotChatAlias(dir, row.owner, row.actor, "grantActor");
  if (sessionTransferOf(row.actor) !== undefined) throw new Error(`grantActor: "${row.actor}" is a name of a session transfer, which only the space's host gives out; pick another actor name`);
  if (Object.hasOwn(row, "startChain")) throw new Error("grantActor: an interactive grant cannot carry a startChain");
  if (row.tokenHash !== undefined)
    throw new Error("grantActor: an interactive grant cannot carry an agent token hash - managed-agent rows are written by the spawn path only");
  if (row.custody !== undefined)
    throw new Error("grantActor: an interactive grant cannot carry managed custody - only a managed-agent row records who holds its lifecycle");
  const managedRefusal = () =>
    new Error(`actor "${row.actor}" is a managed agent - its grant is owned by the spawn lifecycle (respawn rewrites it, despawn revokes it); pick another actor name for an interactive grant`);
  if (findIn(dir, "managed-agent", row.owner, row.actor)) throw managedRefusal();
  // Every row carries a lifecycle UID (SPEC 13.1): the callout mints the agent's lifecycle-keyed
  // grant names from it and refuses rows without one. An interactive (operator-authored) grant IS
  // its lifecycle, so the writer mints one here when the caller did not; a re-grant (upsert)
  // rotates it like the managed space does — an interactive session pre-creates no durables, so
  // rotation orphans nothing.
  const full: ActorRow = { ...row, lifecycleUid: row.lifecycleUid ?? mintLifecycleUid(), grantedAt: new Date().toISOString() };
  writeRow(dir, "interactive", full);
  // Post-write compensation for the check-then-write race (an operator grant racing a spawn for
  // the same name): if the OTHER space's row appeared meanwhile, remove the just-written row and
  // refuse — at most one row survives, without a cross-process lock protocol. The unified connect
  // read's duplicate deny stays the backstop for a crash landing exactly between these two lines.
  if (findIn(dir, "managed-agent", row.owner, row.actor)) {
    revokeIn(dir, "interactive", row.owner, row.actor);
    throw managedRefusal();
  }
  return full;
}

export class SpawnerGrantRefusal extends Error {}

/** Delegation attenuation — the ENVELOPE rule: everything under an owner stays within the
 *  spawner's own grant. A spawn-scoped actor can delegate only a SUBSET of what it holds — channel
 *  ACLs by NATS-pattern containment ({@link patternInAllow}), capability scope by set inclusion —
 *  never more; a spawner whose row carries `admin` is the operator authority and is exempt, and a
 *  row with NO parent is an operator/roster boot (the operator is the authority). Enforced at BOTH
 *  managed-row boundaries: authorship ({@link grantManagedActor}) and every agent bearer exchange
 *  ({@link ledgerAuthorizeAgentExchange}) — so narrowing or revoking a spawner bites its agents at
 *  their next refresh (≤ {@link AGENT_BEARER_TTL_SEC}s), instead of leaving them orphaned. */
export function assertWithinSpawnerGrant(
  dir: string,
  row: Pick<ActorRow, "owner" | "actor" | "scope" | "allowSubscribe" | "allowPublish" | "parent" | "role">,
  boundary: "spawn" | "exchange",
  pluginChannelsEnabled = false,
  observeParent?: (row: ActorRow) => void,
): void {
  const starters: (ActorRow & { kind: ActorKind })[] = [];
  assertSpawnerChain(dir, row, boundary, pluginChannelsEnabled, (parent) => {
    observeParent?.(parent);
    starters.push(parent);
  });
  // The chain's own refusals name the grant to repair, so they come before the restrictions recorded for its starters.
  if (boundary === "spawn")
    for (const [index, parent] of starters.entries())
      assertWithinLiveStarterGrant(dir, row, parent, `${parent.owner}.${parent.actor}`, index > 0, pluginChannelsEnabled);
}

function assertSpawnerChain(
  dir: string,
  row: Parameters<typeof assertWithinSpawnerGrant>[1],
  boundary: "spawn" | "exchange",
  pluginChannelsEnabled: boolean,
  observeParent: (row: ActorRow & { kind: ActorKind }) => void,
): void {
  // Walk the WHOLE delegation chain, not just the immediate link: per-link containment composes
  // transitively (child ⊆ parent at every hop ⇒ leaf ⊆ root), and every link must still EXIST — a
  // single-hop check would let grandchildren outlive a revoked root (their immediate parent row
  // survives the root's deletion) and let a revoked root's still-live child keep minting. The walk
  // stops at an authority root: an admin-scoped ancestor or a parentless (operator/roster) row.
  // `seen` is the cycle guard — legitimate upserts can close a parent loop (re-parent a root under
  // its own descendant), which must deny, not spin.
  const leaf = row.actor;
  let child = row;
  const seen = new Set<string>([`${row.owner}.${row.actor}`]);
  while (child.parent) {
    const parentKey = child.parent;
    const childKey = `${child.owner}.${child.actor}`;
    const deep = child !== row;
    if (seen.has(parentKey))
      throw new SpawnerGrantRefusal(
        `agent "${leaf}": its delegation chain contains a cycle at "${parentKey}" - a broken ledger denies; repair the parent links (\`cotal actor list\`)`,
      );
    seen.add(parentKey);
    const dot = parentKey.indexOf(".");
    const pOwner = parentKey.slice(0, dot);
    const pActor = parentKey.slice(dot + 1);
    const parent = findActorUnified(dir, pOwner, pActor);
    if (!parent)
      throw new SpawnerGrantRefusal(
        boundary === "spawn"
          ? `spawner "${parentKey}"${deep ? ` (an ancestor of "${leaf}")` : ""} has no grant in this space - delegation flows from a granted spawner chain, so grant "${pActor}" under owner "${pOwner}" first, carrying "spawn" in its --scope. NO ready-to-run line is printed for it, deliberately: the row does not exist, so there is nothing to copy its read and post sets from, and any \`cotal actor grant\` short of all three flags widens the spawner on paste. Choose --allow-subscribe and --allow-publish yourself, because a flag left off is the WIDE default (\`>\` read, \`>\` post), and a spawner's own ACL is the ceiling every agent spawned under it is attenuated against`
          : `agent "${leaf}": spawner "${parentKey}"${deep ? ` (an ancestor)` : ""} is no longer granted. Renewal requires that spawner's grant.`,
      );
    observeParent(parent);
    const admin = parent.scope.includes("admin");
    if (admin && !pluginChannelsEnabled) return;
    if (!admin && child.owner !== pOwner)
      throw new SpawnerGrantRefusal(
        `agent "${childKey}" cannot be delegated by spawner "${parentKey}" of a different owner - cross-owner spawns are operator (admin) launches only`,
      );
    // A spawner whose recorded parent link does not verify is issued its scope without `tags`, so it cannot hand `tags` to a new child either.
    if (boundary === "spawn" && !deep && !admin && child.scope.includes(TAGS_CAPABILITY) && parent.scope.includes(TAGS_CAPABILITY) &&
        !edgeVerifies((owner, actor) => findActorUnified(dir, owner, actor), dir, parent, pluginChannelsEnabled))
      throw new SpawnerGrantRefusal(
        `agent "${leaf}" would exceed its spawner's grant - spawner "${parentKey}" no longer holds "${TAGS_CAPABILITY}" because its recorded parent link no longer verifies; spawn the agent without "${TAGS_CAPABILITY}"`,
      );
    const { overScope, overSub, overPub, needRole } = overreachOf(parent, child, pluginChannelsEnabled);
    if (overScope.length || overSub.length || overPub.length || needRole) {
      const wrongs = describeOverreach({ overScope, overSub, overPub, needRole }, parent, child.role);
      const widen = widenGrantCommand(pOwner, pActor, parent, [...overScope, ...(needRole ? [needRole] : [])], overSub, overPub);
      const who = deep ? `agent "${leaf}": its ancestor "${childKey}"` : `agent "${leaf}"`;
      throw new SpawnerGrantRefusal(
        (boundary === "spawn"
          ? `${who} would exceed its spawner's grant - delegation only narrows: `
          : `${who} exceeds its spawner's CURRENT grant (narrowed since spawn): `) +
          wrongs.join("; ") +
          ` - the mesh operator widens the spawner with \`${widen}\`` +
          (boundary === "spawn" ? ", then respawn" : ", or respawn within it"),
      );
    }
    if (admin) return;
    child = parent;
  }
}

function assertWithinLiveStarterGrant(dir: string, row: Parameters<typeof assertWithinSpawnerGrant>[1], parent: ActorRow & { kind: ActorKind },
  parentKey: string, deep: boolean, enabled: boolean): void {
  const rights = inheritedRestrictions(dir, undefined, parent, (owner, actor) => findActorUnified(dir, owner, actor));
  if (!deep && grantCovers({ rights }, { kind: "capability", capability: "spawn" }))
    throw new SpawnerGrantRefusal(`agent "${row.actor}" cannot start because its starter "${parentKey}" has a spawn restriction`);
  const bounded = narrowedStandingGrant(row, rights, enabled);
  if (bounded.scope.length === row.scope.length && bounded.allowSubscribe.length === row.allowSubscribe.length && bounded.allowPublish.length === row.allowPublish.length) return;
  const remaining = narrowedStandingGrant(parent, rights, enabled);
  const withheld = describeOverreach({
    overScope: [...new Set(row.scope.filter(token => !bounded.scope.includes(token)))],
    overSub: row.allowSubscribe.filter(channel => !bounded.allowSubscribe.includes(channel)),
    overPub: row.allowPublish.filter(channel => !bounded.allowPublish.includes(channel)),
  }, remaining, row.role);
  throw new SpawnerGrantRefusal(`agent "${row.actor}" would receive a right withheld from its starter "${parentKey}": ${withheld.join("; ")}`);
}

/** What a child's grant asks for beyond its spawner's, part by part: the per-link envelope rule. */
function overreachOf(
  parent: { owner: string; actor: string; scope: readonly string[]; allowSubscribe: readonly string[]; allowPublish: readonly string[] },
  child: Pick<ActorRow, "owner" | "actor" | "scope" | "allowSubscribe" | "allowPublish" | "role">,
  pluginChannelsEnabled = false,
): { overScope: string[]; overSub: string[]; overPub: string[]; needRole?: string } {
  // `run` carries the whole spawn set, so a run holder hands on `spawn` too (the token rule core
  // shares with the static bound). The vocabulary stays open: any token the parent lists is within.
  const admin = parent.scope.includes("admin");
  const overScope = admin ? [] : child.scope.filter((s) => !capabilityWithin(parent.scope, s));
  const exceeds = (allow: readonly string[], ch: string) =>
    !(admin && patternInAllow([">"], ch, pluginChannelsEnabled)) && !patternInAllow([...allow], ch, pluginChannelsEnabled);
  const overSub = child.allowSubscribe.filter((ch) => exceeds(parent.allowSubscribe, ch));
  // A spawner that may post its own events may hand each child that child's own event channel
  // and no other. The channel names the child, so it reaches nothing the spawner holds, and the
  // walk still checks the spawner's own event channel against its parent up to the root.
  const ownEvents = patternInAllow([...parent.allowPublish], eventChannel({ owner: parent.owner, actor: parent.actor }), pluginChannelsEnabled) ? eventChannel(child) : undefined;
  const overPub = child.allowPublish.filter((ch) => ch !== ownEvents && exceeds(parent.allowPublish, ch));
  // A role is RECEIVE reach (bind/consume the shared `svc_<role>` task queue), so it is a
  // delegated capability like any other: the spawner's scope must carry `role:<r>` to hand it
  // down. Rides the scope list — no extra row field, and scope's own per-link inclusion makes
  // role delegation transitive for free.
  const needRole = !admin && child.role && !parent.scope.includes(`role:${child.role}`) ? `role:${child.role}` : undefined;
  return { overScope, overSub, overPub, ...(needRole !== undefined ? { needRole } : {}) };
}

function describeOverreach(
  o: ReturnType<typeof overreachOf>,
  parent: { scope: readonly string[]; allowSubscribe: readonly string[]; allowPublish: readonly string[] },
  role: string | undefined,
): string[] {
  return [
    o.overScope.length ? `scope [${o.overScope.join(", ")}] beyond [${parent.scope.join(", ") || "none"}]` : "",
    o.overSub.length ? `read [${o.overSub.join(", ")}] beyond [${parent.allowSubscribe.join(", ") || "none"}]` : "",
    o.overPub.length ? `post [${o.overPub.join(", ")}] beyond [${parent.allowPublish.join(", ") || "none"}]` : "",
    o.needRole ? `role "${role}" beyond scope [${parent.scope.join(", ") || "none"}] (a role is delegated with the \`${o.needRole}\` capability)` : "",
  ].filter(Boolean);
}

/** A hosted run's spawn (SPEC 14.8): the helper's grant must sit within what the run's starter held
 *  when the run was admitted, the delegation its admission recorded. This is checked beside the
 *  chain walk over the starter's current row, so the helper is within both. An admin starter is
 *  exempt, as the walk exempts an admin spawner. */
export function assertWithinRunDelegation(
  runId: string,
  starter: { owner: string; actor: string },
  delegation: RunDelegation,
  child: Pick<ActorRow, "owner" | "actor" | "scope" | "allowSubscribe" | "allowPublish" | "role">,
  pluginChannelsEnabled = false,
): void {
  if (!pluginChannelsEnabled && delegation.scope.includes("admin")) return;
  const o = overreachOf({ ...starter, ...delegation }, child, pluginChannelsEnabled);
  if (!o.overScope.length && !o.overSub.length && !o.overPub.length && !o.needRole) return;
  throw new SpawnerGrantRefusal(
    `agent "${child.actor}" would exceed what run ${runId}'s starter "${starter.owner}.${starter.actor}" held when the run was admitted - a run hands on only that: ` +
      describeOverreach(o, delegation, child.role).join("; ") +
      " - start the run from a caller that holds these, or spawn the helper without them",
  );
}

/** A run enrolls a further helper only while its starter may start an agent itself, by the starter's current row
 *  (SPEC 14.8). A starter that has no row is left to the chain walk, which refuses it with its own reason. */
export function assertRunStarterMayStart(dir: string, { runId, starter }: { runId: string; starter: { owner: string; actor: string } }): void {
  const scope = findActorUnified(dir, starter.owner, starter.actor)?.scope;
  if (scope === undefined || scope.includes("admin") || capabilityWithin(scope, "spawn")) return;
  throw new SpawnerGrantRefusal(`run ${runId}'s starter "${starter.owner}.${starter.actor}" may not start agents now, so this start is refused - its scope [${scope.join(", ") || "none"}] holds none of \`spawn\`, \`run\` and \`admin\``);
}

/** The managed-row input: every grant field plus the REQUIRED secret hash and custody. */
type ManagedGrantInput = Omit<ActorGrantInput, "custody"> & { tokenHash: string; custody: ManagedGrantCustody };

/** Author a MANAGED-AGENT row (spawn path only): the same upsert semantics, in the managed space,
 *  with the secret hash and custody REQUIRED — and never shadowing an interactive row. Takes the
 *  managed-grant lock for this one write; a caller that must decide on a read first uses
 *  {@link withManagedGrantTransaction} instead. A strict reduction pinned to the current row and
 *  lifecycle uses the take-away-only writer. An ordinary edit that adds and removes rights
 *  checks the whole proposed row against the starter before writing. Adding an explicit `spawn`
 *  under `admin` or `run` rechecks admission because `spawn` uses distinct owner-mode grants. */
export function grantManagedActor(dir: string, row: ManagedGrantInput, pluginChannelsEnabled = false, expected?: ActorRow | null): ActorRow {
  return withManagedGrantTransaction(dir, (tx) => {
    if (expected && row.lifecycleUid && row.lifecycleUid === expected.lifecycleUid && row.parent === expected.parent) {
      const current = expectedManagedGrant(dir, { ...row, lifecycleUid: row.lifecycleUid }, expected);
      if (current.eventPayloads === false && row.eventPayloads === undefined) row = { ...row, eventPayloads: false };
      const cut = pinnedGrantCut(current, row, pluginChannelsEnabled);
      if (cut) return writeManagedRestriction(dir, current, cut);
    } else assertStoredGrant(dir, "managed-agent", row, expected);
    if (expected && expected.lifecycleUid === row.lifecycleUid && expected.originalDelegation === undefined) row = withoutEchoes(row, expected);
    return tx.grantManaged(row, pluginChannelsEnabled);
  });
}

/** An ordinary row spread back in can echo its authority fields after the expected row has matched. Any other value stays and refuses. */
function withoutEchoes(row: ManagedGrantInput, expected: ActorRow): ManagedGrantInput {
  const echoed = new Set(["restrictionRevision", "agentUid", "linkOperationId"]
    .filter(field => Reflect.get(expected, field) !== undefined && Reflect.get(row, field) === Reflect.get(expected, field)));
  return Object.fromEntries(Object.entries(row).filter(([field]) => !echoed.has(field))) as ManagedGrantInput;
}

/** Classify a same-occurrence pinned replacement. Changes to admission fields stay on the upsert path. */
function pinnedGrantCut(current: ActorRow, input: ManagedGrantInput, pluginChannelsEnabled: boolean): ActorRow | undefined {
  const { scope, allowSubscribe, allowPublish, eventPayloads, role, ...identity } = input;
  const { scope: _scope, allowSubscribe: _sub, allowPublish: _pub, eventPayloads: _events, role: _role,
    grantedAt, startChain, originalDelegation, restrictionRevision, agentUid, linkOperationId, ...heldIdentity } = current;
  // A full row spread back in may carry authority fields; they must equal the stored values.
  const metadata = { grantedAt, startChain, originalDelegation, restrictionRevision, agentUid, linkOperationId, kind: "managed-agent" };
  for (const [field, value] of Object.entries(metadata)) if (Object.hasOwn(identity, field)) Object.assign(heldIdentity, { [field]: value });
  if (canonicalJson(JSON.parse(JSON.stringify(identity))) !== canonicalJson(JSON.parse(JSON.stringify(heldIdentity)))) return undefined;
  const next = { ...current, scope, allowSubscribe, allowPublish, eventPayloads, role };
  assertGrantRowAsRead(current);
  assertGrantRowAsRead(next);
  if (next.eventPayloads !== undefined && next.eventPayloads !== false)
    throw new EpEnvelopeError("bad-request", "An event payload restriction must be false.");
  if (next.scope.includes("agent-skills")) throw new Error("The agent-skills scope is only for a signed-in person.");
  if (!grantCutWithin(current, next, pluginChannelsEnabled)) return undefined;
  // Mode-dependent cuts still go through admission; enabling split rails can change their reach.
  if (grantCutWithin(next, current, pluginChannelsEnabled) || !grantCutWithin(current, next)) return undefined;
  assertManagedRestriction(current, next);
  if (role === undefined) delete next.role;
  if (eventPayloads === undefined) delete next.eventPayloads;
  return next;
}

/** The chain this write records. The authority computes it from the starter's row read under the
 *  lock; a caller never chooses it, and a chain it carries (a row spread back in) must equal it. A
 *  write at the lifecycle already recorded keeps that row's chain, and one that would change it is refused. */
function admittedStartChain(dir: string, row: ManagedGrantInput, held: ActorRow | undefined): StartEntry[] | undefined {
  const computed = recordedStartChain(row.parent, (owner, actor) => findActorUnified(dir, owner, actor));
  const recorded = held?.startChain;
  if (recorded !== undefined && !sameStartChain(recorded, computed))
    throw new Error(`grantManagedActor: actor "${row.actor}" at this lifecycle records startChain [${recorded.map((entry) => `${entry.kind}:${entry.id}`).join(", ")}], which a write never changes`);
  const chain = held ? recorded : computed;
  const supplied: unknown = Reflect.get(row, "startChain");
  if (Object.hasOwn(row, "startChain") && !(Array.isArray(supplied) && sameStartChain(supplied, chain)))
    throw new Error("grantManagedActor: startChain is recorded by the authority at admission and a caller never supplies one");
  return chain;
}

function rawGrantManaged(dir: string, row: ManagedGrantInput, pluginChannelsEnabled: boolean, originalDelegation?: ManagedParentEdge): ActorRow {
  assertRowInputs(row);
  if (row.scope.includes("agent-skills")) throw new Error("The agent-skills scope is only for a signed-in person.");
  assertNotChatAlias(dir, row.owner, row.actor, "grantManagedActor");
  const transfer = sessionTransferOf(row.actor), recorded = row.sessionTransfer;
  if (transfer?.transfer !== recorded?.transfer || transfer?.side !== recorded?.side ||
      (transfer !== undefined && (row.custody?.kind !== "remote-manager" || !isSessionTransferGrant(transfer.side, row))))
    throw new Error(`grantManagedActor: "${row.actor}" is a name of a session transfer, which only the space's host gives out; pick another name`);
  if (!/^[0-9a-f]{64}$/.test(row.tokenHash))
    throw new Error("grantManagedActor: tokenHash must be a sha256 hex digest");
  // Custody is checked at runtime as well as by type: an untyped caller must not write a managed
  // row that cannot say who holds its lifecycle.
  assertManagedGrantCustody(row.custody);
  assertWithinSpawnerGrant(dir, row, "spawn", pluginChannelsEnabled);
  const shadowRefusal = () =>
    new Error(`actor "${row.actor}" already has an interactive grant - a managed agent cannot shadow it; revoke it first (\`cotal actor revoke ${row.actor}\`) or spawn under another name`);
  if (findIn(dir, "interactive", row.owner, row.actor)) throw shadowRefusal();
  const pin = managedRowAuthorityPin(dir, row.owner, row.actor);
  if (pin === "delegation")
    throw new Error("cannot replace a managed grant with immutable delegation");
  // The managed space REFUSES an absent lifecycle uid: the uid is the coordinate the spawn path
  // provisioned broker durables under and stamps into the bearer, so a server-minted one would
  // name a lifecycle nobody runs. Only the interactive grantActor mints its own.
  if (row.lifecycleUid === undefined || row.lifecycleUid === "")
    throw new Error("grantManagedActor: a managed grant must carry the lifecycle uid the spawn path provisioned under; the ledger never mints one");
  if (originalDelegation !== undefined) {
    if (existsSync(rowPath(dir, "managed-agent", row.owner, row.actor)) || row.custody.kind !== "remote-manager")
      throw new Error("original delegation requires a fresh hosted managed grant");
    assertManagedParentEdge(originalDelegation, row);
  }
  let held: ActorRow | undefined;
  try { held = findIn(dir, "managed-agent", row.owner, row.actor); }
  catch (error) { if (pin === "linked") throw error; /* An explicit upsert can repair an unreadable ordinary row, never one with a permanent agent ID. */ }
  const sameLifecycle = held?.lifecycleUid === row.lifecycleUid ? held : undefined;
  const startChain = admittedStartChain(dir, row, sameLifecycle);
  const revision = sameLifecycle?.restrictionRevision;
  const full: ActorRow = { ...row, lifecycleUid: row.lifecycleUid, custody: row.custody, grantedAt: new Date().toISOString(),
    ...(originalDelegation !== undefined ? { originalDelegation } : {}), ...(startChain !== undefined ? { startChain } : {}),
    ...(revision !== undefined ? { restrictionRevision: nextGrantRevision(revision) } : {}),
    // The ID stays with its lifecycle. Another lifecycle under this name is a new agent.
    ...(sameLifecycle?.agentUid !== undefined ? { agentUid: sameLifecycle.agentUid, linkOperationId: sameLifecycle.linkOperationId } : {}) };
  writeRow(dir, "managed-agent", full);
  // Symmetric post-write compensation (see grantActor) — at most one surviving row per principal.
  if (findIn(dir, "interactive", row.owner, row.actor)) {
    revokeIn(dir, "managed-agent", row.owner, row.actor, false);
    throw shadowRefusal();
  }
  return full;
}

type AttestedGrantTarget = { owner: string; actor: string; lifecycleUid: string };
type AttestedChannelRestoration = Pick<AttestedGrantRestriction, "allowSubscribe" | "allowPublish">;

/** Take rights away from an exact managed grant without re-authorizing its launch. The host authorizes the edit. */
export function narrowManagedActor(dir: string, target: AttestedGrantTarget, expected: ActorRow, restriction: AttestedGrantRestriction): ActorRow {
  return withManagedGrantTransaction(dir, () => {
    assertAttestedRestriction(restriction);
    const row = expectedManagedGrant(dir, target, expected);
    const next = restrictAttestedGrant(row, restriction);
    assertManagedRestriction(row, next);
    return writeManagedRestriction(dir, row, next);
  });
}

/** Persist a take-away-only restriction on the expected attested lifecycle. The caller must
 *  authorize the edit. The returned row describes stored authority, not broker eviction. */
export function narrowAttestedManagedChild(dir: string, target: AttestedGrantTarget, expected: ActorRow, restriction: AttestedGrantRestriction): ActorRow {
  return withManagedGrantTransaction(dir, tx => tx.narrowAttestedManagedChild(target, expected, restriction));
}

function rawNarrowAttestedManagedChild(dir: string, target: AttestedGrantTarget, expected: ActorRow, restriction: AttestedGrantRestriction): ActorRow {
  assertAttestedRestriction(restriction);
  const { row } = expectedAttestedGrant(dir, target, expected);
  const next = restrictAttestedGrant(row, restriction);
  assertManagedRestriction(row, next);
  return writeManagedRestriction(dir, row, next);
}

function assertManagedRestriction(row: ActorRow, next: ActorRow): void {
  assertGrantRowAsRead(row);
  assertGrantRowAsRead(next);
  const removedRoleScope = next.role !== undefined && row.scope.includes(`role:${next.role}`) && !next.scope.includes(`role:${next.role}`);
  if (!grantCutWithin(row, next) || removedRoleScope)
    throw new EpEnvelopeError("permission-denied", "A managed grant restriction must stay within the current grant and role scope.");
}

/** Restore channels within the original admission and current starter authority. This can neither
 *  restore a capability nor repair a broken starter link. The trusted caller authorizes the edit. */
export function restoreAttestedManagedChannels(dir: string, target: AttestedGrantTarget, expected: ActorRow, channels: AttestedChannelRestoration, pluginChannelsEnabled: boolean): ActorRow {
  return withManagedGrantTransaction(dir, tx => tx.restoreAttestedManagedChannels(target, expected, channels, pluginChannelsEnabled));
}

function rawRestoreAttestedManagedChannels(dir: string, target: AttestedGrantTarget, expected: ActorRow, channels: AttestedChannelRestoration, pluginChannelsEnabled: boolean): ActorRow {
  if (typeof pluginChannelsEnabled !== "boolean")
    throw new EpEnvelopeError("bad-request", "An attested channel restoration requires the space's current plugin channel mode.");
  if (!channels || typeof channels !== "object" || Array.isArray(channels) ||
      Reflect.ownKeys(channels).some(field => field !== "allowSubscribe" && field !== "allowPublish"))
    throw new EpEnvelopeError("bad-request", "An attested channel restoration can name only channel lists.");
  const ownChannels = {
    ...(Object.hasOwn(channels, "allowSubscribe") ? { allowSubscribe: channels.allowSubscribe } : {}),
    ...(Object.hasOwn(channels, "allowPublish") ? { allowPublish: channels.allowPublish } : {}),
  };
  assertAttestedRestriction(ownChannels);
  const { row, edge } = expectedAttestedGrant(dir, target, expected);
  if (row.restrictionRevision === undefined)
    throw new EpEnvelopeError("failed-precondition", "The attested agent has no stored restriction to restore.");
  const next = restrictAttestedGrant(row, ownChannels);
  assertGrantRowAsRead(next);
  if (!attestedGrantWithin(next, row) || !attestedGrantWithin(edge.ceiling, next))
    throw new EpEnvelopeError("permission-denied", "Restored channels must keep the current grant and stay within the original ceiling.");
  assertManagedParentContinuity((owner, actor) => owner === target.owner && actor === target.actor
    ? { ...next, kind: "managed-agent" } : findActorUnified(dir, owner, actor),
  edge.space, edge, pluginChannelsEnabled, assertWithinRunDelegation, dir);
  return writeManagedRestriction(dir, row, next);
}

function expectedManagedGrant(dir: string, target: AttestedGrantTarget, expected: ActorRow): ActorRow {
  const lifecycleUid = assertLifecycleToken(target.lifecycleUid);
  if (!expected || expected.owner !== target.owner || expected.actor !== target.actor || expected.lifecycleUid !== lifecycleUid)
    throw new StoredGrantChanged("The expected grant does not name this agent lifecycle.");
  const current = findActorUnified(dir, target.owner, target.actor);
  if (current?.kind !== "managed-agent" || current.lifecycleUid !== lifecycleUid)
    throw new StoredGrantChanged("The target is not the held managed agent lifecycle.");
  assertStoredGrant(dir, "managed-agent", target, expected, current);
  const { kind: _kind, ...row } = current;
  return row;
}

function expectedAttestedGrant(dir: string, target: AttestedGrantTarget, expected: ActorRow): { row: ActorRow; edge: ManagedParentEdge } {
  const row = expectedManagedGrant(dir, target, expected);
  if (!row.originalDelegation) throw new StoredGrantChanged("The target is not the held attested agent lifecycle.");
  return { row, edge: row.originalDelegation };
}

function writeManagedRestriction(dir: string, row: ActorRow, next: ActorRow): ActorRow {
  return replaceManagedRow(dir, row, next, () => { next.restrictionRevision = nextGrantRevision(row.restrictionRevision ?? 0); });
}

/** Record the permanent agent ID the authority linked to this exact lifecycle. */
function rawRecordAgentId(dir: string, target: AttestedGrantTarget, link: { agentUid: string; linkOperationId: string }): ActorRow {
  const row = findIn(dir, "managed-agent", target.owner, target.actor);
  if (row === undefined || row.lifecycleUid !== target.lifecycleUid || (row.agentUid !== undefined && row.agentUid !== link.agentUid))
    throw new StoredGrantChanged(`the grant of ${target.owner}.${target.actor} changed while its permanent agent ID was linked, so nothing was written; sign in again`);
  return replaceManagedRow(dir, row, { ...row, agentUid: link.agentUid, linkOperationId: link.linkOperationId });
}

/** Replace a managed row in place. It stays the same lifecycle and the same grant occurrence. */
function replaceManagedRow(dir: string, row: ActorRow, next: ActorRow, advance?: () => void): ActorRow {
  const { owner, actor, lifecycleUid, originalDelegation: edge } = row;
  const caller = { owner, actor, uid: assertLifecycleToken(lifecycleUid!) };
  const pin = captureGrantOccurrence(dir, caller);
  if (edge && pin?.grantOccurrence !== edge.grantOccurrence)
    throw new EpEnvelopeError("failed-precondition", "The attested agent's original grant occurrence cannot be confirmed.");
  if (canonicalJson(next) === canonicalJson(row)) return row;
  advance?.();
  const file = rowPath(dir, "managed-agent", owner, actor);
  const ver = edge && next.restrictionRevision !== undefined ? RESTRICTED_LEDGER_VER : next.agentUid !== undefined ? LINKED_LEDGER_VER : LEDGER_VER;
  writeSecretFileAtomic(file, JSON.stringify({ ...next, ver } satisfies RowFile, null, 2));
  if (pin) recordGrantOccurrence(dir, pin, file);
  if (pin && captureGrantOccurrence(dir, caller)?.grantOccurrence !== pin.grantOccurrence)
    throw new EpEnvelopeError("unavailable", "The grant change is stored, but the original grant occurrence could not be confirmed.");
  return next;
}

function nextGrantRevision(revision: number): number {
  const next = revision + 1;
  if (!Number.isSafeInteger(next)) throw new EpEnvelopeError("resource-exhausted", "The grant revision cannot advance.");
  return next;
}

/** Revoke a row in one space. Returns false when there was nothing to revoke. NOTE: this stops NEW
 *  bearer mints and NEW connects immediately (both boundaries read fresh); an ALREADY-LIVE
 *  connection dies at its bearer-bound JWT expiry — live eviction is the D5 lever, not the ledger's. */
export function revokeActor(dir: string, owner: string, actor: string): boolean {
  return withManagedGrantTransaction(dir, (tx) => tx.revokeInteractive(owner, actor));
}

export function revokeManagedActor(dir: string, owner: string, actor: string): boolean {
  return withManagedGrantTransaction(dir, (tx) => tx.revokeManaged(owner, actor));
}

/** The outcome of a custody-pinned revoke. Only `revoked` removed a row. */
type ManagedRevokeIfResult = "revoked" | "absent" | "superseded" | "custody-mismatch";

/** Revoke a managed row only while it still names BOTH `lifecycleUid` and exactly `custody`, read
 *  under the managed-grant lock. A row at another uid is a successor (`superseded`); a row at the
 *  same uid with another custody, or with none, is not this caller's (`custody-mismatch`). */
export function revokeManagedActorIf(dir: string, owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }): ManagedRevokeIfResult {
  return withManagedGrantTransaction(dir, (tx) => tx.revokeManagedIf(owner, actor, expected));
}

/** Undo a managed row written by an uncompleted enrollment without writing a revoke tombstone.
 *  Pinned to the exact lifecycle UID and custody the failed attempt wrote. */
export function rollbackManagedActorIf(dir: string, owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }): ManagedRevokeIfResult {
  return withManagedGrantTransaction(dir, (tx) => tx.rollbackManagedIf(owner, actor, expected));
}

function rawRevokeManagedAt(dir: string, owner: string, actor: string, lifecycleUid: string): boolean {
  if (findIn(dir, "managed-agent", owner, actor, true)?.lifecycleUid !== lifecycleUid) return false;
  return revokeIn(dir, "managed-agent", owner, actor);
}

function rawRevokeManagedIf(
  dir: string,
  owner: string,
  actor: string,
  expected: { lifecycleUid: string; custody: ManagedGrantCustody },
  writeTombstone = true,
): ManagedRevokeIfResult {
  assertManagedGrantCustody(expected.custody);
  const row = findIn(dir, "managed-agent", owner, actor, true);
  if (row === undefined) return "absent";
  if (row.lifecycleUid !== expected.lifecycleUid) return "superseded";
  if (row.custody === undefined || !sameManagedGrantCustody(row.custody, expected.custody)) return "custody-mismatch";
  return revokeIn(dir, "managed-agent", owner, actor, writeTombstone) ? "revoked" : "absent";
}

function revokeIn(dir: string, kind: ActorKind, owner: string, actor: string, writeTombstone = kind === "managed-agent"): boolean {
  const p = rowPath(dir, kind, owner, actor);
  if (!existsSync(p)) return false;
  if (kind === "managed-agent" && writeTombstone) {
    const row = findIn(dir, "managed-agent", owner, actor, true);
    if (row?.lifecycleUid) writeRevocationTombstone(dir, { owner, actor, lifecycleUid: row.lifecycleUid });
  }
  dropGrantRecords(dir, owner, actor);
  rmSync(p);
  return true;
}

// ---- the managed-grant transaction -------------------------------------------------------------

/** The file every grant-row writer serializes on, across processes. The path and label are the
 *  ones the provider used before this lock moved into the ledger. */
const MANAGED_GRANT_LOCK = "managed-grant.lock";

/** Hold the same lock as grant mutations for a synchronous read-only snapshot. */
export async function withCurrentGrantRead<T>(dir: string, body: (read: ManagedGrantTransaction["read"]) => T,
  options?: CurrentGrantReadOptions): Promise<T> {
  return withCurrentGrantLock(dir, () => body((owner, actor) => findActorUnified(dir, owner, actor)), options);
}

/** Use the grant lock for private records in the same directory. */
export async function withCurrentGrantLock<T>(dir: string, body: () => T,
  { deadline = Infinity, signal }: CurrentGrantReadOptions = {}): Promise<T> {
  const until = Math.min(deadline, performance.now() + 2_000);
  const checkBudget = () => {
    signal?.throwIfAborted();
    if (performance.now() >= until) throw new Error("current grant read exceeded its deadline");
  };
  checkBudget();
  if (!lstatSync(dir).isDirectory()) throw new Error("the grant state directory is unavailable");
  return withSynchronousLockAsync(join(dir, MANAGED_GRANT_LOCK), {
    label: "current grant read", waitMs: Math.max(0, Math.floor(until - performance.now())), pollMs: 20,
  }, () => {
    checkBudget();
    const result = body();
    checkBudget();
    return result;
  });
}

/** The ledger operations a transaction body may perform. Every one runs under the lock the
 *  transaction holds. The object is valid only while its body runs: once the body returns or
 *  throws, every method refuses. It cannot be constructed outside {@link withManagedGrantTransaction}. */
export interface ManagedGrantTransaction {
  /** The unified fresh read: interactive or managed row, or undefined. Same fail-closed rules as
   *  {@link findActorUnified}. */
  read(owner: string, actor: string): (ActorRow & { kind: ActorKind }) | undefined;
  grantManaged(row: ManagedGrantInput, pluginChannelsEnabled?: boolean, originalDelegation?: ManagedParentEdge): ActorRow;
  narrowAttestedManagedChild(target: AttestedGrantTarget, expected: ActorRow, restriction: AttestedGrantRestriction): ActorRow;
  restoreAttestedManagedChannels(target: AttestedGrantTarget, expected: ActorRow, channels: AttestedChannelRestoration, pluginChannelsEnabled: boolean): ActorRow;
  recordAgentId(target: AttestedGrantTarget, link: { agentUid: string; linkOperationId: string }): ActorRow;
  grantInteractive(row: ActorGrantInput): ActorRow;
  /** Set an interactive row's display label and keep every other field, its lifecycle UID and grant
   *  time included. The label is outside the authorization digest, so a bearer issued under the row
   *  stays valid. Undefined when the owner has no interactive row for the actor. */
  relabelInteractive(owner: string, actor: string, label: string): ActorRow | undefined;
  revokeInteractive(owner: string, actor: string): boolean;
  revokeManaged(owner: string, actor: string): boolean;
  revokeManagedAt(owner: string, actor: string, lifecycleUid: string): boolean;
  revokeManagedIf(owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }): ManagedRevokeIfResult;
  rollbackManagedIf(owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }): ManagedRevokeIfResult;
}

/** The ledger directories this process currently holds the lock for. It only REFUSES a second
 *  acquisition: nothing reads it to skip a lock, and it grants no reentry. */
const HELD_GRANT_LOCKS = new Set<string>();

/**
 * Run one synchronous read-decide-write over the actor ledger under the managed-grant lock,
 * taken exactly once. This is a CALLER CONTRACT, not a sandbox:
 *
 *  - The body MUST be synchronous: ledger reads, the decision, and ledger writes only. Async work
 *    (callout loading, broker provisioning, footprint removal) runs before or after it.
 *  - A body that returns a thenable is refused once it returns: the lock is released and the
 *    transaction is closed. That cannot undo or cancel anything the body already started, so it is
 *    a refusal, never a rollback.
 *  - A second transaction on the same `dir` from inside a body, in this process, throws instead of
 *    waiting on its own lock. There is no reentry and no "already locked" option.
 */
export function withManagedGrantTransaction<T>(dir: string, body: (tx: ManagedGrantTransaction) => T, waitMs?: number): T {
  const key = resolve(dir);
  if (HELD_GRANT_LOCKS.has(key))
    throw new Error(`managed-grant transaction: this process already holds the grant lock for ${key}; a transaction is never nested and the public grant/revoke wrappers are never called from inside one`);
  // The lock file lives in the ledger directory. Create that directory private first, so a
  // revoke-only transaction never leaves it at the process umask (`acquireLock` would mkdir it).
  mkSecretDir(dir);
  const claim = acquireLock(join(dir, MANAGED_GRANT_LOCK), { label: "managed grant mutation", waitMs });
  HELD_GRANT_LOCKS.add(key);
  let open = true;
  const live = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    if (!open) throw new Error("managed-grant transaction: this transaction has ended; its operations are no longer valid");
    return fn(...args);
  };
  const tx: ManagedGrantTransaction = Object.freeze({
    read: live((owner: string, actor: string) => findActorUnified(dir, owner, actor)),
    grantManaged: live((row: ManagedGrantInput, pluginChannelsEnabled: boolean = false, originalDelegation?: ManagedParentEdge) =>
      rawGrantManaged(dir, row, pluginChannelsEnabled, originalDelegation)),
    narrowAttestedManagedChild: live((target: AttestedGrantTarget, expected: ActorRow, restriction: AttestedGrantRestriction) =>
      rawNarrowAttestedManagedChild(dir, target, expected, restriction)),
    restoreAttestedManagedChannels: live((target: AttestedGrantTarget, expected: ActorRow, channels: AttestedChannelRestoration, pluginChannelsEnabled: boolean) =>
      rawRestoreAttestedManagedChannels(dir, target, expected, channels, pluginChannelsEnabled)),
    recordAgentId: live((target: AttestedGrantTarget, link: { agentUid: string; linkOperationId: string }) => rawRecordAgentId(dir, target, link)),
    grantInteractive: live((row: Omit<ActorRow, "grantedAt">) => rawGrantInteractive(dir, row)),
    relabelInteractive: live((owner: string, actor: string, label: string) => {
      const row = findIn(dir, "interactive", owner, actor);
      if (!row) return undefined;
      const relabeled: ActorRow = { ...row, label };
      writeRow(dir, "interactive", relabeled, true);
      return relabeled;
    }),
    revokeInteractive: live((owner: string, actor: string) => revokeIn(dir, "interactive", owner, actor)),
    revokeManaged: live((owner: string, actor: string) => revokeIn(dir, "managed-agent", owner, actor)),
    revokeManagedAt: live((owner: string, actor: string, lifecycleUid: string) => rawRevokeManagedAt(dir, owner, actor, lifecycleUid)),
    revokeManagedIf: live((owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }) => rawRevokeManagedIf(dir, owner, actor, expected)),
    rollbackManagedIf: live((owner: string, actor: string, expected: { lifecycleUid: string; custody: ManagedGrantCustody }) => rawRevokeManagedIf(dir, owner, actor, expected, false)),
  });
  try {
    const result = body(tx);
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function")
      throw new Error("managed-grant transaction: the body returned a promise; a transaction body is synchronous, and its lock was released without waiting for it");
    return result;
  } finally {
    open = false;
    HELD_GRANT_LOCKS.delete(key);
    claim.release();
  }
}

/** How a refused exchange opens when the signed-in human has no interactive grant for `actor`. The
 *  rest of that refusal is the operator's grant command. A client with no ledger for the space
 *  recognizes this opening, because exchange services send no structured refusal code. */
export function notGrantedReason(actor: string): string {
  return `actor "${actor}" is not granted for this user`;
}

/** The IdP bridge's `authorizeActor` hook (bearer-MINT boundary) — INTERACTIVE rows only, by
 *  construction. A name that exists only as a managed agent gets the exact managed-path answer
 *  (never "not granted", which would read as a permissions problem, and never a mint). */
export function ledgerAuthorizeGrant(dir: string): (owner: string, actor: string) => ActorGrant {
  return (owner, actor) => {
    // Reader isolation: a chat alias never exchanges as an interactive human bearer.
    if (chatSessionAliasPresent(dir, owner, actor))
      throw new Error(`actor "${actor}" is a chat session - it exchanges only through the chat bearer exchange with its holder proof, never as an interactive grant`);
    const row = findInteractiveActor(dir, owner, actor);
    if (!row) {
      if (findManagedActor(dir, owner, actor))
        throw new Error(`actor "${actor}" is a managed agent - it authenticates with its own spawn-time secret; interact with it via the mesh, or respawn it with \`cotal spawn\``);
      throw new Error(
        `${notGrantedReason(actor)} - the mesh operator lets them in with \`cotal actor grant ${actor} --owner ${owner} --full\` (or --sub <their IdP subject>, printed by their \`cotal login\`), which is the FULL grant: all channels, may spawn. For a narrow row, name --scope, --allow-subscribe and --allow-publish instead of --full`,
      );
    }
    // MINT-boundary lifecycle stamp (SPEC 13.1): EVERY minted bearer - view or not - carries the
    // row's current uid, so the connect boundary's exact-equality gate has a claim to check. A
    // row without one is a pre-cut grant and cannot mint (re-grant rotates one in); minting a
    // claimless bearer here would only defer the same refusal to every connect it attempts.
    if (!row.lifecycleUid)
      throw new Error(`actor "${actor}" has no lifecycleUid on its ledger row - re-grant it (bearers are lifecycle-bound from v0.4)`);
    // The ACLs ride along so a refusal ABOVE this layer can print the row's REAL current values
    // instead of a placeholder. A remedy that names a placeholder is a remedy whose shortest
    // successful recovery is to delete the flag, and a deleted flag is the wide default.
    return {
      scope: row.scope,
      allowSubscribe: row.allowSubscribe,
      allowPublish: row.allowPublish,
      ...(row.role ? { role: row.role } : {}),
      ...(row.label ? { label: row.label } : {}),
      ...(row.parent ? { parent: row.parent } : {}),
      lifecycleUid: row.lifecycleUid,
    };
  };
}

/** The callout's `authorizeActor` hook (CONNECT boundary): the row must still exist — in EITHER
 *  space (bearers from both exchange paths connect here) — and the bearer's `act.scope` must sit
 *  within the row's CURRENT scope — a bearer minted before a scope narrowing is refused at
 *  connect, not honored until expiry. A row whose recorded parent edge does not verify is held to the scope the exchange issues for it, so a bearer minted
 *  before the break does not keep the right the edge carried. A linked grant connects a bearer only while
 *  `links` reads that link as current, and never one that names another agent ID. */
export function ledgerAuthorizeConnect(dir: string, links: LinkReader, readRouting: () => Promise<{ enabled: boolean }> = async () => ({ enabled: false })): (t: ValidatedUserToken) => Promise<void> {
  return async (t) => {
    const row = findActorUnified(dir, t.owner, t.act.actor);
    if (!row) throw new Error(`actor "${t.act.actor}" is not (or no longer) granted for this owner`);
    const granted = new Set(exchangeScope(dir, row, row.originalDelegation !== undefined && (await readRouting()).enabled));
    for (const s of t.act.scope ?? [])
      if (!granted.has(s))
        throw new Error(`bearer scope "${s}" exceeds the actor's current grant - re-login to mint a fresh bearer`);
    // LIFECYCLE EQUALITY (SPEC 13.1, EVERY bearer - no view carve-out): the bearer must name the
    // CURRENT row's lifecycle uid EXACTLY. Row existence + scope alone would let a predecessor
    // incarnation's still-unexpired bearer connect after a same-alias respawn/re-grant and be
    // minted the SUCCESSOR's authority - for a non-view bearer that is the agent's exact
    // lifecycle-keyed broker grants (the resolver reads the current row); for a VIEW bearer it is
    // worse: the full ELEVATED profile (admin/purger/deployer), which never touches the resolver.
    // SPEC "every minted connection also carries its lifecycle UID" + "re-authorized against the
    // live grant ledger at every connect" covers views too. No missing-claim fallback: a
    // claimless bearer of either shape is a pre-cut or forged shape and is refused.
    if (t.act.lifecycleUid === undefined)
      throw new Error("bearer carries no lifecycle claim - re-exchange for a fresh bearer (lifecycle-bound from v0.4)");
    if (t.act.lifecycleUid !== row.lifecycleUid)
      throw new Error(`bearer lifecycle ${t.act.lifecycleUid} is not the actor's current incarnation - the alias was respawned; re-exchange for a fresh bearer`);
    await assertLinkedGrant(links, row, t);
  };
}

/** A grant that records a permanent agent ID admits its bearer only while the authority's own records name that ID as
 *  the lifecycle's current link. The bearer needs no ID of its own; one it names must be the grant's. */
async function assertLinkedGrant(links: LinkReader, row: ActorRow,
  t: { owner: string; act: Pick<ValidatedUserToken["act"], "actor" | "agentUid"> },
): Promise<void> {
  if (t.act.agentUid !== undefined && t.act.agentUid !== row.agentUid)
    throw new Error("callout: the bearer's permanent agent link is not its grant's");
  if (row.agentUid !== undefined)
    await assertLinkHolds(links, { owner: t.owner, actor: t.act.actor, lifecycleUid: row.lifecycleUid! }, row.agentUid);
}

/** The channel-ACL resolver over this ledger — the ONE resolver both the callout permission
 *  supplier uses today and the IdP bridge shares when it needs channel authority (gate 4's "shared
 *  by both"). Serves bearers from both spaces (unified read). A missing row throws (the callout
 *  turns it into a signed deny). */
export function ledgerAclResolver(dir: string, links: LinkReader): AclResolver {
  return async (t, pluginChannelsEnabled = false) => {
    const occurrence = t.act.lifecycleUid && captureGrantOccurrence(dir, { owner: t.owner, actor: t.act.actor, uid: t.act.lifecycleUid });
    const row = await readCurrentActorGrant(dir, links, t.act, t.owner, pluginChannelsEnabled);
    const { scope, allowSubscribe, allowPublish } = standingGrant(dir, row, pluginChannelsEnabled);
    // Issuance eligibility is separate from envelope containment, which exempts an admin parent.
    // Read the direct parent at this mint, never the bearer's audit link or a cached spawn grant.
    const parentHasRun = directParentHasRun(row, (owner, actor) => findActorUnified(dir, owner, actor));
    return {
      ...(row.kind === "managed-agent" ? eventReadAcl((owner, actor) => findActorUnified(dir, owner, actor), { ...row, allowSubscribe }) : { allowSubscribe }),
      allowPublish,
      ...(row.eventPayloads === false ? { eventPayloads: false as const } : {}),
      ...(row.role ? { role: row.role } : {}),
      lifecycleUid: row.lifecycleUid,
      // The CURRENT grant's capabilities, so the mint re-contains the bearer against the row
      // as of THIS read (the callout's fresh-row re-check), not only as of the connect gate.
      scope,
      ...(occurrence && captureGrantOccurrence(dir, { owner: t.owner, actor: t.act.actor, uid: row.lifecycleUid })?.grantOccurrence === occurrence.grantOccurrence
        ? { grantOccurrence: { ...occurrence, ceiling: {
          scope: scope.filter(token => t.act.scope?.includes(token)),
           allowSubscribe: [...allowSubscribe], allowPublish: [...allowPublish],
        } } } : {}),
      kind: row.kind,
      ...(row.sessionTransfer !== undefined ? { sessionTransfer: row.sessionTransfer } : {}),
      ...(row.kind === "managed-agent" ? { parentHasRun } : {}),
    };
  };
}

export function directParentHasRun(row: ActorRow & { kind: ActorKind }, read: ManagedGrantTransaction["read"]): boolean {
  const parent = row.kind === "managed-agent" && typeof row.parent === "string" ? parsePrincipalKey(row.parent) : null;
  return parent !== null && parent.owner === row.owner && parent.actor !== row.actor &&
    read(parent.owner, parent.actor)?.scope.includes("run") === true;
}

/** Read the same current grant and permanent link the callout uses to mint channel rights. */
export async function readCurrentActorGrant(dir: string, links: LinkReader,
  claim: Pick<ValidatedUserToken["act"], "actor" | "lifecycleUid" | "agentUid">, owner: string, pluginChannelsEnabled: boolean,
  observeParent?: (row: ActorRow) => void,
): Promise<ActorRow & { kind: ActorKind; lifecycleUid: string }> {
  const row = findActorUnified(dir, owner, claim.actor);
  if (!row) throw new Error(`actor "${claim.actor}" has no ledger row - no channel ACL to mint`);
  if (!row.lifecycleUid) throw new Error(`actor "${claim.actor}" has no lifecycleUid on its ledger row - re-grant (respawn) it; agent grants are lifecycle-keyed (SPEC 13.1)`);
  if (claim.lifecycleUid === undefined) throw new Error("bearer carries no lifecycle claim - re-exchange for a fresh bearer (lifecycle-bound from v0.4)");
  if (claim.lifecycleUid !== row.lifecycleUid)
    throw new Error(`bearer lifecycle ${claim.lifecycleUid} is not the actor's current incarnation - re-exchange for a fresh bearer`);
  await assertLinkedGrant(links, row, { owner, act: claim });
  if (pluginChannelsEnabled) assertWithinSpawnerGrant(dir, row, "exchange", true, observeParent);
  return { ...row, lifecycleUid: row.lifecycleUid };
}

/** Is an actor-ledger source live? True only when the ledger holds a row for the source's owner and
 *  actor, in either space (interactive or managed), whose `lifecycleUid` equals the source's.
 *  `revokeActor` deletes the row, and a re-grant that rotates the uid leaves a row with another uid,
 *  so both read as dead on the next resolution. */
export function ledgerActorSourceIsLive(dir: string): (source: IssuedSourceRef) => boolean {
  return (source) => {
    const parsed = parseActorLedgerSource(source);
    if (parsed === undefined) return false;
    return findActorUnified(dir, parsed.owner, parsed.actor)?.lifecycleUid === parsed.lifecycleUid;
  };
}

/** Ensure a filename-hostile owner/actor can never traverse (defense-in-depth behind the grammar
 *  asserts in {@link rowPath}) — exported for the smoke that pins the property. */
export { ledgerRowFilename } from "./actor-row-filename.js";

/** Where the per-row files live under a provider state dir (for tooling/tests). */
export function actorLedgerDir(dir: string): string {
  return spaceDir(dir, "interactive");
}

/** The managed-agent row space (for tooling/tests). */
export function managedActorLedgerDir(dir: string): string {
  return spaceDir(dir, "managed-agent");
}

/** Agent bearers are SHORT by design — a spawned agent's endpoint re-exchanges ahead of every
 *  expiry, so revocation (row deletion) bites a live connection within this window even before
 *  live eviction lands. There is no upstream IdP proof to cap to; this constant is that cap. */
export const AGENT_BEARER_TTL_SEC = 300;

/** Whether the host still gives a session transfer's name a new credential (SPEC 13.22). The last one ends before the
 *  longest a transfer lasts, counted from the host's own record. True for every row that records no transfer. */
export function sessionTransferStands(row: Pick<ActorRow, "sessionTransfer" | "grantedAt">, now = Date.now()): boolean {
  return row.sessionTransfer === undefined || now < Date.parse(row.grantedAt) + SESSION_TRANSFER_MAX_MS - AGENT_BEARER_TTL_SEC * 1000;
}

/** Generate a fresh per-agent exchange secret (returned to the spawner ONCE) + its ledger hash. */
export function newActorToken(): { actorToken: string; tokenHash: string } {
  const actorToken = randomBytes(32).toString("base64url");
  return { actorToken, tokenHash: hashActorToken(actorToken) };
}

export function hashActorToken(actorToken: string): string {
  return createHash("sha256").update(actorToken, "utf8").digest("hex");
}

/** Read and authenticate a managed row. A lookup failure throws, not a negative proof. */
export function readAgentExchangeRow(dir: string, owner: string, actor: string, actorToken: string): ActorRow | undefined {
  if (!isDerivedOwner(owner) || chatSessionAliasPresent(dir, owner, actor)) return undefined;
  const row = findManagedActor(dir, owner, actor);
  if (!row?.tokenHash) return undefined;
  const presented = Buffer.from(hashActorToken(actorToken), "hex");
  const stored = Buffer.from(row.tokenHash, "hex");
  return presented.length === stored.length && timingSafeEqual(presented, stored) ? row : undefined;
}

/** Authorize one AGENT exchange (`{ owner, actor, actorToken }`, no IdP proof) — MANAGED rows only,
 *  by construction. The presented secret must hash to the row's (constant-time over the two fixed
 *  32-byte digests). Every failure is the SAME sentence — a prober must not learn whether an
 *  (owner, actor) row exists, lives in the other space, or got the secret wrong (the sentence
 *  still names the operator's likely fix: respawn). */
interface AuthorizedAgentExchange {
  owner: string;
  actor: string;
  scope: string[];
  allowSubscribe: string[];
  allowPublish: string[];
  role?: string;
  parent?: string;
  lifecycleUid?: string;
}

/** Whether the recorded parent edge of a row verifies against the parent's original grant occurrence. A row with no edge has nothing to verify. Only a refusal of the
 *  edge itself answers false; a record that cannot be read throws, so it is never taken for a broken edge. A later grant to the same parent does not repair the edge. */
function recordedEdgeHolds(dir: string, row: ActorRow, pluginChannelsEnabled: boolean): boolean {
  if (row.originalDelegation === undefined) return true;
  return withManagedGrantTransaction(dir, tx => edgeVerifies(tx.read, dir, row, pluginChannelsEnabled));
}

/** `recordedEdgeHolds` over a reader the caller supplies, for a check that may already run inside a managed grant transaction. */
function edgeVerifies(read: Parameters<typeof assertManagedParentContinuity>[0], dir: string, row: ActorRow, pluginChannelsEnabled: boolean): boolean {
  const edge = row.originalDelegation;
  if (edge === undefined) return true;
  try {
    assertManagedParentContinuity(read, edge.space, edge, pluginChannelsEnabled, assertWithinRunDelegation, dir);
    return true;
  } catch (error) {
    if (error instanceof SpawnerGrantRefusal || (error instanceof EpEnvelopeError && error.code === "permission-denied")) return false;
    throw error;
  }
}

/** The scope tokens an exchange issues. Agent label edits and lists need a verified edge and ride `tags`: a row whose edge does not verify
 *  gets its scope without it, which is what a row with no edge and the same other fields gets. */
export function exchangeScope(dir: string, row: ActorRow, pluginChannelsEnabled: boolean): string[] {
  return standingGrant(dir, row, pluginChannelsEnabled).scope;
}

function standingGrant(dir: string, row: ActorRow, enabled: boolean) {
  const scope = recordedEdgeHolds(dir, row, enabled) ? row.scope : row.scope.filter(token => token !== TAGS_CAPABILITY);
  assertWithinSpawnerGrant(dir, row, "exchange", enabled);
  const restrictions = inheritedRestrictions(dir, undefined, row, (owner, actor) => findActorUnified(dir, owner, actor));
  return narrowedStandingGrant({ ...row, scope }, restrictions, enabled);
}

export function ledgerAuthorizeAgentExchange(dir: string, owner: string, actor: string, actorToken: string, pluginChannelsEnabled?: boolean): AuthorizedAgentExchange;
export function ledgerAuthorizeAgentExchange(dir: string, owner: string, actor: string, actorToken: string, readRouting: () => Promise<{ enabled: boolean }>): Promise<AuthorizedAgentExchange>;
export function ledgerAuthorizeAgentExchange(
  dir: string, owner: string, actor: string, actorToken: string,
  routing: boolean | (() => Promise<{ enabled: boolean }>) = false,
): AuthorizedAgentExchange | Promise<AuthorizedAgentExchange> {
  const deny = () =>
    new Error("agent exchange refused: unknown agent or wrong secret - if this agent should exist, respawn it (`cotal spawn`) to rotate its grant");
  let row: ActorRow | undefined;
  try { row = readAgentExchangeRow(dir, owner, actor, actorToken); }
  catch { throw deny(); }
  if (!row) throw deny();
  // Post-authentication (the secret matched), so a SPECIFIC refusal is safe on this surface — and
  // required: rechecking the envelope here makes it a STANDING invariant (an operator narrowing or
  // revoking the spawner bites its agents at their next ≤ AGENT_BEARER_TTL_SEC refresh), the same
  // posture as the connect boundary's "bearer scope vs CURRENT row" check.
  if (typeof routing === "function") {
    // The leader read yields. Recheck the secret and current row afterwards rather than mint from a stale row.
    return routing().then(({ enabled }) => ledgerAuthorizeAgentExchange(dir, owner, actor, actorToken, enabled));
  }
  if (!sessionTransferStands(row)) throw new Error("the session transfer this name was given out for has ended");
  return {
    owner: row.owner,
    actor: row.actor,
    ...standingGrant(dir, row, routing),
    ...(row.role ? { role: row.role } : {}),
    ...(row.parent ? { parent: row.parent } : {}),
    ...(row.lifecycleUid ? { lifecycleUid: row.lifecycleUid } : {}),
  };
}
