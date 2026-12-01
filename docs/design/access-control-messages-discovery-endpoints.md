# Access rules for direct messages, discovery, endpoint calls

Status: design draft for the owner's decision. Nothing here is decided until he says so.
Base: draft PR 11280 at 22c02ebeb8 (SPEC §15, "Tags and access rules"). Code citations are at
main 5cd2165efe.

## Why

Draft 11280 gives a space one rule model: a rule says who may (or may not) do an action on which
object, and either side can be named by an exact ID or by tags. It defines four actions: `read` and `post`
on channels, `call` on one pinned endpoint instance, and `launch` on a template. Three kinds of
access that an agent uses every minute have no rule yet:

- **Direct messages.** Any authenticated agent may DM any other agent in the space. Every agent
  credential carries the publish row `inst.*.*.<owner>.<actor>`
  (`packages/core/src/provision-permissions.ts:531`). An operator credential carries the same row
  (`provision-permission-builders.ts:329`).
- **Discovery.** Any agent can list every other agent, every channel and every endpoint. Presence
  is read in bulk with a batched Direct Get of the whole bucket and a watch over all keys
  (`provision-permissions.ts:598-599`). The channel registry is read the same way (`:615`). The
  `STREAM.INFO` row on the chat stream (`:562`) answers a `subjects_filter` query with channel
  names, sender ids and per-subject counts for channels the agent may not read (SPEC §9, the
  paragraph that ends "Hiding the remaining metadata is deferred strict-containment work").
  Every agent may `describe` every endpoint, because the baseline describe row has a wildcard in
  the endpoint position (`packages/core/src/endpoint-grants.ts:344-351`).
- **Ordinary endpoint calls.** §15 `call` names one command on one registered instance. A rule
  cannot say "agents tagged `team:billing` may call every command of the `invoices` endpoint",
  and it cannot cover a second instance of the same endpoint.

The owner asked on 1 Dec 2026 for access control "in the parts where it's missing", naming DMs,
discoverability and regular endpoints, scoped with the tagging system, and designed securely.
This document adds those three actions to §15 and says how each is enforced. It changes no
decided rule of §15: forbids win, the evaluator fails closed, a stored rule is the recorded
decision, reissue is automatic, and option C sets each writer's reach.

## Threat model

The design defends against these actors:

- **A misbehaving agent in the space.** Agents read untrusted text, so any agent may be steered by
  a prompt injection. It holds its own credential and can send any request that credential allows.
  It may try to message, list or call things its owner never meant it to reach.
- **Another member's agents.** In a shared space, members are different people. A member's agents
  must not reach, list or call another member's agents beyond what rules allow.
- **A sender that floods a recipient.** Access rules decide who may send, and a forbid stops a
  sender completely. Rate limits are a separate problem, covered under "Not in this design".

The design does not defend against these:

- **A process with shell access as the same OS user.** It can use that user's credentials
  (issue 6237, draft 11276). That is a custody problem.
- **The broker operator or an admin credential.** DMs are plaintext to them today (SPEC §9).
  End-to-end encryption is a separate programme.
- **An open development space.** It has no authentication, so it has nothing to enforce. §15
  already refuses policy writes there.

## Principles

Every action below follows the same seven rules.

1. **The server decides.** The evaluator computes access from committed records when it releases
   a credential (§15.3). A client never selects an identity, a target ID or a rule.
2. **The broker enforces where it can.** A decision becomes publish and subscribe rows when NATS
   can express it. Otherwise a trusted server-side reader answers the question, and it returns only
   allowed rows. The design never asks a client to discard what it may not see.
3. **A forbid wins, and failure refuses.** An unreadable rule releases no credential (§15.3). A
   result that does not fit the credential budget of §13.9 is refused before the write is stored
   (§15.5). A list is never truncated.
4. **A refusal says no more than the caller could already learn.** For a target the caller may
   not discover, "not allowed" and "no such agent" must look the same. Otherwise the refusal
   tells the caller that a hidden agent exists.
5. **Rules name stable IDs, and rows name aliases.** A rule names an agent by its permanent
   `agentUid` (§15.1). A broker row names the routing alias `owner.actor` of that agent's current
   lifecycle, resolved at mint through the committed active link. An alias is recyclable within
   its owner (SPEC §13.1, "recyclable routing alias"), so the authority has to keep the two in
   step (see "Aliases change").
6. **Nothing changes until a rule exists.** The default grants equal today's rows. An upgrade
   changes no credential, disconnects nobody, and needs no step from the owner.
7. **Readers ship one release before writers.** Every client and authorizer understands the new
   actions and their refusals before any writer can store a rule that uses them, as §15.3 already
   requires for forbids.

## The `message` action

`message` controls direct messages. `who` selects agents or people, and `which` selects agents by
exact `agentUid` or by tags. A grant lets the subject send a DM to the target. A forbid stops it.

**Default.** The default persona holds an independent grant to message every agent in the space.
That reproduces today's `inst.*.*.<me>` row, so a space with no `message` rules works as it does
today. A forbid narrows it. A space owner who wants a closed space writes one forbid ("everyone may
not message anyone"), then grants what should remain.

**Who may write.** Option C applies to the sender side: a member may limit whom their own agents
message. The recipient side needs one addition to §15.2, because protecting an agent is a rule
whose `who` names other people's agents. The proposal: for `message` and `discover`, a member may
write a forbid whose `which` is within their reach, whatever its `who`. A grant whose `which` is in
the writer's reach still adds access only within the caps of §15.3, so the sender's owner must
also hold that access. In plain terms, each side may refuse, and a DM needs both sides to allow
it. The space owner reaches both sides for every agent.

**Broker enforcement.** A DM is a JetStream publish on
`inst.<recipientOwner>.<recipientActor>.<senderOwner>.<senderActor>`
(`packages/core/src/endpoint-messaging.ts:393`). The sender's own slots are already locked by the
broker. The evaluator lowers `message` onto the sender's publish rows:

| Effective access | Rows on the sender's credential |
| --- | --- |
| Anyone (default) | allow `inst.*.*.<me>` |
| Anyone except some agents | allow `inst.*.*.<me>`, deny `inst.<o>.<a>.<me>` per forbidden agent |
| Anyone except some owners | allow `inst.*.*.<me>`, deny `inst.<o>.*.<me>` per forbidden owner |
| Only some agents | allow `inst.<o>.<a>.<me>` per allowed agent |
| Only some owners | allow `inst.<o>.*.<me>` per allowed owner |

An owner token names one person and does not move to another (SPEC §2), so a per-owner row stays
correct across that owner's respawns. A tag selector expands to one row per matching agent, or to
one row per owner when every agent of that owner matches. Issue 11647 measures the bytes per row
and how many rows fit under the 16 KiB policy gate and the callout's `max_payload`. Until those
numbers exist, the design sets no row count. A write whose result does not fit is refused before
it is stored, with a sentence that says so.

**Other paths to the same recipient.** A `message` forbid closes the `inst` subject only. The
other ways a sender reaches an agent are governed by their own actions:

- A post on a channel the recipient reads, including a mention, is governed by `post` on that
  channel.
- A request to the recipient's own endpoints (§13.21, §13.22) is governed by `call`.
- A request to a role the recipient serves goes to the role's queue and not to one agent. It is
  governed by `ask` (below).

The design must say this plainly to the person writing the rule. "Agent X may not message my
agent" does not stop X from posting on a channel my agent reads.

**What the sender sees.** A refused DM returns a refusal that names the target and says the
sender may not message it. It does not name the rule. If the sender may not discover the target,
it gets the same answer as for an unknown name. Issue 11647 measures what `js.publish` returns
today when the broker refuses, so the client can map that to the sentence. A client older than
the reader release reports a failed send. That fails closed and leaks nothing.

## The `discover` action

`discover` controls whether a principal can learn that an object exists and read its public
record. The objects are:

- **Agents.** Discovering an agent means seeing its roster row: name, status, card and the
  endpoints it serves.
- **Channels.** This covers the registry entry, the name, and the counts on the chat stream.
- **Endpoints.** This covers `describe`, the registry's `endpoints` answer (§13.20) and the
  endpoint fields in presence.

**Default.** The default persona holds an independent grant to discover everything in the
space. That matches today, where all of it is readable.

**Implied grants.** Any granted action on an object implies `discover` of that object. An agent
that may read a channel may see it in the list. An agent that may call an endpoint may describe
it. A forbid on `discover` still wins over an implied grant.

**A hidden target is also unreachable.** If `discover` is forbidden on an object, the evaluator
also removes every other action on it for that principal. Otherwise a DM or a call to a hidden
agent would answer differently from one to a name that does not exist, and the difference would
reveal the agent. This is a recommendation for the owner (decision 4).

**Enforcement.** Discovery today rides bulk reads that no broker row can narrow. The batched
Direct Get names the whole bucket on its request subject, and the request body selects the keys.
The design moves discovery to trusted readers for the principals that need it.

- **Agents.** Add a registry question, `agents`, that returns the roster rows the caller may
  discover, paged like `endpoints` (§13.20). A live view uses a presence watch whose filter
  subject the broker pins in the consumer-create subject, the way the `chathist_` rows pin a
  history read to one channel (`provision-permissions.ts`, `channelHistoryRows`). One filter per
  allowed owner keeps the row count small. An agent with a hidden peer under an allowed owner
  gets per-agent filters, or reads through the registry question alone.
- **Channels.** Add a registry question, `channels`, that returns the registry entries the caller
  may discover. The counts the client needs (join watermark, recall drop-marker, list counts) come
  from that answer, and the chat `STREAM.INFO` row is withdrawn.
- **Endpoints.** The baseline `describe` row is narrowed to the endpoints the caller may
  discover. The registry's `endpoints` answer already lists only what the caller holds.

**Who loses the bulk rows.** Withdrawing the bulk rows from every credential would break every
client that predates the readers. The authority withdraws them only from a principal for whom at
least one object is hidden. Everyone else keeps today's rows. So a space without `discover`
forbids sees no change. A space that writes one sees the change only for the agents it hides
something from, and only after the reader release has shipped.

**The rule for the reader.** As §13.20 says for endpoints, a client that gets no answer from the
registry lists nothing. It never rebuilds a roster from another source.

## The `call` action on ordinary endpoints

§15 `call` is `{ call: command, instanceId }`, and its writer must be the proved owner of that
instance. Granting an endpoint with 20 commands that way takes 20 rules, and 20 more for a second
instance. The design adds three forms, so that a person writes one rule for one intent:

| Form | Meaning |
| --- | --- |
| `{ call: command }` | That command on every registered instance of the endpoint named in `which` |
| `{ call: [command, ...] }` | Each listed command on every instance. The list holds 1 to 32 distinct names (the bound is for decision). |
| `{ call: "*" }` | Every command the endpoint's contract declares, on every instance, including commands a later contract adds |

A rule still has one `action`. The list is one action that names several commands, so the rule
is written, shown and removed as one thing. Every listed name must be a command of the registered
contract when the rule is written.

`which` may be `{ kind: "endpoint", id: [name, owner] }` or `{ kind: "endpoint", tags }`. A
third-party endpoint name can be served only under the owner that holds its domain claim, and a
single-label name only with the operator's provisioning authority (§13.2). So "every instance"
reaches only instances served under that name's authority.

**Who may write.** Unchanged from §15.2. A grant needs the proved service owner of the endpoint.
A tag selector in `which` matches only endpoints the writer owns. Any writer may forbid their own
agents from calling anything, because narrowing one's own agents cannot give anything away.

**A new instance.** When an instance registers, the authority reevaluates the rules whose `which`
matches its endpoint and reissues the affected callers. A rule that names one `instanceId` keeps
its §15 meaning.

**Broker enforcement.** These forms lower to the existing caller rows of §13.9. A list lowers
as one `{ call: command }` per name. `{ call: command }`
becomes the class rows `ep.one` and `ep.all` for that command, which reach every serving instance
with one row each, plus the `ep.inst` row with the instance position open. `{ call: "*" }` uses
the wildcard in the command position, which §13.9 allows only when the capability covers every
command of the endpoint. The caller triple stays pinned. A forbid on one instance under a class
grant follows §15.4: the authority omits the class rows or enforces the forbid at instance
admission. The §13.9 envelope and its maximum-capability fixture bound the result. A rule whose
rows do not fit is refused before it is stored.

## The `ask` action on roles

A role is a work queue: `svc.<role>.<senderOwner>.<senderActor>`. Today every agent may send to
every role (`provision-permissions.ts:532`). The design adds the object kind `role`, keyed by the
role name, with the action `ask`. It defaults to a space-wide grant, lowers to publish rows the
same way `message` does, and is written by the space owner or by a member for their own agents.
Holding a role, the serving side, stays a launch capability as it is today. Without `ask`, a
`message` forbid leaves the role queues of a protected agent open, and the person writing the
forbid would not know that.

## Aliases change

Rules name `agentUid`, and rows name `owner.actor`. Three events move an alias:

- **A target agent gets a new lifecycle** under a new alias, through an authorized link. Before
  the new lifecycle can receive anything, the authority reevaluates every rule that names that
  `agentUid` and reissues the affected senders. This hooks into the same link step that §15.1
  already requires ("only through an authorized link under §13.1").
- **A target retires and its alias is freed.** A later agent of the same owner may take the name.
  Rows that allowed messages to the old alias would reach the new agent. Before the alias is freed,
  the authority reissues every credential whose rows name that exact alias. The retirement
  frontier that already runs before an alias is freed (SPEC §8, DM consumer table) is the place to
  do it.
- **A forbidden sender respawns.** Its new lifecycle gets a fresh credential from the evaluator,
  so its rows are right from the first mint.

If either reissue cannot be confirmed, the authority keeps the alias reserved and says why, as
§15.5 does for an unconfirmed change.

## Mixed versions

- **Old clients.** A client that predates the reader release sees a broker refusal as a failed
  send or call, and an empty registry answer as an error. Both fail closed. It never sees more
  than its credential allows, because the credential is the boundary.
- **Old authorities.** The forbid-write marker of §15.3 already blocks forbids until every issuer
  and authorizer understands them. `message`, `discover`, `ask` and the new `call` forms join the
  same census. A reader accepts a new action only once its target kind and access paths are
  specified (§15.1), and it fails closed on a record it does not know (§15.3).
- **Running agents.** Adding a rule reissues only principals whose access changes (§15.5). The
  overlap the owner accepted for tag and rule changes applies here too. A revoke still cuts first.

## Build order

Each step is its own pull request, and each new name or SPEC sentence goes to the owner as a
draft.

1. SPEC text for `message`, `discover`, `ask` and the two `call` forms, added to §15 in draft
   11280 before he approves it. He approves §15 once.
2. Measurements: issue 11647 (DM row sizes and the sender's view of a refusal). Next, the cost of
   the `agents` and `channels` registry questions for a 200-agent roster.
3. Readers: clients map a refused DM, call or ask to the refusal sentence. Clients use the
   registry `agents` and `channels` questions when the registry answers. Authorizers recognize
   the new actions and refuse records they cannot read.
4. The registry questions `agents` and `channels`.
5. The evaluator lowers `message`, `ask` and `call` to rows, and `discover` to row withdrawal.
   Alias reissue hooks into link and retirement.
6. Writers, behind the same forbid-write marker as §15.
7. Cloud: one place to see and change who may message, see and call what, including tags.

## Decided

The owner answered these on 1 Dec 2026.

- **Default (was item 1).** Stock is open: everyone may message, see and ask everyone until a rule
  says otherwise. The mechanism stays generic. A deployment that wants new spaces closed, as Cloud
  might, seeds the space with a forbid when it creates it and then grants. Whether Cloud does
  that is open on the Cloud side and changes nothing in stock.
- **Recipient-side rules (was item 2).** Yes. A member may forbid other people's agents from
  messaging or seeing the member's own agents. Each side may refuse.
- **Refusal (was item 3).** Yes. A refused DM, call or ask tells the sender it was refused. It does
  not name the rule.
- **Hidden means unreachable (was item 4).** Yes. A `discover` forbid also removes every other
  action on that object, and the caller gets the answer it would get for an unknown name.
- **Open spaces (was item 7).** Yes. An open development space has no authentication, so it stays
  without access control, and `cotal up` says so.

## Decisions for the owner

Each item keeps its original number and carries the recommendation the design builds on until he
answers.

5. **Endpoint call forms.** One rule may name one command, a list of commands, or every command
   of an endpoint, on every instance, with tag selectors for endpoints the writer owns. He asked
   on 1 Dec for one rule to cover more than one command; the list form is the answer proposed.
   Recommendation: yes.
6. **Roles.** Add `ask` on roles, so a DM forbid cannot be bypassed through a role queue.
   Recommendation: yes.

## Not in this design

- **Per-agent rate limits.** Today only coarse NATS account limits apply (docs/security.mdx). A
  rate limit is a quota, which is different from a permission. It needs its own design and a
  measurement of what the broker can enforce per user.
- **End-to-end encryption and signed envelopes.** SPEC §11 reserves signed envelopes. This is a
  separate programme.
- **Moderated channel membership.** This is on the roadmap ("Sessions with a moderator").
- **Chat stream metadata for principals with nothing hidden.** They keep the chat `STREAM.INFO`
  row. Full containment for everyone needs the channel-major stream model on the roadmap.
