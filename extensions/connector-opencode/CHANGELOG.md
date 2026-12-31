# @cotal-ai/connector-opencode

## 0.256.0

### Minor Changes

- 6c545ae: OpenCode refuses a new agent whose persona or launch options carry `launchOptions.permissions`, on every way of starting one, and names the `launchOptions.permission` map to use instead. OpenCode ignored that list, so the rule in it was never in force. An agent that already has a record still wakes, resumes and recovers. The Manager then says in its log and on the agent's row that the rule is not in force. `cotal ps` shows every startup notice as `startup notice`, the idle-wake notice included, which it showed as `no idle wake` before. An inline manifest launch that is refused for its owner leaves the saved launch file of that run as it was.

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

### Minor Changes

- 60bd920: A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.

## 0.252.0

No changes in this release.

## 0.251.0

No changes in this release.

## 0.250.2

### Patch Changes

- b64cd14: An OpenCode 2 agent's list of Cotal tools now follows its rights while it runs. On a host that checks rights live, the list was built once before the agent signed in, so tools for files, starting agents, workflows and tags stayed missing.

## 0.250.1

### Patch Changes

- 8563e2e: An OpenCode agent's permission rules now hold for the helpers it starts. If a persona's `launchOptions` deny a tool, such as `permission: {bash: deny}`, a helper the agent started with OpenCode's subagent tool could still use it. Tools the rules don't match keep their existing permissions. A rule that allows a tool now holds for the helpers as well, also where your OpenCode config denies it. An agent definition of your own that allows a tool keeps it. Restart the agent for the rules to apply.
- f0b8de1: The Cotal app offers Remove for OpenCode, and it removes the program for real. OpenCode's own uninstaller leaves the program in place, so Cotal now deletes the files it installed itself. If another copy of OpenCode is still on the computer, that one stays and the app says so.
- c82a845: An idle agent on a host without live rights asks the delivery service for them less and less often, up to five minutes apart, instead of every ten seconds. An agent that lost its channel tags tool doesn't see the tool again while its current rights can't be read.
- 1044409: A workflow step that an agent finishes while its mesh connection is away now ends once the connection is back, with its own result: `done`, `blocked` with the reason, or what the agent yielded itself. Until now that result was sent once and then dropped. The step stayed open until its deadline or took the result of the agent's next turn, and the roster went on showing the agent as working.

## 0.250.0

### Patch Changes

- 9353299: Let a Claude Code or OpenCode agent read every file of the skills chosen for it without asking. Those files lie outside the agent's folder, so a Claude Code agent in a mode other than Auto, Plan or Full access was refused or had to ask, and so did an OpenCode agent that asks before it uses a tool.
- 0641d5d: Channel posts can link to the earlier message they reply to.
- 4b01c88: On Linux, OpenCode 2 answers nothing when the user has no file watcher left (`fs.inotify.max_user_instances`). A new agent then failed after two minutes with a message about first-run dependencies. The start now ends at once and says that no file watcher is left and what helps. Listing OpenCode 2's models, commands and skills works without a file watcher.
- 31c6c2a: An OpenCode 1.x agent whose model key was refused shows `auth` in the roster, not only `failed`. The same goes for a rate limit, an unpaid account, a refused request and an error on the provider's side.
- 259ae5a: Start an agent on a shared OpenCode host again after its channels changed. Its start compared the rights of the first start with the present ones and refused with "shared OpenCode requires the stopped original seat". An agent that an older version started has to start once with its earlier rights first. An agent that got a capability now reads that a shared host gives none.

## 0.249.2

### Patch Changes

- 47d13e7: The first OpenCode 1 agent on a computer gets up to 400 seconds to start, also while OpenCode's server answers nothing. OpenCode 1.19.6 installs its own dependencies first and is silent while it does, so a start that needed more than two minutes was stopped, and the next one began the installation again.

## 0.249.1

### Patch Changes

- b1acd26: An agent that signs in as a user keeps its file tools and its channel tags tool. In 0.249.0 they left its tool list about five seconds after the start, unless the host had live rights switched on.

## 0.249.0

### Patch Changes

- f7bb81d: A running session updates its available file, spawn and workflow tools when its credential renews.

## 0.248.0

### Patch Changes

- 5f056ae: An agent can clear old channel posts from its inbox without reading them: `cotal_inbox` with `discard: "history"`, and `channel` for one channel. The answer shows none of them: it says how many were cleared, names up to five of their channels, and counts what still waits. Direct messages, role requests and new posts stay. The agent's start card now counts old posts apart from new messages, for example `unread: 0 new, 200 history`.
- 2f06b16: An OpenCode 1.x agent goes on when OpenCode closes and reopens its project. OpenCode does that when someone signs in to a provider with `/connect` in the agent's terminal, or when a global setting changes. Until now the agent ended there. OpenCode cancels a turn that was running. The agent reports that turn as failed and goes on with its messages afterwards. A turn that a person or the agent's first prompt started is not repeated.
- f0fccc2: A `deny` rule in your OpenCode config or a project's now holds for the agents Cotal starts. Until now a launch allowed every tool and overrode it, on OpenCode 1.x and 2.x. Some agents can therefore do less after this update. An `ask` rule in your config or a project's still counts as `allow`, so agents don't stop to ask. One that you give to a single agent, or in `launchOptions.permission`, still asks. OpenCode's helper agents keep their own limits too: `explore` can no longer edit files or use Cotal tools. With `"*": "deny"` as your last rule for all tools in your config or a project's, an agent keeps the four tools it needs to read messages, answer, post and end its turn; name any other tool it should have. In `launchOptions.permission`, or in the rules of a single agent, `"*": "deny"` takes those four too, unless you name them there. `launchOptions.permission` and `askPermissions` work as before. This needs a supported OpenCode: 1.16 or later in 1.x, 2.1.2 or later in 2.x.
- 16dfc7b: When OpenCode ends while its agent is running, Cotal now says so and says why where it knows: the last line of the agent's boot log under `.cotal/opencode-boot` has OpenCode's exit code, and the reason when the agent ended because OpenCode had unloaded the Cotal plugin. Until now an agent in a terminal left no line at all, and one without a terminal said that OpenCode had ended before the session was ready.
- 7ff47c7: An agent on OpenCode 2.6.7 no longer ends when your list of OpenCode plugins changes, or when the Cotal plugin's files change while it runs. OpenCode sets its plugins up again then, and the agent goes on in the same session. Until now that worked on OpenCode 2.4.3 and 2.5.1 only; on 2.6.7 the agent left the mesh and ended with exit code 1.
- f854a18: On Linux and macOS, `cotal setup` installs the OpenCode plugin while another user of the computer has OpenCode open. It asks you to close OpenCode only when one of your own OpenCode programs runs.
- b7da370: Switching a running OpenCode 1 agent to a model of a provider without a sign-in is now refused, and the answer says what to do. Before, the switch went through and the next turn failed.

## 0.247.0

### Patch Changes

- f831a90: A Codex or OpenCode chat you connected with `cotal_connect` shows as working while it runs a turn. When a turn fails, the roster names the kind of failure, such as a used-up quota or a refused key, until the next turn starts. Until now it always showed as idle.

## 0.246.0

### Patch Changes

- 466435c: A workflow step whose agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason for Codex and OpenCode agents too. A Codex or OpenCode agent reported such a step as `done`, so the workflow went on as if the work had happened. The same holds for the one task of a `once` helper.

## 0.245.0

### Patch Changes

- b3194c9: The roster names the kind of work an agent does. A Codex agent that runs a command shows "shell command" instead of the command, and an agent that waits for an answer shows "question", "input" or "permission".
- 74f55da: The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.
- 7d1eb10: The experimental shared headless host now supports OpenCode 2.6.7 on Linux. It still requires explicit configuration and keeps the existing shared-seat limits.
- f93b202: A first start of an OpenCode 1 agent can avoid a minute spent waiting for a dependency lock, and it can keep running while OpenCode sets itself up. When you choose only a model for OpenCode 1, Cotal checks it in the starting session before the agent joins, and refuses a model of a provider that OpenCode isn't signed in to.
- f93b202: On Windows, Cotal now starts the OpenCode program behind the command file that npm installs. Before, the setup check, the list of models and agents started by the background service failed with an OpenCode that came from npm. For agents that a Manager starts, Claude Code, Codex and OpenCode run by their full path. Unless you chose another program, the first one on PATH decides, so a program of the same name in the project folder isn't started instead.

## 0.244.0

### Patch Changes

- 59c2606: A message that an agent has looked at with a `cotal_inbox` peek no longer comes afterwards with the words "an earlier handoff in this session was not confirmed". The broker repeats what waits every minute, and the connector took the peek for a delivery that had failed. This showed most in Codex, where messages wait while a person's own turn runs. The message now says that `cotal_inbox` has shown it already, in every connector but Hermes, which names no delivery count.
- 6307b69: An OpenCode agent no longer gets the same message again after each failed turn. OpenCode keeps a prompt in its session when the model then fails, so the next turn tells the agent to go on where it stopped. A message is sent again in full only when the session does not hold it. This applies to OpenCode 1.x and 2.x.
- a2f53d0: OpenCode 2.x restores a missing model pin and variant when the plugin reloads by ending the old setup before reattaching to the original session.
  
  When the old and new setups overlap, the new setup takes over the running seat and leaves its session as it is.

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
- 638843b: Choose skills for your own agents from a signed-in client on another computer. The client needs the explicit skills scope, and `cotal host skills deny` blocks adding and changing on the computer that runs the agents.

## 0.240.0

No changes in this release.

## 0.239.1

No changes in this release.

## 0.239.0

No changes in this release.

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

## 0.234.0

No changes in this release.

## 0.233.0

### Patch Changes

- ddf6795: When OpenCode asks permission for a command that is too long to show, the prompt now names the tool and says how large its input is. Before, it named only the action. It still offers only Reject.

## 0.232.1

### Patch Changes

- 8d3bfe1: A permission or question that an OpenCode subagent asks in the background now stays open in Cotal when the agent's own turn ends. Before, the prompt was withdrawn there while OpenCode still waited, so nobody could answer it from Cotal.
- 6c536bf: An OpenCode 2 agent takes messages again once a turn has ended in which OpenCode asked for a permission that Cotal could not turn into a prompt, such as one for a command that holds half an emoji. Such an ask stays with OpenCode and opens no prompt in Cotal. Before, it stopped the agent from reading OpenCode's events, so the agent stayed busy and took no more messages until it was restarted.
- 1482b24: A question or request with a long text can be answered from Cotal also when an emoji stands where its title is cut. Before, the title ended in half an emoji and Cotal opened no prompt: Codex cancelled the MCP server's request, Hermes told the model to ask in its reply, and OpenCode asked only in its own dialog.

## 0.232.0

### Minor Changes

- 3e6e932: `cotal_connection_status` reports `eventChannelIssue` when the session's event publisher has failed and has not finished recovering: when the failure was first seen, and the latest reason, cut at 300 characters. Before, the status said `ready` with no sign of it. The field is not a health check, so activity can still go unpublished without it. A structured Claude Code seat does not report it.

## 0.231.0

No changes in this release.

## 0.230.0

### Patch Changes

- 5a54b0d: `cotal status` is about a quarter of a second faster once the connectors are installed. The CLI and the Manager load a connector's entry without the tool code that only a running agent uses.

## 0.229.1

No changes in this release.

## 0.229.0

No changes in this release.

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

### Patch Changes

- d5f153c: OpenCode 2.x only reminds agents to reply to messages carried by a delivered prompt. A prompt that fails or is cancelled before delivery cannot trigger a reminder on an unrelated turn.

## 0.214.0

### Minor Changes

- 987541f: A signed-in Claude Code, Codex or personal OpenCode conversation that leaves `capabilities` out of `cotal_connect` now asks the approval page to show spawn and run already ticked. The plugin sends a new advisory `suggested: ["run", "spawn"]` beside `selection` on a new request, only to a mesh that advertises `cloudCapabilities.conversationIdentitySuggestions` version 1, and never on a resume. On a signed-in mesh, an explicit empty `capabilities` list with no channels and no role asks for neither: it opens a request with no selection and no suggestion. It is never a grant: the person can untick either item, and the issued grant is what they approved. The gateway option `suggest` is off by default, so other embedders are unchanged, and `suggested` is bound into the resume commitment only when it is present. `cotal app-identity provision` takes `--suggest`, and core exports `CONVERSATION_SUGGESTED` and `checkConversationSuggested`.

## 0.213.2

No changes in this release.

## 0.213.1

No changes in this release.

## 0.213.0

### Patch Changes

- 4666233: Every `cotal_*` tool the OpenCode connector registers is withheld from Code Mode, on all three
  registration paths.
  
  OpenCode's Code Mode tool, `execute`, runs JavaScript that calls other tools, and whatever it calls
  becomes part of `execute`'s own payload. The withholding that keeps Cotal tool results out of
  stored payloads is keyed on the tool's name, so a Cotal tool reached through `execute` is stored
  under a name the withholding does not match, and its result is kept. `options.codemode: false` is
  how a tool is kept out of the catalog `execute` can reach.
  
  The connector registers these tools in three places. Only the shared plugin set the option. The
  native plugin, which is the path a managed seat launches, and the personal in-process gateway both
  omitted it. All three now take one shared constant, so a fourth registration site cannot quietly
  disagree with the other three.

## 0.212.0

No changes in this release.

## 0.211.3

No changes in this release.

## 0.211.2

No changes in this release.

## 0.211.1

No changes in this release.

## 0.211.0

### Minor Changes

- 7b751e3: A viewer can now see when an agent compacts its context inside a running turn. The Claude Code and OpenCode 2.x connectors publish a `cotal.context.compaction` event with an attempt id and a phase of `started`, `completed`, `failed` or `skipped`, and the reason `auto` or `manual` where the app says which. The value is closed: it never carries the summary, the instructions, error text or token counts, and a producer refuses anything else. Claude Code publishes from the plugin's `session.compact` hook for automatic compactions and from the structured seat's compaction status. A compaction between turns publishes nothing. `cotal console` and the dashboard's raw frame text print a plain line for each phase.

### Patch Changes

- f5b4174: The six built-in agent connectors take less disk space. They keep their TypeScript declarations and omit maps to source files the packages do not ship.

## 0.210.0

No changes in this release.

## 0.209.0

### Minor Changes

- 10cf0e7: Let a dedicated Linux Manager share one OpenCode 2 server for self-contained assignments that use only direct Cotal tools. Each worker keeps its own mesh identity and native conversation.

## 0.208.0

### Minor Changes

- ba56fe0: Let a dedicated Linux Manager run private OpenCode 2 coding workers without terminal viewers. Ordinary Managers keep their terminal viewers. When an older preserved seat has no session record, recover its original conversation after exit or refuse to start it.
- 9d53c6a: Install and refresh the Pi extension through Cotal setup. Enable personal OpenCode 2 chats without manual edits to OpenCode settings, keeping existing opt-ins and managed launches separate. Refresh installed Hermes plugins without changing which chats are enabled. Mark the status rows that report personal chat readiness. Clarify Claude Desktop setup and show a restart message that applies to the app using the plugin.

### Patch Changes

- a9168b0: Desktop can set up chats for apps it finds outside the background service’s search path. The setup check and plugin commands use the same search path as Agent apps.

## 0.207.0

### Minor Changes

- 4545803: Add session rename and temporary MCP connection controls to supported OpenCode 2 seats, including browser sign-in on local static-auth seats. Let the Manager fork an idle local session named with `--resume` using the same snapshot path as the saved-session picker.

### Patch Changes

- 2e29a61: An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.
- d2b9cd8: An OpenCode chat you connected yourself now shows its sessions, history, MCP servers, plugins, skills and rules in Cotal, and you can rename it or archive and unarchive the other sessions of its folder.
  
  The controls read OpenCode through the plugin context it gives the connected plugin, and serve the owner only. History starts at the latest compaction and says so. Checkpoints, tasks, settings, accounts, limits and hooks are not served, and no MCP, extension, setting or rule change is offered.
- a8ea4f5: An OpenCode seat stays on the mesh with its launcher running when OpenCode reloads its location while a step is running. The plugin hands the seat to the setup that follows the location's shutdown event, so the agent, the launch and the session stay, and only the hooks and the event loop move.
- 3c54541: The OpenCode plugin can connect a chat you opened yourself to Cotal when its config turns on `personal`, one connection per OpenCode session.
  
  The session is the one OpenCode names to the tool call, never a tool argument, and a signed-in space asks the person to approve it first. A message for a connected chat steers a labelled notice into that session. connector-core adds an in-process form of the gateway tools and lets the personal host take a harness binding, name and transcript position.
- 3c54541: `cotal setup` installs the OpenCode plugin for chats you open yourself and prints the one entry to add to your OpenCode config.
  
  Setup copies the plugin to a folder under the Cotal home with the CLI record it needs, never edits your OpenCode config, and `cotal update` refreshes an installed copy.
- ab7714f: An OpenCode 2.x agent launched with a model stores that model, with its variant, on the session it creates and on a session it continues, reopens or forks that stores none. OpenCode ends a turn on a model it does not list with Model unavailable, and the agent shows a model condition. The agent's naming request carries the same model and is not sent to a session that does not store it. A launch whose model OpenCode does not store on the session ends with an error naming the model.
- ca295c7: Updating Cotal now updates the OpenCode plugin for chats you connected yourself, instead of saying the update is ready while nothing was written.
  
  The plugin folder was written only when the caller reported the files it wrote, which `cotal update` does not. So the update left the plugin unchanged, and a setup without a reporter left no plugin. The folder is now written first and reported after.
- 3c54541: Updating Cotal no longer reloads the plugin a running OpenCode has loaded, so chats connected to Cotal stay connected until you restart OpenCode.
  
  The update stages the new plugin beside the loaded one and OpenCode promotes it at its next start. Until then `cotal status` says the update is ready. `cotal app-identity` refuses a plugin of another release with a restart remedy, so a loaded plugin never runs against a newer CLI quietly.
- 0fd8187: Offer MCP sign-in and the account inventory on OpenCode 2.4.3 seats when the hosted Manager and seat have the same owner, the selected model has a supported provider key in the seat's env vars, and the launcher verifies the private credential store. Credentials stay with that seat lifecycle.

## 0.206.0

### Patch Changes

- c5b0e61: OpenCode 2.5.1 supports native reads, live model choices, Compact, and saved-session forks. When a build does not support a version-gated control, Cotal names the detected version and the qualified versions.

## 0.205.2

### Patch Changes

- 6a069e9: A forked OpenCode 2.x agent whose saved position is the fork notice publishes its activity: the turn it left open is closed as the session recorded it, and later turns are published as they happen. Turns written while it was stuck are not replayed.
- 60e2766: The OpenCode model list is read with the environment a seat is launched with: the seat's OS allow-list, the provider keys OpenCode is given (`OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `NOUS_API_KEY`) and the names listed in `spawn.env`, so `cotal models` offers a model only when a seat would hold the key it needs. A name in the Manager's environment that is not on that list, such as another provider's key or an `OPENCODE_` setting, reaches neither the list nor a seat until it is named in `spawn.env`. A launch sets `OPENCODE_CONFIG_CONTENT`, `OPENCODE_SERVER_USERNAME` and `OPENCODE_DB` for each seat itself, so a `spawn.env` entry for one of them reaches neither the list nor the seat.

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

### Patch Changes

- e4f71bc: An OpenCode agent's session database is now removed when the agent is stopped or retired, and a new agent with the same name no longer opens an earlier agent's database. Each agent keeps its database under `<workspace>/.cotal/seat-stores/<lifecycle>/`, which a restart, a wake or a resume of that agent reopens. The Manager removes the folder when it retires the agent, including a run-once helper that finished, a shutdown and a sleeping agent that is retired, and `cotal spawn` removes it when its foreground agent exits. Startup logs move to `<workspace>/.cotal/opencode-boot/<name>.<token>.log` and stay after the database is removed. Folders left under `.cotal/opencode/<name>/` by earlier versions are not removed. A launch with no lifecycle, such as an example that runs the launcher by hand, still keeps one database per name there.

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

### Patch Changes

- 6c881f4: An OpenCode agent now answers in the same turn when you reject its permission request without a note. OpenCode ends the turn on a rejection that carries no message, so the connector sends `The user declined this tool call` in its place, and the model reads it as the call's result, as it reads a note.

## 0.199.5

No changes in this release.

## 0.199.4

No changes in this release.

## 0.199.3

### Patch Changes

- 70f3def: A forked OpenCode 2.x seat now publishes a start and an end for each of its turns. OpenCode's fork hook writes a notice message under a fixed id that sorts above every later message id, which left every later record of the session behind the connector's read position. The 2.x message source now skips that notice, and reads the copied messages of a fork in the order they were written, so a fork of a session with ten or more messages replays them in order. A seat that was forked and stuck before this release is not repaired: it keeps the position it saved on the notice, publishes nothing more after the upgrade, and now logs that its position is on the fork's notice and not on a removed message. A new fork of the same session starts clean. A fork of ten or more messages whose old seat was interrupted while it replayed the inherited history saved a position in the old string order, and under the new order it can publish some inherited records twice or skip some.

## 0.199.2

No changes in this release.

## 0.199.1

### Patch Changes

- e057940: The Manager stays responsive when OpenCode stalls while listing models. The connector bounds the version check and the 1.x catalog command, stops the timed-out child, and reports the catalog as unreadable.

## 0.199.0

### Patch Changes

- 536060d: OpenCode 2 agents receive their persona and shared briefing before the first turn. Cotal verifies the session instruction entry before starting the seat and reports a startup error if OpenCode cannot confirm it.
- c819996: OpenCode terminal controls, Pi saved-session reads and ACP sign-in recovery now avoid opening extra console windows on Windows.

## 0.198.0

No changes in this release.

## 0.197.1

No changes in this release.

## 0.197.0

### Minor Changes

- 1b4c40a: OpenCode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's OpenCode 2.4.3 sessions recorded for the exact launch directory, read through their running OpenCode background service. The connector never opens the store itself and starts no service; with none running it lists nothing. Each row is titled "OpenCode session" with its date. A selection is exported again, refused if it changed since it was listed, and forked into the new agent's own store through the same approved path as a live fork. A raw session id is still refused.
  
  Connectors gain an optional `sessions.capture`. A Manager calls it when it redeems a saved-session handle and passes the bytes to the launch as `resumeSource.snapshot`. Codex now uses it too, so a saved Codex fork follows the live-fork path and the new seat's record no longer keeps the source thread id.

## 0.196.0

No changes in this release.

## 0.195.0

No changes in this release.

## 0.194.0

### Minor Changes

- 75b1b54: Managed OpenCode 2 seats stay reachable on the mesh while idle. They require OpenCode 2.1.2 or later in the 2.x line and exit if OpenCode unloads the Cotal plugin without reloading it.

### Patch Changes

- 9942d78: OpenCode 2.4.3 is the qualified build for managed native controls, Compact, model choices, and saved-session forks. The connector no longer lists OpenCode 2.0.20 for these features because managed seats already refuse that build.
- d10dc26: Managed OpenCode 2.4.3 seats load an edited Cotal plugin and return to their original session. The replacement reuses the seat's launch settings without restoring its launch file.

## 0.193.1

No changes in this release.

## 0.193.0

### Minor Changes

- 515a81a: Let owners read plain-text history for their current OpenCode 2.0.20 session through native controls. The view omits tool payloads, reasoning and native IDs.
- 4380166: Show the OpenCode 2.4.3 session's goal state in its read-only native Tasks view. Do not expose the goal objective, reason, native identifiers or write actions.

### Patch Changes

- 266fb23: Let owners search a running OpenCode 2.0.20 or 2.4.3 session's model and effort choices without starting a turn or exposing provider configuration. Existing agent commands keep their schemas.
- 0649c1b: Let Manager revision 62 offer a pinned live OpenCode session in the saved-session read and launch its approved snapshot in a separate seat. Keep closed OpenCode stores, raw-ID resumes, and transcript bytes off this route.
- 067168e: Show read-only conversation points for the current idle OpenCode 2.0.20 session. Refresh on its native revert notices and withhold the points while a revert is staged.
- 12639cb: Offer the no-argument Compact command on OpenCode 2.0.20. It queues compaction for the current session and confirms the outcome of that exact request.
- 8cc6786: Show OpenCode 2.0.20's configured automatic compaction preference in read-only Session Settings.
- fd8a50e: Refresh the read-only Session MCP view when OpenCode 2.0.20 reports a connection status change in the launch directory.
- 14559bf: Refresh the read-only Session Rules view when the current session's rules change in OpenCode 2.0.20.
- fd6abe9: Show the current OpenCode 2.0.20 session's native title to its owner and refresh it when renamed in OpenCode. The Session row remains read-only.
- cd1eff5: Refresh the read-only Session Extensions view when OpenCode 2.0.20 reports skill changes in the launch directory.
- 7cfb917: Let qualified OpenCode managed launches on Linux fork an approved local snapshot into a new private database and reopen the resulting session independently. Keep raw-ID resumes and the public saved-session picker unavailable for OpenCode.
- 6100450: Refresh the owner’s Sessions view when OpenCode 2.4.3 archives or restores the seat’s session.
- 4ffe7c9: Let the signed owner stop a selected running background command on OpenCode 2.4.3. Confirm only the matching shell exit, and keep goals, subagents, foreground commands and other sessions outside the action.
- 666e1e8: Show the current OpenCode 2.4.3 session's background commands in read-only Tasks. The view omits command text, output, paths and native IDs, and provides no terminal access or actions.
- fc5b1f3: Show direct background subagents alongside the current goal in the read-only Tasks view on OpenCode 2.4.3. Rows omit prompts, descriptions, output and native IDs, and offer no actions.
- b0c3687: Label OpenCode's bundled skills as Built in in Session Extensions, without changing how project skills with matching names are displayed or how any skill is executed.
- 95c4dc1: Show the configured automatic compaction preference for the launch location in OpenCode 2.4.3 Session Settings.
- deb7cc7: Refresh the owner’s Settings view when OpenCode 2.4.3 reports a configuration change in the seat’s launch directory.
- c2914a9: Show saved prompt boundaries as read-only conversation points for an idle OpenCode 2.4.3 session. Rows do not expose prompt text or offer restore or fork actions.
- d2daa16: Refresh native Tasks when the current OpenCode 2.4.3 session’s goal changes.
- 53b4c4f: Keep OpenCode session-backed owner reads at the verified launch directory. If OpenCode moves the session, the reads refuse until it returns, without changing independent controls such as MCP status.
- de8a8cd: Let qualified managed OpenCode seats capture the exact approved native export over the authenticated local control socket. Refuse changed, moved, running or oversized sources without exposing transcripts on the mesh.
- d47307a: Keep the original managed session, history, and owner connection settings when OpenCode 2.4.3 reloads a local plugin. Do not replay the launch prompt or create a replacement session.
- 3f1041f: Show a connected OpenCode 2.4.3 MCP server's short display title below its configured name in read-only Session MCP.
- 055b664: Notify owner clients to refresh native views when an OpenCode 2.4.3 MCP connection changes in the launch directory. The hint contains no connection details and adds no writes.
- dc9eda3: Show the existing read-only native session panels on OpenCode 2.4.3. Keep the same scope on 2.0.20 and leave unqualified builds unchanged.
- 8335593: Add the no-argument Compact command for OpenCode 2.4.3. It queues compaction in the seat's own session and reports the confirmed outcome without exposing the summary.
- 80d5f8e: Show a private “Failed to load” label for OpenCode plugins that report a load failure, without exposing native errors or paths.
- 4158853: Show the current OpenCode 2.4.3 session’s title to its owner and refresh the read-only row after a native rename. Presence carries no title.
- 73e1a52: Refresh the owner’s Rules view when OpenCode 2.4.3 reports a permission change on the seat’s session. Rules remain read-only.
- 2fa8ef9: Show OpenCode’s reported skill names in Session Extensions when they are bounded plain labels. Keep skill identities and command names unchanged, and leave skill paths and bodies private.
- 104b8e3: Refresh the owner’s Extensions view when OpenCode 2.4.3 reports a skill inventory change in the seat’s launch directory.
- 0f7cc0d: Show bounded one-line OpenCode skill descriptions in Session Extensions. Omit descriptions with path or address syntax, leaving skill bodies, paths, and execution IDs unchanged.
- cba0895: The OpenCode connector can pause and resume delivery and reopen a recorded session on both 1.x and 2.x. Reopening or continuing the session does not rerun the boot prompt. Before pausing delivery, the connector detaches the viewer, confirms the session is idle, and saves the checkpoint. Stopping and restarting the process require a manager with sleep and wake support. A clean shutdown records `quit`.
- fb8b555: Report failed personal Claude Code and Codex connections without closing their tool servers, clean up the managed Codex app-server on startup refusal, and return model presence errors to OpenCode 2.x.

## 0.192.0

### Minor Changes

- 96625ef: Read OpenCode 2.0.20 native controls as the seat's owner without exposing raw native configuration or credentials.

## 0.191.0

No changes in this release.

## 0.190.0

### Patch Changes

- 45b6f86: An OpenCode agent, 1.x and 2.x, now ties each owner turn to the run its event plane shows it in, so `sent` lists the turn with that run and an ACP thread's `session/load` places the owner's words just before their run. The owner's prompt is sent under a message id the connector chooses (`id` on 2.x, `messageID` on 1.x), which OpenCode keeps. The run its user message opens (2.x), or the run its answering assistant opens through `parentID` (1.x), is matched back to the turn. A prompt that is not an owner's turn ties nothing.

## 0.189.0

### Minor Changes

- b6d75d2: An OpenCode 2.x agent serves `options` and `set-option`: its owner can switch it between default and plan mode from the next turn. Plan mode is a copy of the launch's `cotal` agent with a plan instruction and with edit and bash denied, so it only takes tools away. A mode picked in the attached terminal shows on the next read. `@cotal-ai/connector-core` exports `OptionLane` and `optionFlags` for connectors that test their settings against the lane.

## 0.188.0

No changes in this release.

## 0.187.0

### Patch Changes

- da3cbc9: An OpenCode seat, 1.x and 2.x, now publishes a view with the arguments of its shell, file, patch, search and web tool calls, so a client shows the command, the file and each edit's diff without knowing OpenCode's tools. `todowrite` and MCP tools carry no view.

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

No changes in this release.

## 0.182.1

### Patch Changes

- 8eead0e: The desktop app has an Agent apps screen. It lists the application each connector runs (Claude Code, Codex, OpenCode, pi, Hermes and Jcode) with its logo, version and whether it is signed in, and installs a missing one with its maker's own installer in one click, with no terminal. Before you install, each app says which site it downloads from, and a connector that is not one of Cotal's own also shows its package name. When an installer leaves its folder off PATH, the app adds it, and the background service picks the application up. Claude Code and Codex sign in from the app through their own browser sign-in. A connector declares all this in a new `install` field beside `requires`, which the extensions manifest caches and checks.
- 736c508: Publish the start of an OpenCode turn that begins in an idle session before the first model answer.

## 0.182.0

### Patch Changes

- 1f37adb: OpenCode seats launched without a model pin report the model they use after a mesh-delivered prompt in `cotal who` and plain `cotal status`.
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

### Patch Changes

- 2a51ab9: In ACP clients such as T3 Code, a Claude Code tool call now shows while the tool runs, and the model list no longer offers an application it cannot start.
  
  - Claude Code: a tool call shows within about a second of its start while the tool runs.
  - `cotal acp`: lists an application's default model once when its catalog also has a model named `default`, with that model's name and reasoning choices.
  - `cotal acp`: refuses an application whose models the manager could not read, with the manager's reason, in place of offering its default alone. Loading or opening a thread on a running agent of that application still works.
  - Claude Code, OpenCode 2.x and pi: a model catalog read that fails, or that lists no model a seat could run, such as a logged-out Claude Code or a pi without provider credentials, now fails. `cotal models` reports that catalog as unreadable, exiting 4, or 5 with `--harness`, and `cotal acp` leaves the application out with the reason.

## 0.178.0

### Patch Changes

- e44a59a: On OpenCode 2.x, `cotal models --harness opencode` lists every model instead of an empty list, and a pinned model is checked against the server's complete list. OpenCode answers its model list before its plugins have loaded, with nothing or only some providers' models. The catalog now starts a private `opencode serve --stdio` and the seat's model check reads the list only after `GET /api/plugin` lists a plugin, as `opencode models` does. An empty list, or plugins that do not load in time, reports the catalog unavailable with the reason.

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

### Patch Changes

- ec4ab86: An OpenCode 2.x agent that answers a direct message in chat only, with no Cotal reply, now gets one reminder to reply with a Cotal tool. The connector records a reply when `cotal_dm`, `cotal_send` or `cotal_anycast` succeeds. A turn that carried a live direct message, role request or @mention and ended cleanly without one is followed by a single short turn that leaves the choice to reply with the agent. `@cotal-ai/connector-core` exports `MESH_ACTIONS`, the intent-to-tool map the orientation card shows.

## 0.175.3

No changes in this release.

## 0.175.2

### Patch Changes

- 304aa8c: Move the OpenCode plugin's write-ahead-log reap, its authenticated HTTP client and its two `session.error` readers out of `cotal` into a new `plugin-io.ts`. Behaviour is unchanged.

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

No changes in this release.

## 0.174.0

### Minor Changes

- 5053a5e: An agent's owner can now rename the agent, and every client in the space sees the new name while the agent keeps its identity. The `agent` endpoint advances to revision 4 with `set-name` `{ name }`, which only the owner's interactive session may call. The agent checks the name with the shared name rule, refuses the name of another live agent compared lowercased, changes its card's display name and republishes presence at once; refusals are typed with the `ai.cotal.agent.name-refused` detail (`name-invalid` or `name-taken`), and the current name again changes nothing. Messages sent afterwards carry the new `from.name`, and stored history keeps the old one. `CotalEndpoint.setCardName` makes the change, and an endpoint that watches presence reports a changed display name as a `presence` update and a `roster` event. A manager keeps a seat's last shown name apart from its alias and passes it as `COTAL_DISPLAY_NAME` (`LaunchOpts.displayName`) when it starts the seat again after a crash or a preserved resume, so the seat comes back under the same alias and actor with its last name. `ps`, resume commit and name allocation find a renamed seat by its principal, and in user mode a new spawn does not take a renamed agent's actor.

## 0.173.0

### Minor Changes

- e268f34: An agent's owner can now interrupt the agent's running turn, so commands queued behind a turn that hangs can run. The `agent` endpoint advances to revision 3 with `interrupt`, which only the owner's interactive session may call and which answers `interrupted`, or `idle` when no turn ran. A connector offers it through an optional `interrupt()` on its command dispatcher; the OpenCode 2.x plugin posts OpenCode's own `/api/session/:id/interrupt`, and the stopped turn ends as a Stop at the terminal does. An agent never interrupts its own turn.

### Patch Changes

- 82531e6: A failed OpenCode or pi turn now sets the presence `condition`, so observers no longer read it as plain `idle` or `waiting`. OpenCode relays its own error kind as `source` and its message, mapped to `auth`, `rate_limit`, `budget`, `request`, `model`, `server`, `context` or `failed`. pi relays `failed` with its error message. A turn someone stopped sets none.
- a5e9eea: An OpenCode agent no longer offers `/reconnect` to remote callers. The agent endpoint's `commands` list leaves out the `/reconnect` the connector's launch injects, and a `command` that names it ends `refused` with `failed-precondition` instead of running and dropping the link its answer needs. `/reconnect` still works at the agent's terminal.

## 0.172.2

No changes in this release.

## 0.172.1

No changes in this release.

## 0.172.0

### Patch Changes

- d4ae15d: When OpenCode is too old to start, the connector tells you to replace the executable it checked, not a non-executable file found earlier on PATH.
- 61f6891: Spawning OpenCode with an unsupported `opencode` on PATH now ends in one line that names the file, its version, the supported lines and how to install a supported OpenCode. It no longer prints a line of the bundled connector and a stack trace. Any other launch refusal also ends in its one-line reason.

## 0.171.5

No changes in this release.

## 0.171.4

No changes in this release.

## 0.171.3

### Patch Changes

- a5ec351: `cotal spawn --harness opencode` now exits non-zero when the OpenCode server stops on its own before its Cotal session is ready, even when OpenCode itself exits 0. It used to forward that 0 and report success for a seat that never joined. A server that exits with an error keeps its own status, and the boot-log message is unchanged.

## 0.171.2

### Patch Changes

- a55bdb0: Refuse invalid spawn arguments and inaccessible working directories before provisioning credentials, reject pi resume flags, and remove Hermes launch credentials, sockets and disposable profiles after stopping.

## 0.171.1

No changes in this release.

## 0.171.0

### Minor Changes

- edd19cc: An agent owner's interactive session can now list an OpenCode 2.x agent's own commands and skills and run one, such as `/review`, which waits for the agent's next idle turn and can be cancelled until it starts, and the broker refuses every other caller.
  
  `@cotal-ai/core` advances the `agent` endpoint's cluster to revision 2 with four commands. `commands` lists `{ name, target, description?, inputHint? }` entries or answers `{ supported: false }`. `command` queues one by `{ target, name, args? }` and answers its `{ id }` at once. `command-cancel` cancels a queued command by id, and `command-state` reads whether it is `queued`, `taken` or `started`, was `cancelled`, was `refused` with `not-found`, `failed-precondition` or `unavailable`, or ended `unknown`. The four declare the `owner` authority word only, so an interactive ledger row gets their caller rows, and no grant row can name them. `@cotal-ai/connector-core` adds `openAgentEndpoint`, the one owner of the agent serve, which replaces `openPromptDesk` and serves the prompt desk beside a command lane. Every `MeshAgent` with a user-auth credential opens it, with the connector's `commands` dispatcher or none. A command starts only while no turn runs. At most 8 are queued, with no time bound, stopping the agent refuses every queued one, and the agent remembers the last 32 to end. A connector takes each queued command with `dispatchNextCommand()` when `MeshAgent` emits `command`. An open or static mesh serves nothing yet. `@cotal-ai/connector-opencode` lists `GET /api/command` by name and `GET /api/skill` by id and runs a command through `/command` and a skill through `/prompt`. A first-turn command carries the persona's `system` field as a first message does, though OpenCode 2.2.5 passes it to the model for neither, and right after a command turn, waiting messages go first.

### Patch Changes

- 30b945b: Move the OpenCode plugin's shared seams (retirement and settle tokens, the model refusal check, the bounded settle and the surfaced inbox batch) out of `plugin.ts` into `plugin-seams.ts`. `plugin.ts` re-exports them, so imports and behaviour are unchanged.

## 0.170.0

No changes in this release.

## 0.169.0

### Minor Changes

- a59864f: A connector's local control endpoint no longer trusts whoever holds its name, and sessions launched before this release must be restarted. A hook used to send the endpoint key in its first frame and print whatever came back, so another local user who took the socket or pipe name after the connector's server exited received the key and could answer the hook. Each connection now runs the control exchange: the client and the server each prove with HMAC-SHA256 over fresh nonces that they hold the key, the reply carries a MAC, the hook's delivery receipt carries a MAC over that reply, and neither side sends the key. Every line is bounded in bytes before it is parsed, every reply included. The lifecycle hooks, the Manager's cooperative stop and session calls, and the Hermes Python hooks all move to it. The Hermes bridge adapter now presents a token derived from the key (HMAC-SHA256 over `cotal-hermes-bridge/1`) in place of the key. A client waits at most 1 second for the server's proof, and a server drops a connection that proves nothing within 5 seconds.
  
  The exchange has a version, `CONTROL_PROTOCOL_VERSION` (1), that travels with the key: `LaunchSpec.control` is now `{ path, token, version }`. The key moves to new carrier names: the launch material carries `controlKey` and `controlVersion`, and a hand-driven session sets `COTAL_CONTROL_KEY` and `COTAL_CONTROL_VERSION=1`. A hook or connector from an earlier release finds no key in a new launch, so one that requires a control endpoint refuses to start, and this release refuses the old `controlToken` and `COTAL_CONTROL_TOKEN`. An earlier Hermes launcher mints its own key and keeps running its own sidecar and gateway. A key without a version, a version a build does not speak, and a peer of another version are all refused, with no fallback. A hand-set key with whitespace around it and a version set without a key are refused, by the TypeScript and Python readers alike. A Claude Code session that reloads its plugin after the upgrade re-reads launch material written before it, which has no version, so it refuses until the session is restarted. `materialEnv` takes `control` (the endpoint) in place of `controlToken`, and `controlEndpoint` takes the launch's artifact list as its third argument.
  
  Off Windows each launch's control socket now sits in a directory of its own, `cotal-ctl-<id>` under the temp directory, named from the key. Minting the endpoint creates it with mode 0700 and refuses one that already exists, the server checks its owner and mode before it binds and never creates it, every client checks it before it connects, and the launcher removes it with the launch's other artifacts. A directory that is missing or fails the check counts as no endpoint, so a hand-driven `COTAL_CONTROL_SOCKET` must point into a private directory that exists. A Hermes stop now waits for the gateway to exit in every mode before it removes that directory, and keeps the directory when it cannot prove the exit. Hermes standalone mode keeps its own `cotal-hermes-*` directory instead, which nothing removes. The Hermes bridge socket moves beside the control socket, and a Hermes adapter whose bridge directory is not private reports a permanent error instead of a connected platform that drops its replies. `@cotal-ai/core` exports the exchange (`clientExchange`, `serverExchange`, `controlCall`, `checkControlSocketDir`, `assertControlSocketDir`, `assertControlEndpoint`), and `clientExchange` and `controlCall` require `maxReplyBytes` as a finite, non-negative whole number; `tokenMatches`, `AUTH_DEADLINE_MS`, `MAX_FRAME_BYTES` and `HANDOFF_RECEIPT` are no longer exported by `@cotal-ai/connector-core`.

### Patch Changes

- 893267b: Correct the references for OpenCode 2.x model catalogs, explicit space selection, and service log deletion.
- 320fd05: Report application startup failures truthfully, retain actionable diagnostics, leave unsupported event planes off by default, and distinguish unavailable applications from missing executables during setup.

## 0.168.0

No changes in this release.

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

- c23de83: Keep internal connector helpers and types module-private while preserving the published package exports.

## 0.165.4

No changes in this release.

## 0.165.3

No changes in this release.

## 0.165.2

### Patch Changes

- 9c47f34: Setting a channel quiet now makes its ambient that is already waiting pull-only, and muting it makes everything already waiting from it pull-only, mentions included. Leaving a channel with `cotal_leave` makes its waiting ambient pull-only too. Before, those posts still entered the next turn, so an agent that quieted or left a busy channel got its whole backlog injected anyway. A message a host is already handing to the agent keeps its lane, and everything lowered stays readable with `cotal_inbox`.

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.

## 0.165.0

### Patch Changes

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

No changes in this release.

## 0.164.0

### Minor Changes

- 471b464: Publish bounded tool inputs and results to permitted event readers and show them in interactive console details and dashboard Work turns.
  
  Payloads use a separate owner-scoped rail. Owners and space admins can read them by default, while another owner needs an explicit concrete event-channel grant. Cotal tool payloads are excluded. Use `--no-event-payloads` or a persona's `eventPayloads: false` to retain names and times without publishing inputs or results. The credential grant enforces withholding. The Manager cluster advances to revision 49 for the optional boolean `spawn.eventPayloads` input.
  
  Full backups retain payload frames and their owner-scoped subjects. Registry-only restores leave payloads empty. New backups use format v3, and restore continues to accept the exact v1 and v2 inventories. A space without the payload stream keeps publishing tool names and times and reports that payloads are unavailable until its broker setup is upgraded.

## 0.163.5

### Patch Changes

- 0ee8e89: A failed OpenCode launch now ends on the connector's own reason. When the plugin refused to start, for example under a name whose transcript the state root cannot continue, the launcher's final line was a generic "exited before its Cotal session was ready", and that line is all the Manager reports as a failed launch's last output. The final line now repeats the connector's last message.

## 0.163.4

No changes in this release.

## 0.163.3

No changes in this release.

## 0.163.2

### Patch Changes

- 5712551: Block the event plane when a fresh state root reuses a principal with retained transcript frames and no local acknowledged frontier. The launch refuses only on a space that requires events; elsewhere the seat starts and the connection status keeps the reason. OpenCode waits for the mesh join before announcing its managed session. Existing append expectations and broker permissions are preserved.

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

### Patch Changes

- 39ab906: `cotal models --harness opencode` now lists models on OpenCode 2.x instead of reporting the catalog unavailable. The connector runs `opencode api --standalone GET /api/model`, which starts a private OpenCode server for the one request, and returns each model as a `provider/model` ID with its variant names. A refused request, a reply that is not a model list, or no answer within 6 seconds reports the catalog unavailable with the reason. OpenCode 1.x listing is unchanged.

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

No changes in this release.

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

### Patch Changes

- 259106b: OpenCode 2.x seats now publish the AG-UI event plane, so launches with events on, the default, no longer exit on OpenCode 2.x.
  
  The 2.x connector reads the session it launched through OpenCode's message list and publishes the same events as 1.x: run boundaries, assistant text, and each tool call's start and end, with tool arguments and results withheld and reasoning off. A turn's end and its outcome come from the record OpenCode 2.x writes into the session, so a failed turn ends its run with `RUN_ERROR` and an interrupted one as an ordinary end. A registration that requires events now arms on 2.x as well.

## 0.155.2

No changes in this release.

## 0.155.1

### Patch Changes

- 85c1358: Let fresh OpenCode launches finish their first-run preparation and keep failed boot logs for diagnosis.
  
  The launcher now waits the full two-minute cold-start window, keeps probing until the session is ready, and retains private per-launch server output after exit. Startup failures say what was still pending and how to retry without truncating the diagnostic around a database path.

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

### Patch Changes

- ce9c35e: OpenCode 2.x no longer treats a refused plugin setup as completed. A repeated call validates again,
  concurrent callers share the setup result, and a completed session releases its setup slot only
  after teardown finishes. Later location boots still start no duplicate agent.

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

### Patch Changes

- f5251ae: An OpenCode agent name now has one launcher at a time. Two launches that overlapped both passed the server-record check, which runs before the version probe and the spawn, so both started a server on the agent's SQLite database. The launcher now first claims the name with core's advisory lock, `launch.lock` in the agent's directory, and holds it until it exits. A second launch is refused as already running, and a claim left by a launcher that died is reclaimed. `@cotal-ai/core` exports the lock as `@cotal-ai/core/advisory-lock`, so the bundled launcher can use it without the barrel.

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

### Minor Changes

- e7fbeb8: `cotal_spawn` takes `once: true` with a `prompt` to start a helper for one task. The manager relays the prompt to the helper as its only turn and stops the helper when that turn ends or when the deadline passes. The deadline is one hour unless `deadline` sets another, and `-1` sets none. A spawn that succeeds names the task's goal in its result, and `goal-result` reads how it ended. A task that ends without the helper ending its turn may have run in part or in full, and nothing runs it again. A once spawn needs no `run` capability.
  
  The manager's `spawn` command takes `once: { deadlineMs }`, and the manager contract revision is 44. The task is served only after the spawn's succeeded terminal is written, so a manager that restarts before then cancels the task as never served. A seat hands a once task to its harness at most once. When it cannot confirm the harness took the task, it reports that with the new self-mode `turn-unconfirmed` command, which fails the task with `delivery-unconfirmed` and stops the seat. A manager that inherits a once seat it cannot hold ends the task without serving it, says so in the outcome, and answers that seat's every `turn-pending` with `stop` while its debt stays recorded.
  
  A connector declares `supportsTurnRelay` to take a once task: Jcode, OpenCode, pi and Claude Code do. A connector whose seat needs a confirmed startup declares `onceNeedsConfirmed`, and the manager serves its task only when the runtime reports the startup watch ended `confirmed`. Claude Code needs it: a once launch waits for Claude's development-channels prompt and then its `confirmNotice`, the line saying `server:cotal` messages reach the session. A runtime declares `reportsStartupOutcome` and its handles report `startupOutcome()`; the built-in pty runtime, tmux, cmux, herdr and orca do. A connector may declare `turnFrameLimit`, and a once prompt whose task does not fit it is refused at admission. A once exit registered with `registerOnceExit` may answer false to decline, and the seat then keeps reporting instead of exiting. A connector whose seat launches processes outside its own implements `retireAfterExit`, and the manager keeps the task's debt until that hook proves them gone. Jcode records each native launch of a once seat under the seat's uid for that proof, and a Jcode once seat always starts a fresh session, never one an earlier seat of the same name left in its home.

## 0.134.0

### Minor Changes

- 8b80ca6: Every connector now hands its agent the same briefing, composed once in `@cotal-ai/connector-core` (`briefing(config, harness)`): identity, orient first, feedback, mesh-first delegation, durable workflow runs, where to talk, how a peer message arrives, how to reply, attention modes and reply etiquette. Codex, Jcode, OpenCode, Hermes and pi used to carry their own shorter copies and drifted; each now adds only the sentence that says how a peer message appears in its context. `docs/agent-briefing.mdx` is generated from the module (`pnpm gen:briefingdoc`) so a wording change shows as a diff of what each harness reads, and `pnpm check:docsbundle` fails when it drifts.
  
  A conversation that joins through `cotal_connect` (the Claude Code plugin in a session you opened, Claude Desktop, a hosted connector) used to be told only how to connect and listen; the connect result now carries its orientation card and the briefing. The Claude Code session-start hook hands the orientation card over at startup, resume, fork, clear and compaction, or with the next prompt when the seat was not bound yet, so the model has its bearings without asking. `orientationCard()` is the one rendering the `cotal_orientation` tool, the connect result and the hook share. Hermes' `setupProfile` takes the seat's `config` to render the briefing into `SOUL.md`.

## 0.133.13

No changes in this release.

## 0.133.12

### Patch Changes

- 13499c0: Rewrite the Fundamentals concepts as direct MDX and separate Architecture's detailed contracts into their reference pages. Include complete Markdown and schema inspection content in offline documentation. Update documentation pointers and offline checks for the renamed sources.

## 0.133.11

### Patch Changes

- 9182cfc: Restore the tool specs' and gateway's zod namespace import. The by-name imports released in 0.133.9 made the bundled claude, codex, hermes, jcode and opencode connectors throw `Class2 is not a constructor` when imported, so a fresh `cotal setup` failed its first connector seed.

## 0.133.10

### Patch Changes

- 13e667e: An OpenCode 2.x setup that the host refuses no longer leaves its mesh agent joined: the agent start is queued only after the host's hook and tool registrations succeed.

## 0.133.9

### Patch Changes

- 69f469b: The OpenCode 2.x adapter ignores execution events from other sessions before its own session id is known, so another session's turn can no longer leave the adapter permanently busy.

## 0.133.8

### Patch Changes

- 174b09c: In the OpenCode 1.x adapter, a message that arrives while a turn runs now drives its own turn after the user stops that turn, instead of sitting buffered until unrelated traffic arrives.
- 63aa37e: In the OpenCode 2.x adapter, a focus @mention that arrives while a turn runs is now delivered when that turn ends, instead of being dropped.

## 0.133.7

### Patch Changes

- 1cf7309: A launcher whose agent session never comes up now exits 1 even when the opencode server exits cleanly on SIGTERM, instead of reporting the failed boot as exit 0.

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

### Patch Changes

- d776fcf: Share the OpenCode adapters' surfaced batch so a native prompt cannot replace the messages carried by an active turn. Queued messages remain pending for a later eligible turn. Update the Claude Code connector's comment naming that acknowledgment boundary.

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

No changes in this release.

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

No changes in this release.

## 0.127.1

No changes in this release.

## 0.127.0

No changes in this release.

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

### Patch Changes

- f715048: The OpenCode 2.x connector no longer acts on a model check that settles after its teardown. A refusal that arrived late used to exit the host process, and a model listed late used to start a mesh agent that was already stopped, which surfaced as an unhandled `cannot start a stopped mesh session`. Both are now ignored once teardown has begun.
- 74f07c3: Replace unavailable working-file citations in OpenCode 2.x adapter comments with self-contained contract notes.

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

### Minor Changes

- 5c85ef3: `cotal ps`, `cotal models` and `cotal runtimes` write one structured document with `--json` and a plain report with `--plain`, and exit by the structured outcome table. A read that could not read part of what it was asked for, such as a manager that did not answer a census, is `partial` and exits 4, with a warning naming each part it could not read. A mesh a structured command cannot resolve or reach is refused before any request with a stable code (`TARGET_NOT_FOUND`, `TARGET_UNAVAILABLE`, `AUTH_REQUIRED`, `PERMISSION_DENIED`, `DEPENDENCY_UNAVAILABLE` and others) and exits 2, and under `--json` that refusal is one envelope. The user-auth provider names why it could not issue credentials (signed out, service unavailable, refused), so that refusal carries the right code. `cotal version --json` with an unreadable extensions manifest is now `partial` and exits 4. A connector's `listModels` can return `unavailable` with a reason when its install has no catalog to list; the manager then reports it `supported: false` instead of a failed read, and OpenCode 2.x does so instead of failing `cotal models`. An installed connector the manager cannot load makes `cotal models` partial with its load error, and a home folder reached through a symlink is no longer read as a project with a stopped mesh.

  Breaking: `cotal ps --json` writes one envelope whose `result.items` are the manager rows, instead of one row per line. An incomplete manager census exits 4 instead of 1, and a mesh `ps` or `models` cannot reach exits 2 instead of 1. The human reports of `ps`, `models` and `runtimes` are tables, and `ps --wide` prints one record per seat. See the upgrade notes.

## 0.90.1

## 0.90.0

## 0.89.0

## 0.88.0

## 0.87.0

### Patch Changes

- af82e8d: A seat's launch-material directory (`cotal-launch-*` in the OS temp dir, holding the broker URL, the creds path and the control token) is now removed when the seat's process exits. Before this change a Claude seat left it behind after `cotal stop`, while the persona file and control socket of the same launch were removed. `materialEnv` in `@cotal-ai/connector-core` now takes the launch's artifact array as a second, required argument and appends the material's private directory to it, and every connector returns that array on `LaunchSpec.artifacts`, so the manager, the pty runtime and the foreground `cotal spawn` remove it the way they remove a persona file. Each connector now writes the material after its last refusal, so a refused launch leaves no material file behind. The second material file the Hermes launcher writes for its gateway child is not covered by this change.

## 0.86.0

### Patch Changes

- 70331ab: The OpenCode 1.x plugin's teardown and session-swap comments now state the rule the code beside them keeps, in the present tense, in place of accounts of earlier revisions and of how a review caught them. The swap note no longer names a `drivePending` flag the code does not have. No behavior changes.

## 0.85.0

## 0.84.0

## 0.83.0

## 0.82.2

## 0.82.1

## 0.82.0

### Patch Changes

- 45c0d12: On OpenCode 2.x, a peer batch is acked only by the end of an execution that started after the batch was submitted. An end observed while idle, a replay of one, or an end positioned before the running execution started (even after a late copy of an earlier start) no longer acks a newly submitted batch, and a failed prompt submission no longer lets a second batch into an execution that is still running.
- c428383: The OpenCode launcher now stops its server on SIGINT or SIGTERM from the moment it starts it. The handler used to be installed only after the plugin's session handshake, so a graceful stop during the boot, which can take a minute on a cold server, ended the launcher and left the server running on the agent's database, with a `serve.pid` record that refused every later launch of that name until the server was killed by hand. One handler now stops the server and, once it runs, the TUI.
- 3ed1942: The OpenCode launcher now records each server in a file of its own, `serve.<token>.pid` in the agent's directory, and removes only that file when the server exits. Every launch of a name used to share one `serve.pid`, and the launcher's exit handler removed it unconditionally, so a handler that ran after the next launch had started its server removed that server's record, and the launch after that started a second server on the same database. A launch now checks every record in the directory, including a `serve.pid` left by an earlier version, refuses while any names a running server, and removes the records of servers that are gone.
- a33cd0b: The OpenCode 2.x adapter no longer starts a turn once its teardown has begun. A message handled after the disposer started, or a drive waiting on session creation when it started, used to be submitted to OpenCode as a new turn whose batch was never acked because the seat was going away. `drive` now refuses on entry and again after the session await, as the 1.x adapter does.

## 0.81.1

## 0.81.0

### Minor Changes

- a84a620: The OpenCode plugin holds a native prompt behind every turn end still settling on its session, not the latest alone, and a prompt already waiting follows each turn end reported while it waits. A turn that ends twice, by its error and by the idle that follows, had its barrier replaced by the later turn end, whose position read could answer first and delete it while the error's read was still pending, so a prompt typed in that window landed ahead of the error's position and the failed turn closed as a finish with its successor carrying the error; a prompt that arrived between the two ends waited on the first barrier alone and went through once that read answered, ahead of the idle's position.

### Patch Changes

- 37d6f81: The OpenCode 2.x connector refuses a session whose registration requires events, through the same arming decision the other connectors use. It refused only when `COTAL_EVENTS` was set, so launch material carrying `eventsRequired`, or `COTAL_EVENTS_REQUIRED=1` on the user-mode env fallback, started a session with no event plane on a space that requires one.
- 1617637: On OpenCode 2.x, a message that arrives while a turn runs now goes out as the next turn as soon as that turn succeeds, fails or is interrupted. The adapter used to buffer it and wait for an unrelated arrival to wake the seat, so a role request could outlive its ack wait and be handed to another holder of the role. A boot prompt held back by a running turn goes out at the turn end the same way. When a turn ends before OpenCode answers the request that submitted it, the adapter waits for that answer before it submits again, so the boot prompt or a run turn is not sent twice. A failed turn's own batch is not resubmitted at once, so a turn that keeps failing does not loop. A turn-start or turn-end event that the session's durable event log places at or before the end of the last turn is ignored, as is a turn end with no turn running, so a replayed turn does not hold the seat busy, settle the next turn's messages before that turn runs, or resubmit a failed batch. A turn-start or turn-end event without a log position is ignored and logged, since it cannot be told from a replay.

## 0.80.0

### Minor Changes

- fded3ab: A seat never leaves the mesh because its event plane stopped, and the plane comes back on its own. The emitter holder re-establishes the plane at once after any failure, then every second while it stays down, by a fresh start that replaces the emitter: it reopens the write-ahead log, settles any pending frame, and builds the connector's mapper from the run the log has open before reading on. A turn that ends while the plane is down keeps its terminal, as does one whose terminal's own log write failed, and the re-establish closes that run with it once it has read on; every turn that ends during one outage keeps its own terminal, placed on the last turn the source had begun at the position the terminal was reported at (a turn the mapper opens no run for takes its terminal and publishes nothing, and a repeated terminal replaces nothing), a terminal is owed to its run until the frame carrying it freezes, a terminal reported with the plane up goes to the emitter at the hook too so a flush still reading when the next prompt lands closes the turn with its own terminal, and when the next prompt was already written before the plane came back the failure is published in place of the finish that prompt would have synthesized, in a frame of the failed run and ahead of the next run's first. The mapper contract gains `{ turn: true }` for a record that begins a turn and opens no run. `DurableSource` gains `end()`, the cursor after the last complete record as of the call, which every connector's source implements; the holder's hooks gain `sourceEnd`, `closeRun` returns a promise that resolves once that position is read (the Claude Code hook awaits it before replying), and the emitter takes a `ReportedTerminal` through `queueTerminal`, with `waitingTerminals`, `takeOwed`, `unsettled` and `seedLastTurn` beside it. The wait between attempts is fixed: it neither doubles nor caps, so the plane is back within a second of the fault clearing. The pi adapter's start factory, re-entered by the re-establish, checks the native file instead of reading an acknowledged cursor as a vanished file, and seeds its mapper from the pending frame. A transcript line that is not a record is stepped over and reported on every connector, the jcode journal wrapper included, and one written past the position a terminal was reported at does not hold that terminal: it is placed after the records before it, as is a terminal reported past a record no read answers, such as an OpenCode part still filling when its turn died, which used to hold the turn end reading the session without end; the OpenCode source now reads every record at or before the end reported at a turn end as settled, so that part no longer stops the turns after it from publishing. A terminal reported while the very first start is still waiting on the broker reaches the emitter before its first read, where it used to be queued behind the flush that read past it and close the next turn. On a space that requires events the seat used to exit with code 1 instead; for Claude Code that exit was the "MCP server cotal has disconnected" banner, and Claude Code restarted the server on the next tool call. The `eventPlaneStopped` sink no longer takes `required` or `stopSeat`, the holder's `onError` receives the delay before the next re-establish (`0` for at once) and `retryMs` is that fixed wait, the Claude and OpenCode mappers take `resumeRunId`, and a reported unreadable-line reason carries no text from the record itself.

## 0.79.0

## 0.78.1

## 0.78.0

### Patch Changes

- 5a147d5: On macOS and Linux, the process that becomes an OpenCode agent's `opencode serve` now writes its own pid to the agent's `serve.pid` before the server starts. Before, the launcher wrote the record only after the server had started, so a launcher killed in between left a server holding the agent's database with no record, and the next launch of that name started a second server on the same database. Windows still records the server from the launcher after the start.

## 0.77.1

### Patch Changes

- a1948eb: The Codex and Jcode hosts now arm the event plane when the session's registration requires events, even without `COTAL_EVENTS`. They used to read only that flag, so a hand-driven user-mode launch with `COTAL_EVENTS_REQUIRED=1`, or a custom launcher that passed `eventsRequired` with events opted out, ran with no event plane and the required-events policy never applied. The Claude, OpenCode, Codex, Jcode and Pi launches that carry `eventsRequired` now also set `COTAL_EVENTS` and the workspace root when the launcher passed `events: false`, so the armed session has a place for its event log. Both decisions go through `launchArmsEvents` and `eventPlaneArmed` in `@cotal-ai/connector-core`; an OpenCode 2.x session still reads only `COTAL_EVENTS`.

## 0.77.0

## 0.76.0

### Patch Changes

- cfb6b52: An OpenCode launch no longer refuses to start because of a recorded server that exits during the liveness check. `ps` also fails for a pid that is gone by the time it runs, and that failure used to read as a server the platform could not inspect, so the launch failed with `agent "<name>" is already running`. The check now probes the pid again after a failed `ps`, and only a pid that is still present keeps the fail-closed answer.
- ba76f78: An OpenCode seat whose turn outlasts the consumer's ack wait no longer loses the role request it is working on to another holder of the role. The connector acks a batch only when its turn ends, and the 60-second ack wait used to run out under a longer turn, so the broker handed the same anycast to a second worker while the first was still on it. The batch a turn carries is now held in flight, and while it is held the agent restarts each delivery's ack wait with JetStream's in-progress ack at half the wait. A failed turn or a stop releases the batch and a crashed seat stops renewing it, so it redelivers after one ack wait as before, and a success or a user Stop acks it. Queued messages are not renewed, and the bounded inbox no longer evicts a held message to make room for them, which had stopped its renewal and left the finished turn nothing to ack. Renewal stops for good once the agent can no longer vouch that it still holds a copy: the wait ran out between renewals, the link was down past it, or the copy's connection was torn down. A durable `Delivery` now carries `redelivery` (the broker's delivery count, the consumer's ack wait, and `working()`), an `InboxItem` carries `deliveryCount`, and a frame marks a copy the broker delivered more than once as redelivered. Delivery stays at-least-once: a request can still run twice, so work with side effects that must not repeat needs its own ownership or idempotency key.
- d6c1c4d: An OpenCode agent launch no longer fails with `EISDIR` when an empty directory sits at the agent's `serve.pid`. The launcher now treats that directory as no record, removes it, and starts the server, and a directory that vanishes before that removal also counts as no record. A directory that holds files is refused with `ENOTEMPTY` and left in place, and an unreadable record still fails the launch.

## 0.75.0

### Patch Changes

- 8bfe324: The OpenCode 1.x plugin's teardown comments no longer say a seat has two ways out. They now state that every way a running seat stops goes through `shutdown` and its shared teardown, which includes a required event plane that stopped for good and exits 1. No behavior changes.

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
- 3fbdbef: Comments in the OpenCode connector name the code they point at by symbol instead of by line number. Three of those line numbers had drifted onto unrelated code, so the 2.x session handshake comment and the turn-wedge stop cell's rationale sent a reader to the wrong place. They now cite `sessionReady` in plugin.ts, `clearErrorRetry` in `quiesce`, the `stopping` refusal in `drive`, `buildLaunch` in extension.ts and `modelReady` in plugin2.ts. No behavior changes.
- 5a17a92: The OpenCode launcher's lifecycle now lives in `launch`, bundled as `dist/launch.js`, which takes the argv of the TUI to attach and, optionally, extra env for the server, built only once no seat of that name is running. `dist/serve.js` runs it with the `opencode` TUI, as before. The frontier-faces example ran a hand-kept copy of this lifecycle with its face viewer, and the copy had drifted: a face seat kept running after its server exited, refused to start over a `serve.pid` whose pid an unrelated process had reused, and passed the server password on the viewer's argv. It now calls `launch` with the face viewer, which reads the password from `OPENCODE_SERVER_PASSWORD`, and composes its persona file in that env step, so a refused second launch leaves the running seat's persona untouched.
- edfb4cd: An OpenCode agent launch no longer fails with `ENOENT` when the previous launch of the same agent removes its `serve.pid` record while the new launch is checking it. The launcher now reads the record once, treats a record that is gone as no record, and removes a dead one without failing if it has already been removed.
- b3f3ac8: Restate the comment above the OpenCode plugin's `shutdown` as the rule it carries: the exit waits for the shared teardown to settle and runs whether that teardown resolves or rejects. It no longer compares the exit with an earlier version, a comparison that suggested a teardown that throws keeps the process running. No behavior changes.

## 0.69.0

### Minor Changes

- 5dfd357: The OpenCode launcher keeps the server password off command lines and stdout. The 1.x TUI reads it from its environment instead of `attach --password`, and the headless `[cotal-serve]` line now carries only `port` and `session`. A headless host that drives the server passes its own `OPENCODE_SERVER_PASSWORD` to the launcher; without one, the launcher mints a password per launch as before.

### Patch Changes

- 5838b9d: The OpenCode event mapper now exposes only what the plugin calls: `map` and `forgetOpenRun`. It dropped `closeOpenRun`, `openRun` and `diagnose`, which nothing shipped called. The run closes the record stream cannot see, at `session.idle` and `session.error`, go through the event holder and never went through the mapper, and `diagnose` could only ever report that no assistant record had arrived. No behavior changes.

## 0.68.0

### Minor Changes

- 585fdb2: Connectors launch on the model and variant their launcher resolved. `LaunchOpts.model` and `LaunchOpts.variant` are now the launcher's resolved values (the flag, else the agent file's `model:` / `variant:`), and every connector renders them as given instead of reading the agent file again in `buildLaunch`. Before, a model the launcher did not resolve was taken from a later read of a file that could have changed since, so the seat could run a model the launcher never checked or recorded, and a supervised restart re-read it each time. The in-session config takes the model and variant from `COTAL_MODEL` / `COTAL_VARIANT` only, so the card and the orientation pin no longer report a model the seat was not launched on. The Hermes connector no longer falls back to `HERMES_MODEL` from the spawning process, including one `spawn.env` forwards; set the model with `--model` or the persona's `model:`. Code that calls `buildLaunch` directly must pass `model` and `variant` itself.

### Patch Changes

- ad30240: An OpenCode 1.x seat whose instance the host disposes now ends instead of staying up off the mesh. OpenCode disposes an instance while its server keeps running, for example after a global config change or on `POST /instance/dispose`, and the next request loaded the plugin again from its process-wide cache. That handed back the stopped seat: the server kept running with the agent off the mesh, every `cotal_*` tool and native prompt was refused, and the manager still listed the seat as running. `dispose` now runs the same teardown as a stop and then exits the server, and the launcher closes the attached TUI when its server exits, killing a stopped or unresponsive one after 3 seconds, so the manager sees the seat end.

## 0.67.0

### Patch Changes

- 7f909a1: Remove sentences from the AG-UI holder and the Claude Code and OpenCode AG-UI mapper comments that described what earlier revisions of those comments got wrong. The comments now state only the current contract: the `boundPath` gate keeps start-once, the chain serializes hook events, the refusals live in `subject-frontier.ts` and `event-wal.ts`, the bracket interleave is open, OpenCode publishes `RUN_ERROR` through `AguiEmitterHolder.closeRun`, and the Claude Code mapper keeps its measured predicate counts. No behavior changes.

## 0.66.1

## 0.66.0

## 0.65.0

## 0.64.0

### Patch Changes

- 86ecb01: An OpenCode 1.x seat that has begun a cooperative stop now refuses a prompt typed into its TUI or posted to its server API. The refusal comes before OpenCode saves the prompt, so no model turn starts after the seat has announced it is leaving. OpenCode reports the reason, `the prompt was not run: this seat is shutting down`, as a `session.error` event for an asynchronous prompt and only in its server log for a synchronous one, which answers with a generic server error. Before, the stop fence returned early from `chat.message`, which OpenCode does not treat as a refusal, and the prompt ran a full turn while the seat was tearing down. A turn that was already running when the stop began is not cancelled.

## 0.63.0

## 0.62.0

## 0.61.0

## 0.60.0

## 0.59.0

### Patch Changes

- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.
- 5929b5b: A focus `@mention` wake on OpenCode 1.x is no longer lost when an ordinary inbox turn fails. The wake used to be handed to the turn driver and written back by hand at each exit that did not submit it, so a failed submission of a turn that carried no wake wrote an empty value over a wake that arrived while it was in flight, and the agent was never told it was mentioned. The `mention-wake` handler now records the wake in a pending slot, the driver only reads it, and only a submission that lands clears it, generation-checked so a wake that arrived meanwhile survives. Message bodies are still not buffered, so a channel with replay off still gives back nothing to recall.

## 0.58.0

## 0.57.0

### Patch Changes

- 93b98e9: Let a cooperative teardown publish departure after it has given up waiting on a presence write. Presence writes are serialized, so the departure publish queued behind the very write the teardown's intake bound had just abandoned: the wait ended, offline never published, the seat kept its last status until its presence TTL expired, and the plugin process never reached its exit. The agent gains `abandonPresenceWrites()`, which the teardown calls only on the path where it announces the bound expired; ordering behind writes that do settle inside the bound is unchanged (#2207).

## 0.56.1

### Patch Changes

- 6b76946: A seat resumed from a preservation cut backfills its channels from the chat stream sequence its prior incarnation had reached instead of replaying the whole retained window.
- baf7596: Fixed the OpenCode 2.x adapter dropping `cotal spawn --prompt`'s kickoff text: `plugin2.ts` now reads `COTAL_OPENCODE_PROMPT` and submits it as its first connector-driven turn, alongside the briefing and the persona as `system`, the same floor the 1.x plugin already runs. A failed first submission keeps the text for the next drive.

## 0.56.0

### Minor Changes

- 7a43218: OpenCode support adds a new supported host line, `@opencode/cli` 2.x, alongside the existing 1.x line. A single directory plugin target now bundles both lines from one entry file. On 2.x the connector adds a 2.x viewer and the model, session, turn, prompt and model.request routes over the plugin's own event stream, since 2.x carries no AG-UI event plane. An unsupported OpenCode version is refused loud at spawn instead of silently degrading. Two 2.x limits: the event plane needs `--no-events`, and `cotal models` is refused because the 2.x catalog is served by a running opencode server rather than the CLI.

### Patch Changes

- e0ed0f5: Re-arm a focus @mention wake when its turn fails after the submission landed, so the seat is retried instead of left never told to look again.

## 0.55.0

### Patch Changes

- a13c8bb: Capture the event plane's start boundary at adopt instead of at the emitter's first read, so a complete record written while the connector is still starting up (the mesh wait, log open, and preflight) is no longer silently dropped. Claude Code and OpenCode both wrap their session source with the shared `BoundStartSource`.
- 647dcf2: The session-reset mutation fixture registers the removal of the settle barrier between the old holder's chain and the new session's frames, so the ordering cell is proved to notice it.
- b58918f: The turn-wedge smoke grades the error-retry backoff under sustained failure: the doubling, one timer per window, the thirty-second ceiling, the reset after a completed turn, and a stop landing while a retry is pending.
- d284ee6: A manifest or spawn prompt on a connector that cannot deliver one is refused at preflight (including `up -f --dry-run`), at spawn and in the manager, the way an unsupported model variant is: connectors now declare `supportsPrompt`, and claude, opencode, codex, jcode and pi declare it; hermes keeps its launch-time throw as the second line of defence.

## 0.54.0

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

- 4668927: The OpenCode connector's AG-UI emitter now waits for the mesh link before it starts. The shim creates
  the native session before the plugin's endpoint binds, the emitter started from that first event
  against an endpoint that had not started, and its holder failed terminally, so every armed OpenCode
  session published nothing for its whole life with one stderr line as the only record. The emitter
  now awaits the same bounded connection wait the Claude Code connector takes, and past its window it
  fails into the holder's terminal error rather than hanging the event handler.
- 37737cc: Refuse an explicit OpenCode model pin before joining the mesh when the running server's provider listing does not serve that model, even if the CLI catalog advertises it.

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

## 0.36.0

## 0.35.0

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

## 0.30.2

## 0.30.1

### Patch Changes

- 1814250: The published OpenCode plugin bundle exports exactly one symbol: the `cotal` plugin. OpenCode's loader treats every export of a plugin module as a plugin factory, so the log-marker constants `src/plugin.ts` exports for the smokes broke plugin loading when that file was bundled directly. The bundle now builds from a thin entry (`src/plugin.entry.ts`) that re-exports only `cotal`; the constants remain exported from the source module for the smokes.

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

### Minor Changes

- a71fbd3: A failed turn is published as a run error, so a reader of an event plane can tell a turn that failed from a turn that finished.

  Every connector used to close a run with `RUN_FINISHED` whichever way the turn ended, including a
  turn its own harness had already classified as failed. `RUN_ERROR` was in the vocabulary, the
  bracket machine accepted it as a close and the dashboard rendered it, but the shared close path had
  no way to say it.

  The close on the shared emitter and holder now takes an optional failure, and two connectors supply
  one from a record they actually receive. Claude Code ends a failed turn on its own `StopFailure`
  hook, and that turn now closes with `RUN_ERROR` carrying the harness's error kind (`rate_limit`,
  `billing_error`, `server_error` and the rest) as the code. OpenCode reports a dead turn on
  `session.error`, and that turn now closes with `RUN_ERROR` carrying OpenCode's own error name and
  reason, except a turn a person stopped, which arrives on the same event and is not a failure.

  The shared close also bounds that failure detail. Upstream free text (`error_details`,
  `data.message`) can encode past the live frame ceiling; packing it as-is used to refuse the close
  before any terminal became durable and then permanently kill the holder. The close now rebuilds the
  one `RUN_ERROR` so it fits, keeps the code, and the emitted message says the original detail was
  omitted or shortened because of the bound. A short message is unchanged. There is no second protocol
  and no per-connector size table: every producer already goes through this close.

  Deliberately not built: connector-specific caps, a second close method, preview-plane truncation on
  the durable path, and any change to `packUnits`'s fail-loud rule for source observations. Those would
  not close this hole and would duplicate a contract that already has a caller.

  Migration: nothing is removed and no existing call changes shape. A consumer that only handles
  `RUN_FINISHED` now sees fewer of them on failing sessions; the event type it needs to also handle
  has been part of the vocabulary and accepted by the bracket machine all along.

- 7bc71ab: Serialize the top-level session swap. The plugin bus does not await the event handler, so a second
  top-level session created while the first swap is still draining captured the same holder to
  retire and installed its replacement over the first one. The dropped replacement had already been
  adopted, which is where its write-ahead log and subject frontier are opened, so it was orphaned
  with an open handle and the session it held left a run open on the wire with nothing reporting it.
  The holder they both replaced was drained twice.

  Swaps now run one at a time, so each reads a holder that is installed and no longer being retired
  underneath it, and the chain carries the absorbed tail of each swap, so the next one still runs
  after a failed drain.
  Installed rather than settled: a swap waits for the holder it RETIRES, not for the one it installs,
  whose adoption is still starting when the swap resolves.
  The connector also logs a retirement the way it already logs an adoption, which is what makes a
  retirement that never happened visible at all.

  Serializing the swap was not enough on its own, because the session id and the holder that serves
  it are two separate things and an event could arrive while they disagreed. Ordering them only moved
  the window: with the id assigned before the drain, an event in the gap was carried by the new id
  into a holder still bound to the previous session, and that holder refuses a second session
  permanently, so the event plane died rather than skipping a frame. Event work is now routed by
  asking the holder what it is bound to, so an event reaches a holder only when that holder already
  serves its session or serves nothing yet.

  A session that OpenCode attaches to, rather than creates, is also covered. The first event of such
  a run arrives before any session was created, and it now reaches the event plane instead of being
  dropped, so an attached session publishes from its first turn rather than staying silent until the
  next reset.

  Stopping a seat is now a teardown rather than an exit. The cooperative stop and the editor
  unloading the plugin run one shared routine, so neither can drift from the other, and it attempts
  the offline publish in front of the join rather than behind it: a supervised seat is hard killed after
  its runtime's grace window, so presence queued behind a long drain is the thing that gets lost.
  Queued event work is then given a bounded chance to settle inside whatever time the runtime leaves.

  Once that routine has begun, the connector starts no turn of its own, admits no hook work, and
  runs no `cotal_*` tool call. That first part now holds for a drive that was ALREADY PAST the check
  as well, which it did not before: the guards were read once, session creation was awaited, and
  nothing looked again, so a turn admitted while the seat was healthy could be submitted after
  departure had published. The phase condition is one predicate now, read on the way in and again on
  the way back from that await, and a drive refused there consumes nothing, so the batch is still in
  the inbox for a later wake in the same process.

  Separately, the operator's spawn prompt is no longer lost when something else gets in front of it.
  The boot task used to clear the prompt and then ask for a turn; if a natively submitted prompt had
  already made the session busy, that request returned early and the text was gone. The text is now
  cleared only once it has actually been submitted, and it counts as pending work everywhere the
  connector asks whether there is anything to drive, so being beaten to the session costs a retry
  rather than the prompt. What it does NOT do is cancel the editor. A hook steers
  OpenCode by mutating its `output` argument rather than by what it returns, and `chat.message`'s
  output carries no field that cancels or skips a turn, so a prompt submitted natively through the
  editor or its API still starts one. Whether that turn's events reach the plane is timing rather
  than a rule: the endpoint stays up until the end of the routine, so work already queued can still
  settle, while work arriving after the fence closes is refused. The refusals are stated as a condition on the state rather than as a list of the callers
  they cover, which is what let the earlier versions through: a turn could still be started by the
  deferred drive a swap fires when its own cutover completes, a late presence event could put a seat
  back on the mesh it had just left, and a tool call already inside the model's turn had no way to
  know a stop was running. A refused tool call says so rather than returning nothing, because its
  caller is waiting on a result and silence would read as a hang.

  The same loss had one more door, and that one is a failure rather than a refusal. Every refusal
  above leaves the drive through a guarded return, where the input it was carrying is put back by
  hand. A submission the host rejects leaves through the error path instead, and that path put nothing
  back. It looked safe only because most inputs are parked somewhere else already: the wake for an
  @mention in focus is not, because its body is acked at ingest and stays recallable while the wake
  itself lives only in the string handed to that one drive. So a rejected submission destroyed the
  wake, and the retry that exists for exactly this case then saw no pending work and did not run,
  leaving a seat that was never told to go and look. The error path now parks its input like every
  other exit, so a failed submission costs a retry rather than the wake.

  One slot, and one caller clearing another caller's wake. The three exits above each put their input
  back by hand, but they all put it in the SAME place, and the clear that runs after a successful
  submission sat on the far side of an await. A drive parked in session creation had read its input
  before that await; a second caller then reached the entry guard, parked its own wake in that slot and
  returned; and when the first call finally submitted, it emptied the slot on the strength of what IT
  had taken. That is a lost update across an await, and it destroyed a wake that arrived through
  exactly the guarded exit these changes exist to protect. The clear is now ownership checked, by
  generation rather than by value, because the nudge names the sender and not the message, so two
  mentions from one sender are byte identical and comparing them would report "still mine" about
  someone else's input.

  A wake could also be destroyed before it ever reached that slot. The handler for an @mention in
  focus declined to ask for a turn while one was already running, which is the right thing to do one
  handler above it, where the message is buffered in the inbox and the next turn picks it up. This
  one has nothing buffered behind it: the body is acked and dropped as it arrives, so the nudge is
  the only copy, and declining did not defer it, it discarded it. The turn then ended, found nothing
  pending, and the seat was never told it had been mentioned at all. That wake is now handed over
  whatever the seat is doing, so a busy seat parks it and drives it when the turn ends.

  What that does and does not promise, stated narrowly on purpose. It does NOT prevent message loss:
  an @mention in focus is acked at ingest, and where the channel permits replay its body stays
  recallable from the server, so the content was never riding on the wake. Where a channel denies
  replay, the body is gone by that channel's own policy and no wake can bring it back; the connector
  deliberately does not buffer it, because doing so would hand a seat in focus history that the
  channel refuses to everyone else. What this prevents is a caller's wake being erased, whether by an
  unrelated call's clear or by a handler that never passed it on. One slot is the design rather than
  a limit: a later wake overwriting an earlier one costs nothing, because any single wake that fires
  makes the seat pull its inbox and recover whatever that channel will give back, while emptying the
  slot entirely means no pull is ever triggered. The invariant is that at least one wake survives to
  fire, not that every wake is kept.

  Departure is also ordered behind the work the seat has already admitted, for as long as a short
  bound allows. A presence write is not atomic, so a call admitted before the stop could be parked
  mid-write while the teardown published offline, and then put the seat back to work after it had
  announced it left; on the wire, a roster read `working` after `offline`. The teardown now waits,
  briefly, for interactive work it has already admitted before it attempts departure, and joins the
  slower event work afterwards as it already did. Event work is deliberately not in that wait,
  because waiting on a drain is what publishing departure early exists to avoid.

  That wait is for the whole admitted set rather than for the first thing to happen to it, and it says
  so with `Promise.allSettled` rather than by absorbing each call by hand. The hand-rolled version was
  the same defect one level up: a map can absorb SOME elements, and a review proved by live mutation
  that absorbing only the two ends passed every cell the suite had at the time. The primitive waits for
  every element and never rejects, so partial absorption is no longer a state this code can be in.

  That wait is bounded below the shortest runtime grace window, which is what leaves room for
  departure to be published before a hard kill under ordinary conditions. It is a margin rather than
  a guarantee: the publish itself has no deadline, so a slow write in the time the bound leaves is
  lost with everything else the kill takes. The other tradeoff is stated rather than implied: a
  straggler that outlives the bound is not cancelled, so it can still complete after departure has
  been published.

  A wake that arrived before the boot prompt used to starve both of them, permanently and silently.
  The two share one slot: the boot text was carried only when that slot was empty, so a focus
  @mention landing while the boot task was still waiting for the session parked the nudge, and the
  boot task's own request then read that nudge, put it straight back and returned. Nothing could
  empty the slot afterwards, because emptying it takes a submission, a submission takes the boot text
  cleared, and clearing it takes the submission that had just been refused. The seat stayed online
  with nothing logged and no retry scheduled, and it went deaf: the spawn prompt, the wake, and every
  later connector-submitted turn including a directed message were all lost for the life of the
  process. Against the previous release this was a regression, which lost the wake and still
  submitted the boot. The two now go out together in one turn rather than competing for the slot. The
  boot floor says the operator's prompt is the first turn this connector submits, and a wake says
  only that the seat should go and look, so there is nothing to order between them.

  The event plane also gives back what a session took on disk, which is the other half of a `/new`
  and the half that is not visible on the wire. Two things are created for a session that publishes
  events and they have different lifetimes, so they are released differently.

  The principal lock is per principal and per workspace, shared by every session of that agent. It
  was taken and never given back: the connector read the location it came with and dropped the lock
  itself, so nothing in shipped code released one. The record then went on naming a process that was
  alive and no longer publishing, and a REPLACEMENT process for the same principal was refused its
  own event plane. It is now released at the final event teardown and only there, since a `/new`
  must keep it for the session that follows. Both ways out reach that teardown, so the editor
  unloading the plugin while its host keeps running releases it exactly as a supervised stop does.

  A session's write-ahead log is per session and its lifetime is stated rather than assumed, because
  a log exists so a later start can recover what was not yet published and deleting one early
  destroys exactly that. A retired session's log is removed once its run has been closed on the wire,
  AND the drain that closed it settled rather than spending its bound, AND the log holds no frame the
  broker never confirmed. Either of the last two keeps it, for different reasons that the connector
  distinguishes in what it logs: an abandoned drain is uncancelled and may still be writing, while a
  pending frame is the one thing only a later start reading that file can settle. The live session's
  log survives teardown, because a teardown is not a retirement: nothing has told an observer that
  thread ended, and a start that adopts it again is the case the log is for. So a process leaves one
  log directory behind rather than one per `/new`.

  `@cotal-ai/connector-core` gains a close on the emitter holder to go with that. Retiring a holder
  was a dropped reference rather than an act: it refused nothing afterwards, and a late hook could
  still start or pump an emitter its owner had finished with. Closing refuses admission and then
  joins what is already queued. It cancels nothing and releases no durable state, because the log's
  lifetime and the lock's are the connector's to decide and not the holder's.

## 0.27.0

## 0.26.0

## 0.25.0

### Minor Changes

- 17f8c57: OpenCode sessions publish AG-UI events, so a seat's work is readable by a program rather than only by a person.

  A session spawned with `--events` now publishes run boundaries, assistant text, reasoning and every
  tool call with its arguments, its end and its result, on `events.<owner>.<actor>`. Until now only
  Claude Code did; an OpenCode seat's event panel was empty.

  Migration: nothing is removed and no behaviour changes for a session that does not ask for events.
  A personal `opencode` with the plugin installed still publishes nothing, because arming is
  `COTAL_EVENTS` and the launcher sets it only for a `--events` spawn.

  Two limits are deliberate and documented. No user-authored text is published: OpenCode injects a
  peer batch by prepending it into the human's own text part, so one record holds both authors with no
  boundary in it to filter on, and guessing where one ends would fail open the moment either formatter
  changed. And no step events or usage numbers: OpenCode's step records carry no step name and no key
  shared between start and finish, and what the finish carries is cost and tokens, so emitting a step
  boundary would tell a reader that a phase ended when what happened is that counts arrived.

  One OpenCode process can hold several sessions, and `/new` is a context reset that keeps the mesh
  identity. Each session publishes under its own thread id on the one channel. The session being left
  is flushed and its open run is closed before the switch, so a reader is never left holding a run
  that never ends.

  The reader is the same on every connector, so the channel, the grant and how to subscribe are
  documented once in the Claude Code page and linked from the OpenCode one.

  `@cotal-ai/connector-core` is listed because the generated documentation bundle it carries is
  regenerated with the pages.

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

### Patch Changes

- 885c82e: `cotal spawn --agent opencode --prompt <text>` now submits that text as the session's first turn.
  The connector built its launch spec without ever reading the prompt, so an OpenCode seat accepted
  the flag, joined the roster, loaded its persona, and then sat idle until something else woke it.
  The prompt now rides the child environment to the in-process plugin, which submits it once, after
  the session exists and the mesh link is up, and never again on a later readiness event. Peer
  traffic that arrives during boot stays buffered and is delivered when that first turn ends, so the
  operator's prompt really is the first turn. An initial prompt with no text in it is refused at
  launch instead of being accepted and dropped.

## 0.18.0

## 0.17.0

## 0.16.0

## 0.15.0

## 0.14.11

## 0.14.10

## 0.14.9

## 0.14.8

## 0.14.7

## 0.14.6

## 0.14.5

## 0.14.4

## 0.14.3

## 0.14.2

## 0.14.1

## 0.14.0

## 0.13.2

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

- d2333f1: The OpenCode plugin bundle is now closed over its runtime dependencies, so `cotal spawn --agent opencode` works from an installed extension. It previously kept a runtime import of `@opencode-ai/plugin` (a peer that `cotal ext add` never installs), which OpenCode could not resolve; it skips such a plugin silently, so the agent never joined the mesh and the launcher sat for 60s before aborting with "agent session never came up". The only use of that import was `tool()`, an identity function for type inference, so the tool definitions are now plain `ToolDefinition` literals and the import is type-only. The `@opencode-ai/*` bundler externals are gone as well, so a future value import is inlined rather than silently escaping the bundle.

## 0.11.6

## 0.11.5

## 0.11.4

### Patch Changes

- 1935221: Ship the built-in agent connectors (claude, opencode, hermes, pi) as removable `cotal ext` plugins. They are seeded on first run through the same `ext add` path a third party uses, resolved lazily per spawn, and deletable with `cotal ext remove`; they are no longer hardcoded imports or dependencies of `cotal-ai`.

## 0.11.3

### Patch Changes

- @cotal-ai/connector-core@0.11.3

## 0.11.2

### Patch Changes

- @cotal-ai/connector-core@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [5b2863a]
  - @cotal-ai/connector-core@0.11.1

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
  - @cotal-ai/connector-core@0.11.0

## 0.10.1

### Patch Changes

- e3a53e3: Add a connector-agnostic model/variant selector: the `cotal models` command, a `--variant` flag on spawn, and the core `listModels` / `ModelCatalog` + `LaunchOpts.variant` contract. OpenCode discovers its models and variants from the installed CLI; Claude and Hermes reject variants (fail loud) and set `COTAL_MODEL` when a model is given.
- Updated dependencies [e3a53e3]
  - @cotal-ai/connector-core@0.10.1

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
  - @cotal-ai/connector-core@0.10.0

## 0.9.1

### Patch Changes

- @cotal-ai/connector-core@0.9.1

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
  - @cotal-ai/connector-core@0.9.0

## 0.8.3

### Patch Changes

- a10ed79: OpenCode connector: mirror each agent's session transcript to its per-agent `tr-<name>` channel, event-driven from the plugin's in-process bus events (`message.updated` / `message.part.updated` / `session.idle`) — parity with the Claude connector, with no per-turn session refetch. The `tr-<name>` channel convention is exposed through the `Connector` contract (`Connector.transcriptChannel`) so the manager can grant the agent's publish ACL without the channel literal living in `@cotal-ai/core`, and the manager forwards control-plane `capabilities` (`COTAL_CAPABILITIES`) so a manifest-spawned agent exposes the `cotal_spawn` / `cotal_persona` tools its creds already authorize. Adds an end-to-end smoke for the mirror (`smoke:opencode-transcript`).
- Updated dependencies [a10ed79]
  - @cotal-ai/connector-core@0.8.3

## 0.8.2

### Patch Changes

- 58b673a: Drive OpenCode peer-message turns through the authenticated serve HTTP API for the exact attached session.
  - @cotal-ai/connector-core@0.8.2

## 0.8.1

### Patch Changes

- @cotal-ai/connector-core@0.8.1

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
  - @cotal-ai/connector-core@0.8.0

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
  - @cotal-ai/connector-core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [ba5e622]
  - @cotal-ai/connector-core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [58f2d41]
  - @cotal-ai/connector-core@0.5.0

## 0.4.0

### Minor Changes

- 878f406: Context reset, local auth reuse, and reconnect for spawned OpenCode agents

  - `/new` is adopted as a context reset that keeps operator logins.
  - Spawned agents reuse local auth.
  - The busy guard releases on any turn end, so channel push survives human turns.
  - A `/reconnect` slash command (injected via `OPENCODE_CONFIG_CONTENT`) drives manual mesh
    recovery.

### Patch Changes

- Updated dependencies [878f406]
  - @cotal-ai/connector-core@0.4.0

## 0.3.2

### Patch Changes

- @cotal-ai/connector-core@0.3.2

## 0.3.1

### Patch Changes

- @cotal-ai/connector-core@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies [df8e64c]
  - @cotal-ai/connector-core@0.3.0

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

- 73b030f: Add the `cotal_feedback` sender: a connector tool (always exposed) and a `cotal feedback "<summary>"` CLI mode. With a `COTAL_FEEDBACK_KEY` feedback routes to the keyed broker intake as before; without one it goes to the public intake at `https://cotal.ai/v1/feedback`, which requires a contact email (`COTAL_FEEDBACK_EMAIL` → git config → ask). `COTAL_FEEDBACK_URL` overrides either URL for self-hosted intakes.
- Updated dependencies [b3a790e]
- Updated dependencies [73b030f]
- Updated dependencies [739649a]
  - @cotal-ai/core@0.1.3
  - @cotal-ai/connector-core@0.2.0

## 0.1.1

### Patch Changes

- 246c9b9: Add the OpenCode connector. It launches a watchable `opencode` TUI bound to the agent's session — a headless `opencode serve` with the mesh plugin loaded, plus a foreground `opencode attach --session <id>` — drives that visible session via `session.promptAsync`, and renders the `cotal_*` tools as native plugin tools at Claude-Code parity. The tool surface is extracted into `cotalToolSpecs` in connector-core so the Claude/Codex MCP adapters and the OpenCode plugin render the same tools.
- Updated dependencies [246c9b9]
- Updated dependencies [246c9b9]
  - @cotal-ai/connector-core@0.1.3
