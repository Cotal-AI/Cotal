/**
 * v0.4 endpoint control-surface grant grammar (SPEC §13.9 matrix, caller + serve rows) — the
 * capability → exact allow-list builders `permissionsFor` mints from. Default-deny throughout:
 * every row is an exact-arity literal form from the §13.9 matrix; no builder emits a wildcard
 * that admits subjects outside the §13.2 grammar.
 *
 * SCOPE: the SUBJECT-space rows (core publish/subscribe grants). The `$JS.API` rows of the
 * matrix (canonicalizer/effects/pool/reader durables) bind to the §13.12 stream names and land
 * with that binding; the serve PROFILE that carries these rows to an endpoint daemon lands with
 * the service registry machinery.
 */
import { spacePrefix } from "./subjects.js";
import { epcStreamName } from "./endpoint-binding.js";
import {
  endpointToken, assertCommandToken, assertLifecycleToken, assertBoundedOwner,
  type EpCaller, type EpTarget, type PrincipalAuthority,
  epCallerReplyFilter, epResponderReplyPattern, epResponderIssuedReplyPattern, epClassQueueGroup,
  epPlaneTokens, callerRailTokens, callerTokens, epGoalProgressGrantRow, EP_RAIL_V1,
  EP_PRINCIPAL_ROUTE, EP_PRINCIPAL_REPLY_ROUTE, epPrincipalCallerReplyFilter,
  parseEpSubject,
} from "./endpoint-subjects.js";
import { AGENT_CLUSTER, AGENT_ENDPOINT } from "./agent-endpoint.js";
import { MANAGER_AGENT_APP_ACCOUNT_COMMAND, MANAGER_AGENT_APP_MANAGE_COMMAND, MANAGER_SKILL_COMMANDS } from "./manager-skill-commands.js";
import { ARTIFACTS_COMMANDS, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_LIST_COMMAND } from "./artifacts-contract.js";
import { REGISTRY_RESERVED_ENDPOINTS, REGISTRY_RESOLVE_GRANT } from "./registry-contract.js";

/** A minted request capability: one endpoint command a caller may invoke, on the named rails.
 *  `routes` defaults to `["one"]`; `instanceId` additionally pins the instance form to exactly
 *  that instance. A TARGETED capability carries its authorization mode with the target tokens
 *  LITERAL as minted (§13.2): `owner`/`child` pin the caller's own owner; `any`/`ledger` may pin
 *  `"*"` (mintable only under operator/admin policy — enforced by the minting authority, not
 *  here); `handle` pins the full redemption triple and is never a standing capability (the
 *  standing rollup {@link epCallerGrantRows} refuses it; only the §13.6 redemption path builds
 *  handle rows, through {@link epRequestGrantRows} directly). */
export interface EpCapability {
  endpoint: string;
  command: string;
  routes?: ("one" | "all")[];
  instanceId?: string;
  /** Emit only the exact instance route. Requires `instanceId`; used by a manager-bound caller
   *  whose credential must never retain the class or scatter rails. */
  instanceOnly?: boolean;
  target?: EpTarget;
  /** Also grant the matching journal-submission append row (`epj`, §13.9 matrix). */
  journal?: boolean;
}

/** Grant-row token block for a capability's authz/target segment, enforcing the §13.2 minting
 *  rules per mode: `owner`/`child` standing mints pin `<tOwner>` to the caller's own owner
 *  (never a wildcard, never a foreign owner); `any`/`ledger` accept a literal `"*"` (mintable
 *  only under operator/admin policy — enforced by the minting authority, not here) or a
 *  validated owner token; `handle` validates the full redemption triple. Every concrete token
 *  routes through the same validator the subject builders use, so a grant row can never carry
 *  a smuggled `.`/`*`/`>` that widens the minted permission beyond the grammar. */
function targetGrantTokens(target: EpTarget, caller: EpCaller): string[] {
  if (target.mode === "self") return ["self"];
  if (target.mode === "handle" || target.mode === "exact")
    return [target.mode, assertBoundedOwner(target.tOwner, "target owner"), assertBoundedOwner(target.tActor, "target actor"), assertLifecycleToken(target.tUid, "target lifecycleUid")];
  if (target.mode === "any" || target.mode === "ledger")
    return [target.mode, target.tOwner === "*" ? "*" : assertBoundedOwner(target.tOwner, "target owner")];
  if (target.tOwner !== caller.owner)
    throw new Error(`an "${target.mode}"-mode grant pins the target owner to the caller's own owner (SPEC 13.2); got "${target.tOwner}" for caller owner "${caller.owner}"`);
  return [target.mode, assertBoundedOwner(target.tOwner, "target owner")];
}

/** The caller's grant-row block: the triple, plus the generation on the versioned rail (SPEC
 *  13.15). Built by the SAME validator chain the subject builders use, so a minted row and the
 *  subject a client emits under it can never disagree on where the generation sits. */
function callerBlock(caller: EpCaller): string {
  return callerRailTokens(caller).join(".");
}

/** The caller's block on the planes that are NOT versioned: `epj` submissions and `epe` goal
 *  progress carry the triple alone (§13.2 subject table), whatever rail the caller requests on.
 *  A row minted with the generation here would name a subject nothing publishes: the endpoint
 *  emits progress under the goal's caller triple, and the client submits journal work the same
 *  way, so an issued caller would hold a journal row it cannot use and never hear its own
 *  goal's terminal. */
function callerTriple(caller: EpCaller): string {
  return callerTokens(caller).join(".");
}

/** The `ep` plane prefix of a caller's request rows: `ep.v1` for an issued caller, `ep` for a
 *  legacy one. A legacy credential therefore holds NO row on the versioned rail, and an issued
 *  credential holds NO row on the legacy one: the two rails are disjoint at the broker. */
function plane(caller: EpCaller): string {
  return epPlaneTokens(caller).join(".");
}

/** Request-publish rows for one capability (§13.9 "Request publish"): per route,
 *  `ep.{one,all}.<endpoint>.<command>[.<mode>[.<target…>]].<cO>.<cA>.<cUid>.*` and the
 *  instance-pinned form when `instanceId` is set. The nonce is the only wildcard token. */
export function epRequestGrantRows(space: string, cap: EpCapability, caller: EpCaller): string[] {
  const e = endpointToken(cap.endpoint);
  const cmd = assertCommandToken(cap.command);
  const mid = cap.target ? `.${targetGrantTokens(cap.target, caller).join(".")}` : "";
  const tail = `${mid}.${callerBlock(caller)}.*`;
  if (cap.instanceOnly && cap.instanceId === undefined)
    throw new Error(`an instance-only capability on "${cap.endpoint}.${cap.command}" requires instanceId`);
  const rows = cap.instanceOnly ? [] : (cap.routes ?? ["one"]).map((r) => `${spacePrefix(space)}.${plane(caller)}.${r}.${e}.${cmd}${tail}`);
  if (cap.instanceId)
    rows.push(`${spacePrefix(space)}.${plane(caller)}.inst.${e}.${assertLifecycleToken(cap.instanceId, "instanceId")}.${cmd}${tail}`);
  return rows;
}

/** Journal-submission append row (§13.9 "Journal submission append"): the same authz/target
 *  block as the request forms, caller-pinned, no nonce. Explicitly untrusted input (§13.4). */
export function epJournalGrantRow(space: string, cap: EpCapability, caller: EpCaller): string {
  const mid = cap.target ? `.${targetGrantTokens(cap.target, caller).join(".")}` : "";
  return `${spacePrefix(space)}.epj.${endpointToken(cap.endpoint)}.${assertCommandToken(cap.command)}${mid}.${callerTriple(caller)}`;
}

/** The caller's reply-rail read row (§13.9 "Reply subscribe"): its own rail only, exact arity. */
export function epCallerReplyGrantRow(space: string, caller: EpCaller): string {
  return epCallerReplyFilter(space, caller);
}

/** All caller-side rows for a capability set: request-publish (+ optional journal) into
 *  `pub.allow`, the reply rail (+ the per-goal progress read for GOAL-BEARING capabilities) into
 *  `sub.allow`. This is the STANDING rollup (`permissionsFor` mints long-lived credentials from
 *  it), so a `handle`-mode capability is refused here: handle rows are redemption-minted only
 *  (§13.2/§13.6), built by the redemption path through {@link epRequestGrantRows} directly.
 *  A goal-bearing capability ({@link GOAL_BEARING_COMMANDS}: spawn/launch) adds ONE per-endpoint
 *  {@link epGoalProgressGrantRow} — the caller may follow its OWN goal to terminal;
 *  it is the one read an invoke implies, because the subject pins the caller's own triple. Still
 *  NOT included: any OTHER `epe` subtree — those are minted per read capability by the granting
 *  authority (Appendix B), not implied by an invoke. */
export function epCallerGrantRows(
  space: string,
  caps: EpCapability[],
  caller: EpCaller,
): { pub: string[]; sub: string[] } {
  const pub: string[] = [];
  const progressEndpoints: string[] = [];
  for (const cap of caps) {
    if (cap.target?.mode === "handle")
      throw new Error(`a "handle"-mode capability on "${cap.endpoint}.${cap.command}" is redemption-minted only (SPEC 13.2), never a standing capability`);
    if (cap.target?.mode === "exact")
      throw new Error(`an "exact"-mode capability on "${cap.endpoint}.${cap.command}" is minted only through its owning profile (SPEC 13.2), never a standing capability`);
    pub.push(...epRequestGrantRows(space, cap, caller));
    if (cap.journal) pub.push(epJournalGrantRow(space, cap, caller));
    if (GOAL_BEARING_SET.has(cap.command) && !progressEndpoints.includes(cap.endpoint)) progressEndpoints.push(cap.endpoint);
  }
  const sub = caps.length ? [epCallerReplyGrantRow(space, caller)] : [];
  for (const e of progressEndpoints) sub.push(epGoalProgressGrantRow(space, e, caller));
  return { pub, sub };
}

// ---- the Appendix-B BASELINE capability set (SPEC Appendix B "Agent", §13.9 agent row) ------------
// "every agent gets the baseline set (`describe` on all endpoints; the delivery endpoint's durable
// join/leave/list commands; self-targeted lifecycle commands with authz-mode `self`); the `spawn`
// capability adds the manager endpoint's lifecycle commands with authz-mode `owner`". The v0.4
// command NAMES map the served v0.3 ops 1:1: ctl.delivery durableJoin/durableLeave/listMemberships
// → delivery `join`/`leave`/`list` (untargeted: they act on the caller's own memberships, carried
// by the pinned caller triple, no target block); the self-service control tier serves exactly
// no-name self `stop` → manager `stop` with mode `self`; caller-bound `run-answer` also rides self
// mode so a baseline seat can answer only through the manager's addressed-pause check; the privileged tier's spawn/stop/despawn/
// attach → the owner-mode spawn set. These names become the served v0.4 endpoint surfaces when the
// daemons register them; minting them ahead of serving is default-deny-safe (an unserved request
// form is a no-responder, never authority).

/** The delivery endpoint's baseline command names (Appendix B: "durable join/leave/list").
 *  All four command vocabularies below are RUNTIME-frozen (TS `as const` is type-level only)
 *  and the capability builders consult PRIVATE module-load snapshots, never these live
 *  exports: a post-import `push("attach")` here would otherwise widen every subsequently
 *  minted agent grant (the afa715b identity-vs-integrity class, executed repro). */
export const BASELINE_DELIVERY_ENDPOINT = "delivery";
export const BASELINE_DELIVERY_COMMANDS = Object.freeze(["join", "leave", "list"] as const);
/** The manager endpoint's self baseline and the spawn-capability owner-mode lifecycle
 *  set. Self mode reaches the caller's OWN incarnation and nothing else: the no-name self stop
 *  (the v0.3 self-service tier's only op), the two halves of the run-turn relay, a once seat's
 *  report that its task's handoff was not confirmed, and `run-answer`.
 *  The answer handler narrows a baseline seat to the open pause named by its own pending relay.
 *  The relay commands are in the baseline because
 *  the manager pushes nothing into a seat: without the pull row, a seat on an auth mesh is
 *  broker-denied at its first `turn-pending` and the relay is silently dead for every spawned
 *  agent (measured: the connector reads the denial as "no manager here" and stays quiet). */
export const BASELINE_LIFECYCLE_ENDPOINT = "manager";
export const BASELINE_SELF_LIFECYCLE_COMMANDS = Object.freeze(["stop", "turn-participate", "turn-pending", "turn-yield", "turn-unconfirmed", "run-answer"] as const);
/** `spawn` is CREATION: a virgin spawn has no target lifecycle UID or current mapping yet, so it
 *  CANNOT ride owner mode (§13.2 owner mode resolves a body `{owner, actor, lifecycleUid}` against
 *  the CURRENT mapping — there is nothing to resolve for a not-yet-existing child). It is minted
 *  UNTARGETED; the child-owner ceiling is the authenticated caller's own owner, carried by the
 *  pinned caller triple. `despawn` (terminal) and `attach` (interactive) act on an EXISTING agent,
 *  so they ride owner mode. Owner-mode `stop` is DELIBERATELY ABSENT: on the v0.3 surface a named
 *  stop and a despawn both free-slot + deprovision, so an owner-mode `stop` would be a wire synonym
 *  of `despawn` (distsys) — one owner-mode terminal command keeps the vocabulary single. Self-`stop`
 *  stays in the BASELINE (the v0.3 self-service tier's only op); it is the lighter self-halt.
 *  `input` (type into the seat) is DELIBERATELY ABSENT from this set, and the reasoning is worth
 *  keeping because the obvious argument for including it is false. That argument runs: owner-mode
 *  `attach` already reaches the same pty through `AttachSession.write`, so granting `input` adds
 *  nothing. It does not reach it. `attach` returns a §13.6 grant, and REDEEMING one needs a
 *  `session-caller` credential carrying `eps.<endpoint>.<sessionId>.<epoch>.in`, which this profile
 *  does not hold and cannot mint, because minting reads the space signing seed. Executed: a
 *  spawn-capability credential's minted JWT carries the owner-mode `attach` request row and ZERO
 *  `eps.` rows, so its holder can ask for a grant it can never use.
 *
 *  What that leaves is a genuine widening, and on a user mesh it is not bounded by "your own
 *  children": {@link authorizeNamedControl}'s owner-domain arm admits any agent under the caller's
 *  owner, spawned by anyone. So a spawn-scoped agent would gain blind WRITE into a sibling's
 *  harness, a seat whose command line it did not choose. It can already `despawn` that sibling,
 *  but killing a peer is denial; typing into a peer is control of it, and the two are different in
 *  kind. `input` therefore rides the operator instrument set only
 *  ({@link operatorInstrumentCapabilities}), where the holder is already the administrative
 *  authority for the domain.
 *
 *  `resolve-agent` rides with `spawn` wherever it is minted: it answers which harness that
 *  caller's `spawn` would launch, which a `spawn` holder already learns by spawning, and a
 *  detached resume needs the answer before it carries the session. */
export const SPAWN_CREATE_COMMANDS = Object.freeze(["spawn", "resolve-agent"] as const);
export const SPAWN_OWNER_LIFECYCLE_COMMANDS = Object.freeze(["despawn", "sleep", "wake", "attach"] as const);
/** The commands that WRITE INTO a seat, granted into operator-authorized credentials and never to an
 *  agent; a person's own manager view holds `input` and `interrupt` in owner mode through
 *  {@link PERSON_SEAT_COMMANDS} (see the note above for why `input` is not in the spawn set; `interrupt` writes one key into the
 *  same terminal and rides with it, so it grants no agent new reach; `turn` is the same authority
 *  through a different door: a run's turn is a payload the seat is shown and works on, and the run
 *  driver submits it under its own operator instrument, so it rides the same placement). Both
 *  modes are minted here, unlike `despawn`/`attach`, whose owner-mode rows an operator inherits
 *  from the spawn set: with these absent from that set an operator would otherwise hold the
 *  any-mode row and not the owner-mode one, and the CLI rides OWNER reach on a user mesh (a
 *  bearer's one deterministic path), as does the run driver's `turn`. Granting only `any` would
 *  leave `cotal input`, and every run that turns a seat, broker-denied on exactly the mesh mode
 *  the feature is for. Measured: no profile carried a `turn` row at all until it joined this set,
 *  so a run on an auth mesh had its every turn submit dropped at the broker. */
export const OPERATOR_SEAT_COMMANDS = Object.freeze(["input", "interrupt", "turn"] as const);
/** The commands a PERSON's own sign-in holds over every agent under their owner (SPEC 13.21): stop or
 *  attach to one, type into it, interrupt it and read which conversation it holds. A person controls their own agents whatever else
 *  their grant says, so no scope token gates these. The rows ride owner mode pinned to the person's
 *  own owner, and the auth callout mints them from the ledger row's kind, never from a scope token,
 *  so a person cannot hand them to the agents they spawn. `turn` stays with the run driver's
 *  operator instrument. */
export const PERSON_SEAT_COMMANDS = Object.freeze(["despawn", "stop-keep-chat", "agent-session", "sleep", "wake", "attach", "input", "interrupt"] as const);
/** Untargeted manager endpoint additions for the `spawn` capability: persona writes, persona-catalog
 *  reads, per-agent inspection, and goal outcome reads. Each command's responder enforces its
 *  caller scope. */
export const SPAWN_SERVICE_COMMANDS = Object.freeze(["define-persona", "remove-persona", "inspect", "list-personas", "show-persona", "goal-result"] as const);
/** The `run` capability's commands (SPEC 14.3): the manager-hosted workflow-run surface. The
 *  writes start a run, take one over and answer its open pause, and the keyed pair starts a run
 *  under a submission ID and reads that submission's binding; the two reads list runs and render
 *  one run's record and journal. All UNTARGETED: a run is not an agent, so no target
 *  block names it, and the manager scopes what a caller may see by the run's own record.
 *  A program can `spawn`, so the `run` capability implies the spawn set as well
 *  ({@link runCallerCapabilities}): a caller that may start a program that spawns may spawn. */
export const RUN_WRITE_COMMANDS = Object.freeze(["run-start", "run-resume", "run-start-keyed", "run-submission-status", "run-cancel"] as const);
export const RUN_ANSWER_COMMAND = "run-answer" as const;
export const RUN_READ_COMMANDS = Object.freeze(["run-status", "run-ps"] as const);
/** A static manager's chat-session admission and retirement. Both MINT or END a credential for a
 *  fresh session principal, so they ride the operator instrument tiers only, beside
 *  `define-persona`. They are deliberately ABSENT from {@link SPAWN_CREATE_COMMANDS} and every
 *  agent rollup: there, every spawn-capable agent could mint chat leaves. */
export const CHAT_SESSION_COMMANDS = Object.freeze(["chat-session-open", "chat-session-retire"] as const);

// ---- operator INSTRUMENT capability sets (the 1c grant-migration table's admin row) --------------
/** The actor capability that grants one pinned Manager's machine-vitals read. */
export const MANAGER_VITALS_SCOPE = "machine-vitals" as const;
export const MANAGER_VITALS_COMMAND = "vitals" as const;
/** Dedicated scope and command for a single computer's application inventory. */
export const MANAGER_AGENT_APPS_SCOPE = "agent-apps" as const;
export const MANAGER_AGENT_SKILLS_SCOPE = "agent-skills" as const;
/** Installing, updating and removing agent apps on a person's own computer. Reading their versions is {@link MANAGER_AGENT_APPS_SCOPE}. */
export const MANAGER_AGENT_APPS_MANAGE_SCOPE = "agent-apps-manage" as const;
/** Signing an agent app in and out on a person's own computer, and giving it an API key. {@link MANAGER_AGENT_APPS_MANAGE_SCOPE} doesn't confer it. */
export const MANAGER_AGENT_APPS_ACCOUNT_SCOPE = "agent-apps-account" as const;
export { MANAGER_SKILL_COMMANDS, MANAGER_AGENT_APP_MANAGE_COMMAND, MANAGER_AGENT_APP_ACCOUNT_COMMAND };
/** Scopes for a person's own signed-in view of one Manager (SPEC 13.22). */
const PERSON_MANAGER_SCOPES = [MANAGER_AGENT_SKILLS_SCOPE, MANAGER_AGENT_APPS_MANAGE_SCOPE, MANAGER_AGENT_APPS_ACCOUNT_SCOPE] as const;
/** The scope of a person's own view that a Manager command needs, or undefined for any other command. */
export function personManagerScope(command: string): typeof PERSON_MANAGER_SCOPES[number] | undefined {
  if ((MANAGER_SKILL_COMMANDS as readonly string[]).includes(command)) return MANAGER_AGENT_SKILLS_SCOPE;
  if (command === MANAGER_AGENT_APP_ACCOUNT_COMMAND) return MANAGER_AGENT_APPS_ACCOUNT_SCOPE;
  return command === MANAGER_AGENT_APP_MANAGE_COMMAND ? MANAGER_AGENT_APPS_MANAGE_SCOPE : undefined;
}
/** No managed agent holds one of the scopes that a person's own view of a Manager needs. */
export function refusePersonManagerScopes(scope: readonly string[]): void {
  const held = PERSON_MANAGER_SCOPES.find((name) => scope.includes(name));
  if (held) throw new Error(`The ${held} scope is only for a signed-in person.`);
}
/** A row whose whole scope is {@link MANAGER_AGENT_SKILLS_SCOPE} serves the skill commands of one Manager and
 *  nothing else: its only view is `manager-caller`, with `describe` and {@link MANAGER_SKILL_COMMANDS} (SPEC 13.22). */
export function isSkillsOnlyScope(scope: readonly string[] | undefined): boolean {
  return scope !== undefined && scope.length > 0 && scope.every((token) => token === MANAGER_AGENT_SKILLS_SCOPE);
}
export const MANAGER_SET_LIMITS_COMMAND = "set-limits" as const;

/** The manager endpoint's read commands (`manager.read` class). */
export const MANAGER_READ_COMMANDS = Object.freeze(["status", "ps", "slots", "inspect", "models", "list-personas", "show-persona", "goal-result"] as const);
/** The manager endpoint's admin-class commands (`manager.admin`): capability-only and untargeted.
 *  The broker grant (who holds the row) is the boundary. These rows are minted into the operator
 *  instruments and into a credential that holds the `admin` capability, and never into the
 *  baseline, `spawn`, or `run` sets. */
export const MANAGER_ADMIN_COMMANDS = Object.freeze([
  "purge", "launch",
  "resume-preserved", "commit-resume", "finalize-resume",
  "prepare-preservation", "commit-preservation", "abort-preservation",
  "transcript-receive",
] as const);

/** The ACTION commands (§13.6): submitting one accepts a GOAL, so the caller may follow its OWN
 *  goal progress. `spawn` (create) and `launch` (manifest) both serve as actions on
 *  the manager endpoint; a caller holding one of these capabilities is granted the
 *  per-goal live-progress read for that endpoint ({@link epGoalProgressGrantRow}), the one read an
 *  invoke DOES imply because it is bounded to the caller's OWN goal subtree. */
export const GOAL_BEARING_COMMANDS = Object.freeze(["spawn", "launch"] as const);
const GOAL_BEARING_SET: ReadonlySet<string> = new Set(GOAL_BEARING_COMMANDS);

/** RETRY SAFETY (§13.2): commands a client may execute a SECOND time after a responded-but-unbound
 *  split, because a second execution is observably indistinguishable from one. Read only by
 *  {@link isRepeatSafeCommand}, for `Endpoint.invokeService`.
 *
 *  An allowlist rather than a denylist so it fails CLOSED: an unclassified command surfaces the
 *  split to its caller instead of running twice. A denylist would auto-retry the next admin command
 *  someone adds above, silently.
 *
 *  Keyed by endpoint, not by bare command name, because `invokeService` is endpoint-agnostic: a
 *  flat name list would hand a third-party endpoint's `list` or `ps` a judgement made about the
 *  manager's. An unknown endpoint has no repeat-safe commands.
 *
 *  Written out literally rather than derived from {@link MANAGER_READ_COMMANDS}, because retry
 *  safety and grant tiers answer different questions and must be able to disagree. `models` is the
 *  case that forces it: it reads a catalog unless called with `{refresh: true}`, which shells out
 *  and rewrites a cache, so the answer turns on an ARGUMENT this table cannot see. Per-command
 *  argument rules here would be the fail-open shape again, so `models` is simply not listed.
 *  Convergence is not sufficient either: `despawn` converges, but its second run despawns whatever
 *  now holds the name.
 *
 *  **THIS TABLE MUST NOT SURVIVE `protocol.v: 2`.** §13.7 `effect` is the command author's own
 *  declaration, and allowlist-says-safe could then contradict author-declares-`write`. It cannot
 *  reach the wire in this tree — `endpoint-serve.ts` pins the descriptor to `v: { const: 1 }` — so
 *  this table stands in for a field no responder here can emit rather than competing with one, and
 *  it derives nothing from a descriptor, which is the part §13.7 forbids. `smoke:unfenced-responder`
 *  tripwires that pin so the version cannot move without this table being named. */
export const REPEAT_SAFE_COMMANDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [BASELINE_LIFECYCLE_ENDPOINT]: Object.freeze(["status", "ps", "slots", "inspect", "list-personas", "show-persona", "run-status", "run-ps", "goal-result"]),
  [BASELINE_DELIVERY_ENDPOINT]: Object.freeze(["list"]),
  [ARTIFACTS_ENDPOINT]: Object.freeze([ARTIFACTS_LIST_COMMAND, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND]),
});
/** `describe` is a read on every endpoint by construction, so it is repeat-safe without one: no
 *  handler can be attached to it (`serveEndpoint` throws on any def naming it, and a cluster
 *  document declaring it is invalid at registration), and the machinery builds the answer. The
 *  residual: it is authorization-scoped, so a future `describe` that consumed a grant or quota
 *  would be a write and this line would be wrong. */
const REPEAT_SAFE_ANY_ENDPOINT = "describe";
// PRIVATE module-load snapshot: the predicate reads THIS, never the live export, so a post-import
// mutation of the exported table cannot widen what the client is willing to run twice.
const REPEAT_SAFE_SNAP: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(REPEAT_SAFE_COMMANDS).map(([endpoint, commands]) => [endpoint, new Set(commands)]),
);
/** True only for a command whose re-execution is observably harmless on THAT endpoint
 *  ({@link REPEAT_SAFE_COMMANDS}). An unknown endpoint, or an unlisted command, is not repeat-safe:
 *  the intended default, not an oversight. */
export function isRepeatSafeCommand(endpoint: string, command: string): boolean {
  if (command === REPEAT_SAFE_ANY_ENDPOINT) return true;
  return REPEAT_SAFE_SNAP.get(endpoint)?.has(command) === true;
}

// PRIVATE module-load snapshots of the command vocabularies: the builders below map over THESE,
// never the live exports, so the minted surface survives even a hypothetical defeat of the
// freezes above (the seam-snapshot half of the afa715b closure pattern).
const DELIVERY_COMMANDS_SNAP = Object.freeze([...BASELINE_DELIVERY_COMMANDS]);
const SELF_LIFECYCLE_SNAP = Object.freeze([...BASELINE_SELF_LIFECYCLE_COMMANDS]);
const SPAWN_CREATE_SNAP = Object.freeze([...SPAWN_CREATE_COMMANDS]);
const SPAWN_OWNER_SNAP = Object.freeze([...SPAWN_OWNER_LIFECYCLE_COMMANDS]);
const OPERATOR_SEAT_SNAP = Object.freeze([...OPERATOR_SEAT_COMMANDS]);
const PERSON_SEAT_SNAP = Object.freeze([...PERSON_SEAT_COMMANDS]);
const SPAWN_SERVICE_SNAP = Object.freeze([...SPAWN_SERVICE_COMMANDS]);
const RUN_WRITE_SNAP = Object.freeze([...RUN_WRITE_COMMANDS]);
const RUN_READ_SNAP = Object.freeze([...RUN_READ_COMMANDS]);
const CHAT_SESSION_SNAP = Object.freeze([...CHAT_SESSION_COMMANDS]);
const MANAGER_READ_SNAP = Object.freeze([...MANAGER_READ_COMMANDS]);
const MANAGER_ADMIN_SNAP = Object.freeze([...MANAGER_ADMIN_COMMANDS]);

/** `describe` on ALL endpoints (Appendix B / §13.9 "describe by default"): the ONE
 *  subject-wildcard request form in the caller grammar,
 *  `ep.one.*.describe.<cO>.<cA>.<cUid>.*` — the endpoint token is the wildcard, the command is
 *  the literal reserved `describe`, and the caller triple stays pinned. DELIBERATELY not an
 *  {@link EpCapability} (whose endpoint is a validated literal): a wildcard-endpoint capability
 *  would generalize to arbitrary commands, and the baseline is the only place the wildcard form
 *  is normative. Untargeted only — describe is constructed untargeted on every serve
 *  (§13.7), so no authz/target block ever appears in the row. */
export function epDescribeAllGrantRow(space: string, caller: EpCaller): string {
  return `${spacePrefix(space)}.${plane(caller)}.one.*.describe.${callerBlock(caller)}.*`;
}

/** The reserved class `describe` forms on the caller's own rail (SPEC 13.7). */
export function epReservedDescribeGrantRows(space: string, caller: EpCaller): string[] {
  return REGISTRY_RESERVED_ENDPOINTS.filter(endpoint => endpoint !== "tool-results")
    .flatMap(endpoint => epRequestGrantRows(space, { endpoint, command: "describe" }, caller));
}

/** The baseline {@link EpCapability} set every agent holds (Appendix B) beyond the wildcard
 *  describe row: delivery join/leave/list (untargeted) + self-mode lifecycle. When the trusted
 *  static launcher supplies its instance, only those six self rows move from class to that exact
 *  instance. */
export function baselineCallerCapabilities(managerInstanceId?: string): EpCapability[] {
  const self = SELF_LIFECYCLE_SNAP.map((command) => ({
    endpoint: BASELINE_LIFECYCLE_ENDPOINT,
    command,
    target: { mode: "self" } as const,
    ...(managerInstanceId === undefined ? {} : { instanceId: managerInstanceId, instanceOnly: true as const }),
  }));
  return [
    ...DELIVERY_COMMANDS_SNAP.map((command) => ({ endpoint: BASELINE_DELIVERY_ENDPOINT, command })),
    ...self,
  ];
}

/** Whether `command` is one of the baseline self lifecycle commands. The private snapshot keeps
 *  routing decisions on the same immutable vocabulary the grant builder mints. */
export function isBaselineSelfLifecycleCommand(command: string): command is typeof BASELINE_SELF_LIFECYCLE_COMMANDS[number] {
  return (SELF_LIFECYCLE_SNAP as readonly string[]).includes(command);
}

/** Replace every baseline self lifecycle capability in `caps` with the exact launcher instance
 *  form, leaving every unrelated explicit capability byte-for-byte equivalent. */
export function pinBaselineSelfLifecycleCapabilities(caps: EpCapability[], managerInstanceId: string): EpCapability[] {
  const instanceId = assertLifecycleToken(managerInstanceId, "managerInstanceId");
  return caps.map((cap) => cap.endpoint === BASELINE_LIFECYCLE_ENDPOINT && cap.target?.mode === "self" && isBaselineSelfLifecycleCommand(cap.command)
    ? { ...cap, instanceId, instanceOnly: true }
    : cap);
}

/** True when request grants route the caller's own turn-pending call only to this Manager
 *  instance. Parsing through the endpoint subject grammar keeps both request rails aligned with
 *  the builders that emit them. */
export function hasPinnedBaselineTurnPendingRoute(rows: readonly string[], managerInstanceId: string): boolean {
  const instanceId = assertLifecycleToken(managerInstanceId, "managerInstanceId");
  let hasInstance = false;
  let hasClass = false;
  for (const row of rows) {
    const request = parseEpSubject(row);
    if (request?.plane !== "request" || request.endpoint !== BASELINE_LIFECYCLE_ENDPOINT ||
      request.command !== "turn-pending" || request.target?.mode !== "self") continue;
    if (request.route === "one") hasClass = true;
    if (request.route === "inst" && request.instanceId === instanceId) hasInstance = true;
  }
  return hasInstance && !hasClass;
}

/** The `artifacts` capability token (A1, draft name): the caller rows for the `artifacts` endpoint,
 *  granted only to an agent minted with this token, the way `spawn` and `run` widen an agent. No
 *  baseline credential carries them, so every existing agent's credential is unchanged. Who holds it
 *  by default is not decided here. */
export const ARTIFACTS_CAPABILITY = "artifacts";

/** The part of {@link ARTIFACTS_CAPABILITY} that opens a file: the caller rows for `fetch-begin` and `fetch-chunk`,
 *  and no row that stores, lists, attaches or shares one. The endpoint checks each fetch against the caller's live
 *  read rule, so the token opens no file outside what its holder can read. */
export const ARTIFACTS_READ_CAPABILITY = "artifacts-read";

/** Whether a credential minted with `capabilities` can open a file. */
export function mayFetchArtifacts(capabilities: readonly string[] | undefined): boolean {
  return capabilities?.some((c) => c === ARTIFACTS_CAPABILITY || c === ARTIFACTS_READ_CAPABILITY) ?? false;
}

/** The file permission that a grant with `scope` names: sending and opening, only opening, or none. It is what the
 *  holder can use, so it is what a start hands on when nobody names one. `admin` alone names none. */
export function heldFileCapability(scope: readonly string[]): typeof ARTIFACTS_CAPABILITY | typeof ARTIFACTS_READ_CAPABILITY | undefined {
  return scope.includes(ARTIFACTS_CAPABILITY) ? ARTIFACTS_CAPABILITY : scope.includes(ARTIFACTS_READ_CAPABILITY) ? ARTIFACTS_READ_CAPABILITY : undefined;
}

export { TAGS_CAPABILITY, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE, DISPLAY_LABEL_PURGE_SCOPE } from "./display-label-commands.js";

/** The `artifacts` capability's rows: one untargeted class-rail request row per served command. The
 *  commands authorize each call against the caller's live read rule and possession; the row only
 *  lets the request be sent. */
export function artifactsCallerCapabilities(): EpCapability[] {
  return ARTIFACTS_COMMANDS.map((command) => ({ endpoint: ARTIFACTS_ENDPOINT, command }));
}

/** The {@link ARTIFACTS_READ_CAPABILITY} rows. */
export function artifactsReadCallerCapabilities(): EpCapability[] {
  return ["fetch-begin", "fetch-chunk"].map((command) => ({ endpoint: ARTIFACTS_ENDPOINT, command }));
}

/** The rows of a `file-sharer` credential: store a file, share it with one agent, end that share, and the
 *  endpoint's own `describe`, whose contract every call is checked against. No capability token gives this set. */
export function artifactsSharerCallerCapabilities(): EpCapability[] {
  return ["describe", "put-begin", "put-chunk", "put-commit", "share", "unshare"].map((command) => ({ endpoint: ARTIFACTS_ENDPOINT, command }));
}

/** The `spawn` capability's addition (Appendix B): the manager endpoint's lifecycle commands.
 *  `spawn` (creation) is UNTARGETED — a virgin child has no lifecycle UID to resolve against the
 *  current mapping, so an owner-mode row would be un-invokable under the verb grammar (§13.2). The
 *  three that act on an existing agent ride owner mode, target owner pinned to the CALLER's own
 *  (§13.2: an owner-mode standing mint never names a foreign owner). */
export function spawnCallerCapabilities(callerOwner: string): EpCapability[] {
  return [
    ...SPAWN_CREATE_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    ...SPAWN_OWNER_SNAP.map((command) => ({
      endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
      target: { mode: "owner", tOwner: callerOwner } as EpTarget,
    })),
    ...SPAWN_SERVICE_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
  ];
}

/** A person's owner-mode control of the agents under their own owner ({@link PERSON_SEAT_COMMANDS}).
 *  `tOwner` is the person's own owner, never a wildcard (§13.2). */
export function personSeatCapabilities(owner: string): EpCapability[] {
  return PERSON_SEAT_SNAP.map((command) => ({
    endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
    target: { mode: "owner", tOwner: owner } as EpTarget,
  }));
}

/** The `run` capability's addition (SPEC 14.3): the seven `run-*` commands PLUS the
 *  whole spawn set. The implication is deliberate and one-way: a program is free to `spawn`, so a
 *  caller that may start one must hold what the program's spawns need, and the manager checks
 *  nothing weaker at `run-start`; a `spawn`-only caller gains no run row from this. */
export function runCallerCapabilities(callerOwner: string): EpCapability[] {
  return [
    ...RUN_WRITE_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: RUN_ANSWER_COMMAND, target: { mode: "self" } as const },
    ...RUN_READ_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    ...spawnCallerCapabilities(callerOwner),
  ];
}

/** An operator INSTRUMENT's capability set (the 1c grant-migration table's admin row), per the
 *  instrument's control tier - the `control-caller-*` / `deployer` / `teardown` mint sites consume
 *  this for their ep rails; no new minting authority.
 *
 *  `privileged` (the ps/start instrument): the manager reads (incl. persona catalog list/show) +
 *  untargeted `spawn` + persona writes + the static chat-session open/retire pair - structurally
 *  barred from cross-agent reach: no any-mode row.
 *
 *  `admin` (the stop/attach/deploy instrument): everything above plus ANY-mode `despawn`/`attach`
 *  (tOwner `"*"`), BOTH modes of `input` (which no agent credential holds), and the
 *  `manager.admin` command family. The 1c admin-reach decision: operator
 *  cross-agent terminal/interactive ops ride authz-mode `any` on the SAME commands (no wire
 *  synonym) - the any-mode subject row is minted ONLY into operator-authorized credentials: the
 *  `control-caller-admin`/`deployer`/`teardown` instruments AND an agent credential explicitly
 *  granted the `admin` capability (which by design mirrors the full admin instrument set, as its
 *  v0.3 `ctl.<admin>` grant did, so this is parity, not a new escalation). An ordinary agent, incl.
 *  the `spawn` capability, never carries it. So the broker grant is the tier boundary, and the
 *  responder maps mode `any` to its admin authorization path. */
export function operatorInstrumentCapabilities(tier: "privileged" | "admin", callerOwner?: string): EpCapability[] {
  const caps: EpCapability[] = [
    ...MANAGER_READ_SNAP.map((command) => ({
      endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
      // `ps` is the CLASS-SCATTER read (the `cotal ps` default): the instrument publishes it
      // on the `all` scatter rail to gather every instance's rows in a multi-manager space. `slots`
      // (`cotal ps --slots`, #1274) scatters the same way, one durable-row list per manager. The
      // other reads stay `one`-only (anycast, or `inst` when a resolve pins `--on`).
      ...(command === "ps" || command === "slots" ? { routes: ["one", "all"] as ("one" | "all")[] } : {}),
    })),
    ...SPAWN_CREATE_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    // The placement read of the same `manager.spawn` class as the `spawn` row above: it has one
    // manager canonicalize an absolute path on its own host, creates nothing, and is what the
    // folder question a managed launch asks must call before anything is launched. The instrument
    // IS the caller on a static mesh, so without this row that question's typed-folder arm is
    // refused at the broker on every static mesh, while the user-auth `manager-caller` view carries
    // it. The standing agent `spawn` set still does not: it reaches every manager in the space
    // through the class rail, and this instrument is pinned and one-shot.
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "resolve-cwd" },
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "list-dir" },
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "harness-commands" },
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "define-persona" },
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "remove-persona" },
    ...CHAT_SESSION_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    // The workflow-run surface (SPEC 14.3) rides the privileged tier as `cotal run`'s instrument:
    // the reads beside the manager reads, the writes beside `spawn`, which is the tier's existing
    // creation authority and what a program's own spawns already need.
    ...RUN_READ_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    ...RUN_WRITE_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: RUN_ANSWER_COMMAND, target: { mode: "self" } as const },
  ];
  if (tier === "admin") {
    caps.push(
      { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "stop-keep-chat", target: { mode: "any", tOwner: "*" } },
      { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "agent-session", target: { mode: "any", tOwner: "*" } },
      ...SPAWN_OWNER_SNAP.map((command) => ({
        endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
        target: { mode: "any", tOwner: "*" } as EpTarget,
      })),
      ...OPERATOR_SEAT_SNAP.map((command) => ({
        endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
        target: { mode: "any", tOwner: "*" } as EpTarget,
      })),
      ...MANAGER_ADMIN_SNAP.map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    );
    // The owner-mode half of `input`, minted only when the mint site knows the caller's own owner.
    // An operator on a USER mesh reaches seats through OWNER reach, not any-mode (the bearer's one
    // deterministic path), and `input` is in no other capability set, so without this row the
    // command is broker-denied on exactly the mesh mode it exists for. `tOwner` is the caller's
    // own owner, never a wildcard: §13.2 forbids an owner-mode standing mint naming a foreign one.
    if (callerOwner !== undefined)
      caps.push(...OPERATOR_SEAT_SNAP.map((command) => ({
        endpoint: BASELINE_LIFECYCLE_ENDPOINT, command,
        target: { mode: "owner", tOwner: callerOwner } as EpTarget,
      })));
  }
  return caps;
}

/** The SAME tier set, pinned to NAMED instances — the issuance `--on <instanceId>` was always meant
 *  to get. These instruments are ONE-SHOT, minted per control call, and the resolve that chose the
 *  instance runs BEFORE the mint, so the exact id can be handed down and the emitter's
 *  `if (cap.instanceId)` branch produces exactly `ep.inst.<endpoint>.<iid>.<command>` for THIS
 *  invocation and nothing else. No wildcard instance is minted anywhere, which is what keeps the
 *  `inst-route-grant` boundary intact: instance addressing stays with the per-invocation operator
 *  instruments that already hold it, and a plain, spawn-capable, or observer credential still gets
 *  no instance route at all.
 *
 *  SEVERAL ids are accepted, and that does NOT relax the rule above. `cotal ps` scatters, so it has
 *  no single instance to pin — but it FREEZES the class first, and a frozen set is a list of exact
 *  ids known before the mint, which is the same precondition `--on` satisfies with one. Each id
 *  still emits its own concrete rows; the count changes, the shape does not. The alternative
 *  considered and rejected was a wildcard instance row for the tier, which is a widening three
 *  review seats already refused and which `inst-route-grant` asserts against by shape.
 *
 *  `describe` is included EXPLICITLY. The baseline describe row is class-rail only
 *  ({@link epDescribeAllGrantRow}), so without this the pinned RESOLVE that must precede a pinned
 *  invoke is refused at the broker — and refused invisibly, because the client renders that refusal
 *  as a describe timeout. Here it is a concrete endpoint+instance capability, not the normative
 *  wildcard form, so the exact-arity discipline of the caller grammar is preserved. It is also what
 *  the §13.5 scatter's liveness probe publishes, so a frozen instance the broker has to be asked
 *  about is reachable at all. */
export function instancePinnedInstrumentCapabilities(tier: "privileged" | "admin", instanceId: string | string[]): EpCapability[] {
  const ids = Array.isArray(instanceId) ? instanceId : [instanceId];
  if (ids.length === 0)
    throw new Error("instancePinnedInstrumentCapabilities needs at least one instanceId; an empty pin would mint the tier's class rows under a name that promises a pin");
  // No caller owner is threaded, so the admin tier's OWNER-mode `input` row is absent here, and
  // that is correct rather than an oversight: a pinned instrument is minted only on the static /
  // open path (`resolveControlTarget` returns on the user branch before any instrument is minted,
  // so an instanceId never reaches a bearer mint), and the CLI rides ANY reach there. An owner-mode
  // row would be dead weight on the one path that cannot use it.
  const tierCaps = operatorInstrumentCapabilities(tier);
  return ids.flatMap((id) => {
    assertLifecycleToken(id, "instanceId"); // fail loud at mint on a malformed id, never widen a subject
    return [
      { endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: "describe", instanceId: id },
      ...(tier === "admin" ? instanceOnlyManagerCapabilities([{ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command: MANAGER_SET_LIMITS_COMMAND }], id) : []),
      ...tierCaps.map((cap) => ({ ...cap, instanceId: id })),
    ];
  });
}

/** Pin any capability set to one exact manager instance and remove every class/scatter route. */
export function instanceOnlyManagerCapabilities(caps: EpCapability[], instanceId: string): EpCapability[] {
  const id = assertLifecycleToken(instanceId, "instanceId");
  return caps.map((cap) => ({ ...cap, endpoint: BASELINE_LIFECYCLE_ENDPOINT, routes: [], instanceId: id, instanceOnly: true }));
}

/** All BASELINE caller rows (Appendix B): the wildcard describe form (or the swap for an activated
 *  caller whose listing generation is supplied) + the baseline capability
 *  rollup into `pub.allow`, and the caller's reply rail into `sub.allow` — ALWAYS present (the
 *  baseline implies the reply read even when no per-capability rows are minted). The §13.7
 *  contract-store FETCH (the Direct Get API on the EPC stream) rides the baseline too: describe
 *  answers digests, and a caller that may describe may fetch-verify-compile the schemas those
 *  digests name (content-addressed public artifacts — a digest is the read capability; the
 *  per-caller authorization surface is the describe VIEW, never the schema bytes). A supplied
 *  manager instance adds its exact describe and replaces only the six self lifecycle class rows. */
export function epBaselineGrantRows(space: string, caller: EpCaller, listingGeneration?: string, managerInstanceId?: string): { pub: string[]; sub: string[] } {
  const base = epCallerGrantRows(space, baselineCallerCapabilities(managerInstanceId), caller);
  const listingCaller = { ...caller, generation: listingGeneration };
  const describe = listingGeneration === undefined ? [epDescribeAllGrantRow(space, caller)] : [
    ...epReservedDescribeGrantRows(space, caller),
    ...epRequestGrantRows(space, REGISTRY_RESOLVE_GRANT, listingCaller),
  ];
  const managerDescribe = managerInstanceId === undefined ? [] : epRequestGrantRows(space, {
    endpoint: BASELINE_LIFECYCLE_ENDPOINT,
    command: "describe",
    instanceId: managerInstanceId,
    instanceOnly: true,
  }, caller);
  return {
    pub: [
      ...describe,
      ...managerDescribe,
      // ONE subject-scoped Direct Get row (the `DIRECT.GET.<stream>.<subject>` form the client's
      // last_by_subj read rides), pinned to the epc subject space — never the bare/stream-wide
      // form. The D32 matrix audit exempts exactly this row shape from the untrusted-profile
      // control-surface prohibition (the store is public content-addressed artifacts).
      `$JS.API.DIRECT.GET.${epcStreamName(space)}.${spacePrefix(space)}.epc.>`,
      ...base.pub,
    ],
    sub: [epCallerReplyGrantRow(space, caller)],
  };
}

/** One registered command's serve-subscribe rows (§13.9 "Serve subscribe"), per registered
 *  command and never a cross-command `>`:
 *   - class rail: `"ep.one.<endpoint>.<command>.> <queue>"` — QUEUE-QUALIFIED ONLY (the NATS
 *     `subject queue` grant form): no credential can plain-subscribe the class rail, which is
 *     what keeps per-request nonces visible only to the queue-selected instance;
 *   - scatter rail: `ep.all.<endpoint>.<command>.>` with per-instance incarnation distribution;
 *   - instance rail: `ep.inst.<endpoint>.<instanceId>.<command>.>` with the same distribution.
 *  These unqualified grants permit native queue groups without changing subscription authority.
 *  The epoch is deliberately absent from serve subscriptions (§13.1's barrier is the fence). */
export function epServeSubscribeRows(space: string, endpoint: string, instanceId: string, command: string): string[] {
  const e = endpointToken(endpoint);
  const cmd = assertCommandToken(command);
  const iId = assertLifecycleToken(instanceId, "instanceId");
  // Both rails, the same three shapes each (SPEC 13.15): an endpoint serves the versioned rail
  // beside the legacy one, and the queue qualification on the class rail holds on both.
  return ["ep", `ep.${EP_RAIL_V1}`].flatMap((p) => [
    `${spacePrefix(space)}.${p}.one.${e}.${cmd}.> ${epClassQueueGroup(endpoint)}`,
    `${spacePrefix(space)}.${p}.all.${e}.${cmd}.>`,
    `${spacePrefix(space)}.${p}.inst.${e}.${iId}.${cmd}.>`,
  ]);
}

/** A serving instance's egress rows (§13.9 matrix): reply publish (attribution-pinned instance
 *  triple + epoch), events, timer SCHEDULE requests (never `.armed`/`.fire`), and the epoch-pinned
 *  record-write ingress. Every row pins the instance's own identity and epoch. */
export function epServePublishRows(space: string, endpoint: string, instanceId: string, epoch: number): string[] {
  const e = endpointToken(endpoint);
  const iId = assertLifecycleToken(instanceId, "instanceId");
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error(`epoch ${epoch} is not an unsigned integer`);
  return [
    epResponderReplyPattern(space, endpoint, instanceId, epoch),
    epResponderIssuedReplyPattern(space, endpoint, instanceId, epoch),
    `${spacePrefix(space)}.epe.${e}.${iId}.${epoch}.>`,
    `${spacePrefix(space)}.ept.${e}.${iId}.${epoch}.*.schedule`,
    `${spacePrefix(space)}.epr.${e}.${iId}.${epoch}.>`,
  ];
}

/** All serve-credential subject-space rows for an instance. `ephemeralCommands` is the
 *  RAIL-SERVED (ephemeral) subset only — journal commands stay in the credential's descriptor
 *  surface but ride `epj` submissions, never the §13.2 request rails, so they take no rail
 *  subscribe row here (their effects/pool durable binds ride the §13.12 stream binding). The
 *  reserved `describe` is DERIVED here — every endpoint serves it (§13.7), so this ONE assembly
 *  seam emits its rails for every serve credential (even a journal-only endpoint, whose
 *  `ephemeralCommands` is empty) and an explicit `describe` refuses (mirroring
 *  {@link import("./endpoint-serve.js").serveEndpoint}'s construction rule: there is no custom
 *  describe). The subscribe side also carries the instance's OWN epoch-pinned timer FIRE row
 *  (§13.9 "Timer fire consume": `ept.<e>.<i>.<epoch>.*.fire` — consume only; the publish side
 *  stays `.schedule`-only, no credential publishes `.armed`/`.fire`). */
export function epServeGrantRows(
  space: string,
  serve: { endpoint: string; instanceId: string; epoch: number; ephemeralCommands: string[] },
): { pub: string[]; sub: string[] } {
  if (serve.ephemeralCommands.includes("describe"))
    throw new Error(`"describe" is not a mintable serve command: it is reserved and derived here for every serve credential (SPEC 13.7/13.9)`);
  const sub: string[] = [];
  for (const cmd of [...serve.ephemeralCommands, "describe"]) sub.push(...epServeSubscribeRows(space, serve.endpoint, serve.instanceId, cmd));
  const pub = epServePublishRows(space, serve.endpoint, serve.instanceId, serve.epoch); // validates the tuple's tokens + epoch
  sub.push(`${spacePrefix(space)}.ept.${endpointToken(serve.endpoint)}.${assertLifecycleToken(serve.instanceId, "instanceId")}.${serve.epoch}.*.fire`);
  return { pub, sub };
}

// ---- the principal route (SPEC 13.21) ------------------------------------------------------------

// PRIVATE module-load snapshot of the agent cluster's (command, word) pairs. The row builders below
// read only this, so no row can name a command or a word the cluster constant does not admit, and a
// post-import mutation of an export cannot widen what they build. `describe` is reserved, served by
// the machinery, and admits every word.
const PRINCIPAL_COMMANDS: ReadonlyMap<PrincipalAuthority, readonly string[]> = new Map(
  (["owner", "grant"] as const).map((word) => [word, Object.freeze(["describe", ...AGENT_CLUSTER.commands.filter((c) => c.authorities?.includes(word)).map((c) => c.name)])]),
);

/** The commands of the `agent` endpoint a caller may name with `word`: `describe` and every command
 *  whose declaration admits it. */
export function principalRouteCommands(word: PrincipalAuthority): readonly string[] {
  const commands = PRINCIPAL_COMMANDS.get(word);
  if (commands === undefined) throw new Error(`"${word}" is not a principal-route authority word`);
  return commands;
}

/** The rows a principal holds to serve its own `agent` endpoint (SPEC 13.21): subscribe its own
 *  head for every runtime of its lifecycle, and publish replies under that head only. The runtime id
 *  is not known at mint, so it is the one spanned head token. */
export function epPrincipalServeGrantRows(space: string, self: EpCaller): { pub: string[]; sub: string[] } {
  const head = `${AGENT_ENDPOINT}.${callerTokens(self).join(".")}`;
  return {
    sub: [`${spacePrefix(space)}.ep.${EP_PRINCIPAL_ROUTE}.${head}.*.*.*.*.*.*.*`],
    pub: [`${spacePrefix(space)}.ep.${EP_PRINCIPAL_REPLY_ROUTE}.${head}.*.*.*.*.*`],
  };
}

/** The `owner` rows of an interactive principal (SPEC 13.21): one publish row per command the
 *  `agent` cluster admits with `owner`, with the head's owner pinned to the caller's own owner and
 *  never wildcarded, and the reply read. */
export function epPrincipalOwnerGrantRows(space: string, caller: EpCaller): { pub: string[]; sub: string[] } {
  const c = callerTokens(caller);
  return {
    pub: principalRouteCommands("owner").map((cmd) =>
      `${spacePrefix(space)}.ep.${EP_PRINCIPAL_ROUTE}.${AGENT_ENDPOINT}.${c[0]}.*.*.*.${cmd}.owner.${c.join(".")}.*`),
    sub: [epPrincipalCallerReplyFilter(space, caller)],
  };
}

/** The `grant` rows of one grantee lifecycle for one target lifecycle (SPEC 13.21): one publish row
 *  per named command, the target's principal and lifecycle literal, and the reply read. Refuses a
 *  target that is the grantee's own principal, since an agent never answers its own prompt, and a
 *  command the cluster does not admit with `grant`. Issuing a grant is separate work: this builds
 *  the rows a grant would carry. */
export function epPrincipalGrantRows(
  space: string,
  grantee: EpCaller,
  target: { owner: string; actor: string; uid: string },
  commands: readonly string[],
): { pub: string[]; sub: string[] } {
  const g = callerTokens(grantee).join(".");
  const t = callerTokens(target);
  if (target.owner === grantee.owner && target.actor === grantee.actor)
    throw new Error(`a grant row whose target ${target.owner}.${target.actor} is the grantee itself is refused: an agent never answers its own prompt (SPEC 13.21)`);
  if (commands.length === 0) throw new Error("a grant names at least one command");
  const admitted = principalRouteCommands("grant");
  const seen = new Set<string>();
  for (const cmd of commands) {
    if (!admitted.includes(cmd)) throw new Error(`command "${cmd}" is not one the agent endpoint admits with "grant"`);
    if (seen.has(cmd)) throw new Error(`command "${cmd}" is named twice`);
    seen.add(cmd);
  }
  return {
    pub: commands.map((cmd) => `${spacePrefix(space)}.ep.${EP_PRINCIPAL_ROUTE}.${AGENT_ENDPOINT}.${t.join(".")}.*.${cmd}.grant.${g}.*`),
    sub: [epPrincipalCallerReplyFilter(space, grantee)],
  };
}
