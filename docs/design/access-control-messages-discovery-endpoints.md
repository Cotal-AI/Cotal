# Access rules for every entity

Status: design draft, revision 3, for the owner's decision. Nothing here is decided unless it is listed
under "Decided". Base: draft PR 11280 at 85f9c67663 (SPEC §15, "Tags and access rules"), which already
has the management actions `tags` and `access`, a person as a rule target and the audit trail (§15.6).
Code citations are at main 5cd2165efe. The owner asked for a general model on 1 Dec 2026: "I want
everything to be able to be scoped access. Like we have entities and we have access, and somehow it
needs to be general."

Revision 3 answers the second review round. It names where a grant comes from, replaces the single
`manage` action with the base's `tags` and `access`, corrects three claims that main does not support
(role holders, a member's first hide, lossless direct messages), and gives each mode of enforcement an
explicit switch.

## Why

§15 gives a space one rule shape: who may, or may not, do an action on which object. It covers reading
and posting on channels, calling one pinned endpoint instance, and launching a template. Access that has
no rule today:

- **Direct messages.** Every agent credential carries `inst.*.*.<owner>.<actor>`
  (`packages/core/src/provision-permissions.ts:531`), so any agent may message any other.
- **Role requests.** Every agent may send to every role queue (`provision-permissions.ts:532`).
- **Discovery.** Presence and the channel registry are read in bulk (`provision-permissions.ts:598-600`,
  `:609-617`). The chat `STREAM.INFO` row (`:562`) reveals channel names, sender ids and counts for
  channels an agent may not read (SPEC §9). Every agent may `describe` every endpoint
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
the rule. A rule protects content and the records the server writes about an entity. It does not stop a
member from naming a hidden entity in the text of a post, so it promises no anonymity. Whether the
product may present such a rule as a security boundary is an open decision (2).

## The model

### Entities

An entity has a kind and a stable ID. The kinds are `person`, `agent`, `channel`, `endpoint` and
`template`, as §15.1 defines them, plus `role`. A role is a work queue. Its ID is its role name (§4).
It exists from the first persona, rule or request that names it, and its records are kept by name while
it has no holder, as §15.1 keeps a channel's. The space owner controls it. Holding a role does not make
an agent its controller.

A later kind MUST declare its ID grammar, its lifetime, its controller, its actions, and every path on
which each action is enforced or observed, before any reader or writer accepts a rule that names it.
The promise to later kinds is that an unknown feature is rejected safely. It is not that every later
feature fits this evaluator. A quota needs time and state, and a foreign space needs an identity and a
trust agreement.

A run's actor (§14) has no permanent ID. It is an agent under its owner that only an `owner`, `all` or
`person` selector can match. A person's every credential is governed: the interactive rows, the
operator CLI mint, and the observer and admin profiles. A profile that keeps an unfiltered read for a
governed person is a way around the rule and MUST NOT be issued.

### Selectors

`who` and `which` each select a set of entities. §15.1 has the first three selectors. This design adds
the last two and `except`.

| Selector | Selects |
| --- | --- |
| `{ kind, id }` | one entity |
| `{ kind, tags }` | entities of that kind carrying every listed tag |
| `{ kind: "channel", pattern }` | channels matching a §3 pattern |
| `{ kind, owner }` | the agents or endpoints under one owner |
| `{ kind, all: true }` | every entity of that kind, including later ones |

A selector MAY carry `except`: 1 to 16 selectors of the same kind, none of them `all` and none carrying
its own `except`, whose members are removed from the set. A selector is a set and never a match order,
so two overlapping patterns or an exception leave evaluation independent of rule order. The authority
MUST reject a rule with an unknown or malformed selector or exception. It MUST NOT read a failed
exception as empty, because that would widen a forbid or a grant silently.

The tag edit check of §15.2 covers a tag listed in `except` as it covers any other. Adding or removing
a tag that an exception reads changes who a forbid covers.

§15 had no way to say "everyone" or "everyone except". Both are needed for the decided cases ("nobody
else's agents may message mine"), and proven systems have both (Cedar's unscoped principal and
`forbid ... unless`, SpiceDB's `user:*` and `reader - banned`).

### Actions

| Kind | Actions |
| --- | --- |
| `channel` | `discover`, `read`, `post` |
| `agent`, `person` | `discover`, `message` |
| `role` | `discover`, `message` |
| `endpoint` | `discover`, `call` |
| `template` | `discover`, `launch` |

A rule carries one action, as in §15.1. `call` keeps the base's exact form, one command on one
instance, and gains two: a list of 1 to 32 command names, and `"*"`. A list or `"*"` is a way to select
among call forms that are each authorized by themselves. It is not a third kind of permission.

`message` is one action on three destinations. To an agent or a person it is a direct message. To a role
it is a request to the role's queue. It grants entry to the queue and no right to address a particular
holder.

The management actions stay as §15.1 and §15.2 define them: `tags` on the object being tagged and
`access` on the people or agents a rule governs. Revision 2 merged them into one `manage` action. That
would have let a persona that holds only `tags` write rules, so it is withdrawn.

### Decision

The evaluator decides one concrete triple: a subject, an action and an object. The reference decision
below is normative. An implementation MAY share work between subjects only where it has shown the
decisions equal at that policy revision, for checks, listings and previews alike. Two agents with the
same owner and tags can still differ, by launcher, by an exact grant or by a request-form ceiling.

1. **Forbids.** Collect every forbid that covers the triple, by its stored selectors and recorded
   scope (§15.3).
2. **Grants.** Start from the independent grants and add rule grants as "Where a grant comes from"
   allows, until nothing more can be added. Grants that depend only on each other add nothing.
3. **Justified.** An action is justified when a grant from step 2 covers it and no forbid from step 1
   does. This step does not look at `discover`.
4. **Visible.** For a kind with discovery, an object is visible to a subject when no forbid covers
   `discover` on it and either a `discover` grant is justified or some other action on it is
   justified. In a closed space one justified `post` therefore makes the channel visible.
5. **Allowed.** An action is allowed when it is justified and its object is visible. Every cap in
   step 2 tests "allowed", so a hidden object can never support another grant.

Steps 2 to 5 are one least fixed point. Forbids are fixed first, so the result does not depend on
record order.

### Where a grant comes from

Revision 2 gave one table for who may write a rule and left open where the first grant comes from.
There are three sources.

- **The baseline.** Each space has one baseline: a set of independent grants in the sense of §15.3,
  which depend on no rule. It is a record of its own kind, written by the authority and replaceable
  only by the space owner. A space with no stored baseline is evaluated with the stock baseline, so
  installing this design writes nothing and changes nothing. The stock baseline is today's behaviour:
  every agent and person may `discover` and `message` every agent, person and role, and may `discover`
  every channel, endpoint and template. Membership grants stay independent as today, and launch and caller grants
  keep their existing authority limits (§15.3).
- **Delegation.** A writer whose reach covers `who` (§15.2) passes on access the writer holds. The
  caps of §15.3 apply: the author, the writer of each matching tag and the subject's owner must each
  be allowed the concrete action.
- **Admission.** A writer who controls every object the rule can select admits subjects to those
  objects. An agent is controlled by its owner, a person by themselves, an endpoint by its proved
  service owner (§13.1, §13.15), and a channel, role or template by the space owner. An admission
  grant originates access to that object. The delegation cap does not apply to it, because the writer
  is not passing on something held elsewhere. Main already works this way for endpoints: a service
  owner grants a caller without asking the caller's owner.

A write states which of the two it relies on, and the authority records it with the writer's scope on
that side. A rule is never both. Forbids follow the same two sides: "my agents may not" on the subject
side, "these may not act on my thing" on the object side.

Ceilings that apply to every grant, whatever its source: any forbid, from either side; the issued
ceiling of the subject's own credential chain; and for `call` the proved service authority and the
existing request-form ceiling. So Ana may admit Bo's agent to her endpoint, and Bo may still forbid his
agent from calling it.

Whether admission may originate access, or may only consent inside a ceiling the subject's owner
already granted, decides what a closed space means. It is an owner decision (10).

**Scope at write, evaluation and removal.** Each match is clipped to the recorded side and scope when
the rule is written and when it is evaluated. A tag that later lands on someone else's entity never
brings that entity under the rule. Removal needs authority over the rule's whole recorded scope, not
over today's matches: Bo, who manages one agent that a space-wide rule covers, cannot remove that rule.

**Who holds `tags` and `access`.** As §15.2: the member defaults and the default persona hold both, an
agent holds them when its persona lists them, and a rule can narrow or forbid either. This is the
owner's decision of 1 Dec: agents manage permissions "if they have the right permissions". An agent
that holds `access` can forbid its sibling agents anything its owner could. The design adds no guard.
The controls are which personas receive `access`, the audit record, and a person removing `access`
from an agent. Audit shows a harmful rule afterwards. It does not prevent it (decision 5).

A member can forbid their own management of their own agents. The write's preview says so, and the
space owner repairs it. The space owner, acting as a person, can always read and remove every rule and
replace the baseline. No rule can forbid that. It is the way out of a lockout.

**A forbid on a launcher binds what it launches.** An agent that holds `spawn` could stop a restricted
sibling and start it again under the same name. The new agent has a new permanent ID, so no exact rule
written against the old one matches it (§15.1). Main already walks the delegation chain of every
managed agent at spawn and at each renewal, refuses a missing parent or a cycle, and stops at an admin
or parentless root (`implementations/auth/src/ledger.ts:398-436`). The same walk carries forbids: a
forbid that covers an ancestor on that chain covers the agent. Grants keep main's rule, so a delegated
grant stays inside the launcher's and an admission grant made to the agent itself stays its own.
Revision 2 capped the launched agent's whole effective access by its launcher's. That also removed
access someone else had admitted the agent to, so it is replaced by this narrower rule (decision 6).

The cost is main's: a change to a parent changes its children at their next renewal, and a child whose
parent's grant is gone is refused until the owner grants the parent again or launches the child anew.
A restart that continues the same permanent ID keeps its place in the chain. Whether a restart
continues the ID is chosen by the owner or a launcher the owner registered (draft 10893), never by the
agent being restarted. A restriction meant to hold however an agent is started is written on its owner
or on a tag only a person can remove.

### Closing a space, a channel or an agent

- **A closed space** has a narrower baseline, chosen by its space owner. Stock ships the open one.
  Access is then opened by grants: the space owner for channels, roles and templates, each member for
  their own agents, each service owner for their endpoints. A hosted product's presets for people are
  that product's choice of baseline and grants. They are adapter policy and not part of
  `@cotal-ai/core`.
- **Closing one thing** is one forbid. "Only these may message my agent" is one object-side forbid on
  everyone `except` the allowed set.

A blanket forbid followed by grants cannot close a space: a forbid wins over every grant.

### What one intent costs in rules

| Intent | Rules |
| --- | --- |
| Only my team may message my agent | 1: forbid `message` on the agent, `who` all `except` the team |
| Nobody else reaches my agent at all | 1: forbid `discover` on the agent, `who` all `except` my own. Hidden means no message, no role request reaches it, no call addressed to it |
| The same for the endpoints my agent serves | 1 more: forbid `discover` on endpoints by `owner` |
| Keep Ana out of `payroll` | 1: forbid `read` on the channel. Add a `post` forbid to stop her posting, and `discover` to hide the name |

An exception shapes the forbid and grants nothing. In a closed space the excepted team still needs a
grant. One worked example with names, rules and the resulting rows goes into the SPEC text.

## Enforcement

Each action is enforced in one of two ways, declared per kind and action.

- **Compiled.** The decision becomes publish and subscribe rows on the subject's own credential.
- **Mediated.** The trusted component that already sits on that path, at the object's side, checks the
  decision for each operation.

| Kind and action | Enforcement | Component |
| --- | --- | --- |
| `channel` `read`, `post` | Compiled, as §15.4 | Broker, plus the history reader |
| `agent`, `person` `message` | Mediated | Delivery daemon |
| `role` `message` | Compiled for entry to the queue, mediated for release to a holder | Broker, then the delivery daemon |
| `endpoint` `call` | Compiled, as §13.9, narrowed at instance admission | Broker, endpoint host |
| `discover` | Mediated in a space with scoped discovery | Registry |
| `template` `launch`, `tags`, `access` | Mediated | Authority |

Four rules hold for every row:

1. **One evaluator.** Compiled rows, a mediator's check, a listing, a preview and an explanation all
   come from the same decision. Two systems shipped a defect where a ban held for a check and not for
   a list (SpiceDB CVE-2022-21646, OpenFGA PR 3350). Every list path gets a test with "everyone except
   one".
2. **Size.** A mediated action is never refused for size. A compiled path keeps the precommit refusal
   of §15.5: when the rows a rule needs would not fit the credential, the write is refused, nothing is
   stored, and the writer is told why. Instance admission may narrow a broker route the ceiling
   already holds. It cannot create a missing route or widen the ceiling. Denial, omission of a row and
   mediation are three different things and the SPEC text keeps them apart.
3. **Who is reissued.** A `message` rule reissues nobody. A `discover` rule reissues nobody once the
   space has scoped discovery on. Turning scoped discovery on reissues every principal once, and only
   the space owner does that. Revision 2 said one member's rule never changes another member's
   credential. For hiding that was false, and "Discovery" says what replaces it.
4. **An upgrade stops nothing.** Installing a release that carries this design changes no credential
   and no path. Each mode below starts at an explicit policy write.

### Direct messages

**Today.** A sender publishes on `inst.<recipient>.<sender>` (`packages/core/src/endpoint-messaging.ts:393`).
`DM_<space>` captures `inst.>` with Limits retention, and the recipient reads its own consumer, which
starts after its activation frontier so that a lifecycle never receives a predecessor's backlog
(SPEC §8).

**When mediation is on.** A space mediates direct messages from the first policy revision whose
decision can refuse one: a baseline that no longer grants `message` and `discover` between all agents
and people, or any forbid that covers `message` or `discover` on an agent or a person. The switch is a
fenced step of that write. The write is reported as applied only after the daemon has confirmed the
revision and no recipient can receive a message the daemon has not evaluated. Once on, mediation stays
on. Turning it off is a separate fenced step and is never required.

**What the accepted path must guarantee.** Revision 2 moved each recipient's consumer filter to a new
subject. Main's reader terminates any record it does not parse as an `inst` record
(`packages/core/src/endpoint-consumers.ts:310-315`), so that would have broken every deployed client
while claiming no client change. The requirement is stated first, and the mechanism is proven before
any SPEC text names it:

1. Only the daemon can write to the path a recipient reads.
2. A deployed reader receives a record it accepts today, or readers ship first and the switch waits
   for them like scoped discovery does.
3. The sender on the delivered record is the authenticated sender of the original.
4. Each original is bound, by its stream sequence, to the recipient lifecycle whose interval contains
   it. A message that falls outside every interval is dropped, as main drops it. A message sent to an
   alias while delivery was paused is never delivered to a later agent that took the alias.
5. Republishing is idempotent across a daemon restart.
6. At the switch, every copy not yet acknowledged is evaluated at the new revision. A copy a client
   already holds cannot be recalled.

The candidate to prove first keeps every reader and consumer as it is and moves intake. A new stream
captures `inst.>`. `DM_<space>` stops capturing it and ingests only a daemon-only subject, with a
stream subject transform that stores each record under its original `inst` subject. Senders, readers
and consumer filters do not change. Nothing here is measured. Measurement 1 in the build order
exercises one switch with a backlogged reader, alias reuse, a daemon outage and a redelivery.

**Capacity.** The intake keeps the DM history limits. The daemon deletes an original after it has
evaluated it, and holds delete authority on the intake stream only. While the daemon is down, intake
fills under those limits and the oldest messages can be discarded, as the DM stream discards them
today. Revision 2 claimed nothing is lost. The true statement is that nothing is delivered unchecked.

**What the sender learns.** The broker acknowledges the publish in every case, as it does today for a
name that does not exist. The daemon then answers with one of two outcomes, correlated with the
original message's ID:

- for a recipient the sender may discover: the message was refused. The rule is not named.
- for a recipient the sender may not discover, and for a name that resolves to nothing: no reachable
  recipient by that name. The two cases are indistinguishable.

An outcome is a control record from the daemon, not a `message`. No rule can refuse it, and it never
produces an outcome of its own. A person who sends from the CLI or the web gets the same outcome.

**What the recipient's side learns.** The recipient agent is not told. A refusal is not a tag or rule
write, so it is not in the audit trail of §15.6, as revision 2 wrongly said. Refusals go to a separate
refusal record: time, action, sender and target, with no message content and no rule ID. Its audience,
retention and whether it exists at all are an owner decision (9).

A person as recipient is the person's interactive principals. The rule names the person
(`[issuer, sub]`, §15.1). A message to a person with several sessions is delivered as today, and the
decision is the same for each.

### Role requests

Entry to a queue is compiled: the row `svc.<role>.<sender>` exists only for roles the sender may
message, under the size rule above.

Revision 2 protected a holder by refusing its take. That does not work on main. A holder's shared
consumer has already delivered the request's body when the holder takes it (SPEC §8.1), so a refused
take withholds a receipt and not the content, and nothing sends the request on to another holder.

A decided item requires more: a hidden entity is also unreachable. So where the decision can refuse a
sender and a current holder of the same role, the daemon releases the body:

- When every current holder may be reached by the sender, the request goes to the shared queue as
  today.
- Otherwise the daemon hands the request to one holder the sender may reach, over that holder's
  accepted direct path and marked as a request to the role. If that holder does not take it, the
  daemon hands it to another.
- With no reachable holder the request stays one queued item, and the sender sees what a role with no
  holder gives today.

The holder list a sender can read, the status of a request and the take notice are projected: none of
them names a holder the sender may not discover.

The cost is that for a restricted sender the daemon, not the broker, picks the holder. The alternative
is to govern entry to the queue only and say so plainly: a forbid on an agent would then not cover
requests that reach it through a role it holds. That is an owner decision (11).

### Discovery

**Scoped discovery is a setting of the space.** Hiding an entity from a viewer works only when that
viewer's credential has no bulk read. A live credential cannot be narrowed in place, so a member's
first hide would have to reissue every other member's agents. One member must not be able to do that
to a space. So:

- The space owner turns scoped discovery on, as an explicit act with a preview. The preview counts
  the principals that will be reissued and the sessions whose client has not declared support and
  would be stopped.
- A `discover` forbid, and a baseline that withholds `discover`, are storable only in a space that
  has it on. Before that the write is refused with the reason, and nothing is half applied.
- Turning it on reissues every principal in batches, under the authority's own budget. It is reported
  as applied only after every credential that still carried a bulk read is revoked and its connection
  evicted (§15.5). It stays on until the space owner turns it off.
- After that a hide or an unhide changes no credential. The registry answers from the new revision.

**How a scoped principal reads.**

- The registry answers `agents` and `channels` beside `endpoints` (§13.20), each returning only rows
  the caller may discover, paged the same way. A scoped client holds no presence or registry watch of
  its own. A broker-pinned watch needs one consumer per filter, which the scale review counted in the
  hundreds of thousands for a 2,000-agent space. A live roster for such a client is a feed the
  registry serves, already filtered.
- The registry keeps one watch of presence, the channel registry and policy and answers from it. On
  main it caches nothing between calls (`implementations/registry/src/answer.ts`).
- The registry projects each row. A visible agent's presence record can name a hidden channel in its
  channel modes, and a request's status can name a hidden holder. The reader removes such references
  before it answers.
- `describe` is narrowed to endpoints the caller may discover. The `endpoints` answer stays a view of
  the recorded ceiling, intersected with the current decision.
- A request addressed to an agent on the principal route (§13.21) is checked against that agent at
  admission, like a message.

Scoped discovery withdraws or replaces every read that can return a hidden record. The SPEC text MUST
carry this closed list with a test per row:

| Read on main | Scoped discovery |
| --- | --- |
| Presence Direct Get, watch create and consumer info (`provision-permissions.ts:598-600`) | Registry `agents` |
| Registry `STREAM.MSG.GET`, Direct Get, watch create and consumer info (`:609`, `:615-617`) | Registry `channels` |
| Presence and registry `STREAM.INFO` with a subject filter (`:562`) | Withdrawn |
| Chat `STREAM.INFO` (`:562`) | Counts come with the `channels` answer |
| Event payload `STREAM.INFO` (`:752`), which lists every publishing agent | Withdrawn |
| Task `STREAM.INFO` for role holders (`:639`), which shows who asked | Withdrawn |
| Mention notice naming a target that may not read the channel | A hidden target is treated as an unresolved name |
| Holder list, request status and take notice | Projected |
| `describe` of any endpoint | Narrowed |
| Preview and explanation answers | Projected, see "Change records" |

The channel join on main reads the chat `STREAM.INFO` for its watermark
(`packages/core/src/endpoint-consumers.ts:447-451`), so a client that predates scoped discovery cannot
join a channel in a scoped space. See "Mixed versions".

Listing a large space is the known hard case. Published guidance puts filtering by a precomputed set
at about 10,000 objects per caller. The registry filters while it pages, from the same decision, and
the cost for a 200-agent and a 2,000-agent roster is to be measured.

### Endpoint calls

A `call` rule selects among the commands that verified instance declarations declare. It is then
intersected with the caps of §15.3, the proved service owner's authority and the existing request-form
ceiling: rail, route, target mode and instance. It never creates a request form the ceiling lacks.
`"*"` and a class-wide command cover later registrations only when the service owner's authority covers
them. Otherwise the authority fences the new registration until the rule is evaluated for it. A command
an instance declares later changes what an existing `"*"` covers, and the preview of a `"*"` rule says
so.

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

A new instance of an endpoint that callers already reach through class rows changes no caller's rows.
When the rows of a `call` rule would not fit the caller's credential, the decision is enforced at
instance admission only if a class row the ceiling already holds carries the request there. Otherwise
the write is refused under the size rule.

A member may forbid their own agents from calling anything. That is the subject side of a forbid and a
change to §15.2, where only the service owner writes `call` rules.

### People on channels

A person is a principal like an agent. "Ana may not read `payroll`" is one forbid. The authority lowers
it to the rows of Ana's interactive principals as §15.4 lowers any channel forbid: a subscribe deny
for live traffic, and the history reader for stored posts, replay and mentions that carry content. A
hosted backend that reads a channel for a person's web session is a trusted reader under §15.3 and
MUST apply the same decision. Such a backend is upgraded or fenced before any writer can store a rule.

A rule that grants many unrelated channel names has no pattern that covers them and no mediator, so it
lowers to one row per name and falls under the size rule.

## Evaluation cost

The SPEC text states the decision and a cost bound, not an index. The scale review put a naive
evaluation at 4 x 10^8 pairs for 20,000 agents and at about 10^4 when equal subjects are decided once.
Sharing is allowed only under the equality condition in "Decision".

Credential reissue caused by a policy change is the authority's own act. It runs under its own budget
and MUST NOT be counted against the connect rate limits that protect the exchange from clients
(600 per owner per minute on main). A sweep reads the broker's connection list once, not once per
batch.

## Consistency

Policy has a revision. Every mediator decides on the committed policy and never on a revision older
than the content it is deciding about. The fences of §15.5 order a rule change against credential
release. The same order applies to each mode switch and to each mediator: a change is reported as
applied only after every mediator and every stream or consumer on an affected path has confirmed the
new revision. A mediator that cannot read the policy refuses.

## Aliases

Rules name the permanent `agentUid`. Mediators resolve an alias through the committed link that was
live for the message's own stream sequence, so a freed alias taken by another agent inherits nothing,
neither a rule nor a held message. Compiled rows name aliases only for patterns that quantify over an
owner or a kind. No compiled row names one recipient.

## Change records

- **Audit.** §15.6 already records every tag and rule write with the writer, the time and the record
  before and after, and only the space owner reads it. This design reuses it and adds baseline
  replacement and each mode switch as audited writes. It adds no second mutation log.
- **Refusal record.** Separate from audit, as "Direct messages" says, and an owner decision (9).
- **Preview.** A write can be evaluated without storing it. The answer lists which principals gain or
  lose which access, with tag selectors expanded to the entities they match now.
- **Explanation.** The authority answers "why can X do this to Y" and "why not" with the rules and
  grants that decided it.

Preview and explanation are read paths, so they are projected. A caller is shown only entities the
caller may discover and rules the caller may manage. The rest is counted and not named. Holding
`access` over Pat is not permission to list the agents hidden from Pat. The tag-edit refusal of §15.2
keeps naming one blocking rule ID, as the base requires.

A member cannot read the audit trail, so a member cannot see a rule that a sibling agent or the space
owner wrote against the member's own agents. Whether a member gets a view of the records that cover
their own entities is an owner decision (12).

## Mixed versions

- **Census by path.** §15.3 enables forbid writes after a census of every issuer and authorizer. A
  process that understands base §15 need not understand `message`, `discover`, `role`, `owner`, `all`
  or `except`, and a process that parses them need not enforce them. The census therefore records, per
  process and per enforcement path, the features it serves: the vocabulary for both effects, message
  mediation, release to a role holder, and scoped reads. A rule is storable only when every process on
  its path lists what the rule needs. The check runs at admission, at renewal and at restore.
- **Servers first.** The registry questions, the daemon's mediation and the evaluator ship dormant
  before any client depends on them and before any writer can store a rule. In that release the
  evaluator serves the stock baseline and its result is today's access. It writes no policy.
- **Old clients.** A client session declares at credential exchange and at each renewal that it reads
  through scoped discovery. The declaration belongs to that session. It can only reduce what the
  session is offered and never widens access, and one upgraded session says nothing about a person's
  other sessions. In a space with scoped discovery on, a session that has not declared it gets no
  credential, and the refusal names the update. The space owner sees the count before turning the
  setting on, which is where the interruption is chosen (decision 7).
- **Running agents.** A `message` rule reconnects nobody. Turning scoped discovery on reissues every
  principal once. Channel and `call` rules follow §15.5.

## Build order

Each step is its own pull request. Each new name or SPEC sentence goes to the owner as a draft.

1. Draft SPEC text for the model: selectors, actions, decision, sources of a grant, the baseline and
   the enforcement table, as a follow-up to draft 11280. It stays a draft until step 2 reports.
2. Measurements, before any of that text becomes binding:
   1. one switch to mediated direct messages with a backlogged reader on a deployed client, alias
      reuse during a pause, a daemon outage and a redelivery, with latency and daemon load;
   2. release of a role request to a reachable holder before the body is delivered;
   3. a closed baseline with admission grants;
   4. a client that predates scoped discovery while the setting is turned on;
   5. registry listing at 200 and 2,000 agents;
   6. equal results from the reference decision and a shared one.
3. Evaluator serving the stock baseline, with preview and explanation. No writer and no policy write.
4. Mediators and readers, dormant: the daemon's message check and holder release, the registry
   questions with projection.
5. Client readers: outcomes, scoped discovery by declaration.
6. Any hosted backend that serves a governed read is upgraded or fenced.
7. Writers, behind the census.
8. A hosted product's presets and its place to see and change access.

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

1. **Endpoint call forms.** Exact commands and lists only, or also `"*"`, which covers commands an
   endpoint adds later. Recommendation: allow all three, with the preview naming what `"*"` covers.
2. **A rule inside a space as a security boundary.** The promise would cover content and the records
   the server writes. It would not cover anonymity or match a separate space. Turning on hiding
   moves the whole space to the scoped read path once. Recommendation: yes, once every read path in
   the closed list applies it, with the product saying what is not yet hidden.
3. **Refusal by outcome.** A refused direct message is accepted by the broker and answered a moment
   later. The alternative is an immediate broker refusal, which the measurement in issue 11647 limits
   to about ten recipient rows per credential in the measured fixture. Recommendation: accept. The
   costs are the delay, and that an outage of the daemon holds every direct message in the space.
4. **A request to a role is `message` on a role.** A naming choice. Recommendation: yes.
5. **Which personas hold `access`.** The default persona holds it, so by default an agent can forbid
   its siblings. Audit shows that afterwards. Recommendation: keep the default, as decided.
6. **A forbid on a launcher binds what it launches.** The alternative caps the launched agent's
   whole access by its launcher's, which also removes access others admitted it to. Recommendation:
   forbids only.
7. **Turning on hiding stops sessions on old clients.** The space owner sees the count first and
   chooses. The alternative is to refuse hiding until no old client is left. Recommendation: let the
   space owner choose with the count shown.
8. **A session declares scoped discovery at credential exchange.** One new field on the exchange
   request, needed for 7. Recommendation: yes.
9. **The refusal record.** A refused message is not shown to the recipient agent. Should refusals be
   recorded for the recipient's owner at all? A record lets a member see what a rule blocked. It is
   also a log of who tried to reach whom, and it needs storage and a retention limit. Recommendation:
   record time, sender, target and action, never content, readable by the target's controller and the
   space owner, with a retention the deployment must set.
10. **May a controller admit someone else's agent?** In a closed space, may Ana let Bo's agent message
    her agent or call her endpoint by her rule alone, or only inside what Bo already granted his
    agent? Recommendation: by her rule alone, as endpoint caller grants work on main, with Bo's forbid
    still winning.
11. **Protecting a role holder.** Either the daemon releases a request only to a holder the sender may
    reach, or a role rule governs entry to the queue only and a forbid on an agent does not cover
    requests through a role it holds. Recommendation: release by the daemon, because "hidden means
    unreachable" is decided.
12. **A member's view of rules on their own agents.** Today only the space owner reads the audit
    trail. Recommendation: a member reads the records that cover their own entities, projected.

## Not in this design

- **Per-agent rate limits.** A quota needs time and state. It is a later kind of rule.
- **End-to-end encryption and signed envelopes** (SPEC §11).
- **Moderated channels.** A moderator is a narrower controller, declared with the kind that needs it.
- **Full metadata containment for every principal.** It needs the channel-major stream model on the
  roadmap.
- **A simpler alternative that was weighed.** Keep §15's delegation and add only one object-side
  forbid for a recipient's privacy, with no admission. It covers the open space. It cannot let a
  member open their own agent in a closed space, which decision 10 is about.

## Sources for the model

Cedar (arXiv 2403.04651, 2407.01688), Zanzibar (USENIX ATC 2019), Kubernetes RBAC reference, Discord
developer documentation on permissions, Matrix room version 12, Kafka authorization documentation and
KIP-290, Google Cloud IAM policy types, NIST NGAC, Synadia's guidance on NATS subject hierarchies and
on changing permissions with auth callout, Authzed's guidance on protecting a list endpoint, and the
survey "Rethinking Access Control for AI Agents" (arXiv 2611.06764).
