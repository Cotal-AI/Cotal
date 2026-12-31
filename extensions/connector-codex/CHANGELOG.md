# @cotal-ai/connector-codex

## 0.256.0

No changes in this release.

## 0.255.1

No changes in this release.

## 0.255.0

### Patch Changes

- d96da9c: Codex no longer reports a stalled inbox just because a turn spends ten minutes working on a role request.

## 0.254.0

### Minor Changes

- fd9890b: A signed-in person can give Codex an API key on their own computer from a client such as Cotal Cloud, while Codex is signed out there. The client seals the key for that one computer, Codex takes it as its own sign-in, and Cotal keeps no copy. Signing out removes the key again and says first whether Codex uses an account or a key.

### Patch Changes

- 8ad07d6: Cotal's plugin for your own Codex conversations now follows an automatic update of Cotal also when the update couldn't find Codex. The background service brings it to the new version about a minute after it starts and looks again once a day.
- 12795d2: Codex, OpenCode, Pi, Hermes and Jcode agents now report work that goes on after a turn, as Claude Code agents did. `cotal sleep` refuses while a background command or subagent runs, and `--now` still puts the agent to sleep and ends that work. Codex, OpenCode, Pi and Hermes agents with nothing in the background no longer keep a Manager of the background service on its old version.

## 0.253.0

No changes in this release.

## 0.252.0

### Minor Changes

- b210139: `cotal status <agent>` shows the Session ID of the conversation your agent holds, for Claude Code, Codex and Pi. It is the ID that the application itself uses, and it follows a change such as `/clear`. For a sleeping agent it is the conversation that opens when it wakes. Only somebody who may stop the agent sees it. The line is missing when the application can't confirm the ID at that moment, for other applications, and for an agent that still runs with an older version of Cotal.

## 0.251.0

No changes in this release.

## 0.250.2

No changes in this release.

## 0.250.1

### Patch Changes

- 97188a2: When a Codex turn that carried a workflow step ends while the agent's mesh connection is away, the step now ends with that turn: `done`, or `blocked` with the reason. Until now a restart of Codex or the next turn could replace that end before the connection was back, so a failed step ended as `done`, or a finished one with the next turn's failure.
- 37e3cad: In a turn that a person started, a Codex agent can take the messages that wait: `cotal_inbox` without `peek` returns them and clears the ones it returned. Until now it could only peek at them, so messages it had already dealt with came again after the turn.
- c82a845: An idle agent on a host without live rights asks the delivery service for them less and less often, up to five minutes apart, instead of every ten seconds. An agent that lost its channel tags tool doesn't see the tool again while its current rights can't be read.
- 1044409: A workflow step that an agent finishes while its mesh connection is away now ends once the connection is back, with its own result: `done`, `blocked` with the reason, or what the agent yielded itself. Until now that result was sent once and then dropped. The step stayed open until its deadline or took the result of the agent's next turn, and the roster went on showing the agent as working.

## 0.250.0

### Patch Changes

- 0641d5d: Channel posts can link to the earlier message they reply to.
- 4e1c6ca: A workflow step whose Codex agent's app-server dies in the middle of the turn now ends as `blocked`. It reported nothing until its deadline, or a later turn ended it as `done`.
- fe41f28: Ask for a Codex update when the open conversation runs on a Codex without the message queue, such as 0.144.0. `cotal_connect` told you to retry instead, which could never help.

## 0.249.2

No changes in this release.

## 0.249.1

### Patch Changes

- b1acd26: An agent that signs in as a user keeps its file tools and its channel tags tool. In 0.249.0 they left its tool list about five seconds after the start, unless the host had live rights switched on.

## 0.249.0

### Patch Changes

- f7bb81d: A running session updates its available file, spawn and workflow tools when its credential renews.
- f7bb81d: A session can ask for one right and check its own request when the service offers access requests.

## 0.248.0

### Patch Changes

- 889677b: A Claude Code agent without a terminal, the default on Windows, now shows in the roster why a turn failed, such as a used-up quota or a refused sign-in. While Claude Code tries a refused call again, the roster says that too. Until now such an agent looked idle after a failed turn. A Codex turn the provider refuses with HTTP 402 now also reads as a used-up quota or a due payment.
- 7eab1b4: On Ubuntu 24.04, Cotal now shows the one command that lets your Codex run commands in its sandbox, what it allows, and the command that takes it back. You find them on the Codex row of Agent apps before you start an agent, and a refused start says where to look. Cotal never runs them itself.
- 5f056ae: An agent can clear old channel posts from its inbox without reading them: `cotal_inbox` with `discard: "history"`, and `channel` for one channel. The answer shows none of them: it says how many were cleared, names up to five of their channels, and counts what still waits. Direct messages, role requests and new posts stay. The agent's start card now counts old posts apart from new messages, for example `unread: 0 new, 200 history`.

## 0.247.0

### Patch Changes

- 69a2e01: On Linux, an agent that runs Codex without approvals no longer starts on a computer that blocks the user namespaces Codex's sandbox needs, such as a stock Ubuntu 24.04. None of its commands could run there. The launch says so and names what to install. An agent that asks for approvals, and one whose sandbox is `danger-full-access` or `external-sandbox`, starts as before.
- eaab2b1: Codex agents on Windows can run commands in project folders by default. Cotal selects the unelevated filesystem sandbox when no sandbox backend was chosen. Codex then adds access entries to the project folder, to `.git`, `.codex` and `.agents` in it and to the agent's private temporary folder. They stay after the agent has ended. The Codex page says how to remove them.
- f831a90: A Codex or OpenCode chat you connected with `cotal_connect` shows as working while it runs a turn. When a turn fails, the roster names the kind of failure, such as a used-up quota or a refused key, until the next turn starts. Until now it always showed as idle.
- c5faf10: Cotal can remove a standalone Codex installation it installed, and can remove Claude Code on Windows. The app's sign-in, settings, and chats stay.

## 0.246.0

### Patch Changes

- 466435c: A workflow step whose agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason for Codex and OpenCode agents too. A Codex or OpenCode agent reported such a step as `done`, so the workflow went on as if the work had happened. The same holds for the one task of a `once` helper.

## 0.245.0

### Patch Changes

- b3194c9: The roster names the kind of work an agent does. A Codex agent that runs a command shows "shell command" instead of the command, and an agent that waits for an answer shows "question", "input" or "permission".
- 74f55da: The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.

## 0.244.0

### Patch Changes

- 4de45ad: A Codex agent no longer gets the same message a second time after a turn that failed or whose app-server died. Codex keeps the words of such a turn in its thread, so the next turn tells the agent to go on where it stopped. A message is sent again in full only when the thread does not hold it.
- d081414: Connecting a Codex conversation you opened yourself no longer updates the plugins of your Codex. For such a conversation Cotal runs a second Codex server on your Codex home. That server updated Codex's plugins as it started, and so removed the version of a plugin that your open Codex had loaded. Its skill files were then missing until Codex read the skills again. The second server now runs with plugins off.
- 59c2606: A message that an agent has looked at with a `cotal_inbox` peek no longer comes afterwards with the words "an earlier handoff in this session was not confirmed". The broker repeats what waits every minute, and the connector took the peek for a delivery that had failed. This showed most in Codex, where messages wait while a person's own turn runs. The message now says that `cotal_inbox` has shown it already, in every connector but Hermes, which names no delivery count.

## 0.243.1

No changes in this release.

## 0.243.0

No changes in this release.

## 0.242.0

### Patch Changes

- 342f474: After a lost network comes back, agents on your computer reconnect as soon as the Manager that started them is connected again. Before, an agent could wait up to a minute more.
- 3ef65fb: A direct message that an agent read with `cotal_inbox` and `peek` and then answered by its id is not given to it again. Until now it came once more when the running turn was over, marked as an earlier handoff that was not confirmed, and the agent could do the work twice. A message that was only peeked at, or answered without `replyTo`, still comes.
- b1f990c: A Cotal tool that Codex calls in the same response as a shell command runs at once. Codex held the call back until the command returned, so an agent's direct message or status check could hang for as long as the command ran. This holds for agents Cotal starts and for the Codex plugin. To refresh the plugin, run `cotal update` or `cotal setup`.

## 0.241.0

### Patch Changes

- 929af5a: You can stop and take over a retained agent after its capabilities or channel permissions change. A new process starts with the lifecycle's current grant. Seats on a shared host that pins launch permissions still require a matching grant to start again.

## 0.240.0

### Patch Changes

- 035bd87: A Codex agent keeps the messages of its running turn. In a turn longer than a minute, the broker delivered each of them again once a minute, and a role request also went to another agent with the same role, so both worked on it.
  
  The messages that a running turn holds no longer use up the room of the agent's inbox. With 200 of them, each new post or mention was dropped as soon as it arrived.

## 0.239.1

No changes in this release.

## 0.239.0

No changes in this release.

## 0.238.0

### Patch Changes

- a8130b6: On Windows, the app now says before you start an agent that Windows doesn't let your account run Codex agents. The Codex row in **Agent apps** gives the reason and offers **Open Windows Settings**, which opens the page with Developer Mode and changes nothing. Your organization may block this setting. When Cotal can't tell whether Windows allows it, the row says so instead of calling Codex ready.

## 0.237.0

No changes in this release.

## 0.236.1

No changes in this release.

## 0.236.0

No changes in this release.

## 0.235.0

### Minor Changes

- db33f59: Each agent now has its own list of skills, and you can change the list while the agent runs. `cotal library` shows, checks and adds skill packages, and `cotal agent selection <agent>` adds a skill, changes its version, switches it off or chooses an Operating Model. The change takes effect between turns, and Cotal says a skill is gone only when the application's own list no longer shows it. Your own skills stay as they are. An application that cannot change its skills while it runs asks for a restart of the agent. The list survives sleep and restart, so a skill you switched off stays off. `stacks: [coding]` in an agent file keeps working.

## 0.234.0

### Patch Changes

- 58f4b73: On Windows, a Codex agent gets your saved Codex sign-in through a link, and for most accounts Windows allows one only when Developer Mode is on. When Windows confirms that it won't allow the link, Cotal now refuses the agent and says why. A start through the Manager is refused before the agent is created. Before, the agent was created and then ended with `EPERM: operation not permitted, symlink`. Cotal changes no Windows setting. The Codex plugin for your own conversations needs no such link.
  
  A Manager whose agents start on another computer no longer asks its own computer whether Windows allows the sign-in link there. The other computer checks that itself.
- b6c8e19: Starting a Codex agent no longer removes the sign-in in the agent's own Codex folder when `CODEX_HOME` leads to that folder over a link. Before, Cotal compared the two names as text, took them for two folders and deleted `auth.json`.
- fd4f16e: Takes in the published security fixes of the npm packages Cotal uses: MCP SDK 1.32.3, `zod` 4.6.7, `ws` 8.23.4 and `semver` 7.8.6. In Claude Code and Codex, arguments that don't fit the input schema of a `cotal_*` tool are now refused in plain words, such as `Unrecognized key: "owner"`, instead of a JSON list. An agent that was already running shows this after its next start.

## 0.233.0

No changes in this release.

## 0.232.1

### Patch Changes

- 1482b24: A question or request with a long text can be answered from Cotal also when an emoji stands where its title is cut. Before, the title ended in half an emoji and Cotal opened no prompt: Codex cancelled the MCP server's request, Hermes told the model to ask in its reply, and OpenCode asked only in its own dialog.

## 0.232.0

### Minor Changes

- 3e6e932: `cotal_connection_status` reports `eventChannelIssue` when the session's event publisher has failed and has not finished recovering: when the failure was first seen, and the latest reason, cut at 300 characters. Before, the status said `ready` with no sign of it. The field is not a health check, so activity can still go unpublished without it. A structured Claude Code seat does not report it.

## 0.231.0

No changes in this release.

## 0.230.0

### Patch Changes

- 4937159: Tool help on a conversation gateway now names the endpoint tools only when the gateway offers them, and a spawn result gives a check that the connection can make. The gateway marks `cotal_connect` as destructive because a new request can replace a pending one, and marks `cotal_docs`, `cotal_spawn` and `cotal_run` as reaching outside the mesh. With Codex's default approval mode, the personal plugin's `cotal_connect` now asks for approval, as `cotal_send` already does.
- 5a54b0d: `cotal status` is about a quarter of a second faster once the connectors are installed. The CLI and the Manager load a connector's entry without the tool code that only a running agent uses.

## 0.229.1

### Patch Changes

- 4b0d932: Codex permission writes now keep every answered post-send error unresolved until runtime replacement, preserve set-option refusal codes for unsent changes, report taken permissions commands as refused for unsent changes, keep confirmed commands successful and unanswered commands unknown, defer live connector upgrades until admitted setting writes settle, and hold a runtime whose app-server exits before a sent write settles.

## 0.229.0

No changes in this release.

## 0.228.1

### Patch Changes

- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.

## 0.228.0

### Patch Changes

- 5e2b8be: Codex threads list the `permissions` command only when their launch allows a known permission value other than the one they run.

## 0.227.1

### Patch Changes

- 4921086: Remote composers can switch a Codex thread with its `model` command. The connector checks Codex's live model catalog and updates the loaded thread through the app-server instead of typing into its composer.
- 4921086: Remote composers can change one Codex permission with its `permissions` command. The connector checks the approval policy or sandbox against the launch limits before updating the loaded thread through the app-server.

## 0.227.0

### Minor Changes

- bc8397b: An agent that a manager started in another folder than its own workspace root can now send files from that folder with `cotal_artifact_send`. Until now it could send only files under the manager's root, so an agent with its own checkout could not attach what it made there.
  
  Two things change for existing agents. A relative path now starts at the folder the agent was started in, so an agent in another folder has to give the absolute path of a file under the manager's root. And no file in a `.cotal` folder is sent any more, except from `.cotal/attachments` in the root, where fetched attachments are saved, because such a folder can hold a sign-in.

### Patch Changes

- 8f0e272: On Windows, Cotal now works with a Claude Code or Codex installed through npm or pnpm. Those installs put a command file on PATH that Cotal could not start, so "Set up chats" and `cotal setup` reported the app as unavailable, the model list could not be read, and Codex agents could not start. Cotal now runs the program behind the command file.
- e8bb18d: On Windows, the skills a Codex agent can use are listed again. Codex starts other programs in the background, and one of them could still be using the temporary folder Cotal deletes after reading the list, so the list was lost. Cotal now ends them first.
- 7c58647: On Windows, the Cotal app can update while a Claude Code, Claude Desktop or Codex chat is connected. Before, an open chat stopped every update until you closed it. Chats you connected earlier still have to be closed for the first update. After it, the next `cotal` command or agent start moves them over, and new chats stay open from then on. If Cotal can't move your chats over, it tells you why.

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

### Patch Changes

- 98ec88b: The background service can help you sign in to Codex with a browser on another device. This requires Codex 0.118.0 or later and device sign-in enabled in your ChatGPT security settings.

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

### Patch Changes

- be40e0a: Two messages now show the command to run in backticks, like every other message: the one for a saved MCP server that this computer does not allow, and the one for a restore whose preserved store has plugin channels switched on.

## 0.221.0

### Minor Changes

- d9fa219: Chats you connect yourself in Claude Code, Codex and OpenCode can now send files to a channel and fetch files from one. They need `artifacts` in the access you approve. A chat sends from the folder it works in and saves what it fetches in your Cotal home. Your sign-in files are never sent.

## 0.220.0

No changes in this release.

## 0.219.1

No changes in this release.

## 0.219.0

No changes in this release.

## 0.218.0

### Patch Changes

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

## 0.214.0

### Minor Changes

- 987541f: A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` out of `cotal_connect` now asks the approval page to show spawn and run already ticked. The plugin sends a new advisory `suggested: ["run", "spawn"]` beside `selection` on a new request, only to a mesh that advertises `cloudCapabilities.conversationIdentitySuggestions` version 1, and never on a resume. On a signed-in mesh, an explicit empty `capabilities` list with no channels and no role asks for neither: it opens a request with no selection and no suggestion. It is never a grant: the person can untick either item, and the issued grant is what they approved. The gateway option `suggest` is off by default, so other embedders are unchanged, and `suggested` is bound into the resume commitment only when it is present. `cotal app-identity provision` takes `--suggest`, and core exports `CONVERSATION_SUGGESTED` and `checkConversationSuggested`.

## 0.213.2

No changes in this release.

## 0.213.1

### Patch Changes

- ed0b7ce: A Codex app-server that dies now costs one restart, not two. Node reports a child's death twice, as `exit` and then as `close`, and the second report was settling a child the driver had already replaced. The restart budget counted one death as two crashes and launched a third app-server, so a seat could exhaust its three restarts after a single failure.

## 0.213.0

No changes in this release.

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

### Patch Changes

- 89e798c: Report that Codex 0.172.0 records steers as user messages and sends them on the next model request. Refresh this information when the app-server restarts.

## 0.209.0

No changes in this release.

## 0.208.0

### Patch Changes

- a9168b0: Desktop can set up chats for apps it finds outside the background service’s search path. The setup check and plugin commands use the same search path as Agent apps.
- 9d53c6a: Install and refresh the Pi extension through Cotal setup. Enable personal OpenCode 2 chats without manual edits to OpenCode settings, keeping existing opt-ins and managed launches separate. Refresh installed Hermes plugins without changing which chats are enabled. Mark the status rows that report personal chat readiness. Clarify Claude Desktop setup and show a restart message that applies to the app using the plugin.

## 0.207.0

### Minor Changes

- ac0896d: A managed Codex agent's native controls archive its other saved sessions and unarchive its archived ones, as Codex's own `/archive` does. A session Codex reports running offers archive locked, and the agent's own session is never archived.
- ac0896d: A managed Codex agent lists and runs Codex's `compact` command, as its own `/compact` does, while no turn runs. The command reads started once Codex marks the turn it compacts in. It is refused with arguments, while a turn or another compaction runs, and while a Codex terminal is attached to the conversation.
- 286727a: A Codex conversation you connected yourself now shows its native controls to its owner: its sessions and their history, the account, rate limits and settings. The owner can also archive and unarchive the folder's other sessions.
- ac0896d: A managed Codex agent signs in from its native controls to an HTTP MCP server that Codex reports not signed in, as `codex mcp login` does. The agent keeps the token in its own Codex home for one lifecycle, never in the keyring that other Codex homes of the same user read: sign in again after a respawn. The owner gets Codex's sign-in link, valid for 300 seconds, and the action reads applied once Codex reports the sign-in complete.
- ac0896d: A managed Codex agent's native controls change Response verbosity and Check for updates on startup when they come from the agent's own Codex config. Codex writes the agent's own `config.toml` and reloads it into the running conversation.
- ac0896d: A managed Codex agent's native controls turn one of its skills on or off, as Codex's own skill switch does. The setting is written to the agent's own Codex home.
- ac0896d: A managed Codex agent's native controls stop one of its background terminals, as Codex's own background-terminal view does. A terminal that is still the running turn's command is not stopped this way; interrupt the turn instead.

### Patch Changes

- 88de492: A managed Codex agent with no saved Codex login now refuses to start, even when `OPENAI_API_KEY` is set, instead of starting and failing every turn with a 401. Codex's app-server does not read that variable, so the connector's launch check no longer accepts it. Its message now says to run `codex login`, or to save an API key with `printenv OPENAI_API_KEY | codex login --with-api-key`.
- 8f40ec2: A Codex agent started on this version or later moves to the newer connector when an updated Manager takes it over, without restarting Codex or losing its turn. An agent started on an earlier version keeps the connector it started with.
- ace9fb4: A managed Codex agent's settings offer a change whenever a write to the agent's own Codex config would decide them, including when the value is Codex's default, not only when the agent's config already sets it. A value from a project or the launch still offers nothing.
- 5eb00ca: Keep Codex's default TUI settings visible and editable when the attached seat has set only some TUI preferences.
- ace9fb4: While a Codex TUI is attached to a managed Codex agent, its native controls list and change the TUI's own `/config` settings that take a fixed set of values, such as Animations, Notify when and Copy on select, in the agent's own Codex config.
- 2e29a61: An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.
- d3239b7: A Codex agent preserved before its session pointer was recorded resumes its existing conversation when one rollout in the agent's own Codex folder matches the agent's working folder and was written after the agent's recorded start. An OpenCode agent preserved before its session pointer was recorded copies its database files into a new per-lifecycle store after source exit is proved and resumes when one session matches in its event log or copied store. With none, more than one, or a check failure, Codex and OpenCode agents are not resumed and the refusal names the cause. A Claude Code agent preserved before its session pointer was recorded resumes its existing conversation when one session matches in Cotal's own events log for that seat, and resumes in a new conversation while logging the cause when none matches. `@cotal-ai/core` exports `namedSeatHomeDir`, the folder a named agent's private home is kept under.
- 3c54541: The personal conversation host now lives in connector-core, so other connectors can use it for chats a person opens themselves.
  
  Codex keeps the same host and behaviour; it supplies its own rollout publisher to the shared host.

## 0.206.0

### Minor Changes

- 7c4515f: An agent's owner can now stop the running turn and send new words in its place in one call. The `agent` endpoint, revision 13, adds `turn-now`: the agent queues the words ahead of everything else, stops only the turn that was running, and starts nothing until that stop answers, so the stop never reaches the new words. A key makes a repeat answer the first answer. Presence shows `agentEndpoint.turnNow` where it is served: Claude Code structured seats, Claude Code plugin seats with an event plane, and Codex.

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

### Patch Changes

- 1e1637a: A Claude Code or Codex seat's connector bundle is held as one-byte text again, which by the bundle's size (computed, not measured) is about 2.85 MB less memory per Claude Code seat. A pattern in connector-core that removes a leading ✗ from a failed sign-in message wrote that character into the Claude Code bundle (`mcp.cjs`) and the Codex personal bundle (`personal.js`), and one such character makes V8 hold the whole bundle as two-byte text. The pattern now spells the character as an escape and matches the same text.

## 0.199.6

No changes in this release.

## 0.199.5

No changes in this release.

## 0.199.4

No changes in this release.

## 0.199.3

No changes in this release.

## 0.199.2

### Patch Changes

- f216afb: On Linux, if Codex was updated or moved while a conversation was open, the Codex plugin now asks you to restart Codex and reopen the conversation instead of failing to start.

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

- 1b4c40a: OpenCode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's OpenCode 2.4.3 sessions recorded for the exact launch directory, read through their running OpenCode background service. The connector never opens the store itself and starts no service; with none running it lists nothing. Each row is titled "OpenCode session" with its date. A selection is exported again, refused if it changed since it was listed, and forked into the new agent's own store through the same approved path as a live fork. A raw session id is still refused.
  
  Connectors gain an optional `sessions.capture`. A Manager calls it when it redeems a saved-session handle and passes the bytes to the launch as `resumeSource.snapshot`. Codex now uses it too, so a saved Codex fork follows the live-fork path and the new seat's record no longer keeps the source thread id.

### Patch Changes

- 9240325: On Windows, you can now choose **Update Codex** in Agent apps when an older standalone Codex blocks installation. The row names the folder, shows progress while the installer runs, and tells you when Codex is installed or what to do next.
  
  The installer checks your current Windows Path for an npm- or Bun-managed copy, and progress tells you when it keeps one. Cotal uses the verified executable for agent apps and plugin refreshes even when terminals find a different copy first. If an update fails, Agent apps keeps the folder visible and shows the next action. When it offers Check again, it reads the current status without retrying the update. If the installer already replaced Codex and verification is pending, Try again verifies and records the new copy from the original standalone installation without running the installer again.

## 0.196.0

### Minor Changes

- 2f5d60a: A running managed Codex agent's current conversation can now be forked into a new agent from the launch picker, on Linux and while the source is idle. The source seat answers the Manager's fork-source exchange with its rollout and every rollout it was forked from, up to 2 MiB in total. The new seat places them in its own private home, forks there and starts on the fork. A raw `resume` id is still refused. Verified on Codex 0.172.0 and 0.173.0.
- 2f42199: Codex saved sessions. On Linux, the saved-session launch picker lists up to 16 recent interactive Codex conversations from the operator's own Codex home that were recorded for the exact launch directory. Each row is titled "Codex session" with its date. A selection forks the conversation through the same approved path as a live fork, after reading it again and checking that its store and revision are unchanged. A raw thread id is still refused. The Manager now lists saved sessions for a connector that takes only approved sources (`supportsSnapshotFork`) as well as one that sets `supportsResume`.

## 0.195.0

No changes in this release.

## 0.194.0

No changes in this release.

## 0.193.1

No changes in this release.

## 0.193.0

### Minor Changes

- bfa2bac: Show reported response verbosity, update checks, and web search mode in the Codex owner's read-only settings view. Keep thread options and raw configuration separate.
- c0a32c5: Let owners of managed Codex seats read the seat's MCP servers, plugins and skills, saved sessions and their history, background tasks and goal, account, rate limits and hooks.
- b280fff: Let owners of managed Codex seats rename the seat's own session from its native controls.

### Patch Changes

- b9aabd3: Show read-only conversation points and active direct subagents in Checkpoints and Tasks on managed Codex 0.173.0 seats.
- 3cf2ec9: Show Codex MCP servers beyond the first 100 entries. Inventories within the 256-entry bound can be paged normally; larger ones fail rather than appearing complete.
- 7ebb62b: Show read-only conversation points for completed user turns on the current idle Codex 0.172.0 thread.
- 82ecfe8: Show active direct subagents in the read-only Session Tasks view on Codex 0.172.0, without their names, prompts or output.
- 202fa4c: Refuse an earlier Extensions page cursor when Codex reports different skill or plugin rows, even when no native change notification arrived.
- e5dc1aa: Reload Codex skill metadata when starting a fresh Extensions list, so Refresh shows in-place skill edits that did not send a change notification.
- 19a9ded: Refuse old Tasks cursors when Codex's background processes or goal change, including when a process exits without a notification.
- 4097525: Refresh native Tasks for goal changes on the agent’s current Codex thread only.
- 9aa6904: Show the Codex Hooks view as unavailable when the running thread reports a malformed hook JSON file. Keep parser messages and file paths private, and continue showing complete inventories with advisory warnings.
- 273e798: Refuse an earlier Codex MCP page cursor when the visible server rows have changed, even if Codex sent no notification.
- 02f2b63: Separate Codex session naming from native read dispatch. Session rename and its readback behavior are unchanged.
- 9598d2d: Keep a Codex seat's app-server and its running turn alive when Codex is slow to answer the owner's native control reads.
- c7f3b98: List visible models and reasoning efforts from the running Codex 0.172.0 or 0.173.0 thread's provider through the owner-only model search.
- 3b6f2d8: Keep running Codex conversations able to use their Cotal tools and retire their identities after a plugin update.
- 3e9a628: Report Codex Extensions as unavailable when a plugin marketplace fails to load, without exposing native paths or errors. A healthy empty plugin list still shows available skills.
- 808b5ff: Keep Codex Rate limits pages on one snapshot. Reordered native quota groups keep the same continuation, but a change to the visible measurements requires a fresh read.
- 9fea76f: Report Codex Extensions as unavailable when skill discovery fails, without exposing native paths or error details.
- 6fb15d4: Managed Codex seats can pause while idle and reopen the same conversation after a relaunch. The connector resumes the saved thread after an app-server crash, even during startup, and refuses continuation if Codex cannot reopen it. For sleep, it waits for the attached terminal to exit and verifies the thread is idle before pausing.
- edfcafd: Keep Codex Tasks available for background terminals and active subagents when Codex has disabled Goals. Other native task read failures still report the view as unavailable.
- 22e87e6: Reconnect a personal Codex chat on Windows when Codex reports its saved conversation file with an extended-length path. Cotal still checks the record in the same Codex home and verifies its thread ID.
- 570b63d: Claude Code and Codex can finish an approved connection without repeating the mesh name and permissions from the pending request. The connector keeps the original choices for that conversation and still uses the permissions the person approved.
- fb8b555: Report failed personal Claude Code and Codex connections without closing their tool servers, clean up the managed Codex app-server on startup refusal, and return model presence errors to OpenCode 2.x.

## 0.192.0

### Patch Changes

- d5b1509: A Codex launch with a reasoning variant now starts when the host's model catalog lists a model with no reasoning levels, instead of refusing the whole catalog as unreadable.
- 32eb7a8: Show the reason when `cotal_connect` fails during CLI startup or the account service rejects the computer's sign-in.
- cfecdb5: Keep signed-in native conversation grants across restarts and fresh approval requests, and tell agents when a missing spawner grant prevents renewal.

## 0.191.0

### Minor Changes

- 087b15f: The Codex connector can check and install the Cotal plugin in the ChatGPT desktop app’s own profile on macOS and Linux without a standalone Codex CLI.
- 937fcd5: A Codex agent's approvals and sandbox can now be changed with `set-option`, but only to values its launch allows. A launch names the values in `fixedOptions`. The Manager keeps the map with the launch, writes it into the seat's launch material on every start, resume and restart, and refuses it on a runtime that starts seats elsewhere, or for a setting the connector does not enforce. A setting the launch does not name stays locked, and so does every setting on a seat launched without the map. A launch whose own approval policy or sandbox lies outside its allowed values is refused. If the attached terminal or another client of Codex writes a wider value, the seat writes the allowed value back and interrupts a turn that started outside the allowed values. That happens after Codex took the value, so Codex's managed requirements remain the real boundary. No launch command names `fixedOptions` yet.

### Patch Changes

- d3313c2: `cotal setup` for Codex now replaces a `cotal-mesh` marketplace registered from another source, such as the repository added with `codex plugin marketplace add Cotal-AI/Cotal`. Setup used to fail with "Codex did not install cotal@cotal-mesh", and running it again did not help.

## 0.190.0

### Patch Changes

- 6a213ee: A Codex agent now ties each owner turn to the run its event plane shows it in, so `sent` lists the turn with that run and an ACP thread's `session/load` places the owner's words just before their run. The command lane hands a connector each turn's own id (`AgentTurn.id`). Codex matches the turn `turn/start` answered with to the run its rollout's `task_started` opened, in either order. A run that is not an owner's turn ties nothing.

## 0.189.0

### Minor Changes

- 2af659e: A Codex agent serves `options` and `set-option`: its owner can switch it between Codex's Default and Plan collaboration modes from the next turn, and sees its approval policy and sandbox, which stay fixed at launch. A mode picked in the attached terminal shows on the next read.

### Patch Changes

- 3a81fc6: Ask for a Codex upgrade only when Codex reports the queue method is unavailable. Other queue read failures still refuse the connection and explain how to retry.
- b8e7586: A Codex agent whose seat publishes its activity serves `steer`: the owner's words go to the run the event plane shows open, through Codex's `turn/steer` with that run's own turn as `expectedTurnId`. Codex refuses words aimed at a turn that is not the one running, and the owner then gets `failed-precondition` with nothing delivered. A seat that publishes no activity says it serves no `steer`.
- 20f8d21: Retry a Codex internal error once when reading the queue before submitting a conversation notice. A queue write with an unconfirmed result is not replayed.
- 40cf1f2: Let personal Codex conversations retry connecting after the local queue helper fails to initialize. The first failure is still reported, and the next call starts a fresh helper.

## 0.188.0

### Minor Changes

- 8493b06: Check who is present and what is waiting without clearing your inbox using `cotal_overview`. Gateway hosts can also offer a presence-only overview without a conversation connection. `MeshAgent.overviewInbox()` returns the waiting messages and the held role request count without taking anything, and `InboxItem.previewText` holds only the text parts of a message that also carries structured parts or artifact handles.

### Patch Changes

- f4a516f: Set up the Cotal plugin for Codex in the ChatGPT desktop app on macOS and Linux without a separate Codex CLI install. The plugin uses a verified stable Node launcher when available so it can keep working across updates.
- 97cccf1: Report a mesh readiness failure after an app-server restart during startup and stop the replacement before the host exits.
- 5766508: Codex plugin checks during setup, status, and updates list only the Cotal marketplace, avoiding timeouts while Codex loads its remote catalog.
- d4a7367: A Codex conversation on Windows, in the Codex CLI or the ChatGPT desktop app, can now connect to Cotal and be woken when a message arrives. Before, `cotal_connect` refused with "Cotal cannot wake a Codex conversation on win32". On Windows the plugin asks PowerShell once, at the first connect, which Codex program started it.
- 51b005f: `cotal update` succeeds when a file blocks the Claude Code or Codex plugin marketplace and tells you how to finish the deferred plugin refresh.
- 86e8412: Route shared connector diagnostics to the private Codex host log after terminal handoff so they do not interrupt the TUI. Startup and headless diagnostics still go to stderr.
- 826c8e6: Cotal chats get connection and roster instructions up front, and Codex still asks before sending messages or starting agents.
- 1548fb7: Repair missing or changed Codex plugin cache files even when Codex lists the current version, without changing plugin enablement.

## 0.187.0

### Patch Changes

- 2960d2c: A Codex seat now publishes a view with the arguments of its shell, patch and image calls (`exec_command`, `shell_command`, `shell`, `write_stdin`, `apply_patch`, `view_image`), in direct calls and in calls a code mode script makes, so a client shows the command and each file's diff without knowing Codex's tools. `update_plan` and MCP tools carry no view.
- 9fe289d: Explain how to recover when a file blocks the local Codex marketplace path. Keep the file and existing plugin unchanged.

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

### Minor Changes

- 3dc025c: Codex agents can now launch on Codex's Fast tier with `cotal spawn --mode fast=true`, and `cotal models -H codex` shows Codex's default model, each model's default effort and description, and which models run Fast by default. The catalog is read from Codex's own `model/list` answer, so a launch is checked against the efforts and modes Codex lists for the logged-in account. The connector renders the `fast` toggle as Codex's `service_tier` (`priority` on, `default` off), and refuses a spawn that also sets `--opt service_tier=...`.

### Patch Changes

- fcf78b1: Cotal updates finish when the local Claude or Codex plugin marketplace directory is read-only or a broken symbolic link, deferring that plugin refresh and naming the repair command.

## 0.183.1

No changes in this release.

## 0.183.0

### Patch Changes

- 6930623: Resume a signed-in native conversation on the same computer without asking for approval again when the space still accepts its original approval.

## 0.182.1

### Patch Changes

- 8495df7: Show the Codex thread's reported model in named status when no model was requested through Cotal.
- 8eead0e: The desktop app has an Agent apps screen. It lists the application each connector runs (Claude Code, Codex, OpenCode, pi, Hermes and Jcode) with its logo, version and whether it is signed in, and installs a missing one with its maker's own installer in one click, with no terminal. Before you install, each app says which site it downloads from, and a connector that is not one of Cotal's own also shows its package name. When an installer leaves its folder off PATH, the app adds it, and the background service picks the application up. Claude Code and Codex sign in from the app through their own browser sign-in. A connector declares all this in a new `install` field beside `requires`, which the extensions manifest caches and checks.
- 1508bf3: Detached Codex seats stay headless when you start the stack with `COTAL_CODEX_TUI=0`.

## 0.182.0

### Patch Changes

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
- 0413abe: A new agent can now label itself from the first message it gets, using its own session's model, while it keeps its launch name as the name people mention and message. The Manager cluster advances to revision 55: `spawn` takes `autoName: true`, which reaches the seat as `COTAL_AUTO_NAME=1` (`LaunchOpts.autoName`) and is refused on a `once` spawn and on a delegated runtime. The seat's connector makes one tool-less request to its own model, outside its conversation, about the launch prompt or else the first live direct message or mention from the seat's own owner, and shows the cleaned reply as the card's `meta["ai.cotal.label"]` (`AGENT_LABEL_META_KEY`), at most 40 code points. `card.name` never changes, so mentions, direct messages and name lookups keep resolving the launch name, and readers show `meta["ai.cotal.label"] ?? name`. The card carries `meta["ai.cotal.naming"] = "pending"` until naming settles, whatever the outcome, and the label and the key's removal reach presence in one record. An owner `set-name` still changes the name, ends naming when it is out, and drops the label in the record that carries the new name. A failed naming shows no label. Claude Code, Codex and OpenCode 2.x seats have the request; Hermes, Jcode, pi and OpenCode 1.x seats show no label and never show the key. A relaunch never labels the seat again, `COTAL_DISPLAY_NAME` turns naming off, and an agent file cannot set either key. `CotalEndpoint.setCardMeta` sets or removes card meta keys in one presence record, and `setCardName` takes meta changes for the record that carries the new name.
- c7f487b: Agents on static spaces and open meshes now answer their owner's prompts, commands, turns, interrupts, usage reads and renames, as they do where people sign in. A static `agent` credential now carries the serve rows for the `agent` endpoint and no caller row. A renewal keeps the rows its first issuance recorded, so an agent an older release started keeps running without the endpoint until it is respawned, and its connector says so. Core adds the static `agent-caller` profile: the owner's calls to the agents under its own owner, their replies and its inbox, never minted by the auth callout. `openAgentCaller` in `@cotal-ai/workspace` opens it. `CotalEndpoint.servePrincipal` and `MeshAgent` serve on every mesh mode. On an open mesh any client may call, outside the security claims. The Manager's `status.connectors[].prompts` is the connector's declaration on every mesh mode, with the same schema and cluster revision. Codex accepts an asking `approval_policy` on every space. `cotal acp` calls agents through an in-memory `agent-caller` on a static space and through its observer elsewhere, so questions, the agent's commands, images and `/name` work in a thread on every space. The Manager now accepts a spawn's `firstCommand` on static spaces and open meshes too, and the agent runs it there as its first turn.

## 0.178.0

No changes in this release.

## 0.177.0

### Minor Changes

- 0bb3186: A launcher can now list the commands and skills a harness offers in a directory before any agent starts, and start an agent with one of them as its first turn. The Manager's new `harness-commands` read (`{ agent, cwd }`) asks Claude Code, Codex, pi or OpenCode 2.x in that directory and answers the entries a seat's `command` takes, or `supported: false` with a reason for a harness whose seats run no commands; it starts no seat and is granted where `list-dir` is. `spawn` takes `firstCommand: { target, name, args? }` and its acceptance names `firstCommand.id`. The agent queues the command under that id before any other and runs it as its first turn through its own command lane once the harness runs commands, and `command-state` reports a refusal. The Manager cluster advances to revision 54.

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

### Patch Changes

- ac20d1a: Cotal updates finish with the current Codex plugin left in place when its cache is read-only and tell you how to retry the plugin refresh.

## 0.174.1

No changes in this release.

## 0.174.0

### Minor Changes

- 5053a5e: An agent's owner can now rename the agent, and every client in the space sees the new name while the agent keeps its identity. The `agent` endpoint advances to revision 4 with `set-name` `{ name }`, which only the owner's interactive session may call. The agent checks the name with the shared name rule, refuses the name of another live agent compared lowercased, changes its card's display name and republishes presence at once; refusals are typed with the `ai.cotal.agent.name-refused` detail (`name-invalid` or `name-taken`), and the current name again changes nothing. Messages sent afterwards carry the new `from.name`, and stored history keeps the old one. `CotalEndpoint.setCardName` makes the change, and an endpoint that watches presence reports a changed display name as a `presence` update and a `roster` event. A manager keeps a seat's last shown name apart from its alias and passes it as `COTAL_DISPLAY_NAME` (`LaunchOpts.displayName`) when it starts the seat again after a crash or a preserved resume, so the seat comes back under the same alias and actor with its last name. `ps`, resume commit and name allocation find a renamed seat by its principal, and in user mode a new spawn does not take a renamed agent's actor.
- d8cf862: A Codex agent's skills can now be listed and run from its owner's session, the way OpenCode 2.x commands and skills already can. The Codex host gives its `agent` endpoint a command dispatcher: `commands` lists the enabled skills Codex's `skills/list` finds, `command` starts one as a skill turn through `turn/start` with the listed path, and `interrupt` stops the running turn with `turn/interrupt`. An unknown or disabled skill is refused as `not-found`. Codex's app-server has no way to list or run its built-in slash commands or custom prompts, so those are not offered.

## 0.173.0

No changes in this release.

## 0.172.2

No changes in this release.

## 0.172.1

### Patch Changes

- d1d8aaa: Point the missing or stale Codex plugin status row to setup help for scripts instead of a command that requires a terminal.
- 39810d0: Repair a missing Codex marketplace registration after you move the Cotal home, without changing whether the Cotal plugin is enabled.

## 0.172.0

### Patch Changes

- 2df89cb: Keep verified Cotal updates installed when a Codex or Claude configuration file is read-only, refresh the connector files that can be updated, and report any remaining configuration work.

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

- 7ff146c: Codex setup lists its configuration and plugin files in the JSON receipt, status reports disabled plugins, and updates leave read-only Codex configuration unchanged.

## 0.170.0

### Minor Changes

- e6c3224: The Codex connector no longer exports its internal `codexMarketplaceDir` and `materializeCodexPlugin` helpers, which does not change plugin setup or refresh.

## 0.169.0

### Minor Changes

- a59864f: A connector's local control endpoint no longer trusts whoever holds its name, and sessions launched before this release must be restarted. A hook used to send the endpoint key in its first frame and print whatever came back, so another local user who took the socket or pipe name after the connector's server exited received the key and could answer the hook. Each connection now runs the control exchange: the client and the server each prove with HMAC-SHA256 over fresh nonces that they hold the key, the reply carries a MAC, the hook's delivery receipt carries a MAC over that reply, and neither side sends the key. Every line is bounded in bytes before it is parsed, every reply included. The lifecycle hooks, the Manager's cooperative stop and session calls, and the Hermes Python hooks all move to it. The Hermes bridge adapter now presents a token derived from the key (HMAC-SHA256 over `cotal-hermes-bridge/1`) in place of the key. A client waits at most 1 second for the server's proof, and a server drops a connection that proves nothing within 5 seconds.
  
  The exchange has a version, `CONTROL_PROTOCOL_VERSION` (1), that travels with the key: `LaunchSpec.control` is now `{ path, token, version }`. The key moves to new carrier names: the launch material carries `controlKey` and `controlVersion`, and a hand-driven session sets `COTAL_CONTROL_KEY` and `COTAL_CONTROL_VERSION=1`. A hook or connector from an earlier release finds no key in a new launch, so one that requires a control endpoint refuses to start, and this release refuses the old `controlToken` and `COTAL_CONTROL_TOKEN`. An earlier Hermes launcher mints its own key and keeps running its own sidecar and gateway. A key without a version, a version a build does not speak, and a peer of another version are all refused, with no fallback. A hand-set key with whitespace around it and a version set without a key are refused, by the TypeScript and Python readers alike. A Claude Code session that reloads its plugin after the upgrade re-reads launch material written before it, which has no version, so it refuses until the session is restarted. `materialEnv` takes `control` (the endpoint) in place of `controlToken`, and `controlEndpoint` takes the launch's artifact list as its third argument.
  
  Off Windows each launch's control socket now sits in a directory of its own, `cotal-ctl-<id>` under the temp directory, named from the key. Minting the endpoint creates it with mode 0700 and refuses one that already exists, the server checks its owner and mode before it binds and never creates it, every client checks it before it connects, and the launcher removes it with the launch's other artifacts. A directory that is missing or fails the check counts as no endpoint, so a hand-driven `COTAL_CONTROL_SOCKET` must point into a private directory that exists. A Hermes stop now waits for the gateway to exit in every mode before it removes that directory, and keeps the directory when it cannot prove the exit. Hermes standalone mode keeps its own `cotal-hermes-*` directory instead, which nothing removes. The Hermes bridge socket moves beside the control socket, and a Hermes adapter whose bridge directory is not private reports a permanent error instead of a connected platform that drops its replies. `@cotal-ai/core` exports the exchange (`clientExchange`, `serverExchange`, `controlCall`, `checkControlSocketDir`, `assertControlSocketDir`, `assertControlEndpoint`), and `clientExchange` and `controlCall` require `maxReplyBytes` as a finite, non-negative whole number; `tokenMatches`, `AUTH_DEADLINE_MS`, `MAX_FRAME_BYTES` and `HANDOFF_RECEIPT` are no longer exported by `@cotal-ai/connector-core`.

### Patch Changes

- 0b73f0b: Leave an already-current Codex plugin cache unchanged during update reconciliation so a read-only Codex home does not prevent restoring or reconciling that release.
- 1360657: Stop child harnesses and retire provisioned credentials when foreground `cotal spawn` receives `SIGTERM` or `SIGHUP`, forward non-secret seat attribution into managed Codex and Jcode sessions so `cotal stop --self` works there, and report the specific field or YAML position when `cotal spawn` rejects an invalid persona file.
- 320fd05: Report application startup failures truthfully, retain actionable diagnostics, leave unsupported event planes off by default, and distinguish unavailable applications from missing executables during setup.

## 0.168.0

No changes in this release.

## 0.167.0

No changes in this release.

## 0.166.3

### Patch Changes

- 9effdae: Allow Cotal updates after Codex is uninstalled, leaving its retained plugin cache unchanged until Codex is installed again.

## 0.166.2

No changes in this release.

## 0.166.1

No changes in this release.

## 0.166.0

### Patch Changes

- cdf1c43: Keep internal Codex and Jcode connector helpers and types module-private without changing their published APIs.

## 0.165.4

No changes in this release.

## 0.165.3

No changes in this release.

## 0.165.2

No changes in this release.

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.

## 0.165.0

### Patch Changes

- 23db6ee: Pause automatic redelivery after a Codex message has failed three turns.
  
  The first turn and two retries share one budget across broker redelivery while the message remains buffered. Exhausted messages stay unacknowledged and readable with cotal_inbox. The host log and seat status name them, and unrelated messages can still run. A host-process restart starts a new budget. Model output alone never acknowledges a message.
- a97aade: Report harness work timestamps across the Claude Code, Codex, Hermes, OpenCode and pi connectors.
  
  Relay work events into the existing presence `activeAt` field so roster and operator surfaces can date the last reported work separately from heartbeats. No new wire field or progress verdict is added. Boundary-only hosts report less frequently than streaming hosts, and work age cannot distinguish a slow provider from a hung one.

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

No changes in this release.

## 0.164.6

No changes in this release.

## 0.164.5

No changes in this release.

## 0.164.4

No changes in this release.

## 0.164.3

No changes in this release.

## 0.164.2

No changes in this release.

## 0.164.1

### Patch Changes

- 1ab3628: `cotal status` reads a long `codex plugin list` instead of reporting that the command could not run.

## 0.164.0

### Minor Changes

- 471b464: Publish bounded tool inputs and results to permitted event readers and show them in interactive console details and dashboard Work turns.
  
  Payloads use a separate owner-scoped rail. Owners and space admins can read them by default, while another owner needs an explicit concrete event-channel grant. Cotal tool payloads are excluded. Use `--no-event-payloads` or a persona's `eventPayloads: false` to retain names and times without publishing inputs or results. The credential grant enforces withholding. The Manager cluster advances to revision 49 for the optional boolean `spawn.eventPayloads` input.
  
  Full backups retain payload frames and their owner-scoped subjects. Registry-only restores leave payloads empty. New backups use format v3, and restore continues to accept the exact v1 and v2 inventories. A space without the payload stream keeps publishing tool names and times and reports that payloads are unavailable until its broker setup is upgraded.

## 0.163.5

### Patch Changes

- 5dcfb75: A pending `cotal_connect` names the space the connection would join when the host knows it. The approval text and `structuredContent.space` both carry that name.

## 0.163.4

No changes in this release.

## 0.163.3

No changes in this release.

## 0.163.2

No changes in this release.

## 0.163.1

No changes in this release.

## 0.163.0

### Patch Changes

- 2040519: Explain conversation agent limits with safe usage, plan comparison and agent-management links. Stop native approval polling on permanent refusals, distinguish them from a person's denial, and recover stuck unissued requests only after a request-bound terminal refusal.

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

### Patch Changes

- 471f3d0: Keep Cotal upgrades working on computers without the Codex plugin installed.
  
  Refresh checks Codex's native plugin cache before invoking its executable. Cached installations still require a working Codex command, and unreadable caches refuse the upgrade rather than being treated as absent.

## 0.148.0

### Minor Changes

- c8cf718: Your own Codex conversations can now join a Cotal mesh after you approve them: `cotal setup` installs a Cotal plugin into Codex, and a connected conversation is woken when messages arrive. The plugin's server binds to the conversation Codex names in each tool call's request metadata, opens and retires its identity through the existing `cotal app-identity` approval flow, queues at most one labelled notice per connection with Codex's `thread/queue/add` (the messages themselves are read with `cotal_inbox`), and publishes the conversation's own activity only from the moment of approval.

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

No changes in this release.

## 0.135.11

No changes in this release.

## 0.135.10

No changes in this release.

## 0.135.9

### Patch Changes

- 8e12fe0: Let `cotal_inbox` with `peek` show the connector-managed automatic messages still queued in Codex, Jcode and OpenCode seats, without clearing anything. A DM that arrives during a turn the operator started, or a plain channel post during any turn, can now be read before that turn ends. The connector still delivers and clears it at the end of the turn.

## 0.135.8

No changes in this release.

## 0.135.7

No changes in this release.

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

No changes in this release.

## 0.134.0

### Minor Changes

- 8b80ca6: Every connector now hands its agent the same briefing, composed once in `@cotal-ai/connector-core` (`briefing(config, harness)`): identity, orient first, feedback, mesh-first delegation, durable workflow runs, where to talk, how a peer message arrives, how to reply, attention modes and reply etiquette. Codex, Jcode, OpenCode, Hermes and pi used to carry their own shorter copies and drifted; each now adds only the sentence that says how a peer message appears in its context. `docs/agent-briefing.mdx` is generated from the module (`pnpm gen:briefingdoc`) so a wording change shows as a diff of what each harness reads, and `pnpm check:docsbundle` fails when it drifts.
  
  A conversation that joins through `cotal_connect` (the Claude Code plugin in a session you opened, Claude Desktop, a hosted connector) used to be told only how to connect and listen; the connect result now carries its orientation card and the briefing. The Claude Code session-start hook hands the orientation card over at startup, resume, fork, clear and compaction, or with the next prompt when the seat was not bound yet, so the model has its bearings without asking. `orientationCard()` is the one rendering the `cotal_orientation` tool, the connect result and the hook share. Hermes' `setupProfile` takes the seat's `config` to render the briefing into `SOUL.md`.

## 0.133.13

No changes in this release.

## 0.133.12

No changes in this release.

## 0.133.11

### Patch Changes

- 9182cfc: Restore the tool specs' and gateway's zod namespace import. The by-name imports released in 0.133.9 made the bundled claude, codex, hermes, jcode and opencode connectors throw `Class2 is not a constructor` when imported, so a fresh `cotal setup` failed its first connector seed.

## 0.133.10

No changes in this release.

## 0.133.9

No changes in this release.

## 0.133.8

### Patch Changes

- 5ab4118: The Codex model catalog no longer rejects a valid `model/list` reply from an app-server that answers and exits at once; the lister now waits for stdout to close before treating the exit as unanswered.
- 591c0f9: A Codex seat returns to `working` once the host has declined an app-server request, so a turn that ends after one still fires the done boundary and does not leave an approval condition on an idle seat.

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

### Patch Changes

- d2126e8: Remove redundant exception handlers around native child cleanup in model discovery and stop escalation. Preserve signal delivery, exit waiting, and the existing cleanup deadlines.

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

No changes in this release.

## 0.128.7

### Patch Changes

- 7e34db3: Report the Cotal release loaded by Codex's HTTP MCP server and Jcode's stdio MCP bridge in standard `serverInfo.version`, instead of `0.0.0`. The value comes from the bundled release, not a CLI installed on disk; updating files does not change the version reported by an already-running process.

## 0.128.6

### Patch Changes

- ce07fa6: Keep automatically answered native user-input requests (`item/tool/requestUserInput`) from disarming workflow turn completion. A completed Codex turn now yields done after this request without requiring a later command or MCP item. Explicit blocked and handoff yields remain unchanged.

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

### Patch Changes

- c153779: Refuse mesh tool calls from other Codex root threads and explain that `/new` does not replace the managed conversation. Keep attached turns on the managed thread and in-place app-server recovery bound to the seat's identity.

## 0.127.3

No changes in this release.

## 0.127.2

No changes in this release.

## 0.127.1

No changes in this release.

## 0.127.0

No changes in this release.

## 0.126.3

No changes in this release.

## 0.126.2

### Patch Changes

- 96b964f: Clarify that Codex automatic-message steering applies to connector-started turns. Messages received during attached-TUI turns or native goal continuations wait for a connector delivery turn, with acknowledgements still committed at that delivery turn's boundary.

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

No changes in this release.

## 0.121.4

No changes in this release.

## 0.121.3

No changes in this release.

## 0.121.2

No changes in this release.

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

No changes in this release.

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

No changes in this release.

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

No changes in this release.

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

No changes in this release.

## 0.109.21

No changes in this release.

## 0.109.20

No changes in this release.

## 0.109.19

No changes in this release.

## 0.109.18

### Patch Changes

- bc2d2ab: Align the Codex event-holder factory body to one indent, so the start-cursor comment and the statements after it sit in the block they belong to.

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

## 0.81.1

## 0.81.0

## 0.80.0

### Minor Changes

- fded3ab: A seat never leaves the mesh because its event plane stopped, and the plane comes back on its own. The emitter holder re-establishes the plane at once after any failure, then every second while it stays down, by a fresh start that replaces the emitter: it reopens the write-ahead log, settles any pending frame, and builds the connector's mapper from the run the log has open before reading on. A turn that ends while the plane is down keeps its terminal, as does one whose terminal's own log write failed, and the re-establish closes that run with it once it has read on; every turn that ends during one outage keeps its own terminal, placed on the last turn the source had begun at the position the terminal was reported at (a turn the mapper opens no run for takes its terminal and publishes nothing, and a repeated terminal replaces nothing), a terminal is owed to its run until the frame carrying it freezes, a terminal reported with the plane up goes to the emitter at the hook too so a flush still reading when the next prompt lands closes the turn with its own terminal, and when the next prompt was already written before the plane came back the failure is published in place of the finish that prompt would have synthesized, in a frame of the failed run and ahead of the next run's first. The mapper contract gains `{ turn: true }` for a record that begins a turn and opens no run. `DurableSource` gains `end()`, the cursor after the last complete record as of the call, which every connector's source implements; the holder's hooks gain `sourceEnd`, `closeRun` returns a promise that resolves once that position is read (the Claude Code hook awaits it before replying), and the emitter takes a `ReportedTerminal` through `queueTerminal`, with `waitingTerminals`, `takeOwed`, `unsettled` and `seedLastTurn` beside it. The wait between attempts is fixed: it neither doubles nor caps, so the plane is back within a second of the fault clearing. The pi adapter's start factory, re-entered by the re-establish, checks the native file instead of reading an acknowledged cursor as a vanished file, and seeds its mapper from the pending frame. A transcript line that is not a record is stepped over and reported on every connector, the jcode journal wrapper included, and one written past the position a terminal was reported at does not hold that terminal: it is placed after the records before it, as is a terminal reported past a record no read answers, such as an OpenCode part still filling when its turn died, which used to hold the turn end reading the session without end; the OpenCode source now reads every record at or before the end reported at a turn end as settled, so that part no longer stops the turns after it from publishing. A terminal reported while the very first start is still waiting on the broker reaches the emitter before its first read, where it used to be queued behind the flush that read past it and close the next turn. On a space that requires events the seat used to exit with code 1 instead; for Claude Code that exit was the "MCP server cotal has disconnected" banner, and Claude Code restarted the server on the next tool call. The `eventPlaneStopped` sink no longer takes `required` or `stopSeat`, the holder's `onError` receives the delay before the next re-establish (`0` for at once) and `retryMs` is that fixed wait, the Claude and OpenCode mappers take `resumeRunId`, and a reported unreadable-line reason carries no text from the record itself.

### Patch Changes

- 109fa8f: `cotal models --agent codex` now reports a Codex catalog error when the `codex app-server` child closes its input before `model/list` is answered. The write to the closed pipe used to fail with an unhandled `EPIPE` that crashed the manager, so the call timed out and every later request found no manager until it was restarted.

## 0.79.0

### Patch Changes

- ab9117c: A Codex seat that stops while its event plane is armed but not yet bound to a rollout file no longer binds on the way out. A bind that resumes after the seat began stopping now stands down, whether it was looking for the file or reading where to start in it, and whether shutdown's own drain, the turn boundary from shutdown's interrupt, or the launch started it. The seat no longer logs another `no rollout file yet` line while it exits, and no longer adopts an emitter that nothing closes while it leaves the mesh.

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

## 0.67.0

## 0.66.1

## 0.66.0

## 0.65.0

## 0.64.0

## 0.63.0

## 0.62.0

## 0.61.0

## 0.60.0

## 0.59.0

### Patch Changes

- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.

## 0.58.0

## 0.57.0

## 0.56.1

### Patch Changes

- 6b76946: A seat resumed from a preservation cut backfills its channels from the chat stream sequence its prior incarnation had reached instead of replaying the whole retained window.

## 0.56.0

### Patch Changes

- fdc2c35: The codex host persists the event plane's bind boundary into the log as soon as the start
  succeeds, instead of waiting for the emitter's first read. A host that dies between a successful
  bind and its first pump now resumes from the recorded boundary instead of taking a fresh one at
  the file's later end, so it no longer drops what the thread wrote in between.
- ff2851c: Compare receive keys in the codex steer filter, so an empty-id message already steered into a turn is not steered again.

  `surfaced` holds receive keys (a minted one for an id-less delivery), but the steer filter tested the raw `item.id`. For a message whose wire id is the empty string that test never matched, so every pass of the steer loop re-admitted an already-steered empty-id item and injected it again into the live turn for as long as the turn stayed open. The filter now tests `item.recvKey` against the set, with a one-line comment stating that `surfaced` holds receive keys.

## 0.55.0

### Patch Changes

- d5dd72a: The codex-host smoke tolerates a torn JSONL tail at every poll: the two remaining direct parse chains inside `waitFor` polls now read through `readJsonLines`, which drops a partial trailing line a live child is still appending.
- 2525286: Every settle-dependent cell in the codex lifecycle smoke carries its wait's margin, so a timed-out wait fails as a timed-out wait.
- 59ca157: The codex host logs the rollout path it publishes from as a quoted value, and the lifecycle smoke reads the path from that value instead of from the sentence around it.
- d284ee6: A manifest or spawn prompt on a connector that cannot deliver one is refused at preflight (including `up -f --dry-run`), at spawn and in the manager, the way an unsupported model variant is: connectors now declare `supportsPrompt`, and claude, opencode, codex, jcode and pi declare it; hermes keeps its launch-time throw as the second line of defence.

## 0.54.0

### Patch Changes

- cf0e1da: Dismiss a Codex turn's batch on an operator interrupt instead of redelivering it, and stop folding an unknown terminal status into "interrupted". Presence writes from the Codex host go out in call order, so a turn that fails or asks for approval in the tick it started no longer loses its condition to its own start.

## 0.53.0

## 0.52.1

## 0.52.0

## 0.51.0

### Minor Changes

- 64d723e: Enable the AG-UI event plane by default for connectors that publish one. Operators and peer spawns
  can opt out explicitly, while connectors without an event plane refuse unless that opt-out is set.
- ec8649b: Preserve the closed required-events registration policy and enforce it across discovery, launch,
  grant coverage, direct connector sessions, and trusted upgrades of existing manual registrations.

### Patch Changes

- 4dd4b90: Add harness-reported presence conditions, opaque environment references, binding diagnostics, and compact roster rendering.

## 0.50.1

## 0.50.0

### Minor Changes

- b7e5942: A peer can no longer forge the framing of an auto-injected message

  The block that carries waiting peer messages into a turn interpolated the message body and the
  sender name raw, and the Hermes sidecar built the same shape by string concatenation. Both were
  forgeable the two ways the inbox reply used to be: a body carrying a newline produced a second item
  in the block, reading to the agent as a separate delivered message from a peer that never sent one,
  and a sender naming itself with a closing bracket ended the real attribution and opened a forged
  one. These frames are auto-injected rather than returned when the agent asks, so the agent never
  had a chance to distrust them.

  The rule both surfaces now hold is the one the inbox reply already held, and they hold it through
  the same code rather than a second convention: a line that begins at column zero is written by the
  connector, never by a peer. One message is one line plus indented continuations, with the
  attribution inside a single bracket pair. The neutralization moved into a shared module that the
  injected block and the inbox reply both render through, so the body, the sender name and role, and
  the service and channel labels all pass through one implementation. The Python sidecar carries a
  matching module, kept to the same character class on purpose, since a peer that can forge the frame
  on either side of the socket has the whole class back.

  Two widenings came out of stating the rule positionally rather than by example. The attribution
  class now neutralizes the opening bracket as well as the closing one, because stripping only the
  closing one still let a name render a bracket pair a reader takes as the innermost attribution. The
  injected block's per-item separator is the bracketed attribution the inbox reply uses, replacing the
  bullet, so the text of an injected block changed and the wake-path suites that assert on it were
  updated with it.

  A third injected surface holds the same rule now. A wake hint carries no message body and reads as
  one short sentence, so it does not look like a frame, but it is written into the agent's context
  without being asked for and it names a peer-controlled channel label, which three connectors
  interpolated raw. A label carrying a newline put a second line at column zero reading as another
  delivered message. That label renders through the shared module too, and the absent-channel fallback
  moved there with it, since three connectors each spelled it themselves and an absent field is what a
  per-call-site spelling is most likely to get wrong.

### Patch Changes

- 0a52594: Census the in-process half of the ambient-environment rule. `smoke:suite-ambient-env` grades the environment a suite hands a child; the new `smoke:suite-ambient-env-self` grades a suite that reads its own `process.env` through `configFromEnv` and friends, and requires a module-scope `COTAL_` prefix scrub before that first read. The connector suites in the class now scrub the whole prefix instead of dropping one variable, so running them from inside a connected session no longer dies in its own import on the one-identity-plane refusal.

## 0.49.0

### Minor Changes

- 36d1779: Issued authority and run admission (SPEC 13.15, 14.8). A static credential is now an issuance: the issuer records its permission ceiling as evidence under a fresh generation before the material exists, its endpoint rows ride the versioned `ep.v1` rail with that generation pinned beside the caller triple, and a connected client reads its generation from an issuer-written accepted row. A hosted workflow run is admitted under the starting caller's resolved ceiling, recorded once per run in a dedicated admission store the driver cannot write, checked before every channel effect (wait open, fetch, recorded re-read, conclave writes), and revoked by an independent create-only marker that ends open waits at their next poll and refuses resume, takeover and reconcile. `run-start` on the legacy rail is refused with `permission-denied` and the `ai.cotal.ep.unbound-caller-authority` detail. `cotal run start --local` takes `--admit-read` and `--admit-publish` (required) and `cotal run revoke <runId> --local --by <who> --reason <text>` writes the marker. Three new per-space stores (`cotal_issued_`, `cotal_accepted_`, `cotal_admission_`), immutable at the broker: the admission and accepted stores are write-once per key, the evidence store is append-only and read first-on-key, and all three refuse rollup headers, message deletes and purges, so a holder of its own key row can neither widen nor erase what was recorded. Two new one-shot profiles (`issuer`, `run-admitter`), an admission read on the run mediator and operator profiles, and `COTAL_ACCEPTED_TOKEN` on every connector's spawn environment. Breaking pre-1.0 authority change.

## 0.48.2

## 0.48.1

## 0.48.0

## 0.47.1

## 0.47.0

## 0.46.0

### Minor Changes

- 9d745af: Add the local durable runtime adoption seam and report legacy manager continuity before a running update can be described as hot. `Runtime.adopt` is optional: runtimes without durable custody omit it, and the manager refuses by name rather than requiring a throwing stub on every adapter. `cotal update --self` reports the selected manager before a global install and hands `--space` / `--server` / `--creds` to the replacement child.

## 0.45.0

## 0.44.0

### Patch Changes

- 597fc71: Stabilize the codex host smoke: two checks that count the launch tail's TUI log line now wait for that line to be written before counting, so a slow TUI child can no longer red the shard on a scheduling accident. The exact-count check waits for the superseded launch tail to stand down before counting so it still catches a launch that attaches more than one TUI, and the replacement-TUI check waits for the second TUI with the timeout as its failure.

## 0.43.0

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

## 0.41.2

## 0.41.1

## 0.41.0

## 0.40.0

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

## 0.37.0

### Patch Changes

- 31443f1: Make package-filtered test commands run counted assertions instead of succeeding without tests.
- e703873: Report connector harness availability at manager boot and expose resolved binary paths in status.
- c4094cb: Drop inherited `COTAL_LAUNCH_MATERIAL` from suites that default `COTAL_SERVERS` then call `configFromEnv()` on `process.env`, so `pnpm test` no longer trips the one-identity-plane refusal inside a managed seat.
- b88edd9: Connectors declare `supportsToolListAnnounce` (default-deny). A connection-changing op against a connector that cannot announce a tool-list change fails loud, without naming harnesses in shared code.

## 0.36.0

## 0.35.0

## 0.34.0

## 0.33.9

### Patch Changes

- a497dfc: Recover Codex event streams after broker outages without losing pending bracket state or the outage backlog.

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

## 0.30.2

## 0.30.1

### Patch Changes

- aea08f9: Allow agents to clean up their presence and channel-registry ordered consumers, wait for real mesh readiness before opening Codex, and collapse repeated endpoint errors.

## 0.30.0

### Minor Changes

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

## 0.29.2

## 0.29.1

## 0.29.0

## 0.28.2

## 0.28.1

## 0.28.0

## 0.27.0

## 0.26.0

## 0.25.0

### Minor Changes

- aa6c63d: Codex seats publish an AG-UI event plane

  A Codex seat launched with `cotal spawn --events` now publishes a structured account of its work on
  `events.<owner>.<actor>`: run boundaries per turn, assistant text, reasoning summaries, and the tool
  calls the model makes through Codex's function-call and custom-tool interfaces, each with its
  arguments, its end, and its result. Before this the connector had no event plane at all, so an
  external observer watching a mesh saw nothing from a Codex seat.

  The durable source is the thread's rollout file inside the seat's own isolated `CODEX_HOME`, not the
  live app-server stream. The file is written by the child and outlives this process's view of it, so a
  seat that restarts its own app-server picks a thread's records up where it stopped rather than from
  whatever the socket delivers next.

  Four behaviours are worth knowing before reading a stream. A turn that fails ends its run with a run
  error carrying the code Codex reported, rather than as a finished run, because Codex records a
  failure on the turn's own completion record. No user authored text is ever published: your prompts,
  the peer messages injected into the thread, and the persona's developer instructions are all
  withheld, because the events channel carries a different read ACL from the channel you typed into.
  A restarted app-server is a new thread and gets a new stream: the seat finishes the old one, closing
  any run it left open, before it begins the new one. That holds even when the new thread's file is
  slow to appear, though the order there is the other way round: the seat spends its whole bounded
  look for the successor first, and the old run is closed when that look gives up, not at the moment
  the restart happened. From the give-up on it publishes nothing until a later turn boundary binds
  the successor, rather than continuing to report the dead thread's activity as if it were live. And Codex's own built-in tools, web search, tool
  search and image generation, are not published, because their records carry an end with no start and
  no key that joins the halves.

  What is published is worth stating plainly: an observer of the events channel sees every tool call's
  arguments and outputs verbatim, so withholding user authored text does not make the stream safe to
  widen.

  Two limits are worth knowing as well. A stream begins at the last complete record in the file at the
  moment the seat binds to it, never at the beginning of the thread, so anything written before that
  moment is not republished; the seat says so in its log when it happens. And a seat whose broker was
  unreachable when it started loses its emitter, reports that it did, and rebuilds it at a later turn
  boundary once the broker is there, so the outage costs the turns it covered rather than the rest of
  the seat's life.

  Migration: none. The plane is opt in per spawn, arming is separate from authorization, and a seat
  launched without `--events` behaves exactly as before.

- a4e4c49: Codex event plane: take the stream's starting boundary at the bind, not when the emitter finished starting

  An armed Codex seat announced its stream as started at the bind, then positioned itself wherever the
  rollout file happened to be once its asynchronous setup had finished: the write-ahead log directory,
  the subject frontier, the log open, then a channel resolve and a preflight. Every record the thread
  appended inside that window landed behind the cursor and was treated as already published, so a turn
  that completed inside it was dropped permanently and silently, underneath a line that had already
  said the stream was live. The boundary is now captured at the bind, before the announcement, and
  substituted on the emitter's first read, so the announced fact is true at the moment it is
  announced. A log that already carries a cursor is a resume and keeps it, because a cursor written by
  a live emitter is the honest one.

  It is substituted rather than written into the log, and that half is what keeps a failed start from
  changing what a later one publishes. A seat whose broker is not up yet loses its emitter at launch;
  a boundary written into the log before that start would outlive it, and the next bind would read it
  as a resume and republish everything the thread wrote while the seat was cut off, onto an events
  channel whose read ACL is not the input channel's. The log's cursor is now written only by an
  emitter that started.

  Migration: a rebind after a lost connection declines to publish two things, and readers who watched
  the old behaviour should expect both. It declines what the thread wrote during the outage. It also
  declines the turn whose own boundary triggered it, because Codex writes a turn's first record before
  it announces that the turn started, that announcement is what a rebind runs on, and a run is never
  opened from the middle of a turn. The first turn to start after the rebind is published in full.
  One case is different and is stated in full rather than in passing, because it is the one a reader
  is most likely to be surprised by: if the emitter had already been publishing this thread and then
  died, its position is in the log, and the rebind continues that log rather than starting where it
  binds. An outage there costs the wait, not the content: what the thread wrote while the plane was
  down, and what it wrote while the plane was already dead, is delivered once the plane is back. Two
  things follow that a reader should not have to discover. A tool result is published as the tool
  returned it, so text a tool read on the seat's behalf from a channel with a narrower reader set
  crosses into the events channel unredacted and unattributed; and a backlog written while the plane
  was terminal is delivered rather than discarded. The session's own record of the user's words and
  the developer instructions is not published in either case. Neither carrier is introduced here and
  neither changes shape; both are the same at the merge base and no new shape is added. What this
  change does alter, on every armed seat and not only the one whose emitter never started, is which
  records reach the stream: what the thread appended between the bind and the emitter's first read
  used to land behind the cursor and be dropped, and it is published now. A whole turn can sit in
  that window, tool results included, so the carrier above covers a stretch of the session it
  previously lost. The reader set that follows from all this is a requirement and not a guarantee:
  the grant does not enforce it. A spawn through the manager gives a seat publish rights on its own
  event channel and nothing else and a spawn naming a different agent's is refused at the door, but
  that fence is the manager's, it reads the concrete form rather than a pattern, and a foreground
  spawn on your own machine grants whatever you name. Read access is minted separately and out of
  band either way, so holding the events readers to at least the width of every channel the seat's
  tools can read is the operator's policy to keep. Nothing is sent twice in either case. A seat launched
  without the event plane armed is unaffected.

  The window above is now graded rather than argued. A test-only setting widens the emitter's setup
  so a fixture can release a whole completed turn into it and assert the turn reaches the wire;
  absent, empty, zero, negative and unparseable all mean no wait, so an uninstrumented seat runs the
  path it ran before. Measured, and the reason the cell was needed: the mutant that deletes the
  boundary rule passed the suite three times in five without it, failing on disjoint cells the two
  times it failed.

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

- 34caaf4: Agent seats no longer export their connection material into the environment every descendant
  process inherits. The broker URL, the creds path, the auth token, the user-mode identity and the
  local control token now ride a private 0600 launch-material file whose path is the only thing in the
  seat's environment; pi, codex and OpenCode drop even that path once they have read it (for OpenCode
  that happens in the `opencode serve` process its seat shim starts, which is also what runs the
  session's tool calls), while claude and hermes keep the reference because their readers are
  short-lived children that start later. A session driven by hand still sets `COTAL_CREDS` / `COTAL_SERVERS` itself, and a
  launch that carries both carriers is refused rather than resolved by precedence.

## 0.24.0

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

### Patch Changes

- 219d33c: `cotal spawn --agent pi --prompt <text>` now delivers the prompt as Pi's initial message (its first turn) instead of silently dropping it; an empty prompt, or one starting with `-` or `@`, refuses the launch. The connector contract no longer describes an initial prompt as something a connector may ignore: a connector delivers it or throws at launch. The other connectors follow the same rule: Claude Code and Codex refuse a prompt that is empty after trimming instead of dropping it, and Hermes refuses an initial prompt outright until its first turn is wired.

## 0.20.1

## 0.20.0

## 0.19.0

### Minor Changes

- 4e8d776: The `cotal_*` tools now refuse an argument they do not model instead of silently
  dropping it. A call carrying an unmodelled key (`owner` or `actor` alongside the
  real arguments) previously succeeded with that key stripped before the tool ran,
  so the caller was told nothing and the tool did something other than what was
  asked. It is now refused by name, on every adapter and on every tool: the MCP
  renderers and pi publish a closed schema and the host rejects the call, while
  OpenCode and Hermes pass the caller's object through untouched and are closed at
  the connector's own dispatch. Tools that take no arguments are closed too: they
  were previously published with no schema at all, so a host had nothing to check
  against and forwarded the extras to be dropped, as is `cotal_inbox`, whose
  arguments four of the connectors replace with their own. Behaviourally breaking
  for any caller that was relying on extra keys being ignored. Every refusal names
  the rejected keys; where the connector is the one refusing it also lists the
  arguments the tool accepts, or says it takes none.

## 0.18.0

## 0.17.0

## 0.16.0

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
