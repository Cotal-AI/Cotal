import type { ManagedGrantCustody, SessionTransferSide } from "@cotal-ai/core";
import type { ManagedParentEdge } from "./managed-parent-edge.js";
import type { StartEntry } from "./spawner-chain.js";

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
  /** Starts with a channel access edit or a restriction and advances on later writes to this lifecycle. */
  restrictionRevision?: number;
  channelProfile?: "service-checked";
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
