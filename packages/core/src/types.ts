import type { EpEffectOutcome } from "./endpoint-error.js";

/**
 * Cotal wire types (v0.2).
 *
 * These are the shapes that travel on the mesh. They are intentionally A2A-inspired
 * (AgentCard / Message / Part) but transport-agnostic. This file IS part of the
 * "wire contract" — treat changes here as protocol changes.
 */

export type EndpointKind = "agent" | "endpoint";

export interface AgentSkill {
  id: string;
  name: string;
  description?: string;
}

/** A2A-inspired identity record for an endpoint or agent. */
export interface AgentCard {
  /** Unique, stable for the lifetime of this connection. The owner+actor **principal dot-form**
   *  `<owner>.<actor>` (= `principalKey().key`) under the owner+actor grammar — the wire identity every
   *  `msg.from.id` carries and every sender guard compares against. Peers address each other by this. */
  id: string;
  /** The human/account owner token this agent acts under (opaque, per-space; `"local"` in the no-login
   *  dev default). One of the two halves of {@link id}; travels in presence so peers resolve name→principal. */
  owner?: string;
  /** The agent-instance actor token under {@link owner} (server-derived from the spawn ledger in user
   *  mode; the connection id in the dev default). The other half of {@link id}. */
  actor?: string;
  /** Human-readable display name. */
  name: string;
  /** 'agent' (participates in coordination) or a plain 'endpoint' (logger, dashboard…). */
  kind: EndpointKind;
  /** Cotal addition: the role this participant plays (planner, reviewer, …). */
  role?: string;
  /** A2A-style one-line summary of what this agent does (discovery / observability). */
  description?: string;
  /** Cotal: free-form "what it can do" tags (A2A skill-tags, flattened) — discovery only. */
  tags?: string[];
  skills?: AgentSkill[];
  /** Free-form advisory display metadata. Reserved flat string keys are `connector`, `model`,
   *  `provider` (the effective provider the connector reported), `host`, `cwd`, `repo`, `branch`,
   *  `head`, `sessionKind`, and `sessionId`. */
  meta?: Record<string, unknown>;
  /** Wire-contract version this participant speaks (the SPEC.md version, `"0.2"` today). A change
   *  signal, not negotiation: v0 has none, but a peer can detect a mismatch instead of silently
   *  misreading a future envelope. Omitted ⇒ assume the v0.x line. */
  protocolVersion?: string;
}

/**
 * Lifecycle status of a participant.
 * - `idle`: connected, no active task
 * - `waiting`: blocked — awaiting input, approval, or a peer
 * - `working`: actively executing a task / in a turn
 * - `asleep`: addressable under the same lifecycle, but not running
 * - `offline`: disconnected or heartbeat lapsed (derived by observers, not self-set while live)
 */
export type PresenceStatus = "idle" | "waiting" | "working" | "asleep" | "offline";

/** Closed, provider-neutral categories for a reported presence condition. */
export type PresenceConditionCode =
  | "rate_limit"
  | "overloaded"
  | "auth"
  | "billing"
  | "budget"
  | "context"
  | "model"
  | "request"
  | "server"
  | "retrying"
  | "approval"
  | "input"
  | "failed";

/** A condition reported by the harness or the seat's own exchange. Never inferred from absence. */
export interface PresenceCondition {
  code: PresenceConditionCode;
  /** The harness's native value, preserved verbatim. */
  source?: string;
  /** Free-text detail describing the reported condition. */
  message?: string;
  /** Epoch ms when this condition began. */
  since?: number;
}

/**
 * How aggressively peer traffic interrupts an agent — chosen by the agent, orthogonal to
 * {@link PresenceStatus}. Defined here (the wire layer) because it is now published in
 * {@link Presence}; the connector imports it. Advisory observability, not a security boundary.
 */
export type AttentionMode = "open" | "dnd" | "focus";

/**
 * Per-channel attention override (more specific than the global {@link AttentionMode}).
 * - `quiet` — still delivered + buffered, but never wakes; an `@`-mention still wakes (per-channel `dnd`).
 * - `muted` — channel messages dropped on receive, incl. `@`-mentions ("don't receive this channel").
 */
export type ChannelMode = "quiet" | "muted";

/** Where a {@link PresenceRuntime} start was observed. Closed: a consumer that meets any other value
 *  treats the observation as unsupported rather than guessing what it dates.
 *  - `endpoint-process`: the OS process that holds this presence's mesh connection, observed by
 *    that process itself. */
export type PresenceRuntimeSource = "endpoint-process";

/** The running process behind a presence record, as that process observed itself. Advisory display
 *  data, never authority. It carries no pid, host, path, command line or environment. */
export interface PresenceRuntime {
  /** Opaque CSPRNG id minted once per OS process and lifecycleUid scope, never reused. A new
   *  process or lifecycle scope gets a new id; reconnect within that scope keeps it. */
  id: string;
  /** Epoch ms when the process started, read in-process from its own clock origin
   *  (`performance.timeOrigin`). Never a launch request, registration, heartbeat, status or activity
   *  time. Every lifecycle in this process shares this start, including one registered later.
   *  It does not date a separate parent, model harness or lifecycle. */
  startedAt: number;
  source: PresenceRuntimeSource;
}

/** Live presence record. Stored in the space's KV bucket under key = card.id. */
export interface Presence {
  card: AgentCard;
  /** This incarnation's lifecycle UID (SPEC §6/§13.1: MUST in auth mode from v0.4) — the value the
   *  alias currently maps to, published so peers/observers can attribute the alias's live occupant.
   *  Advisory observability, never authority (authority is the ledger/broker grants). */
  lifecycleUid?: string;
  status: PresenceStatus;
  /** Start of the current sleep, in epoch milliseconds. Present only on an asleep record. */
  sleep?: { at: number };
  /** The process that publishes this record, with its observed start. Status, activity, heartbeats
   *  and reconnects inside the process leave it unchanged; a new process publishes a new one. An
   *  offline record keeps it to name the process that went away, so it dates a running duration
   *  only while the record is live. Missing means the publisher reports none: unknown, not zero. */
  runtime?: PresenceRuntime;
  /** Structured condition reported by the harness. Missing means nothing was reported. */
  condition?: PresenceCondition;
  /** Opaque reference whose meaning belongs to the provider that issued it. */
  environment?: string;
  /** Freeform "what I'm doing right now". */
  activity?: string;
  /** Epoch ms when the instance entered its current `status` and `activity`. A change to either moves
   *  it; a heartbeat or a repeated report does not, so an activity that outlived what it described
   *  reads as old even while `ts` stays fresh. Never carried by an offline record. */
  statusSince?: number;
  /** Epoch ms when the current `activity` was set. A status change does not move it, so an activity
   *  left behind while hooks flip the status every turn still reads as old. */
  activitySince?: number;
  /** Epoch ms of the last work progress the harness reported (a turn event such as a token or a tool
   *  call). `ts` is only the heartbeat: a seat whose turn stopped advancing keeps heartbeating while
   *  this stays old. Missing means the connector reports none. */
  activeAt?: number;
  /** This instance's current global attention mode. Advisory, within-space observability — a peer
   *  can see "they're in focus" and choose to DM. Published from the connector's authoritative state
   *  (presence is a mirror, never the source of truth for delivery). `open`/absent ⇒ receives all. */
  attention?: AttentionMode;
  /** Per-channel attention overrides this instance currently has (runtime, reset on restart). Keys are
   *  concrete channel names. Advisory: lets a peer see "locally muted #deploys → DM to reach me". NOT
   *  access control — the broker still authorizes and delivers; this is a receive-side presentation. */
  channelModes?: Record<string, ChannelMode>;
  /** The prompts this process serves on its `agent` endpoint (SPEC §6, §13.22). Present, with zero,
   *  exactly while the endpoint is served and the broker accepted its subscription. Advisory: it
   *  carries no prompt content and no authority. */
  prompts?: PresencePrompts;
  /** The `agent` endpoint commands this process serves now (SPEC §6, §13.22). Present, with its four
   *  required flags, under the same gate as `prompts`. It follows what the connector runs at the
   *  moment, so it can change within a lifecycle. Advisory: it carries no authority. */
  agentEndpoint?: PresenceAgentEndpoint;
  /** What this process's read-back store holds (SPEC §6, §13.22): the items still waiting and a
   *  counter that moves on every change `sent` would show. Present under the same gate as `prompts`,
   *  and only while the process serves `sent`. Advisory: it carries no item and no authority. */
  sent?: PresenceSent;
  /** The agent's settings counter (SPEC §6, §13.22): it moves on every change `options` would show, so a
   *  reader reads again. Present under the same gate as `prompts`, and only while the process serves
   *  `options`. Advisory: it carries no setting and no authority. */
  options?: PresenceOptions;
  /** The agent's native controls counter (SPEC §6, §13.22): it moves on every change `native-controls`
   *  or `native-action-state` would show that the agent can detect, so a reader reads again. Present
   *  under the same gate as `prompts`, and only while the process serves `native-controls`. Advisory:
   *  it carries no row, no state and no authority. */
  nativeControls?: PresenceNativeControls;
  /** Epoch ms of the last heartbeat. */
  ts: number;
}

/** How many prompts a process holds `open` or `sent`, and a counter that goes up by one each time a
 *  prompt opens or changes state. The counter restarts with the process, so it means something only
 *  together with `runtime.id`. */
export interface PresencePrompts {
  open: number;
  seq: number;
}

/** Which `agent` endpoint commands a process serves now. `interrupt` stops its turn, `turn` starts one
 *  on its owner's words, `images` takes images with such a turn, `usage` reports the harness's
 *  context and cost, `setModel` switches the model the harness runs, `sent` reads back what the
 *  owner sent it, `steer` hands the owner's words to the turn it is running, `options` reads the
 *  harness's settings, `setOption` changes one, `nativeControls` reads the harness's native controls
 *  and the state of an action, `nativeActions` acts on one, and `turnNow` stops the turn it is running
 *  and starts one on its owner's words ahead of everything queued. False means that
 *  call answers `unimplemented`, or `supported: false` for `usage`.
 *  A process older than a flag omits it, which reads as false. */
export interface PresenceAgentEndpoint {
  interrupt: boolean;
  turn: boolean;
  images: boolean;
  usage: boolean;
  setModel?: boolean;
  sent?: boolean;
  steer?: boolean;
  turnNow?: boolean;
  /** Where a `steer` reaches the turn on this seat. Present only while `steer` is true and the
   *  connector can say; a reader that does not know the word reads it as absent. */
  steerReach?: "next-request" | "tool-boundary";
  /** How a `steer`'s words show in the harness's own record: the owner's own message, or a note.
   *  Present only while `steer` is true and the connector can say. */
  steerAs?: "user" | "note";
  options?: boolean;
  setOption?: boolean;
  nativeControls?: boolean;
  nativeActions?: boolean;
}

/** The native controls counter: it moves on every detectable change to the native views or to an
 *  action's state, and restarts with the runtime, so it means something only together with
 *  `runtime.id`. */
export interface PresenceNativeControls {
  seq: number;
}

/** The settings counter: it moves on every change `options` would show, and restarts with the
 *  runtime, so it means something only together with `runtime.id`. */
export interface PresenceOptions {
  seq: number;
}

/** How many items a process's read-back store holds `queued`, the launch's first command included,
 *  and the store's `seq`, which moves on every change `sent` would show. The counter restarts with the
 *  store, so it means something only together with `runtime.id`. */
export interface PresenceSent {
  waiting: number;
  seq: number;
}

/**
 * A channel's delivery class (SPEC §4). Fixed per channel, wire-observable.
 * - `live` — native broker-subscription delivery; **at-most-once** (only instances subscribed at
 *   publish time receive it; a disconnected/busy/not-yet-joined instance has no claim to it later).
 * - `durable` — `live` plus a per-subscriber durable backstop; **at-least-once for current members**
 *   (also retained per member and redelivered on the member's next connection/turn until acked).
 *
 * Effective class is {@link effectiveDeliveryClass}: `channel ?? space default ?? "durable"`. The
 * space default is set at space creation from the deployment profile (local/self-hosted ⇒ `durable`,
 * public/web-scale ⇒ `live`) so it is always discoverable on the wire, never inferred per-component.
 */
export type DeliveryClass = "live" | "durable";

/**
 * Channel registry entry — channel-global config, stored in the per-space channels KV
 * (one entry per channel; the space-wide default lives under {@link CHANNEL_DEFAULTS_KEY}).
 * Shared across every peer, not a per-subscriber choice. `description`/`instructions` reach
 * the model, so this is a prompt-injection surface: writes are privileged and both text
 * fields are length-bounded at the write path (see channels.ts).
 */
export interface ChannelConfig {
  /** Override the space default for history replay-on-join. */
  replay?: boolean;
  /** How far back a joiner's backfill reaches — a duration like `"24h"`, `"30m"`, `"7d"`.
   *  Bounds the join-backfill read horizon (now − window) on the pinned single-filter `chathist`
   *  history consumer. Unset + `replay` ⇒ the full retained window; ignored when replay is off. */
  replayWindow?: string;
  /** Override the space default delivery class (SPEC §4, §7). See {@link DeliveryClass}. */
  deliveryClass?: DeliveryClass;
  /** One-line "what this channel is for". */
  description?: string;
  /** Longer "how to use it" — surfaced to joiners as advisory, attributed data. */
  instructions?: string;
}

/** Space-wide channel defaults, stored under {@link CHANNEL_DEFAULTS_KEY}. */
export interface ChannelDefaults {
  replay?: boolean;
  replayWindow?: string;
  /** Default delivery class for channels without an explicit one. Written at space creation from
   *  the deployment profile (local ⇒ `durable`, web ⇒ `live`); see {@link DeliveryClass}. */
  deliveryClass?: DeliveryClass;
}

/**
 * Durable-membership state (Plane-3, SPEC §7). One {@link MembershipRecord} per (concrete channel,
 * owner) in the privileged members registry KV.
 * - `live-confirmed` — the owner is live-subscribed (core-sub / boot durable); no Plane-3 backstop.
 *   Fan-out does NOT target these (their durability, if any, is the legacy tail until Stage 5).
 * - `durable-active` — a Plane-3 durable backstop is established for this (channel, owner). Fan-out
 *   targets these; the trusted reader re-authorizes each entry against the interval below.
 */
export type MembershipState = "live-confirmed" | "durable-active";

/**
 * A durable-membership record (privileged write only; agent-authored membership is forbidden —
 * it would self-authorize delivery + reads). Eligibility is by **CHAT stream sequence**, never
 * wall-clock: a `durable-channel` entry is deliverable to this owner iff
 * `joinCursor < seq <= leaveCursor` (open leave ⇒ no upper bound) — SPEC §7 L355-356. `leaveCursor`
 * present ⇒ this is a tombstone (kept through the retention horizon so late entries are denied
 * deterministically); a rejoin bumps {@link generation} and takes a fresh {@link joinCursor}.
 */
export interface MembershipRecord {
  /** A concrete channel, or a channel family such as `team.>` covering the durable-class channels under
   *  it (#5404). Never the root `>` or a pattern with `*`, which grant live breadth only. */
  channel: string;
  /** The subscribing **principal** in dot-form `<owner>.<actor>` (= `principalKey().key`) under the
   *  owner+actor grammar. NB: the field NAME is legacy — it holds the full principal (both tokens), not
   *  just the owner token and not an nkey. Membership is per-principal (a human's two agents are distinct
   *  members). Renaming the serialized field to `principal` is a KV-record migration, deliberately deferred. */
  owner: string;
  /** The member incarnation's lifecycle UID (SPEC §13.1). Membership rows are lifecycle-keyed
   *  (`<channel>/<owner>.<actor>.<uid>`), so the join/leave cursors ride the lifecycle and a
   *  same-alias successor starts unjoined; fan-out addresses the row's RECORDED lifecycle
   *  (`dinbox.<owner>.<actor>.<uid>`), never the alias's current occupant. */
  lifecycleUid: string;
  state: MembershipState;
  /** CHAT stream seq captured at join — durable eligibility is `seq > joinCursor`. */
  joinCursor: number;
  /** True only once activation catch-up has COMPLETED. A **completeness/reporting** flag, NOT a delivery
   *  gate: {@link durableEligible} is pure membership-interval, so a `durable-active` record routes
   *  in-interval immediately (no live message is lost during catch-up). `activated` instead gates what is
   *  REPORTED — `durableJoin` returns `durable:true` and `channelMembers()` lists the owner only once
   *  catch-up confirms; a join whose catch-up has not completed reports `durable:false` and stays
   *  hidden, and a retry reruns catch-up over the same window. Catch-up copies what the stream still
   *  holds and does not judge retention (SPEC §4). A tombstone preserves the `activated` it had at leave. */
  activated?: boolean;
  /** CHAT stream seq captured at leave — eligibility upper bound `seq <= leaveCursor`. Present ⇒
   *  tombstone. Absent ⇒ open membership (no upper bound). */
  leaveCursor?: number;
  /** Bumped each (re)join. Stale-write guard (with the KV revision CAS) + idempotency-key component
   *  for fan-out/catch-up (`<msgId>:<owner>:<generation>`). */
  generation: number;
  /** The privileged writer's id (audit; never an agent). */
  writerIdentity: string;
  /** Epoch ms of the last write (diagnostics only — eligibility is seq, never this). */
  updatedAt: number;
}

/**
 * A durable read-ACL record (privileged write only — the manager records it at mint; agent-authored
 * ACLs are forbidden, they would self-authorize reads). One per OWNER in the `cotal_acl_<space>` KV.
 * The delivery daemon's trusted reader re-authorizes each durable entry against `allowSubscribe`, and
 * validates a runtime durable-join against it (channel ∈ `allowSubscribe`). Written ATOMICALLY (a
 * single CAS put of the whole value) so a present record is always complete: a present
 * `allowSubscribe: []` is a known "reads nothing" decision (DROP), distinct from an ABSENT record
 * (unknown owner — DEFER, never drop).
 */
export interface AclRecord {
  /** The owner's current read ACL — the channels/patterns it may read (its `allowSubscribe`). */
  allowSubscribe: string[];
  /**
   * Ceiling from the last credential issue for this lifecycle. Written on create and on
   * `reissueAcl` (provision/remint); a plain `commitAcl` cannot raise it. Mediated history
   * authorizes against `allowSubscribe ∩ issuedAllowSubscribe` so a registry widen without a remint
   * cannot grant reads the effective broker credential does not (SPEC §9.6). The ceiling is process-
   * bound to remint (callers must only reissue alongside baking the list into the JWT), not crypto-
   * bound to credential bytes. Absent on pre-ceiling rows — readers treat missing as equal to
   * `allowSubscribe` (legacy).
   */
  issuedAllowSubscribe?: string[];
  /** Bumped each write; stale-write guard companion to the KV revision CAS. */
  revision: number;
  /** Epoch ms of the last write (diagnostics only). */
  updatedAt: number;
}

/**
 * A fan-out entry in an owner's mixed pre-auth inbox (`dinbox.<owner>`, Plane-3). The fan-out writer
 * copies one of these per eligible owner; the trusted reader re-authorizes it (`channel`+`seq` against
 * the membership interval for `durable-channel`, ACL-only for `live-mention`) before transferring the
 * embedded `msg` to the owner's DELIVER store. `seq`/`reason`/`generation` are the re-auth metadata;
 * the agent never sees this envelope (the trusted reader wraps `msg` + the authenticated channel in
 * a separately marked, versioned frame on `dlv.<owner>`).
 */
export interface Plane3Entry {
  msg: CotalMessage;
  /** Concrete channel the message was published on (the re-auth subject). */
  channel: string;
  /** The message's CHAT stream sequence (membership-interval re-auth). */
  seq: number;
  /** Why this owner was fanned to: a `durable` channel's member (interval-gated) vs a `live` channel
   *  `@mention` to an authorized target (ACL-only, no membership). */
  reason: "durable-channel" | "live-mention";
  /** The addressing row's membership generation (provenance and diagnostics; not part of the
   *  dedupe id, which is per message and lifecycle). */
  generation: number;
  /** The membership row that addressed a `durable-channel` copy when it is not `channel` itself: the
   *  family above it (`review.>`). Absent for the channel's own row. */
  row?: string;
  /** Set by the fan-out or catch-up writer when this copy's lifecycle was a mentioned target that
   *  passed the wake and read checks. Rides the single copy per (message, lifecycle), so a durable
   *  member who is also mentioned keeps the signal. */
  mentioned?: true;
}

/**
 * One agent's derived channel-membership record (the broker-authoritative graph feed, stored per-agent
 * in `cotal_membership_<space>` under {@link membershipKey}; privileged-write, admin/observer-read).
 * The UNION of the two halves the broker can prove: `live` core-subscriptions (from CONNZ) and `durable`
 * memberships (from the Plane-3 members registry). NOT self-reported — sourced from the broker, so it
 * shows silent readers and covers `live` channels that keep no enumerable roster. **Display-only**: it
 * MUST never be an input to any delivery / ACL / authorization decision (that bounds the writer's blast
 * radius to dashboard integrity).
 */
export interface ChannelMembership {
  /** Channel-subscription patterns from the broker's live connection view (CONNZ), **wildcards kept**
   *  (e.g. `team.>`) — expanded to concrete channels only by the consumer at read time, so a channel
   *  *creation* never rewrites a wildcard-subscriber's record. Empty when the agent has no live connection. */
  live: string[];
  /** Durable channels from the privileged members registry (authoritative for the durable arm, incl.
   *  reconnect-grace) — a member here whose presence is offline is "member, currently offline". A family
   *  row is kept as recorded (`team.>`), as `live` keeps wildcards; it stores copies only for the
   *  durable-class channels under it (#5404). */
  durable: string[];
  /** Epoch ms this record was last (re)written — a per-agent "last changed" caption. Feed-wide freshness
   *  is the separate {@link MEMBERSHIP_FEED_KEY} heartbeat (refreshed every poll); ordering is the native
   *  KV revision. */
  observedAt: number;
}

/** One agent's membership record keyed by its id — a {@link ChannelMembership} with the agent id folded
 *  in (the KV key), for the dashboard snapshot/SSE. */
export interface MembershipEntry extends ChannelMembership {
  /** The agent nkey (`card.id`) — resolve to name/role/status via presence at the dashboard. */
  id: string;
}

/** One membership-feed entry as `watchMembership` delivers it. `update` is false for the entries a
 *  (re)armed watch replays from the bucket's last values; every replay ends with one `replayed`
 *  change. A `member` change carries the decoded record on a PUT, and no record when the key was
 *  deleted or purged (or the record could not be decoded, the same entries `readMembership` skips). */
export type MembershipChange =
  | { type: "member"; id: string; operation: "PUT" | "DEL" | "PURGE"; revision: number; update: boolean; member?: MembershipEntry }
  | { type: "heartbeat"; revision: number; update: boolean; asOf?: number }
  | { type: "replayed"; revision: number };

/** The broker-sourced membership feed as the dashboard consumes it. */
export interface MembershipSnapshot {
  /** Feed freshness — epoch ms of the daemon's last successful poll (the heartbeat key). Undefined when
   *  the feed has never been written (no daemon / pre-feature space → the graph degrades to traffic-only). */
  asOf?: number;
  members: MembershipEntry[];
}

/** What a tool call does, as a client groups it: ACP's tool kinds (SPEC 13.19). */
export type ToolViewKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

/** A file a tool call reads or changes, with the line it starts at when the call names one. */
export interface ToolViewLocation {
  /** At most 4096 code points, never empty. */
  path: string;
  /** 1-based. */
  line?: number;
}

/** One file edit a tool call makes, as the call's own arguments state it. `oldText` is null for a
 *  file the call writes whole, and `newText` is empty for one it deletes. */
export interface ToolViewDiff {
  /** At most 4096 code points, never empty. */
  path: string;
  oldText: string | null;
  newText: string;
}

/**
 * How one tool call reads to a person (SPEC 13.19): `cotal.view` on that call's `TOOL_CALL_ARGS`
 * event on the payload rail. A connector builds it from the call's own arguments only. Closed: no
 * other key is allowed at any level. A title is at most 256 code points, a view names at most 64
 * locations and carries at most 64 diffs, and the whole view is at most 1 MiB as JSON.
 */
export interface ToolView {
  kind: ToolViewKind;
  /** One line for the call, never empty. */
  title: string;
  locations?: ToolViewLocation[];
  diffs?: ToolViewDiff[];
}

/** Reverse-DNS extension part kind, e.g. `com.acme.snapshot`.
 * @pattern ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ */
export type ExtensionPartKind = `${string}.${string}`;

/** Reference to bytes in the space's artifact store — SPEC §5's reserved slot, now defined. Bare
 *  (not reverse-DNS) because it is Cotal's own core primitive: extension kinds wrap EXTERNAL
 *  vocabularies, core kinds are the standard's own. The full contract, the guard, and the
 *  object-store digest boundary live in `artifact.ts`.
 *  @see ArtifactPart in ./artifact.js */
interface ArtifactPartShape {
  kind: "artifact";
  /** Human name, e.g. `coverage-report.html`. A publisher's claim, not a checked fact. */
  name: string;
  /** MIME type. A publisher's claim. */
  mediaType: string;
  /** `sha256:<hex>` over the raw bytes — the artifact's identity. The only self-verifying field. */
  digest: string;
  /** Size in bytes. A publisher's claim: a receiver must never preallocate from it. */
  size: number;
}

/** Any JSON value (SPEC §5): `null`, a boolean, a number, a string, an array, or an object whose
 * members are JSON values. `undefined` is not a JSON value — `JSON.stringify` omits the key carrying
 * it — so it is excluded at the top level, where it would drop the whole `data` key; an optional
 * member is allowed because serialization drops just that key. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined };

export type Part =
  | { kind: "text"; text: string }
  | { kind: "data"; data: JsonValue }
  | ArtifactPartShape
  | { kind: ExtensionPartKind; [key: string]: unknown };

export interface EndpointRef {
  id: string;
  name: string;
  role?: string;
}

interface CotalMessageBase {
  /** Unique message id. */
  id: string;
  /** Epoch ms. */
  ts: number;
  space: string;
  from: EndpointRef;
  /** Lowercased peer names called out within a `channel` message — a wake hint that also, on a
   *  `live` channel, routes a durable copy to each mentioned target **authorized to read that
   *  channel** (SPEC §4/§5). It never carries content outside the target's read ACL and is not a
   *  routing substitute for `channel`/`to`; the message still multicasts to the whole channel.
   *  Omitted when empty. */
  mentions?: string[];
  /** Exact mention principals `<owner>.<actor>`, at most MENTION_TARGETS_MAX, unique, in text order.
   *  A sender claim: the delivery daemon routes and flags copies only after its own wake and read
   *  checks. When present, including when empty, it replaces `mentions` name matching for routing.
   *  It grants nothing (no read, no membership). Omitted when the writer resolved no principals. */
  mentionIds?: string[];
  parts: Part[];
  /** Id of the message being replied to. */
  replyTo?: string;
  /** Conversation / thread correlation id. */
  contextId?: string;
}

/** A message on the mesh (chat / direct message for now; extensible to other families). */
export type CotalMessage =
  | (CotalMessageBase & {
      /** Channel name — multicast (broadcast to everyone on the channel). */
      channel: string;
      to?: never;
      toService?: never;
    })
  | (CotalMessageBase & {
      /** Instance id — unicast (direct to one specific endpoint). */
      to: string;
      channel?: never;
      toService?: never;
    })
  | (CotalMessageBase & {
      /** Service / role — anycast (any one instance of the service receives it). */
      toService: string;
      channel?: never;
      to?: never;
    });

/** A history row the drain VERIFIED — the read-side counterpart of {@link CotalMessage}, and
 *  what `channelHistory` / `dmHistory` / `multiChannelHistory` return (#1413). Checked before
 *  the row is returned: a usable string `id`, a full `from` (`id` and `name` strings, `role` a
 *  string when present), a finite number `ts`, a string `space`, `parts` whose every member is
 *  an object with a string `kind`, `mentions` an array of strings when present, `replyTo` and
 *  `contextId` strings when present, and the one route key the delivering subject carries
 *  (`channel`/`to`/`toService` derived from the SUBJECT, never the payload). A stored row
 *  failing any check does not appear in history at all — the alternative, returning it with
 *  the member silently `undefined` or in the wrong shape under the full type, is what this
 *  type exists to make unrepresentable.
 *
 *  One member is deliberately NOT held to the full `CotalMessage` shape: a `parts` member is
 *  checked readable (an object with a string `kind`), not validated by `isMessagePart`,
 *  because a pre-#1404 producer could publish `{kind:"data"}` without a `data` key and
 *  history must surface that row rather than drop it. A consumer iterating `parts` can
 *  therefore meet a part no Plane-3 guard admitted (never a null or non-object slot: those
 *  rows are dropped). */
export type HistoryMessage = CotalMessage;

/** The answer of `CotalEndpoint.dmHistoryOf`. `denied` is the broker refusing this credential the DM
 *  backlog, which only an `admin` credential may read, so it is never shown as an empty history. */
export type DmHistoryRead =
  | { readonly state: "read"; readonly items: HistoryMessage[] }
  | { readonly state: "denied"; readonly reason: string };

export type PresenceEvent =
  | { type: "join"; presence: Presence }
  /** Includes a first-seen sleeper, so the receiving roster can insert the full row. */
  | { type: "update"; presence: Presence }
  | { type: "offline"; presence: Presence };

/** Context delivered as the 3rd arg of a "message" event. `historical` marks a message
 *  replayed from a channel's backlog on join (a "catching up" block) vs a live message —
 *  so a joiner doesn't act on a resolved 2-hour-old thread as if it were live. */
export interface MessageMeta {
  historical: boolean;
  /** Authenticated message class, derived from the **delivering NATS subject** (NOT the
   *  forgeable payload routing fields `to`/`toService`). `channel` = multicast (chat.*),
   *  `dm` = unicast (inst.*), `anycast` = a role's work-queue (svc.*). This is the only
   *  trustworthy "how was this addressed to me" signal: a peer can put your id in payload
   *  `to`, but it cannot publish on your private DM subject — so directedness rides this,
   *  never the payload. */
  kind: "channel" | "dm" | "anycast";
  /** Only on a Plane-3 durable delivery (DLV). Read from the trusted reader's `Cotal-Delivery-Reason`
   *  header, which only the delivery daemon writes. `mention`: the daemon routed or flagged this copy
   *  because the authenticated sender named this principal and both checks passed. `durable-channel`:
   *  a member copy with no mention. Absent means unknown, never "not mentioned" (live, DM, anycast,
   *  history, or an older daemon). */
  deliveryReason?: "mention" | "durable-channel";
}

/** Data part key used by delivery for a bodyless plugin channel mention. */
export const PLUGIN_MENTION_POINTER_KEY = "cotalPluginMention";

/** A bodyless reference to one post on the plugin history rail. */
export type PluginMentionPointer = { channel: string; message: string; seq: number };

/**
 * Delivery control handed to "message" listeners alongside each {@link CotalMessage}.
 * The message stays on its JetStream stream until {@link Delivery.ack} is called — so
 * ack ONLY once the message has actually been surfaced (printed, injected, handled).
 * A crash before ack redelivers it.
 */
export interface Delivery {
  /** Mark the message handled; advances this reader's bookmark so it won't redeliver. */
  ack(): void;
  /** Decline for now; the message redelivers (e.g. couldn't surface it yet). */
  nak(): void;
  /** Whether {@link ack} actually COMMITS this copy (durable backstop / JetStream, at-least-once)
   *  or is a no-op (live core-sub / history backfill, at-most-once). A receiver coalescing a
   *  cross-path duplicate must NOT downgrade a durable ack to a live no-op — else the durable copy
   *  is never committed, JetStream redelivers it, and it double-surfaces. See {@link DeliveryClass}. */
  durable: boolean;
  /** A durable copy's redelivery state, read from the broker and never from the payload. Absent on
   *  a live copy, which nothing redelivers. The broker hands an unacked copy to another reader of its
   *  consumer once `ackWaitMs` passes without an ack or a `working()` call, which restarts that wait
   *  (JetStream's in-progress ack). `deliveryCount` is 1 on the first delivery. */
  redelivery?: { deliveryCount: number; ackWaitMs: number; working(): void };
  /** Present on a role request delivered on an auth mesh: record this reader's take of THIS copy
   *  with the delivery daemon before the request is shown (SPEC §8.1). Showing a request whose take
   *  did not succeed breaks its sender's cancel. */
  take?: () => Promise<AnycastTakeOutcome>;
}

/** The outcome of a holder's take of one role request (SPEC §8.1). A `drop` refusal means the copy
 *  must never be shown: the sender cancelled it, another holder took a later delivery of it, it left
 *  the queue, or it is not the request the copy claims. Any other refusal means the take could not
 *  be decided now, and the copy is held and asked about again. */
export type AnycastTakeOutcome =
  | { taken: true }
  | { taken: false; drop: true; reason: "cancelled" | "taken" | "gone" | "mismatch"; detail: string }
  | { taken: false; drop: false; reason: "daemon-busy" | "daemon-down" | "daemon-outdated" | "credential-outdated"; detail: string };

/** Control-plane request/reply (e.g. CLI → manager). */
export interface ControlRequest {
  op: string;
  args?: Record<string, unknown>;
  from: EndpointRef;
}

export type ControlRequestInit = Omit<ControlRequest, "from"> & { from?: EndpointRef };

export interface ControlReply {
  ok: boolean;
  data?: unknown;
  error?: string;
  /** The endpoint's error code when the reply carried one. A caller that decides on a refusal keys
   *  on it, because the message is rendered prose and the code is the only stable half. */
  code?: string;
  /** Effect outcome carried by the endpoint reply or envelope error. Absent means unknown. */
  outcome?: EpEffectOutcome;
  /** Structured §13.3 details when the manager named a cause the string cannot carry
   *  (lifecycle-blocked spawn refusals, #873). Optional so every existing `{ok,error}`
   *  producer stays valid. */
  details?: Array<{ kind: string; [key: string]: unknown }>;
}
