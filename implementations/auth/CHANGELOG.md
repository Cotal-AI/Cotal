# @cotal-ai/auth

## 0.256.0

### Patch Changes

- Updated dependencies [cf07aed]
- Updated dependencies [6c545ae]
- Updated dependencies [9a8970b]
- Updated dependencies [e467639]
  - @cotal-ai/workspace@0.256.0
  - @cotal-ai/core@0.256.0
  - @cotal-ai/lang@0.256.0

## 0.255.1

### Patch Changes

- Updated dependencies [ffb4e79]
- Updated dependencies [78439c8]
  - @cotal-ai/workspace@0.255.1
  - @cotal-ai/core@0.255.1
  - @cotal-ai/lang@0.255.1

## 0.255.0

### Minor Changes

- 4a2fb15: Let a host tell a removed agent that it was removed. With `removedAgentAnswers: true`, an `/exchange` with the secret of a removed agent answers `AGENT_REMOVED` with the lifecycle ID and the time, and `AGENT_STATE_UNAVAILABLE` when that can't be read. Every other caller keeps the uniform refusal. The option is off by default. Records are deleted within 30 days, and `eraseRemovedAgents` deletes those of one owner or of a space.

### Patch Changes

- @cotal-ai/core@0.255.0
  - @cotal-ai/lang@0.255.0
  - @cotal-ai/workspace@0.255.0

## 0.254.0

### Minor Changes

- fd9890b: A signed-in person can sign an agent app in and out on their own computer from a client such as Cotal Cloud. For Codex the client shows a link and a code, and you approve it in your own browser. Signing out first says how many running agents use the app and stops them after your yes; if one of them can't be seen to end, the app stays signed in. Until the sign-out is done, no agent that uses the app starts on that computer, also not with `cotal spawn` in a terminal. `cotal host apps deny` on the computer switches it off, and `cotal host apps` lists what was done.
- fd9890b: A signed-in person can install, update and remove agent apps on their own computer from a client such as Cotal Cloud. It is on from the start for a computer that you registered for yourself, and nobody else can do it: no other member, no space administrator and no agent. Removing an app, or replacing a copy that is already there, needs a second yes. `cotal host apps deny` on the computer switches it off, and `cotal host apps` shows the last changes that were made this way.
- 75c4341: The auth service can give each agent it signs in a permanent agent ID. This is switched off in this release: no agent gets an ID, and agents and people sign in as before.
- 15e48a8: Agents started on a stack that you run yourself with sign-in can now use channel tags, when a signed-in person or another such agent started them. Before, only agents of a Manager that runs under your own sign-in could. Start an agent again if it was already running.
- e60ae4a: A host can list and end the Managers a person runs in a space, even when their computers are offline. When the person rejoins, their computer registers a new Manager the next time it starts.
- 0a1bffd: Let an enabled service-checked agent wait for messages across its joined channels in one request. Delivery checks each channel before releasing a batch and resumes only a cursor from the same uncut membership. Hosted waiting reads remain off unless the issuer and Delivery explicitly enable them.

### Patch Changes

- 0a1bffd: Add an opt-in checked route for calling one known service instance on an existing agent connection. The route checks current grants before dispatch and effects and keeps a durable one-use dispatch claim. It is off by default.
- e91edf0: `cotal login` finds an approval that comes shortly before the device code expires. Its last poll
  could be a whole poll interval before the expiry, and an approval after it ended in "the device code
  expired". The last poll now comes in the two seconds before the expiry.
- df9ade1: Hosts can enable a managed agent to pick up added channel access when no call or file transfer is running. This is off by default.
- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- 6b2099b: Keep workflow connections scoped to the operations used by their runtime, including cleanup for installed Managers.
- 8ea2553: Separate seat diagnostics from child supervision and name the expected sign-in request fields. The host shutdown check still runs only on Linux.
- 0a1bffd: A host can choose service-checked channels before a new managed agent connects. The agent keeps that channel profile for its lifecycle, and a host that cannot verify or serve it refuses the connection. The profile is off by default.
- 37032d6: Service hosts can stage a departed owner's name release when the deployment supplies the required authority and closure evidence. Stock auth leaves release disabled.
- ea18c59: The delivery service can check stored access rules before it hands anything out. Nothing uses this yet.
- fb8a1a1: `cotal update` works again in a local space with sign-in. Its own checks no longer use up the space's connect limit, which kept eight idle agents from going to sleep. It no longer fails with "the user-auth service … did not answer … (fetch failed)" while that service runs. When your grant has no `admin` scope, which the move of the agent host needs, it says so before it puts any agent to sleep. Before, it left them asleep.
- Updated dependencies [664d6fe]
- Updated dependencies [922f300]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [08b02f1]
- Updated dependencies [0a1bffd]
- Updated dependencies [e944238]
- Updated dependencies [a69a82a]
- Updated dependencies [37cd17c]
- Updated dependencies [34f2378]
- Updated dependencies [15e48a8]
- Updated dependencies [df9ade1]
- Updated dependencies [d4fcc32]
- Updated dependencies [0a1bffd]
- Updated dependencies [bbf585b]
- Updated dependencies [9615fe2]
- Updated dependencies [56c04e5]
- Updated dependencies [842b49b]
- Updated dependencies [d5a1247]
- Updated dependencies [54fe6f9]
- Updated dependencies [6b2099b]
- Updated dependencies [0a1bffd]
- Updated dependencies [37032d6]
- Updated dependencies [ea18c59]
- Updated dependencies [fb8a1a1]
- Updated dependencies [0a1bffd]
  - @cotal-ai/core@0.254.0
  - @cotal-ai/workspace@0.254.0
  - @cotal-ai/lang@0.254.0

## 0.253.0

### Minor Changes

- 98b2e8d: Agents and people can claim a channel tag. `claim` saves a tag such as `owner:ana` only while the channel has no other value of that category, and otherwise says who has it. When two of them claim at the same moment, one gets it. Use it in the `cotal_tags` tool or with `cotal tags claim`. The mesh needs this version too, and an agent that was running before that reconnects once.
- 60bd920: A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.

### Patch Changes

- 0f73fe0: Prepares the closing of open connections when somebody's access is taken away. Nothing uses it yet.
  It also removes the history readers and the queued messages of somebody whose membership has ended.
- df06973: A reopened chat keeps its approval and uses its current access after an edit.
  The connector keeps the same identity and inbox.
  The connect result shows the access the space reported when the chat was reopened.
  This applies to reopening a chat. It does not update access inside an already connected session.
- 98b2e8d: An agent that cannot use channel tags because there is no record of who started it is now told so. Before, it read that it was not authorized for the channel.
- Updated dependencies [98b2e8d]
- Updated dependencies [60bd920]
- Updated dependencies [df06973]
  - @cotal-ai/core@0.253.0
  - @cotal-ai/lang@0.253.0
  - @cotal-ai/workspace@0.253.0

## 0.252.0

### Patch Changes

- 440c693: The auth service and a callout replica write the line of each answered connect to the `log` their host gives them. Until now that line went to standard error whatever `log` was set. The `cotal auth-service` command prints the same lines as before.
- bcbe3f4: Prepares the check of memberships and access changes at every sign-in. Nothing uses it yet.
- 5a5debf: When this computer's record for an account is damaged, `cotal daemon status` and the desktop app now say that signing out and in again solves it. A finished sign-out moves the record aside, and the next sign-in lists the computer as a new one with no space turned on. Signing out on this computer only leaves the record. Before, the account stayed unusable on this computer until somebody deleted the file by hand.
- d954b31: Prepares the next step of changes to who may access what: the storage can now hold a record that is longer than one message, in several parts. No command uses it yet, so nothing changes for you.
- 7d54739: Prepares the next step of changes to who may access what: a space can now record any number of removed permissions, where the storage held eight before. No command uses it yet, so nothing changes for you.
- 5a5debf: A computer can now send its vitals to its account up to twice a second while somebody is looking at them there. It asks the account's server whether somebody looks, and only where the server says that it has this question. The numbers are the same as in the regular report, which still goes out about once a minute.
- Updated dependencies [b210139]
- Updated dependencies [70a4e79]
- Updated dependencies [5a5debf]
- Updated dependencies [2e48fdf]
- Updated dependencies [83ca5d8]
- Updated dependencies [5d489e4]
- Updated dependencies [b75da0f]
- Updated dependencies [4d7a24f]
- Updated dependencies [5ca667a]
  - @cotal-ai/core@0.252.0
  - @cotal-ai/workspace@0.252.0
  - @cotal-ai/lang@0.252.0

## 0.251.0

### Patch Changes

- 00f18b8: After a Manager restart, `run-submission-status` answers for a workflow start that this Manager accepted before the restart. It used to refuse. When no run status is recorded, the answer is `admitted` and says that it is not known whether the run started or can still start. A repeated `run-start-keyed` is still refused, and the refusal now names `run-submission-status`.
- Updated dependencies [5c7462d]
- Updated dependencies [ef47e3b]
- Updated dependencies [00f18b8]
- Updated dependencies [281b1f8]
  - @cotal-ai/core@0.251.0
  - @cotal-ai/workspace@0.251.0
  - @cotal-ai/lang@0.251.0

## 0.250.2

### Patch Changes

- 0a5b394: An agent whose channel access is checked live can use channel tags. Its sign-in names no channel, so the Auth service refused `cotal_tags` on every one. The service now asks the same live decision that serves the agent's channel reads: a grant opens the tags of a channel on the same connection, and the end of the grant closes them. On a host with the dedicated Manager or file entry, an agent that signed in before this update is refused until it signs in again.
- 033668a: The Auth service now removes the small files it writes at a sign-in, about an hour later. They used to stay in its state folder for good, up to three for each sign-in. The files of grants, started agents and workflows stay as they are.
- f1e6269: Prepares the next step of changes to who may access what: the storage can now record the start and the end of a membership. No command uses it yet, so nothing changes for you.
- Updated dependencies [9ad7b20]
- Updated dependencies [1078a6e]
- Updated dependencies [2edca8a]
- Updated dependencies [0a5b394]
- Updated dependencies [b29a6f1]
  - @cotal-ai/workspace@0.250.2
  - @cotal-ai/core@0.250.2
  - @cotal-ai/lang@0.250.2

## 0.250.1

### Patch Changes

- faa92c8: Add groundwork for access rules in the auth service. It is not switched on, and nothing changes for existing spaces. The checks on the local service's folder and socket moved to `@cotal-ai/seat` and are the same.
- f5876ce: Agent owners and admins who govern an agent can see and decline its live rights requests even when they do not hold the requested rights. Other governing reviewers can decline a request when they hold every requested right. Approving a request still requires authority to give each approved right.
- 70dd847: Signed-in agents recover their endpoint listing when they retry a failed first connection. The retry uses a fresh connection name so the auth service can issue permissions for that connection.
- 7fee120: For hosts that enroll agents through the `commit` input of the enrollment door: an agent whose start got no answer starts when you start it again the same way. The repeated start gets the agent that is already enrolled, with the rights it has now. Until now the door refused it with `replay unresolved`, and the name could not be used on that Manager. A repeat on a connection that takes access changes live is still refused.
- 5d99189: Service endpoints registered through the sign-in service's API can submit more command schemas in one cluster. The sign-in service checks that the broker credential for the submitted artifacts fits before it compiles the contract or asks for approval. A sign-in service from an earlier release still refuses such a registration, so update the service first.
- 58a3c03: A workflow run attempt for a run that has no admission record is refused again with a sentence that names the run and says it has no admission record. When the record or its revocation marker cannot be read, the refusal names the run and no longer speaks of a cancel request.
- Updated dependencies [70dd847]
- Updated dependencies [5d99189]
- Updated dependencies [58a3c03]
- Updated dependencies [b2acbbb]
- Updated dependencies [24d7fb3]
  - @cotal-ai/core@0.250.1
  - @cotal-ai/workspace@0.250.1
  - @cotal-ai/lang@0.250.1

## 0.250.0

### Minor Changes

- 7bee8f6: A team's agents no longer keep a file permission that the person who started the team has lost. When a Manager starts such an agent again from the saved team, it reads that person's grant again, and the agent gets no more than the grant still holds. After the grant ended or was replaced, or when it cannot be read, the agent starts without files and the Manager's log says why. A permission that the team file or a persona lists stays, and running agents keep what they have. An auth provider's `actorGrant` now also returns `lifecycleUid`. Without it, a team's agents get no file permission on a mesh with its own sign-in.

### Patch Changes

- 06267e9: Hosts can now repair a person's saved grant that can't pass on channel tag edits to the agents that person starts, for example after a crash or a restore. `confirmGrantOccurrence` from `@cotal-ai/auth` writes the same grant again when that is needed and changes no access. `widenInteractiveGrant` now stops with an error when it can't read what it has to keep, instead of telling the host to start over. Changing a grant and revoking it now also work when the old record of the grant can't be removed.
- 5856dd2: Refused starts of a helper now say what is wrong. When the agent that asked lost a right while the start was under way, the answer is "permission denied" and names the right, and no longer says that the outcome is unknown. When a connected chat asks for a name that is taken, the answer says who has the name and asks for another one. A name held by an agent of another Manager is refused with the advice to stop that agent where it was started, or to choose another name.
- e1515b3: Managed agents can reconnect and keep their channel access and other valid grants when a parent loses an endpoint grant. Access through the stale grant stays revoked until the agent gets a new grant backed by current parent grants. Unreadable policies still refuse the connection.
- e1ce8a0: An agent whose start got no answer from the space's sign-in service starts when you start it again the same way. This does not yet cover a start on a connection that takes access changes live; there a repeat is still refused. Until now a repeat under a new start was refused with `The enrollment does not match the admitted child handoff`, although the error said to repeat it, and the name could not be used on that Manager. An enrollment that names a start request of another owner is refused before it takes that request, so the request can still enroll its own agent.
- 99a59f6: Prepares the storage of access changes so that there is always room left to end a membership. No command uses it yet, so nothing changes for you.
- 94fdeca: A computer checks with the sign-in service before it reads or changes an agent's skills for its owner. When that service was slow or away, the owner was told that they have no permission. The request is now refused as `unavailable`, with a sentence that says the check could not be made and to try again. A refusal by the service itself stays `permission-denied`.
- 95d4990: Hosts can now give a person more access without ending the channel tag edits of the agents that person started. `widenInteractiveGrant` from `@cotal-ai/auth` keeps the grant's identity and refuses anything that also takes access away.
- Updated dependencies [85cac7c]
- Updated dependencies [ff33b5c]
- Updated dependencies [7034937]
- Updated dependencies [7ade347]
- Updated dependencies [1cae58b]
- Updated dependencies [0f56794]
- Updated dependencies [5d80926]
- Updated dependencies [5462b97]
- Updated dependencies [8d6ff61]
- Updated dependencies [7bee8f6]
- Updated dependencies [46241db]
  - @cotal-ai/workspace@0.250.0
  - @cotal-ai/core@0.250.0
  - @cotal-ai/lang@0.250.0

## 0.249.2

### Patch Changes

- @cotal-ai/core@0.249.2
  - @cotal-ai/lang@0.249.2
  - @cotal-ai/workspace@0.249.2

## 0.249.1

### Patch Changes

- @cotal-ai/core@0.249.1
  - @cotal-ai/lang@0.249.1
  - @cotal-ai/workspace@0.249.1

## 0.249.0

### Minor Changes

- f7bb81d: Let an admitted agent send and open files on its existing connection after a live grant change.
  
  A channel file send can check its current post right through Delivery before uploading, even when the standing channel ACL does not allow the post.
- f7bb81d: Allow a configured Manager to check live start rights for agents and workflows on the caller's existing connection. Current restrictions also govern workflow helper enrollment and cancellation. An agent keeps the ability to answer a pause addressed to its seat and despawn its own helpers.
- f7bb81d: Auth can record and verify live rights for one running lifecycle. It uses the same revisioned ledger for a direct edit and a person's decision on an ask.
- f7bb81d: Hosted Managers with current-grant checks enabled now require a saved grant for hand-made agent credentials on checked commands.
  
  Ask the space operator for a grant and sign in again, or use a managed agent started by the Manager. Existing operator instruments retain their independent workflow authority.
  
  Removing an agent or a person no longer ends a workflow they started. Cancel the workflow.

### Patch Changes

- 503adb9: A computer's report to its account now carries two codes, so that the account can show the Cotal installations of one machine together. They are made from the system's machine ID and the account. They don't reveal the ID, differ for every account and grant nothing.
- e71b0bf: An agent whose starter no longer holds the rights it passed on is refused at its next connect. In 0.248.0 and earlier only the renewal of its sign-in was refused, unless plugin channels were on.
- Updated dependencies [f7bb81d]
- Updated dependencies [681bd75]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
  - @cotal-ai/core@0.249.0
  - @cotal-ai/workspace@0.249.0
  - @cotal-ai/lang@0.249.0

## 0.248.0

### Minor Changes

- 0ef4fe4: A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.

### Patch Changes

- a4bb4c5: Hosts that commit their own managed-agent enrollments can now record the starter of a workflow helper. The enrollment checks the run's admission and the starter's current grant, and the helper's tag permissions are checked whenever it uses them.
  
  `attested` is now false when another grant or a chat session already holds the name. When the store doesn't answer the first read of the run's admission, `verify-enrollment` answers 503 instead of 403. A missing or damaged admission still answers 403.
- 0b6a6db: Prepares storage and checks for changes to who may access what. No command uses them yet, so nothing changes for you.
- f6dad69: When an account's server doesn't confirm a sign-out in Cotal Desktop, the message now says what to type under Add account to sign in there again. When Cotal still has to clean up on this computer afterwards, the message also names the spaces that didn't confirm the sign-out and says how many saved conversations may still be connected.
- 3d1a04d: A sign-in server that starts to refuse and then says nothing more counts as a server that doesn't answer: a sign-in that waits for your approval goes on, and a new one says that the address isn't answering. A token answer of `null` is refused with a sentence. Cotal Desktop opens approval pages at every loopback address, as the background service does, and an open "Add account" form no longer comes back by itself after the saved accounts couldn't be read for a moment.
- b3625ba: Agents started by a workflow run can list and edit channel tags when they and every starter in the chain still have `tags` and can read the channel.
- Updated dependencies [328af49]
- Updated dependencies [889677b]
- Updated dependencies [7eab1b4]
- Updated dependencies [5f056ae]
- Updated dependencies [0ef4fe4]
- Updated dependencies [6e09eac]
  - @cotal-ai/core@0.248.0
  - @cotal-ai/workspace@0.248.0
  - @cotal-ai/lang@0.248.0

## 0.247.0

### Patch Changes

- 272a3ec: A space that serves files no longer keeps the record of every expired serving credential. Each new credential removes up to 32 records of those that expired more than a day ago, and keeps a record as long as the space's account still needs it to forget a revoked key. A restart leaves out credentials that expired more than 23 hours ago, so it takes no longer after months of serving than on the first day.
- 88cdc48: `grantManagedActor` again saves an ordinary pinned managed grant edit that adds and removes rights
  when the starter authorizes the resulting row. Versions 0.245.0 and 0.246.0 refused such an edit.
  If the starter check refuses the addition, the stored grant stays unchanged.
  An edit pinned to the current grant of the same lifecycle and starter keeps a stored
  `eventPayloads: false` when the field is omitted.
- 6f58c6a: A chat that is just connecting while you sign out no longer connects afterwards without a new approval, also when its account wasn't recorded. `cotal logout` asks a space that didn't answer once more, with new time. The desktop app asks again only in what is left of its time. In the desktop app, the message after **Sign out** names every space that didn't confirm, by its name, and only those. The app also signs out with the account's server gone when another agent host of that account may still run, and says that something is left to clean up. A server that didn't answer the sign-out is no longer kept in the list for the next sign-in.
- Updated dependencies [272a3ec]
- Updated dependencies [69a2e01]
- Updated dependencies [936c0dd]
- Updated dependencies [0cc56d1]
- Updated dependencies [d247cb6]
- Updated dependencies [b4b70f2]
- Updated dependencies [c5faf10]
- Updated dependencies [cd5f068]
- Updated dependencies [251710a]
- Updated dependencies [a99eb07]
  - @cotal-ai/core@0.247.0
  - @cotal-ai/workspace@0.247.0
  - @cotal-ai/lang@0.247.0

## 0.246.0

### Patch Changes

- 9162bc7: Add a read-only `readChatRights` for trusted embedding hosts. It reports whether one chat holds a capability, can read a channel, and whether its observed broker read list is covered by its current grant, without exposing names or accepting holder proof.
- ec7fff4: A host can give a channel back to a running agent, up to what the agent was started with (`restoreGrantedReads`).
  
  When a Manager or the auth service ends an agent, its read record is marked, and as long as that record exists no write opens it again. A start that is repeated in that time and asks for channels is refused: wait until the agent has ended, then start it again.
- Updated dependencies [1a3fa14]
- Updated dependencies [becdc6d]
- Updated dependencies [26e111f]
- Updated dependencies [e7600b2]
- Updated dependencies [da0babf]
- Updated dependencies [ec7fff4]
- Updated dependencies [e7600b2]
  - @cotal-ai/core@0.246.0
  - @cotal-ai/workspace@0.246.0
  - @cotal-ai/lang@0.246.0

## 0.245.0

### Minor Changes

- a3a386a: An agent in a team file gets the file permission of the person who starts the team, when neither the team file nor its persona names `capabilities`, or when the team file includes the permissions of a persona that has `fileAccess: starter` beside a list that is not empty and lists no `capabilities` for that agent itself. Before, it got none. Write `capabilities: []` for an agent to start it without. Agents that already run keep what they have and do not become stale. An auth provider's `actorGrant` now says in `kind` whether the row is a person's own or a managed agent's, and only a person's own row hands on files.
- e59f391: `cotal auth grant <name> --full` now also gives `artifacts`, so the person can send and open files, and so can the agents they start. Existing grants stay as they are until you grant them again. To leave files out, name the list yourself with `--scope`.
- ddf3422: Export `unsupportedEventReads`: which event channels give an agent only the activity, as `cotal actor list` marks them.
- 1299f7e: You can add MCP servers from Cotal Cloud to your own agents without a second step on the computer. This holds on a computer you registered for yourself. `cotal host mcp deny` switches it off, and an earlier `deny` stays. The new `cotal host mcp reset` takes a saved choice back. Where more than one account is signed in on the same computer account, no agent accepts them, even after `cotal host mcp allow`. `cotal host mcp` says which case applies.
- ef4615a: An embedding host can narrow a managed agent's exact stored grant even when a starter is missing or unreadable. The take-away-only writer preserves the lifecycle, permanent link and original delegation, and additions still require the existing grant checks.

### Patch Changes

- a589586: In the desktop app, **Add account** offers Cotal Cloud first. For another Cotal server you enter the address you open in your browser, such as `cotal.example.com`. If something other than Cotal answers there, the app says so.
- 1f36ccc: Space hosts can let registered services check a caller's current permissions immediately before acting on a request.
  
  The check is off by default. When a host enables it, services can opt in per command and distinguish a refused request from an unavailable permission check.
- fccd940: On a space with sign-in, a workflow run starts a helper only while its starter may start agents. If the starter loses `spawn`, `run` and `admin` during the run, the run's next `spawn` fails and says that its starter "may not start agents now". A starter whose access was withdrawn altogether starts no helper either, as before. A run that does not catch the refusal fails, and a failed run ends the helpers it still holds, except those spawned with `onFork: "adopt"`. One that catches it goes on, and its earlier helpers keep running. A static mesh is unchanged.
- cc8969e: In the desktop app, **Sign out** ends the sign-in on this computer also when the account's server is gone or doesn't confirm it, and says so. Before, the app kept you signed in and offered only **Try again**. A saved conversation that couldn't be ended at a sign-out no longer connects again without a new approval. An account without a name is shown by its server's address and not by an id, and a server that doesn't work is named by its own address. `cotal logout` still keeps the sign-in when the server doesn't confirm, and names `--local`.
- Updated dependencies [5863da6]
- Updated dependencies [74f55da]
- Updated dependencies [96789c5]
- Updated dependencies [c392055]
- Updated dependencies [a3a386a]
- Updated dependencies [17fedaa]
- Updated dependencies [9b32152]
- Updated dependencies [1f36ccc]
- Updated dependencies [9d07781]
- Updated dependencies [1299f7e]
- Updated dependencies [f93b202]
- Updated dependencies [3d68c98]
- Updated dependencies [9d07781]
- Updated dependencies [9d07781]
  - @cotal-ai/core@0.245.0
  - @cotal-ai/workspace@0.245.0
  - @cotal-ai/lang@0.245.0

## 0.244.0

### Patch Changes

- Updated dependencies [a497b36]
- Updated dependencies [7e9e256]
  - @cotal-ai/core@0.244.0
  - @cotal-ai/workspace@0.244.0
  - @cotal-ai/lang@0.244.0

## 0.243.1

### Patch Changes

- Updated dependencies [f317653]
  - @cotal-ai/core@0.243.1
  - @cotal-ai/workspace@0.243.1
  - @cotal-ai/lang@0.243.1

## 0.243.0

### Minor Changes

- 19a1a48: From its next connection, an agent or chat session can read another person's agent's tool inputs and results only if its starter can read them. It keeps access to activity.

### Patch Changes

- ae2d25c: Cotal still refreshes your other accounts’ space lists when it can’t verify an older saved sign-in. It reports the failure for that account and keeps the saved sign-in unchanged.
- 19a1a48: The host prepares a remote Manager's transfer store before issuing its transfer login.
- Updated dependencies [19a1a48]
- Updated dependencies [ffbe916]
- Updated dependencies [e255f4c]
  - @cotal-ai/core@0.243.0
  - @cotal-ai/workspace@0.243.0
  - @cotal-ai/lang@0.243.0

## 0.242.0

### Patch Changes

- 342f474: After a lost network comes back, agents on your computer reconnect as soon as the Manager that started them is connected again. Before, an agent could wait up to a minute more.
- Updated dependencies [342f474]
- Updated dependencies [071654a]
- Updated dependencies [a10c1f3]
- Updated dependencies [1e5db50]
- Updated dependencies [d9c6652]
  - @cotal-ai/core@0.242.0
  - @cotal-ai/workspace@0.242.0
  - @cotal-ai/lang@0.242.0

## 0.241.0

### Minor Changes

- 88c7a18: A new capability token, `artifacts-read`, lets an agent open the files attached in the channels it reads and do nothing else with files. It gets the `cotal_artifact_fetch` tool and no tool that sends. `artifacts` is unchanged and still covers both. Grant it in a persona's `capabilities`, at spawn, or with `cotal auth grant --scope`. An earlier release refuses the name in a Manager's launch and in `cotal auth grant --scope`. A connection request cannot ask for it yet; a connection honors it when its grant carries it.

### Patch Changes

- 929af5a: You can stop and take over a retained agent after its capabilities or channel permissions change. A new process starts with the lifecycle's current grant. Seats on a shared host that pins launch permissions still require a matching grant to start again.
- 638843b: Choose skills for your own agents from a signed-in client on another computer. The client needs the explicit skills scope, and `cotal host skills deny` blocks adding and changing on the computer that runs the agents.
- 959d254: Manager-started agents can now list channel tags with `cotal_tags` when they and everyone who started them hold `tags` and can read the channel.
- Updated dependencies [8104774]
- Updated dependencies [76447f6]
- Updated dependencies [88c7a18]
- Updated dependencies [9b9aaaf]
- Updated dependencies [23d118a]
- Updated dependencies [21eff9d]
- Updated dependencies [a2e67da]
- Updated dependencies [8013f29]
- Updated dependencies [b02cfd2]
- Updated dependencies [638843b]
- Updated dependencies [8013f29]
- Updated dependencies [e8f7224]
- Updated dependencies [fbff164]
- Updated dependencies [142ef0e]
- Updated dependencies [e5103d0]
  - @cotal-ai/lang@0.241.0
  - @cotal-ai/core@0.241.0
  - @cotal-ai/workspace@0.241.0

## 0.240.0

### Minor Changes

- 719433e: Let trusted hosts remove rights from an attested agent without replacing its grant.

### Patch Changes

- Updated dependencies [64ce5bd]
- Updated dependencies [9dd6a51]
- Updated dependencies [1e19bc4]
- Updated dependencies [6c753c6]
- Updated dependencies [64ca9a9]
- Updated dependencies [73077bd]
- Updated dependencies [4b3c546]
- Updated dependencies [7fe8f42]
- Updated dependencies [cd77ad0]
- Updated dependencies [b6dc3b4]
  - @cotal-ai/workspace@0.240.0
  - @cotal-ai/core@0.240.0
  - @cotal-ai/lang@0.240.0

## 0.239.1

### Patch Changes

- 5fc407d: Members with limited channel grants can start the standard agent with their own channel permissions. The agent joins no channels at startup. Cotal updates untouched copies of the old standard persona when it can write them, and keeps edited files as written. Hosted foreground launches use the host's returned permissions. If a Manager's grant check fails, the launch tells you when to sign in again or how to retry. `cotal persona show` describes starter-based access, and `cotal spawn --dry-run` checks explicit read overrides.
- 14dcc95: `grantManagedActor` and `grantActor` take the grant that the caller read earlier as an optional last argument, or `null` when it read none. The write then goes through only over exactly that state and otherwise throws `StoredGrantChanged`. Without the argument nothing changes.
- d6cb005: When a Manager of a signed-in space stops an agent, or an agent ends by itself, while the service can't be reached, the Manager now goes on until the service has retired that agent, also after the Manager restarts. The retirement was tried once, and after a restart it was forgotten: the agent stayed active at the service, and its name could not be used again. The name now stays reserved until the retirement is confirmed and the agent's process has ended, also after a restart.
  
  When a Manager ends an agent of a space whose sign-in service runs on the same computer, it now revokes only that agent's own access, and only while that Manager holds it. It revoked by name, so a late repeat, or a start that was refused, could take the access of another agent with the same name.
- c51b53d: When a space has both a live grant and a removal record for the same run of an agent, starting that agent again now says so. Before, the refusal named a wrong secret.
- Updated dependencies [5fc407d]
- Updated dependencies [24e3da3]
- Updated dependencies [93c79cb]
- Updated dependencies [b608a24]
- Updated dependencies [d6cb005]
  - @cotal-ai/core@0.239.1
  - @cotal-ai/workspace@0.239.1
  - @cotal-ai/lang@0.239.1

## 0.239.0

### Minor Changes

- 013ec99: Put a managed agent to sleep and wake it again without ending its lifecycle. The commands use the same target and authority as `stop`. Sleep checks when a user-auth agent's credential will expire before it stops the process.

### Patch Changes

- 013ec99: A supported managed agent keeps its identity and conversation after an unexpected stop. An explicit restart reopens the saved conversation without replaying interrupted workflow turns.
- 5400773: An agent's call to its Manager, as to stop itself or to yield its turn, no longer fails because signing in took long. The time to connect began before the credential was there and could run out while the credential was still on its way. Unless the caller names a deadline, that time now begins when the credential is there.
  
  `cotal agent-bearer` now also asks a second time when nobody answered its first connection, and its error names the reason, such as `fetch failed: ETIMEDOUT`. When the message server doesn't answer in time, the call to the Manager says so.
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9d0fc8d]
- Updated dependencies [b5d5e5d]
- Updated dependencies [013ec99]
  - @cotal-ai/workspace@0.239.0
  - @cotal-ai/core@0.239.0
  - @cotal-ai/lang@0.239.0

## 0.238.0

### Patch Changes

- 5c8b17f: On Windows, your spaces are listed sooner after you sign in. Before each save, Cotal set the access rights of its whole folder again. It now does that only when they aren't right.
- ba39025: Operators can check whether recorded channel reads still fit current grants through a local read-only Auth export. It reports the entries outside the verified grant without listing anyone's full permissions.
- Updated dependencies [5c8b17f]
- Updated dependencies [a8130b6]
- Updated dependencies [15a432d]
- Updated dependencies [de95c84]
  - @cotal-ai/workspace@0.238.0
  - @cotal-ai/core@0.238.0
  - @cotal-ai/lang@0.238.0

## 0.237.0

### Patch Changes

- e990813: Stopping a sign-in replica no longer drops the connects it had already accepted. It leaves the queue first, answers what it holds, for at most two seconds, and then closes. Before, an agent whose connect was in progress at that moment waited for its own timeout and had to try again.
- Updated dependencies [e7b2833]
- Updated dependencies [fbc869c]
- Updated dependencies [91197f6]
- Updated dependencies [d2c72bd]
- Updated dependencies [760c568]
- Updated dependencies [e910333]
- Updated dependencies [039c4e5]
  - @cotal-ai/core@0.237.0
  - @cotal-ai/workspace@0.237.0
  - @cotal-ai/lang@0.237.0

## 0.236.1

### Patch Changes

- @cotal-ai/core@0.236.1
  - @cotal-ai/lang@0.236.1
  - @cotal-ai/workspace@0.236.1

## 0.236.0

### Patch Changes

- Updated dependencies [e9965e6]
- Updated dependencies [a5cdbd9]
- Updated dependencies [436444d]
- Updated dependencies [90ed26d]
- Updated dependencies [3978317]
  - @cotal-ai/workspace@0.236.0
  - @cotal-ai/core@0.236.0
  - @cotal-ai/lang@0.236.0

## 0.235.0

### Patch Changes

- 6ba519b: When the sign-in service is busy, it can make room for a new request by ending the oldest request still arriving. Requests already received in full keep their place.
- 5453714: When a signed-in account's saved record in `space-catalogs.json` has lost its address, issuer or subject, a refresh that fails on it now names the account, the damaged file and the way out, which is to sign in again. For a file outside your own Cotal folder, the message says to sign in with `COTAL_HOME` set to that folder. Before, `cotal sync` could report "space catalog for undefined failed".
- Updated dependencies [db33f59]
- Updated dependencies [ea3c496]
- Updated dependencies [120f035]
- Updated dependencies [ea289f5]
- Updated dependencies [49349e7]
- Updated dependencies [6b64741]
- Updated dependencies [f4006bb]
  - @cotal-ai/core@0.235.0
  - @cotal-ai/workspace@0.235.0
  - @cotal-ai/lang@0.235.0

## 0.234.0

### Patch Changes

- fb8eeae: If a connection interruption causes an access record scan to miss records, Cotal now reports an error instead of returning an incomplete list.
- 50a1e11: `cotal login` now says that the sign-in was saved when only the refresh of the account's spaces failed, for example because the provider's space list answered 503 or another `cotal` command was refreshing it. It gives the reason, exits 4 instead of 1, and names `cotal sync` as the next step, which needs no new approval.
- b6db026: When `cotal login` switches accounts and the refresh of the new account's spaces fails, it now still names each credential file of the previous account that it could not delete. `cotal sync` no longer stops with "Cannot read properties of undefined" when an account is signed out while another one is refreshed. It goes on with the accounts that are left.
- Updated dependencies [fd4f16e]
- Updated dependencies [026ce86]
- Updated dependencies [0dfd0fd]
- Updated dependencies [d5f1bfd]
  - @cotal-ai/workspace@0.234.0
  - @cotal-ai/core@0.234.0
  - @cotal-ai/lang@0.234.0

## 0.233.0

### Patch Changes

- 1fbd0c2: The background service no longer ends when `idp-sessions.json` or `space-catalogs.json` can't be read while it runs. Each account keeps the state it last had, and `cotal daemon status` and `cotal daemon repair` name the file. A service started with a damaged file shows the account as `unavailable` instead of refusing its status. "Sign out on this computer" works again with a damaged sign-in file, as long as every sign-in saved in it can be recovered and `space-catalogs.json` is readable.
- Updated dependencies [cafb738]
- Updated dependencies [e596b76]
- Updated dependencies [5ad5d54]
- Updated dependencies [28d3db6]
- Updated dependencies [272aa68]
- Updated dependencies [6bb91d2]
  - @cotal-ai/core@0.233.0
  - @cotal-ai/workspace@0.233.0
  - @cotal-ai/lang@0.233.0

## 0.232.1

### Patch Changes

- Updated dependencies [882eac8]
- Updated dependencies [c0c9f47]
- Updated dependencies [ca3528d]
  - @cotal-ai/core@0.232.1
  - @cotal-ai/lang@0.232.1
  - @cotal-ai/workspace@0.232.1

## 0.232.0

### Patch Changes

- Updated dependencies [737ed99]
- Updated dependencies [e9fdbc0]
- Updated dependencies [cfb2fad]
  - @cotal-ai/core@0.232.0
  - @cotal-ai/workspace@0.232.0
  - @cotal-ai/lang@0.232.0

## 0.231.0

### Patch Changes

- Updated dependencies [b4c93cc]
- Updated dependencies [2be9634]
  - @cotal-ai/workspace@0.231.0
  - @cotal-ai/core@0.231.0
  - @cotal-ai/lang@0.231.0

## 0.230.0

### Patch Changes

- d50e974: A computer that hosts about a hundred spaces for one account keeps following that account after a Repair request. Before, a long Repair answer could make the computer's report to the account too large to send, and the computer then stopped reading the account's spaces, also after a restart. Now it leaves the answer out and says so in its log.
- 0d40c8e: `cotal status` starts a third faster. It no longer loads the CLI's other commands or the code that runs the daemons.
- Updated dependencies [1575ff8]
  - @cotal-ai/workspace@0.230.0
  - @cotal-ai/core@0.230.0
  - @cotal-ai/lang@0.230.0

## 0.229.1

### Patch Changes

- 18eb69c: `cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the Manager, the delivery and feedback servers, the workflow engine or the computer service. With an installed extension that adds a command of its own, such as `linear`, they load all of these as before.
- @cotal-ai/core@0.229.1
  - @cotal-ai/lang@0.229.1
  - @cotal-ai/workspace@0.229.1

## 0.229.0

### Patch Changes

- @cotal-ai/core@0.229.0
  - @cotal-ai/lang@0.229.0
  - @cotal-ai/workspace@0.229.0

## 0.228.1

### Patch Changes

- 3cf6e1e: An access edit made while the auth service enrolls a Manager's agent reaches the agent's read record. The enrollment reads the committed grant when it writes that record, and is refused when the grant is gone by then. Its answer names the shorter list if an edit took a channel from it.
- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.
- Updated dependencies [be910f8]
- Updated dependencies [9aac466]
- Updated dependencies [43fc42c]
- Updated dependencies [28f485c]
  - @cotal-ai/core@0.228.1
  - @cotal-ai/workspace@0.228.1
  - @cotal-ai/lang@0.228.1

## 0.228.0

### Patch Changes

- Updated dependencies [ee2389d]
- Updated dependencies [f974793]
  - @cotal-ai/workspace@0.228.0
  - @cotal-ai/core@0.228.0
  - @cotal-ai/lang@0.228.0

## 0.227.1

### Patch Changes

- @cotal-ai/core@0.227.1
  - @cotal-ai/lang@0.227.1
  - @cotal-ai/workspace@0.227.1

## 0.227.0

### Patch Changes

- 2c9dfc5: The internal log for channel tag changes can now move old results into an archive, so that it keeps room for new changes. This log is not in use yet.
- Updated dependencies [e212804]
- Updated dependencies [3dd94b1]
- Updated dependencies [0ceaf10]
- Updated dependencies [7c58647]
  - @cotal-ai/workspace@0.227.0
  - @cotal-ai/core@0.227.0
  - @cotal-ai/lang@0.227.0

## 0.226.0

### Patch Changes

- Updated dependencies [9f4407f]
- Updated dependencies [b559c93]
  - @cotal-ai/core@0.226.0
  - @cotal-ai/workspace@0.226.0
  - @cotal-ai/lang@0.226.0

## 0.225.0

### Patch Changes

- 2941376: Ending a platform supervisor's assignment while its material is being issued no longer leaves an active generation behind. The issuance is refused, or the end retires what it recorded.
- 257c06e: The internal log for channel tag changes can now save its current state and clear the older entries. This log is not in use yet.
- Updated dependencies [cb082b4]
  - @cotal-ai/workspace@0.225.0
  - @cotal-ai/core@0.225.0
  - @cotal-ai/lang@0.225.0

## 0.224.7

### Patch Changes

- Updated dependencies [ccfecbc]
  - @cotal-ai/core@0.224.7
  - @cotal-ai/workspace@0.224.7
  - @cotal-ai/lang@0.224.7

## 0.224.6

### Patch Changes

- 6d074e1: The list of who started an agent, which is stored on the agent's row, is now checked by one shared rule instead of two copies. For these stored rows, what is accepted and what is refused stays the same. `parseAgentStartChain` in `@cotal-ai/core` now also takes `undefined` as the agent ID, for a row that records none.
- Updated dependencies [6d074e1]
  - @cotal-ai/core@0.224.6
  - @cotal-ai/workspace@0.224.6
  - @cotal-ai/lang@0.224.6

## 0.224.5

### Patch Changes

- e44289b: A credential's recorded source is accepted only in the three forms the protocol allows: the root on its own, a chain of handles with none twice, or one session. A mixed or repeated chain, such as the root together with a session, is now refused when the credential is recorded and when the record is read. No released version writes such a chain.
- Updated dependencies [98ec88b]
- Updated dependencies [e44289b]
- Updated dependencies [74d35e0]
  - @cotal-ai/core@0.224.5
  - @cotal-ai/workspace@0.224.5
  - @cotal-ai/lang@0.224.5

## 0.224.4

### Patch Changes

- @cotal-ai/core@0.224.4
  - @cotal-ai/lang@0.224.4
  - @cotal-ai/workspace@0.224.4

## 0.224.3

### Patch Changes

- d1556c8: A space comes online on a connection where the sign-in service answers slowly. A Manager's start gave up when its sign-in proof took longer than 30 seconds, and the next start began again from nothing. It now waits up to 50 seconds. Any other request that asks for a proof still starts with the default of 30 seconds, and `COTAL_IDP_TIMEOUT_MS` still sets both.
- 8dacbe6: Before you sign out, Cotal shows which running agents will stop, in the desktop app and with `cotal logout`, and names any space it couldn’t check. If your account or the running agents change after that, nothing is stopped or signed out, and Cotal asks you to review the list again. If the desktop app can’t read the files it needs for sign-out, it offers to sign out on this computer only, with its own review.
- Updated dependencies [464d1f0]
- Updated dependencies [d1556c8]
  - @cotal-ai/core@0.224.3
  - @cotal-ai/workspace@0.224.3
  - @cotal-ai/lang@0.224.3

## 0.224.2

### Patch Changes

- @cotal-ai/core@0.224.2
  - @cotal-ai/lang@0.224.2
  - @cotal-ai/workspace@0.224.2

## 0.224.1

### Patch Changes

- Updated dependencies [5717720]
  - @cotal-ai/core@0.224.1
  - @cotal-ai/workspace@0.224.1
  - @cotal-ai/lang@0.224.1

## 0.224.0

### Patch Changes

- Updated dependencies [7e0bb8b]
  - @cotal-ai/core@0.224.0
  - @cotal-ai/workspace@0.224.0
  - @cotal-ai/lang@0.224.0

## 0.223.1

### Patch Changes

- @cotal-ai/core@0.223.1
  - @cotal-ai/lang@0.223.1
  - @cotal-ai/workspace@0.223.1

## 0.223.0

### Patch Changes

- 1e6ed18: When a sleeping agent's presence keeper cannot be shut out, the refused wake or stop says what failed.
  Before, it quoted the endpoint registration barrier: a barrier that retries, a gate that stays
  frozen, or a delivery daemon to start while that daemon was running and had refused. The registration
  barrier's own refusals keep their words.
- 050b614: Access readers now accept a stored forbid that names one agent outside the author's owner reach. Owner-reach grants to another owner's agent and owner-reach rules naming a person still refuse. A rule naming an agent nobody recorded still refuses too. Nothing stores this kind of rule yet.
- Updated dependencies [ce8cd2e]
- Updated dependencies [1e6ed18]
- Updated dependencies [81f374e]
- Updated dependencies [5875ecb]
  - @cotal-ai/core@0.223.0
  - @cotal-ai/workspace@0.223.0
  - @cotal-ai/lang@0.223.0

## 0.222.0

### Patch Changes

- 43b2afc: The sign-in service's one-minute cleanup no longer schedules another read of every unexpired sign-in record. It schedules one more read of a record it has checked, after that record has expired. Before, each unexpired record cost one broker read a minute.
- abbf8d2: When a space refuses this computer's Manager, the next step now fits the refusal. Before, every HTTP 403 told you to ask the space owner for the `supervise` scope, also when you already had it. A Manager registered to another member of the space now tells you to sign in with the account that registered it. Any other refusal tells you to ask the space owner for help with it. When a Manager starts, the manager authority names a missing scope or another member's instance in a typed `refusal` field, so the advice never depends on the wording. The field is optional. A refusal without it, such as one from a space that has not been updated yet, gets the general advice.
- f4f48df: The Cotal service on your computer no longer loses its connection to a space for good when the space says its renewal has expired before your computer's clock does. It now connects again with your saved sign-in, as it already did when your computer noticed the expiry itself. The space still checks that the computer is approved.
- 2403f74: A space's sign-in service recovers by itself when the broker doesn't answer the first time it lists its credentials or obligations. Before, that one timeout was remembered, and every later listing failed with it until the service restarted, so removing an agent or taking over its identity kept failing.
- Updated dependencies [2250445]
- Updated dependencies [07c140d]
- Updated dependencies [bd6e946]
- Updated dependencies [fea3f61]
- Updated dependencies [34a1a54]
- Updated dependencies [0695e12]
- Updated dependencies [ebaec0a]
  - @cotal-ai/workspace@0.222.0
  - @cotal-ai/core@0.222.0
  - @cotal-ai/lang@0.222.0

## 0.221.0

### Patch Changes

- a2182a8: Signing in again now renews access that has expired or is within 30 days of expiring, and keeps the same identity.
- @cotal-ai/core@0.221.0
  - @cotal-ai/lang@0.221.0
  - @cotal-ai/workspace@0.221.0

## 0.220.0

### Minor Changes

- 49f2d19: Connections are refused if a plugin channel setting changes during admission. A retry under an accepted connection name is admitted without listing authority when its recorded generation no longer matches. A connection name with no accepted row receives a new listing generation.

### Patch Changes

- Updated dependencies [1f37847]
- Updated dependencies [57572ef]
- Updated dependencies [52c5bf2]
- Updated dependencies [4fd3bac]
  - @cotal-ai/workspace@0.220.0
  - @cotal-ai/core@0.220.0
  - @cotal-ai/lang@0.220.0

## 0.219.1

### Patch Changes

- 9daecd7: Users see no change yet, because nothing calls the new code that closes a space's recorded connections after its plugin channels are switched on.
- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
  - @cotal-ai/core@0.219.1
  - @cotal-ai/workspace@0.219.1
  - @cotal-ai/lang@0.219.1

## 0.219.0

### Minor Changes

- 36573cf: Auth readers now accept enabled plugin channel records while maintenance commands keep refusing them with a typed error. The first release containing this change is the minimum release an auth server must run before any space is switched on.

### Patch Changes

- 9756b6a: Committing an agent's permanent link, and looking it up, refuse a saved winner record that is damaged.
- 2a3eb42: The auth package has pure checks for the first step of a cut-agent request: they refuse a malformed body, a field only the authority sets, a space whose cut writes are not enabled, an unset forbid-write marker, and a see, call or manage cut. Each check takes values and returns the parsed request or a refusal that says nothing was stored and why. Nothing calls these checks yet, so no grant, credential, contract row or reply changes.
- 075b33c: `cotal watch`, `cotal console` and `cotal clean history` on a user-auth space now report a refused, signed-out or unanswered view exchange as a classified refusal (`AUTH_REQUIRED`, `PERMISSION_DENIED` or `DEPENDENCY_UNAVAILABLE`) and exit 2. An exchange that answers 5xx is the dependency outage it is, never a permission denial, so a failed user-auth service is not reported as the service refusing the caller. The exit code changes from 1 to 2. `watch --json` now carries the refusal in its stream's `error` record under its code, ahead of its `end` record, instead of an uncoded `OPERATION_FAILED` record with exit 5. Without `--json`, stderr shows the standard failure report with the same sentence, its code and the space, in place of the single `✗` line. Nothing is purged or observed when the view is refused. The commands mint their views through the throwing form of the exchange, so a refusal leaves through the command kernel; the web dashboard keeps the exiting helper and its current behavior, and `down --preserve-state` is unchanged in this release. `watch` records the refusal code in telemetry and a service refusal keeps its fixed diagnostic; the console and `clean history` are hidden commands, which arm no telemetry, so they record nothing.
- Updated dependencies [36573cf]
- Updated dependencies [8a68caf]
- Updated dependencies [1f58e59]
- Updated dependencies [1e6a93f]
  - @cotal-ai/core@0.219.0
  - @cotal-ai/workspace@0.219.0
  - @cotal-ai/lang@0.219.0

## 0.218.0

### Minor Changes

- 290141e: Revoking a service owner’s or delegate’s interactive grant now ends the appointment even if the person rejoins with the same lifecycle UID. Refreshing an uninterrupted grant keeps the appointment. Upgrade grant writers and the host together. Refresh older active grants without changing their UIDs or permissions, then have owners withdraw and replace earlier appointments. Those appointments lack proof of continuity and return 403 on use.

### Patch Changes

- 66c2638: The auth package has pure reads that decide whether a person's membership admits a principal, whether an open policy change fences a principal's credential release, and whether a bound agent link is still pending. Each read takes values and returns an answer that names the failure a refusal prevents. The link authority exports firstIdentity so the pending-link read applies the same record test as the first-link fence. Nothing calls these reads yet, so no grant, credential or reply changes.
- Updated dependencies [d71a2aa]
- Updated dependencies [8097574]
  - @cotal-ai/core@0.218.0
  - @cotal-ai/workspace@0.218.0
  - @cotal-ai/lang@0.218.0

## 0.217.0

### Patch Changes

- 23c821e: The channel row compile gives a principal the rows that the access evaluator decides, for every recorded channel name and every name under the patterns the records name, and it says so when its rows cannot hold the whole decision. It returns `complete` with the rows, `partial` with the narrower rows and each pattern it left out, or `over-limit` when the patterns that can matter to the principal pass 256. A rule's subject gets every widest pattern that the evaluator allows it, including one the rule's author holds through another rule and one that is the intersection of two patterns. Under each pattern row, a deny row names every recorded name or pattern that the evaluator refuses the principal, whether or not the forbid that causes it reaches that principal. Where the evaluator allows part of a refused region, the rows cannot say it: the result is `partial`, the compile drops the wider pattern for that principal and keeps the narrower rows, and each dropped pattern is listed with its deny and the patterns the evaluator allows inside it, so a name in the dropped part that the records do not name has no row. A name that only a forbid mentions gets an exact or literal row for each principal the evaluator allows it and no pattern row covers. The compile intersects only the patterns of the grants and rules that can supply the principal, directly or through its authors, owners, spawners and the writers of the tags on it, and of the forbids that reach any of them, so a principal that nothing supplies gets no allow row whatever other principals store. That walk takes every author, owner, spawner and tag writer it reaches as holding its own access, so it can include the pattern of a rule that the evaluator does not supply, which gives no allow row but counts toward the limit. When those patterns and their intersections pass 256, that principal's compile is `over-limit` and no other principal's is. Nothing compiles credentials from rules yet, so no credential changes until a later release wires the compile in.
- 6ff131c: The access evaluator's source reader names no grant and no rule for a principal that does not hold the access it is asked about. `sourcesAt` returns empty lists unless the principal is among the holders of that action on that object, a test it makes before its own collection of the grants and rules that supply the principal, so a standing grant or a rule is never named for a principal the evaluator refuses, whether a forbid reaches it or the call names an instance nobody registered. No decision, row or credential changes, because both of its callers, the `by` list of a decision and the channel row compile, read it only after the evaluator has allowed the access.
- Updated dependencies [22d0396]
  - @cotal-ai/core@0.217.0
  - @cotal-ai/workspace@0.217.0
  - @cotal-ai/lang@0.217.0

## 0.216.0

### Minor Changes

- e870dff: Service owners can appoint a person to manage caller grants for their services. An appointment does not give the person permission to use a service.

### Patch Changes

- @cotal-ai/core@0.216.0
  - @cotal-ai/lang@0.216.0
  - @cotal-ai/workspace@0.216.0

## 0.215.0

### Minor Changes

- d751603: The authority can keep an agent's start chain in its own create-only record. A first link writes `agentchain.<agentUid>` as `{ v: 1, agentUid, startChain }` before it writes the identity record, and the link commits when its winner row is recorded after both. A first link is checked against its ID's reservation, the identity row and the chain row at commit, before its chain, identity and winner rows are written. A first link that is refused there leaves the proof pin, reservation, journal and binding it wrote when it was reserved and bound. A later link never rewrites the chain record. Core exports the record's key and strict parsers, and auth gains a reader that returns the recorded chain once the first link's winner row is recorded, whichever link is current later, and a check that a managed row's chain equals the record. Nothing writes one yet in a running space: a bound link still waits for the link switch, which this release refuses.
- 27823df: The tag store's head can hold space owners and the records of a cut, which nothing writes or reads yet. The head gains two optional fields: `owners`, a flag per person beside `members`, and `cut`, with the rule, receipt, intent, enforcement and end records and the two enablement marks. A head that carries neither is read and written exactly as before, and a log refuses a genesis head that carries either. The records have closed parsers, key builders and pure append builders, and the policy revision that tag saves raise now comes from one shared helper.

### Patch Changes

- 2aa2b3f: The access evaluator now decides a `call` action, and the credential builder can lower a `call` forbid to broker rows. A forbid on one endpoint instance and its commands becomes a publish deny on every request form that can reach it: the class, scatter and instance rails on both rail versions, and the journal subject. The allow rows those denies cover are dropped, because a deny on a class form cannot name one instance and the queue group routes it to any. The `callForbids` option of `permissionsFor` carries the forbids, only the profiles whose credential holds endpoint request rows accept it, a value that is no array or forbids that leave no publish allow row are refused, and a mint without it is byte for byte what it was. Nothing passes the option yet, so no credential changes until a later release wires it in.
- b9387be: The auth service's sealed ledger scanner can now read every credential row of a space and every link journal of one agent ID. Each is one more closed read over the same frozen scanner, with its filter forced from a validated id, and nothing in a serving path calls either yet. Each row is classified by the UID reservation of its lifecycle: a service reservation yields a typed service root checked against that reservation, and an ordinary reservation yields a root row when its lineage is exactly the root, or a descendant row when it is a duplicate-free handle chain or one session credential. Any other lineage, a marker, an unparseable row or a row whose key does not rebuild refuses with `failed-precondition`, except the empty marker a per-key expiry leaves under `cred.`, which is skipped.
- Updated dependencies [d751603]
- Updated dependencies [9c0b435]
- Updated dependencies [5b65223]
- Updated dependencies [90bf2de]
- Updated dependencies [2aa2b3f]
- Updated dependencies [0455e35]
- Updated dependencies [b03dc27]
- Updated dependencies [41c1410]
  - @cotal-ai/core@0.215.0
  - @cotal-ai/workspace@0.215.0
  - @cotal-ai/lang@0.215.0

## 0.214.0

### Patch Changes

- Updated dependencies [987541f]
  - @cotal-ai/core@0.214.0
  - @cotal-ai/workspace@0.214.0
  - @cotal-ai/lang@0.214.0

## 0.213.2

### Patch Changes

- Updated dependencies [f1b7f41]
- Updated dependencies [d72df61]
  - @cotal-ai/core@0.213.2
  - @cotal-ai/workspace@0.213.2
  - @cotal-ai/lang@0.213.2

## 0.213.1

### Patch Changes

- Updated dependencies [39bc23e]
- Updated dependencies [8f5e1a6]
  - @cotal-ai/core@0.213.1
  - @cotal-ai/workspace@0.213.1
  - @cotal-ai/lang@0.213.1

## 0.213.0

### Patch Changes

- 19f280f: Access decisions now include the rule IDs and base grants that explain why access was granted or forbidden.
- 04b545b: A credential-ledger write the broker refuses is reported as refused, not as ambiguous.
  
  The endpoint-serve credential ledger answered every failed write that was not a lost CAS with
  `unavailable` and the words "is ambiguous", which for most failures is true: a timeout or a dropped
  connection leaves a write that may have landed, and the caller should retry. A publish the
  connection's grant does not carry is the opposite. The message never reached the stream, so nothing
  was written, and a retry cannot change it, because a grant does not move under a retrying caller.
  
  Measured on a real broker: the session expiry sweep's serving-half revoke was refused with
  `Permissions Violation for Publish` and reported as "is ambiguous; the barrier retries", so a
  barrier reading its own error text retries a permanent wall for as long as it runs.
  
  Such a write now answers `permission-denied` with the outcome `not-executed`, and says that the
  grant does not carry the subject and a retry cannot change it. Every other failure keeps the
  wording it had. This covers the nine ledger write sites in core and the auth gate touch, which
  share one classifier so the two cannot word the same refusal differently.
- 8f95890: Add internal discovery decision receipts and registry close acknowledgements for isolated testing.
  
  Discovery writes remain off in production. This adds neither production store wiring nor an owner-control route or CLI command.
- 45a5a0b: Prepare credential mints for registry resolution without changing the grants issued today. The dormant mint path binds `resolve` to an agent's listing generation and keeps class `describe` for the five reserved endpoints.
- Updated dependencies [dac9ca7]
- Updated dependencies [04b545b]
- Updated dependencies [45a5a0b]
- Updated dependencies [f8873a2]
  - @cotal-ai/core@0.213.0
  - @cotal-ai/workspace@0.213.0
  - @cotal-ai/lang@0.213.0

## 0.212.0

### Minor Changes

- 6fef5ff: The auth package's duplicate session redemption seam is retired. It had no production caller and bound its session rows to the auth store, which holds no session rows. `sessionRedemptionHooks`, `sweepSessions` and `reconcileSessionForTakeover` are gone; `sweepSessionStore` carries the §13.6 backstop, with the properties the old suite pinned ported onto it. A §13.1 barrier now refuses a session-derived credential row in a lifecycle's own family rather than reconciling one, because the retired seam was the only writer of that shape. `closeSession` takes the auth store and the sessions store and builds its ledger for one serving instance itself, instead of accepting a ledger a caller could bond to the wrong bucket. `startAuthService` declares the `log` sink its implementation already read.

### Patch Changes

- 05252ef: A Manager now writes each session's ledger row under its own serving instance, and its session-ledger credential may no longer write another Manager's row. The credential held a one-token `session.*` grant, so any Manager in a space could overwrite any session's row, a peer's included. It is now also pinned to `session.<instanceId>.*` for the instance it was minted for, and the profile refuses to mint without that pin. The pin comes from the registration's own instance rather than from any new request field, and the one-token grant stays beside it while the unscoped key is still in use, so a Manager of an earlier release keeps working against an updated auth service. The session claim the exchange stamps carries the row's own serving instance rather than the caller's, so the callout re-checks the same row the exchange read.
- Updated dependencies [beeea77]
- Updated dependencies [05252ef]
  - @cotal-ai/core@0.212.0
  - @cotal-ai/workspace@0.212.0
  - @cotal-ai/lang@0.212.0

## 0.211.3

### Patch Changes

- Updated dependencies [933fd47]
  - @cotal-ai/core@0.211.3
  - @cotal-ai/workspace@0.211.3
  - @cotal-ai/lang@0.211.3

## 0.211.2

### Patch Changes

- c6bea2f: Keep a credential's history and stream reads inside the channels its read policy allows, when an issuer passes the channel-policy inputs. A pinned history create that overlaps a read forbid is omitted and its name is returned for a trusted reader, the delivery bind follows the reads a credential keeps, and an observer or admin given the new `governedRead` input holds only its own history readers and one create per allowed channel. No caller passes these inputs yet, so minted credentials are unchanged.
- 98a28ff: Add the presence check needed to confirm that an endpoint visibility change is in force. The check names old serving credentials that still need verified eviction and requires repeated clean roster reads over six seconds. Tests also check that serving credentials have no presence write grants. This does not activate endpoint visibility rules or change existing grants.
- 41a52a1: Prepare registry hosts to honor a recorded discovery Stop in spaces without policy. The read side uses only receipts for the current space birth and refuses listings when the decision cannot be read. The shipped deployment does not yet read or write discovery receipts.
- d62340c: The auth service now ends sessions that ran out of time. A session is normally closed by the manager serving it; when that manager crashed, was killed or lost its connection, nothing collected the session and both of its per-session credentials stayed presentable until they expired on their own. Every 30 seconds the service walks the session store, sets an expired row to `expired`, revokes both credentials, and retries a credential whose revoke failed on a later pass. It walks with the leader-served stream read and creates no consumer, re-reads each key before acting on it, pins each write to that revision, and never deletes a row. The idle-work census reads the same store, so a space with live or uncollected sessions is no longer reported as settled. SPEC 13.6, 13.9 and 13.12 named the auth store for these rows and now name the dedicated sessions store, which is where they have been written.
- 3955078: On a user-auth space, the exchange now verifies a presented session grant against the signing anchors the serving Manager publishes in its service status, and takes the session's holder from the signed grant. A session row rewritten to name another owner no longer issues a bearer for a Manager that publishes anchors. Restart each Manager after updating. A Manager that has not restarted since updating publishes none and is still decided on the row alone. A later minor release removes the row-only path. A Manager now throws instead of signing a grant under a key whose anchor its status does not carry.
- 3fc07ff: A terminal session's ledger row has a second key under the instance that serves it, `session.<instanceId>.<sessionId>`. The exchange, the callout and the session-connection sweep read that key first where they know the serving instance, and read the older `session.<sessionId>` only where the scoped key has never been written. A deleted scoped row ends the session instead of sending the read to the older key, and a row stored under a scoped key must name that key's instance. The `session-caller` claim gains an optional `instanceId`. Nothing writes the new key yet, so no session is accepted or refused differently after this change.
- Updated dependencies [c6bea2f]
- Updated dependencies [98a28ff]
- Updated dependencies [41a52a1]
- Updated dependencies [0eff7a2]
- Updated dependencies [3eb96a9]
- Updated dependencies [d62340c]
- Updated dependencies [3fc07ff]
  - @cotal-ai/core@0.211.2
  - @cotal-ai/workspace@0.211.2
  - @cotal-ai/lang@0.211.2

## 0.211.1

### Patch Changes

- 8566bf0: Session redemption now refuses a ledger row that names another session than the key it is stored at. The exchange and the callout read the row at `session.<sessionId>` for the presented session and stamped the `sessionId` the row named, so a row rewritten to name another session gave its holder a `session-caller` bearer for that other session. Both now refuse such a row and stamp the presented `sessionId`. The SPEC states the rule with the `session-caller` view.
- f88b090: The session-connection sweep now evicts a connection whose session row was rewritten to name another holder or session. It used to drop the connection's receipt and leave the connection open. The eviction targets come from the receipt alone, and the receipt is removed only after the eviction is verified.
- @cotal-ai/core@0.211.1
  - @cotal-ai/lang@0.211.1
  - @cotal-ai/workspace@0.211.1

## 0.211.0

### Patch Changes

- 0a87edb: Add the channel-policy inputs an issuer uses to lower access rules into an agent's channel rows, and the auth compile that produces them. No caller passes them yet, so minted credentials are unchanged. SPEC §15.4 now states that, when access rules are compiled into a principal's rows, an exact `events.<owner>.<actor>` grant confers that actor's payload reads only to a principal with payload authority over it, and that a channel-side tag, a pattern or `same` never does.
- 7a4c1be: A restarted conversation takes its approval back when the computer's sign-in is older than its saved expiry time. The saved expiry is advisory: once it has passed, the connector asks the provider, and only the provider's refusal ends the sign-in. Before this, such a sign-in made every new approval one that could not be resumed, with no message, so each restart asked the person again. A pending request now says before the person decides when its approval will not survive a restart, and names the sign-in command with the space's provider address. If the sign-in arrives while the request is pending, the next `cotal_connect` replaces the request with one that can be resumed, unless the person has already approved it. The message for a saved approval with no resume proof now names the cause.
- Updated dependencies [0a87edb]
- Updated dependencies [7a4c1be]
- Updated dependencies [e7f2c9f]
  - @cotal-ai/core@0.211.0
  - @cotal-ai/workspace@0.211.0
  - @cotal-ai/lang@0.211.0

## 0.210.0

### Minor Changes

- 773f5f9: A computer's owner can use the dedicated `agent-apps` scope to read installed harness versions from its hosted Manager. The read checks the running service and does not check sign-in or change any applications.

### Patch Changes

- 7b4ee24: The listing release fence now awaits the connect recheck, so a listing whose parent edge breaks before it commits is refused cleanly. readAcceptedRow reads the Direct Get status code: a missing row is refused as permission-denied, and any other failed read or an empty body throws instead of a JSON parse error.
- 73f6480: Report an incomplete idle-work observation when the ordinary reader cannot rule out pending plugin delivery. Leave disabled plugin history untouched.
- 3c38fe9: Signed-in endpoints can list their current grants after `CotalEndpoint.reconnect()` even when the bearer has not changed.
- a2cc2ef: A spawn from an agent whose recorded parent link no longer verifies is refused when it asks for `tags`. That agent is already issued its scope without `tags`, and it could still hand `tags` to a new child. A spawn without `tags` enrolls as before.
- Updated dependencies [7b4ee24]
- Updated dependencies [8251589]
- Updated dependencies [773f5f9]
- Updated dependencies [b7d4322]
- Updated dependencies [97eb66a]
- Updated dependencies [5c12727]
- Updated dependencies [3c38fe9]
- Updated dependencies [512a84d]
  - @cotal-ai/core@0.210.0
  - @cotal-ai/workspace@0.210.0
  - @cotal-ai/lang@0.210.0

## 0.209.0

### Patch Changes

- Updated dependencies [10cf0e7]
  - @cotal-ai/core@0.209.0
  - @cotal-ai/workspace@0.209.0
  - @cotal-ai/lang@0.209.0

## 0.208.0

### Minor Changes

- 1c0b6a9: Agents whose recorded parent link no longer verifies lose the rights that needed the link, today agent label writes, and keep their other access. This holds at the exchange, at a conversation resume check, at the connect gate and at the credential mint, and it applies to agents enrolled before this release, on stock and on Cloud. An agent whose link is broken can still spawn: its child enrolls as an unattested row with no recorded link, as a child of a name-only parent does, and is not refused. The enrollment verify door also reports `attested`, only when a commit could succeed, and takes one optional `commit: { lifecycleUid, narrower? }`, which writes the attested child through the one attested write and answers `final` to provision from. Every refused commit answers `{ error, code, state }`, a `narrower` value of the wrong type is a 400, and the one function that consumes a child handoff serves both enrollments.

### Patch Changes

- 2dfb6eb: A chat session now stays valid when its parent's root credential is rotated by a pure widening, and ends when any other reissue rotates it. The session's parent pin records a digest of the parent head without its root stamp and the id of the parent's root credential. The check accepts a newer head revision only when that digest still matches and the pinned root row is still active, which a pure widening keeps and every other reissue revokes.
- 6d6298a: A managed agent now records who started it. A launch by a person records that person. A launch by an agent records that agent followed by its own start chain. A launch without a starter records an empty list. If the starting agent lacks a permanent ID or a recorded chain, the new agent’s chain stays unknown. The authority records the chain once. A readiness check flags live managed agents with unknown chains before access rules can be enabled.
- df67df5: Add private storage for channel and person tags. Each stored change commits the assignments, revision, audit entries and replayable operation result together.
- 3321862: The auth callout now records every connection it admits in user mode, so a credential's live connections can be found later. Each one gets a create-only `conn.<lifecycleUid>.<credentialId>.<serverId>.<cid>` row in the auth store with a lifetime no shorter than the connection's JWT, and a failed write refuses the connect. The service endpoint arm records its connection too, under its native root credential. The auth service and the callout replica write the rows from their existing store connections, and the service callout writer writes the service endpoint rows. Those three connections gain create access to the `conn.` family, and binding the lifecycle registry now refuses a broker below NATS 2.12, which the per-row lifetime needs.
- 2dfb6eb: A same-lifecycle credential reissue in a policy-enabled space can now rotate the lifecycle's root credential, and nothing calls it yet. The head moves its current root id by a revision-pinned compare-and-swap before the replacement is released, and any change other than a pure widening revokes the superseded root rows without dropping a live connection. The core export `headRotateCurrentRootCredential` takes a `headRevision`, the revision of the head read the caller decided on, and refuses with a conflict when the head is at another revision.
- Updated dependencies [a9168b0]
- Updated dependencies [ba56fe0]
- Updated dependencies [9d53c6a]
- Updated dependencies [3321862]
- Updated dependencies [2dfb6eb]
- Updated dependencies [3f28695]
  - @cotal-ai/core@0.208.0
  - @cotal-ai/workspace@0.208.0
  - @cotal-ai/lang@0.208.0

## 0.207.0

### Minor Changes

- 3ebb9b0: ledgerAuthorizeConnect and ledgerAclResolver in @cotal-ai/auth take a link reader as a required second argument and return promises, so callers await them, and the auth callout accepts an optional link reader that admits a linked agent's bearer only while its link holds.
  
  The reader reads the link from the space's authority store on every check, at the connect and again at the mint. A callout with no reader refuses every bearer that carries a permanent agent ID, as before. A link that cannot be read is refused, and the callout's reply to the broker then says only "agent link could not be read". `NO_AGENT_LINKS` is a reader for a composition with no permanent agent links.
- 97c112d: A Manager-started agent can now add, set and remove one channel's display labels with its own credential under an existing `tags` grant, when every start in its chain is an issued spawn that traces back to a person's own signed-in session and each link holds `tags` and covers that channel. This widens who may edit under a grant that already exists: until now only a person's own signed-in session could.
  
  Started agents still cannot list display labels, and connected chats still cannot use these commands. Every other agent gets the same refusal as before.

### Patch Changes

- 85792b6: A connect that is refused because its actor grant could not be read answers "actor grant could not be read". The auth callout's own log line keeps the cause.
- bdb42dd: A hosted run cancel that the issuing host refuses before it does anything reaches the caller as permission-denied with nothing executed.
  
  The refusal names no cause, so an unknown run and an unauthorized caller read the same.
- ba24fcd: Periodic sign-in cleanup skips expired service receipts it has already checked. It keeps the receipts and checks live and newly written evidence on each walk.
- 13b2d8f: A hosted workflow run is resumed by the caller that started it. A resume from another caller is refused with the words `run <id> was started by another caller. Resume it from the caller that started it, or start the run again.` A Manager that restarts leaves a run started with `--local` to its starter, who resumes it from a terminal with `cotal run resume <run> --local`. For a signed in user or an agent, the same caller means the same actor and the same lifecycle. For the operator of a static mesh, it means the same actor, because each operator command gets a new lifecycle.
- Updated dependencies [f13a693]
- Updated dependencies [54b1997]
- Updated dependencies [5cd8aaf]
- Updated dependencies [468a21c]
- Updated dependencies [bcab779]
- Updated dependencies [8f40ec2]
- Updated dependencies [4d562ac]
- Updated dependencies [7203267]
- Updated dependencies [2eb83f3]
- Updated dependencies [2e29a61]
- Updated dependencies [d3239b7]
- Updated dependencies [4545803]
- Updated dependencies [0fd8187]
- Updated dependencies [c41bdc4]
- Updated dependencies [2f0ad18]
- Updated dependencies [462f37c]
- Updated dependencies [bb13bb7]
- Updated dependencies [abfc6d7]
- Updated dependencies [bd30212]
  - @cotal-ai/core@0.207.0
  - @cotal-ai/workspace@0.207.0
  - @cotal-ai/lang@0.207.0

## 0.206.0

### Minor Changes

- 29b892a: Hosted retained-agent validation now returns typed refusals for revoked, retired, superseded and unknown lifecycles so a Manager can tell a permanently invalid seat apart from a damaged local token or a transient registry fault.

### Patch Changes

- Updated dependencies [d440d6a]
- Updated dependencies [7c4515f]
- Updated dependencies [f17d698]
- Updated dependencies [29b892a]
- Updated dependencies [719af3c]
  - @cotal-ai/workspace@0.206.0
  - @cotal-ai/core@0.206.0
  - @cotal-ai/lang@0.206.0

## 0.205.2

### Patch Changes

- 2ab1231: The auth service's fence line now names the class of the last error its lost connection reported at close. It appends "Last connection error class: <class>." with authorization, authentication-expired, protocol, socket with a known socket code (or plain socket) or none, read from the error's type or code and never its text. That error can be older than the close itself, so the class is a lead for the next report and no proof of what closed the connection.
- 2ab1231: An auth service whose registry registration connection closes now fences and shuts down cleanly instead of keeping its plane claim held. A closed registration connection fences the plane through the registry's own failure path. A stop whose exited status write was lost with that connection logs that the status is unconfirmed and still closes the connection and releases the claim; any other exited write failure still fails the stop and keeps the claim held.
- 2ab1231: The auth service now stops instead of staying up with a broker connection it can no longer use. Its standing authority connections reconnect without limit, but the broker client still closes one after repeated authorization errors, and the service then kept answering `/health` while every mint failed with "closed connection". When the mint writer, remote-manager issuer, barrier, service callout writer, display-label or auth-admin connection ends closed, the plane fences as it does when a scanner connection is lost: requests refuse as unavailable, a single-space service exits non-zero and a hosted lane closes. Service host discovery keeps its existing closed state.
- Updated dependencies [7c0e519]
- Updated dependencies [64df901]
- Updated dependencies [10f5d38]
  - @cotal-ai/workspace@0.205.2
  - @cotal-ai/core@0.205.2
  - @cotal-ai/lang@0.205.2

## 0.205.1

### Patch Changes

- Updated dependencies [e167d8e]
- Updated dependencies [9c0ee4d]
  - @cotal-ai/core@0.205.1
  - @cotal-ai/workspace@0.205.1
  - @cotal-ai/lang@0.205.1

## 0.205.0

### Patch Changes

- Updated dependencies [ac4e910]
  - @cotal-ai/core@0.205.0
  - @cotal-ai/workspace@0.205.0
  - @cotal-ai/lang@0.205.0

## 0.204.0

### Patch Changes

- Updated dependencies [98e6b79]
  - @cotal-ai/core@0.204.0
  - @cotal-ai/workspace@0.204.0
  - @cotal-ai/lang@0.204.0

## 0.203.6

### Patch Changes

- @cotal-ai/core@0.203.6
  - @cotal-ai/lang@0.203.6
  - @cotal-ai/workspace@0.203.6

## 0.203.5

### Patch Changes

- Updated dependencies [e2b2354]
  - @cotal-ai/core@0.203.5
  - @cotal-ai/workspace@0.203.5
  - @cotal-ai/lang@0.203.5

## 0.203.4

### Patch Changes

- 1a0f8f3: Every root credential mint or reuse in a user-auth space now makes one extra read of the space's authority store, and agent links stay off. A lifecycle whose agent-link binding key holds a deletion marker, or whose authority store cannot be read, is refused before anything is issued.
- Updated dependencies [e4f71bc]
  - @cotal-ai/core@0.203.4
  - @cotal-ai/workspace@0.203.4
  - @cotal-ai/lang@0.203.4

## 0.203.3

### Patch Changes

- @cotal-ai/core@0.203.3
  - @cotal-ai/lang@0.203.3
  - @cotal-ai/workspace@0.203.3

## 0.203.2

### Patch Changes

- Updated dependencies [7758150]
  - @cotal-ai/core@0.203.2
  - @cotal-ai/workspace@0.203.2
  - @cotal-ai/lang@0.203.2

## 0.203.1

### Patch Changes

- 40d5315: A command waiting for another process to finish refreshing the space catalog now says so. It prints `waiting for another cotal command (pid <id>) to finish refreshing the space catalog` once on stderr, then waits up to 30 seconds as before.
- Updated dependencies [0a5a392]
- Updated dependencies [397cb36]
- Updated dependencies [c7bf595]
  - @cotal-ai/core@0.203.1
  - @cotal-ai/workspace@0.203.1
  - @cotal-ai/lang@0.203.1

## 0.203.0

### Patch Changes

- fb83f4f: `cotal update` no longer fails with a false "did not answer the continuity exchange" message when the check of hosted Managers, or a stop-agents prompt, takes more than two minutes. Each credential exchange now gets its own two-minute retry budget, so time spent reading other Managers or answering a prompt no longer counts against it. When the sign-in service does not hand out its login proof in time, the update now names the sign-in service instead of blaming the exchange host, which never received a request. The update also prints how many hosted Managers it is checking and each agent it stops.
- Updated dependencies [a4a0469]
- Updated dependencies [0c14c06]
  - @cotal-ai/workspace@0.203.0
  - @cotal-ai/core@0.203.0
  - @cotal-ai/lang@0.203.0

## 0.202.8

### Patch Changes

- Updated dependencies [3132fa1]
  - @cotal-ai/core@0.202.8
  - @cotal-ai/workspace@0.202.8
  - @cotal-ai/lang@0.202.8

## 0.202.7

### Patch Changes

- Updated dependencies [4644446]
  - @cotal-ai/core@0.202.7
  - @cotal-ai/workspace@0.202.7
  - @cotal-ai/lang@0.202.7

## 0.202.6

### Patch Changes

- 6c315c6: An idle space no longer makes the auth service and its callout replicas send a failing read to the broker every second.
  
  The session connection sweep now reads the auth stream's position first and walks the receipts only when that position moved, the last walk met a receipt or has not reached the end, a retry is pending, or the position could not be read. A space with no receipt costs one successful stream info read per second for each process instead of one read answered "no message found". Only an empty walk that started at sequence 1 of the same stream and ran to the end lets the sweep skip the walk. A stream whose creation time changed, or a last sequence lower than the last one read, restarts the walk at sequence 1. A stream restored with the same creation time and a higher sequence is not detected this way. A failed position read is not an empty pass and does not stop the walk. A live receipt keeps its session read on every pass.
- Updated dependencies [1d05ce5]
  - @cotal-ai/core@0.202.6
  - @cotal-ai/workspace@0.202.6
  - @cotal-ai/lang@0.202.6

## 0.202.5

### Patch Changes

- @cotal-ai/core@0.202.5
  - @cotal-ai/lang@0.202.5
  - @cotal-ai/workspace@0.202.5

## 0.202.4

### Patch Changes

- Updated dependencies [892f704]
- Updated dependencies [bb14cb5]
- Updated dependencies [76998d2]
  - @cotal-ai/core@0.202.4
  - @cotal-ai/workspace@0.202.4
  - @cotal-ai/lang@0.202.4

## 0.202.3

### Patch Changes

- @cotal-ai/core@0.202.3
  - @cotal-ai/lang@0.202.3
  - @cotal-ai/workspace@0.202.3

## 0.202.2

### Patch Changes

- @cotal-ai/core@0.202.2
  - @cotal-ai/lang@0.202.2
  - @cotal-ai/workspace@0.202.2

## 0.202.1

### Patch Changes

- Updated dependencies [ebe7144]
  - @cotal-ai/core@0.202.1
  - @cotal-ai/workspace@0.202.1
  - @cotal-ai/lang@0.202.1

## 0.202.0

### Patch Changes

- Updated dependencies [13a4a64]
- Updated dependencies [697bde4]
- Updated dependencies [5699a4b]
- Updated dependencies [454dbb0]
- Updated dependencies [6ca5463]
  - @cotal-ai/core@0.202.0
  - @cotal-ai/workspace@0.202.0
  - @cotal-ai/lang@0.202.0

## 0.201.1

### Patch Changes

- @cotal-ai/core@0.201.1
  - @cotal-ai/lang@0.201.1
  - @cotal-ai/workspace@0.201.1

## 0.201.0

### Patch Changes

- Updated dependencies [19f1411]
- Updated dependencies [19f1411]
  - @cotal-ai/lang@0.201.0
  - @cotal-ai/core@0.201.0
  - @cotal-ai/workspace@0.201.0

## 0.200.0

### Minor Changes

- 4116e42: Add shared display labels for channels on user-auth meshes. People can list and edit labels from their own signed-in web or terminal sessions. Started agents and connected chats cannot yet use these commands.
  
  A signed-in browser can call the auth endpoint's label commands with its own session and build-time validators.
  After a restore, signed-in readers see the restored labels and their recorded cut when available. The restored label store is read-only.
  Channel purge checks the signed-in caller's purge right and clears labels before removing history or metadata. A restored space refuses purges of channels with saved labels.
  A channel-purger credentials file minted by an earlier release must be minted again only when the purge is run without the space's signing material at hand.
  While plain `cotal up` serves the live listener of a restore that an earlier release began, display labels are off for that space and refuse reads, edits and purges by name until the mesh is stopped and started once.
  An embedder that calls the channel clear on a user-auth space must now pass the signed-in session bearer as `labelDiscoveryBearer`: a purge with only the channel-purger bearer refuses by name before anything is removed.
  `cotal actor grant --full` now includes `tags` for people, existing rows keep their scope, and the default persona is unchanged.
  A channel purge of a name that never existed on a user-auth space writes no label row: the command line refuses it as an unknown channel, the dashboard's delete answers that there were no labels to clear, and the console's delete answers success with no messages purged.

### Patch Changes

- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
  - @cotal-ai/core@0.200.0
  - @cotal-ai/workspace@0.200.0
  - @cotal-ai/lang@0.200.0

## 0.199.7

### Patch Changes

- Updated dependencies [a368b45]
- Updated dependencies [859632f]
  - @cotal-ai/workspace@0.199.7
  - @cotal-ai/lang@0.199.7
  - @cotal-ai/core@0.199.7

## 0.199.6

### Patch Changes

- 2c7b014: The sign-in exchange no longer follows redirects. When the auth service or the pinned exchange answers with a redirect, sign-in stops and names the address it was sent to, and nothing is sent there. Every other answer is handled as before.
- 2c7b014: Signing in, refreshing a sign-in proof and retiring an actor's lifecycle no longer follow redirects from the provider or the auth service. A redirect from the provider's token or device routes stops the request and names the status and the address it was given, and so does one from the retirement request, which reports its outcome as unknown. Every other answer is handled as before.
- Updated dependencies [5af2e10]
- Updated dependencies [b6152ec]
  - @cotal-ai/workspace@0.199.6
  - @cotal-ai/core@0.199.6
  - @cotal-ai/lang@0.199.6

## 0.199.5

### Patch Changes

- b9a2ed0: A seat's sign-in exchange survives the auth service holding its first request for about 15 seconds, for example while a backend restarts. `cotal agent-bearer` sends the same request once more to the same address when the first attempt times out, after a pause of one to two seconds, or when it is answered 503 with a `Retry-After` of 1 to 10 whole seconds, after that pause. That is one retry in all, and the two attempts and the pause take at most 28 seconds, inside the 30 seconds its callers allow. A refused connection, any other answer, including a rate limit, a 502 and a 503 without a usable `Retry-After`, and a malformed answer still fail on the first attempt as before.
- Updated dependencies [57e13bb]
- Updated dependencies [dd49032]
- Updated dependencies [c6c41ed]
  - @cotal-ai/workspace@0.199.5
  - @cotal-ai/core@0.199.5
  - @cotal-ai/lang@0.199.5

## 0.199.4

### Patch Changes

- @cotal-ai/core@0.199.4
  - @cotal-ai/lang@0.199.4
  - @cotal-ai/workspace@0.199.4

## 0.199.3

### Patch Changes

- e375c43: The auth service now refuses a Manager prepare request for an instance that has been retired.
- @cotal-ai/core@0.199.3
  - @cotal-ai/lang@0.199.3
  - @cotal-ai/workspace@0.199.3

## 0.199.2

### Patch Changes

- 7567943: The auth service now refuses a Manager prepare request for an instance registered by another member.
- Updated dependencies [72caf00]
  - @cotal-ai/core@0.199.2
  - @cotal-ai/workspace@0.199.2
  - @cotal-ai/lang@0.199.2

## 0.199.1

### Patch Changes

- @cotal-ai/core@0.199.1
  - @cotal-ai/lang@0.199.1
  - @cotal-ai/workspace@0.199.1

## 0.199.0

### Patch Changes

- ffcbab5: Retry a busy local catalog cache save once without repeating the provider request or registry update. If the file remains busy, report the failed save instead of an unknown command outcome.
- 57a3296: Auth records the original parent grant and the delegation ceiling for eligible hosted starts, and an admitted start can create only one attested grant. Starts without usable evidence keep their existing grant format.
- c12b8d9: Cotal refuses connections that rely on a permanent agent link it cannot verify.
- eafa6c1: Auth refuses legacy bearer exchanges for grants that carry a permanent agent link before creating a root credential.
- f103cb0: Cotal retries ending saved conversations before sign-out and checks pending cleanup the next time you sign in to the same account.
- ffcbab5: When no catalog refresh succeeds, print a runnable sync retry that keeps the selected account and output format.
- Updated dependencies [285794c]
- Updated dependencies [82d5a36]
- Updated dependencies [ffcbab5]
- Updated dependencies [f103cb0]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [301e213]
  - @cotal-ai/core@0.199.0
  - @cotal-ai/workspace@0.199.0
  - @cotal-ai/lang@0.199.0

## 0.198.0

### Patch Changes

- b76ff3f: Desktop keeps an in-progress sign-in available from Home and lets you retry when the sign-in service doesn't answer.
- e088aa7: Repair can restore a space's connection to this computer when an old registration blocks it. Cotal checks that the old registration is gone before replacing the local identity, and leaves registrations it cannot verify in place.
- 261d0ba: Sign-out reports make clear when spaces were removed from this computer.
- 3ca0795: Desktop reports when saved conversation access could not be retired at sign-out. Cotal refuses redirects from the provider's sign-out endpoint and keeps the local sign-in if revocation was not confirmed.
- Updated dependencies [b8f0fef]
- Updated dependencies [1ec212a]
- Updated dependencies [8d7f825]
- Updated dependencies [edb6664]
- Updated dependencies [b05210b]
- Updated dependencies [012a127]
- Updated dependencies [d0a69e4]
  - @cotal-ai/core@0.198.0
  - @cotal-ai/workspace@0.198.0
  - @cotal-ai/lang@0.198.0

## 0.197.1

### Patch Changes

- Updated dependencies [31d0d96]
  - @cotal-ai/workspace@0.197.1
  - @cotal-ai/core@0.197.1
  - @cotal-ai/lang@0.197.1

## 0.197.0

### Patch Changes

- 9b96efc: Managed siblings can receive different service endpoint commands when their ancestors hold covering grants. Grant planning records a covering set that shares the same exact ancestor grants and rechecks those grants before recording the new policy.
- Updated dependencies [7f8807b]
- Updated dependencies [fd2b793]
- Updated dependencies [40c86bb]
- Updated dependencies [1b4c40a]
- Updated dependencies [9240325]
  - @cotal-ai/workspace@0.197.0
  - @cotal-ai/core@0.197.0
  - @cotal-ai/lang@0.197.0

## 0.196.0

### Patch Changes

- 182dd48: The daemon keeps answering status requests while a space catalog refresh waits for another process to release the catalog lock.
- Updated dependencies [e416666]
- Updated dependencies [2f42199]
- Updated dependencies [d094b0c]
- Updated dependencies [5b11c07]
- Updated dependencies [241fb0c]
- Updated dependencies [b93a11e]
- Updated dependencies [025ae27]
- Updated dependencies [16079b6]
- Updated dependencies [b16c75e]
  - @cotal-ai/core@0.196.0
  - @cotal-ai/workspace@0.196.0
  - @cotal-ai/lang@0.196.0

## 0.195.0

### Patch Changes

- 2b058ea: The auth service keeps sweeping expired chat sessions when it finds an unreadable or invalid session file. It logs the refused file and continues with the remaining sessions.
  If the session directory itself is unreadable, the sweep reports the error and continues checking holder indexes and quotas.
- Updated dependencies [2d95004]
  - @cotal-ai/workspace@0.195.0
  - @cotal-ai/core@0.195.0
  - @cotal-ai/lang@0.195.0

## 0.194.0

### Patch Changes

- dfc735d: Signing out now reports when a newer login was kept and preserves the daemon's saved account space records. The CLI and desktop explain that the newer sign-in was kept.
- 40dbfb0: Keep running agents and their hosted Managers connected when the Linux background service activates an installed update or recovers from a crash. Status shows the version of each retained Manager. The desktop app can use compatible controls while an older background service waits for its agents to finish.
  
  Signing out on this computer stops its hosted Managers without revoking remote registrations. Explicitly enable the space again to resume hosting after a local sign-out.
  
  A slow Linux Manager launch has the same identity wait as the Manager startup budget. If identity arrives after that wait, the daemon can adopt the original unit without another setup command.
- c6a5438: Manager embeddings can put idle Pi seats to sleep and wake them under the same lifecycle. Sleeping seats keep their name and queued messages across Manager restarts without occupying a live seat slot. User-auth sleep checks the retained root expiry before it touches the seat.
- Updated dependencies [bd423aa]
- Updated dependencies [d60d6d3]
- Updated dependencies [4bafe54]
- Updated dependencies [40dbfb0]
- Updated dependencies [210c1b4]
- Updated dependencies [ae8b47f]
- Updated dependencies [5ef9fd0]
- Updated dependencies [e7587ef]
- Updated dependencies [672f458]
- Updated dependencies [c6a5438]
- Updated dependencies [2a5e1d9]
  - @cotal-ai/workspace@0.194.0
  - @cotal-ai/core@0.194.0
  - @cotal-ai/lang@0.194.0

## 0.193.1

### Patch Changes

- Updated dependencies [5076c22]
  - @cotal-ai/workspace@0.193.1
  - @cotal-ai/core@0.193.1
  - @cotal-ai/lang@0.193.1

## 0.193.0

### Patch Changes

- ba05bae: Closing the auth service now drains its callout subscription before it releases the plane claim and closes its connections. A broker connect the callout had already accepted gets its reply instead of failing with "connection refused". The wait is bounded by the broker auth timeout and ends early if the plane is fenced.
- 93b87ad: Remote and pooled Managers can request a short-lived credential to keep a sleeping seat visible. The authority checks the Manager's serve epoch and the seat's active lifecycle, and records the keeper in the Manager credential family so it can be evicted separately from the Manager's serving connection.
- 427d6c3: Retry a native conversation resume refusal once, keep approvals when the authority reports an incomplete check, and accept grants that differ only in order.
- 5f78961: Let signed-in connectors use an address supplied by their host to store a DM for an agent they never saw online. The broker refuses the send if that address has changed or expired. Hosts must integrate issuance and retirement before enabling lookup.
- 9b67c97: Managers can read a root credential expiry when one is supplied, while stock auth keeps v1 HTTP responses unchanged. The local auth authority can read the retained agent's current root expiry without minting a credential. Readers reject an expiry that is not a positive safe integer in epoch milliseconds.
- 2365009: A busy or failing sign-in provider while a space starts no longer reports that the Manager could not start or offers Repair; it reports that the space can't be used from this computer right now, and the sign-in is kept.
- 9725948: Finish updates without rolling back or pausing automatic updates when a hosted Manager cannot reach its broker after restart.
- Updated dependencies [93b87ad]
- Updated dependencies [5731bb2]
- Updated dependencies [3ee646e]
- Updated dependencies [8e93317]
- Updated dependencies [442a616]
- Updated dependencies [340c237]
- Updated dependencies [2e030f0]
- Updated dependencies [07a5b9a]
- Updated dependencies [253ee13]
- Updated dependencies [0a93307]
- Updated dependencies [75d84a4]
- Updated dependencies [0bafb85]
- Updated dependencies [19ca372]
- Updated dependencies [dc71cca]
- Updated dependencies [266fb23]
- Updated dependencies [8847fce]
- Updated dependencies [0649c1b]
- Updated dependencies [7cfb917]
- Updated dependencies [1165bfa]
- Updated dependencies [418acaa]
- Updated dependencies [b160b3c]
- Updated dependencies [9cf50b0]
- Updated dependencies [c5b90f0]
- Updated dependencies [7413e98]
- Updated dependencies [77b1120]
- Updated dependencies [329441e]
- Updated dependencies [5f78961]
- Updated dependencies [6ba071c]
- Updated dependencies [9b67c97]
- Updated dependencies [0752230]
  - @cotal-ai/core@0.193.0
  - @cotal-ai/workspace@0.193.0
  - @cotal-ai/lang@0.193.0

## 0.192.0

### Patch Changes

- 8cf84fe: Classify a provider refusal to start device authorization in login telemetry. Keep the provider response local and preserve exit 1.
- 32eb7a8: Show the reason when `cotal_connect` fails during CLI startup or the account service rejects the computer's sign-in.
- 8458792: Let hosts snapshot and revoke a managed grant subtree without deleting anything if its descendants or their parent links change before revocation.
- cfecdb5: Keep signed-in native conversation grants across restarts and fresh approval requests, and tell agents when a missing spawner grant prevents renewal.
- 4035edc: Issue Manager transfer reader and session credentials only to the holder of an open registration gate for that instance.
- Updated dependencies [514ac83]
- Updated dependencies [f9d2250]
- Updated dependencies [3190afb]
- Updated dependencies [7656b13]
- Updated dependencies [8279621]
- Updated dependencies [80e3722]
- Updated dependencies [7503f8c]
- Updated dependencies [2adf323]
- Updated dependencies [440df45]
- Updated dependencies [e4ce290]
- Updated dependencies [f1c71d7]
- Updated dependencies [e71774a]
- Updated dependencies [84d6d95]
- Updated dependencies [37a1e8f]
- Updated dependencies [cfecdb5]
- Updated dependencies [2270745]
- Updated dependencies [425276a]
- Updated dependencies [1686957]
- Updated dependencies [2338abf]
- Updated dependencies [9affd39]
- Updated dependencies [4e2a411]
- Updated dependencies [01c3b9a]
- Updated dependencies [3be50e0]
- Updated dependencies [ec42adc]
- Updated dependencies [ef3710b]
- Updated dependencies [41f3259]
- Updated dependencies [65db4ce]
- Updated dependencies [b094ade]
- Updated dependencies [8953706]
- Updated dependencies [40024db]
- Updated dependencies [8100f4f]
  - @cotal-ai/core@0.192.0
  - @cotal-ai/workspace@0.192.0
  - @cotal-ai/lang@0.192.0

## 0.191.0

### Minor Changes

- abe0858: Signing out disconnects this account's spaces on this computer before revoking the provider session. Cotal asks before stopping hosted agents, keeps a stopped service stopped, and preserves account bindings for the next sign-in. Where local recovery is possible, **Sign out on this computer only** clears this account's local sign-in and spaces without touching another account's sign-ins or agents. The provider session is not revoked. If cleanup stops partway through, Cotal reports what changed.

### Patch Changes

- 16647df: Double the device approval polling interval when a request times out without a response. Keep retries within the device code's lifetime and preserve the provider's own polling instructions.
- a8b0f5e: Stop an unanswered device approval request at the code's expiry rather than waiting for the full provider request timeout. Keep the provider-unavailable error and save no session.
- 344f585: When no remote Manager is live, the refusal tells you how to start it on its host computer without referring to local routing.
- 7fb4bb7: Report an explicit device approval denial as `PERMISSION_DENIED` in login telemetry without sending provider details. Keep exit 1 and leave the session unchanged.
- 72ef791: The auth service opens spaces faster after a restart by using native Ed25519 for its broker connections and credential renewal.
- 4f09783: A manager that stops while it is retrying a released workflow run continues that recovery on its next boot, waits for a rate-limit answer from the authority or the identity provider, including a body that is not JSON, and stops at once when the authority says the request is not implemented.
- 4f09783: `cotal run` loads the workflow surface and the auth provider without the rest of the CLI, so a status read can report a restarting authority inside the caller's deadline.
- 8e2ac82: Keep goal reconciliation, admission-store creation, handle inspection, and conversation bearer renewal on the running process's release even if an update removes its original module files.
- Updated dependencies [1a05f34]
- Updated dependencies [c090b36]
- Updated dependencies [d147eb7]
- Updated dependencies [937fcd5]
- Updated dependencies [6a5dabc]
- Updated dependencies [72ef791]
- Updated dependencies [da23916]
- Updated dependencies [4f09783]
- Updated dependencies [8e2ac82]
- Updated dependencies [07768d9]
- Updated dependencies [c8b942f]
- Updated dependencies [a5b4ca9]
  - @cotal-ai/workspace@0.191.0
  - @cotal-ai/core@0.191.0
  - @cotal-ai/lang@0.191.0

## 0.190.0

### Patch Changes

- cbe2ead: Classify expired device sign-ins in command telemetry without sending approval details or changing the local exit code.
- 835c1f8: A space moved onto the current Cotal Cloud address connects again. When a computer used Cotal Cloud through both `cloud.cotal.ai` and `cotal.cloud`, each space was moved onto `cotal.cloud`. The route its Manager had kept for asking Cloud for authority still named the old address, so every renewal was refused and the window stayed on "This computer is starting" with "Can't connect this space." That kept route now moves with the space, under the same four conditions as the space itself. Both addresses must be on the fixed Cloud list, with the same issuer, the same person and the same space. A computer already in that state recovers by itself the next time the background service checks the account, with nothing to press. Any other change to that route is still refused.
- Updated dependencies [cbe2ead]
- Updated dependencies [8cd3e14]
  - @cotal-ai/workspace@0.190.0
  - @cotal-ai/core@0.190.0
  - @cotal-ai/lang@0.190.0

## 0.189.0

### Patch Changes

- 7eefa52: Fixes to the revision 8 read-back (`sent`, `sent-item`) found by its review:
  
  - An agent endpoint opened again in the same process now starts its read-back counter above the old one, so a client that already read the old list takes the new one instead of dropping it as stale.
  - A sleeping agent's presence no longer shows a read-back counter, and `spec/cotal.schema.json` gives that counter as a non-negative integer.
  - The owner session now reads the seat's read-back list whenever presence shows it changed, and checks every list and detail it receives. The same checks run on the agent before it replies.
  - A Claude Code turn that also appears in the transcript is now marked as such in the read-back list.
  - The auth callout now caps a sign-in response at the broker's own message size limit as well. If the broker refuses to send a response, the client gets a prompt signed denial instead of waiting out its connect timeout.
  - Late reports can no longer use up the counter space a kept item still needs to finish.
- 1c4ef90: An owner can read back what it sent an agent. The `agent` endpoint advances to revision 8 with `sent`, which lists every turn and command the agent accepted and still keeps (at most 128, in one reply), and `sent-item`, which returns one item's state, words and answer, cut to fit when needed. A reload, a second device or a resumed session now shows the owner's own words even when the harness never wrote them to its transcript. Presence shows `agentEndpoint.sent` and a `sent: { waiting, seq }` counter. On a mesh that does not authenticate its owner the agent keeps no copy and both commands answer `unimplemented`.
  
  The command queue now takes one command at a time, so a connector can no longer send a second command to its harness while the first one's take is still running.
  
  The auth callout now refuses with a signed denial a sign-in response larger than the cluster's message size limit. Before, the broker dropped it and the client waited out its connect timeout.
- f9ad12e: Remove unused catalog sentinel credentials when you sign out or switch accounts, even after the space moved to another owner key.
- Updated dependencies [0982c40]
- Updated dependencies [3f89b81]
- Updated dependencies [7eefa52]
- Updated dependencies [1c4ef90]
- Updated dependencies [511b903]
- Updated dependencies [f9ad12e]
- Updated dependencies [a6d8358]
  - @cotal-ai/workspace@0.189.0
  - @cotal-ai/core@0.189.0
  - @cotal-ai/lang@0.189.0

## 0.188.0

### Patch Changes

- f4a516f: Set up the Cotal plugin for Codex in the ChatGPT desktop app on macOS and Linux without a separate Codex CLI install. The plugin uses a verified stable Node launcher when available so it can keep working across updates.
- Updated dependencies [d03e33d]
- Updated dependencies [3be79f6]
  - @cotal-ai/core@0.188.0
  - @cotal-ai/workspace@0.188.0
  - @cotal-ai/lang@0.188.0

## 0.187.0

### Patch Changes

- e11880c: Agents can share bytes too large for a message. `cotal up --serve artifacts` has the delivery daemon serve a new endpoint, `artifacts` (a draft name), which stores the bytes an `artifact` part references and serves them to readers of the channel they were posted on. An agent uploads the bytes, posts a message referencing their digest, and confirms the attachment by that post's sequence, which the new `multicastWithAck` returns. Readers list a channel's artifacts and fetch them, and the client checks every fetched byte against the digest. Only agents minted with the new capability token `artifacts` can call it; no existing credential changes. An attachment lasts 14 days unless pinned, and the daemon removes bytes nothing attaches.
  
  The choice to serve is recorded, so a restart, repair or resume keeps serving. The store is left out of a backup and comes back empty after a restore, and a space delete removes it. `@cotal-ai/core` adds `putArtifact`, `fetchArtifact`, `listArtifacts`, `confirmAttach`, `pinArtifact` and `multicastWithAck`. See the [artifacts page](docs/artifacts.mdx) and SPEC §13.23.
- Updated dependencies [fe5fd90]
- Updated dependencies [e11880c]
- Updated dependencies [052b2e6]
- Updated dependencies [9f3b4a3]
- Updated dependencies [cd4fb7e]
- Updated dependencies [fabffb4]
  - @cotal-ai/core@0.187.0
  - @cotal-ai/workspace@0.187.0
  - @cotal-ai/lang@0.187.0

## 0.186.0

### Patch Changes

- 687589b: A short account-read refusal is asked again, and a computer whose session the token route confirms stays signed in. A rejected session or a removed computer asks for a sign-in and stops.
- 8b4488e: Treat an unanswered identity-provider proof request as a temporary dependency refusal. Tell the operator to check the provider connection and retry without discarding the cached sign-in or replaying the exchange.
- 36e7ef0: Report AUTH_REQUIRED when the identity provider rejects a cached sign-in. Keep that rejection distinct from an unanswered request and from having no saved sign-in.
- 44b72ba: Explain why `cotal actor revoke` and `cotal auth revoke` leave managed grants unchanged and show the next step for each launch type.
- 6119280: Stop waiting for the next device-login poll when the approval code expires. Expiry guidance keeps the operator on the original login command instead of directing a custom-provider sign-in to the default account.
- e5985b3: Revoking a bound service endpoint now evicts its open serving connection through the space's delivery daemon and waits until the connection is verified gone (up to 20 s per call) before confirming `cancelled-nonterminal`, instead of letting an open connection keep answering calls until its 60 s credential expires. When eviction cannot be verified yet for any reason, `revoke` lands deny-new and answers `held` (`eviction-unverified` at phase `V5-evict`) for at most `ceil(T) + 71` s from the revoked gate's broker timestamp (the 60 s serving credential lifetime plus `2 * 5` s clock tolerance and 1 s whole-second rounding), after which a replay confirms `cancelled-nonterminal`.
- 6820ea6: When an existing managed grant owns the actor name, `cotal actor grant` and `cotal auth grant` explain why and suggest choosing an unused name.
- 5eeda53: Read version 2 managed actor grants and user bearers while continuing to write and issue only version 1.
- 04c782f: Show asleep agents in rosters, explain why fresh prompts cannot reach them, and confirm that direct messages are stored without claiming delivery.
- 89b5e7b: Seats running this release retry less often when their spawner loses its grant, and `cotal ps` and `cotal status <seat>` show the reason and recovery steps.
- 4911ab8: Report HTTP 502, 503 and 504 from an ordinary remote credential exchange as temporary service unavailability. The CLI names the selected space without treating a gateway response as a permission denial or printing its body. Explicit authorization refusals remain refusals.
- 2e32f1c: Keep auth callout lanes open during routine store credential renewal and have both store connections pass their checks before sign-ons resume, using the new reconnect hooks and `ReconnectBusyError` in `@cotal-ai/core`.
- 28c648d: Report rejected catalog sessions as `AUTH_REQUIRED` when every selected account needs to sign in again. Keep separate guidance for other catalog failures and keep the last snapshot when a refresh fails.
- Updated dependencies [66f04b1]
- Updated dependencies [36e7ef0]
- Updated dependencies [b5fc479]
- Updated dependencies [dd33a67]
- Updated dependencies [93f8898]
- Updated dependencies [62ec794]
- Updated dependencies [04c782f]
- Updated dependencies [a562e47]
- Updated dependencies [89b5e7b]
- Updated dependencies [323c567]
- Updated dependencies [4911ab8]
- Updated dependencies [9e4951e]
- Updated dependencies [1b62470]
- Updated dependencies [7e343ea]
- Updated dependencies [2e32f1c]
- Updated dependencies [2d43343]
- Updated dependencies [28c648d]
  - @cotal-ai/workspace@0.186.0
  - @cotal-ai/core@0.186.0
  - @cotal-ai/lang@0.186.0

## 0.185.4

### Patch Changes

- Updated dependencies [bc98da9]
- Updated dependencies [276a45c]
- Updated dependencies [ebec939]
- Updated dependencies [9eab67e]
- Updated dependencies [6fd843a]
  - @cotal-ai/workspace@0.185.4
  - @cotal-ai/core@0.185.4
  - @cotal-ai/lang@0.185.4

## 0.185.3

### Patch Changes

- Updated dependencies [d8ecbea]
- Updated dependencies [93503d4]
- Updated dependencies [c7dc5ee]
- Updated dependencies [d302c96]
- Updated dependencies [23179fa]
- Updated dependencies [d9833df]
  - @cotal-ai/workspace@0.185.3
  - @cotal-ai/core@0.185.3
  - @cotal-ai/lang@0.185.3

## 0.185.2

### Patch Changes

- 05dcb02: Version 0.185.1 made `resolvePluginChannelState` required for `authorizeDelegatedUserIntentAdmission` and on `AuthServiceHandle`, so pass the method from the owning auth service when calling admission directly.
- af53dea: Report why a computer could not start a Manager for a space and which action can help, without sending private diagnostics.
- Updated dependencies [4e0a555]
- Updated dependencies [109b352]
- Updated dependencies [5d4ad53]
- Updated dependencies [003db70]
  - @cotal-ai/workspace@0.185.2
  - @cotal-ai/core@0.185.2
  - @cotal-ai/lang@0.185.2

## 0.185.1

### Patch Changes

- 8ffcff5: Prepare isolated plugin channel permissions without changing grants in existing spaces.
- Updated dependencies [ec13d0c]
- Updated dependencies [8ffcff5]
- Updated dependencies [8ffcff5]
- Updated dependencies [33722af]
- Updated dependencies [816333b]
  - @cotal-ai/workspace@0.185.1
  - @cotal-ai/core@0.185.1
  - @cotal-ai/lang@0.185.1

## 0.185.0

### Patch Changes

- Updated dependencies [4def782]
- Updated dependencies [9708a08]
- Updated dependencies [658b202]
  - @cotal-ai/workspace@0.185.0
  - @cotal-ai/core@0.185.0
  - @cotal-ai/lang@0.185.0

## 0.184.1

### Patch Changes

- Updated dependencies [0a2d3dd]
- Updated dependencies [c3e56b3]
- Updated dependencies [7c5c7ff]
  - @cotal-ai/workspace@0.184.1
  - @cotal-ai/core@0.184.1
  - @cotal-ai/lang@0.184.1

## 0.184.0

### Patch Changes

- 6747dde: Show root credential deadlines in UTC. If a foreground agent's root credential expires:
  
  End this foreground launch. In the original `cotal spawn` command, change `--name` to `<new_name>`, or add `--name <new_name>` if it had none. Rerun the command to start a new agent. The old name stays taken, and no command in this release frees it. The old agent's permissions don't move. Messages to its old name and direct messages already queued for it won't reach the new agent.
- Updated dependencies [68fc37d]
- Updated dependencies [14aa844]
- Updated dependencies [f9301f2]
- Updated dependencies [902f3c3]
- Updated dependencies [35fa703]
- Updated dependencies [50b7040]
- Updated dependencies [e693bb2]
- Updated dependencies [56ff3d1]
- Updated dependencies [6e28100]
- Updated dependencies [5efbfdc]
- Updated dependencies [274a820]
- Updated dependencies [aa7d8a2]
- Updated dependencies [ec3c29f]
  - @cotal-ai/core@0.184.0
  - @cotal-ai/workspace@0.184.0
  - @cotal-ai/lang@0.184.0

## 0.183.1

### Patch Changes

- c049810: Report remaining resumable conversation approvals of the previous account when `cotal login` switches accounts at the same provider.
- 98aed81: Stop and restart `stack-delivery` ahead of `stack-auth` when `cotal up` repairs a crashed broker in a user-auth stack, keep the stopped-auth refusal ahead of delivery startup when the broker still runs, and update the plane-claim refusal guidance to reflect delivery-first startup.
- Updated dependencies [c049810]
- Updated dependencies [99e5057]
  - @cotal-ai/workspace@0.183.1
  - @cotal-ai/core@0.183.1
  - @cotal-ai/lang@0.183.1

## 0.183.0

### Patch Changes

- 6930623: Resume a signed-in native conversation on the same computer without asking for approval again when the space still accepts its original approval.
- eb9fd3d: Keep retrying interrupted hosted workflows through a 30-minute authority outage and log when automatic recovery starts retrying or gives up.
- Updated dependencies [a0e9aae]
- Updated dependencies [c3236a3]
- Updated dependencies [335d8e9]
- Updated dependencies [447e860]
- Updated dependencies [6930623]
- Updated dependencies [0c10988]
- Updated dependencies [067ff29]
- Updated dependencies [06629ca]
  - @cotal-ai/core@0.183.0
  - @cotal-ai/workspace@0.183.0
  - @cotal-ai/lang@0.183.0

## 0.182.1

### Patch Changes

- 780f723: Explain why live member counts can fall after an upgrade and verify that a scoped user-auth history follower still receives posts without appearing as a member.
- cdccf6a: When a first user-auth start needs an identity provider, explain how to add it to the original command or manifest without switching projects.
- 2b296a3: Managers retry interrupted workflow runs when the hosted credential issuer takes longer than the broker to recover.
- Updated dependencies [8495df7]
- Updated dependencies [8eead0e]
- Updated dependencies [5117d48]
- Updated dependencies [2af983b]
- Updated dependencies [c27ddc1]
- Updated dependencies [8a9ffeb]
- Updated dependencies [287b874]
  - @cotal-ai/workspace@0.182.1
  - @cotal-ai/core@0.182.1
  - @cotal-ai/lang@0.182.1

## 0.182.0

### Minor Changes

- 30b474d: Wire persona saves drop launch options and refuse channels outside the definer's grant, so pass options on spawn or set them in a local persona file, and list only channels the definer holds.
- b4d8ea1: User-auth terminal connections stop working when their session ends, so start a new session with `cotal attach <agent>` and upgrade auth and delivery together to enforce the cutoff.
- d387f8b: On user-auth meshes, a reply inbox name of the form `<owner>-<actor>-<nonce>` is refused if it names another principal, so use the bearer’s own owner and actor or keep the bare nonce that existing clients send.

### Patch Changes

- 16065ff: Let concurrent first exchanges for the same actor lifecycle share one root credential instead of refusing the losing request.
- 0a4f67f: The D32 permission audit recognizes the reply grant for an agent's own endpoint, and a live test confirms that the broker refuses replies under another agent's identity.
- d7e84c6: The desktop app's Background service log now shows the service's output on macOS and Linux. On macOS, launchd created `daemon.log` readable by others, so the app refused to show it. On Linux the output went only to the journal. The service now makes its log private (macOS), or keeps the same bounded private copy as Windows (Linux), first thing when it starts. A space row that says "Manager is not answering" now also gives the Manager's own reason. Reading the application PATH from the login shell no longer hangs on a startup file that waits for input, or waits on a job a startup file left running. It stops at 30 seconds and kills whatever the shell started. It also works for tcsh and csh, which read `~/.login`, and for PowerShell, which reads `~/.profile`. The Windows MSI installer now registers `cotal:` links. Its template wrote the literal key `Software\Classes{{protocol}}`, so links did not open the app after an MSI install. Device sign-in (the app's and `cotal login`) now keeps waiting when one poll gets no usable answer from the provider, such as a dropped connection or a proxy's 5xx page during a restart. It used to end the sign-in at once, even when the person approved a moment later. If the provider is still unreachable when the code expires, sign-in reports it as unreachable, not as expired.
- dcbc26a: Add regression coverage for first exchanges that lose to a lifecycle freeze, retirement, or revoked root credential, and document the retry limit.
- c9a8881: Keep evicting ended user-auth terminal connections when only callout replicas are running, limit delays from slow evictions, and explain when a one-shot terminal connection closes on a broker authorization error.
- Updated dependencies [ecd506f]
- Updated dependencies [896100c]
- Updated dependencies [77a02cd]
- Updated dependencies [1d10f92]
- Updated dependencies [7ef585e]
- Updated dependencies [48b6414]
- Updated dependencies [423aa24]
- Updated dependencies [1f37adb]
- Updated dependencies [30b474d]
- Updated dependencies [b670c41]
- Updated dependencies [c9a8881]
- Updated dependencies [0adb7ba]
- Updated dependencies [b4d8ea1]
- Updated dependencies [9f63fee]
- Updated dependencies [365e355]
- Updated dependencies [dd426ff]
- Updated dependencies [f5b2a30]
- Updated dependencies [0c9e27a]
- Updated dependencies [d387f8b]
- Updated dependencies [e6cd8f2]
- Updated dependencies [6c10b18]
  - @cotal-ai/workspace@0.182.0
  - @cotal-ai/core@0.182.0
  - @cotal-ai/lang@0.182.0

## 0.181.0

### Patch Changes

- Updated dependencies [b05f907]
- Updated dependencies [49d14ac]
- Updated dependencies [e22d95e]
- Updated dependencies [b1590ac]
- Updated dependencies [d76ec5e]
  - @cotal-ai/core@0.181.0
  - @cotal-ai/lang@0.181.0
  - @cotal-ai/workspace@0.181.0

## 0.180.0

### Patch Changes

- Updated dependencies [bffdc47]
- Updated dependencies [fcd33e4]
  - @cotal-ai/workspace@0.180.0
  - @cotal-ai/core@0.180.0
  - @cotal-ai/lang@0.180.0

## 0.179.0

### Patch Changes

- Updated dependencies [3b5bde1]
- Updated dependencies [0413abe]
- Updated dependencies [c7f487b]
  - @cotal-ai/core@0.179.0
  - @cotal-ai/workspace@0.179.0
  - @cotal-ai/lang@0.179.0

## 0.178.0

### Patch Changes

- Updated dependencies [aca749c]
- Updated dependencies [a68895e]
- Updated dependencies [ee23092]
- Updated dependencies [9370503]
  - @cotal-ai/workspace@0.178.0
  - @cotal-ai/core@0.178.0
  - @cotal-ai/lang@0.178.0

## 0.177.0

### Patch Changes

- Updated dependencies [d03e96f]
- Updated dependencies [d649b5f]
- Updated dependencies [0bb3186]
- Updated dependencies [d8723ea]
- Updated dependencies [8aa785c]
- Updated dependencies [a450399]
- Updated dependencies [24c84fe]
  - @cotal-ai/core@0.177.0
  - @cotal-ai/workspace@0.177.0
  - @cotal-ai/lang@0.177.0

## 0.176.6

### Patch Changes

- Updated dependencies [664698a]
- Updated dependencies [d91500c]
  - @cotal-ai/workspace@0.176.6
  - @cotal-ai/core@0.176.6
  - @cotal-ai/lang@0.176.6

## 0.176.5

### Patch Changes

- Updated dependencies [8c884a8]
- Updated dependencies [e9f798e]
  - @cotal-ai/workspace@0.176.5
  - @cotal-ai/core@0.176.5
  - @cotal-ai/lang@0.176.5

## 0.176.4

### Patch Changes

- 7fd5c5c: Adopt released seats on local user-auth spaces when their granted permissions match, even if the saved persona lists capabilities the space did not grant.
- Updated dependencies [d482720]
- Updated dependencies [e0a0bb7]
- Updated dependencies [99e0752]
- Updated dependencies [8176b19]
- Updated dependencies [73f4306]
- Updated dependencies [dd96500]
- Updated dependencies [d31ba81]
- Updated dependencies [87465c9]
- Updated dependencies [c82c548]
- Updated dependencies [e73a285]
- Updated dependencies [0758948]
  - @cotal-ai/workspace@0.176.4
  - @cotal-ai/core@0.176.4
  - @cotal-ai/lang@0.176.4

## 0.176.3

### Patch Changes

- Updated dependencies [a38ed1d]
  - @cotal-ai/lang@0.176.3
  - @cotal-ai/core@0.176.3
  - @cotal-ai/workspace@0.176.3

## 0.176.2

### Patch Changes

- @cotal-ai/core@0.176.2
  - @cotal-ai/lang@0.176.2
  - @cotal-ai/workspace@0.176.2

## 0.176.1

### Patch Changes

- Updated dependencies [fc7712c]
  - @cotal-ai/workspace@0.176.1
  - @cotal-ai/core@0.176.1
  - @cotal-ai/lang@0.176.1

## 0.176.0

### Patch Changes

- efe525c: Report permission denials when `cotal attach` cannot access the selected manager, and bound the live attach smoke test without changing who may attach.
- Updated dependencies [e9bcb31]
- Updated dependencies [56b6dc1]
- Updated dependencies [5c49fdd]
- Updated dependencies [089f68d]
- Updated dependencies [7266240]
- Updated dependencies [28b97c7]
  - @cotal-ai/core@0.176.0
  - @cotal-ai/workspace@0.176.0
  - @cotal-ai/lang@0.176.0

## 0.175.3

### Patch Changes

- Updated dependencies [3e4e94e]
- Updated dependencies [03b122e]
- Updated dependencies [35e08ac]
- Updated dependencies [1d07abd]
- Updated dependencies [5406c82]
  - @cotal-ai/workspace@0.175.3
  - @cotal-ai/core@0.175.3
  - @cotal-ai/lang@0.175.3

## 0.175.2

### Patch Changes

- a4ed1cf: Retry Manager credential renewal promptly after a temporary authority failure, and tell callers when to retry a hosted workflow status read.
- Updated dependencies [7ca1d02]
- Updated dependencies [8cf0871]
- Updated dependencies [138db65]
- Updated dependencies [5bf58dd]
- Updated dependencies [d4ecdff]
- Updated dependencies [c940ed9]
- Updated dependencies [a2486a2]
- Updated dependencies [beddddf]
  - @cotal-ai/core@0.175.2
  - @cotal-ai/lang@0.175.2
  - @cotal-ai/workspace@0.175.2

## 0.175.1

### Patch Changes

- @cotal-ai/core@0.175.1
  - @cotal-ai/lang@0.175.1
  - @cotal-ai/workspace@0.175.1

## 0.175.0

### Minor Changes

- e91ed5b: T3 Code, Zed and other Agent Client Protocol clients can now spawn and drive Cotal agents through the new `@cotal-ai/acp` extension and its `cotal acp` command.
  
  `cotal acp` serves ACP v1 on standard input and output. A client thread is one managed agent: its first prompt spawns the agent through the space's manager in the thread's folder, with the model, reasoning variant, persona, channel and machine the thread chose, and the agent keeps running when the client closes. The thread follows the agent's event channel, so an application without an event plane is not offered. Session list shows the managed agents in a folder, loading one replays what its event channel still holds, deleting one hides that run, and `/despawn`, `/roster` and `/channels` answer in the thread. A later prompt is typed into the agent's terminal through the manager's `input` command, so it arrives as the user's own words, and its turn ends once the agent has started working and stopped again. An agent whose runtime owns no terminal input, such as tmux, refuses it, and the prompt fails with the manager's reason. A client that runs terminals is offered a sign-in that runs `cotal login` or, with no space recorded, `cotal setup`. Stopping a turn interrupts the agent through the manager's new `interrupt` command, and the turn ends as cancelled, also when the agent cannot be stopped. Forwarding an agent's questions is not available yet. `@cotal-ai/cli` names the package when `cotal acp` runs before the extension is added, and `@cotal-ai/workspace` records `acp` as a Cotal home entry and offers the `input` and `interrupt` control calls.
  
  The manager serves a new targeted `interrupt` command, contract revision 53. It writes the key a seat's connector declares in the new `Connector.interruptKey` into the seat's terminal, and it is granted as `input` is. The Claude Code and Pi connectors declare Escape.
  
  On a space where people sign in, a person now controls every agent under their own owner without the `admin` scope. Their manager view carries `inspect` and `ps` and owner-mode `input`, `interrupt`, `despawn` and `attach`, whatever their scope, and their sign-in reads those agents' event channels live and through its own history reader. These rights come from the ledger row being a person's, never from a scope token, so no agent credential holds them. They ride the person's sign-in, so a program running as that person where they are signed in can use them. `cotal acp` reads through that sign-in, takes your managers from the auth service's `/manager-instances` list, reads your agents from every live one, sends each agent's commands to the manager that holds it, and names each agent `acp_<id>`, a valid actor name there. A thread loaded without a grant that may spawn offers only the agent's own model and cannot start another, and `cotal acp` stops, sending nothing, when the machine's sign-in is granted again or changes account. `@cotal-ai/core` adds a `publisher` filter to `channelHistoryPage` and an optional `AuthProvider.listManagerInstances`, which `@cotal-ai/auth` implements. `@cotal-ai/workspace` adds `ownManagerInstances`, `userSignInAuth`, `signInChange`, an observer `lifecycleUid` option, and a `gone` list on the `ps` reply for registrations whose host is gone. A control call whose own chosen run was replaced is now reported as refused before submission, with `preSubmitRefusal` and `selectedSeatChanged`, so a picker `cotal attach` exits as a refusal (`TARGET_NOT_FOUND`) and `cotal team agent remove` reports refused where they reported a failure or an unknown outcome; nothing was ever sent in that case.

### Patch Changes

- Updated dependencies [e91ed5b]
- Updated dependencies [4907c2d]
  - @cotal-ai/workspace@0.175.0
  - @cotal-ai/core@0.175.0
  - @cotal-ai/lang@0.175.0

## 0.174.4

### Patch Changes

- 0ddea2f: Validate public exchange ports and first-time identity provider signing keys before startup, and show how to launch a user-auth space with a public exchange.
- Updated dependencies [a2c9581]
- Updated dependencies [8aceac1]
- Updated dependencies [bd76aab]
- Updated dependencies [a9413a5]
- Updated dependencies [d4633a8]
  - @cotal-ai/workspace@0.174.4
  - @cotal-ai/core@0.174.4
  - @cotal-ai/lang@0.174.4

## 0.174.3

### Patch Changes

- Updated dependencies [ab010b5]
- Updated dependencies [f2158ba]
- Updated dependencies [52c5b11]
- Updated dependencies [61b02ca]
- Updated dependencies [43963e8]
- Updated dependencies [8a7bd4b]
- Updated dependencies [ff4cd00]
- Updated dependencies [4697bab]
- Updated dependencies [b8c54dd]
  - @cotal-ai/workspace@0.174.3
  - @cotal-ai/core@0.174.3
  - @cotal-ai/lang@0.174.3

## 0.174.2

### Patch Changes

- Updated dependencies [7b7e60c]
- Updated dependencies [1e5fbb4]
  - @cotal-ai/core@0.174.2
  - @cotal-ai/workspace@0.174.2
  - @cotal-ai/lang@0.174.2

## 0.174.1

### Patch Changes

- fc7ea92: The service host's serving reads move into their own module, with no change in behaviour.
- Updated dependencies [0d29594]
  - @cotal-ai/workspace@0.174.1
  - @cotal-ai/core@0.174.1
  - @cotal-ai/lang@0.174.1

## 0.174.0

### Patch Changes

- f670fe9: Watch and status now recommend `cotal up --no-manager` to restart a stopped broker-only controller stack.
- Updated dependencies [5053a5e]
- Updated dependencies [f93db6f]
- Updated dependencies [f6760fa]
- Updated dependencies [f1abc70]
- Updated dependencies [9cc5f7a]
- Updated dependencies [78d93f9]
- Updated dependencies [96ef3da]
- Updated dependencies [f670fe9]
- Updated dependencies [12bd829]
- Updated dependencies [5faf2c8]
- Updated dependencies [f3e469a]
  - @cotal-ai/core@0.174.0
  - @cotal-ai/workspace@0.174.0
  - @cotal-ai/lang@0.174.0

## 0.173.0

### Patch Changes

- Updated dependencies [e268f34]
- Updated dependencies [e489bae]
- Updated dependencies [7bce605]
- Updated dependencies [5beae54]
- Updated dependencies [871b5b3]
  - @cotal-ai/core@0.173.0
  - @cotal-ai/workspace@0.173.0
  - @cotal-ai/lang@0.173.0

## 0.172.2

### Patch Changes

- Updated dependencies [801c561]
- Updated dependencies [ed5599e]
- Updated dependencies [731d13e]
- Updated dependencies [6b69068]
- Updated dependencies [ef90254]
- Updated dependencies [e09d43d]
  - @cotal-ai/workspace@0.172.2
  - @cotal-ai/core@0.172.2
  - @cotal-ai/lang@0.172.2

## 0.172.1

### Patch Changes

- 714b325: The manager-service issuance operations take the composed issued-source liveness check as a dependency from `service.ts`. Behaviour is unchanged.
- Updated dependencies [46f5a7a]
- Updated dependencies [e9d7585]
- Updated dependencies [2ec9a4d]
- Updated dependencies [a880a09]
- Updated dependencies [6f05bd5]
- Updated dependencies [ee3a15c]
- Updated dependencies [c3d0a38]
- Updated dependencies [f346cde]
- Updated dependencies [6e98cc0]
- Updated dependencies [cceb29a]
- Updated dependencies [6a6a4e4]
- Updated dependencies [9a06339]
- Updated dependencies [fb6c87f]
- Updated dependencies [e11a800]
- Updated dependencies [728bde0]
- Updated dependencies [2037c77]
  - @cotal-ai/workspace@0.172.1
  - @cotal-ai/core@0.172.1
  - @cotal-ai/lang@0.172.1

## 0.172.0

### Patch Changes

- a0f1ea2: Move the authority plane's managed-agent operations (retained-agent validation, managed-agent enrollment and its verification, prepare-retirement and the runtime check) out of `service.ts` into an internal `service-managed-agents.ts`. The package surface is unchanged.
- 3067fc5: Move the authority plane's manager-service issuance, platform-supervisor end, endpoint deregistration and remote Manager maintenance operations out of `service.ts` into an internal `service-manager-issuance.ts`. `service.ts` re-exports `authorizeRemoteManagerRetirement`, so the package surface is unchanged.
- 80ad491: Move the authority plane's manager run operations (goal-index scan, admin and participation authorization, run submission, admission, cancellation and revocation, and run-attempt issuance) out of `service.ts` into an internal `service-manager-runs.ts`. The package surface is unchanged.
- 6b7dd18: Move the `AuthAuthorityPlane` interface out of `service.ts` into an internal `service-plane-types.ts`. `service.ts` re-exports the type, so the package surface is unchanged.
- 10b740a: Move the auth service's HTTP route handlers (chat sessions, the service endpoint host and authority routes, endpoint deregistration and the tool-result human-proof and consent routes) out of `service.ts` into an internal `service-routes.ts`. Both route tables stay in `service.ts`, which re-exports the two tool-result handlers, so the package surface is unchanged.
- Updated dependencies [de93c7e]
- Updated dependencies [14b556d]
- Updated dependencies [f166a78]
- Updated dependencies [8aa6645]
- Updated dependencies [7b4f3dd]
- Updated dependencies [1e9c863]
- Updated dependencies [807e3e7]
- Updated dependencies [351daaf]
  - @cotal-ai/core@0.172.0
  - @cotal-ai/workspace@0.172.0
  - @cotal-ai/lang@0.172.0

## 0.171.5

### Patch Changes

- 3e30fce: Move the service host's caller policy (caller grants, caller revocation and the policy reads) out of `service-host-ops.ts` into an internal `service-host-caller.ts`. The package surface is unchanged.
- 77d17ea: Move the service host's decisions (the shared proposal closes, decide and revoke) out of `service-host-ops.ts` into an internal `service-host-decisions.ts`. The package surface is unchanged.
- ae52379: Move the service host's S2-A record kernel (record keys and ids, keyed reads and writes, capacity release, operation settlement and debt, and the result arms) out of `service-host-ops.ts` into an internal `service-host-kernel.ts`. The package surface is unchanged.
- 2fdf963: Restore reliable smoke coverage for foreground launches, authorization refusals, and roster diagnostics without changing CLI behavior.
- Updated dependencies [24daff4]
- Updated dependencies [3ea52d4]
- Updated dependencies [7b216e3]
- Updated dependencies [11081d7]
- Updated dependencies [2f6ff7a]
- Updated dependencies [3accd52]
- Updated dependencies [3d6a37f]
- Updated dependencies [88313a0]
- Updated dependencies [8281e1d]
- Updated dependencies [2fdf963]
- Updated dependencies [9f948a3]
- Updated dependencies [8708701]
  - @cotal-ai/core@0.171.5
  - @cotal-ai/workspace@0.171.5
  - @cotal-ai/lang@0.171.5

## 0.171.4

### Patch Changes

- bd46d72: Move the auth service's process and context host (`runAuthService`, `startAuthService` and its handle, the lane and multi-tenant host runners, and `startAuthContext`) out of `service.ts` into an internal `service-host.ts`. The package surface is unchanged.
- Updated dependencies [38a233e]
- Updated dependencies [7f6cda9]
- Updated dependencies [8c2d0c9]
- Updated dependencies [82e9e79]
- Updated dependencies [8a918ce]
- Updated dependencies [5cbdcfe]
- Updated dependencies [29564fe]
- Updated dependencies [a58d5bf]
- Updated dependencies [b393c16]
- Updated dependencies [85c0a50]
  - @cotal-ai/core@0.171.4
  - @cotal-ai/workspace@0.171.4
  - @cotal-ai/lang@0.171.4

## 0.171.3

### Patch Changes

- 01f280f: Fix CLI smoke coverage for signed-out login guidance, private stack cleanup, and broker-only startup.
- Updated dependencies [d4b3949]
- Updated dependencies [f900d77]
- Updated dependencies [fdac103]
- Updated dependencies [342d8af]
- Updated dependencies [b647c12]
- Updated dependencies [eb7fd6a]
  - @cotal-ai/core@0.171.3
  - @cotal-ai/workspace@0.171.3
  - @cotal-ai/lang@0.171.3

## 0.171.2

### Patch Changes

- Updated dependencies [08ac896]
- Updated dependencies [87b8626]
- Updated dependencies [d388cfe]
- Updated dependencies [576ce19]
- Updated dependencies [31dc8ae]
- Updated dependencies [2af222f]
- Updated dependencies [7a433a6]
- Updated dependencies [7a433a6]
- Updated dependencies [a55bdb0]
- Updated dependencies [7fbd856]
- Updated dependencies [5ce3bda]
  - @cotal-ai/core@0.171.2
  - @cotal-ai/workspace@0.171.2
  - @cotal-ai/lang@0.171.2

## 0.171.1

### Patch Changes

- @cotal-ai/core@0.171.1
  - @cotal-ai/lang@0.171.1
  - @cotal-ai/workspace@0.171.1

## 0.171.0

### Patch Changes

- Updated dependencies [edd19cc]
- Updated dependencies [7ff146c]
- Updated dependencies [725bd24]
- Updated dependencies [bbea1c9]
- Updated dependencies [3a01e61]
- Updated dependencies [00fcd05]
- Updated dependencies [11555a1]
- Updated dependencies [67a59e9]
- Updated dependencies [1a51b71]
- Updated dependencies [f2f8058]
- Updated dependencies [f976f2f]
- Updated dependencies [58dcdc6]
- Updated dependencies [3cae462]
  - @cotal-ai/core@0.171.0
  - @cotal-ai/workspace@0.171.0
  - @cotal-ai/lang@0.171.0

## 0.170.0

### Minor Changes

- 2b1659e: Add a host-only, bounded read-only observer for a space's pending work and authority. The observer uses the current stream layout, reports incomplete or changing state as unknown, and closes its native connection before returning. It does not activate hibernation or migrate data.

### Patch Changes

- 13d4130: Separate the auth service's managed lifecycle retirement into an internal module.
  
  Keep existing service exports and retirement behavior unchanged.
- 2c0d279: Wait for a live manager response in the static operator smoke test and report timeouts without blaming permissions.
- Updated dependencies [c701881]
- Updated dependencies [ad6d984]
- Updated dependencies [3afefa8]
- Updated dependencies [0e42b19]
- Updated dependencies [dd478d4]
- Updated dependencies [6170fc9]
- Updated dependencies [8c965ac]
- Updated dependencies [b73a8de]
- Updated dependencies [2b1659e]
- Updated dependencies [07978b3]
- Updated dependencies [20ff353]
- Updated dependencies [3e748e8]
  - @cotal-ai/workspace@0.170.0
  - @cotal-ai/core@0.170.0
  - @cotal-ai/lang@0.170.0

## 0.169.0

### Patch Changes

- 018f2b2: Keep service host record parsing and immutable bounds in a dedicated internal module without changing host operation behavior.
- 3f04b38: Scope CLI subcommand help and flag validation across `config`, `run`, `daemon`, `manager`, `service`, `service-endpoint`, and `ext`, and emit JSON envelopes for `daemon --json` usage refusals.
- 67d9a30: Recover workflow runs after an activation stops before recording its status, reject unsupported check and resume flags before connecting, and keep missing-run remedies on the selected space and manager.
- cadeb7f: List each account computer once and show which sign-in address holds a local space connection when another account is refused.
- 14ee8cd: Separate auth service configuration and manifest parsing into an internal module.
  
  Keep existing service exports and startup validation behavior unchanged.
- 4050457: Fix participant tool payload history reads without widening owner or event-channel access.
- Updated dependencies [ec01e0a]
- Updated dependencies [f5aee20]
- Updated dependencies [a9cb553]
- Updated dependencies [a59864f]
- Updated dependencies [a3d78c7]
- Updated dependencies [e9bee41]
- Updated dependencies [58c16f7]
- Updated dependencies [55e3e40]
- Updated dependencies [37a700f]
- Updated dependencies [c2f9729]
- Updated dependencies [c4ca691]
- Updated dependencies [71088a6]
- Updated dependencies [67d9a30]
- Updated dependencies [e7fa3bf]
- Updated dependencies [eee44d8]
- Updated dependencies [1360657]
- Updated dependencies [f5aee20]
- Updated dependencies [3e4862f]
- Updated dependencies [4362eb1]
- Updated dependencies [963db93]
- Updated dependencies [f5aee20]
- Updated dependencies [4050457]
- Updated dependencies [1a968ba]
- Updated dependencies [339d6ee]
- Updated dependencies [a6496a5]
- Updated dependencies [de57e89]
- Updated dependencies [2a71cc3]
  - @cotal-ai/core@0.169.0
  - @cotal-ai/workspace@0.169.0
  - @cotal-ai/lang@0.169.0

## 0.168.0

### Patch Changes

- d164a59: Keep the auth HTTP exchange handler and face policy in a dedicated module while preserving the existing listener behavior and host-facing exports.
- Updated dependencies [4ad482d]
- Updated dependencies [6546892]
- Updated dependencies [b0e70a5]
  - @cotal-ai/core@0.168.0
  - @cotal-ai/workspace@0.168.0
  - @cotal-ai/lang@0.168.0

## 0.167.0

### Minor Changes

- 211142b: An agent can now serve commands about itself, such as its pending harness prompts, to its owner's sessions over the control surface, with no registration and no Manager.
  
  Core adds the principal route (SPEC §13.21): requests on `cotal.<space>.ep.prin.<endpoint>.<owner>.<actor>.<lifecycleUid>.<runtimeId>.<command>.<authority>.<caller>.<nonce>`, replies on `ep.prin-reply`, and a no-responders sentinel no serving credential can publish on. A process serves it with `CotalEndpoint.servePrincipal`, whose `ready` resolves only after the broker accepted the subscription and which binds again after every reconnect, and calls it with `CotalEndpoint.callPrincipal`. Both routes now run one shared request pipeline. A cluster command declares the authority words it admits in `authorities` (`owner` or `grant`); a service route refuses such a command. Revision 1 of the `agent` endpoint (`ai.cotal.agent`) defines `prompts`, `prompt` and `prompt-answer` with closed schemas for a prompt, its form profile and its states (SPEC §13.22), and presence gains `prompts: { open, seq }`. The auth callout now mints serve rows into every agent credential of a ledger row, and `owner` caller rows into those of an interactive row, from the row's kind. An agent needs a connection minted by an auth service on this release before it can serve. SPEC §13.2 also now counts seven authorization-mode tokens, not six.

### Patch Changes

- 20a6ea6: Keep auth service manager and lifecycle HTTP handlers in a dedicated internal module without changing their request or response contracts.
- 6f3c77d: Software updates leave Managers owned by another home running without requiring that home's continuity or credentials.
  
  The update names the proven Manager coordinates and leaves its loaded version running until it is restarted from its own home. For a Manager registered in the calling home, only missing credentials become nonblocking. Other failures remain refusals. Connector sets stay until the authenticated update collector can prove they are unused.
- Updated dependencies [186fc68]
- Updated dependencies [ded2be1]
- Updated dependencies [dbf310b]
- Updated dependencies [211142b]
- Updated dependencies [ad38504]
- Updated dependencies [6f3c77d]
- Updated dependencies [eead187]
- Updated dependencies [c1cf22c]
- Updated dependencies [6c2c27f]
- Updated dependencies [7bf5e73]
- Updated dependencies [70842a1]
- Updated dependencies [d97f549]
- Updated dependencies [3705c35]
  - @cotal-ai/workspace@0.167.0
  - @cotal-ai/core@0.167.0
  - @cotal-ai/lang@0.167.0

## 0.166.3

### Patch Changes

- 5b96741: Name commands in backticks in the selection notes, the sign-in hints, the update refusals and the Manager restart line, so a wrapped line keeps each command whole. `cotal mcp --help` now shows examples.
- Updated dependencies [5b96741]
- Updated dependencies [c1734e0]
- Updated dependencies [3eeb06f]
- Updated dependencies [ec9b5cb]
- Updated dependencies [de1995a]
  - @cotal-ai/workspace@0.166.3
  - @cotal-ai/core@0.166.3
  - @cotal-ai/lang@0.166.3

## 0.166.2

### Patch Changes

- f85c802: Release an unissued native connection request only after a matching terminal name refusal, so a conflicting name does not trap later requests. Preserve unknown recovery state and explain legacy name conflicts without displaying server text. Opt in to terminal refusals without changing older clients' behavior, and distinguish hosted name refusal from local automatic numbering.
- Updated dependencies [e7f9ee0]
  - @cotal-ai/workspace@0.166.2
  - @cotal-ai/core@0.166.2
  - @cotal-ai/lang@0.166.2

## 0.166.1

### Patch Changes

- Updated dependencies [04338d1]
- Updated dependencies [1eed7a4]
- Updated dependencies [eaaafc4]
- Updated dependencies [eaffa0a]
- Updated dependencies [ef7e5c4]
- Updated dependencies [d4eee72]
- Updated dependencies [2708bfd]
- Updated dependencies [3fb9ae2]
  - @cotal-ai/workspace@0.166.1
  - @cotal-ai/core@0.166.1
  - @cotal-ai/lang@0.166.1

## 0.166.0

### Minor Changes

- eb012be: Withdraw harness permission requests, released in 0.165.0. A Claude Code connector no longer holds a permission prompt for its owner to answer from another session, so Claude Code's own dialog is the only way to answer one. This removes the `perm` answer subject, the `cotal_permissions_<space>` bucket and its readers, the `@cotal-ai/core/permissions` export, the `request` field on a presence condition and `permissionRequests` on a Manager `status.connectors` row. The Manager cluster advances to revision 51. A space set up on 0.165 keeps the bucket, which this release neither reads nor writes.

### Patch Changes

- cb88e19: Keep auth implementation helpers private and remove an unused managed-actor revoke wrapper without changing the published package exports.
- cc7a9af: Remove an unused auth smoke probe that still expected Mesh manifests to deploy through spawn --file, keeping the maintained user-mode teardown suite as coverage.
- Updated dependencies [3bebc51]
- Updated dependencies [126e7e5]
- Updated dependencies [af1cfe4]
- Updated dependencies [18b3348]
- Updated dependencies [38ce17f]
- Updated dependencies [2947faa]
- Updated dependencies [a1093f9]
- Updated dependencies [3d2ef16]
- Updated dependencies [2e6753b]
- Updated dependencies [3b09cff]
- Updated dependencies [6446895]
- Updated dependencies [eb012be]
  - @cotal-ai/workspace@0.166.0
  - @cotal-ai/core@0.166.0
  - @cotal-ai/lang@0.166.0

## 0.165.4

### Patch Changes

- Updated dependencies [16d0381]
- Updated dependencies [20ed7a7]
- Updated dependencies [5413861]
- Updated dependencies [d5ecb99]
  - @cotal-ai/core@0.165.4
  - @cotal-ai/workspace@0.165.4
  - @cotal-ai/lang@0.165.4

## 0.165.3

### Patch Changes

- Updated dependencies [3b68b85]
  - @cotal-ai/lang@0.165.3
  - @cotal-ai/core@0.165.3
  - @cotal-ai/workspace@0.165.3

## 0.165.2

### Patch Changes

- Updated dependencies [f419ba9]
- Updated dependencies [54b892f]
- Updated dependencies [9edbf60]
- Updated dependencies [c040eec]
  - @cotal-ai/core@0.165.2
  - @cotal-ai/lang@0.165.2
  - @cotal-ai/workspace@0.165.2

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.
- Updated dependencies [78aa32d]
  - @cotal-ai/core@0.165.1
  - @cotal-ai/workspace@0.165.1
  - @cotal-ai/lang@0.165.1

## 0.165.0

### Minor Changes

- 8325513: The owner of a Claude agent launched in a permission mode that asks can now approve or deny its permission prompts from another session, while Claude's own dialog keeps working.
  
  The first answer applies, and a denial's note reaches Claude as the reason. The connector holds each prompt on Claude's `PermissionRequest` hook and keeps one record per prompt in the new `cotal_permissions_<space>` bucket, which space setup creates and a restore recreates empty. An owner's interactive principal reads the records by binding its own lifecycle's `perm_` pull consumer, which a provisioner opens with `CotalEndpoint.openPermissionReader`; no principal can create a consumer on the bucket. Answers ride the new `cotal.<space>.perm.<agentOwner>.<agentActor>.<runtimeId>.<owner>.<actor>` rail to the one process that holds the prompt, and only the owner's interactive principals may publish there, so no agent's credential can answer its own prompt or a sibling's. A Yes at the terminal settles only prompts of the scope that ran it, so a background subagent's prompt survives the main thread's turn. `CotalEndpoint` gains `openPermissionHolder`, `openPermissionReader`, `watchPermissions` and `answerPermission`, and the `approval` presence condition can name the held prompt in `request`. Every Manager `status.connectors` row now reports `permissionRequests`, true only on a user-auth mesh, and the Manager cluster advances to revision 50. A static mint refuses to mark a credential interactive, and on an open mesh prompts stay with the terminal. See SPEC §8.2.

### Patch Changes

- 155234c: Pin `@nats-io/nkeys` to 2.0.3. Its 2.1.0 release no longer exposes the module the credential signer imports, so every fresh install and every update crashed at start with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- Updated dependencies [6c77c15]
- Updated dependencies [8325513]
- Updated dependencies [e3777e8]
- Updated dependencies [0fa02a8]
- Updated dependencies [71c39a3]
- Updated dependencies [18d2cda]
- Updated dependencies [155234c]
- Updated dependencies [100ea17]
- Updated dependencies [9eb591d]
- Updated dependencies [ab8290f]
- Updated dependencies [2896d81]
  - @cotal-ai/core@0.165.0
  - @cotal-ai/workspace@0.165.0
  - @cotal-ai/lang@0.165.0

## 0.164.18

### Patch Changes

- @cotal-ai/core@0.164.18
  - @cotal-ai/lang@0.164.18
  - @cotal-ai/workspace@0.164.18

## 0.164.17

### Patch Changes

- @cotal-ai/core@0.164.17
  - @cotal-ai/lang@0.164.17
  - @cotal-ai/workspace@0.164.17

## 0.164.16

### Patch Changes

- Updated dependencies [e433bee]
- Updated dependencies [f305af8]
  - @cotal-ai/workspace@0.164.16
  - @cotal-ai/core@0.164.16
  - @cotal-ai/lang@0.164.16

## 0.164.15

### Patch Changes

- @cotal-ai/core@0.164.15
  - @cotal-ai/lang@0.164.15
  - @cotal-ai/workspace@0.164.15

## 0.164.14

### Patch Changes

- Updated dependencies [517000a]
  - @cotal-ai/workspace@0.164.14
  - @cotal-ai/core@0.164.14
  - @cotal-ai/lang@0.164.14

## 0.164.13

### Patch Changes

- Updated dependencies [e2c838e]
  - @cotal-ai/workspace@0.164.13
  - @cotal-ai/core@0.164.13
  - @cotal-ai/lang@0.164.13

## 0.164.12

### Patch Changes

- Updated dependencies [4bc2211]
  - @cotal-ai/workspace@0.164.12
  - @cotal-ai/core@0.164.12
  - @cotal-ai/lang@0.164.12

## 0.164.11

### Patch Changes

- @cotal-ai/core@0.164.11
  - @cotal-ai/lang@0.164.11
  - @cotal-ai/workspace@0.164.11

## 0.164.10

### Patch Changes

- Updated dependencies [2a4d8fa]
- Updated dependencies [1ad9989]
  - @cotal-ai/core@0.164.10
  - @cotal-ai/workspace@0.164.10
  - @cotal-ai/lang@0.164.10

## 0.164.9

### Patch Changes

- cf93466: Expose native connection custody for a standalone auth authority plane. Hosts can compare tracked server/connection IDs with the broker's account census and await terminal connection closure, without receiving credentials or raw connection objects from that inventory.
- Updated dependencies [3664f96]
- Updated dependencies [35db3ae]
- Updated dependencies [a926514]
  - @cotal-ai/core@0.164.9
  - @cotal-ai/workspace@0.164.9
  - @cotal-ai/lang@0.164.9

## 0.164.8

### Patch Changes

- Updated dependencies [c2db3ac]
  - @cotal-ai/workspace@0.164.8
  - @cotal-ai/core@0.164.8
  - @cotal-ai/lang@0.164.8

## 0.164.7

### Patch Changes

- 1c18181: Keep remote Manager registrations protected while their registration executor is connected.
  
  Host reconciliation now requires complete liveness evidence that both the target's serving principal and its separate registration executor are gone before changing its credential family or reopening its gate. The executor identity comes from the target gate, including for cross-owner recovery. Abandoned registrations remain recoverable, and incomplete evidence refuses recovery.
- Updated dependencies [38947c4]
- Updated dependencies [1c18181]
  - @cotal-ai/workspace@0.164.7
  - @cotal-ai/core@0.164.7
  - @cotal-ai/lang@0.164.7

## 0.164.6

### Patch Changes

- 9905ad2: Sign in through an issuer-authorized product discovery name.
  
  `cotal login <name>` and daemon sign-in or setup with `--idp <name>` resolve the provider's HTTPS root document and require the issuer's own root to endorse the name with `discoveryNames`. The roots must agree on issuer and audience. The typed root may use its own HTTPS auth origin or the issuer root's complete IdP URL, and other third-origin URLs are refused before approval. Login proofs retain the typed root's pins. Saved accounts and catalog origin checks keep using the resolved IdP URL. Cloud defaults and explicit account migration keep their current behavior.
- Updated dependencies [9905ad2]
- Updated dependencies [50d24a9]
- Updated dependencies [b86b5c5]
  - @cotal-ai/workspace@0.164.6
  - @cotal-ai/core@0.164.6
  - @cotal-ai/lang@0.164.6

## 0.164.5

### Patch Changes

- 250cff2: Expired migration approvals now name the migration command and the saved old auth URL to retry. Ordinary sign-in guidance is unchanged.
- @cotal-ai/core@0.164.5
  - @cotal-ai/lang@0.164.5
  - @cotal-ai/workspace@0.164.5

## 0.164.4

### Patch Changes

- d779cec: Move fresh Cloud sign-ins to cotal.cloud and support deliberate migration of existing account registrations with fresh approval.
  
  The old issuer must endorse the new native origin. Migration checks the same issuer, subject, audience and catalog spaces before replacing registrations. Existing service sessions and native authority records retain their saved endpoints, and upgrading alone leaves legacy registrations unchanged.
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [d779cec]
  - @cotal-ai/core@0.164.4
  - @cotal-ai/workspace@0.164.4
  - @cotal-ai/lang@0.164.4

## 0.164.3

### Patch Changes

- @cotal-ai/core@0.164.3
  - @cotal-ai/lang@0.164.3
  - @cotal-ai/workspace@0.164.3

## 0.164.2

### Patch Changes

- Updated dependencies [ad89bcd]
  - @cotal-ai/workspace@0.164.2
  - @cotal-ai/core@0.164.2
  - @cotal-ai/lang@0.164.2

## 0.164.1

### Patch Changes

- Updated dependencies [30c1f57]
- Updated dependencies [45a4655]
  - @cotal-ai/core@0.164.1
  - @cotal-ai/workspace@0.164.1
  - @cotal-ai/lang@0.164.1

## 0.164.0

### Minor Changes

- 471b464: Publish bounded tool inputs and results to permitted event readers and show them in interactive console details and dashboard Work turns.
  
  Payloads use a separate owner-scoped rail. Owners and space admins can read them by default, while another owner needs an explicit concrete event-channel grant. Cotal tool payloads are excluded. Use `--no-event-payloads` or a persona's `eventPayloads: false` to retain names and times without publishing inputs or results. The credential grant enforces withholding. The Manager cluster advances to revision 49 for the optional boolean `spawn.eventPayloads` input.
  
  Full backups retain payload frames and their owner-scoped subjects. Registry-only restores leave payloads empty. New backups use format v3, and restore continues to accept the exact v1 and v2 inventories. A space without the payload stream keeps publishing tool names and times and reports that payloads are unavailable until its broker setup is upgraded.

### Patch Changes

- Updated dependencies [471b464]
- Updated dependencies [f01f90a]
- Updated dependencies [471b464]
- Updated dependencies [b16460a]
  - @cotal-ai/core@0.164.0
  - @cotal-ai/workspace@0.164.0
  - @cotal-ai/lang@0.164.0

## 0.163.5

### Patch Changes

- 23e3171: Manager service sign-ins now accept configuration paths protected by a proven user private group. Discovery reuses the protected-path ownership and ACL checks on pinned physical entries. When proof is unavailable, the skipped-service report offers a mode change or installation of the ACL utility without changing the service store.
- aa9d3c8: Agents launched on a second computer use a numbered name when that computer cannot continue the requested name's retained transcript.
  
  The manager and connector share the acknowledged transcript startup check. Unreadable state or retained counts refuse the launch before provisioning, and pinned names are never silently renamed. Supervisor credentials can read CHAT subject counts for this check without reading message bodies. On older hosts that deny this metadata read, the manager logs the permission gap and leaves the agent's existing startup check in charge. Delegated runtimes are unchanged.
- Updated dependencies [a1cef07]
- Updated dependencies [23e3171]
- Updated dependencies [aa9d3c8]
  - @cotal-ai/core@0.163.5
  - @cotal-ai/workspace@0.163.5
  - @cotal-ai/lang@0.163.5

## 0.163.4

### Patch Changes

- 9222e04: Reduce active broker resources for channel-less agents and derived membership. The membership feed is now Memory-backed with explicit privileged legacy conversion, while empty channel read ACLs omit the DLV durable and its bind grants without changing DM or File-backed lease state. Chat adapters pass the resolved read ACL, chat admission reads back only provisioned durables, and an unexpected denied bind still refuses startup.
- 4f982d6: A sign-out whose discovered-space cleanup fails after the cached login was removed reports the login as cleared again. It had started to report that local cleanup was not confirmed. The daemon also declares the skipped Manager services list that its sign-out result already carries.
- 6903567: Signing in refreshes matching Manager service sign-ins on the same machine with the same approval. Service stores are checked for ownership, provider and account before their private session is updated, and sign-in reports the services it refreshed. Services with local overrides or unprovable stores are skipped with recovery guidance without interrupting account sign-in or local logout.
- d9a44bd: Skipped Manager service sign-ins now print the command that opens the service log containing its sign-in instructions.
- Updated dependencies [9222e04]
- Updated dependencies [6903567]
- Updated dependencies [7ca7580]
- Updated dependencies [a8775ea]
  - @cotal-ai/core@0.163.4
  - @cotal-ai/workspace@0.163.4
  - @cotal-ai/lang@0.163.4

## 0.163.3

### Patch Changes

- 0d10441: The issued-profile census models the anycast records bucket and treats a publish of one key as not covering that stream. The smoke runs in the CI suite.
- Updated dependencies [6f00d97]
- Updated dependencies [cc11f40]
  - @cotal-ai/lang@0.163.3
  - @cotal-ai/core@0.163.3
  - @cotal-ai/workspace@0.163.3

## 0.163.2

### Patch Changes

- 7c965d7: Hosted auth planes can persist callout account claim transitions and renew callout credentials without changing account or user identities. The auth store now validates claim authority continuity and atomically stores same-key callout and sentinel generations.
- 4e65a2a: Fresh CLI guidance points to Cotal Cloud sign-in when no space is known.
  Correct sign-in help and empty-space guidance, avoid connector installation during login, and point status at the shipped default launch without warnings about nonexistent folder personas. Keep multiline seed refusals readable while preserving permission checks and local broker alternatives.
- 7c11c40: Refused or expired sign-ins now tell you how to sign in again, including when a space catalog refuses your session. Recovery uses `cotal login` for Cotal Cloud and names `--idp` only for another provider.
- Updated dependencies [4e65a2a]
- Updated dependencies [5712551]
- Updated dependencies [7c965d7]
- Updated dependencies [7c11c40]
  - @cotal-ai/workspace@0.163.2
  - @cotal-ai/core@0.163.2
  - @cotal-ai/lang@0.163.2

## 0.163.1

### Patch Changes

- @cotal-ai/core@0.163.1
  - @cotal-ai/lang@0.163.1
  - @cotal-ai/workspace@0.163.1

## 0.163.0

### Minor Changes

- 94985e3: Selections made with `cotal use` now apply in every folder, overriding the folder's running space.
  
  Automatically adopted selections preserve running-project targeting. Older selection pointers are treated as explicit until cleared. Native foreground spawn prints its target and uses this terminal without asking again, while detached launches still require a Manager choice when no default exists.

### Patch Changes

- ef6651a: Signing in as a different account at the same provider now deletes the previous account's discovered-space credential files along with their registrations.
  This applies to `cotal login` and to the default daemon's `cotal daemon login` and `setup`. Only the sentinel file each discovered registration kept in its catalog folder is deleted, and never one reached through a symbolic link below the account's catalog folder; manual registrations and their files stay. A file that cannot be deleted is named and the run exits 4 (`OPERATION_PARTIAL`) after signing in; `daemon login` JSON lists such files in `credentialsKept`, and the desktop app keeps the new sign-in while showing the same files and cleanup. A separate `--daemon-home` still never changes the shared registry or its credentials.
- f8801fc: Sign in to Cotal Cloud from the terminal without knowing its provider URL.
  
  Default fresh sign-in to Cotal Cloud, add the same --cloud shorthand to account and daemon sign-in, select a personal or sole space after approval, and open approval in a browser when a desktop terminal supports it. Keep custom providers and printed approval instructions available.
- d1b321c: Hosted manager reads refuse promptly when their authorization dependencies stall.
  One five-second budget covers token acquisition, the authority request and response-body
  completion. Pending HTTP work is aborted without cancelling other callers' token reads,
  and no stale authorization is reused.
- Updated dependencies [ef6651a]
- Updated dependencies [f8801fc]
- Updated dependencies [94985e3]
  - @cotal-ai/workspace@0.163.0
  - @cotal-ai/core@0.163.0
  - @cotal-ai/lang@0.163.0

## 0.162.0

### Minor Changes

- 1207cf2: Include workflow permission in the default scope of a full actor grant so it can delegate the shipped default persona. Explicit scopes and existing grants remain unchanged.

### Patch Changes

- Updated dependencies [21f573f]
- Updated dependencies [03b2e19]
- Updated dependencies [74e192c]
- Updated dependencies [55a5cc8]
  - @cotal-ai/core@0.162.0
  - @cotal-ai/workspace@0.162.0
  - @cotal-ai/lang@0.162.0

## 0.161.1

### Patch Changes

- c732226: Keep hosted Manager registration cleanup recoverable after a local space is removed. Save the original authority and instance identity without copying credentials, retain pending and unknown outcomes across restarts and uninstall, and never automatically repeat an unconfirmed removal.
- Updated dependencies [fa2aece]
  - @cotal-ai/core@0.161.1
  - @cotal-ai/workspace@0.161.1
  - @cotal-ai/lang@0.161.1

## 0.161.0

### Patch Changes

- b003fb5: Disconnecting or uninstalling the daemon now removes its local service credentials and identity records.
  
  Disconnect removes the selected connection's resume intent, private service store, registration request and identity after closing the responder and renewal source. Uninstall removes those records for every space under lifetime exclusion. Removal failures exit non-zero and keep the installation receipt for retry. These commands do not revoke remote authority, and their output names dashboard removal for that action.
  
  Sign-out output now explains that an already connected daemon continues on its own service proof and names local disconnect and dashboard removal as the ways to end it. Reconnecting after explicit disconnect requires a new registration and approval.
- c24b2e8: Token reads that remain rate-limited now expose the provider's retry timing in a typed error.
  `IdpRateLimitedError` carries HTTP status 429 and an optional `retryAfterSeconds` from the final
  response, without adding retries or inventing a delay when neither retry header is usable.
- a8373df: Computers report CPU, memory, home-volume storage and uptime through the daemon's account heartbeat and local status.
- @cotal-ai/core@0.161.0
  - @cotal-ai/lang@0.161.0
  - @cotal-ai/workspace@0.161.0

## 0.160.8

### Patch Changes

- 68a9ac5: Add confirmed sign-out and disconnect controls to desktop Settings.
  
  Sign-out shares the CLI's provider-session revocation and local sign-in cleanup while leaving existing computer connections running. Disconnect uses the existing per-space operations and reports incomplete outcomes without claiming credential erasure or remote revocation.
- Updated dependencies [c7c509c]
  - @cotal-ai/core@0.160.8
  - @cotal-ai/workspace@0.160.8
  - @cotal-ai/lang@0.160.8

## 0.160.7

### Patch Changes

- 7551eb9: The daemon's account computer registration now lists the Managers the computer hosts, so the account host can show a Manager under the name you gave the computer.
- Updated dependencies [c0f7b08]
  - @cotal-ai/workspace@0.160.7
  - @cotal-ai/core@0.160.7
  - @cotal-ai/lang@0.160.7

## 0.160.6

### Patch Changes

- @cotal-ai/core@0.160.6
  - @cotal-ai/lang@0.160.6
  - @cotal-ai/workspace@0.160.6

## 0.160.5

### Patch Changes

- @cotal-ai/core@0.160.5
  - @cotal-ai/lang@0.160.5
  - @cotal-ai/workspace@0.160.5

## 0.160.4

### Patch Changes

- @cotal-ai/core@0.160.4
  - @cotal-ai/lang@0.160.4
  - @cotal-ai/workspace@0.160.4

## 0.160.3

### Patch Changes

- 0cbf6e4: Connection teardown no longer hangs when the broker closes a connection during its drain.
  Use the shared `drainAndClose` helper to end the drain wait on terminal closure or a short grace period, then close the connection.
- Updated dependencies [0cbf6e4]
- Updated dependencies [94313d0]
  - @cotal-ai/core@0.160.3
  - @cotal-ai/workspace@0.160.3
  - @cotal-ai/lang@0.160.3

## 0.160.2

### Patch Changes

- @cotal-ai/core@0.160.2
  - @cotal-ai/lang@0.160.2
  - @cotal-ai/workspace@0.160.2

## 0.160.1

### Patch Changes

- @cotal-ai/core@0.160.1
  - @cotal-ai/lang@0.160.1
  - @cotal-ai/workspace@0.160.1

## 0.160.0

### Patch Changes

- Updated dependencies [27135c6]
- Updated dependencies [409fbe8]
  - @cotal-ai/workspace@0.160.0
  - @cotal-ai/core@0.160.0
  - @cotal-ai/lang@0.160.0

## 0.159.1

### Patch Changes

- Updated dependencies [c43b597]
  - @cotal-ai/workspace@0.159.1
  - @cotal-ai/core@0.159.1
  - @cotal-ai/lang@0.159.1

## 0.159.0

### Patch Changes

- Updated dependencies [b6abf6c]
  - @cotal-ai/core@0.159.0
  - @cotal-ai/workspace@0.159.0
  - @cotal-ai/lang@0.159.0

## 0.158.1

### Patch Changes

- Updated dependencies [884b619]
  - @cotal-ai/core@0.158.1
  - @cotal-ai/workspace@0.158.1
  - @cotal-ai/lang@0.158.1

## 0.158.0

### Minor Changes

- f7f5cc6: Remove departed Manager registrations in user-auth spaces through the governing auth service.
  
  The command verifies the account that registered the Manager and reuses the static path's broker-absence and revision guards. The embedded authority also provides a trusted space-operator door for hosted computer removal. Census hints name the command, and hosts without the operation refuse without borrowing a local signer.

### Patch Changes

- Updated dependencies [8962134]
- Updated dependencies [f7f5cc6]
  - @cotal-ai/workspace@0.158.0
  - @cotal-ai/core@0.158.0
  - @cotal-ai/lang@0.158.0

## 0.157.9

### Patch Changes

- e3438f8: Auth service restarts no longer wait for the full history of connection receipts before opening HTTP listeners. Native receipt cleanup continues in bounded background batches, keeps service evidence, fences on corrupt evidence and stops between store operations when the service closes.
- @cotal-ai/core@0.157.9
  - @cotal-ai/lang@0.157.9
  - @cotal-ai/workspace@0.157.9

## 0.157.8

### Patch Changes

- @cotal-ai/core@0.157.8
  - @cotal-ai/lang@0.157.8
  - @cotal-ai/workspace@0.157.8

## 0.157.7

### Patch Changes

- 43a8973: Cotal update waits through short hosting outages before checking running Manager continuity.
  Remote credential exchanges retry timeouts and HTTP 5xx responses within a shared two-minute budget, while HTTP 4xx denials still fail without retry. An exhausted wait names the host and asks you to run the update again without re-registering the space.
- f93e549: Retrying a managed launch after an enrollment or bearer preflight failure no longer loses the agent name.
  
  Participant managers retain the unlaunched enrollment's token and request identity in their secret store and replay them for the same caller and persona authority. Each retry carries fresh observed-spawn authorization so an uncommitted attempt can recover after the earlier observation expires. Changed authority is refused with a recovery message instead of replacing the pending token.
- 4246cca: Connect a headless computer to your account with one setup command, refresh its agent applications on rerun, and show recovery guidance when none are available.
- @cotal-ai/core@0.157.7
  - @cotal-ai/lang@0.157.7
  - @cotal-ai/workspace@0.157.7

## 0.157.6

### Patch Changes

- Updated dependencies [4ad09f7]
- Updated dependencies [ca6f40b]
  - @cotal-ai/core@0.157.6
  - @cotal-ai/workspace@0.157.6
  - @cotal-ai/lang@0.157.6

## 0.157.5

### Patch Changes

- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.
- 53c4fea: Keep this computer's space connections synchronized with account dashboard choices.
- Updated dependencies [a722365]
  - @cotal-ai/core@0.157.5
  - @cotal-ai/workspace@0.157.5
  - @cotal-ai/lang@0.157.5

## 0.157.4

### Patch Changes

- 560f0b3: Connect computers to signed-in accounts and reconcile dashboard space bindings through the machine daemon.
- @cotal-ai/core@0.157.4
  - @cotal-ai/lang@0.157.4
  - @cotal-ai/workspace@0.157.4

## 0.157.3

### Patch Changes

- 8ad8b1b: Retry a rate-limited IdP token read once when its advertised delay fits the original timeout. Honor Retry-After and X-Retry-After without replaying Manager startup, authority preparation or any other operation that consumes the proof.
- @cotal-ai/core@0.157.3
  - @cotal-ai/lang@0.157.3
  - @cotal-ai/workspace@0.157.3

## 0.157.2

### Patch Changes

- @cotal-ai/core@0.157.2
  - @cotal-ai/lang@0.157.2
  - @cotal-ai/workspace@0.157.2

## 0.157.1

### Patch Changes

- @cotal-ai/core@0.157.1
  - @cotal-ai/lang@0.157.1
  - @cotal-ai/workspace@0.157.1

## 0.157.0

### Patch Changes

- Updated dependencies [df601ae]
- Updated dependencies [3bd9391]
  - @cotal-ai/core@0.157.0
  - @cotal-ai/workspace@0.157.0
  - @cotal-ai/lang@0.157.0

## 0.156.0

### Patch Changes

- 80b1c38: Daemon disconnect and graceful shutdown cancel pending service HTTP requests instead of waiting for network timeouts.
  
  Cancellation reaches startup metadata, registration, credential and ready requests, including sign-in proof acquisition. Explicit disconnect still forgets resume intent, while shutdown preserves it.
- ccc9d7e: Daemon service connections now report locally expired credentials instead of an unreachable space or broker.
  The renewal source preserves a fixed expiry classification, and the daemon reports `LIFECYCLE_BLOCKED`
  with native code `CREDENTIAL_EXPIRED` and a clock-check remedy. A newly returned sign-in proof
  already expired by the local clock uses the same diagnosis before any space request. Expiry checks
  and request replay stay unchanged.
- Updated dependencies [24bf62a]
- Updated dependencies [80b1c38]
- Updated dependencies [f167bea]
- Updated dependencies [ccc9d7e]
- Updated dependencies [b814b95]
  - @cotal-ai/core@0.156.0
  - @cotal-ai/workspace@0.156.0
  - @cotal-ai/lang@0.156.0

## 0.155.2

### Patch Changes

- @cotal-ai/core@0.155.2
  - @cotal-ai/lang@0.155.2
  - @cotal-ai/workspace@0.155.2

## 0.155.1

### Patch Changes

- 6fb9f63: Daemon sign-in now reports an initial device-authorization refusal without suggesting a session was saved.
  It exits 2 with guidance to check the provider auth base URL and client ID. Failures that may occur after persistence keep their warning.
- Updated dependencies [435b339]
- Updated dependencies [c43bcd9]
  - @cotal-ai/workspace@0.155.1
  - @cotal-ai/core@0.155.1
  - @cotal-ai/lang@0.155.1

## 0.155.0

### Patch Changes

- a9260af: The machine daemon now reports a malformed IdP timeout setting before it starts.
  It uses the same timeout validation as direct sign-in, so an invalid
  `COTAL_IDP_TIMEOUT_MS` no longer appears as a provider refusal during daemon sign-in.
  The setting accepts whole milliseconds from 1 to 2147483647, preventing fractional
  values from failing inside a request and oversized delays from becoming a 1ms timeout.
- 53dd69c: Daemon sign-in and space refresh now identify damaged local caches and explain how to recover.
  Sign-in checks both caches before requesting device approval or saving a replacement session.
  Malformed provider keys and session records receive the same cache recovery guidance.
- Updated dependencies [fb752e3]
- Updated dependencies [b0bfafa]
- Updated dependencies [43cbaa0]
  - @cotal-ai/core@0.155.0
  - @cotal-ai/workspace@0.155.0
  - @cotal-ai/lang@0.155.0

## 0.154.0

### Minor Changes

- 488646a: Daemon setup makes a computer ready to launch agents from its space.
  The machine daemon supervises a stock Manager per space, resumes it after restart, and reports
  launch-readiness separately from machine-service approval. Setup re-probes the pinned Manager on
  reruns and reports its identity at `manager.instanceId`, while top-level `instanceId` remains the
  machine-service registration. Use `--no-manager` for connection-only setup; `--wait` requires it.
  Hosted status includes observation time, exit and stop diagnostics, and bounded private rotating logs.
  Setup restarts a mismatched daemon through its recorded native service. Installed npm replacement
  verifies the new entry before releasing the daemon to its recorded supervisor. `cotal update`
  checks hosted custody and waits for hosted Manager readiness to return. Self-update also reloads
  a mismatched default daemon from the same installation when it hosts no Managers.
  Setup and update never restart a service pinned to another installation. Setup reuses compatible
  hosting operations or names both installations and the reinstall choices. Update reports the
  other daemon's installation and version after reconciling its own installation.
  Update reports and skips hosted records without a live child, and gives a disconnect remedy for
  live custody that cannot be confirmed. Native restart failures retain their cause and name
  `cotal daemon start`; a failed rollback no longer hides the primary failure.
  Update keeps its ordinary continuity checks when Linux has no runtime directory for a daemon.
  New native jobs mark their launch, and generation activation verifies that marker against the
  recorded same-install source before exiting for the supervisor.
  Setup reports unsupported machine-service registration with the same state as service status and
  preserves the provider session check in its sign-in step.
  Setup requires an available connector in the hosted Manager's fresh status before reporting launch-ready,
  and allows time for daemon reconciliation before Manager readiness.
  Setup validates usage without installing or reconciling connector packages in the invoking shell.
  The daemon reconciles stock connectors in its own environment before hosting and prepares the
  default persona in the Manager's own catalog. A bare npm upgrade prepares idle Managers and
  restarts first. The new daemon refuses stale connectors with a repair command and backed-off
  retry, so the old generation never reopens launches after a partial shared-store reconciliation.
  Uninstall removes only per-space hosting records and works with the default daemon home's lock file.
  Corrupt hosting records refuse only their space and setup repairs them after readiness succeeds.
  Periodic liveness uses the parent IPC channel without auth callouts and never restarts for the
  daemon's own authority outage. Fresh pinned status probes withdraw stale readiness. Child recovery
  requires repeated IPC misses and an empty-seat preservation fence. Stopped status retains the
  Manager identity and observation, and daemon sign-in refusals consistently name daemon login.
  Pending upgrades count seats without fencing admission, back off activation attempts, and show the
  installed version and waiting cause in status. Foreground daemons stay running after replacement.
  Endpoint limit refusals stop parsing immediately and allow already accepted finite replies a bounded
  flush before closing the connection.

### Patch Changes

- 71dbfad: Expose an optional non-secret store-failure classification in service renewal state. Report damaged daemon ready and renewal records as local-state conflicts rather than remote outages, preserving records and request IDs for deliberate recovery.
- Updated dependencies [221cab0]
- Updated dependencies [71dbfad]
- Updated dependencies [ed8962e]
- Updated dependencies [27c1356]
- Updated dependencies [f579412]
- Updated dependencies [05bb3d3]
- Updated dependencies [f45357d]
  - @cotal-ai/lang@0.154.0
  - @cotal-ai/core@0.154.0
  - @cotal-ai/workspace@0.154.0

## 0.153.1

### Patch Changes

- @cotal-ai/core@0.153.1
  - @cotal-ai/lang@0.153.1
  - @cotal-ai/workspace@0.153.1

## 0.153.0

### Patch Changes

- Updated dependencies [b4eba66]
- Updated dependencies [8d15e70]
- Updated dependencies [7aaa5bf]
- Updated dependencies [9bdc7f4]
  - @cotal-ai/workspace@0.153.0
  - @cotal-ai/core@0.153.0
  - @cotal-ai/lang@0.153.0

## 0.152.0

### Patch Changes

- 1f4700a: Use the selected daemon home's sign-in for service registration and activation. Authority and renewal calls carry an explicit provider-session directory, so a separate daemon cannot borrow the default home's account; callers that omit the directory keep their existing behavior.
- Updated dependencies [4bd669c]
- Updated dependencies [1f4700a]
- Updated dependencies [1fec76f]
  - @cotal-ai/core@0.152.0
  - @cotal-ai/workspace@0.152.0
  - @cotal-ai/lang@0.152.0

## 0.151.3

### Patch Changes

- Updated dependencies [6b64880]
- Updated dependencies [35ddf95]
- Updated dependencies [c854313]
- Updated dependencies [15b04d7]
- Updated dependencies [97e0466]
  - @cotal-ai/workspace@0.151.3
  - @cotal-ai/core@0.151.3
  - @cotal-ai/lang@0.151.3

## 0.151.2

### Patch Changes

- Updated dependencies [0adb23c]
  - @cotal-ai/workspace@0.151.2
  - @cotal-ai/core@0.151.2
  - @cotal-ai/lang@0.151.2

## 0.151.1

### Patch Changes

- f84069e: The docs site now has a TypeScript reference for every published package, generated from source. Each of these packages' entry files gains a `@module index` comment so the reference names the main import path `index` instead of leaving it blank. The published code is otherwise unchanged.
- Updated dependencies [dd3d984]
- Updated dependencies [f84069e]
  - @cotal-ai/workspace@0.151.1
  - @cotal-ai/core@0.151.1
  - @cotal-ai/lang@0.151.1

## 0.151.0

### Patch Changes

- c986cc1: Host permission-scoped endpoint discovery inside the auth service with explicit registry opt-in.
  
  The builtin auth-service preset accepts `--registry`; multi-space auth manifests enable it per entry. Embedders supply `registryService` through the same auth lifecycle. Signing authority stays in auth, reader and serving credentials stay separate, serving renewal uses the native issuance fence, and restart recovery retains the original instance and native gate operation. The registry is disabled by default and stops with its auth plane.
- dacb515: `cotal login` no longer warns that chat refuses when you have saved a chat name, and a refused chat name now names the remedy the surface you use offers. When no handle is recorded and no name is saved, `cotal login` names both `--name` and `cotal config set name`; with a saved name it says chat sessions use it. `resolveChatName` now requires the caller's own `remedy` option, so `cotal chat` still offers `--name` and the terminal app offers Change your name (ctrl+p). A sign-in with no handle on record now also lists that remedy.
- Updated dependencies [c986cc1]
- Updated dependencies [dacb515]
- Updated dependencies [143a69e]
- Updated dependencies [38f5bb2]
- Updated dependencies [7350dcc]
- Updated dependencies [6e67bbf]
- Updated dependencies [e7cb990]
- Updated dependencies [6661f53]
  - @cotal-ai/core@0.151.0
  - @cotal-ai/workspace@0.151.0
  - @cotal-ai/lang@0.151.0

## 0.150.0

### Patch Changes

- Updated dependencies [8e2ba65]
- Updated dependencies [8ff39d3]
  - @cotal-ai/core@0.150.0
  - @cotal-ai/lang@0.150.0
  - @cotal-ai/workspace@0.150.0

## 0.149.0

### Minor Changes

- 2d497ad: `createManagerInstanceIdentity` and `createAuthInstanceIdentity` take a function that returns the identity, and call it only when the root has no record. A caller that already holds an identity passes it back from that function. The manager and the auth service no longer read the record themselves before asking for one.

### Patch Changes

- 7068f2b: Batch workflow inventory record reads so a few hundred completed runs do not require separate reads for every record. Preserve dotted endpoint names, program validation, deleted-record handling and unreadable revocation reporting. Only list credentials gain the records Direct Get permission; single-run reads and checkpoint answers keep their existing permissions.
- Updated dependencies [7068f2b]
- Updated dependencies [2d497ad]
- Updated dependencies [441ed3b]
- Updated dependencies [dd76ef4]
  - @cotal-ai/core@0.149.0
  - @cotal-ai/workspace@0.149.0
  - @cotal-ai/lang@0.149.0

## 0.148.2

### Patch Changes

- @cotal-ai/core@0.148.2
  - @cotal-ai/lang@0.148.2
  - @cotal-ai/workspace@0.148.2

## 0.148.1

### Patch Changes

- @cotal-ai/core@0.148.1
  - @cotal-ai/lang@0.148.1
  - @cotal-ai/workspace@0.148.1

## 0.148.0

### Patch Changes

- Updated dependencies [c8cf718]
  - @cotal-ai/core@0.148.0
  - @cotal-ai/workspace@0.148.0
  - @cotal-ai/lang@0.148.0

## 0.147.8

### Patch Changes

- @cotal-ai/core@0.147.8
  - @cotal-ai/lang@0.147.8
  - @cotal-ai/workspace@0.147.8

## 0.147.7

### Patch Changes

- @cotal-ai/core@0.147.7
  - @cotal-ai/lang@0.147.7
  - @cotal-ai/workspace@0.147.7

## 0.147.6

### Patch Changes

- @cotal-ai/core@0.147.6
  - @cotal-ai/lang@0.147.6
  - @cotal-ai/workspace@0.147.6

## 0.147.5

### Patch Changes

- @cotal-ai/core@0.147.5
  - @cotal-ai/lang@0.147.5
  - @cotal-ai/workspace@0.147.5

## 0.147.4

### Patch Changes

- c733b63: Let remote manager boot scans skip cleared goal-index entries so a terminal goal does not prevent reconciliation of remaining live goals. Keep purged entries and malformed live rows as errors.
- Updated dependencies [49e8694]
  - @cotal-ai/core@0.147.4
  - @cotal-ai/workspace@0.147.4
  - @cotal-ai/lang@0.147.4

## 0.147.3

### Patch Changes

- @cotal-ai/core@0.147.3
  - @cotal-ai/lang@0.147.3
  - @cotal-ai/workspace@0.147.3

## 0.147.2

### Patch Changes

- 30d8538: An @mention at the end of a sentence, such as `thanks @ops-lead.`, now reaches the person it names. `mentionsIn` ends each name on a letter, digit or `_`, because a chat name cannot end in `.` or `-`, so `cotal send`, `cotal chat`, the console and the dashboard no longer store the mention as `ops-lead.`. When a chat session's default name breaks the chat name rule, such as an OS login of `John Doe`, the refusal prints on its own and names `--name` and `cotal config set name`, and for a handle an older cotal recorded, signing in again. `cotal login` prints the chat name it recorded, or `none` with how to save one.
- ecd837e: Avoid checking alias custody twice within one root-credential validation pass. The existing later root mapping check, explicit descendant alias check, and independent pre-sign and post-sign authority reads remain in place.
- Updated dependencies [30d8538]
  - @cotal-ai/core@0.147.2
  - @cotal-ai/workspace@0.147.2
  - @cotal-ai/lang@0.147.2

## 0.147.1

### Patch Changes

- @cotal-ai/core@0.147.1
  - @cotal-ai/lang@0.147.1
  - @cotal-ai/workspace@0.147.1

## 0.147.0

### Minor Changes

- b8b0ff4: `cotal chat` opens a session under one stable name that agents can mention, with no random suffix. Without `--name`, it takes the new `name` preference (`cotal config set name <name>`), else your handle on a user-auth space, else your OS login on an open or static space. Every chat name is 1 to 128 letters, digits, `_`, `.` or `-`, starting and ending with a letter, digit or `_`, so an `@name` reaches it. Breaking: `--name` no longer accepts a name outside that rule, such as one with a space or an `@`. `cotal login` now records a handle, the IdP's preferred user name, else its email's local part, else its name, the first that is a valid chat name, and `userStatus` returns it as `login.name`. The email is never the handle, so it does not appear in the roster. A user-auth sign-in made by an older cotal, or one whose IdP gives no valid chat name, has no handle on record, so `cotal chat` refuses with `AUTH_REQUIRED` until you sign in again or save a name. Once a `name` preference is saved, an older cotal refuses every preferences read with `defaults has an unknown key "name"` until it is upgraded or this version removes the name with `cotal config unset name`. The workspace exports `resolveChatName`, `chatNameProblem`, `nameInUse` and `nameInUseText`, and a second session under a name in use is warned with both ways to change it.

### Patch Changes

- Updated dependencies [b8b0ff4]
  - @cotal-ai/core@0.147.0
  - @cotal-ai/workspace@0.147.0
  - @cotal-ai/lang@0.147.0

## 0.146.0

### Patch Changes

- Updated dependencies [d312807]
- Updated dependencies [4536cfe]
- Updated dependencies [6cd9b65]
- Updated dependencies [e3cfcdb]
  - @cotal-ai/workspace@0.146.0
  - @cotal-ai/core@0.146.0
  - @cotal-ai/lang@0.146.0

## 0.145.1

### Patch Changes

- 4887f2e: A user-mode `cotal chat` session connects again. Since endpoint caller grants were added, the callout looked up a chat session as an actor grant when resolving its endpoint caller rights, found none and denied the connect, so every user-mode chat session was admitted but failed with `Authorization Violation`. The callout now mints a chat principal no endpoint capability without that lookup, as the spec states, and the chat arm stays its connect authority.
- @cotal-ai/core@0.145.1
  - @cotal-ai/lang@0.145.1
  - @cotal-ai/workspace@0.145.1

## 0.145.0

### Patch Changes

- Updated dependencies [d7b0be0]
  - @cotal-ai/core@0.145.0
  - @cotal-ai/workspace@0.145.0
  - @cotal-ai/lang@0.145.0

## 0.144.0

### Patch Changes

- @cotal-ai/core@0.144.0
  - @cotal-ai/lang@0.144.0
  - @cotal-ai/workspace@0.144.0

## 0.143.0

### Patch Changes

- Updated dependencies [3651b42]
  - @cotal-ai/core@0.143.0
  - @cotal-ai/workspace@0.143.0
  - @cotal-ai/lang@0.143.0

## 0.142.0

### Patch Changes

- Updated dependencies [3ad82f7]
- Updated dependencies [e16b8d9]
- Updated dependencies [32f93ed]
  - @cotal-ai/workspace@0.142.0
  - @cotal-ai/core@0.142.0
  - @cotal-ai/lang@0.142.0

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- Updated dependencies [d389b22]
- Updated dependencies [28b2628]
  - @cotal-ai/core@0.141.11
  - @cotal-ai/workspace@0.141.11
  - @cotal-ai/lang@0.141.11

## 0.141.10

### Patch Changes

- Updated dependencies [392b738]
  - @cotal-ai/workspace@0.141.10
  - @cotal-ai/core@0.141.10
  - @cotal-ai/lang@0.141.10

## 0.141.9

### Patch Changes

- Updated dependencies [8d5f0d5]
- Updated dependencies [f6ec096]
  - @cotal-ai/core@0.141.9
  - @cotal-ai/workspace@0.141.9
  - @cotal-ai/lang@0.141.9

## 0.141.8

### Patch Changes

- Updated dependencies [29b229c]
  - @cotal-ai/core@0.141.8
  - @cotal-ai/workspace@0.141.8
  - @cotal-ai/lang@0.141.8

## 0.141.7

### Patch Changes

- @cotal-ai/core@0.141.7
  - @cotal-ai/lang@0.141.7
  - @cotal-ai/workspace@0.141.7

## 0.141.6

### Patch Changes

- @cotal-ai/core@0.141.6
  - @cotal-ai/lang@0.141.6
  - @cotal-ai/workspace@0.141.6

## 0.141.5

### Patch Changes

- @cotal-ai/core@0.141.5
  - @cotal-ai/lang@0.141.5
  - @cotal-ai/workspace@0.141.5

## 0.141.4

### Patch Changes

- Updated dependencies [d53d362]
  - @cotal-ai/workspace@0.141.4
  - @cotal-ai/core@0.141.4
  - @cotal-ai/lang@0.141.4

## 0.141.3

### Patch Changes

- Updated dependencies [a77ee62]
  - @cotal-ai/core@0.141.3
  - @cotal-ai/workspace@0.141.3
  - @cotal-ai/lang@0.141.3

## 0.141.2

### Patch Changes

- 2eee225: Remote manager activation and renewal now identify their service contract by its closure digest. Command authority and serving descriptors agree with the registered core grant instead of naming only the root document. Permission rows and the manager command set are unchanged.
- @cotal-ai/core@0.141.2
  - @cotal-ai/lang@0.141.2
  - @cotal-ai/workspace@0.141.2

## 0.141.1

### Patch Changes

- @cotal-ai/core@0.141.1
  - @cotal-ai/lang@0.141.1
  - @cotal-ai/workspace@0.141.1

## 0.141.0

### Minor Changes

- bacabd0: An agent can define its helper on the spawn itself. `cotal_spawn` takes a `persona` record (the persona prompt, role, model, variant, description, channels and capabilities) next to `name`, and the helper runs from a private snapshot of it. `persona.save: true` also writes a catalog copy under that name, owned by the spawner. A cotal-lang program does the same with `spawn({ name, prompt, ... }, opts)`, and the run journal records the definition and its digest, so a resume never submits another one. `cotal_persona` takes `capabilities` and says how a saved persona is removed.
  
  A helper never gets more than its spawner holds. On a static mesh every spawn is measured against the spawner's issued evidence: each channel, the role and each capability token it does not hold is refused by name, and a spawner whose evidence does not resolve hands on nothing. Operator commands and admin agents are exempt. A workflow run's spawns are bounded by what its starter held when the run was admitted, on its host and on any other static manager its spawn reaches, which reads the run's admission. A `cotal run start --local` run's helpers get only channels within the `--admit-read` and `--admit-publish` ceiling. The static agent mint now grants task-queue rows for each `role:<r>` capability, so a spawner hands on a role it was given either way. On a participant manager the issuing host makes the agent that asked for a helper its ledger parent, taking the caller from the spawn request it observed, and a run's helper is parented to the run's starter and also bounded by the grant its admission recorded. A run revoked mid-step starts no further helper, and a persona a run saves is owned by its starter. The loopback `verify-enrollment` door a host platform asks decides the same parent and bound and answers `parent`, and a retry of the same enrollment gets the same answer.
  
  A seat started by foreground `cotal spawn`, or a bare `cotal join`, on a static mesh is now issued against its own lifecycle. Its credential has no expiry unless `--expires-in` or `--expires-at` is passed, is never renewed, and is retired when the seat leaves cleanly.
  
  Breaking: a static spawner that hands its helpers channels, capabilities or a role it does not hold is refused, an older issuing host refuses the new enrollment field, an older manager refuses a run's spawn, which now names its run, an older reader refuses an admission carrying `spawnExempt` or `delegation`, and an enrollment retry is refused when its read set is not its grant's, which is the case for a grant an older host wrote for a helper that named only a subscribe set. See UPGRADING.

### Patch Changes

- Updated dependencies [bacabd0]
  - @cotal-ai/core@0.141.0
  - @cotal-ai/lang@0.141.0
  - @cotal-ai/workspace@0.141.0

## 0.140.8

### Patch Changes

- Updated dependencies [e477c34]
  - @cotal-ai/core@0.140.8
  - @cotal-ai/workspace@0.140.8
  - @cotal-ai/lang@0.140.8

## 0.140.7

### Patch Changes

- Updated dependencies [ee13146]
  - @cotal-ai/core@0.140.7
  - @cotal-ai/workspace@0.140.7
  - @cotal-ai/lang@0.140.7

## 0.140.6

### Patch Changes

- Updated dependencies [b415c78]
  - @cotal-ai/core@0.140.6
  - @cotal-ai/workspace@0.140.6
  - @cotal-ai/lang@0.140.6

## 0.140.5

### Patch Changes

- Updated dependencies [bcdf7b6]
  - @cotal-ai/core@0.140.5
  - @cotal-ai/workspace@0.140.5
  - @cotal-ai/lang@0.140.5

## 0.140.4

### Patch Changes

- Updated dependencies [293f937]
  - @cotal-ai/core@0.140.4
  - @cotal-ai/workspace@0.140.4
  - @cotal-ai/lang@0.140.4

## 0.140.3

### Patch Changes

- @cotal-ai/core@0.140.3
  - @cotal-ai/lang@0.140.3
  - @cotal-ai/workspace@0.140.3

## 0.140.2

### Patch Changes

- @cotal-ai/core@0.140.2
  - @cotal-ai/lang@0.140.2
  - @cotal-ai/workspace@0.140.2

## 0.140.1

### Patch Changes

- 94c1948: A failed auth-service start now logs an authority-plane close failure through its diagnostic sink while preserving the original startup error. A refused or unreachable plane-claim release is no longer silently discarded.
- @cotal-ai/core@0.140.1
  - @cotal-ai/lang@0.140.1
  - @cotal-ai/workspace@0.140.1

## 0.140.0

### Patch Changes

- 63a7621: The auth package's option types now take the data account as `ServiceKeys["dataAccount"]` instead of restating `{ pub: string; signingSeed: string }` across its consumers, so a change to what the auth service holds of the data account reaches every declaration that receives it. No runtime change.
- Updated dependencies [485bbfe]
- Updated dependencies [4da6cf5]
  - @cotal-ai/core@0.140.0
  - @cotal-ai/workspace@0.140.0
  - @cotal-ai/lang@0.140.0

## 0.139.1

### Patch Changes

- Updated dependencies [644f6eb]
  - @cotal-ai/core@0.139.1
  - @cotal-ai/workspace@0.139.1
  - @cotal-ai/lang@0.139.1

## 0.139.0

### Patch Changes

- Updated dependencies [c3d4af4]
  - @cotal-ai/core@0.139.0
  - @cotal-ai/workspace@0.139.0
  - @cotal-ai/lang@0.139.0

## 0.138.2

### Patch Changes

- Updated dependencies [a2fba68]
  - @cotal-ai/workspace@0.138.2
  - @cotal-ai/core@0.138.2
  - @cotal-ai/lang@0.138.2

## 0.138.1

### Patch Changes

- @cotal-ai/core@0.138.1
  - @cotal-ai/lang@0.138.1
  - @cotal-ai/workspace@0.138.1

## 0.138.0

### Patch Changes

- Updated dependencies [534382c]
- Updated dependencies [85f288b]
- Updated dependencies [3473992]
- Updated dependencies [789c904]
  - @cotal-ai/core@0.138.0
  - @cotal-ai/workspace@0.138.0
  - @cotal-ai/lang@0.138.0

## 0.137.0

### Patch Changes

- @cotal-ai/core@0.137.0
  - @cotal-ai/lang@0.137.0
  - @cotal-ai/workspace@0.137.0

## 0.136.8

### Patch Changes

- @cotal-ai/core@0.136.8
  - @cotal-ai/lang@0.136.8
  - @cotal-ai/workspace@0.136.8

## 0.136.7

### Patch Changes

- @cotal-ai/core@0.136.7
  - @cotal-ai/lang@0.136.7
  - @cotal-ai/workspace@0.136.7

## 0.136.6

### Patch Changes

- @cotal-ai/core@0.136.6
  - @cotal-ai/lang@0.136.6
  - @cotal-ai/workspace@0.136.6

## 0.136.5

### Patch Changes

- Updated dependencies [e8003ed]
  - @cotal-ai/core@0.136.5
  - @cotal-ai/workspace@0.136.5
  - @cotal-ai/lang@0.136.5

## 0.136.4

### Patch Changes

- 5da69bf: The manager-service `retire` arm now checks the manager gate with the same shared check as every other manager door. It refuses with the same codes in the same order, and its message for a gate held by another principal now uses the same wording as the other doors.
- @cotal-ai/core@0.136.4
  - @cotal-ai/lang@0.136.4
  - @cotal-ai/workspace@0.136.4

## 0.136.3

### Patch Changes

- 3bbf33c: Every manager door now refuses a manager gate through one current-registration check, so it uses the same order and codes everywhere. Before, the delegated user intent doors checked the gate's principal before its open state, so a frozen gate held by another owner was refused there as `permission-denied` and as `failed-precondition` at every other door. The manager-service `renew` arm now compares the registration proof in constant time. The refusal messages now name each door the same way.
- @cotal-ai/core@0.136.3
  - @cotal-ai/lang@0.136.3
  - @cotal-ai/workspace@0.136.3

## 0.136.2

### Patch Changes

- @cotal-ai/core@0.136.2
  - @cotal-ai/lang@0.136.2
  - @cotal-ai/workspace@0.136.2

## 0.136.1

### Patch Changes

- Updated dependencies [102c2aa]
  - @cotal-ai/lang@0.136.1
  - @cotal-ai/core@0.136.1
  - @cotal-ai/workspace@0.136.1

## 0.136.0

### Patch Changes

- Updated dependencies [f5251ae]
  - @cotal-ai/core@0.136.0
  - @cotal-ai/workspace@0.136.0
  - @cotal-ai/lang@0.136.0

## 0.135.21

### Patch Changes

- Updated dependencies [a259571]
  - @cotal-ai/core@0.135.21
  - @cotal-ai/workspace@0.135.21
  - @cotal-ai/lang@0.135.21

## 0.135.20

### Patch Changes

- Updated dependencies [d90d949]
  - @cotal-ai/lang@0.135.20
  - @cotal-ai/core@0.135.20
  - @cotal-ai/workspace@0.135.20

## 0.135.19

### Patch Changes

- Updated dependencies [0fa57f9]
  - @cotal-ai/lang@0.135.19
  - @cotal-ai/core@0.135.19
  - @cotal-ai/workspace@0.135.19

## 0.135.18

### Patch Changes

- @cotal-ai/core@0.135.18
  - @cotal-ai/lang@0.135.18
  - @cotal-ai/workspace@0.135.18

## 0.135.17

### Patch Changes

- Updated dependencies [55e8d0b]
  - @cotal-ai/workspace@0.135.17
  - @cotal-ai/core@0.135.17
  - @cotal-ai/lang@0.135.17

## 0.135.16

### Patch Changes

- @cotal-ai/core@0.135.16
  - @cotal-ai/lang@0.135.16
  - @cotal-ai/workspace@0.135.16

## 0.135.15

### Patch Changes

- @cotal-ai/core@0.135.15
  - @cotal-ai/lang@0.135.15
  - @cotal-ai/workspace@0.135.15

## 0.135.14

### Patch Changes

- @cotal-ai/core@0.135.14
  - @cotal-ai/lang@0.135.14
  - @cotal-ai/workspace@0.135.14

## 0.135.13

### Patch Changes

- 6eed69f: Retiring a chat session or preparing a managed agent's retirement now removes every durable membership row of that lifecycle. Previously only rows on concrete channel names in the grant were removed. A row on a channel family (`review.>`), or on a channel that only a wildcard grants, stayed until a later post reached the delivery reader. The auth service now does what the manager's teardown does: it narrows the lifecycle's read-ACL row to no reads, reads the delivery daemon's `lifecycleMemberships` inventory, and deletes those rows along with the granted ones. If the inventory cannot be read, the named rows are still removed and the step fails, so its retry removes the rest. A chat session's retirement still completes and leaves the remainder to compaction. A managed agent's prepare-retirement keeps its grant until a retry succeeds.
- @cotal-ai/core@0.135.13
  - @cotal-ai/lang@0.135.13
  - @cotal-ai/workspace@0.135.13

## 0.135.12

### Patch Changes

- @cotal-ai/core@0.135.12
  - @cotal-ai/lang@0.135.12
  - @cotal-ai/workspace@0.135.12

## 0.135.11

### Patch Changes

- @cotal-ai/core@0.135.11
  - @cotal-ai/lang@0.135.11
  - @cotal-ai/workspace@0.135.11

## 0.135.10

### Patch Changes

- 985dbc5: A broker refusal of an endpoint call no longer tells a caller that was just granted that it holds no grant. The broker fixes a connection's permissions when it authenticates, so a grant made while the caller is connected reaches only its next connection. Every refusal (describe, call, cast and liveness probe) now says either no grant covers the call, or it was granted after the connection authenticated and the caller should reconnect and retry. `cotal service-endpoint grant` also says that a connection the grantee opened before the grant must reconnect before it can use the new commands.
- Updated dependencies [985dbc5]
  - @cotal-ai/core@0.135.10
  - @cotal-ai/workspace@0.135.10
  - @cotal-ai/lang@0.135.10

## 0.135.9

### Patch Changes

- @cotal-ai/core@0.135.9
  - @cotal-ai/lang@0.135.9
  - @cotal-ai/workspace@0.135.9

## 0.135.8

### Patch Changes

- Updated dependencies [0c09e47]
  - @cotal-ai/core@0.135.8
  - @cotal-ai/workspace@0.135.8
  - @cotal-ai/lang@0.135.8

## 0.135.7

### Patch Changes

- 7b513e1: Refuse a hosted auth start when the stored and legacy instance identities have different public serve keys, even if their instance ids and seeds agree. Preserve both records on that refusal.
- Updated dependencies [bb263b1]
  - @cotal-ai/core@0.135.7
  - @cotal-ai/workspace@0.135.7
  - @cotal-ai/lang@0.135.7

## 0.135.6

### Patch Changes

- Updated dependencies [65311dd]
  - @cotal-ai/core@0.135.6
  - @cotal-ai/workspace@0.135.6
  - @cotal-ai/lang@0.135.6

## 0.135.5

### Patch Changes

- @cotal-ai/core@0.135.5
  - @cotal-ai/lang@0.135.5
  - @cotal-ai/workspace@0.135.5

## 0.135.4

### Patch Changes

- @cotal-ai/core@0.135.4
  - @cotal-ai/lang@0.135.4
  - @cotal-ai/workspace@0.135.4

## 0.135.3

### Patch Changes

- @cotal-ai/core@0.135.3
  - @cotal-ai/lang@0.135.3
  - @cotal-ai/workspace@0.135.3

## 0.135.2

### Patch Changes

- @cotal-ai/core@0.135.2
  - @cotal-ai/lang@0.135.2
  - @cotal-ai/workspace@0.135.2

## 0.135.1

### Patch Changes

- Updated dependencies [b3b4bf1]
  - @cotal-ai/workspace@0.135.1
  - @cotal-ai/core@0.135.1
  - @cotal-ai/lang@0.135.1

## 0.135.0

### Patch Changes

- Updated dependencies [a35249d]
- Updated dependencies [21f937e]
- Updated dependencies [67e439b]
- Updated dependencies [e56dc31]
- Updated dependencies [1d8d6c5]
- Updated dependencies [a1e7bc6]
- Updated dependencies [b1462d3]
- Updated dependencies [e7fbeb8]
  - @cotal-ai/core@0.135.0
  - @cotal-ai/workspace@0.135.0
  - @cotal-ai/lang@0.135.0

## 0.134.0

### Minor Changes

- 86de17e: Agents can list what a space offers them. The new `cotal_endpoints` tool asks the space's registry,
  a registered endpoint named `registry`, which endpoints the agent can call. The answer lists each
  registered endpoint where the agent holds at least one command, with the commands and request forms
  its recorded grants cover, and leaves out every other endpoint. On an open mesh it lists every
  registered endpoint. The registry reads the grants recorded when the credential was issued, so the
  broker or the endpoint can still refuse a listed command, and the answer says so. On a user-auth
  mesh, `view: "manager"` lists what the agent's manager-call credential can call, asked over that
  credential. A listing drops the agent's cached `describe` of each endpoint it lists.
  
  To ask, a credential on the legacy rail now carries a listing generation: one `ep.v1` request row
  that reaches only the registry's `endpoints` command, its reply row, and the read of its own
  accepted row. The auth callout issues one for an agent connection and an unissued `manager-caller`
  view. An agent a manager spawns on a static mesh, and an interactive `manager-caller` view, carry
  the row on their own issued generation from their first issuance. A credential issued before this
  release has no listing rows, and the tool says so until the agent connects again or is respawned.
  An issued `manager-caller` view that reconnects under the same nonce keeps the ceiling it was issued
  with.
  The new `@cotal-ai/registry` package holds the registry's answer and reads.

### Patch Changes

- 3b69c52: Answer a malformed `/service-endpoint-authority` envelope, such as one with an unknown field, with its named `400` again, as documented, rather than the generic `500` meant for unexpected failures.
- Updated dependencies [4ee7ede]
- Updated dependencies [86de17e]
- Updated dependencies [4272b2e]
  - @cotal-ai/core@0.134.0
  - @cotal-ai/workspace@0.134.0
  - @cotal-ai/lang@0.134.0

## 0.133.13

### Patch Changes

- Updated dependencies [c21c940]
- Updated dependencies [6fcac9f]
- Updated dependencies [ddd3253]
- Updated dependencies [331f050]
  - @cotal-ai/workspace@0.133.13
  - @cotal-ai/core@0.133.13
  - @cotal-ai/lang@0.133.13

## 0.133.12

### Patch Changes

- 13499c0: Support authored MDX documentation in the release bundle. Preserve complete Markdown for offline `cotal_docs` page reads and search. Resolve exported documentation links, including MDX paths and heading references. Expand HTTP references to cover dashboard metadata and deletion, host-only auth, the manager console and feedback intake.
- 13499c0: Rewrite Security and Agent coordination as focused MDX explanations with complete supporting references. Preserve documentation URLs, Markdown downloads, and offline documentation tools, and update source links and documentation checks for the renamed pages.
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
  - @cotal-ai/lang@0.133.12
  - @cotal-ai/core@0.133.12
  - @cotal-ai/workspace@0.133.12

## 0.133.11

### Patch Changes

- @cotal-ai/core@0.133.11
  - @cotal-ai/lang@0.133.11
  - @cotal-ai/workspace@0.133.11

## 0.133.10

### Patch Changes

- @cotal-ai/core@0.133.10
  - @cotal-ai/lang@0.133.10
  - @cotal-ai/workspace@0.133.10

## 0.133.9

### Patch Changes

- Updated dependencies [2c9a28d]
  - @cotal-ai/core@0.133.9
  - @cotal-ai/workspace@0.133.9
  - @cotal-ai/lang@0.133.9

## 0.133.8

### Patch Changes

- @cotal-ai/core@0.133.8
  - @cotal-ai/lang@0.133.8
  - @cotal-ai/workspace@0.133.8

## 0.133.7

### Patch Changes

- 55a7597: Rename the private envelope-conflict check in the lifecycle saga and the admission mediator so it no longer shadows core's exported `isCasLoss`. No behaviour change.
- Updated dependencies [dd729aa]
- Updated dependencies [55a7597]
  - @cotal-ai/core@0.133.7
  - @cotal-ai/workspace@0.133.7
  - @cotal-ai/lang@0.133.7

## 0.133.6

### Patch Changes

- @cotal-ai/core@0.133.6
  - @cotal-ai/lang@0.133.6
  - @cotal-ai/workspace@0.133.6

## 0.133.5

### Patch Changes

- cb6c6c4: Every refused exchange that spends a face's refusal budget answers through one helper. The helper records the failure, writes the audit line, and answers 429 with the mask when the peer is already throttled, or else the route's own status. The routes covered are the exchange body and view refusals, the agent and human exchange catches, chat sessions, the manager instance list, the service endpoint host and manager-service authority. Before, each route spelled the sequence itself. Behavior is unchanged.
- Updated dependencies [9dd94c6]
  - @cotal-ai/core@0.133.5
  - @cotal-ai/workspace@0.133.5
  - @cotal-ai/lang@0.133.5

## 0.133.4

### Patch Changes

- Updated dependencies [5629f59]
- Updated dependencies [4b483de]
- Updated dependencies [60b5c33]
  - @cotal-ai/lang@0.133.4
  - @cotal-ai/core@0.133.4
  - @cotal-ai/workspace@0.133.4

## 0.133.3

### Patch Changes

- Updated dependencies [22bf7bf]
  - @cotal-ai/workspace@0.133.3
  - @cotal-ai/core@0.133.3
  - @cotal-ai/lang@0.133.3

## 0.133.2

### Patch Changes

- Updated dependencies [3f005b8]
- Updated dependencies [6ba609a]
  - @cotal-ai/core@0.133.2
  - @cotal-ai/workspace@0.133.2
  - @cotal-ai/lang@0.133.2

## 0.133.1

### Patch Changes

- Updated dependencies [ee1b7d4]
- Updated dependencies [a8f140c]
- Updated dependencies [28b245f]
- Updated dependencies [b786ccd]
  - @cotal-ai/core@0.133.1
  - @cotal-ai/lang@0.133.1
  - @cotal-ai/workspace@0.133.1

## 0.133.0

### Patch Changes

- @cotal-ai/core@0.133.0
  - @cotal-ai/lang@0.133.0
  - @cotal-ai/workspace@0.133.0

## 0.132.7

### Patch Changes

- Updated dependencies [ad4a37e]
  - @cotal-ai/core@0.132.7
  - @cotal-ai/workspace@0.132.7
  - @cotal-ai/lang@0.132.7

## 0.132.6

### Patch Changes

- @cotal-ai/core@0.132.6
  - @cotal-ai/lang@0.132.6
  - @cotal-ai/workspace@0.132.6

## 0.132.5

### Patch Changes

- 75e5b4f: Report the auth daemon's typed startup refusal to `cotal up` instead of a bare exit. A daemon that refuses its start records the refusal beside its discovery file, bound to its pid. The provider's readiness wait throws it as an `EpEnvelopeError`, and `up` names the code and reason, such as `[unavailable; ai.cotal.auth.plane-claim-refused: unknown]`.
- @cotal-ai/core@0.132.5
  - @cotal-ai/lang@0.132.5
  - @cotal-ai/workspace@0.132.5

## 0.132.4

### Patch Changes

- Updated dependencies [c0e9b6f]
  - @cotal-ai/workspace@0.132.4
  - @cotal-ai/core@0.132.4
  - @cotal-ai/lang@0.132.4

## 0.132.3

### Patch Changes

- Updated dependencies [35eb67a]
  - @cotal-ai/core@0.132.3
  - @cotal-ai/workspace@0.132.3
  - @cotal-ai/lang@0.132.3

## 0.132.2

### Patch Changes

- ebabb1e: Share remote-manager serve-principal serialization through the existing owner/actor token validator. Auth checks derive principals with the new remoteManagerServePrincipal helper; registration and retirement APIs preserve their supplied serve actor and serialize it with principalKey.
- 6e0f8d1: Share the IdP URL policy between manifest preflight and auth login while preserving their diagnostics and normalization.
- Updated dependencies [ebabb1e]
- Updated dependencies [6e0f8d1]
  - @cotal-ai/core@0.132.2
  - @cotal-ai/workspace@0.132.2
  - @cotal-ai/lang@0.132.2

## 0.132.1

### Patch Changes

- @cotal-ai/core@0.132.1
  - @cotal-ai/lang@0.132.1
  - @cotal-ai/workspace@0.132.1

## 0.132.0

### Patch Changes

- Updated dependencies [5b197c0]
- Updated dependencies [7613605]
- Updated dependencies [2f0e7c8]
  - @cotal-ai/workspace@0.132.0
  - @cotal-ai/core@0.132.0
  - @cotal-ai/lang@0.132.0

## 0.131.6

### Patch Changes

- @cotal-ai/core@0.131.6
  - @cotal-ai/lang@0.131.6
  - @cotal-ai/workspace@0.131.6

## 0.131.5

### Patch Changes

- Updated dependencies [e78de30]
  - @cotal-ai/core@0.131.5
  - @cotal-ai/workspace@0.131.5
  - @cotal-ai/lang@0.131.5

## 0.131.4

### Patch Changes

- @cotal-ai/core@0.131.4
  - @cotal-ai/lang@0.131.4
  - @cotal-ai/workspace@0.131.4

## 0.131.3

### Patch Changes

- @cotal-ai/core@0.131.3
  - @cotal-ai/lang@0.131.3
  - @cotal-ai/workspace@0.131.3

## 0.131.2

### Patch Changes

- @cotal-ai/core@0.131.2
  - @cotal-ai/lang@0.131.2
  - @cotal-ai/workspace@0.131.2

## 0.131.1

### Patch Changes

- @cotal-ai/core@0.131.1
  - @cotal-ai/lang@0.131.1
  - @cotal-ai/workspace@0.131.1

## 0.131.0

### Patch Changes

- Updated dependencies [f7c2c28]
- Updated dependencies [0e65b6f]
- Updated dependencies [daff420]
  - @cotal-ai/core@0.131.0
  - @cotal-ai/workspace@0.131.0
  - @cotal-ai/lang@0.131.0

## 0.130.2

### Patch Changes

- @cotal-ai/core@0.130.2
  - @cotal-ai/lang@0.130.2
  - @cotal-ai/workspace@0.130.2

## 0.130.1

### Patch Changes

- Updated dependencies [029df4f]
  - @cotal-ai/lang@0.130.1
  - @cotal-ai/core@0.130.1
  - @cotal-ai/workspace@0.130.1

## 0.130.0

### Patch Changes

- 025d175: Build trusted auth request-observation filters through the same core request head as actual endpoint requests. Existing observed commands, routes and rails are unchanged. The focused source census ignores comment prose while still rejecting literal rail construction outside core.
- Updated dependencies [025d175]
- Updated dependencies [27250e3]
  - @cotal-ai/core@0.130.0
  - @cotal-ai/workspace@0.130.0
  - @cotal-ai/lang@0.130.0

## 0.129.9

### Patch Changes

- Updated dependencies [1a59b0a]
- Updated dependencies [b94f83a]
  - @cotal-ai/core@0.129.9
  - @cotal-ai/workspace@0.129.9
  - @cotal-ai/lang@0.129.9

## 0.129.8

### Patch Changes

- Updated dependencies [43b7cb9]
  - @cotal-ai/workspace@0.129.8
  - @cotal-ai/core@0.129.8
  - @cotal-ai/lang@0.129.8

## 0.129.7

### Patch Changes

- Updated dependencies [853005f]
  - @cotal-ai/workspace@0.129.7
  - @cotal-ai/core@0.129.7
  - @cotal-ai/lang@0.129.7

## 0.129.6

### Patch Changes

- @cotal-ai/core@0.129.6
  - @cotal-ai/lang@0.129.6
  - @cotal-ai/workspace@0.129.6

## 0.129.5

### Patch Changes

- @cotal-ai/core@0.129.5
  - @cotal-ai/lang@0.129.5
  - @cotal-ai/workspace@0.129.5

## 0.129.4

### Patch Changes

- @cotal-ai/core@0.129.4
  - @cotal-ai/lang@0.129.4
  - @cotal-ai/workspace@0.129.4

## 0.129.3

### Patch Changes

- Updated dependencies [c6ddccc]
- Updated dependencies [565f465]
  - @cotal-ai/core@0.129.3
  - @cotal-ai/workspace@0.129.3
  - @cotal-ai/lang@0.129.3

## 0.129.2

### Patch Changes

- a407c63: Keep unexpected HTTP handler errors in the auth service's server log and return a generic 500 on both listeners. Reject null, array and scalar exchange bodies with a named 400 that counts toward the listener's refusal budget. Preserve the explicit malformed-JSON and oversized-body responses.
- @cotal-ai/core@0.129.2
  - @cotal-ai/lang@0.129.2
  - @cotal-ai/workspace@0.129.2

## 0.129.1

### Patch Changes

- @cotal-ai/core@0.129.1
  - @cotal-ai/lang@0.129.1
  - @cotal-ai/workspace@0.129.1

## 0.129.0

### Patch Changes

- Updated dependencies [de421cd]
  - @cotal-ai/workspace@0.129.0
  - @cotal-ai/core@0.129.0
  - @cotal-ai/lang@0.129.0

## 0.128.7

### Patch Changes

- @cotal-ai/core@0.128.7
  - @cotal-ai/lang@0.128.7
  - @cotal-ai/workspace@0.128.7

## 0.128.6

### Patch Changes

- @cotal-ai/core@0.128.6
  - @cotal-ai/lang@0.128.6
  - @cotal-ai/workspace@0.128.6

## 0.128.5

### Patch Changes

- Updated dependencies [1c86343]
  - @cotal-ai/core@0.128.5
  - @cotal-ai/workspace@0.128.5
  - @cotal-ai/lang@0.128.5

## 0.128.4

### Patch Changes

- Updated dependencies [4bfbede]
  - @cotal-ai/core@0.128.4
  - @cotal-ai/workspace@0.128.4
  - @cotal-ai/lang@0.128.4

## 0.128.3

### Patch Changes

- 76fcf89: Bound concurrent multi-space lane startup to four opens, preserving connection budgets and reading the current manifest before each batch. Report queued lanes separately from retries and overdue opens.
- Updated dependencies [76fcf89]
  - @cotal-ai/workspace@0.128.3
  - @cotal-ai/core@0.128.3
  - @cotal-ai/lang@0.128.3

## 0.128.2

### Patch Changes

- c8c7f68: Decide a manager renewal from the credential row that carries its closed set, and re-observe that renewal gate once before either renewal is signed.
- @cotal-ai/core@0.128.2
  - @cotal-ai/lang@0.128.2
  - @cotal-ai/workspace@0.128.2

## 0.128.1

### Patch Changes

- Updated dependencies [20a5c96]
- Updated dependencies [985519f]
  - @cotal-ai/core@0.128.1
  - @cotal-ai/workspace@0.128.1
  - @cotal-ai/lang@0.128.1

## 0.128.0

### Patch Changes

- Updated dependencies [1f8bfe5]
  - @cotal-ai/workspace@0.128.0
  - @cotal-ai/core@0.128.0
  - @cotal-ai/lang@0.128.0

## 0.127.5

### Patch Changes

- @cotal-ai/core@0.127.5
  - @cotal-ai/lang@0.127.5
  - @cotal-ai/workspace@0.127.5

## 0.127.4

### Patch Changes

- Updated dependencies [9dc9bc4]
  - @cotal-ai/workspace@0.127.4
  - @cotal-ai/core@0.127.4
  - @cotal-ai/lang@0.127.4

## 0.127.3

### Patch Changes

- Updated dependencies [5ad71cb]
  - @cotal-ai/core@0.127.3
  - @cotal-ai/workspace@0.127.3
  - @cotal-ai/lang@0.127.3

## 0.127.2

### Patch Changes

- @cotal-ai/core@0.127.2
  - @cotal-ai/lang@0.127.2
  - @cotal-ai/workspace@0.127.2

## 0.127.1

### Patch Changes

- Updated dependencies [beade82]
  - @cotal-ai/core@0.127.1
  - @cotal-ai/workspace@0.127.1
  - @cotal-ai/lang@0.127.1

## 0.127.0

### Minor Changes

- 53fbd95: Allow an authorized personal native conversation to bind itself with `participant()` and receive hosted workflow turns through a finite exact-lifecycle lease without gaining manager seat custody.

### Patch Changes

- Updated dependencies [53fbd95]
  - @cotal-ai/core@0.127.0
  - @cotal-ai/lang@0.127.0
  - @cotal-ai/workspace@0.127.0

## 0.126.3

### Patch Changes

- @cotal-ai/core@0.126.3
  - @cotal-ai/lang@0.126.3
  - @cotal-ai/workspace@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies [566b08f]
  - @cotal-ai/workspace@0.126.2
  - @cotal-ai/core@0.126.2
  - @cotal-ai/lang@0.126.2

## 0.126.1

### Patch Changes

- @cotal-ai/core@0.126.1
  - @cotal-ai/lang@0.126.1
  - @cotal-ai/workspace@0.126.1

## 0.126.0

### Patch Changes

- Updated dependencies [6481f8b]
  - @cotal-ai/workspace@0.126.0
  - @cotal-ai/core@0.126.0
  - @cotal-ai/lang@0.126.0

## 0.125.0

### Patch Changes

- Updated dependencies [b2413e2]
  - @cotal-ai/core@0.125.0
  - @cotal-ai/workspace@0.125.0
  - @cotal-ai/lang@0.125.0

## 0.124.3

### Patch Changes

- @cotal-ai/core@0.124.3
  - @cotal-ai/lang@0.124.3
  - @cotal-ai/workspace@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies [05eba85]
  - @cotal-ai/workspace@0.124.2
  - @cotal-ai/core@0.124.2
  - @cotal-ai/lang@0.124.2

## 0.124.1

### Patch Changes

- @cotal-ai/core@0.124.1
  - @cotal-ai/lang@0.124.1
  - @cotal-ai/workspace@0.124.1

## 0.124.0

### Patch Changes

- @cotal-ai/core@0.124.0
  - @cotal-ai/lang@0.124.0
  - @cotal-ai/workspace@0.124.0

## 0.123.0

### Minor Changes

- f23cb6f: Add a capability-gated, account-bound loopback operation for separately hosted auth services to activate one exact managed lifecycle through the stock authority fence.

### Patch Changes

- @cotal-ai/core@0.123.0
  - @cotal-ai/lang@0.123.0
  - @cotal-ai/workspace@0.123.0

## 0.122.0

### Minor Changes

- b318ddd: `cotal manager start` and `restart` on a user-auth space now confirm the cached sign-in with its IdP before they save or launch anything. A sign-in the IdP rejects because it expired or was revoked is refused `AUTH_REQUIRED` (exit 2) with `cotal login --idp <base>` as the next step, as no sign-in is. Before, a participant's start launched the manager, which failed `OPERATION_FAILED`, and a hosting folder's start left the manager running behind an `OPERATION_UNKNOWN`. A space registered from another host now gets the signed-out refusal too. Any other failure of the check, such as an IdP that does not answer, is left to the start as before.
  
  Breaking for custom auth providers: `AuthProvider` gains `confirmLogin`, which the stock provider implements with one IdP proof and no mint. `manager start` and `restart` on a user-auth space refuse `UNSUPPORTED` when the installed provider does not implement it.

### Patch Changes

- Updated dependencies [b318ddd]
  - @cotal-ai/core@0.122.0
  - @cotal-ai/workspace@0.122.0
  - @cotal-ai/lang@0.122.0

## 0.121.7

### Patch Changes

- 05ecb0d: `@cotal-ai/core` exports `buildClusterDocument(urn, revision, rows)` and `buildClusterArtifacts(document)` beside `ClusterDocument`. `authClusterDocument`, `authClusterArtifacts`, `managerClusterDocument` and `managerClusterArtifacts` call these builders instead of carrying duplicate row-to-document mappings, inline `ClusterDocument` return types and single-document closure artifact wrappers. Every produced cluster document, root digest, manifest and closure digest is unchanged.
- Updated dependencies [05ecb0d]
- Updated dependencies [912de5d]
  - @cotal-ai/core@0.121.7
  - @cotal-ai/workspace@0.121.7
  - @cotal-ai/lang@0.121.7

## 0.121.6

### Patch Changes

- @cotal-ai/core@0.121.6
  - @cotal-ai/lang@0.121.6
  - @cotal-ai/workspace@0.121.6

## 0.121.5

### Patch Changes

- d8ad20c: A multi-space auth service host and auth callout host list the spaces they serve or answer for in their ready line in manifest order, as the line's other lists already did, instead of the order the lanes finished opening.
- @cotal-ai/core@0.121.5
  - @cotal-ai/lang@0.121.5
  - @cotal-ai/workspace@0.121.5

## 0.121.4

### Patch Changes

- 672725a: Allow the first setup of a signed-in catalog space to bind its project root while retaining provider-owned credentials under the catalog custody root. Catalog refresh preserves the binding, existing client credential contexts keep working, and later setup refuses another project.
- Updated dependencies [672725a]
  - @cotal-ai/workspace@0.121.4
  - @cotal-ai/core@0.121.4
  - @cotal-ai/lang@0.121.4

## 0.121.3

### Patch Changes

- 9c09cc5: `issueRemoteManagerAuthority` now maps each manager-service authority operation to its required credentials through a frozen `Record` keyed by the core operations tuple, replacing the nested ternary and its unreachable default arm.
- Updated dependencies [a90d7ba]
- Updated dependencies [fe38cbd]
- Updated dependencies [479895c]
- Updated dependencies [baf9576]
- Updated dependencies [6990d29]
- Updated dependencies [a77ac87]
- Updated dependencies [d189272]
  - @cotal-ai/workspace@0.121.3
  - @cotal-ai/core@0.121.3
  - @cotal-ai/lang@0.121.3

## 0.121.2

### Patch Changes

- 1446ee9: Report a remote signed-in user's current read, post, direct-message and capability grant in `cotal whoami`. The stock issuer returns the authoritative grant beside each fresh bearer, while unavailable, refused and older issuers remain unknown instead of being inferred from the token or a successful exchange.
- 7401742: Both barrier evictors build their unverified eviction result, and the note they use when the delivery-admin rail cannot be reached, through one helper each. A change to that result or that note can no longer land in only one evictor. The helper logs through the options it is given, on each call, so a logger that reads its options keeps them.
- Updated dependencies [60f5412]
- Updated dependencies [af4b631]
- Updated dependencies [3d07896]
- Updated dependencies [1446ee9]
- Updated dependencies [d98674a]
- Updated dependencies [f450bfe]
- Updated dependencies [ee93749]
  - @cotal-ai/lang@0.121.2
  - @cotal-ai/core@0.121.2
  - @cotal-ai/workspace@0.121.2

## 0.121.1

### Patch Changes

- Updated dependencies [44ff795]
  - @cotal-ai/workspace@0.121.1
  - @cotal-ai/core@0.121.1
  - @cotal-ai/lang@0.121.1

## 0.121.0

### Patch Changes

- 6d557ce: A help usage whose bracketed group is wider than the terminal starts that group on the line before it when its opening piece fits there, so `cotal help daemon` starts `cotal daemon <setup|status|...` and `cotal help service-endpoint` starts `cotal service-endpoint <approve <proposalId> |`, where `cotal` sat alone on the first usage line. The same applies to `auth`, `run`, `team`, `manager`, `service`, `endpoint`, `channel`, `send` and `watch` at the widths where their group wraps. The `service-endpoint callers` example's note is now "list who may call it", so each `service-endpoint` example fits one 80-column line with its note.
- Updated dependencies [5d01ea1]
  - @cotal-ai/core@0.121.0
  - @cotal-ai/workspace@0.121.0
  - @cotal-ai/lang@0.121.0

## 0.120.2

### Patch Changes

- 8b12675: Serve owner-authorized `instance-read` and cursor-paginated `instance-list` operations through the public service endpoint host, including current approval and registration state.
- @cotal-ai/core@0.120.2
  - @cotal-ai/lang@0.120.2
  - @cotal-ai/workspace@0.120.2

## 0.120.1

### Patch Changes

- e2f30c6: `cotal service-endpoint --help` shows three examples that each fit one 80-column line: read a proposal, approve it, and list its callers before a grant or revoke. The full grant form stays in the usage line.
- @cotal-ai/core@0.120.1
  - @cotal-ai/lang@0.120.1
  - @cotal-ai/workspace@0.120.1

## 0.120.0

### Minor Changes

- 6783b9c: `cotal service-endpoint` can now grant and revoke an approved service's callers as its owner. `callers <proposalId>` lists the instance's grantees, `grant <proposalId> --to <owner.actor> --lifecycle <uid> --commands <a,b>` lets one agent lifecycle invoke the listed commands within the approval's caller ceiling, and `revoke <grantId>` stops new issuance for a grant. A grant that already covers the commands is reported and nothing is sent, and a retry after a lost answer replays the same request.

### Patch Changes

- @cotal-ai/core@0.120.0
  - @cotal-ai/lang@0.120.0
  - @cotal-ai/workspace@0.120.0

## 0.119.5

### Patch Changes

- Updated dependencies [8f7d6dd]
  - @cotal-ai/core@0.119.5
  - @cotal-ai/workspace@0.119.5
  - @cotal-ai/lang@0.119.5

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.
- Updated dependencies [ed5c23f]
- Updated dependencies [ed5c23f]
  - @cotal-ai/workspace@0.119.4
  - @cotal-ai/core@0.119.4
  - @cotal-ai/lang@0.119.4

## 0.119.3

### Patch Changes

- 8866e1e: Endpoint calls now resolve only the command contracts they need instead of fetching the endpoint's complete visible surface. Manager operations that used to read 124 contract-store artifacts for a 40-command surface now read six artifacts for one command, while `describe` still resolves every visible command.
- Updated dependencies [8866e1e]
  - @cotal-ai/core@0.119.3
  - @cotal-ai/workspace@0.119.3
  - @cotal-ai/lang@0.119.3

## 0.119.2

### Patch Changes

- Updated dependencies [4c61283]
  - @cotal-ai/workspace@0.119.2
  - @cotal-ai/core@0.119.2
  - @cotal-ai/lang@0.119.2

## 0.119.1

### Patch Changes

- f57bc1f: Redirecting stderr no longer leaves ANSI color in the file. Color under `auto` was decided by stdout alone, so `cotal spawn 2>err.txt` on a terminal wrote `Mesh:` headings and `✗` refusals to `err.txt` with their color codes, and `cotal spawn >out.txt` left the refusal on the terminal uncolored. Each stream is now colored only when it is a terminal, so a pipe or redirect of either stream is plain text. Reports, help, warnings and failure reports take their color from the stream they are written to, as do most error lines. Some other lines a command writes directly, such as progress notes, are colored only when stdout and stderr are both terminals. `always`, `never`, `--no-color`, `NO_COLOR`, `FORCE_COLOR` and `TERM=dumb` keep their meaning for both streams.
- 3431be6: `cotal up --max-payload <bytes>` sets the broker's own message size limit, a positive integer up to 67108864. `up` renders it as `max_payload: <bytes>` in the broker config and records it in `.cotal/broker-policy.json`, which `readBrokerPolicy` reads back, so a later `cotal up` on the root renders it again without the flag, after `cotal down` or a preserved resume included. A running broker refuses a different value, and `--open`, `-f` and `--restore` refuse the flag. Service endpoint caller grants need at least 2098176 bytes, so a smaller value beside `--service-endpoints` refuses before anything starts. `SERVICE_CALLER_PAYLOAD_FLOOR` and `SERVICE_CALLER_PAYLOAD_OVERHEAD` now come from `@cotal-ai/core`, so the flag's validation and the auth host's assertion read one number. Before, `serverConfig` took a `maxPayload` that no `up` ever passed and no record kept, so a limit written into `server.conf` by hand was lost the next time `up` wrote the file.
  
  Caller issuance now survives a broker configuration reload. A reload keeps the same incarnation serving and moves VARZ `config_digest`, and issuance was bound to the digest the bootstrap observed, so every reload refused every later caller issuance until the auth plane was reopened. On a multi-tenant broker that is every tenant sign-up. The verifier now treats a moved digest as a trigger to re-measure: when the fresh observation proves the same broker incarnation and auth store, and proves the standalone topology, the payload floor, the control line, the system account and an uncapped auth stream again, it re-asserts the payload record under the held plane claim by CAS on the exact prior row and continues. A reload that breaks any of those still refuses, a `max_payload` below the floor included, a restart is a new incarnation and still refuses, and a withdrawn record is never overwritten.
- Updated dependencies [7c52767]
- Updated dependencies [f57bc1f]
- Updated dependencies [9f32677]
- Updated dependencies [3431be6]
  - @cotal-ai/workspace@0.119.1
  - @cotal-ai/core@0.119.1
  - @cotal-ai/lang@0.119.1

## 0.119.0

### Patch Changes

- Updated dependencies [ba731fe]
  - @cotal-ai/workspace@0.119.0
  - @cotal-ai/core@0.119.0
  - @cotal-ai/lang@0.119.0

## 0.118.3

### Patch Changes

- 5f3bfd8: A manager or other service that `cotal manager start` or `cotal service start` launches now receives `NODE_EXTRA_CA_CERTS` from that command, as docs/cli.md tells operators of a self-signed certificate or a local CA to set it. A participant that joined such a space from its bundle could not start a manager: the native child did not trust the CA and failed with "the manager-service authority endpoint did not answer at <url> (fetch failed)". That refusal now keeps the fetch error as its cause, and the line a failing manager child logs last names it, so a TLS refusal reads through to its code, such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
- @cotal-ai/core@0.118.3
  - @cotal-ai/lang@0.118.3
  - @cotal-ai/workspace@0.118.3

## 0.118.2

### Patch Changes

- @cotal-ai/core@0.118.2
  - @cotal-ai/lang@0.118.2
  - @cotal-ai/workspace@0.118.2

## 0.118.1

### Patch Changes

- @cotal-ai/core@0.118.1
  - @cotal-ai/lang@0.118.1
  - @cotal-ai/workspace@0.118.1

## 0.118.0

### Patch Changes

- @cotal-ai/core@0.118.0
  - @cotal-ai/lang@0.118.0
  - @cotal-ai/workspace@0.118.0

## 0.117.1

### Patch Changes

- @cotal-ai/core@0.117.1
  - @cotal-ai/lang@0.117.1
  - @cotal-ai/workspace@0.117.1

## 0.117.0

### Patch Changes

- Updated dependencies [c93dded]
  - @cotal-ai/core@0.117.0
  - @cotal-ai/workspace@0.117.0
  - @cotal-ai/lang@0.117.0

## 0.116.5

### Patch Changes

- Updated dependencies [e9edf03]
  - @cotal-ai/workspace@0.116.5
  - @cotal-ai/core@0.116.5
  - @cotal-ai/lang@0.116.5

## 0.116.4

### Patch Changes

- Updated dependencies [afcfc54]
  - @cotal-ai/workspace@0.116.4
  - @cotal-ai/core@0.116.4
  - @cotal-ai/lang@0.116.4

## 0.116.3

### Patch Changes

- Updated dependencies [ed72118]
- Updated dependencies [1819877]
  - @cotal-ai/workspace@0.116.3
  - @cotal-ai/core@0.116.3
  - @cotal-ai/lang@0.116.3

## 0.116.2

### Patch Changes

- Updated dependencies [64add96]
  - @cotal-ai/workspace@0.116.2
  - @cotal-ai/core@0.116.2
  - @cotal-ai/lang@0.116.2

## 0.116.1

### Patch Changes

- 31cb8e5: Every place that decides whether a write lost its expected-last-sequence CAS now calls `isCasLoss`, which reads the JetStream error code (10071 or 10164) and never the message text. The `deprovisionAgent` purge path used to accept 10071 or any message containing "10071" or "wrong last sequence", and missed 10164. The auth session ledger kept its own copy that read an `api_error` field the JetStream client does not set, so it only worked through a message match. The create-only publishes for goal binds, work items, checkpoint settle facts, receipts and contract artifacts spelled the code pair inline.
- Updated dependencies [31cb8e5]
- Updated dependencies [c6be6dd]
- Updated dependencies [331ea96]
- Updated dependencies [211c572]
- Updated dependencies [b695d8a]
- Updated dependencies [f561850]
  - @cotal-ai/core@0.116.1
  - @cotal-ai/workspace@0.116.1
  - @cotal-ai/lang@0.116.1

## 0.116.0

### Patch Changes

- e61594c: `POST /interactive-lifecycle/retire`, `POST /managed-lifecycle/retire` and `POST /manager-service-authority/verify-enrollment` count a missing or wrong loopback capability in the same invalid-capability window as `POST /exchange`. The first 30 in a rolling minute answer 401 with the route's own reason, and a further one answers 429. Each refusal is logged. A correct capability is unchanged. The interactive retirement route still states `outcome: "not-executed"` on that refusal, because nothing was retired.
- Updated dependencies [3c60b76]
- Updated dependencies [2e7cdfd]
- Updated dependencies [5b85487]
- Updated dependencies [ff23d2d]
- Updated dependencies [c19eaf9]
- Updated dependencies [c8072d6]
- Updated dependencies [726cd81]
- Updated dependencies [352ee27]
- Updated dependencies [cf3218f]
- Updated dependencies [81a6062]
- Updated dependencies [ff12daa]
- Updated dependencies [fee5f39]
- Updated dependencies [a8a49b7]
  - @cotal-ai/core@0.116.0
  - @cotal-ai/workspace@0.116.0
  - @cotal-ai/lang@0.116.0

## 0.115.4

### Patch Changes

- 352d94d: A multi-space host (`auth-service --spaces`, `auth-service --callout-only --spaces`, `deliver --spaces`) opens its spaces' lanes together, and waits at most 30 s for any one of them: an open that hangs no longer holds back every later space in the manifest, the ready line, or the acknowledgment of a removal. The hung open keeps running and is not started again; its lane is taken when it settles, or closed if the space left the manifest or the host refused meanwhile. The ready line names such spaces as "still opening", apart from the ones being retried. The default startup refuses such a space at the deadline, as it refuses one that fails to open.
- Updated dependencies [352d94d]
  - @cotal-ai/workspace@0.115.4
  - @cotal-ai/core@0.115.4
  - @cotal-ai/lang@0.115.4

## 0.115.3

### Patch Changes

- Updated dependencies [4e84742]
  - @cotal-ai/workspace@0.115.3
  - @cotal-ai/core@0.115.3
  - @cotal-ai/lang@0.115.3

## 0.115.2

### Patch Changes

- Updated dependencies [fe37cb4]
  - @cotal-ai/core@0.115.2
  - @cotal-ai/workspace@0.115.2
  - @cotal-ai/lang@0.115.2

## 0.115.1

### Patch Changes

- @cotal-ai/core@0.115.1
  - @cotal-ai/lang@0.115.1
  - @cotal-ai/workspace@0.115.1

## 0.115.0

### Minor Changes

- 1bc251b: `cotal auth-service --callout-only --spaces <manifest>` now starts with the spaces it can serve instead of refusing unless every space opens. It names each space it cannot serve with the reason, retries those every 5 seconds, and its ready line counts the spaces answering against the spaces named and lists the ones it retries. A space whose service endpoint admission is open, which the first start of its full auth service with service endpoints opens and nothing closes, no longer keeps every other space in the manifest unanswered by the host or crash-loops it under a supervisor. Such a space still gets no lane, so the host never answers its connects. A refused space's retry opens one store connection to read its admission, before the lane's reader connection, and holds nothing between retries. `auth-service --callout-only --space <s>` is unchanged.
  
  `@cotal-ai/auth` exports `admitsServiceEndpoints({ space, server, secrets })`, which resolves `true` for the spaces a callout lane refuses for their admission, with the lane's own read on the lane's own store grant, so a manifest writer keeps those spaces off callout host manifests.
  
  **Breaking:** a supervisor or script that relied on `auth-service --callout-only --spaces` exiting nonzero when one space could not open now sees the host start; read its ready line or its per-space lines for the spaces it retries. See UPGRADING.

### Patch Changes

- @cotal-ai/core@0.115.0
  - @cotal-ai/lang@0.115.0
  - @cotal-ai/workspace@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies [12f2b47]
  - @cotal-ai/workspace@0.114.1
  - @cotal-ai/core@0.114.1
  - @cotal-ai/lang@0.114.1

## 0.114.0

### Minor Changes

- d22e0fd: `cotal auth-service --spaces <manifest>` takes service endpoints per space. A version 2 manifest entry takes `"serviceEndpoints": true` (or `false`, the same as leaving it out). A lane whose entry sets it opens the service endpoint host, its discovery and service callout connections and its admission record, and serves `/service-endpoint-authority` and `/service-endpoint-host` on both faces, as `auth-service --space --service-endpoints` does. A lane without it opens none of that and answers both routes 404. Changing the field closes and reopens that space's lane alone. The field needs no public face.
  
  **Breaking:** `--service-endpoints` now refuses beside `--spaces`, where from 0.112.0 it turned service endpoints on for every lane. Set `"serviceEndpoints": true` on the entry of each space that keeps them and drop the flag; see UPGRADING.
  
  `@cotal-ai/auth` exports `parseAuthHostManifest(text)` and the `AuthHostEntry` type, so a program that writes the manifest checks it with the parser the host applies, and gets the host's message, before it renames the file into place.

### Patch Changes

- @cotal-ai/core@0.114.0
  - @cotal-ai/lang@0.114.0
  - @cotal-ai/workspace@0.114.0

## 0.113.3

### Patch Changes

- Updated dependencies [d4a9361]
  - @cotal-ai/core@0.113.3
  - @cotal-ai/workspace@0.113.3
  - @cotal-ai/lang@0.113.3

## 0.113.2

### Patch Changes

- Updated dependencies [09f2707]
  - @cotal-ai/workspace@0.113.2
  - @cotal-ai/core@0.113.2
  - @cotal-ai/lang@0.113.2

## 0.113.1

### Patch Changes

- Updated dependencies [14c4333]
- Updated dependencies [51d8642]
  - @cotal-ai/core@0.113.1
  - @cotal-ai/workspace@0.113.1
  - @cotal-ai/lang@0.113.1

## 0.113.0

### Patch Changes

- Updated dependencies [38fc031]
- Updated dependencies [c1ff7d8]
- Updated dependencies [29c67fe]
- Updated dependencies [a9cd2f5]
- Updated dependencies [41fb2de]
- Updated dependencies [f3460b3]
  - @cotal-ai/core@0.113.0
  - @cotal-ai/workspace@0.113.0
  - @cotal-ai/lang@0.113.0

## 0.112.0

### Minor Changes

- 1924ecd: Serve several spaces from one auth service process as their full primary. `cotal auth-service --spaces <manifest> --server <url>`, without `--callout-only`, holds one lane per space: the space's callout, authority plane and plane claim, its loopback exchange and JWKS on a port of its own, recorded in that space's `auth-service.json`, and the public face its manifest entry names. Lanes share the process and nothing else, so one space's keys never sign for another, and a fence or a lost broker connection closes that space's lane alone; the host reopens it every 5 seconds while it fails. Lane lines carry a `[<space>]` prefix. An embedder passes its secret store to `runAuthService(args, store)` with `spaces` in `args`, as it does for one space.
  
  The manifest for this host is version 2, one object per space: `{"version": 2, "spaces": [{"space": "<s>", "exchangePublicPort": 7451, "exchangeTrustedProxy": true}]}`. An entry takes `exchangePublicPort`, `exchangePublicUrl`, `exchangeTrustedProxy`, `advertisedServer` and `agentProvisioningUrl` under the rules of the flags they replace, and two spaces naming one port refuse the manifest. `--port` and the public-face flags refuse with `--spaces`; `--server`, `--auth-timeout` and `--service-endpoints` apply to every lane. A changed entry closes that space's lane and opens it again. At startup the host serves every space it can, names each one it cannot, and retries those, so one tenant's fault does not keep the others down at a restart.
  
  Every multi-space host, `auth-service --callout-only --spaces` and `deliver --spaces` included, now writes `<manifest>.applied` beside its manifest, holding the SHA-256 of the manifest it applied, once every space that manifest does not name has no lane left. Removing a space from each manifest that names it and waiting for each acknowledgment stops one space without stopping the others. A lane that does not confirm its close holds the acknowledgment back until a retry closes it, and its space is not opened again meanwhile. A refused all-or-none startup no longer reopens the lanes it closed.
  
  **Breaking:** a host writes `<manifest>.applied` before it opens any lane and refuses to start when it cannot, so the manifest's directory must be writable by the host. This applies to existing `auth-service --callout-only --spaces` and `deliver --spaces` hosts too: give the host write access to its manifest's directory before upgrading.
  
  `parseSpaceManifest` takes an optional settings parser for version 2 manifests, and `runSpaceHost` takes per-space settings and a `startup` policy; the callout and delivery hosts keep their version 1 manifests, and the callout host keeps all-or-none startup. `auth-service --spaces` runs now say to keep the entry, since the `auth-service` service preset has no form for `--spaces`.

### Patch Changes

- 0b1b245: The auth callout derives its xkey shared key with a nats-server once per server key, instead of twice on every connect (once to open the request and once to seal the response). That X25519 step was most of the callout's crypto CPU. The sealed bytes are unchanged, and every request still passes every check: the mandatory xkey, the dropped unsealed request, and the signed `server_id.xkey` matching the sealing header. Each callout keeps at most 64 server keys and drops the least recently used. A key is kept only for a request that passed every check, so a forged `Nats-Server-Xkey` header never grows it. `@cotal-ai/auth` now depends on `tweetnacl` directly, the same version `@nats-io/nkeys` already installs.
- Updated dependencies [1924ecd]
  - @cotal-ai/workspace@0.112.0
  - @cotal-ai/core@0.112.0
  - @cotal-ai/lang@0.112.0

## 0.111.1

### Patch Changes

- @cotal-ai/core@0.111.1
  - @cotal-ai/lang@0.111.1
  - @cotal-ai/workspace@0.111.1

## 0.111.0

### Minor Changes

- d367269: Bound the issued-authority stores. A generation now carries its horizon in its first 8 hex digits, every issued and accepted row is written with a NATS per-message TTL that removes it 60 seconds after that horizon, and both stores set `allow_msg_ttl`. Every resolution, renewal and retirement refuses a generation at or past its horizon before it reads the store, so a removed key that is written again is never read. Horizons are the bearer expiry for a user-auth `manager-caller` view, the instrument expiry for a control-caller instrument, the assignment expiry for a platform supervisor, and 30 days after spawn for a managed static seat, whose renewals stop there (rotation is tracked in #4942). The `issuer` credential gains `STREAM.INFO` on the accepted store, and every issuer and resolver (the one-shot and held issuer sessions and the manager) checks both stores' shape when it binds. Breaking: a space's `KV_cotal_issued_<space>` and `KV_cotal_accepted_<space>` created by an earlier release are refused by every binder before it reads or writes them. Stop the space's auth service, callout replicas and managers, back up both streams with `nats stream backup`, remove them with `nats stream rm`, and start this release to recreate them. Generations issued before the upgrade refuse afterwards.

### Patch Changes

- Updated dependencies [d367269]
- Updated dependencies [b5b0960]
  - @cotal-ai/core@0.111.0
  - @cotal-ai/workspace@0.111.0
  - @cotal-ai/lang@0.111.0

## 0.110.0

### Patch Changes

- 927e512: Serve several spaces from one delivery process. `cotal deliver --spaces <manifest> --server <url>` holds one delivery lane per space the manifest names, so a host runs one delivery process instead of one per space. A lane is the daemon `deliver --space` runs, held by the host: it reads its own space's credential from the root, dials on its own connections into that space's account, and holds its own lease, broker watchdog, timer writer and membership feed. One space losing the broker, its credential or its lease closes that lane alone, and the host reopens it every 5 seconds while it fails. A lane writes no pidfile, and its lines carry a `[<space>]` prefix.
  
  The host serves every space in the manifest or none, and names the space it could not serve. It rereads the manifest when it changes on disk, on `SIGHUP`, and on a backstop interval, opening or closing the difference; a manifest that does not read or parse whole is reported and the open lanes are kept. `--space` and `--spaces` are alternatives, `--spaces` requires `--server`, and `--creds`, `--dev-mint`, `--shard`, `--shards` and `deliver pending` refuse with it. `deliver --space` is unchanged. The `deliver` deprecation warning now says to keep `cotal deliver` for `--spaces`, which the `delivery` service preset has no form for.
  
  The manifest grammar and the reconcile loop move to `@cotal-ai/workspace` as `parseSpaceManifest` and `runSpaceHost`, and the auth callout host runs on them. Its behavior and lines are unchanged, except that a signalled callout host now closes its lanes at once rather than one after another, and closes the lanes it opened before refusing on a manifest directory it cannot watch.
- Updated dependencies [927e512]
  - @cotal-ai/workspace@0.110.0
  - @cotal-ai/core@0.110.0
  - @cotal-ai/lang@0.110.0

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.
- Updated dependencies [dbfc90b]
  - @cotal-ai/core@0.109.25
  - @cotal-ai/workspace@0.109.25
  - @cotal-ai/lang@0.109.25

## 0.109.24

### Patch Changes

- Updated dependencies [0bffcb0]
  - @cotal-ai/workspace@0.109.24
  - @cotal-ai/core@0.109.24
  - @cotal-ai/lang@0.109.24

## 0.109.23

### Patch Changes

- @cotal-ai/core@0.109.23
  - @cotal-ai/lang@0.109.23
  - @cotal-ai/workspace@0.109.23

## 0.109.22

### Patch Changes

- @cotal-ai/core@0.109.22
  - @cotal-ai/lang@0.109.22
  - @cotal-ai/workspace@0.109.22

## 0.109.21

### Patch Changes

- @cotal-ai/core@0.109.21
  - @cotal-ai/lang@0.109.21
  - @cotal-ai/workspace@0.109.21

## 0.109.20

### Patch Changes

- ffeaa32: `cotal manager start` on a user-auth space with no sign-in no longer launches a manager it cannot confirm. On a space the folder hosts, `manager start` and `manager restart` without a signed-in, granted login refuse `AUTH_REQUIRED` (exit 2) under a `Mesh: <space>` heading before anything is saved or launched, and Next names `cotal login`, then the command again. A manager left running without a sign-in stops: in the folder that hosts the space, `cotal manager stop` and `cotal down` read the manager's stop impact from its own local receipt, so the folder's owner needs no sign-in.
  
  `cotal supervise` refuses before it connects with exit 2, a `Mesh:` heading and a code, and writes nothing in the folder. A space whose own stack in this folder is stopped names `cotal up` there and, with `--server`, the folder whose `cotal up` started that broker. A user-auth space that another folder hosts names the folder that hosts it.
  
  The deprecation notice of `supervise` and the other deprecated daemon entries wraps at the terminal width with each command kept whole. The manager prints its boot inventory once it is up, so a refused start prints no boot line, and the line for no available connector is in plain words.
- Updated dependencies [ffeaa32]
  - @cotal-ai/workspace@0.109.20
  - @cotal-ai/core@0.109.20
  - @cotal-ai/lang@0.109.20

## 0.109.19

### Patch Changes

- @cotal-ai/core@0.109.19
  - @cotal-ai/lang@0.109.19
  - @cotal-ai/workspace@0.109.19

## 0.109.18

### Patch Changes

- @cotal-ai/core@0.109.18
  - @cotal-ai/lang@0.109.18
  - @cotal-ai/workspace@0.109.18

## 0.109.17

### Patch Changes

- Updated dependencies [dc382c0]
  - @cotal-ai/core@0.109.17
  - @cotal-ai/workspace@0.109.17
  - @cotal-ai/lang@0.109.17

## 0.109.16

### Patch Changes

- @cotal-ai/core@0.109.16
  - @cotal-ai/lang@0.109.16
  - @cotal-ai/workspace@0.109.16

## 0.109.15

### Patch Changes

- @cotal-ai/core@0.109.15
  - @cotal-ai/lang@0.109.15
  - @cotal-ai/workspace@0.109.15

## 0.109.14

### Patch Changes

- Updated dependencies [60e6671]
  - @cotal-ai/core@0.109.14
  - @cotal-ai/workspace@0.109.14
  - @cotal-ai/lang@0.109.14

## 0.109.13

### Patch Changes

- @cotal-ai/core@0.109.13
  - @cotal-ai/lang@0.109.13
  - @cotal-ai/workspace@0.109.13

## 0.109.12

### Patch Changes

- 268c2ba: `cotal supervise` reports a broker's refusal of the manager's credential as a refusal, not a bare `✗ Authorization Violation` line. Started from a folder whose signer for the space the running broker does not trust, such as a second root that once hosted the same user-auth space, it exits 2 with code `PERMISSION_DENIED` under a `Mesh: <space>` heading. The message names the credential, the folder that minted it and the broker, and the native detail keeps the broker's own words. Next names the folder that hosts the space, and on a user-auth space the signed-in participant path for a manager on another machine. The user-auth launch suite covers it with a second root.
- @cotal-ai/core@0.109.12
  - @cotal-ai/lang@0.109.12
  - @cotal-ai/workspace@0.109.12

## 0.109.11

### Patch Changes

- Updated dependencies [e85774c]
  - @cotal-ai/workspace@0.109.11
  - @cotal-ai/core@0.109.11
  - @cotal-ai/lang@0.109.11

## 0.109.10

### Patch Changes

- Updated dependencies [e9f4793]
  - @cotal-ai/workspace@0.109.10
  - @cotal-ai/core@0.109.10
  - @cotal-ai/lang@0.109.10

## 0.109.9

### Patch Changes

- Updated dependencies [841d980]
  - @cotal-ai/workspace@0.109.9
  - @cotal-ai/core@0.109.9
  - @cotal-ai/lang@0.109.9

## 0.109.8

### Patch Changes

- Updated dependencies [36b0c06]
- Updated dependencies [c592eb8]
  - @cotal-ai/workspace@0.109.8
  - @cotal-ai/core@0.109.8
  - @cotal-ai/lang@0.109.8

## 0.109.7

### Patch Changes

- @cotal-ai/core@0.109.7
  - @cotal-ai/lang@0.109.7
  - @cotal-ai/workspace@0.109.7

## 0.109.6

### Patch Changes

- @cotal-ai/core@0.109.6
  - @cotal-ai/lang@0.109.6
  - @cotal-ai/workspace@0.109.6

## 0.109.5

### Patch Changes

- Updated dependencies [a32425e]
  - @cotal-ai/workspace@0.109.5
  - @cotal-ai/core@0.109.5
  - @cotal-ai/lang@0.109.5

## 0.109.4

### Patch Changes

- @cotal-ai/core@0.109.4
  - @cotal-ai/lang@0.109.4
  - @cotal-ai/workspace@0.109.4

## 0.109.3

### Patch Changes

- @cotal-ai/core@0.109.3
  - @cotal-ai/lang@0.109.3
  - @cotal-ai/workspace@0.109.3

## 0.109.2

### Patch Changes

- Updated dependencies [4f6f406]
  - @cotal-ai/workspace@0.109.2
  - @cotal-ai/core@0.109.2
  - @cotal-ai/lang@0.109.2

## 0.109.1

### Patch Changes

- @cotal-ai/core@0.109.1
  - @cotal-ai/lang@0.109.1
  - @cotal-ai/workspace@0.109.1

## 0.109.0

### Patch Changes

- Updated dependencies [82cb60d]
  - @cotal-ai/core@0.109.0
  - @cotal-ai/workspace@0.109.0
  - @cotal-ai/lang@0.109.0

## 0.108.1

### Patch Changes

- 91cc1d8: `cotal up` no longer prints its full help after a TLS address refusal whose remedy names the fix: a `nats://` `--server` in a root whose recorded broker policy serves TLS, a `nats://` `--server` with `--tls-cert`, and a `tls://` `--server` with no certificate. Each now prints the refusal and the address to pass. The `--help` page of each command hidden from `cotal help` as legacy (`clean`, `join`, `topology`, `endpoints`, `describe`, `invoke`, `console` and `actor`, as `meshes` and `personas` already did) now says it is legacy and names what replaces it in the words of its row in the CLI docs. `cotal status` in a stopped folder whose broker kept a store now names `cotal reset store <space>` for a stale store when that reset reaches the folder's store, in place of the legacy `cotal clean store --force`, which it still names where no registration lets a reset reach the folder.
- Updated dependencies [25e980f]
  - @cotal-ai/workspace@0.108.1
  - @cotal-ai/core@0.108.1
  - @cotal-ai/lang@0.108.1

## 0.108.0

### Minor Changes

- 7657395: The manager and the built-in services start without being added first. `cotal manager start` starts the manager for this folder's or the selected space with the pty runtime and its registered broker, and `cotal manager stop`, `status`, `logs` and `restart` act on it; after `cotal up` it reports the manager `up` started and starts no second one. `cotal service` lists every built-in service, started or not, with the command that starts it, and `cotal service start <preset>` starts one from its defaults, refusing with the exact flags when it needs a file that has no default, such as the feedback form's tester keys and broker credential. A service preset can declare those defaults: a literal, the space's registered root or broker, or a private file the space already keeps. `cotal service add <name> --exec "<command>"` adds a program of your own without a definition file, splitting the command into words without a shell and refusing pipes, redirection, variables and globs.
  
  `cotal supervise` is deprecated again and is removed in 1.0.0 with the other daemon entries. It keeps its flags and behavior and prints one line on stderr naming `cotal manager start`, or, when it is given `--execution`, `--spawn`, `--seat-cap` or a resume flag that `manager start` does not take yet, saying to keep `supervise` for that run. `cotal manager start` and `restart` install first-party connectors on first run, as `supervise` does. `cotal manager install` refuses before any effect and names a unit of your own running `cotal manager start --foreground`. The `deliver`, `auth-service` and `feedback-intake` warnings now name `cotal service start <preset>`.

### Patch Changes

- Updated dependencies [7657395]
  - @cotal-ai/workspace@0.108.0
  - @cotal-ai/core@0.108.0
  - @cotal-ai/lang@0.108.0

## 0.107.0

### Patch Changes

- Updated dependencies [0ae11a6]
  - @cotal-ai/lang@0.107.0
  - @cotal-ai/core@0.107.0
  - @cotal-ai/workspace@0.107.0

## 0.106.1

### Patch Changes

- @cotal-ai/core@0.106.1
  - @cotal-ai/lang@0.106.1
  - @cotal-ai/workspace@0.106.1

## 0.106.0

### Patch Changes

- Updated dependencies [dd1f8d6]
- Updated dependencies [ba25fb6]
- Updated dependencies [54a2996]
  - @cotal-ai/workspace@0.106.0
  - @cotal-ai/core@0.106.0
  - @cotal-ai/lang@0.106.0

## 0.105.1

### Patch Changes

- 2d269dd: Let a native Claude conversation replace an unwanted pending name or permission request without approving it first. Stop the superseded approval watcher, recover and retire any identity issued during the change, and require a fresh approval before the replacement connects.
- @cotal-ai/core@0.105.1
  - @cotal-ai/lang@0.105.1
  - @cotal-ai/workspace@0.105.1

## 0.105.0

### Patch Changes

- 8958031: `cotal help` no longer lists eight more legacy commands, and completion no longer offers them: `join` (`chat` replaces it), `endpoints` (`who --all`), `describe` and `invoke` (`endpoint describe` and `endpoint invoke`), `console` (`watch`), `topology` (`team check --graph`), `clean` (`reset`, `history clear` and `backup cleanup-fallback`) and `actor` (`auth grants`, `auth grant` and `auth revoke`). Each still runs and keeps its own help page. The `supervise` entry's one-line summary no longer repeats its flag list; `cotal help supervise` lists the flags.
- Updated dependencies [c49bced]
- Updated dependencies [6e16f06]
  - @cotal-ai/workspace@0.105.0
  - @cotal-ai/core@0.105.0
  - @cotal-ai/lang@0.105.0

## 0.104.2

### Patch Changes

- @cotal-ai/core@0.104.2
  - @cotal-ai/lang@0.104.2
  - @cotal-ai/workspace@0.104.2

## 0.104.1

### Patch Changes

- Updated dependencies [c6021e5]
  - @cotal-ai/lang@0.104.1
  - @cotal-ai/core@0.104.1
  - @cotal-ai/workspace@0.104.1

## 0.104.0

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.
- Updated dependencies [e0c4e6e]
- Updated dependencies [b7d4f22]
  - @cotal-ai/core@0.104.0
  - @cotal-ai/lang@0.104.0
  - @cotal-ai/workspace@0.104.0

## 0.103.4

### Patch Changes

- c05e0e3: Let personal Claude Code conversations choose a registered mesh with `cotal_connect`'s optional `space` argument, without changing project configuration. Keep hosted grants space-bound, require disconnect before replacing a live connection, and retire a previous space's pending identity before requesting another.
- Updated dependencies [e6af269]
  - @cotal-ai/workspace@0.103.4
  - @cotal-ai/core@0.103.4
  - @cotal-ai/lang@0.103.4

## 0.103.3

### Patch Changes

- Updated dependencies [2b59b43]
  - @cotal-ai/core@0.103.3
  - @cotal-ai/workspace@0.103.3
  - @cotal-ai/lang@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies [2f74981]
  - @cotal-ai/workspace@0.103.2
  - @cotal-ai/core@0.103.2
  - @cotal-ai/lang@0.103.2

## 0.103.1

### Patch Changes

- Updated dependencies [68377b0]
- Updated dependencies [1608ae7]
  - @cotal-ai/core@0.103.1
  - @cotal-ai/workspace@0.103.1
  - @cotal-ai/lang@0.103.1

## 0.103.0

### Minor Changes

- 9ce052f: Serve several spaces from one auth callout process. `cotal auth-service --callout-only --spaces <manifest>` holds one callout lane per space the manifest names, so a host runs one callout process instead of one per space. A lane holds its own connections, its own connect-limit buckets and its own signing material, and the broker's account isolation decides which lane sees a request, so one space's key never signs another space's response.
  
  The host serves every space in the manifest or none, and names the space it could not serve. It rereads the manifest when it changes on disk, on `SIGHUP`, and on a backstop interval, opening or closing the difference; a manifest that does not read or parse whole is reported and the open lanes are kept. A lane that loses its store connection or the broker closes on its own, the other lanes keep answering, and the host retries that lane every 5 seconds.
  
  `--space` and `--spaces` are alternatives: naming both refuses, and `--spaces` without `--callout-only` refuses. Single-space `--callout-only` is unchanged. Every auth callout journal line now carries `space=<space>`, single-space mode included, so one format covers both.

### Patch Changes

- @cotal-ai/core@0.103.0
  - @cotal-ai/lang@0.103.0
  - @cotal-ai/workspace@0.103.0

## 0.102.0

### Minor Changes

- bf8978b: The auth service now holds one issuer session for the issuance its callout makes on a user-auth connect, where it used to mint credentials and dial a new connection for every issued connect. That dial was most of an issued connect's cost: about 15 ms one at a time, and over 200 ms each when 16 arrived together. Each auth-service context and each `--callout-only` replica holds its own session. Its credential keeps the five-minute `issuer` expiry and is replaced before it expires. The connection never reconnects. It is closed and drained when the plane is fenced, when the service stops, or when the connection is lost, and the next issuance dials a new one. Each issuance still makes its own reads and writes, and a write in flight at a loss is never sent again. Retiring a lifecycle's issuances and every other issuance window still use a one-shot session. `@cotal-ai/core` exports `holdIssuerSession`, and `startAuthService` takes an optional `issuerSessionTtlSeconds` from 5 to 300 seconds.

### Patch Changes

- 9a75f1b: Clients now treat the exchange's rate limit as one. The 429 names the bucket that ran out as `limit`,
  `actor` or `owner`. A CLI command prints the auth service's sentence and exits 2 as
  `DEPENDENCY_UNAVAILABLE`, with a remedy saying whether only that actor or the whole account is
  limited and `RATE_LIMITED`, the seconds and the `limit` in its JSON cause, where it used to report
  `PERMISSION_DENIED`. `cotal agent-bearer` prints `retry-after <n>` on stdout and exits 2, and an
  endpoint asks a bearer source again when a `retryAfterSeconds` it was given has passed, not before.
  When the broker refuses an endpoint's bearer, the warning says so and names where the reason is, and
  the reconnect backoff is randomized so endpoints refused together spread their retries.
- Updated dependencies [9a75f1b]
- Updated dependencies [bf8978b]
- Updated dependencies [10ad6d3]
- Updated dependencies [d0d9e66]
  - @cotal-ai/core@0.102.0
  - @cotal-ai/workspace@0.102.0
  - @cotal-ai/lang@0.102.0

## 0.101.7

### Patch Changes

- 668ef6a: `cotal agent-bearer` now runs before the rest of the CLI loads. A spawned seat execs it at the spawn preflight, at its first connect, at every bearer renewal and for every manager call, and loading the whole command surface made each run take about 400 ms. It now takes about 60 ms, close to the 50 ms of a bare exchange. It reads none of the CLI's preferences, extensions or config folder. A command line it cannot parse still goes to the full CLI, which refuses it with the command's help as before. The command lives in `@cotal-ai/auth/agent-bearer`, and `@cotal-ai/core/command`, `@cotal-ai/core/loopback`, `@cotal-ai/core/subjects` and `@cotal-ai/workspace/liveness` export the parser and checks it uses without loading either package root.
- ae43b58: A long-lived connection now renews its bearer at a random point between half and four fifths of the
  bearer's lifetime and moves the live connection onto the new one, so the broker no longer closes it
  for an expired bearer. Connections in one process and space renew at least a second apart, so seats
  that started together no longer rebind through the auth callout in the same second. A reconnect
  never presents an expired bearer. While renewal fails, the endpoint retries on a growing, randomized
  wait of up to a minute and reports the failure once. The auth service's own connections renew the
  same way, and its connect-credential reader proves a replacement on a new connection before it
  switches to it, so a renewal no longer denies connects while the reader rebinds.
- 2459c19: The auth callout limits connects: 60 a minute per actor and 600 per owner, with a bearer that does
  not verify charged to its client host at 60 a minute. A reconnect loop now settles at one connect a
  second instead of spending the callout, the ledger and the issuance writes of everyone else in the
  space. A limited connect gets a signed `RATE_LIMITED retry-after <n>s` denial that the auth service
  logs with the actor and owner, and the exchange for a limited actor answers 429 with
  `{code: "RATE_LIMITED", retryAfterSeconds, error}` and `Retry-After`. A hosted composition sets
  other limits with `startAuthService`'s `connectLimits`. The connect-load harness takes
  `--connect-limits <actor>,<owner>,<host>` for capacity runs.
- ae43b58: The auth service no longer exits when a native-key issuance cleanup pass fails because the store did
  not answer, as happened when one of its connections reconnected under load. The pass is retried on a
  growing wait and logged once, and the service keeps serving. Evidence that does not parse still
  stops the service.
- Updated dependencies [668ef6a]
- Updated dependencies [ae43b58]
  - @cotal-ai/core@0.101.7
  - @cotal-ai/workspace@0.101.7
  - @cotal-ai/lang@0.101.7

## 0.101.6

### Patch Changes

- 3556124: Add `cotal auth-service --callout-only`, a callout replica: one more member of the space's auth callout queue group that keeps connects answered while the full auth service restarts or crashes, and adds capacity. A replica runs the same connect checks as the full service, which now builds them from the same shared hooks, and holds nothing else: no HTTP listener, no `auth-service.json`, no plane claim, registration, barrier, scanner or sweep. Its store connection reads the auth, records and sessions stores and creates each connect's issuance row, and nothing more. It refuses the HTTP flags and `--service-endpoints`, refuses to start in a space that admits service endpoints, and exits non-zero when it loses a store connection or the broker. The replica runs from the `auth-service` daemon entry for now; a service preset for it is a follow-up. `pnpm smoke:callout-replica` runs the full service and replicas as separate processes under load and counts the callouts each one answers.
- 6789330: The auth callout now answers every authenticated request before the broker's `authorization { timeout }`, instead of leaving a slow one unanswered until nats-server refuses it with no reason in either log. Each request's deadline is the broker timeout less 250 ms, counted from its arrival. A request still unanswered then gets a signed denial with the reason `timeout: the auth callout could not answer inside the broker's authorization timeout`, which nats-server logs, and its work stops at its next step. While the oldest request still waiting for a slot has waited more than half that budget, a new request gets the same denial at once instead of joining a queue that is not draining in time. Requests start oldest first, at most `maxInFlight` at a time.
  
  Each answered request writes one `auth callout: level=… outcome=…` line with the request's per-connect user key, broker client id, owner, actor, outcome and the milliseconds spent queued and in verify, ledger, policy and sign. The line logs at warn over 500 ms and for a timeout or a shed request. `startAuthCallout` takes `limits: { authTimeoutMs, maxInFlight, slowMs }` (defaults 2000, 32 and 500), and `startAuthService` takes the same as `calloutLimits`; set `authTimeoutMs` to the broker's timeout. The connect-load harness counts refusals that carried a callout reason in the broker log apart from those that did not.
- 809ee8d: Strip ambient `COTAL_` variables from the environment the connect-load harness hands its child processes. Whatever runs the harness may itself be a managed agent session whose `COTAL_SERVERS` and credential variables name a live mesh, and a bare `process.env` spread handed those to every load and callout-service child instead of leaving them on the private broker the harness builds.
- 1e22e06: Extend the auth-callout connect-load harness: run several callout service processes behind the existing queue group with `--callouts N`, so the service's horizontal scaling can be measured rather than assumed. Fix two harness faults found by the message-rate scenario: the load child wrote its result to a pipe and then exited, which truncated large results, and the scenario sampled a delivery latency for every delivery, which with fan-out is millions per run. The message-rate scenario now exchanges on the channel subjects an agent grant actually carries instead of a literal subject the broker refuses.
- 49cf781: `cotal up --auth-timeout <seconds>` sets how long a user-auth space's broker waits for the auth callout, from 1 to 60 seconds. `up` renders it as `authorization { timeout: N }` in the broker config and starts the space's auth service with the same value as its callout deadline, so the two never differ. The value is recorded in `.cotal/broker-policy.json`, and a later `cotal up` on the root renders it again without the flag, after `cotal down` or a preserved resume included. A running broker refuses a different value. Before, the broker config had no `authorization` block and no flag set one, so a hand-applied timeout was lost the next time `up` wrote the config. `serverConfig` takes the timeout as `authTimeout`, and renders no block without it, so existing configs are unchanged. The auth-service daemon, a `--callout-only` replica included, takes `--auth-timeout <seconds>`.
- Updated dependencies [52832dc]
- Updated dependencies [49cf781]
  - @cotal-ai/workspace@0.101.6
  - @cotal-ai/core@0.101.6
  - @cotal-ai/lang@0.101.6

## 0.101.5

### Patch Changes

- e6f1f4d: The auth callout verifies the broker's signed request with Node's Ed25519 instead of the NATS
  library's JavaScript curve. That verification cost about 6 ms of CPU per connect, and a mint paid it
  twice, so one callout process served about 36 connects a second per core. It now spends about 3.5
  ms per connect, and reads the minted credential's issue time from its claims instead of verifying
  that credential again. Core exports `decodeNatsJwt`, which makes the same checks as `@nats-io/jwt`'s
  `decode` with a native signature check.
- Updated dependencies [e6f1f4d]
  - @cotal-ai/core@0.101.5
  - @cotal-ai/workspace@0.101.5
  - @cotal-ai/lang@0.101.5

## 0.101.4

### Patch Changes

- 5af980d: Add a connect-load harness for the auth callout (`pnpm smoke:callout-load`). It boots a private operator-mode broker, runs the real callout service against the real NATS client and the production permission builder, and reports connects attempted, succeeded and refused by reason alongside callout handler and client connect latency percentiles, auth-service and broker CPU per connect, and RSS. Load is generated in child processes so the auth service's own CPU stays attributable. A second arm replays the callout as shipped in v0.99.3, extracted from the tag with its sha256 pinned, so the gain from native Ed25519 signing and bounded concurrency is measured rather than asserted.
- Updated dependencies [0642c8f]
  - @cotal-ai/core@0.101.4
  - @cotal-ai/workspace@0.101.4
  - @cotal-ai/lang@0.101.4

## 0.101.3

### Patch Changes

- 6bcb8b6: `cotal help` no longer lists `cotal agent-bearer`, the plumbing spawned user-auth agents exec to fetch a fresh bearer; its docs say people never run it. It is still registered, still runs for those agents, and `cotal help agent-bearer` still prints its help.
- a677726: `cotal spawn` handles a name that is already taken. When a live manager of yours runs that agent,
  or presence or the mesh reports it online, the spawn launches nothing, says where it runs and exits
  0; in a terminal it attaches to that agent, and otherwise it prints the `cotal attach` command. When
  the mesh answers that the name is held by a lifecycle that does not run, the spawn releases that one
  lifecycle by its UID with your login and asks again, waiting up to 2 minutes while the mesh says the
  name is still retiring. This applies to managed launches and to spawns in this terminal; an
  implicit name is numbered past an online holder only. The auth client keeps a host's typed HTTP 409
  answer (`AGENT_LIFECYCLE_HELD`) and passes it through the manager. The stock auth service answers
  409 for its own conflicts, which the CLI now reports as `CONFLICT`, and a manager's refusal of a
  hard-pinned name it holds carries `already-exists`. `cotal auth retire <uid>` releases a lifecycle
  on such a mesh. A failed agent provisioning now says its outcome is unknown instead of calling it
  refused.
- Updated dependencies [c54a604]
- Updated dependencies [a677726]
- Updated dependencies [330127a]
  - @cotal-ai/workspace@0.101.3
  - @cotal-ai/core@0.101.3
  - @cotal-ai/lang@0.101.3

## 0.101.2

### Patch Changes

- d57e596: Use Node's native Ed25519 signer for NATS user credentials, auth-callout responses and authority-client renewals, reducing signing CPU cost while preserving the existing key formats, signature bytes and authorization checks.
- Updated dependencies [9acfc57]
- Updated dependencies [d57e596]
- Updated dependencies [427f28b]
  - @cotal-ai/core@0.101.2
  - @cotal-ai/workspace@0.101.2
  - @cotal-ai/lang@0.101.2

## 0.101.1

### Patch Changes

- Updated dependencies [091498f]
- Updated dependencies [446fd91]
- Updated dependencies [bdafbf9]
- Updated dependencies [0379e03]
  - @cotal-ai/workspace@0.101.1
  - @cotal-ai/core@0.101.1
  - @cotal-ai/lang@0.101.1

## 0.101.0

### Minor Changes

- b18b9e1: `POST /exchange` now answers a `manager-caller` exchange with `token`, `owner` and `exp`, the fields `ExchangeResult` declares. The IdP bridge also returned `managerInstanceId` through a spread the type did not check, and the agent exchange sent it too, but no client read it. A `manager-caller` bearer's instance is its signed `act.managerInstanceId` claim, which the callout enforces and the CLI reads. Code that read the response field reads that claim instead.
- 3281b89: Process auth callouts with bounded concurrency so one slow authority check or issuance recorder does not block every other connection. Embedding hooks must support overlapping calls for different connections; each response still awaits its own authority and issuance checks.
- 19ba709: On both `/exchange` faces, verify the interactive actor grant before `manager-caller` instance selection on the human arm and run `manager-caller` selection before ensuring the root connect credential on the agent arm (so a refused agent selection no longer ensures a root connect credential). On the public `/exchange` face, keep authenticated selection refusals (after IdP JWT + interactive actor grant or managed actor secret + ledger row verification) out of the per-peer probing budget and enforce two per-principal selection-refusal windows (`30/min` each in a 1024-key LRU, keyed by principal and request class `pinned` vs `unpinned`, never by the requested instance id): each class counts only its own verified-principal selection refusals and, once full, sheds `selectManagerInstance` for that class (refusing requests of that class, including ones that would have succeeded, with `429` and that class's remedy while leaving the other class open), while the loopback face keeps selection refusals in its shared refused-exchange window. Compatibility: once a verified principal's public `pinned` or `unpinned` selection-refusal window is full (`30/min`), a public `manager-caller` exchange of that class now returns `429` with that class's remedy for up to a minute even when selection would otherwise succeed.

### Patch Changes

- 58523bb: `cotal actor grant`, `revoke`, `label` and `list` now declare their JSON and plain output, so a
  usage error under `--json`, such as an option the subcommand does not take, is one `USAGE_INVALID`
  envelope on stdout with nothing on stderr, as for every other command. Before, it printed the text
  refusal and the help on stderr and wrote nothing on stdout. The actor docs also say that `revoke`
  asks nothing and takes no `--yes`, and that a grant may name a channel before its first post.
- 8d5ba31: `cotal actor label <actor> (--sub <subject> | --owner <u_…>) <label>` changes only an interactive actor row's label. Until now a new label needed a re-grant, which rewrote the row and retired its lifecycle. The label is outside the authorization digest, so the row keeps its lifecycle, grant time and grant fields, and bearers issued under it keep working. A managed agent's row is refused.
- cc959d8: `cotal actor list --sub <subject>` and `cotal auth grants --sub <subject>` list one IdP subject's rows. The ledger still stores no subject: the subject derives to its owner as `actor grant --sub` does, and the report is titled `Rows for <subject> (owner <u_…>)`. JSON adds `subject` and `owner` to the result.
- cbb91e8: `cotal actor list` and `cotal auth grants` now show each row's role, label and parent in their
  tables, and `--json` carries the parent too, so a re-grant can spell the whole row again. The grant
  receipt names the role, label and parent it stored. `cotal actor list`, `actor grant` and `actor
  revoke` take `--json` and `--plain` as the `auth` forms do.
- d7b905d: `cotal actor` takes `grant`, `revoke` and `list`, but declared none of them, so `cotal help actor` had no Commands section and shell completion after `cotal actor` offered only options. It now declares the three, with their own help, and completion offers them.
- a824544: Report unreadable JSON from auth exchange, agent provisioning and interactive actor retirement with the endpoint and HTTP status. Preserve valid response checks and unknown retirement outcomes.
- 0d1dfc3: `cotal auth revoke-credential <public-key | creds-file>` stops one credential that `auth mint` wrote and keeps the space's store and every other credential. Until now the only way to stop a leaked minted credential was to rotate the space identity with `reset space`, which also removes the store and its history. The command records the key in the space's account JWT `revocations`, so the broker refuses it from its next start. It works on a stopped space, and on a running one it refuses and names the route: `cotal down`, the revocation, then `cotal up`. `auth mint --identity` refuses a revoked key. `auth retire`'s next step and doctor's guidance for an unbounded credential now name the revocation first and the identity rotation as the wider step.
- b982770: `auth grant` and `actor grant` refuse a `--scope` name the ledger is never checked for, such as a
  typo of `spawn`, with `USAGE_INVALID` naming each unknown name and the capabilities there are:
  `admin`, `run`, `spawn`, `supervise` and `role:<role>`. Such a grant used to be stored as written.
  An input that is not valid now names its field and why, every one in one refusal, where it used to
  say only "invalid actor, owner, parent, role, scope or channel-pattern input".
- 542d735: `cotal auth handle inspect` of a path that names nothing now refuses `TARGET_NOT_FOUND` and names
  the path, where it used to refuse `DEPENDENCY_UNAVAILABLE` with no path.
- 72b2dc2: `cotal logout --local` clears this machine's cached login, and that account's discovered registry entries, without contacting the provider. Before, a provider that was down or did not confirm sign-out left the login cached with no way to clear it here: `logout` refused `OPERATION_UNKNOWN` each time. That refusal now names `cotal logout --idp <url> --local` as its next step. The `--local` receipt says the provider session was not contacted and stays valid until it expires or is revoked at the provider.
- 71eeb1c: A managed spawn on a user-auth mesh whose enrollment the host refuses, for example for a role or a
  channel beyond the caller's grant, is now reported as refused with `PERMISSION_DENIED` once the
  manager has removed the secrets it staged for the agent. It used to be reported as
  `OPERATION_UNKNOWN`, although nothing was launched. A host that fails or does not answer still
  leaves the outcome unknown.
- 9cb1a00: Document the dashboard and public auth HTTP interfaces with OpenAPI descriptions and live response conformance checks. Publish operation pages, Markdown and downloadable specifications in the docs site.
- 0abbc55: `auth retire`'s next step, `doctor`'s guidance for an unbounded credential and `reset space --dry-run` now say that rotating the space identity with `reset space` also removes the space's store, with its workflow runs, channel history and stored messages. The dry run and the apply's confirmation have the Store contents section `reset store --dry-run` has, and `--json` carries it as `storeContents`. Before, the next step named only the credentials it stops, and the dry run said only that it removes the stopped store.
- a98c065: `cotal service-endpoint` on a static-credential or open space now refuses `UNSUPPORTED` (exit 2),
  says the space has no service endpoint host, and names a space started with
  `cotal up --user-auth --service-endpoints` as what hosts one. `--json` writes the refusal envelope.
  Before, every subcommand printed one bare line, exited 1 and wrote nothing under `--json`, and told
  you to re-register the space with `cotal meshes add --from`. A root that does not hold the space's
  user-auth service now refuses the same way and names the root that started it. `name-bind` no
  longer records a request it cannot send, so it no longer offers a resend that repeats the refusal.
- 51ee7a4: `auth grant` and `auth revoke`, and their `actor` spellings, refuse a static or open space with
  `UNSUPPORTED` before asking for `--sub`, `--owner` or the ACL flags. Such a space has no actor
  ledger, so a subject could never make the grant apply; the refusal used to come only after an
  invented `--sub` passed the usage check.
- 58b025c: Every subcommand's help now gives its whole usage, from `cotal` through its arguments, such as
  `cotal channel set <name>` and `cotal persona create <name>`, and lists only the options that
  subcommand takes. `help history clear` no longer prints a usage without `cotal history`, and the
  usages of `meshes`, `personas`, `spawn`, `backup`, `describe`, `invoke`, `actor`, `agent-bearer`
  and `service-endpoint` now start with `cotal`.
- d0d885a: A TLS stack whose certificate names its IP address now starts. Every TLS dial to an IP address checked the certificate against `localhost`, so `cotal up --server tls://127.0.0.1:<port>` with a valid certificate for that address waited out its readiness and failed `OPERATION_UNKNOWN` with no cause, even with the CA trusted. When this client refuses the certificate, `up` now stops at the first handshake, fails `OPERATION_FAILED` (exit 5) with the native error, and names `NODE_EXTRA_CA_CERTS` as the way to trust a self-signed certificate or a local CA. A `nats://` address with such a certificate names the `tls://` address to use instead.
- c0c49fa: The JWKS check of a first `cotal up --user-auth` enable now refuses a redirect. A `3xx` answer at
  `<idp>/jwks` is refused as an unavailable JWKS, and the place it points to gets no request. Before,
  the check followed redirects, to another origin too, so it could pass on keys from a host that the
  space's IdP pin does not name.
- 914b1f1: Replace stale source and SPEC line citations in web and auth smoke comments and
  prototype notes with symbols and named sections. Correct the roster wiring and
  browser extension rendering descriptions.
- b6681bc: `cotal whoami --creds <file>` reports what a credential file may do: the space its permissions
  name, its profile, principal and agent lifecycle, when it was issued and when it expires, the
  channels it may read and post to, and whether it may read every DM, only its own, or none. It
  decodes the file's own claims and contacts no broker. No command showed this before: `whoami` had
  no `--creds`, and `auth handle inspect` refuses a credential file, whose Next now names
  `whoami --creds`.
- Updated dependencies [ff99364]
- Updated dependencies [71e8b88]
- Updated dependencies [b3738e8]
- Updated dependencies [c22bcff]
- Updated dependencies [39e0c7a]
- Updated dependencies [fc17f8f]
- Updated dependencies [e7cb03f]
- Updated dependencies [0d1dfc3]
- Updated dependencies [d0c3cd7]
- Updated dependencies [c74a853]
- Updated dependencies [fff2909]
- Updated dependencies [b0257f2]
- Updated dependencies [0c9e498]
- Updated dependencies [1e75421]
- Updated dependencies [b58bf37]
- Updated dependencies [0af0377]
- Updated dependencies [b926504]
- Updated dependencies [dedb739]
- Updated dependencies [ea76a77]
- Updated dependencies [9736397]
- Updated dependencies [0282994]
- Updated dependencies [dbbd7f5]
- Updated dependencies [7d489d2]
- Updated dependencies [cfeaddd]
- Updated dependencies [afec9b6]
- Updated dependencies [7c8564e]
- Updated dependencies [66d2f93]
- Updated dependencies [5cc55a7]
- Updated dependencies [3a12438]
- Updated dependencies [c2503db]
- Updated dependencies [60cb005]
- Updated dependencies [54f044f]
- Updated dependencies [f0d97cd]
- Updated dependencies [b8fa243]
- Updated dependencies [09d905f]
- Updated dependencies [286bccd]
- Updated dependencies [4b2eb30]
- Updated dependencies [855e595]
- Updated dependencies [1c978f9]
- Updated dependencies [f0d3143]
- Updated dependencies [5703dfb]
- Updated dependencies [a62d32d]
- Updated dependencies [5f312f7]
- Updated dependencies [057e96d]
- Updated dependencies [41db374]
- Updated dependencies [700695c]
- Updated dependencies [30f0900]
- Updated dependencies [2ed3641]
- Updated dependencies [89d5637]
- Updated dependencies [9aa4be8]
- Updated dependencies [35ec68e]
- Updated dependencies [9e0b1c5]
- Updated dependencies [e5ea994]
- Updated dependencies [e53c3a3]
- Updated dependencies [0b638b8]
- Updated dependencies [817f353]
- Updated dependencies [b7d985d]
- Updated dependencies [e124c5a]
- Updated dependencies [957b8d8]
- Updated dependencies [77c915a]
- Updated dependencies [2dcc119]
- Updated dependencies [75476c5]
- Updated dependencies [71e91d8]
- Updated dependencies [5521d3f]
- Updated dependencies [d4afe89]
- Updated dependencies [b6cfff1]
- Updated dependencies [332d20e]
- Updated dependencies [9901303]
- Updated dependencies [2895911]
- Updated dependencies [b8304ce]
- Updated dependencies [e264d3c]
- Updated dependencies [af0a0bc]
- Updated dependencies [71eeb1c]
- Updated dependencies [608f2d0]
- Updated dependencies [00db0a6]
- Updated dependencies [0decd7a]
- Updated dependencies [240dbf4]
- Updated dependencies [1de8abb]
- Updated dependencies [2343ae8]
- Updated dependencies [0c7e317]
- Updated dependencies [62c4874]
- Updated dependencies [b3f0edd]
- Updated dependencies [b8ef19b]
- Updated dependencies [94207f0]
- Updated dependencies [788bf15]
- Updated dependencies [2093a48]
- Updated dependencies [7b97877]
- Updated dependencies [b2fcd9c]
- Updated dependencies [2f7657c]
- Updated dependencies [9323110]
- Updated dependencies [101e4f1]
- Updated dependencies [70e9a65]
- Updated dependencies [ea1b582]
- Updated dependencies [998477a]
- Updated dependencies [062cdfd]
- Updated dependencies [e3979fe]
- Updated dependencies [b5017a7]
- Updated dependencies [b1397f4]
- Updated dependencies [3a3d489]
- Updated dependencies [4f1ade7]
- Updated dependencies [d38a3e0]
- Updated dependencies [b432707]
- Updated dependencies [66af07b]
- Updated dependencies [b77865a]
- Updated dependencies [8c019ae]
- Updated dependencies [985f634]
- Updated dependencies [2f4f747]
- Updated dependencies [0abbc55]
- Updated dependencies [5e02acd]
- Updated dependencies [3fc0d8e]
- Updated dependencies [4725a7f]
- Updated dependencies [4dcdc62]
- Updated dependencies [d5e1e1f]
- Updated dependencies [e5ddaed]
- Updated dependencies [b3426bb]
- Updated dependencies [cc023f7]
- Updated dependencies [789de43]
- Updated dependencies [7e56bcd]
- Updated dependencies [d12f4bc]
- Updated dependencies [6a9b881]
- Updated dependencies [4d577e6]
- Updated dependencies [df1abff]
- Updated dependencies [eabc54d]
- Updated dependencies [d7bb55f]
- Updated dependencies [8704be1]
- Updated dependencies [440ce81]
- Updated dependencies [aa3ff60]
- Updated dependencies [9c86a40]
- Updated dependencies [761c861]
- Updated dependencies [ce05dbf]
- Updated dependencies [f2e0c06]
- Updated dependencies [73930b2]
- Updated dependencies [c63f6d8]
- Updated dependencies [6682bcb]
- Updated dependencies [d205ad2]
- Updated dependencies [7aa9d14]
- Updated dependencies [531b374]
- Updated dependencies [88c64a0]
- Updated dependencies [48431ca]
- Updated dependencies [83c2b1b]
- Updated dependencies [aef1cf1]
- Updated dependencies [26f407a]
- Updated dependencies [ff650ba]
- Updated dependencies [a8c3461]
- Updated dependencies [a923eaa]
- Updated dependencies [b505ad6]
- Updated dependencies [457d771]
- Updated dependencies [e16a6a5]
- Updated dependencies [d6f9f7a]
- Updated dependencies [03858ae]
- Updated dependencies [d0d885a]
- Updated dependencies [73d6301]
- Updated dependencies [447b7eb]
- Updated dependencies [bd52202]
- Updated dependencies [260ff6d]
- Updated dependencies [8e35b7c]
- Updated dependencies [5cb1819]
- Updated dependencies [595aa8e]
- Updated dependencies [72ed932]
- Updated dependencies [09dd488]
- Updated dependencies [d74686f]
- Updated dependencies [24769e9]
- Updated dependencies [d407e4b]
- Updated dependencies [89f14f2]
- Updated dependencies [914b1f1]
- Updated dependencies [b6681bc]
- Updated dependencies [78a2035]
  - @cotal-ai/workspace@0.101.0
  - @cotal-ai/lang@0.101.0
  - @cotal-ai/core@0.101.0

## 0.100.2

### Patch Changes

- 6b27db6: An actor grant receipt now names the earlier grant as none, the same fields or replaced, and says when its lifecycle was retired. A re-grant with the same fields is titled `Actor grant stored unchanged`; JSON carries `previous` and `previousLifecycleRetired`. Before, every grant read "Actor grant stored", so a repeat could not be told from a change.
- c771bd9: `cotal auth handle inspect` on a NATS credential file now says it is a credential file and not a capability handle, which is a signed JSON grant, and that a credential file is passed with `--creds`. It said "local record input is not valid UTF-8 JSON", which was wrong for a UTF-8 file and did not say what a handle is. Neither message echoes the file.
- c91e708: `cotal auth retire` with a malformed lifecycle UID now names the format, 26 to 32 lowercase letters and digits, and points to `cotal ps --wide`, which shows each seat's UID.
- f6d6e2a: `cotal service-endpoint name <endpoint>` now prints the host's answer. Before, the client's result parser did not accept name-read results, so every run failed with "service host result: unsupported operation result", for a bound name and an unbound one alike.
- Updated dependencies [8d81c12]
- Updated dependencies [bb4145f]
  - @cotal-ai/core@0.100.2
  - @cotal-ai/workspace@0.100.2
  - @cotal-ai/lang@0.100.2

## 0.100.1

### Patch Changes

- ced5b4e: `cotal auth retire` said only that this CLI "has no supported retirement instrument", with a Next
  that named no command, while help described it as a working route. Help now says it is not available
  here, and the refusal says that one minted credential cannot be revoked on its own and names the
  lever that works: rotating the space identity with `cotal reset space <space>` (or `cotal clean all
  --force`), which stops every credential the space issued.
- 7082ed8: `cotal service-endpoint approve --caller-ceiling <capabilities>` now works. Each named capability becomes a ceiling entry, pinned to the proposed instance, for every proposed command that declares it. Before, the names were sent as bare strings and the host refused every approval that carried a ceiling with "endpoint caller policy: expected an object". A capability no proposed command declares, or one a targeted command declares, is refused before anything is sent.
- Updated dependencies [8bb8900]
- Updated dependencies [546b661]
- Updated dependencies [86b2cd5]
- Updated dependencies [b1d2cb5]
  - @cotal-ai/core@0.100.1
  - @cotal-ai/lang@0.100.1
  - @cotal-ai/workspace@0.100.1

## 0.100.0

### Patch Changes

- bd797cd: The auth ledger, obligation and manager goal-index scans now run one shared consumer lifecycle: the pre-clean, forced create, bind check, drain and final delete. A manager goal-index scan whose consumer create fails now fails closed as `unavailable` and names its stream and filter, as the other two scans do. It used to surface the raw JetStream error.
- Updated dependencies [7e62dcf]
- Updated dependencies [0aa2ca7]
- Updated dependencies [a78af23]
- Updated dependencies [9eed6bc]
- Updated dependencies [f5424e1]
- Updated dependencies [3ec07a5]
- Updated dependencies [a4e37f4]
- Updated dependencies [72c4595]
- Updated dependencies [869d26f]
- Updated dependencies [2c21df1]
- Updated dependencies [ba5a685]
- Updated dependencies [c8550cc]
- Updated dependencies [ac5a105]
- Updated dependencies [d235fb0]
- Updated dependencies [0e729b5]
- Updated dependencies [28f3ca0]
- Updated dependencies [73cd25b]
- Updated dependencies [9f69a20]
- Updated dependencies [0934f70]
- Updated dependencies [cdceff6]
- Updated dependencies [773e6d3]
- Updated dependencies [42d9ea1]
- Updated dependencies [8360fbf]
- Updated dependencies [f0aebea]
- Updated dependencies [047b289]
- Updated dependencies [152e236]
- Updated dependencies [afb587c]
- Updated dependencies [ca4ce70]
- Updated dependencies [b9ddce8]
- Updated dependencies [b24190d]
- Updated dependencies [6471d27]
- Updated dependencies [af26abf]
- Updated dependencies [b079d7d]
- Updated dependencies [85213b4]
- Updated dependencies [4f58a3c]
- Updated dependencies [0caaa99]
- Updated dependencies [d29311b]
- Updated dependencies [28a9e11]
- Updated dependencies [9234229]
  - @cotal-ai/workspace@0.100.0
  - @cotal-ai/core@0.100.0
  - @cotal-ai/lang@0.100.0

## 0.99.3

### Patch Changes

- Updated dependencies [96325dc]
- Updated dependencies [15effd7]
  - @cotal-ai/core@0.99.3
  - @cotal-ai/workspace@0.99.3
  - @cotal-ai/lang@0.99.3

## 0.99.2

### Patch Changes

- 74a688d: Lead a signed-in Cloud user to the spaces they can use. `cotal login` lists the spaces its catalog
  discovered and names `cotal use <name>`. A space registered from elsewhere that refuses an ungranted
  account now answers with those discovered spaces, or with `cotal sync` when there are none, instead
  of the operator's `cotal actor grant` command, which only the space's operator can run. The root that
  holds the space's grant ledger still prints that command. `credentialFailure` takes an optional
  remedy, which a structured command reports as `error.remedy`.
  
  A failing space catalog warns once when it starts failing and stays quiet while the outage lasts;
  `cotal status` and `cotal sync` still report it, and a command aimed at one of its spaces still
  refuses. A failed `AuthSpaceCatalogResult` carries `ongoing: true` when it continues an earlier
  failure.
  
  `cotal setup` no longer calls Cloud in development: `--destination cloud` and the terminal choice say
  to sign in with `cotal login` and set the space up as self-hosted. A scripted run with missing flags
  prints the error, the missing flags and the scripted form without the full command help.
- Updated dependencies [74a688d]
  - @cotal-ai/core@0.99.2
  - @cotal-ai/workspace@0.99.2
  - @cotal-ai/lang@0.99.2

## 0.99.1

### Patch Changes

- e96ca39: The IdP user JWT is reused in memory for at most a minute per (IdP, session), never past its own `exp` minus a margin, and concurrent callers share one `/token` request. A manager hosting many runs posted one `/token` per authority call and tripped the IdP's per-source rate limit, so unrelated spawns and reads failed with a bare HTTP 429. Failures are never held, a 401 keeps its sign-in-again message, and IdP-side revocation now bites within a minute instead of at the next call. The JWT is still never written to disk.
- Updated dependencies [1708ce5]
- Updated dependencies [50de78d]
  - @cotal-ai/core@0.99.1
  - @cotal-ai/workspace@0.99.1
  - @cotal-ai/lang@0.99.1

## 0.99.0

### Patch Changes

- Updated dependencies [8aac50d]
- Updated dependencies [6999190]
  - @cotal-ai/workspace@0.99.0
  - @cotal-ai/core@0.99.0
  - @cotal-ai/lang@0.99.0

## 0.98.0

### Patch Changes

- Updated dependencies [b6e3fba]
- Updated dependencies [c445511]
  - @cotal-ai/core@0.98.0
  - @cotal-ai/workspace@0.98.0
  - @cotal-ai/lang@0.98.0

## 0.97.1

### Patch Changes

- 0c858f4: A proposal read names its endpoint's binding only when that binding is the reader's own (the operator reads it as before), so an owner whose proposal sits under another owner's name no longer sees that owner's token, claim reference and request. `cotal service-endpoint approve|refuse|name-bind` prints the request id it was sent under and takes `--request-id <hex32>` to send the identical request again, which the host replays; a run without it is a new request. The docs now list the four caller-policy operations the host route serves as the owner, say that the admission operations have no engine handler yet and answer `unsupported`, and require unpredictable request ids.
- 68ab046: `cotal service-endpoint approve|refuse|name-bind` records its request under the request id before sending it, and `--request-id` sends that recorded request again as it was. The replay used to rebuild the decision from a fresh proposal read, so once the first attempt had moved the proposal the resend carried different revisions under the same id and the host answered `conflict` instead of replaying the approval. A lost answer now names the recorded id to resend; an id this root never recorded, or one recorded for another command or subject, is refused with nothing sent.
- Updated dependencies [aa8d11e]
  - @cotal-ai/core@0.97.1
  - @cotal-ai/workspace@0.97.1
  - @cotal-ai/lang@0.97.1

## 0.97.0

### Minor Changes

- ec7dbfc: The service door admits the schema closures a registration's commands reference. A registration may submit, with its cluster closures, the closure of each `inputDigest` and `outputDigest` its commands name; a submitted one is admitted only whole (its manifest at that digest, its root and every member present, and the bundle recompiling to that closure digest) and is published with the cluster artifacts, so a service registering through the door publishes its schemas the way an in-process registrant does. A registration that submits only its cluster closures is admitted as before and its persisted body and replay are unchanged. A hosted context with service endpoints publishes the canonical void closure (manifest and schema) create-only when it opens, under an effect scoped to exactly those two artifacts, so a payload-free command resolves against it whether or not its registration carried it. `@cotal-ai/core` exports `parseClosureManifest`.
- 030fba8: `ServiceEndpointRenewal.credential()` answers `ServiceEndpointCredential`: the validated `credential` result without `renewalProof` and `renewalExpiresAt`, which never leave the source, as a copy per caller. `authorizeGuestServeGrant` takes that type; it reads no renewal field. `credential()` is a required member of the interface, so an out-of-tree implementer adds it.
- 9c193e5: Add `credential()` to `ServiceEndpointRenewal`: the same single-flight pull as `bearer()`, answering the whole validated `credential` result (the witness, the host-authorized snapshot and the access bearer) a guest hands to `authorizeGuestServeGrant`. `bearer()` now delegates to that one pull, so concurrent `bearer()` and `credential()` calls share one request under the same persisted activate and renew ids, and an ended or closed source refuses both the same way with nothing sent. The stock source in `@cotal-ai/auth` implements it; no extra request or renewal loop is added.
- a5b5731: The service endpoint authority's `GET` answer now carries the issuer identity a guest verifies its access bearer under: `issuer`, the exact `iss` the context mints, and `keys`, the public Ed25519 coordinates of the set `GET /jwks` publishes. `parseServiceAuthorityInfo` reads them, when answered, as a closed, bounded record, and the auth provider's `serviceEndpointInfo` returns them from the registered space's pinned authority URL, tenant path included, so a service passes `serveAuthenticityOf(info)` to `authorizeGuestServeGrant` as its authenticity, built from the door's own context. A door that predates the identity still parses, and a guest that needs it refuses to serve. Every key is checked as a canonical full-order Ed25519 point on the door, in the parser and in the seam, so a small-order key cannot make a signature no private key produced verify. The serving smoke now brands a live credential through the seam against the real door and refuses it under another key for the same kid.
- e2fc5e1: Host service endpoints from the stock CLI. `cotal up --user-auth --service-endpoints` passes `--service-endpoints` to the auth service, which opens the service endpoint engine, the public `/service-endpoint-authority` door and the new authenticated `/service-endpoint-host` route. That route authenticates the caller's IdP token and derives the granter itself: `decide`, an `owner-request` revoke and the reads run as the proved owner on either face; `name-bind`, any other revoke and the admission operations are the operator's and are served on the loopback face under the exchange capability only, with the proved subject as the audit id. The body never carries a granter. The engine now serves the `name-read` the host contract already declared, scoped to the owner's own binding. `cotal service-endpoint approve|refuse|proposal|operation|name|name-bind` drives the route as the signed-in user: a decision reads the proposal, with the name binding that read carries, and decides at those revisions. Without the flag nothing changes: the engine stays off and both routes answer 404.
- 1321eb8: Own-broker service caller issuance. `cotal up` retains the system-account signing seed in the root's secret store, beside the seed-free trust record, at space creation and at `--rotate-sys` (the successor's seed replaces the retired account's). An auth service started with `--service-endpoints` composes the caller payload bootstrap from that record when it names the trust record's system account and the seed derives it: each bootstrap mints one 60 s VARZ-only observer credential, and the seed never leaves the broker-owning auth service process; the machine daemon, participant clients, connectors, bundles and sandboxes never hold it. A root with no retained seed opens the engine and door without caller issuance and says why; a record for another account refuses the start. `@cotal-ai/workspace` exports `retainSystemSigningSeed`, `readSystemSigningSeed` and `systemSigningSeedKey`.

### Patch Changes

- 352bbe7: The service authority's published keys are checked as canonical full-order Ed25519 points on the door, in `parseServiceAuthorityInfo` and in the guest seam, so a key of small order or non-canonical encoding is refused rather than letting a signature no private key made verify. The info parser accepts a door that predates the issuer identity, answering the four account fields alone, so a newer client and an older door no longer refuse each other; `serveAuthenticityOf(info)` builds the seam's authenticity from the answer and refuses when the identity is absent. The door refuses to publish more than 16 keys.
- Updated dependencies [624e71f]
- Updated dependencies [ec7dbfc]
- Updated dependencies [352bbe7]
- Updated dependencies [030fba8]
- Updated dependencies [9c193e5]
- Updated dependencies [d03c223]
- Updated dependencies [a5b5731]
- Updated dependencies [1321eb8]
  - @cotal-ai/core@0.97.0
  - @cotal-ai/workspace@0.97.0
  - @cotal-ai/lang@0.97.0

## 0.96.1

### Patch Changes

- @cotal-ai/core@0.96.1
  - @cotal-ai/lang@0.96.1
  - @cotal-ai/workspace@0.96.1

## 0.96.0

### Minor Changes

- 083205e: Add `AuthProvider.serviceEndpointRenewal`, a renewal source for one registered service witness that a long-lived service endpoint passes as its bearer function. The first pull activates and later pulls renew, replaying one persisted request per operation, so renewal never exhausts the instance's request bound. An outage, a missing sign-in or a store failure is reported as `unavailable` and retried with the same request, and an expired renewal proof reactivates on the signed-in login under the same request; a revocation, expiry of the root or approval, or other denial from the space ends the source. Tokens leave only through `bearer()`.

### Patch Changes

- Updated dependencies [083205e]
  - @cotal-ai/core@0.96.0
  - @cotal-ai/workspace@0.96.0
  - @cotal-ai/lang@0.96.0

## 0.95.2

### Patch Changes

- @cotal-ai/core@0.95.2
  - @cotal-ai/lang@0.95.2
  - @cotal-ai/workspace@0.95.2

## 0.95.1

### Patch Changes

- @cotal-ai/core@0.95.1
  - @cotal-ai/lang@0.95.1
  - @cotal-ai/workspace@0.95.1

## 0.95.0

### Patch Changes

- Updated dependencies [b7acdcc]
  - @cotal-ai/workspace@0.95.0
  - @cotal-ai/core@0.95.0
  - @cotal-ai/lang@0.95.0

## 0.94.7

### Patch Changes

- @cotal-ai/core@0.94.7
  - @cotal-ai/lang@0.94.7
  - @cotal-ai/workspace@0.94.7

## 0.94.6

### Patch Changes

- Updated dependencies [ba9155a]
- Updated dependencies [520c66b]
  - @cotal-ai/workspace@0.94.6
  - @cotal-ai/core@0.94.6
  - @cotal-ai/lang@0.94.6

## 0.94.5

### Patch Changes

- Updated dependencies [4b64fe7]
  - @cotal-ai/workspace@0.94.5
  - @cotal-ai/core@0.94.5
  - @cotal-ai/lang@0.94.5

## 0.94.4

### Patch Changes

- Updated dependencies [464413c]
  - @cotal-ai/workspace@0.94.4
  - @cotal-ai/core@0.94.4
  - @cotal-ai/lang@0.94.4

## 0.94.3

### Patch Changes

- 606059c: `deviceLogin` and `establishIdpSession` accept an optional `signal`. Aborting it stops this sign-in on this machine: the wait, the poll and any IdP request in flight end at once, no further request is sent, and nothing is saved, even when the abort comes after approval. It rejects with the new exported `IdpLoginCancelled`, which is distinct from `IdpUnreachableError`. Cancelling revokes nothing at the IdP. Without a signal, sign-in behaves as before.
- @cotal-ai/core@0.94.3
  - @cotal-ai/lang@0.94.3
  - @cotal-ai/workspace@0.94.3

## 0.94.2

### Patch Changes

- 454cb0e: Include the human-only approval, review link and unchanged-request retry instructions inside the structured pending result as well as its text. Native clients that show the model only structured content must still receive the instructions to wait for the person and never approve or poll on their behalf. Issuance remains blocked by the authority until the person's recorded decision.
  
  Explain expiry without incorrectly claiming the person never approved: an approved request can also expire before its connection is issued. A fresh request still needs fresh approval.
  
  Exercise native connection, exact recovery, capability attenuation and completed workflows through an isolated approval authority and fixture-person decision, including pre-approval transcript exclusion. Register the live approval controls in the smoke gate.
- @cotal-ai/core@0.94.2
  - @cotal-ai/lang@0.94.2
  - @cotal-ai/workspace@0.94.2

## 0.94.1

### Patch Changes

- @cotal-ai/core@0.94.1
  - @cotal-ai/lang@0.94.1
  - @cotal-ai/workspace@0.94.1

## 0.94.0

### Minor Changes

- 1caaf63: Add explicit standalone-broker payload bootstrap for service caller policy. Hosts supply fresh VARZ-only SYS observer credentials through a broker-owner helper, and broker configuration accepts an explicit maxPayload without changing its default. Assertions bind actual broker configuration, stream limits and the genuine plane claim. Caller issuance rechecks live evidence, exact assertion and effective authority before release, refuses stale prior-plane appends, and drains owned observations before shutdown. Clusters, gateway and leaf configurations remain unsupported. No production configuration is changed automatically.
- 311a26e: The service endpoint host serves `caller-grant`, `caller-revoke`, `caller-policy-read` and `caller-policy-list` instead of answering `unsupported`. A grant needs an interactive owner who holds the approved instance and an interactive grantee with no parent. Its capabilities must be pinned to that instance with `instanceOnly`, carry no journal access and no `any` or `ledger` target, and sit within the approval's ceiling. It is recorded `active` with a host-derived id, source and parents. One instance indexes at most 256 grants. A revoke lands deny-new, then writes the grant's op-bound cutoff marker and a `notBefore` in epoch seconds from the marker's broker time. It answers `pending` and never `revoked`. Each operation record keeps the exact request and the grant's immutable fields, and a positive grant write is recorded before it is issued, so a replay never repeats a write whose outcome is unknown. Grants also need a payload precondition: every server's `max_payload` at least 2 MiB plus 1 KiB, an auth stream with no per-message limit, and an operator assertion recorded in the auth store. Stock records no assertion and its generated broker keeps the 1 MiB default, so a stock deployment answers `unsupported` to grants. A failed check or a revoke write that would not fit withdraws the assertion. The operation kind gains `grant`, operation views accept the caller target, and the result parser accepts the grant and caller-policy read and list results.
- a0db172: Ordinary and managed user-auth callers now receive exact-lifecycle endpoint caller rows from native caller policy. Controlled owner grants to managed actors capture their actual current parent lifecycle and covering immutable grants. The callout checks current approval, root, name, assignment and ancestor policy, uses core's native row builders, and rechecks authority after signing and native-key recording. Revocation denies new issuance without claiming terminal connection removal. Applications still need service-host approval and the asserted payload prerequisite. Native control endpoints retain their existing authority contracts.

### Patch Changes

- a7aa9e0: An approval's caller ceiling now admits only entries pinned to the approved instance (`instanceId` with `instanceOnly`), on a declared command, with exactly the target presence and mode that command admits. `any` and `ledger` entries are refused because no operator target policy is wired. Any other entry answers `bad-request` before the decision binds, and an empty ceiling stays valid. The service host operations that take an approval are new in this release, so no released deployment is affected. The internal caller-policy storage also treats a stored grant whose fields other than status match as already present, so a replay after deny-new adopts the row and never reactivates the grant, and it gains the step that records a revocation's cutoff marker and deadline once, refusing other values or another operation's intent.
- Updated dependencies [1caaf63]
  - @cotal-ai/core@0.94.0
  - @cotal-ai/workspace@0.94.0
  - @cotal-ai/lang@0.94.0

## 0.93.0

### Minor Changes

- 6703917: Connect personal native Claude conversations to signed-in meshes with separate identities, real lifecycle and own-event publication, durable request recovery, and exact-lifecycle retirement. Bind native wake readers to their conversation while retaining immediate idle and busy-boundary delivery. Capture lifecycle metadata through ordinary command hooks so the native connection does not depend on intercepting the built-in guard's protected events. Keep notification presentation off protected notes and skill output while retaining native sender attribution.

### Patch Changes

- babeb0c: A spawner whose grant covers its own event channel may now hand each child that child's own event channel, `events.<owner>.<child>`, and no other.
  
  The ledger's delegation rule checked a child's event channel against the spawner's post list like any other channel. A spawner that holds only its own event channel, such as a signed-in native conversation, could therefore never spawn on a mesh that requires events: the Manager adds each child's own event channel, and the ledger refused it. The spawner's own event channel is still checked against its parent up to the root, so a parent that may not post events still cannot pass them down, and a sibling's event channel is still refused.
- Updated dependencies [e27c44c]
- Updated dependencies [69b0538]
- Updated dependencies [6703917]
  - @cotal-ai/core@0.93.0
  - @cotal-ai/workspace@0.93.0
  - @cotal-ai/lang@0.93.0

## 0.92.2

### Patch Changes

- 736207e: `cotal spawn --foreground` on a remote user-auth mesh with no sign-in now exits 2 with `AUTH_REQUIRED`, before any request is sent. Before, it was reported as an unknown outcome (`OPERATION_UNKNOWN`, exit 3), which told a script the agent might have been provisioned. Any failure after the provisioning request, an endpoint 401 or 403 included, is still an unknown outcome.
- Updated dependencies [43a5715]
- Updated dependencies [736207e]
  - @cotal-ai/core@0.92.2
  - @cotal-ai/workspace@0.92.2
  - @cotal-ai/lang@0.92.2

## 0.92.1

### Patch Changes

- Updated dependencies [5a0b741]
  - @cotal-ai/core@0.92.1
  - @cotal-ai/workspace@0.92.1
  - @cotal-ai/lang@0.92.1

## 0.92.0

### Minor Changes

- 719ac35: Serve the public service endpoint authority route, `/service-endpoint-authority`, on both faces of a context opened with `serviceEndpoints` (still off by default, no CLI flag; without it the route answers 404). `GET` returns the receiver's account and space. `POST` takes one envelope whose IdP proof, under the pinned issuer and exact audience, derives the owner, who needs a current interactive cli or web row; the loopback capability is never read, and a service proof is refused. Register compiles the submitted closures against their content digests, admits ephemeral commands only and answers `approval-required`, or `pending` once approved; it never registers or issues a credential. Status reads the caller's own register operation. The full public idempotency key selects the engine binding, and the binding covers the public request digest, so a changed body is a conflict and another owner's equal request id is a separate request. The service endpoint host gains a create-only, operator-only `name-bind` written through the custody writer, and the host result parser gains its `bound` arm. A refused proof counts against the face's refusal budget.
- e242d82: Add the dormant service host operations behind the service custody writer: register admission, approve, refuse, revoke and the operation and proposal reads, over closed per-key records in the auth store. Each invocation writes only the keys its discovery located, and holds before any other write. Its effect connection has its own credential, which publishes only those keys and expires at the invocation's original deadline, rounded up to the whole second, with no renewal or reconnect. The index does not export them. An authority plane or hosted auth service opened with `serviceEndpoints` (off by default, no CLI flag) hosts them and gains an in-process `serviceEndpointHost` for decide, revoke and the two reads; register admission stays internal, so nothing in the product creates a proposal, and the embedder must authenticate the granter it passes. The host shares the plane's claim hold, account and actor ledger, refuses a restore or missing startup, reads through an ordinary renewing read-only discovery connection, trips on both plane fatal paths (also while the plane closes), and on close refuses every call from the moment close begins, waits for every call that entered and closes again every effect connection that did not close, failing with the claim still held while one remains, before the claim is released. The service host contract gains the typed results and closed parsers these operations return. Once an operation is bound, `pending`, `held` and `refused` results name it, revoke results report whether deny-new landed when they have evidence for it (another assignment's endpoint gate is `unknown` on every path that reads the gate), and completed results say whether they were applied now or returned from the record. Proposal and operation reads gain separate terminal views that carry no commands or cluster digests.
- 1db940e: Add authenticated cooperative workflow cancellation through the manager endpoint. The original caller can cancel under a live issued generation; signerless hosts also verify interactive owner or admin authority through the issuing host. Replies distinguish the durable revocation marker from an observed local drive outcome, preserve unknown write outcomes and retain the first marker. Read-only status inspection remains available after revocation without permitting new drive or checkpoint-answer authority. The run show view displays revocation separately from recorded state and returns a partial result with exit 4 when the marker cannot be read, in human and JSON output.

  Breaking: embedded RunHostDrive implementations must supply cancel(reason) separately from release(reason). Both language engines and the worker bridge propagate cooperative root cancellation. This does not preempt external tools, stop agent processes or prove resource cleanup. No new CLI or MCP convenience command is added.

- f276a46: Add distinct keyed workflow submission and caller-confined status contracts, immutable admission-store bindings, bounded original-callback admission attempts and pinned client helpers. Advance the manager cluster to revision 35 for the two new commands. Preserve legacy run-start behavior and retain incomplete submissions without later repair.
  Keyed requests carry a deadline of at most 30 seconds, measured on the receiving process's
  monotonic clock from the new `EpServeContext.receivedAtMonotonicMs`, with the caller's authority
  expiry checked on the wall clock. Launch capacity is reserved before the binding, an unfingerprintable keyed request no longer stops the issuer's observation reader, and
  the client helpers refuse a reply for other submission coordinates.
- b3441b1: Breaking: a service endpoint authority status query now names the operation it reads, `target: { kind: "operation", operation, requestId }` with `operation` one of `register`, `activate`, `renew`, `ready` or `revoke`, through the exported `ServiceStatusTarget` type. The old `{ kind: "operation", requestId }` no longer parses, so code that builds `ServiceAuthorityRequest` status queries or calls `parseServiceAuthorityRequest` on them must add the operation.

  The service endpoint authority route of a context opened with `serviceEndpoints` (still off by default, no CLI flag) now registers and serves an approved service. Once the owner's assignment is approved, the same register request publishes its contract artifacts and runs the native registration barrier, and answers `registered` with the witness and snapshot; a replay of a completed register answers from its registration stamp without another barrier. Activate (IdP or renewal proof) lands the activation fence and returns an access bearer of at most 60 s and a renewal proof of at most 24 h, never past the native root or approval; renew (renewal proof) returns fresh material; ready (access proof) records the service-reported status. Each of these requests first proves its caller, resolves the caller's own assignment and persists a nonsecret request intent before any effect, with at most 64 distinct requests per instance; a changed body under the same request id is a conflict. A register request id stays bound across both phases to the body and proposal it was admitted with, and material that cannot be minted before its expiry answers 503, so the replay mints it. Status reads the instance or any of these operations under a fixed precedence and answers 503 rather than guess. The context also composes the native service callout, so a current service's access bearer connects to the broker. Commands declaring a governed trait are refused as unsupported. Revoke, the Describe view, caller policy, terminal retirement and restore stay unsupported.

### Patch Changes

- 88cc5a1: Name the next step when an auth command has no space to act on or a grant cannot apply there.

  - On a static or open space, `cotal auth grants`, `grant` and `revoke` and their `cotal actor` spellings refuse with `UNSUPPORTED` and say that actor grants apply only to a space started with `cotal up --user-auth`. On any other space the refusal still points to the machine and root that hold its ledger, and a refused revoke says nothing was revoked instead of "no inert grant was written".
  - With no space to resolve, the auth grant commands and `cotal auth mint` refuse with a next step, such as `cotal up`. `cotal doctor auth` in a folder whose root holds no space adds a remedy to its partial result: run it in a space's root, which `cotal space` lists.
  - Bare `cotal auth` fills its Next lines with the `--space` you gave or the space it resolves, and points to `cotal space` when there is none, instead of printing an unfilled `--space <space>`.
  - The `cotal doctor` help line describes the report it prints, instead of promising it ends in `healthy` or a next command.

- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [1db940e]
- Updated dependencies [239d1c7]
- Updated dependencies [f276a46]
- Updated dependencies [c935e28]
- Updated dependencies [588a5a7]
- Updated dependencies [b3441b1]
- Updated dependencies [03d9e7b]
  - @cotal-ai/core@0.92.0
  - @cotal-ai/workspace@0.92.0
  - @cotal-ai/lang@0.92.0

## 0.91.0

### Minor Changes

- 5c85ef3: Add closed user-mode chat row, holder-index, quota and parent-pin foundations, and optional chat session methods to AuthProvider. Interactive and managed grants refuse aliases already present in the chat row space. Admission and public chat entry are not wired by this foundation.
- 5c85ef3: Apply the new terminal screens to status, help, settings, setup receipts and inventories. Add compact action guidance, command shorthands, named agent details and the live observer. Group guarded manager maintenance and channel metadata operations under their new command names.

  Validate the public recipient and agent-target arguments before installation or catalog preparation.

  Support explicit message file/stdin input, channel mentions and direct replies with non-echoing structured storage receipts. Show broker-derived channel membership without treating it as access or task progress.

  Consolidate workflow reads, file-based launches, offline language tools and own-seat turn handling under run/r with explicit source and outcome labels.

  Add account-provider selection, private device-approval guidance, structured sign-out receipts and a non-installing update availability report.

  Expose native managed-launch readiness and original request/goal attribution, verified self stop,
  hard despawn and manager supervision flags. Add non-echoing native terminal-input receipts,
  authorized endpoint contract/invocation reports, the full read-only watch view family, partial
  recorded team reads and account/actor authority reports. Keep unestablished live state explicit.

  Share protected owner-private local record access between endpoint references and service
  definitions. Add case-safe per-space service definition inventory, guided/file import, policy
  reports and guarded local removal, keeping existing process observations distinct from owned
  instances and serving readiness.

  Resolve saved endpoint targets through the canonical describe/invoke namespace. Pin the local
  reference revision through native calls, disclose the resolved target and preserve exact instance
  selection without broader-caller or class-queue fallback.

  Read authorized native endpoint registrations with explicit bounded-lag enumeration, leader-read
  coordinates and partial results for unreadable or omitted keys. Keep registration, reported status,
  process ownership and current serving responses distinct.

  Add the guarded history-clear screen with default-cancel scope review, explicit scripted confirmation,
  offline dry-run and per-stream native purge receipts. Preserve acknowledged partial work and unknown
  submissions without retrying destructive requests.

  Expose digest-verified action metadata to clients and add native endpoint action following with
  --wait. Retain original requests and accepted goal identity, use accepting-instance reconciliation
  and emit explicit bounded goal stream records without resubmitting an unknown action.

  Apply the shared report treatment to classified failures and expose safe original-request, accepted-
  goal and responder attribution without copying raw argument or native-detail objects into reports.

  Make spawn --file select a persona on its execution host, with the native shared manifest schema
  providing the team-deploy refusal. Add non-launching offline preview reports and a protected explicit
  foreground enrollment-file input without changing native launch fields or adding wire authority.

  Add a Linux process-service driver with machine/boot and process-creation ownership, exact
  instance selection, explicit multi-instance launch, bounded readiness/log reads and guarded
  stop/restart/removal. Distinguish owned process presence and HTTP reachability from endpoint
  serving, retain uncertain launch receipts and never fall back to PID-only or remote controls.

  Add ownership-aware completion installation, refresh and removal with finite JSON/plain receipts.
  Keep custom and modified shell material, preserve the stable offline dispatcher and refresh only
  existing recorded stubs through the current-generation updater without adding startup wiring.

  Add offline endpoint contract scaffolding and checking through the installed native cluster/schema
  compilers. Create files exclusively, derive digests from schemas and keep handler execution,
  serving authority and opaque attribute/event semantics separate from local validation.

  Expose native ephemeral endpoint casts with pre-publication journal refusal and non-execution
  receipts. Keep original request/binding attribution, broker denial and unknown outcomes distinct.

  Expose target-bound account signer export under auth signer with required protected output,
  inspected same-account replacement, public-only receipts and no operator-root or caller issuance.
  Share protected workstation file access across the credential, endpoint and service frontends.

  Add protected, explicitly unverified handle metadata inspection without signatures, redemption or
  caller issuance. Resolve literal nested help and scoped aliases through declared metadata while
  keeping help offline and provider imports behind validated execution.

  Move static credential minting into auth mint through a registered implementation action, with
  one shared flag grammar and public-only JSON/plain receipts. Keep source-root authority/profile
  checks, native provisioning and expiry metadata, use create-only default labels and explicitly
  report a reused nkey's new out-of-band lifecycle instead of claiming its old inbox was retained.
  Reject the top-level mint spelling before effects and keep explicit exports out of managed state.
  Name both roots when the selected root and current folder disagree about the signing authority.

  Expose one-shot native endpoint class scatter with frozen-set reconciliation, attributed member
  results and every native anomaly bucket. Keep pinned/targeted/journaled calls off this route,
  preserve classified mixed/unknown outcomes and retain useful result data in finite failure reports.

  Add exact-manager persona list/show/create with native ownership checks and bounded complete-file
  merging. Refuse unsupported metadata before submission, retain the actual responder/request and
  separate a confirmed save from a denied or unknown optional announcement without retrying it.

  Expose exact-target endpoint deregistration through the existing native guard as a registered
  operator action. Require a reviewed full class/instance, preserve TLS and selected static authority,
  refuse unsupported auth fallback, keep dry-run offline and report native deletion revisions or
  uncertainty without retry. Turn the old default-instance spelling into a pre-effect migration refusal.

  Add finite private-backup creation receipts after native cleanup, read-only manifest inspection
  and size/SHA-256 verification without staging or restore claims. Expose exact-attempt recovery
  and healthy fallback cleanup with default-cancel review, offline plans, revision rechecks and
  native owner/identity guards. Keep confirmed publication and incomplete cleanup distinct.

  Add public-only JSON/plain feedback receipts with bounded response metadata, explicit unknown
  submission outcomes and no redirect or retry. Accept protected key-file input, refuse raw keys on
  argv and keep submitted bodies, contact values, credentials and response text off diagnostic output.

  Move credential diagnosis and native static daemon repair onto shared JSON/plain reports. Add
  nonmutating observation intent at the existing local migration boundaries, retain acknowledged
  path moves/re-signs separately from adoption, keep prior broker refusals visible and avoid live
  agent or open-mode claims from absent/local credential files. Never expose secret fingerprints or
  raw credential/audit parser diagnostics in the new reports.

  Evolve workstation local-process providers with a versioned service ABI, closed bounded option
  schemas and package-bound cached declaration fingerprints. Validate definitions without provider
  imports, then route explicit adapter launches through the creation-pinned direct-process
  controller. Retain adapter provenance, exact native readiness coordinates and unknown hook
  outcomes. Check declared capabilities and keep service launch intents behind extension-removal
  guards without introducing wire grants, manager impact bypasses or implicit dependencies.

  Add declarative service presets with schema-derived parsing, scoped help/completion and guided
  creation. Validate declared protected path references without reading contents. Expose the native
  feedback-intake preset through the shared controller, using the guarded same-binary re-exec and
  existing intake implementation. Correlate post-listen startup with the exact child/launch,
  preserve TLS and private append-only storage, keep credentials on file references and refuse
  the former top-level intake launcher before effects. Separate controller-only providers from
  legacy PID inventory and retain startup/data receipts without claiming endpoint serving.

  Expose the independent delivery preset through its own registered local-process provider, using
  shared workspace custody metadata instead of an implementation import. Retain the native scoped
  store, SYS account scan, singleton lease and TLS checks, refuse legacy custody adoption and
  publish startup only after native readiness. Share private child-bound startup receipts and
  public-only target resolution between native adapters, while preserving the workstation path
  context without inheriting arbitrary credential or agent identity environment values.

  Expose caller-scoped manager stop-impact observations through the native status contract. Reuse
  its actual runtime seat policy, retain owner filtering and show pending lifecycle/retirement work
  without treating an observation as stop authority, a reservation or completed cleanup.

  Put manager gate repair and retained-seat maintenance on shared JSON/plain reports and default-
  cancel confirmations. Preserve the registered target/TLS policy, classify uncertain submitted
  effects without replay and separate native gate/custody receipts from serving or cleanup claims.

  Apply scoped grammar/help and shared account, inventory and native-request reports to Linear.
  Keep native MCP isError results distinct from unknown execution, bound human output without
  truncating JSON and preserve its existing serving/caller authority during the pending transitions.

  Give existing native Linear caller issuance a private create-only output preflight and shared
  receipts. Preserve original identity/lifecycle and uncertain provisioning/publication without
  replay, broader caller substitution, managed-launch claims or environment-export onboarding.

  Keep direct-service supervisor assignment distinct from unperformed OS discovery in instance
  and preview reports; a recorded none does not claim external supervision is absent.

  Prepare private, request/process-bound native stop handoffs and immutable phase observations.
  Keep cleanup unverified and existing reservations untouched; manager service control is not
  activated by these primitives alone.

  Expose the manager embedding's own registration/policy observation without exporting credentials,
  URLs or grants. Keep it distinct from fresh serving evidence and wire caller authorization.

  Provide a public-only native manager identity callback before endpoint construction and expose
  its actual per-process UID in status. This supplies launch-correlation data without treating
  identity metadata as serving readiness, ownership authority or a generic caller grant.

  Prepare private native identity bindings before endpoint construction. Preserve dotted endpoint
  class names under the native validator, keep epochs out of pre-serving identity data and require
  a separate attributed response before any serving or process-control inference.

  Add the native manager service preset with pre-endpoint identity binding, post-start signal-ready
  receipt and invoking-caller readiness/impact observations. Show the full native seat consequences
  before default-cancel confirmation and bind the unchanged scope to the live native reservation.
  Require immutable accepted/returned evidence plus original process exit before a stopped record;
  retain unknown requests without force kill or restart, and leave cleanup unverified. Keep generic
  and legacy signal paths from bypassing this boundary. The child never publishes its console URL.
  Foreground, OS-supervised and non-Linux manager service operation remain unsupported.

  Add the prepared native auth-service preset with shared daemon inputs, exclusive real-child PID
  custody and a private post-initialization startup receipt. Keep discovery capability and key
  material native and private. Refuse existing custody, remote brokers and TLS-required targets
  instead of reclaiming a daemon, weakening transport or generating new issuer material. Keep
  foreground/OS-service operation unsupported.

  Add the Linear service preset over the existing account, native static registration and renewal
  implementation. Bind its explicit root/registered transport and publish a private handler-
  initialization phase only after shutdown handlers exist. Keep process/initialization evidence
  separate from broker flush, fresh endpoint response and native deregistration completion. Refuse
  unsupported issuer/foreground/OS-service modes without substituting authority.

  Show checked installed preset metadata and declared readiness/foreground/instance/stop capabilities
  in service inventory. Keep unavailable or mismatched metadata partial with explicit warnings;
  metadata validation is not application readiness or OS-install support.

  Prepare full-instance/definition/host-bound supervisor receipts and non-echoing recorded-unit
  file observations. Keep loaded OS state/autostart unchecked, preserve missing/modified receipts,
  and refuse direct process controls or removal beside a recorded supervisor. OS installation and
  native unit control remain unimplemented; no unit is created or enabled by these readers.

  Claim the managed manager child's real native PID custody exclusively before endpoint startup,
  without adopting a contender or treating a starting record as readiness. Settle the same process
  and retain owner-bound release after native start; keep legacy entry behavior separate.

  Add bounded same-host status reads for unchanged recorded systemd user units. Report physical
  fragment, native states, invocation and exact process/launcher attribution without unit or
  environment bodies; keep missing/ambiguous/drop-in observations partial. Status does not reload,
  start/stop a unit, infer endpoint readiness or prove effective autostart.

  Prepare a built-in direct-process unit boot entry with complete controller/definition/instance
  validation before extension overlays, repair or package materialization. Require the recorded
  native invocation before same-PID process replacement, refuse managed-spawn handoffs and retain
  unknown starting evidence without retry. This does not install units or prove execution/readiness.

  Declare auth and Linear foreground service lifetime through the shared owned-child controller
  and native shutdown handlers. Print lifetime/output policy before launch, retain manager's native
  impact requirement, and prevent native service child boot from repairing connector packages.
  Process exit still does not prove endpoint, descendant, registration or authority cleanup.

  Route recorded systemd service logs through bounded native journal reads/following pinned to the
  original unit invocation, boot and UID. Preserve native cursors/timestamps and binary JSON, report
  record/query/diagnostic gaps, close only the reader on interruption, and refuse missing invocation
  evidence without substituting a direct-child file. Journal retention and cleanup stay unestablished.

  Expose the service install/uninstall paths with the same exact definition/instance
  selection and a typed unsupported boundary where native OS control is missing. Never route them
  through the old manager-only installer, allocate a stopped record or change autostart on refusal.

  Expose auth redeem with closed per-mode input and the selected native auth target. Refuse
  unsupported conferring-handle redemption before reading the file or spending authority, rather
  than substituting agent enrollment, session redemption or unverified artifact parsing.

  Move the dashboard package from its public command to an owned service preset with explicit
  protected static credentials and read-only intent. Preserve native HTTP/cookie/origin behavior,
  registered TLS, exclusive PID custody and private full-launch bootstrap records; publish only
  process initialization and non-secret reference paths. Refuse unsupported user-auth/open/OS
  routes without operator identity or mutation-transport fallback. Hide obsolete cached web commands
  and refuse them with an explicit matching-update remedy before loading code or repairing installs.
  Keep legacy process observations separate and migrate setup, tool hints and dashboard guides.

  Add auth mint --endpoint with closed channels/expiry/private-output inputs and the shared static
  signing-authority checks. Resolve a live digest-verified untargeted synchronous ephemeral surface,
  then use the native agent provisioner for its exact additional command rows and lifecycle footprint.
  Refuse targeted/journaled/action scopes without omitting rows. Publish a create-only non-secret
  issuance intent before native footprint work, block blind replay, preserve private output checks
  and report temporary provisioner close separately. Do not add spawn/run/admin authority, user-auth
  issuance, arbitrary raw-file caller derivation, managed launch or environment-export onboarding.

  Expose exact auth retire grammar with a typed unsupported boundary until a caller-owned native
  serve-gate retirement instrument exists; never borrow manager identity or use host loopback doors
  as a substitute. Prepend native journal reader output-close handling before the binary's global
  EPIPE exit; final stream output and reader cleanup remain observations, not assumptions.

  Show endpoint caller scope in the shared receipt: actual caller/lifecycle, described owner and
  responder, native expiry, explicit channels and bounded command rows with a JSON-preserving
  omission count. Label the local issuance request separately from native provisioning evidence.

  Consume paired native standalone endpoint caller files through registered static targets and saved
  references. Verify signatures against current validated issuer pins, matching user keys/time windows,
  native permission projections and principal tags before broker admission. Retain TLS and private
  snapshots; refuse arbitrary/profile/versioned/targeted/instance/scatter/admin/action authority without
  operator fallback, binding repair or unknown-effect replay. Show public caller binding and described
  file-scope limits in shared reports. Share the local intent contract with issuance and validate
  explicit dashboard credentials against the selected issuer before PID custody or initialization.

  Declare the endpoint watch/session/work and invocation handle paths with closed mode
  inputs and typed unsupported boundaries while native declaration/auth-slot adapters are absent.
  Refuse before broker/file access or subscription, cursor, session, lease, commit or redemption;
  never infer a generic subject, remote execution, verified attenuation or broader caller authority.

  Route one named down target through the existing owned-service stop controller and retain its
  native identity, confirmation, reservation and manager-impact policy. Keep down-labelled finite
  receipts, full-instance selection, offline preview and saved-definition completion. Refuse
  multi-service sets before effects until whole-set preflight exists, reject named agent-reap flags
  with the explicit manager-service remedy, and never fall back to a legacy component PID. Reject
  new receipt/acknowledgement flags on the bare-stack/manifest paths.

  Expose the existing direct endpoint/workflow stream definitions through one pure native config
  factory consumed by bootstrap. Retain creation order, options, retention-floor checks, independent
  ownership census and existing contract/authority hardening; do not add schema mutations or schema
  apply.

  Add a pure conservative diff for that native stream subset. Preserve not-observed, denied,
  not-found-without-authoritative-absence and target-mismatch states; compare only explicit fields,
  retain uninspected defaults and never emit creation/migration actions or enable apply. Add no
  full-space schema observation, authority policy or privileged reconciliation.

  Share native message/registry, contract, authority/session, issued/admission, membership and artifact
  creation inputs with a read-only resource catalog, retaining the existing TTL source, native guards
  and independent inventories. Keep SDK defaults, complete canonical policy, seeds/default delivery
  and reconciliation authority unestablished.

  Add a narrowed native stream-info facade and internal resource observer with structured SDK
  error classification, no message matching, credential substitution or authoritative absence.
  Share declared-field comparison with the endpoint subset; keep native KV/object verification
  required, expose uninspected fields and always disable apply.

  Share native registry seed ordering and profile-default patches with explicit no-write initialization
  definitions. Preserve seed-before-profile precedence and existing explicit delivery classes. Keep
  validation, strict revision observations and guarded application separate; do not infer a profile,
  expose patch bodies in diagnostics or claim legacy seeding gained revision safety.

  Share pure native contract, authority/session, issued/admission and artifact config checks between
  existing creators and schema comparison. Retain the guarded shadow/legacy-cap migrations outside
  readers, never run TTL write canaries during diffing, suppress raw native failure text and distinguish
  uncompared fields, unconfirmed checks and invariant matches from complete canonicality or authority.

  Add bounded read-only initialization observation over an existing selected registry handle. Validate
  native profile/patch inputs before key reads; retain revisions and tombstones and keep missing,
  denied, unavailable, malformed, mismatched and unvisited rows distinct. Preserve private values,
  explicit deadline/non-cancellation and incomplete field-policy labels. No bucket open/create,
  credential fallback, revision-guarded write plan or apply authority is introduced.

  Prepare a read-only existing-static schema inspection adapter with upfront native input validation,
  strict registered root/server/TLS selection, validated current full trust and one native temporary
  provisioner identity. Keep native mode/floor and registry read failures, private observations and
  local reader closure explicit. Do not expose mutation ports, substitute other authority, promote
  reported server metadata to account proof or connect an incomplete apply/public command path.

  Share the existing pure primary/Limits/no-global-eviction authority-store check through core for
  schema inspection and native lifecycle binding. Preserve the auth module's sibling import surface,
  existing checks and error class/text. Move no lifecycle/gate operation, connection, grant or repair
  into core, and keep complete field policy and apply authority separate.

  Attribute the first failed native primary/no-eviction invariant to structured field names from the
  same ordered check. Keep native diagnostic text private to its existing bind error, preserve its
  class/message and avoid parsing or echoing exception strings in schema reports. Field attribution
  is not full canonical policy, current binding, write authority or a completed migration.

  Prepare explicit registered open-mode schema inspection alongside static mode. Select the mode
  before connection, preserve registered TLS, load/mint no open-mode signer or identity and require
  the reported broker authentication mode to match. Keep user-auth unsupported, never retry an auth
  refusal anonymously, and retain private reads and disabled apply without public command wiring.

  Compare extra observed direct-stream fields with the existing first-party baseline, without
  normalizing absent settings from desired values or copying private SDK defaults. Classify
  nondefault undeclared/unmodeled settings as blocked and expose field names without their values.
  Reuse reserved NATS metadata policy; do not add KV/object expansion, full policy or apply.

  Prepare a public-only schema inspection projection and shared terminal view without connecting an
  incomplete public/apply path. Show target/profile, non-atomic resource/key observations, revisions
  and safe policy-field attribution. Omit raw configs, registry/patch contents, unknown field names
  and native diagnostics; retain unproven absence, incomplete policy and disabled apply labels.

  Add one bounded native NATS current-connection identity query and the temporary provisioner's
  self-only `$SYS.REQ.USER.INFO` publish grant, documented in the ownership matrix/profile summary.
  Require matching public user/account/server before static schema reads without system credentials,
  arbitrary-user queries or authority fallback. Ignore response permissions/expiry as ceiling or
  lifecycle evidence and keep apply/absence authority disabled; explicit open does not invent an
  identity. This is prepared source, not a native conformance or deployment claim.

  Compare native store subjects and explicit public KV/object creation options with their documented
  wire fields, including TTL/marker units, storage, history, limits and hardening. Do not fill SDK
  defaults or invoke constructors. Block unexpanded options, expose their count rather than values
  and keep full field/runtime/revision/apply policy separate.

  Compare observed existing registry rows using native seed-before-profile precedence, a closed
  known-field policy and private revision-pinned candidates. Preserve explicit delivery choices,
  block unknown fields and unreadable/deleted/missing rows, and expose only comparison states,
  changed field names and observed revisions. Do not turn a candidate into write authority or
  change legacy seeding; add no guarded application or public stack/update path.

  Bound the resource observer by one shared deadline, preserve unvisited rows and surface the
  budget separately from policy comparison. Deadline expiry is not request cancellation or
  authoritative absence; the caller still owns connection closure.

  Extend observed-extra-field policy to native KV/object backing streams using shared first-party
  baselines and scalar public KV input defaults, not private builders or missing-field filling.
  Retain native artifact direct-read tolerance and valid smaller TTL duplicate windows. Unknown
  or nondefault fields remain blocked, and runtime/full-schema/apply authority stay separate.

  Name only the existing TTL-enforcement, stock legacy artifact-cap and contract-shadow guard
  families in reconciliation reports. Share native constants/hardening fields, block other drift
  and unknown settings, and keep guard-required metadata separate from an accepted migration.
  Inspection runs no canary, state guard, creator, update or readback.

  Route multi-name down through whole-set owned-service selection, process-role preflight, stable
  definition reservations, explicit default-cancel confirmation and complete native-impact recheck
  before the first stop. Keep per-effect native guards, input-order execution and one attributed
  receipt. Stop on failure, retain unattempted members and never claim atomic rollback or cleanup.
  Dry-run imports no provider and reserves/stops nothing; duplicate names and multi-name instance
  selectors refuse. Bare-stack and manifest migration remain separate.

  Include selected-space owned service definitions/instances on the shared status screen and JSON
  result. Keep legacy pidfile rows separately labeled. Show full identities, process observations,
  historical readiness and supervisor-record evidence without endpoint or OS-state promotion;
  unavailable record families make the report partial rather than empty. Read no provider code
  and control no service. Recheck each held definition again immediately before its set-stop effect.

  Keep whole-set reservation/preflight and release errors in the attributed down receipt. Attempt
  all acquired-hold releases without claiming verified lock cleanup or erasing completed stops.
  Owned-service status warnings retain classified cause codes without native diagnostic bodies.

  Share desired native resource creation configurations across the first-party stream baseline,
  public scalar KV defaults, explicit options and hardening. Reject unexpanded inputs and include
  hardening at creation rather than adopting and updating an existing bucket. Keep creation input
  construction separate from mutation authority, existing-store repair and broker-store custody.

  Make up background by default with an explicit --foreground mode and --detach as the accepted
  background spelling. Reject conflicting intent before seed/effects, preserve each recovery
  request's recorded mode, and document the supervising-unit/container migration. This retains
  the native launch path.

  Extend the background-up systemd advisory to the exact native invocation/main PID, naming the
  unit and --foreground remedy without mistaking inherited terminal metadata for main-process
  ownership. Preserve inherited recovery-lock release when new mode validation refuses early.

  Connect setup's explicit start/detach flow after saved preparation. Validate script detachment
  before effects, keep configure-only and default-cancel Start decisions separate, and retain one
  finite setup envelope around the shared native managed-join observer. Local startup uses the
  prepared root and original CLI, pins the follow-on request to its recorded manager and never
  promotes command exit into readiness. Preserve safe failure/request/coordinator coordinates,
  saved preparation and unknown outcomes without retrying, rolling back or replacing a manager.
  Allow self-hosted setup startup to select one manager with --on before preparation writes;
  retain that request in receipts and next-step hints. Local setup retains its own manager
  pin and refuses an external selection.

  Show the resolved mesh in shared rich/plain report headers, including ps and failures,
  without re-resolving selection or changing JSON envelopes. Keep mesh context on live
  watch and history rows and membership snapshots.

  Route named Linux reset space through reviewed native local identity cleanup with
  provider-declared key inventory, full local trust validation, unchanged filesystem scope,
  stopped-custody checks and default-cancel confirmation. Restrict secret and raw deletions
  to the reviewed remaining tree, retain returned per-path receipts on partial/unknown outcomes,
  and remove only the unchanged eligible local registration after checking cleanup. Preserve
  personas, service definitions, packages, account logins and remote data; refuse unsupported
  provider, shared-root, foreign-material, TLS-first, remote and non-Linux targets.

  Add bounded all-new agent and mixed channel/agent team deployment on static/open
  meshes through an attributed, exact-manager native launch path. Persist one full intent
  before effects, create new live channel cards through a separate scoped create-only
  writer, then launch agents through the pinned manager. Sync each channel submission
  and returned revision, each original launch request, each accepted allocation before
  goal following, and each identity-matched joined result before continuing. Match both
  step families before saving the full receipt. Retain unknown phases and partial channel
  creates, allocations and joins without replay or rollback; expose them through team
  show/inventory and keep them behind down/reset custody guards. Refuse user-auth inline
  launch, reapply and unsupported manager/runtime selection rather than reusing the
  unsafe legacy writer.

  Extend the native manager slots read with an explicit bounded name query and optional
  retired rows at cluster revision 30. Preserve default nonretired listing, exact manager
  ownership and ordered slot/head observations so teardown can distinguish native terminal
  and cleanup facts from a stop acknowledgement or a missing live-map row.

  Route static agent-only team removal through the original manager and exact recorded
  incarnations, with native impact preview, default-cancel confirmation, root maintenance
  locking, synced original stop markers and matched retired slot/head plus cleanup receipts.
  Retain partial and unknown per-agent outcomes without replay. Keep original creation and
  removal history, and release only a fully receipt-matched deployment's known additive
  blocker in boot/down/reset/deploy guards. Mixed/channel, open/user-auth and legacy removal
  remain unsupported. Show accepted allocations without joined receipts in human deploy
  output as well as structured output.

  Add explicit static-space online handle signature inspection over native leader-served signer
  and issuer-namespaced revocation records. Reuse one protected file snapshot for verification
  and metadata; check raw signatures, issuer scope, parent links and containment without claiming
  presenter binding, holder currency or use authorization. Require current spec/status pairs and
  explicitly unrevoked sturdy handles, preserve offline unverified output by default, and never
  redeem a handle or persist/print the ephemeral reader credential. Refuse unsupported open/user
  authority instead of substituting a signer; report reader-close uncertainty separately.

  Add the independent executable-endpoint service preset for selected Linux static-auth roots.
  Compile and pin local contracts without handler execution, publish native contract artifacts,
  and register through scoped native serve issuance. Run bounded no-shell JSON handlers with a
  separate fixed argv and empty environment, retaining native schema validation, deadlines,
  process/pipe cleanup uncertainty and no effect replay. Distinguish initialized process evidence
  from current endpoint health, renew through the original issuer, pin native deregistration to
  the original revision, and block reuse of unsettled full local service instances.

  Correct reproduced source-build blockers in native registry-reader construction, protected
  record imports, scoped help validation, optional observations and typed terminal reports.
  Bind initialization reads through the public native KV API rather than private handle fields.

  Avoid creating a control directory or catalog lock for a no-account observation, while keeping
  malformed cache refusals and serialized refresh/application for existing signed-in accounts.

  Create a missing extension config root privately before its first lock so a group-writable
  umask does not make Cotal's own directory block completion installation. Keep existing
  permissions and the completion writer's protected-ancestor refusal unchanged.

  Classify local catalog-preparation cache and missing-login failures as pre-effect refusals,
  not unknown remote operations. Keep cache paths and recovery guidance without parser excerpts
  or cached values, and preserve existing-account refresh/application serialization.

  Point unknown-space refusals at the canonical space inventory instead of a removed command,
  and describe missing registration without claiming that its broker is down.

- 5c85ef3: Deprecate the daemon entries `supervise`, `deliver`, `auth-service` and `feedback-intake`. Each keeps its existing flags for units, scripts and containers written for earlier releases, help and completion no longer list them, and every run prints one stderr line naming its service preset (`manager`, `delivery`, `auth-service`, `feedback-intake`) and the release that removes it, `1.0.0` for all four. `deliver pending` warns the same way and names `cotal pending <agent>`. Stdout, behavior and exit codes are unchanged. The top-level `feedback-intake` entry runs again with its existing flags instead of refusing. `up` now starts its manager, delivery daemon and auth service through hidden twins of `supervise`, `deliver` and `auth-service` with the same flags and runner and no warning, so only a unit, script or container someone can change prints it. The process checks that recognise a running manager or delivery daemon accept the twins' command lines too.

  Background `cotal up` that is the main process of a systemd unit now names that unit and the `--foreground` remedy on every route it takes, including the controller-owned stack and a refresh of a running stack. It still changes no mode and no unit. A foreground run, a dry run and `up -f` print nothing.

  The `solo` container in `deploy/` runs `spawn scout --foreground`. `docs/UPGRADING.md` gains the persisted-caller section: the command mapping, the deprecated entries and their removal release, the literal `up --foreground` replacement for systemd and launchd callers, the owned-unit and downgrade notes, and the container change.

- 5c85ef3: `cotal ps`, `cotal models` and `cotal runtimes` write one structured document with `--json` and a plain report with `--plain`, and exit by the structured outcome table. A read that could not read part of what it was asked for, such as a manager that did not answer a census, is `partial` and exits 4, with a warning naming each part it could not read. A mesh a structured command cannot resolve or reach is refused before any request with a stable code (`TARGET_NOT_FOUND`, `TARGET_UNAVAILABLE`, `AUTH_REQUIRED`, `PERMISSION_DENIED`, `DEPENDENCY_UNAVAILABLE` and others) and exits 2, and under `--json` that refusal is one envelope. The user-auth provider names why it could not issue credentials (signed out, service unavailable, refused), so that refusal carries the right code. `cotal version --json` with an unreadable extensions manifest is now `partial` and exits 4. A connector's `listModels` can return `unavailable` with a reason when its install has no catalog to list; the manager then reports it `supported: false` instead of a failed read, and OpenCode 2.x does so instead of failing `cotal models`. An installed connector the manager cannot load makes `cotal models` partial with its load error, and a home folder reached through a symlink is no longer read as a project with a stopped mesh.

  Breaking: `cotal ps --json` writes one envelope whose `result.items` are the manager rows, instead of one row per line. An incomplete manager census exits 4 instead of 1, and a mesh `ps` or `models` cannot reach exits 2 instead of 1. The human reports of `ps`, `models` and `runtimes` are tables, and `ps --wide` prints one record per seat. See the upgrade notes.

- 5c85ef3: Add a read-only auth-provider server preflight and require it before a controller user-auth stack writes state. Validate the first IdP requirement, existing pin and first-enable JWKS through the native provider, without provisioning, pinning or granting authority. Refuse missing or unreachable IdPs with a typed cause and remedy before maintenance or trust creation, and repeat authoritative checks during preparation.
- 5c85ef3: Wire user-mode chat sessions end to end below the command surface. The auth service admits a session per holder hash under the person's own `cli` grant, serves `/chat-session/open`, `/chat-session/bearer` and `/chat-session/retire`, re-checks the session, holder index and pinned grant before and after signing each bearer of at most 900 s, mints the plain agent leaf for a chat principal at connect, and sweeps, retires and compacts sessions. The auth provider implements the three optional chat methods and keeps each session on the route its open resolved; an open may name the IdP and exchange position the caller resolved, and the provider refuses any other. The CLI gains an internal user-mode session factory over a real endpoint.
- a263632: Add the `dm-reader` exchange view and the purpose-bound IdP proof it rides. An embedding can now read one user's own DMs with a credential that holds only that user's DM durable. The callout mints consumer info, next message and ack on the user's own `dm_` durable plus its connection inbox, and nothing else; core gains the matching `dm-reader` profile. The view is loopback-only and needs no ledger scope. It is exchanged only for a proof on the new `dmReaderAudience` IdP pin field, which must differ from `audience`, carrying `purpose: "dm-reader"` and the requested actor, the actor's current lifecycle and this space. The bearer and its broker connection expire no later than the proof.

  Breaking for embedders that put a `purpose` claim on ordinary IdP tokens: the ordinary verifier now refuses any token carrying `purpose`, at every door that takes a human proof.

- a9a78ec: Add a typed trusted-host `interactiveManagerSelection: "local-primary"` runtime option to `runAuthService` and `openAuthAuthorityPlane`. It selects the genuine local Manager up front for unpinned human Manager control and refuses an unavailable local Manager without remote substitution. Explicit selectors, managed and issued instance bindings, command scopes and the absent-option default stay unchanged. The policy affects all interactive Manager control, not only ps; it adds no CLI flag or automatic up/recovery wiring.
- 5c85ef3: Record managed-grant custody and serialize ledger reads, decisions and writes in one synchronous transaction. Bind conditional revocation to the lifecycle and custodian, preserve legacy row reads without adopting them, and define the lease-first optional retirement-only composition. Full recovery authority is not enabled.

### Patch Changes

- 5c85ef3: Report `cotal actor grant` and `cotal actor revoke` honestly when the actor row changes or disappears while the predecessor's lifecycle retires. When the auth service reports that the command retired the lifecycle, the command now ends `partial` (exit 4) with the retired lifecycle under `changed` and a remedy to re-read `cotal actor list`, instead of `unknown` (exit 3). When the service reports that the lifecycle never started or was already retired, or the row has no lifecycle, the command retired nothing, so the same race refuses with `CONFLICT`, as does a first grant that finds another grant landed while it waited for the ledger lock. A retirement answer without a readable result now ends `unknown` before anything is written, instead of letting the grant or revoke continue.
- 5c85ef3: Make the auth commands agree with each other and classify their refusals.

  - `cotal actor list`, `grant` and `revoke` now resolve their space and root as `cotal auth grants`, `grant` and `revoke` do. With no space to resolve they refuse with `TARGET_NOT_FOUND` instead of assuming `main`, and on a root without the space's user-auth ledger `actor list` refuses with `UNSUPPORTED` instead of reporting no rows.
  - Grant usage is checked before any space or authority is read, under both spellings. A grant or revoke missing `--sub` or `--owner`, or a grant missing an ACL flag without `--full`, refuses with `USAGE_INVALID` (exit 1) and names every missing input in one refusal, where `actor grant` used to end with exit 5 and `auth grant` named one input per run. `actor` also refuses a flag that does not belong to its verb, as `auth` does.
  - `cotal login` against a provider that cannot be reached or stops answering refuses with `DEPENDENCY_UNAVAILABLE` (exit 2) and a `--idp` remedy, instead of printing the raw transport error with exit 1. No session is cached.
  - `cotal doctor auth` reports every credential with no expiry claim as a finding, including an agent credential that `cotal auth mint` wrote without `--expires-in` or `--expires-at`, so that root no longer reads as having no findings. The mint default is unchanged.

- 19ce005: Refuse `cotal actor grant` and `cotal actor revoke` plainly when the predecessor's lifecycle retirement did not run. When the auth service is not running, refuses the connection, or answers that the retirement did not run, the command now refuses (exit 2) with `DEPENDENCY_UNAVAILABLE`, `PERMISSION_DENIED`, `CONFLICT` or `UNSUPPORTED`, says the actor row was not changed, and names the recovery, usually `cotal up`. It used to report every such failure as `unknown` (exit 3). The auth service's `/interactive-lifecycle/retire` door now answers every refusal it makes before the retirement barrier, its token checks and authority head read included, with `outcome: "not-executed"`. A retirement request that may have reached the barrier, such as a timeout or an error answered without that outcome, stays `unknown`, now with its own reason.
- 5c85ef3: Refuse an interactive grant that found no row when another grant for the same actor lands while it waits for the ledger lock, instead of overwriting it.
- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.
- 5d5a2ab: Make usage errors and prompts behave as documented. Every CLI question, including the typed-name confirmation of `space delete`, the `--plain` removal questions of `channel remove` and `persona remove`, and the `manager` and `login` questions, now treats Ctrl-D on an empty line or a closed input as the cancel Ctrl-C gives, instead of hanging or exiting 13 with Node's unsettled-await warning. `up` refuses an invalid `--max-sessions`, `--max-file-store` or `--restore-only` value, and a restore flag combination it cannot run, as a usage error before anything runs instead of an unconfirmed outcome. `--json`, `-j` and `--plain` may come before the command word, and a leading `--` ends the leading flags. A command that takes its words raw refuses them there. A usage refusal from a command's own checks, from `clean` and from `help` with an unknown subcommand prints the error, its remedy and the command's help, like the parser's own usage errors. `space delete` names a prepared space that is not running and how to start or forget it, its dry run exits 0 when it reads its whole scope, `space forget` no longer calls a stopped space never started, and the `-y` help reads correctly for delete.
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [d079080]
- Updated dependencies [5c85ef3]
- Updated dependencies [3deea9d]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [0e40d19]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5d5a2ab]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [ef78ab0]
- Updated dependencies [a263632]
- Updated dependencies [5c85ef3]
- Updated dependencies [28ae779]
- Updated dependencies [bb14d28]
- Updated dependencies [15c96da]
- Updated dependencies [964aaea]
- Updated dependencies [c550cf3]
- Updated dependencies [1eacf50]
- Updated dependencies [5c85ef3]
  - @cotal-ai/core@0.91.0
  - @cotal-ai/workspace@0.91.0
  - @cotal-ai/lang@0.91.0

## 0.90.1

### Patch Changes

- 2087c68: Stop counting unpinned manager-caller selection refusals against the public face's refused-exchange budget. When an owner has several live remote managers, or none, the exchange is refused only after its credential verified, so it is not probing. A session that no manager launched carries no manager pin and polls turn-pending this way every 15 seconds, so a host with eight or more such sessions used to keep its shared bucket full, and every other refusal from that host answered 429 instead of its reason. These refusals now always carry their own reason and leave the budget untouched.
  - @cotal-ai/core@0.90.1
  - @cotal-ai/workspace@0.90.1
  - @cotal-ai/lang@0.90.1

## 0.90.0

### Minor Changes

- 88ab21e: Refuse ordinary lifecycle mutation and connect paths for immutable service UID custody, including stamped-root retries and activation recovery. Preserve ordinary reservation records and keep service issuance, cancellation and retirement unavailable until their separate authority prerequisites are implemented.
- 7b94728: Add host-only fresh revocation custody and sealed finite leader snapshots for private tool-result prerequisites. Existing stores and lost custody refuse. Runtime clock qualification remains explicitly unavailable, so this does not enable result serving or material issuance.
- b928aaa: Add immutable local scoped-Describe receive context and complete-envelope fingerprints, plus an explicit bounded read-only service Describe client contract. Define closed service-authority contracts, provider HTTP client hooks, host control types, registration-bound access and renewal primitives, native service gate approval guards and credential-root access checks, native caller-policy storage, create-only application-service name bindings and caller-capability policy checks. Add focused transport and structural checks and document the read-only serving-grant reader. Native service registration remains unavailable until host lifecycle support is implemented.

  Keep create-only native authority writes closed over deleted key history, including concurrent caller-policy creation and pending service gates.

  Bind service serving-issuance evidence to broker connection coordinates and verify it after the native gate CAS.

  Add a host-only service-callout mint seam with principal attribution, a separate client inbox nonce and an original fixed expiry.

  Bind native service issuance receipts to the registered witness and epcred connection, and retain expired evidence until qualified retirement.

  Compose an optional sealed native service callout with current root authorization, registered serving grants, connection-bound receipts and fixed-expiry encrypted responses. Production registration and lifecycle wiring remain unavailable.

### Patch Changes

- a793730: Add a package-internal dormant writer for native service custody bootstrap and endpoint-first cancellation. Nothing in the product calls it and it is not exported. It shares closed record shapes with the unchanged active-root reader, acts only under a genuine plane-claim hold re-read before and after each write, and bounds every request by the caller's original deadline. Bootstrap requests after the plan step are also bounded by the root plan's expiry, while cancellation keeps only its own deadline. Bootstrap holds instead of reporting an active root whose expiry its final check observes. It grants no approval, serving, terminal retirement, alias release or rotation.
- 7657577: Refuse a native service endpoint gate as a session serving gate. The auth session redemption hooks now reject a service-family gate before they return a serving pin or stage any caller or serving ledger row, including a restage whose saved pin was taken while the gate was ordinary.
- Updated dependencies [88ab21e]
- Updated dependencies [b928aaa]
  - @cotal-ai/core@0.90.0
  - @cotal-ai/workspace@0.90.0
  - @cotal-ai/lang@0.90.0

## 0.89.0

### Minor Changes

- dc458a4: Add a host-only, short-lived account census credential and a bounded pinned-server connection reader. The credential grants only one account's CONNZ request and account-qualified replies. Incomplete observations remain unknown; the reader does not grant eviction or prove terminal retirement.

### Patch Changes

- 15bc2d7: Bound an exchanged bearer by its IdP proof's expiry at signing time. The exchange now carries the proof's absolute `exp`, and a `session-caller` session's `exp`, through the credential hook to the issuer, which signs the earlier of `now + ttl` and that ceiling and refuses once it has passed. A slow `mintConnectCredential` hook could previously push the bearer, and the NATS user JWT the callout mints from it, past the proof's expiry, or mint a bearer after the proof had expired.
- Updated dependencies [dc458a4]
- Updated dependencies [bab4ca8]
- Updated dependencies [2905ae9]
  - @cotal-ai/core@0.89.0
  - @cotal-ai/workspace@0.89.0
  - @cotal-ai/lang@0.89.0

## 0.88.0

### Minor Changes

- f2d461b: Add opt-in host-custodied tool-result consent signing and a closed capability-gated admission door. Verify fresh same-owner password proof and current holder and target lifecycles, then record each signed consent id create-only before release. Unknown persistence outcomes return no consent and never retry automatically. Only the auth mint writer receives consent persistence authority. Private result serving remains unavailable.

### Patch Changes

- Updated dependencies [fc923a5]
- Updated dependencies [cb09213]
- Updated dependencies [a3ae00f]
  - @cotal-ai/workspace@0.88.0
  - @cotal-ai/core@0.88.0
  - @cotal-ai/lang@0.88.0

## 0.87.0

### Minor Changes

- c06cf5b: History reads on observer and admin credentials no longer leave consumers behind. `channelHistory`, `multiChannelHistory` and `dmHistory` used to read through nats.js ordered consumers that these profiles could not delete, so each read left two or three consumers for five minutes. A dashboard polling history filled the stream's consumer limit, and every later read failed with "maximum consumers limit reached". The reads now use the connection's own reader names, `hist_<readerId>_<n>` with `n` in `0..7`, and delete each reader when its step ends. A static credential's `readerId` is its nkey. Under the auth callout it is the server's id and the client id the server assigned the connection, so a client cannot claim another connection's readers by choosing its inbox nonce. A connection runs at most eight history reads at once per stream, and a read past that waits for a free name. A consumer found under one of the names is never deleted, and a create that returns an existing consumer is never read through; the read moves to a free name.

  The observer profile gains `$JS.API.CONSUMER.DELETE.<CHAT>.hist_<readerId>_<n>` for those eight names, and admin also gains them on `<DM>`. Each row names one consumer of this connection and no other. Breaking: a static observer or admin credential minted before this release has no such row, and a current client's history read on it fails and says to remint it. Remint those files, and upgrade the auth service before or with the hosts that read history on a user-auth mesh. The auth callout's `permissionsFor` hook now receives the connection's reader id as a third argument, and the function `calloutPermissions` returns requires it.

- e84b6c6: The auth service serves `POST /manager-instances` on both faces: the signed-in human's own Manager instances, read-only. It verifies the same IdP proof the human exchange verifies, derives the owner the same way, and answers `{ v: 1, owner, complete: true, instances }`, each instance with its placement and the verdict selection reads (`candidate`, `not open`, `not registered`, `not this owner's`, `unknown`). Selection is now built on the same list, and the plane `openAuthAuthorityPlane` returns gains `listManagerInstances`. A listed candidate is registration evidence, not proof that the instance answers. Browser-origin requests are refused as on every exchange route, and a failed gate read answers 503, never an empty list.
- 8d513aa: Add a consent-only verifier for pinned signed password authentication within five minutes and a host-only proof decision door. Retain validated authentication provenance without changing ordinary bearer exchange. Private tool-result consent, issuance and serving remain unavailable.

### Patch Changes

- Updated dependencies [e84b6c6]
- Updated dependencies [c06cf5b]
- Updated dependencies [af82e8d]
- Updated dependencies [0f92fa4]
- Updated dependencies [5d686ff]
- Updated dependencies [970bf2d]
- Updated dependencies [9755079]
- Updated dependencies [70aa27b]
- Updated dependencies [e6bb48f]
  - @cotal-ai/core@0.87.0
  - @cotal-ai/workspace@0.87.0
  - @cotal-ai/lang@0.87.0

## 0.86.0

### Minor Changes

- be2c0d8: Every auth-callout success now records its broker-generated user key before the minted JWT leaves. `startAuthCallout` takes a required `recordIssuance`, and refuses to start without one. The authority plane's recorder writes one create-only `natkey.<userNkey>` row in the space's auth bucket with the bearer's own space, owner, actor, lifecycle, credential and view and the minted JWT's `iat`/`exp`, then re-checks the connect authority before the response. A failed write, an existing row for the key, or a revocation seen by that re-check is a signed deny. The plane removes rows only after their `exp` plus the clock tolerance, at boot and on a timer (`nativeIssuancePruneMs`, default 60 s), with the bucket's marker TTL on each purge marker; a corrupt row fails the open or fences the plane. Core adds `nativeIssuanceKey`. Connections admitted before this change, and static JWTs, have no row.

### Patch Changes

- f1c80e4: `cotal agent-bearer --manager-call` is now told to name a manager with `--manager-instance <instanceId>` when an owner has more than one live manager. Before, it was told to use the instance argument, which only an agent's tools take. The exchange names `--manager-instance` for every actor-token caller, because `cotal agent-bearer` is that arm's one client, and the connector renames it to the `instance` argument when it runs the command for a tool. The refusal still refuses and still lists the owner's live manager instance ids.
- 9f12f90: The first IdP pin is now written by exclusive create. Two processes enabling user auth on one state dir at once used to both succeed, each holding its own IdP while `idp.json` named only the last writer. Now one pin wins: the other caller adopts it when it names the same IdP and is refused with the usual re-key message when it does not.
- b62ddda: When every remote manager an owner registered has exited, the manager-caller refusal now tells the owner to start one with `cotal supervise`. It used to suggest naming an instance with `managerInstanceId`, which cannot revive a dead manager. The call is still refused and is never routed to the local manager.
- 720a01d: The auth service now records a manager-caller connection's credential expiry in the issued evidence it writes for that connection's generation. After the credential expires, the generation no longer resolves and is refused with `generation <id> expired at <exp> (SPEC 13.15)`. A run admitted while the generation was live keeps its admission and keeps renewing.
- 56fbdb4: A manager-authority answer whose body is not JSON now fails the request with an error that names the operation, the endpoint and the HTTP status. Before, the client replaced such a body with an empty object, so a 200 answer resolved as an empty result the endpoint never sent, and a refusal read the same as a refusal with an empty JSON body.
- 8d97d8a: Callers can name a manager instance wherever a user-auth mesh with several live managers for one owner asks them to. `cotal models` and every hosted `cotal run` verb take `--on <instance>`, and MCP `cotal_run` and `cotal_personas` take an `instance` argument under the same rules as `cotal_spawn`'s. A `cotal` command run from a managed seat's shell now selects the manager that launched the seat (`COTAL_MANAGER_INSTANCE`), as the seat's tools already did, unless `--on` names another. The ambiguity refusal still refuses, and now lists the owner's live manager instance ids and names the caller's own remedy: `--on <instanceId>` for the CLI, the `instance` argument for an agent's tools. Before, it named `--manager-instance`, which only `cotal agent-bearer` takes, so none of these callers could answer it.
- Updated dependencies [598d0dd]
- Updated dependencies [be2c0d8]
- Updated dependencies [140c0d4]
- Updated dependencies [1d92ef7]
- Updated dependencies [91663dc]
- Updated dependencies [31dccc4]
- Updated dependencies [15043fa]
- Updated dependencies [1dd5baf]
- Updated dependencies [1fd3cb4]
- Updated dependencies [fba88b0]
- Updated dependencies [b7f4af7]
- Updated dependencies [7a2c574]
- Updated dependencies [add70b8]
- Updated dependencies [e754d4f]
- Updated dependencies [664e9df]
- Updated dependencies [8d97d8a]
- Updated dependencies [830d66b]
- Updated dependencies [516c8f6]
- Updated dependencies [00f631a]
- Updated dependencies [ab30526]
- Updated dependencies [df063ef]
- Updated dependencies [958e6cb]
- Updated dependencies [ee42687]
- Updated dependencies [d4a745f]
- Updated dependencies [3c0a830]
- Updated dependencies [4f49cea]
- Updated dependencies [6d5462d]
- Updated dependencies [c2e7648]
- Updated dependencies [12344fb]
- Updated dependencies [1eaf6e3]
- Updated dependencies [3b93aa2]
  - @cotal-ai/core@0.86.0
  - @cotal-ai/workspace@0.86.0
  - @cotal-ai/lang@0.86.0

## 0.85.0

### Patch Changes

- Updated dependencies [6e10d50]
- Updated dependencies [ff09b5c]
- Updated dependencies [7840cea]
- Updated dependencies [d5e7a87]
  - @cotal-ai/core@0.85.0
  - @cotal-ai/workspace@0.85.0
  - @cotal-ai/lang@0.85.0

## 0.84.0

### Patch Changes

- Updated dependencies [6d48a0b]
- Updated dependencies [b4c8812]
- Updated dependencies [9229264]
  - @cotal-ai/core@0.84.0
  - @cotal-ai/workspace@0.84.0
  - @cotal-ai/lang@0.84.0

## 0.83.0

### Patch Changes

- d663fa4: Allocate a fresh numbered actor for implicit foreground user-auth launches without replacing an existing session or grant. Preserve explicit names, enrollments and managed handoffs, and retry only typed name collisions. Refuse backward connector-store migration even with force or reset, remove unsafe downgrade advice, and make the shell installer identify PATH shadowing and use its absolute installed launcher in next steps.
- Updated dependencies [d663fa4]
  - @cotal-ai/core@0.83.0
  - @cotal-ai/workspace@0.83.0
  - @cotal-ai/lang@0.83.0

## 0.82.2

### Patch Changes

- @cotal-ai/core@0.82.2
- @cotal-ai/workspace@0.82.2
- @cotal-ai/lang@0.82.2

## 0.82.1

### Patch Changes

- Updated dependencies [9061234]
- Updated dependencies [423d250]
- Updated dependencies [b526a5e]
  - @cotal-ai/workspace@0.82.1
  - @cotal-ai/core@0.82.1
  - @cotal-ai/lang@0.82.1

## 0.82.0

### Patch Changes

- 4f52881: Accept canonical space names in workflow admission records, including underscores, while preserving the separate endpoint-name grammar and rejecting malformed spaces.
- fa8f7da: `cotal up --user-auth --idp <url>` on a space that already pins an IdP now compares the normalized URL with the pin. Re-running the command that created the pin with a trailing slash was refused as a re-pointed IdP that "would re-key every derived owner", although both spellings name the same IdP. A malformed later value now gets the same URL refusal as a first enable, and a different IdP is still refused.
- 8fd9427: The manager-service authority request now refuses a redirect, as the other manager-authority requests already did. Before this, a 307 or 308 from the pinned endpoint re-sent the login proof to the address it named and returned that host's answer as the manager's authority material. All remote manager-authority requests now go through one endpoint lookup and one request path, so the redirect refusal and the refusal messages are the same for each of them.
- Updated dependencies [4f52881]
- Updated dependencies [6afa12f]
- Updated dependencies [7c6c109]
- Updated dependencies [9a93a58]
  - @cotal-ai/core@0.82.0
  - @cotal-ai/workspace@0.82.0
  - @cotal-ai/lang@0.82.0

## 0.81.1

### Patch Changes

- @cotal-ai/core@0.81.1
- @cotal-ai/workspace@0.81.1
- @cotal-ai/lang@0.81.1

## 0.81.0

### Patch Changes

- 8f7bd97: `cotal actor revoke` now reads the delivery daemon's eviction reply through the same check the lifecycle barriers use. It prints `verified gone` only when the reply names the revoked principal, has well-formed counts, and reports a complete scan with no connection left. A reply for another principal, or one that claims `verifiedGone` with an incomplete scan or surviving connections, used to print `live connections closed now (1 kicked, verified gone)`; it now prints the `INCOMPLETE` line with the reason the reply was refused.
- Updated dependencies [c166107]
  - @cotal-ai/core@0.81.0
  - @cotal-ai/workspace@0.81.0
  - @cotal-ai/lang@0.81.0

## 0.80.0

### Patch Changes

- fe13981: Add an internal host-private environment-manager admission index with first-wins coordinate selection and broker-enforced write-once bindings. Require native message-deletion and purge protection, and refuse republishing of private metadata. This does not verify provider confirmation, expose an admission API or issue bootstrap credentials.
- a64403e: Add an internal one-shot environment bootstrap issuer that binds its fixed-profile JWT to the native credential ledger and both lifecycle and registration fences. Repeated or uncertain signing attempts remain held. This does not expose an admission API, deliver bootstrap files or enable hosted execution.
- 06bd47c: Refuse environment-manager gates on existing manager authority paths, and reserve the ordinary native gate before releasing direct-store preparation credentials. This does not implement environment admission or stock hosted execution.
- e00402f: Add fixed environment-manager guest permission builders and a retained endpoint-gate family marker. These primitives do not yet implement host admission, stock manager bootstrap or hosted agent execution.
- d4f711a: Preserve the initial native manager-gate revision so an aborted environment registration cannot be restored by a same-input reservation replay.
- 6488bc7: Add internal environment-manager registration reservation groundwork with native lifecycle activation, immutable operation staging and family-bound gate freezing. This does not expose an admission API or issue bootstrap credentials.
- Updated dependencies [5417401]
- Updated dependencies [71e6311]
- Updated dependencies [3614fdd]
- Updated dependencies [e00402f]
- Updated dependencies [80f66fd]
- Updated dependencies [0835254]
  - @cotal-ai/core@0.80.0
  - @cotal-ai/workspace@0.80.0
  - @cotal-ai/lang@0.80.0

## 0.79.0

### Patch Changes

- d242385: The auth service now builds its data account's signing context in one place. The authority plane's own mints, the remote manager credentials it issues and the delivery-admin endpoint all sign through it, where before the delivery-admin endpoint and the manager-service issue path each spelled their own copy. Credentials are unchanged.
- 7e72329: The run attempt and run revoke parsers now parse their own registered-manager envelope. They used to rewrite the request into a run admission with a placeholder `run` and hand it to the admission parser. A `manager-run-attempt` that carries a `run` field is now refused as an unknown field, where it was accepted and the field dropped. Attempt and revoke refusals name their own kind and carry the `manager run attempt request` or `manager run revoke request` prefix. The manager-service authority parser also refuses a `session` request whose `session` carries a key other than `id`, `endpoint`, `sessionId`, `epoch` and `exp`, and returns a session built from the checked fields, where it returned the caller's own object.
- fbc3e2d: Whether a consumer info or delete found no consumer is now decided by one predicate, `isConsumerNotFound` in `@cotal-ai/core`, which accepts only the broker's structured `ConsumerNotFound` error. It no longer accepts a bare `name` of `ConsumerNotFoundError` or a string `code`, so the run journal's replay cleanup no longer swallows those shapes. The stream, KV scan, run wait, delivery `pending` and auth scanner sites use it in place of their own copies, and `isJetStreamMissing`, the structured check it builds on, is exported beside it.
- Updated dependencies [50747b1]
- Updated dependencies [fbc3e2d]
- Updated dependencies [c535d98]
- Updated dependencies [36b03b0]
- Updated dependencies [2bd492c]
- Updated dependencies [5e9a618]
- Updated dependencies [7cb89f9]
- Updated dependencies [aaa6bc9]
- Updated dependencies [db962ae]
- Updated dependencies [4aafb0d]
- Updated dependencies [92590e8]
- Updated dependencies [c03f2af]
- Updated dependencies [79ace0f]
  - @cotal-ai/workspace@0.79.0
  - @cotal-ai/core@0.79.0
  - @cotal-ai/lang@0.79.0

## 0.78.1

### Patch Changes

- aa8c947: The auth plane now derives the remote manager's serve surface from the cluster document core parsed, instead of re-checking the raw document with its own field checks. Activation parses the submitted `ai.cotal.manager` document with core's parser, and standing renewal and run attempts use the document core verified at registration. A manager cluster that declares a journal-class command, which core admits and registers, is now refused with `EpEnvelopeError` `failed-precondition` naming the command. Before, it was refused with a plain `Error` and no code, as was an activation request that submits no manager cluster document, which is now refused `bad-request`. The stock manager cluster is all ephemeral, so stock activation, renewal and runs are unchanged.
  - @cotal-ai/core@0.78.1
  - @cotal-ai/workspace@0.78.1
  - @cotal-ai/lang@0.78.1

## 0.78.0

### Minor Changes

- c4cd8dc: `POST /manager-service-authority` now applies the exchange face's refusal budgets, as `POST /exchange` does. A missing or wrong loopback capability counts in the invalid-capability window, and a refused IdP token or request counts against the face's refused-exchange budget, per peer on the public face. After 30 refusals in a minute a further refusal answers 429, where the route used to answer 401 or 403 without limit. `ManagerServiceAuthorityCtx` now requires the `failures` and `badCaps` windows, so a host that builds it without them no longer compiles; see the upgrading guide.
- 70fb24e: `SecretStore` gains `create(key, value)`, a write that stores the value only while the key is absent and resolves whether it did. `FsSecretStore` implements it with an exclusive create. `ensureCalloutAuth`, `ensureIssuer`, `ensureOwnerSecret` and the hosted auth plane's instance identity now write their first value through it and adopt the stored value when another caller created it first. Before, two concurrent first calls on one space each minted a value, the later `put` replaced the earlier one, and the earlier caller kept a value the store no longer held: one IdP subject could derive two owners, a bearer could be signed by a key the stored issuer does not publish, and a prepared broker could preload a callout account the auth service never loads. A store of your own must now implement `create` as one atomic step; see the upgrade guide.

### Patch Changes

- af7fd7a: `handleManagerServiceAuthority` now answers a body over 64 KiB with 413 and a body that is not JSON with 400 itself, and answers a JSON `null` body with the same 400 as a body without `idpToken`. Before, those rejections escaped the returned promise, so a host that served the export behind its own `http.createServer` exited on such a request instead of answering it. The auth service's own listeners already answered 413 and 400.
- Updated dependencies [a7f39aa]
- Updated dependencies [981b567]
- Updated dependencies [8b92413]
- Updated dependencies [a74b832]
- Updated dependencies [d04629a]
- Updated dependencies [905a78b]
- Updated dependencies [8344353]
- Updated dependencies [f9a71ce]
- Updated dependencies [b9499b3]
- Updated dependencies [c2d8362]
- Updated dependencies [70fb24e]
- Updated dependencies [de3c0f7]
- Updated dependencies [a32e955]
- Updated dependencies [7d13389]
  - @cotal-ai/workspace@0.78.0
  - @cotal-ai/core@0.78.0
  - @cotal-ai/lang@0.78.0

## 0.77.1

### Patch Changes

- @cotal-ai/core@0.77.1
- @cotal-ai/workspace@0.77.1
- @cotal-ai/lang@0.77.1

## 0.77.0

### Minor Changes

- 6979e05: `validateUserToken` and the `IdpConfig` of `verifyIdpToken` and `createIdpBridge` no longer take `clockToleranceSec`. Both verifiers allow a fixed 5 seconds of clock skew, the default they already applied. Nothing in the repository passed the option, and a `NaN` value, such as `Number()` of an unset environment variable, turned off the expiry, not-before and issued-at checks so an expired or post-dated token was accepted, while a large value widened them by that many seconds.

### Patch Changes

- Updated dependencies [6861390]
- Updated dependencies [7d1b600]
  - @cotal-ai/core@0.77.0
  - @cotal-ai/workspace@0.77.0
  - @cotal-ai/lang@0.77.0

## 0.76.0

### Minor Changes

- 19fac82: Remove `allowManagerAuthority` from the exchange policy that `handleManagerServiceAuthority` takes. Both exchange faces set it to `true`, so its refusal could never fire, and the route table alone decides which face serves `POST /manager-service-authority`. The docs and source comments now list that route on the public listener, which has always served it. A policy object literal that sets `allowManagerAuthority` no longer compiles, and a JavaScript caller that set it to `false` is no longer refused by the handler; see the upgrading guide.
- 15d10c9: Refuse competing patched same-host consuming sessions without replacing their logical inbox owner. Preserve live control listeners and existing foreground actor material. Make fresh local foreground grants and departure cleanup generation-aware. This containment does not fence other hosts, broker URL aliases or older clients.
- 31b22ae: Issue managed seats' manager-caller run authority when their current persona scope and fresh same-owner parent grant both carry run. Preserve the signed permission ceiling, actor-row lifecycle source, interactive issuance and ordinary legacy commands.
- 3d0a5f9: Add an owner-bound platform supervisor authority door to the hosted auth service. It reuses native manager registration and renewal, checks a current administrative assignment, confines issuance to one owner and lifecycle, and records the registration credentials' signed permission ceilings before returning material. Recorded permissions match the authority-plane signed native set at issuance and every renewal without widening. `endPlatformSupervisorAssignment(owner)` ends an assignment the host recorded `ended`: it retires the manager gate and the issued generations, so registration, activation and renewal refuse previously returned material by name before it expires.

### Patch Changes

- 97f953f: `cotal actor revoke` now mints its live-connection eviction credential with a 60 second lifetime instead of the supervisor profile's 24 hour default. The revoke-time eviction, the barrier evictors and the liveness oracles that call the delivery daemon's `ctl.delivery-admin` rail now share one connection helper, so the lifetime and the non-participating endpoint options are decided in one place.
- b8a41c5: The auth-ledger and records scanners now run every sealed scan through one shared plane-guard helper, `guardedScan`, beside `ScanGuard`. It used to be written out three times: once in the ledger scanner and once in each of the records scanner's obligation and manager goal-index scans. A change to the before-and-after claim check is now made in one place. No behavior changes.
- a5c18a0: A `renewRunDriver` renewal now checks the run it renews through one `holdsRunFence` predicate in `@cotal-ai/auth`, read through one run observer in the auth service. The renewal decision and the re-check right before issuance each kept a hand-written copy of the read and of the run fence comparison, so a change to what makes a run renewable could reach one copy and leave the other weaker or stricter without any suite noticing. Both still refuse with their own `conflict` message.
- 5f17642: The hosted auth fence smoke takes its injected-store baseline after each plane's first start, which now puts the plane's instance identity into the store, so its store cells check that the fence and close write nothing on top of that record.
- 0eb8eff: `@cotal-ai/core` exports `REMOTE_MANAGER_AUTHORITY_OPERATIONS`, the frozen list of manager-service authority operations, and `RemoteManagerAuthorityRequest["operation"]` is derived from it. The auth request parser checks the operation against the same list and builds its refusal from it, so an operation added to core is admitted by the host instead of compiling cleanly and being refused at runtime with the old list. The refusal now reads `operation must be one of prepare, activate, renew, session, retire, renewStandingBundle, renewRunDriver, transferReader`.
- Updated dependencies [58a725f]
- Updated dependencies [7829cbb]
- Updated dependencies [8e0876b]
- Updated dependencies [d85ca1a]
- Updated dependencies [20c93a1]
- Updated dependencies [715928c]
- Updated dependencies [a4b0467]
- Updated dependencies [08d92b7]
- Updated dependencies [35fdda8]
- Updated dependencies [7b34e9a]
- Updated dependencies [d153172]
- Updated dependencies [ea15e8d]
- Updated dependencies [9adcf1c]
- Updated dependencies [15d10c9]
- Updated dependencies [0eb8eff]
- Updated dependencies [ba76f78]
- Updated dependencies [f2a4bde]
- Updated dependencies [8be669e]
- Updated dependencies [42b28aa]
- Updated dependencies [720dbc3]
  - @cotal-ai/core@0.76.0
  - @cotal-ai/workspace@0.76.0
  - @cotal-ai/lang@0.76.0

## 0.75.0

### Minor Changes

- b48a740: Add the closed manager-run-revoke issuing-host request, authorized by the recorded admission owner or a fresh admin grant. Route signerless RunHosting revocation through it and return the existing create-only marker on repeats.

### Patch Changes

- ed0785d: `@cotal-ai/core` exports `isAccountNkey`, the shape rule for an account nkey public key, and every site in core, `@cotal-ai/auth` and `@cotal-ai/delivery` that checks an account public key calls it. The run admission and run attempt parsers now refuse an `accountPublicKey` that is not an account nkey as a bad request. They accepted any non-empty string before, which only the later comparison with the assigned account refused.
- 0c924f4: A hosted auth context started through `startAuthService` now keeps the auth plane's instance identity, whose serve seed is a private nkey, in its injected `SecretStore` under the new `authInstanceKey(space)`, with the other auth secret kinds. It used to write that record under `stateDir`, which the hosted contract documents as non-secret state. The first start of an upgraded context puts the earlier record into the store, removes the file and keeps the instance. A store and `stateDir` that hold different identities refuse the start. `@cotal-ai/workspace` exports `removeAuthInstanceIdentity`. A CLI root keeps its record where it was.
- cb3a177: The manager-service authority and maintenance request parsers now check the registered-manager envelope through core's `parseRemoteManagerEnvelope` instead of their own copies of its rules, so a change to a shared envelope rule reaches them too. `parseRemoteManagerEnvelope` takes an optional fourth argument, `registrationProof`; pass `false` for a request that must carry no proof, such as `prepare`. Some refusal wording changes with it: a lifecycle-token refusal names `manager-service authority` or `manager-service maintenance`, a missing or malformed proof on any registered-manager request reads `requires a sha256 registrationProof` without the operation, and a proof on `prepare` reads `must not carry registrationProof`.
- d269d1d: Core exports `serviceContractTable(rows)`, which builds a service's command contracts, compiled on first access, and the schema artifacts its registration publishes. The auth, manager and Linear service contracts call it instead of carrying their own copies of the lazy table and the artifact loop, so a fix to either reaches all three. Importing a contract module still compiles nothing, and the published artifacts and the behaviour of `AUTH_CONTRACTS`, `MANAGER_CONTRACTS` and `MANAGER_STATUS_CONTRACT` are unchanged.
- Updated dependencies [6286d29]
- Updated dependencies [ed0785d]
- Updated dependencies [625659e]
- Updated dependencies [0c924f4]
- Updated dependencies [b48a740]
- Updated dependencies [597fa25]
- Updated dependencies [cb3a177]
- Updated dependencies [5f5196f]
- Updated dependencies [d269d1d]
  - @cotal-ai/core@0.75.0
  - @cotal-ai/workspace@0.75.0
  - @cotal-ai/lang@0.75.0

## 0.74.0

### Patch Changes

- Updated dependencies [f3e6f95]
- Updated dependencies [328d59b]
- Updated dependencies [ac251fd]
- Updated dependencies [e3498d9]
  - @cotal-ai/core@0.74.0
  - @cotal-ai/workspace@0.74.0
  - @cotal-ai/lang@0.74.0

## 0.73.0

### Minor Changes

- 8182b64: The IdP URL, the pinned JWKS URL, the space-catalog link and `cotal sync`'s account binding now share one plain-http rule: `https://`, or `http://` on a loopback IP literal, decided by core's `isLoopbackLiteral`. Before, each spelled its own host list, so `cotal login --idp http://127.0.0.2/api/auth` and `http://[::ffff:127.0.0.1]/api/auth` were refused, `http://localhost/api/auth` signed in but dropped its same-origin catalog link, and the JWKS pin accepted any scheme on `127.0.0.1` or `localhost`, such as `ftp:` or `ws:`. Every loopback literal now passes and `localhost` is refused everywhere, because a hosts entry would choose the IdP and the keys the callout trusts. A mesh with an IdP pinned on `localhost` must move its pin to `127.0.0.1`; see the upgrading guide.

### Patch Changes

- Updated dependencies [9873985]
  - @cotal-ai/core@0.73.0
  - @cotal-ai/workspace@0.73.0
  - @cotal-ai/lang@0.73.0

## 0.72.1

### Patch Changes

- Updated dependencies [07fe6b3]
  - @cotal-ai/core@0.72.1
  - @cotal-ai/workspace@0.72.1
  - @cotal-ai/lang@0.72.1

## 0.72.0

### Minor Changes

- c5a45ab: Expose the auth context's owned connection inventory and terminal `closed` signal (#3054). Underlying connection close failures now reject with their labels instead of being suppressed. Add a read-only, space-bound `readPlaneClaim` export (#3270) and an account-scoped `observeAccountLivenessWithCreds` observer over the existing native CONNZ sweep.

  UPGRADING (`@cotal-ai/auth`): After `close()` or `drain()`, await `handle.closed` to prove all owned connections ended. `handle.connections()` returns a detached snapshot, including replaced readiness readers and short-lived clients. A close failure leaves the end signal pending while a connection remains live. Repair the failure and retry `close()` before awaiting the terminal signal. Read another process's claim with `readPlaneClaim(kv, space)` using that account's leader-only auth bucket. An unclaimed space returns `undefined`. Deleted or malformed claim rows refuse, and the package now exports `PlaneClaimRow` and `PLANE_CLAIM_KEY`.

  UPGRADING (`@cotal-ai/core`): Use `observeAccountLivenessWithCreds({ servers, observerCreds, accountId, options })` with the same account-scoped membership-observer credentials used by the tuple query. It returns connection labels, server ids, cids, identities and the sweep's `gotAnyReply`, `truncated`, `sweepComplete` and topology facts. Zero rows prove absence only with a complete sweep and the single-server proof. Credentials are never widened and the observer performs no eviction. Trusted endpoint composition roots may use `EndpointOptions.onConnection` to retain custody of each opened transport and await its terminal signal.

### Patch Changes

- 7aa94be: A broker error on the auth service's connect reader connection no longer denies every connect. The reader treated any async error, such as one refused publish or subscribe, as a lost connection: it stopped serving and only came back on a reconnect, which a connection that never dropped does not get, so every connect was denied with `unavailable` until the link dropped or the service restarted. The reader now goes down only when the connection is lost, and an auth error that makes the client drop the link still denies until the reconnect re-proves the reader. The service log names the broker error instead of reporting a lost connection.
- Updated dependencies [c5a45ab]
- Updated dependencies [18e7e91]
  - @cotal-ai/core@0.72.0
  - @cotal-ai/workspace@0.72.0
  - @cotal-ai/lang@0.72.0

## 0.71.0

### Patch Changes

- 976fe67: A failed auth plane open now closes every connection it opened and releases its plane claim, wherever the open fails. A JetStream timeout or error on the remote manager issuer's first request, after the auth admin listener came up, used to leave the authority connections, both scanners and the listener open with the claim still held, so a hosted retry on the same space was refused by the leaked claim. The open now records each resource's close as soon as it opens and unwinds them in reverse from one place.
- Updated dependencies [b9daf53]
- Updated dependencies [3518435]
- Updated dependencies [726a750]
- Updated dependencies [3400d53]
- Updated dependencies [518351a]
  - @cotal-ai/core@0.71.0
  - @cotal-ai/lang@0.71.0
  - @cotal-ai/workspace@0.71.0

## 0.70.2

### Patch Changes

- d873500: Plane-claim release no longer caches a rejected KV operation. A hosted `close()` that cannot reach the claim row still rejects, but it can be retried after the broker reconnects without reopening the scanners. The exported `planeClaimRefusal()` reports `release-unreachable` for this retryable refusal and `lost` when another claim owns the row; a release also accepts its own already-released row after an uncertain write acknowledgment.
  - @cotal-ai/core@0.70.2
  - @cotal-ai/workspace@0.70.2
  - @cotal-ai/lang@0.70.2

## 0.70.1

### Patch Changes

- cd3c155: The doc comment on `reconstructRemoteManagerServeGrant`, which ships in `dist/manager-contract.d.ts`, now says what the function does: it is the activation entry and derives the serve grant from the submitted `ai.cotal.manager` document through `remoteManagerServeGrantFromCluster`. It described a canonical manager surface mirrored from the manager package that activation was checked against, and the module holds no such value. No runtime change.
- 0a21b56: The `renew` arm of the manager-service authority now checks the manager gate's owner against the same actor set it mints the supervisor and executor credentials from. It recomputed its own copy before, which only matched because both copies were derived from the same instance id. No behavior changes.
- Updated dependencies [9c99ee5]
- Updated dependencies [da6dba0]
- Updated dependencies [032522a]
- Updated dependencies [5c6c92d]
- Updated dependencies [6d81d61]
- Updated dependencies [fe54eb0]
- Updated dependencies [1ef1396]
- Updated dependencies [66a0f19]
- Updated dependencies [2be1384]
- Updated dependencies [25237f0]
- Updated dependencies [6bd6099]
- Updated dependencies [ed1e171]
  - @cotal-ai/core@0.70.1
  - @cotal-ai/lang@0.70.1
  - @cotal-ai/workspace@0.70.1

## 0.70.0

### Minor Changes

- 392bfeb: The user-auth service's instance identity no longer travels with a mesh's trust folder. It now lives in the root's own space segment, `.cotal/space.<space-hex>/auth-instance.json`, beside the manager's identity. It used to land in `.cotal/auth/space.<space-hex>/.cotal/auth/auth-instance.<space-hex>.json`, because the auth plane passed its user-auth state dir where the identity helpers expected a workspace root, so copying `.cotal/auth` to another root, as the docs describe for a mesh you did not start, copied it too and an auth service started there came up as the original instance. A record at the older place is moved on the first start and the instance is kept; both places holding a record is refused, and so is a symlink or other non-regular entry at the older place of the auth or manager identity, which the manager used to skip, minting a new identity. A hosted context started through `startAuthService` keeps its identity in its own `stateDir`, moved the same way from `<stateDir>/.cotal/auth/` to `<stateDir>/.cotal/space.<space-hex>/`. `openAuthAuthorityPlane` now takes a required `identityRoot`, the root whose space segment keeps that identity, and no longer derives it from `dir`.
- b543926: `validateUserToken` no longer takes `maxTtlSec`. It caps a bearer's lifetime at the cap of the bearer's view, the same cap the issuer applies at mint: 900 seconds, or 300 for a `transfer-writer` bearer. Nothing in the repository passed the option, and a `NaN` value, such as `Number()` of an unset environment variable, turned the lifetime check off so a bearer of any lifetime was accepted. A caller that needs a shorter-lived bearer mints one.
- fd07b1e: `remoteManagerClient.remoteManagerAuthorityRequest` takes an operation's coordinates as one named object instead of trailing positional arguments, and `remoteManagerRegistrationProof(owner, registration, contractArtifacts?)` computes the registration proof from the manager's identity coordinates instead of a request built with a placeholder proof. The proof digest and the wire request are unchanged.
- 2639a13: `AuthProvider.userCredentials` no longer returns `managerInstanceId`. A `manager-caller` credential's instance is the signed `act.managerInstanceId` claim in its bearer, the one `userViewAuth` checks. The reference provider copied the exchange response's field beside it, and nothing compared the two, so a provider whose result named a different instance than its bearer satisfied the contract while the CLI used the bearer's. `userViewAuth` also decodes each minted bearer once, through one typed decoder, where the manager-caller check read a second untyped decode.

### Patch Changes

- 2cbfe9c: `@cotal-ai/core` exports `isUserNkey`, the shape rule for a user nkey public key, and every parser in core and `@cotal-ai/auth` that checks a user nkey calls it. `mintPublicUserJwt` now refuses a non-string `publicId`, such as a boxed `String`, as every other site already did. Decisions for string ids do not change.
- b413e2a: `authorizeRemoteManagerRenewal` now takes its run observation as the exported `ObserveManagerRun`, built on core's new `HostedRunAttempt`, instead of an inline shape whose `state` was a plain `string`. `observeHostedRunAttempt` returns `HostedRunAttempt`, so its `state` is a `RunState`. A misspelled or unknown run state in an observation, or in a comparison against one, now fails the typecheck where it used to compile. Renewal accepts and refuses the same runs as before.
- 4dcfa0b: The run admission and run attempt requests from a registered manager now refuse a `requestId` outside the 22-64 character idempotency token grammar and an `actor` that is not an owner token, as the other registered-manager requests already did. The manager-service authority request also refuses such an `actor`. Core exports `parseRemoteManagerEnvelope`, the one parser for the fields every registered-manager request carries, and the auth parsers call it in place of their own copies.
- cce8dad: `@cotal-ai/core` exports `singleDocumentClosure(document)`, which returns the §13.7 closure manifest `{ v: 1, root, members: [] }` of one self-contained document and the manifest's closure digest. It builds the manifest with `buildContractClosureManifest`, so every closure manifest core mints follows one rule. The auth and manager service contracts and `VOID_SCHEMA_DIGEST` now build their closures with it instead of each writing the manifest by hand, and the platform host example in `docs/embedding.md` uses it. Every digest they produce is unchanged.
- Updated dependencies [392bfeb]
- Updated dependencies [66df6c0]
- Updated dependencies [0ec35c2]
- Updated dependencies [015f805]
- Updated dependencies [2cbfe9c]
- Updated dependencies [1b11c4e]
- Updated dependencies [c088c5c]
- Updated dependencies [b413e2a]
- Updated dependencies [7986785]
- Updated dependencies [12bfc34]
- Updated dependencies [4dcfa0b]
- Updated dependencies [fd07b1e]
- Updated dependencies [8dc360c]
- Updated dependencies [cce8dad]
- Updated dependencies [c7e0c0a]
- Updated dependencies [2639a13]
- Updated dependencies [668f6b0]
- Updated dependencies [83a6352]
- Updated dependencies [15b7920]
  - @cotal-ai/workspace@0.70.0
  - @cotal-ai/core@0.70.0
  - @cotal-ai/lang@0.70.0

## 0.69.0

### Minor Changes

- d29d4d3: A remote manager now verify-evicts its credential family through its host with one maintenance request per 256 holders instead of one per holder. The `evict-family-principal` request carries `principals`, 1 to 256 distinct holders, in place of `principal`, and the result carries `evictions`, one `EvictionResult` per principal in request order, in place of `eviction`. The host reads the caller's `epcred.manager.<instanceId>` family once per request, refuses the request when any named holder is outside it, and evicts the set in one `evictPrincipals` sweep. Before, each restart cost one host request, one family read, one credential mint and one daemon sweep per holder, so the host's work grew with holders times family rows. `registerRemoteManagerAuthority` now takes an `evict` that answers one verdict per holder for a set, `makeDeliveryAdminHolderEvictor` answers one `EvictionResult` per holder, and the registration barrier's `evictMax` option is removed, since every evictor now takes up to `EVICT_PRINCIPALS_MAX` holders per call. A remote manager and its issuing host must upgrade together.

### Patch Changes

- 6efcb8a: `deviceLogin` and `establishIdpSession` now await `onPrompt`, which may return a promise. Polling starts only after the prompt settles, and a rejection from it fails the login instead of escaping as an unhandled rejection. The device code's lifetime also bounds the prompt, so one that never settles fails the login at expiry.
- d8adc43: `handleManagerServiceAuthority` now takes `ManagerServiceAuthorityCtx`, exported from `@cotal-ai/auth`, which holds only the fields the handler and its dispatcher read. A host that serves the manager-authority route with a context it builds itself no longer casts that context to the full private handler context, so a dispatcher arm missing from it is now a compile error. It used to typecheck and then fail with `is not a function` on the first request of that kind.
- 259f570: The manager cluster parser that activation, standing renewal and run-attempt admission share now words its refusals for the document instead of an activation request: "found no canonical manager cluster document", "the manager cluster document carries a malformed command declaration" and "the manager cluster document declares command <name> twice". A standing renewal or run-attempt admission that fails on its registered manager cluster no longer reports an activation that never happened. No other behavior changes.
- a4e4015: Every plane-claim refusal now carries a `PLANE_CLAIM_REFUSED` detail, and `planeClaimRefusal(err)` returns its reason (`corrupt`, `live-peer`, `unknown`, `concurrent`, `fenced`, `released` or `lost`), so a host can retry contention and stop on a corrupt row without matching message text. The `startAuthService` handle's `close()` now rejects when the context did not release its plane claim, either because the row is no longer its own or because the release write failed. It used to resolve in both cases, and only stderr told them apart. The CLI daemon reports such a close on its exit line and exits 1.
- 39efad7: The auth service's authority plane no longer rebuilds the data account's signing context inside remote manager maintenance, run admission and run attempt issuance. The serve-executor and run-admitter mints, the run admission's issuer window, and the run-driver, run-mediator and run-operator mints now use the plane's `issuerAuth()`, so a change to how the plane signs reaches them with the plane's other issuer windows and mints. No behavior changes.
- c55b463: An auth-service context started by the CLI composition no longer carries a made-up hosted context. The shared builder gave every handle a `readiness()` and, with no assigned context, reported the store's data account with an empty lifecycle UID, a key no assignment names and `startAuthService` itself refuses. Only `startAuthService` now attaches `readiness()`, and it reports the context it was assigned.
- 9e59f0a: The ledger scanner, the records scanner and managed-agent enrollment now share one keyed serialization helper instead of three private copies. The two scanners' copies never removed a key, so their module maps kept one entry for every space a process had ever scanned. The shared helper removes a key once its last queued call settles, which the enrollment copy already did. Scans still run one at a time per space, and a scan still runs after an earlier one fails.
- 886c3e5: The managed-agent host doors (enrollment, prepare-retirement, and runtime create and status) now run one current-registration check instead of three hand-kept copies of the open gate, serve principal, serve epoch, and registration proof checks. The order and codes are unchanged. An enrollment refused for an absent or frozen gate now reads `enrollment found no current open manager gate for instance <id>`.
- 426d72e: The issuing host now admits a run that a signerless manager forwards only if it saw the caller publish that `run-start` request on the broker, and only once. Before, it checked the forwarded subject's caller against live issuance and its publish ceiling, so a registered manager could get an admission, and then driver and mediator credentials, for any live caller whose ceiling permits `run-start` on it without that caller asking. The host's issuer connection now also watches the `run-start` request subjects on both manager routes, read-only, the way it already watched `run-resume` and `run-answer`. A forward it did not observe, or a second forward of one it did, is refused as `permission-denied`. The manager's request is unchanged.
- 93716c3: The loopback check that lets plain http carry a credential now has one definition, `isLoopbackLiteral` in `@cotal-ai/core`. `agent-bearer --exchange-url`, the pinned exchange, enrollment redeem, the managed handoff reader and workspace `isLoopbackHost` all call it, so a fix to the rule can no longer reach only some of them. It parses the address, so every IPv6 spelling of `::1` is loopback and a dotted host that is not an IPv4 literal, such as `127.0.0.09`, is not. `isLoopbackHost` keeps only the legacy IPv4 canonicalization a `nats://` host needs.
- Updated dependencies [f5cb8e1]
- Updated dependencies [2d45766]
- Updated dependencies [03a7405]
- Updated dependencies [a256e2f]
- Updated dependencies [3f3d04a]
- Updated dependencies [4500563]
- Updated dependencies [1bdc7f2]
- Updated dependencies [94996e5]
- Updated dependencies [5eb1e24]
- Updated dependencies [69232cd]
- Updated dependencies [02c0a2d]
- Updated dependencies [93716c3]
- Updated dependencies [3a1716d]
- Updated dependencies [9772fd4]
- Updated dependencies [06429be]
- Updated dependencies [adab793]
- Updated dependencies [d29d4d3]
- Updated dependencies [539266a]
- Updated dependencies [b584718]
- Updated dependencies [0c5b205]
- Updated dependencies [98d2b41]
- Updated dependencies [f409b46]
  - @cotal-ai/workspace@0.69.0
  - @cotal-ai/core@0.69.0
  - @cotal-ai/lang@0.69.0

## 0.68.0

### Minor Changes

- 6141e7b: The issuing host no longer signs an answering run operator for a checkpoint token a participant manager names. The manager's request now names the run and step it answers (`operator.answers: { runId, stepKey, amend? }`), and the host requires that run admitted on the manager's instance, reads the pause's token off the run's journal under a read it mints for that run, and requires a served answer to name the same run and step as the request it observed. Before, a manager could be issued the answer and settle writes for another instance's waiting pause. The pause lookups `openCheckpointToken`, `settledPauseToken`, `stepPauseToken`, `CheckpointNotOpen` and `CheckpointNotAmendable` move to `@cotal-ai/lang`; `@cotal-ai/runtime` still exports the first four. A participant manager and its issuing host must upgrade together.

### Patch Changes

- 171a177: The manager serve grant no longer takes a serve actor it never read. `reconstructRemoteManagerServeGrant` now takes the request, the owner and the observed gate, and `remoteManagerServeGrantFromCluster` no longer computes and discards the manager actors. The grant is unchanged: it is derived from the gate and the cluster document alone.
- 9b439e8: `mintPublicUserJwt` in `@cotal-ai/core` now takes only what it signs with: the space and the account's public key and signing seed. The auth service passed it that partial context behind a cast that turned the type check off for every remote-manager credential it signs. It now passes the context typed. Its authority plane also opens the auth KV view once and reads every manager issuance gate through one helper, where each operation used to reopen the view and rebuild the gate inline. The activate arm's duplicate missing-gate check, which could never run, is gone.
- f81a132: The docs index and the platform control authority design page no longer call the door unreleased. It shipped in 0.60.0 and its readiness read in 0.62.0. The delegated user launch intent design page now says it shipped in 0.62.0, with its host incarnation members in 0.65.0. No behavior changes.
- Updated dependencies [6141e7b]
- Updated dependencies [4120c97]
- Updated dependencies [218006f]
- Updated dependencies [681c5b0]
- Updated dependencies [585fdb2]
- Updated dependencies [a5256fd]
- Updated dependencies [0d806ae]
- Updated dependencies [b38a683]
- Updated dependencies [d5ea4d2]
- Updated dependencies [54e0199]
- Updated dependencies [9b439e8]
- Updated dependencies [41a7e66]
- Updated dependencies [f018376]
- Updated dependencies [6a1789b]
- Updated dependencies [237c813]
  - @cotal-ai/core@0.68.0
  - @cotal-ai/lang@0.68.0
  - @cotal-ai/workspace@0.68.0

## 0.67.0

### Minor Changes

- f389576: `cotal spawn --resume <id> --detach --on <instance>` carries a Claude session held on the operator's host to a manager on another host, as `docs/design/resume-transfer.md` lays out. The CLI finds the transcript with the connector's new `resumeTranscript` locator and writes it into a JetStream Object Store bucket owned by the target instance, in chunks sized to the broker's `max_payload`, as a chain that an interrupted carry continues. The manager's new operator-only `transcript-receive` command stages it, removes the broker object, and issues a one-time `resumeClaim` that `spawn` consumes; a re-run of the same bytes moves none. The seat forks the transcript in a seat-private Claude home that authenticates with an environment credential, and `cotal ps --wide` names the source host, session, digest and carry time. The manager cluster document moves to revision 21. Two one-shot credentials carry it on an authenticated mesh: a `transfer-writer` the CLI mints from the space's signing seed for the one transcript it hashed, or on a user-auth mesh exchanges from the operator's login as the new `transfer-writer` view (scope `admin`), and a `transfer-reader` the target manager mints for its own bucket on each receive or sweep, or that the host issues a remote manager through the new manager-service `transferReader` operation. A carried seat records the digest of the transcript Claude forked, and the manager stops a seat whose record does not match the carried bytes, including one whose launch was uncertain and that joined later. Space deletion lists the transfer buckets and deletes them: `deleteSpace` given the space's trust material mints its own `teardown` naming them, and it now throws naming every stream it could not delete instead of reporting success. The console space picker deletes a space this host registered as a static-auth mesh that way. The `transfer-writer` view, and the broker connection minted from it, lives at most five minutes, the static credential's lifetime.

### Patch Changes

- 5b0da88: Breaking: the issuance-gate types now carry the op rule the gate parsers already enforce. `EpGateRow`, `EndpointGateRow` and `EpGateState` declared `op` optional in every state, so each reader re-derived it with placeholders, assertions and fallbacks for a case the parsers refuse. They are now a union on `state` over a shared `GateOp`: `open` carries no op, and `frozen` and `retired` always carry one. A reader that has checked the state reads `op` directly, and an in-memory gate or barrier that freezes or retires without recording its op no longer compiles. Because they are no longer interfaces, an `interface` that extends one fails with TS2312; declare it as an intersection such as `type CustomGateRow = EpGateRow & { custom: string }` instead. The endpoint gate's mint fence and registration barrier also read the `epgate` row through one shared reader and one mapping into `EpGateState`, so the two `observe` members can no longer refuse a DEL marker or carry the row's fields differently. Gates that parsed before parse the same way, and the refusals are unchanged.
- cd59891: `docs/embedding.md` now shows how a host builds `platformControl.host`. Registration reads the closure manifest `{ v: 1, root, members: [] }` at `clusterDigest` and the cluster document at its `root`, so `artifacts` carries both and `clusterDigest` is the digest of the manifest. `members` stays empty because single-document clusters are the only ones registered, and the instance id is a lifecycle token. A minimal one-command example built from `contractDigest`, `VOID_SCHEMA_DIGEST` and `mintLifecycleUid` is included. No behavior changes.
- 73567e2: The auth decisions that read a manager's gate now take `ObserveManagerGate` instead of restating its result, and `ObserveManagerGate` takes its fields from core's `EpGateState`. `authorizeRemoteManagerRenewal`, `admitRemoteRun`, `authorizeRemoteRunAttempt`, `authorizeRemoteManagerGoalIndexScan`, `authorizeRemoteManagerMaintenance`, `authorizeRemoteManagerAdmin` and `AuthorizeRemoteRetainedAgentValidationArgs` each wrote the gate's fields and state union out again, so a change to the exported type reached none of them and the typecheck stayed green. The retirement decision and the platform control view of a manager's gate also take their fields from `EpGateState`. Every decision accepts the same gates as before.
- 79e5268: Every request that carries a manager's `identities` now goes through one parser, `parseRemoteManagerIdentities`, and one name list, `REMOTE_MANAGER_IDENTITY_NAMES`, both exported from core. The run admission and run attempt parsers had their own copy, which checked only that each id was a string. A non-nkey id got through to the proof check and was refused there as `permission-denied`, and a wrong key set got a message that did not name the expected keys. Both now refuse with the same `bad-request` messages as the other manager requests: "identities.<name>.id must be a user nkey" and "identities must contain exactly supervisor, executor, serve, goalWriter, sessionLedger". The auth parsers, the credential checks in authority issuance and the manager's standing renewal checks now use the shared list too, so a change to the identity set happens in one place.
- c3601f9: A logged-in user's workflow run on a `cotal supervise` participant manager can spawn, turn and despawn agents that user owns and receive their typed answers. The run's spawn takes the admin reach of the user who started the run, read from that user's actor-ledger row when the spawn runs, so a space that requires the event plane no longer refuses it and a revoked login demotes it. The host pins each run mediator it signs for a participant manager to a placement on that manager's own instance, so a program may place a spawn there; a placement on any other instance is refused at `run start`. A completed run now releases a seat by the identity its spawn terminal records, so a seat the host enrolled at its own lifecycle UID is despawned instead of left running.
- 562a56b: `@cotal-ai/core` now exports `UserCredentialsRequest`, the one request type `AuthProvider.userCredentials` takes. The reference provider uses it for both the local and the remote client arm: the remote arm takes the request object instead of each coordinate as a positional parameter, and both arms send the `/exchange` body from one builder. A coordinate can no longer reach one arm's exchange body and miss the other's, and two coordinates of the same type can no longer be swapped at the remote call. The exchange body on the wire is unchanged.
- Updated dependencies [48f18d0]
- Updated dependencies [e85e1fd]
- Updated dependencies [55061ff]
- Updated dependencies [5b0da88]
- Updated dependencies [e65ec69]
- Updated dependencies [79e5268]
- Updated dependencies [bb0b14e]
- Updated dependencies [3069425]
- Updated dependencies [ae5b3cd]
- Updated dependencies [954a78b]
- Updated dependencies [f389576]
- Updated dependencies [562a56b]
  - @cotal-ai/core@0.67.0
  - @cotal-ai/workspace@0.67.0

## 0.66.1

### Patch Changes

- Updated dependencies [568f718]
  - @cotal-ai/workspace@0.66.1
  - @cotal-ai/core@0.66.1

## 0.66.0

### Minor Changes

- 658c1b8: Breaking: the `ai.cotal.ep.lifecycle-blocked` refusal detail now reports only the state the refusing site read. `headState` is optional and set only where the lifecycle head was read; a new `gateState` (`frozen` or `retired`) is set where the issuance gate was read. A gate frozen by a takeover, a registration or another retirement used to report `headState: "retiring"` over an active head or a service instance with no head, and a retired gate reported `headState: "retired"` with no head. `blockedOp` is the gate's own op kind instead of defaulting to `registration`, and `registerServiceInstance` refuses a frozen gate observed without a valid op (a string `opId` and one of the four op kinds) as `internal`. The manager's reserved-name refusal no longer claims a head state. A client that read `headState` from a gate refusal must read `gateState`.

### Patch Changes

- a07f732: The docs now state the first process epoch. SPEC §13.7 and `docs/embedding.md` say that the first registration of an instance commits epoch 0, that epoch 0 is open and serving like any later epoch, and that each later start of the same instance commits the previous epoch plus one, so a consumer or sweeper never treats 0 as absent or not ready. `docs/embedding.md` also states that `awaitHostFence` takes any non-negative safe integer epoch, 0 included, and refuses any other value with `bad-request`. No behavior changes.
- af779f9: Core exports `registerServingInstance`, which runs `registerServiceInstance` and then authorizes the instance's serve grant and writes its `ready` status at the `processEpoch` and `registrationRevision` that registration committed, both fenced on the registration barrier's read of the issuance gate. It returns `{ registrationRevision, processEpoch, grant }`, and an optional `status` adds fields to the ready status. The auth plane's own boot registration, the manager's boot registration and `registerRemoteManagerAuthority` now call it instead of assembling the grant and status by hand, so the epoch these steps run at comes from one place. Their behavior is unchanged.
- 611b71f: `cotal auth-service` now answers a remote manager's managed-agent enrollment and retirement preparation itself instead of refusing both for a host platform to intercept. A signed-in participant running `cotal supervise` can spawn a detached user-mode agent and terminally release it against a stock host. Enrollment runs the existing door checks, writes the managed grant at a fresh host-chosen lifecycle UID under the supervising actor's delegation envelope, provisions that UID's durables, and returns the daemon's public exchange URL for the agent's bearer; a failed provision revokes the grant. A retry carrying the same token digest answers the same UID while the supervising actor's current grant still covers it, and an enrollment of a name whose grant still stands is refused with `conflict` until its retirement is prepared. Retirement preparation releases the target UID's broker footprint and then revokes its grant. Enrollment needs the daemon's public exchange face. A platform that keeps these writers in its own storage still intercepts both kinds and uses the verify-enrollment door.
- Updated dependencies [a07f732]
- Updated dependencies [be53e2d]
- Updated dependencies [658c1b8]
- Updated dependencies [af779f9]
  - @cotal-ai/core@0.66.0
  - @cotal-ai/workspace@0.66.0

## 0.65.0

### Patch Changes

- ba5468d: A platform composition that hosts the auth context can now get the host incarnation that a delegated user intent pins as its executor (SPEC 13.16). `PlatformControlInput` takes an optional `host: { endpoint, clusterDigest, artifacts }`: the reverse-DNS endpoint of the host process that runs the intent flights, the closure digest of its §13.7 cluster and every contract artifact that closure needs. The auth plane self-authorizes that one name, and a single-label name is refused at start. With it, `AuthServiceHandle` gains `registerHostIncarnation(instanceId)`, which publishes the artifacts, registers that instance through the same ceremony the auth plane runs for its own `auth` endpoint, and returns `{ instanceId, processEpoch }` with the epoch that registration committed, `observeHostGate(instanceId)`, the sweeper's point-in-time read of that endpoint's issuance gate over the context's own connection, and `awaitHostFence(instanceId, processEpoch)`, which resolves with the gate once it is no longer open at that epoch, or with null once it is absent. A host that registers its persisted instance id at every start fences its predecessor and advances the process epoch, so a restarted host reads its earlier incarnation as gone. A start whose confirming read of the gate finds that a later start of the same instance registered is refused with `conflict`. The returned epoch stays current only until the next start registers, which can happen before the call returns, so the host arms `awaitHostFence` with it before it admits or recovers any flight and stops serving when the hook resolves. `docs/embedding.md` and `docs/design/delegated-user-launch-intent.md` describe all three members. Core's KV issuance gate adapters (`serveIssuanceGateKv`, `provisionEndpointGateOpen`, `endpointRegistrationBarrier` and `readEndpointGateGeneration`) tokenized the endpoint name twice, and the registration repair cursor rebuilt its key from the token, so every reverse-DNS endpoint threw before it reached its gate or partway through its registration. They now carry the name and leave the key builders to tokenize it. Single-label endpoints are unchanged. Core's `registerServiceInstance` also returns the `processEpoch` its completing reopen committed, so a caller no longer reads the epoch back from a gate that a later registration may already have advanced; the auth plane's own registration takes it from there.
- Updated dependencies [ba5468d]
- Updated dependencies [451ffee]
- Updated dependencies [f01aa7c]
- Updated dependencies [2cef9e6]
  - @cotal-ai/core@0.65.0
  - @cotal-ai/workspace@0.65.0

## 0.64.0

### Patch Changes

- Updated dependencies [6c79419]
- Updated dependencies [d121d21]
  - @cotal-ai/core@0.64.0
  - @cotal-ai/workspace@0.64.0

## 0.63.0

### Minor Changes

- c975258: A logged-in user can now run hosted workflows on a user-auth space. The auth callout issues an interactive user's `manager-caller` view as an issuance (SPEC 13.15): it chooses the generation, records evidence whose one source is the user's actor-ledger row, and writes the accepted row under a token derived from the connection's inbox nonce, renewing that generation on a reconnect whose ceiling is unchanged. `cotal run` and the other manager calls read the generation back with the new `issuedUserCaller` and ride `ep.v1`, so `cotal run start` against a participant manager started with `cotal supervise` is admitted. The issuing host admits a run from a user caller only for the manager's registered owner, and a participant manager now forwards the served subject of every caller resume and answer, which the host checks against the run's owner and the caller's live issuance; a legacy-rail resume is refused. The issuing host subscribes to those resume and answer request subjects itself and issues for a forwarded one only when it observed that request, only once, and only for the run a resume's envelope names or the endpoint and amendment an answer's envelope names, and never for a request bound to another manager instance or epoch or declaring another class or pinning another contract than the manager registered for that command. Every answering operator issuance must carry that served subject, and an amendment's carries `answers.amend: true`, which the host accepts only for a pause settled with an accepted answer, so `cotal run amend` works on a participant manager. A user caller starts, resumes and answers runs only on the participant manager that user registered, and a static caller keeps its admission there. A managed seat's manager call keeps the legacy rail when the broker refuses its accepted-row read, which surfaces as a request error caused by the permission violation. Revoking or re-granting the actor makes its issuances dead at the next resolution. New exports: `connectionAcceptedToken`, `actorLedgerSource`, `actorLedgerSourceBucket`, `parseActorLedgerSource`, `issuedUserCaller` and `isDerivedOwner` in core, and `ledgerActorSourceIsLive` and `UserCallerIssuer` in auth. `manager-caller` joins the issuable profiles, and the `issuer` profile gains the per-key read of the accepted store. SPEC §13.15 gains a **User-auth issuance** paragraph and §14.8 a **User-auth runs** paragraph, both insertions; `docs/design/user-auth-run-start.md` records the path, and `docs/cli.md`, `docs/workflows.md` and `docs/run-a-mesh.md` describe it. `docs/run-a-mesh.md` also says the stock auth service refuses managed-agent enrollment and retirement preparation for a host platform to intercept.

### Patch Changes

- Updated dependencies [62ebc6b]
- Updated dependencies [22e210a]
- Updated dependencies [cb6a0bf]
- Updated dependencies [5738154]
- Updated dependencies [101c9b0]
- Updated dependencies [9d5cc09]
- Updated dependencies [c975258]
  - @cotal-ai/core@0.63.0
  - @cotal-ai/workspace@0.63.0

## 0.62.0

### Minor Changes

- bcf66d6: Add a delegated user intent: SPEC §13.16, a design record, and the host decisions it needs. A signed-in user admits one launch or one retirement on the host's authenticated route, and a platform control holder consumes that intent once from its current registration, epoch, assignment revision and lifecycle. `@cotal-ai/core` adds the closed request types and parsers for the user's intent and the holder's execution, `parseRemoteDelegatedUserIntentExecutionResult`, and `resolveReadAcl`, the read-list resolution `provisionAgentDurables` already used. `@cotal-ai/auth` adds `authorizeDelegatedUserIntentAdmission` and `authorizeDelegatedUserIntentExecution`, the record, pin and flight types, `delegatedUserIntentHoldsAlias` and `joinOrStartDelegatedUserIntent`, `AuthServiceHandle.observeManagerGate`, which a platform composition's handle carries so the host reads the holder's gate over the context's own connection, and `AuthServiceHandle.activateManagedLifecycle`, which activates a delegated launch's lifecycle at its pinned UID before any row or durable and mints nothing, so a launch the host compensates or the user retires reaches the terminal barrier even when its agent never exchanged. Admission derives nothing from the request: it takes the owner the host derived from the verified IdP subject, requires `spawn` on the user's own fresh ledger row, binds the account's current platform assignment and the holder's open gate, and dry-runs the envelope walk from the user's principal over the read list the writer will provision. Execution compares the request with the record and with the fresh assignment, gate epoch and registration proof, and returns the user's owner and parent for the host's writers. The holder gains no grant, no decision reads `supervise`, and the `platform-control` view's same-owner rule is unchanged. Stock dispatch refuses both kinds as `unimplemented`; a host that owns an intent store and the enrollment and retirement writers composes the decisions on its own routes. `@cotal-ai/manager` adds `remoteAuthority.executeDelegatedUserIntent`, `StartAgentOpts.delegatedIntent` and `Manager.retireDelegatedAgent`: a delegated launch takes the hosted enrollment arm with the intent's execution and refuses material under any owner but the intent's, and `retireDelegatedAgent` stops a delegated agent only after the host confirms `retired: true` for its exact target and operation id. A delegated agent's name, including one whose launch failed at any step after the host's enrollment answer, stays held until then.
- 231d226: A platform composition can now ask whether its assigned control manager is serving. With the `platformControl` input, `startAuthService` returns a handle with `platformControlReadiness(instanceId)`, which answers that manager instance's `status` reply and refuses any instance the current assignment does not name, or one whose gate another owner holds. The auth context reads over its own connection, whose grant is that instance's `describe` and `status` and its own reply rail. The connection renews in process like the context's other connections and never leaves it, so a pooled control host no longer needs a human or operator credential, a per-read control instrument, or the manager's process id to tell whether the manager is up.

### Patch Changes

- Updated dependencies [bcf66d6]
- Updated dependencies [97a2382]
- Updated dependencies [877909b]
- Updated dependencies [5ef9a67]
- Updated dependencies [565036c]
- Updated dependencies [9236a12]
- Updated dependencies [b36bebf]
  - @cotal-ai/core@0.62.0
  - @cotal-ai/workspace@0.62.0

## 0.61.0

### Minor Changes

- 1eca3e0: `startAuthService` takes an optional `publicFace` input with the CLI's public face settings (`port`, `url`, `trustedProxy`, `advertisedServer`, `agentProvisioningUrl`) and checks them by the CLI's rules. An embedded context can now serve the public exchange, JWKS and discovery bundle, and its handle carries `publicUrl`. The handle also carries the per-start `cap` that `runAuthService` writes to `auth-service.json`, so a host can call its own loopback host actions. A public face without a port refuses to start. The new `PublicFaceInput` type names the input.

### Patch Changes

- @cotal-ai/core@0.61.0
- @cotal-ai/workspace@0.61.0

## 0.60.0

### Minor Changes

- 6ca4d8e: Add the platform control authority: a closed `platform-control` view, beside the unchanged human `manager-service` view, that lets a host platform run one pooled control manager per assigned account without a human session (SPEC §13.1, §13.6, §13.9). `startAuthService` takes an optional `platformControl: { observeAssignment }` input, and the returned handle then carries `platformControlAuthority`, a typed in-process door served on no listener. It issues the existing manager-service request family under a host-derived `p_` platform owner (`platformControlOwner`), reads the backend's assignment fresh on every call, reuses the registration proof, process epoch and all-duty renewal unchanged, confines maintenance to the assigned instance, and refuses `prepare` and `activate` while a named predecessor manager is still registered. It refuses IdP tokens, another account, a stale assignment, another owner's instance, unknown fields (a nested `session` field included) and the managed-agent kinds. `@cotal-ai/core` adds the `PlatformControlAuthorityRequest`, `PlatformControlInnerRequest`, `PlatformControlAuthorityResult` and `PlatformControlAssignment` types, the `p_` owner grammar, and an opt-in `allowPlatform` on the principal owner checks and on CONNZ attribution (`principalFromConnz`). Only the platform family's own boundaries opt in: the issuance gate row, the credential holder row, the eviction and liveness sweeps with the delivery daemon's executors, the manager goal-index scanner, the run driver caller, and, for the platform holder only, the retirement target, retained-validation target and admin caller parsers. The membership feed and the message drop guards still refuse a `p_` owner. Presence has no owner check, so a platform endpoint's roster card appears under its `p_` owner. `startAuthService` also forwards a trusted-host `standingRenewableTtlSeconds` to the authority plane. The human remote-supervision path is unchanged.

### Patch Changes

- 9f22cf0: The public exchange suite (`smoke:remote-exchange:live`) now has a mutation fixture, `implementations/auth/smoke/mutations/remote-exchange.json`, for its security cells: the capless loopback 401 that pairs the public 200, the per-peer refusal throttle, a valid credential still minting from a throttled key while a refusal's reason is withheld, and the one sentence an unknown agent and a wrong secret share. Its per-peer isolation and budget-separation cells now probe with a refused exchange and require its own 401 sentence. They probed with a valid credential, which mints even from a full bucket, so they stayed green with every peer sharing one bucket and with public refusals charging the loopback budget. Service behaviour is unchanged.
- Updated dependencies [3b616a2]
- Updated dependencies [6ca4d8e]
  - @cotal-ai/core@0.60.0
  - @cotal-ai/workspace@0.60.0

## 0.59.0

### Minor Changes

- 70bcfe3: Breaking: `cotal actor grant` no longer turns an omitted ACL flag into the wide default, so a bare grant that used to succeed now needs `--full`. A grant must name `--scope`, `--allow-subscribe` and `--allow-publish`, or pass `--full` to take `spawn,role:default`, `>` and `>` for the ones left off. Otherwise it refuses, writes nothing, and prints both forms. Dropping one flag from a narrow event-plane reader grant used to mint a row that read or posted to every channel, or could spawn, with a success line as the only sign. The hints printed by `cotal login`, `cotal status`, `actor list` and the not-granted refusal now include `--full`.
- c389563: Hosted runtime create and status for managed agents. Core adds the closed `manager-managed-agent-runtime-create` and `manager-managed-agent-runtime-status` kinds on the manager-service-authority transport, with parsers that refuse any unknown top-level or target field, including `providerRef`, `handle`, and `name`. Core also adds a result builder and binder whose `state`, `readiness`, and optional `retirementPhase` come from closed sets. The auth service adds `authorizeRemoteManagedAgentRuntimeCreate` and `authorizeRemoteManagedAgentRuntimeStatus`. Each applies the enrollment door's gate, epoch, and proof checks, reads `supervise` from the manager actor's own ledger row, and returns only `{ owner, instanceId, actor, target }`. The loopback verify-enrollment door serves both kinds, and stock dispatch refuses them with `unimplemented`. The manager client adds `remoteManagedAgentRuntimeRequest` and `remoteManagedAgentRuntimeState`. The enrollment result gains an optional, display-only `runtimeIntent: { state: "reserved" }`, which older hosts omit and the manager never treats as authority.

### Patch Changes

- 5bec8b2: `cotal attach` now opens a seat's session on a user-auth mesh. The CLI presents its bearer identity together with the session grant to the auth service's exchange, which issues a `session-caller` view bearer only after it confirms, against the redeemed `session.<id>` row and the serving manager gate, that this owner and actor hold that session. The callout re-checks the same row and mints the same `session-caller` rails with the grant's expiry that the static path mints. No local seed is read or written.
- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.
- efe37a9: A remote manager whose authority request is refused by an older host, for a field that host's auth service does not know, now reports version skew. After the host's reason, the refusal names the manager's Cotal version and the field, and says the manager needs a host at that version or later. This covers every manager-authority request, including the all-duty renewal and hosted-run admission. The field is still sent.
- aa12a1a: Gate reconciliation no longer scales with credential family size. `cotal reconcile-gate`, manager boot self-heal and remote manager maintenance revoke the family's ledger rows 16 at a time, then verify-evict every distinct holder in one shared scan, KICK and verify sweep through the new `evictPrincipals` delivery-admin verb instead of one connection and one sweep per holder. The sweep keeps up to 16 KICK requests in flight, so a family whose holders are still connected no longer pays one broker round trip per connection. Holders a sweep verifies are still recorded durably when another holder is not verified, and an interrupted sweep records none.
- Updated dependencies [70bcfe3]
- Updated dependencies [1cf7f72]
- Updated dependencies [5bec8b2]
- Updated dependencies [6c01470]
- Updated dependencies [cfc3b95]
- Updated dependencies [b669a73]
- Updated dependencies [350c87b]
- Updated dependencies [608f5f4]
- Updated dependencies [43c4179]
- Updated dependencies [4a12111]
- Updated dependencies [569cb6f]
- Updated dependencies [b4c69bf]
- Updated dependencies [f485c49]
- Updated dependencies [5f13124]
- Updated dependencies [fb1bc26]
- Updated dependencies [c389563]
- Updated dependencies [06f48f4]
- Updated dependencies [eb2681e]
- Updated dependencies [fb1bc26]
- Updated dependencies [438e9ed]
- Updated dependencies [446ed23]
- Updated dependencies [15c16ff]
- Updated dependencies [8ce6be3]
- Updated dependencies [08194ec]
- Updated dependencies [aa12a1a]
- Updated dependencies [d90f9f2]
- Updated dependencies [499bd8a]
- Updated dependencies [569cb6f]
- Updated dependencies [d0b1da3]
- Updated dependencies [37075a2]
- Updated dependencies [8d8d69a]
- Updated dependencies [c7bfc2d]
- Updated dependencies [6145abc]
  - @cotal-ai/workspace@0.59.0
  - @cotal-ai/core@0.59.0

## 0.58.0

### Minor Changes

- 95ae645: The auth retirement rail is a conforming registered endpoint with a describable contract. The requester calls it through the generic client in the exact target mode. A legacy body is refused as unsupported-version.

### Patch Changes

- 274c783: Start the bootstrap membership renewal fixture with a genuinely expired credential and verify broker refusal before renewal. This avoids depending on different JWT bytes when two fresh issuances occur in the same wall-clock second. Keep the native renewed-credential, stable-identity and broker-acceptance checks, with explicit mutation controls.
- 2cb1d72: Add `startAuthService`, an account-scoped auth-service context with readiness, drain and close that installs no process signal handlers, never exits the process and never selects a root from the working directory. `openAuthAuthorityPlane` now takes its local manager identity as an explicit `localManager` input instead of reading it from the cwd-selected root.
- 7c54825: Distinguish native consumer deletion acknowledgments and observed disappearance from uniquely attributable removals. Refuse live KV CAS successors, preserve exact-target INFO grants, and propagate unknown uniqueness through Manager reconciliation. Count ACL and membership rows removed by a competing purge as observed disappearances, not prior absence or this caller's deletion.
- 397bc60: Deprovisioning returns truthful bounded resource accounting distinguishing deleted resources from absent no-ops across repeated teardown attempts. Key existence and tombstone state are verified through exact Direct Get checks before purging KV keys, ensuring repeated deprovisioning reports zero deleted entries. Partial broker failures record refused resources and raise DeprovisionError with partial accounting rather than discarding earlier progress.
- 7b3924c: Retire a lifecycle's durable membership rows through target-pinned exact-key grants. Complete inventory derives channels from validated native keys, including wildcard-covered and unnamed channels, so unreadable values cannot hide rows from cleanup. An unavailable inventory retains undiscovered rows and holds retirement pending retry. Other principals and successor lifecycles remain untouched. Retirement fixtures now use complete zero-row responses only for empty synthetic inventories, and the user-mode test verifies held retirement until genuine delivery returns.
- 59672dd: Register the remaining hosted-runtime smoke entrypoints in stable CI fragments and report native assertion counts through canonical completion markers. Refresh the explicit-TLS call-site census. Make the resume fixture retain its first successful held-slot observation or require durable completion with a new epoch, and exercise completion before the probe as a separate regression gate.
- 1721738: Support signerless manager run hosting through typed host admission, initial-attempt and renewal operations. Renew the complete standing credential family while preserving held identities, serve epochs and last-good credentials on refusal. Keep pooled managers off local PTY launch paths and enforce the execution host boundary. Update the native lifecycle and mutation checks for these paths.
- Updated dependencies [0589316]
- Updated dependencies [59a7e64]
- Updated dependencies [95ae645]
- Updated dependencies [fba1537]
- Updated dependencies [576f622]
- Updated dependencies [2457692]
- Updated dependencies [ee6de5d]
- Updated dependencies [e9ef5b3]
- Updated dependencies [7c54825]
- Updated dependencies [2c31f95]
- Updated dependencies [397bc60]
- Updated dependencies [7b3924c]
- Updated dependencies [1721738]
  - @cotal-ai/core@0.58.0
  - @cotal-ai/workspace@0.58.0

## 0.57.0

### Patch Changes

- Updated dependencies [e7c702a]
- Updated dependencies [6f64bcc]
- Updated dependencies [42448fa]
- Updated dependencies [33357d9]
  - @cotal-ai/core@0.57.0
  - @cotal-ai/workspace@0.57.0

## 0.56.1

### Patch Changes

- Updated dependencies [6b76946]
  - @cotal-ai/core@0.56.1
  - @cotal-ai/workspace@0.56.1

## 0.56.0

### Patch Changes

- ac53a09: `cotal update` no longer reads a remote user mesh's manager for continuity, since that manager runs
  under another install and its exchange's answer cannot change the local install; the mesh is named
  and skipped, and the install proceeds. A refused remote exchange that supplies no reason now says
  the face withheld it instead of presenting the HTTP status as the reason (#2158).
- Updated dependencies [e506040]
- Updated dependencies [8dc7c92]
- Updated dependencies [99cad7b]
- Updated dependencies [1218786]
- Updated dependencies [ef8889d]
  - @cotal-ai/core@0.56.0
  - @cotal-ai/workspace@0.56.0

## 0.55.0

### Minor Changes

- 92ae52c: Add a loopback door, `POST /managed-lifecycle/retire` (`MANAGED_RETIRE_PATH`), that lets a host finish a managed agent's terminal retirement when the remote manager that should request it is gone. It carries the interactive door's guards, requires the managed grant to be revoked at that lifecycle first, and runs the rail's `managedRetirementOpId(uid)` operation. The rail and the door share one in-process flight, so they never execute the same retirement twice.
- 2e13607: Let a remote participant supervisor spawn and terminally release a HOST-OWNED managed agent (#1972). A registered participant holds no ledger writer, no JetStream provisioner, and no signing seed, so `cotal spawn <actor> -d --on <instanceId>` previously failed in auth preflight and a despawn refused outright.

  `@cotal-ai/core` adds the two closed wire operations and their parsers: `manager-managed-agent-enrollment` and `manager-managed-agent-prepare-retirement`. An enrollment carries the SHA-256 digest of the agent's standing actor token and never the token, and carries no lifecycle UID at all; a prepare-retirement's `opId` must be `managedRetirementOpId(target.lifecycleUid)`.

  `@cotal-ai/auth` adds `authorizeRemoteManagedAgentEnrollment` and `authorizeRemoteManagedAgentPrepareRetirement`, which require `supervise` at the caller instance's current open manager gate with the host-issued registration proof, plus the loopback door `POST /manager-service-authority/verify-enrollment` (`VERIFY_ENROLLMENT_PATH`) that a host platform calls for the decision while it owns every write. The door derives the caller's scope from the local ledger rather than the request body. `dispatchManagerAuthorityRequest` refuses both kinds with `unimplemented`, since stock owns no such storage, and the provider gains the `enrollRemoteManagedAgent` and `prepareRemoteManagedAgentRetirement` clients.

  `@cotal-ai/manager` adds the `remoteAuthority.enrollManagedAgent` hook and takes it in `provisionUserAgent`: the participant generates the actor token, writes it at 0600 before the request, sends only the digest, adopts the HOST's chosen lifecycle UID, and launches `agent-bearer --exchange-url`. `prepareAgentRetirement` now performs the host release instead of throwing.

### Patch Changes

- 84e0175: The bare-grant default is described as `spawn,role:default` everywhere it is described, and the launch smoke asserts the full scope.
- e4f1d2d: A managed grant without a lifecycle uid is refused at the ledger instead of being minted one.
- f7f23d3: The user-spawn smoke grades the remedy's route selector in its own cell, so the two remedy mutants are held by two cells.
- Updated dependencies [888e9bc]
- Updated dependencies [810814b]
- Updated dependencies [8472dc3]
- Updated dependencies [f272f71]
- Updated dependencies [a83dd80]
- Updated dependencies [db9a969]
- Updated dependencies [d284ee6]
- Updated dependencies [4f48629]
- Updated dependencies [2e13607]
- Updated dependencies [d3d6742]
- Updated dependencies [fd58782]
- Updated dependencies [357af9f]
  - @cotal-ai/core@0.55.0
  - @cotal-ai/workspace@0.55.0

## 0.54.0

### Patch Changes

- b4317fd: Add a short-lived manager-caller view that binds user-auth control requests to one live manager instance on the instance rail.
- Updated dependencies [e6badb8]
- Updated dependencies [34beea1]
- Updated dependencies [b4317fd]
  - @cotal-ai/core@0.54.0
  - @cotal-ai/workspace@0.54.0

## 0.53.0

### Minor Changes

- 104921c: Let remote user-auth managers renew registration executors and recover stopped or frozen manager registrations through host-scoped eviction and guarded reconciliation.

### Patch Changes

- Updated dependencies [d1f9703]
- Updated dependencies [104921c]
- Updated dependencies [83617ab]
  - @cotal-ai/workspace@0.53.0
  - @cotal-ai/core@0.53.0

## 0.52.1

### Patch Changes

- 5784ec9: Bind the user-auth service readiness wait to the daemon process, not a clock alone. A same-root `cotal up` refresh run right after a broker reload killed the old auth-service daemon used to give up at a fixed 15s while the replacement daemon it launched was still binding, then a second identical `up` succeeded: a one-shot false "auth service not ready". `ensureAuthService` now passes the pid it launched (or found live) into the provider's `ready()`, which waits past the base timeout up to 60s while that pid is provably alive, ends the wait at once when the pid exits ("exited before becoming ready"), and refuses at the bound naming the live pid, the pid record, and the service log ("alive and still starting"). `AuthServiceSpec.ready` in core gains optional `pid`/`maxWaitMs` inputs; callers that pass none keep the old clock-only behavior.
- Updated dependencies [5784ec9]
- Updated dependencies [f17791d]
  - @cotal-ai/core@0.52.1
  - @cotal-ai/workspace@0.52.1

## 0.52.0

### Patch Changes

- 50998a8: `cotal status` answers for a user-auth space whose material is a remote registry entry (a discovered space or a `meshes add --from` registration) instead of a local provisioning: the bare-status login row shows the signed-in subject from the entry's pinned IdP (grant reads as "not checkable on this machine", since the ledger runs where the space was provisioned), and `status --components` probes the manager as the signed-in login — the same credential `ps` uses — instead of minting static creds or connecting with none. A user-mode components row that cannot obtain that credential states the reason on the row (verdict `refused`), never a raw Authorization Violation. In user mode the manager row grades `serving` on the manager's own typed service answer, because the manager-lease sweep is a host credential an interactive bearer does not hold. The bare-status delivery responder axis stays `unknown` in user mode, as its comment states. Status still never static-mints on a user-auth mesh, and a signed-out machine still gets the offline "not signed in" row with the exact login command and no network round trip. Refs #1832.
- Updated dependencies [5ee8eef]
- Updated dependencies [2e7558d]
- Updated dependencies [5b2c19f]
- Updated dependencies [d69aefd]
- Updated dependencies [b3db3a2]
- Updated dependencies [c44aaf8]
- Updated dependencies [fe81419]
- Updated dependencies [93b42cd]
- Updated dependencies [a069948]
- Updated dependencies [cf5a5cb]
- Updated dependencies [ab0808c]
- Updated dependencies [6b375c8]
  - @cotal-ai/core@0.52.0
  - @cotal-ai/workspace@0.52.0

## 0.51.0

### Minor Changes

- 491e923: The public user-auth exchange now mints `channel-writer` and `channel-purger` for a signed-in
  human whose ledger row carries `admin`, so a remote owner can run `cotal channels set/default`
  and a dashboard channel delete without a loopback capability. `admin`, `purger`, `deployer`, and
  `manager-service` stay loopback-only. A managed-agent secret exchange still never mints a view.
  This is not full remote channel management: `cotal web` still asks for the read-only admin view
  at startup.
- ec8649b: Preserve the closed required-events registration policy and enforce it across discovery, launch,
  grant coverage, direct connector sessions, and trusted upgrades of existing manual registrations.

### Patch Changes

- db18070: Apply a signed-in account's space catalog to the registry under the provider's catalog lock, and
  record in the cache whether the snapshot was applied in full. A command that dies or is stopped
  while applying no longer leaves a partial registry that fresh and not-modified refreshes accept:
  the next command applies the cached snapshot again first. `prepareSpaceCatalogs` and
  `syncSpaceCatalogAfterLogin` now take the consumer's `apply`.
- a0c8a59: Discover a signed-in account's advertised spaces lazily, cache validated snapshots, and add `cotal sync` for explicit refreshes.
- f178611: Preload every persisted per-space auth-callout account when a shared broker starts, and refuse incomplete user-auth state before writing its resolver config.
- 21407fd: Allow foreground seats to redeem one-time remote user-auth enrollments, bootstrap stock mesh records, and launch without a cached human login.
- Updated dependencies [db18070]
- Updated dependencies [64d723e]
- Updated dependencies [ade42d5]
- Updated dependencies [4f153ab]
- Updated dependencies [eb65c9b]
- Updated dependencies [314a12c]
- Updated dependencies [4dd4b90]
- Updated dependencies [92a8938]
- Updated dependencies [ec8649b]
- Updated dependencies [949d4d1]
- Updated dependencies [949d4d1]
- Updated dependencies [f50e20d]
- Updated dependencies [a0c8a59]
- Updated dependencies [c18c055]
- Updated dependencies [f178611]
- Updated dependencies [21407fd]
- Updated dependencies [26d864b]
  - @cotal-ai/core@0.51.0
  - @cotal-ai/workspace@0.51.0

## 0.50.1

### Patch Changes

- Updated dependencies [c499a85]
  - @cotal-ai/core@0.50.1
  - @cotal-ai/workspace@0.50.1

## 0.50.0

### Patch Changes

- Updated dependencies [ba91ad5]
- Updated dependencies [06eccc3]
- Updated dependencies [6f248ac]
- Updated dependencies [5e23b1d]
- Updated dependencies [44cdcc2]
- Updated dependencies [6cc504b]
- Updated dependencies [87dda9f]
- Updated dependencies [fc6f0b1]
- Updated dependencies [aaedc42]
- Updated dependencies [4ab8b4b]
- Updated dependencies [fe813fe]
- Updated dependencies [55dae63]
- Updated dependencies [7df3498]
- Updated dependencies [438c629]
- Updated dependencies [a211c52]
  - @cotal-ai/workspace@0.50.0
  - @cotal-ai/core@0.50.0

## 0.49.0

### Minor Changes

- 18f3df0: Validate retained remote managed agents through the authenticated host authority service

  Remote supervisors now send the retained actor token and sentinel credential only to the manager
  authority route derived from the verified exchange origin. The host fresh-checks the interactive
  operator's `supervise` grant, the host-authenticated current manager registration proof, the open
  gate and serving epoch, the target owner, and the current retained managed row. It returns only the
  non-secret authority shape.

  The manager requires the host-issued activation receipt and independently binds every response
  coordinate and authority field to the retained inventory. Missing, malformed, substituted, stale,
  redirected, cross-origin, and widened responses fail closed.

- 6fd855f: Add a target-pinned hosted manager retirement phase that preserves host release ordering, uses the existing crash-resumable auth barrier, bounds activation to the canonical contract artifacts, and keeps remote manager maintenance on fresh host-owned admin authorization without copying host ledger state to participants.

### Patch Changes

- Updated dependencies [a9c9849]
- Updated dependencies [b0aeca4]
- Updated dependencies [348b8b7]
- Updated dependencies [9a334ae]
- Updated dependencies [18f3df0]
- Updated dependencies [9ff5c22]
- Updated dependencies [cf6ced5]
- Updated dependencies [36d1779]
- Updated dependencies [e3f2d21]
- Updated dependencies [062881a]
- Updated dependencies [159c5f0]
- Updated dependencies [c9ea091]
- Updated dependencies [5079c89]
- Updated dependencies [5395c7c]
- Updated dependencies [6fd855f]
- Updated dependencies [186fc62]
- Updated dependencies [1636927]
- Updated dependencies [dd6fea0]
- Updated dependencies [6fb1d64]
- Updated dependencies [b00f3c1]
- Updated dependencies [13f29e1]
  - @cotal-ai/core@0.49.0
  - @cotal-ai/workspace@0.49.0

## 0.48.2

### Patch Changes

- @cotal-ai/core@0.48.2
- @cotal-ai/workspace@0.48.2

## 0.48.1

### Patch Changes

- @cotal-ai/core@0.48.1
- @cotal-ai/workspace@0.48.1

## 0.48.0

### Patch Changes

- Updated dependencies [b6c843f]
  - @cotal-ai/core@0.48.0
  - @cotal-ai/workspace@0.48.0

## 0.47.1

### Patch Changes

- @cotal-ai/core@0.47.1
- @cotal-ai/workspace@0.47.1

## 0.47.0

### Patch Changes

- 0855cb7: Grade each ambient `process.env` spread on its own, and strip `COTAL_` from the user-spawn auth-service child.
  - @cotal-ai/core@0.47.0
  - @cotal-ai/workspace@0.47.0

## 0.46.0

### Patch Changes

- Updated dependencies [9d745af]
- Updated dependencies [18a0024]
  - @cotal-ai/core@0.46.0
  - @cotal-ai/workspace@0.46.0

## 0.45.0

### Patch Changes

- Updated dependencies [299a353]
- Updated dependencies [38d7bb7]
  - @cotal-ai/core@0.45.0
  - @cotal-ai/workspace@0.45.0

## 0.44.0

### Patch Changes

- @cotal-ai/core@0.44.0
- @cotal-ai/workspace@0.44.0

## 0.43.0

### Patch Changes

- Updated dependencies [890d08a]
- Updated dependencies [e5412a1]
- Updated dependencies [7ff0c21]
  - @cotal-ai/core@0.43.0
  - @cotal-ai/workspace@0.43.0

## 0.42.0

### Patch Changes

- Updated dependencies [a87709c]
  - @cotal-ai/core@0.42.0
  - @cotal-ai/workspace@0.42.0

## 0.41.4

### Patch Changes

- @cotal-ai/core@0.41.4
- @cotal-ai/workspace@0.41.4

## 0.41.3

### Patch Changes

- Updated dependencies [436f7d4]
  - @cotal-ai/core@0.41.3
  - @cotal-ai/workspace@0.41.3

## 0.41.2

### Patch Changes

- @cotal-ai/core@0.41.2
- @cotal-ai/workspace@0.41.2

## 0.41.1

### Patch Changes

- @cotal-ai/core@0.41.1
- @cotal-ai/workspace@0.41.1

## 0.41.0

### Patch Changes

- Updated dependencies [de258fb]
- Updated dependencies [bac1e00]
- Updated dependencies [5ec7feb]
  - @cotal-ai/core@0.41.0
  - @cotal-ai/workspace@0.41.0

## 0.40.0

### Patch Changes

- @cotal-ai/core@0.40.0
- @cotal-ai/workspace@0.40.0

## 0.39.1

### Patch Changes

- @cotal-ai/core@0.39.1
- @cotal-ai/workspace@0.39.1

## 0.39.0

### Patch Changes

- Updated dependencies [2277e28]
  - @cotal-ai/core@0.39.0
  - @cotal-ai/workspace@0.39.0

## 0.38.0

### Patch Changes

- Updated dependencies [21d9552]
  - @cotal-ai/workspace@0.38.0
  - @cotal-ai/core@0.38.0

## 0.37.0

### Minor Changes

- 9021896: Make the runtime pid/log namespace per-space. The manager and delivery daemon now record themselves
  as `.cotal/manager.<spaceKey>.pid`, `.cotal/manager.<spaceKey>.log`,
  `.cotal/manager.<spaceKey>.delivery-aware`, `.cotal/delivery.<spaceKey>.pid` and
  `.cotal/delivery.<spaceKey>.log`, through the same `{space}` expansion `auth-service.<spaceKey>.pid`
  already used. The five names were root-scoped constants, so one workspace root hosted one manager and
  one delivery daemon by filename: a second space booting in the same root overwrote the first space's
  record, and every reader of that file then answered about the wrong process. `status`, `down`, `up`,
  `clean` and `spawn -f` take the space they are answering about.

  Existing single-space meshes keep working across the upgrade. Reads admit a pre-segmentation
  root-scoped record while it is the only spelling present, byte-exact, so a `cotal down` still finds
  and stops a daemon started by the previous build instead of orphaning it. Writes are always the
  canonical space-keyed name, and each start reclaims a provably dead pre-upgrade record first, so an
  ordinary upgrade does not leave both spellings behind. A live pre-upgrade daemon is refused rather
  than overwritten, and both spellings present is reported as ambiguous rather than guessed.

  A folder-wide command reads its space off the runtime records the folder holds. `resolveRuntimeSpace`
  decodes the space out of the record filenames and prefers a space whose record is running over dead
  residue; two spaces running under one root throws and names both. The previous read came from the
  `.cotal/auth` account records, which an open mesh (`broker: { auth: false }`) never writes, so a bare
  `cotal down` in such a folder answered with the default space and walked past its own manager once the
  records became space-keyed.

  `MANAGER_PIDFILE` and `MANAGER_DELIVERY_AWARE_MARKER` move from `pid.ts` to `local-process.ts` and
  are now `{space}` templates; both are still exported from the package index. `RESERVED_COTAL_CHILDREN`
  no longer lists the five root-scoped runtime names.

### Patch Changes

- 9ff2363: Fix the boot crash-resume so a retirement whose head terminal never landed is resumed at the next auth-service boot. A crash between the barrier's last two durable writes (the gate terminal, then the head terminal) left the gate retired by the operation while the alias head stayed `retiring` — non-current and not replaceable per SPEC 13.1 — and the boot's owed-ness check, which read the gate alone, skipped that intent on every boot. The alias could never mint and could never be replaced. Owed-ness now reads the gate AND the alias head: a retirement whose gate terminal landed by its own operation resumes exactly while that operation's uid still owns a non-terminal head, re-entering the same barrier so only the head tail is finished (nothing past the gate terminal is re-revoked or re-drained); a retired head at the uid and a successor's head are the completed cells and stay skipped. A same-op despawn retry already repaired this state through the retire-lifecycle rail; the boot path was the dead letter. Adds a mutation-proofed smoke that stages the crash window deterministically and proves both repair triggers.
- 0d45f44: Reached manager-surface smokes read count, revision, and names from the shipped cluster document. The resolve-rtt probe asserts injected-wait occupancy, not wall-clock versus count times RTT.
- Updated dependencies [e5e68ed]
- Updated dependencies [c31de91]
- Updated dependencies [d4779db]
- Updated dependencies [6926b34]
- Updated dependencies [d2c0fd3]
- Updated dependencies [7e45495]
- Updated dependencies [135ddaf]
- Updated dependencies [e703873]
- Updated dependencies [6c1cefe]
- Updated dependencies [00ac9d9]
- Updated dependencies [c09d750]
- Updated dependencies [b20644b]
- Updated dependencies [74c9a1b]
- Updated dependencies [bfd650c]
- Updated dependencies [e6c6947]
- Updated dependencies [b36bf50]
- Updated dependencies [3cc980d]
- Updated dependencies [9021896]
- Updated dependencies [d94b617]
- Updated dependencies [eb3b429]
- Updated dependencies [17046ac]
- Updated dependencies [b7b932e]
- Updated dependencies [8eff985]
- Updated dependencies [b88edd9]
- Updated dependencies [063151b]
  - @cotal-ai/core@0.37.0
  - @cotal-ai/workspace@0.37.0

## 0.36.0

### Patch Changes

- Updated dependencies [7c5995b]
  - @cotal-ai/core@0.36.0
  - @cotal-ai/workspace@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [4919a53]
  - @cotal-ai/workspace@0.35.0
  - @cotal-ai/core@0.35.0

## 0.34.0

### Patch Changes

- de00f4a: Retire an interactive actor lifecycle through the local auth authority plane before `cotal actor grant` rotates it or `actor revoke` removes it, so copied bearers are invalidated and later grants can create a real successor.
- Updated dependencies [22c3182]
  - @cotal-ai/core@0.34.0
  - @cotal-ai/workspace@0.34.0

## 0.33.9

### Patch Changes

- @cotal-ai/core@0.33.9
- @cotal-ai/workspace@0.33.9

## 0.33.8

### Patch Changes

- @cotal-ai/core@0.33.8
- @cotal-ai/workspace@0.33.8

## 0.33.7

### Patch Changes

- Updated dependencies [576ac7d]
- Updated dependencies [7119b4c]
  - @cotal-ai/core@0.33.7
  - @cotal-ai/workspace@0.33.7

## 0.33.6

### Patch Changes

- @cotal-ai/core@0.33.6
- @cotal-ai/workspace@0.33.6

## 0.33.5

### Patch Changes

- @cotal-ai/core@0.33.5
- @cotal-ai/workspace@0.33.5

## 0.33.4

### Patch Changes

- Updated dependencies [1858932]
  - @cotal-ai/core@0.33.4
  - @cotal-ai/workspace@0.33.4

## 0.33.3

### Patch Changes

- @cotal-ai/core@0.33.3
- @cotal-ai/workspace@0.33.3

## 0.33.2

### Patch Changes

- Updated dependencies [ffdde4d]
  - @cotal-ai/core@0.33.2
  - @cotal-ai/workspace@0.33.2

## 0.33.1

### Patch Changes

- @cotal-ai/core@0.33.1
- @cotal-ai/workspace@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [ba74c84]
  - @cotal-ai/core@0.33.0
  - @cotal-ai/workspace@0.33.0

## 0.32.0

### Patch Changes

- @cotal-ai/core@0.32.0
- @cotal-ai/workspace@0.32.0

## 0.31.0

### Patch Changes

- Updated dependencies [4ef59c3]
  - @cotal-ai/core@0.31.0
  - @cotal-ai/workspace@0.31.0

## 0.30.2

### Patch Changes

- @cotal-ai/core@0.30.2
- @cotal-ai/workspace@0.30.2

## 0.30.1

### Patch Changes

- Updated dependencies [aea08f9]
  - @cotal-ai/core@0.30.1
  - @cotal-ai/workspace@0.30.1

## 0.30.0

### Minor Changes

- ef01887: Add closed, host-issued remote manager-service authority for registered user-auth participants. It requires the dedicated `supervise` scope, restricts manager registration and credentials to one owner and opaque instance, and uses a lifecycle-bound prepare, activate, and renew flow with fail-closed renewal and same-owner descendant provisioning.

### Patch Changes

- 6d03de0: The public exchange face no longer refuses a request that would have succeeded. The
  refused-exchange throttle was enforced before the request body was read, so a full bucket denied
  every request from that peer key, including callers holding a valid IdP JWT or actor token. On
  the public face the default peer key is the socket address, so in the reverse-proxy topology the
  docs recommend, every client shares one bucket and thirty unauthenticated POSTs denied the
  public mint path for a rolling minute. The gate is now evaluated up front but enforced only on a
  genuine credential failure, so a throttled peer still mints with a valid credential while a
  failed exchange is answered 429 rather than its specific reason.
- c6db901: The auth provider name is one exported constant shared by the provider and the discovery bundle, and the seam between the served document and the consumer that registers from it is now tested live.

  The auth-service's public face serves `/.well-known/cotal-mesh`, and that document is exactly what
  `cotal meshes add --from <origin>` fetches and registers from. The document's shape was fixed
  separately; what was still held only by agreement is the provider NAME. It appeared as a bare
  `"cotal"` literal at three sites, two of which are the two ends of one contract: the name the
  registered `AuthProvider` answers to, and the name the served document advertises. A document naming
  a provider other than the one serving it parses cleanly — the consumer requires a provider name, not
  any particular one — and registers an entry that resolves to nothing. Those sites now read a single
  exported `AUTH_PROVIDER_NAME`.

  The regression guard lives at the composition root (`bin/smoke/discovery-bundle-consumable`), which
  is the only tier permitted to import both the auth daemon and the CLI's consumer — the seam the
  original defect hid behind is precisely the boundary those two packages may not cross directly. It
  starts a real auth-service against a real broker and IdP, fetches the document over the wire, and
  hands the raw bytes to the shipped `checkUserBundle`. Nothing in it constructs the shape it hopes to
  see. That crossing is the part that had never existed: both sides had passed review because each
  side's own tests build the shape that side expects, so the producer's smoke asserted the fields it
  had just written and the consumer's smoke fed itself a hand-written fixture.

  The provider-name cell compares the served name against `cotalAuthProvider.name` — the registered
  provider's own identity — rather than against a string the test also chose, so it grades the outcome
  (the two names agree) instead of the mechanism (both sites read one constant). Grading the mechanism
  would pass a tree where both sites moved together, which is the failure this is for.

  Scope, stated exactly: this unifies the provider name and proves the served document parses. It does
  not change the document's shape or its fields, and registration applies further gates after that
  parse — `checkServer`, TLS intent, and the dial policy on the bundle's `server` — so a deployment
  that cannot publish an honestly dialable broker coordinate is still not registrable, and nothing
  here weakens those gates or invents a coordinate to satisfy them.

- Updated dependencies [0e673ff]
- Updated dependencies [569f4d3]
- Updated dependencies [b282f70]
- Updated dependencies [0323f5b]
- Updated dependencies [ef01887]
- Updated dependencies [196dddb]
  - @cotal-ai/core@0.30.0
  - @cotal-ai/workspace@0.30.0

## 0.29.2

### Patch Changes

- Updated dependencies [8531c13]
  - @cotal-ai/core@0.29.2
  - @cotal-ai/workspace@0.29.2

## 0.29.1

### Patch Changes

- @cotal-ai/core@0.29.1
- @cotal-ai/workspace@0.29.1

## 0.29.0

### Minor Changes

- 1f025c3: `cotal spawn` works against a mesh registered from a remote bundle. A user-mode
  agent's credentials must be granted where the space's signer lives, so a laptop
  spawn previously refused with a message about missing local material. A mesh may
  now advertise an agent-provisioning endpoint in its discovery bundle
  (`cotal up --agent-provisioning-url <https://…>`, carried as
  `userAuth.endpoints.agentProvisioningUrl`); spawn POSTs the operator's login
  bearer there, lands the returned material 0600, and runs the same bearer
  preflight before launch. A remote mesh that advertises none now refuses by
  naming that fact and the operator's remedy, instead of blaming absent local
  state. The endpoint is https-only (it receives the login bearer) and redirects
  are refused, matching the registration fetch discipline.

  The login proof itself never crosses the CLI package: the provisioning POST is
  a new optional `AuthProvider.postAgentProvisioning` seam on core's provider
  interface, implemented by `@cotal-ai/auth` — the CLI keeps its no-auth-import
  boundary.

  Also fixes `finalizeUserBundleEndpoint`, which replaced the bundle's endpoints
  object and would have dropped any sibling field the composer set.

### Patch Changes

- Updated dependencies [1f025c3]
  - @cotal-ai/core@0.29.0
  - @cotal-ai/workspace@0.29.0

## 0.28.2

### Patch Changes

- Updated dependencies [53f66c2]
  - @cotal-ai/core@0.28.2
  - @cotal-ai/workspace@0.28.2

## 0.28.1

### Patch Changes

- Updated dependencies [2a383fe]
  - @cotal-ai/core@0.28.1
  - @cotal-ai/workspace@0.28.1

## 0.28.0

### Minor Changes

- 1f44ca6: Add an optional reverse-proxy-facing auth exchange listener with generated mesh discovery, credential-based public proof, isolated throttling, and `cotal up --user-auth` configuration.
- 716f97c: The public exchange face's /.well-known/cotal-mesh bundle is now actually consumable by
  `cotal meshes add --from`: the trust pins ride a `userAuth` arm (provider "cotal", idp pins,
  pinned exchange endpoint) exactly as `checkUserBundle` records them, instead of the flat
  idp/endpoints shape the consumer refused. New `--advertised-server <url>` on `cotal up` /
  `auth-service` (with `--exchange-public-port`) sets the broker address the bundle advertises —
  what participants dial through the reverse proxy (e.g. wss://…/mesh-ws) — instead of the
  loopback/LAN address the callout itself dials.
- e26f4d1: Allow an already-granted managed agent to refresh its bearer through a pinned HTTPS public exchange URL without local auth-service state or capability material.
- 44738b2: A remotely-registered user mesh now connects with stock cotal end to end, including over a websocket broker address.

  `cotal meshes add <space> --from <url>` already landed a complete remote trust
  position (IdP pins, public exchange URL, sentinel creds); the auth provider now
  CONSUMES it at connect when no local user-auth material exists: login session →
  fresh IdP JWT → the pinned exchange's capless public face → bearer + the
  registration-landed sentinel. Nothing is discovered at connect time, the
  transport rule (HTTPS, loopback-literal http only, names get no exception) is
  checked before the IdP round trip, and every refusal names its exact remedy.

  Brokers published through an HTTPS edge are dialable as `wss://host/path`:
  core picks the websocket transport by scheme at every dial site (endpoint,
  reachability, probe), `hostPort` defaults ws/wss to the web's ports, and
  `join-target` classifies `wss://` as TLS-bearing (the handshake is the
  transport's own) while `ws://` gets exactly the plaintext fences `nats://`
  gets. The canonical server string keeps the URL path — behind an edge the
  path is part of the broker's address.

### Patch Changes

- Updated dependencies [09b6a3b]
- Updated dependencies [b8ee849]
- Updated dependencies [9216d21]
- Updated dependencies [86f6b10]
- Updated dependencies [a84cb62]
- Updated dependencies [45db9f8]
- Updated dependencies [e377c7b]
- Updated dependencies [44738b2]
  - @cotal-ai/core@0.28.0
  - @cotal-ai/workspace@0.28.0

## 0.27.0

### Patch Changes

- Updated dependencies [900f630]
  - @cotal-ai/workspace@0.27.0
  - @cotal-ai/core@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies [aa1fe5f]
  - @cotal-ai/workspace@0.26.0
  - @cotal-ai/core@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [636b4b8]
- Updated dependencies [c83e600]
- Updated dependencies [b501ec5]
- Updated dependencies [a087c2b]
- Updated dependencies [0b602e4]
- Updated dependencies [34caaf4]
- Updated dependencies [8e38835]
- Updated dependencies [6959679]
  - @cotal-ai/core@0.25.0
  - @cotal-ai/workspace@0.25.0

## 0.24.0

### Patch Changes

- Updated dependencies [b7cc4fa]
  - @cotal-ai/core@0.24.0
  - @cotal-ai/workspace@0.24.0

## 0.23.0

### Patch Changes

- Updated dependencies [5634356]
  - @cotal-ai/workspace@0.23.0
  - @cotal-ai/core@0.23.0

## 0.22.0

### Patch Changes

- dfad94f: Fix two refusals that told an operator to run a grant which silently widened the row

  `cotal actor grant` is an upsert of the WHOLE row. Every flag the operator does not name is filled
  from the wide default: `>` read, `>` post, `spawn,role:default` scope. Two refusals printed a
  re-grant that named `--scope` and nothing else, so following either one reset the row's channel ACLs
  to everything.

  The elevated-view refusal is the sharper of the two. Asked for a view the grant lacks, it printed
  `cotal actor grant <actor> --owner <owner> --scope <current+needed>` and called that "the upsert
  replaces the scope list". An operator adding one view to a deliberately narrow row reset that row's
  read and post sets to `>` and `>` in the same paste, and the same sentence sent them to
  `cotal actor list` to confirm, where the widened row reads as confirmation that it worked. The row
  is a human operator's, and the ACL is minted fresh at every connect, so it takes effect on the next
  one with no restart.

  The missing-spawner refusal has the longer reach. Repairing a broken delegation chain, it printed
  `cotal actor grant <actor> --owner <owner> --scope spawn` and stopped, authoring a spawner that
  reads and posts on every channel. A spawner's own ACL is the ceiling every agent beneath it is
  attenuated against, so one pasted repair set a whole-plane ceiling for everything spawned under it
  from then on.

  The two doors now differ, on purpose. The elevated-view refusal has the row in hand, so it prints
  every field it is replacing, values included. The two delegation refusals have no row to copy from,
  so they print NO runnable command at all and name the flags and the wide default in prose instead:
  a line carrying channel values would invent them, and a line short of all three flags widens on
  paste. Both say what leaving a flag off means. `docs/cli.md` no
  longer tells a reader that a re-grant adds to the current scope, the `cotal actor grant` usage line
  now states what an omitted flag defaults to, and the two remaining hints that name a bare grant say
  that it is the full envelope, matching the wording `cotal login` already used.

  Both refusals are gated by cells that parse the service's own refusal string rather than matching a
  hardcoded command, so the text and the assertion cannot drift apart, and a mutation per site reverts
  each refusal to its shipped text and reddens that cell.

  The strings are not new. Every release from v0.11.0 to v0.21.0 carries all three, which is the whole
  life of the per-user actor ledger. Nothing about the on-disk row changes here, so no migration is
  needed, but an operator who followed either refusal should check the affected rows with
  `cotal actor list`: a widened row cannot be told from a deliberately full one, since the row records
  only when it was granted, not what it held before.

- Updated dependencies [57d3a57]
  - @cotal-ai/workspace@0.22.0
  - @cotal-ai/core@0.22.0

## 0.21.0

### Patch Changes

- Updated dependencies [4cf5f72]
- Updated dependencies [219d33c]
- Updated dependencies [9c2412c]
  - @cotal-ai/core@0.21.0
  - @cotal-ai/workspace@0.21.0

## 0.20.1

### Patch Changes

- Updated dependencies [2752fe7]
  - @cotal-ai/core@0.20.1
  - @cotal-ai/workspace@0.20.1

## 0.20.0

### Patch Changes

- @cotal-ai/core@0.20.0
- @cotal-ai/workspace@0.20.0

## 0.19.0

### Patch Changes

- Updated dependencies [48c6631]
- Updated dependencies [10d9cd6]
- Updated dependencies [a1bc784]
- Updated dependencies [a7267b3]
- Updated dependencies [ce1c248]
- Updated dependencies [5e95736]
- Updated dependencies [19931dd]
- Updated dependencies [6074c26]
- Updated dependencies [24687a3]
- Updated dependencies [17f14be]
- Updated dependencies [87c4130]
- Updated dependencies [cb9e1ad]
- Updated dependencies [c038730]
- Updated dependencies [758e1e3]
- Updated dependencies [be624af]
- Updated dependencies [8572a5d]
  - @cotal-ai/core@0.19.0
  - @cotal-ai/workspace@0.19.0

## 0.18.0

### Minor Changes

- 0ab9b4d: Move the auth plane's retirement rail off the retired `ctl` surface onto the endpoint subjects

  The auth plane served its generic "retire a lifecycle" operation on
  `ctl.auth-admin.<owner>.<actor>`, a rail the spec retires in full and states must
  not be handled. Rows written onto a deleted rail are defects rather than
  exceptions to it, so the rail moves to
  `ep.one.auth.retire-lifecycle.handle.<target triple>.<caller triple>.<nonce>`
  instead of the cut growing a carve-out.

  Two things get stronger on the way. The reply is now derived from the parsed
  request, so there is no argument through which a caller- or payload-supplied
  reply target could arrive; and the request and reply planes are disjoint, so the
  listener credential cannot express a request subject at all. The per-despawn
  requester credential now pins both its caller triple and exactly one target
  incarnation, so a leaked requester cannot be re-aimed at another lifecycle.

  Serve-time authorization additionally requires that the serve registration a
  request names belongs to the requesting principal. The previous two-token
  subject could not express the caller beyond a recyclable alias, so the rail
  accepted any registered instance's registration. This is alias-level binding:
  the registration is keyed by an id that is stable across restarts and carries no
  lifecycle uid, so a same-principal predecessor presenting the current epoch is
  still accepted.

  The spec rows also described an authorization mechanism the implementation had
  already replaced, and now describe what ships.

  This is a subject-plane migration, not a completed endpoint migration. The rail
  carries the endpoint subjects but still exchanges the pre-v0.4 request and reply
  bodies, registers no service record, serves no `describe`, and has no contract
  artifact — so a generic endpoint client can neither discover nor invoke the
  command. That gap is tracked separately, with the acceptance test being that a
  generic client can do both. The one acceptance-path hole is closed here rather
  than deferred: the request carries an id, the reply echoes it, and a reply that
  does not echo is refused, so a wrong-id success cannot clear a retirement hold.

  The requester's grant pins its target with the `handle` mode, which is normatively
  redemption-minted. This path is not: there is no issuer-signed artifact, no
  redemption step, and no lineage — the row is built directly from the minting
  manager's coordinates under root authority. It is used because it is the only
  target mode that can pin an exact incarnation, and the serve-time handler
  re-checks that triple against the current mapping. This is a documented
  deviation, not compliant handle semantics, and it is stated at the mint site and
  in the ownership matrix row. It resolves with the same tracked work as the
  envelope, since the mode and the envelope are one wire-conformance surface.

### Patch Changes

- Updated dependencies [0ab9b4d]
- Updated dependencies [208ad1f]
- Updated dependencies [665b378]
- Updated dependencies [4d14037]
- Updated dependencies [f6b8b27]
- Updated dependencies [d361951]
  - @cotal-ai/core@0.18.0
  - @cotal-ai/workspace@0.18.0

## 0.17.0

### Patch Changes

- 14ff831: Stop reading another user's live process as dead.

  Asking the kernel about a process has three answers, not two: it is there, it is gone, or it is
  there but not ours to signal (`EPERM`). A two-state probe folds the third into "gone", and the
  caller then acts on a running process as if it had died.

  The repo already had a tri-state contract that gets this right, documenting itself as "consumed
  everywhere". Two production files imported it. Sixteen other production call sites probed inline,
  and **seven of the fourteen files handled `EPERM` correctly on their own while seven did not**, so
  this was a coin flip repeated fourteen times rather than one broken helper.

  Fixed, with the wrong answer named at each site:

  | site                       | what the old probe did                                                                        |
  | -------------------------- | --------------------------------------------------------------------------------------------- |
  | `manager-proc.managerUp`   | reported no manager, so `ensureManager` starts a second one onto a live one                   |
  | `delivery-proc.deliveryUp` | same, for the delivery daemon: two daemons on one fanout                                      |
  | `auth` `agent-bearer`      | "the user-auth service is not running, restart it with `cotal up`" about a service that is up |
  | `auth` provider            | same misread on the readiness path                                                            |
  | `cli ext`                  | printed "stale pidfile" about a live extension, which is advice to delete it                  |

  Both `up` functions also parsed their pidfile with `Number.isFinite`, which admits fractional and
  out-of-range values `process.kill` throws on. They now use the contract's bounded parser.

  The contract moved from `implementations/cli/src/lib/pid.ts` to `@cotal-ai/workspace`, the widest
  tier that may hold a local-process concept. **"Consumed everywhere" was never reachable and the
  claim hid the gap:** `extensions/*` peer-depend `core` only, and a pid probe is not a wire concept,
  so reaching them would mean leaking a local concern into the standard. The two extension-side
  probes keep their own copies by construction, and the module now says so instead of overclaiming.

  Presence questions require PROOF (`=== "alive"`); only destructive questions preserve on doubt
  (`!== "dead"`, which is why `down.ts` is written that way and is untouched). An earlier revision of
  this change had the presence sites preserving too, and review reproduced what that buys: a permanent,
  silent, retry-proof false-up, where the control plane reports `running: true` three times over
  against an unreachable manager. The demonstrated defect was `EPERM` alone, and widening past it was
  unforced.

  Covered by a new broker-free suite, `smoke:pid-contract`. The errno-to-state mapping is a pure
  exported function tested exhaustively, so there is no fixture to skip: the first revision reached the
  `EPERM` rule only by probing pid 1 and hoping the process was unprivileged, and as root or in a
  container that cell skipped while the suite still printed a passing banner over a deliberately broken
  implementation. The suite also drives the CONVERTED CALLERS through real pidfiles, because the first
  revision tested only the primitive and a reviewer inverted all five call sites without reddening a
  single check.

  `unknown` is REACHABLE on a real kernel, not merely under a test shim. A Linux seccomp
  `SECCOMP_RET_ERRNO` filter, or an LSM policy through `security_task_kill()`, can answer
  `kill(pid, 0)` with an arbitrary errno without executing it, and libuv preserves it. Review proved
  this with a live seccomp BPF filter and no interposition. So both ways of folding the third state
  into a boolean are wrong, and both fail SILENTLY: preserving reports a control plane that is not
  there and no retry clears it, while requiring proof launches a second manager over one that may be
  live.

  `ensureManager` and `ensureDelivery` therefore REFUSE on `unknown`, loudly, naming the pid, naming
  seccomp/LSM as the expected cause inside sandboxes, and saying what to check. `managerLiveness` and
  `deliveryLiveness` expose the state the booleans cannot carry; `managerUp`/`deliveryUp` remain
  `=== "alive"` for display, with a doc note sending any caller that ACTS on the answer to the
  tri-state.

  Honest coverage limit, stated in the suite's own output rather than implied away: no cell here
  exercises `unknown`, because no `parsePid`-accepted input produces one from this process. The refusal
  is verified by a seccomp BPF harness outside the suite.

- a74a768: Sandbox the temp root in the smokes that mint a mesh fixture there, so a `.cotal` left above the temp base (`/tmp/.cotal` on Linux CI runners) can no longer capture the fixture and make a suite grade a live mesh. One shared implementation in `bin/smoke/_scratch.ts`, used by `spawn-from-anywhere`, `down-target`, and both `ps` suites. The dead-manager cells now assert that the manager was found, was alive, and is dead, instead of skipping their own kill when the pid file is missing.
- Updated dependencies [975cad1]
- Updated dependencies [c76a49d]
- Updated dependencies [fd361fe]
- Updated dependencies [2768f5b]
- Updated dependencies [019afc3]
- Updated dependencies [3539f20]
- Updated dependencies [f85ffbf]
- Updated dependencies [141c4dd]
- Updated dependencies [14ff831]
- Updated dependencies [11cd652]
- Updated dependencies [9e13648]
- Updated dependencies [185e721]
  - @cotal-ai/core@0.17.0
  - @cotal-ai/workspace@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies [531d37d]
- Updated dependencies [498055c]
  - @cotal-ai/workspace@0.16.0
  - @cotal-ai/core@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [f89560a]
  - @cotal-ai/core@0.15.0
  - @cotal-ai/workspace@0.15.0

## 0.14.11

### Patch Changes

- @cotal-ai/core@0.14.11
- @cotal-ai/workspace@0.14.11

## 0.14.10

### Patch Changes

- @cotal-ai/core@0.14.10
- @cotal-ai/workspace@0.14.10

## 0.14.9

### Patch Changes

- Updated dependencies [a4c082a]
  - @cotal-ai/workspace@0.14.9
  - @cotal-ai/core@0.14.9

## 0.14.8

### Patch Changes

- Updated dependencies [84f6200]
  - @cotal-ai/core@0.14.8
  - @cotal-ai/workspace@0.14.8

## 0.14.7

### Patch Changes

- Updated dependencies [12ad5e3]
  - @cotal-ai/workspace@0.14.7
  - @cotal-ai/core@0.14.7

## 0.14.6

### Patch Changes

- Updated dependencies [ed62069]
  - @cotal-ai/workspace@0.14.6
  - @cotal-ai/core@0.14.6

## 0.14.5

### Patch Changes

- @cotal-ai/core@0.14.5
- @cotal-ai/workspace@0.14.5

## 0.14.4

### Patch Changes

- @cotal-ai/core@0.14.4
- @cotal-ai/workspace@0.14.4

## 0.14.3

### Patch Changes

- Updated dependencies [fce3199]
  - @cotal-ai/workspace@0.14.3
  - @cotal-ai/core@0.14.3

## 0.14.2

### Patch Changes

- @cotal-ai/core@0.14.2
- @cotal-ai/workspace@0.14.2

## 0.14.1

### Patch Changes

- @cotal-ai/core@0.14.1
- @cotal-ai/workspace@0.14.1

## 0.14.0

### Minor Changes

- 7a46ce5: W4 multi-space-per-broker: split broker trust from per-space accounts and harden the broker-vs-space boundary.

  Broker trust (`operator` + system account) is now persisted once per broker in `auth/broker.json`, and each space keeps only its own data account in a flat, injective, case-safe `auth/account.<key>.json` beside it (`<key>` is hex of the space name, so two case-differing spaces can never collide on a case-insensitive filesystem). Core splits the provisioning surface to match: `createBrokerAuth` mints broker trust, `createSpaceAccountAuth(broker, space)` signs one tenant's account under it, and `serverConfig(broker, spaces, opts)` (breaking signature change) renders one operator with N space accounts.

  That same injective hex key now keys EVERY tenant-keyed namespace, not just the account file: the per-space user-auth state dir (`auth/space.<key>/`, with a one-time byte-exact rename of pre-hex layouts on first touch), the auth secret-store keys built over it (callout/issuer/owner-secret/service-keys), the machine mesh registry (`~/.cotal/meshes/space.<key>.json`, with legacy records swept on write/remove), and the auth-service pid/log files. Previously each of those case-folded, so `alpha` and `Alpha` could silently share state, registry records, and owner secrets. The hex key is injective only over well-formed strings, so the one builder now rejects a space name carrying an unpaired surrogate (which UTF-8 folds to U+FFFD, collapsing distinct names) before any key is derived. The auth-service pid/log files also carry a pre-hex-name upgrade path: `down`/`status` admit the old `auth-service.<encoded>.pid` byte-exact so an upgrade across the re-key never orphans the running user-auth callout signer, failing loud if both the old and new name are present.

  Broker-wide lifecycle operations (`down`, `clean store|all`, `backup`, `up --restore`, and the `clean restore-attempt|restore-fallback` recovery verbs) refuse on a root that hosts more than one space, naming the tenants they would have taken out, since none can be scoped to a single space. The tenant list is one validated inventory shared by the guards, `cotal status`, and the target resolver: each record's authoritative `space` must round-trip against its filename, and anything else occupying the account namespace (unparseable, mismatched, or a non-regular entry such as a symlink) counts as corrupt and makes the guards refuse rather than undercount.

  The broker record write is now two-sided fail-closed. `saveBrokerAuth` still refuses a different operator over an existing record; a same-operator system-account change is guarded by a persisted GENERATION with successor semantics: `rotateSystemAccount` bumps `BrokerAuth.gen` in memory and the write is accepted only as the direct successor of the current record, so a stale pre-rotation copy can never resurrect a retired `$SYS` (including one minted within the same second, where the JWT issue time cannot order the two; equal-generation writes with a different system account are refused, and only a byte-identical re-save is the idempotent no-op). The generation is runtime-validated on both sides and at the rotate step: only true absence reads as 0 (migration), while any present malformed value, explicit null included, refuses as a corrupt record. And with `broker.json` absent it refuses any operator that did not verifiably sign every existing account record (so a lost broker file cannot be "repaired" into orphaning the tenants; a same-operator restore still passes).

  The user-auth on-disk marker no longer keys on the bare existence of a path (which a space named `broker.json` or `creds` could alias into user-mode); it requires the provider's pin inside a real state directory, and the pin check is errno-disciplined: only ENOENT reads as absent, while EACCES and friends throw instead of silently flipping a user-auth space to static mode. The pre-hex state-dir migration refuses, rather than guesses, the one genuinely ambiguous case (a space literally named `space.<hex>`, whose legacy directory name is also another space's canonical segment).

  `cotal status` never crashes on trust material it cannot read: it reports the tenant list including corrupt records on a multi-space root, and frames any account record that will not load or compose (a malformed account JWT, or one signed by a foreign operator) as an unloadable record with repair guidance, exiting 0. Target resolution fails loud with a typed error rather than silently picking one tenant or crashing: an ambiguous-target on a multi-account root, on `--server` when the named broker's root holds several tenants on disk (one registered or not), and whenever the tenant list is unreadable; an unreadable-auth when a record cannot be composed into usable trust. The tenant inventory validates each record's account shape (so a semantically empty record is corrupt, not a phantom tenant), while the broker-binding check that a record cannot be validated without a broker stays at the consumer, keeping the broker.json-missing repair path from over-classifying every account as corrupt.

### Patch Changes

- 02b3243: feat(secret-store): move SpaceAuth (the signing authority) behind the SecretStore seam

  The space trust bundle (`.cotal/auth/auth.json`) is the last and highest-blast-radius durable secret kind. It now flows through the pluggable `SecretStore` seam, so a hosted composition injects its own KMS/Vault store and no signing seed lands on the hosted disk.

  - New `@cotal-ai/workspace` API: `getSpaceAuth(store, expectedSpace?)`, `putSpaceAuth(store, auth)`, `deleteSpaceAuth(store)`, and `SPACE_AUTH_KEY` (`auth/auth.json`), byte-for-byte the current local path under `workspaceSecretStore`. `getSpaceAuth` validates via the new `@cotal-ai/core` `validateSpaceAuthForRead`, which accepts both a full trust bundle (fully chain-validated) and a stripped signer projection (the `mint --signer`/container form — account keys validated structurally), and never echoes stored seeds/JWTs/space labels in errors. `putSpaceAuth` is the single `sys.signingSeed` strip site.
  - `remintDaemonCreds(root, expectedSpace, store?, { preflight? })` reads the signer through the same resolved store as the daemon cred; `expectedSpace` is required and validated against it. It never overwrites the last-good daemon cred with an unproven one: proof is a broker `preflight` (the manager's live probe, which gates every candidate when supplied) OR authority continuity (the candidate is signed by the same account key as the current broker-accepted cred — what the offline `doctor auth --fix` relies on). A same-label alternate account (full or stripped) is neither, so it is refused rather than clobbering the last-good.
  - The manager reads its signer from the injected `ManagerOptions.secretStore` (`getSpaceAuth(this.secrets, this.space)`); `up`, `mint`, `backup`, `restore`, `doctor`, `spawn`, and the delivery dev-mint helper go through the store. `loadSpaceAuth` remains the sync FS reader for name-only/presence callers and the static-auth single-machine mint composition.
  - `cotal clean all` deletes `auth/auth.json` through the store as its absolute-last step, so a partial-failure reset re-runs against the correct space.

  Closes "no signing seed at rest on a hosted disk"; the remaining hosted gap is signer isolation (the seed is still decrypted in-process at the manager's uid), not custody.

- Updated dependencies [02b3243]
- Updated dependencies [7a46ce5]
  - @cotal-ai/core@0.14.0
  - @cotal-ai/workspace@0.14.0

## 0.13.2

### Patch Changes

- Updated dependencies [c3afdaa]
- Updated dependencies [2ed747d]
- Updated dependencies [9625ec6]
- Updated dependencies [6960658]
  - @cotal-ai/core@0.13.2
  - @cotal-ai/workspace@0.13.2

## 0.13.1

### Patch Changes

- @cotal-ai/core@0.13.1
- @cotal-ai/workspace@0.13.1

## 0.13.0

### Minor Changes

- 5491661: v0.4 endpoint control surface: a breaking wire revision (SPEC section 13).

  Adds the endpoint control surface: the `ep` request rails and grant grammar, the
  message envelope and error catalog, the callable-service verbs, and the session
  and virtual-endpoint composites. Deletes the v0.3 `ctl` rail (the hard cut).
  Requires nats-server 2.12 or newer, since the auth marker store uses native
  per-message TTL; clients read the server version from the pre-auth INFO and fail
  loud below the floor.

  Completes the agent lifecycle end to end: registration, admission, despawn,
  retirement, and safe name reuse, backed by a lifecycle registry, a credential
  ledger, and a retirement barrier. Durables are keyed by lifecycle uid, so a
  manager-resumed agent recovers its original incarnation rather than re-minting,
  and readiness is incarnation-exact. The connectors forward the lifecycle uid into
  spawned children so a child joins as its intended incarnation.

  From v0.4 an AgentCard MUST advertise `protocolVersion "0.4"`; a participant that
  omits it is treated as pre-0.4 and is not addressed on the endpoint rails.

### Patch Changes

- Updated dependencies [5491661]
  - @cotal-ai/core@0.13.0
  - @cotal-ai/workspace@0.13.0

## 0.12.0

### Minor Changes

- 4e0e641: Add the pluggable `SecretStore` seam (core `get`/`put`/`delete` contract + filesystem default) and route the durable hosted secret kinds through it: the delivery daemon creds and the auth store's callout account, issuer keys, owner secret, and service-key projection. Local `cotal up` is unchanged (the workspace `.cotal`-rooted filesystem store lands byte-for-byte on the existing paths); a hosted composition injects its own backend via `runAuthService`/`runDelivery`. `AuthProvider` methods now take a caller-composed `store`, and the new required `deprovisionSecrets` plus `clean all`'s seam-first ordering make a full local reset safe against split authority.

### Patch Changes

- Updated dependencies [be66729]
- Updated dependencies [47d2584]
- Updated dependencies [4e0e641]
  - @cotal-ai/core@0.12.0
  - @cotal-ai/workspace@0.12.0

## 0.11.6

### Patch Changes

- Updated dependencies [7b24953]
  - @cotal-ai/workspace@0.11.6
  - @cotal-ai/core@0.11.6

## 0.11.5

### Patch Changes

- @cotal-ai/core@0.11.5
- @cotal-ai/workspace@0.11.5

## 0.11.4

### Patch Changes

- Updated dependencies [1935221]
- Updated dependencies [5634ae4]
  - @cotal-ai/core@0.11.4
  - @cotal-ai/workspace@0.11.4

## 0.11.3

### Patch Changes

- @cotal-ai/core@0.11.3
- @cotal-ai/workspace@0.11.3

## 0.11.2

### Patch Changes

- @cotal-ai/core@0.11.2
- @cotal-ai/workspace@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [5b2863a]
  - @cotal-ai/workspace@0.11.1
  - @cotal-ai/core@0.11.1

## 0.11.0

### Minor Changes

- 9061d0e: feat: per-user authentication (owner+actor identity, IdP login, credential death)

  Add per-user auth as a first-class mesh mode. A mesh brought up with `cotal up --user-auth --idp <url>`
  authenticates humans against an identity provider and issues short-lived, ledger-scoped bearers through an
  auth callout, in place of long-lived static credential files.

  - **owner+actor identity.** An instance's wire identity becomes the two-token principal `(owner, actor)`:
    every subject carries the sender as `<owner>.<actor>`, and grants, durables, presence, and `from.id`
    re-key onto the pair. Cross-owner and same-owner cross-actor forge/read isolation is enforced by the
    broker; the connection nkey survives only as the transport credential.
  - **Login and delegation.** Humans sign in with `cotal login --idp <url>` (device-code); operators grant
    access with `cotal actor grant`. Agents are spawned under the signed-in human as managed `(owner, actor)`
    children whose scope is a subset of the spawner's (the delegation envelope rule). Agent identities live in
    a separate managed-actor ledger space, exchanged via their own per-agent secret, so they outlive the
    human's login session.
  - **Credential death.** Every managed credential is now lifetime-bounded, with supervisor and delivery
    standing renewal, `$SYS` rotation-renewal, live connection eviction on revoke, and a `cotal doctor auth`
    repair surface. On a user-auth mesh, static agent creds are retired (the flip): revocation closes the live
    window at the next connect.
  - **Elevated operator surfaces.** `cotal web`, `console`, `history clear`, `channels set/default`, and
    `spawn -f` come online in user mode via server-authored elevated view bearers, minted only by the
    signed-in human exchange and gated on ledger scope (`admin` / `spawn`); `ps` and `status` are
    owner-domain scoped.
  - **Connectors.** Add the `cotal_docs` tool (version-exact Cotal docs the agent reads natively) and an
    opaque `launchOptions` raw passthrough for the Claude Code, OpenCode, and Hermes adapters.

### Patch Changes

- Updated dependencies [9061d0e]
  - @cotal-ai/core@0.11.0
  - @cotal-ai/workspace@0.11.0
