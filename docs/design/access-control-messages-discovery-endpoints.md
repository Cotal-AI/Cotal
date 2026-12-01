# Access rules for every entity

Status: design draft, revision 4, for the owner's decision. Nothing here is decided unless it is listed
under "Decided". Base: draft PR 11280 at 85f9c67663 (SPEC §15, "Tags and access rules"), which already
has the management actions `tags` and `access`, a person as a rule target and the audit trail (§15.6).
Code citations are at main 5cd2165efe. The owner asked for a general model on 1 Dec 2026: "I want
everything to be able to be scoped access. Like we have entities and we have access, and somehow it
needs to be general."

Revision 4 answers the third review round and the scale review. It gives object-side writes their own
authorization check, makes "may discover" and "is visible" one answer, has the daemon release every
role request in a mediated space, records a stable parent on each launch edge, ties reissue to the
paths a change touches, and limits what a sender is told to what the transport can know. Revision 3
named where a grant comes from, kept the base's `tags` and `access` apart, and gave each mode of
enforcement an explicit switch.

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

A run's actor (§14) has no permanent ID. It is an agent under its owner that only an `owner` or `all`
selector of kind `agent` can match. A selector of one kind never matches an entity of another.

A person is a policy identity. A rule that names a person applies to each of that person's interactive
principals. It is not an address. A person's every credential is governed: the interactive rows, the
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
decisions equal at that policy revision, for checks, listings, previews and compiled rows alike. Two
agents with the same owner and tags can still differ, by launcher, by an exact grant or by a
request-form ceiling.

1. **Forbids.** Collect every forbid that covers the triple, by its stored selectors and recorded
   scope (§15.3), including forbids inherited from a launcher. One exception is part of this step: no
   forbid covers the space owner, acting as a person, on `tags` and `access`, on reading the audit
   trail, on replacing the baseline or on switching a mode. That is the way out of a lockout, and it
   is stated here so that a reader of the decision cannot miss it.
2. **Grants.** Start from the independent grants and add rule grants as "Where a grant comes from"
   allows, until nothing more can be added. Grants that depend only on each other add nothing.
3. **Justified.** An action is justified when a grant from step 2 covers it and no forbid from step 1
   does.
4. **Visible.** For a kind with discovery, an object is visible to a subject when no forbid covers
   `discover` on it and either `discover` or some other action on it is justified. A kind without
   discovery is always visible.
5. **Allowed.** `discover` is allowed when the object is visible. Any other action is allowed when it
   is justified and its object is visible. Every cap in step 2 tests "allowed", so a hidden object can
   never support another grant.

So in a closed space one justified `post` makes the channel visible, and "may discover" and "is
visible" are the same answer on every path. Revision 3 let them differ. Steps 2 to 5 are one least
fixed point. Forbids are fixed first, so the result does not depend on record order.

### Where a grant comes from

There are three sources.

- **The baseline.** Each space has one baseline: a set of independent grants in the sense of §15.3,
  which depend on no rule. It is a record of its own kind, written by the authority and replaceable
  only by the space owner, in one atomic and audited write. A space with no stored baseline is
  evaluated with the stock baseline, so installing this design writes nothing and changes nothing.
  The stock baseline is today's behaviour: every agent and person may `discover` and `message` every
  agent, person and role, and may `discover` every channel, endpoint and template. The baseline is an
  overlay on what a credential's profile can do. It is never a new entitlement: an observer
  credential that cannot publish gains no `message` from it. Membership grants stay independent as
  today, and launch and caller grants keep their existing authority limits (§15.3).
- **Delegation.** A writer whose reach covers `who` (§15.2) passes on access the writer holds. The
  caps of §15.3 apply: the author, the writer of each matching tag and the subject's owner must each
  be allowed the concrete action.
- **Admission.** A writer who controls the object admits subjects to it. An agent is controlled by
  its owner, a person by themselves, an endpoint by its proved service owner (§13.1, §13.15), and a
  channel, role or template by the space owner. An admission grant originates access to that object.
  The delegation cap does not apply to it, because the writer is not passing on something held
  elsewhere. Main already works this way for endpoints: a service owner grants a caller without
  asking the caller's owner.

**The check on each write.** A write states which side it relies on, and the authority records the
side and the writer's scope on it. A rule is never both.

- A subject-side write is checked as §15.2 says: the writer holds `access` over the whole of `who`.
- An object-side write is checked on the object: the writer holds `access` and controls every object
  the rule can select, later members included. `all` on the object side is therefore the space
  owner's, and only for channels, roles and templates. A selector whose exceptions still leave an
  object the writer does not control is refused for that writer, and the preview says why. Base §15.2
  tests reach on `who` only, so this check is new.
- A write that passes neither check in full is refused. Nothing is clipped at write to make it pass.

What admission can originate is limited per action: `message` and `discover` on the writer's own
agents and person; `call` inside the service owner's own authority and the existing request forms;
`read`, `post` and `discover` on a channel, `message` on a role and `launch` for the space owner.
Admission never originates `tags` or `access`. Forbids follow the same two sides: "my agents may not"
on the subject side, "these may not act on my thing" on the object side.

**Tags in an object-side rule.** Ana writes "nobody except agents tagged `team:eng` may message
Blue". If Bo's own tagging counted, Bo could tag himself into the exception. If the tag edit check of
§15.2 applied, Ana's rule would stop every other member from using that tag on their own agents. So
in an object-side rule a tag on a subject counts only when that assignment was written by the
object's controller or by the space owner. The store keeps one assignment per writer, as §15.1
implies. The tag edit check keeps applying to rules written from the subject's side, where it stops
self-tagging into a grant. A tag whose writer can no longer supply authority supports no admission,
as it supports no delegation (§15.1).

**Ceilings.** These apply to every grant, whatever its source: any forbid, from either side; the
independently issued maximum of the subject's credential chain; and for `call` the proved service
authority and the existing request-form ceiling. The maximum is what the profile and the launch
allow. It is not the rows of the last credential a policy produced: a closed baseline can leave a
credential with no queue-entry row, and a later grant must still be issuable. So Ana may admit Bo's
agent to her endpoint, and Bo may still forbid his agent from calling it.

Whether admission may originate access, or may only consent inside a ceiling the subject's owner
already granted, decides what a closed space means. It is an owner decision (10). If the answer is
consent only, admission is cut and the model keeps delegation plus object-side forbids.

**Scope at evaluation and removal.** Each match is clipped to the recorded side and scope when the
rule is evaluated. A tag that later lands on someone else's entity never brings that entity under the
rule. Removal needs authority over the rule's whole recorded scope, not over today's matches: Bo, who
manages one agent that a space-wide rule covers, cannot remove that rule.

**Who holds `tags` and `access`.** As §15.2: the member defaults and the default persona hold both, an
agent holds them when its persona lists them, and a rule can narrow or forbid either. The owner
decided on 1 Dec that agents manage permissions "if they have the right permissions", and on 10 Nov
that such a permission is "held by the default persona, not every agent by default". So an agent that
holds `access` can forbid its sibling agents anything its owner could, and the design adds no guard.
The controls are which personas receive `access`, the audit record, and a person removing `access`
from an agent. Audit shows a harmful rule afterwards. It does not prevent it.

A member can forbid their own management of their own agents. The write's preview says so, and the
space owner repairs it under step 1 of the decision.

**A forbid on a launcher binds what it launches.** An agent that holds `spawn` could stop a restricted
sibling and start it again under the same name. The new agent has a new permanent ID, so no exact rule
written against the old one matches it (§15.1). Main already walks the delegation chain of every
managed agent at spawn and at each renewal, refuses a missing parent or a cycle, and stops at an admin
or parentless root (`implementations/auth/src/ledger.ts:398-436`). The same walk carries forbids, with
four conditions that main does not yet meet:

- **A stable parent.** Main finds a parent by its `<owner>.<actor>` alias (`ledger.ts:414-428`). An
  agent that later takes a retired parent's alias would then become the ancestor of that parent's
  children. Each launch edge therefore records the parent's permanent ID, or the person key for a
  person. A parent that cannot be resolved by that ID is a missing parent, and the child is refused
  as today. Granting an alias again never splices a different agent into a chain.
- **What is inherited.** A forbid whose `who` covers an ancestor covers the descendant as the subject
  of the same action on the same object. A forbid that names the ancestor as an object is not
  inherited. A sibling started by someone else is not a descendant.
- **When it takes effect.** A change that covers an ancestor is a change for every descendant. It is
  enforced under the fences of §15.5, at commit on mediated paths and by reissue on compiled ones. It
  is not left to the next renewal.
- **Grants keep main's rule.** A delegated grant stays inside the launcher's. An admission grant made
  to the launched agent itself stays its own. Revision 2 capped the whole effective access by the
  launcher's, which also removed access someone else had admitted the agent to.

The cost is lineage that must be kept and repaired: a child whose parent cannot be resolved is refused
until the owner grants the parent again under the same ID or launches the child anew. A restart that
continues the same permanent ID keeps its place in the chain. Whether a restart continues the ID is
chosen by the owner or a launcher the owner registered (draft 10893), never by the agent being
restarted. A restriction meant to hold however an agent is started is written on its owner or on a
tag only a person can remove. This is decision 6.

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

`who` has one kind per rule (§15.1), so an intent that covers agents and people takes one rule for
each.

| Intent | Rules |
| --- | --- |
| Only my team's agents may message my agent | 1: forbid `message` on the agent, `who` all agents `except` the team. One more for people |
| No other agent reaches my agent at all | 1: forbid `discover` on the agent, `who` all agents `except` my own. Hidden means no message, no role request released to it, no call addressed to it |
| The same for one endpoint I own | 1 more per endpoint. An `owner` selector takes every endpoint of that service owner, which is wider than the endpoints one agent serves |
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
| `discover` | Mediated where the space has scoped discovery on for that kind | Registry |
| `endpoint` `call` | Compiled, as §13.9, narrowed at instance admission | Broker, endpoint host |
| `template` `launch`, `tags`, `access` | Mediated | Authority |

Four rules hold for every row:

1. **One evaluator.** Compiled rows, a mediator's check, a listing, a preview and an explanation all
   come from the same decision. Two systems shipped a defect where a ban held for a check and not for
   a list (SpiceDB CVE-2022-21646, OpenFGA PR 3350). Every list path gets a test with "everyone except
   one".
2. **Size.** A mediated action is never refused for size. A compiled path keeps the precommit refusal
   of §15.5: when the rows a rule needs would not fit the credential, the write is refused, nothing is
   stored, and the writer is told why. A compiled set is lowered as the smaller of an allow list and
   a wildcard with deny rows, which §15.4 permits when every bound is kept. Instance admission may
   narrow a broker route the ceiling already holds. It cannot create a missing route or widen the
   ceiling. Denial, omission of a row and mediation are three different things and the SPEC text
   keeps them apart. How many rows fit is open: an agent credential is close to the 16 KiB gate
   before any rule (Cotal issue 11670), and no channel, role or call rule is practical until that is
   measured and the bound decided.
3. **Who is reissued.** Reissue follows the paths a change touches, not the rule's action. A change
   whose whole effect lies on mediated paths reissues nobody. The whole effect includes what the
   change implies through "hidden means unreachable", through inheritance from a launcher and through
   tags. A change that alters any compiled row follows §15.4 and §15.5 for the principals whose rows
   change. A `message` forbid between agents reissues nobody. A `message` forbid on a role removes a
   queue-entry row, and hiding a channel from one of its readers removes a subscribe row, so each
   reissues that principal.
4. **An upgrade stops nothing.** Installing a release that carries this design changes no credential
   and no path. Each mode below starts at an explicit policy write.

### Direct messages

**Today.** A sender publishes on `inst.<recipient>.<sender>` (`packages/core/src/endpoint-messaging.ts:393`).
`DM_<space>` captures `inst.>` with Limits retention, and the recipient reads its own consumer, which
starts after its activation frontier so that a lifecycle never receives a predecessor's backlog
(SPEC §8). A direct message is addressed to one principal. That does not change: this design adds no
send to a person.

**When mediation is on.** A space mediates direct messages from the first policy revision whose
decision can refuse one: a baseline that no longer grants `message` and `discover` between all agents
and people, or any forbid that covers `message` or `discover` on an agent or a person. The switch is a
fenced step of that write. The write is reported as applied only after the daemon has confirmed the
revision and no recipient can receive a message the daemon has not evaluated. Once on, mediation stays
on. Turning it off is a separate fenced step, never required, and refused while any such rule remains.

**What the accepted path must guarantee.** Main's reader terminates any record it does not parse as an
`inst` record (`packages/core/src/endpoint-consumers.ts:310-315`), so the path a recipient reads has to
keep that shape. The requirements come first, and the mechanism is proven before any SPEC text names
it:

1. Only the daemon can write to the path a recipient reads.
2. A deployed reader receives a record it accepts today, or readers ship first and the switch waits
   for them.
3. The sender on the delivered record is the authenticated sender of the original.
4. Each original is bound, by its sequence in the stream that captured it, to the sender and
   recipient lifecycles whose intervals contain it. A message that falls outside every interval is
   dropped, as main drops it. A message sent to an alias while delivery was paused is never delivered
   to a later agent that took the alias. The intake sequence and the later delivered sequence are
   different numbers and the design never compares one with the other.
5. Republishing is idempotent across a daemon restart.
6. At the switch, every copy not yet acknowledged is evaluated at the new revision. A copy a client
   already holds cannot be recalled.
7. A forbid written later also covers copies still waiting for the recipient. A DM subject is one
   sender to one recipient, so the daemon removes that sender's unacknowledged copies by subject
   before the write is reported as applied.

The candidate to prove first keeps every reader and consumer as it is and moves intake. A new
work-queue stream captures `inst.>`. `DM_<space>` stops capturing it and ingests only a daemon-only
subject, with a stream subject transform that stores each record under its original `inst` subject.
The daemon acknowledges each original after it has evaluated it, so a refused message needs no delete
call and an allowed one is not stored twice. Senders, readers and consumer filters do not change, and
the switch is two stream updates, not one update per recipient. Nothing here is measured.

**Capacity and the single daemon.** Main runs one delivery daemon per space and rejects more than one
shard (`implementations/delivery/src/delivery.ts`). In a mediated space every direct message passes
that one process. Intake keeps the limits the DM stream has today. While the daemon is down, intake
fills and the oldest messages can be discarded under those limits, before anyone evaluated them.
Nothing is delivered unchecked. Something can be lost, as it can today.

**What the sender learns.** The broker acknowledges the publish. That acknowledgement means stored,
as it does today, and never means received. After evaluating, the daemon sends an outcome only for a
message it did not deliver:

- the recipient is one the sender may discover, and a rule refused the message: refused. The rule is
  not named.
- the recipient is one the sender may not discover, or the name resolves to nothing: no reachable
  recipient by that name. The two cases give the same answer, timing included.

A delivered message produces no outcome. A message that intake discarded before evaluation produces
none either, so a sender that needs certainty treats an acknowledged send with no outcome as unknown,
not as delivered. A stronger receipt would be a new guarantee and is not proposed.

An outcome is a control record. The daemon writes it on the path the sender reads, never through
intake, so it is not evaluated as a message, no rule can refuse it, and it produces no outcome of its
own. It is bound to the sender lifecycle and to the stream sequence of the original, so a later agent
under the same alias never receives it. A person who sends from the web gets the same outcome. The
CLI resolves a name before it publishes (`implementations/cli/src/commands/send.ts:317-336`) and
answers "not found" by itself. In a scoped space that lookup reads the registry, so it gives the same
answer for a hidden name.

**What the recipient's side learns.** The recipient agent is not told and never sees the body. A
refusal is not a tag or rule write, so it is not in the audit trail of §15.6. Refusals go to a
separate refusal record: time, action, sender and target, with no content and no rule ID, repeats
from one sender to one target counted in one entry per interval. A reader of that record sees a
sender it may not discover as withheld. Whether the record exists, who reads it and how long it is
kept are an owner decision (9).

**A person in a rule.** A rule can name a person (`[issuer, sub]`, §15.1). The daemon resolves the
addressed principal to its verified person and applies the rule. One message goes to the one
principal it was addressed to, whatever other sessions that person has open.

### Role requests

Entry to a queue is compiled: the row `svc.<role>.<sender>` exists only for roles the sender may
message, under the size rule above.

Protecting a holder is not a choice. A hidden entity is also unreachable, and a `message` forbid from
Kim against Pat means Pat's content must not reach Kim. Revision 2 tried to do that by refusing the
holder's take. A holder's shared consumer has already delivered the request's body by then
(SPEC §8.1). Revision 3 kept the shared queue whenever every current holder was reachable. That
fails too: `svc_<role>` serves successive holders (SPEC §8), so a holder that joins later, or a
redelivery after a policy change, receives a body that was released under an older answer.

So in a space where message mediation is on, the daemon releases every role request. The invariants
below are what measurement 2 must show. No scheduler is prescribed.

- A queued request is one item that no holder can read directly.
- A holder asks for work, and the daemon answers with the oldest waiting request whose sender may
  reach that holder under the policy committed at that moment. Holders are served in the order they
  ask, as a work queue serves them today.
- A copy that is not taken or not acknowledged returns to the queue and is released again under the
  policy current then.
- The request keeps its original sender, role, stream sequence and epoch, and its take, cancel,
  status and redelivery behave as §8.1 describes for that original identity.
- A request that no reachable holder asks for stays queued. Its sender can read its status and cancel
  it as today. The status says it is waiting and does not say whether a holder exists.
- The holder list a sender can read, the status and the take notice never name a holder the sender
  may not discover.
- The space owner controls a role and can read which requests are waiting on it and why none was
  released.

A space with mediation off keeps the shared queue as it is. A holder on a client that predates
release by the daemon is covered by the census in "Mixed versions".

The cost is that the daemon, not the broker, hands out role work in a mediated space.

### Discovery

**Scoped discovery is a setting of the space, per kind.** Hiding an entity from a viewer works only
when that viewer's credential has no bulk read of that kind. A live credential cannot be narrowed in
place, so a member's first hide would have to reissue every other member's agents. One member must
not be able to do that to a space. So:

- The setting names kinds: agents and people, channels, endpoints. Turning it on for one kind
  withdraws only that kind's bulk reads. Hiding agents then leaves the channel join read alone.
- The space owner turns it on, as an explicit act with a preview. The preview counts the principals
  that will be reissued, the sessions whose client has not declared support for that kind and would
  be stopped, and the principals whose support is unknown because they are offline.
- A `discover` forbid on a kind, and a baseline that withholds `discover` on it, are storable only
  when the setting is on for that kind. Before that the write is refused with the reason. So until
  the space owner acts, a member can block messages but cannot hide anything. Decision 7 is about who
  pays for that.
- Turning it on reissues every principal in batches, under the authority's own budget. It is reported
  as applied only after every credential that still carried a bulk read of that kind is revoked and
  its connection evicted (§15.5). Main evicts at most 256 principals per call under an admin
  credential that lives 60 seconds (`packages/core/src/evict.ts:286`,
  `implementations/auth/src/delivery-admin.ts:19`). A space of thousands needs a sweep that can be
  resumed and a session that renews. That is a prerequisite and part of measurement 4.
- It stays on. Turning it off is refused while any rule or baseline still needs it.

**What a hide costs after that.** The registry answers from the new revision, and a hide that touches
only discovery reissues nobody. A hide that also removes compiled access does reissue: hiding a
channel from one of its readers removes that reader's subscribe row, under §15.4 and §15.5.

**How a scoped principal reads.**

- The registry answers `agents` and `channels` beside `endpoints` (§13.20), each returning only rows
  the caller may discover, paged the same way. A scoped client holds no presence or registry watch of
  its own.
- An agent reads the roster when it acts, as agents on main already do
  (`provision-permissions.ts:593-598`). There is no live feed for agents: a filtered feed to every
  agent from one registry grows with the square of the space. A live roster for a person's screen is
  a later, separate read that sends changes only.
- The registry keeps one watch of presence, the channel registry and policy and answers from it. On
  main it caches no mutable answer between calls (`implementations/registry/src/answer.ts`). Channel
  counts are kept from one consumer of the chat stream, not read from stream info per call.
- `describe` is narrowed to endpoints the caller may discover. The `endpoints` answer stays a view of
  the recorded ceiling, intersected with the current decision.
- A request addressed to an agent on the principal route (§13.21) is checked against that agent at
  admission, like a message.

**Projection.** Every answer the server writes is the same whether a hidden entity exists or not.
That covers names, nested references (a presence record's channel modes, a request's holder),
totals, page cursors, existence errors and the before and after of a preview. A count gives a hidden
entity away as surely as its name, so an answer says that entries were withheld and never how many.
A write that names an ID the writer may not discover is refused the same way as an ID that does not
exist. A server-directed wake or copy for a mention of a hidden target is not made. Text a member
writes in a post is out of scope.

Scoped discovery withdraws or replaces every read that can return a hidden record. The SPEC text MUST
carry this closed list with a test per row, and a later server view joins the list before it ships:

| Read on main | Scoped discovery |
| --- | --- |
| Presence Direct Get, watch create and consumer info (`provision-permissions.ts:598-600`) | Registry `agents` |
| Registry `STREAM.MSG.GET`, Direct Get, watch create and consumer info (`:609`, `:615-617`) | Registry `channels` |
| Presence and registry `STREAM.INFO` with a subject filter (`:562`) | Withdrawn |
| Chat `STREAM.INFO` (`:562`) | Counts come with the `channels` answer |
| Event payload `STREAM.INFO` (`:752`), which lists every publishing agent | Withdrawn |
| Task `STREAM.INFO` for role holders (`:639`), which shows who asked | Withdrawn |
| Mention notice, wake and copy for a target that may not read the channel | A hidden target is treated as an unresolved name |
| Holder list, request status and take notice | Projected |
| `describe` of any endpoint | Narrowed |
| Manager `ps` and `inspect`, and Manager commands that target an agent (§13.21) | Projected, and checked against the target |
| Preview, explanation and the refusal record | Projected |

The channel join on main reads the chat `STREAM.INFO` for its watermark
(`packages/core/src/endpoint-consumers.ts:447-451`), so a client that predates scoped discovery cannot
join a channel in a space that has the setting on for channels. See "Mixed versions".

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
(600 per owner per minute by default on main). A sweep reads the broker's connection list once,
not once per batch.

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
  replacement and each mode switch as audited writes, committed atomically with the change. It adds
  no second mutation log.
- **Refusal record.** Separate from audit, as "Direct messages" says, and an owner decision (9).
- **Preview.** A write can be evaluated without storing it. The answer groups the principals that
  gain or lose access, with a bounded sample of each group, and shows which entities a tag selector
  matches now. It never lists every pair.
- **Explanation.** The authority answers "why can X do this to Y" and "why not" with the rules and
  grants that decided it. A member reads the current rules that cover their own entities this way.

Preview and explanation are read paths, so "Projection" under "Discovery" applies to them. Holding
`access` over Pat is not permission to learn which agents are hidden from Pat. The tag-edit refusal of
§15.2 keeps naming one blocking rule ID, as the base requires.

The history is a different matter. A member cannot read the audit trail, so a member can see a rule
that covers their agent and cannot see who wrote it or what it replaced. Whether a member reads the
history of their own entities is an owner decision (12).

## Mixed versions

- **Census by path.** §15.3 enables forbid writes after a census of every issuer and authorizer. A
  process that understands base §15 need not understand `message`, `discover`, `role`, `owner`, `all`
  or `except`, and a process that parses them need not enforce them. The census therefore records, per
  process and per enforcement path, the features it serves: the vocabulary for both effects, message
  mediation, release to a role holder, outcomes, and scoped reads per kind. A rule is storable only
  when every process on its path lists what the rule needs. The check runs at admission, at renewal
  and at restore. Clients count too where a mode needs them: a mode that changes what a holder or a
  sender's client must do is not switched on because every server parses its tokens.
- **Servers first.** The registry questions, the daemon's mediation and the evaluator ship dormant
  before any client depends on them and before any writer can store a rule. In that release the
  evaluator serves today's access: the stock baseline, and any base §15 rule already stored. It
  writes no policy.
- **Old clients.** A client session declares at credential exchange and at each renewal which kinds
  it reads through scoped discovery. The declaration belongs to that session. It can only reduce what
  the session is offered and never restores a bulk read, and one upgraded session says nothing about
  a person's other sessions. In a space with the setting on for a kind, a session that has not
  declared that kind gets no credential, and the refusal names the update. The space owner sees the
  counts before turning the setting on, which is where the interruption is chosen (decision 7).
- **Running agents.** Reissue follows "Who is reissued" under "Enforcement". Channel and `call` rules
  follow §15.5.

## Build order

Each step is its own pull request. Each new name or SPEC sentence goes to the owner as a draft.

1. Draft SPEC text for the model: selectors, actions, decision, sources of a grant, the baseline and
   the enforcement table, as a follow-up to draft 11280. It stays a draft until step 2 reports.
2. Measurements, before any of that text becomes binding. The first two test whether a mechanism
   exists at all. None of them can settle a question of authority.
   1. **Moving intake.** A deployed bind-only reader with an outstanding pull and a backlog of allowed
      and refused messages; alias reuse during a pause; a daemon outage; a redelivery; the cutover
      with no overlapping capture and no acknowledged record lost outside the stated limits. Pass:
      the old reader accepts every delivered record with the original sender, and no message crosses
      a lifecycle interval. Also latency, daemon load and what an old sender observes.
   2. **Role release.** No holder, a new holder the sender may not reach, a holder that loses reach
      while a request waits, failover, cancel and redelivery, with a holder on an old client. Pass:
      one status per request under its original identity, and no body at an unreachable holder.
   3. **Closed baseline with admission.** No rule, an admitted action, a subject-side forbid, a write
      out of scope, a writer that holds only `tags`, an ended tag writer, a missing route, and a grant
      after a narrow baseline, on a space with no stored baseline and on one with base §15 rules.
      Policy result and broker result are checked separately.
   4. **Turning scoped discovery on.** Two sessions of one person of which one declared support, a
      sleeping principal and an open bulk connection, in a space large enough to exceed one eviction
      call. Pass: preview counts match, nothing is reported applied before revocation, a failure
      recovers, and turning it off is refused while a rule needs it. Then a hide that removes a
      compiled read, with the principals reissued counted and not assumed.
   5. **Registry listing** at 200 and 2,000 agents with sparse visibility and policy changing between
      pages. Two answers that differ only in hidden rows are compared, counts, cursors, nested
      references and errors included.
   6. **Reference decision against a shared one**, for checks, lists, previews, explanations and the
      compiled and mediated results, with same-tag agents that differ in launcher, tag writer, exact
      grant or call ceiling. It includes a lone `post`, two grants that support only each other, a
      discovery forbid, role entry and a hidden channel behind a wildcard read.
   One more case runs with 3, 4 and 6: a change with compiled and mediated effects that exceeds a
   credential budget or stops halfway. Pass: either nothing is stored, or it is stored, fenced and
   reported as not confirmed, with one audit record and a safe recovery (§15.5, §15.6).
   The size of a rule-derived credential is measured under Cotal issue 11670.
3. Evaluator serving today's access, with preview and explanation behind their own authorization and
   projection. No writer and no policy write.
4. Mediators and readers, dormant: the daemon's message check and role release, the registry
   questions with projection.
5. Client readers: outcomes, release for role holders, scoped discovery by declaration.
6. Any hosted backend that serves a governed read is upgraded or fenced.
7. Writers, behind the census, with atomic audit for the baseline and the mode switches, the guard
   against restore and downgrade, and recovery of a change that is stored and not confirmed.
8. A hosted product's presets and its place to see and change access.

Steps 3 to 6 ship with today's behaviour still active.

## Decided

The owner's words, 1 Dec 2026 unless dated.

- Stock default is open. "In the open source it needs to be generic."
- A member may forbid other people's agents from messaging or seeing their own agents.
- A refused action tells the sender, without naming the rule.
- A hidden entity is also unreachable. It follows that a role holder is protected from a sender it
  blocked, by the mechanism in "Role requests" (was decision 11).
- A rule governs who may send requests to which role.
- An open development space has no access control, and `cotal up` says so.
- A person can be the target of a rule.
- Every rule and tag change leaves an audit record.
- Agents manage permissions when they hold the permission to do so, and the permission is "held by
  the default persona, not every agent by default" (10 Nov 2026). So no guard stops an agent with
  `access` from forbidding its siblings (was decision 5).
- One rule can name several commands. "Can we not have the ability to include more than one rule?"

Settled by the designer, shown to the owner with the SPEC text: a request to a role is written as
`message` on a role, with no second action `ask` (was decision 4).

## Decisions for the owner

The numbers are kept from revision 3. Decisions 4, 5 and 11 moved to "Decided", and 8 is part of 7.

1. **`"*"` in a call rule.** A rule that says "every command" also covers commands an endpoint adds
   later, and what it covers changes whenever the endpoint's declared commands change.
   Recommendation: allow it, with the preview naming what it covers now.
2. **A rule inside a space as a security boundary.** The promise would cover content and the records
   the server writes. It would not cover anonymity or match a separate space, and it holds only for
   the read paths in the closed list. Recommendation: yes, once every row of that list applies it,
   with the product saying what is not yet hidden.
3. **Refusal by outcome.** A refused direct message is accepted by the broker and answered a moment
   later. One alternative is an immediate broker refusal, which fits few recipient rows per
   credential (issue 11647) and lets a sender tell a hidden name from an unused one. Another is a
   checked send, where the sender waits for the daemon's answer on every message. Recommendation:
   accept the outcome. The costs are the delay, one daemon carrying every direct message of the
   space, and that a message discarded during an outage produces no outcome.
6. **A forbid on a launcher binds what it launches.** One alternative caps the launched agent's whole
   access by its launcher's, which also removes access others admitted it to. The other inherits
   nothing beyond today's limit on delegated grants, so a restricted agent can launch an unrestricted
   one. Recommendation: forbids only. The cost is lineage that must be recorded and repaired.
7. **Who pays for hiding.** Hiding needs the space owner to turn scoped discovery on, which stops
   sessions on clients that have not declared it, counted in the preview. Until then a member can
   block messages and cannot hide. The alternative is to refuse turning it on while any old client is
   in use. The session's declaration is one new field on the exchange request. Recommendation: let
   the space owner choose with the counts shown.
9. **The refusal record.** Should refusals be recorded for the recipient's owner at all? A record
   lets a member see what a rule blocked. It is also a log of who tried to reach whom, and it needs
   storage and a retention limit. Recommendation: record time, sender, target and action, never
   content, readable by the target's controller and the space owner, projected, with a retention the
   deployment must set.
10. **May a controller admit someone else's agent?** In a closed space, may Ana let Bo's agent message
    her agent or call her endpoint by her rule alone, or only inside what Bo already granted his
    agent? The first gives Bo's agent access Bo did not ask for. The second takes two people to open
    one connection. Recommendation: by her rule alone, as endpoint caller grants work on main, with
    Bo's forbid still winning.
12. **A member's view of the history.** A member already sees the current rules on their own agents.
    Should they also read who changed what and when, which today only the space owner reads? History
    reveals past relationships and needs its own retention. Recommendation: yes, for records that
    cover their own entities, projected.

## Not in this design

- **Per-agent rate limits.** A quota needs time and state. It is a later kind of rule.
- **End-to-end encryption and signed envelopes** (SPEC §11).
- **Moderated channels.** A moderator is a narrower controller, declared with the kind that needs it.
- **Full metadata containment for every principal.** It needs the channel-major stream model on the
  roadmap.
- **A mailbox for a person.** A person is named in rules. A send addressed to a person, with a choice
  of session and an answer for no open session, would be new and is not proposed.
- **A delivery receipt.** The broker's acknowledgement keeps meaning stored.
- **A simpler alternative that was weighed.** Keep §15's delegation and add only one object-side
  forbid for a recipient's privacy, with no admission. It covers the open space. It cannot let a
  member open their own agent in a closed space, which decision 10 is about.

## Sources for the model

Cedar (arXiv 2403.04651, 2407.01688), Zanzibar (USENIX ATC 2019), Kubernetes RBAC reference, Discord
developer documentation on permissions, Matrix room version 12, Kafka authorization documentation and
KIP-290, Google Cloud IAM policy types, NIST NGAC, Synadia's guidance on NATS subject hierarchies and
on changing permissions with auth callout, Authzed's guidance on protecting a list endpoint, and the
survey "Rethinking Access Control for AI Agents" (arXiv 2611.06764).
