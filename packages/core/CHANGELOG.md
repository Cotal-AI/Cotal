# @cotal-ai/core

## 0.256.0

### Minor Changes

- 6c545ae: OpenCode refuses a new agent whose persona or launch options carry `launchOptions.permissions`, on every way of starting one, and names the `launchOptions.permission` map to use instead. OpenCode ignored that list, so the rule in it was never in force. An agent that already has a record still wakes, resumes and recovers. The Manager then says in its log and on the agent's row that the rule is not in force. `cotal ps` shows every startup notice as `startup notice`, the idle-wake notice included, which it showed as `no idle wake` before. An inline manifest launch that is refused for its owner leaves the saved launch file of that run as it was.

### Patch Changes

- e467639: An agent that starts while its connection keeps breaking can miss the posts its channels already had. The next `cotal_inbox` reply now names those channels and points to `cotal_history`. Before, only the connector's log said it. `@cotal-ai/core` exports `EarlierPostsUnreadError`, which the endpoint emits as `error` in that case.

## 0.255.1

No changes in this release.

## 0.255.0

No changes in this release.

## 0.254.0

### Minor Changes

- fd9890b: A signed-in person can give Codex an API key on their own computer from a client such as Cotal Cloud, while Codex is signed out there. The client seals the key for that one computer, Codex takes it as its own sign-in, and Cotal keeps no copy. Signing out removes the key again and says first whether Codex uses an account or a key.
- fd9890b: A signed-in person can sign an agent app in and out on their own computer from a client such as Cotal Cloud. For Codex the client shows a link and a code, and you approve it in your own browser. Signing out first says how many running agents use the app and stops them after your yes; if one of them can't be seen to end, the app stays signed in. Until the sign-out is done, no agent that uses the app starts on that computer, also not with `cotal spawn` in a terminal. `cotal host apps deny` on the computer switches it off, and `cotal host apps` lists what was done.
- fd9890b: A signed-in person can install, update and remove agent apps on their own computer from a client such as Cotal Cloud. It is on from the start for a computer that you registered for yourself, and nobody else can do it: no other member, no space administrator and no agent. Removing an app, or replacing a copy that is already there, needs a second yes. `cotal host apps deny` on the computer switches it off, and `cotal host apps` shows the last changes that were made this way.
- 15e48a8: Agents started on a stack that you run yourself with sign-in can now use channel tags, when a signed-in person or another such agent started them. Before, only agents of a Manager that runs under your own sign-in could. Start an agent again if it was already running.
- d4fcc32: Manager revision 83 lets callers request the restart decision for agents they can see with `ps` and `inspect`. The reference Manager does not yet start agents automatically after a computer restart, so its replies omit `recovery`.
- 0a1bffd: Let an enabled service-checked agent wait for messages across its joined channels in one request. Delivery checks each channel before releasing a batch and resumes only a cursor from the same uncut membership. Hosted waiting reads remain off unless the issuer and Delivery explicitly enable them.

### Patch Changes

- 664d6fe: A workflow run that waits for the broker says so in the Manager's log, once per outage and with its run
  id. Since 0.242.0 it waited without a word until the broker was back.
- 922f300: A Manager that starts no longer takes over workflow runs that another live Manager drives. In a space with a static
  key and several Managers, every start or restart of one Manager took all running workflows of the others. The starting
  Manager now leaves those runs alone. A run that no live Manager drives is still taken over, one minute after the
  start.
  
  A workflow step no longer stays open for ever when an earlier attempt of the run had withdrawn its turn. The step now
  fails, so the program can catch it and go on. Before, a race with such a turn waited for its other branch.
- 08b02f1: An agent can now read the posts a channel already has. The new tool `cotal_history` shows up to 50 posts of one channel, the newest page first, and gives the number for the page before. It needs no new permission: it reads channels the agent may already read, as far back as the channel replays its posts. It leaves the inbox as it is. When a full inbox drops channel posts, the notice now names this tool.
- 0a1bffd: Add an opt-in checked route for calling one known service instance on an existing agent connection. The route checks current grants before dispatch and effects and keeps a durable one-use dispatch claim. It is off by default.
- e944238: `CONNECTION_BUCKET_MAX`, the list of bucket limits for the connection report, is now frozen at runtime like the package's other exported lists.
- a69a82a: Keep the destination for service-checked calls fixed even when JavaScript callers try to change the exported object.
- 37cd17c: A full backup taken after a second start now restores to a ready stack instead of stopping in degraded recovery.
- df9ade1: Hosts can enable a managed agent to pick up added channel access when no call or file transfer is running. This is off by default.
- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- 56c04e5: An agent whose first sign-in is refused no longer asks again every three seconds without end. It keeps that pace for 15 seconds, then
  slows down as a running agent does: at most ten seconds apart for five minutes, then up to a minute. It also keeps a wait that the
  sign-in service names. A manual reconnect that succeeds between two tries now completes the start, so the agent receives workflow turns
  and answers on its own endpoint. Before, it was connected without them.
- 842b49b: An agent that can no longer sign in is told so. Once the broker has refused its sign-in, or the auth
  service has answered its renewal without a new one, each call says that, and that the agent or its
  access may have been removed. Until now every call said "reconnecting - try again shortly", also for an
  agent that was removed for good. A broker that is away is still answered that way.
- 54fe6f9: A workflow's turn or question reaches its agent in a space with several Managers. When the program named no
  placement for the agent, the run looked for the agent's Manager by chance and gave up after 17 tries, so with four
  Managers about one question in three failed as "down or unreachable" while the agent was alive. The run now keeps to
  the Manager that started the agent, and an error names that Manager.
- 6b2099b: Keep workflow connections scoped to the operations used by their runtime, including cleanup for installed Managers.
- 0a1bffd: A host can choose service-checked channels before a new managed agent connects. The agent keeps that channel profile for its lifecycle, and a host that cannot verify or serve it refuses the connection. The profile is off by default.
- 37032d6: Service hosts can stage a departed owner's name release when the deployment supplies the required authority and closure evidence. Stock auth leaves release disabled.
- ea18c59: The delivery service can check stored access rules before it hands anything out. Nothing uses this yet.
- 0a1bffd: Waiting channel reads on service-checked connections are off by default.

## 0.253.0

### Minor Changes

- 98b2e8d: Agents and people can claim a channel tag. `claim` saves a tag such as `owner:ana` only while the channel has no other value of that category, and otherwise says who has it. When two of them claim at the same moment, one gets it. Use it in the `cotal_tags` tool or with `cotal tags claim`. The mesh needs this version too, and an agent that was running before that reconnects once.
- 60bd920: A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.

### Patch Changes

- df06973: A reopened chat keeps its approval and uses its current access after an edit.
  The connector keeps the same identity and inbox.
  The connect result shows the access the space reported when the chat was reopened.
  This applies to reopening a chat. It does not update access inside an already connected session.

## 0.252.0

### Minor Changes

- b210139: `cotal status <agent>` shows the Session ID of the conversation your agent holds, for Claude Code, Codex and Pi. It is the ID that the application itself uses, and it follows a change such as `/clear`. For a sleeping agent it is the conversation that opens when it wakes. Only somebody who may stop the agent sees it. The line is missing when the application can't confirm the ID at that moment, for other applications, and for an agent that still runs with an older version of Cotal.
- 2e48fdf: `cotal doctor broker` shows what the broker of your own stack knows: its open connections with the bytes that wait for each, the closed ones with the broker's reason, such as `Slow Consumer (Pending Bytes)`, and its storage. Run it on the computer that runs the broker. It opens no port and changes nothing.

### Patch Changes

- 70a4e79: Managers start faster in a busy space. A Manager could use its local copy of the credential history only when no other agent of the space wrote anything during the check, so in a space with many agents it read the whole history at every start.
- 83ca5d8: On Linux, an agent whose program goes on in another thread after its main thread has ended now counts as running. Until now Cotal took it for ended: its name became free, and a stop reported success while the program still worked.
- 5d489e4: Delivery logs an hourly, anonymous distribution of connections per person for the server operator.
- 5ca667a: Workflows retry a helper's spawn while its name is still reserved for retirement. The retry keeps the same spawn request, checks current rights with the Manager, and stops after 30 seconds of waiting or on cancellation.

## 0.251.0

### Patch Changes

- 5c7462d: An agent in tmux whose program ended no longer counts as running because tmux hasn't collected that program yet. tmux 3.4, which Ubuntu 24.04 ships, sometimes leaves an ended program listed until another program of the same tmux server ends. Until now the agent's private launch files stayed on disk that long, and the next Manager kept the agent's name because it couldn't prove that the agent was gone.
- ef47e3b: A Manager that ends while it stops an agent no longer leaves that agent's name taken for good. The next Manager sees whether the agent's program ended, and frees the name. In tmux, Herdr, Orca and cmux it also ends a program that still runs, if the agent was stopped on purpose. Before, such a program could go on in its terminal, and the name was free only after somebody deleted the agent's files by hand. A pane that you opened in the agent's tmux window stays open. An agent that an earlier version stopped still needs the manual steps, and so does every agent on Windows.
- 00f18b8: After a Manager restart, `run-submission-status` answers for a workflow start that this Manager accepted before the restart. It used to refuse. When no run status is recorded, the answer is `admitted` and says that it is not known whether the run started or can still start. A repeated `run-start-keyed` is still refused, and the refusal now names `run-submission-status`.

## 0.250.2

### Patch Changes

- 1078a6e: Hosts that embed Cotal can give a channel back to a running agent also when they provisioned that agent again after taking the channel away. Before, provisioning again with `currentReads` lowered what `restoreGrantedReads` could give back.
- 2edca8a: On macOS, a Claude Code agent can sleep and wake again in the same conversation, and it goes on in its conversation after its process ended. An agent that already sleeps there can be woken as well. If another account could write to the saved conversation, the agent stays as it is and the answer says why.
- 0a5b394: An agent whose channel access is checked live can use channel tags. Its sign-in names no channel, so the Auth service refused `cotal_tags` on every one. The service now asks the same live decision that serves the agent's channel reads: a grant opens the tags of a channel on the same connection, and the end of the grant closes them. On a host with the dedicated Manager or file entry, an agent that signed in before this update is refused until it signs in again.
- b29a6f1: A call to an endpoint that nobody serves now says that nothing ran. The call still waits up to its deadline for an instance to start. If the broker confirms by then that nobody received any of its contract reads, the answer is `unavailable` with the outcome `not-executed`, instead of `deadline-exceeded`.

## 0.250.1

### Patch Changes

- 70dd847: Signed-in agents recover their endpoint listing when they retry a failed first connection. The retry uses a fresh connection name so the auth service can issue permissions for that connection.
- 5d99189: Service endpoints registered through the sign-in service's API can submit more command schemas in one cluster. The sign-in service checks that the broker credential for the submitted artifacts fits before it compiles the contract or asks for approval. A sign-in service from an earlier release still refuses such a registration, so update the service first.
- 58a3c03: A workflow run attempt for a run that has no admission record is refused again with a sentence that names the run and says it has no admission record. When the record or its revocation marker cannot be read, the refusal names the run and no longer speaks of a cancel request.
- b2acbbb: Agents in Herdr, Orca and cmux tabs survive a restart of the stack. After `cotal down` and `cotal up` the Manager lists them again, and `cotal down --with-agents` ends them. Before, the restarted Manager took away their access and left the program running in its tab. The Manager now records the agent's own process, so this also works when the tab program was closed or started again. A stop also ends what that process started in its tab, such as OpenCode's server. The agents of a Herdr session end with it when you stop that session yourself. A stack started without `--runtime` takes back agents of every runtime, tmux included. On an open space no agent is taken back, as before. `cotal team boot` there names the agents that can still run in their tabs, tmux included, and asks before it starts the team again. On other spaces it now asks only about agents that an earlier version started in these tabs, and about agents in a runtime that keeps no record of their process. Agents that an earlier version started in these tabs are not taken back, and Windows records no process, so there the tabs stay as before.

## 0.250.0

### Minor Changes

- 8d6ff61: A file from a direct message opens by its digest alone. Versions before 0.241.0 showed the digest of such a file and not the `ref` that opens it, so after an update the file stood there and nothing opened it. `cotal_artifact_fetch` now takes the digest without a channel and without a `ref`, and finds the share that was made for the agent, or by it. The space's file service has to be of this version too. An older one refuses, and the tool says what to do instead. In `@cotal-ai/core`, `fetchArtifact` and `fetchArtifactTo` take `undefined` in place of the channel or the `ref`.
- 7bee8f6: A team's agents no longer keep a file permission that the person who started the team has lost. When a Manager starts such an agent again from the saved team, it reads that person's grant again, and the agent gets no more than the grant still holds. After the grant ended or was replaced, or when it cannot be read, the agent starts without files and the Manager's log says why. A permission that the team file or a persona lists stays, and running agents keep what they have. An auth provider's `actorGrant` now also returns `lifecycleUid`. Without it, a team's agents get no file permission on a mesh with its own sign-in.

### Patch Changes

- ff33b5c: A person can stop a managed Claude Code seat even when it cannot sleep and use its verified saved conversation for a later start. The Manager confirms the process ended before offering its owner a short-lived saved-chat handle. The stop does not start another agent.
- 7034937: On a store that takes files directly and can end a link by its own clock, a download link now works for 30 seconds instead of 5 minutes, so an agent that lost the right to a file can't use an old link for long. Other stores keep up to 5 minutes, and the service's log says so. A download asks for a new link when one ran out on the way.
- 7ade347: A Manager finishes an acceptance that the broker went away under. A turn or a spawn is recorded in several writes. When the answer to one of them was lost, the Manager refused the submission and could leave its goal half recorded. The same submission sent again was then refused for good ("bound but no relay of it is pending"), or a spawn was answered with an agent that never started. The Manager now makes each of these requests again once the broker answers, recognises a write of its own that had landed, and gives a submission that is sent again meanwhile the same acceptance. Endings and withdrawals of a goal are finished in the same way.
- 1cae58b: Two Managers of one space that start at the same moment on one computer, as after a restart, both come up. One of them could stop with "a concurrent registration for endpoint "manager" took the governance slot first" or "holds the governance slot through its spec publication". Like a remote Manager, it now tries again for up to 15 seconds. The last try comes when that time ends, where a long random wait could end it early, and a remote Manager whose short start credential ends during the wait renews it and goes on. A registration whose connection ended before it took its turn, and that finds another one under way when it goes on, waits as well. It was refused with "the resumed registration no longer holds endpoint "manager" governance".

## 0.249.2

No changes in this release.

## 0.249.1

No changes in this release.

## 0.249.0

### Minor Changes

- 681bd75: What a cut upload of a large file left in the store is removed at the latest an hour after the upload began, plus the time its size may take, also when the file service was started again in between. A piece that reaches the store only after that is found and removed within about four days. It stayed for good before. An `ArtifactStore` of your own that has `uploads` now also needs `endsAt` there, `putBlock` gets that time, and `list` has to name an upload that has lost its first block too.
- f7bb81d: Let an admitted agent send and open files on its existing connection after a live grant change.
  
  A channel file send can check its current post right through Delivery before uploading, even when the standing channel ACL does not allow the post.
- f7bb81d: Allow a configured Manager to check live start rights for agents and workflows on the caller's existing connection. Current restrictions also govern workflow helper enrollment and cancellation. An agent keeps the ability to answer a pause addressed to its seat and despawn its own helpers.
- f7bb81d: Hosted Managers with current-grant checks enabled now require a saved grant for hand-made agent credentials on checked commands.
  
  Ask the space operator for a grant and sign in again, or use a managed agent started by the Manager. Existing operator instruments retain their independent workflow authority.
  
  Removing an agent or a person no longer ends a workflow they started. Cancel the workflow.

### Patch Changes

- f7bb81d: A running session updates its available file, spawn and workflow tools when its credential renews.
- f7bb81d: A hosted session can post to an ordinary channel after a live grant and loses that ability on its next call after removal. Delivery publishes on a broker-confined subject that preserves attributed sender identity.
- f7bb81d: Hosted sessions admitted for mediated channel access can join and read ordinary channels as their rights change on the same connection. Delivery checks the current right before releasing each page. After removal or expiry, the reader joins again with a fresh cursor.
- f7bb81d: A session can read its own current rights and wait for a later revision over its existing delivery request row. The reply contains only that session's own ask statuses.
- f7bb81d: Agents on the live start profile can start helpers and workflows on the same connection when their grant changes.
- f7bb81d: A session follows changes to its current rights and reports when it cannot verify them.

## 0.248.0

### Minor Changes

- 0ef4fe4: A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.
- 6e09eac: A file over 256 MiB is not reported as saved any more when its first pieces were removed while another file service held the space. The upload is refused at the next piece or at the end, and the sender begins a new one. While the store does not answer whether the pieces are still there, the upload is kept and the same request can be sent again. An `ArtifactStore` of your own that has `uploads` now also needs `holdsBlock` there.

### Patch Changes

- 328af49: Deleting an unknown channel on a space without an Auth service leaves the display label store unchanged. The dashboard's delete answer then reports `checked`. The console reports whether labels were cleared, and a partial purge explains why metadata could not be removed. Restore startup skips maintenance records that disappear and reports label storage errors without repeating the stream name.
- 889677b: A Claude Code agent without a terminal, the default on Windows, now shows in the roster why a turn failed, such as a used-up quota or a refused sign-in. While Claude Code tries a refused call again, the roster says that too. Until now such an agent looked idle after a failed turn. A Codex turn the provider refuses with HTTP 402 now also reads as a used-up quota or a due payment.
- 7eab1b4: On Ubuntu 24.04, Cotal now shows the one command that lets your Codex run commands in its sandbox, what it allows, and the command that takes it back. You find them on the Codex row of Agent apps before you start an agent, and a refused start says where to look. Cotal never runs them itself.
- 5f056ae: An agent can clear old channel posts from its inbox without reading them: `cotal_inbox` with `discard: "history"`, and `channel` for one channel. The answer shows none of them: it says how many were cleared, names up to five of their channels, and counts what still waits. Direct messages, role requests and new posts stay. The agent's start card now counts old posts apart from new messages, for example `unread: 0 new, 200 history`.

## 0.247.0

### Patch Changes

- 272a3ec: A space that serves files no longer keeps the record of every expired serving credential. Each new credential removes up to 32 records of those that expired more than a day ago, and keeps a record as long as the space's account still needs it to forget a revoked key. A restart leaves out credentials that expired more than 23 hours ago, so it takes no longer after months of serving than on the first day.
- 69a2e01: On Linux, an agent that runs Codex without approvals no longer starts on a computer that blocks the user namespaces Codex's sandbox needs, such as a stock Ubuntu 24.04. None of its commands could run there. The launch says so and names what to install. An agent that asks for approvals, and one whose sandbox is `danger-full-access` or `external-sandbox`, starts as before.
- b4b70f2: A program that loads the NATS library with `require` and hands its connection to `@cotal-ai/core` is told at once that the broker refused a call: `permission-denied`, and nothing ran. Since 0.228.1 such a call waited its whole deadline and then answered `deadline-exceeded` with outcome `unknown`.
- c5faf10: Cotal can remove a standalone Codex installation it installed, and can remove Claude Code on Windows. The app's sign-in, settings, and chats stay.
- cd5f068: On Windows, saving a private record such as a sign-in now waits up to a second while another program has the file open. It failed at once before, and a space could need a second start. A file that stays open still ends in an error, and the old record stays as it was.

## 0.246.0

### Minor Changes

- 26e111f: The store that Cotal comes with now takes files over 256 MiB. The delivery daemon writes such an upload to the store as it arrives, so it no longer has to hold the whole file in memory. An upload that is never finished is cleaned up. The daemon now holds at most 256 MiB of uploads in memory for all agents together, and what does not fit goes to the store as it arrives. An earlier release cannot open a file that went to the store as it arrived. It keeps the file as long as any other, so the file opens again after the next update.
- ec7fff4: A host can give a channel back to a running agent, up to what the agent was started with (`restoreGrantedReads`).
  
  When a Manager or the auth service ends an agent, its read record is marked, and as long as that record exists no write opens it again. A start that is repeated in that time and asks for channels is refused: wait until the agent has ended, then start it again.

### Patch Changes

- 1a3fa14: Let a trusted host set an artifact serving deadline for one space. Renewal inherits the stored deadline. Bound direct download and upload links to the serving credential that signed them.
- da0babf: Fork and reopen large saved Claude Code chats without blocking the Manager. The local copy uses the free space on the project drive, and the saved picker can find chats whose first message is large.

## 0.245.0

### Minor Changes

- 96789c5: A service that gives files to agents can run on a credential that does only that. `openFileSharer` makes one that stores a file, shares it with one agent and ends that share, and the broker refuses it everything else. `closeFileSharer` ends its access at once and for good, and `fileSharerState` says whether it is open. No existing credential changes.
- c392055: An agent that you start with `cotal spawn` gets your own file permission when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where you can only open them. The shipped default persona asks for it with the new key `fileAccess: starter`, and an untouched copy of the earlier template is updated. If you hold no file permission, or a Manager cannot read your grant, the agent starts without one. `cotal spawn --no-files` starts an agent without it, except for a start in your terminal on a mesh that runs elsewhere, which refuses the switch. `capabilities: []` always means none. A persona with another list keeps that list. Team files, workflows and agents that already run are unchanged.
- a3a386a: An agent in a team file gets the file permission of the person who starts the team, when neither the team file nor its persona names `capabilities`, or when the team file includes the permissions of a persona that has `fileAccess: starter` beside a list that is not empty and lists no `capabilities` for that agent itself. Before, it got none. Write `capabilities: []` for an agent to start it without. Agents that already run keep what they have and do not become stale. An auth provider's `actorGrant` now says in `kind` whether the row is a person's own or a managed agent's, and only a person's own row hands on files.
- 17fedaa: A helper that a workflow starts normally gets the file permission of the run's starter when its persona names no `capabilities`. Before, it got none. Write `capabilities: []` in the persona to start it without. If the starter loses the permission during the run, the next helper normally starts with what is left, and the run goes on.
- 1299f7e: You can add MCP servers from Cotal Cloud to your own agents without a second step on the computer. This holds on a computer you registered for yourself. `cotal host mcp deny` switches it off, and an earlier `deny` stays. The new `cotal host mcp reset` takes a saved choice back. Where more than one account is signed in on the same computer account, no agent accepts them, even after `cotal host mcp allow`. `cotal host mcp` says which case applies.

### Patch Changes

- 5863da6: New Claude Code agents can run without a terminal on Linux while Claude Code's first setup is unfinished.
  
  Cotal tells you why the agent has no terminal. Finish Claude Code's setup in a terminal to start new agents with one. In a folder you haven't accepted in Claude Code, such an agent works without the folder's own settings, hooks and MCP servers. If those have deny or ask rules, sandbox settings or a hook that decides about tools, Cotal doesn't start the agent until you accept the folder there.
  
  Full access without a terminal now also waits for that when the folder has any hook or sandbox settings.
- 74f55da: The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.
- 9b32152: An updated Manager and Claude Code seat can copy a live conversation of up to 256 MiB into a new agent on the same computer.
- 1f36ccc: Space hosts can let registered services check a caller's current permissions immediately before acting on a request.
  
  The check is off by default. When a host enables it, services can opt in per command and distinguish a refused request from an unavailable permission check.
- f93b202: A first start of an OpenCode 1 agent can avoid a minute spent waiting for a dependency lock, and it can keep running while OpenCode sets itself up. When you choose only a model for OpenCode 1, Cotal checks it in the starting session before the agent joins, and refuses a model of a provider that OpenCode isn't signed in to.

## 0.244.0

### Minor Changes

- 7e9e256: Starting an agent in this terminal on another person's event channel now says when it gets only the activity.
  A Manager still refuses starts that name another person's event channel.

### Patch Changes

- a497b36: On Windows, Pi agents that you start from the app, the dashboard or with `cotal spawn --detach` work when Pi was installed with its official installer, and Cotal can list that Pi's models and commands. Setup explains that they need no connection of your personal Pi chats, which is not supported on Windows yet.

## 0.243.1

### Patch Changes

- f317653: A page that imports `@cotal-ai/core/browser-control` bundles again with a tool that refuses Node modules, such as esbuild. Since 0.241.0 that entry also pulled in the Node transport.

## 0.243.0

### Patch Changes

- 19a1a48: The host prepares a remote Manager's transfer store before issuing its transfer login.
- ffbe916: Starting an agent over a slow line to the broker no longer ends with a timeout while the agent comes up. `cotal spawn` and `cotal_spawn` now start their wait again when the start reports its registration and when it reports its launch. Before, every start failed this way at about 0.8 seconds of round trip.

## 0.242.0

### Minor Changes

- 071654a: A helper that an agent starts with `cotal_spawn` gets the file permission of the agent that starts it when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where the agent can only open them. Before, it got none unless the persona listed it. A persona with a list gets what the list names, and `capabilities: []` gets nothing. The Manager checks what the starting agent holds. Which files a helper can send or open still depends on its channels. Saving a persona with `capabilities: []` now keeps the empty list. `cotal spawn`, manifests, workflows and agents that already run are unchanged.

### Patch Changes

- 342f474: After a lost network comes back, agents on your computer reconnect as soon as the Manager that started them is connected again. Before, an agent could wait up to a minute more.

## 0.241.0

### Minor Changes

- 76447f6: An agent can send a file to one other agent in a direct message. `cotal_artifact_send` takes a peer in `to` instead of a channel, `cotal_artifact_fetch` takes the `ref` the message shows, and `cotal_artifact_unshare` ends the share. When a send ends without a receipt and the share may stand, its error gives the `ref` that ends the share. The `artifacts` endpoint is at revision 5 with the commands `share` and `unshare`: a share opens the file for the recipient and the sender as they run now, for 14 days. **An agent whose credential already holds `artifacts` can receive such a file once its Cotal is updated, and cannot send one, or end a share, until its credential is issued again.** An agent that holds only `artifacts-read` opens a file that is sent to it as well. An endpoint can answer its caller with a file in the same way: `giveArtifact` uploads a file, shares it with one agent and returns the message part that opens it, and `ARTIFACT_PART_SCHEMA` describes that part for the command's output. In `@cotal-ai/core`, `shareArtifact`, `unshareArtifact` and `ShareUnconfirmed` are new too, and `fetchArtifact` takes a channel or `{ ref }`. A direct message that the broker did not store, because the address of an agent that is away had changed, now fails with `OfflineAddressChanged`. A call of an endpoint's command now says `not-executed` when there is no live connection, the endpoint does not serve the command, its target is missing or not wanted, or there was no time left to look the command up. A call that follows a goal, such as a spawn, keeps its own error for the last one. Without a live connection its error is an `EpEnvelopeError` with the same message.
- 88c7a18: A new capability token, `artifacts-read`, lets an agent open the files attached in the channels it reads and do nothing else with files. It gets the `cotal_artifact_fetch` tool and no tool that sends. `artifacts` is unchanged and still covers both. Grant it in a persona's `capabilities`, at spawn, or with `cotal auth grant --scope`. An earlier release refuses the name in a Manager's launch and in `cotal auth grant --scope`. A connection request cannot ask for it yet; a connection honors it when its grant carries it.
- 9b9aaaf: A conversation connected with `cotal_connect` can now be approved to open files and send none, on a mesh that advertises conversation selection version 2. The request itself asks for the same as before, so what the approval page offers from the start does not change. The conversation gets exactly what the person approves. A conversation approved before this release keeps its access and reconnects without a new approval. After a downgrade, a conversation approved in version 2 needs a new approval.

### Patch Changes

- a2e67da: Set, clear and read persona tags through the Manager. These tags are the persona author's own words and give no access.
- 8013f29: Persona YAML tag warnings name the file and location without printing the YAML value or changing whether the definition loads.
- 638843b: Choose skills for your own agents from a signed-in client on another computer. The client needs the explicit skills scope, and `cotal host skills deny` blocks adding and changing on the computer that runs the agents.
- 8013f29: The dashboard and command line report when direct-message history is unreadable. SDK callers can opt in to a rejected read with `throwOnDenied`.

## 0.240.0

### Patch Changes

- 9dd6a51: Hosted backends can read who changed channel tags and when. A short-lived, read-only credential is scoped to the label history of one space.
- 1e19bc4: Agents that hold `tags` can change a channel's tags from their own session, with the new `cotal_tags` tool.
- 4b3c546: Workflow resume now releases the attempt if it times out reading the journal to diagnose a missing run record or to restore pauses or migrated seats. If the broker recorded and acknowledged activation before the Manager's wait ended, the Manager reports that activation even when the attempt's status remains unconfirmed.
- cd77ad0: A workflow turn keeps waiting for its agent through a broker restart or a network break. After any restart of the broker it failed with L4000 "stream not found", because the agents' presence is missing until the space is set up again. After about 40 seconds without a connection it failed with L4026. The agent went on working, and its answer was refused. A `sleep`, a `checkpoint` and an `ask` wait out a break the same way. Each still ends at its own deadline.

## 0.239.1

### Patch Changes

- 5fc407d: Members with limited channel grants can start the standard agent with their own channel permissions. The agent joins no channels at startup. Cotal updates untouched copies of the old standard persona when it can write them, and keeps edited files as written. Hosted foreground launches use the host's returned permissions. If a Manager's grant check fails, the launch tells you when to sign in again or how to retry. `cotal persona show` describes starter-based access, and `cotal spawn --dry-run` checks explicit read overrides.
- 93c79cb: A `once` task now also runs on a Claude Code agent in a terminal that starts without Channels, for example on an account billed through the API. Cotal's command module wakes the agent for the task, as it already does for its messages. The start still fails when the module can't attach either, and the error names what to do. A start that is stopped while it waits for the module now ends at once and says that it was stopped. A start that ends because its parent agent left or because the agent stopped itself is now reported as cancelled with that reason; before, its caller never got a result.
- d6cb005: When a Manager of a signed-in space stops an agent, or an agent ends by itself, while the service can't be reached, the Manager now goes on until the service has retired that agent, also after the Manager restarts. The retirement was tried once, and after a restart it was forgotten: the agent stayed active at the service, and its name could not be used again. The name now stays reserved until the retirement is confirmed and the agent's process has ended, also after a restart.
  
  When a Manager ends an agent of a space whose sign-in service runs on the same computer, it now revokes only that agent's own access, and only while that Manager holds it. It revoked by name, so a late repeat, or a start that was refused, could take the access of another agent with the same name.

## 0.239.0

### Minor Changes

- 013ec99: Put a managed agent to sleep and wake it again without ending its lifecycle. The commands use the same target and authority as `stop`. Sleep checks when a user-auth agent's credential will expire before it stops the process.

### Patch Changes

- 013ec99: A supported managed agent keeps its identity and conversation after an unexpected stop. An explicit restart reopens the saved conversation without replaying interrupted workflow turns.
- b5d5e5d: Cotal can now sign in and connect to a space on a line where connecting takes more than 250 ms and IPv6 doesn't work. Node tried each address of a host for 250 ms only, so every request ended in "fetch failed" and every connection in "could not open a websocket" within about half a second. The same happened on a fast line when the computer was too busy to answer in that time. Each address now has one second, or less in a check that has only a few seconds in all. A limit other than 250 ms, set with `--network-family-autoselection-attempt-timeout`, takes the place of that second.

## 0.238.0

### Patch Changes

- a8130b6: On Windows, the app now says before you start an agent that Windows doesn't let your account run Codex agents. The Codex row in **Agent apps** gives the reason and offers **Open Windows Settings**, which opens the page with Developer Mode and changes nothing. Your organization may block this setting. When Cotal can't tell whether Windows allows it, the row says so instead of calling Codex ready.

## 0.237.0

### Patch Changes

- e7b2833: `@cotal-ai/core/browser-control` can be bundled for a web page again. Since 0.215.0 it pulled in a Node module, and a bundler such as esbuild stopped there.
- fbc869c: A read of a whole bucket whose connection closes or drains as it starts now fails as an incomplete read. It used to wait forever, which kept the process from ending and logged "closed connection" every 30 seconds.
- 760c568: When two Cotal programs needed the same new folder under `.cotal` at the same moment, one of them could fail with "EEXIST: file already exists, mkdir". Both now use the folder.
- e910333: Changing an agent's skills handles five small cases better:
  
  - A skill you choose and take off again before the agent could take it is no longer reported as still listed when the program has a skill of its own by that name.
  - A change of a Claude Code agent's skills that Claude Code confirmed is no longer reported as failed when the folder of the earlier set cannot be removed, for example because a program on Windows has it open.
  - An agent gets the templates of its Operating Model also when the guidance file of its role is blank.
  - When you take the persona and the limits of a Hermes agent away, the profile it keeps for a continued conversation no longer holds the old text in `SOUL.md`.
  - A skill package whose `plugin.json` has `"displayName": null` is refused, as it is for any other value that is not text.
- 039c4e5: The check of a skill package refuses three more cases. A skill may not name `allowed-tools`, `hooks` or `mcpServers` in another spelling, such as `Allowed-Tools`. A `plugin.json` whose `extensions`, or `ai.cotal` in it, is not an object is refused; it was ignored. The library no longer takes a changed package under a version it already holds when the stored copy of that version is damaged.

## 0.236.1

No changes in this release.

## 0.236.0

### Minor Changes

- 3978317: Managers with a long credential history can start faster on repeat boots. The Manager checks its local copy against the broker before using it, and reads the full history if the copy cannot be verified.

### Patch Changes

- a5cdbd9: An agent started from a file is listed by its name. A file in the persona catalog counts as that catalog persona, also when it is given by its path.
- 90ed26d: When the connection to the broker breaks for a moment while older posts are being read, the posts that were on their way are read again. Before, they were lost, and a join, a catch-up or the copy of older posts for a new durable member could report the posts that had arrived as if they were all. When reading again doesn't bring them either, the join fails and says how many posts it delivered, a catch-up says that it has no answer, and the copy fails and does not count as done. At an agent's start, and for older posts of a plugin channel, that shows only as an error or warning event.

## 0.235.0

### Minor Changes

- db33f59: Each agent now has its own list of skills, and you can change the list while the agent runs. `cotal library` shows, checks and adds skill packages, and `cotal agent selection <agent>` adds a skill, changes its version, switches it off or chooses an Operating Model. The change takes effect between turns, and Cotal says a skill is gone only when the application's own list no longer shows it. Your own skills stay as they are. An application that cannot change its skills while it runs asks for a restart of the agent. The list survives sleep and restart, so a skill you switched off stays off. `stacks: [coding]` in an agent file keeps working.

### Patch Changes

- ea3c496: On Windows, Cotal no longer offers to install agent apps that your spaces can't use there. **Agent apps** now says that Cotal can't run Jcode agents on Windows, and that Hermes agents run only in a terminal there. A Manager on Windows lists both as unavailable with that reason, also when they are installed, so nobody picks one for a new agent and sees it fail.
- 120f035: `CotalEndpoint.channelConfigs()` returns the settings of every channel that the endpoint holds in memory, by channel name. It sends no request to the broker. Before, an embedder could only ask for one channel at a time, or list all channels with a read of the whole chat history's subjects.
- 49349e7: An agent that can't start because its claim folder can't be used now says which folder it is, who owns it and what to do. On Linux the folder is `/tmp/cotal-consumers-<uid>`, and another user of the computer can create it first. Until now the message was only "local consumer custody directory is not private to this OS user".
- 6b64741: The delivery service now reads channel posts in smaller batches, as agents do with their waiting messages. This helps keep its connection steady when many large posts arrive at once.
- f4006bb: In a space that serves no files, `cotal_artifact_send` and `cotal_artifact_fetch` now say that no file service answered, that the request did not run, and whom to ask. Before, they said "no describe reply from artifacts within 10000ms on the ep rail". When a file was posted but its confirmation fails, `cotal_artifact_send` now says not to send the file again, because that would create another post.

## 0.234.0

### Patch Changes

- 026ce86: Agents now read waiting messages in smaller batches. This helps them start reliably on slower connections when many messages are waiting. A message too large for a batch is read on its own.
- 0dfd0fd: A workflow run whose journal has lost a record gets that as the reason in more cases. When a journal read has waited 20 seconds without a new record, it asks the broker what it has delivered. If at least one record arrived and none is outstanding, the read ends with an error about missing records, which names the first one where it can tell, and not with a client timeout. If reading the journal times out before a resume is activated, the attempt is reported as released and not as failed: nothing was written, and the program did not run in it. A read that failed keeps its own reason when its consumer cannot be removed afterwards.
- d5f1bfd: One damaged workflow journal no longer keeps a restarted manager from taking back the other runs. The manager reads each run's journal before it takes any run back. A run with a record missing before the last one, or with a record that is not a journal record in a format the manager knows, now stays parked and is named in the manager's log. Before, the first such journal ended the whole scan on every start, and none of the running workflows continued.

## 0.233.0

### Minor Changes

- cafb738: Claude Code agents without a terminal, which is how they run on Windows, can now start with Full access. Allow it once on each computer with `cotal host full-access allow`: it shows Claude Code's whole warning and what your answer covers, and takes a yes that you type. Until you decide, agents and workflow runs of that computer can start such agents, and a start by a person is refused with that command. `cotal host full-access never` refuses everybody, and `reset` goes back.
  
  Such an agent doesn't start in a folder whose own Claude Code settings limit what an agent may do, unless you accepted that folder in Claude Code.

### Patch Changes

- 5ad5d54: A workflow with large results can be resumed. Cotal used to ask for a run's whole journal in one pull and gave it 20 seconds. With 135 MB of results the broker closed the connection, and with 30 MB a connection of 1.5 MB/s was too slow, so every attempt to resume the run failed. The journal is now read in four pulls of 1 MB at a time, and a read that is not complete ends when no new record has arrived for 20 seconds. A result larger than 1 MB, which only a broker with a raised message limit accepts, is pulled alone, up to four at a time. A journal of 5,000 short records takes about a second longer to read over a connection with a 110 ms round trip.

## 0.232.1

### Patch Changes

- 882eac8: An agent on a slow connection can now join a channel that holds many large messages. Cotal used to ask for up to 256 stored messages at once, whatever their size. On a 1.5 MB/s connection, joining a channel with 80 messages of 900 KB ended with the broker closing the connection and 23 of the 80 messages delivered. With this change all 80 arrive and the agent stays connected.
  
  These reads now ask for about 4 MB at a time by default: the replay when an agent joins a channel, reading back the channel messages it missed, and the copies the delivery service makes when a stored membership of a channel begins. History pages and an agent's own stored copies are read as before. Where the broker allows messages of more than 2 MB, it is twice that limit, and a single message that is larger still comes alone. Joining a channel with about 1,000 short messages takes about a second longer over a connection with a 110 ms round trip.

## 0.232.0

### Patch Changes

- 737ed99: A connection with a static credential now takes its channel rights from the credential the broker accepted, so a channel that an owner adds or removes takes effect after the credential renews, without a restart. Where a connection cannot confirm its rights, its tools say that they are last known or unknown. A credential whose channel permissions cannot be read no longer falls back to the launch lists: channel posts and joins are refused with that reason, and stored channel copies wait. A channel family with an excluded channel is shown as partly allowed.
- e9fdbc0: Claude Code conversations can be listed and reopened on systems that give every user a private group, such as Ubuntu.
  
  Claude Code makes its project folder writable by the user's group there, and the launch refused every such folder. The Manager now applies the rule it has for other local folders: the user's own private group is accepted, read again for each launch. A folder its group can write is still refused when that group has another member or the folder has an extended access list. So is a folder of another owner, or one that every account can write. A refused launch says why, and for a refused list the Manager's log does. When an agent reopens its own conversation, the file of that conversation still has to be writable only by its user. A crashed agent still comes back only where its runtime can prove that the old run ended.

## 0.231.0

### Minor Changes

- 2be9634: A remote Manager that starts in a space at the same moment as another Manager could stop with "a concurrent registration for endpoint "manager" took the governance slot first". A remote Manager that loses the slot before it publishes its spec now reads the registration again and tries again, within the 15 seconds it already had for a registration in progress. Other Managers still stop. Core throws this refusal as the new `GovernanceSlotCasLost`, still with the code `conflict`.

## 0.230.0

No changes in this release.

## 0.229.1

No changes in this release.

## 0.229.0

No changes in this release.

## 0.228.1

### Patch Changes

- be910f8: A first `cotal up` that is interrupted or times out no longer leaves a space that can never start. The records store used to get its delete protections in a second request. A start that ended before that request left the store without them, and every later `cotal up` stopped with "has a drifted shape". Each authority store now gets its protections in the request that creates it. A space that an earlier release already left this way is still refused.
- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.

## 0.228.0

### Minor Changes

- f974793: A host that edits the grant of a living agent can now cut the agent's read record down to that grant, with `narrowGrantedReads` on its provisioner endpoint. Files, durable joins, mediated history and durable copies then refuse a removed channel without waiting for the agent to connect again. The call only takes away. The host keeps the edit until the call confirms it.
  
  `provisionAgentDurables` takes `currentReads`, which reads the committed grant. It then records only what the request and the grant share, and returns the list it recorded. A provisioner of your own that supports it returns that list from `reissueAcl`.
  
  Both are for hosts that embed Cotal, and nothing calls them for you. A removed channel stays out only if every process that provisions the same agent passes `currentReads` or is kept from running, including a call that began before the edit, and if a restored read record is narrowed again before anything serves it. The embedding guide describes both conditions. A host that uses neither writes the same records as before.

## 0.227.1

No changes in this release.

## 0.227.0

### Patch Changes

- 0ceaf10: Move static Manager route detection into the core grant builders. Connector behavior is unchanged.
- 7c58647: On Windows, the Cotal app can update while a Claude Code, Claude Desktop or Codex chat is connected. Before, an open chat stopped every update until you closed it. Chats you connected earlier still have to be closed for the first update. After it, the next `cotal` command or agent start moves them over, and new chats stay open from then on. If Cotal can't move your chats over, it tells you why.

## 0.226.0

### Patch Changes

- 9f4407f: Interactive managed Claude Code agents now wake from idle messages when Channels are unavailable. The connector uses one command-module or Channel wake per delivery, and a reported input-screen start fails with a specific remedy when neither path is available. Structured headless seats keep using their own incoming-message prompt path.
- b559c93: Static managed seats on connector builds that declare support now send self lifecycle and workflow-turn calls directly to the Manager that launched them.
  
  New credentials replace the six baseline self class routes with exact instance routes, while old class-only credentials retain their existing behavior.

## 0.225.0

No changes in this release.

## 0.224.7

### Patch Changes

- ccfecbc: The records of deleted artifact rows no longer stay for good. Each deleted row of the artifact index left a small marker behind, and nothing removed it. The markers now expire after a day, and the delivery daemon gives the markers from before a lifetime too. A new or restored space has the setting for this from the start. In a space that exists already, `cotal up` turns it on when it starts the space's broker, except where it resumes a preserved stop such as `cotal down --preserve-state` makes, and on a running mesh that no service stack manages. Until then a space works as before and its markers stay. A bucket scan also no longer waits for good when the last entry it was to read expires first.

## 0.224.6

### Patch Changes

- 6d074e1: The list of who started an agent, which is stored on the agent's row, is now checked by one shared rule instead of two copies. For these stored rows, what is accepted and what is refused stays the same. `parseAgentStartChain` in `@cotal-ai/core` now also takes `undefined` as the agent ID, for a row that records none.

## 0.224.5

### Patch Changes

- 98ec88b: The background service can help you sign in to Codex with a browser on another device. This requires Codex 0.118.0 or later and device sign-in enabled in your ChatGPT security settings.
- e44289b: A credential's recorded source is accepted only in the three forms the protocol allows: the root on its own, a chain of handles with none twice, or one session. A mixed or repeated chain, such as the root together with a session, is now refused when the credential is recorded and when the record is read. No released version writes such a chain.

## 0.224.4

No changes in this release.

## 0.224.3

### Patch Changes

- 464d1f0: A process that imports `@cotal-ai/core` no longer loads Node's HTTP client at start. It is loaded with the first direct artifact upload, which saves 1.7 MB in every agent and command.
- d1556c8: A space comes online on a connection where the sign-in service answers slowly. A Manager's start gave up when its sign-in proof took longer than 30 seconds, and the next start began again from nothing. It now waits up to 50 seconds. Any other request that asks for a proof still starts with the default of 30 seconds, and `COTAL_IDP_TIMEOUT_MS` still sets both.

## 0.224.2

No changes in this release.

## 0.224.1

### Patch Changes

- 5717720: A computer on a connection that stalls now and then connects to its spaces sooner. At each start the Manager reads its contracts from the space, and one read that got no answer in time ended the whole start, so the next one began again. It now asks again, and starts no further attempt after a minute. A read that fails for another reason is not asked again.

## 0.224.0

### Minor Changes

- 7e0bb8b: The `artifacts` endpoint runs a command only for the member that published it, as the broker states it. Each space that serves files gets a second NATS account for the requests. Agents and their credentials do not change. A space that already serves files on a broker started by `cotal up` needs `cotal down`, then `cotal up --serve artifacts`, once after the update: until then files are not served, and everything else is. A standalone broker on the full account resolver takes the account while it runs. **A root that holds no system signing seed, as one created before 0.97 may, stops serving files: registering ends the credentials issued before, which it cannot do.** On a broker with one space, `cotal down`, then `cotal up --rotate-sys --serve artifacts` gives it one. Earlier full backups cannot be restored after that rotation, so take a new `cotal backup`. The broker has to be nats-server 2.12.6 or later. A host that writes the broker's configuration itself calls `requestAccountFor` and preloads the account it returns, and gives `bootstrapDaemonEndpoint` the system signing seed. An earlier release still serves the space, without this check.

## 0.223.1

No changes in this release.

## 0.223.0

### Minor Changes

- ce8cd2e: A file can be as large as the space's store takes. A store that takes bytes directly declares its largest object in `ArtifactStoreDirect.maxObjectBytes`; one that declares nothing takes 256 MiB, as does the default store. The `artifacts` endpoint is at revision 4, which bounds `size` and `offset` only as whole numbers of at most 2^53 - 1. An upload of a large file is held longer than an hour, by the time its bytes take. When an upload ends, the daemon empties the uploaded copy, so a direct store needs the new `ArtifactStoreDirectAt.emptyStaged`, and the daemon does not serve a store without it. `cotal_artifact_send` and `cotal_artifact_fetch` read and write a file a piece at a time, and a fetched file gets its name only once its bytes match the digest. In `@cotal-ai/core`, `putArtifact` takes an `ArtifactSource` in place of the bytes, `fetchArtifactTo` hands on each piece as it arrives, `fetchArtifact` refuses a file of more than 256 MiB because it holds it in memory, a commit whose answer was lost is asked for again, and a part of a download that broke off is fetched again.

### Patch Changes

- 1e6ed18: When a sleeping agent's presence keeper cannot be shut out, the refused wake or stop says what failed.
  Before, it quoted the endpoint registration barrier: a barrier that retries, a gate that stays
  frozen, or a delivery daemon to start while that daemon was running and had refused. The registration
  barrier's own refusals keep their words.
- 81f374e: A manager that holds the space's signing key now issues agent access for the space's plugin channel setting. Spawns and chat sessions read the record before they mint and refuse when it cannot be read, and a workflow run reads it before it mints its mediator credential. Renewing a static agent's credential keeps the setting it was first issued with, while re-signing a run's mediator credential follows the current record; a periodic run renewal that cannot read the record logs that and keeps the credential it has. A persona definition mints no agent credential. When it has to fit its definer's grant, the read access it would get (`allowSubscribe`, or `subscribe` where that list is empty) and its post list are bounded under the record, and it is refused when the record cannot be read. A definition that names no channel, capability or `endpoints` field needs no grant, and an exempt definer on a static space is not bounded. A saved persona is not a grant, and a spawn refuses one that is invalid at use. A holder liveness check with a retry wait checks its deadline on the monotonic clock before each credential an attempt mints and before each `principalLiveness` request; a read already started may continue through its connection and KV work. A final lease diagnosis that reads the lease now reads the space's plugin channel setting first, so a refusal can arrive one bounded record read later than before. When the delivery daemon refuses the query, the refusal gives its reason and the final lease diagnosis. When no usable reply came back or no query was sent, the refusal also says which, reports the lease read before the last attempted query, when there was one, apart from the final reading, keeps any earlier reading when the final diagnosis does not finish, and does not conclude that the daemon is unreachable. `@cotal-ai/core` now exports `withLegacyPluginChannelDeny`, and `@cotal-ai/workspace` exports `readScopedPluginChannelState`. Nothing switches plugin channels on.
- 5875ecb: A computer on a slow connection reconnects to its space sooner, for example just after it wakes from sleep. At each start the Manager reads every credential row it has kept, and it said nothing while it read. The background service took a slow read for a hung start and stopped it after 90 seconds, so the next start began the read again. The Manager now reports how many rows it has read, and the background service lets a read that keeps moving finish. A read that receives nothing for 90 seconds is still stopped.

## 0.222.0

### Minor Changes

- 07c140d: A space can limit how many bytes of files it stores: for the whole space, for each owner, or for one owner. `put-begin` refuses a file past the limit with one sentence that carries no amount. A limit removes no file, and a commit is not checked against it. The delivery-admin read `artifactUsage` tells an operator how many files and bytes each owner keeps, and how many bytes its uploads that have begun and not ended declare.

### Patch Changes

- 34a1a54: Recalling a plugin channel from a saved position no longer reports possible loss only because you posted in that channel yourself. The check now covers the position of every post the read fetches, including your own and others it does not return. `dropped: false` means no gap was observed through the last fetched position and gives no assurance beyond it, so a read that returns no messages can now answer `false`. One case that reported no loss before now reports possible loss: the posts you get back run without a gap from your saved position, and a position is missing between them and a later post that is not returned to you, such as your own. Where the returned posts already had a gap, possible loss was reported before too.
- 0695e12: A manager on a slow link now switches its busy connections to a renewed credential. Before, a connection that always had a request in flight never took the new credential, logged a line about it every 6 seconds, and was closed by the broker when the old one expired. The manager now holds new requests briefly after a busy try, lets those in flight finish, and then reconnects. A held request keeps its own timeout, and fails unsent if that runs out first. Tries that fail in a row for the same reason log it once, with the connection's duty and, when it is busy, how many requests were in flight. The sweep of elapsed turns also runs one pass at a time, so passes no longer pile up on a slow link.
- ebaec0a: A host's first start after an update revokes its superseded credential rows with one request for each row. Before, it read every row a second time, although it had just read the whole set, so a host with thousands of old rows took about twice as many requests on a slow link. A row that changes in between is still read again before it is revoked.

## 0.221.0

No changes in this release.

## 0.220.0

### Minor Changes

- 57572ef: Five credential profiles are now refused a direct publish to the key that tells clients whether plugin channels are on. The `channel-writer`, `channel-purger`, `teardown`, `provisioner` and `run-mediator` permissions deny publish on `=plugin-channel-space` in the channel registry, and keep their other registry writes. This does not make the key safe from them. Two other paths to this key remain open for these profiles and are tracked. `run-driver` has no channel registry row and is unchanged. The `initializePluginChannelState` mint option and `initializePluginChannelSpaceState` are removed, a `permissionsFor` or mint call that still passes the option now throws, and `pluginChannelSpaceStateSubject` and `PLUGIN_CHANNEL_PROJECTION_KEY` are now exported. A credential minted before this release keeps its old permissions until it is minted again.

## 0.219.1

### Patch Changes

- d794ac6: Make full backups work while plugin channels are switched on. They include the plugin history and its delivery checkpoint. Registry-only backups are refused unless both switch records read as off, and restoring plugin history remains unsupported.
- d794ac6: Say why a restore is refused over plugin channels. This covers a backup carrying plugin history, on a space with authentication a preserved store with plugin channels switched on, and a restored store whose server record is on or whose client record is not absent or off. All answer `UNSUPPORTED`. This includes a full restore that was accepted before: one whose restored server record is not on while its client record is on, malformed or deleted is now refused, with reason `plugin-channels-restore-artifact`. `@cotal-ai/core` now exports `readPluginChannelRouteProjection`.

## 0.219.0

### Minor Changes

- 36573cf: Auth readers now accept enabled plugin channel records while maintenance commands keep refusing them with a typed error. The first release containing this change is the minimum release an auth server must run before any space is switched on.

### Patch Changes

- 1f58e59: Advisory lock acquisition now refuses a dangling symbolic link at the lock or reclaim path immediately instead of waiting forever.

## 0.218.0

### Patch Changes

- d71a2aa: Connector event emitters now refuse startup when a principal subject record is behind its thread log, before another frame can freeze or publish. The refusal names both positions and the supported recovery choices.
- 8097574: Cotal can update and remove declared agent apps through the enrolled account's background service.
  
  Updates and removals use only maker procedures cached with the connector. Cotal records its own verified installs before allowing removal and checks the resulting state and version after every change.

## 0.217.0

### Minor Changes

- 22d0396: A persona can ask its harness to load a bundled stack of agent skills for its own launch.
  
  An agent file takes a new `stacks:` list, and the one stack shipped today is `coding`: 17 skills for
  tracing, designing, building, fixing, reviewing, migrating, releasing and handing over a change. The
  launcher carries the list from the persona to the connector, and every relaunch path resolves it
  again, so a seat keeps its stacks across restart, resume, wake and upgrade. An agent whose persona
  names no stack gets none, whichever harness it runs on.
  
  Each harness loads the stack through its own on-demand skill loading, which lists a skill's name and
  description and reads its body only when the agent uses it: Claude Code takes a second plugin
  directory, pi a skill directory, OpenCode the inline configuration's skill folders in the shape its
  resolved line reads, Hermes the managed profile's external skill directories, and Jcode and Codex
  links in the private home Cotal owns for the seat. Nothing is copied into a person's own skill
  folders, no configuration of theirs is edited, nothing is installed machine-wide, no skill text
  enters a prompt, a relaunch leaves no duplicate, and live sessions are not restarted. A harness that
  cannot load the stack for a launch refuses the launch and names the harness and the stack, as Hermes
  does for a launch pointed at a person's own profile. A Jcode or Codex seat's private home outlives
  one launch, so a launch of that seat whose persona has dropped the stack removes the links the
  earlier launch made.
  
  The published binary ships the stack once through its workspace package. The Manager and direct CLI
  launch resolve each name to that bundle before calling a connector, so built-in and later-installed
  connectors receive the same absolute bundle root without looking for data beside their own bundle.
  
  A manifest launch and an inline persona record carry no stacks: both are closed records with no
  field for them. A `stacks` list in the prompt frontmatter of a new `cotal_persona` definition is saved
  to the catalog and reaches a later spawn of that persona by name. A redefinition keeps the stored
  list whatever its prompt says, as it keeps the stored grants, so a saved persona's stacks change
  only in its file on the Manager's host.

## 0.216.0

No changes in this release.

## 0.215.0

### Minor Changes

- d751603: The authority can keep an agent's start chain in its own create-only record. A first link writes `agentchain.<agentUid>` as `{ v: 1, agentUid, startChain }` before it writes the identity record, and the link commits when its winner row is recorded after both. A first link is checked against its ID's reservation, the identity row and the chain row at commit, before its chain, identity and winner rows are written. A first link that is refused there leaves the proof pin, reservation, journal and binding it wrote when it was reserved and bound. A later link never rewrites the chain record. Core exports the record's key and strict parsers, and auth gains a reader that returns the recorded chain once the first link's winner row is recorded, whichever link is current later, and a check that a managed row's chain equals the record. Nothing writes one yet in a running space: a bound link still waits for the link switch, which this release refuses.
- 9c0b435: Claude Code seats that Cotal launches can now keep MCP servers added from Cotal Cloud for their next
  start. A saved server goes into a file in the seat's private folder, and Claude Code never reads it:
  each launch checks the file, its folders and every entry again, consent included, and passes Claude
  Code a private copy of the servers that still pass, before the operator's own configs. Each saved
  server shows as its own row with whether it was passed and why not. Both seat modes offer saved changes
  when the computer's user ran `cotal host mcp allow`; a structured seat also offers session changes. A
  saved server may refer only to variables from the seat's approved `spawn.env` that Claude Code
  receives, a write past 256 KiB or 256 entries is refused `full`, and a seat launched with exclusive MCP
  gets no seat file. Saved servers are not offered on Windows.
  
  Across connectors, a connector's native-controls lookups now change only when the lane admits the
  page they came from, and a connector whose page commit is not synchronous loses that kind of native
  control until the agent restarts.
- 5b65223: The owner can add and remove MCP servers on a structured Claude Code agent, and add, enable, disable
  and remove them on a managed OpenCode agent, from Cotal Cloud, for the running session, on a computer
  whose user allowed it with `cotal host mcp allow`. The `agent` endpoint is revision 17 with three new
  commands: `mcp-templates` says what the runtime offers, `mcp-change` makes one change, and
  `mcp-change-state` reads it. Claude Code takes stdio, HTTP and SSE servers; OpenCode takes stdio and
  streamable HTTP. The consent is off by default, the Manager pins it into each agent at launch, and
  `mcp-templates` reports it as `consent`. Each hop to the broker must be protected on the live
  connection, where the transport's own TLS or `wss` socket counts, an `http` server must be on the same
  computer, and every `mcp-change` refusal carries one fixed detail. On OpenCode the existing MCP actions
  now wait for OpenCode to answer instead of timing out. OpenCode MCP rows no longer show
  the server's own title, the Codex connector no longer logs the app-server's raw output, and the
  OpenCode launcher keeps the server's startup output in its private boot log.
- 90bf2de: An owner can send words to an OpenCode agent's session while it works. OpenCode decides whether the running turn or the next one takes them. Agent endpoint revision 18 adds the owner-only `session-steer` command, which hands the words to the harness once and answers at the first native signal (`queued`, `inserted`, `turn-started` or `handed-over`), or says the outcome is not known. A key replays its answer for at least 15 minutes, and its words go to the agent at most once; a repeat sets `lookup: true`, which never sends them and answers `not-found` when the agent has no record. Presence gains `sessionSteer`. OpenCode serves it on published releases 2.1.2 to 2.6.5 of the binary the seat launched, and a send keeps the seat busy until OpenCode answers it. OwnerSession gains `sessionSteer` and the labels a page shows, and repeats a key only as a lookup, only for a send whose outcome is not known, on the process it first went to. A connector can close its command lane while it stays connected: queued and later owner commands and turns are refused `unavailable` with its reason, and presence stops offering them. OpenCode does so once the seat's own session is deleted or its status could not be verified, each with its own reason.
- b03dc27: A run admission can now carry an optional `starter`, and the core reader accepts it; nothing writes it yet. When present it must be an object that is not a Proxy, with prototype `Object.prototype` or null, whose only own members are its enumerable `kind` and `id` data properties, with no hidden, symbol or accessor own member: kind `agent` with a permanent agent ID, or kind `person` with a person key. The reader reads only those two own properties and runs no caller code, so nothing inherited can stand in for them. Anything else makes the whole admission unreadable, and an admission without `starter` reads and serializes as before.

### Patch Changes

- 2aa2b3f: The access evaluator now decides a `call` action, and the credential builder can lower a `call` forbid to broker rows. A forbid on one endpoint instance and its commands becomes a publish deny on every request form that can reach it: the class, scatter and instance rails on both rail versions, and the journal subject. The allow rows those denies cover are dropped, because a deny on a class form cannot name one instance and the queue group routes it to any. The `callForbids` option of `permissionsFor` carries the forbids, only the profiles whose credential holds endpoint request rows accept it, a value that is no array or forbids that leave no publish allow row are refused, and a mint without it is byte for byte what it was. Nothing passes the option yet, so no credential changes until a later release wires it in.
- 0455e35: `CONVERSATION_BASELINE` and `CONVERSATION_SUGGESTED` are deep-frozen at their export site, like every
  other exported collection in `@cotal-ai/core`. Both were shared singletons any consumer could mutate
  for every other consumer in the same process, and `CONVERSATION_BASELINE` holds three arrays, so a
  single `Object.freeze` on the object would have left them open. No shipped code mutates either one,
  so nothing changes for a caller that was using them as the constants they are meant to be.
- 41c1410: An agent that receives a durable message and neither accepts nor declines it no longer grows in
  memory while the broker keeps redelivering it. The endpoint kept one record per delivery, and each
  record held the message's own bytes, so a copy left unanswered for a few redelivery rounds was held
  several times over: measured on a receiver holding 400 unanswered 64 KiB messages, the process held
  about 200 MiB and released none of it until the endpoint stopped, and renewing the connection in
  place released none either. The endpoint now keeps one record per message waiting on it, holding
  where to answer it and not the message, and a redelivery takes that record over. Accepting a message
  through any of its delivery handles drops its record, including a handle the agent held while the
  broker redelivered the message, because an acceptance addresses the message rather than one delivery
  of it. Declining through such a held handle keeps the later delivery's record, because a declined
  message is still waiting and that record is what a handoff stop answers. Accepting, declining and
  reporting progress behave as before for the agent, including across a connection renewal, and a
  handoff stop still declines whatever is still waiting so the next reader gets it at once.

## 0.214.0

### Minor Changes

- 987541f: A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` out of `cotal_connect` now asks the approval page to show spawn and run already ticked. The plugin sends a new advisory `suggested: ["run", "spawn"]` beside `selection` on a new request, only to a mesh that advertises `cloudCapabilities.conversationIdentitySuggestions` version 1, and never on a resume. On a signed-in mesh, an explicit empty `capabilities` list with no channels and no role asks for neither: it opens a request with no selection and no suggestion. It is never a grant: the person can untick either item, and the issued grant is what they approved. The gateway option `suggest` is off by default, so other embedders are unchanged, and `suggested` is bound into the resume commitment only when it is present. `cotal app-identity provision` takes `--suggest`, and core exports `CONVERSATION_SUGGESTED` and `checkConversationSuggested`.

## 0.213.2

### Patch Changes

- f1b7f41: Report a plugin-channel loss that sits behind the reader's own post. `recallChannel` decided whether
  a channel had lost anything above the caller's saved position by comparing that position to the first
  message of the UNFILTERED list, while the rows it returns are built a few statements later by
  discarding the reader's own echoes, malformed envelopes and stored-origin headers. A discarded
  message landing right above the watermark therefore satisfied the completeness test on behalf of a
  window the caller never saw, and a peer's message evicted above it was reported as no loss at all.
  The test now reads the first position the caller is actually given, and reports possibly-incomplete
  when nothing above the watermark survived the filter. A new live-broker suite,
  `pnpm smoke:plugin-channel-recall`, covers both directions.
- d72df61: Report a plugin-channel loss that falls inside a recalled window, not only at its head. The previous
  change made `recallChannel` test the first position the caller is given; that test still looked only
  at the head, so the same eviction was reported or hidden depending on where it fell. A message of the
  channel's own, evicted between two messages the caller does receive, came back as no loss: the read
  returned positions 2, 4 and 5 with 3 gone and answered `dropped: false`. The test now holds for the
  whole window, which is intact only when the returned positions run from the caller's mark upward with
  nothing missing.
  
  The gap this reports is one it cannot attribute. A plugin channel shares one stream with every other
  plugin channel in its space, so a missing position may be a sibling's message rather than a loss of
  this channel's. Over-reporting was already the behaviour at the head and is the safe direction; the
  unsafe one is answering `false` over a gap.
  
  Because that makes a plugin channel report an unaccounted position on most reads, the one caller that
  turns it into words now says it once per channel per focus episode instead of once per read. The
  wording is unchanged, there is no exemption for plugin channels, and the mark is taken where the
  warning is rendered rather than where the recall runs, so a programmatic `recallAmbient` cannot
  consume a reader's only telling. `droppedChannels` itself stays complete for every caller.

## 0.213.1

### Patch Changes

- 39bc23e: A saved position on an isolated plugin channel can now be bound to the routing epoch it was taken
  in, so a reset cannot make it look valid.
  
  A channel can look isolated before and after a reset while the old position no longer names a safe
  starting point, and the existing reads cannot tell those apart. `channelFrontier(channel,
  { bindEpoch: true })` returns `{ space, channel, epoch, seq }` instead of a bare number, and
  `recallChannel` accepts that whole value. It checks the routing projection before and after the
  read and refuses when the binding is unknown or has changed, including a switch that finished
  before this connection was cut.
  
  Opt-in: passing a number behaves as before and carries no epoch check. Existing callers are
  unchanged, and the endpoint gains no broker grant.
- 8f5e1a6: A session-ledger create the Manager could not perform no longer reports the session as already
  redeemed.
  
  The Manager's own session-ledger adapter caught every exception from its create and answered
  `exists`. That answer is a claim, not a shrug: core's redemption path reads it as the issuing
  create-CAS having been burned and refuses the attach with `permission-denied`, saying the session is
  already redeemed and that only an exact replay of the winning grant can re-release it. With a bare
  catch, every storage failure said that. A publish the connection's grant does not carry, a timeout,
  a dropped connection, a broker that is not there.
  
  Measured on a mixed-version stack: a first attach failed that way before any input, and the message
  gave the operator no way to tell it from a real replay.
  
  Only a lost create-only CAS now answers `exists`. A refused publish answers `permission-denied` with
  the outcome `not-executed`, and any other failure answers `unavailable` and says the outcome is
  unknown.
  
  The `SessionLedger.createIssuing` contract in core now says this, so the next implementation of that
  interface is told what `exists` means before it writes a catch. The interface had documented the
  return values and not the failures, and both implementations had drifted apart on them.

## 0.213.0

### Minor Changes

- f8873a2: A spawn now refuses a model its application's catalog does not list, before anything launches. Before, only a chosen variant or mode was checked, so a spawn that named a model the application could not run started a seat whose first turn failed. A catalog row may now list aliases: Claude lists the model each alias resolves to, so a spawn takes `claude-opus-5-5` as well as `opus`. A connector may also say which model its application runs for a value the list does not show: Claude asks `claude`, so a spawn takes `best`, `opusplan` and the `[1m]` forms as the listed model each runs. A catalog may also say it is incomplete: Claude does so unless it is signed in with a claude.ai subscription, since an API key or another endpoint can serve models its list does not show. The model is left to the application when it lists no catalog, its catalog is incomplete or reports none, or the catalog or that answer cannot be read.

### Patch Changes

- dac9ca7: An agent that stops or drops off the mesh while it waits for an approval or an answer no longer shows as waiting for one. Its offline roster row, in `cotal_roster`, `cotal who`, `cotal ps` and the dashboard, used to keep the `approval` or `input` condition with its age, such as `offline (approval for 7m)`, so a caller could keep waiting on a helper that was already gone. The offline record now drops those two conditions. Other conditions, such as `auth`, stay, because they can say why the agent left.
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
- 45a5a0b: Prepare credential mints for registry resolution without changing the grants issued today. The dormant mint path binds `resolve` to an agent's listing generation and keeps class `describe` for the five reserved endpoints.

## 0.212.0

### Patch Changes

- beeea77: Agents can resolve an endpoint through the registry when the broker refuses its class describe. The client uses its listing generation, pins an authorized instance and verifies the command schemas. A registry visibility refusal or an absent registry is reported directly.
- 05252ef: A Manager now writes each session's ledger row under its own serving instance, and its session-ledger credential may no longer write another Manager's row. The credential held a one-token `session.*` grant, so any Manager in a space could overwrite any session's row, a peer's included. It is now also pinned to `session.<instanceId>.*` for the instance it was minted for, and the profile refuses to mint without that pin. The pin comes from the registration's own instance rather than from any new request field, and the one-token grant stays beside it while the unscoped key is still in use, so a Manager of an earlier release keeps working against an updated auth service. The session claim the exchange stamps carries the row's own serving instance rather than the caller's, so the callout re-checks the same row the exchange read.

## 0.211.3

### Patch Changes

- 933fd47: Prepare the registry to resolve endpoints according to the caller's visibility and current call rights. The answer engine checks the recorded ceiling first and keeps hidden replies free of cluster digests and command-to-instance mappings. Registry hosts continue to serve revision 1.

## 0.211.2

### Patch Changes

- c6bea2f: Keep a credential's history and stream reads inside the channels its read policy allows, when an issuer passes the channel-policy inputs. A pinned history create that overlaps a read forbid is omitted and its name is returned for a trusted reader, the delivery bind follows the reads a credential keeps, and an observer or admin given the new `governedRead` input holds only its own history readers and one create per allowed channel. No caller passes these inputs yet, so minted credentials are unchanged.
- 98a28ff: Add the presence check needed to confirm that an endpoint visibility change is in force. The check names old serving credentials that still need verified eviction and requires repeated clean roster reads over six seconds. Tests also check that serving credentials have no presence write grants. This does not activate endpoint visibility rules or change existing grants.
- 41a52a1: Prepare registry hosts to honor a recorded discovery Stop in spaces without policy. The read side uses only receipts for the current space birth and refuses listings when the decision cannot be read. The shipped deployment does not yet read or write discovery receipts.
- 0eff7a2: Core clients can list endpoints from either registry revision 1 or revision 2. The revision 2 contract also defines `resolve` with closed response schemas for each visibility case. Registry hosts continue to serve revision 1.
- 3eb96a9: A Manager now publishes the anchors of its session signing keys in its own service status, as `sessionAnchors`. The first anchor is in the status the registration writes, and a renewed key signs only after its anchor is written there. If that write fails, the current key keeps signing until its window ends. Core keeps the stored anchors through supervisor writes and through instance writes that name none, within one process epoch. Nothing reads the field yet.
- d62340c: The auth service now ends sessions that ran out of time. A session is normally closed by the manager serving it; when that manager crashed, was killed or lost its connection, nothing collected the session and both of its per-session credentials stayed presentable until they expired on their own. Every 30 seconds the service walks the session store, sets an expired row to `expired`, revokes both credentials, and retries a credential whose revoke failed on a later pass. It walks with the leader-served stream read and creates no consumer, re-reads each key before acting on it, pins each write to that revision, and never deletes a row. The idle-work census reads the same store, so a space with live or uncollected sessions is no longer reported as settled. SPEC 13.6, 13.9 and 13.12 named the auth store for these rows and now name the dedicated sessions store, which is where they have been written.
- 3fc07ff: A terminal session's ledger row has a second key under the instance that serves it, `session.<instanceId>.<sessionId>`. The exchange, the callout and the session-connection sweep read that key first where they know the serving instance, and read the older `session.<sessionId>` only where the scoped key has never been written. A deleted scoped row ends the session instead of sending the read to the older key, and a row stored under a scoped key must name that key's instance. The `session-caller` claim gains an optional `instanceId`. Nothing writes the new key yet, so no session is accepted or refused differently after this change.

## 0.211.1

No changes in this release.

## 0.211.0

### Minor Changes

- e7f2c9f: Let native MCP enable, disable, and remove offers say whether their effects last for the running session or are saved to harness configuration. Readers that pin the earlier native-controls contract still get the original reply shape.

### Patch Changes

- 0a87edb: Add the channel-policy inputs an issuer uses to lower access rules into an agent's channel rows, and the auth compile that produces them. No caller passes them yet, so minted credentials are unchanged. SPEC §15.4 now states that, when access rules are compiled into a principal's rows, an exact `events.<owner>.<actor>` grant confers that actor's payload reads only to a principal with payload authority over it, and that a channel-side tag, a pattern or `same` never does.

## 0.210.0

### Minor Changes

- 773f5f9: A computer's owner can use the dedicated `agent-apps` scope to read installed harness versions from its hosted Manager. The read checks the running service and does not check sign-in or change any applications.

### Patch Changes

- 7b4ee24: The listing release fence now awaits the connect recheck, so a listing whose parent edge breaks before it commits is refused cleanly. readAcceptedRow reads the Direct Get status code: a missing row is refused as permission-denied, and any other failed read or an empty body throws instead of a JSON parse error.
- 8251589: Expose the current channel route and the stream position for a channel. Endpoint observers can opt in to reading the route with their existing permissions.
- b7d4322: Refuse a chat purge of an isolated plugin thread before changing history, labels or saved settings. For reserved chat names, verify that the same legacy routing epoch still applies before each cleanup step.
- 5c12727: Use the space's channel route when joining, listing and posting to plugin threads. Chat wildcards no longer select plugin threads as destinations. Show that plugin joins use retained history. Keep plugin attention preferences local, so the roster no longer names muted plugin threads in its hints to senders.
- 3c38fe9: Signed-in endpoints can list their current grants after `CotalEndpoint.reconnect()` even when the bearer has not changed.

## 0.209.0

### Minor Changes

- 10cf0e7: Let a dedicated Linux Manager share one OpenCode 2 server for self-contained assignments that use only direct Cotal tools. Each worker keeps its own mesh identity and native conversation.

## 0.208.0

### Minor Changes

- ba56fe0: Let a dedicated Linux Manager run private OpenCode 2 coding workers without terminal viewers. Ordinary Managers keep their terminal viewers. When an older preserved seat has no session record, recover its original conversation after exit or refuse to start it.
- 9d53c6a: Install and refresh the Pi extension through Cotal setup. Enable personal OpenCode 2 chats without manual edits to OpenCode settings, keeping existing opt-ins and managed launches separate. Refresh installed Hermes plugins without changing which chats are enabled. Mark the status rows that report personal chat readiness. Clarify Claude Desktop setup and show a restart message that applies to the app using the plugin.

### Patch Changes

- a9168b0: Desktop can set up chats for apps it finds outside the background service’s search path. The setup check and plugin commands use the same search path as Agent apps.
- 3321862: The auth callout now records every connection it admits in user mode, so a credential's live connections can be found later. Each one gets a create-only `conn.<lifecycleUid>.<credentialId>.<serverId>.<cid>` row in the auth store with a lifetime no shorter than the connection's JWT, and a failed write refuses the connect. The service endpoint arm records its connection too, under its native root credential. The auth service and the callout replica write the rows from their existing store connections, and the service callout writer writes the service endpoint rows. Those three connections gain create access to the `conn.` family, and binding the lifecycle registry now refuses a broker below NATS 2.12, which the per-row lifetime needs.
- 2dfb6eb: A same-lifecycle credential reissue in a policy-enabled space can now rotate the lifecycle's root credential, and nothing calls it yet. The head moves its current root id by a revision-pinned compare-and-swap before the replacement is released, and any change other than a pure widening revokes the superseded root rows without dropping a live connection. The core export `headRotateCurrentRootCredential` takes a `headRevision`, the revision of the head read the caller decided on, and refuses with a conflict when the head is at another revision.

## 0.207.0

### Minor Changes

- 4545803: Add session rename and temporary MCP connection controls to supported OpenCode 2 seats, including browser sign-in on local static-auth seats. Let the Manager fork an idle local session named with `--resume` using the same snapshot path as the saved-session picker.
- c41bdc4: Read and reorder an agent's queued turns without interrupting the turn it is running. Agent endpoint revision 15 adds the owner-only `queue` and `queue-move` commands, and OwnerSession reconciles their order with the `sent` list and sends each move once.
- 2f0ad18: Send an already queued turn now without sending its words or images again. Agent endpoint revision 14 accepts a queued turn id, preserves that id and prioritizes the turn before stopping the running turn. The owner session exposes `turnNow(id, key)`, and existing text calls keep their original contract pin.

### Patch Changes

- f13a693: Agents with the `artifacts` capability can send a workspace file to a channel they may post to. Use `cotal_artifact_send` with a channel and file path, and optionally include text, an attachment name, or a media type. The tool uploads the file, posts one reference, confirms the attachment, and returns the digest, channel, and chat sequence. If confirmation fails, it reports the stored post's sequence without posting again.
- 468a21c: Add a target-pinned ephemeral JetStream pause profile, local turn-boundary hold coordinator, and local CLI update cutover caller for pausing an occupied legacy Manager's per-seat durables at idle turn boundaries within a 600 s pre-prepare cap, preserving and resuming seats on the replacement Manager, and lifting holds cleanly without moving when the cap is reached.
- bcab779: A Claude plugin refresh that cannot run during an update is shown as deferred, with its reason, instead of refreshed. The update still succeeds.
- 8f40ec2: A Codex agent started on this version or later moves to the newer connector when an updated Manager takes it over, without restarting Codex or losing its turn. An agent started on an earlier version keeps the connector it started with.
- 4d562ac: Other requests can run while an agent prepares its commands for the first time. Every command is validated before all are registered together, and registration is refused once shutdown begins.
- 7203267: A hosted Manager that holds custodied seats or sleeping seats moves onto an updated runtime together with its active workflows, without ending a seat or losing workflow progress.
  
  The machine daemon checks the replacement's installed entry and its sign-in before it releases anything. Custodied seats are released to the replacement, which adopts them and retries in the background. An active workflow is handed over between two effects and resumes on the replacement at its next step.
- 2eb83f3: Cotal now flushes its private records, such as sign-in and update state files, to disk when it saves them, so a power cut right after a save is less likely to leave one empty or missing.
- 2e29a61: An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.
- d3239b7: A Codex agent preserved before its session pointer was recorded resumes its existing conversation when one rollout in the agent's own Codex folder matches the agent's working folder and was written after the agent's recorded start. An OpenCode agent preserved before its session pointer was recorded copies its database files into a new per-lifecycle store after source exit is proved and resumes when one session matches in its event log or copied store. With none, more than one, or a check failure, Codex and OpenCode agents are not resumed and the refusal names the cause. A Claude Code agent preserved before its session pointer was recorded resumes its existing conversation when one session matches in Cotal's own events log for that seat, and resumes in a new conversation while logging the cause when none matches. `@cotal-ai/core` exports `namedSeatHomeDir`, the folder a named agent's private home is kept under.
- 0fd8187: Offer MCP sign-in and the account inventory on OpenCode 2.4.3 seats when the hosted Manager and seat have the same owner, the selected model has a supported provider key in the seat's env vars, and the launcher verifies the private credential store. Credentials stay with that seat lifecycle.

## 0.206.0

### Minor Changes

- 7c4515f: An agent's owner can now stop the running turn and send new words in its place in one call. The `agent` endpoint, revision 13, adds `turn-now`: the agent queues the words ahead of everything else, stops only the turn that was running, and starts nothing until that stop answers, so the stop never reaches the new words. A key makes a repeat answer the first answer. Presence shows `agentEndpoint.turnNow` where it is served: Claude Code structured seats, Claude Code plugin seats with an event plane, and Codex.
- 29b892a: Hosted retained-agent validation now returns typed refusals for revoked, retired, superseded and unknown lifecycles so a Manager can tell a permanently invalid seat apart from a damaged local token or a transient registry fault.
- 719af3c: A steer on a Claude Code seat no longer says its words were delivered while they sit in the plugin's own list, and a steer whose turn is stopped before the next tool call now reads refused, with its words still readable. The agent answers `unavailable` with outcome `unknown` and a `steer-state` detail whose state is `pending`, frees the hand-over slot, and keeps the key. A repeat under the key then reads `delivered` once Claude Code accepted the words as a row for the turn's next request, which is all Claude Code reports, `refused` with `failed-precondition` when the turn ended first, and `unknown` when the seat cannot tell, never `delivered`. At most 5 steers wait this way at once.
  
  Each steer is now an item of the read-back store from its hand-over, `taken` until it settles, with its words as the preview, so a page that follows `sent` sees the change when the store's `seq` moves and needs no second request. The command mod parks a `settle` request for each queued steer and answers it when Claude Code accepted the words or the turn ended without them. The owner session reads `pending` as `taken`; a reader built before this change reads that state as no state and shows the steer as lost.
  
  An agent's `agentEndpoint` presence gains the optional words `steerReach` (`next-request` or `tool-boundary`) and `steerAs` (`user` or `note`), shown only while it serves `steer` and its connector can say. The Claude Code seat shows `tool-boundary` and `note`; Codex shows neither. No command, schema or digest of the `agent` cluster changes.

## 0.205.2

### Patch Changes

- 10f5d38: Setting up the streams of a space that already exists sends 34 requests to the broker where it sent 45, for a space without plugin channels. Setup reads each of the space's 33 streams once. For 12 of them it sends a create only when the read does not show the config the stream should have, and the broker still refuses one that differs. The other streams are created only when they are absent. A read the broker refuses or does not answer is an error, and is not taken for a missing stream.

## 0.205.1

### Patch Changes

- e167d8e: An endpoint describe that gets no reply now waits longer between its repeat requests, so a 10 second wait sends about 8 requests where it sent about 40. The gap starts at 250 ms and doubles up to 2 seconds inside the same deadline, so a manager that registers late is still found, at most 2 seconds after it registers.

## 0.205.0

### Minor Changes

- ac4e910: `fetchArtifact`, `beginPut` and `commitPut` can now be cancelled with an `AbortSignal`, passed as `{ signal }` in a new optional last argument. Once the signal aborts, the call rejects with the signal's reason, sends no further endpoint call or `fetch-chunk`, and stops a range request that the store has not answered. A call without a signal behaves as before.

## 0.204.0

### Minor Changes

- 98e6b79: An agent holding the `artifacts` capability can now fetch a file attached in a channel it reads with the new `cotal_artifact_fetch` tool, which saves it in the agent's workspace. The tool takes the artifact's digest and channel. It checks the bytes against the digest before writing anything, and saves the file privately at `.cotal/attachments/<digest>/<name>` under the session's workspace root. A symbolic link or another user's file on the way is refused, and the attachments folder holds an ignore file so fetched files stay out of the workspace's commits. A PNG, JPEG, GIF or WebP image of up to 2 MiB also comes back as an image in hosts that show tool images: Claude Code, Codex, Jcode and pi. OpenCode and Hermes give the path. A session started outside a manager has no workspace root, and the tool refuses there.
  
  Each connector now passes the workspace root to every managed session, including one with events off. Only `COTAL_EVENTS` turns on the event plane, as before.
  
  For integrators, `@cotal-ai/core` adds `beginPut` and `commitPut`, the two ends of an artifact put for a caller that hashes the bytes itself and sends them to the upload link, such as a browser. `putArtifact` is unchanged and now uses them. Tool results in `@cotal-ai/connector-core` can carry images.

## 0.203.6

No changes in this release.

## 0.203.5

### Patch Changes

- e2b2354: An update no longer stops a step as too slow because the computer slept or froze while it ran. The release archive check's limits on each npm call and the staging install's idle and overall limits now count the time the update runs, and a pause while the computer sleeps or the update is stopped counts for at most two seconds; each limit and its message are otherwise unchanged. `@cotal-ai/core` exports `runningTimer`, a limit that runs in one-second slices and charges a sleep or a stop at most two seconds.

## 0.203.4

### Patch Changes

- e4f71bc: An OpenCode agent's session database is now removed when the agent is stopped or retired, and a new agent with the same name no longer opens an earlier agent's database. Each agent keeps its database under `<workspace>/.cotal/seat-stores/<lifecycle>/`, which a restart, a wake or a resume of that agent reopens. The Manager removes the folder when it retires the agent, including a run-once helper that finished, a shutdown and a sleeping agent that is retired, and `cotal spawn` removes it when its foreground agent exits. Startup logs move to `<workspace>/.cotal/opencode-boot/<name>.<token>.log` and stay after the database is removed. Folders left under `.cotal/opencode/<name>/` by earlier versions are not removed. A launch with no lifecycle, such as an example that runs the launcher by hand, still keeps one database per name there.

## 0.203.3

No changes in this release.

## 0.203.2

### Patch Changes

- 7758150: A chat on a static mesh whose short-lived control credential ran out before the chat-open request could be sent now tries once more with a fresh credential. The credential's expiry is fixed when it is issued, so if it had passed before the credential's issuance recorded it, or before its connection to the broker opened, no chat-open request was sent. In either case the chat now discards it, issues one fresh credential under the same checks as the first, and sends the chat-open request once; an open issues at most two credentials. If the second one fails the same way, the chat says so: "The credential expired before this issuance recorded it. No chat-open request was sent." or "The connection did not open, and the credential has now expired. No chat-open request was sent." Any other failure keeps its own message, and a request that may already have reached the Manager is never sent again.

## 0.203.1

### Patch Changes

- 0a5a392: A call answered by whichever instance of an endpoint is free no longer discards a valid reply that arrives after the computer slept. The call measured its remaining time on the wall clock, which jumps by the whole sleep, while its own deadline timer had let the reply through; it now measures that time on the same clock as the timer, so the reply is checked and returned.
- 397cb36: A command waiting for a lock, an update or the background service no longer gives up at once when the computer wakes from sleep. Lock waits, the wait for another command to finish changing the installation, the extension and update waits, and the background service's recovery waits now count only the time they spent waiting, so a computer that slept, a stopped process or a clock change no longer uses up the wait, and the command checks again before it reports that another process is in the way.

## 0.203.0

### Minor Changes

- 0c14c06: A `run-status` step row names the agents the step produced or addressed, as `agents`. A settled `spawn` or `participant` names the agent it made, a `turn`, `ask` or `monitor` the agent it addressed, and a `notify` every agent it told. An `ask` and a `notify` now record that agent with the step. This changes the Manager browser contract to revision 65 without changing who can read a run.

## 0.202.8

### Patch Changes

- 3132fa1: A hosted run whose broker link drops while it reads its own journal around an effect now carries on once the link is back, instead of staying silent for as long as the outage lasts. The read of a run's journal waited on the broker's 15 second expiry with no client deadline of its own, so a link cut during it was never reported; it now ends with a timeout 5 seconds after the expiry, and the runtime reads the journal again when a read ends that way, both before an effect and after the effect records a binding, as it already does for pause reads. A read that fails for any other reason fails as before, and six reads in a row that go unanswered fail the step with L4026.

## 0.202.7

### Patch Changes

- 4644446: An authenticated agent endpoint whose credential lacks the channel registry read now fails to connect with an error that names the permission to add.
  
  The error is `ChannelRegistryReadRefusedError` with the code `channel-registry-read-refused`. It is thrown only when the broker confirms the refusal of publish on `$JS.API.STREAM.MSG.GET.KV_<channel bucket>`, and it keeps the broker error as `cause`. The connect still fails and no routing is assumed. A timeout or a missing bucket keeps its own error.

## 0.202.6

### Patch Changes

- 1d05ce5: A manual reconnect does not make the acknowledgement of a message an agent holds fail. The acknowledgement, decline or in-progress signal of a durable copy goes out on the endpoint's current connection once that connection has finished its bind and found the same consumer that delivered the copy, judged by the consumer's creation time as the rebind read it. It throws, as before, when that time changed or while the endpoint is alive and no connection has finished binding, and the copy then stays unacknowledged and is eligible for redelivery under the broker's policy. After the endpoint stopped, an answer is dropped without an error, as before. A consumer replaced after the rebind read its creation time, or restored with the same creation time, is not detected. Before, the answer went out on the connection that delivered the copy, which a manual reconnect fences, so every one of them failed, and that failure is what delivered the message a second time. Delivery is still at-least-once: a copy whose ack wait runs out for another reason is delivered again.
  
  The announcement of held role requests that a rebuild triggers now waits for the rebind to finish, instead of firing when the transport comes back, so a host that reads the moment the transport returns keeps its held request. Other wakes are unchanged: the take retry timer can still announce a held request before the bind has finished. A transport blip that the client redials without a rebuild announces held requests as before.
  
  The chat session's acknowledgement of a message it showed treats a refused acknowledgement as not acknowledged and does not throw, so a connection that is down at that moment does not end the session. An empty message id is not recognised when the copy is delivered again.
  
  `cotal join` treats a refused acknowledgement the same way: the copy is delivered again and acknowledged without a second print, and an empty message id is printed again.

## 0.202.5

No changes in this release.

## 0.202.4

### Patch Changes

- 892f704: Read one channel's history across a slow link without losing the read's consumer. `channelHistoryPage` created each step's consumer with a 250 ms inactive threshold, then spent a round trip looking it up before its first pull. On a link with a round trip of a few hundred milliseconds the broker could reap the consumer first, and `cotal history` failed with "consumer not found" or timed out, on a channel of any size. The read now binds the consumer from its create's reply, and sets the threshold to twice the link's measured round trip, from 250 ms to 5 s.
- bb14cb5: Reading one channel's history with an agent credential, or as a signed-in user, reads a busy channel from its tail. It used to deliver every retained message to keep the newest page, so `cotal history <channel>` timed out on a channel with a few thousand messages across a slow link, whatever `--limit` said. A channel that the measured round trip shows can be read whole in under a second is still read whole.
- 76998d2: A signed-in agent whose bearer renewal fails now retries at most ten seconds apart for the first five minutes of the failure, so it reconnects within seconds of the auth service coming back instead of up to a minute later. The retry wait still starts at about five seconds and doubles, and a run of failures that lasts over five minutes backs off to a minute as before. A wait named by the service still wins, and what a successful or a refused renewal does is unchanged.

## 0.202.3

No changes in this release.

## 0.202.2

No changes in this release.

## 0.202.1

### Patch Changes

- ebe7144: A daemon endpoint's takeovers no longer grow the space's account claim without bound. The daemon records each serve key it mints, and each of those keys signs one JWT. Once that JWT is more than 10 minutes past its expiry by the broker's own clock, a takeover's broker revocation neither adds the key's entry nor keeps it. Operator revocations, raised entries for recovered pre-upgrade keys, and any key no mint recorded are never dropped, and nothing is dropped when the broker's clock cannot be read.
  
  `addAccountRevocations` takes an optional list of entries to prune, and removes an entry only where the claim still holds that key at that `at`. A broker liveness sweep that proves a single server now also reports that server's clock (`provenServerNow`).
  
  `cotal auth mint --identity` refuses a key recorded single-use, so a serve key never signs a second JWT.

## 0.202.0

### Minor Changes

- 5699a4b: When the `artifacts` endpoint is registered again, as at every daemon restart, the broker now refuses every serving credential issued before. Before, the old credentials were revoked only in the ledger, so a copy of one could still connect and serve beside the new one until it expired. Each serving credential is now issued on its own key, and before the new one is issued the old keys are added to the space account's revocations and pushed to the broker, which closes their connections. A renewal between two registrations revokes nothing, as before. This works on a single-server broker that `cotal up` started. If the broker does not confirm the push, registration stops, and later revocations wait until the broker is restarted with `cotal down` then `cotal up`.
  
  `cotal manager reconcile` on a delivery-daemon endpoint such as `artifacts` now revokes the superseded credentials at the broker before it reopens the gate. If it cannot, it refuses with `broker-revocation-refused` and the reason, and the gate stays frozen. Repairs of other endpoints are unchanged.
  
  On the first registration after upgrading, the old serving key is revoked through the expiry of its last credential, even if `auth revoke-credential` had revoked it earlier and the stack had run again since.
  
  `auth revoke-credential` now writes only the space's account record, and waits for any revocation the delivery daemon is making in the same space.
  
  For integrators, `@cotal-ai/core` adds an optional broker revocation step to the endpoint barrier and reconciler (`revokeAtBroker`, `recoverLegacyKey`), optional `credentialKey` and `iat` on serve ledger rows, optional key fields on the repair cursor, a `userKeys` filter for eviction, and `mintClaimsUpdaterCreds` and `addAccountRevocations`. `@cotal-ai/workspace` adds `revokeUserKeysAtBroker` and `withAccountClaimLock`. `@cotal-ai/workspace` also exports `brokerRevocationForDaemonEndpoint`, and the reconciler adds the `broker-revocation-refused` condition. A caller that passes no step behaves as before.

### Patch Changes

- 13a4a64: A daemon endpoint's takeover, such as an `artifacts` restart, no longer refuses on a root whose space was created before system-account seeds were retained.
  
  - When another space on the same root retained the seed, the broker revocation uses it, since every space on a root shares the broker's system account. A retained record that is unreadable, names another system account or does not derive it still refuses.
  - When no space on the root retained one, the takeover completes as it did before broker revocation. It evicts the superseded serve credentials without refusing them at the broker, and the daemon logs the reason once. Where a rotation is open to that root, the log names `cotal down`, then `cotal up --rotate-sys`.
  - Leaving the step out never settles what an earlier step started, and never stands in for a root that can run the step. A space with an unanswered claim publication, a space with no trust record, and a stripped signer refuse once there are keys to revoke. A repair or registration whose op already recorded keys for the step refuses an attempt without it. A registration with nothing superseded is not refused.
  - A trust record's own system seed is checked like a retained one before any claim publication is noted.
  
  `brokerRevocationForDaemonEndpoint` is now async.
- 454dbb0: After an upgrade, a second registration of the `artifacts` endpoint, such as a second `cotal up --serve artifacts`, now registers and serves. Before, the first registration after the upgrade revoked the old serving key at the broker but left that credential's ledger row without its key. Every later registration then refused on that row, which left the gate frozen and the endpoint unserved until the old credential expired. Once the broker confirms the old key revoked, the key and its credential's issue time are now recorded on the row, so later registrations find a row whose key is already revoked.
  
  For integrators, `@cotal-ai/core`'s `recoverLegacyKey` may now return the key with its credential's issue time (`RecoveredLegacyKey`), and the endpoint barrier gains an optional `recordRecoveredKey` step. A caller that returns a plain key behaves as before.
- 6ca5463: In spaces that opt in, plugin channels use separate live delivery and retained history without adding post bodies to ordinary inbox or delivery queues.

## 0.201.1

No changes in this release.

## 0.201.0

### Minor Changes

- 19f1411: `run-status` accepts `outline: true` and then answers with the recorded program's outline: every step its source writes, nested the way step keys nest. A viewer can draw the whole program before its run reaches it. A program the answering Manager refuses to parse is reported as `outlineUnreadable` beside its hash. The Manager contract is revision 63.

## 0.200.0

### Minor Changes

- 4116e42: Full space backups now preserve display label history at the same cut as channel settings. Restore seals the display label store in the broker and reports the snapshot cut when the backup recorded one. A registry-only restore or a full restore without a label snapshot starts with empty label history. This release reads earlier backup formats; an older release cannot read a backup written by this one. An interrupted restore from an earlier release is finished by plain `cotal up` on this version and ends with display label history starting empty, which loses nothing because an earlier release could not back up or restore a space that had labels. A maintenance journal that keeps a previous store only because it may hold display label history is written as journal version 2, so an earlier release refuses it instead of cleaning that store; running an earlier release on a journal this release wrote is not supported. When that restore's stopped target holds a display label stream that is not an empty one that `cotal up` accepts (sealed, or left unsealed and empty by a crash), `cotal backup recover <attempt> --yes` removes that one stream so that `cotal up` can create and seal it empty.
- 4116e42: Add shared display labels for channels on user-auth meshes. People can list and edit labels from their own signed-in web or terminal sessions. Started agents and connected chats cannot yet use these commands.
  
  A signed-in browser can call the auth endpoint's label commands with its own session and build-time validators.
  After a restore, signed-in readers see the restored labels and their recorded cut when available. The restored label store is read-only.
  Channel purge checks the signed-in caller's purge right and clears labels before removing history or metadata. A restored space refuses purges of channels with saved labels.
  A channel-purger credentials file minted by an earlier release must be minted again only when the purge is run without the space's signing material at hand.
  While plain `cotal up` serves the live listener of a restore that an earlier release began, display labels are off for that space and refuse reads, edits and purges by name until the mesh is stopped and started once.
  An embedder that calls the channel clear on a user-auth space must now pass the signed-in session bearer as `labelDiscoveryBearer`: a purge with only the channel-purger bearer refuses by name before anything is removed.
  `cotal actor grant --full` now includes `tags` for people, existing rows keep their scope, and the default persona is unchanged.
  A channel purge of a name that never existed on a user-auth space writes no label row: the command line refuses it as an unknown channel, the dashboard's delete answers that there were no labels to clear, and the console's delete answers success with no messages purged.

## 0.199.7

No changes in this release.

## 0.199.6

### Patch Changes

- b6152ec: Keep CAS-loss handling in one place, with no behavior change.

## 0.199.5

### Patch Changes

- dd49032: A membership watch now delivers again within a few seconds of a broker restart. The endpoint re-arms its membership watches when the transport reconnects, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. A reconnect check that finds the watch's consumer on the broker, on the same stream, changes nothing; a watch whose consumer is being recreated by the client library is left to the library for up to 30 seconds, and is replaced after that or when the library gives up. A replacement replays every current key with `update: false` and ends with a `replayed` change, as a new watch does. One loop per watch does the re-arming. A re-arm that fails keeps the watch's current consumer and is retried until it succeeds or the watch or endpoint stops, a reconnect during the pause between attempts starts the next attempt at once, and a delete of a retired consumer that fails never stops an arm. A failure is reported through the `warning` event once for a run of failures, and again when its kind changes. A re-arm that keeps being refused, because the watcher's grant was revoked or the membership store is gone for good, is retried for the life of the endpoint: the caller is not told that the watch ended. A consumer that a profile without the delete grant cannot delete is left to the broker's inactive threshold. Two behaviours differ from before: a rebuild whose re-arm fails no longer fails when the endpoint has no `error` listener, and the watch's consumer and retired-consumer requests are sent without the account-information request that the client otherwise sends first (`$JS.API.INFO`), so a credential without that grant can use them. Nothing on the wire changes.
- c6c41ed: Setting up a space that already exists now sends 45 JetStream requests instead of 67. `setupSpaceStreams` no longer repeats the account check before every bucket it opens, and the stream and bucket checks reuse the read they already made instead of reading the same config again. Every check and every reconcile still runs, and a space that is drifted or partly missing ends in the state it ended in before.

## 0.199.4

No changes in this release.

## 0.199.3

No changes in this release.

## 0.199.2

### Patch Changes

- 72caf00: `cotal sync` and other commands with a JSON output, such as `cotal ps` and `cotal history`, now refuse with `DEPENDENCY_UNAVAILABLE` (exit 2) before they do anything when another process holds the space catalog sync for more than 30 seconds. They used to exit 3 with `OPERATION_UNKNOWN`. With `--json` the refusal is a `refused` envelope. Other commands, such as `cotal chat`, still exit 1. Their line now says what is in the way, and the next step follows on its own line.
  
  The next step depends on what holds the lock. When the process in the way still has the start token its lock record holds, the step is to retry once it finishes, or, if it is wedged, to stop it first and then remove the lock file only if it remains. When the token cannot be read or does not match, as is always the case on Windows, no process is named to stop. For a process that is clearing a stale lock, the file to remove is its `.reclaim` file. A `.reclaim` file left by an interrupted reclaim, which no running process holds, now stops these commands the same way. It used to exit 3 too.
  
  Telemetry records `DEPENDENCY_UNAVAILABLE` for these stops, with fixed text and no stack, for both kinds of command. The process ID and the lock file stay local. `cotal app-identity` keeps its previous error text, and `cotal login` and the daemon are unchanged.
  
  `@cotal-ai/core` exports two new error classes from its main entry and from `@cotal-ai/core/advisory-lock`. A lock wait that runs out throws `LockTimeoutError`, and an interrupted reclaim throws `LockReclaimError`. Their messages are unchanged, their `name` stays `Error`, and their fields are not enumerable, so they print and serialize as before.

## 0.199.1

No changes in this release.

## 0.199.0

### Minor Changes

- 285794c: Artifacts can live in a store that takes the bytes itself, so no artifact byte passes through the
  delivery daemon or the broker. The `artifacts` endpoint moves to revision 3: `put-begin` and
  `fetch-chunk` hand a client a short-lived link for one upload or one byte range, and `put-commit`
  asks the store for its own full-object SHA-256 and length before anything is kept. The daemon keeps
  every authorization decision, the digest index, the sweep and the storage generations.
  
  Core adds the direct facet to the store contract (`ArtifactStore.direct`, `materialKinds`, `inspect`)
  and the client's direct leg in `putArtifact` and `fetchArtifact`; a revision 2 client gets a refusal
  that says so. Workspace adds a direct store's material, kept per store under its own key builder
  (`artifactStoreMaterialKey`), and the bind record that vouches for it (`writeArtifactStoreBound`). The
  daemon serves a direct store only when that record names the bound store, its material kinds, the
  location and the exact bytes. The delivery daemon refuses a binding that would leave live artifacts
  unreachable, moves the index to a new store only once nothing is live, and answers `artifactHolders`
  for what the index holds.

### Patch Changes

- ffcbab5: State what to check before retrying an unknown goal outcome, stale reply, or split unpinned handle without naming CLI verbs.
- f103cb0: Cotal retries ending saved conversations before sign-out and checks pending cleanup the next time you sign in to the same account.

## 0.198.0

### Minor Changes

- b8f0fef: Artifact bytes now sit behind a registered store. Core adds the `artifact-store` extension kind
  and its contract (`ArtifactStore`, `ArtifactStoreSpace`): verified put, stat, ranged read, a
  two-step removal and a names-only inventory. The delivery daemon's handlers and sweep reach the
  bytes only through it, and today's object code is its first store, `jetstream`, moved as it is.
  Workspace adds the per-space binding (`ARTIFACT_STORE_BINDING_KIND`, `readArtifactStoreBinding`):
  one key beside the artifacts endpoint material, read once when the daemon starts. No binding
  means `jetstream`. A binding that is not a store name, or names an unregistered store, stops the
  delivery daemon before it connects, with no fallback. Nothing on the wire changes.

### Patch Changes

- 012a127: A failed wake can return a seat to sleep when the Manager proves no process started or proves that the process it started has exited. If the record is `waking`, no process started, and writing it back to `asleep` fails, the Manager keeps custody and replies `OPERATION_UNKNOWN`. For a proved launch refusal that leaves the seat `asleep` without starting a process during the wake, the reply says “`<name>`'s wake did not start; `<name>` is still asleep: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). The did-not-start reply can also report a failed custody reservation clear. When the broker refuses the clear, an unused reservation can stay on the seat's slot until a later wake replaces it; no shipped runtime reserves custody on a wake. If a wake leaves the seat `waking` with no tracked process or recorded process identity, later wake and stop refuse with `OPERATION_UNKNOWN` and say that custody was kept. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).

## 0.197.1

No changes in this release.

## 0.197.0

### Minor Changes

- 1b4c40a: OpenCode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's OpenCode 2.4.3 sessions recorded for the exact launch directory, read through their running OpenCode background service. The connector never opens the store itself and starts no service; with none running it lists nothing. Each row is titled "OpenCode session" with its date. A selection is exported again, refused if it changed since it was listed, and forked into the new agent's own store through the same approved path as a live fork. A raw session id is still refused.
  
  Connectors gain an optional `sessions.capture`. A Manager calls it when it redeems a saved-session handle and passes the bytes to the launch as `resumeSource.snapshot`. Codex now uses it too, so a saved Codex fork follows the live-fork path and the new seat's record no longer keeps the source thread id.

### Patch Changes

- 9240325: On Windows, you can now choose **Update Codex** in Agent apps when an older standalone Codex blocks installation. The row names the folder, shows progress while the installer runs, and tells you when Codex is installed or what to do next.
  
  The installer checks your current Windows Path for an npm- or Bun-managed copy, and progress tells you when it keeps one. Cotal uses the verified executable for agent apps and plugin refreshes even when terminals find a different copy first. If an update fails, Agent apps keeps the folder visible and shows the next action. When it offers Check again, it reads the current status without retrying the update. If the installer already replaced Codex and verification is pending, Try again verifies and records the new copy from the original standalone installation without running the installer again.

## 0.196.0

### Minor Changes

- 2f42199: Codex saved sessions. On Linux, the saved-session launch picker lists up to 16 recent interactive Codex conversations from the operator's own Codex home that were recorded for the exact launch directory. Each row is titled "Codex session" with its date. A selection forks the conversation through the same approved path as a live fork, after reading it again and checking that its store and revision are unchanged. A raw thread id is still refused. The Manager now lists saved sessions for a connector that takes only approved sources (`supportsSnapshotFork`) as well as one that sets `supportsResume`.

### Patch Changes

- e416666: Stopping an endpoint now closes its connection even when deleting a membership watch consumer fails. The shutdown still reports the cleanup error.

## 0.195.0

No changes in this release.

## 0.194.0

### Patch Changes

- d60d6d3: Live connection eviction reports the scan as incomplete when the broker returns a connection-list error or omits the connection list. Those replies can no longer verify that a principal is gone.
- 4bafe54: Serving endpoints on signed-in meshes keep answering commands during planned credential renewal. The temporary connection uses an inbox name the auth callout accepts and drains after the resident connection restores its subscriptions.
- 210c1b4: Restore the presence bucket after a broker restart on connections that can create it. Running agents resume their heartbeats without a manual reconnect.
- ae8b47f: New personas saved with `cotal_persona` retain `eventPayloads: false` from the prompt, so their agents withhold tool inputs and results.
- e7587ef: Retry a direct message once with its original ID when its publish acknowledgement is missing. If storage remains unconfirmed, report the message ID for checking before resending.
- 672f458: A long-lived client keeps working after the service instance it called is replaced. A call that names no instance and ends `unavailable` marked `not-executed` drops its cached service handle, resolves again and calls once more within the same deadline.
- c6a5438: Manager embeddings can put idle Pi seats to sleep and wake them under the same lifecycle. Sleeping seats keep their name and queued messages across Manager restarts without occupying a live seat slot. User-auth sleep checks the retained root expiry before it touches the seat.

## 0.193.1

No changes in this release.

## 0.193.0

### Minor Changes

- dc71cca: Use `cotal manager set --max-agents <n>` to save a new slot limit on a running Manager without stopping its agents.

### Patch Changes

- 93b87ad: Remote and pooled Managers can request a short-lived credential to keep a sleeping seat visible. The authority checks the Manager's serve epoch and the seat's active lifecycle, and records the keeper in the Manager credential family so it can be evicted separately from the Manager's serving connection.
- 8e93317: List saved Claude Code sessions for one folder and fork them into interactive seats without editing the originals.
- 253ee13: On a full disk the background service no longer fails a request while writing its own log, its log keeps the latest output instead of the first 64 KiB, the app shows the disk-full message without a terminal step, and status reports the free space the service can actually write.
- 0a93307: Require TLS for delivery membership, liveness, eviction, and pending presence connections when the mesh record or command requires it.
- 75d84a4: Use a local opaque reference for a Hermes fork created from an approved saved-session source. Recover only the retained copy and refuse if it is missing or changed. Explicit ID resumes are unchanged, and the Hermes picker remains unavailable.
- 266fb23: Let owners search a running OpenCode 2.0.20 or 2.4.3 session's model and effort choices without starting a turn or exposing provider configuration. Existing agent commands keep their schemas.
- 0649c1b: Let Manager revision 62 offer a pinned live OpenCode session in the saved-session read and launch its approved snapshot in a separate seat. Keep closed OpenCode stores, raw-ID resumes, and transcript bytes off this route.
- 7cfb917: Let qualified OpenCode managed launches on Linux fork an approved local snapshot into a new private database and reopen the resulting session independently. Keep raw-ID resumes and the public saved-session picker unavailable for OpenCode.
- 418acaa: Add the `presence-keeper` credential profile and `presenceAsleepKeySubject` so a holding Manager can mint a one-shot, one-hour credential for one sleeping agent's presence key. The broker JWT confines the keeper to `$KV.cotal_presence_<space>.<owner>.<actor>`, `$JS.API.INFO`, and its own `_INBOX_<connId>.>` reply inbox while denying other presence keys, bucket wildcards, chat/DM/anycast planes, native subscriptions, consumer verbs, and JetStream stream-admin API verbs. Because NATS KV writes on that key share the `<owner>.<actor>` publish subject and the JWT does not inspect KV headers/payloads or bind `lifecycleUid` (which is syntax-validated on the mint pin), verifying the `asleep` table or current lifecycle head before minting, writing `status: "asleep"`, and closing and revoking the keeper before wake or handoff remain enforced by the holding Manager and authority.
- 77b1120: Keep the mesh's recorded TLS requirement on follow-up connections, including the console observer, and expose an optional `tls` setting on workspace observers and agent callers.
- 329441e: Give connectors the approved saved-session directory, store, and revision during launch so they can verify the source when copying a transcript. The source binding stays on the Manager host.
- 5f78961: Let signed-in connectors use an address supplied by their host to store a DM for an agent they never saw online. The broker refuses the send if that address has changed or expired. Hosts must integrate issuance and retirement before enabling lookup.
- 6ba071c: Add `Connector.supportsSleep`, the authenticated `quiesce` and `unquiesce` control gate in `@cotal-ai/connector-core`, and sleep support for managed Pi seats. While quiesced, a seat suppresses presence writes and holds incoming deliveries unacked across heartbeats and reconnects until `unquiesce` lifts the gate or the seat exits cleanly. A refused `quiesce` never leaves the gate half-raised: a connector handler that fails or throws after latching has the gate lifted again, a held workflow turn or an in-flight turn pull refuses the quiesce, and a Pi seat persists its session id before the gate rises so a failed write answers `{ ok: false }` with the seat still live.
- 9b67c97: Managers can read a root credential expiry when one is supplied, while stock auth keeps v1 HTTP responses unchanged. The local auth authority can read the retained agent's current root expiry without minting a credential. Readers reject an expiry that is not a positive safe integer in epoch milliseconds.

## 0.192.0

### Minor Changes

- 514ac83: An agent's owner can read its harness's native controls (MCP servers, extensions, saved sessions and their history, checkpoints, tasks, accounts, rate limits, permission rules, hooks and settings) as typed rows with `native-controls`, act on an offered row with `native-action`, and read how far an action got with `native-action-state`. One action runs at a time per seat, and an action whose outcome is not known stays `unknown` until the harness settles it. No connector serves them yet; presence shows `nativeControls` and `nativeActions` flags and a `nativeControls` counter when one does.
- e71774a: A person can list the saved sessions a harness keeps for a folder on their own Manager and fork one into a new agent. The Manager's new `harness-sessions` command (revision 59) names each session by a short-lived handle that `spawn`'s `resume` accepts, and lists the seat modes a connector offers in `launchOptions["seat-mode"]`, which `spawn` now checks before launch.

### Patch Changes

- 3190afb: Reject pattern repetition counts above 100,000 before they can stall pattern validation.
- 80e3722: Add an opt-in structured Claude Code seat with session turns, images, approvals and events, while keeping the interactive terminal as the default.
- 440df45: Saved-session handles now bind the native store and record they were listed from, two launches that name one handle at once start one agent, `harness-sessions` replies keep connector errors and native paths in the Manager's log, a live cursor or handle is never dropped early, and a preserved Manager's resume checks each seat mode again just before that seat launches.
- 37a1e8f: Native controls are safer at their edges. A read that finishes after a native change keeps nothing, and admission keeps its own copy of what the owner saw. An action left `unknown` stays `unknown` until the harness settles it. A sign-in link expires on its own and follows one rule on both sides. No connector text reaches a reply or a log, and presence writes the native flag and its counter in one record and reads back only the counter.
- cfecdb5: Keep signed-in native conversation grants across restarts and fresh approval requests, and tell agents when a missing spawner grant prevents renewal.
- 1686957: Retry the same checkpoint answer after an interruption without changing its original filing time.
- 9affd39: Honor explicit ports in join links and keep credentials out of invalid link errors.

## 0.191.0

### Minor Changes

- 937fcd5: A Codex agent's approvals and sandbox can now be changed with `set-option`, but only to values its launch allows. A launch names the values in `fixedOptions`. The Manager keeps the map with the launch, writes it into the seat's launch material on every start, resume and restart, and refuses it on a runtime that starts seats elsewhere, or for a setting the connector does not enforce. A setting the launch does not name stays locked, and so does every setting on a seat launched without the map. A launch whose own approval policy or sandbox lies outside its allowed values is refused. If the attached terminal or another client of Codex writes a wider value, the seat writes the allowed value back and interrupts a turn that started outside the allowed values. That happens after Codex took the value, so Codex's managed requirements remain the real boundary. No launch command names `fixedOptions` yet.

### Patch Changes

- d147eb7: A hosted Manager can find agent applications installed after Setup, including in a new folder on your account’s PATH. The next status check or agent launch looks again without restarting the background service or Manager. If the account PATH read fails or takes longer than 1.5 seconds, Cotal keeps the last known PATH and explains the failed read when it can’t find an app. A pinned executable on the original service PATH remains usable after a profile change. If the pinned file disappears, or a profile-only pin leaves PATH, Cotal refuses to launch a different copy. For Claude, an explicit status check starts wake setup in the background with the executable the Manager found. Claude stays unavailable until setup succeeds.
- 72ef791: The auth service opens spaces faster after a restart by using native Ed25519 for its broker connections and credential renewal.
- 4f09783: A manager that stops while it is retrying a released workflow run continues that recovery on its next boot, waits for a rate-limit answer from the authority or the identity provider, including a body that is not JSON, and stops at once when the authority says the request is not implemented.
- 8e2ac82: Keep goal reconciliation, admission-store creation, handle inspection, and conversation bearer renewal on the running process's release even if an update removes its original module files.

## 0.190.0

No changes in this release.

## 0.189.0

### Minor Changes

- 3f89b81: An agent's owner can read and change its harness's session settings with `options` and `set-option`. Settings are read fresh from the harness every time; a write the harness has not answered shows as unsettled until it does, and model switches and setting writes take turns. No connector serves them yet; presence shows `options` and `setOption` flags when one does.
- 511b903: An agent's owner can steer the turn it is running: `steer` hands the owner's words to that turn for the run they are looking at, with a key that never hands the same words over twice. One steer is with the harness at a time, until the harness answers it; another meanwhile is refused at once. Steer keys belong to the agent's runtime and survive a re-serve, and nothing is handed over once the agent starts to stop. No connector serves `steer` yet; presence shows a `steer` flag when one does. `CotalEndpoint.runtimeId` gives the runtime id the endpoint's presence carries.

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
- a6d8358: Resume publishing conversation events after a lost tool-payload acknowledgement when the broker still holds the matching frame.

## 0.188.0

### Patch Changes

- d03e33d: When you manually reconnect, stop new work on the old connection and allow up to five seconds for replies to control, delivery, delivery-admin, anycast take, liveness, and service requests already sent by the endpoint.

## 0.187.0

### Minor Changes

- e11880c: Agents can share bytes too large for a message. `cotal up --serve artifacts` has the delivery daemon serve a new endpoint, `artifacts` (a draft name), which stores the bytes an `artifact` part references and serves them to readers of the channel they were posted on. An agent uploads the bytes, posts a message referencing their digest, and confirms the attachment by that post's sequence, which the new `multicastWithAck` returns. Readers list a channel's artifacts and fetch them, and the client checks every fetched byte against the digest. Only agents minted with the new capability token `artifacts` can call it; no existing credential changes. An attachment lasts 14 days unless pinned, and the daemon removes bytes nothing attaches.
  
  The choice to serve is recorded, so a restart, repair or resume keeps serving. The store is left out of a backup and comes back empty after a restore, and a space delete removes it. `@cotal-ai/core` adds `putArtifact`, `fetchArtifact`, `listArtifacts`, `confirmAttach`, `pinArtifact` and `multicastWithAck`. See the [artifacts page](docs/artifacts.mdx) and SPEC §13.23.

### Patch Changes

- fe5fd90: A web page can now read an agent's own endpoint with no Node code: `@cotal-ai/core/agent-contract` carries its command names, bounds, types, closed schemas, the AG-UI frame kind and the event channel helpers, and `agentPromptDigestAsync` recomputes a prompt digest with Web Crypto, equal to `agentPromptDigest`. `agentBrowserContractSource()` gives a host's build the agent cluster for `generateBrowserContracts`, as `managerBrowserContractSource()` does for the Manager. A principal-route call whose request is larger than the connection's `max_payload` now throws `resource-exhausted`, `not-executed`, before anything is sent, with an `ai.cotal.ep.request-size` detail giving the request's bytes and the limit; before, the NATS client threw a plain error after the reply read was open. The agent cluster's schemas and digests are unchanged.
- fabffb4: A tool call can now carry a view on the payload rail: `cotal.view` on its `TOOL_CALL_ARGS` event gives its kind, title, file locations and edits, so a client can draw the call without knowing the harness. Core exports the closed `ToolView` type with `toolViewDefect` and `isToolView`, also from `@cotal-ai/core/agent-contract`, and `spec/cotal.schema.json` defines it. The emitter keeps a view only on the arguments it describes, drops one that fails the shape, drops every view before it cuts a payload that does not fit, and never publishes a view on the event channel, so an oversized view never stops a seat's events. `@cotal-ai/connector-core` also exports the builders a connector's mapper uses to make a view from one call's arguments.

## 0.186.0

### Patch Changes

- 04c782f: Show asleep agents in rosters, explain why fresh prompts cannot reach them, and confirm that direct messages are stored without claiming delivery.
- 89b5e7b: Seats running this release retry less often when their spawner loses its grant, and `cotal ps` and `cotal status <seat>` show the reason and recovery steps.
- 2e32f1c: Keep auth callout lanes open during routine store credential renewal and have both store connections pass their checks before sign-ons resume, using the new reconnect hooks and `ReconnectBusyError` in `@cotal-ai/core`.
- 28c648d: Report rejected catalog sessions as `AUTH_REQUIRED` when every selected account needs to sign in again. Keep separate guidance for other catalog failures and keep the last snapshot when a refresh fails.

## 0.185.4

### Patch Changes

- 276a45c: Start a local TLS broker with a DNS-only certificate by passing its locally resolving name in `cotal up --server`.
  A single-host `tls://` address naming a DNS host now requires TLS on every client dial.
- ebec939: Let history maintenance continue when the records bucket was never created, without relaxing full backup inventory checks.
- 6fd843a: Add permanent agent ID validation and link decision helpers without changing how agents launch or connect.

## 0.185.3

No changes in this release.

## 0.185.2

### Patch Changes

- 003db70: `cotal run` lists the runs recorded in a space without reading the rest of that space's record store, so a store that has grown for days still answers inside the list budget. A list that still misses its budget says it may miss it again and names `cotal run --page --on <instance>`, which needs a manager at contract revision 29 or later. `--creds` prints as `<file>`, and a server address that carries credentials is left out.

## 0.185.1

### Patch Changes

- 8ffcff5: Prepare backup, restore, retention, and deletion for isolated plugin channel history without enabling it in any space.
- 8ffcff5: Prepare isolated plugin channel permissions without changing grants in existing spaces.

## 0.185.0

No changes in this release.

## 0.184.1

### Patch Changes

- 7c5c7ff: Keep channel joins responsive by streaming retained history in bounded pages and let interrupted joins resume without repeating posts already replayed.

## 0.184.0

### Minor Changes

- 68fc37d: A launch now runs only an effort level or mode its harness lists for the model, and is refused before launch otherwise. A model catalog row can name its default variant, the harness's default model, and modes such as a fast tier, which `cotal models` prints and `cotal spawn --mode id=value` chooses. The Manager's `spawn` takes `modes` (Manager revision 58) and checks a variant or modes against the last catalog it read for that connector, reading one only when it holds none. A mode the account cannot use is listed with an `unavailable` reason, which `cotal models` prints, and a launch that turns it on is refused with that reason. A launch that sets it off, `false` or the choice's default, still runs. A connector declares `supportsModes` to render them, and a resumed seat launches with the modes it was spawned with. A variant on a connector without a catalog, or on a model its catalog does not list, is now refused rather than launched at a setting the harness picks.

### Patch Changes

- e693bb2: Internal refactor: the endpoint's option validation moves out of the `CotalEndpoint` constructor into two functions beside `EndpointOptions`, one for the principal and credential and one for the connection and delivery settings. No behaviour change.
- 56ff3d1: Internal refactor: the endpoint's status watch, connection supervisor, retry loop and KV watch bookkeeping move to its connection part, the delivery request to its control plane, the chat publish to its messaging part, and the join backfill and replay policy reads to its history part. No behaviour change.
- 6e28100: Internal refactor: the bodies of the endpoint's `start`, `reconnect`, `requestDeliveryAdmin`, `dmHistoryOf` and `servePrincipal` move to the parts that own their state, and each public method stays on `CotalEndpoint` with the same signature and documentation. No behaviour change.
- aa7d8a2: Use shared channel address builders for history, credential grants, and backups without changing broker addresses.

## 0.183.1

### Patch Changes

- 99e5057: Internal refactor: the endpoint's internal parts reach each other through one `EndpointParts` record that the endpoint fills at the end of its constructor, replacing per-call dependency callbacks and the private methods that only forwarded to another part. No behaviour change.

## 0.183.0

### Minor Changes

- 335d8e9: Launches that use a project's MCP servers, `spawn.env` or persona launch options now require a trusted project folder, so review the folder and run `cotal trust <path>` before retrying.
  
  SDK callers of `loadCotalConfig` must pass a project trust check as the second argument, such as `isTrustedProject` from `@cotal-ai/workspace`.
  
  The workspace exports `projectTrustForPreview` and `previewPersonaReader` for read-only plans that predict the legacy upgrade without recording or granting trust. Do not use them to authorize a launch.

### Patch Changes

- a0e9aae: Run a foreground Hermes seat with a disposable managed profile in Windows PowerShell or Command Prompt.

## 0.182.1

### Patch Changes

- 8eead0e: The desktop app has an Agent apps screen. It lists the application each connector runs (Claude Code, Codex, OpenCode, pi, Hermes and Jcode) with its logo, version and whether it is signed in, and installs a missing one with its maker's own installer in one click, with no terminal. Before you install, each app says which site it downloads from, and a connector that is not one of Cotal's own also shows its package name. When an installer leaves its folder off PATH, the app adds it, and the background service picks the application up. Claude Code and Codex sign in from the app through their own browser sign-in. A connector declares all this in a new `install` field beside `requires`, which the extensions manifest caches and checks.
- 287b874: Keep membership watches live when the membership store is replaced under the same name by replaying the replacement's current entries.

## 0.182.0

### Minor Changes

- 30b474d: Wire persona saves drop launch options and refuse channels outside the definer's grant, so pass options on spawn or set them in a local persona file, and list only channels the definer holds.
- b4d8ea1: User-auth terminal connections stop working when their session ends, so start a new session with `cotal attach <agent>` and upgrade auth and delivery together to enforce the cutoff.
- 0c9e27a: Messages carrying reserved stored-message headers are dropped, so send a fresh message without those headers instead of forwarding the stored delivery.
- d387f8b: On user-auth meshes, a reply inbox name of the form `<owner>-<actor>-<nonce>` is refused if it names another principal, so use the bearer’s own owner and actor or keep the bare nonce that existing clients send.

### Patch Changes

- 896100c: The console space picker counts agents without including the manager or other endpoints.
- 77a02cd: The console space picker includes configured channels even when they have no retained posts.
- 423aa24: Fix full backups of open spaces after a seat disconnects, and restore its DM inbox with the standard inactivity threshold.
- c9a8881: Keep evicting ended user-auth terminal connections when only callout replicas are running, limit delays from slow evictions, and explain when a one-shot terminal connection closes on a broker authorization error.
- 0adb7ba: Fix the endpoint grants smoke test to check the exact principal-route permissions for static agent credentials.
- 9f63fee: Keep Windows consoles from opening during background extension installs, updates, and helper commands.

## 0.181.0

### Minor Changes

- b05f907: In ACP clients such as T3 Code, choosing another model or reasoning level on a running thread now switches its agent from the next turn, with no `/despawn`.
  
  - The `agent` endpoint advances to revision 6 with the owner-only `set-model`, and presence `agentEndpoint` gains `setModel`. Reconnect clients after the auth callout is updated, so their sign-in carries the new command.
  - Codex switches with `thread/settings/update`, OpenCode with the model each prompt carries (1.x) or its session model route (2.x), pi 0.84.3 or later with its session setters, Jcode with its model and effort calls, and Claude Code through its command mod for later turns of the session alone. Each checks the model against its own list first. Hermes does not switch yet, and the thread says to use `/despawn`.
  - A Manager keeps the switch and restarts or resumes the agent on it.
  - An agent whose role `modelPolicy` governs refuses every switch, since the policy is checked only at launch.
- 49d14ac: An ACP thread is now titled with the name its agent shows, and in T3 Code a title you give the thread becomes the agent's label. The `agent` endpoint advances to revision 7 with the owner-only `set-label`, which sets the label an agent shows in place of its name (`meta["ai.cotal.label"]`) and leaves the name that mentions and direct messages use. It refuses a label that breaks the rule a label from the first message follows: the shared name rule, at most 40 characters and single spaces between words. A `set-label` while the agent labels itself from its first message ends that naming, and the owner's label stays. `cotal acp` sends ACP `session_info_update` with the title when a thread starts, loads or opens its agent, and again whenever the agent's presence shows another name. Where the client lists a thread server in `mcpServers`, found by its `t3_thread_configure`, `t3_thread_read` and `t3_thread_update` tools as T3 Code's `t3-code` server offers them, the bridge sets the client's title there too. When a thread loads and at the start of each prompt it reads that title, and one the person changed since the bridge last set or read it becomes the agent's label. The bridge stores that last title with the thread's link, so a new bridge can tell a title the person gave the thread from a name the agent took elsewhere. It starts each MCP server the client passes once per process to list its tools, with only the environment the client gave, and keeps open only a thread server. A failed read or a refused label is said in the thread, and the prompt runs. The session list and `/open` read the agent's label as well.
- e22d95e: Workflow runs can pin separate effect budgets for spawns, turns and other effect kinds.
  
  The optional ceilings record is saved with the run pins, checked on resume and enforced from the journal across restarts. Existing records retain their total-only ceiling. A per-kind refusal names its limit with L4029 before dispatch, without consuming another kind's allowance.

### Patch Changes

- b1590ac: Keep read-only history follows out of the channel membership list without changing which posts they receive.

## 0.180.0

No changes in this release.

## 0.179.0

### Minor Changes

- 3b5bde1: T3 Code and other ACP clients now get from every Cotal agent what that harness's own provider shows: replies streamed as they are written, tool calls with their arguments, results and diffs, plans, approvals, questions, the agent's own commands, cancel, later prompts with images, context usage, reasoning, and the model and effort pickers.
  
  - Core: the `agent` endpoint is at revision 5, with `turn` (the owner's next prompt, with images) and `usage` (context and cost). Presence gains `agentEndpoint: { interrupt, turn, images, usage }`, which says what a process serves now, so a caller picks one path per agent before it sends anything. `ModelCatalogOpts.envAllow` gives a model catalog read the `spawn.env` names a launch receives.
  - Manager: cluster revision 56. `spawn` takes the opt-in `askPermissions` (ask before tool use) and `reasoningEvents` (publish the model's reasoning), and every `status.connectors` row says whether its connector takes them. Update Managers and their callers together. `@cotal-ai/workspace` carries the two fields in a managed launch and in the cached connector rows.
  - connector-core: a delta journal beside each thread's journal streams harness text and reasoning before the harness saves it, merged into the durable source, and a connector may journal records of its own there. `JsonlFileSource.holdsSync` tells whether a cursor is on the file at the path now. A tool result marker may leave out `isError`, and `web` reads one without it.
  - Claude Code: reply text streams while the command mod runs; the owner's turns take images as files the model reads; usage, both launch fields, `AskUserQuestion` as a question form, and the model list read with the launch's `spawn.env` names. Reply text that Claude Code does not show, such as "No response requested.", is not published. The release plugin tree now ships `hooks/stream.js`. The to-do tools stay off as Claude Code's terminal has them for current models; an operator turns them on with `CLAUDE_CODE_ENABLE_TODO_TOOLS` through `spawn.env`.
  - Codex: replies and reasoning summaries stream; turns with images and usage; approval requests, questions, permissions requests and MCP elicitations go to the prompt desk; `askPermissions` launches in the approval-required mode; a code-mode script's calls and plan show as their own tool calls while they run. Codex now publishes reasoning only for a launch with `reasoningEvents`, where before it published every summary it recorded.
  - Hermes: turns, interrupt, usage and the gateway's slash commands on the agent endpoint; streamed replies; reasoning with `reasoningEvents`; `askPermissions` for the commands Hermes stops; `clarify` questions on the prompt desk; the models of the provider a launch's environment selects, with Hermes's reasoning efforts as variants; tools run in the seat's folder; and a run shared by several messages ends with the outcome of the message that ends it.
  - Jcode: native session commands, interrupt, turns with images, usage and streamed text and reasoning; a failed turn closes its run with the error; the seat's real home, so the shell tool runs on Jcode 1.1; and streaming keeps going across a journal fold that reuses the file's inode.
  - OpenCode: agent commands and interrupt on 1.x; turns with images and usage, permission asks and questions on the agent endpoint, both launch fields, streamed replies and running tool calls on 2.x and 1.x. On 1.x, usage reads the newest step, and a command whose turn never starts frees the seat after 5 seconds. Before launch, `harness-commands` lists a 1.x install's commands and skills too, from a private server it starts and stops. The 2.x model list read stops its private server's whole process group, reports OpenCode's own error when that server fails to start, and gives up after 10 seconds in all.
  - Pi: tool arguments and results on the payload rail, turns and usage, `askPermissions`, streamed replies, thinking with `reasoningEvents`, and the model catalog read with the launch's `spawn.env` names.
  - `cotal acp`: picks each agent's cancel, prompt, image and usage path from its presence; sends a turn's usage before the prompt answers; gives each model's reasoning choices in the session's model state, so T3 shows the effort picker before a thread runs; launches with the two fields where the connector takes them; shows tool details, plans, Codex's change approvals as diffs, and the agent's own commands; asks an agent's approvals and questions, also ones it opens between the thread's turns, and asks a prompt again when its first read fails; keeps a prompt queued behind the agent's other work open until the agent runs it, and a cancel takes it out of the queue; never defaults a thread to another computer's manager; offers a short persona and channel select plus `/persona` and `/join` where the lists are too long for a select; and says what it cannot replay when an agent's tool details cannot be read.
  - `cli`: the Hermes model remedy no longer suggests `--no-events`.
- 0413abe: A new agent can now label itself from the first message it gets, using its own session's model, while it keeps its launch name as the name people mention and message. The Manager cluster advances to revision 55: `spawn` takes `autoName: true`, which reaches the seat as `COTAL_AUTO_NAME=1` (`LaunchOpts.autoName`) and is refused on a `once` spawn and on a delegated runtime. The seat's connector makes one tool-less request to its own model, outside its conversation, about the launch prompt or else the first live direct message or mention from the seat's own owner, and shows the cleaned reply as the card's `meta["ai.cotal.label"]` (`AGENT_LABEL_META_KEY`), at most 40 code points. `card.name` never changes, so mentions, direct messages and name lookups keep resolving the launch name, and readers show `meta["ai.cotal.label"] ?? name`. The card carries `meta["ai.cotal.naming"] = "pending"` until naming settles, whatever the outcome, and the label and the key's removal reach presence in one record. An owner `set-name` still changes the name, ends naming when it is out, and drops the label in the record that carries the new name. A failed naming shows no label. Claude Code, Codex and OpenCode 2.x seats have the request; Hermes, Jcode, pi and OpenCode 1.x seats show no label and never show the key. A relaunch never labels the seat again, `COTAL_DISPLAY_NAME` turns naming off, and an agent file cannot set either key. `CotalEndpoint.setCardMeta` sets or removes card meta keys in one presence record, and `setCardName` takes meta changes for the record that carries the new name.
- c7f487b: Agents on static spaces and open meshes now answer their owner's prompts, commands, turns, interrupts, usage reads and renames, as they do where people sign in. A static `agent` credential now carries the serve rows for the `agent` endpoint and no caller row. A renewal keeps the rows its first issuance recorded, so an agent an older release started keeps running without the endpoint until it is respawned, and its connector says so. Core adds the static `agent-caller` profile: the owner's calls to the agents under its own owner, their replies and its inbox, never minted by the auth callout. `openAgentCaller` in `@cotal-ai/workspace` opens it. `CotalEndpoint.servePrincipal` and `MeshAgent` serve on every mesh mode. On an open mesh any client may call, outside the security claims. The Manager's `status.connectors[].prompts` is the connector's declaration on every mesh mode, with the same schema and cluster revision. Codex accepts an asking `approval_policy` on every space. `cotal acp` calls agents through an in-memory `agent-caller` on a static space and through its observer elsewhere, so questions, the agent's commands, images and `/name` work in a thread on every space. The Manager now accepts a spawn's `firstCommand` on static spaces and open meshes too, and the agent runs it there as its first turn.

## 0.178.0

No changes in this release.

## 0.177.0

### Minor Changes

- 0bb3186: A launcher can now list the commands and skills a harness offers in a directory before any agent starts, and start an agent with one of them as its first turn. The Manager's new `harness-commands` read (`{ agent, cwd }`) asks Claude Code, Codex, pi or OpenCode 2.x in that directory and answers the entries a seat's `command` takes, or `supported: false` with a reason for a harness whose seats run no commands; it starts no seat and is granted where `list-dir` is. `spawn` takes `firstCommand: { target, name, args? }` and its acceptance names `firstCommand.id`. The agent queues the command under that id before any other and runs it as its first turn through its own command lane once the harness runs commands, and `command-state` reports a refusal. The Manager cluster advances to revision 54.

### Patch Changes

- d03e96f: Report a missing persona name, not a missing closing fence, when the frontmatter is empty.

## 0.176.6

No changes in this release.

## 0.176.5

No changes in this release.

## 0.176.4

### Patch Changes

- e0a0bb7: Plain chat accepts multiline drafts at the stated limit, chat retry guidance keeps your original options, and the terminal console quits cleanly after the broker stops.
- 73f4306: All-channel history returns retained posts in order even when a deeply dotted channel shares a large history with other channels.

## 0.176.3

No changes in this release.

## 0.176.2

No changes in this release.

## 0.176.1

No changes in this release.

## 0.176.0

### Minor Changes

- e9bcb31: `cotal setup` now adds Cotal to T3 Code and Zed when it finds them, so a thread in either app can start and drive Cotal agents without editing their settings by hand. Setup installs `@cotal-ai/acp` and adds one entry per space that runs this computer's `cotal acp --space <space>` by absolute path. It updates an entry you added by hand in place instead of adding a second one, keeps your other settings and Zed's comments, and backs up each file before it changes it. `cotal update` points the entries at the Cotal it installed, and `cotal status` shows an entry whose command is gone. The ACP bridge gains `/name`, which names a thread's agent before it starts or renames a running one on a space where people sign in, and `/open`, which drives an agent that is already running from a new thread. A thread reopens on the agent it spawned or opened. `npx @cotal-ai/acp` starts the Cotal installed on this computer, and when there is none or it lacks the ACP extension, it offers a terminal sign-in that installs what is missing. Core adds the `client-setup` extension kind (`ClientSetupProvider`) and passes the space to a setup action.

### Patch Changes

- 089f68d: Foreground spawn and persona show explain how to recover from unreadable persona files, persona show suggests a valid name override when needed, and the local catalog flags blank filenames as invalid selectors.

## 0.175.3

### Patch Changes

- 35e08ac: Durable channel delivery and the membership feed read only changed registry rows after their initial snapshot instead of listing every membership on each post or connection event.

## 0.175.2

### Patch Changes

- 7ca1d02: The service-account and daemon permission builders now live in their own core module, with no change in behavior.
- d4ecdff: Internal refactor: the endpoint's connection and the handles opened on it (JetStream clients, KV buckets, membership watches, owned connections and pending replies) live in one `ConnectionState` object that the endpoint's internal parts share by reference, replacing per-field getter and setter callbacks. No behaviour change.
- c940ed9: Internal refactor: the endpoint's start/stop/rebuild state, its presented credential and renewal state, and its channel-registry cache each live in one state object (`LifecycleState`, `CredentialState`, `ChannelRegistryState`) that the endpoint's internal parts share by reference, replacing per-field getter and setter callbacks. No behaviour change.
- a2486a2: Internal refactor: the endpoint's subscriptions, stream consumers, chat subscriptions, liveness responders, principal serves, durable-backstop channels, goal followers and DM-only handler live in one `DeliveryState` object that the endpoint's internal parts share by reference, replacing per-field getter and setter callbacks. No behaviour change.

## 0.175.1

No changes in this release.

## 0.175.0

### Minor Changes

- e91ed5b: T3 Code, Zed and other Agent Client Protocol clients can now spawn and drive Cotal agents through the new `@cotal-ai/acp` extension and its `cotal acp` command.
  
  `cotal acp` serves ACP v1 on standard input and output. A client thread is one managed agent: its first prompt spawns the agent through the space's manager in the thread's folder, with the model, reasoning variant, persona, channel and machine the thread chose, and the agent keeps running when the client closes. The thread follows the agent's event channel, so an application without an event plane is not offered. Session list shows the managed agents in a folder, loading one replays what its event channel still holds, deleting one hides that run, and `/despawn`, `/roster` and `/channels` answer in the thread. A later prompt is typed into the agent's terminal through the manager's `input` command, so it arrives as the user's own words, and its turn ends once the agent has started working and stopped again. An agent whose runtime owns no terminal input, such as tmux, refuses it, and the prompt fails with the manager's reason. A client that runs terminals is offered a sign-in that runs `cotal login` or, with no space recorded, `cotal setup`. Stopping a turn interrupts the agent through the manager's new `interrupt` command, and the turn ends as cancelled, also when the agent cannot be stopped. Forwarding an agent's questions is not available yet. `@cotal-ai/cli` names the package when `cotal acp` runs before the extension is added, and `@cotal-ai/workspace` records `acp` as a Cotal home entry and offers the `input` and `interrupt` control calls.
  
  The manager serves a new targeted `interrupt` command, contract revision 53. It writes the key a seat's connector declares in the new `Connector.interruptKey` into the seat's terminal, and it is granted as `input` is. The Claude Code and Pi connectors declare Escape.
  
  On a space where people sign in, a person now controls every agent under their own owner without the `admin` scope. Their manager view carries `inspect` and `ps` and owner-mode `input`, `interrupt`, `despawn` and `attach`, whatever their scope, and their sign-in reads those agents' event channels live and through its own history reader. These rights come from the ledger row being a person's, never from a scope token, so no agent credential holds them. They ride the person's sign-in, so a program running as that person where they are signed in can use them. `cotal acp` reads through that sign-in, takes your managers from the auth service's `/manager-instances` list, reads your agents from every live one, sends each agent's commands to the manager that holds it, and names each agent `acp_<id>`, a valid actor name there. A thread loaded without a grant that may spawn offers only the agent's own model and cannot start another, and `cotal acp` stops, sending nothing, when the machine's sign-in is granted again or changes account. `@cotal-ai/core` adds a `publisher` filter to `channelHistoryPage` and an optional `AuthProvider.listManagerInstances`, which `@cotal-ai/auth` implements. `@cotal-ai/workspace` adds `ownManagerInstances`, `userSignInAuth`, `signInChange`, an observer `lifecycleUid` option, and a `gone` list on the `ps` reply for registrations whose host is gone. A control call whose own chosen run was replaced is now reported as refused before submission, with `preSubmitRefusal` and `selectedSeatChanged`, so a picker `cotal attach` exits as a refusal (`TARGET_NOT_FOUND`) and `cotal team agent remove` reports refused where they reported a failure or an unknown outcome; nothing was ever sent in that case.

### Patch Changes

- 4907c2d: The subject token, channel and principal grammar now lives in its own core module, with no change in behavior.

## 0.174.4

### Patch Changes

- 8aceac1: Give each remaining single-owner `CotalEndpoint` field to the internal part that reads and writes it: the connection part owns its timers, the observer taps and its watch-consumer and subscription-denial records; the reconnect part owns the retry count and backoff; the consumer part owns the task epoch, first-connect flag and chat subscription refusals; the control plane owns its service caches and split count; the credential part owns its transaction chain and renewal timer; the principal-serve part owns the `prompts` presence field. The package exports, public methods and wire behaviour are unchanged.
- bd76aab: Persona listings report broken catalog links, channel errors name the frontmatter key, and local creation rejects invalid launch names while existing personas with hyphen-leading catalog names keep copyable follow-up commands.

## 0.174.3

### Patch Changes

- 8a7bd4b: Persona show prints commands you can copy for names starting with a hyphen, and persona files reject a blank or null endpoints declaration instead of ignoring it.
- ff4cd00: Persona retries keep the selected catalog and explain when to pipe input again, malformed closing fences are rejected, and blank connector pins use the default unless a harness is specified.

## 0.174.2

### Patch Changes

- 7b7e60c: Agent deprovisioning and the standalone connect options now live in their own core modules, with no change in behavior.

## 0.174.1

No changes in this release.

## 0.174.0

### Minor Changes

- 5053a5e: An agent's owner can now rename the agent, and every client in the space sees the new name while the agent keeps its identity. The `agent` endpoint advances to revision 4 with `set-name` `{ name }`, which only the owner's interactive session may call. The agent checks the name with the shared name rule, refuses the name of another live agent compared lowercased, changes its card's display name and republishes presence at once; refusals are typed with the `ai.cotal.agent.name-refused` detail (`name-invalid` or `name-taken`), and the current name again changes nothing. Messages sent afterwards carry the new `from.name`, and stored history keeps the old one. `CotalEndpoint.setCardName` makes the change, and an endpoint that watches presence reports a changed display name as a `presence` update and a `roster` event. A manager keeps a seat's last shown name apart from its alias and passes it as `COTAL_DISPLAY_NAME` (`LaunchOpts.displayName`) when it starts the seat again after a crash or a preserved resume, so the seat comes back under the same alias and actor with its last name. `ps`, resume commit and name allocation find a renamed seat by its principal, and in user mode a new spawn does not take a renamed agent's actor.

### Patch Changes

- f93db6f: Hold the identity and configuration a `CotalEndpoint` fixes at construction in one internal object that its parts read by reference, instead of passing each value to each part through its own callback. Point the internal parts' imports of `isPublishPermissionDenied`, `isFromSubjectSender`, `deliveryLimitOf` and `fitHistoryPage` at the modules that define them. The package exports, public methods and wire behaviour are unchanged.
- f6760fa: Keep endpoints without an error listener alive when their broker credential expires, and give each provisioning operation in the send smoke test a fresh credential.

## 0.173.0

### Minor Changes

- e268f34: An agent's owner can now interrupt the agent's running turn, so commands queued behind a turn that hangs can run. The `agent` endpoint advances to revision 3 with `interrupt`, which only the owner's interactive session may call and which answers `interrupted`, or `idle` when no turn ran. A connector offers it through an optional `interrupt()` on its command dispatcher; the OpenCode 2.x plugin posts OpenCode's own `/api/session/:id/interrupt`, and the stopped turn ends as a Stop at the terminal does. An agent never interrupts its own turn.

### Patch Changes

- e489bae: Clarify which output flags work with `up`, what `down --dry-run` inspects, how to prepare a space for `service add`, and how to supply a feedback key safely.
- 7bce605: Move the anycast take responder state into the internal anycast part, the pending durable leaves into the durable membership part, and the pending boot joins into the boot membership part, so each field has one owner instead of being read through getter and setter callbacks on `CotalEndpoint`. The package exports, public methods and wire behaviour are unchanged.
- 5beae54: Direct spawn selects catalog names ending in `.md` correctly, and spawn and local persona listings reject files with invalid UTF-8.

## 0.172.2

No changes in this release.

## 0.172.1

### Patch Changes

- c3d0a38: Reading the roster of an unstarted open space no longer creates broker resources or makes the space pass verified registration.

## 0.172.0

### Minor Changes

- de93c7e: A Claude Code seat that Cotal launches on a signed-in space now lets its owner answer Claude's tool permissions from another session, while Claude's own dialog stays open.
  
  The plugin registers `PermissionRequest` and `SubagentStop`. The hook relay holds a `PermissionRequest` past its 2-second deadline once a proven connector has it, and the control server passes each handler a signal that aborts when the hook's connection closes. The connector opens each permission as a prompt on the agent's own `agent` endpoint, offered for 7 days, and hands Claude the remote allow or deny. It settles a prompt from what Claude reports later: a closed hook connection, a batch that ran a call with the same scope, tool and input, or the end of that scope's turn. A call the remote deny refused is listed in Claude's batch with the deny's message as its result, and it does not count as a call that ran. `AskUserQuestion` and `ExitPlanMode` stay with Claude's dialog. On Windows the hook answers each permission itself with no decision and the connector warns once. `MeshAgent.prompts` exposes the agent's prompt desk to a connector. A connector can declare `prompts`, and every Manager `status.connectors` row now carries `prompts`, true when the connector declares it and the mesh is user-auth. The Manager cluster advances to revision 52, whose closed status schema a revision-51 reader rejects. `HookHandle` takes a third argument, the hook's connection context, so code that calls a handler typed as `HookHandle` passes one.

### Patch Changes

- 14b556d: Move the body of the endpoint's `channelMembers` into its internal subscriptions component. The method stays on the endpoint with the same overloads and behavior. The package's exports are unchanged.
- f166a78: Split serve-credential authorization and the issuance fence out of `endpoint-service.ts` into an internal module that it re-exports. The package's exports are unchanged.
- 8aa6645: Split the service registry's value shapes and validators out of `endpoint-service.ts` into an internal module that it re-exports. The package's exports are unchanged.

## 0.171.5

### Patch Changes

- 24daff4: Move the endpoint's anycast request rail out of `endpoint.ts` into its own internal component. The package's exports are unchanged.
- 3ea52d4: Move the endpoint's durable consumers out of `endpoint.ts` into their own internal component. The package's exports are unchanged.
- 7b216e3: Drop the endpoint's private forwarders that only other internal components called; those components now reach the owning component directly. The package's exports are unchanged.
- 11081d7: Move the endpoint's agent-side durable membership out of `endpoint.ts` into its own internal component. The package's exports are unchanged.
- 2f6ff7a: Move the endpoint's principal serve and `prompts` presence internals into an internal component. `servePrincipal`, `setPromptsPresence`, `nextPromptsSeq` and `callPrincipal` stay on the endpoint and behave as before. The package's exports are unchanged.
- 3d6a37f: The launch watcher reclaims temporary files without spinning when the agent's `PATH` does not include `sleep` or `rm`.
- 2fdf963: Restore reliable smoke coverage for foreground launches, authorization refusals, and roster diagnostics without changing CLI behavior.
- 8708701: A session on a websocket mesh now reconnects after its connection dies without a reset, such as during a laptop sleep, and `cotal_disconnect` no longer hangs while the mesh is unreachable. When the ping check finds such a connection stale, the client stops waiting for the unanswered closing handshake after 5 seconds and reconnects. A failed websocket dial now names the URL it dialed, whether the socket had opened, how long it had been trying or open, and any reason given, where it used to say only `ConnectionError`. A Claude Code disconnect waits at most 3 seconds for the event plane before it stops the connection, so `cotal_connect` can connect the conversation again. A failed `cotal_reconnect` now advises calling it again, where it used to name `/reconnect`, a command Claude Code does not have.

## 0.171.4

### Patch Changes

- 38a233e: Move the endpoint's connection bind and teardown out of `endpoint.ts` into its own internal component. The package's exports are unchanged.
- 7f6cda9: Move the endpoint's rebuild and retry pacing out of `endpoint.ts` into its own internal component. The package's exports are unchanged.

## 0.171.3

### Patch Changes

- d4b3949: Move the endpoint's bearer and credential renewal out of `endpoint.ts` into its own internal component. The package's exports are unchanged.
- eb7fd6a: Validate spawn agent names, channel flags, foreground working directories, structured detached pre-send refusals, and empty `--cwd` and `--root` flags before provisioning or writing records.

## 0.171.2

### Patch Changes

- 08ac896: Move the endpoint's dialing, auth options, bearer lifetimes and reachability probes out of `endpoint.ts` into their own module. The package's exports are unchanged.
- 87b8626: Move the endpoint's message authentication against the delivery subject and its history-row checks out of `endpoint.ts` into their own module. The package's exports are unchanged.
- d388cfe: Move the endpoint's options, its public types and errors, and the history page fitter out of `endpoint.ts` into their own module. The package's exports are unchanged.
- 576ce19: Show usable next steps for manager status and credential minting, and retire durable memberships when leaving a channel that switched to live delivery.
- 7a433a6: Wait for a simultaneous self-update of the same npm installation and recheck its installed CLI before replacing packages again.
- a55bdb0: Refuse invalid spawn arguments and inaccessible working directories before provisioning credentials, reject pi resume flags, and remove Hermes launch credentials, sockets and disposable profiles after stopping.

## 0.171.1

No changes in this release.

## 0.171.0

### Minor Changes

- edd19cc: An agent owner's interactive session can now list an OpenCode 2.x agent's own commands and skills and run one, such as `/review`, which waits for the agent's next idle turn and can be cancelled until it starts, and the broker refuses every other caller.
  
  `@cotal-ai/core` advances the `agent` endpoint's cluster to revision 2 with four commands. `commands` lists `{ name, target, description?, inputHint? }` entries or answers `{ supported: false }`. `command` queues one by `{ target, name, args? }` and answers its `{ id }` at once. `command-cancel` cancels a queued command by id, and `command-state` reads whether it is `queued`, `taken` or `started`, was `cancelled`, was `refused` with `not-found`, `failed-precondition` or `unavailable`, or ended `unknown`. The four declare the `owner` authority word only, so an interactive ledger row gets their caller rows, and no grant row can name them. `@cotal-ai/connector-core` adds `openAgentEndpoint`, the one owner of the agent serve, which replaces `openPromptDesk` and serves the prompt desk beside a command lane. Every `MeshAgent` with a user-auth credential opens it, with the connector's `commands` dispatcher or none. A command starts only while no turn runs. At most 8 are queued, with no time bound, stopping the agent refuses every queued one, and the agent remembers the last 32 to end. A connector takes each queued command with `dispatchNextCommand()` when `MeshAgent` emits `command`. An open or static mesh serves nothing yet. `@cotal-ai/connector-opencode` lists `GET /api/command` by name and `GET /api/skill` by id and runs a command through `/command` and a skill through `/prompt`. A first-turn command carries the persona's `system` field as a first message does, though OpenCode 2.2.5 passes it to the model for neither, and right after a command turn, waiting messages go first.

### Patch Changes

- 7ff146c: Codex setup lists its configuration and plugin files in the JSON receipt, status reports disabled plugins, and updates leave read-only Codex configuration unchanged.
- 725bd24: Move the endpoint's boot durable self-join and its reconcile into an internal module without changing the endpoint API.
- bbea1c9: Move the endpoint's stream creation and durable provisioning into an internal module without changing the endpoint API.
- 3a01e61: Internal refactor: the per-profile permission builders now live in their own module. Credential permissions are unchanged.
- 67a59e9: Restarting a local stack no longer leaves unused manager goal-index consumers, and channel replay windows are saved without surrounding whitespace.
- f2f8058: Hosted workflow starts include syntax diagnostics in JSON refusals, and simulations reject invalid handoff destinations, nonnumeric clock starts, and duplicate script keys.

## 0.170.0

### Minor Changes

- 2b1659e: Add a host-only, bounded read-only observer for a space's pending work and authority. The observer uses the current stream layout, reports incomplete or changing state as unknown, and closes its native connection before returning. It does not activate hibernation or migrate data.

### Patch Changes

- ad6d984: Show why persona definitions are unreadable, return exit 4 for an incomplete legacy catalog, and reject invalid roles and null launch options before starting an application.
- 3afefa8: Move the endpoint's channel registry cache, its replay and delivery-class lookups and the registry watch into an internal module without changing the endpoint API.
- 0e42b19: Move the endpoint's durable backstop registries, leases and membership writes into an internal module without changing the endpoint API.
- dd478d4: Move the endpoint's peer-readable liveness responder and probe into an internal module without changing the endpoint API.
- 6170fc9: Move the endpoint messaging verbs into an internal module without changing the endpoint API.
- 8c965ac: Move the endpoint's card model and working-directory overlays into its internal presence module without changing the endpoint API.
- b73a8de: Move the endpoint's channel join, leave and listing calls and its membership feed watches into an internal module without changing the endpoint API.
- 20ff353: Hosted workflows resume from their journals when JetStream returns after a broker outage interrupts a journal write.

## 0.169.0

### Minor Changes

- a59864f: A connector's local control endpoint no longer trusts whoever holds its name, and sessions launched before this release must be restarted. A hook used to send the endpoint key in its first frame and print whatever came back, so another local user who took the socket or pipe name after the connector's server exited received the key and could answer the hook. Each connection now runs the control exchange: the client and the server each prove with HMAC-SHA256 over fresh nonces that they hold the key, the reply carries a MAC, the hook's delivery receipt carries a MAC over that reply, and neither side sends the key. Every line is bounded in bytes before it is parsed, every reply included. The lifecycle hooks, the Manager's cooperative stop and session calls, and the Hermes Python hooks all move to it. The Hermes bridge adapter now presents a token derived from the key (HMAC-SHA256 over `cotal-hermes-bridge/1`) in place of the key. A client waits at most 1 second for the server's proof, and a server drops a connection that proves nothing within 5 seconds.
  
  The exchange has a version, `CONTROL_PROTOCOL_VERSION` (1), that travels with the key: `LaunchSpec.control` is now `{ path, token, version }`. The key moves to new carrier names: the launch material carries `controlKey` and `controlVersion`, and a hand-driven session sets `COTAL_CONTROL_KEY` and `COTAL_CONTROL_VERSION=1`. A hook or connector from an earlier release finds no key in a new launch, so one that requires a control endpoint refuses to start, and this release refuses the old `controlToken` and `COTAL_CONTROL_TOKEN`. An earlier Hermes launcher mints its own key and keeps running its own sidecar and gateway. A key without a version, a version a build does not speak, and a peer of another version are all refused, with no fallback. A hand-set key with whitespace around it and a version set without a key are refused, by the TypeScript and Python readers alike. A Claude Code session that reloads its plugin after the upgrade re-reads launch material written before it, which has no version, so it refuses until the session is restarted. `materialEnv` takes `control` (the endpoint) in place of `controlToken`, and `controlEndpoint` takes the launch's artifact list as its third argument.
  
  Off Windows each launch's control socket now sits in a directory of its own, `cotal-ctl-<id>` under the temp directory, named from the key. Minting the endpoint creates it with mode 0700 and refuses one that already exists, the server checks its owner and mode before it binds and never creates it, every client checks it before it connects, and the launcher removes it with the launch's other artifacts. A directory that is missing or fails the check counts as no endpoint, so a hand-driven `COTAL_CONTROL_SOCKET` must point into a private directory that exists. A Hermes stop now waits for the gateway to exit in every mode before it removes that directory, and keeps the directory when it cannot prove the exit. Hermes standalone mode keeps its own `cotal-hermes-*` directory instead, which nothing removes. The Hermes bridge socket moves beside the control socket, and a Hermes adapter whose bridge directory is not private reports a permanent error instead of a connected platform that drops its replies. `@cotal-ai/core` exports the exchange (`clientExchange`, `serverExchange`, `controlCall`, `checkControlSocketDir`, `assertControlSocketDir`, `assertControlEndpoint`), and `clientExchange` and `controlCall` require `maxReplyBytes` as a finite, non-negative whole number; `tokenMatches`, `AUTH_DEADLINE_MS`, `MAX_FRAME_BYTES` and `HANDOFF_RECEIPT` are no longer exported by `@cotal-ai/connector-core`.
- c4ca691: Stopping a principal-route serve no longer waits forever for a handler that never settles, and `CotalEndpoint.servePrincipal` now serves only the `agent` endpoint.
  
  `PrincipalServe.stop()` and `CotalEndpoint.stop()` abort the new `signal` in every principal handler's context, so a handler can end early, and wait for each handler in flight only until its request's `deadlineMs` has passed since the request arrived. The caller has stopped waiting by then, and a reply that comes later is dropped. A principal-route `deadlineMs` is now at most 30000: the serve refuses a larger one as `bad-request` before its handler runs, and `callPrincipal` throws `bad-request` before publishing, so stop waits at most 30 s.
  
  Breaking: `servePrincipal` now takes `{ handlers }` and serves the `agent` endpoint with `AGENT_CLUSTER`; it refuses an `endpoint` or `cluster` field. `servePrincipalRoute` and `EpPrincipalServeHandle`, the general serve for any cluster under any endpoint name, are no longer exported from the package root.
  
  Each serve of the `agent` endpoint takes a fresh `prompts.seq` from `nextPromptsSeq()` when it starts and shows `{ open: 0, seq }` with it, so one `(runtime.id, seq)` never names two states. A prompt desk's counter therefore starts one higher than before.
  
  A call no longer ends `internal` when something other than the broker's no-responders status reaches its no-responders sentinel. Any client that may make a JetStream API request can name that sentinel as its reply subject, so the caller now drops such a message and keeps waiting for the real reply, on the principal route and on service calls.
  
  A principal-route request with `replyExpected: false` is now refused before its handler runs. Every command on that route is request/reply, and such a request used to run the handler and send nothing.
  
  A principal-route reply the broker refuses to publish is now reported on the endpoint's `error` event. A principal-route call whose reply read the broker refused now throws `permission-denied` even when the flush it waits on never settles, where it used to throw `deadline-exceeded`. A principal serve retires the subscription handle of a replaced connection once that handle's handlers finish. `spec/cotal.schema.json` now gives the presence `prompts.open` and `prompts.seq` as non-negative integers.

### Patch Changes

- ec01e0a: A seat whose event frame reached the broker but whose acknowledgement was lost now settles that frame on its next start instead of stopping its event plane for good, and a halted event plane is retried at a wait that doubles up to five minutes instead of once a second. The retry proves the frame is the channel's newest one with a duplicate-window probe that can never store anything, or, once that window has closed, by reading the newest frame when the seat may read its own event channel; without either proof it halts as before.
- a3d78c7: Daemon-hosted Managers install and register the Claude Code wake channel without preparing a local space and report Claude Code as unavailable if setup fails.
- c2f9729: Reject mistyped persona fields and explain missing publish grants or unprovisioned inboxes in interactive joins.
- 71088a6: Allow history reads beyond 1000 retained messages and include the quoted backup directory in damaged restore verification instructions.
- 67d9a30: Recover workflow runs after an activation stops before recording its status, reject unsupported check and resume flags before connecting, and keep missing-run remedies on the selected space and manager.
- 4362eb1: Keep endpoint delivery daemon handling in an internal component without changing its public methods or broker behavior.
- 963db93: Keep endpoint history reads in an internal component with private reader state. Public history methods and their results are unchanged.
- 4050457: Fix participant tool payload history reads without widening owner or event-channel access.

## 0.168.0

### Patch Changes

- 4ad482d: Keep credential minting, permission templates, durable provisioning and broker configuration in separate internal modules while preserving their public exports.
- 6546892: Stopping an endpoint now ends its principal-route serves, and a principal-route call now waits for its own reply instead of failing on a message that is not it.
  
  `CotalEndpoint.stop()` ends every serve that `servePrincipal` started: a `ready` still waiting rejects, and the handlers in flight finish before the connection closes. A caller drops a stored message on its reply read, such as one an agent asks a Direct Get to deliver on the caller's sentinel, and keeps waiting past a message from another head for the reply the addressed process derives. The presence `prompts.seq` never goes back under one runtime id: the process keeps the highest it used across serves and endpoint objects, `setPromptsPresence` refuses a lower value with a RangeError, and the new `CotalEndpoint.nextPromptsSeq()` hands out the next one. A second `servePrincipal` of one endpoint for one lifecycle in a process now throws, because both would answer the same subject.
- b0e70a5: A stopped endpoint no longer keeps its process alive while a boot channel join or a refused membership close waits to retry. With no delivery daemon running, `cotal mcp` and other short-lived clients could take up to 30 seconds to exit after a stop. Stopping now ends that wait, so the process exits as soon as its connection closes.

## 0.167.0

### Minor Changes

- 211142b: An agent can now serve commands about itself, such as its pending harness prompts, to its owner's sessions over the control surface, with no registration and no Manager.
  
  Core adds the principal route (SPEC §13.21): requests on `cotal.<space>.ep.prin.<endpoint>.<owner>.<actor>.<lifecycleUid>.<runtimeId>.<command>.<authority>.<caller>.<nonce>`, replies on `ep.prin-reply`, and a no-responders sentinel no serving credential can publish on. A process serves it with `CotalEndpoint.servePrincipal`, whose `ready` resolves only after the broker accepted the subscription and which binds again after every reconnect, and calls it with `CotalEndpoint.callPrincipal`. Both routes now run one shared request pipeline. A cluster command declares the authority words it admits in `authorities` (`owner` or `grant`); a service route refuses such a command. Revision 1 of the `agent` endpoint (`ai.cotal.agent`) defines `prompts`, `prompt` and `prompt-answer` with closed schemas for a prompt, its form profile and its states (SPEC §13.22), and presence gains `prompts: { open, seq }`. The auth callout now mints serve rows into every agent credential of a ledger row, and `owner` caller rows into those of an interactive row, from the row's kind. An agent needs a connection minted by an auth service on this release before it can serve. SPEC §13.2 also now counts seven authorization-mode tokens, not six.

### Patch Changes

- ded2be1: Message frames, preview rows, wake hints and the note naming withheld senders now mark a sender's name and role as `(unverified name)`, or `(unverified role)` when the name is blank and the frame shows the sender's id. The sender writes both itself; the `sender_id` beside them is the identity the broker checked. A long sender label is cut before the marker, and a preview row caps its channel or role label, so the marker stays whole in the 40-character notes and in each preview row. The Claude channel tag's `from` attribute carries the same marked label. A peer label now turns a double quote into a space, as it does a bracket, and the console's recipient completion uses the peer's id when the shown label differs from its name.
- eead187: Keep endpoint presence state in a dedicated internal component while preserving the public roster, status and freshness APIs.
- 6c2c27f: A channel replay window too long to be a start time, such as `--window 999999999999999999999999d`, now backfills the whole retained history. A new session received no retained posts at all, with no warning, although `cotal channel set` had accepted the window.
- 7bf5e73: An agent can post again as soon as its space is back after a long outage. The endpoint retried a lost connection with a backoff that grows to a minute, and a send made while it waited failed after 10 seconds with a stale "connection refused". A call that needs the connection now starts the next attempt at once. Idle endpoints keep the spread-out retries.
- d97f549: Keep endpoint delivery lease handling in an internal component without changing its public methods or broker behavior.
- 3705c35: A workflow `wait(message(channel, { from }))` now matches only messages whose subject names the principal the run recorded for the `from` handle, and every message wait ignores a message whose `from.id` differs from its subject's sender. The payload's display name is no longer compared. A `from` handle the run did not spawn or bind refuses the wait. Core exports `isFromSubjectSender`, the receive check every endpoint path already applies.

## 0.166.3

### Patch Changes

- c1734e0: Remove the broker's default 1,000-consumer ceiling so existing spaces can accept new agent lifecycles after a configuration reload.
- 3eeb06f: Fail a channel or presence registry read when its connection closes before the broker answers.
  
  A `cotal_send` made while the space was shutting down could wait forever on that read: the close cancels the read's own five-second timeout without ending it. The read now fails at the close, so the send goes on to report that the mesh is not connected.
- ec9b5cb: A durable leave refused by an older hosted delivery service now asks the space's host to update instead of telling the participant to restart a local daemon.

## 0.166.2

No changes in this release.

## 0.166.1

### Patch Changes

- 1eed7a4: A durable channel leave refused by a delivery daemon older than 0.166.0 now says the daemon predates lifecycle-aware membership discovery, that the channel stays joined, and that restarting the daemon at this version fixes it. `docs/UPGRADING.md` lists the requirement.
- ef7e5c4: Keep the accepted goal in a pending spawn result and reuse it when the same caller retries while its seat is still starting.

## 0.166.0

### Minor Changes

- eb012be: Withdraw harness permission requests, released in 0.165.0. A Claude Code connector no longer holds a permission prompt for its owner to answer from another session, so Claude Code's own dialog is the only way to answer one. This removes the `perm` answer subject, the `cotal_permissions_<space>` bucket and its readers, the `@cotal-ai/core/permissions` export, the `request` field on a presence condition and `permissionRequests` on a Manager `status.connectors` row. The Manager cluster advances to revision 51. A space set up on 0.165 keeps the bucket, which this release neither reads nor writes.

### Patch Changes

- 18b3348: Avoid creating an anycast scan consumer on spaces with an empty request-record bucket.
  The delivery maintenance pass checks the bucket status before enumerating keys. Pending requests
  and existing records keep their current maintenance behavior.
- 38ce17f: An `@` inside an email address or a path no longer counts as a mention. Before, `mail ana@example.com` sent a mention of `example.com` and could wake an agent of that name. `mentionsIn` now starts no mention right after an ASCII letter or digit, `_`, `.`, `-` or `/`, so every surface that posts typed text follows the same rule. A mention typed right after Chinese, Japanese or Thai text, as in `你好@rover`, still counts.
- a1093f9: An accepted `cotal spawn --detach --on <instance>` now reports its real outcome when the manager briefly serves nothing right after accepting it, instead of ending at once with `OPERATION_UNKNOWN`. A `goal-result` read that the broker answers with no responder did not run, so the goal follow reads again every 250ms until its wait deadline, while live progress can still settle the goal. Any other read failure still ends the follow with an unknown outcome, and a follow that times out after unanswered reads names the last one.
- 2e6753b: Retire durable channel memberships from earlier sessions when the same principal leaves a channel.
- 6446895: A manager's standing connections that the broker closed as their old credentials expired now come back as soon as the renewed credentials are adopted. The manager's own endpoint used to stay down until its reconnect backoff ended, up to a minute, and the goal-writer and session-ledger connections waited a fixed second. `CotalEndpoint.refreshCredsRequestSafe()` now redials an endpoint that is re-establishing instead of refusing. A closed standing connection makes its first re-dial attempt when an in-flight renewal adopts, and a goal-writer or session-ledger connection whose credential expired makes it at once, which starts the renewal.

## 0.165.4

### Patch Changes

- 16d0381: Keep expected membership reconnects from producing false incomplete-census warnings. A sweep that started while the feed's data connection was down remains incomplete even if that connection returns before the sweep finishes.
- 20ed7a7: Allow `cotal up --open --max-payload <bytes>` to configure the broker's message size limit and retain it across restarts.

## 0.165.3

No changes in this release.

## 0.165.2

### Patch Changes

- f419ba9: The first `cotal send` to an open space that runs elsewhere is now stored. The one-shot sender consumes nothing, so it never created the space's streams, and the send exited 3 with `OPERATION_UNKNOWN` until a chat session had started there. `send` now creates them before it publishes, as a chat session does. A space this machine started whose streams are gone still refuses with `TARGET_UNAVAILABLE`. The endpoint gains `ensureOpenSpaceStreams()`.
- c040eec: One malformed message no longer stops the observer feed behind `cotal console` and `cotal history --follow`. The tap drops a message whose parts cannot be read, as history already does. A handler that throws is reported as an endpoint error, and the feed keeps reading later messages.

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.

## 0.165.0

### Minor Changes

- 8325513: The owner of a Claude agent launched in a permission mode that asks can now approve or deny its permission prompts from another session, while Claude's own dialog keeps working.
  
  The first answer applies, and a denial's note reaches Claude as the reason. The connector holds each prompt on Claude's `PermissionRequest` hook and keeps one record per prompt in the new `cotal_permissions_<space>` bucket, which space setup creates and a restore recreates empty. An owner's interactive principal reads the records by binding its own lifecycle's `perm_` pull consumer, which a provisioner opens with `CotalEndpoint.openPermissionReader`; no principal can create a consumer on the bucket. Answers ride the new `cotal.<space>.perm.<agentOwner>.<agentActor>.<runtimeId>.<owner>.<actor>` rail to the one process that holds the prompt, and only the owner's interactive principals may publish there, so no agent's credential can answer its own prompt or a sibling's. A Yes at the terminal settles only prompts of the scope that ran it, so a background subagent's prompt survives the main thread's turn. `CotalEndpoint` gains `openPermissionHolder`, `openPermissionReader`, `watchPermissions` and `answerPermission`, and the `approval` presence condition can name the held prompt in `request`. Every Manager `status.connectors` row now reports `permissionRequests`, true only on a user-auth mesh, and the Manager cluster advances to revision 50. A static mint refuses to mark a credential interactive, and on an open mesh prompts stay with the terminal. See SPEC §8.2.
- 0fa02a8: Correct contract validation for admitted JSON Schema 2020-12 references and evaluated annotations.
  
  Instance validation now uses json-schema-library 11.6.16, while Ajv retains schema meta-validation.
  The synchronous validator exposes backend-neutral errors instead of Ajv metadata. Generated browser
  contract modules import the shared interpreter and must be regenerated with this release.
- 9eb591d: Agent files now refuse `cwd` and `worktree` frontmatter instead of silently ignoring the requested directory.
  Set the directory on the spawn request with `--cwd`. Other unmodeled scalar hints still round-trip through `meta`.

### Patch Changes

- 6c77c15: Read the newest chat messages across a channel family without listing every concrete channel.
  `CotalEndpoint.multiChannelHistory(["events.>"], { limit })` uses one broker filter and returns
  the same subject-tagged, stream-ordered rows as the equivalent concrete-channel read.
  The family must be the only filter, and the broker still enforces the caller's existing grants.
- 18d2cda: A channel post that mentions an agent who may not read the channel no longer drops that mention silently. On an authenticated mesh the delivery daemon sends the post's sender a mention notice that names those agents, so the sender can reach them another way. The connectors show it as `[mention notice from the delivery daemon]`, and Hermes runs it in its own `notice:mention` chat.
- 155234c: Pin `@nats-io/nkeys` to 2.0.3. Its 2.1.0 release no longer exposes the module the credential signer imports, so every fresh install and every update crashed at start with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- 100ea17: An authenticated seat whose DM durable is gone after a broker outage or restore now says so. `cotal_reconnect` and the `connectionIssue` in `cotal_connection_status` name the missing durable and the recovery: restart the session, or respawn it if a manager launched it. Before, reconnect reported a bare "consumer not found" and offered retries that could never bring the durable back, and status gave no reason. The endpoint now fails that rebind with `dm-durable-missing`. Open-mesh seats still recreate their durable on reconnect.
- ab8290f: A refusal for a missing required property names the property again, for example `must have required property 'windowMs'`.

## 0.164.18

No changes in this release.

## 0.164.17

No changes in this release.

## 0.164.16

No changes in this release.

## 0.164.15

No changes in this release.

## 0.164.14

No changes in this release.

## 0.164.13

No changes in this release.

## 0.164.12

No changes in this release.

## 0.164.11

No changes in this release.

## 0.164.10

### Patch Changes

- 2a4d8fa: A host can replace one space's account record without rewriting the broker record every space shares. `replaceSpaceAccountAuth(store, record)` in `@cotal-ai/workspace` puts that space's account record through a `SecretStore` and writes no other key, for persisting a data signing-key rotation or rolling one back. It replaces an existing record only: it refuses when the broker record or the account record is missing, blank or outside the broker's chain, and when the replacement is another account, was issued by another operator, or holds a signing seed its claim does not trust. A record equal to the stored one is not written again, and after a write the record is read back. It is not atomic across keys, so the host must keep other writers of the space's trust records out for the call. `validateSpaceAccountAuth(broker, record, space?)` in `@cotal-ai/core` is the check it uses: the account checks of `validateSpaceAuth` for any space on a broker, where `validateSpaceAuth` accepts only the space the operator is named for.

## 0.164.9

### Patch Changes

- 3664f96: Expose the native bindings of a hosted delivery context's data-account connections. `startDeliveryService` now returns a `DeliveryServiceHandle` whose `nativeConnections()` lists the server id and client id of the endpoint, membership-rw and timer-writer connections, so a host can compare them with the account's native census. It throws while a connection is down, redialing or adopting a credential, and reports none only after a successful close. `CotalEndpoint.nativeConnections()` and `MembershipFeedHandle.nativeDataConnections()` give the same bindings for one endpoint or one feed. No credential or connection object is returned.
- a926514: `rotateDataAccountSigningKey` now keeps the account's policy. It used to re-issue the data-account claim from the stock defaults, so a rotation removed the account's connection limit, its leaf-node limit, every per-user revocation and its expiry. It now re-issues the claim as it stands with one new signing key as the whole signing-key set: subject, issuer, name, expiry, limits, revocations, imports and exports are kept, and a hibernated or retired claim stays hibernated or retired. A claim that cannot be re-issued whole refuses instead of losing something: one another operator signed, one for another account than the auth's account seed, an expired or not yet valid one, an invalid revocation map, a top-level JWT field outside the registered ones, and a scoped signing key. Callers that relied on a rotation to reset an account's limits or clear its revocations must now change the claim themselves.

## 0.164.8

No changes in this release.

## 0.164.7

### Patch Changes

- 1c18181: Keep remote Manager registrations protected while their registration executor is connected.
  
  Host reconciliation now requires complete liveness evidence that both the target's serving principal and its separate registration executor are gone before changing its credential family or reopening its gate. The executor identity comes from the target gate, including for cross-owner recovery. Abandoned registrations remain recoverable, and incomplete evidence refuses recovery.

## 0.164.6

### Patch Changes

- b86b5c5: Waking a space keeps its migration revocations, even after a long sleep. Static credentials can have no expiry, so removing an old wildcard fence could let a revoked credential connect again.

## 0.164.5

No changes in this release.

## 0.164.4

### Patch Changes

- e61e70d: `cotal channel remove --purge` removes a channel's saved entry when the chat stream is already gone. The receipt says 0 messages were purged instead of reporting the change as unconfirmed.
- e61e70d: `channel remove` reports a no-op when the channel registry bucket is already gone. It no longer says the change may have been applied.
- e61e70d: `cotal clean history` purges the streams that are still on the broker when another requested stream is already gone. A missing chat stream no longer leaves direct messages in place under `stream not found`.
- e61e70d: `cotal history --dms` warns when the direct-message stream is not on the broker and reports a partial read. Channel history is still shown. A missing stream is no longer reported as a complete history with no direct messages.
- d779cec: Move fresh Cloud sign-ins to cotal.cloud and support deliberate migration of existing account registrations with fresh approval.
  
  The old issuer must endorse the new native origin. Migration checks the same issuer, subject, audience and catalog spaces before replacing registrations. Existing service sessions and native authority records retain their saved endpoints, and upgrading alone leaves legacy registrations unchanged.

## 0.164.3

No changes in this release.

## 0.164.2

No changes in this release.

## 0.164.1

### Patch Changes

- 30c1f57: A participant whose name is blank is shown by its id. This covers `cotal watch`, `who`, `endpoints`, `channel members`, `join`, `chat`, the console, the compose target and palette, the terminal UI, the dashboard badge, the connector roster, orientation and inbox, a Hermes injected turn, the offline notice, the ambiguous-name error and the pending delivery label. A blank name used to print as nothing or as a line break. The same now holds for a pi mention, a once-task spawner, space delete, a DM recipient in chat, the Manager list, a legacy seat, the attach picker, the preserve refusal, teardown, the join receipt, the console agent and confirm lines, a spawn result, an anycast take or DM result, a pane label in the Manager's browser console, and the principals `cotal chat --plain` names for a shared display name.

## 0.164.0

### Minor Changes

- 471b464: Publish bounded tool inputs and results to permitted event readers and show them in interactive console details and dashboard Work turns.
  
  Payloads use a separate owner-scoped rail. Owners and space admins can read them by default, while another owner needs an explicit concrete event-channel grant. Cotal tool payloads are excluded. Use `--no-event-payloads` or a persona's `eventPayloads: false` to retain names and times without publishing inputs or results. The credential grant enforces withholding. The Manager cluster advances to revision 49 for the optional boolean `spawn.eventPayloads` input.
  
  Full backups retain payload frames and their owner-scoped subjects. Registry-only restores leave payloads empty. New backups use format v3, and restore continues to accept the exact v1 and v2 inventories. A space without the payload stream keeps publishing tool names and times and reports that payloads are unavailable until its broker setup is upgraded.

### Patch Changes

- f01f90a: An agent with no read channels can still be started by a client older than 0.163.0. The credential may ask whether its own delivery durable exists. The durable stays absent, and the credential still cannot fetch or ack it.
- 471b464: Agents on older hosts keep publishing tool names and times when their credentials cannot inspect the payload stream.
  
  Only a broker publish-permission refusal for the payload stream info request disables new payload publication. Other failures remain errors, and previously frozen payloads remain pending until their rail is available.
- b16460a: Readers drop a presence row whose name is only whitespace. A blank name cannot identify the participant a refusal prints.

## 0.163.5

### Patch Changes

- a1cef07: Create run admission storage with its immutable policy in one native stream CREATE. Initialization no longer needs UPDATE authority or leaves an unhardened store when that update is denied. Existing stores are verified without mutation, and only a native stream-not-found result permits creation.
- aa9d3c8: Agents launched on a second computer use a numbered name when that computer cannot continue the requested name's retained transcript.
  
  The manager and connector share the acknowledged transcript startup check. Unreadable state or retained counts refuse the launch before provisioning, and pinned names are never silently renamed. Supervisor credentials can read CHAT subject counts for this check without reading message bodies. On older hosts that deny this metadata read, the manager logs the permission gap and leaves the agent's existing startup check in charge. Delegated runtimes are unchanged.

## 0.163.4

### Patch Changes

- 9222e04: Reduce active broker resources for channel-less agents and derived membership. The membership feed is now Memory-backed with explicit privileged legacy conversion, while empty channel read ACLs omit the DLV durable and its bind grants without changing DM or File-backed lease state. Chat adapters pass the resolved read ACL, chat admission reads back only provisioned durables, and an unexpected denied bind still refuses startup.
- 7ca7580: Presence readers drop a row whose display name is empty. The inventory no longer treats that row as a live participant it cannot name.
- a8775ea: `cotal send` refuses when the stream that stores that destination is confirmed missing. A channel post checks the chat stream, a direct message the DM stream, and a role send the task stream. A direct message is still stored when only the chat stream is gone. A read that fails does not refuse.

## 0.163.3

### Patch Changes

- cc11f40: A serving endpoint can keep command dispatch across a planned credential swap. With overlapOnConnectionRenewal, the endpoint subscribes on a second connection and flushes it before reconnecting the resident connection. The daemon's machine-status serve uses this. Endpoints that do not set the option still reconnect in place.

## 0.163.2

### Patch Changes

- 5712551: Block the event plane when a fresh state root reuses a principal with retained transcript frames and no local acknowledged frontier. The launch refuses only on a space that requires events; elsewhere the seat starts and the connection status keeps the reason. OpenCode waits for the mesh join before announcing its managed session. Existing append expectations and broker permissions are preserved.
- 7c965d7: Hosts can hibernate inactive data and auth-callout accounts on a full-resolver broker, then wake them without changing account identity or authority. The stock claim helpers preserve signing keys and per-user revocations, distinguish hibernation from retirement, and reject invalid transition templates.

## 0.163.1

No changes in this release.

## 0.163.0

No changes in this release.

## 0.162.0

### Patch Changes

- 21f573f: Connected callers can use newly granted endpoint commands without a manual reconnect.
  `CotalEndpoint.invokeService` rebuilds its connection and retries once after a broker permission
  refusal marked `not-executed`, within the original deadline. Responder refusals and calls that
  may have run are not replayed.
- 74e192c: Keep private secret writes working under long Windows paths when the system long-path policy is disabled. ACL hardening now passes an absolute extended-length path to icacls while preserving its permissions and fail-closed errors.
- 55a5cc8: Keep manager requests flowing while its remote credentials renew. Bind the replacement serving connection before draining the old one, and use incarnation-scoped queues to prevent duplicate execution without widening permissions. Wait for outgoing supervisor, goal and session-ledger requests before reconnecting those duties. Bound retired serving drainage and report unfinished requests without retrying their effects. Retry serving issuance after an unchanged-authority gate touch so concurrent session mints do not cause renewal refusals.

## 0.161.1

### Patch Changes

- fa2aece: Membership-watch consumer cleanup now recognizes missing streams or consumers only from structured JetStream API errors. `membershipConsumerReleased` now checks `isJetStreamMissing` for `ConsumerNotFound` and `StreamNotFound` alongside `isPublishPermissionDenied`, instead of accepting an arbitrary `404` status code or matching `"not found"` in an error message.

## 0.161.0

No changes in this release.

## 0.160.8

### Patch Changes

- c7c509c: Browse directories on your computer when choosing where to launch an agent.
  The Manager serves a bounded directory-only listing through the same authorized control path as working-directory validation, without opening another host service.

## 0.160.7

No changes in this release.

## 0.160.6

No changes in this release.

## 0.160.5

No changes in this release.

## 0.160.4

No changes in this release.

## 0.160.3

### Patch Changes

- 0cbf6e4: Connection teardown no longer hangs when the broker closes a connection during its drain.
  Use the shared `drainAndClose` helper to end the drain wait on terminal closure or a short grace period, then close the connection.

## 0.160.2

No changes in this release.

## 0.160.1

No changes in this release.

## 0.160.0

No changes in this release.

## 0.159.1

No changes in this release.

## 0.159.0

### Minor Changes

- b6abf6c: A host can now add and retire a space account on a running broker without reloading it. `serverConfig` takes `accountResolver: { kind: "full", directory, limit, intervalMs }` to render nats-server's directory resolver, `pushAccountClaim` sends a signed account claim over a system-account connection and waits for every expected server to accept it, and `retireAccountClaim` re-signs an account so it serves nobody. The default stays the MEMORY resolver, and its rendered config is unchanged.

## 0.158.1

### Patch Changes

- 884b619: Participant managers now resume large startup registrations after the five-minute executor expires and report revocation counts.
  
  Fresh prepare authority keeps the same account, lifecycle and executor identity while the existing frozen operation preserves completed revocations and verified-holder progress. Non-expiry failures and refused host requests still stop startup, including eviction or reconciliation failures that overlap executor expiry. Prepare connections close without a drain round trip, so expiry cannot leave startup waiting for teardown.

## 0.158.0

### Minor Changes

- f7f5cc6: Remove departed Manager registrations in user-auth spaces through the governing auth service.
  
  The command verifies the account that registered the Manager and reuses the static path's broker-absence and revision guards. The embedded authority also provides a trusted space-operator door for hosted computer removal. Census hints name the command, and hosts without the operation refuse without borrowing a local signer.

## 0.157.9

No changes in this release.

## 0.157.8

No changes in this release.

## 0.157.7

No changes in this release.

## 0.157.6

### Patch Changes

- 4ad09f7: Managers restart faster over slow broker links after many credential renewals.
  Registration revokes independent credential rows in bounded concurrent batches, waits for every started write, and still requires complete revocation and verified eviction before publishing successor authority.
- ca6f40b: Update the service-registration smoke to assert the current unavailable error for an ambiguous reopen, so its native recovery and cursor-race checks run to completion.

## 0.157.5

### Patch Changes

- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.

## 0.157.4

No changes in this release.

## 0.157.3

No changes in this release.

## 0.157.2

No changes in this release.

## 0.157.1

No changes in this release.

## 0.157.0

### Patch Changes

- df601ae: Core can read the direct messages to and from named principals, and tells a refused read apart from a space with none.
  
  `CotalEndpoint.dmHistoryOf(principals)` filters on the broker and answers `{ state: "denied" }` when the credential may not read direct messages, while `dmHistory` keeps its empty list. The workspace keeps one private record per chat session the terminal app opens, the newest 20 per space and no credential, so the app can count those sessions as yours and show their direct messages after a restart. `cotal space forget` removes a space's records and counts them in its receipt as `removedChatSessions`.
- 3bd9391: A space member who may spawn agents can now list them with `cotal ps` and read them with `cotal status <agent>` on a user-auth mesh.
  
  A `spawn`-scoped `manager-caller` view carries `ps` on its one pinned Manager instance, beside `status`, `models` and `resolve-cwd`. The Manager answers it with the caller's own agents only unless the caller holds `admin`. `slots` still needs `admin`, and the standing agent `spawn` set is unchanged. A refused `ps` now names `spawn` or `admin` as the scope it needs.

## 0.156.0

### Patch Changes

- 24bf62a: Daemon service connections now identify credentials that are not yet valid by the machine's clock.
  The refusal tells you to check the machine's and space authority's clocks instead of reporting an
  unreachable space. Bearer verification still fails closed and retries preserve the saved request IDs.
- 80b1c38: Daemon disconnect and graceful shutdown cancel pending service HTTP requests instead of waiting for network timeouts.
  
  Cancellation reaches startup metadata, registration, credential and ready requests, including sign-in proof acquisition. Explicit disconnect still forgets resume intent, while shutdown preserves it.
- ccc9d7e: Daemon service connections now report locally expired credentials instead of an unreachable space or broker.
  The renewal source preserves a fixed expiry classification, and the daemon reports `LIFECYCLE_BLOCKED`
  with native code `CREDENTIAL_EXPIRED` and a clock-check remedy. A newly returned sign-in proof
  already expired by the local clock uses the same diagnosis before any space request. Expiry checks
  and request replay stay unchanged.

## 0.155.2

No changes in this release.

## 0.155.1

No changes in this release.

## 0.155.0

### Minor Changes

- fb752e3: On an authenticated mesh a sender now learns which holder took an anycast request and can cancel it while it waits. A `cotal_anycast` send names the holders online at send by name and id. Just before a holder's connector shows a role request to its agent, it records its take with the delivery daemon, and the daemon sends the sender a notice naming that holder, with a second notice if the request's ack wait ran out and another holder took it. The Claude Code, Codex, Jcode, OpenCode, Hermes and pi connectors and `cotal_inbox` take only the requests they show, so a request left for a later read can still be cancelled. When more is waiting than one pi turn holds, pi fits role requests into the turn before channel posts. `MeshAgent` gains `inboxPreview` and `takeChosen` for that, and `inboxPending` for a notice that counts held requests without showing them; pi's exported `InboxSource` requires the first two. `cotal_anycast` with `seq` reads the request's status, and with `seq` and `cancel: true` cancels it while it waits; a cancel of a taken request is refused and names the taker. The daemon keeps one CAS-fenced record per request in a new `cotal_anycast_<space>` bucket, serves takes on `cotal.<space>.take.<role>.<owner>.<actor>`, and answers the new `anycastStatus` and `anycastCancel` ops on its control service (SPEC §8.1). A take carries the task stream's creation time, and the daemon refuses one from a stream since recreated. Backups exclude the bucket and `cotal restore` recreates it empty.
  
  Two credential shapes change. An agent credential gains a take subject for its role and for each `role:<r>` token it holds, and the delivery credential gains task-stream reads and deletes, the records bucket and a DM publish as itself. Restart the delivery daemon at this version and respawn every seat that holds a role. Until then a holder on the new connector keeps role requests unshown and reports which of the two it needs. A daemon on an older credential keeps serving durable delivery and records no takes. An open mesh is unchanged and refuses status and cancel. docs/UPGRADING.md has the steps.

## 0.154.0

### Minor Changes

- 27c1356: An agent can now give a helper it spawns endpoint commands it holds itself, by listing them in the helper's persona under `endpoints`.
  
  Each entry names an endpoint and its commands, such as `{ endpoint: com.example.orders, commands: [list] }`, and may add `instanceId` to hand on the commands on one instance of the endpoint only. The field works in a persona file, in the inline persona on `cotal_spawn`, in `cotal_persona`, and in a cotal-lang inline `spawn`. On a static mesh the manager measures every command against the spawner's own issued credential and refuses, by name, any command the spawner cannot call. A workflow run's spawn is measured against what the run's starter held when the run was admitted. The helper's credential carries the commands from its first mint, and every renewal keeps them. `cotal spawn --foreground` mints them for the operator's own seat. The orientation card lists the commands a seat was handed. `cotal_describe` and `cotal_invoke` take an optional `instance`, so an agent handed a command on one instance can call that instance and no other.
  
  For third-party endpoints, an issued static agent credential carries only untargeted, unjournaled commands, and the mint refuses any other shape, because a static despawn has no step that settles accepted work keyed to the retired agent. A despawn revokes the helper's ledger rows and evicts its live connections, but a credential copied off disk before then still works until it expires, as every static credential does.
  
  A per-user auth mesh refuses a persona that names `endpoints`, an empty list included, and the refusal points to `cotal service-endpoint grant`, which is how endpoint access is granted there. A manifest launch also refuses such a persona and points to `cotal spawn --detach`. Single-label endpoints such as `manager` and the `describe` and `cancel` commands are refused.
  
  A persona file whose `endpoints` key is not a valid list now fails to load, where the key used to be ignored. The manager cluster contract moves to revision 47, which adds `endpoints` to the `spawn` persona record and to `define-persona`. `@cotal-ai/core` exports `parsePersonaEndpoints`, `lowerPersonaEndpoints`, `copyPersonaEndpoints` and the `PersonaEndpoint` type, and `LaunchOpts` gains `endpoints`, which connectors forward to the session as `COTAL_ENDPOINTS`.

### Patch Changes

- 71dbfad: Expose an optional non-secret store-failure classification in service renewal state. Report damaged daemon ready and renewal records as local-state conflicts rather than remote outages, preserving records and request IDs for deliberate recovery.
- f45357d: Show invisible characters in CLI refusals as Unicode escapes so refused names cannot look like a different name.
  The shared operator renderer now covers format and default-ignorable characters, including astral characters, in both quoted errors and report fields.

## 0.153.1

No changes in this release.

## 0.153.0

### Patch Changes

- 9bdc7f4: Failed preference and prepared-space writes now clean up their temporary files.
  Exclusive private-record writes also remove a newly created partial file on failure without
  removing a file that already belonged to another writer.

## 0.152.0

### Patch Changes

- 4bd669c: Show an open checkpoint's declared schema in workflow status views.
  Record it with the question and include it in both text and JSON output, without validating checkpoint answers against it.
- 1f4700a: Use the selected daemon home's sign-in for service registration and activation. Authority and renewal calls carry an explicit provider-session directory, so a separate daemon cannot borrow the default home's account; callers that omit the directory keep their existing behavior.

## 0.151.3

### Patch Changes

- 35ddf95: A connected chat session ends and says its inbox is gone when a manager restart removes that inbox.
  
  The endpoint warns as soon as the broker reports that DM consumer deleted, and the session closes with that reason instead of staying connected with no record. The process exits 5 when the connection close is confirmed, including when the old manager does not answer the retirement. A later send to the old name is refused rather than stored (#6017).

## 0.151.2

No changes in this release.

## 0.151.1

### Patch Changes

- f84069e: The docs site now has a TypeScript reference for every published package, generated from source. Each of these packages' entry files gains a `@module index` comment so the reference names the main import path `index` instead of leaving it blank. The published code is otherwise unchanged.

## 0.151.0

### Minor Changes

- 38f5bb2: `@cotal-ai/core` no longer exports the `terminal` extension kind (`TerminalLayout`, `Tab` and `Pane`), and `@cotal-ai/tmux` and `@cotal-ai/cmux` no longer export or register `tmuxTerminalProvider` and `cmuxTerminalProvider`, along with the layout code only those providers used. Nothing in Cotal has resolved the kind since `cotal setup` became configure-only, while the contract and both providers still named `cotal setup` as their consumer. Spawned tmux and cmux agents launch as before; the cmux pane launcher keeps its `env -i` isolation and drops the login-shell and inherited-environment modes that only layout panes used. The upgrading guide lists the imports to remove.

### Patch Changes

- c986cc1: Host permission-scoped endpoint discovery inside the auth service with explicit registry opt-in.
  
  The builtin auth-service preset accepts `--registry`; multi-space auth manifests enable it per entry. Embedders supply `registryService` through the same auth lifecycle. Signing authority stays in auth, reader and serving credentials stay separate, serving renewal uses the native issuance fence, and restart recovery retains the original instance and native gate operation. The registry is disabled by default and stops with its auth plane.
- 143a69e: A plain spawn of a Claude seat whose startup showed no development-channels prompt now says that mesh traffic does not wake the seat while idle: the spawn result carries `startupNotice`, `cotal spawn` prints a `STARTUP_NOTICE` warning, the `cotal_spawn` result ends with the notice, and `cotal ps` marks the seat `no idle wake`. A connector declares this with `idleWakeNeedsConfirmed`.
- 7350dcc: The multi-space delivery host (`cotal deliver --spaces`) is now the one process on a broker that kicks a live connection. When a space on its root retained the system-account signing seed, every lane evicts through the host's kick authority: the lane scans its own account, the host checks each connection against its own complete census of that account, mints a kick-only user that lives five minutes, kicks, and keeps no `$SYS` connection open between kicks. A lane opens no `connection-evictor` credential, so a space created before live eviction on a multi-space broker completes its eviction barrier without a system-account rotation, and no per-space process holds the broker-wide KICK. The host says which posture it runs at start. A single-space daemon is unchanged. Core exports the pieces the host uses: `KickTarget`, `kickConnection`, `accountHoldsConnection`, and a `kick` function the eviction sweep can delegate to.
- 6661f53: A user-mode spawn or persona definition now refuses a name the bearer exchange cannot serve, before anything is enrolled. The name door applies the exchange's own 64-character actor bound, and auto-numbering stops at that bound instead of appending a suffix that would cross it.

## 0.150.0

### Patch Changes

- 8e2ba65: Report a refused service subscription once, preserving the broker error as its cause and keeping independent refusals observable.

## 0.149.0

### Patch Changes

- 7068f2b: Batch workflow inventory record reads so a few hundred completed runs do not require separate reads for every record. Preserve dotted endpoint names, program validation, deleted-record handling and unreadable revocation reporting. Only list credentials gain the records Direct Get permission; single-run reads and checkpoint answers keep their existing permissions.
- 441ed3b: Skip an ordered watch rebuild's predecessor delete when the endpoint recorded the watch as its own and the connection's known publish claims exclude that request. This avoids repeated permission refusals without widening consumer-delete grants. The predecessor remains for broker inactive-threshold cleanup.
- dd76ef4: A refused spawn records a failed cleanup step the same way in the CLI and the manager, and both read a caught value through one helper.

## 0.148.2

No changes in this release.

## 0.148.1

No changes in this release.

## 0.148.0

### Patch Changes

- c8cf718: Your own Claude Code and Codex conversations can now join an open or static mesh this computer runs with `cotal up`, not only a signed-in space. A natively bound conversation's `cotal_connect` opens its identity at once with the grant a bare `cotal spawn` gets on that mesh: the default persona's channels, role and capabilities, or the part of them a selection names. Concurrent requests for the same native session are serialized so they cannot create two identities. On a static mesh the space's local signing authority issues it as a terminal seat under its own lifecycle, and disconnecting, ending the session, or the next connection after a killed plugin server retires it with its issuance and broker footprint. A call without a native session, and a static mesh whose signing authority this account does not hold, open nothing. Signed-in spaces still require a person's approval. An endpoint whose credential expires more than about 24.8 days out, such as a terminal seat's with no expiry, no longer refreshes in a 1 ms loop and fails to connect.

## 0.147.8

No changes in this release.

## 0.147.7

No changes in this release.

## 0.147.6

No changes in this release.

## 0.147.5

No changes in this release.

## 0.147.4

### Patch Changes

- 49e8694: Read retained endpoint credential families with the existing complete KV value scan instead of serial per-row requests. Keep family filtering, validation, revoked rows and registration barriers unchanged; interrupted scans refuse rather than returning partial evidence.
  
  Allow the CLI endpoint executor to acknowledge native flow control on its derived auth KV stream only, so large complete value scans do not stall. Other stream/account permissions, instance-pinned writes and credential lifetimes are unchanged.

## 0.147.3

No changes in this release.

## 0.147.2

### Patch Changes

- 30d8538: An @mention at the end of a sentence, such as `thanks @ops-lead.`, now reaches the person it names. `mentionsIn` ends each name on a letter, digit or `_`, because a chat name cannot end in `.` or `-`, so `cotal send`, `cotal chat`, the console and the dashboard no longer store the mention as `ops-lead.`. When a chat session's default name breaks the chat name rule, such as an OS login of `John Doe`, the refusal prints on its own and names `--name` and `cotal config set name`, and for a handle an older cotal recorded, signing in again. `cotal login` prints the chat name it recorded, or `none` with how to save one.

## 0.147.1

No changes in this release.

## 0.147.0

### Minor Changes

- b8b0ff4: `cotal chat` opens a session under one stable name that agents can mention, with no random suffix. Without `--name`, it takes the new `name` preference (`cotal config set name <name>`), else your handle on a user-auth space, else your OS login on an open or static space. Every chat name is 1 to 128 letters, digits, `_`, `.` or `-`, starting and ending with a letter, digit or `_`, so an `@name` reaches it. Breaking: `--name` no longer accepts a name outside that rule, such as one with a space or an `@`. `cotal login` now records a handle, the IdP's preferred user name, else its email's local part, else its name, the first that is a valid chat name, and `userStatus` returns it as `login.name`. The email is never the handle, so it does not appear in the roster. A user-auth sign-in made by an older cotal, or one whose IdP gives no valid chat name, has no handle on record, so `cotal chat` refuses with `AUTH_REQUIRED` until you sign in again or save a name. Once a `name` preference is saved, an older cotal refuses every preferences read with `defaults has an unknown key "name"` until it is upgraded or this version removes the name with `cotal config unset name`. The workspace exports `resolveChatName`, `chatNameProblem`, `nameInUse` and `nameInUseText`, and a second session under a name in use is warned with both ways to change it.

## 0.146.0

### Minor Changes

- 4536cfe: Automatic restarts now require proof that the previous seat's local work has ended.
  
  The built-in PTY runtime cannot prove detached tools have stopped, so it refuses explicit `supervise` requests before launch. Pi crash recovery and recovery of older supervised records also refuse without authoritative work closure. Ordinary launches remain supported. This is a breaking safety restriction; it does not kill surviving tools or cancel remote effects.
  
  Runtime adapters can declare `supportsWorkClosure` and provide each handle's `waitForWorkExit`. Recovery after a manager crash additionally needs a durable reference and `reapWork`. Missing, failed or timed-out proof never permits a replacement. Outstanding turns retain their existing deadline semantics rather than receiving a fabricated successful or cancelled result.
- 6cd9b65: `cotal who` and `cotal_roster` mark a shared name by the same rule a direct message uses, so a session's own row and a lone offline participant no longer carry an instance id.

## 0.145.1

No changes in this release.

## 0.145.0

### Minor Changes

- d7b0be0: Report a TCP listener that does not offer required TLS as `tls-unsupported`, rather than unreachable. Preserve the registration and show the transport mismatch in raw connection, registration and status diagnostics. Consumers of `ProbeResult` must handle the new failure reason.

## 0.144.0

No changes in this release.

## 0.143.0

### Minor Changes

- 3651b42: Refuse plaintext ws:// targets when TLS is required, both during mesh registration and when dialing existing records. Use wss:// for TLS-protected WebSocket connections. Keep ordinary plaintext loopback connections and WSS certificate and hostname verification unchanged.

## 0.142.0

### Minor Changes

- 32f93ed: Make `EndpointReply` a union on `ok`. Failed replies require an error; successful replies cannot carry one. TypeScript callers must construct the matching reply arm and narrow `ok` before using a required error. Interfaces that extended `EndpointReply` must use a type intersection instead.
  
  Keep acceptance data on local failed goal-follow results. The wire parser still rejects failed replies carrying data or missing their error. Narrowed readers no longer need fallback text for missing errors.

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- 28b2628: Runtime integration tests now use the manager's actual command schemas.
  
  Share the spawn, stop, inspect and cancel schemas from core beside the turn contracts, preserving the manager's served contract digests. Runtime stand-ins no longer accept blank spawn fields that the manager refuses. The shared schema objects are deeply frozen so importing a schema cannot change the manager's validation.

## 0.141.10

No changes in this release.

## 0.141.9

### Patch Changes

- 8d5f0d5: Describe the manager admin rows as minted into operator instruments and a credential that holds the admin capability, and name the supervisor and remote-manager credentials as the manager lease writers. The minted grants are unchanged.

## 0.141.8

### Patch Changes

- 29b229c: Export one UserAuthLaunch type for the user-mode identity carried through launch options, material and manager provisioning/resume data. Check the material reader's reconstruction against the complete declared type without changing runtime validation or serialization.

## 0.141.7

No changes in this release.

## 0.141.6

No changes in this release.

## 0.141.5

No changes in this release.

## 0.141.4

No changes in this release.

## 0.141.3

### Patch Changes

- a77ee62: Manager requests and delegated user intents now share their base-envelope validation. Accepted fields, token grammar, refusal messages and validation order are unchanged, including requests with more than one invalid field.

## 0.141.2

No changes in this release.

## 0.141.1

No changes in this release.

## 0.141.0

### Minor Changes

- bacabd0: An agent can define its helper on the spawn itself. `cotal_spawn` takes a `persona` record (the persona prompt, role, model, variant, description, channels and capabilities) next to `name`, and the helper runs from a private snapshot of it. `persona.save: true` also writes a catalog copy under that name, owned by the spawner. A cotal-lang program does the same with `spawn({ name, prompt, ... }, opts)`, and the run journal records the definition and its digest, so a resume never submits another one. `cotal_persona` takes `capabilities` and says how a saved persona is removed.
  
  A helper never gets more than its spawner holds. On a static mesh every spawn is measured against the spawner's issued evidence: each channel, the role and each capability token it does not hold is refused by name, and a spawner whose evidence does not resolve hands on nothing. Operator commands and admin agents are exempt. A workflow run's spawns are bounded by what its starter held when the run was admitted, on its host and on any other static manager its spawn reaches, which reads the run's admission. A `cotal run start --local` run's helpers get only channels within the `--admit-read` and `--admit-publish` ceiling. The static agent mint now grants task-queue rows for each `role:<r>` capability, so a spawner hands on a role it was given either way. On a participant manager the issuing host makes the agent that asked for a helper its ledger parent, taking the caller from the spawn request it observed, and a run's helper is parented to the run's starter and also bounded by the grant its admission recorded. A run revoked mid-step starts no further helper, and a persona a run saves is owned by its starter. The loopback `verify-enrollment` door a host platform asks decides the same parent and bound and answers `parent`, and a retry of the same enrollment gets the same answer.
  
  A seat started by foreground `cotal spawn`, or a bare `cotal join`, on a static mesh is now issued against its own lifecycle. Its credential has no expiry unless `--expires-in` or `--expires-at` is passed, is never renewed, and is retired when the seat leaves cleanly.
  
  Breaking: a static spawner that hands its helpers channels, capabilities or a role it does not hold is refused, an older issuing host refuses the new enrollment field, an older manager refuses a run's spawn, which now names its run, an older reader refuses an admission carrying `spawnExempt` or `delegation`, and an enrollment retry is refused when its read set is not its grant's, which is the case for a grant an older host wrote for a helper that named only a subscribe set. See UPGRADING.

## 0.140.8

### Patch Changes

- e477c34: `disarmMembershipWatch` no longer computes a `dyingEpochTimeout` term when a consumer delete fails. The term was a timeout on a reconnecting or closed connection, and the branch it fed already caught every timeout, so it read the connection state on each delete timeout and never changed the result. The catch now branches on a timeout or a closed connection alone. Behavior is unchanged.

## 0.140.7

### Patch Changes

- ee13146: Reuse built-in meta-schema validation across contract compilations while keeping caller schemas and custom meta-schema resolution isolated per closure.

## 0.140.6

### Patch Changes

- b415c78: `isContractDigest` now accepts any value and is a type guard, and it returns false for anything that is not a string. It used to test its regex against the value's string form, so a one-element array holding a digest passed, and `parseReceipt` accepted a receipt whose `argsDigest` was such an array. The cluster, service, journal and remote-manager readers now call `isContractDigest` instead of keeping their own copies of the digest regex, so every core reader applies the same `sha256:<hex>` rule.

## 0.140.5

### Patch Changes

- bcdf7b6: `assertValidName` and `spaceKey` now use the exported `isWellFormedUnicode` instead of their own copies of the lone-surrogate scan, so the check is written once. Which strings they accept and refuse, and their error messages, are unchanged.

## 0.140.4

### Patch Changes

- 293f937: `walkKvLatest` and `walkKvEntries` now end their walk only on the `null` the pinned `@nats-io/jetstream` client returns for the stream's "no message" answer (10037). They used to also catch a thrown 10037 and accept an `undefined` answer, neither of which the pinned client can produce. A future client that throws 10037 or answers `undefined` now fails the walk instead of ending it early with a partial result. No behavior changes with the current client.

## 0.140.3

No changes in this release.

## 0.140.2

No changes in this release.

## 0.140.1

No changes in this release.

## 0.140.0

### Minor Changes

- 485bbfe: `cotal history limit` now sets the limits of DMs and of the delivery daemon's inbox and stored copies as well as channel posts, and takes `none` for any age or count. `--inbox-max-age` and `--inbox-per-agent` set the inbox and stored copies together, and `--dm-max-age` and `--dm-per-sender` set DMs. A new space keeps 1000 stored copies per agent and every DM, as before, and `cotal up` and connecting never change a limit. A lower limit shows what it deletes for each agent or DM pair and asks first. With no limit flags the command prints the four streams' limits and changes nothing. Its `--json` result now lists one entry per stream under `result.streams`. Restore brings back the recorded limits of all four streams.
  
  The delivery daemon stamps each stored copy with the count it was stored under in a `Cotal-Delivery-Limit` header, and the stored-copies notice compares against that count. A copy without the header counts as 1000.
  
  In `@cotal-ai/core`, the chat-only limit API is replaced by one that takes the stream. `ChatHistoryLimit` becomes `HistoryLimit`, whose `perSender` is now `perSubject`; `setChatHistoryLimit`, `describeChatHistory`, `chatHistoryLimitProblem`, `chatHistoryLimitOf` and `chatHistoryRestoreStaging` become `setHistoryLimit`, `describeHistoryLimit`, `historyLimitProblem`, `historyLimitOf` and `historyLimitRestoreStaging`; and `ChatHistoryChange`, `ChatHistoryUpdateUnknown` and `ChatHistoryChanged` become `HistoryLimitChange`, `HistoryLimitUpdateUnknown` and `HistoryLimitChanged`. `isAcceptedChatHistory`, `CHAT_HISTORY_MIN_AGE_MS` and `CHAT_HISTORY_MAX_AGE_MS` are removed; `historyLimitMinAgeMs` and `HISTORY_MAX_AGE_MS` give the bounds, and `historyAgeProblem` checks an age on its own, where 0 is an age below the floor. The `stored-copies-full` event now carries the stamped `limit`.

### Patch Changes

- 4da6cf5: The manager now calls core's `managedRetirementOpId` directly at its eight retirement sites. The private `retireOpId` alias, whose whole body called that function, is gone along with its second copy of the contract. The doc on `managedRetirementOpId` now also says the id is 26 hex characters, so it is itself a lifecycle token. No behavior changes.

## 0.139.1

### Patch Changes

- 644f6eb: Describe the spawn capability's service commands as untargeted manager endpoint additions, including goal outcome reads, instead of referring to a deleted control tier. Capability sets and granted authority are unchanged.

## 0.139.0

### Minor Changes

- c3d4af4: The `cotal web` dashboard tells agents apart and shows what each one is doing. Every avatar carries a badge with the first letter of the agent's name, plus its number (`reviewer_2` reads R2), on a colour chosen from the name, so two agents on one harness differ even in greyscale. Each agent has a page at `#/agent/<id>`, reached from the Agent tab's peek and its Open <name>'s page button, or the View work action on any live message from that agent. The page's Work tab shows the agent's text, its tool names and times, where each turn starts and ends, and its own posts. It shows no tool inputs, results or reasoning, because the event plane does not carry them. The server reads one agent's events only while a browser has its page or its peek open: the newest 200 first, then 200 more per Load earlier up to 2,000, and it forwards live frames only to the browsers watching that agent. Live and history frames are both checked by their subject's sender: history is read from the agent's own subject, and a live frame whose subject names another sender is dropped. The check is only as strong as the mesh's publish permissions. On a mesh with auth only the agent holds the grant to publish on its own subject; on an open mesh any raw NATS client can publish there, so Work can show frames the agent did not publish. A feed that falls more than 1 MiB behind on live events is closed so the browser reconnects. The state a feed opens with is sent whatever its size, and while it is still unsent on a slow link it does not count toward that limit. In `@cotal-ai/core`, `channelHistory` takes a `publisher` option that reads a channel's history from one principal's subject only. The agent card gains `meta["ai.cotal.events"]`, `on` when the agent arms its event plane and `off` when it does not, so the page can tell an agent that publishes no events from one that has not started a turn. The dashboard also keeps the newest 500 direct messages, lists the ten most recent conversations in the sidebar, refuses a history `limit` above 2,000, and shows a working agent as `Working` with no "progress unknown" suffix.

## 0.138.2

No changes in this release.

## 0.138.1

No changes in this release.

## 0.138.0

### Minor Changes

- 534382c: Make the coordination tools say what to do next. The results of `cotal_send`, `cotal_dm` and `cotal_spawn` now say where the post, message or seat went and the next move. A post says the agents on the channel see it, and a post to a new name says so and names close matches. A DM says other agents can't read it and points anything others could use at the task's channel. A started seat names its `join` channels, or says it starts only on the channels its persona lists. The descriptions of `cotal_send`, `cotal_dm`, `cotal_anycast`, `cotal_spawn`, `cotal_persona`, `cotal_despawn`, `cotal_join`, `cotal_leave`, `cotal_channels`, `cotal_channel_info` and `cotal_run` say what each tool is for, when a neighbouring tool fits better, and give one example, and the briefing's channel guidance agrees with them. The briefing and `cotal_dm` both say to post a status meant for one peer on the shared channel with a mention, and to keep DMs for what that peer alone needs. The briefing and `cotal_send` say a post on a live channel misses an agent that is disconnected or busy, unless it mentions that agent and the agent may read the channel, and the briefing and `cotal_spawn` say `once` works on Claude Code, jcode, OpenCode and pi helpers. A persona that would not load is refused as `Couldn't define <name>: it would not load: <reason>`. `MeshAgent.describeSendChannel` returns `{ known, hints }` instead of a sentence.

### Patch Changes

- 85f288b: Show reported conditions and status, activity and work ages in the dashboard's roster, waiting cards and agent details, including graph details. Use core's canonical age functions through its new browser-safe presence-ages subpath, so a 90-second heartbeat displays as 1m rather than rounding to 2m. Wrap the fact lines instead of hiding them behind ellipses.

## 0.137.0

No changes in this release.

## 0.136.8

No changes in this release.

## 0.136.7

No changes in this release.

## 0.136.6

No changes in this release.

## 0.136.5

### Patch Changes

- e8003ed: Seats see the channel registry again. Since seats stopped watching presence, they had also stopped
  watching the channel registry: `cotal_channels` and `cotal_channel_info` showed no registered
  channel and no description, the boot briefing carried no channel notes, and a join treated every
  channel as durable. A seat now reads the registry on demand with `CotalEndpoint.readChannels()`, a
  batched Direct Get that binds no consumer: once at connect, and again before it lists channels,
  looks one up, joins or leaves.

## 0.136.4

No changes in this release.

## 0.136.3

No changes in this release.

## 0.136.2

No changes in this release.

## 0.136.1

No changes in this release.

## 0.136.0

### Minor Changes

- f5251ae: An OpenCode agent name now has one launcher at a time. Two launches that overlapped both passed the server-record check, which runs before the version probe and the spawn, so both started a server on the agent's SQLite database. The launcher now first claims the name with core's advisory lock, `launch.lock` in the agent's directory, and holds it until it exits. A second launch is refused as already running, and a claim left by a launcher that died is reclaimed. `@cotal-ai/core` exports the lock as `@cotal-ai/core/advisory-lock`, so the bundled launcher can use it without the barrel.

## 0.135.21

### Patch Changes

- a259571: `acquireLock` now honors its `waitMs` while another live process is reclaiming a stale lock, as `acquireLockAsync` already did. Before, the synchronous acquirer retried the reclaim with no deadline check. A zero-wait acquisition then blocked its event loop until the reclaimer finished, and never returned when the reclaimer was its own process.

## 0.135.20

No changes in this release.

## 0.135.19

No changes in this release.

## 0.135.18

No changes in this release.

## 0.135.17

No changes in this release.

## 0.135.16

No changes in this release.

## 0.135.15

No changes in this release.

## 0.135.14

No changes in this release.

## 0.135.13

No changes in this release.

## 0.135.12

No changes in this release.

## 0.135.11

No changes in this release.

## 0.135.10

### Patch Changes

- 985dbc5: A broker refusal of an endpoint call no longer tells a caller that was just granted that it holds no grant. The broker fixes a connection's permissions when it authenticates, so a grant made while the caller is connected reaches only its next connection. Every refusal (describe, call, cast and liveness probe) now says either no grant covers the call, or it was granted after the connection authenticated and the caller should reconnect and retry. `cotal service-endpoint grant` also says that a connection the grantee opened before the grant must reconnect before it can use the new commands.

## 0.135.9

No changes in this release.

## 0.135.8

### Patch Changes

- 0c09e47: Keep each endpoint's presence heartbeat on its own phase. Repeating timers that Node re-arms in one pass stay bunched after a loop stall, so one process holding many endpoints put every heartbeat into the same tick. The heartbeat now re-arms from its own start instant, so stalls no longer bunch heartbeats and the interval and TTL are unchanged.

## 0.135.7

### Patch Changes

- bb263b1: Preserve effect outcomes when converting native endpoint replies and envelope errors to ControlReply.

## 0.135.6

### Patch Changes

- 65311dd: Derive a creds file's identity with Node's Ed25519 instead of the nkeys library's JavaScript curve. `identityFromCreds` runs on every endpoint construction and took about 8 ms per call; it now takes about 0.2 ms, which a process constructing thousands of endpoints paid per endpoint.

## 0.135.5

No changes in this release.

## 0.135.4

No changes in this release.

## 0.135.3

No changes in this release.

## 0.135.2

No changes in this release.

## 0.135.1

No changes in this release.

## 0.135.0

### Minor Changes

- a35249d: An agent can follow a channel family such as `team.>` and still get the posts it missed while away. The family holds a durable membership of its own, keyed with its final `>` stored as `=`, and each channel under it keeps its own delivery class, so the agent gets stored copies of posts on the durable channels and live delivery on the rest. It gets one copy of each post even when it also joined the channel by name. A family in an agent file's `subscribe` gets its membership at startup. The root `>` and patterns with `*` stay live only.
  
  `cotal_join` refuses a name that is no channel name, checks a pattern against the read ACL by containment, and says whether a join keeps stored copies. `cotal_channels` lists a followed family with the state of its stored copies. When an agent's 1000 stored copies were full, its next `cotal_inbox` reply says earlier posts may have been dropped and points to `cotal history <channel>`.
  
  An agent definition whose `subscribe` names a pattern that no single `allowSubscribe` entry contains, such as `perm.>` under `perm.*`, is now refused when it is loaded, as `cotal_join` already refused it. `cotal_persona` writes nothing the manager could not load back, which also refuses a `subscribe` channel outside `allowSubscribe`. `cotal_channels` no longer warns of a backstop on a channel read only through a pattern with `*`, shows a nested family as covered by the family above it, and shows a family the broker stopped the agent reading as no longer followed while its stored copies close. `cotal_channel_info` refuses a name that is no channel name.
  
  `cotal channel members`, the console topology and the web graph show a family follower as a durable member of the durable channels under the family, and the removal checks in `cotal down` and `cotal team` count it on every channel under it. The graph draws those links once it has read each channel's delivery class. The manager purges a retired agent's family row.
- 21f937e: Channel history has no age limit by default again. A space keeps a channel post until its sender has posted 1000 newer ones on that channel, as it did up to 0.133.13, and an age applies only when an operator sets one with `cotal history limit`.
  
  An upgrade no longer moves or deletes posts. 0.134.0 moved every existing space to a 30-day limit at its first `cotal up`, which deleted every channel post older than 30 days. That move is gone: `cotal up` changes no space's limit, and a space that 0.134.0 already moved keeps its 30-day limit until an operator changes it. `cotal up`, `team boot` and `setup --start` no longer report `CHAT_HISTORY_MIGRATED`. `@cotal-ai/core` no longer exports `LEGACY_CHAT_HISTORY`, `isLegacyChatHistory` or `reconcileChatHistory`, and `setupSpaceStreams` returns nothing; it still refuses a chat stream whose settings other than the limit are not canonical.
- 1d8d6c5: `liveKvEntries` and `liveKvValues` now declare separate `(kv, options?)` and `(kv, filter, options?)` overloads (and the matching `decode` pair on `liveKvValues`), and refuse a call that passes options in the filter slot followed by a second options argument instead of dropping the trailing options. This is a breaking call-shape restriction: combine the signal and callbacks into one options object.
- e7fbeb8: `cotal_spawn` takes `once: true` with a `prompt` to start a helper for one task. The manager relays the prompt to the helper as its only turn and stops the helper when that turn ends or when the deadline passes. The deadline is one hour unless `deadline` sets another, and `-1` sets none. A spawn that succeeds names the task's goal in its result, and `goal-result` reads how it ended. A task that ends without the helper ending its turn may have run in part or in full, and nothing runs it again. A once spawn needs no `run` capability.
  
  The manager's `spawn` command takes `once: { deadlineMs }`, and the manager contract revision is 44. The task is served only after the spawn's succeeded terminal is written, so a manager that restarts before then cancels the task as never served. A seat hands a once task to its harness at most once. When it cannot confirm the harness took the task, it reports that with the new self-mode `turn-unconfirmed` command, which fails the task with `delivery-unconfirmed` and stops the seat. A manager that inherits a once seat it cannot hold ends the task without serving it, says so in the outcome, and answers that seat's every `turn-pending` with `stop` while its debt stays recorded.
  
  A connector declares `supportsTurnRelay` to take a once task: Jcode, OpenCode, pi and Claude Code do. A connector whose seat needs a confirmed startup declares `onceNeedsConfirmed`, and the manager serves its task only when the runtime reports the startup watch ended `confirmed`. Claude Code needs it: a once launch waits for Claude's development-channels prompt and then its `confirmNotice`, the line saying `server:cotal` messages reach the session. A runtime declares `reportsStartupOutcome` and its handles report `startupOutcome()`; the built-in pty runtime, tmux, cmux, herdr and orca do. A connector may declare `turnFrameLimit`, and a once prompt whose task does not fit it is refused at admission. A once exit registered with `registerOnceExit` may answer false to decline, and the seat then keeps reporting instead of exiting. A connector whose seat launches processes outside its own implements `retireAfterExit`, and the manager keeps the task's debt until that hook proves them gone. Jcode records each native launch of a once seat under the seat's uid for that proof, and a Jcode once seat always starts a fresh session, never one an earlier seat of the same name left in its home.

### Patch Changes

- 67e439b: `registerServiceInstance` distinguishes a reopen that lost its compare-and-set from one whose outcome is unknown. Both its Phase-4 and abort refusals tell the caller to re-read the gate rather than asserting it stayed frozen when the write may have committed. Both remain `unavailable`, and the abort refusal retains its original cause.
- e56dc31: Freeze lazy service contract tables and their input/output pairs so callers cannot replace a command's validators. This also makes the exported registry contract table immutable. Commands still compile only on first access.
- a1e7bc6: Release each completed batched KV read's native reply subscription immediately through the native callback API, instead of retaining it until its five-second timeout. Paging, empty reads, tombstones and permission refusals remain unchanged.
- b1462d3: Settle pending named-reply control, delivery and delivery-admin requests when their connection closes instead of leaving their promises pending after the reply subscription disappears. Interrupted liveness probes return unknown. Keep native reply subjects, timeout and no-responder handling, and do not replay requests on a replacement connection.

## 0.134.0

### Minor Changes

- 4ee7ede: A space's channel history now has a limit you can set. The chat stream keeps a post for 30 days, or until its sender has posted 1000 newer ones on that channel, whichever comes first, and `cotal history limit --max-age <age> --per-sender <n>` changes it for the whole space. A lower limit deletes the posts it no longer keeps, and in a terminal it asks first.
  
  The first `cotal up` that starts an existing space's broker moves a chat stream still on the old settings (no age limit, 1000 per sender) to the new default, which deletes every channel post older than 30 days. The move runs after every other setup check, so a start that a check refuses deletes nothing, and a start that fails after the move says in its error that the limit moved. `cotal setup --start` reports the move in its own receipt the same way. To keep posts longer, run `cotal history limit` against the running broker before it restarts; UPGRADING.md has the steps. INBOX and DLV keep their own bound of 1000 entries per subject.
  
  `cotal history` shows the age limit and the time of the oldest post the stream still holds, and says a sender at the per-sender limit may have lost older posts there. Focus recall reports a window the stream's oldest post has passed as possibly incomplete, and its warning now also names a channel recall could not read as one possible reason. Backup restore holds the chat stream at no age through its checks, then sets the age the backup recorded.
  
  Durable join catch-up no longer judges retention. Its per-sender check is removed because the loss it reported cannot be proven: the stream does not record which channel a removed post belonged to, so the check could refuse a join that lost nothing. Catch-up now copies the posts the stream still holds, and a post the history limit removed first is outside the durable guarantee (SPEC §4). The delivery daemon never reached that check before this release, because its read of the channel's oldest post failed.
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

- 4272b2e: Align the reconnect smoke with permission-aware read-only watch cleanup. Assert stop, reconnect and unbinding without ungranted consumer DELETE attempts; runtime behavior and grants are unchanged.

## 0.133.13

No changes in this release.

## 0.133.12

### Patch Changes

- 13499c0: Rewrite the Messaging concepts as direct MDX and move detailed endpoint and daemon contracts into focused references. Preserve complete Markdown in offline documentation and update source links and documentation checks for the renamed pages.

## 0.133.11

No changes in this release.

## 0.133.10

No changes in this release.

## 0.133.9

### Patch Changes

- 2c9a28d: `cotal up` on a running mesh re-creates the memory-backed presence bucket when a broker restart has lost it, and says so, instead of refusing with `stream not found`. A missing file-backed bucket still refuses.

## 0.133.8

No changes in this release.

## 0.133.7

### Patch Changes

- dd729aa: Pin ajv's `validateSchema` and `meta` in the contract schema profile, so a malformed keyword value such as `{"type": 5}` keeps refusing as `contract-invalid` even if ajv's defaults change.
- 55a7597: Rename the private envelope-conflict check in the lifecycle saga and the admission mediator so it no longer shadows core's exported `isCasLoss`. No behaviour change.

## 0.133.6

No changes in this release.

## 0.133.5

### Patch Changes

- 9dd94c6: An endpoint reply refused after its handler returned now states `outcome: "executed"` (SPEC 13.3): an output that fails its schema, and the replacement for a successful reply that does not serialize or that the broker refuses to publish. These replies used to omit the outcome, so callers read a command that had run as `unknown`.

## 0.133.4

### Patch Changes

- 4b483de: Every receive path in the endpoint checks the SPEC §5 sender rule through one predicate: the payload is an object whose `from.id` is the subject's sender, and the subject's owner is a real principal. The paths used to spell it inline in three ways. Behavior is unchanged.

## 0.133.3

No changes in this release.

## 0.133.2

### Patch Changes

- 3f005b8: `clearChannel` no longer reports success when its channel-registry step is refused or fails. Only a missing registry bucket is still a no-op. Any other failure throws `ChannelRegistryRemovalFailed`, which carries the purge count, because the chat purge has already happened. Before, a credential that could purge history but not touch the registry (for example `purger`) resolved with `removed: false` while the channel stayed listed. The web dashboard and console now show that error instead of a successful delete. `cotal channel remove --purge` still reports the partial outcome with the purge count.

## 0.133.1

### Patch Changes

- ee1b7d4: `newAmendmentId` no longer slices its id to 43 characters. 32 random bytes always encode to exactly 43 base64url characters, so the slice never removed anything, and it read as a truncation the id depended on. The doc comment and SPEC now say the length outright. Ids are unchanged.
- a8f140c: `spaceBackupInventory` now checks that its backed-up and excluded lists classify exactly `spaceDeletionStreams`, the set `deleteSpace` removes and the teardown grant names, and throws when they differ. The backup inventory and the deletion set were two hand-kept lists, and nothing compared them. They agree today, so no inventory changes.

## 0.133.0

No changes in this release.

## 0.132.7

### Patch Changes

- ad4a37e: `CotalEndpoint.tap` now checks messaging frames the way history and live delivery already do. A chat, DM or anycast frame whose payload sender is not the sender in its subject is dropped. A frame that passes carries the channel, recipient or role named by its subject, not the one in its payload.
  
  Before this, the console's live feed (`cotal console`, `cotal watch`) and `cotal history --follow` could show a frame under a sender, channel, recipient or role it was never published as, and the dashboard's live feed was handed the payload's recipient and role. Frames outside the messaging planes reach the tap handler unchanged.

## 0.132.6

No changes in this release.

## 0.132.5

No changes in this release.

## 0.132.4

No changes in this release.

## 0.132.3

### Patch Changes

- 35eb67a: Use one persona catalog reader for core and the CLI. Preserve strict CLI directory errors and share its encoding, non-regular-file and symbolic-link metadata. Core's existing forgiving listing remains empty for unreadable catalogs, including directories that cannot be searched; manager replies retain their ownership filtering.

## 0.132.2

### Patch Changes

- ebabb1e: Share remote-manager serve-principal serialization through the existing owner/actor token validator. Auth checks derive principals with the new remoteManagerServePrincipal helper; registration and retirement APIs preserve their supplied serve actor and serialize it with principalKey.

## 0.132.1

No changes in this release.

## 0.132.0

No changes in this release.

## 0.131.6

No changes in this release.

## 0.131.5

### Patch Changes

- e78de30: Use native memory-backed state for temporary KV scan consumers while preserving backing record storage, fresh reads and completeness checks.

## 0.131.4

No changes in this release.

## 0.131.3

No changes in this release.

## 0.131.2

No changes in this release.

## 0.131.1

No changes in this release.

## 0.131.0

### Patch Changes

- f7c2c28: Use native Ed25519 nonce signing for Node endpoint and standalone connections. Read rotating credentials on every authentication attempt and clear the temporary signer after use.

## 0.130.2

No changes in this release.

## 0.130.1

No changes in this release.

## 0.130.0

### Minor Changes

- 025d175: Build trusted auth request-observation filters through the same core request head as actual endpoint requests. Existing observed commands, routes and rails are unchanged. The focused source census ignores comment prose while still rejecting literal rail construction outside core.
- 27250e3: Validate presence updates before changing endpoint state or publishing reader-invalid fields. Export `assertPresenceRow` alongside the existing reader predicate, using one shared shape check and field-named TypeErrors without coercion.

## 0.129.9

### Patch Changes

- 1a59b0a: Discard native stored-message provenance at ephemeral endpoint ingress before parsing, authorization, dispatch or replies. Direct requests retain their existing headers and admission checks; read grants are unchanged.

## 0.129.8

No changes in this release.

## 0.129.7

No changes in this release.

## 0.129.6

No changes in this release.

## 0.129.5

No changes in this release.

## 0.129.4

No changes in this release.

## 0.129.3

### Patch Changes

- c6ddccc: Avoid eager native request-origin stack capture on endpoint connections. Request failures retain their error classes and causes, with less caller-origin stack context.
- 565f465: Avoid known-ungranted watch cleanup deletes while preserving local stop, reconnect rearm and already-permitted immediate reclamation.

## 0.129.2

No changes in this release.

## 0.129.1

No changes in this release.

## 0.129.0

No changes in this release.

## 0.128.7

No changes in this release.

## 0.128.6

No changes in this release.

## 0.128.5

### Patch Changes

- 1c86343: Preserve the pre-submission compatibility refusal when a followed action's service does not advertise goal-result. Narrowed discovery keeps the action required and lets the existing follow preflight report the upgrade notice and not-executed outcome without publishing a mutation.

## 0.128.4

### Patch Changes

- 4bfbede: Derive fresh user identity public keys with the existing native NKey signer while preserving stock NATS seed generation and encoding.

## 0.128.3

No changes in this release.

## 0.128.2

No changes in this release.

## 0.128.1

### Patch Changes

- 20a5c96: Use the existing native NKey signer during space account creation to avoid repeated JavaScript key derivation. NATS key generation, key encoding, JWT claims and account permissions are unchanged.
- 985519f: Verify broker/account bindings with the existing native NKey and JWT helpers to reduce setup CPU. Signature verification and the required match to the broker operator remain enforced.

## 0.128.0

No changes in this release.

## 0.127.5

No changes in this release.

## 0.127.4

No changes in this release.

## 0.127.3

### Patch Changes

- 5ad71cb: Remove the 64 MiB reservation from each space's membership store, bound values per agent, reconcile legacy stores, and drop the CLI file-store floor.

## 0.127.2

No changes in this release.

## 0.127.1

### Patch Changes

- beade82: When a manager's contract does not declare a field the CLI sends, the version-skew refusal now gives
  the version that manager reports in its `status` and says which side is older. For an older manager
  it names `cotal update --self` on the manager's host and then `cotal manager restart`, or a CLI at the
  manager's version. For an older CLI it names `cotal update --self`. An unpinned refusal also names the
  manager whose contract refused the field, and a managed spawn's next step no longer says to fix what
  the manager reported, because the manager never received the request. Core's undeclared-argument
  marker now carries the instance the refused request was bound to.

## 0.127.0

### Minor Changes

- 53fbd95: Allow an authorized personal native conversation to bind itself with `participant()` and receive hosted workflow turns through a finite exact-lifecycle lease without gaining manager seat custody.

## 0.126.3

No changes in this release.

## 0.126.2

No changes in this release.

## 0.126.1

No changes in this release.

## 0.126.0

No changes in this release.

## 0.125.0

### Minor Changes

- b2413e2: Add the typed `remove-persona` Manager command and grant it with existing persona authority, including removal of invalid legacy names.

## 0.124.3

No changes in this release.

## 0.124.2

No changes in this release.

## 0.124.1

No changes in this release.

## 0.124.0

No changes in this release.

## 0.123.0

No changes in this release.

## 0.122.0

### Minor Changes

- b318ddd: `cotal manager start` and `restart` on a user-auth space now confirm the cached sign-in with its IdP before they save or launch anything. A sign-in the IdP rejects because it expired or was revoked is refused `AUTH_REQUIRED` (exit 2) with `cotal login --idp <base>` as the next step, as no sign-in is. Before, a participant's start launched the manager, which failed `OPERATION_FAILED`, and a hosting folder's start left the manager running behind an `OPERATION_UNKNOWN`. A space registered from another host now gets the signed-out refusal too. Any other failure of the check, such as an IdP that does not answer, is left to the start as before.
  
  Breaking for custom auth providers: `AuthProvider` gains `confirmLogin`, which the stock provider implements with one IdP proof and no mint. `manager start` and `restart` on a user-auth space refuse `UNSUPPORTED` when the installed provider does not implement it.

## 0.121.7

### Patch Changes

- 05ecb0d: `@cotal-ai/core` exports `buildClusterDocument(urn, revision, rows)` and `buildClusterArtifacts(document)` beside `ClusterDocument`. `authClusterDocument`, `authClusterArtifacts`, `managerClusterDocument` and `managerClusterArtifacts` call these builders instead of carrying duplicate row-to-document mappings, inline `ClusterDocument` return types and single-document closure artifact wrappers. Every produced cluster document, root digest, manifest and closure digest is unchanged.
- 912de5d: Clarify the endpoint-serve and sibling credential ledger-row comments in `@cotal-ai/core` and `@cotal-ai/manager`: the epoch-pinned serve grant distinguishes a re-registered successor incarnation from its revoked predecessor while a same-second serve re-mint at one epoch idempotently re-stages the active row, and the random `issuance:` tag on `goal-writer` and `session-ledger` gives each sibling issuance distinct bytes even within the same Unix second.

## 0.121.6

No changes in this release.

## 0.121.5

No changes in this release.

## 0.121.4

No changes in this release.

## 0.121.3

### Patch Changes

- fe38cbd: `@cotal-ai/core` now exports `launcherSource` (and `LauncherPayload`) to build the private Node launcher script that `@cotal-ai/orca` and `@cotal-ai/herdr` write through `writeSecretFile`, parameterized by the diagnostic label and launch payload, while each runtime keeps its own temporary-directory prefix and backend transport.
- 479895c: Keep the native error name in connection-close diagnostics and failed reconnect replies when the transport provides an empty message.
- baf9576: Remove the dead chat join-watermark branch from `CotalEndpoint.pump` along with `dropWatermark` and the `joinSeq` map that remained after the per-instance chat durable was removed, while keeping `armJoin` returning the per-channel CHAT stream frontiers for `backfillArmed`.
- 6990d29: Fix teardown of additive ledgers from the retired `spawn -f`. `down -f` now reports the actual membership read failure, and static teardown credentials carry the batched membership snapshot read they need. Channels remain retained when membership is uncertain.
  
  On user-auth meshes, teardown uses the signed-in deploying owner's authority rather than a synthetic static identity whose filtered roster could hide a running agent. Membership reads and channel deletion use the existing admin and channel-writer views. An older auth issuer still requires an upgrade before it can issue the snapshot read grant.
- a77ac87: Detect silently lost seat and CLI connections sooner with native NATS heartbeats every ten seconds. Keep explicit heartbeat overrides and reconnect behavior unchanged.

## 0.121.2

### Patch Changes

- af4b631: Report the recorded connection failure when sends or DMs cannot bind, including a
  refused first presence write. Inbox replies now identify a connection that is not
  ready while continuing to return locally buffered messages.
  
  A timed-out presence update reports that its outcome is unknown and may have landed.
- 3d07896: Report the concrete publish subject and unknown storage outcome when a channel send or direct message times out. A missing publish acknowledgement does not prove that the broker rejected the message.
- 1446ee9: Report a remote signed-in user's current read, post, direct-message and capability grant in `cotal whoami`. The stock issuer returns the authoritative grant beside each fresh bearer, while unavailable, refused and older issuers remain unknown instead of being inferred from the token or a successful exchange.
- f450bfe: Keep static managed seats' self-stop, persona and spawn calls bound to their launching manager without changing their class-only credential grants.
- ee93749: `assertValidKind` validates endpoint kinds (`"agent"` or `"endpoint"`). `CotalEndpoint`, `configFromEnv`, `loadAgentFile`, and `saveAgentFile` share it, so `COTAL_KIND` and `card.kind` refuse any other value instead of passing an unvalidated string through to the card.

## 0.121.1

No changes in this release.

## 0.121.0

### Minor Changes

- 5d01ea1: Add native nats-server file logging and rotation settings, persist them across controller stack restarts, and keep broker log and startup diagnostics files private.

## 0.120.2

No changes in this release.

## 0.120.1

No changes in this release.

## 0.120.0

No changes in this release.

## 0.119.5

### Patch Changes

- 8f7d6dd: An unpinned endpoint invoke now reaches a service whose caller grant names only its instance. When the broker refuses the publish on the class queue, nothing ran, so the call goes once more to the rail of the instance that answered its describe. A granted agent's `cotal_invoke` and an unpinned `cotal invoke` therefore work without naming the instance; a credential that holds neither rail is refused as before.

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.

## 0.119.3

### Patch Changes

- 8866e1e: Endpoint calls now resolve only the command contracts they need instead of fetching the endpoint's complete visible surface. Manager operations that used to read 124 contract-store artifacts for a 40-command surface now read six artifacts for one command, while `describe` still resolves every visible command.

## 0.119.2

No changes in this release.

## 0.119.1

### Patch Changes

- 9f32677: Clarify that a timed-out channel publish has an unknown outcome and that a disconnected send or yield refused before submission was not sent. Keep the Jcode user-auth tool catalog aligned with the host's capability gates without exposing credentials.
- 3431be6: `cotal up --max-payload <bytes>` sets the broker's own message size limit, a positive integer up to 67108864. `up` renders it as `max_payload: <bytes>` in the broker config and records it in `.cotal/broker-policy.json`, which `readBrokerPolicy` reads back, so a later `cotal up` on the root renders it again without the flag, after `cotal down` or a preserved resume included. A running broker refuses a different value, and `--open`, `-f` and `--restore` refuse the flag. Service endpoint caller grants need at least 2098176 bytes, so a smaller value beside `--service-endpoints` refuses before anything starts. `SERVICE_CALLER_PAYLOAD_FLOOR` and `SERVICE_CALLER_PAYLOAD_OVERHEAD` now come from `@cotal-ai/core`, so the flag's validation and the auth host's assertion read one number. Before, `serverConfig` took a `maxPayload` that no `up` ever passed and no record kept, so a limit written into `server.conf` by hand was lost the next time `up` wrote the file.
  
  Caller issuance now survives a broker configuration reload. A reload keeps the same incarnation serving and moves VARZ `config_digest`, and issuance was bound to the digest the bootstrap observed, so every reload refused every later caller issuance until the auth plane was reopened. On a multi-tenant broker that is every tenant sign-up. The verifier now treats a moved digest as a trigger to re-measure: when the fresh observation proves the same broker incarnation and auth store, and proves the standalone topology, the payload floor, the control line, the system account and an uncapped auth stream again, it re-asserts the payload record under the held plane claim by CAS on the exact prior row and continues. A reload that breaks any of those still refuses, a `max_payload` below the floor included, a restart is a new incarnation and still refuses, and a withdrawn record is never overwritten.

## 0.119.0

No changes in this release.

## 0.118.3

No changes in this release.

## 0.118.2

No changes in this release.

## 0.118.1

No changes in this release.

## 0.118.0

No changes in this release.

## 0.117.1

No changes in this release.

## 0.117.0

### Minor Changes

- c93dded: A conversation selection may now name channel patterns. `team.*` and `team.>` in a requested or approved selection grant every channel they match, including channels created after the approval, and the issued grant carries the pattern as it is.
  
  Before this, `checkConversationSelection` refused any non-concrete channel. A hosted approval page that let a person grant `team.>` produced an approval every stock client then rejected, so the connection failed after the person had approved it. The grammar check is unchanged: a malformed pattern such as `team.>.x` is still refused, as are more than 32 channels. Whether the person may grant a pattern is still decided by the authority, against that person's own row.

## 0.116.5

No changes in this release.

## 0.116.4

No changes in this release.

## 0.116.3

### Patch Changes

- 1819877: Retain a published spawn request's goal id when the caller deadline ends before acceptance is observed. Report the submission as unknown with same-caller goal-result readback instead of a plain failed spawn, without resubmitting or changing persona numbering.

## 0.116.2

No changes in this release.

## 0.116.1

### Patch Changes

- 31cb8e5: Every place that decides whether a write lost its expected-last-sequence CAS now calls `isCasLoss`, which reads the JetStream error code (10071 or 10164) and never the message text. The `deprovisionAgent` purge path used to accept 10071 or any message containing "10071" or "wrong last sequence", and missed 10164. The auth session ledger kept its own copy that read an `api_error` field the JetStream client does not set, so it only worked through a message match. The create-only publishes for goal binds, work items, checkpoint settle facts, receipts and contract artifacts spelled the code pair inline.
- c6be6dd: An anycast delivery now reaches `message` listeners with `toService` set to the role in its `svc` subject, and with any payload `to` or `channel` removed, as channel and DM deliveries already were. The payload's routing fields used to pass through unchecked, so a peer could publish to one role while the receiver saw another role, a DM addressed to it, or a channel post, for example in `cotal join` output and connector inbox frames.
- 331ea96: Delete the presence and channel-registry watch consumers when an endpoint stops, when a silent presence watch is rebound, and when a manual reconnect retires a live connection, including a watch whose bind was still in flight at that moment. They used to stay on the broker for five minutes, so repeated starts and stops or a silent bucket piled up idle consumers on both KV streams.
- b695d8a: A timer writer's `stop()` no longer waits out the 5 second poll window when it lands while the pump is still issuing a fetch or between two batches. The pump closes that fetch as soon as it is issued, so the delivery daemon no longer spends that window stopping a writer it has just started.

## 0.116.0

### Patch Changes

- 3c60b76: `cotal channel` lists a registry key whose value does not decode, with the decode error, and `readChannelRegistry` returns those keys in `undecodable`. A single-key read still resolves such a value as unset, as an endpoint's registry watch does. A later write does not replace those bytes: `cotal up`, including one whose channel seed would write the key, and `cotal channel set` or `channel defaults`, refuse with `CONFLICT` and leave the key as it is. `channel remove` removes it. A defaults value that decodes but names no delivery class is still filled.
- 2e7cdfd: A workflow conclave's membership write is fenced by each member lifecycle's exact read-ACL row, as the delivery daemon's join is: the row is read just before the commit and again after it, a member the row no longer covers gets no row, and a row written while the row was narrowed is removed by its exact key. Before, a conclave executing while a member was retiring could create that member's row after the retirement's inventory, and the retired lifecycle kept it. The run-mediator profile gains the read of the ACL registry this needs; a mesh without that registry (open mode) is unchanged.
- 5b85487: `recordGoalIndex` now refuses a same-goal record over an entry `clearGoalIndex` already deleted with `failed-precondition`, naming the goal as settled or withdrawn. It used to report that normal end state as store corruption with `internal` and "reconcile the store", which it still does for an absent or purged key.
- ff23d2d: The delivery daemon keeps its in-memory retirement mark only for a `lifecycleMemberships` inventory whose caller did not fence the lifecycle's read-ACL row first. A fenced or retired row refuses every later durable join by itself, so such an inventory leaves no mark; before, every retired alias that never retired again kept one entry per space lane until the daemon restarted. An inventory from a manager that does not fence is marked as before.
- c19eaf9: Keep open managed-seat persona operations, spawns and generic manager self reads on their launching manager without changing authenticated routing or grants.
- c8072d6: A managed seat on a legacy-rail bearer no longer asks the broker for its accepted row on every manager call. The read is attempted once per credential and rechecked hourly; a refusal is remembered, so a seat that pulls its turns every 15 s stops putting one refused `DIRECT.GET` request in the broker's log each time (100k to 340k lines a day on one hosted mesh). Issued views are unaffected: their read succeeds and nothing is remembered. `managerCallerBinding` now also returns the bearer's `credentialId` when the issuer stamped one.
- 726cd81: `CotalEndpoint.readMembership()` reads the membership feed with paged batched Direct Gets and binds no consumer. The observer and admin profiles gain `$JS.API.DIRECT.GET.KV_cotal_membership_<space>`. Before, each read bound an ordered consumer whose delete those profiles may not send, so every dashboard poll left a consumer to the broker's inactive threshold and a refused `CONSUMER.DELETE` line in the broker log (#4123). A credential an older issuer minted without the row is refused with the grant it lacks and the remint to make; it is not scanned instead.
- 352ee27: `watchMembership` delivers each membership-feed entry to its callback as a `MembershipChange` (the decoded member record or its deletion, the heartbeat's `asOf`, and one `replayed` marker closing every replay) instead of a bare tick. The web dashboard, `cotal view` and `cotal channel members --follow` copy a heartbeat into their last snapshot's `asOf` and read the feed back only on a member change; before, every heartbeat the delivery daemon wrote cost each observer a full ordered-consumer rescan of the bucket with nothing changed.
- cf3218f: `assertValidName` now refuses a name holding any line break a Unicode-aware splitter honours: VT, FF, NEL (U+0085), LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR (U+2029), as well as CR and LF. Before, it tested only CR and LF, so `new CotalEndpoint`, agent-file loading, the gateway connect request and the manager's launch spec accepted such a name and published presence under it, although the validator states a single-line rule. The class is now exported from `@cotal-ai/core` as `LINE_BREAK`, and the connector's message framing uses the same definition.
- ff12daa: The delivery daemon's trusted reader removes a retired lifecycle's member row when it drops an inbox entry fanned out against it. Such a row is left when a daemon dies between creating the row and its post-write ACL read; it authorizes nothing, but every later message on the channel was copied into the retired inbox and dropped again until the row went. The row goes by its exact key, only when it exists, where that cost is paid.
- a8a49b7: On a user-auth mesh, `cotal send`, `cotal endpoints`, `cotal personas list --running` and `cotal channels list` read the roster and the channel registry once on the user's bearer and leave no watch or scan consumer behind, as they already did on a static or open mesh. The agent profile, which the auth service mints for a user's connection, gains the batched Direct Get of the channel registry (it already carried the presence one), so an agent credential from `cotal auth mint` passed with `--creds` reads once too. A user connection an older auth service minted without that row is refused with `PERMISSION_DENIED` naming the update, never watched instead.

## 0.115.4

No changes in this release.

## 0.115.3

No changes in this release.

## 0.115.2

### Patch Changes

- fe37cb4: An endpoint that is reconnecting reports that from every unbound guard. `notLiveMsg()` already said "reconnecting - try again shortly" during a rebuild or a retry backoff, and "endpoint not started" only before the first start. The guards that hard-coded the second wording now call it, so a caller waiting out a reconnect is not told the endpoint was never started.

## 0.115.1

No changes in this release.

## 0.115.0

No changes in this release.

## 0.114.1

No changes in this release.

## 0.114.0

No changes in this release.

## 0.113.3

### Patch Changes

- d4a9361: A retired agent no longer keeps a durable membership row written after its inventory. The fence that stopped those writes lived in one delivery daemon's memory, so a join whose ACL lookup outlived it, a join from a still-connected seat after a daemon restart, or a join a quiesced daemon finished after its successor took over could still leave a row. The manager now narrows the retiring lifecycle's read-ACL row to no reads before it asks for the inventory (`fenceLifecycleAcl`). The daemon re-reads that exact row just before and just after a join writes its membership row, and when the channel is no longer allowed it writes nothing, or removes the row it wrote, and refuses the join. A leave's tombstone only updates a row that still exists, so it can no longer recreate a purged one. The daemon's own in-memory fence stays beside it, so a manager that does not narrow the row is still fenced on the daemon that served its inventory.

## 0.113.2

No changes in this release.

## 0.113.1

### Patch Changes

- 14c4333: The `backup` snapshot credential and the `issued-store-recreate` credential that `cotal up --recreate-issued-stores` mints now ACK snapshot chunks through one publish grant per stream they snapshot, `$JS.SNAPSHOT.ACK.<stream>.>`, and no longer hold a response permission. In 0.113.0 and earlier, that permission let the holder answer any reply subject a message to its inbox carried, so a message whose reply was another stream's `$JS.API.STREAM.DELETE` would have deleted that stream through a credential that cannot delete it directly. `cotal backup`, the sanitizing re-snapshot behind `up --restore` and `--recreate-issued-stores` work as before.
  
  `--recreate-issued-stores` also reads both selected stores again just before it deletes them, and refuses with nothing deleted when either changed after its backup. It now fsyncs the backup directory's parent as well.

## 0.113.0

### Minor Changes

- a9cd2f5: `cotal up --recreate-issued-stores <backup-dir>` lets a mesh that ran 0.110.x or earlier start on 0.111.0 and later. Those releases refuse a space's `KV_cotal_issued_<space>` and `KV_cotal_accepted_<space>` created before bounded retention, and the remedy they named, `nats stream backup` and `nats stream rm`, needed authority no stock credential holds. On the broker that start launches, before any issuer of the space runs, the flag backs up each store created before bounded retention into a new private directory in the layout `nats stream backup` writes (0700 directories, 0600 files, readable by `nats stream restore`). It checks every backup against its stream's message count and last sequence, deletes those stores only after every check passes, and the start then creates both again in the current shape. It touches no other stream. It refuses `USAGE_INVALID` for a backup directory that exists or has no parent and with `-f` or `--restore`, `LIFECYCLE_BLOCKED` while the stack runs, and `CONFLICT` when neither store predates bounded retention. It works on static-auth, user-auth and open spaces, legacy and controller-owned stacks alike.
  
  The step is core's `removeIssuedStoresBeforeRetention(nc, { space, backupDir, inboxPrefix })`, on a connection that holds the new one-shot `issued-store-recreate` profile (`mintCreds`, 30 minutes): `STREAM.INFO`, `STREAM.SNAPSHOT` and `STREAM.DELETE` on those two streams, its own inbox, and a one-use response permission per snapshot chunk. An embedder whose spaces `cotal up` does not start runs it per space with the space's issuers stopped. `cotal auth mint` still exposes only agent, observer and admin, and `teardown` keeps its scope.
  
  `cotal up` on such a store now refuses `CONFLICT` (exit 2) instead of reporting `OPERATION_UNKNOWN` (exit 3); the broker it started is stopped again either way. The store check throws `IssuedStoreBeforeRetentionError`, and its remedy, shared by every binder, names the flag. `docs/UPGRADING.md` gains the operator sections for 0.111.0 (with what a rollback can and cannot do) and for the two 0.112.0 changes to multi-space hosts.
  
  The `deliver --spaces` ready line no longer prints an empty list as `0 space(s): ;`; it reads `0 space(s); retrying <s>`.

### Patch Changes

- 38fc031: Stop writing a process-CPU timing note to the embedder's stderr when a contract compiles. The number sums every thread in the process, so it does not measure the compile, and the structural registration bounds are what admit a schema. A schema that does not compile is still refused as `contract-invalid`.
- c1ff7d8: A manager stop that retires many seats at once no longer leaves their membership rows behind. The delivery daemon answers the `lifecycleMemberships` inventory without holding it behind its other admin commands, so a retirement's inventory no longer waits behind every other seat's eviction and misses its 5 s deadline. Inventories that arrive together share one read of the members bucket, and each read begins after its request arrived, so every answer stays complete and lifecycle-exact. A read that fails refuses every request that waited on it. The manager now runs at most 8 retirements at a time, so a stop no longer opens dozens of broker connections together and trips the broker's 2 s authentication timeout, which had also left rows behind. A seat's inventory is still requested only after its own eviction has returned.
- 29c67fe: A records-KV value that is not JSON is refused as `internal` and names its key from every reader of that bucket. `decodeRecordJson` is that decoder. The goal, checkpoint, service, lease, answer, notice, migration, lifecycle and issued-authority readers use it, and the private copies are gone, so a caller that classifies `EpEnvelopeError` no longer sees a bare `SyntaxError` for the same corruption.
  
  Presence readers share `isPresenceRow`. A row needs a non-empty `card.id` equal to its key, a string `card.name`, a known status, a finite `ts`, string display fields, and a condition that is either absent or an object with a string code. The core observer, the runtime and the CLI inventory call that guard.
- 41fb2de: A retiring agent no longer keeps a membership row written after its inventory. Once the delivery daemon is asked for a lifecycle's membership inventory, it refuses that lifecycle's durable joins and leaves, and it reads only after the ones already running have finished. A manager's chat-session and static reconcile retirements now take the same 8 retirement slots as its seats.

## 0.112.0

No changes in this release.

## 0.111.1

No changes in this release.

## 0.111.0

### Minor Changes

- d367269: Bound the issued-authority stores. A generation now carries its horizon in its first 8 hex digits, every issued and accepted row is written with a NATS per-message TTL that removes it 60 seconds after that horizon, and both stores set `allow_msg_ttl`. Every resolution, renewal and retirement refuses a generation at or past its horizon before it reads the store, so a removed key that is written again is never read. Horizons are the bearer expiry for a user-auth `manager-caller` view, the instrument expiry for a control-caller instrument, the assignment expiry for a platform supervisor, and 30 days after spawn for a managed static seat, whose renewals stop there (rotation is tracked in #4942). The `issuer` credential gains `STREAM.INFO` on the accepted store, and every issuer and resolver (the one-shot and held issuer sessions and the manager) checks both stores' shape when it binds. Breaking: a space's `KV_cotal_issued_<space>` and `KV_cotal_accepted_<space>` created by an earlier release are refused by every binder before it reads or writes them. Stop the space's auth service, callout replicas and managers, back up both streams with `nats stream backup`, remove them with `nats stream rm`, and start this release to recreate them. Generations issued before the upgrade refuse afterwards.

## 0.110.0

No changes in this release.

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.

## 0.109.24

No changes in this release.

## 0.109.23

No changes in this release.

## 0.109.22

No changes in this release.

## 0.109.21

No changes in this release.

## 0.109.20

No changes in this release.

## 0.109.19

No changes in this release.

## 0.109.18

No changes in this release.

## 0.109.17

### Patch Changes

- dc382c0: Clarify that missing on-demand presence grants require upgrading the credential issuer before minting again. Newly minted credentials from an older issuer and reconnects with the same credentials still refuse the read.

## 0.109.16

No changes in this release.

## 0.109.15

No changes in this release.

## 0.109.14

### Patch Changes

- 60e6671: A managed Claude Code seat that stops on Claude's first-run text style picker, its login method choice or its Bypass Permissions warning now fails at the startup bound naming that screen and the step that clears it. It used to fail saying the development-channels prompt did not appear, which pointed at the wrong cause. Cotal still never answers any of these screens: the Bypass Permissions warning stays for the user to accept once, or the launch passes `--opt permission-mode=default` (`launchOptions: {permission-mode: default}` in a manifest). A launch recipe declares such screens in the new optional `LaunchSpec.confirmBlockers`. The pty, custody, tmux, cmux, Orca and Herdr runtimes send no key while one is on screen and name its reason when the bound ends there. A runtime that ignores the field fails as before, with the generic message.
  
  A foreground `cotal spawn` of Claude Code no longer passes `--permission-mode bypassPermissions`. It runs in your terminal, so Claude keeps its own permission mode and you answer its prompts there; before, it opened on the Bypass Permissions warning while the spawn's hint said to press Enter at the development-channels prompt, and Enter there exits Claude. A managed seat keeps bypass as its default, and a permission option you pass still wins in both.
  
  `cotal up -f` no longer prints a success mark for its agents. It says the stack is up and the agents' launch is pending, that it does not wait for them to join, and names `cotal ps --space <space>` and the manager's log, where a failed launch is recorded with its reason.
  
  The quickstart and the team guide now say to finish Claude's first run once before the manager launches Claude Code, and give both permission routes.

## 0.109.13

No changes in this release.

## 0.109.12

No changes in this release.

## 0.109.11

No changes in this release.

## 0.109.10

No changes in this release.

## 0.109.9

No changes in this release.

## 0.109.8

### Patch Changes

- c592eb8: Use one owner read per advisory-lock inspection, keeping the stale verdict and inode together through acquisition and serialized reclaim without changing the public inspection result.

## 0.109.7

No changes in this release.

## 0.109.6

No changes in this release.

## 0.109.5

No changes in this release.

## 0.109.4

No changes in this release.

## 0.109.3

No changes in this release.

## 0.109.2

No changes in this release.

## 0.109.1

No changes in this release.

## 0.109.0

### Minor Changes

- 82cb60d: A daemon entry now loads only the modules its own command needs, not every command of the CLI. The registry in `@cotal-ai/core` gains `provide`, `provides` and `load`. A composition root declares a module and the keys it registers before importing it, and `load` imports only the module behind the key a process asks for, once. A key whose module did not register it is refused, never stood in for. `cotal` declares its daemon entries this way: `supervise`, `deliver`, `feedback-intake`, `auth-service`, their `__daemon-*` and `__service-*` forms, and `__service-unit`. The entry's flags, usage, refusals and exit are unchanged. `@cotal-ai/cli` gains two exports: `./dispatch` (`commandWord` and `runCli`, without the command surface) and `./service-unit` (the unit entry alone). On a stack with no seats, 30 seconds and 5 minutes after `cotal up` (the mean of three runs each), the manager went from 148 MB to 106 MB of private memory in its first minutes and from 112 MB to 75 MB once settled. The delivery daemon went from 110 MB to 65 MB, then from 105 MB to 60 MB. The user-auth service went from 115 MB to 74 MB, then from 105 MB to 62 MB.

## 0.108.1

No changes in this release.

## 0.108.0

No changes in this release.

## 0.107.0

No changes in this release.

## 0.106.1

No changes in this release.

## 0.106.0

### Minor Changes

- ba25fb6: Agent seats no longer watch presence. Every member of a space received every other member's heartbeat every two seconds, so an idle space of K seats moved K² presence deliveries per heartbeat. An idle 400-seat space pushed about 35 MB/s out of the broker. A seat now reads the roster when a tool needs it: `cotal_roster`, `cotal_orientation`, a DM to a name, a send with `@mentions`, and the anycast holder count. An idle seat now costs the broker one put, one ack and one delivery to each liveness watcher per heartbeat, whatever the size of its space. The manager, the delivery daemon, `cotal chat` and the dashboard still watch.
  
  The new `CotalEndpoint.readPresence()` makes batched Direct Gets of the presence bucket. It binds no consumer, applies the same reader rules as the watch, and reads a record older than the liveness window as offline. A peer that an earlier read saw stays on the roster as offline after it leaves the bucket. When a read fails, the seat refuses to say a name is absent: the error names the failed read instead of reporting an unknown peer. The agent credential gains `$JS.API.DIRECT.GET.KV_cotal_presence_<space>` (SPEC §6 and Appendix B). A credential minted before this release lacks that grant, and its reads are refused with the grant named, so upgrade the manager and auth service before the connectors. Whole-bucket Direct Get reads, including `readOnce`, now page past 1024 keys instead of refusing the read.

## 0.105.1

No changes in this release.

## 0.105.0

### Patch Changes

- 6e16f06: Read a Linux advisory lock owner's process state and start token from one stat snapshot per inspection. Keep unreadable identity active without invoking ps.

## 0.104.2

No changes in this release.

## 0.104.1

No changes in this release.

## 0.104.0

### Minor Changes

- b7d4f22: A foreground `cotal spawn` on a manager whose runtime streams no terminal now launches the agent
  and stops there, instead of launching it and then failing `OPERATION_PARTIAL` on an attach that
  runtime cannot open. Only the built-in `pty` runtime streams a terminal; `tmux`, `cmux`, `orca` and
  `herdr` start the agent in a surface the manager does not own. A launch on one of those exits 0
  with the agent running, and its receipt names the runtime, says the seat runs in the manager's own
  session, and gives `cotal watch` and `cotal send` as the way to reach it. `--json` carries the same
  answer as `result.streamsTerminal`. A `pty` manager still attaches.
  
  `cotal attach <name>` on such a seat is refused once as `UNSUPPORTED`, carrying that runtime's own
  guidance for watching the agent where it runs, and the reconnect loop no longer retries it. The
  manager question's rows name each manager's runtime and whether a terminal attaches to its seats,
  so the choice is informed before a launch.
  
  Breaking for anyone who implements the `Runtime` contract outside this repo: `streamsTerminal` is a
  required field, and a backend that streams no terminal must say so rather than leave a caller to
  find out by catching the throw from `attach()`. The manager reports it to its callers on the launch
  reply and in its presence card, and a manager that does not report it is attached to as before.

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.

## 0.103.4

No changes in this release.

## 0.103.3

### Patch Changes

- 2b59b43: `run-status` and `cotal run show --json` now carry the run's `programHash`, the same value its
  `run-ps` row carries, read from that run's own program record. Checking one run's program identity
  no longer needs a full `run-ps` scan of every run. The hash is absent when the run has no recorded
  program. A program record that cannot be read or parsed gives `programUnreadable` with its reason
  and no hash, and the rest of the status view is unchanged. The manager contract moves to revision 39.

## 0.103.2

No changes in this release.

## 0.103.1

### Patch Changes

- 68377b0: A manager can now bound how many live seats it holds for one owner, so a manager shared by several
  owners cannot be filled by the first one to ask. `cotal supervise --seat-cap <n>` and `cotal up
  --seat-cap <n>` set it, and the value is recorded in the root, so a repair, a resume or a bare `up`
  after `down` keeps it. The default is `unlimited`, which leaves the manager's own 50-slot ceiling as
  the only bound, so a mesh with one owner keeps every slot it had. The cap counts the seats that
  manager supervises for the owner a launch belongs to, plus its launches that have no process yet;
  it does not count cooling slots or another owner's seats.
  
  A launch over the cap is refused before a name is reserved or anything is minted, and the seats
  already running are untouched. The refusal is `resource-exhausted` carrying the owner, its count and
  the cap, so a caller reads the numbers rather than the sentence. `cotal spawn` exits 2 with
  `CONFLICT`, the manager's sentence and a remedy naming `cotal stop --name <name>` and `--seat-cap`;
  under `--json` those three numbers are in `error.cause.detail`. `cotal_spawn` shows an agent the same
  sentence. Stopping one of that owner's seats admits the next launch.
- 1608ae7: The folder question a managed launch asks in a terminal now works on a static mesh. An operator
  instrument carries `resolve-cwd` on the manager it pins, the read that question's check needs, so a
  typed folder is resolved by that manager instead of refused at the broker, and a folder it cannot
  use is shown with its reason and asked again. A check that could not be made at all keeps the
  responder's internals out of its sentence and names the `-C <dir>` that sends the folder with the
  launch.
  
  The question also reads the host the manager reports, the name `cotal ps` prints as its reported
  host, so a manager running on this host is no longer asked about and its receipt no longer says the
  host was not reported. The mesh and the pin are read before anything is asked, so a stopped mesh or
  an `--on` that names no running manager is refused first.

## 0.103.0

No changes in this release.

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
- 10ad6d3: The delivery daemon's timer writer now presents the credential the daemon holds on every connect and
  reconnects onto each renewed credential the daemon adopts. The broker no longer closes the writer's
  connection when the credential it dialed with expires, and a re-dial never presents an expired
  credential, so the writer no longer goes down for a few seconds at each expiry. `standaloneConnectOpts`
  accepts a creds getter that is read on every attempt, and `CotalEndpoint.wireCreds()` returns the
  endpoint's checked credential.
- d0d9e66: Deliver run turns to idle seats by notice instead of a 15-second poll. The manager publishes a data-free turn notice on the seat's own reply rail whenever the seat's pending turns change, and repeats it every 5 seconds until the seat pulls a new turn. The seat pulls `turn-pending` when a notice arrives, when it connects, and after a reconnect while it holds a turn. A seat's manager-call bearer is reused for its lifetime minus two minutes, shared by concurrent calls, and dropped after any failed call. An idle manager-launched seat no longer exchanges a manager-call bearer or opens a control connection every 15 seconds. A seat under a manager that predates notices keeps pulling every 15 seconds and logs that once. The notice needs no new grant: only the manager instance's serve credential can publish it, and a seat can read only its own.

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

## 0.101.6

### Patch Changes

- 49cf781: `cotal up --auth-timeout <seconds>` sets how long a user-auth space's broker waits for the auth callout, from 1 to 60 seconds. `up` renders it as `authorization { timeout: N }` in the broker config and starts the space's auth service with the same value as its callout deadline, so the two never differ. The value is recorded in `.cotal/broker-policy.json`, and a later `cotal up` on the root renders it again without the flag, after `cotal down` or a preserved resume included. A running broker refuses a different value. Before, the broker config had no `authorization` block and no flag set one, so a hand-applied timeout was lost the next time `up` wrote the config. `serverConfig` takes the timeout as `authTimeout`, and renders no block without it, so existing configs are unchanged. The auth-service daemon, a `--callout-only` replica included, takes `--auth-timeout <seconds>`.

## 0.101.5

### Patch Changes

- e6f1f4d: The auth callout verifies the broker's signed request with Node's Ed25519 instead of the NATS
  library's JavaScript curve. That verification cost about 6 ms of CPU per connect, and a mint paid it
  twice, so one callout process served about 36 connects a second per core. It now spends about 3.5
  ms per connect, and reads the minted credential's issue time from its claims instead of verifying
  that credential again. Core exports `decodeNatsJwt`, which makes the same checks as `@nats-io/jwt`'s
  `decode` with a native signature check.

## 0.101.4

### Patch Changes

- 0642c8f: A managed launch that waits for you before it joins no longer ends as an unknown outcome. A
  connector can name the screen a launch waits at (`waitsForOperator`), and Claude does for
  `--opt resume=` with no session id, which opens its session picker. The manager reports such a
  launch ready once its process runs, and `cotal spawn` says the agent is waiting for you at that
  screen and attaches to it in a terminal, `-d` included, or prints the attach command, exiting 0.
  When the readiness window passes and the manager saw the agent's process still running, the
  `uncertain` result carries an `ai.cotal.goal.entity-running` detail, and `cotal spawn` says the
  agent has not joined yet and how to attach instead of reporting an unknown outcome.

## 0.101.3

### Patch Changes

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

## 0.101.2

### Patch Changes

- 9acfc57: A manager command such as `cotal ps`, `cotal stop` or `cotal spawn --on`, and `cotal send` with the other commands that open a one-shot connection, now connects again when the broker refuses the connection or it does not open within 5 seconds: nothing was sent, so up to 4 attempts are made 1 second apart. A view the auth service refused for a moment, or an auth service that answered after the broker's callout timeout, now just works. These commands used to stop at the first refusal, or wait 20 seconds and end as `OPERATION_UNKNOWN` (exit 3) with a bare `timeout`. When every attempt fails, the command says nothing was sent and is refused, exit 2: `PERMISSION_DENIED` when the broker refused each attempt and `TARGET_UNAVAILABLE` when none opened in time. An endpoint takes a `transportConnectTimeoutMs` option for its first connect.
- d57e596: Use Node's native Ed25519 signer for NATS user credentials, auth-callout responses and authority-client renewals, reducing signing CPU cost while preserving the existing key formats, signature bytes and authorization checks.

## 0.101.1

No changes in this release.

## 0.101.0

### Minor Changes

- bd52202: `MeshAgent` now arms the `turn-pending` poll and the turn-boundary re-poll only when `config.managerInstanceId` (`COTAL_MANAGER_INSTANCE`) is set, and `Manager` (`spawnDelegated`) / `delegatedSeatCommand` / `cotal spawn` (`applyHandoffManagerInstance`) now carry `COTAL_MANAGER_INSTANCE` alongside local spawn, restart, and resume so every manager-launched seat polls its launching manager while a directly connected session never polls a manager. `cotal spawn` with `COTAL_MANAGED_HANDOFF_FILE` now requires `COTAL_MANAGER_INSTANCE` before any broker or exchange plane is touched (`COTAL_MANAGED_HANDOFF_FILE requires COTAL_MANAGER_INSTANCE`; a newer CLI child under an older manager or runtime refuses every delegated launch). Because only manager-launched seats poll, `notePullTrouble` now reports `no responder answered` once per outage while keeping only the startup `still reconciling` window silent.
  
  `DelegatedSeatLaunch.managerInstanceId` is now required, and a CLI with this change refuses a managed handoff without `COTAL_MANAGER_INSTANCE`, so managers and the CLI must be upgraded together.

### Patch Changes

- 0d1dfc3: `cotal auth revoke-credential <public-key | creds-file>` stops one credential that `auth mint` wrote and keeps the space's store and every other credential. Until now the only way to stop a leaked minted credential was to rotate the space identity with `reset space`, which also removes the store and its history. The command records the key in the space's account JWT `revocations`, so the broker refuses it from its next start. It works on a stopped space, and on a running one it refuses and names the route: `cotal down`, the revocation, then `cotal up`. `auth mint --identity` refuses a revoked key. `auth retire`'s next step and doctor's guidance for an unbounded credential now name the revocation first and the identity rotation as the wider step.
- b0257f2: A full backup of a static-auth or open mesh now holds the workflow runs: the WFJ step journal, the
  records store and the run admission store. A run that waited at a checkpoint or a timer is back after
  a full restore, and the manager takes it over. Before, a full restore recreated those stores empty,
  so every run was gone. The records store's endpoint authority rows roll back to the cut with the
  runs. A user-mode full backup still holds no run store, because the records store's lifecycle heads
  name credential rows in the auth store, which a backup does not carry. Artifacts use the manifest
  format `cotal-space-backup/v2`; a `v1` artifact still restores and holds no workflow run. Each
  restore now lists what it restored and what it recreated empty, and says why when it holds no run.
  Backup also accepts the stopped goal-index watcher of an open mesh's manager.
- 0c9e498: A refusal that repeats an over-long argument, such as an unknown command or subcommand, a space name given to `use` or `--space`, or a run id, now shows its first 128 characters and its length. A 100000-character value used to print a line as long as itself. The command still checks and uses the whole value.
- b58bf37: A channel name refused for a segment outside the token rule now names `'*'` and `'>'` only when that segment holds one. `gen eral` or `kanäle` is told the segment must be a NATS-safe token (`[A-Za-z0-9_-]`), and a segment such as `team.gen*` that holds one is still told it must be a NATS-safe token, `'*'` or `'>'`. Before, every refused segment was offered the wildcards, so `cotal send -c 'gen eral'` read as if `*` were a valid channel to post to. The same sentence reaches every surface that checks a channel name: `cotal send`, `cotal chat`, `cotal channel`, `cotal persona create` and manifests.
- 0af0377: `cotal channel set` and `channel defaults` write nothing when the entry already holds every value given, and report a `no-op` receipt, `Channel unchanged` or `Channel defaults unchanged`, instead of rewriting the entry and saying it was saved. `seedChannelRegistry`, `writeChannelConfig` and `writeChannelDefaults` resolve whether they wrote.
- 9736397: Shell completion now lets the shell complete a file name for every `--creds`, including on `status`, `history`, `watch` and `who`, which offered none.
- 0282994: `run start --file`, `run simulate --handler`, `auth mint --out` and `--identity`, and `--creds` on a
  command with no completer of its own complete from the shell's file names. A flag declares that with
  the new optional `FlagSpec.completion: "files"`. `spawn` completes the personas of a prepared space
  that is not started, as `persona show` does.
- dbbd7f5: Shell completion now offers the values the CLI knows without contacting the mesh. Every `--space` offers the spaces registered or prepared on this machine, as `cotal use` does. `config get`, `set` and `unset` offer the keys, and `config set color` and `config set harness` offer the values a write accepts. `docs` offers its pages, `watch --view` its views and `space add --mode` its modes. `history` and `channel show`, `members`, `set` and `remove` offer the channels the target space's personas declare, as `send -c` does.
- 66d2f93: A connector session now refuses a `COTAL_SERVERS` with a user name or password when it starts. The NATS client kept only the URL's host and port, so the session dialed without them, failed authorization in a loop with nothing saying why, and printed the URL with the password in the `cotal_roster` and `cotal_channels` not-connected lines. The refusal names the variable without repeating its value, and says to pass the credential in `COTAL_CREDS`, `COTAL_TOKEN` or a `COTAL_LINK`. The URL check moves from workspace to core so the connector can use it.
- c2503db: Require a structured JetStream API error for consumer-already-exists recovery. An unrelated error
  carrying code 10148 no longer causes run-journal replay to delete and recreate a durable. Genuine
  broker conflicts still recover and replay the complete journal.
- 09d905f: A credential that expires more than about 24.8 days away no longer turns off reconnect as soon as an endpoint starts. The endpoint's pre-expiry fence passed the whole remaining time to `setTimeout`, which Node runs after 1 ms for any delay above 2^31-1 ms, printing a `TimeoutOverflowWarning`. A command run with such a credential printed that warning, for instance with one of the space's own 30-day store credentials or an `auth mint --expires-in` of a month or more passed to `--creds`. A longer expiry now waits in steps. `auth mint` also refuses an `--expires-in` or `--expires-at` that ends after the last date Cotal can represent, in the year 275760, before anything is written. Before, it minted the credential and the receipt showed the expiry only as raw seconds.
- 30f0900: With the delivery daemon stopped or dead, `cotal status` said the mesh took no join until it bound, while `cotal join`, DMs and live posts went on working. The delivery responder line, the `--components` facts, the `up` warning and core's liveness line now say that spawn, retirement and the durable backstop wait for the daemon, and that joins, DMs and live posts can still work.
- 89d5637: A connected endpoint now warns once when the broker no longer has its own DM inbox, as after a store reset that the client's reconnect rode through. Direct messages to it are not delivered while the inbox is missing, and before this nothing said so. The endpoint keeps checking and receives again if the inbox comes back. `cotal join` prints the warning.
- 75476c5: `cotal send` on a broker whose JetStream store holds more than its `--max-file-store` cap now refuses `DEPENDENCY_UNAVAILABLE` (exit 2), naming the store and the cap, and says nothing was stored. It used to exit 3 saying the message may have been stored, although the broker had refused it. Its Next is `cotal history clear --yes`, which makes room. `cotal status` shows that store as `full` with the bytes stored and the cap, and leads its Next with the same clear. The endpoint gains `storedBytes()`, the bytes its account holds in JetStream file storage.
- 71e91d8: The remote manager's goal-index scan checks each returned entry with core's goal-index entry parser instead of its own copy, so a refused entry names the field at fault and a field core accepts is never refused by the scan. Core's parser now also refuses an entry with an empty coordinate, which the scan copy already refused.
- d4afe89: `cotal history` accepts `#general` as a channel name, refuses a wildcard with the sentence `cotal send -c` gives, and warns `CHANNEL_NOT_FOUND` with no replay policy for a channel that has no messages and no saved entry. A flag value that starts with a dash and a digit, such as `--limit -1`, is read as that flag's value, so the command's own check answers it rather than the parser calling it ambiguous. `--since` takes an ISO 8601 date and time, and no longer reads forms such as `-5` as dates. `channelReplayPolicy` also returns whether the channel has its own registry entry.
- b6cfff1: `cotal history --since <n>` refuses a bare number past the chat stream's newest sequence, which names no message, with that sequence and how to write a date, so `--since 2026` no longer reads as an empty window. `chatRetention` also returns the stream's newest sequence.
- b8304ce: `CotalEndpoint.releaseDeliveryLease` and `releaseManagerLease` now reject when their delete does not commit. A release at a revision the row has moved past rejects with the broker's refusal, and a broker failure rejects with its own error. Both used to resolve as if the lease were released, so a caller could not tell a release from a refused or failed one. `releaseDeliveryLease` with an `undefined` revision still releases nothing, and `releaseManagerLease` without a revision still deletes the key unconditionally. The delivery daemon and the manager still finish their shutdown when a release fails. A hosted delivery `close()` whose release is refused now rejects with the broker's reason.
- 71eeb1c: A managed spawn on a user-auth mesh whose enrollment the host refuses, for example for a role or a
  channel beyond the caller's grant, is now reported as refused with `PERMISSION_DENIED` once the
  manager has removed the secrets it staged for the agent. It used to be reported as
  `OPERATION_UNKNOWN`, although nothing was launched. A host that fails or does not answer still
  leaves the outcome unknown.
- 2343ae8: Describe multi-channel history reads using the current shared CHAT sequence, broker filter sets, and batched page selection contract.
- 62c4874: The refusal for a service with no live instance, such as `ps` or `models` on a stack started with `--no-manager`, no longer carries the spec rule "an empty registry is never an empty scatter success (SPEC 13.5)" in its native detail. The detail now says only that the service has no live registered instances.
- b3f0edd: Every no-responders answer on the reserved sentinel now reads refused instead of unknown: core marks it `not-executed`, as SPEC 13.3 requires. An unpinned `cotal spawn` that no manager receives is refused with `TARGET_UNAVAILABLE` and exit 2. It names bare `cotal up` when no manager runs, and the `cotal ext add` to run when no live manager has an agent application installed.
- d38a3e0: Remove undefined planning labels from core API comments while preserving their mechanism descriptions and public specification references.
- 66af07b: `run show` names the branch a settled `race` took, and marks `not acted on` an answer whose step was in a losing branch, or whose pause was cancelled after accepting it. Such an answer used to be listed as acted on, or not at all. The journal rows carry the race's `winner` and each losing step's `lostRace` in `--json`.
- 4dcdc62: A full restore of a backup made before the state it replaced was preserved now names each workflow
  run it rolled back, and each step that was answered after the backup and is open again, in its
  receipt, in `cotal status` and in the `backup cleanup-fallback` preview. It says that answer is
  only in the store the restore set aside. To read it, the restore copies that store and reads its
  run journals on one more isolated broker, through a new read-only maintenance login on the step
  journal stream.
- e5ddaed: A revoked workflow run no longer takes an answer. `cotal run answer`, hosted or `--local`, refuses an open checkpoint or `ask` of a revoked run with `LIFECYCLE_BLOCKED`, naming who revoked it and why, and files nothing, so the run stays parked instead of completing. A revocation marker that cannot be read refuses the answer the same way. `cotal run show` still lists the open request, says that it takes no answer, and no longer offers the answer command. SPEC §14.8 states the rule.
- b3426bb: A failed workflow run now records why it failed. The run driver writes the error's language code, when it has one, and its message (bounded to 4000 characters) on the failed run status as `failure`. `cotal run ps` and `cotal run show` print the state as `failed (<code>)`, the run view prints the message under `Failure`, and the JSON status and `ps` rows carry `failure`. Before, a thrown error, an L4010 null access, an L4013 step budget or an L4023 deadline showed only "failed", and the cause was only in the manager's log. SPEC §13.7 adds the optional field.
- cc023f7: `cotal run show` and `cotal run journal` read a run whose journal is larger than the broker's
  payload limit. They read the journal from the manager in pages, each one reply, through a new
  `journal: { offset }` input on `run-status` that answers the rows from that offset that fit, with
  `journalTotal`. A record or a single row too large for one reply now refuses `UNSUPPORTED` and
  names `cotal run journal <run-id> --local`, instead of failing with the broker's payload error.
- 7aa9d14: `space delete` now lists the workflow runs that have not finished, with their recorded state, in its
  dry run, its typed confirmation and its receipt, says that a run waiting for an answer goes with the
  space, and names `cotal up`, then `cotal run show <run>`, to read a run's open request first. It used
  to delete them without a word. The `teardown` credential's grant now reads run states: one direct get
  on the space's records bucket, confined to run status keys, on a stream it could already delete.
- 531b374: When a space's streams are gone from a broker that still runs, `cotal status` says so and names the
  way back, and `send`, `history` and `run ps` refuse with that cause. On an open space that another
  machine deleted under a running stack, status showed the space as reachable, `send` exited 3 with
  "may have been stored", `history` reported an empty conversation and `run ps` printed a raw
  contract-store error. Status now shows `Space streams: not on the broker` and leads its Next with
  `cotal down --yes`, then `cotal up`, or with `cotal up` when the stack's other members are stopped.
  The three commands refuse `TARGET_UNAVAILABLE` with the same remedy.
- 48431ca: After a live `cotal space delete` and before `cotal up`, `cotal history` and `cotal send` on a recorded auth or user space refuse `TARGET_UNAVAILABLE` (exit 2), saying the space's streams are not on its broker and naming `cotal up` in the space's root. History used to read zero messages, and send exited 3 with `no responders`. `chatRetention` also returns whether the chat stream exists.
- a8c3461: A `chat --stdio` `status` request with an `activity` reached every peer as two presence `updated` records, the first pairing the new activity with the old status. It now sets both in one presence write. `CotalEndpoint.setStatus` takes an optional activity for that.
- e16a6a5: Correct TASK role filter and owner/actor validation comments to match the current subject grammar.
- d6f9f7a: The manager's static reconcile sweep now totals each terminal's broker teardown from the call that ran it. Before, it cleared a shared manager field, awaited the terminal and read the field back, so a despawn or retry teardown that finished during that wait was counted against the swept alias in place of the alias's own counts. The `lastDeprovisionResources` field is removed. A broker teardown whose membership inventory was incomplete now throws a `DeprovisionError` that carries its accounting, so a failed attempt still reports what it deleted. Core adds `addDeprovisionAccounting` to sum two `DeprovisionResourceAccounting` values.
- d0d885a: A TLS stack whose certificate names its IP address now starts. Every TLS dial to an IP address checked the certificate against `localhost`, so `cotal up --server tls://127.0.0.1:<port>` with a valid certificate for that address waited out its readiness and failed `OPERATION_UNKNOWN` with no cause, even with the CA trusted. When this client refuses the certificate, `up` now stops at the first handshake, fails `OPERATION_FAILED` (exit 5) with the native error, and names `NODE_EXTRA_CA_CERTS` as the way to trust a self-signed certificate or a local CA. A `nats://` address with such a certificate names the `tls://` address to use instead.
- 447b7eb: A turn's goal-index entry now records the seat's owner in its acceptance floor beside the seat's name, actor and uid, as a spawn's entry does, and the relay note no longer carries it. A restarted manager reads the whole seat from the floor. A turn an older manager accepted has no owner in its floor, so a restarted manager leaves it unadopted and logs it, and its run's turn ends at its deadline.
- 09dd488: A command can declare `keepsStartupNotice`. The published CLI then keeps its notice for an interrupt
  before the command begins until the command's own notice takes it over, instead of ending it as the
  command starts. `up` declares it, so an `up` interrupted during its recovery check, before it reaches
  the stack, now says so and exits 130, 143 or 129. It used to exit with no output.
- 24769e9: A file saved as UTF-16, as Windows PowerShell 5.1 writes by default, is now refused by its encoding,
  with the step to save it as UTF-8. That covers a persona file in the catalog, in `persona show` and in
  `persona create --file`, a team manifest, a `.cotal/channels.json` or `--channels` file, and
  `preferences.json`. Before, each reported a generic invalid definition, schema shape or JSON error,
  with no word about the encoding.
- 914b1f1: Replace stale source and SPEC line citations in web and auth smoke comments and
  prototype notes with symbols and named sections. Correct the roster wiring and
  browser extension rendering descriptions.
- 78a2035: A workflow's `log(...)` lines are no longer discarded. A run the manager hosts writes each line to
  the manager's log as `run <run-id>: log <text>`, a `--local` drive prints them, and `run simulate`
  lists them under `Log`, with `result.log` in `--json`. The lines stay out of the journal, as the
  language defines.

## 0.100.2

### Patch Changes

- 8d81c12: `cotal persona create --on <manager>` on a static space no longer records the CLI's one-call caller as the persona's owner, which no later call could match, so the receipt's own `persona show --on` Next was refused. On a static space the manager now records an owner only for one of its own seats, and any other caller defines an operator-owned file, as a local `persona create` writes it. A peer joined with its own credentials is such a caller too. When the manager writes the file into this root's catalog, the receipt's `Local files` line names it instead of saying `unchanged`, and JSON `localFilesChanged` is true. For a one-call caller the Next offers `cotal p show <name>`, and a `persona show --on` that is answered not-found names that command when this root holds the file.

## 0.100.1

### Patch Changes

- 8bb8900: Concurrent `cotal channel set` writes on different fields of one channel no longer drop one of them. A channel registry write now lands on the revision it read, and a write that loses the race to another writer reads the entry again and merges again, so each confirmed field stays saved. A write that keeps losing refuses with `CONFLICT` and saves nothing, where before each writer printed `Channel saved` even when another writer overwrote its field. `channel defaults` and the runtime's channel writes use the same path.
- 546b661: A `resolveService` or `describeEndpoint` call whose signal aborts while the describe waits for its
  reply now rejects with the signal's reason, as an abort before the describe or between store reads
  already did. It used to reject with an `unavailable` envelope error, the code a real transport
  failure carries, so a caller could not tell a cancellation from an outage. A signal that aborts
  with a `TimeoutError` still reports the unanswered describe deadline.
- b1d2cb5: A resumed endpoint registration now clears only the repair cursor its own freeze saved. Before, once its
  reopen committed it deleted whatever cursor was stored, so a second registration of the same instance
  that had frozen the reopened gate in between lost its cursor, refused with "the repair cursor ... lost
  its CAS", and left the gate frozen for reconciliation.

## 0.100.0

### Patch Changes

- a78af23: `cotal channel remove` no longer says a channel was removed when it had no saved entry, such as a mistyped name or one already removed. That run is now a `no-op`: the receipt reads `Nothing removed` with `Metadata: no saved entry`, and `result.removed` is `false`. With `--purge`, the channel's retained messages are still purged and the receipt says so. `deleteChannels` now returns the channels it removed, and `clearChannel` says whether it removed the channel's entry.
- f5424e1: `--creds` reads and checks its file before dialing. A missing, empty or malformed file (CRLF line
  endings, a truncated JWT, no seed block) and a directory are refused naming the file and the cause,
  instead of reporting a serving broker as unreachable or dumping the command's help. A file other
  accounts can read is still used, with a warning that names `chmod 600`.
- 0e729b5: A broker that accepts the connection and never answers, as a stopped or overloaded one does, is no longer reported as not running, and `status` no longer hangs on it. `ps`, `who`, `send` and `history` refused such a broker with "no mesh running at <url>; ... recorded at <root> but not running". They now say it "accepted the connection but is not answering", keep the registry entry, and name checking that the broker is not stopped or overloaded. `cotal meshes add` and a raw `--server` connect use the same wording. `status` printed its report and then never exited, because its manager service probe dialed the broker without first reading its greeting and the client library left that socket open. `status` and `status --components` now read the greeting first, report the manager service as unchecked or refused, and exit.
- 0934f70: A channel subscription that the broker refuses after the join was confirmed, for example after a
  permission reload, now reaches the endpoint's `error` event once, as `left channel "<channel>"`, with
  the broker's permission violation as its `cause`. It was also reported a second time as a generic
  `NATS permission denied` error, so an embedder could not count or alert on it once.
- 8360fbf: With the space's manager stopped, `cotal run` and its hosted verbs and `cotal models` refuse at once, as `cotal ps` does: `TARGET_UNAVAILABLE` (exit 2) with the Mesh header, the registry's own answer as the native detail, and bare `cotal up` as the next step. They used to wait about 10 seconds for a manager answer that could not come and then print a refusal about the `ep.v1` rail with no code or next step. An unpinned operator call reads the service registry first and refuses only when it lists no live manager; an unreadable registry, a pinned call and a user's manager view go to the manager as before. Core marks the registry's empty answer with a new `ai.cotal.ep.no-live-instances` detail, so a caller can tell it from an unreadable registry.
- f0aebea: Create a missing persona catalog `.cotal/agents` with mode 0700 from every writer. Under a
  group-writable umask, `space create`, `up` and `setup` made it 0775 while seeding the default
  persona, so until the first `persona create` tightened it, a group member could replace
  `default.md`. The setup log's `.cotal` is created 0700 the same way. An existing directory keeps
  its mode.
- 047b289: A persona file with CRLF line endings or a UTF-8 BOM now reads like the same file with LF endings, so `persona create --file`, `persona list`, `persona show`, `persona edit` and launches accept it. `persona create --file` now names the file it read when it refuses a definition, not the catalog path it would have written.
- b24190d: Observers and chat sessions no longer hang silently after a broker outage the client could not ride out. `watch --plain` and `console --plain` now resume when the broker comes back, as `history --follow` already did: the endpoint re-subscribes their feed on every reconnect, where before it subscribed once and stayed silent while reporting itself connected. A `chat --stdio` or `--plain` session whose inbox is gone from the broker after the outage, as when `cotal up` restarted the space and retired it, no longer reports reconnecting forever. It ends by itself with that reason, its `--stdio` end record and `close` carry it, and it exits 5. An endpoint stopped from its own warning listener also exits promptly instead of waiting out the reconnect backoff.
- 6471d27: `cotal run show` and `cotal run journal` now say why a step failed. A failed or refused step's journal row carries its recorded `errorMessage` beside `errorCode` in `--json`, and the text view lists each such step with its outcome and message under `Step errors`, escaping control characters. Before, both views printed only `failed (L4000)`, and the reason, such as a hosted run that is not admitted to read a channel, was only in the manager's log. The manager's `run-status` reply schema admits the new field.
- b079d7d: `cotal send --creds` with a credential that may not read the space's roster now refuses with `PERMISSION_DENIED` as soon as the broker denies the read. It used to wait about five seconds and report an unknown `timeout`. A batched Direct Get in core now ends on the broker's permission denial for its request.
- 9234229: `cotal who` on a mesh where nobody is present now answers at once that nobody is there, and exits 0.
  It used to wait 3 seconds and report the roster as partial. A presence observer that does not
  register now completes its snapshot on an empty bucket, so its view is current.

## 0.99.3

### Patch Changes

- 96325dc: Every `cotal up` of a stopped stack no longer waits about 15 seconds. At boot the manager renews the
  delivery daemon's credentials, and the daemon reconnects with them 250ms after it replies. The
  manager's next request, the eviction of its predecessor's credentials, was being answered while
  that connection was down, so the reply was lost and the manager waited out its whole request
  timeout before a retry succeeded. The daemon now answers a delivery-admin request it read in that
  window once the reconnect completes, or after 5 seconds.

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

## 0.99.1

### Patch Changes

- 1708ce5: Create a missing Cotal config directory with mode 0700 from every writer, not only the extension
  writer. Under a group-writable umask, `config set`, the seed store and lock files made it 0775, and
  `completion` and `ext seed` then refused the directory cotal had just created. A completion file
  that cannot be read now names why instead of a bare PERMISSION_DENIED.
- 50de78d: Point Claude Desktop chat on a signed-in space at the space's hosted connector. Desktop chat
  supplies no native session, so this computer's `--desktop` server cannot join a signed-in space,
  yet setup wrote its entry and status reported it as added. Setup for a signed-in space now writes no
  Desktop entry and prints the hosted connector URL to add under Settings > Connectors > Add custom
  connector, the Claude Desktop status row prints it for a signed-in selected space, and the server's
  refusal names it. The URL comes from `cloudCapabilities.hostedConnector` (version 1, HTTPS) in the
  space's discovery document; a space that advertises none is reported that way. The Desktop server's
  instructions no longer tell the model to prefer the local path for a signed-in space.

## 0.99.0

No changes in this release.

## 0.98.0

### Patch Changes

- b6e3fba: The cotal config reader now builds every refusal from one helper and tests each object position with one shared plain-object predicate, so the sections cannot drift apart. The refusal messages are unchanged.
- c445511: An injected `SecretStore` named by a whitespace-only `COTAL_SECRET_STORE` is now refused when the manager or the delivery daemon is constructed, with the message that names the variable. `injectedSecretStoreIdentity` reads the coordinate through `parseSecretStoreIdentity`, the parser the store challenge answer goes through, so the start-time check and the delivery-admin rail agree on what a blank coordinate is. Before, a value such as two spaces passed at start and was refused later inside the challenge, in a message that did not name the variable.

## 0.97.1

### Patch Changes

- aa8d11e: `epWatchEvents(...).stop()` settles when its connection closes mid-drain, the same way `serveEndpoint(...).stop()` does since 0.97.0: nats-core settles a drain on the server's PONG and rejects no pending flush when the connection closes, so a stop racing the connection's close hung. The drain is now bounded by the connection's own `closed()`, and a stop on an already-closed connection settles instead of rejecting.

## 0.97.0

### Minor Changes

- 624e71f: Add `authorizeGuestServeGrant`, the guest-side reconstitution seam SPEC §13.6 calls for: a service that registered through the service door turns its parsed `credential` result and its own embedded contract closure into the process-local serve grant `serveEndpoint` consumes, with no store access. It proves the binding before it brands: the witness names the pinned account, the access bearer's EdDSA signature verifies under the pinned issuer's published key and its closed claims name this issuer, space, owner, the serve duty and exactly this witness, the host's closure set and artifacts are the embedded ones byte for byte, and every closure verifies as manifest and root. The store-backed `authorizeServeGrant` and the host-only `authorizeTrustedServeSnapshot` are unchanged; the §13.7 surface read `authorizeServeGrant` runs is one function now, shared with the seam.
- 030fba8: `ServiceEndpointRenewal.credential()` answers `ServiceEndpointCredential`: the validated `credential` result without `renewalProof` and `renewalExpiresAt`, which never leave the source, as a copy per caller. `authorizeGuestServeGrant` takes that type; it reads no renewal field. `credential()` is a required member of the interface, so an out-of-tree implementer adds it.
- 9c193e5: Add `credential()` to `ServiceEndpointRenewal`: the same single-flight pull as `bearer()`, answering the whole validated `credential` result (the witness, the host-authorized snapshot and the access bearer) a guest hands to `authorizeGuestServeGrant`. `bearer()` now delegates to that one pull, so concurrent `bearer()` and `credential()` calls share one request under the same persisted activate and renew ids, and an ended or closed source refuses both the same way with nothing sent. The stock source in `@cotal-ai/auth` implements it; no extra request or renewal loop is added.
- a5b5731: The service endpoint authority's `GET` answer now carries the issuer identity a guest verifies its access bearer under: `issuer`, the exact `iss` the context mints, and `keys`, the public Ed25519 coordinates of the set `GET /jwks` publishes. `parseServiceAuthorityInfo` reads them, when answered, as a closed, bounded record, and the auth provider's `serviceEndpointInfo` returns them from the registered space's pinned authority URL, tenant path included, so a service passes `serveAuthenticityOf(info)` to `authorizeGuestServeGrant` as its authenticity, built from the door's own context. A door that predates the identity still parses, and a guest that needs it refuses to serve. Every key is checked as a canonical full-order Ed25519 point on the door, in the parser and in the seam, so a small-order key cannot make a signature no private key produced verify. The serving smoke now brands a live credential through the seam against the real door and refuses it under another key for the same kid.

### Patch Changes

- ec7dbfc: The service door admits the schema closures a registration's commands reference. A registration may submit, with its cluster closures, the closure of each `inputDigest` and `outputDigest` its commands name; a submitted one is admitted only whole (its manifest at that digest, its root and every member present, and the bundle recompiling to that closure digest) and is published with the cluster artifacts, so a service registering through the door publishes its schemas the way an in-process registrant does. A registration that submits only its cluster closures is admitted as before and its persisted body and replay are unchanged. A hosted context with service endpoints publishes the canonical void closure (manifest and schema) create-only when it opens, under an effect scoped to exactly those two artifacts, so a payload-free command resolves against it whether or not its registration carried it. `@cotal-ai/core` exports `parseClosureManifest`.
- 352bbe7: The service authority's published keys are checked as canonical full-order Ed25519 points on the door, in `parseServiceAuthorityInfo` and in the guest seam, so a key of small order or non-canonical encoding is refused rather than letting a signature no private key made verify. The info parser accepts a door that predates the issuer identity, answering the four account fields alone, so a newer client and an older door no longer refuse each other; `serveAuthenticityOf(info)` builds the seam's authenticity from the answer and refuses when the identity is absent. The door refuses to publish more than 16 keys.
- d03c223: `serveEndpoint(...).stop()` settles when its connection closes mid-drain. nats-core settles a subscription drain on the server's PONG and rejects no pending flush when the connection closes, so a stop that raced the connection's close, or ran on a closed connection, never settled. Each drain is now bounded by the connection's own `closed()`, and in-flight handlers are still awaited before the stop reports stopped.

## 0.96.1

No changes in this release.

## 0.96.0

### Minor Changes

- 083205e: Add `AuthProvider.serviceEndpointRenewal`, a renewal source for one registered service witness that a long-lived service endpoint passes as its bearer function. The first pull activates and later pulls renew, replaying one persisted request per operation, so renewal never exhausts the instance's request bound. An outage, a missing sign-in or a store failure is reported as `unavailable` and retried with the same request, and an expired renewal proof reactivates on the signed-in login under the same request; a revocation, expiry of the root or approval, or other denial from the space ends the source. Tokens leave only through `bearer()`.

## 0.95.2

No changes in this release.

## 0.95.1

No changes in this release.

## 0.95.0

No changes in this release.

## 0.94.7

No changes in this release.

## 0.94.6

### Patch Changes

- 520c66b: The `@cotal-ai/core/secret-fs` subpath no longer exposes `__setPublishLinkForTest`, the test-only seam that replaces how secret files are published. The subpath now serves the same secret and private-record writers the package root exports. `EMPTY_CONVERSATION_SELECTION` is frozen down to its arrays, like core's other exported collections.

## 0.94.5

No changes in this release.

## 0.94.4

No changes in this release.

## 0.94.3

No changes in this release.

## 0.94.2

No changes in this release.

## 0.94.1

No changes in this release.

## 0.94.0

### Minor Changes

- 1caaf63: Add explicit standalone-broker payload bootstrap for service caller policy. Hosts supply fresh VARZ-only SYS observer credentials through a broker-owner helper, and broker configuration accepts an explicit maxPayload without changing its default. Assertions bind actual broker configuration, stream limits and the genuine plane claim. Caller issuance rechecks live evidence, exact assertion and effective authority before release, refuses stale prior-plane appends, and drains owned observations before shutdown. Clusters, gateway and leaf configurations remain unsupported. No production configuration is changed automatically.

## 0.93.0

### Minor Changes

- e27c44c: A new Claude app conversation identity now needs a person's approval before anything is issued.
  
  `cotal app-identity provision` sends a new request only to a signed-in mesh whose authority advertises connection approval v1. Until the person approves it in the authority's signed-in web page, provision answers `{"ok":false,"pending":true,"requestId","approval":{"id","url","expiresAt"},"proposed"}` with no credential, secret or path, and nothing is issued. Provisioning again sends the same saved request and secret. Once approved, the grant is exactly what the person approved, which can differ from the request. A denial or an expiry drops the request, and the next provision asks again. A model's tool arguments or a client flag never approve one.
  
  A mesh with static credentials, an open mesh, and a signed-in mesh whose authority this machine holds have no approval page, so provision now refuses on them instead of opening an identity. A host without connection approval is refused before any authenticated request, including one without a selection. Identities issued before this change keep working: a saved signed-in identity resumes exactly, and `retire` still removes a static identity an earlier version opened. A request an earlier version saved but never got issued needs the person's decision like a new one, in provision and in recovery.
  
  Provision accepts `--require-approval`. Approval is required with or without it. A caller passes it so that an earlier CLI, which opened identities without approval, refuses the unknown flag before doing anything.
  
  Every identity still sends and receives direct messages and publishes its own activity on its own event channel. A request without a selection proposes nothing beyond those.
  
  Core exports the approval types `ConversationProposal`, `ConversationApprovalPending`, `ConversationApprovalDecision` and `ConversationPending`, the constant `EMPTY_CONVERSATION_SELECTION`, and the parsers `checkConversationProposal`, `checkConversationApprovedSelection`, `checkConversationApprovalPending`, `checkConversationApprovalDecision`, `checkConversationPendingAnswer` and `conversationApprovalRefusal`.
- 69b0538: A signed-in native Claude Code conversation can now ask for channels, a role and capabilities within the person's own grant.
  
  `cotal_connect` in a native Code session takes proposed `channels` (read, or read and post), a `role` and `capabilities` (`spawn`, `run`). The person must review, edit and approve the permissions in Cotal before a new connection is issued. The approved set must stay within their current access, and the returned grant must match that approved set, not the proposal. Unsupported or refused requests never fall back to baseline or broader access. A remote mesh must advertise selection v1 and connection approval v1. The authority may refuse a capability it does not support; endpoint selection is unavailable in v1.
  
  A connection is offered the tools its own grant can use: spawn, despawn and the persona tools with `spawn`, `cotal_run` with `run`, and `cotal_reconnect`. Manager calls exchange the conversation's own secret for a manager-call view. A conversation is not a managed seat, so a self-despawn refuses instead of stopping the app, and `cotal_yield` is not offered.
  
  Core exports `conversationSelection`, `checkConversationSelection` and `conversationGrant`. The gateway gains `NATIVE_GATEWAY_TOOLS`, `GatewayOptions.tools`, `GatewayOptions.selection` and `GatewayConnection.tools`. `cotal app-identity provision` takes `--selection <json>`. The hosted gateway's tool set is unchanged.
- 6703917: Connect personal native Claude conversations to signed-in meshes with separate identities, real lifecycle and own-event publication, durable request recovery, and exact-lifecycle retirement. Bind native wake readers to their conversation while retaining immediate idle and busy-boundary delivery. Capture lifecycle metadata through ordinary command hooks so the native connection does not depend on intercepting the built-in guard's protected events. Keep notification presentation off protected notes and skill output while retaining native sender attribution.

## 0.92.2

### Patch Changes

- 43a5715: The membership feed no longer warns "CONNZ sweep omitted our own rw connection" when the sweep ran while its own data connection was reconnecting. Adopting a renewed rw credential reconnects that connection in place, and a sweep inside the reconnect cannot see it. That sweep still keeps the last membership, and the connection's return polls again. The warning remains for a sweep that misses the connection while it is up.
- 736207e: `cotal spawn --foreground` on a remote user-auth mesh with no sign-in now exits 2 with `AUTH_REQUIRED`, before any request is sent. Before, it was reported as an unknown outcome (`OPERATION_UNKNOWN`, exit 3), which told a script the agent might have been provisioned. Any failure after the provisioning request, an endpoint 401 or 403 included, is still an unknown outcome.

## 0.92.1

### Patch Changes

- 5a0b741: A broker probe now reports `auth-required` when the broker's greeting asked for auth and the connection was then reset during the handshake. On Windows that reset can discard the broker's authorization error, so `cotal who` against a running auth broker with credentials it rejects said the mesh was not up and suggested unregistering it. The verdict is marked as inferred: it changes the message, but it never removes a registry record and does not verify a `cotal meshes add` registration.

## 0.92.0

### Minor Changes

- 1db940e: Add authenticated cooperative workflow cancellation through the manager endpoint. The original caller can cancel under a live issued generation; signerless hosts also verify interactive owner or admin authority through the issuing host. Replies distinguish the durable revocation marker from an observed local drive outcome, preserve unknown write outcomes and retain the first marker. Read-only status inspection remains available after revocation without permitting new drive or checkpoint-answer authority. The run show view displays revocation separately from recorded state and returns a partial result with exit 4 when the marker cannot be read, in human and JSON output.

  Breaking: embedded RunHostDrive implementations must supply cancel(reason) separately from release(reason). Both language engines and the worker bridge propagate cooperative root cancellation. This does not preempt external tools, stop agent processes or prove resource cleanup. No new CLI or MCP convenience command is added.

- f276a46: Add distinct keyed workflow submission and caller-confined status contracts, immutable admission-store bindings, bounded original-callback admission attempts and pinned client helpers. Advance the manager cluster to revision 35 for the two new commands. Preserve legacy run-start behavior and retain incomplete submissions without later repair.
  Keyed requests carry a deadline of at most 30 seconds, measured on the receiving process's
  monotonic clock from the new `EpServeContext.receivedAtMonotonicMs`, with the caller's authority
  expiry checked on the wall clock. Launch capacity is reserved before the binding, an unfingerprintable keyed request no longer stops the issuer's observation reader, and
  the client helpers refuse a reply for other submission coordinates.
- 588a5a7: Add an explicitly granted, exact-Manager `vitals` command for current CPU, memory, and local filesystem capacity.
- b3441b1: Breaking: a service endpoint authority status query now names the operation it reads, `target: { kind: "operation", operation, requestId }` with `operation` one of `register`, `activate`, `renew`, `ready` or `revoke`, through the exported `ServiceStatusTarget` type. The old `{ kind: "operation", requestId }` no longer parses, so code that builds `ServiceAuthorityRequest` status queries or calls `parseServiceAuthorityRequest` on them must add the operation.

  The service endpoint authority route of a context opened with `serviceEndpoints` (still off by default, no CLI flag) now registers and serves an approved service. Once the owner's assignment is approved, the same register request publishes its contract artifacts and runs the native registration barrier, and answers `registered` with the witness and snapshot; a replay of a completed register answers from its registration stamp without another barrier. Activate (IdP or renewal proof) lands the activation fence and returns an access bearer of at most 60 s and a renewal proof of at most 24 h, never past the native root or approval; renew (renewal proof) returns fresh material; ready (access proof) records the service-reported status. Each of these requests first proves its caller, resolves the caller's own assignment and persists a nonsecret request intent before any effect, with at most 64 distinct requests per instance; a changed body under the same request id is a conflict. A register request id stays bound across both phases to the body and proposal it was admitted with, and material that cannot be minted before its expiry answers 503, so the replay mints it. Status reads the instance or any of these operations under a fixed precedence and answers 503 rather than guess. The context also composes the native service callout, so a current service's access bearer connects to the broker. Commands declaring a governed trait are refused as unsupported. Revoke, the Describe view, caller policy, terminal retirement and restore stay unsupported.

### Patch Changes

- 88cc5a1: Fix the backup and restore journey. A full restore now starts: the delivery daemon binds the fanout and reader durables a restore recreates at their recorded start sequence, and still refuses a durable that differs in any other setting. When a delivery daemon that `up` launched exits, the error quotes the failure the daemon logged and no longer blames a lost lease, and a failure on a root that holds a restore or preserved cut never suggests `clean store`. A restore with no preserved cut refuses before it takes the maintenance lock and leaves no state, and `up --restore` refuses the same way instead of reporting an unknown outcome. `up` refuses to take over a space name whose root holds a maintenance journal, whose root or journal cannot be read, or whose recorded root is not an absolute path, and says when it takes over another root's dead registration. A recorded root matches only by the folder it resolves to on disk, so a path that names this root only as text, through a link behind an unreadable folder, keeps its name. A root counts as gone only when it no longer exists or is not a directory, and a readable root with no maintenance journal also gives up its name. These refusals end `refused` with exit 2 on both the controller stack and the retained launcher, with the reason and the next step, where they used to end as an unknown outcome with exit 3. Restore failures, `cotal status` and the recover and cleanup refusals show the `restore-<uuid>` attempt id and the next step for its state. A detached `up` from the machine home names `cotal down --preserve-state`, which is the stop that works there. `backup create` refuses before any claim with the reason and next step, and a destination that already exists is a `CONFLICT` refusal. `backup verify` names the file that is missing, undeclared or does not match its declared size and SHA-256.
- 88cc5a1: Settle a crashed or failed controller stack from process evidence instead of wedging its root. A bare `up` or `down` now takes the root's maintenance lock, records a member whose pid and start time are gone as failed, settles an earlier `up` or `down` that never recorded its outcome, and continues with an `OPERATION_SETTLED` warning. A live member is kept; a member whose process cannot be established, or one with an unconfirmed stop, refuses `LIFECYCLE_BLOCKED` with the exact `service status` command. Another holder of the lock is a known refusal that names its pid.

  A manager stop that was published and never confirmed keeps its record `stopping` under that request, also after the process exits. After a `down` that ends this way, the next bare `up` or `down` refuses it and names the instance and the request. `service start`, `restart`, `stop` and `remove` refuse it too, a start before any readiness probe or record write, and its exit is never settled as a crash, also when an earlier release left the record `unknown`. A request file that does not read as its launch's own is reported as an unknown publication. An `up` that redefines a member journals the replacement's instance and launch request before it retires the old instance, and the new definition's revision before the launch, so the next bare `up` or `down` after an interrupted redefinition adopts that replacement and refuses any other record.

  `down` is idempotent: a member already gone is recorded as stopped without loading its adapter or credential. `down --dry-run` exits 0 and lists members in stop order. When the manager is live but the broker is not, `down` refuses before any stop and names `cotal up --space <space>`, from a managed seat's shell too. A foreground `up` releases its terminal when another command stops the stack.

  A first `up` binds the recorded broker address before launching, and a busy port refuses `CONFLICT` naming the address and bind error. A member that exits before readiness is recorded as failed with its exit code and log command. `space create` prepares a controller root again after a completed stop and `space forget`, so the remedy a refused `up` names works.

  `ps` on a `--no-manager` stack refuses with a plain message. `status` shows a controller stack's members instead of legacy process rows and offers `cotal up --root <root>` when the stack does not answer. A legacy component name on a controller stack names its `stack-` member. The broker stop refusal names its dependants. `reset space` names the path that fails its scope check, and its receipt lists each path once. The manager's delivery-aware marker is written owner-only whatever the umask, never through a symlink and only into a file the user owns.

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

- 5c85ef3: The command line resolves, validates and explains a command before it does anything. A usage error (an unknown command, an unknown flag, a missing value, or a first word a command does not declare as a subcommand) now exits 1 before the built-in connectors are seeded or any configuration is written. Before, every command but help reconciled the connector store first, so a mistyped flag installed the connectors and only then printed the refusal.

  - Bare `cotal` names the selected space, lists the common commands and points a machine with no selected space to `cotal setup`. It starts nothing.
  - `cotal help [command] [subcommand] [--all]` prints the command list or one command's or subcommand's help; `--help` and `-h` print the same. `cotal version` prints the version, as do `--version` and `-V`. Breaking: `-v` no longer prints the version and is refused; it is reserved for `--verbose`.
  - Commands can declare aliases, subcommands with their own aliases, structured outputs and examples. This release adds `sp` (spawn), `a` (attach), `s` (status), `r` (run), `x` (ext), `h` (history) and `cotal ext rm`. A word is never matched by prefix. The registry refuses a name or alias another command already claims, and `cotal ext add` refuses an extension whose name or alias an installed extension claims, naming both.
  - Completion resolves an alias as dispatch does.

- 5c85ef3: `down --preserve-state`, bare `up`, `backup restore` and `up --restore` gain a controller-owned route, described below. This release refuses that preserve, backup and restore before any effect; the route returns in a later release.

  The preserve first runs the scope check bare `down` runs, so another live service instance in the space, a legacy pidfile process or a shared broker address refuses before any effect, and a retry of a committed cut checks again before any further stop. It then proves, with no effect, that the stack's manager instance serves the preserved-exit stop contract; an older manager refuses before any stop. It stops the manager with a preserved-exit request that retains its agents, then auth and the broker, and records each member's own stop receipt in the cut. A preserved manager, and one launched for a resume that has not committed, still answers `status` as a counted read, so the preview and resume readiness can attribute it.

  Bare `up` resumes a ready cut through its recorded members. Each start is journaled before it is made, a member whose earlier launch is unproven holds, and after the manager commits only the manager starts again, once its exit is receipted, with the commit token as a protected file.

  A controller restore keeps the broker definition for the preserved store's own path. For another `--store-dir` it journals and then writes an attempt-owned broker configuration and points the definition at it; the broker starts as a new journaled instance and the cut's old broker record is removed once the restore is active. Rollback returns the definition to the original configuration as a new revision before the store, and any unattributed revision holds. Backup and restore also require the broker configuration to match the cut launch's recorded digest. A settled active controller restore no longer fences controller `down` or `up`, including `up --no-manager`, or the broker and manager services; `down` and `up` name it in their receipts. While any other maintenance journal is held, the manager service launches only a resume or restore attempt's own journaled manager start, as the broker service does, and a broker or manager `service restart` whose start would be refused refuses before it stops anything. `down --preserve-state` and `team boot` still refuse an active restore and now say why: a new cut needs the restore journal retired with `backup cleanup-fallback`, and a team boot never resumes a stack whose manager already ran.

  On a controller root, backup, reset store and reset space count a stack member as running unless its process is gone with its own stop receipt. `@cotal-ai/core` exports `brokerJetStreamBlock`.

- 5c85ef3: Bare `cotal ext` (and `ext list`) writes one structured document with `--json` and a plain report with `--plain`: `result.root` is the install prefix and `result.items` the installed extensions. This replaces one JSON line per extension. `--json` and `--plain` on the other `ext` subcommands are refused with `USAGE_INVALID`, and `ext root` stays a raw path.

  A subcommand can declare its own structured outputs (`Subcommand.outputs` in `@cotal-ai/core`). The kernel reports a form by the 0 to 5 exit table only when that form declares a JSON output, and help prints each form's own `structured output` line, so `ext add`, `ext remove` and `ext seed` keep exiting 1 on any failure.

  Add `cotal docs [<page>]`, the installed version's own protocol and CLI docs, offline: bare `docs` lists the pages, a page prints its Markdown, `--search <query>` shows the best-matching sections, and `--refresh` also tries the version-pinned copy on docs.cotal.ai and says which copy it served. `@cotal-ai/connector-core` exports the docs reads it uses (`docsIndex`, `readDocsPage`, `searchDocs`, `capSection`) through a new `./docs` subpath, so the bundle loads only when `docs` runs.

- 5c85ef3: `cotal history [<channel>]` reads the newest retained messages in the selected space within the identity's read grant, newest last. `--limit` bounds the read (default 50, at most 1000); `--since` (a time, an age or a stream sequence), `--from` and `--grep` filter that window, and `--dms` adds DM history for an identity that may read it. The result names the chat stream's per-sender retention limit and each sender at it, so a short history is never shown as complete, and each channel's replay policy for new members. `--follow` keeps listening; with `--json` it writes one stream record per line, a snapshot, then one event per message, a gap after a reconnect, and an end record. A channel the identity may not read is refused with `PERMISSION_DENIED`, and a part that could not be read makes the run `partial` (exit 4). `history clear` purges the whole selected space after a confirmation, or with `--yes` in a script. Extra channel names and read filters are refused before a purge; `--dms` remains an explicit extension.

  `CotalEndpoint.multiChannelHistory` now also returns each message's stream sequence, `chatRetention()` reports the chat stream's per-sender and age limits with each sender's retained count per channel, and `channelReplayPolicy(channel)` reads a channel's effective replay policy from the registry.

  `--since` rejects ages outside the supported date range and sequences that cannot be represented without rounding, before connecting. They are usage errors, not unknown outcomes or silently rounded cursors.

  `CotalEndpoint.channelHistoryPage` reads a newest window through a lifecycle-pinned, single-channel CHAT consumer. Native user-auth history uses that grant without enrolling the human CLI actor in delivery or publishing an ACL mirror. Concurrent readers wait for broker cleanup within bounded read budgets and never delete the shared consumer by name.

  A connected history read that times out or is cut short reports `OPERATION_FAILED` (exit 5) with its target, not an unknown mutation outcome. Permission and usage refusals keep their existing codes.

- 5c85ef3: The manager contract moves to revision 33. While preserved, `status.stopImpact` reports the preservation attempt and inventory digest. A preserved-exit stop request names that binding with `withAgents: false`, and the manager accepts it only when fully preserved and quiescent, returning `preserved-exit-returned`. The open-space local receipt keeps its earlier shape. Each serving manager child writes a protected served-contract file before its serving receipt, so a controller can prove which contract that exact instance serves. New launches pass the resume commit token as a protected file named by path and digest; the deprecated `supervise --resume-commit-token` input stays accepted. The native manager child takes only the file form. The broker service admits the maintenance work a controller-custody attempt records, and a controller resume names its broker with `--name`. Core exports `recompileContractClosure`.
- 5c85ef3: `cotal ps`, `cotal models` and `cotal runtimes` write one structured document with `--json` and a plain report with `--plain`, and exit by the structured outcome table. A read that could not read part of what it was asked for, such as a manager that did not answer a census, is `partial` and exits 4, with a warning naming each part it could not read. A mesh a structured command cannot resolve or reach is refused before any request with a stable code (`TARGET_NOT_FOUND`, `TARGET_UNAVAILABLE`, `AUTH_REQUIRED`, `PERMISSION_DENIED`, `DEPENDENCY_UNAVAILABLE` and others) and exits 2, and under `--json` that refusal is one envelope. The user-auth provider names why it could not issue credentials (signed out, service unavailable, refused), so that refusal carries the right code. `cotal version --json` with an unreadable extensions manifest is now `partial` and exits 4. A connector's `listModels` can return `unavailable` with a reason when its install has no catalog to list; the manager then reports it `supported: false` instead of a failed read, and OpenCode 2.x does so instead of failing `cotal models`. An installed connector the manager cannot load makes `cotal models` partial with its load error, and a home folder reached through a symlink is no longer read as a project with a stopped mesh.

  Breaking: `cotal ps --json` writes one envelope whose `result.items` are the manager rows, instead of one row per line. An incomplete manager census exits 4 instead of 1, and a mesh `ps` or `models` cannot reach exits 2 instead of 1. The human reports of `ps`, `models` and `runtimes` are tables, and `ps --wide` prints one record per seat. See the upgrade notes.

- 5c85ef3: Read commands no longer install or refresh the built-in connectors and the web dashboard before they run. A command or subcommand declares that it only reads with `reads` (a new optional field on `Command` and `Subcommand` in `@cotal-ai/core`), and the dispatcher skips the seed for it: `status`, `ps`, `who`, `whoami`, `models`, `runtimes`, `history`, `docs`, `endpoints`, `describe`, bare `space` and `space show`, bare `config` and `config get`, and bare `ext`, `ext list` and `ext root`. Installed extension commands keep the declaration through caching and lazy dispatch, including bare reads. Every other command still seeds first, so the first such command after an upgrade refreshes what is installed. The CLI never imports a built-in installed at another version than its own; it names the package and `cotal ext seed` instead. On a fresh machine `status` points at `cotal setup` for the connectors.

  Breaking: a read run right after an install, such as `cotal ext list`, no longer installs the built-ins. Run `cotal ext seed`, `cotal setup` or any command that is not a read. See the upgrade notes.

- 5c85ef3: Add static-mode chat session admission. A static manager serves `chat-session-open` and `chat-session-retire` (cluster revision 34): it draws a `chat_` alias and a fresh nkey identity, provisions the session over the native static activation with a spawn's three channel lists under a spawn's rules, and mints an agent-profile leaf with no role, capabilities, endpoint rows or issuance, expiring within 900 seconds with no renewal. The manager writes the leaf's credential ledger row itself before it leaves the process. The reply carries no credential in the clear: the leaf is sealed to a one-time curve key the caller sends as `sealTo`, bound to the space, the admitting instance and the reply's fields, so a generic invoke, an agent or a browser sees only ciphertext. Retirement runs the static terminal and refuses any alias, instance, uid or actor it did not admit. It marks the credential's ledger row revoked and verifies that the session's principal has no live connection, but a static mesh cannot revoke the leaf itself, so a copy of it still connects until its expiry. The admitting manager retires each session it admitted at that expiry when nothing retired it sooner, retires every session it still holds when it stops without preserving its state, and its startup sweep leaves alone a session it is admitting or holds. Only operator instruments carry the two command rows. An ordinary spawn now refuses names that start with `chat_`. The workspace exports `mintControlInstrument`, which mints a control-caller instrument for a target the caller already resolved. Core adds `sealJson`, `SealRecipient` and `isCurvePublicKey`, one-time sealing over the existing NATS curve keys. The CLI gains the static chat adapter, which opens the sealed reply once and checks every bound field, keeps the leaf in memory, mints every manager call from the target it was opened on, and retires at the admitting manager instance. The CI suite list gains the two new smokes.
- 5c85ef3: Add a read-only auth-provider server preflight and require it before a controller user-auth stack writes state. Validate the first IdP requirement, existing pin and first-enable JWKS through the native provider, without provisioning, pinning or granting authority. Refuse missing or unreachable IdPs with a typed cause and remedy before maintenance or trust creation, and repeat authoritative checks during preparation.
- 5c85ef3: Wire user-mode chat sessions end to end below the command surface. The auth service admits a session per holder hash under the person's own `cli` grant, serves `/chat-session/open`, `/chat-session/bearer` and `/chat-session/retire`, re-checks the session, holder index and pinned grant before and after signing each bearer of at most 900 s, mints the plain agent leaf for a chat principal at connect, and sweeps, retires and compacts sessions. The auth provider implements the three optional chat methods and keeps each session on the route its open resolved; an open may name the IdP and exchange position the caller resolved, and the provider refuses any other. The CLI gains an internal user-mode session factory over a real endpoint.
- ef78ab0: Add a DM-only consume mode to `CotalEndpoint`. With `dmOnly: { handler }`, an endpoint whose credential grants only its own DM durable binds that existing `dm_` durable and reads nothing else: no presence, channel registry, channel subscription, delivery durable, history or JetStream account lookup. A missing durable fails start with `DmDurableMissingError` (`dm-durable-missing`) and a refused bind with `DmBindRefusedError` (`dm-bind-refused`); the durable is never created and no other credential is tried. Messages pass the existing sender check before the handler, which runs one DM at a time. `stop()` resolves after the running handler settles and the connection closes, and throws when either cannot be proven. A copy the client received after `stop()` began or after a reconnect replaced the connection is left unacked for redelivery, and an ack on a closed connection throws.
- a263632: Add the `dm-reader` exchange view and the purpose-bound IdP proof it rides. An embedding can now read one user's own DMs with a credential that holds only that user's DM durable. The callout mints consumer info, next message and ack on the user's own `dm_` durable plus its connection inbox, and nothing else; core gains the matching `dm-reader` profile. The view is loopback-only and needs no ledger scope. It is exchanged only for a proof on the new `dmReaderAudience` IdP pin field, which must differ from `audience`, carrying `purpose: "dm-reader"` and the requested actor, the actor's current lifecycle and this space. The bearer and its broker connection expire no later than the proof.

  Breaking for embedders that put a `purpose` claim on ordinary IdP tokens: the ordinary verifier now refuses any token carrying `purpose`, at every door that takes a human proof.

- 5c85ef3: Record managed-grant custody and serialize ledger reads, decisions and writes in one synchronous transaction. Bind conditional revocation to the lifecycle and custodian, preserve legacy row reads without adopting them, and define the lease-first optional retirement-only composition. Full recovery authority is not enabled.
- bb14d28: `startMembershipFeed` now accepts a source for `observerCreds`, as it already does for `rwCreds`. The feed renews the observer at 75% of its lifetime, proves each candidate on a throwaway connection before the observer connection presents it, and refuses a candidate whose issuer or permission scope differs from the first read. The delivery daemon reads the observer through its secret store, so a host that re-mints it under the same system signer keeps the feed running past the old expiry. A static string keeps today's behavior.

### Patch Changes

- 5c85ef3: `cotal up` writes the authenticated broker configuration `server.conf` owner-private (0600), and creates `.cotal` and the broker store owner-private (0700), whatever the umask. Under a group-writable umask the stack's own broker preset no longer refuses the files `up` just made. The broker, auth service and delivery logs are created 0600, and the pid, identity pin and manager marker records `up` writes are created 0600. A private file written in place, through `writeSecretFile` or the new `openPrivateAppend`, is never opened through a symlink: on POSIX a symlink, a non-regular file or a file another user owns is refused with `EPERM` and left unchanged, and a file the user owns is set to 0600 through the descriptor before it is truncated or appended to. Windows keeps a mode-0600 open with no owner check, and its ACL hardening is unchanged. A refused service path now names the option, the path that failed, and its owner and mode, and a group-writable ancestor is named instead of the path below it. The text failure report shows a wrapped cause's detail as one line. The whole-stack failure hints name `cotal service --space <space>`, which lists every member with no definition name needed, in place of a bare `cotal service status`.
- 5c85ef3: Keep create-only private temporary filenames independent of the destination basename so long native service phase records can be published without exceeding the filesystem component limit. Preserve exclusive temporary creation and atomic no-replace hard-link publication.
- 5c85ef3: Process records never write through a symlink. `@cotal-ai/core` adds `writePrivateRecord` and `createPrivateRecord`, which take `writeSecretFile`'s private open without its Windows ACL step. The manager's delivery-aware marker and a pid identity pin are rewritten with `writePrivateRecord`, so a symlink at either name is refused with `EPERM` and left unchanged. The pid, pin and bridge temporaries `writePidPair` publishes are created with `createPrivateRecord`, exclusively and owner-private, and only the temporaries a call created are removed afterwards.
- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.
- 5c85ef3: A broker-refused manager call no longer claims a cause the broker did not report. It keeps the refused subject, instance and not-executed outcome. On a user-auth mesh a refused ps or slots read adds the documented admin-scope requirement and points to cotal auth grants. Grants, routing and the refusal itself are unchanged.
- 28ae779: Deliver incoming local-mesh messages through Claude Code's native plugin hooks, including supported Desktop Code sessions, without special launch flags. Surface busy notifications at a main-conversation boundary instead of waiting for the whole turn. Preserve plugin attribution, respect native Stop, and reoffer unread wakes when the local reader restarts. Idle wake notifications display as a compact, expandable Cotal indicator. Setup can use Desktop's bundled Code executable and records Node's absolute path so the app needs neither a separate terminal CLI nor Node on its PATH.

  Refresh existing Claude messaging and skills plugin registrations during updates and ordinary first use after an npm upgrade. Preserve disabled settings and check the resolved payload rather than only the marketplace copy. A missing native runtime refuses the upgrade without accepting a stale generation. Allow an update after configure-only setup when the local project has no manager or broker running. Use provider readiness through the public setup entrypoint, including Desktop-only installations. Probe native executables only at an explicit availability or action boundary, with bounded timeouts, so a broken unrelated Claude command does not block connector registration, seeding or another harness's setup. Report a partial setup if the selected harness loses readiness before an action, rather than silently skipping it.

## 0.90.1

## 0.90.0

### Minor Changes

- 88ab21e: Refuse ordinary lifecycle mutation and connect paths for immutable service UID custody, including stamped-root retries and activation recovery. Preserve ordinary reservation records and keep service issuance, cancellation and retirement unavailable until their separate authority prerequisites are implemented.
- b928aaa: Add immutable local scoped-Describe receive context and complete-envelope fingerprints, plus an explicit bounded read-only service Describe client contract. Define closed service-authority contracts, provider HTTP client hooks, host control types, registration-bound access and renewal primitives, native service gate approval guards and credential-root access checks, native caller-policy storage, create-only application-service name bindings and caller-capability policy checks. Add focused transport and structural checks and document the read-only serving-grant reader. Native service registration remains unavailable until host lifecycle support is implemented.

  Keep create-only native authority writes closed over deleted key history, including concurrent caller-policy creation and pending service gates.

  Bind service serving-issuance evidence to broker connection coordinates and verify it after the native gate CAS.

  Add a host-only service-callout mint seam with principal attribution, a separate client inbox nonce and an original fixed expiry.

  Bind native service issuance receipts to the registered witness and epcred connection, and retain expired evidence until qualified retirement.

  Compose an optional sealed native service callout with current root authorization, registered serving grants, connection-bound receipts and fixed-expiry encrypted responses. Production registration and lifecycle wiring remain unavailable.

## 0.89.0

### Minor Changes

- dc458a4: Add a host-only, short-lived account census credential and a bounded pinned-server connection reader. The credential grants only one account's CONNZ request and account-qualified replies. Incomplete observations remain unknown; the reader does not grant eviction or prove terminal retirement.
- bab4ca8: Add explicit bounded diagnostic pages for native run inventory, preserving legacy list requests and existing permissions. CLI and MCP callers can continue a pinned scan without a full-list reply or an absence claim.

## 0.88.0

### Minor Changes

- cb09213: Presence can carry `runtime: { id, startedAt, source: "endpoint-process" }`: the OS process holding the mesh connection reports its own start from `performance.timeOrigin`. Each process and lifecycle scope has its own opaque id, stable across status, activity, heartbeats and in-process reconnects. Endpoints in the same process share its start even when their lifecycles register later. The value does not date a separate parent, model harness or lifecycle. Runtime-only changes notify presence observers. Older publishers omit the field, which means unknown.

## 0.87.0

### Minor Changes

- e84b6c6: `@cotal-ai/core/browser-control` now opens a Manager caller in a strict-CSP page. `openBrowserManagerCaller` opens one connection for one explicitly selected Manager instance with the person's own `manager-caller` bearer: it checks the bearer's space, principal, lifecycle and instance before dialling, reads the issued caller, pins the describe to the instance and uses the host's generated contracts. It never reconnects on its own; `reopen` re-checks every pin. `followGoal` submits a goal once under the host's persisted envelope id and runs the stock goal follow; `reconcileGoal` reads an accepted goal back through `goal-result`; `verifyGoalResultFact` checks the fact with Web Crypto. Nothing retries, and an accepted goal is never submitted again. To share the follow, it moved into a module without transport-node and takes the host's fact verifier (`submitAndFollowGoalWith`), and the goal-result shape checks moved out of `endpoint-action`. The goal follow, at the package root and in the browser, now settles a goal from live progress only on a terminal whose subject names the instance and epoch that accepted it and the same goal as its body. Any other terminal, such as one another Manager publishes under its own instance, settles nothing and prompts one read of the goal's record, and a read fact committed by another instance is refused. The package root's `submitAndFollowGoal`, `parseGoalResultFact`, `GOAL_TERMINAL_STATES` and `epGoalProgressGrantRow` keep their names and signatures.
- c06cf5b: History reads on observer and admin credentials no longer leave consumers behind. `channelHistory`, `multiChannelHistory` and `dmHistory` used to read through nats.js ordered consumers that these profiles could not delete, so each read left two or three consumers for five minutes. A dashboard polling history filled the stream's consumer limit, and every later read failed with "maximum consumers limit reached". The reads now use the connection's own reader names, `hist_<readerId>_<n>` with `n` in `0..7`, and delete each reader when its step ends. A static credential's `readerId` is its nkey. Under the auth callout it is the server's id and the client id the server assigned the connection, so a client cannot claim another connection's readers by choosing its inbox nonce. A connection runs at most eight history reads at once per stream, and a read past that waits for a free name. A consumer found under one of the names is never deleted, and a create that returns an existing consumer is never read through; the read moves to a free name.

  The observer profile gains `$JS.API.CONSUMER.DELETE.<CHAT>.hist_<readerId>_<n>` for those eight names, and admin also gains them on `<DM>`. Each row names one consumer of this connection and no other. Breaking: a static observer or admin credential minted before this release has no such row, and a current client's history read on it fails and says to remint it. Remint those files, and upgrade the auth service before or with the hosts that read history on a user-auth mesh. The auth callout's `permissionsFor` hook now receives the connection's reader id as a third argument, and the function `calloutPermissions` returns requires it.

- 0f92fa4: A person who may spawn on their own Manager can now read what a launch there needs. A `manager-caller` view whose actor holds `spawn` carries the Manager's `status`, `models` and `resolve-cwd` commands on its one pinned instance. Before, those reads needed `admin`, and no view carried `resolve-cwd`, so a launch dialog that reads the Manager's connectors, model catalogs and a working directory was refused at the broker. A `run`-only or no-scope view gains nothing, `ps` and `slots` stay with `admin`, and the standing `spawn` set that reaches every Manager on the class rail is unchanged.

  A Manager whose runtime delegates seats outside its host refuses `resolve-cwd` before filesystem lookup. Every path gets the same execution-mode refusal, since delegated seats cannot use a Manager-host working directory.

  A user mesh's co-located Manager answers every owner's view, so its `status` now counts only the caller's own seats, as `ps` would list them, unless the caller holds `admin`. A remote Manager's seats all belong to its owner, and its count is unchanged. The auth service mints the view, so the new reads arrive with its upgrade. On a self-hosted user mesh, restart the Manager on this release with or before the auth service, so the count is bounded and delegated host cwd resolution is refused before the reads are minted.

- 5d686ff: Declare frozen private tool-result consent, revocation, serving-material and handle-mode command contracts, with closed parsers and a managed-agent issue/renew envelope. Add the consents anchor role and its tool-results scope check. These exports do not sign, issue, register, serve or enable the private path; public tool arguments and results remain withheld.
- 970bf2d: Accept the additive private tool-result contract in SPEC and the version-exact documentation bundle. Define consent, capture frontiers, fixed audiences, bounded revocation and exact-instance reads without implementing or enabling the path. Public tool arguments and results remain withheld; activation requires qualified owner implementations and a stock release.
- e6bb48f: `cotal send`, `cotal endpoints`, `cotal personas list --running`, `cotal channels list` and the name check in `cotal spawn` no longer leave consumers on the broker. Each one opened a transient endpoint that watched the presence bucket and the channel registry, and the operator credential cannot delete those consumers, so every command left one consumer on each bucket for five minutes. Five shells sending in a loop reached the broker's limit of 1000 consumers per stream, and further sends failed with `maximum consumers limit reached`. With a static or open-mesh credential the transient endpoint now reads both buckets once with a batched Direct Get and binds no consumer. `cotal channels list` reads the registry the same way through the new `directGet` option of `readChannelRegistry`. `@cotal-ai/core` adds the `readOnce` endpoint option and `lastKvEntries`, and the `operator` profile gains the Direct Get row on both buckets. On a user-auth mesh these commands still run on the user's bearer and keep their consumers.

### Patch Changes

- af82e8d: A seat's launch-material directory (`cotal-launch-*` in the OS temp dir, holding the broker URL, the creds path and the control token) is now removed when the seat's process exits. Before this change a Claude seat left it behind after `cotal stop`, while the persona file and control socket of the same launch were removed. `materialEnv` in `@cotal-ai/connector-core` now takes the launch's artifact array as a second, required argument and appends the material's private directory to it, and every connector returns that array on `LaunchSpec.artifacts`, so the manager, the pty runtime and the foreground `cotal spawn` remove it the way they remove a persona file. Each connector now writes the material after its last refusal, so a refused launch leaves no material file behind. The second material file the Hermes launcher writes for its gateway child is not covered by this change.
- 9755079: Clarify private tool-result audience wording, distinguish the expired answer state from refusal codes, and spell out the consent replay row's existing signing and validity claims. No contract rule, runtime behavior or activation gate changes.
- 70aa27b: A repair `cotal up` after a crash now restores the manager and the delivery daemon in one run. A
  manager or delivery daemon that is killed, or a daemon that exits because its broker went away,
  cannot release its lease, and a replacement started inside the lease TTL used to lose the create and
  make `up` exit 1. The new manager now waits out a lease row that names its workspace root and a pid
  that is not running on the host, and `up` waits out a delivery lease held by the credential the
  folder gave its previous daemon while no daemon is recorded running. The wait never writes the
  lease: a row that is written again during it has a live holder and is refused, and a row held by
  anyone else is refused at once as before.

## 0.86.0

### Minor Changes

- be2c0d8: Every auth-callout success now records its broker-generated user key before the minted JWT leaves. `startAuthCallout` takes a required `recordIssuance`, and refuses to start without one. The authority plane's recorder writes one create-only `natkey.<userNkey>` row in the space's auth bucket with the bearer's own space, owner, actor, lifecycle, credential and view and the minted JWT's `iat`/`exp`, then re-checks the connect authority before the response. A failed write, an existing row for the key, or a revocation seen by that re-check is a signed deny. The plane removes rows only after their `exp` plus the clock tolerance, at boot and on a timer (`nativeIssuancePruneMs`, default 60 s), with the bucket's marker TTL on each purge marker; a corrupt row fails the open or fences the plane. Core adds `nativeIssuanceKey`. Connections admitted before this change, and static JWTs, have no row.
- 31dccc4: A Claude app conversation can join a local mesh. `serveGatewayStdio(host, options)` in `@cotal-ai/connector-core` serves the remote gateway's tools over stdio, so a local MCP server offers the same `cotal_connect`, `cotal_wait` and routed tools as the hosted connector without importing an MCP SDK. The hidden `cotal app-identity` plumbing command opens one conversation's own identity on the selected mesh: it answers `taken` for a live name, takes its channels and role from the mesh's default persona, provisions the identity's own delivery durables on a mesh with static credentials, and writes the credential to a 0600 file that never appears on stdout. `cotal app-identity retire --dir` removes the identity's broker footprint and then that file, and each provision retires what a host that exited without retiring left behind. A mesh that uses per-user sign-in is refused. The Claude Code plugin's server now serves those tools to a session Cotal did not launch, in place of `cotal_how_to_join`, and joins only when the conversation calls `cotal_connect`. `cotal setup` records the CLI's own argv beside the plugin, so that server runs the CLI by absolute path; a connector's install action receives it as `ConnectorSetupInput` from `@cotal-ai/core`. Started with `--desktop`, the same server suits Claude Desktop, whose working directory is no project. Without `--space`, provision sweeps the registry first, as `cotal spawn` does, so a recorded mesh whose broker is down no longer makes the choice ambiguous. A conversation in a Claude Code session is woken when a message arrives: the plugin declares a monitor, each local server writes the connection id of each wake to a private socket of its own, and the monitor turns each valid id into a fixed event line, so no socket text reaches the model. `GatewayOptions.wake` in `@cotal-ai/connector-core` is the hook for this: it signals a connection once until it is read, never while a `cotal_wait` holds it, and again when a client starts listening, and `cotal_connect` says whether the client will be woken. `GATEWAY_INSTRUCTIONS` now tells a conversation how to keep listening when asked, and is exported in two parts, `GATEWAY_CONNECTING` and `GATEWAY_LISTENING`. Claude Code runs the `cotal` plugin in place from the copy `cotal setup` materializes under `~/.cotal/claude-plugin`, and before this change neither a repeat `cotal setup` nor `cotal update` rewrote that copy, so after an upgrade plain sessions kept starting the old server, hooks and monitor. A setup provider can now declare `refresh` (`ConnectorSetupProvider.refresh` in `@cotal-ai/core`), which brings what it installed to this release and installs nothing new; a repeat `cotal setup` and `cotal update` run it, and `cotal update` fails when the refresh fails. The copy's version is now the release plus a digest of its files, and `cotal status` reports the plugin as current or stale against it, in place of only whether it is installed. `cotal setup` always runs `claude plugin marketplace update` after adding the marketplace, since Claude Code 2.1.295 answers a repeat add with wording the old check did not match. On macOS and Windows, where Claude Desktop is installed, `cotal setup` adds a `cotal` server to Desktop's `claude_desktop_config.json` that runs the same server with `--desktop`, keeps every other entry, refuses a file that is not valid JSON, and the refresh keeps the entry current; `cotal status` reports it.
- 15043fa: `cotal setup` now installs the `cotal` Claude Code plugin for your user account, so every Claude Code session on the machine gets the `cotal_*` tools in any project: the terminal, the IDE extensions and the Desktop app's local Code sessions. It used to install it only for the project setup ran in. Running `cotal setup` again moves the per-project installs an earlier release made under the one user-scope install. `cotal update` still only rewrites the plugin copy and does not change where it is installed. If Claude Code cannot change one project's settings, setup still removes the others and writes the Claude Desktop entry, then fails naming that project and the `claude plugin uninstall` command to run there. `cotal status` reads `current (user scope)`. Setup and `cotal status` now read a plugin list longer than 1 MiB, which a machine with many old per-project installs reaches; before, the output was cut short and status showed `unknown`. A session Cotal launches still loads one cotal server, because its `--plugin-dir` copy replaces the installed one for that session.

  The plugin's hook, which Claude Code starts for every tool call, prompt and stop, no longer bundles the `@cotal-ai/core` package root. It shrinks from 945 KB to 14 KB and starts in about half the time. `peerLabel` is now also exported from the new `@cotal-ai/core/peer-label` subpath, and the root export is unchanged.

### Patch Changes

- 598d0dd: `saveAgentFile` now refuses a `meta` key that names a modeled frontmatter field (such as `name`, `model`, `owner` or `capabilities`) or a renamed one (`channels`, `publish`) before it creates a directory or writes the file. Metadata used to overwrite the fields it had just validated. Unknown scalar connector hints still round-trip unchanged.
- 140c0d4: `@cotal-ai/core/browser-control` describes and invokes any endpoint from a strict-CSP page, with no Node built-in and no runtime code generation. `@cotal-ai/core/browser-validators-build` generates its contract validators at build time. The envelope byte bounds (error code, `traceparent`, `tracestate`, `baggage`, event topic) now measure UTF-8 with `TextEncoder` instead of Node's `Buffer`, so an error reply no longer throws `ReferenceError: Buffer is not defined` in a browser. The bounds themselves are unchanged.
- 1d92ef7: `generateBrowserContracts` no longer refuses a valid schema whose string data reads like code, such as a `const` of `require(`, `eval(` or `new Function`. It now parses the standalone validator with acorn and refuses only an actual reference to `require`, `eval` or `Function`, or a call of a member with one of those names. Ajv runtime helper reads are rewritten from the same parse, and output that does not parse refuses.
- 91663dc: `canonicalJson` and `contractDigest` now serialize a plain copy built during the I-JSON check instead of reading the value a second time. A Proxy whose later reads differ from what the check saw, or that answers `toJSON`, could pass the check and come back as text holding a lone surrogate, `null` for a checked number, or unsorted keys, and `contractDigest` hashed that text. The text now always encodes the data the check inspected. An array's length is read once, so a Proxy whose length changes during the copy can no longer add or drop an element, and a length that is not a non-negative integer is refused. Values that are already plain JSON canonicalize as before.
- 1fd3cb4: The endpoint budget races in the action, work, checkpoint, receipt, guard and payment-proof paths now run through the shared `withDeadline` helper instead of six private copies. Each keeps its error code and message.
- fba88b0: `TURN_INPUT_SCHEMA` and `TURN_OUTPUT_SCHEMA` are now deep-frozen at their declaration, like the other collections core exports. They were plain objects, so an importer could change the `turn` contract a manager serves and validates against. Their contents and contract digests are unchanged. The frozen-exports smoke now also admits the `./browser-control` and `./browser-validators-build` entries. Each declares the functions it adds beyond the barrel and exposes no other new export.
- b7f4af7: `@cotal-ai/core` now exports `digestIdToken`, the one recipe behind every id derived from a digest (the 43-character base64url sha256). Run notice and migration ids, checkpoint answer ids, the runtime's derived pause tokens and the manager's turn hold token all use it. Before this, each module kept its own copy, so a change to one copy could pass the typecheck and quietly stop matching the ids the others derive. The derived ids are unchanged.
- 7a2c574: Claude Code sessions report the directory their own `SessionStart` hook supplies on startup, resume or fork, not the connector process directory, so sessions hosted in one process no longer all show the host's directory. The directory is absent until the hook reports it and is not changed by clear or compact. `CotalEndpoint.setCardCwd` and `MeshAgent.setCwd` set it, and `MeshAgent`'s new `withholdProcessCwd` option leaves it unset at construction.
- 664e9df: The delivery daemon's lease watch now deletes its broker consumer when its stop handle runs, when the endpoint stops, when a manual reconnect retires a live connection, and when a newer lease watch replaces it mid-bind. Each of those retirements used to leave an idle consumer on the space's delivery bucket for five minutes. A lease-watch bind still in flight when the endpoint stops or reconnects now deletes its consumer instead of installing a watch for the retired connection, and that bind no longer delivers a lease event after `stop()` has begun.
- 830d66b: The stop that `watchMembership` returns now calls `finishMembershipWatchStop` directly. It used to check the retained consumer identity itself first, which repeated part of the guard inside `finishMembershipWatchStop`. One guard now decides when a stopped membership watch resolves, on both the stop path and the reconnect rearm path. Behavior is unchanged.
- 516c8f6: `peerLabel` now prints every control character and Unicode line or paragraph separator in a peer's name or role as a space, as it already did for line breaks and brackets. Before, a peer that put ESC, BEL, a C1 control or a tab in its name, or in the role of the presence record it writes itself, had those bytes printed raw on every surface that labels it, including `cotal endpoints`, `cotal status`, `cotal join` and the console.
- 00f631a: A run that names a placement instance now sends its placed seats' turns to that instance. Before, those turns went out on the class rail, where only the hosting manager maps the seat, so a live seat could be reported down once the re-issue budget ran out. The run host credential gains owner-pinned `turn` on that one instance only. Unplaced runs keep their class-rail reach, and their L4002 message no longer claims more than the members the call reached.
- ab30526: Readers now drop a presence row whose `card.role`, `activity` or `attention` is present and not a string, or whose `condition` is present and is not an object with a string `code` (`null`, a bare string and an object with no `code` included), and report it on the recoverable diagnostic path. A peer could previously put an object such as `{"toString":null,"valueOf":null}` in its own condition code or activity and make every other reader's `cotal_roster` fail with `Cannot convert object to primitive value` while that row was live.
- df063ef: `resolveService` no longer starts contract-store reads after it has failed. When one closure walk failed, the resolve rejected at once, but the walks queued behind the first window kept starting and each issued its own store reads for a call nobody could use. A failed walk now stops the pool from starting more; walks already in flight finish on their own.
- 958e6cb: `cotal_roster`, `cotal ps`, `cotal status`, `cotal endpoints`, `cotal console` and `cotal join` print each peer's condition code and activity on one line and at most 200 characters. A control character or Unicode line separator shows as a `\uXXXX` escape, so a peer can no longer split its row into what reads as a second roster entry, pass terminal control bytes through, or flood every row with a 4000-character activity. The rule is `presenceText` in `@cotal-ai/core`, and `oneLine` moved there from `@cotal-ai/workspace`, which still re-exports it.
- d4a745f: Smoke comments and check labels in core, cli and manager name the function, branch or SPEC section they point at instead of a line number that drifts with every edit above it. No behavior changes.
- 6d5462d: The spawn-name smoke's delegation cells now parse `agent-file.ts` and look for a real `assertValidOwnerToken` call in `spawnNameError`, and for any regex literal there besides the traversal guard. They used to match stripped source text, so a string that spelled the call, or the token alphabet restated as `\w+`, kept them green. No behavior changes.
- c2e7648: The spawn-name smoke's auth-mode cell now looks through parentheses before it checks the door's mode argument. Writing the call as `(target.mode === "user")` or parenthesizing either operand used to fail the cell although the CLI behaves the same. A `!==` comparison, a bare `true` and swapped arguments still fail it. No behavior changes.
- 12344fb: `cotal down -f` on an authenticated mesh now removes the channels its run owns. The `teardown` credential it mints could not read the membership feed, so the check for other members always failed and every owned channel was kept with `membership unknown (no feed)`, ending in `! partial teardown` with exit 1, and `down -f --run <id>` could never finish the run. The credential now holds the feed's read verbs and still cannot write it. A channel another member still uses is kept as before.

## 0.85.0

### Patch Changes

- 6e10d50: A detached Claude Code spawn no longer fails its startup confirmation when Claude skips the development-channels warning and opens its input screen. Claude 2.1.301 does that when channels are off for the session, for example under a Team or Enterprise organization that has not set `channelsEnabled: true` in managed settings. Such a seat now stays up, and gets mesh messages through its hooks only, so a message does not wake it while it is idle. When the warning appears it is still answered with one Enter, and an unknown startup dialog still gets no key and fails within 15 seconds. A launch recipe can now declare `LaunchSpec.confirmReady`, texts that show the harness reached its input screen. Seeing one on two screen reads in a row ends the startup watch with no key. The PTY, tmux, cmux, Orca and Herdr runtimes honour it; a custom runtime that ignores it keeps failing such a launch as before.
- ff09b5c: A detached Claude Code spawn into a folder Claude has not trusted no longer fails its startup confirmation when Claude draws the trust dialog as a numbered list with Yes first and selected. The managed launch now confirms that layout with Enter, and still answers the layout with No first by moving to Yes before confirming. It never confirms while No is selected. A startup choice can now be marked `optional`, so a choice that never appears does not block the next one. A custom runtime that answers `LaunchSpec.confirmBefore` with its own matcher must honour that flag; runtimes that use the core or seat startup sequence get it already.
- d5e7a87: The manager's `turn` command schemas now live in `@cotal-ai/core` as `TURN_INPUT_SCHEMA` and `TURN_OUTPUT_SCHEMA`. The manager registers them unchanged, so its cluster document and contract digests stay the same. The five runtime suites that serve a manager-shaped `turn` compile the same objects instead of their own copies, which had drifted from the manager's contract and could not notice it changing.

## 0.84.0

### Patch Changes

- 6d48a0b: Load Claude Code's native MCP sources by default alongside Cotal and declared overrides. Preserve explicit per-spawn sharing restrictions, carried-session isolation, native policy and narrow environment forwarding.

## 0.83.0

### Patch Changes

- d663fa4: Allocate a fresh numbered actor for implicit foreground user-auth launches without replacing an existing session or grant. Preserve explicit names, enrollments and managed handoffs, and retry only typed name collisions. Refuse backward connector-store migration even with force or reset, remove unsafe downgrade advice, and make the shell installer identify PATH shadowing and use its absolute installed launcher in next steps.

## 0.82.2

## 0.82.1

## 0.82.0

### Minor Changes

- 7c6c109: Define opt-in delegated-child recovery contracts and closed request validators. Bind retained descriptors, scan pages and claim replies to their lifecycle and manager registration without enabling manager or provider recovery.

### Patch Changes

- 4f52881: Accept canonical space names in workflow admission records, including underscores, while preserving the separate endpoint-name grammar and rejecting malformed spaces.
- 6afa12f: The Claude Code MCP server can now be hosted. `serveClaudeSession({ env, input, output })`, exported from `@cotal-ai/connector-claude-code/mcp`, serves one managed session over the streams it is given and reads its launch env only from `env`, so one process can serve several sessions. Each call snapshots that complete environment for its presence label, bearer commands, carried-fork records and feedback contact lookup, including Git; it does not merge the host environment. Hosted feedback reads only the session's global Git configuration, including includes, so the host repository cannot supply its contact. Legacy tool hosts that omit the environment retain their existing repository lookup. The runtime subpath exports only `serveClaudeSession`. `EndpointOptions.environment` accepts an explicit presence label, or `null` to omit it without reading `COTAL_ENVIRONMENT`; an omitted option preserves process inheritance. The subpath includes CommonJS declarations for TypeScript hosts. Direct stdio launches remain supported and also shut down on input closure; a failure in that teardown exits with code 1. Hosted teardown releases its input listeners, handles input EOF and transport closure, refuses input that ends during startup, and reports teardown failures without an unhandled rejection in the host. A pending broker dial that fails after shutdown begins no longer makes close fail or strands local inbox custody. Shutdown still waits for pending start and reconnect work, proves every owned connection closed, and propagates connection-close failures.

## 0.81.1

## 0.81.0

### Patch Changes

- c166107: A manager restart whose activation lands in the same second as an earlier goal-writer or session-ledger issuance no longer fails with `conflict` and `FOREIGN content` on its `epcred.manager.<instanceId>` row. Those two credentials now carry a random `issuance:` tag, so every mint signs distinct bytes and gets its own ledger row instead of re-signing the credential the restart barrier just revoked.

## 0.80.0

### Minor Changes

- 5417401: Authorized managed Claude launches now accept the selected workspace through the native trust dialog. Startup choices are matched against the current screen and answered once before the existing development-channel confirmation. Foreground trust prompts are unchanged. No tool-permission bypass flag is added; accepting trust enables the checkout's own hooks and settings. Upgrade the connector, core and runtime together; older runtimes do not implement the new startup choices.
- e00402f: Add fixed environment-manager guest permission builders and a retained endpoint-gate family marker. These primitives do not yet implement host admission, stock manager bootstrap or hosted agent execution.
- 80f66fd: Add owner-scoped environment provisioning with immutable profiles, persistent creation bindings and verified provider termination. Introduce a Tenki adapter with explicit resource bounds, restricted networking and native secret references. Hosts retain responsibility for workload authority, results and manager enrollment.

### Patch Changes

- 71e6311: The channel registry readers now validate each entry the way the write path does. The endpoint's
  registry watch, `readChannelConfig`, `readChannelDefaults` and `readChannelRegistry` decode through
  one `decodeChannelEntry`, which refuses a value that is not a JSON object or fails
  `validateChannelConfig` or `validateChannelDefaults`. A raw put of an unknown delivery class or of
  `null` on the defaults key is now dropped with a `warning`, and its channel resolves to the default
  policy, instead of being cached as is. The validators also reject a `replay` that is not a boolean
  and a `description` or `instructions` that is not a string.
- 3614fdd: Validate JSON object members as own properties in the Node compiler. This repairs five of the twenty observed Node conformance cases and adds public-export regressions and named mutation checks. The remaining fifteen cases and browser validation are not resolved by this change.

## 0.79.0

### Patch Changes

- fbc3e2d: Whether a consumer info or delete found no consumer is now decided by one predicate, `isConsumerNotFound` in `@cotal-ai/core`, which accepts only the broker's structured `ConsumerNotFound` error. It no longer accepts a bare `name` of `ConsumerNotFoundError` or a string `code`, so the run journal's replay cleanup no longer swallows those shapes. The stream, KV scan, run wait, delivery `pending` and auth scanner sites use it in place of their own copies, and `isJetStreamMissing`, the structured check it builds on, is exported beside it.
- c535d98: The hover docs for `CotalEndpoint.serveControl` and `requestControl` no longer describe manager control tiers, a manager wildcard reply grant or an agent-credential cutover that no longer exist. They now name the delivery daemon's `ctl.delivery.*.*.reply.>` grant as the reason `boundReply` is required, and the `CONTROL_DELIVERY` and `requestDelivery` docs match the bounded reply both control requests use. Comments on the session ledger, goal-writer, caller grant, invoke, endpoint-serve ledger, lease and slot-row declarations no longer cite internal planning labels that no spec or doc page defines; the mechanism text and the `SPEC` and `§13.x` citations stay. No behavior changes.
- 36b03b0: The persona catalog directory is now built in one place, `personaDir` in `@cotal-ai/core`. `agentFilePath` and `listPersonaCatalog` build on it, `@cotal-ai/workspace` keeps exporting it under the same name, and `cotal status` and `cotal personas` use it in place of their own copies, so the directory spawn loads personas from and the directory those surfaces name cannot drift apart.
- 2bd492c: `reconcileEndpointGate`, behind `cotal reconcile-gate`, the manager's boot self-heal and the auth host's remote-manager maintenance, no longer reports a completing reopen whose acknowledgement was lost as `raced` with "Nothing was reopened" while the gate is open at the repair's own coordinate. It chose that refusal by matching the error text of `completeFrozenRegistrationFromSpec`, which used one message for a lost reopen CAS and for a reopen whose outcome is unknown. `completeFrozenRegistrationFromSpec` now returns a lost CAS as `{ completed: false, raced: true }`, and the repair refuses `raced` only on that result. A reopen whose outcome is unknown fails with an `unavailable` error that says it may have committed, as the same fault on the abort-reopen path already did, so the boot self-heal no longer continues past it.
- 7cb89f9: Accept canonical space names containing underscores in issued-authority references, source coordinates and stores. Refuse malformed spaces without rewriting them and preserve endpoint-name validation.
- 4aafb0d: A manager call that fails with a thrown envelope error now returns the error's code and details, the same as a refusal that arrives as a reply. The CLI's control calls, `cotal spawn -f` and the connector's manager tools each converted the thrown error by hand and dropped the code, and two of them also dropped the details and the lifecycle-blocked suffix. A `cotal attach` reconnect therefore kept retrying a `permission-denied` or `not-found` raised on the caller side, such as a broker refusal, instead of stopping on it. Core now exports `controlReplyFromThrown`, and each caller keeps its own message.

## 0.78.1

## 0.78.0

### Minor Changes

- 70fb24e: `SecretStore` gains `create(key, value)`, a write that stores the value only while the key is absent and resolves whether it did. `FsSecretStore` implements it with an exclusive create. `ensureCalloutAuth`, `ensureIssuer`, `ensureOwnerSecret` and the hosted auth plane's instance identity now write their first value through it and adopt the stored value when another caller created it first. Before, two concurrent first calls on one space each minted a value, the later `put` replaced the earlier one, and the earlier caller kept a value the store no longer held: one IdP subject could derive two owners, a bearer could be signed by a key the stored issuer does not publish, and a prepared broker could preload a callout account the auth service never loads. A store of your own must now implement `create` as one atomic step; see the upgrade guide.

### Patch Changes

- 981b567: The endpoint credential reload, the membership feed's rw credential reload and the backup snapshot sink now share one promise deadline helper instead of three hand-copied races. Timeouts, error types and messages are unchanged.
- 8344353: A spawn acceptance replayed to a resubmission now names the owner the manager allocated. On a user-auth mesh, a sibling instance, a restarted instance or a bind race rebuilt the acceptance from the goal index or the goal terminal with the static mesh's `local` owner, and the terminal rebuild also used the composite `owner.actor` id as the actor, so a caller that addressed the agent by it reached a principal that was never allocated. The goal-index acceptance floor now records the owner beside the actor and uid, and the terminal rebuild splits the user-mode principal. A floor written by an older manager names no owner, so a resubmission served from it is refused `unavailable`.
- f9a71ce: Loading an installed extension now waits up to five seconds in total for another `cotal` process that is installing, removing or updating extensions, instead of failing at once. Before, a command that started a moment before the other process finished its work was refused, though a retry would have succeeded. The wait does not block the process: timers, requests and cancellation keep running while the load is queued. If the other process is still running when the five seconds are up, the load fails with "another extension update or mutation is in progress (pid ...) - retry once it finishes" when the update pass is held, or with "extension install/remove is in progress (pid ...) - retry after the active `cotal ext` command finishes" when only the install/remove lock is held.
- b9499b3: The delivery-reconnect smoke's stop/close race cell now requires the public membership stop to settle only after the fresh connection sent the retained consumer's delete and the broker refused it for the admin profile, and its consumer-identity mutation removes only the retained stream and consumer name. The mutation used to delete `watch.consumer` as well, which disabled the watch's epoch guards and reddened three other cells while the race cell stayed green: a stop with nothing retained resolves at once, and the bound-only consumer census is empty either way, so the cell could not tell that stop from one that waited for fresh-epoch cleanup. The cell's starting census also waits for the broker to mark the new consumer push-bound, which can trail the watch and reddened unmutated runs.
- de3c0f7: The spawn-name actor-token smoke reads the CLI's `refuseUnmintableNameOrExit` call sites from the parsed `spawn.ts`: it requires two call expressions and checks that each keys the door on a `.mode === "user"` comparison. The cells used to count text matches after regex comment stripping, so a call moved into a string stayed green, the declaration counted as a call, a quote change failed the mode cell, and a `//` inside a string hid the rest of its line.
- a32e955: A followed manager call from a user-mode seat, such as `cotal_spawn`, now runs its bearer command, opens its control connection and resolves the manager as preparation before the submission starts. A failure in any of those steps used to be reported as a submission whose outcome was unknown and that "may have been accepted or executed", although nothing had been published, and the error's details were dropped. It now surfaces as its own error, and a stop or the call's deadline during those steps reports that the request was not run. The describe spends what is left of the deadline, so a manager that never answers it is still reported as unanswered. Only the command publish runs as the submission. A goal follow's `prepare` now receives the follow's deadline. At that deadline its signal aborts with a `TimeoutError`, and a prepare that has not settled reports that the request was not run, while a describe it started after other steps still reports its own silence. A describe whose signal aborts with a `TimeoutError` now ends as its own deadline would. A call's resolve repair after a `failed-precondition` now spends what is left of the call's deadline instead of starting a fresh one.

## 0.77.1

## 0.77.0

### Patch Changes

- 6861390: A frozen registration finished after its spec write committed no longer fails once its reopen commits. The same-op resume in `registerServiceInstance` and the `cotal reconcile-gate` repair used to throw when the governance slot release or the progress-cursor read after that reopen failed, although the gate was already open at the new epoch with the spec published, and a caller that retried the resume advanced the epoch a second time. The release is now best-effort on both completing paths, as it already was on the normal registration path: a slot it leaves is behind the live gate generation, which deregistration treats as orphaned and the next registration replaces.

## 0.76.0

### Minor Changes

- d153172: The manager and the delivery daemon now name an injected `SecretStore` through one rule, `injectedSecretStoreIdentity` in `@cotal-ai/core`: the store's declared identity, else the coordinate in `COTAL_SECRET_STORE`, else a refusal. Each package kept its own copy before, so a change to one could have made the store challenge report two names for one shared store, and both now refuse an unnamed store with the same message. `reloadStoreIdentityOf` from `@cotal-ai/delivery` takes `{ injected: true, store }` or `{ injected: false, identity }`. The daemon's injected cred source no longer carries an identity, which nothing read and which was blank when `COTAL_SECRET_STORE` was unset. See the upgrading guide.
- 15d10c9: Refuse competing patched same-host consuming sessions without replacing their logical inbox owner. Preserve live control listeners and existing foreground actor material. Make fresh local foreground grants and departure cleanup generation-aware. This containment does not fence other hosts, broker URL aliases or older clients.

### Patch Changes

- 58a725f: A detached `cotal spawn <persona> --resume <id> --on <instance>` without `--agent` now carries the session for the harness the target manager launches. The CLI used to pick the connector from `--agent` or its own `COTAL_DEFAULT_AGENT` alone, so a persona with `agent: claude` spawned by a caller whose default named another connector carried nothing, and a persona without a pin carried a Claude transcript to a manager whose own default then refused it. The CLI now asks the manager's new `resolve-agent` command, which loads the persona with the same visibility check as `spawn` and answers with the same flag, pin, caller default and manager default order. `resolve-agent` is minted beside `spawn` in the spawn capability and the operator instruments, and the manager cluster document moves to revision 26. With `--agent` the CLI does not ask, so a manager that does not serve the command still takes that form.
- 8e0876b: Comments in core, the manager and the runtime cite SPEC sections and code symbols instead of line numbers. Nine of those line numbers pointed at unrelated text, including the `EpGateState.space` doc in core's published types, which also named §13.9 for the per-space auth bucket that §13.12 defines. The comments now name the alias-reuse gate in the manager's spawn path, `resolveService`'s `instanceId` option and the `pinnedInstanceId` it returns, the spawn affinity gate, the auth session ledger's `reconcileSessionForTakeover`, and each SPEC section without a line. No behavior changes.
- d85ca1a: A launch that resolves an empty read or post list now hands the session that empty list. `aclEnv` used to omit `COTAL_SUBSCRIBE`, `COTAL_ALLOW_SUBSCRIBE` and `COTAL_ALLOW_PUBLISH` when the list was empty, so a `cotal spawn <persona> --subscribe ,` or `--allow-publish ,` session fell back to the persona file's channels while its credential and launch record carried none. The launcher now sets the variable to an empty value, and `configFromEnv` falls back to the persona file or join link only when the variable is unset. A hand-driven session that exports one of these variables as an empty string now gets an empty list instead of the persona's.
- 20c93a1: An endpoint watching the channel registry now reports a registry entry it cannot decode as a `warning` that names the key and the decode error, and drops that entry from its cache. It used to keep the config it held before and report nothing, so `channelDeliveryClass`, the join backstop request and the leave tombstone acted on a delivery class the registry no longer held, while a fresh registry read already resolved the same entry to the default. A per-channel entry that does not decode now resolves to the space default, and a `=defaults` entry that does not decode leaves the built-in defaults in force, until a valid entry is written.
- 715928c: `resolveService` now bounds the whole resolve by its `deadlineMs`, contract store reads included. The describe spends from that deadline and each closure walk gets what remains of it, so a slow or stalled store read fails the resolve with `deadline-exceeded` at the caller's deadline. Each walk used to run under its own 30 second budget, so a resolve given 300 ms could take seconds. Cancelling a resolve through its `signal` now settles a store read in flight instead of waiting for it to return, through a new optional `signal` on `fetchContractClosure`. Every caller that resolves an endpoint inherits the bound, including `invokeService`, `cotal describe`, `cotal invoke` and the `cotal status` manager probe. A resolve given no deadline is bounded as a whole by the 10 second default the describe already used.
- a4b0467: `writeSecretFile` now sets mode `0600` on the open file before it writes the bytes, so replacing an existing file no longer keeps that file's mode on POSIX. The mode passed at open applied only when the call created the file, and a secret written over a `0644` file stayed `0644`. This covers `cotal mint --out` over an existing credentials file and `cotal mint --signer --force`.
- 08d92b7: `writeSecretFile` and the create-only secret write now share one private write path, so the Windows rule that removes a file whose ACL could not be hardened lives in one place. The reason the create-only path checks the name with `lstatSync` on Windows is now written once, in its doc comment. No runtime change.
- 35fdda8: `deregisterServiceInstance` no longer deletes a successor's status. When a restart of the same instance re-registered and wrote its `ready` status between the deregistration's spec read and its status read, the deregistration deleted that status and reported `superseded`, so the successor kept serving while every class scatter, `cotal ps` included, skipped it as never converged. A status that observed a later registration than the spec read is now left alone. The `superseded` contract, the `cotal deregister-instance` refusal and the CLI docs no longer say nothing was removed: the spec stays, and a status that was removed observed the inspected registration or an earlier one.
- 7b34e9a: An endpoint now marks every refusal it raises before running the command with `outcome: not-executed`, as SPEC 13.3 requires. Before, only the bind fence, the unmapped-target refusal and the args-schema refusal said so, and a wrong envelope version, sender, operation, contract digest or target mode, a missing deadline, a refused target or authority check, or a body that is not JSON came back with no outcome, which a caller has to read as `unknown`. The serve loop now decides the outcome from whether it has dispatched to the handler, so a check added ahead of the handler is covered too. A refusal the command itself raises is unchanged. A refusal whose reply does not serialize or is too large to publish, which comes back as `internal` or `resource-exhausted`, now keeps the outcome it stated instead of dropping it.
- 0eb8eff: `@cotal-ai/core` exports `REMOTE_MANAGER_AUTHORITY_OPERATIONS`, the frozen list of manager-service authority operations, and `RemoteManagerAuthorityRequest["operation"]` is derived from it. The auth request parser checks the operation against the same list and builds its refusal from it, so an operation added to core is admitted by the host instead of compiling cleanly and being refused at runtime with the old list. The refusal now reads `operation must be one of prepare, activate, renew, session, retire, renewStandingBundle, renewRunDriver, transferReader`.
- ba76f78: An OpenCode seat whose turn outlasts the consumer's ack wait no longer loses the role request it is working on to another holder of the role. The connector acks a batch only when its turn ends, and the 60-second ack wait used to run out under a longer turn, so the broker handed the same anycast to a second worker while the first was still on it. The batch a turn carries is now held in flight, and while it is held the agent restarts each delivery's ack wait with JetStream's in-progress ack at half the wait. A failed turn or a stop releases the batch and a crashed seat stops renewing it, so it redelivers after one ack wait as before, and a success or a user Stop acks it. Queued messages are not renewed, and the bounded inbox no longer evicts a held message to make room for them, which had stopped its renewal and left the finished turn nothing to ack. Renewal stops for good once the agent can no longer vouch that it still holds a copy: the wait ran out between renewals, the link was down past it, or the copy's connection was torn down. A durable `Delivery` now carries `redelivery` (the broker's delivery count, the consumer's ack wait, and `working()`), an `InboxItem` carries `deliveryCount`, and a frame marks a copy the broker delivered more than once as redelivered. Delivery stays at-least-once: a request can still run twice, so work with side effects that must not repeat needs its own ownership or idempotency key.
- f2a4bde: The cotal config reader now refuses a `spawn` that is not an object and a `spawn.env` that is not a list of non-empty names, with the file and the field named, as it already does for `modelPolicy` and `connectors.<name>.mcpServers`. Before, a string `spawn.env` was spread into one-letter names, so a seat received every one-letter variable the string spelled and not the one the operator named. A non-string entry or an object crashed every spawn and resume with a bare `TypeError`, and a non-object `spawn` was ignored.
- 8be669e: The spawn-name actor-token smoke parses the CLI's `spawn.ts` and reads `spawnNameError` from the value imports of its `@cotal-ai/core` import declarations, so import-shaped text in a string or comment does not count. The cell used to search a fixed 400-character window before the first such import's closing brace, so it failed whenever the import list grew and pushed the name out of that window.

## 0.75.0

### Minor Changes

- b48a740: Add the closed manager-run-revoke issuing-host request, authorized by the recorded admission owner or a fresh admin grant. Route signerless RunHosting revocation through it and return the existing create-only marker on repeats.

### Patch Changes

- 6286d29: `verifyClusterManifest` now parses the closure manifest with the same closed parser the contract store uses for `publishContractClosureManifest` and `fetchContractClosure`. A manifest that carries a field beyond `v`, `root` and `members` no longer verifies under its own closure digest at registration, serve authorization, trait value-schema reads or the auth plane's manager surface read; it refuses with `contract-invalid` naming the field, so one root document never verifies under two closure digests. Other manifest refusals keep the `contract-invalid` code and now use the store's wording.
- ed0785d: `@cotal-ai/core` exports `isAccountNkey`, the shape rule for an account nkey public key, and every site in core, `@cotal-ai/auth` and `@cotal-ai/delivery` that checks an account public key calls it. The run admission and run attempt parsers now refuse an `accountPublicKey` that is not an account nkey as a bad request. They accepted any non-empty string before, which only the later comparison with the assigned account refused.
- 625659e: The goal-writer grant, reconcile-index record kind and `recordGoalIndex` comments in `@cotal-ai/core` no longer cite internal plan labels. They keep the mechanism each one describes: the reconcile index, the own-gate currency belt and the index-CAS-before-bind ordering. No behavior changes.
- 597fa25: The check that a minted `manager-caller` bearer is bound to the caller and names one manager instance now lives in one `@cotal-ai/core` function, `managerCallerBinding`, which `userViewAuth` in `@cotal-ai/workspace` and the connector's manager calls both use. Before, each package kept its own copy and they had drifted: the CLI accepted a bearer with two or four segments that the connector refused, and the two gave different refusals for an undecodable bearer, a bearer with no `act.managerInstanceId` and a bearer with no `act.lifecycleUid`. Both now refuse those bearers with the connector's sentences.
- cb3a177: The manager-service authority and maintenance request parsers now check the registered-manager envelope through core's `parseRemoteManagerEnvelope` instead of their own copies of its rules, so a change to a shared envelope rule reaches them too. `parseRemoteManagerEnvelope` takes an optional fourth argument, `registrationProof`; pass `false` for a request that must carry no proof, such as `prepare`. Some refusal wording changes with it: a lifecycle-token refusal names `manager-service authority` or `manager-service maintenance`, a missing or malformed proof on any registered-manager request reads `requires a sha256 registrationProof` without the operation, and a proof on `prepare` reads `must not carry registrationProof`.
- 5f5196f: When a seat's declared startup confirmation never appears, the pty runtime now records its own reason, `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.`, as the exit's diagnostic. Before, it only painted that line into the seat's screen, so the reap line carried no diagnostic and the launch failure named whatever row the screen ended on, such as a dialog's footer. The launch failure now names the exit diagnostic beside the last output when the two differ, or says the runtime's exit detail was unreadable when its reader throws, and the reap lines label it `diagnostic` because it is no longer only a connector's line. A connector diagnostic over 240 characters is now cut on a code point, so it never carries half a surrogate pair into a launch terminal, and a lone surrogate in a runtime's exit diagnostic or reader error is replaced with U+FFFD, so the failed terminal still commits.
- d269d1d: Core exports `serviceContractTable(rows)`, which builds a service's command contracts, compiled on first access, and the schema artifacts its registration publishes. The auth, manager and Linear service contracts call it instead of carrying their own copies of the lazy table and the artifact loop, so a fix to either reaches all three. Importing a contract module still compiles nothing, and the published artifacts and the behaviour of `AUTH_CONTRACTS`, `MANAGER_CONTRACTS` and `MANAGER_STATUS_CONTRACT` are unchanged.

## 0.74.0

### Minor Changes

- 328d59b: Add `@cotal-ai/linear`, which serves the official Linear MCP server as a registered Cotal endpoint that agents can call. `cotal linear serve <account> --endpoint <reverse-dns-name>` registers a fresh endpoint instance on a static-auth mesh through the ordinary registration path (contract store, issuance gate, registration barrier, serve grant, ready status, fenced serve credential), renews the serve credential, and removes the service record on shutdown. The endpoint name comes from operator configuration. `cotal linear caller` provisions an isolated hand-launched caller whose credential names only the five Linear commands. Per-user-auth meshes are refused rather than signed locally. Hosted embedders can use `runLinearEndpoint` with their own authorized serve bundle.

  The endpoint pins the two official Linear servers (`/mcp` and `/mcp/readonly`), takes an API key from stdin or a private file or runs Linear's OAuth login, and forwards tool, resource, prompt and completion requests without retrying. One deadline bounds queueing, discovery, connect and the call. A dispatched request that times out, is cancelled, overflows, loses its session or gets HTTP 401, 403 or 429 reports outcome `unknown`. `inventory` is paged under the broker message size, keeps every entry verbatim, and binds its cursors to the inventory digest, refusing a stale pin before anything reaches Linear.

  `@cotal-ai/core` adds `CotalEndpoint.describeService`, which returns the digest-verified surface from the same cache `invokeService` uses. `@cotal-ai/connector-core` adds the generic `cotal_describe` and `cotal_invoke` agent tools, which run on the agent's own connection and grants.

- ac251fd: `Pane.confirm` is removed, and the tmux and cmux terminal-layout providers no longer press Enter in the panes they open. The flag carried no prompt text, so both providers pressed Enter five times, one second apart, and answered the first dialog a pane showed with its default, while a prompt that never appeared went unreported. Nothing in Cotal set it. A `Pane` literal that sets `confirm` no longer compiles; see the upgrading guide.

### Patch Changes

- f3e6f95: The credential comments in `provision.ts`, `endpoint-grants.ts` and `agent-file.ts` now describe the ep rows each control credential holds. The `control-caller-privileged` and `control-caller-admin` profile members, the `MintOpts.capabilities` and `AgentFile.capabilities` docs, the agent `admin` capability branch and the `operatorInstrumentCapabilities` doc still named `ctl.<privileged>` and `ctl.<admin>` subjects or a privileged control subject that no credential is minted with. The supervisor doc said it serves the three control tiers and holds a singleton lease, and now lists what it holds: its per-instance lease key, the renewal lease key, its presence key, the delivery-admin call, the manager liveness rows and a read of the delivery lease row. No behavior changes.
- e3498d9: `REMOTE_MANAGER_IDENTITY_NAMES` is now frozen at its declaration, like the other collections core exports. It was a plain array, so an importer could push, pop or reorder it and change the identity set that `parseRemoteManagerIdentities` requires and that the registration projection digests, and `pnpm smoke:frozen-exports` failed on it.

## 0.73.0

### Patch Changes

- 9873985: The kv-scan smoke's iterator stand-ins now carry only the members `liveKvEntries` calls: `close` in every cell, plus `stop` in the mid-scan abort cell, the one that passes a signal. The rotation cell no longer forwards `status` and `stop`, the incomplete-scan cell no longer defines `stop`, and the mid-scan cell drops its optional calls and `Promise.resolve()` fallback and now passes the abort reason through to the client's `stop`. Each stand-in types the real iterator from the client's `consume()` return instead of a hand-written shape. Shipped behaviour is unchanged.

## 0.72.1

### Patch Changes

- 07fe6b3: A followed call to a manager that does not serve `goal-result` is now refused by one core check, `goalFollowRefusal`, on every path. Before, core and the user-credential connector path each built their own copy of the refusal, before the first submission and again after re-resolving, and the connector's copy was worded differently. A user-credential spawn now gets the same `failed-precondition` refusal, with the same message, as a static-credential one.

## 0.72.0

### Minor Changes

- c5a45ab: Expose the auth context's owned connection inventory and terminal `closed` signal (#3054). Underlying connection close failures now reject with their labels instead of being suppressed. Add a read-only, space-bound `readPlaneClaim` export (#3270) and an account-scoped `observeAccountLivenessWithCreds` observer over the existing native CONNZ sweep.

  UPGRADING (`@cotal-ai/auth`): After `close()` or `drain()`, await `handle.closed` to prove all owned connections ended. `handle.connections()` returns a detached snapshot, including replaced readiness readers and short-lived clients. A close failure leaves the end signal pending while a connection remains live. Repair the failure and retry `close()` before awaiting the terminal signal. Read another process's claim with `readPlaneClaim(kv, space)` using that account's leader-only auth bucket. An unclaimed space returns `undefined`. Deleted or malformed claim rows refuse, and the package now exports `PlaneClaimRow` and `PLANE_CLAIM_KEY`.

  UPGRADING (`@cotal-ai/core`): Use `observeAccountLivenessWithCreds({ servers, observerCreds, accountId, options })` with the same account-scoped membership-observer credentials used by the tuple query. It returns connection labels, server ids, cids, identities and the sweep's `gotAnyReply`, `truncated`, `sweepComplete` and topology facts. Zero rows prove absence only with a complete sweep and the single-server proof. Credentials are never widened and the observer performs no eviction. Trusted endpoint composition roots may use `EndpointOptions.onConnection` to retain custody of each opened transport and await its terminal signal.

### Patch Changes

- 18e7e91: A static slot row whose latest KV operation is a DEL or PURGE marker is now refused as corruption by the manager's startup reconcile sweep and by the `slots` listing behind `cotal ps --slots`, the way `inspect` and a new spawn of that name already refused it. Both enumerations used to drop a marked row: the sweep reported nothing to reconcile for it and the listing omitted it. They now read through one slot walk built on the new core `walkKvLatest`, which returns the latest entry of every matching key with its markers.

## 0.71.0

### Minor Changes

- 3518435: A role is now refused unless it is one `[A-Za-z0-9_-]` token, both when an endpoint registers it and when a sender addresses it. Routing used to rewrite any other spelling into a subject token, so `probe` reached the `probe` queue and `pro.be` reached `pro_be` while the message kept the spelling sent, and an anycast to `*` was stored on a subject no role consumer matches. `CotalEndpoint` now throws on a `card.role` that is not a string in the grammar, and a connector passes `COTAL_ROLE` to it untrimmed. `anycast` and `anycastAttributed` throw on such a role or `*` before publishing, and `taskDurable` refuses one instead of rewriting it. `assertValidRole` is exported and `routeToken` is no longer exported, since a role routes as spelled. `cotal_anycast` names the role it was given in its receipt and counts holders whose role matches it. See the 0.71.0 section of `docs/UPGRADING.md`.

### Patch Changes

- b9daf53: A whitespace-only `model` or `variant` is now refused everywhere a launch selector enters: a persona file's `model:`/`variant:` when it loads or is saved, `cotal spawn --model`, a manifest agent's `model`/`variant`, and every launch the manager admits, including a direct `Manager.startAgent` call. Before, the same blank value was dropped by the manager, rendered into the harness command and environment by the `claude`, `codex` and `opencode` connectors, and refused only by `jcode`, so one persona launched differently depending on who started it. The manager no longer coerces a blank model to absent, and the `jcode` connector no longer carries its own blank-variant check.
- 726a750: The tmux, cmux, Orca and Herdr runtimes now honour `LaunchSpec.confirm` as the PTY runtime does. Each reads its pane, presses Enter once when the declared prompt is on screen, and ends the seat with `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.` in the manager's log when it never appears. They used to press Enter five times on a one-second timer whatever the screen showed, so a dialog shown before the declared prompt was answered with its default. Core exports the shared `confirmWatch` they use.

  Each backend call the watch makes times out after one second: the screen read, the terminal lookup, the Enter, and the close that ends a failed seat. A call that times out is killed with SIGKILL, because Node waits for a timed-out child to exit and a CLI that handles SIGTERM would keep the manager blocked past the timeout. The status probes and other CLI calls that share those helpers are killed the same way when they time out. No read starts once the 15 seconds are up, so a backend CLI that hangs fails the seat instead of stalling the manager. The tmux watch ends a failed seat by closing the seat's pane in whichever window holds it now, so a pane swapped into the seat's first window survives. It reads, presses Enter and closes only on the tmux server that opened the seat's window, so after a tmux restart it never types into or closes a new pane that reuses the seat's pane id.

  A `confirm` prompt that is empty once ANSI codes and whitespace are removed, `""` included, is now refused before anything starts, and its launch files are removed. The PTY runtime used to start the child first and then throw, which left the child running with no handle to stop it and its launch files on disk, and every runtime treated `""` as no prompt.

- 518351a: A run's `turn` and `wait(down)` no longer read a seat as down while the manager still runs it. On a loaded host a live seat's presence heartbeats could stall for more than the 30-second lapse window while its process kept working, and the run failed the turn with L4002 (`lapsed`) although the seat went on to finish its step. Once a lapse is confirmed from presence, the run now asks the manager with `inspect`: if the manager still runs that incarnation, the 30 seconds start over; if the manager that spawned the seat no longer runs it, or that manager does not answer, the lapse stands and the turn fails with L4002 as before. In a space with several managers, another manager's miss does not count, since a manager knows only its own seats. The asking stops at a cancellation, the wait's timeout, or the turn's deadline or yield, so a late answer or refusal never replaces the timeout's `null` or the turn's own outcome. A run host's credential now carries the `inspect` request for this.

## 0.70.2

## 0.70.1

### Patch Changes

- 9c99ee5: The `clearChannel` doc comment now tells callers to pass a `channel-purger` cred. It named a `manager` cred, a profile that `mintCreds` no longer accepts. The comments on `seedChannelRegistry`, the `purger` profile and `cotal channels` now name the creds those paths use. No behavior changes.
- da6dba0: `ConnectorSetupAction.run`, `ConnectorAssist.run` and `ConnectorSetupProvider.status` are now function-typed properties, so TypeScript checks a provider's inputs strictly. As methods they were checked bivariantly: a provider whose `skills` action required a field the CLI never sends, such as `ConnectorSkillsSetupInput & { readonly token: string }`, compiled and then failed during `cotal setup`. It is now a compile error. Providers written in method shorthand keep compiling.
- 032522a: `writeSecretFileCreateOnly` now refuses with an `atomic-publish-unsupported` error when link publication is unavailable (ENOTSUP, EPERM, ENOSYS), removing the non-atomic in-place fallback that published the destination name before writing file bytes.
- 5c6c92d: The Claude Code lifecycle hook no longer loads the NATS client, zod or yaml on every event. It imports `runHookRelay` from the new `@cotal-ai/connector-core/relay` subpath, whose environment readers (`hasIdentity`, `controlFromEnv`) now live in their own module and read the launch material through the new `@cotal-ai/core/launch-material` subpath, so neither package's barrel is in the hook's graph. `dist/hook.cjs` drops from about 1.5 MB and 305 modules to about 10 kB and six, and a hook event with no mesh identity now costs what a bare `node` does. Both readers are still exported from the package root.
- 6d81d61: `liveKvEntries` now closes its scan iterator with a plain `await iter.close()`. It used to test for `close` at runtime, fall back to `stop()` when it was missing, and discard any rejection, none of which the pinned `@nats-io/jetstream` client can produce. A future client that drops `close` or rejects from it now fails the scan instead of being silently tolerated. No behavior changes with the current client.
- 66a0f19: `@cotal-ai/core` now exports `runAgentBearer`, the one runner for an auth provider's agent bearer argv: it owns the 30-second default bound, the 64 KiB output limit and the failure sentence, and returns the printed line. The CLI's foreground preflight, the manager's local and remote enrollment preflights and the connector's bearer refresh and manager calls all run through it instead of carrying their own copy. The CLI still scrubs the enrollment variables from the child environment it passes, and the connector still refuses an empty line.
- 2be1384: `probeConnect` reports `timeout` only when the dial ran out of its own budget. A peer that answered `CONNECT` with an `-ERR` whose text mentions a timeout, such as `-ERR 'Read Timeout'`, was graded `timeout`, so the off-registry preflight, such as `cotal join --token`, `--creds` or a join link, said the connect "did not complete within 8s" for a peer that refused at once; it is now `unreachable`, like any other refusal. The endpoint grades timeouts and closed connections by nats-core's `TimeoutError` and `ClosedConnectionError` classes instead of by message text, which also applies to the liveness probe and to the membership-watch cleanup.
- 25237f0: A workflow run that cancels a branch now withdraws what that branch relayed to a seat. The manager serves the reserved `cancel` (SPEC 13.6 item 4) for a turn it relays: the caller's own goal moves to `cancelling`, leaves `turn-pending` and ends `cancelled`, and a later yield of it is answered with that terminal. A goal that already ended is refused with its cached outcome, and one the manager does not relay is refused unchanged. The run sends it as a cancelled `turn`, `ask` attempt or escalated `checkpoint` unwinds, before the branch's scope settles, and its cancellation sweep sends it again for a process that died first. In a space with more than one manager, a cancel refused by a manager other than the one that accepted the relay is sent again until the accepting manager answers. A cancel the accepting manager refuses is sent again until it lands or the relay's deadline passes, and a failed read of that deadline is retried as well (a goal record that is not JSON fails the step at once), so a transient failure no longer lets the branch's scope settle with the relay still on the seat. Before this, a race loser's turn stayed on the seat: the seat could still pull and answer it, and because a seat is shown one turn at a time, the run's next turn to that seat waited behind it until its deadline. The hosted run's credential carries the new `cancel` row, and the manager's cluster document moves to revision 23.
- 6bd6099: An anycast a seat sends to a role it holds itself is no longer lost. The endpoint used to ack any message from itself as an echo on its DM inbox and role queue consumers, and on the role's work queue that ack deleted the only copy, so neither the sender nor any other holder, present or later, ever received the request. Those consumers now deliver the sender's own anycast, and its own DM, like any other addressed message. `cotal_anycast` counts the sender among the holders online at send when it holds the role, since its own task consumer can now take the request.

## 0.70.0

### Minor Changes

- fd07b1e: `remoteManagerClient.remoteManagerAuthorityRequest` takes an operation's coordinates as one named object instead of trailing positional arguments, and `remoteManagerRegistrationProof(owner, registration, contractArtifacts?)` computes the registration proof from the manager's identity coordinates instead of a request built with a placeholder proof. The proof digest and the wire request are unchanged.
- 2639a13: `AuthProvider.userCredentials` no longer returns `managerInstanceId`. A `manager-caller` credential's instance is the signed `act.managerInstanceId` claim in its bearer, the one `userViewAuth` checks. The reference provider copied the exchange response's field beside it, and nothing compared the two, so a provider whose result named a different instance than its bearer satisfied the contract while the CLI used the bearer's. `userViewAuth` also decodes each minted bearer once, through one typed decoder, where the manager-caller check read a second untyped decode.

### Patch Changes

- 66df6c0: `verifyClusterManifest` now names the manifest when the manifest itself is malformed. A manifest that is not an object, whose `v` is not 1, whose `root` is not a digest or whose `members` is not an array used to refuse with `cluster document does not validate: manifest ...`, which pointed at the root document. A host that registered with `clusterDigests` set to its cluster document's digest instead of its manifest's got that message for a document that was valid. The refusal now reads `cluster manifest <closure digest> does not validate: ...`, and `parseClusterDocument` keeps the `cluster document` prefix for faults in the document.
- 0ec35c2: A manager's endpoint reply now becomes a `ControlReply` through one core function, `controlReplyFrom`, which `cotal spawn -f`, the CLI's other manager calls (`cotal spawn --detach`, `stop`, `attach` and the rest) and `cotal_spawn` all use. Before, each caller copied the conversion and kept different fields. `cotal spawn -f` dropped the error code, the lifecycle-blocked details and their rendered `[lifecycle …]` facts, and the acceptance an uncertain launch keeps, so it could tell an `uncertain` launch from a `failed` one only by its text. `cotal spawn --detach` dropped that acceptance too, and a `stop` or `attach` whose name lookup was refused dropped the rendered facts. A refusal now carries the same code, details, facts and data whichever caller it reaches.
- 015f805: `serveControl` no longer drops a control reply that cannot be published. A reply larger than the broker's `max_payload` used to be swallowed, and the caller waited out its request timeout with nothing to tell a refused reply from a dead service. The responder now answers with `ok: false` and an error giving the reply's size in bytes and the `max_payload` refusal, and it emits `error` when that refusal cannot be published either. A handler reply that does not serialize is answered as an error the same way a throwing handler is. This affects every delivery daemon control verb, including `listMemberships`, whose reply is unbounded.
- 2cbfe9c: `@cotal-ai/core` exports `isUserNkey`, the shape rule for a user nkey public key, and every parser in core and `@cotal-ai/auth` that checks a user nkey calls it. `mintPublicUserJwt` now refuses a non-string `publicId`, such as a boxed `String`, as every other site already did. Decisions for string ids do not change.
- b413e2a: `authorizeRemoteManagerRenewal` now takes its run observation as the exported `ObserveManagerRun`, built on core's new `HostedRunAttempt`, instead of an inline shape whose `state` was a plain `string`. `observeHostedRunAttempt` returns `HostedRunAttempt`, so its `state` is a `RunState`. A misspelled or unknown run state in an observation, or in a comparison against one, now fails the typecheck where it used to compile. Renewal accepts and refuses the same runs as before.
- 7986785: The connector and the CLI now print every peer with one label, from the new `peerLabel` in `@cotal-ai/core`: `name/role`, or the bare name for a peer with no role, with any line break or bracket shown as a space. Before, `cotal console` dropped a role equal to the name and its roster pane showed the name alone, the console's managed-agent row and the spawn line printed `name (role)`, and only message attribution sanitized the role, so `cotal_roster`, the orientation card, the ambiguous-DM candidate list, `cotal endpoints`, `cotal status` and `cotal ps` printed a role holding `]` or a newline verbatim. The DM target check that refuses a pasted label compares against the same label.
- 12bfc34: The credential-profile and permission comments in `provision.ts`, and the `note` strings that `credentialLifetime()` returns, no longer cite internal plan labels such as `P2 item 6`, `D5 slice 5` or `PR 1.5`. Each note still states what the credential is for and how it is renewed. For example, the `goal-writer` note now reads "self-mediated goal-writer for spawn-as-action; the manager re-mints for the SAME nkey on renewal, disjoint from the serve credential". The comment above the CLI-surface profiles now describes that group instead of the deleted allow-all `manager` profile. Lifetime classes, default expiries and permissions are unchanged.
- 4dcfa0b: The run admission and run attempt requests from a registered manager now refuse a `requestId` outside the 22-64 character idempotency token grammar and an `actor` that is not an owner token, as the other registered-manager requests already did. The manager-service authority request also refuses such an `actor`. Core exports `parseRemoteManagerEnvelope`, the one parser for the fields every registered-manager request carries, and the auth parsers call it in place of their own copies.
- 8dc360c: A hosted run no longer fails a step with the broker's `rename .../o.dat.tmp .../o.dat: no such file or directory` when its journal replay recreates its replay consumer while an earlier consumer of the same name is still being removed. The replay consumer is now created in memory storage, so the broker writes no consumer state files for it. A replay consumer an earlier release left in file storage is removed and remade like any other leftover, rather than refused.
- cce8dad: `@cotal-ai/core` exports `singleDocumentClosure(document)`, which returns the §13.7 closure manifest `{ v: 1, root, members: [] }` of one self-contained document and the manifest's closure digest. It builds the manifest with `buildContractClosureManifest`, so every closure manifest core mints follows one rule. The auth and manager service contracts and `VOID_SCHEMA_DIGEST` now build their closures with it instead of each writing the manifest by hand, and the platform host example in `docs/embedding.md` uses it. Every digest they produce is unchanged.
- c7e0c0a: A targeted manager call that reaches a manager not hosting its target is now repaired instead of refused. Each manager resolves targets against the agents it runs, so in a space with two managers the class queue could hand a named `cotal_despawn` of a live agent to the sibling, which refused it as `expired` with no outcome, the same reply a retired agent gets. The refusal now carries `outcome: not-executed` and a `ai.cotal.ep.target-unmapped` detail saying that manager holds no mapping for the target, and an unpinned call re-describes and re-issues it within the existing split-repair bound. An agent that no manager hosts still ends in the `expired` refusal once that bound runs out, and a pinned call gets the refusal of the instance it named.

## 0.69.0

### Minor Changes

- 2d45766: The cotal config reader now refuses a shared MCP server that cannot launch as written, naming the file and the field (`cotal config <path>: connectors.<name>.mcpServers.<server>.<field> must be ...`). A wrong-typed `command`, `type`, `url`, `args`, `env` or `headers` used to pass the reader and fail every Claude spawn with a bare `TypeError` that named neither, and a server with no transport to start (no `command` for stdio, no `url` for http, sse or ws, or any other `type`) was forwarded to `claude` and silently never loaded. `cotal setup` copies a server from the Claude config by the same check. A config file that holds such a server now refuses every spawn until it is fixed; `docs/UPGRADING.md` lists what to check before upgrading.
- 4500563: A filesystem SecretStore identity is now `{kind: "fs", root, id}`, where `id` is a random value the store records once in `store.id` inside its own directory. No key of a filesystem store and no `cotal deliver --creds` file may be that file under any name the filesystem resolves to it, compared by device and inode so a case-insensitive spelling or a link counts, and a `store.id` that is a symbolic link or holds anything but a lowercase UUID is refused, so neither a credential nor another key is ever published as the id. Two filesystem identities match only when both the root and the id match, so a manager on another host whose workspace root has the same path as the delivery daemon's no longer counts as the daemon's store, takes no daemon-credential renewal lease, and no longer blocks `cotal doctor auth --fix` on the broker host. A daemon answer with no `id` is refused, so the manager and the delivery daemon must run this release together. `FsSecretStore` takes the root its identity names as its second constructor argument instead of a full identity.
- d29d4d3: A remote manager now verify-evicts its credential family through its host with one maintenance request per 256 holders instead of one per holder. The `evict-family-principal` request carries `principals`, 1 to 256 distinct holders, in place of `principal`, and the result carries `evictions`, one `EvictionResult` per principal in request order, in place of `eviction`. The host reads the caller's `epcred.manager.<instanceId>` family once per request, refuses the request when any named holder is outside it, and evicts the set in one `evictPrincipals` sweep. Before, each restart cost one host request, one family read, one credential mint and one daemon sweep per holder, so the host's work grew with holders times family rows. `registerRemoteManagerAuthority` now takes an `evict` that answers one verdict per holder for a set, `makeDeliveryAdminHolderEvictor` answers one `EvictionResult` per holder, and the registration barrier's `evictMax` option is removed, since every evictor now takes up to `EVICT_PRINCIPALS_MAX` holders per call. A remote manager and its issuing host must upgrade together.

### Patch Changes

- 03a7405: The doc comment on the legacy artifact-store size constant no longer opens with a stale sentence calling it the store's `max_bytes` cap. An unclosed opener had merged that sentence into the real comment, which says the store is created uncapped and the 4 GiB value is only recognized to migrate legacy stores. No behavior changes.
- a256e2f: A completing registration reopen now decides whether to keep or advance the instance's `processEpoch` from the issuance gate alone: the epoch advances once the gate has committed a registration (`registrationRevision` above 0). The normal path used to ask the records store whether the spec key had any entry, while a resumed registration asked the gate, so the two could commit different epochs for the same history if either store were rebuilt. On histories the shipped paths produce, both answers are unchanged.
- 3f3d04a: A followed `invokeService` call (a `spawn` or `launch` that follows its goal, such as `cotal_spawn`) now resolves the endpoint before the submission starts. A describe the broker refused or nobody answered used to be reported as a submission whose outcome was unknown and that "may have been accepted or executed", although nothing had been published. It now surfaces as its own error, and an unanswered describe keeps its `ai.cotal.ep.unanswered` marker. A `failed-precondition` from the resolve is still retried once. The resolve counts against the call's deadline, and stopping or cancelling the call, or reaching that deadline, while it resolves reports `not-executed`. A describe or command publish that the broker refuses now carries `outcome: "not-executed"`, so a followed call whose command the broker refuses, such as a spawn from a credential without the `spawn` capability, also no longer says it may have run.
- 5eb1e24: A manager's clean stop no longer deletes a successor's service registration. When another process had registered the same manager instance before the stop ran (for example after a long pause, or a successor that started while the stop was still draining), the stop removed the successor's record and every later `cotal ps` failed with `service "manager" has no live registered instances`. `deregisterServiceInstance` takes an optional `registrationRevision` and returns `superseded` without deleting anything when the spec is at another revision. The manager passes the revision it registered at; `cotal deregister-instance` stays unpinned.
- 69232cd: The membership watch callback no longer builds a KV watch entry for every feed message and then discards it. `onChange` takes no argument, so the per-message entry and the replay countdown behind it were never read. `watchMembership` still calls `onChange` once per entry, initial replay included.
- 93716c3: The loopback check that lets plain http carry a credential now has one definition, `isLoopbackLiteral` in `@cotal-ai/core`. `agent-bearer --exchange-url`, the pinned exchange, enrollment redeem, the managed handoff reader and workspace `isLoopbackHost` all call it, so a fix to the rule can no longer reach only some of them. It parses the address, so every IPv6 spelling of `::1` is loopback and a dotted host that is not an IPv4 literal, such as `127.0.0.09`, is not. `isLoopbackHost` keeps only the legacy IPv4 canonicalization a `nats://` host needs.
- 9772fd4: A presence-watch rebind now decides whether the bucket is empty from the typed consumer info the bind already reads. It used to reach the pending count through an optional-chained cast over private nats.js fields, so a client release that renamed one of them would have left the count undefined and skipped the empty-bucket handling without any error: a non-registering observer's view went stale again every liveness window, and a registering observer never re-published its own record.
- 06429be: `cotal status` and `cotal endpoints` now date a presence row the way `cotal_roster` does. Both print how long the status has stood, such as `unchanged for 40m`, and the age of the activity, such as `(set 9h ago)`, and neither prints an age for a stamp that is not a finite number: `activeAt: "nope"` printed `active NaNd ago`, a `null` condition start printed an age counted from 1970, and `1e400` printed `active 0s ago`. Core exports `presenceAges`, which decides which facts a row dates, and `formatAge`, the one compact age formatter, so the CLI and the connector no longer keep separate copies.
- adab793: Resolve an agent's read list through one core function, `resolveReadAcl`, at every site: the persona loader, the session config, the manager launch, foreground `cotal spawn` and its user-mode grant, `cotal mint` and the manifest persona merge. An explicit empty `allowSubscribe` now reads `subscribe` everywhere, as an omitted one does. Before, the session refused a persona the loader had accepted. The manager also granted and recorded an empty read list while the provisioner recorded `subscribe`.
- 539266a: `CotalEndpoint` no longer emits an `error` event for a publish denial that the broker already returned to a request. nats.js rejects the request with the denial and also reports the same denial on the connection status, so a call that handled it as its result still produced an `error`, and an endpoint with no `error` listener crashed. An observer's `dmHistory()` returned `[]` and then took down a host with no listener. Refused subscriptions and refused publishes that no request was waiting on are still emitted.
- 0c5b205: `cotal run start`, `resume`, `ps`, `journal` and `answer` now re-describe and re-issue an unpinned manager call that a sibling manager refused before running it, up to the same 16 attempts the CLI's manager commands use. Before, one such refusal ended the command, so in a space with two managers about half of these calls failed with a refusal saying the command was not run. A hosted run's own manager calls now use that bound too instead of 8. The repair is one core helper, `invokeRepairingSplit`, which the CLI and the runtime both call.

## 0.68.0

### Minor Changes

- 6141e7b: The issuing host no longer signs an answering run operator for a checkpoint token a participant manager names. The manager's request now names the run and step it answers (`operator.answers: { runId, stepKey, amend? }`), and the host requires that run admitted on the manager's instance, reads the pause's token off the run's journal under a read it mints for that run, and requires a served answer to name the same run and step as the request it observed. Before, a manager could be issued the answer and settle writes for another instance's waiting pause. The pause lookups `openCheckpointToken`, `settledPauseToken`, `stepPauseToken`, `CheckpointNotOpen` and `CheckpointNotAmendable` move to `@cotal-ai/lang`; `@cotal-ai/runtime` still exports the first four. A participant manager and its issuing host must upgrade together.
- 585fdb2: Connectors launch on the model and variant their launcher resolved. `LaunchOpts.model` and `LaunchOpts.variant` are now the launcher's resolved values (the flag, else the agent file's `model:` / `variant:`), and every connector renders them as given instead of reading the agent file again in `buildLaunch`. Before, a model the launcher did not resolve was taken from a later read of a file that could have changed since, so the seat could run a model the launcher never checked or recorded, and a supervised restart re-read it each time. The in-session config takes the model and variant from `COTAL_MODEL` / `COTAL_VARIANT` only, so the card and the orientation pin no longer report a model the seat was not launched on. The Hermes connector no longer falls back to `HERMES_MODEL` from the spawning process, including one `spawn.env` forwards; set the model with `--model` or the persona's `model:`. Code that calls `buildLaunch` directly must pass `model` and `variant` itself.

### Patch Changes

- 4120c97: `cotal_anycast` no longer answers `Sent to one @<role>.` when no seat may hold the role. It now reports what the sender knows: `Request stored as seq <N> on the @<role> queue (<k> holders online at send; delivery not confirmed).`, with `<role>` spelled as the subject routes it and the count read from the roster a moment before the publish over every seat whose role routes to that queue, never counting the sender, and `holders unknown at send` while the presence view is not current. `CotalEndpoint.anycastAttributed` returns the JetStream publish ack alongside the message, the way `unicastAttributed` does; `anycast` keeps its signature, and `routeToken` is exported so a caller can name the queue a role routes to.
- 218006f: A bearer command that fails without printing a sentence of its own now reports its cause. The agent auth preflight in `cotal spawn` and in the manager, and a running agent's bearer refresh, reported such a failure with Node's `Command failed` line, which repeated the whole bearer argv (exchange URL or state dir, space, owner, actor, token file and health file) and never said whether the child timed out, was killed or exited. The error now says the bearer command timed out after its limit, was killed by a named signal, or exited with a named code and printed nothing. A failure the command explains on stderr is still reported with that sentence. `bearerCommandFailure` in `@cotal-ai/core` builds the error.
- 681c5b0: A supervised Claude seat whose directory the manager host's own Claude does not trust is now refused before it launches, with an error that names the directory and Claude's workspace-trust dialog. Claude opens such a directory on that dialog, whose default answer exits, so the seat used to die on launch with only `EntertoconfirmEsctocancel` as its last output. Trust is read as Claude reads it: a parent directory's trust counts up to the root of the directory's own Git repository, and a linked worktree shares its main checkout's trust. The manager passes the seat's directory to the connector as the new `LaunchOpts.cwd`, so a spawn, a supervised restart and a preserved-seat resume are all checked. A foreground `cotal spawn` still shows the dialog in the operator's terminal. A carried resume uses the same check.
- 0d806ae: A `liveKvEntries` scan whose consumer nats.js rebuilt no longer retries the delete twenty times and swallows every error. The cleanup now waits until the broker has answered every create the rebuilds sent, then sends one delete for each consumer the scan named, newest first, so a successor whose create was still unanswered when the next rebuild fired, or when the scan ended, is no longer left on the broker. A not-found delete counts as gone. A refused delete, from a profile without `CONSUMER.DELETE`, ends cleanup and leaves the consumers to the broker's inactive threshold. A create that got no reply from the broker before a timeout or a closed connection, whose delete then answers not-found, is reported, because it can still land. Any other delete failure is now thrown, for a scan that was rebuilt or not, instead of being swallowed. A cleanup failure never replaces the scan's own error, its cancellation reason or `IncompleteKvScan`.
- 9b439e8: `mintPublicUserJwt` in `@cotal-ai/core` now takes only what it signs with: the space and the account's public key and signing seed. The auth service passed it that partial context behind a cast that turned the type check off for every remote-manager credential it signs. It now passes the context typed. Its authority plane also opens the auth KV view once and reads every manager issuance gate through one helper, where each operation used to reopen the view and rebuild the gate inline. The activate arm's duplicate missing-gate check, which could never run, is gone.
- f018376: A peer's `name/role` roster label used as a target is now refused with the peer's bare name in the message, everywhere a peer is resolved by name: `cotal_dm`, `cotal send dm`, `cotal deliver pending`, the console and `join`'s `/dm`. It used to read as an unknown peer. The label is not resolved as an address because `/` stays reserved for `owner/name` handles.
- 6a1789b: `--share-tools` and a roster `share-tools:` list now accept only servers the cotal config declares. A name inherited by every JavaScript object, such as `toString`, `constructor` or `__proto__`, is refused like any other undeclared name, where it used to launch the agent with that server silently missing. A server the config does declare under the name `__proto__` is shared when selected instead of being dropped.
- 237c813: `cotal_spawn` now returns an uncertain launch as a pending result instead of a tool error. A worker that has not joined the mesh within its readiness window is still managed and may yet join, so the result names the allocated agent, its id and its manager, and says to watch the roster, because spawning again starts a second agent. A launch that exits stays an error. The goal follower keeps the acceptance as the reply data of any terminal other than `succeeded`, and `ControlReply` carries the endpoint error code, so the tool keys on the `uncertain` code rather than on the message. A pinned-model spawn that settles uncertain reports its recorded pin the same way.

## 0.67.0

### Minor Changes

- 5b0da88: Breaking: the issuance-gate types now carry the op rule the gate parsers already enforce. `EpGateRow`, `EndpointGateRow` and `EpGateState` declared `op` optional in every state, so each reader re-derived it with placeholders, assertions and fallbacks for a case the parsers refuse. They are now a union on `state` over a shared `GateOp`: `open` carries no op, and `frozen` and `retired` always carry one. A reader that has checked the state reads `op` directly, and an in-memory gate or barrier that freezes or retires without recording its op no longer compiles. Because they are no longer interfaces, an `interface` that extends one fails with TS2312; declare it as an intersection such as `type CustomGateRow = EpGateRow & { custom: string }` instead. The endpoint gate's mint fence and registration barrier also read the `epgate` row through one shared reader and one mapping into `EpGateState`, so the two `observe` members can no longer refuse a DEL marker or carry the row's fields differently. Gates that parsed before parse the same way, and the refusals are unchanged.
- e65ec69: Breaking: `LifecycleMapping` is now a union on `state` that carries the op rule `parseLifecycleHead` already enforces. It declared `op` optional in every state, so each head reader re-derived the rule with a `<none>` placeholder, an `undefined` in a message or a conditional `opId` for a case the parser refuses. A `retiring` head now always carries its retirement op, and an `active` or `retired` head carries none. A reader that has checked the state reads `op` directly, and an in-memory head that is `retiring` without its op, or `active` or `retired` with one, no longer compiles. Because it is no longer an interface, an `interface` that extends `LifecycleMapping` fails with TS2312; declare it as an intersection such as `type ActiveMapping = LifecycleMapping & { state: "active" }` instead. Heads that parsed before parse the same way, and the refusals are unchanged.
- f389576: `cotal spawn --resume <id> --detach --on <instance>` carries a Claude session held on the operator's host to a manager on another host, as `docs/design/resume-transfer.md` lays out. The CLI finds the transcript with the connector's new `resumeTranscript` locator and writes it into a JetStream Object Store bucket owned by the target instance, in chunks sized to the broker's `max_payload`, as a chain that an interrupted carry continues. The manager's new operator-only `transcript-receive` command stages it, removes the broker object, and issues a one-time `resumeClaim` that `spawn` consumes; a re-run of the same bytes moves none. The seat forks the transcript in a seat-private Claude home that authenticates with an environment credential, and `cotal ps --wide` names the source host, session, digest and carry time. The manager cluster document moves to revision 21. Two one-shot credentials carry it on an authenticated mesh: a `transfer-writer` the CLI mints from the space's signing seed for the one transcript it hashed, or on a user-auth mesh exchanges from the operator's login as the new `transfer-writer` view (scope `admin`), and a `transfer-reader` the target manager mints for its own bucket on each receive or sweep, or that the host issues a remote manager through the new manager-service `transferReader` operation. A carried seat records the digest of the transcript Claude forked, and the manager stops a seat whose record does not match the carried bytes, including one whose launch was uncertain and that joined later. Space deletion lists the transfer buckets and deletes them: `deleteSpace` given the space's trust material mints its own `teardown` naming them, and it now throws naming every stream it could not delete instead of reporting success. The console space picker deletes a space this host registered as a static-auth mesh that way. The `transfer-writer` view, and the broker connection minted from it, lives at most five minutes, the static credential's lifetime.

### Patch Changes

- 48f18d0: Remove sentences from shipped comments in core, lang, the CLI and the manager that described what earlier revisions of those comments claimed. The request-path validation note in `endpoint-envelope.ts` now states as current fact that registration-time profile bounds do not replace request-path enforcement, with the `uniqueItems` measurement under it. The barrier-window note in `endpoint-action.ts`, the lang worker header, the worker result backstop, the `--rotate-sys` broker check and the manager's goal-writer epoch belt keep their contract text and drop the history. No behavior changes.
- e85e1fd: An agent's manager calls now repair a class-queue split as the CLI does. In a space with more than one manager, a call can reach a manager other than the one it resolved against, which refuses it before running it. `CotalEndpoint.invokeService` re-described and re-issued that call only once, and the re-issue splits again at the same rate, so with two managers about a quarter of `cotal_spawn` and `cotal_despawn` calls still failed. A spawn whose seat came up was reported as `Couldn't spawn` when the goal-result read that follows it split, and a named despawn was refused with `WAS NOT RUN`. The endpoint now re-issues up to 16 times, the bound the CLI already uses, which core now exports as `BIND_SPLIT_REISSUES`. A named `cotal_despawn` also asks its `inspect` lookup again when the manager that answered names a sibling instance as the owner, until the owner answers, within the same bound; before, it refused a live seat whenever the lookup reached the other manager.
- 79e5268: Every request that carries a manager's `identities` now goes through one parser, `parseRemoteManagerIdentities`, and one name list, `REMOTE_MANAGER_IDENTITY_NAMES`, both exported from core. The run admission and run attempt parsers had their own copy, which checked only that each id was a string. A non-nkey id got through to the proof check and was refused there as `permission-denied`, and a wrong key set got a message that did not name the expected keys. Both now refuse with the same `bad-request` messages as the other manager requests: "identities.<name>.id must be a user nkey" and "identities must contain exactly supervisor, executor, serve, goalWriter, sessionLedger". The auth parsers, the credential checks in authority issuance and the manager's standing renewal checks now use the shared list too, so a change to the identity set happens in one place.
- 954a78b: A `readHistory` page is now sized against the whole reply the delivery daemon sends, including the `ControlReply` around its items. `fitHistoryPage` charges that shell, and the daemon fits the page to the broker's `max_payload` as `maxPayload` reports it. Before, the items alone were fitted to 90% of `max_payload` while that headroom was documented as already covering the reply, so a page that filled the budget produced a reply larger than the budget it was checked against. A page can now use the full `max_payload`, and its reply never exceeds it.
- 562a56b: `@cotal-ai/core` now exports `UserCredentialsRequest`, the one request type `AuthProvider.userCredentials` takes. The reference provider uses it for both the local and the remote client arm: the remote arm takes the request object instead of each coordinate as a positional parameter, and both arms send the `/exchange` body from one builder. A coordinate can no longer reach one arm's exchange body and miss the other's, and two coordinates of the same type can no longer be swapped at the remote call. The exchange body on the wire is unchanged.

## 0.66.1

## 0.66.0

### Minor Changes

- 658c1b8: Breaking: the `ai.cotal.ep.lifecycle-blocked` refusal detail now reports only the state the refusing site read. `headState` is optional and set only where the lifecycle head was read; a new `gateState` (`frozen` or `retired`) is set where the issuance gate was read. A gate frozen by a takeover, a registration or another retirement used to report `headState: "retiring"` over an active head or a service instance with no head, and a retired gate reported `headState: "retired"` with no head. `blockedOp` is the gate's own op kind instead of defaulting to `registration`, and `registerServiceInstance` refuses a frozen gate observed without a valid op (a string `opId` and one of the four op kinds) as `internal`. The manager's reserved-name refusal no longer claims a head state. A client that read `headState` from a gate refusal must read `gateState`.

### Patch Changes

- a07f732: The docs now state the first process epoch. SPEC §13.7 and `docs/embedding.md` say that the first registration of an instance commits epoch 0, that epoch 0 is open and serving like any later epoch, and that each later start of the same instance commits the previous epoch plus one, so a consumer or sweeper never treats 0 as absent or not ready. `docs/embedding.md` also states that `awaitHostFence` takes any non-negative safe integer epoch, 0 included, and refuses any other value with `bad-request`. No behavior changes.
- be53e2d: `parseIssuanceGate` and `parseEndpointGate` now validate a gate's op intent through one shared grammar. Each parser used to carry its own copy of the SPEC 13.1 op rules, and the endpoint copy wrote the op kinds and gate states as inline lists, so a change to the kind set reached only the agent gate and the two families could disagree with nothing failing. Both parsers accept and refuse the same rows as before. The endpoint gate's refusals for a frozen or retired gate without its op, and for an open gate with one, now carry the same explanation as the agent gate's.
- af779f9: Core exports `registerServingInstance`, which runs `registerServiceInstance` and then authorizes the instance's serve grant and writes its `ready` status at the `processEpoch` and `registrationRevision` that registration committed, both fenced on the registration barrier's read of the issuance gate. It returns `{ registrationRevision, processEpoch, grant }`, and an optional `status` adds fields to the ready status. The auth plane's own boot registration, the manager's boot registration and `registerRemoteManagerAuthority` now call it instead of assembling the grant and status by hand, so the epoch these steps run at comes from one place. Their behavior is unchanged.

## 0.65.0

### Patch Changes

- ba5468d: A platform composition that hosts the auth context can now get the host incarnation that a delegated user intent pins as its executor (SPEC 13.16). `PlatformControlInput` takes an optional `host: { endpoint, clusterDigest, artifacts }`: the reverse-DNS endpoint of the host process that runs the intent flights, the closure digest of its §13.7 cluster and every contract artifact that closure needs. The auth plane self-authorizes that one name, and a single-label name is refused at start. With it, `AuthServiceHandle` gains `registerHostIncarnation(instanceId)`, which publishes the artifacts, registers that instance through the same ceremony the auth plane runs for its own `auth` endpoint, and returns `{ instanceId, processEpoch }` with the epoch that registration committed, `observeHostGate(instanceId)`, the sweeper's point-in-time read of that endpoint's issuance gate over the context's own connection, and `awaitHostFence(instanceId, processEpoch)`, which resolves with the gate once it is no longer open at that epoch, or with null once it is absent. A host that registers its persisted instance id at every start fences its predecessor and advances the process epoch, so a restarted host reads its earlier incarnation as gone. A start whose confirming read of the gate finds that a later start of the same instance registered is refused with `conflict`. The returned epoch stays current only until the next start registers, which can happen before the call returns, so the host arms `awaitHostFence` with it before it admits or recovers any flight and stops serving when the hook resolves. `docs/embedding.md` and `docs/design/delegated-user-launch-intent.md` describe all three members. Core's KV issuance gate adapters (`serveIssuanceGateKv`, `provisionEndpointGateOpen`, `endpointRegistrationBarrier` and `readEndpointGateGeneration`) tokenized the endpoint name twice, and the registration repair cursor rebuilt its key from the token, so every reverse-DNS endpoint threw before it reached its gate or partway through its registration. They now carry the name and leave the key builders to tokenize it. Single-label endpoints are unchanged. Core's `registerServiceInstance` also returns the `processEpoch` its completing reopen committed, so a caller no longer reads the epoch back from a gate that a later registration may already have advanced; the auth plane's own registration takes it from there.
- 451ffee: A presence observer now drops a bucket record whose `card.name` or `status` is missing or has the wrong type, or whose `ts` is not a finite number, counts it in `presenceBindingDropCount` and reports it on the `warning` event. Before, a record whose `ts` was missing or text such as `"nope"` stayed live in the observer's roster after its key expired, because the staleness checks compared `NaN` with the liveness window. A record with a non-string `card.name` or a `null` value threw inside the presence watch loop, which ended the watch and surfaced as an `error` event.
- f01aa7c: A manager start now serves at the process epoch its own registration committed. Both the boot registration and `registerRemoteManagerAuthority` read the issuance gate again after `registerServiceInstance` returned and took that read's epoch, so a start that a second start of the same instance superseded in between authorized its serve grant at the successor's epoch, and the remote path returned the successor's epoch and registration revision as its own. `registerServiceInstance` now returns the `processEpoch` its completing reopen committed, both registration paths use it, and the serve grant's epoch check refuses a superseded start with `expired`.
- 2cef9e6: A caller now validates a request's args in the form they are sent, so a key whose value is undefined, which JSON drops, no longer fails a responder's closed input contract. A `cotal spawn --detach` from a current CLI was refused by every manager released before `defaultAgent` existed, even with `COTAL_DEFAULT_AGENT` unset. A caller-side args refusal is now marked `not-executed`, since nothing was published. Args that JSON cannot carry, such as a BigInt, get the same `bad-request` refusal. A refusal that names a key the responder's contract does not declare carries an `ai.cotal.ep.undeclared-arg` detail. The CLI reads that detail on manager commands and reports version skew with its own version, where it used to print a bare schema error followed by a warning that the request may have run.

## 0.64.0

### Minor Changes

- d121d21: Design record for carrying a detached `cotal spawn --resume <id> --detach --on <instance>` session to a manager on another host (`docs/design/resume-transfer.md`). The transcript moves through a per-space JetStream Object Store bucket for the target manager instance, in chunks sized to the broker's `max_payload`, with a chunk chain that resumes an interrupted upload and a content-addressed staging copy that makes a repeat move no bytes. The manager gains the operator-only `transcript-receive` command and `spawn` gains a one-time `resumeClaim`. The carried transcript is placed in a seat-private Claude config home that authenticates with an environment credential, and `cotal ps` and `cotal attach` show where a seat was resumed from. The implementation follows this record in the same change.

### Patch Changes

- 6c79419: A registration refused because another instance holds the endpoint governance slot now carries an `ai.cotal.ep.foreign-slot-held` detail with the holder's instance id and the condition that refused (`no-seam`, `unreadable`, `garbled`, `behind` or `in-flight`). A remote manager reads that detail instead of matching the refusal's message, and asks its host to reconcile the holder only when the holder's gate is still frozen at the slot's stamp. Before, it asked the host for every foreign-slot refusal, so a holder gate that was missing or read below the stamp surfaced the host's "no endpoint gate" or "not frozen" refusal in place of the registration's own, and rewording the core message would have turned the recovery off with no failing check.

## 0.63.0

### Minor Changes

- 22e210a: Start an already-enrolled managed agent in a child outside the manager's filesystem (SPEC §13.17). A runtime may offer `Runtime.spawnDelegated(launch, handoff)`. A manager whose runtime does enrolls through `enrollManagedAgent` once, refuses `--resume`, a manifest agent's `continuity: exact`, `--cwd`, shared MCP servers and non-string launch options before enrolling, never builds a local launch for the seat, and hands the lifecycle off at most once as one closed `cotal-managed-handoff/v1` value carrying the issued owner, actor, host-chosen lifecycle UID, sentinel, pinned exchange base and the raw actor token, which the host never receives. `delegatedSeatCommand` builds the child's `cotal spawn --expect-owner <owner> --expect-lifecycle-uid <uid>` command with `COTAL_MANAGED_HANDOFF_FILE` naming the handoff file. The `cotal` entry takes and deletes that file and drops the variable under any letter case before it parses flags, prints help or loads extensions, including when it refuses an older Node, and refuses spellings that name different files after deleting each of them. The spawn refuses a foreign space, owner, actor or lifecycle UID, an unknown field, a wrong kind and a file that is not a private regular file before any broker connection or exchange request, then runs the enrollment-redeem consumer without redeeming or minting, and exchanges through `agent-bearer --exchange-url` unchanged. No refusal on that path echoes a value from the handoff: the registration's server, exchange and enforcement checks, the local state this machine keeps for the space (its mesh record, user-auth state and agent secret files), target resolution, the policy refresh, the broker preflight, the agent auth preflight and the event-plane policy each refuse with a fixed sentence naming the field and the phase, whether a check fails or a filesystem, exchange or broker error is thrown under it, and an actor that is not a single token or a space that cannot name local state is refused as malformed before any plane. Readiness stays presence-observed, so a lost create acknowledgement settles uncertain and stays held. Every stop of a delegated seat, the reap of a child whose parent exited and a destructive manager shutdown included, runs prepare-retirement, then the handle's fenced close by `managedRuntimeKey`, then the terminal barrier. A preservation cut refuses a delegated seat at prepare time, and a manager stop after a refused cut retires it the same way. A provider resource is bound to that key only by the provider's authenticated answer to its create. The design record, the embedding guide, the CLI and configuration references and SPEC §13.17 describe the shipped shape.
- c975258: A logged-in user can now run hosted workflows on a user-auth space. The auth callout issues an interactive user's `manager-caller` view as an issuance (SPEC 13.15): it chooses the generation, records evidence whose one source is the user's actor-ledger row, and writes the accepted row under a token derived from the connection's inbox nonce, renewing that generation on a reconnect whose ceiling is unchanged. `cotal run` and the other manager calls read the generation back with the new `issuedUserCaller` and ride `ep.v1`, so `cotal run start` against a participant manager started with `cotal supervise` is admitted. The issuing host admits a run from a user caller only for the manager's registered owner, and a participant manager now forwards the served subject of every caller resume and answer, which the host checks against the run's owner and the caller's live issuance; a legacy-rail resume is refused. The issuing host subscribes to those resume and answer request subjects itself and issues for a forwarded one only when it observed that request, only once, and only for the run a resume's envelope names or the endpoint and amendment an answer's envelope names, and never for a request bound to another manager instance or epoch or declaring another class or pinning another contract than the manager registered for that command. Every answering operator issuance must carry that served subject, and an amendment's carries `answers.amend: true`, which the host accepts only for a pause settled with an accepted answer, so `cotal run amend` works on a participant manager. A user caller starts, resumes and answers runs only on the participant manager that user registered, and a static caller keeps its admission there. A managed seat's manager call keeps the legacy rail when the broker refuses its accepted-row read, which surfaces as a request error caused by the permission violation. Revoking or re-granting the actor makes its issuances dead at the next resolution. New exports: `connectionAcceptedToken`, `actorLedgerSource`, `actorLedgerSourceBucket`, `parseActorLedgerSource`, `issuedUserCaller` and `isDerivedOwner` in core, and `ledgerActorSourceIsLive` and `UserCallerIssuer` in auth. `manager-caller` joins the issuable profiles, and the `issuer` profile gains the per-key read of the accepted store. SPEC §13.15 gains a **User-auth issuance** paragraph and §14.8 a **User-auth runs** paragraph, both insertions; `docs/design/user-auth-run-start.md` records the path, and `docs/cli.md`, `docs/workflows.md` and `docs/run-a-mesh.md` describe it. `docs/run-a-mesh.md` also says the stock auth service refuses managed-agent enrollment and retirement preparation for a host platform to intercept.

### Patch Changes

- 62ebc6b: Drop the stream-wide `CONSUMER.DELETE` grants from the observer, admin and agent profiles. An observer could delete another principal's live presence, channel-registry and membership watches and the delivery daemon's `fanout` durable, and an agent could delete a peer's presence and registry watches; those deletes are now refused by the broker. A client's refused delete of its own ephemeral watch, membership snapshot or history consumer, including the predecessor a watch, membership snapshot or history read deletes when it rebuilds after a stall or a delivery gap, is treated as handled and raises no `error` event, and the broker removes that consumer five minutes after its last interest.
- cb6a0bf: A presence record now says when its status was entered. `ts` is the last heartbeat, so an activity that was true when an agent set it stayed on the roster long after it stopped describing anything, and nothing could tell it from a fresh one. Presence gains an optional `statusSince`: the epoch ms when the instance entered its current status and activity. A change to either moves it, while a heartbeat or a repeated report does not, and an offline record carries none. `cotal_roster` prints its age beside the status, such as `idle · unchanged for 40m`.
- 5738154: A restarting manager on an authenticated mesh now verify-evicts its superseded credential family in one shared sweep per 256 holders instead of one holder at a time. The family keeps a ledger row for every credential an earlier incarnation was issued, and every boot adds fresh goal-writer and session-ledger holders, so the re-registration's eviction step grew with each restart: every holder cost a freshly minted credential, a new broker connection and its own delivery-admin request, and the progress cursor was rewritten after each one. After enough restarts the manager stayed off its endpoint rails for minutes while `cotal ps` got no answer from it, and a sweep that outlived the executor window looped on `manager registration executor expired`. Re-registration now sends the pending holders through the `evictPrincipals` verb that `cotal reconcile-gate` and the boot self-heal already use, records the verified ones after each request before it sends the next, and still leaves the gate frozen when any holder is not verified gone. `cotal reconcile-gate` and the boot self-heal now also record each request's verified holders before the next, so a family past 256 holders keeps the requests that already succeeded when a later one is refused or the executor window closes. The registration barrier's `evict` seam in `@cotal-ai/core` now takes the holder set and answers one verdict per holder, and the barrier's `evictMax` caps how many holders one call carries. A remote manager's host still evicts one principal per maintenance call, so its barrier sets `evictMax` to 1 and a refused host call keeps every holder the host verified before it. The 60-second wait for a delivery daemon that is still binding applies to each of those requests, and each request mints its own short-lived credential so the wait never outlives it.
- 101c9b0: Presence now carries `activitySince`, the epoch ms when the current activity was set. A status change or a heartbeat does not move it, so an activity left behind while hooks flip the status every turn no longer reads as fresh beside a `statusSince` that moved on the last flip. `cotal_roster` prints its age after the activity, such as `(set 9h ago)`, and dates only a finite stamp, so a record holding `null`, a string or an exponent literal such as `1e400` renders no age.
- 9d5cc09: First-run `cotal setup` now shares your own Claude Code MCP servers with the sessions Cotal spawns. It copies the user-scope servers from your Claude Code config into the cotal config's `connectors.claude.mcpServers` and names them in its output, so a spawned session has the tools you know plus the cotal tools. Before this, a spawned session loaded only the cotal server and setup never said why. With none to copy it writes an empty list, and a cotal config that already declares that list keeps it. A server with an `env` or `headers` value that is anything but `${VAR}` references is left out and named, because the cotal config keeps secrets only as `${VAR}` references. So is an entry no session can start, such as one with a missing or empty `command` or `url`, or one whose `command` is not a string. For a lighter seat, remove entries from the cotal config or spawn with `--share-tools none`. Connector setup providers gain an optional `mcpServers` action whose `seed` input the CLI binds to workspace's new `seedConnectorServers`, which writes under a lock so two setups run at once record one list. Core exports `readCotalConfigFile` and the `ConnectorShareSetupInput` type, and connector-core exports the `ENV_REFERENCE` pattern it already used.

## 0.62.0

### Minor Changes

- bcf66d6: Add a delegated user intent: SPEC §13.16, a design record, and the host decisions it needs. A signed-in user admits one launch or one retirement on the host's authenticated route, and a platform control holder consumes that intent once from its current registration, epoch, assignment revision and lifecycle. `@cotal-ai/core` adds the closed request types and parsers for the user's intent and the holder's execution, `parseRemoteDelegatedUserIntentExecutionResult`, and `resolveReadAcl`, the read-list resolution `provisionAgentDurables` already used. `@cotal-ai/auth` adds `authorizeDelegatedUserIntentAdmission` and `authorizeDelegatedUserIntentExecution`, the record, pin and flight types, `delegatedUserIntentHoldsAlias` and `joinOrStartDelegatedUserIntent`, `AuthServiceHandle.observeManagerGate`, which a platform composition's handle carries so the host reads the holder's gate over the context's own connection, and `AuthServiceHandle.activateManagedLifecycle`, which activates a delegated launch's lifecycle at its pinned UID before any row or durable and mints nothing, so a launch the host compensates or the user retires reaches the terminal barrier even when its agent never exchanged. Admission derives nothing from the request: it takes the owner the host derived from the verified IdP subject, requires `spawn` on the user's own fresh ledger row, binds the account's current platform assignment and the holder's open gate, and dry-runs the envelope walk from the user's principal over the read list the writer will provision. Execution compares the request with the record and with the fresh assignment, gate epoch and registration proof, and returns the user's owner and parent for the host's writers. The holder gains no grant, no decision reads `supervise`, and the `platform-control` view's same-owner rule is unchanged. Stock dispatch refuses both kinds as `unimplemented`; a host that owns an intent store and the enrollment and retirement writers composes the decisions on its own routes. `@cotal-ai/manager` adds `remoteAuthority.executeDelegatedUserIntent`, `StartAgentOpts.delegatedIntent` and `Manager.retireDelegatedAgent`: a delegated launch takes the hosted enrollment arm with the intent's execution and refuses material under any owner but the intent's, and `retireDelegatedAgent` stops a delegated agent only after the host confirms `retired: true` for its exact target and operation id. A delegated agent's name, including one whose launch failed at any step after the host's enrollment answer, stays held until then.

### Patch Changes

- 97a2382: The cotal config accepts a `modelPolicy` that names, per role, the models (and optionally the variants) a seat in that role may launch on. The manager refuses a detached spawn, and `cotal spawn` refuses a foreground one, before anything is minted when the effective role has an entry and the effective model is missing or not on its list, or its variant is missing or off a declared variants list, or the launch carries launch options (from `launchOptions:` or `--opt`), which the connector applies unread after the model and which can select another model. Ids compare whole, so `vendor/model-B-fast` does not satisfy `vendor/model-B`. The refusal names the persona, whether the value came from its own `model:` or `variant:` field or from `--model` or `--variant`, the value found, and the values allowed. Roles without an entry are unconstrained, a space-local entry replaces the operator-level entry for the same role, and a malformed policy (including an unsupported field of any name) fails the spawn loudly. Before this, a persona pinned to a superseded model, or to none, launched on it with no report.
- 9236a12: Recover an ordinary resume whose coordinator and manager were both lost after the retained agents launched. The coordinator journals `resume-active` only after the manager's launch returns, so a crash in between left `resume-intent` behind a live agent, and the replacement manager refused it as `already live and this runtime cannot authoritatively adopt it`, leaving the journal degraded and the agent owned by nobody. On a static mesh the replacement manager now reads the seat reference the lost manager recorded on that agent's slot, reaps the seat through its runtime, waits for the principal to leave presence, and launches it again. A live principal with no such record, or one that stays live after the reap, is still refused. Tmux handles now carry a reference bound to the tmux server, window and pane, and the tmux runtime can reap by it, so a successor manager also closes the window of a tmux seat it retires instead of leaving it running. The reap closes that window even when the agent's pane already exited, since `remain-on-exit` or a second pane keeps the window open. It refuses a pane that has moved out of that window, whether it still runs or has exited, and a window that has moved out of the session, including one that moves while the reap runs.

## 0.61.0

## 0.60.0

### Minor Changes

- 6ca4d8e: Add the platform control authority: a closed `platform-control` view, beside the unchanged human `manager-service` view, that lets a host platform run one pooled control manager per assigned account without a human session (SPEC §13.1, §13.6, §13.9). `startAuthService` takes an optional `platformControl: { observeAssignment }` input, and the returned handle then carries `platformControlAuthority`, a typed in-process door served on no listener. It issues the existing manager-service request family under a host-derived `p_` platform owner (`platformControlOwner`), reads the backend's assignment fresh on every call, reuses the registration proof, process epoch and all-duty renewal unchanged, confines maintenance to the assigned instance, and refuses `prepare` and `activate` while a named predecessor manager is still registered. It refuses IdP tokens, another account, a stale assignment, another owner's instance, unknown fields (a nested `session` field included) and the managed-agent kinds. `@cotal-ai/core` adds the `PlatformControlAuthorityRequest`, `PlatformControlInnerRequest`, `PlatformControlAuthorityResult` and `PlatformControlAssignment` types, the `p_` owner grammar, and an opt-in `allowPlatform` on the principal owner checks and on CONNZ attribution (`principalFromConnz`). Only the platform family's own boundaries opt in: the issuance gate row, the credential holder row, the eviction and liveness sweeps with the delivery daemon's executors, the manager goal-index scanner, the run driver caller, and, for the platform holder only, the retirement target, retained-validation target and admin caller parsers. The membership feed and the message drop guards still refuse a `p_` owner. Presence has no owner check, so a platform endpoint's roster card appears under its `p_` owner. `startAuthService` also forwards a trusted-host `standingRenewableTtlSeconds` to the authority plane. The human remote-supervision path is unchanged.

### Patch Changes

- 3b616a2: A manifest agent can declare `continuity: exact` to come back in its previous harness session. The manager records the session the connector proves over its authenticated control endpoint on the first launch, keeps that record current through crash recovery, preserved resume and stop, reopens it on every later launch and preserved resume under the same proof, and refuses one recorded for another space, connector or directory. A reopen fails when the harness no longer has the session rather than starting an empty one under the same id: connectors declare the new `supportsSessionReopen` capability and honor `LaunchOpts.reopenSession`, and Pi reopens with `--session`. Preflight refuses `exact` on a connector that cannot reopen an existing session.

## 0.59.0

### Minor Changes

- c389563: Hosted runtime create and status for managed agents. Core adds the closed `manager-managed-agent-runtime-create` and `manager-managed-agent-runtime-status` kinds on the manager-service-authority transport, with parsers that refuse any unknown top-level or target field, including `providerRef`, `handle`, and `name`. Core also adds a result builder and binder whose `state`, `readiness`, and optional `retirementPhase` come from closed sets. The auth service adds `authorizeRemoteManagedAgentRuntimeCreate` and `authorizeRemoteManagedAgentRuntimeStatus`. Each applies the enrollment door's gate, epoch, and proof checks, reads `supervise` from the manager actor's own ledger row, and returns only `{ owner, instanceId, actor, target }`. The loopback verify-enrollment door serves both kinds, and stock dispatch refuses them with `unimplemented`. The manager client adds `remoteManagedAgentRuntimeRequest` and `remoteManagedAgentRuntimeState`. The enrollment result gains an optional, display-only `runtimeIntent: { state: "reserved" }`, which older hosts omit and the manager never treats as authority.
- fb1bc26: Let a credentialed peer ask which plane is broken, instead of guessing at its own credentials

  The subjects that answer "is the manager alive" are owner-only, so a peer holding perfectly valid
  credentials could not ask. When its join or its send failed, that peer could not tell a credential
  problem from a dead manager, an unbound delivery daemon, or a broker that was entirely healthy, so
  every failure presented as a credential failure, because that was the only hypothesis it was able to
  form. A reporter running a 30-agent deployment for a week recorded six independent surfaces that each
  reported success over a failure, including a `pgrep` that matched its own command line and therefore
  failed in both directions. In every case diagnosis cost hours rather than minutes, and in every case
  the missing piece was the same: nothing could be asked whether it was alive by anyone who did not own
  it.

  A read-only liveness surface now answers that question. A peer sends a presence probe on
  `live.<plane>.<owner>.<actor>` and learns whether the manager and the delivery daemon have bound
  responders for the space. It is shaped like the Synadia micro protocol's `$SRV.INFO`, a well-known,
  read-only, presence-only request/reply probe, but it rides a Cotal subject inside the space rather
  than the literal `$SRV` tree, which sits outside per-space account isolation and outside every grant
  builder and subject audit the system already enforces.

  Presence is the whole answer. The reply carries the plane, one responder verdict and an opaque
  per-bind responder token (below), and nothing else: no holder, no pid, no workspace root, no
  runtime, no roster, and no instance id, since the token is minted from nothing and names no
  instance. That is why the probe is a
  request rather than a lease read: the manager's lease row carries the operator's filesystem path and
  a process id, so the responder reduces it to a single enum and the row never crosses the wire. A peer
  gains no read of either lease bucket, cannot probe under another principal's identity, and cannot
  subscribe the responder's serve filter to answer for a plane it does not own.

  Unknown stays first class, reusing the classifier `cotal status` already grades by. Only the broker's
  own no-responders answer becomes "unbound"; a timeout, a permission refusal or an unreadable reply
  all become "unknown", because each is a failure to find out, and reporting a failure to find out as
  health is the defect this surface exists to remove. A responder that cannot determine its own state
  says so rather than guessing, and a reply is never counted as health merely for having arrived.

  The reply also names which responder answered it, as an opaque per-bind token and not an identity.
  Manager instances coexist per instance id, each responder answers only about itself, and the queue
  group hands one probe to one arbitrary member, so two instances holding opposite verdicts made
  identical probes alternate with nothing in the answer to say a second instance existed. With the
  token a caller that probes more than once can tell two responders apart from one responder that
  changed state. One probe still samples one responder and cannot report a split by itself.

  SPEC §6.1 defines the `live` subjects, the `LivenessAnswer` reply and its grading, and the
  message-flow docs page describes them.

  A remote manager can now answer the probe it already binds. It runs the same start path as a local
  supervisor, so it binds the manager plane's responder, and its credential carried neither the serve
  subscription nor the bounded reply row. The subscription was denied and a peer asking about the
  manager plane received the broker's own no-responders answer, which grades "unbound": a definite
  verdict about a plane that was in fact bound, produced by a gap in a credential. Both rows are now
  on that profile, pinned to the supervisor actor that does the serving.

  The responder's rejection notice for a reply target outside the sender's own subtree now travels on
  the endpoint's non-fatal warning channel. It was emitted on the `error` channel, and Node's
  `EventEmitter` rethrows an `error` emitted with no listener attached, so an embedder that had not
  attached one ended its process when a peer sent a probe naming such a target. The plane was then
  genuinely unbound and the next probe reported it as such, so the notice manufactured the state it
  described. The guard's behaviour is unchanged: the frame is dropped and the responder keeps serving.

- 499bd8a: Breaking: a flag given more than once is now a usage error unless the command declares it repeatable (`multiple`), as `FlagSpec.multiple` already documented. `parseCommandArgs` used to keep the last value with no error, so `cotal down web --space a --space b` acted on `b`, and a wrapper that checked the first value verified a different target than the command used. The CLI now prints `Option '--space' cannot be repeated` with the command's help and exits 1 before the command runs. `-f` and `--file` count as the same flag, and a word after `--` stays a positional. Repeatable flags such as `--opt` and `down --session-store` still collect every value. A script that repeats a flag to override an earlier value must pass it once.

### Patch Changes

- 5bec8b2: `cotal attach` now opens a seat's session on a user-auth mesh. The CLI presents its bearer identity together with the session grant to the auth service's exchange, which issues a `session-caller` view bearer only after it confirms, against the redeemed `session.<id>` row and the serving manager gate, that this owner and actor hold that session. The callout re-checks the same row and mints the same `session-caller` rails with the grant's expiry that the static path mints. No local seed is read or written.
- 6c01470: `cotal backup create` no longer refuses a cut because the presence bucket is missing. The bucket is memory-backed, so it does not survive the broker stop that makes the cut. Backup now accepts that stream as absent from the stopped store and still requires every other stream exactly. Restore still requires presence after it recreates the space's infrastructure.
- cfc3b95: `cotal status` now has one Machine row per installed connector instead of fixed `Claude` and `OpenCode` rows. Each row reports whether the executables that connector declares in `requires` are on PATH, so a machine running Codex, jcode, pi or Hermes sees its harness. The `Claude plugin` and `Claude skills` rows now come from the Claude Code connector: a setup provider may declare a read-only `status`, and `cotal status` and the setup card print the rows it returns. A machine without the Claude connector no longer shows them. The extensions manifest caches each connector's setup ref, so status imports only connectors that declare a provider, and the seed reconcile refreshes a seeded entry whose cache predates it instead of checking the Claude connector by name. The debug handoff that `cotal setup` offers when a step fails now comes from connectors: a setup provider may declare an `assist`, and the menu offers one `Debug it with <harness>` option for each present connector that declares one. The Claude Code connector declares the existing Claude handoff. When no connector can host a handoff, the menu says so instead of silently omitting the option.
- 350c87b: The delivery daemon no longer exits when a credential adoption arrives while it is still starting. Its lease turns ready before the membership feed, the timer writer and the lease watch are up, so a manager's boot-time `reloadCreds` could land in that window and reconnect the daemon's connection under the lease watch it was still creating, which then timed out and stopped the daemon. Until start-up finishes, `reloadCreds` is now refused with nothing adopted, and the renewal owner records that refusal. The next renewal pass or the daemon's own 75% re-read adopts the re-signed credentials.
- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.
- 43c4179: Focus mode no longer loses or repeats channel messages whose id is empty. Focus recall found messages again by their wire id, so one id-less message on a quiet or muted channel hid every id-less focus message and mention from `cotal_inbox`, and an id-less recall item was handed over again on every call. A live delivery carries no stream sequence, so recall cannot match an id-less stream copy to the delivery it came from. In focus, an id-less channel message is now held in the inbox as pull-only and `cotal_inbox` hands it over once; a mention still wakes the agent. Each id-less copy the session settles records the chat stream's last sequence read after it arrived, and recall binds it to one stream copy at or below that sequence, by the stream sequence `Endpoint.recallChannel` now returns alongside each message. Identical copies arrive in stream order, so recall binds them in that order, latest first, each to the latest unbound stream copy at or below the lowest sequence read for it or any later identical copy, and reads that answer out of order cannot swap two copies. A copy that arrives while a read runs binds nothing in that read; recall reads the channel again, up to three times, and if the copy could still be a stream copy in the last read, it leaves that stream copy in the stream and reports the channel as incomplete. Inbox overflow frees only the evicted copy, held or quiet, and a copy no read has bound yet keeps its place in arrival order, so an identical muted copy is never handed back in its place. Recall hands back into the inbox only the stream copies nothing is bound to, so one sent during a reconnect gap or evicted on inbox overflow is still delivered once; a settled copy behind the focus start or out of retention never hides a later identical copy. A copy's sequence read bounds it only if it answers before the connection drops; otherwise recall reports the channel as incomplete. Every identical copy takes its own disposition, so a new identical quiet mention is still delivered automatically, and a late copy of one recall handed back can surface a second time. A full inbox leaves them in the stream and the reply reports the channel as incomplete. `Endpoint.recallChannel` also reports `unanswered` when no history read answered (replay off, or a failed read); recall then settles nothing for that channel and reports it as incomplete, recall calls run one at a time, and bookkeeping for copies that aged out is deleted. `cotal_inbox` also tracks held and oversized items by receive key, so the held note counts every id-less item it did not carry.
- 4a12111: The hosted `cotal run ps` now reads each run's revocation marker, as `run ps --local` already did. A revoked run whose driver died is listed as `revoked` with the revoker and reason instead of `running`, and a marker the manager cannot read prints `unchecked` and exits 1. The `run-ps` rows gain optional `revoked` and `revocationUnreadable` fields; the record's own `state` is unchanged.
- 569cb6f: The Jcode connector checks a resumed session's counts by how they are spelled, the way Jcode reads a u64: a count written with a fraction or an exponent (`1e20`, `1.0`) or as `-0` is refused before the seat launches instead of being forked as a number Jcode cannot load, and every other number is copied into the fork byte for byte. A source whose title is longer than the 1024 characters the manager records with the fork is refused before launch by name, rather than forking and leaving the seat's provenance off its resume document.
- b4c69bf: A seat whose turn died on a harness-reported error now shows it on every operator surface. A Jcode seat relays the Harness error code, such as a provider `rate_limit`, as its presence `condition`, both for a turn the host drives and for one the TUI owns. `cotal ps` now carries that condition: the human row reads `waiting (rate_limit)` and `--json` rows include the `condition` object, alongside the roster, `cotal status` and `cotal endpoints`. The next turn clears the condition when it starts. Before, the seat read a bare `waiting` and the error was recorded only in its private connector log.

  Presence gains an optional `activeAt`: the epoch ms of the last work event the harness reported, carried on the next heartbeat. A Jcode seat records every token and tool event of its session there. `cotal ps`, `cotal status`, `cotal endpoints` and `cotal_roster` now print a condition with its age and the age of the last work event, such as `waiting (rate_limit for 40m) · active 40m ago`, and `cotal ps --json` rows carry `activeAt`. A turn that stopped advancing while its process keeps heartbeating no longer reads like one that is still working.

- f485c49: A run driver now advances the run record's `journalHigh` after every journal append, before the program acts on the entry. A tail delete of records appended since the last activation used to leave a short journal that a successor resumed from, performing those effects again. The successor now refuses it with `RunJournalTailTruncated`.
- 5f13124: Private launch files now have an owner. The Claude persona file, the Claude shared-server MCP config file and the pi persona file are listed on the new `LaunchSpec.artifacts`, and the launcher removes them once it has proved the agent process gone. On the default pty runtime the manager removes them when it sees the agent exit; on tmux, cmux, orca and herdr the manager removes them by polling the seat's status and waiting for the runtime's exit proof; the foreground `cotal spawn` removes them when its child exits. Every one of those launches also starts its child through the new core `reclaimWithChild`: a watcher started beside the child removes the files once the child's process is gone, and tries a failed removal again every five seconds until it succeeds, so a killed manager or foreground `cotal spawn` no longer strands them (POSIX; Windows has no shell for the watcher). Each directory name carries a random per-launch identity, so a stale path can never name a later launch's directory. The tmux, cmux, orca and herdr runtimes now throw the new core `SpawnRefused` for an unsafe name, an unreachable backend, (herdr) a missing working directory or an unknown layout, (orca) a working directory that is missing or outside any Orca worktree, and a launcher script they cannot write or (tmux, herdr) a session or server that will not start, all before the agent's command is handed to the backend, and the manager removes the files at once. A removal that fails, after an exit or after a refusal, is tried again until it succeeds. A batch resume removes the files of specs it built and never launched. Both connectors now refuse a bad model, prompt or launch option before writing anything. Any other spawn that throws is not proof that nothing started, so its files stay for the child's watcher, or for the OS temp reaper when no child started, as do a killed launcher's on Windows. A seat started under a custodian with `launchSeat` from `@cotal-ai/seat`, which the manager no longer does for a new launch, hands them to that custodian: a launch it refuses before any process started removes them at once, the custodian removes them when it sees the agent exit, a removal that fails stays on the custody record, and a reap that proves the seat gone removes what the record still lists from the temp dir the launch wrote to, so a successor with a different `TMPDIR` still removes them. Losing a custodian's connection no longer counts as the agent's exit. The docs now say that owner-private means any process running as the same user can read the file while it exists.
- fb1bc26: Keep the liveness responders bound across reconnects

  A liveness responder was bound once, on the connection that was current when it started. A full
  endpoint reconnect closed that connection and the responder with it. The remote manager runs one
  after every credential renewal. A peer probing the plane then got the broker's no-responders answer
  and was told `unbound` while the manager or the delivery daemon was connected and serving. The
  endpoint now keeps each responder as intent and binds it again on every connection it opens, under
  a new responder token.

  The manager's responder also answered `bound` after its service connection closed, for as long as
  it waited to re-dial, because it only checked that it still held a serve handle. It now answers
  `unbound` until the re-dial has bound the service again.

- eb2681e: Discard non-object message payloads before reading envelope fields so malformed JSON values cannot stop live delivery, durable consumers or retained-message reads.
- 446ed23: The Plane-3 trusted reader now removes a durable inbox entry addressed to a retired lifecycle the first time it meets one. Retirement purges the lifecycle's read-ACL row and leaves a tombstone, so the reader drops the entry and deletes it from the inbox stream at once, without ten redeliveries and a give-up line. Before this, every such entry was given up and kept, so any reader that started from a fresh cursor swept the whole backlog again. An entry whose ACL row is simply missing is still retried, given up and kept, because a missing row does not prove the owner is gone. The reader acks a retired entry only after its delete succeeds, so a failed delete is retried, up to the same ten redeliveries, instead of leaving the entry stored with nothing left to remove it. An entry the stream no longer holds counts as removed. A daemon that stops serving while that delete is in flight leaves the entry pending for the daemon that serves next, instead of giving it up. The `delivery` credential gains `STREAM.MSG.DELETE` on the inbox stream for this.
- 15c16ff: Create the presence KV bucket in memory storage, at `cotal up`, at restore and when an open-mode endpoint creates it. A file-backed presence bucket could latch a broker write error that refused every later presence write, and so every new join, until the broker restarted. A bucket created file-backed by an older version keeps file storage until its stream is recreated. `cotal up` now warns about a broker below nats-server 2.14.5 only when the space's presence bucket is still file-backed.
- 8ce6be3: The 0.33.0 changelog entry "An agent now reads only the channels it lists" now carries a correction. It presented the read-set default-deny as new in 0.33.0, but that shipped in 0.28.0 with #821, so upgrading from 0.28.0 or later needs no migration for it. The correction names what 0.33.0 did change: the no-default-channel check in `multicast` now refuses only an omitted channel, so an explicit empty-string `channel` is no longer refused as if it were omitted, and its refusal is reworded; the `cotal_send`, `cotal_leave` and pi tool text; doc comments; and two regression suites. `docs/release.md` now describes how to correct a released entry.
- 08194ec: `cotal reconcile-gate` now names the delivery lease blocker when the delivery daemon gives no liveness verdict. A `liveness-unestablishable` refusal used to advise starting the daemon with `cotal up` whatever the cause. It now reads `lease.0` and reports whether the lease is absent, unreadable, held by a daemon that is not ready, held by a ready daemon while the query went unanswered, or taken by another daemon while the query was outstanding, with the holder, the account, when the holder acquired the shard and when the row was last written. It reads the lease before the query and again after it fails, and names a holder as the blocker only when the same daemon run held the lease both times. For a ready holder it advises re-running before stopping anything, since the rail is queue-grouped and a stopped daemon still subscribed to it can take the query. It advises starting a daemon only when no lease exists. A row whose times are not valid dates reads as unreadable instead of failing the command. An explicit daemon refusal keeps its own reason and adds the same lease line. The manager's boot self-heal uses the same probe and reports the same line. The refusal, exit code 2 and the frozen gate are unchanged.

  The delivery lease row now carries `acquiredAt`, set when a daemon's acquisition of the shard succeeds and kept on every ready flip and renewal, while `since` still records the latest write. Rows from older daemons have no `acquiredAt`. `docs/cli.md` lists the lease readings.

- aa12a1a: Gate reconciliation no longer scales with credential family size. `cotal reconcile-gate`, manager boot self-heal and remote manager maintenance revoke the family's ledger rows 16 at a time, then verify-evict every distinct holder in one shared scan, KICK and verify sweep through the new `evictPrincipals` delivery-admin verb instead of one connection and one sweep per holder. The sweep keeps up to 16 KICK requests in flight, so a family whose holders are still connected no longer pays one broker round trip per connection. Holders a sweep verifies are still recorded durably when another holder is not verified, and an interrupted sweep records none.
- d90f9f2: An endpoint now reports its first failed Plane-3 leave after the broker refuses a durable channel's live subscription on `warning` instead of `error`. The endpoint keeps retrying that leave until it succeeds, but the `error` notice killed a host with no `error` listener before the second attempt ran. A host that survived the rejection lost the retry, so the channel stayed `durable-unclosed`. This matches the boot self-join retry, which already reports on `warning`.
- 569cb6f: A `--resume` seat's fork provenance is recorded on the manager. `LaunchSpec` gains `resumeRecordPath`, where a connector whose seat forks after launch has it record the source session id, the source title and a SHA-256 of the transcript it read; the Hermes and Jcode connectors declare it. The manager reads that record once the seat has written it, keeps it on the seat's resume document (an optional `resumed` field, so earlier documents still resume), and adds a `resume` object to the `ps`/`inspect` row (manager cluster revision 20). `cotal ps --wide` prints `forked from <id>` with the title and hash, and the Hermes and Jcode seats print the same facts when they fork. The Jcode fork now carries a count above 2^53 byte for byte instead of rounding it, refuses a count outside the u64 range by name, and refuses a fork record that is not an object by name.
- d0b1da3: Record a changed answer on a settled run step. `cotal run amend <runId> <stepKey>` files a new answer beside a settled checkpoint's or ask's accepted one, naming the answer it supersedes, and `cotal run journal` lists each amendment under the step in the order the store committed them, so the last one is the current position. Each filing is its own record, so returning to an earlier position is listed too. A settled `ask` now prints the answer it accepted, as a checkpoint does, read from its answer record even when the value is a record with fields named like a checkpoint's result. The pause stays settled and the run keeps the answer it acted on; a second `answer` is still refused. The hosted path is the `amend` form of the manager's `run-answer` command (cluster revision 19), and a spawned seat may amend only an answer recorded under its own name.
- 37075a2: `cotal run ps` and `cotal run journal` take `--json`, hosted or `--local`: one JSON object per row per line on stdout, with the run header and errors on stderr, as `cotal ps --json` does for seats. A run row adds its pinned `startedAt` and the `programHash` of its recorded program. A step row adds its effect kind and name, the recorded status and error code, its start and end times, and for an open pause its deadline and the `onExpiry` a checkpoint was armed with, which a checkpoint now records on its pending entry. An unreadable revocation marker under `--json` prints its reason to stderr and exits 1. `run ps --local` now reads its rows through the same listing the manager answers `run-ps` with, so both paths print the same rows.
- 8d8d69a: A pty seat whose process exits on its own is logged as `seat reaped: ... exit code <n>[, signal <s>]` followed by the last line the child printed that starts with a connector's `[cotal-<name>]` or `[cotal-<name>/<part>]` prefix, cut to 240 characters, such as `[cotal-jcode] AG-UI emitter stopped: ...` or `[cotal-hermes/bridge] ...`. This holds for a seat the manager spawned in-process and for one a seat custodian holds. The custodian now sends the child's exit code, signal and that diagnostic with its exit event, and the seat handle reports them through `exitInfo()`, so a custodial seat no longer reads `exit detail unavailable from runtime "pty"`. `@cotal-ai/seat` exports the shared `ConnectorDiagnosticReader`. The custodian writes the same record beside the custody record, so a reap of the seat by reference reports how the child ended. When that record cannot be written, the custodian logs why, and the reap of a child that ended on its own says the record is missing or unreadable.
- c7bfc2d: The standing-renewal smoke's expired-credential cell now goes red on every run when the endpoint's expiry guard is removed, and its mutation fixture grades that cell again. The broker still admits a JWT during the second its `exp` names, so a rebuild that dialed inside that second presented the expired credential without a denial and the cell stayed green. The suite now holds its failed renewal read until that second has passed, and the cell counts only the broker's CONNECT denial, no longer the expiry line of a connection that had already authenticated. Endpoint behaviour is unchanged.

## 0.58.0

### Minor Changes

- 95ae645: The auth retirement rail is a conforming registered endpoint with a describable contract. The requester calls it through the generic client in the exact target mode. A legacy body is refused as unsupported-version.

### Patch Changes

- 0589316: Allow an endpoint to configure native NATS heartbeat timing on its resident connection without changing other clients' defaults.
- 59a7e64: Expose an account-scoped delivery service handle with explicit store identity and per-context close while retaining the CLI daemon runner. Close membership connections after disconnected drains so stopped contexts cannot reconnect when the broker returns. Keep health failures during asynchronous delivery startup local to that context and close resources returned after a failed start.
- 2457692: The broker floor SPEC §13.12 states is now enforced on every endpoint connection, the provisioning connections and `cotal up`, and `cotal up` names a broker below 2.14.5 as one whose presence bucket can latch.
- 7c54825: Distinguish native consumer deletion acknowledgments and observed disappearance from uniquely attributable removals. Refuse live KV CAS successors, preserve exact-target INFO grants, and propagate unknown uniqueness through Manager reconciliation. Count ACL and membership rows removed by a competing purge as observed disappearances, not prior absence or this caller's deletion.
- 2c31f95: Clean up each finite KV scan's owned consumer on completion, interruption or cancellation, while retaining the broker's inactivity expiry as a crash backstop. Preserve cancellation through empty-scan bind and cleanup, including calls with an omitted filter, instead of returning an empty result. Membership-feed reconciliation now reads live entries in one scan.
- 397bc60: Deprovisioning returns truthful bounded resource accounting distinguishing deleted resources from absent no-ops across repeated teardown attempts. Key existence and tombstone state are verified through exact Direct Get checks before purging KV keys, ensuring repeated deprovisioning reports zero deleted entries. Partial broker failures record refused resources and raise DeprovisionError with partial accounting rather than discarding earlier progress.
- 7b3924c: Retire a lifecycle's durable membership rows through target-pinned exact-key grants. Complete inventory derives channels from validated native keys, including wildcard-covered and unnamed channels, so unreadable values cannot hide rows from cleanup. An unavailable inventory retains undiscovered rows and holds retirement pending retry. Other principals and successor lifecycles remain untouched. Retirement fixtures now use complete zero-row responses only for empty synthetic inventories, and the user-mode test verifies held retirement until genuine delivery returns.
- 1721738: Support signerless manager run hosting through typed host admission, initial-attempt and renewal operations. Renew the complete standing credential family while preserving held identities, serve epochs and last-good credentials on refusal. Keep pooled managers off local PTY launch paths and enforce the execution host boundary. Update the native lifecycle and mutation checks for these paths.

## 0.57.0

### Patch Changes

- e7c702a: The jcode connector now reports the provider route serving a seat's model to presence, and `cotal ps --wide`/`--json` surface it as `provider`.
- 6f64bcc: The manager's `slots` command and `cotal ps --slots` list a static manager's durable static slot rows, projected the same way `inspect` reports a stranded name.
- 42448fa: A DM send now reports the stored sequence and the recipient's status at send instead of a bare success, and `cotal deliver pending <name>` reads a recipient's held DMs from the broker.

## 0.56.1

### Patch Changes

- 6b76946: A seat resumed from a preservation cut backfills its channels from the chat stream sequence its prior incarnation had reached instead of replaying the whole retained window.

## 0.56.0

### Patch Changes

- e506040: Plane-3 durable fan-out and membership-transfer publishes omit `Nats-Msg-Id` for an `id: ""` message instead of deriving one from the empty id, so two distinct id-less posts on a durable channel both reach a member instead of the second being collapsed by the broker's duplicate window (#673). A message with a real id keeps its idempotent publish key unchanged.
- 8dc7c92: `doctor auth --fix` takes the mesh's one daemon-credential renewal lease before it re-signs when the broker answers, refuses with the live holder and the recovery named while a manager or another doctor holds it, and records and prints an explicit offline repair when the broker does not answer (#1063).
- 99cad7b: A membership watch that closes after setup now reaches its caller through a second callback on `watchMembership`, instead of leaving the caller holding a stale snapshot with no signal. The dashboard broadcasts the existing membership-read-failed event and the console marks the feed unreadable, instead of both keeping the last snapshot silently (#485).
- 1218786: The broker probe gates a plaintext dial on the server's INFO greeting on a socket it owns, so a broker that completes the TCP handshake but greets after the budget no longer leaves an orphaned socket that keeps the process alive; a TLS-required or websocket dial keeps the handshake-only gate (#2156).

## 0.55.0

### Minor Changes

- 888e9bc: Create each space's artifact Object Store with no byte cap, so it reserves nothing against the broker's JetStream file store.

  nats-server reserves a stream's whole `max_bytes` against the server's `max_file_store` the moment the stream is created, empty or not, and refuses the next stream with JetStream error 10047 (`insufficient storage resources available`) once the reservations would pass the cap. Every space's artifact store was created at 4 GiB, so the per-space artifact quota bounded how many SPACES a broker could hold rather than how many bytes a space could write. On one production host nine spaces reserved 36.56 GiB of a 36.75 GiB cap while all nine stores together held 6,060 bytes, and the tenth space could not be provisioned. Reproduced on a real broker under `max_file_store: 9 GiB`: two spaces provisioned, the third refused with 10047, `reserved_storage` 8.19 GiB, 0 bytes stored.

  The trade-off, plainly: artifacts are now bounded by the broker's file-store cap, like every other stream a space owns (`chat`, `dm`, `inbox` and `delivery` already carry `max_bytes: -1`), and no longer by a per-space quota. One space can therefore fill the broker's store with artifacts where before it could fill only its own 4 GiB. An operator who wants a per-space artifact bound sets it on the store deliberately, and setup will refuse to widen it. `discard: new` is unchanged, so reaching the bound still refuses a put rather than evicting an artifact whose reference is already published.

  A store left at exactly the legacy stock 4 GiB is updated to `-1` and read back, so an existing mesh releases its reservation on the next `cotal up`; the `provisioner` credential gains `$JS.API.STREAM.UPDATE` on `OBJ_<artifact bucket>` and nothing else for it. Any other positive `max_bytes` was a deliberate decision and is still refused as drift. Every other drift check on the store is unchanged: subjects, mirror/sources, `discard: new`, file storage, limits retention, rollup headers, `max_age: 0`, sealed, and the message and size limits. `ARTIFACT_STORE_MAX_BYTES` is removed from the public surface.

  The old comment claimed 4 GiB was "roughly sixteen artifacts at the 256 MiB per-artifact ceiling". No such ceiling exists or existed: a 257 MiB put succeeded against a stock store, and the 256 KiB bound in the codebase belongs to contract artifacts (SPEC §13.7), which are a different thing. The claim is gone and no ceiling was added.

- 2e13607: Let a remote participant supervisor spawn and terminally release a HOST-OWNED managed agent (#1972). A registered participant holds no ledger writer, no JetStream provisioner, and no signing seed, so `cotal spawn <actor> -d --on <instanceId>` previously failed in auth preflight and a despawn refused outright.

  `@cotal-ai/core` adds the two closed wire operations and their parsers: `manager-managed-agent-enrollment` and `manager-managed-agent-prepare-retirement`. An enrollment carries the SHA-256 digest of the agent's standing actor token and never the token, and carries no lifecycle UID at all; a prepare-retirement's `opId` must be `managedRetirementOpId(target.lifecycleUid)`.

  `@cotal-ai/auth` adds `authorizeRemoteManagedAgentEnrollment` and `authorizeRemoteManagedAgentPrepareRetirement`, which require `supervise` at the caller instance's current open manager gate with the host-issued registration proof, plus the loopback door `POST /manager-service-authority/verify-enrollment` (`VERIFY_ENROLLMENT_PATH`) that a host platform calls for the decision while it owns every write. The door derives the caller's scope from the local ledger rather than the request body. `dispatchManagerAuthorityRequest` refuses both kinds with `unimplemented`, since stock owns no such storage, and the provider gains the `enrollRemoteManagedAgent` and `prepareRemoteManagedAgentRetirement` clients.

  `@cotal-ai/manager` adds the `remoteAuthority.enrollManagedAgent` hook and takes it in `provisionUserAgent`: the participant generates the actor token, writes it at 0600 before the request, sends only the digest, adopts the HOST's chosen lifecycle UID, and launches `agent-bearer --exchange-url`. `prepareAgentRetirement` now performs the host release instead of throwing.

- 357af9f: `cotal_spawn` accepts an optional manager instance id. Core resolves and invokes that exact instance without placing the pinned handle in the class cache, while malformed, unreachable, or credential-conflicting pins fail instead of falling back to class anycast.

### Patch Changes

- 810814b: Warn when a per-member delivery durable binds on a plane with no ready delivery lease.
- 8472dc3: `cotal_channels` reports a durable channel's delivery health from the daemon's own answer: `active` requires a live lease and a membership round-trip that lists the channel for this lifecycle, a daemon that answers nothing renders `degraded`, and a reader that cannot establish it (a responder-present error) renders `unknown` instead of omitting the clause. `CotalEndpoint.fetchMemberships()` is public for that round-trip (issue #445).
- f272f71: Bound the display-name and policy-channel length at the shared validators (`MAX_NAME_LENGTH` 128, `MAX_CHANNEL_LENGTH` 4096), so an over-long name or channel is refused with the bound named instead of minting a credential that exceeds the broker's `max_control_line` and silently hanging the connect (issue #375). The mint itself refuses a user JWT whose byte size exceeds the control line minus the CONNECT envelope (`MAX_MINTED_JWT_BYTES`), so many individually valid channels cannot compose into a credential the broker drops.
- a83dd80: Preflight reports a probe that ran out of its budget as a slow link instead of a trust failure: `probeConnect` now returns a distinct `timeout` reason, `preflightTarget` routes it to a new `slow-link` verdict without consulting the INFO greeting, and the rendered sentence names the connect budget and says the registry entry was kept, never a CA. A real certificate failure against a TLS-required mesh still renders the `tls-trust` guidance.
- db9a969: Escalate consecutive presence write failures after one liveness TTL and label connector roster snapshots as not live until a write succeeds.
- d284ee6: A manifest or spawn prompt on a connector that cannot deliver one is refused at preflight (including `up -f --dry-run`), at spawn and in the manager, the way an unsupported model variant is: connectors now declare `supportsPrompt`, and claude, opencode, codex, jcode and pi declare it; hermes keeps its launch-time throw as the second line of defence.
- d3d6742: Name the compiler's generated-code shape and the overflowing property count when a wide but legal contract schema overflows the call stack at compile, instead of blaming the caller's schema. Flip the schema-profile Ajv pin to `allErrors: true`, which raises the stack-bounded compile ceiling roughly 3.4x at any given stack budget without changing any validation verdict.
- fd58782: The session smoke now grades that a differently signed grant for the same session never re-releases the winner's credential.

## 0.54.0

### Minor Changes

- 34beea1: Route user-auth manager calls through a short-lived, instance-bound control credential. Discovery and invocation address the same authorized manager while the agent's standing connection, credentials and conversation remain unchanged. Managed launches retain their manager selection across launch and resume. Static and open mesh routing is unchanged. Confirm the standing goal-progress subscription at the broker before submitting on the separate control connection, so fast terminal events cannot outrun the subscription. Recover accepted goal results through the manager's caller-scoped `goal-result` command after connection replacement, without repeating the mutation or granting clients raw JetStream reads. Followed calls now require a compatible manager before submission; update the issuer, participant manager and client together. Stopping a caller cancels its observation without cancelling the accepted goal. Retain Linux custody records across clean child exit so retirement can prove process identity and finish cleanup even after the custodian removes its file; socket loss alone never frees the alias.

### Patch Changes

- e6badb8: Bind the delivery daemon's store-identity answer to the process that reloads

  The delivery-admin rail is queue-grouped, so the `reloadStoreIdentity` challenge is served by
  whichever bound responder the broker picks, while only the holder of the space's delivery lease
  actually reloads the standing credentials. The reply was a bare store identity and named no
  process, so a non-holder answering with a matching store let a manager conclude the stores were
  shared and remint into a store the reloading daemon never reads.

  The reply now carries the answering endpoint's identity and its own lease claim. The manager reads
  the delivery lease row itself, under its own credential, and requires the answerer to be the
  recorded holder. The answerer's claim is kept as a cross-check that must agree, so an honest
  non-holder is refused by its own admission and the operator-facing reason says which responder
  answered and who holds the lease. An unreadable lease row is undetermined and refuses, consistent
  with the existing convention that a hung rail fails closed.

  The supervisor credential gains a read-only point read of the delivery lease bucket, which is what
  lets the manager establish the holder itself rather than take a responder's word for it. It gains
  no write, delete or purge on that bucket: a credential able to write the row could manufacture the
  fact the challenge reads.

  A manager newer than its delivery daemon receives the old reply shape. That is refused with a
  message naming the mismatch rather than silently accepted, and each daemon's own renewal timer
  remains the adoption backstop.

  A rail that reports no responder is no longer read as an absent daemon on its own. The manager
  settles that outcome from the lease row too: a row naming a holder while the rail answers
  nothing is undetermined and refuses (a live daemon went unanswered, which must not certify a
  remint), a row the manager cannot read refuses the same fail-closed way, and only an absent or
  holderless row reads absent, the state that lets a manager without a bound daemon still take
  renewal ownership.

- b4317fd: Add a short-lived manager-caller view that binds user-auth control requests to one live manager instance on the instance rail.

## 0.53.0

### Minor Changes

- 104921c: Let remote user-auth managers renew registration executors and recover stopped or frozen manager registrations through host-scoped eviction and guarded reconciliation.

### Patch Changes

- 83617ab: Allow trusted workflow hosts to bind the run-stable caller and mediator grants to an authenticated owner. Preserve existing static/local callers and keep driver grants confined to their run. This prepares the owner-binding primitive; user-auth workflow execution remains unavailable until admission and remote mediation are integrated.

## 0.52.1

### Patch Changes

- 5784ec9: Bind the user-auth service readiness wait to the daemon process, not a clock alone. A same-root `cotal up` refresh run right after a broker reload killed the old auth-service daemon used to give up at a fixed 15s while the replacement daemon it launched was still binding, then a second identical `up` succeeded: a one-shot false "auth service not ready". `ensureAuthService` now passes the pid it launched (or found live) into the provider's `ready()`, which waits past the base timeout up to 60s while that pid is provably alive, ends the wait at once when the pid exits ("exited before becoming ready"), and refuses at the bound naming the live pid, the pid record, and the service log ("alive and still starting"). `AuthServiceSpec.ready` in core gains optional `pid`/`maxWaitMs` inputs; callers that pass none keep the old clock-only behavior.

## 0.52.0

### Minor Changes

- 5ee8eef: Let a workflow-spawned seat answer an ask or escalated checkpoint addressed to its own incarnation with its baseline credential. `run-answer` is now self-targeted, the manager checks the caller against the pending relay before writing an answer, connector turn text renders the hosted command without `--by`, and that literal command reuses the managed seat's issued caller identity. Other seats, unrelayed checkpoints, other runs, and run start or resume remain refused. Fixes #1877.
- 2e7558d: `Part`'s data arm is `{ kind: "data"; data: unknown }` no longer: `data` is now the exported `JsonValue` (null, boolean, finite number, string, an array of JSON values, or a plain object of JSON values), and every publish path (`unicast`, `multicast`, `anycast`, `multicastExpecting`) refuses a non-JSON value at ANY depth at runtime with a named error that names the offending member's path (e.g. `data[2].at is not a JSON value`). Before, a value `JSON.stringify` silently rewrote could reach the wire: `undefined` became a keyless `{"kind":"data"}` row that history returned while Plane-3 durable delivery terminated it as malformed, and `NaN`, `Infinity`, `Date`s, sparse arrays, `Map`s, and `Buffer`s were rewritten to values a reader cannot distinguish from real ones; nested bigints and cycles threw from stringify instead of the named error. A `data` part carrying `null` or any other JSON value is unchanged. SPEC §5 states the rule. The delivery daemon's feedback intake keeps publishing its record as a data part with type declarations only (no runtime change). Refs #1404.
- 5b2c19f: Let hosted workflow runs resolve an existing absolute working directory on the selected manager and launch the placed seat in its canonical path.
- b3db3a2: `channelHistory`, `dmHistory`, and `multiChannelHistory` return `HistoryMessage[]` instead of `CotalMessage[]` (`HistoryMessage` is a checked-row alias of `CotalMessage`, so existing consumers compile unchanged). Checked before a row is returned: a usable string `id`, a full `from` (`id`/`name` strings, `role` a string when present), a finite `ts`, a string `space`, `parts` whose every member is an object with a string `kind`, `mentions` an array of strings when present, `replyTo` and `contextId` strings when present. One member is deliberately not held to the full shape: a `parts` member is checked readable, not validated by the Plane-3 part guard, so a pre-#1404 keyless `{kind:"data"}` row is still surfaced. Before, the drain's gate checked only that a stored row was an object with a usable string `id` and an object `from`, so a row like `{"id":"...","from":{"id":"..."}}` on a valid subject with a matching sender came back as a `CotalMessage` with `ts`, `space`, and `parts` undefined and `from.name` undefined, and consumers reading those fields (`partsToText(msg.parts)`, `new Date(msg.ts)`, `msg.from.name`) failed after a successful history call. Now such a row is dropped, never returned with a member silently `undefined`: the drain checks a full `from` (`name`, and `role` only when a string), a finite `ts`, a string `space`, and `parts` the drain could read (an array — held to readable, not to the Plane-3 `isCotalMessage` guard, so a pre-#1404 keyless `{kind:"data"}` row is still surfaced). The type the drain establishes internally is its own `HistoryDrainEnvelope`, which says only what the drain checked. Refs #1413.

### Patch Changes

- d69aefd: Surface a broker-refused cast or liveness probe as `permission-denied` naming the refused subject. `epCast` resolved as success and `epProbeInstanceInterest` expired into `unknown` when the broker refused their publish, because a NATS publish violation is asynchronous while the publish call returns normally. Both verbs now watch the connection status with the shared publish-denial watch, registered before the publish and released on every path, so a refusal never reads as a cast that was sent or as a verdict-less probe that consumed its whole budget. The healthy paths are unchanged: an allowed cast settles on its flush round-trip, and only the broker's no-responders answer remains an affirmative `gone`.
- c44aaf8: Show a settled workflow pause's accepted answer and attribution in the run journal.
- fe81419: The delivery daemon now watches its own shard lease key with a KV watch and quiesces at the delivery latency of that row's update instead of waiting for its next renew tick, so a takeover no longer leaves two processes serving one shard for up to a full renew period. The delivery credential gains the read-axis consumer rows on the lease bucket that the watch's ordered consumer needs.
- 93b42cd: Revive the membership feed's data connection when a later adoption proves a fresh rw credential after the client has closed conn B. Refs #1558.
- a069948: Order same-epoch presence evidence by settle, not start: a settle (success or refusal) is the latest evidence only while no put that started after it has already settled, and a newer put merely in flight supersedes nothing. An earlier put that settles after a later put settled no longer speaks, so a late success cannot erase a newer refusal record and a record can no longer outlive a write the bucket accepted. The cross-epoch fence is unchanged. Refs #1461.
- ab0808c: `cotal up --max-file-store <bytes>` sets the broker's JetStream file storage cap. Before, the rendered broker config carried only `store_dir`, so nats-server always sized its store at start as three quarters of the free disk and an operator on a shared disk had no supported way to bound it. `serverConfig` and `openServerConfig` take an optional `maxFileStore` byte count and render `max_file_store` inside the `jetstream{}` block; left unset, the rendered config is byte-identical to before, and a zero, negative or non-integer value throws naming the option. The cap is recorded on the mesh entry, carried through `down --preserve-state` into the resume, and rendered again by the bare `cotal up` that resumes it. A resume or a refresh of a running mesh that asks for a different cap is refused, because nats-server fixes the cap at start and refuses a reload that changes it. The flag is refused with `-f`. Fixes #1888.

## 0.51.0

### Minor Changes

- db18070: Apply a signed-in account's space catalog to the registry under the provider's catalog lock, and
  record in the cache whether the snapshot was applied in full. A command that dies or is stopped
  while applying no longer leaves a partial registry that fresh and not-modified refreshes accept:
  the next command applies the cached snapshot again first. `prepareSpaceCatalogs` and
  `syncSpaceCatalogAfterLogin` now take the consumer's `apply`.
- 64d723e: Enable the AG-UI event plane by default for connectors that publish one. Operators and peer spawns
  can opt out explicitly, while connectors without an event plane refuse unless that opt-out is set.
- ec8649b: Preserve the closed required-events registration policy and enforce it across discovery, launch,
  grant coverage, direct connector sessions, and trusted upgrades of existing manual registrations.

### Patch Changes

- ade42d5: A complete observer scan that matches no connection answers verified-gone without loading or dialling the evictor credential. A live match still requires it, and an incomplete scan stays unverified (#1808).
- 4f153ab: Report transport and connection down when a post-connect endpoint bind fails and closes its partial connection. Fixes #1449.
- eb65c9b: Add the hosted environment provider contract types, validated HTTPS bearer sources, bounded nonsecret environment records, checkpoint read-out shapes, lifetime extension capabilities, and host enrollment facts. The provider facts type carries no engine (host enrollment facts are authoritative for it) and leaves volumeId optional, absent meaning the provider did not report it.
- 4dd4b90: Add harness-reported presence conditions, opaque environment references, binding diagnostics, and compact roster rendering.
- a0c8a59: Discover a signed-in account's advertised spaces lazily, cache validated snapshots, and add `cotal sync` for explicit refreshes.
- c18c055: A manager whose boot inventory has no available connector no longer takes unpinned `spawn` or `launch` on the class `one` rail. Those commands stay on scatter and on this instance's `inst` rail, so a sibling that can launch them can win the queue, and a caller that pins this instance still gets a named harness refusal. `describe` still lists the commands. Manager `status` reports `classSpawn` for that skip (cluster revision 15). A partial inventory keeps the class rail; a harness refusal there names `--on`, because the standing serve credential cannot read sibling inventories.
- f178611: Preload every persisted per-space auth-callout account when a shared broker starts, and refuse incomplete user-auth state before writing its resolver config.
- 21407fd: Allow foreground seats to redeem one-time remote user-auth enrollments, bootstrap stock mesh records, and launch without a cached human login.

## 0.50.1

### Patch Changes

- c499a85: `cotal run ps --local` now reads the revocation marker beside each run record and prints `revoked`
  for a run that carries one, whatever state the record itself holds, with the revoker and the reason
  under the table. A revocation is a create-only marker in the admission store and nothing rewrites
  the record, which is written only by a driver, so a driver that died mid-run left `running` behind
  with nothing left to write anything else: `resume` refused on the marker while the table listed the
  same run as live indefinitely, and an operator counting capacity from it counted that row. A run
  whose marker could not be read prints `unchecked` in the `STATE` column, since a failed read is
  absence of evidence rather than evidence of absence. The reason and the record's own state go to
  stderr, every other row still prints, and the command exits 1. The change is display only: a revoke
  writes no terminal state, because no host drove the run to one. `revoke` now says what the table
  will show, and `readRunRevocation` reads the marker alone so a listing does not refuse over a run
  with no admission record. `revokeRunAdmission` refuses a revocation with an empty `by` or `reason`
  before it writes, since the argument parser passed `--by ""` through and the permanent marker it left
  printed as `revoked by  ()`; a marker already written that way still reads as a revocation.

  Refs #1621

## 0.50.0

### Minor Changes

- 6f248ac: Enumerate broker spawn sites so an unmigrated suite fails the gate instead of leaking

  The reaper claims a leaked `nats-server` by matching the store-dir token in its argv, and its header
  states the standing condition: it "is only ever as complete as the migration that mints the token".
  #1008 measured what that costs, 108 orphaned brokers on one box in a day, all holding loopback ports
  inside the OS ephemeral range that suites draw from. The five suites it named were migrated, and
  nothing was left behind that could notice the sixth.

  `pnpm smoke:broker-migration` is that missing piece. It names no filenames: it walks `git ls-files`,
  finds every call that starts a `nats-server`, and fails when one is not claimable by the reaper or
  killable by the teardown helper. A suite added next week is in the population on the commit that
  adds it. The census currently reads 319 spawn sites across 297 files, and the gate checks all 315
  that are in scope.

  The census found 98 unadopted sites, not five. Two conditions each break the chain on their own and
  both are now required: the token has to be in a path the broker is STARTED with, since the reaper
  reads argv and nothing else, and the handle has to reach `teardownOnSignal`, since the token only
  helps once the owner is dead. Three shapes were leaking for reasons a named list would never have
  surfaced. A suite minting a tokened store dir but launching with `-c <conf>` put the token somewhere
  argv never carries, so it was unclaimable despite looking migrated. Brokers started with neither
  `-sd` nor `-c` left no evidence at all; those now pass a tokened `-sd` purely as a marker, which
  `nats-server` accepts without JetStream and writes nothing into. And suites that owned one broker
  while leaving a sibling unowned read as clean under any file-level check, so ownership is decided per
  spawn site.

  A deliberate negative control opts out with a `SMOKE_BROKER_UNADOPTED_OK` marker, which is greppable
  and per-site rather than a silent exclusion: `reaper.smoke.ts` must be able to start an untokened
  broker, since that is the case it exists to detect.

  The teardown helper no longer stalls three seconds and then reports a false alarm on every green
  run. It waited on `process.kill(pid, 0)`, which keeps succeeding for a child that has been killed but
  not yet waited on, so a suite whose own `finally` kills the broker first left a zombie that read as
  alive until the deadline elapsed, and the helper then printed `did not exit before path cleanup`
  about a process that was already dead. Liveness now distinguishes a zombie from a running process,
  and a genuinely running broker is still waited on before its store dir is removed.

- 6cc504b: Report an unbound delivery responder instead of a healthy-looking daemon

  A delivery daemon whose `ctl.delivery` responder has not bound blocks spawn, retirement and join,
  but no operator-facing surface said so. `cotal status` printed `delivery  running (pid N)` off the
  pidfile alone, which is the identical line it prints when delivery is fully healthy. The daemon's
  own readiness lease already distinguished the two, and `cotal status --components` already read it,
  but that pass is opt-in, so an operator watching the ordinary surfaces saw a green control plane
  while every lifecycle operation failed. The boot path made the same conflation from the other side:
  when the readiness wait elapsed, `cotal up` logged one info line promising that boot durable joins
  would reconcile and then reported success, so its caller could not tell a bound responder from an
  absent one.

  Bare `cotal status` now reads the same readiness lease `--components` reads, and reports the
  responder as bound, not bound, or unchecked. An unbound responder names its consequence in the same
  line: no spawn, no retirement, no join until it binds. Bare status remains a broad, recovery
  oriented diagnostic and still exits 0, and where the lease cannot be read it says the axis was not
  checked and points at `--components` rather than implying health.

  Readiness is judged against the daemon that is supposed to be serving, not merely against the flag.
  A daemon that dies without releasing its lease leaves its `ready` record in the bucket until the
  lease TTL expires it, so for that window a restarted or crashed mesh could still report a bound
  responder off the previous daemon's record. Both surfaces now compare the lease holder against the
  daemon this workspace launched and report a leftover record as not bound, naming it as a dead
  daemon's record that clears on its own. Where the holder genuinely cannot be known, such as an
  adopted daemon this process did not start, the holder is not checked and behaviour is unchanged.

  `cotal up` either binds the responder or states that it did not and what that prevents; the promise of a reconcile stays, but as
  a statement that the wait is open ended and that agents do not need respawning, rather than as the
  only thing said. A denied join now names the delivery daemon as a possible cause alongside
  credentials, instead of sending an operator holding valid credentials after the wrong hypothesis.

  `cotal doctor auth` no longer reports a healthy fleet as broken. When a daemon re-mints an agent's
  credential, the previous incarnation's file stays on disk, expired, and every one of those was
  reported as `EXPIRED - the broker denies this credential` with the remedy `respawn the agent`.
  Following that remedy destroys live sessions to repair nothing, because the running agent is already
  using its successor. Superseded incarnations are now recognised from the credential family that
  names them, reported as leftover files with a cleanup that is explicitly not a respawn, and excluded
  from the verdict, while a credential that genuinely has no successor is still a problem. The remedy
  for a recoverable credential now says that a running manager re-mints it and that the agent adopts
  the new file without being restarted; `respawn` is reserved for material no renewal pass can rescue.
  The doctor also names an unbound delivery responder when the recorded renewal pass hit one, so the
  surface an operator reaches for when credentials look wrong can say that credentials are not the
  fault.

- 87dda9f: The caller half of a durable spawn's physical working directory, pinned to one manager instance

  A durable spawn can name a physical working directory with `cwd`, and doing so requires an explicit
  `placement` target naming one manager instance as `{ endpoint, instanceId }`. A directory is
  host-local, so a `cwd` with no target would ride the class anycast queue and land wherever the
  anycast fell; that combination refuses rather than guessing, with no fallback. The target is
  hashed into the step identity beside the directory, so a replay retargeted at a different instance
  diverges as a migration instead of replaying a resolution taken against the old host. Logical
  `worktree` keeps its meaning and its exclusivity, and a spawn that names neither option hashes
  exactly the object it hashed before, byte for byte, so recorded runs replay unchanged.

  **Explicit `cwd` placement does not resolve yet on a shipped manager, and refuses by name until it
  does.** What ships here is the caller half: the language forwards and hashes the options, the
  runtime asks its pinned target to state the directory's canonical form before it submits anything,
  and the core grant builder mints the instance-pinned rails that ask would need. The question is
  asked with a `resolve-cwd` command, and **no manager in this release serves `resolve-cwd`** — the
  only servers of it are the smoke suites that grade this code. So on a real manager every explicit
  `cwd` placement ends in a named refusal saying that this manager serves no `resolve-cwd` command
  and can therefore state no canonical form. That is the intended direction and it is not a crash:
  nothing is submitted, allocated or launched, and the caller is told why. A non-`ok` reply and a
  reply whose path is not absolute are refused the same way. Until a manager serves the command,
  treat `cwd` with `placement` as unavailable rather than as a directory that silently differs from
  the one you named.

  The grant surface and the serving surface are deliberately asymmetric, and it is worth stating
  plainly: `runMediatorGrants` does mint the three placement capabilities (`describe`, `resolve-cwd`,
  `spawn`) for the one named instance when a program names a target, bounded to that instance with
  no anycast rail and no wildcard, but the manager's hosted-run credential minting never passes a
  program's placement into it, so an authenticated hosted run receives none of those rows today. The
  rails are built and graded; nothing production yet asks for them or answers them.

  A malformed `placement` is now refused by name at the call. `placement: null` used to raise a raw
  `TypeError` from inside the interpreter's identity projection, with no code, no effect kind and no
  journal entry, because the option reader guarded the option bag being null rather than the value it
  held. A primitive, an empty record and a half-filled record were quieter and worse: they were
  forwarded, projected two undefined fields into the step identity, and the run carried on under an
  identity describing a placement the program never named. All of these are now `L3048`, raised
  before the step key is minted, so nothing is journalled and the repair is an edit to the program.

- fc6f0b1: Scope an unanswered endpoint verdict to the rail the request rode

  A CLI whose caller carries an issued generation rides the versioned `ep.v1` rail. SPEC 13.15 makes
  that rail a separate subject space from the legacy `ep` rail and requires an endpoint to serve
  both, so a manager built before the versioned rail serves `ep` alone and never receives the
  request. The describe waited out its whole budget and every hosted `cotal run` verb reported that
  no manager answered on the endpoint rails, asked whether one was running, and offered `--local`,
  against a manager that was up, on the roster and answering `cotal ps` throughout. `--local` drives
  the run from the calling process and names the caller as the run's answerer, so an operator who
  took the suggestion would submit an answer under the wrong identity.

  The unanswered marker now carries the `ep` plane the request was published on, and `describe`
  names it in its own refusal. `cotal ps` and the other manager verbs state the reachability verdict
  against that rail instead of against the mesh, and say what silence on a versioned rail does not
  establish. `cotal run`'s hosted verbs do the same and drop both the question and the `--local`
  suggestion there, since neither follows from what was observed. On the legacy rail every message is
  unchanged: there is no second rail its silence could be hiding a manager on.

  No fallback describe is issued on the other rail. A caller holds broker rows for its own rail only,
  so the request would be refused at publish rather than answered.

- 4ab8b4b: Serve a space from more than one manager, with one renewal owner

  A manager whose workspace root differed from the delivery daemon's was refused at construction, so
  an auth-mode space could only ever have one manager. A participant machine could not run a manager
  for a space it had joined, and a second manager on one machine from another checkout could not start
  either.

  The store-identity proof stays and still runs before every remint, but a divergent answer now
  decides ownership rather than admission. That alone is not enough: the comparison is pure equality
  with no holder and no tiebreak, so every manager sharing one store passes it, and two owners
  reminting on independent timers have no ordering between them. One write then lands between the
  other's re-sign and its fingerprint-only `reloadCreds`, which is the adoption refusal the proof
  exists to prevent.

  Ownership therefore requires both the identity match and a per-space renewal lease, one
  CAS-acquired key in the manager bucket. The lease is kept alive against that bucket's TTL and
  claimed before the first remint, because that remint re-signs through the store and on a slow store
  outlasts the TTL by itself. A holder that dies has its lease expire so a survivor takes over with no
  operator step, and a clean stop hands it back at once. A manager that owns neither condition starts,
  serves its seats, skips the remint, and writes no renewal record because it re-signed nothing.

### Patch Changes

- 06eccc3: A bearer refresh now refuses two kinds of answer from the source, and it no longer refuses a third
  that was never wrong.

  Refused: a token that has already expired. It is unusable whatever else is true of it, and an
  advancement comparison lets one through, because a candidate dying at `now - 5s` does advance a held
  token that died at `now - 60s`. Adopting it overwrote the cached token with material nothing can
  dial, emitted no recoverable warning (the fetch had not failed), and armed the next read off a
  non-positive delay. The credentials path draws the same line on expiry alone.

  Refused: the byte-identical token the endpoint already holds, when that token can no longer carry
  another cycle. This is the #1561 loop. The next refresh is armed from the token just fetched, and a
  token inside its own 60-second margin computes a non-positive delay, which the arming floor turns
  into five seconds. The next read returned the same near-dead token and computed non-positive again,
  so the endpoint hit the auth service every five seconds for the rest of that token's life. The
  15-second retry backoff never applied, because the fetch had not failed: it succeeded and returned
  nothing new. Such a fetch is now treated as a failed renewal, with one recoverable warning and the
  normal backoff, and the cached token is left in place.

  No longer refused: a token that was genuinely re-issued but carries the same `exp`. Expiry claims
  have one second of resolution, so a key rotation that re-signs the same claims under a new key, and
  a short-lived source read twice inside one wall-clock second, both produce one. An earlier rule
  compared expiry and called these stale, which backed off fifteen seconds against material the broker
  had just started requiring.

  The five-second arming floor is unchanged and deliberately so: a deployment whose whole token
  lifetime sits inside the refresh margin is legitimate, and for it that floor is the renewal cadence.

  The first fetch is unchanged as well: there is no cached token to protect, and startup has to come up
  on whatever the source has. The pre-dial guard continues to refuse to present a dead one.

- 5e23b1d: Keep the versioned rail's subject token out of source comments

  The issued-profile census scans every shipped source for the versioned rail's subject token and
  allows only core's subject and grant builders to spell it. Five comments in core, the CLI and the
  runtime spelled the token and failed that cell on main. They now say "the versioned rail" or "the
  versioned plane". No code changes.

- aaedc42: `cotal run journal` renders an expired checkpoint differently from an answered one. A settled
  checkpoint's status is `ok` whether its pause was answered or expired, and the journal render took
  the status, so both read `ok` and an operator could not tell an unanswered human gate from a
  timeout. The render now reads the disposition the settle named (`resolved` / `expired`) from the
  settled result, in both the `--local` journal path and the hosted status view, and keeps the
  settled status for steps whose result is not a checkpoint disposition.
- fe813fe: The membership feed now decides "the renewal owner has not re-signed yet" by credential GENERATION
  rather than by envelope bytes. The refusal compared two whole creds envelopes with `===`, which tests
  transport representation rather than identity: the envelope carries the nkey seed and is sensitive to
  formatting, which is exactly why `credsFingerprint` hashes the JWT instead. The rw source is
  caller-supplied and opaque — a secret-store adapter, an editor, a filesystem round trip — and any of
  them can hand back the same credential in a differently formatted envelope. Compared by bytes that
  read looked like a fresh generation, so it was adopted past its own renewal point, the next renewal
  tick was floored to one second, and the feed re-read the store every second for the rest of the
  credential's life. The 60-second retry never applied, because the fetch had not failed: it succeeded
  and returned unusable material.
- 55dae63: The membership feed's conn B now refuses to present an rw credential it has already decoded as
  expired. The cached credential only ever advances through a preflight-proven adoption, so it cannot
  hold an unproven generation, but a legitimately proven one expires as the clock advances. With
  re-signing stopped, the broker closed conn B at the credential's `exp` and the client's own redial
  presented the dead credential: an auth round trip that could only be denied, reported to the host as
  the broker's "User Authentication Expired" rather than the local cause. The dial is refused before
  it leaves the process, with separate messages for a feed that can renew and one that cannot, so the
  diagnostic names the applicable remedy.
- 7df3498: `startMembershipFeed` no longer leaves its observer connection open when startup fails. Conn A is
  opened first, and every step after it can throw: an rw credential source that rejects, credential
  bytes the identity parser refuses, conn B's own dial, either KV open. Before this change the only
  `drain()` in that file lived inside the handle's `stop()`, and a caller whose startup rejected never
  receives the handle — so the observer connection stayed open for the life of the process, with
  nothing left holding a reference to it. Startup is transactional now: every connection acquired so
  far is drained before the rejection propagates, and the rejection itself is unchanged, so a caller
  that already handles the failure sees exactly what it saw before.
- 438c629: Stop a run's own replay durable from failing one of its steps

  A branch of a `parallel` failed with `RunJournalReplayRaced` naming the run's own takeover consumer,
  on a run with one activation, no second driver, and sibling branches that settled normally either
  side of it. The message told the operator another driver was replaying the run and to retry the
  takeover. There was no other driver.

  The replay durable is named after the takeover, `wfj_<runId>_<takeoverId>`, and the name is unique
  per takeover because a consumer name is one subject token that no grant pattern covers in part. What
  is not one per takeover is the number of replays: a drive re-reads its journal at every effect and
  at every poll of a parked pause, so one name is created and deleted hundreds of times over the life
  of an attempt. Two things follow, and both were reachable.

  A durable can be left behind. A replay is interrupted by whatever ends its connection, a standing
  drive connection reconnecting under it or a host closing one on a parked drive, and the delete is
  the part that does not land. Measured on a live broker: closing the connection 2ms into a
  17-record replay left the durable at `delivered=17`, and the next replay on that takeover id then
  read its own leftover as another driver's half-fed consumer. That is one fault reported to a
  healthy run, since the refusing replay deletes the leftover on its way out and every replay after
  it succeeds, which is the shape the report describes.

  And two replays can share it. `RunScopeAuthority` serializes the reads it makes itself and nothing
  serializes those against the driver's other readers on the same id: `activateRun`, the no-record
  diagnostic, and a `RunHost.status` or `locate` handed the drive's lease id, all on the driver's
  connection rather than the mediator's. Measured on a live broker at 17 records, eight replays fired
  together on one id returned a torn fetch, `RunJournalReplayRaced`, and a silently EMPTY replay,
  which reads back as a run with no history.

  `replayRunJournal` now holds the two properties its own header claims. Replays on one durable run
  one at a time in the process, keyed by the name rather than by any one caller, so a new caller
  cannot forget to join. A durable of that name found holding a tail is removed and remade before the
  read, because with the serialization in place it can only be this process's own leftover. The
  freshness guard is unchanged and still refuses: if the remade consumer also comes back holding a
  tail then a reader this process cannot account for is on the name, and reading its tail is the
  thing the guard exists to prevent.

- a211c52: Remove operator host names, space names and seat names from tracked comments and fixtures.

  Twelve files carried the name of a specific deployment, a specific machine, or a specific
  review seat inside comments, mutation descriptions and two test constants. The incidents they
  record are the useful part and they are kept, with the identifier replaced by a neutral
  description and the date left intact.

  The two value changes are inert. `GSPACE` in the mesh-spawn grant block is a string handed to
  the grant builder, and no assertion in that block reads it. The persona-frontmatter owner
  fixture is changed at all five sites including the equality it is compared against, and the
  suite reports 18 passed, 0 failed.

## 0.49.0

### Minor Changes

- b0aeca4: Make bare `cotal down` and `Manager.stop()` spare managed agents by default. Use
  `cotal down --with-agents` or `Manager.stop({ withAgents: true })` for deliberate destructive
  teardown. Linux PTY seats release manager-local proxy custody while their detached custodians and
  child processes continue running, and the CLI binds destructive intent to the exact live stop
  attempt so an interrupted command cannot poison a later bare shutdown. Managers launched before
  process identity pins existed remain stoppable after the documented reduced-guarantee warning:
  bare down cannot prove which SIGTERM handler that running binary carries, so it never reports the
  pre-signal seat inventory as confirmed spared. A genuinely older destructive handler may still reap
  those agents. `--with-agents` uses a one-shot handoff bound to the manager pid and the live
  stop-reservation inode, then signals unconditionally.
- 18f3df0: Validate retained remote managed agents through the authenticated host authority service

  Remote supervisors now send the retained actor token and sentinel credential only to the manager
  authority route derived from the verified exchange origin. The host fresh-checks the interactive
  operator's `supervise` grant, the host-authenticated current manager registration proof, the open
  gate and serving epoch, the target owner, and the current retained managed row. It returns only the
  non-secret authority shape.

  The manager requires the host-issued activation receipt and independently binds every response
  coordinate and authority field to the retained inventory. Missing, malformed, substituted, stale,
  redirected, cross-origin, and widened responses fail closed.

- cf6ced5: Make `cotal input` wait for the target runtime to acknowledge the PTY write before printing its byte receipt. Custodial and in-process PTY writes now return the accepted UTF-8 byte count or reject, and the manager refuses missing, partial, or failed acknowledgements with an error that names the seat. A dropped write therefore exits non-zero without a `sent` receipt instead of claiming delivery from the intended buffer.
- 36d1779: Issued authority and run admission (SPEC 13.15, 14.8). A static credential is now an issuance: the issuer records its permission ceiling as evidence under a fresh generation before the material exists, its endpoint rows ride the versioned `ep.v1` rail with that generation pinned beside the caller triple, and a connected client reads its generation from an issuer-written accepted row. A hosted workflow run is admitted under the starting caller's resolved ceiling, recorded once per run in a dedicated admission store the driver cannot write, checked before every channel effect (wait open, fetch, recorded re-read, conclave writes), and revoked by an independent create-only marker that ends open waits at their next poll and refuses resume, takeover and reconcile. `run-start` on the legacy rail is refused with `permission-denied` and the `ai.cotal.ep.unbound-caller-authority` detail. `cotal run start --local` takes `--admit-read` and `--admit-publish` (required) and `cotal run revoke <runId> --local --by <who> --reason <text>` writes the marker. Three new per-space stores (`cotal_issued_`, `cotal_accepted_`, `cotal_admission_`), immutable at the broker: the admission and accepted stores are write-once per key, the evidence store is append-only and read first-on-key, and all three refuse rollup headers, message deletes and purges, so a holder of its own key row can neither widen nor erase what was recorded. Two new one-shot profiles (`issuer`, `run-admitter`), an admission read on the run mediator and operator profiles, and `COTAL_ACCEPTED_TOKEN` on every connector's spawn environment. Breaking pre-1.0 authority change.
- c9ea091: Reclaim an endpoint governance slot left held by a stopped registration

  An instance that stopped between taking the endpoint governance slot and publishing its spec left
  the slot held with no registration behind it, and every later registration for that endpoint
  refused while nothing was actually in flight. Neither documented recovery reached it:
  `cotal reconcile-gate` reopens the holder's issuance gate and does not write the slot, and
  `cotal deregister-instance` has no registration to remove.

  `registerServiceInstance` now decides whether a foreign-held slot is abandoned instead of refusing
  unconditionally. A slot is reclaimable only when the holder's issuance gate has reopened past the
  generation the slot is stamped with, which proves the hold can never be promoted, since a promote
  requires that same generation still frozen. The holder's gate is read through a new optional
  `observeHolderGeneration` seam, mirroring `deregisterServiceInstance`'s `observeGeneration`, and
  `readEndpointGateGeneration` is exported for callers to wire it. The manager wires it over the
  auth-bucket read its existing registration credential already holds. No new grant and no new writer:
  the registration path remains the governance head's only writer.

  Everything else still refuses, and the refusals are the point. A slot whose holder's gate is still
  at the stamped generation is a live registration and is never taken. An absent seam, an unreadable
  gate, a garbled generation, and an observation behind the stamp all refuse. The conflict message
  now names a remedy that reaches the state rather than one that does not.

  SPEC §13.7 states the liveness guarantee this closes: a registration that stops before its spec
  publication must not block an endpoint's registrations permanently, the abandoned determination
  must rest on durable facts rather than a liveness probe, and an implementation that cannot make it
  must refuse.

- 6fd855f: Add a target-pinned hosted manager retirement phase that preserves host release ordering, uses the existing crash-resumable auth barrier, bounds activation to the canonical contract artifacts, and keeps remote manager maintenance on fresh host-owned admin authorization without copying host ledger state to participants.
- dd6fea0: The seat record pins the custodian's and the child's process start identity, and a new `reapSeat` signals only a process whose identity matches. It also pins the boot those pids belong to: a start token counts ticks since boot, so a record that outlived a reboot names pids that now belong to other processes, and such a record is refused rather than signalled. The manager records each seat's custody reference on its static slot and, when a successor terminalizes a crashed manager's lifecycle, reaps the orphaned seat process through the runtime's custody `reap` before retiring the lifecycle. A runtime without it refuses by name and the lifecycle stays held. The custody reference is reserved before the seat is launched and rides the slot's first durable row, so a manager that dies between the launch and the slot activation still leaves a seat its successor can address; `Runtime.spawn` takes that reserved reference and must honour it. The same reference rides the rollback object a failed spawn hands its `finally`, so a manager that launched a seat and then threw reaps it in-process instead of retiring the lifecycle and freeing the alias over a running seat. Every seat id is checked against the shape `seatId` mints before it is joined to the custody root, so a forged reference is refused rather than resolved to a path outside it.

  `reserve` and `reap` are NOT on the core `Runtime` contract. They live on a manager-local `CustodialRuntime` that the built-in pty runtime implements, because a backend that delegates to an external surface (`tmux`, `cmux`, `orca`, `herdr`) owns no process to signal and no custody record to pre-mint against, so the methods would have no meaning for it rather than merely no implementation. `adopt` stays on the generic contract.

  The two crash scenarios and the in-process rollback are three suites, `smoke:orphan-seat-reap`, `smoke:orphan-seat-spawn-window` and `smoke:orphan-seat-rollback`, because one command carrying them crossed the mutation-proof command timeout.

- b00f3c1: Refuse a two-root daemon-credential composition at construction. The manager challenges the delivery daemon's reload-store identity before the first remint, and the refusal names both stores. Fingerprint-only reloadCreds stays once both sides read one SecretStore. A store declares its authority identity, or an injected adapter names its coordinate in COTAL_SECRET_STORE on both processes.

### Patch Changes

- a9c9849: Refuse to present an expired credential to the broker on every path an endpoint can reach one from, not only its own dial. The expiry check now sits on the endpoint's credential supply itself, so the reconnects the NATS client performs on its own present a credential that has just been checked instead of whatever was last fetched. Two such reconnects exist and neither goes through the endpoint's connect path: the one the broker forces when a JWT reaches its expiry, and a dial loop still retrying after an earlier drop that crosses the expiry mid-retry. The pre-expiry reconnect fence cannot stop the second, because it sets a policy flag the client only re-reads when it observes a new drop.

  An endpoint holding a static credential is now checked too, where before only a renewing one was. Explicitly reloading a credential checks the candidate locally before the preflight connection, so an already-expired re-signed generation is refused without a round trip and can never become the resident connection's credential.

  The refusal fails closed, not dead: a renewable endpoint keeps retrying on capped backoff and re-fetches from its source on each attempt, so it recovers by itself once renewal starts working. Both messages name the remedy that applies -- wait out the retry when a source can renew, replace the credential when there is none. An endpoint whose very first fetch never returned now fails with that source's own error instead of dialing with no credential at all. A credential with no expiry claim is unaffected.

- 348b8b7: Surface a broker-refused instance-rail invoke as permission-denied naming the subject, instead of waiting out the call deadline.
- 9a334ae: Honor connector-declared startup confirmation prompts in PTY seats by matching normalized terminal output, pressing Enter only when the prompt appears, and failing with a named bounded error when it does not.
- 9ff5c22: Make the first manager identity on a fresh root an exclusive create. Of N concurrent starts, exactly one process mints the instance file and the others adopt that identity or refuse with a named error, so they cannot take two leases.
- 159c5f0: Merge a complete agent file passed as a cotal_persona prompt into one frontmatter block. Authored channel grants, role, and agent survive load, explicit tool arguments win, and a malformed leading fence is refused rather than wrapped.
- 5079c89: Rebind a presence watch that goes silent under a live connection, and stop `cotal ps` from printing a liveness verdict while the manager's own presence view is stale.

  On netcup on 2026-09-09 the presence stream was deleted and recreated while the manager kept its
  connection. Its ordered consumer re-created itself from the old cursor against a stream whose
  sequence had restarted, the broker kept sending it idle heartbeats, and nothing ever re-created the
  watch. The manager's roster froze at the pre-recreation snapshot for hours: `cotal ps` printed
  `mesh offline` for every seat older than the freeze and `not in roster` for every seat younger,
  while a fresh observer saw all of them heartbeating. The lane watchdog stopped a working
  orchestrator twice on that reading.

  The endpoint's sweep already refused to age peers out while the whole bucket was silent and marked
  the view stale; that was the right verdict for a held link and the wrong end state for a dead
  consumer. When the view is stale and the transport is up, the endpoint now stops the old watch and
  binds a new one from the bucket's current state, once per liveness window, and reports the rebind
  as a warning that names the silent interval. The per-peer age-out also requires that the watch
  delivered for a full window after the peer's last heartbeat, so an observer's own deafness no longer
  emits one offline verdict per peer on the tick before the whole-bucket gate trips. A rebind that
  is still awaiting the broker when the endpoint stops or rebuilds its connection is retired: it
  installs nothing and reports nothing, so a stopped endpoint never regains a watch and a rebuilt
  one keeps the watch its fresh connection bound. A rebind that lands on a bucket with no keys is
  read two ways. An observer that does not register (a probe) learns that nobody is present: it
  retires every peer still in its roster and holds the view current until the first write, instead of
  reading its own silence as staleness and rebinding once per window while the mesh is empty. An
  observer that registers (the manager) is one of the missing keys, so the bucket was wiped since its
  last heartbeat: it re-publishes its own record, the new watch delivers it, and every other peer is
  re-observed or aged out from that delivery. It never marks itself offline on a current view.

  Each `ps` row now carries the manager's presence-view state (`meshView`: `current`, `stale`, or
  `unpopulated`), and the CLI prints `mesh unknown` with the reason instead of `mesh offline` or
  `not in roster` whenever that state is not `current`. Rows from an older manager carry no field and
  render as before.

- 5395c7c: Report a refused presence-KV write by naming the bucket and how long writes have been refused, instead of asserting the mesh is unreachable while the transport is connected. A latched presence bucket still opens and watches cleanly, so only the write reveals it; bind now fails with that detail rather than a bare timeout, and `cotal_connection_status` carries a distinct `presenceWriteFailure` field. The record is connection-scoped: it is cleared whenever a connection is torn down, rebuilt or stopped, so a later failure on a different connection cannot inherit it and be described as a bucket refusal.

  Clearing on teardown is not sufficient on its own, because a presence put can still be in flight when the teardown runs. A rebind reaches `publishPresence` through the empty-bucket path and nothing awaits that flight, so a put started on one connection could settle after the record was cleared and write its refusal onto a stopped endpoint or onto the connection that replaced it. The put now carries the same epoch fence the presence watch bind takes: a put that outlives its epoch still throws to its caller, and it no longer writes presence-refusal state that belongs to a later connection. A late success is fenced the same way, so it cannot erase a refusal the current connection established from its own evidence.

- 186fc62: Disable the NATS client's reconnect loop before an endpoint credential expires or its connection is deliberately closed, then close that connection instead of draining it. Credential-expiry closes resolve through `closed()` without an unhandled rejection, and a half-open socket cannot leave teardown waiting for a drain PONG.
- 1636927: Resume long manager re-registrations with fresh scoped authority and durable same-operation eviction progress, and document safe gate recovery and the last-resort JetStream store replacement procedure.
- 6fb1d64: Verify reconciled presence and lease TTLs with an expiring canary instead of trusting the broker's in-memory stream configuration. `cotal up` now reports a named persistence failure when a server accepts `max_age` but its backing store does not persist or enforce it.

## 0.48.2

## 0.48.1

## 0.48.0

### Minor Changes

- b6c843f: Restrict workflow driver credentials to their own journal and record writes. Move effects and leader reads onto a separate trusted host connection, with journal ownership checks, cancellation cleanup checks, and host-held wait acknowledgements. Hosted and local runs use this split; authenticated local runs now require a recorded space signer rather than a single credentials file.

  Custom run hosts must accept the separate mediator connection. Seat-adopting effect hosts must implement `restoreMigratedSeats` so migration reads stay on the host.

  Preserve settled parent history when a version-1 fork resumes through the host, without granting the child access to parent checkpoint tokens.

## 0.47.1

## 0.47.0

## 0.46.0

### Minor Changes

- 9d745af: Add the local durable runtime adoption seam and report legacy manager continuity before a running update can be described as hot. `Runtime.adopt` is optional: runtimes without durable custody omit it, and the manager refuses by name rather than requiring a throwing stub on every adapter. `cotal update --self` reports the selected manager before a global install and hands `--space` / `--server` / `--creds` to the replacement child.
- 18a0024: The manager hosts workflow runs. `run-start`, `run-resume`, `run-answer`, `run-status` and
  `run-ps` are served on the manager's endpoint rails; a run is validated before anything is
  recorded, driven in the manager's process under a per-run `run-driver` credential, and taken back
  from its journal after a manager restart. `cotal run` is a client of that surface by default,
  with `--local` keeping the in-process drive, now under the run's own `run-driver` and
  `run-operator` credentials rather than `admin`; an answer's writes are pinned to the one pause it
  answers. A user-auth mesh refuses the family by name until a run can carry its user's owner. A new `run` capability mints the family into an
  agent's credential and injects the `cotal_run` tool, so an agent can write a cotal-lang program
  and start it from a session. `run-answer` records the answerer from the caller's credential and
  takes no `by`; `cotal run answer` drops `--by` on the hosted path. `spawn({ supervise })` is a restart policy the manager enforces in
  place: `{ restarts, window? }` (default `10m`) until the budget is spent, then the seat is
  retired and the next `turn` is L4002. A policy this host cannot honour is refused at accept.

## 0.45.0

### Minor Changes

- 38d7bb7: Record a durable cleanup-complete marker on a terminalizing static managed slot before the final CAS to `retired`. A `terminalizing` row was previously consistent with three worlds (cleanup not started, cleanup in flight, or cleanup completed with the process dead before the CAS) that the state could not tell apart, so a resumed terminal always re-ran `cleanup()` as the only total option and the row could never assert cleanup was already done. `runStaticTerminal` now runs the footprint cleanup through one at-most-once helper that writes `cleanupComplete: true` on the `terminalizing` slot before the `retired` CAS; a resumed terminal reads it and skips a completed cleanup. The marker distinguishes the cleanup-completed world from the not-known-complete worlds (which keep the same remedy: re-run the idempotent cleanup) and adds no unrecoverable intermediate state.

### Patch Changes

- 299a353: Pin the unavailable translation for a thrown observeGeneration in deregisterServiceInstance. The new smoke:ep-traits cell holds the governance slot, throws from the observer, and asserts the envelope stays unavailable with the spec un-deleted.

## 0.44.0

## 0.43.0

### Minor Changes

- 890d08a: Complete a committed registration spec after a lost ack instead of freezing a new coordinate. Boot self-heal and `cotal reconcile-gate` now finish that same freeze when the spec advanced, and abort-reopen only on a definite no-commit.
- e5412a1: Add per-agent `cwd` to mesh manifests. Relative paths resolve on the manager host against its workspace, matching the imperative spawn option. The directory survives launch-spec validation and contributes to stale-entry detection without changing hashes for manifests that omit it.

  This implements the working-directory part of #963. Manifest session continuity remains separate work.

- 7ff0c21: Hold the endpoint governance slot through Phase-4 reopen so a concurrent deregister cannot delete the spec a registration is still completing. `deregisterServiceInstance` now requires an observe-only read of this instance's issuance-gate generation: matching the held slot is `registration-in-flight`; a slot behind that generation is a leftover after reopen and does not block.

## 0.42.0

### Minor Changes

- a87709c: Every cotal-lang effect now performs on the mesh: the durable-action group is built end to end and
  the not-yet-durable seam is gone.

  `spawn` submits a real manager goal and returns the allocated seat's handle, and meters the
  agent's `permits` (`turns`, `wallClock`; the turn that would exceed one is L4001, and a budget the
  host cannot meter is refused at spawn); `conclave` opens a scoped sub-team as durable membership
  rows; `ask` parks schema-checked pauses answered through `cotal run answer` and tells the agent
  over the turn relay, one relay per attempt carrying the schema, the attempt and the previous
  refusal, which every connector's intake renders with the answer command; `monitor` registers the
  handle on its journal entry and `wait(down)` reads a monitored incarnation's death off presence
  liveness, refusing an agent nobody monitored.
  `turn` rides a new pull-shaped manager relay: the manager serves `turn` (targeted, the
  despawn/input reach) plus `turn-pending` and `turn-yield` (self reach, manager contract revision
  10), holds the payload on the goal-index note, pins the goal to the seat's incarnation, and denies
  at a goal-bound deadline hold; the seat side (all connectors) pulls pending turns, surfaces them
  two-phase into host context, auto-yields `done` when the host turn ends, and yields `blocked` or
  `handoff` through the new `cotal_yield` tool; the run client renders context with pending notices,
  arms its own pause on the acceptance's deadline as the L4003 authority, watches presence as the
  L4002 authority (a death the manager marks on the deadline terminal reads the same way), and
  honors handoffs (L4005/L4004 validation, the `handoffFrom` goal chain); the manager shows a seat
  one turn at a time. The relay holds on an auth mesh: the agent baseline gains the self-mode
  `turn-pending` and `turn-yield` rows, the operator seat-write set (`control-caller-admin`, the
  `admin` capability) gains `turn` beside `input`, and the manager mints the deadline hold's
  schedule over its serve connection and owner-expires the hold once due instead of reading a
  fire it holds no grant for. `wait(replied)` observes the run's own turn terminals as a level, and never a
  turn the run itself ended without an accepted yield. A `spawn` may bind a logical worktree: the
  validator rejects two literal-worktree spawns in one concurrent scope (L3022, named branch
  functions included) and the runtime claims a tree before it submits, refusing a second spawn into
  a tree held by a live seat or by a spawn in flight (L4008), with sequential reuse the moment the
  holder's presence lapses. A spawn refused at accept is L4000 (L4001 for seat capacity) and one
  whose seat never came up is L4002; an `ask` whose deadline passes with no conforming record is
  L4006; a fork copies a spawn that said `onFork: "adopt"` and refuses one that would have to
  respawn (L5019). The run driver re-issues
  recorded-but-undischarged cancellations at adoption, so recovery does not wait for completion to
  release a dead loser's seat, pause, or tree. A migration's `--adopt <handle>` hands the orphaned
  seat to the edited program's next spawn of that persona, and `--release <handle>` despawns it at
  commit through the run's own discharge; both name the agent the step spawned, and a spawn that
  produced none is an orphan like a sleep; the adopting spawn binds the orphaned spawn's goal as
  its own, so a resume re-reads the seat and a cancellation despawns it. A turn accept the manager
  cannot finish unwinds to a failed terminal on its bound goal, and a retry of it is refused naming
  that terminal. The delivery daemon hosts the checkpoint timer writer, so mediated deadlines fire
  with no suite pump.

## 0.41.4

## 0.41.3

### Patch Changes

- 436f7d4: Close a partially connected NATS transport when an endpoint bind fails, preventing retry loops from leaking one socket per attempt.

## 0.41.2

## 0.41.1

## 0.41.0

### Minor Changes

- de258fb: `/api/activity` reads all of chat in one stream read instead of one read per channel. The CHAT
  stream already interleaves every channel into one sequence space, so the newest N across the space
  is the tail of that one stream. The new `CotalEndpoint.multiChannelHistory(channels, opts)` reads it
  with a single consumer whose `filter_subjects` are those channels, and tags each message with the
  channel the broker delivered it on rather than with the payload's own claim. A channel left out of
  the list is filtered by the broker and never crosses the link, so the dashboard's chat-only rule now
  decides the read's filter set instead of deciding which of seventy reads to issue. No new broker
  authority: a multi-filter create rides the bare `$JS.API.CONSUMER.CREATE.<CHAT>` row the observer
  and admin profiles already hold.

  The multi-filter read batches its filter list. One consumer create naming every subject is a single
  request, but a large enough request stops being answerable: on a seeded sweep the create succeeded
  at 70, 1,000 and 5,000 channels and failed at 10,000, and what gives way is the client's request
  timeout rather than the broker. `MULTI_FILTER_BATCH` is 1,000 and `MULTI_FILTER_READ_CONCURRENCY` is
  4, so the list is split and at most four batches are in flight, and the pages are merged by stream
  sequence before the newest N are taken. The size comes from the sweep rather than from the failure
  point: a fifth of the largest count that still answered, answering in about a quarter of a second, so
  a batch stays far from both the create timeout and the 8000ms response deadline. On the same corpus
  the sweep goes from 43ms, 246ms, 5345ms and a timeout, to 54ms, 343ms, 1163ms and 942ms. Those walls
  are single runs on one host and are shaped by it rather than being bounds; a re-run on another box
  landed outside the last of them, as the paragraph below says of every span here. A space
  with the 69 chat channels this work was aimed at is one batch, so the request counts and byte totals
  are unchanged at that size. The walls are not claimed to be, for the reason just given.
  Merging on stream sequence rather than the payload's `ts` is asserted in
  `packages/core/smoke/history-recent.smoke.ts` against a corpus whose arrival order and `ts` order are
  opposite.

  Two limits remain and are stated rather than buried. On a 20,000 channel and 20,000 message corpus
  the batched read still fails at 5,000 filters and above, because batching removes the create size
  ceiling and not the cost of a batch matching a small fraction of a long stream; no unbatched
  numbers were taken on that corpus, so no comparative claim is made about it. Separately, a filter
  list big enough to exceed the connection's `max_payload` is refused by the client before anything
  is sent, rather than by the broker and rather than timing out: the client compares the request
  against the limit the broker advertised at connect and throws, so no bytes leave and the broker's
  own logs show nothing. A list of 40,000 filters on this corpus's subject shape is refused that way.
  Where the limit falls moves with both the advertised `max_payload` and the length of the subjects,
  so 40,000 is a length that was tried and not a threshold.

  Measured on the wire by a proxy between the endpoint and the broker that counts `$JS.API` request
  lines and bytes per direction, over a seeded corpus of 69 chat channels plus 24 event channels at
  limit 200. The before column is that same committed suite file, with its `package.json` script,
  copied onto a `544a974b7` checkout and run there, so it measures the old code with the new
  instrumentation: 2524 broker requests and 8,015,332 to 8,016,039 bytes across four runs to return a
  143,401-byte page. After: 143 requests and 908,410 to 908,422 bytes across eight runs, for the same
  200 entries in the same order, and consumer creates fall from 347 to 6.

  The counts are the stable claim and the walls are illustrative, and the two halves of that sentence
  have different evidence. On the completed no-link arms the request counts, the consumer creates and
  the page size are identical in every run, while the byte totals move by tens of bytes. The
  field link's two arms behave differently and the sentence has to say which. Its fan-out arm is
  truncated by the deadline, so its requests, creates and bytes vary with the clock: 794 to 849
  requests and 128 to 133 creates across thirteen runs. Its single read completes, and keeps the same
  143 requests and 6 creates it spends with no link cost, in every run. Walls vary on one host by more than the counts do. Across an 82ms RTT / 554 KB/s
  link with the shipped 8000ms deadline, the fan-out answered 16 of 70 sources in every run and timed
  out, and the single read answers whole in 4304ms to 4637ms across nine runs. On the same link the pre-change tree spends 768
  to 793 requests and 2,085,533 to 2,364,182 bytes across four runs to reach those 16 sources.

  Every span here is what its runs covered on one host. None of them is a bound. A reviewer ran the
  suite four more times while this was under review and landed outside eight of the spans as they then
  stood, by a byte or two on the totals and by tens of milliseconds on the walls, and the spans below
  have been widened to include those runs. Expect the next run to do it again. What does not move, in
  any run by anyone so far, is the request counts, the consumer creates and the page sizes of the
  completed no-link arms, the 143 requests and 6 creates the single read also spends on the field
  link, and the number of sources each field-link arm reaches: 2 of 2 for the single read, 16 of 70
  for the truncated fan-out. The fan-out's request and create counts are not in that set, because the
  deadline truncates them. 24 of 70 belongs to the pre-change tree's uncapped fan-out and to nothing
  at this head, which completes at 2 of 2 uncapped on the same 143 requests. The argument rests on the
  figures that do not move.

  `pnpm smoke:web-activity-read-cost` reproduces the after column, and beside it a frozen copy of the
  old fan-out shape as a scale-invariance control, which costs 2863 requests and 7,743,782 to
  7,744,228 bytes across eight runs. That
  arm runs the old shape on this build's one-page window, so it is a control and not the shipped
  before; the before column is the same suite run against `544a974b7`.

  History reads now open their first window one page wide instead of four. `drainWindow` delivers
  everything in the window and keeps the tail, so a four-page window moved four pages to return one
  whenever the subject was most of its stream. `/api/dms` at limit 500 against a 2500-message backlog
  moved 1,995,854 to 1,995,859 bytes across four runs to return a 346,001-byte page, at 257 requests
  every run, and took 8161ms to 8753ms alone on that link. Every one of those four runs missed the
  8000ms deadline with nothing else on the connection. An earlier draft published 8852ms and 7857ms
  here and called the read a straddle; 7857ms is below every run I can now produce, so the straddle is
  withdrawn and the read simply misses. It now moves 502,354 to 502,359 bytes with no link cost across eight runs,
  and alone on the field link takes 2532ms to 2858ms across twelve runs while moving 502,361 to
  502,365 bytes. Those are two different arms of the suite and the split is deliberate: the byte
  figure a reader should compare against the before column is the no-link one. A sparse subject pays
  one more widening step for that.

  `multiChannelHistory` refuses a channel name the wire layer would rewrite. `chatSubject` builds each
  filter through `token()`, which maps an unusable character to `_`, trims each segment and drops
  empty ones, so `foo/bar` would have filtered on `foo_bar` and `.lead` on `lead`: the caller names one
  channel and the broker returns another. `isConcreteChannel` does not catch it, because none of those
  carry a wildcard. The read now runs the same `assertValidChannel` the policy path already used
  against this aliasing, before it builds the subject. The dashboard passes canonical `listChannels()`
  rows and never reached it; the public method and its exact-filter promise did.

  `ActivitySource` (the seam `activityBackfill` reads through) replaces `channelHistory` with
  `multiChannelHistory`. The aggregation now has two sources, chat and DMs, so a partial page names
  which half is missing rather than naming individual channels.

  **The activity feed selects different messages under clock skew, and an operator can see it.** The
  page is the newest `limit` chat messages by broker arrival, unioned with the newest `limit` DMs,
  ordered by `ts`. The shape it replaces took the newest `limit` per channel and then the newest
  `limit` of that union by `ts`. With two channels and `limit=2`, channel A holding a1 (seq 1, ts 100)
  and a2 (seq 2, ts 200) and channel B holding b1 (seq 3, ts 50) and b2 (seq 4, ts 60), the old rule
  returns a1 and a2 and the new rule returns b1 and b2. They disagree whenever a sender's clock
  disagrees with arrival order by more than the spread between the `limit`-th and `limit+1`-th message.
  The display order is unchanged, since the page is still sorted by `ts`; what changed is which
  messages reach it. Arrival is the broker's own record and `ts` is a sender claim, so the new key is
  the narrower one. Per-channel selection cannot be had from a single read at any window short of one
  that has seen `limit` messages from every requested channel, since a quiet channel's newest can sit
  arbitrarily far back in an interleaved stream. That is a property of the mechanism rather than a
  measurement, and it is why the old selection was not kept.

- bac1e00: Distinguish an unpopulated presence watch from a current roster.

  `presenceView()` now returns a discriminated `current`, `unpopulated`, or `stale` state. An
  unpopulated reconnect refill carries `fresh: false`, so existing consumers fail toward unknown
  instead of treating a partial roster as an authoritative absence verdict. `waitForPresenceSnapshot()`
  now reports whether the snapshot completed or the bounded wait timed out.

  The web dashboard surfaces an unpopulated roster as still loading and keeps the existing stale-watch
  diagnostic for a view that was populated and later went silent.

## 0.40.0

## 0.39.1

## 0.39.0

### Minor Changes

- 2277e28: A capability refusal is durable and retryable. A handler that cannot perform an effect on its host
  throws the new `EffectRefused`; the interpreter settles the entry with the new status `refused`
  under the handler's code (L5016 for the mesh handler's `NotYetDurable`, which now extends it) and
  unwinds the run with the uncatchable `RunHeld` (L5025). The driver grades the run `released`, and a
  resume on a capable host finds the new `refused` lookup verdict and performs the step live, so a
  run started before the durable-action surface lands heals the day it does. Previously the refusal
  settled `failed` and a resume replayed the failure forever.

  Two concurrent `turn`s on one agent handle are serialized at the dispatch seam both engines share:
  the second begins when the first settles, in dispatch order. Turns on different handles are
  unaffected.

  A fork's child records its lineage: the run record's spec gains `forkedFrom` (`{ run, step }`,
  absent on runs started fresh), `commitFork` writes it with the spec, and `ForkCommitResult.
lineageRecorded` is now true.

  Spec: §6.5 (turn serialization), §9.2 (six uncatchables), §10.1/§10.7 (the `refused` status and
  verdict), §11.1, §11.3, Appendix A (+L5025), and SPEC.md §14.3 (`forkedFrom`).

## 0.38.0

## 0.37.0

### Minor Changes

- e5e68ed: Add a mesh-side persona catalog read (`cotal_personas` / manager `list-personas` + `show-persona`) so a spawn-capable agent can enumerate names and show a card it owns without shelling out.
- 00ac9d9: manager: refuse a manager-role spawn of a persona without the spawn capability. A persona defined over the wire (`cotal_persona`) carries no `capabilities:` line (the write path is content-only by design), and `cotal_spawn` takes a free-form `role`, so a wire-defined persona could be spawned with `role: "manager"` and join presenting as a manager whose credential cannot reach the control plane, silently, until the seat first tried to seat a worker (issue #966). The manager now refuses that spawn at accept, before any provisioning, naming the remediation for both authors: an operator adds `capabilities: [spawn]` to the persona file; a peer-defined persona cannot declare capabilities and must ask an operator. The guard keys on the effective role (a spawn-time role override wins over the file's, mirroring existing precedence) and leaves every non-manager spawn untouched. `cotal_spawn`'s `role` argument documents the requirement. Capabilities remain non-declarable over the wire: the closed `define-persona` input schema is unchanged and still guarded by `smoke:persona-input-closed`.
- 063151b: Expose raw NATS transport liveness separately from full endpoint readiness. Connector sessions now
  track transient disconnect and reconnect edges without flapping readiness, ignore stale events from
  replaced connection epochs, and clear both states on stop. Connection issues remain scoped to pre-bind
  readiness failures, clear on a successful bind, and survive stop for post-mortem diagnosis.

  An endpoint stopped while its bind is still in flight also no longer announces that connection.
  The bind's own teardown already discarded it, but the readiness event was emitted first, so any
  listener on the endpoint was left holding a connected edge that nothing ever corrected.

  The same applies to the transport seed, which reaches further back. It fires as soon as the dial
  returns, well before the bind completes, so a stop arriving while the dial was still pending had a
  stopped endpoint announce a live transport it never had. Both edges are now guarded.

### Patch Changes

- c31de91: Describe retry formats an arbitrary caught value without throwing, so a poisoned `message` getter or `toString` cannot escape the timer. The pending describe still settles as unavailable.
- d4779db: Treat a CONSUMER.DELETE timeout during membership-watch disarm as best-effort cleanup: catch it, emit an endpoint error, and continue. A live observer over a slow link must not die because cleanup did not answer in time.
- 6926b34: Report a focus-mode recall as incomplete (`droppedChannels`) instead of silently claiming an empty, complete window when the channel has `replay: false` or was joined only through a wildcard subscription. Previously an ack-dropped ambient message or `@mention` on such a channel was unrecoverable and `cotal_inbox` reported no loss.
- d2c0fd3: Stop the presence and channel-registry KV watches on endpoint teardown. Each watch binds an
  ordered JetStream push consumer whose idle-heartbeat monitor runs on its own timer, independent
  of the connection; without an explicit `.stop()` before drain, that monitor keeps trying to reset
  the consumer against a draining or closed connection, throwing an uncaught `DrainingConnectionError`
  every 30 seconds until the process exits by some other means.
- 7e45495: Make every shipped endpoint consumer explicitly surface or ignore recoverable warnings so retry and renewal failures no longer disappear silently.
- 135ddaf: Reject endpoint reads when JetStream denies required metadata instead of returning successful incomplete results.
- e703873: Report connector harness availability at manager boot and expose resolved binary paths in status.
- 6c1cefe: A stalled presence-KV watch no longer sweeps every peer offline. Whole-bucket silence past TTL marks the observer view stale (last-known roster kept); the dashboard surfaces that on the existing stale pill and debounces the recovery replay so the online sidebar does not empty.
- b20644b: Cancel unfinished history pulls at dashboard deadlines so abandoned reads cannot starve later requests.
- 74c9a1b: Refuse to dial NATS with cached credentials after their JWT expiry when standing renewal is failing.
- bfd650c: Retry the read-only endpoint describe bootstrap within its original deadline so a responder that registers just after the first request is still discovered.
- e6c6947: Prevent two broker owners during manager succession. Normal shutdown now requires authoritative seat exit proof before releasing manager authority, and crash recovery verify-evicts an orphaned static seat's broker principal before retiring its lifecycle and freeing the alias.
- b36bf50: Emit recoverable endpoint retry notices on `warning` instead of `error`, so a consumer with no error listener is not killed by a condition the endpoint is already surviving.
- 3cc980d: Resume an interrupted frozen endpoint-gate repair without repeating holder evictions that were
  already verified. Progress is durably bound to the registration operation, frozen-gate revision,
  and sorted holder set, while every retry still rechecks freeze-holder liveness. A mismatch restarts
  from zero, each completion is persisted before the next verification, and the gate reopens only
  after every current holder verifies. The endpoint executor can write only its exact repair key, and
  post-reopen cleanup failure cannot authorize a later freeze.
- d94b617: Keep synchronous spawn callers waiting through the connector-selected readiness budget instead of timing out early on slow healthy launches.
- eb3b429: Sparse channelHistory stops at the subject's first matching sequence instead of walking the stream to sequence 1. The page was already correct; the walk is now the channel's own span.
- 17046ac: Spawn failures return the lifecycle facts the manager already had (blocked op, head state, opId, remedy) instead of a connector timeout or opaque string.
- b7b932e: Point status skills rows at `cotal setup --skills`, with harness-native setup declared and implemented by connectors rather than the base CLI.
- 8eff985: `provisionAgent`'s agent-profile grant template emitted the JetStream consumer-create deny triple
  on the DM, TASK, and DLV streams while granting `$JS.API.STREAM.INFO` on none of them. Every
  JetStream API call is a NATS publish, so a role-carrying actor was refused stream-level state reads
  (message counts, first/last seq) on the task stream it binds its `svc_<role>` consumer to.
  `STREAM.INFO` on TASK now sits inside the same `if (role)` gate as the rest of that stream's
  grants, so it tracks the role like every other TASK row and a role-less agent still holds nothing
  on TASK. DM, DLV, and the EPC contract store get no such grant: `subjects_filter` is a
  request-body field no ACL can narrow to counts alone, so INFO there would enumerate DM and delivery
  subject metadata across peers, and no agent-side caller reads those streams at stream level. The
  consumer-create deny triple is untouched.
- b88edd9: Connectors declare `supportsToolListAnnounce` (default-deny). A connection-changing op against a connector that cannot announce a tool-list change fails loud, without naming harnesses in shared code.

## 0.36.0

### Patch Changes

- 7c5995b: Key per-tenant material per space instead of per root. The five root-scoped kinds (the `$SYS` cred pair, `membership.json`, `membership-rw.creds`, `delivery.creds`) and every per-agent standing secret now live under `space.<hex>/` segments, migrated on first touch through one choke point that refuses — loudly, with an honest remedy — on any root it cannot show to hold a single tenant. `space rm`'s step-7 reaps land with their step-1 preconditions ahead of the verb itself. Also: the delivery daemon's `$SYS` repair advice now asks the guard instead of printing commands that refuse on the roots that need them, expired user bearers stop being re-presented on reconnect (with the retry bounded), and `agentSecretKeyForFile` takes the caller's space and checks the recorded path against it, so a stored path can no longer address another tenant's material.

## 0.35.0

## 0.34.0

### Minor Changes

- 22c3182: Honor the persona file's `agent:` frontmatter when picking the spawn harness. The key existed in
  half the fleet's personas but no code path read it: it swept into the verbatim `meta` bag, and both
  launch paths resolved the connector before the persona file was loaded, so `COTAL_DEFAULT_AGENT`
  silently beat a deliberate per-persona pin (a `jcode` persona ran `claude` with no complaint).

  The harness now resolves once, on every spawn path, as: explicit `--agent` flag > persona `agent:` >
  `COTAL_DEFAULT_AGENT` > the product default. That is the precedence `model:` and `variant:` already
  have, keeping the env var a _default_ rather than an override. On `--detach` the CLI now threads
  an explicit flag and the caller's environment default as separate control fields. The manager loads
  the persona file before resolving its connector and applies the same precedence while preserving
  the invoking operator's default when its own environment differs. A pin naming an unregistered
  connector fails the spawn loudly with the connector install hint (no silent fallback).

  `saveAgentFile` round-trips the field, so a runtime `cotal_persona` redefine preserves a pin.
  Docs updated (`agent-files.md`, `connectors.md`, `cli.md`, `config.md`).

## 0.33.9

## 0.33.8

## 0.33.7

### Patch Changes

- 576ac7d: Account for endpoint-plane streams in backup validation and space teardown, grant their deletion only to the ephemeral teardown credential, and recreate their canonical empty infrastructure during restore.

## 0.33.6

## 0.33.5

## 0.33.4

### Patch Changes

- 1858932: The manager no longer ends its own process over its liveness lease. A renew that fails is re-read; a key still its own is adopted, a gone key is re-acquired, a key held by another process is reported and served through, and a broker that cannot be asked is retried for as long as it takes. Each change of state is one line in `manager.log`. The fail-close that took a manager and every pty seat it held down one tick past the lease TTL is removed, together with the detach-on-lease-loss path it needed. The endpoint also drops its manager-lease KV handle when it rebuilds a closed connection; before, every renew after a reconnect ran on the dead handle and timed out for good.

## 0.33.3

## 0.33.2

### Patch Changes

- ffdde4d: Fix the second spawn of any persona being unmintable under per-user auth.

  In user mode the allocated agent name IS the mesh actor, and the principal grammar reserves `-` as
  the separator of the JetStream-name form, so it is rejected inside a token. The spawn auto-numbering
  scheme appended its counter with exactly that character: the second live instance of a persona was
  named `<base>-2` and could never be granted. It numbers with `_` now.

  The failure was invisible outside per-user auth, because static/open mode keys the actor on the
  freshly minted nkey rather than on the name — so it fired only on hosted meshes, only from the
  second spawn onward, and looked like a problem with one persona's name rather than with numbering.

  The name rule itself now lives in one exported predicate (`spawnNameError`) that both the manager's
  name door and the numbering are checked against, and whose narrow half delegates to the shipped
  token validator instead of restating its alphabet. In user mode a name that could never become an
  actor is refused where it is chosen, rather than at mint. Static/open mode keeps the looser rule, so
  an existing `my-agent` persona still spawns across an upgrade.

## 0.33.1

## 0.33.0

### Minor Changes

- ba74c84: An agent now reads only the channels it lists. An omitted or empty read set means **no channels**,
  where it previously meant `general`: the agent-file loader, the provisioner, the credential mint and
  the endpoint each defaulted an absent read set to `["general"]`, so any persona that simply did not
  mention channels was subscribed to `general` by code and had the matching channel read row baked
  into its credential.

  An agent on no channel is still a full mesh peer: it appears on the roster and sends and receives
  DMs and anycasts, and the same default-deny that already governed `allowPublish` now governs reads.
  An empty list and an omitted one mean the same thing, for both read keys. That has one consequence
  worth stating plainly: when **both** are omitted, `allowSubscribe` falls back to the read set and so
  resolves empty too, which leaves the agent unable to `cotal_join` a channel at runtime. Give it an
  explicit `allowSubscribe` if it should be able to join one later.

  With no concrete channel there is no default broadcast target, so a send with no explicit channel is
  refused with a message saying so, rather than resolving to `general`. Leaving your last channel is
  allowed and always was; the `cotal_leave` description said otherwise and now says what actually
  happens, including that the default send channel is gone until you join one.

  Migration: **list `general` explicitly if you want it.** A hand-written persona that relied on the
  old default needs `subscribe: [general]` added.

  This changes the default `cotal setup` install as well. The seeded `default_agent` carries
  `subscribe: []`, which used to resolve to `general` and now resolves to no channel; it keeps
  `allowSubscribe: [">"]`, so it can still `cotal_join` anything, it just no longer arrives on a
  channel it never asked for — which is what its own seed comment already described.

  Already-running agents are not narrowed retroactively: a live seat keeps the read ACL its credential
  was minted with, across renewal, until it is respawned.

  **Correction:** the read-set default-deny described above is not new in 0.33.0. It shipped in 0.28.0
  with 86f6b10 (#821, "Remove the implicit `general` channel floor"), and so did the refusal of a send
  with no channel and the no-channel default for the seeded `default_agent`. Upgrading from 0.28.0 or
  later needs no migration for it. What 0.33.0 changed is narrower. The no-default-channel check in
  `multicast` now refuses only an omitted channel (`channel === undefined` where it was `!channel`), so
  an explicit empty-string `channel` is no longer refused as if it were omitted, and the refusal now
  says to name or join a channel. The `cotal_send` and `cotal_leave` tool descriptions and pi's send
  call line no longer name `general` as a default or say the last channel cannot be left, doc comments
  state the rule and the both-keys-omitted consequence, and the `smoke:no-implicit-general` and
  `smoke:session-channels` suites guard it.

## 0.32.0

## 0.31.0

### Minor Changes

- 4ef59c3: A spawned seat now receives a constructed environment (PATH/HOME/locale, the machine-wide COTAL\_\* knobs, connector-declared provider keys) instead of the manager's ambient environment. Host-session markers such as CLAUDE_CODE_CHILD_SESSION no longer leak into seats and silently disable transcript saving. The Claude connector declares CLAUDE_CODE_OAUTH_TOKEN (and the rest of claude's documented credential set) so a container seat still authenticates; spawn.env remains the explicit opt-in for extra names, including a host marker a persona has chosen to receive.

## 0.30.2

## 0.30.1

### Patch Changes

- aea08f9: Allow agents to clean up their presence and channel-registry ordered consumers, wait for real mesh readiness before opening Codex, and collapse repeated endpoint errors.

## 0.30.0

### Minor Changes

- 0e673ff: Delivery daemon: the launcher stops dropping the transport, and stops reporting a daemon it did not start.

  Two independent defects let `cotal up` print a healthy control plane over one that was not there.

  **A same-root refresh relaunched the delivery daemon without TLS (#836).** `startDeliveryWithBroker`
  re-derived the transport from `<root>/.cotal/broker-policy.json` whenever its caller passed no
  `transport` — and the refresh path never passed one, even though it had already decided the same
  fact from the mesh-registry entry and reconciled it against the live listener's `INFO`. The two
  durable records are written by different paths, so on any root that records `tlsRequired` without
  holding a policy file (registered with `cotal meshes add --tls`, or a mesh predating the policy
  file) the daemon went out flagless against a TLS-required broker. Nothing looked wrong: the client
  still upgrades on the server's unauthenticated greeting. The daemon holds a standing credential and
  reconnects unattended, so that was a repeating exposure, not a one-shot. The transport requirement
  is now a required argument to `startDeliveryWithBroker`; the policy re-derivation is gone and every
  call site names its source.

  **A stale lease answered for a daemon that had already exited (#837).** `waitForDeliveryLease`
  accepted any `ready:true` lease. A daemon killed with `SIGKILL` never releases its lease, and the
  record survives for the rest of the bucket TTL — so a replacement that lost the single-flight CAS
  and exited was reported ready off the corpse's lease, and `up` exited 0 with no daemon running and a
  pidfile fronting a dead pid. `waitForDeliveryLease` now takes `holder` and waits for that daemon
  specifically (`undefined` only when adopting one that was already running, whose id is not knowable
  from the launcher). `ensureDelivery` passes the id of the daemon it launched, and a launch whose
  process is provably gone while holding no lease now fails loud, naming `.cotal/delivery.log`,
  instead of returning success.

  `waitForDeliveryLease` now requires `holder` — pass `undefined` for the previous behaviour.

- 569f4d3: An empty message id is never a dedup key, and an id-less delivery is individually addressable at the drain seam.

  Two distinct messages that each carry an empty id collapsed to one: the receiver-side id
  dedup read empty-equals-empty as a duplicate, silently dropped the second, and once the
  first was handled it dropped every later empty-id message on arrival. Measured live, two
  such messages arrived on the wire and only the first was ever delivered.

  An empty id is now treated as no id: the ingest coalescing (pending, handled, protected)
  is skipped for it in both directions, so distinct messages that carry an empty id are all
  delivered. At the drain seam a per-delivery receive key (the wire id when there is one, a
  per-session secret-namespaced minted key when the id is empty, never on any wire) is what
  hosts, adapters, and the exact-key drain select by: cotal_inbox, the Claude Code hooks,
  the OpenCode plugin, the Codex host, the Hermes bridge and its Python sidecar, and the pi
  driver. The drain API is renamed for what it takes (drainInboxDeliveries, missingKeys).
  Eviction classification, in-flight holds, scope routing, the focus-recall tie-break, and
  the scoped drain's selection no longer key on the empty id either. The Hermes bridge no
  longer wedges on an empty-id message. Delivery pumps in core now treat an absent or
  non-string id as a malformed envelope per SPEC section 5 (durable terminate, live drop,
  history and recall skip).

  What this restores: before the receive key, an id-less delivery was unaddressable: the
  raw id swept every pending empty-id item in one drain call, and once filtering closed
  that, the item could never be drained or acked, was re-shown on every windowed inbox
  read, and on a durable channel accumulated as an unretirable entry until the 200-entry
  overflow valve evicted it, roughly a model turn of churn per entry, while one hostile
  empty-id ambient publish self-drove back-to-back host turns on the pi adapter. This was
  a violation of the SPEC section 8 ack-only-after-surfaced obligation at the receiver,
  not only an adapter defect.

  The cost is stated rather than hidden: with no id there is no coalescing either, so a
  redelivered copy of an empty-id message can surface twice on a path that is already
  at-least-once (live remains at-most-once). Dedup for real ids is unchanged: their
  receive key is their wire id and their coalescing is untouched. SPEC section 4, section
  7 item 5, section 8, and section 12 item 12 now state the receiver-scoped rule, and the
  client-builder guidance mirrors it.

  One named follow-up stays open: Plane-3 durable fan-out derives its publish msgID from
  the message id, so distinct empty-id messages can still be collapsed inside the broker's
  duplicate window on a durable channel before this receiver sees them. That path is its
  own issue; this change's guarantee is the receiver.

- ef01887: Add closed, host-issued remote manager-service authority for registered user-auth participants. It requires the dedicated `supervise` scope, restricts manager registration and credentials to one owner and opaque instance, and uses a lifecycle-bound prepare, activate, and renew flow with fail-closed renewal and same-owner descendant provisioning.

### Patch Changes

- b282f70: Honor a connector's declared startup readiness window and make Jcode provider launch refusals diagnosable without exposing private harness output.
- 0323f5b: The manager logged nothing when a seat left its ownership, on any path. A live
  supervisor lost several seats while it kept running, and because its log carried
  no per-seat exit line, "the supervisor reaped them" and "they died on their own"
  were indistinguishable afterwards — the incident could not be attributed from
  supervisor state at all.

  Every free path now emits one line at `freeSlot`, the single chokepoint they all
  pass through, naming the seat, its lifecycle uid, which path gave up the slot,
  and what the runtime saw when the child ended. The cause is a required argument
  with no default, so a new free path cannot compile without naming itself.

  `AgentHandle` gains an optional `exitInfo()`; the pty runtime stops discarding
  the exit code and signal node-pty already hands it. Absent means UNKNOWN and
  prints as unavailable naming the runtime — a backend that attaches to an
  externally-owned process (tmux/cmux/orca/herdr) cannot see how the child ended,
  and a default of `code 0` there would fabricate a clean exit on precisely the
  seats whose death nobody can explain.

- 196dddb: Spec text plus one corrected source comment, carried into the embedded docs bundle: the `goaleff` and `epname` value
  machines are now stated in the wire spec (phases, states, legal edges, per-phase field sets,
  actor roles, and the rule that a settle requires the goal's terminal fact to exist first),
  and three key-authority claims are corrected. `epmig` records cutover runs and supplies key
  material nowhere else, so the `goaleff` generation token is the accepted submission's EPJ
  `sourceSeq` and only that. `goalidx` gets its writer named as the goal-writer principal
  rather than the bare commit principal. `effect` is marked as reachable only under
  `protocol.v: 2`. The spec also now says explicitly that it does not decide which principal
  may act as a sweeper, rather than leaving that to be inferred from a role name. The `epmig` record
  kind's own source comment carried the same wrong claim the spec sentence corrects, and is fixed in
  the same change so the two cannot drift apart again.

## 0.29.2

### Patch Changes

- 8531c13: Reachability probes give websocket brokers a transport-sized budget. The 1s
  default was tuned for the loopback/LAN TCP brokers local probes dial; a ws(s)
  broker is by definition published through an HTTPS edge, where TLS + upgrade +
  INFO + the auth round-trip routinely exceeds 1s cold — measured as a majority
  of spawns against a Cloudflare-fronted mesh refusing with "not reachable" while
  the broker was up. `isReachable` and `probeConnect` now default to 5s when the
  server list dials over ws/wss; explicit `timeoutMs` callers are untouched.

## 0.29.1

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

## 0.28.2

### Patch Changes

- 53f66c2: The credless liveness probe spoke plaintext NATS at ws/wss servers, reading TLS
  bytes and declaring a live broker down — which blocked `spawn` and reachability
  reads with a wrong remedy. On ws servers it now dials the websocket transport
  credless; an auth broker rejecting the bare connect still proves it is there.

## 0.28.1

### Patch Changes

- 2a383fe: ws/wss dials no longer pass a `tls` block (the URL scheme already decides TLS on the
  websocket transport, which refuses the option outright), and the standalone channel
  helpers now pick their transport by scheme instead of always dialing TCP — so
  `channels list`, `send`, and every endpoint connect work against a `wss://` broker.

## 0.28.0

### Minor Changes

- 09b6a3b: Saving an agent file no longer drops a declared-empty channel policy. `subscribe`,
  `allowSubscribe` and `allowPublish` are written whenever they are set, so a file that
  declares an empty read set still says so after a save. They were previously emitted only
  when non-empty, which meant loading and saving a persona rewrote an explicit empty list
  into an absent field and lost the difference between "reads no channels" and "never said".
  Defining a persona over an existing one loads and saves its file, so that path quietly
  rewrote the stored policy of an agent whose content was being edited. An unset field is
  still written as unset.
- 86f6b10: Remove the implicit `general` channel floor: undeclared access now grants nothing

  An agent that declared no channel access used to fall back to `["general"]` for its
  active read set and read ACL. That floor was applied in seven places — the provisioner,
  the agent-file loader, the manager's spawn path, the CLI's `spawn`, the connector's
  config resolver, and the endpoint's own channel list — so an agent with no frontmatter
  silently joined a channel nobody had granted it.

  The fallback also could not see the credentials it was guessing against. On a manifest
  spawn the materialized persona carries no access frontmatter, so the connector fell back
  to `general` while the minted creds allowed only the manifest's channels; the broker then
  refused the subscription and the agent joined nothing, with no error naming the cause.
  `COTAL_SUBSCRIBE` forwarding was added to paper over exactly this.

  Undeclared read is now empty, matching the repo's no-fallbacks rule and the existing
  default-deny on `allowPublish`. `Endpoint.send()` throws instead of defaulting to
  `general` when the endpoint is on no concrete channel — a caller that never declared a
  channel now gets a loud error rather than a message delivered somewhere it never asked
  for.

  The seeded personas change with it: `default_agent` no longer auto-subscribes to
  `general` and no longer carries a wildcard post ACL (`allowPublish: [">"]` → `[]`,
  default-deny), and the demo personas move to their own `welcome` channel. Channels are
  implicit — created on first use — so no channel provisioning is required.

  Breaking for anyone relying on the implicit floor: an agent that read `general` without
  declaring it must now declare it.

- a84cb62: Saving a persona now requires it to name the channels it reads. `saveAgentFile` refuses a
  definition with no `subscribe`, `cotal personas new` takes a required `--subscribe` (pass
  an empty value for an agent reachable only by direct message and anycast), and a persona
  defined over the wire is created with an empty read set, since that path deliberately
  accepts no policy from its caller, and records that the caller was never offered the
  choice so a reader can tell it apart from a persona whose author chose no channels. Previously a saved persona with no read set inherited
  whatever default was current, so a file could grant a channel its author never chose and a
  later reader could not tell a deliberate silence from a forgotten field. An empty list is
  written rather than filled in, so the two stay distinguishable.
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

- 9216d21: Reopen the derived membership-feed KV and rearm existing membership watches after an endpoint reconnect. The feed handle and watch iterator are connection-scoped: retaining either old epoch made membership reads fail with `closed connection` or left an existing dashboard watch silently stale while the endpoint's other planes had recovered. Replaced or stopped watches delete their ordered broker consumer rather than leaving it until the inactivity threshold; terminal self-heal records the predecessor identity and deletes it through the fresh connection; caller stop is awaitable, the dashboard waits before draining, and a stop concurrent with terminal close remains endpoint-owned until fresh-epoch deletion completes, while permanent endpoint shutdown still settles if no broker recovery is possible.
- e377c7b: The manager's session signing key now renews itself instead of expiring after a day. It was minted
  once at startup with a flat 24-hour window and the same frozen anchor was returned for the life of
  the process, so any manager with more than a day of uptime lost its session plane permanently: every
  attach failed closed with "outside its validity window", and the only recovery was restarting the
  manager, which kills every live session. Failing closed on an expired key is correct and is
  unchanged; never renewing the key was the defect. The key now rotates once a third of its window has
  elapsed, the previous key stays verifiable for a ten-minute overlap so an artifact signed just
  before a swap is not orphaned, renewal is driven both by a timer and opportunistically before
  signing so a stalled timer alone cannot reintroduce the outage, and the newest key is never dropped.

## 0.27.0

## 0.26.0

## 0.25.0

### Minor Changes

- c83e600: Let a caller hear its own goal's terminal, and say so distinctly when it cannot. `epCallerGrantRows`
  returns `{pub, sub}` and documents its `sub` as the per-goal progress row that lets a caller follow
  its own goal to terminal, but the `spawn` and `admin` mint branches took `.pub` alone, so a
  spawn-capable credential could submit a goal and not hear it: the broker refused the follow, the
  manager committed the terminal on time, and the caller reported a timeout about a goal that had
  already settled. Both branches now fold `sub` in. Independently, a subscription error in the follow
  path was discarded, which made a denied subscription indistinguishable from an empty one; it now
  surfaces at once as a distinct refusal naming the subject, stating the goal is unaffected, and
  telling the operator not to retry.

  Every subscription error is surfaced, not only the permission one: whether the subscription failed
  is knowable from the error being present, so narrowing that decision by error class would return
  every other class to the silent timeout. What does key on the class is the diagnosis. A broker
  refusal reports `permission-denied` and asks for the grant row; any other failure reports
  `unavailable`, names the class, and says plainly that changing ACLs is the wrong remedy.

- b501ec5: Parse the dashboard's history limit once, and bound the single-channel read.

  Three history routes each re-derived the same limit parse, so a value that was not a whole number
  took a different wrong path through each of them. `Number("abc")` is `NaN` and every comparison
  against `NaN` is false, so the endpoint's `limit <= 0` guard never fired and its widening history
  search could never reach either exit: the read did not return everything, it never returned, and the
  abandoned request kept consuming CPU long after its caller had gone. `Infinity` reached the same
  hole from the other end and returned a channel's entire retained history.

  The limit is now parsed in one place and a value that is not a whole number is refused with a 400
  naming what it received, so a caller's mistake is no longer reported as a server fault. The same
  holds for the channel name in the URL: an escape that cannot be percent-decoded is a caller's typo
  and is answered as a bad request rather than as the server having broken.

  For every caller that does not go through those routes, the endpoint now requires a history limit to
  be a whole number of messages it can count exactly, not merely a finite one. A page is taken with
  `slice(-limit)` and slice truncates toward zero, so any limit between zero and one became `slice(0)`
  and returned the subject's entire retained history; a magnitude past exact counting did the same. The
  check sits above the empty-page check on purpose, since `-Infinity` is less than zero and would
  otherwise be folded into a silent empty page.

  The single-channel history read now carries the same per-request deadline as the aggregate routes,
  with a named refusal, because the console view re-reads it on every poll. Zero still means zero,
  negatives still mean an empty page, and an absent or empty limit still means the route's default.

- a087c2b: A spawned agent now inherits the operator's environment. A harness you installed and configured
  should behave under `cotal spawn` the way it behaves when you run it yourself, and the alternative
  was Cotal maintaining a list of inference vendors: every new provider needed a change in Cotal
  before it would work through a managed spawn. `MODEL_PROVIDER_KEYS` and the per-connector lists
  that extended it are gone, and Cotal no longer names an inference vendor anywhere in its source.

  Cotal still resets its own `COTAL_*` namespace before the child starts, keeping the machine-wide
  knobs (`COTAL_HOME`, the feedback set, the default-agent pair, the `*_BIN` overrides, the timing
  knobs). That reset is not configurable, because it is identity and not preference: a connector
  supplies the per-session names for each child and does so conditionally, so an inherited value is
  never overwritten and would hand an agent another agent's credential path, ACL, or lifecycle uid.
  The whole prefix is stripped rather than a named list, because which names a connector sets varies
  between connectors and a deny-list only ever names what its author remembered.

  To confine a spawned agent instead, declare `spawn.env` in the cotal config file. The child then
  gets a fixed OS allow-list plus exactly the names you list. An empty array is a real policy meaning
  the OS allow-list alone. Note what this does and does not buy: `HOME` is forwarded either way, so
  an agent with a shell reads `~/.aws` and `~/.ssh` regardless, and this protects only secrets that
  live nowhere but the environment.

- 0b602e4: Managed Pi sessions can now fork an existing Pi transcript into the mesh and recover the exact active Pi session after an unexpected process crash. The Pi adapter reports session changes through its authenticated local control endpoint and an owner-only atomic state file; the manager preserves the Cotal identity, lifecycle UID, credentials, children, and durable inbox across up to three restarts in two minutes, then retires a crash loop loudly. Deliberate stops never restart.
- 34caaf4: Agent seats no longer export their connection material into the environment every descendant
  process inherits. The broker URL, the creds path, the auth token, the user-mode identity and the
  local control token now ride a private 0600 launch-material file whose path is the only thing in the
  seat's environment; pi, codex and OpenCode drop even that path once they have read it (for OpenCode
  that happens in the `opencode serve` process its seat shim starts, which is also what runs the
  session's tool calls), while claude and hermes keep the reference because their readers are
  short-lived children that start later. A session driven by hand still sets `COTAL_CREDS` / `COTAL_SERVERS` itself, and a
  launch that carries both carriers is refused rather than resolved by precedence.
- 8e38835: Carry the manager's readiness guidance on an `uncertain` goal terminal. The manager built a
  diagnosis naming the agent and telling the operator to inspect rather than re-issue, then dropped
  it: the terminal committed core's generic "the success signal did not arrive within the readiness
  deadline", which reads as a plain failure and teaches a re-issue, and a re-issue after a launch
  that actually succeeded mints a duplicate agent. `settleGoalUncertain` now accepts an optional
  `reason` the committer supplies, and the manager passes the detail it already constructed; core's
  line remains the fallback for a committer that supplies none.
- 6959679: The dashboard survives a poll that fails, and its aggregation answers instead of failing.

  A failed poll used to clear the peers and the channels. A 500's body is valid JSON and `fetch` does
  not reject on one, so the refusal arrived as a successful parse and was stored as the snapshot. Reads
  now refuse a non-200 by name, a refused read leaves the value the page already holds exactly where it
  is, and the header says which source is stale and why. Recovery is the next successful read.

  `/api/activity` no longer fans out every channel's history at once with no upper bound, where one
  channel's rejection became the whole route's 500 and a slow link produced a 34-second success.
  Sources race one shared deadline through a bounded pool, and the page always carries `partial`, the
  counts, the named missing sources, and the deadline it used, so a short page cannot be mistaken for a
  complete one. `/api/dms` is one read with no subset to serve, so its bound is a 503 that names the
  deadline. A channel list that cannot be read is a refusal that says so rather than a page claiming
  the space is empty.

  The elevated observer/admin credential can now delete consumers on its own presence bucket. A KV
  watch rebuilds itself when the link stalls and each rebuild deletes its predecessor; without that
  grant the cleanup was refused, so orphaned consumers accumulated until their inactivity threshold and
  the broker logged a violation every time.

### Patch Changes

- 636b4b8: Name the rejected property in closed-contract validation refusals. An `additionalProperties: false` refusal printed only `/ must NOT have additional properties`; the rejected key rides AJV's `params.additionalProperty` and was dropped, so a caller/responder version skew (a newer CLI sending a key an older deployed manager's contract predates) surfaced as a guessing game. Both render sites (the invocation-time `bad-request` and the responder-side `internal`) now append the key: `/ must NOT have additional properties: "events"`.

## 0.24.0

### Minor Changes

- b7cc4fa: Host a cotal-lang run on the mesh.

  `@cotal-ai/lang` gains the durability the language rested on but did not have: run pins with a
  run clock, scope journal entries that record a race's winner and its losers so a replay resolves
  the same arm, a refusal when a resume is handed a journal without the pins that decide it, and an
  effect ceiling read from the pins rather than a default.

  `@cotal-ai/core` gains the step journal's storage plane, the run record and its lease, the
  checkpoint answer record, and the notice and migration records.

  `@cotal-ai/runtime` is new: the mesh handler that performs a program's effects on the real planes
  (durable pauses on the checkpoint plane, event awaits over durable consumers, notices), the
  `RunDriver` the manager daemon hosts, journal-replay resume, migration onto edited source, and a
  fork that redoes work under a new run id. Effects that need durable actions refuse through one
  named seam rather than pretending to succeed.

## 0.23.0

## 0.22.0

### Minor Changes

- 57d3a57: A Claude session publishes a structured event plane, and the `tr-<name>` transcript mirror is
  retired

  A session launched with `cotal spawn --events` now actually publishes. The Claude connector maps
  its session records to structured events behind the same hook relay the mirror used to sit behind:
  run boundaries per turn, assistant text, reasoning, and each tool call with its arguments, its end
  and its result, written to a per-session write-ahead log before they go on the wire so a restart
  resumes at its cursor instead of replaying or skipping. Until now no connector constructed the
  emitter at all, so every event channel was empty.

  The `tr-<name>` mirror is removed in the same change rather than deprecated alongside it. Gone with
  it: the `--transcript` and `--no-transcript` flags on `cotal spawn`, the `transcript` field on the
  manager's spawn op and its service contract, `COTAL_TRANSCRIPT` and `COTAL_TRANSCRIPT_DEFAULT`,
  `LaunchOpts.transcript`, `Connector.transcriptChannel`, and the mirror in all three connectors that
  carried one.

  MIGRATION. If you read a `tr-<name>` channel, nothing publishes to it any more. A managed session no
  longer mirrors its prose there under any flag or environment variable, and a spawn that passes
  `--transcript` now fails on an unknown flag rather than being ignored. Read the session's event
  channel instead: launch with `--events` and subscribe to `events.<owner>.<actor>`, which is keyed on
  the session's principal. On a static mesh that is `events.local.<key>`, where the key is what the
  manager allocated and the spawn reply carries it as `id`; on a user-auth mesh it is
  `events.<your-owner>.<agent-name>`, where the actor half is the agent's own name. `connect-claude.md`
  gives both forms. `cotal console` and the web console render event frames directly. Unlike
  `tr-<name>`, you cannot simply subscribe: the plane needs an out-of-band grant, and the command for
  it is under "To let something read a plane" below.

  What you gain and what you lose, both stated. A tool call now arrives with its full arguments, its
  end and its result, in a vocabulary a program can read, where the mirror gave a truncated one-liner
  of glyph-prefixed text. What you lose is prompt text somebody else wrote: the mirror republished
  every prompt, and the event plane withholds the body of a turn the agent did not author, because
  republishing a peer's message onto a channel that peer may not read crosses an ACL boundary. A
  peer-authored turn still opens a run and still shows the work it caused. One stated limit on that,
  because the loss column is only useful if it is complete: a tool result is this session's own output
  and is republished, so peer text quoted inside one still reaches the wire. A cell in
  `agui-authorship.smoke.ts` holds that as a measured limit rather than leaving it to be discovered.

  A spawn may be granted the event plane of the agent it is creating, and no other. A spawn that names
  a different agent's event channel in `allowSubscribe` or `allowPublish` is refused at the door,
  because that channel carries the session's tool inputs and outputs. The same rule runs on a manager
  resume: a retained inventory naming another agent's event channel is refused rather than adopted.

  The rule reads a **concrete** channel, two principal tokens and nothing else. A pattern such as
  `events.<owner>.>` is not an event channel to it and passes untouched, governed by ordinary ACL
  authority. That is deliberate, since the pattern is the form an operator writes on purpose for an
  observer.

  To let something read a plane, grant it out of band. The refusal prints one command, spelled out in
  full, for the mesh it is running on. On a user-auth mesh:
  `cotal actor grant <reader> --owner <owner> --scope '' --allow-subscribe '<channel>' --allow-publish
''`, every field named because `actor grant` is an upsert of the whole row and an omitted flag is the
  wide default (`>` read, `>` post, `spawn,role:default` scope), not "leave it alone". On a static mesh there is no
  actor ledger for `actor grant` to write to, so mint the reader instead:
  `cotal mint watcher --profile agent --allow-subscribe '<channel>' --provision`, the agent profile and
  not the observer one, since `mint` reads `--allow-subscribe` only for that profile and refuses it off
  that profile.

  `cotal mint` now REFUSES `--allow-subscribe` / `--allow-publish` off the agent profile rather than
  ignoring them. Those profiles carry a FIXED read set, the chat plane for observer and the whole
  messaging plane for admin, so
  `--profile observer --allow-subscribe <one channel>` used to exit 0, print a success line, and hand
  out a credential that reads every channel in the space: an operator asking to narrow got the
  opposite, silently. `--role` and `--provision` were already refused there for the same reason. The
  rows in `cli.md` and the sentence in `build-a-client.md` now say the same thing.

## 0.21.0

### Minor Changes

- 4cf5f72: Give a session's structured event plane a way to be turned on, and a channel that names who is publishing.

  An agent can now be launched with `cotal spawn --events`, foreground or detached, which publishes
  that session's structured event stream, what it did rather than the prose it wrote, on a channel of
  its own so an external observer or UI can read it. Off by default. Nothing about an existing launch
  changes.

  **The channel is named after the principal, never the display name.** It is `events.<owner>.<actor>`,
  derived from the principal the manager actually allocated. A display name is UI convenience: this
  mesh permits two live agents to carry one, and the manager itself auto-numbers a collision, so a
  name-keyed channel would fuse two principals onto one subject and, in auth mode, would authorize both
  onto it from a value that identifies neither. The derivation is a single function on the connector
  contract, `eventChannel`, so the subject the manager grants and the subject the session publishes to
  cannot drift apart. A connector that does not implement it refuses `--events` before any provisioning
  rather than starting a session whose events have nowhere legal to land, and the refusal releases the
  name it had already reserved.

  **The flag and the grant are deliberately separate.** Holding publish rights on a channel is not a
  request to publish to it. An agent file or a manifest can hand-write anything into `allowPublish`, so
  if a grant could arm the plane, any author who could write an agent file could turn on a full
  transcript of another seat's tool inputs and outputs without ever touching the launch grammar. Only
  the launch arms the session; the grant is what makes the arming useful. `cotal_spawn`, the peer-facing
  tool, does not expose the option at all. That is the shape of the tool and not a control-plane refusal:
  the manager's spawn service op is a second door onto the same handler and still accepts the field,
  which is a pre-existing property of that door and is fenced separately.

  **The flag rides the whole launch path, including the record a restart reads.** It is on the
  foreground launch, the detached spawn payload, the manager service contract, and the resume document,
  so a manager restart brings an armed session back armed. The foreground path mints its own grant, from
  the principal it allocated, and passes the workspace root the emitter's write-ahead log needs: a
  session armed by one launch surface and not the other would be a flag that means two different
  things. A resume adopts the credential the spawn wrote rather than minting a new
  one, so what a restart can lose is the record: either the channel leaves `allowPublish`, or the
  arming flag does and the session returns holding publish rights it will never use, which reads as a
  working system with an empty panel. Both halves are now carried and both are asserted.

  **One behaviour change to state plainly.** The foreground launch now passes the mesh's root as the
  launch's workspace root, on every foreground spawn rather than only on an armed one, which is what the
  manager has always done. Two connectors already read that field and root their per-agent home at it:
  Codex, which puts its per-agent home under it, and OpenCode, which puts its database and its serve
  pidfile there. Both previously fell back to the directory the operator happened to run the command
  in. So a foreground Codex or OpenCode session moves its local state from that directory to the mesh
  root, which is where its detached counterpart has always put it. Operators who ran `cotal spawn` from
  somewhere other than the mesh root will find that session's state under the mesh root instead. The
  Claude connector reads the field only on an armed launch, and Hermes and pi do not read it at all.

  **Supporting pieces in the shared connector runtime.** The event vocabulary is exported from
  `@cotal-ai/connector-core` for the first time, so a connector can reach it by package name instead of
  by deep path. The emitter gained a way to close an open run out of band: a harness reports the end of
  a turn through a lifecycle hook that writes no record, so a record-sourced stream previously had no
  vehicle for a turn terminal. The closing frame is an ordinary frame with one exception, it republishes
  the source cursor unchanged, because advancing it would mark records consumed that were never mapped
  and leave a consumer no gap to notice it by. The emitter refuses to close while a message or a tool
  call is still open under the run, while a frame is still pending recovery, and after a halt.

  **One pre-existing limit this makes visible earlier.** In user mode the allocated actor is the display
  name, and principal tokens forbid `-`, which is reserved as the principal name form's separator. The
  manager's collision handling appends `-2`, so the second user-mode launch of any persona has never
  been principal-keyable; it already failed at the identity and provisioning sites. The event grant is
  derived before provisioning, so that launch now fails before it leaves a footprint rather than after.
  The underlying naming limit is unchanged and is not addressed here.

- 9c2412c: `cotal input --name <seat> --text <text> [--no-enter]` types one line into a running managed agent's terminal and returns, so a program can deliver a harness command (`/compact`, `/clear`, `/model`) without holding an `attach` stream open. It is backed by a new manager op `input`, which carries the same row shape and the same authorization as `attach` (capability `manager.lifecycle`, targeted, authz modes `owner` and `any`), takes `{text, enter?}` with the text verbatim up to 64KiB, and answers `{name, bytes}`. Enter is appended unless suppressed; nothing is echoed back. The manager's cluster document is revision 7, so a caller's `describe` sees the new command. `AgentHandle` gains an optional `write(data)`: the `pty` runtime implements it, and the external terminal runtimes (`tmux`, `cmux`, `orca`, `herdr`) do not own the child's input stream, so `input` refuses and names the runtime rather than dropping the keystroke. The command is granted only to operator credentials, in both modes, and NOT to the `spawn` capability that already carries `despawn` and `attach`. That placement is deliberate: an `attach` grant needs a `session-caller` credential to redeem and an agent profile cannot mint one, so `input` would be genuinely new authority rather than a restatement of `attach`, and the own-owner rule that bounds `despawn` covers every seat under an owner rather than only the ones a caller launched. Killing a peer is denial; typing into a peer is control of it. On a user-auth mesh `cotal input` therefore needs ledger scope `admin`, the scope `ps` already needs there.

### Patch Changes

- 219d33c: `cotal spawn --agent pi --prompt <text>` now delivers the prompt as Pi's initial message (its first turn) instead of silently dropping it; an empty prompt, or one starting with `-` or `@`, refuses the launch. The connector contract no longer describes an initial prompt as something a connector may ignore: a connector delivers it or throws at launch. The other connectors follow the same rule: Claude Code and Codex refuse a prompt that is empty after trimming instead of dropping it, and Hermes refuses an initial prompt outright until its first turn is wired.

## 0.20.1

### Patch Changes

- 2752fe7: Stop `cotal ps` waiting on registrations whose host is gone, and give those registrations an exit.

  A class scatter's gather has two exits: every frozen slot answered, or the deadline. The expected set
  is frozen from the service registry, which records registration rather than liveness, and an instance
  that crashes never deregisters, so its record goes on claiming a live instance for as long as the
  bucket exists. That leaves a slot which can never answer, which makes the first exit unreachable, so
  the deadline is paid in full on every scatter in the space, indefinitely. Measured on the laptop this
  was built against: `cotal ps` at 12.5s with one true corpse in the set, ending in a row that read
  `unreachable` for a machine that had been gone for weeks. There was no way to remove that record.
  Three things were wrong, one per layer, and all three are fixed here.

  **The scatter can now be told an instance is gone.** `epScatter` takes an optional `probeLiveness`
  hook and ends the gather once every frozen slot has either produced a valid reply or been affirmed
  gone. It moves the classification point and nothing else: an affirmed-gone slot is still `missing`,
  still surfaced, still not `complete`, and a straggler arriving after an early finish is still reported
  `late` rather than dropped. Only the verdict `gone` licenses anything; `live`, `unknown`, a hook that
  throws, and any value outside the closed set all leave the full deadline standing, so a broken probe
  degrades to exactly the previous behaviour rather than to a fast wrong answer. `epProbeInstanceInterest`
  supplies that verdict from the broker itself: a `describe` cast on the instance's own rail with the
  reserved no-responders sentinel as its reply-to, the same primitive and trust rule `epCall` already
  relies on. A serving incarnation subscribes its instance rail for every command it serves and every
  endpoint must serve `describe`, so silence on that rail is evidence of absence rather than absence of
  evidence. The reply is never read, so an instance whose describe is broken still reads as present.

  **And a probe is never a reason to still be running.** Against a live instance the probe is never
  answered, because the request is a cast and a responder must not reply to one, so its deadline timer
  runs the full budget on every healthy instance every time. Wired into `cotal ps` that was measured at
  four extra seconds after the last row was printed, on a mesh with no dead registration in it at all:
  12.8s with the probe against 8.8s with it switched off, same tree and same mesh. The timer is now
  unref'd, so a probe still settles `unknown` at its budget for anyone waiting on it and no longer holds
  the event loop open for a caller whose gather has already finished. The same measurement after the fix
  is 8.6s to 9.4s.

  **The probe belongs to the caller, not to the scatter.** Asking about an instance is a publish on that
  instance's rail, and a credential holding no row for it is refused by the broker asynchronously while
  the publish returns normally, so a refused probe is silent and silence is what a live but slow instance
  looks like. Core cannot tell those apart because core does not know what the credential carries. So
  `epScatterService` forwards a caller-supplied hook and never invents one, and the CLI supplies a closure
  that returns `unknown` without publishing for any id outside its pinned set, and reports a refusal the
  broker raises anyway instead of letting it expire into a timeout. That refusal is attributed to the
  instance its own subject names, parsed as an exact route token, so one refusal is never charged to a
  second frozen instance whose id happens to be a prefix of the refused one. `cotal ps` freezes the class on its
  first connection, re-mints an instrument pinned to exactly the frozen ids, and resolves and scatters on
  a second. `instancePinnedInstrumentCapabilities` accepts several ids as well as one; each still emits
  its own concrete rows, so no wildcard instance is minted and the existing boundary on instance
  addressing is unchanged.

  **A registration now has an exit, in two explicit routes.** A manager that stops cleanly deletes its own
  `svc` spec and status keys, so an instance that was shut down leaves no row behind; a manager that loses
  its lease still tears down fail-closed and deliberately does not deregister, because at that point it is
  not the authority on its own record. For the host that cannot cooperate, `cotal deregister-instance
--instance <id>` removes the record, on the same evidence the scatter acts on and no weaker: it asks the
  instance first and refuses if it answers, refuses if the probe could not run at all, refuses if the
  instance is merely quiet, and deletes both keys at the revisions it read only when the broker affirms
  that nothing is subscribed on that instance's own rail. Silence is never the evidence, because a wedged
  process still holds its subscriptions and an unanswered describe is what a dead host, a hung one and a
  slow one all look like. A dead process holds no subscription, so a real corpse still deletes. Nothing
  sweeps the registry on age or on silence. Registering over a deregistration tombstone now works on both
  keys, so a deregistered instance re-registers normally on its next start, with its epoch advancing.

  **Rows split by what was actually established.** A silent instance already printed as registered with
  no answer rather than as unreachable. Now that a probe exists, the four cases behind that one sentence
  are distinguished: a registration the broker affirms is gone says the registration is stale and prints
  the command that removes it, a probe that was refused and one that was never sent each say so, because
  both are facts about the command rather than about the instance, and asked-and-silent keeps the wording
  it has, since a slow host and a wedged one are the same observation.

  **And one layer down, the same shape.** The manager writes `.cotal/manager.pid` itself rather than
  having it written by whatever spawned it, so a supervisor started by a container entrypoint, by cron, or
  by hand is recorded like a detached `cotal up` is; the record is removed on a clean stop, and only while
  it still names that process. Every reader now verifies the recorded pid is alive and is a supervisor
  before trusting it, and a live pid that belongs to something else is reported as a stale record and
  never signalled.

  This does not help against an instance that is connected but not answering. A hung responder holds its
  subscriptions and is indistinguishable from a slow one, so it still costs the full deadline, which is
  the correct result, and the removal verb refuses it for the same reason rather than unregistering a
  process that is still running. A scatter with no probe wired behaves exactly as before.

## 0.20.0

## 0.19.0

### Minor Changes

- 10d9cd6: Adopt the AG-UI event vocabulary, and give a frame a wire identity a reader can recognise.

  Cotal's agent-event stream carried glyph-prefixed text, so a consumer could display it and do nothing
  else with it. The vocabulary replaces the payload: typed events with real identities, an envelope that
  carries its own ordering, and a validator a surface can execute.

  Core gains the frame's identity: the `ag-ui.frame` part kind, the event `type` discriminators, and
  `isAguiFramePart`. It lives in core rather than in a connector because every connector emits it and
  none may redefine it, which is what makes it a protocol shape rather than an adapter's choice. What
  stays out of core is producer-side: the envelope version and every event constructor.

  `@cotal-ai/connector-core` gains the vocabulary itself: the constructors, the frame envelope,
  `parseAguiFrame`, the `AguiBrackets` stream machine, and the `cotal.*` CUSTOM table, which is empty
  in v1. `parseAguiFrame` throws with the offending field named and `isAguiFramePart` never throws,
  because routing and validity are different questions: collapsing them would make a protocol skew look
  exactly like someone else's message, and a surface would show an empty pane for a stream it was
  actively failing to parse. A protocol mismatch and an unrecognised event type are both refused rather
  than partially rendered, since a skipped event is a hole in a transcript that still looks complete.

  Bracketing is a property of a writer's stream and not of a single frame, so `AguiBrackets` is fed
  frame after frame. A frame may legally open a run and not close it.

  Nothing emits yet. The channel derivation, the payload-size split and the publishing emitter are not
  in this change, and no connector constructs a frame outside a test.

  `@ag-ui/core` is an exact-pinned, types-only devDependency: it declares zod as a runtime dependency
  and connector-core is bundled into every seeded connector, so importing it at runtime would ship a
  second zod major to every customer in order to validate events Cotal constructs itself. The
  conformance suite imports the real schemas and parses every constructor's output under the schema
  that owns it, which is what keeps the hand-written literals honest.

- a1bc784: Display an agent event frame, and separate event channels from chat.

  An `ag-ui.frame` part carries no text part by design, so every surface that renders a message as
  flat text drew one as `[unrenderable part kind "ag-ui.frame"]`. A renderer now folds a frame's
  events into readable lines: streamed text and reasoning deltas accumulate into one line rather than
  one line each, a tool call reports its name, its arguments and its result, and a stream that ended
  without its terminator is flushed and marked truncated instead of being dropped. An event type this
  build does not know is named rather than skipped, because a skipped event is a hole in a transcript
  that still looks complete. It registers through the part-renderer seam, so the standard resolves it
  by the part's own kind and never learns what the vocabulary means.

  The renderer is loaded by the composition root rather than by a connector. Connectors are removable
  extensions materialized on demand, and no surface that renders imports one, so a provider that
  registered only inside a connector would be absent from every process that draws.

  The event channel's name and its classifier move into the standard, beside the frame's identity.
  Both are things a reader needs in order to recognise an agent's stream without knowing which adapter
  produced it, and the two surfaces that most need to classify cannot reach an extension package at
  all. The constructor is re-exported from its former home, so no caller changes.

  The classifier is now a derivation rather than a prefix test, and the two disagree on names a real
  mesh produces. Nothing reserves the `events.` prefix, so a channel a human created and talks on
  answered yes to "does this start with `events.`" and was swept out of the chat pane it was sent to.
  A name that does not resolve to a principal is no longer treated as machine traffic, which returns
  those channels to the view, and leaves a malformed publisher visible rather than hidden. The
  collision is narrowed rather than closed: a chat channel whose remainder is itself principal shaped
  is still indistinguishable from an agent's stream, and closing that means reserving the prefix on
  the wire.

  The console keeps event channels out of the channel strip and out of the history prefill. The order
  matters more than the result: the channel list carries one entry per retained subject, so filtering
  after the fetch would read history for every event channel and discard it, which is unbounded work
  to display nothing. Live rows are marked rather than dropped, because hiding them would delete the
  only traffic this change taught the console to draw.

  The dashboard gains the same rendering through a per-kind lookup, so its dispatcher stays ignorant
  of every kind anyone teaches it. A renderer that throws, returns a non-string, or shares a name with
  an inherited object method is reported by name instead of blanking the body. The browser cannot
  import the shared renderer, so the two implementations are held together by an executable
  equivalence check rather than by intent.

  The example harness records a message through the shared renderer instead of keeping only its text
  parts, so a message whose content is not text is no longer written to the transcript as an empty
  string and scored as an agent that said nothing.

  No connector emits a frame yet, and no transcript mirror is removed. Display lands first on purpose:
  a cutover shipped before a renderer would replace a readable mirror with a part every surface shows
  as a marker.

- a7267b3: Refuse a class-queue split before the command runs, instead of reporting it afterwards.

  An endpoint call resolves one incarnation and then invokes through a queue that may pick another.
  Until now the caller was the only party that noticed: the mismatch was detected on the reply, by
  which time the responder had already handled the request. That is why the error had to say it
  proved nothing about whether the command ran: a check that runs after the effect is a report, not
  a guard. In a multi-manager space it is how one spawn becomes several: the effect lands on A, the
  caller bound to B is told the call failed, and the retry duplicates it.

  A request now carries the incarnation the caller resolved against (`bind`, a new optional
  `EndpointRequest` field), and a responder that is not that incarnation refuses at the pre-effect
  seam, before args validation, before target resolution, and before the governed gate that can
  consume a one-use payment proof. The refusal carries `ai.cotal.ep.bind-refused` and states that
  the command did not run, so re-resolving and re-issuing is safe. `failed-precondition` when a
  different instance received it, `expired` when the same instance is at another epoch: the epoch is
  carried even on the instance rail, where the subject grammar has no token for it and a successor
  incarnation would otherwise serve its predecessor's caller.

  The block confers nothing. It can only make a responder the subject already reached refuse, so it
  narrows and never widens, and attribution still comes from the reply subject: a refusal
  attributed to the very incarnation the caller bound is incoherent and is rejected rather than
  honored, so the marker cannot be used to claim an effect away. It is refused rather than ignored
  where it has no reading: on `describe`, which is what produces a bind, and on the scatter rail,
  which addresses every incarnation by construction.

  A long-lived client recovers from the refusal instead of stranding on it. `invokeService` caches
  its resolve, and its existing split recovery keyed on a thrown marker, which a refusal, being an
  ordinary reply, never raises. It now keys on the reply too, drops the stale bind, and re-issues
  the call **once for any command**, not only for one on the repeat-safe allowlist. That allowlist
  exists because a split used to be detected after the responder had handled the request, so core
  could not tell a duplicate-able effect from a repaired one and had to fail closed; a bind refusal
  removes the uncertainty rather than working around it, so the re-issue is a first attempt.

  The allowlist still governs everything else, and that is the half that keeps this safe. A
  responder that predates the fence ignores the field and executes, so its reply proves nothing
  about whether the command ran, and re-issuing on it would duplicate the effect. The re-issue is
  therefore withheld from every reply that does not carry the refusal, and the refusal is checked
  rather than believed: the bind it was computed against must be the one this request carried, and
  the incarnation it claims to be must be the one the reply subject attributes it to. Both halves
  are derivable by the caller, and neither is something an unfenced responder can produce by
  accident. A refusal that fails either is `internal`, not a licence to try again.

  A re-issue that cannot be resolved surfaces the refusal, not the resolve. Re-resolving goes back
  to the registry, and an endpoint that has since retired answers nothing, so a stale handle used
  to be met with a describe deadline ten seconds later, with the one fact that said the command had
  not run discarded on the way. The refusal now surfaces, carrying its marker, with the resolve
  failure named as the reason the repair could not be attempted.

  That recovery is counted, and the counter is the point. Handling a split makes it invisible, and
  the routing event is the only evidence the split exists at all; silence it and the split rate
  becomes unmeasurable exactly as it becomes survivable. `CotalEndpoint.splitRecoveryCount` is
  always on and never behind a flag, and a `split-recovered` event carries the same fact for anyone
  listening; the event can be missed, the count cannot. On a live two-manager mesh, 5 of 6 unpinned
  class-anycast reads split, so this is not a rare-event counter.

  The caller-side check remains, and remains necessary: a responder that predates the fence ignores
  the field and executes, which leaves the older after-the-fact report, and the allowlist, as the
  only protection in a skewed pair. That pair is now driven directly rather than argued about, by a
  hand-rolled responder that answers the class rail without a fence; `serveEndpoint` cannot produce
  the case, because its fence refuses a mismatched bind before the handler, so a request it executes
  is one whose bind matched. `--on` still addresses a specific manager, but it is no longer what
  stands between a split and a duplicated effect.

  The suites count executions at the responder rather than publishes at the caller, and the change
  was forced. "One publish" meant "one execution" only while a split was caught after the responder
  had handled the request; under the fence the second publish carries the first execution, so the
  old instrument reports a correctly repaired call and a duplicated one identically. Where a claim
  narrowed, the cell says which condition moved it rather than being replaced.

  SPEC §13.2 and §13.3 carry the normative rules; `docs/control-surface.md` is updated.

- 5e95736: `replyRefusedBeforeEffect` no longer reads a self-contradictory reply as a refusal. The
  `bind-refused` marker asserts that the command did not run, but the detail carries no outcome of its
  own, so a reply could pair the marker with `outcome: "executed"`. The only consumer of this predicate
  re-issues a command without the repeat-safe gate, so that contradiction was being resolved by
  re-sending a command the same reply said had already run. A present outcome that disagrees with the
  marker now wins. An absent outcome is still accepted, because the spec permits omitting it and
  requiring it would stop core repairing splits for responders that do.
- 19931dd: Add the generic part-renderer seam, the principal-channel grant witness, and expecting publish.

  `PartRenderer` lets a surface draw a part kind core does not know, resolved by the part's own `kind`
  so core never learns what any of them mean. A kind with no renderer and a renderer that throws get
  different markers: a reader who meets one must not conclude the other, and neither may blank the
  message or take the surface down.

  `principalChannelWitness` / `assertPrincipalChannelGrants` catch a grant that matches no
  principal-keyed channel. Keying a channel on a principal costs one token more than the flat form it
  replaces, so an operator holding an old single-token wildcard gets a grant matching nothing, which
  at the broker is indistinguishable from a channel with no traffic. The launch reports success and
  the stream is silently mute. The mismatch is now named at grant time, and a witness subject is
  returned rather than a boolean so a refusal can show the operator a subject their grant would have
  covered.

  `multicastExpecting` / `encodedSize` publish under a subject expectation, with the envelope built in
  one place so a frame and any measurement of that frame cannot describe different messages.

  A name carrying an unpaired UTF-16 surrogate is refused: it cannot survive UTF-8 encoding, so
  distinct names would otherwise collapse into one identity.

  `assertExpectationSemantics` now states its scope correctly. The `num_replicas: 1` requirement is a
  property of the one chat stream it reads, not of the broker, and the old message read as a global
  rule. A clustered deployment runs fine so long as that stream is R1, which a cluster can host.

- 6074c26: Export the journal action rail from the package barrel, so a consumer can actually reach it.

  `endpoint-goaleff`, `endpoint-epname` and `endpoint-effects` shipped as package-private modules.
  They carry the durable action machinery the journal rail is built on: the at-most-one-launch
  election and its edge assertion, the endpoint name claim and its edge assertion, and the effect
  decision. Every sibling `endpoint-*` module is re-exported from `index.ts`; these three were not,
  so `@cotal-ai/core` did not expose the surface they exist to provide and nothing outside the
  package could import them. That was an omission rather than a decision: no consumer had asked for
  them yet, and nothing failed while none did.

  The freeze guard could not have caught it, and its green was not evidence either way. That scan
  walks exported arrays and plain objects to prove each is deep-frozen; all five of these exports are
  functions, so the scan is structurally blind to them and reports the same 18 arrays and 12
  plain-objects whether or not the modules are exported at all. A guard that cannot distinguish the
  change from its absence is silent about it, not supportive of it, and reading its pass as coverage
  is how an omission like this survives.

  So reachability is now asserted directly rather than inferred from that pass: each module's runtime
  exports must be identical, by reference, to the barrel's same-named export. This reuses the identity
  technique the suite already applies to its allow-listed re-export subpath. Dropping any one of the
  three export lines reddens that module's named cell and only that cell.

- cb9e1ad: Journal-class admission: enforce the fourth I-JSON condition, key the admission ceiling on the
  class rather than the action marker, hold decision facts to the idempotency horizon, and register
  the three coordination record kinds with their commit-path grants.

  Out-of-range numbers are now quarantined. `JSON.parse("12345678901234567890")` yields
  `12345678901234567000` and reports nothing, so a submission was admitted and its durable decision
  bound a value the caller never sent. The check reads the raw bytes, because the parse destroys the
  evidence, and its predicate is round-trip stability rather than magnitude: `0.1` is inexact in
  binary and perfectly legal, while a literal that cannot survive text to double and back is not.

  The admission ceiling is required on every journal-class command instead of only on those carrying
  the action composite. A journal-class command without the marker was accepted with no ceiling and
  refused if it declared one, though the journal rail's bind rows are derived from the class and
  never from the marker.

  `createEndpointStreams` now refuses a fact retention below the declared idempotency horizon. The
  horizon is realized by retention rather than by a clock, so a shorter age does not shorten a
  guarantee; it removes the mechanism, and a redelivered submission whose decision fact has been
  evicted is accepted as new work. The horizon is a declared option defaulting to the documented
  constant.

  `goaleff`, `epname` and `epmig` are registered record kinds, and the commit path's grant enumerates
  each at its own width. Registering a kind does not grant it, and a kind absent from that
  enumeration is denied however it is registered.

- be624af: State the effect outcome structurally when a bind refusal's re-issue cannot be resolved. The
  error's message asserted the command had not run while its `outcome` field was absent, and an
  omitted outcome must be read as `unknown` (SPEC 13.3), so the prose and the field a caller keys
  on disagreed on the one path whose purpose is to be conclusive.

### Patch Changes

- 48c6631: A bind refusal that omits `outcome`, or states `unknown`, no longer licenses an automatic
  re-issue: only an explicit `not-executed` does. Third-party responders that emit the
  bind-refused marker without the outcome field will see their splits surfaced to the caller
  rather than repaired, which is what the spec requires, since a refusal raised before dispatch is
  required to carry `not-executed` in the first place.
- ce1c248: A bind refusal is now checked for self-consistency whenever it carries the bind-refused marker,
  rather than only when it also states `not-executed`. The checks establish that the reply is an
  answer to this request from this responder, and that question does not depend on the outcome
  field, so a refusal that omitted the outcome previously skipped them and was surfaced
  unvalidated. Whether a caller may act on such a refusal is unchanged and still requires an
  explicit `not-executed`.
- 87c4130: Say what a refused publish, a goal deadline, and a class-queue split actually proved.

  A refused publish now reports itself. `nc.publish` is fire-and-forget: a caller whose credential
  does not authorize the subject gets an asynchronous answer on the _connection_, so the publish
  returns normally and the only observable is that no reply arrives. That is indistinguishable from
  an absent responder, though the two need opposite responses: mint the grant, or go find the
  responder. An instance-addressed describe made with a class-rail credential is exactly that case,
  and it read as an unresponsive manager: measured live, `ps --on <instance>` returned `no describe
reply from manager within 10000ms` against a 115ms RTT while an untargeted describe answered from
  either instance in well under a second. The describe now watches its connection for a permission
  violation on its own subject and raises `permission-denied` naming that subject, the instance rail,
  and the fact that the responder may be perfectly healthy. The watch closes its status iterator on
  every exit, so it does not leave a listener parked on the connection per resolve.

  A goal that produced no terminal in time no longer implies the goal failed. It was accepted; only
  its terminal did not arrive within the wait. Observed live: seats that reported this had already
  come up and were messaging peers, and retrying submitted a second goal that duplicated the effect.
  The message now says the deadline is on the wait rather than the work, and says not to retry on it
  alone.

  An unpinned class-queue split no longer implies the effect did not land. Describe and invoke are
  separate trips through the same anycast queue, so in a multi-instance space the instance that won
  the queue received the request and may have executed it, possibly after the error was raised. The
  core message now says so and points at `ps`/`inspect`/roster before any retry; it stops at "a call
  that addresses one instance does not split". The CLI adds `--on <instance>` as the remedy, and only
  on the commands that have the flag (`ps`, `stop`, `attach`, `spawn --detach`), which declare it to
  the shared renderer; `models`, `up` and `down` ride the same rails and split the same way, and are
  no longer told to type a flag they do not have. Absence of a pin is not evidence of the flag.

  And a split is no longer silently retried into a duplicate effect. The client recovered from
  `failed-precondition` by dropping its cached resolve and invoking again, which is a repair when the
  bound incarnation is gone but a second attempt when the error came from a different live instance
  answering the class queue: request received and answered (executed or refused; the reply does not
  say which), error raised afterwards. Re-invoking there re-issued the command automatically, while
  the error text told the operator not to retry; it is the mechanism behind one spawn producing
  several seats. The retry now happens only for commands
  whose second execution is observably indistinguishable from one: the reads and `describe`. Every
  other command surfaces the split to its caller, carrying a marker that says a responder did answer
  the request, so the caller can check before deciding. Surfacing also drops the stale bind: the
  cached resolve named an incarnation a different live instance has just answered for, and keeping it
  would send every later deliberate call on that endpoint into the same refusal, so the caller could
  verify and still never reach the live instance. Dropping it re-issues nothing; the next call is the
  caller's own.

  The same rule now covers the adjacent case, a manager restarted in the same workspace root. That
  restart keeps the logical instance id and advances its epoch, so a client that resolved before it
  gets its next answer from the same id at a later epoch: `expired`, raised after the attributed reply
  just like the split. It used to be rethrown untouched with the bind kept, so a long-lived client
  (a connector's mesh agent, the console) reached the successor on every later call, may have applied
  the effect each time, and never recovered. The stale-epoch refusal now carries the same
  responder-answered marker, the guard keys on the marker rather than the error code, and its message
  says which side is stale: a responder ahead of what the caller holds is a successor (re-resolve to
  adopt it), one behind is a superseded incarnation still answering. The old text called the caller's
  own bound epoch the responder's "current" epoch, which named the wrong side.

  That classification is an allowlist and fails closed at both levels. It is keyed by endpoint, not by
  bare command name, because the client is endpoint-agnostic and a flat list would lend the manager's
  judgement to any endpoint that happened to reuse a name; an endpoint nobody has classified has no
  repeat-safe commands, and an unlisted command is surfaced rather than repeated. `describe` is the one
  exception, and structurally so: it is served by the machinery on every endpoint and can never be
  redefined into something that mutates.

  `models` is deliberately not on that list even though it is a read command. With `{refresh: true}` it
  reaches the connector's model listing and, for OpenCode, re-fetches provider catalogs and rewrites a
  cache: the same name, in the same grant class, answering differently because of an argument the
  classification cannot see. A long-lived client invoking `models` through `invokeService` therefore
  surfaces a split rather than absorbing it in a multi-instance space; encoding per-command argument
  rules here would reintroduce exactly the fail-open shape this replaced.

  Where this table bites, precisely: it is read only by `CotalEndpoint.invokeService`, the long-lived
  client path. Its shipped callers are the connector's `cotal_*` manager tools (spawn, inspect, stop,
  despawn, purge, define-persona), `cotal spawn -f` (launch) and `cotal down -f` (despawn), whose
  splits now surface instead of being re-issued, plus the repeat-safe `ps` reads of `spawn -f`,
  `down -f` and the console, which keep absorbing them. The one-shot CLI commands (`cotal ps`,
  `cotal models`, `stop`, `attach`, `spawn --detach`) resolve fresh and invoke once on a short-lived
  connection; they had no cached bind and no retry, and are unchanged. That is the clearest statement of what the list is: a client-side
  stand-in for `effect` (SPEC 13.7), which the wire now carries and this change does not yet consult.
  The spec grew both halves after this work began: `effect` declares whether repeating a command is
  safe, and rides `protocol.v: 2`, while this tree still registers and resolves at `v: 1`, under which
  every command reads as a write. Reconciling the two is a separate change and is named here rather
  than described as absent from the wire.

  The CLI no longer prefixes every failed manager call with "no manager reachable on the ep rails".
  That verdict is stated only where the call went unanswered, as core marks it: no responder, or the
  reply deadline elapsed with nothing attributed to the request. The catalog code alone was not
  evidence of that. A manager that answers its describe with `ok:false` has the refusal rethrown under
  its own code, `unavailable` included, and a store read after an answered describe raises the same
  code; both printed as an unreachable manager while a manager was answering (reproduced live during
  review). Core now sets a detail kind on the producers that observed silence and the CLI keys on it,
  never on the code. A registry read on the caller's own side (the scatter's freeze or its reconcile)
  is a third outcome with its own line, since the managers were not the failure and may all be up. A
  refusal that states its own cause (a describe refused by the broker, a split, a stale epoch) is
  printed as it is, because the prefix contradicted it, and an unanswered `--on <instance>` names the
  instance that did not answer instead of pronouncing on the mesh (measured: three managers answering,
  one typo in `--on`, "no manager reachable"). `up`'s resume readiness poll keys on that same
  unanswered fact rather than on the message prefix.

  `ps` prints the full instance id in its multi-manager view. That view appears only where the split
  makes `--on <instance>` the one way to address a manager, and `--on` accepts nothing but the whole
  26-32 character lifecycle token, so an abbreviated header named the remedy and withheld the value
  it needed, and `--on <prefix>` was refused as a malformed token. The `stop`/`attach` seat-lookup
  miss, which lists the instances that did not answer for the same purpose, prints them whole too and
  says the id must be passed as printed. `spawn` refuses `--on` outside a detached imperative spawn: a
  foreground spawn has no manager to pin and a manifest deploy launches through the manager class
  queue, so the flag was accepted there and silently ignored. An empty `--on` (`--on ""`, an unset
  shell variable) is refused at the flag on all four commands: `ps` and the detached `spawn` carried it
  to the mint, which refused it as an invalid token, while `stop` and `attach` read it as absent and
  fell through to the seat lookup, so one input had two answers and one of them was a dropped pin.

  The peer-side manager tools stop reading silence off the catalog code too. `MeshAgent`'s manager
  invoke reported "no responder answered - a manager may be down, or this credential holds no <cmd>
  capability and the broker denied the request" for every `deadline-exceeded`, and the bare code for
  everything else. That was wrong in both directions. The broker's no-responders 503 arrives as
  `unavailable` carrying the unanswered marker, so the one case where the capability explanation is
  certain was the one case that did not get it: an agent denied a capability was told only
  "unavailable". And an answered `ok:false` describe is also `unavailable`, deliberately unmarked
  because a manager did answer -- and this surface is read by agents, where a claim of silence invites
  the retry that duplicates a spawn. Same code, opposite conditions, separated only by the marker,
  which is now what the verdict keys on.

- c038730: A manager lease renew that gets no answer no longer terminates the manager; the key is re-read
  first.

  `renewLease` treated every throw from the CAS renew as the lease being lost and fail-closed the
  whole instance: it cleared the renew timer, tore down every agent it managed, and exited. One of the
  things that throws there is a request that gets no answer within its deadline, and no answer proves
  nothing about the key. It does not prove the write failed, it does not prove the key expired, and it
  does not prove anyone else took it. The write may even have landed with only the acknowledgement
  lost, in which case the manager killed itself over a lease it had just successfully renewed, and
  took its agents with it.

  A failed renew is now a question rather than a verdict. The manager re-reads its own key, which
  separates "it is gone" from "I could not find out", and fails closed only on proof: the key is
  absent, or it is present and holds a different process. When the key is still its own the manager
  adopts whatever revision the broker actually has and keeps serving, saying so. When no answer is
  available at all the bound is time rather than attempts, because past one whole TTL without a renew
  that landed the key may have expired and been re-acquired, so the instance can no longer claim to
  hold it and stops on that ground, in those words.

  That window runs from the last write that actually restarted the key's TTL, and only such a write
  refills it. A re-read that finds the key present, still its own, and at the SAME revision is a real
  answer and the manager does keep serving on it, but it did not touch the key, so it cannot buy the
  holder more time. Reading a key is not refreshing it, and treating the two alike would let an
  instance whose writes are all being dropped serve on reads forever.

  Waiting is only safe if there is room to wait, so the renew budget gained slack. The TTL is
  unchanged and no stored config moves, but the holder now renews at a quarter of it rather than a
  half, and each attempt carries a deadline shorter than the period instead of the JetStream default,
  which was itself half the TTL. Under the old numbers exactly one attempt fitted inside the window
  and its own deadline consumed the remainder, so a single slow round trip was terminal by
  construction.

  Renews also no longer overlap. A renew whose reply is late runs past the next tick, since the
  re-read that follows it has a deadline of its own, and a second renew started there read the same
  cached revision and was refused over a sequence the first one had legitimately moved. That conflict
  was self-inflicted, and it reproduced on every attempt before the guard.

  Measured against a real manager process, with a relay between it and the broker holding back one
  direction for exactly one renew deadline: the request reaches the broker and takes effect, only the
  acknowledgement is delayed. On the old code the manager exited while its key was present, still its
  own, and carrying a revision newer than the one it was holding.

- 758e1e3: Pin `json-canonicalize` exactly, so a published install cannot resolve a broken tarball.

  `json-canonicalize@2.0.1` was published without the `bundles/` directory its own `package.json`
  `main` points at. A `^2.0.0` range therefore resolves, on any fresh install, to a package that
  cannot be imported: `cotal --version` crashes with `ERR_MODULE_NOT_FOUND` before printing
  anything.

  The repo never saw it. A lockfile pins 2.0.0 and CI stayed green throughout; a published package
  carries no lockfile, so npm re-resolves every range at install time and users got a version CI had
  never exercised. That gap between what CI resolves and what an install resolves is the actual
  defect this fixes.

  Both ranges are now exact, and `smoke:dep-pins` keeps them that way: it fails if either floats
  back to a range, and fails if its quarantine list stops matching any declared dependency, so a
  list that has quietly stopped applying cannot read as a list that holds.

  Stated as a limit rather than left implied: the new cell proves the range is exact, not that the
  pinned version is installable. Only installing the packed tarball against the live registry proves
  that, which is `smoke:seed-tarball:live` - and that suite sits outside `smoke:ci`, so the
  instrument that would have caught this incident exists and does not run. Wiring it into the gate
  is a separate decision about live-network tests in CI, not something this change makes quietly.

- 8572a5d: Report which bind went stale when a class-queue split is recovered, and grade the describe/invoke
  probe's forced arm on the caller-visible contract.

  `split-recovered` carried `servedBy`, the incarnation that answered, without `boundTo`, the one the
  handle thought it was addressing. A listener could therefore see that a split had been recovered but
  not which bind went stale, which is the difference between one handle to drop and a class that is
  churning. Both halves of the fact are now on the event.

  The probe's forced arm previously required the repair to land, which asserts a coin comes up heads:
  core repairs a bind refusal exactly once and lets a second refusal surface, while in a two-manager
  space roughly half of all class-queue calls split, so the re-issue goes back through the same queue
  and is split again about half the time. That second refusal is a correct and conclusive outcome, and
  grading it as a failure reddened the suite on runs where the property it exists to protect held
  completely. The arm now accepts either face: the repair landed exactly once, or it was refused again
  and stated that nothing ran.

  Accepting an absence of effects requires proving the arm could have produced one, so a positive
  control on the arming runs before any question about the outcome. The forcing writes a bind naming no
  live incarnation; the control reads it back through a fresh cache lookup, proving the entry the
  client sends from was mutated rather than a copy, and requires the first refusal to name that bind.

  Without it the ambient system supplied the signal. The probe's space splits naturally about half the
  time, so a run that forced nothing still saw a refusal, a repair, and a second refusal naming a
  different instance: every symptom of the case under test, produced by the ordinary race. Measured
  with the forcing removed, the arm passed 4 of 6 runs. With the control it is caught 6 of 6. Reading
  the first refusal's bind is what required it on the event, because once the repair re-issues, the
  error the caller ends up holding names the second refusal and not the first.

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

- 208ad1f: Add a guarded way out of an issuance gate left frozen by a crashed manager restart.

  When a manager restart is killed between deregistration and the successor's completion, the
  endpoint's issuance gate is left frozen under a registration operation whose holder no longer
  exists. Failing closed there is correct — it is what stops two incarnations serving at once — but
  until now nothing could lift it, so every subsequent restart failed the same way and the only exits
  were driving the internals by hand or discarding state.

  `cotal reconcile-gate` verifies the freeze-holder is gone, logs what it found, and then completes
  the dead operation exactly as the interrupted restart would have: revoke the credential family,
  verify-evict its holders, and reopen the gate at the unchanged coordinate with the generation
  advanced by one. It is a CLI command rather than a verb on the manager endpoint because the state
  it repairs is precisely "the manager cannot complete registration" — an endpoint-served repair
  would be unreachable exactly when it is needed.

  The affirmative check required a read half that did not exist. The only principal-scoped liveness
  was fused with the KICK inside `evictPrincipal`, so using it as a precheck would have killed a live
  holder before anything could refuse on its behalf. This adds a read-only `principalLiveness`
  delivery-admin verb (observer credential only, closed query, a reply bound to the exact principal
  asked about) reporting `live` / `gone` / `unknown` with scan completeness kept separate. Its sweep
  is the strict one the plane-liveness oracle already used — full reply validation plus the
  single-server proof — now extracted and shared by both, so a probe can never be laxer than the
  repair it authorizes.

  Every refusal names its condition (`holder-alive`, `holder-unknown`, `liveness-unestablishable`,
  `not-frozen`, `wrong-op-kind`, `no-gate`, `eviction-unverified`, `raced`). A timeout is
  unknowability rather than death, the probe is a precondition on top of the barrier's own verified
  eviction rather than a replacement for it, and there is no force flag and no path that discards
  gate state.

  Two defects in the shared `$SYS` scan surface were found while proving this and are fixed here,
  because the guarded command is only as good as the observation it stands on.

  A paginated CONNZ sweep could read a **lost later page as sweep-complete**. The first page comes
  back full with more promised, the next round is silent or answers with an empty page while its own
  total still says there is more, and the loop treated that as the end of the data. Since "complete
  sweep, principal not found" is the definition of verified-gone, a connection living on the page that
  was never delivered read as absent — so verified eviction could report gone for a principal that was
  alive. Both the read-only observation and the scan/kick/re-scan primitive had the same shape, which
  also meant the two of them were not the independent checks they looked like. A sweep now tracks
  which servers still owe it a page and fails closed when one stops delivering; a sweep that genuinely
  finishes across several pages still concludes gone, so nothing wedges.

  The delivery daemon's `$SYS` sweeps were **not bound to the account it serves**. All three
  delivery-admin executors resolved their scan account from the working directory at request time, and
  the detached daemon inherits its launcher's directory for life — so a daemon started from a tree
  that resolves a different mesh root would sweep a foreign account and answer a confident, wrong
  "gone". The root is now pinned once at start, and the account read from disk is cross-checked
  against the account the daemon's own credential authenticates as.

- 4d14037: `cotal_persona`: defining a persona no longer announces on the mesh by default

  Defining a persona used to post "persona X is now available — spawn it to bring it online" on the
  definer's first concrete channel — `#general` for most personas, since nothing ever chose the
  destination: the send passed no channel, so it fell through to whichever concrete channel happened
  to be first in the caller's list. Standing up a review panel therefore put one broadcast per seat
  into every peer's inbox, and the wording read as an instruction to strangers to launch an agent they
  knew nothing about, from a principal they had no relationship with.

  `cotal_persona` and `MeshAgent.definePersona` now take an optional `announce` channel:

  - **Omitted (the default): silent.** Nothing is published.
  - **Supplied: that channel only**, never one inferred from ordering, with post rights enforced by
    the broker as for any other message and no fallback. The channel is validated before the write, so
    an empty string, a wildcard, or a name the subject layer would rewrite is refused loudly rather
    than publishing somewhere you did not name.
  - The message is now a statement of what the sender did rather than an imperative aimed at the
    reader.
  - A persona whose announcement is refused is reported as **saved but not announced**, pointing at
    `allowPublish` — not as a failed definition, which named the wrong fix and invited a retry that
    posted the duplicate.

  No durable or deliberately-consultable read path is removed: `cotal personas list` / `show` read the
  catalog directly within a workspace, and `cotal_spawn` still fails loud on a name that does not
  exist. What is lost is unsolicited awareness of a bare name — real discovery, but incidental,
  incomplete (no prompt, model, or role) and invisible to anyone who joined later.

  `@cotal-ai/core` gains `isPublishPermissionDenied`, a public helper beside `isPermissionDenied` that
  is true only for a typed permission violation whose `operation` is `"publish"`. `isPermissionDenied`
  is deliberately operation-agnostic — it separates a denial from a missing service, where the
  operation is irrelevant — so it cannot answer "did this message get stored?". A JetStream publish is
  request/PubAck, and a denial on the reply-inbox _subscription_ rejects `js.publish()` while the
  stream may already hold the message. Callers that report delivery must ask the narrower question.

### Patch Changes

- f6b8b27: fix(core): reconcile presence/lease bucket TTLs at `cotal up`

  A presence or lease KV bucket created by a cotal that predated the bucket TTLs kept no `max_age` and never expired dead presence records or stale leases, so a crashed agent could linger in the roster / raw KV as live indefinitely (#286). `kvm.create(bucket, { ttl })` never updates an existing bucket, so repeat `cotal up` runs could not fix it either. `setupSpaceStreams` now reconciles the three TTL'd buckets' `max_age` via `STREAM.UPDATE` on every `cotal up` (idempotent: a bucket already at the TTL is skipped; the `duplicate_window` is lowered in the same update to satisfy `duplicate_window <= max_age`), and the `provisioner` credential is granted `STREAM.UPDATE` on exactly those three streams — nothing else. The reconcile reads the config back afterwards and throws unless `max_age` came back exactly as intended and `duplicate_window` does not exceed it — it does not verify the window came back as sent, and it does not prove expiry is enforced. That is a drift detector, not proof of enforcement, and the limit is worth stating: on the supported nats-server floor the update is applied in two places — the in-memory stream config, and the file store — and the server ignores the file store's error while answering `STREAM.INFO` from memory. A metadata-write fault (EACCES, ENOSPC) can therefore return OK, read back correctly, and leave the backing store without an expiry timer. This read-back cannot see that, because both fields it reads come from the config that did update — but it is not undetectable: the STREAMED snapshot's first `meta.inf` entry carries the file store's own config, so a store-side detector exists and was reproduced live. It is not wired in here: the snapshot scope this repo already models REJECTS these three buckets, so it would need a new exact scope or a widening of the reconcile credential to whole-body authority over liveness data — an unsettled authority question, not merely a cost one, though the cost is real too (it scales with bucket size, and a snapshot carries the bucket's records); a behavioural suite proves records actually age out on a healthy server, and the detector is recorded in the tracking issue. The remaining window is documented with its upstream mechanism in the tracking issue. `reconcileBucketTtl` is exported so that fail-closed behaviour can be driven directly against a broker that accepts an update without applying it.

  **Behaviour change worth stating plainly: `cotal up` against a mesh that is ALREADY RUNNING now performs a config write on it.** It has to — a bucket can only have drifted on a mesh that has been running since before the TTLs existed, and that is exactly the case that previously returned "already running" without reconciling anything, so the fix repaired only the deployments that never had the problem. The reconcile runs before the success line (a tick printed over an unreconciled mesh is the silent drift this removes), refuses loudly rather than continuing if it cannot complete, and reads first — a mesh already at the intended TTLs takes three reads and no writes, so a repeat `cotal up` stays a no-op. When it does change something it says so. Authed meshes mint an ephemeral `provisioner` credential for it, the same enumerated scope the create path already mints and discarded with the connection; open meshes need no credential and are not exempt, since the TTL'd buckets are not mode-gated — the fix rides `setupSpaceStreams`'s existing credential contract rather than introducing a new rule.

  **A limit of the read-first skip, corrected after review.** Where an unenforced bucket ends up depends on WHEN the metadata write failed, and an earlier draft of this note generalised from one reproduction. `writeStreamMeta` performs two writes — `meta.inf` then `meta.sum` — with no pair-level atomicity. A failure before the first commits leaves persisted state coherent and old, so a restart reveals it and the next reconcile repairs it. A failure BETWEEN the two leaves `meta.inf` new and `meta.sum` old; on restart the server logs `checksums do not match` and recovery skips the stream, so `STREAM.INFO` returns not-found and the reconcile cannot repair it. Both branches were reproduced live during review. So the worst case is an unavailable bucket, not merely an unexpired one — rarer than the first branch and more severe.

- d361951: Release the connection `probeConnect` never established.

  `probeConnect` is the one connect site whose normal case is a dial that fails — it exists to be
  pointed at addresses that may not answer. Against an address that BLACKHOLES (SYN unanswered)
  rather than REFUSES (RST) it returned its correct verdict on the deadline and then leaked the
  pending socket: one orphaned socket per probe, reclaimed only when the OS SYN timeout fired
  minutes later, so the process could not exit. A probe against a non-routable literal returned
  `unreachable` at 1006ms against a 1000ms contract and the process still had to be killed at 20s,
  while five probes left five socket fds behind and never gave them back.

  The teardown could not be added where it appeared to be missing. It is upstream:
  `@nats-io/transport-node`'s `NodeTransport.dial()` keeps its socket in a local until the handshake
  resolves, so `this.socket` is still undefined when the client's own connect timeout wins its race
  and the catch calls `transport.close()` — whose teardown is `this.socket?.destroy()`, a destroy of
  nothing. No caller option (`reconnect: false`, `timeout`) reaches the orphan, and a `finally` here
  would close a connection we never got.

  So the address is now reached on a socket we own before it is handed to `connect()`, and that
  socket is destroyed on every exit path. The gate asks only whether TCP completes, never whether
  NATS is speaking there, so a TLS-first listener still passes it and goes on to a real connect, and
  `connect()` receives the remainder of the budget its own timeout always covered. No verdict
  changes: anything past the gate had to complete a handshake for `connect()` to have gotten
  anywhere either, and both paths now share one failure classifier, so a locally provable credential
  death stays `stale-auth` instead of being downgraded to `unreachable` by a dark address.

  Operators see no behaviour change from the `cotal` binary, which force-exits at the end of a
  command and so escaped the leak. What was affected is anything embedding `probeConnect` as a
  library — including this repo's own suites, one of which had to route around the path entirely to
  stop hanging as a gate step.

## 0.17.0

### Minor Changes

- 975cad1: Give each space an artifact object store, with a real size limit.

  The `artifact` message part references bytes that live outside the message; this is where they live.
  Every space now gets a JetStream Object Store alongside its other streams, created by the same setup
  that creates them and removed by the same teardown.

  It carries an explicit 4 GiB cap, which is the point rather than a detail. A fresh object store ships
  unlimited, and a space's account is provisioned with unlimited disk, so "the account limit bounds it"
  would have bounded nothing — artifacts could grow until the disk did, starving the chat and delivery
  streams sharing it. Reaching the cap refuses the write instead of evicting older objects, so a
  reference published yesterday cannot quietly stop resolving.

  A space resource has to be listed in five separate places — created, deleted, granted, enumerated for
  backup, and recreated on restore — and being in four of them is the failure that reads as correct.
  Excluding the store from backups does not mean restore skips it: restore rebuilds every excluded
  resource and then asserts each one exists, so a store left out would fail a restore rather than
  quietly come back missing. The store is excluded under its own class rather than borrowed from an
  existing one, because artifact bytes are neither transient, derived, nor a lease, and calling them
  derived would suggest something could recompute them.

  Two smokes join the gate. One proves the store against a real broker by enumerating what the broker
  actually holds — created, matching the inventory exactly, carrying its cap, and gone after teardown —
  because create and delete are claims about a broker and cannot be checked any other way. The second
  was already in the repository, asserting the stream inventory, and no script had ever run it; it is
  now registered and gated, and it fails correctly on this change.

- c76a49d: Add the `artifact` message part: a reference to bytes too large to send.

  Every Cotal message rides one NATS message under the broker's maximum payload, so moving a file
  between agents has meant pasting bytes into chat until it breaks, or sharing a filesystem path that
  stops working the moment two agents are not on the same machine. SPEC §5 reserved the answer; this
  defines it. A message can now carry `{ kind: "artifact", name, mediaType, digest, size }` — the
  content address of the bytes, and nothing about where they live, so the store behind it can change
  without any message changing shape. This is the contract only: the transport that serves the bytes
  lands separately.

  The digest is the one field that is not taken on trust. `name`, `mediaType`, and `size` are
  whatever the sender wrote, and a receiver that sizes a buffer from `size` or dispatches on
  `mediaType` has believed a stranger; `verifyRawBytes` checks fetched bytes against the digest before
  they reach a caller, which is what catches a store handing back a truncated object — otherwise
  indistinguishable from a small one.

  `artifact` is a bare core kind rather than a namespaced extension, because reverse-DNS kinds are for
  wrapping vocabularies Cotal does not own, and this is Cotal's own reserved primitive. That
  distinction has teeth: a core kind the message validator does not know is not a schema detail. The
  validator gates the durable delivery frame, so an unrecognized core part means the backstop drops
  the whole message, silently, and the loss shows up nowhere near the part that caused it. The
  `artifact` guard is enforced there, and it checks the digest's form rather than only its type — a
  malformed digest is not a reference to anything, and admitting one would turn a bad message into a
  "missing artifact" that blames the store.

  Message rendering moves to a single `partsToText` in core. The same one-line expression had been
  copied into the connector inbox, `cotal join`, and the mesh view, and each copy fell back to
  stringifying a part's `data` field — which an artifact part does not have, so all three would have
  rendered it as the literal word "undefined". One renderer means a new core part kind is legible
  everywhere at once, or nowhere, never in two surfaces out of three.

- fd361fe: Serve the broker over TLS: the transport foundation, with the omission cases made unrepresentable.

  `serverConfig` and the new `openServerConfig` take a REQUIRED `transport` discriminated union
  (`plaintext` | `tls-required { certFile, keyFile }`) instead of an optional TLS field, and
  `standaloneConnectOpts` now requires an explicit `tls` boolean with no default. Both are breaking,
  and both are deliberate: an optional transport is omitted by default, and the omitted case is the
  dangerous one. A client with no TLS requirement still connects to a TLS broker — it upgrades the
  same socket after reading the server's unauthenticated `INFO` — so nothing looks wrong until an
  on-path attacker forges an `INFO` without `tls_required` and collects the credentials that a NATS
  client sends in its `CONNECT` line.

  Also in this change:

  - `cotal up`'s open (no-auth) mode now renders a config instead of launching from bare CLI flags, so
    no path reaches a listener without naming its transport. Previously a cert/key pair given to an
    open-mode `up` would have been accepted while the broker came up in cleartext.
  - `validateTlsMaterial` checks readability, private-key mode, pair match, validity window and
    dial-host SAN before the broker starts, because `nats-server` does not: it reports an expired
    certificate valid, starts, and serves it, and only the client fails.
  - `probeServedCert` / `assertServedCertMatches` complete a real STARTTLS upgrade and read back the
    leaf actually being served, so a rotation is proved rather than assumed. Renewing files on disk
    does not reload `nats-server`.
  - A durable broker launch policy records the transport so a TLS decision survives `cotal down`, and
    refuses rather than degrading when it cannot be honoured.
  - `MeshEntry.tlsRequired` carries TLS-required client intent (never cert paths) through to
    `Connection` and `endpointAuth`, so a CLI-resolved connection inherits the recorded decision.

  `allow_non_tls` is never emitted: it is mixed mode, and a client that declines the upgrade is served
  in cleartext. `handshake_first` and `verify`/`verify_and_map` are likewise never emitted — mTLS is a
  deliberate non-goal, since identity here is JWT/NKey plus the auth callout.

  ## What this guarantees, and what it does not

  **The guarantee.** `cotal up --tls-cert <cert> --tls-key <key>` either serves TLS or refuses to
  start. There is no third outcome. The transport is decided once, above every branch in `up`, so the
  manifest (`-f`), `--detach`, refresh and restore routes cannot reach a listener without naming it;
  each route re-checks the certificate against the host clients will actually dial. A running broker
  cannot change its transport, so passing the flags to an already-running mesh is refused rather than
  answered with a success line. The decision is recorded, so a later bare `cotal up` after a
  `cotal down` keeps serving TLS instead of silently reverting to cleartext.

  **A direct `CotalEndpoint` construction still defaults to plaintext.** `EndpointOptions.tls` remains
  optional and absent still means "no TLS required". If you build an endpoint yourself rather than
  going through `cotal up` or a resolved mesh record, you must pass `tls: true`; nothing will tell you
  otherwise, and the connection will succeed either way against a TLS broker because a NATS client
  upgrades the same socket once it reads the server's `INFO`. Making that field required is a tracked
  follow-up. It is called out here because "Cotal supports TLS" is not something you should be able to
  believe while your own client is connecting without requiring it.

  **Client-side strictness is NOT complete, and the honest scope is wider than a short list.** The
  broker refuses cleartext, so none of these connects in the clear against a healthy TLS broker — a
  NATS client upgrades the same socket once it reads `tls_required`. What they lack is their own
  requirement, which is the fence against a stripped or forged `INFO`, and that is the whole reason
  this feature exists.

  Two distinct cases, and the second is worse:

  _Never had a TLS path / passes `tls: false` explicitly._ `waitForDeliveryLease`
  (`packages/core/src/lease.ts`) builds its own `connect` options rather than going through
  `standaloneConnectOpts`. The user-auth service and the membership feed connect the same way.
  The **enumerated** `standaloneConnectOpts({ … tls: false })` sites at this tip (twelve, not a
  prose list) are:

  | File                                       | Lines              | Role                                                                                                                                                              |
  | ------------------------------------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `packages/core/src/channels.ts`            | 166, 192, 217, 238 | channel-registry helpers                                                                                                                                          |
  | `packages/core/src/streams.ts`             | 322, 369, 398, 439 | stream/history helpers                                                                                                                                            |
  | `implementations/cli/src/commands/up.ts`   | 1155, 1234         | `provePreparedRestoreListener` / `proveOrdinaryResumeListener` authenticated JetStream proof (restore + ordinary-resume adopt only — not bare `up` / bare `down`) |
  | `implementations/cli/src/commands/down.ts` | 651, 691           | `assertControlPlaneQuiesced` / `readPresenceWithoutConsumer` — **only** on `down --preserve-state`, not bare `cotal down`                                         |

  Bare `cotal down` does **not** hit those two `down.ts` sites: it stops via pidfiles
  (`stopLocalProcess`) and never opens a broker wire. Live-checked twice: `up --detach --open
--tls-cert/--tls-key` then bare `down` (with `NODE_EXTRA_CA_CERTS` stripped on the down step) stops
  manager, delivery, and nats-server and leaves the port `ECONNREFUSED`. There is no silently-skipped
  safety gate on ordinary teardown.

  `down --preserve-state` is the only path that calls `assertControlPlaneQuiesced` (via
  `isReachable(mesh.server)` at `down.ts:585`, then the `tls: false` connects at :651/:691). Bare
  `isReachable(server)` is a plaintext INFO probe (`tcpInfoProbe`): on this branch's STARTTLS TLS it
  still returns **true** (INFO precedes the upgrade), so the quiescence gate is **entered**, not
  skipped, when the client trusts the CA. **Narrow residual (do not fix in this branch):**
  `down --preserve-state` **and** a CA the client does not trust — then a stricter `{tls:true}` probe
  would fail, the INFO probe still says up, and the subsequent authenticated connect without a trusted
  CA fails or the cut proceeds without a completed wire-truth lease proof depending on the failure
  mode. Same family as the private-CA diagnosis gap (S7); incomplete client fence, not an ordinary-path
  break. Flagless sites mostly **work** via auto-upgrade and are **unfenced** (no own requirement
  against a forged INFO), not "broken teardown."

  _Resolves the decision and then drops it (partially closed)._ `cotal web` now passes
  `tls: conn.tls` into its endpoint. `cotal status` carries `target.tlsRequired` on the Selected Mesh
  preflight, the open/auth live snapshot, the user-mode connection probe and user live snapshot, and
  the Recorded Meshes liveness check — a mesh recorded `tlsRequired: true` is not greened by a bare
  TCP/INFO probe against a plaintext substitute. What still drops the decision: the mesh manager
  (`startManagerDetached`'s options type has no `tls` field, so `ensureControlPlane` forwards `--tls`
  to the delivery daemon and then launches the manager without it), plus the never-had-a-path sites
  above.

  Client-side strictness landed for: `cotal up` (every route to a listener), the recorded mesh record
  (`MeshEntry.tlsRequired`), CLI-resolved connections that go through `resolveMeshTarget` /
  `endpointAuth`, `cotal status`, `cotal web`, and the delivery daemon's three dials. It has not
  landed for the manager process, the user-auth service, the membership feed, `waitForDeliveryLease`,
  or the twelve helper sites tabulated above. That table is the residual enumeration; do not collapse
  it back to prose.

  The delivery daemon is strict on all three of its dials, including the every-two-seconds reachability
  poll that re-presents its standing credential for the life of the process.

  **Also not included:** the `cotals://` handout from `up`; a rotation command; and `tls://` as a
  _server_ scheme enforcing anything (it is cosmetic at the client: nats.js connects plaintext to
  `tls://host` with empty options, and only the explicit `tls` option refuses). **Changing transport
  on a live broker is restart-only by construction:** passing `--tls-cert/--tls-key` (or dropping
  them) against an already-running mesh is refused — `cotal down`, then `cotal up` with the desired
  flags. A reload of `nats-server` is not offered, because it would leave established plaintext
  sessions alive.

  Operators using a private CA need `NODE_EXTRA_CA_CERTS`, because `EndpointOptions.tls` is a boolean
  and cannot carry a CA file. The private-key permission check is POSIX-only.

  **S10 (fixed in this change):** a `tlsRequired` registry entry used to be **pruned** when a
  `connectOrExit` / `preflightOrExit` path ran without a trusted CA. `preflightTarget` probes with
  `{tls:true}`; certificate verification failure was classified as `unreachable` (prune:true), so
  `cotal send dm …` (and any other preflighted command) deleted a healthy mesh record on a recoverable
  trust error — durable state destroyed because the operator forgot `NODE_EXTRA_CA_CERTS`. Fix: when
  the recorded target requires TLS and the TLS probe fails as unreachable, confirm plaintext INFO
  still advertises `tls_required: true` (with a second, longer read before condemning); if it does,
  classify as `tls-trust` with **prune:false**. That proves a TLS-required NATS listener is present —
  INFO is unauthenticated and is not mesh identity — so the record is conservatively kept and the
  operator is told to fix the trust store (`NODE_EXTRA_CA_CERTS`). A plaintext substitute on the same
  port does not advertise `tls_required` and still follows the normal unreachable/prune path.
  Live-checked both ways.

  **Named follow-ups (not fixed here):**

  - Defence-in-depth only: pass `mesh.tlsRequired ? {tls:true}:{}` at `down.ts:418`/`:585` and thread
    transport into `:651`/`:691` (measurement showed bare INFO already enters the preserve-state
    quiescence gate when the CA is trusted).
  - Bare `cotal down` pidfile-trust: hiding manager/delivery pidfiles while those processes still run
    lets bare down stop the broker and report success (pre-existing; filed separately).

- 2768f5b: Contract schema registration is bounded structurally, and an unrecognised keyword is now refused.

  **This refuses more than before, and it can reject a contract that registered successfully in an
  earlier version.** `compileContract` is exported from `@cotal-ai/core` in the released package, so
  this is a break against schemas already in use, not an internal tightening. The 2020-12 execution
  profile (SPEC §13.7/§13.8) now validates a schema document
  against an explicit admitted vocabulary and raises `contract-invalid` for any keyword outside it.
  JSON Schema says an unknown keyword is ignored as an annotation; this profile refuses it, because a
  profile that enforces bounds cannot soundly bound what it does not recognise — counting only known
  keywords silently skipped `dependencies`, whose legacy schema form holds subschemas the walk never
  reached. The
  admitted set covers the full 2020-12 assertion, applicator and annotation vocabulary, so
  documentation keywords (`title`, `description`, `default`, `examples`, `deprecated`, `readOnly`,
  `writeOnly`, `$comment`) and the `$`-identifiers are all accepted; a vendor extension or a keyword
  newer than this release is not, and needs a line added to the profile. If you register contract
  schemas, check them against the admitted list before upgrading.

  Everything else in this change admits more, not less. The `maxSchemaNodes` and `maxClosureNodes`
  ceilings are removed: neither candidate basis for the constant survived measurement, since compile
  cost varies by an order of magnitude across schema shapes at one node count, and the compiler crash the bound was
  meant to sit below is not a stable edge (the same document threw on a cold compile and succeeded on
  the immediate warm retry in the same process). Registration remains bounded by document and closure
  bytes, structural depth, reference-chain depth, pattern complexity, the admitted vocabulary, and the
  compile-error catch that normalises any codegen failure to `contract-invalid`.

  The §13.8 compile and validate time budgets are reported rather than enforced. No instrument on the
  supported Node floor measures the intended quantity: elapsed time counts the whole machine, and
  `process.cpuUsage()` sums every thread in the process, so background JIT threads and sibling Workers
  are attributed to the compile being measured. Enforcing them refused valid arguments on the request
  path and refused a manager's own service contract at startup.

- 019afc3: The manager control surface gains three capabilities on the v0.4 endpoint rails: spawn as an action, multi-manager instance addressing, and attach as a mesh session.

  Spawn and launch are now actions (SPEC 13.6). Asking the manager for an agent no longer blocks the caller while the process comes up: the manager accepts a spawn goal and returns the allocated identity at once (`{name, owner, actor, uid, goalId, fingerprint, executor{lifecycleUid, epoch}}`), then progress events follow the launch to a terminal outcome. Presence within the readiness window settles the goal `succeeded`, an early exit `failed`, and the window elapsing with neither is `uncertain` (a bounded, durable outcome a later `ps` settles against the live roster, never a silent hang). A persona-derived name collision auto-numbers; a hard-pinned `--name` colliding with a live agent refuses at accept, before anything is minted. The `--detach` CLI spawn, the manifest `-f` launch, and the connector's `cotal_spawn` submit and follow to the terminal, so their behavior is unchanged. The goal terminal is fenced to the executing manager's own gate epoch (the terminal lands on an epoch-scoped result subject), so a superseded incarnation's terminal is invisible to current readers; a durable reconcile index lets a restarted manager settle any goal a predecessor accepted but never terminalized. The goal-fact writer is a dedicated, family-staged, renewed credential disjoint from the serve credential.

  One space can now run more than one manager. Each manager persists a stable logical instance id across restarts and advances its process epoch when it comes back, so peers address a specific manager regardless of which process currently serves it; a restart re-registers the same instance and evicts its predecessor's serve family through a scoped, one-registration eviction credential. `cotal spawn --on <instance>` pins one instance by its exact id, an untargeted spawn rides class anycast (the acceptance records which instance took it), and `cotal ps` / `status` become a class scatter that merges every registered instance's rows with per-instance attribution and labels a non-answering instance unreachable, never omitting it. The manager lease is demoted from a per-space singleton to per-instance liveness (loss stops only that instance's serving, never the space), reconcile touches only rows the instance owns, and the retirement rail authorizes on the registration gate rather than a name-derived holder, so a deposed predecessor cannot retire a target.

  `cotal attach` no longer returns a `127.0.0.1` websocket URL. It creates a one-use, holder-bound session over the mesh: the reply carries a signed session grant (no URL, never logged), redeemed once, after which terminal bytes stream on session subjects scoped to the two parties, with backpressure surfaced as an explicit drop notice. A late attach still repaints the full screen from a replayed terminal snapshot, and close, expiry, target despawn, and manager restart are distinct, surfaced end states. The browser console is now a real mesh session client over a served bundle (the broker gains a localhost-default websocket listener), holding only a per-session, rails-only credential that expires with the session. The manager's session writer is a scoped, family-staged, renewed credential over a dedicated sessions store.

- 3539f20: `freezeExpectedSet` and `epScatterService` no longer take a KV handle.

  The freeze enumerates via `STREAM.INFO` + `subjects_filter` and reads slots via leader-served
  `STREAM.MSG.GET` — both through the JetStream manager. The KV argument was unused after the
  enumeration conversion; callers that only opened a records bucket to pass it in can drop that open.

- f85ffbf: The manager now registers itself as an ordinary v0.4 `service` endpoint (`manager`) on every static auth mesh and dual-serves its FULL typed command surface on the endpoint rails beside the existing control tiers — nothing removed yet. The served commands mirror every control op through the same handler cores: `status`, `ps`, `inspect` (per-agent read), `models`, `spawn` (the full 16-field launch surface), targeted owner-mode `despawn`/`attach`, the baseline self-mode `stop`, `define-persona`, `purge`, `launch`, the resume/preservation family, and the reserved `describe`. `ps`/`inspect`/`spawn` replies now also carry each agent's `lifecycleUid` (the coordinate a targeted request pins). Core gains the production endpoint-serve credential subsystem over the durable auth store: the §13.1 endpoint issuance gate and serve ledger (`epgate…`/`epcred…`), the registration barrier with fail-closed eviction, and the serve-mint release fence — plus a key-pinned one-shot `endpoint-serve-executor` credential profile scoped to exactly one endpoint instance's gate, serve-ledger family, and registration record keys. The manager drives its registration and every serve-credential mint and renewal through that scoped executor connection (never its standing supervisor connection), applies one shared lifecycle-membership + maintenance admission gate on both control doors (the legacy `ctl` tiers and the new endpoint rails), and renews its bounded serve credential on the standing renewal pass. Registration also publishes the manager's §13.7 contract artifacts — every command's schema root, its closure manifest, and the cluster document — to the per-space content-addressed contract store (created create-or-verify at manager start alongside the authority stores), and every agent credential's baseline now carries the store's read grant, so any caller can fetch, verify, and recompile the registered schema digests without out-of-band contract sharing.

  The control CONSUMERS now ride those rails (static-auth meshes): every CLI manager call (`spawn --detach`, `ps`, `stop`, `attach`, `models`, `down`/`up`'s resume and preservation phases) and every connector supervision tool (`cotal_spawn`/`cotal_despawn`/`cotal_persona`, self-stop, history purge) goes through the generic invoke path - describe, fetch the registered schemas from the contract store, recompile digest-verified validators, invoke - instead of hand-importing the manager's contracts; invoke currency is describe-bound (the answering incarnation's broker-authenticated identity), so a superseded or split-brain manager refuses instead of answering stale. New `cotal describe <endpoint>` and `cotal invoke <endpoint> <command>` expose the same generic surface to operators. Operator reach is now minted, not door-refined: `control-caller-privileged`/`control-caller-admin`/`deployer` instrument credentials carry tier-matched endpoint capability rows (the admin tier's cross-agent `despawn`/`attach` ride the operator-only `any` authorization mode, declared in the manager's revision-3 cluster document), the spawn capability additionally mints `define-persona` + `inspect`, and an `admin`-capability credential mirrors the full admin instrument set. Open meshes and user-mode bearers kept the legacy `ctl` path until the final slice below.

  User-mode meshes join the migration end to end: the manager registers its v0.4 service on per-user meshes too (the registration/serve machinery is operator infrastructure riding the space's static trust material), the CLI's bearer path derives its caller triple from the bearer's ledger lifecycle claim, the connector's endpoint identity is its triple in every auth mode (no ctl branch left in the connector), and `spawn -f`'s deploy probe drives `ps`/`launch` over the generic invoke path for both the static admin credential and the user-mode deployer view. Serve-side hardening: every `manager.admin`-class command (purge, launch, and the resume/preservation family) re-checks operator reach at serve time against the caller's CURRENT ledger scope on user meshes, so a revoked `admin` scope demotes the next call instead of riding out the bearer's remaining row lifetime.

  The migration is now complete: the manager's legacy `ctl` control rail is deleted. Core drops the `manager`/`self`/`admin` control tiers, the `ControlTier` type, and `controlSubject`; the server-side `ctl.delivery`/`ctl.delivery-admin`/`ctl.auth-admin` rails (the delivery daemon's and auth service's own carve-outs) are unchanged. Every credential profile is endpoint-only: agent baselines lose the `ctl.self` publish and control-reply subscribe rows, the supervisor serves no control tier, and the operator instruments carry endpoint capability rows only, so the old manager control subjects are unreachable end to end (publish rows, serve subscriptions, and handlers are all gone). The manager registers its `service` endpoint on EVERY mesh: auth meshes ride the scoped endpoint-serve executor; open meshes run the same gate/registration/serve-grant ceremony over bare one-shot connections (no credential is ever minted; the broker enforces nothing on an open mesh) and create-or-verify the authority stores at boot, so a raw broker no longer dies at the first gate write. The CLI's control layer replaces `ControlTier` with `ControlReach` (`owner`/`any`): the target's authorization mode derives from the resolved target owner (an own-domain target rides owner mode; a cross-owner target rides any mode, which the broker admits only for admin-instrument holders), open meshes ride a bare caller triple, and a raw `--creds` control caller without an endpoint caller identity refuses loud instead of falling back. `ps`/`inspect` rows pin `role` as optional (a manifest-launched agent declares none, and the reply schema previously failed the responder's own output).

- 9e13648: Static meshes now run the full §13.1 lifecycle for manager-spawned agents. Every static spawn reserves a never-reused lifecycle uid and activates a durable, principal-keyed registry head through the same shared activation saga user mode runs; a durable slot row maps the agent name to its incarnation (name reuse is serialized by the slot + the manager's hold, never by trust in the name). Despawn drives the full retirement barrier: the incarnation's ledgered credentials are revoked, its footprint is torn down inside the barrier, and the name frees only at the terminal. Manager-spawned static agent credentials are now bounded (24h TTL) and ledgered; the manager renews live agents' credentials ahead of expiry (a copied credential cannot renew and is refused at the manager's control surface once its lifecycle retires — the new live-membership gate authorizes control by the authenticated incarnation principal, never by name or credential tier alone). Crashed spawns and manager restarts reconcile from the durable registry, so no active orphan survives. `cotal up` now seeds the two authority stores on every auth mesh, and provisioning gains a key-pinned one-shot `lifecycle-executor` credential profile scoped to a single incarnation's registry keys. Unit A of the same slice makes agent secret files lifecycle-owned (`<name>.<uid>.creds`) with roster-aware name allocation, closing the despawn/respawn teardown race.
- 185e721: Renew the `$SYS` credentials without tearing the space down.

  `membership-observer.creds` and `connection-evictor.creds` carry a 30-day expiry and are signed by
  the system-account seed, which is never persisted, so nothing re-signs them in place. The only
  repair the tooling named was "`cotal down` then a fresh `cotal up`", and that did nothing: `up`
  mints the pair only on the branch that _creates_ the trust record, so re-upping a provisioned space
  reused the same expired files and reported success. A long-running mesh therefore lost its
  membership feed and live connection eviction every 30 days with no supported way back.

  `cotal up --rotate-sys` is that way back. It issues a new system account under the same broker
  operator, mints both `$SYS` creds against it, and renders the broker config from the rotated record,
  so the broker it starts is the one that trusts them. The data account, the account signing key,
  every agent credential minted from it and the JetStream store are untouched; what dies is the
  retired system account, on every broker that loads the rotated config. It is refused wherever the
  on-disk material and the broker could end up on different generations: a running mesh; an open mesh,
  whether that comes from `--open` or from `broker.auth: false` in a manifest; `--restore`; an
  unfinished restore or resume attempt on the root, including one a bare `cotal up` would recover,
  since those paths can adopt a live listener and return without booting a broker; and a root hosting
  more than one space, because the system account lives in the shared broker record and the rotation is
  therefore broker-wide. `rotateSystemCreds` is exported from `@cotal-ai/workspace` and carries the
  multi-tenant guard itself rather than at the CLI flag. It is deliberately a workstation operation and
  takes no `SecretStore`: the `$SYS` pair has no store seam to be written through, and because a
  `SecretStore` cannot be enumerated, accepting one would mean a broker-wide guard that reads a local
  filesystem while enforcing nothing for the tenants actually at risk.

  A rotation requires every broker for the root to be stopped, and three checks now say so: this root's
  recorded mesh at the requested address, anything unidentified answering there (which refuses instead
  of relocating to a free port), and the root's own ownership records: a live or unreadable `nats.pid`,
  or any recorded mesh for this root still reachable. Without them a lost registry row, or a
  `nats-server` started by hand against this root's `server.conf`, was enough to bypass the running-mesh
  refusal: `up` found the port busy, picked a free one, rotated, and left the old broker serving the
  retired config while a second one ran against the same JetStream store. These are Cotal's ownership
  records rather than a scan of the process table, and the docs say so: a hand-started broker on a
  different port writes none of them and is the named residual.

  Two consequences the tooling now states rather than leaving to be discovered. The retirement is
  config-load-bound, so a stale broker still running the previous config keeps honouring the old creds
  until it is stopped. And a full backup binds to the trust chain it was taken against, which includes
  the operator JWT and the system account, so every full artifact taken before a rotation refuses to
  restore afterwards: the rotation says so as it happens, and `cotal up --restore` names the drift when
  the data account still matches. The commit is a trust-record write plus two credential writes, so an
  interrupted rotation leaves the record ahead of the creds; that split is detected rather than
  silent. One shared check compares each `$SYS` cred's issuer against the persisted record, and it
  runs on every auth-mesh boot as well as in `cotal doctor auth`, so the state cannot pass unremarked
  by a mesh that simply never runs the doctor. The boot REFUSES rather than warning: a warning becomes an unread log line
  under `--detach`'s success output, and live connection eviction rides the same credential pair, so
  booting would silently downgrade revocation to deny-new for the life of the mesh. The delivery daemon, which never
  loads the signer and so cannot read the record, compares the two creds against each other instead.

  The recovery is covered end-to-end as well as in unit form: a suite drives the packaged binary
  against a real broker, a real delivery daemon and a real manager, on a root whose `$SYS` pair is
  already past its horizon. It asserts the reported symptom (the daemon's membership feed does not
  start, and says which credential and which repair), that `down` + a plain `up` leaves both files
  byte-identical and the doctor red, and that `down` + `up --rotate-sys` clears it in the daemon that
  reported it. The survival claim is checked rather than asserted: an agent credential minted before
  the rotation still connects afterwards, the CHAT stream returns at the same sequence and count, and
  registry state written before the rotation reads back through the CLI after it.

  Diagnosis now names the cause instead of the symptom. An expired observer cred used to surface as a
  bare "Authorization Violation" in the delivery log and, one layer up, as a `membership-rw` adoption
  refused with "membership feed is not running", neither of which mentions a credential. The daemon
  checks the observer's own expiry before connecting and reports it, carries that reason into the
  adoption reply, and the manager warns on every renewal pass from the 75% point onward rather than
  letting the mesh discover the expiry at the horizon. `cotal doctor auth`, `evictPrincipal`,
  `planeConnLiveness` and the two mint errors now print the repair that works. Where the feed is down
  because its bundle is incomplete rather than expired, the daemon now names the missing files and
  distinguishes the two cases: a missing `$SYS` observer is re-minted by a rotation, while a space
  predating broker-sourced membership is missing the rw cred and the account id as well, which a
  rotation does not write, so it is told the truth rather than sent through a stop/start that cannot
  help it.

### Patch Changes

- 141c4dd: Read channel history through the delivery daemon instead of a consumer you create yourself.

  Reading scrollback used to require the reader to hold consumer-create on the chat stream. That is a
  lot of authority for a read-only surface: it is the one grant shape the protocol's mediated-reads
  rule says an untrusted holder should not have, since it addresses the stream directly rather than the
  messages you are allowed to see. A read-only dashboard or UI paid for a page of history with it.

  `readHistory` moves that read behind the delivery daemon, which already holds the trusted reader and
  the membership authority. The caller asks for a channel and gets its recent messages back; the daemon
  is the one holding the consumer. The caller cannot claim to be someone else — the daemon takes the
  principal from the authenticated request itself and ignores any identity in the payload.

  The reason this is more than a reshuffle is when authorization is checked. A consumer decides what
  you may read at the moment it is created and then keeps serving you, so revoking someone's access
  mid-scroll does not stop the pages already flowing. The daemon re-reads the caller's permissions from
  the durable registry on every single call, so a revocation stops the very next read.

  A page is the newest N messages, with a flag saying whether older history remains behind it, because
  "there is more above this" and "this is the beginning of the conversation" are different answers and
  a UI that cannot tell them apart will render the first as the second. Asking for a channel you may
  not read fails loudly, and so does a read that could not complete; neither comes back as an empty
  page, which would look exactly like a channel nobody has posted to.

  This is additive. Nothing is removed and no existing caller changes: reading history the previous way
  still works, and moving to the mediated path is a separate migration. Chat channels only.

  Authorization is the live registry row intersected with the mint-time ceiling. Revoking access
  (narrowing the live row) stops the very next page. Widening the registry without re-minting the
  caller's credential does not grant history the broker would still deny — the ceiling only rises
  when the credential does.

## 0.16.0

### Minor Changes

- 498055c: Stop paying one network round trip per record, and return the recent messages history claimed to return.

  Several read paths issued one sequential round trip per record, which is invisible against a loopback
  broker and ruinous on any ordinary cross-continent link. Measured against a mesh at 534ms RTT with
  healthy uplinks at both ends, reading the membership feed took 30 to 34 seconds for 89 entries; it
  now takes under a second for 93.

  - `liveKvEntries` is the one sanctioned full-bucket KV read: a single pass whose request count is
    independent of record count, which collapses by greatest revision with tombstones so a deleted key
    cannot resurrect, and which binds its own consumer so that an empty result is PROVEN by the
    bind-time pending count rather than inferred from silence. A pass that is cut short raises rather
    than returning what arrived. That distinction is load-bearing on the ACL path: read this way, a
    dropped link mid-scan would otherwise report a provisioned principal as having no ACL row, and a
    durable join would be refused as "not provisioned" instead of as "could not read". The membership
    feed, the members and channel registries, and the ACL alias enumeration all read through it. No
    change to broker authority: the same ordered push consumer over the same subject.
  - `channelHistory` and `dmHistory` returned the OLDEST messages on any channel holding more than the
    requested limit, while being documented as recent and rendered everywhere as the latest. They now
    return the newest, read through a bounded window rather than by draining the backlog.
  - `cotal status` started the Claude CLI twice for data one listing contains.

  Two optimisations were attempted and REVERTED during review, and are not part of this change: the
  dashboard's activity feed still fetches a full page per channel (the cheaper version dropped
  genuinely-newer messages, because saturation counts messages rather than recency), and control
  commands still open a probe connection before the real one (skipping it flattened typed auth
  failures and lost the probe's deadline).

  This is the read-path half of the work. The registry-safety half — a failed network probe must not
  delete a mesh record — is a separate change on top of the `origin`/`pruneMesh` model from
  `cotal meshes add`.

## 0.15.0

### Minor Changes

- f89560a: New Codex connector (`--agent codex`): an OpenAI Codex session as a full lateral mesh peer, in Codex's own TUI. A host-mode peer drives a `codex app-server` thread over JSON-RPC: inbound batches wake a real turn, and directed messages steer INTO a live turn mid-flight.

  `cotal spawn --agent codex` opens Codex's own TUI. The app-server runs as a loopback websocket listener guarded by a per-incarnation capability token (0600, inside the agent's private home), and the TUI attaches to the very thread the mesh drives, so mesh turns render as they happen and anything you type is a real user turn on that same thread. With no terminal (piped output, CI, a smoke) the host stays headless with an activity feed instead; `COTAL_CODEX_TUI=1|0` picks the mode explicitly when the tty check would guess wrong. Once Codex owns the terminal the host's own log moves to `host.log` in the agent's private home, and the handoff line names that path so a later failure is findable.

  The shared `cotal_*` tools are served by the host process itself over a bearer-authenticated loopback MCP endpoint, with the token passed to codex by env var name so it never reaches the process table. Because the app-server is the MCP client, the same tools work on a mesh-driven turn and on one typed into the TUI; the connector's own tools are pre-approved so an unattended agent never stalls on an approval prompt nobody is watching, and `mcp_servers.cotal.*` is reserved and refused rather than silently overridden.

  Autonomy defaults suit an agent woken by peer messages when nobody is watching: `approval_policy=never` (never ask before running a command, not refuse), `sandbox_mode=workspace-write`, and `sandbox_workspace_write={network_access=true}`. Network is on because Codex's own workspace-write default has it off, which breaks installing a dependency or pushing a branch with an error that reads like the task is impossible rather than the sandbox refusing; filesystem containment is kept, because a peer's message is a remote input that can make the agent run commands. The network default is applied only where the sandbox is actually `workspace-write`, so tightening the mode does not leave a network grant in the launch. All three are overridable per spawn with `--opt` (including `sandbox_mode=danger-full-access` for no sandbox at all), while an interactive `approval_policy` is refused loud rather than auto-answered on the operator's behalf.

  The guide states the sandbox's guarantee literally: it blocks out-of-workspace local filesystem writes, and does not block reads, exfiltration, or networked side effects. With the network on, a peer-driven turn can read broadly and send what it reads, reach loopback and link-local services, and act through any credential it can read, including irreversibly, via a force-push or an API delete. Containing filesystem writes is not the same as containing damage, and the docs say so rather than implying the residual is disclosure-only. The offline, tighter-mode, and separate-OS-user mitigations are named in both the autonomy section and Limits.

  At-least-once delivery with exact-id acks on turn completion: a failed turn retries with backoff, an interrupt redelivers, and an app-server crash restarts the child in place on the same mesh lifecycle and re-drives the un-acked batch (a crash loop is fatal, never an endless respawn). Presence from the event stream, an opt-in transcript mirror, model catalog + reasoning-effort variants (`cotal models --agent codex`, `--variant`), `--opt` passthrough to codex `-c` config overrides, and a private per-agent `CODEX_HOME` (operator config/hooks/MCP servers never load; auth.json symlinked; trust writes never touch the operator's config). Unwired options fail loud: `--resume` (a resumed codex thread comes up without its configured MCP servers, so the agent would be mute on the mesh) and tool-sharing.

  Also fixes the seed reconciler, which treated a generation match alone as up-to-date: a built-in connector added at an unchanged generation would never seed on an already-installed workstation (`--agent codex` reporting no connector installed). Both fast paths now also require every `SEED_BUILTINS` entry to be present in the ever-seeded set.

  A connector can now declare `launchHint`, the one line a foreground `cotal spawn` prints about what to expect next. That text used to be hard-coded to Claude Code's first-run gate for every agent type, telling operators of other harnesses to press Enter at a prompt that never appears.

  The web dashboard gains Codex branding (the OpenAI mark, from Simple Icons), so a codex agent renders with an icon and a label instead of a blank badge. That map was hand-maintained with nothing tying it to the connector set, so it is now covered by a test: every official connector must have a complete entry, and a new connector cannot ship icon-less with a green suite again.

## 0.14.11

## 0.14.10

## 0.14.9

## 0.14.8

### Patch Changes

- 84f6200: Per-agent `prompt:` in the mesh manifest — a kickoff message auto-submitted once the session is up, the declarative form of `cotal spawn --prompt`. Submitted on first boot and on stale-restart (hash-covered, so changing it marks a running agent stale); a reclaim of a still-live session does not re-submit. Imperative `--prompt` alongside a manifest launch is still rejected (one source). `topology view` marks agents that carry one.

## 0.14.7

## 0.14.6

## 0.14.5

## 0.14.4

## 0.14.3

## 0.14.2

## 0.14.1

## 0.14.0

### Minor Changes

- 02b3243: feat(secret-store): move SpaceAuth (the signing authority) behind the SecretStore seam

  The space trust bundle (`.cotal/auth/auth.json`) is the last and highest-blast-radius durable secret kind. It now flows through the pluggable `SecretStore` seam, so a hosted composition injects its own KMS/Vault store and no signing seed lands on the hosted disk.

  - New `@cotal-ai/workspace` API: `getSpaceAuth(store, expectedSpace?)`, `putSpaceAuth(store, auth)`, `deleteSpaceAuth(store)`, and `SPACE_AUTH_KEY` (`auth/auth.json`), byte-for-byte the current local path under `workspaceSecretStore`. `getSpaceAuth` validates via the new `@cotal-ai/core` `validateSpaceAuthForRead`, which accepts both a full trust bundle (fully chain-validated) and a stripped signer projection (the `mint --signer`/container form — account keys validated structurally), and never echoes stored seeds/JWTs/space labels in errors. `putSpaceAuth` is the single `sys.signingSeed` strip site.
  - `remintDaemonCreds(root, expectedSpace, store?, { preflight? })` reads the signer through the same resolved store as the daemon cred; `expectedSpace` is required and validated against it. It never overwrites the last-good daemon cred with an unproven one: proof is a broker `preflight` (the manager's live probe, which gates every candidate when supplied) OR authority continuity (the candidate is signed by the same account key as the current broker-accepted cred — what the offline `doctor auth --fix` relies on). A same-label alternate account (full or stripped) is neither, so it is refused rather than clobbering the last-good.
  - The manager reads its signer from the injected `ManagerOptions.secretStore` (`getSpaceAuth(this.secrets, this.space)`); `up`, `mint`, `backup`, `restore`, `doctor`, `spawn`, and the delivery dev-mint helper go through the store. `loadSpaceAuth` remains the sync FS reader for name-only/presence callers and the static-auth single-machine mint composition.
  - `cotal clean all` deletes `auth/auth.json` through the store as its absolute-last step, so a partial-failure reset re-runs against the correct space.

  Closes "no signing seed at rest on a hosted disk"; the remaining hosted gap is signer isolation (the seed is still decrypted in-process at the manager's uid), not custody.

- 7a46ce5: W4 multi-space-per-broker: split broker trust from per-space accounts and harden the broker-vs-space boundary.

  Broker trust (`operator` + system account) is now persisted once per broker in `auth/broker.json`, and each space keeps only its own data account in a flat, injective, case-safe `auth/account.<key>.json` beside it (`<key>` is hex of the space name, so two case-differing spaces can never collide on a case-insensitive filesystem). Core splits the provisioning surface to match: `createBrokerAuth` mints broker trust, `createSpaceAccountAuth(broker, space)` signs one tenant's account under it, and `serverConfig(broker, spaces, opts)` (breaking signature change) renders one operator with N space accounts.

  That same injective hex key now keys EVERY tenant-keyed namespace, not just the account file: the per-space user-auth state dir (`auth/space.<key>/`, with a one-time byte-exact rename of pre-hex layouts on first touch), the auth secret-store keys built over it (callout/issuer/owner-secret/service-keys), the machine mesh registry (`~/.cotal/meshes/space.<key>.json`, with legacy records swept on write/remove), and the auth-service pid/log files. Previously each of those case-folded, so `alpha` and `Alpha` could silently share state, registry records, and owner secrets. The hex key is injective only over well-formed strings, so the one builder now rejects a space name carrying an unpaired surrogate (which UTF-8 folds to U+FFFD, collapsing distinct names) before any key is derived. The auth-service pid/log files also carry a pre-hex-name upgrade path: `down`/`status` admit the old `auth-service.<encoded>.pid` byte-exact so an upgrade across the re-key never orphans the running user-auth callout signer, failing loud if both the old and new name are present.

  Broker-wide lifecycle operations (`down`, `clean store|all`, `backup`, `up --restore`, and the `clean restore-attempt|restore-fallback` recovery verbs) refuse on a root that hosts more than one space, naming the tenants they would have taken out, since none can be scoped to a single space. The tenant list is one validated inventory shared by the guards, `cotal status`, and the target resolver: each record's authoritative `space` must round-trip against its filename, and anything else occupying the account namespace (unparseable, mismatched, or a non-regular entry such as a symlink) counts as corrupt and makes the guards refuse rather than undercount.

  The broker record write is now two-sided fail-closed. `saveBrokerAuth` still refuses a different operator over an existing record; a same-operator system-account change is guarded by a persisted GENERATION with successor semantics: `rotateSystemAccount` bumps `BrokerAuth.gen` in memory and the write is accepted only as the direct successor of the current record, so a stale pre-rotation copy can never resurrect a retired `$SYS` (including one minted within the same second, where the JWT issue time cannot order the two; equal-generation writes with a different system account are refused, and only a byte-identical re-save is the idempotent no-op). The generation is runtime-validated on both sides and at the rotate step: only true absence reads as 0 (migration), while any present malformed value, explicit null included, refuses as a corrupt record. And with `broker.json` absent it refuses any operator that did not verifiably sign every existing account record (so a lost broker file cannot be "repaired" into orphaning the tenants; a same-operator restore still passes).

  The user-auth on-disk marker no longer keys on the bare existence of a path (which a space named `broker.json` or `creds` could alias into user-mode); it requires the provider's pin inside a real state directory, and the pin check is errno-disciplined: only ENOENT reads as absent, while EACCES and friends throw instead of silently flipping a user-auth space to static mode. The pre-hex state-dir migration refuses, rather than guesses, the one genuinely ambiguous case (a space literally named `space.<hex>`, whose legacy directory name is also another space's canonical segment).

  `cotal status` never crashes on trust material it cannot read: it reports the tenant list including corrupt records on a multi-space root, and frames any account record that will not load or compose (a malformed account JWT, or one signed by a foreign operator) as an unloadable record with repair guidance, exiting 0. Target resolution fails loud with a typed error rather than silently picking one tenant or crashing: an ambiguous-target on a multi-account root, on `--server` when the named broker's root holds several tenants on disk (one registered or not), and whenever the tenant list is unreadable; an unreadable-auth when a record cannot be composed into usable trust. The tenant inventory validates each record's account shape (so a semantically empty record is corrupt, not a phantom tenant), while the broker-binding check that a record cannot be validated without a broker stays at the consumer, keeping the broker.json-missing repair path from over-classifying every account as corrupt.

## 0.13.2

### Patch Changes

- c3afdaa: fix(renewal): prove the broker accepted a re-signed daemon credential before reporting it adopted

  `cotal doctor auth` could report a renewal "adopted" that the broker never accepted (a false green). The daemon's credential-reload path now proves acceptance on a disposable preflight connection before it adopts, and the record + `doctor` verdict only ever claim what was proven:

  - The delivery-admin `reloadCreds` reply narrows to `brokerAccepted` (identity/iat/exp actually accepted) plus a best-effort `residentSwap`, never an unwitnessed "adopted".
  - The passive 75% renewal timer and the explicit reload share one single-flight transaction and both preflight before installing a candidate, so a rejected credential in the store can never strand the live connection.
  - The whole daemon-side transaction is deadline-bounded (under the manager's request bound) with a late-commit fence, so a hung store fails loud instead of a silent "no responder".
  - `cotal doctor auth` now exits non-zero and says so when the last renewal was refused by the broker, instead of letting cred-file health alone stand as healthy.
  - The ephemeral generation fingerprint used to bind the expected generation is redacted at the persistence boundary, so it never lands in `.cotal/renewal.json` or logs.

- 2ed747d: feat(secret-store): migrate the membership feed's rw credential onto the store seam with proven standing renewal

  The broker-sourced graph feed's data-account (rw) credential now moves as a full read/write/delete kind through the `SecretStore` seam, so a hosted composition can renew it end-to-end (KMS/Vault) the way `delivery.creds` already does. Local `cotal up` is byte-for-byte unchanged (the default is the workstation FS store).

  - The feed's rw connection adopts credentials the way the endpoint does: an async source read outside the (synchronous) authenticator, a preflight-proven cache, a 75%-of-lifetime renewal timer, and a single-flight transaction bounded by an absolute deadline. Its authenticator now only ever presents the last **broker-proven** credential, so an incidental reconnect can no longer present an unproven or broker-refused generation and strand the feed.
  - The renewal owner (the manager) and the daemon now share one `SecretStore`: `Manager` takes an optional `secretStore` (defaulting to the workstation FS store) that feeds `remintDaemonCreds` and every per-agent secret kind, and `startMembership` reads the rw credential through the injected store. A hosted composition that hands the manager and the delivery daemon the same store renews both daemon kinds without a restart.
  - `cotal up` writes, and `cotal clean all` deletes, `membership-rw.creds` through the seam (never a raw filesystem write/remove), matching the `delivery.creds` discipline.
  - `credsRenewalDelayMs` (the 75% renew-early convention) is shared from `identity` so the endpoint and the feed compute it identically.

## 0.13.1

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

## 0.12.0

### Minor Changes

- 4e0e641: Add the pluggable `SecretStore` seam (core `get`/`put`/`delete` contract + filesystem default) and route the durable hosted secret kinds through it: the delivery daemon creds and the auth store's callout account, issuer keys, owner secret, and service-key projection. Local `cotal up` is unchanged (the workspace `.cotal`-rooted filesystem store lands byte-for-byte on the existing paths); a hosted composition injects its own backend via `runAuthService`/`runDelivery`. `AuthProvider` methods now take a caller-composed `store`, and the new required `deprovisionSecrets` plus `clean all`'s seam-first ordering make a full local reset safe against split authority.

### Patch Changes

- be66729: Add offline full-space and registry-only backup, preservation cuts, authenticated operation-isolated
  restore, conservative checkpoint recreation, same-principal resume, and explicit fallback cleanup.
  Remove the incomplete channel export surface.
- 47d2584: Foreground `cotal spawn` now provisions the full durable footprint (read-ACL row included), so a foreground agent gets the delivery daemon's durable backstop instead of silently running live-only and permanently losing every channel message posted while its connection blips. `--live-only` restores the old behavior explicitly. A foreground exit now also retires the agent's creds and broker footprint, mirroring the manager's despawn.

## 0.11.6

## 0.11.5

## 0.11.4

### Patch Changes

- 1935221: Ship the built-in agent connectors (claude, opencode, hermes, pi) as removable `cotal ext` plugins. They are seeded on first run through the same `ext add` path a third party uses, resolved lazily per spawn, and deletable with `cotal ext remove`; they are no longer hardcoded imports or dependencies of `cotal-ai`.
- 5634ae4: Keep quiet-channel ambient traffic pull-only across every connector.

## 0.11.3

## 0.11.2

## 0.11.1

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

## 0.10.1

### Patch Changes

- e3a53e3: Add a connector-agnostic model/variant selector: the `cotal models` command, a `--variant` flag on spawn, and the core `listModels` / `ModelCatalog` + `LaunchOpts.variant` contract. OpenCode discovers its models and variants from the installed CLI; Claude and Hermes reject variants (fail loud) and set `COTAL_MODEL` when a model is given.

## 0.10.0

### Minor Changes

- 6c40280: Release the 0.10 line with the onboarding and local-stack work since 0.9.1:

  - Rework the CLI around dispatcher-parsed commands, operator-installed extensions (`cotal ext`), and extension-packaged web/demo surfaces.
  - Make `cotal setup` configure-only: it checks prerequisites, installs the Claude plugin and web dashboard extension, seeds one default persona, and keeps the guided david/sven/me team behind `--demo` or `--full`.
  - Have `cotal up` own the local stack (broker, delivery daemon, and manager), with safer teardown, manifest launch handling, and automatic free-port selection for default-port collisions.
  - Collapse foreground and detached launches into one `spawn` grammar, with hardened manager readiness behavior and default persona / default agent environment overrides.
  - Strengthen auth, credential lifetime/rotation, delivery, and OpenCode cancellation handling.
  - Refresh README and getting-started onboarding around `npx cotal-ai setup`, then `cotal up --detach`, `cotal web`, `cotal spawn`, and `cotal down`.

## 0.9.1

### Patch Changes

- 14510c3: Manager detached-launch hardening (#159 Part B). A detached launch now reports
  `started` only when the agent actually joins the mesh (presence-based readiness);
  a dead-on-arrival launch surfaces as a failure with its tail output instead of a
  false success, and a launch that neither joins nor exits within the backstop is
  reported as uncertain rather than assumed up. On exit — despawn, crash, shutdown,
  or lease loss — the manager deprovisions the agent's minted broker footprint (its
  `dm_`/`dlv_` durables and ACL row) through a new target-pinned, least-privilege
  `deprovisioner` profile, so exited agents no longer leave durable litter behind.

## 0.9.0

### Minor Changes

- 1bcc154: feat: manager least-privilege — no allow-all credential — plus session resume

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — the message
  schema is unchanged and `protocolVersion` stays `0.2`; this release is about who the manager is
  allowed to be on the broker, plus a new way to bring an existing session into the mesh.

  **Security — the manager is no longer an all-powerful credential**

  Until now every manager action ran under a single, blanket `manager` credential that could do almost
  anything on the broker — read any DM, tamper with any stream, publish as any agent. That credential
  is **gone**. Manager work now runs under a set of small, purpose-built credentials, each able to do
  only its own job and nothing else:

  - The **always-on supervisor** can serve control requests, hold its lease, and publish presence — but
    it **cannot read anyone's messages, create arbitrary consumers, or delete/purge streams**.
  - **Spawning, teardown, and history-purge** each run on their own short-lived, tightly scoped
    credential that exists only for that operation.
  - The **CLI verbs** (`send`, `spawn`, `channels`, `up`, `join`, `down -f`, …) each connect as the
    least-privileged profile for the job — an operator posts only as itself and can never forge another
    agent.

  The practical effect: a leaked or compromised manager credential can no longer read message bodies or
  meddle with other agents' streams — the blast radius is contained to exactly what that one credential
  was scoped to. Control replies are bounded per caller, `cotal join` now self-provisions its own inbox
  (no more `ConsumerNotFound` on a fresh console), and `cotal down` tears down all of a space's streams
  and buckets rather than a subset.

  **New — resume an existing session into the mesh**

  `cotal spawn --resume <id>` and `cotal start --resume <id>` fork an existing `claude` session — its
  deep context and long transcript — into the mesh, instead of always starting an agent from scratch.
  It **forks, never hijacks**: the meshed agent gets a _new_ session branched off that transcript, and
  the original is left untouched. Connectors that can't support this (`opencode`, `hermes`) are
  **rejected up front, before any provisioning**, with a clear error rather than a half-provisioned
  space.

  **Fixes & UX**

  - **`cotal attach` shows the real screen on (re)attach to a full-screen agent.** Re-attaching, or
    attaching late, now reconstructs and repaints the agent's current screen instead of leaving you on
    a blank or partial one.
  - **Mouse-wheel scrolling works in full-screen agents over `cotal attach`.**
  - **The `pty` runtime fails loud under Bun.** It isn't supported there, so it now says so clearly
    instead of misbehaving silently.
  - **Removed the `face:` viewer that had leaked from the frontier-faces example into shared connector
    code**, so an OpenCode persona with a `face:` field boots normally. Face rendering lives entirely
    in `examples/04-frontier-faces`.

  **Migration — re-`up` spaces created before this release**

  The supervisor now records its lease in a per-space manager bucket that older spaces don't have. A
  space that was brought up on an earlier version must be re-`up`'d (a fresh `cotal up` is fine);
  otherwise the supervisor throws `stream not found` on its first lease write. Nothing on the message
  wire changed, so running agents and clients are otherwise unaffected.

## 0.8.3

### Patch Changes

- a10ed79: OpenCode connector: mirror each agent's session transcript to its per-agent `tr-<name>` channel, event-driven from the plugin's in-process bus events (`message.updated` / `message.part.updated` / `session.idle`) — parity with the Claude connector, with no per-turn session refetch. The `tr-<name>` channel convention is exposed through the `Connector` contract (`Connector.transcriptChannel`) so the manager can grant the agent's publish ACL without the channel literal living in `@cotal-ai/core`, and the manager forwards control-plane `capabilities` (`COTAL_CAPABILITIES`) so a manifest-spawned agent exposes the `cotal_spawn` / `cotal_persona` tools its creds already authorize. Adds an end-to-end smoke for the mirror (`smoke:opencode-transcript`).

## 0.8.2

## 0.8.1

### Patch Changes

- 15fb826: Make credential-less `isReachable` a silent plaintext TCP+`INFO` liveness probe so it no longer logs a broker `authentication error` on every check (e.g. every `cotal supervise` start and registry prune sweep against an auth broker). It reads the server's unprompted pre-auth `INFO` greeting over a plain socket and closes before authenticating, so a live broker (open or auth) reports reachable with no auth-error/auth-timeout log line. The boolean result is unchanged for every caller; only the mechanism changes. `pruneStaleMeshes` uses the same silent probe; `probeConnect` and the with-creds `auth-required` classification are untouched. Limitation: the credless probe is plaintext-only — it returns false for a TLS-first (`handshake_first`) listener; the creds path stays a real authenticated connect.

## 0.8.0

### Minor Changes

- cce0a6a: feat: mesh manifests, the tmux runtime, and a new `@cotal-ai/workspace` layer

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — `protocolVersion`
  stays `0.2`; this release is all tooling, packaging, and hardening. The new publishable
  `@cotal-ai/workspace` package joins the lockstep group.

  **New**

  - **Mesh manifests — describe and launch a whole topology from one `cotal.yaml` (`kind: Mesh`).**
    The file is organized by channel (each lists `subscribe`/`allowSubscribe`/`allowPublish` —
    Cotal's native verbs, holding agent names); a top `agents:` table resolves each name to a persona
    (bare path / file + overrides / fully inline) and a connector (`agent:`, per-agent or a top-level
    default — no silent default). Under `personaPermissions: include` a persona's own channel grants are
    inherited for channels the manifest doesn't declare.

    - `cotal up -f <cotal.yaml>` brings up a **fresh** mesh — broker + seeded channels + booted agents —
      and owns the whole space (`cotal down` tears it down). A broker already reachable at the
      manifest's address is refused with a redirect to `spawn -f`, never re-seeded as fresh.
    - `cotal spawn -f <cotal.yaml>` deploys a manifest **additively** onto a mesh that's already
      running: brand-new channels are seeded and owned, already-present ones are left untouched
      (`exists-unmanaged`), and exactly what it created is written to a creation-only ledger
      (`.cotal/manifests/<runId>.json`). A re-declared agent whose policy changed is **stale** and
      exits non-zero unless `--allow-stale <names>`; unmanaged actors with access to a declared channel
      are surfaced as a SECURITY warning.
    - `cotal down -f <cotal.yaml>` (or `--run <id>`) tears down **only** what a `spawn -f` run created —
      never foreign actors on the shared mesh. The ledger is treated as untrusted input and validated
      whole before any deletion; an owned agent is stopped only when its recorded name **and** id match
      the live one, cred paths are derived from the auth root and deleted without following symlinks,
      and an owned channel is removed only when no other members remain. Local-only: same checkout/host
      that created the run.
    - `cotal topology view -f <cotal.yaml>` validates a manifest and renders its access graph
      (per-channel and per-agent subscribe/read/post, persona-inherited scopes, warnings) — read-only,
      no broker needed. `--dry-run` previews `up -f`/`spawn -f` and mutates nothing.

    Resolved agents boot via a transient, non-authoritative launch artifact under `.cotal/run/` (no
    generated personas in `.cotal/agents/`), handed to the manager through a new **operator-only**
    `launch` control op that reads the run spec by id, never an arbitrary path.

  - **`@cotal-ai/tmux` — a tmux Runtime and `TerminalLayout` extension.** Each agent spawned via
    `--runtime tmux` gets its own window in a shared per-space tmux session, with P3 `env -i`
    isolation; a `TerminalLayout` provider lets `cotal setup` open and close tmux windows from the
    ambient `$TMUX` session. Self-registers on import (`import "@cotal-ai/tmux"`), exactly like
    `@cotal-ai/cmux`. `cotal setup` now offers a tmux demo when run inside a tmux session.

  - **Web graph — hide offline members by default**, with a toggle to show them. Backed by
    broker-sourced authoritative channel membership.

  **Architecture**

  - **New `@cotal-ai/workspace` package — the machine-local workstation layer, split out of
    `@cotal-ai/core`.** Core is now strictly the wire standard (endpoint, subjects, message types,
    extension contracts) and depends on nothing else in the repo; the `~/.cotal` mesh registry, target
    resolution, preflight, `.cotal/` auth-path I/O, and the `cotal …` command-copy renderer now live in
    `@cotal-ai/workspace`. Dependencies flow one way:
    `examples → implementations → workspace → core ← (peer) extensions`. A `smoke:core-boundary` guard
    (in `pnpm check` and CI) fails the build if core ever imports workspace.

    **Migration (importers only — no runtime/wire change):** `mesh-registry`, `mesh-target`,
    `preflight`, and the auth-path helpers (`authDir`/`findCotalRoot`/`loadSpaceAuth`/`saveSpaceAuth`)
    now import from `@cotal-ai/workspace` instead of `@cotal-ai/core`. Mesh-target failures throw a
    typed `MeshTargetError` (with a `code` and structured `details`); detect it with the exported
    `isWorkspaceTargetError(e)` guard rather than `instanceof`. The `cotal …`-flavored error copy is
    rendered through a single `renderWorkspaceError(...)` over a `target | preflight | reachable`
    union.

  - **`cotal ps` / `start` / `stop` / `attach` now resolve their broker from the mesh registry** — the
    same way `send` / `channels` / `console` / `web` and the manifest verbs already do — instead of
    silently defaulting to `nats://127.0.0.1:4222`. `--space <name>` finds the recorded broker (and
    mints the privileged `manager` cred from that mesh's own recorded root); `--server` stays an
    override and `--creds` a raw off-registry escape hatch. The shared mesh-target preflight is now
    used by both the transient commands and the manager control commands.

  **Fixes & hardening**

  - **Manager forwards the resolved channel ACL to spawned connectors**, so a manifest-spawned agent
    actually subscribes to the channels its persona grants (no missing `COTAL_SUBSCRIBE`).
  - **Never prune a recorded mesh on an explicit `--server` override** — an off-registry target no
    longer evicts the registry entry it didn't come from.
  - **Web graph correctness** — mode chips filter persistent edges (not just animation), hidden nodes
    stay hidden under the visibility filters, and dashboard assets are served with
    `cache-control: no-cache` so the UI doesn't get pinned to a stale build.
  - **`cotal attach` restores terminal modes on detach** — focus-reporting is reset and stdout writes
    are guarded against a dead pipe, so detaching no longer leaves the terminal in a wedged state.
  - **Security hardening** — symlink-safe run directories, launch-policy re-validation at spawn,
    tightened launch-spec validation, and the operator-only manager `launch` op (above).
  - **CI** — the security/protocol smoke suite (`smoke:ci`) and the mesh-resolution / spawn-from-anywhere
    / core-boundary smokes are gated in the `check` workflow.

  **Runtime defaults (carried from the tmux work)**

  The built-in `tmux` manager runtime is gone — `tmux` is resolved from `@cotal-ai/tmux`, exactly like
  `cmux`. The default `auto` mode is deterministic `pty`; tmux and cmux are never auto-selected. Choose
  them explicitly with `--runtime tmux`/`cmux`, which fails loud with a clear
  `"import @cotal-ai/<runtime>"` error if the matching extension isn't imported — no silent fallback to
  pty.

## 0.7.0

### Minor Changes

- a6a0a8d: feat: agent orientation, spawn-from-anywhere, live space graph, model-aware spawning

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — `protocolVersion`
  stays 0.2.

  **New**

  - **`cotal_orientation`** — a self/context card MCP tool: an agent's identity, the channels it can
    read and post to, its capabilities, available tools, and who's present. Claude Code, OpenCode, and
    Hermes connectors all point new agents at it on boot for the same first-turn orientation.
  - **Spawn from any directory** — `cotal spawn` resolves a running mesh from a registry, so agents can
    be spawned outside the project directory. The registry self-prunes space-mismatched and stale
    `current` entries; its dir is locked to `0700` so space names aren't world-readable.
  - **Model- and harness-aware spawning** — `cotal start --model` overrides the model, the harness CLI
    is preflighted before spawn, and the harness/model knobs are shared across both spawn doors (CLI
    `cotal spawn` and MCP `cotal_spawn`).
  - **Live space graph** — a force-directed graph view of a space in the web UI, backed by
    broker-sourced authoritative channel membership (offline agents drop from the graph immediately).

  **Fixes & hardening**

  - **Manager persona spawn is fail-loud and ACL-correct.** A spawn (`start` op / `cotal_spawn` /
    roster boot) now treats its argument as a persona ref (a filename in `.cotal/agents`), takes the
    mesh identity from the file's `name:` (auto-numbered on collision), fails loud on a missing persona,
    and always provisions read/post ACLs from the loaded persona. Previously a miss silently minted
    default creds (read `general` only, default-deny publish, no capabilities), so a persona spawned by
    display name, a typo, or a renamed file became a live agent with silently-wrong ACLs.
  - **Mesh-connect resolution unified** — `web`/`console`/`join` (and the transient commands) route
    through a shared `resolveMeshTarget` + preflight: the recorded server/mode is honored (open ≠ auth),
    the `--server`+`--space` raw escape works again for open remote meshes, the `channels` subcommand is
    validated, and a silent wrong-mesh fallback is refused rather than connecting to the wrong broker.
  - **`cotal web` no longer holds the account signing seed.** The dashboard used to keep the space
    `SpaceAuth` (which can mint _any_ identity/role) in scope for the whole session, re-minting on every
    channel delete — a compromise of the loopback process could mint anything for the account. It now
    pre-mints one scoped `manager` cred at startup for the lone write path (channel delete) and lets the
    seed fall out of scope, shrinking the blast radius from "mint anything" to "purge channels as one
    manager". Open / `--creds` modes are unaffected (no seed; they use the connection creds).

## 0.6.0

### Minor Changes

- ba5e622: feat(delivery): server-side delivery daemon for the Plane-3 durable backstop, + auth-by-default

  Extracts the durable backstop (the offline catch-up tier) out of the manager into a standalone,
  least-privilege, server-side **delivery daemon** (`@cotal-ai/delivery`, the `deliver` command). The
  manager is now lifecycle-only (spawn/despawn/stop/attach/ps); the daemon owns all of Plane-3 — the
  fan-out writer + trusted reader, the durable-membership registry, the runtime durable join/leave/list
  ops (on a new `ctl.delivery` control service), activation catch-up, and a single-flight lease — and
  re-authorizes durable delivery against a durable read-ACL registry. Live channel reads are unchanged
  (native NATS, broker-enforced). No wire break (`protocolVersion` stays 0.2).

  - The daemon is part of the server: `cotal up` starts it by default and it is coupled to the broker
    (it exits if the broker is gone; `cotal down` / `cotal up` shutdown stop it).
  - **The mesh is now JWT-authed by default** — `cotal setup`/`go`/`up` bring up an authed mesh with the
    durable backstop; pass `--open` for the previous frictionless open, live-only mesh.
  - `cotal_channels` reports honest durable-delivery health (membership + lease aware).

  Hardened over multiple review rounds (sender-bound `ctl.delivery` replies, reconnect-safe responder +
  KV handles, ACL-independent leave so revocation closes the §7 boundary, signer-free daemon runtime,
  responder-after-bind readiness, pid-bound cutover marker), each with a guard smoke.

## 0.5.0

### Minor Changes

- 58f2d41: Self-serve channel join + durable backstop (SPEC v0.3 delivery rebuild)

  Agents whose read ACL allows a channel now join/leave its **live** feed themselves over a native NATS core subscription — manager-free, broker-enforced by `sub.allow` (join = subscribe, leave = unsubscribe). A manager-hosted **Plane-3 durable backstop** (a privileged fan-out writer → a trusted reader that re-authorizes every entry against the current read ACL and membership interval → a per-member DELIVER durable the agent acks natively, SPEC §8) ensures a post still reaches a busy or offline agent on its next turn. Channel membership moves to a privileged cursored KV registry (`cotal_members_<space>`), and channels carry explicit `live`/`durable` delivery classes (default `durable`; a space with no manager is live-only).

  The legacy per-instance `chat_<id>` live-tail durable and the mediated filter-move are removed — one clean model with no coexistence code. This is a wire-protocol change (SPEC bumped to v0.3): new and old clients do not interoperate on channel delivery.

## 0.4.0

### Minor Changes

- 878f406: Broker-enforced channel read ACLs, self-healing connections, and control-plane primitives

  - **Channel read ACLs.** Splits the overloaded agent-file `channels` / `publish` fields into
    three explicit concepts: `subscribe` (active read set), `allowSubscribe` (read ACL), and
    `allowPublish` (post ACL, default-deny), with the invariant `subscribe ⊆ allowSubscribe`
    enforced fail-loud at load and provision. The chat read/write boundary is now genuinely
    server-enforced (like DM/TASK): bind-only live-tail durables so an agent cannot widen its own
    filter, name-scoped history reads, per-channel read grants pinned to the request subject, and
    default-deny publish. A follow-up review closed an ACL token-aliasing hole (a policy channel
    must be a NATS-safe token) and dropped unused DM/TASK `STREAM.INFO` grants so subject metadata
    no longer leaks across peers.
    **Breaking:** the loader rejects the old `channels` / `publish` field names rather than
    silently dropping scope — migrate agent files and personas to `subscribe` / `allowSubscribe` /
    `allowPublish`. SPEC and docs are updated in the same change.
  - **Self-healing mesh connection.** The endpoint rebuilds itself on a terminal NATS close —
    unacked messages redeliver on the rebound durables, so nothing is lost across the gap — plus a
    manual `CotalEndpoint.reconnect()` (serialized against the supervisor and retry loop, with an
    interruptible backoff) and a new endpoint `connection` event.
  - **Control-plane subjects.** Adds the self-service / privileged / admin control-subject tiers
    and threads authenticated `req.from.id` through control handlers.
  - **Fixes.** Wildcard channel subscriptions now work (`c` + `c.>`); peer-name resolution is
    deterministic and fail-loud.

## 0.3.2

## 0.3.1

## 0.3.0

### Minor Changes

- df8e64c: Add `cotal-ai` — a guided, two-tier setup. The composition root (`bin/`) ships as the
  publishable `cotal-ai` package, so `npm i -g cotal-ai` / `npx cotal-ai <cmd>` works (bare
  `cotal` runs `setup`). The **first run** is a narrated, branded flow (`@clack/prompts` UI,
  wordmark splash, a live pane that streams the mesh booting) that checks prerequisites, locates
  the NATS server (bundled platform binary via `@eplightning/nats-server-*`, or one already on
  PATH), then a **connector picker** (Claude / OpenCode — only Claude installs a plugin; OpenCode
  auto-wires at spawn), and writes two default Cotal experts you can chat with — **david — the
  engineer** (how it works) and **sven — the guide** (what to build) — plus **me**, the session
  you drive. The finale is cmux-aware: inside cmux it opens a manager tab that pre-spawns david/sven
  into their own tabs alongside a console + driving session, otherwise a background manager
  pre-spawns them and the terminal is handed to your session. **Later runs** are a compact
  ensure+status card; `cotal setup --full` forces the full flow, and `cotal setup --yes` runs it
  non-interactively (agents/CI) — installs the plugin, writes the experts, starts the web, and exits
  non-zero with the log path on failure. Each failed interactive step offers a Claude handoff
  (skippable with `COTAL_SKIP_ASSIST=1`) that carries the failure context and resumes setup on
  `/exit`.

  Supporting changes across the stack:

  - **core** — `Connector.pluginRoot` (find a connector's installable plugin assets without
    importing the extension), `LaunchOpts.prompt` (an auto-submitted first message), a `TerminalLayout`
    extension contract (a host-side, not-wire contract: open/close editor tabs from a backend-agnostic
    `Tab` — panes as argv + an optional split — resolved by name from the registry), and `findCotalRoot`
    (walk up to `.cotal/`, so `cotal` runs from any subdirectory).
  - **connector-core** — `cotal_purge`, an agent-driven request that has the manager clear the
    space's retained chat backlog (the privileged `STREAM.PURGE` regular agents are denied).
  - **manager** — pre-spawn teammates at startup (`cotal cmux --spawn a,b`, staggered on presence),
    the `purge` control op (native JetStream purge), and a WS attach endpoint.
  - **cmux** — a self-registering `TerminalLayout` provider (plus `listWorkspaces`/`workspaceRefs` on
    the driver) that translates the agnostic `Tab` into cmux's native layout, so `cotal setup`
    opens/closes cmux tabs through the registry without depending on the package or building any
    cmux-shaped layout itself.
  - **connector-claude-code** — MCP isolation for spawned sessions (`--strict-mcp-config` +
    `--mcp-config`, channel ref `server:cotal`), `prompt` passthrough, and the plugin manifest files
    shipped in the published package.

  Adds `cotal up --detach` + `cotal down` for a background mesh. `cotal up` now pre-creates the
  space's JetStream streams + KV buckets for **both** modes (open connects without creds), so
  anything that touches a stream before an endpoint has joined — `cotal spawn`'s DM-inbox
  provisioning, `cotal_purge`, `history clear` — works on a fresh open mesh instead of failing with
  StreamNotFound. When run via `npx` without a global
  `cotal`, setup offers to `npm i -g cotal-ai` (default yes; non-interactive takes the default),
  best-effort — and the status-card hints render the right prefix (`cotal` / `npx cotal-ai` /
  `pnpm cotal`) for how you ran it.

## 0.1.3

### Patch Changes

- b3a790e: Grant `$JS.API.CONSUMER.DELETE` on the CHAT, channel-registry KV, and DM streams in the minted agent/observer/admin permissions, so ephemeral consumers can be torn down under scoped creds.
- 739649a: Spaces model, operator console, cmux onboarding, personas, and faces (PRs #15–#20).

  - **cli** — a lazygit-style Ink `console` over a shared `MeshView`, plus `setup`/`supervise`/`cmux`/`demo` onboarding.
  - **manager** — registry-resolved runtimes (the manager no longer depends on cmux), graceful stop, and `definePersona`.
  - **cmux** — a self-registering `cmux` `RuntimeProvider` with real teardown.
  - **connector-core** — `cotal_persona` and `cotal_despawn` tools.
  - **connector-opencode** — an optional animated face viewer (avatar id read from the agent file's `meta.face`).
  - **core** — space discovery (`listSpaces`/`deleteSpace`), a pluggable `Runtime` extension contract, `DEFAULT_SPACE`, `saveAgentFile`, and a generic `meta` passthrough bag (kept a patch to avoid force-majoring the connectors that peer-depend on core).

## 0.1.2

### Patch Changes

- 5f9e171: Publish all packages: add repository field for OIDC provenance, plus in-flight changes (cmux runtime exec-via-env fix, manager runtime selector, .gitignore product/, etc.).

## 0.1.1

### Patch Changes

- 18c271f: Publish all packages: configure GitHub Actions changesets workflow with npm OIDC trusted publishing.
