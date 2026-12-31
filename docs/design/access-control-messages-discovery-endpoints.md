# Access rules for every entity

Status: design draft, revision 34, for the owner's decision. Nothing here is decided unless it is listed
under "Decided". Original base: PR 11280 at 72bec54967 (SPEC §15, "Tags and access rules"), which has the
management actions `tags` and `access`, a person as a rule target, the audit trail (§15.6) and the eight
changes that its plan author confirmed on 1 Dec and that are listed under "Whose tags a rule reads".
Code citations are at main 5cd2165efe, those added since revision 7 at 5b7297cb8b and those added in
revisions 12 to 18 at cfecdb5af9 and those added in revisions 19 to 26 at ec42adcf98. Citations
re-pinned in revision 27, the `AGENT_COMMANDS` range included, are at aa8c6ee6d2. The owner asked for a
general model on 1 Dec 2026: "I want everything to be able to be scoped access. Like we have entities
and we have access, and somehow it needs to be general."

Revision 34 explains whose loss of authority affects an admission, which objects it covers and how
an authorized writer can admit them again. Decision 10 remains open. Draft the next SPEC change on
merged §15 (read at bed7ef1a), including its person keys, tag trust and `see` rules. The earlier
SPEC draft at 00e2cce2 predates those changes.
Earlier revisions are in the pull request's history. When a space turns scoped discovery on, an agent's
event posts move to a rail of their own that no channel pattern covers, retained reads under a channel
pattern and of event channels go through the trusted history reader, and the size bound is on before any
change that alters a compiled row. Hiding a member's agent then needs no deny row and no history grant
on any other member's credential.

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
member from naming a hidden entity in the text of a post, so it promises no anonymity. A post also
carries its sender's ID (SPEC §5), so an agent hidden from a reader still shows as the sender of what
it posts on a channel that reader reads. Stream positions are not hidden either. A message a principal
may read carries its sequence in a stream the whole space shares, so a reader can tell how much is
written in the space, and not where or by whom. Hiding that needs the channel-major stream model
under "Not in this design". Whether the product may present such a rule as a security boundary is an
open decision (2).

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
governed person is a way around the rule and MUST NOT be issued. In a space without scoped discovery no
rule written after install can restrict a read of event data ("Aliases"), so the admin profile keeps the
read of every payload that main gives it (§13.19, `packages/core/src/provision-permissions.ts:417-433`),
except where a forbid stored before install already narrowed it, which stays narrowed. In a scoped space
it is issued without that read, and a person reads payloads by the table under "One name, two forms"
like anyone else.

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

| Kind | Actions | Controller | An admission can originate |
| --- | --- | --- | --- |
| `channel` | `discover`, `read`, `post` | The space owner | `discover`, `read`, `post` |
| `agent` | `discover`, `message` | Its owner, and the space owner | `discover`, `message` |
| `person` | `discover`, `message` | The person, and the space owner | `discover`, `message` |
| `role` | `message` | The space owner | `message` |
| `endpoint` | `discover`, `call` | Its proved service owner (§13.1, §13.15) | `discover`, and `call` inside the service owner's own authority and the existing request forms |
| `template` | `launch` | The space owner | `launch` |

The last column is the recommended answer to an owner decision (10): an admission originates
access. "Ceilings" under "Where a grant comes from" says what consent only would change.

The space owner controls every agent and person as an object, as §15.2 already lets the space owner
write rules for all of them as subjects. Space ownership gives no control of an endpoint: `call` and an
endpoint's `discover` stay with the proved service owner (§15.2).

A role and a template have no `discover` action in this design. A role has no listing of its own: a
sender names the queue to use it, and its holders are agents, so hiding a holder is agent discovery.
SPEC has no read that lists templates. Either kind gains `discover` together with the read that would
show it, under the rule for later kinds above.

A rule carries one action, as in §15.1. `call` keeps the base's exact form, one command on one instance,
and gains two: a list of 1 to 32 command names, and `"*"`. Whether `"*"` ships in the first release is
an owner decision (1), and what this design says about `"*"` holds only if it does. A list or `"*"` is a
way to select among call forms that are each authorized by themselves. It is not a third kind of
permission.

`message` is one action on three destinations. To an agent or a person it is a direct message. To a role
it is a request to the role's queue. It grants entry to the queue and no right to address a particular
holder.

`message` covers every path on which one principal makes content or a wake arrive at one addressed
principal: a direct message, the wake and copy a mention produces for its target, a command on the
principal route that acts on its target (§13.21), input to an agent's terminal through its Manager, and
a relay that a trusted component makes for an initiator, such as a hook relay or a run's brief to an
agent that already exists. On each path the check is on the principal that started it and on the target,
before anything is handed to the target. A path that cannot make that check is closed in a space that
mediates messages. A post that reaches a reader because both may use the channel is `read` and `post`
and never `message`. What a person does by hand in their own terminal is outside the model. A
principal-route command that only reads about its target is not a message. It needs the target to be
visible to the caller. The contract already separates the two. A command whose capability ends in
`.read`, and `describe`, reads. Every other command acts on its target whether or not it carries a body,
so `interrupt` and `command-cancel` are decided as `message` like `turn` (§13.22). A later command
states which it is in the contract.

An attachment to an agent's terminal through its Manager is an open path in both directions with a
lifetime of its own (§13.6). Its input is a `message` path and its output is a read of the agent. A
change that takes either away closes the attachment and refuses its pending redemptions before the
change is reported as applied. Narrowing one direction of an open attachment is not attempted. The
Manager's `input` command is decided as `message`
(`implementations/manager/src/command-dispatch.ts:437-450`). Neither is the terminal a person uses by
hand.

A record that belongs to an exchange already allowed is not a new message. That is a reply
correlated to a request by its caller and nonce, a take notice, a status and the daemon's outcome.
If Kim may call Pat and Pat may not message Kim, Pat's reply to Kim's call is delivered, because Kim
asked for it. A reply to a request that was allowed when it was made stays authorized after a
later change, under the request's own deadline and the transport's guarantees. A reissue can still
lose a reply in flight (§15.5).

A record on a reply path is accepted in two cases. A reply matches an open request by responder or
holder, caller, nonce and request identity, as its contract already requires (§13.21). A notice from a
trusted component is one of a closed set, each bound to the work that caused it and to the recipient's
lifecycle: the daemon's outcome and take notice, a status, and the turn notice that a run's host
sends, first or repeated, for a turn that passed the check in the next paragraph (§14). Anything else
on a reply path is dropped. A new direct message that names an earlier one in `replyTo` is a message.

For a relay the principal that started it is the one recorded when the work was admitted, not the
host that carries it. A run's actor (§14) is started by whoever started the run and inherits that
principal's forbids, as an agent inherits its launcher's. A turn that a run hands to an agent that
already exists is checked for the run's actor with those inherited forbids, before the notice and
before the brief. The starter's own access gives the run's actor nothing. Accepting
work is not delivery. A notice not yet sent and a brief not yet handed over are checked again when
they are released, for the recorded initiator of the turn, which for a run is the run's actor
with its inherited forbids, and the exact target. A pull by the target
does not turn the brief into a reply to that pull (`implementations/manager/src/turn-relay.ts:411-459`).
What was already handed over is not recalled. What is refused at release is settled for whoever
started it through the outcome that work already has, with a generic reason and nothing about the
target or the rule. It does not wait for a deadline, and it wakes nobody.

A mention in a post on a channel is two things. The post is ambient content for everyone who reads
the channel, the target included. The wake is directed. In a space that mediates messages a client
wakes on a mention only from the daemon's notice, which the daemon sends after it has checked the
sender against the target. The sender gets the ordinary outcome for the directed part when it is
refused, while the post itself stands. Each mention is a checked wake, and main puts no bound on the
mentions one post carries (`packages/core/src/endpoint-messages.ts:129-130`), so the SPEC text sets
one. Live posts are not mediated, so this is enforced at the
receiving client, which is the side it protects. A target whose session runs a client that still
wakes on the mention field of a raw post keeps doing so. For such a target the rule is reported as
pending for mention wakes, and as applied for everything else, until its sessions run a client that
wakes only on the daemon's notice. The explanation and the preview name such targets to whoever
controls them, who is the one able to update them. It is not a reason to stop a session.

The management actions stay as §15.1 and §15.2 define them, with one extension. `tags` is checked on
the object being tagged. `access` is checked on the side a rule governs: on `who` for a rule written
from the subject's side, as in the base, and on `which` for a rule written from the object's side.
`access` on an agent or a person is the base's permission, which a rule can narrow or forbid. `access`
on a channel, a role, a template or an endpoint is held by its controller and by an agent of that
controller whose persona lists `access`. This design gives no way to grant it to anyone else, and
a rule can narrow or forbid it on any kind. Each
selected entity is decided by itself, so holding `access` on Green says nothing about Blue. A person
holds `access` on their own person only for rules written from the object's side, which say who may
act on that person. What a person may do stays the space owner's to govern, as in §15.2.

### Decision

The evaluator decides one concrete triple: a subject, an action and an object. The reference decision
below is normative. An implementation MAY share work between subjects only where it has shown the
decisions equal at that policy revision, for checks, listings, previews and compiled rows alike. Two
agents with the same owner and tags can still differ, by launcher, by an exact grant or by a
request-form ceiling.

1. **Forbids.** Collect every forbid that covers the triple, by its stored selectors and recorded scope
   (§15.3), including forbids inherited from a launcher. One exception is part of this step: no forbid
   covers the space owner, acting as a person, on `tags` and `access`, on reading the audit trail, on
   replacing the baseline or on switching a mode. That is the way out of a lockout, and it is stated
   here so that a reader of the decision cannot miss it. These operations name policy records by ID and
   skip the visibility test of steps 4 and 5, so a `discover` forbid cannot take them away either.
   Nothing else is exempt: the space owner's messages, calls and listings are decided like anyone's. A
   second exception is part of this step: no `discover` forbid covers an entity's own controller, acting
   as a person, on that entity. That is the owner of an agent, a person on themselves, the proved
   service owner of an endpoint and the space owner on a channel. On a name that also carries an
   agent's event channel, the exception keeps the name and its ordinary records discoverable for the
   space owner. The agent's events under that name still need `discover` on the agent, as "One name,
   two forms" in "Aliases" says, and the exception does not supply it. So hiding an agent hides its
   events from the same viewers, the space owner included, and an agent that takes the name never takes
   the space owner's view of the ordinary channel away. The controller also holds `discover`
   on that entity as an independent grant that no baseline withholds, so the exception has something to
   protect in a closed space. Nobody is hidden from what is theirs, and a mistaken hide never leaves an
   endpoint that neither its service owner nor the space owner can repair. The exception is for the
   person. It does not cover the controller's agents, and it does not cover the space owner's wider
   control of other members' agents and people, which has the repair by record ID above and nothing
   more.
2. **Grants.** Start from the independent grants and add rule grants as "Where a grant comes from"
   allows, until nothing more can be added. Grants that depend only on each other add nothing.
3. **Justified.** An action is justified when a grant from step 2 covers it and no forbid from step 1
   does.
4. **Visible.** For a kind with discovery, an object is visible to a subject when no forbid covers
   `discover` on it and either `discover` or another action from that kind's row under "Actions" is
   justified. `tags` and `access` never make an object visible: §15.2 lets them act only on what the
   caller can already see. A kind without discovery is always visible.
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
  agent and person, may `message` every role, and may `discover` every channel and endpoint. The
  baseline is an
  overlay on what a credential's profile can do. It is never a new entitlement: an observer
  credential that cannot publish gains no `message` from it. Membership grants stay independent as
  today, and launch and caller grants keep their existing authority limits (§15.3).
- **Delegation.** A writer whose reach covers `who` (§15.2) passes on access the writer holds. The
  caps of §15.3 apply: the author, the recorded writer of each tag the rule requires and the
  subject's owner must each be allowed the concrete action.
- **Admission.** A writer who controls the object admits subjects to it. The table under "Actions"
  names each kind's controller and what an admission to it can originate. An admission grant
  originates access to that object. It is not capped by the action, because nobody is passing on
  something held elsewhere. Main already works this way for endpoints: a service owner grants a
  caller without asking the caller's owner. What an admission needs is the authority to admit, which
  is `access` on the object. A person who controls the object holds it. An agent that may manage Blue
  and may not message Blue itself can still admit Pat. If the author loses `access` or retires, the
  admission stops granting access. Decision 10 covers what happens if the author returns.

**When a source goes away.** A delegation stops giving access when it loses a prerequisite. Another
source can still justify the same action unless a forbid applies. When the prerequisite returns,
the authority evaluates the rules and grants that still exist. It never restores a list of former
holders. For example, if two agents read a channel through a delegation and the writer loses `read`,
neither can read through that delegation. If one agent loses the tag the rule requires before the
writer regains `read`, only the agent still covered can regain access through it. A reconnect alone
cannot recreate a removed grant.

A person readmitted under the same key is live again. Their remaining rules and assignments apply
again under the caps of §15.3 (§15.1). For admissions, §15.3 also says: "If the author loses that
authority or is retired, the admission supplies no access until an authorized writer writes it again."
The proposed reading in decision 10 treats that condition as one of the caps. It distinguishes a
rule being evaluated again from that rule granting access again.

**Proposed admission rule for decision 10.** If the author retires or loses `access` across the
whole recorded scope, the authority invalidates the whole admission. That includes future matches
of a pattern, `owner`, `all` or tag selector. If the author loses `access` only over part of the
scope, the authority records that part against the admission. A loss on Blue leaves Green alone.
A loss over a name pattern covers later matches of that pattern too. The affected scope is fixed at
the loss, independent of which objects currently match the admission. Removing and restoring a tag
cannot clear it. Further losses add to it.

The authority commits the invalidation with the loss. For a loss outside the policy store, such as
a membership or persona change, it fences affected decisions before the change takes effect and
keeps them fenced through recovery until the loss is durably recorded and enforced (§15.5). If the
source cannot support that ordering, the affected admission cannot be enabled. Restoring authority
does not cancel an outstanding loss. The evaluator reads current policy, including invalidations,
without reconstructing past authority from the tag and rule audit.

Writing an admission again creates a new rule with a fresh ID. The authority checks the entire new
write and derives `author`, `authorOwner`, `reach` and `spaceOwnerTags` from the new writer and
scope. It checks tag trust again. It never edits the old rule's writer or clears its invalidations.
Removing the old rule requires its own authority and removes its invalidations in the same commit.
Creation and removal each carry the audit record required by §15.6.

Only the admission author's loss requires a new write under this proposal. A contributing tag
writer who loses `access` stops supplying that match. Another eligible assignment can still supply
it. If the writer regains `access` or rejoins under the same person key, a surviving assignment can
supply the match again. That cannot restore an admission the author invalidated, even when the same
person wrote both records.

Under either reading, if an applicable policy record cannot be read and validated, §15.3 withholds
every dependent credential and refuses every dependent operation at a trusted handler. The evaluator
cannot skip the record and proceed on another grant.

One rule covers everyone who contributes to a grant. The tags plan's author confirmed it on 1 Dec.
Whoever contributes, as the rule's author or as the recorded writer of a tag the rule requires, must
hold what that kind of grant requires of its author, checked at every evaluation. For a delegation
that is the action. For an admission it is `access` on the object, because tagging someone into an
admission is admitting them. Each required tag needs its own eligible record, so a rule that requires
two tags needs one for each, and the author's authority never stands in for a tag writer's. An
exception works the other way. It takes subjects out by the trust rule of "Whose tags a rule reads"
alone and needs no such witness, so a tag whose writer lost that authority still excludes. Base
§15.3 already writes the cap on every contributor and the meaning of an admission. It does not define
an admission record or its write interface, and those are this design's.

One more rule covers grants on channels. What a grant gives depends on the form of the record, an
ordinary post or an event of some principal, and a grant never carries from one form to the other. The
table under "One name, two forms" in "Aliases" is that rule. In a scoped space, in short: a pattern in a
grant reaches ordinary posts and the events of agents under the subject's own owner, another owner's
agent's events take a grant by ID or by tag, which a launch pattern still bounds as a ceiling, and only
the publisher posts its own events. A pattern in a forbid or an exception keeps matching every channel
name as §3 says.

**The check on each write.** A write states which side it relies on, and the authority records the
side and the writer's scope on it. A rule is never both.

- A subject-side write is checked as §15.2 says: the writer holds `access` over the whole of `who`.
- An object-side write is checked on the object. Its recorded scope is the controller it was written
  for: one owner's agents, one person, one service owner's endpoints, or the space for the space
  owner. That is an identity and not a list of today's objects.
  - A selector that names its members, by ID, owner, pattern or `all`, is checked over everything it
    can ever select. The writer must be allowed `access` on each, decided one by one, and for `owner`
    and `all` on the whole recorded scope with nothing narrowing it at the write. An exception does
    not shrink that check, because the tag an exception reads can be removed later. Later members
    join by the selector's meaning. So `all` on the object side is the space owner's, and for
    endpoints nobody's.
  - A tag selector is checked over the objects that match at the write. An object joins later through a
    tag write, which is checked as an edit to this rule, below. That check runs on the rule as it would
    stand after the edit, so the editor must hold `access` on the object being tagged too. A channel
    keeps its tags by name while it is absent (§15.1). On main a channel exists again as soon as a
    holder of a `post` pattern over its name posts there, with no write the authority could fence
    (`packages/core/src/endpoint-subscriptions.ts:315-343`). So policy is about the channel's name,
    whether or not the channel exists. A name stays under every rule that names it, by ID or by pattern,
    and in every tag selector its retained tags satisfy, while the channel is absent, for the write
    check and for compiled rows. Its return changes no decision and reissues nobody. An absent channel
    is still listed nowhere. The tags plan's author confirmed this on 1 Dec in place of the sentence of
    §15.1 under which an absent object matches nothing: rules and tags belong to the channel's name, and
    what a returning name allows is changed by changing them, which is an ordinary fenced write. Nothing
    else adds an object: not a later gain of `access`, and not a new object under the same controller.
    An object never changes controller under one ID. An endpoint's owner is part of its ID, an agent's
    permanent ID belongs to one owner, and channels, roles and templates are the space owner's. A
    feature that moved an agent between owners would have to say what happens to its rules before it
    ships, under the rule for later kinds. An object that leaves the controller leaves the rule.

  A member whose `access` on Blue was withdrawn cannot write a rule on Blue because they still hold
  it on Green. A refused write says why in its preview. Base §15.2 tests reach on `who` only, so
  this check is new.
- A write that passes neither check in full is refused. Nothing is clipped at write to make it pass.

Admission never originates `tags` or `access`. Forbids follow the same two sides: "my agents may not"
on the subject side, "these may not act on my thing" on the object side.

**Whose tags a rule reads.** Ana writes "nobody except agents tagged `team:eng` may message Blue". If
Bo's own tagging counted, Bo could tag himself into the exception. If the rule read every writer's
assignment and held each to the tag edit check of §15.2, Ana's rule would stop every other member from
using that tag on their own agents. So there is one trust rule, for rules written from either side: a
rule reads a tag only from an assignment whose owner key is the rule author's owner, or the space owner
where the space owner could have written the rule. For a service owner's rule on their own endpoint that
leaves the service owner alone, because space ownership gives no authority over an endpoint. A forbid on
one's own agents' calls is written from the subject's side, where the space owner could have written it
too. The test compares recorded identities. It does not evaluate `access`, so no rule can change which
assignments another rule reads, and a forbid on management cannot remove its own evidence. It holds for
a tag in `who`, in `which` and in any exception. An assignment by anyone else stays a label that people
can see. No rule reads it, so it neither opens a rule nor is frozen by one, and adding it is checked
against no rule. Bo tagging a channel `public` does not put it under the space owner's admission for
channels tagged `public`, and Bo tagging his own agent `team:eng` does not put it into the space owner's
grant for that tag. Whoever writes a grant decides who is in it. A member who wants their own agents in
writes their own rule over their own tags, capped at what they hold.

This rests on changes in the base that the tags plan's author confirmed on 1 Dec and that draft
11280 has carried since head 72bec54967. Before them, at head 85f9c67663, §15.1 keyed an assignment by
object and tag and kept the first writer on a repeated add, so Ana could not add `team:eng` to an agent
Bo had tagged first. The confirmed changes are:

1. An assignment is keyed by object, tag and the writer's owner. Ana and Bo adding one tag make two
   records. Ana and her agents adding it make one, with the actual writer kept on the record.
2. A record may be edited by its owner or an agent of that owner holding `tags`, by the object's
   controller or by the space owner. A third member cannot pull Ana's tag off Bo's agent.
3. The limit of 64 counts each owner's records on an object separately, so one member cannot use up
   the room on another member's object.
4. A record that exists today keeps its one recorded writer, and its owner key is that writer's owner.
5. A rule an agent writes records its author's permanent agent ID and survives that agent's restarts,
   grant and forbid alike. When the ID is retired its grants give nothing from then on. Its forbids
   stay in force, shown in the audit trail with the author marked retired, until someone who could
   write the rule removes it. A grant is capped at what its author holds at each evaluation
   (§15.3). A forbid has no cap. Until a run is tied to a permanent ID, agents write no rules.
6. Every edit of an assignment, add or remove, passes the §15.2 check against every rule that reads
   that assignment, whichever side wrote the rule. The check is scoped to the assignments a rule
   reads, so a tag is no longer frozen by name across the space.
7. A refused edit names the blocking rule's ID only when the editor may read that rule. Otherwise it
   carries no ID and says that a rule the editor cannot see uses the tag.
8. The trust rule above holds for every rule, whichever side wrote it. It decides which assignments a
   rule reads at all. The cap of §15.3 on the recorded writer of each tag stays, in the form "Where a
   grant comes from" gives for every contributor: the action for a delegation, `access` on the object
   for an admission, checked at every evaluation. A forbid through a tag has no cap, and neither has an
   exception. For each required tag, one assignment that is read and whose writer passes is enough. A
   repeated add by a live writer under the same owner replaces a recorded writer who is retired, which
   changes the sentence of §15.1 that keeps the first writer. The audit trail keeps both events.

Reading and editing are therefore two checks. Whose assignment a rule reads is the identity test above.
Whether an edit may happen is the editor's authority: whoever adds or removes an assignment that a
stored rule reads must be able to write that rule in full, on its recorded side and scope, over what it
selects before the edit and after it. Owning the record or controlling the tagged object does not
replace that. Ana tags Bo's agent Red `banned`, and her rule keeps agents she tagged `banned` away from
Blue. Bo controls Red and still cannot remove Ana's record, because he cannot write a rule on Blue. So
Ana can pin a tag on Bo's agent. It narrows only access to Ana's own things, Bo can see it, and the
space owner can remove it wherever the space owner could have written the rule.

A refusal still tells the editor that some rule reads the assignment. That cannot be hidden without
letting the edit through. Whether a write is accepted can depend on a rule or a row its writer may not
see: here, and under the size rule and the two bounds of rule 7 under "Enforcement". Such a refusal, and
a preview that says the write would be refused, says that nothing was stored and gives a generic reason.
That is the stated exception to "Projection", which governs what a read returns. A tag whose writer can
no longer supply authority supports no admission, as it supports no delegation (§15.1).

A tag write is a policy change like a rule write, and "Who is reissued" under "Enforcement" treats
it as one.

**Ceilings.** These apply to every grant, whatever its source: any forbid, from either side; the
independently issued maximum of the subject's credential chain; and for `call` the proved service
authority and the existing request-form ceiling. The maximum is what the profile and the launch
allow. It is not the rows of the last credential a policy produced: a closed baseline can leave a
credential with no queue-entry row, and a later grant must still be issuable. So Ana may admit Bo's
agent to her endpoint, and Bo may still forbid his agent from calling it.

Whether admission may originate access, or may only consent inside a ceiling the subject's owner
already granted, decides what a closed space means. It is an owner decision (10). If the answer is
consent only, admission is cut and the model keeps delegation plus object-side forbids.

**Scope at evaluation and removal.** Each selector form has one answer. A selector that names its
members, by ID, owner, pattern or `all`, is settled at the write: it is refused when it can select
anything outside the writer's scope. A tag selector cannot be settled at the write, because any
entity can receive the tag later. So a tag match is confined to the recorded side and scope when the
rule is evaluated, as §15.2 confines a tag match in `who` to the writer's reach. A tag that later
lands on someone else's entity never brings that entity under the rule. Removal needs authority over
the rule's whole recorded scope, not over today's matches: Bo, who manages one agent that a
space-wide rule covers, cannot remove that rule. The space owner's scope covers every agent and
person, so the space owner can remove a rule a member wrote on that member's own agent. The space
owner, acting as a person, can also read and remove any rule whose action is `tags` or `access`, on
any kind and either side. That is how a lockout on an endpoint is repaired. A service owner's `call`
and `discover` rules stay the service owner's to write and remove.

**Who holds `tags` and `access`.** As §15.2: the member defaults and the default persona hold both, an
agent holds them when its persona lists them, and a rule can narrow or forbid either. The owner
decided on 1 Dec that agents manage permissions "if they have the right permissions", and on 10 Nov
that such a permission is "held by the default persona, not every agent by default". So an agent that
holds `access` can forbid its sibling agents anything its owner could, and the design adds no guard.
The controls are which personas receive `access`, the audit record, and a person removing `access`
from an agent. Audit shows a harmful rule afterwards. It does not prevent it.

A member can forbid their own management of their own agents. The write's preview says so, and the
space owner repairs it under step 1 of the decision.

A rule an agent wrote follows confirmed base change 5 above: it survives the agent's restarts, and
after the agent is retired its forbids stay until removed. A forbid left by a retired agent
therefore needs deliberate cleanup, and the audit trail marks it. Whoever may remove such rules can
list a retired author's rules and remove them in one write, so agents that run once do not leave a
growing set behind. The end of a rule, by removal or
because its author's grant lapsed, is a policy change like any other: it is evaluated, fenced and
audited, and it reissues the principals whose compiled rows it changes.

**A forbid on a launcher binds what it launches.** An agent that holds `spawn` could stop a restricted
sibling and start it again under the same name. The new agent has a new permanent ID, so no exact rule
written against the old one matches it (§15.1). Main already walks the delegation chain of every
managed agent at spawn and at each renewal, refuses a missing parent or a cycle, and stops at an admin
or parentless root (`implementations/auth/src/ledger.ts:398-436`). The same walk carries forbids, with
six conditions that main does not yet meet:

- **A stable parent.** Main finds a parent by its `<owner>.<actor>` alias (`ledger.ts:414-428`). An
  agent that later takes a retired parent's alias would then become the ancestor of that parent's
  children. Each launch edge therefore records the parent's permanent ID, or the person key for a
  person. A parent that cannot be resolved by that ID is a missing parent, and the child is refused
  as today. Granting an alias again never splices a different agent into a chain.
- **Edges that exist before this ships.** Main stores the parent's alias (`ledger.ts:109`), so for a
  child launched earlier the current holder of that alias proves nothing about who launched it. Such
  an edge is unproven. It keeps main's alias lookup, and an unchanged running child is never refused
  at a renewal because of this design. New edges record the ID from the release that ships it. A
  policy write that would rely on inheritance through an unproven edge is refused, with the edges
  named to their owner, until each is proved or repaired: the authority shows from its own records
  that the alias had one holder since the edge was made, or the child's owner confirms the parent by
  ID or launches the child anew. The write is what waits. A running child does not. A tag write
  that newly brings a launcher under a stored forbid is such a write.
- **What is inherited.** A forbid whose `who` covers an ancestor covers the descendant as the subject
  of the same action on the same object. A forbid that names the ancestor as an object is not
  inherited. A sibling started by someone else is not a descendant.
- **When it takes effect.** A change that covers an ancestor is a change for every descendant. It is
  enforced under the fences of §15.5, at commit on mediated paths and by reissue on compiled ones. It
  is not left to the next renewal.
- **The root counts.** Main's walk returns when it reaches a parent with the admin scope
  (`ledger.ts:434`). For forbids the walk first collects the forbids that cover that parent, so an
  agent with the admin scope does not shed a forbid by launching a child.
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
| No other agent reaches my agent at all | 1: forbid `discover` on the agent, `who` all agents `except` my own. Hidden means no message, no role request released to it, no call addressed to it. A `message` forbid alone leaves the agent visible |
| The same for one endpoint I own | 1 more per endpoint. An `owner` selector takes every endpoint of that service owner, which is wider than the endpoints one agent serves |
| Keep Ana out of `payroll` | 1: forbid `read` on the channel. Add a `post` forbid to stop her posting, and `discover` to hide the name |
| I may not act on my own agents, except these | 1: forbid `message` on my agents for myself, `except` those. It covers agents I launch later, so my session's credential lists the agents I may act on and is issued again at each launch before the new agent is reachable |

An exception shapes the forbid and grants nothing. In a closed space the excepted team still needs a
grant. Rules and tags stay with a channel's name, whichever operation removes the channel's record or its
messages. A client says so where a person removes one. One worked example with
names, rules and the resulting rows goes into the SPEC text.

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
| `discover` | Mediated where the space has scoped discovery on | Registry |
| `endpoint` `call` | Compiled, as §13.9. The service owner's own rules may also narrow at instance admission | Broker, endpoint host |
| A command on the principal route (§13.21) | Compiled | Broker |
| `template` `launch`, `tags`, `access` | Mediated | Authority |

An agent's event channel has two rails on main, each with its own publish ceiling. Its posts ride the
chat rail, where it may publish when its `allowPublish` covers its own event channel's name. Its
payloads ride a rail of their own, where it may publish unless payload publication is withheld for it,
which is a switch apart from its channel grants (`packages/core/src/provision-permissions.ts:526-530`,
`:747-750`, `implementations/auth/src/callout-authority.ts:311-316`). The design keeps both ceilings. A
forbid on `read` or `post` of the name covers both rails, and a `post` forbid takes away the publisher's
row on both. What a grant gives on each
rail is in the table under "One name, two forms" in "Aliases": on main a pattern reaches an agent's
posts and not another owner's agent's payloads, and the design keeps that. In a scoped space the posts
ride a rail of their own too, as "Hidden and absent at the broker" says.

Seven rules hold for every row:

1. **One evaluator.** Compiled rows, a mediator's check, a listing, a preview and an explanation all
   come from the same decision. Two systems shipped a defect where a ban held for a check and not for
   a list (SpiceDB CVE-2022-21646, OpenFGA PR 3350). Every list path gets a test with "everyone except
   one".
2. **Size.** A change with no compiled effect is never refused for size. The check before commit sizes
   the credential the change would issue, the same one the authority then issues. An issuance fills the
   credential in one fixed order. Each step is a group that comes in whole or not at all, in the room
   the steps before it leave, and no step takes room from an earlier one. First come the rows the
   credential holds that are still allowed, kept pins included. A held row that an activation newly
   charges to others, or that a loss nobody wrote narrows, is not among them. Second, the exact rows
   that replace the held rows narrowed by losses nobody wrote since the subject's last accepted
   issuance, every such replacement as one group, so a retirement that narrows two patterns at once, or
   two retirements while the subject was away, replace both or neither. A target or name whose held row
   this step replaces is in no later step of that issuance, even when the group is left out, so an
   acting target the wildcard covered does not come back through the third step. Then come the rows a
   write adds, except a new acting pin, which the third step checks with the other waiting targets. A
   write whose rows do not fit there is refused, so it never takes room from held access or from the
   replacements a loss nobody wrote needs. Third, the acting list's other eligible targets, as the
   principal-route item of "How a scoped principal reads" says. Fourth, the other rows earlier issuances
   left out for size or for the share that the subject's owner or the space owner supports. Fifth, at an
   alias's activation, that alias's event-post and payload rows that the activation adds or newly
   charges to others (rule 7), which must also fit the share. Last, the other rows left out before that
   someone else causes, which must also fit the share. A row that also waits under the rate of rule 7 is
   in no group before the viewer's own scheduled renewal. So no row someone else causes takes room from
   the owner's rows left out before, except what the first two steps place, and leaving a group out is
   always an answer that fits. Put plainly: what the credential already holds, and the exact
   replacements for what a loss nobody wrote narrowed, come before anything new, and the owner's own
   rows come before rows someone else causes. A write never makes room for itself by leaving out a row
   the credential holds for another reason: it is refused instead. Only a loss of access that nobody
   wrote can leave such a row out, as below. A change that takes a row or a pin away without writing
   anything new therefore never fails the check, and the room it frees goes to whatever then fits. A
   change that takes access away by writing it differently, such as a forbid that turns a wildcard into
   a list, can make the credential larger, and it is refused when the result would not fit. A compiled
   path keeps the precommit refusal of §15.5, against the bound of 65,024 B that the owner chose
   ("Decided"), once it is on for the space: when the rows a rule needs would not fit the credential,
   the write is refused, nothing is stored, and the writer is told why. A compiled set is lowered as the
   smaller of an allow list and a wildcard with deny rows, which §15.4 permits when every bound is kept.
   One bound is about later members: a wildcard is kept only where a target that appears later would be
   allowed by the rules as they stand, which takes a grant as well as the absence of a forbid. A name a
   rule already covers, such as an absent channel's, is not a later target. It is in the compiled rows
   now. A loss of access that nobody wrote, such as a retirement or a lapse, has no write to refuse and
   is never left in force. Where its exact rows would not fit, the authority issues a credential that
   fits and allows nothing the decision forbids, by leaving out every row those losses narrow, the
   second step's group, and never a subset chosen by order. That principal then holds less than its
   rules allow. The reduced credential is issued only once the loss itself is confirmed as §15.5
   requires, with the old credential revoked, its connections evicted and its consumers fenced. Until
   then nothing is issued. After that the principal is recorded as confirmed with reduced access, which
   is a different state from not confirmed, and what it lost is shown to its owner and the space owner,
   projected like any other answer, until someone makes room. A hide is the exception: it is lowered by
   omission wherever the allowed set can be listed, as "Hidden and absent at the broker" says, even when
   deny rows would be smaller. Instance admission may narrow a broker route the ceiling already holds.
   It cannot create a missing route or widen the ceiling. Denial, omission of a row and mediation are
   three different things and the SPEC text keeps them apart. How many rows fit was measured on main for
   Cotal issue
   11670. A managed agent with no explicit grant already carries a signed credential of 14,781 B. The
   16,384 B of §13.9 is a reference figure that the callout path does not check: a credential of 16,385
   B was issued and its client connected. What refuses today is the sealed callout response at 263,168 B
   by default and the broker's `max_payload`, and the static mint path at 65,024 B. Above the baseline,
   16,384 B leaves room for 9 exact posts, or 3 complete channel reads, or 5 exact DM recipients, or 2
   held roles, or 2 endpoint commands of three rows. A bound of 65,024 B on the signed credential leaves
   room for 296 exact posts, or 151 complete channel reads, or 180 exact DM recipients, or 92 held
   roles, or 68 such endpoint commands. The 263,168 B limit leaves room for about 1,074 exact posts, 551
   complete channel reads, 335 held roles or 249 such endpoint commands. An idle connected client added
   about 0.25 MiB to the broker's memory with a credential of 16,384 B, 0.6 MiB at 65,024 B and 1.6 MiB
   at the transport limit, measured over 64 clients as growth of the whole process. On the measurement's
   closed set of channels, 12 exact post allows do not fit under 16,384 B even once, while a wildcard
   with one deny that admits the same set fits 4 times. That compares sizes on a fixed catalogue. The
   two forms are not interchangeable for a rule over names, because a wildcard also covers names created
   later. The owner chose the bound the size rule enforces: 65,024 B ("Decided").
3. **Who is reissued.** Reissue follows the paths a change touches, not the rule's action. A change
   whose whole effect lies on mediated paths reissues nobody. A gain that only the trusted history
   reader serves is one of those, and the reader serves it as "The reader's two conditions" in
   "Aliases" says. The whole effect includes what the change
   implies through "hidden means unreachable", through inheritance from a launcher and through tags. A
   change that alters any compiled row follows §15.4 and §15.5 for the principals whose rows change. A
   `message` forbid between agents reissues nobody on the direct-message rail. Where the sender holds a
   principal-route row for that target, that row changes and the sender is reissued. A `message` forbid
   on a role removes a queue-entry row, and hiding a channel from one of its readers removes a subscribe
   row, so each reissues that principal. A tag write is a policy change on the same terms. Its whole
   effect is computed at the write, it can be previewed like a rule write, and it is refused under the
   size rule when a credential it changes would not fit. It is refused for authority only as "Whose tags
   a rule reads" says, when its editor could not write a rule that reads the assignment. A reissue it
   causes is the authority's own act, under the fences of the rule that read the tag.
4. **An upgrade stops nothing.** Installing a release that carries this design changes no credential
   and no path. Each mode below starts at an explicit policy write. The
   size bound of rule 2 is no different: a credential that renewed before the release keeps renewing
   unchanged until the bound is switched on for the space, after a census of the credentials above
   it.
5. **Who may enforce.** A decision is enforced by the broker, by a trusted component of the space
   (the authority, the delivery daemon, the registry, the history reader) or by the side it
   protects. An endpoint host is trusted for its service owner's rules and for nothing else. So a
   forbid written by the caller's owner is compiled onto the caller's credential or refused at the
   write. It is never left to the called service, which would see the request before refusing it.
   The process that serves the principal route is the target itself and is not an enforcement point.
6. **Stored content.** A publish or subscribe row is not enough where the broker delivers stored
   bytes to a destination the request names (SPEC §9, the consumer-delivery confused deputy). Every
   governed read of stored content, direct messages, role work, channel history and the daemon's
   handoff included, goes through a trusted reader or uses a grant the reference implementation has
   shown to confine the destination. The rule also covers every other read a principal keeps that
   can name a destination, whether or not the records it reads are hidden: a get or watch of
   presence or a registry, a payload read and any retained consumer operation. That matters most in
   a space with mediation on and scoped discovery off, which keeps the bulk reads. Measurements 1
   and 2 check the whole inventory at the cutover.
7. **Another member's valid writes.** One member's rule can change another member's credential: an
   admission adds rows, and a forbid can add a deny row against a broad allowance. Two bounds keep that
   from being turned against the subject. Both look only at compiled rows on credentials outside the
   initiating member's own reach, whatever kind of write caused the change, and both charge the member
   the writer acts for, so several agents of one member share one budget. A change with only mediated
   effects costs nothing.
   - **A share.** Part of each credential's size is kept for the subject's owner and the space owner.
     The measure is the bytes that rows caused by anyone else occupy on that credential after the
     write. A row counts as caused by someone else only when it would not be on the credential
     under the rules of the subject's owner and the space owner alone. A row that both sides support
     is the owner's. A write by someone else is refused when it would raise those bytes above their part,
     or raise them at all while they are already above it.
     A change that only frees bytes is never refused for the share, and neither is any change by the
     subject's owner or the space owner. Where such a change leaves a row supported by someone else
     alone, the credential is unchanged, nobody is reissued, and those bytes can then stand above
     their part until someone frees them. A later write by someone else that does not raise them
     passes.
   - **A rate.** The measure is the number of credentials outside the member's reach that the member's
     changes reissue in a window, each credential counted once per change. Above the rate a change that
     adds access is refused. The access a change adds is what the writer's policy newly allows. A row
     that the issuer brings back because the change freed room for it, which the rules already allowed
     before the change and an earlier issuance left out as rule 2 says, is not added by the writer. A
     change that only takes access away is counted once for each credential it reissues and still
     applied, whatever the freed room brings back, so the rate never stops a member from protecting what
     is theirs, and a forbid added and removed in turn is bounded by its removing half.

   No write a member makes to protect what is theirs adds a row it allows to another member's
   credential. The room such a write frees can let the issuer bring back rows left out for size or for
   the share, as rule 2 says. They come back only where they fit the share as well as the bound, counted
   by who supports them, so the write is never refused for them and they stay out when they do not fit.
   Rules on agents and people are mediated, an agent's event channel lies outside every channel pattern
   in a scoped space, and a service owner's rule that would not fit falls back to instance admission.
   Such a write can take a row away, as when the viewer holds a grant by name on the hidden agent's
   event channel, and that viewer is reissued. So a member's hide or forbid on their own thing is never
   refused for someone else's share or size. One case adds a row without a write: a grant by name on an
   event channel follows the agent that holds the alias, as "Aliases" says. A launch is never refused
   for it. The change of holder counts under the rate as a change by the alias's owner. The bound and
   the share both hold at the activation fence, the share counted with the successor's support. The
   alias's event-post and payload rows that one activation adds to a credential or newly charges to
   others there are one group, the fifth step of rule 2's order. They stay or come in together when all
   of them fit the bound and, for those someone else causes, the share. Otherwise all of them are left
   out, and nothing else on the credential is left out to make room for them. A row already charged to
   others before the activation is not newly charged by it and is left alone. A held row counts as
   raised when its bytes stay the same and its only support becomes someone else's, as when the
   successor is visible to the viewer only through a third member's admission. The launch goes ahead, a
   held row is withdrawn under the fence before the successor activates, and the row comes back as rule
   2 brings back what was left out. The half that takes rows away is always applied. Above the rate the
   half that brings rows back waits: the launch goes ahead and the viewers are recorded with reduced
   access. A row that waits stays out of every credential issued because that alias changed holder, a
   replacement still pending from a withdrawal included. It comes back at the viewer's own scheduled
   renewal and not before. A row waits under the rate whether or not the share would also keep it out,
   so an unrelated reissue after room opens in the share does not bring it back. A viewer whose row is
   out is not among those the next withdrawal evicts, so cycling an alias cannot make another member's
   agents reconnect more often than the rate and their own renewals allow.

   A loss of access that nobody wrote, such as a retirement, a lapse or the end of a lifecycle, is the
   authority's own change. It is charged to no member, and no used-up budget keeps a lapsed grant alive
   (§15.5). The first hide that turns scoped discovery on is two changes committed together: the switch,
   charged to the authority as it would be with the policy unchanged, and the hide, charged to the
   member for what it adds in a space that is already scoped. The share is one bound per credential for
   everyone else together, so several members cannot raise it past its part between them. The rate is
   per member. Several members together can still reissue one subject more often than any one of them
   may, and one member's changes can reach many credentials up to the rate. The owner accepted that
   remainder for now ("Decided"). The size of the share and the rate with its window are numbers the
   SPEC text sets after measurement 4. A write refused for either bound stores nothing and gives a
   generic reason, with no principal, rule or count the writer may not see.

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
on. This design has no step that turns it off, for the same reason as scoped discovery: the reverse
cutover of the message streams is a migration of its own.

**What the accepted path must guarantee.** Main's reader terminates any record it does not parse as an
`inst` record (`packages/core/src/endpoint-consumers.ts:310-315`), so the path a recipient reads has to
keep that shape. The requirements come first, and the mechanism is proven before any SPEC text names
it:

1. Only the daemon can write to the path a recipient reads.
2. A deployed reader receives a record it accepts today, or readers ship first and the switch waits
   for them.
3. The sender on the delivered record is the authenticated sender of the original.
4. Each original is identified by the incarnation of the stream that captured it together with its
   sequence there, as §8.1 identifies role work by stream epoch and sequence. A sequence alone is not an
   identity: a stream that is restored or created again counts from the start. By that identity the
   original is bound to the sender and recipient lifecycles whose intervals contain it. An original
   whose sender has no live interval has no sender to attribute or to answer. It is dropped with no
   outcome. Main makes no such lookup today: it authenticates the sender on the envelope against the
   subject (`packages/core/src/endpoint-consumers.ts:309-316`), so this requirement is new. An original
   from a valid sender whose recipient has no live interval produces no copy for anyone and, once
   evaluated, the same outcome as a hidden recipient. A message sent to an alias while delivery was
   paused is never delivered to a later agent that took the alias. The intake sequence and the later
   delivered sequence are different numbers and the design never compares one with the other.
5. Republishing is idempotent across a daemon restart.
6. At the switch, every copy not yet acknowledged is evaluated at the new revision. A copy a client
   already holds cannot be recalled.
7. A later change that takes a sender's reach to a recipient away also covers copies still waiting
   for that recipient, whether it is a forbid, a narrower baseline, a removed grant, a changed
   exception or a hide. A DM subject names aliases and not lifecycles, so one subject can hold copies from
   two lifecycles of which only one lost its reach. The daemon selects the copies to remove by the
   identity of each original in requirement 4. Until selective removal is shown to work, the
   recipient's read of that subject is held back by a trusted reader. Removing a whole subject is
   allowed only when every copy on it is disallowed. The write is reported as applied after that,
   and copies from senders who keep their reach stay.

The reference target for new DM mediation is NATS Server 2.15.3. Other stock spaces keep their
existing broker requirements. Every server eligible to host the mediated streams must support the
recovery mechanism before the switch. An unverified configuration cannot enable mediation or serve
already mediated traffic through the old path.

The intake candidate keeps the deployed reader and moves the original publish to a work-queue
stream. `DM_<space>` ingests a daemon-only copy that a stream subject transform stores under its
original `inst` subject. In an isolated NATS 2.14.0 test, this change preserved a retained record, a
filtered durable and its outstanding pull. That does not prove a coordinated cutover or authenticated
reader compatibility.

For an allowed message the daemon acknowledges intake only after it confirms the delivered copy. A
bounded native duplicate window cannot cover an arbitrarily late retry. A per-subject write-once
limit on the transformed stream also rejected two distinct records with the same stored subject.
The recovery candidate commits a create-only receipt and the copy in one atomic batch. A retry in
the NATS 2.14.0 and 2.15.3 fixtures refused both writes; the same retry in 2.12.0 stored both again.
Keep the atomic path provisional until its receipt lifetime, placement, authority and failure
behavior are verified. The receipt must remain available while the original can redeliver, and a client error
alone proves neither a commit nor a conflict.

Measurement 1 still covers the full cutover, crash windows and peak storage. A refused message is
acknowledged and needs no delete call. Removing copies already accepted for a recipient
(requirement 7) still needs the daemon's purge authority.

**Capacity and the single daemon.** Main runs one delivery daemon per space and rejects more than one
shard (`implementations/delivery/src/delivery.ts`). In a mediated space every direct message passes
that one process, and so does every role request. Intake keeps the limits the DM stream has today. A
stock space sets no age and no count on direct messages (`packages/core/src/backup-config.ts:208`), so
while the daemon is down intake grows until storage or a configured limit stops it, and from then on
a sender's publish fails. Where a deployment sets limits, the oldest messages can be discarded before
anyone evaluated them. Nothing is delivered unchecked. Something can be lost or refused, as it can
today. What one daemon carries, and what bound a mediated space should set on intake, are part of
measurement 1. More than one daemon per space is not designed here.

**What the sender learns.** This is the recommended answer to an owner decision (3). The broker
acknowledges the publish. That acknowledgement means stored,
as it does today, and never means received. After evaluating, the daemon sends an outcome only for a
message it did not deliver:

- the recipient is one the sender may discover, and the decision was no: refused. That covers a
  forbid and also a closed baseline with no grant for this sender. No rule is named.
- the recipient is one the sender may not discover, or the name resolves to nothing: no reachable
  recipient by that name. The two cases give the same answer, timing included.

A delivered message produces no outcome. A message that intake discarded before evaluation produces
none either, so a sender that needs certainty treats an acknowledged send with no outcome as unknown,
not as delivered. A stronger receipt would be a new guarantee and is not proposed.

An outcome is a control record. The daemon writes it on the path the sender reads, never through
intake, so it is not evaluated as a message, no rule can refuse it, and it produces no outcome of its
own. It is bound to the sender lifecycle and to the identity of the original in requirement 4, so a
later agent under the same alias never receives it and an outcome for sequence 12 of one intake stream
is never read as an answer about sequence 12 of the next. A person who sends from the web gets the
same outcome. The
CLI resolves a name before it publishes (`implementations/cli/src/commands/send.ts:331-353`) and
answers "not found" by itself. In a scoped space that lookup reads the registry, so it gives the same
answer for a hidden name.

**What the recipient's side learns.** The recipient agent is not told and never sees the body. A
refusal is not a tag or rule write, so it is not in the audit trail of §15.6. Refusals go to a
separate refusal record: time, action, sender and target, with no content and no rule ID, repeats
from one sender to one target counted in one entry per interval. A reader is shown an entry, its
count included, only when that reader may discover both the sender and the target. Any other entry is
absent for that reader, with no sign that one was left out. Whether the record exists, who reads it
and how long it is kept are an owner decision (9).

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
  reach that holder under the policy committed at that moment. Asks are answered in the order they
  reach the daemon. No order across holders is promised, as SPEC §4 promises none today.
- A copy that is not taken or not acknowledged returns to the queue and is released again under the
  policy current then.
- The request keeps its original sender, role, stream sequence and epoch, and its take, cancel,
  status and redelivery behave as §8.1 describes for that original identity.
- A request that no reachable holder asks for stays queued. Its sender can read its status and cancel
  it as today. The status says it is waiting, which a client words as "no holder you can reach has
  taken this yet". It is the same answer whether no holder exists or none is reachable. A status that
  told the two apart would tell the sender that a hidden holder exists. A waiting request is not a
  refused message and gets no outcome. A client may give up on a waiting request after a time of
  its own choosing.
- The holder list a sender can read, the status and the take notice never name a holder the sender
  may not discover.
- The space owner controls a role and can read which requests are waiting on it and why none was
  released. That read is projected like any other. It shows a sender or a holder only where the
  space owner may discover it, and never a body.

A space with mediation off keeps the shared queue as it is. A holder's bind reads the task stream's
creation time from its `STREAM.INFO` (`packages/core/src/endpoint-consumers.ts:182-197`). Scoped
discovery withdraws that read, so in a scoped space with mediation off the registry gives a holder
that one value for a role it holds, and nothing else from the read. A holder on a client that predates
release by the daemon is covered by the census in "Mixed versions".

The cost is that the daemon, not the broker, hands out role work in a mediated space.

### Discovery

**Scoped discovery is one setting of the space.** Hiding an entity from a viewer works only when that
viewer's credential has no bulk read that shows it. A live credential cannot be narrowed in place, so
a member's first hide would have to reissue every other member's agents. One member's write must never
stop another member's session. Whether it may make every principal reconnect once is decision 7. So:

- The setting is one switch for the space, not one per kind. Revision 4 had one per kind, on the
  claim that hiding agents could leave the channel join read alone. That claim was false. The chat
  `STREAM.INFO` that a join reads returns sender IDs beside channel names (SPEC §9), and a raw
  presence record carries its agent's channel modes (SPEC §6). Almost every bulk read shows more than
  one kind, as the table below records, so a switch per kind would withdraw nearly the same reads
  each time and multiply the cases to test.
- An existing space has it turned on by its space owner, as an explicit act with a preview, or as
  decision 7 settles for a member's first hide. The preview counts the principals that will be reissued,
  the sessions whose client has not declared scoped discovery and would be stopped, and, counted apart,
  the admitted sessions whose support is unknown because they are offline. It also names what changes
  for everyone at the switch besides hiding: an agent's event posts move to their own rail, a channel
  pattern stops covering other owners' agents' event channels, and history under a pattern is read
  through the trusted history reader. These are administrative counts for the space owner, who reads
  every policy record in the audit trail anyway, and they are the one stated exception to "Projection".
- A `discover` forbid, and a baseline that withholds `discover`, are storable only when the setting is
  on. Before that the write is refused with the reason. So in a space where it is off, a member can
  block messages and cannot hide anything. The owner decided that a member may hide their own agents, so
  a space whose owner never turns it on withholds a decided right. Whether new spaces start with it on,
  and what an existing space does, is decision 7. If the owner chooses that a member's first hide turns
  the setting on, that hide is one composite change: the authority checks that the switch would stop no
  session and that every admitted session that can still reconnect has declared scoped discovery, asleep
  and offline ones included. The unit is the session with its credential, not the principal, because
  one upgraded session says nothing about another. It then commits the switch and the hide together
  or neither. The sweep is then the space's own change, run under the authority's budget, and is not
  charged to the member under rule 7. When either check fails the hide is refused. The member is told
  that hiding is not yet available in this space and that the space owner has been asked, and sees none
  of the space owner's counts. The request appears in the space owner's access state.
- Turning it on reissues every principal in batches, under the authority's own budget. It is reported as
  applied only after every credential that still carried a bulk read is revoked and its connection
  evicted (§15.5), and every consumer those reads left on the broker is removed or shown to deliver to
  no destination a client still holds. Main's presence and registry watches create consumers that
  outlive their connection and that their borrower cannot delete (`provision-permissions.ts:593-617`),
  and §15.5 names only history and handoff consumers. Main evicts at most 256 principals per call under
  an admin credential that lives 60 seconds (`packages/core/src/evict.ts:286`,
  `implementations/auth/src/delivery-admin.ts:19`). A space of thousands needs a sweep that can be
  resumed and a session that renews. That is a prerequisite and part of measurement 4. The same sweep
  serves any other change that reissues many compiled credentials.
- It stays on. This design has no step that turns it off. Going back would put the bulk reads on every
  credential again, move event posts back and reissue the whole space a second time, and it helps
  nobody enforce a hide. A later reversal would be a migration of its own, with its own preview, audit
  and restore checks.

The space owner can read the access state at any time: whether message mediation and scoped discovery
are on, the stored baseline or that none is stored, and what the census admits today. The audit trail
says what changed. This read says what holds now.

**What a hide costs after that.** The registry answers from the new revision, and a hide that touches
only discovery reissues nobody. That is the case for a person on whose sessions the viewer holds no
compiled row the hide changes, a channel the viewer holds no row on, an endpoint the viewer holds no
`call` row on, and an agent the viewer holds no row on. An agent hidden from a viewer that holds a
compiled row on its event channel or payloads is different, and so is a person hidden from a viewer that
holds a compiled row on one of that person's sessions, such as a read of its payloads or a
principal-route pin to it. Those rows go and the viewer is reissued. Ordinary posts under those names
are untouched. A viewer with a concrete grant on that event channel
(`packages/core/src/event-payloads.ts:9-18`) loses the rows that name it and is reissued. A viewer under
the agent's own owner holds no row that names it. Every agent credential on main carries a live read of
`evp.<owner>.*` and eight history reader slots, each of which may create a consumer with that filter on
the payload stream (`provision-permissions.ts:748-758`, `:783`). A person's session carries the same
pattern on the chat rail (`:765-769`). One name cannot be taken out of a pattern, and §15.4 does not let
a deny on one create subject make a broader filter safe. So the switch takes off every credential each
history create row whose filter has a pattern at the channel position or names a channel of event shape,
on every stream that holds channel records. On main those are the chat stream, the plugin channel stream
and the payload stream (`provision-permissions.ts:566-577`, `:748-758`,
`provision-permission-builders.ts:36-47`). Those retained reads move to the trusted history reader,
which serves each of those streams. A row for one ordinary channel by name stays. Main writes it with
wildcards at the sender positions only (`:526`, `:566-575`), and it covers that one channel's records,
none of which is an event. It serves ordinary channel history the reader may read, and decides `read` on
an event record by the agent that published it. A later hide, a retirement or a reused alias then
changes no create row on anyone. A viewer under the hidden agent's own owner is reissued once, with a
deny row on its live read, under the exception in "Hidden and absent at the broker". That keeps the
own-owner pattern only while every principal of that owner that appears later would be allowed to the
viewer, which is rule 2's bound on later members. Where it would not, as when a forbid over `owner`,
`all` or a tag, or a closed baseline, covers agents or sessions not started yet, the viewer's own-owner
pattern on the event rail and on the payload rail is replaced by rows naming each allowed publisher, as
for the principal route's `owner` row. Unlike a pinned `owner` row, such a row names an alias and no
lifecycle, as event subjects do (`packages/core/src/event-payloads.ts:5-7`), so it follows the holder
under the alias fence as "A change of holder" in "Aliases" says: when the alias passes to a publisher
the viewer may not reach, the row comes off before that publisher's activation is confirmed. A successor
the viewer may reach under the same alias is served by the row the viewer already holds, with no
reissue, unless that row would then break the share of rule 7, as "A change of holder" says, and the row
stays through the time the alias is free. That spares a credential already issued a reissue when an
agent retires. A new issuance lists only the publishers that are active and allowed then, so the rows of
retired aliases never pile up on a credential. Before the successor's activation is confirmed, the
authority checks under the alias fence that the viewer may reach the successor through that row. Reissue
is for a row that is missing or must change: a publisher under an alias the list does not name is
reached only after the viewer's credential is issued again, and one that does not fit is left out with
reduced access, as that item says. A `read` forbid on an event channel inside the pattern is lowered the
same way. Main has no trusted reader for the payload stream. It is part of step 4 of the build order and
a prerequisite of the switch. A hide that also removes compiled access does reissue: hiding a channel
from one of its readers removes that reader's subscribe row, and hiding an endpoint from one of its
callers removes that caller's `call` and `describe` rows, under §15.4 and §15.5.

**How a scoped principal reads.**

- The registry answers `agents` and `channels` beside `endpoints` (§13.20), each returning only rows
  the caller may discover, paged the same way. A scoped client holds no presence or registry watch of
  its own.
- An agent reads the roster when it acts, as agents on main already do
  (`provision-permissions.ts:593-598`). There is no live feed for agents: a filtered feed to every
  agent from one registry grows with the square of the space. A live roster for a person's screen is
  a later, separate read that sends changes only.
- The registry answers from its own view of presence, the channel registry and policy. On main it
  caches no mutable answer between calls (`implementations/registry/src/answer.ts`). How it keeps
  that view is for the measurements to settle and is not wire text. The `channels` answer carries the
  counts and the join position that a client reads from chat `STREAM.INFO` today, computed as
  "Listing" in "Aliases" says: one cursor with a position for each stream. Each position is still a
  position in a stream that all channels share, which the threat model names as not hidden.
- The agent baseline on main holds one `describe` row with a wildcard in the endpoint position
  (`packages/core/src/endpoint-grants.ts:350-351`). It is a bulk read of endpoints and is withdrawn at
  the switch with the others. Narrowing it one endpoint at a time would reissue every caller each time
  an endpoint is hidden. A caller reads an endpoint's commands from the registry's `endpoints` answer.
  On main that answer leaves out an endpoint the caller holds no command on (§13.20). In a scoped space
  it lists every endpoint the caller may discover, with no commands where the caller holds none. That
  widens §13.20: which rows appear follows the `discover` decision, and the commands and forms on each
  row stay a view of the recorded ceiling, intersected with the current decision. An endpoint is `[name,
  owner]` (§15.1), while main groups an answer by bare name before it reads instances and declarations
  (`implementations/registry/src/answer.ts:85-118`). The scoped answer filters by `[name, owner]` first,
  so one owner's hidden instances never show through another owner's row in instance IDs, literals or
  paging. The literals and target positions of a form, and the marker for a command too large to
  project, are computed on main from the whole recorded ceiling
  (`packages/core/src/endpoint-coverage.ts:178-235`), which can name an instance or an agent the caller
  may not discover. So the instances and targets the caller may discover are fixed first, and coverage,
  literals and that marker are computed inside that set. A listed form is what the ceiling and the
  policy allow. It is not a promise that a call succeeds, because instance admission can still refuse. A
  caller keeps a `describe` row only beside a `call` row for the same endpoint, as main already issues
  it for a pinned instance.
- The principal route (§13.21) is compiled. It has no versioned form, and the process that serves it is
  the target. Each `owner` and `grant` row a caller holds is narrowed by the decision for that command:
  `message` for a command that acts on its target, visibility for one that only reads. A `grant` row
  names one target and its lifecycle, and a narrowing keeps that pin or leaves the row out. An `owner`
  row spans every principal of the caller's owner that serves the route: the owner's agents, and the
  person's other sessions, which serve it too (`provision-permissions.ts:168-180`). On main only a
  person's own session holds one, or the owner's caller on a static space (§13.21). A person always
  discovers their own agents and themselves, so an `owner` row is never narrowed for a hide. It is
  narrowed only where that person may not `message` some of those targets, in one of two ways. A session
  of a person is decided as `message` to that person, so a rule that keeps a person from messaging
  themselves takes their other sessions out of the row. Where the rules as they stand would allow every
  target that appears later, the `owner` row stays and each forbidden target gets a deny row for its
  actor on each acting command. The deny names the actor and every lifecycle, so it holds across the
  agent's restarts and reissues nobody when another agent restarts. It is taken off under the alias
  fence of §15.5 when the alias is released. Otherwise a wildcard would reach a new agent before any
  rule allowed it. That is so when a forbid covers agents not launched yet, as one written over `owner`,
  `all` or a tag can, when a closed baseline admits the person to agents one by one, and when a rule
  keeps the person from messaging themselves, which covers their later sessions. The `owner` row for the
  acting commands is then replaced by rows that name every allowed target with its lifecycle, the
  person's other sessions among them, each with the `owner` word it had. A row with the `owner` word and
  one target pinned is a new form, which the SPEC text adds. It does not make an owner-only command one
  that a `grant` row can carry. A new target is reached only after the person's credential is issued
  again. Such a row changes when its target's lifecycle or the allowed set changes. A supervised restart
  keeps the lifecycle (§13.21) and changes nothing. A target can become eligible without a policy write,
  through a launch or a new session granted to the person. Neither is refused for this list. Where the
  rows for such a target do not fit a caller's credential, the launch or the grant goes ahead and the
  caller is recorded with reduced access as rule 2 says. What is left out is chosen by rule 2's group
  and not by order, by one rule at every issuance. The issuance keeps each pin the caller's previous
  issuance held whose target is still eligible. Every other eligible target, however and whenever it
  became eligible, goes in together with all the others or not at all, as the third step of rule 2's
  order. Where nobody wrote the change and even the kept pins do not fit, rule 2 leaves out the whole
  acting list. A policy write never does that to make room for itself. It is checked with every kept pin
  in place and refused when they and its rows do not fit, as the owner chose for a protective write
  ("Decided"). The previous issuance is the last one a connection of that caller was accepted under, as
  base §15.4 tells recording apart from acceptance. One that was recorded and never released or accepted
  does not count. It is the only state, so the list one issuance gives depends on the pins accepted
  before it, on what is eligible now and on the room left, and not on the order in which targets became
  eligible since. A target that lapsed and returned between two issuances is still a kept pin. Nothing
  is revoked in that case, so nobody is evicted. A policy write is different. A rule that admits a
  target, or a forbid that turns the wildcard into a list, is checked before it commits like any
  compiled write and is refused when the rows it needs do not fit (rule 2, §15.5). That check sizes the
  credential the write would issue by the rule above, the same one the authority then issues, so taking
  a pinned target out of a list never fails it, and the room it frees goes to the targets the rule then
  adds. A policy write that makes a target eligible is checked with every eligible target that is not a
  kept pin, and it is refused when they do not all fit, so a write can be refused while room for its own
  target is left, when targets left out before are waiting for room. A write with no compiled effect,
  such as a grant on a target already allowed, issues nothing and changes no pin. Any write that causes
  an issuance gets the list the rule above gives, so a forbid that takes one pinned target away also
  brings in the targets left out before, when all of them now fit. Measurement 4 tests the first
  issuance after such a forbid. Taking a pinned target out of a list follows the usual fence. By
  estimate, not yet by measurement, one target costs one row per acting command the `agent` cluster
  admits with `owner`, eleven on main (`packages/core/src/agent-endpoint-schema.ts:786-808`), of about
  268 B signed, so about 16 targets fit at 65,024 B and none at 16,384 B. A person with more agents than
  that cannot store such a forbid at that bound, and the refusal says why. Agents launched after a list
  is full are left out as above. A change to any of these rows reissues its caller, under the size rule.

**Hidden and absent at the broker.** The broker answers too. A publish with no row is refused, and a
publish that a row allows and nobody serves gets "no responders" (§13.21). So on a compiled rail a
hide is lowered by leaving the target out of a list of allowed targets, never as a deny row under a
wildcard. A hidden target and an unused name are then both refused the same way. That is possible
wherever the allowed set can be listed: the principal route's `grant` rows, endpoints reached by
instance and channels granted by name.

Two grants on main are patterns that cover names not in use yet, so they cannot be listed: a `read` or a
`post` granted by a channel pattern (`provision-permissions.ts:526-531`), and the own-owner event
pattern. The principal route's `owner` word is a third pattern, and it never meets a hide, because only
a person holds it and a person always discovers their own agents. A pattern is kept, because a list in
its place would take away the names it covers later, as long as every later target would be allowed
(rule 2). Where a rule covers targets not started yet, the pattern becomes a list, as "What a hide costs
after that" says for the own-owner pattern. A target hidden from a principal inside a pattern
it holds is lowered as a deny row. That principal can tell the hidden name from an unused one by the
broker's refusal, and its credential has a different shape from one with nothing hidden. The content and
the listing of the hidden target stay hidden.

An endpoint reached by a class row is a third case. The class address carries no owner, so one owner's
instances cannot be left out of it. A hide or a `call` forbid that a service owner writes on their own
instances is enforced at those instances' admission, as base §15.4 allows, and the caller keeps its
class row. A class request can still land on such an instance and be refused there. An instance hidden
from the caller refuses `describe` on the class and scatter rails too, before any descriptor is built,
because main answers it for anyone (`packages/core/src/endpoint-serve.ts:625-638`) and a descriptor
names the instance's owner. On a visible instance `describe` is decided by itself: a forbid on one
command leaves it answered while the caller may call another. What the caller can observe is a refusal,
whose reply subject names the answering instance and its epoch (§13.2, §13.3), and never a descriptor.

So the promise of this section holds for a name the viewer holds no row on, and for a target the viewer
reaches by name and never held. A viewer that held a row on a name and loses it to a hide learns that
something changed for that name, as with any grant that is withdrawn. On main a literal `post` grant on
an unused channel name also lets its holder bring the channel into existence by posting
(`provision-permissions.ts:510-531`), so that holder can tell an unused name from a hidden one. The
owner's decision on hiding is about other people's agents. On main the stock grants are the pattern `>`
for reading and for posting (`implementations/cli/src/lib/default-persona.ts:25-26`,
`implementations/auth/src/commands.ts:648-649`), and that pattern covers every agent's event channel on
the chat rail. Left alone, hiding one agent would put a deny row on every other member's agents and
could be refused when one of their credentials is full. A deny row cannot fix that. On the broker a deny
beats every allow on the same subject (§15.4), so a deny over event channels would also cut the reads a
principal is meant to keep, and no wildcard separates an event channel's name from an ordinary name
such as `events.my-team.standup` (`packages/core/src/event-channel.ts:93-103`). So in a scoped space an
agent's event posts leave the chat rail. They are published on a rail of their own that no channel
pattern covers, as its payloads already are (`packages/core/src/event-payloads.ts:9-18`). On that rail a
principal holds what its grants gave it on main and no more: a pattern over its own owner's agents where
its channel grants covered their event channels, and a row for each event channel granted to it by name.
A principal that could read no channel gains nothing. What it loses is other owners' agents' event
channels under a pattern, which then take a grant by name. That is a narrowing at the switch and decision
7 carries it. The decision changes with the rows, as "Where a grant comes from" says for a pattern in a
grant, so no reader or preview allows what the rows leave out. A pattern in a forbid still matches every
channel name, so a stored forbid over `events.ana.>` keeps beating a grant by name on
`events.ana.blue`. After the switch no member holds a pattern over
another member's agents, and hiding an agent from a member who holds no grant by name on its event
channel adds no row to anyone's credential. Ordinary channels stay on the chat rail under their
patterns, and a pattern keeps covering a name of event shape for the ordinary posts under it. A person's
session also keeps the read main gives it of posts by principals under its own
owner to names of event shape (`provision-permissions.ts:765-769`, §13.21). That row is bounded by
sender, so after the switch it carries the ordinary posts of the person's own sessions and agents and
nothing of another owner's. Its retained side is read through the trusted history reader, like any
pattern. The preview of
a hide that falls under one of the three cases says what it does not hide, and decision 2 lists them.

**Projection.** Every answer the server writes is the same whether a hidden entity exists or not.
That covers names, nested references (a presence record's channel modes, a request's holder),
totals, page cursors, existence errors and the before and after of a preview. A count gives a hidden
entity away as surely as its name. So does a note that entries were withheld, when it appears only
if something was. An answer therefore carries no count of hidden entries and no sign that any were
left out. Two answers that differ only in hidden rows are the same bytes. A write that names an ID
the writer may not discover is refused the same way as an ID that does not exist, except for the
space owner's repair operations in step 1 of the decision. A server-directed wake or copy for a
mention of a hidden target is not made. Text a member writes in a post is out of scope.

Scoped discovery withdraws or replaces every read that can return a hidden record. The SPEC text MUST
carry this list with a test per row, and an implementation maps every answer it serves that can carry
a governed entity to a row, to a path under `message` or to a stated disclosure, and serves no unmapped
answer in a scoped space.
Review rounds built the list by reading main, and each round found a read the one before had missed.
Reading will not show it complete. Measurement 8 does that mechanically, for this list, for the paths
under `message` and for the commands of the principal route and the Manager.
The second column is what makes one switch necessary:

| Read on main | Shows | Scoped discovery |
| --- | --- | --- |
| Presence Direct Get, watch create and consumer info (`provision-permissions.ts:598-600`) | Agents, people, and each agent's channels | Registry `agents`, with nested channels projected |
| Registry `STREAM.MSG.GET`, Direct Get, watch create and consumer info (`:609`, `:615-617`) | Channel names and their configuration | Registry `channels` |
| The durable channel-members view, for one channel or a family (`packages/core/src/endpoint-subscriptions.ts:353-371`, `:384-405`) | Channels and their members, offline ones included | Projected: channel keys and member IDs are filtered before groups are built |
| Presence and registry `STREAM.INFO` with a subject filter (`:562`) | Agents, channels | Withdrawn |
| Chat `STREAM.INFO` (`:562`) | Channels and sender IDs | Withdrawn. Counts and the join watermark come with the `channels` answer |
| Event payload `STREAM.INFO` (`:752`) | Every publishing agent | Withdrawn |
| Event channels and payload reads, of agents under the reader's own owner (`:748-768`) or by a concrete grant | Agents | Decided as `read` on that event channel. A hidden agent's event channel is hidden with it. A row that names it is left out. Retained records are read through the trusted history reader from the switch on. Inside the own-owner pattern the live read gets a deny row, and the pattern becomes a list where a rule covers publishers not started yet |
| A channel pattern's cover of event channels on the chat rail (`provision-permissions.ts:526-531`) | Agents | The cover of event posts is withdrawn. The pattern keeps covering the name for ordinary posts. Event posts ride a rail of their own in a scoped space. The own-owner pattern a principal's grants covered and grants by name carry over to it. A pattern in a grant gives nothing on another owner's agent's event channel. A person's session keeps its read of its own owner's ordinary posts under such names on the chat rail |
| Channel membership feed read by the observer and admin profiles (SPEC §8) | Channels, agents | Projected for a governed person, or the profile is not issued |
| The delivery daemon's answer to an agent about its own memberships, at boot and for one channel (`packages/core/src/endpoint-boot-memberships.ts:35-48`) | Channels | Projected before rows return. The daemon ends a membership in a channel hidden from that agent. The agent is not asked to |
| Manager `run-status` and the run list, with a run's journal (`implementations/manager/src/command-dispatch.ts:551-552`, `implementations/runtime/src/run-host.ts:101-147`) | Agents and people: whom a held step asks and who answered it | An identity the caller may not discover is written as the fixed value for an unknown principal, before counts and paging. That the step was answered stays visible |
| Task `STREAM.INFO` for role holders (`:639`) | Who asked | Withdrawn |
| Mention notice, wake and copy for a target that may not read the channel | Agents | A hidden target is treated as an unresolved name |
| Holder list, request status and take notice | Agents | Projected |
| `describe` with a wildcard endpoint (`endpoint-grants.ts:350-351`) | Endpoints | Withdrawn. Registry `endpoints` |
| Manager `ps` and `inspect`, and Manager commands that target an agent (§13.21) | Agents | Projected, and checked against the target. An open attachment is closed when its target is hidden from its holder or its input is forbidden |
| Manager `status`, with its agent count and stop impact (`implementations/manager/src/status-and-models.ts:216-238`) | Agents | Projected: it counts only agents the caller may discover |
| A run's host acting for a run's actor (§14) | Whatever the actor reads | Decided for the actor like any agent |
| Preview, explanation and the refusal record | Any kind | Projected |

The channel join on main reads the chat `STREAM.INFO` for its watermark
(`packages/core/src/endpoint-consumers.ts:447-451`), so a client that predates scoped discovery cannot
join a channel in a space that has the setting on. See "Mixed versions".

Listing a large space is the known hard case. Published guidance puts filtering by a precomputed set
at about 10,000 objects per caller. The registry filters while it pages, from the same decision, and
the cost for a 200-agent and a 2,000-agent roster is to be measured.

### Endpoint calls

A `call` rule selects among the commands that verified instance declarations declare. It is then limited
by its recorded source, as "Where a grant comes from" says for each contributor: a delegated grant by
the action, an admission by `access` on the endpoint. Either is limited by the proved service owner's
authority and by the existing request-form ceiling: rail, route, target mode and instance. So when
service owner Ana admits Bo's agent to a form that exists, the answer is yes although Bo holds no such
call, and Bo's forbid still wins. That is the
recommended answer to decision 10. A rule never creates a request form the ceiling
lacks. A command list selects commands and nothing else: it does not turn a grant pinned to one instance
into a class-wide one. `"*"` and a class-wide command cover later registrations only when the service
owner's authority covers them. Otherwise the authority fences the new registration until the rule is
evaluated for it. A command an instance declares later changes what an existing `"*"` covers, and the
preview of a `"*"` rule says so.

Four limits follow from main and bind the lowering:

- A single-label endpoint such as `manager` is served by instances of several owners. A class-wide
  form on it reaches all of them, so a class-wide rule for a single-label endpoint needs the operator's
  authority and is otherwise refused. Rules for a reverse-DNS endpoint are bounded by its owner's claim
  (§13.2).
- §13.9 has no instance row with an open instance position. "Every instance" lowers to the class rows
  or to one row per registered instance, never to a new row shape.
- A targeted command carries a mode and target tokens. One untargeted row does not cover it. `"*"`
  expands per declared command and mode.
- A registered service has two request rails (§13.2), and a journaled command has a third form, a
  journal submission (`epj`, §13.20). A journal submission has no instance position, and main refuses
  a grant that pins an instance for a journaled command (`packages/core/src/endpoint-handle.ts:292-305`).
  So a rule pinned to one instance is refused for a journaled command and is never widened to the
  class. On a space with a permission system the registry reads a
  recorded ceiling per generation for its listing, while an agent's ordinary request can still ride
  the legacy rail (§13.15, §13.20). A `call` rule is lowered over every form the caller holds, on
  any of the three, and a rule change produces a new listing generation like any other ceiling change.

A new instance of an endpoint that callers already reach through class rows changes no caller's rows.
When the rows of a `call` rule would not fit the caller's credential, the decision is enforced at
instance admission only if a class row the ceiling already holds carries the request there, and only
for a rule the service owner wrote. Otherwise the write is refused under the size rule. A forbid from
the caller's side that does not fit is always refused at the write (rule 5).

A member may forbid their own agents from calling anything. That is the subject side of a forbid and a
change to §15.2, where only the service owner writes `call` rules. Such a forbid needs no service or
operator authority, even for a class-wide form on a single-label endpoint, because it only takes away
the use of a route the agent already holds. Granting that route is what needs the authority above.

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

Credential reissue caused by a policy change is the authority's own act. It runs under the authority's
reissue budget, which is finite and is not counted against the connect rate limits that protect the
exchange from clients (600 per owner per minute by default on main). The budget counts credentials
reissued in a window, per member and per space. Every reissue a write causes counts against the member
the writer acts for, within the writer's reach as well as outside it, so toggling a rule on one's own
agents is bounded too. A write's reissues count at commit, one per affected principal. A retirement or
end of lifecycle counts against a member when one of that member's principals, or the member as a
person, issued the command that ends it. A process exit or crash is a loss nobody requested. The switch
a member's first hide turns on is charged to the space. When a member's count is spent, that member's
further writes that newly allow access are refused, nothing is stored, and the reason names the budget
and the end of the window, with no count or identity. A write accepted before then is charged in full,
and a charge beyond the count carries into the following windows until it is repaid. The space count
only paces batches, so no member's write is refused because of what others spent. Each batch serves the
reissues of the subject's owner's and the space owner's writes first. A principal has at most one queued
reissue, computed against policy when it goes out and replaced by a later change or its own renewal. A
write that only withdraws access, a loss nobody wrote and a change with no compiled effect always
proceed. Revocation and eviction never wait for a batch. A reissue that waits takes effect by the
subject's next scheduled renewal or wake at the latest, which issues against current policy under the
client exchange limit, and the write's answer says the change is committed and by when it takes effect:
the renewal time the authority recorded for the subject's current credential, or its next connect for a
principal that is asleep or offline. A reconnect that follows an eviction for a policy change spends the
reissue budget and no connect bucket, and the authority recognizes it by the eviction it recorded. A
loss no member requested is charged to nobody, and an activation is charged under rule 7: each follows a
write or a lifecycle that the budget or the connect limits already bounded, and a space that accepts
policy writes enforces those limits. The numbers are deployment settings, and a later SPEC revision
gives defaults. The authority reports both limits and the window in the space owner's access state, so a
test can drive one member's writes to the refusal and check that withdrawals still proceed and another
member's write is still accepted. The space owner's switch runs as resumable batches over as many
windows as it needs. How a sweep reads the broker's connection list is part of measurement 4.

## Consistency

Policy has a revision. Every mediator decides on the committed policy and never on a revision older
than the content it is deciding about. The fences of §15.5 order a rule change against credential
release. The same order applies to each mode switch and to each mediator: a change is reported as
applied only after every mediator and every stream or consumer on an affected path has confirmed the
new revision. A mediator that cannot read the policy refuses.

## Aliases

Rules name the permanent `agentUid`. Mediators resolve an alias through the committed link that was live
for the message's own identity, stream incarnation and sequence, so a freed alias taken by another agent
inherits nothing, neither a rule nor a held message. On the direct-message rail compiled rows name
aliases only for patterns that quantify over an owner or a kind, and none names one recipient. The
principal route's `grant` form does name one target and its lifecycle (§13.21), and a deny under an
`owner` row names one actor.

An agent's event channel and its retained payloads are keyed by owner and actor, so two agents that held
one alias in turn share a channel name and a read key (`packages/core/src/event-channel.ts:39-42`,
`:71-73`). Main does not reserve the event prefix either, so an ordinary channel can carry a name of
event shape (`packages/core/src/event-channel.ts:93-103`). One name can therefore carry two forms of
record at once: ordinary posts, and the events of a principal that published under that owner and actor.

**One name, two forms.** A channel name has one policy ID, as base §15.1 gives it, and its rules are
matched against the name. What they give depends on the form of the record. The publisher of an event
record, X in the table, is the principal whose lifecycle published it. For an event post that is always
a managed agent: a person's session that posts under its own name writes an ordinary post, as "Which
record is which" says. For a payload it is an agent, or a person for a payload which that person's
session published, as main allows (`packages/core/src/provision-permissions.ts:748-750`).

| | An ordinary record | An event post published by X | A payload published by X |
| --- | --- | --- | --- |
| A forbid or an exception that covers the name | Applies | Applies | Applies |
| `discover` on the name | Needed to list the name, look it up or join it | Needed, and so is `discover` on X | Needed, and so is `discover` on X |
| What grants `read` | Any grant that covers the name | A grant whose selector resolves to the name by ID or by tag. A pattern that covers the name, for a viewer under X's own owner. The read main gives a person's session over its own owner's agents (§13.21). In a space without scoped discovery, any pattern that covers the name, as on main | A grant whose selector resolves to the name by ID or by tag. Being under X's own owner, as on main (`packages/core/src/event-payloads.ts:9-18`). The admin profile's read of every payload (§13.19), in a space without scoped discovery |
| What grants `post` | Any grant that covers the name | Being X, a managed agent whose `allowPublish` covers the name | Being X, where payload publication is not withheld for X |

A grant whose selector resolves to the name by ID or by tag is what this design calls a grant by name. A
selector over every channel counts as a pattern. A tag selector resolves to concrete names with its
exceptions applied (base §15.1), so it counts as naming them, and a tag grant that reaches another
owner's agent's event channel today still does. A launch pattern bounds a grant by ID or by tag as a
ceiling. By itself it gives nothing on another owner's agent's payloads in any space, and nothing on its
event posts in a scoped space. In a space without scoped discovery it still gives those event posts, as
on main (`packages/core/src/provision-permissions.ts:526`, `:741-747`). Being X names the only principal
that may publish, as its own principal: one session of a person never publishes as another (§13.19). It
never opens a route that X's own ceiling withholds. A grant never carries from one form to the other. In
a scoped space, reading the ordinary posts of `events.ana.blue` under `>` gives nothing on Blue's
events, a `post` grant on the name lets nobody publish as Blue, and the payload read a principal has
under its own owner gives no read of event posts. Hiding X does not hide the name. It takes X's part out
of what that viewer gets, so a viewer who may read only the ordinary side gets the bytes it would get if
nobody held the name. The table is the decision, in a scoped space and in one that is not. The live
rows, the trusted history reader, a preview and an explanation all follow it. The one exception is a
forbid stored before install in a space without scoped discovery, which keeps the enforcement
"Earlier holders" describes, and a preview and an explanation report it that way.

**Which record is which.** On the payload stream every record is an event payload of its publisher. On
the event rail of a scoped space only the principal itself publishes, so the same holds there. The chat
rail is where the two forms mixed before the switch. A record there under a name of event shape,
retained from before the switch, is an agent's event when two things hold: its authenticated sender is
the principal the name carries, and the committed link for the record's position resolves that sender to
a managed agent's lifecycle. The subject carries the sender and not its kind
(`packages/core/src/subject-grammar.ts:97-102`), so the kind comes from the ledger. A post by a person's
session on the chat rail is an ordinary post of that channel, even under the session's own name, and so
is a post by any other sender. A record whose sender cannot be resolved is not served. A managed agent
could also have written an ordinary post under its own name before the switch, and nothing in the record
tells that apart from an event. Such a record is treated as that agent's event, so it is withheld from a
viewer who could read the channel and may not discover the agent. Decision 7 names that loss. The switch
records its position on the chat rail only after every credential that could publish an event there is
fenced. A record after that position is an ordinary post, whoever sent it, and a channel pattern keeps
covering the name for those posts. Ordinary posts and the channel's configuration stay the space
owner's, under the channel's own rules, whoever holds the alias.

**Earlier holders.** A retained event record belongs to the principal whose lifecycle published it,
resolved by the committed link for the record's stream incarnation and sequence, as for a message. A
later holder of the alias inherits none of it. In a scoped space, whenever a record's publisher is not
the present holder of the alias, which includes the time when nobody holds it, the record is read
through the trusted history reader, which applies the table for the record's own publisher. A record
that cannot be attributed is not served there. Main's direct history reads filter by name and not by
permanent ID (`packages/core/src/endpoint-messaging.ts:326-330`). The switch already took those rows for
event channels and payloads off every credential and fenced the consumers they created, so a retirement
or a reused alias changes none. In a space without scoped discovery nothing is hidden, credentials keep
their pattern history rows and the native readers answer by owner and actor as on main. Installing this
design changes no read there, live or retained. A forbid stored under base §15 before install keeps the
enforcement base §15.4 gave it, rail by rail, on every profile and at every renewal, the chat rail and
the payload rail having the separate ceilings "Enforcement" describes, and gains none.
Where it was enforced on the chat rail only and an admin profile still reads every payload, that read
stays until the scoped switch fences it, and the table's rule that a forbid covers every form applies
from then on. Install never reopens a denial and never adds one. Forbids written after install follow
the table and the test below. A `read` forbid is refused there when its selector covers a name of event
shape. Main defines that shape as `events.` followed by a well-formed principal key
(`packages/core/src/event-channel.ts:85-103`). A selector is a set after its exceptions are taken out
("Selectors"), and it covers such a name when that set holds one: a name of that shape by ID, a pattern
that matches some such name and that no exception takes back out, or a tag on one. So `>` except
`events.*.*` covers none and is storable, since every name of event shape has that form. A tag write
that would add to a stored `read` forbid's set any name of event shape it did not hold before, by adding
a tag the forbid selects or removing one its exception selects, is refused the same way. The test is per
name, so it holds for a forbid stored before install that already covers another such name. A tag write
that only takes names out of such a forbid's set is not refused by it and is checked like any other
write. The test is
on the name and not on who holds the alias, so an agent's activation never changes it. A `read` forbid
over a pattern as wide as `>`, with no exception for those names, therefore waits for scoped discovery
too. Such a forbid becomes storable once the space is scoped, because the switch is the step that takes
those rows off.

**Listing.** The name's own `discover` decision comes first, with the controller's exception of step 1
of the decision. A viewer forbidden to discover the name
gets no row, whoever holds it. Otherwise the name is listed when an ordinary channel of that name is
visible on its own terms, or when the principal that holds the alias is visible to the viewer, from that
principal's activation and whether or not it has published. A viewer may see the row and be allowed none
of its records. Retained records of an earlier holder do not list a name by themselves, whether nobody
holds the alias or a principal the viewer may not discover does, so the two cases give the same bytes
and no index over retired aliases is kept. Those records stay readable by name through the trusted
reader for a viewer who may read them. A listed row's counts, its watermark and the position a join or a
backfill starts from are computed over the ordinary records and the present holder's records that viewer
may read. That position is one cursor that the trusted reader issues and that holds a position for each
stream, so positions on two streams are never compared as one number.

**The reader's two conditions.** The reader serves a retained record only when two things both allow it
under the table: the committed policy, and the entitlement of the credential that the viewer's
connection was last accepted under. The authority keeps that entitlement as the policy revision and the
ceiling the credential was issued at, so it takes no room in the credential and needs no record per
publisher. A policy revision holds every input of the decision as it stood, tags, their writers and
lineage included. Evaluating it again gives the answer it gave at issuance and never takes today's
holder or today's tags into it, so a replay cannot make an earlier entitlement wider than it was. Main's
reader already checks two lists, the live one and the one issued with the credential
(`packages/core/src/endpoint-delivery-plane.ts:407-420`). Main writes the issued list at mint and not
when the broker accepts the connection (`packages/core/src/provision-resources.ts:113-117`). Binding it
to acceptance is new work in step 4 of the build order, tested by a read before and after acceptance.

A loss holds from the commit. A gain that changes a live row arrives with the reissue that row causes. A
gain that changes no live row, such as a read of a retired agent's records, reissues nobody under rule 3
of "Enforcement". Where the issuance the viewer's connection was accepted under already allowed the
record, the gain is served at once. A loss between that issuance and now held while it lasted, and its
removal widens nothing past what the broker accepted (§9). Any other such gain is served from the
viewer's next accepted issuance, and until then a preview and an explanation report it as pending. A
launch ceiling alone allows nothing. A credential issued with reduced access under rule 2 lacks the live
row that did not fit and keeps the retained read the rules allow. A live deny row against the alias's
present holder does not decide a retained read, and neither does a native create row. So a viewer who
may discover the old publisher and not the present holder still reads the old records by name, and the
reverse holds too. A copy already queued gets the same answer for each record. Listings, counts and a
join's backfill follow the listing rule above.

**A change of holder.** A grant by ID or by tag on an event channel is a grant on the name, and its live
rows follow the principal that holds the alias. So does a row of a viewer's own-owner list ("What a hide
costs after that"). A new issuance carries such a row only while a principal the viewer may discover
holds the alias, so a free alias and a hidden holder give the same credential. A credential issued
earlier keeps the row through a vacancy, and a credential issued during one gets the row by the reissue
that the successor's activation causes. When a hidden agent's alias passes to an agent the viewer may
discover, the viewer's live rows come back, and they go when the change runs the other way. The retained
reader spares the history rows this, not the live ones. The authority makes that change under the alias
fence of §15.5, and rule 7 under "Enforcement" counts it against the alias's owner and says when a row
that comes back must wait. Only the viewers whose rows change are reissued. For a name granted to a
whole space, a change to a hidden holder still reissues once, under the fence, each member whose live
rows change, and a member whose row is already out is not reissued again. Measurement 4 times that for a
large space. Rules 2 and 7 under "Enforcement" say which of the alias's rows an activation
issues and where they come in the order, and a viewer left without them is recorded with reduced access.

## Change records

- **Audit.** §15.6 already records every tag and rule write with the writer, the time and the record
  before and after, and only the space owner reads it. This design reuses it and adds baseline
  replacement and each mode switch as audited writes, committed atomically with the change. It adds
  no second mutation log.
- **Refusal record.** Separate from audit, as "Direct messages" says, and an owner decision (9).
- **Preview.** A rule write, a tag write, a baseline replacement and a mode switch can each be
  evaluated without storing it. The answer groups the principals that gain or lose access, with a
  bounded sample of each group, and shows which entities a tag selector matches now. It never lists
  every pair.
- **Access state.** The space owner's read of what holds now, described under "Discovery".
- **Explanation.** The authority answers "why can X do this to Y" and "why not" with the rules and
  grants that decided it. A member reads the current rules that cover their own entities this way.

Preview and explanation are read paths, so "Projection" under "Discovery" applies to them. Holding
`access` over Pat is not permission to learn which agents are hidden from Pat. A refused tag edit
names a rule only as confirmed base change 7 allows.

The history is a different matter. A member cannot read the audit trail, so a member can see a rule
that covers their agent and cannot see who wrote it or what it replaced. Whether a member reads the
history of their own entities is an owner decision (12).

## Mixed versions

- **Two gates before a record is storable.** §15.3 enables forbid writes after a census of every
  issuer and authorizer. A process that understands base §15 need not understand `message`,
  `discover`, `role`, `owner`, `all` or `except`, and a process that parses them need not enforce
  them. So the census records two things per process.
  - **Reading.** Every process that reads the policy store, on any path, validates the whole
    vocabulary of the record. An issuer that only mints channel credentials still reads the common
    store, and §15.3 makes it withhold every credential when it meets a record it cannot validate.
    A record that one reader cannot validate would stop that reader's unrelated renewals, so it is
    not storable until every reader can.
  - **Serving.** Every process on a path the record changes serves its meaning: message mediation,
    release to a role holder, outcomes, scoped reads.

  Both checks run at admission, at renewal and at restore. Clients count too where a mode needs
  them: a mode that changes what a holder or a sender's client must do is not switched on because
  every server parses its tokens. Under decision 10's recommendation, both gates cover admission
  invalidations before any admission can be stored. Invalidations count as §15 policy records and
  prevent disabling policy until their rule is removed. Restore preserves the rule and its
  invalidations together.
- **Servers first.** The registry questions, the daemon's mediation and the evaluator ship dormant
  before any client depends on them and before any writer can store a rule. In that release the
  evaluator serves today's access: the stock baseline, and any base §15 rule already stored. It
  writes no policy.
- **Old clients.** A client session declares at credential exchange and at each renewal that it reads
  through scoped discovery. The declaration belongs to that session. It can only reduce what the session
  is offered and never restores a bulk read, and one upgraded session says nothing about a person's
  other sessions. In a space with the setting on, a session that has not declared it gets no credential,
  and the refusal names the update. That refusal comes only after the exchange's proof verifies, so an
  unauthenticated caller learns nothing about the space's setting. The space owner sees the counts
  before turning the setting on, which is where the interruption is chosen (decision 7). A principal
  that is asleep at the switch and wakes on an old client is refused the same way. Base §15.5 says a
  policy change alone must not make a wake refuse. The space owner's explicit switch is an exception to
  that sentence, counted in the preview apart from stopped sessions and put to the owner in decision 7.
  The switch that a member's first hide causes makes no such exception. It waits until no such principal
  is left.
- **Launch edges.** Recording a parent's permanent ID starts dormant, as "A forbid on a launcher"
  says. Installing the release refuses no running child.
- **Running agents.** Reissue follows "Who is reissued" under "Enforcement". Channel and `call` rules
  follow §15.5.

## Build order

Each step is its own pull request. Each new name or SPEC sentence goes to the owner as a draft.

1. Draft SPEC text for the model: selectors, actions, decision, sources of a grant, the baseline and the
   enforcement table, as a follow-up to draft 11280. It adds the change of an alias's holder (§13.1) to
   the events §15.5 fences, which the base text does not name yet. It stays a draft until step 2
   reports.
2. Measurements, before any of that text becomes binding. The first two test whether a mechanism
   exists at all. None of them can settle a question of authority.
   1. **Moving intake.** A deployed bind-only reader with an outstanding pull and a backlog of allowed
      and refused messages; alias reuse during a pause; a daemon outage; a redelivery; the cutover
      with no overlapping capture and no acknowledged record lost outside the stated limits. Pass:
      the old reader accepts every delivered record with the original sender, and no message crosses
      a lifecycle interval. The daemon is stopped before and after its acknowledgement, the intake
      stream is created again under a live sender, and peak storage is read, also at a configured
      outage bound. A reader tries to have stored bytes delivered to a destination it names, and
      fails (rule 6), and so does a consumer created before the cutover. One subject holds originals
      from two lifecycles of which one loses reach, and the allowed copy and its acknowledgement
      state survive. Also latency, daemon load and what an old sender observes.
   2. **Role release.** No holder, a new holder the sender may not reach, a holder that loses reach
      while a request waits, failover, cancel and redelivery, with a holder on an old client and a
      pull still pending on the old shared consumer at the cutover. Pass: one status per request
      under its original identity, no body at an unreachable holder, and no holder left with an
      unchecked read after the switch. A long run of requests no holder may take, followed by one
      that a holder may, is released without stalling.
   3. **Closed baseline with admission.** No rule, an admitted action, a subject-side forbid, a write
      out of scope, a writer that holds `access` on one of their agents and not on another, a writer
      that holds only `tags`, an ended tag writer, the same tag put on one object by two writers of
      whom the rule trusts one, a missing route, and a grant after a narrow baseline, on a space with
      no stored baseline and on one with base §15 rules. Ana, who lost `access` on Blue, writes a rule
      on all her agents except those tagged `paused` while Blue carries that tag, and is refused.
      Bo tries to remove a tag of Ana's that her rule reads, and is refused with no rule ID. Policy
      result and broker result are checked separately. Repeat the two-agent delegation example above
      with the rule retained, then removed during the gap. Only the still-tagged agent regains the
      delegated read in the first run. Neither regains it in the second. Repeat with an independent
      read for one agent: that agent keeps it throughout. Add a matching forbid and the read stops
      even with both sources. Repeat the loss for a required tag's only eligible writer and for one
      agent's owner, checking only the delegations that depend on each.

      For a sole admission, withdraw the author's `access`. A fresh evaluator must deny the action.
      Restore `access` and start another fresh evaluator. Under the recommendation in decision 10,
      the action stays denied until an authorized writer writes the admission again. Under the
      alternative, it is allowed as soon as every cap holds again. When a person leaves and rejoins
      under the same key, their unremoved admission stays ineffective under the recommendation and
      can grant again under the alternative. An unremoved delegation can apply again under either
      reading. A removed one cannot.

      Under the recommendation, withdraw authority over Blue alone and check that Green stays
      covered. Withdraw it over the whole scope and check a later match, including one added by tag:
      the old rule grants nothing. Restart between loss and enforcement and confirm the affected
      paths stay closed. A new authorized write uses the new writer's tag trust. Separately, remove
      and restore the only contributing tag writer's authority while the author keeps theirs. The
      surviving assignment supplies the match again. With an unreadable applicable record, check
      that neither a dependent credential nor a dependent operation is released, even with an
      independent grant.
   4. **Turning scoped discovery on.** Two sessions of one person of which one declared support, a
      sleeping principal and an open bulk connection, in a space large enough to exceed one eviction
      call. Pass: preview counts match, nothing is reported applied before revocation, a failure
      recovers, no consumer created under a withdrawn read still delivers, a principal asleep on an old
      client is counted apart from a stopped session, and the space stays scoped. What a principal keeps
      still arrives after the switch: the history of an ordinary channel it reads under a pattern, an
      event read under its own owner's pattern, an event read granted by name and an agent's own event
      posts. One name is tested on both sides: an ordinary channel of event shape with posts by a
      person's session from before the switch, whose alias a hidden agent then holds. A viewer whose
      only grant is a pattern that covers that name keeps the ordinary history and gets none of the
      agent's events. An old writer in flight at the switch cannot leave an event after the recorded
      position on the chat rail. A read gained with no live row changed, of a retired agent's records,
      stays refused under the old accepted credential and is served under the next. A change of holder
      on a name granted to the whole space is timed. A pinned list that does not fit keeps the previous
      issuance's pins and adds the other eligible targets all together or not at all, a target that
      lapsed and returned between two issuances included, a grant on a target already allowed changes no
      pin, and the first issuance after a forbid that takes a pinned target away brings in the targets
      left out before when all of them now fit. Another member's hide that frees room for such a pin is
      applied with that member's rate exhausted. A hide that frees room for a row left out for size
      which only a third member's admission supports, on a credential whose share for others is full,
      commits and leaves that row out. A successor visible to a viewer only through a third member's
      admission, where the viewer's held row was supported by its own owner before, on a credential
      whose share for others is full, activates with the viewer's held row withdrawn first and a new row
      not issued, and the launch goes ahead. With room in the share, or under the bound, for one of that
      alias's two rows and not both, both are left out and no other row is displaced. A launch that adds
      both acting pins and an exact event read for the new agent, with room for either group and not
      both, issues the acting pins and leaves the event rows out. An activation whose pair is supported
      only by a third member, competing for the room a dropped vacant pair frees with the owner's pair
      left out before, leaves the activation pair out and brings the owner's pair back. A retirement
      that lapses two pattern grants at once, with room for the exact rows that replace either and not
      both, leaves both patterns' rows out, and when one of the two is the acting wildcard, no acting
      pin comes back through the acting list in that issuance. Two retirements while the subject is
      away, with room for either set of replacements and not both, leave both out. A write that lands
      while a loss nobody wrote is pending, with room for either the write's rows or the loss's
      replacements and not both, is refused, and the replacements are issued. A row kept out by
      both a full share and the alias owner's spent rate stays out through an unrelated reissue after
      room opens in the share and comes back at the viewer's scheduled renewal, and a protective write
      that fits only without the kept pins is refused. A viewer issued before an alias fell free keeps
      its row through the vacancy and reaches an allowed successor with no reissue. A viewer that
      renewed during the vacancy holds no row for that alias, and where the row fits and the rate
      allows, the successor's activation reissues it with one, as for any new publisher. A row waiting
      under the rate stays out through an unrelated reissue and through a scheduled renewal that races
      another change of holder. Two cases of a retained read under one credential. Restored: allowed at
      issuance, denied by a later revision and allowed again by a third, it is served at once. Never
      held: one the issuance did not allow waits for the next accepted issuance. The reader's load is
      measured too: every principal reconnects and backfills three channels at 200 and at 2,000 agents,
      and each read must finish inside the client's read timeout. A member close to the rate of rule 7
      writes the first hide in a compatible space. Then a hide that removes a compiled read, with the
      principals reissued counted and not assumed. The size of a credential with no rule is read before
      and after the switch, because it sets the room every rule has, and a credential with no rule is
      already 14,781 B (issue 11670). Whether the switch makes it larger or smaller is not settled by
      estimates. The run is repeated with message mediation off, where a role holder still binds its
      queue.
   5. **Compatibility gates.** An issuer on an unrelated path that understands only base §15, in a
      space where a writer tries to store a `message` forbid. Pass: the write is refused and that
      issuer keeps renewing. Then a child launched before the release whose parent alias has since
      changed hands, on a space with a base §15 rule already stored. Pass: the child keeps renewing,
      and a forbid that would be inherited through that edge is refused until the edge is repaired.
   6. **Registry listing** at 200 and 2,000 agents with sparse visibility and policy changing between
      pages. Two answers that differ only in hidden rows, with none hidden and with one, are compared
      byte for byte, counts, cursors, nested references and errors included. It includes an endpoint
      the caller may discover and not call, a single-label endpoint served by two owners of whom one
      is hidden, a visible endpoint whose ceiling names a hidden target, an agent's own membership
      answer, a run's journal and the membership feed of an observer profile.
   7. **Reference decision against a shared one**, for checks, lists, previews, explanations and the
      compiled and mediated results, with same-tag agents that differ in launcher, tag writer, exact
      grant or call ceiling. It includes a lone `post`, two grants that support only each other, a
      discovery forbid, role entry and a hidden channel behind a wildcard read.
   8. **Inventory census.** A check over main that starts from the builders that issue grants, the
      declared commands and the encoders that write answers, and enumerates every broker grant a profile
      is issued, every field of an answer written by a server component that carries a principal, a
      channel or an endpoint, and every command that makes something arrive at a target. Pass: each one
      maps to a row of the closed list of reads, to a path under `message` or to a limit that decision 2
      names, and one that maps to nothing fails the check. A grant that bears no entity, such as a
      connection's own reply subject, is mapped to "no governed effect" with its reason, and so are the
      CLI's completion of `send --channel=` and `--role=` from locally declared persona values
      (`implementations/cli/src/commands/send.ts:619-649`,
      `implementations/cli/src/lib/personas.ts:143-158`) and the dashboard's browser-launch and
      session-gate answers (`implementations/web/src/web.ts:267-271`, `:581-613`), the presence record's
      native-control field, kept only as a sequence number beside a true declaration flag
      (`packages/core/src/endpoint-presence.ts:779-782`), the saved-session titles the Manager replaces
      when they would show a session ID, a path or the store
      (`implementations/manager/src/harness-sessions.ts:260`), and the named refusal of a credentialed
      connection (`packages/workspace/src/connect.ts:682-696`, `:1118-1128`), which carry no agent,
      channel or endpoint record. The check then stays in the gate, so a later read cannot ship
      unlisted. It starts from the paths round 8 named that the lists do not carry yet: the live message
      taps, the all-owner payload read and the direct-message history of an elevated profile held by a
      governed person; the Manager's `goal-result`, launch results and `run-submission-status`; the
      Manager's `interrupt`, `despawn` and `turn`; liveness probes; the Direct Get of contract
      artifacts; the Manager's persona catalogue, whose answers carry an owner; a privileged caller's
      read of registration records for a scatter call; the notices the Manager sends on cancellation,
      expiry and retry of a turn, and the wakes it sends after its own restart; a connector's read of
      the whole chat frontier at focus and recall; the fetch of a channel's artifacts; the account's
      storage totals; the retention summary the CLI reads, which pairs sender and channel with retained
      counts; the reply to `run-cancel`, whose repeated answer can carry the first caller and the
      present holder; the history create and bind rows of the plugin channel stream; the payload
      stream's limit read before an event payload is published and the loss check in a focus recall,
      both of which read stream state a scoped client no longer holds; the operator, channel-writer and
      channel-purger profiles of a governed person, the remaining user token views and the agent-caller
      and manager-caller profiles, the purger, backup, restore, quiescence-reader, teardown and deployer
      profiles and the run driver's channel seeding; the authority's refusal of a renewal, which names a
      missing ancestor; the read of the delivery lease, which carries its holder; the Manager's refusal
      of `run-answer`, which carries who revoked; the amendments of a run's answer, each of which
      carries who amended it; the prompt desk's answers and late answers, which carry the answerer's
      principal and lifecycle; the Manager's reply to `turn-participate`; the guard's refusal when a
      checkpoint's binding does not match, which carries the recorded caller; the `dm-reader` profile's
      fetch and acknowledgement on its own durable; the principal route's `options`, which reads and
      needs visibility, and `set-option`, which acts and needs `message` though its reply also returns
      the settings; its `steer`, `sent`, `sent-item`, `native-controls`, `native-action-state` and
      `native-action`; the Manager's catalogue of saved harness sessions; the Manager's `turn-pending`,
      which hands a target its pending brief and is a release check for the recorded initiator; the
      Manager's `turn-unconfirmed`, whose answer belongs to the exchange the reporting seat already
      holds; the web dashboard's DM page (`implementations/web/src/web.ts:712-734`), a governed person's
      DM read whose answer and refusal are projected; the owner session's composed transcript
      (`packages/workspace/src/owner-session/live-mesh.ts:700-725`), whose merged view and its reason
      for unread payloads are projected apart from its two reads; the web dashboard's aggregate history
      page (`implementations/web/src/web.ts:687-710`), whose final page is projected for the governed
      person as well as both reads behind it; the rest of its routes, the timeout and error bodies the
      DM and single-channel history routes write themselves (`:729-733`, `:756-760`), the shared error
      answer, which can carry a raw error message (`:876-883`, `:904-907`), the readiness answer, which
      can carry the operator's ID (`:282-287`, `:653-656`), the channel-delete result and refusal
      (`:805-837`), which carries the purge count and whether the registry entry was removed, the feed's
      opening snapshot and live taps (`:498-568`, `:625-652`), the roster, membership and channel lists
      (`:657-686`) and send (`:841-844`), which resolves a DM recipient from the roster; its
      single-channel history page (`:738-763`), whose answer, timeout and refusal are projected; its
      live agent-frame watch (`:543-549`, `:765-782`), whose feed is decided at delivery for each
      viewer, so a viewer that loses the live read stops getting frames while the watch stays up for
      another; its per-agent events page (`:784-797`), which reads the chat and payload rails directly
      and returns a payload status and a grant hint naming the agent's owner; the CLI's merged channel
      and DM history on an elevated profile (`implementations/cli/src/commands/history.ts:448-484`); the
      `transfer-writer` exchange view and profile, which writes one transcript object; the Manager's
      transcript staging through the `transfer-reader` profile and `transcript-receive`, a trusted read
      into that Manager's own staging area that returns a claim and is mapped apart from delivery to a
      launched seat; the Manager's `slots`, `chat-session-open` and `chat-session-retire`, which main
      already refuses in user and open mode; the history reader's read of the oldest retained record and
      a writer's read of the last payload after a lost acknowledgement; and an event writer's own use of
      the chat stream's state, which a scoped client loses at the switch and measurement 4 must cover
      with a writer as well as a joiner. The rules above already say what each must do. One more case
      runs with 3, 4 and 7: a change with compiled and mediated effects that exceeds a credential budget
      or stops halfway. Pass: either nothing is stored, or it is stored, fenced and reported as not
      confirmed, with one audit record and a safe recovery (§15.5, §15.6). The size of a credential was
      measured under Cotal issue 11670 for a managed agent. Memory on the broker was measured there for
      idle clients only. A person's session, which also carries the principal route's `owner` rows,
      memory under subscriptions and traffic, and the acceptance of a rule write at the bound are not
      measured yet.
3. Evaluator serving today's access, with preview and explanation behind their own authorization and
   projection. No writer and no policy write.
4. Mediators and readers, dormant: the daemon's message check and role release, the registry questions
   with projection, the rail for event posts, and the trusted history reader's cover of the payload
   stream and of channel history under a pattern. Main's reader answers at most 200 records with no
   cursor, refuses a caller with no read ACL on record, as a person's session can be, and the history
   readers number eight (`packages/core/src/endpoint-delivery-plane.ts:61`, `:392-420`,
   `packages/core/src/subjects.ts:1043`). This step gives it paged cursors, person sessions and more
   than one worker, and a tail read across several channels in one call with the filtering done in the
   reader, as the dashboard's aggregate page reads today
   (`implementations/web/src/web-read.ts:502-524`).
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
- A refused action tells the sender, without naming the rule. The design reads this as a refused
  message, request or call. A refused tag edit is a management write and follows confirmed base
  change 7, which names a rule only to an editor who may read it.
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
- The size bound of a credential is 65,024 B, enforced on every mint path (was the first question of
  decision 13). To "The recommendation stays 64 KB." the owner answered "ok", 1 Dec 2026, 10:32 UTC,
  relayed on AGTEC-6630.
- A protective write that does not fit is refused with a reason (was question 2 of decision 13). To "A
  blocking rule that doesn't fit: it's refused with a reason, so the writer can narrow it
  (recommended), rather than other access being dropped to make room." the owner answered "ok", 1 Dec
  2026, relayed on AGTEC-6630.
- The reissues several members cause together stay unbounded for now (was question 3 of decision 13).
  To "Several members' rules together forcing one member's agents to reconnect: this has no limit,
  unlike one member's changes. Recommended is to accept that for now." the owner answered "ok", 1 Dec
  2026, relayed on AGTEC-6630.

- A narrowing cuts access at once, like a revocation (16 Dec 2026). The old credential is revoked and
  its connections are evicted and verified before the replacement is released. A pure widening still
  applies at once. Durable backlog is never lost, and live copies and replies in flight during the
  reconnect can be lost. This replaces the earlier choice of about 3 s of overlap with nothing lost. To
  "Simplify the narrowing rule: a narrowing would cut access at once, like a revocation" the owner
  answered "Of course". SPEC §15.5 in PR 11280 carries it.
- Use NATS Server 2.15.3, the latest stable release on 1 Dec 2026, for new DM mediation. To the
  recommendation to target that release for DM mediation and keep the general broker minimum
  unchanged, the owner replied "Yes use the latest".

Settled by the designer, shown to the owner with the SPEC text: a request to a role is written as
`message` on a role, with no second action `ask` (was decision 4).

## Decisions for the owner

The numbers are kept from revision 3. Decisions 4, 5 and 11 moved to "Decided", 8 is part of 7, and
13 was added in revision 5.

1. **`"*"` in a call rule.** A rule that says "every command" also covers commands an endpoint adds
   later, and what it covers changes whenever the endpoint's declared commands change. It also lowers to
   one row per declared command and mode, so it meets the size rule sooner than a short list (issue
   11670). Recommendation: leave `"*"` out of the first release. A command list already meets the
   decision that one rule may cover several commands, and three review lenses advised the cut. If it is
   wanted, allow it with the preview naming what it covers now.
2. **A rule inside a space as a security boundary.** The promise would cover content and the records the
   server writes. It would not cover anonymity, the sender ID on a post in a channel both sides read,
   positions in the streams the space shares, the fact that a name is taken for a target hidden inside a
   pattern its viewer holds (a channel pattern for reading or posting and, between agents of one owner,
   the event pattern), the withdrawal of a grant from a viewer that held one on the hidden name, a
   refusal by one owner's instance of an endpoint that several owners serve under one class address, the
   fact that someone the viewer cannot discover took part in a run the viewer may read, a mention's wake
   at a target on an old client, or contention for the resources one broker account shares. It would not
   match a separate space. It holds only for the read paths in the closed list. Recommendation: yes,
   once every row of that list applies it, with the product saying what is not yet hidden.
3. **Refusal by outcome.** A refused direct message is accepted by the broker and answered a moment
   later. One alternative is an immediate broker refusal, which fits few recipient rows per
   credential (issue 11647) and lets a sender tell a hidden name from an unused one. Another is a
   checked send, where the sender waits for the daemon's answer on every message. Recommendation:
   accept the outcome. The costs are the delay, one daemon carrying every direct message of the
   space, and that a message discarded during an outage produces no outcome.
6. **A forbid on a launcher binds what it launches.** One alternative caps the launched agent's whole
   access by its launcher's, which also removes access others admitted it to. The other inherits
   nothing beyond today's limit on delegated grants, so a restricted agent can launch an unrestricted
   one. Recommendation: forbids only. The costs are lineage that must be recorded and repaired, a
   reissue of the launched agents when a forbid on their launcher changes a compiled row, and a
   forbid write that waits while a launch edge made before the release is unproven.
7. **Where hiding is available, and who pays for it.** Two questions.
   - The owner decided that a member may hide their own agents. Hiding needs scoped discovery, and a
     space whose owner leaves it off withholds that right for good. It also cannot store a `read` forbid
     whose selector covers a name of event shape, a pattern as wide as `>` included ("Aliases"). A space
     that turns it on takes from a person's admin profile its read of every agent's payloads. Is the
     right one of every governed space, or only of spaces whose owner turned the setting on? If of every
     space, a new space starts with scoped discovery on, and in an existing space a member's first hide
     turns it on as soon as no admitted session, live or asleep, would be stopped or refused by it. The
     costs are that a client too old to declare it cannot join a new space at all, and that in an
     existing space every principal reconnects once because of one member's write, while one session on
     an old client, or a size bound not yet switched on (decision 13), keeps every member's hide refused
     until the space owner acts. At the switch an agent's event posts move to a rail of their own, a
     channel pattern stops covering other owners' agents' event channels, which then take a grant by
     name, and history under a pattern is read through the trusted history reader, one component whose
     capacity for a whole space reconnecting is not measured yet (measurement 4). Everything a managed
     agent posted under its own event name before the switch is treated as its events, so a post it
     wrote there as an ordinary message is withheld from a viewer who may not discover it.
     Recommendation: every space, on those terms.
   - In an existing space where old clients are still in use, turning it on stops their sessions,
     counted in the preview, and reissues every credential once. It also refuses the wake of a sleeping
     agent whose client is old, which base §15.5 rules out for a policy change and which this design
     would allow for this one switch when the space owner makes it. How long that takes in a large space
     is not measured. The alternative is to refuse turning it on while any old client is in use.
     Recommendation: let the space owner choose with the counts shown.

   The session's declaration is one new field on the exchange request in either case.
9. **The refusal record.** Should refusals be recorded for the recipient's owner at all? A record
   lets a member see what a rule blocked. It is also a log of who tried to reach whom, and it needs
   storage and a retention limit. Recommendation: record time, sender, target and action, never
   content, readable by the target's controller and the space owner, each shown only the entries
   whose sender and target they may discover, with a retention the deployment must set.
10. **May a controller admit someone else's agent?** In a closed space, may Ana let Bo's agent message
    her agent or call her endpoint by her rule alone, or only inside what Bo already granted his
    agent? The first gives Bo's agent access Bo did not ask for. The second takes two people to open
    one connection. For a compiled action it also puts rows on Bo's agent's credential, which count
    against that credential's size. Recommendation: by her rule alone, as endpoint caller grants work
    on main, with Bo's forbid still winning.

    **If the writer regains authority, does the admission return?** This includes a person readmitted
    under the same key. Recommendation: require an authorized writer to write the admission again,
    as §15.3 says. Restoring someone's ability to manage an object then cannot reopen a past invitation
    by itself. This costs a durable record of the loss and another write. The alternative is to let an
    unremoved admission grant access again when all its current checks pass, as a delegation can.
    That avoids recording the loss for this decision but needs a change to the rewrite clause in §15.3.
12. **A member's view of the history.** A member already sees the current rules on their own agents.
    Should they also read who changed what and when, which today only the space owner reads? History
    reveals past relationships and needs its own retention. The audit trail is one log for the space, so
    a member's view needs its own index. Recommendation: not in the first release, on the advice of two
    review lenses. A member already sees the current rules on their own entities and why a decision came
    out as it did. If it is wanted, give it for records that cover their own entities, projected.
13. **What the size bound costs, and who may spend it.** The bound itself is decided: 65,024 B on every
    mint path ("Decided"). Questions 2 and 3 below are decided too. Question 1 stays open: what the
    switch does with a credential already above the bound. How many compiled rows one credential may
    carry decides how many channel, role and call rules a principal can be under. Issue 11670 measured
    it, with the figures under rule 2 of "Enforcement". The figures for 16,384 B and for the transport
    limit are there for comparison only. A space of 2,000 connected agents at the chosen bound adds
    about 1.2 GiB of broker memory if every credential is full, measured without subscriptions or
    traffic. The owner chose 65,024 B on every mint path, and §13.9 is reworded to say so, with the
    precommit refusal of §15.5 for a write that does not fit. Carrying such a write another way would be
    its own enforcement path with its own cost and is not proposed. A client check of a credential it
    receives accepts up to 65,024 B in every space, since the issuer enforces the lower gate where the
    switch is off, such as the Manager's check of a run's credentials at 16,384 B
    (`implementations/manager/src/remote-authority.ts:134`). A bound is switched on per space after a
    census of the credentials already above it, and no unchanged renewal is refused before that. The
    switch comes first: no policy change that alters a compiled row is storable in a space before its
    bound is on. That goes by effect and not by kind. It covers a rule, a baseline, a tag write that a
    stored rule reads and a mode switch such as scoped discovery. A change whose whole effect is
    mediated needs no bound, and a loss of access nobody wrote is narrowed as rule 2 says with or
    without one. A space created after the release has its bound on from the start. In an existing space
    the bound is the space owner's switch, and a member's first hide waits for it as it waits for old
    clients (decision 7). So no write is ever checked against two bounds, a write that only shrinks a
    credential is never caught above an older gate, and what rule 7 promises a member holds from the
    first such change. Base §15.4 would otherwise check such writes against the deployment's gate under
    §13.9, 16,384 B in the reference deployment, which a person's session, with more rows than an
    agent's, may exceed with no rule at all. The bound also has a price in availability: a loss of
    access that cannot be lowered within it costs the affected principal a whole row, more than the
    rules take, until someone makes room (rule 2). The design issues that reduced credential once the
    loss is confirmed. The alternative is to issue nothing until there is room, which stops that
    principal altogether. The bound has a price for protection too, though most protective writes never
    meet it. A `message` forbid between agents changes nothing on the direct-message rail, which is
    mediated, and a forbid that takes away a row naming its target makes the credential smaller. Only a
    forbid whose whole effect reaches inside a pattern can make one larger, and that whole effect is
    what is sized, as rule 3 under "Enforcement" says. It includes what the forbid hides: where
    `message` was the subject's only basis for seeing the target, the forbid hides the target too, and
    that hide can add a deny row inside the subject's own-owner pattern. A forbid or a hide that makes a
    credential larger, by a deny row or by turning a wildcard into a list, is refused when the result
    would not fit, as base §15.5 requires of any compiled write, and its writer narrows the rule or
    makes room. The alternative would apply it and leave out the whole row being narrowed, so a
    protective write always lands at the cost of reach nobody chose to remove. That would change §15.5
    and is not recommended. Question 2 was this choice, and the owner chose the refusal. What the switch
    does with a credential above the bound is open question 1. Such a credential is large because of its
    own grants, or because of a base §15 rule stored before install in a deployment whose policy gate
    was above the bound, since base §13.9 names 16 KiB only as the reference gate. No rule written after
    install that changes a compiled row is storable before the bound is on. The grants are the channel
    lists its persona or its launch gave it, or an operator's grant. The space owner switches the bound
    on and sees the census, which names each credential above it and every compiled input that makes it
    large, its grants and any such base rule. Whoever set those grants trims them: the agent's owner by
    launching it again with fewer grants, or the space owner for an operator's grant. A rule cannot do
    it, since no policy change that alters a compiled row is storable before the switch, a change to a
    base rule stored before install included. In a deployment whose old gate was above the bound, a base
    rule stored before install can keep many credentials above it, and trimming grants is then not
    enough. Under the recommendation such a space waits until its owner stops those credentials. Where a
    credential cannot be trimmed, the space waits, or its owner stops that credential, which is the
    other answer. The choice is to refuse the switch until that access is narrowed, which is the
    recommendation, or to stop that credential. The chosen bound also sets the share of a credential
    kept for the subject's owner and how often one member's writes may reissue another member's agents
    (rule 7 under "Enforcement"). The space that others can occupy on one credential is bounded for all
    of them together, except that the owner's own change can leave more of it to them than their part,
    since an owner's change is never refused for the share. How often many members together make one
    member's agents reconnect is not. Question 3 was whether the owner accepts that risk or asks to have
    it bounded, and the owner accepted it for now. Measurement 4 reads it.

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
