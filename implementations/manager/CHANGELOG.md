# @cotal-ai/manager

## 0.256.0

### Minor Changes

- 6c545ae: OpenCode refuses a new agent whose persona or launch options carry `launchOptions.permissions`, on every way of starting one, and names the `launchOptions.permission` map to use instead. OpenCode ignored that list, so the rule in it was never in force. An agent that already has a record still wakes, resumes and recovers. The Manager then says in its log and on the agent's row that the rule is not in force. `cotal ps` shows every startup notice as `startup notice`, the idle-wake notice included, which it showed as `no idle wake` before. An inline manifest launch that is refused for its owner leaves the saved launch file of that run as it was.

### Patch Changes

- a63b09c: An agent of a workflow can answer its step while a restarted Manager is still taking the agent over. The Manager starts to serve such answers before it has taken every running agent back. It then told the agent for good that its lifecycle was retired, so the answer was lost and the run waited until the step's deadline. It now says that it is still taking the agent over, and the agent keeps its answer and sends it again.
- d23ab25: The restart recovery code distinguishes a launch reservation from a running agent that proved its conversation. A confirmed Stop must stay in effect after a restart. Automatic recovery remains off.
- 9a8970b: A Manager can still start agents after Cotal was updated more than once while it ran. The files of its version were removed after the second update when it had not started an agent yet, and `cotal spawn` then failed with "no such file or directory". They now stay until the Manager ends. A Manager that was started by an earlier version of Cotal needs one restart: `cotal down`, then `cotal up`.
- 5f516a9: A restarted Manager takes over the agents that a workflow started. In a space with a central sign-in service, the Manager recorded the run as such an agent's starter, while the service stores who started the run. Since 0.241.0 it compares the two before it takes an agent over, so the agent kept running without a Manager and its step could not end. The same check stands before sleep, wake, a start after `cotal down` and a restart after a crash. An agent that the Manager starts by itself was recorded without a starter and failed the same way. Agents that an earlier version recorded are taken over too, also when they already run without a Manager. A take-over that fails prints its reason once.
- Updated dependencies [cf07aed]
- Updated dependencies [d23ab25]
- Updated dependencies [c110988]
- Updated dependencies [6c545ae]
- Updated dependencies [9a8970b]
- Updated dependencies [e467639]
- Updated dependencies [bfb3a68]
  - @cotal-ai/workspace@0.256.0
  - @cotal-ai/seat@0.256.0
  - @cotal-ai/core@0.256.0

## 0.255.1

### Patch Changes

- ffb4e79: A running agent keeps its connection after later updates. On Linux and macOS it renewed its sign-in with the version it was started under, and Cotal removes that version after a later update. The agent then kept running, but nobody could reach it. It now renews with the Cotal that is installed. An agent that already runs changes to this when it is started again, so an agent started before this version can still lose its connection.
- Updated dependencies [c23b18b]
- Updated dependencies [ffb4e79]
- Updated dependencies [78439c8]
  - @cotal-ai/seat@0.255.1
  - @cotal-ai/workspace@0.255.1
  - @cotal-ai/core@0.255.1

## 0.255.0

### Patch Changes

- 912e63b: Containers that share the seats folder no longer take each other's agents for ended. A Linux seat's record
  names its processes by number, and each container counts its own, so `cotal manager seats --drain` in one
  container removed the record of an agent that still ran in another one, and a Manager could retire such an
  agent when it started. Cotal now asks the seat's socket first, and keeps the seat while its custodian answers.
- bd7b8a6: In a space with sign-in, an agent that you ended with `cotal manager seats --stop-held` is retired by the next start of its Manager again. In 0.254.0 the start said so but left the agent's sign-in, its files and its record in place. An agent that went on running because its sleep, or the stop before an update, did not complete is taken back by the next start again. In 0.254.0 that start ended the agent's program.
- Updated dependencies [912e63b]
  - @cotal-ai/seat@0.255.0
  - @cotal-ai/core@0.255.0
  - @cotal-ai/workspace@0.255.0

## 0.254.0

### Minor Changes

- fd9890b: A signed-in person can give Codex an API key on their own computer from a client such as Cotal Cloud, while Codex is signed out there. The client seals the key for that one computer, Codex takes it as its own sign-in, and Cotal keeps no copy. Signing out removes the key again and says first whether Codex uses an account or a key.
- fd9890b: A signed-in person can sign an agent app in and out on their own computer from a client such as Cotal Cloud. For Codex the client shows a link and a code, and you approve it in your own browser. Signing out first says how many running agents use the app and stops them after your yes; if one of them can't be seen to end, the app stays signed in. Until the sign-out is done, no agent that uses the app starts on that computer, also not with `cotal spawn` in a terminal. `cotal host apps deny` on the computer switches it off, and `cotal host apps` lists what was done.
- fd9890b: A signed-in person can install, update and remove agent apps on their own computer from a client such as Cotal Cloud. It is on from the start for a computer that you registered for yourself, and nobody else can do it: no other member, no space administrator and no agent. Removing an app, or replacing a copy that is already there, needs a second yes. `cotal host apps deny` on the computer switches it off, and `cotal host apps` shows the last changes that were made this way.
- 15e48a8: Agents started on a stack that you run yourself with sign-in can now use channel tags, when a signed-in person or another such agent started them. Before, only agents of a Manager that runs under your own sign-in could. Start an agent again if it was already running.
- e60ae4a: A host can list and end the Managers a person runs in a space, even when their computers are offline. When the person rejoins, their computer registers a new Manager the next time it starts.
- d4fcc32: Manager revision 83 lets callers request the restart decision for agents they can see with `ps` and `inspect`. The reference Manager does not yet start agents automatically after a computer restart, so its replies omit `recovery`.

### Patch Changes

- 922f300: A Manager that starts no longer takes over workflow runs that another live Manager drives. In a space with a static
  key and several Managers, every start or restart of one Manager took all running workflows of the others. The starting
  Manager now leaves those runs alone. A run that no live Manager drives is still taken over, one minute after the
  start.
  
  A workflow step no longer stays open for ever when an earlier attempt of the run had withdrawn its turn. The step now
  fails, so the program can catch it and go on. Before, a race with such a turn waited for its other branch.
- 0466065: An agent that stopped with its computer stays asleep when the space's sign-in service has no record of it,
  for example after the service was restored from a backup. Its Manager used to delete the agent's record, and
  nothing could wake it again. `cotal wake` now says that the space does not know the agent.
- 12795d2: Codex, OpenCode, Pi, Hermes and Jcode agents now report work that goes on after a turn, as Claude Code agents did. `cotal sleep` refuses while a background command or subagent runs, and `--now` still puts the agent to sleep and ends that work. Codex, OpenCode, Pi and Hermes agents with nothing in the background no longer keep a Manager of the background service on its old version.
- 9498df4: Desktop asks the local Manager to stop an agent without waiting for the broker.
- 37cd17c: A full backup taken after a second start now restores to a ready stack instead of stopping in degraded recovery.
- d5a1247: An OpenCode agent that was started with its own permission rules, without a saved persona, can be reopened with `cotal wake` after its computer restarted. Until now it was dropped.
- f97cd4f: `cotal ps` says when an agent's access was taken away. Such an agent leaves the mesh, but its program keeps running on
  the computer. The Manager now asks the space about an agent that has been off the mesh for two minutes and cannot renew
  its sign-in, and the list gives the answer with the command that stops the program. The Manager stops nothing by itself.
  
  Keep an agent running when the service has no record of it. Before, a Manager that started again stopped such an agent
  and deleted its sign-in files, for example when the service had been restored from a backup older than the agent.
- a0f27b3: An operator whose admin right was removed gets a clear refusal for a command on another owner's agent.
  The Manager now says that the command did not run. Until now that refusal left it open, so a caller read
  it as an unknown outcome.
- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- 59d95a6: A refused registration can be replaced. When a space refuses this computer's registration without giving a reason, the app offers **Register again** on that space, and `cotal daemon repair` offers the same step. The computer keeps its old registration unless the space accepts the new one.
- d5a1247: When a Manager drops an agent's record after a host restart, an authorized `cotal wake` caller can see why the agent could not be kept.
- ca38b8a: A workflow run keeps its `--timeout` when its Manager restarts. Before, a checkpoint, `ask` or turn first reached after
  the restart waited up to an hour, whatever the run was started with. A Manager in another project folder that takes the
  run over still applies the default of 1h.
  
  A run whose record cannot be read no longer keeps a restarting Manager from taking back its other runs. It stays parked,
  and the log names it with the reason.
- 8ea2553: Separate seat diagnostics from child supervision and name the expected sign-in request fields. The host shutdown check still runs only on Linux.
- 0a1bffd: A host can choose service-checked channels before a new managed agent connects. The agent keeps that channel profile for its lifecycle, and a host that cannot verify or serve it refuses the connection. The profile is off by default.
- 89a3669: Manager shutdown again identifies a refused stop with `stop failed:` and the runtime's reason. A stop that was sent but could not be recorded still reports the recording failure separately.
- Updated dependencies [664d6fe]
- Updated dependencies [922f300]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [08b02f1]
- Updated dependencies [0a1bffd]
- Updated dependencies [e944238]
- Updated dependencies [93ceb03]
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
- Updated dependencies [8ea2553]
- Updated dependencies [0a1bffd]
- Updated dependencies [37032d6]
- Updated dependencies [ea18c59]
- Updated dependencies [fb8a1a1]
- Updated dependencies [0a1bffd]
  - @cotal-ai/core@0.254.0
  - @cotal-ai/workspace@0.254.0
  - @cotal-ai/seat@0.254.0

## 0.253.0

### Minor Changes

- 60bd920: A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.

### Patch Changes

- d1eaf9b: An agent started with `--opt` can sleep, and so it no longer holds back an update. It comes back with the same options, after a sleep, after a crash and under the Manager's next process. The Manager keeps the option values in the secret store of its computer until the agent is removed. The agent's record, answers and logs name the options without their values. A wake is refused when a value is missing there or was changed, and it runs the checks of a first start on the options again. An agent whose values were not kept, such as one that an earlier version started, still can't sleep. The refusal now says so before anything is stopped, also with `--now`. An update from a version that did not keep the values names such an agent and ends, and does not wait for it.
- Updated dependencies [98b2e8d]
- Updated dependencies [60bd920]
- Updated dependencies [df06973]
  - @cotal-ai/core@0.253.0
  - @cotal-ai/workspace@0.253.0
  - @cotal-ai/seat@0.253.0

## 0.252.0

### Minor Changes

- b210139: `cotal status <agent>` shows the Session ID of the conversation your agent holds, for Claude Code, Codex and Pi. It is the ID that the application itself uses, and it follows a change such as `/clear`. For a sleeping agent it is the conversation that opens when it wakes. Only somebody who may stop the agent sees it. The line is missing when the application can't confirm the ID at that moment, for other applications, and for an agent that still runs with an older version of Cotal.
- ae294a8: `cotal sleep` refuses while a Claude Code agent has a command running in the background, or a wake-up scheduled that sleep would lose. Before, the agent slept and that work was lost without a word. `cotal sleep <name> --now` still puts it to sleep.
  
  The Manager command `sleep` takes `check: true` and answers whether the agent could sleep now, without changing it.
- 611f87c: `cotal update` finishes while agents run. It puts the agents of a local manager to sleep, starts the manager on the new version and wakes them, each in its conversation. It waits for an agent in a turn and for a workflow run in progress, names them with the command that ends the wait, and goes on where an interrupted update stopped. A manager from before this release, or one with an agent that can't sleep, stays on its version as before.
  
  `cotal status` names the agents an unfinished update left asleep, and `cotal up` wakes them once the manager runs the installed version. A wake that is refused because a newer version was installed now says so and names `cotal update`.

### Patch Changes

- a08a8df: A Claude Code agent that has had no turn can go to sleep, and it wakes in a new conversation. Before, `cotal sleep` refused until its first turn, so `cotal update` waited for such an agent and could not move the Manager.
- 83ca5d8: On Linux, an agent whose program goes on in another thread after its main thread has ended now counts as running. Until now Cotal took it for ended: its name became free, and a stop reported success while the program still worked.
- 84dd9ea: When somebody reads or changes an agent's skills on a computer whose own Cotal sign-in has expired or was revoked, the refusal now says that the computer has to sign in again. Until now it said "Try again", which could not help.
- bce2b83: While a team's agent waits for an earlier agent to leave its name, `cotal stop <name>` answered only "no agent", and the agent started some moments later. It now says that the agent starts by itself once its name is free, and that `cotal down` ends the wait.
- 4d7a24f: **Open in terminal** now opens an agent on this computer directly, so it works without an internet connection. The same goes for `cotal attach --on`. When an agent on another computer doesn't answer, the message now says that a connection may be down and that the agent was not touched.
- 5a5debf: A computer can now send its vitals to its account up to twice a second while somebody is looking at them there. It asks the account's server whether somebody looks, and only where the server says that it has this question. The numbers are the same as in the regular report, which still goes out about once a minute.
- 5ca667a: Workflows retry a helper's spawn while its name is still reserved for retirement. The retry keeps the same spawn request, checks current rights with the Manager, and stops after 30 seconds of waiting or on cancellation.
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
  - @cotal-ai/seat@0.252.0

## 0.251.0

### Patch Changes

- 17d8ae0: A Claude Code agent that was launched with a permission mode, as Cotal Cloud's launch form does, can now be put to sleep and started again, and is kept after a crash or a restart of its computer. Until now the Manager refused to keep it. `cotal down --preserve-state` still refuses while such an agent runs. An agent whose permission mode you lowered while it ran, for example from Auto to Ask, now comes back in the lower mode after `cotal wake`, after a restart by its Manager and when another Manager resumes it. Until now it came back in the mode of its launch, or in Auto when the launch named none. Agents that already run and were launched with a permission mode have to be launched once more to be kept.
- ef47e3b: A Manager that ends while it stops an agent no longer leaves that agent's name taken for good. The next Manager sees whether the agent's program ended, and frees the name. In tmux, Herdr, Orca and cmux it also ends a program that still runs, if the agent was stopped on purpose. Before, such a program could go on in its terminal, and the name was free only after somebody deleted the agent's files by hand. A pane that you opened in the agent's tmux window stays open. An agent that an earlier version stopped still needs the manual steps, and so does every agent on Windows.
- 00f18b8: After a Manager restart, `run-submission-status` answers for a workflow start that this Manager accepted before the restart. It used to refuse. When no run status is recorded, the answer is `admitted` and says that it is not known whether the run started or can still start. A repeated `run-start-keyed` is still refused, and the refusal now names `run-submission-status`.
- 4eca33a: When you closed the old tab of a team's agent and booted the team again at once, the agent could be missing: the old one was still on the mesh for some seconds, so the Manager refused the new one, and only its log said so. The Manager now waits up to about two minutes for the old agent to leave, and then starts the new one.
- 281b1f8: `cotal team show <id>` names each agent of a booted team that the manager did not start, with the manager's reason and the time. Until now the reason stood only in the manager's log, and the receipt of `cotal team boot` did not say where to look.
- Updated dependencies [5c7462d]
- Updated dependencies [ef47e3b]
- Updated dependencies [00f18b8]
- Updated dependencies [281b1f8]
  - @cotal-ai/core@0.251.0
  - @cotal-ai/workspace@0.251.0
  - @cotal-ai/seat@0.251.0

## 0.250.2

### Patch Changes

- 2edca8a: On macOS, a Claude Code agent can sleep and wake again in the same conversation, and it goes on in its conversation after its process ended. An agent that already sleeps there can be woken as well. If another account could write to the saved conversation, the agent stays as it is and the answer says why.
- 2a7f8af: `cotal sleep` works after a new version of Cotal was installed. Before, the running Manager refused it, because it asked the newly installed connector whether the agent can sleep. An agent put to sleep then wakes once its Manager runs the new version. An agent that ends by itself after the installation is kept asleep too. Before, the Manager removed it.
- Updated dependencies [9ad7b20]
- Updated dependencies [1078a6e]
- Updated dependencies [2edca8a]
- Updated dependencies [0a5b394]
- Updated dependencies [b29a6f1]
  - @cotal-ai/workspace@0.250.2
  - @cotal-ai/core@0.250.2
  - @cotal-ai/seat@0.250.2

## 0.250.1

### Patch Changes

- 1214357: On macOS, `cotal sleep` leaves a running Claude Code agent running and says why: Cotal can't bring it back into its conversation there yet. Until now the agent went to sleep, and `cotal wake` refused. An agent that already sleeps keeps its name and conversation.
- a1c3d47: When a wake fails after the Manager has seen the agent join the mesh, the reply now says that the agent may have read waiting messages and acted on them. Before, it only said that the agent stays asleep, which reads as if nothing had happened.
- f239f84: When a Manager ended after it began to wake an agent and before it had recorded the agent's process, that agent could never be woken or removed again. After a restart of the computer, the agent is asleep again, and both work.
- f239f84: A sleeping agent stays in the roster when a wake or stop is refused because its presence connection can't be shut out. Before, it was shown as offline a few seconds later. A wake that arrives while a restarted Manager is still restoring the agent's presence now waits for that.
  
  When a sleep is refused after the agent paused for it, the Manager now makes sure that the agent takes work again. If the agent doesn't confirm that, the answer says so. Before, it said that nothing had happened, and the agent could stay silent.
- 0ee0daf: When a Manager drops an agent's record after a host restart, an authorized `cotal wake` caller can see why the agent could not be kept.
- f239f84: When a Manager ended while it put an agent to sleep, the next one took the agent for asleep although its process could still run. A wake then started a second process, and a stop answered that the agent was stopped. Both now check first that the process has exited, and while it runs, the refusal names it and its computer. `cotal stop` shows that refusal; before, it reported a malformed reply. This concerns runtimes whose processes outlive the Manager.
- b2acbbb: Agents in Herdr, Orca and cmux tabs survive a restart of the stack. After `cotal down` and `cotal up` the Manager lists them again, and `cotal down --with-agents` ends them. Before, the restarted Manager took away their access and left the program running in its tab. The Manager now records the agent's own process, so this also works when the tab program was closed or started again. A stop also ends what that process started in its tab, such as OpenCode's server. The agents of a Herdr session end with it when you stop that session yourself. A stack started without `--runtime` takes back agents of every runtime, tmux included. On an open space no agent is taken back, as before. `cotal team boot` there names the agents that can still run in their tabs, tmux included, and asks before it starts the team again. On other spaces it now asks only about agents that an earlier version started in these tabs, and about agents in a runtime that keeps no record of their process. Agents that an earlier version started in these tabs are not taken back, and Windows records no process, so there the tabs stay as before.
- 8a45f92: When a team's agent starts without the file permission of the person who started the team, the Manager's log now names a way to go on that works in that folder: `cotal down` and `cotal up -f`, or `cotal down` and `cotal team boot` where that command started the team.
- f239f84: A workflow turn that arrives while an agent is falling asleep keeps the agent awake, and the agent takes it. Before, the turn was accepted and waited unseen until its deadline or the next wake. The Manager now refuses a turn to an agent that is asleep or stopping for a sleep, with the same words that a workflow gives, and the workflow step fails with `L4030`.
- 71c5d7e: `cotal update` can move the manager of a stack that `cotal team boot` started when none of its agents is running. Until now it stopped that manager and could not start the new one, because the saved start still carried the team's launch. The update ended with "did not finish" and left the space without a manager until `cotal up`. The update doesn't start an agent that was stopped.
- Updated dependencies [faa92c8]
- Updated dependencies [70dd847]
- Updated dependencies [5d99189]
- Updated dependencies [58a3c03]
- Updated dependencies [b2acbbb]
- Updated dependencies [24d7fb3]
  - @cotal-ai/seat@0.250.1
  - @cotal-ai/core@0.250.1
  - @cotal-ai/workspace@0.250.1

## 0.250.0

### Minor Changes

- 7bee8f6: A team's agents no longer keep a file permission that the person who started the team has lost. When a Manager starts such an agent again from the saved team, it reads that person's grant again, and the agent gets no more than the grant still holds. After the grant ended or was replaced, or when it cannot be read, the agent starts without files and the Manager's log says why. A permission that the team file or a persona lists stays, and running agents keep what they have. An auth provider's `actorGrant` now also returns `lifecycleUid`. Without it, a team's agents get no file permission on a mesh with its own sign-in.

### Patch Changes

- ff33b5c: A person can stop a managed Claude Code seat even when it cannot sleep and use its verified saved conversation for a later start. The Manager confirms the process ended before offering its owner a short-lived saved-chat handle. The stop does not start another agent.
- 4843c3b: `cotal wake` no longer starts an empty conversation for a Codex agent whose saved conversation is missing. The wake is refused before Codex starts, the reply says what is missing and what you can do, and the agent stays asleep with its messages kept.
- 7ade347: A Manager finishes an acceptance that the broker went away under. A turn or a spawn is recorded in several writes. When the answer to one of them was lost, the Manager refused the submission and could leave its goal half recorded. The same submission sent again was then refused for good ("bound but no relay of it is pending"), or a spawn was answered with an agent that never started. The Manager now makes each of these requests again once the broker answers, recognises a write of its own that had landed, and gives a submission that is sent again meanwhile the same acceptance. Endings and withdrawals of a goal are finished in the same way.
- 74738a3: An OpenCode agent that was started with its own permission rules, without a saved persona, can be reopened with `cotal wake` after its computer restarted. Until now it was dropped.
- 1cae58b: Two Managers of one space that start at the same moment on one computer, as after a restart, both come up. One of them could stop with "a concurrent registration for endpoint "manager" took the governance slot first" or "holds the governance slot through its spec publication". Like a remote Manager, it now tries again for up to 15 seconds. The last try comes when that time ends, where a long random wait could end it early, and a remote Manager whose short start credential ends during the wait renews it and goes on. A registration whose connection ended before it took its turn, and that finds another one under way when it goes on, waits as well. It was refused with "the resumed registration no longer holds endpoint "manager" governance".
- 5d80926: One skill package that can't be used no longer blocks the others. Before, `cotal library` and every agent with a skill list were refused because of it. `cotal library` now names that package with its problems, and only an agent that asks for it is refused, with the reason. A Manager that lists its packages for their owner leaves it out and names it in its log.
- 1cfa533: Managers now warn once per startup when a workflow turn is left unsettled because its deadline checkpoint is incomplete.
- c33c5e5: Say why an agent can't sleep when no turn is running. `cotal sleep` told you that the agent "is in a turn" whatever the agent had answered, also when it was stopping, held a workflow turn, or its connector can't sleep.
- 03bb51e: Remove the unused `node:crypto` build alias and shim from the Manager console session bundle.
- 25fe5d1: Agents can resume after `cotal down --preserve-state` when their working folder is the default workspace and the checkpoint has no Git tree to restore. The existing `.cotal` directory stays in place, and restores that would move it aside still refuse.
- 94fdeca: A computer checks with the sign-in service before it reads or changes an agent's skills for its owner. When that service was slow or away, the owner was told that they have no permission. The request is now refused as `unavailable`, with a sentence that says the check could not be made and to try again. A refusal by the service itself stays `permission-denied`.
- 5c46213: An agent starts with fewer waits for the broker. The manager opens a connection of its own for the record of a started agent and for each step with its credential issuer. It no longer waits for these two to close, which took two extra round trips each time, and it no longer asks before a step with the issuer whether JetStream is there.
- 18ef2f8: When Claude Code ends by itself while a start still checks how the agent can be woken, the start fails at once and says that the program ended, with its last line where there is one. Until now it waited up to 35 seconds and advised to enable Claude Code modules.
- 24a6799: A Manager that refuses to start an agent for somebody else now says why: the Manager belongs to another person, or no signed-in person asked. It also says what works. Before, the refusal blamed the space's event policy and a missing admin permission, although neither was the reason. The notice about an agent without an event plane is corrected in the same way.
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
  - @cotal-ai/seat@0.250.0

## 0.249.2

### Patch Changes

- @cotal-ai/core@0.249.2
  - @cotal-ai/seat@0.249.2
  - @cotal-ai/workspace@0.249.2

## 0.249.1

### Patch Changes

- @cotal-ai/core@0.249.1
  - @cotal-ai/seat@0.249.1
  - @cotal-ai/workspace@0.249.1

## 0.249.0

### Minor Changes

- f7bb81d: Allow a configured Manager to check live start rights for agents and workflows on the caller's existing connection. Current restrictions also govern workflow helper enrollment and cancellation. An agent keeps the ability to answer a pause addressed to its seat and despawn its own helpers.
- f7bb81d: Hosted Managers with current-grant checks enabled now require a saved grant for hand-made agent credentials on checked commands.
  
  Ask the space operator for a grant and sign in again, or use a managed agent started by the Manager. Existing operator instruments retain their independent workflow authority.
  
  Removing an agent or a person no longer ends a workflow they started. Cancel the workflow.

### Patch Changes

- f7bb81d: Waking or resuming a retained agent uses the capabilities currently granted to its lifecycle.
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
  - @cotal-ai/seat@0.249.0

## 0.248.0

### Minor Changes

- 0ef4fe4: A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.

### Patch Changes

- 101b73a: On Linux, turning a space off and signing out now stop every agent that runs from that space, as Cotal says before you confirm. Before, an agent with a terminal, such as Codex, could go on running in the background after Cotal had left the space. When an agent can't be stopped, Cotal says so and lets you try again.
- 882a1e3: A Manager that starts again soon after a stop with its agents now brings all of them back. It was still retiring the earlier agents, refused their names once and did not ask again, so a saved team, a roster or `--spawn` agents could stay away. It now asks again for about two minutes, after the agents whose names are free, and its log names an agent that it could not start.
- 5cf7d1d: A login shell that takes longer than 1.5 seconds to start no longer hides an agent app from your spaces. Cotal lets the shell finish, for up to 10 seconds, and the app is there when it has. Starting an agent waits for the shell only when its app isn't found yet, or when the shell hasn't answered since Cotal started.
- Updated dependencies [328af49]
- Updated dependencies [889677b]
- Updated dependencies [7eab1b4]
- Updated dependencies [5f056ae]
- Updated dependencies [101b73a]
- Updated dependencies [0ef4fe4]
- Updated dependencies [6e09eac]
  - @cotal-ai/core@0.248.0
  - @cotal-ai/workspace@0.248.0
  - @cotal-ai/seat@0.248.0

## 0.247.0

### Patch Changes

- 69a2e01: On Linux, an agent that runs Codex without approvals no longer starts on a computer that blocks the user namespaces Codex's sandbox needs, such as a stock Ubuntu 24.04. None of its commands could run there. The launch says so and names what to install. An agent that asks for approvals, and one whose sandbox is `danger-full-access` or `external-sandbox`, starts as before.
- 4f0196f: Managed agents receive the refreshed application path even when Windows spells the environment variable `Path`.
- 251710a: On a Windows computer without its own Node, commands that an agent runs as `node` use a copy that updates of the Cotal app leave alone. They used the app's own `node.exe` before, and an update can't replace a file that is running. A Node you installed yourself still comes first.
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
  - @cotal-ai/seat@0.247.0

## 0.246.0

### Minor Changes

- 0beca26: See the computer's CPU utilisation in the Manager's vitals reply, including on Windows. The reply reports the measurement interval and names unavailable readings. Windows does not report load averages. The `vitals` output schema changes; callers should discover the installed contract.

### Patch Changes

- a4d8960: A hosted Manager that the machine service starts now takes its place on the computer before it registers with the remote space. Before, a second start that arrived while the first was still starting could register over it.
- da0babf: Fork and reopen large saved Claude Code chats without blocking the Manager. The local copy uses the free space on the project drive, and the saved picker can find chats whose first message is large.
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
  - @cotal-ai/seat@0.246.0

## 0.245.0

### Minor Changes

- c392055: An agent that you start with `cotal spawn` gets your own file permission when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where you can only open them. The shipped default persona asks for it with the new key `fileAccess: starter`, and an untouched copy of the earlier template is updated. If you hold no file permission, or a Manager cannot read your grant, the agent starts without one. `cotal spawn --no-files` starts an agent without it, except for a start in your terminal on a mesh that runs elsewhere, which refuses the switch. `capabilities: []` always means none. A persona with another list keeps that list. Team files, workflows and agents that already run are unchanged.
- a3a386a: An agent in a team file gets the file permission of the person who starts the team, when neither the team file nor its persona names `capabilities`, or when the team file includes the permissions of a persona that has `fileAccess: starter` beside a list that is not empty and lists no `capabilities` for that agent itself. Before, it got none. Write `capabilities: []` for an agent to start it without. Agents that already run keep what they have and do not become stale. An auth provider's `actorGrant` now says in `kind` whether the row is a person's own or a managed agent's, and only a person's own row hands on files.
- 17fedaa: A helper that a workflow starts normally gets the file permission of the run's starter when its persona names no `capabilities`. Before, it got none. Write `capabilities: []` in the persona to start it without. If the starter loses the permission during the run, the next helper normally starts with what is left, and the run goes on.
- e59f391: `cotal auth grant <name> --full` now also gives `artifacts`, so the person can send and open files, and so can the agents they start. Existing grants stay as they are until you grant them again. To leave files out, name the list yourself with `--scope`.
- 1299f7e: You can add MCP servers from Cotal Cloud to your own agents without a second step on the computer. This holds on a computer you registered for yourself. `cotal host mcp deny` switches it off, and an earlier `deny` stays. The new `cotal host mcp reset` takes a saved choice back. Where more than one account is signed in on the same computer account, no agent accepts them, even after `cotal host mcp allow`. `cotal host mcp` says which case applies.

### Patch Changes

- 5863da6: New Claude Code agents can run without a terminal on Linux while Claude Code's first setup is unfinished.
  
  Cotal tells you why the agent has no terminal. Finish Claude Code's setup in a terminal to start new agents with one. In a folder you haven't accepted in Claude Code, such an agent works without the folder's own settings, hooks and MCP servers. If those have deny or ask rules, sandbox settings or a hook that decides about tools, Cotal doesn't start the agent until you accept the folder there.
  
  Full access without a terminal now also waits for that when the folder has any hook or sandbox settings.
- 9b32152: An updated Manager and Claude Code seat can copy a live conversation of up to 256 MiB into a new agent on the same computer.
- 9d07781: Cotal checks its Windows home before saving the space list and selection, skills and their settings, trusted projects, prepared spaces, remembered chats, and other protected records. If the check refuses a write, `cotal status`, `cotal doctor` and the app show what to fix.
  
  A Cotal folder that is a link or a junction is refused as well. Put the real folder in its place.
  
  The PowerShell repair replaces the folder's access list in one write. Files already inside keep their own access entries.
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
  - @cotal-ai/seat@0.245.0

## 0.244.0

### Patch Changes

- a497b36: On Windows, Pi agents that you start from the app, the dashboard or with `cotal spawn --detach` work when Pi was installed with its official installer, and Cotal can list that Pi's models and commands. Setup explains that they need no connection of your personal Pi chats, which is not supported on Windows yet.
- Updated dependencies [a497b36]
- Updated dependencies [7e9e256]
  - @cotal-ai/core@0.244.0
  - @cotal-ai/workspace@0.244.0
  - @cotal-ai/seat@0.244.0

## 0.243.1

### Patch Changes

- Updated dependencies [f317653]
  - @cotal-ai/core@0.243.1
  - @cotal-ai/workspace@0.243.1
  - @cotal-ai/seat@0.243.1

## 0.243.0

### Patch Changes

- e255f4c: Idle Claude agents can sleep in Linux project folders that use a private group. If Cotal cannot verify the conversation folder or the agent is resuming work, the agent stays running.
- 19a1a48: The host prepares a remote Manager's transfer store before issuing its transfer login.
- ffbe916: Starting an agent over a slow line to the broker no longer ends with a timeout while the agent comes up. `cotal spawn` and `cotal_spawn` now start their wait again when the start reports its registration and when it reports its launch. Before, every start failed this way at about 0.8 seconds of round trip.
- e255f4c: Idle Claude Code agents running without a terminal can sleep on Linux and wake in the same conversation. On Windows, the Manager explains that sleep is unavailable and offers Stop instead.
- Updated dependencies [19a1a48]
- Updated dependencies [ffbe916]
- Updated dependencies [e255f4c]
  - @cotal-ai/core@0.243.0
  - @cotal-ai/workspace@0.243.0
  - @cotal-ai/seat@0.243.0

## 0.242.0

### Minor Changes

- 071654a: A helper that an agent starts with `cotal_spawn` gets the file permission of the agent that starts it when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where the agent can only open them. Before, it got none unless the persona listed it. A persona with a list gets what the list names, and `capabilities: []` gets nothing. The Manager checks what the starting agent holds. Which files a helper can send or open still depends on its channels. Saving a persona with `capabilities: []` now keeps the empty list. `cotal spawn`, manifests, workflows and agents that already run are unchanged.

### Patch Changes

- 342f474: After a lost network comes back, agents on your computer reconnect as soon as the Manager that started them is connected again. Before, an agent could wait up to a minute more.
- d9c6652: An agent that started from the shipped default persona starts again after an update replaced that file. Since 0.239.1, `cotal up` and `cotal setup` replace an untouched older copy, and the Manager then refused to resume or wake the agents that had started from it with "launch config changed since it became effective", and `cotal up` refused their checkpoints after `cotal down --preserve-state`. They keep the permissions they had. A persona file that a person edited is still refused.
- Updated dependencies [342f474]
- Updated dependencies [071654a]
- Updated dependencies [a10c1f3]
- Updated dependencies [1e5db50]
- Updated dependencies [d9c6652]
  - @cotal-ai/core@0.242.0
  - @cotal-ai/workspace@0.242.0
  - @cotal-ai/seat@0.242.0

## 0.241.0

### Minor Changes

- 88c7a18: A new capability token, `artifacts-read`, lets an agent open the files attached in the channels it reads and do nothing else with files. It gets the `cotal_artifact_fetch` tool and no tool that sends. `artifacts` is unchanged and still covers both. Grant it in a persona's `capabilities`, at spawn, or with `cotal auth grant --scope`. An earlier release refuses the name in a Manager's launch and in `cotal auth grant --scope`. A connection request cannot ask for it yet; a connection honors it when its grant carries it.

### Patch Changes

- 929af5a: You can stop and take over a retained agent after its capabilities or channel permissions change. A new process starts with the lifecycle's current grant. Seats on a shared host that pins launch permissions still require a matching grant to start again.
- 8013f29: Explain when an outdated auth provider prevents saving a persona with capabilities or channels, and document what to check in existing personas after upgrading.
- a2e67da: Set, clear and read persona tags through the Manager. These tags are the persona author's own words and give no access.
- 638843b: Choose skills for your own agents from a signed-in client on another computer. The client needs the explicit skills scope, and `cotal host skills deny` blocks adding and changing on the computer that runs the agents.
- f6f99e0: A hosted workflow run goes on after the broker refused its sign-in twice in a row, as can happen while a broker comes back up. The run's own connections were given up for good then, so the run stayed `running` and did nothing more until its Manager was started again. A `spawn`, a `turn` or the notice of a question that starts before the Manager serves again now waits up to a minute for it, where it failed the run at once.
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
- Updated dependencies [3b6f5d7]
- Updated dependencies [e8f7224]
- Updated dependencies [fbff164]
- Updated dependencies [142ef0e]
- Updated dependencies [e5103d0]
  - @cotal-ai/core@0.241.0
  - @cotal-ai/workspace@0.241.0
  - @cotal-ai/seat@0.241.0

## 0.240.0

### Patch Changes

- 4978eb8: An agent start that fails after the runtime returned its process ends that process before the agent's credentials are retired, and the Manager's log names the reason and the lifecycle. The process could stay without an agent in the list. A hard stop of a seat with a custodian also ends the helpers in the program's process group and reports the end once they are gone, after three seconds at most. When the broker does not confirm the agent's slot on a static mesh, the start tries once more before it fails.
- 64069ec: Stopping an agent that runs without a terminal no longer fails now and then on Linux although the agent has ended.
- 1d96bf3: Waking a sleeping Pi agent after a Manager restart keeps its saved conversation, including in custom Pi session folders. A wake starts a new conversation only when the Manager can confirm the saved file is missing.
- 4b3c546: Workflow resume now releases the attempt if it times out reading the journal to diagnose a missing run record or to restore pauses or migrated seats. If the broker recorded and acknowledged activation before the Manager's wait ended, the Manager reports that activation even when the attempt's status remains unconfirmed.
- 8761db6: Stopping an agent on Linux no longer fails now and then because one of its processes ended while Cotal was reading it.
- Updated dependencies [64ce5bd]
- Updated dependencies [9dd6a51]
- Updated dependencies [1e19bc4]
- Updated dependencies [6c753c6]
- Updated dependencies [4978eb8]
- Updated dependencies [64ca9a9]
- Updated dependencies [73077bd]
- Updated dependencies [4b3c546]
- Updated dependencies [7fe8f42]
- Updated dependencies [d7fb508]
- Updated dependencies [8761db6]
- Updated dependencies [cd77ad0]
- Updated dependencies [b6dc3b4]
  - @cotal-ai/workspace@0.240.0
  - @cotal-ai/core@0.240.0
  - @cotal-ai/seat@0.240.0

## 0.239.1

### Patch Changes

- 5fc407d: Members with limited channel grants can start the standard agent with their own channel permissions. The agent joins no channels at startup. Cotal updates untouched copies of the old standard persona when it can write them, and keeps edited files as written. Hosted foreground launches use the host's returned permissions. If a Manager's grant check fails, the launch tells you when to sign in again or how to retry. `cotal persona show` describes starter-based access, and `cotal spawn --dry-run` checks explicit read overrides.
- 93c79cb: A `once` task now also runs on a Claude Code agent in a terminal that starts without Channels, for example on an account billed through the API. Cotal's command module wakes the agent for the task, as it already does for its messages. The start still fails when the module can't attach either, and the error names what to do. A start that is stopped while it waits for the module now ends at once and says that it was stopped. A start that ends because its parent agent left or because the agent stopped itself is now reported as cancelled with that reason; before, its caller never got a result.
- 7a3131e: Agents start again on Linux computers with systemd 258 or newer, such as Ubuntu 26.04. In 0.239.0 an agent there could stop during its start, and an argument with a dollar sign could reach it changed.
- d6cb005: When a Manager of a signed-in space stops an agent, or an agent ends by itself, while the service can't be reached, the Manager now goes on until the service has retired that agent, also after the Manager restarts. The retirement was tried once, and after a restart it was forgotten: the agent stayed active at the service, and its name could not be used again. The name now stays reserved until the retirement is confirmed and the agent's process has ended, also after a restart.
  
  When a Manager ends an agent of a space whose sign-in service runs on the same computer, it now revokes only that agent's own access, and only while that Manager holds it. It revoked by name, so a late repeat, or a start that was refused, could take the access of another agent with the same name.
- Updated dependencies [5fc407d]
- Updated dependencies [24e3da3]
- Updated dependencies [93c79cb]
- Updated dependencies [7a3131e]
- Updated dependencies [b608a24]
- Updated dependencies [d6cb005]
  - @cotal-ai/core@0.239.1
  - @cotal-ai/workspace@0.239.1
  - @cotal-ai/seat@0.239.1

## 0.239.0

### Minor Changes

- 013ec99: Put a managed agent to sleep and wake it again without ending its lifecycle. The commands use the same target and authority as `stop`. Sleep checks when a user-auth agent's credential will expire before it stops the process.

### Patch Changes

- 013ec99: A stopped agent can be started again in the same conversation without restarting the computer. Each run of an agent gets a systemd scope on Linux, a launchd job on macOS or a job object on Windows of its own. Before the agent starts again, the Manager ends what earlier runs left there and checks that nothing is left. If it cannot check, the agent stays stopped and the refusal says what is missing. Work handed to another service on the computer may still be running.
- 013ec99: Managed Hermes agents can sleep and wake with all their conversations on Linux and macOS. Their private profile survives restarts, and wake refuses if the Manager's recorded profile cannot be reopened.
- 013ec99: Managed Jcode agents on Linux and macOS can sleep and wake in the same conversation. Crash recovery and wake attach the seat's recorded Jcode session and refuse if it cannot be verified. Ordinary sleep requires the Jcode terminal view to be closed by running the seat headless.
- 013ec99: A supported managed agent keeps its identity and conversation after an unexpected stop. An explicit restart reopens the saved conversation without replaying interrupted workflow turns.
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9d0fc8d]
- Updated dependencies [b5d5e5d]
- Updated dependencies [013ec99]
  - @cotal-ai/seat@0.239.0
  - @cotal-ai/workspace@0.239.0
  - @cotal-ai/core@0.239.0

## 0.238.0

### Patch Changes

- d2bd210: A Manager that starts again takes back the agents it left running. When it could not read one of their records, or the folder that holds them, it did not look again until its next start, and the agent ran on without appearing in the list. It now tries again after a growing pause of up to five minutes, and says the same error once.
- Updated dependencies [5c8b17f]
- Updated dependencies [a8130b6]
- Updated dependencies [15a432d]
- Updated dependencies [de95c84]
  - @cotal-ai/workspace@0.238.0
  - @cotal-ai/core@0.238.0
  - @cotal-ai/seat@0.238.0

## 0.237.0

### Patch Changes

- 91197f6: `cotal spawn` in a terminal now runs the Claude Code inside the Claude desktop app, or the Codex inside the ChatGPT desktop app, when no command is installed. `cotal up -f` starts such agents too, and `cotal status` counts the program as there. An installed command always comes first. On Windows, the ChatGPT app isn't used.
- 4758407: When an agent can't take a `once` task because its startup did not show channels on, the error now says that the agent does not keep running. The `role` parameter of `cotal_spawn` says which roles you can hand on.
- dcdffee: A Manager that takes back the agents of an earlier Manager now stops an agent whose sign-in service answers that it is revoked, retired, superseded or unknown. It kept such an agent running and asked again about it, at most once an hour. The agent's record stays until its exit is proved, so a failed stop is tried again.
- Updated dependencies [e7b2833]
- Updated dependencies [fbc869c]
- Updated dependencies [91197f6]
- Updated dependencies [d2c72bd]
- Updated dependencies [760c568]
- Updated dependencies [e910333]
- Updated dependencies [039c4e5]
  - @cotal-ai/core@0.237.0
  - @cotal-ai/workspace@0.237.0
  - @cotal-ai/seat@0.237.0

## 0.236.1

### Patch Changes

- @cotal-ai/core@0.236.1
  - @cotal-ai/seat@0.236.1
  - @cotal-ai/workspace@0.236.1

## 0.236.0

### Minor Changes

- e9965e6: If Codex isn't installed, agents in your spaces now run the one inside the ChatGPT desktop app, on macOS and Linux. The app must be installed for all users, which is `/Applications` on macOS. If the Codex row under **Agent apps** in the Cotal desktop app says that you aren't signed in, choose **Sign in** there.
  
  - An installed `codex` command always comes first. With `COTAL_CODEX_BIN` set, the app's Codex isn't used.
  - `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
  - After an update of Codex in the same place, a launch is checked against the models of the new one.
- 3978317: Managers with a long credential history can start faster on repeat boots. The Manager checks its local copy against the broker before using it, and reads the full history if the copy cannot be verified.

### Patch Changes

- b9fef34: A manager checks an agent's enrollment request before it saves it. A request that can't be sent no longer leaves a saved one behind that keeps the agent's name from being used.
- a5cdbd9: An agent started from a file is listed by its name. A file in the persona catalog counts as that catalog persona, also when it is given by its path.
- a647e3d: `cotal down --preserve-state` keeps the agents that a manager is bringing back after a crash. When a manager starts after a crash, it brings back the agents the crashed one left, one after another. A preserving stop that began during this retired the agents whose turn had not come, and it left one whose process was starting running and unsaved. The stop now waits until each of them has had its turn, then saves and stops them. If the manager is stopped or fails before that, it refuses the waiting stop. A stop that begins after such a failure saves only the agents this manager has, as before.
- 64f67a1: An update of the background service is no longer blocked by a restart request that a Manager refused. When a Manager with more than 50 agents did not answer for a while, the background service asked it to prepare a restart, and the Manager refused. The service could not take that request back, so its updates were refused with "another lifecycle operation holds a hosted Manager" until that Manager restarted.
- ac542c8: Managers wait longer before checking released agents that the service cannot validate. A rate limit pauses checks for all released seats.
- b04ec7a: An agent with a restart policy survives a manager that is stopped while it brings agents back. When a manager starts after a crash, it restarts the agents the crashed one left. If it was stopped at that moment, it refused the restart it was working on and also dropped that agent's restart record, so the next manager ended the agent instead of restarting it. The record is kept now.
- Updated dependencies [e9965e6]
- Updated dependencies [a5cdbd9]
- Updated dependencies [436444d]
- Updated dependencies [90ed26d]
- Updated dependencies [3978317]
  - @cotal-ai/workspace@0.236.0
  - @cotal-ai/core@0.236.0
  - @cotal-ai/seat@0.236.0

## 0.235.0

### Minor Changes

- db33f59: Each agent now has its own list of skills, and you can change the list while the agent runs. `cotal library` shows, checks and adds skill packages, and `cotal agent selection <agent>` adds a skill, changes its version, switches it off or chooses an Operating Model. The change takes effect between turns, and Cotal says a skill is gone only when the application's own list no longer shows it. Your own skills stay as they are. An application that cannot change its skills while it runs asks for a restart of the agent. The list survives sleep and restart, so a skill you switched off stays off. `stacks: [coding]` in an agent file keeps working.
- ea289f5: If Claude Code isn't installed, agents in your spaces now run the copy inside the Claude desktop app, on Windows, macOS and Linux. Open **Code** in the Claude app once so that it downloads Claude Code, then choose **Sign in** for Claude Code under **Agent apps** in the Cotal desktop app.
  
  - An installed `claude` command always comes first.
  - `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
  - The Claude app replaces its copy when it updates. If that happens in the moment a new agent's program starts, the error says so, and starting the agent again runs the new one.

### Patch Changes

- 4d4a630: When an accepted agent start fails, its result now also names the cause, where the manager knows one, as one fixed word, such as `launch-error` or `ended-in-start`, in an entry of `details` with the kind `ai.cotal.manager.start-failed`. The sentence for the person is unchanged. A very long one goes out without the cause.
- ea3c496: On Windows, Cotal no longer offers to install agent apps that your spaces can't use there. **Agent apps** now says that Cotal can't run Jcode agents on Windows, and that Hermes agents run only in a terminal there. A Manager on Windows lists both as unavailable with that reason, also when they are installed, so nobody picks one for a new agent and sees it fail.
- 8752ba9: When all terminal sessions of a Manager are in use, it now ends sessions whose viewer has lost its connection and not come back, so the next attach finds a place. Before, such a session could hold its place until the agent or the Manager stopped. The agent keeps running, and a viewer that is connected keeps its session. A viewer that comes back in the moment its session ends can attach again.
- Updated dependencies [db33f59]
- Updated dependencies [ea3c496]
- Updated dependencies [120f035]
- Updated dependencies [ea289f5]
- Updated dependencies [49349e7]
- Updated dependencies [6b64741]
- Updated dependencies [f4006bb]
  - @cotal-ai/core@0.235.0
  - @cotal-ai/workspace@0.235.0
  - @cotal-ai/seat@0.235.0

## 0.234.0

### Patch Changes

- fb8eeae: If a connection interruption causes an access record scan to miss records, Cotal now reports an error instead of returning an incomplete list.
- 58f4b73: On Windows, a Codex agent gets your saved Codex sign-in through a link, and for most accounts Windows allows one only when Developer Mode is on. When Windows confirms that it won't allow the link, Cotal now refuses the agent and says why. A start through the Manager is refused before the agent is created. Before, the agent was created and then ended with `EPERM: operation not permitted, symlink`. Cotal changes no Windows setting. The Codex plugin for your own conversations needs no such link.
  
  A Manager whose agents start on another computer no longer asks its own computer whether Windows allows the sign-in link there. The other computer checks that itself.
- fd4f16e: Takes in the published security fixes of the npm packages Cotal uses: MCP SDK 1.32.3, `zod` 4.6.7, `ws` 8.23.4 and `semver` 7.8.6. In Claude Code and Codex, arguments that don't fit the input schema of a `cotal_*` tool are now refused in plain words, such as `Unrecognized key: "owner"`, instead of a JSON list. An agent that was already running shows this after its next start.
- a8f2cc5: When an update or a move of Cotal stopped partway, the message for a refused new agent says what to do for each: after an update, run the Cotal installer again. After a move, run `cotal daemon repair` and apply the plan it shows. That plan is for finishing the move or going back to the previous background service, and it says when it couldn't confirm either.
- d5f1bfd: One damaged workflow journal no longer keeps a restarted manager from taking back the other runs. The manager reads each run's journal before it takes any run back. A run with a record missing before the last one, or with a record that is not a journal record in a format the manager knows, now stays parked and is named in the manager's log. Before, the first such journal ended the whole scan on every start, and none of the running workflows continued.
- Updated dependencies [fd4f16e]
- Updated dependencies [026ce86]
- Updated dependencies [0dfd0fd]
- Updated dependencies [d5f1bfd]
  - @cotal-ai/workspace@0.234.0
  - @cotal-ai/core@0.234.0
  - @cotal-ai/seat@0.234.0

## 0.233.0

### Minor Changes

- cafb738: Claude Code agents without a terminal, which is how they run on Windows, can now start with Full access. Allow it once on each computer with `cotal host full-access allow`: it shows Claude Code's whole warning and what your answer covers, and takes a yes that you type. Until you decide, agents and workflow runs of that computer can start such agents, and a start by a person is refused with that command. `cotal host full-access never` refuses everybody, and `reset` goes back.
  
  Such an agent doesn't start in a folder whose own Claude Code settings limit what an agent may do, unless you accepted that folder in Claude Code.

### Patch Changes

- bc82ae3: `cotal down --preserve-state` no longer refuses with "unmanaged endpoints are live" because of an agent the manager holds asleep.
- 7ffc212: When the Manager cannot recover an agent after a crash, its log and the recorded reason no longer say "Pi" for a Codex, OpenCode or other agent. They speak of the agent's session recovery or crash loop without naming a program.
- Updated dependencies [cafb738]
- Updated dependencies [5ad5d54]
  - @cotal-ai/core@0.233.0
  - @cotal-ai/workspace@0.233.0
  - @cotal-ai/seat@0.233.0

## 0.232.1

### Patch Changes

- Updated dependencies [882eac8]
- Updated dependencies [ca3528d]
  - @cotal-ai/core@0.232.1
  - @cotal-ai/workspace@0.232.1
  - @cotal-ai/seat@0.232.1

## 0.232.0

### Patch Changes

- e9fdbc0: Claude Code conversations can be listed and reopened on systems that give every user a private group, such as Ubuntu.
  
  Claude Code makes its project folder writable by the user's group there, and the launch refused every such folder. The Manager now applies the rule it has for other local folders: the user's own private group is accepted, read again for each launch. A folder its group can write is still refused when that group has another member or the folder has an extended access list. So is a folder of another owner, or one that every account can write. A refused launch says why, and for a refused list the Manager's log does. When an agent reopens its own conversation, the file of that conversation still has to be writable only by its user. A crashed agent still comes back only where its runtime can prove that the old run ended.
- Updated dependencies [737ed99]
- Updated dependencies [e9fdbc0]
  - @cotal-ai/core@0.232.0
  - @cotal-ai/workspace@0.232.0
  - @cotal-ai/seat@0.232.0

## 0.231.0

### Patch Changes

- 2be9634: A remote Manager that starts in a space at the same moment as another Manager could stop with "a concurrent registration for endpoint "manager" took the governance slot first". A remote Manager that loses the slot before it publishes its spec now reads the registration again and tries again, within the 15 seconds it already had for a registration in progress. Other Managers still stop. Core throws this refusal as the new `GovernanceSlotCasLost`, still with the code `conflict`.
- Updated dependencies [b4c93cc]
- Updated dependencies [2be9634]
  - @cotal-ai/workspace@0.231.0
  - @cotal-ai/core@0.231.0
  - @cotal-ai/seat@0.231.0

## 0.230.0

### Patch Changes

- 1575ff8: `cotal doctor auth` and `cotal manager seats` no longer fail when the Manager record of another space on this computer is damaged. That space is listed as unknown, with its folder, and the rest of the report is printed. Both commands now ask only the Manager the folder records, so another Manager that serves the same space is not reported in its place. Looking for the Managers no longer moves a record from its older place or removes a registration.
- 35571ae: A manager that cannot read its note of interrupted workflow runs now leaves the file in place and logs why. Before, it took the file for an empty one: the next start deleted it, or the next interrupted run replaced it, and the runs it named were no longer continued on their own.
- Updated dependencies [1575ff8]
  - @cotal-ai/workspace@0.230.0
  - @cotal-ai/core@0.230.0
  - @cotal-ai/seat@0.230.0

## 0.229.1

### Patch Changes

- 18eb69c: `cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the Manager, the delivery and feedback servers, the workflow engine or the computer service. With an installed extension that adds a command of its own, such as `linear`, they load all of these as before.
- Updated dependencies [6b2d7bc]
- Updated dependencies [66d4bb2]
  - @cotal-ai/seat@0.229.1
  - @cotal-ai/core@0.229.1
  - @cotal-ai/workspace@0.229.1

## 0.229.0

### Patch Changes

- 7d19386: Claude Code agents start on Windows. Cotal used to launch Claude's terminal there and wait for a startup question that Claude draws differently on Windows, so no agent started in a folder that was new to Claude. A managed agent now runs without that terminal, can start in Ask, Auto-approve edits, Auto or Plan, and sends its permission requests to its owner. It starts in a folder you have trusted in Claude Code. For any other folder the launch says what to do. `--opt seat-mode=interactive` keeps the terminal.
  
  A structured Claude Code session, on Linux too, can now start with a prompt, a once task or a copy of an earlier conversation, and takes turns from workflows. On Linux it can also start with a first command. Its permission mode is read from Claude Code each time you look, and a mode Claude Code does not confirm is no longer shown as set. It joins without the wait of about half a minute that it used to add.
- Updated dependencies [e6a4673]
  - @cotal-ai/seat@0.229.0
  - @cotal-ai/core@0.229.0
  - @cotal-ai/workspace@0.229.0

## 0.228.1

### Patch Changes

- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.
- 28f485c: On Windows, stopping an agent no longer fails, or leaves some of its programs running, because one of them started or ended at that moment.
- Updated dependencies [be910f8]
- Updated dependencies [9aac466]
- Updated dependencies [43fc42c]
- Updated dependencies [28f485c]
  - @cotal-ai/core@0.228.1
  - @cotal-ai/workspace@0.228.1
  - @cotal-ai/seat@0.228.1

## 0.228.0

### Patch Changes

- ee2389d: Files sent on channels work again by themselves after the broker stopped answering for a few seconds. Such a pause could leave the delivery daemon serving messages but no files until the Manager's next regular credential renewal, which runs every six hours. The Manager now asks the daemon every 30 seconds, and renews the credentials after two answers in a row that the daemon stopped serving files because of its lease.
- Updated dependencies [ee2389d]
- Updated dependencies [f974793]
  - @cotal-ai/workspace@0.228.0
  - @cotal-ai/core@0.228.0
  - @cotal-ai/seat@0.228.0

## 0.227.1

### Patch Changes

- @cotal-ai/core@0.227.1
  - @cotal-ai/seat@0.227.1
  - @cotal-ai/workspace@0.227.1

## 0.227.0

### Patch Changes

- Updated dependencies [e212804]
- Updated dependencies [3dd94b1]
- Updated dependencies [0ceaf10]
- Updated dependencies [7c58647]
  - @cotal-ai/workspace@0.227.0
  - @cotal-ai/core@0.227.0
  - @cotal-ai/seat@0.227.0

## 0.226.0

### Patch Changes

- 9f4407f: Interactive managed Claude Code agents now wake from idle messages when Channels are unavailable. The connector uses one command-module or Channel wake per delivery, and a reported input-screen start fails with a specific remedy when neither path is available. Structured headless seats keep using their own incoming-message prompt path.
- b559c93: Static managed seats on connector builds that declare support now send self lifecycle and workflow-turn calls directly to the Manager that launched them.
  
  New credentials replace the six baseline self class routes with exact instance routes, while old class-only credentials retain their existing behavior.
- Updated dependencies [9f4407f]
- Updated dependencies [b559c93]
  - @cotal-ai/core@0.226.0
  - @cotal-ai/workspace@0.226.0
  - @cotal-ai/seat@0.226.0

## 0.225.0

### Patch Changes

- Updated dependencies [cb082b4]
  - @cotal-ai/workspace@0.225.0
  - @cotal-ai/core@0.225.0
  - @cotal-ai/seat@0.225.0

## 0.224.7

### Patch Changes

- Updated dependencies [ccfecbc]
  - @cotal-ai/core@0.224.7
  - @cotal-ai/workspace@0.224.7
  - @cotal-ai/seat@0.224.7

## 0.224.6

### Patch Changes

- 3e2e6bb: A space stays connected more reliably over a slow network. Renewing its credentials now has 30 seconds instead of 10.
- ee56490: A space connects sooner over a poor network. When the connection a start uses goes silent or becomes very slow, the start now moves to a new one instead of waiting on the old one.
- Updated dependencies [6d074e1]
  - @cotal-ai/core@0.224.6
  - @cotal-ai/workspace@0.224.6
  - @cotal-ai/seat@0.224.6

## 0.224.5

### Patch Changes

- 74d35e0: `cotal stop`, `cotal input` and `cotal attach` answer correctly in three cases they got wrong. When the manager's answer to the name lookup is lost, the command now says the request was not sent and exits 2; `stop` and `input` exited 3, as if something might have happened. An agent that was renamed is found by the name the roster shows. With `--on <instance>`, the command takes the agent that manager runs, even when an agent elsewhere shows the same name.
- 396c91c: Running agents remain manageable after a hosted Manager update when their original launch used imperative connector options.
  
  Released-seat adoption keeps authority, identity, privacy, integrity and ACL checks, but defers launch-option completeness until a process relaunch is requested. The machine daemon names any seat that is still awaiting adoption in its local warning.
- Updated dependencies [98ec88b]
- Updated dependencies [e44289b]
- Updated dependencies [74d35e0]
  - @cotal-ai/core@0.224.5
  - @cotal-ai/workspace@0.224.5
  - @cotal-ai/seat@0.224.5

## 0.224.4

### Patch Changes

- @cotal-ai/core@0.224.4
  - @cotal-ai/seat@0.224.4
  - @cotal-ai/workspace@0.224.4

## 0.224.3

### Patch Changes

- d1556c8: A space comes online on a connection where the sign-in service answers slowly. A Manager's start gave up when its sign-in proof took longer than 30 seconds, and the next start began again from nothing. It now waits up to 50 seconds. Any other request that asks for a proof still starts with the default of 30 seconds, and `COTAL_IDP_TIMEOUT_MS` still sets both.
- Updated dependencies [464d1f0]
- Updated dependencies [d1556c8]
  - @cotal-ai/core@0.224.3
  - @cotal-ai/workspace@0.224.3
  - @cotal-ai/seat@0.224.3

## 0.224.2

### Patch Changes

- 72700c6: A space's start no longer ends because one display text was slow to save. The Manager now puts that text in its first roster record instead of writing it separately.
- @cotal-ai/core@0.224.2
  - @cotal-ai/seat@0.224.2
  - @cotal-ai/workspace@0.224.2

## 0.224.1

### Patch Changes

- 5717720: A computer on a connection that stalls now and then connects to its spaces sooner. At each start the Manager reads its contracts from the space, and one read that got no answer in time ended the whole start, so the next one began again. It now asks again, and starts no further attempt after a minute. A read that fails for another reason is not asked again.
- 9560344: A computer on a slow connection no longer drops out of its spaces because its Manager is restarted over and over. The background service stops a start that shows no progress for 90 seconds, but it did not recognise the Manager's progress lines, because each one starts with the time. So it stopped every start after 90 seconds, however far it had come, and the next one began again. It now counts those lines, and a start that keeps making progress is left to finish. A start that shows nothing new for 90 seconds is still stopped.
- Updated dependencies [5717720]
  - @cotal-ai/core@0.224.1
  - @cotal-ai/workspace@0.224.1
  - @cotal-ai/seat@0.224.1

## 0.224.0

### Minor Changes

- 7e0bb8b: The `artifacts` endpoint runs a command only for the member that published it, as the broker states it. Each space that serves files gets a second NATS account for the requests. Agents and their credentials do not change. A space that already serves files on a broker started by `cotal up` needs `cotal down`, then `cotal up --serve artifacts`, once after the update: until then files are not served, and everything else is. A standalone broker on the full account resolver takes the account while it runs. **A root that holds no system signing seed, as one created before 0.97 may, stops serving files: registering ends the credentials issued before, which it cannot do.** On a broker with one space, `cotal down`, then `cotal up --rotate-sys --serve artifacts` gives it one. Earlier full backups cannot be restored after that rotation, so take a new `cotal backup`. The broker has to be nats-server 2.12.6 or later. A host that writes the broker's configuration itself calls `requestAccountFor` and preloads the account it returns, and gives `bootstrapDaemonEndpoint` the system signing seed. An earlier release still serves the space, without this check.

### Patch Changes

- Updated dependencies [7e0bb8b]
  - @cotal-ai/core@0.224.0
  - @cotal-ai/workspace@0.224.0
  - @cotal-ai/seat@0.224.0

## 0.223.1

### Patch Changes

- b4603d0: An agent's next workflow turn now arrives as soon as its ask answer is accepted. The Manager retires only the matching ask relay while preserving later attempts and checkpoint relays.
- @cotal-ai/core@0.223.1
  - @cotal-ai/seat@0.223.1
  - @cotal-ai/workspace@0.223.1

## 0.223.0

### Patch Changes

- 1e6ed18: When a sleeping agent's presence keeper cannot be shut out, the refused wake or stop says what failed.
  Before, it quoted the endpoint registration barrier: a barrier that retries, a gate that stays
  frozen, or a delivery daemon to start while that daemon was running and had refused. The registration
  barrier's own refusals keep their words.
- 81f374e: A manager that holds the space's signing key now issues agent access for the space's plugin channel setting. Spawns and chat sessions read the record before they mint and refuse when it cannot be read, and a workflow run reads it before it mints its mediator credential. Renewing a static agent's credential keeps the setting it was first issued with, while re-signing a run's mediator credential follows the current record; a periodic run renewal that cannot read the record logs that and keeps the credential it has. A persona definition mints no agent credential. When it has to fit its definer's grant, the read access it would get (`allowSubscribe`, or `subscribe` where that list is empty) and its post list are bounded under the record, and it is refused when the record cannot be read. A definition that names no channel, capability or `endpoints` field needs no grant, and an exempt definer on a static space is not bounded. A saved persona is not a grant, and a spawn refuses one that is invalid at use. A holder liveness check with a retry wait checks its deadline on the monotonic clock before each credential an attempt mints and before each `principalLiveness` request; a read already started may continue through its connection and KV work. A final lease diagnosis that reads the lease now reads the space's plugin channel setting first, so a refusal can arrive one bounded record read later than before. When the delivery daemon refuses the query, the refusal gives its reason and the final lease diagnosis. When no usable reply came back or no query was sent, the refusal also says which, reports the lease read before the last attempted query, when there was one, apart from the final reading, keeps any earlier reading when the final diagnosis does not finish, and does not conclude that the daemon is unreachable. `@cotal-ai/core` now exports `withLegacyPluginChannelDeny`, and `@cotal-ai/workspace` exports `readScopedPluginChannelState`. Nothing switches plugin channels on.
- 5875ecb: A computer on a slow connection reconnects to its space sooner, for example just after it wakes from sleep. At each start the Manager reads every credential row it has kept, and it said nothing while it read. The background service took a slow read for a hung start and stopped it after 90 seconds, so the next start began the read again. The Manager now reports how many rows it has read, and the background service lets a read that keeps moving finish. A read that receives nothing for 90 seconds is still stopped.
- Updated dependencies [ce8cd2e]
- Updated dependencies [1e6ed18]
- Updated dependencies [81f374e]
- Updated dependencies [5875ecb]
  - @cotal-ai/core@0.223.0
  - @cotal-ai/workspace@0.223.0
  - @cotal-ai/seat@0.223.0

## 0.222.0

### Patch Changes

- 2156ac9: `cotal service stop <name> --instance <id> --abandon-stop <request-id> --yes` gives up a stop that a manager started on its own never confirmed, for example because it was killed while stopping. Before, `start`, `stop`, `restart` and `remove` all refused that manager with no command to recover it. Each refusal now names the request ID and this command. It refuses while the manager or the command that sent the stop still runs, and warns that the stop's outcome is not confirmed.
- 77493eb: A failed wake no longer says that the agent's process is running and should be left alone, and then
  that it has exited. When the woken process does not join in time, the reply is `<name> did not join
  the mesh within <n>ms; its process has exited and it stays asleep`. The reply's cause, which can
  quote the process's last output, is now cleaned of control characters and cut at 300 characters.
- 231adf2: When an agent's name is still reserved after its despawn, a refused spawn now quotes the latest attempt to free it, and the manager logs why that attempt failed. Before, an attempt that failed before it reached the sign-in service left no trace, and the refusal kept quoting the first attempt's error.
- 0695e12: A manager on a slow link now switches its busy connections to a renewed credential. Before, a connection that always had a request in flight never took the new credential, logged a line about it every 6 seconds, and was closed by the broker when the old one expired. The manager now holds new requests briefly after a busy try, lets those in flight finish, and then reconnects. A held request keeps its own timeout, and fails unsent if that runs out first. Tries that fail in a row for the same reason log it once, with the connection's duty and, when it is busy, how many requests were in flight. The sweep of elapsed turns also runs one pass at a time, so passes no longer pile up on a slow link.
- 890024b: A workflow turn whose answer was never saved now ends. When an agent answered in time but the manager restarted, or its save was refused, before the answer was recorded, the turn stayed pending for good: the manager read it again every 5 seconds, and every later manager with the same ID picked it up. The agent can still retry for five minutes past the deadline. After that the manager records the turn as `uncertain`, with the reason, and stops reading it. A run sees the catchable `L4003`.
- Updated dependencies [2250445]
- Updated dependencies [07c140d]
- Updated dependencies [bd6e946]
- Updated dependencies [fea3f61]
- Updated dependencies [34a1a54]
- Updated dependencies [0695e12]
- Updated dependencies [ebaec0a]
  - @cotal-ai/workspace@0.222.0
  - @cotal-ai/core@0.222.0
  - @cotal-ai/seat@0.222.0

## 0.221.0

### Patch Changes

- @cotal-ai/core@0.221.0
  - @cotal-ai/seat@0.221.0
  - @cotal-ai/workspace@0.221.0

## 0.220.0

### Minor Changes

- 1f37847: A delivery credential's plugin channel stream rows now follow the space's plugin channel record, read immediately before the mint. No shipped path switches plugin channels on. A change that adds one must first fence credential issuance and renewal, including a mint already in progress, and must make every other change of that record, a restore included, take the same fence or be refused. `cotal up`, the Manager's renewal and an online `cotal doctor auth --fix` read the record before they mint, and a record that cannot be read stops the mint and keeps the current credential. An offline `doctor auth --fix` and `cotal deliver --dev-mint` read no record.
  
  Breaking: `remintDaemonCreds(root, space, store, record, opts?)` takes a required `record` argument, either `{ servers, tls }` or `{ recordUnread: true }`. Any other value renews nothing.
  
  The read uses a copy of the delivery credential, without the plugin channel rows, that lives at most 60 seconds and is never stored.

### Patch Changes

- Updated dependencies [1f37847]
- Updated dependencies [57572ef]
- Updated dependencies [52c5bf2]
- Updated dependencies [4fd3bac]
  - @cotal-ai/workspace@0.220.0
  - @cotal-ai/core@0.220.0
  - @cotal-ai/seat@0.220.0

## 0.219.1

### Patch Changes

- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
  - @cotal-ai/core@0.219.1
  - @cotal-ai/workspace@0.219.1
  - @cotal-ai/seat@0.219.1

## 0.219.0

### Patch Changes

- Updated dependencies [36573cf]
- Updated dependencies [8a68caf]
- Updated dependencies [1f58e59]
- Updated dependencies [1e6a93f]
  - @cotal-ai/core@0.219.0
  - @cotal-ai/workspace@0.219.0
  - @cotal-ai/seat@0.219.0

## 0.218.0

### Patch Changes

- Updated dependencies [d71a2aa]
- Updated dependencies [8097574]
  - @cotal-ai/core@0.218.0
  - @cotal-ai/workspace@0.218.0
  - @cotal-ai/seat@0.218.0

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

### Patch Changes

- Updated dependencies [22d0396]
  - @cotal-ai/core@0.217.0
  - @cotal-ai/workspace@0.217.0
  - @cotal-ai/seat@0.217.0

## 0.216.0

### Patch Changes

- @cotal-ai/core@0.216.0
  - @cotal-ai/seat@0.216.0
  - @cotal-ai/workspace@0.216.0

## 0.215.0

### Minor Changes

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
- ef57b3a: On Windows, an update that keeps your running agents going no longer lets a new agent start in their Manager until the update finishes.
  
  The background service asks each hosted Manager to hold new seats, all at once, before it stops. A Manager that cannot is named and the update keeps today's refusal. The next service releases the hold when it adopts the Managers. If setup stops partway, a new agent is refused with a sentence that says the update didn't finish and to run the installer again.

### Patch Changes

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
  - @cotal-ai/seat@0.215.0

## 0.214.0

### Patch Changes

- Updated dependencies [987541f]
  - @cotal-ai/core@0.214.0
  - @cotal-ai/workspace@0.214.0
  - @cotal-ai/seat@0.214.0

## 0.213.2

### Patch Changes

- Updated dependencies [f1b7f41]
- Updated dependencies [d72df61]
  - @cotal-ai/core@0.213.2
  - @cotal-ai/workspace@0.213.2
  - @cotal-ai/seat@0.213.2

## 0.213.1

### Patch Changes

- 384f3c5: An attached terminal is now told when the seat was despawned rather than when it exited on its own. Stopping a seat kills its pty, and the attach bridge reported that exit as the agent's own, so `cotal attach` ended with `process-exit` for a despawn and for a child reaped because its parent left. The manager now records what the exit means before causing it.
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
- Updated dependencies [39bc23e]
- Updated dependencies [8f5e1a6]
  - @cotal-ai/core@0.213.1
  - @cotal-ai/workspace@0.213.1
  - @cotal-ai/seat@0.213.1

## 0.213.0

### Patch Changes

- Updated dependencies [dac9ca7]
- Updated dependencies [04b545b]
- Updated dependencies [45a5a0b]
- Updated dependencies [f8873a2]
  - @cotal-ai/core@0.213.0
  - @cotal-ai/workspace@0.213.0
  - @cotal-ai/seat@0.213.0

## 0.212.0

### Patch Changes

- 05252ef: A Manager now writes each session's ledger row under its own serving instance, and its session-ledger credential may no longer write another Manager's row. The credential held a one-token `session.*` grant, so any Manager in a space could overwrite any session's row, a peer's included. It is now also pinned to `session.<instanceId>.*` for the instance it was minted for, and the profile refuses to mint without that pin. The pin comes from the registration's own instance rather than from any new request field, and the one-token grant stays beside it while the unscoped key is still in use, so a Manager of an earlier release keeps working against an updated auth service. The session claim the exchange stamps carries the row's own serving instance rather than the caller's, so the callout re-checks the same row the exchange read.
- Updated dependencies [beeea77]
- Updated dependencies [05252ef]
  - @cotal-ai/core@0.212.0
  - @cotal-ai/workspace@0.212.0
  - @cotal-ai/seat@0.212.0

## 0.211.3

### Patch Changes

- Updated dependencies [933fd47]
  - @cotal-ai/core@0.211.3
  - @cotal-ai/workspace@0.211.3
  - @cotal-ai/seat@0.211.3

## 0.211.2

### Patch Changes

- 3eb96a9: A Manager now publishes the anchors of its session signing keys in its own service status, as `sessionAnchors`. The first anchor is in the status the registration writes, and a renewed key signs only after its anchor is written there. If that write fails, the current key keeps signing until its window ends. Core keeps the stored anchors through supervisor writes and through instance writes that name none, within one process epoch. Nothing reads the field yet.
- 3955078: On a user-auth space, the exchange now verifies a presented session grant against the signing anchors the serving Manager publishes in its service status, and takes the session's holder from the signed grant. A session row rewritten to name another owner no longer issues a bearer for a Manager that publishes anchors. Restart each Manager after updating. A Manager that has not restarted since updating publishes none and is still decided on the row alone. A later minor release removes the row-only path. A Manager now throws instead of signing a grant under a key whose anchor its status does not carry.
- Updated dependencies [c6bea2f]
- Updated dependencies [98a28ff]
- Updated dependencies [41a52a1]
- Updated dependencies [0eff7a2]
- Updated dependencies [3eb96a9]
- Updated dependencies [d62340c]
- Updated dependencies [3fc07ff]
  - @cotal-ai/core@0.211.2
  - @cotal-ai/workspace@0.211.2
  - @cotal-ai/seat@0.211.2

## 0.211.1

### Patch Changes

- @cotal-ai/core@0.211.1
  - @cotal-ai/seat@0.211.1
  - @cotal-ai/workspace@0.211.1

## 0.211.0

### Patch Changes

- Updated dependencies [0a87edb]
- Updated dependencies [7a4c1be]
- Updated dependencies [e7f2c9f]
  - @cotal-ai/core@0.211.0
  - @cotal-ai/workspace@0.211.0
  - @cotal-ai/seat@0.211.0

## 0.210.0

### Minor Changes

- 773f5f9: A computer's owner can use the dedicated `agent-apps` scope to read installed harness versions from its hosted Manager. The read checks the running service and does not check sign-in or change any applications.

### Patch Changes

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
  - @cotal-ai/seat@0.210.0

## 0.209.0

### Minor Changes

- 10cf0e7: Let a dedicated Linux Manager share one OpenCode 2 server for self-contained assignments that use only direct Cotal tools. Each worker keeps its own mesh identity and native conversation.

### Patch Changes

- Updated dependencies [10cf0e7]
  - @cotal-ai/core@0.209.0
  - @cotal-ai/workspace@0.209.0
  - @cotal-ai/seat@0.209.0

## 0.208.0

### Minor Changes

- ba56fe0: Let a dedicated Linux Manager run private OpenCode 2 coding workers without terminal viewers. Ordinary Managers keep their terminal viewers. When an older preserved seat has no session record, recover its original conversation after exit or refuse to start it.

### Patch Changes

- Updated dependencies [a9168b0]
- Updated dependencies [ba56fe0]
- Updated dependencies [9d53c6a]
- Updated dependencies [3321862]
- Updated dependencies [2dfb6eb]
- Updated dependencies [3f28695]
  - @cotal-ai/core@0.208.0
  - @cotal-ai/workspace@0.208.0
  - @cotal-ai/seat@0.208.0

## 0.207.0

### Minor Changes

- 4545803: Add session rename and temporary MCP connection controls to supported OpenCode 2 seats, including browser sign-in on local static-auth seats. Let the Manager fork an idle local session named with `--resume` using the same snapshot path as the saved-session picker.

### Patch Changes

- a2bd344: A Manager that cannot take back a released agent when it starts leaves that agent running and keeps its record for a later start. It ends the agent's remaining processes only when the agent's custodian has exited or the agent's exit is recorded.
- 34053f8: Upgrade running interactive Claude Code seats to a new connector version in place without restarting Claude Code or dropping the MCP connection.
  
  Splits the interactive Claude Code seat process into a resident supervisor (`dist/mcp.cjs`) and a swappable worker (`dist/mcp-worker.cjs`) loaded from a verified private copy of the installed seeded version, preserves the authenticated `0600` control socket and `COTAL_CONTROL_KEY` across swaps, enforces strict permission-owner binding, retired hook-reply discard, and negotiated `claude/channel` capability equality, and triggers live connector upgrades for adopted Claude Code seats from the Manager.
- 8f40ec2: A Codex agent started on this version or later moves to the newer connector when an updated Manager takes it over, without restarting Codex or losing its turn. An agent started on an earlier version keeps the connector it started with.
- 7203267: A hosted Manager that holds custodied seats or sleeping seats moves onto an updated runtime together with its active workflows, without ending a seat or losing workflow progress.
  
  The machine daemon checks the replacement's installed entry and its sign-in before it releases anything. Custodied seats are released to the replacement, which adopts them and retries in the background. An active workflow is handed over between two effects and resumes on the replacement at its next step.
- 1f4d102: On Linux, agents that a background-service Manager hands over when it stops on its own now keep running until the next Manager of the same instance takes them back, instead of stopping ten minutes later. A Manager that crashes or is killed still leaves its agents to stop after ten minutes.
- 1f4d102: A Manager's normal stop now confirms, for each agent kept running under its custodian, whether the custodian holds it for the next Manager, and reports the counts when it exits.
- 1f4d102: On Linux, `cotal manager seats --stop-held <seat-id>` ends one agent that a background-service Manager handed to its custodian. A Manager that starts after an owner revoked or retired an agent's lifecycle ends that agent at start.
  
  `--stop-held` asks for confirmation, or takes `--yes`. It ends the agent's process only and leaves its credentials and authority for that Manager's next start to retire. Until then `cotal manager seats` lists the agent as ended, and its JSON rows carry `instanceId`, `lifecycleUid` and `releasedAt`. `cotal doctor auth` lists held and ended agents and says when it cannot read the custody store.
- 2e29a61: An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.
- d3239b7: A Codex agent preserved before its session pointer was recorded resumes its existing conversation when one rollout in the agent's own Codex folder matches the agent's working folder and was written after the agent's recorded start. An OpenCode agent preserved before its session pointer was recorded copies its database files into a new per-lifecycle store after source exit is proved and resumes when one session matches in its event log or copied store. With none, more than one, or a check failure, Codex and OpenCode agents are not resumed and the refusal names the cause. A Claude Code agent preserved before its session pointer was recorded resumes its existing conversation when one session matches in Cotal's own events log for that seat, and resumes in a new conversation while logging the cause when none matches. `@cotal-ai/core` exports `namedSeatHomeDir`, the folder a named agent's private home is kept under.
- f09ab1c: A stop of an in-process terminal seat on Linux ends the processes the seat started, not only its launcher. The stop records the launcher and the processes below it, signals each recorded process alone with SIGTERM and then SIGKILL after the grace period, and frees the seat's name only when every recorded process has ended. When some have not ended within the Manager's stop limit, the despawn answers with the count and keeps the name, and a repeated despawn tries again over the same processes. A process whose parent ended earlier is not recorded, so it is not found or signalled.
- 0fd8187: Offer MCP sign-in and the account inventory on OpenCode 2.4.3 seats when the hosted Manager and seat have the same owner, the selected model has a supported provider key in the seat's env vars, and the launcher verifies the private credential store. Credentials stay with that seat lifecycle.
- dd97371: A Manager that retires a released agent whose lifecycle was refused sends that agent's control endpoint no request.
- 13b2d8f: A hosted workflow run is resumed by the caller that started it. A resume from another caller is refused with the words `run <id> was started by another caller. Resume it from the caller that started it, or start the run again.` A Manager that restarts leaves a run started with `--local` to its starter, who resumes it from a terminal with `cotal run resume <run> --local`. For a signed in user or an agent, the same caller means the same actor and the same lifecycle. For the operator of a static mesh, it means the same actor, because each operator command gets a new lifecycle.
- bb13bb7: A preserved resume refuses a retained agent that has no recorded identity, and a resume document whose agent inventory cannot be read, before it restores or claims anything.
- Updated dependencies [f13a693]
- Updated dependencies [54b1997]
- Updated dependencies [5cd8aaf]
- Updated dependencies [468a21c]
- Updated dependencies [bcab779]
- Updated dependencies [8f40ec2]
- Updated dependencies [4d562ac]
- Updated dependencies [7203267]
- Updated dependencies [2eb83f3]
- Updated dependencies [1f4d102]
- Updated dependencies [1f4d102]
- Updated dependencies [1f4d102]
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
- Updated dependencies [84257aa]
  - @cotal-ai/core@0.207.0
  - @cotal-ai/workspace@0.207.0
  - @cotal-ai/seat@0.207.0

## 0.206.0

### Minor Changes

- 29b892a: Hosted retained-agent validation now returns typed refusals for revoked, retired, superseded and unknown lifecycles so a Manager can tell a permanently invalid seat apart from a damaged local token or a transient registry fault.

### Patch Changes

- 0fd1a72: On Linux, a background-service Manager whose home is deep enough to make a seat's socket path too long refused to start terminal seats. It starts them in its own process again, and lists them as not held.
- f17d698: A Manager the machine daemon runs as its own service unit on Linux starts its terminal agents under custodians outside its own process. Each agent runs under a custodian in a systemd user scope of its own. An agent that cannot be held that way runs in the Manager's process as before, and `cotal manager seats` and `cotal doctor auth` now list every agent a Manager's next stop ends. `@cotal-ai/workspace/control` exports `seatsOutsideCustodyLines` and `readLocalManagerStatuses`, and `launchSeat` in `@cotal-ai/seat` takes a `wrapper` for the program that starts the custodian.
- Updated dependencies [d440d6a]
- Updated dependencies [7c4515f]
- Updated dependencies [f17d698]
- Updated dependencies [29b892a]
- Updated dependencies [719af3c]
  - @cotal-ai/workspace@0.206.0
  - @cotal-ai/core@0.206.0
  - @cotal-ai/seat@0.206.0

## 0.205.2

### Patch Changes

- 68b29ba: A models read sent while the Manager is still starting waits for the start to finish, within the read's own deadline, and then answers with each application's models. When the start takes longer than that deadline, the read is refused with the same retry answer a spawn gets.
- Updated dependencies [7c0e519]
- Updated dependencies [64df901]
- Updated dependencies [10f5d38]
  - @cotal-ai/workspace@0.205.2
  - @cotal-ai/core@0.205.2
  - @cotal-ai/seat@0.205.2

## 0.205.1

### Patch Changes

- aaba155: Waking a sleeping agent on a slow computer no longer fails when its session takes more than 15 seconds to start. The wake now gives the agent until the end of its start time, or 15 seconds after it joins if that is later, to confirm its session. An agent that joins but never confirms its session is reported when that time ends: about 30 seconds after the wake for Claude Code and Pi, 35 for Codex and 125 for OpenCode, where it was about 17.
- Updated dependencies [e167d8e]
- Updated dependencies [9c0ee4d]
  - @cotal-ai/core@0.205.1
  - @cotal-ai/workspace@0.205.1
  - @cotal-ai/seat@0.205.1

## 0.205.0

### Patch Changes

- Updated dependencies [ac4e910]
  - @cotal-ai/core@0.205.0
  - @cotal-ai/workspace@0.205.0
  - @cotal-ai/seat@0.205.0

## 0.204.0

### Patch Changes

- b0510c0: A sleeping Codex agent woken after its Manager restarted now continues the same conversation instead of starting a new one. A restarted Manager does not keep the path of the saved conversation, and it looked for the conversation only where Pi saves them, so every Codex wake after a restart reported a fresh conversation. It now asks Codex to reopen the recorded thread by its ID in the agent's own Codex home and reports the same conversation only once the woken agent confirms that thread. When Codex cannot reopen it, the wake refuses, no new conversation starts, and the agent stays asleep with its messages kept.
- Updated dependencies [98e6b79]
  - @cotal-ai/core@0.204.0
  - @cotal-ai/workspace@0.204.0
  - @cotal-ai/seat@0.204.0

## 0.203.6

### Patch Changes

- @cotal-ai/core@0.203.6
  - @cotal-ai/seat@0.203.6
  - @cotal-ai/workspace@0.203.6

## 0.203.5

### Patch Changes

- 8ce1c0d: A managed Claude Code seat can now sleep and wake in the same conversation. Each managed launch chooses the session id Claude runs under and records it before the program starts, and the Manager holds the seat to that conversation: a wake resumes its transcript by path without forking, and refuses by name when the transcript is missing or belongs to another session or folder, so no wake starts an empty conversation in its place. A seat whose conversation Claude has not confirmed, that was opened at Claude's session picker or with a bare continue, or whose conversation changed inside the seat, keeps running but refuses to sleep and is retired rather than restarted if it exits. The transcript is checked before Claude opens it, as the operating-system account that runs the seat; every process of that account is trusted. A Claude Code seat preserved by an earlier version resumes as before, in a new conversation.
- Updated dependencies [e2b2354]
  - @cotal-ai/core@0.203.5
  - @cotal-ai/workspace@0.203.5
  - @cotal-ai/seat@0.203.5

## 0.203.4

### Patch Changes

- e4f71bc: An OpenCode agent's session database is now removed when the agent is stopped or retired, and a new agent with the same name no longer opens an earlier agent's database. Each agent keeps its database under `<workspace>/.cotal/seat-stores/<lifecycle>/`, which a restart, a wake or a resume of that agent reopens. The Manager removes the folder when it retires the agent, including a run-once helper that finished, a shutdown and a sleeping agent that is retired, and `cotal spawn` removes it when its foreground agent exits. Startup logs move to `<workspace>/.cotal/opencode-boot/<name>.<token>.log` and stay after the database is removed. Folders left under `.cotal/opencode/<name>/` by earlier versions are not removed. A launch with no lifecycle, such as an example that runs the launcher by hand, still keeps one database per name there.
- Updated dependencies [e4f71bc]
- Updated dependencies [9e47591]
  - @cotal-ai/core@0.203.4
  - @cotal-ai/seat@0.203.4
  - @cotal-ai/workspace@0.203.4

## 0.203.3

### Patch Changes

- @cotal-ai/core@0.203.3
  - @cotal-ai/seat@0.203.3
  - @cotal-ai/workspace@0.203.3

## 0.203.2

### Patch Changes

- 1e28747: `cotal models` no longer reports a failed read for an agent application that is not installed. An application whose program is not on the manager's PATH is listed with `supported: false` and the PATH reason in `unavailable`, adds no `MODEL_CATALOG_UNREADABLE` warning and does not make the read partial, so a computer with only some applications installed gets exit 0. When no application lists a catalog, the report ends with one sentence naming them. A logged-out or broken application, a program that moved on PATH and a PATH the manager could not read stay failed reads with exit 4, and `--harness` naming a missing application is still refused with exit 2.
- b1a565f: A once spawn that fails no longer logs "cannot transition cancelling -> cancelling". The failed spawn and its seat's exit both cancel the spawn's task, and the Manager now runs those cancels one after another, so the second finds the task already cancelled instead of trying to move it to `cancelling` again.
- 3e62e37: A once task whose helper is despawned now names who asked: its cancel carries `requester`, and a helper stopped because its parent left names that parent as `parent`. The manager no longer logs that such a task waits for its deadline terminal, since the helper's proved exit already cancels it.
- ff442e1: Stopping an agent now also stops the agents it started, and theirs. Before, `cotal stop`, `cotal stop --self` and `cotal_despawn` freed the agent's seat before its process exited, so the manager's exit watcher found no seat and skipped the reap, and the agent's helpers kept running and kept their seats until each was stopped by hand. The stop now reaps them itself, the same way an agent's own exit or the end of a once task does: each helper is stopped hard and keeps its seat until its exit is proven, and its `seat reaped:` line names the agent that left.
- Updated dependencies [7758150]
  - @cotal-ai/core@0.203.2
  - @cotal-ai/workspace@0.203.2
  - @cotal-ai/seat@0.203.2

## 0.203.1

### Patch Changes

- f705871: The Manager no longer loses a run from its list of runs to recover when the computer sleeps while two Managers update that list. A Manager waiting for the list's lock decided the other one had gone away by the age of its lock file on the wall clock, so after a sleep it deleted the lock of a Manager still writing, and one of the two changes was lost. It now removes the lock only when the process that holds it no longer runs, and its wait counts only the time it spent waiting.
- c7bf595: A Manager no longer refuses a local launch because another Cotal installation's update was interrupted. When two installations share a Cotal home and the interrupted update record and snapshot prove the other installation owns it, the Manager now loads the connector and runtime of a local launch as it already reserved the seat. Any other connector load, an update of the Manager's own installation, a live updater, and a record whose journal or snapshot is missing or disagrees still refuse with "an interrupted update needs restoration".
- Updated dependencies [0a5a392]
- Updated dependencies [397cb36]
- Updated dependencies [c7bf595]
  - @cotal-ai/core@0.203.1
  - @cotal-ai/workspace@0.203.1
  - @cotal-ai/seat@0.203.1

## 0.203.0

### Minor Changes

- 41893d3: Report a saved template's pinned effort as `variant` in `show-persona`. Templates without an effort pin omit the field. This changes the Manager browser contract to revision 64 without changing who can read a template or how a spawn applies it.
- 0c14c06: A `run-status` step row names the agents the step produced or addressed, as `agents`. A settled `spawn` or `participant` names the agent it made, a `turn`, `ask` or `monitor` the agent it addressed, and a `notify` every agent it told. An `ask` and a `notify` now record that agent with the step. This changes the Manager browser contract to revision 65 without changing who can read a run.
- 818f7d0: The Manager's connection to a custodial seat now claims the seat under protocol 2, so a Manager that lost a seat to its successor stops using it at once instead of writing to it. When the seat record names a space and Manager instance, `adoptSeat` says `hello` with them, claims the next generation before any other request, and sends `release` on a clean stop. A custodian that answers without a generation is protocol 1: nothing is claimed and `custody()` reports protocol 1. A refused claim or a `superseded` event fires `onSuperseded` once and refuses every later request, with no second claim. A custodian now closes a protocol 2 connection that has not claimed within five seconds of its `hello`. `CustodialPtyRuntime` takes an optional assignment and passes it to the launch.

### Patch Changes

- Updated dependencies [a4a0469]
- Updated dependencies [0c14c06]
- Updated dependencies [818f7d0]
- Updated dependencies [818f7d0]
  - @cotal-ai/workspace@0.203.0
  - @cotal-ai/core@0.203.0
  - @cotal-ai/seat@0.203.0

## 0.202.8

### Patch Changes

- Updated dependencies [3132fa1]
  - @cotal-ai/core@0.202.8
  - @cotal-ai/workspace@0.202.8
  - @cotal-ai/seat@0.202.8

## 0.202.7

### Patch Changes

- Updated dependencies [4644446]
  - @cotal-ai/core@0.202.7
  - @cotal-ai/workspace@0.202.7
  - @cotal-ai/seat@0.202.7

## 0.202.6

### Patch Changes

- 56f5c24: Help for `cotal tags`, `cotal artifacts store show` and `cotal artifacts store unbind` now shows examples. The two `cotal tags` refusal messages that named a command now put it in backticks.
  
  The remedy of a refused gate repair that stays frozen because its credentials could not be revoked at the broker now puts `cotal down` and `cotal up` in backticks.
- Updated dependencies [1d05ce5]
  - @cotal-ai/core@0.202.6
  - @cotal-ai/workspace@0.202.6
  - @cotal-ai/seat@0.202.6

## 0.202.5

### Patch Changes

- @cotal-ai/core@0.202.5
  - @cotal-ai/seat@0.202.5
  - @cotal-ai/workspace@0.202.5

## 0.202.4

### Patch Changes

- Updated dependencies [892f704]
- Updated dependencies [bb14cb5]
- Updated dependencies [76998d2]
  - @cotal-ai/core@0.202.4
  - @cotal-ai/workspace@0.202.4
  - @cotal-ai/seat@0.202.4

## 0.202.3

### Patch Changes

- @cotal-ai/core@0.202.3
  - @cotal-ai/seat@0.202.3
  - @cotal-ai/workspace@0.202.3

## 0.202.2

### Patch Changes

- @cotal-ai/core@0.202.2
  - @cotal-ai/seat@0.202.2
  - @cotal-ai/workspace@0.202.2

## 0.202.1

### Patch Changes

- Updated dependencies [ebe7144]
  - @cotal-ai/core@0.202.1
  - @cotal-ai/workspace@0.202.1
  - @cotal-ai/seat@0.202.1

## 0.202.0

### Patch Changes

- 13a4a64: A daemon endpoint's takeover, such as an `artifacts` restart, no longer refuses on a root whose space was created before system-account seeds were retained.
  
  - When another space on the same root retained the seed, the broker revocation uses it, since every space on a root shares the broker's system account. A retained record that is unreadable, names another system account or does not derive it still refuses.
  - When no space on the root retained one, the takeover completes as it did before broker revocation. It evicts the superseded serve credentials without refusing them at the broker, and the daemon logs the reason once. Where a rotation is open to that root, the log names `cotal down`, then `cotal up --rotate-sys`.
  - Leaving the step out never settles what an earlier step started, and never stands in for a root that can run the step. A space with an unanswered claim publication, a space with no trust record, and a stripped signer refuse once there are keys to revoke. A repair or registration whose op already recorded keys for the step refuses an attempt without it. A registration with nothing superseded is not refused.
  - A trust record's own system seed is checked like a retained one before any claim publication is noted.
  
  `brokerRevocationForDaemonEndpoint` is now async.
- 5699a4b: When the `artifacts` endpoint is registered again, as at every daemon restart, the broker now refuses every serving credential issued before. Before, the old credentials were revoked only in the ledger, so a copy of one could still connect and serve beside the new one until it expired. Each serving credential is now issued on its own key, and before the new one is issued the old keys are added to the space account's revocations and pushed to the broker, which closes their connections. A renewal between two registrations revokes nothing, as before. This works on a single-server broker that `cotal up` started. If the broker does not confirm the push, registration stops, and later revocations wait until the broker is restarted with `cotal down` then `cotal up`.
  
  `cotal manager reconcile` on a delivery-daemon endpoint such as `artifacts` now revokes the superseded credentials at the broker before it reopens the gate. If it cannot, it refuses with `broker-revocation-refused` and the reason, and the gate stays frozen. Repairs of other endpoints are unchanged.
  
  On the first registration after upgrading, the old serving key is revoked through the expiry of its last credential, even if `auth revoke-credential` had revoked it earlier and the stack had run again since.
  
  `auth revoke-credential` now writes only the space's account record, and waits for any revocation the delivery daemon is making in the same space.
  
  For integrators, `@cotal-ai/core` adds an optional broker revocation step to the endpoint barrier and reconciler (`revokeAtBroker`, `recoverLegacyKey`), optional `credentialKey` and `iat` on serve ledger rows, optional key fields on the repair cursor, a `userKeys` filter for eviction, and `mintClaimsUpdaterCreds` and `addAccountRevocations`. `@cotal-ai/workspace` adds `revokeUserKeysAtBroker` and `withAccountClaimLock`. `@cotal-ai/workspace` also exports `brokerRevocationForDaemonEndpoint`, and the reconciler adds the `broker-revocation-refused` condition. A caller that passes no step behaves as before.
- Updated dependencies [13a4a64]
- Updated dependencies [697bde4]
- Updated dependencies [5699a4b]
- Updated dependencies [454dbb0]
- Updated dependencies [6ca5463]
  - @cotal-ai/core@0.202.0
  - @cotal-ai/workspace@0.202.0
  - @cotal-ai/seat@0.202.0

## 0.201.1

### Patch Changes

- @cotal-ai/core@0.201.1
  - @cotal-ai/seat@0.201.1
  - @cotal-ai/workspace@0.201.1

## 0.201.0

### Minor Changes

- 19f1411: `run-status` accepts `outline: true` and then answers with the recorded program's outline: every step its source writes, nested the way step keys nest. A viewer can draw the whole program before its run reaches it. A program the answering Manager refuses to parse is reported as `outlineUnreadable` beside its hash. The Manager contract is revision 63.

### Patch Changes

- Updated dependencies [19f1411]
  - @cotal-ai/core@0.201.0
  - @cotal-ai/workspace@0.201.0
  - @cotal-ai/seat@0.201.0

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
  - @cotal-ai/seat@0.200.0

## 0.199.7

### Patch Changes

- 91705c5: A Manager in a space shared with other hosts now starts without visiting the goals those hosts are still running. Before it reports up it used to read the status of every goal in the space, one at a time, so a slow link made the start take many attempts. It now asks once whether each other host still holds its liveness lease and leaves a live host's goals alone, and it still settles every goal its own dead predecessor accepted. If the lease cannot be read, that host's goals are examined one by one as before.
- Updated dependencies [a368b45]
  - @cotal-ai/workspace@0.199.7
  - @cotal-ai/core@0.199.7
  - @cotal-ai/seat@0.199.7

## 0.199.6

### Patch Changes

- Updated dependencies [5af2e10]
- Updated dependencies [b6152ec]
  - @cotal-ai/workspace@0.199.6
  - @cotal-ai/core@0.199.6
  - @cotal-ai/seat@0.199.6

## 0.199.5

### Patch Changes

- Updated dependencies [57e13bb]
- Updated dependencies [dd49032]
- Updated dependencies [c6c41ed]
  - @cotal-ai/workspace@0.199.5
  - @cotal-ai/core@0.199.5
  - @cotal-ai/seat@0.199.5

## 0.199.4

### Patch Changes

- @cotal-ai/core@0.199.4
  - @cotal-ai/seat@0.199.4
  - @cotal-ai/workspace@0.199.4

## 0.199.3

### Patch Changes

- @cotal-ai/core@0.199.3
  - @cotal-ai/seat@0.199.3
  - @cotal-ai/workspace@0.199.3

## 0.199.2

### Patch Changes

- Updated dependencies [72caf00]
  - @cotal-ai/core@0.199.2
  - @cotal-ai/workspace@0.199.2
  - @cotal-ai/seat@0.199.2

## 0.199.1

### Patch Changes

- e164eec: A Manager that starts just as its predecessor's lease row goes away now starts, where it used to exit with "could not acquire the manager lease ... wrong last sequence". When its first claim on the lease is refused and the row is gone by the time it looks, it claims the lease again, at most twice more. A lease a live Manager holds is still refused.
- e057940: The Manager stays responsive when OpenCode stalls while listing models. The connector bounds the version check and the 1.x catalog command, stops the timed-out child, and reports the catalog as unreadable.
- ac88ddf: A slow agent app no longer holds up the other model lists or keeps ACP from loading a seat.
- @cotal-ai/core@0.199.1
  - @cotal-ai/seat@0.199.1
  - @cotal-ai/workspace@0.199.1

## 0.199.0

### Patch Changes

- ffcbab5: Use a runnable roster lookup when all answering Managers confirm that a named agent is absent, even without a global CLI.
- 78a439c: The background service and its hosted Manager load fewer command modules when they start.
- ffcbab5: A spawn refused by the static delegation bound now carries `permission-denied` with outcome `not-executed`, as `define-persona` already does for the same bound. Before, the refusal had no code, so it was reported as `failed-precondition` and `cotal spawn` printed `LIFECYCLE_BLOCKED`, which reads as a state to wait out rather than a grant the spawner lacks. The message, the exit code and the no-launch guarantee are unchanged.
- Updated dependencies [285794c]
- Updated dependencies [82d5a36]
- Updated dependencies [ffcbab5]
- Updated dependencies [f103cb0]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [301e213]
  - @cotal-ai/core@0.199.0
  - @cotal-ai/workspace@0.199.0
  - @cotal-ai/seat@0.199.0

## 0.198.0

### Patch Changes

- e088aa7: Repair can restore a space's connection to this computer when an old registration blocks it. Cotal checks that the old registration is gone before replacing the local identity, and leaves registrations it cannot verify in place.
- 012a127: A failed wake can return a seat to sleep when the Manager proves no process started or proves that the process it started has exited. If the record is `waking`, no process started, and writing it back to `asleep` fails, the Manager keeps custody and replies `OPERATION_UNKNOWN`. For a proved launch refusal that leaves the seat `asleep` without starting a process during the wake, the reply says “`<name>`'s wake did not start; `<name>` is still asleep: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). The did-not-start reply can also report a failed custody reservation clear. When the broker refuses the clear, an unused reservation can stay on the seat's slot until a later wake replaces it; no shipped runtime reserves custody on a wake. If a wake leaves the seat `waking` with no tracked process or recorded process identity, later wake and stop refuse with `OPERATION_UNKNOWN` and say that custody was kept. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).
- Updated dependencies [b8f0fef]
- Updated dependencies [1ec212a]
- Updated dependencies [8d7f825]
- Updated dependencies [edb6664]
- Updated dependencies [b05210b]
- Updated dependencies [012a127]
- Updated dependencies [d0a69e4]
  - @cotal-ai/core@0.198.0
  - @cotal-ai/workspace@0.198.0
  - @cotal-ai/seat@0.198.0

## 0.197.1

### Patch Changes

- Updated dependencies [31d0d96]
  - @cotal-ai/workspace@0.197.1
  - @cotal-ai/core@0.197.1
  - @cotal-ai/seat@0.197.1

## 0.197.0

### Minor Changes

- 1b4c40a: OpenCode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's OpenCode 2.4.3 sessions recorded for the exact launch directory, read through their running OpenCode background service. The connector never opens the store itself and starts no service; with none running it lists nothing. Each row is titled "OpenCode session" with its date. A selection is exported again, refused if it changed since it was listed, and forked into the new agent's own store through the same approved path as a live fork. A raw session id is still refused.
  
  Connectors gain an optional `sessions.capture`. A Manager calls it when it redeems a saved-session handle and passes the bytes to the launch as `resumeSource.snapshot`. Codex now uses it too, so a saved Codex fork follows the live-fork path and the new seat's record no longer keeps the source thread id.

### Patch Changes

- 9240325: On Windows, you can now choose **Update Codex** in Agent apps when an older standalone Codex blocks installation. The row names the folder, shows progress while the installer runs, and tells you when Codex is installed or what to do next.
  
  The installer checks your current Windows Path for an npm- or Bun-managed copy, and progress tells you when it keeps one. Cotal uses the verified executable for agent apps and plugin refreshes even when terminals find a different copy first. If an update fails, Agent apps keeps the folder visible and shows the next action. When it offers Check again, it reads the current status without retrying the update. If the installer already replaced Codex and verification is pending, Try again verifies and records the new copy from the original standalone installation without running the installer again.
- Updated dependencies [7f8807b]
- Updated dependencies [fd2b793]
- Updated dependencies [40c86bb]
- Updated dependencies [1b4c40a]
- Updated dependencies [9240325]
  - @cotal-ai/workspace@0.197.0
  - @cotal-ai/core@0.197.0
  - @cotal-ai/seat@0.197.0

## 0.196.0

### Minor Changes

- 2f42199: Codex saved sessions. On Linux, the saved-session launch picker lists up to 16 recent interactive Codex conversations from the operator's own Codex home that were recorded for the exact launch directory. Each row is titled "Codex session" with its date. A selection forks the conversation through the same approved path as a live fork, after reading it again and checking that its store and revision are unchanged. A raw thread id is still refused. The Manager now lists saved sessions for a connector that takes only approved sources (`supportsSnapshotFork`) as well as one that sets `supportsResume`.

### Patch Changes

- 41959e2: Manager startup reports completed contract verification, verified eviction, and predecessor-goal examination while recovery is running.
- b93a11e: Managers keep answering requests while a spawn waits for an installation update to finish. Seat launches still hold the installation lock when recording the connector copy they will use.
- 16079b6: Loading the Manager service contract no longer loads the full workspace package. Seat-limit validation still uses the shared maximum.
- e455922: Managers can become ready while recovering workflow runs from a previous Manager. Workflow starts and resumes remain unavailable until the first recovery pass finishes.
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
  - @cotal-ai/seat@0.196.0

## 0.195.0

### Patch Changes

- Updated dependencies [2d95004]
  - @cotal-ai/workspace@0.195.0
  - @cotal-ai/core@0.195.0
  - @cotal-ai/seat@0.195.0

## 0.194.0

### Patch Changes

- ae44f74: Managers continue renewing their own credentials and those of their managed static seats when the delivery daemon's renewal claim is refused. The manager logs the refusal and skips delivery-owned credentials for that pass.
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
  - @cotal-ai/seat@0.194.0

## 0.193.1

### Patch Changes

- Updated dependencies [5076c22]
  - @cotal-ai/workspace@0.193.1
  - @cotal-ai/core@0.193.1
  - @cotal-ai/seat@0.193.1

## 0.193.0

### Minor Changes

- 09db1ee: See where the background service runs and review which agents will stop before stopping, restarting, or removing it in Settings. Stop and Restart now require confirmation even when no agents are running, and Restart can start a stopped service on all three platforms.
- dc71cca: Use `cotal manager set --max-agents <n>` to save a new slot limit on a running Manager without stopping its agents.

### Patch Changes

- ab23d80: Clarify Claude saved-session reader failures and fork provenance, and report when the optional Claude smoke checks are skipped.
- 8e93317: List saved Claude Code sessions for one folder and fork them into interactive seats without editing the originals.
- 253ee13: On a full disk the background service no longer fails a request while writing its own log, its log keeps the latest output instead of the first 64 KiB, the app shows the disk-full message without a terminal step, and status reports the free space the service can actually write.
- 750d352: Fix `cotal attach` after the manager reconnects its session ledger, without interrupting existing terminal sessions.
- 75d84a4: Use a local opaque reference for a Hermes fork created from an approved saved-session source. Recover only the retained copy and refuse if it is missing or changed. Explicit ID resumes are unchanged, and the Hermes picker remains unavailable.
- 19ca372: Honor the selected space in a legacy broker folder with multiple accounts and report ambiguous supervisor targets without guessing a tenant.
- 54ec683: Retained agents keep their session pointers when a batch resume fails preflight. The manager validates launch options without consuming the pointers and builds each executable launch only when that seat is ready to start. For older inventories, it uses the connector's recorded session pointer and looks in `.cotal/pi-sessions` only for Pi seats. A Codex or OpenCode seat with neither a session ID nor a recorded pointer refuses resume and names the connector.
- 0649c1b: Let Manager revision 62 offer a pinned live OpenCode session in the saved-session read and launch its approved snapshot in a separate seat. Keep closed OpenCode stores, raw-ID resumes, and transcript bytes off this route.
- 26d8526: Keep concurrent seat launches within the manager's host seat limit and return the usual at-capacity refusal when no slot remains.
- 82cdb72: Preserved startup keeps an unverified linked agent on hold without starting it or discarding its link. The manager reads permanent agent IDs only on version 3 transfer entries. Preservation still writes unlinked inventories.
- 7413e98: Keep workflows and agents running during an update, name the workflow holding activation back, and activate the installed release when the service is idle.
- 77b1120: Keep the mesh's recorded TLS requirement on follow-up connections, including the console observer, and expose an optional `tls` setting on workspace observers and agent callers.
- 329441e: Give connectors the approved saved-session directory, store, and revision during launch so they can verify the source when copying a transcript. The source binding stays on the Manager host.
- 9b67c97: Managers can read a root credential expiry when one is supplied, while stock auth keeps v1 HTTP responses unchanged. The local auth authority can read the retained agent's current root expiry without minting a credential. Readers reject an expiry that is not a positive safe integer in epoch milliseconds.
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
  - @cotal-ai/seat@0.193.0

## 0.192.0

### Minor Changes

- e71774a: A person can list the saved sessions a harness keeps for a folder on their own Manager and fork one into a new agent. The Manager's new `harness-sessions` command (revision 59) names each session by a short-lived handle that `spawn`'s `resume` accepts, and lists the seat modes a connector offers in `launchOptions["seat-mode"]`, which `spawn` now checks before launch.
- ef3710b: Set a Manager's new-spawn slot limit from 1 to 120 with `cotal up --max-agents` or `cotal supervise --max-agents`, without limiting recovery of existing seats.
  Keep the ceiling at 50 or below on a computer whose Cotal desktop app is older than this release, and update the app before raising it because older versions cannot list agents in a space that reports more than 50.

### Patch Changes

- 80e3722: Add an opt-in structured Claude Code seat with session turns, images, approvals and events, while keeping the interactive terminal as the default.
- 440df45: Saved-session handles now bind the native store and record they were listed from, two launches that name one handle at once start one agent, `harness-sessions` replies keep connector errors and native paths in the Manager's log, a live cursor or handle is never dropped early, and a preserved Manager's resume checks each seat mode again just before that seat launches.
- df2df86: Preserve manifest descriptions exactly in generated personas, including backslashes, quotes, and newlines.
- 643c26b: When a pinned agent launch cannot read the account's PATH, tell the user to check PATH and try again instead of restoring the agent app.
- f837976: Start the structured Claude version probe and the headless runtime's process without opening a console window on Windows.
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
- Updated dependencies [1cc5c76]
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
  - @cotal-ai/seat@0.192.0

## 0.191.0

### Minor Changes

- 937fcd5: A Codex agent's approvals and sandbox can now be changed with `set-option`, but only to values its launch allows. A launch names the values in `fixedOptions`. The Manager keeps the map with the launch, writes it into the seat's launch material on every start, resume and restart, and refuses it on a runtime that starts seats elsewhere, or for a setting the connector does not enforce. A setting the launch does not name stays locked, and so does every setting on a seat launched without the map. A launch whose own approval policy or sandbox lies outside its allowed values is refused. If the attached terminal or another client of Codex writes a wider value, the seat writes the allowed value back and interrupts a turn that started outside the allowed values. That happens after Codex took the value, so Codex's managed requirements remain the real boundary. No launch command names `fixedOptions` yet.

### Patch Changes

- d147eb7: A hosted Manager can find agent applications installed after Setup, including in a new folder on your account’s PATH. The next status check or agent launch looks again without restarting the background service or Manager. If the account PATH read fails or takes longer than 1.5 seconds, Cotal keeps the last known PATH and explains the failed read when it can’t find an app. A pinned executable on the original service PATH remains usable after a profile change. If the pinned file disappears, or a profile-only pin leaves PATH, Cotal refuses to launch a different copy. For Claude, an explicit status check starts wake setup in the background with the executable the Manager found. Claude stays unavailable until setup succeeds.
- 4f09783: A manager that stops while it is retrying a released workflow run continues that recovery on its next boot, waits for a rate-limit answer from the authority or the identity provider, including a body that is not JSON, and stops at once when the authority says the request is not implemented.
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
  - @cotal-ai/seat@0.191.0

## 0.190.0

### Patch Changes

- Updated dependencies [cbe2ead]
- Updated dependencies [8cd3e14]
  - @cotal-ai/workspace@0.190.0
  - @cotal-ai/core@0.190.0
  - @cotal-ai/seat@0.190.0

## 0.189.0

### Patch Changes

- Updated dependencies [0982c40]
- Updated dependencies [3f89b81]
- Updated dependencies [7eefa52]
- Updated dependencies [1c4ef90]
- Updated dependencies [511b903]
- Updated dependencies [f9ad12e]
- Updated dependencies [a6d8358]
  - @cotal-ai/workspace@0.189.0
  - @cotal-ai/core@0.189.0
  - @cotal-ai/seat@0.189.0

## 0.188.0

### Patch Changes

- Updated dependencies [d03e33d]
- Updated dependencies [3be79f6]
  - @cotal-ai/core@0.188.0
  - @cotal-ai/workspace@0.188.0
  - @cotal-ai/seat@0.188.0

## 0.187.0

### Minor Changes

- e11880c: Agents can share bytes too large for a message. `cotal up --serve artifacts` has the delivery daemon serve a new endpoint, `artifacts` (a draft name), which stores the bytes an `artifact` part references and serves them to readers of the channel they were posted on. An agent uploads the bytes, posts a message referencing their digest, and confirms the attachment by that post's sequence, which the new `multicastWithAck` returns. Readers list a channel's artifacts and fetch them, and the client checks every fetched byte against the digest. Only agents minted with the new capability token `artifacts` can call it; no existing credential changes. An attachment lasts 14 days unless pinned, and the daemon removes bytes nothing attaches.
  
  The choice to serve is recorded, so a restart, repair or resume keeps serving. The store is left out of a backup and comes back empty after a restore, and a space delete removes it. `@cotal-ai/core` adds `putArtifact`, `fetchArtifact`, `listArtifacts`, `confirmAttach`, `pinArtifact` and `multicastWithAck`. See the [artifacts page](docs/artifacts.mdx) and SPEC §13.23.

### Patch Changes

- Updated dependencies [fe5fd90]
- Updated dependencies [e11880c]
- Updated dependencies [052b2e6]
- Updated dependencies [9f3b4a3]
- Updated dependencies [cd4fb7e]
- Updated dependencies [fabffb4]
  - @cotal-ai/core@0.187.0
  - @cotal-ai/workspace@0.187.0
  - @cotal-ai/seat@0.187.0

## 0.186.0

### Patch Changes

- 04c782f: Show asleep agents in rosters, explain why fresh prompts cannot reach them, and confirm that direct messages are stored without claiming delivery.
- a562e47: Read version 2 seat records without starting asleep seats or retiring their matching active lifecycles, while continuing to write version 1 records.
- edbcc32: Explain which PID record condition blocks a saved Manager service before launch. Report access errors and a directory in place of the PID file as known refusals without changing the record.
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
  - @cotal-ai/seat@0.186.0

## 0.185.4

### Patch Changes

- 9eab67e: When a named connector cannot load its package or read its model catalog, `cotal models` reports the cause and exits 5. Looking up an application that is not installed still exits 2.
- Updated dependencies [bc98da9]
- Updated dependencies [276a45c]
- Updated dependencies [ebec939]
- Updated dependencies [9eab67e]
- Updated dependencies [6fd843a]
  - @cotal-ai/workspace@0.185.4
  - @cotal-ai/core@0.185.4
  - @cotal-ai/seat@0.185.4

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
  - @cotal-ai/seat@0.185.3

## 0.185.2

### Patch Changes

- 4e0a555: Let an existing local Manager launch agents when the interrupted update is proven to belong to a different Cotal installation.
- Updated dependencies [4e0a555]
- Updated dependencies [109b352]
- Updated dependencies [5d4ad53]
- Updated dependencies [003db70]
  - @cotal-ai/workspace@0.185.2
  - @cotal-ai/core@0.185.2
  - @cotal-ai/seat@0.185.2

## 0.185.1

### Patch Changes

- ef44699: Report a missing installed connector as a lookup refusal when reading its model catalog, and identify the Manager machine as the place to install it.
- 8ffcff5: Prepare isolated plugin channel permissions without changing grants in existing spaces.
- Updated dependencies [ec13d0c]
- Updated dependencies [8ffcff5]
- Updated dependencies [8ffcff5]
- Updated dependencies [33722af]
- Updated dependencies [816333b]
  - @cotal-ai/workspace@0.185.1
  - @cotal-ai/core@0.185.1
  - @cotal-ai/seat@0.185.1

## 0.185.0

### Patch Changes

- fb22c12: Keep connector executable paths pinned across availability rechecks instead of switching to another copy on `PATH`, name any replacement copy now on `PATH` so operators know to restart the Manager, recheck connector binaries in batch `resume-preserved` launches and supervised crash restarts, include `--on` guidance on instance-pinned wire launch refusals, and keep class spawn subscriptions aligned across closed or redialing serve connections.
- Updated dependencies [4def782]
- Updated dependencies [9708a08]
- Updated dependencies [658b202]
  - @cotal-ai/workspace@0.185.0
  - @cotal-ai/core@0.185.0
  - @cotal-ai/seat@0.185.0

## 0.184.1

### Patch Changes

- Updated dependencies [0a2d3dd]
- Updated dependencies [c3e56b3]
- Updated dependencies [7c5c7ff]
  - @cotal-ai/workspace@0.184.1
  - @cotal-ai/core@0.184.1
  - @cotal-ai/seat@0.184.1

## 0.184.0

### Minor Changes

- 68fc37d: A launch now runs only an effort level or mode its harness lists for the model, and is refused before launch otherwise. A model catalog row can name its default variant, the harness's default model, and modes such as a fast tier, which `cotal models` prints and `cotal spawn --mode id=value` chooses. The Manager's `spawn` takes `modes` (Manager revision 58) and checks a variant or modes against the last catalog it read for that connector, reading one only when it holds none. A mode the account cannot use is listed with an `unavailable` reason, which `cotal models` prints, and a launch that turns it on is refused with that reason. A launch that sets it off, `false` or the choice's default, still runs. A connector declares `supportsModes` to render them, and a resumed seat launches with the modes it was spawned with. A variant on a connector without a catalog, or on a model its catalog does not list, is now refused rather than launched at a setting the harness picks.

### Patch Changes

- 13ce458: The desktop app now notices when this computer goes offline or a space stops answering. It used to keep showing Connected. A hosted Manager tells the machine daemon whether its connection to the space is up, on the health check that already runs every five seconds, and the daemon reports a loss once two checks in a row see it, so a drop the Manager recovers from within seconds shows nothing. The Manager now pings its connection every ten seconds, as agents already do, so a network that goes away without a word, as Wi-Fi does, is found within about 45 seconds rather than several minutes. When the connection drops, `cotal daemon status` and the app's live status show a `connection` problem. It reads `offline` when this computer cannot look up the space's host, and `unreachable` when it can but the space is not answering. The app says "No internet connection" or "Can't reach your space", and the tray says "Offline" or "Can't connect". The problem clears by itself once the Manager reconnects, and a Manager that a status read during the loss left `starting` is read again until it answers, at once and then at growing intervals of up to 30 seconds, so the app returns to Connected without anyone asking. `cotal daemon service-status` for a space with a hosted Manager succeeds only while that Manager answers with no lost connection; otherwise it refuses with the code `OFFLINE` or `SPACE_UNREACHABLE` for a lost connection, or `MANAGER_<STATE>` (such as `MANAGER_STARTING`) for the Manager's own state. The daemon logs each loss and reconnect once.
- 2c2f1f4: A running Manager now stops offering an agent application as soon as it is uninstalled, without restarting the background service. Every status read, model lookup, command listing, resume and launch verifies that an available connector's recorded executables still exist and still resolve on `PATH`. When one is missing, the connector row becomes `unavailable` with `<name> harness needs <bin> on PATH - not found`, launches are refused before reserving a name or capacity, and class `spawn` and `launch` subscriptions update when no available application remains.
- db3acd7: Keep connector binary checks out of the hosted Manager's background stop-policy observer and recheck only the requested application once per launch, model lookup, resume or command listing.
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
  - @cotal-ai/seat@0.184.0

## 0.183.1

### Patch Changes

- Updated dependencies [c049810]
- Updated dependencies [99e5057]
  - @cotal-ai/workspace@0.183.1
  - @cotal-ai/core@0.183.1
  - @cotal-ai/seat@0.183.1

## 0.183.0

### Minor Changes

- 335d8e9: Launches that use a project's MCP servers, `spawn.env` or persona launch options now require a trusted project folder, so review the folder and run `cotal trust <path>` before retrying.
  
  SDK callers of `loadCotalConfig` must pass a project trust check as the second argument, such as `isTrustedProject` from `@cotal-ai/workspace`.
  
  The workspace exports `projectTrustForPreview` and `previewPersonaReader` for read-only plans that predict the legacy upgrade without recording or granting trust. Do not use them to authorize a launch.

### Patch Changes

- a0e9aae: Run a foreground Hermes seat with a disposable managed profile in Windows PowerShell or Command Prompt.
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
  - @cotal-ai/seat@0.183.0

## 0.182.1

### Patch Changes

- 938d757: The `set-model` policy refusal and configuration read warning now refer to the Cotal configuration without implying that you should run a command.
- e4bef3d: Stop running agents or open them in the system terminal from the desktop agent list, which now shows their state, elapsed time, application and model.
- c788d9f: Show the endpoint's reason for refusing an invocation in both terminal and JSON output.
- 57b3b2d: When a Claude Code launch times out waiting for its startup prompt in a PTY, the error shows the last visible screen lines or says that no text was visible.
- fab8c5f: Keep a stopped seat's name reusable even when the manager cannot remove its private Claude home.
- 2b296a3: Managers retry interrupted workflow runs when the hosted credential issuer takes longer than the broker to recover.
- Updated dependencies [8495df7]
- Updated dependencies [8eead0e]
- Updated dependencies [5117d48]
- Updated dependencies [2af983b]
- Updated dependencies [c27ddc1]
- Updated dependencies [57b3b2d]
- Updated dependencies [8a9ffeb]
- Updated dependencies [287b874]
  - @cotal-ai/workspace@0.182.1
  - @cotal-ai/core@0.182.1
  - @cotal-ai/seat@0.182.1

## 0.182.0

### Minor Changes

- d0d5bf5: Legacy persona creation, persona renames, team manifest validation and direct terminal launches now reject names that start with `-`, so choose a name that starts with a letter, digit or underscore instead.
- 30b474d: Wire persona saves drop launch options and refuse channels outside the definer's grant, so pass options on spawn or set them in a local persona file, and list only channels the definer holds.

### Patch Changes

- 1142b5a: `cotal ps` and `cotal status` omit the requested Claude variant when `--opt effort=<level>` overrides it.
- 1f37adb: OpenCode seats launched without a model pin report the model they use after a mesh-delivered prompt in `cotal who` and plain `cotal status`.
- f1651fc: On Windows, a confirmed `cotal down` now ends foreground `cotal up` successfully, and a stopped PTY seat releases its console host so it does not block stack shutdown.
- 9c0795d: Fix the Claude workspace trust smoke so it passes when its tmux session has already exited.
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
  - @cotal-ai/seat@0.182.0

## 0.181.0

### Minor Changes

- b05f907: In ACP clients such as T3 Code, choosing another model or reasoning level on a running thread now switches its agent from the next turn, with no `/despawn`.
  
  - The `agent` endpoint advances to revision 6 with the owner-only `set-model`, and presence `agentEndpoint` gains `setModel`. Reconnect clients after the auth callout is updated, so their sign-in carries the new command.
  - Codex switches with `thread/settings/update`, OpenCode with the model each prompt carries (1.x) or its session model route (2.x), pi 0.84.3 or later with its session setters, Jcode with its model and effort calls, and Claude Code through its command mod for later turns of the session alone. Each checks the model against its own list first. Hermes does not switch yet, and the thread says to use `/despawn`.
  - A Manager keeps the switch and restarts or resumes the agent on it.
  - An agent whose role `modelPolicy` governs refuses every switch, since the policy is checked only at launch.

### Patch Changes

- Updated dependencies [b05f907]
- Updated dependencies [49d14ac]
- Updated dependencies [e22d95e]
- Updated dependencies [b1590ac]
- Updated dependencies [d76ec5e]
  - @cotal-ai/core@0.181.0
  - @cotal-ai/workspace@0.181.0
  - @cotal-ai/seat@0.181.0

## 0.180.0

### Minor Changes

- bffdc47: `cotal acp` now starts this machine's manager for the space when no manager may start a new thread's agent, or when none of yours runs on this machine, and that manager stops itself after 10 minutes with no agents. The bridge runs `cotal manager start --idle-exit 600` and says so in one line at the start of the thread's first prompt, before the agent's reply. Another computer's manager runs a thread's agent only when the thread's Machine option names it. Threads that open at the same time share one start, and a failed start fails the new thread with its reason. With no manager registered for the space, listing, loading or deleting threads and `/open` now say so and that a new thread starts this machine's manager, in place of a bare internal error. A listed manager whose rail the broker reports empty, such as one whose computer is gone, is not offered. `cotal manager start` and `cotal service start manager` take `--idle-exit <seconds>` for that start only: the manager stops, and deregisters, once it has held no agent, call, workflow run, preservation or resume for that long, and no pending work over which `cotal manager stop` refuses, such as a name held until its retirement completes; `cotal status --components` lists that work on the manager row. `status` shows the value on an `Idle exit` row. A start with a different value while the manager runs refuses `LIFECYCLE_BLOCKED`. `@cotal-ai/workspace` probes a signed-in caller's pinned manager rail on the rail its credential was issued for. A manager that `cotal manager start`, `cotal acp` or a controller stack's `cotal up` starts now gets the `spawn.env` names that are set where it starts, so its seats get them, as seats of a manager the legacy launcher starts do; no value is printed. On Linux, a background service now starts in a systemd user scope of its own when the user manager answers, so it outlives an app that stops the scope its agent ran in, as T3 Code does when a thread's session ends; a scope that cannot be made fails the start, and each launch's scope has a name of its own, so a retry never meets an earlier attempt's scope. When `cotal acp` cannot read this machine's identity, as in a container with no `/etc/machine-id`, a thread still uses a manager its Machine option names, and it neither defaults to a manager nor starts one; a prompt with none chosen, or a new thread with none listed, fails and says why.
- fcd33e4: `cotal acp` now recognises this machine's manager after the machine's host name changes, as macOS does when the network changes, so it no longer starts a second manager or defaults a thread to another computer. A Manager's `status` and presence card carry `machine`, an HMAC-SHA256 of the host's OS machine identity keyed by it over `cotal manager host`, and the bridge compares it with its own; the host name is only shown. A manager that names no machine counts as another computer's. The Manager cluster advances to revision 57, and its closed status schema of revision 56 rejects the field, so update Managers and their callers together, as revision 56 already requires. `@cotal-ai/workspace` exports `osMachineId()`, the OS machine identity read the CLI's service records use, and `managerMachineId()`; `reportedManagerHost` answers `{ host, machine }`.

### Patch Changes

- Updated dependencies [bffdc47]
- Updated dependencies [fcd33e4]
  - @cotal-ai/workspace@0.180.0
  - @cotal-ai/core@0.180.0
  - @cotal-ai/seat@0.180.0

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

### Patch Changes

- Updated dependencies [3b5bde1]
- Updated dependencies [0413abe]
- Updated dependencies [c7f487b]
  - @cotal-ai/core@0.179.0
  - @cotal-ai/workspace@0.179.0
  - @cotal-ai/seat@0.179.0

## 0.178.0

### Patch Changes

- 9370503: Starting a manager with a malformed roster leaves its saved definition unchanged, and the dry run shows why the start would fail.
- Updated dependencies [aca749c]
- Updated dependencies [a68895e]
- Updated dependencies [ee23092]
- Updated dependencies [9370503]
  - @cotal-ai/workspace@0.178.0
  - @cotal-ai/core@0.178.0
  - @cotal-ai/seat@0.178.0

## 0.177.0

### Minor Changes

- 0bb3186: A launcher can now list the commands and skills a harness offers in a directory before any agent starts, and start an agent with one of them as its first turn. The Manager's new `harness-commands` read (`{ agent, cwd }`) asks Claude Code, Codex, pi or OpenCode 2.x in that directory and answers the entries a seat's `command` takes, or `supported: false` with a reason for a harness whose seats run no commands; it starts no seat and is granted where `list-dir` is. `spawn` takes `firstCommand: { target, name, args? }` and its acceptance names `firstCommand.id`. The agent queues the command under that id before any other and runs it as its first turn through its own command lane once the harness runs commands, and `command-state` reports a refusal. The Manager cluster advances to revision 54.

### Patch Changes

- dc37dd9: Managed spawn reports when the manager cannot read a persona and tells you which file and directory permissions to check.
- 086bf0e: `cotal supervise` tells you to remove or repair an invalid saved seat-cap record before restarting the manager.
- Updated dependencies [d03e96f]
- Updated dependencies [d649b5f]
- Updated dependencies [0bb3186]
- Updated dependencies [d8723ea]
- Updated dependencies [8aa785c]
- Updated dependencies [a450399]
- Updated dependencies [24c84fe]
  - @cotal-ai/core@0.177.0
  - @cotal-ai/workspace@0.177.0
  - @cotal-ai/seat@0.177.0

## 0.176.6

### Patch Changes

- Updated dependencies [664698a]
- Updated dependencies [d91500c]
  - @cotal-ai/workspace@0.176.6
  - @cotal-ai/core@0.176.6
  - @cotal-ai/seat@0.176.6

## 0.176.5

### Patch Changes

- Updated dependencies [8c884a8]
- Updated dependencies [e9f798e]
  - @cotal-ai/workspace@0.176.5
  - @cotal-ai/core@0.176.5
  - @cotal-ai/seat@0.176.5

## 0.176.4

### Patch Changes

- 7fd5c5c: Adopt released seats on local user-auth spaces when their granted permissions match, even if the saved persona lists capabilities the space did not grant.
- 6831283: Manager parts now call the parts that own these operations directly, through the Manager's parts record, instead of through a Manager method that only forwarded the call. Exports, commands and wire behaviour are unchanged.
- 0b62901: Show how to retry a launch with a valid persona name, identify broken persona links, and keep the selected catalog in persona list suggestions.
- 8339e33: Keep the requested space and broker in the roster command shown for an invalid manager ID, so it lists the manager the retry can use.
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
  - @cotal-ai/workspace@0.176.4
  - @cotal-ai/core@0.176.4
  - @cotal-ai/seat@0.176.4

## 0.176.3

### Patch Changes

- 4d8b2e3: The Manager's start-time state object now also holds its instance id, and is renamed for what it holds: what start learns about the manager. The internal parts read the instance id from it instead of through a callback each. Exports, commands and wire behaviour are unchanged.
- @cotal-ai/core@0.176.3
  - @cotal-ai/seat@0.176.3
  - @cotal-ai/workspace@0.176.3

## 0.176.2

### Patch Changes

- bd5afe9: Remote Managers briefly wait and retry when another Manager in the same space is still registering, before requesting host repair.
- dcccbd9: Foreground spawn previews name unavailable working directories and explain how to retry, prepared persona catalogs work offline with a planned broker address, and manager start help explains when to select by name or by instance ID.
- a51906d: The Manager now keeps its space authentication state (the trust material and whether the space is user-auth) in one object that start fills in, and passes it to the internal parts that read it instead of a callback per value. Exports, commands and wire behaviour are unchanged.
- @cotal-ai/core@0.176.2
  - @cotal-ai/seat@0.176.2
  - @cotal-ai/workspace@0.176.2

## 0.176.1

### Patch Changes

- Updated dependencies [fc7712c]
  - @cotal-ai/workspace@0.176.1
  - @cotal-ai/core@0.176.1
  - @cotal-ai/seat@0.176.1

## 0.176.0

### Patch Changes

- 9f6623a: Plain chat points to `:to` for channel history, `pending` lists its broker and credential options, and service and manager help show that `--foreground` and `--dry-run` can be used together.
- 5f75575: A Claude seat that your organization's managed settings stop at startup now fails with Claude's full reason, such as `disableSideloadFlags` refusing `--plugin-dir`. The manager kept only the last 160 characters of the agent's final output line, which cut off the cause that Claude prints first. It now keeps that line whole, up to 4096 characters. The Claude connector docs also describe how an administrator installs the Cotal plugin through managed settings.
- e1c3f6c: Fix the CLI smoke test so it recognizes the live replacement manager in model catalog refresh guidance.
- 86b1acd: The Manager now keeps its hosting authority in its read-only config, and its internal parts read it from there instead of through a callback each. Exports, commands and wire behaviour are unchanged.
- 3fd972e: Remove nine private Manager forwarders that only the Manager itself called (boot's start and execution-record claim, the stop path's goal-writer, session-plane, chat-session and reconcile-drain steps, the release of managed agents and a stopped seat's goal cancel), so the Manager calls the owning part directly. Exports, commands and wire behaviour are unchanged.
- 4d2a366: Move the manager's service-endpoint serve state (the serve handle, its connection, identity, grant and current credential) from the Manager into the serve plane that registers it, which boot, credential renewal, the goal writer, seat launch, seat stop, spawn-goal and retirement now read directly instead of through per-field accessors. Exports, commands and wire behaviour are unchanged.
- Updated dependencies [e9bcb31]
- Updated dependencies [56b6dc1]
- Updated dependencies [5c49fdd]
- Updated dependencies [089f68d]
  - @cotal-ai/core@0.176.0
  - @cotal-ai/workspace@0.176.0
  - @cotal-ai/seat@0.176.0

## 0.175.3

### Patch Changes

- d3b463e: Batch the workflow inventory at manager startup so a long history of finished runs does not prevent recovery of interrupted runs.
- Updated dependencies [3e4e94e]
- Updated dependencies [03b122e]
- Updated dependencies [35e08ac]
- Updated dependencies [1d07abd]
- Updated dependencies [5406c82]
  - @cotal-ai/workspace@0.175.3
  - @cotal-ai/core@0.175.3
  - @cotal-ai/seat@0.175.3

## 0.175.2

### Patch Changes

- 6da28b5: Move the manager's goal-writer state (the goal-writer connection, its identity and credential, the boot goal-index reconcile flag, and the accepted-goal map) from the Manager into the goal writer, which credential renewal, the serve plane, spawn-goal, seat stop and command dispatch now read directly instead of through per-field accessors. Exports, commands and wire behaviour are unchanged.
- 8a4092a: Move the manager's session plane state (the session plane, the session-ledger connection, identity and credential, and the session-key renewal timer) from the Manager into the serve plane that creates it, which credential renewal and terminal input now read directly instead of through per-field accessors. Exports, commands and wire behaviour are unchanged.
- a4ed1cf: Retry Manager credential renewal promptly after a temporary authority failure, and tell callers when to retry a hosted workflow status read.
- Updated dependencies [7ca1d02]
- Updated dependencies [138db65]
- Updated dependencies [5bf58dd]
- Updated dependencies [d4ecdff]
- Updated dependencies [c940ed9]
- Updated dependencies [a2486a2]
- Updated dependencies [beddddf]
  - @cotal-ai/core@0.175.2
  - @cotal-ai/workspace@0.175.2
  - @cotal-ai/seat@0.175.2

## 0.175.1

### Patch Changes

- @cotal-ai/core@0.175.1
  - @cotal-ai/seat@0.175.1
  - @cotal-ai/workspace@0.175.1

## 0.175.0

### Minor Changes

- e91ed5b: T3 Code, Zed and other Agent Client Protocol clients can now spawn and drive Cotal agents through the new `@cotal-ai/acp` extension and its `cotal acp` command.
  
  `cotal acp` serves ACP v1 on standard input and output. A client thread is one managed agent: its first prompt spawns the agent through the space's manager in the thread's folder, with the model, reasoning variant, persona, channel and machine the thread chose, and the agent keeps running when the client closes. The thread follows the agent's event channel, so an application without an event plane is not offered. Session list shows the managed agents in a folder, loading one replays what its event channel still holds, deleting one hides that run, and `/despawn`, `/roster` and `/channels` answer in the thread. A later prompt is typed into the agent's terminal through the manager's `input` command, so it arrives as the user's own words, and its turn ends once the agent has started working and stopped again. An agent whose runtime owns no terminal input, such as tmux, refuses it, and the prompt fails with the manager's reason. A client that runs terminals is offered a sign-in that runs `cotal login` or, with no space recorded, `cotal setup`. Stopping a turn interrupts the agent through the manager's new `interrupt` command, and the turn ends as cancelled, also when the agent cannot be stopped. Forwarding an agent's questions is not available yet. `@cotal-ai/cli` names the package when `cotal acp` runs before the extension is added, and `@cotal-ai/workspace` records `acp` as a Cotal home entry and offers the `input` and `interrupt` control calls.
  
  The manager serves a new targeted `interrupt` command, contract revision 53. It writes the key a seat's connector declares in the new `Connector.interruptKey` into the seat's terminal, and it is granted as `input` is. The Claude Code and Pi connectors declare Escape.
  
  On a space where people sign in, a person now controls every agent under their own owner without the `admin` scope. Their manager view carries `inspect` and `ps` and owner-mode `input`, `interrupt`, `despawn` and `attach`, whatever their scope, and their sign-in reads those agents' event channels live and through its own history reader. These rights come from the ledger row being a person's, never from a scope token, so no agent credential holds them. They ride the person's sign-in, so a program running as that person where they are signed in can use them. `cotal acp` reads through that sign-in, takes your managers from the auth service's `/manager-instances` list, reads your agents from every live one, sends each agent's commands to the manager that holds it, and names each agent `acp_<id>`, a valid actor name there. A thread loaded without a grant that may spawn offers only the agent's own model and cannot start another, and `cotal acp` stops, sending nothing, when the machine's sign-in is granted again or changes account. `@cotal-ai/core` adds a `publisher` filter to `channelHistoryPage` and an optional `AuthProvider.listManagerInstances`, which `@cotal-ai/auth` implements. `@cotal-ai/workspace` adds `ownManagerInstances`, `userSignInAuth`, `signInChange`, an observer `lifecycleUid` option, and a `gone` list on the `ps` reply for registrations whose host is gone. A control call whose own chosen run was replaced is now reported as refused before submission, with `preSubmitRefusal` and `selectedSeatChanged`, so a picker `cotal attach` exits as a refusal (`TARGET_NOT_FOUND`) and `cotal team agent remove` reports refused where they reported a failure or an unknown outcome; nothing was ever sent in that case.

### Patch Changes

- 2262df5: Keep the intended space, broker and stop options in agent-control retries, and show how to find a full manager ID when noninteractive attach gets a malformed one.
- 80a9729: Move the manager's credential-renewal state (the daemon renewal ownership flags, the endpoint-serve renewal timer, the secret store identity, the remote standing credentials and their renewal and adoption promises, the renewal debt, and the credential push bookkeeping) from the Manager into the credential-renewal part, which the broker transport, boot and serve plane now read directly instead of through per-field accessors. Exports, commands and wire behaviour are unchanged.
- Updated dependencies [e91ed5b]
- Updated dependencies [4907c2d]
  - @cotal-ai/workspace@0.175.0
  - @cotal-ai/core@0.175.0
  - @cotal-ai/seat@0.175.0

## 0.174.4

### Patch Changes

- 6a9e42c: Move the manager's construction-time settings (space, broker, workspace root, secret store, lifecycle id, seat and session ceilings, and the readiness and retry timings) into one internal config object that every manager part reads directly, instead of reading each through its own accessor. Exports, commands and wire behaviour are unchanged.
- 0ddea2f: Validate public exchange ports and first-time identity provider signing keys before startup, and show how to launch a user-auth space with a public exchange.
- Updated dependencies [a2c9581]
- Updated dependencies [8aceac1]
- Updated dependencies [bd76aab]
- Updated dependencies [a9413a5]
- Updated dependencies [d4633a8]
  - @cotal-ai/workspace@0.174.4
  - @cotal-ai/core@0.174.4
  - @cotal-ai/seat@0.174.4

## 0.174.3

### Patch Changes

- e8dfc55: Report the startup confirmation error and exit nonzero when a detached Claude launch fails after joining the mesh.
- 7b4ce5a: Keep the selected application, refresh request and explicit broker when the model catalog report suggests asking another manager.
- 22f7fa9: Reject invalid manager names without overwriting saved settings, and keep the selected space, broker and manager in noninteractive attach guidance.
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
  - @cotal-ai/seat@0.174.3

## 0.174.2

### Patch Changes

- Updated dependencies [7b7e60c]
- Updated dependencies [1e5fbb4]
  - @cotal-ai/core@0.174.2
  - @cotal-ai/workspace@0.174.2
  - @cotal-ai/seat@0.174.2

## 0.174.1

### Patch Changes

- Updated dependencies [0d29594]
  - @cotal-ai/workspace@0.174.1
  - @cotal-ai/core@0.174.1
  - @cotal-ai/seat@0.174.1

## 0.174.0

### Minor Changes

- 5053a5e: An agent's owner can now rename the agent, and every client in the space sees the new name while the agent keeps its identity. The `agent` endpoint advances to revision 4 with `set-name` `{ name }`, which only the owner's interactive session may call. The agent checks the name with the shared name rule, refuses the name of another live agent compared lowercased, changes its card's display name and republishes presence at once; refusals are typed with the `ai.cotal.agent.name-refused` detail (`name-invalid` or `name-taken`), and the current name again changes nothing. Messages sent afterwards carry the new `from.name`, and stored history keeps the old one. `CotalEndpoint.setCardName` makes the change, and an endpoint that watches presence reports a changed display name as a `presence` update and a `roster` event. A manager keeps a seat's last shown name apart from its alias and passes it as `COTAL_DISPLAY_NAME` (`LaunchOpts.displayName`) when it starts the seat again after a crash or a preserved resume, so the seat comes back under the same alias and actor with its last name. `ps`, resume commit and name allocation find a renamed seat by its principal, and in user mode a new spawn does not take a renamed agent's actor.

### Patch Changes

- 31d4578: Move the connector rows, the boot notes and the unavailable-connector refresh out of `manager.ts` into the internal connector inventory, which other manager parts now hold and read directly. The package's exports are unchanged.
- ec11157: Remove the manager's lease accessors and its unused per-owner seat count, so manager boot and stop now call the lease keeper directly and smokes read the count from the names-and-capacity part. Exports, commands and wire behaviour are unchanged.
- 0d86b2d: Detached spawn accepts catalog names ending in `.md` and prints a command to restore a missing default persona on the manager's host.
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
  - @cotal-ai/seat@0.174.0

## 0.173.0

### Patch Changes

- dc60a3b: Manager directory commands now tell you to pass an absolute path on the manager host when you supply a relative one. The CLI reports a confirmed refusal without echoing the supplied path.
- Updated dependencies [e268f34]
- Updated dependencies [e489bae]
- Updated dependencies [7bce605]
- Updated dependencies [f79e065]
- Updated dependencies [5beae54]
- Updated dependencies [871b5b3]
  - @cotal-ai/core@0.173.0
  - @cotal-ai/seat@0.173.0
  - @cotal-ai/workspace@0.173.0

## 0.172.2

### Patch Changes

- e93f99e: When the recorded local broker is down, `cotal endpoint deregister` tells you where to restart it and confirms that no registration deletion was attempted.
- 8b77abe: Let self-update finish when a daemon-hosted Manager starts with the Claude Code connector, and keep a closing parent channel from crashing that Manager.
- 584ab32: Manager install help now explains that unit installation and preview are unsupported and shows how to run the manager from your own unit.
- 03c937e: Speed up hosted Manager restarts by verifying existing broker contracts without trying to publish them again.
- Updated dependencies [801c561]
- Updated dependencies [ed5599e]
- Updated dependencies [731d13e]
- Updated dependencies [6b69068]
- Updated dependencies [ef90254]
- Updated dependencies [e09d43d]
  - @cotal-ai/workspace@0.172.2
  - @cotal-ai/core@0.172.2
  - @cotal-ai/seat@0.172.2

## 0.172.1

### Patch Changes

- 6e98cc0: When an endpoint invocation times out before sending the command, the CLI tells you to change only `--timeout` on the original command without displaying its argument values.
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
- Updated dependencies [2037c77]
  - @cotal-ai/workspace@0.172.1
  - @cotal-ai/core@0.172.1
  - @cotal-ai/seat@0.172.1

## 0.172.0

### Minor Changes

- de93c7e: A Claude Code seat that Cotal launches on a signed-in space now lets its owner answer Claude's tool permissions from another session, while Claude's own dialog stays open.
  
  The plugin registers `PermissionRequest` and `SubagentStop`. The hook relay holds a `PermissionRequest` past its 2-second deadline once a proven connector has it, and the control server passes each handler a signal that aborts when the hook's connection closes. The connector opens each permission as a prompt on the agent's own `agent` endpoint, offered for 7 days, and hands Claude the remote allow or deny. It settles a prompt from what Claude reports later: a closed hook connection, a batch that ran a call with the same scope, tool and input, or the end of that scope's turn. A call the remote deny refused is listed in Claude's batch with the deny's message as its result, and it does not count as a call that ran. `AskUserQuestion` and `ExitPlanMode` stay with Claude's dialog. On Windows the hook answers each permission itself with no decision and the connector warns once. `MeshAgent.prompts` exposes the agent's prompt desk to a connector. A connector can declare `prompts`, and every Manager `status.connectors` row now carries `prompts`, true when the connector declares it and the mesh is user-auth. The Manager cluster advances to revision 52, whose closed status schema a revision-51 reader rejects. `HookHandle` takes a third argument, the hook's connection context, so code that calls a handler typed as `HookHandle` passes one.

### Patch Changes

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
  - @cotal-ai/seat@0.172.0

## 0.171.5

### Patch Changes

- cf8aa51: Move the manager's boot sequence (execution admission, connect, registration, instance lease and the frozen-gate heal) into its own component without changing the manager API.
- 4471d1c: Route the broker transport's own dials through the manager's dial again, so a test that replaces the manager's dial intercepts them as it did before the transport moved into its own component.
- 56b1500: Build each manager component's dependencies in a factory beside the component instead of inline in the manager, without changing what any dependency reads.
- 87ae094: Move resuming a preserved manager, with its commit and finalize doors, into its own component without changing the manager API.
- 59bee02: Credential renewal reads the delivery shard through its deps instead of importing the Manager class, so the manager module is no longer part of an import cycle.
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
  - @cotal-ai/seat@0.171.5

## 0.171.4

### Patch Changes

- a4c17c8: Move the manager's broker dials, connection tracking and scoped executor connections into their own component without changing the manager API.
- 930d522: Move the connector inventory the manager takes at boot into its own component without changing the manager API.
- 4dd2f49: Move connector and harness resolution for a launch into its own component without changing the manager API.
- 1c6566a: Move manager preservation (prepare, commit, abort, the cut over each seat, and adoption of released seats) into its own component without changing the manager API.
- 28853bf: Move the launch readiness race, the exit watch and the exit transcript tail into their own component without changing the manager API.
- 32f3687: Move the `start` and `launch` control doors into their own component without changing the manager API.
- 79cc63c: Move the manager's status, seat list and model catalog reads into their own component without changing the manager API.
- Updated dependencies [38a233e]
- Updated dependencies [7f6cda9]
- Updated dependencies [8c2d0c9]
- Updated dependencies [29564fe]
- Updated dependencies [a58d5bf]
- Updated dependencies [b393c16]
- Updated dependencies [85c0a50]
  - @cotal-ai/core@0.171.4
  - @cotal-ai/workspace@0.171.4
  - @cotal-ai/seat@0.171.4

## 0.171.3

### Patch Changes

- 0d30c48: Explain the platform requirements before starting the built-in PTY manager on musl or installing the Linux daemon service without systemd.
- 6a68aab: Move the manager's typed command table and the control admission it shares with the control door into their own component without changing the manager API.
- 072f467: Move the persona catalog doors (define, remove, list and show) into their own component without changing the manager API.
- 9aca8fe: Move serving `spawn` and `launch` as goals, with the cached acceptance a retry reads, into its own component without changing the manager API.
- bc32f2b: Move typing into a seat's terminal and opening its attach and console sessions into their own component without changing the manager API.
- 7da2bcd: Correct the manager restart smoke test to verify that repeating a detached spawn leaves the running worker unchanged even when its mesh presence is offline.
- Updated dependencies [d4b3949]
- Updated dependencies [f900d77]
- Updated dependencies [fdac103]
- Updated dependencies [342d8af]
- Updated dependencies [b647c12]
- Updated dependencies [eb7fd6a]
  - @cotal-ai/core@0.171.3
  - @cotal-ai/workspace@0.171.3
  - @cotal-ai/seat@0.171.3

## 0.171.2

### Patch Changes

- bf9f8a8: Move seat stop, exit cause recording, recursive reap and the named despawn doors into their own component without changing the manager API.
- 31dc8ae: Keep the requested space in broker preset retries and preserve the saved manager settings when a console host override or stack start is rejected.
- 112c892: Fix `cotal down` leaving delivery and the broker running when the manager records a completed stop and exits during the receipt check.
- 00be9bc: Retry the startup scan after a broker interruption so eligible workflow runs can resume without another manager restart.
- a55bdb0: Refuse invalid spawn arguments and inaccessible working directories before provisioning credentials, reject pi resume flags, and remove Hermes launch credentials, sockets and disposable profiles after stopping.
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
  - @cotal-ai/seat@0.171.2

## 0.171.1

### Patch Changes

- @cotal-ai/core@0.171.1
  - @cotal-ai/seat@0.171.1
  - @cotal-ai/workspace@0.171.1

## 0.171.0

### Patch Changes

- 16a50e3: Move the renewal of the manager's own standing credentials into its own component without changing the manager API.
- 096501f: Move the goal-writer connection and the goal index it reconciles into its own component without changing the manager API.
- a4fa66d: Move the core of agent start into the launch component without changing the manager API.
- 62ee06a: Move the agent-start path out of the launch component into its own component without changing the manager API.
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
  - @cotal-ai/seat@0.171.0

## 0.170.0

### Patch Changes

- 7e7f28a: Daemon-hosted Managers register the Claude Code wake channel before offering Claude Code installed after startup.
- 4a210ef: Call the manager components directly from the spawn path without changing the manager API.
- bbf57d4: Move the per-owner seat ceiling into the name and capacity component without changing the manager API.
- df23df2: Move pure manager helpers out of the manager class without changing the manager API.
- f797b4c: Move the launch path's spawn-directory, connector inventory, refusal and persona steps into their own component without changing the manager API.
- b4d4cc1: Move the managed seat types into their own module without changing the manager API.
- 20ff353: Hosted workflows resume from their journals when JetStream returns after a broker outage interrupts a journal write.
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
  - @cotal-ai/workspace@0.170.0
  - @cotal-ai/core@0.170.0
  - @cotal-ai/seat@0.170.0

## 0.169.0

### Minor Changes

- a59864f: A connector's local control endpoint no longer trusts whoever holds its name, and sessions launched before this release must be restarted. A hook used to send the endpoint key in its first frame and print whatever came back, so another local user who took the socket or pipe name after the connector's server exited received the key and could answer the hook. Each connection now runs the control exchange: the client and the server each prove with HMAC-SHA256 over fresh nonces that they hold the key, the reply carries a MAC, the hook's delivery receipt carries a MAC over that reply, and neither side sends the key. Every line is bounded in bytes before it is parsed, every reply included. The lifecycle hooks, the Manager's cooperative stop and session calls, and the Hermes Python hooks all move to it. The Hermes bridge adapter now presents a token derived from the key (HMAC-SHA256 over `cotal-hermes-bridge/1`) in place of the key. A client waits at most 1 second for the server's proof, and a server drops a connection that proves nothing within 5 seconds.
  
  The exchange has a version, `CONTROL_PROTOCOL_VERSION` (1), that travels with the key: `LaunchSpec.control` is now `{ path, token, version }`. The key moves to new carrier names: the launch material carries `controlKey` and `controlVersion`, and a hand-driven session sets `COTAL_CONTROL_KEY` and `COTAL_CONTROL_VERSION=1`. A hook or connector from an earlier release finds no key in a new launch, so one that requires a control endpoint refuses to start, and this release refuses the old `controlToken` and `COTAL_CONTROL_TOKEN`. An earlier Hermes launcher mints its own key and keeps running its own sidecar and gateway. A key without a version, a version a build does not speak, and a peer of another version are all refused, with no fallback. A hand-set key with whitespace around it and a version set without a key are refused, by the TypeScript and Python readers alike. A Claude Code session that reloads its plugin after the upgrade re-reads launch material written before it, which has no version, so it refuses until the session is restarted. `materialEnv` takes `control` (the endpoint) in place of `controlToken`, and `controlEndpoint` takes the launch's artifact list as its third argument.
  
  Off Windows each launch's control socket now sits in a directory of its own, `cotal-ctl-<id>` under the temp directory, named from the key. Minting the endpoint creates it with mode 0700 and refuses one that already exists, the server checks its owner and mode before it binds and never creates it, every client checks it before it connects, and the launcher removes it with the launch's other artifacts. A directory that is missing or fails the check counts as no endpoint, so a hand-driven `COTAL_CONTROL_SOCKET` must point into a private directory that exists. A Hermes stop now waits for the gateway to exit in every mode before it removes that directory, and keeps the directory when it cannot prove the exit. Hermes standalone mode keeps its own `cotal-hermes-*` directory instead, which nothing removes. The Hermes bridge socket moves beside the control socket, and a Hermes adapter whose bridge directory is not private reports a permanent error instead of a connected platform that drops its replies. `@cotal-ai/core` exports the exchange (`clientExchange`, `serverExchange`, `controlCall`, `checkControlSocketDir`, `assertControlSocketDir`, `assertControlEndpoint`), and `clientExchange` and `controlCall` require `maxReplyBytes` as a finite, non-negative whole number; `tokenMatches`, `AUTH_DEADLINE_MS`, `MAX_FRAME_BYTES` and `HANDOFF_RECEIPT` are no longer exported by `@cotal-ai/connector-core`.

### Patch Changes

- a9cb553: Support `--json` and `--plain` on `cotal update --auto` and `--notify`, allow `cotal persona edit --json` and `cotal endpoint describe --refresh`, reject impossible calendar dates in `cotal history --since`, refuse `cotal ps --slots` cleanly on open and user-auth spaces, and report `TARGET_NOT_FOUND` when `cotal attach <name> --on <instance>` names an absent agent.
- a3d78c7: Daemon-hosted Managers install and register the Claude Code wake channel without preparing a local space and report Claude Code as unavailable if setup fails.
- f25d7ff: Discover newly installed agent applications on the Manager's existing PATH during launch, model catalog and status reads without restarting, while preserving already resolved application paths.
- 0a67fab: Extract user-mode provisioning and delegated handoff composition behind live manager dependencies without changing the manager API.
- 67d9a30: Recover workflow runs after an activation stops before recording its status, reject unsupported check and resume flags before connecting, and keep missing-run remedies on the selected space and manager.
- 7775e33: Stop local stacks cleanly during pending launches, clear reused process records safely, preserve crash-recovery delivery credentials, and stop deleted-folder default stacks without orphaning their daemons.
- 63724bb: Keep manager turn relay state in a dedicated internal component while preserving turn acceptance, retry answers, deadlines and once-task recovery.
- 320fd05: Report application startup failures truthfully, retain actionable diagnostics, leave unsupported event planes off by default, and distinguish unavailable applications from missing executables during setup.
- Updated dependencies [ec01e0a]
- Updated dependencies [f5aee20]
- Updated dependencies [a9cb553]
- Updated dependencies [a59864f]
- Updated dependencies [a3d78c7]
- Updated dependencies [e9bee41]
- Updated dependencies [58c16f7]
- Updated dependencies [55e3e40]
- Updated dependencies [37a700f]
- Updated dependencies [9ecacd7]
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
  - @cotal-ai/seat@0.169.0

## 0.168.0

### Patch Changes

- 5c54061: Keep static chat sessions, credential renewal, and lifecycle reconciliation in a dedicated internal component without changing their behavior.
- 818992b: Move the manager instance liveness lease into its own module. Behaviour and the package exports are unchanged; `ManagerInstanceLeaseHeld` is still exported from the package entry.
- f60af89: Keep manager name reservations and capacity accounting in one internal component while preserving spawn, resume and slot-release behavior.
- bd5b41b: The dashboard and manager console restrict browser scripts to their own assets and omit referrers.
  
  Both surfaces send Content-Security-Policy and X-Content-Type-Options headers. Dashboard launch links retain their single-use exchange. The manager console removes its launch token from the address bar after its page scripts load.
- Updated dependencies [4ad482d]
- Updated dependencies [6546892]
- Updated dependencies [97a8f1a]
- Updated dependencies [b0e70a5]
  - @cotal-ai/core@0.168.0
  - @cotal-ai/seat@0.168.0
  - @cotal-ai/workspace@0.168.0

## 0.167.0

### Patch Changes

- 735dcd2: Keep managed lifecycle retirement state in an internal coordinator without changing the manager API or teardown ordering.
- 5b5d19e: Keep seat custody and successor recovery in a dedicated internal component without changing managed agent behavior.
- b7b152b: Keep control-service registration, recovery and session authority in an internal coordinator without changing manager APIs.
- 6f4c67b: Keep managed session recovery and transcript provenance in a dedicated internal component without changing restart behavior.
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
  - @cotal-ai/seat@0.167.0

## 0.166.3

### Patch Changes

- Updated dependencies [5b96741]
- Updated dependencies [c1734e0]
- Updated dependencies [3eeb06f]
- Updated dependencies [ec9b5cb]
- Updated dependencies [de1995a]
  - @cotal-ai/workspace@0.166.3
  - @cotal-ai/core@0.166.3
  - @cotal-ai/seat@0.166.3

## 0.166.2

### Patch Changes

- e7f9ee0: Remove unused retained connector release sets after publication while keeping releases used by local Managers, the daemon and surviving seats, and preserving older sets with unknown seat provenance.
- Updated dependencies [e7f9ee0]
  - @cotal-ai/workspace@0.166.2
  - @cotal-ai/core@0.166.2
  - @cotal-ai/seat@0.166.2

## 0.166.1

### Patch Changes

- 43cbc00: Repair the persona endpoint smoke helper so invocation checks reach the live endpoint instead of failing on a missing method.
- Updated dependencies [5d4ffaf]
- Updated dependencies [04338d1]
- Updated dependencies [1eed7a4]
- Updated dependencies [eaffa0a]
- Updated dependencies [ef7e5c4]
- Updated dependencies [d4eee72]
- Updated dependencies [2708bfd]
- Updated dependencies [3fb9ae2]
  - @cotal-ai/seat@0.166.1
  - @cotal-ai/workspace@0.166.1
  - @cotal-ai/core@0.166.1

## 0.166.0

### Minor Changes

- eb012be: Withdraw harness permission requests, released in 0.165.0. A Claude Code connector no longer holds a permission prompt for its owner to answer from another session, so Claude Code's own dialog is the only way to answer one. This removes the `perm` answer subject, the `cotal_permissions_<space>` bucket and its readers, the `@cotal-ai/core/permissions` export, the `request` field on a presence condition and `permissionRequests` on a Manager `status.connectors` row. The Manager cluster advances to revision 51. A space set up on 0.165 keeps the bucket, which this release neither reads nor writes.

### Patch Changes

- 5c46721: Document that journal action smoke coverage does not establish a shipped spawn or launch path, and print that scope in the manager wiring suite.
- 6446895: A manager's standing connections that the broker closed as their old credentials expired now come back as soon as the renewed credentials are adopted. The manager's own endpoint used to stay down until its reconnect backoff ended, up to a minute, and the goal-writer and session-ledger connections waited a fixed second. `CotalEndpoint.refreshCredsRequestSafe()` now redials an endpoint that is re-establishing instead of refusing. A closed standing connection makes its first re-dial attempt when an in-flight renewal adopts, and a goal-writer or session-ledger connection whose credential expired makes it at once, which starts the renewal.
- b70b433: Retry rejected standing credential renewals before the current credentials expire so manager connections retain their native identities.
- 69a37b7: Cover a manager authorization refusal during terminal attachment reconnection, including terminal restoration and session cleanup.
- 98466e7: Remove unused internal manager exports and an uncalled workspace lookup helper without changing the public package API.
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
  - @cotal-ai/seat@0.166.0

## 0.165.4

### Patch Changes

- 0ba9fe1: Report a repeated remote persona create as an ownership refusal, preserve the saved file, and point to local editing on the manager's host.
- Updated dependencies [16d0381]
- Updated dependencies [20ed7a7]
- Updated dependencies [5413861]
- Updated dependencies [d5ecb99]
  - @cotal-ai/core@0.165.4
  - @cotal-ai/workspace@0.165.4
  - @cotal-ai/seat@0.165.4

## 0.165.3

### Patch Changes

- @cotal-ai/core@0.165.3
  - @cotal-ai/seat@0.165.3
  - @cotal-ai/workspace@0.165.3

## 0.165.2

### Patch Changes

- Updated dependencies [f419ba9]
- Updated dependencies [9edbf60]
- Updated dependencies [c040eec]
  - @cotal-ai/core@0.165.2
  - @cotal-ai/workspace@0.165.2
  - @cotal-ai/seat@0.165.2

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.
- 467f84b: A Manager renewal pass now re-signs a managed seat's credential when the credential will be past its renewal point by the next pass, so the seat adopts the new credential at its own renewal point. Before, a seat whose renewal point fell just after a pass warned every minute for up to six hours, and when the next pass came in the credential's last minute the seat's connection could expire before it read the new file.
- Updated dependencies [78aa32d]
  - @cotal-ai/core@0.165.1
  - @cotal-ai/workspace@0.165.1
  - @cotal-ai/seat@0.165.1

## 0.165.0

### Minor Changes

- 8325513: The owner of a Claude agent launched in a permission mode that asks can now approve or deny its permission prompts from another session, while Claude's own dialog keeps working.
  
  The first answer applies, and a denial's note reaches Claude as the reason. The connector holds each prompt on Claude's `PermissionRequest` hook and keeps one record per prompt in the new `cotal_permissions_<space>` bucket, which space setup creates and a restore recreates empty. An owner's interactive principal reads the records by binding its own lifecycle's `perm_` pull consumer, which a provisioner opens with `CotalEndpoint.openPermissionReader`; no principal can create a consumer on the bucket. Answers ride the new `cotal.<space>.perm.<agentOwner>.<agentActor>.<runtimeId>.<owner>.<actor>` rail to the one process that holds the prompt, and only the owner's interactive principals may publish there, so no agent's credential can answer its own prompt or a sibling's. A Yes at the terminal settles only prompts of the scope that ran it, so a background subagent's prompt survives the main thread's turn. `CotalEndpoint` gains `openPermissionHolder`, `openPermissionReader`, `watchPermissions` and `answerPermission`, and the `approval` presence condition can name the held prompt in `request`. Every Manager `status.connectors` row now reports `permissionRequests`, true only on a user-auth mesh, and the Manager cluster advances to revision 50. A static mint refuses to mark a credential interactive, and on an open mesh prompts stay with the terminal. See SPEC §8.2.

### Patch Changes

- 1b5a7ed: An attached terminal now reports that the agent exited when the agent's own process ends, instead of reporting that it was stopped.
  
  The manager ended every live attach session with `target-despawn` when it freed a seat, and its exit watcher runs before the session sees the process exit, so a natural exit reached the caller as a stop. A seat that exits on its own, including the last exit of a spent restart budget, now ends its sessions with `process-exit`. A stop, a reap and a failed restart still end them with `target-despawn`, and a child the manager stops because its parent exited is logged as reaped instead of as exiting on its own. The session also sends the seat's last output before its end frame, which the coalescing buffer used to drop when the exit watcher ended the session first.
- 7ecfa90: Restore named inspection, model-pin audits and helper shutdown for managed static control sessions on their holding manager.
  
  Keep instance reads within the spawner's issued authority, preserve workflow starter ceilings without adding implicit reads to run-spawned helpers, and renew each seat with its original issued scope.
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
  - @cotal-ai/seat@0.165.0

## 0.164.18

### Patch Changes

- @cotal-ai/core@0.164.18
  - @cotal-ai/seat@0.164.18
  - @cotal-ai/workspace@0.164.18

## 0.164.17

### Patch Changes

- @cotal-ai/core@0.164.17
  - @cotal-ai/seat@0.164.17
  - @cotal-ai/workspace@0.164.17

## 0.164.16

### Patch Changes

- e433bee: Reconcile installed extensions automatically after a manual `npm install -g` upgrade. When automatic updates are on, the background service's scheduled check finishes any pending extension reconciliation even when the CLI is already at the latest release, and the CLI launch gate brings operator-installed official extensions current alongside the built-in connectors or refuses with `cotal update --self` if it cannot.
- Updated dependencies [e433bee]
- Updated dependencies [f305af8]
  - @cotal-ai/workspace@0.164.16
  - @cotal-ai/core@0.164.16
  - @cotal-ai/seat@0.164.16

## 0.164.15

### Patch Changes

- @cotal-ai/core@0.164.15
  - @cotal-ai/seat@0.164.15
  - @cotal-ai/workspace@0.164.15

## 0.164.14

### Patch Changes

- Updated dependencies [517000a]
  - @cotal-ai/workspace@0.164.14
  - @cotal-ai/core@0.164.14
  - @cotal-ai/seat@0.164.14

## 0.164.13

### Patch Changes

- e2c838e: Stop Windows `pty` seats even when they have not written to their terminal. On Windows, stopping a `pty` seat now pins the launched root process, snapshots and pins its descendant process tree before cooperative shutdown grace, terminates any surviving members through their retained process handles after grace, and frees the seat only after every captured process and the PTY have exited.
- Updated dependencies [e2c838e]
  - @cotal-ai/workspace@0.164.13
  - @cotal-ai/core@0.164.13
  - @cotal-ai/seat@0.164.13

## 0.164.12

### Patch Changes

- Updated dependencies [4bc2211]
  - @cotal-ai/workspace@0.164.12
  - @cotal-ai/core@0.164.12
  - @cotal-ai/seat@0.164.12

## 0.164.11

### Patch Changes

- @cotal-ai/core@0.164.11
  - @cotal-ai/seat@0.164.11
  - @cotal-ai/workspace@0.164.11

## 0.164.10

### Patch Changes

- Updated dependencies [2a4d8fa]
- Updated dependencies [1ad9989]
  - @cotal-ai/core@0.164.10
  - @cotal-ai/workspace@0.164.10
  - @cotal-ai/seat@0.164.10

## 0.164.9

### Patch Changes

- Updated dependencies [3664f96]
- Updated dependencies [35db3ae]
- Updated dependencies [a926514]
  - @cotal-ai/core@0.164.9
  - @cotal-ai/workspace@0.164.9
  - @cotal-ai/seat@0.164.9

## 0.164.8

### Patch Changes

- Updated dependencies [c2db3ac]
  - @cotal-ai/workspace@0.164.8
  - @cotal-ai/core@0.164.8
  - @cotal-ai/seat@0.164.8

## 0.164.7

### Patch Changes

- 1c18181: Keep remote Manager registrations protected while their registration executor is connected.
  
  Host reconciliation now requires complete liveness evidence that both the target's serving principal and its separate registration executor are gone before changing its credential family or reopening its gate. The executor identity comes from the target gate, including for cross-owner recovery. Abandoned registrations remain recoverable, and incomplete evidence refuses recovery.
- ddf8ced: Make strict package-manager installations load all required runtime dependencies.
  
  Declare the delivery transport and Manager console codec as production dependencies. Check every published package's built JavaScript for undeclared runtime imports in the existing dependency census.
- Updated dependencies [38947c4]
- Updated dependencies [1c18181]
  - @cotal-ai/workspace@0.164.7
  - @cotal-ai/core@0.164.7
  - @cotal-ai/seat@0.164.7

## 0.164.6

### Patch Changes

- Updated dependencies [9905ad2]
- Updated dependencies [50d24a9]
- Updated dependencies [b86b5c5]
  - @cotal-ai/workspace@0.164.6
  - @cotal-ai/core@0.164.6
  - @cotal-ai/seat@0.164.6

## 0.164.5

### Patch Changes

- @cotal-ai/core@0.164.5
  - @cotal-ai/seat@0.164.5
  - @cotal-ai/workspace@0.164.5

## 0.164.4

### Patch Changes

- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [d779cec]
  - @cotal-ai/core@0.164.4
  - @cotal-ai/workspace@0.164.4
  - @cotal-ai/seat@0.164.4

## 0.164.3

### Patch Changes

- 31efd24: `cotal down` stops a process-bound seat gracefully, and a jcode seat signals its private daemon before the rest of its shutdown. A hard kill left that daemon running after the seat's terminal process was gone.
- @cotal-ai/core@0.164.3
  - @cotal-ai/seat@0.164.3
  - @cotal-ai/workspace@0.164.3

## 0.164.2

### Patch Changes

- Updated dependencies [ad89bcd]
  - @cotal-ai/workspace@0.164.2
  - @cotal-ai/core@0.164.2
  - @cotal-ai/seat@0.164.2

## 0.164.1

### Patch Changes

- 30c1f57: A participant whose name is blank is shown by its id. This covers `cotal watch`, `who`, `endpoints`, `channel members`, `join`, `chat`, the console, the compose target and palette, the terminal UI, the dashboard badge, the connector roster, orientation and inbox, a Hermes injected turn, the offline notice, the ambiguous-name error and the pending delivery label. A blank name used to print as nothing or as a line break. The same now holds for a pi mention, a once-task spawner, space delete, a DM recipient in chat, the Manager list, a legacy seat, the attach picker, the preserve refusal, teardown, the join receipt, the console agent and confirm lines, a spawn result, an anycast take or DM result, a pane label in the Manager's browser console, and the principals `cotal chat --plain` names for a shared display name.
- Updated dependencies [30c1f57]
- Updated dependencies [45a4655]
  - @cotal-ai/core@0.164.1
  - @cotal-ai/workspace@0.164.1
  - @cotal-ai/seat@0.164.1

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
  - @cotal-ai/seat@0.164.0

## 0.163.5

### Patch Changes

- d8607d7: A static mesh's refusal for another agent's event channel names `cotal auth mint`. `cotal mint` no longer issues a credential.
- aa9d3c8: Agents launched on a second computer use a numbered name when that computer cannot continue the requested name's retained transcript.
  
  The manager and connector share the acknowledged transcript startup check. Unreadable state or retained counts refuse the launch before provisioning, and pinned names are never silently renamed. Supervisor credentials can read CHAT subject counts for this check without reading message bodies. On older hosts that deny this metadata read, the manager logs the permission gap and leaves the agent's existing startup check in charge. Delegated runtimes are unchanged.
- Updated dependencies [a1cef07]
- Updated dependencies [23e3171]
- Updated dependencies [aa9d3c8]
  - @cotal-ai/core@0.163.5
  - @cotal-ai/workspace@0.163.5
  - @cotal-ai/seat@0.163.5

## 0.163.4

### Patch Changes

- 6ee44bb: The console's empty state tells you to run `cotal spawn --detach --name …`. `cotal start` exits 1 because that command was merged into spawn.
- Updated dependencies [9222e04]
- Updated dependencies [6903567]
- Updated dependencies [7ca7580]
- Updated dependencies [a8775ea]
  - @cotal-ai/core@0.163.4
  - @cotal-ai/workspace@0.163.4
  - @cotal-ai/seat@0.163.4

## 0.163.3

### Patch Changes

- Updated dependencies [cc11f40]
  - @cotal-ai/core@0.163.3
  - @cotal-ai/workspace@0.163.3
  - @cotal-ai/seat@0.163.3

## 0.163.2

### Patch Changes

- Updated dependencies [4e65a2a]
- Updated dependencies [5712551]
- Updated dependencies [7c965d7]
- Updated dependencies [7c11c40]
  - @cotal-ai/workspace@0.163.2
  - @cotal-ai/core@0.163.2
  - @cotal-ai/seat@0.163.2

## 0.163.1

### Patch Changes

- @cotal-ai/core@0.163.1
  - @cotal-ai/seat@0.163.1
  - @cotal-ai/workspace@0.163.1

## 0.163.0

### Patch Changes

- 4d2d755: Released seat adoption checks orphaned custody through the shared runtime reap guard. `adoptReleasedSeat` calls `requireRuntimeReap` so an absent custody record is refused before reaching the caller.
- 9da8da8: Remote managers recover from stalled standing credential renewals within a bounded wait. Authority requests, candidate broker preflights and adoption waits share a ten-second budget. Late candidates cannot replace current credentials, and closed serving connections use a bounded recovery attempt without replaying requests.
- Updated dependencies [ef6651a]
- Updated dependencies [f8801fc]
- Updated dependencies [94985e3]
  - @cotal-ai/workspace@0.163.0
  - @cotal-ai/core@0.163.0
  - @cotal-ai/seat@0.163.0

## 0.162.0

### Minor Changes

- 1207cf2: Include workflow permission in the default scope of a full actor grant so it can delegate the shipped default persona. Explicit scopes and existing grants remain unchanged.

### Patch Changes

- 55a5cc8: Keep manager requests flowing while its remote credentials renew. Bind the replacement serving connection before draining the old one, and use incarnation-scoped queues to prevent duplicate execution without widening permissions. Wait for outgoing supervisor, goal and session-ledger requests before reconnecting those duties. Bound retired serving drainage and report unfinished requests without retrying their effects. Retry serving issuance after an unchanged-authority gate touch so concurrent session mints do not cause renewal refusals.
- Updated dependencies [21f573f]
- Updated dependencies [03b2e19]
- Updated dependencies [74e192c]
- Updated dependencies [55a5cc8]
  - @cotal-ai/core@0.162.0
  - @cotal-ai/workspace@0.162.0
  - @cotal-ai/seat@0.162.0

## 0.161.1

### Patch Changes

- Updated dependencies [fa2aece]
  - @cotal-ai/core@0.161.1
  - @cotal-ai/workspace@0.161.1
  - @cotal-ai/seat@0.161.1

## 0.161.0

### Patch Changes

- a8373df: Computers report CPU, memory, home-volume storage and uptime through the daemon's account heartbeat and local status.
- @cotal-ai/core@0.161.0
  - @cotal-ai/seat@0.161.0
  - @cotal-ai/workspace@0.161.0

## 0.160.8

### Patch Changes

- c4c4d34: Show the agents running on this computer in daemon status and the desktop app. Read bounded public seat facts from each hosted Manager over its parent channel and report spaces whose inventory could not be read.
- c7c509c: Browse directories on your computer when choosing where to launch an agent.
  The Manager serves a bounded directory-only listing through the same authorized control path as working-directory validation, without opening another host service.
- Updated dependencies [c7c509c]
  - @cotal-ai/core@0.160.8
  - @cotal-ai/workspace@0.160.8
  - @cotal-ai/seat@0.160.8

## 0.160.7

### Patch Changes

- Updated dependencies [c0f7b08]
  - @cotal-ai/workspace@0.160.7
  - @cotal-ai/core@0.160.7
  - @cotal-ai/seat@0.160.7

## 0.160.6

### Patch Changes

- @cotal-ai/core@0.160.6
  - @cotal-ai/seat@0.160.6
  - @cotal-ai/workspace@0.160.6

## 0.160.5

### Patch Changes

- @cotal-ai/core@0.160.5
  - @cotal-ai/seat@0.160.5
  - @cotal-ai/workspace@0.160.5

## 0.160.4

### Patch Changes

- @cotal-ai/core@0.160.4
  - @cotal-ai/seat@0.160.4
  - @cotal-ai/workspace@0.160.4

## 0.160.3

### Patch Changes

- 0cbf6e4: Connection teardown no longer hangs when the broker closes a connection during its drain.
  Use the shared `drainAndClose` helper to end the drain wait on terminal closure or a short grace period, then close the connection.
- 94313d0: Keep recovery commands copyable in narrow terminals and command help examples concise.
  
  Mark embedded commands as code spans in daemon diagnostics, update notices, and operator guidance so the terminal renderer keeps each command together.
- Updated dependencies [0cbf6e4]
- Updated dependencies [94313d0]
  - @cotal-ai/core@0.160.3
  - @cotal-ai/workspace@0.160.3
  - @cotal-ai/seat@0.160.3

## 0.160.2

### Patch Changes

- @cotal-ai/core@0.160.2
  - @cotal-ai/seat@0.160.2
  - @cotal-ai/workspace@0.160.2

## 0.160.1

### Patch Changes

- @cotal-ai/core@0.160.1
  - @cotal-ai/seat@0.160.1
  - @cotal-ai/workspace@0.160.1

## 0.160.0

### Patch Changes

- Updated dependencies [27135c6]
- Updated dependencies [409fbe8]
  - @cotal-ai/workspace@0.160.0
  - @cotal-ai/core@0.160.0
  - @cotal-ai/seat@0.160.0

## 0.159.1

### Patch Changes

- 0494fec: Remove abandoned Manager registrations when a computer returns after its space was removed.
  The daemon uses the governing authority's ownership and broker-liveness guard after stopping
  its child. Unsupported, refused or unconfirmed cleanup remains visible in daemon status with
  the recorded instance and a recovery command, without hosting the removed space again.
  Explicit disconnection still closes the machine service and forgets its connection intent when
  Manager registration cleanup cannot complete.
  Failed attempts to re-enable hosting retain an unconfirmed cleanup fence across restarts, so they
  cannot cause another registration removal request before a successor Manager answers.
- Updated dependencies [c43b597]
  - @cotal-ai/workspace@0.159.1
  - @cotal-ai/core@0.159.1
  - @cotal-ai/seat@0.159.1

## 0.159.0

### Patch Changes

- Updated dependencies [b6abf6c]
  - @cotal-ai/core@0.159.0
  - @cotal-ai/workspace@0.159.0
  - @cotal-ai/seat@0.159.0

## 0.158.1

### Patch Changes

- 884b619: Participant managers now resume large startup registrations after the five-minute executor expires and report revocation counts.
  
  Fresh prepare authority keeps the same account, lifecycle and executor identity while the existing frozen operation preserves completed revocations and verified-holder progress. Non-expiry failures and refused host requests still stop startup, including eviction or reconciliation failures that overlap executor expiry. Prepare connections close without a drain round trip, so expiry cannot leave startup waiting for teardown.
- Updated dependencies [884b619]
  - @cotal-ai/core@0.158.1
  - @cotal-ai/workspace@0.158.1
  - @cotal-ai/seat@0.158.1

## 0.158.0

### Minor Changes

- f7f5cc6: Remove departed Manager registrations in user-auth spaces through the governing auth service.
  
  The command verifies the account that registered the Manager and reuses the static path's broker-absence and revision guards. The embedded authority also provides a trusted space-operator door for hosted computer removal. Census hints name the command, and hosts without the operation refuse without borrowing a local signer.

### Patch Changes

- Updated dependencies [8962134]
- Updated dependencies [f7f5cc6]
  - @cotal-ai/workspace@0.158.0
  - @cotal-ai/core@0.158.0
  - @cotal-ai/seat@0.158.0

## 0.157.9

### Patch Changes

- @cotal-ai/core@0.157.9
  - @cotal-ai/seat@0.157.9
  - @cotal-ai/workspace@0.157.9

## 0.157.8

### Patch Changes

- @cotal-ai/core@0.157.8
  - @cotal-ai/seat@0.157.8
  - @cotal-ai/workspace@0.157.8

## 0.157.7

### Patch Changes

- f93e549: Retrying a managed launch after an enrollment or bearer preflight failure no longer loses the agent name.
  
  Participant managers retain the unlaunched enrollment's token and request identity in their secret store and replay them for the same caller and persona authority. Each retry carries fresh observed-spawn authorization so an uncommitted attempt can recover after the earlier observation expires. Changed authority is refused with a recovery message instead of replacing the pending token.
- @cotal-ai/core@0.157.7
  - @cotal-ai/seat@0.157.7
  - @cotal-ai/workspace@0.157.7

## 0.157.6

### Patch Changes

- Updated dependencies [4ad09f7]
- Updated dependencies [ca6f40b]
  - @cotal-ai/core@0.157.6
  - @cotal-ai/workspace@0.157.6
  - @cotal-ai/seat@0.157.6

## 0.157.5

### Patch Changes

- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.
- Updated dependencies [a722365]
  - @cotal-ai/core@0.157.5
  - @cotal-ai/workspace@0.157.5
  - @cotal-ai/seat@0.157.5

## 0.157.4

### Patch Changes

- @cotal-ai/core@0.157.4
  - @cotal-ai/seat@0.157.4
  - @cotal-ai/workspace@0.157.4

## 0.157.3

### Patch Changes

- @cotal-ai/core@0.157.3
  - @cotal-ai/seat@0.157.3
  - @cotal-ai/workspace@0.157.3

## 0.157.2

### Patch Changes

- 5072833: Hosted Managers return sooner after a daemon restart without exhausting readiness authentication attempts.
  Publish independent contract artifacts concurrently while retaining native create-only acknowledgements and digest verification. Probe the pinned endpoint after child initialization and report startup stages.
- @cotal-ai/core@0.157.2
  - @cotal-ai/seat@0.157.2
  - @cotal-ai/workspace@0.157.2

## 0.157.1

### Patch Changes

- @cotal-ai/core@0.157.1
  - @cotal-ai/seat@0.157.1
  - @cotal-ai/workspace@0.157.1

## 0.157.0

### Patch Changes

- Updated dependencies [df601ae]
- Updated dependencies [3bd9391]
  - @cotal-ai/core@0.157.0
  - @cotal-ai/workspace@0.157.0
  - @cotal-ai/seat@0.157.0

## 0.156.0

### Patch Changes

- Updated dependencies [24bf62a]
- Updated dependencies [80b1c38]
- Updated dependencies [f167bea]
- Updated dependencies [ccc9d7e]
  - @cotal-ai/core@0.156.0
  - @cotal-ai/workspace@0.156.0
  - @cotal-ai/seat@0.156.0

## 0.155.2

### Patch Changes

- @cotal-ai/core@0.155.2
  - @cotal-ai/seat@0.155.2
  - @cotal-ai/workspace@0.155.2

## 0.155.1

### Patch Changes

- bfa37d3: Pin installed first-party connectors to the generation loaded by every Manager, including ordinary up and manager-start processes. Recheck the manifest before launches through cached providers and refuse mismatches with the loaded and installed versions and a restart remedy. Existing seats and independently versioned third-party connectors remain available.
- Updated dependencies [435b339]
- Updated dependencies [c43bcd9]
  - @cotal-ai/workspace@0.155.1
  - @cotal-ai/core@0.155.1
  - @cotal-ai/seat@0.155.1

## 0.155.0

### Patch Changes

- Updated dependencies [fb752e3]
- Updated dependencies [b0bfafa]
- Updated dependencies [43cbaa0]
  - @cotal-ai/core@0.155.0
  - @cotal-ai/workspace@0.155.0
  - @cotal-ai/seat@0.155.0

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
- 27c1356: An agent can now give a helper it spawns endpoint commands it holds itself, by listing them in the helper's persona under `endpoints`.
  
  Each entry names an endpoint and its commands, such as `{ endpoint: com.example.orders, commands: [list] }`, and may add `instanceId` to hand on the commands on one instance of the endpoint only. The field works in a persona file, in the inline persona on `cotal_spawn`, in `cotal_persona`, and in a cotal-lang inline `spawn`. On a static mesh the manager measures every command against the spawner's own issued credential and refuses, by name, any command the spawner cannot call. A workflow run's spawn is measured against what the run's starter held when the run was admitted. The helper's credential carries the commands from its first mint, and every renewal keeps them. `cotal spawn --foreground` mints them for the operator's own seat. The orientation card lists the commands a seat was handed. `cotal_describe` and `cotal_invoke` take an optional `instance`, so an agent handed a command on one instance can call that instance and no other.
  
  For third-party endpoints, an issued static agent credential carries only untargeted, unjournaled commands, and the mint refuses any other shape, because a static despawn has no step that settles accepted work keyed to the retired agent. A despawn revokes the helper's ledger rows and evicts its live connections, but a credential copied off disk before then still works until it expires, as every static credential does.
  
  A per-user auth mesh refuses a persona that names `endpoints`, an empty list included, and the refusal points to `cotal service-endpoint grant`, which is how endpoint access is granted there. A manifest launch also refuses such a persona and points to `cotal spawn --detach`. Single-label endpoints such as `manager` and the `describe` and `cancel` commands are refused.
  
  A persona file whose `endpoints` key is not a valid list now fails to load, where the key used to be ignored. The manager cluster contract moves to revision 47, which adds `endpoints` to the `spawn` persona record and to `define-persona`. `@cotal-ai/core` exports `parsePersonaEndpoints`, `lowerPersonaEndpoints`, `copyPersonaEndpoints` and the `PersonaEndpoint` type, and `LaunchOpts` gains `endpoints`, which connectors forward to the session as `COTAL_ENDPOINTS`.

### Patch Changes

- ed8962e: Hosted Managers refuse new launches when first-party connector generations differ from their running generation.
  
  The daemon checks for a replaced installation before trusting the seed stamp. Refusals name the cause and the restart step for the recorded service or foreground daemon. Existing seats and stock Manager connector loading remain unchanged.
- Updated dependencies [71dbfad]
- Updated dependencies [ed8962e]
- Updated dependencies [27c1356]
- Updated dependencies [f579412]
- Updated dependencies [05bb3d3]
- Updated dependencies [f45357d]
  - @cotal-ai/core@0.154.0
  - @cotal-ai/workspace@0.154.0
  - @cotal-ai/seat@0.154.0

## 0.153.1

### Patch Changes

- @cotal-ai/core@0.153.1
  - @cotal-ai/seat@0.153.1
  - @cotal-ai/workspace@0.153.1

## 0.153.0

### Patch Changes

- ba1d826: Local seat inventory failures now show the store path, native read error and a next step.
  Plain listings no longer say that no drain was submitted.
- Updated dependencies [b4eba66]
- Updated dependencies [8d15e70]
- Updated dependencies [7aaa5bf]
- Updated dependencies [9bdc7f4]
  - @cotal-ai/workspace@0.153.0
  - @cotal-ai/core@0.153.0
  - @cotal-ai/seat@0.153.0

## 0.152.0

### Patch Changes

- 4bd669c: Show an open checkpoint's declared schema in workflow status views.
  Record it with the question and include it in both text and JSON output, without validating checkpoint answers against it.
- Updated dependencies [4bd669c]
- Updated dependencies [1f4700a]
- Updated dependencies [1fec76f]
  - @cotal-ai/core@0.152.0
  - @cotal-ai/workspace@0.152.0
  - @cotal-ai/seat@0.152.0

## 0.151.3

### Patch Changes

- Updated dependencies [6b64880]
- Updated dependencies [35ddf95]
- Updated dependencies [15b04d7]
- Updated dependencies [97e0466]
  - @cotal-ai/workspace@0.151.3
  - @cotal-ai/core@0.151.3
  - @cotal-ai/seat@0.151.3

## 0.151.2

### Patch Changes

- Updated dependencies [0adb23c]
  - @cotal-ai/workspace@0.151.2
  - @cotal-ai/core@0.151.2
  - @cotal-ai/seat@0.151.2

## 0.151.1

### Patch Changes

- Updated dependencies [dd3d984]
- Updated dependencies [f84069e]
  - @cotal-ai/workspace@0.151.1
  - @cotal-ai/core@0.151.1
  - @cotal-ai/seat@0.151.1

## 0.151.0

### Patch Changes

- 143a69e: A plain spawn of a Claude seat whose startup showed no development-channels prompt now says that mesh traffic does not wake the seat while idle: the spawn result carries `startupNotice`, `cotal spawn` prints a `STARTUP_NOTICE` warning, the `cotal_spawn` result ends with the notice, and `cotal ps` marks the seat `no idle wake`. A connector declares this with `idleWakeNeedsConfirmed`.
- af1b5da: The reap census reads manager.ts with the type checker: any value whose type carries `reap` is a runtime, so an alias, field, return value, awaited promise, conditional, rest copy or destructured binding needs no shape of its own, an untyped value fails closed, and a spread, rest copy or `Reflect.*`/`Object.*` call that takes a runtime is a bypass.
- 2dc2c93: A manager's default stop records each detachable seat it releases, so the next manager on that workspace adopts the seat or retires its lifecycle once the runtime proves it gone; a released seat that already exited is retired by the stop itself.
- 6661f53: A user-mode spawn or persona definition now refuses a name the bearer exchange cannot serve, before anything is enrolled. The name door applies the exchange's own 64-character actor bound, and auto-numbering stops at that bound instead of appending a suffix that would cross it.
- Updated dependencies [c986cc1]
- Updated dependencies [dacb515]
- Updated dependencies [143a69e]
- Updated dependencies [38f5bb2]
- Updated dependencies [7350dcc]
- Updated dependencies [e70e96d]
- Updated dependencies [e7cb990]
- Updated dependencies [6661f53]
  - @cotal-ai/core@0.151.0
  - @cotal-ai/workspace@0.151.0
  - @cotal-ai/seat@0.151.0

## 0.150.0

### Patch Changes

- b5925be: Explain delivery store incompatibility without guessing the daemon's version, and name the scoped restart path for saved local delivery services. Manager startup and renewal still refuse an unreadable answer.
- a6fb97f: Classify an absent delivery-admin responder by the transport error type. Malformed answers no longer let manager startup proceed because their error text contains a no-responder phrase.
- Updated dependencies [8e2ba65]
  - @cotal-ai/core@0.150.0
  - @cotal-ai/workspace@0.150.0
  - @cotal-ai/seat@0.150.0

## 0.149.0

### Minor Changes

- 2d497ad: `createManagerInstanceIdentity` and `createAuthInstanceIdentity` take a function that returns the identity, and call it only when the root has no record. A caller that already holds an identity passes it back from that function. The manager and the auth service no longer read the record themselves before asking for one.

### Patch Changes

- dd76ef4: A refused spawn records a failed cleanup step the same way in the CLI and the manager, and both read a caught value through one helper.
- 8c27399: A spawn request is shape-checked once, by the spawn input contract, instead of again inside the handler.
- Updated dependencies [7068f2b]
- Updated dependencies [2d497ad]
- Updated dependencies [441ed3b]
- Updated dependencies [dd76ef4]
  - @cotal-ai/core@0.149.0
  - @cotal-ai/workspace@0.149.0
  - @cotal-ai/seat@0.149.0

## 0.148.2

### Patch Changes

- @cotal-ai/core@0.148.2
  - @cotal-ai/seat@0.148.2
  - @cotal-ai/workspace@0.148.2

## 0.148.1

### Patch Changes

- @cotal-ai/core@0.148.1
  - @cotal-ai/seat@0.148.1
  - @cotal-ai/workspace@0.148.1

## 0.148.0

### Patch Changes

- Updated dependencies [c8cf718]
  - @cotal-ai/core@0.148.0
  - @cotal-ai/workspace@0.148.0
  - @cotal-ai/seat@0.148.0

## 0.147.8

### Patch Changes

- @cotal-ai/core@0.147.8
  - @cotal-ai/seat@0.147.8
  - @cotal-ai/workspace@0.147.8

## 0.147.7

### Patch Changes

- @cotal-ai/core@0.147.7
  - @cotal-ai/seat@0.147.7
  - @cotal-ai/workspace@0.147.7

## 0.147.6

### Patch Changes

- @cotal-ai/core@0.147.6
  - @cotal-ai/seat@0.147.6
  - @cotal-ai/workspace@0.147.6

## 0.147.5

### Patch Changes

- @cotal-ai/core@0.147.5
  - @cotal-ai/seat@0.147.5
  - @cotal-ai/workspace@0.147.5

## 0.147.4

### Patch Changes

- Updated dependencies [49e8694]
  - @cotal-ai/core@0.147.4
  - @cotal-ai/workspace@0.147.4
  - @cotal-ai/seat@0.147.4

## 0.147.3

### Patch Changes

- @cotal-ai/core@0.147.3
  - @cotal-ai/seat@0.147.3
  - @cotal-ai/workspace@0.147.3

## 0.147.2

### Patch Changes

- Updated dependencies [30d8538]
  - @cotal-ai/core@0.147.2
  - @cotal-ai/workspace@0.147.2
  - @cotal-ai/seat@0.147.2

## 0.147.1

### Patch Changes

- f65ebc2: Use native signing for the Manager's standing broker connections.
  The service, goal-writer and session-ledger connections use the existing connection helper with current-credential getters while retaining their identity-bound inboxes and transport policy.
- @cotal-ai/core@0.147.1
  - @cotal-ai/seat@0.147.1
  - @cotal-ai/workspace@0.147.1

## 0.147.0

### Patch Changes

- f3cc268: Keep a stopped seat's runtime custody reference during manager shutdown.
  
  Shutdown now passes the same owned handle reference into retirement as per-agent teardown, so the runtime reaper can address recorded work before footprint cleanup. Runtime exit and ownership checks are unchanged.
- Updated dependencies [b8b0ff4]
  - @cotal-ai/core@0.147.0
  - @cotal-ai/workspace@0.147.0
  - @cotal-ai/seat@0.147.0

## 0.146.0

### Minor Changes

- d312807: The shared listener proof type is `ListenerProof`, and its `target` is the store the attempt binds.
- 4536cfe: Automatic restarts now require proof that the previous seat's local work has ended.
  
  The built-in PTY runtime cannot prove detached tools have stopped, so it refuses explicit `supervise` requests before launch. Pi crash recovery and recovery of older supervised records also refuse without authoritative work closure. Ordinary launches remain supported. This is a breaking safety restriction; it does not kill surviving tools or cancel remote effects.
  
  Runtime adapters can declare `supportsWorkClosure` and provide each handle's `waitForWorkExit`. Recovery after a manager crash additionally needs a durable reference and `reapWork`. Missing, failed or timed-out proof never permits a replacement. Outstanding turns retain their existing deadline semantics rather than receiving a fabricated successful or cancelled result.

### Patch Changes

- Updated dependencies [d312807]
- Updated dependencies [4536cfe]
- Updated dependencies [6cd9b65]
- Updated dependencies [e3cfcdb]
  - @cotal-ai/workspace@0.146.0
  - @cotal-ai/core@0.146.0
  - @cotal-ai/seat@0.146.0

## 0.145.1

### Patch Changes

- @cotal-ai/core@0.145.1
  - @cotal-ai/seat@0.145.1
  - @cotal-ai/workspace@0.145.1

## 0.145.0

### Patch Changes

- Updated dependencies [d7b0be0]
  - @cotal-ai/core@0.145.0
  - @cotal-ai/workspace@0.145.0
  - @cotal-ai/seat@0.145.0

## 0.144.0

### Patch Changes

- @cotal-ai/core@0.144.0
  - @cotal-ai/seat@0.144.0
  - @cotal-ai/workspace@0.144.0

## 0.143.0

### Patch Changes

- Updated dependencies [3651b42]
  - @cotal-ai/core@0.143.0
  - @cotal-ai/workspace@0.143.0
  - @cotal-ai/seat@0.143.0

## 0.142.0

### Patch Changes

- Updated dependencies [3ad82f7]
- Updated dependencies [e16b8d9]
- Updated dependencies [32f93ed]
  - @cotal-ai/workspace@0.142.0
  - @cotal-ai/core@0.142.0
  - @cotal-ai/seat@0.142.0

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- 28b2628: Runtime integration tests now use the manager's actual command schemas.
  
  Share the spawn, stop, inspect and cancel schemas from core beside the turn contracts, preserving the manager's served contract digests. Runtime stand-ins no longer accept blank spawn fields that the manager refuses. The shared schema objects are deeply frozen so importing a schema cannot change the manager's validation.
- Updated dependencies [d389b22]
- Updated dependencies [28b2628]
  - @cotal-ai/core@0.141.11
  - @cotal-ai/workspace@0.141.11
  - @cotal-ai/seat@0.141.11

## 0.141.10

### Patch Changes

- Updated dependencies [392b738]
  - @cotal-ai/workspace@0.141.10
  - @cotal-ai/core@0.141.10
  - @cotal-ai/seat@0.141.10

## 0.141.9

### Patch Changes

- Updated dependencies [8d5f0d5]
- Updated dependencies [f6ec096]
  - @cotal-ai/core@0.141.9
  - @cotal-ai/workspace@0.141.9
  - @cotal-ai/seat@0.141.9

## 0.141.8

### Patch Changes

- 29b229c: Export one UserAuthLaunch type for the user-mode identity carried through launch options, material and manager provisioning/resume data. Check the material reader's reconstruction against the complete declared type without changing runtime validation or serialization.
- Updated dependencies [29b229c]
  - @cotal-ai/core@0.141.8
  - @cotal-ai/workspace@0.141.8
  - @cotal-ai/seat@0.141.8

## 0.141.7

### Patch Changes

- @cotal-ai/core@0.141.7
  - @cotal-ai/seat@0.141.7
  - @cotal-ai/workspace@0.141.7

## 0.141.6

### Patch Changes

- @cotal-ai/core@0.141.6
  - @cotal-ai/seat@0.141.6
  - @cotal-ai/workspace@0.141.6

## 0.141.5

### Patch Changes

- @cotal-ai/core@0.141.5
  - @cotal-ai/seat@0.141.5
  - @cotal-ai/workspace@0.141.5

## 0.141.4

### Patch Changes

- Updated dependencies [d53d362]
  - @cotal-ai/workspace@0.141.4
  - @cotal-ai/core@0.141.4
  - @cotal-ai/seat@0.141.4

## 0.141.3

### Patch Changes

- Updated dependencies [a77ee62]
  - @cotal-ai/core@0.141.3
  - @cotal-ai/workspace@0.141.3
  - @cotal-ai/seat@0.141.3

## 0.141.2

### Patch Changes

- @cotal-ai/core@0.141.2
  - @cotal-ai/seat@0.141.2
  - @cotal-ai/workspace@0.141.2

## 0.141.1

### Patch Changes

- b7471d0: Reject empty or whitespace-only `model`, `role` and `agent` arguments to `define-persona` with `bad-request` naming the field, before writing a persona. Previously, empty strings were silently treated as omitted and whitespace-only role or agent values were saved for a later launch to reject. Omitted fields retain their existing inheritance behavior. The manager cluster document advances to revision 46.
- @cotal-ai/core@0.141.1
  - @cotal-ai/seat@0.141.1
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
  - @cotal-ai/workspace@0.141.0
  - @cotal-ai/seat@0.141.0

## 0.140.8

### Patch Changes

- Updated dependencies [e477c34]
  - @cotal-ai/core@0.140.8
  - @cotal-ai/workspace@0.140.8
  - @cotal-ai/seat@0.140.8

## 0.140.7

### Patch Changes

- Updated dependencies [ee13146]
  - @cotal-ai/core@0.140.7
  - @cotal-ai/workspace@0.140.7
  - @cotal-ai/seat@0.140.7

## 0.140.6

### Patch Changes

- Updated dependencies [b415c78]
  - @cotal-ai/core@0.140.6
  - @cotal-ai/workspace@0.140.6
  - @cotal-ai/seat@0.140.6

## 0.140.5

### Patch Changes

- Updated dependencies [bcdf7b6]
  - @cotal-ai/core@0.140.5
  - @cotal-ai/workspace@0.140.5
  - @cotal-ai/seat@0.140.5

## 0.140.4

### Patch Changes

- Updated dependencies [293f937]
  - @cotal-ai/core@0.140.4
  - @cotal-ai/workspace@0.140.4
  - @cotal-ai/seat@0.140.4

## 0.140.3

### Patch Changes

- @cotal-ai/core@0.140.3
  - @cotal-ai/seat@0.140.3
  - @cotal-ai/workspace@0.140.3

## 0.140.2

### Patch Changes

- 4343432: The manager's managed-agent enrollment reader now accepts a plain `http://` agent bearer exchange URL only for a loopback IP literal, using the same `isLoopbackLiteral` rule as `cotal agent-bearer`. It used to accept `localhost`, a name whose resolution chooses where the actor token travels, and refused loopback literals such as `127.0.0.2` and `[::ffff:127.0.0.1]` that `agent-bearer` accepts.
- @cotal-ai/core@0.140.2
  - @cotal-ai/seat@0.140.2
  - @cotal-ai/workspace@0.140.2

## 0.140.1

### Patch Changes

- @cotal-ai/core@0.140.1
  - @cotal-ai/seat@0.140.1
  - @cotal-ai/workspace@0.140.1

## 0.140.0

### Patch Changes

- 4da6cf5: The manager now calls core's `managedRetirementOpId` directly at its eight retirement sites. The private `retireOpId` alias, whose whole body called that function, is gone along with its second copy of the contract. The doc on `managedRetirementOpId` now also says the id is 26 hex characters, so it is itself a lifecycle token. No behavior changes.
- Updated dependencies [485bbfe]
- Updated dependencies [4da6cf5]
  - @cotal-ai/core@0.140.0
  - @cotal-ai/workspace@0.140.0
  - @cotal-ai/seat@0.140.0

## 0.139.1

### Patch Changes

- 053f5b3: The manager's in-process pty runtime now takes its terminal size, attach scrollback and stop grace window from `@cotal-ai/seat`, which exports `DEFAULT_COLS`, `DEFAULT_ROWS`, `SCROLLBACK_ROWS` and `GRACE_MS`. It used to keep its own copies, so a change to the seat's values left in-process seats on the old size and grace while custodian seats moved. The values themselves do not change.
- Updated dependencies [644f6eb]
- Updated dependencies [053f5b3]
  - @cotal-ai/core@0.139.1
  - @cotal-ai/seat@0.139.1
  - @cotal-ai/workspace@0.139.1

## 0.139.0

### Patch Changes

- Updated dependencies [c3d4af4]
  - @cotal-ai/core@0.139.0
  - @cotal-ai/workspace@0.139.0
  - @cotal-ai/seat@0.139.0

## 0.138.2

### Patch Changes

- cb3cc0e: Replace the ten-line deliberate-stop comment block in `Manager.awaitReadiness` with its settle rule: the despawn path owns the goal's `cancel` terminal, and the promise still settles as the `deliberate` variant because the readiness timer is already cleared and the spawn's lifecycle ticket is released only on settle. Runtime behavior is unchanged.
- Updated dependencies [a2fba68]
  - @cotal-ai/workspace@0.138.2
  - @cotal-ai/core@0.138.2
  - @cotal-ai/seat@0.138.2

## 0.138.1

### Patch Changes

- 647defe: Report the seat name and reader failure when last output cannot be read after a launch exit or failed supervised recovery. Keep the original launch/recovery failure and cleanup, but no longer make a broken reader look like an empty screen. Closed-session read failures and failed recovery attaches are also reported as output unavailable rather than silently classified as empty.
- @cotal-ai/core@0.138.1
  - @cotal-ai/seat@0.138.1
  - @cotal-ai/workspace@0.138.1

## 0.138.0

### Patch Changes

- Updated dependencies [534382c]
- Updated dependencies [85f288b]
- Updated dependencies [3473992]
- Updated dependencies [789c904]
  - @cotal-ai/core@0.138.0
  - @cotal-ai/workspace@0.138.0
  - @cotal-ai/seat@0.138.0

## 0.137.0

### Patch Changes

- Updated dependencies [d02b40c]
  - @cotal-ai/seat@0.137.0
  - @cotal-ai/core@0.137.0
  - @cotal-ai/workspace@0.137.0

## 0.136.8

### Patch Changes

- @cotal-ai/core@0.136.8
  - @cotal-ai/seat@0.136.8
  - @cotal-ai/workspace@0.136.8

## 0.136.7

### Patch Changes

- @cotal-ai/core@0.136.7
  - @cotal-ai/seat@0.136.7
  - @cotal-ai/workspace@0.136.7

## 0.136.6

### Patch Changes

- @cotal-ai/core@0.136.6
  - @cotal-ai/seat@0.136.6
  - @cotal-ai/workspace@0.136.6

## 0.136.5

### Patch Changes

- Updated dependencies [e8003ed]
  - @cotal-ai/core@0.136.5
  - @cotal-ai/workspace@0.136.5
  - @cotal-ai/seat@0.136.5

## 0.136.4

### Patch Changes

- @cotal-ai/core@0.136.4
  - @cotal-ai/seat@0.136.4
  - @cotal-ai/workspace@0.136.4

## 0.136.3

### Patch Changes

- @cotal-ai/core@0.136.3
  - @cotal-ai/seat@0.136.3
  - @cotal-ai/workspace@0.136.3

## 0.136.2

### Patch Changes

- e0e6506: A hosted seat's retirement on a participant now removes the actor token, sentinel credential and health file that its enrollment wrote to the participant's secret store and disk. Before, the host released the grant and the lifecycle retired, but those files stayed behind for every hosted seat, on despawn and on a spawn's orphan rollback. A removal that fails keeps the name held instead of completing the retirement.
- @cotal-ai/core@0.136.2
  - @cotal-ai/seat@0.136.2
  - @cotal-ai/workspace@0.136.2

## 0.136.1

### Patch Changes

- @cotal-ai/core@0.136.1
  - @cotal-ai/seat@0.136.1
  - @cotal-ai/workspace@0.136.1

## 0.136.0

### Patch Changes

- Updated dependencies [f5251ae]
  - @cotal-ai/core@0.136.0
  - @cotal-ai/workspace@0.136.0
  - @cotal-ai/seat@0.136.0

## 0.135.21

### Patch Changes

- Updated dependencies [a259571]
  - @cotal-ai/core@0.135.21
  - @cotal-ai/workspace@0.135.21
  - @cotal-ai/seat@0.135.21

## 0.135.20

### Patch Changes

- @cotal-ai/core@0.135.20
  - @cotal-ai/seat@0.135.20
  - @cotal-ai/workspace@0.135.20

## 0.135.19

### Patch Changes

- @cotal-ai/core@0.135.19
  - @cotal-ai/seat@0.135.19
  - @cotal-ai/workspace@0.135.19

## 0.135.18

### Patch Changes

- f609a37: `preparePreservation` now hands out an inventory that is its own copy. A caller that edited the plan it received, then aborted the attempt, no longer widened the running seat's subscribe and allow lists or changed its launch source in the next cut.
- @cotal-ai/core@0.135.18
  - @cotal-ai/seat@0.135.18
  - @cotal-ai/workspace@0.135.18

## 0.135.17

### Patch Changes

- Updated dependencies [55e8d0b]
  - @cotal-ai/workspace@0.135.17
  - @cotal-ai/core@0.135.17
  - @cotal-ai/seat@0.135.17

## 0.135.16

### Patch Changes

- @cotal-ai/core@0.135.16
  - @cotal-ai/seat@0.135.16
  - @cotal-ai/workspace@0.135.16

## 0.135.15

### Patch Changes

- 100eb59: A supervised seat that a successor manager restarts after a crash now stays supervised when it joins after its readiness window. The seat record counts the restart as soon as the replacement launches, so a later successor no longer grants one restart past the budget. When the seat joins, its restart is armed as for one that joined in time, so its next crash restarts it in place instead of retiring it. The late join is matched only against heartbeats newer than the dead seat's.
- @cotal-ai/core@0.135.15
  - @cotal-ai/seat@0.135.15
  - @cotal-ai/workspace@0.135.15

## 0.135.14

### Patch Changes

- e3d3c6e: A clean manager stop that starts while the broker connection is reconnecting now keeps trying to release its liveness lease for up to 5 s, instead of giving up after one 2 s read. An immediate same-root restart no longer waits out the rest of the lease TTL after a short outage. When the broker still does not answer, the stop prints the reason and leaves the lease to its TTL.
- @cotal-ai/core@0.135.14
  - @cotal-ai/seat@0.135.14
  - @cotal-ai/workspace@0.135.14

## 0.135.13

### Patch Changes

- @cotal-ai/core@0.135.13
  - @cotal-ai/seat@0.135.13
  - @cotal-ai/workspace@0.135.13

## 0.135.12

### Patch Changes

- @cotal-ai/core@0.135.12
  - @cotal-ai/seat@0.135.12
  - @cotal-ai/workspace@0.135.12

## 0.135.11

### Patch Changes

- @cotal-ai/core@0.135.11
  - @cotal-ai/seat@0.135.11
  - @cotal-ai/workspace@0.135.11

## 0.135.10

### Patch Changes

- Updated dependencies [985dbc5]
  - @cotal-ai/core@0.135.10
  - @cotal-ai/workspace@0.135.10
  - @cotal-ai/seat@0.135.10

## 0.135.9

### Patch Changes

- @cotal-ai/core@0.135.9
  - @cotal-ai/seat@0.135.9
  - @cotal-ai/workspace@0.135.9

## 0.135.8

### Patch Changes

- Updated dependencies [0c09e47]
  - @cotal-ai/core@0.135.8
  - @cotal-ai/workspace@0.135.8
  - @cotal-ai/seat@0.135.8

## 0.135.7

### Patch Changes

- Updated dependencies [bb263b1]
  - @cotal-ai/core@0.135.7
  - @cotal-ai/workspace@0.135.7
  - @cotal-ai/seat@0.135.7

## 0.135.6

### Patch Changes

- Updated dependencies [65311dd]
  - @cotal-ai/core@0.135.6
  - @cotal-ai/workspace@0.135.6
  - @cotal-ai/seat@0.135.6

## 0.135.5

### Patch Changes

- @cotal-ai/core@0.135.5
  - @cotal-ai/seat@0.135.5
  - @cotal-ai/workspace@0.135.5

## 0.135.4

### Patch Changes

- @cotal-ai/core@0.135.4
  - @cotal-ai/seat@0.135.4
  - @cotal-ai/workspace@0.135.4

## 0.135.3

### Patch Changes

- @cotal-ai/core@0.135.3
  - @cotal-ai/seat@0.135.3
  - @cotal-ai/workspace@0.135.3

## 0.135.2

### Patch Changes

- @cotal-ai/core@0.135.2
  - @cotal-ai/seat@0.135.2
  - @cotal-ai/workspace@0.135.2

## 0.135.1

### Patch Changes

- Updated dependencies [b3b4bf1]
  - @cotal-ai/workspace@0.135.1
  - @cotal-ai/core@0.135.1
  - @cotal-ai/seat@0.135.1

## 0.135.0

### Minor Changes

- a35249d: An agent can follow a channel family such as `team.>` and still get the posts it missed while away. The family holds a durable membership of its own, keyed with its final `>` stored as `=`, and each channel under it keeps its own delivery class, so the agent gets stored copies of posts on the durable channels and live delivery on the rest. It gets one copy of each post even when it also joined the channel by name. A family in an agent file's `subscribe` gets its membership at startup. The root `>` and patterns with `*` stay live only.
  
  `cotal_join` refuses a name that is no channel name, checks a pattern against the read ACL by containment, and says whether a join keeps stored copies. `cotal_channels` lists a followed family with the state of its stored copies. When an agent's 1000 stored copies were full, its next `cotal_inbox` reply says earlier posts may have been dropped and points to `cotal history <channel>`.
  
  An agent definition whose `subscribe` names a pattern that no single `allowSubscribe` entry contains, such as `perm.>` under `perm.*`, is now refused when it is loaded, as `cotal_join` already refused it. `cotal_persona` writes nothing the manager could not load back, which also refuses a `subscribe` channel outside `allowSubscribe`. `cotal_channels` no longer warns of a backstop on a channel read only through a pattern with `*`, shows a nested family as covered by the family above it, and shows a family the broker stopped the agent reading as no longer followed while its stored copies close. `cotal_channel_info` refuses a name that is no channel name.
  
  `cotal channel members`, the console topology and the web graph show a family follower as a durable member of the durable channels under the family, and the removal checks in `cotal down` and `cotal team` count it on every channel under it. The graph draws those links once it has read each channel's delivery class. The manager purges a retired agent's family row.
- e7fbeb8: `cotal_spawn` takes `once: true` with a `prompt` to start a helper for one task. The manager relays the prompt to the helper as its only turn and stops the helper when that turn ends or when the deadline passes. The deadline is one hour unless `deadline` sets another, and `-1` sets none. A spawn that succeeds names the task's goal in its result, and `goal-result` reads how it ended. A task that ends without the helper ending its turn may have run in part or in full, and nothing runs it again. A once spawn needs no `run` capability.
  
  The manager's `spawn` command takes `once: { deadlineMs }`, and the manager contract revision is 44. The task is served only after the spawn's succeeded terminal is written, so a manager that restarts before then cancels the task as never served. A seat hands a once task to its harness at most once. When it cannot confirm the harness took the task, it reports that with the new self-mode `turn-unconfirmed` command, which fails the task with `delivery-unconfirmed` and stops the seat. A manager that inherits a once seat it cannot hold ends the task without serving it, says so in the outcome, and answers that seat's every `turn-pending` with `stop` while its debt stays recorded.
  
  A connector declares `supportsTurnRelay` to take a once task: Jcode, OpenCode, pi and Claude Code do. A connector whose seat needs a confirmed startup declares `onceNeedsConfirmed`, and the manager serves its task only when the runtime reports the startup watch ended `confirmed`. Claude Code needs it: a once launch waits for Claude's development-channels prompt and then its `confirmNotice`, the line saying `server:cotal` messages reach the session. A runtime declares `reportsStartupOutcome` and its handles report `startupOutcome()`; the built-in pty runtime, tmux, cmux, herdr and orca do. A connector may declare `turnFrameLimit`, and a once prompt whose task does not fit it is refused at admission. A once exit registered with `registerOnceExit` may answer false to decline, and the seat then keeps reporting instead of exiting. A connector whose seat launches processes outside its own implements `retireAfterExit`, and the manager keeps the task's debt until that hook proves them gone. Jcode records each native launch of a once seat under the seat's uid for that proof, and a Jcode once seat always starts a fresh session, never one an earlier seat of the same name left in its home.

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
  - @cotal-ai/seat@0.135.0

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
- 136a640: `cotal_spawn` takes `join`: concrete channels the new peer joins at start, on top of what its persona file lists. Each is checked against the caller's own read ACL before the request is sent, so a spawn never hands on a channel the caller may not read. The request also carries the caller's read and post ACL as `callerAcl`; the manager consults it only for a persona that names no channel field at all, so such a helper is scoped to its spawner, never wider, and the spawner's event channel is never part of it. The joined set is not copied from the spawner: without `join`, a channel-less persona still starts on no channel. The manager's `spawn` operation accepts both fields; a manifest launch rejects them like the other imperative overrides.
  
  A `cotal_send` with no channel and no default is now refused with the channels the agent may post to and the exact next call (`cotal_send` with `channel`, or `cotal_join` to make one the default), instead of pointing at the orientation card. The orientation card lists the concrete channels in the read ACL the agent is not on yet, each with its registry note. The briefing's channel paragraph leads with the model (information moves through channels; subscribe to what you need, publish what others need), then the rule (the channel for work, a mention only to make one peer act now, a DM only for what one peer alone needs), then the mechanics, and says a spawned helper needs `join`.

### Patch Changes

- Updated dependencies [4ee7ede]
- Updated dependencies [86de17e]
- Updated dependencies [4272b2e]
  - @cotal-ai/core@0.134.0
  - @cotal-ai/workspace@0.134.0
  - @cotal-ai/seat@0.134.0

## 0.133.13

### Patch Changes

- Updated dependencies [c21c940]
- Updated dependencies [6fcac9f]
- Updated dependencies [ddd3253]
- Updated dependencies [331f050]
  - @cotal-ai/workspace@0.133.13
  - @cotal-ai/core@0.133.13
  - @cotal-ai/seat@0.133.13

## 0.133.12

### Patch Changes

- 13499c0: Support authored MDX documentation in the release bundle. Preserve complete Markdown for offline `cotal_docs` page reads and search. Resolve exported documentation links, including MDX paths and heading references. Expand HTTP references to cover dashboard metadata and deletion, host-only auth, the manager console and feedback intake.
- 13499c0: Preserve documentation bookmarks and offline HTTP reference navigation after the MDX migration. Keep executable documentation checks aligned with the split references, validate generated HTTP content on root builds, preserve complete Card destinations, and improve light-mode navigation contrast.
- 13499c0: Rewrite the Fundamentals concepts as direct MDX and separate Architecture's detailed contracts into their reference pages. Include complete Markdown and schema inspection content in offline documentation. Update documentation pointers and offline checks for the renamed sources.
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
  - @cotal-ai/core@0.133.12
  - @cotal-ai/seat@0.133.12
  - @cotal-ai/workspace@0.133.12

## 0.133.11

### Patch Changes

- @cotal-ai/core@0.133.11
  - @cotal-ai/seat@0.133.11
  - @cotal-ai/workspace@0.133.11

## 0.133.10

### Patch Changes

- @cotal-ai/core@0.133.10
  - @cotal-ai/seat@0.133.10
  - @cotal-ai/workspace@0.133.10

## 0.133.9

### Patch Changes

- Updated dependencies [2c9a28d]
  - @cotal-ai/core@0.133.9
  - @cotal-ai/workspace@0.133.9
  - @cotal-ai/seat@0.133.9

## 0.133.8

### Patch Changes

- @cotal-ai/core@0.133.8
  - @cotal-ai/seat@0.133.8
  - @cotal-ai/workspace@0.133.8

## 0.133.7

### Patch Changes

- Updated dependencies [dd729aa]
- Updated dependencies [55a7597]
  - @cotal-ai/core@0.133.7
  - @cotal-ai/workspace@0.133.7
  - @cotal-ai/seat@0.133.7

## 0.133.6

### Patch Changes

- @cotal-ai/core@0.133.6
  - @cotal-ai/seat@0.133.6
  - @cotal-ai/workspace@0.133.6

## 0.133.5

### Patch Changes

- f1f4add: Control refusals no longer end in internal plan labels such as `(F5)`, `(F5(b))`, `(F3)` or "the #29 auth-trigger slice"; each ends after its reason. The same labels are gone from the manager's comments and the service-ops smoke's check names.
- 18c204c: A manager shutting down after a failed preservation cut no longer waits out the exit timeout for a seat whose hard stop threw, and reports that seat's refused stop once instead of adding a second "did not exit" entry.
- Updated dependencies [9dd94c6]
  - @cotal-ai/core@0.133.5
  - @cotal-ai/workspace@0.133.5
  - @cotal-ai/seat@0.133.5

## 0.133.4

### Patch Changes

- f20091d: `Manager.startAgent` refuses a `supervise` policy whose `restarts` or `windowMs` is not a positive integer before anything launches, with the same refusal the `spawn` command gives. Before, an in-process caller's bad policy was admitted, the seat launched and joined, and it was then torn down when its seat record refused the policy.
- Updated dependencies [4b483de]
  - @cotal-ai/core@0.133.4
  - @cotal-ai/workspace@0.133.4
  - @cotal-ai/seat@0.133.4

## 0.133.3

### Patch Changes

- Updated dependencies [22bf7bf]
  - @cotal-ai/workspace@0.133.3
  - @cotal-ai/core@0.133.3
  - @cotal-ai/seat@0.133.3

## 0.133.2

### Patch Changes

- Updated dependencies [3f005b8]
- Updated dependencies [6ba609a]
  - @cotal-ai/core@0.133.2
  - @cotal-ai/workspace@0.133.2
  - @cotal-ai/seat@0.133.2

## 0.133.1

### Patch Changes

- 1804a8a: A manager stop during a broker outage no longer waits out the outage while retiring its goal-writer and session-ledger connections. These two connections, like the serve connection, now track their transport, and one `retireConnection` helper drains each while it is connected and closes it while the client is reconnecting it. Before, the goal-writer drain waited for the reconnect. The session-ledger stop left the connection's close unawaited after its drain failed.
- Updated dependencies [ee1b7d4]
- Updated dependencies [a8f140c]
- Updated dependencies [b786ccd]
  - @cotal-ai/core@0.133.1
  - @cotal-ai/workspace@0.133.1
  - @cotal-ai/seat@0.133.1

## 0.133.0

### Patch Changes

- @cotal-ai/core@0.133.0
  - @cotal-ai/seat@0.133.0
  - @cotal-ai/workspace@0.133.0

## 0.132.7

### Patch Changes

- Updated dependencies [ad4a37e]
  - @cotal-ai/core@0.132.7
  - @cotal-ai/workspace@0.132.7
  - @cotal-ai/seat@0.132.7

## 0.132.6

### Patch Changes

- @cotal-ai/core@0.132.6
  - @cotal-ai/seat@0.132.6
  - @cotal-ai/workspace@0.132.6

## 0.132.5

### Patch Changes

- 5153a53: Export `ManagerInstanceLeaseHeld`, the typed error `Manager.start()` throws when this instance's lease is held by another live process on this root or by a holder on another root. It carries the held lease row and `sameRoot`, so an embedder no longer parses the message, which is unchanged.
- @cotal-ai/core@0.132.5
  - @cotal-ai/seat@0.132.5
  - @cotal-ai/workspace@0.132.5

## 0.132.4

### Patch Changes

- Updated dependencies [c0e9b6f]
  - @cotal-ai/workspace@0.132.4
  - @cotal-ai/core@0.132.4
  - @cotal-ai/seat@0.132.4

## 0.132.3

### Patch Changes

- Updated dependencies [35eb67a]
  - @cotal-ai/core@0.132.3
  - @cotal-ai/workspace@0.132.3
  - @cotal-ai/seat@0.132.3

## 0.132.2

### Patch Changes

- ebabb1e: Share remote-manager serve-principal serialization through the existing owner/actor token validator. Auth checks derive principals with the new remoteManagerServePrincipal helper; registration and retirement APIs preserve their supplied serve actor and serialize it with principalKey.
- Updated dependencies [ebabb1e]
- Updated dependencies [6e0f8d1]
  - @cotal-ai/core@0.132.2
  - @cotal-ai/workspace@0.132.2
  - @cotal-ai/seat@0.132.2

## 0.132.1

### Patch Changes

- @cotal-ai/core@0.132.1
  - @cotal-ai/seat@0.132.1
  - @cotal-ai/workspace@0.132.1

## 0.132.0

### Patch Changes

- Updated dependencies [5b197c0]
- Updated dependencies [7613605]
- Updated dependencies [2f0e7c8]
  - @cotal-ai/workspace@0.132.0
  - @cotal-ai/core@0.132.0
  - @cotal-ai/seat@0.132.0

## 0.131.6

### Patch Changes

- @cotal-ai/core@0.131.6
  - @cotal-ai/seat@0.131.6
  - @cotal-ai/workspace@0.131.6

## 0.131.5

### Patch Changes

- Updated dependencies [e78de30]
  - @cotal-ai/core@0.131.5
  - @cotal-ai/workspace@0.131.5
  - @cotal-ai/seat@0.131.5

## 0.131.4

### Patch Changes

- @cotal-ai/core@0.131.4
  - @cotal-ai/seat@0.131.4
  - @cotal-ai/workspace@0.131.4

## 0.131.3

### Patch Changes

- @cotal-ai/core@0.131.3
  - @cotal-ai/seat@0.131.3
  - @cotal-ai/workspace@0.131.3

## 0.131.2

### Patch Changes

- @cotal-ai/core@0.131.2
  - @cotal-ai/seat@0.131.2
  - @cotal-ai/workspace@0.131.2

## 0.131.1

### Patch Changes

- @cotal-ai/core@0.131.1
  - @cotal-ai/seat@0.131.1
  - @cotal-ai/workspace@0.131.1

## 0.131.0

### Patch Changes

- Updated dependencies [f7c2c28]
- Updated dependencies [0e65b6f]
- Updated dependencies [daff420]
  - @cotal-ai/core@0.131.0
  - @cotal-ai/workspace@0.131.0
  - @cotal-ai/seat@0.131.0

## 0.130.2

### Patch Changes

- 3c422e0: Honor exit-watcher cancellation for terminal streams, already-exited handles and pending exit proof. Dispose completed stream subscriptions and keep late exits from notifying for a replacement handle.
- @cotal-ai/core@0.130.2
  - @cotal-ai/seat@0.130.2
  - @cotal-ai/workspace@0.130.2

## 0.130.1

### Patch Changes

- @cotal-ai/core@0.130.1
  - @cotal-ai/seat@0.130.1
  - @cotal-ai/workspace@0.130.1

## 0.130.0

### Patch Changes

- Updated dependencies [025d175]
- Updated dependencies [27250e3]
  - @cotal-ai/core@0.130.0
  - @cotal-ai/workspace@0.130.0
  - @cotal-ai/seat@0.130.0

## 0.129.9

### Patch Changes

- Updated dependencies [1a59b0a]
- Updated dependencies [b94f83a]
  - @cotal-ai/core@0.129.9
  - @cotal-ai/workspace@0.129.9
  - @cotal-ai/seat@0.129.9

## 0.129.8

### Patch Changes

- Updated dependencies [43b7cb9]
  - @cotal-ai/workspace@0.129.8
  - @cotal-ai/core@0.129.8
  - @cotal-ai/seat@0.129.8

## 0.129.7

### Patch Changes

- Updated dependencies [853005f]
  - @cotal-ai/workspace@0.129.7
  - @cotal-ai/core@0.129.7
  - @cotal-ai/seat@0.129.7

## 0.129.6

### Patch Changes

- @cotal-ai/core@0.129.6
  - @cotal-ai/seat@0.129.6
  - @cotal-ai/workspace@0.129.6

## 0.129.5

### Patch Changes

- @cotal-ai/core@0.129.5
  - @cotal-ai/seat@0.129.5
  - @cotal-ai/workspace@0.129.5

## 0.129.4

### Patch Changes

- @cotal-ai/core@0.129.4
  - @cotal-ai/seat@0.129.4
  - @cotal-ai/workspace@0.129.4

## 0.129.3

### Patch Changes

- Updated dependencies [c6ddccc]
- Updated dependencies [565f465]
  - @cotal-ai/core@0.129.3
  - @cotal-ai/workspace@0.129.3
  - @cotal-ai/seat@0.129.3

## 0.129.2

### Patch Changes

- @cotal-ai/core@0.129.2
  - @cotal-ai/seat@0.129.2
  - @cotal-ai/workspace@0.129.2

## 0.129.1

### Patch Changes

- @cotal-ai/core@0.129.1
  - @cotal-ai/seat@0.129.1
  - @cotal-ai/workspace@0.129.1

## 0.129.0

### Patch Changes

- Updated dependencies [de421cd]
  - @cotal-ai/workspace@0.129.0
  - @cotal-ai/core@0.129.0
  - @cotal-ai/seat@0.129.0

## 0.128.7

### Patch Changes

- @cotal-ai/core@0.128.7
  - @cotal-ai/seat@0.128.7
  - @cotal-ai/workspace@0.128.7

## 0.128.6

### Patch Changes

- 56b84af: Wait through delivery credential reconnects before completing static agent retirement. Retry an unanswered eviction promptly while preserving its deadline and verified-cleanup requirements.
- @cotal-ai/core@0.128.6
  - @cotal-ai/seat@0.128.6
  - @cotal-ai/workspace@0.128.6

## 0.128.5

### Patch Changes

- Updated dependencies [1c86343]
  - @cotal-ai/core@0.128.5
  - @cotal-ai/workspace@0.128.5
  - @cotal-ai/seat@0.128.5

## 0.128.4

### Patch Changes

- Updated dependencies [4bfbede]
  - @cotal-ai/core@0.128.4
  - @cotal-ai/workspace@0.128.4
  - @cotal-ai/seat@0.128.4

## 0.128.3

### Patch Changes

- 5e19e96: Restart supervised built-in PTY seats after a manager crash when their slots correctly have no custody reference. Keep runtime matching for custodial seats and preserve the saved identity, lifecycle and restart budget.
- Updated dependencies [76fcf89]
  - @cotal-ai/workspace@0.128.3
  - @cotal-ai/core@0.128.3
  - @cotal-ai/seat@0.128.3

## 0.128.2

### Patch Changes

- 26a6668: A manager on an open mesh that stops on a frozen registration gate now says why it cannot be repaired there. This happens in an open store where an earlier build staged manager credentials. The first boot's refusal still names the holders it could not verify gone, and the later boots' frozen-gate refusal no longer advises `cotal reconcile-gate`. Both now say that reconciliation needs liveness evidence an open mesh cannot currently provide, that `cotal manager reconcile` refuses the gate, and that the store should be kept intact because upgrading alone does not recover it. Error codes, the gate, the revocations and eviction checks, and the stored state are unchanged.
- @cotal-ai/core@0.128.2
  - @cotal-ai/seat@0.128.2
  - @cotal-ai/workspace@0.128.2

## 0.128.1

### Patch Changes

- 2d4e188: A manager shutdown logs `seat reaped` for a seat only after the runtime proves that seat exited. A seat whose stop was refused, or whose exit was not proved, is named by the shutdown error and has no reap line.
- Updated dependencies [20a5c96]
- Updated dependencies [985519f]
  - @cotal-ai/core@0.128.1
  - @cotal-ai/workspace@0.128.1
  - @cotal-ai/seat@0.128.1

## 0.128.0

### Patch Changes

- Updated dependencies [1f8bfe5]
  - @cotal-ai/workspace@0.128.0
  - @cotal-ai/core@0.128.0
  - @cotal-ai/seat@0.128.0

## 0.127.5

### Patch Changes

- @cotal-ai/core@0.127.5
  - @cotal-ai/seat@0.127.5
  - @cotal-ai/workspace@0.127.5

## 0.127.4

### Patch Changes

- Updated dependencies [9dc9bc4]
  - @cotal-ai/workspace@0.127.4
  - @cotal-ai/core@0.127.4
  - @cotal-ai/seat@0.127.4

## 0.127.3

### Patch Changes

- Updated dependencies [5ad71cb]
  - @cotal-ai/core@0.127.3
  - @cotal-ai/workspace@0.127.3
  - @cotal-ai/seat@0.127.3

## 0.127.2

### Patch Changes

- f97b910: An open mesh's manager no longer mints credentials from a static stack's accounts left in the same folder. After a static `cotal up`, the first `cotal up --open` there ran its manager on those accounts and recorded the credentials it minted. The next open boot had to prove them gone through a delivery daemon, which an open mesh does not run, so it exited 1 after about a minute with `! control plane degraded:` and no manager. The manager now follows the mesh's recorded mode, so static and open boots can alternate in one folder.
  
  This prevents new affected stores. An older build may already have staged credential families in the open account; upgrading does not remove them or unfreeze their registration gates. Open startup in such a folder can still refuse, and the existing reconcile command cannot establish liveness without the required delivery authority. Keep the store intact; this change does not provide an in-place recovery for that state.
- @cotal-ai/core@0.127.2
  - @cotal-ai/seat@0.127.2
  - @cotal-ai/workspace@0.127.2

## 0.127.1

### Patch Changes

- Updated dependencies [beade82]
  - @cotal-ai/core@0.127.1
  - @cotal-ai/workspace@0.127.1
  - @cotal-ai/seat@0.127.1

## 0.127.0

### Minor Changes

- 53fbd95: Allow an authorized personal native conversation to bind itself with `participant()` and receive hosted workflow turns through a finite exact-lifecycle lease without gaining manager seat custody.

### Patch Changes

- Updated dependencies [53fbd95]
  - @cotal-ai/core@0.127.0
  - @cotal-ai/workspace@0.127.0
  - @cotal-ai/seat@0.127.0

## 0.126.3

### Patch Changes

- @cotal-ai/core@0.126.3
  - @cotal-ai/seat@0.126.3
  - @cotal-ai/workspace@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies [566b08f]
  - @cotal-ai/workspace@0.126.2
  - @cotal-ai/core@0.126.2
  - @cotal-ai/seat@0.126.2

## 0.126.1

### Patch Changes

- @cotal-ai/core@0.126.1
  - @cotal-ai/seat@0.126.1
  - @cotal-ai/workspace@0.126.1

## 0.126.0

### Minor Changes

- 6481f8b: Expose each connector's event-plane support as a required typed Manager status fact, including declared inventory rows before import.

### Patch Changes

- Updated dependencies [6481f8b]
  - @cotal-ai/workspace@0.126.0
  - @cotal-ai/core@0.126.0
  - @cotal-ai/seat@0.126.0

## 0.125.0

### Minor Changes

- b2413e2: Add the typed `remove-persona` Manager command and grant it with existing persona authority, including removal of invalid legacy names.

### Patch Changes

- bd39e93: Keep supervised Pi seats out of the project-trust prompt without approving untrusted project resources, preserve saved Pi trust decisions, and report the prompt and directory when startup cannot continue.
- Updated dependencies [b2413e2]
  - @cotal-ai/core@0.125.0
  - @cotal-ai/workspace@0.125.0
  - @cotal-ai/seat@0.125.0

## 0.124.3

### Patch Changes

- @cotal-ai/core@0.124.3
  - @cotal-ai/seat@0.124.3
  - @cotal-ai/workspace@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies [05eba85]
  - @cotal-ai/workspace@0.124.2
  - @cotal-ai/core@0.124.2
  - @cotal-ai/seat@0.124.2

## 0.124.1

### Patch Changes

- @cotal-ai/core@0.124.1
  - @cotal-ai/seat@0.124.1
  - @cotal-ai/workspace@0.124.1

## 0.124.0

### Patch Changes

- @cotal-ai/core@0.124.0
  - @cotal-ai/seat@0.124.0
  - @cotal-ai/workspace@0.124.0

## 0.123.0

### Patch Changes

- @cotal-ai/core@0.123.0
  - @cotal-ai/seat@0.123.0
  - @cotal-ai/workspace@0.123.0

## 0.122.0

### Patch Changes

- Updated dependencies [b318ddd]
  - @cotal-ai/core@0.122.0
  - @cotal-ai/workspace@0.122.0
  - @cotal-ai/seat@0.122.0

## 0.121.7

### Patch Changes

- 05ecb0d: `@cotal-ai/core` exports `buildClusterDocument(urn, revision, rows)` and `buildClusterArtifacts(document)` beside `ClusterDocument`. `authClusterDocument`, `authClusterArtifacts`, `managerClusterDocument` and `managerClusterArtifacts` call these builders instead of carrying duplicate row-to-document mappings, inline `ClusterDocument` return types and single-document closure artifact wrappers. Every produced cluster document, root digest, manifest and closure digest is unchanged.
- 912de5d: Clarify the endpoint-serve and sibling credential ledger-row comments in `@cotal-ai/core` and `@cotal-ai/manager`: the epoch-pinned serve grant distinguishes a re-registered successor incarnation from its revoked predecessor while a same-second serve re-mint at one epoch idempotently re-stages the active row, and the random `issuance:` tag on `goal-writer` and `session-ledger` gives each sibling issuance distinct bytes even within the same Unix second.
- Updated dependencies [05ecb0d]
- Updated dependencies [912de5d]
  - @cotal-ai/core@0.121.7
  - @cotal-ai/workspace@0.121.7
  - @cotal-ai/seat@0.121.7

## 0.121.6

### Patch Changes

- @cotal-ai/core@0.121.6
  - @cotal-ai/seat@0.121.6
  - @cotal-ai/workspace@0.121.6

## 0.121.5

### Patch Changes

- @cotal-ai/core@0.121.5
  - @cotal-ai/seat@0.121.5
  - @cotal-ai/workspace@0.121.5

## 0.121.4

### Patch Changes

- Updated dependencies [672725a]
  - @cotal-ai/workspace@0.121.4
  - @cotal-ai/core@0.121.4
  - @cotal-ai/seat@0.121.4

## 0.121.3

### Patch Changes

- 43e67ec: Forward NODE_EXTRA_CA_CERTS and SSL_CERT_FILE to launched seats so they retain the manager's private-CA trust paths without weakening TLS verification or inheriting unrelated environment settings.
- Updated dependencies [a90d7ba]
- Updated dependencies [fe38cbd]
- Updated dependencies [479895c]
- Updated dependencies [baf9576]
- Updated dependencies [6990d29]
- Updated dependencies [a77ac87]
- Updated dependencies [a8404e4]
- Updated dependencies [d189272]
  - @cotal-ai/workspace@0.121.3
  - @cotal-ai/core@0.121.3
  - @cotal-ai/seat@0.121.3

## 0.121.2

### Patch Changes

- 9ff8f5a: Name `cotal attach --name <seat>` in backticks in the refusals for a Claude selection menu and for input that cannot be inspected.
- 069204b: Refuse terminal text input at Claude selection menus with guidance to attach and use arrow keys, instead of confirming the highlighted answer.
- Updated dependencies [af4b631]
- Updated dependencies [3d07896]
- Updated dependencies [1446ee9]
- Updated dependencies [d98674a]
- Updated dependencies [f450bfe]
- Updated dependencies [ee93749]
  - @cotal-ai/core@0.121.2
  - @cotal-ai/workspace@0.121.2
  - @cotal-ai/seat@0.121.2

## 0.121.1

### Patch Changes

- Updated dependencies [44ff795]
  - @cotal-ai/workspace@0.121.1
  - @cotal-ai/core@0.121.1
  - @cotal-ai/seat@0.121.1

## 0.121.0

### Patch Changes

- Updated dependencies [5d01ea1]
  - @cotal-ai/core@0.121.0
  - @cotal-ai/workspace@0.121.0
  - @cotal-ai/seat@0.121.0

## 0.120.2

### Patch Changes

- @cotal-ai/core@0.120.2
  - @cotal-ai/seat@0.120.2
  - @cotal-ai/workspace@0.120.2

## 0.120.1

### Patch Changes

- 56e4520: Report degraded join health when a managed seat outlives its launch readiness deadline without joining. Keep process liveness separate and clear the diagnostic on a matching late join.
- bba020c: A bare `cotal supervise` in a folder that holds no space, with nothing selected, is now refused in the words `cotal manager start` uses there: no space is selected, and this folder is not a space's project. Its Next now leads with `cotal manager start --space <name>` or `cotal use <name>`, which start the manager of a space a folder on this machine hosts from any folder. It keeps `cotal supervise --space <name>` for a space no folder here hosts. Next used to lead with `cotal supervise --space <name>`, which that folder refuses with `PERMISSION_DENIED` for a space another folder hosts.
- @cotal-ai/core@0.120.1
  - @cotal-ai/seat@0.120.1
  - @cotal-ai/workspace@0.120.1

## 0.120.0

### Patch Changes

- @cotal-ai/core@0.120.0
  - @cotal-ai/seat@0.120.0
  - @cotal-ai/workspace@0.120.0

## 0.119.5

### Patch Changes

- Updated dependencies [8f7d6dd]
  - @cotal-ai/core@0.119.5
  - @cotal-ai/workspace@0.119.5
  - @cotal-ai/seat@0.119.5

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.
- Updated dependencies [ed5c23f]
- Updated dependencies [ed5c23f]
  - @cotal-ai/workspace@0.119.4
  - @cotal-ai/core@0.119.4
  - @cotal-ai/seat@0.119.4

## 0.119.3

### Patch Changes

- 8866e1e: Endpoint calls now resolve only the command contracts they need instead of fetching the endpoint's complete visible surface. Manager operations that used to read 124 contract-store artifacts for a 40-command surface now read six artifacts for one command, while `describe` still resolves every visible command.
- Updated dependencies [8866e1e]
  - @cotal-ai/core@0.119.3
  - @cotal-ai/workspace@0.119.3
  - @cotal-ai/seat@0.119.3

## 0.119.2

### Patch Changes

- 4c61283: A manager that fails while it starts now ends its line in a next step the operator can take, and the refusal that quotes the line keeps that step.
  
  The service controller quoted the last line a failed service logged cut at 400 characters, so the line of a manager that did not trust a local CA, over 500 characters long, lost its `; next:` part. The quote now holds a line up to 1000 characters whole, and a longer line keeps its start and its last `; next:` step, with its length where the middle was cut. When the error a manager's startup fails on ends in a certificate this machine does not trust, such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, the line keeps Node's message as the cause and its next step is to set `NODE_EXTRA_CA_CERTS` for the command that starts the manager. A seat-cap record that cannot be read names its path, and the line gives one next step, to remove or repair that record. The generic step the startup failure's message repeated is gone. Under `--foreground` on a terminal, the manager's line wraps at the terminal's width as the CLI's own lines do; in its log it stays on one line.
- 068cecc: `cotal supervise --space <space>` for a static space this machine hosts in another folder, run from a folder that holds no signer for it, is now refused with `PERMISSION_DENIED` before anything is written, and Next names the folder that hosts the space. It used to write a new manager instance and execution record into that folder, or into the `.cotal` of a parent folder that holds an unrelated space, and was then refused by the broker. A user-auth space was already refused this way. A bare `cotal supervise` in a folder that holds no space, with nothing selected, is now refused with `TARGET_NOT_FOUND`, and Next names `cotal supervise --space <name>` or `cotal use <name>` for a space hosted elsewhere, and `cotal up` to host one here. It used to print a timestamped line about a `main` space nobody made and exit 1.
- Updated dependencies [4c61283]
  - @cotal-ai/workspace@0.119.2
  - @cotal-ai/core@0.119.2
  - @cotal-ai/seat@0.119.2

## 0.119.1

### Patch Changes

- 7c52767: A stopped space's last operation now names its command in backticks, as in "its last operation, `cotal down`, completed", so `status`, `use`, `space` and `space show` no longer split it after `cotal`. With a 36-character space name, `status` at 80 columns broke inside `cotal down`, and `use` broke the same way at 40 columns. `--json` carries the same text, so `lastOperation` and the selected space's `message` now hold the backticks. The `--on` help of `run` and its `start`, `show`, `answer` and `amend` verbs, and the refusal for a malformed `--on`, now write `` `cotal ps` ``, and the `--launch` help of `supervise` writes `` `cotal up -f` `` and `` `spawn -f` ``.
- f57bc1f: Redirecting stderr no longer leaves ANSI color in the file. Color under `auto` was decided by stdout alone, so `cotal spawn 2>err.txt` on a terminal wrote `Mesh:` headings and `✗` refusals to `err.txt` with their color codes, and `cotal spawn >out.txt` left the refusal on the terminal uncolored. Each stream is now colored only when it is a terminal, so a pipe or redirect of either stream is plain text. Reports, help, warnings and failure reports take their color from the stream they are written to, as do most error lines. Some other lines a command writes directly, such as progress notes, are colored only when stdout and stderr are both terminals. `always`, `never`, `--no-color`, `NO_COLOR`, `FORCE_COLOR` and `TERM=dumb` keep their meaning for both streams.
- a3b8311: A bare `cotal supervise` for a space this machine hosts, run from a folder other than the space's root, now starts the manager in that root with its signer and instance, as `cotal manager start` does. It used to be refused with `PERMISSION_DENIED` because the folder it ran from holds no signer, after writing a new manager instance and serve identity into that folder, or into the `.cotal` of a parent folder that holds an unrelated space. With nothing selected, a bare `cotal supervise` in a folder that holds a prepared or stopped space is now refused for that space as not started, with the `cotal up` that starts it, where it used to print a log line about a `main` space nobody made.
- Updated dependencies [7c52767]
- Updated dependencies [f57bc1f]
- Updated dependencies [9f32677]
- Updated dependencies [3431be6]
  - @cotal-ai/workspace@0.119.1
  - @cotal-ai/core@0.119.1
  - @cotal-ai/seat@0.119.1

## 0.119.0

### Patch Changes

- ba731fe: Keep a command wider than the terminal line on one line, so a copied line is the whole command.
  
  On an 80-column terminal the exec-endpoint `next:` of `cotal service` broke before `--handler <file>`, and the remedy of `cotal service add <name> --preset exec-endpoint` broke before its last `<file>`, both in the refusal line and in the `--plain` report's Next. Copying the first line gave a command without its last option, and copying both ran two commands. A command cell now overflows the line as one line, and so does a remedy that is one whole command: `CommandFailure` takes `remedyIsCommand`, which every terminal remedy path honours. A remedy that starts with a command and goes on as prose still wraps at its spaces. `--json` output is unchanged.
- Updated dependencies [ba731fe]
  - @cotal-ai/workspace@0.119.0
  - @cotal-ai/core@0.119.0
  - @cotal-ai/seat@0.119.0

## 0.118.3

### Patch Changes

- 5f3bfd8: A manager or other service that `cotal manager start` or `cotal service start` launches now receives `NODE_EXTRA_CA_CERTS` from that command, as docs/cli.md tells operators of a self-signed certificate or a local CA to set it. A participant that joined such a space from its bundle could not start a manager: the native child did not trust the CA and failed with "the manager-service authority endpoint did not answer at <url> (fetch failed)". That refusal now keeps the fetch error as its cause, and the line a failing manager child logs last names it, so a TLS refusal reads through to its code, such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
- @cotal-ai/core@0.118.3
  - @cotal-ai/seat@0.118.3
  - @cotal-ai/workspace@0.118.3

## 0.118.2

### Patch Changes

- 02b7703: A manager that fails while it starts now names its next step. The last line its native child logs ended at the cause, because the child's startup wrappers carried no remedy, so `cotal manager start` and `cotal service logs manager` gave no next step. That line now ends `next: inspect the original full instance and its launch request before another start`, the step the service controller names for a native start it could not confirm. `service start --foreground` prints its lifetime notice on stderr, so a manager that fails in the foreground prints the `Mesh:` heading and that notice, then its failure line, then the refusal, all on one stream.
- @cotal-ai/core@0.118.2
  - @cotal-ai/seat@0.118.2
  - @cotal-ai/workspace@0.118.2

## 0.118.1

### Patch Changes

- @cotal-ai/core@0.118.1
  - @cotal-ai/seat@0.118.1
  - @cotal-ai/workspace@0.118.1

## 0.118.0

### Patch Changes

- Updated dependencies [6b262cf]
  - @cotal-ai/seat@0.118.0
  - @cotal-ai/core@0.118.0
  - @cotal-ai/workspace@0.118.0

## 0.117.1

### Patch Changes

- 9da7566: A bare `cotal supervise` started from a folder inside one that holds a space on disk, such as a stopped space or one a `cotal up` in a parent folder like the temp dir left, now supervises the space `cotal use` selected, as `cotal manager start` and every other command do there. It used to take that folder's space instead, ignore the selection, and dial the default local broker. A folder's running space still takes the run, and with nothing selected `supervise` still supervises the space the folder hosts.
- @cotal-ai/core@0.117.1
  - @cotal-ai/seat@0.117.1
  - @cotal-ai/workspace@0.117.1

## 0.117.0

### Patch Changes

- Updated dependencies [c93dded]
  - @cotal-ai/core@0.117.0
  - @cotal-ai/workspace@0.117.0
  - @cotal-ai/seat@0.117.0

## 0.116.5

### Patch Changes

- Updated dependencies [e9edf03]
  - @cotal-ai/workspace@0.116.5
  - @cotal-ai/core@0.116.5
  - @cotal-ai/seat@0.116.5

## 0.116.4

### Patch Changes

- afe50e7: A manager that fails while it starts now names the cause. Its native child dropped the error and logged only `Code: OPERATION_UNKNOWN`, so `cotal manager start` quoted that line and `cotal service logs manager` showed no reason. The child now writes one last line, `✗ the manager did not start:` with the failure's code and message, the error it wraps and its remedy, and exits 3 as before, so the refusal quotes the cause and the log holds it. A `--foreground` start that exits before readiness no longer says its log records the cause: it says its output went to this terminal and was not captured in its log, and names no log to read.
- Updated dependencies [afcfc54]
  - @cotal-ai/workspace@0.116.4
  - @cotal-ai/core@0.116.4
  - @cotal-ai/seat@0.116.4

## 0.116.3

### Patch Changes

- Updated dependencies [ed72118]
- Updated dependencies [1819877]
  - @cotal-ai/workspace@0.116.3
  - @cotal-ai/core@0.116.3
  - @cotal-ai/seat@0.116.3

## 0.116.2

### Patch Changes

- Updated dependencies [64add96]
  - @cotal-ai/workspace@0.116.2
  - @cotal-ai/core@0.116.2
  - @cotal-ai/seat@0.116.2

## 0.116.1

### Patch Changes

- fa4b6ab: The manager's run hosting, transcript receive, console attach endpoint, runtime artifact removal, session bridge and instance probe now take a caught value's text the way the manager itself does. A host callback, transport or runtime that rejected with `null` or `undefined` used to make the handler throw: the boot reconcile and the remote run renewal rejected with a `TypeError` (the renewal recording no debt and skipping the remaining runs), and the transcript sweep and `POST /session/<name>` ended the process with no response sent. A rejected string now keeps its text in the log line, the recorded renewal debt and the attach reply's `error` field.
- 643ae80: A manager spawn now resolves its `shareTools` selection when it reads the cotal config, before it accepts the spawn. A selection naming a server the connector does not declare used to be refused only after the spawn was accepted and provisioned, so the caller saw an acceptance, and a hosted run bound a goal, for a request that could never launch. The refusal text is unchanged.
- 638e86b: A manager stop no longer waits out a broker outage while it retires its service-endpoint serve connection. Draining that connection's subscriptions and the connection itself waits for a reconnect, so a stop during an outage lasted as long as the outage, and `cotal down` could kill the manager before its endpoint and attach listener stopped. A serve connection whose transport is down is now closed without a drain.
- Updated dependencies [31cb8e5]
- Updated dependencies [c6be6dd]
- Updated dependencies [331ea96]
- Updated dependencies [211c572]
- Updated dependencies [b695d8a]
- Updated dependencies [f561850]
  - @cotal-ai/core@0.116.1
  - @cotal-ai/workspace@0.116.1
  - @cotal-ai/seat@0.116.1

## 0.116.0

### Patch Changes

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
  - @cotal-ai/seat@0.116.0

## 0.115.4

### Patch Changes

- Updated dependencies [352d94d]
  - @cotal-ai/workspace@0.115.4
  - @cotal-ai/core@0.115.4
  - @cotal-ai/seat@0.115.4

## 0.115.3

### Patch Changes

- Updated dependencies [4e84742]
  - @cotal-ai/workspace@0.115.3
  - @cotal-ai/core@0.115.3
  - @cotal-ai/seat@0.115.3

## 0.115.2

### Patch Changes

- Updated dependencies [fe37cb4]
  - @cotal-ai/core@0.115.2
  - @cotal-ai/workspace@0.115.2
  - @cotal-ai/seat@0.115.2

## 0.115.1

### Patch Changes

- @cotal-ai/core@0.115.1
  - @cotal-ai/seat@0.115.1
  - @cotal-ai/workspace@0.115.1

## 0.115.0

### Patch Changes

- @cotal-ai/core@0.115.0
  - @cotal-ai/seat@0.115.0
  - @cotal-ai/workspace@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies [12f2b47]
  - @cotal-ai/workspace@0.114.1
  - @cotal-ai/core@0.114.1
  - @cotal-ai/seat@0.114.1

## 0.114.0

### Patch Changes

- @cotal-ai/core@0.114.0
  - @cotal-ai/seat@0.114.0
  - @cotal-ai/workspace@0.114.0

## 0.113.3

### Patch Changes

- d4a9361: A retired agent no longer keeps a durable membership row written after its inventory. The fence that stopped those writes lived in one delivery daemon's memory, so a join whose ACL lookup outlived it, a join from a still-connected seat after a daemon restart, or a join a quiesced daemon finished after its successor took over could still leave a row. The manager now narrows the retiring lifecycle's read-ACL row to no reads before it asks for the inventory (`fenceLifecycleAcl`). The daemon re-reads that exact row just before and just after a join writes its membership row, and when the channel is no longer allowed it writes nothing, or removes the row it wrote, and refuses the join. A leave's tombstone only updates a row that still exists, so it can no longer recreate a purged one. The daemon's own in-memory fence stays beside it, so a manager that does not narrow the row is still fenced on the daemon that served its inventory.
- Updated dependencies [d4a9361]
  - @cotal-ai/core@0.113.3
  - @cotal-ai/workspace@0.113.3
  - @cotal-ai/seat@0.113.3

## 0.113.2

### Patch Changes

- Updated dependencies [09f2707]
  - @cotal-ai/workspace@0.113.2
  - @cotal-ai/core@0.113.2
  - @cotal-ai/seat@0.113.2

## 0.113.1

### Patch Changes

- Updated dependencies [14c4333]
- Updated dependencies [51d8642]
  - @cotal-ai/core@0.113.1
  - @cotal-ai/workspace@0.113.1
  - @cotal-ai/seat@0.113.1

## 0.113.0

### Patch Changes

- c1ff7d8: A manager stop that retires many seats at once no longer leaves their membership rows behind. The delivery daemon answers the `lifecycleMemberships` inventory without holding it behind its other admin commands, so a retirement's inventory no longer waits behind every other seat's eviction and misses its 5 s deadline. Inventories that arrive together share one read of the members bucket, and each read begins after its request arrived, so every answer stays complete and lifecycle-exact. A read that fails refuses every request that waited on it. The manager now runs at most 8 retirements at a time, so a stop no longer opens dozens of broker connections together and trips the broker's 2 s authentication timeout, which had also left rows behind. A seat's inventory is still requested only after its own eviction has returned.
- 41fb2de: A retiring agent no longer keeps a membership row written after its inventory. Once the delivery daemon is asked for a lifecycle's membership inventory, it refuses that lifecycle's durable joins and leaves, and it reads only after the ones already running have finished. A manager's chat-session and static reconcile retirements now take the same 8 retirement slots as its seats.
- Updated dependencies [38fc031]
- Updated dependencies [c1ff7d8]
- Updated dependencies [29c67fe]
- Updated dependencies [a9cd2f5]
- Updated dependencies [41fb2de]
- Updated dependencies [f3460b3]
  - @cotal-ai/core@0.113.0
  - @cotal-ai/workspace@0.113.0
  - @cotal-ai/seat@0.113.0

## 0.112.0

### Patch Changes

- Updated dependencies [1924ecd]
  - @cotal-ai/workspace@0.112.0
  - @cotal-ai/core@0.112.0
  - @cotal-ai/seat@0.112.0

## 0.111.1

### Patch Changes

- @cotal-ai/core@0.111.1
  - @cotal-ai/seat@0.111.1
  - @cotal-ai/workspace@0.111.1

## 0.111.0

### Minor Changes

- d367269: Bound the issued-authority stores. A generation now carries its horizon in its first 8 hex digits, every issued and accepted row is written with a NATS per-message TTL that removes it 60 seconds after that horizon, and both stores set `allow_msg_ttl`. Every resolution, renewal and retirement refuses a generation at or past its horizon before it reads the store, so a removed key that is written again is never read. Horizons are the bearer expiry for a user-auth `manager-caller` view, the instrument expiry for a control-caller instrument, the assignment expiry for a platform supervisor, and 30 days after spawn for a managed static seat, whose renewals stop there (rotation is tracked in #4942). The `issuer` credential gains `STREAM.INFO` on the accepted store, and every issuer and resolver (the one-shot and held issuer sessions and the manager) checks both stores' shape when it binds. Breaking: a space's `KV_cotal_issued_<space>` and `KV_cotal_accepted_<space>` created by an earlier release are refused by every binder before it reads or writes them. Stop the space's auth service, callout replicas and managers, back up both streams with `nats stream backup`, remove them with `nats stream rm`, and start this release to recreate them. Generations issued before the upgrade refuse afterwards.

### Patch Changes

- Updated dependencies [d367269]
- Updated dependencies [b5b0960]
  - @cotal-ai/core@0.111.0
  - @cotal-ai/workspace@0.111.0
  - @cotal-ai/seat@0.111.0

## 0.110.0

### Patch Changes

- Updated dependencies [927e512]
  - @cotal-ai/workspace@0.110.0
  - @cotal-ai/core@0.110.0
  - @cotal-ai/seat@0.110.0

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.
- Updated dependencies [dbfc90b]
  - @cotal-ai/core@0.109.25
  - @cotal-ai/workspace@0.109.25
  - @cotal-ai/seat@0.109.25

## 0.109.24

### Patch Changes

- Updated dependencies [0bffcb0]
  - @cotal-ai/workspace@0.109.24
  - @cotal-ai/core@0.109.24
  - @cotal-ai/seat@0.109.24

## 0.109.23

### Patch Changes

- de2ff92: The manager-start refusal that names the folder hosting the space now quotes its `cd <folder> && cotal manager start` step (and the `cotal meshes add`, `cotal login` steps for a user-auth space) in backticks, so a narrow terminal never breaks a copied command across lines.
- @cotal-ai/core@0.109.23
  - @cotal-ai/seat@0.109.23
  - @cotal-ai/workspace@0.109.23

## 0.109.22

### Patch Changes

- @cotal-ai/core@0.109.22
  - @cotal-ai/seat@0.109.22
  - @cotal-ai/workspace@0.109.22

## 0.109.21

### Patch Changes

- @cotal-ai/core@0.109.21
  - @cotal-ai/seat@0.109.21
  - @cotal-ai/workspace@0.109.21

## 0.109.20

### Patch Changes

- ffeaa32: `cotal manager start` on a user-auth space with no sign-in no longer launches a manager it cannot confirm. On a space the folder hosts, `manager start` and `manager restart` without a signed-in, granted login refuse `AUTH_REQUIRED` (exit 2) under a `Mesh: <space>` heading before anything is saved or launched, and Next names `cotal login`, then the command again. A manager left running without a sign-in stops: in the folder that hosts the space, `cotal manager stop` and `cotal down` read the manager's stop impact from its own local receipt, so the folder's owner needs no sign-in.
  
  `cotal supervise` refuses before it connects with exit 2, a `Mesh:` heading and a code, and writes nothing in the folder. A space whose own stack in this folder is stopped names `cotal up` there and, with `--server`, the folder whose `cotal up` started that broker. A user-auth space that another folder hosts names the folder that hosts it.
  
  The deprecation notice of `supervise` and the other deprecated daemon entries wraps at the terminal width with each command kept whole. The manager prints its boot inventory once it is up, so a refused start prints no boot line, and the line for no available connector is in plain words.
- Updated dependencies [ffeaa32]
  - @cotal-ai/workspace@0.109.20
  - @cotal-ai/core@0.109.20
  - @cotal-ai/seat@0.109.20

## 0.109.19

### Patch Changes

- @cotal-ai/core@0.109.19
  - @cotal-ai/seat@0.109.19
  - @cotal-ai/workspace@0.109.19

## 0.109.18

### Patch Changes

- @cotal-ai/core@0.109.18
  - @cotal-ai/seat@0.109.18
  - @cotal-ai/workspace@0.109.18

## 0.109.17

### Patch Changes

- Updated dependencies [dc382c0]
  - @cotal-ai/core@0.109.17
  - @cotal-ai/workspace@0.109.17
  - @cotal-ai/seat@0.109.17

## 0.109.16

### Patch Changes

- @cotal-ai/core@0.109.16
  - @cotal-ai/seat@0.109.16
  - @cotal-ai/workspace@0.109.16

## 0.109.15

### Patch Changes

- @cotal-ai/core@0.109.15
  - @cotal-ai/seat@0.109.15
  - @cotal-ai/workspace@0.109.15

## 0.109.14

### Patch Changes

- 60e6671: A managed Claude Code seat that stops on Claude's first-run text style picker, its login method choice or its Bypass Permissions warning now fails at the startup bound naming that screen and the step that clears it. It used to fail saying the development-channels prompt did not appear, which pointed at the wrong cause. Cotal still never answers any of these screens: the Bypass Permissions warning stays for the user to accept once, or the launch passes `--opt permission-mode=default` (`launchOptions: {permission-mode: default}` in a manifest). A launch recipe declares such screens in the new optional `LaunchSpec.confirmBlockers`. The pty, custody, tmux, cmux, Orca and Herdr runtimes send no key while one is on screen and name its reason when the bound ends there. A runtime that ignores the field fails as before, with the generic message.
  
  A foreground `cotal spawn` of Claude Code no longer passes `--permission-mode bypassPermissions`. It runs in your terminal, so Claude keeps its own permission mode and you answer its prompts there; before, it opened on the Bypass Permissions warning while the spawn's hint said to press Enter at the development-channels prompt, and Enter there exits Claude. A managed seat keeps bypass as its default, and a permission option you pass still wins in both.
  
  `cotal up -f` no longer prints a success mark for its agents. It says the stack is up and the agents' launch is pending, that it does not wait for them to join, and names `cotal ps --space <space>` and the manager's log, where a failed launch is recorded with its reason.
  
  The quickstart and the team guide now say to finish Claude's first run once before the manager launches Claude Code, and give both permission routes.
- Updated dependencies [60e6671]
  - @cotal-ai/core@0.109.14
  - @cotal-ai/seat@0.109.14
  - @cotal-ai/workspace@0.109.14

## 0.109.13

### Patch Changes

- @cotal-ai/core@0.109.13
  - @cotal-ai/seat@0.109.13
  - @cotal-ai/workspace@0.109.13

## 0.109.12

### Patch Changes

- 268c2ba: `cotal supervise` reports a broker's refusal of the manager's credential as a refusal, not a bare `✗ Authorization Violation` line. Started from a folder whose signer for the space the running broker does not trust, such as a second root that once hosted the same user-auth space, it exits 2 with code `PERMISSION_DENIED` under a `Mesh: <space>` heading. The message names the credential, the folder that minted it and the broker, and the native detail keeps the broker's own words. Next names the folder that hosts the space, and on a user-auth space the signed-in participant path for a manager on another machine. The user-auth launch suite covers it with a second root.
- @cotal-ai/core@0.109.12
  - @cotal-ai/seat@0.109.12
  - @cotal-ai/workspace@0.109.12

## 0.109.11

### Patch Changes

- Updated dependencies [e85774c]
  - @cotal-ai/workspace@0.109.11
  - @cotal-ai/core@0.109.11
  - @cotal-ai/seat@0.109.11

## 0.109.10

### Patch Changes

- Updated dependencies [e9f4793]
  - @cotal-ai/workspace@0.109.10
  - @cotal-ai/core@0.109.10
  - @cotal-ai/seat@0.109.10

## 0.109.9

### Patch Changes

- Updated dependencies [841d980]
  - @cotal-ai/workspace@0.109.9
  - @cotal-ai/core@0.109.9
  - @cotal-ai/seat@0.109.9

## 0.109.8

### Patch Changes

- Updated dependencies [36b0c06]
- Updated dependencies [c592eb8]
  - @cotal-ai/workspace@0.109.8
  - @cotal-ai/core@0.109.8
  - @cotal-ai/seat@0.109.8

## 0.109.7

### Patch Changes

- @cotal-ai/core@0.109.7
  - @cotal-ai/seat@0.109.7
  - @cotal-ai/workspace@0.109.7

## 0.109.6

### Patch Changes

- @cotal-ai/core@0.109.6
  - @cotal-ai/seat@0.109.6
  - @cotal-ai/workspace@0.109.6

## 0.109.5

### Patch Changes

- Updated dependencies [a32425e]
  - @cotal-ai/workspace@0.109.5
  - @cotal-ai/core@0.109.5
  - @cotal-ai/seat@0.109.5

## 0.109.4

### Patch Changes

- @cotal-ai/core@0.109.4
  - @cotal-ai/seat@0.109.4
  - @cotal-ai/workspace@0.109.4

## 0.109.3

### Patch Changes

- @cotal-ai/core@0.109.3
  - @cotal-ai/seat@0.109.3
  - @cotal-ai/workspace@0.109.3

## 0.109.2

### Patch Changes

- 4f6f406: A manager imports an installed runtime extension on demand when a managed seat names it with `spawn --runtime <name>`, and when it resumes a retained seat that was launched on one, through the same installed-extension lookup `up --runtime` uses. A `pty` manager started after `cotal ext add @cotal-ai/tmux` used to refuse `spawn -d --runtime tmux` as an unknown runtime, because its process had imported only its own runtime. An additional runtime removed with `cotal ext remove`, one other than the manager's own, is refused for the next seat even while an earlier import keeps it registered; the manager's own runtime and seats already on the removed one keep their backend. The manager's refusal for an uninstalled runtime now names the official package, from the same table and wording the CLI uses, which moved from the CLI into `@cotal-ai/workspace`.
- Updated dependencies [4f6f406]
  - @cotal-ai/workspace@0.109.2
  - @cotal-ai/core@0.109.2
  - @cotal-ai/seat@0.109.2

## 0.109.1

### Patch Changes

- @cotal-ai/core@0.109.1
  - @cotal-ai/seat@0.109.1
  - @cotal-ai/workspace@0.109.1

## 0.109.0

### Patch Changes

- Updated dependencies [82cb60d]
  - @cotal-ai/core@0.109.0
  - @cotal-ai/workspace@0.109.0
  - @cotal-ai/seat@0.109.0

## 0.108.1

### Patch Changes

- Updated dependencies [25e980f]
  - @cotal-ai/workspace@0.108.1
  - @cotal-ai/core@0.108.1
  - @cotal-ai/seat@0.108.1

## 0.108.0

### Minor Changes

- 7657395: The manager and the built-in services start without being added first. `cotal manager start` starts the manager for this folder's or the selected space with the pty runtime and its registered broker, and `cotal manager stop`, `status`, `logs` and `restart` act on it; after `cotal up` it reports the manager `up` started and starts no second one. `cotal service` lists every built-in service, started or not, with the command that starts it, and `cotal service start <preset>` starts one from its defaults, refusing with the exact flags when it needs a file that has no default, such as the feedback form's tester keys and broker credential. A service preset can declare those defaults: a literal, the space's registered root or broker, or a private file the space already keeps. `cotal service add <name> --exec "<command>"` adds a program of your own without a definition file, splitting the command into words without a shell and refusing pipes, redirection, variables and globs.
  
  `cotal supervise` is deprecated again and is removed in 1.0.0 with the other daemon entries. It keeps its flags and behavior and prints one line on stderr naming `cotal manager start`, or, when it is given `--execution`, `--spawn`, `--seat-cap` or a resume flag that `manager start` does not take yet, saying to keep `supervise` for that run. `cotal manager start` and `restart` install first-party connectors on first run, as `supervise` does. `cotal manager install` refuses before any effect and names a unit of your own running `cotal manager start --foreground`. The `deliver`, `auth-service` and `feedback-intake` warnings now name `cotal service start <preset>`.

### Patch Changes

- Updated dependencies [7657395]
  - @cotal-ai/workspace@0.108.0
  - @cotal-ai/core@0.108.0
  - @cotal-ai/seat@0.108.0

## 0.107.0

### Minor Changes

- 0ae11a6: One manager can host seats on different terminal runtimes at the same time.
  
  `cotal spawn --runtime <name>` with `-d` or `--on`, `cotal_spawn` with `runtime`, and a workflow `spawn(persona, { runtime })`, choose the runtime of that one seat. A seat that names none keeps the runtime the manager was started with. An unknown or unreachable runtime, and `auto`, refuses the launch and starts nothing. Stopping, attaching, and recovery follow the runtime recorded for that seat, so a later seat does not move one that is already running.

### Patch Changes

- @cotal-ai/core@0.107.0
  - @cotal-ai/seat@0.107.0
  - @cotal-ai/workspace@0.107.0

## 0.106.1

### Patch Changes

- @cotal-ai/core@0.106.1
  - @cotal-ai/seat@0.106.1
  - @cotal-ai/workspace@0.106.1

## 0.106.0

### Patch Changes

- Updated dependencies [dd1f8d6]
- Updated dependencies [ba25fb6]
- Updated dependencies [54a2996]
  - @cotal-ai/workspace@0.106.0
  - @cotal-ai/core@0.106.0
  - @cotal-ai/seat@0.106.0

## 0.105.1

### Patch Changes

- @cotal-ai/core@0.105.1
  - @cotal-ai/seat@0.105.1
  - @cotal-ai/workspace@0.105.1

## 0.105.0

### Patch Changes

- 8958031: `cotal help` no longer lists eight more legacy commands, and completion no longer offers them: `join` (`chat` replaces it), `endpoints` (`who --all`), `describe` and `invoke` (`endpoint describe` and `endpoint invoke`), `console` (`watch`), `topology` (`team check --graph`), `clean` (`reset`, `history clear` and `backup cleanup-fallback`) and `actor` (`auth grants`, `auth grant` and `auth revoke`). Each still runs and keeps its own help page. The `supervise` entry's one-line summary no longer repeats its flag list; `cotal help supervise` lists the flags.
- Updated dependencies [c49bced]
- Updated dependencies [6e16f06]
  - @cotal-ai/workspace@0.105.0
  - @cotal-ai/core@0.105.0
  - @cotal-ai/seat@0.105.0

## 0.104.2

### Patch Changes

- @cotal-ai/core@0.104.2
  - @cotal-ai/seat@0.104.2
  - @cotal-ai/workspace@0.104.2

## 0.104.1

### Patch Changes

- @cotal-ai/core@0.104.1
  - @cotal-ai/seat@0.104.1
  - @cotal-ai/workspace@0.104.1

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
- Updated dependencies [e0c4e6e]
- Updated dependencies [b7d4f22]
  - @cotal-ai/core@0.104.0
  - @cotal-ai/seat@0.104.0
  - @cotal-ai/workspace@0.104.0

## 0.103.4

### Patch Changes

- 0199170: Report unconfirmed orphan retirement by lifecycle without claiming a despawn, a held name or a same-name spawn retry. Preserve the existing diagnostics when that lifecycle's hold still stands.
- Updated dependencies [e6af269]
  - @cotal-ai/workspace@0.103.4
  - @cotal-ai/core@0.103.4
  - @cotal-ai/seat@0.103.4

## 0.103.3

### Patch Changes

- 2b59b43: `run-status` and `cotal run show --json` now carry the run's `programHash`, the same value its
  `run-ps` row carries, read from that run's own program record. Checking one run's program identity
  no longer needs a full `run-ps` scan of every run. The hash is absent when the run has no recorded
  program. A program record that cannot be read or parsed gives `programUnreadable` with its reason
  and no hash, and the rest of the status view is unchanged. The manager contract moves to revision 39.
- Updated dependencies [2b59b43]
  - @cotal-ai/core@0.103.3
  - @cotal-ai/workspace@0.103.3
  - @cotal-ai/seat@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies [2f74981]
  - @cotal-ai/workspace@0.103.2
  - @cotal-ai/core@0.103.2
  - @cotal-ai/seat@0.103.2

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
- Updated dependencies [68377b0]
- Updated dependencies [1608ae7]
  - @cotal-ai/core@0.103.1
  - @cotal-ai/workspace@0.103.1
  - @cotal-ai/seat@0.103.1

## 0.103.0

### Patch Changes

- c13edb9: Preserve responder error codes and details through manager spawn, launch and non-action refusal replies.
- @cotal-ai/core@0.103.0
  - @cotal-ai/seat@0.103.0
  - @cotal-ai/workspace@0.103.0

## 0.102.0

### Patch Changes

- d0d9e66: Deliver run turns to idle seats by notice instead of a 15-second poll. The manager publishes a data-free turn notice on the seat's own reply rail whenever the seat's pending turns change, and repeats it every 5 seconds until the seat pulls a new turn. The seat pulls `turn-pending` when a notice arrives, when it connects, and after a reconnect while it holds a turn. A seat's manager-call bearer is reused for its lifetime minus two minutes, shared by concurrent calls, and dropped after any failed call. An idle manager-launched seat no longer exchanges a manager-call bearer or opens a control connection every 15 seconds. A seat under a manager that predates notices keeps pulling every 15 seconds and logs that once. The notice needs no new grant: only the manager instance's serve credential can publish it, and a seat can read only its own.
- Updated dependencies [9a75f1b]
- Updated dependencies [bf8978b]
- Updated dependencies [10ad6d3]
- Updated dependencies [d0d9e66]
  - @cotal-ai/core@0.102.0
  - @cotal-ai/workspace@0.102.0
  - @cotal-ai/seat@0.102.0

## 0.101.7

### Patch Changes

- Updated dependencies [668ef6a]
- Updated dependencies [ae43b58]
  - @cotal-ai/core@0.101.7
  - @cotal-ai/workspace@0.101.7
  - @cotal-ai/seat@0.101.7

## 0.101.6

### Patch Changes

- Updated dependencies [52832dc]
- Updated dependencies [49cf781]
  - @cotal-ai/workspace@0.101.6
  - @cotal-ai/core@0.101.6
  - @cotal-ai/seat@0.101.6

## 0.101.5

### Patch Changes

- Updated dependencies [e6f1f4d]
  - @cotal-ai/core@0.101.5
  - @cotal-ai/workspace@0.101.5
  - @cotal-ai/seat@0.101.5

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
- Updated dependencies [0642c8f]
  - @cotal-ai/core@0.101.4
  - @cotal-ai/workspace@0.101.4
  - @cotal-ai/seat@0.101.4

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
- 330127a: `cotal supervise` is no longer deprecated. Help lists it under its own Run a manager group, it prints no deprecation warning, and it is not removed in `1.0.0`. Without `--space` it now supervises the space every other command targets: `COTAL_SPACE`, else the space this folder hosts or is registered for, else the one `cotal use` selected. A bare `cotal supervise` with a hosted space selected used to target the default space and refuse that it was neither hosted nor registered. A manager started for a selected space keeps its records in the folder that space is registered at, so a start from any folder is the same manager. The CLI docs gain a section on starting a manager for a hosted space.
- Updated dependencies [c54a604]
- Updated dependencies [a677726]
- Updated dependencies [330127a]
  - @cotal-ai/workspace@0.101.3
  - @cotal-ai/core@0.101.3
  - @cotal-ai/seat@0.101.3

## 0.101.2

### Patch Changes

- Updated dependencies [9acfc57]
- Updated dependencies [d57e596]
- Updated dependencies [427f28b]
  - @cotal-ai/core@0.101.2
  - @cotal-ai/workspace@0.101.2
  - @cotal-ai/seat@0.101.2

## 0.101.1

### Patch Changes

- 119562e: A Windows pty seat now reports its real process id. ConPTY creates the child after the spawn
  returns, and the manager kept the pid it read then, which was 0, so `ps --wide` and the reap line
  named pid 0 for a Windows seat. The pid is now read when asked, and it is absent until ConPTY has
  created the process.
- 0379e03: Process services, and with them a prepared stack's `cotal up` and `cotal down`, run on Windows. Each
  background service runs under a detached custodian that creates the program inside a job object,
  which allows no breakaway and ends every member when the custodian exits. The instance records the
  machine, the account's SID and the custodian's pin in place of a UID and boot ID. The machine is the
  system ID Windows documents for a publisher's apps (`GetSystemIdForPublisher`), with the TPM, UEFI
  or registry source it came from; a service start refuses when Windows has none. Commands reach the
  custodian over a named pipe with a per-instance capability that both sides prove on every request. A
  stop terminates the whole job, and `service status` reports `members-running` when the program
  exited while its job still holds processes. A manager is woken for its native stop through its
  cooperative local stop request. A foreground start, and a manager stop that would keep agents in its
  job, refuse on Windows. `cotal down` refuses a member whose program exited while its job still runs,
  and names the stop that ends it.
- Updated dependencies [091498f]
- Updated dependencies [446fd91]
- Updated dependencies [bdafbf9]
- Updated dependencies [0379e03]
  - @cotal-ai/workspace@0.101.1
  - @cotal-ai/core@0.101.1
  - @cotal-ai/seat@0.101.1

## 0.101.0

### Minor Changes

- bd52202: `MeshAgent` now arms the `turn-pending` poll and the turn-boundary re-poll only when `config.managerInstanceId` (`COTAL_MANAGER_INSTANCE`) is set, and `Manager` (`spawnDelegated`) / `delegatedSeatCommand` / `cotal spawn` (`applyHandoffManagerInstance`) now carry `COTAL_MANAGER_INSTANCE` alongside local spawn, restart, and resume so every manager-launched seat polls its launching manager while a directly connected session never polls a manager. `cotal spawn` with `COTAL_MANAGED_HANDOFF_FILE` now requires `COTAL_MANAGER_INSTANCE` before any broker or exchange plane is touched (`COTAL_MANAGED_HANDOFF_FILE requires COTAL_MANAGER_INSTANCE`; a newer CLI child under an older manager or runtime refuses every delegated launch). Because only manager-launched seats poll, `notePullTrouble` now reports `no responder answered` once per outage while keeping only the startup `still reconciling` window silent.
  
  `DelegatedSeatLaunch.managerInstanceId` is now required, and a CLI with this change refuses a managed handoff without `COTAL_MANAGER_INSTANCE`, so managers and the CLI must be upgraded together.

### Patch Changes

- 7c8564e: A missing `--yes` outside an interactive terminal now refuses in two lines, the refusal and a
  remedy that names `--yes`, as `down` does. `history clear`, `persona remove`, `channel remove`,
  `space delete`, `reset store`, `reset space`, the service and team removals, and the other
  confirmed commands printed the whole command help after the refusal, and several gave no remedy.
- b8fa243: The manager refuses a `COTAL_SERVER` with a user name or password in it `USAGE_INVALID`, exit 1, before it reads, writes or dials anything, as every command refuses such a `--server`, and does not repeat the value. Before, `cotal supervise` and the manager entry printed the value, password included, in a line that blamed `--server`, or dialed it with those credentials dropped.
- 700695c: Process services, and with them a prepared stack's `cotal up` and `cotal down`, run on macOS. The
  direct-process driver pins the machine's hardware UUID, the boot session UUID, the OS user and each
  process's start in microseconds, read through the bundled binding, where Linux pins its machine ID,
  boot ID and start ticks. A background start leads its own process group, and a stop signals and
  waits for that whole group, as on Linux. The manager's native child, its stop reservation and the
  native service identity records accept the same pins. Before, each of these refused with
  `UNSUPPORTED` on macOS. Windows still refuses.
- 9678c9d: On a user-auth stack, `cotal down` after `cotal login` refused with "ask the stack operator to stop this shared manager", even for the person who started the stack, because the signed-in `cli` grant had no `admin` scope. That refusal now names the whole-row `cotal actor grant` that adds `admin` to the current grant, with every other field the row holds today, as the auth plane prints it from the ledger. After that grant, `cotal down` stops the stack. No other caller is tried, and a grant that already holds `admin` keeps the manager's refusal as it was.
- 71e91d8: The remote manager's goal-index scan checks each returned entry with core's goal-index entry parser instead of its own copy, so a refused entry names the field at fault and a field core accepts is never refused by the scan. Core's parser now also refuses an entry with an empty coordinate, which the scan copy already refused.
- 82d32cd: A hung stack manager no longer reads as healthy and no longer leaves the stop commands without a
  way out. `status` read a controller stack's manager only from its instance record, which stays
  `running · endpoint serving` while the process lives, so a stopped or hung manager showed green.
  A running `stack-manager` now gets one probe of its manager endpoint: the selected space's `Manager`
  row reads `answering`, `not answering · stack-manager pid <pid>` or `endpoint not checked`, and the
  JSON result carries it as `stackManager`. A manager that does not answer puts `kill -KILL <pid>`
  first in Next. `down --yes`, `service stop` and `service restart` gave exit 3 with no Next and no
  pid when the manager did not answer its describe. They now refuse `LIFECYCLE_BLOCKED` (exit 2),
  name the manager's pid and say no stop was submitted, and their Next ends that process so the same
  command finds it gone and goes on.
- 71eeb1c: A managed spawn on a user-auth mesh whose enrollment the host refuses, for example for a role or a
  channel beyond the caller's grant, is now reported as refused with `PERMISSION_DENIED` once the
  manager has removed the secrets it staged for the agent. It used to be reported as
  `OPERATION_UNKNOWN`, although nothing was launched. A host that fails or does not answer still
  leaves the outcome unknown.
- 3f19a67: When the host enrolls a managed agent with other read or post channels than its persona asked for,
  as a host that narrows a request to the account's grant does, the spawn receipt now says so on one
  line, listing what was granted beside what was asked. `--json` carries both lists as
  `acl.requested` and `acl.effective`.
- 223024b: A managed `spawn` prints its `Managed launch` plan on stdout with its receipt, so
  `cotal spawn <persona> -d > out.txt` keeps it, and a refusal is on stderr. With `--json` the
  plan stays on stderr. The manager that refuses a spawn now writes one line to its log with the
  original request ID, the persona and the reason, so `cotal service logs` on its host finds a refused
  launch after the terminal is gone.
- 00db0a6: A manager can be given a name when it starts: `cotal supervise --name <name>`, the `manager`
  service preset's `name` option, or `cotal up --manager-name <name>`. The name rides the manager's
  presence card and is recorded in its root, so a restart or repair keeps it. `who --all` and the
  choice listed when several of your managers are live show each manager by its name, or by
  `<host>/<runtime>` when it has none. On a user-auth mesh, `--on` takes a manager's name or host as
  well as its instance id when only one of your live managers matches it, and otherwise refuses
  and lists them with the command again on each. On a static or open mesh a name passed to `--on` is
  refused with a Next that asks for the instance id.
- 348aa96: A manager that a controller stack or `service start` runs now stops on a plain `SIGTERM`, such as
  one from `kill`, a systemd stop or a system shutdown. It ignored any signal that carried no stop
  request, so it kept running until `SIGKILL` and never ran its seat cleanup. It now runs the stop
  with the default agent policy and exits, and the next `cotal down` records it as already gone. A
  `SIGINT` without a stop request is still ignored, because Ctrl-C reaches the manager together with
  the CLI that publishes the request.
- 9c59f98: Correct the maintenance API documentation to use the current `cotal-manager-resume/v2` inventory version in the prepare description and resume request example.
- dd7fa93: Report the configured readiness window in milliseconds when a launch remains uncertain.
- e2917ba: `cotal service start` of a `manager` preset whose root `space add --root` registered, and where no
  command has written yet, no longer fails with a raw `ENOENT` stack in the service log. The launch
  makes the root's `.cotal` as a directory private to you, after its other checks pass and only once
  the root is protected. A `.cotal` already there, such as a link, is not replaced.
- 51b709e: `ps` no longer names the retired `deregister-instance` spelling for a manager whose host is gone. On an auth space it names `cotal endpoint deregister manager <id> --yes` from the space's own root, and on any other space it says to start that manager again and stop it cleanly if its host is still available, and that no supported command removes the record if the host is gone. The row is still listed and the read is still partial. `deregister-instance` still refuses and names `endpoint deregister`, without printing its old usage after the refusal, and a manager that cannot deregister at shutdown names the same two ways out.
- 66af07b: `run show` names the branch a settled `race` took, and marks `not acted on` an answer whose step was in a losing branch, or whose pause was cancelled after accepting it. Such an answer used to be listed as acted on, or not at all. The journal rows carry the race's `winner` and each losing step's `lostRace` in `--json`.
- ce09dfc: The retired `deregister-instance` spelling still refuses and names `cotal endpoint deregister`, and now also says that command needs a static space's signing authority and that an open or user-auth space has no command that removes a registration, rather than offering a replacement that refuses `UNSUPPORTED` there.
- 1d2da78: The refusals a revoked run gets, on `cotal run resume` and on `cotal run answer`, no longer end in
  a spec section reference.
- a57e4d0: When the checkpoint lookup behind `run-answer` fails on a signerless manager, the caller now gets the
  host's own rejection. A `run-operator` issuance that rejected with `null` or `undefined` surfaced as
  the manager's own `TypeError: Cannot read properties of null (reading 'name')`. A missing open
  checkpoint, and an unamendable one for an amendment, are still refused as `not-found`.
- 720c959: The `run` command's usage line, receipts and next steps, and the run docs, now name the canonical
  forms: bare `cotal run` to list runs, `run show` and `run check`. `ps` (or `list`), `journal` and
  `migrate` still work, and the CLI reference lists them as compatibility aliases.
- b3426bb: A failed workflow run now records why it failed. The run driver writes the error's language code, when it has one, and its message (bounded to 4000 characters) on the failed run status as `failure`. `cotal run ps` and `cotal run show` print the state as `failed (<code>)`, the run view prints the message under `Failure`, and the JSON status and `ps` rows carry `failure`. Before, a thrown error, an L4010 null access, an L4013 step budget or an L4023 deadline showed only "failed", and the cause was only in the manager's log. SPEC §13.7 adds the optional field.
- cc023f7: `cotal run show` and `cotal run journal` read a run whose journal is larger than the broker's
  payload limit. They read the journal from the manager in pages, each one reply, through a new
  `journal: { offset }` input on `run-status` that answers the rows from that offset that fit, with
  `journalTotal`. A record or a single row too large for one reply now refuses `UNSUPPORTED` and
  names `cotal run journal <run-id> --local`, instead of failing with the broker's payload error.
- fc38933: A `cotal run start` or `resume` past the manager's limit of 8 runs activating at once is now a clean refusal. The manager refuses before it writes the run's admission, marks the refusal `not-executed`, and names the runs still activating, and the CLI reports it as `LIFECYCLE_BLOCKED`, exit 2, with the next step to wait until one has activated and run it again. Before, the manager wrote the admission first, and the CLI reported the refusal as exit 3 "Outcome unconfirmed" with a "retry" hint it then told the caller not to follow. The limit is now in the run docs.
- 3e09d27: A hosted `cotal run resume` of a run recorded `completed` or `failed` is now refused `LIFECYCLE_BLOCKED` (exit 2), naming the state. Before, it printed "Workflow resumed", exited 0 and drove the finished run again under a new epoch, adding a holder activation row to its journal each time.
- 7fb38be: A managed spawn refused because the manager's catalog has no such persona now names that manager,
  its host and the catalog file to create there, instead of pointing at `--config` and
  `cotal personas list`, which act on your own machine. When another of your live managers has the
  persona in its catalog, the Next gives the spawn again pinned to it, on every kind of mesh rather
  than only for a missing `default` on a user-auth mesh.
- b0edb0a: `cotal supervise` now prints its refusal and exits 1 when the auth provider's manager-service authority call rejects with `null` or `undefined`. Its refusals read `.message` off the caught value, so that rejection ended the command on `Cannot read properties of null (reading 'message')` without the "remote supervision for space ... was refused" line, and a rejected string printed `undefined` as the reason. Every refusal the command prints now takes its text from the caught value's `message`, or the value itself when it has none, and a value it cannot read reports as `an unreadable rejection`, as the manager's other handlers do.
- d6f9f7a: The manager's static reconcile sweep now totals each terminal's broker teardown from the call that ran it. Before, it cleared a shared manager field, awaited the terminal and read the field back, so a despawn or retry teardown that finished during that wait was counted against the swept alias in place of the alias's own counts. The `lastDeprovisionResources` field is removed. A broker teardown whose membership inventory was incomplete now throws a `DeprovisionError` that carries its accounting, so a failed attempt still reports what it deleted. Core adds `addDeprovisionAccounting` to sum two `DeprovisionResourceAccounting` values.
- 447b7eb: A turn's goal-index entry now records the seat's owner in its acceptance floor beside the seat's name, actor and uid, as a spawn's entry does, and the relay note no longer carries it. A restarted manager reads the whole seat from the floor. A turn an older manager accepted has no owner in its floor, so a restarted manager leaves it unadopted and logs it, and its run's turn ends at its deadline.
- 78a2035: A workflow's `log(...)` lines are no longer discarded. A run the manager hosts writes each line to
  the manager's log as `run <run-id>: log <text>`, a `--local` drive prints them, and `run simulate`
  lists them under `Log`, with `result.log` in `--json`. The lines stay out of the journal, as the
  language defines.
- Updated dependencies [ff99364]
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
- Updated dependencies [e5ea994]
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
- Updated dependencies [788bf15]
- Updated dependencies [2093a48]
- Updated dependencies [7b97877]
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
- Updated dependencies [7b0e5f2]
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
  - @cotal-ai/core@0.101.0
  - @cotal-ai/seat@0.101.0

## 0.100.2

### Patch Changes

- 8d81c12: `cotal persona create --on <manager>` on a static space no longer records the CLI's one-call caller as the persona's owner, which no later call could match, so the receipt's own `persona show --on` Next was refused. On a static space the manager now records an owner only for one of its own seats, and any other caller defines an operator-owned file, as a local `persona create` writes it. A peer joined with its own credentials is such a caller too. When the manager writes the file into this root's catalog, the receipt's `Local files` line names it instead of saying `unchanged`, and JSON `localFilesChanged` is true. For a one-call caller the Next offers `cotal p show <name>`, and a `persona show --on` that is answered not-found names that command when this root holds the file.
- Updated dependencies [8d81c12]
- Updated dependencies [bb4145f]
  - @cotal-ai/core@0.100.2
  - @cotal-ai/workspace@0.100.2
  - @cotal-ai/seat@0.100.2

## 0.100.1

### Patch Changes

- Updated dependencies [8bb8900]
- Updated dependencies [546b661]
- Updated dependencies [b1d2cb5]
  - @cotal-ai/core@0.100.1
  - @cotal-ai/workspace@0.100.1
  - @cotal-ai/seat@0.100.1

## 0.100.0

### Patch Changes

- 869d26f: A controller stack no longer stays blocked after a `cotal down` exits partway through a member's stop, for example because it was killed or its terminal closed. A manager stop that the dead `down` had not yet handed to the manager is settled by the next bare `up` or `down`, and the stop reservation that `down` left is released once its pid has exited. A reservation held by a live process is refused with that pid named. A broker or delivery daemon that the dead `down` left `stopping` is named in the refusal with `cotal down --abandon-stop <request-id> --yes`, which now takes that stop once the process is gone. Before, every `up`, `down`, `--abandon-stop` and `service stop` refused.
- 2af4161: A manager now reports the machine it runs on in its presence, as an agent does, so `cotal who --all` fills the Host column for `manager/manager` rows. An owner with several managers can tell them apart by it.
- ec23461: `cotal manager reconcile` on a healthy stack now says the gate is open and there is nothing to repair,
  and its Next says nothing needs doing unless you meant another gate. It used to point at the delivery
  liveness oracle. A missing gate reads the same way. The code and exit code are unchanged.
- 6471d27: `cotal run show` and `cotal run journal` now say why a step failed. A failed or refused step's journal row carries its recorded `errorMessage` beside `errorCode` in `--json`, and the text view lists each such step with its outcome and message under `Step errors`, escaping control characters. Before, both views printed only `failed (L4000)`, and the reason, such as a hosted run that is not admitted to read a channel, was only in the manager's log. The manager's `run-status` reply schema admits the new field.
- 679e2e3: The manager's teardown target now declares the admitted credential renewal that the static terminal drains before it begins. The free, stop and shutdown paths build that target from the agent's fields, so the agent's handle, seed and restart state no longer ride into the detached teardown. Retirement still drains an accepted renewal before it revokes and cleans up the credential family.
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
  - @cotal-ai/seat@0.100.0

## 0.99.3

### Patch Changes

- Updated dependencies [96325dc]
- Updated dependencies [15effd7]
  - @cotal-ai/core@0.99.3
  - @cotal-ai/workspace@0.99.3
  - @cotal-ai/seat@0.99.3

## 0.99.2

### Patch Changes

- Updated dependencies [74a688d]
  - @cotal-ai/core@0.99.2
  - @cotal-ai/workspace@0.99.2
  - @cotal-ai/seat@0.99.2

## 0.99.1

### Patch Changes

- Updated dependencies [1708ce5]
- Updated dependencies [50de78d]
  - @cotal-ai/core@0.99.1
  - @cotal-ai/workspace@0.99.1
  - @cotal-ai/seat@0.99.1

## 0.99.0

### Patch Changes

- Updated dependencies [8aac50d]
- Updated dependencies [6999190]
  - @cotal-ai/workspace@0.99.0
  - @cotal-ai/core@0.99.0
  - @cotal-ai/seat@0.99.0

## 0.98.0

### Patch Changes

- Updated dependencies [b6e3fba]
- Updated dependencies [c445511]
  - @cotal-ai/core@0.98.0
  - @cotal-ai/workspace@0.98.0
  - @cotal-ai/seat@0.98.0

## 0.97.1

### Patch Changes

- Updated dependencies [aa8d11e]
  - @cotal-ai/core@0.97.1
  - @cotal-ai/workspace@0.97.1
  - @cotal-ai/seat@0.97.1

## 0.97.0

### Patch Changes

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
  - @cotal-ai/seat@0.97.0

## 0.96.1

### Patch Changes

- @cotal-ai/core@0.96.1
  - @cotal-ai/seat@0.96.1
  - @cotal-ai/workspace@0.96.1

## 0.96.0

### Patch Changes

- Updated dependencies [083205e]
  - @cotal-ai/core@0.96.0
  - @cotal-ai/workspace@0.96.0
  - @cotal-ai/seat@0.96.0

## 0.95.2

### Patch Changes

- @cotal-ai/core@0.95.2
  - @cotal-ai/seat@0.95.2
  - @cotal-ai/workspace@0.95.2

## 0.95.1

### Patch Changes

- @cotal-ai/core@0.95.1
  - @cotal-ai/seat@0.95.1
  - @cotal-ai/workspace@0.95.1

## 0.95.0

### Patch Changes

- Updated dependencies [b7acdcc]
  - @cotal-ai/workspace@0.95.0
  - @cotal-ai/core@0.95.0
  - @cotal-ai/seat@0.95.0

## 0.94.7

### Patch Changes

- @cotal-ai/core@0.94.7
  - @cotal-ai/seat@0.94.7
  - @cotal-ai/workspace@0.94.7

## 0.94.6

### Patch Changes

- ba9155a: A controller stack whose manager stop has no terminal receipt can be unblocked. When a manager is killed before it answers a stop request, every later bare `up` and `down` refused `LIFECYCLE_BLOCKED` and no command cleared it. `cotal down --abandon-stop <request-id> --yes` now abandons that request once the manager and the `down` that sent it have both exited: it removes the request, the stop reservation and any `--with-agents` shutdown intent that stop armed, records the manager `failed`, and stops the rest of the stack with a `STOP_ABANDONED` warning, because whether the manager stopped its agents' seats is not confirmed. The refusal's remedy names the command with its request ID.
- dd16ed8: `cotal up` relaunches a controller stack's manager after the manager was killed. The killed manager left its PID record behind, and the new manager, which claims that record create-only, exited before readiness, so `up` reported a partial start. The manager adapter now removes a record whose pid is dead before it launches the new manager. A live, foreign or unreadable record still refuses.
- Updated dependencies [ba9155a]
- Updated dependencies [520c66b]
  - @cotal-ai/workspace@0.94.6
  - @cotal-ai/core@0.94.6
  - @cotal-ai/seat@0.94.6

## 0.94.5

### Patch Changes

- 4b64fe7: A manager that refuses a stop request after `cotal down` stopped waiting no longer blocks the stack. The manager refuses because the `down` that published the request has exited, and it keeps running. The next bare `up` or `down` now reads that `refused` receipt, removes the request, releases the stop reservation and returns the manager's record to `running`. `down` then stops the manager, and `up` reuses it.
- Updated dependencies [4b64fe7]
  - @cotal-ai/workspace@0.94.5
  - @cotal-ai/core@0.94.5
  - @cotal-ai/seat@0.94.5

## 0.94.4

### Patch Changes

- 464413c: A manager stop that completes after `cotal down` stopped waiting no longer blocks the stack. The next bare `up` or `down` reads the stop's own receipts, records the manager `stopped` when it recorded the stop completed and its process is gone, releases the stop reservation, and continues. A stop with no completed receipt still refuses `LIFECYCLE_BLOCKED`.
- Updated dependencies [464413c]
  - @cotal-ai/workspace@0.94.4
  - @cotal-ai/core@0.94.4
  - @cotal-ai/seat@0.94.4

## 0.94.3

### Patch Changes

- @cotal-ai/core@0.94.3
  - @cotal-ai/seat@0.94.3
  - @cotal-ai/workspace@0.94.3

## 0.94.2

### Patch Changes

- 454cb0e: Include the human-only approval, review link and unchanged-request retry instructions inside the structured pending result as well as its text. Native clients that show the model only structured content must still receive the instructions to wait for the person and never approve or poll on their behalf. Issuance remains blocked by the authority until the person's recorded decision.
  
  Explain expiry without incorrectly claiming the person never approved: an approved request can also expire before its connection is issued. A fresh request still needs fresh approval.
  
  Exercise native connection, exact recovery, capability attenuation and completed workflows through an isolated approval authority and fixture-person decision, including pre-approval transcript exclusion. Register the live approval controls in the smoke gate.
- @cotal-ai/core@0.94.2
  - @cotal-ai/seat@0.94.2
  - @cotal-ai/workspace@0.94.2

## 0.94.1

### Patch Changes

- @cotal-ai/core@0.94.1
  - @cotal-ai/seat@0.94.1
  - @cotal-ai/workspace@0.94.1

## 0.94.0

### Patch Changes

- Updated dependencies [1caaf63]
  - @cotal-ai/core@0.94.0
  - @cotal-ai/workspace@0.94.0
  - @cotal-ai/seat@0.94.0

## 0.93.0

### Patch Changes

- Updated dependencies [e27c44c]
- Updated dependencies [69b0538]
- Updated dependencies [6703917]
  - @cotal-ai/core@0.93.0
  - @cotal-ai/workspace@0.93.0
  - @cotal-ai/seat@0.93.0

## 0.92.2

### Patch Changes

- d454988: A user-auth seat's bearer command now names the CLI entry file that the `cotal` bin link resolved to, instead of the link. Before, an install that replaced the link with a launcher Node cannot load cut every running seat off the mesh at its next bearer refresh. Running the get.cotal.ai installer over an `npm i -g` install is one such install: it writes a shell script over `~/.local/bin/cotal`.
- Updated dependencies [43a5715]
- Updated dependencies [736207e]
  - @cotal-ai/core@0.92.2
  - @cotal-ai/workspace@0.92.2
  - @cotal-ai/seat@0.92.2

## 0.92.1

### Patch Changes

- Updated dependencies [5a0b741]
  - @cotal-ai/core@0.92.1
  - @cotal-ai/workspace@0.92.1
  - @cotal-ai/seat@0.92.1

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

### Patch Changes

- 88cc5a1: Settle a crashed or failed controller stack from process evidence instead of wedging its root. A bare `up` or `down` now takes the root's maintenance lock, records a member whose pid and start time are gone as failed, settles an earlier `up` or `down` that never recorded its outcome, and continues with an `OPERATION_SETTLED` warning. A live member is kept; a member whose process cannot be established, or one with an unconfirmed stop, refuses `LIFECYCLE_BLOCKED` with the exact `service status` command. Another holder of the lock is a known refusal that names its pid.

  A manager stop that was published and never confirmed keeps its record `stopping` under that request, also after the process exits. After a `down` that ends this way, the next bare `up` or `down` refuses it and names the instance and the request. `service start`, `restart`, `stop` and `remove` refuse it too, a start before any readiness probe or record write, and its exit is never settled as a crash, also when an earlier release left the record `unknown`. A request file that does not read as its launch's own is reported as an unknown publication. An `up` that redefines a member journals the replacement's instance and launch request before it retires the old instance, and the new definition's revision before the launch, so the next bare `up` or `down` after an interrupted redefinition adopts that replacement and refuses any other record.

  `down` is idempotent: a member already gone is recorded as stopped without loading its adapter or credential. `down --dry-run` exits 0 and lists members in stop order. When the manager is live but the broker is not, `down` refuses before any stop and names `cotal up --space <space>`, from a managed seat's shell too. A foreground `up` releases its terminal when another command stops the stack.

  A first `up` binds the recorded broker address before launching, and a busy port refuses `CONFLICT` naming the address and bind error. A member that exits before readiness is recorded as failed with its exit code and log command. `space create` prepares a controller root again after a completed stop and `space forget`, so the remedy a refused `up` names works.

  `ps` on a `--no-manager` stack refuses with a plain message. `status` shows a controller stack's members instead of legacy process rows and offers `cotal up --root <root>` when the stack does not answer. A legacy component name on a controller stack names its `stack-` member. The broker stop refusal names its dependants. `reset space` names the path that fails its scope check, and its receipt lists each path once. The manager's delivery-aware marker is written owner-only whatever the umask, never through a symlink and only into a file the user owns.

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
  - @cotal-ai/seat@0.92.0

## 0.91.0

### Minor Changes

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

- 5c85ef3: `down --preserve-state`, bare `up`, `backup restore` and `up --restore` gain a controller-owned route, described below. This release refuses that preserve, backup and restore before any effect; the route returns in a later release.

  The preserve first runs the scope check bare `down` runs, so another live service instance in the space, a legacy pidfile process or a shared broker address refuses before any effect, and a retry of a committed cut checks again before any further stop. It then proves, with no effect, that the stack's manager instance serves the preserved-exit stop contract; an older manager refuses before any stop. It stops the manager with a preserved-exit request that retains its agents, then auth and the broker, and records each member's own stop receipt in the cut. A preserved manager, and one launched for a resume that has not committed, still answers `status` as a counted read, so the preview and resume readiness can attribute it.

  Bare `up` resumes a ready cut through its recorded members. Each start is journaled before it is made, a member whose earlier launch is unproven holds, and after the manager commits only the manager starts again, once its exit is receipted, with the commit token as a protected file.

  A controller restore keeps the broker definition for the preserved store's own path. For another `--store-dir` it journals and then writes an attempt-owned broker configuration and points the definition at it; the broker starts as a new journaled instance and the cut's old broker record is removed once the restore is active. Rollback returns the definition to the original configuration as a new revision before the store, and any unattributed revision holds. Backup and restore also require the broker configuration to match the cut launch's recorded digest. A settled active controller restore no longer fences controller `down` or `up`, including `up --no-manager`, or the broker and manager services; `down` and `up` name it in their receipts. While any other maintenance journal is held, the manager service launches only a resume or restore attempt's own journaled manager start, as the broker service does, and a broker or manager `service restart` whose start would be refused refuses before it stops anything. `down --preserve-state` and `team boot` still refuse an active restore and now say why: a new cut needs the restore journal retired with `backup cleanup-fallback`, and a team boot never resumes a stack whose manager already ran.

  On a controller root, backup, reset store and reset space count a stack member as running unless its process is gone with its own stop receipt. `@cotal-ai/core` exports `brokerJetStreamBlock`.

- 5c85ef3: The `manager` service preset takes `--roster <file>` and runs with `cotal service start <name> --foreground`. The roster is an absolute path to a file only its owner or root can write. The native manager child parses it before startup and boots its agents at each launch, as `supervise --roster` does; a resumed manager takes none. A foreground manager stops through the same request-bound native stop as `cotal service stop`, keeping its agents, when the CLI receives SIGINT or SIGTERM, and exits 130 or 143.
- 5c85ef3: Deprecate the daemon entries `supervise`, `deliver`, `auth-service` and `feedback-intake`. Each keeps its existing flags for units, scripts and containers written for earlier releases, help and completion no longer list them, and every run prints one stderr line naming its service preset (`manager`, `delivery`, `auth-service`, `feedback-intake`) and the release that removes it, `1.0.0` for all four. `deliver pending` warns the same way and names `cotal pending <agent>`. Stdout, behavior and exit codes are unchanged. The top-level `feedback-intake` entry runs again with its existing flags instead of refusing. `up` now starts its manager, delivery daemon and auth service through hidden twins of `supervise`, `deliver` and `auth-service` with the same flags and runner and no warning, so only a unit, script or container someone can change prints it. The process checks that recognise a running manager or delivery daemon accept the twins' command lines too.

  Background `cotal up` that is the main process of a systemd unit now names that unit and the `--foreground` remedy on every route it takes, including the controller-owned stack and a refresh of a running stack. It still changes no mode and no unit. A foreground run, a dry run and `up -f` print nothing.

  The `solo` container in `deploy/` runs `spawn scout --foreground`. `docs/UPGRADING.md` gains the persisted-caller section: the command mapping, the deprecated entries and their removal release, the literal `up --foreground` replacement for systemd and launchd callers, the owned-unit and downgrade notes, and the container change.

- 5c85ef3: The manager contract moves to revision 33. While preserved, `status.stopImpact` reports the preservation attempt and inventory digest. A preserved-exit stop request names that binding with `withAgents: false`, and the manager accepts it only when fully preserved and quiescent, returning `preserved-exit-returned`. The open-space local receipt keeps its earlier shape. Each serving manager child writes a protected served-contract file before its serving receipt, so a controller can prove which contract that exact instance serves. New launches pass the resume commit token as a protected file named by path and digest; the deprecated `supervise --resume-commit-token` input stays accepted. The native manager child takes only the file form. The broker service admits the maintenance work a controller-custody attempt records, and a controller resume names its broker with `--name`. Core exports `recompileContractClosure`.
- 5c85ef3: `cotal ps`, `cotal models` and `cotal runtimes` write one structured document with `--json` and a plain report with `--plain`, and exit by the structured outcome table. A read that could not read part of what it was asked for, such as a manager that did not answer a census, is `partial` and exits 4, with a warning naming each part it could not read. A mesh a structured command cannot resolve or reach is refused before any request with a stable code (`TARGET_NOT_FOUND`, `TARGET_UNAVAILABLE`, `AUTH_REQUIRED`, `PERMISSION_DENIED`, `DEPENDENCY_UNAVAILABLE` and others) and exits 2, and under `--json` that refusal is one envelope. The user-auth provider names why it could not issue credentials (signed out, service unavailable, refused), so that refusal carries the right code. `cotal version --json` with an unreadable extensions manifest is now `partial` and exits 4. A connector's `listModels` can return `unavailable` with a reason when its install has no catalog to list; the manager then reports it `supported: false` instead of a failed read, and OpenCode 2.x does so instead of failing `cotal models`. An installed connector the manager cannot load makes `cotal models` partial with its load error, and a home folder reached through a symlink is no longer read as a project with a stopped mesh.

  Breaking: `cotal ps --json` writes one envelope whose `result.items` are the manager rows, instead of one row per line. An incomplete manager census exits 4 instead of 1, and a mesh `ps` or `models` cannot reach exits 2 instead of 1. The human reports of `ps`, `models` and `runtimes` are tables, and `ps --wide` prints one record per seat. See the upgrade notes.

- 5c85ef3: Add static-mode chat session admission. A static manager serves `chat-session-open` and `chat-session-retire` (cluster revision 34): it draws a `chat_` alias and a fresh nkey identity, provisions the session over the native static activation with a spawn's three channel lists under a spawn's rules, and mints an agent-profile leaf with no role, capabilities, endpoint rows or issuance, expiring within 900 seconds with no renewal. The manager writes the leaf's credential ledger row itself before it leaves the process. The reply carries no credential in the clear: the leaf is sealed to a one-time curve key the caller sends as `sealTo`, bound to the space, the admitting instance and the reply's fields, so a generic invoke, an agent or a browser sees only ciphertext. Retirement runs the static terminal and refuses any alias, instance, uid or actor it did not admit. It marks the credential's ledger row revoked and verifies that the session's principal has no live connection, but a static mesh cannot revoke the leaf itself, so a copy of it still connects until its expiry. The admitting manager retires each session it admitted at that expiry when nothing retired it sooner, retires every session it still holds when it stops without preserving its state, and its startup sweep leaves alone a session it is admitting or holds. Only operator instruments carry the two command rows. An ordinary spawn now refuses names that start with `chat_`. The workspace exports `mintControlInstrument`, which mints a control-caller instrument for a target the caller already resolved. Core adds `sealJson`, `SealRecipient` and `isCurvePublicKey`, one-time sealing over the existing NATS curve keys. The CLI gains the static chat adapter, which opens the sealed reply once and checks every bound field, keeps the leaf in memory, mints every manager call from the target it was opened on, and retires at the admitting manager instance. The CI suite list gains the two new smokes.
- a9a78ec: Support a genuine auth-local Manager with immutable nonexecuting capability and no Runtime. Add validated public supervise execution mode. NONE refuses model inspection and caller-driven writes, and starts no transcript receiver. Autonomous native control maintenance remains active. Runtime and remote defaults, identity format, authority and managed-seat inventory stay unchanged. Local runtime admission now records identity and capability before later authentication or registration refusal, which can retain those files; malformed records refuse earlier. Invalid supervise arguments refuse before connector seeding.

### Patch Changes

- 5c85ef3: Follow a managed launch's accepted goal on the caller's authorized class route unless it already selected an instance. Keep the same caller and original goal instead of attempting an unauthorized instance read or resubmitting the launch. Report a native action's missing connector as a proved pre-allocation refusal; post-allocation failures retain their existing outcome rules.
- 3deea9d: Name the mesh before and after more operations. `service stop`, `service restart` and a named service-set stop now begin the impact they show for review with `Mesh: <space>`, as `down` does. The `space delete` and `reset space` previews, the manager gate repair review, the foreground notices of `up`, `team boot` and `service start`, the attach picker's partial-list notice and setup's agent-joined notice name the mesh too. A classified failure raised after a command resolved its space now carries that space in `target.space` and begins with `Mesh: <space>`, even when the failing step named no space. A target that already names a space is kept as it is.
- 5c85ef3: Exclude the native status request's own completed admission from service-stop impact while retaining all other pending work, and use the existing lower control tier for retained-team reads.
- 5c85ef3: Compose prepared open stacks without delivery credentials, use request-bound child-local manager observations with explicit evidence labels, and compose static mixed-team removal as native agent retirement followed by revision-conditioned channel-card removal.
- 5c85ef3: Carry explicit console, websocket and session settings through the owned manager service. Support a private, content-pinned native launch spec without reopening it after authority preparation.
- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.
- 5d5a2ab: Make usage errors and prompts behave as documented. Every CLI question, including the typed-name confirmation of `space delete`, the `--plain` removal questions of `channel remove` and `persona remove`, and the `manager` and `login` questions, now treats Ctrl-D on an empty line or a closed input as the cancel Ctrl-C gives, instead of hanging or exiting 13 with Node's unsettled-await warning. `up` refuses an invalid `--max-sessions`, `--max-file-store` or `--restore-only` value, and a restore flag combination it cannot run, as a usage error before anything runs instead of an unconfirmed outcome. `--json`, `-j` and `--plain` may come before the command word, and a leading `--` ends the leading flags. A command that takes its words raw refuses them there. A usage refusal from a command's own checks, from `clean` and from `help` with an unknown subcommand prints the error, its remedy and the command's help, like the parser's own usage errors. `space delete` names a prepared space that is not running and how to start or forget it, its dry run exits 0 when it reads its whole scope, `space forget` no longer calls a stopped space never started, and the `-y` help reads correctly for delete.
- 5c85ef3: Record managed-grant custody and serialize ledger reads, decisions and writes in one synchronous transaction. Bind conditional revocation to the lifecycle and custodian, preserve legacy row reads without adopting them, and define the lease-first optional retirement-only composition. Full recovery authority is not enabled.
- 7d0a080: `cotal manager reconcile` keeps the native guard's own sentence when it refuses before any effect. The error carries it as its native cause, so the report shows it as the native detail and `--json` as `error.cause`. That sentence names the freeze-holder and the next step for the condition, such as starting the delivery daemon or stopping the live holder.
- cddf871: Report a manager refusal that happened before anything ran as a refusal. The manager now marks its control refusals `not-executed` when it can show no effect started: admission and permission refusals, a stale target, input or attach into an agent that was replaced or is not running, a runtime with no input, and a spawn or launch refused before the name reserve or a launch file write, such as a missing persona. `cotal spawn --detach`, `stop`, `input` and `attach` then report `refused` with exit 2 and print the manager's reason on one line, naming the agent. A failure after an effect may have started, such as a terminal write the runtime rejected, stays `unknown` with exit 3 and now shows the manager's reason too. A user-mode `ps` or `slots` read the manager refused itself keeps its own reason and no longer gets the admin-scope hint meant for a broker refusal.
- 5c85ef3: Report the observed visibility, maintenance and pending-work blockers when native manager stop preflight refuses. Name the selected manager and the operator remedy for owner-filtered impact, without changing full-scope stop authorization, substituting a wider caller or submitting a stop.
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
  - @cotal-ai/seat@0.91.0

## 0.90.1

### Patch Changes

- @cotal-ai/core@0.90.1
- @cotal-ai/workspace@0.90.1
- @cotal-ai/seat@0.90.1

## 0.90.0

### Minor Changes

- 88ab21e: Refuse ordinary lifecycle mutation and connect paths for immutable service UID custody, including stamped-root retries and activation recovery. Preserve ordinary reservation records and keep service issuance, cancellation and retirement unavailable until their separate authority prerequisites are implemented.

### Patch Changes

- Updated dependencies [88ab21e]
- Updated dependencies [b928aaa]
  - @cotal-ai/core@0.90.0
  - @cotal-ai/workspace@0.90.0
  - @cotal-ai/seat@0.90.0

## 0.89.0

### Minor Changes

- bab4ca8: Add explicit bounded diagnostic pages for native run inventory, preserving legacy list requests and existing permissions. CLI and MCP callers can continue a pinned scan without a full-list reply or an absence claim.

### Patch Changes

- ae7154e: Allow persona definition tools to select a manager instance while preserving the caller's existing manager binding and permissions.
- Updated dependencies [dc458a4]
- Updated dependencies [bab4ca8]
- Updated dependencies [2905ae9]
  - @cotal-ai/core@0.89.0
  - @cotal-ai/workspace@0.89.0
  - @cotal-ai/seat@0.89.0

## 0.88.0

### Minor Changes

- 25d9e94: Managers using a delegated runtime now refuse caller-supplied persona `config` overrides before looking up or reading the requested host path. `resolve-agent` and `spawn` return the same `failed-precondition` message for every path shape. Direct `Manager.startAgent` calls share the refusal. Select a named catalog persona instead. Locally executing managers and validated resolved-manifest resources retain their behavior.

  This changes a previously accepted launch option and ships as a pre-1.0 minor release. Upgrade the Manager to apply the guard. No auth-service change is required.

- 592d07b: Report the answering Manager's host name and running package version in verified status. Export the ManagerStatus type and keep both advisory fields optional for older status payloads.

### Patch Changes

- Updated dependencies [fc923a5]
- Updated dependencies [cb09213]
- Updated dependencies [a3ae00f]
  - @cotal-ai/workspace@0.88.0
  - @cotal-ai/core@0.88.0
  - @cotal-ai/seat@0.88.0

## 0.87.0

### Minor Changes

- 0f92fa4: A person who may spawn on their own Manager can now read what a launch there needs. A `manager-caller` view whose actor holds `spawn` carries the Manager's `status`, `models` and `resolve-cwd` commands on its one pinned instance. Before, those reads needed `admin`, and no view carried `resolve-cwd`, so a launch dialog that reads the Manager's connectors, model catalogs and a working directory was refused at the broker. A `run`-only or no-scope view gains nothing, `ps` and `slots` stay with `admin`, and the standing `spawn` set that reaches every Manager on the class rail is unchanged.

  A Manager whose runtime delegates seats outside its host refuses `resolve-cwd` before filesystem lookup. Every path gets the same execution-mode refusal, since delegated seats cannot use a Manager-host working directory.

  A user mesh's co-located Manager answers every owner's view, so its `status` now counts only the caller's own seats, as `ps` would list them, unless the caller holds `admin`. A remote Manager's seats all belong to its owner, and its count is unchanged. The auth service mints the view, so the new reads arrive with its upgrade. On a self-hosted user mesh, restart the Manager on this release with or before the auth service, so the count is bounded and delegated host cwd resolution is refused before the reads are minted.

### Patch Changes

- 70aa27b: A repair `cotal up` after a crash now restores the manager and the delivery daemon in one run. A
  manager or delivery daemon that is killed, or a daemon that exits because its broker went away,
  cannot release its lease, and a replacement started inside the lease TTL used to lose the create and
  make `up` exit 1. The new manager now waits out a lease row that names its workspace root and a pid
  that is not running on the host, and `up` waits out a delivery lease held by the credential the
  folder gave its previous daemon while no daemon is recorded running. The wait never writes the
  lease: a row that is written again during it has a live holder and is refused, and a row held by
  anyone else is refused at once as before.
- aae54dd: A seat spawned with `supervise` now survives its manager's death. When a manager ends without stopping the seat (a crash, or a pty seat that ended with it), the next manager of the same instance restarts the seat under the same name, lifecycle uid, credential, persona and cwd and counts it as one restart of the policy, so a workflow run resumed by that manager finishes its interrupted `turn` instead of failing it with L4002. The manager keeps what that restart needs in `.cotal/seat-records/<space>/<name>.json` while the seat runs. A seat whose budget is spent, or whose persona file or credential changed or expired, is retired as before. A seat resumed from a preserved inventory now also keeps the nkey seed its credential renewal needs: the manager read it with a pattern that matched no real creds file.
- 8fc9dca: A tmux seat that outlives its manager is now adopted by the next manager instead of closed. The manager records each adoptable seat, and on startup the successor checks the recorded tmux server, window and pane, then manages the seat again under its existing credential so a run's pending turn continues on it. A seat whose pane has exited is retired as before.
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
  - @cotal-ai/seat@0.87.0

## 0.86.0

### Patch Changes

- 6bec40e: The manager's doc comment on its launch capability check now says spawn and resume both ask before a seat's launch is built. It used to say they ask before any reserve or mint, which resume does not do: its batch reserves the retained names before the check runs. No behavior changes.
- b7f4af7: `@cotal-ai/core` now exports `digestIdToken`, the one recipe behind every id derived from a digest (the 43-character base64url sha256). Run notice and migration ids, checkpoint answer ids, the runtime's derived pause tokens and the manager's turn hold token all use it. Before this, each module kept its own copy, so a change to one copy could pass the typecheck and quietly stop matching the ids the others derive. The derived ids are unchanged.
- 21fc39f: The instance-pin smoke grades its two recovery-counter cells against the re-issues that left the caller. In a two-manager space a re-issue rides the same class queue and can be refused again, so one call may recover several splits, and the cells asserted exactly one and went red on correct runs. Each now requires the counter to move and to equal the number of re-issued requests. No behavior changes.
- 21fc39f: The instance-pin smoke's admin sweep now sends `transcript-receive` schema-valid nonsense arguments: a random digest, size 0, and session and host names that match nothing. It used to send `{}`, which the envelope refused on `required` before publishing, so the command never reached a responder and the cell that proves every admin command reaches the guard failed on every run. No behavior changes.
- 425a5e9: `@cotal-ai/manager` now exports `managerBrowserContractSource()`, the manager's registered cluster document with its closure digest and each distinct schema root. A host passes it to `generateBrowserContracts` from `@cotal-ai/core/browser-validators-build` to build the manager's browser validators. Before, the root exported only the document and digests, so no supported import carried the schema roots. Served commands, digests, wire, auth and runtime behavior are unchanged.
- 88dcd93: Remove the internal review attributions from the static lifecycle module's comments, which the published build carried. Each comment keeps the reason it gives.
- d4a745f: Smoke comments and check labels in core, cli and manager name the function, branch or SPEC section they point at instead of a line number that drifts with every edit above it. No behavior changes.
- a65de85: The manager no longer keeps every spawn acceptance for the life of its process. An acceptance is dropped five minutes after its goal ends, and an in-flight goal's acceptance is never dropped. A resubmission of a goal that has ended is answered from the goal's terminal and is never accepted again: a `succeeded` goal returns the same acceptance, and any other outcome is refused `failed-precondition` with its terminal attached. Before, a resubmission the manager no longer held in memory, such as one after a restart, ran the accept again and was refused with an error telling the caller to reconcile the store.
- 74cb04f: `cotal supervise --space <s>` now starts on a root that hosts several spaces when `<s>` has no registry entry. The root's account record for `<s>` counted as the host proof only while `<s>` was the root's sole space, so a second space made the manager exit before readiness with the ambiguity error that asks for the space it was given.
- c39d2a7: `cotal supervise` now handles `SIGTERM` and `SIGINT` from the moment it starts. Before, its handlers were installed only after the manager finished starting, so a signal during startup killed the process with its liveness lease still held: no warning printed, and an immediate restart from the same workspace root was refused with `already serves ... stop it first` until the lease's 10 second TTL lapsed. A signal during startup now waits for the start to settle and runs the normal stop, which releases the lease. The process then exits 0, or, when the start itself failed, prints that error and exits 1.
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
  - @cotal-ai/seat@0.86.0

## 0.85.0

### Patch Changes

- 6e10d50: A detached Claude Code spawn no longer fails its startup confirmation when Claude skips the development-channels warning and opens its input screen. Claude 2.1.301 does that when channels are off for the session, for example under a Team or Enterprise organization that has not set `channelsEnabled: true` in managed settings. Such a seat now stays up, and gets mesh messages through its hooks only, so a message does not wake it while it is idle. When the warning appears it is still answered with one Enter, and an unknown startup dialog still gets no key and fails within 15 seconds. A launch recipe can now declare `LaunchSpec.confirmReady`, texts that show the harness reached its input screen. Seeing one on two screen reads in a row ends the startup watch with no key. The PTY, tmux, cmux, Orca and Herdr runtimes honour it; a custom runtime that ignores it keeps failing such a launch as before.
- ff09b5c: A detached Claude Code spawn into a folder Claude has not trusted no longer fails its startup confirmation when Claude draws the trust dialog as a numbered list with Yes first and selected. The managed launch now confirms that layout with Enter, and still answers the layout with No first by moving to Yes before confirming. It never confirms while No is selected. A startup choice can now be marked `optional`, so a choice that never appears does not block the next one. A custom runtime that answers `LaunchSpec.confirmBefore` with its own matcher must honour that flag; runtimes that use the core or seat startup sequence get it already.
- d5e7a87: The manager's `turn` command schemas now live in `@cotal-ai/core` as `TURN_INPUT_SCHEMA` and `TURN_OUTPUT_SCHEMA`. The manager registers them unchanged, so its cluster document and contract digests stay the same. The five runtime suites that serve a manager-shaped `turn` compile the same objects instead of their own copies, which had drifted from the manager's contract and could not notice it changing.
- Updated dependencies [6e10d50]
- Updated dependencies [ff09b5c]
- Updated dependencies [7840cea]
- Updated dependencies [d5e7a87]
  - @cotal-ai/core@0.85.0
  - @cotal-ai/seat@0.85.0
  - @cotal-ai/workspace@0.85.0

## 0.84.0

### Patch Changes

- 6d48a0b: Load Claude Code's native MCP sources by default alongside Cotal and declared overrides. Preserve explicit per-spawn sharing restrictions, carried-session isolation, native policy and narrow environment forwarding.
- Updated dependencies [6d48a0b]
- Updated dependencies [b4c8812]
- Updated dependencies [9229264]
  - @cotal-ai/core@0.84.0
  - @cotal-ai/workspace@0.84.0
  - @cotal-ai/seat@0.84.0

## 0.83.0

### Patch Changes

- Updated dependencies [d663fa4]
  - @cotal-ai/core@0.83.0
  - @cotal-ai/workspace@0.83.0
  - @cotal-ai/seat@0.83.0

## 0.82.2

### Patch Changes

- @cotal-ai/core@0.82.2
- @cotal-ai/workspace@0.82.2
- @cotal-ai/seat@0.82.2

## 0.82.1

### Patch Changes

- b526a5e: Stop local Windows managers and delivery daemons through an authenticated process-bound cleanup request, so immediate restart can acquire leases released by the previous generation. Keep identity checks, stop reservations and the existing one-shot agent-reap policy. Refuse older Windows daemons without this capability instead of force-terminating them without cleanup.
- Updated dependencies [9061234]
- Updated dependencies [423d250]
- Updated dependencies [b526a5e]
  - @cotal-ai/workspace@0.82.1
  - @cotal-ai/core@0.82.1
  - @cotal-ai/seat@0.82.1

## 0.82.0

### Patch Changes

- Updated dependencies [4f52881]
- Updated dependencies [6afa12f]
- Updated dependencies [7c6c109]
- Updated dependencies [9a93a58]
  - @cotal-ai/core@0.82.0
  - @cotal-ai/workspace@0.82.0
  - @cotal-ai/seat@0.82.0

## 0.81.1

### Patch Changes

- f2b3553: `retireDelegatedAgent` now removes the seat's local secret family (actor token, sentinel creds and health file, with their secret-store entries) once the host confirms `retired: true`, before it frees the name. Before this a delegated seat's retirement reported success and released the name while the family it was enrolled with stayed on the participant. A removal that fails is reported and keeps the name held until a retried retirement intent removes it.
  - @cotal-ai/core@0.81.1
  - @cotal-ai/workspace@0.81.1
  - @cotal-ai/seat@0.81.1

## 0.81.0

### Patch Changes

- bc6d2b5: The manager now keys each spawn acceptance by its caller and goal id, the identity the goal plane stores the goal under. A second caller that submitted a `spawn` under a goal id another caller had already used was refused as "accepted under a different submission" although its own goal did not exist. Each caller's spawn under that id now gets its own acceptance, and a retry is served the acceptance of the caller that sent it.
- 0c1c75f: A manager spawn reads the cotal config once and uses that one value for the delegated-runtime refusal of shared MCP servers, the model policy check and the launch's shared servers and `spawn.env` allowlist. Before this the launch read the file again after the presence snapshot, the accept hooks and provisioning, so a config edited in that window admitted the seat under the old model policy and launched it with the new file's servers and env names.
- Updated dependencies [c166107]
  - @cotal-ai/core@0.81.0
  - @cotal-ai/workspace@0.81.0
  - @cotal-ai/seat@0.81.0

## 0.80.0

### Minor Changes

- 5417401: Authorized managed Claude launches now accept the selected workspace through the native trust dialog. Startup choices are matched against the current screen and answered once before the existing development-channel confirmation. Foreground trust prompts are unchanged. No tool-permission bypass flag is added; accepting trust enables the checkout's own hooks and settings. Upgrade the connector, core and runtime together; older runtimes do not implement the new startup choices.

### Patch Changes

- Updated dependencies [5417401]
- Updated dependencies [71e6311]
- Updated dependencies [3614fdd]
- Updated dependencies [e00402f]
- Updated dependencies [80f66fd]
- Updated dependencies [0835254]
  - @cotal-ai/core@0.80.0
  - @cotal-ai/seat@0.80.0
  - @cotal-ai/workspace@0.80.0

## 0.79.0

### Patch Changes

- 94c034b: A spawn rolled back as an orphan on a user-auth manager no longer logs `despawn <name>: retirement confirmed for a prior lifecycle of "<name>"; the current hold is left intact`. That lifecycle was never despawned and has neither a successor nor a hold on its name, so the manager now logs `retire <name>: lifecycle <uid> retired; the name had no hold to clear`. A late answer that arrives while a successor holds the name keeps the prior-lifecycle line, and a despawn that clears its own hold keeps the retirement-completed line.
- 818fd97: The `cotal supervise --ws-port` help and the user-mode session redemption refusal no longer cite internal plan labels. The manager's service endpoint, spawn action, session plane and console comments drop the same labels and their slice, checklist, ruling, pin and milestone tags, keeping the mechanism text and the SPEC references. The console page and client served to the browser carry the same cleanup. Only text changes.
- Updated dependencies [50747b1]
- Updated dependencies [fbc3e2d]
- Updated dependencies [c535d98]
- Updated dependencies [36b03b0]
- Updated dependencies [2bd492c]
- Updated dependencies [5e9a618]
- Updated dependencies [7cb89f9]
- Updated dependencies [db962ae]
- Updated dependencies [4aafb0d]
- Updated dependencies [92590e8]
- Updated dependencies [c03f2af]
- Updated dependencies [79ace0f]
  - @cotal-ai/workspace@0.79.0
  - @cotal-ai/core@0.79.0
  - @cotal-ai/seat@0.79.0

## 0.78.1

### Patch Changes

- @cotal-ai/core@0.78.1
- @cotal-ai/workspace@0.78.1
- @cotal-ai/seat@0.78.1

## 0.78.0

### Patch Changes

- ae36bb5: The manager no longer carries a static-spawn refusal for `endpointCapabilities`. The check read the field through a cast because no spawn request type declares it: launch specs and roster files reject the key, the served `spawn` contract does not accept it, and the control-plane `start` op does not copy it, so no spawn could reach the refusal. A change that lets a spawn carry endpoint capabilities declares the field on the spawn options and adds the static refusal against it in the same change.
- bd84363: `remoteManagerClient` now exports `remoteManagerGoalIndexScanRequest(state, actor, registrationProof, serveEpoch)`, which builds the goal-index scan request the stock manager sends. An embedding that supplies `scanGoalIndex` no longer has to spell the request envelope itself, and the stock manager builds its scan request with the same helper.
- 005b47a: A launch on a runtime that cannot stream its terminal (tmux, cmux, orca, herdr) whose process dies before it joins the mesh is now reported as exited on launch and its seat is freed. Before, the readiness wait had no exit signal on those runtimes, so it reported the launch as uncertain after the full readiness window and kept the dead seat managed. While a launch waits, the manager asks the runtime for the seat's status every second and once more when the readiness window closes, so a window shorter than a second is covered too. It confirms an exit with the runtime's `waitForExit`, the same proof the exit watch uses, and reports the launch as uncertain when that proof has not arrived a second after the window closes. The failure carries no last output, because these runtimes stream none.
- f7a0484: A remote `cotal supervise` now resolves the workspace root once and hands every auth provider call the same store and state directory. Before, most of its provider calls resolved the root again when they ran, so a `.cotal/` directory created or removed nearer the working directory while the manager was up could send later calls to a different store than the one its identity was loaded from. The state directory is now the space's own `.cotal/auth/space.<hex>`, the one every other provider caller passes, in place of a path built from the raw space name. A remote supervise only runs when that directory holds no user-auth state, so the provider still reaches the host through the registry entry and behavior is otherwise unchanged.
- 8344353: A spawn acceptance replayed to a resubmission now names the owner the manager allocated. On a user-auth mesh, a sibling instance, a restarted instance or a bind race rebuilt the acceptance from the goal index or the goal terminal with the static mesh's `local` owner, and the terminal rebuild also used the composite `owner.actor` id as the actor, so a caller that addressed the agent by it reached a principal that was never allocated. The goal-index acceptance floor now records the owner beside the actor and uid, and the terminal rebuild splits the user-mode principal. A floor written by an older manager names no owner, so a resubmission served from it is refused `unavailable`.
- 1f2b07c: The manager's comments on the `launch` owner-equality tier, the endpoint door's narrowings, the presence-snapshot await before name allocation and the user-mode spawn rollback no longer cite internal review labels. Each keeps the reason it gives. There is no behavior change.
- 196a575: A static reconciliation sweep that stops before it plans any alias (its provisioner credential or connection fails, or a slot row cannot be read) now reports `state: failed` in the manager `status` response with the reason in `lastSweep.error`, and `cotal status --components` prints it. Before, it read as an idle sweep that found nothing, and the reason was only in the manager log. The manager cluster document moves to revision 27 for the changed `status` output. Each `cotal status --components` row now stays on one line: a control character in a reported reason, such as a newline in a stored row's field name, prints as a `\uXXXX` escape.
- fdb35c4: A pty seat whose declared startup confirmation never appears is now stopped the way a graceful stop ends it, so a child that ignores SIGTERM is killed 3 seconds later. The in-process pty runtime, which `createRuntime("pty")` uses for every launch, sent SIGTERM once and never escalated, so such a child kept running behind a failed gate and the launch resolved as uncertain instead of failing. Both pty runtimes now share one `StartupConfirmGate` from `@cotal-ai/seat`, which owns the prompt match, the 15-second window, the failure message and the exit diagnostic.
- Updated dependencies [a7f39aa]
- Updated dependencies [981b567]
- Updated dependencies [8344353]
- Updated dependencies [f9a71ce]
- Updated dependencies [b9499b3]
- Updated dependencies [c2d8362]
- Updated dependencies [fdb35c4]
- Updated dependencies [70fb24e]
- Updated dependencies [de3c0f7]
- Updated dependencies [a32e955]
- Updated dependencies [7d13389]
  - @cotal-ai/workspace@0.78.0
  - @cotal-ai/core@0.78.0
  - @cotal-ai/seat@0.78.0

## 0.77.1

### Patch Changes

- b411064: A seat the manager resumes from a preserved cut now meets the manager's `eventsRequired` policy as a fresh spawn does. On a space whose registration requires the event plane, a resumed seat used to launch without that requirement and keep running after its event plane stopped for good, and a seat retained with `--no-events` or on a connector without an event plane resumed with no plane at all. A resumed seat now carries the requirement into its launch material, and one retained without an event plane is refused with the spawn's message before any seat of the cut starts. Spawn and resume take every host-supplied launch field (space, servers, shared MCP servers, env allowlist, resolved harness binaries, `eventsRequired`, workspace root) from one place and ask the same event-plane gate.
- 2d6a78f: The manager's turn relay now keys each turn by its caller and goal id, the identity the goal plane stores it under. A second caller that submitted a `turn` under a goal id another caller had already used was refused as "accepted under a different submission" although its own goal did not exist. Each caller's turn now gets its own acceptance and its own deadline hold. A seat still yields by goal id alone, so the manager refuses to hand one seat a second caller's turn under an id that seat already holds. Each turn's note now records its deadline hold token, so a turn left pending across the upgrade restart is still adopted under the hold it was minted with.
  - @cotal-ai/core@0.77.1
  - @cotal-ai/workspace@0.77.1
  - @cotal-ai/seat@0.77.1

## 0.77.0

### Patch Changes

- Updated dependencies [6861390]
- Updated dependencies [7d1b600]
  - @cotal-ai/core@0.77.0
  - @cotal-ai/workspace@0.77.0
  - @cotal-ai/seat@0.77.0

## 0.76.0

### Minor Changes

- d153172: The manager and the delivery daemon now name an injected `SecretStore` through one rule, `injectedSecretStoreIdentity` in `@cotal-ai/core`: the store's declared identity, else the coordinate in `COTAL_SECRET_STORE`, else a refusal. Each package kept its own copy before, so a change to one could have made the store challenge report two names for one shared store, and both now refuse an unnamed store with the same message. `reloadStoreIdentityOf` from `@cotal-ai/delivery` takes `{ injected: true, store }` or `{ injected: false, identity }`. The daemon's injected cred source no longer carries an identity, which nothing read and which was blank when `COTAL_SECRET_STORE` was unset. See the upgrading guide.
- cca3fec: Add explicit pooled `ManagerOptions.execution: "none"` with no Runtime object, early seat and workflow refusals, and immutable per-instance execution admission. Native control registration, renewal, goal recovery and maintenance remain available. Genuine selected participant Managers keep their own execution and terminal custody. Default runtime behavior is unchanged.

  Manager cluster revision 25 requires `execution`, `runHosting` and `terminalSessions` in status and adds custody `none`. Callers must fetch the new closed output contract.

### Patch Changes

- 0cd1f60: An `ask` attempt and an escalated `checkpoint` now relay the instant their pause denies at, and the manager holds the relay to that instant. The relay used to send a duration the manager counted from its own acceptance, so the manager could still serve an attempt after its pause had expired, by the submit's round trip plus clock skew, or by up to a second from a one-second floor. The manager's `turn` command takes `deadlineAt` as an alternative to `deadlineMs` and refuses a relay whose deadline has already passed with `deadline-exceeded`. The run reads that refusal as nobody left to tell only when its own clock also shows the deadline passed. An `ask` whose deadline passes before its attempt's pause is minted now ends with its own `ask-deadline` L4006 instead of an L4000 from the refused mint.
- 58a725f: A detached `cotal spawn <persona> --resume <id> --on <instance>` without `--agent` now carries the session for the harness the target manager launches. The CLI used to pick the connector from `--agent` or its own `COTAL_DEFAULT_AGENT` alone, so a persona with `agent: claude` spawned by a caller whose default named another connector carried nothing, and a persona without a pin carried a Claude transcript to a manager whose own default then refused it. The CLI now asks the manager's new `resolve-agent` command, which loads the persona with the same visibility check as `spawn` and answers with the same flag, pin, caller default and manager default order. `resolve-agent` is minted beside `spawn` in the spawn capability and the operator instruments, and the manager cluster document moves to revision 26. With `--agent` the CLI does not ask, so a manager that does not serve the command still takes that form.
- 8e0876b: Comments in core, the manager and the runtime cite SPEC sections and code symbols instead of line numbers. Nine of those line numbers pointed at unrelated text, including the `EpGateState.space` doc in core's published types, which also named §13.9 for the per-space auth bucket that §13.12 defines. The comments now name the alias-reuse gate in the manager's spawn path, `resolveService`'s `instanceId` option and the `pinnedInstanceId` it returns, the spawn affinity gate, the auth session ledger's `reconcileSessionForTakeover`, and each SPEC section without a line. No behavior changes.
- 4a7271e: `cotal deregister-instance` and the manager's clean stop read the issuance-gate generation through core's `readEndpointGateGeneration`. When the instance holds its governance slot and its gate is absent or carries a delete marker, the refusal's diagnostic text now comes from core's reader rather than a hand-rolled "no issuance gate" message. The error class is unchanged: core still wraps the reader failure as `unavailable`.
- 35fdda8: `deregisterServiceInstance` no longer deletes a successor's status. When a restart of the same instance re-registered and wrote its `ready` status between the deregistration's spec read and its status read, the deregistration deleted that status and reported `superseded`, so the successor kept serving while every class scatter, `cotal ps` included, skipped it as never converged. A status that observed a later registration than the spec read is now left alone. The `superseded` contract, the `cotal deregister-instance` refusal and the CLI docs no longer say nothing was removed: the spec stays, and a status that was removed observed the inspected registration or an earlier one.
- 620d72e: The events-grant smoke's two own-channel spawns now keep the persona's `work` read set next to the foreign event channel, so the read-list check admits them and the own-channel rule is what refuses them. The suite is green again and its section 9 and open-mesh cells run.
- ae57f73: Refuse spawning another principal's owned persona on user-auth meshes unless the authenticated caller has current admin reach. Hosted runs use their admitted caller and the existing catalog visibility policy before connector loading or enrollment. Unowned operator personas and independently authorized manifest launches keep their behavior.
- 82fff16: The manager's spawn provisioner connection now opens through the same `withScopedEndpoint` helper as the delivery-admin evictors and the liveness probe. Before, it built its endpoint by hand with no `error` listener, so a connection error on it, such as a broker permission violation during onboarding, ended the manager process with an unhandled `error` event, and a failed stop replaced the onboarding result or error with the stop error. The provisioner credential keeps its five-minute lifetime.
- dad26ef: The manager's remote requests now take their `identities` record from one function, `publicIdentities`, instead of nine hand copies. Seven of the copies built the record from the identity state's own keys behind a type cast, so a change to the identity set still compiled there and sent a record the host refuses, and a state with its keys in another order sent identities that the manager's own result checks would not match against the host's echo. The function names the five identities in the order the host echoes them, so a change to the set now fails to compile at that one place.
- 35a8b8f: A name held pending retirement keeps the departed seat's whole teardown target, and a same-name spawn or a resume re-drives that target unchanged. Before, both re-drives rebuilt it field by field and dropped the seat's recorded runtime reference, so under tmux a same-name spawn re-drove a static retirement that skipped the reap and freed the name while the predecessor seat still ran. The resume re-drive also dropped the launch's subscribe channels, which name the membership rows its teardown deletes.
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
- Updated dependencies [15d10c9]
- Updated dependencies [0eb8eff]
- Updated dependencies [ba76f78]
- Updated dependencies [f2a4bde]
- Updated dependencies [8be669e]
- Updated dependencies [42b28aa]
- Updated dependencies [720dbc3]
  - @cotal-ai/core@0.76.0
  - @cotal-ai/workspace@0.76.0
  - @cotal-ai/seat@0.76.0

## 0.75.0

### Minor Changes

- b48a740: Add the closed manager-run-revoke issuing-host request, authorized by the recorded admission owner or a fresh admin grant. Route signerless RunHosting revocation through it and return the existing create-only marker on repeats.

### Patch Changes

- e619255: A seat on a runtime that cannot stream its terminal (tmux, cmux, orca, herdr) and exits on its own is now freed once the runtime proves the exit. Before, it stayed managed and held a capacity slot until someone stopped it. The manager asks the runtime for the seat's status every five seconds and confirms an exit with the runtime's `waitForExit`, the same proof the launch-file cleanup already used. A failed resume whose stop was not proved in time is freed the same way once its exit is proved. A runtime that can neither stream nor prove an exit now logs that its seats stay managed until stopped.
- 35cdf94: A manager shutdown and a failed resume now report a runtime that refused to stop a seat as `stop failed: <message>` at once. Before, the refusal reached only stderr, and both waited out the exit timeout and then blamed the timeout.
- 5f5196f: When a seat's declared startup confirmation never appears, the pty runtime now records its own reason, `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.`, as the exit's diagnostic. Before, it only painted that line into the seat's screen, so the reap line carried no diagnostic and the launch failure named whatever row the screen ended on, such as a dialog's footer. The launch failure now names the exit diagnostic beside the last output when the two differ, or says the runtime's exit detail was unreadable when its reader throws, and the reap lines label it `diagnostic` because it is no longer only a connector's line. A connector diagnostic over 240 characters is now cut on a code point, so it never carries half a surrogate pair into a launch terminal, and a lone surrogate in a runtime's exit diagnostic or reader error is replaced with U+FFFD, so the failed terminal still commits.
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
  - @cotal-ai/seat@0.75.0

## 0.74.0

### Patch Changes

- 4eec7ad: The comment on the deliberate-stop capture in the manager's readiness wait, which ships in `dist/manager.js`, now states the ordering rule in three lines: `stopHandle` and `freeSlot` set the same `terminalizing` latch, so only a read taken before the backlog await and the reap tells a deliberate stop from a launch failure. It replaces a 22-line boxed warning that cited smoke cells and a re-verify procedure, which would go stale whenever the suite was renumbered. No runtime change.
- Updated dependencies [f3e6f95]
- Updated dependencies [328d59b]
- Updated dependencies [ac251fd]
- Updated dependencies [e3498d9]
  - @cotal-ai/core@0.74.0
  - @cotal-ai/workspace@0.74.0
  - @cotal-ai/seat@0.74.0

## 0.73.0

### Patch Changes

- 49fe22d: The comment on the manager's first-start instance identity mint, which ships in `dist/manager.js`, now names hard-link publication as the exclusive create and states that a filesystem without hard links refuses the first start with `atomic-publish-unsupported`. It still named `link` / `O_EXCL`, which described the destination `O_EXCL` fallback that the create-only secret write no longer has. No runtime change.
- cbf640a: `startAgent` now copies the `supervise` restart policy it is given before its first await, next to the access lists. It used to keep the caller's object as the seat's restart policy, so a caller that wrote to it after the start changed the crash budget the manager enforced, including to values a `spawn` request refuses.
- 5269df1: The manager's `spawn` operation refuses an empty or whitespace-only value in its optional string fields (`agent`, `defaultAgent`, `role`, `config`, `identity`, `model`, `variant`, `resume`, `resumeClaim`, `resumeAgent`, `cwd`, `prompt`) with `bad-request` naming the field. Before, an empty value was read as omitted, so `cotal spawn --detach --role ""` or `--agent ""` launched on the persona's role or `agent:` pin without saying so, while a whitespace-only value of the same field was refused or forwarded. The manager cluster document moves to revision 24.
- Updated dependencies [9873985]
  - @cotal-ai/core@0.73.0
  - @cotal-ai/workspace@0.73.0
  - @cotal-ai/seat@0.73.0

## 0.72.1

### Patch Changes

- b851d8b: Allow a spawn-scoped caller on a per-user-auth mesh to arm the event plane of a child under its own owner, including in spaces that require it. Cross-owner arming still needs admin authority, and event-channel and delegation-envelope restrictions are unchanged. Update the bundled event-plane authority documentation.
- a06cf42: The manager's user-mode spawn provisioning declares its options and its result once, and the local and hosted enrollment arms both take those declarations. Each arm used to spell out its own inline copy, so a field added or changed on one arm still compiled while the other drifted. Runtime behavior is unchanged.
- Updated dependencies [07fe6b3]
  - @cotal-ai/core@0.72.1
  - @cotal-ai/workspace@0.72.1
  - @cotal-ai/seat@0.72.1

## 0.72.0

### Patch Changes

- 3d0b46c: The manager no longer ends when a runtime, store or extension rejects with `null` or `undefined`. Its catch handlers read `.message` off the caught value, so a runtime whose `waitForExit` rejected `null` after a `stop` ended the manager with an unhandled `Cannot read properties of null (reading 'message')`, a detached deprovision did the same, and a runtime whose `stop` threw `null` turned the stop reply into that `TypeError`. Every log line, refusal and recorded failure in the manager now takes its text from the caught value's `message`, or the value itself when it has none, and falls back to `an unreadable rejection`. A thrown value that cannot be tested as a lifecycle envelope no longer leaves a spawn-as-action goal or a turn accept without its terminal, and a spawn that fails after acceptance now settles its goal failed when its envelope details cannot be read or carried as JSON, such as details holding an accessor, a cycle or a value that reads differently each time, which it drops, or when its error text holds a lone surrogate, which becomes U+FFFD. A manager stop whose seat teardown fails with `null` or an empty message now fails and keeps the instance's lease and registration, as any other failed teardown does.
- 18e7e91: A static slot row whose latest KV operation is a DEL or PURGE marker is now refused as corruption by the manager's startup reconcile sweep and by the `slots` listing behind `cotal ps --slots`, the way `inspect` and a new spawn of that name already refused it. Both enumerations used to drop a marked row: the sweep reported nothing to reconcile for it and the listing omitted it. They now read through one slot walk built on the new core `walkKvLatest`, which returns the latest entry of every matching key with its markers.
- Updated dependencies [c5a45ab]
- Updated dependencies [18e7e91]
  - @cotal-ai/core@0.72.0
  - @cotal-ai/workspace@0.72.0
  - @cotal-ai/seat@0.72.0

## 0.71.0

### Patch Changes

- b9daf53: A whitespace-only `model` or `variant` is now refused everywhere a launch selector enters: a persona file's `model:`/`variant:` when it loads or is saved, `cotal spawn --model`, a manifest agent's `model`/`variant`, and every launch the manager admits, including a direct `Manager.startAgent` call. Before, the same blank value was dropped by the manager, rendered into the harness command and environment by the `claude`, `codex` and `opencode` connectors, and refused only by `jcode`, so one persona launched differently depending on who started it. The manager no longer coerces a blank model to absent, and the `jcode` connector no longer carries its own blank-variant check.
- 3e8b00e: `startAgent` now copies the access lists it is given before its first await: `subscribe`, `allowSubscribe` and `allowPublish`, and on a manifest launch the `resolved` lists and `capabilities`. It used to keep the caller's arrays in the launch it retains, so a caller that wrote to them after the start changed what preservation recorded and what a resume relaunched the seat with.
- 03af9ed: The manager's three resume control parsers, `parseResumeControlArgs`, `parseResumeCommitArgs` and `parseResumeFinalizeArgs`, now run one bounded parse with their own op name, byte cap and schema, and their argument schemas share one `attemptId` grammar. Before, each parser carried its own copy of the serializable and JSON-object refusals, the byte cap check and the issue formatting, and each schema spelled out the attempt-id rule, so a change made at one copy let `commitResume` refuse an attempt id that `resumePreserved` and `finalizeResume` still accepted. Shipped behaviour and error messages are unchanged.
- 272e72f: `Manager.resumePreserved` now copies the inventory it is handed before it starts. It copied only the share-tools selection and kept the caller's `subscribe`, `allowSubscribe`, `allowPublish` and `capabilities` arrays, so a caller that wrote to its inventory after the resume changed the resumed agent's retained launch, what the next preservation recorded and what a following resume launched with. The control op was not exposed, because it resumes a freshly parsed inventory.
- 726a750: The tmux, cmux, Orca and Herdr runtimes now honour `LaunchSpec.confirm` as the PTY runtime does. Each reads its pane, presses Enter once when the declared prompt is on screen, and ends the seat with `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.` in the manager's log when it never appears. They used to press Enter five times on a one-second timer whatever the screen showed, so a dialog shown before the declared prompt was answered with its default. Core exports the shared `confirmWatch` they use.

  Each backend call the watch makes times out after one second: the screen read, the terminal lookup, the Enter, and the close that ends a failed seat. A call that times out is killed with SIGKILL, because Node waits for a timed-out child to exit and a CLI that handles SIGTERM would keep the manager blocked past the timeout. The status probes and other CLI calls that share those helpers are killed the same way when they time out. No read starts once the 15 seconds are up, so a backend CLI that hangs fails the seat instead of stalling the manager. The tmux watch ends a failed seat by closing the seat's pane in whichever window holds it now, so a pane swapped into the seat's first window survives. It reads, presses Enter and closes only on the tmux server that opened the seat's window, so after a tmux restart it never types into or closes a new pane that reuses the seat's pane id.

  A `confirm` prompt that is empty once ANSI codes and whitespace are removed, `""` included, is now refused before anything starts, and its launch files are removed. The PTY runtime used to start the child first and then throw, which left the child running with no handle to stop it and its launch files on disk, and every runtime treated `""` as no prompt.

- Updated dependencies [b9daf53]
- Updated dependencies [3518435]
- Updated dependencies [726a750]
- Updated dependencies [518351a]
  - @cotal-ai/core@0.71.0
  - @cotal-ai/seat@0.71.0
  - @cotal-ai/workspace@0.71.0

## 0.70.2

### Patch Changes

- e70a7e9: `cotal supervise --roster` now refuses a roster key it does not know, in an entry or beside `agents:`, and names it before the manager starts. It used to ignore such a key, so a misspelling such as `share_tools: []` shared every declared MCP server and `cdw: services/api` ran the agent in the workspace root.
  - @cotal-ai/core@0.70.2
  - @cotal-ai/workspace@0.70.2
  - @cotal-ai/seat@0.70.2

## 0.70.1

### Patch Changes

- b4b352f: The docs index no longer repeats a design page's release status in its row, so each status lives only at the top of its design page. The resume transfer design page now says the carry for `cotal spawn --resume <id> --detach --on <instance>` shipped in 0.67.0, and that streaming over the same path is not built. No behavior changes.
- 30a99ad: `cotal models` now decides whether a connector's harness is present with the same rule spawn and resume use. It used to look the harness binaries up on PATH again on every request, while a launch decides from the manager's boot inventory, so a harness installed after boot was listed by `models` and refused by spawn, and a harness removed after boot was refused by `models` while spawn still launched from the boot path. The catalog now reports the reason boot recorded when a connector's row is unavailable, and the `<name> harness needs <bin> on PATH - not found` sentence is built in one place.
- 66a0f19: `@cotal-ai/core` now exports `runAgentBearer`, the one runner for an auth provider's agent bearer argv: it owns the 30-second default bound, the 64 KiB output limit and the failure sentence, and returns the printed line. The CLI's foreground preflight, the manager's local and remote enrollment preflights and the connector's bearer refresh and manager calls all run through it instead of carrying their own copy. The CLI still scrubs the enrollment variables from the child environment it passes, and the connector still refuses an empty line.
- 25237f0: A workflow run that cancels a branch now withdraws what that branch relayed to a seat. The manager serves the reserved `cancel` (SPEC 13.6 item 4) for a turn it relays: the caller's own goal moves to `cancelling`, leaves `turn-pending` and ends `cancelled`, and a later yield of it is answered with that terminal. A goal that already ended is refused with its cached outcome, and one the manager does not relay is refused unchanged. The run sends it as a cancelled `turn`, `ask` attempt or escalated `checkpoint` unwinds, before the branch's scope settles, and its cancellation sweep sends it again for a process that died first. In a space with more than one manager, a cancel refused by a manager other than the one that accepted the relay is sent again until the accepting manager answers. A cancel the accepting manager refuses is sent again until it lands or the relay's deadline passes, and a failed read of that deadline is retried as well (a goal record that is not JSON fails the step at once), so a transient failure no longer lets the branch's scope settle with the relay still on the seat. Before this, a race loser's turn stayed on the seat: the seat could still pull and answer it, and because a seat is shown one turn at a time, the run's next turn to that seat waited behind it until its deadline. The hosted run's credential carries the new `cancel` row, and the manager's cluster document moves to revision 23.
- 3c1e15d: A static lifecycle's retirement now deletes its broker durables and read-ACL row even when its credential file cannot be removed. The cleanup used to stop at the first failed removal, so a creds path the manager could not delete (a directory in its place, a read-only parent, or a secret store whose delete rejects) left the lifecycle's `dm_` and `dlv_` durables and ACL row on the broker, and every retry stopped at the same step. Each step now runs and the failures are reported together, so the name stays held until the file is removed.
- Updated dependencies [9c99ee5]
- Updated dependencies [da6dba0]
- Updated dependencies [032522a]
- Updated dependencies [5c6c92d]
- Updated dependencies [6d81d61]
- Updated dependencies [66a0f19]
- Updated dependencies [2be1384]
- Updated dependencies [25237f0]
- Updated dependencies [6bd6099]
- Updated dependencies [ed1e171]
  - @cotal-ai/core@0.70.1
  - @cotal-ai/workspace@0.70.1
  - @cotal-ai/seat@0.70.1

## 0.70.0

### Minor Changes

- c088c5c: The persisted identity records now share one reader and one first mint. The manager instance identity, the manager sibling identities, the auth plane instance identity and a participant manager's remote authority state each read through the same regular-file and nkey checks and publish a first mint by exclusive create through the new `claimIdentityRecord` and `identityOf`, adopting the winner when a concurrent start created the record first. Before, the manager start and the auth plane followed a symlinked record that retirement refused, and a participant manager published its first mint with a last-writer-wins rename, so concurrent first starts on one root each kept a different identity, and it accepted an empty nkey id or seed that the local loaders refused. A lost race now refuses with `identity-record-create-lost`. `saveManagerInstanceIdentity` and `saveAuthInstanceIdentity` are removed: nothing shipped overwrote a stored identity, and the exports let any caller bypass the exclusive create.
- fd07b1e: `remoteManagerClient.remoteManagerAuthorityRequest` takes an operation's coordinates as one named object instead of trailing positional arguments, and `remoteManagerRegistrationProof(owner, registration, contractArtifacts?)` computes the registration proof from the manager's identity coordinates instead of a request built with a placeholder proof. The proof digest and the wire request are unchanged.

### Patch Changes

- 70191ff: The manager's refusal of a superseded incarnation's goal terminal no longer cites an internal plan label. The error, logged as `! goal terminal commit for <goalId> failed: ...`, now ends with `a superseded incarnation never commits a goal terminal (SPEC 13.6)`. Its code is still `expired`. The goal-writer comments in the manager name the mechanism they describe instead of the plan item.
- 06dd61b: A spawn accepted by a participant manager whose host enrolls its agents now names the lifecycle UID the agent runs at. The manager used to reply the acceptance with its own provisional UID before the host picked the real one, so a caller that addressed the agent by its acceptance was refused `expired`. On that arm the acceptance now waits for the host's enrollment answer, and a host refusal refuses the spawn without binding a goal.
- 1b11c4e: The auth plane's instance identity file and the remote manager's authority state file now take their names from `spaceKey`. They used to hex-encode the space themselves, so an empty space wrote `auth-instance..json` or `remote-manager..json`, and a space holding an unpaired surrogate shared a file with the space named `U+FFFD`: the second auth plane adopted the first one's identity, and the second remote manager was refused as malformed. Both names are now refused before an identity file is written. A valid space keeps the same file name, so nothing on disk moves.
- 9e97536: When a managed seat exits during launch or a supervised restart fails, the manager's `last output` line is now read off the seat's rendered terminal. It used to strip the escape sequences from the screen backlog and drop every non-ASCII character, so a TUI footer drawn with cursor moves between its words, such as Claude Code's `Enter to confirm · Esc to cancel`, was reported as `EntertoconfirmEsctocancel`. Words keep their spacing and separators such as `·` survive.
- 729bc56: A resume whose exact host session cannot be rebound now frees the seat it started only once the seat's exit is proved. It used to stop the seat best effort and free it at once, and a resumed seat keeps its retained credentials, so freeing it ran no deprovision: when the runtime's stop failed, the seat kept running while the manager no longer listed, stopped or reaped it. A seat whose stop cannot be proved now stays managed, the resume's error says so, and the manager's own stop then stops it or reports that it could not prove the exit.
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
- Updated dependencies [d949bc8]
- Updated dependencies [cce8dad]
- Updated dependencies [c7e0c0a]
- Updated dependencies [2639a13]
- Updated dependencies [668f6b0]
- Updated dependencies [15b7920]
  - @cotal-ai/workspace@0.70.0
  - @cotal-ai/core@0.70.0
  - @cotal-ai/seat@0.70.0

## 0.69.0

### Minor Changes

- 4500563: A filesystem SecretStore identity is now `{kind: "fs", root, id}`, where `id` is a random value the store records once in `store.id` inside its own directory. No key of a filesystem store and no `cotal deliver --creds` file may be that file under any name the filesystem resolves to it, compared by device and inode so a case-insensitive spelling or a link counts, and a `store.id` that is a symbolic link or holds anything but a lowercase UUID is refused, so neither a credential nor another key is ever published as the id. Two filesystem identities match only when both the root and the id match, so a manager on another host whose workspace root has the same path as the delivery daemon's no longer counts as the daemon's store, takes no daemon-credential renewal lease, and no longer blocks `cotal doctor auth --fix` on the broker host. A daemon answer with no `id` is refused, so the manager and the delivery daemon must run this release together. `FsSecretStore` takes the root its identity names as its second constructor argument instead of a full identity.
- d29d4d3: A remote manager now verify-evicts its credential family through its host with one maintenance request per 256 holders instead of one per holder. The `evict-family-principal` request carries `principals`, 1 to 256 distinct holders, in place of `principal`, and the result carries `evictions`, one `EvictionResult` per principal in request order, in place of `eviction`. The host reads the caller's `epcred.manager.<instanceId>` family once per request, refuses the request when any named holder is outside it, and evicts the set in one `evictPrincipals` sweep. Before, each restart cost one host request, one family read, one credential mint and one daemon sweep per holder, so the host's work grew with holders times family rows. `registerRemoteManagerAuthority` now takes an `evict` that answers one verdict per holder for a set, `makeDeliveryAdminHolderEvictor` answers one `EvictionResult` per holder, and the registration barrier's `evictMax` option is removed, since every evictor now takes up to `EVICT_PRINCIPALS_MAX` holders per call. A remote manager and its issuing host must upgrade together.
- 8c01391: The manager carries an agent's MCP server selection as a list instead of the `--share-tools` flag string. The CLI parses `--share-tools` once and sends the list, so the `spawn` operation's `shareTools` input is now an array of server names and the manager cluster document moves to revision 22. A `supervise --roster` entry's `share-tools:` list is used as written, so a declared server named `none`, or one whose name contains a comma, now loads and is shared instead of refusing the roster. Preserved-state inventories are written as `cotal-manager-resume/v2`; a v1 inventory from an earlier release still resumes.

### Patch Changes

- 6295b1a: `startAgent` documents its `provisioned` rollback variable once. The older three-line comment above it described only the static footprint and repeated the paragraph that follows, which also covers the user-mode grant and the custody reference. No behavior changes.
- 189cb2a: The manager's delivery-admin evictor, family evictor and freeze-holder liveness probe now open their one-call connections through one helper, `withScopedEndpoint`, which mints the 60 second credential and builds the endpoint that never joins presence, consumes or watches a channel. Before, four call sites spelled out that lifecycle by hand, so a copy that dropped its explicit lifetime would have minted an `observer` credential with no expiry and still typechecked. Shipped behaviour is unchanged.
- b9d2902: The manager now decides whether a durable static slot row belongs to a sibling manager instance through one shared rule. `inspect`, `slots`, startup reconcile, the boot sweep and the resume orphan check each spelled that rule inline, so a change at one site could make them disagree about which instance owns a row while the boot sweep terminalizes the rows it believes are its own. Behavior is unchanged.
- 8e16774: The manager now runs its event-plane and static `endpointCapabilities` spawn refusals before it allocates the agent's name, and reserves the name right before the step whose cleanup releases it. Each of those refusals, and the user-mode provisioning error, used to give the reserved name back by hand, so a refusal added there that forgot the release would silently cost the next spawn of that persona its name. When a hard-pinned `--name` collision and one of these refusals both apply, the spawn now reports the event-plane or capability refusal.
- 5eb1e24: A manager's clean stop no longer deletes a successor's service registration. When another process had registered the same manager instance before the stop ran (for example after a long pause, or a successor that started while the stop was still draining), the stop removed the successor's record and every later `cotal ps` failed with `service "manager" has no live registered instances`. `deregisterServiceInstance` takes an optional `registrationRevision` and returns `superseded` without deleting anything when the spec is at another revision. The manager passes the revision it registered at; `cotal deregister-instance` stays unpinned.
- 0b47df3: The manager's teardown chain (`trackDeprovision`, `deprovision`, `driveDeprovision`) and `startAgent`'s spawn-rollback value now share one named `TeardownTarget` type in place of four inline copies of the same object shape. A field the chain needs is declared once, so a copy can no longer fall behind unnoticed when a hop passes the value on as a variable. No behavior changes.
- adab793: Resolve an agent's read list through one core function, `resolveReadAcl`, at every site: the persona loader, the session config, the manager launch, foreground `cotal spawn` and its user-mode grant, `cotal mint` and the manifest persona merge. An explicit empty `allowSubscribe` now reads `subscribe` everywhere, as an omitted one does. Before, the session refused a persona the loader had accepted. The manager also granted and recorded an empty read list while the provisioner recorded `subscribe`.
- 561232d: `remoteManagerClient.remoteRunHosting` builds the four signerless run callbacks (`admitRun`, `issueAttempt`, `issueOperator`, `renewRun`) from a manager's registration and a caller-supplied transport. `cotal supervise` and the remote continuity suites now both use it. The suites used to spell the four run requests a second time, so a change to the shipped requests could not fail them. Behavior is unchanged.
- 98d2b41: Resolve a spawn's harness through one shared rule. Foreground `cotal spawn`, the detached `--resume` carry and the manager's `start` now all call `resolveAgentType` in `@cotal-ai/workspace` (`--agent`, then the persona's `agent:` pin, then a detached caller's default, then `COTAL_DEFAULT_AGENT`, then the product default). The foreground path no longer spells the product default as its own literal, so it can no longer pick a different harness than a detached spawn of the same persona. Behavior is unchanged while the product default stays `claude`.
- 6540a32: The architecture and control-surface pages, which ship in the bundled docs, and several source comments described spawn auto-numbering as `reviewer-2`. They now spell the series with `_` (`reviewer_2`, `reviewer_3`), the separator the manager and `cotal spawn` use. The control-surface spawn accept example shows `reviewer_2` as both the allocated name and the user-mode actor. No behavior changes.
- Updated dependencies [f5cb8e1]
- Updated dependencies [2d45766]
- Updated dependencies [03a7405]
- Updated dependencies [a256e2f]
- Updated dependencies [3f3d04a]
- Updated dependencies [4500563]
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
  - @cotal-ai/workspace@0.69.0
  - @cotal-ai/core@0.69.0
  - @cotal-ai/seat@0.69.0

## 0.68.0

### Minor Changes

- 6141e7b: The issuing host no longer signs an answering run operator for a checkpoint token a participant manager names. The manager's request now names the run and step it answers (`operator.answers: { runId, stepKey, amend? }`), and the host requires that run admitted on the manager's instance, reads the pause's token off the run's journal under a read it mints for that run, and requires a served answer to name the same run and step as the request it observed. Before, a manager could be issued the answer and settle writes for another instance's waiting pause. The pause lookups `openCheckpointToken`, `settledPauseToken`, `stepPauseToken`, `CheckpointNotOpen` and `CheckpointNotAmendable` move to `@cotal-ai/lang`; `@cotal-ai/runtime` still exports the first four. A participant manager and its issuing host must upgrade together.

### Patch Changes

- 218006f: A bearer command that fails without printing a sentence of its own now reports its cause. The agent auth preflight in `cotal spawn` and in the manager, and a running agent's bearer refresh, reported such a failure with Node's `Command failed` line, which repeated the whole bearer argv (exchange URL or state dir, space, owner, actor, token file and health file) and never said whether the child timed out, was killed or exited. The error now says the bearer command timed out after its limit, was killed by a named signal, or exited with a named code and printed nothing. A failure the command explains on stderr is still reported with that sentence. `bearerCommandFailure` in `@cotal-ai/core` builds the error.
- 681c5b0: A supervised Claude seat whose directory the manager host's own Claude does not trust is now refused before it launches, with an error that names the directory and Claude's workspace-trust dialog. Claude opens such a directory on that dialog, whose default answer exits, so the seat used to die on launch with only `EntertoconfirmEsctocancel` as its last output. Trust is read as Claude reads it: a parent directory's trust counts up to the root of the directory's own Git repository, and a linked worktree shares its main checkout's trust. The manager passes the seat's directory to the connector as the new `LaunchOpts.cwd`, so a spawn, a supervised restart and a preserved-seat resume are all checked. A foreground `cotal spawn` still shows the dialog in the operator's terminal. A carried resume uses the same check.
- 52290f4: A spawn refused by a connector's `buildLaunch` or the runtime's spawn now reports what was thrown. A connector that threw `null` or `undefined` used to make the manager reply with its own `Cannot read properties of null (reading 'message')`, a thrown string ended as the generic `spawn failed after accept`, and an object whose `message` is a Symbol left the accepted goal with no terminal. The local user-mode auth preflight refused the same way when the auth provider or the secret store rejected with such a value. Each refusal now carries the thrown value as text, or `an unreadable rejection` when the value cannot be read.
- 58dde48: A seat resumed after `cotal down --preserve-state` now takes the same harness and capability checks as a spawned seat. Resume used to look its harness up on PATH again and launched without the binary paths the manager resolved at boot, so a harness installed after boot was refused by spawn and launched by resume, and a harness removed after boot was launched by spawn and refused by resume. Both paths now launch from the boot-resolved paths and refuse a connector whose boot row is unavailable with the recorded reason. The variant, prompt and exact-continuity refusals are one check that both paths share.
- 2638235: A static retirement interrupted after its lifecycle audit was written now completes when a later manager process retries it. The retry compared the stored audit against its own manager process uid and broker eviction counts, so every process after the first, and any retry that found the connections already kicked, failed with `records different evidence` and left the slot `terminalizing`. The comparison now keys on the stable retirement identity: the principal, alias, lifecycle uid, manager instance and retirement op. The pty reaper also treats a custody record from an earlier boot as a seat that is gone. It used to refuse such a record, which held the name after a reboot on every attempt; it now removes the record without signalling anything, since no process outlives a reboot, and `cotal seats` reports it as `childless`.
- 61025a8: The roster file that `cotal supervise --roster` reads is now documented in `docs/define-a-team.md` under "Roster files", which lists every key an entry takes: `name`, `agent`, `role`, `config`, `cwd` and `share-tools`. `docs/deploy.md` and the `--roster` row in `docs/cli.md` point there. The roster template and the deploy README no longer say an entry maps to the removed `cotal start`; they say each entry starts one agent the way `cotal spawn --detach` does and point at the docs section instead of keeping their own key lists. No behavior changes.
- 1820d96: A user-mode spawn that fails after its grant is written now rolls back every step and says what it left behind. The rollback ignored a failed grant revoke and failed secret deletes, and a credential file that could not be removed (for example a directory at the health path) aborted it before the broker teardown, leaving the agent's durables and ACL row on the broker and replacing the refusal with the raw filesystem error. Each step now runs whatever an earlier one did, and the refusal keeps its `agent auth preflight failed` sentence and appends each failed step. Despawn teardown no longer stops at a file it cannot remove: it still revokes the grant and deletes the broker footprint, then reports the file and keeps the name held. A hosted spawn whose staged token cannot be deleted from the store after the host re-keys it is refused instead of reporting success.
- Updated dependencies [6141e7b]
- Updated dependencies [4120c97]
- Updated dependencies [218006f]
- Updated dependencies [681c5b0]
- Updated dependencies [585fdb2]
- Updated dependencies [a5256fd]
- Updated dependencies [0d806ae]
- Updated dependencies [9b439e8]
- Updated dependencies [41a7e66]
- Updated dependencies [2638235]
- Updated dependencies [f018376]
- Updated dependencies [6a1789b]
- Updated dependencies [237c813]
  - @cotal-ai/core@0.68.0
  - @cotal-ai/workspace@0.68.0
  - @cotal-ai/seat@0.68.0

## 0.67.0

### Minor Changes

- f389576: `cotal spawn --resume <id> --detach --on <instance>` carries a Claude session held on the operator's host to a manager on another host, as `docs/design/resume-transfer.md` lays out. The CLI finds the transcript with the connector's new `resumeTranscript` locator and writes it into a JetStream Object Store bucket owned by the target instance, in chunks sized to the broker's `max_payload`, as a chain that an interrupted carry continues. The manager's new operator-only `transcript-receive` command stages it, removes the broker object, and issues a one-time `resumeClaim` that `spawn` consumes; a re-run of the same bytes moves none. The seat forks the transcript in a seat-private Claude home that authenticates with an environment credential, and `cotal ps --wide` names the source host, session, digest and carry time. The manager cluster document moves to revision 21. Two one-shot credentials carry it on an authenticated mesh: a `transfer-writer` the CLI mints from the space's signing seed for the one transcript it hashed, or on a user-auth mesh exchanges from the operator's login as the new `transfer-writer` view (scope `admin`), and a `transfer-reader` the target manager mints for its own bucket on each receive or sweep, or that the host issues a remote manager through the new manager-service `transferReader` operation. A carried seat records the digest of the transcript Claude forked, and the manager stops a seat whose record does not match the carried bytes, including one whose launch was uncertain and that joined later. Space deletion lists the transfer buckets and deletes them: `deleteSpace` given the space's trust material mints its own `teardown` naming them, and it now throws naming every stream it could not delete instead of reporting success. The console space picker deletes a space this host registered as a static-auth mesh that way. The `transfer-writer` view, and the broker connection minted from it, lives at most five minutes, the static credential's lifetime.

### Patch Changes

- 48f18d0: Remove sentences from shipped comments in core, lang, the CLI and the manager that described what earlier revisions of those comments claimed. The request-path validation note in `endpoint-envelope.ts` now states as current fact that registration-time profile bounds do not replace request-path enforcement, with the `uniqueItems` measurement under it. The barrier-window note in `endpoint-action.ts`, the lang worker header, the worker result backstop, the `--rotate-sys` broker check and the manager's goal-writer epoch belt keep their contract text and drop the history. No behavior changes.
- a0a5b75: A same-lifecycle restart or a resume now fails when the manager cannot record the new seat's custody reference on its static slot. It used to log the failure, or return silently when the slot was not this lifecycle's active row, and start or keep the seat anyway, so the slot still named the previous seat. A successor manager then reaped that seat, found it already gone, and retired the lifecycle and freed the name while the new seat kept running outside every manager. A restart that cannot record the reference now retires the seat, and a resume fails and stops any seat it started. A resumed seat whose stop cannot be proved stays managed and the resume's error names it, so it is never dropped while it still runs.
- 5b0da88: Breaking: the issuance-gate types now carry the op rule the gate parsers already enforce. `EpGateRow`, `EndpointGateRow` and `EpGateState` declared `op` optional in every state, so each reader re-derived it with placeholders, assertions and fallbacks for a case the parsers refuse. They are now a union on `state` over a shared `GateOp`: `open` carries no op, and `frozen` and `retired` always carry one. A reader that has checked the state reads `op` directly, and an in-memory gate or barrier that freezes or retires without recording its op no longer compiles. Because they are no longer interfaces, an `interface` that extends one fails with TS2312; declare it as an intersection such as `type CustomGateRow = EpGateRow & { custom: string }` instead. The endpoint gate's mint fence and registration barrier also read the `epgate` row through one shared reader and one mapping into `EpGateState`, so the two `observe` members can no longer refuse a DEL marker or carry the row's fields differently. Gates that parsed before parse the same way, and the refusals are unchanged.
- 79e5268: Every request that carries a manager's `identities` now goes through one parser, `parseRemoteManagerIdentities`, and one name list, `REMOTE_MANAGER_IDENTITY_NAMES`, both exported from core. The run admission and run attempt parsers had their own copy, which checked only that each id was a string. A non-nkey id got through to the proof check and was refused there as `permission-denied`, and a wrong key set got a message that did not name the expected keys. Both now refuse with the same `bad-request` messages as the other manager requests: "identities.<name>.id must be a user nkey" and "identities must contain exactly supervisor, executor, serve, goalWriter, sessionLedger". The auth parsers, the credential checks in authority issuance and the manager's standing renewal checks now use the shared list too, so a change to the identity set happens in one place.
- bb0b14e: A manager's per-root identity no longer travels with a mesh's trust folder. The instance identity and the goal-writer and session-ledger identities now live in the root's own space segment, `.cotal/space.<space-hex>/manager-instance.json` and `manager-siblings.json`, instead of `.cotal/auth`. Copying `.cotal/auth` to another root, as the docs describe for a mesh you did not start, used to copy them too, so `cotal supervise` there was refused as the original manager while it ran, and came up as that same instance once it stopped. A root that still holds the records in `.cotal/auth` has them moved on first use and keeps its instance across the upgrade; both locations holding a record is refused. When the manager lease refusal comes from a manager in a different root, it now says "another workspace root" instead of "this workspace root", and it reports the holder of the conflicting instance's own lease.
- 3069425: A manager on an authenticated mesh now keeps its goal-writer and session-ledger identities across restarts, as it already kept its serve identity. They were minted fresh on every start, so each restart added two holders to the manager's credential family, which never drops a row, and every later re-registration verify-evicted all of them again before the manager answered on its endpoint rails. The two identities are minted on the first start into a new secret file beside the instance identity (`.cotal/space.<space-hex>/manager-siblings.json`), published by exclusive create so concurrent first starts adopt one pair, and read back on every later start. A malformed file fails the start rather than being replaced. A family that already grew keeps its rows and is still swept on each restart, but restarts no longer add to it. `@cotal-ai/workspace` exports the `claimManagerSiblingIdentities` helper that does this.
- c3601f9: A logged-in user's workflow run on a `cotal supervise` participant manager can spawn, turn and despawn agents that user owns and receive their typed answers. The run's spawn takes the admin reach of the user who started the run, read from that user's actor-ledger row when the spawn runs, so a space that requires the event plane no longer refuses it and a revoked login demotes it. The host pins each run mediator it signs for a participant manager to a placement on that manager's own instance, so a program may place a spawn there; a placement on any other instance is refused at `run start`. A completed run now releases a seat by the identity its spawn terminal records, so a seat the host enrolled at its own lifecycle UID is despawned instead of left running.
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
  - @cotal-ai/seat@0.67.0

## 0.66.1

### Patch Changes

- Updated dependencies [568f718]
  - @cotal-ai/workspace@0.66.1
  - @cotal-ai/core@0.66.1
  - @cotal-ai/seat@0.66.1

## 0.66.0

### Minor Changes

- 658c1b8: Breaking: the `ai.cotal.ep.lifecycle-blocked` refusal detail now reports only the state the refusing site read. `headState` is optional and set only where the lifecycle head was read; a new `gateState` (`frozen` or `retired`) is set where the issuance gate was read. A gate frozen by a takeover, a registration or another retirement used to report `headState: "retiring"` over an active head or a service instance with no head, and a retired gate reported `headState: "retired"` with no head. `blockedOp` is the gate's own op kind instead of defaulting to `registration`, and `registerServiceInstance` refuses a frozen gate observed without a valid op (a string `opId` and one of the four op kinds) as `internal`. The manager's reserved-name refusal no longer claims a head state. A client that read `headState` from a gate refusal must read `gateState`.

### Patch Changes

- af779f9: Core exports `registerServingInstance`, which runs `registerServiceInstance` and then authorizes the instance's serve grant and writes its `ready` status at the `processEpoch` and `registrationRevision` that registration committed, both fenced on the registration barrier's read of the issuance gate. It returns `{ registrationRevision, processEpoch, grant }`, and an optional `status` adds fields to the ready status. The auth plane's own boot registration, the manager's boot registration and `registerRemoteManagerAuthority` now call it instead of assembling the grant and status by hand, so the epoch these steps run at comes from one place. Their behavior is unchanged.
- Updated dependencies [a07f732]
- Updated dependencies [be53e2d]
- Updated dependencies [658c1b8]
- Updated dependencies [af779f9]
  - @cotal-ai/core@0.66.0
  - @cotal-ai/workspace@0.66.0
  - @cotal-ai/seat@0.66.0

## 0.65.0

### Patch Changes

- f01aa7c: A manager start now serves at the process epoch its own registration committed. Both the boot registration and `registerRemoteManagerAuthority` read the issuance gate again after `registerServiceInstance` returned and took that read's epoch, so a start that a second start of the same instance superseded in between authorized its serve grant at the successor's epoch, and the remote path returned the successor's epoch and registration revision as its own. `registerServiceInstance` now returns the `processEpoch` its completing reopen committed, both registration paths use it, and the serve grant's epoch check refuses a superseded start with `expired`.
- Updated dependencies [ba5468d]
- Updated dependencies [451ffee]
- Updated dependencies [f01aa7c]
- Updated dependencies [2cef9e6]
  - @cotal-ai/core@0.65.0
  - @cotal-ai/workspace@0.65.0
  - @cotal-ai/seat@0.65.0

## 0.64.0

### Minor Changes

- d121d21: Design record for carrying a detached `cotal spawn --resume <id> --detach --on <instance>` session to a manager on another host (`docs/design/resume-transfer.md`). The transcript moves through a per-space JetStream Object Store bucket for the target manager instance, in chunks sized to the broker's `max_payload`, with a chunk chain that resumes an interrupted upload and a content-addressed staging copy that makes a repeat move no bytes. The manager gains the operator-only `transcript-receive` command and `spawn` gains a one-time `resumeClaim`. The carried transcript is placed in a seat-private Claude config home that authenticates with an environment credential, and `cotal ps` and `cotal attach` show where a seat was resumed from. The implementation follows this record in the same change.

### Patch Changes

- 6c79419: A registration refused because another instance holds the endpoint governance slot now carries an `ai.cotal.ep.foreign-slot-held` detail with the holder's instance id and the condition that refused (`no-seam`, `unreadable`, `garbled`, `behind` or `in-flight`). A remote manager reads that detail instead of matching the refusal's message, and asks its host to reconcile the holder only when the holder's gate is still frozen at the slot's stamp. Before, it asked the host for every foreign-slot refusal, so a holder gate that was missing or read below the stamp surfaced the host's "no endpoint gate" or "not frozen" refusal in place of the registration's own, and rewording the core message would have turned the recovery off with no failing check.
- Updated dependencies [6c79419]
- Updated dependencies [d121d21]
  - @cotal-ai/core@0.64.0
  - @cotal-ai/workspace@0.64.0
  - @cotal-ai/seat@0.64.0

## 0.63.0

### Minor Changes

- 22e210a: Start an already-enrolled managed agent in a child outside the manager's filesystem (SPEC §13.17). A runtime may offer `Runtime.spawnDelegated(launch, handoff)`. A manager whose runtime does enrolls through `enrollManagedAgent` once, refuses `--resume`, a manifest agent's `continuity: exact`, `--cwd`, shared MCP servers and non-string launch options before enrolling, never builds a local launch for the seat, and hands the lifecycle off at most once as one closed `cotal-managed-handoff/v1` value carrying the issued owner, actor, host-chosen lifecycle UID, sentinel, pinned exchange base and the raw actor token, which the host never receives. `delegatedSeatCommand` builds the child's `cotal spawn --expect-owner <owner> --expect-lifecycle-uid <uid>` command with `COTAL_MANAGED_HANDOFF_FILE` naming the handoff file. The `cotal` entry takes and deletes that file and drops the variable under any letter case before it parses flags, prints help or loads extensions, including when it refuses an older Node, and refuses spellings that name different files after deleting each of them. The spawn refuses a foreign space, owner, actor or lifecycle UID, an unknown field, a wrong kind and a file that is not a private regular file before any broker connection or exchange request, then runs the enrollment-redeem consumer without redeeming or minting, and exchanges through `agent-bearer --exchange-url` unchanged. No refusal on that path echoes a value from the handoff: the registration's server, exchange and enforcement checks, the local state this machine keeps for the space (its mesh record, user-auth state and agent secret files), target resolution, the policy refresh, the broker preflight, the agent auth preflight and the event-plane policy each refuse with a fixed sentence naming the field and the phase, whether a check fails or a filesystem, exchange or broker error is thrown under it, and an actor that is not a single token or a space that cannot name local state is refused as malformed before any plane. Readiness stays presence-observed, so a lost create acknowledgement settles uncertain and stays held. Every stop of a delegated seat, the reap of a child whose parent exited and a destructive manager shutdown included, runs prepare-retirement, then the handle's fenced close by `managedRuntimeKey`, then the terminal barrier. A preservation cut refuses a delegated seat at prepare time, and a manager stop after a refused cut retires it the same way. A provider resource is bound to that key only by the provider's authenticated answer to its create. The design record, the embedding guide, the CLI and configuration references and SPEC §13.17 describe the shipped shape.
- c975258: A logged-in user can now run hosted workflows on a user-auth space. The auth callout issues an interactive user's `manager-caller` view as an issuance (SPEC 13.15): it chooses the generation, records evidence whose one source is the user's actor-ledger row, and writes the accepted row under a token derived from the connection's inbox nonce, renewing that generation on a reconnect whose ceiling is unchanged. `cotal run` and the other manager calls read the generation back with the new `issuedUserCaller` and ride `ep.v1`, so `cotal run start` against a participant manager started with `cotal supervise` is admitted. The issuing host admits a run from a user caller only for the manager's registered owner, and a participant manager now forwards the served subject of every caller resume and answer, which the host checks against the run's owner and the caller's live issuance; a legacy-rail resume is refused. The issuing host subscribes to those resume and answer request subjects itself and issues for a forwarded one only when it observed that request, only once, and only for the run a resume's envelope names or the endpoint and amendment an answer's envelope names, and never for a request bound to another manager instance or epoch or declaring another class or pinning another contract than the manager registered for that command. Every answering operator issuance must carry that served subject, and an amendment's carries `answers.amend: true`, which the host accepts only for a pause settled with an accepted answer, so `cotal run amend` works on a participant manager. A user caller starts, resumes and answers runs only on the participant manager that user registered, and a static caller keeps its admission there. A managed seat's manager call keeps the legacy rail when the broker refuses its accepted-row read, which surfaces as a request error caused by the permission violation. Revoking or re-granting the actor makes its issuances dead at the next resolution. New exports: `connectionAcceptedToken`, `actorLedgerSource`, `actorLedgerSourceBucket`, `parseActorLedgerSource`, `issuedUserCaller` and `isDerivedOwner` in core, and `ledgerActorSourceIsLive` and `UserCallerIssuer` in auth. `manager-caller` joins the issuable profiles, and the `issuer` profile gains the per-key read of the accepted store. SPEC §13.15 gains a **User-auth issuance** paragraph and §14.8 a **User-auth runs** paragraph, both insertions; `docs/design/user-auth-run-start.md` records the path, and `docs/cli.md`, `docs/workflows.md` and `docs/run-a-mesh.md` describe it. `docs/run-a-mesh.md` also says the stock auth service refuses managed-agent enrollment and retirement preparation for a host platform to intercept.

### Patch Changes

- da45107: A manager whose SecretStore differs from the delivery daemon's no longer holds the space's daemon-credential renewal lease. Its renewal pass already released the lease, but the lease heartbeat took it back a few seconds later and kept it until the next pass, six hours on. On the split topology with `cotal up --no-manager` on the broker host and the only manager on another root, that manager never reminted and still blocked the renewal: a manager started on the daemon's own root lost the lease to it, and `cotal doctor auth --fix` on the broker host refused with `held by manager`, so `delivery.creds` and `membership-rw.creds` expired. The heartbeat now contends only while the manager's last store check found the daemon on its own store or found no daemon, so `doctor auth --fix` on the broker host renews the daemon credentials again.
- 5738154: A restarting manager on an authenticated mesh now verify-evicts its superseded credential family in one shared sweep per 256 holders instead of one holder at a time. The family keeps a ledger row for every credential an earlier incarnation was issued, and every boot adds fresh goal-writer and session-ledger holders, so the re-registration's eviction step grew with each restart: every holder cost a freshly minted credential, a new broker connection and its own delivery-admin request, and the progress cursor was rewritten after each one. After enough restarts the manager stayed off its endpoint rails for minutes while `cotal ps` got no answer from it, and a sweep that outlived the executor window looped on `manager registration executor expired`. Re-registration now sends the pending holders through the `evictPrincipals` verb that `cotal reconcile-gate` and the boot self-heal already use, records the verified ones after each request before it sends the next, and still leaves the gate frozen when any holder is not verified gone. `cotal reconcile-gate` and the boot self-heal now also record each request's verified holders before the next, so a family past 256 holders keeps the requests that already succeeded when a later one is refused or the executor window closes. The registration barrier's `evict` seam in `@cotal-ai/core` now takes the holder set and answers one verdict per holder, and the barrier's `evictMax` caps how many holders one call carries. A remote manager's host still evicts one principal per maintenance call, so its barrier sets `evictMax` to 1 and a refused host call keeps every holder the host verified before it. The 60-second wait for a delivery daemon that is still binding applies to each of those requests, and each request mints its own short-lived credential so the wait never outlives it.
- a2fe3a2: Stop a superseded manager from serving. If a manager stalled long enough for a second process of the same instance to take its liveness lease and register at a newer epoch, the first process logged that another pid held its key and kept serving. On an open mesh nothing evicted it, so both processes answered the instance's rail. A manager whose lease is held by another process now logs that the other process serves the instance, and exits. It does not deregister on the way out, because the registration is the successor's now. A lease that cannot be renewed or read, or that expired and can be put back, still never ends the process.
- Updated dependencies [62ebc6b]
- Updated dependencies [22e210a]
- Updated dependencies [cb6a0bf]
- Updated dependencies [5738154]
- Updated dependencies [101c9b0]
- Updated dependencies [9d5cc09]
- Updated dependencies [c975258]
  - @cotal-ai/core@0.63.0
  - @cotal-ai/workspace@0.63.0
  - @cotal-ai/seat@0.63.0

## 0.62.0

### Minor Changes

- bcf66d6: Add a delegated user intent: SPEC §13.16, a design record, and the host decisions it needs. A signed-in user admits one launch or one retirement on the host's authenticated route, and a platform control holder consumes that intent once from its current registration, epoch, assignment revision and lifecycle. `@cotal-ai/core` adds the closed request types and parsers for the user's intent and the holder's execution, `parseRemoteDelegatedUserIntentExecutionResult`, and `resolveReadAcl`, the read-list resolution `provisionAgentDurables` already used. `@cotal-ai/auth` adds `authorizeDelegatedUserIntentAdmission` and `authorizeDelegatedUserIntentExecution`, the record, pin and flight types, `delegatedUserIntentHoldsAlias` and `joinOrStartDelegatedUserIntent`, `AuthServiceHandle.observeManagerGate`, which a platform composition's handle carries so the host reads the holder's gate over the context's own connection, and `AuthServiceHandle.activateManagedLifecycle`, which activates a delegated launch's lifecycle at its pinned UID before any row or durable and mints nothing, so a launch the host compensates or the user retires reaches the terminal barrier even when its agent never exchanged. Admission derives nothing from the request: it takes the owner the host derived from the verified IdP subject, requires `spawn` on the user's own fresh ledger row, binds the account's current platform assignment and the holder's open gate, and dry-runs the envelope walk from the user's principal over the read list the writer will provision. Execution compares the request with the record and with the fresh assignment, gate epoch and registration proof, and returns the user's owner and parent for the host's writers. The holder gains no grant, no decision reads `supervise`, and the `platform-control` view's same-owner rule is unchanged. Stock dispatch refuses both kinds as `unimplemented`; a host that owns an intent store and the enrollment and retirement writers composes the decisions on its own routes. `@cotal-ai/manager` adds `remoteAuthority.executeDelegatedUserIntent`, `StartAgentOpts.delegatedIntent` and `Manager.retireDelegatedAgent`: a delegated launch takes the hosted enrollment arm with the intent's execution and refuses material under any owner but the intent's, and `retireDelegatedAgent` stops a delegated agent only after the host confirms `retired: true` for its exact target and operation id. A delegated agent's name, including one whose launch failed at any step after the host's enrollment answer, stays held until then.

### Patch Changes

- ad13f77: In a space with more than one static manager, `inspect` for a seat hosted by another manager instance now says so. The class queue hands the read to either instance, and the one that did not host the seat answered `not-found: no agent "<name>"`, the same reply as a name that exists nowhere. A named `cotal_despawn` resolves its target through this read, so it refused a live seat with an error that read as absence whenever the lookup reached the other manager. On a live-map miss the manager already reads the durable slot; when a nonretired slot names a sibling instance as its owner it now answers `failed-precondition` with the slot detail plus `ownerInstanceId`, and a message that names the owning instance. A name with no slot, or only a retired one, is still `not-found`.
- 5fff122: A manager that starts while the delivery daemon is still binding, or while the daemon has stepped back to re-check its lease, now waits up to 60 seconds for the `ctl.delivery-admin` rail to answer instead of exiting on the first unanswered request. The wait covers the three boot steps that need the daemon: the SecretStore challenge, the boot self-heal's freeze-holder liveness check, and the re-registration's verified eviction of the superseded serve family. Before, `cotal up` could start a manager inside that window, the manager exited with `could not challenge the delivery daemon's SecretStore` or with `re-registration could not revoke + verify-evict the superseded serve family; the gate is left frozen`, and nothing restarted it until an operator ran `cotal up` again. Only a request that times out or finds no responder is retried. Retries come closer together as the wait runs out, so a daemon that binds in its last seconds is still asked, and the wait ends on time even while a retry is still connecting, with nothing sent after it. A daemon that answers still fails the start at once when it refuses or sends a reply the manager cannot read, and a daemon that stays silent for the whole wait still fails it with the same message as before. Renewal passes and `cotal reconcile-gate` keep their single attempt.
- cc90060: The manager no longer reissues a numbered spawn name. Before, once `reviewer_2` despawned and its name was released, the next `reviewer` collision got `reviewer_2` again, so one name labeled two different agents in rosters and channel history. A numbered name is now issued once per manager process and a later collision takes the next number. Base persona names stay reusable, a hard-pinned `--name` is unaffected, and a restarted manager starts its record of issued numbers empty.
- fcbf8e4: A `cotal supervise --roster` entry now takes a `share-tools:` list that narrows the operator's declared MCP servers for that agent, the same selection `spawn --share-tools` makes: an absent key keeps every declared server, `[]` shares none, and an undeclared name fails that entry. Before this the roster loader dropped the key, so every rostered agent launched with the full pool. A value that is not a list, or a name the flag cannot carry unchanged such as `none` alone or one with a comma or surrounding spaces, fails the roster load.
- 97a2382: The cotal config accepts a `modelPolicy` that names, per role, the models (and optionally the variants) a seat in that role may launch on. The manager refuses a detached spawn, and `cotal spawn` refuses a foreground one, before anything is minted when the effective role has an entry and the effective model is missing or not on its list, or its variant is missing or off a declared variants list, or the launch carries launch options (from `launchOptions:` or `--opt`), which the connector applies unread after the model and which can select another model. Ids compare whole, so `vendor/model-B-fast` does not satisfy `vendor/model-B`. The refusal names the persona, whether the value came from its own `model:` or `variant:` field or from `--model` or `--variant`, the value found, and the values allowed. Roles without an entry are unconstrained, a space-local entry replaces the operator-level entry for the same role, and a malformed policy (including an unsupported field of any name) fails the spawn loudly. Before this, a persona pinned to a superseded model, or to none, launched on it with no report.
- 5ef9a67: Bare `cotal down` stops a stack whose manager runs the built-in `pty` runtime and has never started an agent. Since the `pty` runtime stopped using a seat custodian, its manager published no spare capability at all, so bare `cotal down` refused every default stack, left the broker running and kept the space registered, and the next `cotal up` of that space was refused as already in use. Ctrl-C on a foreground `cotal up` now holds the manager's stop reservation from its capability check until the manager exits, as `cotal down` does, so a concurrent `cotal down` cannot stop that manager or arm a reap while the Ctrl-C stop is in flight.
- 565036c: Let bare `cotal down` and Ctrl-C on a foreground `cotal up` stop a stack whose manager runs the built-in in-process `pty` runtime. That manager published no spare capability, so bare `cotal down` refused to signal it even with no agents running, left the broker up, and kept the registry entry; a default `Manager.stop()` threw on any pty seat. A default stop now stops and deprovisions the pty seats that live inside the manager process, since they cannot outlive it, and still releases every seat that can. The manager always publishes its spare capability, which now records whether its stop also stops in-process seats, and `down` reports those seats as stopped instead of left running. An older CLI refuses the new record rather than misreport those seats. A stopping manager refuses new spawns and waits for the ones it already accepted, so no seat launches after a stop that reported success, and `down` no longer promises that agents will be spared when it cannot list them. Repeated `Manager.stop()` calls share one stop, so a second call no longer reports success while the first still waits for a seat to exit.
- 9236a12: Recover an ordinary resume whose coordinator and manager were both lost after the retained agents launched. The coordinator journals `resume-active` only after the manager's launch returns, so a crash in between left `resume-intent` behind a live agent, and the replacement manager refused it as `already live and this runtime cannot authoritatively adopt it`, leaving the journal degraded and the agent owned by nobody. On a static mesh the replacement manager now reads the seat reference the lost manager recorded on that agent's slot, reaps the seat through its runtime, waits for the principal to leave presence, and launches it again. A live principal with no such record, or one that stays live after the reap, is still refused. Tmux handles now carry a reference bound to the tmux server, window and pane, and the tmux runtime can reap by it, so a successor manager also closes the window of a tmux seat it retires instead of leaving it running. The reap closes that window even when the agent's pane already exited, since `remain-on-exit` or a second pane keeps the window open. It refuses a pane that has moved out of that window, whether it still runs or has exited, and a window that has moved out of the session, including one that moves while the reap runs.
- Updated dependencies [bcf66d6]
- Updated dependencies [97a2382]
- Updated dependencies [877909b]
- Updated dependencies [5ef9a67]
- Updated dependencies [565036c]
- Updated dependencies [9236a12]
- Updated dependencies [b36bebf]
  - @cotal-ai/core@0.62.0
  - @cotal-ai/workspace@0.62.0
  - @cotal-ai/seat@0.62.0

## 0.61.0

### Patch Changes

- @cotal-ai/core@0.61.0
- @cotal-ai/workspace@0.61.0
- @cotal-ai/seat@0.61.0

## 0.60.0

### Patch Changes

- 3b616a2: A manifest agent can declare `continuity: exact` to come back in its previous harness session. The manager records the session the connector proves over its authenticated control endpoint on the first launch, keeps that record current through crash recovery, preserved resume and stop, reopens it on every later launch and preserved resume under the same proof, and refuses one recorded for another space, connector or directory. A reopen fails when the harness no longer has the session rather than starting an empty one under the same id: connectors declare the new `supportsSessionReopen` capability and honor `LaunchOpts.reopenSession`, and Pi reopens with `--session`. Preflight refuses `exact` on a connector that cannot reopen an existing session.
- Updated dependencies [3b616a2]
- Updated dependencies [6ca4d8e]
  - @cotal-ai/core@0.60.0
  - @cotal-ai/workspace@0.60.0
  - @cotal-ai/seat@0.60.0

## 0.59.0

### Minor Changes

- 70bcfe3: Breaking: `cotal actor grant` no longer turns an omitted ACL flag into the wide default, so a bare grant that used to succeed now needs `--full`. A grant must name `--scope`, `--allow-subscribe` and `--allow-publish`, or pass `--full` to take `spawn,role:default`, `>` and `>` for the ones left off. Otherwise it refuses, writes nothing, and prints both forms. Dropping one flag from a narrow event-plane reader grant used to mint a row that read or posted to every channel, or could spawn, with a success line as the only sign. The hints printed by `cotal login`, `cotal status`, `actor list` and the not-granted refusal now include `--full`.
- c389563: Hosted runtime create and status for managed agents. Core adds the closed `manager-managed-agent-runtime-create` and `manager-managed-agent-runtime-status` kinds on the manager-service-authority transport, with parsers that refuse any unknown top-level or target field, including `providerRef`, `handle`, and `name`. Core also adds a result builder and binder whose `state`, `readiness`, and optional `retirementPhase` come from closed sets. The auth service adds `authorizeRemoteManagedAgentRuntimeCreate` and `authorizeRemoteManagedAgentRuntimeStatus`. Each applies the enrollment door's gate, epoch, and proof checks, reads `supervise` from the manager actor's own ledger row, and returns only `{ owner, instanceId, actor, target }`. The loopback verify-enrollment door serves both kinds, and stock dispatch refuses them with `unimplemented`. The manager client adds `remoteManagedAgentRuntimeRequest` and `remoteManagedAgentRuntimeState`. The enrollment result gains an optional, display-only `runtimeIntent: { state: "reserved" }`, which older hosts omit and the manager never treats as authority.

### Patch Changes

- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.
- 4a12111: The hosted `cotal run ps` now reads each run's revocation marker, as `run ps --local` already did. A revoked run whose driver died is listed as `revoked` with the revoker and reason instead of `running`, and a marker the manager cannot read prints `unchecked` and exits 1. The `run-ps` rows gain optional `revoked` and `revocationUnreadable` fields; the record's own `state` is unchanged.
- b4c69bf: A seat whose turn died on a harness-reported error now shows it on every operator surface. A Jcode seat relays the Harness error code, such as a provider `rate_limit`, as its presence `condition`, both for a turn the host drives and for one the TUI owns. `cotal ps` now carries that condition: the human row reads `waiting (rate_limit)` and `--json` rows include the `condition` object, alongside the roster, `cotal status` and `cotal endpoints`. The next turn clears the condition when it starts. Before, the seat read a bare `waiting` and the error was recorded only in its private connector log.

  Presence gains an optional `activeAt`: the epoch ms of the last work event the harness reported, carried on the next heartbeat. A Jcode seat records every token and tool event of its session there. `cotal ps`, `cotal status`, `cotal endpoints` and `cotal_roster` now print a condition with its age and the age of the last work event, such as `waiting (rate_limit for 40m) · active 40m ago`, and `cotal ps --json` rows carry `activeAt`. A turn that stopped advancing while its process keeps heartbeating no longer reads like one that is still working.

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

- fb1bc26: Report the manager plane unbound while its service connection reconnects

  The manager's liveness responder answered `bound` whenever its service connection was not closed.
  That connection reconnects without limit, so after a drop it stays open while the broker holds none
  of its service subscriptions, and a probe answered on the separate supervisor connection said
  `bound` for a manager that could not be reached. The responder now also requires the service
  connection to be connected, so a peer is told `unbound` until the client has reconnected and
  subscribed again.

- 4d2dcae: The systemd user unit that `cotal service install` writes now sets a start limit (`StartLimitIntervalSec=30min`, `StartLimitBurst=20`), so a manager that cannot start stops after 20 attempts instead of restarting every 20 seconds forever. The manager's restart eviction also stops reporting a delivery daemon that answered and refused as "not reachable on the ctl.delivery-admin rail" with advice to start the daemon. A refusal now carries the daemon's own reason, such as a missing `$SYS` cred and how to re-mint it, and only a rail that cannot be reached is reported as unreachable. A manager that cannot verify eviction of its predecessor still exits 1 with the gate frozen (SPEC 13.1).
- 57d77ab: Finish manager shutdown when a managed agent cannot be proven stopped. The manager still closes its broker connections and console listener and exits with code 1, where it used to stay running with its connections open and ignore every later SIGINT or SIGTERM.
- 06f48f4: CLI output is plain text when stdout is not a terminal or `NO_COLOR` is set to a non-empty value. The shared color helpers used to wrap every string in ANSI escapes, so `cotal --help`, `cotal status`, `cotal meshes` and the red error lines on stderr carried escapes into pipes and log files. The manager's and the delivery daemon's own always-on copies are gone; `cotal supervise` and `cotal feedback-intake` now print through the same helpers. The guided `cotal setup` and `cotal meshes add` prompts follow the same rule, so `FORCE_COLOR` now reaches them too. `FORCE_COLOR` turns color back on even when output is piped, unless it is `0` or `false`, and it takes precedence over `NO_COLOR`, the order Node uses.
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

- 438e9ed: Close the pid record publish window. A launcher that died between removing the old identity pin and publishing the new pidfile left the old pid with no pin, which teardown signalled with only a legacy warning, even when the removed pin had been refusing a reused pid. The publish now renames a bridge pin holding the old and the new record's lines before the pidfile commit, and teardown checks the pidfile's pid against its own line, so every crash point leaves the old or the new complete record. Publishes of one pidfile are serialized by a lock, so a launcher and the daemon it starts can no longer overwrite each other's bridge or settled pin. A publish that cannot read a start token for the new process gives it a `-` pin line, so a crash after the commit reads the legacy record it was publishing, never the new pid beside the old pin. Replacing a legacy record carries its line as `-`, so an interrupted replace leaves it legacy, never torn. Teardown and a daemon's exit cleanup remove a record under the same lock, and only while the pidfile still names the pid they stopped, so a stop that races a publish can no longer leave the new pidfile with no pin. `removeIdentityPin` is deprecated in favor of `removePidPair` and stays exported unchanged for one minor line.
- 61d6365: Stop starting a detached seat custodian for every default `pty` spawn on Linux. The built-in `pty` runtime now spawns in-process on every platform, the same as macOS and Windows, and reports `legacy` custody. On Linux it still adopts and reaps seats that an earlier manager left under a custodian, so existing seats drain under the new manager. Because the pty runtime can no longer spare its seats, a bare `cotal down` on Linux now asks for `cotal down --with-agents` while pty agents are running, as it already did on other platforms. The in-process pty runtime gives no hot-update guarantee. `cotal seats` lists the custody records an earlier Linux manager left, and `cotal seats --drain` retires each seat whose agent has exited. A seat whose agent still runs is never signalled, and a record that cannot be proved safe is refused and kept. A record with no start or boot identity, or one from an earlier boot, is refused by the read-only listing too, rather than reported as running or exited. The seat package exports the same inventory as `drainSeats`.
- 8ce6be3: The 0.33.0 changelog entry "An agent now reads only the channels it lists" now carries a correction. It presented the read-set default-deny as new in 0.33.0, but that shipped in 0.28.0 with #821, so upgrading from 0.28.0 or later needs no migration for it. The correction names what 0.33.0 did change: the no-default-channel check in `multicast` now refuses only an omitted channel, so an explicit empty-string `channel` is no longer refused as if it were omitted, and its refusal is reworded; the `cotal_send`, `cotal_leave` and pi tool text; doc comments; and two regression suites. `docs/release.md` now describes how to correct a released entry.
- 08194ec: `cotal reconcile-gate` now names the delivery lease blocker when the delivery daemon gives no liveness verdict. A `liveness-unestablishable` refusal used to advise starting the daemon with `cotal up` whatever the cause. It now reads `lease.0` and reports whether the lease is absent, unreadable, held by a daemon that is not ready, held by a ready daemon while the query went unanswered, or taken by another daemon while the query was outstanding, with the holder, the account, when the holder acquired the shard and when the row was last written. It reads the lease before the query and again after it fails, and names a holder as the blocker only when the same daemon run held the lease both times. For a ready holder it advises re-running before stopping anything, since the rail is queue-grouped and a stopped daemon still subscribed to it can take the query. It advises starting a daemon only when no lease exists. A row whose times are not valid dates reads as unreadable instead of failing the command. An explicit daemon refusal keeps its own reason and adds the same lease line. The manager's boot self-heal uses the same probe and reports the same line. The refusal, exit code 2 and the frozen gate are unchanged.

  The delivery lease row now carries `acquiredAt`, set when a daemon's acquisition of the shard succeeds and kept on every ready flip and renewal, while `since` still records the latest write. Rows from older daemons have no `acquiredAt`. `docs/cli.md` lists the lease readings.

- aa12a1a: Gate reconciliation no longer scales with credential family size. `cotal reconcile-gate`, manager boot self-heal and remote manager maintenance revoke the family's ledger rows 16 at a time, then verify-evict every distinct holder in one shared scan, KICK and verify sweep through the new `evictPrincipals` delivery-admin verb instead of one connection and one sweep per holder. The sweep keeps up to 16 KICK requests in flight, so a family whose holders are still connected no longer pays one broker round trip per connection. Holders a sweep verifies are still recorded durably when another holder is not verified, and an interrupted sweep records none.
- 569cb6f: A `--resume` seat's fork provenance is recorded on the manager. `LaunchSpec` gains `resumeRecordPath`, where a connector whose seat forks after launch has it record the source session id, the source title and a SHA-256 of the transcript it read; the Hermes and Jcode connectors declare it. The manager reads that record once the seat has written it, keeps it on the seat's resume document (an optional `resumed` field, so earlier documents still resume), and adds a `resume` object to the `ps`/`inspect` row (manager cluster revision 20). `cotal ps --wide` prints `forked from <id>` with the title and hash, and the Hermes and Jcode seats print the same facts when they fork. The Jcode fork now carries a count above 2^53 byte for byte instead of rounding it, refuses a count outside the u64 range by name, and refuses a fork record that is not an object by name.
- d0b1da3: Record a changed answer on a settled run step. `cotal run amend <runId> <stepKey>` files a new answer beside a settled checkpoint's or ask's accepted one, naming the answer it supersedes, and `cotal run journal` lists each amendment under the step in the order the store committed them, so the last one is the current position. Each filing is its own record, so returning to an earlier position is listed too. A settled `ask` now prints the answer it accepted, as a checkpoint does, read from its answer record even when the value is a record with fields named like a checkpoint's result. The pause stays settled and the run keeps the answer it acted on; a second `answer` is still refused. The hosted path is the `amend` form of the manager's `run-answer` command (cluster revision 19), and a spawned seat may amend only an answer recorded under its own name.
- 37075a2: `cotal run ps` and `cotal run journal` take `--json`, hosted or `--local`: one JSON object per row per line on stdout, with the run header and errors on stderr, as `cotal ps --json` does for seats. A run row adds its pinned `startedAt` and the `programHash` of its recorded program. A step row adds its effect kind and name, the recorded status and error code, its start and end times, and for an open pause its deadline and the `onExpiry` a checkpoint was armed with, which a checkpoint now records on its pending entry. An unreadable revocation marker under `--json` prints its reason to stderr and exits 1. `run ps --local` now reads its rows through the same listing the manager answers `run-ps` with, so both paths print the same rows.
- 8d8d69a: A pty seat whose process exits on its own is logged as `seat reaped: ... exit code <n>[, signal <s>]` followed by the last line the child printed that starts with a connector's `[cotal-<name>]` or `[cotal-<name>/<part>]` prefix, cut to 240 characters, such as `[cotal-jcode] AG-UI emitter stopped: ...` or `[cotal-hermes/bridge] ...`. This holds for a seat the manager spawned in-process and for one a seat custodian holds. The custodian now sends the child's exit code, signal and that diagnostic with its exit event, and the seat handle reports them through `exitInfo()`, so a custodial seat no longer reads `exit detail unavailable from runtime "pty"`. `@cotal-ai/seat` exports the shared `ConnectorDiagnosticReader`. The custodian writes the same record beside the custody record, so a reap of the seat by reference reports how the child ended. When that record cannot be written, the custodian logs why, and the reap of a child that ended on its own says the record is missing or unreadable.
- add9984: A managed seat that leaves the mesh while its process keeps running now says so. `cotal ps` prints how long the seat has been offline (`mesh offline for 3.5h`), and `--json` carries the seat's last presence heartbeat as `offlineSince`. The manager log gets a `seat offline on the mesh` line for each such seat, including one its watch first sees offline after a reconnect, and a `seat back on the mesh` line when it returns. Both read only the seat's own presence record, so a same-named peer never dates or logs for it. Before this, a seat could read `running · mesh offline` for days with nothing saying when it dropped, so a watchdog that checked process liveness saw nothing wrong.
- 88f5128: A spawn or resume refused at the manager's seat limit now states what holds the slots and whether waiting can free one, for example `at capacity (50 of 50 slots: 49 managed, 0 reserved, 1 cooling); waiting frees a cooling slot in 7s, or despawn one`. It quoted only the fixed limit, so an operator could not tell a cooling slot that frees in seconds from seats that never free on their own. The gate also counted a launching seat twice, once as a reservation and once as a managed seat, so it refused below the limit: with 49 seats in `cotal ps`, one of them still joining, a spawn was refused at 50. Each seat now counts once, including a seat that exits young while its launch is still reporting the failure, and the managed count is the number `cotal ps` lists for that manager. The refusal counts a launch as pending only while it holds a slot, so a launch whose seat already ended no longer tells the operator that waiting may help.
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
- Updated dependencies [61d6365]
- Updated dependencies [8ce6be3]
- Updated dependencies [08194ec]
- Updated dependencies [aa12a1a]
- Updated dependencies [d90f9f2]
- Updated dependencies [499bd8a]
- Updated dependencies [569cb6f]
- Updated dependencies [d0b1da3]
- Updated dependencies [37075a2]
- Updated dependencies [8d8d69a]
- Updated dependencies [62b004b]
- Updated dependencies [c7bfc2d]
- Updated dependencies [6145abc]
  - @cotal-ai/workspace@0.59.0
  - @cotal-ai/core@0.59.0
  - @cotal-ai/seat@0.59.0

## 0.58.0

### Minor Changes

- 95ae645: The auth retirement rail is a conforming registered endpoint with a describable contract. The requester calls it through the generic client in the exact target mode. A legacy body is refused as unsupported-version.

### Patch Changes

- f5b723f: Allocate accepted-goal test homes as unique children of the selected temporary root. The prior concatenation attempted sibling paths such as `/tmpa` and hid permission failures as exhausted names on CI. Cover ordinary and pooled native paths with a root-containment assertion and mutation proof. Product runtime behavior is unchanged.
- 5831ef8: Pty seats are marked more killable than the broker (`oom_score_adj` 500 on the seat's PTY child), with a logged reason when the kernel refuses and an explicit unavailable line off Linux.
- 576f622: A process's pidfile and its identity pin now publish as one rename-based transition, so a crash between the two writes never leaves a torn pair (old pid beside a new pin, or a new pid beside an old one). A crash still leaves one of the legacy shapes teardown already handles.
- 7c54825: Distinguish native consumer deletion acknowledgments and observed disappearance from uniquely attributable removals. Refuse live KV CAS successors, preserve exact-target INFO grants, and propagate unknown uniqueness through Manager reconciliation. Count ACL and membership rows removed by a competing purge as observed disappearances, not prior absence or this caller's deletion.
- f758cd5: Expose the canonical manager activation document and closure manifest through `managerClusterArtifacts`. Public-only embeddings can complete prepare, registration and activation without importing private contract modules. Exercise the public Manager constructor and activation artifacts in the native continuity fixture; host validation, issuance policy and wire grants are unchanged.
- 5758877: Expose the stock remote manager request builders and response validators through the public `remoteManagerClient` namespace, along with native registration and its identity-state type. Embeddings can compose closed remote-authority callbacks without private imports or copied CLI policy. Add a package-root export gate and exercise the real native continuity path with public registration and client helpers; issuance policy and wire grants are unchanged.
- d4bb1f3: Renew an expired remote maintenance executor during clean shutdown without attempting to restart an already-drained standing credential family. Preserve all-duty renewal and its adoption fences while the manager is active.
- 397bc60: Deprovisioning returns truthful bounded resource accounting distinguishing deleted resources from absent no-ops across repeated teardown attempts. Key existence and tombstone state are verified through exact Direct Get checks before purging KV keys, ensuring repeated deprovisioning reports zero deleted entries. Partial broker failures record refused resources and raise DeprovisionError with partial accounting rather than discarding earlier progress.
- 7b3924c: Retire a lifecycle's durable membership rows through target-pinned exact-key grants. Complete inventory derives channels from validated native keys, including wildcard-covered and unnamed channels, so unreadable values cannot hide rows from cleanup. An unavailable inventory retains undiscovered rows and holds retirement pending retry. Other principals and successor lifecycles remain untouched. Retirement fixtures now use complete zero-row responses only for empty synthetic inventories, and the user-mode test verifies held retirement until genuine delivery returns.
- a726a3d: Register the hosted service and renewal checks with stable CI suite fragments, mark the restart fixture's broker for owned teardown, and verify unsupported seat reaping on other platforms without claiming Linux process-group coverage. Let the continuity fixture observe an already-started transport reconnect before preparing its recovery command.
- 59672dd: Register the remaining hosted-runtime smoke entrypoints in stable CI fragments and report native assertion counts through canonical completion markers. Refresh the explicit-TLS call-site census. Make the resume fixture retain its first successful held-slot observation or require durable completion with a new epoch, and exercise completion before the probe as a separate regression gate.
- fd0cf70: Retain custody records on disk across seat exit until verified reaping confirms kernel process identities and purges the directory, enabling manager process restart reconciliation. Refuse reaping when a dead leader leaves a nonempty group whose generation cannot be proved, retaining the custody record without signalling that group.
- 1721738: Support signerless manager run hosting through typed host admission, initial-attempt and renewal operations. Renew the complete standing credential family while preserving held identities, serve epochs and last-good credentials on refusal. Keep pooled managers off local PTY launch paths and enforce the execution host boundary. Update the native lifecycle and mutation checks for these paths.
- Updated dependencies [0589316]
- Updated dependencies [59a7e64]
- Updated dependencies [95ae645]
- Updated dependencies [fba1537]
- Updated dependencies [5831ef8]
- Updated dependencies [576f622]
- Updated dependencies [2457692]
- Updated dependencies [ee6de5d]
- Updated dependencies [e9ef5b3]
- Updated dependencies [7c54825]
- Updated dependencies [2c31f95]
- Updated dependencies [66ef843]
- Updated dependencies [397bc60]
- Updated dependencies [7b3924c]
- Updated dependencies [a726a3d]
- Updated dependencies [fd0cf70]
- Updated dependencies [1721738]
  - @cotal-ai/core@0.58.0
  - @cotal-ai/workspace@0.58.0
  - @cotal-ai/seat@0.58.0

## 0.57.0

### Patch Changes

- e7c702a: The jcode connector now reports the provider route serving a seat's model to presence, and `cotal ps --wide`/`--json` surface it as `provider`.
- 6f64bcc: The manager's `slots` command and `cotal ps --slots` list a static manager's durable static slot rows, projected the same way `inspect` reports a stranded name.
- Updated dependencies [e7c702a]
- Updated dependencies [6f64bcc]
- Updated dependencies [42448fa]
- Updated dependencies [33357d9]
  - @cotal-ai/core@0.57.0
  - @cotal-ai/workspace@0.57.0
  - @cotal-ai/seat@0.57.0

## 0.56.1

### Patch Changes

- 6b76946: A seat resumed from a preservation cut backfills its channels from the chat stream sequence its prior incarnation had reached instead of replaying the whole retained window.
- a4c5ffa: A `--config` spawn now records the persona's identity name as its preservation ref instead of the config path, and a preservation prepare that later refuses aborts the manager's attempt and clears the prepare intent so the mesh stays usable for the next `down --preserve-state`.
- Updated dependencies [6b76946]
  - @cotal-ai/core@0.56.1
  - @cotal-ai/workspace@0.56.1
  - @cotal-ai/seat@0.56.1

## 0.56.0

### Patch Changes

- 0d7649d: A same-name spawn after a completed retirement takes the exact alias instead of a numbered suffix while the retired seat's presence record ages out.
- 101f4ce: Every line the supervisor writes to `.cotal/manager.<key>.log` starts with the UTC time it was written, so a reaped seat can be placed in time from the log alone (#1423, ask 3).
- 3c40736: The own-channel refusal's remedy is chosen off the three-valued mesh mode, so an open mesh is told there is nothing to grant and to read the channel bare instead of being handed a `mint --provision` command the CLI refuses there (#567).
- 00257cf: The manager schedules its `endpoint-serve` credential renewal from the credential's own window instead of a quarter-TTL tick whose phase is set at boot, pushes the renewed credential to the live serve, goal-writer and session-ledger connections with a reconnect, and treats a closed serve connection as a fault: it re-dials with the current credential, re-mints an expired one, and after a bounded retry releases its lease and exits loud instead of holding the lease deaf (#2073).
- 5cf0861: `spawn` refuses at admission a `cwd` the serving manager's host cannot resolve, naming the path, the reason and the host, so a misplaced spawn in a multi-manager space fails before anything is minted instead of at launch (#385 item 2). `cotal_spawn` documents that an unresolvable `cwd` is refused before launch.
- Updated dependencies [e506040]
- Updated dependencies [8dc7c92]
- Updated dependencies [99cad7b]
- Updated dependencies [1218786]
- Updated dependencies [ef8889d]
  - @cotal-ai/core@0.56.0
  - @cotal-ai/workspace@0.56.0
  - @cotal-ai/seat@0.56.0

## 0.55.0

### Minor Changes

- 2e13607: Let a remote participant supervisor spawn and terminally release a HOST-OWNED managed agent (#1972). A registered participant holds no ledger writer, no JetStream provisioner, and no signing seed, so `cotal spawn <actor> -d --on <instanceId>` previously failed in auth preflight and a despawn refused outright.

  `@cotal-ai/core` adds the two closed wire operations and their parsers: `manager-managed-agent-enrollment` and `manager-managed-agent-prepare-retirement`. An enrollment carries the SHA-256 digest of the agent's standing actor token and never the token, and carries no lifecycle UID at all; a prepare-retirement's `opId` must be `managedRetirementOpId(target.lifecycleUid)`.

  `@cotal-ai/auth` adds `authorizeRemoteManagedAgentEnrollment` and `authorizeRemoteManagedAgentPrepareRetirement`, which require `supervise` at the caller instance's current open manager gate with the host-issued registration proof, plus the loopback door `POST /manager-service-authority/verify-enrollment` (`VERIFY_ENROLLMENT_PATH`) that a host platform calls for the decision while it owns every write. The door derives the caller's scope from the local ledger rather than the request body. `dispatchManagerAuthorityRequest` refuses both kinds with `unimplemented`, since stock owns no such storage, and the provider gains the `enrollRemoteManagedAgent` and `prepareRemoteManagedAgentRetirement` clients.

  `@cotal-ai/manager` adds the `remoteAuthority.enrollManagedAgent` hook and takes it in `provisionUserAgent`: the participant generates the actor token, writes it at 0600 before the request, sends only the digest, adopts the HOST's chosen lifecycle UID, and launches `agent-bearer --exchange-url`. `prepareAgentRetirement` now performs the host release instead of throwing.

### Patch Changes

- 427a848: Gate the event plane on the typed spawn contract behind the caller's admin tier on a user mesh (#373): a non-admin caller asking for `events: true` is refused before anything is provisioned, an omitted bit is served unarmed with a notice in the reply, and a space whose policy requires events refuses non-admin spawns outright. The CLI's detached spawn now sends the events bit only when the operator chose it and prints the reply's notice.
- 8120e34: The manager package now exports `SPAWN_INPUT_KEYS`, the `start` op's argument vocabulary as the served contract declares it, and the launch-parity smoke reads it from there instead of carrying a hardcoded copy.
- 64ec80e: The journal-model-b gate suite pins the spawn wiring at its current shape.
- 4918b65: A clean `Manager.stop()` now waits for a renew already in flight and releases the liveness lease key at the broker's own revision instead of a cached one, so a same-root restart no longer waits out the bucket TTL when a renew was racing the stop.
- d284ee6: A manifest or spawn prompt on a connector that cannot deliver one is refused at preflight (including `up -f --dry-run`), at spawn and in the manager, the way an unsupported model variant is: connectors now declare `supportsPrompt`, and claude, opencode, codex, jcode and pi declare it; hermes keeps its launch-time throw as the second line of defence.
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
  - @cotal-ai/seat@0.55.0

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

- Updated dependencies [e6badb8]
- Updated dependencies [34beea1]
- Updated dependencies [b4317fd]
  - @cotal-ai/core@0.54.0
  - @cotal-ai/workspace@0.54.0
  - @cotal-ai/seat@0.54.0

## 0.53.0

### Minor Changes

- 104921c: Let remote user-auth managers renew registration executors and recover stopped or frozen manager registrations through host-scoped eviction and guarded reconciliation.

### Patch Changes

- d1f9703: Supervise of a registered remote user-auth space no longer composes or validates local trust under remote authority. A root hosting an unrelated static space's trust records beside the participant sign-in used to fail with a corrupt-bundle refusal; the manager now consults the store only for the supervised space's own records (account record, or a legacy bundle naming the space), refusing that combination of authorities while other tenants' records are never used. An unreadable record on a key that is read refuses loud with the store's own parse message.
- Updated dependencies [d1f9703]
- Updated dependencies [104921c]
- Updated dependencies [83617ab]
  - @cotal-ai/workspace@0.53.0
  - @cotal-ai/core@0.53.0
  - @cotal-ai/seat@0.53.0

## 0.52.1

### Patch Changes

- Updated dependencies [5784ec9]
- Updated dependencies [f17791d]
  - @cotal-ai/core@0.52.1
  - @cotal-ai/workspace@0.52.1
  - @cotal-ai/seat@0.52.1

## 0.52.0

### Minor Changes

- 5ee8eef: Let a workflow-spawned seat answer an ask or escalated checkpoint addressed to its own incarnation with its baseline credential. `run-answer` is now self-targeted, the manager checks the caller against the pending relay before writing an answer, connector turn text renders the hosted command without `--by`, and that literal command reuses the managed seat's issued caller identity. Other seats, unrelayed checkpoints, other runs, and run start or resume remain refused. Fixes #1877.
- 5b2c19f: Let hosted workflow runs resolve an existing absolute working directory on the selected manager and launch the placed seat in its canonical path.

### Patch Changes

- c44aaf8: Show a settled workflow pause's accepted answer and attribution in the run journal.
- e064fa2: The manager's reap line now says which door stopped a seat and who asked: a requested stop names the authenticated requesting principal (`at u_alice.actor's request`), a self-stop, a recursive reap (naming the parent that left) and a manager shutdown each render their own sentence, and the shutdown teardown — which previously printed no line at all — now logs one line per seat. The former combined `this manager stopped it (despawn or shutdown)` text is gone. Refs #1423
- cf5a5cb: The renewal record is per-space: `renewalRecordPath(root, space)` now writes and reads `.cotal/renewal.<spaceKey>.json`, keyed by the same injective hex the pidfiles use, and every writer and reader threads the space — the manager's renewal pass, `doctor auth --fix`'s write, `doctor auth`'s verdict reads, and `status --components`' delivery row. Before, one root-scoped `.cotal/renewal.json` served every space at a root, so with two spaces co-resident the last pass won: a refused adoption in one space was reported as accepted once the other's manager ran a clean pass, and the mirror case reddened a healthy space's doctor. A root-only `renewal.json` left by a pre-per-space build names no space and is never read as any space's verdict; `doctor auth` names it as a leftover with its cleanup, and `cotal clean all` removes it beside the per-space record. Fixes #1850.
- 09fa8d8: Importing the manager package no longer compiles its service contracts at module scope. Every CLI invocation loads the module before its verb is read (`bin/run.ts` self-registers the manager surface), and the eager Ajv compile of all 41 distinct schema roots cost ~1.8 CPU-seconds paid by `cotal --version` (#1323; an empty node process costs ~28 ms). Command pairs now compile on first access — `managerCommandDefs` materializes the full table at serve registration, where the validators are needed and a compile failure surfaces with the same error class as before — and the §13.7 cluster document derives each command's digests from the source schema through the same member-free manifest construction the profile uses, so all digests stay byte-identical and describe-only readers never compile. `MANAGER_CONTRACTS`, `MANAGER_STATUS_CONTRACT`, and every other export keep their names and types. Measured on a built tree: `cotal --version` median CPU 1.819 s -> 0.867 s; the contract module's import cost 739 ms -> ~200 ms wall (the remainder is the core/cli import graphs, unchanged). Refs #1323.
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
  - @cotal-ai/seat@0.52.0

## 0.51.0

### Minor Changes

- 64d723e: Enable the AG-UI event plane by default for connectors that publish one. Operators and peer spawns
  can opt out explicitly, while connectors without an event plane refuse unless that opt-out is set.
- ec8649b: Preserve the closed required-events registration policy and enforce it across discovery, launch,
  grant coverage, direct connector sessions, and trusted upgrades of existing manual registrations.

### Patch Changes

- 7bd1ce8: Add `cotal service` (install/status/uninstall): run the manager as a user service that survives logout and reboot. Linux installs a systemd user unit per mesh, macOS a launchd agent; other platforms fail with a message naming what is missing. The unit runs a bare `supervise` with mesh facts in a 0600 EnvironmentFile, a private COTAL_HOME (with the mesh registry entry snapshotted into it), and connectors pre-seeded synchronously by the installer. `supervise` reads COTAL_SPACE/COTAL_SERVER from the environment when the flags are absent, and pins its workspace root so a unit's WorkingDirectory owns the pidfiles.

  Every path-derived value the unit writes (WorkingDirectory, EnvironmentFile, ExecStart tokens) is escaped for systemd percent specifiers, so a mesh root containing `%` starts over its real path instead of a path systemd rewrote while install reported success. Uninstall and status require the unit's recorded mesh to be present (and, for uninstall, to match the named mesh); a unit that carries the provenance marker but no recorded mesh is refused rather than treated as the requested mesh.

- 92a8938: Run a manual registration's policy refresh where the policy is consumed. The refresh reached the
  pinned exchange from the command dispatcher, ahead of every command's own refusals, so `cotal status`
  on a pre-policy manual entry failed on a transport error and `cotal supervise` reported that error
  instead of its `--server` mismatch or missing-login sentence. Spawn, join and supervise now refresh
  after their local refusals; read-only commands never refresh. The bundle validator, the pinned fetch
  and the dial classifier move to `@cotal-ai/workspace` so the manager can share them.
- f50e20d: Restore an admitted seat checkpoint on the destination, before the preserved resume starts.

  A destination used to admit a checkpoint and then launch the seat against whatever happened to be at `launch.cwd`. The captured bundle, the two diffs and the untracked archive were written, digested and admitted, and nothing consumed them. `cotal up` now puts those bytes back, as a step of the preserved-resume path that runs after every gate has passed over every checkpoint and before a single writer generation is claimed, so a refusal costs nothing for the same reason a gate failure does.

  Each seat stages beside its own `cwd`. Every recorded digest is verified again over the files as they are now; the bundle is cloned into `<cwd>.incoming`, refused when that path already exists; the recorded base commit is verified in the clone and checked out detached; the index diff is applied with `--index` and the worktree diff without it, both `--binary --allow-empty`; the untracked archive is extracted. Every seat stages before any seat is promoted, and promotion moves an existing `cwd` aside to `<cwd>.superseded.<timestamp>` before renaming the staging directory into place. Those two renames are the only steps that touch the path the seat will use, so a failure anywhere leaves every seat's live `cwd` as it was, promotes nothing and claims no generation. `git` and `tar` run as child processes with argument arrays, never a shell string.

  The superseded name is claimed before anything moves, by exclusive directory create, with a numeric suffix when the name is taken. The timestamp has one-second resolution, so two promotions of the same seat within one second would otherwise compute the same path, and the second rename would either replace the tree the first one saved or fail on it. A name this step could not create is a name it does not use.

  A leftover `<cwd>.incoming` refuses by name and is never removed automatically: a staging directory from a failed run is the only record of what failed, so an operator inspects it and removes it by hand. A pre-existing `cwd` is renamed rather than deleted, so a wrong checkpoint costs a rename instead of a tree.

  The promoted tree is verified once more. A checkpoint now records the seat's `git status --porcelain` as the cut read it, under the same selection rule the untracked set was produced under, and the restore re-reads it in the promoted tree and refuses a difference. Both applies can return 0 and still leave an index the source did not have, and this is the only check that sees it.

  The session files travel the same way. The manager's resume entry carries the connector's `sessionStatePath` when the seat has one, `cotal down --preserve-state` takes `--session-store <path>` (repeatable, applied to every continuation-capable retained seat, refused when the path does not exist or is not a directory), and each captured session file records where it lands as an anchor plus a relative path rather than the source host's absolute spelling. The restore places them before the seat launches, so a connector that declares exact continuation is sealed and resumed as `exact` rather than capped. A pointer whose recorded `sessionId` is not the one the retained inventory reopens is refused before anything is cloned, and a session file already present at its destination is judged by content: equal bytes are already restored, different bytes are refused with both digests rather than clobbered.

  `up --restore <dir>` reaches the same admission and the same restore, after the store is restored and validated and before commit intent is journaled. It previously handed a retained inventory to the manager with no gate run, no generation claimed and no restore.

  The incarnation check runs before the restore does. The recorded `lifecycleUid` is reconciled against the inventory the resume is about to hand the manager as a gate over the staged set, so a checkpoint describing a different incarnation refuses with both uids while every live working tree is still in place and no generation has been claimed. That comparison previously ran after admission returned, which is after a tree had been moved aside, another promoted over it and a generation claimed under the checkpoint's uid.

  A restore never moves or replaces the destination's own control directory. A seat whose `cwd` holds a `.cotal/`, the layout an operator gets from running `up` and `spawn` in one directory, is refused before staging: a checkpoint excludes the control directory by design, so promoting a tree that cannot contain it would carry the destination's live trust material and maintenance state away under the superseded tree, and the restore would report success.

  A continuity class of `exact` or `fork` now requires the pointer and at least one store file. A pointer alone names a session whose transcript the artifact does not hold, and it is capped like a cut carrying neither.

- c18c055: A manager whose boot inventory has no available connector no longer takes unpinned `spawn` or `launch` on the class `one` rail. Those commands stay on scatter and on this instance's `inst` rail, so a sibling that can launch them can win the queue, and a caller that pins this instance still gets a named harness refusal. `describe` still lists the commands. Manager `status` reports `classSpawn` for that skip (cluster revision 15). A partial inventory keeps the class rail; a harness refusal there names `--on`, because the standing serve credential cannot read sibling inventories.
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
  - @cotal-ai/seat@0.51.0

## 0.50.1

### Patch Changes

- Updated dependencies [c499a85]
  - @cotal-ai/core@0.50.1
  - @cotal-ai/workspace@0.50.1
  - @cotal-ai/seat@0.50.1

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

- 58f0e2d: Strip every COTAL\_ key from the environment the #1649 acceptance harnesses hand their children

  Both acceptance harnesses spread the ambient environment into a child process. Whatever runs
  them may be a managed agent session, so that spread can hand the child a live credential and a
  live broker URL. `smoke:suite-ambient-env` reported both files and was red on main.

  The e2e harness did strip, but from a hand-enumerated list of four keys, which only covers the
  names someone thought of at the time. It now drops them by prefix, and still sets the two keys
  it needs afterwards. The other harness had no strip at all and now drops them at module scope,
  because a scrub inside the function that performs the spread is a promise about execution order
  rather than a fact about what the child can inherit.

- 83ab007: Refuse a reap that could not read its custody record, instead of reporting it as a reaped seat.

  `absent` says the record was unreadable, which is a fact about addressability rather than liveness. A custodian that dies after spawning its child and before writing the record leaves a live seat and no record, and so does a stale reference. Both of the manager's rendering sites turned that into "already forgotten" and carried on, so a successor could free an alias while the seat was still running. The refusal now lives in `requireRuntimeReap`, so `absent` cannot reach a caller at all.

- 254f5da: Submit seat input on the call that sends it. `input` wrote the text and its carriage return as one pty write, so a TUI harness read the return as the last character of the text rather than as the submit key: the text waited in the composer and the next call's return submitted the previous call's text. The return is now written on its own, and the text is delivered as a bracketed paste (`ESC[200~ … ESC[201~`) in slices under the pty's 4096-byte input buffer. The paste markers matter on their own: a TUI classifies a fast burst of input as a paste and consumes the newline that trails it, so a text long enough to need more than one write stayed one call behind even with the return written alone. Measured on a real seat, texts of 120 and 700 bytes were submitted on their own call while 2500 and 3100 bytes were not; with the paste framing, 120, 2600 and 5912 bytes each submit on the call that sends them. The markers are framing rather than content, so the reported byte count still covers only the text and its return.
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
- Updated dependencies [e72dd07]
  - @cotal-ai/workspace@0.50.0
  - @cotal-ai/core@0.50.0
  - @cotal-ai/seat@0.50.0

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

- 9a334ae: Honor connector-declared startup confirmation prompts in PTY seats by matching normalized terminal output, pressing Enter only when the prompt appears, and failing with a named bounded error when it does not.
- 9ff5c22: Make the first manager identity on a fresh root an exclusive create. Of N concurrent starts, exactly one process mints the instance file and the others adopt that identity or refuse with a named error, so they cannot take two leases.
- 0a3e58a: `MAX_AGENTS` is declared once, exported from `resume.ts`, and imported by `manager.ts`. The two private copies (spawn/resume capacity checks and the resume inventory schema's array cap) could drift apart silently: raising the ceiling in `manager.ts` left resume inventories refused above 50 with a zod length error that never mentioned capacity. A derived smoke walks the production manager source tree and proves there is exactly one definition and that both consumers acquire it.
- 062881a: Wire `--max-sessions` from the CLI into the manager's live-session ceiling.

  `ManagerOptions.maxSessions` was documented as deployment-configurable, but nothing in the CLI
  could set it, so every live manager sat at 64. `cotal supervise --max-sessions` and
  `cotal up --max-sessions` now parse a positive integer, pass it into the manager, and record it on
  the mesh so a same-root repair, resume, or `spawn -f` that restarts the manager does not silently
  drop a raised ceiling. A refresh of an already-running manager refuses a different `--max-sessions`
  rather than recording an unapplied setting. A capacity refusal names `--max-sessions`. Default
  remains 64. Size for agents × panes: the browser console opens one session per pane.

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

- 1636927: Resume long manager re-registrations with fresh scoped authority and durable same-operation eviction progress, and document safe gate recovery and the last-resort JetStream store replacement procedure.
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
- Updated dependencies [5b2281c]
- Updated dependencies [3ad688e]
- Updated dependencies [dd6fea0]
- Updated dependencies [6fb1d64]
- Updated dependencies [b00f3c1]
- Updated dependencies [13f29e1]
  - @cotal-ai/core@0.49.0
  - @cotal-ai/workspace@0.49.0
  - @cotal-ai/seat@0.49.0

## 0.48.2

### Patch Changes

- @cotal-ai/core@0.48.2
- @cotal-ai/workspace@0.48.2
- @cotal-ai/seat@0.48.2

## 0.48.1

### Patch Changes

- 9c101cc: Report failed static lifecycle reconciliation, retry the same durable terminal with a bounded schedule, and drain accepted reconciliation work during shutdown.
  - @cotal-ai/core@0.48.1
  - @cotal-ai/workspace@0.48.1
  - @cotal-ai/seat@0.48.1

## 0.48.0

### Minor Changes

- b6c843f: Restrict workflow driver credentials to their own journal and record writes. Move effects and leader reads onto a separate trusted host connection, with journal ownership checks, cancellation cleanup checks, and host-held wait acknowledgements. Hosted and local runs use this split; authenticated local runs now require a recorded space signer rather than a single credentials file.

  Custom run hosts must accept the separate mediator connection. Seat-adopting effect hosts must implement `restoreMigratedSeats` so migration reads stay on the host.

  Preserve settled parent history when a version-1 fork resumes through the host, without granting the child access to parent checkpoint tokens.

### Patch Changes

- Updated dependencies [b6c843f]
  - @cotal-ai/core@0.48.0
  - @cotal-ai/workspace@0.48.0
  - @cotal-ai/seat@0.48.0

## 0.47.1

### Patch Changes

- Updated dependencies [d633e2d]
  - @cotal-ai/seat@0.47.1
  - @cotal-ai/core@0.47.1
  - @cotal-ai/workspace@0.47.1

## 0.47.0

### Minor Changes

- e6d3c96: Split Linux PTY ownership out of the manager worker: a one-shot launcher starts one detached custodian process per seat, and `Runtime.adopt` returns a live proxy over a permissioned Unix socket. Off Linux, pty spawn stays in-process and `adopt` throws a named custody-transport error.

### Patch Changes

- cf294e7: Settle pending wait-exit after a real child exit, drop the redundant handle catch, keep launch-failed when backlog throws on a closed attach stream, bound manager control-rail disconnects after a broker exit, refresh the bundled custody docs, and grade ci-ok as the sole always-running aggregate plus both pack polarities.
- 8ec22cb: `cotal supervise` on a registered remote mesh now dials the broker URL the registry actually
  holds. A remote broker is commonly published over a `wss://` edge, and the manager-authority
  registration the supervisor runs first handed that URL to the raw node transport, which refuses a
  websocket URL outright, so supervision stopped before a manager was ever constructed. That
  registration and every other control dial this audit found can be handed a registry server URL now
  select the transport from the scheme, including the planes `cotal run --local` opens, which failed
  on such a mesh for the same reason. The registration also carries the record's TLS requirement
  instead of assuming a plaintext broker, so a participant no longer downgrades its prepare
  credential exchange on a mesh the registry describes as TLS-required. On the same path, the cluster
  artifacts the registration reads back are now looked up by the key form the content-addressed store
  uses, which a remote registration reached with a prefixed digest reference and could not resolve.
- Updated dependencies [e6d3c96]
- Updated dependencies [30cf300]
- Updated dependencies [f43d842]
- Updated dependencies [4ea4257]
- Updated dependencies [cf294e7]
  - @cotal-ai/seat@0.47.0
  - @cotal-ai/core@0.47.0
  - @cotal-ai/workspace@0.47.0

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
- e986173: Make manager `inspect` distinguish a stranded static slot from an unknown name through structured durable-state details, and make `attach` stop reconnecting when those details show the seat is gone.

### Patch Changes

- Updated dependencies [9d745af]
- Updated dependencies [18a0024]
  - @cotal-ai/core@0.46.0
  - @cotal-ai/workspace@0.46.0

## 0.45.0

### Minor Changes

- 38d7bb7: Record a durable cleanup-complete marker on a terminalizing static managed slot before the final CAS to `retired`. A `terminalizing` row was previously consistent with three worlds (cleanup not started, cleanup in flight, or cleanup completed with the process dead before the CAS) that the state could not tell apart, so a resumed terminal always re-ran `cleanup()` as the only total option and the row could never assert cleanup was already done. `runStaticTerminal` now runs the footprint cleanup through one at-most-once helper that writes `cleanupComplete: true` on the `terminalizing` slot before the `retired` CAS; a resumed terminal reads it and skips a completed cleanup. The marker distinguishes the cleanup-completed world from the not-known-complete worlds (which keep the same remedy: re-run the idempotent cleanup) and adds no unrecoverable intermediate state.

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

### Minor Changes

- 890d08a: Complete a committed registration spec after a lost ack instead of freezing a new coordinate. Boot self-heal and `cotal reconcile-gate` now finish that same freeze when the spec advanced, and abort-reopen only on a definite no-commit.
- e5412a1: Add per-agent `cwd` to mesh manifests. Relative paths resolve on the manager host against its workspace, matching the imperative spawn option. The directory survives launch-spec validation and contributes to stale-entry detection without changing hashes for manifests that omit it.

  This implements the working-directory part of #963. Manifest session continuity remains separate work.

- 7ff0c21: Hold the endpoint governance slot through Phase-4 reopen so a concurrent deregister cannot delete the spec a registration is still completing. `deregisterServiceInstance` now requires an observe-only read of this instance's issuance-gate generation: matching the held slot is `registration-in-flight`; a slot behind that generation is a leftover after reopen and does not block.

### Patch Changes

- 42b1fce: A late `turn-yield` after the deadline deny has committed is told the turn ended `failed`, never `not-found`.

  The deny itself held: first-terminal-wins still refused a success over it. What failed was the diagnostic. `commitTurnDeadline` deletes the pending entry (its idempotency latch) _before_ the terminal CAS, then remembers the settled answer only after. A yield in that window, or after a concurrent sweep dropped `turnAcceptances.settled`, heard `no pending turn` — which a seat reads as an addressing fault, not "the run moved on". The durable terminal is the answer the run already has; the yield now reads it when the in-memory settled field is missing, and the sweep no longer wipes an unsettled acceptance the moment pending is empty.

- 5038519: A leftover turn acceptance whose deadline commit never remembered is aged off `leftoverSince` (when the pending latch dropped), not off the original deadline.

  Aging off `deadlineAt` would prune a long-outage leftover on the first sweep tick and take the GoalRef a late yield still needs. `commitTurnDeadline` stamps that clock when it deletes pending.

- 42635d2: Re-anchor the late-yield mutation `find` on the durable-read code block, not the neighbouring comment.

  `smoke:mutation-fixtures` refuses a `find` that spans prose. The #1265 guard used three comment lines to make the window unique; a comment-only tidy would have disarmed it silently. The durable `readGoalResult` block is unique on its own.

- Updated dependencies [890d08a]
- Updated dependencies [e5412a1]
- Updated dependencies [7ff0c21]
  - @cotal-ai/core@0.43.0
  - @cotal-ai/workspace@0.43.0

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

- e7687e7: fix(manager): schedule credential renewal so a tick lands inside `[renewAt, exp)` for any TTL

  The manager scheduled `renewDaemonCreds` every `STANDING_RENEWABLE_TTL_SEC / 2`, so on a 24h
  credential the ticks landed at 12h (`healthy`, no-op) and 24h (`expired`, session already
  refused). `inspectCredHealth` enters `near-expiry` at 75% of iat-to-exp lifetime, so the renewal
  window is only TTL/4 wide, and an interval of TTL/2 can miss it entirely for any TTL. The
  manager's own daemon credential died on that ~24h cadence, as reported at 0.37.0.

  The interval is now `credRenewIntervalMs(ttlSeconds) = max(1ms, TTL/4·1000)`, derived from the
  caller's TTL. Ticks TTL/4 apart guarantee at least one lands in every `[renewAt, exp)` window
  regardless of TTL, so both the 24h `STANDING_RENEWABLE_TTL_SEC` and the 30-day
  `ROTATION_RENEWED_TTL_SEC` are covered without a hardcoded number. The renewal pass is unchanged
  and idempotent, so a tick that fires before the window costs one health check per owner. Both
  scheduling sites (initial start and preservation abort) are updated together.

  Covered by `smoke:manager-renewal-boundary`, a real-broker cell that drives the compressed-ratio
  (TTL=20s) boundary and asserts the schedule reissues inside the window, with an in-probe mutant
  that reverts to TTL/2 to prove the cell reddens when the fix is reverted.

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

- e5e68ed: Add a mesh-side persona catalog read (`cotal_personas` / manager `list-personas` + `show-persona`) so a spawn-capable agent can enumerate names and show a card it owns without shelling out.
- 00ac9d9: manager: refuse a manager-role spawn of a persona without the spawn capability. A persona defined over the wire (`cotal_persona`) carries no `capabilities:` line (the write path is content-only by design), and `cotal_spawn` takes a free-form `role`, so a wire-defined persona could be spawned with `role: "manager"` and join presenting as a manager whose credential cannot reach the control plane, silently, until the seat first tried to seat a worker (issue #966). The manager now refuses that spawn at accept, before any provisioning, naming the remediation for both authors: an operator adds `capabilities: [spawn]` to the persona file; a peer-defined persona cannot declare capabilities and must ask an operator. The guard keys on the effective role (a spawn-time role override wins over the file's, mirroring existing precedence) and leaves every non-manager spawn untouched. `cotal_spawn`'s `role` argument documents the requirement. Capabilities remain non-declarable over the wire: the closed `define-persona` input schema is unchanged and still guarded by `smoke:persona-input-closed`.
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

- 9b6073f: Scope the static terminal's verified broker eviction to the credential ledger's holder principals. A lifecycle that never minted a credential retires without demanding an oracle for a principal that was never issued, while a non-empty holder set still fail-closes until every named principal is verified gone.
- 7e45495: Make every shipped endpoint consumer explicitly surface or ignore recoverable warnings so retry and renewal failures no longer disappear silently.
- e703873: Report connector harness availability at manager boot and expose resolved binary paths in status.
- e6c6947: Prevent two broker owners during manager succession. Normal shutdown now requires authoritative seat exit proof before releasing manager authority, and crash recovery verify-evicts an orphaned static seat's broker principal before retiring its lifecycle and freeing the alias.
- 3cc980d: Resume an interrupted frozen endpoint-gate repair without repeating holder evictions that were
  already verified. Progress is durably bound to the registration operation, frozen-gate revision,
  and sorted holder set, while every retry still rechecks freeze-holder liveness. A mismatch restarts
  from zero, each completion is persisted before the next verification, and the gate reopens only
  after every current holder verifies. The endpoint executor can write only its exact repair key, and
  post-reopen cleanup failure cannot authorize a later freeze.
- 0d45f44: Reached manager-surface smokes read count, revision, and names from the shipped cluster document. The resolve-rtt probe asserts injected-wait occupancy, not wall-clock versus count times RTT.
- d94b617: Keep synchronous spawn callers waiting through the connector-selected readiness budget instead of timing out early on slow healthy launches.
- 17046ac: Spawn failures return the lifecycle facts the manager already had (blocked op, head state, opId, remedy) instead of a connector timeout or opaque string.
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

- 7c5995b: Key per-tenant material per space instead of per root. The five root-scoped kinds (the `$SYS` cred pair, `membership.json`, `membership-rw.creds`, `delivery.creds`) and every per-agent standing secret now live under `space.<hex>/` segments, migrated on first touch through one choke point that refuses — loudly, with an honest remedy — on any root it cannot show to hold a single tenant. `space rm`'s step-7 reaps land with their step-1 preconditions ahead of the verb itself. Also: the delivery daemon's `$SYS` repair advice now asks the guard instead of printing commands that refuse on the roots that need them, expired user bearers stop being re-presented on reconnect (with the retry bounded), and `agentSecretKeyForFile` takes the caller's space and checks the recorded path against it, so a stored path can no longer address another tenant's material.
- Updated dependencies [7c5995b]
  - @cotal-ai/core@0.36.0
  - @cotal-ai/workspace@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [4919a53]
  - @cotal-ai/workspace@0.35.0
  - @cotal-ai/core@0.35.0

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

### Patch Changes

- 53b70cc: Install the NATS packages loaded directly by the published manager runtime.
- Updated dependencies [22c3182]
  - @cotal-ai/core@0.34.0
  - @cotal-ai/workspace@0.34.0

## 0.33.9

### Patch Changes

- @cotal-ai/core@0.33.9
- @cotal-ai/workspace@0.33.9

## 0.33.8

### Patch Changes

- 4ca18bb: Serialize managed-static credential renewal with lifecycle terminalization so an accepted renewal is drained before revocation and cleanup, while renewals arriving after the terminal latch are refused.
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

- 1858932: The manager no longer ends its own process over its liveness lease. A renew that fails is re-read; a key still its own is adopted, a gone key is re-acquired, a key held by another process is reported and served through, and a broker that cannot be asked is retried for as long as it takes. Each change of state is one line in `manager.log`. The fail-close that took a manager and every pty seat it held down one tick past the lease TTL is removed, together with the detach-on-lease-loss path it needed. The endpoint also drops its manager-lease KV handle when it rebuilds a closed connection; before, every renew after a reconnect ran on the dead handle and timed out for good.
- Updated dependencies [1858932]
  - @cotal-ai/core@0.33.4
  - @cotal-ai/workspace@0.33.4

## 0.33.3

### Patch Changes

- @cotal-ai/core@0.33.3
- @cotal-ai/workspace@0.33.3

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

- Updated dependencies [ffdde4d]
  - @cotal-ai/core@0.33.2
  - @cotal-ai/workspace@0.33.2

## 0.33.1

### Patch Changes

- @cotal-ai/core@0.33.1
- @cotal-ai/workspace@0.33.1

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

### Patch Changes

- Updated dependencies [ba74c84]
  - @cotal-ai/core@0.33.0
  - @cotal-ai/workspace@0.33.0

## 0.32.0

### Patch Changes

- @cotal-ai/core@0.32.0
- @cotal-ai/workspace@0.32.0

## 0.31.0

### Minor Changes

- 4ef59c3: A spawned seat now receives a constructed environment (PATH/HOME/locale, the machine-wide COTAL\_\* knobs, connector-declared provider keys) instead of the manager's ambient environment. Host-session markers such as CLAUDE_CODE_CHILD_SESSION no longer leak into seats and silently disable transcript saving. The Claude connector declares CLAUDE_CODE_OAUTH_TOKEN (and the rest of claude's documented credential set) so a container seat still authenticates; spawn.env remains the explicit opt-in for extra names, including a host marker a persona has chosen to receive.

### Patch Changes

- Updated dependencies [4ef59c3]
  - @cotal-ai/core@0.31.0
  - @cotal-ai/workspace@0.31.0

## 0.30.2

### Patch Changes

- 2395efd: A manager that died mid-registration left the issuance gate frozen, and the successor refused to
  register until an operator ran `cotal reconcile-gate`. Boot now completes that same dead
  registration itself when the freeze-holder is affirmatively gone under a complete CONNZ sweep
  (`gone` and `sweepComplete=true`), then continues the normal takeover. Live, unknown,
  unestablishable, and wrong-op-kind still refuse; there is no TTL.
  - @cotal-ai/core@0.30.2
  - @cotal-ai/workspace@0.30.2

## 0.30.1

### Patch Changes

- Updated dependencies [aea08f9]
  - @cotal-ai/core@0.30.1
  - @cotal-ai/workspace@0.30.1

## 0.30.0

### Minor Changes

- 97dea94: A manager that lost its liveness lease hard-stopped every agent it managed and
  deprovisioned each one's credential, durables and broker footprint. Stopping
  serving is the right conclusion on that path; destroying the seats is a separate
  act, and a broker timeout is not a finding about whether an agent should die.
  From the active state the path now detaches: children are left alone, each is
  marked retained so no deprovision call site can select it, and the seats are
  named on the operator channel.

  Two boundaries are unchanged and pinned by cells. Ordinary shutdown (`cotal
down`, Ctrl-C) stays destructive — an operator who asked for a shutdown gets
  one. A maintenance cut that has committed and not finalized still stops its
  children, because that inventory is owed a replay and a successor replaying it
  over live children would spawn a second copy of every seat.

  This does not make a child outlive the manager — a pty child dies with the
  process that spawned it — it removes the manager's deliberate kill and revoke.

- ef01887: Add closed, host-issued remote manager-service authority for registered user-auth participants. It requires the dedicated `supervise` scope, restricts manager registration and credentials to one owner and opaque instance, and uses a lifecycle-bound prepare, activate, and renew flow with fail-closed renewal and same-owner descendant provisioning.

### Patch Changes

- cc1f2e2: `cotal attach` now coalesces rapid wheel input and PTY redraw bursts, waits for local stdout drain
  before returning session credit, and automatically repaints the canonical terminal snapshot after an
  explicit backpressure drop. Session teardown also lets the distinct terminal reason drain before the
  unsequenced close control can overtake it. The bounded 64-frame rail window is unchanged.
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

- 0def128: Report the host-authority requirement when a registered user-auth participant tries to supervise a remote mesh, and derive the registered broker address without accepting a mismatched override.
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

### Patch Changes

- e377c7b: The manager's session signing key now renews itself instead of expiring after a day. It was minted
  once at startup with a flat 24-hour window and the same frozen anchor was returned for the life of
  the process, so any manager with more than a day of uptime lost its session plane permanently: every
  attach failed closed with "outside its validity window", and the only recovery was restarting the
  manager, which kills every live session. Failing closed on an expired key is correct and is
  unchanged; never renewing the key was the defect. The key now rotates once a third of its window has
  elapsed, the previous key stays verifiable for a ten-minute overlap so an artifact signed just
  before a swap is not orphaned, renewal is driven both by a timer and opportunistically before
  signing so a stalled timer alone cannot reintroduce the outage, and the newest key is never dropped.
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

- 08a9cb8: Overlap manager control registration with startup static lifecycle reconciliation, while fencing each reconciling alias from reuse.
- Updated dependencies [900f630]
  - @cotal-ai/workspace@0.27.0
  - @cotal-ai/core@0.27.0

## 0.26.0

### Patch Changes

- 3866fdc: Let already-running managed Pi seats adopt crash recovery after an extension reload. Seats launched before the session-state environment variable existed derive the same lifecycle-keyed state path from their manager-owned persona file and lifecycle UID, then record the active Pi session atomically. Fresh managed seats also receive a Pi-native exact session ID before their first turn, so an idle seat is recoverable.
- f339690: Document capability handles as a distinct cost of default environment inheritance, and make two env-boundary suites real gates.

  The configuration guide told operators that `spawn.env` protects secrets living only in the environment, and reassured them that a shell reads `~/.ssh` either way. That understates what inheritance forwards. `SSH_AUTH_SOCK` names a live `ssh-agent` rather than holding a secret, so an inheriting child can ask that agent to sign for any key it holds, and it keeps that power when no private-key file exists on disk at all. The guide now names capability handles as their own class, states the `ssh-agent` case, and records that model-catalog discovery in the `codex` and `opencode` connectors runs the harness with the operator environment and does not consult `spawn.env`.

  The environment-boundary suite asserted that an unenumerated `COTAL_*` sentinel was absent from a spawned child, but never set it in the parent, so the assertion could not fail. The sentinel is now injected, which makes the cell prove the reset is driven by the prefix rather than by the enumerated per-session list. `smoke:hermes-launch-env` and `smoke:env-isolate` are both added to the sharded CI suite list; the hermes suite carries the connector's inherit, reset and both-containment-mode coverage and was previously reachable only through a package-local command.

- Updated dependencies [aa1fe5f]
  - @cotal-ai/workspace@0.26.0
  - @cotal-ai/core@0.26.0

## 0.25.0

### Minor Changes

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
- 8e38835: Carry the manager's readiness guidance on an `uncertain` goal terminal. The manager built a
  diagnosis naming the agent and telling the operator to inspect rather than re-issue, then dropped
  it: the terminal committed core's generic "the success signal did not arrive within the readiness
  deadline", which reads as a plain failure and teaches a re-issue, and a re-issue after a launch
  that actually succeeded mints a duplicate agent. `settleGoalUncertain` now accepts an optional
  `reason` the committer supplies, and the manager passes the detail it already constructed; core's
  line remains the fallback for a committer that supplies none.

### Patch Changes

- 3f1ee2f: `cotal ps --wide` / `--json`: surface the per-seat facts the manager already records. The agent row now carries the model pin (and variant), `cwd`, `pid`, spawner, and the owning manager's instance id and host, all optional so an unrecorded fact (no model pinned; a runtime that owns no real process) serializes absent, never fabricated. Bare `ps` output is unchanged; `--wide` prints one dim facts line under each seat; `--json` prints the manager's row verbatim, one object per line, with instance headers on stderr. No new collection path: every field was already held in the manager's spawn-time record.
- b33ba93: A managed agent's retirement is now requested as the manager's SERVE identity, so it is authorized instead of being refused. The auth rail authorizes a `retireLifecycle` request by comparing the caller's `<owner>.<actor>` against the principal bound into the manager's serve issuance gate, and that gate is opened with the serve identity the manager registers with. The request was built from the manager's endpoint identity instead: a second, equally real identity of the same manager, and one the gate can never name. The comparison was therefore unsatisfiable on every user-auth mesh, so every despawn stopped the agent and then had its retirement refused as a full no-op, leaving the name held and the lifecycle un-retired. Both halves of the caller triple now come from the gate's own sources, the owner included, so a manager running under a user-shaped identity cannot re-open the mismatch in the owner half.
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

### Patch Changes

- Updated dependencies [57d3a57]
  - @cotal-ai/workspace@0.22.0
  - @cotal-ai/core@0.22.0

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

- Updated dependencies [4cf5f72]
- Updated dependencies [219d33c]
- Updated dependencies [9c2412c]
  - @cotal-ai/core@0.21.0
  - @cotal-ai/workspace@0.21.0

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

- Updated dependencies [2752fe7]
  - @cotal-ai/core@0.20.1
  - @cotal-ai/workspace@0.20.1

## 0.20.0

### Patch Changes

- @cotal-ai/core@0.20.0
- @cotal-ai/workspace@0.20.0

## 0.19.0

### Patch Changes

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

- b519e73: Add the Herdr integration: a new `@cotal-ai/herdr` extension with a self-registering `herdr` Runtime provider that spawns managed agents into panes of a dedicated named Herdr session (`cotal-<space>`), where the Herdr server owns them — so they survive the manager's terminal going away. Requires herdr >= 0.8.0, enforced by a version check rather than a bare binary probe, so an older herdr reports the runtime as unavailable instead of advertising it and then failing every spawn.

  Each agent gets its own workspace and name-labeled tab by default (`COTAL_HERDR_LAYOUT=split` folds them into one shared tab). A spawn is `workspace create` + `pane run "exec …"`, then a bounded wait on the real process table — `pane run` types into a shell, so a delivered keystroke is not proof that anything started. The `exec` is load-bearing: without it the pane's shell outlives the agent and no exit could be proven. Lifecycle is keyed by Herdr's stable `terminal_id` with the public pane id re-resolved per operation off the session-wide pane inventory; creds ride an owner-only launcher script, never herdr's command line or its native `--env` (which lands in pane scrollback); every CLI call is scoped with `--session`.

  Spawned agents do not appear in Herdr's Agents sidebar: 0.8.0 reserves that registry for recognized agent kinds attached to an existing pane, so an arbitrary launcher is never one. They are identified by tab label and a `cotal` metadata token on the pane.

  The CLI lists `herdr` among the official runtimes (`cotal runtimes`, `cotal ext add @cotal-ai/herdr`), and CI now installs herdr so the extension's smoke suite actually gates rather than silently skipping.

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

### Minor Changes

- 019afc3: The manager control surface gains three capabilities on the v0.4 endpoint rails: spawn as an action, multi-manager instance addressing, and attach as a mesh session.

  Spawn and launch are now actions (SPEC 13.6). Asking the manager for an agent no longer blocks the caller while the process comes up: the manager accepts a spawn goal and returns the allocated identity at once (`{name, owner, actor, uid, goalId, fingerprint, executor{lifecycleUid, epoch}}`), then progress events follow the launch to a terminal outcome. Presence within the readiness window settles the goal `succeeded`, an early exit `failed`, and the window elapsing with neither is `uncertain` (a bounded, durable outcome a later `ps` settles against the live roster, never a silent hang). A persona-derived name collision auto-numbers; a hard-pinned `--name` colliding with a live agent refuses at accept, before anything is minted. The `--detach` CLI spawn, the manifest `-f` launch, and the connector's `cotal_spawn` submit and follow to the terminal, so their behavior is unchanged. The goal terminal is fenced to the executing manager's own gate epoch (the terminal lands on an epoch-scoped result subject), so a superseded incarnation's terminal is invisible to current readers; a durable reconcile index lets a restarted manager settle any goal a predecessor accepted but never terminalized. The goal-fact writer is a dedicated, family-staged, renewed credential disjoint from the serve credential.

  One space can now run more than one manager. Each manager persists a stable logical instance id across restarts and advances its process epoch when it comes back, so peers address a specific manager regardless of which process currently serves it; a restart re-registers the same instance and evicts its predecessor's serve family through a scoped, one-registration eviction credential. `cotal spawn --on <instance>` pins one instance by its exact id, an untargeted spawn rides class anycast (the acceptance records which instance took it), and `cotal ps` / `status` become a class scatter that merges every registered instance's rows with per-instance attribution and labels a non-answering instance unreachable, never omitting it. The manager lease is demoted from a per-space singleton to per-instance liveness (loss stops only that instance's serving, never the space), reconcile touches only rows the instance owns, and the retirement rail authorizes on the registration gate rather than a name-derived holder, so a deposed predecessor cannot retire a target.

  `cotal attach` no longer returns a `127.0.0.1` websocket URL. It creates a one-use, holder-bound session over the mesh: the reply carries a signed session grant (no URL, never logged), redeemed once, after which terminal bytes stream on session subjects scoped to the two parties, with backpressure surfaced as an explicit drop notice. A late attach still repaints the full screen from a replayed terminal snapshot, and close, expiry, target despawn, and manager restart are distinct, surfaced end states. The browser console is now a real mesh session client over a served bundle (the broker gains a localhost-default websocket listener), holding only a per-session, rails-only credential that expires with the session. The manager's session writer is a scoped, family-staged, renewed credential over a dedicated sessions store.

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

- 463d597: Derive the right to settle a goal from winning its claim, instead of tracking it with a flag.

  `serveSpawnGoal` used one boolean, `terminalEntered`, to answer two different questions: has this
  goal already been settled, and may this attempt settle it. The second is an authority question and
  the flag defaults to the permissive value, so every way of leaving the accept path was opted **into**
  committing a terminal unless someone remembered to claim it by hand. That is how a duplicate-goal
  loser came to commit `failed` on the winner's goal (#357), and the fix for it had to add two more
  hand-placed claims, which is the same shape again.

  An attempt now earns `ownsGoal` by winning the create-only `bindGoal` CAS, and the single commit path
  refuses anything else. Both loser branches drop their hand-placed claims: a losing attempt cannot
  commit down any unwind path, including ones added later that never considered this.

  `terminalEntered` keeps its own job, which is stopping a second settle behind a despawn that owns the
  outcome.

  This also closes a coverage gap rather than arguing it away. The sibling-instance branch (a foreign
  manager already recorded the goal) previously needed its own guard, and mutation-testing that guard
  killed no check because the duplicate-goal test races a single manager. There is now one enforced
  check covering both branches, and removing it reddens that test: 33 passed / 2 failed, the same two
  cells, as predicted before running.

  The sibling route is also driven directly now, by a new suite `smoke:goal-sibling-race`: two managers
  in one space, one request frame delivered to both, with A's goal deliberately left in flight so a
  stolen terminal has something to destroy. Removing the fence makes B commit `failed` on A's goal,
  and the recorded committer is B's instance id while the message names A's, which is what makes the
  attribution unambiguous.

- 9093440: A duplicate-goal loser no longer steals the winner's terminal.

  When two same-goalId attempts race, the loser of the create-only `bindGoal` CAS serves the winner's
  acceptance and unwinds. That unwind reached the post-accept fallback with `terminalEntered` still
  false, so the loser committed a `failed` terminal carrying its own abort message as the outcome.

  The loser fails in one CAS round trip while the winner is still minting credentials, spawning a
  process and waiting for readiness, so the loser's failure normally lands first. First-terminal-fact
  wins, so it becomes durable and the winner's real `succeeded` loses the CAS. The caller reads a
  failed goal for an agent that started fine. Two side effects rode along: the loser cleared the
  reconcile index entry that would otherwise let a successor settle the goal honestly, and dropped the
  winner's cancel path.

  The losing attempt now claims the terminal without committing one, the same thing
  `onTerminalDeferred` does for a despawn that owns the outcome. It provisioned nothing, so it settles
  nothing.

  Reproduced before the fix, on a real broker with a real manager and a real agent process, by
  capturing a spawn request off the wire and replaying the identical frame. The committed terminal was
  `failed` with the loser's abort text. Covered by a new `M8` case in `smoke:manager-spawn-action`,
  which carries a positive control asserting the duplicate actually reached the wire, since a replay
  that silently never fires would make the whole case vacuously green.

  The same claim is applied to the sibling-instance branch (a foreign instance already recorded the
  goal index). That line is reasoned by symmetry and is **not** covered: mutation-testing it kills no
  check, because the new case races one incarnation. A multi-instance race test would be needed to
  prove it.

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

- c88ef4c: `cotal spawn -f` now deploys to a remote manager: when the mesh's serving manager lives in another checkout or on another host, the resolved launch spec rides the `launch` control op inline — the manager validates it with the same untrusted-input contract as the file path and persists it under its own `.cotal/run/` (stale-restart and retained resume read one source either way). The ledger stays with the deploying checkout, so `down -f` works from there too. Also fixes a pre-existing re-apply edge: the transient persona file is now written atomic-replace instead of exclusive-create, so re-launching an agent after a partial deploy failure no longer dies on EEXIST.
- Updated dependencies [a4c082a]
  - @cotal-ai/workspace@0.14.9
  - @cotal-ai/core@0.14.9

## 0.14.8

### Patch Changes

- 84f6200: Per-agent `prompt:` in the mesh manifest — a kickoff message auto-submitted once the session is up, the declarative form of `cotal spawn --prompt`. Submitted on first boot and on stale-restart (hash-covered, so changing it marks a running agent stale); a reclaim of a still-live session does not re-submit. Imperative `--prompt` alongside a manifest launch is still rejected (one source). `topology view` marks agents that carry one.
- Updated dependencies [84f6200]
  - @cotal-ai/core@0.14.8
  - @cotal-ai/workspace@0.14.8

## 0.14.7

### Patch Changes

- 12ad5e3: Close two attach defects: a capability issued for the wrong agent, and remote attach silently dying after a manager repair.

  **An attach capability could be issued for an incarnation nobody authorized.** `opAttach` resolved the
  agent name, awaited authorization — which on a user mesh performs a ledger read, a real async
  boundary — and then asked for a ticket by NAME. Ticket issuance re-resolved that name and bound
  whichever agent held the slot at that moment. A stop and same-name respawn landing inside the await
  therefore authorized one incarnation and handed out a valid terminal capability for its successor,
  which on a user-auth mesh can belong to a different owner. `url()` now requires the authorized handle
  and refuses when the slot has moved under it, and `opAttach` re-asserts the incarnation immediately
  after the await so the non-pty path shares the invariant. This is the same class as the name-binding
  fix in 0.14.4, one step earlier in the sequence: that closed the window at redemption, this closes it
  at issuance.

  **A manager replacement quietly demoted attach to loopback.** The bind host for the manager's
  attach/console face was passed only on the first `cotal up` and never recorded, so every later launch
  for the same mesh fell back to loopback: a same-root repair, adopting a preserved or restored
  listener, and a `spawn -f` manifest deploy. The broker, the agents, and the mesh all stayed up, so the
  only symptom was `cotal attach` failing to connect from another machine. It is not derivable after
  the fact — a broker dial address is deliberately not treated as a manager bind address — so the
  decision is now recorded on the mesh entry and read back by every manager launch. An explicit
  `--host` still wins, and a mesh that never asked for exposure records nothing and stays loopback-only.

  Also narrows `.cotal/manager.log` to 0600 (new and existing), since the manager's console URL is
  written there and that URL carries a credential reaching every agent's terminal.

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

- 1a1c4e1: Bind an attach capability to the agent incarnation, not the reusable name.

  0.14.4 made attach capabilities single-use, short-lived tickets bound to the one agent name the
  manager had just authorized. A name, however, is a reusable slot rather than an identity: if the
  authorized agent exits and a same-name successor takes that slot within the ticket's two-minute
  lifetime, the untouched URL would attach the successor's terminal. On a per-user-auth mesh that
  successor can belong to a different owner, which turns it into a cross-owner terminal handover, the
  same class of boundary failure the ticket was introduced to close.

  A ticket is now bound to the agent _handle_ it was issued against. The manager creates a new handle
  per spawn, so a successor can never compare equal to its predecessor, and redemption re-resolves the
  name and requires the same incarnation. Issuing a capability for an agent that is not running is now
  a loud error rather than a ticket that quietly never redeems.

  Covered by two added checks in `smoke:attach-auth` (40 total): a ticket is refused once a same-name
  successor occupies the slot, and `url()` refuses to issue for an unknown agent.

  - @cotal-ai/core@0.14.5
  - @cotal-ai/workspace@0.14.5

## 0.14.4

### Patch Changes

- eccf48c: Make `cotal attach` reach a manager on another machine, and credential that endpoint properly.

  The manager's attach face bound a hardcoded `127.0.0.1` and advertised that same literal in the URL
  it handed back over the control plane, so a remote operator dialed their own loopback and got
  `ECONNREFUSED`. Attach only ever worked when the manager happened to be on the same box.

  **Where it binds is now an explicit decision.** The endpoint takes a bind address, still loopback by
  default, so a bare `cotal supervise` and an embedded `Manager` keep exactly the machine-local
  endpoint they have always had. `cotal up` passes the address it bound the broker to (via a new
  `supervise --console-host`), which is what makes a remote attach work. The broker's _dial_ address is
  deliberately not reused as the _bind_ address: a manager may supervise a broker on another host and
  cannot bind that address at all, and a failover list's first entry need not be the server actually
  selected. Where the manager can only name loopback — a wildcard bind — the client substitutes the
  broker address its own control connection reached, so `up --host 0.0.0.0` works too instead of
  silently handing back an unreachable URL.

  **The endpoint is now credentialed, in two tiers.** It carries terminal read and write for every
  managed agent, plus the managed roster and the live mesh feed, so once it can leave the machine
  "unauthenticated but loopback-only" stops being a safe position. A mesh caller receives a **ticket**
  bound to the one agent the manager just authorized, single-use and short-lived; this is what makes
  the existing per-agent owner/admin check real, since a manager-wide token would let a caller
  legitimately authorized for its own agent swap the path and take over another owner's terminal. The
  **console token** is the operator's own, reaches every agent because the console drives all of them,
  and is printed solely to the manager's own output. The roster, feed, and PTY stream answer `401`
  without a credential; the static console shell stays open, since it describes no agent.

  Credentials never ride a cookie: cookies are host-scoped rather than port-scoped, so one set here
  would be sent to every other HTTP service on the same host and would collide between two managers on
  one box. The console URL carries its token in the fragment, which a browser never sends to a server,
  and the console page is served `no-store` with `Referrer-Policy: no-referrer`.

  Also fixes an IPv6 regression in the same area: `URL.hostname` returns an IPv6 literal bracketed
  (`[::1]`), which `listen()` treats as a DNS name and fails `ENOTFOUND`. Brackets are stripped for the
  bind and restored for the advertised URL. An address this host does not own now fails with the
  address named and the resolutions spelled out, rather than a bare errno from deep inside startup.

  Covered by a new `smoke:attach-auth` in the CI gate (38 checks), including the cross-agent path-swap
  that the first design allowed.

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

### Patch Changes

- be66729: Add offline full-space and registry-only backup, preservation cuts, authenticated operation-isolated
  restore, conservative checkpoint recreation, same-principal resume, and explicit fallback cleanup.
  Remove the incomplete channel export surface.
- 4e0e641: Add the pluggable `SecretStore` seam (core `get`/`put`/`delete` contract + filesystem default) and route the durable hosted secret kinds through it: the delivery daemon creds and the auth store's callout account, issuer keys, owner secret, and service-key projection. Local `cotal up` is unchanged (the workspace `.cotal`-rooted filesystem store lands byte-for-byte on the existing paths); a hosted composition injects its own backend via `runAuthService`/`runDelivery`. `AuthProvider` methods now take a caller-composed `store`, and the new required `deprovisionSecrets` plus `clean all`'s seam-first ordering make a full local reset safe against split authority.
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

- 1935221: Ship the built-in agent connectors (claude, opencode, hermes, pi) as removable `cotal ext` plugins. They are seeded on first run through the same `ext add` path a third party uses, resolved lazily per spawn, and deletable with `cotal ext remove`; they are no longer hardcoded imports or dependencies of `cotal-ai`.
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

## 0.10.1

### Patch Changes

- e3a53e3: Add a connector-agnostic model/variant selector: the `cotal models` command, a `--variant` flag on spawn, and the core `listModels` / `ModelCatalog` + `LaunchOpts.variant` contract. OpenCode discovers its models and variants from the installed CLI; Claude and Hermes reject variants (fail loud) and set `COTAL_MODEL` when a model is given.
- Updated dependencies [e3a53e3]
  - @cotal-ai/core@0.10.1
  - @cotal-ai/workspace@0.10.1

## 0.10.0

### Minor Changes

- 6c40280: Release the 0.10 line with the onboarding and local-stack work since 0.9.1:

  - Rework the CLI around dispatcher-parsed commands, operator-installed extensions (`cotal ext`), and extension-packaged web/demo surfaces.
  - Make `cotal setup` configure-only: it checks prerequisites, installs the Claude plugin and web dashboard extension, seeds one default persona, and keeps the guided david/sven/me team behind `--demo` or `--full`.
  - Have `cotal up` own the local stack (broker, delivery daemon, and manager), with safer teardown, manifest launch handling, and automatic free-port selection for default-port collisions.
  - Collapse foreground and detached launches into one `spawn` grammar, with hardened manager readiness behavior and default persona / default agent environment overrides.
  - Strengthen auth, credential lifetime/rotation, delivery, and OpenCode cancellation handling.
  - Refresh README and getting-started onboarding around `npx cotal-ai setup`, then `cotal up --detach`, `cotal web`, `cotal spawn`, and `cotal down`.

### Patch Changes

- Updated dependencies [6c40280]
  - @cotal-ai/core@0.10.0
  - @cotal-ai/workspace@0.10.0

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
- Updated dependencies [14510c3]
  - @cotal-ai/core@0.9.1
  - @cotal-ai/workspace@0.9.1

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

### Patch Changes

- Updated dependencies [1bcc154]
  - @cotal-ai/core@0.9.0
  - @cotal-ai/workspace@0.9.0

## 0.8.3

### Patch Changes

- a10ed79: OpenCode connector: mirror each agent's session transcript to its per-agent `tr-<name>` channel, event-driven from the plugin's in-process bus events (`message.updated` / `message.part.updated` / `session.idle`) — parity with the Claude connector, with no per-turn session refetch. The `tr-<name>` channel convention is exposed through the `Connector` contract (`Connector.transcriptChannel`) so the manager can grant the agent's publish ACL without the channel literal living in `@cotal-ai/core`, and the manager forwards control-plane `capabilities` (`COTAL_CAPABILITIES`) so a manifest-spawned agent exposes the `cotal_spawn` / `cotal_persona` tools its creds already authorize. Adds an end-to-end smoke for the mirror (`smoke:opencode-transcript`).
- Updated dependencies [a10ed79]
  - @cotal-ai/core@0.8.3
  - @cotal-ai/workspace@0.8.3

## 0.8.2

### Patch Changes

- @cotal-ai/core@0.8.2
- @cotal-ai/workspace@0.8.2

## 0.8.1

### Patch Changes

- Updated dependencies [15fb826]
  - @cotal-ai/core@0.8.1
  - @cotal-ai/workspace@0.8.1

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

### Patch Changes

- Updated dependencies [cce0a6a]
  - @cotal-ai/core@0.8.0
  - @cotal-ai/workspace@0.8.0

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

### Patch Changes

- Updated dependencies [a6a0a8d]
  - @cotal-ai/core@0.7.0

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

### Patch Changes

- Updated dependencies [ba5e622]
  - @cotal-ai/core@0.6.0

## 0.5.0

### Minor Changes

- 58f2d41: Self-serve channel join + durable backstop (SPEC v0.3 delivery rebuild)

  Agents whose read ACL allows a channel now join/leave its **live** feed themselves over a native NATS core subscription — manager-free, broker-enforced by `sub.allow` (join = subscribe, leave = unsubscribe). A manager-hosted **Plane-3 durable backstop** (a privileged fan-out writer → a trusted reader that re-authorizes every entry against the current read ACL and membership interval → a per-member DELIVER durable the agent acks natively, SPEC §8) ensures a post still reaches a busy or offline agent on its next turn. Channel membership moves to a privileged cursored KV registry (`cotal_members_<space>`), and channels carry explicit `live`/`durable` delivery classes (default `durable`; a space with no manager is live-only).

  The legacy per-instance `chat_<id>` live-tail durable and the mediated filter-move are removed — one clean model with no coexistence code. This is a wire-protocol change (SPEC bumped to v0.3): new and old clients do not interoperate on channel delivery.

### Patch Changes

- Updated dependencies [58f2d41]
  - @cotal-ai/core@0.5.0

## 0.4.0

### Minor Changes

- 878f406: Control-plane security hardening, agent env isolation, and spawn ergonomics

  - **Three-tier control authz.** Control ops are split into self-service / privileged / admin
    tiers, default-deny, with op↔tier routing that fails closed. `spawn` is now a declared
    capability (`AgentDef.capabilities` → mint → credential grant); destructive / cross-agent ops
    (including `purge`) require the admin tier and are denied to ordinary spawn-capable agents.
  - **Loopback by default.** The control plane binds `127.0.0.1` by default; `--open` is an
    explicit, auth-independent choice and no longer binds `0.0.0.0`.
  - **Spawned-agent environment isolation.** Runtimes pass only the declared env allow-list, never
    `process.env`, with per-connector model-key forwarding — no secret bleed between agents
    (verified by the new `env-isolate` smoke).
  - **Fork-bomb / churn bounding.** A synchronous `MAX_AGENTS` reserved-set ceiling, a
    minimum-lifetime cooling floor, and recursive child reaping bound runaway spawning.
  - **`attach` scoping.** Terminal read/write is gated to an operator's own children, or to the
    admin tier. The `control-auth` smoke asserts the credential boundary is enforced by
    nats-server.
  - Agent transcript mirroring is now opt-in (default off); `spawn` names auto-number on collision.

### Patch Changes

- Updated dependencies [878f406]
  - @cotal-ai/core@0.4.0

## 0.3.2

### Patch Changes

- 34c2cb7: fix(manager): clear all Claude startup gates in the pty runtime

  Claude ≥2.1.178 shows two back-to-back Enter-to-confirm gates on a fresh workspace (folder trust, then the dev-channels warning); the one-shot auto-confirm cleared only the first and hung managed agents at `starting…`. The pty runtime now presses Enter on a short timer during startup (matching the cmux runtime) instead of matching prompt text, so it clears the variable number of gates and the agent joins the mesh.

  - @cotal-ai/core@0.3.2

## 0.3.1

### Patch Changes

- @cotal-ai/core@0.3.1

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

### Patch Changes

- Updated dependencies [df8e64c]
  - @cotal-ai/core@0.3.0

## 0.2.0

### Minor Changes

- 739649a: Spaces model, operator console, cmux onboarding, personas, and faces (PRs #15–#20).

  - **cli** — a lazygit-style Ink `console` over a shared `MeshView`, plus `setup`/`supervise`/`cmux`/`demo` onboarding.
  - **manager** — registry-resolved runtimes (the manager no longer depends on cmux), graceful stop, and `definePersona`.
  - **cmux** — a self-registering `cmux` `RuntimeProvider` with real teardown.
  - **connector-core** — `cotal_persona` and `cotal_despawn` tools.
  - **connector-opencode** — an optional animated face viewer (avatar id read from the agent file's `meta.face`).
  - **core** — space discovery (`listSpaces`/`deleteSpace`), a pluggable `Runtime` extension contract, `DEFAULT_SPACE`, `saveAgentFile`, and a generic `meta` passthrough bag (kept a patch to avoid force-majoring the connectors that peer-depend on core).

### Patch Changes

- Updated dependencies [b3a790e]
- Updated dependencies [739649a]
  - @cotal-ai/core@0.1.3

## 0.1.2

### Patch Changes

- 5f9e171: Publish all packages: add repository field for OIDC provenance, plus in-flight changes (cmux runtime exec-via-env fix, manager runtime selector, .gitignore product/, etc.).
- Updated dependencies [5f9e171]
  - @cotal-ai/core@0.1.2
  - @cotal-ai/cmux@0.1.2

## 0.1.1

### Patch Changes

- 18c271f: Publish all packages: configure GitHub Actions changesets workflow with npm OIDC trusted publishing.
- Updated dependencies [18c271f]
  - @cotal-ai/core@0.1.1
  - @cotal-ai/cmux@0.1.1
