# A channel permission request for a running agent

## What a person sees today and what they asked for

A running agent tries to join a channel to read it, or tries to post to it, and Cotal refuses
because its connection lacks that right. Today the remedy is to arrange a new, narrowly scoped
authorized connection. For a managed agent, that means going through its managed launch path.

The request is to let the running agent ask for the missing right from inside its session. If
an authorized owner or admin approves, the agent should keep its session and continue its work.
It should be able to ask for post alone when it can already read the channel.

## What Stock does today and why

Stock, the reference implementation, keeps the channels an agent has joined separate from its
read and post access lists (`allowSubscribe` and `allowPublish`; `SPEC.md:1190-1199`). The connector
checks read on join and post on send. These refusals end the attempted action.

An actor name can be reused; the lifecycle UID identifies one incarnation (`SPEC.md:1785-1802`).
When an operator replaces an interactive grant, Stock retires the predecessor lifecycle so that
existing credentials cannot carry over to the new grant. Even a re-grant with the same fields
rotates the lifecycle. The interactive command cannot replace a managed agent's grant
(`docs/cli-auth-reference.mdx:431-452`).

There is no channel permission request path in the connector or auth service today. `/exchange`
issues a credential under an existing grant (`docs/auth-api.mdx:337-343`). The former remote
harness prompt feature was withdrawn; harness prompts are still answered in the harness (`SPEC.md:9422`).

## The proposal

An approved permission applies only to the requesting session. Credentials issued before activation must retain their original limits, including after reconnect.

1. **Ask for one channel.** The connector would name one concrete channel, select the missing read
   or post action (or both), and give a short plain-text reason. Requesting is not granting.
   Read and post are separate rights. The proposal allows no wildcards or automatic submission
   from a refusal. The proposed first cut supports one active increment per managed user-auth
   session and requires the requester to be bound to that session at launch.

2. **Show the change and decide.** Stock would compute before and after for the requested channel
   and actions only. The reviewer would never see a person's full access list. For a post-only
   request, the preview shows only how post would change on that channel. An authorized owner or
   admin would approve or deny the request as a whole. Denial, expiry and retrying an already
   recorded decision add nothing. A changed review or grant requires a new request. An unused
   approval would stay inactive until the bound requester activates it, and would expire if unused.

3. **Choose to reconnect.** The proposed first usable path is **transport reconnect, same logical session**,
   with no new sign-in. The bound requester would explicitly accept a transport gap.
   This path would keep the agent process, identity, durable inbox, existing joins and pending
   work where preservation can be proved. Live-only traffic can be missed during the gap. A
   transport reconnect is not an uninterrupted connection.

4. **Prove isolation before first use.** Before activating the new right, Auth and delivery must establish that previous connections and pending deliveries cannot receive anything newly authorized. Disconnecting a socket is not sufficient proof. If isolation cannot be confirmed, the request remains inactive.

5. **Release only the approved right.** Stock would recheck current authority and expiry before
   activation. The bound session would gain only the approved actions, within current limits.
   The increment would not change the base grant, pass to other sessions or confer delegation.
   Once active, the agent could retry the join or post. Report any outage or unrecoverable work.

6. **Revoke only the increment.** Stock would stop access that depends on the increment and
   preserve base and independently granted rights, their messages and unrelated work. Removal
   would be reported as complete only once confirmed. It cannot recall material already delivered
   legitimately.

## What this would add to the public surface

The names, interfaces and defaults below are proposed. Each item is a yes-or-no decision.

1. **Specification.** Approve changes to `SPEC.md` §8 for delivery, §§9 and 10 for authorization
   and connection behavior, §§13.1 and 13.9 for lifecycle and authority, and Appendix B for profile
   ACLs? These cover request, decision, proof of session, activation, revocation and failure.
   Keep the harness prompt withdrawal in place.
2. **HTTP.** Approve `POST /grant-increment`, to be documented in `docs/auth-api.mdx`, with the
   proposed operations `challenge`, `request`, `review`, `decide`, `status`, `activate`,
   `reconnect`, `connect-ticket` and `revoke`? The requester would prove that it is the bound
   session. The mechanism is proposed.
3. **Connector.** Approve `cotal_request_grant_increment(channel, actions, reason)`, returning an
   opaque request ID, and optional `grantIncrementRequestId` on `cotal_reconnect` to start or
   resume the proposed reconnect? Join and send refusals could point to the request tool.
4. **Configuration.** Approve the proposed boolean auth service setting `grantIncrements`, off
   when absent?
5. **Launch binding.** Approve binding the requesting session to its original grant at launch?
   The binding interface is proposed.
6. **Private records.** Approve the proposed recordkeeping rules? Auth keeps request, decision, activation and revocation records. Reasons have separate restricted access. No credential material is recorded.
7. **First supported cut.** Approve the proposed explicit transport reconnect if it keeps the
   logical session, durable inbox and provably retained work, with the transport gap disclosed?

## What an approval screen needs from this

1. The proposed `review` operation would return the requester's permanent ID and display label,
   space, requested channel, separate read and post flags, reason, requested-at and expires-at
   timestamps, and one state: pending, approved, active, denied, expired or revoked. Before and
   after would cover only the requested channel and actions. Show a status and reason only when
   safe to disclose to that caller.
2. **Proposed:** use the existing approval exchange or a new one to establish which credential
   `review` and `decide` would accept from a signed-in browser session through a hosting service.
   The hosting service would relay review and decision calls. It would never make the decision.
3. The screen needs to learn of a new pending request without polling. The mechanism is **proposed**.
4. The proposed `decide` operation would return the auth service's own recheck result and, on
   refusal, a refusal reason that is safe to show. The screen would never show a raw Auth error.

## Policy answers already given

These are requirements for the proposal. They do not describe an implemented feature.

1. **Authority.** At decision and again at activation, the auth service would evaluate delegation
   against the same authoritative policy and grant state. It would check the verified owner or
   admin's current reach over the recipient, authority over the exact object and action, the
   recipient's and its parent's ceilings, forbids and service-owner restrictions. The original
   grant occurrences must be bound; a same-named replacement cannot satisfy the check. If any
   condition cannot be proved, the increment stays inactive. A hosted role, broker ACL or the
   proposed grant itself cannot serve as proof.
2. **Review and denial.** Both require current review scope. In the proposed first version, the
   reviewer must be eligible to approve and able to see the requester and the object. Auth would
   recheck scope at read and at decision. The bound requester may see and cancel its own request.
   Review grants no right to channel contents or other requests. General admin lists omit hidden
   objects and free text.
3. **Revocation.** Loss of any supporting authority automatically ends the increment, including an
   unused approval. A later grant cannot revive it. Only a person with current authority to govern
   that exact grant may remove it; past approval confers no such authority. The bound requester may
   surrender only its own increment.
4. **Retention.** Minimize the raw reason, restrict it separately and keep it out of ordinary logs.
   Keep decision, activation and withdrawal provenance apart from that text. **Proposed:** 15 minutes
   for a pending request only. Approval lifetime and numeric retention periods remain proposed choices.
5. **Lifetime.** The proposed default creates no durable right. An increment lasts only until the
   earliest of the approved expiry, a deployment cap, the end of the original session or lifecycle,
   or loss of a supporting grant. Renewal and the proposed transport reconnect cannot extend it.
   The numeric maximum duration is a **proposed** product choice.

## The landing order

No stage enables the feature. None starts before the owner answers the public-surface decisions.

**Record and decision.** Show that an authorized reviewer can see the change for one channel and
record a decision. Denial, expiry and repeat decisions leave access unchanged.

**Session binding and baseline access.** Show that an eligible session can prove it is the requester
without another sign-in. Another session cannot claim the request, and baseline access still works.

**Credential and delivery isolation.** Show that earlier credentials, connections and pending
deliveries cannot access the new right, and that existing authorized work remains recoverable.

**Explicit reconnect and activation.** Show that the proposed reconnect grants only the approved
read or post actions and keeps the logical session, durable inbox and pending work. If isolation
or preservation cannot be proved, the approval stays inactive.

**Revocation and operational acceptance.** Show that revocation ends access that depends on the
increment while independently allowed traffic survives. Verify revocation and recovery before
activation can be enabled in any deployment.

## What could not be established from the source

The current source does not establish that it can evaluate the decided delegation policy for this
request. No supported way to expand permissions on the same authenticated transport was identified.

The existing retirement flow does not establish a session-preserving handoff. The proposal must demonstrate that separately.

The proposed reconnect must show that it preserves the logical session and already accepted work.
If that cannot be shown, the request must stay inactive. The proposed tests have not run.
