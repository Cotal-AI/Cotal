# @cotal-ai/connector-jcode

## 0.256.0

### Patch Changes

- 8322e52: A workflow step stays open while its agent's own background work still runs. A Claude Code, OpenCode 2 or Jcode agent that started its tests in the background and ended its turn had the step recorded as `done` at once, and the run could finish and stop the agent before the tests did. The step now ends with the turn that follows that work, or with `cotal_yield`. In Jcode this covers only commands started with `wake`. The agent is asked once whether the step waits for the work. For something it means to leave running, such as a development server, it ends the step with `cotal_yield`. If the agent leaves the question, the step's deadline ends it.

## 0.255.1

No changes in this release.

## 0.255.0

No changes in this release.

## 0.254.0

### Patch Changes

- 12795d2: Codex, OpenCode, Pi, Hermes and Jcode agents now report work that goes on after a turn, as Claude Code agents did. `cotal sleep` refuses while a background command or subagent runs, and `--now` still puts the agent to sleep and ends that work. Codex, OpenCode, Pi and Hermes agents with nothing in the background no longer keep a Manager of the background service on its old version.

## 0.253.0

### Patch Changes

- 4f0596b: Jcode 0.85.0 is now the earliest version the docs name. An earlier version doesn't tell Cotal when a turn typed in its terminal has ended, so the agent stays "working" and messages can wait until the next typed turn. The connector says this when it starts such a version.

## 0.252.0

### Patch Changes

- b411d65: A Jcode agent whose turn the model provider refused is tried again once per planned retry. The queue's own timer often started a turn just before the planned one. The two then came within a quarter of a second, and the eight tries were used up early.
- 93e3652: In Agent apps you can now update pi and Jcode, and remove them if Cotal installed them. Remove is there for pi on every system and for Jcode on Linux. Your sign-in, settings and chats stay.
- 418dda3: A Jcode agent with its terminal open can go to sleep. Until now `cotal sleep` refused it with "the Jcode terminal view is open", also when the agent was idle. The connector now closes the terminal, checks that no turn runs, and opens the terminal again after the wake or when the sleep is refused. An unread post that never starts a turn, for example on a quiet channel, no longer holds the sleep either.

## 0.251.0

No changes in this release.

## 0.250.2

No changes in this release.

## 0.250.1

### Patch Changes

- 3a380c2: A workflow step whose Jcode agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason. It reported nothing until the step's deadline. The same holds for the one task of a `once` helper, and for a turn that ends because the connection to Jcode is lost. A turn that the agent's own terminal started still ends as done when it fails.
- 3a380c2: A Jcode agent with a terminal stays online when its Jcode server dies. The connector reconnected to the session, but the terminal then took the session over from it, and the agent went offline about two seconds later. The terminal is now stopped and started again with the server.
- 3a380c2: A Jcode agent that loses its connection to Jcode a second time during a turn no longer counts that turn as finished. Its messages stay for the agent's next start, and a workflow step it carried ends as `blocked`. They were marked as answered, and the step ended as `done`.
- c82a845: An idle agent on a host without live rights asks the delivery service for them less and less often, up to five minutes apart, instead of every ten seconds. An agent that lost its channel tags tool doesn't see the tool again while its current rights can't be read.

## 0.250.0

### Patch Changes

- 0641d5d: Channel posts can link to the earlier message they reply to.
- 4c3a89f: A Jcode turn that fails before any output now shows in the Session as a failed run. When the model provider refused the sign-in, for example, the Session showed nothing for that turn, and only the agent's presence said that it had failed. The run carries the fixed words "run failed" and nothing of the provider's answer. Text that Jcode streams while it has no session journal, as after a failed turn, now shows at once and no longer waits for the saved reply.
- d294e2b: A Jcode agent no longer loses or repeats a message at the edge of a turn. A message handed into a terminal turn that failed while the agent's next prompt was being prepared stays owed. The queue's own timer hands nothing over once its turn has ended. A role request is taken only while the session is free, and one that arrives in that moment is shown at once.

## 0.249.2

No changes in this release.

## 0.249.1

### Patch Changes

- b1acd26: An agent that signs in as a user keeps its file tools and its channel tags tool. In 0.249.0 they left its tool list about five seconds after the start, unless the host had live rights switched on.

## 0.249.0

### Patch Changes

- f7bb81d: A running session updates its available file, spawn and workflow tools when its credential renews.

## 0.248.0

### Patch Changes

- f5e1a97: Starts Jcode agents that get a first task also when the model takes its time. Before, such a start was refused with "session not ready" although the agent had already joined.

## 0.247.0

No changes in this release.

## 0.246.0

No changes in this release.

## 0.245.0

### Patch Changes

- 74f55da: The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.

## 0.244.0

### Patch Changes

- 4de45ad: A Codex agent no longer gets the same message a second time after a turn that failed or whose app-server died. Codex keeps the words of such a turn in its thread, so the next turn tells the agent to go on where it stopped. A message is sent again in full only when the thread does not hold it.
- 59c2606: A message that an agent has looked at with a `cotal_inbox` peek no longer comes afterwards with the words "an earlier handoff in this session was not confirmed". The broker repeats what waits every minute, and the connector took the peek for a delivery that had failed. This showed most in Codex, where messages wait while a person's own turn runs. The message now says that `cotal_inbox` has shown it already, in every connector but Hermes, which names no delivery count.

## 0.243.1

No changes in this release.

## 0.243.0

No changes in this release.

## 0.242.0

### Patch Changes

- 3ef65fb: A direct message that an agent read with `cotal_inbox` and `peek` and then answered by its id is not given to it again. Until now it came once more when the running turn was over, marked as an earlier handoff that was not confirmed, and the agent could do the work twice. A message that was only peeked at, or answered without `replyTo`, still comes.

## 0.241.0

### Patch Changes

- 929af5a: You can stop and take over a retained agent after its capabilities or channel permissions change. A new process starts with the lifecycle's current grant. Seats on a shared host that pins launch permissions still require a matching grant to start again.
- 44c5cd0: A failed turn does not give a Jcode agent its messages again. When the model provider refused or failed a turn, every new try sent the whole message once more, so an agent could hold six copies within half a minute and start the same work again. Now the next try tells the agent to go on, and a message of a failed turn is sent again only when Jcode does not have it. A message could also go to Jcode twice at the same moment, once in the prompt and once beside it. That is closed too.

## 0.240.0

### Patch Changes

- 64ce5bd: A computer that can't reach the npm registry can connect its first space. The connectors that come with Cotal are installed without the registry. Saved Claude chats, the history of structured Claude agents and forks of Claude sessions need one more package. Cotal says when it couldn't get that, and `cotal ext seed --repair` tries again.
- 911ca2f: A Jcode agent works on a workflow turn that it gets right after another one. When Jcode started a turn of its own in between, for example its reminder of open todos, the new workflow turn could be reported as done before Jcode had begun with it. It now waits until Jcode's own turn has ended.

## 0.239.1

No changes in this release.

## 0.239.0

### Patch Changes

- 013ec99: Managed Jcode agents on Linux and macOS can sleep and wake in the same conversation. Crash recovery and wake attach the seat's recorded Jcode session and refuse if it cannot be verified. Ordinary sleep requires the Jcode terminal view to be closed by running the seat headless.

## 0.238.0

No changes in this release.

## 0.237.0

No changes in this release.

## 0.236.1

No changes in this release.

## 0.236.0

No changes in this release.

## 0.235.0

### Minor Changes

- db33f59: Each agent now has its own list of skills, and you can change the list while the agent runs. `cotal library` shows, checks and adds skill packages, and `cotal agent selection <agent>` adds a skill, changes its version, switches it off or chooses an Operating Model. The change takes effect between turns, and Cotal says a skill is gone only when the application's own list no longer shows it. Your own skills stay as they are. An application that cannot change its skills while it runs asks for a restart of the agent. The list survives sleep and restart, so a skill you switched off stays off. `stacks: [coding]` in an agent file keeps working.

### Patch Changes

- ea3c496: On Windows, Cotal no longer offers to install agent apps that your spaces can't use there. **Agent apps** now says that Cotal can't run Jcode agents on Windows, and that Hermes agents run only in a terminal there. A Manager on Windows lists both as unavailable with that reason, also when they are installed, so nobody picks one for a new agent and sees it fail.

## 0.234.0

### Patch Changes

- fd4f16e: Takes in the published security fixes of the npm packages Cotal uses: MCP SDK 1.32.3, `zod` 4.6.7, `ws` 8.23.4 and `semver` 7.8.6. In Claude Code and Codex, arguments that don't fit the input schema of a `cotal_*` tool are now refused in plain words, such as `Unrecognized key: "owner"`, instead of a JSON list. An agent that was already running shows this after its next start.

## 0.233.0

No changes in this release.

## 0.232.1

No changes in this release.

## 0.232.0

### Minor Changes

- 3e6e932: `cotal_connection_status` reports `eventChannelIssue` when the session's event publisher has failed and has not finished recovering: when the failure was first seen, and the latest reason, cut at 300 characters. Before, the status said `ready` with no sign of it. The field is not a health check, so activity can still go unpublished without it. A structured Claude Code seat does not report it.

## 0.231.0

No changes in this release.

## 0.230.0

### Patch Changes

- f89106e: A message to a busy Jcode agent no longer waits for a retry that earlier failed attempts had put up to a minute ahead. Each new message is tried again within about a second.
- 5a54b0d: `cotal status` is about a quarter of a second faster once the connectors are installed. The CLI and the Manager load a connector's entry without the tool code that only a running agent uses.

## 0.229.1

No changes in this release.

## 0.229.0

### Patch Changes

- 5f0024f: The Jcode connector no longer installs a copy of the Jcode program, about 130 MB for each platform, and about 95 other packages. It has always started the `jcode` on your `PATH`, so nothing changes for agents.

## 0.228.1

### Patch Changes

- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.

## 0.228.0

No changes in this release.

## 0.227.1

No changes in this release.

## 0.227.0

### Minor Changes

- bc8397b: An agent that a manager started in another folder than its own workspace root can now send files from that folder with `cotal_artifact_send`. Until now it could send only files under the manager's root, so an agent with its own checkout could not attach what it made there.
  
  Two things change for existing agents. A relative path now starts at the folder the agent was started in, so an agent in another folder has to give the absolute path of a file under the manager's root. And no file in a `.cotal` folder is sent any more, except from `.cotal/attachments` in the root, where fetched attachments are saved, because such a folder can hold a sign-in.

### Patch Changes

- 8a1bf44: An agent that a manager runs on Jcode can now send and save channel attachments. `cotal_artifact_send` and `cotal_artifact_fetch` were offered there and refused every file, because the Jcode host removes the seat's folders from its environment before the tools run. The host now hands both folders to these two tools directly. Jcode itself still gets neither.

## 0.226.0

### Patch Changes

- b559c93: Static managed seats on connector builds that declare support now send self lifecycle and workflow-turn calls directly to the Manager that launched them.
  
  New credentials replace the six baseline self class routes with exact instance routes, while old class-only credentials retain their existing behavior.

## 0.225.0

No changes in this release.

## 0.224.7

No changes in this release.

## 0.224.6

No changes in this release.

## 0.224.5

No changes in this release.

## 0.224.4

No changes in this release.

## 0.224.3

No changes in this release.

## 0.224.2

No changes in this release.

## 0.224.1

No changes in this release.

## 0.224.0

No changes in this release.

## 0.223.1

No changes in this release.

## 0.223.0

No changes in this release.

## 0.222.0

No changes in this release.

## 0.221.0

No changes in this release.

## 0.220.0

No changes in this release.

## 0.219.1

No changes in this release.

## 0.219.0

No changes in this release.

## 0.218.0

No changes in this release.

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

No changes in this release.

## 0.214.0

No changes in this release.

## 0.213.2

### Patch Changes

- 5e25311: Serve a directed message that arrives while a Jcode seat is still starting up. The queue fallback
  was armed only for ambient arrivals, so a DM reaching a seat whose native session was already busy
  took the idle-drive branch, found the host not yet initialized, and then waited for an unrelated
  later event: measured at 30 seconds and at 60 seconds against a 50 ms steer for a message arriving
  after startup. Every automatic arrival now arms the level-triggered server, which returns at once
  when nothing is owed.

## 0.213.1

No changes in this release.

## 0.213.0

### Patch Changes

- 503ccf6: Jcode keeps your next turn queued while the terminal is working. The seat recognizes the terminal's provider request even when Jcode sends no busy status.
- 458a347: Jcode now reports a failed terminal turn as a failure even when the session never showed as busy. The connector uses the session's explicit failure signal when closing the run.

## 0.212.0

No changes in this release.

## 0.211.3

No changes in this release.

## 0.211.2

No changes in this release.

## 0.211.1

No changes in this release.

## 0.211.0

### Patch Changes

- f5b4174: The six built-in agent connectors take less disk space. They keep their TypeScript declarations and omit maps to source files the packages do not ship.

## 0.210.0

No changes in this release.

## 0.209.0

No changes in this release.

## 0.208.0

No changes in this release.

## 0.207.0

### Minor Changes

- 93059e0: Jcode seats now serve native MCP status and the `plan` and `fast` agent commands. Native controls read the seat's private `mcp.json` and `mcp_ready` discovery state without exposing commands, paths, or relay tokens; `plan` starts Jcode's plan-only turn and `fast` switches the session's service tier through `runtime_commands`; and unsupported owner `steer`, `/compact mode`, tool prompts, and agent modes refuse truthfully.

### Patch Changes

- f6b5f35: Refuse Jcode launches with a clear Node.js version error before spawning the seat host when the runtime does not satisfy the connector's `>=22.13.0 <23 || >=23.4.0` requirement. `jcodeConnector.buildLaunch` now checks `process.versions.node` against the range declared in `package.json` up front instead of letting the spawned `dist/host.js` process fail at module link on `node:sqlite`.
- 2e29a61: An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.

## 0.206.0

No changes in this release.

## 0.205.2

No changes in this release.

## 0.205.1

No changes in this release.

## 0.205.0

No changes in this release.

## 0.204.0

### Patch Changes

- 98e6b79: An agent holding the `artifacts` capability can now fetch a file attached in a channel it reads with the new `cotal_artifact_fetch` tool, which saves it in the agent's workspace. The tool takes the artifact's digest and channel. It checks the bytes against the digest before writing anything, and saves the file privately at `.cotal/attachments/<digest>/<name>` under the session's workspace root. A symbolic link or another user's file on the way is refused, and the attachments folder holds an ignore file so fetched files stay out of the workspace's commits. A PNG, JPEG, GIF or WebP image of up to 2 MiB also comes back as an image in hosts that show tool images: Claude Code, Codex, Jcode and pi. OpenCode and Hermes give the path. A session started outside a manager has no workspace root, and the tool refuses there.
  
  Each connector now passes the workspace root to every managed session, including one with events off. Only `COTAL_EVENTS` turns on the event plane, as before.
  
  For integrators, `@cotal-ai/core` adds `beginPut` and `commitPut`, the two ends of an artifact put for a caller that hashes the bytes itself and sends them to the upload link, such as a browser. `putArtifact` is unchanged and now uses them. Tool results in `@cotal-ai/connector-core` can carry images.

## 0.203.6

No changes in this release.

## 0.203.5

No changes in this release.

## 0.203.4

No changes in this release.

## 0.203.3

No changes in this release.

## 0.203.2

No changes in this release.

## 0.203.1

No changes in this release.

## 0.203.0

No changes in this release.

## 0.202.8

No changes in this release.

## 0.202.7

No changes in this release.

## 0.202.6

No changes in this release.

## 0.202.5

No changes in this release.

## 0.202.4

No changes in this release.

## 0.202.3

No changes in this release.

## 0.202.2

No changes in this release.

## 0.202.1

No changes in this release.

## 0.202.0

No changes in this release.

## 0.201.1

No changes in this release.

## 0.201.0

No changes in this release.

## 0.200.0

No changes in this release.

## 0.199.7

No changes in this release.

## 0.199.6

No changes in this release.

## 0.199.5

No changes in this release.

## 0.199.4

No changes in this release.

## 0.199.3

No changes in this release.

## 0.199.2

No changes in this release.

## 0.199.1

No changes in this release.

## 0.199.0

No changes in this release.

## 0.198.0

No changes in this release.

## 0.197.1

No changes in this release.

## 0.197.0

### Minor Changes

- 22e2130: Jcode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's Jcode sessions recorded for the exact launch directory, read from their Jcode home with the journal applied. It lists the sessions Jcode's own picker shows by default and leaves out one still running in a live process. Each row is titled "Jcode session" with its date. A selection is read again, refused if it changed since it was listed, and forked into the new agent's home through the same approved path as a live fork, so the agent's record names an opaque reference. `cotal spawn --resume <id>` is unchanged.

## 0.196.0

### Minor Changes

- 553423c: On Linux, a running managed Jcode seat can be forked into a new agent through the Manager's live fork source. The seat exports its current session from its own home with its journal applied, 2 MiB at most, and refuses while it runs a turn or while an operator TUI is attached. The new agent checks the export against the approved revision, session and folder, writes its fork the same way as an explicit resume, and records an opaque reference instead of the source session id.

## 0.195.0

No changes in this release.

## 0.194.0

No changes in this release.

## 0.193.1

No changes in this release.

## 0.193.0

### Minor Changes

- 2b31141: Let owners of Jcode seats read the seat's saved sessions, the running session's history and the skills Jcode has loaded, and rename the running session.
- 75ac63b: Show whether memory, automatic review, and automatic judging are enabled for a running Jcode session. The owner view uses read-only status requests to the existing bridge.

### Patch Changes

- a7c1568: Keep registered Cotal tools off the event payload rail regardless of the MCP server name, including personal-session tools and deferred Jcode calls.
- 7dc5ce4: Request no console window for the background Jcode version check.
- 31f6e1f: Show confirmed conversation points from the current idle Jcode 0.99.0 or 1.3.2 session without exposing message numbers, transcript text, or restore actions.
- 72a751a: Let owners search selectable models on the running provider of idle Jcode 0.99.0 and 1.3.2 seats. The search omits ambiguous IDs and does not infer effort levels or start a turn.
- d2be88a: Show the current idle Jcode session's latest Overnight run state in the owner Tasks view, with no actions or private run details.
- 2e07db6: Keep a previous Cotal-owned turn failure visible in Jcode queue activity during an automatic retry. A successful turn clears the note.
- a1c0bba: Show Jcode skills from the project’s `.agents/skills` and `.claude/skills` folders as project skills, alongside those from `.jcode/skills`. Skill paths remain private.
- 1b7e872: Show when the oldest queued message reached a Jcode seat instead of an age that stays on screen while the turn is open.
  
  The roster activity now reads `inbound: 2 automatic queued, oldest since <ISO time>`, the same form the Claude Code seat uses, and leaves the time out when it is unknown.

## 0.192.0

No changes in this release.

## 0.191.0

No changes in this release.

## 0.190.0

No changes in this release.

## 0.189.0

### Patch Changes

- 49ee070: A connector's `dispatch` may now resolve with `{ output }`, the text a command answered for its owner. The agent keeps it on `sent-item` before the command reads `started`, so an owner's client, such as the ACP bridge, can show it. It never goes on the event channel. Jcode's `compact` answers with the line Jcode gives when it schedules the compaction.

## 0.188.0

### Patch Changes

- eb86458: A Jcode seat starts no turn while Jcode has not answered a `set-model` switch, so a message that arrives during the switch goes in the turn after it instead of running on the model being replaced.
- 8c7b8a4: A Jcode seat answers `usage` with its context on Jcode 0.99.0. That Jcode sends no context budget with a call, so the seat answered with no numbers after every turn; it now reads the model's context window from Jcode's `info` runtime command while the session is idle, at a model change and at each turn's end, and counts the last call against it.

## 0.187.0

### Patch Changes

- ebefc1e: A Jcode seat now publishes a view with the arguments of its shell, file, patch, search and web tool calls, so a client shows the command, the file and each edit's diff without knowing Jcode's tools. `todo` and MCP tools carry no view.

## 0.186.0

No changes in this release.

## 0.185.4

No changes in this release.

## 0.185.3

No changes in this release.

## 0.185.2

No changes in this release.

## 0.185.1

No changes in this release.

## 0.185.0

No changes in this release.

## 0.184.1

No changes in this release.

## 0.184.0

No changes in this release.

## 0.183.1

No changes in this release.

## 0.183.0

### Patch Changes

- 297bd76: Detached Jcode spawns now show the corrected `--model` retry when a provider prefix precedes a catalog model ID that contains a slash.

## 0.182.1

### Patch Changes

- fba35eb: Jcode seats can now start with model IDs that contain a slash when those IDs appear in the model catalog.
- 8eead0e: The desktop app has an Agent apps screen. It lists the application each connector runs (Claude Code, Codex, OpenCode, pi, Hermes and Jcode) with its logo, version and whether it is signed in, and installs a missing one with its maker's own installer in one click, with no terminal. Before you install, each app says which site it downloads from, and a connector that is not one of Cotal's own also shows its package name. When an installer leaves its folder off PATH, the app adds it, and the background service picks the application up. Claude Code and Codex sign in from the app through their own browser sign-in. A connector declares all this in a new `install` field beside `requires`, which the extensions manifest caches and checks.
- 572cb42: Detached Jcode spawns now show a retry with a bare model ID when a persona supplies a prefixed model.

## 0.182.0

### Patch Changes

- 71dcf8e: Reject provider-prefixed Jcode model IDs before starting the seat and show a corrected detached spawn command that uses the bare model ID.
- 9f63fee: Keep Windows consoles from opening during background extension installs, updates, and helper commands.

## 0.181.0

### Minor Changes

- b05f907: In ACP clients such as T3 Code, choosing another model or reasoning level on a running thread now switches its agent from the next turn, with no `/despawn`.
  
  - The `agent` endpoint advances to revision 6 with the owner-only `set-model`, and presence `agentEndpoint` gains `setModel`. Reconnect clients after the auth callout is updated, so their sign-in carries the new command.
  - Codex switches with `thread/settings/update`, OpenCode with the model each prompt carries (1.x) or its session model route (2.x), pi 0.84.3 or later with its session setters, Jcode with its model and effort calls, and Claude Code through its command mod for later turns of the session alone. Each checks the model against its own list first. Hermes does not switch yet, and the thread says to use `/despawn`.
  - A Manager keeps the switch and restarts or resumes the agent on it.
  - An agent whose role `modelPolicy` governs refuses every switch, since the policy is checked only at launch.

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

## 0.178.0

### Minor Changes

- 49e5380: `cotal models --harness jcode` now lists the models your Jcode can use, including on a default install with no `config.toml`. The catalog runs `jcode model list --json` and keeps each model that Jcode reports with an available route. It no longer reads `model_catalog` or `reasoning_efforts` from Jcode's `config.toml`, and it lists no effort variants, because Jcode reports none per model. `--variant` still sets the effort at launch, and a seat still stops before its first turn when Jcode rejects that effort.

## 0.177.0

No changes in this release.

## 0.176.6

No changes in this release.

## 0.176.5

No changes in this release.

## 0.176.4

No changes in this release.

## 0.176.3

No changes in this release.

## 0.176.2

No changes in this release.

## 0.176.1

No changes in this release.

## 0.176.0

No changes in this release.

## 0.175.3

No changes in this release.

## 0.175.2

No changes in this release.

## 0.175.1

No changes in this release.

## 0.175.0

No changes in this release.

## 0.174.4

No changes in this release.

## 0.174.3

No changes in this release.

## 0.174.2

No changes in this release.

## 0.174.1

### Patch Changes

- 2b7f154: The Jcode host's bridge recovery moves into its own module, with no change in behaviour.

## 0.174.0

### Minor Changes

- 5053a5e: An agent's owner can now rename the agent, and every client in the space sees the new name while the agent keeps its identity. The `agent` endpoint advances to revision 4 with `set-name` `{ name }`, which only the owner's interactive session may call. The agent checks the name with the shared name rule, refuses the name of another live agent compared lowercased, changes its card's display name and republishes presence at once; refusals are typed with the `ai.cotal.agent.name-refused` detail (`name-invalid` or `name-taken`), and the current name again changes nothing. Messages sent afterwards carry the new `from.name`, and stored history keeps the old one. `CotalEndpoint.setCardName` makes the change, and an endpoint that watches presence reports a changed display name as a `presence` update and a `roster` event. A manager keeps a seat's last shown name apart from its alias and passes it as `COTAL_DISPLAY_NAME` (`LaunchOpts.displayName`) when it starts the seat again after a crash or a preserved resume, so the seat comes back under the same alias and actor with its last name. `ps`, resume commit and name allocation find a renamed seat by its principal, and in user mode a new spawn does not take a renamed agent's actor.

## 0.173.0

### Patch Changes

- f79e065: Jcode startup failures report the full path to the private log, so you can open it from any directory on the host that ran Jcode.

## 0.172.2

### Patch Changes

- 13da322: The jcode host keeps its turn state in one typed object shared by the closures that drive turns. Behaviour is unchanged.
- 004dae3: The jcode host turn closures (inbox driver, mid-turn steering, queue fallback, bridge recovery and client watcher) live in their own module. Behaviour is unchanged.

## 0.172.1

No changes in this release.

## 0.172.0

No changes in this release.

## 0.171.5

### Patch Changes

- 2fdf963: Restore reliable smoke coverage for foreground launches, authorization refusals, and roster diagnostics without changing CLI behavior.

## 0.171.4

No changes in this release.

## 0.171.3

No changes in this release.

## 0.171.2

### Patch Changes

- a55bdb0: Refuse invalid spawn arguments and inaccessible working directories before provisioning credentials, reject pi resume flags, and remove Hermes launch credentials, sockets and disposable profiles after stopping.

## 0.171.1

No changes in this release.

## 0.171.0

### Patch Changes

- 3f5b207: Move the Jcode host's module-level support code (timing bounds, the bridge-recovery classifier, the seat home, MCP config, relay server and env scrub) out of `host.ts` into `host-support.ts`. `host.ts` re-exports the public names, so imports and behaviour are unchanged.
- e7cf4bc: A Jcode seat now stops its TUI before its server, on a normal stop and when a launch fails. From Jcode 0.99.1 a TUI that loses its server starts a new one on the seat's socket, and that server made the next launch of the same name fail until Jcode's idle timeout ended it. The TUI also starts with Jcode's desktop companion autostart off, so Jcode 1.0 no longer leaves a companion process behind each seat.

## 0.170.0

### Patch Changes

- 1a4fbae: Jcode seats join again on Jcode 0.99.1 and later. Those releases renamed the deferred MCP tool from `mcp_call` to `mcp`, and the readiness check did not count a `cotal_orientation` call made through it, so every launch failed after two readiness turns.
- 2211285: Keep the private Jcode startup log path readable in detached launch failures, even in deeply nested workspaces.

## 0.169.0

### Minor Changes

- a59864f: A connector's local control endpoint no longer trusts whoever holds its name, and sessions launched before this release must be restarted. A hook used to send the endpoint key in its first frame and print whatever came back, so another local user who took the socket or pipe name after the connector's server exited received the key and could answer the hook. Each connection now runs the control exchange: the client and the server each prove with HMAC-SHA256 over fresh nonces that they hold the key, the reply carries a MAC, the hook's delivery receipt carries a MAC over that reply, and neither side sends the key. Every line is bounded in bytes before it is parsed, every reply included. The lifecycle hooks, the Manager's cooperative stop and session calls, and the Hermes Python hooks all move to it. The Hermes bridge adapter now presents a token derived from the key (HMAC-SHA256 over `cotal-hermes-bridge/1`) in place of the key. A client waits at most 1 second for the server's proof, and a server drops a connection that proves nothing within 5 seconds.
  
  The exchange has a version, `CONTROL_PROTOCOL_VERSION` (1), that travels with the key: `LaunchSpec.control` is now `{ path, token, version }`. The key moves to new carrier names: the launch material carries `controlKey` and `controlVersion`, and a hand-driven session sets `COTAL_CONTROL_KEY` and `COTAL_CONTROL_VERSION=1`. A hook or connector from an earlier release finds no key in a new launch, so one that requires a control endpoint refuses to start, and this release refuses the old `controlToken` and `COTAL_CONTROL_TOKEN`. An earlier Hermes launcher mints its own key and keeps running its own sidecar and gateway. A key without a version, a version a build does not speak, and a peer of another version are all refused, with no fallback. A hand-set key with whitespace around it and a version set without a key are refused, by the TypeScript and Python readers alike. A Claude Code session that reloads its plugin after the upgrade re-reads launch material written before it, which has no version, so it refuses until the session is restarted. `materialEnv` takes `control` (the endpoint) in place of `controlToken`, and `controlEndpoint` takes the launch's artifact list as its third argument.
  
  Off Windows each launch's control socket now sits in a directory of its own, `cotal-ctl-<id>` under the temp directory, named from the key. Minting the endpoint creates it with mode 0700 and refuses one that already exists, the server checks its owner and mode before it binds and never creates it, every client checks it before it connects, and the launcher removes it with the launch's other artifacts. A directory that is missing or fails the check counts as no endpoint, so a hand-driven `COTAL_CONTROL_SOCKET` must point into a private directory that exists. A Hermes stop now waits for the gateway to exit in every mode before it removes that directory, and keeps the directory when it cannot prove the exit. Hermes standalone mode keeps its own `cotal-hermes-*` directory instead, which nothing removes. The Hermes bridge socket moves beside the control socket, and a Hermes adapter whose bridge directory is not private reports a permanent error instead of a connected platform that drops its replies. `@cotal-ai/core` exports the exchange (`clientExchange`, `serverExchange`, `controlCall`, `checkControlSocketDir`, `assertControlSocketDir`, `assertControlEndpoint`), and `clientExchange` and `controlCall` require `maxReplyBytes` as a finite, non-negative whole number; `tokenMatches`, `AUTH_DEADLINE_MS`, `MAX_FRAME_BYTES` and `HANDOFF_RECEIPT` are no longer exported by `@cotal-ai/connector-core`.

### Patch Changes

- a103e1e: Quote the missing-application spawn retry command and verify retained setup seeds, absent stopped targets, unverified Pi sender labels and private Jcode startup diagnostics.
- 1360657: Stop child harnesses and retire provisioned credentials when foreground `cotal spawn` receives `SIGTERM` or `SIGHUP`, forward non-secret seat attribution into managed Codex and Jcode sessions so `cotal stop --self` works there, and report the specific field or YAML position when `cotal spawn` rejects an invalid persona file.
- 320fd05: Report application startup failures truthfully, retain actionable diagnostics, leave unsupported event planes off by default, and distinguish unavailable applications from missing executables during setup.

## 0.168.0

### Patch Changes

- 64bd407: A Jcode agent refused for project MCP configuration in its working directory now says which of `.jcode/mcp.json`, `.mcp.json` or `.claude/mcp.json` it found, and to start the agent in another directory. It used to point at the private Jcode logs, which never recorded the refusal. A home directory with Jcode's own `.jcode/mcp.json` is the common case.

## 0.167.0

No changes in this release.

## 0.166.3

No changes in this release.

## 0.166.2

No changes in this release.

## 0.166.1

No changes in this release.

## 0.166.0

### Patch Changes

- cdf1c43: Keep internal Codex and Jcode connector helpers and types module-private without changing their published APIs.

## 0.165.4

### Patch Changes

- e61f1d5: Preserve event startup settings when Jcode clears its launch environment so sessions can join spaces that require events.

## 0.165.3

No changes in this release.

## 0.165.2

No changes in this release.

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.

## 0.165.0

### Patch Changes

- afd22be: A Jcode seat no longer reports `done` for a manager turn its model never received.
  
  Jcode acknowledges a message before it checks whether the API connection is still processing an earlier one, and then refuses the busy send with `Already processing a message`. The acknowledgement marked the send's manager turns as delivered, so a refused turn was never offered again. It settled as `done` at the seat's next turn boundary, or waited out its deadline when no boundary came. When the refusal answers the connector's latest send, those turns now go back to waiting and are sent again once the running native turn ends. `MeshAgent.unsurfaceTurns()` hands run turns back this way; a once task's confirmed handoff is unchanged.
- 5028254: Provider HTTP 4xx readiness refusals now report a client-error category instead of an unknown startup failure. Existing authentication, payment, permission, rate-limit and model-refusal diagnostics keep their categories, and provider response text stays private.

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

No changes in this release.

## 0.164.9

No changes in this release.

## 0.164.8

No changes in this release.

## 0.164.7

### Patch Changes

- ad8d996: Jcode seats launched from a source checkout can finish graceful shutdown without a wrapper killing the host.
  
  Source launches load TypeScript directly in Node instead of using the tsx command-line signal forwarder. Published compiled-host launches are unchanged.

## 0.164.6

No changes in this release.

## 0.164.5

No changes in this release.

## 0.164.4

No changes in this release.

## 0.164.3

### Patch Changes

- 31efd24: `cotal down` stops a process-bound seat gracefully, and a jcode seat signals its private daemon before the rest of its shutdown. A hard kill left that daemon running after the seat's terminal process was gone.

## 0.164.2

No changes in this release.

## 0.164.1

No changes in this release.

## 0.164.0

### Minor Changes

- 471b464: Publish bounded tool inputs and results to permitted event readers and show them in interactive console details and dashboard Work turns.
  
  Payloads use a separate owner-scoped rail. Owners and space admins can read them by default, while another owner needs an explicit concrete event-channel grant. Cotal tool payloads are excluded. Use `--no-event-payloads` or a persona's `eventPayloads: false` to retain names and times without publishing inputs or results. The credential grant enforces withholding. The Manager cluster advances to revision 49 for the optional boolean `spawn.eventPayloads` input.
  
  Full backups retain payload frames and their owner-scoped subjects. Registry-only restores leave payloads empty. New backups use format v3, and restore continues to accept the exact v1 and v2 inventories. A space without the payload stream keeps publishing tool names and times and reports that payloads are unavailable until its broker setup is upgraded.

## 0.163.5

No changes in this release.

## 0.163.4

### Patch Changes

- d127034: A jcode seat that arms an optional event plane reports `ai.cotal.events: on` after it removes `COTAL_EVENTS` from the process environment. The card follows the decision the connector already made.

## 0.163.3

No changes in this release.

## 0.163.2

No changes in this release.

## 0.163.1

No changes in this release.

## 0.163.0

No changes in this release.

## 0.162.0

No changes in this release.

## 0.161.1

No changes in this release.

## 0.161.0

No changes in this release.

## 0.160.8

No changes in this release.

## 0.160.7

No changes in this release.

## 0.160.6

No changes in this release.

## 0.160.5

No changes in this release.

## 0.160.4

No changes in this release.

## 0.160.3

No changes in this release.

## 0.160.2

No changes in this release.

## 0.160.1

No changes in this release.

## 0.160.0

No changes in this release.

## 0.159.1

No changes in this release.

## 0.159.0

No changes in this release.

## 0.158.1

No changes in this release.

## 0.158.0

No changes in this release.

## 0.157.9

No changes in this release.

## 0.157.8

No changes in this release.

## 0.157.7

No changes in this release.

## 0.157.6

No changes in this release.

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

No changes in this release.

## 0.156.0

No changes in this release.

## 0.155.2

No changes in this release.

## 0.155.1

No changes in this release.

## 0.155.0

### Minor Changes

- fb752e3: On an authenticated mesh a sender now learns which holder took an anycast request and can cancel it while it waits. A `cotal_anycast` send names the holders online at send by name and id. Just before a holder's connector shows a role request to its agent, it records its take with the delivery daemon, and the daemon sends the sender a notice naming that holder, with a second notice if the request's ack wait ran out and another holder took it. The Claude Code, Codex, Jcode, OpenCode, Hermes and pi connectors and `cotal_inbox` take only the requests they show, so a request left for a later read can still be cancelled. When more is waiting than one pi turn holds, pi fits role requests into the turn before channel posts. `MeshAgent` gains `inboxPreview` and `takeChosen` for that, and `inboxPending` for a notice that counts held requests without showing them; pi's exported `InboxSource` requires the first two. `cotal_anycast` with `seq` reads the request's status, and with `seq` and `cancel: true` cancels it while it waits; a cancel of a taken request is refused and names the taker. The daemon keeps one CAS-fenced record per request in a new `cotal_anycast_<space>` bucket, serves takes on `cotal.<space>.take.<role>.<owner>.<actor>`, and answers the new `anycastStatus` and `anycastCancel` ops on its control service (SPEC §8.1). A take carries the task stream's creation time, and the daemon refuses one from a stream since recreated. Backups exclude the bucket and `cotal restore` recreates it empty.
  
  Two credential shapes change. An agent credential gains a take subject for its role and for each `role:<r>` token it holds, and the delivery credential gains task-stream reads and deletes, the records bucket and a DM publish as itself. Restart the delivery daemon at this version and respawn every seat that holds a role. Until then a holder on the new connector keeps role requests unshown and reports which of the two it needs. A daemon on an older credential keeps serving durable delivery and records no takes. An open mesh is unchanged and refuses status and cancel. docs/UPGRADING.md has the steps.

## 0.154.0

No changes in this release.

## 0.153.1

No changes in this release.

## 0.153.0

No changes in this release.

## 0.152.0

No changes in this release.

## 0.151.3

No changes in this release.

## 0.151.2

No changes in this release.

## 0.151.1

No changes in this release.

## 0.151.0

No changes in this release.

## 0.150.0

No changes in this release.

## 0.149.0

No changes in this release.

## 0.148.2

No changes in this release.

## 0.148.1

No changes in this release.

## 0.148.0

No changes in this release.

## 0.147.8

No changes in this release.

## 0.147.7

No changes in this release.

## 0.147.6

No changes in this release.

## 0.147.5

No changes in this release.

## 0.147.4

No changes in this release.

## 0.147.3

No changes in this release.

## 0.147.2

No changes in this release.

## 0.147.1

No changes in this release.

## 0.147.0

No changes in this release.

## 0.146.0

No changes in this release.

## 0.145.1

No changes in this release.

## 0.145.0

No changes in this release.

## 0.144.0

No changes in this release.

## 0.143.0

No changes in this release.

## 0.142.0

No changes in this release.

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.

## 0.141.10

No changes in this release.

## 0.141.9

No changes in this release.

## 0.141.8

No changes in this release.

## 0.141.7

No changes in this release.

## 0.141.6

No changes in this release.

## 0.141.5

No changes in this release.

## 0.141.4

No changes in this release.

## 0.141.3

No changes in this release.

## 0.141.2

No changes in this release.

## 0.141.1

No changes in this release.

## 0.141.0

No changes in this release.

## 0.140.8

No changes in this release.

## 0.140.7

No changes in this release.

## 0.140.6

No changes in this release.

## 0.140.5

No changes in this release.

## 0.140.4

No changes in this release.

## 0.140.3

No changes in this release.

## 0.140.2

No changes in this release.

## 0.140.1

No changes in this release.

## 0.140.0

No changes in this release.

## 0.139.1

No changes in this release.

## 0.139.0

No changes in this release.

## 0.138.2

No changes in this release.

## 0.138.1

No changes in this release.

## 0.138.0

No changes in this release.

## 0.137.0

No changes in this release.

## 0.136.8

No changes in this release.

## 0.136.7

No changes in this release.

## 0.136.6

No changes in this release.

## 0.136.5

No changes in this release.

## 0.136.4

No changes in this release.

## 0.136.3

No changes in this release.

## 0.136.2

No changes in this release.

## 0.136.1

No changes in this release.

## 0.136.0

No changes in this release.

## 0.135.21

No changes in this release.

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

### Patch Changes

- 027be45: A stopped or retired Jcode seat no longer keeps copies of the operator's credentials in its private home. Once a launch's stop has verified that no Jcode process of that lifecycle is left, the connector removes every credential destination its mirror can hold, through the same pinned-parent unlink the mirror uses: Jcode logins, provider `.env` files, external logins and the Cursor state extract. The home stays for its resume record, and the next launch mirrors the logins afresh. If the stop could not be verified, the copies stay. Homes left by earlier versions keep their copies until they are relaunched or removed by hand.

## 0.135.11

No changes in this release.

## 0.135.10

No changes in this release.

## 0.135.9

No changes in this release.

## 0.135.8

No changes in this release.

## 0.135.7

### Patch Changes

- a5ab860: Stop the private Jcode daemon and MCP child on terminal hangup, including tmux self-despawn, through the existing ownership-checked shutdown path.

## 0.135.6

No changes in this release.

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

- e7fbeb8: `cotal_spawn` takes `once: true` with a `prompt` to start a helper for one task. The manager relays the prompt to the helper as its only turn and stops the helper when that turn ends or when the deadline passes. The deadline is one hour unless `deadline` sets another, and `-1` sets none. A spawn that succeeds names the task's goal in its result, and `goal-result` reads how it ended. A task that ends without the helper ending its turn may have run in part or in full, and nothing runs it again. A once spawn needs no `run` capability.
  
  The manager's `spawn` command takes `once: { deadlineMs }`, and the manager contract revision is 44. The task is served only after the spawn's succeeded terminal is written, so a manager that restarts before then cancels the task as never served. A seat hands a once task to its harness at most once. When it cannot confirm the harness took the task, it reports that with the new self-mode `turn-unconfirmed` command, which fails the task with `delivery-unconfirmed` and stops the seat. A manager that inherits a once seat it cannot hold ends the task without serving it, says so in the outcome, and answers that seat's every `turn-pending` with `stop` while its debt stays recorded.
  
  A connector declares `supportsTurnRelay` to take a once task: Jcode, OpenCode, pi and Claude Code do. A connector whose seat needs a confirmed startup declares `onceNeedsConfirmed`, and the manager serves its task only when the runtime reports the startup watch ended `confirmed`. Claude Code needs it: a once launch waits for Claude's development-channels prompt and then its `confirmNotice`, the line saying `server:cotal` messages reach the session. A runtime declares `reportsStartupOutcome` and its handles report `startupOutcome()`; the built-in pty runtime, tmux, cmux, herdr and orca do. A connector may declare `turnFrameLimit`, and a once prompt whose task does not fit it is refused at admission. A once exit registered with `registerOnceExit` may answer false to decline, and the seat then keeps reporting instead of exiting. A connector whose seat launches processes outside its own implements `retireAfterExit`, and the manager keeps the task's debt until that hook proves them gone. Jcode records each native launch of a once seat under the seat's uid for that proof, and a Jcode once seat always starts a fresh session, never one an earlier seat of the same name left in its home.

### Patch Changes

- 9b42b1d: Explain Jcode model-route verification failures with the requested model and effort, reported runtime identity, matching-route count and refusal reason. Keep arbitrary provider output private and leave startup verification unchanged.

## 0.134.0

### Minor Changes

- 8b80ca6: Every connector now hands its agent the same briefing, composed once in `@cotal-ai/connector-core` (`briefing(config, harness)`): identity, orient first, feedback, mesh-first delegation, durable workflow runs, where to talk, how a peer message arrives, how to reply, attention modes and reply etiquette. Codex, Jcode, OpenCode, Hermes and pi used to carry their own shorter copies and drifted; each now adds only the sentence that says how a peer message appears in its context. `docs/agent-briefing.mdx` is generated from the module (`pnpm gen:briefingdoc`) so a wording change shows as a diff of what each harness reads, and `pnpm check:docsbundle` fails when it drifts.
  
  A conversation that joins through `cotal_connect` (the Claude Code plugin in a session you opened, Claude Desktop, a hosted connector) used to be told only how to connect and listen; the connect result now carries its orientation card and the briefing. The Claude Code session-start hook hands the orientation card over at startup, resume, fork, clear and compaction, or with the next prompt when the seat was not bound yet, so the model has its bearings without asking. `orientationCard()` is the one rendering the `cotal_orientation` tool, the connect result and the hook share. Hermes' `setupProfile` takes the seat's `config` to render the briefing into `SOUL.md`.
- 1e6c1ca: Jcode seats now mirror the four `ItemTable` rows of Cursor's `state.vscdb` that Jcode 0.99.0 reads, adding `cursorAuth/cachedEmail`, and leave out blank values. The read is one read-only transaction that waits up to 2 seconds for Cursor's lock. A database it cannot read stops the launch with `cursor_state_unreadable` and a reason, where it used to report `private_state`. A key whose value is not text or is larger than 16 KB now stops the launch instead of being copied. A database with none of the keys removes the seat's copy.

## 0.133.13

No changes in this release.

## 0.133.12

### Patch Changes

- 2a518d6: Name a provider's HTTP 403 and HTTP 429 refusals of the Jcode readiness turn as `provider_forbidden` and `provider_rate_limited` instead of an unknown startup failure, without exposing provider output.

## 0.133.11

### Patch Changes

- 9182cfc: Restore the tool specs' and gateway's zod namespace import. The by-name imports released in 0.133.9 made the bundled claude, codex, hermes, jcode and opencode connectors throw `Class2 is not a constructor` when imported, so a fresh `cotal setup` failed its first connector seed.

## 0.133.10

### Patch Changes

- b2e27cc: Name a provider's HTTP 402 refusal of the Jcode readiness turn as `provider_payment_required` instead of an unknown startup failure, without exposing provider output.

## 0.133.9

No changes in this release.

## 0.133.8

No changes in this release.

## 0.133.7

No changes in this release.

## 0.133.6

No changes in this release.

## 0.133.5

No changes in this release.

## 0.133.4

No changes in this release.

## 0.133.3

No changes in this release.

## 0.133.2

No changes in this release.

## 0.133.1

No changes in this release.

## 0.133.0

### Minor Changes

- 1e554e4: Precompute documentation search at build time and load the corpus and compact index only when needed. Search results and scoring are unchanged. Documentation data now lives in two digest-checked files beside each module or bundle; normal packages, plugins and installers include them automatically. Custom integrations that copy or bundle an executable alone must also carry its matching `docs-bundle.bin` and `docs-index.bin` files.

## 0.132.7

No changes in this release.

## 0.132.6

No changes in this release.

## 0.132.5

No changes in this release.

## 0.132.4

No changes in this release.

## 0.132.3

No changes in this release.

## 0.132.2

No changes in this release.

## 0.132.1

No changes in this release.

## 0.132.0

No changes in this release.

## 0.131.6

No changes in this release.

## 0.131.5

No changes in this release.

## 0.131.4

No changes in this release.

## 0.131.3

No changes in this release.

## 0.131.2

No changes in this release.

## 0.131.1

No changes in this release.

## 0.131.0

No changes in this release.

## 0.130.2

No changes in this release.

## 0.130.1

No changes in this release.

## 0.130.0

No changes in this release.

## 0.129.9

No changes in this release.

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

No changes in this release.

## 0.129.2

No changes in this release.

## 0.129.1

No changes in this release.

## 0.129.0

### Minor Changes

- cf5d83e: Require Node 22.13 or later for the Jcode connector (23.4 or later on Node 23). Cursor credential mirrors now contain only the three values used by Jcode, instead of copying the entire editor-state database into every seat. Read-only SQLite queries include committed WAL updates; private atomic publication, login rotation and removal are preserved. Existing full mirrors are replaced when their seats next launch. Provider selection and external-auth consent are unchanged.

## 0.128.7

### Patch Changes

- 7e34db3: Report the Cotal release loaded by Codex's HTTP MCP server and Jcode's stdio MCP bridge in standard `serverInfo.version`, instead of `0.0.0`. The value comes from the bundled release, not a CLI installed on disk; updating files does not change the version reported by an already-running process.

## 0.128.6

No changes in this release.

## 0.128.5

No changes in this release.

## 0.128.4

No changes in this release.

## 0.128.3

No changes in this release.

## 0.128.2

No changes in this release.

## 0.128.1

No changes in this release.

## 0.128.0

No changes in this release.

## 0.127.5

No changes in this release.

## 0.127.4

No changes in this release.

## 0.127.3

No changes in this release.

## 0.127.2

### Patch Changes

- 2143556: Keep timed-out soft interrupts reserved during the native busy turn and recognize a late positive reply only for that request on the same connection. This prevents a queued-turn fallback from submitting the same accepted message again. Correlated refusals still use the fallback, unknown outcomes remain owed, and acknowledgements stay tied to successful turn completion.

## 0.127.1

No changes in this release.

## 0.127.0

### Patch Changes

- 2feda8b: Reconnect only the private Harness API client when queued-message acknowledgement times out during an attached Jcode TUI's running tool. Preserve the tool when the same bridge reconnects within the bounded window, and name the cause in the terminal diagnostic if recovery fails and ends the seat.

## 0.126.3

No changes in this release.

## 0.126.2

No changes in this release.

## 0.126.1

No changes in this release.

## 0.126.0

No changes in this release.

## 0.125.0

No changes in this release.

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

No changes in this release.

## 0.121.7

No changes in this release.

## 0.121.6

No changes in this release.

## 0.121.5

### Patch Changes

- 2a39a6b: Preserve safe startup categories for Jcode readiness authentication refusals and failed provider requests in native workflow diagnostics without exposing provider output.

## 0.121.4

No changes in this release.

## 0.121.3

No changes in this release.

## 0.121.2

### Patch Changes

- 1a32c3c: Retain SIGINT and SIGTERM in the host's final shutdown diagnostic so a pty manager can name the received signal without inventing its sender.
- 758f03d: Name an OpenAI-compatible model-not-found refusal during Jcode startup even when the harness wraps it as an internal error. Keep provider output private.

## 0.121.1

No changes in this release.

## 0.121.0

No changes in this release.

## 0.120.2

No changes in this release.

## 0.120.1

No changes in this release.

## 0.120.0

No changes in this release.

## 0.119.5

No changes in this release.

## 0.119.4

No changes in this release.

## 0.119.3

No changes in this release.

## 0.119.2

No changes in this release.

## 0.119.1

### Patch Changes

- 9f32677: Clarify that a timed-out channel publish has an unknown outcome and that a disconnected send or yield refused before submission was not sent. Keep the Jcode user-auth tool catalog aligned with the host's capability gates without exposing credentials.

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

No changes in this release.

## 0.116.5

No changes in this release.

## 0.116.4

No changes in this release.

## 0.116.3

No changes in this release.

## 0.116.2

No changes in this release.

## 0.116.1

### Patch Changes

- 802bb9d: Keep accepted role requests owned with native in-progress acknowledgements while Jcode turns run, and release unacknowledged batches on failure or shutdown.

## 0.116.0

### Minor Changes

- 50ee624: Cut what an idle seat costs its host, with stock build and runtime mechanisms.
  
  Every connector bundle that loads into a long-running process now ships as one-byte text. V8 holds a
  string at one byte per character only while every character is Latin-1, and a single character above
  U+00FF made each 5 MB bundle two-byte for the life of the process. The characters were em dashes and
  arrows in comments, so the bundles are built with esbuild's `--minify-whitespace`, which drops
  comments and the parentheses around a single arrow parameter, and keeps every identifier. Anything
  matching text in a built bundle sees the second part: `(e) => f(e)` now reads `e=>f(e)`. `pnpm smoke:connector-bundle-text` reads the 19 built bundles
  and fails on any character above U+00FF. Stack-trace frames keep their function names and their line
  and column numbers move, because the bundle is now fewer, longer lines.
  
  The Claude Code connector's seat is launched through a new entry, `dist/seat.cjs`, which enables
  Node's module compile cache in `~/.cotal/compile-cache` and then loads `dist/mcp.cjs`. Node's cache
  covers modules compiled after it is enabled, so the entry has to sit in front of the bundle. The
  directory is created 0700 like the rest of `~/.cotal`, whatever the launching umask was. A cache
  that cannot be opened prints one line and the seat serves without it,
  `NODE_DISABLE_COMPILE_CACHE=1` turns it off, and `NODE_COMPILE_CACHE` takes precedence and is left
  alone. `dist/mcp.cjs` remains the library entry (`@cotal-ai/connector-claude-code/mcp`) and still
  serves when run directly.
  
  The declared Node floor rises from 22 to 22.10, which is where `module.flushCompileCache()` lands,
  and every package's `engines.node` now says so. The `cotal` binary checks it at its front door and
  refuses an older runtime with the floor, the running version and the repair for how it was
  installed; the seat entry refuses before its first cache call, so an old Node gets one sentence
  rather than a `TypeError`; and the installer compares the minor version, so a host whose own Node is
  22.9 gets the pinned Node downloaded and verified instead. `node dist/mcp.cjs` still serves on an
  older runtime. Operators moving a host read
  [the upgrade note](https://github.com/Cotal-AI/Cotal/blob/main/docs/UPGRADING.md).
  
  Measured on one idle seat per arm, Node v22.23.2, paired and read at 160 s and 600 s: 41.9 MiB USS
  on the stock bundle, 35.2 with one-byte text, 26.3 with the seat entry's compile cache as well.

## 0.115.4

No changes in this release.

## 0.115.3

No changes in this release.

## 0.115.2

No changes in this release.

## 0.115.1

No changes in this release.

## 0.115.0

### Patch Changes

- d1df021: Wake Jcode seats for focus-mode channel mentions with a pull-only hint, including mentions received during a busy turn.

## 0.114.1

No changes in this release.

## 0.114.0

No changes in this release.

## 0.113.3

No changes in this release.

## 0.113.2

No changes in this release.

## 0.113.1

No changes in this release.

## 0.113.0

No changes in this release.

## 0.112.0

No changes in this release.

## 0.111.1

No changes in this release.

## 0.111.0

No changes in this release.

## 0.110.0

No changes in this release.

## 0.109.25

No changes in this release.

## 0.109.24

No changes in this release.

## 0.109.23

No changes in this release.

## 0.109.22

### Patch Changes

- 1622722: Keep workflow turns active across presence-only status updates and finish the previous Jcode turn boundary before accepting another goal, preserving explicit yield outcomes and notes.

## 0.109.21

No changes in this release.

## 0.109.20

No changes in this release.

## 0.109.19

No changes in this release.

## 0.109.18

No changes in this release.

## 0.109.17

No changes in this release.

## 0.109.16

No changes in this release.

## 0.109.15

No changes in this release.

## 0.109.14

No changes in this release.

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

No changes in this release.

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

No changes in this release.

## 0.108.1

No changes in this release.

## 0.108.0

No changes in this release.

## 0.107.0

No changes in this release.

## 0.106.1

No changes in this release.

## 0.106.0

No changes in this release.

## 0.105.1

No changes in this release.

## 0.105.0

No changes in this release.

## 0.104.2

No changes in this release.

## 0.104.1

No changes in this release.

## 0.104.0

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.

## 0.103.4

No changes in this release.

## 0.103.3

No changes in this release.

## 0.103.2

No changes in this release.

## 0.103.1

No changes in this release.

## 0.103.0

No changes in this release.

## 0.102.0

No changes in this release.

## 0.101.7

No changes in this release.

## 0.101.6

No changes in this release.

## 0.101.5

No changes in this release.

## 0.101.4

No changes in this release.

## 0.101.3

No changes in this release.

## 0.101.2

No changes in this release.

## 0.101.1

No changes in this release.

## 0.101.0

No changes in this release.

## 0.100.2

No changes in this release.

## 0.100.1

No changes in this release.

## 0.100.0

No changes in this release.

## 0.99.3

No changes in this release.

## 0.99.2

No changes in this release.

## 0.99.1

No changes in this release.

## 0.99.0

No changes in this release.

## 0.98.0

No changes in this release.

## 0.97.1

No changes in this release.

## 0.97.0

No changes in this release.

## 0.96.1

No changes in this release.

## 0.96.0

No changes in this release.

## 0.95.2

No changes in this release.

## 0.95.1

No changes in this release.

## 0.95.0

No changes in this release.

## 0.94.7

No changes in this release.

## 0.94.6

No changes in this release.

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

No changes in this release.

## 0.93.0

No changes in this release.

## 0.92.2

No changes in this release.

## 0.92.1

No changes in this release.

## 0.92.0

### Patch Changes

- ab2acc8: Tell every agent where to talk when it joins. A fresh agent can start on no channel, so the Claude Code, Codex, Jcode, OpenCode and Hermes startup text now says how to find its team's channel with `cotal_channels` and `cotal_join`, to use `cotal_dm` for one peer and `cotal_anycast` for a role, and to post on `#announce` only for a deliberate space-wide notice. OpenCode and Hermes previously carried no channel guidance at all. This is guidance only: no grant, subscription, mention or wake behaviour changes.

## 0.91.0

### Patch Changes

- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.

## 0.90.1

## 0.90.0

## 0.89.0

## 0.88.0

## 0.87.0

### Patch Changes

- af82e8d: A seat's launch-material directory (`cotal-launch-*` in the OS temp dir, holding the broker URL, the creds path and the control token) is now removed when the seat's process exits. Before this change a Claude seat left it behind after `cotal stop`, while the persona file and control socket of the same launch were removed. `materialEnv` in `@cotal-ai/connector-core` now takes the launch's artifact array as a second, required argument and appends the material's private directory to it, and every connector returns that array on `LaunchSpec.artifacts`, so the manager, the pty runtime and the foreground `cotal spawn` remove it the way they remove a persona file. Each connector now writes the material after its last refusal, so a refused launch leaves no material file behind. The second material file the Hermes launcher writes for its gateway child is not covered by this change.

## 0.86.0

## 0.85.0

## 0.84.0

## 0.83.0

## 0.82.2

## 0.82.1

## 0.82.0

### Patch Changes

- 8e5be08: A Jcode seat now passes its pre-join readiness proof when Jcode calls `cotal_orientation` through its deferred `mcp_call` tool. The proof matched only the completed tool's name, which is `mcp_call` on that path, so both readiness turns missed it and the seat exited without joining. The host now reads the call's streamed arguments and counts an `mcp_call` only when it names server `cotal` and tool `cotal_orientation`, and only for the `mcp_call` completion of that same call: a completion under another name, or a later call that reuses its id, does not count. An orientation call that fails or returns an MCP error result no longer counts on either path.

## 0.81.1

## 0.81.0

## 0.80.0

### Minor Changes

- fded3ab: A seat never leaves the mesh because its event plane stopped, and the plane comes back on its own. The emitter holder re-establishes the plane at once after any failure, then every second while it stays down, by a fresh start that replaces the emitter: it reopens the write-ahead log, settles any pending frame, and builds the connector's mapper from the run the log has open before reading on. A turn that ends while the plane is down keeps its terminal, as does one whose terminal's own log write failed, and the re-establish closes that run with it once it has read on; every turn that ends during one outage keeps its own terminal, placed on the last turn the source had begun at the position the terminal was reported at (a turn the mapper opens no run for takes its terminal and publishes nothing, and a repeated terminal replaces nothing), a terminal is owed to its run until the frame carrying it freezes, a terminal reported with the plane up goes to the emitter at the hook too so a flush still reading when the next prompt lands closes the turn with its own terminal, and when the next prompt was already written before the plane came back the failure is published in place of the finish that prompt would have synthesized, in a frame of the failed run and ahead of the next run's first. The mapper contract gains `{ turn: true }` for a record that begins a turn and opens no run. `DurableSource` gains `end()`, the cursor after the last complete record as of the call, which every connector's source implements; the holder's hooks gain `sourceEnd`, `closeRun` returns a promise that resolves once that position is read (the Claude Code hook awaits it before replying), and the emitter takes a `ReportedTerminal` through `queueTerminal`, with `waitingTerminals`, `takeOwed`, `unsettled` and `seedLastTurn` beside it. The wait between attempts is fixed: it neither doubles nor caps, so the plane is back within a second of the fault clearing. The pi adapter's start factory, re-entered by the re-establish, checks the native file instead of reading an acknowledged cursor as a vanished file, and seeds its mapper from the pending frame. A transcript line that is not a record is stepped over and reported on every connector, the jcode journal wrapper included, and one written past the position a terminal was reported at does not hold that terminal: it is placed after the records before it, as is a terminal reported past a record no read answers, such as an OpenCode part still filling when its turn died, which used to hold the turn end reading the session without end; the OpenCode source now reads every record at or before the end reported at a turn end as settled, so that part no longer stops the turns after it from publishing. A terminal reported while the very first start is still waiting on the broker reaches the emitter before its first read, where it used to be queued behind the flush that read past it and close the next turn. On a space that requires events the seat used to exit with code 1 instead; for Claude Code that exit was the "MCP server cotal has disconnected" banner, and Claude Code restarted the server on the next tool call. The `eventPlaneStopped` sink no longer takes `required` or `stopSeat`, the holder's `onError` receives the delay before the next re-establish (`0` for at once) and `retryMs` is that fixed wait, the Claude and OpenCode mappers take `resumeRunId`, and a reported unreadable-line reason carries no text from the record itself.

## 0.79.0

## 0.78.1

## 0.78.0

## 0.77.1

### Patch Changes

- a1948eb: The Codex and Jcode hosts now arm the event plane when the session's registration requires events, even without `COTAL_EVENTS`. They used to read only that flag, so a hand-driven user-mode launch with `COTAL_EVENTS_REQUIRED=1`, or a custom launcher that passed `eventsRequired` with events opted out, ran with no event plane and the required-events policy never applied. The Claude, OpenCode, Codex, Jcode and Pi launches that carry `eventsRequired` now also set `COTAL_EVENTS` and the workspace root when the launcher passed `events: false`, so the armed session has a place for its event log. Both decisions go through `launchArmsEvents` and `eventPlaneArmed` in `@cotal-ai/connector-core`; an OpenCode 2.x session still reads only `COTAL_EVENTS`.

## 0.77.0

## 0.76.0

## 0.75.0

## 0.74.0

### Patch Changes

- ad81083: The connector on/off flags `COTAL_CHANNEL`, `COTAL_EVENTS`, `COTAL_EVENTS_REQUIRED`, `COTAL_CODEX_TUI` and `COTAL_JCODE_TUI` now share one parser in `@cotal-ai/connector-core`. It accepts `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off` in any case, treats an unset or blank value as unset, and refuses anything else at startup with an error naming the variable and the value. Before, each connector kept its own copy and read any other value, such as `enabled`, `2` or `y`, as off without a word. The OpenCode 2.x adapter now refuses `COTAL_EVENTS=true` the same way it refuses `COTAL_EVENTS=1`, where before only `1` was refused.

## 0.73.0

## 0.72.1

## 0.72.0

## 0.71.0

### Patch Changes

- b9daf53: A whitespace-only `model` or `variant` is now refused everywhere a launch selector enters: a persona file's `model:`/`variant:` when it loads or is saved, `cotal spawn --model`, a manifest agent's `model`/`variant`, and every launch the manager admits, including a direct `Manager.startAgent` call. Before, the same blank value was dropped by the manager, rendered into the harness command and environment by the `claude`, `codex` and `opencode` connectors, and refused only by `jcode`, so one persona launched differently depending on who started it. The manager no longer coerces a blank model to absent, and the `jcode` connector no longer carries its own blank-variant check.

## 0.70.2

## 0.70.1

## 0.70.0

### Minor Changes

- 76113ce: `AguiEmitterHolder` now takes its hooks as one named object after the emitter factory, `new AguiEmitterHolder(startEmitter, { onError, onRunClosed, waitLive, runMeta })`, typed by the exported `AguiEmitterHolderHooks`, where only `onError` is required. Before, the four hooks were positional, and a `runMeta` provider passed third was accepted as `onRunClosed`: it typechecked, ran after the run had already closed, and its metadata was dropped with no error. A caller no longer fills earlier slots with `undefined` to reach a later hook. The Claude Code, Codex, jcode, OpenCode and pi connectors pass their hooks by name, with no change in behavior.

### Patch Changes

- 95788eb: A seat whose AG-UI event plane stops for good now follows the space's policy on every connector. On a space that requires events the seat stops, where Pi, Claude Code and OpenCode used to keep it running without events. On any other space the seat keeps running and its log records `AG-UI emitter stopped`, where Jcode used to stop the seat and refuse further turns. Codex no longer rebuilds a stopped plane at its next turn boundary on any space, and it now waits for the mesh before starting its emitter, as the other connectors do. The rule is `eventPlaneStopped` in connector-core, which each connector passes its log sink and its stop hook.

## 0.69.0

## 0.68.0

### Minor Changes

- 585fdb2: Connectors launch on the model and variant their launcher resolved. `LaunchOpts.model` and `LaunchOpts.variant` are now the launcher's resolved values (the flag, else the agent file's `model:` / `variant:`), and every connector renders them as given instead of reading the agent file again in `buildLaunch`. Before, a model the launcher did not resolve was taken from a later read of a file that could have changed since, so the seat could run a model the launcher never checked or recorded, and a supervised restart re-read it each time. The in-session config takes the model and variant from `COTAL_MODEL` / `COTAL_VARIANT` only, so the card and the orientation pin no longer report a model the seat was not launched on. The Hermes connector no longer falls back to `HERMES_MODEL` from the spawning process, including one `spawn.env` forwards; set the model with `--model` or the persona's `model:`. Code that calls `buildLaunch` directly must pass `model` and `variant` itself.

### Patch Changes

- a96f1c6: A jcode seat now marks a run turn as shown once the Harness accepts the message that carries it, instead of after the whole host turn ends. A `cotal_yield` made during that turn used to be refused with "no turn is active — nothing to yield", and the run then recorded `done` where the seat had said `blocked` or `handoff`. A send the Harness never acknowledges, or one whose acknowledgement cannot be attributed to it, leaves the run turn unshown so the next turn carries it again. A peer message queued behind such a send now waits for that turn to end instead of being written into the session and delivered a second time later.

## 0.67.0

## 0.66.1

## 0.66.0

### Patch Changes

- 84cead6: A foreground `cotal spawn` on an open mesh now publishes its AG-UI events. The launch passed the seat no id, so its endpoint made up a random actor for each process and the event emitter refused to start with `events are not available for a session with a self-minted identity`. The seat's Graph stayed empty although the spawn had succeeded. The foreground launcher now allocates an id on an open mesh, as the manager already does for detached seats, so this works for every connector with an event plane. The Jcode connector used to work around this by itself, using the seat name as its actor on an open mesh. That workaround is gone, and an open-mesh Jcode seat now gets the allocated id like every other seat.

## 0.65.0

## 0.64.0

## 0.63.0

## 0.62.0

## 0.61.0

## 0.60.0

### Patch Changes

- 74cb5a0: A Jcode seat that ends on a second private Harness disconnect, or on a recovery that fails, now names the Harness error its last failed turn reported on that final connector line as `last turn error: <message>`, when no turn has succeeded since. A turn the TUI owns counts both ways: its error is kept, and its success clears it. On a failed recovery the line reads `private Harness connection closed and recovery failed; last turn error: <message>; recovery error: <message>`, with the turn error first because the manager keeps only the first 240 characters of the line. The manager's `seat reaped:` line carries only the seat's last connector line, so a seat that died after a provider error used to be reaped with `private Harness connection closed after its one recovery attempt` alone, and finding the error meant reading the seat's private connector log.

## 0.59.0

### Patch Changes

- e8b54de: The provider-disconnect and permanent-refusal smokes now give each bridge-recovery step the host's own 60 second recovery window, read from the host source instead of copied. They used to allow 20 seconds per step, so a loaded CI runner could red the first replacement attach while the host was still inside its window. Host behaviour is unchanged.
- 569cb6f: The Jcode connector checks a resumed session's counts by how they are spelled, the way Jcode reads a u64: a count written with a fraction or an exponent (`1e20`, `1.0`) or as `-0` is refused before the seat launches instead of being forked as a number Jcode cannot load, and every other number is copied into the fork byte for byte. A source whose title is longer than the 1024 characters the manager records with the fork is refused before launch by name, rather than forking and leaving the seat's provenance off its resume document.
- 569cb6f: The Jcode connector accepts `cotal spawn --resume <id>`. It forks the named session from the operator's Jcode home into the seat's private home before the seat's instance starts: a new session id whose parent is the source, carrying the source's messages, compaction state, system prompt and model. The source files are only read. A session with no readable transcript, or with a message, content block or compaction state that does not match Jcode's schema, is refused before the seat launches, naming the field. A live source is read until two reads agree and its journal is newer than its snapshot, so a checkpoint caught mid-way is neither lost nor applied twice. A seat relaunched under the same name continues its fork without reading the source again, and a first launch that fails after forking still briefs the seat on its next launch.
- b4c69bf: A seat whose turn died on a harness-reported error now shows it on every operator surface. A Jcode seat relays the Harness error code, such as a provider `rate_limit`, as its presence `condition`, both for a turn the host drives and for one the TUI owns. `cotal ps` now carries that condition: the human row reads `waiting (rate_limit)` and `--json` rows include the `condition` object, alongside the roster, `cotal status` and `cotal endpoints`. The next turn clears the condition when it starts. Before, the seat read a bare `waiting` and the error was recorded only in its private connector log.

  Presence gains an optional `activeAt`: the epoch ms of the last work event the harness reported, carried on the next heartbeat. A Jcode seat records every token and tool event of its session there. `cotal ps`, `cotal status`, `cotal endpoints` and `cotal_roster` now print a condition with its age and the age of the last work event, such as `waiting (rate_limit for 40m) · active 40m ago`, and `cotal ps --json` rows carry `activeAt`. A turn that stopped advancing while its process keeps heartbeating no longer reads like one that is still working.

- 569cb6f: A `--resume` seat's fork provenance is recorded on the manager. `LaunchSpec` gains `resumeRecordPath`, where a connector whose seat forks after launch has it record the source session id, the source title and a SHA-256 of the transcript it read; the Hermes and Jcode connectors declare it. The manager reads that record once the seat has written it, keeps it on the seat's resume document (an optional `resumed` field, so earlier documents still resume), and adds a `resume` object to the `ps`/`inspect` row (manager cluster revision 20). `cotal ps --wide` prints `forked from <id>` with the title and hash, and the Hermes and Jcode seats print the same facts when they fork. The Jcode fork now carries a count above 2^53 byte for byte instead of rounding it, refuses a count outside the u64 range by name, and refuses a fork record that is not an object by name.

## 0.58.0

### Patch Changes

- 7e1bc61: Wait for the observed post-join kickoff turn boundary in the provider-disconnect smoke fixture. Presence alone can precede that boundary, routing the test marker through a soft interrupt instead of the intended ordinary-turn disconnect trigger. Add a delayed-turn mutation and restored native checks. Connector behavior is unchanged.

## 0.57.0

### Patch Changes

- e7c702a: The jcode connector now reports the provider route serving a seat's model to presence, and `cotal ps --wide`/`--json` surface it as `provider`.
- ad809a2: Keep Jcode seats alive when session checkpoints interrupt tool observations or temporarily remove the journal. Validate the session snapshot, preserve pending journal reads, restore tool brackets from the event WAL, and publish explicit discontinuities without weakening event validation.

## 0.56.1

### Patch Changes

- 6b76946: A seat resumed from a preservation cut backfills its channels from the chat stream sequence its prior incarnation had reached instead of replaying the whole retained window.

## 0.56.0

## 0.55.0

### Patch Changes

- 40e7428: Give a Jcode seat launched with no spawn `--prompt` a scheduled turn after join: the post-join notice is now delivered as the seat's first driven turn instead of a no-reply append, so a persona subscribed to nothing is never parked on an unread append.
- 67bbcc5: Report a Jcode session-journal fold as a terminal event without stopping the seat.
- d284ee6: A manifest or spawn prompt on a connector that cannot deliver one is refused at preflight (including `up -f --dry-run`), at spawn and in the manager, the way an unsupported model variant is: connectors now declare `supportsPrompt`, and claude, opencode, codex, jcode and pi declare it; hermes keeps its launch-time throw as the second line of defence.

## 0.54.0

## 0.53.0

## 0.52.1

## 0.52.0

### Patch Changes

- 9269fc2: Keep a jcode seat with events enabled alive through a mesh rebuild window. Previously an event
  flush or run close that ran while the endpoint was reconnecting read `max_payload` off a connection
  that was not there, and the seat exited 1 with `AG-UI emitter stopped: ... max_payload is only
known while connected`. `AguiEmitterHolder` takes an optional `waitLive` hook that a queued step
  awaits before it measures and publishes. The jcode host waits on both the Cotal bind and the raw
  transport, so the queued records publish in order once the connection is live, with none dropped or
  duplicated. A seat stopped during the outage still exits, and its unpublished records stay in
  the journal behind the stored cursor. Every other emitter failure stays terminal. Connectors that do
  not pass the hook behave as before. Fixes #1868.
- 40edfa9: Refuse a jcode seat whose stored `sessions/` directory exists but cannot be written before the
  harness is asked for a session. The harness accepts `create_session` on such a directory and dies
  only while persisting the session during the first turn, which rendered as `startup failed
(unknown)`. The refusal carries the fixed `sessions_unwritable` startup code with the directory
  path and the errno, and never repairs or widens the permissions itself. A missing `sessions/`
  directory stays a first launch. Refs #1538.

## 0.51.0

### Minor Changes

- 64d723e: Enable the AG-UI event plane by default for connectors that publish one. Operators and peer spawns
  can opt out explicitly, while connectors without an event plane refuse unless that opt-out is set.
- ec28dce: Add a durable AG-UI event plane for Jcode seats, backed by the native session journal and enabled through `cotal spawn --events`.
- ec8649b: Preserve the closed required-events registration policy and enforce it across discovery, launch,
  grant coverage, direct connector sessions, and trusted upgrades of existing manual registrations.

## 0.50.1

## 0.50.0

### Minor Changes

- cca2020: Keep the Jcode tool relay socket out of the shared temp directory, and contain self-test cleanups

  The Jcode connector placed its control socket at the top level of `/tmp`. Anything that empties
  that directory, a distribution's periodic cleaner or a self-test whose recursive cleanup escaped
  its own root, unlinked the control path of every live seat at once. The hosts kept listening on
  the now-nameless inodes, so every `cotal_*` call from those sessions failed with `connect ENOENT`,
  and the only recovery was a respawn, which discards the session's context.

  The socket now lives in a per-launch owner-only directory the host creates and removes with the
  launch, so a top-level sweep does not reach it. A host whose socket path disappears anyway
  re-binds at the same path within a poll interval and records it in the seat's private log, so a
  deletion costs a reconnect instead of a respawn.

  The escape that triggered it is closed at its own end too. A self-test's recursive cleanup may now
  only remove the exact path its `mkdtemp` returned, and only where that path resolves strictly
  beneath the base it was created in. A cleanup handed anything else refuses and exits 2 rather than
  deleting, so a mutant that makes a directory helper return a parent can no longer reach another
  process's files. That rule lives in `scripts/mutation-command-safety.mjs`, next to the existing rule
  bounding what a mutation config may execute: both bound what a config taken from disk can reach.

### Patch Changes

- 7875182: A Jcode seat whose soft interrupts time out now keeps consuming its queue, and stops reporting itself healthy while it is not.

  Peer messages that arrive while a Jcode session is busy are handed to it mid-turn. When that handoff got no reply, nothing else ever looked at the queue: it was served only by a new message arriving or the session going idle, and on a busy seat neither has to happen. Messages piled up behind a seat that was working normally and answering direct questions, and the seat was indistinguishable from a wedged one. Measured on a live seat: 27 messages held for 13.8 hours.

  A seat now serves its own queue on a schedule rather than waiting for an event. If the mid-turn handoff stops answering, the queued messages are delivered as an ordinary turn instead, which needs no reply from it, so they arrive late rather than never. Nothing is dropped and nothing is delivered twice.

  `cotal_connection_status` also stops calling such a seat `ready`. A bound session with a live transport whose queued messages have made no progress for ten minutes now reports `stalled`, alongside how long the queue has gone without committing anything, and `cotal_reconnect` says plainly when rebuilding the connection did not deliver them, instead of answering with a bare success over an untouched queue.

## 0.49.0

### Minor Changes

- 36d1779: Issued authority and run admission (SPEC 13.15, 14.8). A static credential is now an issuance: the issuer records its permission ceiling as evidence under a fresh generation before the material exists, its endpoint rows ride the versioned `ep.v1` rail with that generation pinned beside the caller triple, and a connected client reads its generation from an issuer-written accepted row. A hosted workflow run is admitted under the starting caller's resolved ceiling, recorded once per run in a dedicated admission store the driver cannot write, checked before every channel effect (wait open, fetch, recorded re-read, conclave writes), and revoked by an independent create-only marker that ends open waits at their next poll and refuses resume, takeover and reconcile. `run-start` on the legacy rail is refused with `permission-denied` and the `ai.cotal.ep.unbound-caller-authority` detail. `cotal run start --local` takes `--admit-read` and `--admit-publish` (required) and `cotal run revoke <runId> --local --by <who> --reason <text>` writes the marker. Three new per-space stores (`cotal_issued_`, `cotal_accepted_`, `cotal_admission_`), immutable at the broker: the admission and accepted stores are write-once per key, the evidence store is append-only and read first-on-key, and all three refuse rollup headers, message deletes and purges, so a holder of its own key row can neither widen nor erase what was recorded. Two new one-shot profiles (`issuer`, `run-admitter`), an admission read on the run mediator and operator profiles, and `COTAL_ACCEPTED_TOKEN` on every connector's spawn environment. Breaking pre-1.0 authority change.

### Patch Changes

- 4826da2: Start a Jcode seat whose private home has an empty `sessions/` directory instead of dying as
  `startup failed (unknown)`. The connector skips the panicking list call when that directory is
  empty, redials after any listing death, and names the panic text and sessions path when recovery
  cannot create a session.
- cd74517: Prove Jcode pre-join readiness on the orientation `tool_done` event as it arrives. A seat that
  already called `cotal_orientation` now joins even when that proof turn stays open. The timeout
  outcome names whether the call was observed, and teardown no longer kills a functional session
  just because `turn_done` is still outstanding.
- 61d08ab: Verify the active Jcode model and provider route before applying `--variant`. A route that accepts
  reasoning effort still receives the requested tier before its first turn. A route without that
  capability now fails with an explicit unsupported-capability diagnostic instead of a tier refusal.

## 0.48.2

### Patch Changes

- Prove pre-join readiness on the orientation `tool_done` event as it arrives, without waiting for
  `turn_done`. A seat that already called `cotal_orientation` and then kept working used to be
  killed at the bound because the Harness `run()` promise only resolves when the turn ends. The
  timeout line now names whether that call was observed. Teardown still destroys a seat that never
  called the tool; it no longer destroys a functional session solely because the proof turn is
  still open.

- 102da9b: Keep a Jcode seat alive when the model is busy at post-join, and retain its startup prompt until the Harness request is invoked.

  The post-join mesh notice is sent with `noReply: true`, which routes through `requestOk` and
  throws when the harness answers with an error frame. A model still busy at that moment refused
  the notice and took the whole launch down, leaving a seat that had joined and then died. The
  notice is now sent inside a try/catch that records the failure to the seat's connector log and
  carries on, so a refused notice costs the notice and not the session. `noReply` stays on it: the
  readiness assertion binds the request frame, which the harness logs before it replies.

  The spawn kickoff is now owned from startup until the `turnClient.run(...)` invocation boundary.
  If either pre-send guard finds the resumed session busy or reconnecting, the kickoff remains pending
  and the idle or recovered bridge drives it without needing an inbox wake. Its composition stays the
  same as the old override path: channel briefing first when needed, then the kickoff, then any pending
  run-turn text; automatic inbox traffic is not folded into or acknowledged by the kickoff turn. The
  kickoff is consumed immediately before `run(...)`, so a post-dispatch close never causes a guessed
  retry. The SDK resolves its acceptance wait on acknowledgement, timeout, and close, so exactly-once
  model execution after an ambiguous dispatch cannot be established locally; stronger guarantees
  require protocol deduplication or confirmation by effect.

  Preserve the deferred automatic-inbox wake across the kickoff, so ordinary `dnd` traffic buffered
  before startup reaches the following turn without another message. Quiet traffic stays pull-only.
  Recovery tests now hold a steering acknowledgement across a native state change, exercise an error
  followed by a connection close, and report a missing kickoff through its named assertion.

  Also repairs two shared jcode smoke guards that were latently broken and are only selected once
  a change touches this suite:

  - `jcode-model-refusals.json` declared a persistence mutation whose named red sat behind an
    earlier connector-log assertion, so it could never print. Removing the one shared write stops
    every diagnostic being persisted, so that mutation now names the first cell it actually
    reddens, and a second, narrower mutation drops only the startup fatal line's persistence while
    leaving its stderr copy, which is what proves the original per-seat claim.
  - `provider readiness refusal names its code and rejected model parameter` matched the provider
    code and rejected model id anywhere in the host's stderr. The pre-join readiness diagnostic
    already contains both, so the cell passed with the classified render removed and could not show
    the suite reached it. It now also requires the classified line in the seat's connector log.

## 0.48.1

## 0.48.0

## 0.47.1

## 0.47.0

## 0.46.0

## 0.45.0

## 0.44.0

## 0.43.0

### Patch Changes

- d967f76: Bound the Jcode connector's pre-join `cotal_orientation` proof so a heavy persona cannot keep a seat alive and unreachable. A turn that overruns the declared three-minute window now exits `readiness_timeout` instead of working with no mesh presence. That teardown kills the private Jcode tree and discards the in-flight turn; nothing from it is recovered. The connector log still names the gate while the proof is running, and a later outcome line names what happened: proved (with or without a spawn `--prompt`), provider refusal, or timeout. A hang that never returns and never hits the bound has no outcome line.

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

### Patch Changes

- bdef9b5: Treat an unreadable or empty Linux process environment as an unprovable launch identity during Jcode bridge teardown, while continuing to refuse readable environments that lack the launch identity.

## 0.41.3

## 0.41.2

## 0.41.1

## 0.41.0

## 0.40.0

### Minor Changes

- 005aa61: connector-jcode: keep a seat name launchable after the seat is stopped or reaped.

  The short socket alias at `/tmp/jc-<hash>/home` is derived from the seat home, so one seat name
  reuses one path for the life of the machine. A launch handed that path back on teardown while a
  Jcode server the dead lifecycle left running was still using it as its `JCODE_HOME`, that server
  re-created the path as a real directory, and refusing a non-symlink there retired the name for
  good: every later launch of it failed before Jcode started, reporting `(unknown)` and pointing at a
  private log the failure had never reached.

  The alias is now reclaimed rather than refused. Each launch also records its identity nonce and its
  host process in the private home, and the seat's next launch stops the Jcode tree that record names
  once the recorded host is provably gone, so a lifecycle killed without its teardown no longer holds
  the seat's runtime directory for five minutes. A tree whose connector is still alive is left to
  Jcode's own runtime-directory lock. Failures preparing that private state now report a
  `private_state` code instead of `unknown`.

## 0.39.1

## 0.39.0

### Minor Changes

- 34ff272: `cotal run`, the workflow-run operator surface, self-registered by `@cotal-ai/runtime` and composed
  into the `cotal` binary: `start --file <program>` drives a new run on the mesh handler, `resume
<runId> --file <program>` takes an existing run over and drives it to quiescence, `ps` lists an
  endpoint's run records (state, holder, journal high-water, fork lineage), `journal <runId>` prints
  the durable step journal, and `answer <runId> <stepKey> --by <who> [--value <json>]` resolves an
  open checkpoint through the run driver, presenting as the arming holder read back from the
  checkpoint record (resume is holder-bound). One raw connection per invocation against the resolved
  mesh target; the journal's result bound is taken from the broker's own max_payload.

  `docs/workflows.md` gains an "Operating a run" section, the connector docs bundle carries it, and
  every connector folds a workflow steer (`WORKFLOW_STEER`) into its agent instructions beside the
  mesh-first steer, so agents reach for a durable journalled run instead of improvising long
  coordination loops in their own context.

## 0.38.0

### Minor Changes

- 1a330c7: Managed Jcode seats launch on macOS and the BSDs again. Credential mirroring pins each parent
  directory so an ancestor swapped mid-walk cannot redirect a copy, mkdir, or unlink outside the
  private home, and the only pin the connector had was `/dev/fd/<fd>/<name>`, which needs Linux
  procfs traversal, so #1170 bounded managed seats to Linux to keep that guarantee.

  The pin now has a second mechanism with the same contract. macOS and the BSDs pin the parent as the
  process working directory: after `chdir`, a single-component name resolves from that directory's
  inode and no ancestor is walked again, which is the same guarantee `/dev/fd/<fd>/<name>` provides on
  Linux. `chdir` takes a path, so entry is verified rather than trusted: the entered directory's
  inode must equal the inode of the descriptor opened a moment before, which closes the window between
  the two. The previous working directory is restored on every exit, including the refusing ones.

  The Linux path is unchanged. The suite's TOCTOU battery previously stood down to eighteen
  unfailable `check(name, true)` cells off Linux; it now drives all of them on any POSIX platform,
  including the three controls that show the unpinned pattern still deletes and leaks outside the
  home. Two cells cover the working-directory pin's own failure modes.

  Windows is unchanged and still refused before launch: Jcode's released Harness API bridge is a
  Unix-socket surface.

### Patch Changes

- e2cba27: The Jcode MCP bridge entry is written `shared: true`, so the per-seat daemon pools one bridge process and reuses it across sessions. Under `shared: false` every subagent session spawned its own bridge and none stopped before seat teardown, so seats running repeated subagents accumulated bridge processes without bound. Pooling stays inside the seat: the daemon, its home, its socket, and its relay token are all private to the seat.

## 0.37.0

### Minor Changes

- 4feb60d: Jcode credential mirroring pins copy, mkdir, and unlink through one Linux `/dev/fd` parent walk, and names a refusal when that traversal is missing. A managed Jcode seat now launches on Linux only, so a macOS user loses managed seats.

### Patch Changes

- 1cd9e6b: Remove stale Jcode credential mirror files when their allowlisted sources disappear.
- 11be292: Deliver directed peer messages into an active Jcode turn through the recipient session's soft-interrupt queue, committing them only after the containing turn succeeds.
- 0660504: Steer directed Jcode inbound while the Harness session is busy even without a Cotal-owned drive, and publish automatic queue depth and age on presence activity.
- e703873: Report connector harness availability at manager boot and expose resolved binary paths in status.
- 0365fa1: Name Jcode model startup refusals and persist connector diagnostics in each managed seat home.
- d8b6e63: Refuse a `cotal_spawn` model pin the manager did not record, and name the recorded pin on the spawn result and orientation card so a dropped override cannot look like cross-vendor confirmation.

  A Jcode variant-tier refusal now names the requested model pin rather than the session default RuntimeInfo still reports after setModel.

- c11207f: Keep a Jcode mesh seat alive when the first private bridge replacement fails transiently by retrying launch and session attach inside one bounded recovery window, while refusing another launch unless the failed replacement is proven stopped and terminating immediately on permanent SDK refusals.
- b88edd9: Connectors declare `supportsToolListAnnounce` (default-deny). A connection-changing op against a connector that cannot announce a tool-list change fails loud, without naming harnesses in shared code.

## 0.36.0

## 0.35.0

### Minor Changes

- d457d7f: Show each managed seat's model and requested variant in the default `cotal ps` view, and expose Jcode's declared local model catalog without presenting configured effort tiers as provider-verified capabilities.

## 0.34.0

## 0.33.9

## 0.33.8

## 0.33.7

## 0.33.6

## 0.33.5

## 0.33.4

## 0.33.3

## 0.33.2

## 0.33.1

## 0.33.0

## 0.32.0

## 0.31.0

### Minor Changes

- 4ef59c3: A spawned seat now receives a constructed environment (PATH/HOME/locale, the machine-wide COTAL\_\* knobs, connector-declared provider keys) instead of the manager's ambient environment. Host-session markers such as CLAUDE_CODE_CHILD_SESSION no longer leak into seats and silently disable transcript saving. The Claude connector declares CLAUDE_CODE_OAUTH_TOKEN (and the rest of claude's documented credential set) so a container seat still authenticates; spawn.env remains the explicit opt-in for extra names, including a host marker a persona has chosen to receive.

### Patch Changes

- a93ef08: `--variant` now selects a Jcode seat's reasoning effort instead of failing loud.
  The connector declares `supportsModelVariant`, takes the tier from `--variant`
  or a persona's `variant:`, and the host applies it to the session after the
  model and before the seat's first turn — so no turn is ever served at an effort
  nobody chose.

  The tier is validated by Jcode, which owns the per-provider, per-model ladder
  and names the accepted set when it refuses; the connector keeps no copy of it.
  A rejected tier, or a model with no reasoning-effort surface, ends the launch
  rather than clamping to a neighbouring effort. Its public diagnostic is limited
  to the requested tier, effective model, fixed provider code, and a safely parsed
  accepted ladder, never arbitrary downstream error text. Omitting the variant
  keeps Jcode's own configured default.

  The mandatory `cotal_orientation` readiness proof now repeats once when Jcode's first turn ran
  against the pre-MCP tool snapshot. A second absence still refuses the launch; the retry is bounded
  and never advertises an agent whose mesh tools were not proven callable.

## 0.30.2

### Patch Changes

- 8d50f44: The jcode connector now handles macOS and BSD process-exit races during private-instance teardown
  without hiding operational `ps` failures. A failed per-PID inspection is treated as a vanished
  process only after an independent PID probe proves it no longer exists.
- dff171c: connector-jcode: a managed seat no longer updates its own binary

  Jcode's background updater restarts the process tree when it lands a release. That restart
  SIGTERMs the seat's TUI, which is the only connection the Jcode server counts as a client, and
  nothing re-attaches afterwards — so the server's idle reaper shuts the whole seat down five
  minutes later, mid-turn, with `exit code 1, signal 0` and no signal from the manager. The seat's
  version is now the operator's choice at spawn time and cannot change under a running agent.

## 0.30.1

## 0.30.0

### Patch Changes

- 36d23ed: A failed jcode turn is now retried with a growing delay and a give-up budget, instead of instantly
  and forever. A turn's batch is acked only on success, so a failure left the wake count positive and
  the `finally` re-drove the same batch with no pause and no limit, re-paying the full injection to
  the provider on every pass. Retries now start at one second, double to a one-minute ceiling, keep at
  most one timer in flight, and stop after eight consecutive failures with the batch left un-acked so
  it redelivers. A failing seat also reports `waiting` rather than `idle`, because a seat holding an
  un-acked batch and pacing a retry is not idle.
- b282f70: Honor a connector's declared startup readiness window and make Jcode provider launch refusals diagnosable without exposing private harness output.
- b69d2bb: Jcode now relays the advertised `cotal_inbox` `peek` argument while preserving its host-owned
  pull-only inbox scope. `peek: true` shows buffered quiet ambient without clearing it; explicit
  `peek: false` and omitted arguments retain the normal destructive pull.
- 9626206: The jcode connector now owns the full private-instance shutdown path instead of trusting mutable
  SDK registry PIDs. Each launch carries a random launch-bound identity and captures immutable process
  start tokens before teardown; a PID from `servers.json` or `active_pids` is signalled only when it
  matches that launch, so stale records can never kill an unrelated process tree. Shutdown stops the
  bridge first, waits through a bounded quiescence window for late daemon records, and then tears down
  the exact recorded or already-captured launch processes before the host returns.
- a7386cb: Keep a managed Jcode seat alive when a provider failure closes its private Harness API connection
  mid-turn. The connector now leaves the failed turn unacknowledged, makes one private replacement,
  reattaches the same owned session, and then resumes mesh delivery. A failed replacement or a second
  connection loss fails loud instead of retrying bridge launches without bound.
- 3443c57: Stabilize Jcode startup around asynchronous MCP registration: retry the mandatory orientation proof once, preserve loud refusal when it remains unavailable, open the foreground TUI during readiness, and issue the stale-orientation notice only after a completed mesh join.

## 0.29.2

## 0.29.1

## 0.29.0

## 0.28.2

## 0.28.1

## 0.28.0

### Patch Changes

- 5fc753f: A jcode seat now records which provider is actually carrying its model, and refuses a
  provider-prefixed model id at the launch boundary. The connector already refused to join under a
  model label it did not receive, but that guarantee stopped at the model: a seat could be truthfully
  labelled while its traffic was carried by a component nobody named, and `RuntimeInfo` already
  carried the provider and routes in the same response the model check reads. A `provider/model`
  specifier was forwarded verbatim to an endpoint that expects a bare id, so the refusal came back as
  `model_not_found` naming neither the connector nor the prefix; it is now refused where the accepted
  form can be named.
- bd4fb99: A restarted jcode seat now resumes the session it left instead of silently starting blank. The host
  called `createSession` unconditionally, so `cotal stop` followed by `cotal spawn` forked a new
  session and orphaned the existing transcript: the seat came back looking healthy while remembering
  nothing, and the TUI, which is spawned with `--resume`, showed an attaching human the very history
  the agent could not recall. The host now looks for a prior session in the seat's own home and
  attaches it, choosing conservatively: the session must declare this seat's working directory, must
  not be archived, and must carry a non-empty transcript. When nothing is resumable it starts fresh
  and says so, and when it does resume it does not re-send the persona briefing into a transcript that
  already opens with it.

## 0.27.0

### Minor Changes

- 900f630: Add the Jcode Harness API connector with a private managed session, Cotal MCP bridge, and operator documentation.

### Patch Changes

- f982ef2: Use a short private API socket path and copied auth mirror when starting Jcode seats.
