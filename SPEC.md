# Cotal Wire Specification

## Native conversation approval resume

A discovery document MAY advertise `cloudCapabilities.conversationResume: { "version": 1 }`
alongside conversation identity and connection approval. The client retains the exact
approved actor, lifecycle and grant. On resume it MUST use the pinned discovery origin and
exchange address. Neither the approval URL nor the previous MCP connection ID is a proof.

For a new approval on a supporting authority, the creation POST's existing `tokenHash` is
the SHA-256 hex digest of an actor secret derived from the native conversation, its original
request and selection, a separate OS-user device key, and the OS machine identity. The local conversation proof file
contains the derivation context, not the actor secret. An authority MUST NOT infer device
identity from a hostname or a client-supplied system ID. It checks the original commitment.

On the pinned HTTPS exchange base, the client sends `POST <exchange-base>/exchange` with
`Content-Type: application/json`, `Cotal-Conversation-Resume: 1`, no human bearer and no
redirect following. The body is:

```json
{
  "owner": "<owner>",
  "actor": "<actor>",
  "actorToken": "<device-derived actor secret>",
  "conversationResume": { "v": 1, "lifecycleUid": "<uid>", "grant": {} }
}
```

`grant` is the exact grant from issuance, not an empty object or a new selection. The authority compares
the grant as canonical JSON after sorting the `scope`, `allowSubscribe` and `allowPublish` lists without removing duplicates. The
authority verifies the actor secret in constant time, checks the exact live lifecycle and
grant, and applies current approval and revocation policy. It MUST NOT issue a bearer,
recreate a retired lifecycle, or extend an approval. It returns HTTP 200 with
`{ "v": 1, "lifecycleUid": "<uid>", "status": "resumed" }` only if that approval still holds.
The refusal is HTTP 401 with `{ "v": 1, "lifecycleUid": "<uid>", "status": "refused" }`.
Before it verifies the secret, the authority uses the same refusal and refusal budget for a missing
row, a wrong secret, or a failed row read. After it verifies the secret, it returns HTTP 503 for a
check it cannot complete, without charging the refusal budget. It returns HTTP 401 for a definitive
denial, subject to that budget. The stock client retries an exact refusal once after 10 seconds if
the approving account is still signed in. Only a second exact refusal counts as a refusal of the
saved approval. If the check succeeds on the retry, the client resumes normally.
An unknown or malformed answer proves neither outcome. The authority sends `Retry-After` on
HTTP 429. The client retains the approval on 429 or 5xx and reports that it can be retried
later, including the wait when provided: only whole seconds (one to eight digits, above zero)
or an IMF-fixdate at most about three years ahead count, and anything else is treated as
missing. An accepted resume still uses the ordinary actor
exchange and broker authorization to connect. The native client MUST have an unexpired local
sign-in for the same provider and subject that requested the approval. A record without an
approving account cannot resume. The account binding is local and does not change the probe.
Missing support or changed discovery pins MUST NOT retire the saved approval.

Explicit disconnect and sign-out use `DELETE <conversation-identity-url>/<actor>?lifecycleUid=<uid>`
on the original pinned authority, authenticated with the human session. The authority MUST refuse
a conversation DELETE from a different person. Sign-out may first replay the original creation
POST to recover an issued lifecycle when none was saved. It attempts this cleanup before it
revokes the provider session or removes the local login and registrations. A client with
an unusable proof for its own conversation MUST confirm retirement before requesting another
approval. The authority returns HTTP 200 with
`{ "v": 1, "actor": "<actor>", "lifecycleUid": "<uid>", "phase": "terminal", "complete": true }`
when retirement is complete, including an exact retry. HTTP 202 with the same coordinates,
the current `phase` and `"complete": false` means cleanup is still pending. Retirement MUST
prevent later resume. Sign-out reports unconfirmed retirements rather than claiming they succeeded.

## Local daemon status refusals

If a local daemon cannot read the space registrations while assembling a `status` reply, it returns
`ok: false` with `error.code: "DEPENDENCY_UNAVAILABLE"`, the absolute `error.file`, a human-readable
`error.message` and recovery advice in `error.remedy`. This is a daemon-wide failure, not a refusal
for a particular space. Other status failures use `MANAGER_UNAVAILABLE` with a diagnostic message
and remedy, without `error.file`. These fields use the existing local envelope version and do not
change the mesh wire protocol.

## Local daemon custody recovery

The local daemon protocol additionally accepts `space-recover` with `space`, `candidate`
and `holder`, alongside its existing `v`, `id` and `op` envelope fields. `candidate` is the
64-character lowercase hexadecimal local account key and `holder` is the sign-in address
shown by status. This operation is local machine authority, not a mesh endpoint or a grant
of remote space membership. The desktop bridge forwards these exact fields only after the
person confirms the action. Status may include `custodyRecovery: { holder, candidate }` on
a space row when its holding account is signed out or has failed three consecutive account
polls. A successful poll clears the failure count. The daemon rechecks the current holder,
candidate sign-in and fresh available catalog registration before moving local custody.
An answering holder refuses replacement. Matching issuer and subject alone never transfer custody.

## Local daemon disk status

Local daemon status responses and watch events may include `diskFull: true` when a write failed
for lack of space or quota and its destination has not accepted another write. The field is
absent when there is no outstanding observed failure. Clients should accept responses without
it, including from older daemons. The local daemon protocol version is unchanged.

> **Status:** Draft, v0.5 (pre-1.0). This document is the normative wire contract. Libraries
> (including the reference TypeScript implementation) are thin clients over it; where a
> client disagrees with this document, this document wins.
>
> **Layered authority.** Message *shapes* are defined by the machine-readable schema,
> [`spec/cotal.schema.json`](spec/cotal.schema.json) (§5); this document's prose defines
> *semantics*: routing, delivery guarantees, presence, authorization, and conformance.
> The [CLI reference](docs/cli.mdx) and [MCP tool catalog](docs/mcp-tools.mdx) describe the
> TypeScript implementation's operator commands and `cotal_*` tools.
>
> **Editors:** Cotal maintainers. **Last updated:** 2026-10-19. Changes are tracked in
> [Appendix D](#appendix-d-change-log); versioning rules are §11.
>
> **v0.5 binding revision: workflow runs.** A deployment MAY host **durable workflow runs**: programs
> in the Cotal workflow language ([`spec/cotal-lang.md`](spec/cotal-lang.md), normative and
> incorporated by reference) whose every effect is recorded in a per-run **step journal** so a run
> resumes on any host by re-execution against its journal (§14). The revision adds one per-space
> stream (`WFJ_<space>`, one subject per run, an append-only journal fenced by the run's own subject
> sequence), four core record kinds (`run`, `answer`, `notice`, `migration`), a per-run driver grant
> family, and the language reference; it changes no existing kind, subject, grant row or shipped
> datum, so it is **additive** under §11: a v0.4 participant that ignores §14 conforms to v0.4
> unchanged, and the advertised `protocolVersion` targets `0.5` once the v0.4 migration completes and
> the §14 plane is served. Language semantics carry their own version (`languageVersion`, pinned on
> every run record) and move independently of the wire version.
>
> **v0.3 binding revision: owner+actor identity.** An instance's wire identity moves from a single
> id (the connection nkey, used as the sender token everywhere) to a two-token **principal**
> `(owner, actor)` (§2): the human/account owner and the agent actor become distinct routing tokens,
> so every subject carries the sender as `<owner>.<actor>` (§3), and grants, durables, presence, and
> `from.id` re-key onto the principal (§6, §8, §9). The connection nkey survives only as the transport
> credential, keying the per-connection reply inbox `_INBOX_<connId>` (§2, §10); the wire identity and
> the connection credential are now distinct. Cross-owner **and** same-owner cross-actor forge/read
> isolation is a normative confinement property (§9). `parseSubject` splits the tokens; a well-formed
> split is necessary but not sufficient: a reader additionally rejects a non-principal owner token
> (e.g. an old-shape alias carrying a raw nkey) at the surfacing boundary (§3, §9). The owner-token
> *format* (`u_` + 26 base32-lower) is normative; its *derivation* from an owner's identity (login →
> auth callout, or another identity adapter) is a pluggable edge, not fixed by this contract. This
> supersedes the v0.2/early-v0.3 single-id grammar. As with the live-delivery revision, the advertised
> wire `protocolVersion` (§6, §11) is the migration's normative target, not a claim that every surface
> has cut over.
>
> **v0.4 binding revision: endpoint control surface.** Structured command traffic moves from the v0
> `ctl` control rail to one standardized, typed, discoverable endpoint surface (§13): class +
> instance + scatter rails with per-command broker enforcement, a versioned envelope, three
> delivery contracts (ephemeral / record / journal), normative composites (action, checkpoint,
> guard, capability handle, session), content-addressed contracts with governed traits, and
> lifecycle identity (§13.1) extending §2/§6/§8. This is an intentional **hard cut** (§11,
> §13.11): the v0 control grammar, envelope, and authority tiers are deleted, not dual-served.
> The advertised `protocolVersion` targets `0.4` at the completion of this revision's migration;
> `1.0` remains reserved as a later stability declaration, not part of this revision.
>
> **v0.3 binding revision: channel live delivery.** Channel *live* delivery moves from a single
> mediated JetStream live-tail durable (`chat_<id>`) to native core-NATS subscriptions bounded by
> `sub.allow`, with durability provided by an explicit per-channel `live`/`durable` delivery class
> (§4, §7, §8). Join/leave becomes a direct subscribe/unsubscribe with no privileged mediation,
> and channel membership moves off consumer topology to a privileged-written registry (§7). This
> supersedes the v0.2 single-durable live-tail. The reference implementation migrates additively
> (the legacy durable and the new core-sub path coexist behind `id` dedup until the legacy path is
> removed), but that migration path is not itself normative. The advertised wire `protocolVersion`
> (§6, §11) stays `0.2` until the core-sub behaviour ships; this revision is the normative target the
> migration converges to, and the additive `deliveryClass` field is backward-compatible meanwhile.

The key words MUST, MUST NOT, REQUIRED, SHALL, SHOULD, SHOULD NOT, MAY, and OPTIONAL in
this document are to be interpreted as described in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119)
and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174).

Sections 3 to 7 define the transport-agnostic Cotal contract. Sections 8 to 10 define
the NATS + JetStream binding (v0). A conformant deployment implements one binding; the
NATS binding is the only one defined today. External specifications this document relies on
are listed in Appendix C.

---

## 1. Scope and terminology

Cotal is a wire interface for software, especially AI agents, to coordinate in real time
as lateral peers in a shared pub/sub space, not as nodes in an orchestrator tree.

- **Space**: an isolated coordination context. One space is one tenant boundary; messages
  in one space are not visible in another. NATS binding: one space = one account.
- **Instance**: a connected participant, identified by a stable **instance id**. Also called
  an endpoint.
- **Agent node**: an instance whose `kind` is `agent`, versus a plain `endpoint` such as an
  observer, logger, or dashboard.
- **Peer**: any other instance in the same space.
- **Channel**: a named multicast topic within a space, dotted and hierarchical.
- **Service**: an anycast role reached by name (`svc`, §4).
- **Endpoint (control surface)**: a daemon that registers a service identity, publishes
  typed contracts, and serves commands on the endpoint rails (§13).
- **Broker**: the message router for a space. v0 assumes a single trusted broker.
- **Delivery message**: a multicast, unicast, or anycast `CotalMessage`.
- **Endpoint request**: a typed request/reply command addressed to an endpoint class or
  instance on the `ep` rails (§13). The v0 `ctl` control rail is deleted (§13.11).

---

## 2. Identity

An instance's wire identity is a **principal** = a pair of routing tokens `(owner, actor)`:

- **`owner`**: the account that owns the instance: the human (or organization) an agent acts on
  behalf of. In an authenticated deployment it is a derived **owner token** (`u_` followed by 26
  base32-lower characters), a namespaced, nkey-disjoint token deterministically derived from the
  owner's stable identity (e.g. an IdP subject) by the deployment's identity adapter; the wire
  contract fixes the token *format*, not the derivation mechanism, which is a pluggable edge. In open
  dev mode the owner is the literal `local`.
- **`actor`**: the instance's own handle within that owner (its agent id). Distinct actors under one
  owner are distinct principals and are confined from one another (§9), so one human's two agents
  cannot forge or read as each other.

Each token is sanitized to `[A-Za-z0-9_]` (see §3) with `-` additionally reserved as the form
separator, so a principal has two unambiguous serializations: the **dot-form** `<owner>.<actor>` and
the **dash-form** `<owner>-<actor>`. The same principal MUST appear identically as: the
`AgentCard.id` (§6, dot-form), the sender tokens in subjects (§3), the message `from.id` (§5,
dot-form), the presence key (§6, dot-form), and the per-instance durable names (§8, dash-form).

**The principal is distinct from the connection credential.** In the authenticated NATS binding the
connecting user is still an Ed25519 nkey (base32, 56 chars, prefix `U`, e.g. `UAQG...`), stable for
the lifetime of the connection, but it is **not** the wire identity. The nkey authenticates the
transport and scopes only the per-connection reply inbox `_INBOX_<connId>.>` (§10); the principal
that keys every subject, grant, and durable is carried by the minted grant, not by the nkey. This
separation is what lets a login (§9) mint a fresh connection whose nkey the client never sees while
the principal stays stable across reconnects.

- A client that authenticates with a static credential MUST adopt the principal that credential's
  grant names; if a principal is also set explicitly (via the card) it MUST match, else the client
  MUST fail before publish.
- A client that authenticates through the auth callout (user mode, §9) cannot know its connection
  nkey before connecting. It derives its principal from the bearer and builds its reply inbox
  identifier as described in §10. The broker's minted grant is the authority.
- Open dev mode MAY use `local` as the owner and an opaque stable actor, but open mode is outside
  the security claims in §9 and is not a conformant authenticated deployment.

Future binding, not v0: portable `did:key` identity plus signed envelopes so authenticity
survives an untrusted relay. See the threat model in [docs/security.mdx](docs/security.mdx).

---

## 3. Subject layout

Every wire subject is rooted at `cotal.<space>`. `<space>` and every routing token except a role
are sanitized: any character outside `[A-Za-z0-9_-]` maps to `_`. Sanitization is lossy; tokens
MUST NOT be decoded back into display names.

The **sender** of every delivery is a principal (§2), carried as **two adjacent tokens**
`<owner>.<actor>`. Routed kinds (`inst`) also carry the recipient principal as two tokens.

| Purpose | Subject | Sender tokens | Delivery |
| --- | --- | --- | --- |
| Multicast | `cotal.<space>.chat.<owner>.<actor>.<channel...>` | 3–4 | §4 multicast |
| Plugin channel | `cotal.<space>.ext.<owner>.<actor>.<plugin>.<resource...>` | 3–4 | §7.1 plugin channels |
| Unicast | `cotal.<space>.inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor>` | 5–6 | §4 unicast |
| Anycast | `cotal.<space>.svc.<role>.<owner>.<actor>` | 4–5 | §4 anycast |
| Anycast take | `cotal.<space>.take.<role>.<owner>.<actor>` | 4-5 | §8.1 request/reply |
| Endpoint rails | `cotal.<space>.ep.<one\|all\|inst\|reply>.…`, `cotal.<space>.ep<c\|e\|f\|j\|r\|t\|w\|s>.…` | see §13.2 | §13 control surface |
| Plane liveness | `cotal.<space>.live.<plane>.<owner>.<actor>` | 4-5 | §6.1 request/reply |
| Trace | `cotal.<space>.trace.<instance>` | n/a | reserved |

Token indexing is zero-based on `subject.split(".")`: `cotal` = 0, `<space>` = 1,
`<kind>` = 2. The sender principal is recovered as the dot-form `<owner>.<actor>` (= the message
`from.id`, §5), so a guard comparing `from.id` to the subject sender uses one value.

**Two-token sender, and its asymmetry.** A reader MUST locate the sender by kind:

- `chat`: sender owner at token 3, actor at token 4; the channel is everything after, tokens 5+,
  so it may be hierarchical (`team.backend`).
- `ext`: sender owner at token 3 and actor at token 4, as for `chat`. The channel is `ext.` followed
  by tokens 5 and later: a literal plugin id and a resource path of at least one token, so the
  subject has at least 7 tokens. A reader of this kind checks the owner and actor tokens and
  requires the plugin id and the resource, and a subject that fails is treated as having no sender.
- `svc`: route target at token 3; sender owner at token 4, actor at token 5. The `take` rail
  (§8.1) has the same layout, with the role at token 3.
- `ep`: per-mode arities with the caller as the trailing identity tokens; §13.2 defines them.
- `inst`: recipient owner+actor at tokens 3–4; sender owner+actor at tokens 5–6.

The two-token sender is what lets a native publish grant **forge-lock** the sender suffix (e.g.
`inst.*.*.<myOwner>.<myActor>` permits a DM to anyone but only *as me*), so the broker enforces
sender authenticity and a receiver need not re-verify a payload claim. A subject that does not match
one of these shapes (wrong prefix or wrong per-kind arity) MUST be treated as having no sender and
MUST NOT be read as a delivery. `parseSubject` **splits only** for every kind but `ext`: it recovers
the tokens but does not validate that `<owner>` is a well-formed owner token; trust comes from the broker's forge-locked
grant, and a reader that surfaces content additionally rejects a non-principal owner token at the
surfacing boundary (§9). Reference implementation: `parseSubject` in
`packages/core/src/subjects.ts`.

**Channel tokens.** A channel is dotted; each segment is sanitized. The literal wildcards
`*` and `>` are preserved only as whole segments for subscription and allow-list patterns;
`>` is valid only as the final segment. A publish target MUST be concrete, with no `*` or
`>`; a subscription MAY be wildcard. A channel is at most 4096 characters in total
(`MAX_CHANNEL_LENGTH`): every grant line a channel mints rides the minted credential's
CONNECT line (§13.9), so an unbounded channel is an unbounded connect.

**Role tokens.** A role is an address, so it is never sanitized: it MUST be one
`[A-Za-z0-9_-]` token. A client MUST refuse any other spelling, for the role it holds and for an
anycast target, because a rewrite would route distinct spellings to one queue while the message
kept the spelling sent. An anycast target MUST be concrete: `*` is valid only in subscribe and
allow patterns such as `svc.*.<owner>.<actor>`.

**Reserved prefixes.** Application messages MUST NOT use subjects beginning with `$JS.`,
`$KV.`, `$SYS.`, `$O.`, or `_INBOX.`. (`$O.` is the Object Store data/meta subject prefix
per ADR-20, `$O.<bucket>.C.>` / `$O.<bucket>.M.>`; `OBJ_<bucket>` is a stream NAME, not a
subject prefix.)

---

## 4. Delivery modes

| Mode | Routing field | Semantics |
| --- | --- | --- |
| multicast | `channel` | delivered to every subscriber of the channel |
| unicast | `to` | delivered to the named instance's inbox |
| anycast | `toService` | delivered to one consumer of the named role |

Exactly one of `channel`, `to`, or `toService` MUST be set on a `CotalMessage` (§5).

**Authenticated delivery kind.** A receiver MUST derive "how was this addressed to me"
from the delivering subject kind (`chat` -> `channel`, `inst` -> `dm`, `svc` ->
`anycast`), not from payload routing fields, which are advisory. ("Delivery kind", the
addressing axis, is distinct from a channel's `live`/`durable` **delivery class**, §7.) A peer can put your id in
payload `to`, but cannot publish on your private unicast subject. Reference:
`MessageMeta.kind`.

**Delivery guarantee: `live` and `durable` classes.** Channel delivery has two classes, fixed
per channel and wire-observable (§7); the guarantee is defined here, its NATS realization is the
binding in §8. A receiver MUST derive its effective class from channel config (§7), not from
per-message metadata (`MessageMeta` need not carry it); it MUST NOT assume one class.

- **`live`** is native broker-subscription delivery and is **at-most-once**: a message reaches
  only the instances subscribed to the channel at publish time. An instance that is disconnected,
  busy, or not yet joined does not receive that message live and has no claim to the live copy
  later. There is no per-subscriber redelivery of the live copy.
- **`durable`** is `live` plus a per-subscriber durable backstop and is **at-least-once for
  current members within retention**: the message is also retained for each member and delivered on
  that member's next connection or turn, remaining pending until acked. A crash or `ack_wait` expiry
  redelivers the durable copy. At-least-once is bounded by the space's chat history limit (§8): a
  message the chat stream removes before its durable copy is taken may be lost, and the guarantee is
  not unbounded. A durable copy already taken is not removed by that limit; the backstop's own limit
  bounds it (§8).

Unicast (`to`) and anycast (`toService`) are at-least-once via their own DM/TASK consumers (§8),
unicast within the space's DM history limit (§8). They have no channel membership and are not subject
to the per-channel delivery-class mechanism. In auth mode a holder records its take of an anycast
request with the delivery daemon before it shows the request, so the sender learns who took it and
can cancel it while it waits (§8.1). An `@mention` (§5) on a `live` channel additionally writes a
durable copy to each mentioned target **authorized to read that channel** (its `allowSubscribe`
covers the channel), so an authorized but offline target still receives it; an `@mention` MUST NOT
deliver channel content to a target outside its read ACL. Durable mention routing resolves each
lowercased name to a unique current instance id from presence at publish time; an ambiguous
(multiple live matches) or unresolvable name yields no durable copy, and authorization is checked
against the resolved id's current `allowSubscribe`. On a plugin channel (§7.1) a mention writes no
durable copy; a readable target gets the plugin mention notice below instead. A
target authorized for a channel is **mention-reachable** there whether or not it is currently joined; this is intentional (an `@mention` can pull an authorized peer in) and is distinct
from membership; a client SHOULD distinguish "joined" (actively subscribed) from "readable /
mention-reachable" (in `allowSubscribe`) so an unjoined channel is not treated as "cannot reach me
here."

**Mention notice.** In auth mode, when a post on either delivery class mentions a resolved target
whose `allowSubscribe` does not cover the channel, the delivery daemon sends the post's sender a DM
from its own principal that names those targets. The message has a text part and a data part
`{ "cotalMentionNotice": { channel, message, names } }`, where `message` is the post's `id`. Its
`id`, which is also its JetStream message id, is `mention.<seq>.<id>` for the post's stream
sequence and `id`, so a fan-out redelivered after a crash sends a duplicate the DM stream drops. The
stream is CHAT, or EXT for a plugin channel post (§7.1). A
receiver MUST treat it as a notice only under the delivery lease check an anycast notice uses
(§8.1). A notice is not a question and needs no answer.

**Plugin mention notice.** When a post on a plugin channel (§7.1) mentions a target, the delivery
daemon sends that target a DM from its own principal, on the unicast subject (§3) with the daemon as
sender. A mention is resolved as above, and a name that matches none or several present agents yields no
notice, as does a mention of the post's own sender. A notice goes only to a target whose live
`allowSubscribe` and issued read list (the list its credential was minted with) both cover the
channel. A mention of a target they do not cover is named in the mention notice to the sender
instead. The daemon reads the target's ACL row again when it builds the notice and sends none if
the row is gone or either list does not cover the channel. It also sends none when the post's
`ts` is not a finite number or is more than five minutes old. The message has `to` set to the
target's principal `<owner>.<actor>`, the post's `ts`, and no text part and no channel content. It
has one data part:

`{ "cotalPluginMention": { channel, message, seq } }`

where `channel` is the plugin channel, `message` is the post's `id` and `seq` is the post's EXT
stream sequence. Its `id`, which is also its JetStream message id, is
`plugin-mention.<seq>.<id>.<principal>.<lifecycleUid>`, with `<principal>` the target's
`<owner>.<actor>` and `<lifecycleUid>` the target's lifecycle from the ACL row, so a fan-out
redelivered after a crash sends a duplicate the DM stream drops. The notice carries no authority:
`readPluginMentionHistory` (§7.1) authorizes the caller again before it returns the post.

A message delivered both live and durable is **one logical delivery**: receivers MUST deduplicate
by `id` across classes (§8); the durable copy owns ack/commit; and a previously seen `id` MUST NOT
be treated as authorization for a later durable copy (for example one that arrives after a leave).
Receiver deduplication MUST NOT use the empty string as a key. Two received messages MUST NOT be
treated as one logical delivery solely because both carry `id: ""`; each otherwise-deliverable
message remains independently deliverable. Because live, backfill, and durable copies with
`id: ""` cannot be correlated by wire identity, an at-least-once path may surface the same logical
message more than once. The existing §5 obligation for publishers to supply a unique string id is
unchanged. An absent or non-string id remains a malformed envelope.
Receivers MUST tolerate the `live` gap and rely on the `durable` backstop for catch-up on
`durable` channels. Malformed JSON, spoofed sender payloads, and unparseable delivery subjects are
permanent anomalies and MUST be terminated, not retried.

**Ordering.** Cotal does not define global ordering across modes, channels, or consumers.
Implementations MUST NOT depend on cross-subject ordering. Per-consumer delivery is ordered
by the backing stream except where redelivery or explicit backfill interleaves older
messages.

---

## 5. Envelopes

Delivery messages are UTF-8 JSON objects with this shape (`CotalMessage`):

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `id` | string | MUST | unique message id; NATS binding also uses it as `Nats-Msg-Id` |
| `ts` | number | MUST | epoch ms |
| `space` | string | MUST | space name |
| `from` | `EndpointRef` | MUST | `{ id, name, role? }` |
| `channel` | string | one-of | multicast target |
| `to` | string | one-of | unicast target instance id |
| `toService` | string | one-of | anycast target role |
| `mentions` | string[] | MAY | lowercased peer names; wakes the mentioned peer. On a `live` channel it also routes a durable copy to each mentioned target authorized to read that channel (§4); it never delivers content outside the target's read ACL and is not a routing substitute for `channel`/`to` |
| `parts` | `Part[]` | MUST | content |
| `replyTo` | string | MAY | id of the message replied to |
| `contextId` | string | MAY | thread/conversation correlation id |

After a successful publish, `cotal_dm` and `cotal_send` include the envelope's `id` as
`message_id` in the tool result. This does not confirm delivery. A connector can show a short
excerpt and the original send time beside an incoming `replyTo` using its own session's recent
DMs and channel posts. It does not read other senders' messages to resolve that ID. A private DM's
excerpt is shown only on a DM back from the original recipient. The excerpt is not a wire field.

`Part` is one of the three core shapes, or an extension object whose `kind` is namespaced
as described in §11:

- `{ "kind": "text", "text": string }`
- `{ "kind": "data", "data": <any JSON value> }`
- `{ "kind": "artifact", "name": string, "mediaType": string, "digest": string, "size": number }`
- `{ "kind": "<reverse-DNS extension kind>", ... }`

A `data` part's `data` MUST be a JSON value at every depth; a publisher MUST refuse the part
rather than serialize a value JSON cannot represent, naming the offending member's path (a
top-level `undefined` serializes to a keyless `{"kind":"data"}` object, and `NaN`, a `Date`,
or a class instance would be silently rewritten rather than refused).

An `artifact` part REFERENCES bytes held outside the message. `digest` MUST be
`sha256:<lowercase hex>` over the raw bytes and is the artifact's identity; the part carries no
location, so resolution is the receiver's. `name`, `mediaType`, and `size` are the publisher's
claims: a receiver MUST NOT allocate from `size`, and MUST verify fetched bytes against `digest`
before use.

`EndpointRef` is `{ "id": string, "name": string, "role"?: string }`.

`from.name` is the sender's display name when it sent the message (§6). A sender that is renamed
(§13.22 `set-name`) sends its later messages under the new name, and a stored message keeps the name
it was sent under. `from.id` is the same before and after a rename, so a reader that needs the
sender's current name looks `from.id` up in presence.

On receive, a client MUST verify `from.id` equals the subject sender (§3). On mismatch, a
missing `from`, or an unparseable delivery subject, the message MUST be rejected and never
redelivered.

A messaging receiver MUST reject a delivery carrying any of the reserved stored-message headers
`Nats-Stream`, `Nats-Subject`, `Nats-Sequence`, or `Nats-Time-Stamp`, including when `from.id` matches
the subject sender. Match header names case-insensitively, including headers with an empty value.
Do not apply this check to metadata the broker adds to the response to a storage read the client
initiated. When recovering a recorded messaging delivery, check the original stored headers.
Endpoint rails have separate rules for request and reply provenance (§13.3 and §13.21).

Endpoint requests and replies (the control surface) use the versioned typed envelope of
§13.3 (`EndpointRequest`/`EndpointReply`); they are not Cotal delivery messages. The v0
`ControlRequest`/`ControlReply` shapes are deleted (§13.11).

Receivers MUST ignore unknown object fields. Unknown conformant extension `Part.kind` values
MUST be ignored unless the receiver explicitly supports that extension. Bare unrecognized
core-kind values are not conformant. Messages MUST fit the broker's configured maximum payload;
bytes that do not fit move out of the message and are referenced by an `artifact` part (above).
The `artifacts` endpoint (§13.23) is one transport that serves those bytes; a receiver MAY resolve a
digest by any other means, and MUST verify the bytes against it in either case.

**Schema.** The JSON Schema (draft-07) at
[`spec/cotal.schema.json`](spec/cotal.schema.json) is **authoritative for message shapes**:
a conformant delivery message MUST validate against it, and where this document's field
tables and the schema diverge on a shape, the schema wins. Delivery *semantics* (routing,
guarantees, rejection) are defined by this document's prose. The schema is generated from
the reference source, [`packages/core/src/types.ts`](packages/core/src/types.ts)
(`pnpm gen:schema`), and committed; `pnpm check:docsbundle` fails when the committed file
differs from the generator's output. The published copy lives at
`https://docs.cotal.ai/cotal.schema.json`.

**Rejection reasons.** The three permanent anomalies in §4 are terminated, never redelivered.
These reason tokens are advisory (for logs and error surfaces); the action is uniform:

| Reason | Trigger |
| --- | --- |
| `malformed-subject` | the delivery subject does not parse (§3) |
| `sender-mismatch` | `from` is missing, or `from.id` does not equal the subject sender (§5) |
| `malformed-json` | the payload is not valid UTF-8 JSON |

---

## 6. Presence and discovery

Presence is a per-space directory keyed by instance id. NATS binding: JetStream KV bucket
`cotal_presence_<space>` (§8).

`Presence`:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `card` | `AgentCard` | MUST | identity record |
| `status` | `PresenceStatus` | MUST | `idle`, `waiting`, `working`, `asleep`, or `offline` |
| `sleep` | object | MAY | `{ at }`. `at` is the time the agent went to sleep, in epoch milliseconds. It is a non-negative integer that can be formatted as a UTC timestamp. `sleep` is present only when `status` is `asleep`. A reader MUST omit a malformed `sleep` field without dropping the record |
| `condition` | `PresenceCondition` | MAY | Structured condition. Missing means nothing was reported. A connector relays what its harness reports and MUST NOT infer a harness condition. A user-auth endpoint may report `auth` in place of a harness condition when its own bearer exchange refuses renewal because a spawner's grant is missing. The endpoint clears that report on any other renewal outcome |
| `environment` | string | MAY | opaque reference whose meaning belongs to the provider that issued it. Core MUST NOT parse it |
| `activity` | string | MAY | freeform current activity |
| `statusSince` | number | MAY | epoch ms when the instance entered its current `status` and `activity`. A change to either moves it; a heartbeat or a repeated report does not, so `ts` dates liveness and `statusSince` dates the report. An offline record MUST NOT carry it: an observer that derives `offline` from a stale `ts` does not know when the peer left |
| `activitySince` | number | MAY | epoch ms when the current `activity` was set. A status change or a heartbeat does not move it, so an activity left behind while the status flips every turn still reads as old |
| `activeAt` | number | MAY | epoch ms of the last work progress the harness reported, such as a token or a tool call. Missing means the connector reports none. `ts` is the heartbeat, so a live instance whose turn stopped advancing keeps a fresh `ts` and an old `activeAt`. A connector relays the harness's events and carries the value on its next heartbeat |
| `attention` | `AttentionMode` | MAY | global attention mode: `open` \| `dnd` \| `focus`. Advisory observability; `open`/absent ⇒ receives everything. Reset: `open` published on `SessionStart`, removed on the offline sweep |
| `lifecycleUid` | string | MUST in auth mode from v0.4 | the current managed-lifecycle UID (§13.1); distinguishes a live instance from a same-name successor. Advisory for display; authority checks use the trusted lifecycle mapping, not presence |
| `runtime` | `PresenceRuntime` | MAY | the OS process holding this record's mesh connection, as that process observed itself: `{ id, startedAt, source }`. `id` is an opaque CSPRNG token minted once per (OS process, `lifecycleUid`) scope and MUST NOT be reused or span two lifecycle UIDs. A new process or lifecycle scope MUST get a new id. `startedAt` is the epoch ms that OS process started, read in-process (`performance.timeOrigin`), shared by all endpoints in the process. A lifecycle registered later carries the process's age, not its lifecycle age. It MUST NOT date a launch request, registration, heartbeat, activity, separate parent or model harness process. `source` is the closed set `endpoint-process`; an observer treats any other value as unsupported. Status, activity, heartbeats and in-process reconnects within the scope leave it unchanged. An offline record keeps it, so `now - startedAt` dates a running process only while the record is live. It carries no pid, host, path, command line or environment. Missing means not reported, never zero |
| `channelModes` | `Record<string, ChannelMode>` | MAY | per-channel attention overrides (`ChannelMode` = `quiet` \| `muted`), keyed by concrete channel name. Advisory, **not** access control (the broker still authorises and delivers); a receive-side preference, reset on restart |
| `prompts` | `PresencePrompts` | MAY | `{ open, seq }`, the prompts this process serves on its `agent` endpoint (§13.22). `open` counts the prompts that are `open` or `sent`. `seq` is an integer that goes up by one each time a prompt opens or changes state; it restarts with the process, so it means something only together with `runtime.id`, and under one `runtime.id` it never goes back, also when the process stops serving the endpoint and serves it again. Present exactly while the process serves that endpoint and the broker accepted its subscription on the current connection (§13.21). Each serve takes a fresh `seq` when it starts, one above every `seq` the process used under its `runtime.id`, and shows `open` 0 with it until the server sets the field, so one `(runtime.id, seq)` never names two states. It carries no prompt content and no authority. An offline record omits it. A reader learns from it that it should read the prompts (§13.22, reader rules) |
| `agentEndpoint` | `PresenceAgentEndpoint` | MAY | `{ interrupt, turn, images, usage, setModel?, sent?, steer?, steerReach?, steerAs?, options?, setOption?, nativeControls?, nativeActions?, turnNow? }`, four required booleans and optional ones, and two optional words beside `steer`: which `agent` endpoint commands this process serves now (§13.22). `interrupt` and `turn` are true only while the connector would accept that call, `images` only with `turn` and when the harness takes images, `usage` only while the connector reports the harness's usage, `setModel` only while the connector can switch the harness's model, `sent` only while the process keeps a read-back copy of what its owner sent it, `steer` only while the connector resolves displayed runs to native turns and hands words over with the harness's own expected-turn guard, `steerReach` and `steerAs` only while `steer` is true and the connector can say: `steerReach` is `next-request` or `tool-boundary`, where a steer's words reach the running turn, and `steerAs` is `user` or `note`, how they show in the harness's own record, the owner's own message or a note. A connector that cannot say omits the word, and a reader treats an absent word, and one it does not know, as not known. `options` only while the connector reads the harness's settings, `setOption` only while it also writes them, `nativeControls` only while the connector reads at least one native control kind on a mesh that authenticates the owner, `nativeActions` only while it also carries out at least one native action, and `turnNow` only while the connector names the running turn and stops that turn alone. A false flag means that call answers `unimplemented`, or `{ supported: false }` for `usage`. A process that predates a flag omits it, and a reader reads its absence as false. It follows what the connector runs at the moment, so it can change within a lifecycle, and the process writes presence when it does. Present under the same gate as `prompts`, with all four flags false when the process serves the endpoint and runs none of them. An offline record omits it. Absent means the process serves none of them. It carries no authority: a caller still gets the endpoint's own answer |
| `sent` | `PresenceSent` | MAY | `{ waiting, seq }`, what this process's read-back store holds (§13.22): `waiting` counts the items it holds `queued`, the launch's first command included, and `seq` is the store's, which moves on every change `sent` would show and every change of the order `queue` shows. Present under the same gate as `prompts`, and only while the process serves `sent`. It restarts with the store, so it means something only together with `runtime.id`. It carries no item and no authority. An offline record omits it. A reader learns from it that it should read `sent` |
| `options` | `PresenceOptions` | MAY | `{ seq }`, the agent's settings counter (§13.22): it moves on every change `options` would show, including when a write is left unsettled and when one settles. It restarts with the runtime, so it means something only together with `runtime.id`. Present under the same gate as `prompts`, and exactly while `agentEndpoint.options` is true: the process removes it when it stops serving `options` and shows it again when it serves `options` again. An offline record omits it. It carries no setting and no authority |
| `nativeControls` | `PresenceNativeControls` | MAY | `{ seq }`, the agent's native controls counter (§13.22): it moves on every native change the connector detects and every change of an action's state. It restarts with the runtime, so it means something only together with `runtime.id`. Present under the same gate as `prompts`, and exactly while `agentEndpoint.nativeControls` is true: the process writes the flag and the counter in one record. An offline record omits it. It carries `seq` and nothing else: no row, no state, no URL and no authority. A reader keeps only `seq`, and drops the counter from a record whose `agentEndpoint.nativeControls` is not true. A harness whose changes the connector cannot detect still moves it on its own actions only, so a reader also reads again when it opens a panel, after a write settles, on an explicit refresh and after it reconnects |
| `ts` | number | MUST | epoch ms of last heartbeat |

`AgentCard`:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `id` | string | MUST | instance id (§2) |
| `name` | string | MUST | display name; at most 128 characters (`MAX_NAME_LENGTH`, refused at the shared validator; an unbounded name rides the CONNECT line until the broker drops it silently, §13.9). It can change within a lifecycle (§13.22 `set-name`) while `id` stays. Two live instances SHOULD NOT share a name compared lowercased, as `@mentions` resolve it (§4); `set-name` refuses such a name, but the check reads presence and is advisory, so a reader MUST NOT treat a name as unique |
| `kind` | `agent` or `endpoint` | MUST | participation class |
| `role` | string | MAY | service role |
| `description` | string | MAY | one-line summary |
| `tags` | string[] | MAY | capability tags |
| `skills` | `AgentSkill[]` | MAY | `{ id, name, description? }` |
| `meta` | object | MAY | free-form advisory metadata. Reserved flat string keys are `connector` (host harness name), `model` (pinned model), `provider` (effective provider serving the model, connector-reported), `host` (self-reported machine name), `machine` (a manager's machine id, as §13.9's Manager status metadata defines it), `cwd`, `repo`, `branch`, `head`, `sessionKind`, `sessionId`, and `terminal` (`stream` or `none`, whether a terminal attaches to the seats this manager starts). `ai.cotal.manager.instance` is the reference connector's holding-manager routing hint, never authority. `ai.cotal.naming` is `pending` while the agent's label from its first message is outstanding (§13.22) and absent otherwise. `ai.cotal.label` is that label, or the one its owner set with `set-label` (§13.22), one line of at most 40 code points that only the agent's own connector writes; a reader that shows the agent SHOULD show `meta["ai.cotal.label"] ?? name`, and MUST NOT resolve the label as an address, since `@mentions`, direct messages and name lookups match `name`. `ai.cotal.model-set` is `{ model, variant? }`, the model and variant an owner's `set-model` switched the agent's harness to (§13.22), which only the agent's own connector writes; `model` and `variant` show the same values. All are advisory only |
| `protocolVersion` | string | MUST from v0.4 | wire version spoken (§11); `"0.4"` for this revision. Advertisement is the marker at the v0.4 reachability boundary (§13.11): a participant that omits it is pre-0.4 (omission means the pre-0.4 line, where the field was optional) and MUST NOT be addressed on the `ep` rails. A change signal, not negotiation |

An instance MUST refresh its own presence entry on the heartbeat interval, default 2000 ms.
The liveness window defaults to 6000 ms. A peer whose `ts` is older than the liveness window
is considered `offline`.

`asleep` means the agent is not running, keeps its lifecycle, and can be woken by the Manager
that holds it. Its messages are stored for that lifecycle (§8). A reader MUST omit `runtime`,
`statusSince`, `activity`, `activitySince`, `activeAt`, `condition`, `environment`, `attention`,
`channelModes`, `prompts`, `agentEndpoint`, `sent`, `options`, and `nativeControls` from an `asleep` record it accepts. A reader MUST
treat an `asleep` agent as addressable: a direct message, a mention and a name lookup resolve
to it. Its name remains occupied. A reader MUST NOT treat it as running: it does not prove
readiness, take a turn, or hold an anycast role. An `asleep` record past the liveness window
reads `offline`, which says nobody is keeping it.

If a fresh workflow turn, ask, checkpoint relay, or direct prompt targets an `asleep` agent and
no wake trigger applies, the caller MUST refuse without waiting for a turn deadline. The refusal
MUST say that the agent is asleep and how to wake it, and include the UTC start time when
`sleep.at` is present. The heartbeat `ts` is not the start time. An already-held workflow turn
retains its deadline if the runtime pauses the agent; a fresh `asleep` record is not evidence
that the lifecycle ended.

A watcher MUST report a newly seen sleeper as a status update carrying the whole row, not a
join. A wake from a known sleeper is also a status update.

A reader MUST NOT infer sleep from an absent, offline, or expired record. If an agent crashes
and stops heartbeating, a reader that saw it observes `offline` after the liveness window.
Presence does not distinguish a crash from an update or any other reason for going offline.
An update alone does not change how a reader interprets a fresh `asleep` record.

A presence key denotes one roster entry. If two writes target the same key, a snapshot reads
the latest KV revision and a watch applies revisions in broker order, subject to the validation
and liveness rules in this section. A reader MUST NOT combine fields across those writes or
infer which writer holds custody from the presence record.

A reader MUST drop a record whose status it does not know and SHOULD report that once per key
and status rather than on every heartbeat. A reader without `asleep` support drops the record.

Live clients MUST NOT heartbeat as `offline`. A graceful disconnect MAY publish one final
`offline` presence record. Observers MUST also derive `offline` from stale timestamps and
from KV delete/purge events. Offline peers MAY remain in local rosters for observability.
An instance MUST write only its own presence key, and the key MUST equal `card.id`.
Readers MUST drop a record whose `card.id` differs from its KV key, whose `card.name` is
blank or does not have the type given above, whose `status` does not have the type given
above, whose `ts` is not a finite number, whose
`card.role`, `activity` or `attention` is present and not a string, whose `condition` is present
and is not an object with a string `code`, whose `prompts` is present and is not an object with
non-negative integer `open` and `seq`, or whose `agentEndpoint` is present and is not an object with
boolean `interrupt`, `turn`, `images` and `usage` and, where present, a boolean `setModel`, `sent`,
`steer`, `options`, `setOption`, `nativeControls`, `nativeActions` and `turnNow` and a string `steerReach` and `steerAs`, or whose `sent` is present and is not an object with non-negative
integer `waiting` and `seq`, or whose `options` or `nativeControls` is present and is not an object
with a non-negative integer `seq`, and SHOULD report the rejection on their
recoverable diagnostic path. A `condition` of `null`, a bare string or an object with no `code` is dropped.
A reader that kept a record whose `ts` is missing or text such as `"nope"` could not age it past the liveness window, so it would
show its peer live after the key expired. Readers print the string fields as text, and an object
such as `{"toString":null,"valueOf":null}` throws when converted, so one kept row would fail every
reader's roster.

A watch delivers every member's heartbeat to every watcher, so a space of K watching members moves
K² deliveries per heartbeat interval. A participant that needs the roster only when it acts (an
agent resolving a DM target, checking an `@mention`, listing who is present) SHOULD read it on
demand instead: batched Direct Gets over `$KV.cotal_presence_<space>.>` (`next_by_subj`, paged), which
bind no consumer. A read applies the reader rules above, and a record whose `ts` is older than the
liveness window reads `offline`. Only a read that completed supports an absence verdict; a failed
read MUST NOT be reported as "no such peer". Observers that act on liveness transitions
(supervision, delivery `@mention` resolution, dashboards) watch.

`PresenceCondition`:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `code` | `PresenceConditionCode` | MUST | `rate_limit` \| `overloaded` \| `auth` \| `billing` \| `budget` \| `context` \| `model` \| `request` \| `server` \| `retrying` \| `approval` \| `input` \| `failed` |
| `source` | string | MAY | harness-native value, relayed verbatim |
| `message` | string | MAY | free text describing the reported condition |
| `since` | number | MAY | epoch ms when the condition began |

### 6.1 Plane liveness

A credentialed peer MAY ask whether the manager plane or the delivery plane has a bound
responder in its space. The question is presence only. It does not read either lease bucket,
and the peer does not need to own the plane it asks about.

**Planes.** The set of planes is closed: `manager` and `delivery`. A client MUST refuse any
other plane before it publishes anything.

**Subjects.**

| Purpose | Subject |
| --- | --- |
| Request | `cotal.<space>.live.<plane>.<owner>.<actor>` |
| Reply | `cotal.<space>.live.<plane>.<owner>.<actor>.reply.<nonce>` |
| Responder serve filter | `cotal.<space>.live.<plane>.*.*`, queue group `live.<plane>` |
| Responder reply grant | `cotal.<space>.live.<plane>.*.*.reply.>` |

`<owner>.<actor>` is the asking principal (§2). The plane rides the subject so a credential can
be scoped to one plane by the broker. A `live` subject is not a delivery: `parseSubject`
recovers no sender from it, and a reader MUST NOT treat it as one.

**Request.** The body is empty. The caller names a reply subject under its own request subject,
`<request>.reply.<nonce>`, with a fresh nonce per probe. A responder MUST drop, without
answering, any request whose reply target is absent or is not under `<request subject>.reply.`.
It SHOULD report that drop on its recoverable diagnostic path. It MUST NOT report it on a
channel that can end the process, and it keeps serving.

**Reply.** `LivenessAnswer`, JSON:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `plane` | `manager` \| `delivery` | MUST | the plane asked about; a caller MUST reject a reply whose `plane` differs from the plane it asked |
| `responder` | `ResponderState` | MUST | `bound` \| `unbound` \| `stale` \| `unknown` |
| `instance` | string | MAY | an opaque token naming the responder that answered. Non-empty when present |

A responder MUST put nothing else in the reply. In particular it carries no lease holder, pid,
workspace path, instance id, runtime or roster.

`instance` is minted fresh each time a responder binds and is derived from nothing. It is not
the endpoint's principal, the lease row's `instanceId`, a pid, a host or a path. It lets a
caller that probes more than once tell two responders apart from one responder whose state
changed. The queue group hands one probe to one member, so a single answer samples one
responder and cannot report a split across instances.

**Responder verdicts.** A responder grades only itself:

- manager: `bound` while its v0.4 service endpoint (§13) is serving, otherwise `unbound`. A
  closed service connection is not serving, including while the manager re-dials it. A
  disconnected one is not serving either, including while the client reconnects it.
- delivery: from its own shard lease row. Absent or not ready is `unbound`. A ready row held by
  a different instance than the responder is `stale`. A ready row it holds is `bound`.
- A responder that cannot determine its state answers `unknown`.

**Rebinding.** A responder MUST bind its serve filter again on every broker connection that
replaces the one it bound on. A filter left on a closed connection gets the broker's
no-responders answer, which a caller grades `unbound` for a plane that is still served. Each
new bind mints a new `instance`.

**Caller grading.** The caller grades the outcome of asking:

| Outcome | `responder` | `instance` |
| --- | --- | --- |
| a reply that parses as above | the reply's `responder` | the reply's `instance`, if any |
| the broker's no-responders status (503) | `unbound` | absent |
| timeout, permission refusal, transport failure | `unknown` | absent |
| a reply that does not parse | `unknown` | absent |

Only the broker's no-responders answer yields `unbound` without a reply. Every other failure
to get a readable reply is `unknown`. A caller MUST NOT report `unknown` as either health
state. A caller using the NATS binding MUST request without the muxed inbox, so a
no-responders status reaches it rather than surfacing as a timeout.

**Grants.** An agent may publish the request subject for each plane under its own principal
and subscribe `<request subject>.>` for its replies. It holds neither serve filter, so it
cannot answer for a plane. The `delivery` profile holds the delivery plane's serve filter and
reply grant. The `supervisor` profile holds the manager plane's pair, and the remote-manager
profile holds them only for its supervisor actor (`manager_<instanceId>`). No responder can
publish a request subject, because its reply grant stops at the `.reply.` leaf. Appendix B
lists the agent rows.

Reference implementation: `livenessSubject`, `livenessServeFilter` and `livenessReplyGrant`
in `packages/core/src/subjects.ts`; `LivenessAnswer`, `parseLivenessAnswer` and
`responderFromProbe` in `packages/core/src/liveness.ts`; `CotalEndpoint.serveLiveness`,
`serveDeliveryLiveness` and `probeLiveness` in `packages/core/src/endpoint.ts`.

---

## 7. Channels

A channel is addressable as soon as it is published to. Channel config is optional and lives
in the per-space registry bucket `cotal_channels_<space>`, keyed by the concrete channel
token.

`ChannelConfig`:

| Field | Type | Notes |
| --- | --- | --- |
| `replay` | boolean | history replay-on-join; overrides the space default |
| `replayWindow` | string | backfill horizon matching `^\d+(s\|m\|h\|d)$`, e.g. `"24h"`; it bounds what a backfill reads and removes nothing, so it cannot reach past the chat history limit (§8) |
| `deliveryClass` | `live` \| `durable` | per-channel delivery class (§4); overrides the space default |
| `description` | string | one-line purpose; max 200 chars |
| `instructions` | string | advisory usage text; max 2000 chars |

Space-wide defaults (`ChannelDefaults`: `replay?`, `replayWindow?`, `deliveryClass?`) live under
the reserved key `=defaults`. Effective replay is `channel.replay ?? defaults.replay ?? true`.
Effective delivery class is `channel.deliveryClass ?? defaults.deliveryClass ?? "durable"`.
A plugin channel (§7.1) ignores a per-channel `ChannelConfig` entry: only the space defaults apply
to its replay, and a post on it is never stored as a per-member copy, whatever the effective
delivery class.
`defaults.deliveryClass` MUST be written at space creation from the deployment profile
(local/self-hosted ⇒ `durable`, persistence on by default; public/web-scale ⇒ `live`, durability
opt-in per channel), so the effective default is always discoverable on the wire, never inferred
from out-of-band context. The same effective config MUST be the single source of truth for live
join, durable fan-out, history read, and membership surfacing; an implementation MUST NOT resolve
the class differently in different paths.

A participant that reads presence on demand (§6) reads the registry the same way: batched Direct
Gets over `$KV.cotal_channels_<space>.>`, which bind no consumer. It reads before it shows the
registry and before it resolves a join's or leave's delivery class, so an entry written or removed
after it started is not missed.

Join subscribes the instance to the channel; leave unsubscribes it. A join target MUST be within
the instance's read ACL (`allowSubscribe`, §9); a join outside it MUST be refused by the broker on
subscribe. A client MUST NOT publish to wildcard channels, but a wildcard read ACL (`team.>`)
authorizes subscribing to any one concrete channel under it **without enumerating channels in
advance**. In the NATS binding, join is a native `sub.allow`-bounded core subscription to the
channel subject and leave is the corresponding unsubscribe; **no privileged mediation is
required**: the broker enforces every subscribe against `sub.allow`, so an instance whose ACL
permits a channel joins and leaves it on its own, with no manager present. Open mode behaves the
same (the client subscribes directly). Leaving the last channel is permitted: under the core-sub
binding an empty subscription set subscribes to nothing (the v0.2 "empty filter subscribes to all"
hazard and its last-channel-leave refusal were artifacts of the multi-filter durable and no longer
apply). On a `durable` channel, join additionally establishes durable membership, a separate
**privileged** step: the instance requests durable membership from the server-side delivery daemon (a
durable-join command on the `delivery` endpoint, §13, carrying the channel and its captured join
cursor) and the daemon writes the membership record. This is decoupled from the live subscribe, so a self-serve live join never depends
on it: a `durable` channel still delivers live with no privileged writer present, and only its
durable backstop requires one. A locally created subscription that the
broker later refuses (the permission violation is asynchronous in the NATS binding) is NOT a
successful join: an instance MUST treat a join as effective only once the broker has accepted the
subscribe, and MUST drop the channel from its joined set on a late refusal (§12). Leave removes the
membership (see membership below).

Replay / catch-up on join:

1. Record the channel join watermark (the CHAT frontier) before the subscription is active, so
   live tail and backfill do not double-deliver.
2. Subscribe to the channel subject (`sub.allow`-bounded; §8). The live copy now flows.
3. If effective replay is on, read retained messages for that channel up to the watermark,
   through a single-channel history read bounded by the current read ACL (`allowSubscribe`, §8),
   optionally limited by `replayWindow`. History is ACL-bounded, not membership-gated: an ACL-holder
   may read a channel's retained content whether or not it is a current member (it could self-join
   and read regardless), so the confidentiality boundary here is the ACL, consistent with the live
   read.
4. Surface backfilled messages with `MessageMeta.historical = true`.
5. Deduplicate by `id` across the live tail, the backfill, and (on `durable` channels) the durable
   backstop, so a message surfaces once. Receiver deduplication MUST NOT coalesce copies solely
   because `id` is the empty string (§4).

   Informative: an implementation preserving an incarnation across a local restart may start step
   3's read from the sequence that incarnation had reached, rather than from the retained window's
   start; a fresh joiner reads the window.

`replay=false` is noise control, not confidentiality. CHAT history is readable only within an
instance's read ACL (`allowSubscribe`, §9); confidential content MUST use DM or anycast.

Channel membership governs **durable-delivery inclusion** (who receives fan-out copies into their
per-subscriber backstop) and is broker-known, not self-reported. It is NOT a confidentiality
boundary tighter than the read ACL: `allowSubscribe` bounds what content an instance may read (live
and history, §9), and an ACL-holder can self-join, so membership adds delivery semantics, not read
confinement. In the NATS binding, membership is a privileged-written record in the space registry
plane under a key the agent's profile cannot write (NOT the agent's presence key), carrying per-member
join/leave cursors so a publish concurrent with a join or leave orders deterministically; it is NOT
derived from consumer topology, and an agent MUST NOT self-assert its own membership. It is written by
the server-side delivery daemon in response to a durable-join command on the `delivery` endpoint
(§8, §13, Appendix B), distinct from and not required by the self-serve live subscribe. The implementation MUST re-authorize every
**durable-backstop** read of `(instance, channel, message)` against the instance's current read ACL
and membership before surfacing content, so a channel dropped from the ACL or **left** is no longer
surfaced from the backstop: **leave is a hard read boundary for the durable backstop** (it does not
revoke the ACL: an instance may still re-subscribe live, or read ACL-bounded history, within
`allowSubscribe`). Membership remains observability data for liveness/roster purposes and MUST NOT be
used as a send authorization gate.

On a `durable` channel, membership carries the member's **join cursor** (the CHAT frontier captured
at join, the same watermark used to deconflict the live tail and the backfill) and, on leave, a
**leave cursor/tombstone**. An explicit channel leave MUST retire all open memberships for that
channel owned by the authenticated principal, including earlier lifecycle rows, before closing the
live subscription. The delivery service's `listMemberships` request MAY include a concrete channel
or channel family in `channel` to discover those rows with their `lifecycleUid` and `generation`.
Without `channel`, discovery remains lifecycle-exact. Each tombstone retains its generation guard.
The durable backstop is at-least-once (within retention)
for messages whose stream sequence is **> the member's join cursor and ≤ its leave cursor**, where each
cursor is the CHAT frontier (the last sequence) captured at that transition; messages published before a
join or after a leave are not redelivered as durable and are reachable only via an ACL-bounded history
read (within `allowSubscribe`). A rejoin takes a new join cursor, so messages published during the gap are not durably
redelivered. A `durable` join is atomic across its two effects: the instance is durable-joined only
once BOTH the broker-confirmed live subscribe AND the membership write have succeeded, and on a late
subscribe refusal the membership record MUST be removed. If the live subscribe succeeds but durable
membership cannot be established (for example no privileged writer is present), the instance is
**`joined live` with the durable backstop unestablished**: it MUST NOT be reported as `joined durable`,
the live subscription remains active, and the durable shortfall MUST be surfaced as an exceptional
delivery state (e.g. `durable backstop unavailable`), never silently.

A durable membership names one concrete channel or one **channel family**: one or more concrete
segments followed by a final `>` (`team.>`), with no `*` and not the root `>`. A family covers every
channel its pattern matches, now and later, and not its prefix itself (`team.>` does not cover
`team`). Each covered channel keeps its own effective delivery class: a post on a `durable` channel
under the family is in the member's backstop, and a post on a `live` channel is not. The join and
leave cursors and the leave boundary apply to the family's own record as to a channel's. A family
join MUST lie within one `allowSubscribe` entry, so every channel it can match is readable. A member
whose own row and a family row both cover a channel holds one backstop copy of each post, and the
backstop re-check accepts the copy while any of its covering rows' intervals contains it. A
subscription with `*` or the root `>` takes no durable membership: it is joined live only, and the
client MUST say so.

### 7.1 Plugin channels

A space can route channels named `ext` or beginning `ext.` to a plugin rail instead of CHAT. A plugin
channel is `ext.<plugin>.<resource...>`: a literal plugin id, with no `*` and no `>`, and a resource
path of at least one token. Its posts are published on the `ext` subject (§3) and retained in
`EXT_<space>` (§8).

**Routing key.** An authenticated client chooses its route from the value at the key
`=plugin-channel-space` in the channel registry bucket `cotal_channels_<space>`, which it reads from
the stream leader on each connection. A client that is not authenticated, or that is DM-only, does
not read it, and neither does a client whose card kind is `endpoint`. Such a client routes every
channel on CHAT. The value is a JSON object with two fields and no others:
`enabled` (boolean) and `epoch` (a non-negative safe integer). A key that is absent means the legacy
route: every channel, including one named `ext`, is on CHAT. A deletion marker, a value that is not
JSON, or a value with other fields is invalid, and a reader refuses it. `enabled: true` selects the
plugin rail. The key is not channel configuration, and a reader of the registry skips it.

**Join.** A plugin channel has no durable membership. After the read ACL check, a `durableJoin` for
one replies `{ durable: false }` and writes no row. A client's join result for a plugin channel has
`durable: false` and the `reason` `plugin channel posts are retained in channel history, not stored as
individual copies`.

**`readPluginMentionHistory`.** A target reads the post named by a plugin mention notice (§4) with the
`readPluginMentionHistory` op of the `delivery` control service. The caller is the authenticated
subject sender. The arguments are `{ channel, message, seq }`: `channel` is a concrete channel,
`message` is the post's `id`, a non-empty string, and `seq` is a positive safe integer, the post's EXT
stream sequence. The reply `data` is `{ item }`, where `item` is the post as a `CotalMessage`, or
`null`.

The daemon reads the caller's ACL row and requires that both its live `allowSubscribe` and its issued
read list cover the channel. It then reads the post at `seq` on `EXT_<space>` under the channel's
filter. `item` is that post when its `id` is `message`, its `channel` is `channel` and its `space` is
the space; when the post at `seq` is absent or differs in any of these, `item` is `null`. A read never
moves to a later post. After the read the daemon reads the ACL row again. The reply is the
`access or delivery binding could not be verified` refusal below when there is no ACL row, when
either list does not cover the channel, when the second row belongs to another lifecycle than the
first, and when the daemon's binding to the space's plugin channel route cannot be verified before the
read or after the second ACL read.

The refusals are replies with `ok: false` and this `error`:

- `readPluginMentionHistory: channel must be a non-blank string`.
- The channel grammar's own refusal for an invalid channel, without the op name.
- `readPluginMentionHistory: "<channel>" must be a concrete channel (durable membership is
  per-concrete-channel, not wildcard)`.
- `readPluginMentionHistory: expected a concrete channel, message ID and positive safe sequence`,
  also for a `channel` that has leading or trailing white space.
- `readPluginMentionHistory: channel is not on the isolated plugin rail`.
- `readPluginMentionHistory: access or delivery binding could not be verified`.
- `readPluginMentionHistory: message exceeds broker reply budget`.
- `readPluginMentionHistory: ` followed by the message of an error raised by the ACL lookup (such as
  two live rows for the caller) or by the read.

The client reads `ok` first and, when it is false, raises the reply's `error`, or
`readPluginMentionHistory failed` when there is none. It accepts a reply only when `data` is an object
with its own `item` field. It maps `null` to no post. It accepts a post only when the post's `id` is
the requested `message`, its `channel` is the requested channel, its `space` is its own space and its
`parts` is an array, and otherwise raises `invalid plugin mention history reply`, which it also
raises for a `data` without `item`.

**Read access.** In a space whose route is enabled, a read ACL entry covers a channel only when the
entry and the channel are on the same rail. A chat entry, including a pattern with `*` and the root
`>`, covers no plugin channel, and a plugin entry covers no chat channel. A plugin entry covers a plugin
channel only when both name the same literal plugin id, so `ext.slack.>` covers `ext.slack.team` and
not `ext.other.team`. An entry that is not a plugin channel pattern, such as `ext`, `ext.>` or
`ext.*.x`, which lack a literal plugin id, covers nothing. A family join (§7) must lie within one entry by
the same rule. In a space whose route is not
enabled, §7's rule applies unchanged.

On a plugin channel, a `durableJoin`, a plugin mention notice (§4), `readHistory` and
`readPluginMentionHistory` each require that both the caller's live `allowSubscribe` and its issued read
list cover the channel. The issued read list is the list the caller's credential was minted with, and a
plain ACL write cannot raise it.

**Live delivery and history.** A client joins a plugin channel by a native core subscription to
`cotal.<space>.ext.*.*.<plugin>.<resource...>`. That delivery is at-most-once: the copy has no ack and
`durable: false`. A client drops its own posts. The delivery daemon writes no per-member copy of a plugin
channel post, so a client that was not subscribed when a post was published receives it only from history
(§8). The daemon binds one durable, `fanout`, on `EXT_<space>`, with explicit acks. It creates it to start
at stream sequence 1, and it also accepts an existing `fanout` durable that was restored or that starts
at the live frontier. For a plugin channel post its only effects are the mention notice to the sender
and the plugin mention notices to the targets (§4). A stored copy addressed to a plugin channel is
acknowledged and dropped, by the daemon's reader and by a client.

The order of a join differs from §7's steps 1 and 2. The client subscribes and waits until the broker has
accepted the subscription, then reads the last sequence of the channel's filter on `EXT_<space>` as the
join frontier. If the effective replay (§7, from the space defaults only) is on, it reads retained posts up
to that frontier, from the start of the retained window or from the `replayWindow` before now, and surfaces
them with `MessageMeta.historical = true`. A later reconnect on the same route epoch reads from the
sequence the client last reached up to the new frontier, and a reconnect with no such sequence runs the join
replay again, whose posts are all `historical`. A post read from the last reached sequence is `historical`
only when its `ts` is more than five minutes old; five minutes is this client's value, not a wire rule.

A client deduplicates a plugin channel post by its subject and `id`, across live delivery and history,
and an empty `id` is never coalesced (§4). The reference client keeps the most recent 8192 per channel
and starts the set again when the route epoch changes. 8192 is this client's value, not a wire rule.

**`readHistory`.** The `readHistory` op of the `delivery` control service reads `EXT_<space>` for a plugin
channel, under the read access above. It has two refusals that carry no part of the request:

- `readHistory: plugin channel authority is unavailable`, for a channel named `ext` or beginning `ext.`
  when the daemon has not established the space's route, because it does not know it or because the space
  is enabled and the daemon's `fanout` durable on `EXT_<space>` is not yet bound. The daemon checks this
  before the read and also after a read on CHAT of such a name, when the route has since become the plugin
  rail or unproven.
- `readHistory: delivery binding could not be verified`, for a plugin channel when the daemon cannot
  confirm, before the read or after it, that it still serves the shard on the same connection and, when
  it validates the route, under the same admitted route.

**A route the daemon has not established.** While the daemon has not established the space's route, a
`durableJoin` for a channel named `ext` or beginning `ext.` is refused with
`durableJoin: channel "<channel>" is not available yet. Retry the join.`, and a `listMemberships` reply
omits the rows of such channels. For a plugin channel the daemon makes the same refusal when it cannot
confirm its binding after reading the caller's ACL row.

**The CHAT subject.** In a space whose route is enabled, a post on a CHAT subject whose channel is `ext`
or begins `ext.` is not delivered. A client drops it, and the daemon acknowledges its CHAT fan-out entry
without delivering it, or holds it for redelivery while the daemon has not established the route.

**A changed route.** A client that has bound with a route reads the routing key again on each native
reconnect. When `enabled` or `epoch` differs from the value it bound with, it raises
`plugin channel routing changed; a full endpoint bind is required`. On that error, or any other failure
to read or confirm the route at reconnect, the client closes the connection without a library reconnect
instead of reusing its subscriptions. The delivery
daemon raises `delivery plugin channel authority changed; a full endpoint bind is required` when the space's
plugin channel state it reads from the leader has an `epoch` or `enabled` value that differs from the one it
bound with, and it withholds the channels above until a full bind.

---

## 8. NATS + JetStream binding

Backing streams are created once at space setup. `STREAM.CREATE` is denied to agents in auth
mode.

| Stream | Captures | Retention | Required config |
| --- | --- | --- | --- |
| `CHAT_<space>` | `cotal.<space>.chat.>` | Limits | file storage, `max_age` and `max_msgs_per_subject` from the chat history limit below, `discard=Old`, `allow_msg_ttl=false`, `allow_direct=true` |
| `DM_<space>` | `cotal.<space>.inst.>` | Limits | file storage, `max_age` and `max_msgs_per_subject` from the DM history limit below, no Direct Get |
| `TASK_<space>` | `cotal.<space>.svc.>` | WorkQueue | file storage, no Direct Get |
| `EXT_<space>` | `cotal.<space>.ext.*.*.*.>` | Limits | file storage, `max_age` 30 days and `max_msgs_per_subject` 1000 in a new stream, `discard=Old`, no Direct Get; retains plugin channel posts (§7.1) |

**History limits.** A space has one history limit for `CHAT_<space>` and one for `DM_<space>`. Each
keeps an entry until the limit's count (`max_msgs_per_subject`) of newer entries share its subject,
or, when the limit has an age (`max_age`), until the entry is older than that age, whichever comes
first. A chat subject is one sender on one channel, so the chat count holds per sender per channel. A
DM subject is one sender to one recipient, so the DM count holds per sender per recipient. Either part
may be none: no age is `max_age` 0 and no count is `max_msgs_per_subject` -1. With none for both, only
the server's storage limit bounds the stream, and a full store refuses new messages. The broker
removes an entry past either bound, and lowering a limit on a live stream removes the entries past
the new one at once, read or not. A new space's chat stream starts with no age limit and 1000 per
sender, and its DM stream with no age limit and no count limit. Setting up an existing space MUST NOT
change either limit. An operator MAY set an age from 2 minutes (the stream's duplicate window) to 3650
days in whole seconds, or none, and a count of at least 1, or none. A reader MUST accept any limit an
operator may set. `allow_msg_ttl` stays false on the chat stream: once on it cannot be turned off, and
a per-message TTL of `never` escapes `max_age`. Copies the Plane 3 backstop already took into its own
streams are bounded by those streams' limit, not by the chat limit.

**Resume transfer bucket.** A manager instance that receives a carried resume transcript holds one
JetStream Object Store bucket, `cotal_xfer_<space>_<instanceId>` (stream
`OBJ_cotal_xfer_<space>_<instanceId>`): file storage, `discard=new`, `max_age=0`, rollup headers and
Direct Get allowed, every other limit `-1`. An object is named `sha256:<hex>` for the transcript's
digest and is written in the stock Object Store layout with its `nuid` set to `<hex>`, so every
attempt at the same bytes writes one chunk subject, `$O.<bucket>.C.<hex>`. Each chunk is a
JetStream publish carrying `Cotal-Offset` (transcript bytes through this chunk), `Cotal-Chunk`
(chunks through this chunk) and `Nats-Expected-Last-Subject-Sequence` (the previous chunk's stream
sequence, `0` for the first); the acknowledged chain is the upload's only checkpoint, and a writer
continues from its last chunk. The commit is the stock meta record, published with `Nats-Rollup:
sub` and an expected last subject sequence. The target manager stages a committed object, verified
against its digest, removes the object whole, and removes any transfer idle for ten minutes; no
message expires by age.

Channel **live** delivery is a native core-NATS subscription to `cotal.<space>.chat.*.*.<channel>`
(wildcard sender owner+actor) bounded by `sub.allow` (§9), not a durable consumer; join/leave is the
subscribe/unsubscribe and needs no privileged mediation. The legacy v0.2 `chat_<owner>-<actor>`
live-tail durable is removed from this binding (it MAY coexist transiently during migration behind
`id` dedup, but is not part of the contract).

Durable consumers. Per-instance durables are keyed on the principal's **dash-form** `<owner>-<actor>`
(a `.` is illegal in a durable name; see §2), so a durable name-scopes to exactly one principal:

| Durable | Stream | Filter | Policy |
| --- | --- | --- | --- |
| `chathist_<owner>-<actor>-<uid>` | CHAT, or EXT for a plugin channel (§7.1) | one `cotal.<space>.chat.*.*.<channel>` per read, or on EXT one `cotal.<space>.ext.*.*.<plugin>.<resource...>` | transient single-filter consumer for history reads (join-backfill / focus-recall); created per read scoped to one channel in `allowSubscribe`, then deleted; `AckNone`. History is ACL-bounded by the pinned filter, not membership-gated (§7, §9) |
| `dm_<owner>-<actor>-<uid>` | DM | `cotal.<space>.inst.<owner>.<actor>.>` | provisioner-created in auth mode at lifecycle activation; bind only; `DeliverPolicy.ByStartSequence` with `OptStartSeq = activationFrontier + 1`, where the **activation frontier** is the DM-stream's last sequence captured at activation (`0` on an empty stream, so the start is `1`): `ByStartSequence` is inclusive and the lifecycle interval is half-open, so the consumer starts strictly AFTER the frontier, never `All`, which would replay a recycled alias's history and the inactive-gap backlog; `AckExplicit`; `ack_wait=60000ms` |
| `svc_<role>` | TASK | `cotal.<space>.svc.<role>.>` | provisioner-created in auth mode; bind only; `AckExplicit`; `ack_wait=60000ms`. **Intentionally role-shared, not lifecycle-scoped**: anycast work belongs to the role, and successive holders draining one pool is the contract |

From v0.4, each lifecycle's durable state lives in the **half-open interval**
`(activationFrontier, retirementFrontier]` per stream: consumers start strictly after the
activation frontier (`OptStartSeq = frontier + 1`, table above; the frontier is captured
AFTER any inactive alias gap), and terminal retirement records the
retirement frontier before the alias is freed, so a successor lifecycle never receives the
predecessor's pending backlog nor messages published while no lifecycle was active (§13.1).

A client MAY read its DM inbox with nothing but its own `dm_<owner>-<actor>-<uid>` durable. Such a
reader MUST bind only an existing durable and MUST NOT create one; a missing durable is a refusal,
not a fallback to any other credential or read path. It MUST apply the §5 sender check before any
handler sees a message. Its native requests are CONSUMER.INFO and MSG.NEXT on that durable plus
acks under `$JS.ACK.<DM>.<durable>.>`; it needs no presence, registry, channel, delivery, history
or account-level JetStream row. The credential profile for such a reader is not defined here.

Per-instance durable names use the principal's dash-form `<owner>-<actor>` (both tokens
fail-loud-validated, not lossily sanitized), so a durable name-scopes to exactly one principal (§2).
The authenticated wire identity is the principal, not the connection nkey. From v0.4, in auth mode,
per-instance durable state is additionally **lifecycle-scoped** (§13.1): durable consumer names,
pending delivery cursors, membership rows, and ACL/ledger rows key on
`(principal, lifecycleUid)` (dash-form `<owner>-<actor>-<lifecycleUid>`), terminal retirement
records per-stream sequence cutoffs before an alias is reused, and a same-name successor
inherits none of its predecessor's pending state: its consumers start after its OWN
activation frontier (which is ≥ the predecessor's retirement cutoff), the cutoffs bound the
predecessor's interval, they are never the successor's start.

A host MAY resolve an approved offline agent name for a signed-in sender within the sender's own
space and owner. Presence expiry alone MUST NOT retire an address. The issuer MUST NOT resolve an
ambiguous name, a closed conversation retained for its children, or a retired lifecycle. No lookup
may return credentials. This lookup is optional; a sender without it MUST NOT guess a principal.

In the JetStream binding, the issuer records a positive DM stream sequence for an activation marker
on `cotal.<space>.inst.dm-fence.<owner>-<actor>-<lifecycleUid>`. The marker is not a DM. Before
activating a successor, the issuer MUST invalidate the predecessor's marker. Before releasing the
new address or credentials, it MUST verify that the successor's original inbox starts strictly
after the new activation marker. Binding again to the same durable does not move its start. A
restore may recreate the durable at a later acknowledgement checkpoint. That checkpoint does not
prove when the address was issued. Before admitting senders to a restored DM stream, the host MUST
reconcile its restored markers with current issuer state and invalidate any superseded revisions.
Closing the address MUST invalidate it even if the host keeps other resources for children. A host
that cannot enforce these conditions across issuance, retirement and restore MUST NOT enable lookup.

The sender publishes the DM on the ordinary unicast subject under its own identity. The broker MUST
compare the current sequence of the recipient's marker with the resolved sequence in the same
operation that appends the DM. A failed comparison stores nothing. A missing marker, an uncertain
lookup, or a broker refusal MUST NOT lead to an unconditional send. A storage acknowledgement does
not confirm delivery; a missing acknowledgement leaves the outcome unknown.

**Durable backstop (§4).** The per-subscriber durable copy is a delivery contract, not a pinned
layout: each member has a private durable store, written on publish for a `durable` channel's current
members and, for an `@mention` on a `live` channel, for each mentioned target authorized to read that
channel (its `allowSubscribe` covers it), so an authorized but offline target still receives it. A
plugin channel (§7.1) writes no such copy. The
agent holds **no content-bearing read** on this mixed store. A **trusted reader** (the server-side
delivery daemon) pulls each pending entry, re-authorizes `(instance, channel, message)` against the
member's **current read ACL** and, for `durable`-channel fan-out entries, its **membership interval**
(the message's CHAT sequence is `> joinCursor` and `≤ leaveCursor`; §7), not a current-member boolean,
so a pre-leave entry stays deliverable and a post-`leaveCursor` one does not,
and delivers each authorized copy to the member over an **at-least-once** handoff (its own
`dlv_<owner>-<actor>-<uid>` DELIVER consumer when that lifecycle's `allowSubscribe` is nonempty,
carrying the same ack semantics, not a fire-and-forget publish). A lifecycle with an empty
`allowSubscribe` has no authorized channel copy, so the reference MUST NOT provision that consumer
or grant its fetch and ack rows. Its credential keeps the info row on its own consumer name, because
a client older than 0.163.0 asks it during start and needs the answer that the consumer is absent.
Raising the ACL from empty to nonempty provisions it with `DeliverPolicy.All`.
The trusted reader MUST NOT ack or
delete the backstop entry until the member has confirmed the copy was surfaced or handled (or it has
been transferred to an equivalent per-member at-least-once mechanism with the same ack semantics); on a
downstream nak, timeout, or crash before that confirmation, the entry remains pending and redelivers, so
a crash between the `dlv` handoff and the member surfacing the message cannot lose it, and `durable`
stays at-least-once end-to-end, not maybe-once. Content
for a channel dropped from the ACL, or (for a durable channel) left, is never surfaced (at-least-once for
the member within retention; **leave is a hard read boundary for the backstop**); a `live`-channel
`@mention` copy is delivered and `id`-deduped the same way. The read MUST run in this trusted component
the agent cannot bypass, because a self-bound consumer has no server-side per-message ACL/membership
filter. The store's stream/subject layout, the fan-out writer, the trusted reader, and the membership
registry are reference-implementation, not normative; a conformant deployment MAY realize the backstop
differently as long as the §4 guarantee and the §9 checks hold.

In the reference, fan-out writes a post on a concrete channel for every member whose row is that
channel or a family covering it, and each copy's `Nats-Msg-Id` is `<id>:<principal>:<lifecycleUid>`,
so the covering rows of one member collapse into one copy within the duplicate window. The
reference's INBOX and DLV streams share one operator-set limit, with the parts and bounds of the
history limits above, except that an age is at least 2 hours, their duplicate window. A subject there
is one member lifecycle. A new space starts with no age limit and 1000 copies per lifecycle, and setting
up an existing space leaves the limit as it is. They are two streams, so a change that stops partway can leave them on different limits. A member's `dlv`
subject keeps its newest copies up to that count (`discard=Old`), delivered ones included, and the
broker reports no discard. The trusted writer stamps each copy with the DLV count in force when it
wrote the copy, in a `Cotal-Delivery-Limit` header holding a whole number or `none`; the reference
reads the count at most 5 seconds before the write. A copy without the header comes from a writer that
predates it, whose count was always 1000, so its count is 1000. A client that receives a backstop copy
with its stamped count minus one, or more, copies still pending behind it SHOULD tell the member that
earlier copies may have been dropped, and that ACL-bounded history may still hold them; a copy stamped
`none` never does. The stamp is the count when the copy was written, so the notice covers evictions
under that count. Lowering the count, or an age expiring copies, removes copies without a notice to
the member; the reference shows the operator what such a change removes before it is made.

The absence of a usable receiver dedup key does not relax acknowledgement ownership: a
JetStream-consumed copy with `id: ""` that is surfaced or handled MUST be acknowledged
independently. The reference fan-out and transfer publishes carry no `Nats-Msg-Id` for an
`id: ""` message, so id-less messages are not publish-deduplicated on the durable plane.

Publishers MUST publish channel, unicast, and anycast delivery messages through JetStream and set
the JetStream message id to `CotalMessage.id` (`Nats-Msg-Id` on the wire). A JetStream publish is
an ordinary subject publish that the stream also captures, so the same message reaches core
subscribers live (§4 `live`) and is retained for history and the durable backstop in one publish;
the publish path is unchanged from v0.2; only the live *read* moves to a core subscription.
Ack/nak/term semantics apply to JetStream-consumed copies (history, DM, anycast, and the durable
backstop): receivers MUST ack only after a message has actually been surfaced or handled, MAY nak
transient failures, and MUST term permanently invalid messages. The at-most-once `live` copy is not
acked. A receiver still handling a copy MAY restart its ack wait with JetStream's in-progress ack
(`+WPI`). An ack or in-progress ack addresses the stream sequence rather than one delivery of it,
so a receiver SHOULD stop renewing a copy once its ack wait may have run out since the last
renewal, because the broker may by then have delivered that sequence to another consumer.

History on join uses the pinned single-filter `chathist_<owner>-<actor>-<uid>` consumer create above, bounded to
`allowSubscribe`; agents are not granted unfiltered Direct Get. DM and TASK MUST NOT enable Direct Get
because it would bypass the consumer-create deny that is part of the confidentiality boundary.

KV buckets are also streams and are pre-created:

| Bucket | Holds | TTL |
| --- | --- | --- |
| `cotal_presence_<space>` | presence (§6), Memory storage | 6000 ms |
| `cotal_channels_<space>` | channel registry (§7), File storage | none |
| `cotal_membership_<space>` | derived channel-membership feed (below), Memory storage, history 1 per key, maximum value 262144 bytes, no global byte reservation | none |
| `cotal_anycast_<space>` | anycast request records (§8.1), File storage, history 1 per key, maximum value 65536 bytes, no global byte reservation | none |

**Derived channel-membership feed (observability).** `cotal_membership_<space>` is a per-agent
(key = `card.id`) derived view of who is subscribed to each channel: the **union** of an agent's
`live` core-subscriptions (read by a privileged daemon from the broker's connection view) and its
`durable` memberships (the members registry), each value `{ live: string[], durable: string[],
observedAt }` with `live` keeping subscription patterns (wildcards) the consumer expands at read time,
and `durable` keeping a family row as recorded (`team.>`, §7).
The backing KV keeps one message per agent key and limits each serialized value to 262144 bytes. It
uses Memory storage and its global `max_bytes` is unlimited (`-1`). It is derived from the broker
connection view plus the File-backed members registry and is rebuilt completely before a fresh
heartbeat is stamped. The delivery and manager lease buckets remain File-backed because their KV
sequences are fencing tokens across broker restarts. A missing File lease bucket is lost state and
MUST be refused, not recreated as if it were an empty lease history.
It exists so an observer can show silent readers and `live`-channel membership without a broker-admin
credential in the dashboard tier; it is written by a scoped privileged daemon and read only by the
admin/observer profile and by the `deployer` and `teardown` operator credentials, which check a
manifest's channels for other members. It is **DISPLAY-ONLY and broker-derived**: it MUST NOT be an
input to any delivery, ACL, or authorization decision (authority for those stays the broker's
`sub.allow` and the members registry), and it is not part of the normative wire contract a client
must implement.

The reference SDK's `EndpointOptions.omitFromLiveMembership` marks a connection as an observer.
A marked static-auth connection uses the NATS connection name `cotal:observer/<name>`. A marked
user-auth connection uses the principal-bound name in §10 with an underscore followed by 25 lowercase
base36 characters as its nonce. The feed writer recognizes this marker on the connection's own
principal and also recognizes legacy names starting with `ibx_observer_`. The markers exclude only
the connection's live subscriptions. They do not change grants, durable memberships, or the feed
record format.

### 8.1 Anycast request status

This subsection applies in auth mode. There the delivery daemon (the `delivery` profile, Appendix
B) keeps a record of each anycast request that a holder took or that its sender cancelled, and a
holder takes each role request before it shows it. The sender gets a notice naming the holder that
took the request, can read its status, and can cancel it while it waits. An open mesh runs no
delivery daemon, so anycast there behaves as §4 says and a client MUST refuse a status read or a
cancel.

**Take.** A holder takes a request that its `svc_<role>` consumer delivered with a core request on
`cotal.<space>.take.<role>.<owner>.<actor>`, for its own role and principal, whose reply subject is
`<take subject>.reply.<uuid>`. The daemon drops a take with any other reply target unanswered. The
body is `{ from: { id, name }, seq, id, count, epoch }`: `seq` is the request's `TASK_<space>`
stream sequence, `id` is its `CotalMessage.id`, `count` is the broker's delivery count for the copy
the holder holds, 1 on the first delivery, and `epoch` is the stream's creation time as the holder
last read it: when it bound the consumer that delivered the copy, or again after a `mismatch`.
`from.name` is the holder's display name: well-formed UTF-16 on a single line of at most 128
characters, with no surrounding
whitespace, `/` or `\`. The daemon takes the role from the subject and the holder from the subject's sender tokens, and refuses
a body whose `from.id` is another principal or whose `from.name` breaks those rules. It reads the
request stored at `seq` with `STREAM.MSG.GET`, a leader-served read, and reads the stream's creation
time before and after it, retrying when a stream recreation fell between them. A take whose `epoch`
is not that creation time is refused `mismatch`, so a copy from a stream since recreated cannot
take a newer request stored at the same `seq`. It answers `{ ok: true }` or
`{ ok: false, code, error }`:

| `code` | Meaning | Holder |
| --- | --- | --- |
| `cancelled` | the sender cancelled the request | forgets its copy |
| `taken` | a take at this delivery count or a later one holds the request | forgets its copy |
| `gone` | nothing is stored at `seq`, and no cancel is recorded | forgets its copy |
| `mismatch` | the request at `seq` is not this role and id, the copy is from an older stream, or the take is malformed | reads the creation time again, naks its copy if that time moved, and forgets it |
| `busy` | the daemon could not decide the take now | keeps its copy and asks again later |

A holder MUST NOT show a role request until a take of the copy it holds returns `ok`, and it takes
a request only when it is about to show it, because a take ends the sender's chance to cancel. A
host that shows part of its inbox chooses what it will show first and takes only the requests in
that choice. A count, a wake or a preview never takes; only a read that shows bodies does. A holder forgets a
refused copy without acking it: a cancelled request is already deleted, and one another holder took
stays with that holder. After a `mismatch` it reads the stream's creation time again. When that time
differs from the copy's `epoch`, the consumer is on a recreated stream, so it naks the copy first and
the broker delivers it again at once, carrying the new time. A redelivery that mismatches again
carries the time just read, so it is forgotten and not nakked. It restarts the copy's ack wait
(`+WPI`) before it asks, and once the take returns it shows the request only if it still holds that
copy, with the same delivery count, an ack
wait that has not run out, and no reconnect since it asked. Otherwise it takes the newer copy. A
request taken and not yet shown when the holder's connection drops is taken again before it is
shown, and so is one whose take is still waiting for its answer then. A read after the drop asks
again on the new link rather than waiting on that take, and a take whose connection closes ends with
it. A holder asks for no take while its connection is down, so a read then is offered none of its
held requests, and once the connection is back the holder tells its host about each one again. A
held request keeps its place in the order the holder received its messages, so it is offered, and
once taken shown, where it arrived. A host that shows its inbox one batch at a time MAY fill a full
batch with role requests before the channel posts that arrived ahead of them.

**Record.** The daemon keeps one row per request in `cotal_anycast_<space>` (history 1, no TTL)
under the key `r.<epoch>.<seq>`, where `<epoch>` is the `TASK_<space>` stream's creation time
with every character outside `[0-9A-Za-z]` removed. A recreated stream reuses sequences, and its
requests never match an older row. A row holds the request's id, role and sender, read from the
stored request, and its state: `taken` with the taker, its delivery count and the time, or
`cancelled`. A row's first write is a create-if-absent and every later write is a CAS on its
revision, so a take and a cancel that race for one request cannot both win. A take is decided
against the row:

- With no row, the take wins and the row becomes `taken` by this holder.
- The same holder at the same count wins again, with no write.
- A higher delivery count moves the take to that holder. When the holder changes, the row keeps the
  previous one.
- Any other take is refused `taken`, and a take of a cancelled request is refused `cancelled`.

The daemon removes a row a day after it first finds the request off the queue, and never while the
request is queued. It checks every row when it starts and every ten minutes after.

**Restore.** A backup does not hold `cotal_anycast_<space>`: it is control state and comes back
empty. A restore recreates `TASK_<space>` with a new creation time, so no row written before it
could match a restored request. The restore brings back the requests the queue held when the backup
was made and recreates its consumers from checkpoints, so their delivery counts start over. A
request a holder had taken and not yet acked by then is on the queue again, including one that
holder finished and acked after the backup. The broker delivers it again at delivery count 1, as it
redelivers any request left unacked, and any holder of the role may take it and do the work again.
Its status reads `waiting` until that take. The redelivery is the work queue's own behavior, and the
records change only what the sender reads.

**Status and cancel.** A sender reads or cancels one of its own requests with the `anycastStatus`
and `anycastCancel` ops of the `delivery` control service. The arguments are `{ seq, id? }`: `seq`
is the stream sequence the send's publish ack returned, and `id`, when given, limits the answer to
that request. The caller is the authenticated subject sender, and a request whose stored or
recorded sender is another principal reads `unknown`. The reply `data` is one of:

- `{ state: "waiting", seq, role }`: the request is on the queue and has no row. No holder that
  follows this subsection has shown it, though it may sit unshown in a holder's buffer.
- `{ state: "taken", seq, role, taker: { id, name }, previous?, at }`: `previous` names the holder
  the take moved from, and `at` is the time of the take in milliseconds.
- `{ state: "cancelled", seq, role, removal }`: `removal` is `pending` while the daemon has not
  finished deleting the request, `deleted` once it has, and `already-gone` when the request had left
  the queue before the daemon could delete it: an earlier delete whose reply was lost removed it,
  the stream was recreated, or a holder that does not take acked it.
- `{ state: "unknown", seq }`: there is no row, and nothing of the caller's is on the queue at
  `seq`.

A cancel succeeds only while the request waits. The daemon creates a `cancelled` row with
`removal: "pending"`, reads the stream's creation time, deletes the request from `TASK_<space>` by
seq when that time still matches the row, and records how the request left. A cancel of a request a holder took is refused,
and its reply is the `taken` status, which names the taker. A cancel retried after a lost reply
finishes a removal the first attempt left pending. A third op, `anycastTakes`, answers
`{ takes: true }`. A holder whose take finds no responder calls it to tell an older daemon, which
answers the op as not supported, from a daemon that is not running.

**Notice.** When a take wins with no row, and when a take moves to a different holder, the daemon
sends the request's sender a DM from its own principal. The message has a text part and a data part
`{ "cotalAnycastNotice": { seq, role, event, taker, previous? } }`, where `event` is `taken` or
`redelivered`. Its `id`, which is also its JetStream message id, is `anycast.<epoch>.<seq>.<rev>`
for the row's transition counter `<rev>`, so a resend after a crash is dropped as a duplicate. The
row keeps the notices it owes until each is published. A receiver MUST treat a DM as a notice only
when its sender is the principal that holds the space's delivery lease; a DM from anyone else that
carries the data part is an ordinary DM. The check is on the principal and not on the lease's
incarnation, because a daemon that restarts sends the notices an earlier run left owed. A notice is
not a question and needs no answer.

**A holder that cannot take.** On an auth mesh a holder keeps a role request unshown and asks again
later when its take gets no answer, a `busy` answer, an older daemon's answer that the take rail is
not supported, or a broker permission error, which means its credential was minted before the take
grant existed. It reports the cause to its operator: a delivery daemon to restart at this version, a
seat to respawn for a current credential, or no daemon running. A held copy is renewed only when the
holder asks again, so its ack wait can run out, and the broker then redelivers the request.

**Limits.**

- A take records that the holder's connector was about to show the request. It does not record that
  the agent read it, started it or finished it. Anycast does not follow work to its end; a workflow
  run (§14) does.
- The daemon cannot verify a delivery count, so a holder of the role can claim a later delivery and
  move a take to itself. The sender then gets a `redelivered` notice.
- A holder whose connector predates this subsection shows requests without a take. Such a request
  reads `waiting` until that holder acks it and `unknown` after, and a cancel can find it
  `already-gone`.
- A seq names whatever the queue stores there now. After a stream recreation a bare seq can name a
  newer request from the same sender; giving `id` rules that out.
- JetStream deletes a message by stream and seq, with no condition on the stream's creation time.
  If `TASK_<space>` is deleted and recreated between the daemon's read of that time and its delete,
  the delete removes whatever request the new stream stores at that seq, and the cancel reads
  `deleted`. Before deleting or recreating the stream, an operator stops every delivery daemon
  that serves the space and waits until each has exited and its broker connection has closed, so no
  delete is still in flight, then starts the daemon against the new stream. A removal left pending
  then reads `already-gone`.

---

## 9. NATS + JetStream security and authorization

**Login discovery names.** A provider's root `/.well-known/cotal-mesh` document MAY
carry an optional top-level `discoveryNames` array of canonical lowercase DNS hostnames
(without a scheme, port, path, IP literal or trailing dot). A client resolving a typed
name MUST fetch its document over HTTPS without credentials or redirects, then fetch
the root document at the declared `userAuth.idp.issuer` origin under the same rules.
The documents MUST agree on `userAuth.idp.issuer` and `audience`. The typed root's
`userAuth.idp.url` MUST be HTTPS on the typed name's origin or equal the issuer
root's complete IdP URL. A different third-origin URL MUST be refused before device
approval. The client MUST retain the typed root's IdP pins. Unless the
typed name is the issuer's own hostname, the issuer's own root MUST list it in
`discoveryNames`. An unlisted name MUST be refused before requesting device approval,
with both the typed name and issuer origin identified. The approved account MUST
match the resolved issuer and audience before persistence. The name is discovery
only: login storage and catalog account binding use the resolved IdP URL. This does
not change endpoint origin checks or move existing registrations. The issuer and
IdP URL MAY have different origins. Discovery clients MUST bound each response's
elapsed time and decoded size. The reference client uses five seconds and 64 KiB.

**On by default.** A space is provisioned with decentralized JWT auth. Open unauthenticated
dev mode is available but out of scope for the security claims here. *(Informative
operator-facing views of this section: [docs/identity-authority.mdx](docs/identity-authority.mdx),
[docs/channels-and-permissions.mdx](docs/channels-and-permissions.mdx); the threat model is
[docs/security.mdx](docs/security.mdx).)*

- **Account = space, user = agent.** A space is one NATS account. The **broker's** operator signs
  the account; an account signing key mints per-agent user JWTs. A broker (one nats-server trust
  root: one operator, one system account) MAY host several spaces — one account per space, every
  account signed by that one operator. Broker trust is therefore per-broker, never per-space: a
  space owns only its own account and references the broker's operator, and rotating or replacing
  broker trust is intrinsically broker-wide - it affects every tenant on the broker at once and
  cannot be scoped to a single space.
- **Profiles are default-deny allow-lists.** Subject, stream, durable, and KV names are built
  from the same builders as §3 and §8. Exact profile shapes are in Appendix B.
- **An agent's channel scope is three concepts**, each a list of channel names or wildcard
  subtrees (`team.>`): `subscribe`, the active read set, the channels it subscribes to at boot
  (now native core subscriptions; mutable at runtime by direct subscribe/unsubscribe with no
  mediation); it MUST be a subset of `allowSubscribe`, and a pattern in it is a subset only when one
  `allowSubscribe` entry contains it (`perm.*` does not contain `perm.>`). `allowSubscribe`, the read **ACL**, the
  channels it MAY read (default = `subscribe`), minted as native `sub.allow` subscribe grants over
  `cotal.<space>.chat.*.*.<channel>` (wildcards preserved, so an open ACL needs no enumeration) and
  as the matching per-channel history-consumer create grants. `allowPublish`, the post **ACL**,
  the channels it may publish to; **default-deny** (a chat publish grant is minted only for a
  declared channel).

Every grant below is keyed on the agent's **principal** `<owner>.<actor>` (§2), except the reply
inbox, which is keyed on the **connection** `<connId>`: the connection nkey (static mode) or the
client-chosen connection name (user mode, §10). This is the one place the wire identity and the connection
credential diverge (§2): the principal keys subjects/durables/presence; the connId keys the inbox.

| Profile | Application publish | Read surface | Notes |
| --- | --- | --- | --- |
| `agent` | own `chat.<owner>.<actor>.<ch>` for each `allowPublish` channel (post ACL, default-deny), `inst.*.*.<owner>.<actor>`, `svc.*.<owner>.<actor>`; endpoint request forms per minted capability (`ep.one`/`ep.all`/`ep.inst` with the capability's authz-mode/target pattern, caller triple `<owner>.<actor>.<uid>` pinned; `describe` by default; `epj` submissions for journaled capabilities; §13.9); own presence key | own `_INBOX_<connId>.>` + own endpoint reply rail (`ep.reply.*.*.*.<owner>.<actor>.<uid>.*`, exact arity); channel live tail via native `sub.allow` subscriptions to `chat.*.*.<channel>` per `allowSubscribe` (wildcards preserved); `STREAM.INFO` (stream-level state only, no body read) on `CHAT` and the world-readable KVs, plus `TASK` when the credential carries a `role`; presence and channel-registry KV watches, including create/info of their client-managed ordered consumers on those two streams only, and no `CONSUMER.DELETE` on either; CHAT history via single-filter `chathist_<owner>-<actor>-<uid>` creates, one per `allowSubscribe` channel (ACL-bounded); a credential minted from an interactive ledger row also subscribes `chat.<owner>.*.events.<owner>.*` and holds one `chathist_` create with that filter (§13.21); own lifecycle-scoped `dm_…`/`svc_…` bind-only; durable backstop via own bind-only lifecycle-scoped `dlv_…` DELIVER consumer, **no** grant on the mixed pre-auth fan-out stream; granted record-key/event-topic read subtrees per capability | read bounded by `allowSubscribe`; no watch-consumer delete: the broker removes a watch's ordered consumer at its inactive threshold, and a client treats a refused delete of its own watch consumer as that outcome (Appendix B); durable copies re-authorized (current ACL + membership + lifecycle) by the trusted reader before the `dlv` handoff; no Direct Get; DM/TASK/DLV create denied. The `manager-caller` view narrows this endpoint control set to `ep.inst.manager.<managerInstanceId>.<command>` only, plus the exact instance `describe`, contract reads, own reply/progress rows, and own inbox. It carries no agent messaging, delivery, class, or scatter rows. When the actor holds `spawn`, the view also carries `status`, `models`, `resolve-cwd`, `list-dir`, `harness-commands` and `ps` on that instance. The first five are the reads a launch there needs. `ps` lists the caller's own agents, because the manager bounds it to the caller's owner unless the caller holds `admin`. When the actor holds `admin`, the view also carries the operator instrument set on that instance, which includes these reads and `slots`. No other scope adds any of them, and no view gains `slots` from `spawn`. A view minted from an interactive ledger row carries `inspect` and `ps` on that instance whatever its scope, and owner-mode `despawn`, `attach`, `input` and `interrupt`, the target owner pinned to the caller's own (§13.21). When that row's scope holds `spawn`, the view also carries `harness-sessions` on that instance (§13.22); no other view carries it. |
| `observer` | none | chat, CHAT history, presence, channel registry | DMs invisible |
| `admin` | none | whole space live tap plus DM history | plaintext god-view, opt-in |
| `transfer-writer` | one carried transcript's chunk and meta subjects in one manager instance's transfer bucket (§8) | a last-message Direct Get on those two subjects | one-shot per CLI call, minted after the transcript is hashed; no consumer and no other object |
| `dm-reader` | `CONSUMER.INFO` and `CONSUMER.MSG.NEXT` on its own lifecycle-scoped `dm_…`, and its `$JS.ACK` subtree | own `_INBOX_<connId>.>` | no message publish, presence, channel, CHAT, `dlv_`, `$JS.API.INFO` or stream INFO row; bound to the bearer's expiry |
| `agent-caller` | the principal-route `owner` row for each command the `agent` cluster admits with `owner`, over the agents under its own owner (§13.21) | own `_INBOX_<connId>.>` and its own principal-route reply read | static mint only, with a lifecycle UID; no presence, channel, delivery or serve row |
| `transfer-reader` | the stock delete marker on its own transfer bucket's meta subjects | its own `OBJ_cotal_xfer_<space>_<instanceId>` stream: info, message get, its push consumer, purge | one-shot per `transcript-receive` or sweep; no other instance's bucket |
| `presence-keeper` | `$KV.cotal_presence_<space>.<owner>.<actor>` for one target alias and `$JS.API.INFO` | own `_INBOX_<connId>.>` only | one-shot, one-hour default; the broker checks the subject, not the KV operation, payload, or target lifecycle (§13.6, Appendix B) |
| scoped host profiles | least-privilege per function | least-privilege per function | The former allow-all `manager` is **deleted**; its host duties split into scoped, single-function creds (`supervisor`, `provisioner`, `delivery`, `membership-rw`, `operator`, `purger`, `teardown`, `channel-writer`, …). No allow-all credential exists. Appendix B summarizes them; the concrete grant lists are **generated from the §13.9 ownership matrix** into `provision.ts` (the matrix is the single oracle; `provision.ts` is its artifact, Appendix B its summary). |

A Manager with explicit `execution: "none"` MUST construct no Runtime or connector workload.
It MAY use the existing genuine auth-local authority path, or the existing pooled signerless
remote authority path. These authority paths MUST NOT be mixed. A local NONE instance MUST
require its hosting user-auth marker, signing trust and user-mode mesh record before binding.
Its persisted native instance, serve principal, owner checks and registration gates are unchanged.
Execution capability MUST be immutable per instance; an existing unclassified local identity or
retained seat/turn inventory MUST refuse NONE admission. Startup MUST NOT silently convert a
runtime instance or adopt a sibling's workload.

NONE status MUST report no runtime, custody, class spawn, workflow hosting or terminal sessions.
Launch and workflow requests MUST refuse before allocation or workload effects. Launch reads
MUST refuse before resolving a Runtime, connector or host path. Targeted requests retain normal
lifecycle-mapping validation; an instance with no managed mapping does not fabricate a target.
NONE MUST refuse model inspection before connector or harness resolution. Caller-driven persona,
history purge, transcript transfer, preservation, resume, turn-yield, cancellation and self-stop
writes MUST refuse before their effects. NONE MUST NOT start a transcript receiver or sweep.
Native registration, lease, credential renewal, session-ledger and goal maintenance MAY still
write their own control state autonomously; NONE is not a read-only broker or filesystem mode.
Native ps remains this instance's managed map, not a presence or HTTP-session inventory.

The `resolve-cwd` launch read is limited by execution mode. A manager whose runtime delegates
seats outside its host MUST refuse it with `failed-precondition` before any filesystem lookup.
The refusal MUST be independent of the requested path's existence, type and symlink target,
and MUST NOT return a host name or canonical path. Such a runtime cannot use a manager-host cwd.

The `list-dir` command is an untargeted ephemeral `manager.spawn` launch read. It MUST be
minted alongside `resolve-cwd` in operator instruments and spawn-scoped instance-pinned
manager-caller views, but MUST NOT be added to standing agent spawn or workflow placement grants.
Its closed input is `{path?: string, includeHidden?: boolean, limit?: integer}`. An absent path
selects the Manager user's home directory; a supplied path MUST be absolute. The limit defaults
to 200 and MUST be between 1 and 1000. Hidden means dot-prefixed names and defaults to excluded.
Its closed output is `{path: string, parent: string | null, directories: {name: string,
symlink: boolean}[], truncated: boolean, roots: string[]}`. Path MUST be canonical, parent MUST
be null at a filesystem root, and directories MUST contain only child directories sorted by
locale-independent string order and bounded by limit. Truncated MUST state whether further
matching entries exist. The response MUST NOT contain file names, contents, sizes or timestamps.
Directory symlinks MUST be marked; explicitly navigating one MUST return its canonical target
path. Broken and non-directory symlinks MUST be omitted. Roots MUST list existing drive roots on
Windows (a root whose inspection fails MUST be omitted), `/` and `/Volumes` on macOS, and `/` on other hosts. Invalid or inaccessible directories
MUST refuse with `failed-precondition`. Delegated execution MUST refuse before any filesystem
lookup with the same execution-mode refusal as `resolve-cwd`; NONE MUST refuse with `unimplemented`.
The Manager cluster revision is 57. The closed `spawn` input accepts optional boolean
`eventPayloads`; revision 48 rejects this field. Revision 50 required `permissionRequests` on every
`status.connectors` row. Revision 51 removes that field, and its closed status schema rejects a row
that carries it. Revision 52 requires `prompts` on every `status.connectors` row (§13.7), and the
closed status schema of revision 51 rejects a row that carries it.
Revision 53 adds the targeted `interrupt` command. It takes no input, writes the
interrupt key the seat's connector declares into the seat's terminal, and answers `{ name }`. It is
granted as `input` is: to operator credentials, and in owner mode to a person's own manager-caller
view (§13.21). It refuses with `unimplemented` when the connector declares no key or the runtime owns
no terminal input.
Revision 54 adds the `harness-commands` launch read, the `spawn` input field `firstCommand` and the
acceptance field `firstCommand.id`. They are defined with the agent's commands (§13.22).
Revision 55 adds optional boolean `autoName` to the closed `spawn` input, and revision 54 rejects
it. `true` launches the seat to label itself from its first message (§13.22, labels from the first
message). A Manager MUST refuse it on a `once` spawn, and on a runtime that delegates seats outside
its host, before any enrollment. A Manager MUST NOT pass it again when it starts the same lifecycle
again.
Revision 56 adds the optional booleans `askPermissions` and `reasoningEvents` to the closed `spawn`
input and requires both on every `status.connectors` row (§13.7). The closed schemas of revision 55
reject either.
Revision 57 adds the optional `machine` to the closed `status` output (§13.9, Manager status
metadata). The closed status schema of revision 56 rejects it.
Revision 58 adds the `spawn` input field `modes`, a map of 1 to 32 mode ids to a boolean or a
non-empty option id. A model row in a `models` catalog MAY carry `isDefault`, `defaultVariant` and
`modes`, where a mode is `{ id, label, kind: "toggle", default: boolean }` or
`{ id, label, kind: "choice", options: [{ id, label }], default }`. At most one row is the default,
and each default MUST name one of its own variants or options. A mode MAY carry `unavailable`, a
non-empty reason the logged-in account cannot run it; a catalog with an empty reason is unreadable.
Before anything is minted, the Manager MUST refuse a `spawn` whose `variant` or `modes` the
connector's catalog does not list for the launched model, or for the default row when the spawn
names no model. It MUST refuse a `spawn` that turns an unavailable mode on, a toggle set to
`true` or a choice set to any option but its `default`, and the refusal MUST carry the reason. A
spawn that sets such a mode off, `false` or the choice's `default`, launches. It MUST also refuse
`modes` for a connector that does not render them, and for a runtime that starts seats outside its
host. It checks against the last catalog it
read and reads one only when it holds none for the harness files it would launch. A resumed seat
replays its recorded modes, and a connector that no longer renders them refuses the resume.
Revision 59 adds the `harness-sessions` launch read, defined with the agent's commands (§13.22,
saved sessions before launch), and the connector-owned `launchOptions["seat-mode"]` value it lists.
Every revision 58 command keeps its schemas, digests and capability. `spawn`'s schema is unchanged:
its `resume` MAY name an `ncs1_` handle, and its `launchOptions` MAY carry `seat-mode`.
Revision 62 adds an optional live `source` pin to `harness-sessions`. It changes no other command
or grant.
Revision 63 adds the optional `outline` request and the `outline` and `outlineUnreadable` reply
fields to `run-status`. It changes no other command or grant.
Revision 64 adds the optional `variant` to the closed `show-persona` output. It is the stored
template's variant, not the connector's default. The Manager MUST omit it if the template has no
variant. The command keeps its existing visibility rules, and `list-personas` is unchanged.
Revision 65 adds the optional `agents` field to a `run-status` step row: the handles
(`name#lifecycleUid`) of the agents the step produced or addressed. A settled `spawn` or
`participant` names the agent it made. A `turn`, `ask` or `monitor` names the agent it addressed
once its handler has bound it, and a `notify` names every agent it told. The field is read from
what the run already records, so a step recorded before its handler bound an agent has none. It
changes no other command or grant, and no one who may read a run.

On such a runtime, a caller-supplied persona `config` override MUST be refused before resolving,
checking or reading its host path. Every path shape MUST receive `failed-precondition` and the
same message: `delegated execution cannot use a manager-host persona config path; select a named persona`.
This applies to `resolve-agent` and `spawn`, including starts submitted through library or workflow
hosts. A named persona remains subject to the manager's catalog visibility rules. A validated
resolved manifest may use its own host-materialized persona resource; public requests MUST NOT
be able to supply that internal resolved authority as a config override.

DM and TASK confidentiality, and the CHAT read boundary, close the leak paths:

1. Replies and pull responses ride a per-connection inbox prefix, `_INBOX_<connId>.>`, which
   `sub.allow` permits alongside the agent's channel read grants (next item) and nothing else. In user
   mode the client picks `<connId>` (a nonce) and the callout scopes the inbox to it, so a
   wildcard-inbox subscribe that would sniff peers' DM deliveries is refused. Re-authorized durable
   copies do NOT ride the inbox; they ride the agent's own lifecycle-scoped `dlv_<owner>-<actor>-<uid>` DELIVER consumer
   (item 5, §8).
2. **Channel live reads are bounded by `sub.allow`.** `allowSubscribe` is minted as native subscribe
   grants over `cotal.<space>.chat.*.*.<channel>` (wildcards preserved); the broker refuses, per
   subscribe, any channel subject outside the ACL. There is no per-channel consumer name to confine,
   so an open ACL (`team.>`, `>`) grants selective single-channel join with no enumeration and no
   read-breakout. A `>` grant is read-all chat in the space by design (credential compromise reads
   all chat), so it suits trusted/local deployments, not least privilege.
3. A consumer create on the bare/multi-filter subject is not ACL-constrainable, so the provisioner
   pre-creates `dm_<owner>-<actor>-<uid>`, `svc_<role>`, and the per-member `dlv_<owner>-<actor>-<uid>` handoff
   durables. Agents bind their own `dm_…-<uid>`/`svc_<role>`/`dlv_…-<uid>` only (never
   create); the mixed pre-auth fan-out store is read by a trusted reader, not the agent (§8, item 5).
   Those bare/multi-filter create forms are not granted to agents (default-deny), with explicit
   create-denies on `DM_<space>`, `TASK_<space>`, and the `DLV` stream; on `CHAT_<space>` the only
   consumer-create an agent holds is the pinned single-filter history create (next item), so a broad
   CHAT create-deny is intentionally absent: it would also deny that pinned create.
4. CHAT history reads are bounded to `allowSubscribe`: a consumer create on the extended subject
   `$JS.API.CONSUMER.CREATE.<stream>.<name>.<filter>` carries a single filter the server pins to the
   request body, so an agent is granted exactly one such create-subject per `allowSubscribe` channel
   and can read history of no other channel. The unfiltered Direct Get grant is not given to agents.
5. **The durable backstop is read by a trusted reader, not the agent.** The agent holds no
   content-bearing read on the mixed pre-auth fan-out store; a trusted reader (the server-side delivery
   daemon) MUST re-authorize `(instance, channel, message)` against the member's current read ACL and,
   for `durable`-channel fan-out entries, its current membership, before handing the authorized
   copy off to the member's own lifecycle-scoped `dlv_<owner>-<actor>-<uid>` DELIVER consumer:
   broker ownership of an inbox ("this is agent A's") is not authorization, since the store can hold
   messages for channels A has since dropped from its ACL or left, and a self-bound consumer cannot
   filter per-message on membership. Fan-out-on-write is routing, not an authorization check; for a
   durable channel a `leave` is a hard read boundary on the backstop. History/backfill reads are instead
   self-served and bounded by the current read ACL (the pinned single-filter create above), consistent
   with the live read. An `@mention` durable copy is written only to a target authorized to read the
   channel, so `mentions` cannot carry content outside a target's read ACL.
6. **"Current read ACL" is the effective broker-accepted credential.** An ACL narrowing takes effect
   when the credential/permissions are updated and enforced by the broker (re-mint / reconnect /
   revocation), not as an instantaneous global value; until then an existing broad credential remains
   broad. Both the broker `sub.allow` checks and the trusted-reader re-checks are evaluated against that
   effective credential.

This binding provides containment and authenticity under a single trusted broker: an agent
can emit only as itself and only to its declared `allowPublish` channels, and read only its own
DMs and chat *content* within `allowSubscribe` (and, for `durable` content, its current
membership), enforced by the server. It does not provide
non-repudiation, does not survive an untrusted relay, and DMs are plaintext to the broker and
to `admin`. The read bound is on **content**, not metadata: agents hold `STREAM.INFO` on CHAT
(for the join watermark, the recall drop-marker, and channel-list counts), so a `subjects_filter`
query leaks chat subject *metadata* (channel names, sender ids, and per-subject counts) for
channels outside `allowSubscribe` (channel names are already public via the registry). A
credential minted with a `role` also holds it on TASK, under the same gate as that role's
`svc_<role>` bind grants, so a `subjects_filter` there leaks anycast subject metadata
(`svc.<role>.<owner>.<actor>`, who anycast which role) to an operator-chosen role profile. DM,
DLV, and EPC carry **no** agent `STREAM.INFO` grant: `subjects_filter` is a request-body field no
ACL can narrow to counts alone, so INFO there would enumerate who DMed whom, and no agent-side
reader needs it (§13.1 reaches DM and DLV by durable name, EPC by subject-scoped `DIRECT.GET`).
Hiding the remaining metadata is deferred strict-containment work.
See [docs/security.mdx](docs/security.mdx).

**Consumer-delivery confused deputy on the read grants.** A JetStream consumer delivers stored
bytes to a **caller-chosen destination the broker does NOT confine to the requester's
`pub.allow`**: a push consumer's `deliver_subject`, and a pull `MSG.NEXT`/`DIRECT.GET`
request's reply subject, are set in the request body and the server's internal client publishes
there regardless of the requester's publish permissions. The v0.3 read grants above,
CHAT-history `CONSUMER.CREATE`, the bind-only DM/DLV/TASK `MSG.NEXT`, and the KV watch creates
(Appendix B); therefore let an agent redirect content it may legitimately READ onto a subject
it may NOT publish to: e.g. replay a stored CHAT message whose `from.id` is another sender onto
`inst.<victim>.<thatSender>`, where the recipient derives the DM sender from the subject and
surfaces it as a genuine DM from a principal who never sent it. The §13.9 "Mediated reads" rule
applies here: **no untrusted agent holds a raw consumer `CREATE`/`MSG.NEXT` or `DIRECT.GET` on
`CHAT`/`DM`/`TASK`/`DLV` or the KV buckets**; those reads are served by the trusted
reader/mediator (§8) onto the agent's own confined rail. Which of these read paths require
mediation and which are provably safe depends on whether a redelivered message retains its
original captured subject and how the receiver's subject-derived kind check (§12) then
classifies it; the reference implementation determines this by test and pins the exact grants.
On the v0.3 rails without this mediation, read containment holds only against a *conforming*
client; the broker does not enforce it.
See [docs/security.mdx](docs/security.mdx).

---

## 10. Connection and onboarding

Join link grammar:

```text
cotal://[token@]host[:port]/space[?channel=a,b]      plaintext
cotals://[token@]host[:port]/space[?channel=a,b]     TLS required
cotal://user:pass@host/space                         user/password auth
```

- Default port is `4222`.
- `channel` and `channels` query parameters are equivalent comma-separated channel lists.
- Credentials in `userinfo` are parsed out and passed to the NATS client as connect options;
  they are not left inside the server URL.
- Bare `userinfo` with no `:` is a token. `user:pass` is username/password.
- `cotals://` means `nats://host:port` plus TLS-required connect options.
- Credentials (`creds`) are mutually exclusive with token and username/password auth.
- A client MUST set `inboxPrefix` to `_INBOX_<connId>` before any request, pull consumer, or KV
  watch operation, where `<connId>` is the connection identifier (the connection nkey in static
  mode; the client-chosen connection name in user mode).

A user-mode client sends `<owner>-<actor>-<nonce>` as its connection name. It reads `owner` and
`actor` from the bearer's `sub` and `act.actor` claims. The nonce consists of 8 to 128 ASCII
letters, digits or underscores, and the name is at most 255 characters. For this form the auth
callout MUST compare the owner and actor with the validated bearer before issuing a grant.
For compatibility it also accepts the legacy `[A-Za-z0-9_-]{8,120}` syntax for names not in the
principal-bound form. Both forms scope the reply grant to `_INBOX_<connId>.>`.

Authenticated onboarding has two bindings. **Out-of-band credential minting** provisions a per-agent
credential ahead of connect (the static path). **Auth-callout onboarding** validates a user bearer at
connect time and mints the scoped data-account JWT then (user mode, §2/§10): the client presents a
deny-all sentinel credential plus its bearer, the callout derives the owner+actor principal and grants,
and re-binds the connection into the data account. A space's callout requests are served inside that
space's dedicated auth account, so a responder holds one subscription per auth account it serves. One
process MAY serve several spaces, holding one such subscription and one set of signing keys per
space; a response for a space MUST be signed only with that space's keys, and a bearer MUST be
validated only against the issuer and audience of the space whose request it arrived on. A process
MAY likewise serve several spaces' exchange and JWKS, as one full auth service per space: each
space's exchange MUST be served on listeners of that space's own and mint only from that space's
keys and ledger, and each space keeps its own authority plane (§13.13). The owner-token *derivation* (how a bearer maps to
an owner token) is a pluggable identity adapter (any OIDC/IdP via a thin bridge), not fixed by this
contract; the callout *mechanism* and the resulting grants are. From v0.4 every minted connection also carries its **lifecycle UID** (§13.1): the manager
mints it for managed agents at provision, and the callout/exchange attaches it as a claim at
connect for user-mode connections, so the caller-UID token in every endpoint-rail grant is
authority-assigned, never client-chosen. Every bearer additionally carries its incarnation's
**root credential id** (`act.credentialId`, §13.1). The exchange ensures the ACTIVE
`cred.<lifecycleUid>.<credentialId>` ledger row exists BEFORE the bearer bytes are released
(the row durable first, the issuance-gate finalize CAS, the lifecycle head's current-root CAS
last), and the connect authority proves the presented id against the LIVE row, leader-served
from the shape-proved primary auth store: the row MUST be `active`, unexpired, and bound to the
connecting principal and lifecycle, and a root-issued credential MUST additionally equal the
lifecycle head's current root credential. A claimless bearer, a revoked, expired, or absent row,
and an unreadable authority store all DENY the connect. The root credential is
**incarnation-wide**: ONE `cred.<lifecycleUid>.<credentialId>` row per incarnation, re-stamped
(the same id) on every exchange for the incarnation's lifetime, never a fresh id per exchange.
Revoking that one row is the per-credential revocation lever and denies EVERY bearer of the
incarnation at the next connect (deny-new; evicting an already-live connection is the lifecycle
barriers' job, §13.1). Because the id is incarnation-stable, a crash after the head's current-root
CAS re-exports the SAME id on the next exchange (that id IS the incarnation's live root, so there
is nothing unobserved to revoke); the only pre-release crash window is a durable active-but-
unstamped row, which the head-equality check denies. Rotating an incarnation's root credential is
exclusively a lifecycle barrier's job, never a bare re-mint. A bearer MAY carry a server-authored
**view** claim, selected only by the exchange and re-authorized against the live grant ledger at
every connect. The callout then mints the connection as that closed profile instead of `agent`.

User bearer readers accept `ver: 1` and `ver: 2`. A version 2 bearer carries `act.agentUid`
alongside `act.lifecycleUid` and MUST NOT carry `act.view`. The agent UID is `ag_` followed by 26
lowercase base32 characters (`a-z2-7`). The agent UID is an identity reference, not proof of
authority. The existing signature, lifetime and connect-time authority checks still apply.
Malformed or unsupported bearer versions are refused. Issuers mint only `ver: 1` in this revision.

Elevated views such as `admin`, `purger`, `channel-writer`, and `deployer` remain human-only. The
narrowing `manager-caller` view MAY be minted by either the human or managed-agent exchange and is
served on both exchange faces. It adds no capability beyond what §9 lists for it: the reads of a `spawn` actor's view, the
operator instrument set of an `admin` actor's view, and, minted from an interactive ledger row, the
person's own agents' commands §13.21 lists. Its required `act.managerInstanceId` binds
every manager request to one exact live registered instance and is valid with no other view. The
exchange selects from read-only observations of manager issuance gates and service registrations.
It refuses zero or ambiguous candidates and refuses an unavailable owner-specific remote manager
rather than falling through to a co-located manager. An explicit selector must name a live candidate.
On the public exchange face, once the caller's credential and ledger actor grant have verified
(for a human exchange, the IdP JWT and the interactive actor grant; for an agent exchange, the
managed actor secret and its ledger row), a `manager-caller` request that fails only manager
selection MUST return its selection refusal reason on 401 without spending the per-peer probing
budget. The public face tracks those authenticated selection refusals in two rolling windows per
principal (derived owner for human exchanges, `owner.actor` for agent exchanges) keyed by
principal and request class (`pinned` when the request names `managerInstanceId`, `unpinned` when
it does not, never by the requested instance id): each class counts only its own selection
refusals and, once its window is full, refuses requests of that class (including ones that would
have succeeded) with 429 and that class's remedy before running manager selection, while leaving
the other class open. On the loopback face, an authenticated unpinned refusal caused by no live
manager or ambiguous candidates returns its own reason without spending the shared probing budget.
A trusted host composition MAY instead select its genuine local Manager up front for an unpinned
interactive human exchange. It MUST apply the same native local identity, open gate, serve principal,
registration revision and epoch checks, and MUST refuse an absent, unreadable or noncandidate local
Manager without reading or substituting remote candidates. This policy MUST NOT be request-selectable,
change explicit selectors, rebind managed or issued callers, or add command authority. Without the
host opt-in the default selection above is unchanged.
The auth service lists the same observations to a signed-in human at `POST /manager-instances` on
both faces: it verifies the same IdP proof, derives the owner the same way, and answers every manager
gate of that owner using the same candidate checks as selection. A listed candidate is registration evidence, not proof that the instance answers, and a
failed read is unavailable, never an empty list.
The `session-caller` view carries a required `act.session` claim `{endpoint, sessionId, epoch, exp}`
(exp in unix seconds) and is valid with no other view; `act.session` is valid only with it. It needs no
ledger scope: the redeemed §13.6 session grant is the authority. The human exchange accepts it only
together with a `sessionGrant` body (each without the other is a 400), and the trusted auth path MUST
leader-read the `session.<sessionId>` row from the dedicated sessions store before it signs. It MUST
refuse unless the row is `active`, `row.grantSig` equals the presented grant's signature, the row's
holder principal and lifecycle are the bearer's owner, actor and `lifecycleUid`, the endpoint and
serving epoch equal the presented ones, `row.exp` is in the future, and the serving manager's issuance
gate is a candidate for this owner with a process epoch equal to the row's. The stamped `exp` is the
row's, and the bearer TTL is bounded by it. The callout MUST re-run the same check, without the
signature comparison, against a fresh read at connect. It mints the `session-caller` profile for that
one session and binds the minted connection's expiry to the grant's, which is the static arm's
expiry, rather than the bearer's. The auth service's host-issuer connection performs both reads and
holds only `STREAM.INFO` and the leader-served `STREAM.MSG.GET` on `KV_cotal_sessions_<space>`: no
Direct Get and no write on that store.
The `transfer-writer` view carries a required `act.transferWriter` claim `{instanceId, hex}` and is
valid with no other view; `act.transferWriter` is valid only with it. It needs ledger scope `admin`,
the scope of the `transcript-receive` row it serves. The human exchange accepts it only together with a
`transferWriter` body (each without the other is a 400), and the callout mints the `transfer-writer`
profile for that one object of that one instance's transfer bucket (§8).
On a public exchange face, `channel-writer`, `channel-purger`, `manager-caller`, `session-caller`, and
`transfer-writer` MAY be issued. `admin`, `purger`, `deployer`, and `manager-service` MUST remain loopback-only. A
managed-agent secret exchange MUST refuse every view other than `manager-caller`.
The service-only `service-endpoint` view (§13.1) is not selectable on either ordinary exchange
face. Its dedicated authority path checks native service custody rather than an enrolled actor row.
The `dm-reader` view needs no ledger scope and MUST remain loopback-only. It rides only a
purpose-bound IdP proof. The proof carries the bridge's dedicated `dmReaderAudience`, which is
explicit configuration and MUST differ from the ordinary audience. It also carries
`purpose: "dm-reader"` and the `actor`, `lifecycle` and `space` claims. The exchange MUST refuse
unless the request names `view: "dm-reader"`, `actor` equals the requested actor, `lifecycle`
equals the current ledger row's lifecycle UID, and `space` equals the bridge's space. Every other
door that takes a human IdP proof MUST refuse any token carrying a `purpose` claim. At this release
those are the other `/exchange` forms, `/manager-instances`, `/manager-service-authority`, the three
chat-session routes, `/tool-result-human-proof/verify` and `/tool-result-consent/issue`. The
bearer's expiry, and with it the connection's, is bounded by the proof's.

**Connect limits.** The auth service MAY limit connects per actor and per owner, charging a bearer
whose signature verifies to the principal it names even after it expires, and per client host for a
bearer that does not verify. Buckets are per space: a process serving several spaces MUST keep a
separate set for each, so a connect to one space never spends another space's allowance. A callout that refuses a connect for a limit MUST answer with a signed
denial whose reason starts with `RATE_LIMITED retry-after <n>s`, and MUST do so before it reads the
ledger or records an issuance. While an actor or its owner is limited, an exchange for that actor
MUST answer 429 with the body `{code: "RATE_LIMITED", retryAfterSeconds, limit, error}`, where
`retryAfterSeconds` is a positive integer and `limit` is `"actor"` or `"owner"` for the bucket that
ran out, and a `Retry-After` header carrying the same number. It MUST NOT count that answer against
a refused-exchange budget. A client that receives it SHOULD NOT exchange or connect as that actor
again until those seconds have passed.

**User-mode chat sessions.** The auth service is a minting authority for chat sessions only
(§13.1). A signed-in human opens one with a fresh IdP proof and the SHA-256 of a holder secret the
client keeps in memory. The service derives the owner, draws the actor `chat_<26 base32>` and a
fresh lifecycle UID, and pins the human's own `cli` grant: its lifecycle UID, head revision and the
RFC 8785 digest of its row. The session's read and post lists MUST be contained in that grant, and
its lifetime is at most 8 hours and never extended. A request that names an owner, actor, UID,
scope, view or profile refuses. The holder index `chatholder.<owner>.<holderHash>` is created
before any lifecycle write and only advanced by revision-pinned CAS (`reserved`, `provisioning`,
`active`, `retired`), so a retry with the same holder hash converges on the same session and a
retired hash never admits again. A `pending` session row authorizes nothing. Each bearer exchange
presents the holder secret. Its TTL is at most the least of 900 s, the IdP proof's remaining life
and the session's remaining life. The bearer is released only after the session row, the holder
index, the parent pin and the session's own lifecycle head and root credential are read current
both before and after signing. The callout mints a chat principal as the `agent` profile with the
session's lists and no role, capability, endpoint capability or view. It refuses a chat bearer
that carries a view or a scope, or whose row is not `active`, names another lifecycle, holds a
moved parent pin or has a holder index that is not `active`. Retirement settles the session's
lifecycle through the §13.1 barrier before the per-owner quota row `chatowner.<owner>` releases its
slot. The auth service's sweep retires expired sessions the same way. It acts on an unfinished
admission only after a 60 s quiet period, which is never the evidence: it fences the holder index
first, drives the bound UID to a terminal gate, and releases the slot last. A pass makes at most 256
of its own reads, runs at most 4 retirements at once and never waits for one. A retired row is
compacted 24 hours after its expiry, once the UID's footprint is removed again. The routes are
`POST /chat-session/open`, `/chat-session/bearer` and `/chat-session/retire`, on both exchange
faces, with the same IdP proof check and the same capability rule as `/exchange`. Every refusal on
them carries its effect outcome: `not-executed`, `executed` or `unknown`.

---

## 11. Versioning and extensibility

- Wire contract version is v0.2 as advertised today. `AgentCard.protocolVersion` (§6) carries
  this string. The two v0.3 binding revisions (channel live delivery and owner+actor identity,
  see the header) and the **v0.4 endpoint control surface** (§13) are the normative targets the
  reference implementation is converging to. The control surface is an intentional **hard
  cut on the pre-1.0 line** (§13.11): the v0.3 control grammar and envelope are removed from
  this contract, not dual-served, a breaking revision, permitted pre-1.0, shipping under an
  explicit new version marker per this section's rule; the marker is the disjoint endpoint
  subject grammar and versioned envelope. The advertised `protocolVersion` bumps to `0.4` when
  the control-surface migration completes (one campaign, one merge); a version string is not a
  per-surface cutover claim. **`1.0` is deliberately deferred**: it is a stability declaration
  to outside implementers, made separately once the contract has settled (further pre-1.0
  arcs (presence/addressing, multi-space, federation) may still break the wire). **The wire `protocolVersion`
  is the compatibility signal**; dated document snapshots (below) are navigation artifacts, not
  negotiation; an implementation MUST NOT treat a document date as an interop key.
- **v0.5 (workflow runs, §14) is an additive revision.** It adds a per-space stream, four core
  record kinds, a per-run grant family and a normative language reference, and changes no existing
  kind, subject, grant row or shipped datum; a participant that ignores §14 conforms to v0.4
  unchanged. Two versions ride it and they are deliberately distinct: the wire `protocolVersion`,
  which targets `0.5` when the plane is served, and the language's own `languageVersion` (§14.2),
  which is bumped when a program's MEANING changes and is pinned per run, so a language revision
  never forces a wire revision and a wire revision never invalidates an open run.
- v0 has no in-band capability negotiation. Deployments MUST agree on the binding and
  version out of band. A participant advertises the version it speaks via
  `AgentCard.protocolVersion` (§6) as a one-way change signal, optional before the v0.4
  marker, MUST from v0.4 (§6, §13.11); v0 defines no behavior on a mismatch beyond rejecting
  messages it cannot parse.
- **A non-additive discovery change is an out-of-band deployment cutover, and it rolls out
  CALLER-FIRST.** A discovery change is non-additive when an unamended client that ignores it per
  the unknown-field rule below would then behave in a way the change exists to prevent — for such
  a change, ignoring is not a safe default and no default value repairs it. Every caller in a
  deployment MUST implement the new version's rules BEFORE any responder in that deployment
  registers or describes at that version. The two halves SHOULD therefore ship in **separate**
  releases — the caller side first and adopted across the deployment, the responder's emission only
  after — and shipping them in one release does not make a deployment safe, because **a release is
  not a deployment**: an already-running caller is unchanged by whatever a new artifact contains,
  so the order of two source edits says nothing about the processes on the wire. This rule exists
  because the preceding one leaves a responder no way to detect the hazard itself: with no in-band
  negotiation and no caller version on the wire, a responder cannot tell an amended caller from an
  unamended one, so the obligation rests on the deployment rather than on either participant. The
  observable marker is the discovery protocol's `protocol.v` on the registered service record
  (§13.7) — "has any responder cut over" is a checkable registry property, while "has every caller
  adopted" is exactly the out-of-band agreement this section already requires. **The residual is
  real**: a deployment that cuts a responder over early exposes its unamended callers to whatever
  the new version exists to prevent, and within v0 nothing in band detects it. Closing that needs
  negotiation v0 does not have, and the v1 marker below is where it belongs.
- New message families, subjects, and routing kinds are added in the core contract,
  generalized for all deployments, not in one example.
- Receivers MUST ignore unknown object fields and MUST NOT treat an unknown field as an
  error.
- A future v1 MUST either keep v0 subjects backward-compatible or use an explicit new
  version marker in subjects, credentials, or deployment config.

**Document snapshots.** Published revisions of this document are dated snapshots
(`YYYY-MM-DD`, the **Last updated** date above): the current revision is canonical, and a
superseded one stays retrievable from the repository history (the git history and tagged
releases of `SPEC.md`), so a client built against it can still be audited. The snapshot
date advances on any normative change; the wire `protocolVersion` moves only per the
change process below.

**Change process.** This document is the change-control point: a change lands here first,
generalized into `core`, and the reference implementation follows. Additive changes (a new
optional field, a new namespaced `Part.kind`, a new subject) are backward-compatible and ship as
a minor bump, since receivers ignore what they do not recognize. Changing the meaning of an
existing field or subject, or removing or renaming one, is breaking. **Pre-1.0**, a breaking
change ships as a minor bump of the v0.x line under an explicit new version marker in
subjects, credentials, or deployment config (the v0.4 endpoint grammar is such a marker);
**post-1.0**, it ships as a major bump. `1.0` itself is a stability declaration, made
deliberately and separately from any wire change.

**Extension namespacing.** Core `Part.kind` values, `meta` keys, and `tags` are bare and reserved
to this spec (`text`, `data`, `artifact`, and future core additions). A non-core extension MUST namespace its
custom `Part.kind` values and `meta` keys reverse-DNS, under a domain its author controls, e.g.
`{ "kind": "com.acme.snapshot" }` or `meta["com.acme.region"]`; Cotal's own non-core extensions
use `ai.cotal.*`. This keeps third-party names from colliding with each other or with future core
names, with no central registry.

Reserved future work: signed envelopes, `did:key` identity, auth-callout bootstrap tokens,
manager profile scoping, and federated/untrusted relay bindings. (Revocation/TTL for minted credentials is no longer future work on the control
surface: v0.4 defines it normatively via the credential ledger and the lifecycle barriers,
§13.1.)

---

## 12. Conformance

*(An informative build-order walkthrough of this checklist is
[docs/build-a-client.mdx](docs/build-a-client.mdx).)*

A conformant authenticated NATS client MUST:

1. Use one stable principal `<owner>.<actor>` as its wire identity everywhere: subject sender
   tokens (§3), `from.id` (§5), presence key (§6), durable names (dash-form, §8); and treat the
   connection credential (nkey) as distinct, keying only its reply inbox (§2).
2. Publish only on subjects whose sender tokens are its own principal `<owner>.<actor>` (§3).
3. Publish delivery messages as UTF-8 JSON through JetStream with `msgID = id` (§8).
4. Set exactly one routing field on each delivery message (§5).
5. Reject any received delivery message whose `from.id` does not match the subject sender, and whose
   subject `<owner>` is not a well-formed principal owner token: a subject that split-parses but
   carries a non-owner in the owner slot (e.g. a raw nkey, an old-shape alias) MUST NOT be surfaced
   as a delivery (§3, §5).
6. Derive delivery kind (channel/dm/anycast) from the subject, not payload routing fields (§4).
7. Ack only surfaced/handled messages and terminate permanent anomalies (§4, §8).
8. Write only its own presence key on the heartbeat interval (§6).
9. Set the per-instance inbox prefix before transport operations (§10).
10. Treat unknown fields as ignorable (§11).
11. Resolve a channel's effective delivery class (`live`/`durable`) from channel config, not from a
    deployment assumption, and use one resolution across live join, durable fan-out, history read,
    and membership surfacing (§4, §7).
12. On a `durable` channel, tolerate the at-most-once `live` gap and catch up via the durable
    backstop; deduplicate by `id` across the live, backfill, and durable copies (§4, §8). Receiver
    deduplication MUST NOT coalesce copies solely because `id` is the empty string (§4).
13. Join and leave a channel's **live** subscription by subscribing/unsubscribing under `sub.allow`
    with no privileged mediation; treat a live join as effective only once the broker accepts the
    subscribe, and drop it on a late permission refusal. On a `durable` channel, additionally establish
    durable membership via the privileged provisioner; if it cannot be established, report `joined live`
    with the durable backstop unestablished, never `joined durable` (§7, §9).
14. Bound history/backfill reads by the current read ACL, and re-authorize every durable-backstop read
    against the current read ACL (and, for `durable`-channel entries, membership) before surfacing
    content, treating a leave as a hard read boundary on the backstop (§7, §9).

Test vectors use these sample principals (`<owner>.<actor>`); `<ownerA>` = `u_aaaaaaaaaaaaaaaaaaaaaaaaaa`,
`<ownerB>` = `u_bbbbbbbbbbbbbbbbbbbbbbbbbb` (owner tokens are `u_` + 26 base32-lower, §2):

- Alice: `<ownerA>.alice`
- Bob: `<ownerB>.bob`
- Reviewer role: `reviewer`

Subject parsing. `parseSubject` **splits only** (§3, except `ext`): it recovers tokens by prefix and per-kind arity
but does NOT validate the owner token: a well-formed *split* is necessary, not sufficient, for a
subject to be surfaced as a delivery. The last row shows an old-shape alias that split-parses yet MUST
be dropped at the surfacing boundary (§9):

| Subject | Result |
| --- | --- |
| `cotal.main.chat.<ownerA>.alice.team.backend` | `kind=chat`, `sender=<ownerA>.alice`, `rest=team.backend` |
| `cotal.main.inst.<ownerB>.bob.<ownerA>.alice` | `kind=inst`, `sender=<ownerA>.alice`, `rest=<ownerB>.bob` (recipient) |
| `cotal.main.svc.reviewer.<ownerA>.alice` | `kind=svc`, `sender=<ownerA>.alice`, `rest=reviewer` |
| `cotal.main.ctl.manager.<ownerA>.alice` | no sender; v0 control subject, retired (§13.11): nothing serves it and it MUST NOT be handled |
| `cotal.main.chat.<ownerA>.alice` | no sender; malformed (owner+actor but no channel token) |
| `cotal.main.chat.UAQGWOEVJKMIO4WXSYOTLARXYOZTCXFK67JASEH6AFFFYK6FOPSKQCAD.team.backend` | split-parses (`kind=chat`, `owner=UAQ...QCAD`, `actor=team`, `rest=backend`) but MUST be dropped: `UAQ...QCAD` is not a principal owner token (§3, §9) |

Sample multicast message:

```json
{
  "id": "018f1d0a-0000-7000-9000-000000000001",
  "ts": 1710000000000,
  "space": "main",
  "from": {
    "id": "u_aaaaaaaaaaaaaaaaaaaaaaaaaa.alice",
    "name": "alice",
    "role": "planner"
  },
  "channel": "team.backend",
  "mentions": ["bob"],
  "parts": [{ "kind": "text", "text": "Can you review this?" }],
  "contextId": "ctx-1"
}
```

Sample unicast message changes only the routing field:

```json
{
  "id": "018f1d0a-0000-7000-9000-000000000002",
  "ts": 1710000001000,
  "space": "main",
  "from": {
    "id": "u_aaaaaaaaaaaaaaaaaaaaaaaaaa.alice",
    "name": "alice"
  },
  "to": "u_bbbbbbbbbbbbbbbbbbbbbbbbbb.bob",
  "parts": [{ "kind": "text", "text": "Direct note." }]
}
```

Interop scenario:

1. Provision a space and credentials for Alice and Bob.
2. Alice and Bob connect with inbox prefixes `_INBOX_<connId>` (per-connection, §2).
3. Both write presence and join `team.backend`.
4. Alice multicasts on `team.backend`; Bob receives with `kind=channel`.
5. Alice unicasts to Bob; Bob receives with `kind=dm`.
6. Alice anycasts to `reviewer`; exactly one reviewer receives with `kind=anycast`.
7. A late joiner joins `team.backend`; replayed messages arrive with `historical=true` and
   live-tail duplicates at or below the join watermark are ack-dropped.

---

## 13. Endpoint control surface (v0.4)

Everything on the mesh that serves structured commands (the manager daemon, the delivery
daemon, a wrapped MCP server, a third-party service) is an **endpoint**: a daemon that
registers a service identity, publishes its contracts, and answers `describe`. There is no
special-cased service in this contract: `manager` and `delivery` are endpoint names like any
other, and no subject or envelope in this section knows them. This section supersedes and
**deletes** the v0 control rail (`ctl.<service>.<owner>.<actor>`, `ControlRequest`/
`ControlReply`, the `self`/`manager`/`admin`/`delivery`/`delivery-admin` service tiers, and the
reserved `control.<instance>` subject). The cut is hard (§13.11): no v0 control subject,
envelope, handler, or grant survives, and a pre-cut control credential cannot reach a post-cut handler.

Layering: identity and transport are §2/§3, extended by the lifecycle identity below; §13.1
identity; §13.2 grammar; §13.3 envelope; §13.4 delivery contracts; §13.5 verbs; §13.6
composites; §13.7 contracts and discovery; §13.8 distributed guarantees; §13.9 authority
boundary; §13.10 receipts and signing anchors; §13.11 the hard cut; §13.12 the NATS binding;
§13.13 plane ownership; §13.14 conformance.

### 13.1 Lifecycle identity

The principal `owner.actor` (§2) is a **recyclable routing alias**: despawning an agent frees
its actor name, and a later spawn may legitimately reuse it. An alias is therefore never
sufficient *authority* identity on this surface. Two further identity components exist:

- **Lifecycle UID** (`lifecycleUid`, one token `[a-z0-9]{26,32}`, ≥128 bits of CSPRNG
  entropy in a fixed canonical encoding): an unguessable, never-reused
  identifier of one managed lifecycle under a principal. The UID is entropy, never order:
  no allocator counter exists, and what is durable and monotonic is only the never-used
  set. Before anything else, the minting authority (the manager for managed agents; the
  provisioner for endpoint daemons and operator credentials; the auth service for user-mode chat
  sessions only, §10) **reserves the candidate UID
  space-globally**: a create-only write of the reservation key `uid.<lifecycleUid>`
  (§13.7), never deleted for the life of the space. A create conflict burns the candidate
  and draws a fresh one (the alias head alone cannot reject the same UID under a different
  alias, and the `gate.`/`cred.` families key by UID alone, so uniqueness must be
  space-wide); a DEL/PURGE marker on a reservation is corruption, never reusable absence.
  A reservation carrying `kind: "native-service-uid"` is reserved for service custody. Its
  closed shape is `{ v:1, kind, native:{accountPublicKey,space,lifecycleUid},
  assignment:{owner,actor,endpoint,instanceId,duty:"serve"},
  creation:{operationId,requestDigest} }`. Its embedded UID must equal its key. The actor is
  `svc_` followed by the lowercase base36 encoding of the unsigned SHA-256 of RFC-8785
  canonical JSON `[1,accountPublicKey,space,owner,endpoint,instanceId,"serve"]`, padded to
  50 characters. Ordinary executors MUST refuse this reservation before mutation or
  idempotent root reuse and MUST NOT project it into an ordinary audit. Ordinary connect
  and currency paths also refuse it. No reservation creation, service credential release
  or terminal service transition is enabled by this reserved shape. Legacy ordinary audit
  bytes and their existing validation remain unchanged. Mixed-version writer exclusion
  and restore reconciliation remain prerequisites for any future service admission.
  A separate package-internal read-only service prerequisite accepts only the canonical active
  marked head, open native `gate.<uid>` generation1 and active exact root row, with all three
  `serviceCustody:{v:1,uidDigest}` mirrors matching the complete closed immutable reservation.
  Head `managerInstance` MUST equal reservation assignment `instanceId`, and native
  `processEpoch` is exactly1, independently of endpoint serving gate/witness epochs. Full
  configured account/space/UID/assignment, derived actor, root key/current stamp/holder,
  `sourceChain:["root"]` and unexpired millisecond root expiry are checked with sealed
  primary leader-served readers. Account identity is trusted host configuration: sealed readers
  do not attest the broker account or detect a cross-account pair of legitimately constructed
  handles. Missing or mismatched native gate evidence refuses even if an endpoint gate exists.
  Creating/cancelling states and their RootPlan recovery cannot
  authorize through this active-only reader. It confers no writer, bootstrap, abort, rotation
  or terminal authority and makes no atomic multi-key snapshot claim. Ordinary readers stay
  closed to every marked service row.
  A package-internal custody writer, reached in the product only through the service endpoint
  host's decide and revoke (whose proposals nothing in the product creates), may advance one sealed
  reservation. Bootstrap order is reservation, pending-root endpoint gate, `service-creating`
  head, native gate created frozen at generation0 under the creation operation and opened at
  generation1, RootPlan `{credentialId,expMs}` fixed once by head CAS at
  `now + ROOT_CREDENTIAL_TTL_MS`, planned active root by zero-history create, identical-bytes
  native gate touch, then the active head stamp. The endpoint gate is re-read at open, before the
  plan, root and stamp steps and before every write attempt of those steps; a revoked endpoint
  stops bootstrap. Cancellation is
  endpoint-first: endpoint deny-new (on a registration freeze it revokes approval and keeps the
  registration op), `service-cancelling` head (an active head's stamp and its
  root row's expiry become the preserved plan), native gate frozen under the cancel operation,
  then root disposition. An unstamped planned root MUST be fenced only by a zero-history create
  of revoked bytes or a CAS of the exact active row; a stamped root is retained. Every result is
  nonterminal. An absent reservation leaves endpoint deny residue and reports unconfirmed; a
  foreign or tombstoned reservation refuses before any write. Each write is a per-key create or
  revision CAS under a genuine plane-claim hold re-read before and after it plus a fatal latch.
  This is local readiness control, not broker writer exclusion. Each broker request is bounded
  by `min(5s, remaining live authority)`, where live authority is the invocation's original
  deadline. In bootstrap, once the plan step has fixed or read the RootPlan, live authority is
  also bounded by the plan expiry. Cancellation keeps only its own deadline, so an accepted
  cancellation can still proceed after the root expires. A request still in flight at the
  live-authority bound ends held; the writer stops waiting for it but does not cancel it at the
  broker. CAS re-decisions, native gate re-pins and
  unknown-outcome rounds are capped at 4, 8 and 3, and an unknown outcome is classified by a
  leader read before any reissue. Endpoint-gate reads and writes are the writer's own leader
  reads and conditional writes built from pure package-internal rows, so no endpoint-gate
  request starts after an invocation returns. Bootstrap's final active-root proof is bounded the
  same way, but it is a sequence of read-only leader reads behind one wait: when that wait ends
  at its bound, the abandoned proof can still issue its remaining reads after the invocation
  returns. Those reads write nothing. An already-active head reaches that proof before any plan
  clip, so bootstrap MUST hold `plan-expired` rather than report an active root whose expiry a
  final synchronous check, made after its last read with no await before the return, observes.
  This does not make the result fresh when the caller receives it. The held check is the closure captured when the hold was
  acquired, not the hold's mutable guard field. A frozen activation native gate is valid only at
  generation0; any other frozen activation form holds. The deadline and reservation are
  caller-supplied original material, not durable host authentication.
  Only then does the ordinary minting authority mint **before the entity is reachable**,
  persisting a CAS-fenced
  mapping
  `{ owner, actor, lifecycleUid, managerInstance, processEpoch,
  state: active | retiring | retired, currentCredentialId?, lastTakeoverOpId?, op? }` (closed
  schema; the
  embedded `owner`/`actor` MUST equal the key's alias tokens, so a key-mismatched row
  never authorizes; `currentCredentialId` is absent until the credential ledger releases
  a root under the reopened gate; `lastTakeoverOpId` is the opId of the takeover operation
  that LAST advanced `processEpoch` (the epoch advance and this stamp are ONE head CAS, so a
  completion is bound to exactly one operation: a resuming barrier confirms the completed head
  carries ITS opId, and a LOSING concurrent takeover that captured the same pre-takeover
  coordinates finds a foreign opId and refuses, never claiming the winner's completion; absent
  until the first takeover); `op` is required at `retiring` and forbidden elsewhere)
  under the alias's **CAS head key** (§13.7:
  the **unsplit** `lifecycle.<owner>.<actor>` head key HOLDS this mapping as one atomic
  record, the single authoritative current mapping and the only source of `mappingRevision`,
  §13.9; the UID-suffixed `lifecycle.<owner>.<actor>.<lifecycleUid>` key is optional
  append-only audit, never the authority). `mappingRevision` IS the head key's store
  revision, learned from the publish ack or from the leader-served read that returned the
  mapping (one read returns `{ mapping, revision }`); the value carries NO revision field,
  and a body-supplied revision is never a CAS coordinate. Head states: `active` is the
  ONLY current state. `retiring` is the containment phase of the terminal barrier (below),
  bound to the retirement operation's `op.opId`; it is non-current and NOT replaceable.
  `retired` is terminal and asserts the barrier COMPLETED (the cleanup proof), which is
  what makes replacing a retired predecessor safe. **Every currency seam fails closed on
  both non-`active` states**: target resolution, the process-epoch reads gating
  record/status writes, admission/start, and supervision derive current authority only
  from `state: "active"`; `retiring` and `retired` alike yield no current mapping and no
  current epoch. Activation is the head CAS (create-only for a virgin alias;
  revision-pinned from a `retired` predecessor), so two concurrent mints for one alias
  serialize there and exactly one activates; the loser terminalizes its own orphan gate
  and burns its reserved UID, never deleting either (`currentCredentialId` is a public key
  identifier/fingerprint plus authority epoch, never secret material). A supervised restart
  of the same entity **preserves**
  the UID (revoking/rotating the connection credential and advancing the process epoch); a
  terminal despawn, explicit stop, or supervision escalation retires the UID through the
  terminal barrier *before* the alias is freed. A retired UID is never reactivated
  (`retired → active` for the SAME UID is forbidden; only the ALIAS is replaceable, by a
  freshly reserved UID); recycling cannot move to the reservation, which is never freed.
- **Process epoch** (`incarnation`, an unsigned integer): the fenced ownership epoch of the
  process currently animating an identity, advanced by CAS on every takeover or restart. At
  most one live epoch owns an identity; a superseded process MUST stop serving and its commits
  are rejected (§13.8). **The epoch fences egress only**: reply, event, timer, session, and
  record-write-ingress publish grants pin it (§13.9), but request subjects deliberately omit it; a caller cannot
  know the serving epoch, so **no subject-level fence for ingress exists or can exist**. An
  un-revoked superseded serve credential remains a member of the class queue group and can
  consume (and externally effect, and never validly answer) one call in N. Takeover therefore
  carries a **normative barrier, in order**: freeze issuance for
  the lifecycle in the credential ledger (below) → revoke EVERY active credential-ledger
  row under the lifecycle prefix, every root (the superseded `currentCredentialId` and any
  earlier unexpired root: each root mint, initial or rotation, writes its own ledger row)
  and every ledgered descendant (handle-redemption-minted and per-session credentials,
  §13.6), via the deployment's auth
  authority, verifying the updated revocation state is enforced on EVERY server of the
  cluster before proceeding (fail-closed on partial acknowledgment: an unrevoked-anywhere
  credential can reconnect there) → evict the live connections of every revoked
  credential's `holderPrincipal` (from its ledger row, above)
  cluster-wide and verify the re-scan found none, the barrier executor (the trusted auth
  path) holds the delivery endpoint's `evictPrincipal` capability for exactly this step
  (Appendix B: granted to the barrier executor, not only `supervisor`); `evictPrincipal`:
  system-account CONNZ scan → per-server KICK → re-scan verify, fail-closed on partial
  scans; Appendix B) → **only THEN advance the process epoch by CAS (N→N+1), reopen the gate
  at the new generation, and activate the successor's serve subscription**. The epoch CAS is
  LAST, not first: a superseded process is revoked and evicted before the successor's epoch
  exists, so it cannot publish a reply or event in a window between the CAS and the eviction;
  the egress epoch is honest attribution precisely because no live predecessor egress survives
  the barrier. (A reply the predecessor emitted for an in-flight call before eviction reaches
  a caller only within that caller's own deadline and from a not-yet-evicted process; the
  barrier's job is that no such process remains once the successor answers.) Where
  revocation or verified eviction is unavailable (e.g. static credential material
  pre-rotation, Appendix B), takeover MUST fail loud rather than proceed.

**Retirement-only composition.** A manager instance MAY run as a retirement-only composition of
its own commit path. Its first durable act MUST be to acquire the per-instance liveness lease of
its own persisted logical `instanceId`; it MUST NOT read a lifecycle, slot or gate row before
that lease is held, and it MUST exit without effect if the lease is held by another process. It
MUST NOT register or serve the endpoint, hold the renewal lease, accept spawn or launch, adopt or
restart a seat, or run the resume path. It drives only the terminal retirement of non-retired
lifecycles whose slot names its own logical `instanceId` as owner, through the same operation
identity an ordinary instance would use, then releases the lease and exits. For every slot it
reads it records one outcome: `retired`, `already-retired`, `skipped-not-owned` (the slot names
another owner or none), or `held` (the slot or its head could not be read or parsed, or the
terminal did not complete). A `skipped-not-owned` or `held` slot is never counted as retired.
It is the minting manager's commit path for the purposes of the §13.9 lifecycle-mapping writer
row; no other principal, credential profile or grant is introduced.

**Credential ledger (normative).** Ingress has no epoch fence, so revocation is only as
complete as the set of credentials it covers, and the lifecycle's `currentCredentialId` is
not that set. Every credential the trusted auth path mints **derived from** a lifecycle (the
short-lived credential of a handle redemption, the two per-session credentials of a session
redemption, §13.6) is recorded at mint time in a durable, auth-owned **credential ledger**
row `{ credentialId, holderPrincipal (the `<owner>.<actor>` whose connections the barrier evicts; the credential id is NOT the principal, and eviction is by principal), lifecycleUid (the holder's), sourceChain: [root |
handle.<issuerKeyId>.<id>… | session.<sessionId>], the FULL verified lineage: for a
handle redemption, EVERY handle in the presented `parentDigest` chain (§13.6), never only
the leaf, state: active | revoked (monotonic), exp }`, keyed
`cred.<lifecycleUid>.<credentialId>` so both barriers enumerate a lifecycle's full descendant
family by key prefix. Each mint additionally writes one reverse-index key
`bysrc.<issuerKeyId>.<id>.<lifecycleUid>.<credentialId>` per chain member, so **revoking a
sturdy handle revokes every credential minted under it or under any of its descendant
handles**; a credential redeemed through a child handle carries the parent in its
`sourceChain`/`bysrc` keys, so parent revocation reaches it without walking handle records.
**Source gates.** The same fence applies per issuing handle, because a handle's revocation
state lives in the records bucket while credential indexes live here, and two buckets share
no order: each sturdy handle has an auth-bucket gate `srcgate.<issuerKeyId>.<id>`
(`{ state: open | frozen }`, CAS). Handle revocation CASes the source gate to `frozen`
**before** it enumerates `bysrc.`, and a redemption, after writing its `cred.`/`bysrc.`
rows, revision-pinned-CASes the source gate of EVERY handle in the presented chain (plus the
lifecycle gate below), releasing only if all are still `open` at their observed revisions. An
in-flight redemption under a handle being revoked therefore either finishes before the freeze
(its rows are in the enumeration) or loses a CAS and never releases. **Handle revocation
carries the SAME cluster-wide eviction as a lifecycle barrier** (§13.9 `evictPrincipal`):
after freezing the source gate and enumerating `bysrc.`, revocation revokes every descendant
credential AND verifies revocation enforced on every server, then evicts and re-scans the live
connections of every revoked credential's principal, fail-closed, an already-connected
descendant credential is never silently left with live grants. The handle status write is
acked only after that eviction is verified complete.

An unledgered mint MUST NOT occur (the ledger write precedes credential
release, fail-closed), and the rule carries a mechanical audit invariant in the style of the
§13.9 matrix grep test: every credential the auth authority has ever released MUST resolve
to a `cred.<lifecycleUid>.<credentialId>` row; an issuance path that cannot show its ledger
row is non-conformant, auditable by diffing issued-credential ids against the ledger.

**Issuance gate (normative).** "Freeze issuance" is a durable transition, not an assertion:
each managed-agent lifecycle has a gate key `gate.<lifecycleUid>` in the same auth KV,
`{ state: open | frozen | retired, generation, op? }` (CAS). A `frozen` gate MUST carry a
durable **operation intent** `op = { opId, kind: activation | takeover | registration |
retirement, successor? }`: after a crash the intent alone
decides WHICH operation a frozen gate belongs to and what may advance it, a retry or
reconciler resumes the SAME `opId`, and a writer that is not that operation's executor
MUST NOT advance, reopen, or terminalize the gate.
**A crash can leave the gate frozen under an operation whose executor no longer exists**, and
fail-closed then blocks every restart while protecting nothing. An operator-facing reconciler
MAY complete that dead operation's obligation — resuming its SAME `opId` and reopening at the
UNCHANGED coordinate with `generation` advanced by one — but ONLY after it has AFFIRMATIVELY
verified that the gate's freeze-holder principal is gone, via the same liveness machinery the
barrier's eviction trusts (`principalLiveness`, §13.9). A holder that is alive, or whose
liveness cannot be proven, MUST refuse; a timeout or an incomplete sweep is unknowability and
MUST NOT be read as death. The affirmative check is a PRECONDITION ON TOP OF the barrier's own
verified eviction, never a replacement for it. A `retired` gate RETAINS the
terminalizing operation's intent as audit, and an idempotent terminal retry succeeds only
for that SAME operation. **Successor coordinates are per-kind and derivable, never loose
prose**: an `activation` or `retirement` intent carries NO `successor` (an activation's
successor IS the head mapping the same operation writes; a retirement has none); a
`takeover` or `registration` operation's successor artifacts are durably keyed by its own
`opId` (the `stage.<opId>.` staging family and the operation's audit rows), so
`{ opId, kind }` alone resumes deterministically. The gate MAY carry a `successor` summary
token for those two kinds, but the staged rows are authoritative and a resumer MUST NOT
act on a summary that the staged rows do not corroborate. **Allowed transitions are also
per-kind**: a gate is BORN `frozen` only under an `activation` intent (and only for a UID
whose `uid.` reservation already exists); `open → frozen` belongs to `takeover`,
`registration`, and `retirement`; `frozen → open` (reopen) belongs to `activation`,
`takeover`, and a `registration` abort, NEVER `retirement` (a retirement freeze never
reopens); `frozen → retired` belongs to `activation` (a head-CAS loser terminalizing its
own orphan gate) and `retirement`, NEVER `takeover` or `registration` (those abort by
reopening). An implementation MUST refuse a transition whose gate op kind is outside these
sets, before any CAS is attempted. The `opId` is an identifier, never a
bearer capability: a resumer re-authenticates as the operation's executor, and possession
of the id alone grants nothing. `retired` is terminal, a retired
lifecycle never mints again. `frozen` is **not** terminal, because a supervised restart
preserves the UID (§13.1) and must mint the successor process's root credential: the
takeover barrier freezes at generation `G`, completes revoke + verified eviction of the
family, and only then CASes the gate to `open` at generation `G+1`; the reopen is the
barrier's own final step, so no credential of generation `G` is ever live when generation
`G+1` mints. A gate reopen by anyone but the completing barrier is non-conformant.
**Endpoint instances use a disjoint gate family, distinguished by explicit prefix and
never by token arity**: the endpoint issuance gate is `epgate.<endpoint>.<instanceId>`,
`{ state: open | frozen | retired, generation, processEpoch, registrationRevision,
nameAuthorityRevision, principal, op? }` (the endpoint fence coordinates of §13.5/§13.7, plus
`principal`: the serving instance's own CONNZ-attributable connection principal, recorded at
registration), and
endpoint-derived credentials ledger under `epcred.<endpoint>.<instanceId>.<credentialId>`
with the same row schema, mint protocol, gate discipline, and never-delete rules as
`cred.`/`gate.`. An interrupted endpoint registration repair MAY journal verified evictions
under the disjoint cursor key `eprepair.<endpoint>.<instanceId>`. A cursor MUST bind the exact
registration `opId`, the observed frozen-gate KV revision, and the sorted distinct holder set.
A holder is appended durably only after its eviction verifies, and the holders one eviction sweep
verified are appended before the next sweep is attempted. A retry MUST repeat the freeze-holder
liveness precondition, MAY skip only holders in a cursor whose complete binding still matches, MUST
restart from empty progress on any mismatch, and MUST reopen only after every current holder
verifies. Cleanup occurs after reopen; a cursor that
cannot be deleted cannot authorize a later freeze because that freeze has a different gate revision.

**Broker-enforced revocation of a superseded serve family.** A ledger revoke denies new issuance;
it does not stop the broker accepting a static JWT already issued. A composition MAY inject a
broker revocation step into the endpoint barrier and reconciler; when it does:
- Each serve JWT is minted on a fresh user key, and its `epcred` row records the key as
  `credentialKey` together with the JWT's `iat`. The two are present together or not at all.
- After the ledger revoke and before any eviction, the step adds every superseded key to the
  space account's `revocations` with `at = max(now, row.exp)`. NATS refuses every JWT on the key
  with `iat <= at`, and no JWT on a superseded key is minted again, so the entry cannot refuse a
  successor. The barrier returns from the step only after the broker answered the update.
- A row without `credentialKey` (written before keys were recorded) contributes the key bound to
  that exact row by retained evidence (a credential whose digest is the row's `credentialId`). A
  key is never derived from `holderPrincipal`. A row expired more than 60 s ago is skipped; any
  other unbound row refuses, the gate stays frozen, and the refusal names when the last such row
  expires. Once the broker has answered the update that revokes a recovered key, the step records
  that key and its JWT's `iat` on the row, so a later takeover reads a keyed row whose key is
  already revoked. A row that already records another key refuses and is not overwritten.
- Eviction and its verification key on the user key (CONNZ `authorized_user`), not the
  principal, because a successor shares the principal. The repair cursor then also binds the
  sorted superseded key set (`userKeys`) and records `revokedKeys`, `verifiedKeys` and any
  `recoveredCredentialId`; these fields are absent when no step is injected.
- The self-hosted step is the only writer of the account claim besides `auth revoke-credential`;
  both take the space's claim lock and write only the space's account record. It publishes to
  one proven standalone server (§13.13) and refuses otherwise. It pushes as a `$SYS` user signed
  with the broker's system-account seed. A root takes that seed from its space's trust record or
  its spaces' retained records, since every space on a root shares the system account; an
  unreadable account record, or a seed that names another account or does not derive it, refuses
  before anything is written. A root none of whose spaces retained the seed composes no step for a
  daemon-served endpoint: its takeovers evict the superseded family as before this step existed,
  without refusing it at the broker, and the daemon logs the reason once, with the rotation that
  would retain a seed where one is open to that root. Composing no step never settles what an
  earlier step started, and never stands in for a root that can run it. A space with an
  unanswered publication note, a space with no trust record, and a stripped signer, which never
  hosts the broker, each compose the step, which refuses on that cause once it has keys to
  revoke; an op whose repair cursor already recorded keys for the step refuses an attempt that
  composes none. One update is in flight per
  account. Before a push is sent, a durable note records it unconfirmed with the broker run's
  `server_id`; only "jwt updated" clears the note. While the note names the current run, every
  later publication refuses. Only a proven replacement of the same controlled broker clears it: the
  same address and a new `server_id`, and on a root its own records pin the broker process the push
  went to (kept in the note, only when that process held the address's listening socket) as exited,
  and now pin a different, running process that holds that listening socket. Where the listener's
  holder cannot be read (anything but a loopback address on Linux) a root never recovers by itself,
  and the refusal names the note to remove once the broker run is known to be over. An injected
  composition must supply its own proof of replacement, and without one never clears the note.
- Every repair of a family whose registrations run the step runs it too (the reconciler and the
  operator's gate repair), and refuses with the step's reason rather than reopen on the ledger
  revoke alone.
- A recovered pre-upgrade key may already carry an entry an operator wrote before its last JWT
  was minted; that one entry is raised to the row's `max(now, exp)` and never lowered. Every other
  existing entry stands.
- Pruning. An entry protects every JWT on its key whose `iat` is at or before its `at`, so it can
  be dropped only once every such JWT has expired. A daemon-served endpoint mints each serve JWT
  on a fresh key, and records that key and the JWT's expiry where it mints it. No other key is
  recorded, and `auth mint --identity` refuses to sign a recorded key again. A recorded key is spent once its expiry is more than 600 seconds past by the proven
  broker's own clock, read from that server's replies to the topology proof. In each claim write,
  under the claim lock, the step neither adds a spent key's entry nor keeps one, so the entries of
  a family's retained historical rows do not pile up. Every other entry is kept: an operator's
  entry, a raised entry for a recovered pre-upgrade key, and any key no mint recorded. Nothing is
  spent when the broker's clock cannot be read, or reads as anything but an RFC 3339 date-time.
  A record that does not read refuses the step, as does a key named twice.
- Boundary: a broker that `cotal up` started is restarted by `cotal up`, which renders its
  configuration from the saved claims. An external reload of a MEMORY-resolver broker re-reads
  the configuration last rendered and re-admits keys revoked since, until the next `up`.
- A caller that injects no step keeps the ledger revoke plus principal-keyed verified eviction
  above.

A standalone user-authorized service gate adds `authorityFamily: "service"` and a required
`serviceAuthority` value. Its closed fields are `v: 1`, `assignmentDigest`, native
`lifecycleUid`, `state: pending-root | approved | revoked`, `rootCredentialId`, `rootExpiresAt`,
`approvalDigest`, `approvalExpiresAt`, `callerCeiling`, `activationIssued`, and optional
`registration: {operationId, requestId, requestDigest, processEpoch, registrationRevision,
nameAuthorityRevision, registrationProof}` and
`pendingRegistration: {operationId, requestId, requestDigest}`. Expiries use Unix seconds.
The completion stamp's coordinates must equal the gate's. A positive registration revision
requires a completion stamp. A pending identity is present only under its matching registration
freeze, and activation cannot be recorded while that identity is pending.
A pending-root value has null root and approval fields, an empty ceiling, no registration and
`activationIssued: false`. An approved value binds the native root and immutable approval;
only approval expiry may be null. Revocation retains any existing binding. An activated value
requires the registration stamp. A service value without its family, or the family without
its value, is invalid. Existing nonservice gates do not acquire this authority. A §13.6 session
never serves on a service gate: the session's serving-gate read refuses the service family before
it returns a pin or stages a ledger row.

Service registration freeze requires live approval and `activationIssued: false` at the gate CAS.
Under that freeze, a complete leader read must prove the issuance family empty. Active, revoked,
malformed or deleted credential evidence is inconsistent with pre-activation state and blocks
registration and recovery. Failed or partial reads never prove emptiness.
Gate transitions retain approval, root and activation fields. A new registration freeze retains
the prior completion stamp and records the new operation's request identity and digest. Successful
reopen writes the new completion stamp and resulting coordinates in the same CAS. A definite
abort-reopen preserves the prior stamp. Both paths remove the pending identity. Recovery binds
the recorded operation; an open surface alone cannot establish which request completed.
A separate post-reopen writer cannot attach a completion stamp.
Serving release requires live approval,
recorded activation and a finite credential expiry bounded by the service access lifetime,
native root expiry and approval expiry. Release rechecks the fixed expiry after asynchronous
staging and commit; expired material is refused and never given a new expiry. A registration recovery that reopens an already revoked
approval does not authorize serving release. Standalone service authority does not support
sibling credential duties. Native root validation, owner consent, activation and coordinated
retirement remain requirements of the trusted host; parsing this value does not establish them.

Native application-service name bindings use `servicename.<endpointToken>` in the primary auth store.
The closed record has `v:1`, `kind:"service-name"`, accountPublicKey, space, endpoint, owner,
claimReference, requestId and requestDigest. The trusted host authenticates operator authority and
verifies the namespace claim before creation. A stored assertion alone proves neither of those checks.
Creation requires zero retained key history. Only an identical request can recover the binding;
changing its owner, claim or request identity does not update it. Owner and binding revision are read
from one leader snapshot. Transfer and release are unsupported. Native auth, delivery and manager
names remain with their existing control authorities and cannot be application-service bindings.

Native service caller policy is stored at `servicepolicy.<granteeUid>` in the primary auth store.
Its closed value is `{v:1,accountPublicKey,space,grantee,grants}`; grantee is the exact owner, actor
and lifecycle UID. A grant contains its immutable id, endpoint and source instance, approval digest,
normalized capabilities, source and parent references, and status. Source and parent references
name immutable grant ids at their original grantee UIDs. Source instance is provenance; native
capability route and instance fields still determine request reach.

Initial policy and create-only service authority writes require zero prior key history at the
write CAS. A deletion or purge marker, including one arriving after an absence read, MUST refuse
recreation. An additional pre-read is not this fence.

A new grant is appended at the observed policy revision. An existing id cannot change its capability
or provenance and cannot become active again after revocation starts. Revocation first records
`{state:"revoking",operationId,phase:"cutoff-required"}` at that revision. Unrelated writes preserve
this intent. Repeated same-operation reads do not advance it or establish terminal retirement.
Deleted, malformed or unreadable policies are not empty policies. Stored syntax and successful CAS
do not establish current grantee, service, granter or ancestor authority; the native host must verify
those before committing or using a grant. Neither a policy row nor a deny-new intent proves live
connection absence.

New caller-policy appends MUST reserve serialized status-growth headroom for every grant
simultaneously under the unchanged 2 MiB policy limit. Compute canonical policy bytes plus each
grant's nonnegative remaining growth to the largest supported closed status, including a
512-character marker and maximum safe-integer revision/time fields. Refuse before the append CAS
if that worst-case total exceeds the limit. This is not a retroactive repair of older near-cap
policies: their bytes and grant history remain unchanged, append refuses insufficient headroom,
and revocation can still fail the byte bound. Such residue blocks service writer/admission
enablement pending a separately authorized compatibility protocol. No cap raise, pruning,
reactivation or terminal absence claim follows from the headroom check.

Native service host operations keep five closed record families in the primary auth store:
`svcop.<operationId>` (one request's binding), `svcprop.<proposalId>` (a proposal),
`svccap.space` (the space's pending-proposal capacity), `svcasg.<endpointToken>.<instanceId>`
(one selector's assignment) and `svchost.admission`. The operationId is the first 32 lowercase hex
characters of SHA-256 over `cotal-service-host-op`, NUL, space, NUL and requestId, so one id
namespace covers every host request in a space. A binding stores the canonical request digest; a
reused requestId with any other body is a conflict and is never rebound. Every create requires zero
retained key history, and a deletion or purge marker at any of these keys refuses and is never
recreated. No record carries a TTL, and none is deleted or purged. A live operation or proposal
becomes terminal only by a CAS on the same key, after every write it depends on is durable.

Each write is one create or one exact-revision CAS on one key; there are no multi-key batches.
An invocation writes only its scope: the exact keys its discovery read located before the
invocation's effect connection opened, which are its own records and, for a located reservation, the
native custody keys of that one reservation. Only an approval's scope holds the reservation's UID
key; a revoke's never does. A step that needs a key outside the scope holds as `scope-mismatch`
before anything is issued, including before native custody of a reservation the scope does not name.
A replay of the same request discovers the stored binding and assignment and scopes them.
Each invocation's effect connection is a fresh self-minted data-account identity named
`cotal:service-host-effect:<space>`. Its credential publishes exactly the scope's keys as `$KV`
subjects, and one more token under each auth family, beside the leader reads both stores need;
discovery's credential publishes no `$KV` subject at all. That grant confines publish subjects only;
it does not restrict what a publish on a granted subject does, and the engine's own writes are only
creates and exact-revision CASes on those keys. Reads are not confined: the leader reads
are stream-wide on both stores. The effect credential never renews or reconnects. Its one expiry is
the invocation's original deadline, at most 60 s ahead, rounded up to the whole second. The broker
checks expiry in whole seconds against its own clock: it admits no connect once its current second
is past that expiry, and it closes a live connection with one whole-second timer armed at connect.
With a broker clock that agrees with the host's and timely broker and client scheduling, that close
comes within the second after the expiry, up to about 1999 ms after the deadline. This is timer
granularity, not a guaranteed close time: a skewed clock or a paused or late broker or client moves
the close either way. Neither the expiry nor the close is proof that an earlier write cannot still
settle. Losing the effect connection fences the invocation: a later write holds, and a write
in flight across the loss reports held. An effect connection that does not open holds as
`unavailable` at `effect-open` with nothing written.
Register reads admission, capacity, the selector's assignment and the name binding first. An initial
refusal writes nothing and binds nothing. Otherwise the binding is created before the capacity CAS
and the zero-history proposal create, whose times are fixed once in the binding. A refusal found
after the binding exists is recorded on it. Capacity counts entries whose `expiresAtMs` is still in
the future: at most 256 per space, 32 per owner and one per selector. Clock skew between writers
can under-count that bound; it never extends authority. Past a register's own bound an absent
proposal key is fenced with a terminal `expired` tombstone, so a delayed create loses. Every close
writes the proposal's terminal record before it releases capacity. An unobserved release stays as
recorded debt until a later read observes it.

An approval binds before its first effect, then moves the proposal to `approving` at the admitted
revision, creates the assignment, runs native custody bootstrap and writes the endpoint-gate approval
CAS. No authority-increasing step starts at or after the operation's original deadline, which is at
most ten minutes after admission and never past the proposal's expiry. An endpoint gate carrying
the approval's digest, approved or later revoked, proves that approval landed; a landing observed
after the deadline is recorded as a historical result, not current readiness. An expired approval
that holds an assignment binds its own cancel identity in that assignment, or adopts the one
already bound, and cancels natively.
The assignment record carries the complete native cancel identity `{operationId, requestDigest,
cause}`. Any authorized revoker can cancel from that record alone, and the first binding wins.
Deny-new has landed exactly when the endpoint gate reads `revoked` for this assignment. After that, an
`approving` proposal of the assignment closes as `approved` when the gate carries an approval digest
and as refused otherwise. A gate row at the key that belongs to another assignment is no evidence
either way: every revoke path that reads the gate reports deny-new `unknown` for it, as for a failed
read; an already fenced assignment is its own evidence and reports `landed`. Once deny-new has
landed on a bound assignment and native cancellation returns pending, the host evicts the
assignment's serving principal over the delivery-admin rail (`evictPrincipal`) before recording
`cancelled-nonterminal`. Immediate close requires the space's delivery daemon to answer with observer
and evictor credentials, and an already-open serving connection can still answer in the short window
between deny-new landing and the broker KICK. When eviction fails, times out or cannot be verified
gone before the cutoff bound, the revoke answers `held` at `phase: "V5-evict"` with
`reason: "eviction-unverified"` (or `"reconcile-pending"` at the invocation deadline, or `"readiness"` / `"post-write-readiness"` if the plane claim fails around the step) and
`denyNew: "landed"`, leaving the stored operation progress unchanged. Until eviction is verified, an
open serving connection can keep answering for at most its 60 s credential lifetime. Once
`ceil(T) + 71` s (`60 + 2*5 + 1` s from the revoked endpoint gate's stored broker timestamp `T`,
covering the 60 s credential lifetime, two-sided 5 s clock tolerance and 1 s whole-second rounding)
has elapsed since deny-new landed, no serving connection of the assignment can outlive its
credential, and a replay records and answers `cancelled-nonterminal` without an eviction answer. Revocation stays
nonterminal. Owner-scoped reads authorize against the subject owner fixed at binding, and terminal views carry no commands or cluster digests. None of these
records proves a human decision, broker writer exclusion, restore readiness or terminal retirement.

An authority plane opened with `serviceEndpoints` hosts these operations; without it, the default,
the plane opens no service host, no discovery connection and no `svchost.admission` write. The host
uses the plane's own claim hold, data account and actor ledger directory. Its startup MUST be named
`normal`: a restore or a missing startup refuses the whole plane open, which unwinds what it opened
and releases the claim. If that unwind cannot close an effect connection, for instance the startup
admission write's, it stops there. The open still refuses, but with the close failure; the claim stays
held; the cleanup timer, discovery, both scanners and every client opened so far stay live; and no
handle exists to retry. Until the process exits, a successor cannot reclaim the claim while those
scanners live; after exit, the existing crash reclaim applies. Discovery is one standing connection named
`cotal:service-host-discovery:<space>` on the ordinary renewing profile with the read-only grant. A
broker loss makes its reads fail until the stock client reconnects; a read that fails answers as
`unavailable` within its invocation's own limit, with nothing written. A renewal failure closes it
for good, and every later read through it fails until the plane is opened again; nothing reopens it.
Both plane fatal paths, a scanner death and a failed native-issuance cleanup, trip the host's fatal
latch, and a fence that lands while the host is opening latches it once it exists. A scanner death
or a failed cleanup while the plane closes still trips the host, so a call close is draining stops at its next step, but
it does not make the plane fatal. From the moment
plane close is called it refuses every host call, before it waits for anything. It then waits until
every call that entered before it has returned, including one still reading discovery or opening its
effect connection. An effect connection whose close failed stays owned by the plane after its call
has settled, and that call rejects with the failure. Close closes every such connection again and,
while one remains open, rejects with the claim still held, so a later close retries it; a request
that was only rejected does not hold close. A close rejected that way has already stopped the
cleanup and sweep timers, but discovery, the administrative rail, both scanners and the remaining
clients stay live, so no successor can reclaim the claim until a later close succeeds or the process
exits. Only then does close close discovery, and only after that does it release the claim. Close
itself trips no call it waits for: each ends under its own discovery-read bound and invocation
deadline, each at most 60 s. Its own scanner teardown, after that wait, does trip the host, which by
then has no call in flight, and does not make the plane fatal.

The plane and a hosted context expose `decide`, `revoke`, `name-bind`, `operation-read` and
`proposal-read` as one in-process function; a hosted context refuses it as `unavailable` while it is
not ready. The host checks an owner granter's current interactive row but authenticates no caller:
the embedder MUST authenticate the granter it passes, operator or owner. The stock auth service
serves that function on `POST /service-endpoint-host` when started with `--service-endpoints`, or
as a lane of `auth-service --spaces` whose manifest entry sets `serviceEndpoints`: the
body is `{ idpToken, request }` with no granter, the route verifies the IdP token and derives the
granter itself. `decide`, a revoke whose cause is `owner-request`, the four caller-policy operations
(`caller-grant`, `caller-revoke`, `caller-policy-read`, `caller-policy-list`) and the reads
(`proposal-read`, `operation-read` and `name-read`, each scoped to the owner's own records; a
proposal read names its endpoint's binding only when that binding is the owner's) run as the proved
owner on either face; `name-bind`, any other revoke and the admission operations are the operator's
and are served on the loopback face under the exchange capability only, with the proved subject as
the audit id. The admission operations have no engine handler in this cut and answer `unsupported`.
The engine's answer, replay included, is returned as is. Host requestIds share one space-wide
namespace, so a client MUST mint them unpredictably (16 random bytes); a guessable id can be bound
first by another owner.

`name-bind` is create-only and needs an operator granter. Its `expectedRevision` MUST be 0; any other
value answers `unsupported`, and a native control endpoint name is refused. It issues one
zero-history create of `servicename.<endpointToken>` through its invocation's custody host, whose
scope and effect credential hold only that key. The row binds account, space, endpoint, owner, the
operator's `claimReference`, requestId and the canonical request digest. Only the identical request
recovers an existing row; the same requestId with another body is a `conflict`, and any other request
for a bound name is `name-bound`. Nothing updates, transfers or releases a binding. The host verifies
no domain control: the claim reference is the operator's assertion, and an unused name is no proof.
A `held` name binding names its requestId's deterministic operation coordinate, which no operation
record carries; it recovers only by replaying the same request.

The public route `/service-endpoint-authority` exists only with `serviceEndpoints`, on both faces;
without it the route answers 404. `GET` returns `{v:1, kind:"service-endpoint-authority-info", space,
accountPublicKey, issuer, keys}` for the receiver's own account with `cache-control: no-store`:
`issuer` is the exact `iss` its service access bearers carry and `keys` the Ed25519 verification
keys it publishes at `GET /jwks`, public coordinates only (`kty`, `crv`, `kid`, `x`, at most 16),
each a canonical encoding of a full-order point; a key of small order is refused on both sides. A
guest verifies its access bearer under them before it brands its serve grant (§13.6). A door that
predates the identity answers the four account fields alone, and a guest that needs it refuses to
serve rather than brand unverified. `POST` takes one
envelope of at most 2 MiB. The proof is the credential on either face; the loopback capability is
never read. A request naming another account or space is refused before its proof is used. The proof
kinds each operation admits are fixed: register needs IdP; activate needs IdP or a renewal proof;
renew needs a renewal proof; ready needs an access proof; status admits all three. Any other pairing
is bad shape (400). An IdP proof verifies under the pinned issuer and exact audience, and its subject
derives the owner, who also needs a current interactive cli or web row. A renewal or access proof
verifies against this context's own issuer keys and yields its signed witness, never an owner's
authority: its owner is the witness's, and a request that carries a witness must carry the proof's.
Status carries none, so a renewal proof's own witness is the expected one. A refused proof counts
against the face's refusal budget and answers 401, or 429 once that budget is spent; a valid proof
never consumes it. Protocol answers are 200 for `registered`, `credential`, `ready` and `status`, 202
for `approval-required` and `pending`, and for `denied` 409 on a conflict, a closed proposal or a
moved registration, 422 on refused input, 429 on a bound and 403 otherwise. An answer that cannot be
completed after the proof, an unread, unknown or inconsistent record, or a `held` engine answer is a
503 with no protocol echo, because the request may already be bound.

Register compiles the submitted closures in memory. Each cluster digest names a submitted manifest
whose root names a submitted cluster document, each verified against its content digest. The schema
closures the commands reference (each `inputDigest` and `outputDigest`) MAY be submitted with them;
a submitted one is admitted only whole: its manifest at that digest, its root and every member
present, and the bundle recompiling to that closure digest. Every artifact must belong to a declared
cluster closure or to a referenced schema closure. A schema closure that is not submitted is not
refused: the host publishes the canonical void closure itself when it opens service endpoints, and
any other schema closure is the registrant's to publish. The proposal's commands are exactly those
documents' declarations; a journal-class command, or one declaring a governed trait (`ai.cotal.guarded`,
`ai.cotal.priced`), is refused as `unsupported-runtime`, in the proposal phase and the registration
phase alike. A native control endpoint name (`auth`, `delivery`, `manager`) is refused as
`permission-denied` before any effect and binds nothing. The engine requestId is the first 32 lowercase hex
characters of SHA-256 over the canonical JSON `["cotal-service-endpoint-authority", 1, account,
space, owner, endpoint, instanceId, operation, requestId]`, with the derived owner, so the full public
idempotency key selects the binding. That binding's request digest covers the public request's
canonical digest, which excludes the proof: a changed public body under the same key is a
`conflict`.

Register has two phases, chosen by the derived owner's assignment at the selector. Until that
assignment's endpoint gate carries an approval (no assignment, or one whose approval is still
settling), register is in its proposal phase, which takes only `expected:{state:"unregistered"}` and
answers `conflict` for any other. A first admission answers `approval-required` with the proposal id
and digest. A replay answers from the proposal as it is now: `approval-required` while it is live and
unexpired, also while its approval is in progress; `pending` at phase `approved-unregistered` if its
approval landed after the phase was read; and `denied` once the proposal is refused or expired or its
approval revoked. An undecided proposal reads as expired once the whole second of its expiry has
passed, before any tombstone closes it. The door never answers expired before the host would refuse
its approval, but its other answers can trail the expiry: an undecided proposal can still read
`approval-required` or `proposed` for up to one second after it; a proposal whose approval is in
progress answers `approval-required` to a replay and `proposed` to status, with no expiry mapping on
either, until that decision settles; and a first admission's `approval-required` is computed when the
proposal is created, so an admission that was held and settles on a later replay can produce it after
the expiry, not only deliver it late.

Once the gate carries an approval, register is in its registration phase, and so are activate, renew
and ready. Each of these requests, in order: proves its caller as above; resolves the caller's own
assignment at the selector before any read by request key, so another owner or a selector with no
assignment answers `permission-denied` (a revoked one `approval-revoked`) and any witness the request
carries must name that assignment's selector, owner, serving actor and lifecycle UID; reads its
intent `svcint.<id>`, where `id` is the engine's operation id of the request's engine requestId; and,
only when no intent exists, checks the state the request needs. A register key keeps the binding its
proposal phase gave it: the operation record of the same id, when one exists, must be a register
admitted with this body, else `conflict`, and must name the approved proposal; a key whose proposal
was refused or has expired answers `proposal-refused` or `proposal-expired`, as its proposal-phase
replay does, and any other proposal is `conflict`. Both are decided before the state check and before
anything is written. A registration needs a bound
assignment with no cancel identity, an approved gate without `activationIssued`, a recompiled surface
whose proposal digest equals the approved proposal's, and an `expected` that matches the current
registration stamp exactly (no stamp for `unregistered`); refusals are `approval-revoked`,
`registration-active`, `approval-mismatch` and `conflict`. Activate, renew and ready need their
witness to be the current stamp's, else `stale-witness`. A new admission then lists its id in the
instance's index `svcintx.<endpointToken>.<instanceId>`, which is created with the assignment's owner
and checked against it on every read; an id already listed takes no slot, and a 65th id is
`resource-exhausted` (429) before any effect. It then creates its intent with zero history. The
intent records the operation, account, owner, selector, the public requestId and digest, the
registration the request names (register's expected one, or the request witness's) with that
witness's digest, and its admission time. No proof, token or reply is ever stored. An existing intent
with another digest is a `conflict` before any state check, and a create that loses to an equal
intent is a replay. Intents and the index are never updated, pruned or deleted in this cut: they
stay for the assignment's lifetime, and an id listed without an intent (a stop between the two
writes) stays listed.

Every effect is then evaluated against current native state. A registration answers
`approval-revoked` first if the assignment is revoked. Otherwise, when the current stamp names this
request (requestId and digest), it answers the top-level `registered` with that witness and snapshot,
before or after activation and readiness: no barrier, no epoch advance and no artifact publish.
Otherwise it answers `registration-active` once activation has been issued. A gate frozen by this
same request's operation resumes with no further check here; any other request requires the gate
open (else `registration-pending`), `expected` to match the stamp (else `conflict`), and a live
approval (else `expired`). It then publishes each submitted artifact
create-only to the contract store and runs the native registration barrier and spec registration
under the request's operation id, with no repair cursor (a service's credential family is empty
before activation). The barrier freezes the gate revision it observes after those publishes
whenever the gate is not frozen by this request's operation, which includes a request that read it
frozen and finds it reopened, and the request checks again on exactly that revision before anything
is frozen or written: a stamp that already names this request answers as a replay does, and a gate
that moved answers `conflict`, or `approval-revoked` once revoked; those answers are definite. A
gate the recheck finds frozen by this request's own operation with no stamp yet is another
invocation of the request still running, so this one is held and answers 503, and its replay resumes
or recovers it. A request whose barrier observes the gate already frozen by its own operation
resumes with no recheck. A refusal the native barrier makes itself, such as a gate it observes
frozen by another operation or a freeze it loses after the recheck held, is a held step that answers
503. It answers `registered` only once the stamp names this request. A first
registration keeps process epoch 0; a pre-activation re-registration advances it. Activate requires
the gate open with a live approval and native root, the request witness to be the current stamp's,
and then lands the monotonic `activationIssued` CAS unless it already holds. Renew requires the same
and an activated gate, and writes nothing. Both answer `credential` with a fresh access bearer and
renewal proof whose expiries are fixed when the door admits the request: at most 60 s and 24 h, and
never past the native root's or the approval's expiry. Material that cannot be minted is `expired`
only once its fixed access expiry has passed; any other failure answers 503, and the replay mints.
A replay of either mints replacement material for the same current registration; earlier material
keeps its own expiry. Ready requires the same as
renew, plus the native name binding at the witness's revision, and writes the service-reported status
`ready` at the witness's process epoch and spec revision, with `reportedAt` in Unix seconds, fenced on
the gate's epoch. It answers `ready`. Every write of a serving request goes through its own
invocation, whose effect credential publishes exactly its intent and index keys and that operation's
effect keys (the endpoint gate for register and activate, the spec and governance head for register,
the status for ready), and publishes and reads back exactly the submitted artifacts. The
credential also grants an exact Direct Get on each records key the operation reads, but the
registry's KV handles are bound without Direct Get: every auth and records read of a serving
effect is a leader message get (`STREAM.MSG.GET` last by subject) under the base read grant. The
native registration and the ready status write through their own
client on that connection, and a fatal latch closes the connection, so none of their requests is
issued after the fence; a request already issued stays unknown.

A serving client keeps one requestId per (operation, witness), persisted with the witness and its
renewal material in its single-owner store before dispatch, and reuses it, with an unchanged body,
after a restart. Only a pre-activation re-registration produces a new witness and so new keys. An
activated instance therefore needs a handful of keys for its life, and the 64-intent bound is
reached only by a client that draws fresh keys.

Status takes `target:{kind:"instance"}` or `target:{kind:"operation", operation, requestId}`, where
`operation` is one of `register`, `activate`, `renew`, `ready` and `revoke`; this selector replaced
`{kind:"operation", requestId}`, which no longer parses. An owner's IdP proof reads that owner's own
requests and assignment, and only while the owner holds an interactive row, as for every owner
request: without one it is `denied` `permission-denied` (403) before any read. A renewal or access
proof reads only intents whose witness digest is its own, and the instance only as its own
incarnation; a register with no intent is not readable by it. A witness naming another selector
reads `not-found` before any read, and on a bound assignment a witness that does not name the
binding reads `not-found` before the precedence below, so another instance's revocation is never
visible to it.
Another owner's request reads `not-found`. `revoke` answers `denied` `unsupported`. Every required
record that is unreadable, missing where it must exist, or inconsistent with another answers 503,
never `not-found` and never a `superseded` whose ids were not read from records. An operation status
follows this precedence:
- an id listed in the index without its intent answers 503; it stays 503 if a later replay is
  refused, because no effect ran or can run and status never guesses absence;
- with neither record, a register is in its proposal phase (below) and anything else is `not-found`;
- a bound cancel identity or a fenced assignment answers `revoking` first, with phase
  `deny-new-landed` once the gate reads revoked and `deny-new-pending` before;
- a register intent answers, first match wins: `registered` or `ready` when the stamp is this
  request; `superseded` with this request's id and the stamp's when the stamp names neither this
  request nor its expected registration, or names the expected one after activation; `registering`
  at phase `barrier` when the gate's pending registration is this request; `registering` at phase
  `admitted` when there is no stamp and nothing was expected, or the stamp is the expected one before
  activation, with the gate open or frozen by another request; otherwise 503;
- an activate, renew or ready intent answers `superseded` with its registration's id and the stamp's
  when the stamp moved on, `registering` at phase `barrier` with the other operation's id while the
  gate is frozen, and `registered` or `ready` when the current witness is the intent's; otherwise 503.

A register with no intent answers from its proposal-phase operation record: `registering` while that
register is in flight, `refused` for a refused register or a closed proposal, which stays refused and
never reads another proposal's assignment, `proposed` while its proposal is live and unexpired or its
approval is in progress, `revoking` once the assignment it approved has a cancel identity, and, once
approved, `approved-unregistered` with the gate's approval digest while no registration exists, or
`superseded` with the current stamp's request id once another request registered: this request can
never register, because its replay would expect no registration. Instance status answers the
caller's assignment as it is: `revoking`, `registering` at phase `approving` while its approval
settles, `approved-unregistered`, `registering` at phase `barrier` while the gate is frozen,
`registered` or `ready`, and for a service proof whose registration was replaced, `superseded`.
`registered` and `ready` say only that the request's registration is current; neither says whether a
reply was delivered or whether an activation landed, and the recovery is always to replay the same
request.

An authority plane opened with `serviceEndpoints` also composes the native service callout. A
connection presenting a service access bearer is minted only for the current bound assignment its
witness names, which the service host reads, on its own writer connection
`cotal:service-callout:<space>`. That writer adds the endpoint gate and endpoint credential families
to the base writer grant; a broker grant cannot confine those families to service assignments, and
the native mint writes only the bearer's own rows. A fenced plane or a latched host refuses the
mint. Registered closures are read back from the contract store on the issuer connection's
exact-subject Direct Get. The Describe view, caller policy, terminal retirement and restore remain
unsupported: a host revoke refuses new activation, renewal, readiness and connections and, when the
delivery daemon answers, evicts the assignment's open serving connection until it is verified gone
before confirming `cancelled-nonterminal`. Between deny-new landing and that close, or while a
revoke is held without verified eviction, an open serving connection can still answer for at most
its 60 s credential lifetime (`ceil(T) + 71` s with two-sided 5 s clock tolerance and 1 s
whole-second rounding from the revoked gate's stored broker timestamp `T`, after which a replay
completes without an eviction answer), while root and assignment records remain nonterminal.

A local scoped Describe callback may receive immutable request context alongside the caller.
Its subject comes from actual dispatch, and its fingerprint is the canonical digest of
`{subject,envelope}`, using the complete original decoded JSON envelope after native Describe
validation. A picked parser projection cannot substitute for that envelope. Local receive time
is monotonic and captured before validation; deadlineMs remains the original relative budget.
This is receiver-relative context, not a publisher-start timestamp. The context exposes no raw
proof bytes. Neither a context value nor its digest establishes actual receipt or authority to
another process; a trusted observer must establish that independently.

The service authority's read-only `describe-view` request adds the complete current `witness` and
`observation:{subject,fingerprint}` to its common coordinates. Only service-access proof is admitted.
The subject must be an untargeted native Describe for this space and endpoint; an instance route
must name this instance. Parsing does not prove that the request was observed. The host must verify
current native service authority and an independent live observation before evaluating caller policy.

Its successful result has `state:"view"`, the matching witness and observation,
`basis:"principal-policy-v1"`, unique declared command names and positive integer `validForMs` no
greater than 2000. That basis denotes current principal-policy visibility, not the connected
credential's exact permission ceiling. The serving client verifies commands against its registered
surface. It requires request and response no-store, original receive-relative budget and the host's
remaining duration after subtracting the full local query roundtrip. Proof, preparation, HTTP body
and validation work cannot restart the deadline. Missing access proof never triggers IdP login.
Transport failure on this read is not an unknown mutation outcome. The host's current-root,
observation, source/provenance and freshness checks remain mandatory beyond this wire shape.

A service access bearer uses the user-token shape with `act.view: "service-endpoint"`.
Its closed payload has `iss`, scalar `aud`, `sub`, `iat`, `nbf`, `exp`, `ver`, `scope` and `act`.
Its protected header has only `alg: "EdDSA"` and `kid`. The closed actor has `owner`, `actor`,
`scope`, `lifecycleUid`, `credentialId`, `view` and `service`. Both scopes are empty lists.
The closed service claim is `{duty: "serve", witness}`. The complete witness binds the same
space, owner, actor, native lifecycle UID and root credential as the outer bearer. Parent, manager,
session and transfer claims are forbidden. Times are integer Unix seconds, `nbf` equals `iat`,
and the fixed expiry is at most 60 seconds after issuance. Validation refuses at the original
expiry, without extending it through clock tolerance. Ordinary exchange and profile construction
MUST refuse this view. Only a dedicated service authority path may issue and authorize it after
current native root, approval and registration checks. Signature validation alone does not
establish that authority.

The dedicated callout authenticates the sealed broker request before using its user key, server
key or client id. It captures admission time before authority reads and fixes native expiry no
later than the access expiry or admission plus 60 seconds. It derives serving permissions from
the current native registration, preserves principal-name attribution and uses the separate
client inbox name. Native issuance and receipt checks and final root authorization precede the
encrypted response. An expiry reached while encoding or sealing that response refuses release.
An unconfigured or non-native service authority cannot fall through to ordinary actor hooks.

A service renewal proof is a separate EdDSA JWT class with protected `typ:
"cotal-service-renewal+jwt"`, `alg` and `kid` headers. Its closed claims are `ver: 1`,
`kind: "service-renewal"`, the complete registration `witness`, its canonical `witnessDigest`,
and `iss`, `aud`, `sub`, `iat`, `nbf`, `exp`. Issuer and key resolution are pinned by the host;
audience is the one space and subject is the witness owner. `nbf` equals `iat`; expiry is a fixed
Unix-second deadline no more than 24 hours after issuance. Validation rejects the proof at its
original expiry and binds every witness coordinate, not just the service name. User/connect token
validation rejects this JWT class even if it carries actor-like claims. A normal user bearer is
not a service renewal proof.

The signature primitive does not establish current authority. Before issuing or accepting service
authority, the host checks the current native root, approval, registration and operation eligibility.
It bounds expiry by root and approval expiry. Signing cannot extend a supplied fixed deadline;
material that expires while signing is not released. Renewal proofs contain no ordinary capability
scope and are never native DATA-account credentials.

**`holderPrincipal` is ALWAYS a CONNZ-attributable `<owner>.<actor>` in
BOTH families** (the barrier KICKs it; an endpoint NAME is not attributable and never sits
there): in `cred.` it is the caller principal; in `epcred.` it is the serving instance's own
connection principal, copied from the endpoint gate's `principal`, while the endpoint NAME that
forms the `epcred.` KEY is a SEPARATE row field, so the key identity and the eviction target
stay disjoint (an `epcred` row that put the endpoint name in `holderPrincipal` could never be
KICKed). The `cred.`/`epcred.` families hold ONLY conformant ledger rows:
implementation staging, half-minted state, and tombstone fences live in a distinct
`stage.` family, never under a ledger prefix a barrier enumerates.

Service-callout `epcred` rows also carry the closed `serviceConnection` object
`{userNkey, serverId, clientId}`. The user and server keys are checksum-valid NKeys of their
respective kinds; clientId is a positive safe integer from the authenticated broker request.
These fields are forbidden in the `cred` root family. Service issuance requires this binding,
preserves it during staging and leader-reads the row and unchanged gate authority after its CAS.
An ordinary serving issuance cannot carry service connection evidence. These rows prove issuance,
not broker acceptance or response delivery. Native root authorization remains separate.

Service-callout natkey evidence additionally carries
`service:{witness,credentialId,connection}`. The outer credentialId is the native root; the nested
credentialId identifies the issued service JWT in epcred. The connection is the same authenticated
broker triple, and its user key must match the natkey key. Recording checks the active epcred
binding before and after the create-only write, verifies its receipt, reauthorizes and checks the
original expiry before release. Existing receipt history cannot be reused. Expired service evidence
is retained until topology-qualified retirement authorizes removal; the ordinary expiry pruner
reports it separately and cannot remove it. That terminal pruning path is not implemented yet.

**Native-key issuance evidence.** Every callout success first writes one create-only
`natkey.<userNkey>` row in the same auth bucket, where `userNkey` is the broker-generated
per-connection user public key the minted JWT is issued to (never the client's inbox name or a
display name). The row is the closed v1 record `{v, space, owner, actor, lifecycleUid,
credentialId, view, connId, iat, exp}`, taken from the validated bearer's own signed claims
(already equality-checked against the current row) and from the minted JWT's own `iat`/`exp` (a
session-caller's is its grant's). An existing row for the key, under any lifecycle, refuses. After
the write the responder re-reads the lifecycle and credential authority in the same stream; only
then may the JWT leave. Any failure is a signed deny. A row is evidence of an issuance, not proof
that a client received the JWT or that the broker accepted the connection: a write that landed
before a refusal stays. `natkey.` is not a ledger family and authorizes nothing. The issuing
service removes a row only after its `exp` plus the clock tolerance. Startup performs a bounded
cleanup check, then the service continues the walk in bounded background batches and repeats it
on its own timer. The walk uses the leader-served `STREAM.MSG.GET` `next_by_subj` read (never a
consumer) and purges each row pinned to the sequence it read, with the bucket's marker TTL on the
purge marker so it expires too. A row that does not parse fails the boot open if encountered in
the startup check, or fences the running service when a background batch reaches it. Connections admitted
before this row existed, responders that do not write it, and static (non-callout) JWTs have no
row. This evidence names keys; it does not by itself stop a still-authorized bearer from
connecting again under a fresh key.

**Remote manager-service authority (user-auth only).** `manager-service` is one CLOSED,
server-authored authority view, not a profile name, arbitrary bearer profile, or client-supplied
permission set. The human exchange serves only a signed-in human whose current actor-ledger row
contains the dedicated `supervise` scope. A trusted host composition may separately issue the
owner-bound platform supervisor registration material defined in §13.15, without a human exchange.
`spawn` and `admin` never imply `supervise`, and `supervise` never
implies either. Only the loopback/operator exchange MAY issue this view; the public exchange and
every managed-agent secret exchange MUST refuse it. The callout re-reads the ledger row at exchange
and connect, so a missing, narrowed, or revoked `supervise` scope denies the next view exchange and
new connection with the full re-grant requirement. A plain user bearer remains `agent`-scoped.

The view names exactly one ordinary derived owner, a fixed server-selected manager actor, that
actor's lifecycle UID, and one opaque locally selected `instanceId`. The actor and instance id are
not client-selectable, and the view grants no second manager instance, other endpoint, or other owner.
It may reach only the manager instance's own `svc.manager.<instanceId>` registration/status,
pre-authorized immutable contract publication, endpoint rails, and the disjoint
`epgate.manager.<instanceId>` / `epcred.manager.<instanceId>.<credentialId>` family. It does not
confer the space signer, callout signer, owner secret, static provisioner credential, generic
stream/KV authority, or authority over another instance's gate, records, contracts, or
credentials. A manager-service credential is ledgered and gated exactly as this section requires;
its `holderPrincipal` is the derived-owner/fixed-actor principal, never the endpoint name.

The typed protocol includes two host-owned registration-maintenance operations. An
`evict-family-principal` request names `principals`, 1 to 256 distinct holders, so a restart's
family eviction costs one request and one family scan per 256 holders. The host MUST enumerate the
authenticated caller instance's `epcred.manager.<instanceId>.*` family once per request and refuse
unless every named principal is one of its holders. The host, using its signer, then mints the
bounded delivery-admin caller, requests `evictPrincipals` for the set, and returns `evictions`, one
closed `EvictionResult` per principal in request order; a garbled, foreign, misordered, or
contradictory result MUST NOT authorize. The participant never receives that credential. A
`reconcile-registration` request MAY name another manager instance in the same space only to clear
an abandoned governance-slot holder. The host MUST observe that target's frozen registration gate,
prove both the freeze-holder and its distinct registration executor `gone` under complete liveness
sweeps before any repair mutation, run the normal registration repair with verified eviction, and
refuse live, unknown, incomplete, unestablishable, or non-registration states. The host MUST derive
the executor principal from the target gate's owner and instance, never the requesting owner's
identity. A complete sweep proves connection absence at observation time, not operating-system
process death or exclusion of a later executor reconnect. There is no force path. A participant
credential still gains no direct authority over the target gate, records, family, or delivery-admin rail.

The bounded executor returned by `prepare` is renewable through `renew` for the same public nkey and
current open registration. A remote manager MUST obtain a fresh executor before maintenance or clean
deregistration when its retained credential is not healthy. A restart MUST drive family eviction
through the host operation before advancing its epoch. A registration blocked by a foreign frozen
manager governance slot MAY request guarded host reconciliation and retry exactly once.

The typed protocol also carries two host-owned MANAGED-AGENT operations,
`manager-managed-agent-enrollment` and `manager-managed-agent-prepare-retirement`. Both name the
authenticated owner's own managed agent and both require the caller's current `supervise` scope;
`spawn` and `admin` never imply it. Both MUST be authorized against the caller instance's CURRENT
open manager gate: the gate's principal MUST equal the server-derived serve principal, its process
epoch MUST equal the request's `serveEpoch`, and the request's registration proof MUST match the
proof the host issued for that registration revision and epoch. An enrollment request MUST carry the
SHA-256 digest of the agent's standing actor token and never the token itself, and MUST NOT carry a
lifecycle UID: the HOST selects it, because only the host can observe the retirement tombstones that
make a UID permanently unusable. A prepare-retirement request MUST name a target owner equal to the
authenticated owner, and its `opId` MUST equal `managedRetirementOpId(target.lifecycleUid)`,
recomputed by the host rather than trusted, so one lifecycle never carries two terminal operations.

These two operations mutate host-owned storage, so an implementation that owns no such storage MUST
refuse them with `unimplemented` rather than answering a manager-lifecycle phase for them. An auth
service that owns the actor ledger and the space's provisioning authority answers both itself, after
the same decision. Its enrollment writes the managed grant at a fresh host-minted lifecycle UID with
a parent the ledger's delegation envelope bounds it by, and then provisions that UID's durables. The
grant's read is the set those durables read: `target.allowSubscribe`, or `target.subscribe` when
that list is omitted or empty, and the bound measures the same set. The
parent is the request's supervising actor unless the request carries `spawn: { served, runId? }`, the
manager `spawn` request subject the participant served and, for a run's spawn, the run id. The host
reads every manager `spawn` request subject published in the space and takes the caller from a
subject it observed, never from the request's word: the broker locks the caller and a per-call nonce
into that subject. Each observed subject enrolls one helper: the first enrollment to name it within
the observation window takes it for that enrollment's helper (`target.actor`) and token digest, and a
later request naming the same helper under the same digest is that enrollment retried and is answered
again. A subject the host did not observe, or one taken for another helper or digest, MUST be refused
with `permission-denied`, as MUST one whose caller belongs to another owner. Without `runId` the
observed caller is the parent. With it, the run MUST be admitted on the requesting instance and not
revoked, and the caller MUST be that run's driver
(§14.8); the parent is then the run's starter, and the admission's `delegation` bounds the helper as
well. On the static path the manager bounds a helper by its caller's evidence instead (§13.15). A
provisioning failure revokes the grant and releases the footprint before the refusal. An enrollment
whose token digest matches the agent's standing grant is a retry of that enrollment and reads no
observation. It resolves its read set as a fresh enrollment does and MUST be refused with `conflict`
when that set is not the held grant's read, telling the caller to retire that lifecycle and enroll
again. A grant an older host wrote for a target that named only a subscribe set records no read, so
a retry of it is refused. A retry walks the held grant through its parent's
current delegation envelope and refuses
as a fresh enrollment would when the grant falls outside it;
otherwise it answers the held UID and provisions it again, and its failure leaves that grant in
place. While the agent holds a grant with another digest, enrollment MUST be refused
with `conflict` until that lifecycle's retirement is prepared, so a successor never takes a running
agent's grant. Its prepare-retirement releases the target UID's broker footprint and then revokes the
grant, only while the grant still names that UID, so a repeated request is harmless. The service runs
enrollment and prepare-retirement of one agent one at a time, and every revoke it performs names the
UID it releases. The enrolled agent's bearer exchanges at the public exchange face, so an auth
service without that face MUST refuse enrollment with `failed-precondition`. A host
platform that owns the writers MAY intercept them on its own authenticated route and obtain the
decision alone from the auth service's loopback door
`POST /manager-service-authority/verify-enrollment`, which carries the same loopback guards as the
managed-retire door (POST only, no `Origin`, JSON, the per-start capability, a closed
`{ owner, request }` body). That door MUST derive the caller's capability scope from its own ledger
and MUST NOT accept a scope from the caller. For an enrollment it decides the parent as above, bounds
the target by that parent through the ledger's delegation envelope and, for a run's spawn, by the
admission's `delegation`, refuses an over-wide target, and answers `parent`. It measures a list the
target omits as empty, so a host that fills an omitted list MUST fill it from no more than the
parent's grant. The host MUST record the parent on the grant it writes, so that narrowing or revoking
the parent reaches the helper. The door decides only: it mints nothing, writes nothing, and returns no
secret.

Two further host-owned kinds address the hosted runtime of an already-enrolled managed agent:
`manager-managed-agent-runtime-create` and `manager-managed-agent-runtime-status`. Each carries the
managed-agent envelope plus exactly `target: { owner, actor, lifecycleUid }`. Both schemas are closed:
an unknown top-level or target field, including `providerRef`, `handle`, or `name`, MUST be refused as
`bad-request` with no effect. There are no participant stop, adopt, or probe kinds. Both MUST be
authorized with the same gate, epoch, and proof checks as enrollment, with a target owner equal to the
authenticated owner, and with `supervise` read from the host's own ledger row for the manager actor.
The decision yields only the verified owner, instance id, manager actor, and target. A status decision
authorizes no effect. An implementation without host intent storage MUST refuse both with
`unimplemented`. The answer carries `state` (`reserved`, `creating`, `bound`, `create-unknown`,
`closing`, or `closed`), `readiness` (`ready`, `bound-not-ready`, or `none`), and an optional
`retirementPhase`. An enrollment result MAY carry `runtimeIntent: { state: "reserved" }`, which is
display-only and MUST NOT be treated as authority.

The host, not the participant, issues every data-account credential requiring the account signing
key. The only remote path is the lifecycle- and instance-bound typed protocol of §13.6; a broader
bearer or a generic credential-mint endpoint is non-conformant. Its gate is frozen before staged
material becomes usable; every release is preceded by the ledger write and gate CAS; and all
replay/idempotency coordinates bind the owner, fixed actor, lifecycle UID, instanceId, operation,
and public nkey. A remote manager may provision a managed descendant only after the host validates
that its current owner equals the manager-service owner and the current manager grant; that is a
same-owner validation seam, not delegated signer authority. Revocation freezes the one family,
rejects fresh material and new connections, and proceeds through the bounded renewal/verified
revocation policy below. It MUST NOT silently substitute static or local authority.

**Platform control authority (service view).** `platform-control` is a second CLOSED,
server-authored manager authority view, beside and separate from `manager-service`. It lets a host
platform run one control manager per assigned data account without any human's session. It is not a
profile name, not an exchange view, and not a generic host profile: the public exchange, the
loopback exchange, and every managed-agent secret exchange MUST refuse it as a view. Its holder is a
platform principal. The holder's owner is a platform owner token, `p_` followed by 26 base32-lower
characters, which the host derives from the space's owner secret, the space, and the assigned
data-account public key. This extends the §2 owner-token format for this view's principals and
their same-owner descendants only; everywhere else §2 stands. A platform owner token is disjoint
from every `u_` derived owner, from `local`, from nkeys, and from the §13.2 mode words. The host
MUST NOT derive it from, or bind it to, an IdP subject, and MUST NOT name a `u_` owner on this path.
No human is authenticated, and no ledger `supervise` scope is read or synthesized.

The view exists only while the host's current platform-control assignment names it. An assignment
is one row `{ space, accountPublicKey, instanceId, lifecycleUid, predecessorInstanceId?,
assignmentRevision, state }` that the platform backend alone writes. An account has at most one
current row, so it has at most one platform control instance. The host MUST read it fresh for every
request under this view
and MUST refuse, writing nothing, when it is absent or `revoked`, or when it disagrees with the
request's account, instance id, lifecycle UID, or assignment revision. A failed read MUST refuse
rather than reuse an earlier answer. The instance id and lifecycle UID are the assignment's, not
the caller's choice. They stay the same across the instance's restarts: a restart re-registers
through the same-principal registration barrier at an advanced process epoch and is never a second
instance. The actors are the same fixed functions of the instance id. When the assignment names a
`predecessorInstanceId`, the host MUST refuse `prepare` and `activate` with `failed-precondition`,
writing nothing, while that instance has a current `svc.manager` registration or a `frozen`
issuance gate. The host only reads that instance's rows. It MUST NOT probe, freeze, evict, revoke,
reopen, or deregister them. Apart from the
holder's owner and this authorization source, the view is the `manager-service` family: the same
`svc.manager.<instanceId>`, `epgate.manager.<instanceId>`, and
`epcred.manager.<instanceId>.<credentialId>` rows, ledgered and gated as this section requires, with
`holderPrincipal` the platform owner plus the fixed actor.

The view MUST NOT reach an instance whose issuance gate names another principal, including an
instance a signed-in human registered under `manager-service` and a manager registered under the
`local` owner. There is no force or takeover path between the two views. Such an instance retires
through its own owner's path before a platform instance may register. A re-registration never
changes an instance's owner, so the view never binds to an existing instance registered under
another owner. It registers its own assigned instance once that instance's predecessor has left
through the predecessor's own path. Both registration proofs bind the owner, so a `manager-service` proof never
validates under this view and a `platform-control` proof never validates under `manager-service`.

A manager holding this view MUST run with no local signing trust and no local or custodial runtime
(pooled control). The view confers no space signer, callout signer, owner secret, provisioner
credential, or launch authority. It provisions, enrolls, retires, validates, and authorizes only
same-owner descendants, whose owner is its own platform owner token, and grants nothing over a
human owner's agents.

**Environment manager authority.** `environment-manager` is a third CLOSED, host-authored
manager authority family. It admits one signerless manager and at most one managed child
lifecycle in one provider environment. It is not an exchange view or caller-selectable
profile. Every human, public and managed-agent exchange MUST refuse it. Its owner is the
ordinary derived owner recorded by the hosting authority, not a synthetic human ledger
row or the `platform-control` owner. Neither this family nor its bootstrap authenticates
an owner's IdP session.

Before issuance, the external authority MUST durably bind the environment record ID,
owner, space, data-account public key, manager instance ID, manager lifecycle UID,
bootstrap caller triple, admission revision and finite expiry. These coordinates come
from host admission, never guest claims. The bootstrap caller uses that manager lifecycle
UID and the sixth fixed actor `manager_bootstrap_<instanceId>`. This temporary actor is
separate from the five standing identities. Admission reserves the UID, creates
`epgate.manager.<instanceId>` open, then freezes it `open → frozen` under one host-selected
registration operation intent in the same admitted operation, all before bootstrap mint.
A gate is never born frozen under registration. The closed endpoint gate row gains the
optional immutable discriminator `authorityFamily: "environment-manager"`, written only
by this admission and retained by every subsequent CAS at open, frozen and retired states.
It cannot be cleared or reassigned. This extends §13.1's endpoint gate row grammar by
that single optional field and one literal value; any other value or new field remains
refused. This gate-level marker, not an op on an open gate, keeps symmetric family checks
effective after activation; existing open/op rules remain unchanged. Only the trusted host
may write this family's gate, repair cursor or credential ledger. The environment supervisor
and executor MUST NOT reuse the shipped `remote-manager` profile, whose direct writes
could remove this marker. Fixed mediated profiles below keep those writes host-only;
field-level immutability is not claimed for a credential that can publish the whole row. Staged environment, revision and operation coordinates use `stage.<opId>.…`
and the operation's normal retention. No new permanent `stage.` key is introduced.
The retained retired gate remains the permanent terminal family marker. The bootstrap mint writes `cred.<managerUid>.<credentialId>` with the native
`sourceChain: [root]` lineage (§13.1) and admission expiry, then CAS-pins that staged gate before returning
material. Only the fixed bootstrap profile is usable in this pre-preparation phase.
`prepare` continues that same registration operation, never a second intent.

Every issuance pins the admission revision through its native issuance-gate CAS.
Termination MUST fence that gate and revoke the bootstrap credential before marking the
private admission ended. Before activation it aborts registration `frozen → open`, then
runs retirement `open → frozen → retired` under its own intent. After activation it runs
retirement alone. No bootstrap mint or preparation is admitted without the admission's
same live registration intent, regardless of revision, so the abort's reopened interval
mints nothing. Gate advancement and verified revocation precede private admission ended. Issuance records the revision it observed in its gate intent and CAS; a termination
advance makes the stale CAS fail without returning material. A crash between those steps
leaves closing/retirement-pending state and resumes the same intent. Auth unavailability
cannot prevent bounded provider termination, but MUST NOT be reported as completed authority
retirement. The auth gate is the issuance fence; the private admission store records its
outcome. A fresh admission read alone MUST NOT permit material to escape a concurrent
termination. The admission also records the only permitted
child actor and its delegation ceiling. Its first enrollment binds one host-selected
child UID permanently; retirement does not permit a second child lifecycle. This is a
single-shot environment: a crashed child cannot be relaunched under its handed-off UID
(§13.17) or replaced by another UID. Lang reports that failure; a replacement requires a
new admitted environment. Missing
manager registration, child enrollment, run admission or terminal retirement policy MUST
refuse admission before bootstrap issuance.

The authority MUST re-read that binding for every request, bootstrap and renewal included.
An absent, expired, ended, destroyed or mismatched binding authorizes nothing. A failed
read refuses rather than reusing a previous decision. The registration, five manager
identities, process epochs, credential ledger and issuance-gate barriers remain those of
this section and §13.6. This family MUST NOT construct a human `supervise` holder or use a
platform-control holder to reach issuance. Credentials MUST expire no later than admission
expiry. A registration proof alone is not bearer authority: later requests require the
broker-authenticated, instance-bound caller issued for the corresponding manager identity,
the current registration proof and the current process fence. The host-issued proof MUST
also bind this authority family, environment ID and admission revision. A human or platform
registration proof MUST NOT validate here, nor an environment proof under either other
family. This requires a distinct, family-discriminated environment registration-proof
derivation binding the existing coordinates and artifacts plus environment ID and admission
revision; the current human/platform derivation cannot be reused unchanged. Admission MUST
refuse an instance already bound to another family, including the same owner's human
manager; it provides no takeover or force path.

Symmetrically, human `manager-service` and `platform-control` prepare, activate, renew,
maintenance and retirement MUST refuse `permission-denied` before effect for an instance or
lifecycle whose gate or stage names `environment-manager`, under any owner. They gain no
takeover or repair path through this insertion. The family check precedes any freeze, epoch
advance, liveness probe, eviction, deregistration or credential issue. An unreadable family
binding refuses. Environment-bound cleanup remains the external host's admitted path.

The manager and child MUST have separate effective OS users and private material stores.
Child launch material crosses into the child's store by value, never as paths into the
manager's store. The child MUST NOT receive the provider credential, hosting or model
sponsor key, account signing seed, owner IdP token, manager credentials or manager proof.
A runtime unable to enforce this boundary MUST refuse launch. Provider RUNNING alone
establishes neither manager nor child readiness. Their presence binds the opaque
environment record ID through the existing `environment` field.

**A read is never a fence; only a CAS write is.** JetStream `DIRECT.GET` may be served by a
follower or mirror and gives NO read-your-writes guarantee (a mint that *reads* the gate can
observe a stale `open` after a barrier froze it on the leader), so the auth bucket sets
`allow_direct=false` (§13.12) and every fence here is a leader-served, revision-pinned CAS
write. The mint protocol is **observe gate → write rows → CAS the gate → release**: the auth
path reads the gate (recording `state`, `generation`, and KV `revision`), writes the
`cred.`/`bysrc.` rows, then performs a **revision-pinned CAS update of `gate.<lifecycleUid>`
itself at the observed revision**; a leader write that fails if the gate changed at all,
and releases the credential only on CAS success with the gate still `open` at the same
generation. On CAS failure, `frozen`/`retired`, or any generation advance it aborts and marks
its own row revoked, never releasing. A barrier CASes the gate to `frozen` FIRST and only then
enumerates the family. The race is closed by **serialization on one key**, not by timing or
read freshness: freeze and mint-finalize are both CAS writes to the SAME gate key, so one
loses; a mint that wins wrote its rows before its winning CAS, so the barrier's later
enumeration sees them; a mint that loses never released. The ledger is written only by the
trusted auth path (§13.9 matrix; NATS binding: the auth KV, §13.12).

**Every lifecycle operation is a cross-bucket saga, never an implied transaction.** The
records head and the auth gate/ledger live in different buckets with no shared order, so
each operation persists its durable intent (the gate `op`, above) before touching the
second bucket, every crash boundary resumes the SAME operation from that intent, and the
safe orders are normative. **Initial activation, in order**: reserve the UID (create-only
`uid.<lifecycleUid>`, above) → create the issuance gate `frozen` carrying the activation
`op` (unmintable from birth; no credential is ever released under a frozen gate, per the
unledgered-mint rule) → CAS the alias head to the new mapping (`active`) → reopen the gate
at its first mintable generation as the operation's LAST step. A head-CAS loser
terminalizes its own orphan gate and burns its reserved UID (never deleting either); a
crash after the head CAS leaves the lifecycle active-but-unreachable, and recovery resumes
the same activation `opId`, never minting a second UID for one activation. **Takeover**
keeps the barrier order above (freeze → revoke + verified-evict → epoch head CAS LAST →
reopen). **Terminal retirement** keeps the barrier order below. No other head transition
exists: the head advances only inside these operations, and no epoch-advance or retire
seam is exposed outside the operation that completes its barrier.

Binding rule (normative): **durable** authority and state; sturdy handles, accepted goals,
checkpoint tokens and resumes, durable consumers and delivery state, ledger rows, bind
`(principal, lifecycleUid)` and survive supervised restart. **Live** authority, session
grants, reply attribution, serve/commit ownership, additionally binds the process epoch and
dies on restart. The alias alone authorizes nothing: a delayed or redelivered request, handle,
or teardown that names a recycled alias fails against the replacement because the lifecycle
UID differs. Endpoint daemons carry the same triple, with the **stable logical instance id**
(`instanceId`, `[a-z0-9]{26,32}`, ≥128 bits of CSPRNG entropy, persisted for the endpoint
lifetime) as their routable identity component. `instanceId` is **minted by the provisioner,
never reused, and unique within `(space, endpoint)`**, the allocator records it in the
instance's service record by create-only CAS and rejects collisions durably. Reply
attribution, scatter deduplication, queue ownership, and the event/timer planes all key on
it, so its uniqueness and entropy are load-bearing, not cosmetic. `instanceId` is to an
endpoint what `lifecycleUid` is to a managed agent, and both follow the same
restart-preserve / terminal-retire / epoch-fence rules.

**Cross-plane scoping.** Chat/DM/presence *subjects* keep the §3 grammar (the alias), but
their backing state is lifecycle-scoped: presence carries the current `lifecycleUid` (§6);
per-instance durable consumers, pending delivery cursors, durable memberships, history
cutoffs, and ACL/ledger rows key on `(principal, lifecycleUid)` (§8, §9). The DM subjects
(`inst.>`) DELIBERATELY stay alias-keyed; a second implementer MUST NOT uid-scope them; the
successor cut for DMs is the ACTIVATION FRONTIER (the DM stream sequence captured at the
lifecycle's provisioning, delivery starting at frontier+1, §8), and that frontier capture is
a leader-served read (the §13.9 read-service class), never a follower get. Explicit same-name
recreation inherits **no** predecessor authority or content: terminal retirement records
per-stream sequence cutoffs before the alias is freed, messages published while no lifecycle
is active do not flow to a later replacement, and retirement across streams is ordered and
reconciled (never assumed atomic). **Destructive cleanup is broker-enforced where the resource is broker-addressable**: durable
consumer names, ACL rows, KV record keys, and membership rows are lifecycle-keyed, the UID
is part of the resource NAME, and the teardown credential (the deprovisioner) is minted
target-pinned to `(principal, lifecycleUid)` by exact name, so a credential minted for
lifecycle A cannot even NAME lifecycle B's resources; the broker denies the stale delete
outright. Only resources the broker cannot see (the manager's local credential/token/health
files) fall back to a handler-side **delete-if-current** check carrying the retiring UID +
expected ownership revision. In both regimes the alias stays reserved until retirement and
cleanup have durably completed, so a stale detached teardown can never destroy a same-name
successor. **Terminal retirement is additionally a credential barrier, in order**: CAS the issuance
gate `open → frozen` carrying the durable retirement `op` FIRST (the bar: a staged mint
loses the gate CAS, exactly the mint-protocol race above; the gate revision moves, so a
mint that observed `open` cannot finalize) → CAS the head `active → retiring` bound to the
same `op.opId` (from this point every currency seam yields no current mapping and no
current epoch, and the alias is NOT replaceable) → revoke every
active credential-ledger row under the lifecycle prefix (all roots and all descendants,
credential ledger above), verifying revocation enforcement on every server as in the
takeover barrier → cluster-verified eviction of every revoked credential's live connections
(`evictPrincipal`, as in the takeover barrier above) → **drain the target's acceptance
obligations to quiescence** (§13.8: enumerate `oblig.<targetUid>.>`, settle every
unresolved row through its decision coordinate, and re-enumerate until an enumeration
finds none unsettled; every writer that observed the pre-`retiring` mapping is settled
HERE, before the cleaner below runs and before any frontier closes) → **fence the drain's
per-op repair principals** (the commit applier, pool-route reconciler, and effects canceller
minted inside the drain, `local.{epapl|eprec|epcan}_<opId-hash>`): cluster-verify eviction of
any live connection under each BEFORE the cleaner and BEFORE any frontier — the applier
especially, whose records-KV last-value write is returned to a normal reader regardless of the
per-stream frontier cutoff. These are self-minted data-account bearers with NO credential-ledger
row, so there is no connect-time deny-new: the guarantee here is **kill-live** (verified eviction
of currently-connected principals), NOT reconnect prevention; a fresh connect within the
bearer's TTL is the accepted residual NAMED per drain-repair profile in the §13.9 matrix (each
"RETIREMENT-FENCE residual" row), of the same kill-live-not-deny-new class §13.13 fences for the
plane connections (repair connections MUST be minted non-reconnecting so a verified eviction is
durable) → the trusted terminal **pool
cleaner** settles the lifecycle's expired and orphaned pool work under a DISTINCT,
separately minted, exact-pool scoped profile whose pool set is this operation's **effective
inventory**: the target's accepted `oblig.<lifecycleUid>.>` pool routes enumerated from the
SAME drained, now-`retiring` obligation set (so no new row can appear and the enumeration is
deterministic across resumes). The inventory is DISCOVERY-ONLY: the barrier takes no
caller-supplied pool hint, so every inventory entry is an obligation-discovered pool this target
holds accepted work on, and no pool ever enters the cleaner/executor grant without a backing
obligation. Confinement is the EXACT per-pool effective-inventory grant plus the
executor's per-item decision/horizon/retire-target checks (which bind HONEST execution, not a
compromised bearer): (§13.9
matrix row: bind-only on the pool's
pre-created durable, terminal-only ACK after the item's durable terminal fact, no consumer
create/update/delete, no raw stream DELETE; it never holds, reuses, or impersonates the
revoked owner's authority, which this barrier just killed) → **retire the cleaner
credential itself, verified, BEFORE any frontier closes**: once the cleaner has settled the
pool and proven it quiescent (every pre-existing owner ACK drained through `AckWait`, and a
fresh consumer read shows zero `num_pending` and zero `ack_pending`; a fire-and-forget ACK
is confirmed with `AckSync` or re-proven, never assumed), the barrier REVOKES the cleaner's
own bounded-lived credential and cluster-verifies eviction of its principal (`evictPrincipal`,
exactly as for the owner above), so no in-flight cleaner can ACK a redelivery or write a
terminal after the alias is reused; the cleaner's authority MUST be dead before the frontier
records → record the
per-stream retirement frontiers (the create-only, never-deleted `frontier.<lifecycleUid>`
record, §13.7: one key per retired lifecycle, recorded once under this operation's `opId`) →
CAS the gate `frozen → retired` (terminal; unlike
takeover, retirement never reopens it) → CAS the head `retiring → retired` → only then
free the alias, and a successor activates only with a freshly reserved UID. `retired` on
the head therefore ASSERTS completed cleanup: replacing a retired predecessor needs no
further proof, because nothing reaches `retired` without the barrier. Every boundary of
this sequence is crash-resumable through the durable `op` intent, and only the same
operation resumes it. A **managed** lifecycle's terminal retirement has exactly one operation
identity, `managedRetirementOpId(uid)`, whichever entry point requests it: the participant
manager's `retire-lifecycle` rail request (§13.2) or the host's loopback managed-retire door, which
finishes the retirement when that manager is gone and requires the managed grant to be revoked at
that UID first. Both entry points create or resume the same durable operation, and one process
never executes it twice concurrently. Chat/DM/presence subjects stay
alias-keyed, so without the revoke-and-verified-evict step a still-connected stale process
could keep speaking as the recycled alias. Where the deployment cannot revoke the credential
or cannot verify eviction, alias reuse is **forbidden**: a same-name respawn fails loud.
Supervised restart of the same UID retains all of it.
Intentional role-mailbox continuity across lifecycles is only available as an explicit,
separately authorized transfer operation, never an accidental consequence of string reuse.

#### Permanent agent identity record

A permanent agent ID (`agentUid`) is `ag_` followed by exactly 26 lowercase base32 characters
(`a-z2-7`). The space authority draws those characters from a cryptographic random source,
not from an alias, session identifier or folder. The ID is a reference, not a routing address,
credential or proof of authority. A link operation ID is exactly 32 lowercase hexadecimal characters.

The space-private identity record at `agentid.<agentUid>` has this closed shape:
`{ v: 1, agentUid, owner, state, linkSeq, current: { lifecycleUid, actor, linkedAt, via },
createdAt, revokedAt?, firstLaunchRegistrationId? }`. The ID MUST match its key. `owner` is
a derived owner token (§2); `current` names the last committed link using a lifecycle UID and
an actor token. `via` is `mint`, `owner` or `launcher`. The link sequence and timestamps are
positive safe integers. `state` is `active` or `revoked`; `revokedAt` is required only when
revoked and forbidden when active. If present, `firstLaunchRegistrationId` is a string of 1 to
64 ASCII letters, digits, underscores or hyphens. It names the registration that authenticated
the first committed launch, not the registration for the current lifecycle. A reader MUST reject
unknown versions, unknown fields at either level, and malformed records. This record definition
does not enable any writer, linked launch, credential change or wire field.

### 13.2 Grammar

**Endpoint names.** An endpoint name is one or more DNS-shaped labels, each matching
`[a-z0-9]([a-z0-9-]*[a-z0-9])?` (no leading/trailing dash, no bare dashes; `_` MUST NOT
appear in a label). Single-label names (`manager`, `delivery`) are reserved for
endpoints shipped by this contract's reference implementation and require the space operator's
provisioning authority to serve; a third-party endpoint name MUST be reverse-DNS (two or more
labels under a domain its author controls, e.g. `com.acme.deploy`) and is mintable only under
the owner that registered that domain claim. In a wire subject the name is one token with `.`
replaced by `_` (`com_acme_deploy`); because `_` cannot appear in a label the mapping is
bijective. Name authority is the credential, never the registry (§13.9). Endpoint-name
tokens may contain `-` inside labels; they are never used to derive principal dash-form
names; control-surface consumer names are the §13.9 pinned grammars, each carrying a
stated collision-freedom argument, and none is ever parsed back into its components, so
the §2 dash-form separator stays unambiguous.

**Command tokens.** A command name is one token `[a-z0-9-]{1,32}`. The command is a validated
subject token so the broker enforces per-command authority (§13.9). `describe` and `cancel`
are reserved command names (§13.7, §13.6).

**Request subjects.** Three **addressing modes** under one kind `ep`, the mode token says
where a request routes, never which verb it is (the verb rides the envelope, §13.3/§13.5):
`one` (queue-group anycast: exactly one class member), `all` (scatter: every instance),
`inst` (one instance by its stable triple). The `one` rail's queue group is canonically
named by the endpoint-name token, and serve subscriptions to it are **queue-qualified
only** (§13.9): no credential can plain-subscribe the class rail, which is what keeps
per-request nonces visible only to the queue-selected instance. Every request carries the caller as **three**
forge-locked tokens `<owner>.<actor>.<uid>` (principal + lifecycle UID, §13.1) followed by a
caller-chosen unguessable **nonce** token (`[A-Za-z0-9_-]{22,64}`, ≥128 bits of CSPRNG
entropy; one outstanding call per nonce; reuse before the prior call resolves is a caller
error and the reply rail MUST treat the earlier subscription as dead); always, on calls and
casts alike, so one grant row covers both verbs and no shape is distinguished by counting. A
command whose contract declares it **targeted** carries an **authorization-mode token** and,
per mode, zero to three pinned target tokens between the command and the caller:

| Form | Subject | Tokens |
| --- | --- | --- |
| Class, untargeted | `cotal.<space>.ep.one.<endpoint>.<command>.<owner>.<actor>.<uid>.<nonce>` | 10 |
| Class, `self` | `cotal.<space>.ep.one.<endpoint>.<command>.self.<owner>.<actor>.<uid>.<nonce>` | 11 |
| Class, `owner`/`any` | `cotal.<space>.ep.one.<endpoint>.<command>.<authz>.<tOwner>.<owner>.<actor>.<uid>.<nonce>` | 12 |
| Class, `child`/`ledger` | `cotal.<space>.ep.one.<endpoint>.<command>.<authz>.<tOwner>.<owner>.<actor>.<uid>.<nonce>` | 12 |
| Class, `handle` | `cotal.<space>.ep.one.<endpoint>.<command>.handle.<tOwner>.<tActor>.<tUid>.<owner>.<actor>.<uid>.<nonce>` | 14 |
| Class, `exact` | `cotal.<space>.ep.one.<endpoint>.<command>.exact.<tOwner>.<tActor>.<tUid>.<owner>.<actor>.<uid>.<nonce>` | 14 |
| Scatter | as class forms with mode token `all` | 10-14 |
| Instance | `cotal.<space>.ep.inst.<endpoint>.<instanceId>.<command>[.<authz>[.<target tokens per mode>]].<owner>.<actor>.<uid>.<nonce>` | 11-15 |
| Reply | `cotal.<space>.ep.reply.<endpoint>.<instanceId>.<epoch>.<owner>.<actor>.<uid>.<nonce>` | 11 |
| Versioned rail (§13.15) | every form above with `ep.v1` in place of `ep` and `<generation>` inserted between `<uid>` and `<nonce>` | 12-17 |

A responder MAY distribute its scatter and instance rails within a queue group named for its own incarnation; distinct instances MUST use distinct groups so scatter still reaches each instance.

**The versioned rail.** An **issued** caller (§13.15) rides `cotal.<space>.ep.v1.…`: the same
forms, one more token, the caller's issued `<generation>` (32 lowercase hex characters), placed
between `<uid>` and `<nonce>` on every request and reply form. The legacy `ep.` rail and the
`ep.v1.` rail are disjoint subject spaces at the broker: an issued credential holds rows on the
versioned rail only, a legacy credential holds rows on the legacy rail except for the listing
generation grants in §13.15, and an endpoint serves both. A responder derives the reply subject from the authenticated request subject on
whichever rail it arrived, generation included. `v1` versions the rail encoding, not the
protocol.

**The principal route.** A fourth route under `ep`, `prin` with its reply route `prin-reply`, carries
the command set a principal serves about itself, addressed by its own principal, lifecycle UID and
runtime id instead of a registered instance (§13.21). A parser that knows only `one`, `all`, `inst`
and `reply` finds no shape in it and does not handle it.

**Single-owner endpoint names (normative).** An endpoint name binds to exactly ONE owner
(§13.9: operator-provisioned core names, domain-owner-bound reverse-DNS names), so the name
token alone determines the serving owner and instance-addressed subjects carry **no owner
tokens**: `(endpoint, instanceId)` is the complete routable instance address. Two parties
wanting the "same" name use their own reverse-DNS names; an owner-qualified shared-name form,
if ever wanted, would be a later additive subject form, not a change to these. This trades an
already-forbidden expressiveness for structurally smaller subjects and credentials.

**Remote manager service.** The core `manager` name remains operator-governed: a
`manager-service` bearer (§13.1) does not transfer its name authority or create a generic
user-owned endpoint. It is the one closed user-auth exception to the single-owner endpoint rule:
the host may authorize one `manager` service instance whose service-record owner and serving
principal are the bearer's derived owner plus fixed server-selected manager actor. The exception is
scoped by the server-authorized lifecycle UID and opaque globally unique instance id, so the
`(manager, instanceId)` route stays unambiguous and no registration can be mistaken for another
owner's. The standard `ep` grammar is unchanged: the bearer reaches only that exact manager
instance, while the manager's own agent-control requests use the existing owner and same-owner
descendant checks. No endpoint name, target form, or wildcard is added for this view.

The target's **lifecycle UID is body-carried, not a subject token** (`target.lifecycleUid`,
§13.3): a grant could only ever wildcard it (targets are dynamic; the UID is unknowable at
mint time), so a token there would add zero broker enforcement while costing every targeted
grant row a token, the trusted validator, not the broker, compares the expected UID against
the current mapping (§13.1). The one exception is `handle` mode: at handle redemption the
target's UID IS known and current, so the redemption-minted form pins the full target triple
as subject tokens (below); pin what is knowable at mint time; body-carry only what is not.
Every form stays within the NATS 16-token recommendation.

**Explicit discrimination (never arity counting).** The forms are distinguished by the token
after `<command>`: it is either one of the seven reserved authorization-mode tokens (`self`,
`owner`, `any`, `child`, `ledger`, `handle`, `exact`) or the caller's owner token, and the two sets
are disjoint by construction, because an owner token is `local` or `u_`+base32 (§2), never a
bare mode word. The target-block arity then follows the mode (`self`: none;
`owner`/`any`/`child`/`ledger`: one `<tOwner>` token; `handle` and `exact`: three,
`<tOwner>.<tActor>.<tUid>`); a closed set at a fixed position, exactly the property that
makes per-mode arity safe. A parser dispatches on that set; a subject matching no defined shape
has no sender and MUST NOT be handled.

**Token bounds (normative).** On the endpoint rails every identity token is bounded:
`owner` ≤ 64, `actor` ≤ 64, `command` ≤ 32, `endpoint` ≤ 64, nonce and ids ≤ 64 characters;
`lifecycleUid` and `instanceId` are bounded by their single defining grammar
`[a-z0-9]{26,32}` (§13.1); deliberately not restated here, so the bound cannot drift from
the definition. A total request or reply subject MUST NOT
exceed 1024 bytes; implementations validate fail-loud at build time. (Transport headroom:
the reference deployment raises `max_control_line` to 64 KiB; the PUB line is never the
binding constraint; minted-credential size is, §13.9.)

**The authorization-mode token** (`<authz>`) makes the authority gradient explicit and
broker-enforced where it is statically expressible, and honestly validator-primary where it is
not. Seven modes:

- `self`, the target IS the caller: the form carries **no target tokens and no body
  `target`** (a supplied one is `target-mismatch`, never ignored); the endpoint derives the
  target from the broker-authenticated caller triple in the same subject. Fully
  broker-confined, including the lifecycle UID, because the caller's own `<uid>` token is
  the target's UID, forge-locked by the mint: a stale lifecycle's credential cannot even
  publish the successor's subject.
- `owner`, owner-domain: the target block is `<authz>.<tOwner>` (ONE target token); grants
  pin `<tOwner>` to the caller's own owner (standing mints; a handle redemption instead pins
  the issuer-signed target owner, §13.6). The target actor and expected lifecycle UID are
  body-carried (`target`) and validator-checked against the current mapping, the broker
  cannot express "any actor under my owner, currently mapped to this UID". An `owner`-mode
  grant is NEVER minted with a wildcard target owner. Broker-confined on the owner; validator
  on the rest.
- `any`, unrestricted target owner (`<authz>.<tOwner>` with `*`): a distinct mode mintable
  only for operator/admin capabilities, so no widening of an `owner` grant can ever reach
  it. Validator-checked target as for `owner`.
- `handle`, **redemption-minted only** (§13.6): the target block is
  `handle.<tOwner>.<tActor>.<tUid>` (THREE target tokens), each a literal pinned at
  redemption from the issuer-signed grant against the then-current mapping. Never a standing
  capability, never wildcarded. Broker-confined on the full target triple; the validator
  re-checks only currency; a subject `<tUid>` that no longer matches the current mapping is
  `expired`.
- `exact`, **privileged exact incarnation, minted only through its owning profile** (Cotal
  #399): the target block is `exact.<tOwner>.<tActor>.<tUid>` (THREE target tokens), the same
  literal-triple shape `handle` carries, minus the redemption promise. There is no issuer-signed
  artifact, no redemption step, and no `sourceChain`; the row is built directly by the profile
  that owns this command under root authority for one target it names, never a standing
  capability, never wildcarded. Broker-confined on the full target triple, exactly as `handle`;
  the validator re-checks only currency, and a subject `<tUid>` that no longer matches the
  current mapping is `expired`. A generic reader of this mode infers precisely a privileged,
  grant-pinned exact triple with a current-mapping check, and nothing more.
- `child`, static-mesh own-child (`spawner == caller`): a **distinct trusted-validator form**.
  The grant means "may ask this validator", not "already authorized"; the handler MUST
  fresh-check the immutable spawner relation against durable state and fail closed. Its
  `<tOwner>` ceiling is the caller's own owner, as for `owner` mode (a static-mesh child
  shares its spawner's owner).
- `ledger`, fresh-ledger escalation: a distinct trusted-validator form; the handler MUST
  fresh-read the authorization ledger and fail closed on lookup failure, timeout, or absence.
  Its grants pin literal `<tOwner>` values named at mint; a wildcard target owner in `ledger`
  mode is mintable only for operator/admin profiles.

`any`, `child`, `ledger`, `handle`, and `exact` are never wildcard-reachable from a `self`/`owner`
grant (distinct token ⇒ distinct subject ⇒ distinct grant row). A handler MUST resolve the target (the
revision-pinned `(alias, lifecycleUid)` mapping, §13.1) immediately before effect and reject
any request whose body target disagrees with the subject target tokens (`target-mismatch`) or
whose expected target lifecycle UID does not match the current mapping (`expired`). The
subject, never the body, is the authorization boundary; handler policy only narrows.

A responder that finds no current mapping for the target refuses `expired` with `outcome:
not-executed` and `details[].kind = ai.cotal.ep.target-unmapped`, which says the instance that
answered holds no mapping for it. A responder whose mappings are instance-local, as a manager's
are for the agents it hosts, cannot tell a target another instance hosts from one retired
everywhere. A caller that reached it on the class rail MAY therefore re-resolve and re-issue, as
after a bind refusal; on the `inst` rail the refusal is that instance's answer.

**Replies.** Every reply rides the dedicated reply rail above, **deterministically derived
from the authenticated request subject**: the responder copies the caller triple and nonce
from the request subject and prefixes its own endpoint/instance/epoch tokens (the owner is
determined by the endpoint name; no owner tokens appear). A responder
MUST ignore any transport- or payload-supplied reply target (the confused-deputy boundary).
The grants are exact-arity, no `>` tail admits subjects outside the grammar: the caller's
read grant is its own rail (`ep.reply.*.*.*.<owner>.<actor>.<uid>.*`), so it reads only
replies addressed to it; the responder's publish grant pins its own instance triple and
epoch (`ep.reply.<endpoint>.<iId>.<epoch>.*.*.*.*`), so the answering instance and
epoch are read off the broker-authenticated reply subject, never trusted from the payload.
Two properties, enforced differently, stated precisely: **attribution** (who answered) is
broker-enforced by the responder's pinned prefix; **addressing** (whom a responder may
answer) is capability-by-secret, the responder's grant spans all caller suffixes, and what
confines it to the requester is possession of the unguessable per-request nonce, which only
the request's recipients hold. A stale process (superseded epoch) publishes attributably
stale replies that callers reject; scatter gathers additionally reject replies from
instances outside the frozen expected set (§13.5).

**Incarnation admission (the bound-incarnation fence).** Rejecting a reply is a REPORT, not a
guard: it happens after the responder has already handled the request. On the class rail the
queue picks the responder, so a caller that resolved incarnation B can have its command executed
by A and then be told the call failed — with no way to say whether any effect landed. A caller
that will accept an effect only from the incarnation it resolved therefore declares it in the
request (`bind`, §13.3), and a responder that is not that incarnation **MUST refuse it at the
pre-effect seam** — before args validation, before target resolution, and before the §13.6/§13.10
governed gate, which may consume a one-use payment proof. The refusal carries
`ai.cotal.ep.bind-refused` and means the command did not run, so re-resolving and re-issuing
cannot duplicate an effect; that is the distinction `ai.cotal.ep.unbound-responder` (raised by the
caller, on the reply) cannot make. `bind` is a caller declaration and never authority: it can only
narrow a request the subject already routed, and attribution still comes from the reply subject —
a refusal attributed to the very incarnation the caller bound is incoherent and MUST be rejected
(`internal`) rather than honored. A responder that does not implement the fence ignores the field
(§5) and executes; the caller-side check remains the only protection in that skewed pair.

The **caller's** process epoch is
deliberately NOT encoded in the rails: reply consumption binds to the requesting process
because a caller MUST subscribe the exact concrete nonce subject before publishing a call
and MUST NOT persist nonces; a restarted successor never holds the predecessor's nonce
subscriptions, so in-flight calls die with the process (they are ephemeral by definition)
and a late reply is unreadable rather than misdelivered.

**Event and journal subjects.** Endpoint-published planes, captured by per-space streams
(§13.12); the publishing instance's identity is forge-locked into the subject:

| Plane | Subject |
| --- | --- |
| Events | `cotal.<space>.epe.<endpoint>.<instanceId>.<epoch>.<topic...>` |
| Canonical facts | `cotal.<space>.epf.<endpoint>.<topic...>` |
| Submissions | `cotal.<space>.epj.<endpoint>.<command>[.<authz>[.<target tokens per mode>]].<owner>.<actor>.<uid>` |
| Timers | `cotal.<space>.ept.<endpoint>.<instanceId>.<epoch>.<timerId>.<schedule\|armed\|fire>` |
| Record writes | `cotal.<space>.epr.<endpoint>.<instanceId>.<epoch>.<kind>.<qualifier...>` (mediated record-writer ingress; the instance's epoch-pinned rail for `svc`/`goal`/`cp` status writes; consumed ONLY by the record writer, which reads the writing epoch from the broker-authenticated subject, never from payload, §13.9) |
| Contract artifacts | `cotal.<space>.epc.<digest-hex>` (one immutable artifact per subject; `<digest-hex>` is the artifact's SHA-256 hex, 64 chars; the `sha256:` prefix is not a subject token; §13.7) |
| Work pools | `cotal.<space>.epw.<endpoint>.<pool>.<cOwner>.<cActor>.<cUid>.<id>` (one item per subject; the trailing four tokens are the item's **acceptance identity**; the accepted submission's caller triple + request id, §13.6) |
| Sessions | `cotal.<space>.eps.<endpoint>.<sessionId>.<epoch>.<in\|out>` |

Events carry the publishing instance's **epoch as a subject token**, pinned by the serve
grant, so a superseded process cannot emit progress indistinguishable from the current
incarnation's; readers match the current (or goal-accepted) epoch and treat stale-epoch
events as attributably stale. A **targeted** journal command carries the same authz/target
block in its submission subject as its request forms, so the broker confines targeted
journal work exactly as it confines calls; the canonicalizer additionally requires exact
body/subject agreement before acceptance. Timers use three forms: `.schedule` is the
instance-published **schedule request**, captured by a stream with message schedules
DISABLED, so any client-set scheduling header is inert bytes, and the mediated timer writer
rejects a request carrying one; `.armed` holds the **authoritative schedule message**,
published only by the mediated timer writer (§13.9), which derives the ADR-51
`Nats-Schedule-Target`, the sibling `.fire` subject, from the broker-authenticated
REQUEST subject's own tokens, never from any payload or header (a schedule's target MUST
differ from its publish subject per ADR-51; replacement is the writer's same-subject
publish on `.armed`); `.fire` is where fires appear. An instance's serve grant covers
**only `.schedule`** (epoch-pinned); no client credential holds `.armed` or `.fire`
publish; fired messages are written by the broker's scheduler alone, and the handler
validates the carried `(timerId, generation)` against current status AND
`now ≥ the authoritative deadline` AND that the broker-authored scheduler-origin header
names its own exact sibling `.armed` subject (§13.12) before acting.

Reserved event topics: `ev.<cluster>.<event>` (cluster events), `goal.<cOwner>.<cActor>.
<cUid>.<goalId>.<t>` (per-goal action progress; the caller identity in the subject gives
mint-time read containment), `cp.<token>.<t>` (checkpoint transitions). Reserved fact topics:
`dec.<cOwner>.<cActor>.<cUid>.<id>` (canonical decisions (accepted/rejected) caller-scoped, §13.4), `quar.<sourceSeq>` (poison quarantine, §13.4; its own family,
disjoint from the caller-id `dec` namespace by construction), `goal.<cOwner>.<cActor>.<cUid>.<goalId>.result` (terminal
results), `wrk.<pool>.<cOwner>.<cActor>.<cUid>.<id>` (per-work-item terminal results,
keyed by the item's acceptance identity, §13.5/§13.6), `eff.<cOwner>.<cActor>.<cUid>.<id>`
(per-request effect-complete facts for non-action effects commands, §13.9), `cp.<token>` (one-use checkpoint
resume, journaled by create-only CAS, §13.6),
`receipt.<cOwner>.<cActor>.<cUid>.<id>.<sourceSeq>`
(caller-scoped; request ids are caller-chosen, so an endpoint-wide `receipt.<id>` would
let two callers collide and read each other's receipts, and **execution-scoped**: the
accepted submission's `sourceSeq` is unique per execution, so a request id lawfully reused
after its decision retention expires (§13.4) mints a NEW receipt subject instead of
appending to the old one, where a last-by-subject read would have hidden the earlier
receipt for the rest of its 90-day retention). Submissions are publishable directly by capability holders
and are **explicitly untrusted** (§13.4); canonical fact subjects are publishable only by
their mediated writer (§13.9). `<id>`, `<goalId>`, `<timerId>`, `<token>`, `<sessionId>` are
single tokens `[A-Za-z0-9_-]{1,64}`.

The v0 subjects `cotal.<space>.ctl.>` and `cotal.<space>.control.>` are retired: nothing
serves them and no post-cut credential carries a grant on them. `trace.<instance>` remains reserved,
unchanged. `<pool>` is a single token `[a-z0-9-]{1,32}` (command-token grammar).

### 13.3 Envelope

Requests, replies, submissions, events, facts, and progress payloads are UTF-8 JSON. The
envelope is versioned and typed; `ControlRequest`/`ControlReply` are deleted.

Ephemeral endpoint serving MUST discard frames carrying native stored-message provenance
headers (`Nats-Stream`, `Nats-Subject`, `Nats-Sequence` or `Nats-Time-Stamp`) before envelope
parsing, authorization, dispatch or a derived reply. Header names are case-insensitive; an
empty value still carries the marker. This rule covers both endpoint rails and all three
routes. Other request headers remain permitted. Absence of these markers does not replace
any of the subject, envelope, grant or application-admission checks below.

`EndpointRequest`:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `v` | `1` | MUST | envelope schema version (independent of the wire `protocolVersion`; the envelope starts at its own v1 inside the v0.4 revision); other values rejected (`unsupported-version`) |
| `id` | string | MUST | caller-chosen request id, `[A-Za-z0-9_-]{1,64}`; the idempotency key at the declared scope (§13.8), realized on journaled planes by the caller-scoped decision CAS (§13.4), never by a transport header |
| `op` | object | MUST | `{ endpoint, command, inputDigest, outputDigest }`; MUST agree with the subject (`op-mismatch`). The digests bind the invocation to the described contract and are **both REQUIRED on every command except `describe`** (the discovery bootstrap), unconditional, because every command declares both schemas: a side with no payload declares the canonical void schema (§13.7), whose digest exists like any other. A serving member rejects a missing digest (`contract-mismatch`) before any effect, and one that cannot honor a pinned digest replies `contract-mismatch`, never coerces |
| `class` | `ephemeral` \| `journal` | MUST | the submission's declared delivery contract; MUST equal the command's contract class (`class-mismatch`); immutable per submission. (`record` is a state contract, never a request class; the action composite is a command marker, not a class; an action command's submissions are `journal`) |
| `replyExpected` | boolean | MUST | the verb: `true` = call (a reply is expected on the reply rail; `deadlineMs` required; the caller subscribes its exact nonce before publishing), `false` = cast (fire-and-forget; a responder MUST NOT reply). The subject shape is identical for both; the verb never changes the grammar |
| `goalId` | string | action commands | MUST for a command whose contract declares the action composite: the client-generated goal id (§13.6); absent otherwise. `id` remains the per-request idempotency key |
| `target` | object | per mode | `{ owner, actor, lifecycleUid, mappingRevision? }`. **Absent for `self`** (and for untargeted ops): a supplied one is `target-mismatch`, never ignored. **Required for `owner`/`any`/`child`/`ledger`/`handle`**: `owner` MUST equal the subject `<tOwner>` token (`target-mismatch`); `actor` and `lifecycleUid` are validator-compared against the current mapping (`expired` on mismatch), and in `handle` mode MUST additionally equal the subject `<tActor>`/`<tUid>` tokens (`target-mismatch`); `mappingRevision`, when present, additionally pins the exact mapping revision the caller observed |
| `bind` | object | MAY | `{ instanceId, epoch }` — the incarnation the caller's `describe` resolved against. A responder whose own `(instanceId, epoch)` differs **MUST refuse before any effect**, at the pre-effect seam and ahead of the governed gate: `failed-precondition` when a different instance received it, `expired` when the same instance is at another epoch, both carrying `details[].kind = ai.cotal.ep.bind-refused`, which asserts the command **did not run**. **Absent on `describe`** (the bootstrap that produces the bind; a supplied one is `bad-request`) and **absent on the scatter rail** (which addresses every incarnation; `bad-request`). On the `inst` rail it MUST name the subject's instance (`bad-request` otherwise) and adds the epoch the subject grammar has no token for. It confers nothing and can only make a responder the subject already reached refuse, so it satisfies monotonic attenuation |
| `args` | object | MAY | validated against the input schema before any effect (`bad-request`) |
| `from` | `EndpointRef` | MUST | as §5; `from.id` MUST equal the subject sender principal, and the sender UID token MUST match the caller's minted lifecycle UID (broker-enforced by the grant) |
| `deadlineMs` | number | MUST for call/scatter and journal submissions | caller deadline budget; bounded, never unbounded. On a journal-class submission it is the **decision deadline**: the bound within which the caller expects its durable decision fact (§13.4) |
| `correlation` | object | MAY | `{ traceparent?, tracestate?, baggage? }` per W3C Trace Context; propagated to downstream calls, events, facts, receipts |
| `auth` | string | MAY | opaque signed authorization-context slot (capability handle, obligations, payment proof). Opaque to the transport, never to identity: its **`authDigest`** (§13.4 fingerprint) is `sha256:<hex>` over the UTF-8 bytes of this string **exactly as carried**; the slot is already a canonical signed artifact, so it is digested as bytes, never re-canonicalized, and is absent from the fingerprint iff `auth` is absent |

`EndpointReply`:

| Field | Type | Req | Notes |
| --- | --- | --- | --- |
| `v` | `1` | MUST | |
| `id` | string | MUST | echoes the request `id` |
| `ok` | boolean | MUST | |
| `data` | any JSON | MAY | present iff `ok`; validated against the output schema |
| `error` | object | iff `!ok` | `{ code, message, details?[], outcome? }`; codes below; `details[]` entries carry reverse-DNS `kind`; `outcome` per **Effect outcome** below |
| `receipt` | string | MAY | opaque signed receipt slot (§13.10) |

**Effect outcome.** An error reply MAY carry `error.outcome`, one of `executed`, `not-executed`,
or `unknown`, stating whether the command's effect occurred. It is emitted by the **responder**,
which is the only party that knows: a responder that refuses BEFORE dispatching to the handler
MUST carry `not-executed`, and one that refuses AFTER the handler has run MUST carry `executed`.
A responder that cannot distinguish the two MUST carry `unknown` rather than guess. An error
reply that omits `outcome` MUST be read as `unknown`. A handler that refuses before its command's
first effect has started SHOULD carry `not-executed`, because nothing occurred. A handler that
refuses after an effect may have started MUST NOT carry `not-executed`.

`outcome` describes a reply, and only a reply. A refusal a CALLER raises locally is not an
`EndpointReply` and carries no `outcome` field. It does not follow that the caller knows nothing:
it MUST classify the refusal from what it observed, and only one of the four cases below is
genuinely `unknown`.

- **Refused before publication** — the request was never put on the wire. The caller knows the
  effect did not occur and MUST classify it `not-executed`. Treating this as `unknown` suppresses
  a retry that is provably safe, including for a `write`.
- **Refused while holding a reply** — the caller parsed a reply and then rejected it for a reason
  of its own, the §13.2 post-reply currency check being the case in this document. What the caller
  knows comes from the reply it holds: an `ok:true` reply means the handler ran to completion, so
  the refusal is `executed`; an `ok:false` reply carries the responder's own `outcome`, which the
  caller MUST adopt rather than overwrite. Discarding a held reply's outcome because the caller
  went on to reject the reply loses the one fact the responder was in a position to state.
- **Answered by the broker with no responders** — the request subject had zero subscribers, and
  the broker says so on the reserved no-responders sentinel. That is a positive, broker-attested
  fact that nothing received the request, so it is `not-executed`, not merely unanswered. A caller
  MUST trust it ONLY on that reserved sentinel, which carries no responder publish grant: the same
  status on an ordinary reply subject is a responder's own claim and proves nothing about
  delivery. Any other message on the sentinel means nothing, because a JetStream API request can
  name the sentinel as its reply subject, so the caller drops it and keeps waiting.
- **No reply observed** — a deadline that expires with no answer at all, a transport failure after
  publication, any path where the caller cannot tell whether the request was handled. This is
  `unknown`, and it is the only local case that is.

The reference connector reports an unanswered submitted persona definition as an unknown write
outcome and directs the caller to read the catalog on the same manager before acting.

A caller **MUST NOT infer execution from the mere arrival of a reply**: a reply proves the request
was HANDLED, never that it executed. The two differ on every path where a responder refuses before
the handler — the version, class, target, sender, authz, contract, and guard checks all publish
`ok:false` having executed nothing, and each of those replies says so in its own `outcome`.

`outcome` exists because a refusal code alone cannot carry this fact: the same code and the same
message are correct for a request that ran and for one that never left, and a caller that cannot
tell them apart and retries duplicates the effect. `effect` (§13.7) tells a client whether a
repeat is safe; `outcome` tells the caller what already happened. Neither substitutes for the
other, and a `write` command refused with `unknown` is precisely the case where no automatic
recovery is available and the decision belongs to the caller.

`outcome` is NOT a goal's terminal state. An action accepted under §13.6 reports its result as a
goal fact; an accepted action whose caller then loses its follow has an `outcome` of `executed`
for the SUBMISSION and no terminal state at all, which are different facts about different
things. `outcome` MUST NOT be used to report, replace, or summarize a goal outcome.

The answering instance, its epoch, and the addressee are read from the **reply subject**
(§13.2), not from payload fields; a payload claim of either is advisory display data only.

Every other plane is typed too: a journaled **submission** is an `EndpointRequest` (same
envelope, published to `epj`); an **event** (incl. per-goal progress) is
`{ v: 1, topic, ts, data, correlation? }`; an **acceptance fact** is the `AcceptanceFact` of
§13.4; a **terminal result fact** carries the goal's terminal state (one of the five
terminal values of §13.6), outcome digest, and
result payload (or its digest-pinned reference). All are runtime-validated at their
consuming boundary.

**Monotonic attenuation (invariant).** Envelope content, the `auth` slot, a handle,
obligations; may only narrow what the presenting credential already permits, never widen it.
A handler that honors envelope content as authority beyond the broker grant is non-conformant.
Authority *conferral* exists only as trusted redemption (§13.6 capability handle).

**Error catalog.** `code` is one token: `bad-request`, `unsupported-version`, `op-mismatch`,
`class-mismatch`, `target-mismatch`, `sender-mismatch`, `unauthenticated`,
`permission-denied`, `not-found`, `already-exists`, `conflict` (CAS/fencing loss,
fingerprint conflict, duplicate resume), `contract-mismatch`, `contract-invalid` (schema
outside the profile / over budget at registration), `failed-precondition`,
`deadline-exceeded`, `cancelled`, `expired` (lease, handle, lifecycle UID, epoch, token),
`unavailable` (no responder), `unimplemented`, `resource-exhausted`, `internal`. Extensions
add codes only under reverse-DNS. A `code` (catalog or extension) is one token of at
most **64 bytes**, so every fact shape that embeds one (`RejectionFact`, `QuarantineFact`)
stays bounded by construction and the §13.12 fact fixture is a true worst case.

### 13.4 Delivery contracts

Three delivery contracts, chosen per command class, declared in the contract, immutable per
submission. Decision rule: crash means "just re-ask" → **ephemeral**; long-lived state
something converges on → **record**; must survive restart, be audited, metered, or
compensated → **journal**. Wrong-class submission fails loud.

**Ephemeral**, request/reply on the `ep` rails; no broker persistence; at-most-once effect
unless the command is idempotent by `id`. No-responder is a loud `unavailable`.

**Record**, a `{kind, schema, spec, status, meta}` resource in the per-space records bucket,
stored as **two keys with independent revisions**: `<key>.spec` and `<key>.status`. The split
is the broker-enforced writer boundary: the spec-writer and status-writer roles hold publish
grants on their own key only (per-kind writer table, §13.9). Writes use per-key CAS; a lost
race is a loud `conflict`. The merged logical read returns both
revisions and carries `status.observedSpecRevision`; a reader treats
`observedSpecRevision < spec.revision` as a stale-but-valid level-triggered projection, not
an error, and `observedSpecRevision > spec.revision` (a lagging spec read, possible across
replica freshness points) as its own signal to re-read the spec key, bounded retries until
caught up or the caller's deadline, never trusting the mismatched pair. Watch delivers
current values then deltas per key; a watcher that falls behind MUST re-read both keys and
resume, never patch forward across a gap. Records are
bounded (§13.8).

**Journal**, an explicitly **untrusted at-least-once submission log** feeding **canonical
accepted-fact subjects** with a mediated writer; effects consume only canonical facts, never
raw submissions.

1. A journaled submission is published to the submission plane (`epj`) as a **plain append**:
   submitters MUST NOT set `Nats-Msg-Id`, and native dedupe is **not relied upon**, the
   server does not accept a zero duplicate window (§13.12), so the reference config sets the
   server minimum and the guarantee rests on the header rule, not the window: a conformant
   submission carries no dedupe header and cannot be suppressed by one. Native broker dedupe
   keys on a caller-set header value compared
   **stream-wide**, so on a shared submissions stream any writer could pre-seed a predicted
   header value from its own allowed subject and silently suppress another caller's first
   submission for a full dedupe window, a cross-caller denial that no "advisory" framing
   makes safe; with the MUST NOT in force, a hostile header-bearing publish can suppress only
   another non-conformant header-bearing write. Transport retries therefore simply append
   again; the caller-scoped decision
   CAS below resolves every copy to one decision. Submission subjects and fact subjects are
   disjoint by construction (§13.2), so a submission credential cannot write a fact.
2. The **semantic fingerprint** covers every effect-defining dimension, the fingerprint
   object is `{endpoint, command,
   class, authz?, target?: {owner, actor, lifecycleUid, mappingRevision?}, inputDigest,
   outputDigest, args, authDigest?, caller: {id, lifecycleUid}, goalId?, id}`, and the
   fingerprint VALUE is that object's `sha256:<hex>` content digest per §13.7 (strict
   RFC 8785 over I-JSON, the SAME canonicalization every contract artifact uses; one
   canonicalizer, never a second): absent optional fields are OMITTED from the object, never
   written `null`, so two implementations digest identical bytes, which also makes the
   fingerprint **computable for EVERY parseable submission**, however incomplete: a
   parseable envelope missing `class` or digests fingerprints the subset it carries and is
   rejected with that fingerprint. **"Parseable" here means canonicalizable I-JSON**, not
   merely syntactically valid JSON: bytes that parse but cannot be canonicalized, duplicate
   object names, a lone surrogate, a non-finite or out-of-I-JSON-range number; have no
   interoperable RFC 8785 form and therefore no fingerprint, so they take the quarantine
   path exactly as unparseable bytes and an invalid `id` do (§13.4 item 3: raw-byte digest,
   no fingerprint). Every submission thus has exactly one terminal path. Same id +
   same fingerprint is the same request (idempotent, first-wins); same id + different
   fingerprint (including the same args retargeted at a different lifecycle) is a loud
   `conflict`, never accepted or effected.
3. The **canonicalizer**, the narrowly scoped mediated writer for this endpoint's facts
   (§13.9); consumes the submission plane through a **normative durable `AckExplicit`
   consumer** and acks a submission ONLY after a durable decision fact exists, and, for a
   pool-admitted acceptance, ONLY after the §13.6 EPW enqueue create has additionally
   succeeded (or lost its CAS to an already-present entry): a crash anywhere between
   acceptance and enqueue therefore redelivers the submission, and the reconciliation
   predicate resolves the redelivered copy; recovery never has to DISCOVER orphaned
   acceptances, because an acceptance without its enqueue is by construction an unacked
   submission that comes back. A crash before
   the fact redelivers the submission; a crash after it observes the CAS winner on
   redelivery. It validates each submission (schema, body/subject agreement incl. the target
   block, authorization per §13.6, and (for work-pool commands) pool admission/capacity
   BEFORE acceptance) and then decides each request exactly once by publishing a
   **decision fact** to the caller-scoped subject
   `epf.<endpoint>.dec.<cOwner>.<cActor>.<cUid>.<id>` with create-only CAS (expected last
   sequence on the subject = 0), so distinct callers can never squat each other's ids. **For
   an action command the canonicalizer additionally binds the goal before accepting**: it
   create-only-CASes a **goal-bind fact** `epf.<endpoint>.goal.<cOwner>.<cActor>.<cUid>.<goalId>.bind`
   carrying the accepted fingerprint, and rejects (`conflict`) any later submission whose
   `goalId` matches but whose fingerprint differs, so two distinct `id`s naming one `goalId`
   cannot both be accepted-and-effected (the decision CAS keys on `id`, which alone would let
   both through; the goal-bind CAS keys on `goalId`, which stops the second BEFORE acceptance
   and effect, not at the terminal-result stage where the effect has already happened).
   The decision is `accepted` or `rejected` (with the catalog error); **rejection is as
   durable, caller-readable, and idempotent as acceptance**, so a permanently invalid
   submission is distinguishable from a lost one. First decision wins atomically; a later
   attempt fails its CAS and reads the existing fact. There is no append-then-memo pair to
   crash between. The canonicalizer is a **singleton per endpoint** (one active principal,
   epoch-fenced like any serve identity, recovered through the §13.1 takeover barrier):
   admission checks (pool capacity for work-pool commands) are thereby serialized with the
   decisions they gate, so two canonicalizers cannot both admit the last slot; capacity is
   consumed by the acceptance itself, never checked apart from it. A submission that cannot
   yield a decision key; bytes that are not canonicalizable I-JSON (unparseable, duplicate
   object names, lone surrogate, out-of-range number), or no `id` within the token
   grammar; **or bytes that breach the command's declared `admissionCeiling`** (§13.7): raw
   size over `maxBytes`, nesting over `maxDepth`, or member count over `maxItems`; is
   **quarantined, never redelivered forever**: the canonicalizer publishes a
   **`QuarantineFact`** to the disjoint quarantine family
   `epf.<endpoint>.quar.<sourceSeq>` (§13.2); keyed by the source sequence, which exists
   for every stored copy by construction, in a family that shares no namespace with
   caller-chosen `dec` ids, so no legal request id can collide with a quarantine key, with
   create-only CAS, and terminally acks
   (`AckTerm`) the submission ONLY after that fact durably exists (or its CAS loss shows it
   already does), so a poison message cannot pin `MaxAckPending` and the
   fact-before-terminal-ack rule holds on the poison path exactly as on the decision path.
   `QuarantineFact` = `{ v: 1, decision: "quarantined", sourceSeq, submissionDigest (the
   `sha256:<hex>` digest of the raw stored bytes, §13.7), error: { code (catalog token),
   detail? (≤ 256 bytes) }, caller?: { id, lifecycleUid } (from the broker-authenticated
   submission subject, when it parses), ts }`, every field bounded or fixed-size, so the
   fact fits by construction; it never carries the poison bytes themselves.
4. Journal submissions set `replyExpected: false`; the caller **observes its decision** by
   watching/reading its own decision subtree (`epf.<endpoint>.dec.<its triple>.>`, a
   caller-scoped read grant minted with every journal capability). An action command's
   accept/reject is exactly its decision fact, expected within the submission deadline.
5. The **acceptance fact is self-sufficient for effect and replay** (`AcceptanceFact`, the
   `accepted` decision): `{ v: 1, id, decision: "accepted", fingerprint, request: <the
   canonical EndpointRequest, args INLINE, bounded by the broker's max_payload; a submission
   too large is refused loudly with resource-exhausted, never spilled into storage>, caller:
   {id, lifecycleUid}, target?: {owner, actor, lifecycleUid, mappingRevision},
   contractDigests: {input, output}, authzDecision: {revision, epoch},
   route: "effects" | `pool.<pool>` (the acceptance's SINGLE execution route, decided by
   the canonicalizer at admission: a pool-routed acceptance is executed by the pool's
   worker path (§13.5) and the effects consumers MUST ack it without effect; an
   effects-routed acceptance is executed by exactly one instance off the shared effects
   durable (§13.9). No acceptance is ever executed twice, because the fact names its route),
   readinessDeadlineMs?: <the acceptance-relative readiness bound, present iff the command
   declares bounded readiness, §13.6; persisted HERE because it is goal state, not the
   request's decision deadline>,
   workExpiry?: <absolute expiry of a pool-routed item, present iff `route` is a pool, §13.8;
   survives reconciliation re-enqueue unchanged>, sourceSeq, ts }`. A `target`-bearing
   acceptance (work bound to a lifecycle) publishes ONLY after its target-indexed
   obligation row exists AND only under an unexpired admission proof the mediator issued
   for that row (§13.8: proof issuance is the post-create currency recheck, so a row whose
   target or policy moved between create and recheck never admits; the fact's durable
   address is caller-scoped, so the obligation row, keyed target-first, is the ONLY
   target-enumerable record a retirement barrier can drain;
   `target.mappingRevision` is provenance, never a fence). The
   canonicalizer preflights the **serialized decision fact**, not merely the inline args,
   against `max_payload`: a submission whose acceptance fact would not fit is rejected
   `resource-exhausted`, and the rejection fact always fits by construction: every field
   is bounded or fixed-size (the operator floor assertion covers the maximum serialized
   rejection/quarantine fact, §13.12):
   `RejectionFact` = `{ v: 1, id, decision: "rejected", fingerprint, error: { code (catalog
   token), detail? (≤ 256 bytes) }, caller: {id, lifecycleUid}, authzDecision?: {revision,
   epoch}, sourceSeq,
   ts }`; the fingerprint and the catalog error, never the args (a parseable submission
   always yields the fingerprint; the unparseable/no-id case is the QuarantineFact above,
   which requires neither `id` nor `fingerprint`). Digest-pinned
   references inside a fact may name **only already-published public contract artifacts**,
   never per-request payloads: the contract store is public, immutable, and permanent,
   the opposite lifecycle of private, horizon-bounded request content (a large-payload
   facility, if ever needed, is its own future primitive with its own store, retention, and
   §13.9 rows). Effects and replay read the fact, never the raw submission (a TOCTOU re-read
   of the untrusted log is non-conformant).
6. Decision facts/tombstones are retained at least the declared **idempotency horizon**
   (default 24h, space-configurable) AND longer than the maximum submission-log retention
   plus recovery/redelivery lag; otherwise a rebuilt canonicalizer could re-accept an old
   submission still sitting in the log as new work. The horizon is **realized by decision
   retention, not by a clock**: the create-only CAS returns the recorded decision for exactly
   as long as the fact exists, and a reused id becomes new work only once retention has
   evicted the old fact and freed its subject; there is no separate time rule for the CAS
   to disagree with. The §13.12 retention floor states the horizon by OUTCOME: no removal
   cause may drop a decision fact or tombstone before it. The canonical subjects are the authority (D12) for anything
   auditable, metered, compensated, effected, or replayed. Ordering is per-subject;
   consumers never assume cross-subject order.

**Events are not facts.** Cluster events and per-goal progress (`epe`) are direct,
epoch-fenced, instance-published notifications on a durable, ordered, replayable stream;
that is the sense in which they ride the journal contract. They do NOT pass through the
canonicalizer, carry no acceptance semantics, and MUST NOT drive effects that require
canonical acceptance; anything auditable/metered/compensated goes through submissions and
facts.

### 13.5 Verbs

- **call**, bounded request/reply (`replyExpected: true`, `deadlineMs` mandatory). On the
  `one` rail it is queue-group anycast; on `inst` it addresses one stable instance. No
  responder → `unavailable`. The caller drops a stored message that reaches its reply read, one
  with a `Nats-Stream`, `Nats-Sequence` or `Nats-Time-Stamp` header, before it reads it as the
  sentinel or a reply: a JetStream read, such as a Direct Get, delivers one on any subject its
  requester names, and a responder publishes its reply with none of those headers.
- **cast**, the same subjects and grants (`replyExpected: false`): fire-and-forget,
  at-most-once, the responder MUST NOT reply and the caller never reads the rail (the nonce
  is present but unused). A cast to a journaled command is `class-mismatch`; journaled work
  goes through submissions. In the NATS binding a publish violation is asynchronous — the
  publish call returns normally while the broker refuses — so a caller-side cast
  implementation MUST watch the connection status for a violation on the cast's own subject
  and raise `permission-denied` naming that subject, exactly as a call does; a cast
  implementation MUST NOT resolve as though a refused publish had been cast.
- **watch**; observe a record (KV watch; fell-behind ⇒ re-read, §13.4) or an event topic
  (live subscription within the read grant plus filtered replay from the event stream).
  Per-key and per-goal subjects carry read containment; a watch grant names the exact subtree.
- **claim**, competitive at-most-one-winner acquisition from a durable work pool (`epw`),
  **owner-mediated**: the pool's owning endpoint holds the pool's single `AckExplicit` pull
  consumer (§13.12); workers hold **no** JetStream grant on the pool and acquire, renew, and
  settle work exclusively through the owning endpoint's reserved **`lease`** and **`commit`**
  commands on the ordinary `ep` rails. This is the only shape that satisfies both claim
  invariants at once: the delivery's ack token never leaves the party allowed to use it, and
  the attempt binding is **owner-recorded at assignment** rather than asserted by the worker
  (a worker-carried "sequence + attempt" proves nothing about delivery; an owner assignment
  does). The stored pool message is **work identity and input only, never the authoritative
  lease**: broker redelivery re-delivers the same stored bytes, so a token in the payload
  cannot fence, and the consumer's `ack_wait` is the broker's redelivery-to-owner timer only,
  never the lease. `lease` (call): the owner fetches the next stored item and records the
  lease `{item, sourceSeq, attempt: the delivery count, worker: the broker-authenticated
  caller (principal + lifecycle UID, plus epoch for endpoint workers), fencingToken,
  leaseDeadline}` in its `lease` record (key grammar §13.7, writer table §13.9) by
  **first-wins idempotent CAS per (item, attempt)**, a duplicate or
  delayed `lease` call for a still-current attempt returns the SAME lease; an attempt is
  superseded once redelivery advances the delivery count; `fencingToken` is CAS-incremented
  per attempt and `leaseDeadline` comes from the owner's own clock. Expiry revokes the claim
  at that deadline even before reassignment. Every Cotal-owned commit from claimed work is
  submitted through the reserved **`commit` command** carrying the exact lease tuple; the
  handler validates token currency AND unexpired lease against its own clock AND that the
  caller is the lease's bound worker, then performs an **atomic, idempotent per-item CAS to
  a cached terminal result**, the per-item terminal fact
  `epf.<endpoint>.wrk.<pool>.<acceptance identity>` (§13.2), create-only CAS per item,
  under its mediated writer credential (§13.9): a committed item
  can never be leased again, a duplicate commit returns the cached terminal outcome, and a
  raced commit loses loudly. Only after observing the committed terminal state does the
  owner ack the WorkQueue message; it holds the delivery natively, so the deletion
  capability is never transferred, and no worker-side ack can destroy an item whose commit
  was rejected. A lost owner ack merely redelivers the item to the owner, which observes the
  committed terminal state and acks again: **settled work is never re-enqueued as new** (the
  durable bridge is the acceptance fact plus the per-item terminal CAS; an accepted item
  with no terminal result and no live pool entry is the only re-enqueueable state, §13.6). A
  stale token, expired lease, or superseded worker is `expired`/`conflict`; workers hold no
  bypass write.
- **scatter**, a request on the `all` rail. The caller freezes a **request-scoped expected
  set**, the live instances of the class from the service registry, each as
  `(instanceId, registrationRevision, epoch)`, where `registrationRevision` is the store
  revision of the instance's `svc….spec` record key (§13.7: it advances only on mediated
  registration writes, and the record read/watch grant that freezes it is a §13.9 matrix
  row), at send time. Gather accepts at most one
  terminal reply per expected `instanceId`, attributed from the reply subject **including its
  epoch** (§13.2): a second reply from the same `(instanceId, epoch)` is classified
  `duplicate` and **reported, never silently dropped** (first reply wins); a reply from a
  frozen `instanceId` at a different epoch, or an observed registration-revision advance;
  is classified `churn` (the instance restarted mid-scatter and may never have seen the
  request) and does not count toward completion; replies from outside the frozen set are
  classified `unexpected` and never count toward completion. Completion is
  all-expected-replied or deadline, in which case the result is explicitly partial with
  `missing` / `churn` / `unexpected` / `duplicate` / `late` classifications (a churned slot
  reports as `churn`, not `missing`). An empty or unreadable registry is
  `failed-precondition`, not an empty success. Deadline mandatory. A per-instance liveness
  probe that asks the broker about an instance's own rail is such a cast, and a refused
  probe publish MUST surface as that same `permission-denied` refusal naming the refused
  subject, never as a liveness verdict: only the broker's no-responders answer is a
  liveness fact, and a refusal licenses nothing (a caller that swallowed it into `unknown`
  would read a permission problem as "no verdict" and pay the full budget for it).

### 13.6 Composites

Patterns over the verbs and contracts; zero new transport.

The reference manager's spawn goal uses the submitted request's `id`. If the caller's
submission wait ends before acceptance is observed, the reference client retains that id
in its local error details and the spawn tool's unknown result. This is a readback
coordinate, not evidence of acceptance or permission to retry. Existing caller-scoped
goal reads resolve a later terminal without adding a command or transport kind.

**Action**, a long-running command. `action` is a command **marker**, never a class: an
action command's submissions are `class: journal` (§13.3).

1. The caller submits with a client-generated `goalId` and the request fingerprint (§13.4).
   Accept/reject is the durable decision fact (§13.4), expected within the submission's
   decision deadline; there is no reply-rail answer to recover.
   **Authorization linearizes at acceptance**: the acceptance fact persists the caller and
   target lifecycle tuples, command + contract digests, and the authorization decision
   revision/epoch it was made under. A scope narrowing before acceptance rejects the goal;
   after acceptance it blocks *new* goals but an accepted goal continues, unless the
   command's contract declares **continuous reauthorization**, in which case each declared
   checkpoint re-validates and deterministically transitions to `cancelling`/`failed`
   (`permission-denied`) on narrowing. Handle expiry/revocation mid-goal follows the same
   declared policy.
2. States: `accepted → running ⇄ waiting → succeeded | failed | cancelled | expired |
   uncertain`, with
   `cancelling` between a cancel and its terminal state. This is the **single status
   vocabulary** for every long-running surface. All five of `succeeded`, `failed`,
   `cancelled`, `expired`, and `uncertain` (item 6) are **terminal**, and first-terminal-fact-wins
   applies uniformly: `uncertain` is not an absence of an outcome, it is the outcome
   "this action's success signal did not arrive within its readiness deadline".
3. Progress rides per-goal events (`epe…goal.<caller triple>.<goalId>.progress`), read-scoped
   to the caller at mint time. The goal's current state is a status-only record projection;
   the journal owns the facts.
4. Cancel is the reserved `cancel` command: `graceful` (compensations, default) or
   `terminate`. Cancel of an unknown/terminal goal is `failed-precondition` with the cached
   outcome attached. Cancel races completion at the mediated commit point: first terminal
   fact wins; the loser observes it.
5. The terminal result is a journal fact and is cached. The full payload is retained at least
   the declared result retention (default 24h); a **terminal tombstone**
   `{goalId, fingerprint, state, outcomeDigest}` at least the idempotency horizon (≥ result
   retention; outcome-stated by the §13.12 retention floor). Same goalId + fingerprint returns the cached outcome (after payload eviction:
   the tombstone summary, `data.evicted: true`); same goalId + different fingerprint is
   `conflict`; beyond the horizon a reused goalId is explicitly new work.
6. **Bounded readiness (`uncertain`).** An action whose success signal may lawfully not
   arrive within its readiness bound declares a **readiness deadline**, a distinct,
   acceptance-relative bound persisted in the acceptance fact/goal state, NOT the
   submission's `deadlineMs` (which bounds only the decision, §13.3). Spawn readiness is
   the reference case: its readiness deadline is **30 s**, the migrated presence-or-exit
   backstop, D29; every legacy spawn-timeout consumer converges on this single bound. A
   spawn whose agent application waits for the operator before its session joins, as its
   connector declares for the launch's options (a session picker, for one), has its running
   process as the success signal: the owner records `succeeded` once that process has run
   briefly without exiting, and the result's `waitingFor` names the screen. A spawn
   whose connector declares that an idle seat is woken only after a confirmed startup, and
   whose startup watch ended `ready` (the input screen without the confirmation), succeeds
   with the result's `startupNotice` carrying the connector's clause; a reader that does not
   read it sees an ordinary success. When
   the deadline passes without the signal, the owner records the goal's terminal **result
   fact** (`goal….result`, §13.2) with the outcome
   `uncertain`, and the goal IS terminal: `uncertain` is a terminal outcome like
   `succeeded`/`failed`, immutable, first-terminal-fact-wins as for any goal (there is no
   call and no reply rail here: an action is a journal submission, and the result fact IS
   the caller-visible outcome, item 5). The underlying ENTITY's later convergence
   (ready/exited) is observable on that entity's own status record (`svc….status`, the
   lifecycle mapping); a caller that needs the eventual answer watches the entity, never
   the goal; the goal is not rewritten and its status does not linger non-terminal. An owner
   that observed the entity still running when the deadline passed MAY add a detail of kind
   `ai.cotal.goal.entity-running` to the `uncertain` result's `details`, and a caller then
   reports the action as still starting. A client's observation failure after acceptance
   retains the acceptance data, including `goalId`, beside the unknown-outcome error. That
   data is a claim on the submitted goal, not proof of its success. A connector may reuse
   that claim for an identical spawn while its allocated entity is still starting; this
   does not change the goal's terminal fact or grant a new submission authority.
7. Goals bind the target's `(principal, lifecycleUid)` (§13.1): a goal accepted against a
   lifecycle is not redeemable, cancellable, or effectful against a same-name successor. A
   restarted instance (same `instanceId`/UID, advanced epoch) recovers its goals from journal
   + records; a superseded epoch cannot commit transitions.

**Awaitable checkpoint**; one durable pause primitive (approvals, guard holds, payment
authorization). A waiting action mints a checkpoint: a durable token persisted with the goal,
a `waiting` status carrying the checkpoint id and its **deadline generation**, and a durable
timer (§13.12). Deadlines are mandatory. Heartbeat/extension CAS-advances the generation in
status, then replaces the timer (a new `.schedule` request; the mediated timer writer's
same-subject `.armed` publish is the server rollup, §13.2/§13.12, the 2.14 atomic
stop-plus-publish is NOT assumed at the 2.12 floor). A firing timer carries
`(timerId, generation)`; the endpoint validates the generation against current status before
acting, stale fires **no-op**. Because status and timer are two resources with no atomic
bridge, a **durable reconciler** on the owning endpoint repairs the pair after crash or
leadership change WITHOUT any status↔schedule read the no-read timer plane cannot serve: the
reconciler **re-emits a `.schedule` request at the current generation for every `waiting`
status it owns**, and a same-`(timerId, generation)` arm is **idempotent at the timer writer**
(it re-derives the same `.armed` message; a duplicate is a no-op replacement), so
over-emission is harmless and a missing schedule is repaired without the reconciler ever
having to observe whether one exists. Stale-generation fires still no-op at the handler. Cancellation of a timer is cleanup, never the correctness boundary.
Timer retention MUST exceed the maximum deadline plus a recovery margin. Resume: a `resume`
command presenting the checkpoint token; resume authorization is **one-use** (journaled by
create-only CAS on the checkpoint token; duplicate resume is `conflict`) and holder-bound
(§13.10). Expiry fails the checkpoint closed.

A settlement MAY name the answer it accepted. The one-use settle fact carries an OPTIONAL
`answerId`, and the status carries the matching OPTIONAL `settledAnswerId`; both are id tokens,
both are permitted ONLY on a `resumed` settlement, and an implementation MUST reject either on an
expiry. Their key sets are closed: an endpoint that does not know these keys MUST hard-error on a
fact that carries one. The answer's payload MUST NOT ride either field.

**Guard checkpoint**, the pre-effect authorization hook. A command carrying the governed
`ai.cotal.guarded` trait MUST NOT effect until the guard endpoint named by the trait value
answered **allow** (class call). Answers: `allow | deny | hold` plus optional signed
obligations (attenuations the endpoint MUST apply; monotonic). `hold` converts the action to
`waiting` on a checkpoint owned by the guard decision. Timeout or unreachable guard is
**deny** (fail closed). Ordering is guard-then-effect. Side-effecting guards own their own
reconciliation.

**Capability handle**, the one passable reference type: a signed JSON grant, RFC 8785
canonical, Ed25519-signed by a key in the trust-anchor registry (§13.10):

`{ v: 1, id, space, issuer: { keyId }, holder: { id, lifecycleUid }, grants: [{ endpoint,
instanceId?, commands: [{ name, authz?, targetOwner?, targetActor?, targetLifecycleUid? }],
reads?: [<record-key or event-topic subtree>] }], iat, nbf?, exp, parentDigest?, sturdy,
epoch?, sig }`

A grant entry carries **every subject-level dimension** a capability has (§13.9): a targeted
command names its authorization mode and target components; read scopes name exact
record-key / event-topic subtrees. The per-command target tuple is a **closed set of three
legal shapes**, no target components; `targetOwner` alone; or the full triple
`{targetOwner, targetActor, targetLifecycleUid}`, and **every other combination is
schema-invalid** (`contract-invalid`): in particular `targetActor` without
`targetLifecycleUid` (a handle that pins a recyclable alias component MUST pin the lifecycle
it means) and `targetLifecycleUid` without `targetActor` (a lifecycle restriction with no
compile target would otherwise be silently DROPPED into an owner-wide grant, a partial
tuple never weakens into a broader one). The normative compiler maps a grant entry to
exactly the subjects the equivalent minted capability would receive (never wider) it MUST
consume every present signed component (a component the compile target cannot express is
schema-invalid, never ignored), and every legal entry HAS a compile target:

- a **no-target** entry compiles to the untargeted or `self` form per the command's
  contract; an `authz` field on it is schema-invalid.
- an **owner-domain** entry (`targetOwner` alone) compiles to the mode its `authz` field
  names, `owner` (the default), `child`, or `ledger`, and NOTHING else: each pins the
  signed `targetOwner` in that mode's own subject form (§13.2), **never collapsing `child`
  or `ledger` to `owner`** (the modes are distinct validator-primary rails and rewriting
  one into another widens authority), and **`authz: "any"` is schema-invalid in a handle
  grant entry** (`contract-invalid`): the `any` rail is operator-ceiling authority, minted
  only as a standing capability under an operator-scoped anchor (§13.10), never conferred
  or attenuated through a handle; a compiler therefore has no `any` case, and no
  implementation choice exists between rejecting, literalizing, or widening it.
- an **actor-pinned** entry (the full triple) compiles to the `handle`-mode form pinning the
  full signed triple `<targetOwner>.<targetActor>.<targetLifecycleUid>` (§13.2); an `authz`
  field on it is schema-invalid (the triple IS the mode).
- an **instance** entry compiles to
  the exact `ep.inst` rails; complete, because `(endpoint, instanceId)` is the whole instance
  address and instance ids are never reused (§13.1).

A capability that cannot be represented in this shape MUST
NOT be carried by a handle.

- **Two uses, both fail-closed.** *Attenuation:* presented in the `auth` slot, a handle only
  narrows; the handler enforces `effective = presenter-cred ∩ handle.grants ∩
  issuer-authority`, and additionally requires any signed target triple to match the
  request's target and the current mapping (`expired` on mismatch); it never confers broker
  reach. *Conferral:* a handle grants reach only by **redemption through the trusted auth
  path** (the exchange/callout of §9/§10), which verifies the signed target triple against
  the current mapping **at redemption time** (`expired` on mismatch) and mints a short-lived
  credential whose grants are the intersection of issuer authority, handle grants, and the
  redeeming holder's current lifecycle + credential; actor-pinned grants compile to
  `handle`-mode subjects carrying the verified triple (§13.2), so a target lifecycle that
  rotates after mint is caught by the endpoint's currency check; no handler-side widening
  exists. The minted credential is **ledgered before release** in the credential ledger
  (§13.1), keyed under the redeeming holder's lifecycle with the FULL presented handle
  chain as its `sourceChain` (plus the per-ancestor `bysrc.` index keys), so
  takeover/retirement barriers revoke it with the family and revoking ANY handle in its
  lineage (parent or leaf) cascades to it. Chain verification itself checks the
  revocation status of EVERY sturdy link in the chain, not only the presented leaf,
  failing closed on any revoked ancestor.
- **Holder-bound:** `holder` names the one `(principal, lifecycleUid)` that may present or
  redeem it; bearer transfer exists only as an explicit issuer-signed re-issue. `space` binds
  it to one space. A recycled alias cannot present its predecessor's handles (UID mismatch).
- **Attenuation chain:** `parentDigest` references the parent handle; a child MUST be ⊆ its
  parent under the **normative containment order**, per grant entry: endpoint within the
  parent's endpoint/domain pattern; `instanceId` equal or newly pinned (never widened to
  absent); commands a name-subset with per-command mode never higher in `self < owner < any`
  (`child`/`ledger`/`handle` are grantable only where the parent names the same mode); target
  components equal or newly pinned; read subtrees subject-prefix-contained, and per
  envelope: same `space`, validity window within the parent's, `sturdy` only if the parent is
  sturdy. The issuer of a child is the parent's holder, anchor-registered with a `handles`
  role whose scope covers the child (§13.10); the same containment order defines issuer-scope
  coverage. Presentation carries the full chain inline (`parentDigest`-linked artifacts
  presented together, no ambient fetch); verification walks every link to a registered
  anchor, failing closed on widening, unknown/revoked keys, or expiry.
- **Sturdy vs live:** live handles (`sturdy: false`) bind the current process `epoch`, are
  never persisted, `exp ≤ 24h`, and die on restart. Sturdy handles bind the lifecycle UID
  (surviving supervised restart), persist as issuer-namespaced `handle.<issuerKeyId>.<id>`
  records (spec create-only; status = revocation state, monotonic; §13.9 writer table), and
  verifiers MUST check revocation (fail closed if unreadable). Max sturdy TTL is
  space-configured (default 30d).
- Handles are reusable within TTL unless a composite declares one-use (checkpoint resume);
  the replay matrix of §13.10 governs every signed artifact.

**Session (bidirectional stream)**, the generic composite for interactive byte/frame
streams (terminal attach is its first consumer; nothing terminal-specific is normative). It
is exactly D26's cast-ingress + watch-egress composed over dedicated per-session subjects,
no new verb and no new transport: the `in` subject is a cast-only rail (caller publishes,
endpoint subscribes) and the `out` subject is a watch rail (endpoint publishes, caller
subscribes). A session is established by an ordinary command whose answer is a **session
grant**: a one-use,
holder-bound handle (live: bound to the caller's lifecycle AND current process epoch,
live authority dies on restart, §13.1, so redemption fresh-checks the holder epoch and an
unredeemed grant does not survive the caller's restart, plus the serving instance epoch) naming a fresh
unguessable `sessionId` and the epoch-pinned session subjects
`eps.<endpoint>.<sessionId>.<epoch>.in` (caller → endpoint) and `….out` (endpoint → caller).
Session subjects are **core-only**, never stream-captured; the bounded flow window lives in
memory and a dropped frame is the composite's problem, not retention's. Redemption mints
exact asymmetric per-session credentials: the caller publishes `in` and subscribes `out`;
the serving instance the reverse; no third party holds either, and no standing wildcard EPS
grant exists. Frames are opaque; flow control is bounded (window declared in the grant;
overflow is `resource-exhausted`, never unbounded buffering). Close is explicit, and
revocation has a **durable** named authority that survives the
serving endpoint: the trusted auth path (the exchange/callout of §9/§10) persists a **session
ledger row** at redemption, key `session.<sessionId>` in the auth store (§13.12), value
`{sessionId, endpoint, serving instance + epoch, holder (principal + lifecycleUid), both
minted credential ids, per-credential revocation marks, state, exp}` (the endpoint is in the
row because an `instanceId` is unique only within its endpoint, so every serving-party
operation authenticates against the full serving identity the row pins), create-only CAS per
`sessionId` (this CAS IS the one-use
redemption), state monotonic
(`active → closed | expired | superseded | retired`, all terminal), and each per-session
credential is simultaneously a credential-ledger row under its holder's lifecycle (§13.1),
which is the index the §13.1 barriers enumerate, and a barrier that revokes a
session-sourced credential MUST resolve its `session.<sessionId>` row, transition it
terminal, and revoke BOTH per-session credentials, so either side's takeover or retirement
tears down the whole pair, not its own half. Redemption's writes are ordered by a **finalize CAS**, so no half-issued session is ever
usable: the create-CAS writes the session row in state `issuing` (this create IS the
one-use), then both per-session credential rows are written gate-checked (§13.1), then the
redemption **CAS-finalizes the session row `issuing → active`**, fresh-checking BOTH the
holder and serving process epochs and both lifecycle gates at that CAS, and releases the two
credentials only on finalize success. A credential is authority ONLY once its session row is
`active`; an `issuing` row confers nothing. Close/expiry/either barrier CAS the row to a
terminal state (`closed`/`expired`/`superseded`/`retired`) and revoke both credential ids by
name (the ids are known from the row, whether or not both credentials were released) so a
crash mid-issue leaves an `issuing` row that the expiry sweep collects (revoking both ids and
tombstoning), never a live half-pair, and a redemption racing a close loses its finalize CAS
and releases nothing. A revocation mark is set only by a revoke that SUCCEEDED; a terminal
row with an unmarked credential is retried by every later sweep pass, exactly the unconfirmed
ids, until both marks confirm, so a transient revocation failure can never quietly leave half
a pair alive. The auth path revokes BOTH per-session
credentials with eviction (bounded
propagation) on any of: an **authenticated close input** on the trusted auth path itself,
a defined operation of the SAME exchange/callout surface that redemption already uses
(§9/§10, off-broker, so no broker grant row applies): the caller authenticates as one of
the session's two parties (its lifecycle or per-session credential) or as the operator and
names the `sessionId`; the auth path verifies party membership against the ledger row
before transitioning it. The in-band close frame
is an advisory peer signal, never the revocation authority, because EPS subjects are
core-only and captured by nothing; expiry per the handle rules (`exp` is enforced by the
auth path's own timer, not by the endpoint), or the serving
epoch's supersession / lifecycle retirement via the §13.1 barriers (either side's lifecycle:
holder and serving rows both index the family). Neither side can keep a
half-closed session alive, and a crashed serving endpoint cannot orphan one, the ledger, not
the endpoint, remembers what to revoke. Ledger rows are retained at least the maximum
session `exp` plus a recovery margin. The session dies with the serving instance's epoch
(the epoch is in the subject, so a restarted instance cannot resume it; a durable session is
a new establishment). Routing is authenticated broker routing end to end; there is no loopback URL
or out-of-band transport in the contract, and cross-machine reachability is exactly broker
reachability.

**Remote manager service registration.** A remote registered user becomes a manager only through
one host-operated, typed `prepare → activate → renew` exchange. It is not a generic credential
mint surface and is available only on the loopback/operator face to a signed-in human holding the
closed `manager-service` view (§13.1); the public exchange and managed-agent secret exchange
refuse every stage. All inputs and stored stage records are closed schemas. An operation is keyed
by `{ owner, managerActor, lifecycleUid, instanceId, operationId }`, where `managerActor` and the
lifecycle UID come from the server-authorized view, `instanceId` is opaque and collision-resistant,
and `operationId` is caller-generated for replay convergence. A repeated operation with the same
fingerprint returns its recorded result; a different fingerprint at the same coordinate is
`conflict`; a retired lifecycle or instance is never revived.

`prepare` fresh-checks the ledger scope and lifecycle, freezes only
`epgate.manager.<instanceId>`, and durably stages the exact service registration, contract closure,
status coordinate, requested public nkey, and credential lifetime. It releases no usable material.
`activate` re-checks that same live ledger row and gate, creates the exact `svc.manager.<instanceId>`
registration, publishes only the staged immutable contract artifacts, and asks the host to sign
NATS JWT material for that public nkey. The host writes the matching
`epcred.manager.<instanceId>.<credentialId>` row before the gate-finalize CAS and returns the JWT
only after that CAS; it never returns a signing seed. `renew` is the only way to obtain successor
public-nkey JWT material. It re-checks the live `supervise` grant, owner, actor, lifecycle,
instance, current gate, and bounded renewal window, then records and releases a replacement under
the same family. It cannot create another instance or broaden a staged contract, record, endpoint,
or credential grant. A crashed operation resumes only from its durable stage and operation id.

Renewal is bounded and denial is fail-closed. When a manager cannot renew because its login,
ledger scope, or host service is unavailable, it reports degraded state, retains already-live
agents only while their independently valid authority remains usable, and refuses new starts,
restarts, replacement credentials, and unsafe recovery. It MUST NOT turn a transient failure into
static authority or kill a live agent merely to make the state look healthy. When the current
family expires or is revoked, the host's verified revocation path closes it; a later restart still
requires a new successful prepare/activate operation. Same-owner descendant provisioning is
host-validated at every request, and loss of that validation also refuses a new start or restart.

`keepPresence` is a one-shot `manager-service-authority` operation for a remote Manager to keep a
sleeping seat's presence. In the closed version 1 registration envelope it MUST carry
`{ registrationProof, serveEpoch, keeper: { id, target: { owner, actor, lifecycleUid } } }`.
`serveEpoch` is a non-negative safe integer. `keeper.id` is a fresh public user nkey distinct from
the standing identity keys. Other operations MUST NOT carry top-level `serveEpoch` or `keeper`.

The host MUST verify the registration proof for the authenticated owner and Manager lifecycle,
require `target.owner` to equal that owner, and check that the Manager's serve gate is open for its
server-derived serve principal at `serveEpoch`. It MUST read the target's `lifecycleHeadKey(owner, actor)`
from the records stream leader and require an active head with the supplied `lifecycleUid`. The
environment-manager authority family cannot use this operation. The host checks the active lifecycle;
the holding Manager is responsible for checking that the seat is asleep and writing `status: "asleep"`.

The host signs the one-shot `presence-keeper` JWT for `keeper.id`. Before releasing it, it MUST
commit a sibling issuance under the observed gate in `epcred.manager.<instanceId>.<credentialId>`.
The ledger holder's actor is `remoteManagerKeeperActor(instanceId, target.actor)`, separate for each
Manager instance and target alias and distinct from the serve actor. The result echoes `serveEpoch`
and `keeper` and contains only `credentials.presenceKeeper: { jwt, exp }` in its credential set.
The JWT does not give the keeper the seat's own credential or broaden the Manager's standing grants.
`evict-family-principal` can verify disconnection of the keeper holder without evicting the serve
principal. For a preloaded JWT, a verified disconnect proves connection absence at the end of the
scan. It does not revoke the JWT or prevent it from reconnecting before expiry.

**Platform control registration.** A platform-run control manager registers, activates, renews,
and retires through the same typed `prepare → activate → renew` protocol and operations as the
remote manager service above: `session`, `retire`, `keepPresence`, `transferReader`, `renewStandingBundle`, `renewRunDriver`, the
host-owned maintenance operations, retained-agent validation, the goal-index scan, admin
authorization, and run admission and attempt. Each request rides inside one closed
`platform-control-authority` envelope that adds only the space, the assigned account, and the
assignment revision. The envelope and every inner request are closed schemas. The envelope carries
no profile name, permission set, subject, lifetime, claim, or identity assertion. An inner request
keeps its existing operation-specific coordinates, such as the `session` operation's requested
`exp`, which the host caps at its own bound, and the run admission's served `run.subject`, which
the host re-parses and checks against the caller's issued ceiling. The host validates each one as it
does under `manager-service`. No field of either selects a signing subject, permission set,
profile, claim, or a credential lifetime past the host's bound, and an unknown kind or field MUST
be refused as `bad-request` with no effect. The managed-agent enrollment, retirement-preparation, and
runtime kinds are not carried; a host without its own storage for them MUST refuse them as
`unimplemented`. The door is a typed in-process operation of the host's authority context. It
exists only where the host supplies its assignment source, and no listener serves it. It needs no
exchange capability: the host MUST NOT hand its loopback capability or account signer to a control
manager, and a host that runs the control manager in another process carries the closed envelope
over its own caller-bound channel. A request carrying a human IdP token MUST be refused. It is not a
generic credential-mint surface and adds no daemon, listener, or protocol.

Host-owned maintenance is narrower under this view than under `manager-service`. Under
`platform-control`, a maintenance request's `targetInstanceId` MUST equal the assigned instance id
for both `evict-family-principal` and `reconcile-registration`, and the host MUST observe that the
target gate's principal is the platform owner plus that instance's fixed serve actor. Both checks
run after the assignment check and before any liveness probe, revocation, eviction, or reopen. A
failure is `permission-denied` with no effect. A foreign slot holder therefore blocks platform
registration with the existing registration refusal, and it is repaired only through its own
owner's `manager-service` maintenance or the host operator's guarded gate repair, neither of which
this view reaches. `manager-service` maintenance, including its reconciliation of a foreign slot
holder, is unchanged.

Renewal and fencing are the remote manager service's, unchanged. `renewStandingBundle` returns the
closed five-credential family for the same caller-held nkeys and the assigned account only when the
current gate is open, its principal is the platform owner plus the fixed serve actor, its process
epoch equals the request's, and the host-keyed current registration proof matches. A stale epoch
is `conflict`. A revoked or advanced assignment refuses the next request, renewal included, so
revocation never waits on a person and renewal never authenticates one. The remote manager
service's degraded-state and fail-closed renewal rules apply with the assignment in place of the
login and ledger scope. A start after revocation or expiry requires a fresh `prepare` and
`activate` under a current assignment.

**Environment manager bootstrap and registration.** A hosting authority MAY serve this
family as an ordinary registered, instance-addressed endpoint. `bootstrap` declares the
ephemeral class only. Its responder realizes §13.4's at-most-once effect through the
authenticated reservation and canonical fingerprint; this adds no idempotency-basis field
to §13.7's contract. It is not a journal action. Wrong-class invocation MUST refuse before
effect. Its bootstrap principal has the fixed `environment-bootstrap` grant of §13.9,
not manager supervisor or executor authority. The host admits first, waits for observed
provider RUNNING, then mints and delivers the file through a native post-boot secret/file
channel. It caps lifetime at the lesser of five minutes and remaining admission lifetime;
no channel or insufficient remaining lifetime refuses delivery rather than using an
expired create-time file. No provider create or guest boot acknowledgement is registration.

The bootstrap file carries version one, the environment record ID, preselected manager
instance and lifecycle, credential and private connection nkey, finite expiry, pinned WSS
broker hostname, authority endpoint and instance, and the two bootstrap commands' contract
digests. It carries no owner session, account signing seed, profile selector or grants.
The verified immutable image's system trust store anchors TLS; deployments using a private
CA MUST separately supply explicit digest-bound mesh trust. Certificate and hostname
verification MUST remain enabled. Bootstrap admits no trust-on-first-use path. The host
MUST NOT retain the private bootstrap seed after writing the private file; its durable
record holds only digest, recipient lifecycle, expiry and consumed state. The guest MUST
refuse any file version other than one before connecting.

The post-boot channel first delivers the private file, then starts or signals the stock
entry point. An entry started without the file refuses and exits; it never polls for one
or opens a plane without it. The manager takes and unlinks the manager-only file before
ordinary command handling or connecting a plane. It generates the five manager nkeys locally and atomically persists
them with the bootstrap recovery material in its private store before sending a request.
A crash after taking the file but before that first persistence is terminal: the external
host closes the environment and retires its reserved UID. It MUST NOT mint another
bootstrap for that admission.

`bootstrap` takes only `{ environmentId, identities }`, where `identities` has the five
public-nkey coordinates of the existing registration request. It returns the existing
`RemoteManagerAuthorityMaterial` for preparation. The broker-authenticated subject selects
the admitted bootstrap caller; payload fields cannot choose its owner, account, manager
instance, lifecycle, permission ceiling or private signing material. Before preparation,
a first-wins CAS MUST pin the canonical request fingerprint and the preselected manager
coordinates. A different fingerprint at that reservation refuses `conflict`. An unknown
issuance outcome stays held and MUST NOT start another preparation.

`bootstrap-status` takes only `{ environmentId }` and reads that caller's reservation.
During the bootstrap lifetime it returns the same recorded, public-nkey-bound preparation
result, or an explicit pending state. It issues nothing and selects no new keys or
lifecycle. Same-input lost-reply recovery uses this command, not a second prepare. A
completed registration or terminal admission refuses both commands; expiry does not delete
the reservation or permit reuse. Stored preparation material may contain signed JWTs under
the host-private credential-custody contract, never a guest private seed.

The subsequent `authority` command takes one closed `{ v: 1,
kind: "environment-manager-authority", environmentId, admissionRevision, request }`
envelope. `request` is one of the existing closed manager registration, standing renewal,
maintenance, managed-child enrollment, child retirement, retained-child validation,
transfer, goal-index read, serve-time admin-authorization decision, run-admission or
run-attempt requests, plus the closed `environment-manager-deregister` request below.
Per-session attach and shared MCP sessions are unsupported in this first family: their
entry points MUST refuse `unimplemented` before issuing, staging or redeeming any session
material. The authority MUST refuse `session` and `session-revoke` requests rather than
minting a JWT whose guest-side stage would need the forbidden auth-store write. The stock
manager does not construct the session plane for this family. Its attach/shared-MCP entry
refuses before `mintSessionServing`; the host's session refusal is a second fence.
There is no generic signing, mint, profile, permission, administrative control or
cross-environment operation. An unknown field or
kind refuses `bad-request` before any effect. Missing host policy refuses `unimplemented`;
an adapter MUST NOT substitute a human or platform holder.

Preparation, activation and restart use the existing registration barrier, performed by
the trusted host through this closed authority command. The guest MUST NOT execute
`registerRemoteManagerAuthority` over the shipped executor's direct store profile. This
requires an additive stock host-mediated registration path; a private adapter cannot replace
it by widening guest grants. The authority binds the authenticated caller to the recorded
manager identity for that phase and checks
the current host-issued proof, admission revision and process epoch. Activation rechecks
the same preparation's frozen gate; later operations require the current open registration.
The host uses its embedded canonical manager contract closure for the admitted stock
release, pinned by the immutable workload profile digest. A host with no closure for that
release MUST refuse admission `unimplemented` before bootstrap issuance. A guest whose
embedded closure differs from the returned serving snapshot MUST refuse to serve.
The guest cannot select another closure or submit an unbounded artifact set. The existing two-document activation envelope
and 64-artifact cap are unchanged; the full schema closure is available to the host without
a guest contract-store grant.

Registration returns the host-authorized serving snapshot: epoch, registration and
name-authority revisions, complete command surface, closure digest and descriptor. Before
serving, the guest verifies that snapshot against its embedded manager closure and the
host-signed serve credential's account, owner, instance and epoch. An additive stock
reconstitution seam explicitly validates this authenticated host-to-guest direction and
produces the process-local branded serve grant. A JSON copy, self-asserted snapshot or
calling the trusted-host-only reconstruction seam as a guest shortcut MUST refuse.
All issued material stays inside the admission's five-key family and expiry. The guest
atomically persists prepared and activated material in its manager-only store. A restart
uses that identity and proof at a newly admitted process epoch, never bootstrap redemption.
Renewal rides a still-valid executor credential and MUST be scheduled before its JWT
expiry. Per-operation reconnects and the existing all-duty preflight dials remain allowed
under the fixed profiles; they open no store and require no new authority. A manager stopped beyond executor validity cannot renew or redeem bootstrap again;
that admission becomes terminal and external cleanup must close it. There is no owner
login, static credential or fresh-key fallback.
Maintenance targets only the admitted instance; a foreign governance-slot holder blocks
registration and requires its own authorized repair path.

Graceful stop uses `environment-manager-deregister`, a closed inner request carrying only
`{ v: 1, kind: "environment-manager-deregister", registrationRevision,
registrationProof, processEpoch }` inside the admission-bound authority envelope. The host
derives the instance, owner and expected proof/epoch from the bound executor and current
admission; it compares the supplied proof and epoch and checks the revision against the
registration receipt it committed. It performs native revision-pinned `deregisterServiceInstance` and its own gate
generation read. Absent or already superseded registration is an idempotent observation;
no caller-selected endpoint, key or foreign instance is accepted. The stock stop path uses
this mediated result instead of opening stores or printing a signer-only repair command.
Deregistration alone issues no replacement lifecycle and does not retire the admission;
a still-current manager restart uses the existing fenced registration ceremony.

Child enrollment preserves the existing host-selected UID and delegation checks. The
host commits its sole-child binding before releasing child material; changed input,
a second actor or a second lifecycle refuses before launch. Child retirement addresses
only that recorded UID and retains the existing terminal-operation and custody fences.
Run admission and attempts preserve the starting caller's issued ceiling, owner and process
fences. Provisioning adds no scheduler or Lang syntax. Delegated launch still refuses
supervise restart policy, caller cwd, resume, exact continuity and shared MCP servers.
Repository/ref checkout is admitted workload configuration; Lang worktree identity is a
logical exclusion key rather than a workstation path.

A bootstrap never presented before expiry, or a preparation not activated before expiry,
becomes terminal durably. Activation MUST revoke the bootstrap credential and evict
`manager_bootstrap_<instanceId>` connections through the ordinary ledger eviction before
releasing activated material. `activate` is requested and answered on the executor
connection from prepare material, not the bootstrap connection, so eviction cannot cut
that reply. The external
host revokes prepared credentials and burns or retires the reserved UID; an unavailable
revocation service leaves a persisted cleanup obligation, never reusable admission.
Environment expiry or forced close proceeds independently of the guest manager. Observed
provider termination, result retention and retirement of the bound manager/child UIDs are
separate facts; host-side retirement failure remains pending and does not erase termination.

| Refused input or state | Required refusal and boundary |
|---|---|
| Unknown field, kind, profile or permission selector | `bad-request`, before policy or issuance (§13.6) |
| Wrong authenticated bootstrap/manager caller or foreign environment, owner, account, instance or UID | `permission-denied`, no issuance or lifecycle effect (§13.1, §13.9) |
| Changed request at an existing bootstrap reservation | `conflict`, original reservation retained (§13.1, §13.6) |
| Expired bootstrap, ended admission or completed registration used as bootstrap | `permission-denied`, no new preparation (§13.1, §13.6) |
| Bootstrap mint without an admission-pinned frozen registration gate and the same live operation intent | Refuse with no material (§13.1, §13.6) |
| Human or platform operation naming an environment-family gate or stage | `permission-denied`, no takeover, repair, issuance or retirement (§13.1, §13.6) |
| Guest direct gate/repair/credential write or auth-store read/scan | Broker-denied by every credential in this family; no field-parser substitute (§13.1, §13.9) |
| Attach or shared MCP session, including session mint/stage/revoke | `unimplemented` before session material or ledger effects (§13.6) |
| Deregistration revision not from the host's receipt or a foreign instance/key selector | `conflict` or `bad-request` before any delete; no stale delete of a successor (§13.6) |
| Missing or unreadable current admission, ledger or gate | Refuse before effect; no cached authorization (§13.1) |
| Stale admission revision, proof or process epoch | `conflict`, no replacement material (§13.1, §13.6) |
| Missing child/run/retirement policy or unsupported UID/material delivery | `unimplemented`, admission or launch remains refused (§13.1, §14) |
| Second child actor or lifecycle, including after terminal retirement | `permission-denied`, first binding retained (§13.1, §13.6) |
| Child scope, channels or capabilities exceeding the admission ceiling | `permission-denied`, first binding retained (§13.1, §13.6) |
| Run not admitted by the recorded owner, or placement naming another instance | `permission-denied`, no admission, attempt or launch (§13.6, §14) |
| Foreign maintenance target or foreign slot-holder repair | `permission-denied`, no probe, eviction or repair (§13.1, §13.6) |
| Ambiguous preparation, result retention or retirement | Preserve the held operation or cleanup obligation; never infer success (§13.1, §13.6) |

**Virtual endpoints.** An endpoint MAY be virtual: registered (`spec.activation = on-demand`)
with no live instance. A virtual endpoint's commands MUST be journal-class: the buffered
ingress path is the ordinary submission plane (`epj` is durable and needs no live
subscriber), and the canonicalizer, which for a virtual endpoint runs wherever its
activator/owning authority runs, checks pool admission BEFORE deciding (an over-capacity
submission is rejected `resource-exhausted` as its durable decision fact, never accepted and
stranded), then accepts and enqueues the work into the endpoint's `epw` pool. Admission
occupancy is the pool consumer's `num_pending + num_ack_pending`, read fresh from the exact
per-pool consumer INFO after reconciling the canonicalizer's own outstanding acceptances
against the predicate below (a repaired item is inside the count new work competes under);
the read fails closed (an unreadable consumer is `unavailable`, never an empty pool), and the
sum is honest only while the pool consumer's delivery ceiling is unlimited
(`max_deliver = -1`) AND its filter is exactly the pool's own subtree; BOTH are editable after
creation, so both are pinned at creation AND re-proved at every read (a message that exhausts
a finite ceiling stays stored but leaves both counters; a narrowed or foreign filter reads
empty while stored work remains). The admission capacity comes from the endpoint's REGISTERED
activation policy (declared as the registration's `spec.activation` block, a closed schema
whose `capacity` is required; the registration path publishes each version as an immutable
`policy` record, §13.7, and the govern head's selector below names the enforced one), READ
leader-served at each decision (the read is FENCING by use, so a
follower Direct Get is never used; a scoped canonicalizer executes it only through the
confined policy reader of §13.8, whose request subject binds the authenticated endpoint)
and its enforced revision RE-PROVEN after the decision's
later reads and carried into the acceptance commit, never a free-standing argument; the
carried revision is provenance, and the FENCE against the policy or lifecycle moving while
the acceptance is in flight is the §13.8 obligation row, not the carried value. The
**endpoint-wide policy coordinate** is not a new head: it is the governance head
`govern.<endpoint>` (§13.7, the endpoint's registration linearization point). To make the
enforced policy MACHINE-SELECTABLE by any second implementer (not inferable from prose), the
govern head value carries a normative **policy selector**: `{ enforcedPolicyKey (the exact
records key of the immutable `policy` record currently governing, §13.7), enforcedPolicyRevision
(that record's STORE revision), pendingPolicyKey?, pendingPolicyRevision? }`. A canonicalizer reads
govern leader-served, follows `enforcedPolicyKey`, and re-proves it is still at
`enforcedPolicyRevision`, with no per-instance guesswork; `policyRevision` throughout this
section IS `enforcedPolicyRevision`. **`enforcedPolicyKey` MUST name an IMMUTABLE,
REVISION-ADDRESSED policy record, not a mutable per-instance slot** (a bare
`svc.<endpoint>.<instanceId>.spec` overwritten on every re-registration is disqualified: the
records bucket keeps history 1, so once a mutation overwrites it the OLD `enforcedPolicyRevision`
can no longer be read, and the drain window's claim that "the old policy keeps governing" would
be unbacked). The normative immutable form is the **`policy` record kind** (§13.7):
`policy.<endpoint>.<digest-hex>`, one unsplit, create-only, NEVER-DELETED key per policy
version, where `<digest-hex>` is the SHA-256 hex of the record's canonical value bytes: the
key is self-certifying (a reader re-digests the value and refuses a mismatch), so a
different-byte overwrite is caught on read, and BOTH the enforced and the pending revisions
stay readable throughout the drain. Immutability is upheld by the sole writer's create-only
CAS plus that read-time self-certification, not a broker-level subtraction (§13.9). A
deployment that cannot provide an immutable policy key MUST pause admission during the
mutation rather than claim the old value remains readable.
A policy mutation is a re-registration under the frozen registration gate that lands in TWO
fenced govern-head CAS steps (§13.9): (1) **stage** records the new registration as
`pendingPolicy{Key,Revision}` (a NEW immutable policy key) while `enforcedPolicy...` still
points at the OLD immutable record, so
the old policy keeps governing and stays readable; (2) **promote**, only after the mutation has **drained the
endpoint's unresolved obligations to quiescence** (§13.8: enumerate `oblig.*.<endpoint>.>`,
settle every unresolved row pinning an older `enforcedPolicyRevision` through its decision
coordinate, re-enumerate until none remain), moves `pendingPolicy...` into `enforcedPolicy...`
and clears the pending slot. Admission always pins the CURRENT `enforcedPolicyRevision`,
and **while a `pendingPolicy…` is staged, proof issuance for policy-admitted decisions
REFUSES** (`failed-precondition`: the endpoint is inside its drain window; target-bound-only
admissions are unaffected). The pause is what makes the drain CONVERGE under load and makes
§13.8's rule (a row created after the drain's final enumeration can never admit) hold for
policy movement exactly as it holds for retirement; rows admitted BEFORE the stage keep their
pinned old revision readable through the immutable key, so no admission is ever judged
against a policy it did not pin. The stage/drain/promote order is a durable, resumable
govern-head sequence, never an implied transaction. The **restart-status commit is the same two-coordinate
class**: before its status CAS the supervisor obtains a `self`-class obligation (§13.8)
through the same mediator, pinning the `enforcedPolicyRevision` its thresholds were read
under AND the complete commit intent `{ commitKey, commitBaseRevision, commitValue, commitDigest }`
of the
status record it will write; the status CAS is authorized only while that obligation is
`accepted`, so a policy or lifecycle movement settles the obligation and the delayed commit
loses a CAS, and a crash after `accepted` is finished deterministically from the pinned
intent (§13.8 recovery), never a
carried-revision comparison. The
restart-intensity thresholds are read leader-served from the SAME registered policy, so neither
a caller nor a follower-stale read can loosen the window to suppress an escalation. A command
name is declared ONCE across the whole closure; a cross-cluster duplicate is an ambiguous
surface and registration refuses it, and a command declared non-journal-class in ANY cluster is
non-journal for the on-demand registration check. The supervisor-owned status fields (the
restart history and the retirement mark) and the `escalated` state can be ORIGINATED only
under the supervisor's DISTINCT WRITE AUTHORITY (a package-private branded capability held by
the restart-note and the escalation reconciler, never an ambiently-mintable factory or the mere
presence of a revision pin): an instance-side status write, whether it creates the first status
or updates a later one, has them stripped and cannot originate `escalated`. The restart history
and retirement mark are validated at every read boundary (a unique-epoch history, an integer
mark present only on an escalated row), and a DEL/PURGE status marker fails closed on the
retirement path (a deletion is never clean absence). Every status write operates on a validated DETACHED snapshot
taken before its first read, so a caller mutating a shared status object mid-write cannot split
the authenticated coordinate from the stored bytes. The activator's reply authority is its
own CONNECTION-SCOPED inbox (`_INBOX_<connId>.>`), never the account-wide default, and its
occupancy read re-proves the pool consumer's ack policy and pull mode alongside its editable
delivery ceiling and filter (a delete/recreate must not substitute a semantically different
consumer). A supervision clock behind the newest recorded restart is refused before the
duplicate-note short-circuit, so a rolled-back clock never returns a stale count. The virtual endpoint's canonicalizer durable serializes admission
(`max_ack_pending = 1`): one submission is in the count-decide-enqueue path at a time, so two
submissions cannot both observe the same free slot; because MaxAckPending is also editable
after creation, every admission re-proves the live pin and refuses on drift rather than
deciding under a serialization it no longer has; pool-worker execution concurrency is an
independent knob, already inside the count via `num_ack_pending`. A virtual endpoint's
registration REFUSES if any declared command is not journal-class (an ephemeral surface
cannot exist with no live instance). Acceptance and
enqueue span two streams with no atomic bridge, so the enqueue is **idempotent, keyed by the
acceptance identity, and reconciled against a decidable predicate**: the pool subject carries
the acceptance identity and the enqueue is a create (expected-last-sequence-for-subject 0),
so a duplicate enqueue loses its CAS harmlessly; because the pool owner acks only after the
committed terminal state (§13.5), an acceptance fact **with** a terminal result is settled
and never re-enqueued, and an acceptance fact with **no** terminal result and **no** live
pool entry (a FENCING absence: the probe is the leader-served `STREAM.MSG.GET` last-by-subject
read of the §13.9 work-pool reconciliation row, never a follower-servable Direct Get, because a stale
follower miss would re-arm settled work) is unambiguously never-enqueued-or-lost, the
only re-enqueueable state. A crash after the acceptance CAS but before the enqueue is
repaired by exactly that predicate; an enqueue without an acceptance fact cannot occur
because only the canonicalizer holds the pool-write grant and it enqueues only from its own
accepted decisions. The stored item bytes are the CANONICAL derivation of the acceptance —
the RFC-8785 canonical JSON of exactly `{ v: 1, id, fingerprint, sourceSeq, workExpiry,
caller, request }` (work identity + input only; never a lease, token, or decision metadata) —
so any two conforming writers (a first enqueue and a crash repair) produce BYTE-IDENTICAL
items, and the create's same-subject-same-bytes idempotency holds across them; a differing
body under the same acceptance identity is a mixup and refuses loud. An ephemeral
call to a virtual endpoint with no live instance is an honest `unavailable`; nothing
silently buffers it. An **activator** (holder of its activation capability) watches the pool
and starts an instance; single-writer per identity is fenced by instance-record CAS +
epoch. The exact consumer INFO the activator watches is a request/reply snapshot with no
broker wakeup, so watching is bounded polling with backoff to a finite maximum interval, and
an INFO failure is loud, never a silent skipped poll; the activator's broker authority is
exactly that INFO read plus its mediated, target-bound start seam (no pool consume/ack, no
stream read, no consumer create/update/delete). Passivation drains, updates status, exits;
durable reminders ride the timer plane.
Supervision is restart-intensity escalation: more than `maxRestarts` (default 3) within
`restartWindow` (default 60s) escalates; the instance stops restarting, status records
`escalated`, the lifecycle retires terminally (§13.1), and the failure is loud. The restart
history is DURABLE on the instance's own status record, SUPERVISOR-OWNED (the status writer
carries it forward through every ordinary instance-side write, so a successor's `ready`
convergence can neither reset nor forge it), and each note is a revision-pinned CAS: a
supervisor restart cannot amnesty the count and two concurrent notes cannot merge-lose a
restart. Each history entry is bound to the DYING PROCESS EPOCH (a real restart advances the
epoch), so a replayed or duplicated notification of one restart is an idempotent no-op, never
a double count; and a supervision clock behind the newest recorded restart REFUSES rather
than silently truncating history. `escalated` is IRREVERSIBLE at the status writer (no later
write, any epoch, replaces it), refuses further notes, and is excluded from every liveness
derivation (a frozen scatter expected set never contains an escalated instance). The
escalation commits before the lifecycle retirement runs; the retire seam MUST be idempotent,
a retirement failure leaves the escalation standing, and a reconciler retries retirement on
already-escalated rows until it completes, recording completion durably (nothing
un-escalates).

**Interactive session**, a one-use, holder-bound, bidirectional byte stream to a managed target
(the `attach` reference case). Establishment is a two-step, collapsible exchange: the serving endpoint
mints a signed **session grant** bound to `(holder triple, target (owner, actor, lifecycleUid),
serving instanceId + epoch, expiry)` and returns it as the establishment answer, **never a transport
URL and never logged**; the holder **redeems** it by opening the session, which consumes it (create-only
CAS on the durable `session.<sessionId>` ledger row, §13.12; a second redeem is `conflict`). The grant
is non-bearer: redemption is **presenter-equality** bound to `holder` (§13.10), so a leaked grant confers
nothing. Authorization is the target command's own (`owner`/`any` + name authority, §13.9); a session is
never a path around the despawn/attach authorization.

The byte stream rides two CORE-ONLY rails, `eps.<endpoint>.<sessionId>.<epoch>.<in|out>` (§13.9), never
stream-captured: the holder publishes `in` and subscribes `out`, the serving endpoint the reverse; the
holder's grant covers exactly its own session's two subjects. **Framing** (the terminal-session profile):
application bytes are `{ k: "data", b: <standard base64> }`; control is structured JSON, `{ k: "ready" }`,
`{ k: "resize", cols, rows }` (both positive integers), `{ k: "end", reason }`, `{ k: "drop", bytes }`.
Ordering is per direction by publisher sequence. Flow is a bounded in-flight window per direction; output
the window cannot take is **dropped, counted, and surfaced** as a `drop` frame before the resumed stream,
never silently lost. On the holder's `ready` the serving side replays a byte-exact reconstruction of the
target's current screen, then streams live output in order. A degenerate or unparseable caller frame is
dropped, never a session teardown.

**Termination is honest and distinct**: every teardown surfaces an `end` frame naming a bounded reason,
`process-exit` (the target's process exited on its own, even when its lifecycle then retires), `closed`
(a party closed), `expired` (the session TTL elapsed), `target-despawn` (the target lifecycle was stopped
or retired for any other cause), `manager-restart` (the serving incarnation advanced its epoch). The
session binds the target's `(principal, lifecycleUid)` and the serving epoch (§13.1): a successor
incarnation (advanced epoch) refuses old-epoch grants, and a same-name successor is a distinct session.

### 13.7 Contracts and discovery

Manager revision 60 adds optional `resumeVersion: 3` to `prepare-preservation`. A coordinator
sends it only when its fetched input contract accepts it. A Manager requires this declaration
before it prepares a cut with more than 50 seats. Such cuts carry a `cotal-manager-resume/v3`
inventory and a version 2 local resume descriptor. Smaller cuts keep their existing format.
Manager `status` may include `slotLimit` for an unfiltered caller: the startup `maxAgents`, an
`aboveLimit` boolean, and an optional `warning` about the saved setting. The limit governs new
spawns, not activation of retained seats.

**Clusters.** An endpoint's surface is a set of composable **capability clusters**, each
`{ urn, revision, attributes[], commands[], events[] }`:

- `urn`, reverse-DNS cluster type URN (`ai.cotal.lifecycle`, `com.acme.deploy`).
- `attributes`, readable/watchable state; each declares a name, value schema, and record
  derivation (which record key carries it). Attribute reads/subscribes ride the record
  contract, never ephemeral replies.
- `commands`, each declares name, input/output schemas, `class`, `targeted` (and if so which
  authz modes it admits), its **capability requirement** (the named capability minting maps to
  subjects, §13.9), its `effect` (below), and optional traits. A command served on the principal
  route instead declares `authorities`, the authority words it admits there (§13.21); a command
  with that field is never served on a service route, and one without it is never served on the
  principal route.
  Each `journal`-class command **MUST** declare **`admissionCeiling`** =
  `{ maxBytes, maxDepth, maxItems }`, the bounds its canonicalizer refuses beyond (§13.4
  item 3). The ceiling is **declared, never compiled in**, because it decides what a
  submission durably *becomes*: two implementations that agree on the wire and disagree on a
  constant would write different permanent decisions for identical bytes.
- `events`, name + payload schema; events ride the journal contract on the event plane
  (`epe….ev.<cluster>.<event>`), read-contained by event-topic grants.

**Manager presence reads.** The reference manager's `ps` and `inspect` rows may carry
`presenceIdentityVerified` and `presenceObservedAt`. A true identity flag means the
name-matched roster card also matched the managed seat's principal and lifecycle UID.
The timestamp is the manager's snapshot time and appears only when its presence view
is current and identity is verified; it is not a heartbeat from the seat. A client
requires both a current `meshView` and a true identity flag before presenting the
row's roster status or `activeAt` as this lifecycle's observation. A false or absent
flag is not proof that the seat is absent, and older managers may omit both fields.

**Manager persona removal.** The reference manager's typed surface includes an untargeted
`remove-persona` write under the same `manager.persona` capability as `define-persona`. Its input is
`{ name }`, where `name` is a safe machine-local catalog filename stem. It MUST accept a stem whose
length is no longer valid for a spawn identity, so a client can remove an obsolete definition. It
removes only the definition and MUST NOT stop a running lifecycle created from it. An unknown name
MUST be refused as `not-found`; it is not an idempotent success. The response is `{ name }`.

**Manager connector event-plane facts.** Every row in the reference manager's
`status.connectors` array carries required `eventPlane: boolean`. True means the connector declares
the event channel it publishes; false means it does not. The fact MUST be present on rows built from
declared extension inventory before the package is imported. A missing declaration MUST NOT be read
as true. A client that knows the space requires events can therefore refuse a connector with
`eventPlane: false` before spawn. The launch path's existing policy refusal remains authoritative.

**Manager connector prompt facts.** Every row in the reference manager's `status.connectors` array
also carries required `prompts: boolean`. True means the connector declares that a session it
launches serves its harness's prompts on the `agent` endpoint (§13.22). A session serves that
endpoint on every mesh mode (§13.21), so the row is the same on each. The fact MUST be present on rows built from declared extension inventory, and a missing
declaration MUST be read as false. It is a launch capability: it does not say that a given session's
endpoint will open. A reader learns that from the session's presence (§6) and from a call.

**Manager opt-in launch fields.** The reference manager's `spawn` input takes two optional booleans.
`askPermissions` launches the harness in its mode that asks before it uses a tool, so its permission
prompts reach the session's `agent` endpoint (§13.22) where the session serves one. `reasoningEvents`
publishes the model's reasoning as `REASONING_*` events on the session's event plane. Both default
off: nothing turns them on but the caller, and a launch without them MUST be built and recorded as if
the fields did not exist. A connector declares each one it honours. The manager MUST refuse a launch
that sets a field to true on a connector that does not declare it, before any provisioning, naming the
connector and the field, and MUST refuse `reasoningEvents` on a launch without the event plane. A
runtime that starts seats outside the manager's host MUST refuse either field. The manager keeps a
field it accepted with the seat, so a restart or resume of the seat launches it the same way. Every
row of `status.connectors` carries required `askPermissions: boolean` and `reasoningEvents: boolean`,
the connector's declarations on any mesh, so a caller passes a field only where the row reports true.
A row built from declared extension inventory carries them too, and a missing declaration MUST be
read as false.

**Manager inline persona.** The reference manager's `spawn` input takes an optional closed `persona`
record: `prompt` (required, the persona body), `role`, `model`, `variant`, `description`,
`subscribe`, `allowSubscribe`, `allowPublish`, `capabilities`, `endpoints` and `save`. The top-level
`prompt` stays the first-turn kickoff. With `persona`, `name` is the helper's name, numbered on a collision
as a persona identity is, and the request MUST NOT carry `config` or `identity`. The manager MUST
read the record as it reads a catalog file: the same validation, the same rule that a record naming
no channel field takes the caller's default while one that names `[]` takes none, the same
delegation bound (§13.15), and a top-level override still wins. The body is literal text, so a body
that starts with `---` names no field. The manager writes the record to a private snapshot keyed by
the seat's lifecycle uid after the grant and before the launch, and the seat launches from it. An
in-place restart MUST refuse a snapshot that changed after the launch, and the snapshot is removed
when the lifecycle retires. A static manager whose removal fails keeps the name held and retries it
with the retirement; an open or user-auth manager logs the failure and leaves the file. A spawn
that names a snapshot as its persona file MUST be refused. With
`save: true` the manager also writes a create-only catalog copy under the requested name. The copy
holds the grant that was checked (every channel field named, `[]` included, the capabilities and the
endpoint commands), never the helper's own event channel, plus role, model, variant, description and body. Its owner is
the one `define-persona` would record for the spawner, and for a run's spawn the run's starter, whose
catalog reads then find it. A name the catalog already holds is refused before anything starts, and a
refused grant leaves neither file. A copy that loses a create race after that check fails the spawn,
and its grant is rolled back. The `spawn` input also takes `runId`, which a workflow run's driver
sends on each spawn so that a static manager that does not host the run can bound the helper by the
run's admission (§14.8).
`define-persona` also takes `capabilities`. The manager MUST refuse, before it writes, a capability
the persona would carry that the definer does not hold under the same delegation bound (§13.15). That
includes a saved list a redefine keeps by omitting the field. The check and the write MUST see the
same catalog entry. A spawn of the persona is bounded again against its spawner. Revision 45 of the manager cluster adds both fields; both inputs
are closed, so a revision-44 contract rejects either.
`define-persona` MUST apply the delegation bound to the effective read and publish grants as well,
including inherited lists and lists taken from prompt frontmatter. A manager without access to the
user-auth ledger MUST refuse a nonempty read or publish grant. A wire definition MUST NOT retain
`launchOptions` from either the prompt or an existing catalog file. This does not restrict options in
an operator's local persona file or in a spawn request.
An ownership refusal of `define-persona` MUST carry `permission-denied` with outcome
`not-executed`. The reference manager includes an `ai.cotal.persona-ownership-refused` error detail with
`operatorOwned: boolean`, so a client can explain the refusal without copying persona content.
`endpoints`, on the inline record, on `define-persona` and in a catalog file, is a list of closed
`{ endpoint, commands, instanceId? }` entries naming the endpoint commands the helper is handed. The
manager MUST refuse, whatever the caller's standing, a single-label endpoint (§13.2), a reserved
command (`describe`, `cancel`), a command that is not a command token, an empty `commands` list and
any other key. Entries with the same endpoint and instance merge, so the order of the list does not
change what it grants. Each command lowers to one untargeted, unjournaled caller capability (§13.9):
on the endpoint's class rail, or with `instanceId` on that instance's rail alone, never the class
rail. An entry with `instanceId` also lowers to that instance's `describe`, which a call that names
the instance resolves through and the class baseline does not cover. The delegation bound measures
every lowered capability (§13.15), the helper's mint grants it, and a renewal grants it again.
`define-persona` checks `endpoints` against the definer as it checks `capabilities`, a kept list
included. A user-auth manager MUST refuse a spawn or definition that names `endpoints`, `[]`
included, because endpoint access there comes from the service owner's caller grants (§13.15).
Revision 47 of the manager cluster adds `endpoints` to both inputs; both are closed, so a
revision-46 contract rejects it.

**Effect.** A command declaration carries `effect`, one of `read` or `write`.

**Reachability.** `effect` is reachable only under `protocol.v: 2` (*Version*, below). A responder
whose descriptor is pinned to `v: 1` cannot declare the field on the command surface a caller
resolves against, and nothing in such a deployment consumes it, so the `v: 1` rule below is the
whole of what governs.

Note what the pin does NOT do. A descriptor MAY inline the registered cluster artifact verbatim
(*Descriptor and describe*, §13.7), and an artifact is not filtered against the parsed command
surface, so a key named `effect` inside one can appear on the wire under a `v: 1` descriptor. Its
presence there is not a declaration and MUST NOT be read as one. Repeat-safety information exists
only at `protocol.v: 2`, and a caller that recovers it from raw artifact bytes under a `v: 1`
descriptor has reinstated exactly the retry this section exists to stop, while believing it read a
declaration. A reference implementation that has not moved to
`2` therefore carries its repeat-safety knowledge somewhere off the wire, as a static allowlist of
the commands it knows to be safe to repeat. Such an allowlist stands in for this field for exactly
as long as no `v: 2` descriptor can exist, and it is superseded by the declaration the moment one
can: allowlist-says-safe and author-declares-`write` are answers to the same question, and two
answers to one question is one answer too many.

`read` asserts that executing the command again **changes nothing the command is trying to
change**: the state after two executions is the state after one, and any difference between their
results is only the freshness a caller would see by asking twice. The state in question is not
only the endpoint's own — a command whose intended effect lands somewhere else is still a `write`.
`evictPrincipal` on the delivery endpoint is the case that fixes the boundary: it drops live
broker connections and leaves the endpoint's own records untouched, and it is a `write`, because
dropping those connections is the point of calling it.

Exactly one class of difference is excluded, and it is narrow: the incidental trace of having been
called. Request ids, spans, access logs, metrics, counters, and timing are observable and are not
what the command was for, so a command is not `write` merely because it can be seen to have been
called. The test is not "did anything change" — something always does — but **would a caller who
repeated this command be surprised by what the repeat did**. If the answer is no, it is `read`.

`write` asserts nothing and MUST be assumed unsafe to repeat.

A client MUST NOT automatically re-issue a command declared `write` after any outcome that does
not prove non-execution (§13.3), **whatever `id` the re-issue carries**. The exemption is not the
token but the CONVERGENCE: a re-issue is a resubmission, governed by §13.8 rather than by this
rule, only while the responder will converge it onto the recorded prior decision. A re-issue the
responder accepts as NEW WORK is a repeat, and this prohibition binds it however the `id` was
chosen.

That distinction is load-bearing because the two are not distinguishable by inspection. Same-`id`
convergence lasts only while the prior decision is retained (§13.8), and a caller cannot observe
retention from outside — so a client that reuses an `id` after the horizon has issued a repeat
while believing it issued a resubmission. Reusing the token is therefore not a substitute for the
proof this rule demands: absent an outcome that proves non-execution, a client that cannot
establish convergence MUST treat its re-issue as a repeat and MUST NOT make it automatically.

`effect` is a property of the command, not of its delivery class: `class` says how a request is
carried, `effect` says whether carrying it twice is safe, and the two are independent — an
`ephemeral` command may be either.

`effect` is declarative, and a declaration is a claim the endpoint author makes. It binds
clients, not the responder: nothing in this section relieves a handler of its own correctness,
and a `read` declaration over a mutating handler is a defect in the endpoint, not a licence.

**Version.** `effect` cannot be introduced additively. A client that does not implement it
ignores it and retries exactly as it did before, and no default value repairs that direction,
because the field's entire purpose is to STOP a retry an older client already performs. So it
rides the discovery protocol's version marker rather than the unknown-field rule (§7).

That marker is the one that already exists: `protocol.v` on the **service record spec and the
describe descriptor** (*Descriptor and describe*, below). It is deliberately not a new field on
the cluster document, which has no `protocol` of its own — adding one there would be subject to §7
and dropped unread by exactly the clients this cut has to stop, which is the failure it is meant
to prevent. An instance whose registered clusters declare `effect` MUST register and describe with
`protocol.v` of `2`, and every command in every cluster it serves MUST then carry `effect`. `v:1`
descriptors remain valid, carry no `effect`, and give a resolving caller no repeat-safety
information — it MUST treat every command served under one as `write`. There is therefore no
"omitted `effect`" case under a `v:2` descriptor, and no surface in which the field is present but
optional.

A client that does not implement this section MUST refuse to resolve a descriptor whose
`protocol.v` it does not implement, rather than ignore what it cannot honor. **That refusal is a
requirement this section CREATES, not one already met.** What protects an unamended client today
is a fence on the other side of the wire: `describe`'s pinned output schema fixes
`descriptor.protocol.v` to the constant `1`, so an unamended responder cannot publish a `v:2`
descriptor at all — its own reply fails output validation and surfaces as a responder bug. The
registry read path fails closed the same way, refusing a service record whose `protocol.v` is not
`1`. The resolving caller does neither: it reads the describe answer without validating it, and
the shape it reads does not carry `protocol`. So the version marker is enforced today by the
RESPONDER's contract and by the REGISTRY reader, and by nothing in the caller — which is safe only
for as long as no `v:2` descriptor can exist.

**Emission.** Moving to `protocol.v: 2` **is** a non-additive discovery change, so §11's
change-process rule for one governs it and is the authority on how it is rolled out; this section
adds only what is specific to `2` and states no cutover rule of its own.

Specific to `2`: a caller that resolves a descriptor whose `protocol.v` it does not implement MUST
fail the resolve (`unsupported-version`) and MUST NOT invoke against it — a descriptor it cannot
read is not a weaker descriptor, it is no descriptor, and treating it as `v:1` reinstates exactly
the repeat this section exists to stop. Implementing that refusal is what makes a caller count as
having adopted this section for the purposes of §11's rule, which is the condition a responder's
deployment must satisfy before any responder in it registers or describes at `2`.

Why the rule lives there and not here: the condition is a property of the whole deployment, and a
responder cannot evaluate it from where it stands — per §11 there is no in-band capability
negotiation and no request carries a caller version, so a responder cannot tell an amended caller
from an unamended one. A rule stated here would bind the one party unable to check it. §11 assigns
it instead to the deployment, which can.

An **endpoint type** is a conformance set of cluster URNs. `manager` and `delivery` are
ordinary conformance sets defined by the reference implementation; core knows only
"endpoint".

**Schemas.** Contract schemas are JSON Schema **2020-12**, validated by a real 2020-12
validator (the reference implementation pins `json-schema-library` for instances and uses `ajv`
for schema meta-validation), under this normative resource profile: a
schema is a **closed resource bundle**, either fully self-contained (local `$defs`/`#/…`
refs) or referencing other contract-store artifacts **by digest** only. `$id`/`$anchor`/
`$dynamicRef` resolve deterministically within the bundle; ambient HTTP/file/URI resolution
MUST NOT occur. Contract identity is the **closure digest** (above): the digest of the
manifest naming the complete resolved closure, not of the root document alone. Registration-time bounds (loud `contract-invalid`, distinct from
invocation-time `bad-request`): document ≤ 256 KiB, closure ≤ 1 MiB, nesting ≤ 32, ref chain
≤ 32, bounded pattern complexity, compile/validation time budgets, and a bounded compiled-schema cache (reference: 256-entry LRU) (§13.8).
Explicit repetition counts in schema patterns MUST NOT exceed 100,000.
Runtime validation at the serving boundary is mandatory: args before any effect, replies against the
output schema. Authoring tooling is free (the reference implementation authors in Zod); the
wire artifact and validation semantics are the JSON Schema documents themselves.
**Every command declares BOTH an input and an output schema**: a side with no payload
declares the **canonical void schema**, the artifact `{"type":"null"}`, whose RFC 8785
digest is therefore one fixed value, so both `op` digests exist for every command (§13.3)
and no shape in this section is conditional on a missing side. Validation against the void
schema means the side's payload is absent or `null`.

**Content addressing.** A contract artifact (cluster document, schema bundle member, trait
definition or attachment) is identified by the SHA-256 digest of its RFC 8785 canonical JSON
(strict RFC 8785 over I-JSON; the reference implementation pins `json-canonicalize`'s strict
path and gates on the RFC's published test vectors, including number-serialization and
surrogate edges). **Two digests, never conflated.** An **artifact digest** identifies ONE
document's bytes and is the value that keys its subject and every by-digest reference. A
**closure digest** identifies a whole resolved bundle, a cluster document or a schema
closure, and is the artifact digest of that bundle's **manifest**: the artifact
`{ v: 1, root: <artifact digest>, members: [<artifact digest>, …] }`, `members` being every
artifact transitively reachable through by-digest references from `root`, sorted
lexicographically and deduplicated. The manifest is itself an ordinary artifact on its own
digest subject, so a closure digest is an artifact digest, nothing dispatches on which kind
a digest is. Contract identity (§13.7 `contractDigest`, `clusterDigests[]`, and the
`op.inputDigest`/`outputDigest` a caller pins) is always a CLOSURE digest; a `$ref`-by-digest
inside a schema is always an ARTIFACT digest.

**Every `*Digest` field in this section is one scalar shape**, `sha256:<hex>`, lowercase
hex, and each names exactly one input, so no field's digest is implementation-defined:
`inputDigest`/`outputDigest`, `contractDigest`, `clusterDigests[]` = the CLOSURE digest of
the named bundle (above); a schema's by-digest `$ref` = an ARTIFACT digest;
`argsDigest`/`outcomeDigest`/`resultDigest` = over the strict RFC 8785 canonical JSON of
that value (absent iff the value is absent); `authDigest` = over the raw UTF-8 bytes of the
`auth` slot as carried (§13.3); `submissionDigest` = over the raw stored submission bytes
(§13.4). Integer fields on the wire (`sourceSeq`, `revision`, `epoch`, `ts`,
`deadlineMs`, `readinessDeadlineMs`) are non-negative integers ≤ 2^53 − 1, the I-JSON
interoperable range, so at most 16 decimal digits, which is what makes the §13.12
maximum-fact fixture a computable worst case rather than an estimate.

Artifacts live in the per-space **contract stream**: one artifact per
digest-keyed subject `cotal.<space>.epc.<digest-hex>` (§13.2), published as a single
message; possible because a document is bounded at 256 KiB (below) and the operator floor
asserts `max_payload` covers it (§13.12); a closure is fetched artifact-by-artifact through
its digest references, never as one blob. Reads are the subject-scoped last-by-subject
Direct Get on the exact digest subject, no consumer, no replay machinery, and nothing
body-selected (§13.9). Readers MUST verify fetched bytes against the digest and fail loud
on mismatch. Publication is mediated and create-only (§13.9): artifacts are immutable once
published. A single-message digest subject is readable subject-confined; a chunked object
store is not, because chunk replay needs a consumer whose delivery target is body-selected
(§13.9).

**Record kinds and key grammar.** Every record kind is registered: core kinds are defined
by this section (writer table, §13.9), and each kind's registry entry pins its **key
grammar** (the qualifier tokens between the kind token and the `.spec`/`.status` suffix),
its writer roles, and its mediation class; grants and merged watches are derived from that
grammar, so two implementations always agree on which key carries what. The core kinds'
key grammars, pinned here (each key then splits `.spec`/`.status` per §13.4, EXCEPT the
unsplit atomic keys the table marks: the `lifecycle` head, `govern`, `uid`, `oblig`,
`goalidx`, `goaleff`, `epname`, `epmig`, and `answer`):

| Kind | Key grammar |
| --- | --- |
| `svc` | `svc.<endpoint>.<instanceId>` |
| `signer` | `signer.<keyId>` |
| `handle` | `handle.<issuerKeyId>.<id>` |
| `contracts` | `contracts.<endpoint>` |
| `goal` | `goal.<endpoint>.<cOwner>.<cActor>.<cUid>.<goalId>` |
| `goalidx` | `goalidx.<endpoint>.<cOwner>.<cActor>.<cUid>.<goalId>` (atomic; an in-flight action's reconcile index, written create-only before the goal binds and deleted at its terminal, enumerated by a bounded boot-sweep authority so a superseded executor's orphaned goals settle; never caller-addressed). A deleted entry is not recorded again: a later record of the same goal is refused `failed-precondition`, since that goal settled or its acceptance was withdrawn. The reference local signer composition uses its ephemeral provisioner. The signerless remote-manager composition uses an authenticated host operation backed by a sealed, owner-filtered `goalidx.manager.<cOwner>.>` scan; no participant credential carries records consumer create or delete. Writer: the **goal-writer** principal (§13.9), which composes the commit principal with three additions, this index subtree among them, and NOT the bare commit principal, whose enumeration does not reach this kind. The two are separated because the index is created BEFORE the bind, so the principal that writes it is the one that also binds; a deployment that grants the index on the bare commit row has widened every commit principal to reach a key only the goal writer needs |
| `goaleff` | `goaleff.<endpoint>.<cOwner>.<cActor>.<cUid>.<goalId>.<gen>` (atomic; the at-most-one-launch election for one accepted action, written create-only by the effects executor that wins it and advanced by revision-CAS through its phases). `<gen>` is the accepted submission's **EPJ `sourceSeq`**, the sequence it was delivered at, carried verbatim into the acceptance fact; the only discriminator that exists at the EARLIEST coordinate, since `goalidx` is created before the bind and therefore before any decision fact exists, so a decision sequence cannot key it. The generation token is what keeps this kind out of the one-use-forever trap: a lawful later acceptance under the same `goalId` gets a different `<gen>` and a fresh key, never a permanent tombstone. Writer: the owning endpoint's **commit path** ONLY (§13.9), inherited by the goal-writer principal that composes it; the generic per-kind spec/status writer row does not reach it, because this kind is unsplit and has no `.spec`/`.status` to write. The value machine, including which actor may settle a row, is *The two coordination machines* below |
| `epname` | `epname.<endpoint>.<nameToken>` (atomic; the durable claim on one name, keyed by the NAME rather than by a caller triple, because the thing being made exclusive is the name and two callers must contend on one key). Writer: the owning endpoint's **commit path** ONLY (§13.9); unsplit, so create-only for the claim and revision-CAS for every state change. The state machine, its actor roles, and the claimant union are *The two coordination machines* below |
| `epmig` | `epmig.<endpoint>` (atomic; the endpoint's cutover manifest: the inventory a migration is performed against, and the durable record of the cutover runs performed against it, so a run generation is never reused by a later run). That run generation is **scoped to cutover and is key material nowhere else**: the `<gen>` token in the `goaleff` grammar is the accepted submission's EPJ `sourceSeq` and only that, the `goal`, `goalidx`, and `goal….result` grammars carry no generation token at all, and an implementation that keys any of them from this manifest has built an election two conforming peers can never meet inside. Writer: the owning endpoint's **commit path** ONLY (§13.9); unsplit, and its qualifier profile is `[qEndpoint]` alone, one manifest per endpoint, never one per caller or per run |
| `cp` | `cp.<endpoint>.<token>` |
| `lease` | `lease.<endpoint>.<pool>.<cOwner>.<cActor>.<cUid>.<id>` (the item's acceptance identity, §13.2) |
| `lifecycle` | `lifecycle.<owner>.<actor>.<lifecycleUid>` (the §13.1 mapping detail) |
| `lifecycle` head | `lifecycle.<owner>.<actor>`; the alias's **authoritative current mapping**, and the ONLY key `mappingRevision` (§13.3) counts: a **single unsplit key** (NOT `.spec`/`.status`-split; the mapping is one atomic record, and a handler's "fresh current mapping" read is one leader-consistent read of this key returning `{ mapping, revision }`, the revision being the STORE revision, never a value field), CAS-updated, NEVER-DELETED (the head discipline: no grant permits DEL/PURGE, true absence alone is virgin, a deletion marker refuses loudly as corruption). States `active \| retiring \| retired` (§13.1): the mapping is current ONLY at `active`; `retiring` is the op-bound containment phase, non-current and not replaceable; `retired` asserts the completed §13.1 barrier. Activation CASes it from none (create-only) or from a `retired` predecessor to a freshly reserved UID's mapping; two concurrent mints for one alias cannot both win the CAS; the terminal barrier CASes `active → retiring` at its bar and `retiring → retired` as its final head step. The per-UID `lifecycle.<owner>.<actor>.<lifecycleUid>` detail below is optional append-only audit, never the authority |
| `uid` | `uid.<lifecycleUid>`; the §13.1 **space-global UID reservation**: a **single unsplit key**, create-only, NEVER-DELETED, value = `{ owner, actor, mintedBy }` (the reserving authority and intended alias, audit only; the KEY is the reservation). A key exists for every UID ever reserved, including burned candidates; a DEL/PURGE marker is corruption |
| `policy` | `policy.<endpoint>.<digest-hex>`; the §13.6 **immutable admission-policy version**: a **single unsplit key** per policy version, create-only, NEVER-DELETED. `<digest-hex>` is the SHA-256 hex (64 chars) of the record's canonical value bytes, so the key is SELF-CERTIFYING: a reader re-digests the value it read and refuses a mismatch. Immutability is a TRUSTED-WRITER invariant (create-only CAS by the sole writer) BACKED by that read-time self-certification, not a broker subtraction (KV create/update/delete share the one subject, §13.9): a different-byte overwrite is refused on read, and the residual (a DEL or same-byte overwrite by a buggy/compromised writer destroying availability under history 1) fails admission closed rather than admitting a lost policy. `enforcedPolicyKey`/`pendingPolicyKey` on the govern head (§13.6) name keys of exactly this kind, which is what keeps BOTH the enforced and the pending policy readable through a mutation's whole drain window. Writer: the provisioner registration path ONLY (§13.9); a DEL/PURGE marker is corruption |
| `oblig` | `oblig.<targetUid>.<endpoint>.<cOwner>.<cActor>.<cUid>.<id>`; the §13.8 **target-indexed acceptance obligation**: a **single unsplit key** whose grammar IS the deterministic acceptance identity (target lifecycle UID first, so a retirement barrier enumerates `oblig.<targetUid>.>`), create-only winner, monotonic value states, NEVER-DELETED. An admission under policy with NO target lifecycle keys the row with the fixed sentinel target token `ep` (which the §13.1 UID token grammar can never produce, so no collision exists): `oblig.ep.<endpoint>.<cOwner>.<cActor>.<cUid>.<id>`: excluded from retirement drains (it binds no lifecycle) and included, like every targeted row, in the endpoint's policy drain via the endpoint-position filter `oblig.*.<endpoint>.>` (§13.6/§13.8) |
| `frontier` | `frontier.<lifecycleUid>`; the §13.1 **per-stream retirement frontiers**: a **single unsplit key** per retired lifecycle, create-only, NEVER-DELETED, value = `{ lifecycleUid, opId, streams }` where `streams` maps each lifecycle-bounded stream to its last sequence at retirement. Written by the terminal barrier AFTER the obligation drain, the drain's repair-principal fence, the pool cleaner, and the cleaner-credential revoke+evict, and BEFORE the gate/head terminals (§13.1 order), so a `retired` head implies its frontier exists. The cutoffs bound the predecessor's half-open interval `(activationFrontier, retirementFrontier]` (§8); they are never a successor's start (a successor captures its OWN activation frontier). Writer: the minting authority's retirement barrier ONLY; it records once, under its own operation (a foreign-op record refuses the barrier closed); a DEL/PURGE marker is corruption |
| `govern` | `govern.<endpoint>`; the endpoint's **governance head**: a **single unsplit key** (NOT `.spec`/`.status`-split), value = the endpoint's MONOTONIC binding map, command to governed URN set, the NORMATIVE **admission-policy selector** `{ enforcedPolicyKey, enforcedPolicyRevision, pendingPolicyKey?, pendingPolicyRevision? }` (§13.6: `enforcedPolicyKey` is the exact records key of the immutable `policy` record currently governing admission and `enforcedPolicyRevision` its store revision, so any implementer selects the endpoint-wide enforced policy WITHOUT per-instance guesswork; a mutation stages `pendingPolicy…` and promotes it into `enforcedPolicy…` only after the endpoint's obligation drain, so the selector alone decides which revision governs during the drain window), plus whatever internal serialization state the provisioner's registration CAS needs (that state is non-normative: a second implementer may linearize registration with a different slot shape and conform, provided every registration contends on this head under its frozen gate through spec publication, the policy selector fields carry the meaning above, and the external guarantees hold). One of those external guarantees is LIVENESS of the linearization itself, and it is normative however the slot is shaped: an in-flight registration that stops before its spec publication MUST NOT block the endpoint's registrations permanently. Whatever state a registration holds on this head, an implementation MUST be able to decide that state ABANDONED from durable facts rather than from a liveness probe, and a later registration MUST then be able to take it. The reference implementation decides it by comparing the held state's recorded gate generation against the holder's live issuance gate: a gate that has reopened past it proves the hold can never complete, since completion requires that same generation still frozen. An implementation that cannot make that determination MUST refuse rather than take the hold, because an in-flight registration and an abandoned one are otherwise indistinguishable, and taking a live one would put two registrations through the linearization point at once. Enforcing the governed-attachment no-strip/no-downgrade mandate (Traits, below) is a HISTORY-bearing, ENDPOINT-WIDE property: a fresh instance, a remove-then-re-add, or a concurrent registration must not launder a governed binding away, so this head is also the endpoint's **registration linearization point**. Writer: the provisioner registration path ONLY (§13.9); NEVER-DELETED, per the `lifecycle`-head discipline |

| `run` | `run.<endpoint>.<runId>`; a **workflow run's** last-value-wins state beside its append-only step journal (§14). `.spec`/`.status`-split, and the split is load-bearing: the spec is what the run IS, decided once at start and never rewritten (`{ v: 1, run, pins, createdAt }`, the resolved PIN SET of §14.3), the status is what it is DOING (`{ v: 1, observedSpecRevision, state, holder, epoch, fencingToken, journalHigh, at, failure? }`), so a lease renewal can never rewrite the pins. A `failed` status MAY carry `failure: { code?, message }`, the error the program failed with: its `L` code when it has one, and its message, at most 4000 characters. No other state carries it, and a reader MUST NOT require it, because a status written before it existed has none. `<runId>` is an id token minted by the DRIVER, never caller-supplied and **never reused**: a run is never re-run under its own id (that is a fork, and a fork takes a new id), so a deleted `run` key staying closed is correct and no generation token is owed. A fork's child is a new run under a new id and this revision records no lineage on it (§14.3); a later revision that adds a parent field puts it on the SPEC half and never the status half, because parentage is decided at creation and a status-half lineage could name a different parent after a takeover. Writer: the run driver's commit path ONLY (§13.9) |
| `answer` | `answer.<endpoint>.<token>.<answerId>`; a checkpoint's ANSWER payload beside its one-use settle fact (§13.6, `answerId`/`settledAnswerId`): a **single unsplit key**, create-only, never updated and never deleted, value `{ v: 1, token, answerId, value?, artifact?, by, at, supersedes? }` (`supersedes` only on an amendment, §14.5). **Keyed per answer rather than per presenter because a workflow checkpoint's holder is the run driver and every resolver reaches the checkpoint through it, so every presenter is the same principal**: a presenter-keyed slot collapses to one, two racing resolvers overwrite it, and the settlement then selects whichever answer was written last rather than the one that won. `<answerId>` is derived from the answer's own content (§14.5), so a retry after a crash reuses the original record; an amendment's is minted fresh per filing (§14.5). Writer: the run driver's commit path ONLY (§13.9) |
| `notice` | `notice.<endpoint>.<runId>.<addresseeId>.<noticeId>`; one bounded decision a workflow told one agent (`notify`, [`spec/cotal-lang.md`](spec/cotal-lang.md) §6.8), filed onto the run and rendered ahead of that agent's next turn, never a channel message. `.spec`/`.status`-split: the spec is the notice (`{ v: 1, run, step, addressee, fact, at }`) and is create-only, the status is its consumption (`{ v: 1, consumedAt, by, observedSpecRevision }`). **`<addresseeId>` is a digest of the agent's name and never the name, because an agent name is dotted and a dot is the key separator**: a raw name re-tokenizes the key into a key of another shape, and mangling it destroys the identity being keyed on; a reader holding the handle re-derives the same token (§14.5), so per-addressee enumeration stays one prefix scan. `<noticeId>` is derived from the step's request id and the addressee, so a `notify` re-run after a crash lands on the same records. Writer: the run driver's commit path ONLY (§13.9) |
| `migration` | `migration.<endpoint>.<runId>.<migrationId>`; one run's move onto edited source ([`spec/cotal-lang.md`](spec/cotal-lang.md) §11.2): what the divergence-and-orphan check found, which refusals a person overrode, and who they were. `.spec`/`.status`-split: the spec is the REPORT (`{ v: 1, run, fromHash?, toHash, at, consumedThrough, orphans[], overrides[], actor }`) and is create-only, the status is the APPLICATION (`{ v: 1, appliedAt, by, observedSpecRevision }`) and names the driver that advanced the run. Its own kind because it is neither half of the run record: a migration is append-only history with an actor on it, and a run can migrate more than once, so the status half would let the second erase the first and the spec half cannot be written twice. **`<migrationId>` is a digest of the report's own content and never a counter**, because a migration is decided by a dry walk a crash can force to be re-run, so the same decision must land on the same record rather than filing a second one, and a counter would need a second arbiter for a fact the content already determines (§14.5). **The application is create-only for the same reason the notice's consumption is**: two drivers racing to advance one run both find no status and both write, and the store decides which one moved it. Writer: the run driver's commit path ONLY (§13.9) |

Third-party kinds
register under reverse-DNS kind names.

**The two coordination machines.** `goaleff` and `epname` carry closed value machines. A row's
legal field set is fixed per phase or per state, and a writer that presents a field the phase does
not define, or omits one it does, is refused rather than accommodated: a single broad object with
everything optional cannot express that a field is present exactly when a launch is in flight, and
present-exactly-when is the only form in which those fields decide anything.

`goaleff` has four phases: `claimed`, `launching`, `launched`, `settled`. Every row carries `v: 1`,
the electing `executor` as an incarnation `{ instanceId, processEpoch }`, the `attemptId` nonce of
the attempt that won the election, and `ts`. `launching` and `launched` additionally carry `addr`,
the allocated address `{ nameToken, lifecycleUid }`; `settled` MAY carry it; `claimed` MUST NOT.
The legal edges are `claimed → launching`, `claimed → settled`, `launching → launched`,
`launching → settled`, and `launched → settled`. `settled` is terminal because no edge leaves it,
which is the terminality rule itself rather than a separate check that could come to disagree with
the table. The `executor` and `attemptId` do not move across an edge, and an allocated `addr` is
never rewritten to a different one.

Two actor roles take those edges. An **executor** may take any of them and MUST be the row's own
executor at the row's own `attemptId`: a re-read that finds a foreign incarnation or a foreign
nonce is a loss, never a licence to proceed. A **sweeper** acts for an executor it believes is gone
and MAY take only the edges into `settled`, because advancing a launch phase on a dead executor's
behalf is the split brain the election exists to prevent, and the resulting row is
indistinguishable from the executor having advanced it. An actor presenting neither role is
refused; an unrecognized role that falls through both checks is the most permissive possible answer
to the question of who is acting.

Every settle is gated on the goal's terminal fact **already existing**. Settling without one
publishes a row asserting that a goal finished when nothing durable records that it did, so the
terminal-first order is normative and the reverse order is never legal. A crash between the two is
a row left un-settled with its terminal present, which is recoverable; the reverse would not be.

`epname` has seven states: `claimed`, `launching`, `live`, `preserved`, `relaunching`, `draining`,
`released`. Every row carries `v: 1`, `ts`, `state`, and `claimant`, which is either `null` or one
of three kinds: an **action** claim `{ goalId, gen }`, a **direct** claim
`{ instanceId, processEpoch, opId }`, or an **incumbent** claim `{ backfillId }` recorded by a
cutover backfill. A launch in flight (`launching`, `relaunching`) additionally carries
`lifecycleUid`, `launchAttemptId`, and the `executor` incarnation; a name that is up (`live`,
`preserved`) carries `lifecycleUid` and `runtimeOwner`; `draining` carries `lifecycleUid`,
`runtimeOwner`, and `enteredAt`; `claimed` and `released` carry the base fields alone.

`runtimeOwner` is the incarnation that owns the handle table for the name, and it is **moved, never
derived**. It MOVES on the four launch-resolving edges, `launching → live`, `relaunching → live`,
`launching → draining`, and `relaunching → draining`: the row's full `executor` incarnation becomes
its `runtimeOwner` and `launchAttemptId` is cleared, recorded at the moment it becomes true. Both
fields of the incarnation move together, because an `instanceId` without its `processEpoch` names a
process rather than the run of it that holds the handle table. On the three edges that neither
create the row nor resolve a launch, `live → preserved`, `live → draining`, and
`preserved → draining`, it is CARRIED unchanged. The one creation edge that produces a `live` row,
the cutover backfill, INSTALLS it instead, read from the incumbent's own live gate row: a cutover
that cannot read one MUST record a casualty rather than backfill, because a `live` row whose owner
is unknown puts an unevaluable value into the durable record that every later release reads. Except
on that edge it is never reconstructed from any other row, because a supported deployment mode has no such row to read and a
predicate that cannot be evaluated on a supported path either refuses forever or falls back to
absence. An `instanceId` alone will not stand in: an identity is not an incarnation, and a
restarted process under the same identity holds an empty handle table, which is the absence of
knowledge rather than knowledge of absence.

Six actor roles take the `epname` edges. An **allocator** creates a claim (`→ claimed`, and
`released → claimed`, so a released name is claimable again and the row is never deleted). A
**claimant** drives its own launch (`claimed → launching → live`) and may abandon an unlaunched
claim (`claimed → released`). A **holder**, identified by the row's `lifecycleUid`, drives the
preserve cycle (`live → preserved → relaunching → live`). A **sweeper** may release an unlaunched
claim and may move `launching`, `live`, `preserved`, or `relaunching` into `draining`. A
**cutover** may establish a `live` incumbent directly, which is the backfill path. An **operator**
has exactly one edge, `draining → released`.

That last edge is operator-only by design rather than by omission. An ordinary release would
require an actor attesting that a runtime is gone, and no such actor can exist: an owner still
alive has no per-attempt handle to attest about, and a restarted one is a different incarnation.
The edge is therefore removed rather than weakened, and `draining` is a state an operator clears by
hand until a durable runtime-attempt token exists. Two consequences follow and are normative. A
goal reaching a `succeeded` terminal does **not** release the name it holds; and release is a
transition to `released`, never a delete, so the row survives to answer who held the name last.

**The actor roles above are entitlements inside the value machines, not wire principals, and which
principal may present each of them is unspecified: RAISED, NOT SETTLED.** The write grants on both
kinds are the commit path and the goal-writer principal that composes it (§13.9). No sweeper,
operator, allocator, or cutover principal is granted anywhere in this document, so this section
does not say whether a conforming sweep runs under the commit principal or under a principal a
deployment would have to add. An implementation MUST NOT read a role in these machines as
conferring a grant, and a deployment that needs a distinct sweep identity is outside what this
version specifies.

**Descriptor and describe.** Each instance registers a **service record** (kind `svc`, key
`svc.<endpoint>.<instanceId>`; the owner is determined by the name and recorded in the
value): spec = `{ endpoint, owner, endpointType?,
clusterDigests[], protocol: { v: 1 | 2 }, activation? }`, status = `{ epoch, state,
observedSpecRevision, … }` (writer table §13.9). The spec key's **store revision is the
instance's `registrationRevision`**, the value scatter freezes (§13.5): it advances only
when the mediated registration path writes the spec key, so an advance during a scatter is
exactly a re-registration. The `processEpoch` of the instance's issuance gate (§13.1) is 0 after
the first registration of its `instanceId`, and each later registration of it commits the previous
epoch plus one. A registration is the first when the gate's `registrationRevision` is still 0; a
deregistration leaves the gate unchanged, so the registration after it is a later one. Epoch 0 is
open and serving like any later epoch, and a consumer or sweeper MUST NOT treat it as absent or not
ready. `describe` is a reserved untargeted
ephemeral command every endpoint MUST serve, returning the descriptor with clusters inline or
by digest. **Authorization-scoped answers use a trusted authorization source only**: the
answer is intersected against a fresh view of the caller's authority obtained from the
deployment's authorization ledger/callout (§9/§10), keyed by the broker-authenticated caller
identity, never against payload- or slot-asserted scope, which is ignored. If the trusted
view is unavailable or stale beyond its declared freshness bound, describe fails closed
(`unavailable`) rather than answering from a weaker source; deployments MAY declare an
endpoint's descriptor public, in which case no view is consulted and the answer says so.
Descriptor visibility is never inferred from reachability of `describe` alone. A KV browse
index (record kind `contracts`) is an advisory convenience copy; `describe` is authoritative.

**Explicit user-auth Manager deregistration.** The governing auth service MAY serve
`POST /endpoint-deregister` with the closed body `{ idpToken, request }`, where `request` is
`{ v: 1, kind: "endpoint-deregister", space, endpoint: "manager", instanceId }` and the instance
id is a full native lifecycle token. It MUST verify the pinned IdP proof, derive the account's
owner itself and read the current interactive `cli` grant with `supervise`. It MUST require the
stored spec owner and manager gate's serving principal to belong to that account. A member MUST
NOT remove another account's registration. A trusted in-process host door MAY additionally
accept the governing space operator's authenticated authority, never a request-body owner claim
or a ledger `admin` scope. The same door can be used by a host's computer-removal operation.
Cross-space targets and environment-manager authority families MUST refuse.

An answering pinned describe MUST refuse removal. An unanswered describe permits removal only
when the broker affirmatively reports the exact instance rail empty. Probe failure, silence
without that evidence and an in-flight registration MUST refuse. The authority MUST pin its
authorization-read spec revision through the native status-before-spec revision-pinned deletion.
A moved registration is uncertain, never success. The issuance gate remains unchanged. There is
no expiry or automatic sweep, and no signing material or operation credential crosses to the client.
The response echoes the request coordinate and carries either `state: "removed"` with positive
`removedSpecRevision` and positive-or-null `removedStatusRevision`, `state: "refused"` with a
guard or authorization `condition`, or `state: "unknown"` with `condition: "superseded"` or
`"unavailable"`. Refused conditions are `instance-answered`, `instance-not-affirmed-gone`,
`liveness-unestablishable`, `not-registered`, `registration-in-flight`, `permission-denied` and
`unavailable`. A missing host operation MUST refuse without substituting static authority.

**Manager-service records.** A remote manager registration is one closed, opaque-instance family:
its `svc.manager.<instanceId>` spec/status pair, its instance-bound contract closure, and its
`epgate.manager.<instanceId>` / `epcred.manager.<instanceId>.<credentialId>` rows all name the
same server-authorized `{ owner, managerActor, lifecycleUid, instanceId }` tuple. The registration
mediator MUST reject any tuple mismatch, instance collision, contract substitution, or status/gate
operation from another principal or lifecycle. It may publish only the contract artifacts staged by
`prepare`; it may not use manager-service authority to publish a contract for any other endpoint.
Retiring the family retires the instance record and gate together; no stale stage, registration,
contract, status, or credential can activate a new lifecycle or another instance. `describe` and
status report the manager instance's serving/degraded state without treating discovery as
authorization (§13.9).

**Invocation binding.** The digests are not caller courtesy but a two-sided requirement
(§13.3): a caller MUST pin `op.inputDigest`/`op.outputDigest` on every command except
`describe` (the discovery bootstrap), and a serving member MUST reject their absence
(`contract-mismatch`) before any effect; an unpinned invocation cannot silently bypass the
describe→invoke binding, and MUST honor pinned digests or reject `contract-mismatch`. Rolling updates keep classes contract-homogeneous: an incompatible
generation registers a distinct routable identity (new endpoint name or explicit version
label) until homogeneous.

**Traits.** A trait attaches governed metadata to a cluster, command, attribute, or event.
A **trait definition** `{ urn, valueSchema (digest), selector, breakingChanges, authority }`
is content-addressed and signed: `ai.cotal.*` definitions by the space-operator authority;
third-party definitions by their defining owner's registered key. **Attachment authority is
distinct from definition authority**: every *required/governed* attachment (this revision governs
exactly `ai.cotal.guarded` and `ai.cotal.priced`) is separately signed by the definition's
named authority over `{ endpoint, command, contractDigest (the cluster document's complete
closure digest), traitUrn, value }`, so a self-published descriptor cannot strip, forge, or downgrade a governed
annotation; removal or downgrade is an authorized contract revision. Enforcement is
fail-closed at the pre-effect seam: missing, unverifiable, or stale governed attachments
refuse before effect. Non-governed traits are unsigned vocabulary.

**Compatibility.** Cluster evolution is BACKWARD by default: within a revision line, changes
MUST be additive and added fields MUST carry defaults; removal, rename, or semantic change
mints a new cluster URN version. A push-time JSON-native compatibility differ + review gate
enforce this in the reference workflow (repository tooling under `scripts/`, not shipped
client code). The discovery protocol itself is versioned under `protocol.v`, additively by
default: a bump is reserved for a change a client cannot safely ignore, and `effect` (§13.7) is
the one such change so far — a client that ignored it would keep performing exactly the retry the
field exists to stop, so it refuses the document instead.

### 13.8 Distributed guarantees

- **Idempotency scope.** Ephemeral idempotent commands by `id` (handler-local, within result
  retention); journaled submissions and actions by `id`/`goalId` + fingerprint within the
  declared horizon. Exactly-once is bounded honestly: delivery is at-least-once; Cotal
  guarantees idempotent submission/fact recording and fenced commits of Cotal-owned state; an
  external side effect is exactly-once only when the external API honors the propagated
  idempotency key or fencing token, else the contract documents at-least-once effects. A
  workflow step inside a `once` scope (`spec/cotal-lang.md` §7.8) is dispatched at most once per
  step key whatever the far side honors, a dispatch being one call of its handler under its request
  id that the handler does not refuse (the handler may retry inside that call): a resume that finds
  it begun and unsettled opens a hold under a token derived from its recorded request id instead of
  dispatching it again, trading the run's liveness for the bound.
- **Repeat versus resubmission.** **A command that is idempotent by `id` is NOT thereby `read`:
  safe to resubmit is not safe to repeat.** That is the rule neither mechanism states alone, and
  declaring such a command `read` licenses a fresh-`id` retry that duplicates the effect. The two
  properties are independent; a command may hold either, both, or neither.

  A **resubmission** is a re-send the responder CONVERGES onto the decision it already recorded; a
  **repeat** is a re-send it accepts as new work. Reusing the `id` is how a caller ASKS for
  convergence, and within the horizon below it is how convergence is keyed — but the `id` is the
  request, not the answer, and a re-send under a reused token that the responder accepts as new
  work is a repeat by this definition. `effect` (§13.7) governs repeats, whatever token they
  carry. `id` governs resubmissions — and what `id` alone is worth differs by rail:
  - **Ephemeral** — `id` is the whole key. A same-`id` resubmission within result retention is
    the same call; an idempotent command may dedup on it and consult nothing else.
  - **Journal** — `id` is necessary but NOT sufficient. It is one of the fields the fingerprint
    binds, so a same-`id` resubmission converges to the first outcome only if the rest of the
    fingerprint matches too. Same `id` with different args is neither a resubmission nor a fresh
    call: it is a loud `conflict` (§13.4), because the decision subject is already occupied by a
    fact with a different fingerprint. A caller that mutates arguments and reuses an `id`
    therefore gets an error rather than either behaviour it might have expected from the
    ephemeral rail.

  **Both rails are bounded by a horizon, and outside it neither rule applies.** A resubmission is
  a resubmission only while the prior decision is still retained — the idempotency horizon is
  realized by decision-fact retention on the journal rail and by result retention on the ephemeral
  rail, never by a clock (§13.4). Once the retained decision is gone, the `id` carries no history:
  a re-send under it is a fresh call that WILL execute, and the same `id` with different args is
  no longer a `conflict` but simply a new submission. The finite horizon is what makes the decision
  store finite, so this is a fact callers MUST hold rather than a hole to be closed — but the hole
  it WOULD open if `repeat` were defined by the token is closed at the definition above: a re-send
  the responder accepts as new work is a **repeat**, so a post-horizon same-`id` re-send of a
  `write` is exactly what §13.7 prohibits a client from making automatically. Reusing the token
  buys nothing outside the horizon, and a caller that cannot establish it is still inside one has
  not established that its re-send is safe.

  Neither word is "retry": callers retry under a reused `id` and under a fresh one and mean the
  same English word both times, which is the confusion this paragraph exists to remove. And the
  dangerous reading is a REASONABLE one, not a careless one — an operator who has correctly
  learned that a command is idempotent by `id` will retry it after a timeout, mint a fresh `id`
  because the old request is gone, and get a second effect. Nothing in this document told them
  those were different acts until now.
- **Fencing and mediated commits.** Every Cotal-owned authoritative transition flows through
  its mediated writer (§13.9) carrying `(fencingToken | lifecycleUid | epoch)` as applicable;
  the writer validates token currency, unexpired lease against its own clock, lifecycle
  currency, and epoch currency. Value-carried tokens + CAS stop conforming-but-stale writers;
  scoped credentials + mediation stop everything else. The threat boundary of any
  direct-owner write is explicitly downgraded (§13.9).
- **CAS conflict.** Any lost CAS is a loud `conflict`; the loser re-reads and re-decides.
- **Authority-head reservation/drain.** An authority head (the §13.1 lifecycle head; the
  §13.6 registered admission policy) and a durable acceptance/start fact live in different
  streams; no cross-stream CAS exists, and a revision carried inside a fact is provenance,
  never a fence. Any durable acceptance or start that creates work bound to a lifecycle,
  or admits work under a policy read, therefore contends with the head's movement on ONE
  durable serialization coordinate: the **target-indexed obligation row** (kind `oblig`,
  §13.7). In order: (1) BEFORE the EPF decision publish, the writer obtains the obligation
  through the **admission mediator**. The mediator owns the `oblig.` prefix (the
  canonicalizer holds no raw write on it), derives the coordinate from the
  broker-authenticated request subject (never from a body field), and IMMEDIATELY before
  the create performs the FENCING currency reads it will pin: for a target-bound
  admission a leader-served read of the target's lifecycle head, REFUSING unless the state
  is `active` (a `retiring` or `retired` target admits nothing); for a policy-admitted
  decision a leader-served read of the governance head (§13.6) that FIRST refuses if a
  `pendingPolicyKey` is present (the endpoint is inside its drain window; the drain-window
  admission pause is a normative step of THIS algorithm, not only a §13.6 property, so any
  conforming mediator refuses without needing to infer it) and only then follows
  `enforcedPolicyKey`, self-certifies it (§13.7), and pins its `enforcedPolicyRevision` as
  `policyRevision`. Refusing at the create-fence (not only at the post-create recheck) is
  also what bounds the row set: a request that could not create its row leaves no
  never-deleted `oblig` debt behind, so a long or crashed drain cannot accumulate an
  unbounded set of rejected rows. An admission with no target lifecycle keys the
  row under the fixed sentinel target token `ep` (§13.7). It then creates the row
  create-only at the deterministic acceptance-identity
  key `oblig.<targetUid>.<endpoint>.<cOwner>.<cActor>.<cUid>.<id>`. The KEY never contains
  `sourceSeq`, delivery attempt, mapping revision, or writer op id (a redelivery of the
  same logical acceptance MUST land on the SAME key); where a digest stands in for the
  tuple it is a versioned, collision-resistant digest of exactly that tuple, never
  delimiter-ambiguous concatenation. The VALUE pins the first winner under a CLOSED
  per-class schema: every row carries `{ state: provisional | accepted | rejected |
  terminal, decision: epf | self, opId }` plus the currency pins taken above
  (`mappingRevision` iff target-bound, `policyRevision` iff policy-admitted; at least one
  present); an `epf`-class row (a canonical acceptance) adds `{ fingerprint, sourceSeq,
  route }`; a `self`-class row (a guarded record commit, e.g. the restart-status CAS,
  §13.6) adds the COMPLETE commit intent `{ commitKey, commitBaseRevision, commitValue,
  commitDigest }`: the exact record key its accepted state authorizes, the store revision of
  that record the commit CASes FROM, the value it commits, and that value's digest.
  `commitValue` is a CLOSED discriminated union, so two implementations resolve and replay the
  SAME value: `{ enc: "b64u", bytes }` carries a JSON encoding of the committed value,
  base64url-encoded (RFC 4648 §5, no padding), or `{ enc: "ref", key }` names an
  IMMUTABLE, create-only records key (the §13.7 `policy` kind or another never-overwritten
  key) whose stored value IS the commit value; a mutable or absent `ref` target
  refuses at recovery, fail-closed. Never only a digest (a digest cannot reconstruct the
  value a crash recovery must re-write). `commitDigest` is the RFC-8785 CANONICAL content
  digest of the committed value, `sha256:<hex>` (the same `*Digest` scalar shape §13.7 uses
  everywhere; over the CANONICAL value, never a non-canonical storage stringify, so the
  landed/not-landed comparison is insensitive to how the store serializes the record). A
  crashed writer's commit is thus deterministically finishable from the row alone (below). The
  `decision` class is fixed by the TRUSTED operation kind, never caller-selectable. A
  create loser leader-reads the winner: the FULL pinned identity must match to join (an
  `epf`-class row on coordinate + fingerprint + route; a `self`-class row on the ENTIRE commit
  intent `commitKey` + `commitBaseRevision` + `commitDigest`, so two different desired values
  or base revisions never join under one `commitKey`); any
  mismatch is `conflict`, never a second obligation. (2) **Proof issuance is a post-create
  currency recheck, and admission is proof-gated**: after winning or joining the create,
  the mediator leader-reads the SAME coordinates AGAIN, and only if the target head is
  still `active` at the pinned `mappingRevision` AND (for a policy-admitted decision) the
  governance head STILL stages no `pendingPolicyKey` and the enforced policy is still at
  the pinned `policyRevision` does it return the opaque admission proof; otherwise it
  IMMEDIATELY settles its own provisional through the row's decision coordinate (below) and
  refuses. The recheck reads the SAME govern head the create-fence read, so a
  `pendingPolicy` staged in the window between the create and the recheck also fails
  proof issuance, not merely a moved `enforcedPolicyRevision`.
  No target-bound or policy-admitted EPF acceptance may publish, and no `self`-class
  guarded commit may run, without an unexpired proof issued under this rule. This is the
  structural half of the head fence: an obligation created in the window between a fresh
  `active` read and a head or policy movement exists durably, but its proof can never
  issue, so it can never admit; it is inert cleanup debt any later drain settles. (3) The
  EPF decision CAS runs as
  specified (§13.4), publishing with the WINNER's pinned acceptance identity and
  `sourceSeq`, whichever delivery is processing; a `self`-class writer instead advances
  its own row `provisional → accepted` (revision-pinned) and performs its guarded commit
  only while the row is `accepted`. (4) On acceptance the SAME key advances
  `provisional → accepted` and is retained until the accepted route is
  terminal and cleaned: the only enumerable record of accepted work is never
  erased at the moment it wins. States are monotonic (`provisional → accepted →
  terminal`, or `provisional → rejected`), the row is NEVER-DELETED, and a DEL/PURGE
  marker is corruption. The stored `opId` is not a bearer capability: a resuming writer
  re-authenticates as the same endpoint-scoped principal through the mediator and joins
  by acceptance identity + fingerprint; any opaque reservation token the mediator issues
  is target/endpoint/connection-bound, bounded-lived, and checked against the CURRENT
  obligation state; the durable obligation is the authority, never possession of its
  identifier. **The decision coordinate is per-class** and is where every unresolved row
  settles: an `epf`-class row settles through the EPF decision subject's create-only CAS
  (read the winner; if absent, create-only publish the terminal rejection so a delayed
  acceptance CAS loses; the mediator holds that rejection-publish authority and executes
  it for its own recheck refusals and on behalf of the drains, §13.9); a `self`-class row
  settles on ITSELF: while still `provisional`, the drain CASes `provisional → rejected`
  (the writer's `provisional → accepted` CAS and the drain's rejection contend on the ONE
  row, exactly one wins, and a delayed guarded commit finds its authority gone). An
  `accepted` `self`-class row is NOT stuck and does NOT block quiescence: because the row
  pins the complete commit intent `{ commitKey, commitBaseRevision, commitValue, commitDigest }`,
  either
  the writer's own resume OR a drain reconciler drives it `accepted → terminal`
  deterministically. Read the record at `commitKey`: if its value canonically digests to
  `commitDigest` the commit landed, CAS the row `accepted → terminal`; if it is still at
  `commitBaseRevision` the commit did not run, re-apply it by CASing the resolved
  `commitValue` (decode `b64u`, or leader-read the immutable `ref` key's value, verifying its
  canonical digest against `commitDigest` BEFORE writing) at
  `commitBaseRevision` then CAS the row terminal; if the
  record has moved PAST
  `commitBaseRevision` to a foreign value the intended commit can never land (the guarded
  CAS would lose), so CAS the row straight to `terminal` as superseded. Quiescence therefore
  means NO `provisional` and NO un-driven `accepted` `self`-class rows remain: an accepted
  commit is always completable from the row alone, never an unrecoverable orphan. **Reclamation is never
  clock-only**, and because the EPF writer need not be the retiring lifecycle (a
  cross-endpoint canonicalizer publishes decisions bound to a foreign target, and revoking
  the TARGET's credential family disarms nothing that writer holds), target-side
  revocation alone is NEVER the reclamation condition. An unresolved `provisional` is
  reclaimed only by: settling it through its decision coordinate; or revoking +
  verified-evicting the WRITER's own commit authority; or the target head being
  non-current AND the drain below having completed to quiescence under the create fence +
  proof gate. A timeout alone never frees a slot
  while the writer retains publish authority. **Drain to quiescence**: after the head
  CASes to `retiring` (§13.1), and equally when a policy mutation must enforce a new
  revision (§13.6, enumerating `oblig.*.<endpoint>.>`), the drain enumerates the prefix
  (`oblig.<targetUid>.>` for retirement), settles every
  unresolved row through its decision coordinate, completes accept-side reconciliation
  (enqueue/goal/terminal, §13.6) for accepted rows, then RE-ENUMERATES, and records its
  cleaner and frontier completion (or treats the new policy as enforced) only when an
  enumeration finds no unsettled row. A provisional whose pinned `mappingRevision` or
  `policyRevision` is no longer the live coordinate is settled as REJECTION, never treated
  as still open for acceptance. A row created after the final enumeration cannot admit
  (its proof can never issue, step 2) and is settled by any later enumeration;
  an acceptance published after the recorded cleanup frontier from a
  stale `active` read is non-conformant even if later effect resolution would reject it.
  Whether the obligation is released once the route is settled under ordinary policy
  movement (`release-after-accept`) or survives as cleanup debt the terminal barrier must
  observe (`promote-to-lifecycle-obligation`) is fixed by the TRUSTED operation kind,
  never caller-selectable. The admission-policy specialization additionally binds
  identity at the read: the confined policy reader's request subject pins the
  authenticated canonicalizer endpoint AND the requested policy endpoint, requires their
  equality, derives the reply rail from that authenticated subject, and returns
  `{ policy, revision }` with an opaque proof binding `{ space, endpoint, policy
  revision, obligation/op id }`; endpoint A can never obtain, or replay, endpoint B's
  admission proof.
- **Retry/backoff.** Only idempotent-at-scope operations are retried: exponential backoff,
  base 250 ms, factor 2, cap 15 s, full jitter, bounded by the caller deadline.
- **Deadlines.** Mandatory on call, scatter, claims, checkpoints, timers, sessions. Reference
  default call deadline 15 s; defaults are overridable, never removable.
- **Cancellation ordering.** First terminal fact at the mediated commit point wins.
- **Watch recovery.** Fell-behind ⇒ snapshot re-read then resume; bounded relist; no silent
  gap-skipping.
- **Ordering/partitioning.** Per-subject only; the subject is the partition key.
- **Retention floors.** Submissions ≥ recovery/redelivery lag (§13.12; native dedupe is not
  relied upon, §13.4); facts/tombstones ≥ idempotency horizon;
  results ≥ result retention; receipts ≥ receipt retention; timers ≥ max deadline + recovery
  margin. **Pool coupling:** every accepted pool item carries an **absolute work expiry**
  (`workExpiry`, set at acceptance in the AcceptanceFact, NOT a per-message age a
  reconciliation re-publish would reset; a re-enqueue re-publishes with the SAME `workExpiry`,
  and the item is dead once it passes, leased or not). The EPW stream's max age is ≥ the
  maximum `workExpiry` + recovery margin, and a pool item's decision and `wrk` terminal facts
  are retained ≥ that same bound, so a live (or crash-recovering) item can never outlive the
  facts that identify it as accepted or settled: a decision that expired under a still-live
  item would let a reused id collide with the old enqueue, and an expired `wrk` under a
  lost owner ack would make settled work unrecognizable on redelivery. A reused `id` becomes
  new work only after the old item's `workExpiry` AND its facts' retention have both passed.
  An endpoint MUST refuse to start against a store below its declared floors.
- **Backpressure and budgets.** Bounded consumer pending (default 1024), bounded
  virtual-endpoint pools and session windows, flow control on watches; overload is
  `resource-exhausted`. Schema compile/validate budgets (reference: 100 ms / 10 ms) and
  bounded regex; over budget is `contract-invalid`/`bad-request`.
- **Timers.** Broker message schedules at the 2.12 floor; same-subject replacement only (at
  the mediated `.armed` subject, §13.12); generation- and scheduler-origin-validated firing
  (stale or foreign-origin ⇒ no-op); durable reconciliation repairs
  status↔schedule divergence; replication and offline-assets downgrade fail loud at the
  broker floor gate.

### 13.9 Authority boundary

The credential is the coarse boundary; every subject in §13.2 is default-deny. Every
**statically expressible** authorization dimension is broker-enforced through the subject
grammar: caller identity + lifecycle, endpoint,
command, the target components each mode pins statically (§13.2: the full triple for `self`,
the caller's own, and for `handle`, redemption-pinned; the owner for
`owner`/`any`/`child`/`ledger`), serve identity, reply
**attribution**, and plane writer ownership.
Reply **addressing** is the one deliberate exception: it is capability-by-secret (the
per-request nonce, §13.2), not a broker grant, and it is sound precisely because serve
credentials cannot plain-subscribe the class rail (queue-qualified grants, §13.2), so nonces
are visible only to the instance the queue selected (plus every instance on a scatter, which
is scatter's definition). Target enforcement is stated per mode, never as a blanket claim:
`self` is broker-confined end to end including the lifecycle UID; `handle` is broker-confined
on the full redemption-pinned target triple, with the validator re-checking only mapping
currency; `owner`/`any` are broker-confined on the target owner and validator-primary on the
actor and UID currency; `child`/`ledger` are validator-primary within their distinct broker
rails. The **named dynamic relations** (static-mesh
own-child, fresh-ledger escalation, target-mapping currency, authorization epochs after
acceptance) are trusted-validator-primary by design, fail-closed, and operate only within
the broker ceiling. Handlers only narrow. **The process epoch fences only the five planes
whose subjects carry it** (reply, `epe`, `ept`, `eps`, `epr`). Request-ingress subjects and durable record
keys cannot carry it; the caller cannot know it, and a restart-stable key must not change,
so those two classes are fenced by the mechanism each admits: records by mediation (writer
table below), ingress by credential revocation with verified eviction (§13.1), never by
subject.

**Caller grants.** Minting maps each named capability to exact endpoint+command subjects:
publish on the request forms (class + instance) with the authz-mode/target pattern the
capability specifies, subscribe on the caller's own reply rail, publish on matching `epj`
submission subjects for journaled commands, and the exact record-key / event-topic subtrees
for attribute/event read capabilities (per-goal containment rides the caller triple in the
topic). The caller's lifecycle UID token is pinned in every granted subject, so a credential
is dead against its principal's next lifecycle by construction. Wildcards are bounded: `*` in
the command position only when the capability covers every command of the endpoint; `*` in
the endpoint position never, outside operator/admin profiles; `child`/`ledger` mode subjects
are never covered by an `owner`-mode wildcard. `describe` is granted by default for all
endpoints; a space MAY narrow it. Because the subject shape is verb-invariant (§13.2), one
publish row covers call and cast of a command. Minted credentials MUST stay within the
deployment's JWT size envelope, and the envelope is validated against a **normative
maximum-capability fixture**, not an adjective: the reference fixture is an agent holding
every baseline grant plus capabilities on 3 endpoints x 12 commands each, each targeted
command in both `self` and `owner` modes, plus journaled submissions and per-goal read
scopes for all of them. Minting MUST fail loud before emitting a credential that exceeds the
policy gate (reference: 16 KiB); the transport bound is the CONNECT control line
(`max_control_line`, §13.12) and the policy gate MUST be the tighter of the two. The mint
MUST also refuse, before any issuance record is written, a user JWT that it releases for the
CONNECT line whose byte size exceeds the control line minus the CONNECT envelope
(`MAX_MINTED_JWT_BYTES`), so a composition of individually valid grants can never produce a
credential the broker drops silently. A user JWT issued by auth callout rides the sealed
authorization response instead: the callout MUST refuse, with a signed denial, a response larger
than the smallest `max_payload` asserted for the cluster (§13.12) or than its own connection's
`max_payload`, whichever is smaller, and a minted response the broker refuses to carry MUST be
answered with that denial rather than left to the client's connect timeout. The §13.12 operator
assertion adds the maximum-capability fixture's sealed callout response to its `max_payload`
check. The fixture agent is an interactive ledger row, so it also carries the principal-route rows
of §13.21: two serve rows, one `owner` request row for `describe` and for each command the `agent`
cluster admits with `owner`, and one reply read. Its CONNECT-line member is the static `agent-caller` with the
same owner rows. The fixture
set additionally includes a **maximum-command serve credential** (a 12-command endpoint's
per-command rows, below); the §13.12 operator assertion uses the largest encoded CONNECT
line in the set.

The agent baseline includes the self-targeted manager command `run-answer`. Its grant is only the
`self` request form. The manager MUST authorize a baseline managed seat only when an open `ask` or
escalated checkpoint is named by a pending relay addressed to that exact caller incarnation, and
MUST refuse every other run or pause. A caller holding the explicit `run` capability may use the
same self-targeted form for ordinary run answers. The request never carries the answerer's name.
The amend form of `run-answer` (§14.5) addresses a settled pause instead, and the manager MUST
authorize it for a baseline managed seat only when the accepted answer it supersedes was recorded
under that seat's own name.

**Serve grants.** Serving is granted authority, dual to calling. On the **subscribe side**
an instance's credential binds its registered service name, stable instance id, and
**registered command set**, one queue-qualified subscribe row per registered command
(matrix below), never a bare `>` tail spanning commands the instance did not register. The
per-command enumeration is affordable precisely where the caller-side equivalent is not:
serve credentials are one per instance, a handful per space, with no capability-count
scaling pressure. The subscribe side deliberately does NOT bind the epoch; a caller cannot
name the serving epoch, so no request subject carries it and **ingress cannot be
epoch-fenced by subject**; the fence for a superseded subscriber is the §13.1 takeover
barrier (revoke + cluster-verified eviction), not a grant shape. On the **publish side** the
credential binds the epoch everywhere it is real: the epoch-pinned reply prefix, the
epoch-pinned `epe` event plane, its `ept` timer schedule requests, and its `epr`
record-write ingress. Session subjects are
deliberately absent from the standing serve grant: both sides of a session hold only
redemption-minted per-session credentials (§13.6); no standing EPS grant exists on either
side. The credential also carries the record keys the writer table assigns it and, where
the endpoint owns a work pool, the pool's consumer + ack grants (§13.5; matrix below).
Nothing else. Every "binds X" in this paragraph has a matrix row below that actually binds
X. Serve
credentials are re-minted on takeover (new epoch, §13.1 barrier); a superseded credential's
replies and commits are rejectable by epoch. The principal route (§13.21) is the one serving
authority outside a serve credential: an agent credential minted from a ledger row serves that
principal's own `agent` endpoint, under its own principal and lifecycle UID and nothing else. Core names require operator provisioning
authority; reverse-DNS names bind to their registered owner. The registry is discovery; the
serve grant is the authority: a foreign credential cannot subscribe a class rail, answer as
an instance, or enter a frozen scatter set.

**Remote manager-service grant.** The server-authored `manager-service` view is an
instance-scoped authority family, not a reusable host profile. Its generated grant is the exact
union of the one manager instance's serve rows, its one service registration/status mediator,
its staged contract-publication row, `epgate.manager.<instanceId>`, and
`epcred.manager.<instanceId>.<credentialId>`; no wildcard may span an instance, manager actor,
owner, endpoint, record kind, contract digest, or credential id. The trusted auth path alone owns
gate/ledger writes and all host signing. The manager service's descendant-provision request is
mediated by that host path and MUST re-derive the requested agent's owner from the authenticated
caller, require it to equal the manager-service owner, and fresh-validate the active grant before
minting any child material. It is never a raw provisioner, stream, KV, consumer, signer, or
cross-owner control grant. The registration and renewal operations are typed/idempotent as §13.6
requires, and their stage records remain inaccessible to every ordinary agent, observer, admin,
or managed-agent exchange.

**Platform control grant.** The `platform-control` view's generated grant is the remote
manager-service grant above with the platform owner token as owner: the union of the one assigned
instance's serve rows, its one service registration/status mediator, its staged
contract-publication row, `epgate.manager.<instanceId>`, and
`epcred.manager.<instanceId>.<credentialId>`, with no wildcard spanning an instance, manager actor,
owner, account, endpoint, record kind, contract digest, or credential id. Descendant provisioning
MUST re-derive the requested agent's owner from the authenticated caller and require it to equal
the platform owner token. Serve-time admin authorization answers `authorized: true` only for a
caller whose owner equals that token; a human `admin` scope never authorizes against it. It is
never a raw provisioner, stream, KV, consumer, signer, launch, or cross-owner control grant.

**Environment manager grants.** `environment-bootstrap` is a fixed, ephemeral caller
profile for the host-admitted bootstrap triple. It publishes only the literal instance
command rows `ep.inst.<authorityEndpoint>.<authorityInstanceId>.<command>.<cO>.<cA>.<cUid>.*`
for the closed set `describe`, `bootstrap` and `bootstrap-status`. `describe` is read-only
and supplies the current authority epoch; it issues no workload material. It subscribes
only to its native caller rail `ep.reply.*.*.*.<cO>.<cA>.<cUid>.*` and its own
connection-scoped inbox. The native reply filter includes the broker's reserved
no-responders sentinel and matches the standard client's subscription. It exposes no
other caller's replies; every accepted response still binds the request nonce, endpoint,
instance and current epoch. Endpoint and instance tokens use §13.2's native encoding. The
commands are ephemeral and untargeted; the nonce is the only wildcard request token.
The released stock bootstrap client embeds both complete command contract artifacts and
verifies their digests against the admitted file before sending. The stock path uses
native instance-pinned `describeEndpoint` to observe the authority epoch, verifies its
command declarations against the embedded contracts, then invokes native `epCall` with
that instance/epoch and the pre-effect bind. It neither fabricates `ResolvedService` nor
requests arbitrary contract artifacts. An authority restart permits a fresh read-only
describe followed by the same held bootstrap-status or bounded operation, never a new
creation or lifecycle. A changed contract pin refuses. No artifact-store, class or scatter
grant is needed. This profile grants no messaging, presence, JetStream API,
consumer, KV, manager, signer or other authority-endpoint access.

The admitted manager keeps five locally generated identities but uses fixed
`environment-manager-supervisor` and `environment-manager-executor` profiles in place of
`remote-manager` for those two duties. Neither holds publish, read, scan, consumer-create,
update, delete or purge authority on `cotal_auth_<space>`, nor direct service registration,
contract publication, governance or repair writes. The trusted host performs those bounded
effects through native barriers under the authenticated authority command. The existing serve and session-ledger profiles keep their own duties and MUST NOT gain
an authority-family write or auth-store scan through this addition. The goal-writer
identity uses fixed `environment-manager-goal-writer`: native goal/coordination rows for
this manager, but no auth-store `STREAM.MSG.GET` or consumer access. Its optional own-gate
fast-fail read is omitted; the native barrier revoke and verified connection eviction
remain the durable supersession fence. The stock manager skips installing the optional
goal-writer gate belt for this family; it MUST NOT open the auth bucket and tolerate a
denial. The accepted residual is a deposed incarnation's ability to initiate terminal
publishes from barrier start until its eviction is verified, the existing §13.1 class for
other endpoints on an auth mesh. Removing the belt MUST NOT add a fallback or permit
writes after verified barrier revocation/eviction.

The environment supervisor holds its exact
`$KV.cotal_manager_<space>.lease.<instanceId>` create/CAS row, manager-bucket
`STREAM.INFO` and leader `STREAM.MSG.GET` rows for lease binding/read, `$JS.API.INFO`,
its own presence write, existing presence-roster watch and flow control, manager-plane
liveness serve/reply rows and its own inbox. Those manager/presence bucket reads confer
no auth-store access. It holds no broad manager/profile grant. The environment executor holds only the fixed instance caller rows for `describe` and
`authority`, under `<cO>.<executorActor>.<managerUid>`, its native own-caller reply filter
and its own connection inbox. No command, endpoint, instance or caller wildcard is added. Any required
registration, gate, goal-index or credential-currency read is host-mediated, not a broad
stream read granted to the guest. This row is authority-request access, not an issuance or
ledger-write grant. The host binds it to the admitted account, environment, manager instance,
executor nkey, UID and expiry; it accepts no user-selected profile or command wildcard.
Like bootstrap, the stock executor binds the current epoch with instance-pinned native
describe and uses the embedded `authority` contract through `epCall`, never a fabricated
`ResolvedService` or a contract-store read. Standard reply attribution and pre-effect bind
checks remain mandatory.
The family still holds no account signer, provider API key or foreign instance authority.

The trusted host alone writes admission/reservation and credential-custody records and
performs issuance and external retirement through their existing native barriers. No guest
credential receives that private store's reads, writes, deletes, scans or consumer access.
Grant generation MUST use the ownership rows below. This amendment adds two fixed mediated
registration profiles and the narrowed goal-writer profile, rather than adding caller
rows to the shipped direct `remote-manager` grant.
Neither these profiles nor their authority caller rows may be issued through ordinary
human or platform-control registration. Tests MUST attempt raw broker writes and auth-store
scans with every guest credential, not merely pass them through trusted-path parsers.

**Manager status metadata.** The Manager `status` contract permits optional string fields
`host`, `machine` and `version`. The stock Manager emits its answering process's host name, its
machine id, and its own running `@cotal-ai/manager` package version, captured at module load.
The machine id is HMAC-SHA256 keyed by the host's OS machine identity (`/etc/machine-id` on Linux,
the hardware UUID on macOS, and on Windows the system ID Windows derives for the publisher) over
the ASCII string `cotal manager host`, written as 64 lowercase hex digits. A Manager MUST NOT
publish the OS identity itself. It omits `machine` when it cannot read that identity, as in a
container without `/etc/machine-id`, and a caller then never reads it as running on the caller's
own machine. Its
presence card carries the same value as `meta.machine` (§6). These fields are advisory only and
MUST NOT grant authority, select a route or determine placement. One use is allowed: a caller on
the same machine MAY compare `machine` with the value it derives itself to recognise a Manager
that runs there, for example to offer it as a default or to decide whether to start one. The
caller still names the instance it calls. It MUST NOT use `host` for this, because a host name
can change while a Manager runs, and it MUST treat a Manager that names no `machine` as running
elsewhere. Callers MUST use verified responder attribution for instance identity and accept
payloads that omit any of these fields without inferring a value from the broker, browser,
presence or service registry.

**Platform readiness read.** A platform composition learns whether its assigned control manager
instance is serving through the auth context's readiness read. The trusted auth process answers over
its own self-minted reader connection and hands out neither that connection nor its credential. The
reader's grant is the `describe` and `status` request rows on `ep.inst.manager.<instanceId>` for the
one assigned instance under the reader's own caller triple, the subject-scoped contract-store Direct
Get, its own reply rail, and its own `_INBOX_<connId>.>`. It holds no other command, instance, class
or scatter route, no other store read, no KV write, and no signer. The read observes the current
assignment on every call, refuses any other instance, and refuses an instance whose gate names
another principal. The reader renews as the other self-minted authority connections do: a
short-lived user JWT re-minted in process at a random point between 50% and 80% of its lifetime,
after which the connection reconnects onto it.

**The ownership matrix (normative).** Every profile × resource × transition is classified
**mediated** or **direct**, in an independently reviewed matrix from which grants are
generated (never the reverse). Each row names the writer PROFILE, the exact subject/API
namespace (including the queue qualifier where one applies; the grant grammar has a queue
dimension, §13.2), the operation, and the enforcement class; **read, consume, ack, and
delete authority are rows in the same table**, never prose that "follows" it. Every
credential and every audit probe is generated from these rows.

**Consumer-name grammar (normative).** Every consumer a row names has a pinned name grammar
(dash-form, §2; `<e>` is the endpoint-name token, `<uid>` the holder's lifecycleUid or
instanceId): `canonD = canon_<e>` (the canonicalizer durable), `poolD = pool_<e>_<pool>`
(the pool durable, **pre-created by the provisioner** with exact filter
`cotal.<space>.epw.<e>.<pool>.>`, the §8 item-3 pattern: the bare create form is
body-filter-selectable and is granted to NO ONE on control-surface streams), `timerD =
timerw_<space>` (the timer writer durable), `recwD-k = recw_<space>-<kind>` (one record
writer durable PER RECORD KIND, §13.9), `effD = eff_<e>` (the endpoint's ONE shared
effects durable; below), `goalD = goal_<uid>-<e>` (the caller's own goal-result durable).
Every composite name is **collision-free by construction**, and
each derivation states why: `pool_<e>_<pool>` parses uniquely from its LAST `_` because a
pool token contains no `_` (`[a-z0-9-]`) while `<e>` may (a dash separator would be
ambiguous, both tokens admit `-`); `dec_<uid>-<e>` parses from its FIRST `-` because
`<uid>` is `[a-z0-9]` and contains none, and `goal_<uid>-<e>` likewise; `eve_<uid>-<e>-<gid>-<n>`
carries TWO `-`-adjacent soft components (`<e>` and `<gid>`), so `<gid>` is constrained
SEPARATOR-FREE (`[a-z0-9]`, no `-` or `_`): then `<uid>` (leading, `-`-free), `<n>` (trailing
digits) and `<gid>` (separator-free) are each a single token off their edges, leaving `<e>` as
the only `-`-bearing component with an unambiguous extent (`eve_<uid>-a-b-c-0` can ONLY be
endpoint `a-b`/gid `c`, never endpoint `a`/gid `b-c`). `rec_<uid>-<gid>-<n>` has one soft
component `<gid>` bounded by `-`-free `<uid>` and digit `<n>`. Without the separator-free `<gid>`
the two grants above would collide on one durable name. A derivation that cannot state its
collision-freedom argument is non-conformant. Reader consumers use **mint-time-enumerated LITERAL names**, and every one
is **pre-created by the provisioner at capability mint as a PULL durable with its exact
filter; the holder receives BIND-ONLY grants** (INFO/MSG.NEXT/ACK, never CREATE or
DELETE): `decD = dec_<uid>-<e>` (one per journal capability), `goalD = goal_<uid>-<e>`
(one per action capability),
`eveD = eve_<uid>-<e>-<gid>-<n>` and `recD = rec_<uid>-<gid>-<n>` (one per granted subtree;
`<gid>` is the **grant id**, a short stable SEPARATOR-FREE (`[a-z0-9]`) id the provisioner
assigns per minted capability grant, so two independent capability mints for one lifecycle UID
never collide AND the `<e>`/`<gid>` boundary stays unambiguous, and `<n>` is
the subtree's zero-based index within THAT grant, sorted lexicographically at mint; the
deprovision key is `<uid>-<gid>`, so revoking one capability deletes exactly its own reader
durables and cannot reach a sibling capability's). Two reasons, both
load-bearing. A NATS wildcard replaces a
WHOLE dot-separated token and never matches inside one, so an embedded `*` in a name token
(e.g. `dec_<uid>-*`) is a literal character, not a glob; every name token in a grant is
fully literal.

**Mediated reads (normative).** No untrusted capability holder is granted **any** raw
JetStream read of a control-surface stream, not a consumer create, not a bind-only pull,
not a `DIRECT.GET`. Every JetStream read is request/reply where the server delivers stored
bytes to a **caller-chosen destination the broker does not confine to the caller's
`pub.allow`**: a push consumer's `deliver_subject`, a pull `MSG.NEXT` request's reply
subject, and a `DIRECT.GET` request's reply subject are all set in the request body, and the
server's internal client publishes there regardless of the requester's publish permissions.
A holder with only `MSG.NEXT` or
`DIRECT.GET` on its own filtered reader can therefore route stored bytes onto a victim's DM,
reply, or record subject, a confused deputy no filter tail, literal name, or pull-vs-push
choice prevents, because the destination is the vulnerable field, not the filter. Untrusted
callers instead read exactly as the §8 durable backstop already does, through a **trusted
read path**, never a self-bound consumer: a caller receives its decisions, goal results,
event catch-up, and record reads over its OWN confined rails, a live core subscription to a
subject inside its `sub.allow` (bytes land only on the caller's own subscription), or a
mediator that owns the reader consumer, re-authorizes each read against the caller's current
grants, and returns bytes over the caller's own attribution-pinned reply rail
(`ep.reply.…<caller triple>.<nonce>`: the mediator holds the publish grant, the caller the
read grant, and the nonce confines addressing, §13.2). The mediator IS a trusted
single-purpose principal (the delivery/read daemon, §8/Appendix B) that delivers only to the
re-authorized caller and never proxies to an arbitrary subject; raw
consumer/`DIRECT.GET`/`STREAM.MSG.GET`
authority stays with trusted single-purpose infra principals (canonicalizer, commit
principal, record writer, timer writer, the read mediator, the auth path) that deliver to
themselves. A registered endpoint MAY also mediate its own callers' goal-result reads through
its separate trusted commit/read connection. Each request MUST be authorized by the requesting
connection's broker-enforced command grant on its authenticated caller triple. User-auth revocation
has the same bearer-lifetime bound as other live endpoint commands; renewal requires a fresh
exchange and connect that re-authorize the caller. This read does not claim a per-request ledger
check. The endpoint and full caller triple MUST come from the broker-authenticated request
subject; caller input supplies only the goal id. The response MUST
use the derived attribution-pinned caller reply rail, never a caller-supplied destination. This
hosting choice grants no raw read to the endpoint's serve credential or to its callers. The
existing trusted reader's body-selected, space-wide leader-read residual MUST remain documented.
This contract fixes the boundary; untrusted callers never hold raw reads; reads are mediated onto
confined caller rails, and leaves the read-command wire shape (batching, cursors, flow control) to
the reference implementation.
**Subject convention:**
application subjects in rows are written relative and are prefixed `cotal.<space>.` on the
wire; **JetStream API tails (extended-create filter tails and `DIRECT.GET` subject
tails) are always spelled in FULL** (`cotal.<space>.…`/`$KV.…`/`$O.…`), because the API
subject embeds the stored subject verbatim and a relative tail matches nothing (the
streams capture `cotal.<space>.ep*.>`, §13.12).
The grep tests the matrix MUST pass: the only `CONSUMER.CREATE` grants below belong to
trusted provisioning/infra profiles and each carries a full literal filter tail; every
consumer-name token in a grant is a LITERAL (no embedded `*`); every filter or Direct-Get
tail is fully qualified; **no UNTRUSTED profile (agent/observer/admin) holds any
`CONSUMER.CREATE`/`MSG.NEXT`/`DIRECT.GET`/`STREAM.MSG.GET` on a control-surface resource** (an
audit MUST run this over Appendix B too, not only this matrix; the profile tables are
generated from these rows, so a generated grant that contradicts the matrix fails the build);
and the ONLY `STREAM.MSG.GET` (body-selected) grants that exist at all are the leader-served
reads of named TRUSTED single-purpose profiles, each granted to no other profile - every one
a FENCING read (read service, below) except where its row names it a CAS-PINNING read, a
leader-served currency read whose FENCE is the pinned CAS write it feeds (§13.1: a read is
never a fence): the auth path and the host-private tool-result snapshot reader on
`KV_cotal_auth_<space>`, the lifecycle mapping-reader and
the provisioner-registration principal on the `cotal_records_<space>` heads, the endpoint's
canonicalizer on `EPF_<space>`/`EPW_<space>`, the endpoint's commit principal on its own
`EPF_<space>` fact families AND on `KV_cotal_records_<space>` (its goal/checkpoint FENCING
spec-and-currency reads: the terminal-commit's spec read and the epoch/deadline reads the
read-service clause names), each record kind's spec/status writer principal on
`KV_cotal_records_<space>` (its fresh lifecycle-mapping `processEpoch` currency read, the
writer-table stale-writer fence; per §13.1 a mapping yields a current epoch ONLY at
`state: "active"`, and `retiring`/`retired` alike refuse the write), and the space's timer writer on
`KV_cotal_records_<space>` (its fresh generation/deadline check before arming, a FENCING
read) and on `EPT_<space>` (`$JS.API.STREAM.MSG.GET.EPT_<space>`, the armed-subject's own
last-by-subject sequence read: CAS-PINNING, the leader-served input to the arm's
`Nats-Expected-Last-Subject-Sequence` publish, whose broker CAS - not the read - is the
fence, the same §13.1 complementarity class as the FIRE handler's status CAS). The timer
FIRE handler holds no records `STREAM.MSG.GET`: its settlement is a revision-pinned status
CAS, so a stale read loses the CAS loudly (§13.1 complementarity), never mis-fires (the
matrix rows below). The body-selected form is not
subject-confinable by the broker, so each of these grants trades broker confinement for
profile trust; the trade is acceptable exactly because every holder IS a trusted
single-purpose principal for whom read-your-writes is a correctness requirement, not a
hazard (on the `allow_direct=false` buckets a leader-consistent get is precisely a
`STREAM.MSG.GET`). Every OTHER subject-scoped read is NON-fencing and uses the
last-by-subject `DIRECT.GET.<stream>.<subject>` form, which the broker confines by subject
tokens. (The pre-v0.4 messaging-surface CHKV/DLVKV reads in Appendix B are the v0.3 binding,
outside this matrix; their confused-deputy exposure is the §9 in-scope-for-v0.4 remediation.
The delivery profile's `STREAM.MSG.GET` on `TASK_<space>` for anycast request status (§8.1) is
also a messaging-surface read outside this matrix. It is a FENCING read held by that trusted
single-purpose profile and granted to no other: the request it returns at a seq, or its absence,
gates the take's CAS on `KV_cotal_anycast_<space>`. It reaches every request body in the space,
as Appendix B states.)

**Read service (fencing reads are leader-served).** A read is FENCING when its result, a
value, a revision, OR an authoritative ABSENCE, gates a subsequent CAS or authorizes an
effect; fencing is defined by USE, never by subject family. A CAS loser reading the winner,
a terminal-commit's spec read, and the work-pool re-enqueue predicate (accepted, with the
authoritative absence of BOTH a committed terminal and a live `EPW` entry, §13.6) are all
fencing: a stale follower read that misses a committed terminal while the `EPW` entry is
legitimately absent re-arms settled work. A fencing read MUST be leader-served, meaning one
of `STREAM.MSG.GET`, a get against a bucket with `allow_direct=false`, or delivery
serialized by the authoritative primary stream/consumer (an authoritative `MSG.NEXT`, e.g.
the accepted-fact effects row and the auth path's snapshot enumeration below), and it MUST
be served against the AUTHORITATIVE stream or bucket for its key, never a mirror, a sourced
stream, or a cross-space replica ("leader-served" means that authoritative primary; a
mirror's own leader can lag its source). `allow_direct=true` and Direct Get exist for
NON-fencing, subject-confined reads only; a client MUST NOT let a fencing read silently
ride Direct Get because the bucket allows it. This does not weaken §13.1's rule that a read
is never a fence: the fence itself stays a CAS or create-only write; leader service is what
keeps the read's result from silently falsifying the CAS or effect it feeds.

| Transition | Writer profile | Exact namespace (per space/endpoint) | Class |
| --- | --- | --- | --- |
| Native current-connection identity | one-shot `provisioner` | publish only `$SYS.REQ.USER.INFO`, subscribe its existing connection-scoped inbox. The configured NATS system account imports/maps this service to the requesting connection's own account and user; no arbitrary-account/user variant or system credential is granted. Clients compare the response's user/account and serving server with their pinned connection. Response permissions, expiry and metadata are not an issued ceiling, lifecycle or apply authority | native NATS read; own connection only |
| Request publish | capability holder (agent, per capability) | per §13.2 form: `ep.{one,all}.<endpoint>.<command>[.<mode>[.<target tokens per mode>]].<cO>.<cA>.<cUid>.*` and `ep.inst.<endpoint>.<instanceId>.<command>[.<mode>[.<target tokens per mode>]].<cO>.<cA>.<cUid>.*`, mode/target tokens literal per the minted capability (`handle`: the full redemption-pinned triple) | direct, untrusted input, broker-confined |
| Reply subscribe (caller) | capability holder | `ep.reply.*.*.*.<cO>.<cA>.<cUid>.*` (exact arity) | direct read; own rail only |
| Serve subscribe | the endpoint's serve credential | per registered command: `"ep.one.<endpoint>.<command>.> <endpoint>"` (queue-qualified ONLY), `ep.all.<endpoint>.<command>.>` plain, `ep.inst.<endpoint>.<instanceId>.<command>.>` exact (never a cross-command `>` | direct) name/instance/command-pinned; epoch deliberately absent (§13.1 barrier is the fence) |
| Reply publish | the endpoint's serve credential | `ep.reply.<endpoint>.<instanceId>.<epoch>.*.*.*.*` | direct; attribution-pinned; addressing by nonce |
| Versioned-rail request, reply, serve (§13.15) | as the four rows above | the same rows with `ep.v1` for `ep` and one more pinned token: the caller's `<generation>` literal in its request-publish and reply-subscribe rows (`ep.v1.reply.*.*.*.<cO>.<cA>.<cUid>.<generation>.*`), a spanned token in the serve credential's reply-publish row (`ep.v1.reply.<endpoint>.<instanceId>.<epoch>.*.*.*.*.*`) and its three serve-subscribe shapes per command | direct; broker-confined on the generation exactly as on the caller triple |
| Principal-route serve subscribe (§13.21) | an agent credential minted from a ledger row of either kind, or a static `agent` mint | `ep.prin.agent.<owner>.<actor>.<uid>.*.*.*.*.*.*.*`: its own principal and lifecycle UID, the runtime id spanned, no queue group | direct; principal- and lifecycle-pinned |
| Principal-route reply publish (§13.21) | the same credential | `ep.prin-reply.agent.<owner>.<actor>.<uid>.*.*.*.*.*` | direct; attributed to the principal and lifecycle, not the process; addressing by nonce |
| Principal-route `owner` request publish (§13.21) | an agent credential minted from an interactive ledger row, or a static `agent-caller` mint | per command the `agent` cluster admits with `owner`, and `describe`: `ep.prin.agent.<cO>.*.*.*.<command>.owner.<cO>.<cA>.<cUid>.*`, the head's owner pinned to the caller's own owner, never wildcarded | direct, untrusted input |
| Principal-route `grant` request publish (§13.21) | a grantee lifecycle a target's owner names in a grant (issuance is not defined in this revision) | per granted command: `ep.prin.agent.<tO>.<tA>.<tUid>.*.<command>.grant.<cO>.<cA>.<cUid>.*`, the target's principal and lifecycle literal | direct, untrusted input |
| Principal-route reply subscribe (§13.21) | every holder of a request row above | `ep.prin-reply.*.*.*.*.*.<cO>.<cA>.<cUid>.*` (exact arity) | direct read; own reply read only |
| Person seat control (§13.21) | a `manager-caller` view minted from an interactive ledger row | the instance-pinned request rows of `inspect` and `ps`, and per command of `despawn`, `attach`, `input` and `interrupt` the instance-pinned request row in mode `owner`, `tOwner` the caller's own owner, never wildcarded | direct, untrusted input; the Manager decides against its records |
| Person event read (§13.21) | an `agent` credential minted from an interactive ledger row | subscribe `chat.<cO>.*.events.<cO>.*`; publish `$JS.API.CONSUMER.CREATE.<CHAT>.<own chathist_>.<that subject>` | direct read; own owner only |
| Issuance (§13.15) | the `issuer` principal, minted by the party holding the space signer: one auth-service session per account, space and authority plane for its callout's user-auth issuance, renewed before expiry; one-shot per issuance window or lifecycle terminal otherwise | `$KV.cotal_issued_<space>.>` and `$KV.cotal_accepted_<space>.>` publish, `STREAM.INFO`/`STREAM.MSG.GET` on `KV_cotal_issued_<space>`, `STREAM.INFO` on `KV_cotal_accepted_<space>` (the bind-time shape check of both stores), its own ordered consumers on that store, and ONE leader-served `STREAM.MSG.GET` on `KV_cotal_auth_<space>` for source liveness; NO auth-store write, no rail row | mediated; create-only CAS on evidence, revision-CAS on the attempt row |
| Run admission (§14.8) | the `run-admitter` principal (one-shot, 60 s, minted per run by the hosting endpoint or the local operator) | exactly `$KV.cotal_admission_<space>.admission.v1.<endpoint>.<runId>` and `….revoked.v1.<endpoint>.<runId>` publish plus `STREAM.MSG.GET` on that store; nothing else | mediated; create-only |
| Resume transfer write (§8) | the `transfer-writer` principal (one-shot, 5 min, per `cotal spawn --resume --detach --on` call after the CLI hashes the transcript: minted by the operator holding the space signer, or on a user-auth space exchanged as the `transfer-writer` view, §10) | publish exactly `$O.cotal_xfer_<space>_<instanceId>.C.<hex>` and `$O.cotal_xfer_<space>_<instanceId>.M.<name>` (one object of one instance's bucket), plus `$JS.API.DIRECT.GET.OBJ_cotal_xfer_<space>_<instanceId>.` followed by each of those two subjects; no consumer, no stream API, no other object | direct; object-pinned |
| Resume transfer read (§8) | the `transfer-reader` principal (one-shot, 5 min, minted per `transcript-receive` or sweep by the receiving manager from the space signer, or issued to a remote manager by the host's `transferReader` authority operation for that manager's own instance) | `STREAM.CREATE`, `STREAM.INFO`, `STREAM.MSG.GET`, `STREAM.PURGE` and `CONSUMER.CREATE` on its own `OBJ_cotal_xfer_<space>_<instanceId>` only, publish `$O.cotal_xfer_<space>_<instanceId>.M.>` (the stock delete marker), `$JS.API.INFO`, and that stream's `$JS.FC.OBJ_cotal_xfer_<space>_<instanceId>.>` flow control; every other credential, seats, the spawn capability, the supervisor, the provisioner and other instances' readers included, holds nothing that names `OBJ_cotal_xfer_` or `$O.cotal_xfer_` | mediated; instance-pinned |
| Run admission read (§14.8) | the `run-mediator` and `run-operator` principals | `STREAM.MSG.GET` on `KV_cotal_admission_<space>` (leader-served; body-selected, stream-wide, the same residual as every records reader); the `run-driver` holds NO row on this store | mediated read; fail-closed |
| Journal submission append | capability holder | `epj.<endpoint>.<command>[.<mode>[.<target tokens per mode>]].<cO>.<cA>.<cUid>` | direct, explicitly untrusted input |
| Canonicalizer consume | the endpoint's canonicalizer principal (singleton, §13.4) | its durable on `EPJ_<space>`: `$JS.API.CONSUMER.CREATE.EPJ_<space>.<canonD>.cotal.<space>.epj.<endpoint>.>` (full-tail single filter), `$JS.API.CONSUMER.INFO.EPJ_<space>.<canonD>`, `$JS.API.CONSUMER.MSG.NEXT.EPJ_<space>.<canonD>`, plus `$JS.ACK.EPJ_<space>.<canonD>.>` (ack/term after durable decision only, and, for pool-admitted acceptances, after the enqueue, §13.4) | mediated |
| Canonical decisions + quarantine + goal-bind | the endpoint's canonicalizer principal | publish `epf.<endpoint>.dec.>`, `epf.<endpoint>.quar.>`, and `epf.<endpoint>.goal.*.*.*.*.bind` (the per-goal first-wins bind, §13.4, create-only CAS per subject; the `.bind` leaf is disjoint from the commit principal's `goal….result`/status writes, so no writer overlap) | mediated |
| Canonicalizer CAS-winner + terminal read | the endpoint's canonicalizer principal | leader-served `$JS.API.STREAM.MSG.GET.EPF_<space>` (body-selected `last_by_subj`; these reads are FENCING, read service above, so the follower-served `$JS.API.DIRECT.GET.EPF_<space>.…` form is NOT granted; the body-selected form is the broker-confinement-for-profile-trust trade above) over exactly its families: `epf.<endpoint>.dec.>` + `epf.<endpoint>.quar.>` (observes the winning fact on redelivery, §13.4) + `epf.<endpoint>.wrk.>` (READ-ONLY: the reconciliation predicate's terminal probe, §13.6; `wrk` writes stay with the commit principal, row below) + `epf.<endpoint>.goal.*.*.*.*.bind` (the goal-bind CAS winner: on a lost `.bind` create the canonicalizer reads the existing bind to decide same-fingerprint retry vs. `conflict`, §13.4) | mediated |
| Caller durable reads (decisions, goal results, receipts, event catch-up, record reads/watches) | the **read mediator** owns the reader consumers; a registered endpoint MAY mediate its own callers' goal results through its separate trusted commit/read connection; the **caller** holds only its own reply rail | **Mediated (normative above).** The caller holds NO consumer/`DIRECT.GET` grant on EPF/EPE/EPC/records. It issues a read command and receives its own caller-scoped facts (`dec`/`goal…result`/`receipt` under its triple, §13.2), event catch-up, and record snapshots over its attribution-pinned reply rail `ep.reply.…<cO>.<cA>.<cUid>.<nonce>`; the read mediator re-authorizes each read against the caller's current grants before delivering; registered-endpoint goal reads use the connection-grant authorization and bearer-lifetime bounds specified above. Live progress is the caller's own core subscription to granted `epe` subtrees within `sub.allow` (bytes land only on its own sub). Reader consumers (`decD`/`goalD`/`eveD`/`recD`) are owned and bound by the mediator, never the caller | mediated read; confined to the caller's own rails |
| Accepted-fact consume (effects) | every instance's serve credential, on the endpoint's ONE shared durable | **bind-only** on the provisioner-pre-created pull durable `effD = eff_<e>` (exact filter `cotal.<space>.epf.<endpoint>.dec.>`, `AckExplicit`): `$JS.API.CONSUMER.INFO.EPF_<space>.<effD>`, `$JS.API.CONSUMER.MSG.NEXT.EPF_<space>.<effD>`, `$JS.ACK.EPF_<space>.<effD>.>`; instances **pull-compete on the shared durable** so each accepted decision is delivered to exactly one live instance (at-least-once): a per-instance consumer over the class-wide decision subtree would be broadcast, and every instance would duplicate the external effect. Effects consume canonical facts, never raw submissions (§13.4); a rejected/quarantined decision is ack-skipped, and so is any acceptance whose `route` is a pool (§13.4, the pool's worker path executes it; effects MUST NOT). **Ack barrier:** an effecting instance MUST ack a `dec` message ONLY after its effect is durably recorded, for an action command the terminal `goal….result` fact; for a **non-action `route:"effects"` journal command** a generic per-request **effect fact** `epf.<endpoint>.eff.<cO>.<cA>.<cUid>.<id>` (create-only CAS, written by the effecting instance's commit path before ack; every `route:"effects"` acceptance has exactly this durable effect-complete marker), never before; an ack-before-effect would let a crash drop journal work the at-least-once contract promised. A crash before the ack redelivers the decision to another competing instance, which observes the existing terminal fact (idempotent) or effects it | direct read, endpoint-scoped, work-shared |
| Result/receipt/terminal/resume facts | the endpoint's commit principal | enumerated fact families, no subtraction and **never `dec.>`/`quar.>`** (canonicalizer-only): publish `epf.<endpoint>.goal.*.*.*.*.result` (the goal terminal result; the `.bind` leaf under `goal.>` is the canonicalizer's, row above), `epf.<endpoint>.eff.>` (per-request effect-complete fact for non-action `route:"effects"` commands, create-only CAS, §13.9 ack barrier), `epf.<endpoint>.receipt.>` (caller-scoped subjects, §13.2), `epf.<endpoint>.wrk.>` (per-item terminal, create-only CAS), `epf.<endpoint>.cp.>` (one-use resume CAS); read-back is FENCING (read service above: it gates create-only CAS emission and idempotent re-commit decisions), leader-served `$JS.API.STREAM.MSG.GET.EPF_<space>` (body-selected `last_by_subj` over exactly these five families; the follower-served per-family `DIRECT.GET` form is NOT granted) | mediated |
| Live event progress (caller) | capability holder (per read capability) | a caller-owned **core subscription** to the granted `epe` subtrees (fully-qualified `cotal.<space>.epe.…` in `sub.allow`, Appendix B), incl. per-goal `epe.<endpoint>.*.*.goal.<cO>.<cA>.<cUid>.>`; safe because a core sub delivers only to the caller's own subscription, never a caller-chosen subject; durable catch-up/replay is the mediated read above, not a self-bound consumer. A follower settles a goal from live progress only on a terminal whose subject names the instance and epoch that accepted it and the same goal as its body; any other terminal is at most a prompt to read the goal's recorded result | direct read; own subscription only |
| Claim / action / checkpoint commits | the owning endpoint's commit path | its own record keys (`goal`/`cp`/`lease`/`goaleff`/`epname`/`epmig` grammars, §13.7, per the writer table; the three coordination kinds are enumerated HERE because a shared registry profile does not confer a grant; a kind absent from this enumeration is default-denied however it is registered, and that default-deny binds every principal in this table, including the composed profile in the row below) + the enumerated commit fact families of the Result row above, never `dec.>`/`quar.>`; its goal/checkpoint FENCING reads (the terminal-commit's spec read, epoch/deadline currency) are leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_records_<space>` (read service above; the records bucket's Direct Get is NON-fencing only) | mediated (validates fencing, lease clock, lifecycle, epoch) |
| Goal-writer commits (journal-class actions) | the **goal-writer** principal: the commit principal of the row above, composed with three additions and nothing else | the composed profile is exactly (i) everything the commit row grants, inherited rather than restated, (ii) the per-goal first-wins bind leaf `epf.<endpoint>.goal.*.*.*.*.bind`, (iii) the reconcile index subtree `goalidx.<endpoint>.>` in the records bucket, key-pinned to this endpoint, and (iv) a currency read of its OWN issuance gate `epgate.<endpoint>.<instanceId>` before the first terminal-fact CAS, so a superseded writer declines to commit. That read carries the NAMED RESIDUAL this section requires of every bucket-blind read: the auth store is not Direct-Get enabled, so the read is a leader-served body-selected `STREAM.MSG.GET` that cannot be key-pinned to the single gate key, and the profile can therefore read any row of that bucket's gate and ledger METADATA, never bearer bytes. It is the same residual class the one-shot serve-executor profile carries, here on a standing connection, and it is a fast-fail belt rather than the fence; the durable fence is barrier revocation. `goalidx` is enumerated HERE and NOT on the commit row, because the index is written create-only BEFORE the goal binds, so the principal that writes it is the one that also binds; granting it on the bare commit row would widen every commit principal to a key only this profile needs. This profile holds NO records consumer create: the sweep that enumerates the index runs over the provisioner (row below), never over this standing connection, which is why an index write grant is not an index enumeration grant | mediated (as the commit row, plus the bind's create-only CAS per subject) |
| Contract-artifact publication | the contract publisher principal | publish `epc.<digest-hex>` (`epc.*`), create-only per subject (`Nats-Expected-Last-Subject-Sequence: 0`; a digest subject is written at most once); read-back via the reader row below | mediated, immutable once published |
| Contract-artifact read | trusted infra directly (`DIRECT.GET.EPC_<space>.cotal.<space>.epc.>`); untrusted callers via the read mediator | contract artifacts are content-addressed and public (verify-on-read is the tamper boundary, §13.7), so exposure is not the risk; the confused-deputy INJECTION is, so an untrusted caller's artifact fetch is mediated onto its own reply rail exactly like any other read; trusted infra fetches directly | mediated for callers / direct for infra |
| Record write ingress (`epr`) | the owning instance | publish `epr.<endpoint>.<instanceId>.<epoch>.<kind>.<qualifier...>`; the instance's ONLY path to `svc`/`goal`/`cp` status writes; the epoch token is pinned by the serve credential, so the record writer reads the writing epoch from the broker-authenticated subject, never from payload | direct; epoch-pinned ingress to the mediated writer |
| Record writer consume + `spec`/`status` writes | the kind's separately scoped spec/status writer principal (writer table); **one principal and one consumer PER KIND**, never a single writer draining every kind | consume: `$JS.API.CONSUMER.CREATE.EPR_<space>.<recwD-k>.cotal.<space>.epr.*.*.*.<kind>.>` (full-tail single filter on the `<kind>` token of §13.2's `epr` grammar; `recwD-k = recw_<space>-<kind>`) + `$JS.API.CONSUMER.INFO.EPR_<space>.<recwD-k>` + `$JS.API.CONSUMER.MSG.NEXT.EPR_<space>.<recwD-k>` + `$JS.ACK.EPR_<space>.<recwD-k>.>`; write: `$KV.cotal_records_<space>.<that kind's §13.7 key grammar>.{spec,status}`; its writer-table stale-writer fence (the FRESH lifecycle-mapping `processEpoch` currency read; current ONLY at `state: "active"`, §13.1, so a `retiring` or `retired` mapping refuses the write) is leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_records_<space>` (a FENCING read, read service above); the kind token in the ingress subject is what keeps the writer separation the writer table declares | mediated per kind below, no row left open |
| Reader/pool/effects consumer provisioning (one-shot, at capability mint / endpoint setup) | the provisioner | exact full-tail extended creates for every pre-created durable this matrix names: `$JS.API.CONSUMER.CREATE.EPW_<space>.<poolD>.cotal.<space>.epw.<e>.<pool>.>`, `$JS.API.CONSUMER.CREATE.EPF_<space>.<effD>.cotal.<space>.epf.<e>.dec.>`, `$JS.API.CONSUMER.CREATE.EPF_<space>.<decD>.cotal.<space>.epf.<e>.dec.<cO>.<cA>.<cUid>.>`, `$JS.API.CONSUMER.CREATE.EPF_<space>.<goalD>.cotal.<space>.epf.<e>.goal.<cO>.<cA>.<cUid>.>` (per action capability), `$JS.API.CONSUMER.CREATE.EPE_<space>.<eveD-n>.<granted full-tail subtree>`, `$JS.API.CONSUMER.CREATE.KV_cotal_records_<space>.<recD-n>.$KV.cotal_records_<space>.<granted subtree>` (the reader-config seam is an ALLOWLIST: the `<granted subtree>` kind token MUST be a registered caller-readable record kind, so it REFUSES every authority-control kind (`oblig` above all, plus `govern`/`policy`/`uid`/`frontier`) and every unregistered kind, and for a dual-token kind whose atomic head is authority (`lifecycle`, head `lifecycle.<owner>.<actor>`) it admits only a filter strictly deeper than the head, never one that can match the head key itself; so no reader durable is ever pre-created over the `oblig.` subtree the sealed records scanner owns nor over an authority head, nats-server#8274), every create PULL, every filter a full literal tail; plus matching `CONSUMER.DELETE` for deprovisioning (lifecycle-keyed names, §13.1) | mediated, trusted provisioning only |
| Events | the owning instance | `epe.<endpoint>.<instanceId>.<epoch>.>` | direct; subject-confined, epoch-pinned |
| Timer schedule request | the owning instance | publish `ept.<endpoint>.<instanceId>.<epoch>.*.schedule` (never `.armed`/`.fire`); a request carrying any scheduling header is rejected by the timer writer (§13.2) | direct; epoch-pinned; captured by the schedules-DISABLED request stream |
| Timer request consume + arm | the space's timer writer principal (singleton infra, like the delivery daemon) | consume: `$JS.API.CONSUMER.CREATE.EPT_REQ_<space>.<timerD>.cotal.<space>.ept.*.*.*.*.schedule` (full-tail single filter) + `$JS.API.CONSUMER.INFO.EPT_REQ_<space>.<timerD>` + `$JS.API.CONSUMER.MSG.NEXT.EPT_REQ_<space>.<timerD>` + `$JS.ACK.EPT_REQ_<space>.<timerD>.>`; arm: publish `ept.*.*.*.*.armed`, deriving `Nats-Schedule-Target` = the sibling `.fire` from the authenticated request subject tokens ONLY, stripping/rejecting every client scheduling header, and **fresh-checking the authoritative timer generation/deadline before arming** (a FENCING read: leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_records_<space>` on the checkpoint record, read service above); the arm also reads the armed-subject's own last sequence via `$JS.API.STREAM.MSG.GET.EPT_<space>` and publishes with `Nats-Expected-Last-Subject-Sequence` pinned to it - that read is CAS-PINNING, not fencing: the broker CAS is the fence and a delayed writer's stale read loses it loudly (§13.1 complementarity, the FIRE handler's class); a redelivered or delayed stale-generation request is discarded, never armed, so it cannot overwrite the current schedule and silently lose the live deadline (§13.2, §13.6, §13.12) | mediated |
| Timer fire consume | the owning instance | its own `ept.<endpoint>.<instanceId>.<epoch>.*.fire` (fired messages validated against its authoritative schedule state AND the broker-authored scheduler-origin header = its exact sibling `.armed`, §13.12); no client credential holds `.armed` or `.fire` publish | direct read |
| Session `.in` publish | the session's caller (per-session credential) | `eps.<endpoint>.<sessionId>.<epoch>.in` exact | direct |
| Session `.in` subscribe | the serving instance (per-session credential) | `eps.<endpoint>.<sessionId>.<epoch>.in` exact | direct read |
| Session `.out` publish | the serving instance (per-session credential) | `eps.<endpoint>.<sessionId>.<epoch>.out` exact | direct |
| Session `.out` subscribe | the session's caller (per-session credential) | `eps.<endpoint>.<sessionId>.<epoch>.out` exact | direct read |
| Chat-session admission index, owner quota and sweep cursor (§10) | the trusted auth path (§9/§10), admission and its sweep only | `$KV.cotal_auth_<space>.chatholder.<owner>.<holderHash>` (create-only, then revision-pinned CAS, never deleted), `….chatowner.<owner>` (create-only when absent, then revision-pinned CAS), `….chatsweep.cursor` (revision-pinned CAS); exact arity on each, never a `chat…>` wildcard. The chat principal's own leaf holds none of them | mediated |
| Session ledger (one-use redemption, credential ids, revocation state, authenticated close) | the trusted auth path (§9/§10) | `$KV.cotal_auth_<space>.session.<sessionId>`, create-only CAS per `sessionId`, monotonic state (§13.6) | mediated |
| Credential ledger (issuance gate, descendant enumeration, lineage index, revocation) | the trusted auth path (§9/§10) | writes: `$KV.cotal_auth_<space>.cred.<lifecycleUid>.<credentialId>` + `….gate.<lifecycleUid>` (the issuance gate, revision-pinned CAS is the mint fence, §13.1) + `….epgate.<endpoint>.<instanceId>` + `….epcred.<endpoint>.<instanceId>.<credentialId>` + the exact `….eprepair.<endpoint>.<instanceId>` interrupted-repair cursor (the disjoint endpoint families, §13.1: same protocol, explicit prefixes, never arity; the repair executor is pinned to one exact cursor key) + `….stage.>` (implementation staging/tombstone fences; NEVER under `cred.`/`epcred.`, §13.1) + `….natkey.<userNkey>` (create-only native-key issuance evidence, §13.1) + `….srcgate.<issuerKeyId>.<id>` (per-handle source gate, §13.1) + `….bysrc.<issuerKeyId>.<id>.<lifecycleUid>.<credentialId>` (the per-ancestor lineage index) + `….session.<sessionId>` (create-CAS `issuing`, finalize-CAS `active`, §13.6) + `….plane` (the ONE plane-ownership claim row, §13.13: create/revision-CAS by the barrier profile only, exact arity, never `plane.>`); reads: **leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_auth_<space>`** (with `allow_direct=false` a KV get is exactly this body-selected `last_by_subj` call against the stream LEADER; read-your-writes, not a follower-served `DIRECT.GET`; the body-selection trades broker confinement for trusted profile custody; the separate tool-result snapshot reader below holds the same leader-read verb without ledger write authority) for gate/session/row state, which is why the mint and session fences are revision-pinned CAS *writes* rather than reads (a read is never a fence, §13.1); and **fence-free prefix enumeration through the SEALED auth-ledger scanner, never a runtime consumer create**: no standing or runtime-reachable auth credential (the takeover/retirement/handle-revocation barrier, the session sweep, any replayable executor) holds `$JS.API.CONSUMER.CREATE` on `cotal_auth_<space>`, because a consumer-create request BODY is not subject-ACL confinable: an extended `CONSUMER.CREATE.<stream>.<name>.<filter>` grant still admits a body with `durable_name` (equal to the subject name token) and a push `deliver_subject`, a DURABLE exporter of every current and future row that SURVIVES the credential's connection close and revocation; a subject ACL cannot constrain that body, so the only safe runtime grant is none. The dynamic-enumeration `CONSUMER.CREATE` lives in exactly ONE profile, a SEALED scanner the trusted auth process opens for itself and NEVER hands out: its credential, connection, and identity seed reach no caller, child, log, or persistence (a process-memory compromise reaches it, the SAME residual class as the account signing seed the process already holds; never broker confinement, never a network-reachable JWT). The scanner is pinned to ONE literal consumer name under a FORCED config: pull (no `deliver_subject`), ephemeral (no `durable_name`), `AckPolicy.None`, `DeliverPolicy.LastPerSubject`, memory storage, bounded inactivity; re-read and bind-verified before use and unconditionally deleted after, with every scan over the stream serialized on that one name, and the injected scanner bonded to its exact space so a hand-assembled or foreign-space scanner never enumerates. The scan is FENCE-FREE by construction: under the history=1 store a same-subject `active→revoked` overwrite EVICTS the pre-scan revision, so a sequence/`STREAM.INFO` cutoff would DROP that subject and leave its holder un-revoked; a LastPerSubject read carries no upper cutoff and, draining to a freshly re-observed zero pending (never a stale local count), returns each subject's CURRENT last, so a concurrent overwrite is SEEN, never dropped. It enumerates exactly `cred.<lifecycleUid>.>`, `bysrc.<issuerKeyId>.<id>.>`, `stage.>` (operation-intent discovery), or `session.>`. The barrier's family enumeration and the expiry sweep are executable reads, not prose. The tool-result profiles below add only their listed auth-store verbs and families; no untrusted profile gains an auth-store grant | mediated |
| Tool-result consent record (§13.19) | the trusted auth mint writer, never its derived host writers | `$KV.cotal_auth_<space>.consent.*` publish; retained auth leader-read authority checks the recorded consent. The revocation writer has no consent write grant | mediated; consent schema, authenticated holder/target and expiry checks |
| Tool-result fresh-store creation (§13.19) | a short-lived host-private create-only provisioner | `$JS.API.INFO` and `$JS.API.STREAM.CREATE.KV_cotal_auth_<space>` publish; own `_INBOX_<connId>.>` subscribe; no update/delete/purge, data write, consumer or stream read grant | mediated; only fresh controlled creation after durable private intent, closes after creation |
| Tool-result revocation append (§13.19) | host-private revocation writer, never handed out | `$KV.cotal_auth_<space>.revocation.*.*` publish and own `_INBOX_<connId>.>` subscribe only. Canonical key is `revocation.<targetDigest>.<consentId>`; raw grants do not constrain operation headers, TTL, target or CAS | mediated; exact recorded-consent binding and expected-last-subject-sequence zero, no operation/TTL inputs, durable receipt, unknown persistence is not a safe retry |
| Tool-result fixed-cut snapshot (§13.19) | host-private snapshot reader, never handed out | `$JS.API.INFO`, `$JS.API.STREAM.INFO.KV_cotal_auth_<space>` and `$JS.API.STREAM.MSG.GET.KV_cotal_auth_<space>` publish; own `_INBOX_<connId>.>` subscribe only; no data write, Direct Get, consumer or administration grant | mediated leader-served fencing read; finite committed-W cut, creation-owned uninterrupted custody and independent receipt cross-check, not the credential-ledger moving-tail enumeration. Raw body-selected MSG.GET retains stream-wide read and caller-selected foreign-subject reply-injection authority despite own-inbox subscription |
| Remote manager-service registration and renewal (§13.1/§13.6) | the trusted auth path is the sole gate/ledger writer and host JWT issuer; a user manager presents only the server-authored closed view | exactly one staged `{ owner, managerActor, lifecycleUid, instanceId }` family: `svc.manager.<instanceId>`, the stage-pinned contract artifacts, `epgate.manager.<instanceId>`, and `epcred.manager.<instanceId>.<credentialId>`. `prepare` freezes/stages; `activate` creates the matching service record and releases host-signed material only after ledger + gate finalization; `renew` is bounded, rechecks the live ledger scope, and can replace material only inside that family. Descendant provisioning is a mediated same-owner request revalidated by the host. No row grants signer material, generic stream/KV/consumer authority, another instance, or a public/managed-agent exchange path | mediated, closed family; revocation/renewal failure denies new authority and unsafe restarts while retaining live agents only within their independently valid lifetimes |
| Environment bootstrap request and recovery (§13.1/§13.6) | the ephemeral `environment-bootstrap` caller, issued only by the external hosting authority | the literal instance describe/bootstrap/bootstrap-status rows and native own-caller reply/inbox rows above; read-only describe binds the current authority epoch, `bootstrap` durably pins the one admitted caller and five public keys before preparation, `bootstrap-status` reads only that reservation; no other endpoint, command, caller, store or manager profile | direct request, mediated preparation/recovery; expiry and terminal state never permit reuse |
| Environment manager supervision (§13.1/§13.6) | the admitted supervisor identity under fixed `environment-manager-supervisor` | exact own instance lease create/CAS, manager-bucket STREAM.INFO/leader MSG.GET and API.INFO for binding/read, own presence/roster watch and flow control, existing manager liveness serve/reply, own inbox; no auth-store or registration/repair/contract/governance writes, reads or scans | direct liveness/lease duties, host-mediated registration; no reuse of `remote-manager` grants |
| Environment manager goal writes (§13.1/§13.6) | the admitted goal-writer identity under fixed `environment-manager-goal-writer` | native goal/coordination grant rows for the manager with the auth-store own-gate MSG.GET belt removed; no auth-store read/scan/write or consumer access | direct goal duties under native barrier revoke and verified eviction; no new authority-family writes |
| Environment manager graceful deregistration (§13.6) | the admitted executor asks; trusted host alone executes | closed deregistration request through the authority command, current proof/epoch and host-committed registration revision, native own-instance gate-generation read and revision-pinned delete; no guest store credential or foreign selector | host-mediated, idempotent observation; cannot delete a successor or substitute signer-only repair |
| Environment manager authority request (§13.1/§13.6) | the admitted manager's recorded executor identity under fixed `environment-manager-executor` | literal instance describe/authority command rows and native own-caller reply/inbox rows above; the authenticated caller, proof, epoch, admission revision and finite expiry bind every closed inner operation to this environment and manager family, with at most the one admitted child lifecycle | direct request, host-mediated effects; no guest signing, ledger write or foreign family reach |
| Environment admission, preparation and terminal cleanup (§13.1/§13.6) | the external hosting authority alone | auth-owned `epgate.manager.<instanceId>` carries its immutable `authorityFamily` marker at every state and is the issuance fence before bootstrap mint; operation-retained staging stays under `stage.<opId>.…`; the bootstrap `cred.<managerUid>.<credentialId>` row, root source chain and activation revocation/eviction; the existing manager `svc`/`epcred` and lifecycle retirement families bind the recorded owner, instance and manager/child UIDs; termination aborts an unactivated registration then retires, retaining the gate's family marker, before recording private admission ended; private admission/reservation and credential-custody records retain CAS outcomes and terminal state, with no guest store credential or caller-selected target | mediated; cleanup survives host restart and guest loss; retention, observed provider termination and authority retirement remain separate facts |
| Auth-ledger enumeration (the SEALED scanner profile, the credential-ledger row's enumeration seam) | the trusted auth process's DEDICATED self-minted scanner principal; opened for the process itself, NEVER handed out (full rationale in the credential-ledger row above) | exactly `$JS.API.INFO` + `$JS.API.STREAM.INFO.KV_cotal_auth_<space>` + `$JS.API.CONSUMER.CREATE.KV_cotal_auth_<space>.cotal-ledger-scan.$KV.cotal_auth_<space>.>` + `$JS.API.CONSUMER.INFO.KV_cotal_auth_<space>.cotal-ledger-scan` + `$JS.API.CONSUMER.MSG.NEXT.KV_cotal_auth_<space>.cotal-ledger-scan` + `$JS.API.CONSUMER.DELETE.KV_cotal_auth_<space>.cotal-ledger-scan` + its connection-scoped `_INBOX_<connId>.>` subscribe, and NOTHING else (no records-stream grant, no KV write, no `DIRECT.GET`, no `$JS.ACK`: an `AckPolicy.None` scan acks nothing); `cotal-ledger-scan` is the ONE pinned literal consumer name every auth-stream scan serializes on, and this profile plus the records scanner below are the ONLY DYNAMIC-ENUMERATION `CONSUMER.CREATE` holders on the two authority streams (the provisioning row's pre-created full-tail reader durables, CREATE+DELETE by the provisioner and INFO/MSG.NEXT/ACK bind by the read mediator, are the one other records-stream consumer authority, and the reader-config seam REFUSES an authority-control record kind so no reader durable can target the `oblig.` subtree the records scanner owns), re-audited mechanically per this section's closing clause | mediated |
| Obligation enumeration (the SEALED records scanner profile, the acceptance-obligation row's enumeration seam, ONE instance per space) | the trusted process's DEDICATED self-minted records-scanner principal; opened for the process itself, NEVER handed out (full rationale in the acceptance-obligation row below; every scan over the literal name serializes process-wide per space, so a second instance can never interleave with a live scan and hand back a partial result, and the scanner handle is immutable once branded) | exactly `$JS.API.INFO` + `$JS.API.STREAM.INFO.KV_cotal_records_<space>` + `$JS.API.CONSUMER.CREATE.KV_cotal_records_<space>.cotal-records-scan.$KV.cotal_records_<space>.oblig.>` (the CREATE filter is confined to the `oblig.` subtree) + `$JS.API.CONSUMER.INFO.KV_cotal_records_<space>.cotal-records-scan` + `$JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_<space>.cotal-records-scan` + `$JS.API.CONSUMER.DELETE.KV_cotal_records_<space>.cotal-records-scan` + its connection-scoped `_INBOX_<connId>.>` subscribe, and NOTHING else; `cotal-records-scan` is the ONE pinned literal consumer name, disjoint from the auth scanner's (one scanner instance, lock, and literal name PER STREAM) | mediated |
| Work-pool enqueue | the endpoint's canonicalizer (from accepted decisions only) | `epw.<endpoint>.>` publish, create-per-subject (`Nats-Expected-Last-Subject-Sequence: 0`; the acceptance identity is the subject, §13.2) | mediated |
| Work-pool reconciliation probe | the endpoint's canonicalizer | leader-served `$JS.API.STREAM.MSG.GET.EPW_<space>` (body-selected `last_by_subj` on the exact item subject; the probe is FENCING, read service above: a follower-served `DIRECT.GET` that misses the live entry re-arms settled work, so that form is NOT granted) + the CAS-winner read row above (`dec` + `wrk` last-by-subject), together they decide the §13.6 predicate: accepted, **`now < workExpiry`** (an expired item is never re-enqueued; it is terminally settled `expired` with its `wrk` fact and acked without effect), no terminal, no live entry ⇒ re-enqueue for the item's REMAINING TTL; a worker likewise MUST check `now < workExpiry` before lease/effect and refuse expired work | mediated |
| Virtual-endpoint activation watch | the endpoint's activator principal (holder of its activation capability, §13.6) | exactly `$JS.API.CONSUMER.INFO.EPW_<space>.<poolD>` (the per-pool occupancy snapshot; request/reply, so watching is bounded polling) PLUS its own connection-scoped reply inbox `_INBOX_<connId>.>` (never the account-wide default); the instance START is a mediated, target-bound seam resolved by the supervisor's own authority, never a broker grant; NOTHING else: no `CONSUMER.MSG.NEXT`/`$JS.ACK` (watching is never draining), no `STREAM.MSG.GET.EPW_<space>` (no reconciliation authority), no consumer create/update/delete, no `epw.>` publish | mediated |
| Work-pool consume + ack | the pool's owning endpoint ONLY (workers hold NO pool grant, §13.5) | **bind-only** on the provisioner-pre-created exact-filter `poolD` (grammar above): `$JS.API.CONSUMER.INFO.EPW_<space>.<poolD>`, `$JS.API.CONSUMER.MSG.NEXT.EPW_<space>.<poolD>`, `$JS.ACK.EPW_<space>.<poolD>.>` (ack only after committed terminal state); NO consumer create, NO stream-wide read | mediated |
| Lease issue / fencing advance | the pool's owning endpoint (`lease` command) | its `lease` record keys (§13.7 grammar), via the record-writer seam | mediated |
| Lifecycle mapping / teardown | minting manager's commit path; lifecycle-pinned deprovisioner | the **unsplit** alias CAS head `$KV.cotal_records_<space>.lifecycle.<owner>.<actor>` (one atomic key, NOT `.spec`/`.status`-split; the authoritative current mapping and the only `mappingRevision` source, activation/retirement serialize here by CAS, §13.7; NEVER-DELETED, three states `active \| retiring \| retired`, transitions only inside the §13.1 operations) + the create-only space-global UID reservation `$KV.cotal_records_<space>.uid.<lifecycleUid>` (§13.1: won BEFORE any gate or head write; NEVER-DELETED); leader-consistent current-mapping read `$JS.API.DIRECT.GET` is NOT used for authority reads of this key (the records bucket may follower-serve; a fresh mapping read is a leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_records_<space>` last-by-subject get on the head key; leader-served for read-your-writes, granted to the trusted mapping-reader/mediator profile, not a follower-served `DIRECT.GET`; that reader profile ALSO holds exactly `$JS.API.STREAM.INFO.KV_cotal_records_<space>` so it can shape-prove at bind time that the stream it leader-reads is the primary, un-mirrored, non-evicting records store (§13.12); a reader that cannot prove its store's shape MUST refuse to serve authority reads); optional append-only per-UID audit `$KV.cotal_records_<space>.lifecycle.<owner>.<actor>.<lifecycleUid>`; teardown: exact lifecycle-keyed names only | mediated / broker-pinned delete |
| Acceptance obligation (reservation/drain, §13.8) | the admission mediator (per endpoint; the canonicalizer holds NO raw `oblig.` grant) | create-only winner + monotonic revision-pinned CAS on `$KV.cotal_records_<space>.oblig.<targetUid>.<endpoint>.<cO>.<cA>.<cUid>.<id>` (§13.7; the key derives from the broker-authenticated request subject plus the create-fence currency reads of §13.8, never from a body field; proof issuance only after the post-create recheck); its winner/settle reads are FENCING, leader-served `$JS.API.STREAM.MSG.GET` on the obligation key and on the EPF decision subject; its currency reads are FENCING, leader-served `$JS.API.STREAM.MSG.GET` on the target's `lifecycle` head AND on the endpoint's `govern` head (§13.6: the govern head read is what surfaces both a staged `pendingPolicyKey` (which pauses policy-admitted proof issuance) and the enforced policy selector the mediator follows to the immutable `policy.<endpoint>.<digest-hex>` version; the mediator reads govern and policy for its OWN endpoint only, the confined-reader identity bind) PLUS the immutable `policy.<endpoint>.>` version it names; PLUS create-only publish on the endpoint's EPF decision subjects for the TERMINAL REJECTION settle only (§13.8: its own recheck refusals and the retirement/policy drains, which settle through it); the broker cannot distinguish a rejection payload from an acceptance, and rejection-only is NOT subject-expressible (both decisions MUST share the create-only decision subject for first-wins settlement), so this grant's residual is explicit per D32: a compromised mediator can forge a decision for ITS endpoint INCLUDING AN ACCEPTANCE, an escalation to injecting executed work, never merely reject/stall (the same class of trust already placed in that endpoint's canonicalizer), and never beyond its endpoint (the decision-publish row is endpoint-literal); obligation enumeration (the §13.1 retirement barrier's `oblig.<targetUid>.>` discovery + quiescence recheck, and the mediator's own `oblig.*.<endpoint>.>` policy-movement drain, §13.6) runs through a SEALED records scanner, the same seal as the auth-ledger scanner above: this profile holds NO `$JS.API.CONSUMER.CREATE` (nor INFO/MSG.NEXT/DELETE) on `cotal_records_<space>`, because a consumer-create request BODY is not subject-ACL confinable: an extended `CONSUMER.CREATE.<records>.<name>.<oblig filter>` grant still admits a body with `durable_name` and a push `deliver_subject`, a DURABLE exporter of the whole `oblig.` subtree that SURVIVES the credential's connection close and revocation (nats-server#8274; reproduced live against the prior grant). The fence-free `LastPerSubject` enumeration `CONSUMER.CREATE` lives in exactly ONE profile: a sealed records scanner the trusted process opens for itself and NEVER hands out (its credential, connection, and seed reach no caller; the same process-memory residual class as the auth-ledger scanner), pinned to ONE literal consumer name under a FORCED pull/ephemeral/`AckPolicy.None`/`DeliverPolicy.LastPerSubject`/memory config, bind-verified before use and unconditionally deleted after, its CREATE filter confined to the `oblig.` subtree, and the injected scanner bonded to its exact space so a hand-assembled or foreign-space scanner never enumerates; its fencing `STREAM.MSG.GET` rows are stream-level grants whose read exposure is space-wide, explicit per D32 (the terminal-cleanup row's same read residual); its reply inbox is connection-scoped (`_INBOX_<connId>.>`, never the account-wide default); the rows are NEVER-DELETED, a WRITER discipline the broker cannot fully enforce: the raw KV publish grant is operation/header-blind, so a compromised mediator can overwrite its own endpoint's row to a valid `terminal` value (hiding cleanup debt) or emit DEL/PURGE markers, where every reader refuses a deletion marker loud as corruption (§13.12 retention floor) and the records stream denies stream-API message-delete/purge, leaving the valid-row overwrite as a second explicit D32 residual, exactly parallel to the decision-forge residual and confined the same way (its own endpoint's rows only) | mediated |
| Terminal pool cleanup (§13.1 barrier) | the retirement cleaner profile: minted per (retirement `op` × endpoint), its grant listing the EXACT pools of this operation's EFFECTIVE INVENTORY, DISCOVERY-ONLY: the target's accepted `oblig.<lifecycleUid>.>` pool routes (the barrier takes no caller-supplied hint, so every listed pool is one the target holds accepted work on), never a pool wildcard, never space-wide EPW rights, DISTINCT from every owner/agent/endpoint profile (never the revoked owner's credential), bounded-lived and, once the pool is proven quiescent (every prior owner ACK drained through `AckWait`, and a fresh consumer read shows zero `num_pending`/`ack_pending`; a fire-and-forget ACK confirmed with `AckSync`, never assumed), REVOKED and cluster-verified-EVICTED (its own principal) BEFORE any frontier records (§13.1 order), so no in-flight cleaner can ACK a redelivery after the alias is reused | runs only AFTER the target's obligation drain reached quiescence (§13.1 order) and BEFORE the frontiers; bind-only on each named pool's provisioner-pre-created durable: `$JS.API.CONSUMER.INFO.EPW_<space>.<poolD>`, `$JS.API.CONSUMER.MSG.NEXT.EPW_<space>.<poolD>`, `$JS.ACK.EPW_<space>.<poolD>.>` (re-proving at bind, per the work-pool row, that the durable's filter is exactly the named pool's subtree, pull mode, unlimited delivery ceiling), plus its own connection-scoped reply inbox `_INBOX_<connId>.>` (never the account-wide default) and leader-served terminal-observe reads `$JS.API.STREAM.MSG.GET.EPF_<space>` on `wrk.>`/`dec.>` item subjects, a STREAM-level grant whose read exposure is space-wide, explicit per D32; the cleaner holds NO lease or records authority, NO `wrk` (or any EPF/EPW) publish, NO consumer create/update/delete, NO raw stream DELETE: for each delivered message it hands the item's coordinates and requested disposition to the retirement settlement executor (next row; cleaner-supplied coordinates never authorize, the executor re-derives them from the durable acceptance), then re-reads and codec-validates the executor's lease-derived terminal, and ACKs ONLY a message whose item is durably terminal (a live, unexpired, foreign-target item is NEVER settled or ACKed, and the barrier refuses to close frontiers while one remains unsettled); this profile's explicit D32 residuals are terminal-free ACK suppression across its WHOLE EFFECTIVE INVENTORY (every discovered pool: a raw `$JS.ACK` cannot be broker-conditioned on a prior terminal, so compromise can silently drop effective-inventory-pool deliveries without settlement) and the space-wide `STREAM.MSG.GET` read exposure; it can forge NO terminal and mutate NO lease (it holds no write grant at all) | mediated |
| Retirement settlement (§13.1 barrier executor) | the retirement barrier's op-bounded executor: a DISTINCT per-operation principal (`local.epexe_<opId-hash>`, CONNZ principal-tagged) minted per (op × endpoint) over this operation's EFFECTIVE INVENTORY bound to the durable intent (`opId`, target lifecycle; the pools are the target's accepted `oblig.<uid>.>` routes, DISCOVERY-ONLY (no caller-supplied hint)), its settlement code running on ITS OWN connection, live only for that operation and revoked + cluster-verified-evicted by the barrier at the same fence as the cleaner, BEFORE any frontier records; never the cleaner profile, never the barrier's standing connection, never a standing grant | the settlement seam is EFFECTIVE-INVENTORY-CLOSED: for every item the cleaner hands it, the executor re-derives the authority coordinates from the item's durable acceptance decision (a FENCING leader-served read; cleaner-supplied coordinates never authorize) and refuses a ref whose endpoint or pool is outside its EFFECTIVE-INVENTORY spec (the discovered pools), a decision that is not an accepted pool admission, an `expired` request before the item's OWN `workExpiry`, and a `retired` request for an accepted target that is not the intent's lifecycle (the confused-deputy closure: a cleaner chooses refs but can never borrow this authority beyond that effective inventory or the retirement lifecycle); it settles by CASing the item's `lease.<endpoint>.<pool>.<acceptance>.spec` record to a settled state, where the ONLY settlements it may INITIATE are `expired` (bound to the item's own horizon) and `retired` (re-bound to ITS operation's retiring target through the acceptance) and an ALREADY-settled lease DOMINATES (a crashed owner's `committed` lease is derived and its terminal published verbatim, never overwritten, never contradicted), then publishes/observes the exact lease-derived `wrk` terminal create-only (first terminal wins, §13.8 cancellation ordering) for the cleaner to validate; its authority is lease-record CAS plus `epf.<endpoint>.wrk.<pool>.>` publish on its effective-inventory pools plus the leader-served fencing reads its own code path performs (`STREAM.MSG.GET` on the facts stream and on the records store, plus the records store's bind-probe `STREAM.INFO` and `$JS.API.INFO`; NO work-stream read: the settlement path always settles or expires through the lease key before any EPW live-entry probe, so that read is unreachable and ungranted) and its connection-scoped reply inbox, and NOTHING else (no consumer authority anywhere, no work-enqueue publish, no auth-store access), and it carries the write residual the bounded cleaner does NOT: KV subject permissions cannot distinguish CAS from overwrite or DEL/PURGE markers, and the `wrk` publish is payload-blind, so a compromised executor can forge a lease settlement or work terminal within its WHOLE EFFECTIVE INVENTORY (every discovered pool; the per-item checks above bind honest execution, not a compromised bearer), explicit per D32, op-bounded and effective-inventory-confined, never standing, never beyond that inventory | mediated |
| Drain commit applier (§13.8 accepted-self recovery) | a per-op, per-repair principal (`local.epapl_<opId-hash>`, CONNZ principal-tagged) the retirement drain mints ONLY after the commit key passes the CLOSED self-commit class: the key's kind must resolve in the canonical frozen kind registry to a NON-authority definition whose targeted `spec`/`status` half is registered to the §13.8 commit-path writer, at exact arity (which structurally excludes every authority HEAD, including the 3-token lifecycle head) with every qualifier token validated; a key outside the class refuses BEFORE any credential exists (the confused-deputy closure: a forged accepted-self row cannot turn `oblig.`/`govern.`/`policy.`/`uid.`/`frontier.`/a lifecycle head/an unregistered kind into a granted coordinate) | exactly ONE `$KV.cotal_records_<space>.<commitKey>` publish row plus its connection-scoped reply inbox; NO reads, NO wildcards. It executes the mediator-validated command verbatim: the resolved, canonically digest-verified intent bytes at the pinned base revision, written by guarded CAS; a CAS loss reports the another-writer conflict and the drain's re-enumeration re-classifies (landed / superseded), never a blind retry. NAMED residual: KV subject permissions cannot distinguish CAS from overwrite or DEL/PURGE, so within its one granted key a compromised applier can overwrite or delete for the credential's short life — the confinement is the exact key, the closed class, and the op-bounded lifetime, never write semantics. RETIREMENT-FENCE residual (§13.1/§13.13): no credential-ledger row backs this bearer, so the retirement fence guarantees KILL-LIVE (cluster-verified eviction of any live connection before the frontier), never deny-new — the connection is minted non-reconnecting so a KICK is durable in one round, and a fresh connect with a still-unexpired held bearer+seed after that point-in-time scan is the accepted residual, dominated by data-account signing-seed compromise (signing-key rotation is the only true deny-new) | mediated |
| Drain route reconciler (§13.8 accepted-pool repair) | a per-op, per-repair principal (`local.eprec_<opId-hash>`, CONNZ principal-tagged) the retirement drain mints only to execute a MEDIATOR-DERIVED closed repair command: the mediator reads the item's durable acceptance decision itself (a leader-served fencing read), binds it to the obligation row (fingerprint/sourceSeq/route/horizon), and derives the exact EPW item subject plus the canonical acceptance item bytes (§13.6); the executor re-validates the exact six-token item shape for its own space and holds NO derivation authority (row-supplied coordinates or bytes never reach a grant) | exactly ONE `cotal.<space>.epw.<endpoint>.<pool>.<cOwner>.<cActor>.<cUid>.<id>` create-only publish row plus its connection-scoped reply inbox; a lost create is benign (a concurrent enqueue won; the drain re-reads establishment either way, so a no-op executor still fails closed); the payload-blind enqueue residual is confined to the one item subject for the credential's short life. RETIREMENT-FENCE residual (§13.1/§13.13): no credential-ledger row backs this bearer, so the retirement fence guarantees KILL-LIVE (cluster-verified eviction of any live connection before the frontier), never deny-new — the connection is minted non-reconnecting so a KICK is durable in one round, and a fresh connect with a still-unexpired held bearer+seed after that point-in-time scan is the accepted residual, dominated by data-account signing-seed compromise (signing-key rotation is the only true deny-new) | mediated |
| Drain effects canceller (§13.8 option-(i) retirement cancel) | a per-op, per-repair principal (`local.epcan_<opId-hash>`, CONNZ principal-tagged) the retirement drain mints only to execute a MEDIATOR-DERIVED effects-cancel repair: the mediator reads and row-binds the acceptance decision itself and derives the exact completion subject (the `eff` marker or the goal `result` coordinate; the executor re-validates that exact shape for its own space); the cancelled terminal is built by the CORE validated builders, which refuse a foreign or absent target — a retirement cancels only ITS OWN target's accepted work — and never fabricate success (the effects union's `cancelled` member, or the goal union's first-class `cancelled` state with the digest-bound retirement attribution) | exactly ONE completion-subject create-publish row plus its connection-scoped reply inbox; CREATE-ONLY, so first-terminal-wins is structural (a racing real completion that landed first wins and the cancel loses its create harmlessly; the drain re-reads the winner either way, so a no-op executor still fails closed); the payload-blind single-subject create residual is confined to the one marker for the credential's short life. RETIREMENT-FENCE residual (§13.1/§13.13): no credential-ledger row backs this bearer, so the retirement fence guarantees KILL-LIVE (cluster-verified eviction of any live connection before the frontier), never deny-new — the connection is minted non-reconnecting so a KICK is durable in one round, and a fresh connect with a still-unexpired held bearer+seed after that point-in-time scan is the accepted residual, dominated by data-account signing-seed compromise (signing-key rotation is the only true deny-new) | mediated |
| Auth endpoint rail (the `auth` listener, §13.2) | the auth service's dedicated LISTENER credential: serve + derived replies on the `ep.one.auth` class rail, standing with the plane. The surface is GENERIC — "retire a lifecycle (owner, actor, lifecycleUid)" — never caller-specific; the TARGET rides the subject as the `handle` triple (`ep.one.auth.retire-lifecycle.handle.<tO>.<tA>.<tUid>.<cO>.<cA>.<cUid>.<nonce>`) and caller attribution is the SUBJECT-derived, broker-ACL-enforced caller triple. The reply target is DERIVED from the parsed request (responder instance + caller triple + nonce), so no caller- or payload-supplied reply target can arrive at all — the bound-reply rule became structural rather than a check. Serve-time authz is the RAIL-TIME serve-issuance-gate check, fresh per request: ONE leader-served `STREAM.MSG.GET` of `epgate.<serveEndpoint>.<serveInstanceId>` — coordinates the caller NAMES but which do NOT authorize — requiring (a) the row is present and not `retired`, (b) `row.principal == principalKey(callerOwner, callerActor)` (THE PRINCIPAL CROSS-CHECK: a caller may only be authorized by its OWN serve registration; naming a foreign row buys a refusal, never an authorization), and (c) `row.processEpoch == serveEpoch` (a superseded predecessor after a restart is refused). An absent or TTL-expunged row reads ABSENT and refuses fail-closed. This binding is ALIAS-LEVEL, not incarnation-level: the gate is keyed by the PERSISTED `instanceId` and its row carries no lifecycle uid, so a same-principal predecessor presenting the current epoch still passes — binding the publishing incarnation would require a gate-row schema change. The four-outcome idempotence table answers in operator vocabulary (already-retired = success; the same stable opId resumes; a foreign operation refuses naming it; a stale incarnation refuses naming the current one), and every refusal is a COMPLETE no-op stated as such | subscribe `ep.one.auth.>` QUEUE-QUALIFIED (queue group `auth`; §13.9 forbids a plain subscribe of the class rail) + publish `ep.reply.auth.<instanceId>.<epoch>.*.*.*.*` (REPLY PLANE ONLY: the request and reply planes are disjoint in the grammar, so the listener credential cannot express a request subject at all — the self-forge is closed structurally, not by carving replies out of a shared subtree) (replies ONLY: the handler only ever responds on the DERIVED reply subject, and the reply plane cannot express a request subject at all, so a request is unpublishable by the listener credential, closing the self-forge where a compromised listener publishes a request as an authorized caller and passes its own subject-derived check) + `$JS.API.INFO` + the ONE serve-issuance-gate read row + its connection-scoped inbox; NO store writes, NO consumer authority, NO scanner/plane reach — every executing right stays with the plane's own registry and retirement deps (the drain rides the plane's ONE sealed records scanner) | mediated **NOW A CONFORMING ENDPOINT (Cotal #399, closed): the plane registers `svc.auth.<instanceId>`, publishes contract artifacts, and serves the reserved `describe`, so a generic client discovers and invokes this command the way it would any other registered endpoint (the two rows immediately below). The rail answers the v1 envelope; a legacy `{op,args}`/`{ok,data,error}` body is refused `unsupported-version`.** |
| Retirement requester (per-despawn, §13.2) | an EPHEMERAL one-shot credential the space manager mints per despawn (`retirement-requester` profile, five-minute window): request + reply ONLY, for exactly ITS OWN caller triple AND exactly ONE grant-pinned TARGET incarnation (the `handle` triple is literal in the grant; the per-request nonce is the only wildcard token), so a leaked requester cannot be re-aimed at another lifecycle. The manager derives a STABLE opId from the retiring lifecycleUid, so a despawn retry, a same-name-spawn nudge, and the auth service's boot resume all drive the SAME operation. The requester holds no executing right — a leaked credential can only ask the rail to retire a lifecycle, and the rail's fresh serve-issuance-gate check (including the principal cross-check) + idempotence table bound what that ask can do | publish exactly `ep.one.auth.retire-lifecycle.handle.<tO>.<tA>.<tUid>.<cO>.<cA>.<cUid>.*` (its minting manager's own caller triple, its one target) + subscribe its own reply-plane filter `ep.reply.*.*.*.<cO>.<cA>.<cUid>.*` and its connection-scoped inbox; nothing else | mediated **`handle`-MODE DEVIATION, stated explicitly (Cotal #399): this row is NOT redemption-minted.** `handle` is normatively redemption-minted only - its triple pinned at redemption from an issuer-signed capability artifact, carrying attenuation, conferral through the trusted auth service, and ledgered `sourceChain` lineage. **This path has NO issuer-signed artifact, NO redemption step and NO `sourceChain`**: the row is built directly from the minting manager's own coordinates under root authority. `handle` is used because it is the ONLY mode with arity 3 (every other mode resolves against the CURRENT mapping, the wrong semantics for retiring a NAMED incarnation), and the reader-facing invariant - the validator re-checks only currency - IS honoured by the serve-time mapping check. What is absent is delegation lineage and artifact revocation; there is no independent issuer/holder boundary on this one-shot path whose revocation would change this requester's authority. Genuine redemption-shaping is tracked at #399. |
| Registered auth instance (Cotal #399, the M4 conformance closure) | the auth service's own boot registration, over the plane's registration credential (§13.1) | the plane registers `svc.auth.<instanceId>` through the standard `registerServiceInstance` path (the same record shape and registration barrier every other endpoint uses), publishes its `retire-lifecycle` contract artifacts to the content-addressed contract store, and serves the reserved `describe` alongside the command: a generic client's `resolveService` now discovers this endpoint, its closure digests, and its current instance/epoch the way it would any other registered service, closing the round-8 `#399` gap named in the two preceding rows; subscribe `ep.one.auth.>` QUEUE-QUALIFIED (queue group `auth`) + describe reply on the same reply-plane rows as any other registered endpoint + the registration-barrier and contract-artifact publish rows shared by every `registerServiceInstance` caller; no additional store authority beyond that shared registration path | mediated |
| Retirement requester, describe + registered-endpoint call (Cotal #399, the M4 conformance closure) | the same `retirement-requester` profile above, now calling through the generic client (`resolveService` + `invokeCommand`) instead of a hand-built subject | in addition to the exact-mode `retire-lifecycle` request row already granted above, the profile carries the baseline wildcard-endpoint `describe` row (`epDescribeAllGrantRow`, pinned to this caller's own triple) and a bounded contract-store direct-get row (`$JS.API.DIRECT.GET.<EPC stream>.<space>.epc.>`) so the requester can resolve the endpoint's registered contract digests before it calls; the request itself is still minted in `exact` mode, target-pinned to the one incarnation named at mint time; publish the same exact-mode request row as above + the describe wildcard row + the contract-store direct-get row; subscribe its own reply-plane filter and connection-scoped inbox; nothing else | mediated |
| Governance head (registration linearization) | the provisioner-registration principal | the **unsplit** governance head `$KV.cotal_records_<space>.govern.<endpoint>` (§13.7): it reads the head FRESH under the frozen registration gate (a FENCING read, read service above: leader-served `$JS.API.STREAM.MSG.GET.KV_cotal_records_<space>` last-by-subject on the head key, never the follower-served `DIRECT.GET` the records bucket would allow) and is the head's ONLY writer (slot-take CAS in phase 1, promote CAS after the spec publish); the SAME principal holds the write on `$KV.cotal_records_<space>.policy.<endpoint>.>` (each immutable policy version is published exactly once, before the stage CAS that names it). The immutability of a policy version is a TRUSTED-WRITER INVARIANT, not a broker-enforced subtraction: KV create/update/delete all publish to the one `$KV.…policy.<endpoint>.<digest>` subject, and NATS subject permissions cannot distinguish the create-CAS header or the `KV-Operation` header, so a subject grant cannot forbid an overwrite or DEL. The invariant is upheld by the writer's create-only CAS plus every reader's SELF-CERTIFICATION (§13.7: the value must digest to the key), so a changed-byte overwrite is REFUSED on read; the residual, confined to this prefix, is that a buggy or compromised provisioner could still DEL or same-byte-overwrite an enforced version and (history 1) destroy its availability, at which point admission pauses fail-closed rather than admitting under a lost policy. No agent, endpoint, observer, admin, or host profile holds any grant. The head is NEVER-DELETED (the `lifecycle`-head discipline): no grant permits DEL/PURGE on `govern.>`; a reader treats only TRUE ABSENCE as a virgin head, and a deletion marker refuses loudly as corruption (§13.12 retention floor), never as absence | mediated |

Terminal pool cleanup settlement is lease-fenced across the two profiles above: the executor
CASes the item's lease (or observes the winning settled lease), publishes/observes the exact
lease-derived `wrk` terminal, and only then does the cleaner, after re-reading and
codec-validating that terminal, ACK the delivery. A `wrk` create that bypasses the lease CAS is
non-conformant: it can contradict a racing commit.

An `eff` completion fact `epf.<endpoint>.eff.<cO>.<cA>.<cUid>.<id>` is a CLOSED two-member
union carrying a REQUIRED `outcome` discriminant on EVERY member (the goal union's `state`
bar, applied to effects: a member is never structurally assignable to the other, and every
reader is forced to read the outcome). The RAN member is
`{ v: 1, id, fingerprint, caller, sourceSeq, ts, outcome: "ran" }`; the RETIREMENT-CANCELLED
member is `outcome: "cancelled"` plus exactly `cancelled: { opId, target }` — the same
identity spine, plus the binding to the retiring target's lifecycle and the retirement
operation that cancelled it. A fact missing the discriminant, or claiming one outcome while
carrying the other's fields, refuses. A reader that sees `cancelled` KNOWS the effect did not run; the member is never
a forged success. Both members' caller triple and `id` are bound by the subject, and their
`fingerprint` and `sourceSeq` MUST equal the accepted decision's. The cancelled member may be
written ONLY for an acceptance whose own `target` names the retiring lifecycle (a retirement
never cancels a foreign target's work), publishes CREATE-ONLY on the SAME subject the real
marker would use — so first-terminal-wins is structural: a racing real completion that lands
first wins and the cancel loses its create harmlessly, and vice versa — and is produced by
the drain's per-op canceller profile (§13.9). An ACTION needs no new member: the `goal….result`
union already carries the first-class `cancelled` outcome state, and a retirement-cancelled
goal terminalizes through it with the same acceptance-fingerprint binding and the retirement
attribution in its digest-bound payload (`data.cancelledBy = { opId, target }`). An
effects-route drain compares the PARSED fact against the acceptance and treats EITHER bound
member as established; an action's drain instead requires the parsed `goal….result` fact whose
`fingerprint` matches the acceptance. Subject presence alone never proves completion: a bare,
malformed, or mismatched fact refuses the drain loud (§13.8).

Raw `STREAM.MSG.GET` and `CONSUMER.MSG.NEXT` authority carries a caller-selected reply subject.
For every trusted profile holding those APIs, D32 includes confused-deputy response injection:
compromise can direct fetched API/message bytes onto a foreign subject even though its
connection-scoped inbox prevents subscribing there. This is injection, not foreign read access,
and requires a future fixed-destination mediation boundary to remove.

Deletes beyond these rows: only the lifecycle-keyed deprovisioner (exact names, §13.1) and
stream retention.

A **mediated** row means the raw storage grant is held only by a narrowly scoped writer
principal (per endpoint, never a universal writer), with authenticated caller binding,
idempotent request semantics, and bounded failure/backpressure; CAS headers, fingerprint
rules, schema validity, and digest-correct bytes are *enforced* there. A **direct** row means
the broker guarantees writer/key containment only, and the row **explicitly downgrades**
CAS/schema/header/byte correctness to a conforming-client guarantee; readers of direct-row
state fail loud on invalid content. No profile (agent, observer, admin, host) holds generic
`$JS.API.>`/`$KV.>`/`$O.>` authority over control-surface state, for the contract store that
means the REAL subjects and APIs: **write** on `cotal.<space>.epc.>` belongs
to the contract publisher alone (create-only per digest subject); **read** is the
subject-scoped last-by-subject Direct Get of the reader row above, never a body-selected
form and never a consumer, because there is nothing to replay: one message per digest
subject IS the store, with verify-on-read as the tamper
boundary; and the **stream-management surface** of `EPC_<space>`
(`$JS.API.STREAM.{UPDATE,DELETE,PURGE,MSG.DELETE}.…`) is held by NO profile, publisher
included, stream lifecycle belongs to space setup under operator provisioning authority
only, which is what "immutable once published" rests on (a `$OBJ.>` deny matches no NATS
subject and audits nothing).
The matrix is re-audited mechanically (decoded-credential fixture + live positive/negative
probes, with predicates over the real `$O.`/`$JS.API` subject forms) at every phase that
adds a resource or changes ownership.

**Writer table (core kinds, mediation decided, D7: authoritative CAS/schema record writes
are mediated by separately scoped spec/status writer principals; an endpoint holds no raw
overwrite grant on its own record keys).** `svc`, spec: the provisioner/registration path,
**mediated** (CAS + schema enforced at registration); status: the owning instance's commit
path, **mediated** with **epoch currency enforced at the writer**: the writing epoch is
read from the broker-authenticated `epr` ingress subject (§13.2, the instance's serve
credential pins the epoch token there, so a stale process CANNOT claim the successor's
epoch: the value is attested by the grant, never by payload), and the writer validates it
against a FRESH read of the authoritative lifecycle mapping's `processEpoch`,
rejecting a non-current epoch (`expired`), monotonicity against the stored status epoch
alone is NOT sufficient, because between the takeover CAS (mapping N→N+1) and the completed
revoke/evict barrier the superseded N would still equal the stored status epoch and pass a
below-stored check, and additionally rejects a below-stored epoch (`conflict`). The record
key is restart-stable and
cannot carry the epoch (§13.1), so this epoch-pinned-ingress-plus-fresh-equality mediation
is the record's only stale-writer fence.
`signer`, spec+status: the space operator's registry tooling as the scoped writer
principal, **mediated**. `handle`; keys are **issuer-namespaced**,
`handle.<issuerKeyId>.<id>`, so two issuers can never collide or cross-revoke; spec: the
issuer through the record-writer seam, create-only; status/revocation: issuer or space
operator, **mediated and monotonic** (revoked never un-revokes; the signature stays the
content authority; mediation enforces key grammar, CAS, and schema). `contracts` index, the instance, **direct** (explicitly advisory and
non-authoritative; `describe` is authoritative; readers fail loud on invalid state).
`goal`/`cp` projections, status: the owning instance's commit path, **mediated**. Lifecycle
mapping records (§13.1), the minting manager's commit path, **mediated**, CAS-only. The
`govern` head (§13.7), the provisioner-registration principal, **mediated**, CAS-only (the
matrix row above).
Canonical acceptance, work-pool enqueue, lease state, and contract-artifact publication,
**mediated** per the matrix above.

**Trait seam.** Core owns the fail-closed pre-effect verification interfaces (guard call,
priced-proof verification, governed-attachment verification); policy engines, token formats,
and payment rails remain extensions behind those seams.

### 13.10 Receipts and signing trust anchors

**Receipts.** A receipt binds a request to its outcome, signed and non-repudiable, for
metering, disputes, and pipeline causality; payment semantics stay opaque to core.

`Receipt` = `{ v: 1, requestId, sourceSeq (the accepted submission's sequence, the
execution identity its subject carries, §13.2), space, endpoint, command, instance: { id, instanceId, epoch },
caller: { id, lifecycleUid }, schemaDigests: { input, output }, argsDigest, outcome: { ok,
code? }, resultDigest?, ts, signer: { keyId }, sig }`, canonical JSON, Ed25519-signed
(`space` per the unconditional artifact rule below).
Lifecycle and epoch are recorded as **evidence**, never redemption authority. A command
carrying `ai.cotal.priced` MUST verify an independently verifiable payment proof in the
`auth` slot before effect (never a bare "settled" assertion) and emit a receipt fact
(`epf….receipt.<cOwner>.<cActor>.<cUid>.<id>.<sourceSeq>`, the caller- and
execution-scoped subject of §13.2; receipts are create-only per subject). A priced command
is therefore journal-class: its receipt derives its identity from the accepted submission's
decision fact and its outcome from the committed terminal, never from emitter-supplied
parameters, so a command with no acceptance fact has no receipt to emit; a conforming
implementation refuses to serve `ai.cotal.priced` on an ephemeral command (an
admission-time refusal at serve construction, never a first-request surprise). Receipt
retention: default 90 d, ≥ the idempotency horizon (outcome-stated by the §13.12 retention
floor).
Verification: signature against the anchor registry + digest recomputation; forged or
request-mismatched receipts fail loud. Receipts MAY be emitted for unpriced commands.

**Trust anchors.** One per-space registry covers every signed artifact of this section,
authorization slots, capability handles, checkpoint resumes, trait definitions and
attachments, session grants, receipts. Anchors are `signer.<keyId>` records: spec =
`{ keyId, publicKey (Ed25519), owner (the principal or reverse-DNS domain the key belongs
to), roles ⊆ [handles, traits, receipts, resume, sessions, authz-slots, obligations,
payments, consents], scope: per-role structured ceilings, for a `handles`-role key the **full grant
dimensions**, in the handle-grant shape itself: the endpoints/domains, and per entry the
maximal commands, authorization modes, target patterns, instance ids, and read subtrees the
key may issue for (a handles- or receipts-role key without a dimension ceiling has that
dimension closed, not open); for other roles the endpoints/domains it may attest for,
validFrom, validTo }`, status = revocation. `issuer-authority` is defined by exactly this
record: a verifier resolves the artifact's keyId FRESH at verification and enforces the role
AND its scope under the §13.6 containment order (`handle.grants ⊆ anchor.scope`), a
handles-role key scoped to `com.acme.>` cannot issue for `manager`, a receipts-role key
scoped to one endpoint cannot attest as another, and a handles-role key whose scope names no
`handle`-mode targets cannot issue actor-pinned grants. Verification (fail closed): resolve the key,
reject unknown keys, out-of-window use, role mismatch, or revocation (immediate for new
verifications; effected work is not retroactively unwound). Rotation registers a successor
and closes the predecessor's window; overlap is permitted for handoff. Third-party trait
authorities register under their reverse-DNS domain claim. Trust roots never merge across
spaces.

**Signature encoding (normative, D28).** For every signed artifact: the signature input is
the UTF-8 bytes of the RFC 8785 canonical JSON of the artifact **with its `sig` field
absent**; the signature is Ed25519 (nkeys); `sig` carries it base64url-encoded (unpadded).
Verification recomputes the canonical form, resolves `signer.keyId`/`issuer.keyId` in the
anchor registry, and fails closed on any mismatch.

**Replay and claims matrix (normative, per artifact type).** Every row below additionally
and unconditionally requires `space`, the signing `keyId` (`issuer`/`signer` per shape), and
`sig` (the §13.10 encoding): an artifact missing any of the three is invalid before its
replay rule is ever consulted, and each artifact type is a discriminated schema, a verifier
dispatches on the type, never duck-types the claims.

| Artifact | Required claims | Replay rule |
| --- | --- | --- |
| Private tool-result consent (§13.19) | consent id, space, target (owner, actor, lifecycleUid), same-owner interactive holder, window of at most 24 hours, signing keyId and sig (§13.10) | holder-bound; create-only issuance and revocation records; canonical START frontier and current revocation/lifecycle checks per §13.19 |
| Capability handle | id, space, issuer, holder (principal+UID), structured grants, iat, exp (nbf, parentDigest, epoch as applicable) | reusable within TTL, holder-bound; revocable if sturdy |
| Checkpoint resume | checkpoint token, goal id, holder (principal+UID), iat, exp, nonce | **one-use** (journaled by create-only CAS); duplicate = `conflict` |
| Session grant | sessionId, subjects, holder (principal+UID+processEpoch), serving instance+epoch, window, iat, exp, nonce | **one-use** redemption (holder epoch fresh-checked), then live; dies with either side's epoch |
| Guard obligation | goal/request id, attenuations, iat, exp | bound to its goal/request; reusable within it |
| Payment proof | per the priced contract's declared policy | default one-use per request id |
| Trait attachment | endpoint, command, contractDigest, traitUrn, value, signer, ts | revision-bound evidence; replaced only by an authorized contract revision |
| Receipt | per §13.10 shape (ts, signer; no exp/nonce) | evidence, never authority; replay-irrelevant |

Every verifier rejects out-of-window use (where `exp` applies), wrong-holder presentation,
and unknown/revoked keys.

### 13.11 The hard cut

This section is an intentional hard cut on the pre-1.0 line per §11. The version marker is
the grammar itself: the `ep`/`epe`/`epf`/`epj`/`ept`/`epw`/`eps` subject kinds and the
versioned envelope are disjoint from every v0.3 control subject and shape, and the old rails
are removed, subjects, envelopes,
handlers, credential grants, minting paths. No compatibility adapter, dual serving, or
translation window exists. A credential minted before the cut can publish only into dead v0
subjects: nothing subscribes them, no post-cut handler is reachable from them, no trusted
reply can be elicited (a pre-cut grant matches no endpoint-surface subject by construction,
verified adversarially with captured pre-cut credentials from every old profile). The one
structural exception is the pre-cut `admin` profile, whose space-wide `P.>` subscribe
predates and therefore MATCHES the new rails: **admin credentials MUST be re-minted at the
cutover** to the post-cut admin shape (Appendix B: messaging-plane subjects only, no
`ep*`/`eps`/`epc` subscribe), and the pre-cut admin credential is revoked with the cut;
the hard-cut guarantee is not honest without it. The wire
`protocolVersion` (§6, §11) targets `0.4` at the completion of this revision's migration, per
the §11 convention that the advertised version is the migration's normative target, and a
v0.4-conformant participant MUST advertise it (the optional-field era ends at the marker
boundary); `1.0` is a separate, later stability declaration (§11).

### 13.12 NATS + JetStream binding

**Broker floor.** The control surface REQUIRES NATS server ≥ 2.12 (message schedules, atomic
create-CAS, counters) AND a `max_control_line` large enough for the deployment's
maximum-capability CONNECT line. The two floors are checked at the tier that can see them:

- **Clients** check the server version from the pre-auth INFO and fail loud below 2.12 or
  when schedules are unavailable (including the offline-assets downgrade mode). The
  control-line limit is NOT discoverable pre-auth; an oversized CONNECT is silently dropped
  and looks like a network fault, so a client's obligation is bounded reconnect attempts
  plus the named diagnostic on a repeated pre-auth drop ("CONNECT may exceed the broker's
  max_control_line; have the operator verify it"), never an infinite retry loop.
- **Operator tooling** (doctor/setup) asserts the cause before any credential is minted:
  read `max_control_line` over the system account (`$SYS.REQ.SERVER.PING.VARZ`) from
  **every server of the cluster the credential may connect to**; the ping is fanned out,
  the response set is checked complete against the expected server count, and a partial
  response set is a FAILED assertion, never a pass, and require, on each server,
  `max_control_line ≥ (largest encoded CONNECT line of the §13.9 fixture set) + margin`.
  The fixtures are **byte-reproducible** (concrete maximum-length identities, the full
  grant set at the policy ceiling, the maximum-capability agent credential and the
  maximum-command serve credential, the encoded credentials, the resulting CONNECT
  lengths), so the floor is a measured quantity; the reference deployment's configured value
  is 65536; a derived number, not an assertion. The 16 KiB policy gate remains a distinct
  mint-time cap on credential authority, refused loudly at minting. The same assertion pass
  checks `max_payload ≥` the largest serialized **bounded decision fact** fixture (the
  maximum `RejectionFact`/`QuarantineFact` under the token and detail bounds, §13.4) AND
  `max_payload ≥` the 256 KiB contract-artifact document bound plus envelope margin
  (§13.7; a contract artifact is one message on its digest subject) AND `max_payload ≥` the
  sealed auth callout response of the §13.9 maximum-capability agent (the reference: 263,168
  bytes, the least a manager-backed space starts on), so
  "the rejection fact always fits by construction" and "an artifact is a single message"
  are measured floors, not assumptions.

No sweeper fallback exists. Only 2.12 schedule semantics are assumed (same-subject
replacement; NOT the 2.14 stop-plus-publish path).

Per-space resources, created at space setup (`STREAM.CREATE` remains denied to agents):

| Resource | Captures / holds | Retention notes |
| --- | --- | --- |
| `EPJ_<space>` stream | `cotal.<space>.epj.>` (submissions, untrusted) | Limits; **native dedupe not relied upon**; submitters never set `Nats-Msg-Id` (§13.4; stream-wide header dedupe is a cross-caller suppression vector on a shared untrusted stream). A zero duplicate window is NOT server-accepted (`0` normalizes to the 120 s default; the minimum is 100 ms), so the config sets the server minimum and the guarantee is the header rule: a hostile header suppresses only another non-conformant header-bearing write; retention ≥ recovery/redelivery lag |
| `EPF_<space>` stream | `cotal.<space>.epf.>` (canonical facts) | Limits; acceptance via create-only CAS (`Nats-Expected-Last-Subject-Sequence: 0`); `allow_direct=true` (NON-fencing subject-confined reads only: every §13.9 matrix fact read is FENCING and leader-served `STREAM.MSG.GET`, §13.9 read service); retention ≥ horizons, outcome-stated by the retention floor below |
| `EPE_<space>` stream | `cotal.<space>.epe.>` (events, progress) | Limits; space policy |
| `EPT_REQ_<space>` stream | `cotal.<space>.ept.*.*.*.*.schedule` (instance schedule REQUESTS, §13.2) | Limits; message schedules **DISABLED**; client-set scheduling headers are inert bytes here; retention ≥ writer recovery lag |
| `EPR_<space>` stream | `cotal.<space>.epr.>` (record-write ingress, §13.2) | Limits; epoch-pinned publish grants (§13.9); consumed only by the record writer; retention ≥ writer recovery lag |
| `EPT_<space>` stream | `cotal.<space>.ept.*.*.*.*.armed` + `….fire` (authoritative schedules + fires, §13.2) | `AllowMsgSchedules`; only the timer writer publishes `.armed` (§13.9); each schedule targets its sibling `.fire` subject (ADR-51 forbids target = publish subject); retention ≥ max deadline + margin |
| `EPW_<space>` stream | `cotal.<space>.epw.>` (work pools; one item per subject, §13.2) | WorkQueue; provisioner-pre-created non-overlapping exact-filter per-pool consumers (§13.9) with **`max_deliver=-1` pinned** (a finite delivery ceiling strands exhausted items outside `num_pending`/`num_ack_pending` and falsifies the §13.6 admission occupancy; the occupancy reader re-checks the pin at every read because MaxDeliver is editable post-create); **`allow_direct=false`**: EPW has NO non-fencing subject-confined reader (pool workers drain the WorkQueue via `CONSUMER.MSG.NEXT`, never a subject read), and its ONLY subject read is the reconciliation probe, which is FENCING and MUST be leader-served `STREAM.MSG.GET` (§13.9 read service; an acked item leaves the WorkQueue, an in-flight one remains readable, which is exactly the §13.6 predicate, and a stale follower miss would re-arm settled work). Disabling Direct Get on EPW makes that leader-served requirement STRUCTURAL: no reader (including virtual-endpoint activation reconciliation, §13.6) can take the follower path even by mistake. This differs from EPF, which keeps `allow_direct=true` because it DOES have non-fencing subject readers (the §13.9 last-by-subject fact reads); EPF's fencing CAS-winner read opts into the leader by caller choice |
| `WFJ_<space>` stream | `cotal.<space>.wfj.*` (the workflow STEP JOURNAL, §14.4: **one subject per RUN, `cotal.<space>.wfj.<runId>`, not one per entry**) | Limits, file storage, **no `max_age`** and no finite count/byte limit that evicts (an evicted prefix is not a shorter journal, it is a run that re-performs effects it already performed, and a run that sleeps for a month resumes by re-reading it; retirement is by subject purge, deliberately); **`allow_direct=false`** (a resume must read its own predecessor's last appends, and Direct Get is follower-servable, so a stale miss there reads as "this step never ran"). Deliberately outside the `ep*` plane letters: the journal is a runtime layer over the control surface, not part of the endpoint contract. Every append is fenced by `Nats-Expected-Last-Subject-Sequence` on the run's own subject (§14.4); a run's driver holds publish on exactly its own run's subject plus a per-takeover replay durable filtered to it, and there is no space-wide `wfj.>` publish grant |
| (sessions: core-only, no stream) | `cotal.<space>.eps.>` | never captured; bounded in-memory window |
| `cotal_records_<space>` KV | records: the §13.7 core-kind key grammars (`svc`, `signer`, `handle`, `contracts`, `goal`, `cp`, `lease`, `lifecycle`, `govern`, `uid`, `policy`, `oblig`, and the §14 kinds `run`, `answer`, `notice`, `migration`) | per-key CAS; `.spec`/`.status`-split keys EXCEPT the unsplit atomic keys `lifecycle.<owner>.<actor>`, `govern.<endpoint>`, `uid.<lifecycleUid>`, `policy.<endpoint>.<digest-hex>`, and `oblig.>` (§13.1/§13.7/§13.8/§13.9); `allow_direct=true`, but the heads and every fencing read are leader-served `STREAM.MSG.GET` (§13.9 read service). **No age retention on authority keys:** `lifecycle` heads, `govern`, `uid` reservations, `policy` versions, and `oblig` rows are NEVER-DELETED (no grant permits DEL/PURGE; an age-evicted reservation would reopen UID reuse, an evicted obligation would orphan accepted work); a deletion marker on any of them refuses loudly as corruption, never as absence. **Shape is proved at bind, not assumed:** the stream MUST be primary (never a mirror/sourced copy) and MUST carry no bucket-wide silent-eviction limit (no `max_age`, no finite `max_msgs`/`max_bytes`: under `DiscardOld` a finite global limit evicts a prior authority key's latest row the moment an unrelated key is written); every trusted consumer of this store (the minting authority, the mapping reader, the mediator) verifies exactly this via `STREAM.INFO` when it binds and refuses to serve otherwise |
| `cotal_auth_<space>` KV | the credential ledger (`cred.<lifecycleUid>.<credentialId>` + issuance gates `gate.<lifecycleUid>` + the disjoint endpoint families `epgate.<endpoint>.<instanceId>` / `epcred.<endpoint>.<instanceId>.<credentialId>` + the staging family `stage.>` + source gates `srcgate.<issuerKeyId>.<id>` + lineage index `bysrc.…` + native-key issuance evidence `natkey.<userNkey>`, §13.1) + session ledger (`session.<sessionId>`, §13.6) | trusted auth path ONLY; no agent, endpoint, observer, admin, or host profile holds any grant (§13.9 matrix); **`allow_direct=false`** (every fence is a leader-served revision-pinned CAS write; Direct Get's follower/mirror reads would defeat read-your-writes, §13.1); CAS + monotonic states. **No bucket-wide age retention:** `gate.`, `epgate.`, `srcgate.`, and `session.` authority keys persist until their lifecycle/handle/session is explicitly terminal (an age-evicted `open` gate would silently reopen minting, or drop a `frozen`/`retired` fence); only `cred.`/`epcred.`/`bysrc.` rows carry a per-key TTL bounded by the credential TTL (NATS per-key message TTL, ≥ 2.12), never a bucket MaxAge; `stage.` rows follow their operation's retention, never a ledger row's. **Shape is proved at bind** (the records-store rule above, plus `allow_direct=false`): primary, un-mirrored, no bucket `max_age`, no finite `max_msgs`/`max_bytes`; the trusted auth path verifies this via `STREAM.INFO` when it binds and refuses to serve otherwise |
| `cotal_issued_<space>` KV | issued-authority evidence (§13.15): `v1.<owner>.<actor>.<uid>.<generation>` (immutable evidence), `attempt.v1.…` (the one-field attempt row), `bysource.v1.<sha256>.…` (the reverse index from a source gate to the issuances depending on it) | Limits, file storage, no stream-wide age eviction, **`allow_direct=false`** (every read is a fence); create-only evidence, revision-CAS attempt. **Bounded by per-message TTL:** `allow_msg_ttl=true` and no subject delete markers; each row carries its own TTL to its generation's horizon plus the retention margin (§13.15), and nothing else removes it, so no row goes while its generation can authorize anything (a run admitted under it keeps its ceiling in its admission, §14.8). A store without `allow_msg_ttl` predates bounded retention: every provisioner, issuer and resolver checks both stores' shape with `STREAM.INFO` when it binds and refuses it, before it reads or writes either, and it is recreated, never adopted. Immutability is BROKER-ENFORCED the way the EPC store's is: `allow_rollup_hdrs=false, deny_delete=true, deny_purge=true`, set once at creation and verified by every provisioner that binds, so a holder of the issuer's own key row cannot replace evidence or empty the bucket with a `Nats-Rollup` header, a message delete, or a purge |
| `cotal_accepted_<space>` KV | accepted rows (§13.15): `accepted.v1.<acceptedToken>`, one per issuance, written by the issuer at release | Limits, file storage, `allow_direct=true`: the client's per-key `DIRECT.GET` is the discovery read; create-only, with the same three broker-enforced flags and the same per-message TTL retention as the evidence store: a row lives until the horizon of the generation it names plus the retention margin |
| `cotal_admission_<space>` KV | run admissions and revocations (§14.8): `admission.v1.<endpoint>.<runId>`, `revoked.v1.<endpoint>.<runId>` | Limits, file storage, no age eviction, `allow_direct=false`; both keys create-only and the marker permanent, BROKER-ENFORCED by `allow_rollup_hdrs=false, deny_delete=true, deny_purge=true` (a run-admitter's own key row admits no `Nats-Rollup` replacement of the admission, and no purge empties another run's row); retained while the run, its program, its journal or its lineage is resumable |
| `EPC_<space>` stream | `cotal.<space>.epc.>` (content-addressed contract artifacts, one per digest subject, §13.7) | Limits, no age eviction (artifacts are permanent); create-only mediated publication (`Nats-Expected-Last-Subject-Sequence: 0`); `allow_direct=true` (the subject-scoped last-by-subject read IS the fetch path; non-fencing, verify-on-read); permanence is BROKER-ENFORCED: `deny_delete=true, deny_purge=true` (the broker rejects the message-delete and purge APIs even from a stream-API-holding principal). Permanence is the COMBINATION of these flags, the retention floor's no-early-removal rule (below: the flags alone stop delete/purge but not age eviction or a whole-stream teardown), verify-on-read pinning WHAT a subject carries, and the stream-management surface held by no profile (§13.9); no single flag makes deletion structurally impossible |

**Retention floor (one-use-identity facts).** A stream or bucket whose messages carry
one-use identity, that is decision facts realizing the §13.4 idempotency horizon, goal
terminal facts and tombstones (§13.6), receipt facts (§13.10), and the never-deleted
authority heads (`lifecycle`, `govern`, the auth-bucket gates), MUST retain every protected
message until its governing horizon, stated by OUTCOME: NO removal cause may drop a
protected fact early. That forbids not only age eviction below the horizon but every
conforming alternative that erases it while `MaxAge` still passes: a finite
`MaxMsgs`/`MaxBytes`/`MaxMsgsPerSubject` with `DiscardOld`, a per-message TTL,
rollup/compaction, or a retention-policy change; for these families finite count/byte
limits MUST fail loud or `DiscardNew` rather than evict protected history, and message TTL
and rollup MUST be disabled on protected subjects (a per-key TTL is permitted only on
non-protected keys, e.g. the auth bucket's `cred.`/`bysrc.` index rows above and the
issued-authority rows, whose TTL ends after their generation's horizon (§13.15), never on a
protected fact, head, or gate). NO principal, including operator, setup, and system tooling,
not only §13.9 profiles, may `MSG.DELETE`/`PURGE`, `STREAM.DELETE`, or issue a
`STREAM.UPDATE` that weakens any of these limits; the never-deleted heads and gates carry
an UNBOUNDED horizon. A KV writer MUST NOT publish a DEL/PURGE marker for a never-deleted
key, and a reader that encounters one treats it as corruption, never as absence. (Root can
always destroy a broker; such an act is explicitly non-conformant, not outside this
clause.) `CONSUMER.DELETE` is distinct and permitted: it removes a reader cursor and can
never mutate stored facts. Concretely: `EPF_<space>` retention ≥ max(idempotency horizon,
result retention, receipt retention), because the acceptance fact is the durable
reconstruction source for receipts, while the raw submission stream is age-evicted by
design.

Claim pools are pull consumers on `EPW` with `AckExplicit`, held **only by the pool's owning
endpoint** (§13.5): `ack_wait` is the broker's redelivery-to-owner timer and nothing more;
the authoritative lease token and deadline live in the owner's lease record, never in the
item value (stored bytes are work identity and input only), and the owner acks only after
the committed terminal state. Filtered replay of events/facts uses pinned single-filter
consumer creates (the CHAT-history containment mechanism, §8/§9). Timer scheduling is
**mediated** (§13.2, §13.9): instances publish only `.schedule` REQUESTS into the
schedules-disabled `EPT_REQ` stream, where a client-set `Nats-Schedule-Target` (or any
scheduling header) is inert bytes and the timer writer rejects a request carrying one, this
closes the ADR-51 confused deputy, in which a direct publisher confined only to "some
subject the schedules stream captures" could target ANOTHER instance's `.schedule` (installing
or replacing its schedule state, since schedule headers are copied to the target verbatim) or
its `.fire`. The timer writer alone publishes the authoritative schedule on `.armed`, with
`Nats-Schedule-Target` = the sibling `….fire` subject derived from the authenticated request
subject's own tokens; and **fire handling is the trusted seam** behind it, a `.fire`
consumer acts only on a fired message matching a current authoritative
schedule it owns (`timerId` + generation + deadline, §13.2) AND whose broker-authored
scheduler-origin header (`Nats-Scheduler`, the schedule's subject, set by the server on
fire) equals its own exact sibling `.armed` subject, discarding anything else as
forged. Replacement is the writer's same-subject publish on `.armed` (server rollup); fired
messages appear on `.fire` carrying `(timerId, generation)`.

### 13.13 Plane ownership (the sealed-scanner claim)

At most ONE authority plane per space may hold the sealed scanners (§13.9's seventh-round
seal). One process MAY hold the planes of several spaces, each with its own
claim row, scanner connections and fence; the exclusion below is per space. The scanners' serialization is process-local, so two same-space auth processes would
interleave the literal enumeration consumers' critical sections and return PARTIAL
enumerations: a drain declares quiescence over undrained obligations and the retirement
frontiers close over live work. The exclusion is broker-visible, not host-local:

- **The claim row.** One exact, never-deleted auth-KV key (`plane`, subject
  `$KV.cotal_auth_<space>.plane`) holds `{ v, generation, claimId, state: held | released,
  ledger, records, openedAt }`, where `ledger`/`records` are the two ownership-bearing sealed
  scanner connections' broker identities `(serverId, cid, userNkey)`. The barrier profile is
  the row's SOLE writer, at exact arity (never `plane.>`); reads are leader-served. The
  barrier's own identity is deliberately NOT in the row: barrier liveness is irrelevant to the
  literal consumers and could only falsely block a reclaim.
- **Open order.** Ensure stores; open BOTH candidate scanner connections NON-RECONNECTING (the
  tuples must be stable and disappearance must be final) and keep them INERT (no scan
  capability exists or escapes); take the claim by broker-atomic create (virgin key) or
  revision-CAS (a `released` row, or a `held` row proven dead as below). Only the WINNER
  constructs the branded scanners; a loser closes both candidates and refuses with
  operator-legible copy. The brief dual connected-credential window before the CAS is inside
  the trusted signing-seed residual; there is no dual SCAN authority because the capability
  does not exist before the win.
- **Plane credentials.** The two plane-owned scanner connections authenticate with
  NON-EXPIRING user JWTs. The separate host-private tool-result custody profile (§13.19)
  adds two more non-expiring, non-reconnecting connections, one reader and one writer.
  No plane claim is implied by custody. These are three profiles and four standing
  connections in total. For each, an expiring
  credential would have the broker hard-disconnect at expiry, and a renewal cannot be
  presented without the reconnect the non-reconnecting shape forbids — an expiry would fence
  the plane on a timer. The credentials never leave process memory, and the account signing
  seed co-resident in the same memory is strictly stronger authority, so the marginal
  exposure is the existing trusted-process residual class; revocation remains service-stop +
  seed rotation. Service stop closes owned sockets; a copied JWT and user seed remain usable
  until signing-key removal, no longer bounded by the ordinary 900-second credential expiry.
  Every other authority credential, including the short-lived tool-result CREATE provisioner,
  keeps the short-expiry + in-process-renewal boundary. Custody accepts no reconnect or
  re-adoption: any real loss, broker restart or upgrade included, leaves gate 1 permanently
  unavailable for that space until a separately authorized retirement/reprovision protocol exists.
- **Reclaim is liveness-only.** A `held` row is reclaimed only when BOTH claimed tuples are
  conclusively ABSENT under a COMPLETE connection sweep, adjudicated by the delivery daemon's
  read-only oracle over the privileged delivery-admin rail (the auth process holds no `$SYS`;
  the D5 rail split). The closed oracle verb takes exactly the two claimed tuples and returns
  two bound verdicts (`live | gone | unknown`) plus sweep completeness, echoing the queried
  identities; any live, unknown, incomplete, malformed, or foreign-echo answer REFUSES the
  takeover (at most one plane: dual-refuse is safe, dual-proceed is not). There is NO TTL, NO
  heartbeat, and NO "did the last sealed scan finish" bit: a mid-scan crash drops the
  non-reconnecting connections, a complete sweep proves them gone, and the successor's
  fail-closed pre-clean (§13.9) makes its full re-scan safe. A paused-but-live process still
  holds its TCP connections and therefore still holds the plane (no pause hazard).
- **The single-server proof.** Connection absence alone cannot distinguish a RESTARTED
  claimed server (`server_id` is per-broker-run; genuinely gone, and requiring its reply
  forever would turn every whole-stack crash into a permanent reclaim wedge) from a
  PARTITIONED one (live, unreachable; treating its absence as death authorizes a split-brain
  steal). A `gone` verdict is therefore valid ONLY under the single-nats-server-process
  boundary, proven per observation from the responding server's OWN topology declaration in
  the `$SYS` reply envelope — never inferred from which servers happened to reply: every
  reply must declare NO cluster membership and exactly one distinct server may have replied.
  Any cluster self-report, multi-server observation, or reply without the declaration reads
  `unknown` and refuses. Only a SUCCESSFUL, well-formed page counts toward the sweep: a reply
  carrying an API error, a malformed or empty server envelope, a non-string cluster
  declaration, an envelope/data server-id mismatch, or a structurally incomplete data page
  poisons the whole observation (every verdict `unknown`). Each sweep's reply inbox carries a
  per-call collision-resistant nonce, so concurrent sweeps can never satisfy or falsely
  complete each other's rounds; and the auth plane closed-parses the oracle's result (exact
  keys at every level) before reasoning over it. NAMED residuals: a leafnode- or
  gateway-extended account is outside the cluster self-report, so such topologies are out of
  contract for the space's account; a backup restored onto a fresh broker can present a
  still-running foreign predecessor's `serverId` as dead. A clustered/multi-server deployment
  requires an authoritative server incarnation/roster authority in place of this proof.
- **Holding invariant.** The winner re-validates the claim (state `held`, its `claimId`, its
  `generation`, AND both pinned scanner tuples — a row rewrite preserving the identifiers but
  swapping a tuple is a lost claim, never "still ours") BEFORE every sealed scan (refuse to
  enumerate) and AFTER it (discard the enumeration), inside the serialized critical section.
  An owned scanner disconnect is a FENCING event, and the fence is FATAL to the WHOLE
  authority plane: scan exposure is invalidated immediately, the sibling closes, every
  authority operation (connect authorization, credential mint) refuses from that moment, and
  the service goes DOWN loud rather than serving from a half-dead plane a successor may be
  reclaiming (in a process serving several spaces, that space's service goes down and the
  others' planes are unaffected); a still-live sibling correctly blocks a successor until it is closed or proven
  absent.
- **Clean close.** Scan-capable clients close FIRST, then the row CASes `held → released`
  (never released while either scanner can still act), then the barrier. A crash leaves
  `held`; the successor reclaims through the oracle. A `released` row is claimed without an
  oracle round. A close whose release did not commit (the row is no longer this plane's, or
  the write failed) still closes the barrier and then reports the failure to its caller.
- **Operator faces.** The three refusal states carry DISTINCT copy: a live peer ("stop the
  other auth process", with the space and connection identities), an inconclusive observation
  (fail-safe wait/retry wording that never says "stop the other process"; when the oracle rail
  is down it names the delivery daemon and the restart order), and a mid-life scanner death
  (a deliberate fail-closed stop naming the restart path). An unparseable claim row refuses
  loudly and is never overwritten automatically. Every claim refusal also carries the
  `ai.cotal.auth.plane-claim-refused` detail (§13.3), whose `reason` names the state
  (`corrupt`, `live-peer`, `unknown`, `concurrent`, `fenced`, `released`, `lost`), so a host
  never parses the copy to tell contention from corruption.
- **Host belt.** Launchers additionally claim an exclusive per-space pidfile, published
  ATOMICALLY and PRE-POPULATED: the claimant writes its pid to a unique temp inode, then
  publishes it as the slot with an atomic no-overwrite `link(2)` — no create-then-write window
  exists for a sibling to misread, and an empty slot is impossible to publish. A live holder
  is yielded to; a provably dead holder's slot — and an empty (pre-protocol crash shape) one —
  is reclaimed exactly once; unattributable content is never stolen. A cheap belt only, never
  the exclusion.

### 13.14 Conformance (control surface)

A conformant endpoint (v0.4) MUST:

1. Serve only under a credential whose serve grants match its registered name, stable
   instance id, and registered command set (publish-side grants pinned to the current
   epoch); register its service record before serving; advance the epoch by CAS on takeover
   and stop serving when superseded; a takeover is complete only after the §13.1 barrier
   (revoke + cluster-verified eviction of the superseded credential).
2. Answer `describe` authoritatively, intersected only against the trusted authorization view
   (or declared-public), failing closed when that view is unavailable.
3. Publish contract artifacts content-addressed and immutable; validate args/replies at
   runtime within the schema profile and budgets.
4. Reply only on the reply rail derived from the authenticated request subject; ignore
   payload/transport reply targets; let attribution ride the reply subject.
5. Enforce the envelope invariants (version/op/class/target/sender, catalog codes, monotonic
   attenuation); treat the subject, never the body, as the authorization boundary; resolve
   targets by `(alias, lifecycleUid)` against current mappings immediately before effect.
6. Route effects by delivery class; journaled effects only from canonical accepted facts
   through the mediated writer; fingerprint-bind ids first-wins; hold the declared horizons,
   retentions, and floors.
7. Validate every Cotal-owned commit through the mediated path (fencing token + unexpired
   lease + lifecycle + epoch as applicable); lose CAS loudly.
8. Implement advertised composites per §13.6: the single action vocabulary, authorization
   linearized at acceptance, one-use resumes, generation- and scheduler-origin-validated
   timers (a fire counts only against its own sibling `.armed`, §13.12) with durable
   reconciliation, fail-closed governed traits, bounded sessions.
9. Fail loud below the broker version floor (from the pre-auth INFO), with bounded
   reconnects and the named pre-auth-drop diagnostic (§13.12); the `max_control_line` floor
   is asserted by operator tooling (§13.12), never by the client, which cannot inspect it.
10. Connect successfully while presenting the normative maximum-capability credential
    fixture for its profile (§13.9), the only test that exercises the control-line bound.

A conformant caller (v0.4) MUST: hold a lifecycle-pinned credential and never present another
lifecycle's artifacts; choose ids/goalIds/nonces within the token grammar and the 1024-byte
subject bound and reuse ids only per the idempotency rules; declare `class` and
`replyExpected` and honor `contract-mismatch`/`conflict`; freeze scatter expectations from the
registry and classify partial results; verify digests of fetched artifacts and signed
artifacts against the anchor registry, failing closed; refuse to resolve a **describe descriptor**
whose `protocol.v` it does not implement (the marker rides the descriptor and the service record,
never the cluster document, which carries no `protocol`), and never automatically repeat a `write`
command (§13.7) — whatever `id` the re-issue carries — except on an outcome that proves
non-execution (§13.3).

A process that serves the principal route (§13.21) holds items 1 to 4 in this form:

1. Serve only its own principal, lifecycle UID and runtime id: subscribe its own head and drop,
   with no reply, a request whose head is not this process.
2. Answer `describe` from the fixed cluster, the same answer for every caller.
3. Pin digests: serve the core-defined contract and refuse a request whose digests are not the
   served revision's (`contract-mismatch`), validating args and replies at runtime.
4. Reply only on the `prin-reply` subject derived from this process and the request's caller and
   nonce, never on a transport or payload reply target, and never publish on the sentinel.

A caller on the principal route trusts the broker's no-responders status only on its sentinel, drops
a stored message on its reply read, and accepts a reply only on the subject the addressed process
derives, waiting past a message under any other head (§13.21).

### 13.15 Issued authority

The caller triple (§13.1) says WHO is calling. It does not say what the credential they are
calling with was granted, and a host that performs an effect on a caller's behalf needs that:
the ceiling as the issuer accepted it, immutable, and bound to the request by the broker rather
than by anything the caller or a mutable ledger says. This section defines that binding.

**The reference.** An issued authority is `{ space, owner, actor, uid, generation }`: the
caller triple plus a **generation**, 32 lowercase hex characters. The first 8 are the
generation's **horizon**, the unix second at and after which it authorizes nothing, in big-endian
hex; the last 24 are issuer-chosen entropy (96 bits). A generation is an identifier, never a
bearer secret. It is chosen by the issuer, never by the client, and is never reused: a reference
is created once or refused. The horizon rides the generation, so the broker pins it on the
request subject with the rest of the rail, and nothing written to a store can move it.

**The rail.** An issued credential's request-publish and reply-subscribe rows ride the
versioned rail (§13.2), with its generation pinned literally beside its triple. A request
arriving on `ep.v1` therefore carries a broker-confined generation, and a request arriving on
the legacy rail carries none. A body field, a header, or a policy reference supplied by the
caller establishes no binding.

**Issuance.** Before an issued credential's material is returned, the issuer MUST persist its
**evidence** in `cotal_issued_<space>`: `{ version: 1, ref, sources, permissions, expiresAt? }`,
where `permissions` is the credential's final effective permission ceiling (publish and
subscribe, each an explicit `all`, `none` or `patterns` allow plus a deny list, imported from the
native permission fragment so an omitted list can never read as a narrow one) and `sources` are
the gate coordinates the issuance depends on. `expiresAt`, when present, is no later than the
generation's horizon. Issuance is `prepare → release`: the evidence and
a `prepared` attempt row are written create-only, the issuer performs its own finalization, and
the attempt row is CAS-advanced to `active` at the revision the prepare observed. A prepare that
loses its create is refused; a release whose CAS loses is `aborted`. The evidence store is
append-only at the broker (§13.12: unlimited per-key history, no rollup header, no message delete,
no purge; a row ends only by its own TTL, below), and the evidence and source-index rows are read as the FIRST message on their key, so a
later write on the same key by a holder of the issuer's bucket-wide row is inert to every
resolver; only the attempt row advances, by CAS. The issuer also writes the
**accepted row** (`cotal_accepted_<space>`, keyed by a token the launching party chose) naming the
reference, create-only. A client learns which generation it was bound under by reading that one
row over a per-key `DIRECT.GET` grant its ceiling carries; it never trusts what it proposed or
what a file says, and it refuses a row naming another owner, actor or lifecycle.

**Retention.** Every row of a generation in either store (its evidence, each attempt state, each
source-index row and its accepted row) is written with a per-message TTL (`Nats-TTL`) that keeps
it until the generation's horizon plus a retention margin of 60 seconds, and no longer. Nothing
else removes it. No resolution, renewal or retirement reads or writes a generation's keys at or
after its horizon; it refuses the generation as expired first. A key the broker removed, and
anything later written on it, is therefore never read as that generation's row. The margin
covers the clock difference between a writer, the broker and a reader. It need not cover how long
a resolution takes, because the horizon is checked again after the last read. A credential minted
on a generation by a static issuer (a static incarnation's credential, an operator instrument)
expires no later than the horizon. A static incarnation's generation has a horizon 30 days after
its issuance; each renewal of its credential is capped at it, none is minted at or after it, and
the incarnation is respawned to continue. An agent seat a terminal starts on a static space (a
foreground spawn, a bare join, a personal conversation's connection) is issued against its own §13.1 lifecycle, activated before the mint
with `terminal` as its minting authority. Its generation's horizon is the expiry the person set, or
the furthest a generation can name (`0xffffffff`, 2106-02-07); its credential expires with it and is
never renewed. When the seat leaves cleanly the terminal retires the lifecycle, retiring its
issuances with the gate frozen, as a static terminal does. A seat that ends without a clean exit
leaves its gate open, so its evidence resolves until its horizon. A run admitted under a generation keeps its ceiling in
its admission (§14.8), so removing the generation's rows after the horizon ends no run.

**Renewal.** A renewal of an issued credential keeps its generation only when the ceiling being
minted is byte-identical (RFC 8785) to the recorded evidence; a changed ceiling is refused as a
renewal and is a fresh issuance on a fresh generation, which the client adopts only through a
new connection. Refreshing a credential file never switches the generation of an already
connected transport. A renewal at or after the generation's horizon is refused before the store is
read. A static `agent` credential's principal-route serve rows (§13.21) are fixed at its first
issuance: a renewal carries them only when the recorded evidence does, so a credential issued before
the rows existed renews byte-identical and its agent does not serve until it is respawned.

**Resolution.** A host that admits an effect under an issued authority resolves it: the
generation is before its horizon, the evidence exists, the attempt row is `active`, the evidence
is unexpired, every source is live, a second read of the attempt row returns the same revision,
and the generation is still before its horizon after that read. Any other outcome refuses. A
retirement of a generation at or past its horizon writes nothing, since every reader already
refuses it. The
one source shape this revision issues against is a static incarnation's credential ledger family
(`cred.<lifecycleUid>` on `cotal_auth_<space>`), whose liveness is its issuance gate not being
`retired`; a lifecycle terminal retires every issuance indexed to that family
(`bysource.v1.…`), so a retired incarnation's generations refuse to resolve afterwards.

**User-auth issuance.** On a user-auth space the issuer of an eligible actor's `manager-caller`
view connection is the auth service, at its callout, and the material is the user JWT the callout
returns. Interactive rows retain their issuance path. A managed-agent row is eligible only when its
current persona-derived scope contains `run` AND a fresh read of its direct parent principal's row
finds `run` in that same owner's current grant. An admin parent's containment bypass is not a `run`
grant. A missing, malformed, foreign-owner or no-run parent grants no issuance. The existing
`authorizeManagerCaller` instance gate and `VIEW_REQUIRED_SCOPE` remain unchanged. No request kind,
view, signer or authority door is added, and ordinary command grants still derive from signed
`act.scope`, contained against the current child row. The issued view carries the per-key
accepted-row read beside its instance-pinned rows. It chooses
the generation, whose horizon is the bearer's expiry, persists evidence whose permissions are the set it signs and whose one source is
that row, `{ space, bucket: "cotal_actors_<space>", key: "actor.<owner>.<actor>.<lifecycleUid>" }`,
releases it, and writes the accepted row, all before it returns the JWT. The accepted token is the
first 32 lowercase hex characters of SHA-256 over `"cotal.accepted.v1\0"` followed by the
connection's inbox name: the client chose the name and derives the token from it, and no token is
read from a request body. The source is live while the auth service's actor ledger holds a row for
that owner and actor carrying that lifecycle UID; a revoked row, or a re-grant under another UID, is
a dead source at the next resolution. Only the auth service attests this shape; every other host
refuses it as a coordinate it cannot attest. A reconnect under the same nonce finds the existing
accepted row. When the row names the same triple, the generation is before its horizon, and the
ceiling being minted is byte-identical to the recorded evidence, the callout renews that generation; otherwise it refuses the connect, and the
client adopts a fresh generation only through a new connection under a new nonce. A managed
issuance's single source is the child's own actor row and lifecycle, not its parent. A managed seat
missing either eligibility predicate keeps the legacy manager-caller mint for ordinary commands,
and `run-start` refuses with `permission-denied`. Without a signed `run` capability the broker
refuses the publish. With signed `run` but no eligible parent, the manager returns
`ai.cotal.ep.unbound-caller-authority`. Failed
issuance never retries on the legacy rail. The `agent` profile and every other view keep that rail,
apart from a listing generation's rows (below).

**Listing issuance.** A credential on the legacy rail MAY carry one **listing generation**. It lets
the credential ask the registry's `endpoints` question (§13.20) on the versioned rail. The issuer
adds three baseline rows: the request publish for `registry` `endpoints` on the `one` route
of `ep.v1` under the listing generation, the reply subscribe on that caller's own `ep.v1` reply rail,
and the per-key `DIRECT.GET` of the listing's accepted row. That row's token is the first 32
lowercase hex characters of SHA-256 over `"cotal.listing.v1\0"`, the connection id, `"\0"`, and the
horizon in decimal. The connection id is the credential's nkey on a static mint and the inbox name
at a user-auth callout. The horizon is the credential's expiry on a static mint and the bearer's
expiry at the callout, so a credential without an expiry carries no listing generation. The issuer
writes the evidence, attempt row and accepted row as for any issuance, and the evidence records the
credential's complete ceiling, its legacy rows included. When the accepted row already exists, the
issuer reuses its generation only if the row names the same triple, the generation is still active
and before its horizon, and the ceiling being minted is byte-identical to the recorded evidence.
Otherwise it mints the credential without the listing rows.
It never replaces a row, and it never refuses a credential for this reason. A client finds its
listing generation by deriving the token from the credential its connection presented and reading
the row; a credential that holds no grant for that read has no listing generation. An issued
credential MAY instead carry the `endpoints` request row on its own generation. Whether it does is
fixed at its first issuance, so a renewal of a credential issued without it stays byte-identical.
An issued credential without that row has no listing generation either. A client reports any
credential whose `endpoints` request publish the broker refuses as having no listing binding.

For channel display labels (§13.24), a user-auth credential that has a ledger row and holds `tags`
also holds the five `auth` request rows of `label-add`, `label-remove`, `label-set`, `label-list` and
`label-list-many` on that listing generation. A principal with no ledger row, such as a chat session,
receives none of these rows. A credential of an interactive grant with `admin` also holds the sixth
row, `label-purge`, and the `channel-purger` view holds that one row and no other label row. The generation binds the exact actor
grant and root credential. Reuse requires matching sources as well as an identical ceiling.
Static credentials and elevated user-auth views other than `channel-purger` do not receive the label request rows.

**Platform-owned user supervisor.** A trusted host composition MAY issue the closed manager-service
registration material for one ordinary derived owner without that owner's IdP proof. This is an
in-process administrative door, not a user-token exchange. Its recorded assignment MUST name one
owner, space, account, manager instance, lifecycle UID, revision and finite expiry, and MUST carry
only `supervise`. The host MUST authenticate platform-admin authority and re-read the assignment
on every request. The worker's door MUST be bound to that owner and refuse another owner by name.
It MUST NOT export an administrative bearer, signer, mint surface, human exchange or cross-owner
enrollment. The existing fixed manager actors, public nkeys and registration proof remain unchanged.

The host MUST cap every returned credential at the assignment expiry and refuse issuance after the
assignment ends. The supervisor and executor registration ceilings MUST be persisted through the
existing issued evidence and accepted-row stores before material is returned, with expiry as their
recorded lifetime and as their generation's horizon. The recorded permission set MUST be byte-identical to the native permission set
signed by the authority plane at issuance and every renewal. Renewal MUST resolve and confirm the
original ceiling and MUST NOT widen it. These JWTs are signed by the authority plane, not the
user-token callout. These registration
credentials hold no caller rail, so no generation claim is added to their request subjects. The
other standing duties retain their endpoint gate and credential-family protocol.

When the platform ends an assignment, the host MUST record it `ended` and then end its issuance at
the authority plane. Ending retires the instance's manager gate (`retired`, op kind `retirement`)
and retires the issued supervisor and executor generations. Both are terminal rows. From then on,
every door that accepts this material MUST refuse it by name, even when the material has not
expired. Stock registration refuses on the retired gate. Prepare, activate, `renew` and
`renewStandingBundle` refuse on the retired generation, read on every call before anything is
signed, so a stale host read that still reports the assignment `assigned` reopens nothing. The
door reports `platform supervisor assignment for owner <owner> has ended`. The material's own
broker connection lives until its capped expiry: its gate row is writable under its own grant, so
a client that bypasses stock registration can still rewrite that one row. Live eviction remains the
host's retirement barrier.

**Delegation bound.** On a static space, a manager that mints a credential for an agent a caller
spawned MUST first resolve that caller's issued authority and bound the grant it hands on against
the evidence. The grant is every channel the helper may read, its subscribe set included,
every channel it may post to, its role, every capability token, and every endpoint command its
persona names (§13.7). Each part is projected through the agent
mint at the spawner's own coordinate, the projection of an empty grant is subtracted, and every
remaining row MUST be covered by the evidence's `permissions` with no overlapping deny. A part
whose projection adds no row is refused, so a token no agent mint maps is never read as an empty
grant. `run` carries the whole `spawn` set, so a `run` holder may hand on `spawn`. A role, and a
`role:<r>` token, project to the rows that bind the role's task-queue durable and take the requests
it delivers (§8.1). An agent mint grants those rows for the agent's own role and for each
`role:<r>` token in its capabilities, so a spawner hands on a role it was given either way. An
endpoint command projects to the request rows an agent
mint grants for its caller capability, with the reply rail and, for a goal-bearing command, the
progress read, so a spawner hands on a command only when its own credential carries the same request
row; a spawner whose grant pins one instance cannot hand on the class command. An instance-pinned
entry projects to that instance's request row and its `describe` row, so a spawner hands it on only
when its credential carries both; a class grant covers neither, and one instance does not cover
another. This is row containment, not the handle containment of §13.6, which lets a child pin an
instance under a class grant. A manager minting a helper's standing grant under this bound confers
no authority in the sense of §13.3: that sentence is about envelope content and the `auth` slot,
whose conferral exists only as trusted redemption. A static agent mint MUST refuse a third-party
endpoint capability with a `target` or `journal`, on issue and on renewal: the static lifecycle
terminal has no obligation drain (§13.1), and an untargeted request keys the `ep` sentinel, which no
retirement drain reads (the `oblig` record, §13.7), so a retired caller leaves nothing that drain
would settle. The rule does not cover a reference endpoint (§13.2), which it tells apart by its
single-label name, whatever command the row names. The reference-endpoint rows an instance-pinned
caller passes are the manager's own, the ones the `spawn`, `run` and `admin` capabilities carry, and
the persona field refuses a single-label name, so the hand-on path never reaches that exemption. The static
terminal revokes the helper's ledger rows and evicts its live connections, but a static credential
copied off disk before the despawn stays valid until it expires, up to the managed credential's
lifetime after its last renewal, and can reconnect and call the endpoint commands it carries. This
is a known gap against the enforced revocation §13.1 requires, the same one every static credential
has, not a way of meeting it, and handing a helper endpoint commands widens what such a copy can
call. The helper's own
event channel is minted after allocation, keyed on a principal that does not exist when the bound
runs, so it is measured as the spawner's own: a spawn that arms the helper's event plane is within
only when the evidence permits a publish on the spawner's own event channel. A caller whose
authority does not resolve, a legacy-rail caller included, hands on no grant: a spawn that names
any part is refused. Two callers are exempt. One is an operator instrument, whose evidence has no
`sources` and does not permit a publish on its own presence key, which every agent mint carries.
The other is a spawner whose evidence holds the admin set. A spawn the manager starts on its own
behalf, with no caller, is not bounded. A spawn a hosted workflow run makes is bounded by the run's
admission instead of by the driver's own credential (§14.8). A refusal names each part it refuses
and happens before any name, credential or durable exists. A user-auth space bounds the same grant
on its actor ledger, at the managed row's write and at every bearer exchange. There a scope token is
within when the spawner's scope lists it, or when it is `spawn` and the scope lists `run`, and a
role needs the spawner's scope to list `role:<r>`. On a user-auth space a `role:<r>` scope token
mints no task-queue row: the agent binds only its row's own role. Endpoint commands are not part of
a user-auth grant: endpoint access there comes from the service owner's caller grants, which a spawn
cannot write, so the manager refuses a persona that names `endpoints` (§13.7).

**Compatibility.** A command whose semantics require the binding (this revision: `run-start`
and `run-cancel`, §14.8, and `run-start-keyed` and `run-submission-status`, §14) MUST refuse a legacy-rail request
with `permission-denied` carrying the detail kind
`ai.cotal.ep.unbound-caller-authority` naming the caller triple, never route it through the
host's own authority. The signerless resume and answer restrictions in §14.8 also apply, including
the managed-seat legacy answer exception. On a space with a permission system the registry's
`endpoints` command (§13.20) refuses a legacy-rail request the same way. Commands without these
restrictions serve both rails. Origin (that a request on
a generation-pinned subject was published by the grant holder) is a property of the grant set,
not of this section: no peer-held profile pairs a write with a raw stream read on one stream, and
mediated reads remain the remedy.

### 13.16 Delegated user intent

A host platform that runs a `platform-control` service view MAY let that view's manager (the
holder) execute one launch or one retirement that a signed-in user asked for, while the intent and
the resulting agent stay the user's. This subsection adds no exchange view, profile, holder grant or
standing delegation, and changes no other clause. A host that does not implement the
`platform-control` service view, or holds no intent store, MUST refuse both requests below as
`unimplemented`, and stock dispatch MUST refuse both kinds as `unimplemented`.

**Admission.** A user admits an intent with one closed `delegated-user-intent` request on the host's
authenticated human route, the transport the `manager-service` typed requests use. The host MUST
verify the user's IdP token, derive the owner from the verified subject as it does for a signed-in
human, and read the named actor's ledger row fresh; the row MUST carry `spawn`. The host MUST NOT
store, forward or record the token, and MUST NOT read, require, synthesize or write `supervise`. The
request carries the space, the assigned account public key, the user's actor, one platform control
instance id, a request id, and one operation: `launch` with one managed-agent enrollment target
minus its token digest, or `retire` with one `{ owner, actor, lifecycleUid }`. An unknown field,
including an owner, IdP token, scope, serve epoch or token digest, MUST be refused as `bad-request`
with no effect. For a launch, the host MUST read the account's platform-control assignment and that
instance's manager gate fresh and refuse unless the assignment is `assigned` for this account and
names that instance and the gate is open under the platform serve principal, and the requested scope and channel lists MUST lie within
the user's actor row under the managed-agent envelope rule. For a retirement, the target owner MUST
equal the derived owner, and the target lifecycle MUST be one that the host's own record shows a
delegated launch on that instance produced and enrolled, for a launch target whose actor equals the
retirement target's actor; the host MUST compare the launch's target actor, never the user actor
that admitted the launch. Any other lifecycle MUST be refused. The host generates
the intent id from at least 128 bits of entropy, never from caller input. It binds the account, the
instance id, the assignment's lifecycle UID and revision, the gate's process epoch (null for a
retirement whose launching holder is gone), the one target, the user's principal `<owner>.<actor>`
as parent, and an expiry at most 300 seconds ahead, and creates the record create-only.

**Execution.** The holder executes an intent with one closed
`manager-delegated-user-intent-execution` request on the host platform's own route for that holder;
the `platform-control` envelope does not carry this kind and refuses it as an unknown kind. The
request names the intent id, the space, the fixed `cli` actor constant that keys the registration
proof, the account, the assignment revision, the instance id, the manager lifecycle UID, the serve
epoch, the registration proof, the identities, and one target: the launch target's actor with the
SHA-256 digest of an actor token the holder generated, or the retirement's `{ owner, actor,
lifecycleUid }`. The host MUST read the record fresh and refuse as `failed-precondition` an absent
record, an admitted record past its expiry, and a consumed record unless the request is a retry of
the execution that consumed it (below). It MUST refuse as `permission-denied` any difference from
the record in account, instance id, manager lifecycle UID, assignment revision, operation, serve
epoch or target. It MUST re-read the assignment and refuse as `permission-denied` one that is
absent, revoked, or differs from the record in space, account, instance id, manager lifecycle UID or
assignment revision. It MUST re-read the gate, refuse a gate whose principal is not the platform
serve principal, refuse a gate epoch other than the request's as `conflict`, and require the
host-keyed current registration proof. Every check completes before any effect. The host then MUST
CAS the record from `admitted` to `consumed` at the revision it read, and that same write MUST pin
the execution: the request id, the serve epoch, the lifecycle UID (host-selected before the CAS for
a launch, the target's for a retirement), the launch's token digest or the retirement's
operation id, and the host incarnation `{ instanceId, processEpoch }` that executes it. A lost CAS is `conflict` and nothing is enrolled or retired. Because the reads are not
fences (§13.1), the host MUST repeat the assignment and gate checks for a launch after the CAS and
before any effect, and on a refusal MUST compensate the launch (below) before it ends the record
`aborted`; a change that lands after that second read is ordered after the execution. An intent
executes at most once and confers nothing after it executes.

**Recovery.** From the CAS on, the host owns the pinned execution, whoever presented it. It MUST
drive every consumed record to one outcome, `enrolled`, `retired` or `aborted`, at the pinned
lifecycle UID, including after a restart or a lost answer. For a launch, the host's first effect
after the post-CAS checks MUST be the issuance activation of the alias at the pinned lifecycle UID
(§13.1), before any ledger row or durable, so that UID has an active head and an open issuance gate
before anything is granted under it. Every launch that ends without `enrolled` after its consuming
CAS MUST be compensated before it is marked `aborted`, whichever flight observed the refusal,
because a flight that resumes the execution cannot tell whether an earlier flight began the
activation: the retirement sequence below at that UID, with that UID's activation completed or
adopted immediately before the terminal barrier. Before that activation the compensator MUST read
the head and the issuance gate at that UID. Once a retirement there has begun, because the head is
retiring or retired at that UID or the gate is frozen or retired by `managedRetirementOpId` of that
UID, the compensator MUST NOT run or adopt an activation and MUST go to the terminal barrier, which
resumes that operation from its durable intent.
Only the barrier's answer that the lifecycle is retired at that UID is terminal confirmation; a
not-started answer MUST NOT be read as one. When that activation is refused because the alias is
active or retiring at another UID, the record MUST keep no outcome and the compensation MUST be
retried. A request
whose request id and serve epoch, and a launch's token digest, equal the pin is a retry of that
execution: it passes the same checks except the consumed state, writes no second CAS, and MUST
receive that execution's answer. The alias stays held until the record has an outcome, and after a
sweeper's claim until the release below.
The host MUST run each execution in one in-process flight keyed by the intent id, and a retry MUST
join that flight or read the record's outcome; a retry MUST NOT run the post-CAS checks, the
enrollment writer or the retirement sequence itself. Every record write after the consuming CAS
MUST be a revision-pinned CAS, and a flight MUST answer only from an outcome its own write set or
from the outcome it reads after that write lost, never with material it did not commit. Recovery
follows the executor and sweeper roles of §13.7. Only the pinned incarnation is the executor, and
only the executor MAY run the enrollment writer for the record. Any other incarnation, including
the same instance after a restart advanced its process epoch, is a sweeper. A sweeper MAY act only
on a consumed record with no outcome whose executor it believes gone, because that instance's
serving issuance gate is absent, not open or at another process epoch. It MUST first claim the
record with a revision-pinned CAS that names its own incarnation and changes nothing else, and
MAY then take only the terminal edge that removes authority: the compensation above, then
`aborted`, for a launch, or the retirement sequence below, then `retired`, for a retirement. The
sequence's terminal barrier freezes the issuance gate at that UID before it retires the lifecycle
(§13.1), so an executor that a wrong belief left running can mint nothing there and cannot set the
outcome. A consumed record holds its target alias `(owner, actor)` from the consuming CAS, and an
outcome its executor writes releases it. After a sweeper's claim the alias MUST stay held after the
outcome until the executor's own flight, having stopped before any further effect and revoked any
grant at the pinned UID, records the release, or until an operator releases it by hand; no door
releases it. Before each effect and before its outcome write, the executor MUST re-read the record
and stop on a claim it did not write. While an alias is held, the host MUST refuse a launch
admission for it and MUST refuse, from either enrollment door, any enrollment of it other than the
holding execution's own, as `failed-precondition` with no write.

**Ownership.** A delegated launch MUST be enrolled under the record's owner with the record's
parent, through the same writer, managed-agent envelope walk, lifecycle-keyed durables and
membership the host uses for that user's own managed-agent enrollment, with the host selecting the
lifecycle UID. It MUST NOT be enrolled under a platform owner token or any owner other than the
record's, and the manager MUST refuse material naming another owner. The holder is not on the
agent's delegation chain and gains no ledger row, scope or grant from the launch.

**Retirement.** A delegated retirement runs in order: revoke the managed grant at the target
lifecycle UID only and complete the resumable release with that UID unchanged; close the provider
handle the host's runtime record holds for that UID, holding the alias while that record is
`create-unknown`; run the auth-owned terminal barrier with `managedRetirementOpId(lifecycleUid)`
through the same operation the host's managed retirement door runs; free the alias only after
terminal confirmation. The launching holder is gone when its assignment is absent, revoked or at
another revision, its gate is not open, or its gate epoch is not the launch's. A retirement admitted
while the launching holder is gone is bound to no live epoch, and the host MUST execute it itself
through the same sequence; a retirement bound to a holder that is gone before it executes expires
unexecuted. Once a holder's execution has consumed a record, the host MUST finish the sequence
whether or not the holder remains. A failed or uncertain step keeps the alias held, and a retry is
the same operation.

**What stays.** Under the `platform-control` view itself the holder still enrolls, retires,
validates and authorizes only same-owner descendants, and a `u_` principal's spawn request or admin
authorization against a platform manager is refused as before. A spawn the holder starts without a
consumed intent is not delegated and gains nothing from this subsection. A delegated agent MUST NOT
be restarted or launched again from a consumed intent. A host MAY support rebinding the same child
after a holder restart through §13.18. This does not authorize another enrollment or handoff.

### 13.17 Managed lifecycle handoff

This section is additive. It covers one case: a managed
agent already enrolled through the §13.1 managed-agent enrollment operation, whose child runs where
the enrolling manager's filesystem is not visible (a sandbox, a container, another host).

**One enrollment.** The child MUST NOT request enrollment, agent provisioning, or an enrollment
redeem, and MUST NOT mint an actor token or a lifecycle UID. It presents the lifecycle UID the host
selected at enrollment. A launch that needs any other UID or token is a new enrollment, not a
handoff.

**Custody.** The raw actor token stays in the custody of the manager that generated it until that
manager releases it to the lifecycle's own child, and only to that child. The manager MUST NOT send
it to the host or to any party other than the runtime transport that delivers it into that child,
and the host's ledger keeps only its SHA-256 digest. The manager MUST NOT copy, link, or name any
file from its own workspace, secret store, launch material, or temporary directory into the child.

**The handoff.** The manager releases one closed handoff document, `kind`
`cotal-managed-handoff/v1`, carrying by value: `space`, `owner`, `actor`, `lifecycleUid`, `server`,
`tlsRequired`, `authProvider`, `idp { url, issuer, audience }`, `exchangeUrl` (the enrollment's pinned
exchange base), `sentinelCreds`, `actorToken`, `subscribe`, `allowSubscribe`, `allowPublish`, and an
optional `policy { events: "required" }`. It MUST NOT carry a signing seed or key, an issuer or
callout record, the auth service's loopback capability, the owner-derivation secret, a provisioner,
deprovisioner, delivery, membership, supervisor, or other manager credential, a control token, or a
path on the manager's filesystem. A reader MUST refuse an unknown field. The runtime delivers the
document into the child as one private (0600) file named by `COTAL_MANAGED_HANDOFF_FILE`, never in
argv or in an inherited environment value, alongside `COTAL_MANAGER_INSTANCE` naming the launching
manager. The child's entry point MUST read the file into memory,
remove it, and drop the variable before it does anything else, including parsing or refusing its
own arguments, printing help, loading extensions, or refusing an unsupported runtime version, so
every outcome leaves no file. It MUST NOT forward the variable or the file into any process it starts.

**Refusal before any plane.** The runtime passes the expected `space`, `owner`, `actor`, and
`lifecycleUid` beside the file and sets `COTAL_MANAGER_INSTANCE` to the launching manager's
instance id. The child MUST refuse, before any broker connection and before any exchange request,
when `COTAL_MANAGER_INSTANCE` is absent (`COTAL_MANAGED_HANDOFF_FILE requires
COTAL_MANAGER_INSTANCE`) or malformed, or when the handoff's values differ from them or the
document is malformed. A newer CLI child under an older manager or runtime that omits
`COTAL_MANAGER_INSTANCE` therefore refuses every delegated launch, so managers and the CLI must be
upgraded together. A refusal MUST NOT echo the document's contents.

**Launch choices.** The manager MUST refuse, before enrollment, a spawn choice that only its own host
can honour, such as resuming a session held on that host, a working directory on its filesystem, or
a tool server it runs. Such a choice is never dropped silently.

**Exchange.** The child obtains bearers only through the existing pinned HTTPS agent-bearer exchange
at `exchangeUrl`, presenting the raw actor token. The service matches its SHA-256 digest against the
ledger as for any managed agent. Nothing about the exchange changes.

**Readiness.** Readiness is observed from mesh presence of the exact principal and incarnation, as
for any managed launch. A runtime create whose acknowledgement is lost or ambiguous MUST leave the
launch held and reported as uncertain. It MUST NOT be reported as exited without an observed exit or
close, and MUST NOT be retried into a second create, enrollment, or handoff for that lifecycle. A
provider answer that no resource exists is not an observed exit or close. A lifecycle is handed off
at most once.

**Fenced close.** The child's runtime resource is keyed by lifecycle: `cotal-` followed by the first
32 lowercase hex characters of the SHA-256 of the UTF-8 bytes of the compact JSON array
`["<space>","<owner>","<actor>","<lifecycleUid>"]`, with no whitespace. For space `s2420`, owner
`u_aaaaaaaaaaaaaaaaaaaaaaaaaa`, actor `probe` and lifecycle UID `aaaaaaaaaaaaaaaaaaaaaaaaaa` the key is
`cotal-ffa44aae523faeee4ab7689a699b392e`. A close by that key completes only when no create for that
lifecycle can still materialize: the create was answered before the close, or the close fences the
key so a later create is refused. Until then the close stays pending and the launch is not exited.
A runtime MAY issue the create as a durable provider operation keyed by that key and close the
resource through the identifier the provider returned in its authenticated response to that create,
kept in a durable record the host can read without the enrolling manager. Only that response binds
an identifier to the key: an identifier derived from the key, or found by name or by listing
resources, MUST NOT be closed or adopted as the lifecycle's resource. While the create's response is
unknown, no identifier is bound, the launch stays held as under Readiness, and a close completes only
as above.

**Retirement.** A handed-off lifecycle retires only through the existing managed path, in this order:
the host-owned prepare-retirement for the UID-exact target with the operation id
`managedRetirementOpId(lifecycleUid)`; the fenced close of the child's runtime resource through the
handle known for that lifecycle; then the auth-owned terminal barrier with the same operation id.
After the enrolling manager is gone, the host runs the same three steps itself, ending at the managed
retirement door. There is no participant stop kind and no second retirement protocol, and no runtime
close or adopt may be keyed on the agent name alone. A runtime MAY host a handed-off child only where
the host can perform the fenced close by lifecycle without the enrolling manager. A failed or
uncertain step keeps the alias held. A manager preservation cut that holds a handed-off lifecycle is
refused before any child stops because the local resume path cannot reconstruct it. Optional
same-child recovery under §13.18 is separate from that cut. A manager stop after a refused cut
retires that lifecycle through these steps.

**Owner form.** A handoff serves whatever owner the enrollment returned. It neither requires nor
excludes any owner form.

### 13.18 Delegated child recovery

This optional contract lets the same registered manager instance regain control of an existing
child from a §13.16 user intent after its manager process is lost. It does not grant a new launch,
move the child, or transfer authority to another instance or assignment. A host or runtime without
this support MUST refuse recovery. It MUST NOT ignore recovery fields and execute an ordinary
launch instead. Declaring the types or accepting a document is not runtime support.

**Preparation.** A supporting host MAY accept `recoveryPlan` inside the launch `execute` object of
`manager-delegated-user-intent-execution`. It contains `runtimeKind`, `launch`,
`localStoreBindingDigest` and `localStoreIdentityDigest`. `launch` contains `agent`, `events` and
`sourceDigest`, with optional `model` and `variant`. It carries no prompt, private file path,
credential, owner assertion or provider identifier. The ordinary request and target keep their
existing validation. The host MUST derive the owner, parent, registration and assignment from its
current authority, not from the plan.

The same consuming CAS that pins the original execution MUST retain an immutable descriptor:
`{ v: 1, intentId, origin, target, runtimeKind, runtimeKey, launchIdentity, authorityDigest,
localStoreBindingDigest, localStoreIdentityDigest }`. `target` is `{ owner, actor, lifecycleUid }`.
`origin` binds `space`, `accountPublicKey`, `managerInstanceId`, `managerLifecycleUid`,
`assignmentRevision`, `enrollmentRegistrationRevision`, `enrollmentRegistrationDigest`,
`enrollmentServeEpoch`, `intentId` and `target`. The runtime key is the §13.17 lifecycle key.
`launchIdentity` retains the launch fields and optional role, plus `spawner` and `authorityParent`.
For this user-intent path, both principals MUST equal the original user's parent, not the platform
holder. The descriptor cannot be installed after enrollment as an independent write. A consumed
or enrolled record missing its descriptor or later preparation evidence MUST remain a visible
hold. The §13.16 executor and sweeper rules still govern incomplete enrollment.

**Custody and identity.** Before provider dispatch, the host MUST confirm the manager persisted its
local token and sentinel in the assigned durable store. Proof fields are digests only:
`storeBindingDigest`, `storeIdentityDigest`, `actorTokenDigest` and `sentinelDigest`. The original
sentinel digest is pinned with the enrollment response. A changed store, absent material or
incompatible authority MUST hold recovery; it cannot trigger initialization, reminting or copying
another manager's credentials. Recovery changes none of §13.17's custody rules.

The runtime MUST retain a protected observation of the child's original execution identity beside
the authenticated create response. Rebinding requires a fresh observation of that same execution.
A resource identifier, roster presence, copied nonce or resource listing alone is insufficient.
A changed child or guest incarnation MUST be refused. A provider without verifiable same-child
identity cannot enable recovery. No rebind may call create, enrollment or handoff again.

**Transport.** Requests use the separate closed `manager-delegated-recovery` family on the host's
holder route, not an inner `platform-control` request. The envelope contains `v: 1`, `kind`,
`actor: "cli"`, `space`, `accountPublicKey`, `assignmentRevision`, `instanceId`,
`managerLifecycleUid`, `currentRegistrationRevision`, `serveEpoch`, `registrationProof`,
`requestId`, the five public `identities`, `operation` and `body`. The existing manager envelope
validator applies, including the `sha256:` registration-proof prefix, nkey and lifecycle grammars.
The operation body is closed:

| Operation | Body |
| --- | --- |
| `confirm` | `intentId`, `target`, `expectedIntentRevision`, `localProof` |
| `scan` | Empty, or `scanBinding` and `cursor` together |
| `claim` | `intentId`, `target`, `expectedRecoveryRevision`, `expectedOrigin`, `attemptId`, `scanBinding` |
| `settle` | `claimId`, `expectedRecoveryRevision`, `settleId`, and either `observation: "bound"` with `executionIdentityDigest`, or `observation: "held"` with `reasonCode` |
| `finish` | `scanBinding`, `finishId`, `expectedScopeRevision` |
| `watch` | `afterRevision` |

Revisions, epochs and counts are nonnegative safe integers. Scan, claim, attempt, settlement and
finish identifiers use the lifecycle-token grammar; `requestId` keeps the manager envelope's
idempotency-token grammar. Content digests are 64 lowercase hexadecimal characters, distinct from
the prefixed registration proof. Unknown fields,
raw credentials and inconsistent target or scope bindings MUST be refused before effects.

Every reply echoes the envelope's version, kind, space, account, assignment, instance, manager
lifecycle, registration revision, epoch and request id, plus the operation and `ok`. A success
contains only `result`; a refusal contains only `error { code, reasonCode? }`. Results are closed:
`confirm` returns the intent, target, new revisions and `prepared: true`; `scan` returns its binding,
records, nullable next cursor and completion flag; `claim` returns its claim id, attempt id, record
and claim epoch; `settle` returns its claim id, settle id, revision and observation; `finish` returns
its finish id, scan id, scope revision and `admission: "open"`; `watch` returns a revision and
`scanInvalidated`. Callers MUST validate the echoed coordinates before using a result.

A recovery record contains `intentId`, `intentRevision`, `recoveryRevision`, `target`, `phase`,
`descriptor`, `descriptorDigest`, `authority`, `localProof`, `startedAt`, `executionIdentityDigest`
and `reasonCode`. The last seven fields may be null while evidence is incomplete. Phases are
`incomplete`, `prepared`, `create-unknown`, `eligible`, `bound`, `retiring` and `terminal`. Eligible
or bound records require the descriptor, its digest, retained authority, local proof, original
birth time and child execution identity. Descriptor and authority digests cover canonical JSON.
An authority record keeps the existing retained-authority shape and original user parent. A birth
time is a canonical ISO instant, not the successor's startup time. A page holds at most 1024 records;
a retained authority list holds at most 64 entries.

**Inventory and fencing.** A scan binding contains `scanId`, `accountPublicKey`,
`managerInstanceId`, `managerLifecycleUid`, `assignmentRevision`, `currentRegistrationRevision`,
`currentServeEpoch`, `sourceRevision`, `memberCount` and `membersDigest`. The digest covers the
canonical ordered list of `[intentId, recoveryRevision, descriptorDigest]` triples, including null
descriptor digests. A scan MUST close a durable same-instance launch-consumption fence and retain
one immutable membership snapshot atomically with that fence. Every page reads that snapshot.
The caller MUST verify the full count and digest and reject duplicate members. An incomplete scan
cannot certify an empty inventory. Concurrent retirement and enrollment compensation MUST advance
the scope revision and invalidate affected scans; retirement cannot be blocked by this fence.

Claims and later writes MUST use durable, revision-checked CAS. Every effect MUST also recheck the
current registration and assignment. Only the same origin instance, manager lifecycle and assignment
may continue under its newly registered epoch. A sibling instance, reassignment, mismatched target
or stale epoch MUST be refused. Claim and settlement retries are content-bound to their attempt
and settlement ids. Losing a reply does not permit a new create or release an alias. A successor
may replace a prior claim only after authoritative registration fencing and a successful new CAS.

`finish` MUST verify current authority, complete membership and each current disposition before it
opens launch consumption. No missing, held or newly retiring member may be skipped. Watch messages
are revision hints, not authority or permission to act on a stale snapshot. Failure or loss of the
watch requires a new authority check and scan.

**Manager recovery.** The manager MUST reserve every held alias and reconstruct managed rows only
from verified bound handles, original authority and locally derived secret references. It MUST NOT
fabricate a local working directory, control endpoint, static credential or restart form. Recovery
runs before goal terminal inference and run-driver takeover. While held, existing goals retain
their identity and observed state, standing credential renewal continues, and new execution remains
closed. Actual deadlines and revocations still apply. Failure to recover cannot retire a live
child implicitly. User-intent retirement continues through §13.16; old-epoch terminal grants remain
invalid, and a fresh terminal session still requires a supported terminal transport.

### 13.19 Private tool results

This optional, additive contract permits a verified human to consent to one holder reading a
managed agent's future tool results through the endpoint control surface. The consent path adds
no public event payload. The ordinary `events.<owner>.<actor>` channel MUST continue to withhold `TOOL_CALL_ARGS`
and `TOOL_CALL_RESULT`; the separately authorized payload rail below does not change that rule.
This consent path remains useful for a holder not admitted to that rail. Admission to either path
MUST NOT imply admission to the other. Tool arguments, transcript scraping, a private HTTP result
path and provider credentials in a client or sandbox are outside this consent contract.

**Event payload rail.** Payload frames use `cotal.<space>.evp.<owner>.<actor>` and the independent
`EVP_<space>` stream. Their envelope retains the corresponding event channel name, and their
AG-UI frame retains its thread, epoch and sequence. The rail carries only `TOOL_CALL_ARGS` and
`TOOL_CALL_RESULT`. On authenticated spaces, an owner may read its own actors' payloads and an
admin may read all payloads. Foreign access requires a concrete `events.<owner>.<actor>` read
grant. Ordinary chat wildcards, including event-channel patterns, MUST NOT confer payload reads.
An open broker provides no such isolation. A writer may publish only its own principal's payloads.

Publication is on by default where the connector maps payloads. Withholding MUST preserve the
ordinary tool start, end and result-status events. A space policy requiring withholding MUST NOT
be weakened by a seat. Cotal's registered tool inputs and results MUST be excluded by tool identity,
not by scanning their text. Exclusion uses the bare tool name regardless of the MCP server name, so
tools that share a registered Cotal tool's name are excluded as well. Native connector mapping and
qualification determine which other tools are supported; this revision does not claim complete
connector coverage.

**Run reference.** Excluding `cotal_run`'s result would leave a reader unable to tell which run a
call started. The reference emitter therefore adds `CUSTOM cotal.runStarted` with
`{ toolCallId, runId }` to the ordinary event channel, beside the call's `cotal.toolResult` marker,
when a `cotal_run` call's result names the run it started. It recognises the call by the same tool
identity the exclusion uses, recorded when the call starts and kept across restarts. It reads only
the run id from the start answer the tool itself writes; one reader is kept with that writer. The
value is closed: `toolCallId` is non-empty, `runId` is `run-` and 32 lowercase hexadecimal digits,
and nothing else rides along. No endpoint, Manager instance or other result text is published. A
run id is a name, not authority. Every reader of the ordinary channel learns that this actor
started that run, and reading the run still goes through `run-status` under the reader's own reach.

The reference emitter bounds the encoded frame by the live broker maximum and the positive
`max_msg_size` and `max_bytes` limits of the payload stream, which requires one replica. If a frame
does not fit, it replaces each whole payload value with a JSON cut marker containing
`cotalPayloadCut: true`, `originalBytes` and a lowercase hexadecimal `sha256` digest of that value.
It MUST NOT publish an opaque partial value. Metadata that still exceeds the limit fails loudly.

**Tool call view.** A connector MAY add `cotal.view` to a `TOOL_CALL_ARGS` event on the payload
rail: how that call reads to a person, so a client draws it without knowing the harness. It is the
`ToolView` definition of `spec/cotal.schema.json` and is closed at every level: `kind` is one of
`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode` and
`other`; `title` is one line of 1 to 256 code points; `locations` holds at most 64 entries of
`{ path, line? }`; `diffs` holds at most 64 entries of `{ path, oldText, newText }`, where
`oldText` is null for a file the call writes whole. A path is 1 to 4096 code points, a `line` is a
positive integer, no string holds a lone surrogate, and the whole view is at most 1 MiB as JSON. A
connector builds the view from that call's own arguments only. A tool whose reading depends on its
result gets no view, and Cotal's registered tools get none, as they get no payload. The view never
appears on the ordinary event channel or on any other event. The emitter MUST drop a view that
fails this shape and keep the event. The arguments and the view share the frame's limit: a frame
that does not fit first loses every view, and if it still does not fit its values are cut as
above, so a view never appears beside a cut or withheld value. A reader MUST treat a view as
display data, never as the arguments, and MUST show a call that has no view, or a view that fails
this shape, from its name, arguments and result.

The payload stream starts with the chat stream's canonical retention configuration, independently
of any operator changes to chat retention. A full space backup includes the payload stream and
restores its retained frames without changing their owner and actor subjects or read grants.
A registry-only backup excludes payload frames and restores an empty payload stream. Combined
channel history coverage is not established by this revision.

The reference WAL v4 freezes the sibling payload body and its acknowledgement with the public
transaction. Payload publication precedes public publication, and the source cursor advances only
after both are settled. Older pending public frames migrate without invented payloads. Older
emitters refuse v4 rather than discard sibling work. A pending public body containing payload
events still halts recovery. Switching to withholding while a sibling publication is pending is
refused until that transaction is settled under its prior policy. Readers of the ordinary channel
continue to receive metadata only; older readers do not acquire payload access by upgrading a writer.

**Activation.** Acceptance of the private consent contract is not implementation or enablement.
A deployment MUST NOT enable the private consent path until the auth and host, Core and Manager, connector-core, and browser
caller owners have each landed and qualified their part, and a stock release carries those parts.
A product surface additionally MUST qualify its own freshness and viewer checks. The prerequisites
of §13.19.4 remain mandatory; without either, the serving commands MUST answer `unavailable`.
No numeric revocation bound, immediate cutoff, restart guarantee or per-sign-in cutoff may be
advertised without those prerequisites. The informative [design rationale](docs/design/private-tool-results.md)
retains the owner order and activation checklist.

#### 13.19.1 Authority and records

The endpoint name is `tool-results`. Its three commands, `tool-result`, `tool-result-consent` and
`tool-result-revoke`, MUST use `handle` authorization mode. Their schemas MUST be closed, with one
schema per answer state, and frozen at declaration. Malformed requests and unknown fields MUST be
refused as `bad-request` before any effect.

**Human proof and consent.** The host MUST parse `auth_time` and `amr` from the verified IdP token.
Consent requires `auth_time` in integer seconds, not in the future and at most 300 seconds old,
and `amr` including a password sign-in. Refresh, device and unmarked sessions MUST be refused as
`permission-denied`. The host MUST hold the consent signing key. The `consents` signing-anchor role
(§13.10) is scoped to `tool-results`; a verifier MUST enforce that role and scope. A signed consent
MUST name one target `(owner, actor, lifecycleUid)` and one holder, an interactive actor principal
of the same owner, with a window of at most 24 hours. The host MUST record each consent id it signs
create-only. A consent does not confer per-sign-in or per-browser-session control.

**Record families.** Consent issuance records and per-consent revocation records are distinct from
the connector's bounded result journal. A revocation row MUST be create-only in the space auth
store and retained until the consent's expiry plus the store's marker retention. Revocation MUST
distinguish known, refused and unknown outcomes. An unknown outcome MUST be read back before any
retry and MUST NOT be repeated automatically. The journal MUST follow §13.19.2, §13.19.3 and
§13.19.5; it is not a public event log.

**Serving issuance.** The closed `manager-managed-agent-tool-result-serving` request kind carries
only operations `issue` and `renew` on the existing managed-agent manager-authority envelope,
including its serve epoch. The host MUST require scope `supervise`, verify the current Manager
registration, and check the ledger to require that the target is a current managed child of that
Manager. A failed authority check MUST be refused as `permission-denied`. Resume is not supported.
The host MUST register the serving instance and return its grant, serving credential and the
§13.19.4 revocation snapshot. The Manager MUST install the material as a 0600 file named by a
generic launch-material field. Connectors MUST use that generic field, without Manager-specific
code. Retirement MUST also deregister the instance. Renewal MUST occur before expiry; installation
or renewal failure MUST remove the serving material rather than continue with failed material.

**Caller view.** Redemption MUST verify the consent, require presenter equality with its holder,
check the current durable revocation record and target lifecycle state, and read the current
serving registration. The caller credential MUST be limited to the three commands on that one
instance, the stock `describe` of that same instance, and the caller's own reply subject. The
redemption MUST bind one space, account, instance and epoch, and its response MUST name the space,
instance and epoch. Consent-bound caller authority MUST be checked against current durable
revocation and target lifecycle state at redemption and again at every native callout or
connection issuance, including each reconnect. A credential minted before revocation MUST NOT
permit a new connection after that revocation. Native issuance records alone do not implement
this consent view or its current-state check. Invalid consent, wrong presenter, revoked consent or
an inactive target lifecycle MUST be refused as `permission-denied`; unavailable authority state
MUST be refused as `unavailable`.

#### 13.19.2 Capture frontier

After verifying a consent, the connector MUST sample a durable source position `P` with the
source's end operation. Sampling `P` is the linearization point. Every record already in the source
at that call MUST lie at or before `P`, including unread records, a read in progress, replay after
a restart and ordinary backlog. The reference source operation is `DurableSource.end()`.

The connector MUST record the holder's consent life generation when the consent arrives and
compare it again after every asynchronous step, including verification, the end call and frontier
placement, and immediately before committing the consent. Revoke or replacement MUST advance that
generation. An in-flight activation for an old generation MUST refuse and commit nothing. Token
registration and pre-capture classification MUST be serialized with that commit. An unresolved
frontier MUST grant no eligibility. Expiry and snapshot checks do not replace this lifetime fence.

The emitter MUST place `P` against each read using source-only position comparison, through a
frontier operation equivalent to the reference emitter's `queueTerminal` placement. The reference
addition is `queueFrontier`, using the existing `boundary` comparison. A START record is eligible
for that consent only when its canonical durable position lies after `P`; physical tool execution
time MUST NOT determine eligibility. If `P` cannot be placed, the connector MUST drop the frontier
and refuse the consent as `failed-precondition`. A source whose end operation answers later than
the call may only exclude more calls. A RESULT MUST be captured only into an entry its START
created; a RESULT MUST NOT create an entry.

#### 13.19.3 Audience

At START, each journal entry MUST record the fixed set of consent ids eligible for it. That set
MUST NOT grow. A lookup MUST NOT return the entry to holder `h` unless an id in its set remains
active, unexpired and unrevoked and names `h`. Revoking, expiring or withdrawing consent `c` MUST remove
`c` from every entry; an entry with an empty set MUST be deleted. Replacing a holder's consent MUST
revoke the old consent before applying the new frontier, discarding results visible only through
the old consent. A newly consented holder MUST NOT read results captured before its own frontier.

#### 13.19.4 Revocation bound

Both prerequisites below MUST hold before the serving commands can be available:

1. A sealed, owner-reviewed, bounded read MUST obtain the complete revocation snapshot for the
   target from the stream leader, through a watermark taken after `T0`. Native issuance-row write
   authority MUST NOT be treated as consumer-create or stream-read authority. The snapshot read
   authority MUST be granted and reviewed separately.
2. A bound `delta` on connector-to-host clock difference MUST be established and enforced. A
   configured token tolerance is not evidence of measured or enforced skew.

The host MUST take `T0` from its clock, in milliseconds, before the snapshot read starts, read the
complete snapshot under prerequisite 1, and set the serving credential expiry to
`floor(T0 / 1000) + 600` seconds. Signing, writing and installing MUST NOT extend that expiry. If
signing happens more than 30 seconds after `T0` or the expiry has passed, issuance MUST refuse as
`unavailable` and write nothing.

Immediately before answering a lookup or committing a consent, the connector MUST read the
installed file and require that its own clock is before expiry and the consent id is absent from
the snapshot. Otherwise it MUST revoke locally under §13.19.3 and refuse release. An expired file
MUST be refused as `expired`; a snapshot-revoked consent MUST be refused as `permission-denied`.

Let a revocation be acknowledged at host time `Tr`. If `T0 > Tr`, the snapshot MUST include it and
every release MUST refuse it. If `T0 <= Tr`, expiry is at most `Tr + 600` seconds, so with
`|connectorNow - hostNow| <= delta`, no release may occur at host time `Tr + 600 + delta` or later
(`Tr` and `delta` expressed in seconds for this bound).

A restarted connector may re-apply a revoked consent inside that window. An already connected
caller keeps its transport until eviction or its own credential expiry. Eviction can have an
unknown outcome and acts on the whole principal. Neither case permits a result past the bound.
The host and the Manager installing the file are trusted. This bound is not an immediate cutoff,
a restart non-restoration guarantee or a per-sign-in cutoff.

#### 13.19.5 Receiver answers

Before invoking, the caller MUST run the stock instance-addressed `describe` on the one redeemed
instance and verify its contracts and digests. It MUST refuse an answer from another instance or
an epoch different from the redemption. This bootstrap requires the narrow, separately reviewed
same-instance `describe` grant in §13.19.1. It MUST NOT use class discovery, scatter or a homemade
contract. Stock `describe` carries no `bind`, because it produces the binding (§13.3).

Every subsequent private command MUST carry `bind` naming the redemption's instance and epoch.
A missing `bind` MUST be refused as `bad-request` before the handler touches the journal. The
§13.3 pre-effect incarnation check MUST refuse another epoch of the same instance as `expired`
before any handler runs. The caller MUST learn the instance and epoch only from redemption. A
browser caller MUST be Node-free, MUST NOT scatter, guess or silently change the target or epoch,
and MUST NOT resend after an accepted or unknown effect. It MUST drop its binding on account,
space or epoch change.

`tool-result` MUST answer one of these closed states:

| State | Fields beyond the state |
| --- | --- |
| `available` | Thread id, tool call id, content, truncated flag, byte count, error flag and capture time |
| `pending` | Thread id and tool call id |
| `not-shared`, `missing`, `expired` | None |

The `expired` answer state belongs to a successful `tool-result` reply. It is distinct from the
`expired` refusal code for an expired serving file (§13.19.4) or a mismatched epoch (§13.3).

Empty or falsy content such as `""`, `"0"`, `"false"` and `"null"` MUST be treated as a result.
Content MUST be inert text bounded to 64 KiB of UTF-8. The journal MUST hold at most 256 entries,
retain each for at most one hour and MUST NOT store arguments.

### 13.20 Registry

A space MAY run a **registry**: a registered endpoint named `registry`, cluster `ai.cotal.registry`,
that answers discovery questions from the space's own records. Each question is one untargeted,
ephemeral, read-only command with its own capability. Every answer is `{ rows, next?, source }`,
paged by `{ limit?, after? }`. This revision defines one question. The registry's `describe` is
public (§13.7).

**`endpoints`** (capability `registry.endpoints`) lists the registered endpoints the caller holds at
least one command on, and for each the request forms its recorded ceiling covers. `limit` is 1 to
100 and defaults to 100; `after` is the previous page's `next`. Each row is
`{ endpoint, instances, commands, unprojected? }`:

- `instances` holds every registered instance of the endpoint (its `svc.<endpoint>.<instanceId>.spec`
  row on `cotal_records_<space>`) with the `state` its status row records, or `null`, and
  `artifacts`. `artifacts` is `verified` when the instance's cluster closures and root documents
  were read from the contract store and verified by digest (§13.7), `missing` when one is absent,
  and `invalid` when one does not verify or when two of its clusters declare one command name, an
  ambiguous surface (§13.7). A `missing` or `invalid` instance declares no command. An instance
  whose spec row is deleted is not listed.
- `commands` holds each declared command whose request forms the ceiling covers, as
  `{ name, class, forms, instances? }`. Instances that declare one name with a different class,
  targeting or mode set give one entry per declaration, each projected over the instances that
  declare it. `instances` is present only when some instances do not declare that entry's
  declaration. A form is `{ rail, route?, mode?, literals, covered }`, where `rail` is
  `ep`, `ep.v1` or `epj`. For each parameter position the form uses (`instanceId`, `targetOwner`,
  `targetActor`, `targetUid`, `nonce`), `literals` lists the tokens named there by the ceiling
  patterns that can match a subject of the form, plus the ids of the instances that declare it at
  `instanceId`.
  `covered` lists the combinations the ceiling permits: at each position a literal, `null` for any
  value those patterns do not name, or `"*"` for every value.
- `unprojected` names the commands that have a form with more than 4096 combinations and that the
  ceiling permits at least one request subject of. Their forms are not listed, and `commands` holds
  no entry for them, even for a declaration of the same name that is under the limit.

The registry decides each combination by matching one representative subject against the ceiling
with the native subject rules, allow and then deny. For a form past the limit it builds one subject
per allow pattern that can match the form, from the pattern's literals and from values no pattern
names, and matches each against the ceiling the same way. The form is covered only when one of them
is permitted. It leaves out an endpoint with no covered and no unprojected command, including one
whose declarations it cannot read, so an answer never names an endpoint, command or form the
ceiling does not cover.

**The ceiling.** On a space with a permission system the request rides `ep.v1` (§13.15). The
registry reads the ceiling recorded for the generation the broker pinned on the subject, with a
**disclosure read**: the generation is before its horizon, the evidence exists, the attempt row is
`active`, the evidence is unexpired, a second read of the attempt row returns the same revision,
and the generation is still before its horizon. The read does not check source liveness and never
admits an effect. `source` is then `recorded-ceiling`, and the broker or the endpoint may still
refuse a listed command. On a space without a permission system the registry lists every registered
endpoint with every declared command and empty `forms`, and `source` is `no-permission-system`.

**Refusals.** A failed read of the caller's ceiling refuses with `permission-denied` when the
generation is not live and with `unavailable` otherwise. A failed read of the space's records
refuses with `unavailable`. Each refusal carries a fixed message that names no generation, key or
endpoint, and the detail goes to the registry's own log. An instance whose stored declaration does
not verify is `invalid` and does not fail the answer.

**Paging.** Rows are in endpoint-name order. A page holds at most `limit` rows and is cut short to
fit one broker message; `next` is then its last endpoint, and a page without `next` is the last. A
single row that does not fit in one message refuses with `resource-exhausted`.

**No answer.** A client that gets no answer from the registry reports that and lists nothing. It
never builds a listing from `describe`, presence or another endpoint.

**Client.** A client drops its cached `describe` of every endpoint a page lists, so its next
`describe` of one reads the surface afresh. It may describe the registry on one connection and ask
over another connection of the same caller triple, such as a manager-call connection whose view
holds no registry `describe`; the answer is that connection's view.

### 13.21 Principal route

On the **principal route** a principal serves a core-defined command set about itself. The addressed
thing is one process of that principal, and the authority to serve is the principal's own
credential. There is no registration, issuance gate, epoch, registry row or published contract.
Revision 1 defines one endpoint on it, `agent` (§13.22).

**Subjects.** A fourth route under the kind `ep`, beside `one`, `all` and `inst`:

| Form | Subject | Tokens |
| --- | --- | --- |
| Request | `cotal.<space>.ep.prin.<endpoint>.<pOwner>.<pActor>.<pUid>.<runtimeId>.<command>.<authority>.<cOwner>.<cActor>.<cUid>.<nonce>` | 15 |
| Reply | `cotal.<space>.ep.prin-reply.<endpoint>.<pOwner>.<pActor>.<pUid>.<runtimeId>.<cOwner>.<cActor>.<cUid>.<nonce>` | 13 |
| No-responders sentinel | `cotal.<space>.ep.prin-reply._nr._nr._nr._nr._nr.<cOwner>.<cActor>.<cUid>.<nonce>` | 13 |

| Token | Grammar | Meaning |
| --- | --- | --- |
| `prin`, `prin-reply` | literal | The route. A parser that knows only the other routes finds no shape and drops the subject. |
| `<endpoint>` | endpoint token (§13.2) | Revision 1 defines `agent` only. |
| `<pOwner>.<pActor>` | owner and actor tokens (§13.2 bounds) | The serving principal. |
| `<pUid>` | lifecycle UID grammar (§13.1) | Its lifecycle. |
| `<runtimeId>` | `[A-Za-z0-9_-]{1,64}` | The serving OS process: the value its presence publishes as `runtime.id` (§6). |
| `<command>` | command token (§13.2) | As on the other routes. `describe` and `cancel` stay reserved. |
| `<authority>` | `owner` or `grant` | The authority the caller's row holds, below. No target tokens follow: the head is the target. |
| `<cOwner>.<cActor>.<cUid>` | caller tokens (§13.2) | The caller, forge-locked by its mint. |
| `<nonce>` | nonce (§13.2) | As on the other routes. |

The route has no versioned (`ep.v1`) form in this revision. A subject that matches none of these
shapes has no sender and MUST NOT be handled; in particular the sentinel is no reply, because `_nr`
is not a lifecycle UID.

The principal and lifecycle are in the head because the serving credential knows them when it is
minted: pinning them confines a process's subscription to its own principal and lifecycle, so a
credential of another lifecycle cannot subscribe this one. The runtime id is not known at mint and
no row pins it. It is in the subject for routing: each process subscribes only its own value, a
request reaches one process, and a request for a process that is gone has no subscriber. A
supervised restart keeps the lifecycle UID and gets a new runtime id. A request reaches the process
that is that principal, that lifecycle and that runtime, or nobody. It does not say that lifecycle
is still the one the alias maps to: a command on this route is about the addressed process itself.

**Authority words.** The token after `<command>` is this route's own closed set of two words,
`owner` and `grant`. It is not the §13.2 mode set: `exact` there includes a current-mapping check
this route does not have. A distinct word gives a distinct subject and a distinct row, so no
wildcard on `owner` reaches `grant`.

- `owner`: the caller's row pins the head's owner to the caller's own owner and spans the actor,
  lifecycle and runtime. It covers the caller's own actor as a target, so a command that must not
  be called by the principal it is about refuses that itself (§13.22).
- `grant`: the caller's row pins the target's owner, actor and lifecycle literally and spans the
  runtime. A grant names one grantee lifecycle and one target lifecycle; a later lifecycle of either
  matches nothing. How a grant is issued and revoked is not defined in this revision.

A cluster command declares the words it admits in `authorities` (§13.7): a non-empty list of
distinct words of the closed set, on an untargeted command (`targeted: false`) that declares no
`modes`. Anything else is `contract-invalid` when the document is parsed. A command that declares
`authorities` is never served on a service route, and a service MUST refuse at construction a
registered surface that holds one; a command without it is never served on this route. `describe`
is served by the machinery and admits every word of the closed set. The words are declared per
command so that a word added to the set later admits nothing a command did not list.

**Rows** (`P = cotal.<space>`; the endpoint and the command are always literal):

```
owner caller, per command:          pub  P.ep.prin.agent.<cOwner>.*.*.*.<command>.owner.<cOwner>.<cActor>.<cUid>.*
grant caller, per command and grant: pub  P.ep.prin.agent.<pOwner>.<pActor>.<pUid>.*.<command>.grant.<gOwner>.<gActor>.<gUid>.*
every caller with a row above:      sub  P.ep.prin-reply.*.*.*.*.*.<cOwner>.<cActor>.<cUid>.*
serving principal:                  sub  P.ep.prin.agent.<pOwner>.<pActor>.<pUid>.*.*.*.*.*.*.*
                                    pub  P.ep.prin-reply.agent.<pOwner>.<pActor>.<pUid>.*.*.*.*.*
```

An `owner` row is never minted with a wildcard or foreign `<pOwner>`. A `grant` row never has a
wildcard in `<pOwner>`, `<pActor>` or `<pUid>`, and a mint refuses one whose target principal is the
grantee principal. `*` in the command position is not used: rows are per command, and a mint builds
a caller row only for a (command, word) pair the cluster declares. Every row passes the token
validators of §13.2, so `<pUid>` is a lifecycle UID and no row can name the sentinel's `_nr` head.

| Mint | Serve rows | Caller rows |
| --- | --- | --- |
| User-auth, ledger row of kind `managed-agent` | yes | none |
| User-auth, ledger row of kind `interactive` | yes | `owner` rows for `describe` and for every `agent` command whose declaration admits `owner` (§13.22): at revision 15 `prompts`, `prompt`, `prompt-answer`, `commands`, `command`, `command-cancel`, `command-state`, `interrupt`, `set-name`, `turn`, `usage`, `set-model`, `set-label`, `sent`, `sent-item`, `steer`, `options`, `set-option`, `native-controls`, `native-action`, `native-action-state`, `model-choices`, `turn-now`, `queue` and `queue-move`, and the reply read |
| Static `agent` mint | yes, unless the issuance it renews was made without them (§13.15) | none |
| Static `agent-caller` mint | no | the same `owner` rows and the reply read |
| Open mesh | no rows exist | |
| Every other view, service credential and infrastructure profile | no | no |

The kind comes from the ledger row the auth callout reads (§10), never from a scope token, which a
parent could hand to the agents it spawns. A principal the callout resolves outside the ledger's row
spaces, such as a chat session, has no kind and gets no row. `interactive` means an actor its person
granted directly; it does not prove a human is typing.

**A static space.** A static mint has no ledger row, so its rows come from its profile. Every `agent`
mint serves, and no agent mint calls, whatever its capabilities: an agent holding `spawn`, `run` or
`admin` calls no other agent's endpoint. The `agent-caller` profile is the person's caller of their
agents. It holds its inbox, the `owner` rows and their reply read, and nothing else, so it shows no
presence and reads no channel. Its `<cOwner>` is its own owner (`local` by default), so it reaches
every agent under that owner. A mint without a lifecycle UID refuses it, since the rows name one, and
the auth callout never mints it. Only a holder of the space's signing key mints it, such as the
person's own command on the machine that runs the space.

**An open mesh.** No row confines a process on an open mesh, so every process serves, and any client
that reaches the broker calls any agent with any caller triple and either authority word. The caller
is self-asserted there, and the route's guarantees are outside the security claims, as open mode is
(§2, §9).

**A person's own agents.** The same kind grants a person control of every agent under their owner,
whatever the row's scope. A parent cannot hand its kind to the agents it spawns, so no agent
credential carries these rows. They ride the person's sign-in, and a process that uses that sign-in,
such as a shell running as the person where they are signed in, uses them too.
A `manager-caller` view minted from an interactive row carries the Manager's `inspect` and `ps`, and owner-mode
`despawn`, `attach`, `input` and `interrupt` (§9), on its instance, the target owner pinned to the
caller's own. An `agent` credential minted from one subscribes `chat.<owner>.*.events.<owner>.*`:
every post a principal under its owner makes on the event channels (§13.19) of the agents under that
owner. It also holds one create of its own `chathist_` reader with that filter. A view or credential
minted from a `managed-agent` row, or with no kind, carries none of these rows from its kind, though
its scope may grant some of the same commands (§9). A Manager still decides each call against its
own records (§9), and bounds `inspect` and `ps` to the caller's owner unless the caller holds `admin`.

**Envelope.** The body is the §13.3 `EndpointRequest` and `EndpointReply`. The agreement check has
one branch for this route: `op.endpoint` and `op.command` equal the subject's (`op-mismatch`);
`from.id` equals `<cOwner>.<cActor>` (`sender-mismatch`); `target` is absent (`target-mismatch`,
the head is the target); `bind` is absent (`bad-request`, the runtime id pins the process);
`replyExpected` is `true` (`bad-request`); and `deadlineMs` is present and at most 30000
(`bad-request`). Every command
on this route is request/reply and the route has no cast: a request with `replyExpected: false` is
refused before its handler runs, and like every cast it gets no reply. Digests are required on every command but `describe`
(`contract-mismatch`). Everything else is §13.3 unchanged: the version check, the id echo, args and
output validation, the error catalog, the effect outcome, and discarding stored-message provenance
headers.

**Serving.** A process serves with a lifecycle UID, under a user-auth or static credential or on an
open mesh, and refuses a cluster with a command that declares no `authorities`. It subscribes its own
head with no queue group:
`P.ep.prin.<endpoint>.<pOwner>.<pActor>.<pUid>.<runtimeId>.*.*.*.*.*.*`.

Serving is ready only on a positive check: the subscription was made, the connection flushed, and
the broker reported no permission violation for that subject. A credential minted before the rows
existed fails this check, and the process does not serve. A static agent credential renewed from such
an issuance still lacks them (§13.15), so that agent serves once it is respawned. The check runs again on every replaced
connection, including one the client library re-subscribed on a reconnect, and a refusal there ends
the serve. Stopping unsubscribes and waits for the handlers in flight, and stopping the client does
the same before it closes the connection those handlers reply on. It waits for a handler only until
the request's `deadlineMs` has passed since the request arrived, because the caller has stopped
waiting by then, and drops a reply that comes later. The 30000 cap on `deadlineMs` bounds that wait
at 30 s. A process serves an endpoint once
for its lifecycle: a second serve, from another client in the same process too, is refused, because
both would subscribe the same subject.

Each request runs the §13.3 pipeline of a service, with these differences: a request whose head is
not this process is dropped with no reply, because it was not addressed to it; the class MUST be
`ephemeral`; the contract is the fixed cluster's; the subject's authority word MUST be one the
command declares, else `permission-denied`, and no mode or target is read; there is no target
currency, `child`, `ledger` or governed gate, so a command with a governed trait is refused at
construction; the handler sees the caller triple and the authority word from the subject; and the
reply goes to the `prin-reply` subject derived from this process and the parsed caller and nonce,
never to a transport reply field. A reply over the connection's `max_payload` is
`resource-exhausted`. The route itself does not refuse a caller equal to the server; a command
does when it must (§13.22).

**Calling.** A caller refuses a request whose encoded body is larger than the `max_payload` of the
connection that would send it, before it subscribes or publishes anything: `resource-exhausted`,
`not-executed`, with a `details[]` entry of kind `ai.cotal.ep.request-size` carrying `{ endpoint,
command, bytes, limit }`. A caller subscribes `P.ep.prin-reply.*.*.*.*.*.<cOwner>.<cActor>.<cUid>.<nonce>` before
it publishes, so the one subscription receives the reply and the sentinel, and publishes with the
sentinel as the transport reply. It drops a stored message that reaches this subscription, one with
a `Nats-Stream`, `Nats-Sequence` or `Nats-Time-Stamp` header, before it reads it as the sentinel or
a reply, and a message under any other head is not its reply, so it keeps waiting. A broker
no-responders status counts only on the sentinel: it is `unavailable`, `not-executed`. A reply
counts only when its subject is the one the addressed process derives, its id echoes the request
and its output validates against the pinned contract. A refused
publish is `permission-denied`, `not-executed`. A refused reply read is `permission-denied`, and its
outcome is `not-executed` only when the publish was refused too, else `unknown`; it is still
`permission-denied` when the deadline passes before the caller learns whether the publish was
refused. A deadline is
`deadline-exceeded`, `unknown`. The caller does not call `describe` first: it embeds the cluster
artifacts and pins their digests, and calls `describe` only to learn which revision an agent serves
after a `contract-mismatch`.

The sentinel is safe because a serving credential may publish only under its own literal
`<pOwner>.<pActor>.<pUid>` with endpoint `agent`. `_nr` is neither, and no row can name it, so no
serving credential can publish on the sentinel and a served request cannot be made to look
unexecuted. A JetStream read is not a publish under a row: a client that may Direct Get a stream, as
every agent may read the presence bucket, can name the sentinel as the reply subject, and the server
delivers the stored message there. That message carries the stored-message headers, and the caller
drops it. A client that may make a JetStream API request can also name the sentinel as its reply
subject, and the broker answers there with plain JSON. Nothing but the no-responders status means
anything on the sentinel, so the caller drops every other message there and keeps waiting.
The broker answers no-responders only when the requester owns the reply subscription and no
interest exists anywhere; behind a leaf node or gateway a missing responder is a deadline, so
`unavailable` is a fast path and the deadline is the guarantee. Permissions are fixed per
connection, so a new row arrives with the next connection.

A caller learns `owner`, `actor`, `lifecycleUid` and `runtime.id` from the agent's presence (§6).
Presence is advisory: a wrong value reaches a subject nobody serves or one the caller's row does not
cover. It cannot widen authority.

**Describe.** On this route `describe` carries an authority word like every command. Its answer is
the §13.7 describe answer, `{ public: true, descriptor: { endpoint, owner: <pOwner>, protocol: { v:
1 }, clusters: [{ digest, commands, document }] } }`: the fixed cluster inline, the same answer for
every caller. `public` says which path produced the answer; the caller still needs a row to ask.

Principal endpoints are not listed by the registry (§13.20), and a client that lists, describes or
invokes registered endpoints does not reach them.

**What the principal route does not have.** These are part of its definition:

| §13 guarantee for a service | Principal route | Why that is acceptable |
| --- | --- | --- |
| Registers a service record and publishes contracts (§13.1, §13.7) | Neither. The contract is a core constant. | Every process serves the same contract, and a caller verifies digests against artifacts it embeds. |
| A serve credential per instance, ledgered and gated (§13.1, §13.9) | The principal's own credential, already a ledger row. | The route acts only on the principal itself. It grants no authority over anything else. |
| Takeover barrier and process epoch (§13.1) | None. | No name is shared, so nothing is taken over. Another lifecycle cannot subscribe this `<pUid>`. Two processes under one credential are the limit below. |
| Target currency checked by a trusted validator (§13.2) | None. | The request names a process, and only that process serves it. |
| A reply attributed to one incarnation by the broker (§13.2) | Attributed to the principal and lifecycle, not to the process. | Stated limit: the boundary is the credential, not the process. A second process holding the same credential can subscribe another runtime's subject and publish its replies. |
| Queue-group anycast and scatter (§13.5) | One addressed process. | There is one. |
| Listed in the registry (§13.20) | Not listed. | Found through presence. |

### 13.22 The `agent` endpoint

The endpoint `agent` on the principal route (§13.21) is the command set an agent serves about the
questions its harness stops to ask (a tool permission, a question, a plan to approve, a form),
about the harness commands and skills it runs, about its turns, about what its harness reports of
its usage, about the model it runs, about its display name and label, about what its owner sent
it, about the turn it is running, about its harness's settings, and about its harness's native
controls. Its contract is a core constant:
cluster URN `ai.cotal.agent`, revision 15, every schema closed and frozen, nothing published
to the contract store. A caller embeds the artifacts and pins their digests. Every command is
ephemeral and untargeted. The prompt commands declare `authorities: ["owner", "grant"]`; `commands`,
`command`, `command-cancel`, `command-state`, `interrupt`, `set-name`, `turn`, `usage`, `set-model`,
`set-label`, `sent`, `sent-item`, `steer`, `options`, `set-option`, `native-controls`, `native-action`,
`native-action-state`, `model-choices`, `turn-now`, `queue` and `queue-move` declare
`authorities: ["owner"]`, so only the owner runs an agent's commands, gives it a turn, steers its
turn, stops its turn, reads or changes the order of its queue, reads its usage, lists or switches
models, reads or changes its settings, reads or acts on its native controls, renames it, labels it
or reads back what it sent. The owner
calls from an interactive session on a user-auth space and from its `agent-caller` on a static space;
on an open mesh any client calls (§13.21).

Revision 2 adds `commands`, `command`, `command-cancel` and `command-state`, revision 3 adds
`interrupt`, revision 4 adds `set-name`, revision 5 adds `turn` and `usage`, revision 6 adds
`set-model`, revision 7 adds `set-label`, revision 8 adds `sent` and `sent-item`, revision 9 adds
`steer`, revision 10 adds `options` and `set-option`, revision 11 adds `native-controls`,
`native-action` and `native-action-state`, revision 12 adds `model-choices`, and revision 13 adds
`turn-now`. Revision 14 adds the `id` form of `turn-now`. Only the `turn-now` input digest changes.
A revision 14 or later agent also honors the revision 13 `turn-now` input digest, validating it
against the revision 13 schema for the text form. A caller uses `describe` to learn which revision
the agent serves before using the `id` form. Revision 15 adds `queue` and `queue-move`; no earlier
digest changes, and a caller calls them without `describe` first. An agent that serves an earlier
revision answers a command it lacks with `unimplemented`, `not-executed`.

| Command | Capability | Args | Output |
| --- | --- | --- | --- |
| `describe` | reserved | none | the describe answer (§13.21) |
| `prompts` | `agent.prompts.read` | `{}` | `{ runtime: { id, startedAt }, seq, open: PromptSummary[], closed: PromptSummary[] }` |
| `prompt` | `agent.prompts.read` | `{ id }` | `{ prompt: AgentPrompt }` |
| `prompt-answer` | `agent.prompts.answer` | `{ id, digest, option, note?, values? }` | `{ state: PromptState }` |
| `commands` | `agent.commands.read` | `{}` | `{ supported: false }` or `{ supported: true, commands: CommandEntry[] }` |
| `command` | `agent.commands.run` | `{ target, name, args? }` | `{ id }` |
| `command-cancel` | `agent.commands.run` | `{ id }` | `{ state: CommandState }` |
| `command-state` | `agent.commands.read` | `{ id }` | `{ state: CommandState }` |
| `interrupt` | `agent.turn.interrupt` | `{}` | `{ state: "interrupted" \| "idle" }` |
| `set-name` | `agent.profile.write` | `{ name }` | `{ name }` |
| `turn` | `agent.turn.start` | `{ text, images? }` | `{ id }` |
| `usage` | `agent.usage.read` | `{}` | `{ supported: false }` or `{ supported: true, context?, cost? }` |
| `set-model` | `agent.model.write` | `{ model?, variant? }` | `{ model, variant? }` |
| `set-label` | `agent.profile.write` | `{ label }` | `{ label }` |
| `sent` | `agent.sent.read` | `{}` | `{ runtime: { id, startedAt }, seq, accepted, dropped, items: SentItem[] }` |
| `sent-item` | `agent.sent.read` | `{ id }` | `{ runtime: { id, startedAt }, seq, id, state: CommandState, text?, output?, cut? }` |
| `steer` | `agent.turn.steer` | `{ text, run: { threadId, runId }, key }` | `{ id, delivered: "running-turn" }` |
| `options` | `agent.options.read` | `{}` | `{ supported: false, runtime, seq, unlisted? }` or `{ supported: true, runtime, seq, options: SessionOption[], unlisted? }` |
| `set-option` | `agent.options.write` | `{ id, value }` | `{ runtime, seq, written, options: SessionOption[], unlisted? }` |
| `native-controls` | `agent.native.read` | `{ runtimeId, kind, resourceId?, cursor?, limit? }` | `{ runtime, kind, revision, items, nextCursor? }` |
| `native-action` | `agent.native.write` | `{ runtimeId, revision, key, action, resourceId, args }` | `{ runtime, key, state: NativeActionState }` |
| `native-action-state` | `agent.native.read` | `{ runtimeId, key }` | `{ runtime, key, state: NativeActionState }` |
| `model-choices` | `agent.model.read` | `{ query? }` | `{ runtime, items: { model, variants: string[] }[], more }` |
| `turn-now` | `agent.turn.now` | `{ text, images?, key }` or `{ id, key }` | `{ id, stopped, where, ahead?, as }` |
| `queue` | `agent.sent.read` | `{}` | `{ runtime, seq, order: QueueEntry[], held? }` |
| `queue-move` | `agent.commands.run` | `{ id, before, key }` or `{ id, to, key }` | `{ id, runtime, seq, order: QueueEntry[], held? }` |

`prompts` lists at most 32 prompts in `open`, those that are `open` or `sent`, and at most 32 in
`closed`, the last prompts of this runtime to close. `runtime` is the `id` and `startedAt` of the
process's presence `runtime` value (`startedAt` in epoch ms) and `seq` its presence counter (§6).
`prompt` returns the full prompt while it is `open` or `sent`; a prompt id this runtime does not know
is `not-found`, and a closed prompt is `failed-precondition` with its state in `details`. `note` is
at most 2000 characters.

**The prompt.**

```ts
interface AgentPrompt {            // returned by `prompt`, only while open or sent
  id: string;            // [a-z2-7]{26}, random, never reused
  digest: string;        // "sha256:<hex>" of the RFC 8785 canonical JSON of `content`
  openedAt: string;      // the timestamp form below
  expiresAt: string;     // remote answering of an unanswered prompt ends here
  state: PromptState;    // `open` or `sent`
  content: PromptContent;
}
interface PromptSummary {          // returned by `prompts`
  id: string; digest: string; openedAt: string; expiresAt: string;
  state: PromptState;              // `open` or `sent` in `open`, `closed` in `closed`
  kind: string; title: string;
  contentBytes: number;            // size of the canonical `content`
  source?: PromptSource;
}
interface PromptContent {          // set once when the prompt opens, never changed
  kind: string;          // "permission" | "question" | "plan" | "form", or a reverse-DNS name, at most 64 characters
  title: string;         // one line, 1 to 200 characters
  body?: { format: "text" | "markdown"; text: string };
  subject?: PromptSubject;
  options: PromptOption[];         // 1 to 16
  form?: { schema: object };       // the form profile below
  source?: PromptSource;
}
interface PromptSource { harness: string; scope?: string; toolCallId?: string }  // each 1 to 128 characters
type PromptSubject =
  | { type: "tool"; name: string; input: Shown | Omitted; cwd?: string; server?: string }
  | { type: "url"; url: string }
  | { type: string; data: unknown };   // a reverse-DNS type
type Shown   = { kind: "shown"; value: unknown };
type Omitted = { kind: "omitted"; bytes: number };
interface PromptOption {
  id: string;            // [a-z0-9-]{1,32}, unique within the prompt
  label: string;         // 1 to 80 characters
  effect: "proceed" | "refuse" | "cancel";
  description?: string;  // 1 to 500 characters
  persists?: string;     // 1 to 500: what this option changes beyond this prompt; absent: nothing
  note?: "optional" | "required";
  form?: "required";     // this option submits `values` for `content.form`
}
```

The digest covers the whole content, and the content never changes: every representation on the
wire is either the full content, which a reader verifies against the digest, or a summary that
carries the digest and no content. The canonical `content` is at most 262144 bytes. A tool input too
large to carry is `omitted` with its size, decided once when the prompt opens. Every timestamp in a
prompt, an answer or a state is a UTC string of the one form `YYYY-MM-DDTHH:mm:ss.sssZ`, 24 bytes.
`seq` is an integer from 0 to 2^53 - 1.

`form.schema` is the MCP elicitation `requestedSchema` profile: a flat object of primitive
properties, `{ type: "object", properties, required? }`, where each property is a string (`title`,
`description`, `minLength`, `maxLength`, `format` of `email`, `uri`, `date` or `date-time`,
`default`), a number or integer (`minimum`, `maximum`, `default`), a boolean (`default`), a single
choice (`enum`, or `oneOf` of `{ const, title, description? }`), or a multiple choice (an array whose
`items` is a string `enum` or an `anyOf` of `{ const, title, description? }`, with `minItems` and
`maxItems`). Nested objects and arrays of objects are refused. `description` on a choice entry is
added to MCP's `{ const, title }`. `format` is an annotation, not enforced. A form MUST NOT ask for a
secret; a secret goes through a `url` subject, which the answerer opens outside the mesh.

**States.**

```ts
type Effect    = "proceed" | "refuse" | "cancel";
type Answerer  = { id: string; uid: string; authority: "owner" | "grant" };   // from subject tokens only
type AnswerRef = { by: Answerer; option: string; effect: Effect; at: string };
type Seen =
  | { tie: "prompt"; effect: Effect }    // the harness tied what it did to this prompt
  | { tie: "subject"; effect: Effect }   // an action with this prompt's subject was seen; it may belong to another request
  | { tie: "none" };                     // nothing was seen
type PromptState =
  | { kind: "open" }
  | { kind: "sent"; answer: AnswerRef; delivery: "unconfirmed" | "delivered" }
  | { kind: "closed"; at: string; outcome:
        | { kind: "answered"; answer: AnswerRef }
        | { kind: "unconfirmed"; answer: AnswerRef; seen: Seen }
        | { kind: "undelivered"; answer: AnswerRef }
        | { kind: "local"; seen: Seen; late?: AnswerRef }
        | { kind: "withdrawn"; seen: Seen }
        | { kind: "expired" } };
```

| State | Claim |
| --- | --- |
| `open` | No remote answer has been accepted. |
| `sent`, `unconfirmed` | One remote answer was accepted and handed to the agent's harness adapter. No receipt has come. |
| `sent`, `delivered` | The adapter holds a receipt that the answer reached the harness. Whether it applied is not known. |
| `closed`, `answered` | The harness confirmed that this remote answer applied. |
| `closed`, `unconfirmed` | A remote answer was accepted and the harness never confirmed it. `seen` is what was then seen. Who won is not known. |
| `closed`, `undelivered` | A remote answer was accepted, and the adapter proved it was not handed over. It does not say the harness stopped waiting. |
| `closed`, `local` | The prompt ended at the harness, with no remote answer accepted or with one the harness reported it did not use (`late`). |
| `closed`, `withdrawn` | The prompt stopped being served before any answer was accepted, and nothing tied to it was seen. |
| `closed`, `expired` | `expiresAt` passed with no remote answer accepted. |

A prompt only moves forward: `open`, then `sent` and `unconfirmed`, then `sent` and `delivered`,
then `closed`, and a closed state is final. An accepted answer is never undone.

**Answers.** The effect of `prompt-answer` is that the agent accepts the answer: the prompt is
consumed and the answer is handed to the harness. A refusal is `not-executed`, because nothing was
consumed, and every reply after acceptance is `ok`, `executed`, whatever state it reports. It does
not mean the harness applied the answer; the returned state says how far it got. The answerer comes
from the request's subject tokens only. An agent never accepts an answer to its own prompt: a caller
principal equal to the agent is `permission-denied`, whatever its row.

**The prompt desk.** An agent serves this endpoint from one prompt desk per process, the only writer
of its prompts' states. The desk applies every event in one step, in the order the event reaches it,
and no step waits for anything: the first event applied wins, and each later one meets the state the
first one left. An event that arrives while a step runs, such as a harness report made while an
answer is being checked, is applied after that step.

Every prompt has two bounds, given by the harness adapter when the prompt opens. It is offered for 1 s
to 7 days: `expiresAt` is `openedAt` plus that bound, and an `open` prompt closes `expired` there. A
`sent` prompt waits 1 s to 24 h after its accepted answer for evidence of what the harness did (its
settle bound), and then closes `unconfirmed` with nothing seen. No prompt is offered for ever, and no
prompt stays `sent` for ever.

The desk holds at most 32 prompts that are `open` or `sent` and opens no more; the harness's own
dialog answers the next one. It remembers the last 32 of its prompts to close, and forgets an older
one. It opens no prompt whose canonical content is over 262144 bytes, and none whose tool input
is `omitted` while an option proceeds, so an omitted input can be refused remotely and approved only
at the harness. Nor does it open one with two options that share an id, an option that submits a form
the content does not have, a form no option submits, or a form schema whose `required` names a
property it does not declare. The schemas cannot express these. A summary's JSON encoding is at most
4096 bytes of UTF-8 in every state its prompt can reach: when a prompt opens, the desk encodes its
summary in every state, with the answerer's owner, actor and lifecycle UID, the option id and `seen`
at their longest legal values, and does not open the prompt when the largest is over 4096 bytes. The endpoint is served only on a connection whose `max_payload` is
at least 524288 bytes, which holds the largest `prompts` reply (64 summaries) and the largest `prompt`
reply with their envelopes. The agent checks this again on every replaced connection, and stops
serving the endpoint when the check fails there, as it does when the broker refuses its
subscription; the desk then closes. A reply that still does not fit is `resource-exhausted`, with its
size in `details`.

`prompt-answer` runs these checks in order, as one step. Args that are not I-JSON (a lone surrogate
in `note` or `values`) are `bad-request` before them. Each refusal is `not-executed` and leaves the
prompt as it was.

| # | Check | Result |
| --- | --- | --- |
| 1 | The caller principal is the agent | `permission-denied` |
| 2 | `id` is not known to this runtime | `not-found` |
| 3 | The prompt holds an accepted answer that is the same as this one | `ok`, `executed`, with the current state, at once. Nothing is handed over again. |
| 4 | The prompt is not `open` | `conflict`, with the state in `details` |
| 5 | `digest` differs from the prompt's | `failed-precondition`, with the prompt's digest in `details` |
| 6 | `option` is not one of the prompt's | `bad-request` |
| 7 | The option needs a note and has none or an empty one, takes no note and has one, submits the form and has no `values`, or takes no `values` and has some | `bad-request` |
| 8 | `values` do not validate against the form schema, or carry a property it does not declare | `bad-request` |
| 9 | The harness adapter's own rules refuse the answer | `bad-request`, with the adapter's message |
| 10 | `expiresAt` has passed | `expired` |
| 11 | Accept | `sent`, `unconfirmed`: the answer is handed to the harness in the same step |

Two answers are the same when they carry the same `id`, `digest`, `option`, `note` and `values` from
the same caller triple. The desk keeps the identity of an accepted answer for as long as it remembers
the prompt, so a caller whose reply was lost sends the same answer again and gets `ok` with the
current state: while the hand-over is pending, after it ended, and after it proved undelivered. Once
the prompt is forgotten the same answer is `not-found`, `not-executed`, which is safe because prompt
ids are never reused. Of two answers that race, the first one applied is accepted; the same answer
from the same caller then meets check 3, and any other meets check 4.

The reply to an accepted answer is sent once, at the first of these: the prompt closes (the closed
state), the hand-over returns a receipt (`sent`, `delivered`), the hand-over call fails (`sent`,
`unconfirmed`), or 10 s pass (`sent`, `unconfirmed`). The 10 s bound changes no state. A reply carries
the state the desk read right after it applied the event that ended the wait, and a reply at check 3
the state at that check. A reply is true of the moment it was taken, so two replies to one answer can
arrive in either order (reader rules).

What else moves a prompt, from the state it is in:

| Event | From `open` | From `sent` |
| --- | --- | --- |
| The hand-over returns a receipt from the harness side | (no hand-over yet) | `sent`, `delivered` |
| The hand-over returns that the harness applied the answer, or the harness confirms it later | no change | `closed`, `answered` |
| The hand-over proves nothing was handed over, because the exchange had already ended | (no hand-over yet) | `closed`, `undelivered` |
| The hand-over call fails | (no hand-over yet) | no change |
| The harness reports an answer from its own dialog | `closed`, `local` | `closed`, `local`, with the accepted answer as `late` |
| The harness is seen to act on this prompt | `closed`, `local` | `closed`, `unconfirmed`, with that sighting |
| An action with this prompt's subject is seen, or nothing tied to the prompt | `closed`, `withdrawn`, with that sighting | `closed`, `unconfirmed`, with that sighting |
| The harness stops waiting | `closed`, `withdrawn`, nothing seen | `closed`, `unconfirmed`, nothing seen |
| `expiresAt` passes | `closed`, `expired` | no change |
| The settle bound passes | (not running yet) | `closed`, `unconfirmed`, nothing seen |
| The desk closes: the agent stops serving | `closed`, `withdrawn`, nothing seen | `closed`, `unconfirmed`, nothing seen |

A `sent` prompt moves to `delivered` at most once, and nothing moves a closed prompt: a harness report
that meets one is ignored. Once an answer is accepted the desk never gives the dialog back to the
harness, whatever arrives while the receipt is pending.

`details` entries this endpoint uses:

| Kind | Carries | Used by |
| --- | --- | --- |
| `ai.cotal.agent.prompt-state` | `{ state }` | `conflict`, and `failed-precondition` on a closed prompt |
| `ai.cotal.agent.prompt-digest` | `{ digest }` | `failed-precondition` on a digest that differs from the prompt's |
| `ai.cotal.agent.prompt-size` | `{ bytes, limit }` | `resource-exhausted` |
| `ai.cotal.agent.command-state` | `{ state, id? }` | `conflict` on `command-cancel`, `turn-now` and `queue-move`; `id` is present on `queue-move` only and names the item |
| `ai.cotal.agent.queue-limit` | `{ limit }`: `keys` or `sequence` | `resource-exhausted` on `queue-move`: `keys` when its key records are full, `sequence` when the read-back store takes no more order changes |
| `ai.cotal.agent.name-refused` | `{ reason }`: `name-invalid` or `name-taken` | `bad-request` and `already-exists` on `set-name` |

**Commands.** `commands` lists the harness commands and skills the agent runs, and `command` queues
one of them to run as the harness's own command, never as text for its model. `command-cancel`
cancels a queued command, and `command-state` reads how far a command got.

```ts
interface CommandEntry {
  name: string;               // matches ^[^\s\p{C}]{1,128}$ with the ECMA-262 u flag: 1 to 128 characters, none whitespace or Unicode category C
  target: "command" | "skill";
  description?: string;       // 1 to 1024 characters
  inputHint?: string;         // 1 to 256 characters: what `args` takes, when the harness says
}
```

`{ supported: false }` means the agent's connector runs no commands now. It can change within a
lifecycle, such as when the harness extension that runs them starts or stops, so a reader asks again
later. Meanwhile `command`, `turn` and `interrupt` name the cause in their `unimplemented` message,
and the presence `agentEndpoint` field (§6) shows `interrupt`, `turn` and `images` as false.
`{ supported: true }` with an empty list means it runs commands and has none. A list carries at most 512 entries and nothing else
the harness keeps about a command, such as a file path or a skill's body. The agent leaves out a
command whose name `command` cannot carry and shortens a longer text, marking the cut. A failed or
unanswered list is `unavailable`, `not-executed`, never an empty list. The agent waits at most 10 s
for the harness's list.

`command` names an entry by its `target` and `name`. `args` is what the harness gives it, empty when
absent. The effect is that the agent queued the command: the reply carries the command's `id` at
once and never waits for a turn. The agent starts a queued command only while no turn runs. A command
that runs the model runs as a turn of its own, and some, such as OpenCode's `goal clear`, run no
turn. After a command's turn, the messages waiting for the agent go before its next queued command.

```ts
type CommandState =
  | { kind: "queued" }
  | { kind: "taken" }
  | { kind: "started" }
  | { kind: "cancelled" }
  | { kind: "refused"; code: "not-found" | "failed-precondition" | "unavailable"; message: string }
  | { kind: "unknown"; code: "internal"; message: string };
```

The `id` matches `[a-z2-7]{26}`, is random and is never reused. A `message` is at most 2048
characters, and the agent cuts a longer one.

| State | Claim |
| --- | --- |
| `queued` | The command waits for the agent to take it. A caller can still cancel it. |
| `taken` | The agent took the command and is asking the harness to start it. |
| `started` | The harness accepted the command. It does not say that the command's turn finished. |
| `cancelled` | A caller cancelled the command before the agent took it. It did not start. |
| `refused`, `not-found` | The harness has no command or skill by that name. It did not start. |
| `refused`, `failed-precondition` | The harness refused the command. It did not start. |
| `refused`, `unavailable` | The agent stopped while the command was queued. It did not start. |
| `unknown`, `internal` | The harness failed in a way that does not say whether the command started. |

A command is `queued` when `command` accepts it. What else moves it, from the state it is in:

| Event | From `queued` | From `taken` |
| --- | --- | --- |
| The agent takes it on an idle turn | `taken` | (already taken) |
| `command-cancel` | `cancelled` | no change |
| The agent stops serving | `refused`, `unavailable` | no change |
| The harness accepts it | (not asked yet) | `started` |
| The harness refuses it, and nothing started | (not asked yet) | `refused`, `not-found` or `failed-precondition` |
| The harness fails in any other way | (not asked yet) | `unknown`, `internal` |

`started`, `cancelled`, `refused` and `unknown` are final, and nothing moves a final state. A command
that is `taken` when the agent stops stays `taken`: its start may still finish while the process
stops, and its outcome leaves with the process.

| Command | Case | Result |
| --- | --- | --- |
| `command` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `command` | The agent's connector runs no commands, or none of this `target` | `unimplemented`, `not-executed` |
| `command` | The agent is stopping | `unavailable`, `not-executed` |
| `command` | 8 commands are `queued` | `resource-exhausted`, `not-executed` |
| `command` | Otherwise | `ok`, with `{ id }`, at once. The command is `queued`. |
| `command-cancel` | `id` is not known to the agent, or forgotten | `not-found`, `not-executed` |
| `command-cancel` | The command is `cancelled` | `ok`, with `{ state }`. Nothing changes. |
| `command-cancel` | The command is in another state that is not `queued` | `conflict`, `not-executed`, with the state in `details` |
| `command-cancel` | The command is `queued` | `ok`, with `{ state }`: the command leaves the queue as `cancelled` |
| `command-state` | `id` is not known to the agent, or forgotten | `not-found`, `not-executed` |
| `command-state` | Otherwise | `ok`, with `{ state }` |
| `interrupt` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `interrupt` | The agent's connector cannot interrupt a turn, or cannot now | `unimplemented`, `not-executed` |
| `interrupt` | The agent is stopping | `unavailable`, `not-executed` |
| `interrupt` | The harness failed | `internal`, `unknown`: the turn may have stopped |
| `interrupt` | No turn was running | `ok`, with `{ state: "idle" }`. Nothing changes. |
| `interrupt` | Otherwise | `ok`, with `{ state: "interrupted" }`: the turn stopped |
| `set-name` | `name` fails the shared name rule | `bad-request`, `not-executed`, with `name-refused` `{ reason: "name-invalid" }` |
| `set-name` | The agent is stopping | `unavailable`, `not-executed` |
| `set-name` | `name` is the agent's current name and the card carries no label | `ok`, with `{ name }`. Nothing changes. |
| `set-name` | The agent cannot read presence | `unavailable`, `not-executed` |
| `set-name` | Another live instance has the name, compared lowercased | `already-exists`, `not-executed`, with `name-refused` `{ reason: "name-taken" }` |
| `set-name` | Otherwise | `ok`, with `{ name }`: the card carries the name and no `ai.cotal.label` |
| `turn` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `turn` | The agent's connector takes no turn from its owner, or none now | `unimplemented`, `not-executed` |
| `turn` | `images` is present and the agent's harness takes no images | `unimplemented`, `not-executed` |
| `turn` | `text` is empty and `images` is absent | `bad-request`, `not-executed` |
| `turn` | The agent is stopping | `unavailable`, `not-executed` |
| `turn` | 8 commands and turns are `queued` | `resource-exhausted`, `not-executed` |
| `turn` | Otherwise | `ok`, with `{ id }`, at once. The turn is `queued`. |
| `usage` | The agent's connector reports no usage, or none now | `ok`, with `{ supported: false }` |
| `usage` | The harness did not report within 10 s, or failed | `unavailable`, `not-executed` |
| `usage` | Otherwise | `ok`, with `{ supported: true }` and the fields the harness reported |
| `set-model` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `set-model` | The agent's connector cannot switch its harness's model, or cannot now | `unimplemented`, `not-executed` |
| `set-model` | The agent launched under a role its launcher's model policy governs | `failed-precondition`, `not-executed` |
| `set-model` | The agent is stopping | `unavailable`, `not-executed` |
| `set-model` | The harness has no such model | `not-found`, `not-executed`. Nothing changed. |
| `set-model` | The harness refused the switch | `failed-precondition`, `not-executed`. Nothing changed. |
| `set-model` | The harness failed | `internal`, `unknown`: the model it runs is not known |
| `set-model` | Otherwise | `ok`, with `{ model, variant? }`: what the harness runs from its next turn |
| `set-label` | `label` fails the label rule | `bad-request`, `not-executed` |
| `set-label` | The agent is stopping | `unavailable`, `not-executed` |
| `set-label` | Otherwise | `ok`, with `{ label }`: the card carries the label and its name as before |
| `steer` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `steer` | `text` is empty or holds a lone surrogate | `bad-request`, `not-executed` |
| `steer` | `key` names an earlier steer with other text or another run | `bad-request`, `not-executed`, with one `steer-key-conflict` detail |
| `steer` | `key` names an earlier steer with the same text and run | that steer's answer: the same success, or `not-executed` with its code and one `steer-state` detail |
| `steer` | The agent's connector cannot steer a turn, or cannot now | `unimplemented`, `not-executed` |
| `steer` | The agent is stopping | `unavailable`, `not-executed` |
| `steer` | The agent holds 256 steer records | `resource-exhausted`, `unknown` |
| `steer` | `run` is not the run the harness is running | `failed-precondition`, `not-executed` |
| `steer` | Another steer is still with the harness | `unavailable`, `not-executed` |
| `steer` | Under 11 s of the request's time is left | `unavailable`, `not-executed` |
| `steer` | The connector holds the words in its own list and the harness has not taken them | `unavailable`, `unknown`, with one `steer-state` detail, state `pending`: the words are accepted and not yet in the turn |
| `steer` | `key` names an earlier steer whose words are `pending` | `unavailable`, `not-executed`, with one `steer-state` detail, state `pending` |
| `steer` | 5 steers are `pending` | `resource-exhausted`, `not-executed`; no key is bound |
| `steer` | The harness refused the words before its queue, or its turn guard refused them, or the turn ended before the connector's list reached it | `failed-precondition`, `not-executed`, with one `steer-state` detail |
| `steer` | The harness failed, or did not answer within 10 s | `internal`, `unknown`, with one `steer-state` detail: the words may have arrived |
| `steer` | Otherwise | `ok`, with `{ id, delivered: "running-turn" }`: the harness enqueued the words into that turn |
| `turn-now` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `turn-now` | The agent's connector has no `turn`, no stop, no handle of the running turn, or cannot now | `unimplemented`, `not-executed` |
| `turn-now` | `images` is given and the harness takes none | `unimplemented`, `not-executed` |
| `turn-now` | `text` is empty and no image is given | `bad-request`, `not-executed` |
| `turn-now` | `id` is given with `text` or `images` | `bad-request`, `not-executed` |
| `turn-now` | The agent is stopping | `unavailable`, `not-executed` |
| `turn-now` | Under 11 s of the request's time is left | `unavailable`, `not-executed` |
| `turn-now` | `key` names other words or another item, or was used with the other input form | `bad-request`, `not-executed`, with one `turn-now-key-conflict` detail `{ kind, heldId }` |
| `turn-now` | `key` names the same words or item using the same form, or the request is a second delivery of the same envelope `id` | the first request's answer; no queue change or stop |
| `turn-now` | The agent holds 256 `turn-now` records, or the text form would add to 8 waiting commands and turns | `resource-exhausted`, `not-executed` |
| `turn-now` | `id` is unknown to this endpoint | `not-found`, `not-executed` |
| `turn-now` | `id` names an item whose state is no longer `queued` | `conflict`, `not-executed`, with one `ai.cotal.agent.command-state` detail `{ kind, state }` |
| `turn-now` | `id` names a queued command rather than a turn | `failed-precondition`, `not-executed` |
| `turn-now` | Otherwise | `ok`, with `{ id, stopped, where, ahead?, as }` once the stop answered |
| `queue` | The mesh does not authenticate the owner | `unimplemented`, `not-executed` |
| `queue` | Otherwise | `ok`, with `{ runtime, seq, order, held? }` |
| `queue-move` | The caller principal is the agent itself | `permission-denied`, `not-executed`, whatever its row |
| `queue-move` | The mesh does not authenticate the owner | `unimplemented`, `not-executed` |
| `queue-move` | `before` is `id` | `bad-request`, `not-executed` |
| `queue-move` | The agent is stopping | `unavailable`, `not-executed` |
| `queue-move` | The envelope `id`, from the same caller, is still bound, and the request's fingerprint and `key` both equal those bound | the first answer; no queue change |
| `queue-move` | The envelope `id`, from the same caller, is still bound, and the fingerprint or `key` differs | `bad-request`, `not-executed`; no queue change, and the binding stands |
| `queue-move` | `key` names the same fingerprint | the first answer; no queue change |
| `queue-move` | `key` names another fingerprint | `bad-request`, `not-executed`, with one `turn-now-key-conflict` detail `{ kind, heldId }` |
| `queue-move` | The connector takes no turn from its owner, or none now | `unimplemented`, `not-executed` |
| `queue-move` | The agent holds 255 or more `queue-move` records | `resource-exhausted`, `not-executed`, with one `queue-limit` detail `{ kind, limit: "keys" }` |
| `queue-move` | `id` or `before` is unknown to this endpoint | `not-found`, `not-executed` |
| `queue-move` | `id` or `before` names an item no longer `queued` | `conflict`, `not-executed`, with one `command-state` detail `{ kind, id, state }`, for `id` if it is not queued, else for `before` |
| `queue-move` | `id` or `before` names a command | `failed-precondition`, `not-executed` |
| `queue-move` | `before` names an item in the other part of the queue | `failed-precondition`, `not-executed` |
| `queue-move` | A `turn-now` answer for `id` or `before` has not settled | `unavailable`, `not-executed` |
| `queue-move` | The move changes the order and the read-back store takes no more admissions | `resource-exhausted`, `not-executed`, with one `queue-limit` detail `{ kind, limit: "sequence" }` |
| `queue-move` | Otherwise | `ok`, with `{ id, runtime, seq, order, held? }` |
| `options` | The caller principal is the agent itself | `permission-denied`, `not-executed` |
| `options` | The agent's connector cannot read its settings, or cannot now | `unimplemented`, `not-executed` |
| `options` | The agent is stopping | `unavailable`, `not-executed` |
| `options` | The harness did not answer in time, or too little of the request's time is left | `unavailable`, `not-executed` |
| `options` | The connector's read breaks the settings contract | `internal`, `not-executed` |
| `options` | Otherwise | `ok`: the harness's settings now, with the agent's unsettled writes |
| `set-option` | The caller principal is the agent itself | `permission-denied`, `not-executed` |
| `set-option` | The agent's connector cannot write its settings, or cannot now | `unimplemented`, `not-executed` |
| `set-option` | The agent is stopping | `unavailable`, `not-executed` |
| `set-option` | An earlier write to the setting is not settled | `failed-precondition`, `not-executed`, with one `option-unsettled` detail naming that write's value |
| `set-option` | The agent holds 16 writes not yet settled | `resource-exhausted`, `not-executed` |
| `set-option` | Under 11 s of the request's time is left, at the request or at its turn | `unavailable`, `not-executed` |
| `set-option` | The harness has no such setting | `not-found`, `not-executed` |
| `set-option` | The value is not of the setting's type or not among its choices | `bad-request`, `not-executed` |
| `set-option` | The setting is locked, or the harness refused the write | `failed-precondition`, `not-executed` |
| `set-option` | The harness failed, or did not confirm within 10 s | `internal`, `unknown`: the setting may change later, and reads show it `unsettled` |
| `set-option` | The harness confirmed, but the settings could not be read back | `internal`, `executed` |
| `set-option` | Otherwise | `ok`: the settings after the write |

**Names.** `set-name` changes the agent's display name, `card.name` (§6), and nothing else: the
principal, the lifecycle, and every subject, durable and grant keyed by them stay as they are. The
agent checks the name against the shared name rule (1 to 128 UTF-16 code units, no leading or
trailing whitespace, no line break, no `/` or `\`, no unpaired surrogate), then reads presence (§6)
and refuses a name that another live instance carries, compared lowercased as an `@mention` resolves
it. The input takes any string, so every name the rule refuses gets the same typed refusal. A name in
another case than the agent's own current name is a change. The agent runs its `set-name` requests
one at a time, so the check and the change are one step for that agent, and republishes presence once
the card changed, without waiting for its next heartbeat. The same record drops the card's
`ai.cotal.label` (labels from the first message, below), which readers show in place of the name.
Two agents can still take one name at once, because presence is advisory. Messages the agent sends afterwards carry the new `from.name`, and stored messages keep
the name they were sent under (§5). A launcher that starts the same lifecycle again, such as after a
crash or a preserved resume, keeps it under the same principal and SHOULD start it with the name its
presence last showed.

**Labels.** `set-label` sets the label readers show in place of the agent's name,
`meta["ai.cotal.label"]` (§6), and nothing else: `card.name` stays, so `@mentions`, direct messages
and name lookups still resolve it. The label rule is the one a label from the first message meets
(below): the shared name rule, at most 40 code points, and words separated by single spaces. The agent
refuses a label that breaks the rule as it stands and does not clean it. The input takes any string,
so every label the rule refuses gets the same refusal. A label need not be unique, so the agent reads
no presence for it. The agent runs `set-label` in turn with `set-name` and republishes presence once
the card changed. A later `set-name` drops the label.

**Turns.** `turn` gives the agent a turn on its owner's own words, as if the owner typed them at the
harness's own input, never framed as a message from a peer. `text` is at most 262144 characters.
`images` carries 1 to 16 images, each `{ mimeType, data }` with `mimeType` one of `image/png`,
`image/jpeg`, `image/gif` and `image/webp` and `data` its bytes in standard base64; the whole request
still fits the connection's `max_payload`. A turn joins the queue `command` uses: the reply carries
its `id` at once, the agent takes it only while no turn runs, the bound of 8 counts commands and turns
together, and `command-state` and `command-cancel` take its `id` with the same states and claims.
`started` says the harness accepted the turn; it does not say the turn finished. The harness's
refusal is `refused`, `failed-precondition`, and nothing started.

**Turning now.** `turn-now` gives the agent a turn on its owner's own words ahead of every queued
command, turn and waiting message, and stops the turn it is running. `text` and `images` are as
`turn` takes them. The `id` form takes the id of a turn already queued on this endpoint in place of
text and images. It promotes that item, keeping its id and its place in read-back. If it already has
`turn-now` priority, it keeps its place among those items. A known item that is no longer queued is
a `conflict` for the same reason as in `command-cancel`: its current state prevents a queue change.
Refusals neither move an item nor ask the harness to stop.

In one step the agent puts the new or promoted item at the front of the queue `command` and `turn`
use, behind earlier `turn-now` items, takes its connector's handle of the turn running, and asks the
harness to stop that turn only. A turn that ended first is not stopped, and a turn that starts after
the step is never stopped. Until the stop answers, at most 10 s, the agent starts no item, this one
included, so a stop can never reach the owner's new words: a stop that names no turn can at worst
find the turn already ended and stop nothing. The reply follows the stop's answer at once. `stopped`
is `interrupted` when the harness stopped the turn, `idle` when none ran, `refused` when the harness
did not accept the stop and nothing changed, and `unknown` when the harness failed or did not answer
within 10 s and the turn may have stopped. `where` is the item's place then: `started` when the
harness accepted the words, `taken` while it is being asked, or `queued`. `ahead`, present exactly
with `queued`, counts the items that start first: earlier `turn-now` items, and 1 for the running
turn when `stopped` is `refused` or `unknown`. After `refused` or `unknown` the words stay at the
front and start when that turn ends, and `command-cancel` with the `id` removes them like any queued
turn. `as` says how the harness takes the words: `user` as the owner's own message, or `note` as a
plugin's note. The agent replies within 10 s of the request, so a caller sets a deadline of at
least 11 s, and SHOULD wait 15 s as for other commands. `key` is 16 to 64 characters of
`[A-Za-z0-9_-]` that the caller makes for this one request. A key binds when the item is queued or
promoted and keeps that first answer: a repeat with the same key and words or item id, or a second
delivery of one envelope `id`, answers the first answer without changing the queue or stopping a
turn again. The agent holds a key and an envelope until 60 s
after the later of the last deadline of a request that met it and the stop's answer, and holds at
most 256 such records. The `id`, `command-state`, `command-cancel` and `sent` treat the item as a
`turn`. An agent serves `turn-now` only when its connector names the running turn and either its
harness stops that turn alone or the connector checks the handle in the same step as the stop.

**Ordering the queue.** `queue` lists the queued items in the lane's take order, each
`{ id, kind, now?, launch? }`: the `turn-now` items first with `now: true`, then the rest. It says the order in
which the agent hands queued items to its harness, not when each starts: messages waiting for the
agent can go before the next ordinary item, the harness's readiness and a pause gate every take, and a
`turn-now` stop holds them. While the launch's first command waits for the harness to run commands,
`held` names it and `order` leaves it out; it starts only once released, or is refused after 60 s.
If the store admits it, the launch command appears first among ordinary items with `launch: true`
whenever it is queued and not held. This includes a command queued at seed, never held, and a
command released after being held. A `turn-now` item still goes before it. `runtime` and `seq` are
those a `sent` list taken at the same step carries. Ids are unique, `now` marks a prefix of turns,
`launch` marks at most the first ordinary item, which is a command, and `order` with `held` holds at
most 8 items. The first legal slot of the rest is right after the `launch` entry when there is one,
else its first position; of the `turn-now` items, their first position. `seq` moves on every change of
this order: a move, a promotion by `turn-now`, and the release of the first command. `queue-move`
moves one queued turn before another queued turn (`before`), or to the `front` (its part's first
legal slot) or `back` of its part of the queue: the `turn-now` items, or the rest. A turn moves only
within its part, and never before the launch's first command while that is queued. A move stops no
turn, starts nothing and changes no state or `n`; a move to the turn's own position, `front` from the
first legal slot included, changes nothing. Moves apply to the queue as it is when they land, and
the last one wins. `key` works as for `turn-now`, in a table of its own scoped to the endpoint: a key
binds only on `ok` and keeps that answer; a refusal binds nothing. The fingerprint is
`move:<id>:before:<before>` or `move:<id>:to:<front|back>`. A second delivery of an envelope `id`
that is still bound answers the first answer only for the same caller, fingerprint and `key`; any
other request under that envelope `id` is `bad-request`, `not-executed`, and a live binding is never
overwritten. The agent holds a record until 60 s after the later of the last deadline of a request
that met it and its answer, and at most 256 records, for as long as the endpoint stays open. A request
that reaches the agent after its record expired, or after the endpoint was opened again, runs as a
new move. A repeat after the agent began stopping answers `unavailable`, `not-executed`. These
commands serve only where the mesh authenticates the owner, and any of the owner's sessions may
reorder any queued turn. `queue` does not refuse the agent itself; `queue-move` does.

**Sent.** `sent` and `sent-item` read back what the owner sent the agent, so a reload, a second
device or a resumed session shows the owner's own words and commands. The agent keeps a read-back
store per endpoint open, fed by the queue `turn` and `command` share: each accepted turn and command,
the launch's first command included, is one item under the `id` its reply carried.

- **What `sent` returns.** Every item the store keeps, at most 128, in ascending `n`, in one reply:
  no cursor, no page. `n` is given when the agent accepts the item, 1 for the first and one higher
  for each. `accepted` is the highest `n` given (0 before any) and `dropped` the items evicted. `seq`
  moves on every change a list would show and on every change of the order `queue` shows, and
  `runtime` is the presence `runtime`'s `id` and
  `startedAt`. `n`, `seq`, `accepted` and `dropped` only grow within one endpoint open; a later open
  starts an empty store whose `seq` starts above every `seq` the runtime used.
- **An item.** `id`, `n`, `kind`, `status` and `at` are required. `kind` is `turn`, `command` or
  `steer`. A steer is an item from the moment its words are handed over, under the `id` its answer
  names: it starts `taken`, never `queued`, carries its words as `preview`, its `key` and the `run` it
  was for, and has no cancel. A revision 8 agent never lists one. `status` is the
  `CommandState` kind; `code` is present only with `refused` (`not-found`, `failed-precondition`,
  `unavailable`) or `unknown` (`internal`). `at` is the acceptance time. A turn carries `preview`, 1
  to 200 code points of its text, absent when the text is empty, `images`, 1 to 16, absent for none,
  and has at least one of the two; `published: true` marks a turn its connector also writes to its
  transcript, fixed at acceptance. A command carries `target` and `name`, `args: true` when its args
  were non-empty, and `output: { bytes }`, the UTF-8 size of the answer it took (0 for an empty
  answer), absent before any. `run` is `{ threadId, runId, messageId? }`, each `[^\s\p{C}]{1,128}`,
  where the item's turn shows in the agent's event transcript, absent while unplaced. A steer's
  `run` gains `messageId` once its words were appended: the id of the message they show as in that
  run. It stays absent when the connector cannot name that id, and a caller ties a steer to a
  transcript message only by an equal `messageId`.
- **What `sent-item` returns.** The item's `state` with its message, `text` (a turn's words or a
  command's args, when there are any), and `output` (a command's answer, when it reported one). A
  body is marked in `cut` as `{ of, kept }`, its UTF-8 bytes as accepted and as returned, exactly when
  it is shorter than the one accepted; the store or the reply may have cut it, and the mark does not
  say which. `cut` names only a body the reply carries. The reply is cut to fit 524,288 bytes, the
  endpoint's floor, filling `output` then `text`, each cut only at a code point. An id the store does
  not keep is `not-found`, `not-executed`. A detail carries no row: rows and their status come only
  from `sent`.
- **Retention.** At most 128 items and 4 MiB of bodies, the UTF-8 of stored text and answers. A step
  that needs room evicts ended items oldest `n` first, never an unfinished one and never its own, then
  stores its body cut at a code point to the room left. A late `run` or `output` for a kept item
  replaces the stored one, and one for an item no longer kept is ignored. A body is normalised once,
  each lone surrogate replaced with U+FFFD, and the preview, `of` and the stored bytes come from that
  one string. An acceptance is refused `resource-exhausted`, before it takes an `n`, unless at least
  293 `seq` values remain after it, so every step a kept item can still need fits, one promotion of
  each queued item and the release of the first command included.
- **Checks the schema cannot make.** The agent MUST NOT reply, and a reader MUST NOT use a reply,
  that fails one: in a list each `id` once, `n` strictly ascending, every `n ≤ accepted`, and
  `items.length + dropped = accepted`, so a list is the whole retained set; in a detail `id` is the id
  requested, a marked body's `kept` equals its UTF-8 size and is below `of`, and an unmarked text
  begins with exactly the preview, a marked one agreeing with it on their common prefix.
- **Owner authentication.** On a mesh that does not authenticate its owner, an open or shared-token
  mesh, the `owner` word is self-asserted (§13.21): the agent keeps no copy and both commands answer
  `unimplemented`, `not-executed`.

The queue takes one command at a time: a take made while another take is in flight takes nothing,
and once that take settles it answers that nothing is queued, or that the harness is busy, so a
connector checks its harness is free before it takes again. Nothing in the store is ever sent to
the harness again.

**Usage.** `usage` reads what the agent's harness reports now: `context` is `{ used, size }`, the
tokens in the model's context window and the window's size, and `cost` is `{ amount, currency }`, the
session's cost so far, `amount` a non-negative number and `currency` an ISO 4217 code. A field the
harness has not reported yet is absent, so `{ supported: true }` alone means nothing is known yet. The
agent waits at most 10 s for the harness.

**Models.** `model-choices` searches the selectable model IDs of the launch-owned running harness.
It does not start a harness, make a model request, select a model, or reuse a launch or machine catalog.
`query` has at most 256 characters and no control, format or line separator characters. Trim its
leading and trailing spaces and match a case-insensitive substring. With no query all models match.
An exact case-sensitive match comes first, then model IDs in string order. At most 32 distinct models
are returned. `more` means other models match, and the caller can refine the search. Each model row
contains only its model ID and at most 16 distinct explicit variant IDs in string order. An empty
variant list still permits the model default. The ID bounds match `set-model`. The reply names the
addressed runtime and is at most 192 KiB. No response includes provider settings, keys, headers,
location or raw errors. Unsupported connectors and open meshes answer `unimplemented`; a model
locked by launch policy answers `failed-precondition`; an unreadable or displaced inventory answers
`unavailable`. An answer too large to represent is `resource-exhausted`. These refusals are
`not-executed`. The read authorizes nothing about a later write.

`set-model` switches the model and the variant the agent's harness runs, from its next
turn at the latest. A harness that takes the switch within a running turn runs the rest of that turn
on it from its next model request. `model` is at most 256 characters and `variant` at most
64, neither holding whitespace or a Unicode category C character. An absent `model` keeps the model
the harness runs and changes only the variant. An absent `variant` leaves the variant to the
harness, which runs the model's own default or keeps the one in force, as it does on its own. The
connector checks the model and variant against what the harness offers before it switches, where
the harness can say, and a refusal changes nothing. The answer names the model the harness runs from
its next turn as the harness names it, and the variant it runs, absent when the harness names none.
The agent runs its `set-model` requests one at a time. Once the harness took a switch, the agent's
card carries the model and variant as `meta.model` and `meta.variant` and as
`meta["ai.cotal.model-set"]`, and a later report of the harness's model does not replace them. A
launcher that starts the same lifecycle again, such as after a crash or a preserved resume, SHOULD
start it on the model and variant `ai.cotal.model-set` last showed in the agent's own live presence,
after checking the value as it checks a launch model. A launcher that governs a role's models at
launch tells an agent it launched under that role, and such an agent refuses every `set-model` as
`failed-precondition`, naming the policy: the policy is judged at launch, and a switch would
bypass it. The reference launchers pass the role in the launch environment as
`COTAL_MODEL_POLICY`.

**Steering a turn.** `steer` hands the owner's words to the turn the agent is running, for the run
the owner names as the transcript shows it. It never starts or queues a turn. The connector resolves
`run` to the native turn its map holds and hands the words over with the harness's own expected-turn
guard, so a turn that ended in between refuses them. One steer is with the harness at a time, from
the hand-over until the harness answers it, also after the agent has replied `unknown`; another
meanwhile is refused at once, and the client keeps its words. `key` is 16 to 64 characters of
`[A-Za-z0-9_-]` that the caller makes for this one steer. A key binds to a steer when the words are
handed over, and a refusal before the hand-over binds nothing, so a later request may use that key
again. A bound key keeps its first answer: a later request with the same key, text and run hands
nothing over, and one with other text or another run is refused. The agent holds a bound key until 60
s after the later of the last deadline of a request that met it and the harness's answer, and never
drops a key whose words are still with the harness. A second delivery of one request, the same
envelope `id`, answers what the first answered, while its key is held or, for a refusal before the
hand-over, until 60 s after its deadline. The agent holds at most 256 records in all: bound keys, the
answers it keeps for second deliveries, and its refusals before a hand-over. At that bound a new key
is refused `resource-exhausted`, unless an earlier step refuses the request, and an answer is given
but not kept. `error.outcome` describes the request that drew the reply, so a request that met a held
key is `not-executed`, and the steer's own state is in its one detail: `{ kind:
"ai.cotal.agent.steer-state", id, state, code? }`, `state` one of `handed-over`, `pending`, `delivered`,
`refused` and `unknown` and `code` exactly with `refused`; or `{ kind:
"ai.cotal.agent.steer-key-conflict", heldId, heldState }` naming the steer the key is bound to. A
refusal from `steer` carries at most one detail, and a refusal before the hand-over carries none.
`delivered` means the harness enqueued the words into that turn, not that the model read them.
A connector serves `steer` only when its harness offers an expected-turn guard, a success it emits
only after the words are in that turn's queue, and refusals it emits only when they are not. A
connector that cannot enqueue the words at once, because the harness takes a person's words only at a
boundary of the turn, holds them in its own list and says so: the agent answers `unavailable`, `unknown`,
with a `steer-state` detail whose state is `pending`, which means the words are accepted and are not yet
in the turn. That answer frees the one hand-over slot, and the key stays held, with at most 5 steers
pending at once; a sixth is refused `resource-exhausted`, `not-executed`, and binds no key. When the
connector learns that the harness accepted the words for that turn, the steer is `delivered`. A
harness that carries the words with the turn's next request reports its acceptance of them and not
that a request carried them, so `delivered` on such a seat says the first and never the second; when the turn ended or the
harness refused the words first, it is `refused` with `failed-precondition`, nothing was enqueued and
the words are dropped; when the connector cannot tell, it is `unknown`, never `delivered`. A repeat of
the request under the key reads the state the steer is in, and no other state replaces `delivered`,
`refused` or `unknown`. Each steer is an item of the read-back store from its hand-over (above),
`taken` while it is `handed-over` or `pending`, `started` when `delivered`, `refused` with its code
when `refused`, and `unknown` when `unknown`, and each change moves the store's `seq`, so a reader that
follows `sent` learns of it without asking for the key. A reader that does not know `pending` reads a
detail whose state it does not know as no state. On a mesh that keeps no read-back copy the words of a
dropped steer are not kept and the key is the only way to ask. `text`
is 1 to 16,384 code points, each run id a token of at most 128 code points with no white space
and no control, format, surrogate, private-use or unassigned code point. The agent waits at most 10 s
for the harness before it replies, and a refusal message is at most 512 UTF-8 bytes. A steer is
handed over only while the serve that received it is open: once the agent starts to stop, a request
not yet handed over is refused `unavailable`, also one that was already being admitted.

**Settings.** `options` reads the harness's session settings, and `set-option` changes one. The
connector reads them from the harness for every request; the agent keeps no copy. `options`,
`set-option` and `set-model` take turns, one at a time, in the order they arrive. The agent waits at
most 10 s for the harness, for a write and for a model switch alike; one it has not answered by then
leaves the line, so the next operation goes on, and a model switch still answers its own caller when
the harness does. Until a write's own late answer arrives, reads show its value as the setting's
`unsettled`, or in `unlisted` when the setting is no longer listed or its type no longer fits the
value, and another write to that setting is refused. When the connector sends a
write it checks the setting, the value and the lock against the harness's state at that moment, and
refuses without sending when one fails. A setting is a select with 1 to 16 choices or a boolean, and
applies `now` or from the `next-turn`; `pending` exists only with `next-turn`. `unsettled` and
`unlisted` are the agent's own: a connector's read never carries them, and a read that carries either,
or any field beside `supported` and `options`, breaks the settings contract. Ids match `^[a-z0-9-]{1,64}$`
and are unique in a list, values and choice values are tokens of at most 64 code points, names are at
most 80 code points and descriptions and lock reasons at most 200, and a reply lists at most 16
settings. `seq` names one list: two replies with the same `runtime` and `seq` carry the same settings.
The unsettled writes and `seq` belong to the runtime: a re-serve under the same `runtime.id` still shows
them and starts at a higher `seq`, and another runtime never does. The 16 writes not yet settled count
every write admitted and not ended: one waiting for its turn, one with the harness, and one left
`unknown`. A queued read or write is checked again when its turn comes: a connector that cannot read
or write its settings by then refuses it `unimplemented`, and once the agent starts to stop, a write
that has not reached the harness is refused `unavailable` and is never sent.

**Settings that widen.** A setting that widens what the harness may do without asking, such as its
approval policy or sandbox, is writable only to a value its launch names. A launcher names them in
`fixedOptions`, a map of setting ids to the 1 to 16 values the owner may choose (at most 16 settings,
with the id and value patterns of `options`). A setting the map does not name is locked, and an
absent map and an empty one mean the same: nothing may widen. The connector lists such a setting
`locked` when its launch allows no value besides the one in force, and refuses any other write
`failed-precondition` before the harness is asked; a seat launched under a governed role's model
policy refuses every such write. A launch whose own starting value lies outside the set it names is
refused before the seat starts, rather than narrowed to a value the launcher did not choose. The map
reaches the seat only in its launch material file, which the launcher writes owner-only, and never in
the environment or on the `agent` endpoint, so no caller of the agent's commands and no process the
agent starts can set it. The seat reads it once at start, before the harness starts, and the file is
removed then, so it is outside every path the harness's sandbox may write. On Windows, owner-only is
the file's ACL, which grants the launching account alone. A Manager keeps the map in its launch record
and writes it into a fresh material file on every resume and restart; it never reads it back from a
file the seat could change. A delegated runtime, whose child launch has no material file, refuses a
spawn that names fixed options. A Manager refuses a spawn that names a setting its connector does not
enforce (`Connector.fixedOptions`). How a caller names the map on a public launch surface is not
specified by this revision. Where a harness lets another of its clients, an attached terminal
included, write a wider value, the seat can only detect it after the harness took it: it writes the
allowed value back and interrupts a turn that starts outside the set, and a command that turn ran
before the interrupt has run. The harness's own managed requirements, such as Codex's
`/etc/codex/requirements.toml`, are the boundary such a client cannot cross; a seat's fixed options
are not.

**Labels from the first message.** A launcher MAY ask a new agent to label itself from the first
message it receives (the Manager `spawn` field `autoName`, §9). The agent's own connector then
makes one request to the agent's own model, outside the agent's conversation and with no tools: a
fixed instruction to name the message and not answer it, and the message itself, cut to 8000
characters. The message is the launch prompt when there is one, else the first live direct message
or `@mention` addressed to the agent by a principal of the agent's own owner; history read at join
and a delivery daemon's notice are not messages to it. A message from any other owner's principal
neither labels the agent nor ends naming, so the owner's next one still labels it. The agent takes
the first line of the reply, without a `Name:` or `Title:` prefix, quotes, emphasis or a trailing
period, with `/` and `\` as spaces, cut at a word boundary to 40 code points, and refuses a result
the shared name rule refuses. The result is the agent's label, `meta["ai.cotal.label"]` (§6). It
never changes `card.name`: the launch name stays the agent's address, so `@mentions`, direct
messages and name lookups resolve it before and after the label, and a label need not be unique.
From launch until naming settles, the card carries `meta["ai.cotal.naming"] = "pending"`; the agent
removes the key when naming settles, whether it took a label, its model failed or answered with no
usable label, 60 s passed, the owner renamed or labelled it, or the agent stopped. A label and the removal of the
key reach presence in one record, so no reader sees a label while the key is still `pending`. A
failed naming leaves no label: the agent tries no other model and no substitute label. An owner
`set-name` or `set-label` before naming settles ends naming with no label of its own, and the owner's
name or label stands. Only the
agent's own connector writes `ai.cotal.label`; an agent file cannot set it or `ai.cotal.naming`. A
connector that cannot make the request never shows the key, and an agent started with the name its
presence last showed does not label itself, so a relaunch shows no label. A client MAY wait for the
key to clear before it offers `set-name`. Both keys are advisory, like all card metadata.

**Interrupt.** `interrupt` stops the turn the agent is running, whatever started it, as the
harness's own stop does at the agent's terminal. The reply comes once the harness answered. The
connector then ends that turn as it ends one its user stopped, and the agent takes its next queued
command. `interrupt` never moves a command's state:
a `taken` or `started` command whose turn it stops keeps its state, and a `queued` command stays
queued. A command queued behind a turn that never ends waits until the owner interrupts that turn.

**Native controls.** `native-controls` reads the native controls of the agent's harness as closed,
typed rows: its MCP servers, its extensions and skills, its saved sessions and their history, its
checkpoints, its tasks, its accounts, its rate limits, its permission rules, its hooks and its
settings. `native-action` carries out one offered action on one row, and `native-action-state` reads
how far an action got. They are never a generic native request: every kind, action, scope, state and
argument is a closed enum or a bounded field of the revision 11 schemas, and nothing carries a native
command, a path, a native id or a schema generated from the harness. An action never starts a turn.

All three take `runtimeId`, the presence `runtime.id` the caller pinned. A request whose `runtimeId`
is not the serving runtime's is `failed-precondition`, `not-executed`. Opaque tokens use
`[A-Za-z0-9_-]`: a resource id is 16 to 96 characters, issued by the connector and bound by it to the
row's kind, native identity and scope; a revision is 16 to 64; a cursor is 24 to 96; a `key` is 16 to
64, made by the caller for one action.

| `kind` | Row fields beside the common header | Actions its rows offer |
| --- | --- | --- |
| `mcp` | `origin` (`configured` or `catalog`), `transport` (`stdio`, `http`, `sse`, `sdk`, `other`), `connection` (`connected`, `connecting`, `disconnected`, `failed`, `needs-auth`, `disabled`, `unknown`), `enabled?`, `tools?` | `mcp-enable`, `mcp-disable`, `mcp-reconnect`, `mcp-remove`, `mcp-sign-in` on a configured row; `mcp-add` `{ name? }` on a catalog row only |
| `extensions` | `category` (`plugin`, `skill`, `extension`, `output-style`), `enabled?`, `version?`, `origin?` (`installed`, `catalog`, `builtin`) | `extension-install`, `extension-remove`, `extension-enable`, `extension-disable`, `extension-reload` |
| `sessions` | `state` (`saved`, `active`, `archived`, `unknown`), `updatedAt?`, `current?: true`, `parentId?` | `session-rename` `{ title }`, `session-archive`, `session-unarchive` |
| `history` | `role` (`user`, `assistant`, `system`), `text` (0 to 4096 code points), `at?`, `cut?: true`, `checkpointId?` | none |
| `checkpoints` | `checkpointType` (`conversation`, `files`), `at?`, `sessionId`, `filesAffected?` | `checkpoint-preview`, `checkpoint-restore` `{ previewKey }` |
| `tasks` | `taskType` (`agent`, `background`, `terminal`, `goal`), `state` (`running`, `completed`, `failed`, `stopped`, `unknown`), `parentId?`, `startedAt?` | `task-stop` |
| `accounts` | `state` (`signed-in`, `signed-out`, `managed`, `unknown`), `provider?` | `account-sign-in`, `account-sign-out` |
| `limits` | `unit` (`percent`, `requests`, `tokens`), `used?`, `limit?`, `resetAt?` | none |
| `rules` | `effect` (`allow`, `ask`, `deny`), `subject`, `editable` | `rule-remove`, `rule-set-effect` `{ effect }` |
| `hooks` | `event`, `enabled?`, `editable` | `hook-enable`, `hook-disable` |
| `settings` | `setting` (`[a-z0-9-]{1,64}`), `value` (a boolean or a token), `choices?` (1 to 16 unique values of the value's type), `editable` | `setting-set` `{ value }`, offered only with `choices` |

Every row has the header `id`, `title` (1 to 120 code points), `description?` (1 to 240), `scope`
(`session`, `project`, `profile` or `managed`) and `actions`: at most 16 offers, each `{ action,
availability: "enabled" }` or `{ action, availability: "locked", reason }`, one per action and only of
the row's kind. An action the connector does not carry out is left out, never offered locked. An
action with no arguments takes `args: {}`. Text fields are one line with no Unicode category C
character, except that history `text` keeps newlines. A timestamp has the one form of this section;
a count is 0 to 2^31 - 1, a measured number 0 to 2^53 - 1, and a `percent` 0 to 100. An optional
field is absent when the harness does not know it, never a made-up false or zero. A row carries no
URL, configuration, header, email, workspace id, credential, command text, raw native id or path.

`kind: "catalog"` takes no `resourceId`, `cursor` or `limit` and lists the kinds the seat serves, in
the table's order, as `{ kind, writable }`; `writable` says the connector carries out at least one
action of that kind other than `checkpoint-preview`. It never says the caller may. `history` requires
`resourceId`, a row of the latest `sessions` view; every other kind refuses it. `limit` is 1 to 32,
20 when absent. A page carries at most `limit` rows, each at most 24576 bytes of JSON, and the whole
reply at most 196608 bytes and never above the connection's `max_payload`. A page that does not fit
is `resource-exhausted`, `not-executed`; a longer history text is cut and marked `cut: true` by the
connector. `nextCursor` names the next page of the same native view and expires 120 s after it was
issued: an expired or forgotten cursor is `not-found`, a cursor of another kind, resource or page size
is `bad-request`, and a next page from a view that changed meanwhile is `failed-precondition`. The
caller then reads from the first page. A failed or unanswered read is `unavailable`, `not-executed`,
never an empty page; an empty page is a real empty view and grants nothing. The agent waits at most
10 s for the harness, and a read that breaks the row schema or the rules below is `internal`.

The rules the schemas cannot make, which the agent checks before it replies and a reader before it
renders: each action at most once in a row and of the row's kind; a `catalog` MCP row offers only
`mcp-add` and a `configured` one never offers it; a `settings` row offers `setting-set` only with
`choices`, its choices are unique and hold its `value`; a `limits` row's `used` is not above its
`limit`; each row id at most once in a page.

`revision` names one kind's view in this runtime. A detectable native change makes every earlier
revision stale and forgets every cursor, and so does a serve that stops or starts: a read still in
flight then answers `failed-precondition`, `not-executed`, and leaves no cursor and no view behind. A
revision is never reissued after a change, even when the connector names the same view again. A
`history` page belongs to the `sessions` view its `resourceId` came from, and a changed `sessions`
view ends its paging. Of two first pages of one kind, the one requested later holds admission; the
other answers `failed-precondition`. The agent validates a whole page and measures the reply before it
keeps any cursor or view of it, and keeps its own copy of each row's offers and choices, so a row
the connector changes afterwards changes nothing it admits. `native-action` names the revision it was offered under,
and is refused before the harness is asked, `not-executed`, and without binding its key:

| Case | Result |
| --- | --- |
| The caller principal is the agent itself | `permission-denied` |
| `runtimeId` is not the serving runtime's | `failed-precondition` |
| The mesh does not authenticate the owner, or the connector serves no native controls now | `unimplemented` |
| The agent is stopping | `unavailable` |
| `key` names an earlier action with another action, resource, revision or args | `bad-request` |
| `key` names an earlier action, from another envelope or another caller | `failed-precondition`; its state stays readable |
| `key` names an earlier action, from the same caller triple and the same envelope `id` | that action's current state, `ok` |
| The connector does not carry out this action | `unimplemented` |
| The runtime holds 256 action records | `resource-exhausted` |
| `revision` is not the latest view of the action's kind | `failed-precondition` |
| `resourceId` is not a row of that view | `not-found` |
| The row does not offer the action, or offers it `locked` | `failed-precondition` |
| `setting-set`'s value is not one of the row's choices | `bad-request` |
| `checkpoint-restore`'s `previewKey` is not this runtime's live, restorable preview of that row | `failed-precondition` |
| Another action of this runtime is still with the harness | `unavailable` |
| Under 11 s of the request's time is left | `unavailable` |
| Otherwise | the action is handed to the harness and the key binds |

One action of a runtime is with the harness at a time. It stays with the harness from the hand-over
until the harness settles it, also after the agent answered `unknown`, and no timeout ends that. The
connector checks the row against native state again when it acts, and its launch policy decides
which actions it offers at all. Once the key bound, `native-action` answers `ok` with
`{ runtime, key, state }`:

```ts
type NativeActionState =
  | { status: "applying" }                       // with the harness, not settled
  | { status: "applied" }                        // the harness confirmed the effect
  | { status: "refused"; code: string; reason: string }  // the harness proved it had no effect
  | { status: "unknown" }                        // the outcome is not known
  | { status: "authorizing"; url: string; expiresAt: string }  // mcp-sign-in and account-sign-in only
  | { status: "preview"; restorable: boolean; filesAffected?: number; reason?: string; expiresAt: string };  // checkpoint-preview only
```

`code` is one of `bad-request`, `not-found`, `failed-precondition`, `permission-denied`,
`unavailable`, `unimplemented` and `resource-exhausted`; `reason` is one line of 1 to 240 code
points, the agent's own, never the harness's words. The agent waits at most 10 s for the harness:
an action it has not answered by then reads `unknown`, a later answer to the hand-over changes
nothing, and only a later native outcome moves it to `applied` or `refused`. `applying` and
`authorizing` move the same way. A hand-over answer the agent cannot check (an expiry that is not a
time, a preview without a boolean `restorable`, a link that breaks the rule below) reads `unknown`.
No reply, refusal message or log line carries connector text: an error, a refusal reason or a
reason the connector serves nothing now stays with the connector.

`url` matches `^https://[A-Za-z0-9\[-][!$-?A-~]*$` and is at most 2048 bytes: lowercase `https`,
then printable ASCII with no `"`, no `#` (no fragment) and no `@` (no user info). The agent
and every reader check this same rule. The owner opens it once to sign in on the agent's host. It
appears only in a `native-action` or `native-action-state` reply, never in presence, a log, an event
or a message. Once `expiresAt` passes, at most 300 s after it was issued, the state becomes
`unknown`, the URL is gone and the presence counter moves, whether or not anyone read it. A
`preview` changes nothing and expires within 120 s; `checkpoint-restore` takes its key.
`native-action-state` answers the current state of a key this runtime holds, and `not-found` for one
it does not. A caller whose `native-action` reply was lost reads it there on the same runtime, and
never sends the action again under a new key. Records last as long as the runtime, settled ones
included, and another runtime never knows them.

The connector opts in on its dispatcher with the kinds it reads, the actions it carries out, an
optional cause that it serves none now, and an optional change signal. The endpoint serves the three
commands only on a mesh that authenticates the owner: on an open or shared-token mesh, and for a
connector that serves no kind, all three answer `unimplemented`, `not-executed`.

**What the agent serves now.** The agent's presence `agentEndpoint` field (§6) says which of
`interrupt`, `turn`, images with a turn, `usage`, `set-model` and `sent` it serves at the moment, and
its presence `sent` field (§6) counts the items its store holds `queued` and carries the store's
`seq`. A caller that has another way to reach the agent, such as a launcher's own interrupt, picks
one path from that field
before it sends anything, and reports that path's failure as it is.

The bounds:

- At most 8 commands and turns are `queued`. Only `queued` ones count.
- A queued command waits until the agent takes it, a caller cancels it, or the agent stops. It has no
  time bound, and it lives at most for the agent's lifecycle.
- When the agent stops serving, every `queued` command becomes `refused` with `unavailable` before
  the serve stops. A `taken` command may have started.
- The agent remembers the last 32 commands to end. An older id is `not-found`, which is safe because
  ids are never reused.
- A process that exits takes its queue with it.

**Before launch.** A launcher lists what a new agent will run, and starts the agent with one of those
entries as its first turn, through the Manager that launches it. Both are part of the Manager
contract, revision 54 (§13.6).

The Manager command `harness-commands` is an untargeted ephemeral `manager.spawn` launch read. It
MUST be minted where `list-dir` is, and MUST NOT be added to standing agent spawn or workflow
placement grants. Its closed input is `{ agent: string, cwd: string }`: the harness, as `spawn`'s
`agent` names it, and an absolute directory on the Manager's host, which it resolves as
`resolve-cwd` does. Its closed output is one of:

```ts
{ agent: string; cwd: string; supported: true; commands: CommandEntry[] }  // at most 512 entries
{ agent: string; cwd: string; supported: false; reason: string }
```

`cwd` is the canonical directory. `commands` holds what the harness lists for that directory, under
the names a seat's `command` takes, cut and filtered as a `commands` reply is. A seat can list more
once it runs, such as prompts its MCP servers add. `supported: false` means that harness's seats run
no commands on this install, and `reason` says why. The Manager asks the harness, and starts no seat,
joins no mesh and keeps nothing. A harness that loads a directory's configuration or code when it
starts does so when asked, as it would for a spawn there, so the read needs the authority a spawn
needs. A harness that runs commands and did not list them is `unavailable`, `not-executed`, never an
empty list. An unknown harness is `not-found`, and a harness the Manager cannot start is
`failed-precondition`. A relative or missing `cwd`, delegated execution and NONE refuse as for
`list-dir`. A caller waits at least 30 s.

The closed `spawn` input takes `firstCommand: { target, name, args? }`, the `command` input. The
acceptance then carries `firstCommand: { id }`. The id is derived from the spawn's goal id, so a
retried spawn names the same one. The new agent queues the command under that id before any other
command, and starts it as its first turn once its harness runs commands. Nothing sends it to the
model as text, and no supervised restart, continued session or resume runs it again. A reader
follows it with `command-state` as it follows any command.

| Case | Result |
| --- | --- |
| The harness's seats run no commands of that `target` | `spawn` refused, `failed-precondition`, `not-executed` |
| The Manager's runtime starts seats outside its host | `spawn` refused, `failed-precondition`, `not-executed` |
| The spawn also names `prompt` or `once` | `spawn` refused, `failed-precondition`, `not-executed` |
| The harness runs no commands within 60 s of the agent serving its endpoint | `refused`, `failed-precondition`, naming the harness's cause |
| The harness has no entry by that name, such as one removed since it was listed | `refused`, `not-found` |
| The harness refuses it, or fails | as for any command |
| A caller cancels it before the agent takes it | `cancelled` |

While the agent waits for its harness to run commands, the first command reads `queued`. An agent
that never serves its endpoint never runs it, and `command-state` then gets no answer.

**Saved sessions before launch.** A launcher lists the saved sessions a harness keeps for a directory,
and forks one into a new agent, through the Manager that launches it. Both are part of the Manager
contract (§13.6). A connector lists saved stores only when it implements `Connector.sessions`.
Revision 62 also lets a connector with `supportsSnapshotFork` offer a live source. Without a
supported store or live source the read answers `supported: false`.

The Manager command `harness-sessions` is an untargeted ephemeral read with capability
`manager.sessions.read`. It MUST be minted only into a `manager-caller` view issued from an
`interactive` ledger row whose scope holds `spawn`, pinned to that view's one instance (§13.21). It
MUST NOT be minted into a managed agent's view, a static mint, an operator instrument, or any
standing or workflow grant. The Manager MUST answer it only when the caller's owner is the owner it
is registered for. A Manager registered for no single owner, a runtime that starts seats outside its
host and NONE answer `unimplemented`, `not-executed`. Its closed input is
`{ agent: string, cwd: string, cursor?: string, limit?: integer, source?: { actor, uid, runtimeId } }`.
`agent` is 1 to 64 characters, `cwd` an absolute directory on the Manager's host of at most 1024
characters that it resolves as `resolve-cwd` does, `cursor` 24 to 96 base64url characters, and `limit`
1 to 32, default 20. `source` uses the principal actor, lifecycle UID and runtime token grammars
(§13.1, §13.22). It cannot be combined with `cursor`. Its closed output is:

```ts
{
  modes?: { id: string; label: string }[];  // 1 to 8; id [a-z0-9-]{1,32}; label 1 to 80 characters
  sessions:
    | { supported: true; items: { handle: string; title: string; updatedAt?: string; state: "saved" | "active" | "archived" | "unknown" }[] }  // at most 32
    | { supported: false; reason: string };
  nextCursor?: string;
}
```

`modes` lists the values the connector takes in `launchOptions["seat-mode"]` on this host, its
default first. It is absent when the connector offers no selector. On a runtime that does not run
the seat as the local `pty` child it lists only the default. `items` are the sessions the harness
keeps for exactly that directory in the store a seat started there would read, newest first. A
`title` is text with control characters removed, at most 120 code points. `updatedAt` is an RFC 3339
UTC time with milliseconds, absent when the harness gives none. No reply carries a harness session
id, a path or a transcript. A Manager MUST replace a title that contains the session id, the
canonical `cwd`, the connector's store identity or the host's home directory. `supported: false` says
why the connector offers none, in the Manager's own words. A connector that did not answer is
`unavailable`, never an empty list. A connector's rejection text and its own `supported: false`
reason MUST NOT reach a reply; the Manager keeps them in its host log. A refused `cwd` names only the
value the caller sent. A longer list carries `nextCursor`; a request that passes it with the same
caller, `agent` and `cwd` receives the next page, once, within 120 s, and any other use is
`not-found`, including a `cwd` that does not resolve. The Manager checks the cursor, its caller and
its `agent` before it resolves `cwd`, and a refused use leaves the cursor its page. A Manager MUST NOT
drop a live handle or cursor before its 120 s end: a listing that would hold more than the Manager
keeps is refused `resource-exhausted`, `not-executed`, and issues nothing. The read starts no model
and changes no saved state.

A connector's listing names the native store it read, a string that stays the same for the same
store and differs for any other, and each session's revision in that store, which changes on any
write to the record. Neither leaves the Manager's host. A listing without a store identity is
`internal`.

`handle` is `ncs1_` followed by 24 to 96 base64url characters, opaque to the caller. A `spawn` whose
`resume` starts with `ncs1_` names a handle. Before anything is provisioned, the Manager MUST resolve
it to the session it was issued for only when that same Manager process issued it within 120 s, to
the same caller triple, for the connector and canonical `cwd` the spawn resolves, and either no
spawn request took it or this same request took it. For a store listing, the Manager MUST then list
the connector's sessions again and refuse when the listing names another store or none, or that session is gone, or
its revision or `updatedAt` changed. The Manager claims the handle for the request before that
listing and, after it, MUST check again that the handle is still held, still claimed by this request
and not expired, so two requests at once never both resolve it and a listing that ends after the
120 s refuses. A listing that failed releases a claim the same request made. Every refusal is
`failed-precondition`, `not-executed`, and MUST NOT fall back to reading the value as a session id.
For an admitted handle, the Manager passes the resolved native id and host-only `resumeFromHandle`
to the connector. The connector can refuse launch options that would select a different store or
source or bypass the fork. The flag is neither a wire argument nor a persisted launch field.
If the connector supports side-effect-free launch validation, the Manager validates the resolved
handle launch before provisioning the seat.
The resolved id forks as any `resume` does: the source session is not written. A Manager that
restarts holds no handle. A `resume` that does not start with `ncs1_` is unchanged.

A live `source` MUST name a seat that the answering Manager runs on its host for this owner,
connector and canonical directory. The Manager MUST verify the runtime on the seat's authenticated
local control endpoint. A live read yields one opaque row and no cursor, or `supported: false` if
that source is unavailable. The handle binds the same caller and spawn request as a store handle,
plus the seat's lifecycle, runtime and export digest. On redemption the Manager MUST obtain bytes
matching that digest and confirm it is still the same local seat before provisioning. If the source
changed or is unavailable, the handle is revoked and the caller must list again. The connector forks
the captured bytes in an independent destination. The source ID, export digest and bytes MUST NOT
appear in mesh replies or retained launch state. Recovery reopens the destination only.

A `spawn` that names `launchOptions["seat-mode"]` MUST be refused before anything is provisioned
when the connector lists no seat modes or does not list that value, and when the value is not the
default and the runtime does not run the seat as the local `pty` child. A preserved-Manager resume
checks the same at preflight and again just before each seat launches, against the connector and
runtime as they are then. A spawn that names no seat mode keeps the connector's default. The connector
consumes the value and never passes it to the harness as an argument.

**Reader rules.**

- A reader MUST drop a value that does not match the closed schemas, and a prompt with two options
  that share an id.
- A reader MUST recompute the digest of the content it received and MUST NOT render or answer on a
  mismatch, and MUST send back the digest of the content it rendered.
- A renderer MUST neutralise direction-override and invisible characters, MUST NOT cut the end of a
  command, and MUST show which agent asks. The wire does not sanitise, because the digest covers the
  exact content.
- A reader SHOULD NOT offer a `proceed` option before it has rendered the full content.
- Every state a reader receives, from `prompts`, `prompt`, a `prompt-answer` reply, or the `details`
  of a `conflict` or `failed-precondition`, is a snapshot. For one runtime and one prompt id a reader
  ranks them `open`, then `sent` and `unconfirmed`, then `sent` and `delivered`, then `closed`, keeps
  the state further along, whichever reply carried it, and never goes back from `closed`.
- A caller waits at least 15 s for a `prompt-answer` or `commands` reply, longer than the agent's
  10 s bounds.
- A reader that gets `unavailable` from `command-state` or `command-cancel` because no process
  answered, for a command it never saw end, treats that command's outcome as unknown.
- A reader keeps two values per agent: the `(runtime.id, seq)` it last saw in presence (§6) and the
  `(runtime.id, seq)` of its last successful `prompts` reply. It is dirty while they differ. While
  dirty it calls `prompts`: when it first reads presence, on every presence event, and after it
  reconnects. A failed call leaves it dirty, and it shows the list as stale, never as empty. It takes
  a list only when its `seq` is not below the highest it already took for that `runtime.id`, and
  drops a reply from a runtime presence no longer shows for the agent. A process that exits takes
  its prompts with it; a reader derives that from presence or from `unavailable` on a call.
- A reader of `sent` keeps, per runtime, the list with the highest `seq`, drops a lower one, and
  starts over on a list with another `runtime.id`. A list at an equal `seq` with other content is the
  agent's fault: the reader keeps the first and reads again. An item it showed and a later valid list
  lacks is no longer kept. Only a list changes an item's status. A detail's state message is shown
  only while its `state.kind` equals the item's status in the list the reader holds and, for a
  command, its answer's size equals the item's `output.bytes`, that size being `cut.output.of` for a
  marked answer and the answer's UTF-8 length otherwise; otherwise the reader reads the list
  again. An error never changes an item. A reader MUST NOT hide a sent item: a `published` turn shows
  marked as also in the transcript. A reader that keeps rows no longer kept bounds them (the
  reference keeps the last 128).
- A reader uses a `queue` reply's or a `queue-move` answer's `order` and `held` only when, as the
  reply lands, presence still shows the process the request was sent to, that process answered, and
  it serves `sent`; its `runtime` and `seq` equal those of the `sent` list the reader holds; its `seq`
  is not below the highest `seq` the reader has seen for that runtime; and the items in `order` with
  `held` are the same items that list keeps and shows `queued`, with the same `kind`. When the two
  disagree, the reader reads `sent` and then `queue` again, even before presence moves, and keeps the
  order stale, with reordering off, until a coherent pair is held. At an equal `seq` another order is
  the agent's fault. A `command-state` detail on `queue-move` is used only when its shape validates,
  its `id` is one the request named and its `state` is not `queued`. A receipt or detail never
  changes an item's status; only a `sent` list does. A client sends each move attempt once with a
  fresh key. A stated `not-executed` makes the attempt refused, including on `internal`. With no
  usable receipt and no `not-executed` outcome the attempt ends as `unknown`; the reader reads `sent`
  and `queue` and shows the result without resending the move. A caller that reuses a key receives
  the bound receipt while the record lives.

### 13.23 The `artifacts` endpoint

**Contract note.** The names in this section are drafts: the endpoint `artifacts`, its eight
commands, the capability token `artifacts`, the credential profiles `artifact-data` and
`artifact-sweeper`, the three index buckets, the audit event `artifact.unconfirmed-commit`, and, from
revision 3, the input `accept`, the value `link`, the reply fields `upload`, `link` and `length`, and
the refusal messages of the direct path. They may change before they are declared stable.

**Revision 3 (contract note).** Revision 3 adds a direct path for a store that takes bytes itself, so
that no artifact byte passes through the server or the broker. `put-begin` and `fetch-chunk` gain an
optional input `accept`, a list that may hold `link`. On a store that takes bytes directly,
`put-begin` answers with a short-lived upload link and `fetch-chunk` with a short-lived link for one
byte range, in place of `put-chunk` and inline `data`. On any other store, revision 3 behaves exactly
as revision 2, whether or not `accept` is sent. No command is added and no capability row changes.
Revision 2 callers are unchanged on a store without the direct path. On a direct store they are
refused by name, never served through the server.

The endpoint `artifacts` serves the bytes an `artifact` part (§5) references. Its contract is a core
constant: cluster URN `ai.cotal.artifacts`, revision 3, every input schema closed. Every command is
ephemeral and untargeted. The reference serves it from the delivery daemon, only when asked
(`cotal up --serve artifacts`); a daemon not asked serves nothing new.

| command | input | output | repeat-safe |
|---|---|---|---|
| `put-begin` | `{name, mediaType, size, digest, accept?}` | `{uploadId, upload?}` | no |
| `put-chunk` | `{uploadId, seq, data}` (`data` base64, at most one raw chunk) | `{received}` | no |
| `put-commit` | `{uploadId}` | `{digest, size}` | no |
| `fetch-begin` | `{digest, channel}` | `{name, mediaType, size}` | yes |
| `fetch-chunk` | `{digest, channel, offset, accept?}` | `{data, complete}` or `{link, length, complete}` | yes |
| `list` | `{channel, limit?, after?}` | `{rows, next?}` | yes |
| `confirm-attach` | `{digest, channel, seq}` | `{}` | no |
| `pin` | `{digest, channel}` | `{}` | no |

**Callers.** An agent holds the request rows for these commands only when minted with the capability
token `artifacts`; no agent's baseline credential carries them, and no grant is made implicitly. A
caller without the token is refused by the broker (`permission-denied`, `not-executed`).

**Caller fence.** Every command first requires that the live read-ACL row for the caller's alias is
the caller's own lifecycle. Possession and staging are keyed on the caller's lifecycle UID.

**Put.** `put-begin` stages an upload in the server's memory and refuses before any byte past the
per-artifact limit or the per-lifecycle staging bounds (`resource-exhausted`, `not-executed`), and when
the broker's payload limit cannot carry the artifact's largest stored chunk (the smaller of its size
and 64 KiB, plus 1 KiB of headers in the reference); `put-commit` checks that limit again before its
first write. An artifact holds at least one byte. An upload stays charged against those bounds until
its commit finishes or fails, so overlapping commits cannot exceed them. Chunks arrive in order; a
chunk out of order, empty, or past the declared size ends the upload. `put-commit` hashes the staged
bytes and refuses unless they hash to the declared digest.
A commit writes, in this order, a reservation row, the chunks, the meta record and the caller's
possession row. The server stores the bytes in fixed-size chunks whatever chunks they arrived in, and
every object chunk and meta write is create-only, so a re-put of the same digest in another chunking,
or the retry of a commit that stopped part way, never changes bytes already stored. The bytes are not
visible to anyone until attached. A client MUST size each `put-chunk` inside the attempt that sends
it, from that attempt's own serialized request and the connection's current limit, and MUST refuse
before publishing when one raw byte cannot fit.

**Attach.** A publisher posts an `artifact` part on a channel, learns the chat sequence the broker
acknowledged for that post, and calls `confirm-attach` with it. The server reads that one chat entry
and attaches the digest to the channel only when the entry is a post by the caller, on that channel,
referencing that digest, and the caller possesses the digest with live bytes. Every refusal for which
the caller is not entitled is the same reply:
`{code: "permission-denied", message: "confirm-attach: not authorized for that artifact", outcome: "not-executed"}`
with no details. A repeated confirm of an attachment still in state `attached` changes nothing, even
past its expiry before the server has tombstoned it: its expiry and row stay as they were. Once the
server has turned it into an expired tombstone, a confirm while the bytes still exist (a reservation
from a re-put holds them) is a new attachment with a new 14-day expiry; after the bytes are removed it
is refused. An attachment lapses 14 days after it is made unless pinned.

**Serving across a lease change.** The server checks that it still serves the endpoint immediately
before every store write and before every reply, a refusal included, and a request that would take a
staged upload checks before taking it. A refusal raised before the request's first write carries
`outcome: not-executed`, and an upload such a refusal interrupted stays staged; one raised after a
write landed carries `outcome: unknown`.

**Fetch.** `fetch-begin` and `fetch-chunk` check the caller's read access to the channel BEFORE
anything that depends on the digest, so a caller who may not read the channel receives the same
refusal whether or not the digest exists anywhere. A caller who may read the channel receives
`unknown digest` when no attachment of the digest exists in that channel, and `artifact expired`
when the attachment lapsed or its bytes are gone. Each chunk repeats both checks. A client MUST
verify the fetched bytes against the digest before use.

**List.** `list` applies the same read check, then returns the channel's live attachments in digest
order, paged so that each reply fits the broker's limit. A lapsed, unpinned attachment is not listed
even before the server removes it.

**Pin.** `pin` clears an attachment's expiry. It requires that the caller possess the digest or be the
lifecycle that confirmed the attachment.

**Lifetime.** A commit's reservation protects its bytes for 24 hours. A digest with no live
attachment and no live reservation is removed, with its possession rows; a re-put after that is a new
commit, and an old possession row never authorizes it. When a reservation lapses for a commit that
finished and was never confirmed by its committer, the server emits the audit event
`artifact.unconfirmed-commit {digest, principal, lifecycleUid}`. The reference emits it as a named
line in the daemon's log; no audit stream carries it.

**Direct path (revision 3).** A store MAY take bytes directly. On such a store no artifact byte
passes through the server or the broker, and the server signs short-lived links after the same checks
as above. `accept` is a list that may hold `link`; a caller that sends it states that it can use a
link. A store without the direct path answers as revision 2 whether or not `accept` is sent. On a
direct store:

- `put-begin` without `accept: ["link"]` is refused (`failed-precondition`, `not-executed`): `put-begin:
  this space's store needs a client that uploads directly; nothing was staged`. With it, the server
  writes the upload's record before it signs, and the reply carries `upload: {url, headers,
  expiresAt}`: one PUT, with the declared SHA-256, the length, create-only and
  `content-type: application/octet-stream` signed in.
- `put-chunk` is refused: `put-chunk: this space's store takes uploads directly; nothing was staged`.
- `put-commit` asks the store for its own record of the upload and commits only when it holds a
  full-object SHA-256 equal to the declared digest and the declared length. A missing upload while its
  link may still be used is `put-commit: the upload has not arrived at the store; send it, then commit
  again` (`not-executed`), and the upload stays open. An ambiguous answer is `put-commit: the store did
  not answer; retry` (`not-executed`). A mismatch is a named refusal (`… the store holds <n> bytes, not
  the declared <m>`, `… the store recorded no SHA-256 for the upload`, `… the store did not record a
  full-object SHA-256 for the upload`, `… the store does not hold the declared bytes`), the upload
  ends, and the refusal carries `outcome: unknown` because that is a write. The uploaded object is
  removed only once its link can no longer start a request, so the link cannot store it again. A store-side `412` or a
  lost reply to the PUT is not proof of anything: only the store's record decides. A commit retried
  after a lost reply returns the same `{digest, size}` for at least 7 days. Possession is written only
  after the server read back a durable copy of this caller's own upload with the declared SHA-256.
- `fetch-chunk` without `accept: ["link"]` is refused after the read check: `fetch-chunk: this
  space's store needs a client that downloads directly`. With it, the reply is `{link: {url, headers,
  expiresAt}, length, complete}` for one closed range of at most 8 MiB. At `offset` equal to the size
  the reply is `{data: "", complete: true}`. Each range repeats the read and attachment checks.
- A link starts no request after `expiresAt`, which is at most 5 minutes after it is issued. A link
  MUST NOT be written into a message, a history row or a log. A client MUST refuse a redirect, MUST
  require `206` and the asked `Content-Range` on a range, and MUST verify the whole artifact against the
  digest.
- Possession and reservation rows record the epoch of the kept object they were written for. A
  possession counts for `confirm-attach` and `pin`, and a reservation protects the bytes, only at the
  current epoch. `confirm-attach` consumes the caller's reservation only when it is the one written
  with the possession that authorized it. A lapsed reservation is deleted only if it has not changed
  since it was read.

**Store ownership.** A space's artifact index belongs to one store. The direct path's generation
marker exists exactly when the index belongs to a direct store, and its `configId` names which one;
with no marker the index belongs to the default store. A server MUST NOT serve a store that does not
own the index while the index holds anything live: an attachment in state `attached`, expired or not;
a reservation before its deadline; a direct upload that has not ended, or its pending marker; or a
kept object whose removal has started and not finished. It then does not serve `artifacts` and names
the command that binds the owning store again. With nothing live, it removes the left store's rows
from the index before it serves the new store, the marker last, after recording what it will remove,
and finishes such a removal before anything else at its next start. It never removes bytes. It does
this only when no store is serving, never while a set serves. An index with rows of two stores is
reported and served as before.

The server checks, at every bind of a direct store, that the stored material is the one its last
bind proof record names, by a digest over the exact stored bytes; a mismatch refuses the bind.

**Operator reads (delivery-admin).** Both are read-only, on the delivery-admin rail, for `{endpoint:
"artifacts"}`:
- `serveState` answers `{bound: true, state}` or `{bound: false, cause}`. On a direct store, `state`
  carries `proofFailed: boolean`, true while the bound store's last daily proof failed.
- `artifactHolders` answers, from a scan made for the request by the server that holds the space's
  lease, `{marker: {configId, generation} | null, live, capped, consistent, serving}`, with `refused`
  set to the reason only while nothing serves because the last bind was refused. `live` counts live rows as above, at most a bound, with `capped`
  set past it; it is never zero for a scan that did not finish, which is an error instead.
  `consistent` is false when the index holds rows of two stores. Fields are closed.

**Residuals (named).**
- On a direct store, a link already issued stays usable until it expires after the reader loses
  access, and the store sees each uploader's and reader's network address.
- On a direct store, the possession proof rests on the store's own SHA-256 check, which the reference
  tests against the bound store before it serves and daily.
- The attachment records the lifecycle that confirmed it, not the one that published the post: a
  successor that put the same bytes may confirm a predecessor's post.
- A reference published on a second channel for a digest already attached elsewhere, whose confirm
  never arrives, emits nothing: no reservation lapses, and readers of that channel are refused with
  nothing on the audit surface.
- `pin` has no quota in this revision; a mesh's admission hook decides any limit.
- The daemon's data credential reads the index buckets by a body-selected leader read and the chat
  stream by sequence for `confirm-attach`; both reads are sealed in one module each.
- A store change is judged when it is requested and again when the server starts. A hold that lands
  between the two is not lost, but leaves `artifacts` unserved at the start until the binding is put
  back.

---

### 13.24 Channel display labels

Display labels are shared metadata for one concrete channel name in one user-auth space. They
are stored separately from access policy. No access rule reads a display label. Open and static
credential spaces do not serve display labels.

Revision 5 of `ai.cotal.auth` serves six untargeted, ephemeral display label commands with a reply expected:

| Command | Input | Success data |
| --- | --- | --- |
| `label-add` | `{channel, tag}` | `{channel, labelVersion, status}` |
| `label-remove` | `{channel, tag}` | `{channel, labelVersion, status}` |
| `label-set` | `{channel, tag}` | `{channel, labelVersion, status}` |
| `label-list` | `{channel}` | `{channel, labelVersion, labels, restore?}` |
| `label-list-many` | `{channels}` | `{channels: [{channel, labelVersion, labels}], restore?}` |
| `label-purge` | `{channel}` | `{channel, result}` |

The shapes are closed. A tag is `name` or `name:value`. Each component matches
`[a-z0-9][a-z0-9_-]{0,63}`. `label-set` requires the valued form and replaces all valued labels
with the same name. A bare label of that name remains independent. `label-list` returns distinct
labels in lexical order and refuses an absent channel. A label record alone does not make a
channel exist.

`label-list-many` takes 1 to 50 unique concrete channel names. It returns only channels the caller
may read and ordinary channel discovery shows to exist, in request order. The service checks the
live caller and `tags` before discovery. It checks current and issued read authority for each name
before looking up that name. Absent and unreadable names are omitted without a count or a reason.
Unconfirmed authority or storage evidence fails the call without identifying the affected channel.
The service rechecks the full returned set for the same issued caller before sending the reply.
If the visible reply exceeds the broker limit, the entire call is refused as `resource-exhausted`
with detail `ai.cotal.tags.channel-label-batch-limit`. The client can request fewer names.
An unavailable discovery or label-store read returns `unavailable` with detail
`ai.cotal.tags.channel-label-read-failed`.

In a restored space, a successful list or batch returns `restore` once at the top level, even
when the batch contains no rows. The closed member is `{restored: true, readOnly: true, history,
cut}`. `history` is `snapshot` or `empty`; `cut` is the recorded UTC time with milliseconds or
`null` when the cut was not recorded or history started empty. These values are current in the
restored space. Never-restored spaces omit `restore`. Unproved stream state fails the read.
After the ordinary edit checks, a broker-sealed restored store refuses edits with
`failed-precondition`, outcome `not-executed`, detail `ai.cotal.tags.channel-label-restored-read-only`,
and “Display labels are read-only in this restored space.” While `cotal up` still serves the live listener of a
restore that an earlier release began and owes the label seal, every label command is refused with
`failed-precondition`, outcome `not-executed`, detail `ai.cotal.tags.channel-label-seal-owed`, and a sentence that
says labels are off for the space until the mesh is stopped and started once.

`labelVersion` starts at zero. It changes when a channel's tags change and when a purge writes its fence, including for an empty set. A mutation
reports `stored` or `unchanged`. Adding an existing label and removing an absent label are
unchanged. A channel can hold up to 64 labels; a write over the byte bound is refused as a display
label limit. Display label records do not expire. A channel removed without purge and created
again under the same name shows its labels. On a user-auth space, the Auth service checks the
signed-in caller's live `admin` purge right, clears labels before history or registry removal and clears them again after both, except that `cotal channel remove --purge` skips the second clearing when the channel was absent at discovery and the purge purged and removed nothing. The web dashboard and the console do no discovery, so they always clear twice.
The channel-purger credential the Auth service mints has no label-store permission. A channel-purger credential minted from the space's signing material holds one `STREAM.INFO` row on the label stream and no row access. The purge writes a fence, including
for a writable empty set, so an earlier admitted edit cannot restore labels after the purge. The
audit records the purge and the proved endpoint caller. A restore refuses the purge of a non-empty
label set before any removal; an empty or absent set can proceed without a label write. The success
reply member `result` is `cleared`, `restored-empty` or `lost`. `lost` is answered, as not executed with no label write, when the broker reports lost messages in the label stream and the channel's own row is absent or holds no labels; the caller then removes history and registry and reports the labels as not cleared. When the label store holds no row for the name and the Auth service finds no card and no retained history for it, the purge is answered `not-found`, as not executed, and the service writes nothing and creates no store. A space without Auth runs a read-only preflight of
the native store before any deletion, then purges the history, deletes the registry entry and clears the labels once; it follows
the same restored rules. The preflight refuses, as not executed, every case it can know in advance, including a label row whose
version cannot advance. A clear that fails after the deletions is reported as partial. One clear is enough there because a static
space has no label service and static credentials hold no label request rows. If label clearing is
unconfirmed before the removal, a user-auth purge MUST leave history and registry alone and report the uncertainty. If the final clearing is unconfirmed, the purge reports that history and registry were removed.
Neither operation modifies access assignments.
Deleting a space removes its display label store, including its purge fences.

The ordinary user-auth callout grants the five request subjects of `label-add`, `label-remove`,
`label-set`, `label-list` and `label-list-many` on the credential's issued
listing generation (§13.15) when the principal has a ledger row and its signed scope includes `tags`.
It grants the sixth, `label-purge`,
when the credential belongs to an interactive grant whose signed scope includes `admin`; the
`channel-purger` view holds only that one. The handler checks that the
broker-authenticated caller is a proved interactive delegation root with a live user-auth grant and `tags`.
A person may use these commands from their own signed-in web or terminal session. A Manager-started
agent may also use `label-add`, `label-remove` and `label-set`, when every start in its chain is an issued
spawn, the chain reaches a live interactive root of the same owner, and the agent and each link above
it hold `tags` and channel read on that channel in their current grant. A started agent cannot call
`label-list`, `label-list-many` or `label-purge`, and `label-purge` still needs `admin`. An agent started
by a workflow run and a connected chat cannot call any label command, even if granted `tags`.
It checks channel read against
both the current grant and issued subscribe permissions. It checks all three before an admission
and again before the reply. Revocation blocks new admissions; an edit already admitted may still commit afterward.
If the final check refuses, a committed label and its audit entry remain.

Each edit and its audit entry commit together. The audit identifies the acting person or started
agent and its owner, with the issued generation; callers cannot supply attribution. These commands have no
operation ID and no replay. Clients MUST NOT rerun a mutation whose outcome is unknown. They can
request a fresh list under current authority.

---

## 14. Workflow runs (v0.5)

### Keyed submission prerequisite

`run-start-keyed` is a distinct registered command. Its envelope ID is the immutable submission
identity. `run-submission-status` accepts only a submission ID and derives its namespace from
the authenticated caller owner, actor and lifecycle UID. Both require issued reach, pinned
contracts and an exact-instance/epoch bind. Old credentials gain no reach by reconnecting.
Legacy `run-start` remains unchanged and is never an automatic fallback.
A keyed request's `deadlineMs` is at most 30000. A host refuses a larger value as `bad-request`
before any read or binding. This maximum is a request budget. It does not show that a publish
has settled or that a credential is still valid. The process that receives the request measures
the budget on its own monotonic clock from its own receive sample; that reading is never
persisted, sent or compared with another process's clock. The caller's authority expiry is
checked separately on the wall clock. A request that outlives a credential still has an unknown
outcome.

The admission authority writes one `submission.v1.<endpointToken>.<callerDigest>.<id>` binding
in the existing write-once admission store. `callerDigest` is the canonical SHA-256 digest of
`[owner,actor,lifecycleUid]` without its `sha256:` prefix. The closed value records the caller
generation, semantic fingerprint, accepting instance/epoch, host-minted run ID, frozen
admission digest and original callback deadline. That deadline is a wall-clock projection of the
callback's window, rounded down. It is a record only: no host enforces or recovers from it. Bindings are permanent, including terminal
runs. Capacity exhaustion refuses new submissions rather than deleting authority history.
The manager takes its stopping and launch-capacity refusals, and reserves the launch, before it
reads or writes the binding, so such a refusal writes nothing. It says nothing about an earlier
attempt under the same key, which may already be bound, admitted or activated;
`run-submission-status` takes no launch reservation and reads it. A launch that still fails after admission
leaves `admitted` with no run, and nothing in this prerequisite launches or repairs it.

Initial authorization and evidence validation precedes the binding CAS. Before each admission
attempt, the original binding winner rechecks that same authority. These fallible freshness
reads may leave permanent binding-only reconciliation debt after the binding exists. They
never replace its frozen admission. Only that winner may create its admission, with at most
three classified transient attempts in the original callback deadline and authority window.
The admission bytes, timestamp, ceiling and
provenance remain fixed. A failed create is classified by a leader read of that exact admission
key. Matching bytes recover success, authoritative absence permits another same-callback
attempt, and unreadable or conflicting state holds. The timer bounds waiting and starting
further attempts, not broker acceptance of an already-issued publish. Such a publish may land
later with the original frozen bytes. No new admission attempt starts after the request budget
or authority window ends. After admission, the activation check uses only the manager's remaining
monotonic request budget, without rechecking the caller's wall-clock expiry. Earlier admission
absence never proves that this pending effect cannot land.
No later callback, duplicate, restart,
operator or read repairs a binding-only submission.

Status reports `unbound`, `binding-only`, `admitted`, `activated` or `indeterminate`, with the
original bound run and callback deadline when available. Absence is observation-time only.
`activated` means a run status record was observed, including a completed or failed run. It
does not mean currently running or occupying an active lane. Read native `run-status` for
lifecycle state. Terminal bindings remain permanent and duplicates never launch them again.
The scheduler preserves its original reservation and never allocates a replacement run or
adopts another instance/epoch from these reads. A later repair protocol requires its own fence
and review. This prerequisite introduces no second scheduler or generic cancellation.

A **workflow run** is one execution of a program in the Cotal workflow language, hosted by a
**driver** (an endpoint, in the reference deployment the manager daemon) that performs the
program's effects against the mesh and records every one of them in a per-run **step journal**.
This section defines the run's wire footprint: the record it is described by, the stream its
journal travels on, the records its effects file, and the grants its driver holds. The
language, the journal entry, and the rules of resume, migration and fork are defined in
[`spec/cotal-lang.md`](spec/cotal-lang.md), which this section incorporates by reference: an
implementation of this section MUST implement that document.

### 14.1 Roles and identity

The **driver** is the one principal that executes a run: it validates and runs the program, calls
the effect handler, appends to the journal, and writes the run's records. It is hosted by an
endpoint, and every §14 key leads with that `<endpoint>` token so a per-endpoint enumeration and a
retirement drain (§13.1) both work by prefix. A **run id** (`<runId>`, an id token, §13.2) is minted
by the driver when the run starts, is never caller-supplied, and is **never reused**: re-running a
program from part of a run's history is a **fork**, and a fork is a new run under a new id whose
record names its parent (§14.3). A run has exactly one **authoritative appender** at a time; §14.4
is what makes that true.

A user-auth run's durable actions MUST use the owner established by its authenticated admission.
The trusted host derives the run-stable actor and lifecycle uid from the run id and retains that
owner on resume. Grant construction and effect dispatch MUST use the same triple. A supplied
owner token is not admission evidence. The existing static/local path retains its `local` owner.
These identity rules do not authorize exporting host mediator or operator credentials to a driver.

A run that names an explicit placement instance gains instance-rail reach on that one instance
only: `describe`, `resolve-cwd` and `spawn`, and owner-mode `turn` pinned to the run's own owner.
A placed seat is mapped only by the instance hosting it, so the host MUST address that seat's turns
to its placement instance, never the class rail. Static/local issuance adds no instance row when
the program has no placement. Auth-service-issued mediators retain their admitted host-instance
placement (§14.8), including for an unplaced program; unplaced seats still use the class rail.
On that rail a target-unmapped refusal (§13.3) states only that the members a call reached hold no
mapping, not that the seat is down.

Unanswered pinned-host discovery before submission, with no accepted goal recorded, reports
that host unreachable (L4002). Permission and contract refusals retain their own meaning. A
reply lost after submission remains governed by goal reconciliation.
A migration keeps the original seat's recorded host through its new binding and later takeover.
A receiving placement request cannot move that seat or invent a host missing from older records.
Refusing that placement leaves the kept hand-over available for a later valid spawn.

A machine daemon preparing to replace its hosted Manager generation treats a claimed or
recovering workflow as live, including an attempt waiting on a durable checkpoint. Its private
parent `machine-generation` reply names a blocking run with `runId` when known. A same-user
`managers-prepare-restart` request may set `checkWorkflowsOnly: true` for a read-only check, or
`holdWorkflowsOnly: true` to pause workflow admission before a separately authorized agent stop.
The hold allows agent controls, grants no authority to restart, and releases on abort or when the
updater process exits. Full restart preparation drains admitted work and rechecks workflow liveness.

### 14.2 The language and its version

Programs, values, primitives, the step key grammar, the input hash, the request id and the entry
schema are those of [`spec/cotal-lang.md`](spec/cotal-lang.md). The language carries a
**`languageVersion`**, bumped when a revision changes what a program means (its PRNG, a builtin,
numeric behaviour, walker scheduling) and deliberately not the package or wire version; a run pins
the version it started under (§14.3) and a resume under another version is refused
(`spec/cotal-lang.md` §8.4). A wire revision of this document therefore never invalidates an open
run, and a language revision never requires one here.

### 14.3 The run record

A run is described by the `run` record kind (§13.7): `run.<endpoint>.<runId>`, `.spec`/`.status`
split, mediated, written by the driver's commit path only.

- **Spec** (create-only, decided once): `{ v: 1, run, pins, createdAt, forkedFrom? }`. `pins` is
  the **resolved pin set** the run started under, `{ seed, startedAt, yieldEvery, stepBudget,
  effectCeiling, languageVersion, ceilings? }` (`spec/cotal-lang.md` §8.3). `ceilings` maps journalled
  effect kinds to nonnegative safe integers. An absent `ceilings` field leaves only the total bound.
  Readers and resume hosts for records with `ceilings` MUST support the field. A resume MUST bind to
  the recorded pins and refuse a caller value that differs.
  `startedAt` is the run's **logical epoch**, and a resuming host's own clock never moves a
  replayed program. The RESOLVED value is pinned, never the default: a default is a property of the
  interpreter, and the interpreter is the thing that may have changed between attempts. A spec that
  already exists MUST refuse a second start under the same id. A fork (`spec/cotal-lang.md` §11.3)
  is a new run with its own id and its own spec, and the child's spec names its lineage:
  `forkedFrom` is `{ run, step }`, the parent run and the step key the cut excluded, written with
  the spec and absent on a run started fresh. Absence reads as "lineage unknown" (a child recorded
  before the field existed), never as "not a fork". A later revision that adds a field to the spec
  half does so as its own binding revision, never by rewriting a spec that exists.
- **Status** (last-value-wins, CAS-written): `{ v: 1, observedSpecRevision, state, holder, epoch,
  fencingToken, journalHigh, at }`. `state` is one of `running`, `released`, `completed`, `failed`,
  and `released` and `failed` are different facts: a failed program has a result and the journal has
  it, a released run has none, because its driver stopped holding it (`spec/cotal-lang.md` §9.2,
  L5012). `holder`, `epoch` and `fencingToken` name the driver that holds the run and the lease
  (§13.6 work pool) it holds it under. `journalHigh` is the highest journal ordinal (§14.4) the run
  is KNOWN to have reached, written at each activation and after each append the driver makes
  while the run is `running`, before that append resolves to the interpreter: it is the one anchor
  OUTSIDE the journal, so a replay whose last ordinal is below it has lost records from the
  journal's tail, which nothing inside the journal can see, and the driver MUST refuse to resume it.
  Interior loss is the journal's own ordinal chain's.

**Inventory reads.** The list-only run-operator credential additionally permits
`$JS.API.DIRECT.GET.KV_cotal_records_<space>` for non-fencing inventory reads. This permission
MUST NOT be added to single-run read or checkpoint-answer credentials. It grants no consumer
creation or record writes. Admission and revocation reads MUST remain leader-served.

**Native personal participation.** An approved personal native lifecycle MAY opt into workflow
turns through the manager's self-mode `turn-participate` command. The request body is empty. The
broker-authenticated caller triple is the lifecycle being authorized. The manager MUST fresh-check
through its issuing host that the caller is a personal `pa_…` actor, its lifecycle is current and
active, its managed grant has foreground custody and current `run` scope, and its exact presence row
is live. Success returns the CLOSED value `{ owner, actor, lifecycleUid, name, managerInstanceId,
expiresAt }` and creates or renews a finite manager-local lease. The lease MUST NOT create a managed
seat and MUST NOT add stop, attach, input or terminal custody. Missing, expired, foreign, replaced,
revoked or disconnected lifecycles MUST be refused without fallback to another lifecycle or manager.
A manager restart loses the lease; the personal lifecycle renews it.

A hosted language `participant` effect (§14.2) binds only the personal caller in that run's immutable
issued admission. The runtime MUST require one exact live presence row, journal the owner, actor,
lifecycle, name and manager instance before returning the handle, and rebuild the run roster from
that settled entry on resume. Program text cannot choose those coordinates. A `turn` to that handle
is accepted only while the exact lease is current on the admitting manager and only from the run
derived from the same admitted caller. The ordinary `turn-pending`, `turn-yield`, goal, cancellation
and deadline protocol below is unchanged.

**Turn notices.** A run's `turn` reaches its seat through the hosting manager, and the seat reads
it with its own self-mode `turn-pending`. The manager MUST publish a turn notice to the seat
whenever the set that seat's `turn-pending` would answer changes: on accepting a turn, on its
yield, cancellation or deadline, and once per seat holding a turn after the boot reconcile. The
notice is published by the manager's serve connection on the seat's own reply rail (§13.2), under
the reserved nonce `turn-pending-notice-v1`:
`ep[.v1].reply.manager.<instanceId>.<epoch>.<owner>.<actor>.<uid>[.<generation>].turn-pending-notice-v1`,
on the versioned rail exactly when the seat's credential is an issuance (§13.15). Only that
instance's serve credential may publish it, every baseline seat credential may read its own, and
no new grant exists for it. Its body is `{ "v": 1 }` and carries no turn, so a seat MUST treat the
notice only as a reason to pull; the pull's answer is the authority. A notice is at-most-once, so
the manager MUST repeat it, at most every 5 seconds, while the oldest turn it would serve a seat has
not yet been served to that seat by a `turn-pending`. A seat MUST subscribe before its first pull,
and MUST pull again after a reconnect while it holds a turn, since a lost notice of that turn's
ending is not repeated. A seat MUST NOT
pull on a timer while it is connected and its last pull succeeded, except under a manager whose
`turn-pending` answer lacks `notices: true`, which predates notices and is pulled every 15 seconds.
A pull that fails because the manager is unavailable or unanswered MAY be retried at that same
interval until one succeeds; a refusal MUST NOT be retried on a timer.

**Once spawns.** A manager MAY relay a turn of its own: the task of a `spawn` that carries `once`.
It accepts that turn with the spawn, before the seat launches, addressed to the spawned incarnation
under the spawn's caller triple, and serves it under the protocol above only once the spawn's
`succeeded` terminal is written, so a served task always has that terminal. The task's
`turn-pending` row carries `once: true`. Its `deadlineAt` is absent when the spawn set no deadline,
and a row without `deadlineAt` never expires. While the task is pending, the
manager MUST refuse every other turn to that incarnation. On the task's terminal, the manager MUST
stop the incarnation, found by its lifecycle uid and never by its name. When the seat exits first,
the manager MUST NOT commit the task's end before it has proved that exit, and then cancels the task
with the reason the seat ended.

A seat hands a once task to its harness at most once. A seat that cannot confirm its harness took
the task MUST NOT offer it again, and reports it with the self-mode `turn-unconfirmed` command, input
`{ goalId }`, answered like `turn-yield`. The manager accepts the report only from the addressed
seat's own credential and only for the once task pending against it, refuses it for a run's turn,
commits the task `failed` with `delivery-unconfirmed`, and stops the seat. A report repeated after
the terminal is answered with that terminal.

A manager that inherits a once task from an earlier incarnation of itself MUST NOT serve it when the
spawn has no `succeeded` terminal; it cancels the task as never served. It MUST NOT serve a task
whose seat it does not hold, and the reason of that task's terminal says the seat may still be
running. Once such a task has a terminal, the manager answers that seat's `turn-pending` with
`{ "turns": [], "notices": true, "stop": true }`, keyed by its lifecycle uid, and repeats the turn
notice at most every 5 seconds until a pull has returned that answer. `stop` appears on no other
answer, and a seat MUST NOT read an empty `turns` as a stop. A seat answered with `stop` ends its own
process when it can. One that cannot keeps reporting a task it holds unconfirmed; one that holds no
task stays running until a person or its runtime stops it.

### 14.4 The step journal on the wire

The journal of a run is carried by the per-space **`WFJ_<space>` stream** (§13.12) on **one subject
per run**, `cotal.<space>.wfj.<runId>`. An implementation MUST create the stream with limits
retention, file storage, no `max_age`, and `allow_direct=false`, and MUST NOT let any removal cause
evict a live run's prefix (§13.12 retention floor). Retirement of a run's journal is by subject
purge.

Every message on the subject is one **journal record**, JSON, one of two kinds. Both envelopes are
CLOSED: a reader MUST refuse a record that carries a field outside the shape below, and MUST refuse
an unknown `kind`, because a journal is replayed by whoever holds the run next and a field one
writer meant and another ignores is a divergence nothing would name:

- **activation**: `{ v: 1, kind: "activation", run, n, holder, fencingToken, epoch, replayedTo, at }`,
  the successor's first act, and the only record the runtime layer writes that is not a step.
- **step**: `{ v: 1, kind: "step", run, n, at, entry }`, where `entry` is a language journal entry
  (`spec/cotal-lang.md` §10.1) carried verbatim: the wire layer MUST NOT read inside it. A step is
  appended TWICE, once `pending` before its effect is dispatched and once settled after; a reader
  folds by the entry's key and the last record wins.

`n` is the record's **ordinal** in the run's journal, from 0, and a replay MUST require
`records[i].n === i`: the chain is the only check that sees a record removed from the middle of a
subject, since counting cannot and no anchor at the front can. A writer MUST stamp `run` with the run
the subject names; its grant covers exactly one subject (§14.6), which is what enforces it. A reader
SHOULD refuse a record whose `run` names another run; the reference reader relies on the grant and
does not re-check it.

**The activation barrier.** A run has exactly one authoritative appender at a time, and the STREAM
is the acceptor: every append MUST carry `Nats-Expected-Last-Subject-Sequence` for the run's own
subject, so a publish lands only if the subject is exactly where the publisher believed it was, and
there is no read-then-publish window because there is no read. Takeover is replay-then-activate:

1. The successor replays the run subject from the beginning, through a **per-takeover replay
   durable** it creates on the stream (`wfj_<runId>_<takeoverId>`, filtered to the run's subject,
   explicit ack, deliver-all, memory storage) and deletes when done. `<takeoverId>` is an id token
   (§13.2) minted by whoever hands the driver its lease and its journal grant (§14.6), one per
   takeover of a run and never reused for that run; the driver does not choose it, because a consumer
   name is one subject token that no grant pattern covers in part, so it has to be known when the
   grant is minted. The last replayed record's stream sequence is the only authoritative head there
   is (`STREAM.INFO`'s `last_seq` is stream-wide, and its subject filter answers counts, not
   sequences).
2. Its first act is an **activation record** appended at that expected sequence, and it drives
   nothing before that record lands. Its authority is checked against the activation the journal
   already holds: a lower `fencingToken` is refused (stale lease); an equal token is refused unless
   `holder` AND `epoch` are the same (one process picking its own run back up); a higher token
   activates.
3. Once the activation lands the subject has advanced, so any append still in flight from the
   superseded driver carries a stale expectation and the server rejects it.

Two CAS refusals are two different states and MUST NOT be conflated. A refused ACTIVATION means "my
replay is stale": the successor has driven nothing, the records that beat it are more prefix, and it
MAY re-replay and activate again while it still holds the lease. A refused APPEND after an
activation that won means "someone else activated": that driver IS superseded, MUST stop, and MUST
NOT refresh the sequence and retry, because a retry at the new head is the defect the barrier
exists to prevent. A driver publishes one entry at a time from one serial queue per run and
advances its head only from each acknowledgement; once the bytes have gone out, any outcome without
one poisons the queue and nothing behind it reaches the wire (a record refused before it is sent,
for example one that cannot be serialized, fails only itself).

The journal is a language artifact, and its contents are decided by the language: a driver MUST
await the durable append of a `pending` entry before dispatching the effect it names, MUST settle
the entry from the handler's outcome, and MUST keep the settling append outside the handler's
failure domain, so a refused append is a durability failure (L5010) that stops the run and is never
recorded as the effect's failure (`spec/cotal-lang.md` §10.5). A cancelling scope's `cancel.issued`
records whether the driver has discharged the intent against the world; the record states the
intent and its discharge, and how a driver disposes of a losing arm's live work is a driver policy
this revision does not fix.

### 14.5 Answers, notices, migrations

Three record kinds carry the payloads a run's effects file (§13.7 for the grammar and the
sentences that defend each shape). Their derived id tokens all take one form: **the unpadded
base64url of the SHA-256 over the strict RFC 8785 canonical JSON of the named object, 43
characters**, which is an id token by construction. The reference implementation's canonicalizer is the one
§13.7's `*Digest` fields use.

- **`answer`**, `answer.<endpoint>.<token>.<answerId>`, atomic, create-only: `{ v: 1, token,
  answerId, value?, artifact?, by, at }`, filed BEFORE the checkpoint token is presented; the
  one-use settle fact (§13.6) then NAMES the id it accepted. For a checkpoint a run performed the
  `answerId` on a `resumed` settle is REQUIRED (§13.6 leaves it optional for other checkpoints): a
  run's handler reads the answer under the id the settle names, never by looking for "the answer to
  this token", and refuses a resumed settle that names none. `answerId` = the digest id of
  `{ token, by, value: value ?? null, artifact: artifact ?? null }`, so a retry of the same answer
  reuses the same record and its original `at`, while two different answers race on the settle.
  `by` is the answerer as the run's own authorization knows them, never the presenting principal
  (the driver, for every answer) and never a field in the answer request. A
  baseline managed seat reaches the answer door only through the self-targeted row above, after the
  manager has matched its exact caller incarnation to the pending relay for this open pause.
  An **amendment** is an answer filed after the pause settled: same key grammar under the token
  the pause settled under, with `supersedes` naming the `answerId` the settle accepted. It is filed
  through the same door and credential pinning as an answer, and nothing is presented, so the pause
  stays settled, the one-use settle is untouched, and the run never reads the record. Its
  `answerId` is minted fresh for each filing (32 random bytes, base64url: 43 characters)
  and is never derived from its content: a participant who returns to an earlier position files
  what an earlier filing said, and a content id would make the create-only write take it for a
  retry of that filing and record nothing. A step that is still open, or that settled
  without accepting an answer, has nothing to amend and is refused. The run surface lists a settled
  step's amendments beside its accepted answer in the order the records bucket committed them (each
  record's revision); `at` is the filer's clock and never decides the order. The last one listed is
  the step's current recorded position, and the accepted answer remains what the program acted on.
  A pause in a branch that lost a `race`, or one cancelled after it accepted an answer, settled
  with an answer the program never read: the run surface lists that answer as not acted on and
  names the branch the race took.
- A held `once` step (`spec/cotal-lang.md` §7.8) is answered like a checkpoint, addressed by its
  step key; the driver presents the hold id (`spec/cotal-lang.md` §7.8) as the token, whatever kind
  the step is, and reads the step's accepted answer and amendments under the same id once it
  settles. The run's pause authority covers that id only while the step is pending with its hold
  bound.
- **`notice`**, `notice.<endpoint>.<runId>.<addresseeId>.<noticeId>`, split: spec `{ v: 1, run,
  step, addressee, fact, at }` (create-only; `fact` is the language's bounded decision record and
  is checked against its bound BEFORE any record is written), status `{ v: 1, consumedAt, by,
  observedSpecRevision }` (create-only: the consumption is established once, by the turn that
  carried it). `addresseeId` = the digest id of `{ agent }` (the addressee's name); `noticeId` = the
  digest id of `{ requestId, addressee }`, where `requestId` is the `notify` step's request id, so
  one call to N agents files N notices and a re-run after a crash lands on the same ones. A driver
  that performs the addressee's turns MUST render an unconsumed notice ahead of its next turn and
  MUST NOT deliver it as a channel message. The reference driver performs that rendering: its turn
  plane is durable (`spec/cotal-lang.md` §6.5), and a relayed turn carries the addressee's
  unconsumed notices as its rendered context and marks them consumed with the turn's outcome.
- **`migration`**, `migration.<endpoint>.<runId>.<migrationId>`, split: spec `{ v: 1, run,
  fromHash?, toHash, at, consumedThrough, orphans[], overrides[], actor }` (create-only), status
  `{ v: 1, appliedAt, by, observedSpecRevision }` (create-only). `migrationId` = the digest id of the
  spec without `at`, so a dry walk re-run after a crash files no second migration for one decision.
  `orphans[]` is `{ step, kind, verdict, code? }` per journal entry the new source no longer reaches,
  with the verdicts and refusals of `spec/cotal-lang.md` §11.2; `fromHash` is the caller's claim
  and is absent when not supplied, because the run record carries no program hash to verify it
  against. A migration never rewrites a journal.

### 14.6 Driver grants

Grants are DERIVED (§13.7, §13.9), and a run driver's are minted **per run and per takeover
attempt**, never per space:

- publish on exactly `cotal.<space>.wfj.<runId>`;
- create, bind (info, next, ack) and **delete** its own replay durable `wfj_<runId>_<takeoverId>`
  on `WFJ_<space>`, named per takeover because a durable remembers how far it delivered and a
  successor needs the prefix from the top, and because a consumer name is one subject token that no
  pattern covers in part, so the takeover id belongs to the credential;
- and, as the standing per-kind mediated writer path of §13.9 rather than anything minted per run,
  the commit path for the `run`, `answer`, `notice` and `migration` keys of its own endpoint.

There is no wildcard form of any of these, on purpose: a space-wide `wfj.>` publish would let one
run's driver append to another run's journal, which is not a read leak but a corruption (the other
run would replay a step it never took), and the barrier's premise is exactly one authoritative
appender per subject. The provisioner holds `STREAM.CREATE`/`STREAM.INFO` on `WFJ_<space>` and
creates it at space setup; agents never hold `STREAM.CREATE` (§13.12).

### 14.7 Conformance (workflow runs)

A conformant driver (v0.5) MUST:

1. Validate a program against `spec/cotal-lang.md` before running it, and run it with the language
   semantics that document defines, under a pin set resolved once and read back on every resume.
2. Mint run ids itself and never reuse one; a fork is a new run under a new id.
3. Append every journal record on the run's own subject under the subject-sequence fence, replay
   before activating, activate under an authorized lease tuple, stop on a refused append after
   activation, and never retry an append at a refreshed head.
4. Write a `pending` entry durably before dispatching its effect, settle from the handler's outcome,
   and treat a refused append as a durability failure that stops the run rather than as the effect's
   outcome.
5. Require the ordinal chain and the run id on replay, refuse a replay below the recorded
   `journalHigh`, and refuse to resume without the recorded pins or under a different language
   version.
6. File answers, notices and migrations under their derived ids, create-only, and render notices
   ahead of the addressee's next turn rather than as channel messages.
7. Hold only the per-run, per-takeover grant family of §14.6.
8. Admit every run under §14.8 before launching it, check every channel effect against the
   admitted ceiling and the current revocation state, and never continue a run whose admission is
   missing, unreadable, mismatched or revoked.

### 14.8 Run admission

A hosted run performs channel effects on a caller's behalf. What it may do in channels is the
**admitted ceiling**: the caller's issued permission ceiling (§13.15) as resolved at admission,
recorded once per run, and never widened afterwards.

**The record.** Before the driver is launched and before a successful start reply, the hosting
endpoint writes `admission.v1.<endpoint>.<runId>` in `cotal_admission_<space>`, create-only,
under a one-shot `run-admitter` credential pinned to that one run:
`{ version: 1, space, endpoint, runId, instanceId, caller, ceiling, provenance, admittedAt, spawnExempt?, delegation? }`.
The store is write-once per key at the broker (§13.12: one message per subject under `discard:
new`, no rollup header, no message delete, no purge), so the admitter's own key row can neither
replace the admission nor remove it once written, and a marker, once written, stays.
`caller` is the admitting request's broker-authenticated caller, generation included; `ceiling`
is the resolved evidence's `permissions`, verbatim; `provenance` is
`{ kind: "issued", ref, resolvedRevision }` for a hosted admission or
`{ kind: "operator", by, reason }` for a local one (below). A run-start arriving on the legacy
rail is refused as §13.15 says. On an open mesh, which issues no authority, the endpoint hosts no
run. The driver holds no row on this store; the mediator and operator profiles hold its leader-
served read only.

**Enforcement.** The trusted host re-reads the admission, leader-served, before every channel
effect: opening a wait, each fetch on it, each re-read of a recorded match, and a conclave's
channel writes. A concrete channel is checked against the ceiling with the §3 matcher: a
publish requires `chat.<owner>.<actor>.<channel>` under the caller's own triple to be allowed by
`ceiling.publish`; a read requires every subject `chat.*.*.<channel>` matches to be covered by
`ceiling.subscribe`. Deny wins; an explicit `none` is deny-all; a generated channel name is
checked after it is derived and no wildcard is invented to admit it. `notify` writes agent-
addressed notices and is not channel publication; turn keeps its separately checked delegated
authority.

**Spawn.** On a static mesh every spawn a hosted run makes is bounded by its admission (§13.15's
spawn bound): the helper's channels, role, capabilities, endpoint commands and own event plane must be held by `ceiling` at
the admitted caller's coordinate, so a grant the caller gained after admission is never handed on.
`spawnExempt: true` is written at admission when the caller's evidence then classified it as an
operator instrument or as holding the admin set, and the run's spawns are then exempt, as that
caller's own are. The verdict is recorded rather than re-derived because an instrument's evidence
expires minutes after issue and a run's spawns may come hours later. An admission without the field
is bounded. A reader that predates the field refuses an admission carrying it as an unsupported
field. A local admission records no generation. Its `ceiling` is the rows the admitted channels add
to an agent credential at the admitting coordinate, the shape issued evidence states, and its
caller's `uid` is a lifecycle token so that coordinate can be minted. A spawn whose run's admission
records a caller `uid` that is not one, as a local admission written before this rule does, is
refused by name before anything is minted. A local run's helper
therefore gets channels within them and no capability or role, and its own event plane is measured
as one more channel. A program whose helpers need a capability or role runs hosted.

A run's spawn names its run in `runId` (§13.7), so a static manager that does not host the run bounds
the helper the same way, whether the program placed the spawn there or the class queue delivered it.
That manager MUST refuse the spawn unless its caller is the run's driver, whose actor and uid derive
from the run id. It then reads the run's admission and revocation marker leader-served and bounds the
helper by the admission as the hosting manager does. A spawn that names a run its caller does not
drive, or a run whose admission the manager cannot read, is refused before anything is minted. A
manager on a user-auth or open mesh does not read `runId`; on a user-auth mesh the issuing host
bounds the helper, as the next paragraph says.

On a user-auth mesh the issuing host bounds a hosted run's spawns through the ledger. When it admits
a run for a participant manager it writes `delegation: { scope, allowSubscribe, allowPublish }`, the
starter's ledger row as it stands at admission, and omits it when the starter has no row. Each
helper the run spawns is enrolled with the starter as its parent (§13.6) and MUST fall within both
the starter's current row, through the ledger walk, and `delegation`, by the same per-link rule, so a
grant the starter gained after the run began is never handed on. A `delegation` whose scope holds
`admin` bounds nothing, as an admin spawner bounds nothing in the walk. An admission without the
field hands on no channel and no capability.

**Revocation.** `revoked.v1.<endpoint>.<runId>` is the run's revocation marker: create-only,
idempotent, written under the same `run-admitter` profile, never removed. A revoked run performs
no further channel effect, its open waits refuse at their next fetch (the linearization point is
the leader-served read the host makes before returning any channel bytes), and no resume,
takeover or boot reconcile continues it. A spawn it makes after the marker MUST be refused before
anything is minted: a static manager, the run's host or another one the run's spawn reaches, reads the
marker leader-served before it bounds the spawn and refuses one it cannot read, and on a user-auth mesh the issuing host refuses the enrollment (§13.6).
An answer to one of its open checkpoints or asks MUST be
refused before anything is filed: the host reads the marker leader-served before it files the
answer record, and that read orders the answer against the revocation. A marker the host cannot
read refuses the answer too. Revocation authorizes no new resource and no cleanup
beyond what the run's own journal already justifies. Caller disconnect or credential expiry after
admission does not revoke a run.

The issuing host accepts the closed `manager-run-revoke` request through its authenticated
manager-service authority door. The door verifies the IdP identity and reads that actor's current
ledger scope. Revocation requires that verified owner to equal the recorded admission's
`caller.owner`, or that actor's fresh scope to carry `admin`. An assigned platform control manager
is not an admin grant. The request accepts no owner, caller, `by` or timestamp assertion. The host
checks the current manager registration proof, space, account and process epoch, and requires the
admission to name that manager instance. It derives `by` as `<verified-owner>.<actor>` and writes the
same marker as a signer-holding host: `{ version: 1, runId, reason, by, revokedAt }`. A repeat returns
the existing marker, including its original attribution and time, without an overwrite.

| Issuing-host request kind | Operation-specific input | Result |
| --- | --- | --- |
| `manager-run-admission` | `run: { runId, subject }` | the immutable admission and revision |
| `manager-run-attempt` | one `attempt` or `operator` | fixed JWTs for manager-held public nkeys |
| `manager-run-revoke` | `revoke: { runId, reason }`, with non-empty reason | `{ v: 1, kind, requestId, runId, revocation }`, naming the stored marker |
| `manager-run-cancel` | `stage: "inspect"` or `"commit"`, `subject`, `cancel: { runId, reason }` | `{ v: 1, kind, requestId, runId, stage }` plus `authority` for inspect or `result` for commit |

Each request carries the same registered-manager envelope: `v`, `kind`, `space`, `actor`,
`instanceId`, `managerLifecycleUid`, `requestId`, `registrationProof`, `accountPublicKey`,
`processEpoch` and public `identities`. Unknown fields refuse. These are issuing-host requests,
not endpoint commands. CLI and MCP revoke verbs require a separate served-command path.

**Cooperative cancellation.** The ephemeral, untargeted `manager.run` command `run-cancel` accepts
only `{ runId, reason }`. The reason MUST be well-formed Unicode encoding to 1 through 512 UTF-8
bytes. The request MUST ride the issued v1 instance rail and carry a bind naming the receiving
instance and current process epoch. Its deadline MUST be positive and at most 30,000 ms, measured
from the original receive observation. A missing or different bind refuses; no epoch is repinned.

A signer-holding manager accepts only the original admission's owner, actor and lifecycle UID,
resolved under a currently live issued generation that permits this request subject. The generation
need not equal the admitting generation. A signerless manager asks its issuing host to inspect the
request the host itself observed. That host accepts the original triple, or an independently
attested interactive actor of the admitted owner with `run`, or an interactive actor with `admin`.
An actor name, managed seat, platform assignment or manager forward is not interactive authority.
The issuer checks current source liveness and issued permissions in every case. The local operator
revoke path above is separate.

The admission MUST be readable before cancellation. An absent admission yields an undetailed
`permission-denied`; an unreadable admission or torn run record yields `unavailable`. Reads of the
admission, marker and run holder are leader-served. The manager's existing endpoint inventory
reader supplies these reads even after revocation; it holds no checkpoint-answer writes. A
run-scoped read-only operator also remains issuable for status inspection after revocation, with
the admission's instance and endpoint checks unchanged. Revoked runs receive no new drive or
answering authority. A
terminal completed or failed record returns an observation without writing a marker. A running
record held elsewhere refuses before a write unless a marker already exists, in which case the
reply reports `not-driven-here` without stopping a local handle. An absent run record, a spec
without status, and a released run remain distinct from another holder's running attempt.

The closed `run-status` view also carries optional `revoked: { by, reason }` and
`revocationUnreadable: string`, with the same meaning as the run list. The marker is read
independently of the recorded state. A running record with a marker does not prove cessation;
a released record with a marker cannot resume. A failed marker read MUST be reported as unreadable,
not as marker absence or permission to resume. A terminal record remains terminal whether or not
it has a marker.

The `run-status` view also carries optional `programHash`, the language's hash of the run's
recorded program, which is the value the run list carries for that run. It is read from that run's
program record alone. It is absent when the run has no recorded program. A program record that
cannot be read or parsed MUST be reported as `programUnreadable: string`, with no `programHash`,
and never as a hash or as an absent program.

A `run-status` request MAY carry `outline: true`. The view then also carries `outline`, the
language's outline of the recorded program: every effect and scope its source writes, nested as
step keys nest, with nothing run. A view MUST NOT carry `outline` unless the request asked for it.
It is absent when the run has no readable recorded program. A recorded program that the answering
host reads but refuses to parse MUST be reported as `outlineUnreadable: string` beside its
`programHash`, with no `outline`, and never as an empty outline.

An open checkpoint's journal step row MAY carry `schema`, the uninterpreted value recorded with
its question. A status reader MUST preserve a recorded schema, including an empty record or
`null`, and MUST NOT infer one from the program when the entry recorded none. This field provides
answer guidance and does not impose checkpoint answer validation.

A `run-status` request MAY carry `journal: { offset }`, a row offset into the journal. The reply
then carries `journalTotal`, the journal's row count, and its `journal` holds the rows from
`offset`, in journal order, that fit in one reply under the serving connection's payload limit: at
least one row while any remain, and none when `offset` is at or past the end. A record that does not
fit in a reply with no rows, or a single row that does not fit, MUST be refused
`resource-exhausted`. A request without `journal` returns the whole journal in one reply.

Each cancellation intent is keyed by the full served subject, not just the envelope id. A pending
intent prevents a new local launch but does not stop an existing drive. Only an observed durable
marker permits the manager to call the current eligible drive's cooperative `cancel(reason)`
handle. The manager rechecks an activated slot's recorded epoch, fencing token and holder before
selecting that handle. A marker observed for a run promotes all its lingering local cancellation
intents; keys are not aliased. A read failure or unknown write does not clear a pending intent.
A definite no-dispatch refusal can clear only its own intent after confirming marker absence.
If its budget expires before that confirmation, the local launch block can remain even though
no write was dispatched.

At a channel effect, a fresh revoked admission together with the same manager-local
marker-observed intent raises `Cancelled` rather than the ordinary revocation failure. This
classification does not signal the root or replace the current-holder check. Pending intent
alone cannot reclassify a refusal; a local operator revoke without a cancellation intent keeps
its existing failure behavior. If the required post-marker holder read fails or its original
budget expires, the manager MUST NOT signal a handle without the holder check or infer a stopped
drive from the marker alone. The marker can remain beside a running parked effect. The outcome remains unknown; a
later explicit cancellation request makes its own current observations.

Cancellation reaches the root signal in both language engines and the compiled worker bridge,
including a cancellation latched before worker startup. It is separate from boundary release at
manager shutdown. A cancelled runtime drive reports `released` with a `Cancelled` reason; its
status projection can lag its journal and handle outcome. Cancellation is cooperative: it does
not prove model or tool preemption, process interruption, resource cleanup or another host's
cessation. Already-started external effects can still complete.

The reply contains `runId`, `authority` (`original`, `owner-interactive` or `admin`), optional
`revocation: { by, reason, revokedAt }`, `duplicate` and `observed`. `duplicate` is false for a
confirmed new marker, true for a confirmed existing marker, and null when the write outcome was
lost but a marker was subsequently read. The original stored marker is never overwritten.
`observed` contains `processEpoch` and `phase`: `terminal`, `launch-abandoned`, `stop-requested`,
`stopped` or `not-driven-here`. When read, it includes `recordedState`, `runEpoch`, `fencingToken`
and `holder`; `driveOutcome` appears only when the local handle's outcome was observed. Budget
expiry after a stop request is not proof of cessation.

**Issuer cancellation custody.** Inspection grants no later commit. The issuer independently
observes issued, untargeted instance requests for `run-cancel`, checks their closed input, and
retains the original body fingerprint and deadline. The fingerprint includes the envelope id,
arguments, class, operation contract digests, bind and deadline. Identical redelivery does not
extend that deadline. A different valid body under the same subject poisons that observation.
The manager's forward MUST match the observed body, instance, epoch and registered command.

Commit atomically claims the observation before asynchronous authorization and store preparation,
then rechecks it at the actual marker dispatch boundary. The marker writer issues one conditional
put, not a create helper that can retry after a deletion read. The closed commit result is one of:

- `{ kind: "committed", outcome: "created" | "existed", revocation }`;
- `{ kind: "refused-before-dispatch", code }`;
- `{ kind: "outcome-unknown", code }`.

The code is `permission-denied`, `failed-precondition`, `deadline-exceeded`, `resource-exhausted`
or `unavailable`. A lost transport result is unknown. The manager's earlier unknown history stays
unknown even if a restarted or different issuer reports no observation. There is no cross-restart
or multi-issuer exactly-once guarantee.

Observation tombstones last for the issuer process lifetime, with no eviction. The default limits
are 64 per caller triple, 256 per owner and 10,000 total; configuration MUST keep caller capacity
at most owner capacity and owner capacity below the total. Static-addressed observations count
too. Exhaustion refuses new identities rather than forgetting existing uncertainty. Inspection,
claims and equal redelivery cannot replenish these lifetime counters.

**Resume, fork, local, restore.** A resume, takeover or reconcile continues under the ORIGINAL
admission and the current marker; the resuming caller's own authority is not consulted and cannot
widen it; a run with no admission stays parked, named in the host's log. A fork is a new run and
needs its own admission under the forking caller. A local drive (`cotal run start --local`) is
admitted from operator evidence named on the command line (the read and publish channel sets, or
`none`), never from the host's own scope. The admission and revocation stores are retained with
the run, program and journal state they authorize; a restore that lacks them recreates them empty,
and no run is taken back under authority the host cannot read.

**User-auth runs.** A user-auth run is hosted by a signerless participant manager, and its issuing
host writes the admission. The issuing host admits a run-start whose caller has a derived user owner
only when that owner is the manager's registered owner, the owner whose `supervise` grant registered
the instance, so every user-admitted run on a participant manager belongs to that one owner. A
caller-requested resume and every principal answer or amendment ride the versioned rail. The manager
forwards the request subject it served with the attempt or operator issuance it asks for, and the
issuing host re-parses that subject, requires a user caller's owner to be the run's admitted owner
for a resume and the registered owner for an answer, resolves the caller's own issuance as live, and
requires its publish ceiling to permit that subject. The issuing host subscribes to the run-start,
resume and answer request subjects itself, and to the keyed `run-start-keyed` and
`run-submission-status` request subjects (§14), and never replies on any of them. It admits a forwarded run-start,
and issues for a forwarded resume or answer, only when it observed a caller publish that request and
has not admitted or issued for it before, so a manager cannot forward a request its caller never
sent. For a resume or answer it reads what that request's envelope asked for and issues only that: a
resume attempt for the run its `runId` names, and an answering issuance for the endpoint the answer
names, the manager's own when it names none, for the run and step its `runId` and `stepKey` name,
that amends when the request set `amend: true` and answers when it did not. The
manager's request names that run and step, never a token. Every manager instance's pauses share one
token namespace, so the issuing host requires the run to be admitted on the manager's instance and
reads the pause's token off that run's journal, under a read it mints for that one run, before it
pins the token into the issuance. When the request carries a `bind` (§13.2) naming
another instance or epoch than the manager's current registration, it issues nothing, since that
manager refuses the request unrun. It issues nothing either for a request whose `class` or pinned
`inputDigest` and `outputDigest` differ from the command's declaration in the manager's registered
cluster (§13.7), which that manager also refuses unrun. An answering operator issuance always carries
the served subject. An amendment's issuance marks its pause with `amend: true`, and the issuing host
then requires that pause settled `resumed` with an accepted answer instead of waiting. A legacy-rail
answer is accepted only from a
managed seat of that owner whose actor-ledger row is live, on the relay path of §14.5. A boot
reconcile forwards no subject and continues under the original admission. A run's own caller holds
no actor-ledger row, so when a participant manager asks its issuing host whether a caller of a run it
drives holds `admin` (§13.2), it asks for that run's admitted caller, whose current row decides. The
issuing host pins every run mediator it signs for a participant manager, at issuance and at renewal,
to a placement on that manager's own instance, the only instance such a run may place a spawn on.
The participant manager refuses a program that places a spawn on any other instance with
`unimplemented`. This revision hosts no user-auth run on the signer-holding host's own manager.

---

## Appendix A: Reference implementation map

| Spec section | Source |
| --- | --- |
| §2 Identity | `packages/core/src/identity.ts` |
| §3 Subjects | `packages/core/src/subjects.ts` |
| §5 Envelopes, §6 Presence, §7 Channels | `packages/core/src/types.ts` |
| §8 Streams | `packages/core/src/streams.ts`, `packages/core/src/endpoint.ts` |
| §9 Security | `packages/core/src/provision.ts` |
| §10 Join link | `packages/core/src/link.ts` |
| §13 Endpoint control surface | `packages/core/src/` (endpoint rails, envelope, contracts; lands with the control-surface campaign) |
| §13.15 Issued authority | `packages/core/src/issued-authority.ts` (reference, evidence store, accepted row), `issuer-session.ts`, `endpoint-subjects.ts` / `endpoint-grants.ts` (the versioned rail) |
| §13.20 Registry | `packages/core/src/registry-contract.ts`, `endpoint-coverage.ts`, `implementations/registry/src/` |
| §14 Workflow runs, [`spec/cotal-lang.md`](spec/cotal-lang.md) | `packages/lang/src/` (the language, journal, keys, pins), `packages/core/src/run-record.ts`, `run-journal.ts`, `checkpoint-answer.ts`, `run-notice.ts`, `run-migration.ts`, `endpoint-binding.ts` (WFJ, grants), `run-admission.ts` (§14.8), `implementations/runtime/src/` (driver, migrate, fork), `implementations/manager/src/run-hosting.ts` (admission) |

## Appendix B: Profile ACLs

This appendix is normative for the NATS binding. *(The operator-facing summary of these
grants is [docs/identity-authority.mdx](docs/identity-authority.mdx).)* Names below use these
placeholders:

- `P = cotal.<space>`
- `CHAT = CHAT_<space>`, `DM = DM_<space>`, `TASK = TASK_<space>`
- `DLV = <Plane-3 per-member delivery stream>`; `INBOX = <mixed pre-auth fan-out stream>` (the durable-backstop handoff, §8): fan-out writes `INBOX` (`dinbox.<owner>.<actor>.<uid>`; lifecycle-bound from v0.4, so an inactive-gap or predecessor entry can never migrate to a same-name successor), the trusted reader re-authorizes and transfers to `DLV` (`dlv.<owner>.<actor>.<uid>`, same binding), and the agent binds its own `DLV` DELIVER consumer (filter pinned to its own triple). An agent gets **no** grant on `INBOX` (the mixed pre-auth store).
- `KV = KV_cotal_presence_<space>`
- `CHKV = KV_cotal_channels_<space>`; `DLVKV = <delivery lease/readiness KV>`
- `MEMKV = KV_cotal_membership_<space>` (the derived channel-membership feed, §8)
- `<owner>.<actor> = the authenticated principal` (§2): `<owner>` and `<actor>` are its two tokens; the dot-form is the wire/KV form, the dash-form `<owner>-<actor>` is the durable-name form
- `connId = the authenticated connection id` (the connection nkey in static mode; the client-chosen connection name in user mode); distinct from the principal, and keys ONLY the reply inbox
- `role = authenticated agent role`
- `chatHistD = chathist_<owner>-<actor>-<uid>`, `dmD = dm_<owner>-<actor>-<uid>`, `dlvD = dlv_<owner>-<actor>-<uid>`, `svcD = svc_<role>` (per-instance durables are lifecycle-scoped from v0.4: keyed on the dash-form + lifecycle UID, §8/§13.1; `svcD` stays role-scoped)
- `inbox = _INBOX_<connId>.>`

Grouped placeholders such as `<CHAT|DM|TASK>` mean one concrete subject per listed token.

### Agent

`sub.allow`:

- `inbox`
- `P.live.<manager|delivery>.<owner>.<actor>.>` (replies to its own plane liveness probes, §6.1)
- for its own role and for each `role:<r>` token in its capabilities (§13.15): `P.take.<role>.<owner>.<actor>.>` (replies to its own anycast takes, §8.1)
- `P.ep.reply.*.*.*.<owner>.<actor>.<uid>.*` (exact arity; the agent's own endpoint reply rail: every endpoint's replies to THIS caller triple + nonce, §13.2; replies never ride the per-connection `inbox`)
- with a listing generation `<g>` (§13.15): `P.ep.v1.reply.*.*.*.<owner>.<actor>.<uid>.<g>.*`, its own versioned reply rail
- minted by the auth callout from a ledger row of either kind, or by a static mint unless the issuance
  it renews was made without it (§13.21, §13.15): `P.ep.prin.agent.<owner>.<actor>.<uid>.*.*.*.*.*.*.*`,
  its own principal-route subject for every runtime of its lifecycle; from an `interactive` row
  also `P.ep.prin-reply.*.*.*.*.*.<owner>.<actor>.<uid>.*`, its own principal-route reply read
- `P.epe.…`; the exact fully-qualified event subtrees of every minted read capability
  (§13.9 event-read row), incl. the caller's own per-goal subtree
  `P.epe.*.*.*.goal.<owner>.<actor>.<uid>.>`; the live tail of watch, granted per
  capability, none by default
- `P.chat.*.*.<ch>` for every `allowSubscribe` channel, the **live read boundary**: native core-sub join/leave is a `sub.allow`-bounded subscribe to this subject (wildcard sender owner+actor), so an agent whose ACL permits a channel joins it alone with no manager. Wildcards preserved (e.g. `P.chat.*.*.team.>` for `allowSubscribe: team.>`); a `team.>` grant matches strictly deeper channels, not the bare `team`; a `>` grant is read-all chat in the space on credential compromise
- from an `interactive` row (§13.21): `P.chat.<owner>.*.events.<owner>.*`, the live event channels of the agents under its owner

`pub.allow`:

- `P.chat.<owner>.<actor>.<ch>` for every `allowPublish` channel (post ACL; none by default)
- `P.inst.*.*.<owner>.<actor>` (DM any recipient, forge-locked to me as sender)
- `P.svc.*.<owner>.<actor>` (anycast any role, as me)
- `P.live.<manager|delivery>.<owner>.<actor>` (plane liveness probe, as me, §6.1; the agent holds no `live` serve filter)
- with the serve row above: `P.ep.prin-reply.agent.<owner>.<actor>.<uid>.*.*.*.*.*`,
  replies under its own principal-route head; from an `interactive` row also
  `P.ep.prin.agent.<owner>.*.*.*.<command>.owner.<owner>.<actor>.<uid>.*` for each of `describe`,
  `prompts`, `prompt`, `prompt-answer`, `commands`, `command`, `command-cancel`, `command-state`, `interrupt`, `set-name`, `turn`, `usage`, `set-model`, `set-label`, `sent`, `sent-item`, `steer`, `options`, `set-option`, `native-controls`, `native-action`, `native-action-state`, `model-choices`, `turn-now`, `queue` and `queue-move`. The kind is the ledger row's, never a scope token's. A
  static mint holds no caller row. A principal outside the ledger's row spaces such as a chat
  session, every view, and every observer, admin, delivery, supervisor, serve and infrastructure
  profile hold no principal-route row; the static `agent-caller` profile (below) holds the caller rows
- with a listing generation `<g>` (§13.15): `P.ep.v1.one.registry.endpoints.<owner>.<actor>.<uid>.<g>.*`
  and `$JS.API.DIRECT.GET.KV_cotal_accepted_<space>.$KV.cotal_accepted_<space>.accepted.v1.<token>`,
  the listing's own accepted row and no other; with scope `tags` on a user-auth mint, also the five
  `P.ep.v1.one.auth.<label-add|label-remove|label-set|label-list|label-list-many>.<owner>.<actor>.<uid>.<g>.*`
  rows, and from an interactive grant with `admin` the sixth, `label-purge` (§13.24)
- endpoint request forms per minted capability (§13.9): every agent gets the baseline set
  (`describe` on all endpoints; the delivery endpoint's durable join/leave/list commands;
  self-targeted manager commands with authz-mode `self`, including `run-answer`, which the manager
  narrows to an ask or escalation pending on that exact seat incarnation); the `spawn` capability adds the
  manager endpoint's lifecycle commands with authz-mode `owner`; `child`/`ledger` forms and
  wider target patterns only per explicitly minted capability. The caller triple
  `<owner>.<actor>.<uid>` is pinned in every granted form
- control-surface durable reads (contract artifacts, decisions, goal results, receipts,
  event catch-up, record reads): **NO raw JetStream read grant of any kind**, no
  `DIRECT.GET`, no consumer `CREATE`, no bind-only `MSG.NEXT`/`ACK`, on `EPC`/`EPF`/`EPE`/the
  records KV. Per §13.9 "Mediated reads", every JetStream read delivers stored bytes to a
  caller-chosen destination the broker does not confine (push `deliver_subject`, pull
  `MSG.NEXT` reply, `DIRECT.GET` reply are the same vector), so an untrusted caller holds none
  of them. The caller reads through the trusted read mediator via a read command (an endpoint
  request form, above) and receives its own caller-scoped facts over its reply rail
  `P.ep.reply.*.*.*.<owner>.<actor>.<uid>.*` (already in `sub.allow`); the mediator owns the
  reader consumers and re-authorizes each read. Live event progress is the caller's own core
  subscription to granted `P.epe.…` subtrees within `allowSubscribe` (bytes land only on its
  own subscription, never a caller-chosen subject)
- `$JS.API.INFO`
- `$JS.API.STREAM.INFO.<CHAT|KV|CHKV|DLVKV>`: CHAT plus the world-readable presence/registry/lease KVs only; **not** DM/DLV/EPC (an agent reaches those by name — its own pre-created `dmD`/`dlvD`, or a subject-scoped `DIRECT.GET` on EPC — and `subjects_filter` is a request-body field, so INFO there would only leak inbox/delivery subject metadata). `TASK` rides the `role` gate below, not this row.
- `$JS.API.CONSUMER.CREATE.<CHAT>.<chatHistD>.<P.chat.*.*.<ch>>` for every `allowSubscribe` channel (history reads; the single filter the server pins to the body, the agent's only CHAT consumer create. The live tail is the core `sub.allow` subscription above, not a JetStream consumer)
- from an `interactive` row (§13.21): `$JS.API.CONSUMER.CREATE.<CHAT>.<chatHistD>.<P.chat.<owner>.*.events.<owner>.*>`, its one history read of the event channels of the agents under its owner
- `$JS.API.CONSUMER.INFO.<CHAT>.<chatHistD>`
- `$JS.API.CONSUMER.MSG.NEXT.<CHAT>.<chatHistD>`
- `$JS.API.CONSUMER.DELETE.<CHAT>.<chatHistD>`
- `$JS.API.CONSUMER.INFO.<DM>.<dmD>`
- `$JS.API.CONSUMER.MSG.NEXT.<DM>.<dmD>`
- `$JS.ACK.<DM>.<dmD>.>` (DM inbox: BIND-ONLY its own pre-created `dmD`, never create)
- `$JS.API.CONSUMER.INFO.<DLV>.<dlvD>`, and when `allowSubscribe` is nonempty also
  `$JS.API.CONSUMER.MSG.NEXT.<DLV>.<dlvD>` and `$JS.ACK.<DLV>.<dlvD>.>`, the **durable
  backstop**. It binds only its own pre-created per-member DELIVER consumer `dlvD`, which carries the
  trusted reader's re-authorized handoff (§8). With an empty `allowSubscribe` the consumer does not
  exist and only the info row is granted, so the read answers that the consumer is absent. The agent
  holds no grant on the mixed pre-auth `INBOX` fan-out stream.
- `$JS.API.DIRECT.GET.<KV>` (the on-demand presence read, §6)
- `$JS.API.CONSUMER.CREATE.<KV>.>`
- `$JS.API.CONSUMER.INFO.<KV>.>`
- `$JS.FC.>`
- `$KV.cotal_presence_<space>.<owner>.<actor>`
- `$JS.API.STREAM.MSG.GET.<CHKV>`
- `$JS.API.DIRECT.GET.<CHKV>` (the on-demand registry read, §7, and the one-shot registry read of the headless CLI commands, which connect on the user's bearer on a user-auth mesh; the same reply-subject vector as the consumer create below)
- `$JS.API.CONSUMER.CREATE.<CHKV>.>`
- `$JS.API.CONSUMER.INFO.<CHKV>.>`
- `$JS.API.STREAM.MSG.GET.<DLVKV>` (delivery lease/readiness; read-only, non-gating)
- for its own role and for each `role:<r>` token in its capabilities (§13.15), each `<role>` with
  its own `svcD`: `$JS.API.STREAM.INFO.<TASK>`, `$JS.API.CONSUMER.INFO.<TASK>.<svcD>`,
  `$JS.API.CONSUMER.MSG.NEXT.<TASK>.<svcD>`, `$JS.ACK.<TASK>.<svcD>.>` (stream-level state is
  gated with the bind grants, so a role-less agent holds nothing at all on `TASK`), and
  `P.take.<role>.<owner>.<actor>` (the take of a request that role's consumer delivered, as me,
  §8.1)

`pub.deny` (the agent binds these consumers, never creates them; its only consumer-create grant is the pinned per-channel `chatHistD` history create):

- `$JS.API.CONSUMER.CREATE.<DM>`
- `$JS.API.CONSUMER.CREATE.<DM>.>`
- `$JS.API.CONSUMER.DURABLE.CREATE.<DM>.>`
- `$JS.API.CONSUMER.CREATE.<TASK>`
- `$JS.API.CONSUMER.CREATE.<TASK>.>`
- `$JS.API.CONSUMER.DURABLE.CREATE.<TASK>.>`
- `$JS.API.CONSUMER.CREATE.<DLV>`
- `$JS.API.CONSUMER.CREATE.<DLV>.>`
- `$JS.API.CONSUMER.DURABLE.CREATE.<DLV>.>`

A bare/multi-filter consumer create on `CHAT` is **not** explicitly denied (that would also deny the
pinned `chatHistD` create the agent needs), so it is default-denied (the agent holds no such allow),
leaving the single-filter history consumer above as the agent's only CHAT consumer.

### Agent caller

A static mint only, with a lifecycle UID (§13.21). The person's caller of the agents under its own
owner.

`sub.allow`:

- `inbox`
- `P.ep.prin-reply.*.*.*.*.*.<owner>.<actor>.<uid>.*`, its own principal-route reply read

`pub.allow`:

- `P.ep.prin.agent.<owner>.*.*.*.<command>.owner.<owner>.<actor>.<uid>.*` for each command the `agent`
  cluster admits with `owner`, and `describe`

Nothing else: no presence, channel, delivery, endpoint or serve row.

### Observer

`sub.allow`:

- `P.chat.>`
- `inbox`

Application publish is denied. `pub.allow` contains only read/control verbs needed to read
CHAT history, presence, and channel registry:

- `$JS.API.INFO`
- `$JS.API.STREAM.INFO.<CHAT>`
- `$JS.API.STREAM.INFO.<KV>`
- `$JS.API.CONSUMER.CREATE.<CHAT>`
- `$JS.API.CONSUMER.CREATE.<CHAT>.>`
- `$JS.API.CONSUMER.INFO.<CHAT>.>`
- `$JS.API.CONSUMER.MSG.NEXT.<CHAT>.>`
- `$JS.API.CONSUMER.DELETE.<CHAT>.hist_<readerId>_<n>` for each `n` in `0..7`
- `$JS.ACK.<CHAT>.>`
- `$JS.API.CONSUMER.CREATE.<KV>.>`
- `$JS.API.CONSUMER.INFO.<KV>.>`
- `$JS.API.STREAM.INFO.<CHKV>`
- `$JS.API.STREAM.MSG.GET.<CHKV>`
- `$JS.API.CONSUMER.CREATE.<CHKV>.>`
- `$JS.API.CONSUMER.INFO.<CHKV>.>`
- `$JS.API.STREAM.INFO.<MEMKV>`
- `$JS.API.STREAM.MSG.GET.<MEMKV>`
- `$JS.API.DIRECT.GET.<MEMKV>` (the membership snapshot read: paged batched Direct Gets that bind no consumer, since this profile may delete none)
- `$JS.API.CONSUMER.CREATE.<MEMKV>.>`
- `$JS.API.CONSUMER.INFO.<MEMKV>.>`
- `$JS.API.STREAM.INFO.<DLVKV>`
- `$JS.API.STREAM.MSG.GET.<DLVKV>`
- `$JS.FC.>`

The membership feed (`MEMKV`) is read-only for this profile and, per §8's membership-feed
paragraph, display-only and not part of the contract a client must implement.

The profile's only `CONSUMER.DELETE` rows name its eight history readers on `CHAT`,
`hist_<readerId>_<n>`. A static credential's `readerId` is its user nkey, which its holder proves by
signing. Under the auth callout the inbox id is a nonce the client chooses, so the callout sets
`readerId` to `<serverId>_<clientId>`: the admitting server's id and the client id that server
assigned the connection, both in the callout request and in the server's `INFO` to the client. A
reconnect is a new connection with a new `readerId`.

A history read creates its consumers under one of those names, one at a time, and deletes each when
its step ends, so one connection holds at most eight history readers on a stream however often it
polls. Each create carries a description unique to that step. A create whose config equals the
consumer already under the name returns that consumer, delivery state included, so a client MUST
NOT read through a consumer that does not carry its own step's description. A client MUST NOT delete
a consumer it finds under one of its names: another holder of the same credential, a process that
stopped mid-read, or the client itself may have left it, and nothing the client holds tells which. It
reads under a free name instead. After a delete fails without saying the consumer is gone, the
delete may have run with its answer lost and the name may be taken again, so the client keeps that
name out of use until the reader's inactive threshold has passed.

The profile holds no other `CONSUMER.DELETE`. Its watch consumers are client-named ordered consumers
(`oc_<nuid>_<serial>`, renamed on every rebuild), so the only expressible delete grant for them is
stream-wide, and a stream-wide grant lets one holder delete another principal's watch cursors and
the delivery daemon's `fanout` durable. The broker removes these consumers at their inactive
threshold (five minutes after the last interest), and a client MUST treat a refused delete of its
own watch consumer as that outcome rather than as a failure. A client MAY skip publishing that
delete when it recorded the consumer as its own watch and the authenticated connection's known
publish claims exclude the subject. Unknown claims or an unrecorded consumer do not establish this
exception. A skipped delete does not prove the consumer is gone and grants no additional authority.

### Admin

Admin has observer grants, with `sub.allow = [P.chat.>, P.inst.>, P.svc.>, inbox]`, the
god-view is the **messaging plane only**, enumerated: it deliberately excludes `P.ep.>`,
`P.epe.>`, `P.epf.>`, `P.epj.>`, `P.ept.>`, `P.epr.>`, `P.epw.>`, `P.eps.>`, and `P.epc.>`
(a space-wide `P.>` would plain-subscribe every `ep.one` request rail, collecting reply
nonces the queue-qualified-only rule exists to protect, and every core-only session
frame; §13.2, §13.11). Plus DM history read grants:

- `$JS.API.STREAM.INFO.<DM>`
- `$JS.API.CONSUMER.CREATE.<DM>`
- `$JS.API.CONSUMER.CREATE.<DM>.>`
- `$JS.API.CONSUMER.INFO.<DM>.>`
- `$JS.API.CONSUMER.MSG.NEXT.<DM>.>`
- `$JS.API.CONSUMER.DELETE.<DM>.hist_<readerId>_<n>` for each `n` in `0..7`, its DM history readers
- `$JS.ACK.<DM>.>`

Admin still has no application publish grants.

### Scoped host profiles (formerly `manager`)

There is **no allow-all credential**. The privileged host duties are split into scoped,
single-function profiles, each granting only the verbs its function needs and none other:

- `provisioner`: pre-creates the per-instance lifecycle-scoped durables (`dm_…-<uid>`,
  `svc_…`, the per-member `dlv_…-<uid>` handoff) AND the trusted control-surface consumers of
  the §13.9 matrix; `poolD`, `effD`, and the read mediator's reader durables
  (`decD`/`goalD`/`eveD-n`/`recD-n`, owned by the mediator, never by callers, §13.9
  "Mediated reads"), all PULL with exact full-tail filters; and mints scoped credentials;
  ephemeral onboarding authority. It also publishes `$SYS.REQ.USER.INFO` to observe its own
  native connection identity through the configured system account's import, with replies on
  its existing scoped inbox. It holds no arbitrary-user/account query or system credential;
  the response is not a permission ceiling, lifecycle or authorization to apply changes.
- `deprovisioner`: target-pinned teardown of ONE retired lifecycle's footprint, minted per
  teardown with the target's `(principal, lifecycleUid)` in every exact-name grant; it can
  delete only lifecycle-keyed names, so it structurally cannot reach a same-name successor
  (§13.1). The footprint is the `dm_`/`dlv_` durables, the read-ACL row, and the durable
  membership row for each concrete channel or family the teardown names (one exact `memberKey` grant
  per row; a family's key stores its final `>` as `=`, so no grant is a wildcard). Any other pattern
  is refused at mint. The manager names the launch's concrete read
  channels plus the channels the delivery daemon's read-only `lifecycleMemberships` admin verb
  lists for that exact `(principal, lifecycleUid)`. When that inventory cannot be read, rows on
  other channels stay retained, the teardown logs the inventory as incomplete, and retirement
  remains held pending retry rather than releasing the alias. The daemon MUST NOT hold that verb
  behind its other admin commands. Requests that arrive together MAY share one read of the members
  bucket, provided that read began after each of them arrived. Before it asks for that inventory,
  the manager MUST fence the lifecycle: it narrows the lifecycle's read-ACL row to an empty
  `allowSubscribe` with a compare-and-set update of the existing row, keeping its ceiling and never
  creating a row, under a deprovisioner credential pinned to that lifecycle. The daemon MUST read the
  lifecycle's exact ACL row immediately before a `durableJoin` writes the row that creates or reopens
  its membership, and again after that write. It MUST refuse the join when the channel is not within
  that row, and after the write it MUST first remove the row by its exact key. Every other membership
  write, such as a leave's tombstone or an activation, MUST update only the revision it read and MUST
  NOT recreate a removed key. A row of a fenced lifecycle that the inventory does not list is then
  never kept, whichever daemon process wrote it. The daemon also keeps its own fence, for a manager
  that does not narrow: once it takes a lifecycle's inventory request, it MUST refuse every
  `durableJoin` and `durableLeave` bound to that lifecycle, and it MUST begin the read only after the
  joins and leaves of that lifecycle already running have finished.
- `supervisor`: the always-on agent-lifecycle daemon (the manager process's own connection). It
  is the manager endpoint's serve credential (§13.9) and the ONLY holder of the capabilities for
  the delivery endpoint's admin commands (below). The local supervisor and a remote manager's
  supervisor actor MAY read CHAT stream metadata (`STREAM.INFO`) to check retained event counts
  before allocating a principal. This grants no message-body read or consumer creation. The remote
  executor does not receive this metadata grant.
- `delivery`: the server-side Plane-3 infra: fan-out, trusted-reader re-authorization, and the
  membership/ACL records the durable backstop authorizes against (§7). One process MAY hold this role
  for several spaces as one lane per space. Each lane presents only its own space's `delivery`
  credential, which that space's account signs, on connections of its own, and holds its own
  delivery lease, Plane-3 bindings and `$SYS` scan target; no credential, connection or lease is
  shared across spaces or accounts. It is the `delivery`
  endpoint's serve credential (§13.9); its admin commands, `reloadCreds`, the explicit adoption
  step of standing credential renewal (the daemon re-reads its re-signed creds file, pins the
  identity, swaps its connection, and reconnects the membership feed's rw connection, replying
  with the adopted JWT windows); `reloadStoreIdentity`, the store-identity challenge that
  names the SecretStore the daemon reloads from (the workstation root only when `--creds` is
  `<root>/.cotal/<spaceSegment(space)>/delivery.creds`; the file's own directory otherwise, an injected coordinate,
  the declared identity of an injected adapter, or the workstation root of the canonical arm; never a
  `findCotalRoot` ancestor walk). The first-party workspace filesystem adapter declares its workstation
  root, so passing that store explicitly names the real operator layout without an ambient coordinate.
  A filesystem identity is `{kind: "fs", root, id}`: `id` is a random value the store records once in
  `store.id` inside its own directory (`.cotal/store.id` for a workstation root, beside a `--creds`
  file otherwise, so that directory must be writable or already hold one). No key of a filesystem
  store and no `--creds` file may be its `store.id`, under that name or any other the filesystem
  resolves to the same file (a case-insensitive spelling or a link, found by device and inode), and a
  `store.id` that is a symbolic link or holds anything but a lowercase UUID is refused, because the id is published and a
  secret stored there would be published with it. Two filesystem identities
  match only when both `root` and `id` match, because a root is a local path and two hosts can mount
  different directories at one path. An answer whose filesystem identity has no `id` is refused. Uninjected `--creds`
  that names one real workstation while process cwd resolves another is refused at start, because
  membership-rw still uses `findCotalRoot`; a `--creds` path that is not under any `.cotal` tree is not that
  case. A manager whose remint store diverges is not that daemon's renewal owner: it starts and
  serves the space and skips the remint rather than being refused, including a daemon that bound
  after manager start. Matching that store identity is necessary but NOT sufficient to own the
  renewal, since the comparison carries no holder and no tiebreak and every manager sharing one
  store satisfies it; the owner is the manager that also holds the space's renewal lease, so a
  daemon's credentials have exactly one renewal owner at a time. And `evictPrincipal`, force-drop of a denied principal's live
  connections (system-account CONNZ scan → per-server KICK → re-scan verify, fail-closed on
  partial scans and on owners outside the principal namespace); carry a capability requirement
  minted to the `supervisor` profile **and to the trusted auth path** (§9/§10), which is the
  executor of the §13.1 takeover / terminal-retirement / handle-revocation barriers and calls
  `evictPrincipal` on each revoked credential's `holderPrincipal` (§13.1) as their eviction
  step; agents are broker-denied. `evictPrincipal` is
  wired into those barriers, not
  a standalone admin convenience. `evictPrincipals` is the same eviction for a set of at most 256
  distinct principals in ONE shared sweep: one CONNZ scan for the set, a KICK for every matching
  connection with at most 16 KICK requests in flight, and one re-scan per verify round covering
  every principal still pending. Every KICK settles before the re-scan that verifies it. Its reply
  is one `EvictionResult` per principal in request order, each read as `evictPrincipal`'s
  (an under-reported scan leaves every principal it would have decided `verifiedGone:false,
  scanComplete:false`). Frozen-gate reconciliation and an endpoint re-registration (§13.1) each
  verify-evict their whole holder set through it, so neither costs one sweep per family holder,
  and KICKing a live family costs one broker round trip per 16 live connections. A
  daemon that does not serve it refuses the verb, and the repair or re-registration then leaves
  the gate frozen. `evictSessionConnections` takes the session holder's `principal` (`owner.actor`)
  and a `connections` array of 1 to 256 exact broker `{serverId, cid}` pairs. `serverId` is a
  broker server NKey and `cid` is a positive safe integer. The scan, disconnect and verification
  MUST match both the principal and a supplied pair. A successful reply carries the `EvictionResult`
  in `data`, with the pairs echoed in order in `data.connections`. The daemon MUST refuse rather
  than evict the whole principal if it cannot honor the filter. The daemon serves this verb outside
  the in-order admin chain, with at most four targeted requests executing at a time per delivery
  daemon (per lane in a multi-space host). Targeted requests can overlap one another and in-order
  admin requests. The READ-ONLY `principalLiveness` verb answers whether one principal still holds
  a live connection (the same CONNZ sweep, observer credential only — the
  KICK credential is never opened on that path), reporting `live` / `gone` / `unknown` with scan
  completeness as a separate field and a reply bound to the exact principal queried. It exists
  because eviction cannot serve as its own precondition: a repair that must REFUSE while a holder
  is alive would, using `evictPrincipal` to find out, kill the holder before it could refuse.
  `gone` requires a complete, single-server-proven sweep (§13.13); an under-reporting sweep is
  `unknown`, which never authorizes. The former
  `delivery-admin` control tier is deleted with the v0 rail (§13.11). For anycast request status
  (§8.1) it serves `P.take.*.*.*`, queue-grouped, and publishes only under its `.reply.` leaf; reads
  `STREAM.INFO` and `STREAM.MSG.GET` on `TASK`, and `STREAM.MSG.DELETE` there to remove a request
  its sender cancelled; creates, reads and writes `KV_cotal_anycast_<space>`; and publishes a
  sender's notice on `P.inst.*.*.<owner>.<actor>` as itself. The `TASK` read reaches every request
  body in the space and the delete reaches any request, so both are bounded only by the profile's
  trust. For `confirm-attach` (§13.23) it also holds `STREAM.MSG.GET` on `CHAT`, a strict subset of
  its whole-stream consume, read in one sealed place that returns the subject and the referenced
  artifact digests only.
- `artifact-data` (draft): the `artifacts` endpoint's request path, held by the delivery daemon only
  when it serves that endpoint. On the three artifact index buckets: `STREAM.INFO`, leader-served
  `STREAM.MSG.GET`, and value publishes; on the artifact object store: `STREAM.INFO`, chunk and meta
  publishes under `$O.<obj>.C.>` and `$O.<obj>.M.>`, and the subject-scoped
  `DIRECT.GET.OBJ_<obj>.$O.<obj>.>` only. No consumer create, purge or message delete anywhere, no
  body-addressed direct get, no `CHAT`, records or auth row. Never issuable to a peer.
- `artifact-sweeper` (draft): the `artifacts` endpoint's garbage collection, used only by the lease
  holder. On the three index buckets: `STREAM.INFO`, consumer create, info and delete for
  completeness-proven scans, flow control, and value publishes for deletes and tombstones; on the
  object store: `STREAM.INFO` and `STREAM.PURGE`. No message get or direct get anywhere and no `$O`
  publish, so it reads no object bytes. Never issuable to a peer.
- `membership-rw`: the derived channel-membership graph feed reader/writer.
- `operator`, `purger`, `teardown`, `channel-writer`, `control-caller-*`, `deployer`, `probe`: the
  human-CLI and maintenance surfaces, each scoped to its verbs. `teardown` also lists stream names,
  so space deletion finds the transfer buckets (§8), and holds `STREAM.INFO` and `STREAM.DELETE` on
  each transfer stream named at its mint. It also holds one non-fencing direct get on the records
  bucket, `DIRECT.GET.KV_cotal_records_<space>.$KV.cotal_records_<space>.run.*.*.status`, and no
  other read or write of it, so space deletion names the workflow runs it removes. The ephemeral teardown connection may read only its own
  broker user/account identity before native impact or deletion; this grants no other principal lookup.
- `issuer`: an issuance window (§13.15), minted by the party holding the space signer; the issued
  and accepted stores plus one auth-store liveness read. A lifecycle terminal's retirement and every
  issuance other than the one below mint it per window, one-shot. An auth service, and each
  callout-only replica on its own, MAY hold one `issuer` session per account, space and
  authority-plane lifetime for the user-auth issuance its callout performs. A callout-only replica
  is one space's membership of that space's callout queue group, and one process MAY hold several,
  one session each; a process serving several spaces as their full auth service likewise holds one
  session per space. That session is private to its host and never shared across accounts or
  spaces. Its credential keeps the profile's five-minute
  expiry and is replaced with freshly minted credentials before it expires. Its connection never
  reconnects: it is closed and drained on a fence, a shutdown or a loss, and the next issuance dials
  a new one. Each issuance on it makes its own source, gate and accepted-row reads and its own
  create-only and CAS writes under the request deadline, and no issuance reuses what another read.
  A write in flight when the connection is lost has an unknown outcome and is never sent again.
- `run-admitter`: one run's admission record or revocation marker (§14.8), minted per run for
  60 seconds; two exact keys and nothing else.
- `transfer-writer`: one carried resume transcript (§8), minted per CLI call for five minutes, or on
  a user-auth space exchanged per call as the `transfer-writer` view; the object's chunk and meta
  subjects in one instance's transfer bucket and a last-message direct get on each.
- `transfer-reader`: one manager instance's `transcript-receive` or sweep (§8), minted per call for
  five minutes; its own transfer bucket's stream and nothing of any other instance. A remote manager
  receives it from the host's `transferReader` authority operation, which binds it to the
  authenticated manager's own instance.
- `presence-keeper`: one-shot, with a one-hour default lifetime. A holding Manager with local signing
  authority mints it locally, or a remote Manager obtains it through `keepPresence` (§13.6). Its
  only publish rows are `$KV.cotal_presence_<space>.<owner>.<actor>` for the target alias and
  `$JS.API.INFO`. Its only subscription is its own `_INBOX_<connId>.>`. It has no grant to read
  presence, consume messages, reply as the seat, or administer streams. NATS KV operations on the
  allowed key share the same subject. The broker does not inspect the KV header or payload or bind
  the grant to the seat's `lifecycleUid`. The holding Manager and issuing authority enforce the
  lifecycle and writer checks. Closing a connection or verifying its eviction does not revoke a
  preloaded keeper JWT before expiry.
- `manager-service` is NOT a generic host profile: on a per-user-auth space only the
  loopback/operator exchange may issue this closed, one-owner/one-fixed-manager-actor/one-instance
  view to a signed-in user with ledger scope `supervise` (§13.1/§13.6). It reaches exactly the
  staged manager registration, contract, status, gate, credential, and same-owner descendant
  provisioning family; public exchange, managed-agent secret exchange, plain user bearers, and all
  other instances are refused.
- `platform-control` is NOT a generic host profile either. It is the §13.1 service view a host
  issues, through its authority context's in-process door only, to one platform-run control
  manager per assigned account, under a `p_` platform owner and the host's current assignment. It
  reaches the same one-instance family as `manager-service` and same-owner descendants only. It
  never carries a human identity, never reads or implies `supervise`, and every exchange refuses it.

Standing host credentials are **bounded and renewed**: one-shot profiles carry minutes-scale
expiry; `supervisor`/`delivery`/`membership-rw` carry a 24h expiry with the manager as the named
renewal owner (self-remint for its own credential; same-nkey re-sign + explicit `reloadCreds`
adoption for the seed-less daemons); the two system-account credentials (`membership-observer`,
`connection-evictor`) carry a 30d expiry and are renewable ONLY by a system-account rotation +
broker restart. The broker root retains the system-account signing seed in its own secret store,
for own-broker caller issuance and for the multi-space delivery host; it never enters a client
bundle, a registration or a message. KICK is broker-wide, so on a broker with several spaces no
space daemon holds the evictor: the host is the one process that kicks, with a kick-only user it
mints per kick, and only a connection its own complete census of the asking lane's account lists.
On per-user-auth
spaces, static `agent`/`observer`/`admin` minting is retired entirely (the flip): agent identities
exist only as owner+actor principals under a logged-in user, and the elevated profiles of this
appendix are reached per-connection via the exchange-authored view claim instead (§10). The flip is
deny-new: a static
credential signed before it (or minted out-of-band with the account signing key) remains
broker-valid until signing-key rotation, which is the revocation lever for static material; the
guarantee therefore applies to spaces that never issued static user-facing credentials.

The optional host-only `account-census` user has a fixed expiry of at most five minutes. Its only
publish grant is `$SYS.REQ.ACCOUNT.<accountId>.CONNZ`; its only subscription grant is
`_INBOX.cotal-account-census.<accountId>.>`. It has no KICK, account-event or response grant.
The account id is the DATA account public key. A registered SYS signer mints the user; the service
client never receives that signer or this credential. A pinned single-page observation is not a
terminal retirement verdict. Incomplete or malformed observations remain unknown.

The live channel subscribe depends on none of these; it is broker-enforced via `sub.allow`, so
self-serve live join works with no host present; only the durable backstop and its membership writes
require a privileged host. None of these profiles is ever issued to ordinary agents. On the v0.4
endpoint surface, every host profile's grant rows are **generated from the §13.9 ownership matrix**
(matrix → grants, never the reverse): a profile with no matrix row holds no `ep*`, `$O.`, or
control-surface `$JS.API` authority, and `provision.ts` (`permissionsFor`) is the generated artifact
this appendix summarizes, not an independent authority. This appendix spells out the `agent`,
`observer`, and `admin` profiles that make up the wire-facing security claim.

## Appendix C: Normative references

| Reference | Used for |
| --- | --- |
| RFC 2119, RFC 8174 | requirement keywords |
| RFC 8259 | UTF-8 JSON envelopes (§5) |
| RFC 4648 | base32 instance-id encoding (§2) |
| RFC 8032 | Ed25519 keypairs behind nkeys (§2) |
| RFC 8785 | JSON Canonicalization Scheme: every `*Digest` (§13.7), the program hash, input hashes and derived ids (§14, [`spec/cotal-lang.md`](spec/cotal-lang.md)) |
| [ECMA-262, 14th edition (ECMAScript 2023)](https://262.ecma-international.org/14.0/) | the syntax and pure semantics the workflow language is a subset of ([`spec/cotal-lang.md`](spec/cotal-lang.md) §2) |
| [NATS client protocol](https://docs.nats.io/reference/reference-protocols/nats-protocol) + [JetStream](https://docs.nats.io/nats-concepts/jetstream) | the v0 transport binding (§8) |
| [NATS decentralized JWT auth](https://docs.nats.io/running-a-nats-service/configuration/securing_nats/auth_intro/jwt) + nkeys | identity and authorization (§2, §9) |

## Appendix D: Change log

Normative revisions of this document, newest first. Dated snapshots per §11; the wire
`protocolVersion` is the compatibility signal, not these dates.

| Date | Revision |
| --- | --- |
| 2026-12-16 | **Read and reorder an agent's queue (§6, §13.21, §13.22, Appendix B), additive.** The `agent` endpoint is revision 15. `queue` lists the queued items in the lane's take order with the read-back store's `runtime` and `seq`, and names a held launch command apart; `queue-move` moves a queued turn before another or to the front or back of its part of the queue, never ahead of the launch command, and stops no turn. A repeat under the same `key` answers the first `ok` answer, in a key table of its own; envelope repeats are scoped to the caller. The read-back store's `seq` also moves when the take order changes, a `turn-now` promotion and the first command's release included, and its reserve is 293 steps. The `command-state` detail gains `id` on `queue-move`, and `queue-limit` is new. Both serve only where the mesh authenticates the owner. An interactive mint and a static `agent-caller` mint gain their `owner` rows, and the Appendix B interactive list gains `turn-now` as well. Earlier commands, their digests and presence fields are unchanged. |
| 2026-12-16 | **Send a queued turn now (§13.22), additive.** The `agent` endpoint is revision 14. `turn-now` accepts `{ id, key }` to move a queued turn ahead of ordinary work and stop the running turn. The turn keeps its id. The text form and its revision 13 pin remain supported. Other commands, their digests and presence are unchanged. |
| 2026-12-13 | **A steer's read-back row names its words' message (§13.22), additive.** A steer item's `run` gains `messageId` once its words were appended, the id of the message they show as in that run, when the connector can name it. A caller ties a steer to a transcript message only by an equal `messageId`. No revision change. |
| 2026-12-10 | **The agent's `turn-now` (§6, §13.22), additive.** The `agent` endpoint is revision 13. `turn-now` gives the agent a turn on its owner's words ahead of everything queued and stops the turn it runs, in one step; the agent starts nothing until the stop answers, so the stop never reaches the new words. It answers `{ id, stopped, where, ahead?, as }` within 10 s, so a caller sets a deadline of at least 11 s, and a key or a second delivery answers the first answer. Presence `agentEndpoint` gains an optional `turnNow`. Earlier commands and their digests are unchanged. |
| 2026-12-10 | **A steer whose words wait in the connector's list is `pending`, and is an item of the read-back store (§6, §13.22), clarification and additive presence.** `steer` no longer answers `delivered` for words a connector holds in its own list and the harness has not taken. The `steer-state` detail gains the state `pending`, answered as `unavailable`, outcome `unknown`, so the first answer and a repeat read what the steer is in: `delivered` once the harness accepted the words for the turn, `refused` with `failed-precondition` when the turn ended first, `unknown` when the connector cannot tell. At most 5 steers wait at once. Each steer is a `sent` item from its hand-over, `taken` until it settles, so the store's `seq` moves when it does. Presence `agentEndpoint` gains the optional words `steerReach` (`next-request` or `tool-boundary`) and `steerAs` (`user` or `note`), shown only while `steer` is true and the connector can say. No command, schema or digest of the `agent` cluster changes. |
| 2026-12-09 | **The plugin channel rail is written down (§7.1), additive.** In a space whose route is enabled, read ACL entries cover a channel only on their own rail and, for a plugin channel, only for the same literal plugin id. Plugin channel joins, mention notices and history reads need both the live and the issued read list. The section states live delivery, replay and deduplication on a plugin channel, the two new `readHistory` refusals, the withheld `durableJoin`, the drop of `ext` names on CHAT, and the refusals on a changed route. |
| 2026-12-09 | **Plugin channel mention notices and mention history (§3, §4, §7, §7.1, §8), additive.** The delivery daemon sends a target of a mention on a plugin channel a `cotalPluginMention` DM that carries the channel, the post's `id` and its EXT stream sequence and no content, and the `readPluginMentionHistory` op of the `delivery` control service returns that post after authorizing the caller again. The `ext` subject kind, the `EXT_<space>` stream, the `=plugin-channel-space` routing key, history reads on EXT, and the cases where a plugin channel differs from a CHAT channel (no durable copy, per-channel config ignored, the mention notice's stream sequence) are written down. |
| 2026-12-01 | **Saved-session handles bind the native store, and replies keep native details on the host (§13.22), clarification.** A connector's `sessions.list` names the store it read and each record's revision. A handle binds both, and `spawn` refuses one whose store or revision changed. A request claims a handle before the Manager reads the store again and checks claim and expiry after, so two requests at once launch one seat. Connector rejection text, its `supported: false` reason, titles that show native details and filesystem diagnostics stay off the wire. A cursor is checked before its `cwd`, and a full table refuses `resource-exhausted` instead of dropping a live handle or cursor. A preserved-Manager resume rechecks the seat mode before each launch. Only a connector that implements `Connector.sessions` lists sessions. Revision 59's schemas and digests are unchanged. |
| 2026-12-01 | **The owner lists a harness's saved sessions before launch (§13.6, §13.21, §13.22, Appendix B), additive.** The Manager cluster advances to revision 59 with `harness-sessions`, capability `manager.sessions.read`, minted only into an interactive ledger row's `manager-caller` view that holds `spawn` and answered only for the owner the Manager is registered for. It lists a directory's saved sessions under opaque `ncs1_` handles, newest first, at most 32 a page with a cursor, and the connector's `launchOptions["seat-mode"]` values. A `spawn` whose `resume` names a handle resolves it before anything is provisioned, for the same caller, connector and directory, within 120 s, and refuses a stale, foreign or retaken handle without falling back. A `spawn` naming a seat mode the connector does not list, or a non-default one on a runtime other than the local `pty` child, is refused before provisioning. Earlier commands and their digests are unchanged; a plain `resume` still names a session id and forks. |
| 2026-11-30 | **A setting that widens is writable only to what its launch names (§13.22), additive.** `set-option` on an approval policy, a sandbox or another setting that widens what the harness may do without asking takes only the values the launch's `fixedOptions` names; any other setting and any other value stays `locked` and is refused `failed-precondition`. The map rides the launch material file only, the Manager writes it fresh from its launch record on every relaunch, a delegated runtime refuses it, and a launch whose own start value lies outside its set is refused. No public launch field names the map yet. A harness client the seat does not control can still widen: the seat detects it afterwards, writes the allowed value back and interrupts a turn outside the set, and the harness's managed requirements remain the boundary. No cluster revision or digest changes. |
| 2026-11-30 | **`options` and `set-option` on the `agent` endpoint (§6, §13.21, §13.22), additive.** The `agent` cluster advances to revision 10 with the owner-only `options` (`agent.options.read`) and `set-option` (`agent.options.write`): the harness's session settings, read fresh from the connector, and one write at a time in turn with `set-model`. A write the harness has not answered shows as `unsettled` until its own late answer. Presence `agentEndpoint` gains optional `options` and `setOption` flags, and a new `options: { seq }` field moves on every change a read would show. The earlier commands and their digests are unchanged. |
| 2026-11-30 | **`steer` on the `agent` endpoint (§6, §13.9, §13.21, §13.22), additive.** The `agent` cluster advances to revision 9 with the owner-only `steer`, capability `agent.turn.steer`: the owner's words for the turn the agent is running, for a named run, with a key that binds when the words are handed over and then keeps its first answer. One steer is with the harness until the harness answers it; a second delivery of one envelope answers what the first answered; the agent holds at most 256 steer records; nothing is handed over once the agent starts to stop; `text` is 1 to 16,384 code points. Presence `agentEndpoint` gains an optional `steer` flag, read as false when absent. §13.9 counts one `owner` row for `describe` and each owner command, and binds `MAX_MINTED_JWT_BYTES` to CONNECT credentials only. The earlier commands and their digests are unchanged. |
| 2026-11-30 | **The owner reads back what it sent an agent (§6, §13.9, §13.12, §13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 8 with `sent` and `sent-item`, capability `agent.sent.read`, `authorities: ["owner"]`. The agent keeps a read-back store per endpoint open of every turn and command it accepted, at most 128 items and 4 MiB of bodies, evicting ended items oldest first. `sent` returns every kept item in one reply with `accepted` and `dropped`, so `items.length + dropped = accepted` proves the list whole; `sent-item` returns one item's state, text and answer, cut to fit 524,288 bytes and marked `{ of, kept }` when cut. The item schema reserves a `steer` kind no revision 8 agent lists. On a mesh that does not authenticate its owner both answer `unimplemented`. Presence `agentEndpoint` gains an optional boolean `sent`, and presence gains `sent: { waiting, seq }`. The queue takes one command at a time and answers an overlapping take once the first settles. An `interactive` ledger row and a static `agent-caller` gain the `owner` rows for `sent` and `sent-item`; no `grant` row admits them. The mint's `MAX_MINTED_JWT_BYTES` refusal now covers a user JWT released for the CONNECT line; the auth callout refuses, with a signed denial, a sealed authorization response larger than the cluster's smallest `max_payload`, and §13.12's operator assertion adds that response to its `max_payload` check. Earlier commands and their digests are unchanged. No subject changes. |
| 2026-11-29 | **A principal-route caller refuses a request too large for its connection (§13.21), additive.** Before it subscribes or publishes, a caller refuses a request body over the sending connection's `max_payload` as `resource-exhausted`, `not-executed`, with an `ai.cotal.ep.request-size` detail giving `{ endpoint, command, bytes, limit }`. No subject, schema or digest changes. |
| 2026-11-29 | **Permanent agent identity readers (§13.1), additive.** Define the agent ID and link operation ID grammars and the closed v1 identity record. No writer, credential, command or wire field is enabled. |
| 2026-12-05 | **A direct path for the `artifacts` endpoint (§13.23), additive, draft names.** The cluster advances to revision 3. `put-begin` and `fetch-chunk` take an optional `accept: ["link"]`. On a store that takes bytes directly, `put-begin` returns a short-lived upload link with the SHA-256 and length signed in, `put-commit` commits only on the store's own full-object SHA-256 and length, and `fetch-chunk` returns a link for one range of at most 8 MiB; `put-chunk` and a caller without `accept` are refused by name. A link lives at most 5 minutes and is never written to a message, a history row or a log. Possession and reservations count only at the kept object's epoch. A store without the direct path is unchanged. |
| 2026-11-28 | **The `artifacts` endpoint (§5, §13.23), additive, draft names.** A registered endpoint `artifacts` (cluster `ai.cotal.artifacts`, revision 2) serves the bytes an `artifact` part references: `put-begin`, `put-chunk`, `put-commit`, `fetch-begin`, `fetch-chunk`, `list`, `confirm-attach` and `pin`. An agent holds its request rows only when minted with the capability token `artifacts`; no baseline credential changes. Fetch and list check the channel read before anything that depends on the digest; every `confirm-attach` refusal for an unentitled caller is one tuple with no details; a lapsed reservation of a finished, unconfirmed commit emits `artifact.unconfirmed-commit`. The reference serves it from the delivery daemon only when asked (`cotal up --serve artifacts`). §5 names it as one transport for the referenced bytes. No existing subject, cluster or digest changes. |
| 2026-11-26 | **Targeted session evictions run outside the in-order admin chain (Appendix B).** A slow eviction can hold one slot without holding the other targeted requests. A delivery daemon runs at most four `evictSessionConnections` requests at once, alongside other admin commands. The verb's request and reply are unchanged. |
| 2026-11-25 | **A spawn runs only the variant and modes its model catalog lists (§13.6), breaking.** The Manager cluster advances to revision 58. A variant the catalog does not list was launched and then run at another effort by the harness; it is now refused. `spawn` takes `modes`, a map of mode ids to a toggle's boolean or a choice's option id. A `models` row MAY carry `isDefault`, `defaultVariant` and `modes`. Before anything is minted, the Manager refuses a variant or mode the connector's catalog does not list for the launched model, or for the default row when none is named, and refuses `modes` for a connector that does not render them or a runtime that starts seats elsewhere. A seat's modes are recorded with its launch and replayed on resume. A launch that names no variant and no mode is unchanged. |
| 2026-11-25 | **The owner labels an agent (§6, §13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 7 with `set-label`, capability `agent.profile.write`, `authorities: ["owner"]`, input `{ label }` of any string and output `{ label }`. It sets `meta["ai.cotal.label"]`, which readers show in place of the name, and leaves `card.name`, so `@mentions`, direct messages and name lookups still resolve it. It refuses as `bad-request`, `not-executed`, a label that breaks the rule a label from the first message meets: the shared name rule, at most 40 code points, and single spaces between words. It runs in turn with `set-name`, and a `set-label` before naming settles ends naming with the owner's label. An interactive ledger row's mint and a static `agent-caller` mint add the `owner` row for `set-label`; no `grant` row admits it. Earlier commands and their digests are unchanged. No subject changes. |
| 2026-11-25 | **The owner switches a running agent's model (§6, §13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 6 with `set-model`, capability `agent.model.write`, `authorities: ["owner"]`, input `{ model?, variant? }` and output `{ model, variant? }`. It switches the model and the variant the harness runs from its next turn at the latest; an absent `model` keeps the model and changes the variant, and an absent `variant` leaves the variant to the harness. It refuses the agent itself as `permission-denied`, a connector that cannot switch as `unimplemented`, an agent launched under a governed role's model policy as `failed-precondition`, a model the harness lacks as `not-found` and any other harness refusal as `failed-precondition`, each with nothing changed. The card then shows the switch as `meta.model`, `meta.variant` and the new `meta["ai.cotal.model-set"]`, which a launcher that starts the same lifecycle again SHOULD launch on. Presence `agentEndpoint` gains an optional boolean `setModel`, read as false when absent. An `interactive` ledger row gains the `owner` row for `set-model`; no `grant` row admits it. Earlier commands and their digests are unchanged. |
| 2026-11-24 | **Managers name their machine (§6, §9, §13.9), additive.** The Manager cluster advances to revision 57. Its `status` output gains the optional `machine`, and its presence card's `meta` carries the same value: HMAC-SHA256 keyed by the host's OS machine identity over `cotal manager host`, never the identity itself. A caller on the same machine recognises its own Managers by it, because a host name can change while a Manager runs. The closed status schema of revision 56 rejects the field, so Managers and their callers update together. No subject changes. |
| 2026-11-24 | **Opt-in launch fields for permission prompts and reasoning (§9, §13.7), additive.** The Manager cluster advances to revision 56. Its `spawn` input takes the optional booleans `askPermissions`, which launches the harness asking before it uses a tool so its prompts reach the `agent` endpoint, and `reasoningEvents`, which publishes the model's reasoning on the event plane. Both default off. The manager refuses a field the connector does not declare before any provisioning, refuses `reasoningEvents` without the event plane, and keeps an accepted field with the seat across restarts. Every `status.connectors` row requires both as the connector's declarations, read as false when an installed extension's cache lacks them. No subject changes. |
| 2026-11-24 | **An agent labels itself from its first message (§6, §9, §13.22), additive.** The Manager cluster advances to revision 55: the closed `spawn` input takes optional boolean `autoName`, which revision 54 rejects. A Manager refuses it on a `once` spawn and on a runtime that delegates seats outside its host, and never passes it again on a relaunch. The seat's connector makes one tool-less request to the seat's own model, outside its conversation, about the launch prompt or else the first live direct message or mention from a principal of the seat's own owner, and shows the cleaned reply as the card's `meta["ai.cotal.label"]`. `card.name` stays the launch name, so mentions, direct messages and name lookups keep resolving it, and readers show `meta["ai.cotal.label"] ?? name`. The card carries `meta["ai.cotal.naming"] = "pending"` from launch until naming settles, and the label and the key's removal reach presence in one record. An owner `set-name` before then ends naming with no label, and a `set-name` drops the label in the record that carries the new name. A connector that cannot make the request never shows the key. No subject changes. |
| 2026-11-24 | **A launcher lists a harness's commands before launch and starts an agent with one (§13.6, §13.22, Appendix B), additive.** The Manager cluster advances to revision 54. The `harness-commands` launch read answers `{ agent, cwd, supported: true, commands }` with the entries a harness lists for a directory on the Manager's host, under the names a seat's `command` takes, or `{ supported: false, reason }` for a harness whose seats run no commands. It starts no seat, is granted where `list-dir` is, and a failed lookup is `unavailable`, never an empty list. `spawn` takes `firstCommand: { target, name, args? }`, and its acceptance names `firstCommand.id`, derived from the goal id. The agent queues the command under that id before any other and runs it as its first turn once its harness runs commands. A spawn whose harness runs no commands of that target, whose mesh is not user-auth, whose runtime starts seats elsewhere, or that also names `prompt` or `once` is refused before anything is provisioned. A harness that runs no commands within 60 s ends the command `refused` with its cause. Earlier commands, schemas and digests are unchanged. |
| 2026-11-23 | **Agents serve the `agent` endpoint on static spaces and open meshes (§13.7, §13.15, §13.21, §13.22, Appendix B), additive.** An agent served its `agent` endpoint only under a user-auth credential, so on a static space or an open mesh nobody could answer its prompts, run its commands, give it a turn, stop its turn or rename it. A static `agent` mint now carries the serve rows and no caller row, whatever its capabilities. The new static `agent-caller` profile holds its inbox, the `owner` row for each command the cluster admits with `owner` over the agents under its own owner, and their reply read, and nothing else. It needs a lifecycle UID, and the auth callout never mints it. A renewal keeps the serve rows its first issuance recorded, so a static agent issued before this change renews byte-identical and serves once it is respawned. On an open mesh every agent serves, and any client calls it with a self-asserted caller, outside the security claims. The Manager's `status.connectors[].prompts` is the connector's declaration on every mesh mode; the Manager cluster revision and its schemas are unchanged. No subject changes. |
| 2026-11-23 | **Presence says which `agent` endpoint commands a process serves now (§6, §13.22), additive.** Presence gains `agentEndpoint: { interrupt, turn, images, usage }`, four required booleans, under the same gate as `prompts`. The process derives it from what its connector runs at the moment and writes presence when it changes, so a caller can pick the endpoint or another path before it sends anything. A reader drops a record whose `agentEndpoint` is not that shape. While `commands` answers `{ supported: false }`, `turn` now answers `unimplemented` with the cause, as `command` and `interrupt` do, and `usage` answers `{ supported: false }`. `spec/cotal.schema.json` gains `PresenceAgentEndpoint`. No subject, cluster or digest changes. |
| 2026-11-23 | **The owner gives an agent a turn and reads its usage (§13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 5 with `turn`, capability `agent.turn.start`, input `{ text, images? }` and output `{ id }`, and `usage`, capability `agent.usage.read`, input `{}` and output `{ supported: false }` or `{ supported: true, context?: { used, size }, cost?: { amount, currency } }`, both `authorities: ["owner"]`. `turn` queues the owner's own words, with up to 16 images, on the queue `command` uses, so `command-state` and `command-cancel` take its id and the bound of 8 counts both. It refuses the agent itself as `permission-denied`, a connector that takes no turn, or images where the harness takes none, as `unimplemented`, and a turn with no text and no image as `bad-request`. `usage` answers what the harness reported, waiting at most 10 s, and `unavailable` when it did not. An `interactive` ledger row gains the `owner` rows for both; no `grant` row admits them. Earlier commands and their digests are unchanged. |
| 2026-11-23 | **`commands` can answer `supported: false` for a while (§13.22), clarification.** `{ supported: false }` means the connector runs no commands now. It can change within a lifecycle, as for a Claude Code seat whose command mod is not running, so a reader asks again later. `command` and `interrupt` then answer `unimplemented`, `not-executed`, with the cause in the message. No subject, schema or digest changes. |
| 2026-11-21 | **A person controls their own agents without `admin` (§9, §13.9, §13.21), additive.** A signed-in person could not type into or interrupt their own agents through the Manager unless their actor row held `admin`, and could read their agents' event channels only through a channel grant. Both are now keyed on the ledger row being `interactive`, as the principal route's `owner` rows are. The person's `manager-caller` view carries `inspect` and `ps`, and owner-mode `despawn`, `attach`, `input` and `interrupt`, on its instance whatever the row's scope, the target owner pinned to their own. Their `agent` credential subscribes `chat.<owner>.*.events.<owner>.*` and holds one create of its own `chathist_` reader with that filter. A `managed-agent` row gets none of these, so the Manager's `input` and `interrupt` stay out of every agent credential, and a person cannot hand them on. They ride the person's sign-in, so a process using that sign-in uses them. |
| 2026-11-21 | **A Manager command that interrupts a seat's turn (§9), additive.** The Manager cluster advances to revision 53 with the targeted `interrupt` command. It writes the interrupt key the seat's connector declares into the seat's terminal and answers `{ name }`. It is granted as `input` is. A connector that declares no key, or a runtime that owns no terminal input, is refused with `unimplemented`, and nothing is written. |
| 2026-11-21 | **The owner renames an agent (§5, §6, §13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 4 with `set-name`, capability `agent.profile.write`, `authorities: ["owner"]`, input `{ name }` of any string and output `{ name }`. It changes `card.name` and republishes presence at once; the principal, the lifecycle and every subject, durable and grant keyed by them stay. It refuses a name that fails the shared name rule as `bad-request` and the name of another live instance, compared lowercased, as `already-exists`, each `not-executed` with the new `ai.cotal.agent.name-refused` detail `{ reason }` of `name-invalid` or `name-taken`; the current name is `ok` and changes nothing; a stopping agent or a failed presence read is `unavailable`. `AgentCard.name` can now change within a lifecycle, and name uniqueness is advisory. `from.name` is the name at send time, so stored messages keep it. An interactive ledger row's mint adds the `owner` row for `set-name`; no `grant` row admits it. A launcher that starts the same lifecycle again SHOULD start it with the name its presence last showed. No subject changes. |
| 2026-11-21 | **The owner interrupts an agent's turn (§13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 3 with `interrupt`, capability `agent.turn.interrupt`, `authorities: ["owner"]`, input `{}` and output `{ state: "interrupted" \| "idle" }`. It stops the turn the agent is running, as the harness's own stop does, and the agent then takes its next queued command; `idle` means no turn ran and nothing changed. It refuses the agent itself as `permission-denied`, a connector that cannot interrupt as `unimplemented`, a stopping agent as `unavailable`, and a failed harness as `internal` with the outcome `unknown`. An `interactive` ledger row gains the `owner` row for `interrupt`. Earlier commands and their digests are unchanged. |
| 2026-11-21 | **`command` refuses the agent itself (§13.22), correction.** An agent never runs a command on itself: `command` from a caller principal equal to the agent is `permission-denied`, `not-executed`, whatever its row, before any other check. `prompt-answer` already refuses that caller. |
| 2026-11-20 | **The Manager reports which connectors serve prompts (§9, §13.7), additive.** Every Manager `status.connectors` row requires `prompts: boolean`: true when the connector declares that its sessions serve their harness's prompts on the `agent` endpoint and the mesh is user-auth, and false on an open or static mesh. A row built from declared extension inventory carries it too, and a missing declaration reads as false. The Manager cluster advances to revision 52. No subject changes. |
| 2026-11-18 | **An agent's own commands and skills on the `agent` endpoint (§13.21, §13.22, Appendix B), additive.** The `agent` cluster advances to revision 2 with four commands. `commands` lists the harness commands and skills an agent runs as `{ name, target, description?, inputHint? }` entries or answers `{ supported: false }`, and the agent waits at most 10 s for the harness's list. `command` queues one by `{ target, name, args? }` and answers its `{ id }` at once, without waiting for a turn. `command-cancel` cancels a queued command by `id`, and `command-state` reads its state: `queued`, `taken`, `started`, `cancelled`, `refused` with `not-found`, `failed-precondition` or `unavailable`, or `unknown` with `internal`. A state only moves forward, and a cancel of a command that is no longer queued is `conflict` with its state in `details`. The four declare the `owner` authority word only, so an interactive ledger row gets their four caller rows and no grant row can name them. At most 8 commands are queued, with no time bound. Stopping the agent moves every queued command to `refused` with `unavailable`, and the agent remembers the last 32 commands to end. The prompt commands and their digests are unchanged, and an agent on revision 1 answers the four new commands `unimplemented`. |
| 2026-11-18 | **Principal-route follow-ups (§6, §13.3, §13.5, §13.21), corrections.** A serve of the `agent` endpoint takes a fresh `prompts.seq` when it starts, so one `(runtime.id, seq)` never names two states, and `spec/cotal.schema.json` gives `prompts.open` and `prompts.seq` as non-negative integers, as §6 already said. A caller drops any message on the no-responders sentinel other than the broker's no-responders status and keeps waiting, on every route, where it used to end the call `internal`: a JetStream API request can name the sentinel as its reply subject. §13.5 now states that a service call drops a stored message on its reply read, as the principal route does; clients already did. The principal route has no cast: a request with `replyExpected: false` is refused before its handler runs. Stopping a principal serve waits for a handler in flight only until its request's `deadlineMs` has passed since the request arrived, and drops a reply that comes later. A principal-route `deadlineMs` is at most 30000: the serve refuses a larger one as `bad-request` before its handler runs, and a caller refuses it before publishing, so stop waits at most 30 s. A refused reply read is still `permission-denied` when the deadline passes first. |
| 2026-11-18 | **Principal-route and prompt-desk corrections (§6, §13.14, §13.21, §13.22), additive.** A caller drops a stored message that reaches its reply read, one a JetStream read such as a Direct Get delivers on any subject its requester names, the sentinel included, and keeps waiting past a message under another head. Stopping a client ends its principal serves and waits for their handlers before the connection closes, and a process serves an endpoint once for its lifecycle. Under one `runtime.id` the presence `prompts.seq` never goes back, also across a stopped serve. The desk's admission refusals the schemas cannot express are now stated, and a reader drops a prompt with two options that share an id. No subject or schema changes. |
| 2026-11-17 | **The agent's prompt desk (§13.22), additive.** An agent serves the `agent` endpoint from one prompt desk per process, the only writer of its prompts' states, which applies every event in one step in the order it arrives. §13.22 now states the two bounds every prompt has (offered for 1 s to 7 days, and settled 1 s to 24 h after an accepted answer), the desk's limits (32 prompts open or sent, the last 32 closed, 262144 bytes of content, 4096 bytes per summary in every state the prompt can reach, and a 524288-byte `max_payload` floor checked on every connection), the eleven `prompt-answer` checks in their order, when two answers are the same, the reply's 10 s bound and what state it carries, what else moves a prompt from each state, and that a caller waits at least 15 s for an answer's reply. No subject or schema changes. |
| 2026-11-17 | **The principal route and the `agent` endpoint (§6, §13.2, §13.7, §13.9, §13.14, §13.21, §13.22, Appendix B), additive.** A principal serves a core-defined command set about itself on `cotal.<space>.ep.prin.<endpoint>.<pOwner>.<pActor>.<pUid>.<runtimeId>.<command>.<authority>.<cOwner>.<cActor>.<cUid>.<nonce>`, with replies on `ep.prin-reply` and a no-responders sentinel with `_nr` in its five head positions. It needs no registration: the principal's own credential serves it. The authority word is `owner` (the caller's own owner's principals) or `grant` (one granted lifecycle). A cluster command declares the words it admits in `authorities`; such a command is never served on a service route. The auth callout mints serve rows into every agent credential of a ledger row and `owner` rows into those of an interactive row, from the row's kind; grant issuance is not defined yet. Serving is ready only after the broker accepted the subscription, and it binds again on every replaced connection. Revision 1 of the `agent` endpoint (`ai.cotal.agent`) has `prompts`, `prompt` and `prompt-answer` for an agent's harness prompts, with the prompt, form profile, states and reader rules of §13.22, and presence gains `prompts: { open, seq }`. Also corrected: §13.2 counted six authorization-mode tokens where there are seven. |
| 2026-11-17 | **Harness permission requests are withdrawn (§3, §6, §8, §8.2, §9, §13.7, Appendix B), breaking.** The 2026-11-13 revision below is removed in full: the `perm` answer subject, the `cotal_permissions_<space>` bucket and its per-lifecycle readers, the permission record and its state table, the interactive answer rows, the `request` field on a presence condition and the Manager's `permissionRequests` connector field. A connector no longer holds a harness permission prompt for a remote answer, and the harness's own dialog is the only way to answer one. A space provisioned while that revision was current keeps an unused `cotal_permissions_<space>` bucket, which nothing reads or writes. |
| 2026-11-13 | **A harness permission prompt reaches the agent's owner (§3, §6, §8, §8.2, §9, §13.7, Appendix B), additive.** In auth mode a connector MAY hold each permission prompt its harness raises while the agent's owner answers it from an interactive session. The harness's own dialog keeps working, and the first answer applies. The holder keeps one closed-schema record per prompt in the new `cotal_permissions_<space>` bucket, which space setup creates in its final shape and refuses when reshaped, and serves answers on the new request/reply rail `cotal.<space>.perm.<agentOwner>.<agentActor>.<runtimeId>.<owner>.<actor>`, addressed to the one process its record names. A holder never replies for a prompt it does not hold, and an answerer waits longer than the holder's 10-second handoff bound. Every agent serves answers to its own prompts and writes only its own records, and no agent mint may create a consumer on the bucket. Only an interactive ledger row may answer its owner's agents, as itself, and read its owner's records, by binding its own lifecycle's `perm_` pull consumer, which the provisioner opens with capped pulls. The auth callout grants that right from the row's kind and never from a scope token, and a static mint refuses it. A native answer settles only prompts of its own harness scope, one run to one prompt. The `approval` presence condition gains an optional opaque `request` id. Every Manager `status.connectors` row requires `permissionRequests: boolean`, true only on a user-auth mesh, and the Manager cluster advances to revision 50. An open mesh holds no prompt. |
| 2026-11-13 | **An agent with no read channels keeps the info row on its delivery consumer (§8, Appendix B), additive.** The consumer is still not provisioned and the fetch and ack rows are still withheld. A client older than 0.163.0 asks `CONSUMER.INFO` during start and treats only an absent consumer as nothing to bind, so a refused read stopped its start. |
| 2026-11-12 | **Tool payload rail (§13.19).** Separately authorized event payloads publish by default where mapped, with explicit withholding, registered Cotal-tool exclusions, bounded cut markers and durable sibling publication. The private consent path remains separate and its activation prerequisites are unchanged. |
| 2026-11-12 | **Incarnation-scoped responder queues (§13.2), clarification.** Scatter and instance responders may use a queue group per incarnation to overlap serving connections during renewal. Distinct instances use distinct groups so scatter still reaches each instance. Credential grants are unchanged. |
| 2026-11-10 | **A spawn-scoped `manager-caller` view lists its own agents (§9, §10), additive.** A person who may spawn on their own Manager could not list the agents they launched there. `ps` was not in the view unless the actor held `admin`, so `cotal ps` and `cotal status <agent>` were refused by the broker. A view whose actor holds `spawn` now carries `ps` on its one pinned instance, beside `status`, `models` and `resolve-cwd`. The Manager answers it with the caller's own owner's agents only, unless the caller holds `admin`. `slots` stays with `admin`, no class, scatter or other-instance row is added, and the standing `spawn` set is unchanged. |
| 2026-11-09 | **A spawner hands on endpoint commands it holds (§13.7, §13.15, §14.8).** A persona's `endpoints` list names `{ endpoint, commands, instanceId? }` entries on the inline `spawn` record, on `define-persona` and in a catalog file. On a static space each command lowers to an untargeted caller capability, on the class rail or, with `instanceId`, on that instance's rail alone plus that instance's `describe`; the delegation bound measures it against the spawner's issued evidence (a run's spawn against its admission's ceiling), and the helper's mint and renewals grant it. A static agent mint refuses a targeted or journaled endpoint capability, because the static terminal has no obligation drain, and a copied static credential's reach until expiry is named as a known gap. A single-label endpoint and a reserved command are refused. A user-auth manager refuses the field, `[]` included. Manager cluster revision 47. |
| 2026-11-09 | **A spawn result says when its seat is not woken by mesh traffic (§13.6 item 6), additive.** A connector MAY declare that an idle seat is woken only after a confirmed startup. A plain spawn of such a seat whose startup watch ended `ready` succeeds, and its result's `startupNotice` carries the connector's clause; the seat's `ps` row carries the same field. A `once` spawn of such a seat is refused as before. A reader that does not read `startupNotice` sees an ordinary success. |
| 2026-11-03 | **History limits for DMs and the backstop, and none (§4, §8).** `DM_<space>` gets a history limit like the chat stream's, with no age limit and no count limit by default, and unicast is at-least-once within it. Either part of a limit may be none (`max_age` 0, `max_msgs_per_subject` -1), and a reader MUST accept any limit an operator may set. In the reference the INBOX and DLV streams share an operator-set limit with a 2-hour age floor and 1000 per lifecycle by default, the trusted writer stamps each DLV copy with the count it wrote under (`Cotal-Delivery-Limit`, 1000 when absent), and the stored-copies notice compares against that stamp. |
| 2026-11-03 | **A participant that reads presence on demand reads the channel registry on demand (§7, Appendix B), additive.** It reads with batched Direct Gets, which bind no consumer, before it shows the registry and before it resolves a join's or leave's delivery class. The agent's `$JS.API.DIRECT.GET.<CHKV>` row now also serves this read. |
| 2026-11-02 | **The chat history limit has no age by default (§8).** A new space starts with no age limit and 1000 per sender, the pair every stream held before the limit was configurable, and setting up an existing space MUST NOT change its limit. The reference implementation no longer moves a stream to 30 days when `cotal up` starts its broker, so an upgrade deletes no post. The rule that the limit MUST NOT be set to no age is removed. |
| 2026-11-01 | **Durable membership of a channel family (§7, §8, §9, Appendix B), additive except one refusal.** A durable membership names a concrete channel or a family such as `team.>`: concrete segments and a final `>`, with no `*` and not the root `>`. A family covers every channel under it, now and later, and each keeps its own delivery class, so the member's backstop holds posts on the durable ones only. A member holds one copy of a post however many of its rows cover the channel. A family join, and any pattern in `subscribe`, lies within one `allowSubscribe` entry, so an agent definition whose `subscribe` pattern only matches an entry, such as `perm.>` under `perm.*`, is now refused. The members registry stores a family's final `>` as `=`, the derived feed's `durable` list keeps a family as recorded, and the deprovisioner's exact-key grant covers a family row. A client SHOULD tell a member when a backstop copy arrives with the 1000-copy store full. |
| 2026-10-30 | **Anycast request status (§3, §4, §8.1, Appendix B), additive.** In auth mode a holder takes a role request on `cotal.<space>.take.<role>.<owner>.<actor>` just before it shows it, and only the requests it is about to show, and the delivery daemon records the take in `cotal_anycast_<space>`, one CAS-fenced row per request keyed by the `TASK` stream's creation time and the request's sequence. The sender gets a DM notice from the daemon naming the holder that took the request, and a second notice when a redelivery moves the take to another holder. The new `anycastStatus` and `anycastCancel` ops on the `delivery` control service read and cancel the caller's own request by seq; a cancel succeeds only while the request waits. JetStream deletes by stream and seq with no condition on the stream's creation time, so a `TASK` stream deleted and recreated between the daemon's read of that time and its delete loses the request the new stream stores at that seq, and the cancel reads `deleted`; operators stop every delivery daemon serving the space and wait until each has exited and its connection has closed before recreating `TASK`. A take carries the `TASK` stream's creation time as the holder read it, and one from a stream since recreated is refused. Agents with a role gain the take publish and its reply subscription. A holder on an auth mesh that cannot take holds the request unshown and reports why. An open mesh is unchanged and refuses status and cancel. |
| 2026-10-30 | **A terminal-started static seat is issued (§13.15).** A foreground spawn or a bare join on a static space minted an unissued credential, so its seat held no evidence and handed on no grant. The terminal now activates the seat's own §13.1 lifecycle and issues the credential against its gate. The generation's horizon is the expiry the person set, or `0xffffffff` (2106-02-07) when none; the credential is never renewed; and a clean exit retires the lifecycle and its issuances. Additive. |
| 2026-10-30 | **A static spawn bounds the helper's role, and a static agent mint maps `role:<r>` (§13.15), breaking.** A static spawner could hand its helper any role, because the role was outside the bound. The bound now measures the role as the rows that bind its task-queue durable, and the agent mint grants those rows for each `role:<r>` token in the agent's capabilities as well as for its own role, so a spawner hands on a role it was given either way. A spawn that hands on a role its spawner was not given is refused, naming the `role:<r>` token. A user-auth mint is unchanged. No wire change. |
| 2026-10-30 | **A hosted helper is bounded by the caller that asked for it (§13.6, §14.8), breaking.** A participant manager's enrollment made the manager the helper's ledger parent, so any agent of the owner that could reach the manager's `spawn` command got a helper bounded by the manager's grant. The enrollment request gains `spawn: { served, runId? }`. The issuing host reads every manager `spawn` request subject and makes the caller of an observed one the parent, or the run's starter for a run's spawn. It refuses a subject it did not observe, or one another enrollment took for another helper or token digest, and answers a retry of the same enrollment again. A hosted run's admission gains `delegation`, the starter's ledger row at admission, and the run's helpers must also fall within it. The loopback `verify-enrollment` door decides the same parent and bound and answers `parent`, which a host platform that writes its own grants must record, filling an omitted list from no more than the parent's grant. A grant's read is the set its durables read, so a target that names only a subscribe set is measured as reading it, and an enrollment retry whose read set is not its grant's is refused with `conflict`. A host that predates the field refuses an enrollment carrying it, and a reader that predates `delegation` refuses an admission carrying it. |
| 2026-10-30 | **A hosted run's spawns are bounded by its admission (§13.15, §14.8), breaking.** A workflow run's spawns were exempt from the static spawn bound, so a caller holding `run` could start a run and spawn a helper the direct spawn door refuses. Each spawn a run makes on a static mesh is now bounded by the admitted ceiling at the admitted caller's coordinate, so a grant the caller gained after admission is never handed on. The admission gains `spawnExempt: true`, written when the caller was an operator instrument or held the admin set at admission; such a run's spawns stay exempt. A local run's helpers get only channels within the ceiling its operator named. A spawn after the run's revocation marker, or with a marker the manager cannot read, is refused. A reader that predates the field refuses an admission carrying it. |
| 2026-10-30 | **`spawn` takes an inline persona (§13.7).** An agent defines its helper on the spawn itself: the persona body, role, model, channels and capabilities, bounded as a catalog file is. The manager keeps the record in a private per-lifecycle snapshot written after the grant, refuses a restart once the snapshot changed, and removes it at retirement. `save: true` writes a create-only catalog copy of the checked grant under the requested name, owned as `define-persona` would own it for the spawner, or by the run's starter for a run's spawn. `define-persona` takes `capabilities`, bounded against the definer before the write. A run's spawn names its run (`runId`), so a static manager that does not host the run bounds it by the run's admission. The manager cluster advances to revision 45. Additive. |
| 2026-10-30 | **A static spawn is bounded against the spawner's issued evidence (§13.15), breaking.** A caller that could spawn on a static space could hand its helper any channel or capability, because nothing compared the grant with what the caller held. The manager now resolves the caller's issued authority and refuses, by name, every channel and capability token the evidence does not cover, measured at the caller's own coordinate. A caller with no resolvable authority hands on no grant. Operator instruments and admin spawners are exempt. The helper's role and a workflow run's spawns are outside the bound in this revision. The user-auth ledger's own scope rule learns that `run` carries `spawn`. No wire change. |
| 2026-10-30 | **The chat stream's history limit is configurable per space (§4, §7, §8).** `CHAT_<space>` keeps a post until it is older than the space's age or its sender has posted the space's count of newer ones on that channel, whichever comes first. A new space starts at 30 days and 1000 per sender. A stream with no age and any count, as every stream before this change was created, stays valid. The durable guarantee is bounded by this limit, and `replayWindow` is a read horizon that removes nothing. The reference implementation moves a stream still on no age and 1000 per sender to the default when `cotal up` starts its broker, which deletes posts older than 30 days. |
| 2026-10-30 | **A registry lists the endpoints a caller can call (§13.15, §13.20), additive.** A space MAY run a registry, a registered endpoint named `registry` whose `endpoints` command lists the registered endpoints the caller holds a command on, with the request forms its recorded ceiling covers. It leaves out every endpoint the ceiling covers nothing of. On a space with a permission system the question rides `ep.v1`, and a credential on the legacy rail MAY carry a listing generation for it: three baseline rows that reach only `registry` `endpoints` and the listing's own accepted row, with evidence recording the credential's complete ceiling. A user-auth credential with `tags` also holds the `auth` display label request rows on that generation (§13.24). An issued credential MAY carry the same request row on its own generation, fixed at its first issuance. The registry reads that ceiling with a disclosure read that checks no source liveness and admits no effect. |
| 2026-10-29 | **Manager connector status declares event-plane support (§13.7), additive.** Every `status.connectors` row now requires `eventPlane: boolean`, including rows built from the declared extension inventory before its package is imported. The fact is true only when the connector declares its event channel; it is never defaulted to true. The reference Manager cluster advances to revision 42. |
| 2026-10-29 | **The Manager persona catalog has a typed removal command (§13.7), additive.** `remove-persona` rides the same `manager.persona` capability as `define-persona`, removes only the machine-local definition, refuses an unknown name, and accepts a safe filename stem even when it exceeds the current spawn-name limit. The reference Manager cluster advances to revision 41. |
| 2026-10-28 | **A retiring lifecycle's fence is its ACL row (Appendix B).** The fence of the next entry lived only in one daemon's memory and was checked before a join wrote its row, so a join whose ACL lookup outlived the fence, a join from a still-connected seat after a daemon restart, or a join a quiesced predecessor finished after its successor's inventory each kept one row of a retired lifecycle. The manager now narrows the lifecycle's ACL row to an empty `allowSubscribe` before it asks for the inventory. The daemon re-reads that exact row before and after the write that creates a membership row, and removes the row and refuses the join when the channel is no longer within it. Other membership writes only update the revision they read. The daemon's own refusal and its wait for running writes stay, for a manager that does not narrow, as on a hosted daemon serving older managers. No wire change. |
| 2026-10-28 | **A lifecycle's memberships stop changing once its inventory is requested (Appendix B).** A seat's eviction closes its connection but does not settle the daemon's own work: a `durableJoin` already running, or one queued on `ctl.delivery` and authorized after the inventory against the still-live ACL row, could commit a row the inventory never listed, and retirement then kept it. Once the daemon takes a lifecycle's `lifecycleMemberships` request, it MUST refuse every `durableJoin` and `durableLeave` bound to that lifecycle, and it MUST begin the read only after the ones already running have finished. No wire change. |
| 2026-10-27 | **The membership inventory is not held behind other admin commands (Appendix B).** A manager stop retires many lifecycles at once, and each retirement asked the delivery daemon for its `lifecycleMemberships` inventory after its eviction. The daemon answered its admin commands one at a time, so the inventories waited behind every other seat's eviction, missed their deadline, and left rows retained. The daemon now MUST NOT hold that verb behind its other admin commands. Requests that arrive together MAY share one read of the members bucket, provided the read began after each of them arrived, so every answer stays as complete as a read of its own. No wire change. |
| 2026-10-27 | **One auth service process MAY serve several spaces in full (§10, §13.13, Appendix B), additive.** One process may serve several spaces' exchange and JWKS as one full auth service per space. Each space's exchange is served on listeners of its own and mints only from that space's keys and ledger; each space keeps its own authority plane, claim row, scanner connections and fence, and a fence downs that space's service alone. Such a process holds one `issuer` session per space, never shared across spaces or accounts. |
| 2026-10-27 | **Issued-authority rows are bounded by their generation's horizon (§13.12, §13.15).** The two issued-authority stores held every issuance forever, so their size was the cumulative number of exchanges. A generation now carries its horizon in its first 8 hex digits, and its last 24 are 96 bits of issuer entropy, so the 32-hex grammar is unchanged. The `issuer` gains only `STREAM.INFO` on the accepted store, so every issuer and resolver verifies both stores' shape when it binds. Every row of a generation in either store carries a per-message TTL to its horizon plus a 60-second margin, and both stores set `allow_msg_ttl` with no subject delete markers; `deny_delete`, `deny_purge` and the per-key shapes are unchanged. Every resolution, renewal and retirement refuses a generation at or past its horizon before it reads the store, and resolution checks the horizon again after its last read, so a removed key re-created later is never read. Horizons: the bearer expiry for a user-auth issuance, the credential expiry for an operator instrument, the assignment expiry for a platform supervisor duty, and 30 days after issuance for a static incarnation, whose renewals are capped at it. A store created before this revision is refused at bind and recreated. **Breaking pre-1.0 authority change: minor.** |
| 2026-10-27 | **One delivery process MAY serve several spaces (Appendix B), additive.** One process may hold the `delivery` role for several spaces as one lane per space. Each lane presents only its own space's `delivery` credential on its own connections and holds its own delivery lease, Plane-3 bindings and `$SYS` scan target, never shared across spaces or accounts. The single-flight lease, its responder verdicts and the admin commands apply per lane unchanged. |
| 2026-10-26 | **An operator instrument reads its pinned manager's `resolve-cwd` (§13.2, Appendix B), additive.** The folder question a managed launch asks had no caller that could make its check on a static mesh: `resolve-cwd` was carried by a `spawn` holder's `manager-caller` view and by no operator instrument, so every folder typed at that question was refused at the broker. Both instrument tiers now carry it on the instance their mint pins, beside the `spawn` row of the same `manager.spawn` capability class. The standing agent `spawn` set is unchanged, and no class, scatter or other-instance row is added. |
| 2026-10-26 | **One callout process MAY serve several spaces (§10, Appendix B), additive.** A space's callout requests are served inside that space's dedicated auth account, so a responder holds one subscription per auth account it serves. One process may hold one subscription and one set of signing keys per space it serves. A response for a space must be signed only with that space's keys, and a bearer must be validated only against the issuer and audience of the space whose request it arrived on. Connect-limit buckets are per space, so a connect to one space never spends another's allowance. A callout-only replica is one space's membership of its queue group, and one process may hold several, one `issuer` session each. |
| 2026-10-26 | **A held `issuer` session for user-auth issuance (§13.9, §13.15).** An auth service, and each callout-only replica on its own, may hold one `issuer` session per account, space and authority-plane lifetime for the user-auth issuance its callout performs, in place of one session per connect. It keeps the five-minute expiry and is replaced before it expires. It never reconnects, and it is closed and drained on a fence, a shutdown or a loss. Each issuance still makes its own reads and writes, and a write in flight at a loss is never sent again. Retirement at a lifecycle terminal and every other issuance window stay one-shot. The `issuer` principal is no longer one-shot only. |
| 2026-10-26 | **Spawn readiness for a launch that waits for the operator (§13.6 item 6), additive.** A spawn whose agent application waits for the operator before its session joins, such as at a session picker, succeeds once its process runs, and its result's `waitingFor` names the screen. An `uncertain` result MAY carry `details[].kind = ai.cotal.goal.entity-running` when the owner saw the entity still running at the deadline. A reader that does not read `waitingFor` sees such a launch succeed before its session joins. |
| 2026-10-23 | **A revoked run takes no answer (§14.8).** An answer to an open checkpoint or ask of a revoked run, or of a run whose marker cannot be read, is refused before anything is filed. The leader-served marker read before the answer record orders the answer against the revocation. |
| 2026-10-23 | **A failed run records its cause (§13.7), additive.** A `failed` run status MAY carry `failure: { code?, message }`, the error the program failed with, so a reader of the record learns why without the host's log. It is optional on read and absent from every other state. |
| 2026-10-21 | **Own-DM-only reader (§8), additive.** A client may read its DM inbox holding only its own `dm_` durable: it binds an existing durable, never creates one, refuses when it is missing, keeps the §5 sender check, and issues only CONSUMER.INFO, MSG.NEXT and ack requests on that durable. No credential profile is added. |
| 2026-10-21 | **Handler refusals before any effect (§13.3), additive.** A handler that refuses before its command's first effect has started SHOULD carry `not-executed`, and one that refuses after an effect may have started MUST NOT carry it. |
| 2026-10-21 | **User-mode chat sessions (§10, §13.1, §13.9), additive.** The auth service becomes a minting authority for chat sessions only. It admits one session per holder hash under the human's own `cli` grant, pins that grant, issues bearers of at most 900 s that it re-checks before and after signing, and mints the plain `agent` leaf with the session's lists. Three auth-bucket writer families (`chatholder`, `chatowner`, `chatsweep.cursor`) join the trusted auth path. |
| 2026-10-21 | **Retirement-only manager composition (§13.1), additive.** An optional composition takes its own per-instance liveness lease before reading any lifecycle, slot or gate row. It records each slot as retired, already-retired, skipped-not-owned or held, never counts the latter two as retired, and introduces no new principal, credential profile or grant. |
| 2026-10-19 | **A spawn-scoped `manager-caller` view reads its launch options (§9, §10), additive.** A person who may spawn on their own Manager could not read what a launch there needs: `status`, `models` and `resolve-cwd` were not in the view unless the actor held `admin`, and `resolve-cwd` was in no view at all. A view whose actor holds `spawn` now carries those three on its one pinned instance. A `run`-only or no-scope view gains nothing, `ps` and `slots` stay with `admin`, and no class, scatter or other-instance row is added. The standing `spawn` set is unchanged. |
| 2026-10-19 | **Observer and admin history readers are deletable (Appendix B), breaking.** Each history read on these profiles left its consumers to the broker's five-minute inactive threshold, because the profiles held no `CONSUMER.DELETE` (#691). A dashboard polling history filled the stream's consumer limit, and every later read was refused with "maximum consumers limit reached". The observer now holds `CONSUMER.DELETE` on `CHAT` for `hist_<readerId>_<n>`, `n` in `0..7`, and admin holds the same names on `DM`. These are the connection's own history-reader names and no other consumer's: `readerId` is a static credential's nkey, or under the auth callout the server's id and the client id it assigned the connection, never the inbox nonce a client chooses. A history read uses them, deletes each reader when its step ends, and never deletes a consumer it finds under one of them. A credential minted without these rows cannot clean up, so a current client fails its history read and says to remint the credential. |
| 2026-10-19 | **Private tool results (§13.19), additive; accepted, not implemented or enabled.** Defines the consent anchor role, managed-child serving request, consent and revocation record families, canonical START frontier, fixed audiences, exact-instance binding and bounded inert result journal. Revocation depends on a separately reviewed complete leader snapshot and an established enforced clock-skew bound; absent prerequisites answer `unavailable`. Activation requires every owner's qualified part and a stock release. Public tool arguments and results remain withheld. `protocolVersion` is unchanged. |
| 2026-10-07 | **A role outside the token grammar is refused (§3), breaking.** A role was sanitized like every other routing token, so ` probe ` reached the `probe` queue and `pro.be` reached `pro_be` while the message kept the spelling sent, and an anycast to `*` was stored on a subject no role consumer matches. A client now refuses a role that is not one `[A-Za-z0-9_-]` token, both for the role it holds and for an anycast target, and refuses `*` as an anycast target. Existing `svc_<role>` durables keep their names, since they were always named from the sanitized token. |
| 2026-10-07 | **A refusal for a target with no current mapping says that nothing ran (§13.2), additive.** It stays `expired` and now carries `outcome: not-executed` and `details[].kind = ai.cotal.ep.target-unmapped`. A manager resolves targets against the agents it hosts, so in a space with several managers the class queue could hand a targeted `despawn` to a sibling, which refused it the same way it refuses a retired target, with no outcome. The caller could not tell "this agent is gone" from "this manager does not host it", and repaired neither. With the marker a class-rail caller re-resolves and re-issues within its split-repair bound, and a target retired everywhere still ends in the same `expired` refusal once that bound runs out. A caller that ignores the marker sees the old code. |
| 2026-10-04 | **Managed lifecycle handoff (§13.17), additive.** A managed agent already enrolled through §13.1 may run where the enrolling manager's filesystem is not visible. The manager releases one closed `cotal-managed-handoff/v1` document by value into that one child, carrying the issued owner, actor, lifecycle UID, sentinel, pinned exchange base, and the raw actor token, which the host never receives. The child's entry point removes the handoff file and its variable before it parses its arguments or does anything else, refuses a mismatched owner, actor, or lifecycle UID before any plane opens, never enrolls or mints, and uses the existing agent-bearer exchange unchanged. The manager refuses a spawn choice only its own host can honour before enrolling. Readiness stays presence-observed, a lost create acknowledgement stays held as uncertain and is never retried, a provider's answer that no resource exists is not an exit, and a close by the lifecycle-derived key is fenced against a create that could still land. A provider resource is bound to that key only by the provider's authenticated answer to its create, never by a derived identifier, a name or a listing. Retirement reuses prepare-retirement, then the known runtime handle's fenced close, then the terminal barrier, including after the manager is gone. A preservation cut that holds a handed-off lifecycle is refused, and a manager stop after a refused cut retires it. |
| 2026-10-04 | **Platform control authority (§13.1, §13.6, §13.9), additive.** A closed server-authored `platform-control` view, beside the unchanged human `manager-service` view, lets a host run one pooled control manager per assigned account. Its holder's owner is a host-derived `p_` platform owner token, disjoint from every `u_` owner. The host's fresh platform-control assignment authorizes it in place of a ledger `supervise` scope. One closed envelope carries the existing typed manager requests through an in-process door of the host's authority context, served on no listener. The unchanged registration proof, process epoch, and all-duty renewal renew and fence it. Its host-owned maintenance reaches only the assigned instance under its own gate. An account has one assignment and so one control instance, which keeps its instance id and lifecycle UID across restarts and enters a deployment only after the assignment's named predecessor manager has left through its own path, read and never written by the host. It refuses human tokens, takeover of another owner's instance, local or custodial runtime, generic signing, exchange issuance, and cross-owner descendants. The reference host is `startAuthService` in `@cotal-ai/auth`. |
| 2026-10-02 | **Plane liveness (§6.1), additive.** A credentialed peer can ask whether the manager or delivery plane has a bound responder, on `live.<plane>.<owner>.<actor>` with the reply under `<request>.reply.<nonce>`. The reply is `LivenessAnswer`: `plane`, a `ResponderState` verdict, and an optional opaque per-bind `instance` token that distinguishes responders without identifying them. Only the broker's no-responders answer grades `unbound`; every other failure to get a readable reply grades `unknown`. Agents gain the per-plane request and reply rows; the `delivery`, `supervisor` and remote-manager supervisor credentials gain their plane's serve filter and bounded reply grant. A responder binds again on every connection that replaces the one it bound on, and the manager is not `bound` while its service connection is closed or disconnected. |
| 2026-09-28 | **The `auth` endpoint becomes a conforming registered endpoint (Cotal #399), closing the two gaps the prior two rounds named.** The plane's boot registers `svc.auth.<instanceId>` through the standard `registerServiceInstance` path and publishes its `retire-lifecycle` contract artifacts to the content-addressed contract store, so the endpoint now serves the reserved `describe` and answers the v1 envelope (`ep.v1`) instead of the legacy `{op,args}`/`{ok,data,error}` body this document states are deleted; a legacy body is refused `unsupported-version` as envelope validation, never an ACL denial. The requester side moves from a hand-built subject to the generic client (`resolveService` + `invokeCommand`), still minted in `exact` mode target-pinned to one incarnation at mint time, and gains the baseline `describe` row plus a bounded contract-store direct-get row so it can resolve the endpoint's registered digests before it calls; a body target that disagrees with the exact subject triple is refused `target-mismatch`. Two new §13.9 rows record the registered instance and the requester's describe/store-read grants. |
| 2026-09-27 | **Id-less messages are not publish-deduplicated on the durable plane (§8).** The reference Plane-3 fan-out writer and membership-transfer frame publish carry no `Nats-Msg-Id` for a message whose `id` is `""`, so two distinct id-less posts on a durable channel both reach a member and a redelivery of one id-less post may surface twice; a message with a real id keeps its idempotent publish key unchanged. Classification: reference-binding behaviour, no wire-envelope or schema change, protocolVersion unchanged. |
| 2026-09-09 | **Issued authority and run admission (§13.15, §14.8).** A caller's request may ride a versioned rail (`ep.v1`) that pins the credential's issuer-accepted **generation** beside its triple; the issuer persists the generation's immutable permission ceiling as evidence before returning material, and a client learns its generation from an issuer-written accepted row. A hosted workflow run is admitted under the caller's resolved ceiling, recorded once per run in a dedicated store the driver cannot write, checked before every channel effect, and revoked by an independent marker; resume, takeover and reconcile continue under the original admission, a fork is a new admission, and a local run is admitted from operator evidence named on the command line. `run-start` on the legacy rail is refused by name. Three new per-space stores, two new one-shot profiles (`issuer`, `run-admitter`), and an admission read on the run mediator and operator profiles. **Breaking pre-1.0 authority change: minor.** |
| 2026-08-24 | **Remote user manager authority.** A closed server-authored `manager-service` view permits one registered user-auth participant to operate one opaque manager instance only when their live actor-ledger row carries the dedicated `supervise` scope. `supervise` is distinct from `spawn` and `admin`; public and managed-agent exchanges refuse the view, and plain user bearers remain unprivileged. The host, never the participant, issues public-nkey JWT material through a lifecycle- and instance-bound, typed, replay-safe `prepare → activate → renew` protocol. The family is confined to one derived owner, fixed server-selected manager actor, lifecycle UID, instance registration/contracts/status, gate, and credential rows; descendant provisioning is host-validated for the same owner only. Revocation and renewal deny new material and unsafe restarts fail-closed while retaining live agents only within their independently valid authority. **Breaking pre-1.0 authority change: minor.** |
| 2026-08-19 | **Receiver deduplication MUST NOT use the empty string as a key (§4), and id-less deliveries are individually addressable (§8).** Two distinct received messages MUST NOT be treated as one logical delivery solely because both carry `id: ""`; each remains independently deliverable, and copies that cannot be correlated by wire identity may surface more than once on an at-least-once path. The publisher's §5 obligation to supply a unique string id is unchanged; an absent or non-string id remains a malformed envelope, now enforced at each delivery pump (durable terminate, live drop, history and recall skip). §8 adds that the absence of a usable receiver dedup key does not relax acknowledgement ownership: a JetStream-consumed copy with `id: ""` that is surfaced or handled MUST be acknowledged independently, and the reference implementation realizes that through a per-delivery receive key (never wire identity, never dedup authority) at its drain and in-flight seams. Plane-3 durable fan-out still derives its publish msgID from `CotalMessage.id`, so distinct `id: ""` messages can be collapsed inside the broker's duplicate window on a durable channel before the receiver sees them; that path is its own tracked change and this revision's guarantee is scoped to the receiver. Classification: normative receive-side semantics, no wire-envelope or schema change, `protocolVersion` unchanged. |
| 2026-08-18 | **v0.5 binding revision: workflow runs (§14), additive.** A deployment MAY host durable workflow runs: programs in the Cotal workflow language, defined by the new normative reference [`spec/cotal-lang.md`](spec/cotal-lang.md) (language version `1`: the syntax table, values and the boundary rule, the library, the effect primitives with their hashed projections, the four concurrency scopes and the clock-decided `race`, the step key grammar, journal entry schema, input hash and request id, resume, migrate and fork), whose every effect is recorded in a per-run step journal on the new per-space `WFJ_<space>` stream (one subject per run, no age eviction, no Direct Get, every append fenced by the run subject's own sequence, replay-then-activate takeover with a fencing-token authorization tuple, an ordinal chain and a `journalHigh` anchor). Four core record kinds join §13.7: `run` (split; the resolved pin set on the spec half, holder/lease/`journalHigh` on the status half; driver-minted, never-reused ids), `answer` (atomic, content-derived id, keyed per answer because every presenter is the driver), `notice` (split; addressee keyed by a digest of the name; consumption as status), `migration` (split; content-derived id; application as a create-only status). Driver grants are per run and per takeover, with no wildcard form. `languageVersion` is pinned per run and moves independently of the wire version. No existing kind, subject, grant row or shipped datum changes. |
| 2026-08-16 | **A caller declares the incarnation it resolved against, and a responder that is not it refuses before any effect.** A class-addressed request is delivered to one member of a queue group, and the member that answers need not be the one the caller's `describe` resolved against. The caller could only detect that AFTERWARDS, from the reply subject, by which point the command had run: the split was observable but never preventable, and the reference client's recovery repeated the command. `bind` (§13.3) is the caller's declaration of `{ instanceId, epoch }`, checked by the responder against its own identity at the pre-effect seam, ahead of the governed gate and every handler. A mismatch is `failed-precondition` for a different instance and `expired` for another epoch of the same one, both carrying `details[].kind = ai.cotal.ep.bind-refused` and, per §13.3, `outcome: not-executed`. **ADDITIVE**: `bind` is MAY, a responder that does not implement the fence ignores it under §5 and executes, so the caller-side check remains the only protection in a skewed pair and `protocolVersion` stays 0.4. It confers nothing and narrows only, so it satisfies monotonic attenuation: a request carrying it reaches exactly the instances the subject already routes it to, and can only make one of them refuse. Absent on `describe` (the bootstrap that produces the bind) and on the scatter rail (which addresses every incarnation by construction); on the `inst` rail it MUST name the subject's instance and adds the epoch the subject grammar has no token for. Attribution still comes from the reply subject, never from this block: it is what the caller bound, not a claim about who answered. |
| 2026-08-16 | **A command declares whether repeating it is safe, a responder reports whether a refusal already executed, and the two are separated from idempotency by `id`.** Three gaps that only bite together. **(1) `effect` (§13.7).** Nothing in a resolved command distinguished a read from a mutation — every manager command declares `class: "ephemeral"`, and `traits` carries no repeat-safety — so a client deciding whether to retry had nothing to consult, and the reference client repeats a mutation on a split. Precisely: the automatic repeat belongs to the high-level helper, not to the primitive — `invokeCommand` raises the post-reply currency refusal and stops, and the `invokeService` wrapper around it catches exactly that code, re-resolves, and invokes a second time. Measured on a live broker under a forced instance split, counting at the handler rather than on the wire, the repeated command executes TWICE. `effect` is `read` or `write`, with `read` defined OPERATIONALLY — repeating it changes nothing the command is TRYING to change, and the only excluded difference is the incidental trace of having been called (request ids, spans, logs, metrics, timing) — because the intuitive definition, indistinguishable to every observer, is satisfiable by no real command and would make the field decorative. The state in question is not only the endpoint's own: a command whose intended effect lands elsewhere is still a `write`, and `evictPrincipal` fixes that boundary, since dropping live broker connections while leaving the endpoint's own records untouched is the point of calling it. **(2) `error.outcome` (§13.3).** A refusal code cannot say whether the effect happened: the same code is correct for a request that ran and one that never left. `outcome` is emitted by the RESPONDER, which is the only party that knows — `not-executed` when it refuses before the handler, `executed` when it refuses after, `unknown` when it cannot tell. It describes a reply and only a reply — a caller-side refusal is not an `EndpointReply` and carries no `outcome` field — but it does NOT follow that the caller knows nothing, and the first cut of this amendment wrongly collapsed four distinguishable local cases into `unknown`. A refusal raised BEFORE publication is `not-executed`: the request never left, and calling that `unknown` suppresses a retry that is provably safe even for a `write`. A refusal raised while HOLDING a reply — the §13.2 post-reply currency check is the case in this document — takes what it knows from that reply: `ok:true` means the handler ran, and an `ok:false` reply carries the responder's own `outcome`, which the caller adopts rather than overwrites. A **broker-attested no-responders answer** on the reserved sentinel is also `not-executed`: it is positive evidence that the subject had zero subscribers, trusted only on that sentinel because the same status on an ordinary reply subject is a responder's own claim. Only "no reply observed at all" (deadline, transport failure after publication) is `unknown`. And **a reply proves the request was HANDLED, never that it was EXECUTED** — the version, class, target, sender, authz, contract, and guard checks all publish `ok:false` having executed nothing. It is also not a goal's terminal state (§13.6 owns that) and must not be used as one. **(3) Repeat versus resubmission (§13.8).** `effect` and "idempotent by `id`" are different axes and were unreconciled. They are now separated by CONVERGENCE rather than by token: a **resubmission** is a re-send the responder converges onto the decision it already recorded, a **repeat** is one it accepts as new work, and `effect` governs repeats whatever `id` they carry. Defining the split by the token instead left a hole — a post-horizon re-send under a reused `id` is accepted as new work, so it executes, while formally escaping a prohibition written as "under a fresh `id`". Reusing the token is how a caller ASKS for convergence; it is not the answer. Within the horizon `id` is what convergence is keyed on — and `id` is the whole key on the ephemeral rail but only ONE of the effect-defining dimensions the journal fingerprint binds — endpoint, command, `id`, `goalId`, `class`, args, both contract digests, the authorization mode, the target, `auth`, and the caller — where same id + different args is neither dedup nor a fresh call but a loud `conflict`. **Both rails are bounded by a horizon**, realized by decision-fact and result retention rather than by a clock, and outside it neither rule applies: the `id` carries no history, a re-send under it is a fresh call that WILL execute, and the same `id` with different args is no longer a `conflict`. A finite horizon is what keeps the decision store finite, so this is a fact callers must hold rather than a hole to close — and because a repeat is defined by acceptance rather than by token, a post-horizon same-`id` re-send of a `write` is exactly what §13.7 forbids a client to make automatically. A command idempotent by `id` is therefore NOT thereby `read`: safe to resubmit is not safe to repeat — and the dangerous reading is a reasonable one, since an operator who retries after a timeout mints a fresh `id` because the old request is gone. **NON-ADDITIVE, and versioned as such:** a client that ignored `effect` would keep performing exactly the retry the field exists to stop, so it rides `protocol.v` — the marker that ALREADY EXISTS on the service record spec and the describe descriptor, never a new field on the cluster document, which has no `protocol` and where §7 would drop it unread by exactly the clients this must stop. An instance whose clusters declare `effect` registers and describes at `v:2`; `v:1` descriptors stay valid, carry no `effect`, and every command served under one reads as `write`. The caller-side refusal of a `protocol.v` it does not implement is a requirement this cut CREATES, not one already met: today `describe`'s pinned output schema fixes `descriptor.protocol.v` to the constant `1`, so an unamended responder cannot publish a `v:2` descriptor at all, and the registry reader refuses a service record that is not `v:1` — but the resolving caller validates neither, and the shape it reads does not carry `protocol`. The responder-side fence is what protects old clients today, and only until this cut widens that constant. **Release order was the wrong instrument and is withdrawn**: a same-release ordering rule has no observable runtime meaning, since a release is not a deployment and an already-running v1 caller is unchanged by whatever a new artifact contains. **The cutover rule is §11's, and §13.7 does not state one.** Moving to `protocol.v: 2` IS a non-additive discovery change, so the §11 rule for one (previous row, landed first) is the sole authority on how it rolls out. §13.7 carries only what is specific to `2`: a caller that resolves a descriptor whose `protocol.v` it does not implement MUST fail the resolve (`unsupported-version`) and MUST NOT invoke against it — a descriptor it cannot read is no descriptor, and reading it as `v:1` reinstates the repeat — and implementing that refusal is what makes a caller count as having ADOPTED the section for §11's condition. Two intermediate drafts had to be withdrawn to reach that: one sited the cutover in §13.7 as a same-release ordering clause, which has no observable runtime meaning because a release is not a deployment; the next stated the cutover in BOTH sections, which is a single-source-of-truth defect, since two normative statements of one rule agree until either is edited and then silently become two conformance rules. The reason it cannot be sited here is the durable part: the condition is a property of the whole deployment, and a responder cannot evaluate it — no in-band negotiation, no caller version on the wire — so a rule stated here would bind the one party unable to check it. |
| 2026-08-16 | **A non-additive discovery change is an out-of-band deployment cutover and rolls out CALLER-FIRST (§11).** The preceding §11 rule says v0 has no in-band capability negotiation and that deployments agree out of band; this says what that obliges when a discovery change CANNOT be ignored safely — where an unamended client that drops the new field per §7 would then behave in the very way the change exists to prevent, so no default value repairs the direction that matters. The obligation rests on the DEPLOYMENT, because neither participant can discharge it: a responder cannot tell an amended caller from an unamended one, since no request carries a caller version and `describe`'s answer is read by the caller without a version check. So every caller adopts the new rules BEFORE any responder registers or describes at the new version, and the two halves SHOULD ship in SEPARATE releases — **a release is not a deployment**, and an already-running caller is unchanged by whatever a new artifact contains, so the order of two source edits proves nothing about the processes on the wire. `protocol.v` on the registered service record is the observable marker: "has any responder cut over" is a checkable registry property, while "has every caller adopted" is the out-of-band agreement §11 already requires. **The residual is stated rather than engineered around**: an early cutover exposes unamended callers to exactly what the new version prevents, and within v0 nothing in band detects it — closing that needs negotiation v0 does not have, and the v1 marker owns it. Prose only: no schema, no wire field, no code. |
| 2026-08-14 | **The auth-admin rail moves off the retired `ctl` surface onto the endpoint SUBJECTS (a subject-plane migration, NOT yet a conforming endpoint - see the residual below), and its authz description is corrected to what ships.** TWO defects on the same §13.9 rows, fixed together. **(1) The rail.** The rows served the auth plane's generic "retire a lifecycle" operation on `ctl.auth-admin.<owner>.<actor>` — a rail §13.11 retires in full and states MUST NOT be handled. New normative rows written onto a deleted rail are defects, not exceptions to it, so they are rewritten onto the v0.4 endpoint surface rather than given scoping language: `ep.one.auth.retire-lifecycle.handle.<tO>.<tA>.<tUid>.<cO>.<cA>.<cUid>.<nonce>`, served queue-qualified on the class rail, with the reply DERIVED from the parsed request (the bound-reply rule becomes structural — no caller- or payload-supplied reply target can arrive) and the request/reply planes disjoint, so the listener credential cannot express a request subject and the self-forge closes by grammar. The requester credential now pins its caller TRIPLE and exactly ONE target incarnation, so a leaked requester cannot be re-aimed. §13.11 is unchanged and gains no carve-out. **(2) The authz sentence.** These rows described serve-time authz as a space-manager-LEASE holder check; the implementation replaced that with the serve-issuance-gate check on 2026-07-22 without a spec change, so the normative text had been false since. It now describes what ships — a fresh leader-served read of `epgate.<serveEndpoint>.<serveInstanceId>` requiring presence, the declared epoch, and THE PRINCIPAL CROSS-CHECK (`row.principal` must equal the subject-derived caller principal), the last being new here: the two-token `ctl` subject could not express the caller beyond an alias, so the rail had accepted ANY registered instance's gate. The binding is stated as ALIAS-LEVEL, not incarnation-level: the gate is keyed by the persisted `instanceId` and its row carries no lifecycle uid, so a same-principal predecessor presenting the current epoch still passes; binding the publishing incarnation needs a gate-row schema change and is not attempted here. **NAMED RESIDUAL (Cotal #399) - THE RAIL IS NOT A CONFORMING ENDPOINT: it carries the endpoint SUBJECTS only. It still exchanges the pre-v0.4 `{op,args}` / `{ok,data,error}` bodies this document states are DELETED, registers no `svc.<endpoint>.<instanceId>` service record, does not serve the reserved `describe`, and has no contract/cluster artifact - so a GENERIC endpoint client can neither discover nor invoke this command. The exploitable half is closed in this change - the request carries a caller-chosen `id`, the responder echoes it on every reply, and the caller refuses any reply that does not echo, so a wrong-id `ok:true` cannot clear a retirement hold - but the versioned typed envelope, contract digests, `class`, deadline/`replyExpected` semantics, structured errors, service registration and `describe` are a separate cut tracked at #399, whose acceptance test is that a GENERIC client can discover and invoke the command. Recorded here rather than left implicit: serving a deleted envelope on the new rail is the same class of defect as serving on a deleted subject.** |
| 2026-07-19 | **v0.4 amendment continuation: retirement cleaner inventory is discovery-only.** The terminal retirement barrier no longer accepts a caller-supplied `(endpoint, pools)` hint: the per-op cleaner and settlement-executor pool set is now DISCOVERY-ONLY, exactly the retiring lifecycle's accepted `oblig.<uid>.>` pool routes discovered from the just-drained obligation set. This SUPERSEDES the round-11 optional-hint clause (the 2026-07-15 row): the hint was a TRUSTED ADDITIVE AUTHORITY input that would mint a bounded per-op credential for a pool with no backing obligation, and the despawn rail never exercised it (always an empty hint), so it was grant-widening surface with no production caller. Every grant now scopes to exactly the pools the target holds accepted work on, and the §13.9 residuals cover only those discovered pools. The intent's `endpoints` field is removed from the closed operation-intent schema; a pre-change durable intent that still carries it fails the closed-schema check on resume (the v0.4 hard-cut window, where a clean broker holds none). |
| 2026-07-16 | **v0.4 amendment continuation: connect-arm deny-new (production activation R1).** Every bearer carries its incarnation's root credential id (`act.credentialId`); the exchange mints the root credential RELEASE-LAST (active `cred.` row durable, gate finalize, lifecycle-head current-root CAS, bearer bytes last) and the connect authority requires the LIVE row (leader-served from the shape-proved primary auth store, re-proved on every rebind) plus root head equality, so revoking the row denies the next connect and a superseded or crash-orphaned root issuance never authenticates. The root credential is **incarnation-wide** (ratified): one row per incarnation, re-stamped (the same id) every exchange for its 90d life, never a fresh id per exchange, so one revoke denies every bearer of the incarnation, and a crash after the head CAS re-exports the same id by design (nothing unobserved to revoke; the only pre-release crash window is a durable unstamped row, denied by head equality). The authority store shape proof binds the stream to the actual KV bucket (exactly the one `$KV.<bucket>.>` subject + durable file storage, in addition to the primary/un-mirrored/non-evicting/`allow_direct` flags) at every bind and at boot ensure. Claimless bearers, revoked/expired/absent rows, and an unreadable authority store deny outright (no file-only fallback; a failed reader-credential renewal downs the reader immediately and denies). The head's current-root stamp moves only ABSENT to value: root rotation without the full family-revoke barrier is refused structurally. Named R1 residuals: a same-alias re-grant while the predecessor incarnation is live refuses the exchange (production issuance runs no takeover barrier yet), and the auth service's reader/mint-writer are seed-signed infra credentials (revoked by service stop or signing-seed rotation) pending the ledgered infra-mint family. |
| 2026-07-16 | **v0.4 amendment continuation: retirement settlement authority split.** A seventh round (an independent cold read on the landed barrier plus the panel's authority ruling) split terminal pool cleanup across two profiles: the bounded cleaner keeps ONLY bind-scoped fetch, leader-served EPF terminal-observe reads, and ACK (its former own-pool `wrk` terminal-forge residual is REMOVED with the grant; its remaining residuals are terminal-free ACK suppression and the space-wide read exposure), while the op-bounded retirement settlement executor (a new §13.9 row) owns the intent-closed lease-record CAS and the lease-derived `wrk` terminal publish, carrying the relocated, intent-confined forge residual. Settlement is lease-fenced: an already-settled lease (a crashed owner's `committed`) dominates and is never overwritten. Effects-route completion is a new CLOSED `eff` fact (subject-bound caller and id; `fingerprint` and `sourceSeq` bound to the accepted decision), an action's completion requires the parsed `goal….result` fingerprint match, and subject presence never proves quiescence. The mediator's obligation-row residual is stated honestly (an operation/header-blind KV publish: valid-terminal overwrite or DEL/PURGE markers, refused loud by readers; the records stream denies stream-API message-delete/purge), and the caller-selected-reply confused-deputy injection residual is named for every raw `MSG.GET`/`MSG.NEXT` profile. |
| 2026-07-15 | **v0.4 amendment (folds into the in-flight §13 revision below): lifecycle and admission fences.** Three-state lifecycle head (`active \| retiring \| retired`; currency only at `active`; `mappingRevision` = the head key's store revision), space-global never-deleted UID reservation (`uid.<lifecycleUid>`), per-kind issuance-gate operation intents and their allowed-transition sets, the locked terminal barrier order (obligation drain to quiescence before the exact-pool cleaner, both before frontiers), the §13.8 authority-head reservation/drain protocol (create-fence + proof-gated admission + per-class decision coordinates + writer≠target reclamation), the endpoint-wide admission-policy coordinate (the governance head + `policyRevision`) with drain-gated policy enforcement, the `ep` sentinel for untargeted admissions, and bind-time store shape proofs (§13.12). Refined per the re-verify round: the govern head's NORMATIVE policy selector `{ enforcedPolicyKey, enforcedPolicyRevision, pendingPolicy… }` with a stage/drain/promote mutation order (so the enforced policy is machine-selectable during the drain window), the `self`-class obligation's complete commit intent `{ commitKey, commitBaseRevision, commitValue, commitDigest }` (the pinned BYTES, not just a digest) with deterministic `accepted → terminal` recovery and full-intent create-join (an accepted-but-uncommitted row never blocks quiescence), the retirement barrier's cleaner-credential revoke + verified-eviction BEFORE any frontier records, the LIMITS-retention bind-time proof (a non-Limits authority store deletes rows on consumer ack), and the runtime gate parse rejecting impossible `retired`-under-takeover/registration state. A second re-verify round added: the head's `lastTakeoverOpId` (the epoch advance stamps the completing op, so a losing concurrent takeover never claims the winner's completion), the immutable revision-addressed admission-policy key (a mutable per-instance slot loses the old revision under history 1 during the drain), the `epgate.principal` and the rule that a ledger row's `holderPrincipal` is ALWAYS a CONNZ-attributable principal (the endpoint NAME forms the `epcred.` key in a separate field, never the eviction target), and the lifecycle barrier's session-pair teardown (a takeover revoking a `session.`-derived credential terminalizes the session and revokes the paired serving row). A third round (a convergent panel + independent cold read) added: the normative immutable `policy` record kind `policy.<endpoint>.<digest-hex>` (self-certifying content-addressed key; the govern selector names exactly this kind, replacing the per-deployment "versioned key" allowance), the CLOSED `commitValue` union (`{ enc: "b64u", bytes }` exact base64url value bytes, or `{ enc: "ref", key }` naming an immutable records key; `commitDigest` = `sha256:<hex>` over the raw value bytes), proof-issuance PAUSE for policy-admitted decisions while a `pendingPolicy…` is staged (which makes the policy drain converge and the after-final-enumeration no-admit rule hold for policy movement), the serving-principal JOIN into the lifecycle barrier's verified-eviction set (a session-pair teardown returns the paired serving row's holder principal and the barrier evicts it before the epoch CAS), and the torn-coordinate takeover guard (the intent capture re-proves head coherence, and the freeze CAS is preceded by a head-currency read, so a stale intent never freezes the winner's reopened gate). A fourth round (a convergent re-verify + independent cold read) added: the drain-window admission pause is now a NORMATIVE step of the §13.8 admission algorithm (the mediator's create-fence AND post-create recheck leader-read the govern head and refuse a policy-admitted decision while a `pendingPolicyKey` is staged, which also bounds the never-deleted `oblig` set during a long drain), the §13.9 matrix records the mediator's govern-head and policy-version read authority, the `policy` kind's immutability is stated honestly as a trusted-writer create-only-CAS invariant backed by read-time self-certification rather than a broker-level update/delete subtraction (KV operations share one subject), and the takeover barrier's crash-boundary recovery COMPLETES containment (revoke + reconcile + verified-evict every family holder) BEFORE it aborts a stale/torn freeze, so a crash after a partial revoke never leaves a revoked credential's connection live. A fifth round (panel + independent cold read on the B2 mediator) refined: `commitDigest` is the RFC-8785 canonical content digest of the committed value, `sha256:<hex>` (not a raw-bytes digest, so it is insensitive to a non-canonical storage stringify), and `commitValue`'s `b64u`/`ref` forms both resolve that same value; the policy publication is content-addressed by the same canonical digest (property-order-insensitive). The session expiry sweep now enumerates a marker-preserving stream read rather than the bucket's `keys()` (which filters DEL/PURGE), so a tombstoned session key is reported as corruption, not silently skipped. The terminal barrier's frontier record is pinned as the `frontier.<lifecycleUid>` kind (§13.7: create-only, never deleted, one key per retired lifecycle, recorded once under its own operation's `opId` before the gate/head terminals), and the exact-pool cleaner's `retired` disposition is a first-class `wrk` terminal fact carrying its operation and retiring-target binding. A sixth round (the D14 confinement review) pinned the two mediated-profile grant shapes: the admission mediator's enumeration consumer carries a deterministic (endpoint, connection)-bound name with name-literal CREATE/INFO/MSG.NEXT/DELETE rows (closing the name-wildcard cross-consumer reach; the own-name delete is what keeps the fixed name reusable across filters), both profiles' reply inboxes are connection-scoped (`_INBOX_<connId>.>`, never the account-wide default), and both payload-blind write residuals are named with equal explicitness: the mediator's own-endpoint acceptance-forge and the cleaner's own-pool `wrk` terminal-forge (work suppression or mis-settlement), each confined to its subject-expressible scope. A seventh round (the control-surface sealed-scanner seal) moved the dynamic-enumeration `CONSUMER.CREATE` off every standing/runtime credential (the takeover/retirement/handle-revocation barrier and the session sweep on `cotal_auth_<space>`, and the admission mediator plus the retirement obligation-drain on `cotal_records_<space>`) into dedicated SEALED scanners the trusted process opens for itself and NEVER hands out, because a consumer-create request BODY is not subject-ACL confinable (an extended name+filter grant still admits a `durable_name` + push `deliver_subject` exporter of every current/future row that survives connection close and revocation, nats-server#8274, reproduced live); each scanner is pinned to one literal consumer name under a forced pull/`LastPerSubject`/ephemeral/memory config, bind-verified before use and unconditionally deleted after, its CREATE filter confined to its subtree, space-bonded so a hand-assembled or foreign-space scanner never enumerates, and fence-free by construction (a `LastPerSubject` read carries no upper cutoff, so a same-subject overwrite during the scan is SEEN, not dropped). Its re-verify round hardened the seal from asserted to enforced: the scanner capability handle is immutable once branded (a swapped scan op throws rather than surviving the injection assert; that mutation vector was reachable only from inside the trusted process, the signing-seed residual class, never externally), every scan over a space's literal consumer name serializes process-wide (a second scanner instance can never interleave with a live scan and return a partial enumeration; cross-process duplication remains excluded by the one-authority-plane-per-space composition), every delivered subject is revalidated against the exact requested filter (an out-of-filter delivery from a foreign re-resolution of the literal name is refused loud; a foreign SAME-OR-NARROWER filter remains covered by the one-plane composition, not by this check), the two scanner profiles are explicit §13.9 matrix rows whose grant builders the mechanical matrix audit pins as the SOLE dynamic-enumeration `CONSUMER.CREATE` holders on the two authority streams (the provisioner's pre-created full-tail reader durables remain the one other records-stream consumer authority, and the audit pins that complete surface too), and the admission-mediator coordinate stays package-internal until a composition owns the one-records-scanner-per-space injection. An eighth round (the control-surface piece-2/4 wiring) landed: the record-reader provisioning seam is an ALLOWLIST over one canonical authority-def collection (a reader durable's kind must be a registered caller-readable record kind, so every authority-control kind and every unregistered kind refuse, and a dual-token kind whose atomic head is authority admits only a filter strictly deeper than the head, never one that can match or is shallower than the head key); that classification is runtime-frozen and the seam consults a private module-load snapshot, so a post-import mutation cannot remove the guard (the same integrity discipline is applied to every exported security-relevant collection: the baseline grant vocabularies, the credential-lifetime matrix, the session terminal states, the schema profile, and the broker floor are all frozen, and the minting-path consumers read private snapshots). The retirement barrier's cleaner authority is SPLIT into two per-operation credentials: a zero-write cleaner (its residual is terminal-free ACK suppression) and a settlement executor that alone holds the lease-record CAS and the lease-derived `wrk` terminal publish on the intent's exact pools plus the leader-served EPF and records fencing reads its own code path performs (NO EPW read: the settlement path settles or expires through the lease key before any EPW live-entry probe, so that read is unreachable and ungranted); the two are distinct CONNZ principals fenced independently before any frontier records, and the barrier runs settlement on the executor's own connection rather than its standing one. The retirement barrier is the `frontier.<lifecycleUid>` writer (the exact-arity `frontier.*` grant row), and the auth service's boot crash-resume finishes an owed retirement through the assembled deps (a per-endpoint short-lived drain client over the reviewed admission-mediator profile sharing the plane's sealed records scanner, and the per-op cleaner/executor split), fail-closed and loud like the takeover resume. Its re-verify round closed three composition gaps: the barrier now grants `STREAM.INFO` for exactly the CLOSED retirement-frontier stream set (the per-space lifecycle-data streams EPF/EPW/EPE/records, one source feeding both the intent validation and the grant, so a frontier read is never denied on a real broker nor a caller-selected arbitrary stream), the settlement executor drops the unreachable EPW live-entry read (the settlement path settles or expires through the lease key before any EPW probe, so that grant was dead), and the assembled drain completes every settleable obligation but fails CLOSED with an operator-legible frozen-not-lost message on accepted work that needs a confined commit-applier/route-reconciler authority (a scoped boundary whose full mechanics are a separate reviewed slice, never a broad records-write grant bolted onto the drain). A ninth round (the cross-process plane-ownership seal, §13.13) closed the last composition assumption the sealed scanners leaned on: at most one authority plane per space now holds them by a broker-visible claim, one exact never-deleted auth-KV `plane` row binding the two non-reconnecting scanner connections' broker identities, taken by create/revision-CAS with the candidates INERT until the win (no scan capability exists before it); a stale `held` row is reclaimed on LIVENESS ALONE (both claimed tuples conclusively absent under a COMPLETE connection sweep, adjudicated by the delivery daemon's closed read-only oracle over the delivery-admin rail; the auth process holds no `$SYS`), with no TTL, no heartbeat, and no sealed-scan-progress bit (a mid-scan crash reclaims; a paused-but-live plane keeps its connections and its ownership); the winner re-validates the claim before AND after every sealed scan (refuse or discard), an owned scanner disconnect fences the plane (invalidate exposure, close the sibling, never a transparent reconnect into a successor's consumer), clean close releases only after the scan clients are down, the three operator refusal faces carry distinct copy (live peer / inconclusive-fail-safe / mid-life fenced stop), and the launcher adds an exclusive-create pidfile belt. Its re-verify round hardened the reclaim and the fence: a `gone` verdict is valid only under the single-nats-server-process boundary, proven per observation from the responding server's own topology declaration in the `$SYS` reply envelope (any cluster self-report, multi-server observation, or missing declaration reads `unknown`; leafnode/gateway-extended accounts and backup-restore-onto-a-fresh-broker are named residuals; multi-server needs an incarnation/roster authority) — never inferred from which servers replied, which could neither be enforced by reply-counting (a partition shows one responder) nor flipped to require-the-claimed-server's-reply (a restarted server can never reply, the permanent-wedge horn); claim re-validation covers the two pinned scanner tuples (a tuple-only row rewrite is a lost claim); a scanner-death fence is FATAL to the whole authority plane (every authority operation refuses and the service exits loud, never a healthy-looking half-dead plane); the plane credentials' non-expiring boundary is normative (exactly the two non-reconnecting plane connections; every other authority credential keeps short-expiry + renewal); the claim row, connection tuple, oracle-query, and oracle-result schemas are closed exactly (unknown fields refuse, at every level); only successful well-formed CONNZ pages count toward a reclaim sweep (an API error, malformed envelope, non-string cluster declaration, id mismatch, or incomplete page poisons the observation); every sweep's reply inbox carries a per-call nonce (concurrent sweeps cannot cross-complete); the fenced plane's refusals are audience-split (a retryable unavailability to connecting agents, the state-3 restart copy to the operator's log and exit line); and the pidfile belt publishes atomically pre-populated (temp inode + no-overwrite `link(2)`; an empty slot is unpublishable and a pre-protocol one reclaims exactly once). A tenth round (the confined drain repairers) closed the retirement drain's accepted-work boundary functionally: the fail-closed applyCommit/reconcile interim is replaced by two per-op, per-repair principals — the COMMIT APPLIER (`local.epapl_<opId-hash>`, one exact records-KV publish row, minted only for a key inside the CLOSED self-commit class derived from the canonical frozen kind registry + the commit-path writer metadata, so a forged accepted-self row can never name an authority coordinate into a grant) and the POOL-ROUTE RECONCILER (`local.eprec_<opId-hash>`, one exact EPW item create-publish row, executing only a MEDIATOR-DERIVED closed repair command: the mediator reads and row-binds the durable acceptance decision itself and derives the exact subject + the §13.6 canonical acceptance item bytes, now a normative derivation so first enqueues and crash repairs are byte-identical) — each minted per repair, executed, closed, with the CAS-header and payload-blind residuals named per profile; an accepted self-commit now re-applies (or classifies landed/superseded) and an accepted pool route re-materializes, so a retirement with covered accepted work COMPLETES on resume, and an accepted EFFECTS route with no completion marker terminalizes through the RETIREMENT-CANCEL terminal (§13.8 option (i)): the effects completion fact becomes a closed two-member union (ran, or `cancelled: { opId, target }` — the same identity spine, never a forged success, written only for the retiring target's own acceptances), an action's goal union already carries the first-class `cancelled` state (the retirement attribution rides its digest-bound payload), the cancel publishes CREATE-ONLY on the SAME completion subject so first-terminal-wins is structural in both directions, and a third per-op principal (`local.epcan_<opId-hash>`, one exact completion-subject create row) executes the mediator-derived repair — so a retirement with in-flight accepted effects work now COMPLETES on resume with a reader-legible cancelled terminal instead of freezing. An eleventh round (the despawn→retirement trigger, the P1 closure) reserved the `auth-admin` control service (SPEC 13.2): the AUTH plane serves the GENERIC "retire a lifecycle" operation on the `ctl` grammar's subject-attributed rail (the delivery-admin discipline: broker-ACL caller attribution, bound replies, an unbound reply target dropped before processing), authorized at SERVE TIME by the fresh space-manager-lease holder check (one leader-served read of the manager bucket's single lease key; holder == the subject-attributed requester principal; DEL/PURGE markers and TTL-expunged rows read absent and refuse fail-closed — never mint-time trust, closing the post-lease-loss window), answering the four-outcome idempotence table in operator vocabulary with every refusal a stated COMPLETE no-op; the space manager triggers it per despawn through an ephemeral request-and-reply-only `retirement-requester` credential with a STABLE per-lifecycle opId (retries, same-name-spawn nudges, and boot resumes converge on one operation), holds the despawned name RESERVED-pending-retirement until the terminal (a same-name spawn refuses legibly and re-drives the request; the in-memory reservation's restart residual is named — the durable truth is the lifecycle head itself), and the retirement executes through the plane's own reviewed deps over its ONE sealed records scanner. The barrier's terminal cleaner/executor pool set is the operation's EFFECTIVE INVENTORY: the target's accepted `oblig.<uid>.>` pool routes discovered from the just-drained obligation set UNIONED with the intent's OPTIONAL trusted hint (the despawn rail passes none), superseding the round-8 "intent's exact pools" enumeration so an empty-hint despawn still settles every accepted pool item before the frontier; the durable-intent hint is a TRUSTED ADDITIVE AUTHORITY input (a hinted pool with no accepted obligation still receives a bounded per-op credential), and the compromised cleaner/executor residuals scope to that whole effective inventory, including any hint-only pool. |
| 2026-07-10 | **v0.4 binding revision: endpoint control surface (§13).** One standardized typed surface for every endpoint (manager, delivery, wrapped third-party servers): class/instance/scatter rails with per-command broker enforcement and an authorization-mode gradient, lifecycle identity (recyclable alias + never-reused lifecycle UID + fenced process epoch, §13.1, §2/§6/§8 extensions), versioned envelope with structured errors and signed slots, three delivery contracts (ephemeral, split-key records, untrusted submissions → mediated canonical facts), verbs call/cast/watch/claim/scatter (claim owner-mediated: workers hold no pool grant), composites (action, checkpoint, guard, capability handle with redemption-pinned `handle`-mode targets, session, virtual endpoints), content-addressed cluster contracts + governed traits + describe, the ownership matrix (incl. exact reader/consumer/ack rows and pinned consumer-name grammars), takeover/retirement revoke-and-evict barriers over the full ledgered credential family (credential ledger, §13.1), mediated timer arming (request/armed/fire split with a scheduler-origin fire check), poison quarantine facts, an epoch-pinned record-write ingress plane (`epr`), a single-message digest-subject contract store (`epc`), pre-created pull-only reader consumers (no dynamic reader creates: a create's delivery target is body-set and unconfined), an alias CAS head for lifecycle activation, and receipts and trust anchors. **Hard cut:** deletes the v0 `ctl` rail, `ControlRequest`/`ControlReply`, the `self`/`manager`/`admin`/`delivery-admin` tiers, and the reserved `control.<instance>` subject. `protocolVersion` targets `0.4` at migration completion; `1.0` stays reserved as a later stability declaration. |
| 2026-07-07 | Documentation revision, no wire change: layered authority statement (schema authoritative for shapes, prose for semantics), document-snapshot policy and this change log (§11), reciprocal links to the informative docs. |
| 2026-07-03 | **v0.3 binding revision: owner+actor identity.** The wire identity becomes the two-token principal `(owner, actor)`: subjects carry the sender as `<owner>.<actor>`, and grants, durables, presence, and `from.id` re-key onto the pair (§2, §3, §6, §8, §9). The connection nkey remains only the transport credential (the per-connection reply inbox). Adds the per-user-auth authorization grammar and the owner-token format (§2, §9). Supersedes the single-id grammar. |
| 2026-06-21 | **v0.3 binding revision: channel live delivery.** Channel live delivery moves from the mediated per-instance live-tail durable to native `sub.allow`-bounded core subscriptions, with an explicit per-channel `live`/`durable` delivery class and the per-member durable backstop (§4, §7, §8); membership moves to a privileged-written registry (§7). Supersedes the v0.2 single-durable live-tail. |
| earlier | v0.2 and before predate change control: the v0.2 contract (single mediated live-tail durable binding) is superseded by v0.3 and kept only in history. |
