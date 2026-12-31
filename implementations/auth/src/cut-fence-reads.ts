import { assertLifecycleToken, canonicalJson, parseAgentStartChain, type AgentChainEntry, type AgentChainRecord, type AgentIdentityRecord } from "@cotal-ai/core";
import { firstIdentity } from "./agent-link-authority.js";
import type { LinkJournal, LinkPlan, LinkTarget } from "./agent-link-rows.js";
import { ownerKey, type PolicyHeadState } from "./channel-tag-policy-head.js";
import { readChannelTagPolicy } from "./channel-tag-policy.js";
import { isAgentId, isPersonId, nonempty, type RegistrationHead } from "./channel-tag-store.js";
import type { ChatSessionRow } from "./chat-session-row.js";
import { openRecord, readPolicyChangeDocument, readPolicyPlanDocument, type PolicyChangeDocument, type PolicyDocumentBytes } from "./policy-change-document.js";

type Intent = PolicyHeadState["intents"][string];
type Principal = { kind: "person" | "agent"; id: string };

// Each read takes values and returns a value: no store, clock, file or network. A refused or fenced
// answer carries a reason that names the failure the refusal prevents.

/** Which key a membership test reads. Endpoint custody is neither a person nor an agent and has no profile. */
type MembershipProfile =
  | { kind: "person"; person: string }
  | { kind: "agent"; record: Pick<AgentIdentityRecord, "owner"> }
  | { kind: "pending-first-link"; journal: Pick<LinkTarget, "owner"> }
  | { kind: "chat-session"; row: Pick<ChatSessionRow, "owner"> };

type MembershipRead =
  | { answer: "not-applicable"; reason: string }
  | { answer: "admitted"; person: string }
  | { answer: "refused"; why: "malformed-key" | "ended" | "unrecorded" | "unusable-record"; reason: string };

const NOT_APPLICABLE = "No enablement step has started, so no membership is read: refusing here would lock out a space that never enabled policy.";
const MALFORMED_KEY = "The key is outside the person-key grammar and is never sanitized (SPEC 10278), so a rewritten key cannot match another person's membership.";
const ENDED = "The person's membership ended, so a head that was absent or unstamped when it ended cannot mint an active root for the person, its agents or its chat sessions while away.";
const UNRECORDED = "No membership was ever recorded for this key (SPEC 10231), so a signed-in person who is not a member cannot mint a root.";
const UNUSABLE = "The stored membership value is neither an ended mark nor a non-empty interval, so the read cannot tell an active membership from a damaged one and admits nothing.";

const enablementStarted = (head: RegistrationHead): boolean => head.cut?.start !== undefined || head.cut?.forbidWrite === true;

function keyOf(profile: MembershipProfile): string {
  switch (profile.kind) {
    case "person": return profile.person;
    case "agent": return profile.record.owner;
    case "pending-first-link": return profile.journal.owner;
    case "chat-session": return profile.row.owner;
  }
}

const refused = (why: "malformed-key" | "ended" | "unrecorded" | "unusable-record", reason: string): MembershipRead => ({ answer: "refused", why, reason });

/**
 * Whether the person a profile acts for has an active membership at the head. It applies only to a
 * head whose cut state has started enablement or set the forbid-write marker; with neither it reads
 * no membership. A person is keyed by its own key, an agent by the owner of its identity record
 * (a pending first link, which has no record, by the owner of its link journal), and a chat session
 * by the owner of its row, which is its parent's key. An ended membership and a key with no recorded
 * membership are both refused, each with its own reason.
 */
export function membershipBeforeBranch(head: RegistrationHead, profile: MembershipProfile): MembershipRead {
  if (!enablementStarted(head)) return { answer: "not-applicable", reason: NOT_APPLICABLE };
  const key = keyOf(profile);
  if (!isPersonId(key)) return refused("malformed-key", MALFORMED_KEY);
  const slot = ownerKey(key);
  if (!Object.hasOwn(head.members, slot)) return refused("unrecorded", UNRECORDED);
  const interval = head.members[slot];
  if (interval === null) return refused("ended", ENDED);
  return nonempty(interval) ? { answer: "admitted", person: key } : refused("unusable-record", UNUSABLE);
}

/**
 * The principal a release is judged for, with the chain its authority recorded. An agent's principal
 * comes from its record or its link journal and a chat session's from its row, where its owner is its
 * parent's person key; a person subject carries its own key. A person and a chat session carry no chain.
 * An agent and a pending later link carry the agent's chain record, or undefined when none is recorded;
 * a pending first link carries the journal's `startChain`, absent when none was recorded. An explicit
 * `[]` is a readable chain that records no starter; an absent chain is read as `[]` only on a head
 * that has not started enablement and holds no intent.
 */
type FenceSubject =
  | { kind: "person"; person: string }
  | { kind: "chat-session"; row: Pick<ChatSessionRow, "owner"> }
  | { kind: "unlinked-agent"; owner: string; lifecycle?: string; chain: readonly AgentChainEntry[] | undefined }
  | { kind: "agent"; record: Pick<AgentIdentityRecord, "agentUid" | "owner">; chain: AgentChainRecord | undefined }
  | { kind: "pending-first-link"; journal: Pick<LinkPlan, "agentUid" | "owner" | "startChain"> }
  | { kind: "pending-later-link"; journal: Pick<LinkTarget, "agentUid" | "owner">; chain: AgentChainRecord | undefined };

type ChainFailure = "absent-chain" | "chain-mismatch" | "unreadable-chain";
type FailClosedWhy = ChainFailure | "unreadable-subject" | "no-revision";

type FenceRead =
  | { answer: "fenced"; why: "reached" | "altered" | "open-key" | "unresolved" | "unreadable-document" | FailClosedWhy; intents: string[]; records: string[]; ends: string[]; reason: string; position: FencePosition }
  | { answer: "refused"; why: "absent-chain"; position: FencePosition }
  | { answer: "unfenced-by-reach"; revision: string; open: { key: string; intent: Intent }[]; reason: string; position: FencePosition }
  | { answer: "clear"; position: FencePosition };

export type FencePosition = { readonly incarnation: string; readonly sequence: number };
export type FenceSnapshot = { readonly head: RegistrationHead; readonly position: FencePosition };

const REACHED = "An open intent reaches the principal or an entity in its chain, or an enforcement record of the principal is open, so a release now would hand out access the change is about to remove.";
const UNREADABLE = "The principal's identifier is outside its grammar, so the read cannot tell which intents and records name it and answers fenced rather than clear.";
const MISMATCH = "The chain record names another agent than the subject, so a chain that is not the subject's would hide an intent that reaches only a starter: the read answers fenced rather than clear.";
const ABSENT_CHAIN = "In a policy-enabled space a subject with no recorded start chain is an unreadable record (SPEC 10651-10653), and reading it as the empty chain would let an intent that reaches only a starter pass, so the read answers fenced.";
const UNREADABLE_CHAIN = "The recorded start chain repeats an entity, names the agent itself, puts a person before its last entry or holds a malformed entry, so the read fails closed (SPEC 10653-10655) instead of matching an intent against it.";
const CHAIN_REASONS: Record<ChainFailure, string> = { "absent-chain": ABSENT_CHAIN, "chain-mismatch": MISMATCH, "unreadable-chain": UNREADABLE_CHAIN };
const NO_REVISION = "The head carries no policy revision, so an open intent's base revision cannot be compared with it and the read answers fenced rather than let a release pass.";
const BY_REACH = "No open intent reaches or alters the subject, and none of its records is open. An attempt must read the stored issuance again under its intent before committing.";
const ALTERED = "An open intent's plan names a result that changes the subject's access.";
const UNRESOLVED = "A membership end has not finished comparing the principal's access, so releasing a credential could preserve access that its result must remove.";
const OPEN_KEY = "A membership end has not finished reading the person's lifecycles, so their credentials and those of their agents and chat sessions cannot be released.";

const sameEntity = (a: Principal, b: Principal): boolean => a.kind === b.kind && a.id === b.id;

export function namesFenceSubject(name: Principal, who: Principal | undefined, owner: string | undefined, chain: readonly AgentChainEntry[]): boolean {
  return (who !== undefined && sameEntity(name, who)) ||
    (owner !== undefined && name.kind === "person" && name.id === owner) ||
    chain.some(starter => sameEntity(name, starter));
}

function principalOf(subject: FenceSubject): Principal | undefined {
  switch (subject.kind) {
    case "person": return { kind: "person", id: subject.person };
    case "chat-session": return { kind: "person", id: subject.row.owner };
    case "unlinked-agent": return undefined;
    case "agent": return { kind: "agent", id: subject.record.agentUid };
    case "pending-first-link":
    case "pending-later-link": return { kind: "agent", id: subject.journal.agentUid };
  }
}

const readablePrincipal = (who: Principal): boolean => who.kind === "person" ? isPersonId(who.id) : isAgentId(who.id);

function readableSubject(subject: FenceSubject, who: Principal | undefined): boolean {
  if (subject.kind !== "unlinked-agent") return who !== undefined && readablePrincipal(who);
  if (!isPersonId(subject.owner)) return false;
  if (subject.lifecycle === undefined) return true;
  try { return assertLifecycleToken(subject.lifecycle) === subject.lifecycle; }
  catch { return false; }
}

type ChainRead = { chain: readonly AgentChainEntry[] } | { failure: ChainFailure };

/** The chain through the shipped reader, so a value that breaks the chain grammar is unreadable. */
function readChain(value: unknown, agentUid: string | undefined): ChainRead {
  try { return { chain: parseAgentStartChain(value, agentUid) }; }
  catch { return { failure: "unreadable-chain" }; }
}

function recordedChain(record: AgentChainRecord | undefined, agentUid: string): ChainRead {
  if (record === undefined) return { failure: "absent-chain" };
  return record.agentUid === agentUid ? readChain(record.startChain, agentUid) : { failure: "chain-mismatch" };
}

/** The chain a subject's authority recorded, or the way it failed: absent, a record that names another agent, or a chain that breaks the chain grammar. A person and a chat session record none and read as the empty chain. */
function chainOf(subject: FenceSubject): ChainRead {
  switch (subject.kind) {
    case "person":
    case "chat-session": return { chain: [] };
    case "unlinked-agent": return subject.chain === undefined ? { failure: "absent-chain" } : readChain(subject.chain, undefined);
    case "pending-first-link": return subject.journal.startChain === undefined ? { failure: "absent-chain" } : readChain(subject.journal.startChain, subject.journal.agentUid);
    case "agent": return recordedChain(subject.chain, subject.record.agentUid);
    case "pending-later-link": return recordedChain(subject.chain, subject.journal.agentUid);
  }
}

/** An absent chain is a failure only where the SPEC requires a recorded chain: once enablement has started or an intent is open. Elsewhere it reads as no chain. */
function chainFor(head: RegistrationHead, subject: FenceSubject, intentOpen: boolean): ChainRead {
  const read = chainOf(subject);
  const required = enablementStarted(head) || intentOpen;
  return "failure" in read && read.failure === "absent-chain" && !required ? { chain: [] } : read;
}

const reaches = (reach: readonly Principal[], who: Principal | undefined, chain: readonly AgentChainEntry[]): boolean =>
  reach.some(entity => (who !== undefined && sameEntity(entity, who)) || chain.some(starter => sameEntity(entity, starter)));

function subjectOwner(subject: FenceSubject): string | undefined {
  switch (subject.kind) {
    case "person": return subject.person;
    case "chat-session": return subject.row.owner;
    case "unlinked-agent": return subject.owner;
    case "agent": return subject.record.owner;
    case "pending-first-link":
    case "pending-later-link": return subject.journal.owner;
  }
}

function failClosed(why: FailClosedWhy | "unreadable-document", reason: string, intents: string[], records: string[], ends: string[], position: FencePosition): FenceRead {
  return { answer: "fenced", why, intents, records, ends, reason, position };
}

/**
 * Whether the head fences a release for the subject. Every stored intent is open: the read takes no
 * clock and lifts nothing, so an intent whose base revision is not the head's still fences. Lifting a
 * fence with no commit after it is recovery's job, not this read's (SPEC 10965-10967).
 * `fenced` names matching intent keys, record lifecycles and membership-end change ids. An unresolved
 * name matches a principal, or an unlinked agent through its owner or a starter. A subject whose result
 * could not be compared cannot release. An unreadable plan or open change fences every subject.
 * A closed change is skipped: the write proved it finished. `unfenced-by-reach`
 * says intents are open but none reaches or alters the subject. The answer carries the open intents
 * and the current revision. `clear` says the head holds no intent at all, and no open record and no unresolved end of
 * the principal. A subject whose principal is outside its grammar, a subject whose chain record names
 * another agent, a subject whose chain breaks the chain grammar, and an open intent under a head with
 * no policy revision, answer `fenced`. A chain failure (absent, another agent's record or unreadable)
 * names every stored intent key, since no chain can be matched to an intent, and every record lifecycle
 * and end change id of the principal. A principal outside its grammar names the stored intent keys and no
 * record lifecycle or end change id, for no record can be matched to it. A subject with no recorded chain answers
 * `fenced` once the head has started enablement or holds an open intent. For an unlinked agent with
 * no matching open work and no intent, a missing chain after enablement is a final refusal. An explicit
 * empty chain is a readable chain that records no starter.
 */
export function issuanceFenceRead(snapshot: FenceSnapshot, documents: PolicyDocumentBytes, subject: FenceSubject): FenceRead {
  const { head, position } = snapshot;
  const who = principalOf(subject);
  const open = Object.entries(head.cut?.intents ?? {});
  const stored = open.map(([key]) => key);
  const plans = open.map(([key, intent]) => [key, intent, readPolicyPlanDocument(documents, intent.plan, { space: head.space, incarnation: position.incarnation,
    changeId: intent.changeId, kind: intent.kind, revision: intent.base })] as const);
  const unreadablePlan = plans.find(([, , read]) => read.status === "unreadable");
  if (unreadablePlan !== undefined) return failClosed("unreadable-document", "An intent plan cannot be read, so its reach cannot be proven clear.", [unreadablePlan[0]], [], [], position);
  const changes: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(head.cut?.changes ?? {})) {
    if (!entry.open) continue;
    const changeId = key.slice("policychange.".length), read = readPolicyChangeDocument(documents, entry.document,
      { space: head.space, incarnation: position.incarnation, changeId, kind: entry.kind, revision: entry.revision });
    if (read.status === "unreadable" || read.document.kind === "end-membership" && read.document.keys[0]?.person !== entry.person) {
      return failClosed("unreadable-document", "A change document cannot be read, so its obligations cannot be proven clear.", [], [], [changeId], position);
    }
    changes.push(read.document);
  }
  if (!readableSubject(subject, who)) return failClosed("unreadable-subject", UNREADABLE, stored, [], [], position);
  for (const lifecycle of new Set(changes.flatMap(document => document.obligations.filter(row => row.mark.state !== "closed").map(row => row.lifecycle)))) {
    const record = openRecord(changes, lifecycle);
    if (record !== undefined && "status" in record) return failClosed("unreadable-document", "A lifecycle names obligations of two principals, so its fence cannot be proven clear.", [], [lifecycle], [record.changeId], position);
  }
  const records = [...new Set(changes.flatMap(document => document.obligations.filter(row => row.mark.state !== "closed"
    && (subject.kind === "unlinked-agent" ? row.lifecycle === subject.lifecycle : who !== undefined && sameEntity(row.principal, who))).map(row => row.lifecycle)))].sort();
  const owner = subjectOwner(subject);
  const openKeys = changes.filter(document => document.kind !== "cut" && document.keys.some(key => key.open && key.person === owner)).map(document => document.changeId);
  const read = chainFor(head, subject, open.length > 0);
  const chain = "chain" in read ? read.chain : [];
  const unlinked = subject.kind === "unlinked-agent";
  const namesSubject = (name: Principal) => namesFenceSubject(name, who, unlinked ? subject.owner : undefined, unlinked ? chain : []);
  const ends = changes.filter(document => document.kind === "end-membership" && document.unresolved.some(namesSubject)).map(document => document.changeId);
  const unresolvedIntents = plans.filter(([, , read]) => read.status === "read" && read.document.unresolved.some(namesSubject)).map(([key]) => key);
  if ("failure" in read) {
    if (subject.kind === "unlinked-agent" && read.failure === "absent-chain" && !open.length && ends.length) {
      return { answer: "fenced", why: "unresolved", intents: [], records, ends, reason: UNRESOLVED, position };
    }
    if (subject.kind === "unlinked-agent" && read.failure === "absent-chain" && !open.length && !records.length && !openKeys.length) {
      return { answer: "refused", why: "absent-chain", position };
    }
    return failClosed(read.failure, CHAIN_REASONS[read.failure], stored, records, [...new Set([...ends, ...openKeys])], position);
  }
  const intents = plans.filter(([, intent, plan]) => plan.status === "read" && (
    (intent.kind !== "start" || subject.kind === "unlinked-agent") && reaches(plan.document.reach, who, chain)
    || intent.kind === "start" && plan.document.reach.some(person => person.id === owner)
    || intent.kind === "end-membership" && owner === intent.person)).map(([key]) => key);
  const allIntents = [...new Set([...intents, ...unresolvedIntents])];
  if (intents.length > 0 || records.length > 0) return { answer: "fenced", why: "reached", intents: allIntents, records, ends, reason: REACHED, position };
  if (openKeys.length > 0) return { answer: "fenced", why: "open-key", intents: unresolvedIntents, records, ends: openKeys, reason: OPEN_KEY, position };
  if (unresolvedIntents.length > 0 || ends.length > 0) return { answer: "fenced", why: "unresolved", intents: unresolvedIntents, records, ends, reason: UNRESOLVED, position };
  const altered = plans.filter(([, , plan]) => plan.status === "read" && plan.document.altered.some(namesSubject)).map(([key]) => key);
  if (altered.length > 0) return { answer: "fenced", why: "altered", intents: altered, records, ends, reason: ALTERED, position };
  if (open.length === 0) return { answer: "clear", position };
  const { revision } = readChannelTagPolicy(head);
  if (revision === null) return failClosed("no-revision", NO_REVISION, stored, [], ends, position);
  return { answer: "unfenced-by-reach", revision, open: open.map(([key, intent]) => ({ key, intent })), reason: BY_REACH, position };
}

/** A clear or unaffected read releases only at its own position, after issuance is stored. */
export function releaseCheck(answer: FenceRead, snapshot: FenceSnapshot): boolean {
  return (answer.answer === "clear" || answer.answer === "unfenced-by-reach")
    && answer.position.incarnation === snapshot.position.incarnation && answer.position.sequence === snapshot.position.sequence;
}

/** What `committedLinkOf` answers for one run's own journal, taken as a value. */
type CommittedLink = { agentUid: string; linkSeq: number } | undefined;

type PendingLinkRead =
  | { answer: "pending"; arm: "a" | "b-first-link" | "b-later-link" | "c" }
  | { answer: "not-pending"; why: "committed" | "committed-elsewhere" | "reserved" | "release-prepared" | "another-agent" | "revoked" | "earlier-link" | "record-refused" | "first-link-refused"; reason: string };

type NotPendingWhy = Extract<PendingLinkRead, { answer: "not-pending" }>["why"];

const NOT_PENDING = {
  committed: "The link is already the current one, and a replacement root would rotate a live run.",
  "committed-elsewhere": "The committed link answer is not this journal's, so the read does not take it as this journal's commit and gives no replacement root.",
  reserved: "The journal has no binding yet, so no head can name a root for it and there is nothing to replace.",
  "release-prepared": "The journal's pins name the root it prepared, so replacing that root would stop the link from completing.",
  "another-agent": "The identity record belongs to another permanent ID, and this journal must not adopt or replace a record that is not its agent's.",
  revoked: "A revoked identity takes no replacement root.",
  "earlier-link": "A later link has replaced this one, and a root given to it would revive a run that ended.",
  "first-link-refused": "The record is not the one this journal's first link writes, so the first-link fence refuses it and a replacement root could never be committed.",
} as const satisfies Partial<Record<NotPendingWhy, string>>;

const NO_RECORD_LATER = "A later link needs the record of its earlier link, so with none the commit refuses it and a replacement root would be stranded.";
const OTHER_LINK = "The record is neither the earlier link's nor this lifecycle's own at the journal's link sequence and actor, so the commit refuses it and a replacement root would be stranded.";
const BEHIND = "The record is two or more links behind the journal's, and the commit writes the record's link sequence plus one, so its result can never equal the journal's and a replacement root would be stranded.";
const OTHER_OWNER = "The record's owner is not the journal's, so the read gives no replacement root for a link over another person's identity record.";

const notPending = (why: Exclude<NotPendingWhy, "record-refused">): PendingLinkRead => ({ answer: "not-pending", why, reason: NOT_PENDING[why] });
const recordRefused = (reason: string): PendingLinkRead => ({ answer: "not-pending", why: "record-refused", reason });

/** Whether the first link this journal writes would find `record`: the test the first-link fence makes, through the same record builder. */
const isFirstLinkRecord = (journal: LinkJournal, record: AgentIdentityRecord): boolean =>
  canonicalJson(record) === canonicalJson(firstIdentity(journal, record.createdAt));

/** The record is the journal owner's, and either the immediately earlier link's or this lifecycle's own at the journal's link sequence and actor, as the commit reads it. */
function classifyLater(journal: LinkJournal, record: AgentIdentityRecord): PendingLinkRead {
  if (record.owner !== journal.owner) return recordRefused(OTHER_OWNER);
  if (record.current.lifecycleUid === journal.lifecycleUid) {
    const adopted = record.linkSeq === journal.linkSeq && record.current.actor === journal.actor;
    return adopted ? { answer: "pending", arm: "b-later-link" } : recordRefused(OTHER_LINK);
  }
  if (record.linkSeq === journal.linkSeq - 1) return { answer: "pending", arm: "c" };
  return recordRefused(record.linkSeq < journal.linkSeq - 1 ? BEHIND : OTHER_LINK);
}

function classifyRecorded(journal: LinkJournal, record: AgentIdentityRecord): PendingLinkRead {
  if (record.agentUid !== journal.agentUid) return notPending("another-agent");
  if (record.state === "revoked") return notPending("revoked");
  if (record.linkSeq > journal.linkSeq) return notPending("earlier-link");
  if (journal.linkSeq !== 1) return classifyLater(journal, record);
  return isFirstLinkRecord(journal, record) ? { answer: "pending", arm: "b-first-link" } : notPending("first-link-refused");
}

/**
 * Whether a link journal is a pending link, and by which arm. A pending link is bound, not committed,
 * and its identity record is in one of three states: (a) absent on a first link; (b) active, naming
 * this lifecycle and actor at the journal's link sequence, in its first-link form (the record the
 * first-link fence accepts) or, owned by the journal's owner, its later-link form (the record the
 * commit adopts); (c) active, owned by the journal's owner, on a later link with a link sequence
 * exactly one below the journal's, since the commit writes the record's link sequence plus one. A
 * later link whose record is owned by another person, or is two or more links behind, answers
 * `record-refused`, each with its own reason. `committed` counts only when it names this journal's
 * agent and link sequence. The answer reads the values as they stand: it does not show the identity
 * record's storage revision or whether the predecessor run has settled, so `pending` says the
 * record state fits the arm, not that the commit will succeed.
 */
export function classifyPendingLink(input: { journal: LinkJournal; committed: CommittedLink; record: AgentIdentityRecord | undefined }): PendingLinkRead {
  const { journal, committed, record } = input;
  if (committed !== undefined) return notPending(committed.agentUid === journal.agentUid && committed.linkSeq === journal.linkSeq ? "committed" : "committed-elsewhere");
  if (journal.stage === "reserved") return notPending("reserved");
  if (journal.stage === "release-prepared") return notPending("release-prepared");
  if (record !== undefined) return classifyRecorded(journal, record);
  return journal.linkSeq === 1 ? { answer: "pending", arm: "a" } : recordRefused(NO_RECORD_LATER);
}
