/**
 * Durable read-ACL registry — read/write helpers over the per-space ACL KV bucket
 * (`cotal_acl_<space>`). One {@link AclRecord} per LIFECYCLE under {@link aclKey}
 * (`<owner>.<actor>.<lifecycleUid>`, SPEC §13.1), holding that incarnation's
 * current read ACL (`allowSubscribe`). This is the **keystone** that lets the Plane-3 trusted reader
 * run in a stateless, server-side **delivery daemon**: the reader re-authorizes every durable entry
 * against the owner's ACL read FRESH from here (not the manager's in-memory ledger), so a daemon
 * restart re-reads the truth instead of nak-looping every unknown owner to `term()`.
 *
 * Writes are **privileged** — the manager records an agent's ACL at mint time (the same act as baking
 * it into the JWT); agent-authored ACLs are forbidden (they would self-authorize reads). Every write
 * is a single ATOMIC CAS put of the whole value, so a present record is always complete: a present
 * `allowSubscribe: []` is a known "reads nothing" policy (the reader DROPS), distinct from an ABSENT
 * record (a genuinely-unknown owner — the reader DEFERS, never drops).
 */
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import { aclBucket, aclKey, aclAliasFilter, intersectReadLists, parseLifecycleSubjectKey, patternInAllow, principalKey } from "./subjects.js";
import { classifyChannel } from "./plugin-channel-route.js";
import { lifecycleBlocked } from "./endpoint-envelope.js";
import type { AclRecord } from "./types.js";
import { liveKvEntries } from "./kv-scan.js";

/** Open the ACL registry bucket. Auth mode OPENs the bucket pre-created at `cotal up`; a privileged
 *  caller may pass `{ create: true }` to lazily CREATE it. Mirrors {@link openMembersRegistry}. */
export async function openAclRegistry(
  nc: import("@nats-io/transport-node").NatsConnection,
  space: string,
  opts: { create?: boolean } = {},
): Promise<KV> {
  const kvm = new Kvm(nc);
  return opts.create ? kvm.create(aclBucket(space)) : kvm.open(aclBucket(space));
}

/**
 * Read one owner's read-ACL record, or `undefined` if there is NO usable record — absent, deleted,
 * undecodable, or missing the `allowSubscribe` array. The reader maps that `undefined` to DEFER (an
 * unknown owner, e.g. a pre-provision race — never dropped). A PRESENT record returns its
 * `allowSubscribe` as-is, **including `[]`** (a known no-read policy → DROP). The CAS revision is
 * returned alongside for a read-modify-write.
 */
export async function readAcl(
  kv: KV,
  owner: string,
  lifecycleUid: string,
): Promise<{ record: AclRecord; revision: number } | undefined> {
  return usableRecord(await kv.get(aclKey(owner, lifecycleUid)));
}

const removed = (e: KvEntry): boolean => e.operation === "DEL" || e.operation === "PURGE";

function usableRecord(e: KvEntry | null): { record: AclRecord; revision: number } | undefined {
  if (!e || removed(e)) return undefined;
  try {
    const record = e.json<AclRecord>();
    if (!Array.isArray(record.allowSubscribe)) return undefined; // half/garbled — treat as unknown (DEFER)
    return { record, revision: e.revision };
  } catch {
    return undefined;
  }
}

/**
 * True when one lifecycle's ACL row was REMOVED: the exact key's latest value is a DEL/PURGE marker.
 * Only retirement writes that marker (deprovision purges the exact `<owner>.<actor>.<uid>` key), and
 * a retired lifecycle is never revived (SPEC §13.1), so this proves the lifecycle is gone. A key
 * that was never written proves nothing: that is the unknown owner the reader still DEFERS.
 */
export async function aclRetired(kv: KV, owner: string, lifecycleUid: string): Promise<boolean> {
  const e = await kv.get(aclKey(owner, lifecycleUid));
  return e?.operation === "DEL" || e?.operation === "PURGE";
}

/** Error for an alias with MORE than one live ACL row: §13.1's invariant is at most one live
 *  lifecycle per alias, so two rows are split-brain evidence (a reservation breach or an unfinished
 *  teardown), and an alias-level authorizer MUST refuse loudly rather than pick one. */
export class AmbiguousAclAlias extends Error {
  constructor(
    readonly principal: string,
    readonly lifecycleUids: string[],
  ) {
    super(
      `read-ACL alias "${principal}" resolves to ${lifecycleUids.length} live lifecycle rows (${lifecycleUids.join(", ")}); ` +
        `at most one lifecycle may be live per alias (SPEC 13.1) - refusing to authorize on a first-match guess`,
    );
  }
}

/**
 * Resolve an ALIAS (`<owner>.<actor>` dot-form) to its single live lifecycle-keyed ACL row — the
 * bounded prefix enumeration for callers that hold no lifecycle UID (a runtime durable-join authz).
 * Returns `undefined` when NO live row exists (unknown alias — the caller DEFERS/refuses), the row +
 * its uid when exactly ONE does, and THROWS {@link AmbiguousAclAlias} on two or more: taking
 * first-match would let a stale row authorize (or de-authorize) the successor. Keys that do not parse
 * as `<owner>.<actor>.<uid>` are ignored (foreign shapes never authorize).
 */
export async function readAclForAlias(
  kv: KV,
  principal: string,
): Promise<{ record: AclRecord; revision: number; lifecycleUid: string } | undefined> {
  // HONESTY (SPEC 13.1 residual, panel-locked): "at most one live lifecycle per alias" is
  // fail-loud + exact-name teardown, NOT a broker occupancy CAS (reservation lands with P2).
  // A FAILED detached teardown leaves the predecessor's row live; a same-alias successor then
  // hits AmbiguousAclAlias on every durable-join and stays LIVE-ONLY until an operator re-runs
  // the exact-uid deprovision (or a future D30/D33 reconciler, which does not exist yet). The
  // fail direction is deliberate: refuse beats silently inheriting a predecessor's ACL.
  const first = await enumerateLiveAclRows(kv, principal);
  if (first.length > 1) throw new AmbiguousAclAlias(principal, first.map((l) => l.lifecycleUid).sort());
  // POST-SCAN RE-VERIFY (panel bar, TOCTOU close): `kv.keys()` is a point-in-time snapshot
  // bounded by the stream sequence at consumer-create, so a successor row COMMITTED AFTER that
  // snapshot is invisible to the first pass — a genuinely dual-live alias would resolve as the
  // lone (possibly predecessor) row instead of refusing. Enumerate a SECOND time and act on the
  // fresh pass: a row that appeared makes the alias ambiguous (refuse), a row that vanished
  // makes it absent (defer). Two live rows in EITHER pass refuse. Bounded at two passes — an
  // alias replaced BETWEEN the passes (disjoint singles) also refuses, and the caller's retry
  // resolves against the settled state; anything stronger is the P2 occupancy reservation.
  // DO NOT COLLAPSE THESE TWO CALLS. `enumerateLiveAclRows` is single-pass, which makes it look like
  // calling it twice is redundant work to optimize away. It is not: the second enumerate is the
  // TOCTOU barrier. Each pass is bounded by the stream sequence at ITS OWN consumer-create, so a
  // successor row committed after the first pass is invisible to it and only the second can see it.
  // One enumerate silently disables AmbiguousAclAlias detection and lets a respawn inherit a
  // predecessor's ACL — a lifecycle-safety regression, not a speedup.
  const second = await enumerateLiveAclRows(kv, principal);
  if (second.length > 1) throw new AmbiguousAclAlias(principal, second.map((l) => l.lifecycleUid).sort());
  if (second.length === 0) return undefined;
  if (first.length === 1 && first[0].lifecycleUid !== second[0].lifecycleUid)
    throw new AmbiguousAclAlias(principal, [first[0].lifecycleUid, second[0].lifecycleUid].sort());
  return { record: second[0].record, revision: second[0].revision, lifecycleUid: second[0].lifecycleUid };
}

/** One live-row enumeration pass for {@link readAclForAlias}: LIVE rows, not keys — DEL/PURGE
 *  markers and garbled values are excluded BEFORE anything counts toward ambiguity, because the
 *  refusal invariant is ">=2 LIVE rows" and counting raw keys would fail-closed the NORMAL
 *  deprovision-then-respawn path.
 *
 *  ONE filtered pass. This used to be `keys(filter)` plus a per-key `readAcl()` get, and
 *  {@link readAclForAlias} calls it TWICE, so it cost 2N round trips on the durable-join re-auth
 *  path. The marker/garble exclusion that the per-key read provided is now split: DEL/PURGE is the
 *  collapse's job (which also closes the resurrection case a per-key read could not see), and an
 *  undecodable value is dropped here. */
async function enumerateLiveAclRows(
  kv: KV,
  principal: string,
): Promise<{ lifecycleUid: string; record: AclRecord; revision: number }[]> {
  const live: { lifecycleUid: string; record: AclRecord; revision: number }[] = [];
  for (const e of await liveKvEntries(kv, aclAliasFilter(principal))) {
    const parsed = parseLifecycleSubjectKey(e.key);
    if (!parsed || `${parsed.owner}.${parsed.actor}` !== principal) continue;
    let record: AclRecord;
    try { record = e.json<AclRecord>(); } catch { continue; } // a garbled value is never a live row
    // Same half/garbled rejection {@link readAcl} applies: a record without its `allowSubscribe`
    // array is UNKNOWN (the reader DEFERS), not a live row, and must not count toward ambiguity.
    if (!Array.isArray(record.allowSubscribe)) continue;
    live.push({ lifecycleUid: parsed.lifecycleUid, record, revision: e.revision });
  }
  return live;
}

/**
 * Raise the mint-time history ceiling (`issuedAllowSubscribe`) to match `allowSubscribe`. With
 * `currentReads` it keeps the stored ceiling and adds to it.
 *
 * CALL PATH: only {@link provisionAgent} (and tests of that path). Ordinary registry writers use
 * {@link commitAcl}, which cannot raise the ceiling — a boolean flag on commitAcl would let any
 * DurableProvisioner holder re-open the ACL-authority hole. Separate function = separate call path.
 *
 * PROCESS DISCIPLINE, NOT CRYPTO BINDING: this write does not verify that a broader JWT was minted.
 * A caller who can reach `reissueAcl` can raise the ceiling while leaving the live credential
 * narrow, and mediated history will then serve channels `channelHistory` still broker-denies.
 * That is accepted residual: whoever holds the provisioner can already mint arbitrary JWTs. The
 * obligation is that `reissueAcl` may ONLY ride the same act that bakes `allowSubscribe` into the
 * user JWT (provision/remint). Do not call it from revoke, repair, or any path that does not also
 * remint. Docs must not claim the ceiling is bound to credential bytes.
 *
 * `currentReads` is for an agent whose grant can be edited while this call runs. It returns the read
 * list of the committed grant and throws when the grant is gone, retiring or of another lifecycle. The
 * record then gets only what `allowSubscribe` and that list share, and the list is read after the
 * record this write replaces, so a delayed call never writes back a channel that
 * {@link narrowGrantedReads} took away. The ceiling of an existing record is then kept, and what this
 * call writes is added to it: it holds what any start of this lifecycle was given, so
 * {@link restoreGrantedReads} can give a channel back after a repeated start. No reader opens a channel
 * on the ceiling alone. Where there is no record, a closed one (`[]`) is written first
 * and then replaced, so the list never comes from a read that an edit without a record to narrow could
 * have missed. A call that stops in between leaves the agent closed. `pluginChannelsEnabled` then also
 * says what the two lists share ({@link intersectReadLists}).
 *
 * While the record carries the retirement mark, a write that would open reads is refused. Once the record is gone, nothing here refuses it.
 * Returns the record this call's accepted write holds. A later writer can have replaced it by then.
 */
export async function reissueAcl(
  kv: KV,
  owner: string,
  lifecycleUid: string,
  allowSubscribe: string[],
  pluginChannelsEnabled?: boolean,
  currentReads?: () => Promise<readonly string[]>,
): Promise<AclRecord> {
  return writeAcl(kv, owner, lifecycleUid, allowSubscribe, { reissue: true, pluginChannelsEnabled, currentReads });
}

/**
 * Write the live read ACL. Never raises the mint-time ceiling: create sets ceiling = allow;
 * updates that exceed the ceiling throw. A retiring row accepts only an empty read list. For a
 * broaden that also remints the JWT, use {@link reissueAcl} from the provisioning path only. That
 * call replaces the ceiling, or adds to it when it reads the committed grant (`currentReads`).
 */
export async function commitAcl(
  kv: KV,
  owner: string,
  lifecycleUid: string,
  allowSubscribe: string[],
  pluginChannelsEnabled = false,
): Promise<AclRecord> {
  return writeAcl(kv, owner, lifecycleUid, allowSubscribe, { reissue: false, pluginChannelsEnabled });
}

/**
 * Record (set) an owner's read ACL. Every write is one ATOMIC CAS put of the full value, so a present
 * record is always complete and `[]` always means "no-read". Without a usable record a caller that reads
 * the committed grant first writes such a closed record, and then replaces it: an edit in between finds a
 * record to narrow, and a stop in between leaves the agent closed. Bumps `revision`. Retries a revision conflict by re-reading. Idempotent in
 * effect: writing the same `allowSubscribe` is harmless. Use `allowSubscribe: []` to revoke all reads
 * (the reader then DROPS the owner's entries) — distinct from {@link deleteAcl}, which removes the row.
 *
 * The shared write both {@link commitAcl} and {@link reissueAcl} delegate to. Only `opts.reissue`
 * can raise the mint-time ceiling: it replaces the ceiling, and with `opts.currentReads` it keeps the
 * stored one and adds what this write opens. Both refuse a nonempty write to a retiring row and
 * preserve its marker on an empty write.
 */
async function writeAcl(
  kv: KV,
  owner: string,
  lifecycleUid: string,
  allowSubscribe: string[],
  opts: { reissue: boolean; pluginChannelsEnabled?: boolean; currentReads?: () => Promise<readonly string[]> },
): Promise<AclRecord> {
  if (opts.pluginChannelsEnabled) for (const channel of allowSubscribe) classifyChannel(channel);
  const key = aclKey(owner, lifecycleUid);
  let lastErr: unknown, closed = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get(key);
    const cur = usableRecord(entry);
    const current = await opts.currentReads?.();
    const allow = current ? intersectReadLists(cur ? allowSubscribe : [], current, opts.pluginChannelsEnabled) : allowSubscribe;
    const retiring = cur?.record.retiring === true;
    if (retiring && allow.length > 0)
      throw lifecycleBlocked("conflict", `lifecycle ${lifecycleUid} for ${owner} is being ended, so its reads stay closed; finish ending it, then start it again`,
        { blockedOp: "retirement" }, "not-executed");
    // Ceiling is writable ONLY by create and by reissueAcl (provision/remint). Plain commitAcl
    // MUST NOT raise it. Legacy rows missing the field treat their then-current allowSubscribe
    // as the ceiling.
    const first = cur?.record.issuedAllowSubscribe ?? cur?.record.allowSubscribe;
    let issued: string[];
    if (current && isNameList(first)) {
      // A repeated start of the same lifecycle: an edit in between cut `allowSubscribe` alone, and a
      // later one may give the channel back.
      issued = [...first, ...allow.filter((a) => !patternInAllow(first, a, opts.pluginChannelsEnabled))];
    } else if (opts.reissue || !cur) {
      issued = [...allow];
    } else {
      issued = [...(cur.record.issuedAllowSubscribe ?? cur.record.allowSubscribe)];
      const excess = allow.filter((a) => !patternInAllow(issued, a, opts.pluginChannelsEnabled));
      if (excess.length > 0) {
        throw new Error(
          `commitAcl: cannot raise ACL above mint-time ceiling without reissue ` +
            `(entries [${excess.join(", ")}] not within ceiling [${issued.join(", ")}]); ` +
            `use reissueAcl from the provisioning path that also remints the JWT`,
        );
      }
    }
    const next: AclRecord = {
      allowSubscribe: [...allow],
      issuedAllowSubscribe: issued,
      revision: (cur?.record.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    if (retiring) next.retiring = true;
    const data = new TextEncoder().encode(JSON.stringify(next));
    try {
      // A present but garbled row is replaced whole at its raw revision. `readAcl` reports it like an
      // absent one, and a create would conflict with it on every attempt.
      if (entry && !removed(entry)) await kv.update(key, data, entry.revision);
      else await kv.create(key, data);
    } catch (e) {
      lastErr = e; // the row moved under us — re-read and retry
      continue;
    }
    if (cur || !opts.currentReads) return next;
    if (!closed) attempt = -1; // the closed record is there: replacing it gets its own tries
    closed = true;
  }
  // Carry the last underlying KV failure: without it the operator sees only this wrapper and the
  // actual cause (timeout, permission, sequence conflict) is permanently lost.
  throw new Error(
    `acl CAS exhausted retries for ${owner}${lastErr ? ` - last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""}`,
    lastErr instanceof Error ? { cause: lastErr } : undefined,
  );
}

/**
 * Fence a retiring lifecycle: set `retiring: true` and `allowSubscribe: []`, keeping the mint-time
 * ceiling. Marking even an empty row makes a restore that read it before the fence lose its write.
 * A compare-and-set update of the existing row at the revision just read, retried when the
 * revision moved; it NEVER creates a row. Returns `"absent"` when there is no usable row (never written,
 * deleted, purged or garbled): a durable join re-reads this exact row and refuses on any of those, so
 * the lifecycle is already closed to new membership rows. Throws when the update keeps losing.
 */
export async function fenceAcl(kv: KV, owner: string, lifecycleUid: string): Promise<"fenced" | "absent"> {
  const key = aclKey(owner, lifecycleUid);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await readAcl(kv, owner, lifecycleUid);
    if (!cur) return "absent";
    if (cur.record.retiring === true) return "fenced";
    const next: AclRecord = {
      allowSubscribe: [],
      issuedAllowSubscribe: [...(cur.record.issuedAllowSubscribe ?? cur.record.allowSubscribe)],
      retiring: true,
      revision: (cur.record.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    try {
      await kv.update(key, new TextEncoder().encode(JSON.stringify(next)), cur.revision);
      return "fenced";
    } catch (e) {
      lastErr = e; // the row moved, or was removed, under us: re-read
    }
  }
  throw new Error(
    `acl fence exhausted retries for ${owner} uid ${lifecycleUid}${lastErr ? ` - last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""}`,
    lastErr instanceof Error ? { cause: lastErr } : undefined,
  );
}

const isNameList = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string");

/** The committed grant used by {@link narrowGrantedReads} and {@link restoreGrantedReads}. */
export interface ReadGrant {
  owner: string;
  actor: string;
  lifecycleUid: string;
  allowSubscribe: readonly string[];
}

/**
 * Cut a living agent's read record down to its grant, right after the grant was edited: the record's
 * own list, limited to the grant's list and to the mint-time ceiling. Trusted readers (files, durable
 * joins, mediated history, durable copies) check that record, and refuse a removed channel in every
 * check that starts after the write.
 *
 * It is one write to one record, and not the policy enforcement of SPEC §15. The agent's broker
 * connection keeps its rights until its next connect. A file link already handed out works until it
 * expires, and a durable copy already queued for the agent still arrives. Nothing here remembers the
 * edit: between the edit and the write the old list applies, for as long as nobody calls. A later
 * writer that doesn't read the grant, such as {@link reissueAcl} without `currentReads`, can write a
 * removed channel back.
 *
 * It only takes away. A channel missing from the record stays out, also when the grant names it
 * again. Use {@link restoreGrantedReads} to give it back within the ceiling. This call never creates
 * a record, never raises the ceiling, and touches no consumer.
 *
 * `kv` MUST come from {@link openAclRegistry} without `create`, so that the stream's leader answers its
 * reads. `readGrant` MUST read the committed row, not a cache or a replica. It is called after the record was
 * read, on every attempt, and the write is a compare-and-set at that record's revision. The write
 * happens also when nothing has to go, because it makes any writer lose that read an earlier grant.
 *
 * - `"narrowed"`: an accepted write covers every edit committed before this call. A later edit needs
 *   its own call.
 * - `"absent"`: when it was read, the lifecycle had no record, because none was ever written or it was
 *   removed. Trusted readers serve it nothing, and provisioning with `currentReads` starts from the
 *   edited grant.
 * - A throw means unconfirmed: the record may or may not be narrowed, or it can't be read. The caller
 *   keeps the edit pending and calls again, also after a restart.
 *
 * `pluginChannelsEnabled` is as for {@link intersectReadLists}.
 */
export async function narrowGrantedReads(
  kv: KV,
  target: { owner: string; actor: string; lifecycleUid: string },
  readGrant: () => Promise<ReadGrant>,
  opts: { pluginChannelsEnabled?: boolean } = {},
): Promise<"narrowed" | "absent"> {
  return updateGrantedReads<"narrowed">(kv, target, readGrant, opts, "narrowed");
}

/**
 * Set a living agent's read record to what the committed grant and its mint-time ceiling share. This
 * can give back channels within that ceiling. It never creates a record or provisions a consumer.
 * Trusted readers see the new list on their next check; the broker follows at the next connect.
 *
 * As with {@link narrowGrantedReads}, `readGrant` must read the committed row for the named owner,
 * actor and lifecycle from the authority, never from a cache or replica.
 *
 * Returns `"restored"` on an accepted write or `"absent"` when the record is missing or removed.
 * A retiring lifecycle is never opened again by this call: `"retiring"` is final, so do not retry.
 * A record that was closed without the marker reads like an agent whose reads were all taken away, so
 * call this only for a lifecycle whose retirement has not begun, by the host's own records.
 * A throw means unconfirmed. Keep the edit pending and call again with the current grant.
 */
export async function restoreGrantedReads(
  kv: KV,
  target: { owner: string; actor: string; lifecycleUid: string },
  readGrant: () => Promise<ReadGrant>,
  opts: { pluginChannelsEnabled?: boolean } = {},
): Promise<"restored" | "absent" | "retiring"> {
  return updateGrantedReads(kv, target, readGrant, opts, "restored", "retiring");
}

async function updateGrantedReads<Result extends "narrowed" | "restored", Fenced extends "retiring" = never>(
  kv: KV,
  target: { owner: string; actor: string; lifecycleUid: string },
  readGrant: () => Promise<ReadGrant>,
  { pluginChannelsEnabled }: { pluginChannelsEnabled?: boolean },
  accepted: Result,
  fenced?: Fenced,
): Promise<Result | Fenced | "absent"> {
  const { owner, actor, lifecycleUid } = target;
  const principal = principalKey(owner, actor).key;
  const key = aclKey(principal, lifecycleUid);
  const action = accepted === "narrowed" ? "narrowing" : "restoration";
  const unconfirmed = `read ${action} is unconfirmed for ${principal} uid ${lifecycleUid}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get(key);
    if (!entry || removed(entry)) return "absent";
    const cur = entry.operation === "PUT" ? usableRecord(entry) : undefined;
    if (fenced !== undefined && cur?.record.retiring === true) return fenced;
    if (!cur || !isNameList(cur.record.allowSubscribe) || !isNameList(cur.record.issuedAllowSubscribe ?? []))
      throw new Error(`${unconfirmed}: its record is unreadable`);
    const grant = await readGrant();
    if (grant.owner !== owner || grant.actor !== actor || grant.lifecycleUid !== lifecycleUid)
      throw new Error(`the grant read for ${principal} uid ${lifecycleUid} belongs to ${grant.owner}.${grant.actor} uid ${grant.lifecycleUid}`);
    const ceiling = cur.record.issuedAllowSubscribe ?? cur.record.allowSubscribe;
    const granted = accepted === "restored" ? grant.allowSubscribe
      : intersectReadLists(cur.record.allowSubscribe, grant.allowSubscribe, pluginChannelsEnabled);
    const next: AclRecord = {
      allowSubscribe: intersectReadLists(granted, ceiling, pluginChannelsEnabled),
      issuedAllowSubscribe: [...ceiling],
      revision: (cur.record.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    if (cur.record.retiring === true) next.retiring = true;
    try {
      await kv.update(key, new TextEncoder().encode(JSON.stringify(next)), cur.revision);
      return accepted;
    } catch (e) {
      lastErr = e; // the row moved, or the answer was lost: only an accepted write confirms, so start over
    }
  }
  throw new Error(`${unconfirmed}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, { cause: lastErr });
}

/** Permanently remove one LIFECYCLE's ACL row (GC / footprint deletion — revocation deletes the
 *  footprint AFTER invalidating creds). Lifecycle-exact by construction: a replayed delete for a
 *  retired lifecycle names a key the successor's row does not share. Distinct from a
 *  `commitAcl(kv, owner, uid, [])` write, which keeps a present "no-read" record so the reader DROPS
 *  (vs. DEFER for an absent owner). */
export async function deleteAcl(kv: KV, owner: string, lifecycleUid: string): Promise<void> {
  await kv.purge(aclKey(owner, lifecycleUid));
}
