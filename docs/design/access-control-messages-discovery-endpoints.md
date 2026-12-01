# Access rules for every entity

Status: design draft, revision 2, for the owner's decision. Nothing here is decided unless it is listed
under "Decided". Base: draft PR 11280 (SPEC §15, "Tags and access rules"). Code citations are at main
5cd2165efe. Revision 1 added four actions to §15. A review panel and a measurement showed that the
additions needed a general model under them, and the owner asked for one on 1 Dec 2026: "I want
everything to be able to be scoped access. Like we have entities and we have access, and somehow it
needs to be general."

## Why

§15 gives a space one rule shape: who may, or may not, do an action on which object. It covers reading
and posting on channels, calling one pinned endpoint instance, and launching a template. Access that has
no rule today:

- **Direct messages.** Every agent credential carries `inst.*.*.<owner>.<actor>`
  (`packages/core/src/provision-permissions.ts:531`), so any agent may message any other.
- **Role requests.** Every agent may send to every role queue (`provision-permissions.ts:532`).
- **Discovery.** Presence and the channel registry are read in bulk (`provision-permissions.ts:598-599`,
  `:615`). The chat `STREAM.INFO` row (`:562`) reveals channel names, sender ids and counts for channels
  an agent may not read (SPEC §9). Every agent may `describe` every endpoint
  (`packages/core/src/endpoint-grants.ts:344-351`).
- **Ordinary endpoint calls.** A §15 `call` rule names one command on one instance.
- **People.** A hosted space gives a person no access, read, or read and write on every channel at once.
  Nothing keeps one person out of one channel.

## Threat model

Defended against: an agent in the space that misbehaves or is steered by injected text, another member's
agents in a shared space, and a member who writes rules to harm another member (lockout, forced
reissue, credential bloat).

Not defended against: a process with shell access as the same OS user (a custody problem, draft 11276),
the broker operator or an admin credential (plaintext to them, SPEC §9), and an open development space,
which has no authentication.

Scope: rules apply in a user-auth space with enforced revocation, as §15 requires. An open space and a
static-credential space accept no policy write, so nothing here applies there.

A rule inside a space is weaker than a separate space. One broker account still carries both sides of
the rule. Whether the product may present such a rule as a security boundary is an open decision (2).

## The model

### Entities

An entity has a kind and a stable ID. The kinds are `person`, `agent`, `channel`, `endpoint`,
`template` (all in §15.1), plus `role` (a work queue, keyed by its name) and `space` (the space itself).
A later kind MUST declare its ID, its actions and where each action is enforced before any reader or
writer accepts a rule that names it. That is the extension point for moderated channels, quotas and
federated spaces.

A run's actor (§14) has no permanent ID. It is an agent under its owner that only an `owner`, `all` or
`person` selector can match. A person's every credential is governed: the interactive rows, the
operator CLI mint, and the observer and admin profiles. A profile that keeps an unfiltered read for a
governed person is a way around the rule and MUST NOT be issued.

### Selectors

`who` and `which` each select a set of entities. A selector is one of:

| Selector | Selects |
| --- | --- |
| `{ kind, id }` | one entity |
| `{ kind, tags }` | entities of that kind carrying every listed tag |
| `{ kind, owner }` | agents, endpoints or the person under one owner |
| `{ kind: "channel", pattern }` | channels matching a §3 pattern |
| `{ kind, all: true }` | every entity of that kind, including later ones |

Any selector MAY carry `except`, a list of selectors of the same kind that are removed from it. A set
with an exception is still a set, so evaluation stays independent of rule order. §15 had no way to say
"everyone" or "everyone except". Both are needed for the owner's decided cases ("nobody else's agents may
message mine", "everything except X"), and proven systems have both (Cedar's unscoped principal and
`forbid ... unless`, SpiceDB's `user:*` and `reader - banned`).

### Actions

| Kind | Actions |
| --- | --- |
| `channel` | `discover`, `read`, `post` |
| `agent`, `person` | `discover`, `message` |
| `role` | `discover`, `message` |
| `endpoint` | `discover`, `call` |
| `template` | `discover`, `launch` |
| every kind | `manage` |

One rule MAY list several actions of one kind, so a person writes one rule for one intent. `call` takes
commands: one name, a list of 1 to 32 names, or `"*"`.

`message` is one action on three destinations. To an agent or a person it is a direct message. To a role
it is a request to the role's queue. Revision 1 called the last one `ask`. Two reviewers found the
second name unnecessary, because the destination kind already says which route is meant.

### Decision

An action is allowed when some grant covers it and no forbid covers it (§15.3, unchanged). Two additions:

- **Hidden means unreachable.** When `discover` is not allowed on an entity, no other action on it is
  allowed either. The evaluator applies this while it computes access, including the caps of §15.3, so
  a hidden entity can never justify another grant.
- **Any other allowed action implies `discover`** of the same entity, for kinds that define discovery.
  A forbid on `discover` still wins.

### Authority

One rule says who may write what, for every kind. It replaces the per-action cases of revision 1 and
contains option C, endpoint caller grants and recipient-side rules as instances.

Every entity has a **controller**: an agent is controlled by its owner, a person by themselves, an
endpoint by its proved service owner (§13.1, §13.15), and a channel, role, template or the space by the
space owner. A later kind may name a narrower controller, for example a channel moderator.

| | Grant | Forbid |
| --- | --- | --- |
| **Writer controls the subject** | Delegation: pass on access the writer holds, never more (§15.3 caps) | "My agents may not ..." |
| **Writer controls the object** | Admission: "these may act on my thing" | "These may not act on my thing" |

Each match is clipped to the side the writer controls, when the rule is written, when it is evaluated
and when it is removed. A tag that later lands on someone else's entity never brings that entity under
the rule. A tag edit is checked against every rule that reads that tag, as if the editor had written
the rule.

`manage` on an entity is the permission to tag it and to write rules that name it, within the table
above. The default persona holds `tags` and `access`, which are `manage` over what its owner controls.
An agent holds them when its persona lists them, and a person can forbid them like any other access.
This is the owner's decision of 1 Dec: agents manage permissions "if they have the right permissions".
One consequence for him to weigh: an agent that holds `access` can forbid its sibling agents anything
its owner could. The design adds no special guard. The audit record and a person's ability to remove
`access` from an agent are the controls.

**A launched agent never exceeds its launcher.** The effective access of an agent started by another
principal is capped, at every evaluation, by the launcher's effective access, forbids included. Main
already checks a spawned agent's grants against its spawner at each renewal
(`implementations/auth/src/ledger.ts`, `assertWithinSpawnerGrant`). The cap extends that check to seed
grants and forbids. Without it, an agent that holds `spawn` could stop a restricted sibling and start
it again under the same name: the new agent has a new permanent ID, so no exact or tag rule written
against the old one matches it (§15.1). With the cap, the new agent can do nothing its launcher could
not do itself. Whether a restart continues the old ID or starts a new one is chosen by the owner or a
launcher the owner registered, as the permanent agent ID design says (draft 10893). It is never
chosen by the agent being restarted. A forbid meant to outlive a respawn is written on an owner or a tag the launcher cannot
remove, never on one ID.

The space owner, acting as a person, can always read and remove every rule. No rule can forbid that. It
is the way out of a lockout.

### Defaults are rules

The open default is not built into the evaluator. When a space is created, the authority writes seed
grants owned by the space owner: every agent and person may `discover` and `message` every agent,
person and role, and may `discover` every channel, endpoint and template. A space with only the seeds
behaves as every space does today.

- **A closed space** is created with narrower seeds. A deployment chooses its seeds. Stock ships the open
  set.
- **A hosted space's three levels** (no access, read, read and write on every channel) become three
  presets of seed grants per person.
- **Closing one thing** is one forbid. "Only these may message my agent" is one forbid on everyone
  `except` the allowed set.

Revision 1 proposed closing a space with a blanket forbid followed by grants. That cannot work: a forbid
wins over every later grant.

## Enforcement

Each action is enforced in one of two ways, declared per kind and action.

- **Compiled.** The decision becomes publish and subscribe rows on the subject's own credential. Used
  only when the result is small and shaped like a subject pattern.
- **Mediated.** The trusted component that already sits on that path, at the object's side, checks the
  decision for each operation.

| Kind and action | Enforcement | Component |
| --- | --- | --- |
| `channel` `read`, `post` | Compiled, as §15.4 | Broker, plus the history reader |
| `agent`, `person` `message` | Mediated | Delivery daemon |
| `role` `message` | Compiled for the queue, mediated per holder | Broker, then the delivery daemon at take |
| `endpoint` `call` | Compiled, as §13.9, with instance admission | Broker, endpoint host |
| `discover` | Mediated for a principal with something hidden | Registry |
| `template` `launch`, `manage` | Mediated | Authority |

Three rules hold for every row:

1. **One evaluator.** Compiled rows, a mediator's check and a listing all come from the same decision
   function. Two systems shipped a defect where a ban held for a check and not for a list (SpiceDB
   CVE-2022-21646, OpenFGA PR 3350). Every list path gets a test with "everyone except one".
2. **A legal rule is never refused for size.** Compiled rows are used only where they fit. Revision 1
   lowered `message` to one row per recipient. The measurement in issue 11647 found that an agent's
   credential is 14,042 bytes with no grants, against the 16,384 byte gate of §13.9, which leaves room
   for 8 exact rows or 12 per-owner rows. Per-recipient rows are out.
3. **One member's rule never changes another member's credential.** A rule about who may reach my
   agent is enforced where my agent receives. Nobody else is reissued or reconnected because of it.

### Direct messages

Senders keep publishing on `inst.<recipient>.<sender>` as today
(`packages/core/src/endpoint-messaging.ts:393`). In a space where at least one `message` rule beyond
the seeds exists, delivery is mediated:

- The recipient's DM consumer is created by the provisioner and bound by name (SPEC §8). The authority
  moves its filter from `inst.<recipient>.>` to an accepted subject that only the delivery daemon may
  publish. No credential changes, so nobody reconnects.
- The delivery daemon reads each message on `inst.>`, evaluates the decision for that sender and
  recipient at the committed policy, and republishes an allowed message on the accepted subject. It
  deletes a refused message from the stream, so a blocked sender cannot fill it.
- A refused sender gets a notice from the daemon, on the path the daemon already uses for notices to a
  sender (`packages/core/src/provision-service-permissions.ts:684`). The notice names the target and
  says the message was refused. It does not name the rule. When the sender may not discover the
  recipient, no notice is sent, which is what a message to an unknown ID gets today.
- The recipient is not told about a refused message. Its owner sees refusals in the audit record.
- When the daemon is down, messages wait in the stream and nothing is lost or delivered unchecked.

The sender's publish is accepted and stored in every case, as a publish to an absent alias is today
(the DM stream captures `inst.>`). So a client that talks to the broker directly sees the same result
for a hidden target and for a name that does not exist. A broker deny row could not give that: it
answers a permission violation for a blocked target and an acknowledgement for an absent one.

A person as recipient is the person's interactive principals. The rule names the person
(`[issuer, sub]`, §15.1) and the daemon applies it to each of them.

Two costs to weigh. The refusal arrives as a notice a moment later, where a broker refusal is
immediate (0.5 to 4 ms measured in issue 11647). And every DM in such a space passes the daemon. Both
are to be measured before the SPEC text states them.

### Role requests

A sender's right to use a queue is compiled: the row `svc.<role>.<sender>` exists only for roles the
sender may message. Roles are few, so the rows fit.

A holder already takes each request through the delivery daemon before it shows it (SPEC §8.1). The
daemon refuses the take when the sender may not message or discover that holder, and the request stays
queued for another holder. A sender whose request no eligible holder can take gets what a role with no
holder gives today. The notice that names the taker can therefore never name a hidden agent.

Holding a role stays a launch capability. A role exists as an object once the space owner or a persona
names it. It is controlled by the space owner. Holding a role does not make an agent its controller.

### Discovery

A principal from whom nothing is hidden keeps today's bulk rows. For a principal from whom at least one
entity is hidden, the authority issues a credential without the bulk presence, registry and chat
`STREAM.INFO` rows and with a capability that selects scoped discovery. The client reads that
capability. It never probes and falls back.

- The registry answers `agents` and `channels` beside `endpoints` (§13.20), each returning only rows
  the caller may discover, paged the same way. A client with scoped discovery holds no presence or
  registry watch of its own. A broker-pinned watch needs one consumer per filter, and the scale review
  counted hundreds of thousands of consumers on one bucket for a 2,000-agent space with one hidden
  agent. A live roster for such a client is a feed the registry serves, already filtered.
- The registry keeps one watch of presence, the channel registry and policy in memory and answers
  from it. On main it caches nothing between calls
  (`implementations/registry/src/answer.ts`), so each page of a listing would scan every presence key. Channel
  watermarks are read once and shared for a short time across callers.
- The registry projects each row. A visible agent's presence record can name a hidden channel in its
  channel modes, and a role request's status can name a hidden holder. The reader removes such
  references before it answers. A raw watch is offered only where the whole record is safe.
- `describe` is narrowed to endpoints the caller may discover. The `endpoints` answer stays a view of
  the recorded ceiling, intersected with the current decision.
- A request addressed to an agent on the principal route (§13.21) is checked against that agent at
  admission, like a message.

Scoped discovery withdraws or replaces every read that can return a hidden record. The first review
against main listed them, and the SPEC text MUST carry the same closed list with a test per row:

| Read on main | Scoped discovery |
| --- | --- |
| Presence Direct Get and watch (`provision-permissions.ts:598-599`) | Registry `agents` |
| Presence and registry `STREAM.INFO` with a subject filter (`:562`) | Withdrawn |
| Registry Direct Get, `STREAM.MSG.GET` and watch (`:609`, `:615-617`) | Registry `channels` |
| Chat `STREAM.INFO` (`:562`) | Counts come with the `channels` answer |
| Event payload `STREAM.INFO` (`:752`), which lists every publishing agent | Withdrawn |
| Task `STREAM.INFO` for role holders (`:639`), which shows who asked | Withdrawn |
| Mention notice naming a target that may not read the channel | A hidden target is treated as an unresolved name: no notice, no copy |
| Take notice naming the holder | A hidden holder cannot take |
| `describe` of any endpoint | Narrowed |

The channel join on main reads the chat `STREAM.INFO` for its watermark
(`packages/core/src/endpoint-consumers.ts:447-451`). A client that predates scoped discovery cannot
join a channel without that row. See "Mixed versions".

Listing a large space is the known hard case. Published guidance puts filtering by a precomputed set
at about 10,000 objects per caller. The registry therefore filters while it pages, from the same
decision function, and the cost for a 200-agent and a 2,000-agent roster is to be measured.

Hiding one entity from everyone moves every principal to scoped discovery once. That is a single
change of class per principal, done in batches. Later hide and unhide writes change no credential.

### Endpoint calls

A `call` rule selects among the commands that verified instance declarations declare. It is then
intersected with the caps of §15.3, the proved service owner's authority and the existing request-form
ceiling: rail, route, target mode and instance. It never creates a request form the ceiling lacks.
`"*"` and a class-wide command cover later registrations only when the service owner's authority covers
them. Otherwise the authority fences the new registration until the rule is evaluated for it.

Four limits follow from main and bind the lowering:

- A single-label endpoint such as `manager` is served by instances of several owners. A class-wide
  form on it reaches all of them, so a class-wide rule for a single-label endpoint needs the operator's
  authority and is otherwise refused. Rules for a reverse-DNS endpoint are bounded by its owner's claim
  (§13.2).
- §13.9 has no instance row with an open instance position. "Every instance" lowers to the class rows
  or to one row per registered instance, never to a new row shape.
- A targeted command carries a mode and target tokens. One untargeted row does not cover it. `"*"`
  expands per declared command and mode.
- On a space with a permission system the request rides `ep.v1` and the registry reads a recorded
  ceiling per generation (§13.15, §13.20). A rule change produces a new generation like any other
  ceiling change.

A new instance of an endpoint that callers already reach through class rows changes no caller's
rows, so it reissues nobody. When a `call` rule's rows would not fit the caller's credential, the
decision is enforced at instance admission for that caller, as §15.4 already allows.

A member may forbid their own agents from calling anything. That is the subject side of the authority
table and a change to §15.2, where only the service owner writes `call` rules.

### People on channels

A person is a principal like an agent. "Ana may not read `payroll`" is one forbid. The authority lowers
it to the rows of Ana's interactive principals as §15.4 lowers any channel forbid: a subscribe deny
for live traffic, and the history reader for stored posts, replay and mentions that carry content. A
hosted backend that reads a channel for a person's web session is a trusted reader under §15.3 and
MUST apply the same decision.

## Evaluation cost

A decision for a pair of entities depends only on each side's kind, owner, tags and the rules that
name it by ID. The evaluator groups entities with the same signature and decides per pair of groups.
The scale review put a naive evaluation at 4 x 10^8 pairs for 20,000 agents, and at about 10^4 for the
same space in 100 groups. The evaluator MUST work per group, and a write's preview is computed the
same way.

Credential reissue caused by a rule change is the authority's own act. It runs under its own budget
and MUST NOT be counted against the connect rate limits that protect the exchange from clients
(600 per owner per minute on main). The scale review found that a change touching 2,000 agents of one
owner would otherwise leave most of them offline for minutes. A sweep reads the broker's connection
list once, not once per batch.

## Consistency

Policy has a revision. Every mediator decides on the committed policy and never on a revision older
than the content it is deciding about. The fences of §15.5 order a rule change against credential
release. The same order applies to a mediator: a change is reported as applied only after each
mediator on an affected path has confirmed the new revision. A mediator that cannot read the policy
refuses.

## Aliases

Rules name the permanent `agentUid`. Mediators resolve the current alias through the committed link at
decision time, so a freed alias taken by another agent inherits nothing. Compiled rows name aliases
only for patterns that quantify over an owner or a kind. No compiled row names one recipient, so the
alias window of revision 1 is gone.

## Change records

- **Audit.** Every tag and rule write and removal is recorded with the writer, the time, the record
  before and the record after. The record outlives the rule. This is a requirement on the §15 store.
- **Preview.** A write can be evaluated without storing it. The answer lists which principals gain or
  lose which access.
- **Explanation.** The authority answers "why can X do this to Y" and "why not" with the rules and
  grants that decided it, to a caller who may manage X or Y.

## Mixed versions

- **Vocabulary census.** §15.3 enables forbid writes after a census of every issuer and authorizer. A
  process that understands base §15 need not understand `message`, `discover`, `manage`, `role`, `all`
  or `except`. The census therefore records the vocabulary each process enforces, for grants and
  forbids alike, and a rule is storable only when every process on its enforcement path lists its
  vocabulary.
- **Servers first.** The registry questions, the daemon's mediation and the evaluator ship dormant
  before any client depends on them and before any writer can store a rule.
- **Old clients.** With no rule beyond the seeds, every credential and path is as today. Scoped
  discovery breaks a client that predates it, because that client joins a channel through a row scoped
  discovery withdraws. No census covers clients. So a client declares at credential exchange that it
  supports scoped discovery, and the authority issues a scoped credential only to a client that
  declared it. A write that would hide something from a principal on an older client shows that in its
  preview. Stored, it leaves that principal without a credential until its client is updated, and the
  refusal names the update. It never leaves the hidden entity visible.
- **Running agents.** A `message` rule reconnects nobody. A `discover` rule reissues only the principals
  whose discovery class changes. Channel and `call` rules follow §15.5.

## Build order

Each step is its own pull request. Each new name or SPEC sentence goes to the owner as a draft.

1. SPEC text: selectors, actions, authority, seeds and the enforcement table, added to §15 in draft
   11280's follow-up.
2. Measurements: mediated DM delivery (latency, daemon load, consumer filter move), registry listing at
   200 and 2,000 agents, and a seed set's evaluation cost.
3. Evaluator with seeds, audit, preview and explanation. No writer.
4. Mediators, dormant: the daemon's DM check and take check, the registry questions with projection.
5. Client readers: refusal notices, scoped discovery by capability.
6. Writers, behind the vocabulary census.
7. Hosted: presets for people, one place to see and change access.

## Decided

The owner's answers of 1 Dec 2026.

- Stock default is open. "In the open source it needs to be generic."
- A member may forbid other people's agents from messaging or seeing their own agents.
- A refused action tells the sender, without naming the rule.
- A hidden entity is also unreachable.
- A rule governs who may send requests to which role.
- An open development space has no access control, and `cotal up` says so.
- A person can be the target of a rule.
- Every rule and tag change leaves an audit record.
- Agents manage permissions when they hold the permission to do so.

## Decisions for the owner

1. **Endpoint call forms.** One rule names one command, a list, or every command. Recommendation: yes.
2. **A rule inside a space as a security boundary.** Recommendation: yes, once every read path applies
   it, with the product saying what is not yet hidden.
3. **Refusal by notice.** A refused DM is reported by a notice a moment after the send.
   Recommendation: accept. The alternative keeps an immediate refusal for at most about ten rules per
   agent.
4. **`ask` becomes `message` on a role.** Recommendation: yes.
5. **An agent with `access` can forbid its siblings.** Recommendation: accept, with audit and removal as
   the controls.
6. **A launched agent never exceeds its launcher,** forbids included. Recommendation: yes.
7. **Hiding from an agent on an old client stops that agent** until its client is updated. The write's
   preview says so first. Recommendation: yes. The alternative leaves the hidden thing visible to it.
8. **A client declares scoped discovery at credential exchange.** A new field on the exchange request.
   Recommendation: yes.
9. **A refused message is not shown to the recipient.** Its owner sees it in the audit record.
   Recommendation: yes.

## Not in this design

- **Per-agent rate limits.** A quota needs time and state. It fits the model as a later kind of rule.
- **End-to-end encryption and signed envelopes** (SPEC §11).
- **Moderated channels.** A channel moderator is a narrower controller under the authority table.
- **Full metadata containment for every principal.** It needs the channel-major stream model on the
  roadmap.

## Sources for the model

Cedar (arXiv 2403.04651, 2407.01688), Zanzibar (USENIX ATC 2019), Kubernetes RBAC reference, Discord
developer documentation on permissions, Matrix room version 12, Kafka authorization documentation and
KIP-290, Google Cloud IAM policy types, NIST NGAC, Synadia's guidance on NATS subject hierarchies and
on changing permissions with auth callout, Authzed's guidance on protecting a list endpoint, and the
survey "Rethinking Access Control for AI Agents" (arXiv 2611.06764).
