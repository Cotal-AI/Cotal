# cotal-ai

## 0.250.1

### Patch Changes

- b540ae1: Known issue: restoring a backup of a space that was started more than once can end "degraded". If a restored space comes up degraded, run `cotal up` again from the same folder. Before that, make sure that the space no longer runs from its old folder or on its old computer. The repair follows in a later version.
- faa92c8: Add groundwork for access rules in the auth service. It is not switched on, and nothing changes for existing spaces. The checks on the local service's folder and socket moved to `@cotal-ai/seat` and are the same.
- 841cd76: The desktop app opens when your account can't read the folder with the app's own settings, for example because it belongs to root. The window names the folder and starts with the usual settings. Until now nothing opened and nothing was said.
- e57f900: A Claude Code agent with a terminal answers you without an approval, also in **Ask** and when Auto isn't available to your account. It waited for somebody to approve `cotal_dm` before it could reply. It can now read, answer and choose what it listens to in Cotal without a prompt, and in **Auto** without Claude Code's own check. Starting or stopping agents, changing personas, running workflows, calling services and sending files still ask, and so do file changes and commands. In **Plan**, an agent with a terminal asks before it answers, as before. One without a terminal doesn't. Your own `ask` and `deny` rules in Claude Code win.
- 1214357: On macOS, `cotal sleep` leaves a running Claude Code agent running and says why: Cotal can't bring it back into its conversation there yet. Until now the agent went to sleep, and `cotal wake` refused. An agent that already sleeps keeps its name and conversation.
- 97188a2: When a Codex turn that carried a workflow step ends while the agent's mesh connection is away, the step now ends with that turn: `done`, or `blocked` with the reason. Until now a restart of Codex or the next turn could replace that end before the connection was back, so a failed step ended as `done`, or a finished one with the next turn's failure.
- 2ef253e: A Hermes chat you connected with `cotal_connect` shows as working while it runs a turn, in a space whose settings publish the turns of connected chats. A turn the model provider refused shows why in the roster until the next one starts. Until now it always showed as idle. Restart the Hermes gateway after `cotal update` to load the new plugin.
- c8718a6: On Linux, when the program of the background service was missing after `cotal update --self`, Cotal repaired the service and then waited for the wrong version. The repair stayed unfinished, and `cotal daemon start` and `cotal daemon uninstall` were refused from then on. The repair now ends, and one that was left unfinished is finished the next time you run `cotal daemon status`.
- 8c75cb4: In the desktop app, the keyboard focus stays near when the button you pressed goes away together with everything around it, such as **Not now** on an update. It goes to the next heading. Before, the next Tab started at the top of the window. A click on an empty place in a row leaves the focus alone.
- 53c29bf: A workflow step, or a prompt from the owner, that reaches a Hermes agent while its gateway is still starting stays open until Hermes has worked on it. Hermes puts such a turn aside, reports it as finished, and runs it once it is up. The step ended as `blocked` at that first report, with "Hermes ended the turn without asking its model.", and the agent then did the work with no step to report it to.
- 3ce0d4c: A Hermes agent now gets its workflow steps. Each step runs in the agent's operator chat and ends with that turn: `done` when the turn succeeded, or `blocked` with the reason. Until now the model never saw a step, and the step ended at its deadline.
  
  A Hermes agent is shown as idle once none of its chats has a turn in progress. The end of one chat's turn used to show it as idle while another chat was still working. A gateway reconnect or a newly started chat can still show it as idle for a moment.
- d579e92: On Linux, when nobody approves an update in the system's password question, the app now says that the update didn't start. It said that it couldn't confirm that. The same goes for the switch for automatic updates. The next press takes that sentence away. An app window that is older than the installed Cotal also asks to be opened again where no background service runs.
- 887e2db: A sign-in saved by an old Cotal version doesn't come back any more when you sign out of it while Cotal is reading its spaces, and a newer sign-in made in that moment stays. The space lists read before it in the same pass are kept as read.
- 8563e2e: An OpenCode agent's permission rules now hold for the helpers it starts. If a persona's `launchOptions` deny a tool, such as `permission: {bash: deny}`, a helper the agent started with OpenCode's subagent tool could still use it. Tools the rules don't match keep their existing permissions. A rule that allows a tool now holds for the helpers as well, also where your OpenCode config denies it. An agent definition of your own that allows a tool keeps it. Restart the agent for the rules to apply.
- f0b8de1: The Cotal app offers Remove for OpenCode, and it removes the program for real. OpenCode's own uninstaller leaves the program in place, so Cotal now deletes the files it installed itself. If another copy of OpenCode is still on the computer, that one stays and the app says so.
- 2b42983: On Linux, `cotal daemon status` no longer refuses the first time after Cotal's own copy of Node.js was deleted. It puts the copy back and starts the service if it doesn't run.
- 9708fd5: On Linux, `cotal update` and Repair recognize your background service after you upgrade Node.js. Before, `cotal update --self` said that the service belonged to another copy of Cotal and left it alone, and Repair offered to move it.
- 49cc29b: On Linux, `cotal daemon install` now refuses a Node.js that can't run by itself, such as the one from conda, and names one that works. Before, it set up a background service that never started. For a service that was set up that way, `cotal daemon status`, `cotal daemon start` and Repair now give the reason and the commands that help.
- 6e8385f: On Linux, `cotal update` now renews the background service's own copy of Node.js. When your system's Node.js, such as `/usr/bin/node`, has the same major version and is newer or another build of the same version, the service gets a new copy of it, so your system's security updates reach the service too. Only the next start uses it. Nothing is restarted for it, and agents keep running. A copy that nothing uses any more is removed by an update. A Cotal version that needs a newer Node.js than the service has now says so before it is installed.
- 379f3eb: On Linux, `cotal update` now gives an older background service its own copy of Node.js. New services have had one since 0.198.0. Before, a service that an older version set up didn't start again after its Node.js was removed, for example by nvm or Homebrew. Only the next start uses the copy. Nothing is restarted for it, and agents keep running. A service on your system's own Node.js, such as `/usr/bin/node`, stays as it is. `cotal daemon status` now names the Node.js that the service starts with.
- 85178fe: In the desktop app's Settings, "The background service didn't start" goes away by itself once the service runs, and "is still running" once it has stopped. Restart, Stop and Remove stay on the row beside such a message. During an update the window has no **Check again** button any more, because Cotal looks again by itself.
- 7b0a3c1: `cotal daemon setup` no longer shows an old failure of an agent app while the space can't be reached. It says that the agent apps weren't checked. Status and the desktop app already did.
- f285b2a: After you sign out in the desktop app, the message that more than one account is signed in goes away once at most one is left. Signing out while the background service is stopped takes that account's spaces off Home at once.
- 8c52024: `cotal status` now says why the last automatic update didn't go through and when Cotal tries again, as `cotal update --check` does. The notes of 0.250.0 already promised this, but there only the update check said it.
- 1044409: A workflow step that an agent finishes while its mesh connection is away now ends once the connection is back, with its own result: `done`, `blocked` with the reason, or what the agent yielded itself. Until now that result was sent once and then dropped. The step stayed open until its deadline or took the result of the agent's next turn, and the roster went on showing the agent as working.
- b2acbbb: Agents in Herdr, Orca and cmux tabs survive a restart of the stack. After `cotal down` and `cotal up` the Manager lists them again, and `cotal down --with-agents` ends them. Before, the restarted Manager took away their access and left the program running in its tab. The Manager now records the agent's own process, so this also works when the tab program was closed or started again. A stop also ends what that process started in its tab, such as OpenCode's server. The agents of a Herdr session end with it when you stop that session yourself. A stack started without `--runtime` takes back agents of every runtime, tmux included. On an open space no agent is taken back, as before. `cotal team boot` there names the agents that can still run in their tabs, tmux included, and asks before it starts the team again. On other spaces it now asks only about agents that an earlier version started in these tabs, and about agents in a runtime that keeps no record of their process. Agents that an earlier version started in these tabs are not taken back, and Windows records no process, so there the tabs stay as before.
- 7e1910f: When moving the background service to another installation is interrupted and taken back, Cotal recognizes the service that still runs, also when the Node.js in its start line was changed since it started. Before, taking it back couldn't be confirmed, and Cotal's other commands refused.
- 71c5d7e: `cotal update` can move the manager of a stack that `cotal team boot` started when none of its agents is running. Until now it stopped that manager and could not start the new one, because the saved start still carried the team's launch. The update ended with "did not finish" and left the space without a manager until `cotal up`. The update doesn't start an agent that was stopped.
- 24d7fb3: `cotal update --self` no longer goes back to the old version because of a background service that already failed to start before the update. The new version is kept, tries to start the service as its last step, and says what is left to do. This works on Linux and macOS.
- Updated dependencies [faa92c8]
- Updated dependencies [1214357]
- Updated dependencies [97188a2]
- Updated dependencies [f5876ce]
- Updated dependencies [5a44993]
- Updated dependencies [a1c3d47]
- Updated dependencies [70dd847]
- Updated dependencies [3ce0d4c]
- Updated dependencies [f239f84]
- Updated dependencies [d448c5c]
- Updated dependencies [c82a845]
- Updated dependencies [f239f84]
- Updated dependencies [7fee120]
- Updated dependencies [0ee0daf]
- Updated dependencies [c5d3d7f]
- Updated dependencies [5d99189]
- Updated dependencies [58a3c03]
- Updated dependencies [f239f84]
- Updated dependencies [8c52024]
- Updated dependencies [1044409]
- Updated dependencies [b2acbbb]
- Updated dependencies [8a45f92]
- Updated dependencies [f239f84]
- Updated dependencies [3bb416a]
- Updated dependencies [71c5d7e]
- Updated dependencies [24d7fb3]
  - @cotal-ai/auth@0.250.1
  - @cotal-ai/seat@0.250.1
  - @cotal-ai/manager@0.250.1
  - @cotal-ai/connector-core@0.250.1
  - @cotal-ai/core@0.250.1
  - @cotal-ai/cli@0.250.1
  - @cotal-ai/runtime@0.250.1
  - @cotal-ai/workspace@0.250.1
  - @cotal-ai/delivery@0.250.1
  - @cotal-ai/registry@0.250.1
  - @cotal-ai/owner-session@0.250.1

## 0.250.0

### Minor Changes

- 562a210: On Windows, an update of the desktop app whose background service doesn't come up goes back to the version before by itself. So does one whose new files are missing or damaged. Until now the computer stayed without a working background service until somebody installed Cotal again. Cotal names both versions when it opens and doesn't install the failed one by itself again. **Try again** does. A restart of the computer in the middle of an update is covered too: the update is finished or taken back when you sign in again or open Cotal. It works from the second update on, because the version before has to know this too. Setup doesn't go back where the new version already saved something that the older one may not be able to read.

### Patch Changes

- 95bbd0e: On Windows, when your account sets `COTAL_HOME`, `cotal daemon install` and `cotal daemon setup` from the Cotal app no longer report a background service that never starts. The app's service always uses `%LOCALAPPDATA%\Cotal`, so the command now refuses before it changes anything and prints the step that fits. The app's own window was not affected.
- 4843c3b: `cotal wake` no longer starts an empty conversation for a Codex agent whose saved conversation is missing. The wake is refused before Codex starts, the reply says what is missing and what you can do, and the agent stays asleep with its messages kept.
- 06267e9: Hosts can now repair a person's saved grant that can't pass on channel tag edits to the agents that person starts, for example after a crash or a restore. `confirmGrantOccurrence` from `@cotal-ai/auth` writes the same grant again when that is needed and changes no access. `widenInteractiveGrant` now stops with an error when it can't read what it has to keep, instead of telling the host to start over. Changing a grant and revoking it now also work when the old record of the grant can't be removed.
- bf50d35: The desktop app on Linux says "Cotal couldn’t check for updates." when the system refuses a check, also when you press **Check now** right after opening the app. Before, it could show "Request-unconfirmed." there.
- b0ec3a1: When the server of one of your accounts doesn't answer for more than a minute, or answers with an error for that long, the desktop app's Home page now names that server and says Reconnecting, and so does the tray icon. Before, they went on as if everything were connected. What a space says about itself still comes first.
- 0f56794: On Linux, **Fix folder permissions** in Cotal Desktop now works while other programs use the folder. Cotal took a new file or folder in `~/.config`, such as the one a browser makes when it opens for the sign-in, for a change of what you had been asked about, and changed nothing. The message about it also goes away with your next try.
- 7d84acc: A managed Hermes agent starts on Hermes 0.21 too. Hermes 0.21.5 refused its gateway because it expects one gateway per computer.
- 8cea5cb: A Hermes agent shows why its model provider refuses it. The roster names the cause, such as `auth`, `billing` or `rate_limit`, until the model answers again, and a workflow step whose turn failed this way ends as blocked instead of done. Hermes's own background review of a chat no longer shows the agent as working and no longer ends the step of a workflow that runs meanwhile.
- 1cae58b: Two Managers of one space that start at the same moment on one computer, as after a restart, both come up. One of them could stop with "a concurrent registration for endpoint "manager" took the governance slot first" or "holds the governance slot through its spec publication". Like a remote Manager, it now tries again for up to 15 seconds. The last try comes when that time ends, where a long random wait could end it early, and a remote Manager whose short start credential ends during the wait renews it and goes on. A registration whose connection ended before it took its turn, and that finds another one under way when it goes on, waits as well. It was refused with "the resumed registration no longer holds endpoint "manager" governance".
- a548cf6: When the background service moves to another copy of Cotal and the new one doesn't answer or doesn't start, the message now says "this installation" instead of "this app". `cotal update` shows it in a terminal too, where there may be no app.
- 0f56794: On Linux, the desktop app now says which folder keeps the background service from starting when other accounts on the computer can change it, such as `~/.config`. It says so on Home, also at the first sign-in, and **Fix folder permissions** now covers the folder systemd reads the service from. If one press isn't enough, for example with two open folders, the app names each folder and shows the command. Until now it said only that the background service refused the request, or to install Cotal again. `cotal daemon start`, `setup` and `repair` name the folder and the command as well.
- a548cf6: Before the first sign-in, the desktop app's sidebar says **Not signed in** instead of Not connected, which could be read as offline. Two sentences on **Agent apps** are plainer too: what to do about an app that Cotal can't run on this system, and that an app is installed only for you.
- bf50d35: An account that you signed out of in the desktop app has a **Remove** button in Settings, which takes it off the list. Before, the row stayed until you signed in somewhere again.
- 36c3852: On Windows, **Remove** for an agent app waits up to two seconds for a virus scanner that reads the app's files at that moment, for example right after you closed the app. Before, it could stop halfway and say that it couldn't confirm the app's state.
- 25fe5d1: Agents can resume after `cotal down --preserve-state` when their working folder is the default workspace and the checkpoint has no Git tree to restore. The existing `.cotal` directory stays in place, and restores that would move it aside still refuse.
- 5462b97: `cotal agent selection <agent>` now finds the agents that Cotal's background service runs, so also those of the desktop app. It said that such an agent has no skill list on this computer.
- 0f56794: On Linux, Cotal can now be set up also when somebody made `~/.config/systemd/user` by hand on a system such as Ubuntu, where a new folder can be written by the account's own private group. The set-up refused such a folder and named no way out. A folder that a shared group or everybody can write is refused as before.
- dc6a000: When a file stands where `cotal setup` needs the folder for persona files, the error names that file again and says to move it aside. Since 0.249.0 it named `default.md` inside it and gave general advice.
- bf50d35: The desktop app reads your spaces again by itself when the background service restarted while it was reading them. Before, "Your spaces couldn't be refreshed. The list may be out of date." stayed on Home until you chose **Refresh**.
- 0f56794: Stopping the background service, with `cotal daemon stop` or with Stop in the app, now also works while other accounts on the computer can change a folder that leads to the service's file, such as `~/.config`. Cotal refused it until now, and the service went on running. It still checks that the file is the one it recorded.
- 72c0683: `cotal team boot` starts a team again that it started before. Stop the stack with `cotal down`, then boot the same file. Before, every way to start that team in the same project was refused, and `cotal up` started the stack without its agents. When the team file or a persona changed since the last boot, the command says so and asks, or takes `--yes`. It still refuses after a stop that left an agent running or asleep, and says how to end it. A stop can leave agents in cmux, Orca or Herdr open in their own tabs, so for those it names the tabs to close and asks each time.
- ab50c9f: On a space with user sign-in, `cotal channel remove <name> --purge` now says in its question when the channel has no saved entry and no messages, so a typo is easy to see. It also says that the purge deletes any message or saved entry added in the meantime. The dashboard's API description of `cleared` no longer names the Auth service, because a space without one reports it too.
- bf50d35: After an automatic update the desktop app no longer shows failures that aren't any:
  
  - On a computer without an agent app, Home says "Install an agent app" again once the update is done. Before, it went on saying "Cotal is updating" and "Starting" with the name of a space.
  - When the background service changes to the new version by itself, the app lets it. Before, it could ask for the same at that moment and then show "The background service is not running" although it was running again.
- 46241db: `cotal status` and `cotal update --check` now say when the last automatic update was ended because it took too long, and when Cotal tries again. Until now only `cotal daemon status` showed it.
- 562a210: When a Windows update of the desktop app stopped partway and trying it again doesn't work, for example because the computer is offline, the app says so. It went on saying "Checking for the update…" and showed two buttons for the same thing. Now one button, **Install again**, does it.
- 95d4990: Hosts can now give a person more access without ending the channel tag edits of the agents that person started. `widenInteractiveGrant` from `@cotal-ai/auth` keeps the grant's identity and refuses anything that also takes access away.
- Updated dependencies [0641d5d]
- Updated dependencies [85cac7c]
- Updated dependencies [ff33b5c]
- Updated dependencies [4843c3b]
- Updated dependencies [06267e9]
- Updated dependencies [7034937]
- Updated dependencies [3c21c7c]
- Updated dependencies [0d2a3cc]
- Updated dependencies [84adb94]
- Updated dependencies [7ade347]
- Updated dependencies [5856dd2]
- Updated dependencies [e1515b3]
- Updated dependencies [74738a3]
- Updated dependencies [1cae58b]
- Updated dependencies [0f56794]
- Updated dependencies [5d80926]
- Updated dependencies [498f142]
- Updated dependencies [1cfa533]
- Updated dependencies [c33c5e5]
- Updated dependencies [03bb51e]
- Updated dependencies [e1ce8a0]
- Updated dependencies [25fe5d1]
- Updated dependencies [99a59f6]
- Updated dependencies [5462b97]
- Updated dependencies [0f56794]
- Updated dependencies [dc6a000]
- Updated dependencies [8d6ff61]
- Updated dependencies [94fdeca]
- Updated dependencies [5c46213]
- Updated dependencies [18ef2f8]
- Updated dependencies [24a6799]
- Updated dependencies [0f56794]
- Updated dependencies [72c0683]
- Updated dependencies [7bee8f6]
- Updated dependencies [ab50c9f]
- Updated dependencies [46241db]
- Updated dependencies [57872bd]
- Updated dependencies [95d4990]
  - @cotal-ai/connector-core@0.250.0
  - @cotal-ai/workspace@0.250.0
  - @cotal-ai/cli@0.250.0
  - @cotal-ai/core@0.250.0
  - @cotal-ai/manager@0.250.0
  - @cotal-ai/auth@0.250.0
  - @cotal-ai/delivery@0.250.0
  - @cotal-ai/runtime@0.250.0
  - @cotal-ai/registry@0.250.0
  - @cotal-ai/owner-session@0.250.0
  - @cotal-ai/seat@0.250.0

## 0.249.2

### Patch Changes

- 856ebee: On a computer where Cotal came with the desktop app, agents can now use Cotal's skills and Operating Models. The app was missing their texts.
- 822eed5: An agent app you install in the app can be used in your spaces right away, also while other agents run. Cotal no longer restarts the background service for it, and no longer says to wait until the running agents finish.
- @cotal-ai/manager@0.249.2
  - @cotal-ai/connector-core@0.249.2
  - @cotal-ai/auth@0.249.2
  - @cotal-ai/cli@0.249.2
  - @cotal-ai/delivery@0.249.2
  - @cotal-ai/registry@0.249.2
  - @cotal-ai/runtime@0.249.2
  - @cotal-ai/core@0.249.2
  - @cotal-ai/owner-session@0.249.2
  - @cotal-ai/seat@0.249.2
  - @cotal-ai/workspace@0.249.2

## 0.249.1

### Patch Changes

- Updated dependencies [b1acd26]
  - @cotal-ai/connector-core@0.249.1
  - @cotal-ai/manager@0.249.1
  - @cotal-ai/auth@0.249.1
  - @cotal-ai/cli@0.249.1
  - @cotal-ai/delivery@0.249.1
  - @cotal-ai/registry@0.249.1
  - @cotal-ai/runtime@0.249.1
  - @cotal-ai/core@0.249.1
  - @cotal-ai/owner-session@0.249.1
  - @cotal-ai/seat@0.249.1
  - @cotal-ai/workspace@0.249.1

## 0.249.0

### Minor Changes

- f012785: If several people share your mesh, update to 0.243.0 or later. Older versions can show one person's agent the tool inputs and results of another person's agent.

### Patch Changes

- 503adb9: A computer's report to its account now carries two codes, so that the account can show the Cotal installations of one machine together. They are made from the system's machine ID and the account. They don't reveal the ID, differ for every account and grant nothing.
- c83b9ec: On Windows, a failed start of the background service no longer turns its automatic start off when it was on and nobody had stopped the service. The next update then brings the service back by itself.
- 25f995b: On Linux with the Cotal app, `cotal` in a terminal runs the app's command also when npm 12 installed a second copy of Cotal beside it. npm 12 skips Cotal's install scripts, and until now the npm copy then ran instead of the app. A copy from the shell installer still runs itself.
- 4b348bc: An update of the Cotal app on Windows now waits up to 10 seconds for a `cotal` command that is running at that moment, instead of refusing at once. A program that still runs from the installation after that is named, as before, and nothing is changed.
- Updated dependencies [503adb9]
- Updated dependencies [f7bb81d]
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
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [e71b0bf]
  - @cotal-ai/auth@0.249.0
  - @cotal-ai/manager@0.249.0
  - @cotal-ai/connector-core@0.249.0
  - @cotal-ai/core@0.249.0
  - @cotal-ai/delivery@0.249.0
  - @cotal-ai/workspace@0.249.0
  - @cotal-ai/cli@0.249.0
  - @cotal-ai/registry@0.249.0
  - @cotal-ai/runtime@0.249.0
  - @cotal-ai/owner-session@0.249.0
  - @cotal-ai/seat@0.249.0

## 0.248.0

### Minor Changes

- 0ef4fe4: A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.

### Patch Changes

- a4bb4c5: Hosts that commit their own managed-agent enrollments can now record the starter of a workflow helper. The enrollment checks the run's admission and the starter's current grant, and the helper's tag permissions are checked whenever it uses them.
  
  `attested` is now false when another grant or a chat session already holds the name. When the store doesn't answer the first read of the run's admission, `verify-enrollment` answers 503 instead of 403. A missing or damaged admission still answers 403.
- 328af49: Deleting an unknown channel on a space without an Auth service leaves the display label store unchanged. The dashboard's delete answer then reports `checked`. The console reports whether labels were cleared, and a partial purge explains why metadata could not be removed. Restore startup skips maintenance records that disappear and reports label storage errors without repeating the stream name.
- 889677b: A Claude Code agent without a terminal, the default on Windows, now shows in the roster why a turn failed, such as a used-up quota or a refused sign-in. While Claude Code tries a refused call again, the roster says that too. Until now such an agent looked idle after a failed turn. A Codex turn the provider refuses with HTTP 402 now also reads as a used-up quota or a due payment.
- 7eab1b4: On Ubuntu 24.04, Cotal now shows the one command that lets your Codex run commands in its sandbox, what it allows, and the command that takes it back. You find them on the Codex row of Agent apps before you start an agent, and a refused start says where to look. Cotal never runs them itself.
- 4c6d35e: On a Linux computer whose DNF is too old for Cotal's updates, Settings now says which version is needed and that you can install the newest package yourself. Before, it said that DNF wasn't found.
- c0ac260: Cotal Desktop comes with about 900 fewer files, so installing and updating it takes less time where a virus scanner looks at every new file.
- f5e1a97: Starts Jcode agents that get a first task also when the model takes its time. Before, such a start was refused with "session not ready" although the agent had already joined.
- 101b73a: On Linux, turning a space off and signing out now stop every agent that runs from that space, as Cotal says before you confirm. Before, an agent with a terminal, such as Codex, could go on running in the background after Cotal had left the space. When an agent can't be stopped, Cotal says so and lets you try again.
- f845200: The CLI and the Manager load the Claude Code connector without the tool code that only a running agent uses, as they did before 0.243.0.
- 4328629: For an account without a home folder, such as a user id that a container was started with, every `cotal` command now says so and names the variable to set. Before, each one ended with a program error. `cotal --version` still answers where both `COTAL_HOME` and `XDG_CONFIG_HOME` name a folder.
- b7da370: Switching a running OpenCode 1 agent to a model of a provider without a sign-in is now refused, and the answer says what to do. Before, the switch went through and the next turn failed.
- b81d3f0: Pi starts about 6 seconds sooner the first time after the computer restarted or Cotal was updated, for agents and for your own Pi chats that Cotal's setup connected. The first list of Pi's models no longer runs into its time limit because of this.
- ea0d3f7: Two sentences are clearer. In the app's Settings, "Open at login" says that it means the sign-in to this computer. "Not decided" under Full access, there and in `cotal host full-access`, says that only starts with Full access need your yes.
- 359d9f9: On Windows, the last step of an update takes less time while a virus scanner is running: setup now compares four new files at a time with its list. It still checks every file.
- f6dad69: When an account's server doesn't confirm a sign-out in Cotal Desktop, the message now says what to type under Add account to sign in there again. When Cotal still has to clean up on this computer afterwards, the message also names the spaces that didn't confirm the sign-out and says how many saved conversations may still be connected.
- 5cf7d1d: A login shell that takes longer than 1.5 seconds to start no longer hides an agent app from your spaces. Cotal lets the shell finish, for up to 10 seconds, and the app is there when it has. Starting an agent waits for the shell only when its app isn't found yet, or when the shell hasn't answered since Cotal started.
- fe41510: A conversation finds its newest approval again after an earlier one was ended while it connected. Before, it could ask for another approval at every connect. Disconnecting the conversation now also ends an approval that such a connect left behind.
- 3d1a04d: A sign-in server that starts to refuse and then says nothing more counts as a server that doesn't answer: a sign-in that waits for your approval goes on, and a new one says that the address isn't answering. A token answer of `null` is refused with a sentence. Cotal Desktop opens approval pages at every loopback address, as the background service does, and an open "Add account" form no longer comes back by itself after the saved accounts couldn't be read for a moment.
- ab1ba90: Cotal Desktop answers a press sooner. While its window is in front, it keeps one of its own programs loaded for the next request instead of starting it at the press.
- c3f5432: Cotal Desktop says what to do next in four places: when no account is signed in, when you may need another server, when only the ChatGPT desktop app is installed on Windows, and next to an app whose agents can't run on Windows.
- b3625ba: Agents started by a workflow run can list and edit channel tags when they and every starter in the chain still have `tags` and can read the channel.
- Updated dependencies [a4bb4c5]
- Updated dependencies [0b6a6db]
- Updated dependencies [328af49]
- Updated dependencies [889677b]
- Updated dependencies [7eab1b4]
- Updated dependencies [a21256e]
- Updated dependencies [5f056ae]
- Updated dependencies [101b73a]
- Updated dependencies [f845200]
- Updated dependencies [2f06b16]
- Updated dependencies [0ef4fe4]
- Updated dependencies [882a1e3]
- Updated dependencies [ea0d3f7]
- Updated dependencies [f6dad69]
- Updated dependencies [5cf7d1d]
- Updated dependencies [fe41510]
- Updated dependencies [3d1a04d]
- Updated dependencies [048999a]
- Updated dependencies [6e09eac]
- Updated dependencies [b3625ba]
  - @cotal-ai/auth@0.248.0
  - @cotal-ai/cli@0.248.0
  - @cotal-ai/core@0.248.0
  - @cotal-ai/workspace@0.248.0
  - @cotal-ai/delivery@0.248.0
  - @cotal-ai/connector-core@0.248.0
  - @cotal-ai/manager@0.248.0
  - @cotal-ai/seat@0.248.0
  - @cotal-ai/registry@0.248.0
  - @cotal-ai/runtime@0.248.0
  - @cotal-ai/owner-session@0.248.0

## 0.247.0

### Minor Changes

- ab28a20: The Linux app updates itself on Enterprise Linux 10 (AlmaLinux, Rocky Linux and CentOS Stream), which has DNF4. If you already have the app there, install this version once by hand.

### Patch Changes

- 69a2e01: On Linux, an agent that runs Codex without approvals no longer starts on a computer that blocks the user namespaces Codex's sandbox needs, such as a stock Ubuntu 24.04. None of its commands could run there. The launch says so and names what to install. An agent that asks for approvals, and one whose sandbox is `danger-full-access` or `external-sandbox`, starts as before.
- eaab2b1: Codex agents on Windows can run commands in project folders by default. Cotal selects the unelevated filesystem sandbox when no sandbox backend was chosen. Codex then adds access entries to the project folder, to `.git`, `.codex` and `.agents` in it and to the agent's private temporary folder. They stay after the agent has ended. The Codex page says how to remove them.
- f831a90: A Codex or OpenCode chat you connected with `cotal_connect` shows as working while it runs a turn. When a turn fails, the roster names the kind of failure, such as a used-up quota or a refused key, until the next turn starts. Until now it always showed as idle.
- c5faf10: In Agent apps, More opens the available Update, Sign out, and Remove actions for an installed app. Remove asks first and identifies running agents that need to stop. OpenCode has no Remove yet.
- 0cc56d1: See why a standalone CLI automatic update did not finish and whether a retry is scheduled in `cotal update --check` and `cotal daemon status`. On Windows, when an interrupted update paused the automatic updates, `cotal status` and the app's Settings say so too.
- d271bd7: On Linux and Windows, `cotal` commands and the requests of Cotal Desktop start faster while the background service is set up. The service keeps the compiled form of the program in your own Cotal folder (`compile-cache`), and a command uses it only when nobody but you can write there. `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
- 3c2bc5a: Home no longer keeps the row of an ended agent whose last action failed once a new agent with the same name runs in the same space.
- 73af5b9: `COTAL_JCODE_TUI=0 cotal up --detach` now reaches the background Manager, as `COTAL_CODEX_TUI` does. Without it, a Jcode agent of that Manager opened Jcode's terminal view and couldn't be put to sleep.
- ca4c22f: After a Linux package update, an older open Cotal window tells you to quit and reopen the app when the new version is installed and the background service is already running it.
- e21bb63: Linux Settings asks the package updater whether installs are paused and tells you when it cannot read the answer.
- ea1fe60: You can sign out of standalone Claude Code and Codex from Agent apps in the desktop app. Cotal asks before stopping affected agents and reports any sign-ins or running agents it could not clear or confirm on this computer.
  Agents have no command to sign out of these apps.
- 74cf438: When no agent app is installed yet, **Agent apps** and **Settings** don't show that as a problem with the background service any more. Before, a card said that the background service had not found your agent apps.
- 2dadad3: The desktop app and `cotal host full-access` say in plainer words who can start Claude Code with Full access and what Never does. The app's first page now says what a space is, and its Settings say where the computer's name is shown.
- 53e9910: When you remove the background service, Cotal Desktop explains which spaces still list this computer when it can confirm their names, and where to take it off those lists in Cotal Cloud.
- c5faf10: Cotal can remove a standalone Codex installation it installed, and can remove Claude Code on Windows. The app's sign-in, settings, and chats stay.
- cd5f068: On Windows, saving a private record such as a sign-in now waits up to a second while another program has the file open. It failed at once before, and a space could need a second start. A file that stays open still ends in an error, and the old record stays as it was.
- 53c2783: Cotal Desktop can help you sign in again when the file that saves your sign-in is damaged. It asks before deleting the file, and spaces that are already connected stay connected.
- 769c3ba: On Linux, Settings no longer keeps saying that an update, a check or the switch for automatic updates couldn't be confirmed after the updater has shown how it stands. The sentence ends with the result, a pause, a failure or a newer version, with a newer check, or once the choice has been read again.
- 6f58c6a: A chat that is just connecting while you sign out no longer connects afterwards without a new approval, also when its account wasn't recorded. `cotal logout` asks a space that didn't answer once more, with new time. The desktop app asks again only in what is left of its time. In the desktop app, the message after **Sign out** names every space that didn't confirm, by its name, and only those. The app also signs out with the account's server gone when another agent host of that account may still run, and says that something is left to clean up. A server that didn't answer the sign-out is no longer kept in the list for the next sign-in.
- 16be858: `cotal daemon status` names a next update attempt only while automatic updates are on. A damaged update record on Linux or macOS is no longer reported as an interrupted Windows update.
- 7b07e67: On Windows, the desktop app now says "Cotal added its folder to your user PATH." after it installs an agent app. The sentence named PATH twice.
- 294aa21: On Windows, Cotal's window stays open after **Restart to update** until the setup window is there, for up to half a minute. Before, nothing was on the screen for some seconds, and setup could open behind other windows.
- 4f0196f: Managed agents receive the refreshed application path even when Windows spells the environment variable `Path`.
- 251710a: On a Windows computer without its own Node, commands that an agent runs as `node` use a copy that updates of the Cotal app leave alone. They used the app's own `node.exe` before, and an update can't replace a file that is running. A Node you installed yourself still comes first.
- a99eb07: When Cotal's folder on Windows needs repair, the notice offers only a command to copy. If the folder is a link, it says to choose a real folder instead. The question also says that folders inside keep their own access entries, and an old question says that something changed since the check.
- 9863291: On Windows, Restart now says so when the background service answers but its status can't be read. Nothing is restarted then.
- d58ba4b: On Windows, removing Cotal while its window is open no longer stops now and then on a prompt that asks you to close Cotal.
- Updated dependencies [272a3ec]
- Updated dependencies [69a2e01]
- Updated dependencies [f831a90]
- Updated dependencies [936c0dd]
- Updated dependencies [0cc56d1]
- Updated dependencies [88cdc48]
- Updated dependencies [73af5b9]
- Updated dependencies [d247cb6]
- Updated dependencies [2dadad3]
- Updated dependencies [b4b70f2]
- Updated dependencies [c5faf10]
- Updated dependencies [cd5f068]
- Updated dependencies [6f58c6a]
- Updated dependencies [4f0196f]
- Updated dependencies [251710a]
- Updated dependencies [a99eb07]
  - @cotal-ai/core@0.247.0
  - @cotal-ai/workspace@0.247.0
  - @cotal-ai/auth@0.247.0
  - @cotal-ai/cli@0.247.0
  - @cotal-ai/manager@0.247.0
  - @cotal-ai/connector-core@0.247.0
  - @cotal-ai/delivery@0.247.0
  - @cotal-ai/registry@0.247.0
  - @cotal-ai/runtime@0.247.0
  - @cotal-ai/owner-session@0.247.0
  - @cotal-ai/seat@0.247.0

## 0.246.0

### Minor Changes

- ec7fff4: A host can give a channel back to a running agent, up to what the agent was started with (`restoreGrantedReads`).
  
  When a Manager or the auth service ends an agent, its read record is marked, and as long as that record exists no write opens it again. A start that is repeated in that time and asks for channels is refused: wait until the agent has ended, then start it again.

### Patch Changes

- 2c195db: On Windows, `cotal setup` and **Set up chats** find the Claude Code inside the current Claude desktop app, where agents already find it. Until now they looked only in the folder that older versions of the app use and said that Claude was unavailable.
- 466435c: A workflow step whose agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason for Codex and OpenCode agents too. A Codex or OpenCode agent reported such a step as `done`, so the workflow went on as if the work had happened. The same holds for the one task of a `once` helper.
- 203d77e: If Cancel can't take a space back while it is turning on, signing out still waits for the start to finish.
- 203d77e: The Agent apps page clears the sign-in completion message when the person signed in to Cotal changes.
- 203d77e: When a space's connection on this computer has stopped and one of its agents still runs, Settings now says that one agent is running and that Cotal couldn't check the others.
- 203d77e: Home says when Cotal is trying to get your agent apps ready again and whether they still need attention afterward.
- 203d77e: Home says both when an account couldn't refresh its spaces and when some spaces saved on this computer couldn't be read.
- 203d77e: When Cotal can't confirm that a space turned on, it waits for a fresh answer before saying that it did.
- 203d77e: When another try at turning on a space is refused, its row shows the new result and clears the old Check again message.
- Updated dependencies [1a3fa14]
- Updated dependencies [becdc6d]
- Updated dependencies [466435c]
- Updated dependencies [a4d8960]
- Updated dependencies [26e111f]
- Updated dependencies [e7600b2]
- Updated dependencies [0beca26]
- Updated dependencies [9162bc7]
- Updated dependencies [da0babf]
- Updated dependencies [ec7fff4]
- Updated dependencies [e7600b2]
  - @cotal-ai/core@0.246.0
  - @cotal-ai/workspace@0.246.0
  - @cotal-ai/delivery@0.246.0
  - @cotal-ai/connector-core@0.246.0
  - @cotal-ai/manager@0.246.0
  - @cotal-ai/auth@0.246.0
  - @cotal-ai/cli@0.246.0
  - @cotal-ai/registry@0.246.0
  - @cotal-ai/runtime@0.246.0
  - @cotal-ai/owner-session@0.246.0
  - @cotal-ai/seat@0.246.0

## 0.245.0

### Minor Changes

- 60c6079: In the desktop app, a space that is off on this computer has a **Hide** button that takes it off the list on **Home**. The end of the list says how many spaces are hidden and shows them again. Hiding changes nothing in the space.
- 1299f7e: You can add MCP servers from Cotal Cloud to your own agents without a second step on the computer. This holds on a computer you registered for yourself. `cotal host mcp deny` switches it off, and an earlier `deny` stays. The new `cotal host mcp reset` takes a saved choice back. Where more than one account is signed in on the same computer account, no agent accepts them, even after `cotal host mcp allow`. `cotal host mcp` says which case applies.

### Patch Changes

- b3194c9: The roster names the kind of work an agent does. A Codex agent that runs a command shows "shell command" instead of the command, and an agent that waits for an answer shows "question", "input" or "permission".
- a589586: In the desktop app, **Add account** offers Cotal Cloud first. For another Cotal server you enter the address you open in your browser, such as `cotal.example.com`. If something other than Cotal answers there, the app says so.
- 5863da6: New Claude Code agents can run without a terminal on Linux while Claude Code's first setup is unfinished.
  
  Cotal tells you why the agent has no terminal. Finish Claude Code's setup in a terminal to start new agents with one. In a folder you haven't accepted in Claude Code, such an agent works without the folder's own settings, hooks and MCP servers. If those have deny or ask rules, sandbox settings or a hook that decides about tools, Cotal doesn't start the agent until you accept the folder there.
  
  Full access without a terminal now also waits for that when the folder has any hook or sandbox settings.
- 30fb620: A Pi chat you connected with `cotal_connect` shows as working while it runs a turn, and a turn that failed shows as failed in the roster until the next one starts. Until now it always showed as idle.
- d50d9b9: In the desktop app, the line on Home that says how the last update ended, such as "Updated to Cotal 0.243.1.", has a **Dismiss** button. It stayed until the app was restarted before.
- bb35b28: See why a hosted Manager with retained agents has not moved to the installed version. The background service logs the outcome of the move and keeps the reason in the old Manager's status during the retry window.
- 74f55da: The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.
- 5c53afb: When the button in a row of the desktop window changes to a different action, focus moves to the row's title, so a second Enter doesn't start the new action. If the row disappears, focus moves to its group.
- a811f2f: `cotal update --self` and `cotal update --check` on the Linux app package also work over SSH if you're an administrator of the computer. If your system still wants an administrator's password, the command asks for it in the terminal instead of stopping. Without a terminal, it gives the exact command to run.
- 1f36ccc: Space hosts can let registered services check a caller's current permissions immediately before acting on a request.
  
  The check is off by default. When a host enables it, services can opt in per command and distinguish a refused request from an unavailable permission check.
- 9d07781: On Linux, the desktop app can remove unsafe write access from one folder you own when its permissions prevent agent apps from starting.
- 3fd9261: On Linux, when the Cotal app and an npm copy are both installed, `cotal` typed in a terminal now runs the app's command if the app is the same version or newer. The npm copy still runs when the app is older, when the background service runs from the npm copy, when Cotal can't read those records, or on Node before 22.15. On a terminal, `cotal --version` says which copy answered, and a newer npm copy says that it is newer.
- f93b202: A first start of an OpenCode 1 agent can avoid a minute spent waiting for a dependency lock, and it can keep running while OpenCode sets itself up. When you choose only a model for OpenCode 1, Cotal checks it in the starting session before the agent joins, and refuses a model of a provider that OpenCode isn't signed in to.
- 4ab7a96: On Windows, the desktop app now takes the background service over by itself after `npm uninstall -g cotal-ai`, as it already did on Linux. npm leaves the files behind that the running service had open, and Cotal took those for a package that was still being replaced. The app also said "0 spaces were kept" when the old service no longer answered; it now says "Your spaces were kept."
- cc8969e: In the desktop app, **Sign out** ends the sign-in on this computer also when the account's server is gone or doesn't confirm it, and says so. Before, the app kept you signed in and offered only **Try again**. A saved conversation that couldn't be ended at a sign-out no longer connects again without a new approval. An account without a name is shown by its server's address and not by an id, and a server that doesn't work is named by its own address. `cotal logout` still keeps the sign-in when the server doesn't confirm, and names `--local`.
- 9d07781: Cotal Desktop can fix its Windows home folder permissions when your account can change them. It asks first and saves the old access list so you can restore it.
- 9d07781: Cotal checks its Windows home before saving the space list and selection, skills and their settings, trusted projects, prepared spaces, remembered chats, and other protected records. If the check refuses a write, `cotal status`, `cotal doctor` and the app show what to fix.
  
  A Cotal folder that is a link or a junction is refused as well. Put the real folder in its place.
  
  The PowerShell repair replaces the folder's access list in one write. Files already inside keep their own access entries.
- f93b202: On Windows, Cotal now starts the OpenCode program behind the command file that npm installs. Before, the setup check, the list of models and agents started by the background service failed with an OpenCode that came from npm. For agents that a Manager starts, Claude Code, Codex and OpenCode run by their full path. Unless you chose another program, the first one on PATH decides, so a program of the same name in the project folder isn't started instead.
- Updated dependencies [a589586]
- Updated dependencies [5863da6]
- Updated dependencies [01ca390]
- Updated dependencies [74f55da]
- Updated dependencies [96789c5]
- Updated dependencies [c392055]
- Updated dependencies [a3a386a]
- Updated dependencies [17fedaa]
- Updated dependencies [e59f391]
- Updated dependencies [ddf3422]
- Updated dependencies [a811f2f]
- Updated dependencies [9b32152]
- Updated dependencies [1f36ccc]
- Updated dependencies [9d07781]
- Updated dependencies [1299f7e]
- Updated dependencies [3fd9261]
- Updated dependencies [f93b202]
- Updated dependencies [ef4615a]
- Updated dependencies [fccd940]
- Updated dependencies [cc8969e]
- Updated dependencies [3d68c98]
- Updated dependencies [9d07781]
- Updated dependencies [9d07781]
- Updated dependencies [f93b202]
  - @cotal-ai/auth@0.245.0
  - @cotal-ai/cli@0.245.0
  - @cotal-ai/core@0.245.0
  - @cotal-ai/manager@0.245.0
  - @cotal-ai/workspace@0.245.0
  - @cotal-ai/connector-core@0.245.0
  - @cotal-ai/runtime@0.245.0
  - @cotal-ai/delivery@0.245.0
  - @cotal-ai/registry@0.245.0
  - @cotal-ai/owner-session@0.245.0
  - @cotal-ai/seat@0.245.0

## 0.244.0

### Minor Changes

- 7e9e256: Starting an agent in this terminal on another person's event channel now says when it gets only the activity.
  A Manager still refuses starts that name another person's event channel.

### Patch Changes

- a497b36: On Windows, Pi agents that you start from the app, the dashboard or with `cotal spawn --detach` work when Pi was installed with its official installer, and Cotal can list that Pi's models and commands. Setup explains that they need no connection of your personal Pi chats, which is not supported on Windows yet.
- 8f5dea2: Pi agents keep the instructions from their agent file when Pi reloads its resources, for example after a change to the agent's skills or limits.
- Updated dependencies [ee6792d]
- Updated dependencies [4de45ad]
- Updated dependencies [59c2606]
- Updated dependencies [a497b36]
- Updated dependencies [7e9e256]
  - @cotal-ai/connector-core@0.244.0
  - @cotal-ai/cli@0.244.0
  - @cotal-ai/core@0.244.0
  - @cotal-ai/manager@0.244.0
  - @cotal-ai/auth@0.244.0
  - @cotal-ai/delivery@0.244.0
  - @cotal-ai/registry@0.244.0
  - @cotal-ai/runtime@0.244.0
  - @cotal-ai/owner-session@0.244.0
  - @cotal-ai/workspace@0.244.0
  - @cotal-ai/seat@0.244.0

## 0.243.1

### Patch Changes

- Updated dependencies [f317653]
  - @cotal-ai/core@0.243.1
  - @cotal-ai/connector-core@0.243.1
  - @cotal-ai/auth@0.243.1
  - @cotal-ai/cli@0.243.1
  - @cotal-ai/delivery@0.243.1
  - @cotal-ai/manager@0.243.1
  - @cotal-ai/registry@0.243.1
  - @cotal-ai/runtime@0.243.1
  - @cotal-ai/owner-session@0.243.1
  - @cotal-ai/workspace@0.243.1
  - @cotal-ai/seat@0.243.1

## 0.243.0

### Minor Changes

- 19a1a48: From its next connection, an agent or chat session can read another person's agent's tool inputs and results only if its starter can read them. It keeps access to activity.

### Patch Changes

- bbb7c6c: On Linux and Windows, the app takes over the background service by itself when the package it was set up with has been removed, for example after `npm uninstall -g cotal-ai`, and spaces that were on come back. It does this only for a service that is down and that you did not stop, when the folder that held the package is still there, no agent stops with it and nothing else about the service is wrong. A missing drive, a folder that can't be read or a link never counts as removed. Your choices about MCP servers, skills and updates stay as they were. On macOS, Repair still asks before moving a service.
- ff4268f: Claude Code agents with a terminal now get all of Cotal's instructions. Claude Code keeps only about 4,100 characters of what a tool server says, so the rules of an agent's Operating Model, its owner's limits and how to answer other agents were cut off. The tool server's text now fits and says how to answer first. For an agent that Cotal starts, the rest and its Operating Model's rules stand in the file that already carries its own instructions.
- e255f4c: Idle Claude agents can sleep in Linux project folders that use a private group. If Cotal cannot verify the conversation folder or the agent is resuming work, the agent stays running.
- ae2d25c: Cotal still refreshes your other accounts’ space lists when it can’t verify an older saved sign-in. It reports the failure for that account and keeps the saved sign-in unchanged.
- ce97524: On Linux, `npm install -g cotal-ai` now says that the Cotal app already brings the `cotal` command and installs nothing, as it does on Windows. An npm copy that is already there can still update itself.
- Updated dependencies [ff4268f]
- Updated dependencies [e255f4c]
- Updated dependencies [65070b7]
- Updated dependencies [ae2d25c]
- Updated dependencies [19a1a48]
- Updated dependencies [ffbe916]
- Updated dependencies [19a1a48]
- Updated dependencies [e255f4c]
  - @cotal-ai/connector-core@0.243.0
  - @cotal-ai/manager@0.243.0
  - @cotal-ai/auth@0.243.0
  - @cotal-ai/cli@0.243.0
  - @cotal-ai/core@0.243.0
  - @cotal-ai/workspace@0.243.0
  - @cotal-ai/delivery@0.243.0
  - @cotal-ai/registry@0.243.0
  - @cotal-ai/runtime@0.243.0
  - @cotal-ai/owner-session@0.243.0
  - @cotal-ai/seat@0.243.0

## 0.242.0

### Patch Changes

- 731fb4e: If a space doesn't answer when you turn it on in the app, Cotal now keeps asking until it does, or until you press Cancel. Before, it stopped after the first try and said that it would reconnect by itself, which it didn't.
- 342f474: After a lost network comes back, agents on your computer reconnect as soon as the Manager that started them is connected again. Before, an agent could wait up to a minute more.
- b55b8f5: Cotal finds Claude conversations by ID on Windows when you carry them to another computer. A managed resume on this computer can use the conversation directly without asking you to choose where to run it.
- 297c4ec: When a button disappears after you press it in the Cotal window, focus stays on the row's title so another Enter cannot trigger a different action.
- 4c62f66: Linux package updates stay pending until the updater finishes saving the install result. If it stops before that, an administrator can resume updates.
- 4c62f66: Settings shows an administrator's Linux update while it runs and keeps reporting a pause if the install fails. When the update finishes, Settings checks the full updater record before reporting success.
- 297c4ec: In the desktop app's settings, **Never allow** stays where it is when you press **Review and allow**. Before, it moved under the pointer, so a double click left it chosen for the next key press.
- 4c62f66: An RPM update refused because another package transaction holds the lock can be tried again without pausing automatic updates.
- 4c62f66: An administrator can resume RPM updates by reinstalling the current version when it is already the newest release.
- 1e5db50: On Windows, reading one of Cotal's scheduled tasks doesn't fail any more when a run of it ends during the read. Stopping or restarting a space or the background service could fail on that.
- 9df56b3: On Windows, `cotal update` checks the agent app packages without unpacking them into a temporary folder. When that quick check can't give a clear yes, the full check runs as before.
- Updated dependencies [61b9130]
- Updated dependencies [342f474]
- Updated dependencies [3ef65fb]
- Updated dependencies [b55b8f5]
- Updated dependencies [fb7f792]
- Updated dependencies [071654a]
- Updated dependencies [ac5d3ca]
- Updated dependencies [a10c1f3]
- Updated dependencies [4e9c70b]
- Updated dependencies [1e5db50]
- Updated dependencies [d9c6652]
- Updated dependencies [95582e0]
- Updated dependencies [fb7f792]
- Updated dependencies [9df56b3]
  - @cotal-ai/connector-core@0.242.0
  - @cotal-ai/core@0.242.0
  - @cotal-ai/manager@0.242.0
  - @cotal-ai/auth@0.242.0
  - @cotal-ai/cli@0.242.0
  - @cotal-ai/workspace@0.242.0
  - @cotal-ai/runtime@0.242.0
  - @cotal-ai/delivery@0.242.0
  - @cotal-ai/registry@0.242.0
  - @cotal-ai/owner-session@0.242.0
  - @cotal-ai/seat@0.242.0

## 0.241.0

### Patch Changes

- dc6b34f: When you cancel turning a space on and it is on already, the app asks whether to turn it off again. Before, you had to find the switch.
- dc6b34f: While you restart the background service, Home no longer says for a moment that your spaces can't connect and need you.
- 1970632: The SPEC now says how one agent's access is cut, how you read who has access to what, and how old access ends when access rules are switched on in a space. This is text only. No server offers it yet.
- 87226fc: A Claude Code agent that runs without Claude's own terminal now gets the instructions written in its agent file. Before, it joined without them. If the file holds a rule, like asking you before it publishes something, the agent didn't have that rule. On Windows, Claude Code agents that a Manager starts run this way unless you choose Interactive. Agents started before this update get the instructions when they are started again.
- 8013f29: JSON history includes the original message ID when a message is a reply.
- 8013f29: The npm install guide explains why older Node.js versions can select legacy Cotal releases and shows how to request the latest release explicitly.
- b02cfd2: The app says some things in plainer words. Before you sign in, the sidebar says Not connected. The button beside a change that can't be stopped is called Finish in background. The app and `cotal host full-access` now describe the choice about Full access in the same words, and `cotal daemon repair` names what it changes in plainer words too.
- 638843b: Choose skills for your own agents from a signed-in client on another computer. The client needs the explicit skills scope, and `cotal host skills deny` blocks adding and changing on the computer that runs the agents.
- 8013f29: The dashboard and command line report when direct-message history is unreadable. SDK callers can opt in to a rejected read with `throwOnDenied`.
- dc6b34f: When the app doesn't know why something failed, it says so in plain words and names the log that may say more.
- 3b6f5d7: Turning a space off right after it began to start takes effect at once. Before, it could take more than a minute, or fail and start the space's agent host again later.
- e8f7224: Stopping an agent on Windows works again when Windows gave the agent's program a number that an older process of the system still names as the one that started it. Cotal couldn't open that process, so it ended nothing and said that it didn't know the outcome, each time.
- 503fb9e: If you stop the background service while a space connects, the space's row now says so in plain words. When the service runs again and the space connects by itself, the row doesn't also say that it failed.
- fbff164: On Windows, Stop, Start and Restart of the background service are faster, and so is starting the agent host of a space. Each of them checks Cotal's scheduled tasks several times, and every check used to start PowerShell.
- 142ef0e: The desktop app answers sooner, most of all on Windows, because its programs come in far fewer files. In a test on Windows, a request of the window took 0.9 seconds instead of 1.9.
- e397ff0: On Linux and macOS, `cotal update` looks at the background service before it says that it waits for it. If the service restarts while that line comes out, the update leaves the start to the service instead of starting it once more.
- 8013f29: The upgrade guide explains why Volta can list an older version after a Cotal self-update and how to update through Volta.
- Updated dependencies [76447f6]
- Updated dependencies [88c7a18]
- Updated dependencies [8013f29]
- Updated dependencies [9b9aaaf]
- Updated dependencies [929af5a]
- Updated dependencies [8013f29]
- Updated dependencies [23d118a]
- Updated dependencies [21eff9d]
- Updated dependencies [8013f29]
- Updated dependencies [8013f29]
- Updated dependencies [a2e67da]
- Updated dependencies [8013f29]
- Updated dependencies [b02cfd2]
- Updated dependencies [8013f29]
- Updated dependencies [638843b]
- Updated dependencies [8013f29]
- Updated dependencies [8013f29]
- Updated dependencies [8013f29]
- Updated dependencies [f6f99e0]
- Updated dependencies [959d254]
- Updated dependencies [3b6f5d7]
- Updated dependencies [e8f7224]
- Updated dependencies [fbff164]
- Updated dependencies [142ef0e]
- Updated dependencies [e5103d0]
  - @cotal-ai/core@0.241.0
  - @cotal-ai/delivery@0.241.0
  - @cotal-ai/connector-core@0.241.0
  - @cotal-ai/auth@0.241.0
  - @cotal-ai/manager@0.241.0
  - @cotal-ai/cli@0.241.0
  - @cotal-ai/workspace@0.241.0
  - @cotal-ai/runtime@0.241.0
  - @cotal-ai/seat@0.241.0
  - @cotal-ai/registry@0.241.0
  - @cotal-ai/owner-session@0.241.0

## 0.240.0

### Patch Changes

- 0031307: Home says in plain words which of your spaces couldn't be refreshed. While the background service runs, the sentence goes away when you sign out of the account it is about. It used to stay until the next refresh. When the app can't ask for your spaces at all, Home says that they couldn't be refreshed, where it used to say nothing. Choosing "Set up agent apps again" while Cotal is already trying again by itself is not a failure any more.
  
  When you turn on the first space, Home says at once that it is connecting. It used to go on saying that no space is using this computer. While you stop the background service, Home and the sidebar say that it is stopping, where they used to say that your spaces are connecting.
- eea5160: Turning a space off doesn't ask you a second time when the agents it named have ended since. If you agreed that agents stop and none is running any more, the space goes off at once, and `cotal daemon service-disconnect` says that there was no agent to stop. A new agent still makes it ask again, and so does a list that can't be read.
- 64ce5bd: A computer that can't reach the npm registry can connect its first space. The connectors that come with Cotal are installed without the registry. Saved Claude chats, the history of structured Claude agents and forks of Claude sessions need one more package. Cotal says when it couldn't get that, and `cotal ext seed --repair` tries again.
- 9dd6a51: Hosted backends can read who changed channel tags and when. A short-lived, read-only credential is scoped to the label history of one space.
- 64ca9a9: The background service leaves the files of your spaces alone while nothing about them changes. It used to write them again every five seconds, and on Windows it started six small programs per space each time. On macOS it still writes them each time.
- 303e198: Turning a space on or off, and Cancel, act at once while another space is still connecting. Before, each of them waited until that space's start had ended.
- e691c15: Spaces that you turn on one right after the other start side by side. Before, only the first of them could start, and the others showed "It didn't connect" and waited for their next try. Where no agent app is installed, a space that waited for its turn could also be started twice. It starts once now. A space's row now shows how the space stands and nothing else: the notice that it didn't connect goes away as soon as it has.
- 8761db6: Stopping an agent on Linux no longer fails now and then because one of its processes ended while Cotal was reading it.
- b6dc3b4: On Windows, a second `cotal update --self` waits until the first one has finished. Before, it gave up after ten minutes, also while the first one was still at work.
- Updated dependencies [719433e]
- Updated dependencies [64ce5bd]
- Updated dependencies [9dd6a51]
- Updated dependencies [1e19bc4]
- Updated dependencies [035bd87]
- Updated dependencies [6c753c6]
- Updated dependencies [4978eb8]
- Updated dependencies [64ca9a9]
- Updated dependencies [64069ec]
- Updated dependencies [73077bd]
- Updated dependencies [1d96bf3]
- Updated dependencies [4b3c546]
- Updated dependencies [7fe8f42]
- Updated dependencies [d7fb508]
- Updated dependencies [8761db6]
- Updated dependencies [cd77ad0]
- Updated dependencies [b6dc3b4]
- Updated dependencies [8124295]
  - @cotal-ai/auth@0.240.0
  - @cotal-ai/cli@0.240.0
  - @cotal-ai/workspace@0.240.0
  - @cotal-ai/core@0.240.0
  - @cotal-ai/connector-core@0.240.0
  - @cotal-ai/manager@0.240.0
  - @cotal-ai/seat@0.240.0
  - @cotal-ai/runtime@0.240.0
  - @cotal-ai/delivery@0.240.0
  - @cotal-ai/registry@0.240.0
  - @cotal-ai/owner-session@0.240.0

## 0.239.1

### Patch Changes

- bb6a620: Cancel while a space is connecting works at once. A space that this turned on in your account goes off again if its agent host hasn't been started yet. Otherwise it stays on, and its row says so.
- 5fc407d: Members with limited channel grants can start the standard agent with their own channel permissions. The agent joins no channels at startup. Cotal updates untouched copies of the old standard persona when it can write them, and keeps edited files as written. Hosted foreground launches use the host's returned permissions. If a Manager's grant check fails, the launch tells you when to sign in again or how to retry. `cotal persona show` describes starter-based access, and `cotal spawn --dry-run` checks explicit read overrides.
- 24e3da3: A space connects again after Cotal's first setup failed or was cut short. On Windows, one failed npm run, or a stop while npm was running, kept every space from connecting until a file was deleted by hand. On every system, a first setup that was cut off, for example by a power cut, waited for `cotal ext seed --repair`. The next try now goes on by itself, unless Cotal was updated in between.
- 235ef30: The desktop app lists your spaces by itself after you sign in from a terminal, and when the connection is back. Before, it said that your spaces could not be read until you chose **Refresh**.
- Updated dependencies [5fc407d]
- Updated dependencies [14dcc95]
- Updated dependencies [24e3da3]
- Updated dependencies [93c79cb]
- Updated dependencies [7a3131e]
- Updated dependencies [b608a24]
- Updated dependencies [d6cb005]
- Updated dependencies [c51b53d]
  - @cotal-ai/auth@0.239.1
  - @cotal-ai/cli@0.239.1
  - @cotal-ai/core@0.239.1
  - @cotal-ai/manager@0.239.1
  - @cotal-ai/workspace@0.239.1
  - @cotal-ai/connector-core@0.239.1
  - @cotal-ai/seat@0.239.1
  - @cotal-ai/delivery@0.239.1
  - @cotal-ai/registry@0.239.1
  - @cotal-ai/runtime@0.239.1
  - @cotal-ai/owner-session@0.239.1

## 0.239.0

### Minor Changes

- 013ec99: Put a managed agent to sleep and wake it again without ending its lifecycle. The commands use the same target and authority as `stop`. Sleep checks when a user-auth agent's credential will expire before it stops the process.

### Patch Changes

- a47ad1e: On Windows, the Cotal app's "Restart to update" could stop with "The record of the last update could not be moved aside: Access is denied." This happened when Windows or another program still had the record of an earlier update open. The app now keeps the last record under another name and goes on with the update.
- 013ec99: Managed Hermes agents can sleep and wake with all their conversations on Linux and macOS. Their private profile survives restarts, and wake refuses if the Manager's recorded profile cannot be reopened.
- 013ec99: Managed Jcode agents on Linux and macOS can sleep and wake in the same conversation. Crash recovery and wake attach the seat's recorded Jcode session and refuse if it cannot be verified. Ordinary sleep requires the Jcode terminal view to be closed by running the seat headless.
- 4756aa8: Cotal now keeps an app refresh from interrupting update preparation for its background service.
- b5d5e5d: Cotal can now sign in and connect to a space on a line where connecting takes more than 250 ms and IPv6 doesn't work. Node tried each address of a host for 250 ms only, so every request ended in "fetch failed" and every connection in "could not open a websocket" within about half a second. The same happened on a fast line when the computer was too busy to answer in that time. Each address now has one second, or less in a check that has only a few seconds in all. A limit other than 250 ms, set with `--network-family-autoselection-attempt-timeout`, takes the place of that second.
- Updated dependencies [1eb3f88]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9133369]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [4c13984]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9d0fc8d]
- Updated dependencies [b5d5e5d]
- Updated dependencies [5400773]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
  - @cotal-ai/connector-core@0.239.0
  - @cotal-ai/manager@0.239.0
  - @cotal-ai/seat@0.239.0
  - @cotal-ai/workspace@0.239.0
  - @cotal-ai/cli@0.239.0
  - @cotal-ai/core@0.239.0
  - @cotal-ai/auth@0.239.0
  - @cotal-ai/delivery@0.239.0
  - @cotal-ai/runtime@0.239.0
  - @cotal-ai/registry@0.239.0
  - @cotal-ai/owner-session@0.239.0

## 0.238.0

### Patch Changes

- 5c8b17f: On Windows, your spaces are listed sooner after you sign in. Before each save, Cotal set the access rights of its whole folder again. It now does that only when they aren't right.
- f106281: When two agent apps are installed at the same time, the sign-in of the first is no longer cut off as the second one finishes.
- 553fca2: Refreshing the agent apps of one space no longer keeps the other spaces from starting. Before, when a change to the background service was refused during such a refresh, every space could refuse to start afterwards.
- a8130b6: On Windows, the app now says before you start an agent that Windows doesn't let your account run Codex agents. The Codex row in **Agent apps** gives the reason and offers **Open Windows Settings**, which opens the page with Developer Mode and changes nothing. Your organization may block this setting. When Cotal can't tell whether Windows allows it, the row says so instead of calling Codex ready.
- 7f16def: Turning a space on starts its agent host once. On a computer without an agent app, Cotal started it, stopped it and started it again before it said that the space is connected.
- a78062c: Cotal starts no agents in a space that was set up again as another one, also when it tries again by itself or after an update. Turning such a space off and on in the dashboard connects it again. If a file on this computer can't be deleted while a space is turned off, Cotal says that this didn't finish and tries again.
- 14cd74e: The first space on a new computer connects sooner. Cotal prepares its connections to your agent apps and its own program while you approve the sign-in, not after it. When that isn't done yet, the row of the space says what it waits for. A space that couldn't be turned on says why once, on its own row.
- 97ac9a4: While the background service is stopped, the spaces in the desktop app say so and leave the one button to the top. After **Start background service**, a computer that was connected before shows at once that the service is starting. It keeps saying so while the service doesn't answer yet.
- Updated dependencies [5c8b17f]
- Updated dependencies [8994b1a]
- Updated dependencies [ba39025]
- Updated dependencies [a8130b6]
- Updated dependencies [57f7f11]
- Updated dependencies [7bfcef1]
- Updated dependencies [d2bd210]
- Updated dependencies [e7e639b]
- Updated dependencies [15a432d]
- Updated dependencies [de95c84]
  - @cotal-ai/workspace@0.238.0
  - @cotal-ai/auth@0.238.0
  - @cotal-ai/connector-core@0.238.0
  - @cotal-ai/core@0.238.0
  - @cotal-ai/manager@0.238.0
  - @cotal-ai/cli@0.238.0
  - @cotal-ai/delivery@0.238.0
  - @cotal-ai/runtime@0.238.0
  - @cotal-ai/registry@0.238.0
  - @cotal-ai/owner-session@0.238.0
  - @cotal-ai/seat@0.238.0

## 0.237.0

### Minor Changes

- 91197f6: `cotal spawn` in a terminal now runs the Claude Code inside the Claude desktop app, or the Codex inside the ChatGPT desktop app, when no command is installed. `cotal up -f` starts such agents too, and `cotal status` counts the program as there. An installed command always comes first. On Windows, the ChatGPT app isn't used.

### Patch Changes

- aa7f3a8: In the desktop app, **Cancel** ends a check for good. Before, a question could still open when the answer had just arrived, for example about turning off a space or signing out. And when you cancel a check of the background service after a change that nobody saw the end of, the row still says so. Before, it went back to normal.
  
  When Cotal couldn't read which agents run in a space you turn off, **Try again** now goes on and turns it off. Before, nothing happened. A space that is being turned off doesn't announce its next try any more, and `cotal daemon status` doesn't show an old agent app failure while a space can't be reached.
  
  During a restart of the background service, Settings no longer says that it isn't answering. An agent app's row says that Cotal can't tell how it stands in the chats you open yourself only where you can set them up from there.
- 3a0c07d: On Windows, when something ended setup in its last step, Cotal now finishes it by itself the next time it opens: it checks the new files and starts the background service. Before, the service stayed off until you downloaded the installer and ran it again. If it finds a file that isn't complete, the window opens and still asks for the installer.
- c29e1f3: The background service checks a stuck Manager on time while another space is being started. A space whose apps are missing or not ready restarts its Manager each time it is started, and every such restart put off the check of all other spaces. When starts came every few seconds, a Manager that had stopped answering was never found.
- f86823a: `cotal daemon setup` now says why a new computer is not in the account yet. When its background service can't reach the account's host, setup names the host and says that the service does not see a certificate set only in your shell. When the host does not accept the registration, setup says that. Before, both ended with "the account did not confirm this computer's registration".
- fba2c83: `cotal update --self` with the desktop app no longer moves the app's own note of an update. If you ran the command in the same moment as you pressed "Restart to update", it could take away the note of the update that had just started, and then report that update as not confirmed.
- Updated dependencies [e7b2833]
- Updated dependencies [fbc869c]
- Updated dependencies [e990813]
- Updated dependencies [91197f6]
- Updated dependencies [d2c72bd]
- Updated dependencies [4a12b1d]
- Updated dependencies [760c568]
- Updated dependencies [4758407]
- Updated dependencies [e910333]
- Updated dependencies [039c4e5]
- Updated dependencies [dcdffee]
- Updated dependencies [fba2c83]
  - @cotal-ai/core@0.237.0
  - @cotal-ai/auth@0.237.0
  - @cotal-ai/cli@0.237.0
  - @cotal-ai/manager@0.237.0
  - @cotal-ai/workspace@0.237.0
  - @cotal-ai/connector-core@0.237.0
  - @cotal-ai/delivery@0.237.0
  - @cotal-ai/registry@0.237.0
  - @cotal-ai/runtime@0.237.0
  - @cotal-ai/owner-session@0.237.0
  - @cotal-ai/seat@0.237.0

## 0.236.1

### Patch Changes

- 260870c: The Cotal app for Windows is available in this version. 0.236.0 has no Windows installer, because its build stopped at a size limit that was set too low. An app on 0.235.0 or older updates straight to this version.
- @cotal-ai/connector-core@0.236.1
  - @cotal-ai/auth@0.236.1
  - @cotal-ai/cli@0.236.1
  - @cotal-ai/delivery@0.236.1
  - @cotal-ai/manager@0.236.1
  - @cotal-ai/registry@0.236.1
  - @cotal-ai/runtime@0.236.1
  - @cotal-ai/core@0.236.1
  - @cotal-ai/owner-session@0.236.1
  - @cotal-ai/seat@0.236.1
  - @cotal-ai/workspace@0.236.1

## 0.236.0

### Minor Changes

- e9965e6: If Codex isn't installed, agents in your spaces now run the one inside the ChatGPT desktop app, on macOS and Linux. The app must be installed for all users, which is `/Applications` on macOS. If the Codex row under **Agent apps** in the Cotal desktop app says that you aren't signed in, choose **Sign in** there.
  
  - An installed `codex` command always comes first. With `COTAL_CODEX_BIN` set, the app's Codex isn't used.
  - `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
  - After an update of Codex in the same place, a launch is checked against the models of the new one.
- 436444d: You can now choose in the app whether Claude Code may run on this computer with Full access and without a terminal. Settings has a **Full access** row with **Review and allow**, **Never allow** and **Reset to Not decided**. Allowing it shows the whole warning first and takes a yes in the app's own window. It is the same choice as `cotal host full-access`, kept in the usual Cotal folder. A command or a Manager that uses another folder has a choice of its own there.
  
  When an agent isn't started because of this choice, the message now also names the app's Settings. A Manager that uses another folder than the app names only the command.

### Patch Changes

- e80828e: In the app on Windows and macOS, "Restart to update" works again after an earlier update whose end was never saved. It used to answer "The background service refused the request" from then on, every time. The app now also saves that end when another program, such as a virus scanner, has the file open for a moment.
- 90ed26d: When the connection to the broker breaks for a moment while older posts are being read, the posts that were on their way are read again. Before, they were lost, and a join, a catch-up or the copy of older posts for a new durable member could report the posts that had arrived as if they were all. When reading again doesn't bring them either, the join fails and says how many posts it delivered, a catch-up says that it has no answer, and the copy fails and does not count as done. At an agent's start, and for older posts of a plugin channel, that shows only as an error or warning event.
- 3d87a3b: Turning on a space no longer asks its owner to approve this computer a second time. The background service starts the space's agent host, and that is all agents need. A service registration that a computer already has stays as it is: it reconnects after a restart and is closed when the space is turned off. `cotal daemon register` and `cotal daemon service-connect` still make one.
  
  If a space isn't the one that this computer knew before, setup now says so before it turns the space on. Until now it started the agent host first.
- b6c9609: `cotal daemon status` says that a space's Manager is starting. Until it had answered, the status said that the agents of the space could not be read.
- Updated dependencies [e9965e6]
- Updated dependencies [b9fef34]
- Updated dependencies [a5cdbd9]
- Updated dependencies [436444d]
- Updated dependencies [90ed26d]
- Updated dependencies [a647e3d]
- Updated dependencies [3978317]
- Updated dependencies [64f67a1]
- Updated dependencies [ac542c8]
- Updated dependencies [b04ec7a]
- Updated dependencies [cbbd3cb]
- Updated dependencies [83a8e6f]
  - @cotal-ai/manager@0.236.0
  - @cotal-ai/workspace@0.236.0
  - @cotal-ai/core@0.236.0
  - @cotal-ai/cli@0.236.0
  - @cotal-ai/auth@0.236.0
  - @cotal-ai/delivery@0.236.0
  - @cotal-ai/runtime@0.236.0
  - @cotal-ai/connector-core@0.236.0
  - @cotal-ai/registry@0.236.0
  - @cotal-ai/owner-session@0.236.0
  - @cotal-ai/seat@0.236.0

## 0.235.0

### Minor Changes

- db33f59: Each agent now has its own list of skills, and you can change the list while the agent runs. `cotal library` shows, checks and adds skill packages, and `cotal agent selection <agent>` adds a skill, changes its version, switches it off or chooses an Operating Model. The change takes effect between turns, and Cotal says a skill is gone only when the application's own list no longer shows it. Your own skills stay as they are. An application that cannot change its skills while it runs asks for a restart of the agent. The list survives sleep and restart, so a skill you switched off stays off. `stacks: [coding]` in an agent file keeps working.
- ea289f5: If Claude Code isn't installed, agents in your spaces now run the copy inside the Claude desktop app, on Windows, macOS and Linux. Open **Code** in the Claude app once so that it downloads Claude Code, then choose **Sign in** for Claude Code under **Agent apps** in the Cotal desktop app.
  
  - An installed `claude` command always comes first.
  - `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
  - The Claude app replaces its copy when it updates. If that happens in the moment a new agent's program starts, the error says so, and starting the agent again runs the new one.

### Patch Changes

- 96866ff: The list of running agents stays readable when the background service tries to move a Manager to a new version and gives up. Until now the desktop app could then miss the agents until the next check.
- 3f97765: The desktop app's agent list keeps up with the background service in two more cases. When a manager has crashed and is starting again, the app shows that it is starting, and no longer its last agent list as the current one. When the move of a manager to a new version gives up, the app shows the agent list again at once, and no longer up to five seconds later.
- ea3c496: On Windows, Cotal no longer offers to install agent apps that your spaces can't use there. **Agent apps** now says that Cotal can't run Jcode agents on Windows, and that Hermes agents run only in a terminal there. A Manager on Windows lists both as unavailable with that reason, also when they are installed, so nobody picks one for a new agent and sees it fail.
- 6ba519b: When the sign-in service is busy, it can make room for a new request by ending the oldest request still arriving. Requests already received in full keep their place.
- 6b64741: The delivery service now reads channel posts in smaller batches, as agents do with their waiting messages. This helps keep its connection steady when many large posts arrive at once.
- 8752ba9: When all terminal sessions of a Manager are in use, it now ends sessions whose viewer has lost its connection and not come back, so the next attach finds a place. Before, such a session could hold its place until the agent or the Manager stopped. The agent keeps running, and a viewer that is connected keeps its session. A viewer that comes back in the moment its session ends can attach again.
- e2f543d: When Cotal Cloud answers a change of a space with this computer's removal from the account, the background service keeps showing that. An older check that was still under way could clear the reason, show a retry, or set the account back to normal. After a list of spaces that could not be applied, it also takes over an earlier list that Cotal Cloud goes back to.
- cb78eda: On Windows, setup and uninstall now ask to quit Cotal in plain words when it is running. Before, the question was "Cotal is running! Click OK to kill it".
- 677cc19: Connecting a space in the desktop app now shows what is going on and leaves you in charge. Each space has a switch. While it connects, its row says what it is doing, how far that is and for how long. When it doesn't connect, the row says why and when Cotal tries again, and **Try now** starts it at once. You can turn a space off at any time, also while it connects, and Cotal asks only when agents may stop with it. Several spaces now connect at the same time instead of one after another. Messages about a second approval by the space's owner are gone from these rows, because agents run without it. **Agent apps** says in one plain sentence whether Cotal is set up in the chats you open yourself.
- c97167a: While Cotal updates on Windows, the setup window now says what its last step does: "Checking the new files and the background service." It used to show a full bar with a line about sizes and folders for up to a minute, which looked as if it had stopped.
  
  If another program, such as a virus scanner, ends that last step partway, setup now runs it once more. Before, setup went on as if the step had succeeded. The background service then stayed off, and Cotal opened with "Setup was interrupted".
- Updated dependencies [db33f59]
- Updated dependencies [4d4a630]
- Updated dependencies [ea3c496]
- Updated dependencies [6ba519b]
- Updated dependencies [120f035]
- Updated dependencies [ea289f5]
- Updated dependencies [dc3ce87]
- Updated dependencies [058c398]
- Updated dependencies [49349e7]
- Updated dependencies [5453714]
- Updated dependencies [6b64741]
- Updated dependencies [8752ba9]
- Updated dependencies [f4006bb]
- Updated dependencies [ec420f5]
  - @cotal-ai/core@0.235.0
  - @cotal-ai/workspace@0.235.0
  - @cotal-ai/cli@0.235.0
  - @cotal-ai/manager@0.235.0
  - @cotal-ai/connector-core@0.235.0
  - @cotal-ai/auth@0.235.0
  - @cotal-ai/delivery@0.235.0
  - @cotal-ai/registry@0.235.0
  - @cotal-ai/runtime@0.235.0
  - @cotal-ai/owner-session@0.235.0
  - @cotal-ai/seat@0.235.0

## 0.234.0

### Minor Changes

- a8f2cc5: The desktop app has a new window, built from the ground up. Nothing you start blocks it any more. Every install, sign-in, download and new space runs in the background on its own row, with its progress and a way out beside it. Several can run at once, and every page stays usable. Approvals for Cotal itself in the browser take turns.
  
  - Repair is gone. When something is wrong with the background service, the app looks for the cause by itself and offers one button that says what it changes.
  - You can connect a computer before any agent app is installed.
  - You can choose Stop, Restart and Remove for the background service also when Cotal can't read which agents are running. Stop doesn't depend on them, and a service that doesn't end by itself has its process ended.
  - If another run of the background service takes the place of the one you were asked about before Restart or Remove reaches it, nothing happens and the app asks again. The same goes for a run that Cotal can't tell apart any more. If the service gave no answer when you were asked, your yes counts for the one that is there when it arrives and still gives none. If it answers by then, the app asks again, because now it can say which agents run.
  - When a move of a space is asked about again because something changed, the question names the account the space goes to.
  - When the background service hangs or stops for good, Home notices it and offers one button to restart or start it. Before this, a service that hung looked connected.
  - On Windows, looking for your agent apps no longer holds up a start of the background service for as long as the search takes, which could be a minute.
  - When Cotal can't tell whether a change went through, the button on that row only checks. It never repeats the change without asking you.
  - After an install, an agent app that needs a sign-in starts it at once. After **Update Codex**, and where another copy of Cotal runs the background service, **Sign in** stays a button of its own.
  - After **Set up chats** for a space, the row tells you to open a new chat to see whether it reaches that space. Before this, it said that the chats could use the space without having checked.
  - Home names a space that can't be reached even while another one works, and lists every space that runs on this computer.
  - Settings can remove all spaces of one account from this computer and keep the sign-in.
  - Settings shows the log of the background service and of each space's agents, with Copy log.

### Patch Changes

- fb8eeae: If a connection interruption causes an access record scan to miss records, Cotal now reports an error instead of returning an incomplete list.
- 58f4b73: On Windows, a Codex agent gets your saved Codex sign-in through a link, and for most accounts Windows allows one only when Developer Mode is on. When Windows confirms that it won't allow the link, Cotal now refuses the agent and says why. A start through the Manager is refused before the agent is created. Before, the agent was created and then ended with `EPERM: operation not permitted, symlink`. Cotal changes no Windows setting. The Codex plugin for your own conversations needs no such link.
  
  A Manager whose agents start on another computer no longer asks its own computer whether Windows allows the sign-in link there. The other computer checks that itself.
- b6c8e19: Starting a Codex agent no longer removes the sign-in in the agent's own Codex folder when `CODEX_HOME` leads to that folder over a link. Before, Cotal compared the two names as text, took them for two folders and deleted `auth.json`.
- fd4f16e: Takes in the published security fixes of the npm packages Cotal uses: MCP SDK 1.32.3, `zod` 4.6.7, `ws` 8.23.4 and `semver` 7.8.6. In Claude Code and Codex, arguments that don't fit the input schema of a `cotal_*` tool are now refused in plain words, such as `Unrecognized key: "owner"`, instead of a JSON list. An agent that was already running shows this after its next start.
- 026ce86: Agents now read waiting messages in smaller batches. This helps them start reliably on slower connections when many messages are waiting. A message too large for a batch is read on its own.
- 0dfd0fd: A workflow run whose journal has lost a record gets that as the reason in more cases. When a journal read has waited 20 seconds without a new record, it asks the broker what it has delivered. If at least one record arrived and none is outstanding, the read ends with an error about missing records, which names the first one where it can tell, and not with a client timeout. If reading the journal times out before a resume is activated, the attempt is reported as released and not as failed: nothing was written, and the program did not run in it. A read that failed keeps its own reason when its consumer cannot be removed afterwards.
- 50a1e11: `cotal login` now says that the sign-in was saved when only the refresh of the account's spaces failed, for example because the provider's space list answered 503 or another `cotal` command was refreshing it. It gives the reason, exits 4 instead of 1, and names `cotal sync` as the next step, which needs no new approval.
- a5da701: `cotal auth mint --replace` now also gives its warnings about the replaced credential when the new file is in place and confirmed but a later step failed. Before, that partial result did not say that the key of an old credential with no expiry was not revoked, or which key it is.
- e94d9d0: A space that was removed on this computer and is turned on again in Cotal Cloud is now tried again when its first registration fails, for example because the folder of registered spaces can't be written. Before, it stayed off until the account's list changed or the background service restarted.
- d5f1bfd: One damaged workflow journal no longer keeps a restarted manager from taking back the other runs. The manager reads each run's journal before it takes any run back. A run with a record missing before the last one, or with a record that is not a journal record in a format the manager knows, now stays parked and is named in the manager's log. Before, the first such journal ended the whole scan on every start, and none of the running workflows continued.
- da69294: The background service no longer ends when the folder of registered spaces can't be read while it runs. It refuses `status` with the folder's name, as before, and goes on with the spaces already registered here once the folder is back. An answer from Cotal Cloud that can't be applied because of this is no longer shown as "Cotal Cloud refused this computer".
- 5362ba6: In the desktop app, a double click on Install, or Enter held down on it, no longer cancels the install it just started. Agent apps now says so when it can't tell whether setting up your chats worked, keeps **Update Codex** on the row when another Codex turns up after an update failed, and no longer drops a new app from the list for a moment. When the background service can't read the accounts saved on this computer, Home names the file, and Settings hides **Add account** and the **Sign in** button of the accounts. On Windows and macOS, a copy of the app that can't update itself offers a new version only once its installer is out. On Windows, the offer to pin Cotal to the taskbar stays until Windows has asked you, and Settings no longer puts an old failed install in place of what the last check found. The sidebar of a narrow window has no scrollbar any more.
- Updated dependencies [fb8eeae]
- Updated dependencies [58f4b73]
- Updated dependencies [fd4f16e]
- Updated dependencies [026ce86]
- Updated dependencies [0dfd0fd]
- Updated dependencies [50a1e11]
- Updated dependencies [b6db026]
- Updated dependencies [a8f2cc5]
- Updated dependencies [a5da701]
- Updated dependencies [d5f1bfd]
  - @cotal-ai/auth@0.234.0
  - @cotal-ai/manager@0.234.0
  - @cotal-ai/cli@0.234.0
  - @cotal-ai/connector-core@0.234.0
  - @cotal-ai/workspace@0.234.0
  - @cotal-ai/core@0.234.0
  - @cotal-ai/runtime@0.234.0
  - @cotal-ai/delivery@0.234.0
  - @cotal-ai/registry@0.234.0
  - @cotal-ai/owner-session@0.234.0
  - @cotal-ai/seat@0.234.0

## 0.233.0

### Minor Changes

- cafb738: Claude Code agents without a terminal, which is how they run on Windows, can now start with Full access. Allow it once on each computer with `cotal host full-access allow`: it shows Claude Code's whole warning and what your answer covers, and takes a yes that you type. Until you decide, agents and workflow runs of that computer can start such agents, and a start by a person is refused with that command. `cotal host full-access never` refuses everybody, and `reset` goes back.
  
  Such an agent doesn't start in a folder whose own Claude Code settings limit what an agent may do, unless you accepted that folder in Claude Code.

### Patch Changes

- 20295c8: `cotal_artifact_fetch` saves an attachment whose long name is in a script such as Chinese or Japanese. Before, it downloaded the file and then failed with `ENAMETOOLONG`.
- e596b76: When the journal refuses more than one row before a workflow run under a Manager ends, the error now names the row that ended the run and carries that refusal's own cause. On language version 2 it could name another one.
- 5ad5d54: A workflow with large results can be resumed. Cotal used to ask for a run's whole journal in one pull and gave it 20 seconds. With 135 MB of results the broker closed the connection, and with 30 MB a connection of 1.5 MB/s was too slow, so every attempt to resume the run failed. The journal is now read in four pulls of 1 MB at a time, and a read that is not complete ends when no new record has arrived for 20 seconds. A result larger than 1 MB, which only a broker with a raised message limit accepts, is pulled alone, up to four at a time. A journal of 5,000 short records takes about a second longer to read over a connection with a 110 ms round trip.
- ddf6795: When OpenCode asks permission for a command that is too long to show, the prompt now names the tool and says how large its input is. Before, it named only the action. It still offers only Reject.
- bc82ae3: `cotal down --preserve-state` no longer refuses with "unmanaged endpoints are live" because of an agent the manager holds asleep.
- 28d3db6: A `race` that can't record a finished step now ends the run with that step also when another branch was held first or couldn't record a step that did nothing. Before, the run named the other branch, and the lost row was mentioned nowhere.
- 5abe23f: When `cotal auth mint --replace` replaces an agent credential with another one of the same space's account, its receipt now also names each deny row the old credential has and the new one does not have. The replacement is made as before.
- 272aa68: When the journal can record neither a finished step nor another branch's step that never started, `parallel` and `fanOut` now end the run with the finished one, as `race` does. Before, they named whichever failed first, and the finished step was mentioned nowhere.
- 6bb91d2: When one branch of a `parallel` or a `fanOut` is released or held and a finished step in another branch can then not be recorded, the workflow run now ends with that journal error. Before, it ended as released or held, and the lost row was mentioned nowhere. A run that would be recorded as `released` while it is being moved to another Manager stays `running`, so the next Manager takes it back.
- 1fbd0c2: The background service no longer ends when `idp-sessions.json` or `space-catalogs.json` can't be read while it runs. Each account keeps the state it last had, and `cotal daemon status` and `cotal daemon repair` name the file. A service started with a damaged file shows the account as `unavailable` instead of refusing its status. "Sign out on this computer" works again with a damaged sign-in file, as long as every sign-in saved in it can be recovered and `space-catalogs.json` is readable.
- Updated dependencies [20295c8]
- Updated dependencies [cafb738]
- Updated dependencies [e596b76]
- Updated dependencies [5ad5d54]
- Updated dependencies [bc82ae3]
- Updated dependencies [7ffc212]
- Updated dependencies [5abe23f]
- Updated dependencies [6bb91d2]
- Updated dependencies [1fbd0c2]
  - @cotal-ai/connector-core@0.233.0
  - @cotal-ai/core@0.233.0
  - @cotal-ai/workspace@0.233.0
  - @cotal-ai/manager@0.233.0
  - @cotal-ai/cli@0.233.0
  - @cotal-ai/runtime@0.233.0
  - @cotal-ai/auth@0.233.0
  - @cotal-ai/delivery@0.233.0
  - @cotal-ai/registry@0.233.0
  - @cotal-ai/owner-session@0.233.0
  - @cotal-ai/seat@0.233.0

## 0.232.1

### Patch Changes

- 8d3bfe1: A permission or question that an OpenCode subagent asks in the background now stays open in Cotal when the agent's own turn ends. Before, the prompt was withdrawn there while OpenCode still waited, so nobody could answer it from Cotal.
- 882eac8: An agent on a slow connection can now join a channel that holds many large messages. Cotal used to ask for up to 256 stored messages at once, whatever their size. On a 1.5 MB/s connection, joining a channel with 80 messages of 900 KB ended with the broker closing the connection and 23 of the 80 messages delivered. With this change all 80 arrive and the agent stays connected.
  
  These reads now ask for about 4 MB at a time by default: the replay when an agent joins a channel, reading back the channel messages it missed, and the copies the delivery service makes when a stored membership of a channel begins. History pages and an agent's own stored copies are read as before. Where the broker allows messages of more than 2 MB, it is twice that limit, and a single message that is larger still comes alone. Joining a channel with about 1,000 short messages takes about a second longer over a connection with a 110 ms round trip.
- 6c536bf: An OpenCode 2 agent takes messages again once a turn has ended in which OpenCode asked for a permission that Cotal could not turn into a prompt, such as one for a command that holds half an emoji. Such an ask stays with OpenCode and opens no prompt in Cotal. Before, it stopped the agent from reading OpenCode's events, so the agent stayed busy and took no more messages until it was restarted.
- 1482b24: A question or request with a long text can be answered from Cotal also when an emoji stands where its title is cut. Before, the title ended in half an emoji and Cotal opened no prompt: Codex cancelled the MCP server's request, Hermes told the model to ask in its reply, and OpenCode asked only in its own dialog.
- c0c9f47: A Cotal Lang workflow can give `channel`, `run`, `replied`, `message`, `idle` or `down` straight to `fanOut`, `parallel` or `race`, as in `fanOut(names, channel, { name: "channels", key: (n) => n })`. In language version 2 such a run ended with `TypeError: fn(...).catch is not a function`.
- ca3528d: On Windows, Cotal refuses to stage or keep connector files in a folder that another account can write or replace. When the reason is a right in the folder's access list, the refusal now names the account that has it and says to take that right away. For a folder with no access list, it says to give the folder one. A link and a folder that another account owns are refused as before.
- Updated dependencies [882eac8]
- Updated dependencies [1482b24]
- Updated dependencies [a31418d]
- Updated dependencies [ca3528d]
  - @cotal-ai/core@0.232.1
  - @cotal-ai/connector-core@0.232.1
  - @cotal-ai/cli@0.232.1
  - @cotal-ai/workspace@0.232.1
  - @cotal-ai/manager@0.232.1
  - @cotal-ai/auth@0.232.1
  - @cotal-ai/delivery@0.232.1
  - @cotal-ai/registry@0.232.1
  - @cotal-ai/runtime@0.232.1
  - @cotal-ai/owner-session@0.232.1
  - @cotal-ai/seat@0.232.1

## 0.232.0

### Patch Changes

- e9fdbc0: Claude Code conversations can be listed and reopened on systems that give every user a private group, such as Ubuntu.
  
  Claude Code makes its project folder writable by the user's group there, and the launch refused every such folder. The Manager now applies the rule it has for other local folders: the user's own private group is accepted, read again for each launch. A folder its group can write is still refused when that group has another member or the folder has an extended access list. So is a folder of another owner, or one that every account can write. A refused launch says why, and for a refused list the Manager's log does. When an agent reopens its own conversation, the file of that conversation still has to be writable only by its user. A crashed agent still comes back only where its runtime can prove that the old run ended.
- 3d71058: The first command on a new computer, and the first one after an upgrade, wait less for the built-in connectors. Cotal now installs all of them in one npm run and checks them in one step, where it used to run npm and start itself again for each connector. On a busy Linux server the first install takes about 8 seconds, down from about 29 in 0.224.5 (the smaller Claude connector is part of that).
  
  An install of the built-in connectors that fails or is interrupted now leaves the installed ones as they were. Pressing Ctrl-C during it ends the command, and the message says that the install was interrupted. Before, on Linux and macOS, the next command then refused and asked for `cotal ext seed --repair`. An `extensions` folder that is a symbolic link is refused before anything is installed, with what to do about it.
- 8362dce: `cotal down --preserve-state` now undoes its cut when the connection or the sign-in is refused partway. Before, one unanswered sign-in exchange ended the command on the spot. It left the manager refusing work, the delivery daemon stopped and the maintenance lock behind. Now the delivery daemon runs again, and the refusal is reported under its code with exit 2 instead of exit 1. When the manager confirms that it does not hold the attempt, it works again and the cut record is removed. Otherwise the refusal names the retained cut, and the same command continues it. If the command cannot sign in for its last check, after the manager stopped, the result is partial (exit 4), and the same command finishes the cut.
- d5d7b77: When `cotal daemon setup --space <s>` has installed the Cotal background service, the line above the sign-in approval now says that the service stays installed if you stop there. Before, a person who cancelled could read only that no sign-in was saved.
- Updated dependencies [737ed99]
- Updated dependencies [e9fdbc0]
- Updated dependencies [3d71058]
- Updated dependencies [cfb2fad]
- Updated dependencies [8362dce]
- Updated dependencies [3e6e932]
  - @cotal-ai/core@0.232.0
  - @cotal-ai/connector-core@0.232.0
  - @cotal-ai/workspace@0.232.0
  - @cotal-ai/manager@0.232.0
  - @cotal-ai/cli@0.232.0
  - @cotal-ai/runtime@0.232.0
  - @cotal-ai/auth@0.232.0
  - @cotal-ai/delivery@0.232.0
  - @cotal-ai/registry@0.232.0
  - @cotal-ai/owner-session@0.232.0
  - @cotal-ai/seat@0.232.0

## 0.231.0

### Patch Changes

- 2be9634: A remote Manager that starts in a space at the same moment as another Manager could stop with "a concurrent registration for endpoint "manager" took the governance slot first". A remote Manager that loses the slot before it publishes its spec now reads the registration again and tries again, within the 15 seconds it already had for a registration in progress. Other Managers still stop. Core throws this refusal as the new `GovernanceSlotCasLost`, still with the code `conflict`.
- Updated dependencies [b4c93cc]
- Updated dependencies [2be9634]
- Updated dependencies [cf91830]
  - @cotal-ai/workspace@0.231.0
  - @cotal-ai/cli@0.231.0
  - @cotal-ai/core@0.231.0
  - @cotal-ai/manager@0.231.0
  - @cotal-ai/connector-core@0.231.0
  - @cotal-ai/auth@0.231.0
  - @cotal-ai/delivery@0.231.0
  - @cotal-ai/runtime@0.231.0
  - @cotal-ai/registry@0.231.0
  - @cotal-ai/owner-session@0.231.0
  - @cotal-ai/seat@0.231.0

## 0.230.0

### Minor Changes

- cbc641c: Claude Code agents without a terminal, which is how they run on Windows, now start in a folder you never opened in Claude Code yourself. Until Cotal can verify that you accepted the folder there, Claude uses only your own settings and leaves out what the folder brings: its `CLAUDE.md`, rules, skills, hooks, MCP servers and permission rules, also its `deny` and `ask` rules. The agent is told, and its settings show it. A folder in a repository you accepted, and a worktree of it, starts with everything.

### Patch Changes

- 5bb3c1d: `cotal up` on a computer that has only Cotal Desktop now says that the app does not include `nats-server` and to put one on PATH. It blamed an old Node version and told the person to reinstall with npm.
- 965d9fd: `cotal doctor` without `--space` now asks which space to check when a folder holds the signing trust of one space and is also the registered folder of an open one. Before, it checked the first and did not mention the other.
  
  In a folder that still keeps one space's signing trust in the older single file `auth.json`, `cotal doctor --space <name>` for another space no longer says that the trust is damaged.
- 35571ae: A manager that cannot read its note of interrupted workflow runs now leaves the file in place and logs why. Before, it took the file for an empty one: the next start deleted it, or the next interrupted run replaced it, and the runs it named were no longer continued on their own.
- 7e2ac3e: `cotal service start <preset> --help` and `cotal manager start --help` show the range each numeric option takes, for example `0 to 65535` for `--console-port`. Before, a port outside the range was refused and the help that refusal pointed to did not say what the range is.
- d50e974: A computer that hosts about a hundred spaces for one account keeps following that account after a Repair request. Before, a long Repair answer could make the computer's report to the account too large to send, and the computer then stopped reading the account's spaces, also after a restart. Now it leaves the answer out and says so in its log.
- 5a54b0d: `cotal status` is about a quarter of a second faster once the connectors are installed. The CLI and the Manager load a connector's entry without the tool code that only a running agent uses.
- 0d40c8e: `cotal status` starts a third faster. It no longer loads the CLI's other commands or the code that runs the daemons.
- b142e67: When a Cotal update stopped before it finished, a hosted Manager that cannot start now says so and names the command that finishes the update. It used to say "an update is in progress, retry in a minute" for as long as that state lasted.
- Updated dependencies [4937159]
- Updated dependencies [5bb3c1d]
- Updated dependencies [1575ff8]
- Updated dependencies [965d9fd]
- Updated dependencies [35571ae]
- Updated dependencies [7e2ac3e]
- Updated dependencies [d50e974]
- Updated dependencies [5a54b0d]
- Updated dependencies [0d40c8e]
  - @cotal-ai/connector-core@0.230.0
  - @cotal-ai/cli@0.230.0
  - @cotal-ai/workspace@0.230.0
  - @cotal-ai/manager@0.230.0
  - @cotal-ai/auth@0.230.0
  - @cotal-ai/delivery@0.230.0
  - @cotal-ai/runtime@0.230.0
  - @cotal-ai/registry@0.230.0
  - @cotal-ai/core@0.230.0
  - @cotal-ai/owner-session@0.230.0
  - @cotal-ai/seat@0.230.0

## 0.229.1

### Patch Changes

- 18eb69c: `cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the Manager, the delivery and feedback servers, the workflow engine or the computer service. With an installed extension that adds a command of its own, such as `linear`, they load all of these as before.
- c74c65f: Agent apps shows whether you are signed in to Claude Code again when an older copy of Cotal's own Claude connector is still on the computer. Before this it said "Cotal couldn't check whether you're signed in", and offered no Sign in, until a space had connected with the new version.
- Updated dependencies [4b0d932]
- Updated dependencies [18eb69c]
- Updated dependencies [6b2d7bc]
- Updated dependencies [66d4bb2]
  - @cotal-ai/connector-core@0.229.1
  - @cotal-ai/cli@0.229.1
  - @cotal-ai/auth@0.229.1
  - @cotal-ai/delivery@0.229.1
  - @cotal-ai/manager@0.229.1
  - @cotal-ai/seat@0.229.1
  - @cotal-ai/registry@0.229.1
  - @cotal-ai/runtime@0.229.1
  - @cotal-ai/core@0.229.1
  - @cotal-ai/owner-session@0.229.1
  - @cotal-ai/workspace@0.229.1

## 0.229.0

### Minor Changes

- 7d19386: Claude Code agents start on Windows. Cotal used to launch Claude's terminal there and wait for a startup question that Claude draws differently on Windows, so no agent started in a folder that was new to Claude. A managed agent now runs without that terminal, can start in Ask, Auto-approve edits, Auto or Plan, and sends its permission requests to its owner. It starts in a folder you have trusted in Claude Code. For any other folder the launch says what to do. `--opt seat-mode=interactive` keeps the terminal.
  
  A structured Claude Code session, on Linux too, can now start with a prompt, a once task or a copy of an earlier conversation, and takes turns from workflows. On Linux it can also start with a first command. Its permission mode is read from Claude Code each time you look, and a mode Claude Code does not confirm is no longer shown as set. It joins without the wait of about half a minute that it used to add.

### Patch Changes

- fee27b9: Agent apps with a large download install much faster on Windows. Windows PowerShell kept redrawing a progress bar that nobody sees, which slowed the download itself: Jcode took almost four minutes and now takes a few seconds.
- 028dfe6: On Windows, uninstalling the Cotal app no longer stops with "process … of this installation did not end" when one of the app's own processes was already closing at that moment.
- Updated dependencies [5f0024f]
- Updated dependencies [7d19386]
- Updated dependencies [e6a4673]
  - @cotal-ai/cli@0.229.0
  - @cotal-ai/manager@0.229.0
  - @cotal-ai/seat@0.229.0
  - @cotal-ai/connector-core@0.229.0
  - @cotal-ai/auth@0.229.0
  - @cotal-ai/delivery@0.229.0
  - @cotal-ai/registry@0.229.0
  - @cotal-ai/runtime@0.229.0
  - @cotal-ai/core@0.229.0
  - @cotal-ai/owner-session@0.229.0
  - @cotal-ai/workspace@0.229.0

## 0.228.1

### Patch Changes

- 1917b87: Changes of different agent apps now run side by side in the desktop app's background work: one app can install while another one does, the list still answers meanwhile, and an install no longer depends on the state of the background service. An install, a sign-in or the setup of this computer can be stopped on request, and then the installer, everything it started and its download end at once. A change of the background service waits for one that is already running instead of being refused. On Windows, Claude Code also installs when Cotal was started from PowerShell 7.
- be910f8: A first `cotal up` that is interrupted or times out no longer leaves a space that can never start. The records store used to get its delete protections in a second request. A start that ended before that request left the store without them, and every later `cotal up` stopped with "has a drifted shape". Each authority store now gets its protections in the request that creates it. A space that an earlier release already left this way is still refused.
- 31a84af: The desktop app now accepts its internal commands only from its own main window.
- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.
- 90189a5: macOS and Windows: when Cotal's folder was deleted but its background service stayed registered, setting up this computer works again. Cotal takes the old service over instead of refusing with "already registered", and `cotal daemon uninstall` removes it.
  
  On Windows, installing or updating the app also goes on when either that record or the scheduled task is gone.
- dbcf8d5: On macOS and Linux, `cotal daemon stop --json` now says which step did not complete and whether automatic start is on, off or unknown, as it already did on Windows. The message no longer contains the system command it ran.
- 1865191: The app offers Install for an agent app again on a computer that has not connected since before Cotal 0.182.1. It took the list of installers from a file that is only renewed when a space connects, so Codex, OpenCode and the others said "Not installed" with no button.
- 31e2f61: Stopping the background service now always stops it. It no longer depends on reading which agents are running, on an answer from the service, or on another change that is still running. A service that does not end by itself has its process ended. If the agents of a space may still be running, or automatic start may still be on, the app and `cotal daemon stop` say so. A confirmed Restart or Remove no longer refuses because the agents could not be read or have changed.
- 1300b58: On macOS, `cotal daemon uninstall` no longer ends as unknown with `write ENOTCONN` when the service closes its connection while it stops.
- 2c5f8b8: On Windows, removing, moving or restarting the background service could stop with "timed out connecting" while the service was still ending, and leave its local files behind. The command now keeps waiting until the service has ended.
- 43fc42c: On Windows, an installed agent app is found even right after the computer starts or while it is busy. Cotal reads the account's PATH where Windows keeps it, instead of starting PowerShell and giving up after a second and a half. One PATH entry that is not a full path no longer hides every agent app.
- b8b4446: Checking the background service on Windows is quicker. Every look at its scheduled task read all tasks on the computer through a PowerShell module that can take several seconds to load the first time, and one request looked up to three times. Cotal now asks Windows for its own task only, and looks once where one answer is enough. The desktop app's list of agent apps and its Start, Stop and Restart answer sooner.
- 28f485c: On Windows, stopping an agent no longer fails, or leaves some of its programs running, because one of them started or ended at that moment.
- Updated dependencies [40cb28d]
- Updated dependencies [b6e0bb0]
- Updated dependencies [3cf6e1e]
- Updated dependencies [be910f8]
- Updated dependencies [9aac466]
- Updated dependencies [2c5f8b8]
- Updated dependencies [43fc42c]
- Updated dependencies [28f485c]
  - @cotal-ai/cli@0.228.1
  - @cotal-ai/auth@0.228.1
  - @cotal-ai/core@0.228.1
  - @cotal-ai/connector-core@0.228.1
  - @cotal-ai/delivery@0.228.1
  - @cotal-ai/manager@0.228.1
  - @cotal-ai/registry@0.228.1
  - @cotal-ai/runtime@0.228.1
  - @cotal-ai/workspace@0.228.1
  - @cotal-ai/owner-session@0.228.1
  - @cotal-ai/seat@0.228.1

## 0.228.0

### Patch Changes

- Updated dependencies [ee2389d]
- Updated dependencies [f974793]
  - @cotal-ai/workspace@0.228.0
  - @cotal-ai/manager@0.228.0
  - @cotal-ai/core@0.228.0
  - @cotal-ai/auth@0.228.0
  - @cotal-ai/cli@0.228.0
  - @cotal-ai/delivery@0.228.0
  - @cotal-ai/runtime@0.228.0
  - @cotal-ai/connector-core@0.228.0
  - @cotal-ai/registry@0.228.0
  - @cotal-ai/owner-session@0.228.0
  - @cotal-ai/seat@0.228.0

## 0.227.1

### Patch Changes

- c07a36d: On Windows, `cotal update --self` in the desktop app runs one update. When setup refused, for example because a program from the Cotal folder was still open, the app started the whole update again, with a new download each time, until that program was closed. Now Cotal starts again in the background, and running the command again says what setup did.
- c07a36d: On a Mac with no background service set up, `cotal update --self` in the desktop app finishes as soon as the new version is installed and exits 0. It no longer waits two minutes for a background service that isn't there and then reports the update as not confirmed.
- c07a36d: On a slow computer, `cotal update --self` in the desktop app waits up to a minute for the hidden app it started to finish its own start-up requests. It used to give up after 5 seconds and tell you to finish an app operation that nobody had started.
- 631ca42: On Windows, an automatic update of the desktop app that found a program from the Cotal folder still open downloaded the installer again and restarted the app every ten minutes. It now waits until that program has closed.
- Updated dependencies [4921086]
- Updated dependencies [4921086]
- Updated dependencies [c07a36d]
  - @cotal-ai/connector-core@0.227.1
  - @cotal-ai/cli@0.227.1
  - @cotal-ai/manager@0.227.1
  - @cotal-ai/auth@0.227.1
  - @cotal-ai/delivery@0.227.1
  - @cotal-ai/registry@0.227.1
  - @cotal-ai/runtime@0.227.1
  - @cotal-ai/core@0.227.1
  - @cotal-ai/owner-session@0.227.1
  - @cotal-ai/seat@0.227.1
  - @cotal-ai/workspace@0.227.1

## 0.227.0

### Patch Changes

- 8f0e272: On Windows, Cotal now works with a Claude Code or Codex installed through npm or pnpm. Those installs put a command file on PATH that Cotal could not start, so "Set up chats" and `cotal setup` reported the app as unavailable, the model list could not be read, and Codex agents could not start. Cotal now runs the program behind the command file.
- e8bb18d: On Windows, the skills a Codex agent can use are listed again. Codex starts other programs in the background, and one of them could still be using the temporary folder Cotal deletes after reading the list, so the list was lost. Cotal now ends them first.
- 551ff3d: On Linux, `cotal daemon status`, the update notice and `cotal update --auto` no longer tell you to update Cotal Desktop with an installer. The installed package updates itself, and `cotal update --self` updates it at once.
- e212804: On Linux, the background service and its agent hosts now run from one private copy of a Cotal version. Computers that kept a separate copy for each now use about half the disk space for every new version. On a file system that can clone files, such as Btrfs, the copy takes very little extra space. Copies of earlier versions stay on disk.
- 3dd94b1: On Windows, restoring the connectors saved before an interrupted update now checks who can write every file in the saved copy, not only its folders. If another account can change one, nothing is moved, and the message names the file.
- 67236e2: On Windows, finishing an interrupted update now checks that no other account can write the saved copy it puts back. If one can, the update names the folder and restores nothing.
- d58c180: On a Mac with no background service set up, the desktop app shows a finished update as installed. It no longer waits for a background service that isn't there and then offers Repair for it.
- 7c58647: On Windows, the Cotal app can update while a Claude Code, Claude Desktop or Codex chat is connected. Before, an open chat stopped every update until you closed it. Chats you connected earlier still have to be closed for the first update. After it, the next `cotal` command or agent start moves them over, and new chats stay open from then on. If Cotal can't move your chats over, it tells you why.
- Updated dependencies [8f0e272]
- Updated dependencies [e212804]
- Updated dependencies [3dd94b1]
- Updated dependencies [67236e2]
- Updated dependencies [0ceaf10]
- Updated dependencies [2c9dfc5]
- Updated dependencies [bc8397b]
- Updated dependencies [7c58647]
  - @cotal-ai/connector-core@0.227.0
  - @cotal-ai/workspace@0.227.0
  - @cotal-ai/cli@0.227.0
  - @cotal-ai/core@0.227.0
  - @cotal-ai/auth@0.227.0
  - @cotal-ai/manager@0.227.0
  - @cotal-ai/delivery@0.227.0
  - @cotal-ai/runtime@0.227.0
  - @cotal-ai/registry@0.227.0
  - @cotal-ai/owner-session@0.227.0
  - @cotal-ai/seat@0.227.0

## 0.226.0

### Minor Changes

- 52f1d63: On Windows, running agents keep running when Repair makes this copy of Cotal run the background service. If a space’s agent host can’t keep its agents through the move, Repair still says which agents stop and asks first. On every system, if the background service was stopped when you approved the move and starts again before it, Repair stops nothing and asks you to look at the new plan.

### Patch Changes

- 9cd365f: One damaged space registration no longer stops `cotal daemon service-disconnect` and Cotal Desktop from disconnecting the other spaces on a computer. This started in 0.225.0. Settings → Disconnect leaves out a space whose own registration is damaged, because Cotal can't tell which account it belongs to. Remove on Home still works for it.
- 1344451: On Linux, `cotal daemon status` now gives the command that fixes the problem when the background service can't make its private copy of Cotal because other accounts can write to one of the installed folders. A global install with pnpm 11 sometimes leaves such a folder.
- Updated dependencies [9f4407f]
- Updated dependencies [b559c93]
  - @cotal-ai/core@0.226.0
  - @cotal-ai/cli@0.226.0
  - @cotal-ai/manager@0.226.0
  - @cotal-ai/connector-core@0.226.0
  - @cotal-ai/workspace@0.226.0
  - @cotal-ai/auth@0.226.0
  - @cotal-ai/delivery@0.226.0
  - @cotal-ai/registry@0.226.0
  - @cotal-ai/runtime@0.226.0
  - @cotal-ai/owner-session@0.226.0
  - @cotal-ai/seat@0.226.0

## 0.225.0

### Minor Changes

- b33a1d5: On a Mac, running agents keep running when Repair makes this copy of Cotal run the background service. If a space’s agent host can’t keep its agents through the move, Repair still says which agents stop and asks first.
- 0b42d2a: On Linux, running agents keep running when Repair makes this copy of Cotal run the background service. If a space’s agent host was started by an older version that cannot keep its agents running through the move, or the service has its own systemd override, Repair still says which agents stop and asks first.

### Patch Changes

- f728bdb: Closing the app during an agent app sign-in now ends that sign-in, so other agent app changes no longer wait for it. This starts once the whole background service runs this version. A sign-in that began on an older one still runs until it ends or its time is up.
- 5d7d6be: When Open dashboard can't open the dashboard, Home now says why.
- 67180fe: Settings says when an automatic update couldn't install or finish setup and shows what to do next.
- 4b2969c: Disconnecting this computer from one account no longer lists or stops spaces of another account.
- 2941376: Ending a platform supervisor's assignment while its material is being issued no longer leaves an active generation behind. The issuance is refused, or the end retires what it recorded.
- 2159c65: When Cotal can't confirm that a space's agent host started, the app explains a prolonged wait and lets you know Cotal is still trying.
- ebc614b: If Cotal can't read this computer's record for one account, changes from other accounts still reach this computer.
- a9c2f7b: After you remove the desktop app on macOS or Windows, the `cotal` command it had taken over runs the npm or shell installation again, if that installation is still there. Running the shell installer again while the app is installed no longer reports two installations.
- 5a074dc: Desktop app on macOS and Windows: when the saved update settings are damaged, Settings now says that Cotal isn't installing updates by itself and shows a "Turn on automatic updates" button. Before, it only offered "Check again", which didn't help.
- 78ebed1: On a Mac, `cotal daemon status` now points to `cotal daemon setup` when no background service is set up, and to `cotal daemon start` when it is set up but not running.
- 2159c65: Desktop app on Linux: when the computer's private folder for your account is missing, Cotal now tells you to sign out of the computer and sign in again. Before, it offered a Repair that couldn't work and named a shell setting.
- 1c5d712: On Windows, Cotal says the desktop app runs the background service when it does, instead of naming a command-line install. Repair from another copy can read the app's version while that service is stopped.
- 937f050: On Windows, the next update now removes the backup copy that an interrupted update left behind. Before, these copies stayed on disk.
- cb082b4: Automatic updates can repair a damaged extensions list when Cotal can leave the connector files used by running agents untouched. Cotal keeps the damaged list and tells you to add any lost third-party extensions again.
- f7d8123: On Linux, Cotal can again replace a background service whose program files are gone after the user's service manager was reloaded. Before, `cotal daemon status`, `cotal daemon install` and `cotal update --self` refused with “the loaded systemd unit does not prove the recorded source and command”.
- fee4f08: Before moving the background service to this app, Repair lists the agents it will stop even if the old service is down. It warns you if it can't read the list.
- a3c8c21: An agent that can't start while Cotal is being updated or moved on the computer now says so, and names the installer or Repair as the next step if that stopped partway. Before, it always told you to run the installer again.
- 5d7d6be: Settings shows the app's version while setup is incomplete.
- 2159c65: Settings now shows what the background service says about your account, for example that Cotal Cloud doesn't answer this computer.
- 2159c65: Desktop app on Linux: a slow default terminal no longer delays the app each time it reads its status. Cotal still checks which terminal it can open, but in the background.
- f0423ae: An automatic update that stops now says what stopped it. It used to say it was waiting for agents to stop, even when no agent was running.
- 5d7d6be: On Windows, setup no longer sends you to a terminal when the background service is slow to start.
- 67180fe: Windows Settings offers Install again after an interrupted update and keeps installer diagnostics under Details.
- Updated dependencies [2941376]
- Updated dependencies [257c06e]
- Updated dependencies [cb082b4]
- Updated dependencies [f0423ae]
  - @cotal-ai/auth@0.225.0
  - @cotal-ai/cli@0.225.0
  - @cotal-ai/workspace@0.225.0
  - @cotal-ai/connector-core@0.225.0
  - @cotal-ai/manager@0.225.0
  - @cotal-ai/delivery@0.225.0
  - @cotal-ai/runtime@0.225.0
  - @cotal-ai/registry@0.225.0
  - @cotal-ai/core@0.225.0
  - @cotal-ai/owner-session@0.225.0
  - @cotal-ai/seat@0.225.0

## 0.224.7

### Patch Changes

- ccfecbc: The records of deleted artifact rows no longer stay for good. Each deleted row of the artifact index left a small marker behind, and nothing removed it. The markers now expire after a day, and the delivery daemon gives the markers from before a lifetime too. A new or restored space has the setting for this from the start. In a space that exists already, `cotal up` turns it on when it starts the space's broker, except where it resumes a preserved stop such as `cotal down --preserve-state` makes, and on a running mesh that no service stack manages. Until then a space works as before and its markers stay. A bucket scan also no longer waits for good when the last entry it was to read expires first.
- 1c72562: If a space's address can't be looked up but the internet works, Cotal says it can't reach the space instead of saying the whole computer is offline.
- 4d20356: `cotal daemon status`, `cotal update --auto` and the update notice now say that Cotal Desktop updates its own copy on macOS and Windows. They used to say that automatic updates were off or had no effect there.
- ff3db35: A space with a very long agent list no longer hides the agents of your other spaces, and a space that couldn't start is no longer reported as unreadable agents.
- 38a1f89: Opening a space link while signed in shows the space in the Add picker or explains why it can't be added.
- 38a1f89: When a sign-in service refuses a request, the desktop app explains it without showing terminal flags.
- c1606d0: Removing a space now names the agents it will stop. If the list has changed when Cotal checks it again, nothing is stopped and Cotal asks again.
- 38a1f89: A Windows app update finishes without showing a service restart when no background service was set up.
- Updated dependencies [ccfecbc]
- Updated dependencies [4d20356]
  - @cotal-ai/cli@0.224.7
  - @cotal-ai/core@0.224.7
  - @cotal-ai/delivery@0.224.7
  - @cotal-ai/connector-core@0.224.7
  - @cotal-ai/auth@0.224.7
  - @cotal-ai/manager@0.224.7
  - @cotal-ai/registry@0.224.7
  - @cotal-ai/runtime@0.224.7
  - @cotal-ai/owner-session@0.224.7
  - @cotal-ai/workspace@0.224.7
  - @cotal-ai/seat@0.224.7

## 0.224.6

### Patch Changes

- 8155b0d: When a space's optional approval has expired or was declined, its row now says that the space is still connected. The app also no longer promises to start a space by itself once the space owner allows it; choose Check again.
- 0c2f7e5: `cotal daemon setup --no-input` and `cotal daemon login --no-input` refuse when a person must approve the sign-in, instead of waiting for the approval. When the service is signed out, `cotal daemon setup` names `--cloud` as well as `--idp <url>`.
- 22f083d: When a desktop update fails, Cotal Settings now says in plain words what went wrong and that nothing was installed, instead of showing an internal error.
- 3e2e6bb: A space stays connected more reliably over a slow network. Renewing its credentials now has 30 seconds instead of 10.
- 6d074e1: The list of who started an agent, which is stored on the agent's row, is now checked by one shared rule instead of two copies. For these stored rows, what is accepted and what is refused stays the same. `parseAgentStartChain` in `@cotal-ai/core` now also takes `undefined` as the agent ID, for a row that records none.
- dded2ab: Repair now waits for another change to the background service instead of telling you to reinstall Cotal, and Settings no longer calls a running service stopped.
- ee56490: A space connects sooner over a poor network. When the connection a start uses goes silent or becomes very slow, the start now moves to a new one instead of waiting on the old one.
- Updated dependencies [3e2e6bb]
- Updated dependencies [6d074e1]
- Updated dependencies [ee56490]
  - @cotal-ai/manager@0.224.6
  - @cotal-ai/auth@0.224.6
  - @cotal-ai/core@0.224.6
  - @cotal-ai/connector-core@0.224.6
  - @cotal-ai/cli@0.224.6
  - @cotal-ai/delivery@0.224.6
  - @cotal-ai/registry@0.224.6
  - @cotal-ai/runtime@0.224.6
  - @cotal-ai/owner-session@0.224.6
  - @cotal-ai/workspace@0.224.6
  - @cotal-ai/seat@0.224.6

## 0.224.5

### Patch Changes

- a071967: On Linux, Cotal no longer trusts an update record that says a check for updates reached the install step. A check never gets that far, so the record is damaged, and Cotal says it couldn’t check.
- 98ec88b: The background service can help you sign in to Codex with a browser on another device. This requires Codex 0.118.0 or later and device sign-in enabled in your ChatGPT security settings.
- e44289b: A credential's recorded source is accepted only in the three forms the protocol allows: the root on its own, a chain of handles with none twice, or one session. A mixed or repeated chain, such as the root together with a session, is now refused when the credential is recorded and when the record is read. No released version writes such a chain.
- 4206024: The desktop app on Linux now tells a screen reader what changes, such as an install that starts or fails. The web view it uses on Linux sends a screen reader nothing for these messages, so they were silent. The window now sends them itself. This was heard with Orca 50 on Ubuntu 26.04. Orca 46, which Ubuntu 24.04 has, receives them but does not speak them.
- 6a7e96e: On Linux app packages, Settings now says what the updater is missing on your computer and what you can do about it. It also says that updates are paused when automatic updates are off.
- deebdb6: On Linux app packages, `cotal update --check` and `cotal update --self` now say when installs are paused and name the command an administrator runs to resume them. With `--json`, the result has it as `installs`.
- 74d35e0: `cotal stop`, `cotal input` and `cotal attach` answer correctly in three cases they got wrong. When the manager's answer to the name lookup is lost, the command now says the request was not sent and exits 2; `stop` and `input` exited 3, as if something might have happened. An agent that was renamed is found by the name the roster shows. With `--on <instance>`, the command takes the agent that manager runs, even when an agent elsewhere shows the same name.
- 396c91c: Running agents remain manageable after a hosted Manager update when their original launch used imperative connector options.
  
  Released-seat adoption keeps authority, identity, privacy, integrity and ACL checks, but defers launch-option completeness until a process relaunch is requested. The machine daemon names any seat that is still awaiting adoption in its local warning.
- 3228023: Sign out in the desktop app shows a spinner while it checks which agents are running.
- Updated dependencies [a071967]
- Updated dependencies [98ec88b]
- Updated dependencies [e44289b]
- Updated dependencies [deebdb6]
- Updated dependencies [74d35e0]
- Updated dependencies [396c91c]
  - @cotal-ai/cli@0.224.5
  - @cotal-ai/core@0.224.5
  - @cotal-ai/workspace@0.224.5
  - @cotal-ai/auth@0.224.5
  - @cotal-ai/manager@0.224.5
  - @cotal-ai/connector-core@0.224.5
  - @cotal-ai/delivery@0.224.5
  - @cotal-ai/registry@0.224.5
  - @cotal-ai/runtime@0.224.5
  - @cotal-ai/owner-session@0.224.5
  - @cotal-ai/seat@0.224.5

## 0.224.4

### Patch Changes

- e97c8aa: While an agent app waits for you to sign in, Cotal Desktop no longer shows the long sign-in link. It tells you to choose Open sign-in page if the page didn’t open. Pressing Agent apps in the sidebar now takes you from an app’s own page back to the list.
- 119027d: The desktop app shows **Open sign-in page** for Claude Code again while its sign-in waits. If nobody finishes an agent app's sign-in within 10 minutes, the app says so.
- b9b62cc: On Linux app packages, Settings now says why an update was refused: the computer’s package settings blocked that version, automatic updates were off, or Cotal couldn’t confirm the result of an earlier update. It used to say only that the update didn’t start.
- 5ab7bea: In the desktop app, screen readers hear a message again when you repeat the action that caused it, such as copying the approval code twice.
  
  The **Copy** button beside the sign-in code has its icon again after it said "Copied".
- e7f23dc: When Cotal can't open some of its own files, the desktop app now shows which ones and asks before it restores access. Your agents, spaces and sign-in stay as they are.
- 8a068bd: In the desktop app, keyboard focus stays in the Background service settings when Restart or Remove disappears after a service check.
- 7b710b4: Cotal Desktop and `cotal daemon status` now show when agents are still running without a Manager on Linux.
- 77a7125: On Linux, Cotal Desktop also finds programs on the PATH that Bash adds for a terminal. If a login startup file hands over to another program before Cotal can read PATH, the app explains how to adjust that startup file.
- Updated dependencies [c7deb32]
  - @cotal-ai/runtime@0.224.4
  - @cotal-ai/manager@0.224.4
  - @cotal-ai/connector-core@0.224.4
  - @cotal-ai/auth@0.224.4
  - @cotal-ai/cli@0.224.4
  - @cotal-ai/delivery@0.224.4
  - @cotal-ai/registry@0.224.4
  - @cotal-ai/core@0.224.4
  - @cotal-ai/owner-session@0.224.4
  - @cotal-ai/seat@0.224.4
  - @cotal-ai/workspace@0.224.4

## 0.224.3

### Patch Changes

- d1556c8: A space comes online on a connection where the sign-in service answers slowly. A Manager's start gave up when its sign-in proof took longer than 30 seconds, and the next start began again from nothing. It now waits up to 50 seconds. Any other request that asks for a proof still starts with the default of 30 seconds, and `COTAL_IDP_TIMEOUT_MS` still sets both.
- 8dacbe6: Before you sign out, Cotal shows which running agents will stop, in the desktop app and with `cotal logout`, and names any space it couldn’t check. If your account or the running agents change after that, nothing is stopped or signed out, and Cotal asks you to review the list again. If the desktop app can’t read the files it needs for sign-out, it offers to sign out on this computer only, with its own review.
- Updated dependencies [464d1f0]
- Updated dependencies [d1556c8]
- Updated dependencies [8dacbe6]
  - @cotal-ai/core@0.224.3
  - @cotal-ai/auth@0.224.3
  - @cotal-ai/manager@0.224.3
  - @cotal-ai/connector-core@0.224.3
  - @cotal-ai/cli@0.224.3
  - @cotal-ai/delivery@0.224.3
  - @cotal-ai/registry@0.224.3
  - @cotal-ai/runtime@0.224.3
  - @cotal-ai/owner-session@0.224.3
  - @cotal-ai/workspace@0.224.3
  - @cotal-ai/seat@0.224.3

## 0.224.2

### Patch Changes

- 72700c6: A space's start no longer ends because one display text was slow to save. The Manager now puts that text in its first roster record instead of writing it separately.
- Updated dependencies [72700c6]
  - @cotal-ai/manager@0.224.2
  - @cotal-ai/connector-core@0.224.2
  - @cotal-ai/auth@0.224.2
  - @cotal-ai/cli@0.224.2
  - @cotal-ai/delivery@0.224.2
  - @cotal-ai/registry@0.224.2
  - @cotal-ai/runtime@0.224.2
  - @cotal-ai/core@0.224.2
  - @cotal-ai/owner-session@0.224.2
  - @cotal-ai/seat@0.224.2
  - @cotal-ai/workspace@0.224.2

## 0.224.1

### Patch Changes

- 5717720: A computer on a connection that stalls now and then connects to its spaces sooner. At each start the Manager reads its contracts from the space, and one read that got no answer in time ended the whole start, so the next one began again. It now asks again, and starts no further attempt after a minute. A read that fails for another reason is not asked again.
- 9560344: A computer on a slow connection no longer drops out of its spaces because its Manager is restarted over and over. The background service stops a start that shows no progress for 90 seconds, but it did not recognise the Manager's progress lines, because each one starts with the time. So it stopped every start after 90 seconds, however far it had come, and the next one began again. It now counts those lines, and a start that keeps making progress is left to finish. A start that shows nothing new for 90 seconds is still stopped.
- Updated dependencies [5717720]
- Updated dependencies [9560344]
  - @cotal-ai/core@0.224.1
  - @cotal-ai/manager@0.224.1
  - @cotal-ai/connector-core@0.224.1
  - @cotal-ai/auth@0.224.1
  - @cotal-ai/cli@0.224.1
  - @cotal-ai/delivery@0.224.1
  - @cotal-ai/registry@0.224.1
  - @cotal-ai/runtime@0.224.1
  - @cotal-ai/owner-session@0.224.1
  - @cotal-ai/workspace@0.224.1
  - @cotal-ai/seat@0.224.1

## 0.224.0

### Minor Changes

- 7e0bb8b: The `artifacts` endpoint runs a command only for the member that published it, as the broker states it. Each space that serves files gets a second NATS account for the requests. Agents and their credentials do not change. A space that already serves files on a broker started by `cotal up` needs `cotal down`, then `cotal up --serve artifacts`, once after the update: until then files are not served, and everything else is. A standalone broker on the full account resolver takes the account while it runs. **A root that holds no system signing seed, as one created before 0.97 may, stops serving files: registering ends the credentials issued before, which it cannot do.** On a broker with one space, `cotal down`, then `cotal up --rotate-sys --serve artifacts` gives it one. Earlier full backups cannot be restored after that rotation, so take a new `cotal backup`. The broker has to be nats-server 2.12.6 or later. A host that writes the broker's configuration itself calls `requestAccountFor` and preloads the account it returns, and gives `bootstrapDaemonEndpoint` the system signing seed. An earlier release still serves the space, without this check.

### Patch Changes

- Updated dependencies [7e0bb8b]
  - @cotal-ai/core@0.224.0
  - @cotal-ai/workspace@0.224.0
  - @cotal-ai/delivery@0.224.0
  - @cotal-ai/manager@0.224.0
  - @cotal-ai/cli@0.224.0
  - @cotal-ai/connector-core@0.224.0
  - @cotal-ai/auth@0.224.0
  - @cotal-ai/registry@0.224.0
  - @cotal-ai/runtime@0.224.0
  - @cotal-ai/owner-session@0.224.0
  - @cotal-ai/seat@0.224.0

## 0.223.1

### Patch Changes

- Updated dependencies [b4603d0]
  - @cotal-ai/manager@0.223.1
  - @cotal-ai/connector-core@0.223.1
  - @cotal-ai/auth@0.223.1
  - @cotal-ai/cli@0.223.1
  - @cotal-ai/delivery@0.223.1
  - @cotal-ai/registry@0.223.1
  - @cotal-ai/runtime@0.223.1
  - @cotal-ai/core@0.223.1
  - @cotal-ai/owner-session@0.223.1
  - @cotal-ai/seat@0.223.1
  - @cotal-ai/workspace@0.223.1

## 0.223.0

### Patch Changes

- 954a856: On Linux, `cotal daemon uninstall` now says what to do when the daemon folder is still there but empty: run `cotal daemon install`, then uninstall again.
- 5d7782c: After `cotal space delete`, `cotal history`, `cotal who` and `cotal channel members` say that the space's streams are gone and that `cotal up` creates them again, with the code `TARGET_UNAVAILABLE` and exit 2, as `cotal send` does. They used to answer `stream not found`, and on an open space `cotal who` showed an empty roster.
- a52d68e: When Cotal starts again on a computer that joined a space by signing in, it now resumes that computer's own interrupted workflows, also while another computer has a workflow running in the same space. Before, the other computer's workflow made the whole check fail, and nothing was resumed.
- 5875ecb: A computer on a slow connection reconnects to its space sooner, for example just after it wakes from sleep. At each start the Manager reads every credential row it has kept, and it said nothing while it read. The background service took a slow read for a hung start and stopped it after 90 seconds, so the next start began the read again. The Manager now reports how many rows it has read, and the background service lets a read that keeps moving finish. A read that receives nothing for 90 seconds is still stopped.
- 87fef98: An agent's session uses less memory for the messages it remembers to match replies. It keeps a short excerpt of up to 1,024 messages waiting for an answer and of up to 1,024 it sent. Each excerpt used to hold the whole received message, or many small pieces of the sent one. With 8 KiB messages, a full session now keeps about 0.7 MB for both instead of about 12 MB. The excerpts read the same.
- Updated dependencies [ce8cd2e]
- Updated dependencies [5d7782c]
- Updated dependencies [1e6ed18]
- Updated dependencies [81f374e]
- Updated dependencies [5875ecb]
- Updated dependencies [87fef98]
- Updated dependencies [050b614]
  - @cotal-ai/core@0.223.0
  - @cotal-ai/delivery@0.223.0
  - @cotal-ai/connector-core@0.223.0
  - @cotal-ai/cli@0.223.0
  - @cotal-ai/workspace@0.223.0
  - @cotal-ai/auth@0.223.0
  - @cotal-ai/manager@0.223.0
  - @cotal-ai/registry@0.223.0
  - @cotal-ai/runtime@0.223.0
  - @cotal-ai/owner-session@0.223.0
  - @cotal-ai/seat@0.223.0

## 0.222.0

### Patch Changes

- 2156ac9: `cotal service stop <name> --instance <id> --abandon-stop <request-id> --yes` gives up a stop that a manager started on its own never confirmed, for example because it was killed while stopping. Before, `start`, `stop`, `restart` and `remove` all refused that manager with no command to recover it. Each refusal now names the request ID and this command. It refuses while the manager or the command that sent the stop still runs, and warns that the stop's outcome is not confirmed.
- e696ffc: If an agent app's installer, sign-in or status command cannot start, Cotal reports the failure and keeps the background service running. An installer download that cannot start is reported right away.
- be40e0a: Two messages now show the command to run in backticks, like every other message: the one for a saved MCP server that this computer does not allow, and the one for a restore whose preserved store has plugin channels switched on.
- 24256a2: On Linux, uninstall can remove a verified background service after its daemon folder has been deleted, as the dry run already indicated.
- 231adf2: When an agent's name is still reserved after its despawn, a refused spawn now quotes the latest attempt to free it, and the manager logs why that attempt failed. Before, an attempt that failed before it reached the sign-in service left no trace, and the refusal kept quoting the first attempt's error.
- 43b2afc: The sign-in service's one-minute cleanup no longer schedules another read of every unexpired sign-in record. It schedules one more read of a record it has checked, after that record has expired. Before, each unexpired record cost one broker read a minute.
- 8c56440: On Linux app packages, `cotal update --check` again says the update may have changed Cotal when the run it followed was recorded as an install. In 0.221.0 it only said it couldn’t check for updates.
- e24d4d5: On RPM systems with DNF4, Cotal Settings now explains that automatic updates aren’t available instead of offering an update that cannot start.
- abbf8d2: When a space refuses this computer's Manager, the next step now fits the refusal. Before, every HTTP 403 told you to ask the space owner for the `supervise` scope, also when you already had it. A Manager registered to another member of the space now tells you to sign in with the account that registered it. Any other refusal tells you to ask the space owner for help with it. When a Manager starts, the manager authority names a missing scope or another member's instance in a typed `refusal` field, so the advice never depends on the wording. The field is optional. A refusal without it, such as one from a space that has not been updated yet, gets the general advice.
- dc7e582: On Linux, `cotal daemon` commands and the desktop app refuse to use a default daemon folder that is a symbolic link. A broken link there does not count as a missing folder.
- 0695e12: A manager on a slow link now switches its busy connections to a renewed credential. Before, a connection that always had a request in flight never took the new credential, logged a line about it every 6 seconds, and was closed by the broker when the old one expired. The manager now holds new requests briefly after a busy try, lets those in flight finish, and then reconnects. A held request keeps its own timeout, and fails unsent if that runs out first. Tries that fail in a row for the same reason log it once, with the connection's duty and, when it is busy, how many requests were in flight. The sweep of elapsed turns also runs one pass at a time, so passes no longer pile up on a slow link.
- ebaec0a: A host's first start after an update revokes its superseded credential rows with one request for each row. Before, it read every row a second time, although it had just read the whole set, so a host with thousands of old rows took about twice as many requests on a slow link. A row that changes in between is still read again before it is revoked.
- 9867c27: A manager started on its own no longer stays stuck in `stopping` when the terminal or service that ran it, such as launchd, is killed after the manager confirmed its stop. `cotal manager start`, `cotal manager stop` and `cotal service remove` now read the manager's own stop receipt, record the stop and continue, including for a manager an earlier release left stuck. A stop the manager never confirmed is still refused.
- 890024b: A workflow turn whose answer was never saved now ends. When an agent answered in time but the manager restarted, or its save was refused, before the answer was recorded, the turn stayed pending for good: the manager read it again every 5 seconds, and every later manager with the same ID picked it up. The agent can still retry for five minutes past the deadline. After that the manager records the turn as `uncertain`, with the reason, and stops reading it. A run sees the catchable `L4003`.
- 4dc7753: `watch --json`, `history --follow --json` and `channel members --follow --json` now end their stream when they are refused before they start, for example while another command holds the space catalog. They write an `error` record and then an `end` record with reason `setup-failed`, as documented. Before, they wrote one JSON object that belongs to commands without a stream, so a program that reads the records never saw the end. The exit code stays the same.
- Updated dependencies [2156ac9]
- Updated dependencies [2250445]
- Updated dependencies [07c140d]
- Updated dependencies [bd6e946]
- Updated dependencies [be40e0a]
- Updated dependencies [77493eb]
- Updated dependencies [231adf2]
- Updated dependencies [43b2afc]
- Updated dependencies [8c56440]
- Updated dependencies [abbf8d2]
- Updated dependencies [fea3f61]
- Updated dependencies [34a1a54]
- Updated dependencies [0695e12]
- Updated dependencies [f4f48df]
- Updated dependencies [2403f74]
- Updated dependencies [ebaec0a]
- Updated dependencies [9867c27]
- Updated dependencies [890024b]
- Updated dependencies [4dc7753]
- Updated dependencies [64524c3]
  - @cotal-ai/cli@0.222.0
  - @cotal-ai/manager@0.222.0
  - @cotal-ai/delivery@0.222.0
  - @cotal-ai/workspace@0.222.0
  - @cotal-ai/core@0.222.0
  - @cotal-ai/auth@0.222.0
  - @cotal-ai/seat@0.222.0
  - @cotal-ai/runtime@0.222.0
  - @cotal-ai/connector-core@0.222.0
  - @cotal-ai/registry@0.222.0
  - @cotal-ai/owner-session@0.222.0

## 0.221.0

### Patch Changes

- 927dcc8: On Linux and macOS, a stalled agent app installer download no longer keeps Cotal waiting after the installer stops: Cotal gives the download one more second, then stops it. If the installer timed out, was stopped because the app that asked for it closed, or finished before the download did, Cotal reports the installer's own result instead of a failed download.
- 1f105c0: On Linux app packages, Cotal now says when it can confirm an interrupted update stopped before installing. If it can’t rule out changes to your installation, the result stays unconfirmed.
- Updated dependencies [d9fa219]
- Updated dependencies [a2182a8]
  - @cotal-ai/connector-core@0.221.0
  - @cotal-ai/auth@0.221.0
  - @cotal-ai/manager@0.221.0
  - @cotal-ai/cli@0.221.0
  - @cotal-ai/delivery@0.221.0
  - @cotal-ai/registry@0.221.0
  - @cotal-ai/runtime@0.221.0
  - @cotal-ai/core@0.221.0
  - @cotal-ai/owner-session@0.221.0
  - @cotal-ai/seat@0.221.0
  - @cotal-ai/workspace@0.221.0

## 0.220.0

### Patch Changes

- 13b985c: When an agent app's installer, update, removal, sign-in or version read is stopped by its time limit or a cancel, Cotal no longer waits without limit for that command's output to close: once the command has exited, it waits at most one more second for the output to close, then goes on with the output it has read. If Cotal had already seen the command exit when the limit or cancel came, nothing is stopped, Cotal reports the command's own exit, and a process it started keeps running, even if it keeps writing output; the version read Cotal makes for an app's row, for example, ends one second after its limit and still shows the version the command printed. A command whose exit Cotal has not seen yet when its time limit or a cancel comes, for example while the background service is busy, is still stopped, even if it had already exited. Cotal then reports a time limit as one, and a cancelled sign-in as cancelled unless its login exited with code 0. Sign-in checks and the Manager's app version list also stop waiting for output within one second once the time limit has passed and the command has exited. If Cotal had already seen the command exit when the time limit arrived, it uses that answer. Otherwise, Cotal shows sign-in as unknown or leaves the version unreported. On Windows, the installer that replaces an older standalone Codex runs its own way and is unchanged. On Linux and macOS, Cotal still waits for an installer's download to end before it reports how the installer went.
- cb77252: On Linux, `cotal daemon install` can restore the background service's record after its daemon folder was deleted or emptied while the service kept running, and `cotal daemon install --dry-run` reports that it would. An emptied folder used to be refused. A daemon folder counts as lost when it is absent or empty, or holds only an entry at its repair lock's path that the lock would take over; anything else is refused, by both. The real install used to set a daemon folder this account can't list to 0700 and go on, except at mode 000 or with an unfinished service change, where the two commands refused it with different errors. Now both refuse it with the same error, leave it as it is, and give the command to fix it. A daemon folder owned by another account is refused by both, too. The dry run reads the daemon folder once, and the real install reads it once to refuse early and once to decide, and checks it again under its lock, each time through a handle that doesn't follow a link, so every decision comes from one read. The real install sets the folder to 0700 only once it has decided to go ahead or to wait for the lock, and if that changed the mode, a refusal after that says so. This doesn't stop another process from changing the folder during an install: the install refuses a change it sees, by the folder's identity and the names in it, and doesn't see one made after its last read.
- 77d9aaa: Cotal can now say that it couldn't confirm this computer's access to a space, and that it is trying again, while the agent host there keeps running. Stop and Open in Terminal then explain why they cannot reach the running agent.
- 511f51f: On Linux app packages, `cotal update --check` now says it couldn’t check for updates when the check result is unknown. The exit code stays 3.
- 6d1a9a0: The Linux install docs now say what to do when a deb or rpm from before the system updater can't update itself: install the newest package once by hand. If that package has the updater, later updates install automatically by default. The docs also say how to turn automatic installs off, and that RPM systems need DNF5.
- 2fe3196: On Linux, `cotal daemon install --dry-run` now accounts for the permissions that a real install would set on the default daemon folder when the background service is already installed. The preview leaves the folder's permissions unchanged.
- Updated dependencies [511f51f]
- Updated dependencies [1f37847]
- Updated dependencies [49f2d19]
- Updated dependencies [57572ef]
- Updated dependencies [52c5bf2]
- Updated dependencies [4fd3bac]
  - @cotal-ai/cli@0.220.0
  - @cotal-ai/workspace@0.220.0
  - @cotal-ai/manager@0.220.0
  - @cotal-ai/auth@0.220.0
  - @cotal-ai/core@0.220.0
  - @cotal-ai/delivery@0.220.0
  - @cotal-ai/runtime@0.220.0
  - @cotal-ai/connector-core@0.220.0
  - @cotal-ai/registry@0.220.0
  - @cotal-ai/owner-session@0.220.0
  - @cotal-ai/seat@0.220.0

## 0.219.1

### Patch Changes

- 8b61765: In the desktop app's Agent apps, a sign-in that the background service runs and names now shows a Cancel button on the app's row and on its own page while it waits for the browser. A sign-in the app runs itself shows no Cancel. When the background service can't cancel it, the app says "This background service can't cancel a sign-in. The sign-in ends when you finish it in your browser, or when it times out."
- d794ac6: Make full backups work while plugin channels are switched on. They include the plugin history and its delivery checkpoint. Registry-only backups are refused unless both switch records read as off, and restoring plugin history remains unsupported.
- d794ac6: Let `history clear` and `clean history` run while plugin channels are switched on. They purge ordinary chat and keep plugin channel history.
- d794ac6: Let `history limit` change limits while plugin channels are switched on. The limits of plugin channel posts stay as they are, and reading limits in that state is refused by name.
- 3d15cb1: On Linux, an update that stops before it installs anything now says so instead of saying it may have changed the installed version. The system updater records its own end when its wait for the updater's lock runs out, when it is stopped, or when a step fails before the install stage, and the app and `cotal update` report "The update didn't start: the updater's lock stayed held." or "The update stopped before installing. It didn't change the installed Cotal." (exit 5), or for a check "Cotal couldn't check for updates.". A run that never recorded its end is still reported as unconfirmed.
- d794ac6: Say why a restore is refused over plugin channels. This covers a backup carrying plugin history, on a space with authentication a preserved store with plugin channels switched on, and a restored store whose server record is on or whose client record is not absent or off. All answer `UNSUPPORTED`. This includes a full restore that was accepted before: one whose restored server record is not on while its client record is on, malformed or deleted is now refused, with reason `plugin-channels-restore-artifact`. `@cotal-ai/core` now exports `readPluginChannelRouteProjection`.
- d794ac6: Let `space delete` remove a space while plugin channels are switched on. It deletes the plugin channel history with the other streams, and in static mode an unreadable plugin channel record now refuses with its cause.
- Updated dependencies [d794ac6]
- Updated dependencies [c2fdbad]
- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
- Updated dependencies [9daecd7]
- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
  - @cotal-ai/core@0.219.1
  - @cotal-ai/cli@0.219.1
  - @cotal-ai/connector-core@0.219.1
  - @cotal-ai/auth@0.219.1
  - @cotal-ai/delivery@0.219.1
  - @cotal-ai/manager@0.219.1
  - @cotal-ai/registry@0.219.1
  - @cotal-ai/runtime@0.219.1
  - @cotal-ai/owner-session@0.219.1
  - @cotal-ai/workspace@0.219.1
  - @cotal-ai/seat@0.219.1

## 0.219.0

### Patch Changes

- 28bca63: The background service can now cancel an agent app's sign-in that is waiting for the browser. It names each sign-in when it starts, and a cancel naming that sign-in stops the app's own login and answers whether it was cancelled or had already finished, or that it doesn't know that sign-in, because it never started it or no longer remembers it. A cancel for another sign-in stops nothing.
  
  An agent app's installer, its Codex replacement, its update or removal, its sign-in or its version read that exits by itself, while a process it started still holds its output, now reports how it exited once that output closes. Until now, if that process held the output past the time limit, the run was reported as timed out, and a version read showed no version. A process in another session that never closes the output still keeps the run waiting, as before.
- 1e6a93f: The coding skills now separate a refused step, a step with an unknown outcome and a real hold, and say what to do in each case.
  
  This note names what changed. The skills hold the full rules.
  
  - **Confirmed refusal** (Unblock Work): fix the missing prerequisite, or authorize a reroute of work that has not started, within its existing scope. A reroute adds no access and does not get around a denied permission.
  - **Unknown outcome** (Unblock Work): the retry rule is unchanged. Retry only on definitive nonexecution or documented server-side idempotent replay of the same key and payload; otherwise hold and record the outcome as unknown, and fence a second writer.
  - **Actual hold** (Unblock Work): read its current source and scope. It stops the action it covers and whatever depends on it, no longer the whole lane. Production gates are holds.
  - **Pickup** (Orchestrate Coding): count a lane as picked up only on evidence from the intended worker: its receipt, or its first expected step in the run. A sent assignment or accepted turn is not pickup. If pickup is not proven before the dispatch turn ends, it becomes the first checkpoint and the wake checks it.
  - **Closing** (Orchestrate Coding): close a lane only with a terminal workflow outcome and the exact artifact or verdict, including the revision it covers.
  - **Next wake** (Orchestrate Coding and Unblock Work): in any harness, read the wake back. It must be active and next fire in time for the checkpoint; an expired or disabled wake covers nothing. If coverage cannot be confirmed, record the gap and hand it to a named owner who can cover it.
  - **Cleanup** (all 17 skills): the reminder is one paragraph with the same duties. Cleaning up anything else no longer needed now applies after finished work too, not only after a failure or cancellation.
- f0b985b: On Linux, when the desktop app reads the background service's status and no service is running, the reply now says no service is set up, but only when there is no service record, no service unit file and no unit by that name known to the user's service manager, and no service change holds its lock or has left an unfinished record. It takes no lock. It asks the service manager and then checks the service's locks and files, twice, so a service that Cotal sets up, or is setting up, before the last of those checks is not reported missing. A unit that only the service manager knows, added outside Cotal after the last question to it, is not seen.
- f0b985b: On Linux, after an update on a computer where no background service is set up, the desktop app shows the update as installed instead of waiting for the background service to restart. A service that is set up but not running still shows the restart wait.
- Updated dependencies [9756b6a]
- Updated dependencies [2a3eb42]
- Updated dependencies [695599c]
- Updated dependencies [36573cf]
- Updated dependencies [8a68caf]
- Updated dependencies [1f58e59]
- Updated dependencies [1e6a93f]
- Updated dependencies [075b33c]
  - @cotal-ai/auth@0.219.0
  - @cotal-ai/connector-core@0.219.0
  - @cotal-ai/core@0.219.0
  - @cotal-ai/workspace@0.219.0
  - @cotal-ai/cli@0.219.0
  - @cotal-ai/manager@0.219.0
  - @cotal-ai/delivery@0.219.0
  - @cotal-ai/registry@0.219.0
  - @cotal-ai/runtime@0.219.0
  - @cotal-ai/owner-session@0.219.0
  - @cotal-ai/seat@0.219.0

## 0.218.0

### Patch Changes

- 9b38286: In the desktop app's Agent apps, while another app installs, updates, signs in or sets up chats, each other app's action now says on its row what it is waiting for. That action can still be pressed: a click, Enter or Space says why it waits and starts nothing.
- 2ec602e: Builds the desktop app again. The Windows desktop build of 0.217.0 stopped at a check of the bundled skill files.
- 5eab8a7: On Linux, only root can open the app's system updater install lock now, so other users on the computer can no longer hold it to stall updates. An existing lock file, whoever owned it, is made root's and narrowed the next time the updater runs, and so is one that an updater from before this change creates while the new one starts. Someone who opened it before the updater narrowed it, even while that run was starting, can keep holding it until they close it or the computer restarts. After that, no other user can open it. This holds while the updater's folder is root's and closed to other users, as the app creates it. If something other than a regular file is at the lock's path, or the lock can't be made root's own, the updater stops there: no update starts and no setting changes.
- 4c258b9: On Linux with the `.deb` package, an update now waits up to five minutes when another software update is running. If that update is still running, this update stops without installing, says so, and doesn't pause later updates.
- 8097574: Cotal can update and remove declared agent apps through the enrolled account's background service.
  
  Updates and removals use only maker procedures cached with the connector. Cotal records its own verified installs before allowing removal and checks the resulting state and version after every change.
- Updated dependencies [66c2638]
- Updated dependencies [d71a2aa]
- Updated dependencies [8097574]
- Updated dependencies [290141e]
  - @cotal-ai/auth@0.218.0
  - @cotal-ai/connector-core@0.218.0
  - @cotal-ai/core@0.218.0
  - @cotal-ai/workspace@0.218.0
  - @cotal-ai/cli@0.218.0
  - @cotal-ai/manager@0.218.0
  - @cotal-ai/delivery@0.218.0
  - @cotal-ai/registry@0.218.0
  - @cotal-ai/runtime@0.218.0
  - @cotal-ai/owner-session@0.218.0
  - @cotal-ai/seat@0.218.0

## 0.217.0

### Patch Changes

- 5e9f997: On Linux, the update summary in Settings now changes as soon as you turn Install updates automatically on or off, instead of keeping the old sentence until the next check. A check that was already running when you turned it on or off no longer puts the old setting back, and an answer from the updater that doesn't match what you chose shows that the change couldn't be confirmed instead of saying it was saved.
- 45fd344: On Linux, `cotal update` can now report that an update didn't run because another software update was running. It reads the system updater's new run result, busy, as a failure that changed nothing and says "Another software update was running, so Cotal didn’t update.". The updater does not write it yet; a later change makes it wait for the package lock and write it when the lock stays held.
- 45fd344: On Linux, the app can now show that an update didn't run because another software update was running. It reads a new run result, busy, and says "Another software update was running, so Cotal didn’t update.", with no administrator install offered. The updater does not write it yet; a later change makes it wait for the package lock and write it when the lock stays held.
- Updated dependencies [22d0396]
- Updated dependencies [23c821e]
- Updated dependencies [45fd344]
- Updated dependencies [6ff131c]
- Updated dependencies [4bc06aa]
  - @cotal-ai/core@0.217.0
  - @cotal-ai/connector-core@0.217.0
  - @cotal-ai/workspace@0.217.0
  - @cotal-ai/manager@0.217.0
  - @cotal-ai/cli@0.217.0
  - @cotal-ai/auth@0.217.0
  - @cotal-ai/delivery@0.217.0
  - @cotal-ai/registry@0.217.0
  - @cotal-ai/runtime@0.217.0
  - @cotal-ai/owner-session@0.217.0
  - @cotal-ai/seat@0.217.0

## 0.216.0

### Patch Changes

- 0814377: On a Linux app package, `cotal update` now reads the updater's run files whole, so a run file the system hands over in parts reads as the whole file. Each run file and the last-installed record go through one read bounded at 4096 bytes. The command says installs are paused only when the reported run was refused for that reason or the last-installed record is damaged.
- Updated dependencies [0814377]
- Updated dependencies [e870dff]
  - @cotal-ai/cli@0.216.0
  - @cotal-ai/auth@0.216.0
  - @cotal-ai/connector-core@0.216.0
  - @cotal-ai/manager@0.216.0
  - @cotal-ai/delivery@0.216.0
  - @cotal-ai/registry@0.216.0
  - @cotal-ai/runtime@0.216.0
  - @cotal-ai/core@0.216.0
  - @cotal-ai/owner-session@0.216.0
  - @cotal-ai/seat@0.216.0
  - @cotal-ai/workspace@0.216.0

## 0.215.0

### Minor Changes

- de45726: On a signed-in space, only you can read and answer the prompts of a chat you connected yourself, on
  every harness, and a Claude plan reaches Cloud as a card you can approve or send back when Cotal's
  command mod is connected at the moment Claude asks (Claude Code 2.1.330 or later). A personally
  connected conversation's agent refuses `prompts`, `prompt` and `prompt-answer` from a grantee with
  `permission-denied`; an agent Cotal launched still serves a grantee. The rule is chosen by the code
  path that builds the agent, never by the wire: the new `promptAnswerers` option of
  `openAgentEndpoint` and `MeshAgent`, which `personalAgentOptions()` sets for the Codex, OpenCode,
  Hermes and Pi gateway, the Claude Code `cotal_connect` host and the MCP-only host. The transcript of
  such a chat still follows the space's event grants, and the docs say so. Owner-only holds where the
  mesh authenticates callers; on an open mesh the authority word is self-asserted.
  
  `ExitPlanMode` opens a `plan` prompt with the plan Claude injected: approve allows the call with
  Claude's own input as `updatedInput`, and keep planning denies it with the required note as Claude's
  message. The card opens when the command mod is connected at the moment Claude asks; the command
  feed and the plan card read the mod's reported version with one parser that accepts only an exact
  release at or above 2.1.330. A card already open stays answerable while Claude's request is waiting,
  also if the mod disconnects. When no card opens, Cotal makes no decision on the plan and Claude handles
  it as it would without Cotal. A handoff receipt proves neither that Claude left plan mode nor that the
  plan ran.
  
  A `PostToolBatch` no longer settles any prompt, because a tool name and input cannot tell one
  request from another, so the `batch` input of the Claude prompt module is removed: an answered prompt
  settles `unconfirmed` and is never shown as withdrawn.
  
  A reader receives:
  - `promptOutcomeLabel(state)`, whose words say only what each outcome carries (`withdrawn` reads
    "Closed with no answer from Cotal.");
  - `SessionState.promptsUnreachable`: the prompts that were open or sent when the session lost the
    agent's prompts. Every later valid reply from their own runtime updates them. Their `why` is
    `unreachable` after a presence gap or an `unavailable` answer, and `replaced` once presence shows
    another runtime ("Cotal's connection to this agent was replaced."). Neither claims a restart or an
    exit;
  - `SessionState.promptsClosed`: the prompts whose outcome the session knows, with their outcome words,
    so a known outcome is never hidden;
  - an `answer()` receipt whose `current` is filled only while presence still shows the runtime that
    answered.
  
  A linked Keep planning note is counted in code points, as the desk counts it, so a note the desk
  accepts is no longer cut off by the hook's own length check.
  
  Migration for readers of `@cotal-ai/owner-session` built on an earlier snapshot of this change: the
  exported `PROMPT_STOPPED_LABEL` is removed, and the kept row's `why: "stopped"` is now `"replaced"`.
  Use `PROMPT_REPLACED_LABEL` for the label, and test `why === "replaced"`. The field is
  `promptsUnreachable` (not `promptsStopped`), and `stopped()` on `PromptList` is `unreachable()`.
- 844b05d: The Linux app's system updater no longer installs again while it cannot confirm whether its last install finished: it pauses until an administrator installs the update. The plain install, and the scheduled run while automatic installs are on, refuse `unresolved` and change nothing. A check, and the scheduled run while automatic installs are off, still report what is available: a newer version, or that the installed one is the newest. The administrator install continues only while no earlier run is active and the install lock is free, and a hold or a pin still stops it; its verified install ends the pause. On RPM, when the installed version is already the newest, the administrator install can't reinstall it, so the update stays paused until a newer version is published. A version that changed, or cannot be read, just before the install now ends the run as failed instead of leaving it running. `cotal update` reads an install as proven only through the updater's last-installed record, as the app does, and its unconfirmed sentence says the install may have changed the installed Cotal. The app says the updates are paused and offers Install as administrator, and offers it too when it can't read the updater's record.
- ef57b3a: On Windows, an update that keeps your running agents going no longer lets a new agent start in their Manager until the update finishes.
  
  The background service asks each hosted Manager to hold new seats, all at once, before it stops. A Manager that cannot is named and the update keeps today's refusal. The next service releases the hold when it adopts the Managers. If setup stops partway, a new agent is refused with a sentence that says the update didn't finish and to run the installer again.
- 1aac9f0: On Windows, setup can now keep your running agents going while it updates Cotal. It does this when none of your agents' programs run from the Cotal installation. Otherwise it still asks you to stop your agents and choose Retry. Claude Code agents still need to be stopped for now, because their Cotal tools run from the installation.

### Patch Changes

- e43f92c: On a Linux app package, `cotal update` now tells a damaged last-installed record apart from one it could not read. When the run it reports ended installed and the record is damaged with automatic installs on, it says the updates are paused, as the app does; otherwise, and when it cannot read the record at all, it still says it couldn't confirm whether the update finished (exit 3). Either way, and when the updater refuses because installs are paused, it names how an administrator installs: `cotal update --self` while automatic installs are off, otherwise `systemctl start cotal-package-update@admin-install.service`.
- 615c787: On a Linux desktop package with its system updater, `cotal update --self` and `cotal update --check` now run that updater and report its result.
  
  The update starts the install unit the machine's automatic-install setting picks, or none when the setting cannot be read, and joins an update already running. The result comes from the worker's run record, and a run that cannot be confirmed exits 3. A Linux app runtime without the system updater still refuses `--self`.
- b9eeaaf: On Linux, Settings no longer says automatic updates are paused in the moment after an update installs and before the updater finishes recording it. While the updater is still running that install, Settings shows it as installing.
- 73a9d89: On Linux, Settings now shows the updater's reason when an update fails, such as "Cotal couldn’t verify the update.", instead of "Cotal couldn’t check the updater.".
- a8b87b0: On RPM systems, the Linux package updater no longer writes to `/var/log/dnf5.log`. Each DNF5 call it makes, the version check included, logs to the run's own temporary folder, which is removed when the run ends.
- 564c3a2: `cotal update` run right after a package manager installed a newer Cotal now waits for the background
  service to finish moving itself to that version, instead of stopping on the service's refusal. The
  running service activates a newly installed version on its own, and while it switches its worker it
  answers every request that would change something with `the daemon worker is changing or unavailable;
  the request was not started`. One shared wait now covers every update-path request to the service: it
  prints `machine daemon: waiting for the background service to finish switching versions` once, repeats
  the request, which the refusal says was never started, and after 120 seconds reports that the service
  is still switching, with what its status says about the pending generation and `cotal daemon status`
  as the next step. The rollback fence keeps its own thirty-second deadline. Every other refusal,
  including a held seat and an activation already in progress, behaves as before.
- Updated dependencies [d751603]
- Updated dependencies [9c0b435]
- Updated dependencies [5b65223]
- Updated dependencies [90bf2de]
- Updated dependencies [2aa2b3f]
- Updated dependencies [b9387be]
- Updated dependencies [de45726]
- Updated dependencies [34d947c]
- Updated dependencies [0455e35]
- Updated dependencies [e43f92c]
- Updated dependencies [615c787]
- Updated dependencies [844b05d]
- Updated dependencies [27823df]
- Updated dependencies [b03dc27]
- Updated dependencies [41c1410]
- Updated dependencies [1166461]
- Updated dependencies [ef57b3a]
  - @cotal-ai/core@0.215.0
  - @cotal-ai/auth@0.215.0
  - @cotal-ai/workspace@0.215.0
  - @cotal-ai/manager@0.215.0
  - @cotal-ai/connector-core@0.215.0
  - @cotal-ai/cli@0.215.0
  - @cotal-ai/owner-session@0.215.0
  - @cotal-ai/delivery@0.215.0
  - @cotal-ai/registry@0.215.0
  - @cotal-ai/runtime@0.215.0
  - @cotal-ai/seat@0.215.0

## 0.214.0

### Patch Changes

- Updated dependencies [51ed929]
- Updated dependencies [987541f]
  - @cotal-ai/connector-core@0.214.0
  - @cotal-ai/core@0.214.0
  - @cotal-ai/cli@0.214.0
  - @cotal-ai/manager@0.214.0
  - @cotal-ai/auth@0.214.0
  - @cotal-ai/delivery@0.214.0
  - @cotal-ai/registry@0.214.0
  - @cotal-ai/runtime@0.214.0
  - @cotal-ai/owner-session@0.214.0
  - @cotal-ai/workspace@0.214.0
  - @cotal-ai/seat@0.214.0

## 0.213.2

### Patch Changes

- Updated dependencies [f1b7f41]
- Updated dependencies [d72df61]
  - @cotal-ai/core@0.213.2
  - @cotal-ai/connector-core@0.213.2
  - @cotal-ai/auth@0.213.2
  - @cotal-ai/cli@0.213.2
  - @cotal-ai/delivery@0.213.2
  - @cotal-ai/manager@0.213.2
  - @cotal-ai/registry@0.213.2
  - @cotal-ai/runtime@0.213.2
  - @cotal-ai/owner-session@0.213.2
  - @cotal-ai/workspace@0.213.2
  - @cotal-ai/seat@0.213.2

## 0.213.1

### Patch Changes

- Updated dependencies [384f3c5]
- Updated dependencies [39bc23e]
- Updated dependencies [8f5e1a6]
  - @cotal-ai/manager@0.213.1
  - @cotal-ai/core@0.213.1
  - @cotal-ai/connector-core@0.213.1
  - @cotal-ai/auth@0.213.1
  - @cotal-ai/cli@0.213.1
  - @cotal-ai/delivery@0.213.1
  - @cotal-ai/registry@0.213.1
  - @cotal-ai/runtime@0.213.1
  - @cotal-ai/owner-session@0.213.1
  - @cotal-ai/workspace@0.213.1
  - @cotal-ai/seat@0.213.1

## 0.213.0

### Patch Changes

- eabfac8: Restoring an interrupted update after the installer replaced the installed package now refreshes the restored descriptor for the new manifest, so the updater no longer locks out with "its recorded launch route changed". A timestamp-only touch of `package.json` also keeps a healthy retained selection on macOS.
- Updated dependencies [19f280f]
- Updated dependencies [dac9ca7]
- Updated dependencies [04b545b]
- Updated dependencies [8f95890]
- Updated dependencies [45a5a0b]
- Updated dependencies [f8873a2]
  - @cotal-ai/auth@0.213.0
  - @cotal-ai/core@0.213.0
  - @cotal-ai/connector-core@0.213.0
  - @cotal-ai/cli@0.213.0
  - @cotal-ai/manager@0.213.0
  - @cotal-ai/delivery@0.213.0
  - @cotal-ai/registry@0.213.0
  - @cotal-ai/runtime@0.213.0
  - @cotal-ai/owner-session@0.213.0
  - @cotal-ai/workspace@0.213.0
  - @cotal-ai/seat@0.213.0

## 0.212.0

### Patch Changes

- Updated dependencies [beeea77]
- Updated dependencies [1a9cc3c]
- Updated dependencies [6fef5ff]
- Updated dependencies [05252ef]
  - @cotal-ai/core@0.212.0
  - @cotal-ai/connector-core@0.212.0
  - @cotal-ai/registry@0.212.0
  - @cotal-ai/auth@0.212.0
  - @cotal-ai/manager@0.212.0
  - @cotal-ai/cli@0.212.0
  - @cotal-ai/delivery@0.212.0
  - @cotal-ai/runtime@0.212.0
  - @cotal-ai/owner-session@0.212.0
  - @cotal-ai/workspace@0.212.0
  - @cotal-ai/seat@0.212.0

## 0.211.3

### Patch Changes

- Updated dependencies [933fd47]
  - @cotal-ai/registry@0.211.3
  - @cotal-ai/core@0.211.3
  - @cotal-ai/connector-core@0.211.3
  - @cotal-ai/auth@0.211.3
  - @cotal-ai/cli@0.211.3
  - @cotal-ai/delivery@0.211.3
  - @cotal-ai/manager@0.211.3
  - @cotal-ai/runtime@0.211.3
  - @cotal-ai/owner-session@0.211.3
  - @cotal-ai/workspace@0.211.3
  - @cotal-ai/seat@0.211.3

## 0.211.2

### Patch Changes

- Updated dependencies [c6bea2f]
- Updated dependencies [98a28ff]
- Updated dependencies [41a52a1]
- Updated dependencies [0eff7a2]
- Updated dependencies [3eb96a9]
- Updated dependencies [d62340c]
- Updated dependencies [3955078]
- Updated dependencies [3fc07ff]
  - @cotal-ai/core@0.211.2
  - @cotal-ai/auth@0.211.2
  - @cotal-ai/registry@0.211.2
  - @cotal-ai/manager@0.211.2
  - @cotal-ai/connector-core@0.211.2
  - @cotal-ai/cli@0.211.2
  - @cotal-ai/delivery@0.211.2
  - @cotal-ai/runtime@0.211.2
  - @cotal-ai/owner-session@0.211.2
  - @cotal-ai/workspace@0.211.2
  - @cotal-ai/seat@0.211.2

## 0.211.1

### Patch Changes

- Updated dependencies [54de184]
- Updated dependencies [8566bf0]
- Updated dependencies [f88b090]
  - @cotal-ai/connector-core@0.211.1
  - @cotal-ai/auth@0.211.1
  - @cotal-ai/manager@0.211.1
  - @cotal-ai/cli@0.211.1
  - @cotal-ai/delivery@0.211.1
  - @cotal-ai/registry@0.211.1
  - @cotal-ai/runtime@0.211.1
  - @cotal-ai/core@0.211.1
  - @cotal-ai/owner-session@0.211.1
  - @cotal-ai/seat@0.211.1
  - @cotal-ai/workspace@0.211.1

## 0.211.0

### Minor Changes

- 7b751e3: A viewer can now see when an agent compacts its context inside a running turn. The Claude Code and OpenCode 2.x connectors publish a `cotal.context.compaction` event with an attempt id and a phase of `started`, `completed`, `failed` or `skipped`, and the reason `auto` or `manual` where the app says which. The value is closed: it never carries the summary, the instructions, error text or token counts, and a producer refuses anything else. Claude Code publishes from the plugin's `session.compact` hook for automatic compactions and from the structured seat's compaction status. A compaction between turns publishes nothing. `cotal console` and the dashboard's raw frame text print a plain line for each phase.

### Patch Changes

- Updated dependencies [0a87edb]
- Updated dependencies [7b751e3]
- Updated dependencies [7a4c1be]
- Updated dependencies [7f2c599]
- Updated dependencies [dbe4a19]
- Updated dependencies [573ea32]
- Updated dependencies [60c6820]
- Updated dependencies [e7f2c9f]
- Updated dependencies [0ff4704]
- Updated dependencies [09374e6]
  - @cotal-ai/core@0.211.0
  - @cotal-ai/auth@0.211.0
  - @cotal-ai/connector-core@0.211.0
  - @cotal-ai/cli@0.211.0
  - @cotal-ai/workspace@0.211.0
  - @cotal-ai/owner-session@0.211.0
  - @cotal-ai/delivery@0.211.0
  - @cotal-ai/manager@0.211.0
  - @cotal-ai/registry@0.211.0
  - @cotal-ai/runtime@0.211.0
  - @cotal-ai/seat@0.211.0

## 0.210.0

### Minor Changes

- 773f5f9: A computer's owner can use the dedicated `agent-apps` scope to read installed harness versions from its hosted Manager. The read checks the running service and does not check sign-in or change any applications.
- 696e30b: An agent has one start chain, set at the first launch of its permanent ID and copied unchanged to any later lifecycle; it is found by permanent ID, never by alias, and stays readable after lifecycles end, an alias is reused or the identity is revoked. Only a linker whose own non-empty launch chain lies within that chain, or a launch with no starting entity for an agent whose chain is empty, may link a later lifecycle of an agent that has a chain; an agent with no chain is relinked only while policy is not enabled; no link is made while the agent's current lifecycle has a live row, or to a lifecycle another agent's identity already names; and a chain is never repaired. A run's starter entity is resolved once when the run is admitted, from the identity link of the caller's lifecycle before its ledger row kind, and recorded on the admission as the new optional `starter`, so a run's helpers carry its agent and that agent's chain after the agent restarts. A reader that predates `starter` refuses an admission carrying it. A forbid reached through a start chain tests its subject-side conditions on the matched entity.

### Patch Changes

- f08f3ef: Include retained plugin history and its delivery checkpoint in full backups after switch-off. Registry-only backups still omit messages. Restoring plugin history remains unsupported.
- 6966f9e: Name chat history in the offline clear preview. Clearing chat leaves retained plugin posts in place, while the space deletion preview counts them.
- 3585401: Tell local operators when plugin history remains after clearing chat. Show that its limits are unavailable while plugin channels are off.
- 90f8423: Verify the selected CLI generation before moving a hosted Manager with custodied seats. A staged update can leave npm listing the previous version.
- Updated dependencies [7b4ee24]
- Updated dependencies [f08f3ef]
- Updated dependencies [8251589]
- Updated dependencies [23e1b2d]
- Updated dependencies [97b7847]
- Updated dependencies [6966f9e]
- Updated dependencies [773f5f9]
- Updated dependencies [b32d6a9]
- Updated dependencies [2265111]
- Updated dependencies [558e21b]
- Updated dependencies [029e593]
- Updated dependencies [b7d4322]
- Updated dependencies [3ced3c3]
- Updated dependencies [205cac2]
- Updated dependencies [99e8919]
- Updated dependencies [3585401]
- Updated dependencies [e62870e]
- Updated dependencies [97eb66a]
- Updated dependencies [73f6480]
- Updated dependencies [8723500]
- Updated dependencies [6b7aa46]
- Updated dependencies [0b354cb]
- Updated dependencies [5c12727]
- Updated dependencies [3c38fe9]
- Updated dependencies [6f3b144]
- Updated dependencies [a6f92a0]
- Updated dependencies [1e4db78]
- Updated dependencies [82ba090]
- Updated dependencies [935e7d2]
- Updated dependencies [a2cc2ef]
- Updated dependencies [512a84d]
  - @cotal-ai/core@0.210.0
  - @cotal-ai/auth@0.210.0
  - @cotal-ai/cli@0.210.0
  - @cotal-ai/connector-core@0.210.0
  - @cotal-ai/manager@0.210.0
  - @cotal-ai/owner-session@0.210.0
  - @cotal-ai/workspace@0.210.0
  - @cotal-ai/delivery@0.210.0
  - @cotal-ai/registry@0.210.0
  - @cotal-ai/runtime@0.210.0
  - @cotal-ai/seat@0.210.0

## 0.209.0

### Patch Changes

- Updated dependencies [10cf0e7]
  - @cotal-ai/core@0.209.0
  - @cotal-ai/manager@0.209.0
  - @cotal-ai/connector-core@0.209.0
  - @cotal-ai/auth@0.209.0
  - @cotal-ai/cli@0.209.0
  - @cotal-ai/delivery@0.209.0
  - @cotal-ai/registry@0.209.0
  - @cotal-ai/runtime@0.209.0
  - @cotal-ai/owner-session@0.209.0
  - @cotal-ai/workspace@0.209.0
  - @cotal-ai/seat@0.209.0

## 0.208.0

### Minor Changes

- aa5e018: Specify access rules in terms of entities. Every subject, object, writer and start-chain entry is an entity whose kind's behavior comes from one kind registry, so a new kind such as software adds a row rather than a new rule shape. The registry names whom an acting entity acts for and who owns it, so a member's or agent's own rules never reach a person, and only a space-wide rule may select people. A launched agent records one start chain of acting entities; once policy is enabled, a child whose spawner has no permanent agent ID or no chain is refused, and a live agent without a chain cannot connect or exchange. No entity other than a space owner can lift a forbid that applies to it, including by editing a tag the forbid reads. A cut on one agent may also be written by anyone in that agent's start chain or by a holder of the new manage right, which space owners hold and grant. It is removed or read only by its author, the author's starters, an agent author's owner acting as a person or a space owner acting as a person, and only while that caller could still cut the agent.
- 2e4e7d2: Specify how tags and access rules grant or forbid access and how the server applies changes to live connections. Rules can match any value of a tag category, the start of a value, or a value the subject and object share, and a set write replaces a category's value in one step. The auth callout's 65,024-byte credential gate now refuses some credentials that earlier rules admitted.

### Patch Changes

- c33422f: Agent apps in the desktop app can set up your own chats in an installed app that offers it, with the same setup `cotal setup` runs. Open the app's detail and choose Set up chats; the app shows the result from the app's own status check.
- 813ce4a: Adding a space no longer says Cotal couldn't confirm it while the add is still running. The Check again row appears only once the add has ended without a confirmed result.
- a9168b0: Desktop can set up chats for apps it finds outside the background service’s search path. The setup check and plugin commands use the same search path as Agent apps.
- 9f52385: - Home keeps space messages readable when you resize the window. Unfinished removals appear under Spaces to review. You can add a removed space again from Space to connect.
  - Update progress no longer makes a starting space look connected.
  - In Agent apps, Check again keeps your place when you use the keyboard.
  - Open Running to see agents in your spaces, stop an agent or open its terminal. Folder paths keep their space as the clock changes.
  - Settings asks you to review a restart or removal again if the background service changes before you confirm.
- 418301b: The update message now explains that Cotal refreshes the Pi extension installed by setup and links to the separate instructions for manual copies.
- d58caa7: When the config folder is a symlink, the first connector install now gives npm the physical paths. This prevents a later update from reinstalling every built-in because the lock points to a retired copy.
- 3f28695: The npm package and the desktop app ship the Cotal docs data once instead of twice, which makes them about 2.5 MB smaller. The seed checks the bytes of each file against a digest recorded when the package is built, and writes the bytes it checked.
- a2754cf: `cotal update --self` now updates the Cotal desktop app on macOS and Windows instead of refusing. It starts the same update as the app's Update button, with or without the app window open, and two callers at once join one update. It prints each step and reports success only once the background service runs the new version, and an update that stops early or is not confirmed exits with 3. On Windows it reports that the installer took over, and the next run reports the result setup recorded. On Linux the app packages have no updater, so the command refuses and names the package manager.
- Updated dependencies [c33422f]
- Updated dependencies [1c0b6a9]
- Updated dependencies [2dfb6eb]
- Updated dependencies [a9168b0]
- Updated dependencies [6d6298a]
- Updated dependencies [ba56fe0]
- Updated dependencies [83685e7]
- Updated dependencies [9d53c6a]
- Updated dependencies [418301b]
- Updated dependencies [df67df5]
- Updated dependencies [3321862]
- Updated dependencies [2dfb6eb]
- Updated dependencies [d58caa7]
- Updated dependencies [de14fc6]
- Updated dependencies [3f28695]
- Updated dependencies [a2754cf]
  - @cotal-ai/cli@0.208.0
  - @cotal-ai/auth@0.208.0
  - @cotal-ai/core@0.208.0
  - @cotal-ai/connector-core@0.208.0
  - @cotal-ai/manager@0.208.0
  - @cotal-ai/workspace@0.208.0
  - @cotal-ai/delivery@0.208.0
  - @cotal-ai/registry@0.208.0
  - @cotal-ai/runtime@0.208.0
  - @cotal-ai/owner-session@0.208.0
  - @cotal-ai/seat@0.208.0

## 0.207.0

### Patch Changes

- c6c1288: When an app asks you to sign in after installation, Cotal now tells you to open your browser instead of saying the app is still installing.
- bc298a6: An agent app's Install or Sign in button in the desktop app names and acts for the app as the latest list describes it, after its title, install source or package changes.
- 49955d0: On Windows, Agent apps retires Codex's replace prompt or failed update when a newer list shows the copy the update chose, or a verification waiting in another folder. The row then shows that state and its action.
- f8fc9c6: After a Codex update in Agent apps, the next check shows Codex as it is now, with Install, Check again or Try again when one is needed.
- e516e1d: When an agent app install or sign-in fails while another app's setup is open in the desktop app, that setup shows a short notice with a button to open the failed app's setup.
- 60ace2c: In the desktop app, a failed agent app install or sign-in leaves the app's row when a newer list drops that app or holds another package under its name.
- 8d6653e: After a failed install or sign-in, an agent app's row follows the next list. Once the list says the app is installed, signed in, missing or waiting on a Codex update to verify, the row shows that state and its action. Try again stays while the list still offers the same action.
- 0c6d976: In the desktop app, Fix in Connection on Agent apps opens Connection with the reason Cotal can't manage agent apps and Repair. When the reason is another copy of Cotal, it first checks which copy runs the background service, and says this computer is connected when this copy runs it.
- 575409c: While an agent app installs, the desktop app's progress line names the app being installed.
- 41984c7: In the desktop app's Agent apps panel, a success notice such as "pi is installed." or "Claude Code is ready." stays tied to the app it names, by name and package. A list that shows another package under that name clears the notice, and it stays cleared when the first package returns.
- be7dfe1: When an install finds another copy of Cotal running the background service, Agent apps stops saying the app is installed once a newer list shows it missing, absent or replaced. The notice about the other copy stays.
- 35701a4: In the desktop app, a sign-in that succeeds before the background service has picked up that app's install reads as signed in with the pickup pending, not as ready. A pending pickup belongs to the app it was recorded for, by name and package: a list that shows that app gone, missing or under another package ends it, and so does an install that replaces it or hands the service to another copy.
- 005374c: Agent apps keeps an installation's progress and its sign-in instructions visible while Cotal updates the background service.
- 5f65bf6: In Agent apps, select any app to see its setup and available actions. Installed apps no longer show as ready when Cotal can’t check sign-in.
- c8814d6: In the desktop app, a sign-in that finishes with the app signed out, or with a sign-in state Cotal cannot read, is announced to a screen reader and shown on another app's open setup.
- 8f1c413: The background service now reports an unknown sign-in state when it cannot check an agent app's account. A failed status command alone no longer means signed out. The Claude Code check excludes the provider variables listed by its connector.
- 6df5ff9: In the desktop app's Agent apps panel, when one install's outcome is unknown while the background service waits on an earlier install, Check again shows the service's wait for the earlier install in its current words.
- 6bbc3be: A hosted Manager whose seats are all asleep hands its active workflows over to the updated runtime when it moves.
- 5d2768d: Under systemd, an automatic update whose updater is ended by a signal or by a kill for lack of memory, with nothing recorded by the updater, is not counted as a failed attempt and is tried again after an hour.
- 54b1997: An automatic update that stops on a refusal only a person can clear, such as a damaged mesh record, a permission problem or an unsupported installation, is counted as a failed attempt. The next attempt comes after an hour, and after two failures for the same release automatic installation waits for a newer release or a manual update. The count is kept under systemd and under launchd. Once the update has begun its checks, any other stop that records nothing is tried again after a minute and is not counted. A release that npm's date filter excludes is retried after an hour and is not counted. A manual update is never delayed by these records.
- 5cd8aaf: An automatic update that is refused because the install location cannot be written is tried again after an hour, so a computer whose folder permissions are fixed gets its updates back without a manual update. A computer whose update record an earlier release marked as never to be tried again is tried once on its first check and then follows the same hour.
- 7203267: A hosted Manager that holds custodied seats or sleeping seats moves onto an updated runtime together with its active workflows, without ending a seat or losing workflow progress.
  
  The machine daemon checks the replacement's installed entry and its sign-in before it releases anything. Custodied seats are released to the replacement, which adopts them and retries in the background. An active workflow is handed over between two effects and resumes on the replacement at its next step.
- 544d66d: A request to the background service can ask for its final result to be acknowledged. The connection that sent it confirms the result after reading it, and the service's status counts the requests that await that confirmation and the ones that ended without it. The service does not serve the handoff request.
- bf73aef: The background service and the desktop bridge report update activation as closed state words. A frame's `generation.state` is one of preparing, switching, retry-pending, attempt-failed or worker-restarting and carries no raw diagnostic text. On Linux, the bridge reports not-confirmed when the versions differ and the host gave no state, and `serviceActivationPending` is reported separately on every platform. A failed-closed recovery stays attempt-failed until a restart, a reverted install clears the earlier failure, and a worker that only disconnected is not reported as worker-restarting.
- 6d80ece: The background service's request parser accepts the handoff request and the acknowledgement of a final result, and refuses an acknowledgement on a read. The service answers both requests, and any request that asks for an acknowledgement, as not served.
- 59ee56f: The background service gives the connection that holds it for a stop or restart a token that no other reader receives. The hold's reply carries the full service status.
- 6c381a9: If the background service stays on an older version after an update, Cotal now waits at least ten minutes before trying again automatically.
- ad151d8: While the app's automatic setup of the background service is between attempts, Home and Settings read 'Checking the background service…'.
- 65e095d: In the desktop app, Settings and the Restart and Remove questions say how many agents keep running while the background service is stopped, and say so when Cotal could not check.
- 362b6cb: A desktop window opened while Windows setup is running shows that setup's result once setup ends, and never acts on a result it learned that way. While a later setup runs, the window says the update is in progress.
- 2eb83f3: Cotal now flushes its private records, such as sign-in and update state files, to disk when it saves them, so a power cut right after a save is less likely to leave one empty or missing.
- b257cf6: A foreground `cotal up --user-auth` starts its auth service again when that service stops by itself. A later `cotal up` starts it again when it finds the service ended by itself beside a running broker and delivery. The foreground up waits longer between tries and makes up to 5 tries in 10 minutes, and only while the broker and delivery are running and no stop is pending. If the service stops again after the 5th try, the foreground up says so, exits 5, and makes no further try for 10 minutes. A stop you request is never undone.
- 59d7787: After an update, a hosted Manager that has no agents and is running a workflow moves to the installed version, when the Manager that is running is from the version that carries this change or a later one. New steps are held while it moves, a step that is already running finishes first, and the workflow carries on from its last recorded step.
- 86f12d9: An app that accepts pending results can ask its own installation to bring an older background service to the app’s version. This request does not select a space. The result names the reason if the switch is pending or another installation owns the service.
- 468a21c: In a source checkout, `cotal update` cuts a local legacy Manager over at a turn boundary under a bounded hold, keeps its seats and resumes them on the replacement Manager, and leaves the Manager on its current version with every hold lifted when the cap is reached.
- 6611555: A local sign-out of a space whose hosted Manager record names no instance reports that the registration may stay at the space authority.
- fc88dbe: An interrupted update's recovery takes the connector seed lock and the extension writer before it rewrites the update record, so the record is left alone while a process of the failed update is writing connectors. A command that arrives while the recovery is running completes after the recovery.
- 6611555: Removing a space whose hosted Manager record names no instance asks the space to remove the registration of the instance the Manager identity file names, or, when that file is absent, the instance the background service holds for that Manager. The removal completes when the space reports the registration removed or already absent.
- bb13bb7: A preserved resume refuses a retained agent that has no recorded identity, and a resume document whose agent inventory cannot be read, before it restores or claims anything.
- 1632d62: The desktop app keeps an agent and its controls visible when it returns on the next refresh. The running count excludes exited agents and duplicates, and keyboard focus moves to the heading when a control disappears.
- 505f3cb: In a source checkout, `cotal update` reads a built-in connector as current when its installed files match the files npm selects for packing from the connector's source folder, and reinstalls it otherwise. If npm cannot be run there, it reinstalls. The check of a published install does not change.
- f1a1d65: In a source checkout, the offline repair of `cotal update --self` and the same-generation automatic connector reconcile read a built-in connector as current when its installed files match the files npm selects for packing from the connector's source folder, and do not reinstall it. The check of a published install does not change.
- 7ad4db5: The desktop app's Restart and Stop confirmations say that work in progress can be interrupted and that some agents may lose their conversation history.
- 7ad4db5: The Stop and Restart confirmations open with their question and buttons in view, and a list taller than the window keeps its question at the top.
- c815282: In the desktop app's Settings, cancelling a restart or remove question keeps the list of agents the question showed when an earlier read of the background service answers around it. The service status and held agents from that read are kept, and a read that says the service cannot be managed is shown as it is.
- 9b610e6: Cancelling the desktop app's Remove background service question returns focus to the Remove button.
- aa6aa8f: The desktop app's Remove background service confirmation opens with its question and buttons in view, also when a changed list asks again.
- 02e3afe: After Remove, the desktop app's Settings says only that the background service is removed.
- 265bca6: In the desktop app's Settings, after a restart succeeds, the background service shows Checking the background service… and offers no new Restart, Remove or Stop until a read made after the restart answers, and an answer to an older read is not shown.
- da2bc90: Desktop Settings now says the latest version is unknown when the updater has no check time. A completed check still shows the result and time.
- f7ea066: After sign-in, Desktop reports an agent app as ready for the background service only when the service confirms it can use that app. If confirmation is pending, Desktop says so and points to Check again when available.
- 84257aa: A stopped background service reports how many agents a custodian holds for it, and Remove asks before it removes a service that holds any.
  
  The count comes from a bounded, read-only look at the custody store, and it reads unknown, never a lower number, when anything cannot be read or the count passes 120.
- 470ab2c: The machine daemon sends no workflow gate request to a hosted Manager on 0.206.0, which does not know that request, and does not mark such a Manager as stopping for it.
- 842f78d: A `cotal up` that continues an interrupted resume or restore refuses a resume document whose agent inventory cannot be used, before it starts anything.
- 4c57363: Recovering an interrupted update no longer waits on another update that holds npm's global update lock while it holds the update closure lock. Recovery now takes the global lock first and the closure lock second, the same order every other update uses, so two updates can no longer wait on each other until a timeout.
- 06cefc6: On Windows, a setup that starts while another setup is running leaves that setup's result and message alone and reports its own reason. A setup that could not create its lock says "Cotal couldn't start setup. No files were replaced."
- Updated dependencies [85792b6]
- Updated dependencies [a2bd344]
- Updated dependencies [ed93c35]
- Updated dependencies [f13a693]
- Updated dependencies [3ebb9b0]
- Updated dependencies [54b1997]
- Updated dependencies [5cd8aaf]
- Updated dependencies [468a21c]
- Updated dependencies [bdb42dd]
- Updated dependencies [34053f8]
- Updated dependencies [bcab779]
- Updated dependencies [8f40ec2]
- Updated dependencies [4d562ac]
- Updated dependencies [7203267]
- Updated dependencies [3aecfad]
- Updated dependencies [ed93c35]
- Updated dependencies [2eb83f3]
- Updated dependencies [1f4d102]
- Updated dependencies [1f4d102]
- Updated dependencies [1f4d102]
- Updated dependencies [ba24fcd]
- Updated dependencies [2e29a61]
- Updated dependencies [d3239b7]
- Updated dependencies [f09ab1c]
- Updated dependencies [468a21c]
- Updated dependencies [e1332fa]
- Updated dependencies [4545803]
- Updated dependencies [3c54541]
- Updated dependencies [3c54541]
- Updated dependencies [0fd8187]
- Updated dependencies [c41bdc4]
- Updated dependencies [d4176af]
- Updated dependencies [286727a]
- Updated dependencies [3c54541]
- Updated dependencies [2f0ad18]
- Updated dependencies [fc88dbe]
- Updated dependencies [dd97371]
- Updated dependencies [462f37c]
- Updated dependencies [13b2d8f]
- Updated dependencies [bb13bb7]
- Updated dependencies [6c22fe6]
- Updated dependencies [abfc6d7]
- Updated dependencies [abfc6d7]
- Updated dependencies [505f3cb]
- Updated dependencies [f1a1d65]
- Updated dependencies [b8b8fe5]
- Updated dependencies [bd30212]
- Updated dependencies [97c112d]
- Updated dependencies [84257aa]
- Updated dependencies [842f78d]
- Updated dependencies [4c57363]
  - @cotal-ai/auth@0.207.0
  - @cotal-ai/manager@0.207.0
  - @cotal-ai/runtime@0.207.0
  - @cotal-ai/connector-core@0.207.0
  - @cotal-ai/core@0.207.0
  - @cotal-ai/cli@0.207.0
  - @cotal-ai/workspace@0.207.0
  - @cotal-ai/seat@0.207.0
  - @cotal-ai/owner-session@0.207.0
  - @cotal-ai/delivery@0.207.0
  - @cotal-ai/registry@0.207.0

## 0.206.0

### Minor Changes

- 719af3c: A steer on a Claude Code seat no longer says its words were delivered while they sit in the plugin's own list, and a steer whose turn is stopped before the next tool call now reads refused, with its words still readable. The agent answers `unavailable` with outcome `unknown` and a `steer-state` detail whose state is `pending`, frees the hand-over slot, and keeps the key. A repeat under the key then reads `delivered` once Claude Code accepted the words as a row for the turn's next request, which is all Claude Code reports, `refused` with `failed-precondition` when the turn ended first, and `unknown` when the seat cannot tell, never `delivered`. At most 5 steers wait this way at once.
  
  Each steer is now an item of the read-back store from its hand-over, `taken` until it settles, with its words as the preview, so a page that follows `sent` sees the change when the store's `seq` moves and needs no second request. The command mod parks a `settle` request for each queued steer and answers it when Claude Code accepted the words or the turn ended without them. The owner session reads `pending` as `taken`; a reader built before this change reads that state as no state and shows the steer as lost.
  
  An agent's `agentEndpoint` presence gains the optional words `steerReach` (`next-request` or `tool-boundary`) and `steerAs` (`user` or `note`), shown only while it serves `steer` and its connector can say. The Claude Code seat shows `tool-boundary` and `note`; Codex shows neither. No command, schema or digest of the `agent` cluster changes.

### Patch Changes

- e9283da: After you install an app or sign in, Agent apps keeps the new status even if an earlier check finishes late.
- 938f1c3: Agent apps now clears outdated Ready and Installed notices after a new check.
- b3e9869: After an update, Cotal says it’s checking the background service instead of announcing a restart before the first check finishes.
- 5a4ce7b: On macOS, clicking Remove next to a space did nothing. Cotal now asks for confirmation in the app before removing a space from this computer.
- be616c7: After an update, Cotal no longer repeats setup when another copy of Cotal runs the background service.
- c992538: After an update, Home and Settings now say ‘Your agents keep running’ instead of showing a restart that hasn’t started.
- 9c3c7fa: After a new version fails to start and Cotal goes back to the previous one, the note it records says Cotal will try again by itself only when the saved settings show automatic updates on. With a damaged or unreadable settings file, the note asks you to run the update yourself.
- f17d698: A Manager the machine daemon runs as its own service unit on Linux starts its terminal agents under custodians outside its own process. Each agent runs under a custodian in a systemd user scope of its own. An agent that cannot be held that way runs in the Manager's process as before, and `cotal manager seats` and `cotal doctor auth` now list every agent a Manager's next stop ends. `@cotal-ai/workspace/control` exports `seatsOutsideCustodyLines` and `readLocalManagerStatuses`, and `launchSeat` in `@cotal-ai/seat` takes a `wrapper` for the program that starts the custodian.
- bcbc1b0: When an update gives up because a hosted Manager keeps failing to start, its message now names that failure even when the Manager was starting again at that moment.
- 5e6a87b: When an update cannot replace the background service's worker, the old worker stays fenced until it has answered and is then resumed once, and the update no longer reports it as serving before that.
- Updated dependencies [d440d6a]
- Updated dependencies [7c4515f]
- Updated dependencies [d68a5f6]
- Updated dependencies [0fd1a72]
- Updated dependencies [f17d698]
- Updated dependencies [c5b0e61]
- Updated dependencies [9d94c99]
- Updated dependencies [29b892a]
- Updated dependencies [295f0f3]
- Updated dependencies [3b57a81]
- Updated dependencies [89ffa60]
- Updated dependencies [719af3c]
- Updated dependencies [c423b2c]
  - @cotal-ai/workspace@0.206.0
  - @cotal-ai/core@0.206.0
  - @cotal-ai/connector-core@0.206.0
  - @cotal-ai/manager@0.206.0
  - @cotal-ai/seat@0.206.0
  - @cotal-ai/cli@0.206.0
  - @cotal-ai/registry@0.206.0
  - @cotal-ai/auth@0.206.0
  - @cotal-ai/owner-session@0.206.0
  - @cotal-ai/delivery@0.206.0
  - @cotal-ai/runtime@0.206.0

## 0.205.2

### Patch Changes

- a09f706: The background service starts a space's Manager as soon as a newer list from Cotal Cloud shows the space ready, where a failed first attempt made it wait up to 30 seconds. It also tries again when the list gives the space another binding revision or registration. Signing out of one account leaves the wait for another account's space of the same name unchanged. A failed attempt to start the Manager leaves one line in the service log, and so does a start the broker refuses for the spawn scope.
- 2ab1231: The auth service's fence line now names the class of the last error its lost connection reported at close. It appends "Last connection error class: <class>." with authorization, authentication-expired, protocol, socket with a known socket code (or plain socket) or none, read from the error's type or code and never its text. That error can be older than the close itself, so the class is a lead for the next report and no proof of what closed the connection.
- 2ab1231: An auth service whose registry registration connection closes now fences and shuts down cleanly instead of keeping its plane claim held. A closed registration connection fences the plane through the registry's own failure path. A stop whose exited status write was lost with that connection logs that the status is unconfirmed and still closes the connection and releases the claim; any other exited write failure still fails the stop and keeps the claim held.
- 2ab1231: The auth service now stops instead of staying up with a broker connection it can no longer use. Its standing authority connections reconnect without limit, but the broker client still closes one after repeated authorization errors, and the service then kept answering `/health` while every mint failed with "closed connection". When the mint writer, remote-manager issuer, barrier, service callout writer, display-label or auth-admin connection ends closed, the plane fences as it does when a scanner connection is lost: requests refuse as unavailable, a single-space service exits non-zero and a hosted lane closes. Service host discovery keeps its existing closed state.
- 7c0e519: A damaged update recovery record does not stop the daemon from starting or `cotal update --check` from reporting. The daemon starts with automatic updates paused, `cotal update --check` ends in its usual report with one warning, and the record stays where it is. `cotal update` and `cotal update --self` exit 2 with `LIFECYCLE_BLOCKED`, print one line and do not start an update.
- 64df901: When `update-settings.json` is damaged, Cotal keeps each choice it can still read and treats a choice it cannot read as off until it is set again. Setting a choice copies the damaged file aside first. A file from a newer Cotal is not changed.
- 71c9d9a: When the desktop app can't save your update setting, it says why.
- e4c8770: Turning a space on or off from this computer asks for its Manager start or disconnect without first waiting out a retry delay left by an earlier failed read of the account's list. The write to the account host ends that delay, and a host that refuses the next read sets it again.
- a5bfae9: A well-formed background update record from an earlier start of this computer, found with no attempt record beside it, is settled as an interrupted update and counted as one more failed attempt. The update that was asked for then continues.
- 1d8fa83: Interrupting or stopping the release archive check confirms the stop and removes its private cache when the last listing of the check's process group is empty. When the start token of a listed process cannot be read, the group is listed again, up to three times, and only the last listing counts: a process that exited in between is gone from it, and one that is still listed keeps the stop unconfirmed.
- Updated dependencies [2ab1231]
- Updated dependencies [2ab1231]
- Updated dependencies [2ab1231]
- Updated dependencies [7c0e519]
- Updated dependencies [64df901]
- Updated dependencies [68b29ba]
- Updated dependencies [de0fd59]
- Updated dependencies [8e0475e]
- Updated dependencies [10f5d38]
- Updated dependencies [1d8fa83]
  - @cotal-ai/auth@0.205.2
  - @cotal-ai/cli@0.205.2
  - @cotal-ai/workspace@0.205.2
  - @cotal-ai/manager@0.205.2
  - @cotal-ai/core@0.205.2
  - @cotal-ai/connector-core@0.205.2
  - @cotal-ai/delivery@0.205.2
  - @cotal-ai/runtime@0.205.2
  - @cotal-ai/registry@0.205.2
  - @cotal-ai/owner-session@0.205.2
  - @cotal-ai/seat@0.205.2

## 0.205.1

### Patch Changes

- 454a1ec: After an update, the desktop app now shows a space it can't reach as offline, instead of staying on "Starting <space>…" until the connection comes back. Settings reports the update as installed.
- f57fe3b: After an update, the desktop app no longer shows "That didn't finish" when several of its start-up requests run at once. A request that finds the app busy now waits its turn instead of failing.
- f47be59: In the desktop app, Try again after a failed update check or install now checks for updates first and then goes on in the same press. When the check confirms the update, or finds a newer one, it installs it. When the check finds you are up to date, it installs nothing. When the check fails again, it installs the update it already downloaded and verified. Install again after setup stopped partway follows the same rule.
- 27007d6: On macOS, the desktop app no longer stays on "Installing Cotal…" after it stopped partway through installing an update. At the next start it reads the unfinished record against its own version: on the new version it shows the update as installed and waits for the background service as usual, on the old version it says the update couldn't finish installing and offers Try again, and after a newer build was installed by hand it shows nothing.
- 67312ad: The automatic update's hand-off on macOS and Windows now stops after 30 minutes, as it already does on Linux, and counts the stopped attempt as a failure that the daemon retries once the hand-off is confirmed over. The Windows scheduled task gets a 30-minute execution limit, the macOS runner ends an updater that runs past it, and both hand-off receipts record the limit and a deadline. Past that deadline the daemon stops a live macOS job, and Task Scheduler stops the Windows helper at the task's limit. The daemon then records "Automatic update timed out; retrying automatically" and counts the failure. A Windows helper that ends before it confirms its job empty is counted once and recorded as "The last automatic update was interrupted." After two failed attempts at the same version, the status says so instead of promising a retry. A receipt written by an earlier release has no deadline and keeps its previous behavior. The Manager's own scheduled task is unchanged.
- bc69d2a: On Linux and macOS, interrupting `cotal update --self` while it checks the release archives no longer leaves an npm process and a `cotal-release-check` folder behind. Ctrl-C, a termination or a hangup during that check now stops the check's npm process groups, removes their private caches, and then ends the command as the signal would have, before any installed package is replaced.
- 9c0ee4d: On Windows, `cotal update --self` no longer waits without end when an npm call of the release archive check stops answering. The check's time limits now apply on Windows as on Linux and macOS: when one comes, or when Cotal stops checking the release being left, it ends the npm processes it captures under cmd.exe at that moment, reading cmd.exe's identity when the stop comes while Cotal still holds it as its child, removes the check's private cache and refuses with the existing timeout message. A process started after that capture which holds none of npm's output is neither ended nor detected. If the tree cannot be shown ended, or a process outside it still holds npm's output after a second, the update refuses and keeps the private cache; on Windows no later update removes that cache.
- 757722b: On Windows, interrupting `cotal update --self` while it checks the release archives no longer leaves npm processes and a `cotal-release-check` folder behind. Ctrl-C or closing the console during that check now ends the npm processes it finds under cmd.exe and removes the check's private cache before the command ends, with exit status 1, before any installed package is replaced. Windows never sends a termination signal, and after a console close it gives the command only a few seconds, so the cleanup may not finish in that case.
- Updated dependencies [e167d8e]
- Updated dependencies [23ac908]
- Updated dependencies [0a320f5]
- Updated dependencies [bc69d2a]
- Updated dependencies [aaba155]
- Updated dependencies [9c0ee4d]
- Updated dependencies [757722b]
- Updated dependencies [a4449d2]
  - @cotal-ai/core@0.205.1
  - @cotal-ai/cli@0.205.1
  - @cotal-ai/manager@0.205.1
  - @cotal-ai/workspace@0.205.1
  - @cotal-ai/connector-core@0.205.1
  - @cotal-ai/auth@0.205.1
  - @cotal-ai/delivery@0.205.1
  - @cotal-ai/registry@0.205.1
  - @cotal-ai/runtime@0.205.1
  - @cotal-ai/owner-session@0.205.1
  - @cotal-ai/seat@0.205.1

## 0.205.0

### Patch Changes

- Updated dependencies [ac4e910]
  - @cotal-ai/core@0.205.0
  - @cotal-ai/connector-core@0.205.0
  - @cotal-ai/auth@0.205.0
  - @cotal-ai/cli@0.205.0
  - @cotal-ai/delivery@0.205.0
  - @cotal-ai/manager@0.205.0
  - @cotal-ai/registry@0.205.0
  - @cotal-ai/runtime@0.205.0
  - @cotal-ai/owner-session@0.205.0
  - @cotal-ai/workspace@0.205.0
  - @cotal-ai/seat@0.205.0

## 0.204.0

### Patch Changes

- 58771fa: The background service now activates a newer installed version when its ownership check at start was replaced by a request that arrived in the first seconds. Before, the service kept the answer of the replaced check for as long as it ran, reported "no verified native launch marker" for every newer version and stayed on the old one. The desktop app's read of its app list on load could cause this on macOS and Windows.
- d270616: On Linux, installing, starting, stopping, repairing and checking the background service, and updating Cotal, work when the systemd user environment is larger than 64 KiB. Before, these commands said the systemd user manager did not answer, although it had. The user manager's environment is now read up to 8 MiB, the same bound hosted Managers use.
- Updated dependencies [98e6b79]
- Updated dependencies [258e0f5]
- Updated dependencies [b0510c0]
- Updated dependencies [d270616]
  - @cotal-ai/core@0.204.0
  - @cotal-ai/connector-core@0.204.0
  - @cotal-ai/manager@0.204.0
  - @cotal-ai/cli@0.204.0
  - @cotal-ai/auth@0.204.0
  - @cotal-ai/delivery@0.204.0
  - @cotal-ai/registry@0.204.0
  - @cotal-ai/runtime@0.204.0
  - @cotal-ai/owner-session@0.204.0
  - @cotal-ai/workspace@0.204.0
  - @cotal-ai/seat@0.204.0

## 0.203.6

### Patch Changes

- ca770f2: An update no longer stops at the target's pre-install check, or at a wait for the background service, because the computer slept or froze while it ran. The pre-install check's two-minute limit and the daemon client's waits to connect to the background service and for its reply now count only the time the command runs, as the release check and staging limits already do; each limit and its message are otherwise unchanged.
  
  The daemon client's waits are shared, so the change reaches every command that talks to the background service: the update and its rollback and recovery, `cotal daemon` setup, status, start, stop, repair, install and uninstall, sign-in and sign-out, the space connect, register and service commands, hosted Manager requests, the desktop app's requests, and the status note other commands print. A one-second probe of whether the service still answers can take up to two seconds longer when the computer pauses during it; nothing else about those probes changes.
- @cotal-ai/connector-core@0.203.6
  - @cotal-ai/auth@0.203.6
  - @cotal-ai/cli@0.203.6
  - @cotal-ai/delivery@0.203.6
  - @cotal-ai/manager@0.203.6
  - @cotal-ai/registry@0.203.6
  - @cotal-ai/runtime@0.203.6
  - @cotal-ai/core@0.203.6
  - @cotal-ai/owner-session@0.203.6
  - @cotal-ai/seat@0.203.6
  - @cotal-ai/workspace@0.203.6

## 0.203.5

### Patch Changes

- e15515a: A hosted Manager that does not confirm a rollback no longer stops the background service from checking it or from starting Managers in other spaces. The service keeps reading each Manager's agents and connection, asks again for the rollback with a growing delay, and holds other spaces only while the update that started the rollback is still running.
- b811ff7: A failed update now reports its reason in telemetry when telemetry is on: the event carries a fixed reason for the failure, with no values. The update names that reason where its own code decides to fail, such as "staged pre-install check refused" or "update snapshot refused", and never reads it from printed text, which can hold package names, hosts and other program output. A staged timeout is named as a timeout only when the updater stopped the step itself. A failure with no named reason sends its error code only.
- Updated dependencies [8ce1c0d]
- Updated dependencies [b811ff7]
- Updated dependencies [e2b2354]
  - @cotal-ai/manager@0.203.5
  - @cotal-ai/cli@0.203.5
  - @cotal-ai/core@0.203.5
  - @cotal-ai/connector-core@0.203.5
  - @cotal-ai/auth@0.203.5
  - @cotal-ai/delivery@0.203.5
  - @cotal-ai/registry@0.203.5
  - @cotal-ai/runtime@0.203.5
  - @cotal-ai/owner-session@0.203.5
  - @cotal-ai/workspace@0.203.5
  - @cotal-ai/seat@0.203.5

## 0.203.4

### Patch Changes

- 060783a: On Linux, a hosted Manager unit now takes stop and lifecycle requests only from the background service that runs it. Other processes on the computer can still read its status.
- Updated dependencies [1a0f8f3]
- Updated dependencies [e4f71bc]
- Updated dependencies [9e47591]
  - @cotal-ai/auth@0.203.4
  - @cotal-ai/core@0.203.4
  - @cotal-ai/manager@0.203.4
  - @cotal-ai/cli@0.203.4
  - @cotal-ai/seat@0.203.4
  - @cotal-ai/connector-core@0.203.4
  - @cotal-ai/delivery@0.203.4
  - @cotal-ai/registry@0.203.4
  - @cotal-ai/runtime@0.203.4
  - @cotal-ai/owner-session@0.203.4
  - @cotal-ai/workspace@0.203.4

## 0.203.3

### Patch Changes

- 04db6ef: Take back the 0.203.2 change that pinned a Linux hosted Manager to the background service process running it. After an update over a running service, the hosted Manager could stay at `starting` instead of answering. This release restores the 0.203.1 behaviour.
- @cotal-ai/connector-core@0.203.3
  - @cotal-ai/auth@0.203.3
  - @cotal-ai/cli@0.203.3
  - @cotal-ai/delivery@0.203.3
  - @cotal-ai/manager@0.203.3
  - @cotal-ai/registry@0.203.3
  - @cotal-ai/runtime@0.203.3
  - @cotal-ai/core@0.203.3
  - @cotal-ai/owner-session@0.203.3
  - @cotal-ai/seat@0.203.3
  - @cotal-ai/workspace@0.203.3

## 0.203.2

### Patch Changes

- ae3a700: `cotal daemon setup --space <space>` run from a source checkout on macOS now starts the space's Manager. The background service no longer tries to copy a checkout, whose dependencies are links out of it, into a private runtime; its Managers run from the checkout, as they already do on Linux. When setup's Manager start does not answer, the message now ends: "The background service <unit> answered. Setup could not confirm an answering Manager for <space> on this computer."
- 1d074ab: A Linux hosted Manager now accepts stop and lifecycle requests only from the background service process that the systemd user manager reports as running it. The unit is pinned to that service when it starts, checks both the service manager and the daemon's lifetime record for each request, forwards only the requests the daemon sends, and moves to a restarted service only after the previous process has ended. A unit that cannot be pinned still starts, answers status reads and stops through systemd.
- Updated dependencies [7758150]
- Updated dependencies [1e28747]
- Updated dependencies [b1a565f]
- Updated dependencies [3e62e37]
- Updated dependencies [2ec9033]
- Updated dependencies [ff442e1]
- Updated dependencies [b4031a7]
  - @cotal-ai/core@0.203.2
  - @cotal-ai/workspace@0.203.2
  - @cotal-ai/manager@0.203.2
  - @cotal-ai/cli@0.203.2
  - @cotal-ai/connector-core@0.203.2
  - @cotal-ai/auth@0.203.2
  - @cotal-ai/delivery@0.203.2
  - @cotal-ai/registry@0.203.2
  - @cotal-ai/runtime@0.203.2
  - @cotal-ai/owner-session@0.203.2
  - @cotal-ai/seat@0.203.2

## 0.203.1

### Patch Changes

- 3ada6d9: The desktop app, its tray and its tooltip now show one word for the computer: Working, Reconnecting or Needs you. A drop to Reconnecting is shown only after 60 seconds, a manual check shows the current state at once, and an update in progress, including a background service older than the app, stays Working and asks nothing of you on the main screen. The line under "Cotal is updating" is the step that runs, and it says the agents keep running only where the update record says so. A background service that does not answer stays Reconnecting for 2 minutes and then needs you, with Repair. Reconnecting never shows a button on the computer card, and a space row in Reconnecting keeps only Remove. A start that lasts 90 seconds or more needs you unless the network is the reason, and a space the space owner has to allow needs you on its row and keeps Check again. Each space row gets its own word from the same three, and the main screen no longer says that an update waits for agents.
- 397cb36: A command waiting for a lock, an update or the background service no longer gives up at once when the computer wakes from sleep. Lock waits, the wait for another command to finish changing the installation, the extension and update waits, and the background service's recovery waits now count only the time they spent waiting, so a computer that slept, a stopped process or a clock change no longer uses up the wait, and the command checks again before it reports that another process is in the way.
- Updated dependencies [40d5315]
- Updated dependencies [40d5315]
- Updated dependencies [8334ebe]
- Updated dependencies [0a5a392]
- Updated dependencies [f705871]
- Updated dependencies [397cb36]
- Updated dependencies [c7bf595]
- Updated dependencies [7e6a31d]
  - @cotal-ai/auth@0.203.1
  - @cotal-ai/cli@0.203.1
  - @cotal-ai/connector-core@0.203.1
  - @cotal-ai/core@0.203.1
  - @cotal-ai/manager@0.203.1
  - @cotal-ai/workspace@0.203.1
  - @cotal-ai/delivery@0.203.1
  - @cotal-ai/registry@0.203.1
  - @cotal-ai/runtime@0.203.1
  - @cotal-ai/owner-session@0.203.1
  - @cotal-ai/seat@0.203.1

## 0.203.0

### Patch Changes

- 318d0aa: The background service now tells a machine status service that is registering apart from one that waits for the space owner. The account row's `machineService` and `cotal daemon service-status` reported `approval-pending` for both, so a computer the owner had already approved was described as still waiting for approval. The approved case now reads `registering`, and `approval-pending` keeps its owner-decision meaning. Nothing that is registered, approved or granted changes. A reader that does not know `registering` ignores it or treats it as a passing state, and `service-status` reports it as `LIFECYCLE_BLOCKED` with the native code `REGISTERING`.
- 47bd1c8: The background service's log no longer holds a string shaped like a sign-in token on any platform, even when the string reaches the service in two writes. The service replaced such a string with a placeholder one write at a time, so a string split across two writes was written to `daemon.log` in part or whole on Linux and Windows. It now replaces it on the whole line, in the one place that puts the time in front of each line, and the macOS log gets the same replacement. The two startup refusal lines keep their text apart from that replacement.
- 47bd1c8: The background service's log on macOS now starts every line with the UTC time it was written, as it already does on Linux and Windows. launchd opens `daemon.log` and hands it to the daemon, so the daemon now puts the time in front of each line as it writes it, with no change to the service's launch entry or its recorded digest. The launch line is not written there, the log is still not bounded or archived, and the lines it already holds keep no time. The two startup refusal lines keep their text, with no time in front, as on the other platforms.
- fb83f4f: `cotal update` no longer fails with a false "did not answer the continuity exchange" message when the check of hosted Managers, or a stop-agents prompt, takes more than two minutes. Each credential exchange now gets its own two-minute retry budget, so time spent reading other Managers or answering a prompt no longer counts against it. When the sign-in service does not hand out its login proof in time, the update now names the sign-in service instead of blaming the exchange host, which never received a request. The update also prints how many hosted Managers it is checking and each agent it stops.
- Updated dependencies [678ebe4]
- Updated dependencies [bbe2a71]
- Updated dependencies [a4a0469]
- Updated dependencies [c72772b]
- Updated dependencies [41893d3]
- Updated dependencies [86ac04d]
- Updated dependencies [0c14c06]
- Updated dependencies [818f7d0]
- Updated dependencies [818f7d0]
- Updated dependencies [fb83f4f]
  - @cotal-ai/connector-core@0.203.0
  - @cotal-ai/cli@0.203.0
  - @cotal-ai/workspace@0.203.0
  - @cotal-ai/manager@0.203.0
  - @cotal-ai/runtime@0.203.0
  - @cotal-ai/core@0.203.0
  - @cotal-ai/seat@0.203.0
  - @cotal-ai/auth@0.203.0
  - @cotal-ai/delivery@0.203.0
  - @cotal-ai/registry@0.203.0
  - @cotal-ai/owner-session@0.203.0

## 0.202.8

### Patch Changes

- f593b5a: A machine daemon that is stopped right after it reports ready now closes and exits cleanly, instead of being killed by the signal before it cleans up. The daemon installed its stop handling only after it had printed its ready line and waited for its start confirmation, so a stop in that gap left the endpoint and lifetime lock behind. The handling now starts before the ready notice, and a stop during the confirmation ends the wait without confirming that start. The start is not counted as a failed one, so the next launch does not go back to the previous release.
- 51848a0: On Linux and Windows, the background service's log now starts every line with the UTC time it was written, and a retried read of the account computer names the route and the HTTP status, or the network error's name when the host did not answer. The service log is `daemon.log`. The launch line and the two startup refusal lines keep their text, with no time in front, because an app of an older version matches them whole, and the app now reads those two lines with or without a time. The route is written as a template with no host, query string or computer id, and a retry that repeats the same method, route and status is still logged once.
- Updated dependencies [3132fa1]
  - @cotal-ai/core@0.202.8
  - @cotal-ai/runtime@0.202.8
  - @cotal-ai/connector-core@0.202.8
  - @cotal-ai/auth@0.202.8
  - @cotal-ai/cli@0.202.8
  - @cotal-ai/delivery@0.202.8
  - @cotal-ai/manager@0.202.8
  - @cotal-ai/registry@0.202.8
  - @cotal-ai/owner-session@0.202.8
  - @cotal-ai/workspace@0.202.8
  - @cotal-ai/seat@0.202.8

## 0.202.7

### Patch Changes

- Updated dependencies [4644446]
- Updated dependencies [d97014d]
- Updated dependencies [ab00803]
  - @cotal-ai/core@0.202.7
  - @cotal-ai/connector-core@0.202.7
  - @cotal-ai/auth@0.202.7
  - @cotal-ai/cli@0.202.7
  - @cotal-ai/delivery@0.202.7
  - @cotal-ai/manager@0.202.7
  - @cotal-ai/registry@0.202.7
  - @cotal-ai/runtime@0.202.7
  - @cotal-ai/owner-session@0.202.7
  - @cotal-ai/workspace@0.202.7
  - @cotal-ai/seat@0.202.7

## 0.202.6

### Patch Changes

- Updated dependencies [56f5c24]
- Updated dependencies [1d05ce5]
- Updated dependencies [6c315c6]
- Updated dependencies [51579bb]
  - @cotal-ai/cli@0.202.6
  - @cotal-ai/manager@0.202.6
  - @cotal-ai/core@0.202.6
  - @cotal-ai/connector-core@0.202.6
  - @cotal-ai/workspace@0.202.6
  - @cotal-ai/auth@0.202.6
  - @cotal-ai/delivery@0.202.6
  - @cotal-ai/registry@0.202.6
  - @cotal-ai/runtime@0.202.6
  - @cotal-ai/owner-session@0.202.6
  - @cotal-ai/seat@0.202.6

## 0.202.5

### Patch Changes

- 329b13f: `cotal acp` now brings an official extension that is older than the CLI up to date before it starts, instead of refusing until another command happens to reconcile it. This covers a CLI replaced by `npm i -g cotal-ai` or by the desktop app's updater. An extension ahead of the CLI is still refused and never downgraded.
- 726c2f1: A computer renamed while its registration is being sent now registers the new name right after that request, instead of at the next minute's heartbeat.
- Updated dependencies [329b13f]
  - @cotal-ai/cli@0.202.5
  - @cotal-ai/connector-core@0.202.5
  - @cotal-ai/auth@0.202.5
  - @cotal-ai/delivery@0.202.5
  - @cotal-ai/manager@0.202.5
  - @cotal-ai/registry@0.202.5
  - @cotal-ai/runtime@0.202.5
  - @cotal-ai/core@0.202.5
  - @cotal-ai/owner-session@0.202.5
  - @cotal-ai/seat@0.202.5
  - @cotal-ai/workspace@0.202.5

## 0.202.4

### Patch Changes

- f4e096b: After Repair runs in the desktop app, its result no longer says "Nothing needed to change." while the background service is still starting a space. It now says "Some spaces on this computer are still starting."
- 84be147: `cotal daemon repair` no longer says every space is running while a hosted Manager is starting, stopping, restarting or not running.
  
  The spaces step prints one line for each such space and changes nothing for it, because the background service handles those Managers itself. Each line is an informational step with the outcome `unchecked` and the Manager's `managerState` in the JSON form. When the service is acting on every such Manager, the plan ends with a Next line that points to `cotal daemon status` and to running Repair again. The exit code and the plan digest do not change, and a refused or answering Manager is reported as before. When a space is started again and its Manager replies that it is starting, Repair now says it is starting again instead of started again.
- Updated dependencies [892f704]
- Updated dependencies [bb14cb5]
- Updated dependencies [76998d2]
  - @cotal-ai/core@0.202.4
  - @cotal-ai/connector-core@0.202.4
  - @cotal-ai/auth@0.202.4
  - @cotal-ai/cli@0.202.4
  - @cotal-ai/delivery@0.202.4
  - @cotal-ai/manager@0.202.4
  - @cotal-ai/registry@0.202.4
  - @cotal-ai/runtime@0.202.4
  - @cotal-ai/owner-session@0.202.4
  - @cotal-ai/workspace@0.202.4
  - @cotal-ai/seat@0.202.4

## 0.202.3

### Patch Changes

- 6e4f3ae: Usage telemetry now sends a channel the CLI writes as `#name` as `#<channel>`, and an invalid team channel card's path as `channels.<name>.<field>`. Before, `cotal team`, `cotal channel` and `cotal send` refusals that name channels sent those names in the error text. The text shown on screen is unchanged.
- ad2d8bc: An update no longer gives up while the background service stops and starts a silent hosted Manager again.
  
  The wait for the daemon and its hosted Managers renews its 120-second window when the background service begins stopping a Manager that made no startup progress for 90 seconds, up to two stops for one Manager, and counts the relaunch's startup afresh. It prints one line for each stop it waits for. A Manager that exits on its own, restarts without a stop or refuses to start still ends the wait at the window. When the wait does end after a stop, the failure says how many times the background service restarted the Manager during the update, counted for each Manager, and tells you to run `cotal daemon status` and run `cotal update` again when its hosted Managers answer, instead of telling you to restore the daemon.
- Updated dependencies [6e4f3ae]
  - @cotal-ai/cli@0.202.3
  - @cotal-ai/connector-core@0.202.3
  - @cotal-ai/auth@0.202.3
  - @cotal-ai/delivery@0.202.3
  - @cotal-ai/manager@0.202.3
  - @cotal-ai/registry@0.202.3
  - @cotal-ai/runtime@0.202.3
  - @cotal-ai/core@0.202.3
  - @cotal-ai/owner-session@0.202.3
  - @cotal-ai/seat@0.202.3
  - @cotal-ai/workspace@0.202.3

## 0.202.2

### Patch Changes

- 639ebbc: Usage telemetry now sends a space this computer records as `<space>`. A hosted Manager's refusal for active seats is now sent as its seat count alone. Before, `cotal update` and `cotal daemon` failures about a hosted Manager sent its space name, and up to eight seat names, in the error text. The text shown on screen is unchanged.
- Updated dependencies [94539fa]
- Updated dependencies [eb889eb]
- Updated dependencies [639ebbc]
  - @cotal-ai/connector-core@0.202.2
  - @cotal-ai/cli@0.202.2
  - @cotal-ai/manager@0.202.2
  - @cotal-ai/auth@0.202.2
  - @cotal-ai/delivery@0.202.2
  - @cotal-ai/registry@0.202.2
  - @cotal-ai/runtime@0.202.2
  - @cotal-ai/core@0.202.2
  - @cotal-ai/owner-session@0.202.2
  - @cotal-ai/seat@0.202.2
  - @cotal-ai/workspace@0.202.2

## 0.202.1

### Patch Changes

- b1dc268: When `cotal update` carries on past Managers it could not read, its note now gives only the reason, without advice to stop a process or retry.
- Updated dependencies [0e09cb7]
- Updated dependencies [ebe7144]
- Updated dependencies [b1dc268]
- Updated dependencies [fb1ed90]
  - @cotal-ai/cli@0.202.1
  - @cotal-ai/core@0.202.1
  - @cotal-ai/workspace@0.202.1
  - @cotal-ai/runtime@0.202.1
  - @cotal-ai/connector-core@0.202.1
  - @cotal-ai/auth@0.202.1
  - @cotal-ai/delivery@0.202.1
  - @cotal-ai/manager@0.202.1
  - @cotal-ai/registry@0.202.1
  - @cotal-ai/owner-session@0.202.1
  - @cotal-ai/seat@0.202.1

## 0.202.0

### Patch Changes

- Updated dependencies [13a4a64]
- Updated dependencies [697bde4]
- Updated dependencies [5699a4b]
- Updated dependencies [454dbb0]
- Updated dependencies [6ca5463]
- Updated dependencies [29d38fa]
  - @cotal-ai/core@0.202.0
  - @cotal-ai/workspace@0.202.0
  - @cotal-ai/manager@0.202.0
  - @cotal-ai/cli@0.202.0
  - @cotal-ai/delivery@0.202.0
  - @cotal-ai/connector-core@0.202.0
  - @cotal-ai/auth@0.202.0
  - @cotal-ai/registry@0.202.0
  - @cotal-ai/runtime@0.202.0
  - @cotal-ai/owner-session@0.202.0
  - @cotal-ai/seat@0.202.0

## 0.201.1

### Patch Changes

- 6355acf: The macOS desktop installers build again. 0.201.0 shipped without them because a test of the release workflow ran a Linux-only script on the macOS build machines.
- @cotal-ai/connector-core@0.201.1
  - @cotal-ai/auth@0.201.1
  - @cotal-ai/cli@0.201.1
  - @cotal-ai/delivery@0.201.1
  - @cotal-ai/manager@0.201.1
  - @cotal-ai/registry@0.201.1
  - @cotal-ai/runtime@0.201.1
  - @cotal-ai/core@0.201.1
  - @cotal-ai/owner-session@0.201.1
  - @cotal-ai/seat@0.201.1
  - @cotal-ai/workspace@0.201.1

## 0.201.0

### Patch Changes

- beac8ad: When the desktop app cannot stop or remove an older background service, it now explains why and leaves the service and its agents running as before.
- dd05b02: When the desktop app cannot restart an older background service, it now says why and no longer offers Check again. The service and its agents keep running, as before.
- Updated dependencies [effacc0]
- Updated dependencies [19f1411]
  - @cotal-ai/connector-core@0.201.0
  - @cotal-ai/core@0.201.0
  - @cotal-ai/runtime@0.201.0
  - @cotal-ai/manager@0.201.0
  - @cotal-ai/auth@0.201.0
  - @cotal-ai/cli@0.201.0
  - @cotal-ai/delivery@0.201.0
  - @cotal-ai/registry@0.201.0
  - @cotal-ai/owner-session@0.201.0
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

- 5d26807: The desktop app now keeps trying to read the automatic update preference while an update is waiting, so one failed read no longer holds an update back for up to an hour.
- fae3f21: Home now shows the same desktop update instructions as Settings.
- 5a427e2: In the desktop app, a space that asks you to repair its registration is no longer drawn as connected, with a green dot and green text. It now uses the red dot and red text that other spaces with a problem you can fix already have. The page title and the sidebar are unchanged.
- 41887c5: In the desktop app, when a space that is working asks you to repair its registration, the description under "This computer is connected" now says how many spaces below need a repair, instead of saying every space can use the agent applications. The headline and the sidebar word are unchanged.
- f62ca23: `cotal update --self` names the copy that owns the running background service, or says that Cotal has no record of which copy started it.
- Updated dependencies [6977472]
- Updated dependencies [f8cefdd]
- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
  - @cotal-ai/connector-core@0.200.0
  - @cotal-ai/cli@0.200.0
  - @cotal-ai/core@0.200.0
  - @cotal-ai/workspace@0.200.0
  - @cotal-ai/auth@0.200.0
  - @cotal-ai/manager@0.200.0
  - @cotal-ai/delivery@0.200.0
  - @cotal-ai/registry@0.200.0
  - @cotal-ai/runtime@0.200.0
  - @cotal-ai/owner-session@0.200.0
  - @cotal-ai/seat@0.200.0

## 0.199.7

### Patch Changes

- 185e230: `cotal ext add` and `cotal ext remove` now start the npm call that looks up npm's global configuration under the same umask as the rest of their npm calls, with group and other write removed, instead of under the shell's own umask. The lookup ran before the install, so a shell umask of 002 reached it.
- 2753fa9: The background service now tells a space whose agent host keeps exiting while it starts apart from an ordinary start, and no longer reports that space as waiting for an approval that nobody can give. It reports how many times in a row the host exited at start, and the reason only when every one of those exits had it. The agent list says a host that is still starting is not running yet, instead of "could not read". The desktop app now says a space's agent host keeps stopping while it starts once that has happened twice in a row, with no Check again, and the agent list says its agents show once the space has started.
- Updated dependencies [1e1637a]
- Updated dependencies [a368b45]
- Updated dependencies [91705c5]
- Updated dependencies [185e230]
  - @cotal-ai/connector-core@0.199.7
  - @cotal-ai/workspace@0.199.7
  - @cotal-ai/manager@0.199.7
  - @cotal-ai/cli@0.199.7
  - @cotal-ai/auth@0.199.7
  - @cotal-ai/delivery@0.199.7
  - @cotal-ai/runtime@0.199.7
  - @cotal-ai/registry@0.199.7
  - @cotal-ai/core@0.199.7
  - @cotal-ai/owner-session@0.199.7
  - @cotal-ai/seat@0.199.7

## 0.199.6

### Patch Changes

- 5af2e10: `cotal ext seed` at an unchanged version answers without loading the manager, delivery, workflow, auth, daemon, mcp, docs and renderer surfaces it does not use. Every other `ext` command, and a seed that has work to do, still loads the whole surface first, so `ext add` keeps refusing a name a built-in already holds.
- 68841a9: The desktop app's Home no longer says "Can't connect to your spaces" while a space is only starting. When some spaces are connected and others are not, it says how many it can't connect to.
- 39582fb: On Linux, an update waits for the background service to answer if it is restarting, instead of immediately reporting an unknown outcome.
- Updated dependencies [5af2e10]
- Updated dependencies [2c7b014]
- Updated dependencies [2c7b014]
- Updated dependencies [b6152ec]
  - @cotal-ai/cli@0.199.6
  - @cotal-ai/workspace@0.199.6
  - @cotal-ai/auth@0.199.6
  - @cotal-ai/core@0.199.6
  - @cotal-ai/delivery@0.199.6
  - @cotal-ai/manager@0.199.6
  - @cotal-ai/runtime@0.199.6
  - @cotal-ai/connector-core@0.199.6
  - @cotal-ai/registry@0.199.6
  - @cotal-ai/owner-session@0.199.6
  - @cotal-ai/seat@0.199.6

## 0.199.5

### Patch Changes

- Updated dependencies [b9a2ed0]
- Updated dependencies [57e13bb]
- Updated dependencies [dd49032]
- Updated dependencies [c6c41ed]
  - @cotal-ai/auth@0.199.5
  - @cotal-ai/workspace@0.199.5
  - @cotal-ai/core@0.199.5
  - @cotal-ai/connector-core@0.199.5
  - @cotal-ai/cli@0.199.5
  - @cotal-ai/manager@0.199.5
  - @cotal-ai/delivery@0.199.5
  - @cotal-ai/runtime@0.199.5
  - @cotal-ai/registry@0.199.5
  - @cotal-ai/owner-session@0.199.5
  - @cotal-ai/seat@0.199.5

## 0.199.4

### Patch Changes

- fcaccc8: A Manager kept through an update now moves to the installed version by itself once it has hosted nothing for a minute. The background service checks that the replacement can start, stops the Manager from taking new work, reads its work again, and only then stops it and starts the installed version, on Linux, macOS and Windows. A Manager that hosts an agent, a pending start, a workflow run or a sleeping agent, or whose work cannot be read, is not moved. A connector mismatch or a failed check keeps the old Manager answering, with the reason in its status.
- 462bd17: On Windows, if a running agent blocks an automatic update, Cotal tries again when the last agent finishes and the window is closed.
- @cotal-ai/connector-core@0.199.4
  - @cotal-ai/auth@0.199.4
  - @cotal-ai/cli@0.199.4
  - @cotal-ai/delivery@0.199.4
  - @cotal-ai/manager@0.199.4
  - @cotal-ai/registry@0.199.4
  - @cotal-ai/runtime@0.199.4
  - @cotal-ai/core@0.199.4
  - @cotal-ai/owner-session@0.199.4
  - @cotal-ai/seat@0.199.4
  - @cotal-ai/workspace@0.199.4

## 0.199.3

### Patch Changes

- d41ed0e: On Windows, Restart to update gives the app’s background checks time to finish before starting the update.
- Updated dependencies [e375c43]
  - @cotal-ai/auth@0.199.3
  - @cotal-ai/manager@0.199.3
  - @cotal-ai/connector-core@0.199.3
  - @cotal-ai/cli@0.199.3
  - @cotal-ai/delivery@0.199.3
  - @cotal-ai/registry@0.199.3
  - @cotal-ai/runtime@0.199.3
  - @cotal-ai/core@0.199.3
  - @cotal-ai/owner-session@0.199.3
  - @cotal-ai/seat@0.199.3
  - @cotal-ai/workspace@0.199.3

## 0.199.2

### Patch Changes

- 46dce56: On Windows, Cotal explains when Windows refuses to add the missing background service task back and lets you try again.
- Updated dependencies [72caf00]
- Updated dependencies [7567943]
  - @cotal-ai/core@0.199.2
  - @cotal-ai/cli@0.199.2
  - @cotal-ai/auth@0.199.2
  - @cotal-ai/connector-core@0.199.2
  - @cotal-ai/delivery@0.199.2
  - @cotal-ai/manager@0.199.2
  - @cotal-ai/registry@0.199.2
  - @cotal-ai/runtime@0.199.2
  - @cotal-ai/owner-session@0.199.2
  - @cotal-ai/workspace@0.199.2
  - @cotal-ai/seat@0.199.2

## 0.199.1

### Patch Changes

- 553e606: Command-line Repair leaves the background service alone while the desktop app finishes an update.
- 44a161e: The offer to repair because another copy of Cotal runs the background service could stay on screen after that stopped being true, until you reopened the app. Choosing Repair now checks again first.
- 3b26d9c: In Settings, Try again and Install again now keep their name and show "Installing Cotal…" with a spinner as soon as you press them, and Release notes is no longer shown while the app cannot tell which version it is.
- fd4d3c5: On Windows, after Restart to update was refused because an agent was running, the desktop app tries again once no agents are left and its window is closed, if automatic updates are on. Before, that could take up to ten minutes.
- aa6795e: The desktop app checks whether a stopped background service was set up without waiting for the operating system's service manager.
- c1bfd5d: On Windows, Start service works again when the background service's scheduled task was removed.
- feffce6: On Windows, Restart to update is no longer turned away while Cotal is still reading its list of agent apps.
- Updated dependencies [793e9cf]
- Updated dependencies [e6bc222]
- Updated dependencies [e164eec]
- Updated dependencies [e057940]
- Updated dependencies [ac88ddf]
- Updated dependencies [b484e95]
- Updated dependencies [34b3971]
- Updated dependencies [0c00634]
  - @cotal-ai/cli@0.199.1
  - @cotal-ai/manager@0.199.1
  - @cotal-ai/connector-core@0.199.1
  - @cotal-ai/auth@0.199.1
  - @cotal-ai/delivery@0.199.1
  - @cotal-ai/registry@0.199.1
  - @cotal-ai/runtime@0.199.1
  - @cotal-ai/core@0.199.1
  - @cotal-ai/owner-session@0.199.1
  - @cotal-ai/seat@0.199.1
  - @cotal-ai/workspace@0.199.1

## 0.199.0

### Patch Changes

- 3e58486: Desktop can add a space when a different space is unreachable.
- 0e3a25b: `cotal clean store` and `cotal clean all` warn when `--dry-run` overrides `--force`.
- 2d9fae4: Buttons in the desktop app that start work now show progress until the work finishes.
- 27f95fd: When the sign-in server does not support account computers, as with self-hosted spaces, the desktop app shows running agents again. Since 0.198.0 it listed none.
- 76e0b44: The shell installer can set up the app's terminal command without replacing another installation's system launcher, and Desktop explains when Repair must move the background service first.
- 1826757: When Cotal is already in Applications, the move offer lets you open the installed copy instead of showing an error.
- cac9563: When a space cannot connect, the desktop app points to the explanation for each space instead of promising that it will reconnect by itself.
- 14d00ea: When you sign in from a link to a space that is not available to your account, Cotal's desktop app now says so.
- 9c7de83: On Linux, the `cotal` command keeps working after the Cotal app is removed. The app's command now runs its own copy while the app is installed and falls back to the installation it replaced otherwise, and a command an earlier release already moved onto the app is converted the next time the app checks it.
- 9c2abd2: Cotal Desktop on Linux shows the agents' status even when the default terminal helper does not answer. The terminal check gives up after two seconds and the window reports that no terminal is available.
- db026b2: Hosted Managers start on Linux when the systemd user environment is larger than 16 KiB. The check that the user service manager answers no longer reads its environment. When the manager does not answer in time, Cotal Desktop says so and offers Check again, instead of saying systemd is missing.
- 0a06a95: Cotal now clears a verified macOS agent host registration when the host exits before completing startup, so the space can start it again.
- c8d4f1e: When an agent host start is refused because Cotal is still starting up, the desktop app now says so and offers Check again instead of Repair.
- 78a439c: The background service and its hosted Manager load fewer command modules when they start.
- 106e75d: On Windows, an automatic update that failed because the background service answered too slowly was not tried again until the next update check, up to an hour later. Cotal now tries again after about ten minutes, and the message says so.
- 9af6758: On Windows, Cotal took much longer to open than it should, and an update that installs after you close the window could fail because the app's read of the background service took too long. The app no longer checks which Cotal installation runs the service on every read. It checks once when it opens, after an install or a Repair, and when you choose Refresh status, and it still offers Repair when another installation runs the service. That offer no longer appears by itself while the window stays open.
- 8e1039f: A Manager start asked for while Cotal is still starting up after an upgrade no longer times out waiting its turn.
- cf70eb7: If the connection drops while a Manager start is still waiting its turn, the background service withdraws that request before it can launch.
- 9c02eef: Setup and Repair can recover an interrupted background service change. This covers first setup on macOS and Windows, removal on Linux, and application search path updates on macOS.
- eff85f1: Automatic updates resume after a damaged attempt record is saved aside.
- 9e73546: Repair turns automatic start back on when you choose to start the background service again.
- f6af300: Repair no longer starts or restarts the background service while the desktop app is finishing an update.
- f103cb0: Cotal retries ending saved conversations before sign-out and checks pending cleanup the next time you sign in to the same account.
- ffcbab5: Report an unavailable broker when a roster read or static manager access preparation loses its connection before the broker greeting. Name the selected space and do not retry the manager request.
- 2a62560: On Linux, a broken `XDG_RUNTIME_DIR` no longer stops the service, the command line or the app from reaching the background service. When the variable is not a directory, does not exist or is too long for the socket, they use the system's own per-user directory if it is private and owned by that user.
- fa83eba: The running-agents list updates while Settings is open.
- af95904: The desktop app no longer calls a slow restart after an update a failure. When the new background service was started and never answered, it says Cotal is installed but the service has not answered, and offers Repair. Settings now says the same sentence instead of the update view's own message and setup's raw line, and no verdict is shown until one status read has completed, so a service that is already answering never flashes Repair needed.
- 51e4abe: Explain why Volta's package list can differ from the running Cotal version after a staged update.
- d796f0a: Updating Codex on Windows now keeps unrelated files in their original folder and installs the new Codex separately.
- 6e94390: On Windows, Install again now finishes an update that stopped partway.
- e8d97c3: Running the Windows installer again after an interrupted update now restores the background service if it was running before the update.
- 301e213: On Windows, Cotal no longer refuses its own settings folder when that folder was first created from an administrator session.
  
  The owner check for Cotal's private folders and files now accepts your account, Administrators or the system as the owner. Every other test is unchanged, including the access list, the delete-child right, links, the folders above and the checks that a record or lock is a regular file with one link. TrustedInstaller is not accepted as an owner.
  
  Windows, installed with npm: on a computer where Cotal was first run from an administrator session, 0.198.0 and earlier cannot update themselves to this version, and they do not tell you. How to tell: `cotal --version` stays at 0.198.0 or earlier; `cotal daemon status` may show "Windows automatic update refused: updater exited with 1", or "waiting for agents to stop" although no agent is running, under Updates, Last result; or `cotal update` stops with "connector retention path is not private: … is owned by another account". Run `npm install -g cotal-ai@latest` once. Later updates work again. The `cotal ext seed --repair` hint that 0.198.0 prints does not fix this. The desktop app is not affected.
- 6025b7f: On Windows, when an update was not installed because a Cotal program was still running, or because setup stopped partway, Settings now says so, as Home already did. Before, Settings only said that the version was available.
- 3fb581e: On Windows, after an update is refused or stops partway, the desktop app now says what happened when it reopens. Before, it sometimes reopened without mentioning the update.
- eafefb1: On Windows, the desktop app now says in plain words why an update is waiting for a running agent, and keeps showing the update while the background service restarts.
- 4904439: On Windows, the desktop app can now update while a space is connected and no agents are running. The agent host restarts together with the background service.
- Updated dependencies [ffcbab5]
- Updated dependencies [8d5e715]
- Updated dependencies [dfa0607]
- Updated dependencies [285794c]
- Updated dependencies [285794c]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [0e3a25b]
- Updated dependencies [82d5a36]
- Updated dependencies [57a3296]
- Updated dependencies [ffcbab5]
- Updated dependencies [78a439c]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [c12b8d9]
- Updated dependencies [45c1c42]
- Updated dependencies [eafa6c1]
- Updated dependencies [7f5c051]
- Updated dependencies [f103cb0]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [a0704c7]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [ffcbab5]
- Updated dependencies [ffcbab5]
- Updated dependencies [c819996]
- Updated dependencies [301e213]
  - @cotal-ai/cli@0.199.0
  - @cotal-ai/manager@0.199.0
  - @cotal-ai/core@0.199.0
  - @cotal-ai/workspace@0.199.0
  - @cotal-ai/delivery@0.199.0
  - @cotal-ai/auth@0.199.0
  - @cotal-ai/connector-core@0.199.0
  - @cotal-ai/registry@0.199.0
  - @cotal-ai/runtime@0.199.0
  - @cotal-ai/owner-session@0.199.0
  - @cotal-ai/seat@0.199.0

## 0.198.0

### Minor Changes

- 8d7f825: Cotal now goes back to the version it replaced when a new release cannot start its background service. On Linux and macOS, a release the update selected is unconfirmed until its service has answered once. Three starts in a row that end with an error run the previous version again, record the update as failed with the version and the reason in `cotal daemon status`, and keep the failed version from being installed again by the automatic update. A start that the service manager or a person stopped is never counted, and a release that has answered is never left. The record, the status line and the update writers keep the fallback until a newer release installs, and the store keeps only the selected release and the one it replaced. The guard runs in a release that contains it, so it protects the update after the release that ships it.

### Patch Changes

- 0642359: Desktop lets you know when Cotal leaves files from a previous account in place after you switch accounts.
- bc9952f: Desktop keeps agent app sign-in open for the full approval window and lets you check again when it cannot confirm your sign-in. Open sign-in page uses the full approval URL.
- 3477df0: Desktop offers Repair when a space's saved registration cannot be used. Connection progress explains the problem without asking you to inspect local files.
- b76ff3f: Desktop keeps an in-progress sign-in available from Home and lets you retry when the sign-in service doesn't answer.
- f1b8309: Cotal now adds its terminal command for Nushell, and shows a one-time note instead of an error when it can't add the command for your shell. It also respects ZDOTDIR and XDG_CONFIG_HOME.
- d2f3f59: Desktop confirms when you signed out and offers Repair if space cleanup still needs to finish. Repair opens the sign-in page for the account that needs it.
- ebf899c: Cotal Desktop keeps working spaces visible, lets you remove a space with a problem, and lets you ask its owner again for background service approval after a request expires or is declined. The Home agent inventory excludes spaces being removed.
- 1d52166: Cotal now tries to finish removing a space automatically when an old registration blocks the removal. Desktop shows progress and offers Repair if removal still needs help.
- 345e673: Cotal Desktop offers Repair when an old registration blocks removing a space from this computer. Repair from that space's row checks and fixes only its removal.
- 123c5d3: Repair can reconnect a space whose saved computer registration is damaged. Cotal keeps the damaged entry aside when repairing or removing that space.
- 9d37521: Hosted Managers start on Linux when the systemd user environment is larger than 16 KiB. The check that systemd is running now reads the whole environment instead of refusing at 16 KiB.
- 96c89da: New and repaired Linux background services start from a verified private copy of Node.js, so the service still starts after the Node.js used to install it is removed.
- d60b8d3: Linux automatic updates keep working after the Node that installed the service is removed. The updater runs on the Node the running service already holds.
- 1ec212a: Recover Linux global npm downgrades by verifying connectors for the installed release in a separate set before switching the selection. Keep the newer connector copy while its processes hold it.
- a5de413: The background service can start again when a crashed daemon leaves a socket behind without a lifetime record. Startup checks that the current user owns the socket and that nothing listens on it, while a shared endpoint lock keeps concurrent daemon starts from replacing one another.
  
  The desktop app explains when another program is already using the service's place on this computer, and Repair checks the conflict without stopping that program.
- e088aa7: Repair can restore a space's connection to this computer when an old registration blocks it. Cotal checks that the old registration is gone before replacing the local identity, and leaves registrations it cannot verify in place.
- 6b14328: Desktop Repair now shows when it could not finish removing a space and what still needs attention.
- 02df99c: Desktop Settings explains which saved connection records Disconnect removes and confirms when the spaces are disconnected.
- b333106: Choose which saved account to sign out of in Desktop Settings, even when it has no spaces or its local sign-in expiry estimate has passed.
- 63adb60: Setup keeps saying what it is waiting for when the sign-in provider or the agent host is slow. It prints a line before each wait and another every 10 seconds, and the app shows the same lines.
- 261d0ba: Sign-out reports make clear when spaces were removed from this computer.
- d26323f: Desktop tells you when a space's connection could not be saved for the next restart and offers Repair to save it again.
- c6d0a59: Desktop keeps a space visible if removal is incomplete and lets you finish it from its row. If a space requires the owner to grant spawn permission, Desktop explains the grant and can start the space after it is given.
- edb6664: New agents now start on a running Manager while an installed update is waiting to activate. Before, that start could be refused with a message about a missing connector set.
- 29e32ed: Usage telemetry no longer includes your space names and project folders when a command can't tell which space you mean. It also masks a path with a single folder after `~` or a drive letter, such as `~/notes` or `C:\project`.
- 3ca0795: Desktop reports when saved conversation access could not be retired at sign-out. Cotal refuses redirects from the provider's sign-out endpoint and keeps the local sign-in if revocation was not confirmed.
- f1141ef: `cotal update --self` no longer reports a Manager hosted by the background service as outside it, and no longer prints a command to stop that Manager.
- eb0c3eb: After an update replaces a hosted Manager, `cotal update` also names the replacement that is answering and its seat count. It no longer names only the Manager it replaced.
- fd3fae2: Windows background service helpers explicitly load the system PowerShell modules they need so that automatic module discovery does not stall hosted Manager startup or other service operations.
- 52e027c: When a Windows hosted Manager cannot start, Cotal reports the task helper's actual error and exit status instead of its encoded PowerShell command.
- d0a69e4: A refused and rolled-back Windows update with no background service installed no longer leaves a temporary package folder in the npm prefix. The update's npm worker mapped the installed `creation.node` while npm replaced the package, so Windows refused to delete npm's retired copy. The worker now maps a private copy instead, made in the update's own scratch folder after the installed file matches the build receipt beside it, and the update stops with a plain message if that check or the private folder fails. An update from an earlier release still runs its old worker for its first npm step.
- Updated dependencies [b8f0fef]
- Updated dependencies [1f18c48]
- Updated dependencies [b76ff3f]
- Updated dependencies [1ec212a]
- Updated dependencies [8d7f825]
- Updated dependencies [e088aa7]
- Updated dependencies [261d0ba]
- Updated dependencies [edb6664]
- Updated dependencies [3ca0795]
- Updated dependencies [b05210b]
- Updated dependencies [012a127]
- Updated dependencies [d0a69e4]
  - @cotal-ai/core@0.198.0
  - @cotal-ai/workspace@0.198.0
  - @cotal-ai/delivery@0.198.0
  - @cotal-ai/connector-core@0.198.0
  - @cotal-ai/auth@0.198.0
  - @cotal-ai/cli@0.198.0
  - @cotal-ai/manager@0.198.0
  - @cotal-ai/registry@0.198.0
  - @cotal-ai/runtime@0.198.0
  - @cotal-ai/owner-session@0.198.0
  - @cotal-ai/seat@0.198.0

## 0.197.1

### Patch Changes

- 31d0d96: Linux automatic updates report a timeout after 30 minutes without interrupting the running service. The next scheduled attempt can recover once systemd confirms that the updater and its descendants have stopped.
- bc94a06: Linux self-updates honor explicit consent to stop hosted agents when the background service is waiting to activate. Older updaters that cannot pass consent tell you to retry with the installed CLI.
- Updated dependencies [31d0d96]
  - @cotal-ai/cli@0.197.1
  - @cotal-ai/workspace@0.197.1
  - @cotal-ai/manager@0.197.1
  - @cotal-ai/auth@0.197.1
  - @cotal-ai/delivery@0.197.1
  - @cotal-ai/runtime@0.197.1
  - @cotal-ai/connector-core@0.197.1
  - @cotal-ai/registry@0.197.1
  - @cotal-ai/core@0.197.1
  - @cotal-ai/owner-session@0.197.1
  - @cotal-ai/seat@0.197.1

## 0.197.0

### Minor Changes

- 7648105: The Cotal app shows "Updating agent app connectors for <space>" with the elapsed time while a hosted Manager repairs its connectors at start, and offers one Repair action only when that start ends refused. The daemon publishes the repair as a `startupPhase` of `{ kind: "connector-repair", startedAt }` on the Manager's status and clears the earlier refusal when the repair starts, so the app does not read reason strings.

### Patch Changes

- 5c2ffe7: The desktop app always shows the space of a running agent, and shows the full folder path as a tooltip when the path is cut off.
- 713023c: When an update prevents a Manager from starting and no verified native service owns the daemon, Cotal now shows the command to restart it instead of promising automatic activation.
- be11a6c: `cotal update` follows the background service through deferred activation so a retired Manager registration cannot make a successful update report failure.
- 1de7204: In the desktop app, Home returns to the computer overview at once while setup or Repair finishes in the background. The overview and the tray show a space that is starting, refused or unreachable, and a failed removal stays visible until it clears.
- 4d60978: Repair in the desktop app leaves out registrations from spaces this computer no longer uses.
- cb38a70: After an automatic update, the desktop app says on the connection screen that it is restarting the background service and names the spaces that are still starting. A start that fails offers Repair.
- 59db75b: Browser Use is not published in this release. The CLI no longer suggests installing the unpublished extension when it sees the `browser-use` command.
- fd2b793: Cotal reconciles a missing connector selection before starting a hosted Manager on Linux or macOS. The installed CLI checks its connector selection even when the shared seed stamp names the installed release. When npm cannot reach the registry during connector reconciliation, Cotal reports the registry problem and tells you how to retry the update.
- 34a2670: A hosted Manager startup reports a refused status request and tells you which scope to ask the space owner for. It keeps the refusal until you retry setup.
- 40c86bb: Linux pnpm global installations can keep hosted Managers running across updates by retaining a verified copy of their installed dependencies.
- 0355596: On Linux, starting the background service waits while systemd reports startup progress. Restoring remembered connections reports progress as each space completes.
- f51e321: Linux daemon workers and hosted Managers can start on older systemd releases that reject environment variable names without values. Their environment is passed through private files without putting values on the command line.
- ea9e039: The Linux daemon extends its systemd startup window as the worker completes startup steps. The native status shows the last checkpoint, and a stalled worker reports what it was waiting for.
- f358439: Cotal reports a missing or invalid published program selection before starting. Package manager replacements can still start their own program and explain when they leave an obsolete selection behind.
- 0355596: Updates keep waiting while the background service and hosted Managers make startup progress. A definitive refusal is reported immediately, and a stalled update names the last observed state.
- 9240325: On Windows, you can now choose **Update Codex** in Agent apps when an older standalone Codex blocks installation. The row names the folder, shows progress while the installer runs, and tells you when Codex is installed or what to do next.
  
  The installer checks your current Windows Path for an npm- or Bun-managed copy, and progress tells you when it keeps one. Cotal uses the verified executable for agent apps and plugin refreshes even when terminals find a different copy first. If an update fails, Agent apps keeps the folder visible and shows the next action. When it offers Check again, it reads the current status without retrying the update. If the installer already replaced Codex and verification is pending, Try again verifies and records the new copy from the original standalone installation without running the installer again.
- 8a78ecf: On Linux, the daemon log and `cotal daemon status` explain why the background service could not start its worker. Status gives a journal command and reports when a later start recovers.
- Updated dependencies [7f8807b]
- Updated dependencies [be11a6c]
- Updated dependencies [59db75b]
- Updated dependencies [fd2b793]
- Updated dependencies [713023c]
- Updated dependencies [40c86bb]
- Updated dependencies [9b96efc]
- Updated dependencies [1b4c40a]
- Updated dependencies [84272a4]
- Updated dependencies [9240325]
  - @cotal-ai/cli@0.197.0
  - @cotal-ai/workspace@0.197.0
  - @cotal-ai/auth@0.197.0
  - @cotal-ai/core@0.197.0
  - @cotal-ai/manager@0.197.0
  - @cotal-ai/delivery@0.197.0
  - @cotal-ai/runtime@0.197.0
  - @cotal-ai/connector-core@0.197.0
  - @cotal-ai/registry@0.197.0
  - @cotal-ai/owner-session@0.197.0
  - @cotal-ai/seat@0.197.0

## 0.196.0

### Patch Changes

- c4b5c0b: The shell installer now leaves a runnable `cotal` launcher when the Cotal app is already installed on macOS or Linux. The launcher runs the app's bundled command, and updates still come from the app.
- d1da612: Linux daemon installs can start from an empty explicit daemon home. The service creates its private runtime directory on first start.
- 2d41acc: Hosted Manager status explains why the process went away. It distinguishes a startup deadline stop, a clean exit, a failure with recent stderr, and a disappearance without a known exit status.
- 6eeb184: The CLI entry file no longer uses syntax that older Node versions cannot parse.
- 5b11c07: Linux background service updates keep local status watches and machine endpoint connections open. The service keeps those connections while systemd replaces its worker. An update from 0.192.0 or 0.193.1 keeps the machine registration and re-establishes the connections once.
- b1eebcc: The Linux background service starts again when run from a source checkout. Installed packages still verify their private daemon runtimes before serving.
- 6e6c482: Fix Linux background service setup when the installed Node executable is owned by another account or is group- or world-writable. Cotal copies the Node executable already running into private storage, so its retained Managers can keep running across updates.
- 1c1ef44: Linux installations with linked dependencies can start the background service and host Managers again. The service reports when it needs a restart to activate an update.
- d9e3f17: Hosted Managers can keep starting as long as they make progress. Status shows elapsed startup time and the last startup line, and the background service stops a stalled attempt after 90 seconds without progress.
- 41959e2: Manager startup reports completed contract verification, verified eviction, and predecessor-goal examination while recovery is running.
- 241fb0c: Hosted Managers keep using their desktop app installation's connector set after an update. A retained app runtime uses the original installation identity to find connectors for the version it is running. When the app cannot confirm its connector generation, the Manager stays stopped and the background service offers Repair.
- e16b13b: The background service tries to repair a mismatched app connector set before refusing to start a Manager. It keeps an answering Manager running during repair.
- b93a11e: Managers keep answering requests while a spawn waits for an installation update to finish. Seat launches still hold the installation lock when recording the connector copy they will use.
- d9db3e2: Cotal Desktop checks for newly available spaces when you open Add to another space. If the check fails, you can retry in the picker without disconnecting this computer.
- b16c75e: Windows npm updates can restore the previous version when connector reconciliation refuses. The updater avoids loading the installed seat DLL when no background service needs it. Connector retention still requires a private config folder, and the shared Windows path check rejects Network Service-owned drive roots for both retention and CLI extension staging.
- Updated dependencies [6937d89]
- Updated dependencies [e416666]
- Updated dependencies [2f42199]
- Updated dependencies [d094b0c]
- Updated dependencies [5b11c07]
- Updated dependencies [41959e2]
- Updated dependencies [9ce7848]
- Updated dependencies [241fb0c]
- Updated dependencies [b93a11e]
- Updated dependencies [025ae27]
- Updated dependencies [16079b6]
- Updated dependencies [e455922]
- Updated dependencies [182dd48]
- Updated dependencies [b16c75e]
  - @cotal-ai/cli@0.196.0
  - @cotal-ai/core@0.196.0
  - @cotal-ai/manager@0.196.0
  - @cotal-ai/workspace@0.196.0
  - @cotal-ai/seat@0.196.0
  - @cotal-ai/auth@0.196.0
  - @cotal-ai/connector-core@0.196.0
  - @cotal-ai/delivery@0.196.0
  - @cotal-ai/registry@0.196.0
  - @cotal-ai/runtime@0.196.0
  - @cotal-ai/owner-session@0.196.0

## 0.195.0

### Minor Changes

- 2d95004: Windows background service updates can keep hosted Managers and their agents running. Managers started by the new service run in separate scheduled tasks and keep their mesh leases across service replacement or recovery. A first update from an older Windows service still waits for its agents to finish.

### Patch Changes

- 971ce04: Desktop updates now finish on slow connections, and interrupted downloads can be retried in the app. Cotal offers to restart only after the download has been verified.
- Updated dependencies [2b058ea]
- Updated dependencies [2d95004]
  - @cotal-ai/auth@0.195.0
  - @cotal-ai/workspace@0.195.0
  - @cotal-ai/connector-core@0.195.0
  - @cotal-ai/cli@0.195.0
  - @cotal-ai/manager@0.195.0
  - @cotal-ai/delivery@0.195.0
  - @cotal-ai/runtime@0.195.0
  - @cotal-ai/registry@0.195.0
  - @cotal-ai/core@0.195.0
  - @cotal-ai/owner-session@0.195.0
  - @cotal-ai/seat@0.195.0

## 0.194.0

### Minor Changes

- 0f97b1e: Your account can now set up the agent app connections on a computer again when one of its own spaces stopped on them, as Repair does on the computer. Agents that are running, of this account or another, are not interrupted: the repair writes the connections beside the ones they use, and they keep theirs until they restart.

### Patch Changes

- bd423aa: A daemon installed or repaired with `DO_NOT_TRACK=1`, `COTAL_TELEMETRY_DISABLED=1` or `COTAL_TELEMETRY=off` now stays off. The background service starts with its unit's environment and never saw those variables, so it reported at the level in `~/.cotal/telemetry.json`, `regular` by default. The install or repair now records `off` in that file before the service starts. An install without those variables never switches a recorded `off` back on. The unit files are unchanged, so an update does not rewrite or restart the service. `docs/telemetry.mdx` now says which processes the variables reach.
- 73d755a: On macOS, the background service no longer restarts every ten seconds while another daemon serves the same daemon home. When the service is refused because another process holds the daemon's lifetime lock, it logs the other process's pid and version once and waits for that process to exit. It then exits, and launchd starts it again, so it takes over without a restart loop. Linux and Windows are unchanged.
- 5288d3d: The desktop app shows available installer updates on macOS and Windows without an updater key, even when the background service is stopped.
- dfc735d: Signing out now reports when a newer login was kept and preserves the daemon's saved account space records. The CLI and desktop explain that the newer sign-in was kept.
- 40dbfb0: Keep running agents and their hosted Managers connected when the Linux background service activates an installed update or recovers from a crash. Status shows the version of each retained Manager. The desktop app can use compatible controls while an older background service waits for its agents to finish.
  
  Signing out on this computer stops its hosted Managers without revoking remote registrations. Explicitly enable the space again to resume hosting after a local sign-out.
  
  A slow Linux Manager launch has the same identity wait as the Manager startup budget. If identity arrives after that wait, the daemon can adopt the original unit without another setup command.
- 5ef9fd0: On macOS, the background service can update while hosted agents keep running. Managers started by the updated service run in separate LaunchAgents, so they keep their agents and mesh connections when the daemon changes version or recovers from a crash. An update from an occupied legacy service waits for its agents to finish before activating.
- e0067c2: Restore the Linux background service record after systemd reload without stopping the running service or its agents.
- 1b78fc1: On Windows, `npm install -g cotal-ai` and `cotal update --self` no longer fail with "Cotal could not check for the installed Cotal app." on a busy computer. Before npm writes the `cotal` command, the package asks Windows PowerShell whether the Cotal app already provides it, and it gave PowerShell 5 seconds. On a computer that was busy, PowerShell took longer to start, the install failed, and an update put the previous release back. The limit is now 60 seconds.
- 41eaf70: On Windows, the app's own update no longer stops on a dialog. Closing the app now ends the background helpers it started, and setup closes any Cotal window reopened during the update before it replaces files. If a Cotal command is still running from the installation, setup changes nothing and the app asks you to close it, then Try again. If a file still can't be replaced after a few retries, setup stops instead of skipping it, the app opens on its own, and it finishes the update by itself once, or with Install again. A Cotal window opened while setup is still running now says the update is in progress, instead of offering the installer.
- Updated dependencies [ae44f74]
- Updated dependencies [bd423aa]
- Updated dependencies [d60d6d3]
- Updated dependencies [dfc735d]
- Updated dependencies [4bafe54]
- Updated dependencies [40dbfb0]
- Updated dependencies [210c1b4]
- Updated dependencies [ae8b47f]
- Updated dependencies [5ef9fd0]
- Updated dependencies [e7587ef]
- Updated dependencies [672f458]
- Updated dependencies [5ebe3da]
- Updated dependencies [c6a5438]
- Updated dependencies [2a5e1d9]
- Updated dependencies [e5d1b10]
  - @cotal-ai/manager@0.194.0
  - @cotal-ai/workspace@0.194.0
  - @cotal-ai/core@0.194.0
  - @cotal-ai/auth@0.194.0
  - @cotal-ai/cli@0.194.0
  - @cotal-ai/delivery@0.194.0
  - @cotal-ai/runtime@0.194.0
  - @cotal-ai/connector-core@0.194.0
  - @cotal-ai/registry@0.194.0
  - @cotal-ai/owner-session@0.194.0
  - @cotal-ai/seat@0.194.0

## 0.193.1

### Patch Changes

- 5076c22: On Linux and macOS, the desktop app's Repair and its connector setup after an app update are no longer refused while agents or a Manager run. They write the connectors beside the copy running agents use, as an installed CLI does, and running agents keep their copy until they restart.
- 7ae18d0: Restore the Linux background service record and its connection without stopping running agents when the daemon home is lost.
- Updated dependencies [5076c22]
- Updated dependencies [5c52ec8]
- Updated dependencies [3b45b0d]
  - @cotal-ai/workspace@0.193.1
  - @cotal-ai/cli@0.193.1
  - @cotal-ai/auth@0.193.1
  - @cotal-ai/delivery@0.193.1
  - @cotal-ai/manager@0.193.1
  - @cotal-ai/runtime@0.193.1
  - @cotal-ai/connector-core@0.193.1
  - @cotal-ai/registry@0.193.1
  - @cotal-ai/core@0.193.1
  - @cotal-ai/owner-session@0.193.1
  - @cotal-ai/seat@0.193.1

## 0.193.0

### Minor Changes

- 09db1ee: See where the background service runs and review which agents will stop before stopping, restarting, or removing it in Settings. Stop and Restart now require confirmation even when no agents are running, and Restart can start a stopped service on all three platforms.

### Patch Changes

- 442a616: Connector seeds, repairs, adds and removals no longer change the connectors that running agents use. They work on a copy that new launches switch to when the change is complete, and Cotal removes an earlier copy once no running process uses it.
- 340c237: An offline update repairs connectors again instead of stopping with "extension set requires its caller's prefix writer lock". A connector change no longer makes the next check treat every built-in connector as damaged.
- 2e030f0: A connector change from one Cotal home no longer removes the connector copy that a Manager of another home is starting from.
- 07a5b9a: A connector Repair or extension change that fails because Cotal cannot record which copy the process is using no longer blocks later changes. Before, a long-running host kept the lock after that failure, so the next Repair on the same computer waited for the host to exit, and the host's own next change skipped the side-by-side copy.
- bbd1df4: Separate automatic update status reporting from the daemon scheduler. Update timing, retry limits, and status output are unchanged.
- 253ee13: On a full disk the background service no longer fails a request while writing its own log, its log keeps the latest output instead of the first 64 KiB, the app shows the disk-full message without a terminal step, and status reports the free space the service can actually write.
- 4d487bc: When `--daemon-home` names the shared Cotal home, explain how to select the default daemon or a separate daemon in both text and JSON output.
- 76facb3: After you add a space in the desktop app, Open dashboard shows computers in that space even if your browser last opened a different one.
- 3933a76: When the disk is full, setting up the background service from the Cotal app now shows the app's "Your disk is full" screen instead of a general failure that pointed to a log that could not be written. On a new computer with a full disk, Cotal commands no longer crash while saving usage-data settings; that run sends no usage data.
- afe600e: The app and a new terminal use the same Cotal on macOS and Windows. Opening the app preserves replaced launchers, including local edits. When the background service still uses the terminal installation, that installation and its launchers stay in place.
- d7375cc: On Linux, the terminal and the Cotal app now run the same Cotal whichever was installed first. The shell installer no longer adds a second copy when the app is installed, and the app points an earlier shell install's `cotal` command at its own installation when it starts. If the background service still runs from the earlier copy, that copy stays in place.
- 0bafb85: After Cotal sets aside an unreadable connector selection, it no longer removes the connector copy that record named. Before, the next connector change or a rolled-back update deleted that copy. Cleanup now removes only copies that a connector change made or replaced.
- b160b3c: Reclaim unused older connector sets after an update commits, and explain why any sets stay without asking you to run another command.
- 9cf50b0: Keep the Manager responsive while a spawn waits for another command to finish changing installed extensions.
- c5b90f0: Back off after a failed automatic update and stop after two attempts at the same release, even when old recovery records must be retained.
- 7413e98: Keep workflows and agents running during an update, name the workflow holding activation back, and activate the installed release when the service is idle.
- 2365009: A busy or failing sign-in provider while a space starts no longer reports that the Manager could not start or offers Repair; it reports that the space can't be used from this computer right now, and the sign-in is kept.
- 9725948: Finish updates without rolling back or pausing automatic updates when a hosted Manager cannot reach its broker after restart.
- Updated dependencies [ba05bae]
- Updated dependencies [93b87ad]
- Updated dependencies [5b424e5]
- Updated dependencies [9bed18b]
- Updated dependencies [5731bb2]
- Updated dependencies [3ee646e]
- Updated dependencies [ab23d80]
- Updated dependencies [8e93317]
- Updated dependencies [89bc3b4]
- Updated dependencies [4358e36]
- Updated dependencies [09db1ee]
- Updated dependencies [40e467b]
- Updated dependencies [3b6f2d8]
- Updated dependencies [2832355]
- Updated dependencies [442a616]
- Updated dependencies [340c237]
- Updated dependencies [2e030f0]
- Updated dependencies [07a5b9a]
- Updated dependencies [91f252e]
- Updated dependencies [427d6c3]
- Updated dependencies [253ee13]
- Updated dependencies [0a93307]
- Updated dependencies [3933a76]
- Updated dependencies [fb4ae42]
- Updated dependencies [b07d1cb]
- Updated dependencies [6d2c526]
- Updated dependencies [c276ec7]
- Updated dependencies [28c5a5c]
- Updated dependencies [8947cfe]
- Updated dependencies [b5f211e]
- Updated dependencies [b67500a]
- Updated dependencies [a7c1568]
- Updated dependencies [7bb6047]
- Updated dependencies [750d352]
- Updated dependencies [75d84a4]
- Updated dependencies [05702e9]
- Updated dependencies [9334036]
- Updated dependencies [569e8be]
- Updated dependencies [49dd849]
- Updated dependencies [9844677]
- Updated dependencies [bf5de99]
- Updated dependencies [3f61ea5]
- Updated dependencies [d7375cc]
- Updated dependencies [0bafb85]
- Updated dependencies [e7df3f5]
- Updated dependencies [19ca372]
- Updated dependencies [fbcbb1a]
- Updated dependencies [dc71cca]
- Updated dependencies [266fb23]
- Updated dependencies [66118c8]
- Updated dependencies [8847fce]
- Updated dependencies [54ec683]
- Updated dependencies [0649c1b]
- Updated dependencies [ab5752c]
- Updated dependencies [4b03153]
- Updated dependencies [82c8105]
- Updated dependencies [3af2def]
- Updated dependencies [a32e986]
- Updated dependencies [084d8b0]
- Updated dependencies [7cfb917]
- Updated dependencies [de8a8cd]
- Updated dependencies [769b8bb]
- Updated dependencies [1165bfa]
- Updated dependencies [418acaa]
- Updated dependencies [9e65544]
- Updated dependencies [b5421e8]
- Updated dependencies [3dbaebb]
- Updated dependencies [fb8b555]
- Updated dependencies [b160b3c]
- Updated dependencies [26d8526]
- Updated dependencies [82cdb72]
- Updated dependencies [9cf50b0]
- Updated dependencies [2052867]
- Updated dependencies [c5b90f0]
- Updated dependencies [7413e98]
- Updated dependencies [77b1120]
- Updated dependencies [0baafcd]
- Updated dependencies [0640c1e]
- Updated dependencies [e74b857]
- Updated dependencies [2aa7945]
- Updated dependencies [329441e]
- Updated dependencies [03863d4]
- Updated dependencies [31a381e]
- Updated dependencies [706012d]
- Updated dependencies [6046ad7]
- Updated dependencies [b0d4cbd]
- Updated dependencies [341971c]
- Updated dependencies [ec74203]
- Updated dependencies [0971f11]
- Updated dependencies [888295f]
- Updated dependencies [afad0ca]
- Updated dependencies [1305804]
- Updated dependencies [5f78961]
- Updated dependencies [6ba071c]
- Updated dependencies [9b67c97]
- Updated dependencies [710fdf8]
- Updated dependencies [885598d]
- Updated dependencies [a8e7dc2]
- Updated dependencies [f618935]
- Updated dependencies [369dc76]
- Updated dependencies [baf3acc]
- Updated dependencies [e3dcf0e]
- Updated dependencies [34fe55e]
- Updated dependencies [2365009]
- Updated dependencies [a8fa85f]
- Updated dependencies [c56eda0]
- Updated dependencies [cc379fe]
- Updated dependencies [0752230]
- Updated dependencies [9725948]
- Updated dependencies [95869d7]
- Updated dependencies [cfe4344]
- Updated dependencies [b3c7c3b]
- Updated dependencies [a8c8040]
  - @cotal-ai/auth@0.193.0
  - @cotal-ai/core@0.193.0
  - @cotal-ai/cli@0.193.0
  - @cotal-ai/workspace@0.193.0
  - @cotal-ai/manager@0.193.0
  - @cotal-ai/connector-core@0.193.0
  - @cotal-ai/delivery@0.193.0
  - @cotal-ai/owner-session@0.193.0
  - @cotal-ai/registry@0.193.0
  - @cotal-ai/runtime@0.193.0
  - @cotal-ai/seat@0.193.0

## 0.192.0

### Minor Changes

- ef3710b: Set a Manager's new-spawn slot limit from 1 to 120 with `cotal up --max-agents` or `cotal supervise --max-agents`, without limiting recovery of existing seats.
  Keep the ceiling at 50 or below on a computer whose Cotal desktop app is older than this release, and update the app before raising it because older versions cannot list agents in a space that reports more than 50.

### Patch Changes

- 18f7366: Reconcile out-of-date bundled and verified cached extensions with `cotal update --self` when npm is offline or the registry is unreachable, and report any work that remains.
- dab803c: Keep the selected daemon home in the login command printed when a catalog refresh needs sign-in.
- 32eb7a8: Show the reason when `cotal_connect` fails during CLI startup or the account service rejects the computer's sign-in.
- 4ec3f98: Report that a computer was removed from its account even when the account service also rejects its sign-in.
- dcd3ad8: Reject malformed space names in daemon connect-check and register before trying to reach the daemon.
- 09511f2: When a daemon start finds a socket with no matching lifetime record, direct the operator to inspect the socket instead of suggesting a status check that can lead back to the same refused start.
- 593eadd: Settings shows the recorded background service in one sentence, with Stop and Start on that row. When the version cannot be read, that sentence says version unknown. On Linux, Restart asks first when agents are listed, names each agent and its space, and restarts once with automatic start left on. It waits for that unit's own stop and start. It does not record a stop you did not make. If the restart is still running, Settings says the background service is still restarting and offers Check again. That restart keeps the repair lock until the unit leaves activating or deactivating. If that restart does not finish, Settings says whether automatic start is still on and offers Start service only when it is off. When another process holds the repair lock, Settings says the background service is busy and offers Check again. Pressing Check again on that row, or while the service is still restarting, stays Check again. A confirmation matches a stable id, so two hosts with one name cannot swap. When the agents cannot be read, Check again is offered once, then Repair. Remove deletes the local service records and does not deregister this computer in Cotal Cloud. Stop asks "Stop the background service?" and lists a starting agent host the same way. Stop again is offered when the stop was not sent, the service could not be checked, or a lock is held. Any other confirmed refusal keeps its own button. A service owned by another user account says it belongs to that account, so this app can't stop it, and offers no button. An uncertain stop is re-read until the service is stopped or 10 seconds pass. After Remove, the sidebar says Not set up at once. When the background service could not be read, Settings offers Repair.
- 425276a: A web page or terminal client can now read an agent's session from the new public package `@cotal-ai/owner-session`: `openSession` over a transport the host provides gives one state with the agent's ordered transcript, its prompts under the agent endpoint's reader rules, and what the owner sent, followed to a final state, with no Node code. Three existing readers take some of its helpers and keep their own state: the ACP bridge checks prompts with its `promptRefusal`, `plainOptions` and `neutralise`, so a prompt whose options share an id is no longer offered; `@cotal-ai/workspace/owner-session` reads frames with its `decodeFrame` and pairs history with its `companionOf`; and the `cotal console` tool-call view uses the same decoder, so it drops a frame another sender put on an agent's event channel and shows tool arguments and results only from the payload rail. The ACP bridge also no longer offers a prompt whose full read names another prompt or is already sent or closed.
- 643c26b: When a pinned agent launch cannot read the account's PATH, tell the user to check PATH and try again instead of restoring the agent app.
- 2338abf: Reclaim unused older connector sets after seeding and explain why other sets remain on disk.
- bdd9cbd: Restore missing Linux background service records and repair damaged Linux and Windows records without interrupting the service or its agents.
- 149290c: Keep the Windows background service running during automatic updates, preserve a deliberate Stop, and leave automatic start unchanged when Start cannot connect to the service.
- e3cc9df: On a Mac, the Cotal app no longer registers its background service while it runs from a disk image or an App Translocation folder (a copy that will be gone later). The window says so and shows one Move to Applications button, which copies Cotal to Applications and reopens it there. On a new computer this happens when you sign in, before any space is chosen, so the copy in Applications opens at sign-in and you sign in again there. When it happens as you connect a space, the copy in Applications carries on connecting that space by itself. Only that move carries setup on: the app's own move offer, or `--relocated` passed by hand, reopens Cotal waiting for you. An existing copy in Applications is never replaced. If one is already there, the window offers to open it. Move to Applications also clears the "downloaded from the internet" mark that macOS keeps on the copy it just made in Applications, and only on that copy, after checking that the copy is signed as this same app. Without it, macOS reopened the moved copy from a temporary place again, so a person who pressed Move ended up back where they started. If the copy can't be confirmed or the mark can't be cleared, the move removes the copy it made and the window offers the move once more. If that fails the same way again, the window offers the installer instead. An update found from such a copy uses the same sentence and the same button. The built-in updater still refuses to update in place only a copy in Downloads or under `/Volumes`, as before, and offers Move to Applications for it. Repair from such a copy stops nothing and never takes the background service over. It fixes any other step that needs it, then offers Move to Applications.
  
  Only a new registration from the app is refused. A terminal install is never refused for where it is, and `cotal update --self`, `cotal daemon status` and repairs of a service that is already registered complete as before wherever Cotal is.
  
  Repair, the app's move offer and Open at login now use one definition of a temporary copy: under App Translocation, or on a volume mounted read-only. Repair moves a service whatever its version only when the recorded copy is gone or is in one of those places. A copy in Downloads or on a writable external disk is an ordinary copy again: it sets up, and Repair keeps the version check, so it never replaces a newer copy there. The built-in updater keeps its own rule unchanged: it won't update a copy in Downloads or under `/Volumes` in place, and offers Move to Applications instead.
- 32907d5: A space removed on this computer no longer sits in the main space list with an Add button. Those spaces are listed under "Other spaces in your account (N)", which opens them with Add. A removed space that still needs a fix stays in the main list with that fix, and moves under Other spaces once the fix is gone. A space that is still on this computer stays in the main list.
- 1cc5c76: Keep seat locks, hosted Manager cleanup, and computer vitals working when an update removes the previous release files.
- 5b7297c: After starting a service with `--daemon-home`, print a readiness check for that daemon instead of the default one.
- c94a54b: On Windows, when the uninstaller stops because a step could not finish, it now writes which step stopped and why to `%LOCALAPPDATA%\CotalSetup\uninstall-message.txt`, so a silent uninstall's failure can be explained. A later uninstall that gets past those steps removes the file.
- Updated dependencies [1c96e58]
- Updated dependencies [514ac83]
- Updated dependencies [f9d2250]
- Updated dependencies [14502cd]
- Updated dependencies [3190afb]
- Updated dependencies [18f7366]
- Updated dependencies [7656b13]
- Updated dependencies [8279621]
- Updated dependencies [9721582]
- Updated dependencies [44d02ee]
- Updated dependencies [1b6502f]
- Updated dependencies [7b06f82]
- Updated dependencies [254847c]
- Updated dependencies [8cf84fe]
- Updated dependencies [b1f4bce]
- Updated dependencies [7d64339]
- Updated dependencies [80e3722]
- Updated dependencies [88aee3d]
- Updated dependencies [19165fa]
- Updated dependencies [3d1075c]
- Updated dependencies [d200437]
- Updated dependencies [5793800]
- Updated dependencies [80a3054]
- Updated dependencies [32eb7a8]
- Updated dependencies [e8edab8]
- Updated dependencies [b15fe88]
- Updated dependencies [6da97ba]
- Updated dependencies [0e15cf7]
- Updated dependencies [f982d37]
- Updated dependencies [7503f8c]
- Updated dependencies [2adf323]
- Updated dependencies [c8cbff9]
- Updated dependencies [9e13b96]
- Updated dependencies [329e3a8]
- Updated dependencies [440df45]
- Updated dependencies [84ec4cf]
- Updated dependencies [e4ce290]
- Updated dependencies [06bfe89]
- Updated dependencies [f1c71d7]
- Updated dependencies [8458792]
- Updated dependencies [e71774a]
- Updated dependencies [1ea630a]
- Updated dependencies [df2df86]
- Updated dependencies [84d6d95]
- Updated dependencies [37a1e8f]
- Updated dependencies [cfecdb5]
- Updated dependencies [5658322]
- Updated dependencies [2270745]
- Updated dependencies [425276a]
- Updated dependencies [1e4eac7]
- Updated dependencies [d6da33c]
- Updated dependencies [643c26b]
- Updated dependencies [ae174d4]
- Updated dependencies [47e51ec]
- Updated dependencies [e0c4169]
- Updated dependencies [6b488f4]
- Updated dependencies [1686957]
- Updated dependencies [2338abf]
- Updated dependencies [4035edc]
- Updated dependencies [9affd39]
- Updated dependencies [4e2a411]
- Updated dependencies [01c3b9a]
- Updated dependencies [1cc5c76]
- Updated dependencies [3be50e0]
- Updated dependencies [b1ab02a]
- Updated dependencies [ec42adc]
- Updated dependencies [abd791b]
- Updated dependencies [ef3710b]
- Updated dependencies [97b2d6f]
- Updated dependencies [922cda4]
- Updated dependencies [19f81c7]
- Updated dependencies [a86e989]
- Updated dependencies [a40999b]
- Updated dependencies [aa8c6ee]
- Updated dependencies [f85951d]
- Updated dependencies [a022eb6]
- Updated dependencies [0fa2ddd]
- Updated dependencies [41f3259]
- Updated dependencies [65db4ce]
- Updated dependencies [b70d42d]
- Updated dependencies [96a3832]
- Updated dependencies [b094ade]
- Updated dependencies [8092167]
- Updated dependencies [85e283e]
- Updated dependencies [fb87db0]
- Updated dependencies [11522a1]
- Updated dependencies [5cd2165]
- Updated dependencies [827d79f]
- Updated dependencies [1bcee65]
- Updated dependencies [3b8da91]
- Updated dependencies [65dab77]
- Updated dependencies [8953706]
- Updated dependencies [40024db]
- Updated dependencies [ea43722]
- Updated dependencies [8100f4f]
- Updated dependencies [50055c0]
- Updated dependencies [e44830c]
- Updated dependencies [b1ca6b5]
- Updated dependencies [f837976]
  - @cotal-ai/cli@0.192.0
  - @cotal-ai/core@0.192.0
  - @cotal-ai/connector-core@0.192.0
  - @cotal-ai/owner-session@0.192.0
  - @cotal-ai/workspace@0.192.0
  - @cotal-ai/auth@0.192.0
  - @cotal-ai/manager@0.192.0
  - @cotal-ai/runtime@0.192.0
  - @cotal-ai/seat@0.192.0
  - @cotal-ai/delivery@0.192.0
  - @cotal-ai/registry@0.192.0

## 0.191.0

### Minor Changes

- abe0858: Signing out disconnects this account's spaces on this computer before revoking the provider session. Cotal asks before stopping hosted agents, keeps a stopped service stopped, and preserves account bindings for the next sign-in. Where local recovery is possible, **Sign out on this computer only** clears this account's local sign-in and spaces without touching another account's sign-ins or agents. The provider session is not revoked. If cleanup stops partway through, Cotal reports what changed.

### Patch Changes

- 64f9df2: Report why a Windows daemon stop did not complete and whether automatic start is on, off, or unknown in JSON output.
- d147eb7: A hosted Manager can find agent applications installed after Setup, including in a new folder on your account’s PATH. The next status check or agent launch looks again without restarting the background service or Manager. If the account PATH read fails or takes longer than 1.5 seconds, Cotal keeps the last known PATH and explains the failed read when it can’t find an app. A pinned executable on the original service PATH remains usable after a profile change. If the pinned file disappears, or a profile-only pin leaves PATH, Cotal refuses to launch a different copy. For Claude, an explicit status check starts wake setup in the background with the executable the Manager found. Claude stays unavailable until setup succeeds.
- df38ae8: Linux desktop: Check now reads the release feed itself, so it works with the background service stopped or not set up. A newer version shows "Version X is available" with a download for the way this copy was installed (.deb or .rpm, from a marker each package carries), or the release page when that can't be told. A failed check is shown in the Updates row and on the last-check line. Settings says when the background service is stopped or not running, with one button that starts or sets it up, and the bridge no longer says "daemon" for a service that isn't set up yet.
- 47c4d7a: Stop retrying closed machine service proposals during account polls and show why the space refused them.
- 2cb3cb2: After Repair, the desktop app shows one line saying what was fixed, then only the steps that still need you, each with its own button. Steps that are done or needed no change aren't listed, each step and space appears once, and the finished screen has one Done button.
- 4f09783: `cotal run` loads the workflow surface and the auth provider without the rest of the CLI, so a status read can report a restarting authority inside the caller's deadline.
- 4180a1c: The space list on the Connection page lines up again. Each space row keeps its name, its state and its button in the same three columns, so a long or short space name no longer moves the state sideways. When the row is too narrow for three columns, the name sits above the state and the button, and a normal word stays on one line. The "Spaces can also be managed in the dashboard." note sits at the same inset as the rows. An empty add-space area draws no extra line at the bottom of the card. The card keeps its distance from the buttons above it when its heading is hidden.
- 9482483: Retry one busy Linux daemon socket connection before uninstall sends a shutdown request. Keep the same process verification and leave shutdown itself unretried.
- 2715e31: Desktop on macOS and Windows: the update banner on the main screen now offers Restart to update, the same action as Settings, instead of a download of the disk image or setup file. A Mac copy running from a disk image or another temporary location is offered Move to Applications, with a sentence saying a move is needed to update it, and while that copy is being moved the banner says "Moving Cotal to Applications…". While the verified update is still downloading the banner says so and offers nothing to download. While the newest release is still being prepared, the banner says "The newest release is still being prepared." and offers the installer download, as Settings does. If the restart or move is refused, the reason is shown on the main screen, and a failed update says to choose Restart to update to try again. A build that cannot update itself, such as the Linux packages, still offers the installer download.
- c23364e: Preserve daemon endpoint refusal codes in update telemetry when Manager continuity cannot be checked. Keep local runtime paths and permission details out of the event.
- Updated dependencies [1a05f34]
- Updated dependencies [16647df]
- Updated dependencies [a8b0f5e]
- Updated dependencies [3eae065]
- Updated dependencies [344f585]
- Updated dependencies [7fb4bb7]
- Updated dependencies [43ce161]
- Updated dependencies [c090b36]
- Updated dependencies [9b4514b]
- Updated dependencies [abe0858]
- Updated dependencies [e265ae1]
- Updated dependencies [7e5d390]
- Updated dependencies [d147eb7]
- Updated dependencies [937fcd5]
- Updated dependencies [50b013e]
- Updated dependencies [6a5dabc]
- Updated dependencies [9bc7622]
- Updated dependencies [f400595]
- Updated dependencies [9b02985]
- Updated dependencies [00b77f7]
- Updated dependencies [72ef791]
- Updated dependencies [db90e1a]
- Updated dependencies [07626df]
- Updated dependencies [73b7ba3]
- Updated dependencies [da23916]
- Updated dependencies [e7361b3]
- Updated dependencies [61b921d]
- Updated dependencies [4f09783]
- Updated dependencies [5acff39]
- Updated dependencies [4f09783]
- Updated dependencies [8e2ac82]
- Updated dependencies [f60784e]
- Updated dependencies [c23364e]
- Updated dependencies [3ddee76]
- Updated dependencies [07768d9]
- Updated dependencies [c8b942f]
- Updated dependencies [a5b4ca9]
  - @cotal-ai/workspace@0.191.0
  - @cotal-ai/auth@0.191.0
  - @cotal-ai/cli@0.191.0
  - @cotal-ai/connector-core@0.191.0
  - @cotal-ai/manager@0.191.0
  - @cotal-ai/core@0.191.0
  - @cotal-ai/delivery@0.191.0
  - @cotal-ai/runtime@0.191.0
  - @cotal-ai/registry@0.191.0
  - @cotal-ai/seat@0.191.0

## 0.190.0

### Patch Changes

- 835c1f8: A space moved onto the current Cotal Cloud address connects again. When a computer used Cotal Cloud through both `cloud.cotal.ai` and `cotal.cloud`, each space was moved onto `cotal.cloud`. The route its Manager had kept for asking Cloud for authority still named the old address, so every renewal was refused and the window stayed on "This computer is starting" with "Can't connect this space." That kept route now moves with the space, under the same four conditions as the space itself. Both addresses must be on the fixed Cloud list, with the same issuer, the same person and the same space. A computer already in that state recovers by itself the next time the background service checks the account, with nothing to press. Any other change to that route is still refused.
- Updated dependencies [c46af46]
- Updated dependencies [cbe2ead]
- Updated dependencies [f8a9d06]
- Updated dependencies [16e453d]
- Updated dependencies [8cd3e14]
- Updated dependencies [fd7745f]
- Updated dependencies [4c1768b]
- Updated dependencies [0cc6b33]
- Updated dependencies [c9c304c]
- Updated dependencies [08a4a57]
- Updated dependencies [6a213ee]
- Updated dependencies [835c1f8]
  - @cotal-ai/cli@0.190.0
  - @cotal-ai/auth@0.190.0
  - @cotal-ai/workspace@0.190.0
  - @cotal-ai/connector-core@0.190.0
  - @cotal-ai/manager@0.190.0
  - @cotal-ai/delivery@0.190.0
  - @cotal-ai/runtime@0.190.0
  - @cotal-ai/registry@0.190.0
  - @cotal-ai/core@0.190.0
  - @cotal-ai/seat@0.190.0

## 0.189.0

### Patch Changes

- 1ca0ab6: Make `cotal update --self` finish pending daemon activation after agents exit, or stop them and activate when you pass `--stop-agents`.
- a0b16ca: Report incomplete, stale, or failed presence reads from `cotal endpoints` as partial results. Keep observed rows and avoid claiming an unfinished empty snapshot has no participants.
- ba11b17: Wait for the account's space list after restarting the background service so daemon setup does not ask you to reconnect a space that is already enabled.
- d644bae: On a busy Windows computer, `cotal daemon install` and `cotal daemon setup` now still refuse a shell home that the background service cannot see, instead of sometimes registering the service anyway. The account read now has 15 seconds to finish rather than 2, and `NODE_DEBUG=cotal` prints why the check made no decision when the read gives no answer.
- Updated dependencies [0982c40]
- Updated dependencies [4d03f2f]
- Updated dependencies [3f89b81]
- Updated dependencies [7eefa52]
- Updated dependencies [1c4ef90]
- Updated dependencies [511b903]
- Updated dependencies [ed9afed]
- Updated dependencies [fb3abdc]
- Updated dependencies [f9ad12e]
- Updated dependencies [5cbbc2d]
- Updated dependencies [dd37cb3]
- Updated dependencies [0e6a2c4]
- Updated dependencies [ab2217b]
- Updated dependencies [49ee070]
- Updated dependencies [92017e3]
- Updated dependencies [2a31946]
- Updated dependencies [caae754]
- Updated dependencies [66e5789]
- Updated dependencies [38002ac]
- Updated dependencies [95a7be7]
- Updated dependencies [3fdbb21]
- Updated dependencies [99e4e14]
- Updated dependencies [c58ff78]
- Updated dependencies [64d3f11]
- Updated dependencies [56be5d8]
- Updated dependencies [7975ce9]
- Updated dependencies [b6d75d2]
- Updated dependencies [a0b16ca]
- Updated dependencies [a6d8358]
  - @cotal-ai/workspace@0.189.0
  - @cotal-ai/connector-core@0.189.0
  - @cotal-ai/core@0.189.0
  - @cotal-ai/auth@0.189.0
  - @cotal-ai/cli@0.189.0
  - @cotal-ai/delivery@0.189.0
  - @cotal-ai/manager@0.189.0
  - @cotal-ai/runtime@0.189.0
  - @cotal-ai/registry@0.189.0
  - @cotal-ai/seat@0.189.0

## 0.188.0

### Patch Changes

- f4a516f: Set up the Cotal plugin for Codex in the ChatGPT desktop app on macOS and Linux without a separate Codex CLI install. The plugin uses a verified stable Node launcher when available so it can keep working across updates.
- 5766508: Codex plugin checks during setup, status, and updates list only the Cotal marketplace, avoiding timeouts while Codex loads its remote catalog.
- 85b87d3: On Linux, `cotal daemon setup` reports PATH changes accurately and waits for interrupted-update recovery without making the daemon wait on its own service. After a crash during rollback, a compatible daemon start or `cotal update` restores the service receipt without changing your automatic-update preference.
- 4b698fd: Explain how to verify and retry a daemon uninstall when the local endpoint is busy.
- 0a65db3: Explain which Node option spellings the daemon installer can pin and how to retry without a wrapper. The installer still refuses the same unsupported launch arguments.
- 80d7c4b: Give distinct recovery advice for missing and conflicting send destinations. Check that the recipient is valid before suggesting a body retry that would copy it.
- 2529e78: Point daemon setup to the right catalog check when a space is missing or the catalog refresh failed.
- 3698668: Fix the hosted daemon corruption smoke test so it verifies the startup timeout for an enabled service.
- 3c4a084: The daemon smoke test now checks that explicitly disconnecting a space removes its machine-service registration while retaining the stopped Manager's last observation.
- 2f21250: Keep daemon uninstall recovery scoped to the selected daemon home after an unconfirmed shutdown or a local record cleanup failure. Inspect the selected daemon before retrying the original uninstall.
- f1ff8fd: Keep agent names and native lookup details out of telemetry when a stop target cannot be resolved. The local refusal, recovery advice, and exit status are unchanged.
- c164f73: Repair now finds spaces that failed their first start after being turned on for this computer, and offers to set up their agent app connectors again when needed.
- 3be79f6: Keep the selected space, broker and manager in the recovery advice when `stop` or `input` cannot read the manager before submitting the action. The advice keeps terminal text and broker credentials out of the suggested roster read.
- f16ca03: `cotal status` and `cotal setup` now say when an application this shell can run is one the background service reports missing, and name `cotal daemon setup` as the step to run when no agent is running on this computer, while that command can refresh this installation. They read that from the service's own cached status, the first frame of the existing status watch, which does not probe or refresh. With no such report, no unexpired local sign-in, more than one sign-in, an expired sign-in, no recorded unit, a service this installation does not hold, a relative PATH entry, an unfinished service repair, or a local setup destination, the line stays as it was.
- d12dba4: Verify that `cotal update` and `cotal setup` explain how to recover when a file blocks the Codex plugin marketplace path.
- Updated dependencies [f4a516f]
- Updated dependencies [be11c00]
- Updated dependencies [5766508]
- Updated dependencies [18010e4]
- Updated dependencies [b9e09c2]
- Updated dependencies [80d7c4b]
- Updated dependencies [ffb7207]
- Updated dependencies [0e30acb]
- Updated dependencies [c56af08]
- Updated dependencies [86e8412]
- Updated dependencies [60f20ea]
- Updated dependencies [07af595]
- Updated dependencies [e624753]
- Updated dependencies [f1ff8fd]
- Updated dependencies [68ddaaf]
- Updated dependencies [d03e33d]
- Updated dependencies [b8b0c2f]
- Updated dependencies [826c8e6]
- Updated dependencies [724e103]
- Updated dependencies [3a49e4a]
- Updated dependencies [b0ed244]
- Updated dependencies [310cd90]
- Updated dependencies [f0ecaaa]
- Updated dependencies [f8900c0]
- Updated dependencies [6e7735a]
- Updated dependencies [b3a93ab]
- Updated dependencies [bc77380]
- Updated dependencies [a0ad691]
- Updated dependencies [3be79f6]
- Updated dependencies [f16ca03]
- Updated dependencies [8493b06]
- Updated dependencies [b09b637]
- Updated dependencies [d957097]
  - @cotal-ai/cli@0.188.0
  - @cotal-ai/auth@0.188.0
  - @cotal-ai/connector-core@0.188.0
  - @cotal-ai/runtime@0.188.0
  - @cotal-ai/core@0.188.0
  - @cotal-ai/workspace@0.188.0
  - @cotal-ai/manager@0.188.0
  - @cotal-ai/delivery@0.188.0
  - @cotal-ai/registry@0.188.0
  - @cotal-ai/seat@0.188.0

## 0.187.0

### Patch Changes

- f48a5f9: When you are signed in to Cotal Cloud through both the old and the current address, a space that belongs to another provider is no longer mistaken for one of your own moved spaces. Before, if this computer's saved record for such a space already named your current Cloud account, the old address's account stopped reporting that the space couldn't be used from here. Now that report is skipped only when the space's own registration is yours too.
- b5e15f1: `cotal daemon status --space <name>` now exits 2 when the background service does not host that Manager and explains where to look next. Both forms of status report `DEPENDENCY_UNAVAILABLE` with the path and recovery advice when the service cannot read its registrations. Status-only diagnostics that name private spaces or paths stay out of telemetry.
- 96cce48: Let `cotal update` finish when it cannot find `claude` and show how to refresh a stale Claude Code plugin in `cotal status`.
- 3c91319: Keep the fresh spawn preview smoke test isolated from Cotal projects above its temporary directory.
- 5c1ce3e: Run `cotal update --self --plain` for line-oriented update progress, and see in help which update modes support JSON.
- 01365b2: Run the daemon and hosted connector seeding smoke tests without requiring an installed agent application.
- cd4fb7e: A failed self-update restores the previous release without stopping running agents, and retries automatically when a launch delays restoration.
- e8d21a8: Document and verify that `cotal manager install --dry-run` points to the read-only service inventory after `cotal down`.
- 66edf01: Wait for approval before installing a service during `cotal daemon setup` without `--space`, so cancelled or expired sign-in leaves no new service and account setup can be retried.
- 0ce9d98: GitHub keeps the previous release marked Latest until all six desktop installers and the app update feed are available on the new release.
- Updated dependencies [fe5fd90]
- Updated dependencies [e11880c]
- Updated dependencies [052b2e6]
- Updated dependencies [b5e15f1]
- Updated dependencies [96cce48]
- Updated dependencies [43cc658]
- Updated dependencies [9a2bc11]
- Updated dependencies [0851133]
- Updated dependencies [ac11de6]
- Updated dependencies [df0770a]
- Updated dependencies [9f3b4a3]
- Updated dependencies [5c1ce3e]
- Updated dependencies [3aecf47]
- Updated dependencies [3da4b96]
- Updated dependencies [cd4fb7e]
- Updated dependencies [fabffb4]
- Updated dependencies [4e1568e]
- Updated dependencies [db07977]
  - @cotal-ai/core@0.187.0
  - @cotal-ai/workspace@0.187.0
  - @cotal-ai/delivery@0.187.0
  - @cotal-ai/cli@0.187.0
  - @cotal-ai/manager@0.187.0
  - @cotal-ai/auth@0.187.0
  - @cotal-ai/registry@0.187.0
  - @cotal-ai/connector-core@0.187.0
  - @cotal-ai/runtime@0.187.0
  - @cotal-ai/seat@0.187.0

## 0.186.0

### Minor Changes

- 6e3a21b: Your Cotal account can now ask a computer to run Repair. The background service reads a repair request from the account, checks the computer and answers in its next heartbeat with what it found, then runs that plan when the account asks with the same check. A request acts only on the spaces this computer holds for that account by its own records, whatever the account's list says. From the account, Repair starts stopped spaces and removes an old registration of this computer. Finding agent apps, moving the background service, setting it up or starting it still need you at the computer, because each one restarts or replaces the service that runs the request, and reset never runs from the account. The service takes the account's word that a step was approved, so anyone who can answer for the account can start these fixes with no one at the computer, and only the daemon log shows it happened; sign out of the account on that computer to turn this off. Each request runs at most once, including after a restart or a power cut, and nothing runs when the service can't record that it started. The answer carries fixed sentences and space ids only, never a file path, a command, Repair's own words or your account, computer or space names.

### Patch Changes

- 687589b: A short account-read refusal is asked again, and a computer whose session the token route confirms stays signed in. A rejected session or a removed computer asks for a sign-in and stops.
- a002f33: Report why daemon account setup could not sign in, using the same error code and provider reason as `daemon login`. An expired approval is distinguishable from a denied approval or unavailable provider.
- 4514d8b: Signing in to Cotal Cloud through cotal.cloud no longer treats your spaces from cloud.cotal.ai as someone else's. The same account on the old and the current Cloud address is now one owner, so a computer that used Cotal Cloud before keeps its spaces after you sign in again. Nothing is duplicated or disconnected, each space keeps its saved sign-in, and Repair from your account sees those spaces again. This applies only to the two Cotal Cloud addresses, and only when the account, its issuer and each space's id all match; any other provider or account still counts as a different owner. When a space name is genuinely taken by another registration on this computer, the app now names each such space in a notice and keeps going, instead of stopping with "That didn't finish" and a Try again that could only fail the same way.
- b5fc479: `cotal daemon status` shows a Disk row and reports `diskFull: true` in JSON when the background service observes a write fail for lack of space. The status clears when the service can write to the affected directories again, without restarting. A failed computer name or update settings save leaves the previous record intact. A hosted Manager reports when a full disk stops its log writes and clears the log warning on its next successful append.
- 05c7174: A default `cotal daemon install` or `cotal daemon setup` refuses before registration when this shell resolves a daemon home the background service will not use, and the next step changes the shell so it resolves the same directory.
- 1e49dc4: On Linux, `cotal daemon status` tells you how to start or set up the daemon based on the available service manager and the selected daemon home.
- 937b994: Fix the desktop daemon install smoke test so the recording systemd fixture reports the same Cotal home the test uses.
- b457cb5: Stop and start the background service from the desktop app without removing the installation or losing your sign-in or spaces.
  
  When the service refuses Stop or Start, the app explains why and shows what you can do next.
- a004048: Make `cotal daemon status` answer without waiting for the network, and report a lost connection separately from the state of a Manager that is still running.
- 3f633ae: On Linux, `cotal update` can identify a running Manager after its npm installation is renamed and keeps that Manager running when updating the same installation.
- fce92f9: When a local stack Manager is suspended, `ps` and `ps --slots` now suggest resuming it instead of force-killing it. Both reads still report that the Manager did not answer.
- 792ec38: Preserve global npm registry access settings when Cotal supplies an install prefix for updates, rollbacks, or extensions.
- 9e4951e: Read an open mesh's Manager roster on the same connection used to list registrations. Static-auth reads keep their separately scoped connection. A broker connection timeout before the read now reports the selected space as unavailable.
- Updated dependencies [687589b]
- Updated dependencies [66f04b1]
- Updated dependencies [6ca1664]
- Updated dependencies [8b4488e]
- Updated dependencies [36e7ef0]
- Updated dependencies [44b72ba]
- Updated dependencies [8a98c6c]
- Updated dependencies [b5fc479]
- Updated dependencies [046d53b]
- Updated dependencies [6119280]
- Updated dependencies [dd33a67]
- Updated dependencies [5282775]
- Updated dependencies [e5985b3]
- Updated dependencies [8e43f28]
- Updated dependencies [a78d31e]
- Updated dependencies [6820ea6]
- Updated dependencies [6ee780a]
- Updated dependencies [b7c064f]
- Updated dependencies [f2d4acb]
- Updated dependencies [b1224c9]
- Updated dependencies [6986d3b]
- Updated dependencies [93f8898]
- Updated dependencies [ef9a371]
- Updated dependencies [62ec794]
- Updated dependencies [00ea785]
- Updated dependencies [5c0e375]
- Updated dependencies [9fe6fc4]
- Updated dependencies [5eeda53]
- Updated dependencies [04c782f]
- Updated dependencies [a562e47]
- Updated dependencies [89b5e7b]
- Updated dependencies [1ac2be2]
- Updated dependencies [323c567]
- Updated dependencies [4911ab8]
- Updated dependencies [3f633ae]
- Updated dependencies [fce92f9]
- Updated dependencies [792ec38]
- Updated dependencies [6f6be2c]
- Updated dependencies [9e4951e]
- Updated dependencies [edbcc32]
- Updated dependencies [1b62470]
- Updated dependencies [4a8e741]
- Updated dependencies [5bd417a]
- Updated dependencies [734c6c0]
- Updated dependencies [caec72d]
- Updated dependencies [37e38cc]
- Updated dependencies [c449ee1]
- Updated dependencies [c6d2510]
- Updated dependencies [7e343ea]
- Updated dependencies [45478d3]
- Updated dependencies [2e32f1c]
- Updated dependencies [2d43343]
- Updated dependencies [28c648d]
- Updated dependencies [cd07ba6]
- Updated dependencies [3aab6f5]
- Updated dependencies [4c3e122]
- Updated dependencies [a8d3c92]
- Updated dependencies [d8565b6]
- Updated dependencies [e03bb24]
- Updated dependencies [08dfb0a]
  - @cotal-ai/auth@0.186.0
  - @cotal-ai/workspace@0.186.0
  - @cotal-ai/cli@0.186.0
  - @cotal-ai/runtime@0.186.0
  - @cotal-ai/connector-core@0.186.0
  - @cotal-ai/core@0.186.0
  - @cotal-ai/manager@0.186.0
  - @cotal-ai/delivery@0.186.0
  - @cotal-ai/registry@0.186.0
  - @cotal-ai/seat@0.186.0

## 0.185.4

### Patch Changes

- b13abf5: `cotal daemon stop` turns off automatic start and then stops the background service. The service, its sign-in and its spaces stay in place. `cotal daemon start` turns automatic start back on and starts it. While agents are running, stop names them, including a Manager that is still starting, and asks. Without a terminal it refuses with exit 1 unless `--yes` is given. `cotal daemon status` says you stopped it and names `cotal daemon start`.
- daba066: Show what happens when you check for desktop updates, let you install an update with automatic updates turned off, and offer to move a Mac disk-image copy to Applications before updating.
- fe79188: Say when Desktop can't read the automatic update setting instead of saying it's off. You can check again or install an available update yourself.
- d9031a2: Updates started directly by `node` preserve `npm_config_*` environment variables whose names are not shell identifiers, including registry bearer tokens, scoped registries, proxy settings and TLS flags, across the POSIX process-group gate when `/bin/sh` is `dash`. On Linux hosts where `/bin/sh` is `dash`, the `cotal` launcher script still drops those names before Cotal runs.
- 06c75b4: When the CLI is already current, `cotal update --self` on a fresh installation leaves built-in connector setup to the first command that needs it, without printing internal store paths on first use.
- 23cc41b: When a space stops because Cotal couldn't set up the agent app connectors on this computer, Repair now fixes it: it sets the connectors up again through the background service, then starts the space, with no terminal. Before, Repair only tried to start the space again, which failed the same way. If the connector setup still fails, Repair says so in plain words, and Details no longer shows a command line.
- be25507: Repair now recognises a failed agent app connector setup by the background service's own failure code, the same one Cotal Cloud shows, instead of by the wording of the message. If that message changes, Repair still offers to set the connectors up again. The background service's status now reports that code for each space whose agent host has not started.
- 8866109: Remove group and other write permissions from entries you own in Linux and macOS global npm `cotal-ai` package installations during `cotal update` and `cotal update --self`, with an already-current `cotal update --self` repairing modes when the registry answers, and warn instead of failing when a mode change, directory read, or active-generation record update fails during the repair.
- Updated dependencies [4e43e49]
- Updated dependencies [bc98da9]
- Updated dependencies [5c8b67a]
- Updated dependencies [276a45c]
- Updated dependencies [954cf6d]
- Updated dependencies [65ec7eb]
- Updated dependencies [ebec939]
- Updated dependencies [dbcb82e]
- Updated dependencies [9eab67e]
- Updated dependencies [8df6cad]
- Updated dependencies [44b4504]
- Updated dependencies [4af830b]
- Updated dependencies [0a49187]
- Updated dependencies [d9031a2]
- Updated dependencies [6fd843a]
- Updated dependencies [06c75b4]
- Updated dependencies [179b53e]
- Updated dependencies [5efc1e9]
- Updated dependencies [a5312ef]
- Updated dependencies [8866109]
- Updated dependencies [27f9aed]
- Updated dependencies [a503892]
- Updated dependencies [45b09be]
- Updated dependencies [81b6d59]
  - @cotal-ai/cli@0.185.4
  - @cotal-ai/workspace@0.185.4
  - @cotal-ai/core@0.185.4
  - @cotal-ai/manager@0.185.4
  - @cotal-ai/connector-core@0.185.4
  - @cotal-ai/auth@0.185.4
  - @cotal-ai/delivery@0.185.4
  - @cotal-ai/runtime@0.185.4
  - @cotal-ai/registry@0.185.4
  - @cotal-ai/seat@0.185.4

## 0.185.3

### Patch Changes

- ce9c1e6: On macOS and Windows, Cotal checks for app updates at launch and about once an hour. If the release is still being prepared or the check fails, Cotal tries again in about five minutes. You can still check manually in Settings.
- 38c03f1: The Linux RPM no longer installs the bundled npm world-writable. The desktop build removes group and other write permission from every file and folder of the packaged runtime and fails if one remains, so connector setup on Fedora no longer refuses with `unprotected execution entry`, and no other account can rewrite code under `/usr/lib/Cotal`.
- Updated dependencies [5f4a039]
- Updated dependencies [d8ecbea]
- Updated dependencies [93503d4]
- Updated dependencies [8cfdf7a]
- Updated dependencies [c7dc5ee]
- Updated dependencies [d302c96]
- Updated dependencies [23179fa]
- Updated dependencies [d9833df]
- Updated dependencies [1dae1e6]
- Updated dependencies [219c962]
  - @cotal-ai/cli@0.185.3
  - @cotal-ai/workspace@0.185.3
  - @cotal-ai/auth@0.185.3
  - @cotal-ai/delivery@0.185.3
  - @cotal-ai/manager@0.185.3
  - @cotal-ai/runtime@0.185.3
  - @cotal-ai/connector-core@0.185.3
  - @cotal-ai/registry@0.185.3
  - @cotal-ai/core@0.185.3
  - @cotal-ai/seat@0.185.3

## 0.185.2

### Patch Changes

- 510eabf: When a daemon starts with an unreadable computer name, its status now points the name repair at that daemon's home.
- b205399: On Linux, daemon name and space lookups now point back to the running daemon when the caller uses a different runtime directory, instead of suggesting a second start.
- effd904: When a service connection or status read names an unregistered space, suggest the selected daemon's space inventory and preserve the requested output format.
- d054181: Distinguish a missing daemon service registration request from one that cannot be read or parsed. Do not suggest registering again when the saved state is damaged.
- af53dea: Report why a computer could not start a Manager for a space and which action can help, without sending private diagnostics.
- 109b352: Use the same npm selection for update checks and connector setup, and keep the daemon's update schedule running if npm is unavailable.
- 782efc2: Direct service and registration commands to the running daemon's Linux runtime when it is already serving the selected home. Keep the explicit daemon home in the start advice when registration finds no daemon.
- cb3afdc: Windows setup opens in front of a Cotal window that is already open, then lets another window cover it.
- 9c114c5: The installation guide explains which folder Windows desktop setup remembers after a silent uninstall and how to clear that record.
- Updated dependencies [05dcb02]
- Updated dependencies [294227a]
- Updated dependencies [94b65d8]
- Updated dependencies [3c7946d]
- Updated dependencies [4e0a555]
- Updated dependencies [3971f21]
- Updated dependencies [799617f]
- Updated dependencies [b3160b8]
- Updated dependencies [6fcfd50]
- Updated dependencies [a9267f7]
- Updated dependencies [6c38345]
- Updated dependencies [af53dea]
- Updated dependencies [109b352]
- Updated dependencies [bc98182]
- Updated dependencies [5d4ad53]
- Updated dependencies [003db70]
- Updated dependencies [fb57ecd]
  - @cotal-ai/auth@0.185.2
  - @cotal-ai/cli@0.185.2
  - @cotal-ai/manager@0.185.2
  - @cotal-ai/workspace@0.185.2
  - @cotal-ai/core@0.185.2
  - @cotal-ai/runtime@0.185.2
  - @cotal-ai/connector-core@0.185.2
  - @cotal-ai/delivery@0.185.2
  - @cotal-ai/registry@0.185.2
  - @cotal-ai/seat@0.185.2

## 0.185.1

### Patch Changes

- 7f88b3b: On Linux, `cotal update` refreshes integrations without asking to stop agents when the installation and its background service are current, even when Claude Code has generated TypeScript files for the installed connector.
- 8586de0: When no agent app is available, the Desktop app offers one **Set up agent apps** button. It checks the space again when you return to Connection, without repeating setup.
- c05c38d: The desktop window now keeps showing "This computer is starting" while a Manager is still starting, matching the status pill, instead of offering Repair for a start that has not finished. Repair appears once that start runs past the 90 seconds the background service allows, or the Manager reports that it stopped.
- 33722af: Keep local, tarball, Git, and URL `@cotal-ai/*` extensions on their recorded source instead of fetching `<pkg>@<cli-version>` from npm during `cotal update`, `cotal update --self`, seed reconciliation, and offline extension repair, and validate non-release `@cotal-ai/*` `@cotal-ai/core` peer ranges when loading them in the CLI or Manager. An install on `0.159.1` through `0.183.1` that holds a local `@cotal-ai/*` package the registry does not publish is still refused by that old release's own preflight on `cotal update --self`: upgrade once with `npm i -g cotal-ai@<new>` followed by `cotal update` so the local path already recorded in `extensions.json` is preserved for future self-updates.
- Updated dependencies [ec13d0c]
- Updated dependencies [7f88b3b]
- Updated dependencies [6a8b9c7]
- Updated dependencies [56a1e3c]
- Updated dependencies [bdfa4e4]
- Updated dependencies [6473266]
- Updated dependencies [8ffcff5]
- Updated dependencies [bd366ad]
- Updated dependencies [ef44699]
- Updated dependencies [8c55f5b]
- Updated dependencies [f48ca9d]
- Updated dependencies [8ffcff5]
- Updated dependencies [33722af]
- Updated dependencies [2fafa44]
- Updated dependencies [816333b]
- Updated dependencies [9e51483]
- Updated dependencies [f0236ab]
- Updated dependencies [d479f8e]
- Updated dependencies [53f4c7b]
- Updated dependencies [b09f930]
- Updated dependencies [1df62f7]
- Updated dependencies [63a58eb]
  - @cotal-ai/cli@0.185.1
  - @cotal-ai/workspace@0.185.1
  - @cotal-ai/runtime@0.185.1
  - @cotal-ai/core@0.185.1
  - @cotal-ai/manager@0.185.1
  - @cotal-ai/auth@0.185.1
  - @cotal-ai/delivery@0.185.1
  - @cotal-ai/connector-core@0.185.1
  - @cotal-ai/registry@0.185.1
  - @cotal-ai/seat@0.185.1

## 0.185.0

### Minor Changes

- cf0c50d: The desktop app can now fix this computer from inside the app. The error screens that used to offer only "Try again" or "Check status" now offer Repair where Repair can fix the cause. A screen whose cause nothing in the app can fix, such as a service that belongs to another user account, says why and offers no button. Repair checks the background service, its version, the agent apps it finds and the spaces it runs, shows what it found and what it will change, and runs only after you choose its button. One approval names every change it makes: moving the service from another copy of Cotal, starting a stopped service, and removing an old registration of this computer. When another copy of Cotal runs the background service, Repair moves it to this app. It names the agents that stop and says they don't start again by themselves, and it keeps your sign-in, this computer's identity and every space's records. It never replaces a newer copy, or one whose version it can't tell, with this app; it asks you to update instead. A service whose copy of Cotal can't run where it is, because that copy is gone or sits on a disk image, under App Translocation or in Downloads, is moved to this app whatever its version. It starts only spaces this computer still hosts, never one you disconnected. If this app's service does not start, the move puts the other copy's service back. A step that fails stops Repair, and the panel shows what changed before it, why it stopped and what to do next. A daemon message or next step that names a command or a file path is no longer shown in the window. The same check is `cotal daemon repair` on a computer without the app, where `--yes` approves every step that asks first, and the cross-installation refusal now carries `ANOTHER_INSTALLATION` with the owning copy's kind.

### Patch Changes

- 56c4bc4: The desktop app can install its built-in connectors without system Node or npm and retry failed connector installs on startup.
- c52fd59: Installing the Cotal desktop app now gives you the `cotal` command in a new terminal on Windows, macOS and Linux, with no separate npm install. It runs the CLI bundled with the app on the app's own Node. Windows installers add the installation's `bin` folder to the end of your user PATH and uninstall takes it off again. On macOS the app adds its bundle's `bin` folder to the end of PATH in your login shell's startup file the first time it opens from Applications. Linux packages link `/usr/bin/cotal`. A `cotal` you already installed with npm or the shell installer stays first on PATH and keeps running, and the app never replaces a `cotal` it did not create.
- cf0c50d: The desktop app no longer shows the background service's raw refusal in a space row. A row such as "The local space connection is held by https://…" now says "This space is set up under another sign-in on this computer." and each refused row has one button for its cause instead of only Remove. Details no longer shows command lines or web addresses, and a hosted Manager's reason in `cotal daemon status` names what happened while the command stays in its next step.
- 2b21258: When your sign-in expires, the Desktop connection page shows the same state as the sidebar and offers a single Sign in button. Refresh status sits beside Connect this computer when you can connect.
- 4f4c2f0: If your browser doesn’t open during Desktop sign-in, Cotal keeps the approval code visible and lets you copy the link to approve on another device.
- a378fe7: Document the Linux distributions tested with the desktop `.deb` and `.rpm` packages, the EPEL and CRB setup for Enterprise Linux 10, and the command-line install for RHEL, AlmaLinux, and Rocky Linux 9.
- 3426ce2: The desktop app now shows one state everywhere (window, tray and tooltip): Starting until a Manager is ready, Not set up after sign-out, Service stopped when you stopped it, and Disk full with Check again.
- a55f7db: The desktop app shows the full application and model name when an agent chip is truncated.
- Updated dependencies [bc33dd6]
- Updated dependencies [179b9fb]
- Updated dependencies [ee16d01]
- Updated dependencies [56c4bc4]
- Updated dependencies [c167a50]
- Updated dependencies [fde04e7]
- Updated dependencies [37eb68c]
- Updated dependencies [d2655a7]
- Updated dependencies [a378fe7]
- Updated dependencies [4def782]
- Updated dependencies [fb22c12]
- Updated dependencies [9708a08]
- Updated dependencies [155cd96]
- Updated dependencies [658b202]
- Updated dependencies [b7ec91a]
- Updated dependencies [3eb0418]
- Updated dependencies [c46db77]
- Updated dependencies [5c8a6a9]
- Updated dependencies [56c4bc4]
- Updated dependencies [6fee400]
- Updated dependencies [24bb9ff]
- Updated dependencies [d022f01]
  - @cotal-ai/cli@0.185.0
  - @cotal-ai/connector-core@0.185.0
  - @cotal-ai/runtime@0.185.0
  - @cotal-ai/workspace@0.185.0
  - @cotal-ai/manager@0.185.0
  - @cotal-ai/delivery@0.185.0
  - @cotal-ai/auth@0.185.0
  - @cotal-ai/registry@0.185.0
  - @cotal-ai/core@0.185.0
  - @cotal-ai/seat@0.185.0

## 0.184.1

### Patch Changes

- ab998d2: Going back to Cotal Cloud after choosing another host no longer stops Continue with Cotal Cloud from working.
- 3cd5fc9: Fix `cotal daemon uninstall` failing to verify an owned daemon when its startup ownership check has not succeeded yet.
- Updated dependencies [bc13966]
- Updated dependencies [c3e56b3]
- Updated dependencies [c3e56b3]
- Updated dependencies [75fd5c4]
- Updated dependencies [23e7342]
- Updated dependencies [69ca033]
- Updated dependencies [37bb95a]
- Updated dependencies [31f19df]
- Updated dependencies [0a2d3dd]
- Updated dependencies [004966b]
- Updated dependencies [c3e56b3]
- Updated dependencies [c3e56b3]
- Updated dependencies [1392fa1]
- Updated dependencies [ea9e9b6]
- Updated dependencies [000e0f2]
- Updated dependencies [7c5c7ff]
- Updated dependencies [eb29bf2]
- Updated dependencies [e3f3310]
- Updated dependencies [2a49228]
- Updated dependencies [5395c59]
- Updated dependencies [48f3312]
- Updated dependencies [ac5096d]
  - @cotal-ai/cli@0.184.1
  - @cotal-ai/workspace@0.184.1
  - @cotal-ai/core@0.184.1
  - @cotal-ai/runtime@0.184.1
  - @cotal-ai/auth@0.184.1
  - @cotal-ai/delivery@0.184.1
  - @cotal-ai/manager@0.184.1
  - @cotal-ai/connector-core@0.184.1
  - @cotal-ai/registry@0.184.1
  - @cotal-ai/seat@0.184.1

## 0.184.0

### Patch Changes

- 08bb8ae: Open Agent apps before connecting a computer. The desktop can list, install, and sign in to supported apps without first setting up the background service. When this copy of Cotal owns the service, it refreshes the service after an install and when you choose Check again, so spaces can find the apps. If the app cannot verify ownership, Agent apps is read-only.
  
  Desktop setup can now return `LIFECYCLE_BLOCKED` while an agent app change is in progress. Wait for that change to finish, then try setup again.
- 1e6ab66: On Windows, an application installed from the desktop app's Agent apps screen is now picked up even when another Cotal installation set up the background service, such as a command line installed with npm. The app restarts that service unchanged so it reads the new user PATH, and the service keeps its version. When the service cannot pick an application up, the app shows it as installed and says why, instead of "Couldn't install", and the reason no longer includes the service's command line. When a Windows installer stops, the row now gives the reason the installer printed, such as Codex's "Cannot replace older standalone install without confirmation", instead of only "exit code 1".
- 6ce8ca7: `cotal daemon setup` now reports `service: <unit> is already installed` instead of claiming the unit was left as it is, prints `service: updating <unit> pinned PATH` immediately before rewriting an installed POSIX service's `PATH`, and prints `service: restarted <unit> with the updated PATH` only after the service restart completes.
- 6d18757: Fix the Linux desktop RPM so it installs the bundled CLI files correctly and the CLI starts on Fedora.
- 9e6d5c1: Fix building the desktop app on macOS 27, where staging the app's runtime stopped with "The deployed stock CLI did not report the expected version."
- 3fcce36: The desktop app now has a sidebar with three sections: Connection, Agent apps and Settings. The sidebar stays in place while a section scrolls.
- d73562c: On macOS and Linux, append the per-user installer folders declared by seeded and installed connectors (`~/.local/bin`, `~/.opencode/bin`, and `~/.pi/agent/bin` for the built-in connectors) after the caller's `PATH` when writing or refreshing the background service's systemd unit or LaunchAgent plist. On Linux, newly installed or refreshed services find agent applications added to those folders later without another setup or restart. Existing service units and plists keep their recorded `PATH` until refreshed by `cotal daemon setup` from a terminal that finds a newly installed application (or by the desktop app's application refresh).
- e8065d4: Bind staged `cotal update --self` execution descriptors to the Node installation prefix's `bin` entry instead of transient version-manager shell symlinks such as `fnm_multishells`, so switching Node versions does not revert the active CLI generation or break concurrent shells.
- 2cece0b: Set `OOMPolicy=continue` on the Linux `cotal-daemon` systemd user unit so an out-of-memory kill of one seat child process does not cause systemd to stop the daemon, Manager, and other running seats, and upgrade an unmodified default-home `cotal-daemon.service` unit in place during `cotal update` without restarting running seats when no loaded user unit has a pending reload. `cotal update` and automatic updates leave the existing unit alone during the update that installs this release and write `OOMPolicy=continue` on the next update run by this release, while upgrading through the installer script writes `OOMPolicy=continue` during that install.
- 13ce458: The desktop app now notices when this computer goes offline or a space stops answering. It used to keep showing Connected. A hosted Manager tells the machine daemon whether its connection to the space is up, on the health check that already runs every five seconds, and the daemon reports a loss once two checks in a row see it, so a drop the Manager recovers from within seconds shows nothing. The Manager now pings its connection every ten seconds, as agents already do, so a network that goes away without a word, as Wi-Fi does, is found within about 45 seconds rather than several minutes. When the connection drops, `cotal daemon status` and the app's live status show a `connection` problem. It reads `offline` when this computer cannot look up the space's host, and `unreachable` when it can but the space is not answering. The app says "No internet connection" or "Can't reach your space", and the tray says "Offline" or "Can't connect". The problem clears by itself once the Manager reconnects, and a Manager that a status read during the loss left `starting` is read again until it answers, at once and then at growing intervals of up to 30 seconds, so the app returns to Connected without anyone asking. `cotal daemon service-status` for a space with a hosted Manager succeeds only while that Manager answers with no lost connection; otherwise it refuses with the code `OFFLINE` or `SPACE_UNREACHABLE` for a lost connection, or `MANAGER_<STATE>` (such as `MANAGER_STARTING`) for the Manager's own state. The daemon logs each loss and reconnect once.
- 70ce98b: When `cotal update --self` refreshes the npm launcher and the recorded Node is no longer on disk, record the supported Node that ran the update so the launcher still starts when Node is not on PATH.
- 08c14c8: A computer that is already set up no longer returns to the four setup steps when the network is down or a status read fails. The window, the header pill and the tray say "No internet connection" or "Can't reach your space", the connection comes back by itself, and setup does not run while the computer is known to be offline. When the background service was set up by another Cotal installation, Details says so without a command line.
- aa1038d: The desktop app's version-update screen now says "Cotal was updated" and offers "Restart background service". If agents are running, the restart waits until they finish. When another Cotal installation owns the background service, Agent apps names the Cotal app or command-line install without exposing a path. This copy does not offer an install or service refresh it cannot perform. If ownership changes during a completed install, the warning distinguishes the local install from whether the background service can use it.
- 82b3fb0: Report when a recorded Linux daemon service will not start after reboot or keep running after logout, and show how to enable it when linger was denied.
- 2c2f1f4: A running Manager now stops offering an agent application as soon as it is uninstalled, without restarting the background service. Every status read, model lookup, command listing, resume and launch verifies that an available connector's recorded executables still exist and still resolve on `PATH`. When one is missing, the connector row becomes `unavailable` with `<name> harness needs <bin> on PATH - not found`, launches are refused before reserving a name or capacity, and class `spawn` and `launch` subscriptions update when no available application remains.
- 902f3c3: Reclaim abandoned extension staging copies from the top-level connector configuration after migrating to version sets, without removing its installed connectors.
- ec3c29f: A backup restore on a host that cannot list process command lines now starts its first listener. If that listener was spawned but its pid was never published, a later attempt refuses instead of starting a second listener. A published pid whose creation time does not match the recorded listener does not block.
- Updated dependencies [d3489eb]
- Updated dependencies [88eb667]
- Updated dependencies [2122243]
- Updated dependencies [c8ce70c]
- Updated dependencies [6f27bc2]
- Updated dependencies [af2a1ef]
- Updated dependencies [68fc37d]
- Updated dependencies [6747dde]
- Updated dependencies [1760112]
- Updated dependencies [9fa16c9]
- Updated dependencies [bb1dc24]
- Updated dependencies [fcf78b1]
- Updated dependencies [70cbdcc]
- Updated dependencies [880fd9e]
- Updated dependencies [0e7cc4e]
- Updated dependencies [898896a]
- Updated dependencies [70739b2]
- Updated dependencies [82ded32]
- Updated dependencies [0805807]
- Updated dependencies [c8d3af0]
- Updated dependencies [df64fc1]
- Updated dependencies [4ca366f]
- Updated dependencies [18bcbd4]
- Updated dependencies [2972f78]
- Updated dependencies [5582556]
- Updated dependencies [2f40157]
- Updated dependencies [757b69c]
- Updated dependencies [4974e08]
- Updated dependencies [14aa844]
- Updated dependencies [13ce458]
- Updated dependencies [b0686e3]
- Updated dependencies [5ea9e9e]
- Updated dependencies [5e32e1c]
- Updated dependencies [39e4c56]
- Updated dependencies [43245f9]
- Updated dependencies [1704bf5]
- Updated dependencies [6b932f4]
- Updated dependencies [e8af28c]
- Updated dependencies [f9301f2]
- Updated dependencies [0c14ffe]
- Updated dependencies [345d6f8]
- Updated dependencies [2c2f1f4]
- Updated dependencies [902f3c3]
- Updated dependencies [08a3e61]
- Updated dependencies [e6dec58]
- Updated dependencies [02f2b42]
- Updated dependencies [35fa703]
- Updated dependencies [52f787c]
- Updated dependencies [76b0b64]
- Updated dependencies [50b7040]
- Updated dependencies [ce34959]
- Updated dependencies [e693bb2]
- Updated dependencies [56ff3d1]
- Updated dependencies [6e28100]
- Updated dependencies [a1a9b5e]
- Updated dependencies [db3acd7]
- Updated dependencies [5081c94]
- Updated dependencies [5efbfdc]
- Updated dependencies [ebb511a]
- Updated dependencies [7fb27be]
- Updated dependencies [274a820]
- Updated dependencies [8dc580b]
- Updated dependencies [aa7d8a2]
- Updated dependencies [ccdb130]
- Updated dependencies [4d854d3]
- Updated dependencies [45f1b0d]
- Updated dependencies [9e719a3]
- Updated dependencies [7256518]
- Updated dependencies [f24c89b]
- Updated dependencies [eb3ae09]
- Updated dependencies [b1ac442]
- Updated dependencies [ec3c29f]
  - @cotal-ai/cli@0.184.0
  - @cotal-ai/core@0.184.0
  - @cotal-ai/workspace@0.184.0
  - @cotal-ai/manager@0.184.0
  - @cotal-ai/auth@0.184.0
  - @cotal-ai/connector-core@0.184.0
  - @cotal-ai/runtime@0.184.0
  - @cotal-ai/delivery@0.184.0
  - @cotal-ai/registry@0.184.0
  - @cotal-ai/seat@0.184.0

## 0.183.1

### Patch Changes

- c049810: Report remaining resumable conversation approvals of the previous account when `cotal login` switches accounts at the same provider.
- Updated dependencies [c049810]
- Updated dependencies [ce4a8db]
- Updated dependencies [99e5057]
- Updated dependencies [8740d71]
- Updated dependencies [98aed81]
- Updated dependencies [6038ca0]
  - @cotal-ai/auth@0.183.1
  - @cotal-ai/cli@0.183.1
  - @cotal-ai/workspace@0.183.1
  - @cotal-ai/core@0.183.1
  - @cotal-ai/connector-core@0.183.1
  - @cotal-ai/manager@0.183.1
  - @cotal-ai/delivery@0.183.1
  - @cotal-ai/runtime@0.183.1
  - @cotal-ai/registry@0.183.1
  - @cotal-ai/seat@0.183.1

## 0.183.0

### Minor Changes

- 335d8e9: Launches that use a project's MCP servers, `spawn.env` or persona launch options now require a trusted project folder, so review the folder and run `cotal trust <path>` before retrying.
  
  SDK callers of `loadCotalConfig` must pass a project trust check as the second argument, such as `isTrustedProject` from `@cotal-ai/workspace`.
  
  The workspace exports `projectTrustForPreview` and `previewPersonaReader` for read-only plans that predict the legacy upgrade without recording or granting trust. Do not use them to authorize a launch.

### Patch Changes

- 6813caf: Qualify the `cotal ps` recovery guidance for `--no-manager` controller stacks when `--max-payload` is below the manager's 263168-byte minimum.
- f9c3003: Refuse a backup destination that overlaps the maintenance journal or lock paths before anything is written.
- 978764e: A foreground `cotal up` that refuses because another terminal holds the stack keeps `--max-sessions` in the restart command it prints, so following that command starts the manager at the ceiling you asked for.
- 297bd76: Detached Jcode spawns now show the corrected `--model` retry when a provider prefix precedes a catalog model ID that contains a slash.
- 7898871: A `--creds` join refused for a missing channel read grant now prints a complete owner mint, with the space, `--no-persona` and a private `--out` file the guest can be handed, instead of an incomplete command that minted a standing credential under the space's project.
- 5906e3b: `cotal ext add` refuses a local or third-party extension whose declared core peer range does not match the bundled core, without changing the installed extensions.
- a206dcd: Point the OpenCode direct-file example at the catalog persona the guide tells readers to create.
- 2ed44d0: `cotal persona create` now prints a command that works when a name starts with `-`: the flags come before `--` and only the name comes after it.
- 3cceeab: Name the tools and arguments in `cotal_persona` results instead of spelling out their call syntax.
- 447e860: Reclaim abandoned extension staging copies from the previous connector configuration without removing its installed connectors.
- 6930623: Resume a signed-in native conversation on the same computer without asking for approval again when the space still accepts its original approval.
- cb6e235: Restore a regular stdout file to its prior size when a JSON refusal write stops partway, while keeping the refusal exit status and the text report on stderr.
- 02dac11: Manual `cotal update --self` can repair damaged first-party extensions from npm's cache without checking for a newer release when npm is offline.
- a7b8614: Point Windows readers to setup commands that work in Windows PowerShell and Command Prompt.
- Updated dependencies [6813caf]
- Updated dependencies [f9c3003]
- Updated dependencies [978764e]
- Updated dependencies [82c5f58]
- Updated dependencies [a0e9aae]
- Updated dependencies [572384e]
- Updated dependencies [297bd76]
- Updated dependencies [7898871]
- Updated dependencies [c3236a3]
- Updated dependencies [f00e874]
- Updated dependencies [5906e3b]
- Updated dependencies [bb5ecef]
- Updated dependencies [bd54d24]
- Updated dependencies [a206dcd]
- Updated dependencies [2ed44d0]
- Updated dependencies [3cceeab]
- Updated dependencies [acd3c32]
- Updated dependencies [335d8e9]
- Updated dependencies [0cf031c]
- Updated dependencies [447e860]
- Updated dependencies [e21aff3]
- Updated dependencies [6930623]
- Updated dependencies [3ceb545]
- Updated dependencies [040b05d]
- Updated dependencies [58985e3]
- Updated dependencies [e08738d]
- Updated dependencies [0c10988]
- Updated dependencies [2b9b69f]
- Updated dependencies [e4e22eb]
- Updated dependencies [eb9fd3d]
- Updated dependencies [cb6e235]
- Updated dependencies [067ff29]
- Updated dependencies [06629ca]
- Updated dependencies [02dac11]
- Updated dependencies [a7b8614]
- Updated dependencies [da7db7e]
  - @cotal-ai/cli@0.183.0
  - @cotal-ai/connector-core@0.183.0
  - @cotal-ai/core@0.183.0
  - @cotal-ai/manager@0.183.0
  - @cotal-ai/workspace@0.183.0
  - @cotal-ai/auth@0.183.0
  - @cotal-ai/runtime@0.183.0
  - @cotal-ai/delivery@0.183.0
  - @cotal-ai/registry@0.183.0
  - @cotal-ai/seat@0.183.0

## 0.182.1

### Patch Changes

- 8d02ac0: Derive the required-argument census totals from reviewed per-file counts so changes in different files do not conflict over a shared total.
- 8eead0e: The desktop app has an Agent apps screen. It lists the application each connector runs (Claude Code, Codex, OpenCode, pi, Hermes and Jcode) with its logo, version and whether it is signed in, and installs a missing one with its maker's own installer in one click, with no terminal. Before you install, each app says which site it downloads from, and a connector that is not one of Cotal's own also shows its package name. When an installer leaves its folder off PATH, the app adds it, and the background service picks the application up. Claude Code and Codex sign in from the app through their own browser sign-in. A connector declares all this in a new `install` field beside `requires`, which the extensions manifest caches and checks.
- e4bef3d: Stop running agents or open them in the system terminal from the desktop agent list, which now shows their state, elapsed time, application and model.
- daf0755: The Claude and Codex guides show how to create the named personas before launching them in the background.
- 92aaa61: On Linux, `cotal daemon install` tells you to create a missing `--daemon-home` directory with mode 0700 when there is no service to recover.
- e0b4c97: When a hosted workflow resume is missing its run ID, the suggested run list keeps the original target and output format.
- 572cb42: Detached Jcode spawns now show a retry with a bare model ID when a persona supplies a prefixed model.
- a5adbcd: MCP connections now choose the next free suffixed name even when the requested name is already at the length limit.
- 6b0da46: Fix Windows updates in a separate Cotal home when another home's daemon is running under the same account.
- 074c49a: Reclaim the unfinished connector recovery snapshot when retrying an interrupted self-update.
- e6a468a: Self-update removes abandoned extension copies left behind when promotion is interrupted before its journal is written.
- 0e36096: `cotal service status` tells you to omit a bare `--exec` instead of asking you to give it a value.
- b850fa8: Fix Windows updates when a stopped daemon left a lock file in this Cotal home and another home's daemon is running.
- Updated dependencies [f9729db]
- Updated dependencies [a47c69b]
- Updated dependencies [fba35eb]
- Updated dependencies [24b89fe]
- Updated dependencies [e64eec6]
- Updated dependencies [938d757]
- Updated dependencies [8495df7]
- Updated dependencies [54ecd82]
- Updated dependencies [5100dc5]
- Updated dependencies [8eead0e]
- Updated dependencies [e4bef3d]
- Updated dependencies [1508bf3]
- Updated dependencies [daf0755]
- Updated dependencies [c368daa]
- Updated dependencies [c788d9f]
- Updated dependencies [35b74b7]
- Updated dependencies [ed3b78e]
- Updated dependencies [20f474c]
- Updated dependencies [d757524]
- Updated dependencies [780f723]
- Updated dependencies [e0b4c97]
- Updated dependencies [572cb42]
- Updated dependencies [985638b]
- Updated dependencies [41baead]
- Updated dependencies [1260ff7]
- Updated dependencies [364a6d1]
- Updated dependencies [5117d48]
- Updated dependencies [63c1509]
- Updated dependencies [a5adbcd]
- Updated dependencies [bc7731a]
- Updated dependencies [cdccf6a]
- Updated dependencies [2af983b]
- Updated dependencies [c27ddc1]
- Updated dependencies [41c615a]
- Updated dependencies [57b3b2d]
- Updated dependencies [412c202]
- Updated dependencies [8a9ffeb]
- Updated dependencies [fab8c5f]
- Updated dependencies [d9a8109]
- Updated dependencies [e6a468a]
- Updated dependencies [287b874]
- Updated dependencies [4fb5871]
- Updated dependencies [e819f05]
- Updated dependencies [74b4870]
- Updated dependencies [b4af2aa]
- Updated dependencies [0e36096]
- Updated dependencies [938cd61]
- Updated dependencies [2b296a3]
- Updated dependencies [b8e8c3e]
- Updated dependencies [ee55746]
- Updated dependencies [82fd7c4]
- Updated dependencies [5767c3a]
- Updated dependencies [cefeea9]
- Updated dependencies [b2f1a77]
- Updated dependencies [8401965]
- Updated dependencies [32b79a6]
- Updated dependencies [f017c32]
- Updated dependencies [e4cca2e]
- Updated dependencies [ac8c75e]
  - @cotal-ai/cli@0.182.1
  - @cotal-ai/connector-core@0.182.1
  - @cotal-ai/manager@0.182.1
  - @cotal-ai/workspace@0.182.1
  - @cotal-ai/core@0.182.1
  - @cotal-ai/auth@0.182.1
  - @cotal-ai/runtime@0.182.1
  - @cotal-ai/seat@0.182.1
  - @cotal-ai/delivery@0.182.1
  - @cotal-ai/registry@0.182.1

## 0.182.0

### Patch Changes

- c032df3: Keep the Activity heading and all four delivery filters readable on narrow phone screens.
- f4b11e7: `cotal service start broker --help` now says that `--config` requires an absolute path.
- db2b232: Status and empty agent lists identify missing executables for the default agent instead of suggesting a launch that cannot start.
- 1142b5a: `cotal ps` and `cotal status` omit the requested Claude variant when `--opt effort=<level>` overrides it.
- f5855be: Self-update uses a compatible Node when Corepack selects an npm version that cannot run on the Node Cotal is using.
- ffba998: When Start service or another step you chose fails, the desktop app keeps showing why until you act on it. Before, the next background status check could replace the reason with "The background service is not running", so a failed Start service looked as if nothing had happened.
- d7e84c6: The desktop app's Background service log now shows the service's output on macOS and Linux. On macOS, launchd created `daemon.log` readable by others, so the app refused to show it. On Linux the output went only to the journal. The service now makes its log private (macOS), or keeps the same bounded private copy as Windows (Linux), first thing when it starts. A space row that says "Manager is not answering" now also gives the Manager's own reason. Reading the application PATH from the login shell no longer hangs on a startup file that waits for input, or waits on a job a startup file left running. It stops at 30 seconds and kills whatever the shell started. It also works for tcsh and csh, which read `~/.login`, and for PowerShell, which reads `~/.profile`. The Windows MSI installer now registers `cotal:` links. Its template wrote the literal key `Software\Classes{{protocol}}`, so links did not open the app after an MSI install. Device sign-in (the app's and `cotal login`) now keeps waiting when one poll gets no usable answer from the provider, such as a dropped connection or a proxy's 5xx page during a restart. It used to end the sign-in at once, even when the person approved a moment later. If the provider is still unreachable when the code expires, sign-in reports it as unreachable, not as expired.
- 1474154: The desktop app's Settings now opens before you sign in, from the window and from the tray's Settings…, so the computer name, the background service log and the version are there when a first sign-in fails. Before, the tray item only showed the window. If the background service was set up but has stopped, the Welcome screen now says so and offers Start service, instead of showing only "Not connected", and the tray says Needs attention. After choosing "Use another Cotal host", a Use Cotal Cloud button goes back.
- b198228: The desktop app's Settings keeps its "Open at login" row while the main screen asks you to sign in again or shows a problem, such as a stopped background service. Before, Startup showed only its heading in those states.
- 1474154: If the desktop app's background service stops while sign-in or setup is waiting on it, the app now says "The background service stopped" and clears that screen once the service is running again. Before, it showed a generic error that pointed to a `cotal daemon` command the app doesn't include, and it stayed on that screen until you chose Try again.
- 1474154: After the desktop app starts its background service (Start service, or before a sign-in), the service step no longer keeps spinning with its first message once the service answers. While it runs, the step now shows the service's latest phase.
- 2183597: After the desktop app updates, it now brings the background service up to its version by itself once no agent is running on the computer. Before, it replaced the window with "Your connection needs an update", and choosing Update connection while agents worked showed "Agent sessions are still running" with a command line to run. While agents run, the window stays usable and says that the update is waiting for them. Error screens also keep their explanation when the computer is in several spaces.
- 1b2b5c3: Show the built-in docs help with `cotal help docs` even when the extension inventory is damaged.
- bbd3730: The extension smoke test checks that an unreadable lock is rejected without retrying, even when the CLI starts slowly.
- 1d10f92: Make short-option corrections and daemon recovery commands copyable in Windows PowerShell and Command Prompt.
- 2494ea2: The Hermes guide shows how to launch an existing profile with a separate agent file that leaves its `SOUL.md` intact.
- 71dcf8e: Reject provider-prefixed Jcode model IDs before starting the seat and show a corrected detached spawn command that uses the bare model ID.
- 319c336: Keep matching local extensions during self-update and repair them from their recorded path instead of npm.
- b67a783: `cotal_dm` now confirms storage without promising delivery when the recipient is offline, and explains that only the original session can receive the message if its inbox still exists.
- 423aa24: Fix full backups of open spaces after a seat disconnects, and restore its DM inbox with the standard inactivity threshold.
- b87866b: The OpenCode guide shows how to create the researcher persona before launching it in the background.
- 803f245: `cotal ext add` explains that registrations with kind `commands` do not create CLI commands and tells extension authors to use `command`.
- 9f63fee: Keep Windows consoles from opening during background extension installs, updates, and helper commands.
- 365e355: Quote local extension paths in reinstall commands so you can paste them into a POSIX shell even when the path contains spaces.
- b5eeb5b: `cotal update --self` now repairs broken bundled extension links on Linux after an npm reinstall, even when the CLI is already at the latest version.
- 7ec0672: When the Manager refuses macOS service repair preparation, show its reason and any recovery step in human and JSON output while keeping exit 3.
- d2e0213: Report how many unread channel posts the MCP inbox omitted when its local buffer filled, and explain how to recover retained posts from channel history.
- 34a9ae0: The required-argument smoke check now passes whether it runs before or after generating the TypeScript API reference.
- 03f7ebf: On Windows and Linux, the Cotal desktop app's Background service log in Settings keeps output from the previous daemon launch so you can see why it stopped after the service restarts.
- 94f8039: Let you confirm moving a local space connection to a signed-in account when the previous holder is signed out or stops answering.
- 9c7a254: Show the running version in text output when the extension inventory is unreadable, and exit with the same partial status as the JSON report.
- ffaf830: Show `--auto [off|on]` and `--notify [off|on]` separately in `cotal update --help` so each value appears with the flag it needs.
- 5e443b3: Give the macOS upgrade matrix 15 seconds to capture daemon status after an update, while still failing the check if status does not answer.
- 633a8c7: The Claude setup guide and connector reference now show how to verify plugin installation and wake-channel registration with `cotal status --wide`.
- debad7c: On Windows, daemon commands explain how to set up a private home or start an uninstalled daemon, and Manager installation points to a local stack instead of systemd.
- 46a16c9: Clearing Create desktop shortcut on the last page of the Windows setup now leaves the desktop without a Cotal shortcut. Setup used to create it before that page, whatever you chose. Silent installs still create it, and the Start menu entry is unchanged.
- 46a16c9: Ending the Windows desktop app's background service in Task Scheduler now stops it. Before, it stopped only the small launcher and left the service itself running, so the app showed nothing wrong and the files stayed in use.
- aa22624: The Windows install guide shows how to use a shorter npm prefix when a long path prevents npm from installing or launching Cotal.
- 2a148ae: On Windows, the background service now starts again within a minute after it exits, also in the Windows session in which it was installed. Its one-minute restart sat on the sign-in trigger, which only begins repeating at the next sign-in, so after a fresh install a service that crashed or was ended stayed down until the person signed out or restarted the computer. The restart now sits on a time trigger, and the sign-in trigger still starts the service at sign-in. Existing installs keep their task until they are installed again; their restart works from the next sign-in.
- 83db958: The Windows docs show how to install, verify, and remove Cotal without changing PowerShell execution policy and how to prepare a project from PowerShell or Command Prompt.
- 46a16c9: Uninstalling the Windows desktop app now also removes the background service it set up. Before, the NSIS and MSI uninstallers left the service's scheduled task registered, so at each sign-in it tried to run the deleted program. The uninstaller now removes that service through the app's own uninstall before deleting files. It leaves a service that a separate Cotal installation registered, keeps the service during an update, and stops with the reason if the service cannot be removed. Uninstalling with the app open no longer leaves Cotal running from the deleted folder: the service is stopped first, then the app and anything it started are closed before files are deleted, in both the NSIS and the MSI uninstaller.
- Updated dependencies [d0d5bf5]
- Updated dependencies [a77d85f]
- Updated dependencies [2a09563]
- Updated dependencies [f4b11e7]
- Updated dependencies [db2b232]
- Updated dependencies [1142b5a]
- Updated dependencies [17bdfa2]
- Updated dependencies [b451e49]
- Updated dependencies [ecd506f]
- Updated dependencies [e8cac22]
- Updated dependencies [31b4a4a]
- Updated dependencies [16065ff]
- Updated dependencies [f6b3823]
- Updated dependencies [896100c]
- Updated dependencies [77a02cd]
- Updated dependencies [6affa71]
- Updated dependencies [f5855be]
- Updated dependencies [0a4f67f]
- Updated dependencies [121be18]
- Updated dependencies [d7e84c6]
- Updated dependencies [be4c3bf]
- Updated dependencies [1b2b5c3]
- Updated dependencies [cac62b4]
- Updated dependencies [998aed8]
- Updated dependencies [733ac16]
- Updated dependencies [a65e1b4]
- Updated dependencies [dcbc26a]
- Updated dependencies [1d10f92]
- Updated dependencies [98c2395]
- Updated dependencies [510f2b1]
- Updated dependencies [c54c4e4]
- Updated dependencies [659fc6c]
- Updated dependencies [75227fb]
- Updated dependencies [609c84d]
- Updated dependencies [71dcf8e]
- Updated dependencies [7ef585e]
- Updated dependencies [06d3f1a]
- Updated dependencies [319c336]
- Updated dependencies [08b57e9]
- Updated dependencies [10babee]
- Updated dependencies [367fad6]
- Updated dependencies [48b6414]
- Updated dependencies [89b3d2a]
- Updated dependencies [945b532]
- Updated dependencies [717b50c]
- Updated dependencies [99ba945]
- Updated dependencies [b67a783]
- Updated dependencies [392fa29]
- Updated dependencies [e16ffa6]
- Updated dependencies [423aa24]
- Updated dependencies [e38c469]
- Updated dependencies [b87866b]
- Updated dependencies [1f37adb]
- Updated dependencies [cba49f9]
- Updated dependencies [db6bfc2]
- Updated dependencies [30b474d]
- Updated dependencies [b670c41]
- Updated dependencies [7e4b026]
- Updated dependencies [c9a8881]
- Updated dependencies [0adb7ba]
- Updated dependencies [050f632]
- Updated dependencies [82fd363]
- Updated dependencies [803f245]
- Updated dependencies [dba1672]
- Updated dependencies [63f375d]
- Updated dependencies [8d276ce]
- Updated dependencies [b4d8ea1]
- Updated dependencies [d50427a]
- Updated dependencies [ed84db3]
- Updated dependencies [9f63fee]
- Updated dependencies [365e355]
- Updated dependencies [b5eeb5b]
- Updated dependencies [1398023]
- Updated dependencies [dd426ff]
- Updated dependencies [0733761]
- Updated dependencies [d2e0213]
- Updated dependencies [cfce2c6]
- Updated dependencies [48b891d]
- Updated dependencies [bf96c8a]
- Updated dependencies [d721a6b]
- Updated dependencies [f5b2a30]
- Updated dependencies [e571906]
- Updated dependencies [34e736e]
- Updated dependencies [1213276]
- Updated dependencies [9c7a254]
- Updated dependencies [f3c334e]
- Updated dependencies [b291174]
- Updated dependencies [be4c516]
- Updated dependencies [0c9e27a]
- Updated dependencies [bdb5aca]
- Updated dependencies [3f6cfef]
- Updated dependencies [ffaf830]
- Updated dependencies [d387f8b]
- Updated dependencies [633a8c7]
- Updated dependencies [eb5849b]
- Updated dependencies [f92cbe4]
- Updated dependencies [e6cd8f2]
- Updated dependencies [debad7c]
- Updated dependencies [6c10b18]
- Updated dependencies [83db958]
- Updated dependencies [f1651fc]
- Updated dependencies [9c0795d]
  - @cotal-ai/cli@0.182.0
  - @cotal-ai/manager@0.182.0
  - @cotal-ai/connector-core@0.182.0
  - @cotal-ai/workspace@0.182.0
  - @cotal-ai/auth@0.182.0
  - @cotal-ai/core@0.182.0
  - @cotal-ai/runtime@0.182.0
  - @cotal-ai/delivery@0.182.0
  - @cotal-ai/registry@0.182.0
  - @cotal-ai/seat@0.182.0

## 0.181.0

### Patch Changes

- df1666c: When a broker start preview needs more options, the retry tells you to remove `--new-instance` and keep the preview and output flags.
- 0765424: The CLI flag inventory test now checks that `--idle-exit` is a string option for service starts and the manager service process.
- 83c33fd: Remove the unsupported `--creds` flag from the `cotal input` reference table.
- 49130cf: The attach and stop commands suggested by `cotal ps` now target the mesh it listed instead of your default mesh.
- 8060402: The scripted self-hosted setup example now creates the required project folder before running setup.
- Updated dependencies [b05f907]
- Updated dependencies [49d14ac]
- Updated dependencies [1db7233]
- Updated dependencies [df1666c]
- Updated dependencies [e768fb9]
- Updated dependencies [7289937]
- Updated dependencies [fde800c]
- Updated dependencies [9935b2a]
- Updated dependencies [d0b9136]
- Updated dependencies [222e6fb]
- Updated dependencies [83c33fd]
- Updated dependencies [36175cd]
- Updated dependencies [e22d95e]
- Updated dependencies [b5d204f]
- Updated dependencies [09617e8]
- Updated dependencies [56eb577]
- Updated dependencies [22f586b]
- Updated dependencies [b91919d]
- Updated dependencies [df886cf]
- Updated dependencies [8ff0e85]
- Updated dependencies [b1590ac]
- Updated dependencies [958a65d]
- Updated dependencies [e88785e]
- Updated dependencies [49130cf]
- Updated dependencies [8060402]
- Updated dependencies [825f3a4]
- Updated dependencies [d76ec5e]
- Updated dependencies [b869681]
  - @cotal-ai/core@0.181.0
  - @cotal-ai/connector-core@0.181.0
  - @cotal-ai/manager@0.181.0
  - @cotal-ai/cli@0.181.0
  - @cotal-ai/runtime@0.181.0
  - @cotal-ai/workspace@0.181.0
  - @cotal-ai/auth@0.181.0
  - @cotal-ai/delivery@0.181.0
  - @cotal-ai/registry@0.181.0
  - @cotal-ai/seat@0.181.0

## 0.180.0

### Patch Changes

- Updated dependencies [bffdc47]
- Updated dependencies [fcd33e4]
  - @cotal-ai/cli@0.180.0
  - @cotal-ai/manager@0.180.0
  - @cotal-ai/workspace@0.180.0
  - @cotal-ai/auth@0.180.0
  - @cotal-ai/delivery@0.180.0
  - @cotal-ai/runtime@0.180.0
  - @cotal-ai/connector-core@0.180.0
  - @cotal-ai/registry@0.180.0
  - @cotal-ai/core@0.180.0
  - @cotal-ai/seat@0.180.0

## 0.179.0

### Patch Changes

- Updated dependencies [3b5bde1]
- Updated dependencies [0413abe]
- Updated dependencies [c7f487b]
- Updated dependencies [2311236]
- Updated dependencies [92cb129]
- Updated dependencies [77efabc]
- Updated dependencies [b384419]
- Updated dependencies [7e34dce]
- Updated dependencies [a66bde2]
  - @cotal-ai/core@0.179.0
  - @cotal-ai/workspace@0.179.0
  - @cotal-ai/connector-core@0.179.0
  - @cotal-ai/manager@0.179.0
  - @cotal-ai/cli@0.179.0
  - @cotal-ai/auth@0.179.0
  - @cotal-ai/delivery@0.179.0
  - @cotal-ai/registry@0.179.0
  - @cotal-ai/runtime@0.179.0
  - @cotal-ai/seat@0.179.0

## 0.178.0

### Patch Changes

- 326c75b: When `cotal backup create` refuses a destination in the maintenance attempt directory, it tells you to choose a destination outside it instead of suggesting cut recovery.
- 410b000: Reject combining `--dry-run` and `--yes` on `backup recover` and `backup cleanup-fallback` before looking up the attempt.
- 808a589: The shutdown reference now explains that `cotal down --space` accepts the matching space for a controller stack in its project folder, while a legacy pidfile sweep still requires omitting the flag.
- 7f8494d: Starting a hosted workflow on an open mesh points to offline simulation or a static-auth mesh instead of suggesting that you start a manager.
- 41bc2ec: Point unknown manifest key errors at the written key when its value starts on another line.
- c7b0b9a: When an npm registry fetch times out during self-update staging, Cotal keeps the previous version installed and tells you to retry when the registry responds.
- e44a59a: On OpenCode 2.x, `cotal models --harness opencode` lists every model instead of an empty list, and a pinned model is checked against the server's complete list. OpenCode answers its model list before its plugins have loaded, with nothing or only some providers' models. The catalog now starts a private `opencode serve --stdio` and the seat's model check reads the list only after `GET /api/plugin` lists a plugin, as `opencode models` does. An empty list, or plugins that do not load in time, reports the catalog unavailable with the reason.
- f69070f: When `cotal service remove` asks you to retry with `--yes`, the printed command keeps `--plain` so the removal receipt stays uncolored.
- 2381465: The scripted local setup example now creates the required project folder before running setup.
- 456eb20: `service add <name>`, `service list`, and manager lifecycle commands such as `manager status` tell you to drop an unknown option instead of moving it after `--`.
- 3f34bab: When `cotal doctor auth` cannot read an exported credential's claims, it advises restoring the file or confirming the intended grants before minting a replacement to a new private path.
- 9370503: Starting a manager with a malformed roster leaves its saved definition unchanged, and the dry run shows why the start would fail.
- Updated dependencies [eb5ace2]
- Updated dependencies [326c75b]
- Updated dependencies [410b000]
- Updated dependencies [166c233]
- Updated dependencies [38c66ad]
- Updated dependencies [808a589]
- Updated dependencies [0f0049d]
- Updated dependencies [7646952]
- Updated dependencies [aca749c]
- Updated dependencies [a68895e]
- Updated dependencies [7f8494d]
- Updated dependencies [528bbb7]
- Updated dependencies [f213be5]
- Updated dependencies [06f82d3]
- Updated dependencies [919fe27]
- Updated dependencies [d15dae4]
- Updated dependencies [6ad1946]
- Updated dependencies [41bc2ec]
- Updated dependencies [ee23092]
- Updated dependencies [4855ce8]
- Updated dependencies [c7b0b9a]
- Updated dependencies [2f9de66]
- Updated dependencies [4b02224]
- Updated dependencies [f69070f]
- Updated dependencies [b056af3]
- Updated dependencies [d987742]
- Updated dependencies [0148116]
- Updated dependencies [f38b204]
- Updated dependencies [39335ec]
- Updated dependencies [19e7254]
- Updated dependencies [7da4ac0]
- Updated dependencies [dc3b4da]
- Updated dependencies [2381465]
- Updated dependencies [ffa2ba3]
- Updated dependencies [0ff9a67]
- Updated dependencies [456eb20]
- Updated dependencies [2328ba7]
- Updated dependencies [ca6b557]
- Updated dependencies [f8c38d3]
- Updated dependencies [1d5bca2]
- Updated dependencies [c1fc8cd]
- Updated dependencies [3f34bab]
- Updated dependencies [f12b4a5]
- Updated dependencies [9370503]
- Updated dependencies [0b8cc85]
  - @cotal-ai/cli@0.178.0
  - @cotal-ai/connector-core@0.178.0
  - @cotal-ai/workspace@0.178.0
  - @cotal-ai/runtime@0.178.0
  - @cotal-ai/manager@0.178.0
  - @cotal-ai/auth@0.178.0
  - @cotal-ai/delivery@0.178.0
  - @cotal-ai/registry@0.178.0
  - @cotal-ai/core@0.178.0
  - @cotal-ai/seat@0.178.0

## 0.177.0

### Patch Changes

- f35ff3d: The local workflow list on an open mesh keeps the journal shortcut and suggests offline simulation instead of starting a hosted run.
- 997a401: Self-update uses the compatible Node.js that asdf selects for the current project, including when a symlink points to a version-named executable, and keeps using it for npm during connector reconciliation.
- e54ad42: Self-update can run npm when a relative PATH entry points to the only Node executable and its directory name contains a colon.
- 744e2b3: When `cotal update --self` makes an owned `node_modules` directory writable, it removes abandoned installation staging in the same run.
- Updated dependencies [3ee534f]
- Updated dependencies [dbc91ac]
- Updated dependencies [d913e8e]
- Updated dependencies [3c1d11f]
- Updated dependencies [1927f75]
- Updated dependencies [e3d4091]
- Updated dependencies [a322bd7]
- Updated dependencies [d03e96f]
- Updated dependencies [6622074]
- Updated dependencies [78d57ec]
- Updated dependencies [068fc9c]
- Updated dependencies [d649b5f]
- Updated dependencies [7b7518b]
- Updated dependencies [3b325e3]
- Updated dependencies [14b6da7]
- Updated dependencies [f21c228]
- Updated dependencies [0bb3186]
- Updated dependencies [4f253b5]
- Updated dependencies [b51ddf7]
- Updated dependencies [e7ad60e]
- Updated dependencies [f35ff3d]
- Updated dependencies [64438d7]
- Updated dependencies [dc37dd9]
- Updated dependencies [2ea3b21]
- Updated dependencies [fca2d4d]
- Updated dependencies [708df55]
- Updated dependencies [eb9d25f]
- Updated dependencies [97e1a38]
- Updated dependencies [67328f6]
- Updated dependencies [731c903]
- Updated dependencies [d8723ea]
- Updated dependencies [8ea5491]
- Updated dependencies [34fb386]
- Updated dependencies [8aa785c]
- Updated dependencies [997a401]
- Updated dependencies [81c5426]
- Updated dependencies [e892942]
- Updated dependencies [d274aca]
- Updated dependencies [a450399]
- Updated dependencies [e54ad42]
- Updated dependencies [e823fc8]
- Updated dependencies [ea285af]
- Updated dependencies [cbc08ad]
- Updated dependencies [b55ae03]
- Updated dependencies [c528cfe]
- Updated dependencies [27d8f41]
- Updated dependencies [ff66e76]
- Updated dependencies [aefcd66]
- Updated dependencies [c9e6ab0]
- Updated dependencies [37be6e1]
- Updated dependencies [6ec3ddc]
- Updated dependencies [a746982]
- Updated dependencies [3fd0417]
- Updated dependencies [b68d521]
- Updated dependencies [086bf0e]
- Updated dependencies [4717a9a]
- Updated dependencies [24c84fe]
  - @cotal-ai/cli@0.177.0
  - @cotal-ai/core@0.177.0
  - @cotal-ai/workspace@0.177.0
  - @cotal-ai/connector-core@0.177.0
  - @cotal-ai/manager@0.177.0
  - @cotal-ai/runtime@0.177.0
  - @cotal-ai/auth@0.177.0
  - @cotal-ai/delivery@0.177.0
  - @cotal-ai/registry@0.177.0
  - @cotal-ai/seat@0.177.0

## 0.176.6

### Patch Changes

- 699a957: Tell users to remove `--adopt` or `--release` from `cotal run check` instead of asking for a handle.
- d91500c: Report a full disk, quota or file-size limit when startup or shutdown cannot write the initial maintenance lock. The command names the file and how to retry instead of reporting an unknown outcome.
- Updated dependencies [664698a]
- Updated dependencies [6765f7f]
- Updated dependencies [699a957]
- Updated dependencies [63458fc]
- Updated dependencies [447b4a4]
- Updated dependencies [4275980]
- Updated dependencies [f363540]
- Updated dependencies [16df2b0]
- Updated dependencies [2df52e0]
- Updated dependencies [b448684]
- Updated dependencies [ea08bc8]
- Updated dependencies [2ee0a1b]
- Updated dependencies [5aacef7]
- Updated dependencies [d91500c]
- Updated dependencies [43931d7]
- Updated dependencies [8304bd2]
  - @cotal-ai/cli@0.176.6
  - @cotal-ai/workspace@0.176.6
  - @cotal-ai/runtime@0.176.6
  - @cotal-ai/auth@0.176.6
  - @cotal-ai/delivery@0.176.6
  - @cotal-ai/manager@0.176.6
  - @cotal-ai/connector-core@0.176.6
  - @cotal-ai/registry@0.176.6
  - @cotal-ai/core@0.176.6
  - @cotal-ai/seat@0.176.6

## 0.176.5

### Patch Changes

- d6ab4a9: Running `cotal` without a command shows the entry screen without checking npm for updates or writing the update cache.
- 6228e12: Backup restore reports a usage error for a store path inside the backup folder and tells you to choose an absent path outside it.
- 4aca5c3: When a restore refuses a symbolic link as its store directory, it tells you to choose an unused path under an existing writable directory.
- 6dd2e41: Retry a partial manifest teardown by run ID without passing the manifest path.
- 1380bb4: Report invalid preferences as an error and an end record in JSON watch, history follow, and channel membership follow streams.
- Updated dependencies [e7e6da6]
- Updated dependencies [8c884a8]
- Updated dependencies [2ec6796]
- Updated dependencies [0a40e6e]
- Updated dependencies [a53b944]
- Updated dependencies [57dd126]
- Updated dependencies [e6810ad]
- Updated dependencies [cfb3c96]
- Updated dependencies [4361c47]
- Updated dependencies [1afc00e]
- Updated dependencies [55bcc18]
- Updated dependencies [e9f798e]
- Updated dependencies [e9ec688]
- Updated dependencies [b13f6e9]
- Updated dependencies [6228e12]
- Updated dependencies [f4c3814]
- Updated dependencies [426469e]
- Updated dependencies [4aca5c3]
- Updated dependencies [6dd2e41]
- Updated dependencies [ee3c94b]
- Updated dependencies [1380bb4]
- Updated dependencies [8719090]
- Updated dependencies [0fda34d]
- Updated dependencies [08c34f8]
  - @cotal-ai/cli@0.176.5
  - @cotal-ai/workspace@0.176.5
  - @cotal-ai/runtime@0.176.5
  - @cotal-ai/auth@0.176.5
  - @cotal-ai/delivery@0.176.5
  - @cotal-ai/manager@0.176.5
  - @cotal-ai/connector-core@0.176.5
  - @cotal-ai/registry@0.176.5
  - @cotal-ai/core@0.176.5
  - @cotal-ai/seat@0.176.5

## 0.176.4

### Patch Changes

- d482720: Broker URL errors tell you to remove the embedded user name and password without suggesting a credential file to commands that cannot use one for the connection.
- 7a6895d: Use a matching endpoint import space from the file, explain how to proceed with relative `ZDOTDIR` or invalid simulation results, and document which JSON modes stream records.
- 5e7f073: Reject a blank `daemon setup --wait` value before service setup instead of treating it as zero. The range error explains how to continue with or without a Manager. An explicit `--wait 0` still skips the wait.
- 073a18b: Keep the selected daemon home in the status command printed after a foreground start finds its lock held or its socket occupied. Copying the command no longer checks the default daemon instead.
- 3071548: Self-update on Linux and macOS can find npm through an empty PATH entry that points to the folder where you ran the command.
- d08cfed: CLI help prints without checking npm for updates or writing update state, even in an interactive terminal.
- e327c36: Startup and persona edits now distinguish a read-only file system from missing directory permissions. Persona commands explain how to recover a broken definition link and no longer suggest editing an unrecognized uppercase file extension after a case collision.
- c6d6949: The CLI guides now show where to find prepared broker logs, how to remove a team in its deployment space, and when history limits require signing trust.
- d8ce619: The migration execution smoke can install its historical CLI fixture again. The release-era npm cutoff applies only to the fixture install, so the smoke still exercises an ordinary update to the current release.
- 48081c4: Persona creation and spawn suggest a channel spelling without leading `#` characters only when that spelling is valid. Persona creation also explains that the 1 MiB size limit includes frontmatter as well as instructions.
- 0b62901: Show how to retry a launch with a valid persona name, identify broken persona links, and keep the selected catalog in persona list suggestions.
- bf936fc: Report a blocked config folder in structured output, include the broker and manager in duplicate spawn attach commands, and correct the split upgrade guide's channel inventory command.
- 488c225: When a file or a looping link occupies the persona catalog path, explain how to restore existing definitions or retry a create with its original source and target options.
- c77c3eb: `cotal update --self` now skips the version check when npm is offline and the temporary cache has no registry metadata. It does not retry with network access and reports any extension promotion it recovered before the check.
- d005be2: Team commands distinguish an unreadable manifest or a path through a non-directory from invalid manifest content. A missing persona diagnostic now suggests a catalog path only if it leads to a readable regular file.
- Updated dependencies [3433dd4]
- Updated dependencies [1632910]
- Updated dependencies [b212d8a]
- Updated dependencies [235ac9a]
- Updated dependencies [d482720]
- Updated dependencies [e0a0bb7]
- Updated dependencies [a447639]
- Updated dependencies [7a6895d]
- Updated dependencies [99e0752]
- Updated dependencies [9bceb76]
- Updated dependencies [8176b19]
- Updated dependencies [73f4306]
- Updated dependencies [82b8ccd]
- Updated dependencies [a2847f0]
- Updated dependencies [3071548]
- Updated dependencies [dd96500]
- Updated dependencies [6f216a1]
- Updated dependencies [7f64ed4]
- Updated dependencies [2761590]
- Updated dependencies [233ea4b]
- Updated dependencies [d08cfed]
- Updated dependencies [959cd61]
- Updated dependencies [894c23b]
- Updated dependencies [937d28e]
- Updated dependencies [db93f37]
- Updated dependencies [f80ee72]
- Updated dependencies [32c02be]
- Updated dependencies [e327c36]
- Updated dependencies [c6d6949]
- Updated dependencies [7fd5c5c]
- Updated dependencies [3696130]
- Updated dependencies [0f60f11]
- Updated dependencies [d31ba81]
- Updated dependencies [c4f04b3]
- Updated dependencies [6831283]
- Updated dependencies [6a3d511]
- Updated dependencies [87465c9]
- Updated dependencies [eaa5e0c]
- Updated dependencies [48081c4]
- Updated dependencies [0b62901]
- Updated dependencies [b7e9657]
- Updated dependencies [d5dff94]
- Updated dependencies [5b2c6be]
- Updated dependencies [36f5399]
- Updated dependencies [c82c548]
- Updated dependencies [bf936fc]
- Updated dependencies [7ad34b1]
- Updated dependencies [1463a46]
- Updated dependencies [61ba7a6]
- Updated dependencies [b7f1a99]
- Updated dependencies [488c225]
- Updated dependencies [9ab52ab]
- Updated dependencies [ba0c256]
- Updated dependencies [3aeffda]
- Updated dependencies [133c786]
- Updated dependencies [871ccaa]
- Updated dependencies [8339e33]
- Updated dependencies [d59c728]
- Updated dependencies [bd04bfc]
- Updated dependencies [c77c3eb]
- Updated dependencies [8903038]
- Updated dependencies [e3350b3]
- Updated dependencies [4381467]
- Updated dependencies [a92b251]
- Updated dependencies [73caa74]
- Updated dependencies [d005be2]
- Updated dependencies [e73a285]
- Updated dependencies [191b461]
- Updated dependencies [0758948]
  - @cotal-ai/cli@0.176.4
  - @cotal-ai/workspace@0.176.4
  - @cotal-ai/core@0.176.4
  - @cotal-ai/runtime@0.176.4
  - @cotal-ai/connector-core@0.176.4
  - @cotal-ai/manager@0.176.4
  - @cotal-ai/auth@0.176.4
  - @cotal-ai/delivery@0.176.4
  - @cotal-ai/registry@0.176.4
  - @cotal-ai/seat@0.176.4

## 0.176.3

### Patch Changes

- Updated dependencies [3cc24ee]
- Updated dependencies [a461dd2]
- Updated dependencies [542c965]
- Updated dependencies [4d8b2e3]
- Updated dependencies [9b757d5]
- Updated dependencies [a99a26e]
  - @cotal-ai/cli@0.176.3
  - @cotal-ai/manager@0.176.3
  - @cotal-ai/auth@0.176.3
  - @cotal-ai/runtime@0.176.3
  - @cotal-ai/connector-core@0.176.3
  - @cotal-ai/delivery@0.176.3
  - @cotal-ai/registry@0.176.3
  - @cotal-ai/core@0.176.3
  - @cotal-ai/seat@0.176.3
  - @cotal-ai/workspace@0.176.3

## 0.176.2

### Patch Changes

- 0187b5d: Document the watch credential selector, show structured formats in endpoint work help, keep the live contract shortcut on the same target, and explain why endpoint describe does not take `--live`.
- 662b968: Fix the upgrade guide link in the workflow operations troubleshooting steps.
- dcccbd9: Foreground spawn previews name unavailable working directories and explain how to retry, prepared persona catalogs work offline with a planned broker address, and manager start help explains when to select by name or by instance ID.
- Updated dependencies [303aba0]
- Updated dependencies [0187b5d]
- Updated dependencies [bd5afe9]
- Updated dependencies [c687d10]
- Updated dependencies [662b968]
- Updated dependencies [dcccbd9]
- Updated dependencies [a51906d]
- Updated dependencies [b32129d]
- Updated dependencies [9dcb30d]
  - @cotal-ai/cli@0.176.2
  - @cotal-ai/connector-core@0.176.2
  - @cotal-ai/manager@0.176.2
  - @cotal-ai/auth@0.176.2
  - @cotal-ai/delivery@0.176.2
  - @cotal-ai/registry@0.176.2
  - @cotal-ai/runtime@0.176.2
  - @cotal-ai/core@0.176.2
  - @cotal-ai/seat@0.176.2
  - @cotal-ai/workspace@0.176.2

## 0.176.1

### Patch Changes

- Updated dependencies [fc7712c]
- Updated dependencies [509deb5]
  - @cotal-ai/workspace@0.176.1
  - @cotal-ai/cli@0.176.1
  - @cotal-ai/auth@0.176.1
  - @cotal-ai/delivery@0.176.1
  - @cotal-ai/manager@0.176.1
  - @cotal-ai/runtime@0.176.1
  - @cotal-ai/connector-core@0.176.1
  - @cotal-ai/registry@0.176.1
  - @cotal-ai/core@0.176.1
  - @cotal-ai/seat@0.176.1

## 0.176.0

### Patch Changes

- 9f6623a: Plain chat points to `:to` for channel history, `pending` lists its broker and credential options, and service and manager help show that `--foreground` and `--dry-run` can be used together.
- 5f75575: A Claude seat that your organization's managed settings stop at startup now fails with Claude's full reason, such as `disableSideloadFlags` refusing `--plugin-dir`. The manager kept only the last 160 characters of the agent's final output line, which cut off the cause that Claude prints first. It now keeps that line whole, up to 4096 characters. The Claude connector docs also describe how an administrator installs the Cotal plugin through managed settings.
- 9f3f3c9: Clarify which workflow commands accept credentials, when preference layers omit fields, how `team check --space` works, and the dashboard's history limit.
- e6a8f62: Get actionable retry advice when `config get` already has a key, `stop` lacks an agent name and has an invalid manager ID, or `backup create` receives an unsupported option.
- dc754d4: Explain how to reach a daemon started with a different `XDG_RUNTIME_DIR`, and make clear when a local space has no machine service to disconnect.
- 29832da: Daemon setup now reports why a recorded service unit could not be verified instead of treating the daemon as uninstalled or suggesting another sign-in.
- 9469733: Daemon service previews distinguish a missing recorded unit file from one they cannot inspect. If access is denied or the path cannot be inspected, the refusal tells you to keep the install receipt and retry after correcting the problem.
- 089f68d: Foreground spawn and persona show explain how to recover from unreadable persona files, persona show suggests a valid name override when needed, and the local catalog flags blank filenames as invalid selectors.
- c982413: Self-update can use a compatible Node.js when Corepack supplies npm or Volta supplies Node.js.
- badd54b: Report how to fix a daemon runtime path that points to a file or a directory that blocks a demo persona.
- df9f0b8: On Linux, a foreground daemon can return to its original runtime directory after a crash and a temporary runtime switch without manual socket cleanup.
- f700d39: Spawn previews warn when a broken default persona link blocks the launch, and foreground spawn explains how to fix the link without replacing it.
- 08acc02: Foreground spawn previews explain how to fix looping persona links, and detached spawn reports that it is waiting without promising a time limit.
- 4df01e6: Verify that `cotal status` recommends enabling JetStream instead of launching an agent when the selected broker lacks JetStream.
- a334492: Find the correct Codex model ID format, the roster command for a missing pending recipient, and the alternate directory option for an existing endpoint scaffold.
- 28b97c7: Show how to look up a missing local workflow ID, label computed calls accurately in plans, and apply scripted race faults before the branches start.
- Updated dependencies [a1432f6]
- Updated dependencies [e9bcb31]
- Updated dependencies [9f6623a]
- Updated dependencies [34819f8]
- Updated dependencies [d4f8140]
- Updated dependencies [5f75575]
- Updated dependencies [2e7626c]
- Updated dependencies [660f6bc]
- Updated dependencies [c510d29]
- Updated dependencies [9f3f3c9]
- Updated dependencies [111824d]
- Updated dependencies [c96bbb9]
- Updated dependencies [4efcb59]
- Updated dependencies [e6a8f62]
- Updated dependencies [96dcb15]
- Updated dependencies [bc03c8b]
- Updated dependencies [821207c]
- Updated dependencies [56b6dc1]
- Updated dependencies [be29f08]
- Updated dependencies [f58f315]
- Updated dependencies [a04a6e6]
- Updated dependencies [6b44b81]
- Updated dependencies [7640299]
- Updated dependencies [d473913]
- Updated dependencies [5c49fdd]
- Updated dependencies [578e339]
- Updated dependencies [e1c3f6c]
- Updated dependencies [089f68d]
- Updated dependencies [d1779ab]
- Updated dependencies [86b1acd]
- Updated dependencies [3fd972e]
- Updated dependencies [44f7180]
- Updated dependencies [4d2a366]
- Updated dependencies [bb563e1]
- Updated dependencies [c982413]
- Updated dependencies [ec4ab86]
- Updated dependencies [88b2111]
- Updated dependencies [eb442eb]
- Updated dependencies [f00167b]
- Updated dependencies [57f9039]
- Updated dependencies [22d1200]
- Updated dependencies [badd54b]
- Updated dependencies [7fea7ce]
- Updated dependencies [3c1e3b0]
- Updated dependencies [36617af]
- Updated dependencies [1baede5]
- Updated dependencies [c384d97]
- Updated dependencies [f84695a]
- Updated dependencies [49f3375]
- Updated dependencies [7266240]
- Updated dependencies [3fd4e25]
- Updated dependencies [1563b0b]
- Updated dependencies [f700d39]
- Updated dependencies [769237d]
- Updated dependencies [08acc02]
- Updated dependencies [40f56e3]
- Updated dependencies [efbc107]
- Updated dependencies [a334492]
- Updated dependencies [985813a]
- Updated dependencies [efe525c]
- Updated dependencies [28b97c7]
- Updated dependencies [bedf4ee]
  - @cotal-ai/cli@0.176.0
  - @cotal-ai/core@0.176.0
  - @cotal-ai/delivery@0.176.0
  - @cotal-ai/manager@0.176.0
  - @cotal-ai/connector-core@0.176.0
  - @cotal-ai/workspace@0.176.0
  - @cotal-ai/auth@0.176.0
  - @cotal-ai/runtime@0.176.0
  - @cotal-ai/registry@0.176.0
  - @cotal-ai/seat@0.176.0

## 0.175.3

### Patch Changes

- 450ccb6: Explain when retrying `cotal_spawn` would start a duplicate helper and point callers to `cotal_invoke` to inspect a helper whose model pin could not be audited.
- dcb7b2b: Self-update uses a compatible installed Node.js to run npm when the Node.js running Cotal is too old for npm.
- 03b122e: Show a usable `cotal auth mint` correction for channel names that start with a hyphen. The suggested `--allow-subscribe` or `--allow-publish` flag uses `=` so the channel is read as its value.
- e580278: The models reference now distinguishes a named catalog read from an all-catalog read: naming the one unreadable catalog with `--harness` fails with exit 5, while an all-catalog read with unreadable rows stays partial with exit 4.
- Updated dependencies [d3b463e]
- Updated dependencies [c70e10c]
- Updated dependencies [c051e2b]
- Updated dependencies [3b83325]
- Updated dependencies [4cb5d4c]
- Updated dependencies [450ccb6]
- Updated dependencies [b5b4a8e]
- Updated dependencies [dcb7b2b]
- Updated dependencies [3e4e94e]
- Updated dependencies [f114800]
- Updated dependencies [85fcd8f]
- Updated dependencies [806ac82]
- Updated dependencies [2f3f625]
- Updated dependencies [b7c10da]
- Updated dependencies [4fb0306]
- Updated dependencies [3f82277]
- Updated dependencies [4d95c41]
- Updated dependencies [506fb9c]
- Updated dependencies [403a331]
- Updated dependencies [d370f3b]
- Updated dependencies [6079050]
- Updated dependencies [c74d5a9]
- Updated dependencies [7b16e50]
- Updated dependencies [03b122e]
- Updated dependencies [48d042f]
- Updated dependencies [a943a0e]
- Updated dependencies [c52e2f2]
- Updated dependencies [a8a1804]
- Updated dependencies [a023cff]
- Updated dependencies [35e08ac]
- Updated dependencies [1d07abd]
- Updated dependencies [ae1e371]
- Updated dependencies [a70411d]
- Updated dependencies [a885864]
- Updated dependencies [bdfbf7c]
- Updated dependencies [67d0971]
- Updated dependencies [faed3de]
- Updated dependencies [5406c82]
- Updated dependencies [2017841]
- Updated dependencies [4429734]
- Updated dependencies [79a9546]
- Updated dependencies [8d1cd63]
- Updated dependencies [1b861dc]
- Updated dependencies [0342cf6]
- Updated dependencies [56ff44a]
  - @cotal-ai/manager@0.175.3
  - @cotal-ai/cli@0.175.3
  - @cotal-ai/connector-core@0.175.3
  - @cotal-ai/workspace@0.175.3
  - @cotal-ai/runtime@0.175.3
  - @cotal-ai/core@0.175.3
  - @cotal-ai/auth@0.175.3
  - @cotal-ai/delivery@0.175.3
  - @cotal-ai/registry@0.175.3
  - @cotal-ai/seat@0.175.3

## 0.175.2

### Patch Changes

- 29aeddc: ACP hides sign-in on spaces without user authentication, sends prose beginning with `/despawn` to the agent, explains how to start a missing manager, and documents that `--server` overrides the recorded broker.
- 5828f27: Resolve dotted default persona names from the catalog for direct launches and previews, and give usable advice when a persona link points to a missing file.
- 2c9d06c: The daemon's hosted Manager child control moves into its own module, with no change in behaviour.
- cc3d82c: When self-update restores write access to an installation directory and then cannot reach the registry, report that no installed packages were replaced. Keep the existing exit status.
- bc64c9a: Self-update finds npm in relative PATH entries from the folder where you ran the command.
- 3d6dcc7: Show the required name for every scripted `service add` form and, if it is missing, explain how to add it without changing the original flags.
- 1afa1b1: Keep the original CLI options when correcting an attach manager ID, removing a source file from hosted resume, or adding a missing run ID to local revoke.
- beddddf: Read captured delivery logs after stopping a stack, start the read-only dashboard without requesting unauthorized live traffic, and show how to restart a stopped open space when `watch` names it.
- e06a2a4: Self-update waits for installed first-party connectors and extensions to reach the registry and keeps the existing installation if a required version is still missing.
- Updated dependencies [5795212]
- Updated dependencies [3c50054]
- Updated dependencies [04680eb]
- Updated dependencies [9983e6f]
- Updated dependencies [a4f500d]
- Updated dependencies [5828f27]
- Updated dependencies [71b06f2]
- Updated dependencies [12e22cf]
- Updated dependencies [42aae23]
- Updated dependencies [7ca1d02]
- Updated dependencies [b6f3750]
- Updated dependencies [f7eac15]
- Updated dependencies [8faf6ba]
- Updated dependencies [a79695b]
- Updated dependencies [d164d0d]
- Updated dependencies [cfbc1c1]
- Updated dependencies [6da28b5]
- Updated dependencies [8a4092a]
- Updated dependencies [744ba35]
- Updated dependencies [cc3d82c]
- Updated dependencies [aaa3e93]
- Updated dependencies [5c86786]
- Updated dependencies [138db65]
- Updated dependencies [5bf58dd]
- Updated dependencies [bc64c9a]
- Updated dependencies [a4ed1cf]
- Updated dependencies [d4ecdff]
- Updated dependencies [c940ed9]
- Updated dependencies [a2486a2]
- Updated dependencies [ccc74e4]
- Updated dependencies [bc2e9c5]
- Updated dependencies [2c8ac32]
- Updated dependencies [3d6dcc7]
- Updated dependencies [ad0f7c7]
- Updated dependencies [1afa1b1]
- Updated dependencies [43cecd8]
- Updated dependencies [beddddf]
- Updated dependencies [df874d6]
- Updated dependencies [e4fb5de]
- Updated dependencies [43cad4b]
- Updated dependencies [e06a2a4]
- Updated dependencies [da49122]
  - @cotal-ai/cli@0.175.2
  - @cotal-ai/core@0.175.2
  - @cotal-ai/delivery@0.175.2
  - @cotal-ai/manager@0.175.2
  - @cotal-ai/workspace@0.175.2
  - @cotal-ai/auth@0.175.2
  - @cotal-ai/runtime@0.175.2
  - @cotal-ai/connector-core@0.175.2
  - @cotal-ai/registry@0.175.2
  - @cotal-ai/seat@0.175.2

## 0.175.1

### Patch Changes

- Updated dependencies [637b535]
  - @cotal-ai/cli@0.175.1
  - @cotal-ai/connector-core@0.175.1
  - @cotal-ai/auth@0.175.1
  - @cotal-ai/delivery@0.175.1
  - @cotal-ai/manager@0.175.1
  - @cotal-ai/registry@0.175.1
  - @cotal-ai/runtime@0.175.1
  - @cotal-ai/core@0.175.1
  - @cotal-ai/seat@0.175.1
  - @cotal-ai/workspace@0.175.1

## 0.175.0

### Patch Changes

- ab0daa5: Show the file path and retry when `send` refuses an empty file, report when a `history` time cutoff may miss retained messages, and accept spaces in `chat --stdio` request IDs.
- Updated dependencies [ab0daa5]
- Updated dependencies [e91ed5b]
- Updated dependencies [6d27a99]
- Updated dependencies [4907c2d]
- Updated dependencies [2262df5]
- Updated dependencies [80a9729]
- Updated dependencies [d48e0eb]
- Updated dependencies [eca2941]
  - @cotal-ai/cli@0.175.0
  - @cotal-ai/workspace@0.175.0
  - @cotal-ai/core@0.175.0
  - @cotal-ai/auth@0.175.0
  - @cotal-ai/manager@0.175.0
  - @cotal-ai/delivery@0.175.0
  - @cotal-ai/runtime@0.175.0
  - @cotal-ai/connector-core@0.175.0
  - @cotal-ai/registry@0.175.0
  - @cotal-ai/seat@0.175.0

## 0.174.4

### Patch Changes

- 4e25638: Correct the `whoami` broker URL requirements, document the paired `manager start` launch flags, and list `mcp` in the CLI command reference.
- c618c33: The service reference example now saves the definition in the newly prepared space even when another space is selected.
- 6bd0f1f: Foreground daemons explain missing Linux runtime directories, start when the published socket path fits, and suggest checking the space name when service status finds no local registration.
- 5af398d: Keep the saved space when `cotal use` cannot read prepared-space records, and reject empty manager selectors without changing update preferences.
- b478053: Self-update on Linux and macOS uses Cotal’s running Node to install built-in connectors even when an older Node is first on PATH.
- f46f6dc: When a service preset or manager launch is missing required flags, keep the supplied options and preview or output mode when retrying.
- fa3107a: Keep JSON refusals quiet when the reader closes the pipe, report failed JSON simulation warnings only in the receipt, and point local run failure views to the driving process instead of manager logs.
- 76e6b4b: `cotal clean history` refuses `--attempt` without deleting any retained messages.
- 7dc8fea: Start prepared spaces alongside manual connections, leave empty folders untouched when adoption is refused, show how to recover damaged prepared records during deletion, and reject invalid space names in config commands.
- a9413a5: Report a partial extension inventory when the installed version differs from the recorded pin. The inventory and the command that refuses to load the mismatched package both give the appropriate reinstall step, including for a local path containing spaces.
- Updated dependencies [4e25638]
- Updated dependencies [ef3c8d8]
- Updated dependencies [a2c9581]
- Updated dependencies [be465f3]
- Updated dependencies [9b4095b]
- Updated dependencies [42a088f]
- Updated dependencies [547391e]
- Updated dependencies [b441d03]
- Updated dependencies [23ca9cb]
- Updated dependencies [8aceac1]
- Updated dependencies [33d9b6a]
- Updated dependencies [c618c33]
- Updated dependencies [ad42f2e]
- Updated dependencies [fd92a4e]
- Updated dependencies [21c8a3f]
- Updated dependencies [283daff]
- Updated dependencies [5af398d]
- Updated dependencies [897ee71]
- Updated dependencies [6a9e42c]
- Updated dependencies [10a88e2]
- Updated dependencies [0b55375]
- Updated dependencies [bd76aab]
- Updated dependencies [4b2ecd3]
- Updated dependencies [b478053]
- Updated dependencies [7bc808c]
- Updated dependencies [f46f6dc]
- Updated dependencies [3738953]
- Updated dependencies [6c8e878]
- Updated dependencies [fa3107a]
- Updated dependencies [814ea23]
- Updated dependencies [76e6b4b]
- Updated dependencies [7dc8fea]
- Updated dependencies [c4bcb08]
- Updated dependencies [a9413a5]
- Updated dependencies [c014b80]
- Updated dependencies [098f308]
- Updated dependencies [d4633a8]
- Updated dependencies [230a508]
- Updated dependencies [0ddea2f]
  - @cotal-ai/connector-core@0.174.4
  - @cotal-ai/cli@0.174.4
  - @cotal-ai/workspace@0.174.4
  - @cotal-ai/core@0.174.4
  - @cotal-ai/manager@0.174.4
  - @cotal-ai/runtime@0.174.4
  - @cotal-ai/auth@0.174.4
  - @cotal-ai/delivery@0.174.4
  - @cotal-ai/registry@0.174.4
  - @cotal-ai/seat@0.174.4

## 0.174.3

### Patch Changes

- 976dec2: Open bundled CLI documentation even when the installed extension inventory is damaged. `cotal docs` skips extension loading and repair, and leaves inventory collection for the daily telemetry event to another command.
- 5878ac6: Reject `--store-dir` on restore cleanup commands so they cannot silently act on a different store.
- 1f65fed: Write JSON refusals in full or print the text refusal on stderr when stdout cannot accept the rest, without changing the exit code.
- 13094dc: Return one JSON preview for `cotal service start <name> --foreground --dry-run --json` without starting the service.
- 8dd65f4: Validate the landing `--channel` (or join-link channel) grammar before dialing in `cotal join`, rejecting invalid names such as empty segments with `USAGE_INVALID` instead of reporting missing mesh provisioning.
- 8a8eca1: Include the resolved `--space` in the `cotal persona show` and `cotal persona edit` commands suggested by `cotal auth mint` when a persona definition fails validation.
- 22f7fa9: Reject invalid manager names without overwriting saved settings, and keep the selected space, broker and manager in noninteractive attach guidance.
- 7d5aaab: Allow shell installer re-runs and `cotal update` to reconcile a Cotal home without contacting a daemon that belongs to another home.
- 15fb4c2: Self-updating an npm installation refreshes its launcher and uses Cotal’s running Node for npm even when an older Node is first on PATH.
- 7a4f20f: Keep the requested space in the suggested start command when manager status or stop finds no manager there.
- f98cece: Workflow commands offer offline simulation on open meshes, keep the selected route in checkpoint and receipt follow-ups, and ship a working simulation example.
- Updated dependencies [cf70dcc]
- Updated dependencies [9a796e0]
- Updated dependencies [976dec2]
- Updated dependencies [c45b4a5]
- Updated dependencies [ab010b5]
- Updated dependencies [5878ac6]
- Updated dependencies [9fb78fc]
- Updated dependencies [affcbdd]
- Updated dependencies [f2158ba]
- Updated dependencies [7235a9d]
- Updated dependencies [1f65fed]
- Updated dependencies [462988d]
- Updated dependencies [b584806]
- Updated dependencies [52c5b11]
- Updated dependencies [a02eab3]
- Updated dependencies [61b02ca]
- Updated dependencies [e8dfc55]
- Updated dependencies [13094dc]
- Updated dependencies [54540c4]
- Updated dependencies [012a37b]
- Updated dependencies [8dd65f4]
- Updated dependencies [7b4ce5a]
- Updated dependencies [43963e8]
- Updated dependencies [dd6e21b]
- Updated dependencies [8a8eca1]
- Updated dependencies [8a7bd4b]
- Updated dependencies [ff4cd00]
- Updated dependencies [b445f00]
- Updated dependencies [957b80e]
- Updated dependencies [b171623]
- Updated dependencies [22f7fa9]
- Updated dependencies [4697bab]
- Updated dependencies [734d0b5]
- Updated dependencies [f85c211]
- Updated dependencies [2260410]
- Updated dependencies [23c283e]
- Updated dependencies [c42b757]
- Updated dependencies [20afd30]
- Updated dependencies [b8c54dd]
- Updated dependencies [eb5320b]
- Updated dependencies [15fb4c2]
- Updated dependencies [7a4f20f]
- Updated dependencies [f98cece]
  - @cotal-ai/cli@0.174.3
  - @cotal-ai/workspace@0.174.3
  - @cotal-ai/runtime@0.174.3
  - @cotal-ai/manager@0.174.3
  - @cotal-ai/core@0.174.3
  - @cotal-ai/auth@0.174.3
  - @cotal-ai/delivery@0.174.3
  - @cotal-ai/connector-core@0.174.3
  - @cotal-ai/registry@0.174.3
  - @cotal-ai/seat@0.174.3

## 0.174.2

### Patch Changes

- f1c7bf1: Prevent self-update reconciliation from rolling back because a daemon for another Cotal home is running.
- 00ae5b5: Stop the shell installer before it makes changes when a file blocks the launcher directory.
- 8da97da: `cotal setup` no longer fails the selected harness when another installed harness cannot refresh its optional Cotal skills. Setup finishes, refreshes the remaining harnesses, and reports the one it skipped as a warning.
- Updated dependencies [7b7e60c]
- Updated dependencies [84d8218]
- Updated dependencies [744d0f8]
- Updated dependencies [1e5fbb4]
- Updated dependencies [175e6c6]
- Updated dependencies [00ae5b5]
- Updated dependencies [8da97da]
  - @cotal-ai/core@0.174.2
  - @cotal-ai/cli@0.174.2
  - @cotal-ai/workspace@0.174.2
  - @cotal-ai/connector-core@0.174.2
  - @cotal-ai/auth@0.174.2
  - @cotal-ai/delivery@0.174.2
  - @cotal-ai/manager@0.174.2
  - @cotal-ai/registry@0.174.2
  - @cotal-ai/runtime@0.174.2
  - @cotal-ai/seat@0.174.2

## 0.174.1

### Patch Changes

- 0d29594: Self-update no longer stops on an interrupted-update record from another config folder when the current config folder does not exist yet. It retains the unusable record and continues, as it does when the folder exists.
- c7b409c: The npm launcher uses the supported Node.js recorded at installation when the Node.js on PATH is too old.
- Updated dependencies [98e726c]
- Updated dependencies [2e9777f]
- Updated dependencies [8ec8bc4]
- Updated dependencies [0d29594]
- Updated dependencies [5b8eb17]
- Updated dependencies [c7b409c]
- Updated dependencies [d287713]
- Updated dependencies [fc7ea92]
  - @cotal-ai/cli@0.174.1
  - @cotal-ai/connector-core@0.174.1
  - @cotal-ai/workspace@0.174.1
  - @cotal-ai/runtime@0.174.1
  - @cotal-ai/auth@0.174.1
  - @cotal-ai/manager@0.174.1
  - @cotal-ai/delivery@0.174.1
  - @cotal-ai/registry@0.174.1
  - @cotal-ai/core@0.174.1
  - @cotal-ai/seat@0.174.1

## 0.174.0

### Patch Changes

- d612999: `auth mint` explains that stopped per-user-auth spaces cannot issue static credentials and names a missing output directory when minting an endpoint caller.
- 656a593: When the desktop app cannot read the account's application PATH, the refusal now names the login shell, its exit status or signal, and its last error output, or says that its startup printed more than 64 KiB. Before, every cause showed the same sentence and left the person nothing to fix.
- fa6c571: Correct the JSON field paths in the workflow answer and amendment receipt documentation.
- 4e0ab2a: Document how to resume `cotal history --follow --json` without skipping unread messages that share the last processed timestamp.
- b17198a: History reads and previews that pass `--force` now tell you to remove it and keep the other arguments instead of suggesting a purge.
- 9cc5f7a: When a manager cannot find the seat named by `stop`, the suggested `ps` command keeps the stop's space, broker and explicit manager selection.
- bf44b77: Keep the verified self-updated release in use when only the npm package manifest timestamp changes.
- 55555ab: Show subscribed channels when a local persona's read allowlist is empty, and let `persona edit` open a private draft to repair invalid frontmatter.
- c0298ea: Avoid the Linux npm launcher warning from a deleted directory where the shell supports it, and make plain `cotal update` exit 0 after successful reconciliation with the registry version reported as not established instead of exiting 1 with “version check failed”.
- b41a012: Self-update restores owner write permission on a read-only retained-generation directory that you own.
- 12bd829: Resume an interrupted self-update with the installed release and reconcile built-in connectors even when the npm registry is offline.
- 0d86b2d: Detached spawn accepts catalog names ending in `.md` and prints a command to restore a missing default persona on the manager's host.
- Updated dependencies [5053a5e]
- Updated dependencies [d612999]
- Updated dependencies [245f5ab]
- Updated dependencies [376469f]
- Updated dependencies [576047e]
- Updated dependencies [ac659de]
- Updated dependencies [0e16f98]
- Updated dependencies [c0dac1c]
- Updated dependencies [e7ef63d]
- Updated dependencies [37b69ed]
- Updated dependencies [766ff72]
- Updated dependencies [9d08e2d]
- Updated dependencies [6e9a832]
- Updated dependencies [ba74c9f]
- Updated dependencies [f93db6f]
- Updated dependencies [721d295]
- Updated dependencies [46f00ce]
- Updated dependencies [9dd33f2]
- Updated dependencies [7efc878]
- Updated dependencies [9454dcb]
- Updated dependencies [733ddbf]
- Updated dependencies [f6760fa]
- Updated dependencies [4e0ab2a]
- Updated dependencies [627d8c5]
- Updated dependencies [b17198a]
- Updated dependencies [2329c23]
- Updated dependencies [f1abc70]
- Updated dependencies [6cd0057]
- Updated dependencies [9cc5f7a]
- Updated dependencies [8d19dbf]
- Updated dependencies [31d4578]
- Updated dependencies [ec11157]
- Updated dependencies [d67f0f7]
- Updated dependencies [26473b2]
- Updated dependencies [3b11ab7]
- Updated dependencies [55555ab]
- Updated dependencies [78d93f9]
- Updated dependencies [19894a7]
- Updated dependencies [4d69bd5]
- Updated dependencies [0f676c9]
- Updated dependencies [c0298ea]
- Updated dependencies [96ef3da]
- Updated dependencies [8864401]
- Updated dependencies [1fba601]
- Updated dependencies [70f0199]
- Updated dependencies [f670fe9]
- Updated dependencies [12bd829]
- Updated dependencies [8fcd1b0]
- Updated dependencies [2f52b64]
- Updated dependencies [f729c04]
- Updated dependencies [5faf2c8]
- Updated dependencies [debeaaa]
- Updated dependencies [d45f432]
- Updated dependencies [c194012]
- Updated dependencies [00dfc8d]
- Updated dependencies [0d86b2d]
- Updated dependencies [f3e469a]
- Updated dependencies [3e16dcd]
  - @cotal-ai/core@0.174.0
  - @cotal-ai/connector-core@0.174.0
  - @cotal-ai/manager@0.174.0
  - @cotal-ai/cli@0.174.0
  - @cotal-ai/workspace@0.174.0
  - @cotal-ai/runtime@0.174.0
  - @cotal-ai/auth@0.174.0
  - @cotal-ai/delivery@0.174.0
  - @cotal-ai/registry@0.174.0
  - @cotal-ai/seat@0.174.0

## 0.173.0

### Patch Changes

- 980dd2f: Reject invalid simulation clock durations before running the workflow, and keep the supplied arguments in the retry commands for `run answer` and `run check`.
- 0db7477: Document every field in the workflow simulation JSON result, including how virtual elapsed time differs from CLI runtime.
- a042b38: Document the digests and skipped verification checks in `cotal endpoint check --json`.
- f79e065: Jcode startup failures report the full path to the private log, so you can open it from any directory on the host that ran Jcode.
- 7adb660: When `cotal clean restore-fallback` finds no maintenance record, it asks you to check the original project folder and verify the attempt ID without claiming the restore has settled.
- Updated dependencies [e268f34]
- Updated dependencies [c2013e2]
- Updated dependencies [e489bae]
- Updated dependencies [980dd2f]
- Updated dependencies [1373059]
- Updated dependencies [a223165]
- Updated dependencies [1012df9]
- Updated dependencies [7bce605]
- Updated dependencies [0f566cd]
- Updated dependencies [a042b38]
- Updated dependencies [b330b93]
- Updated dependencies [1db7cda]
- Updated dependencies [e8a6028]
- Updated dependencies [f79e065]
- Updated dependencies [780a9bf]
- Updated dependencies [5e1c467]
- Updated dependencies [dc60a3b]
- Updated dependencies [5beae54]
- Updated dependencies [871b5b3]
- Updated dependencies [c20f63c]
- Updated dependencies [1bd7817]
- Updated dependencies [721c9ee]
- Updated dependencies [7adb660]
- Updated dependencies [3a33c68]
- Updated dependencies [97bdb7d]
- Updated dependencies [4ac75d7]
- Updated dependencies [f4bbffa]
- Updated dependencies [a08c4dd]
- Updated dependencies [4b80fa0]
- Updated dependencies [48ed7e4]
- Updated dependencies [8087bea]
  - @cotal-ai/core@0.173.0
  - @cotal-ai/connector-core@0.173.0
  - @cotal-ai/cli@0.173.0
  - @cotal-ai/runtime@0.173.0
  - @cotal-ai/seat@0.173.0
  - @cotal-ai/manager@0.173.0
  - @cotal-ai/workspace@0.173.0
  - @cotal-ai/auth@0.173.0
  - @cotal-ai/delivery@0.173.0
  - @cotal-ai/registry@0.173.0

## 0.172.2

### Patch Changes

- b32f661: Clarify that offline workflow validation refusals include findings in the JSON result.
- cfc9f1e: Document the fields returned by `cotal docs --search --json`, including the empty `result.hits` array when nothing matches.
- 250e25c: Show how to list and switch spaces on the CLI entry screen and in top-level help.
- 8b77abe: Let self-update finish when a daemon-hosted Manager starts with the Claude Code connector, and keep a closing parent channel from crashing that Manager.
- 584ab32: Manager install help now explains that unit installation and preview are unsupported and shows how to run the manager from your own unit.
- 6320424: `cotal meshes rm` removes each name once per batch, and `cotal meshes add` refuses an open space the broker does not serve unless you pass `--force` or explicitly accept an unchecked registration in the guided form.
- 801ddb8: Retry space preparation without discarding its record, and get the right stop command when forgetting a running space whose registration is missing.
- b5f3da5: After rolling back an interrupted restore, `cotal clean restore-attempt` tells you to supply the backup directory and repeat your restore options.
- 4d8daee: `cotal space create` now reports a missing space name before downloading or installing built-in extensions.
- Updated dependencies [921f2ba]
- Updated dependencies [2d875ee]
- Updated dependencies [801c561]
- Updated dependencies [d783fed]
- Updated dependencies [f34eea3]
- Updated dependencies [d185913]
- Updated dependencies [7d59745]
- Updated dependencies [4054194]
- Updated dependencies [efdc7d1]
- Updated dependencies [f261418]
- Updated dependencies [2b1e7b4]
- Updated dependencies [e93f99e]
- Updated dependencies [cfc9f1e]
- Updated dependencies [c8794f6]
- Updated dependencies [cfc6883]
- Updated dependencies [09e0dcc]
- Updated dependencies [250e25c]
- Updated dependencies [566a093]
- Updated dependencies [d8dfe64]
- Updated dependencies [6d35ad1]
- Updated dependencies [cd6bfe7]
- Updated dependencies [8b77abe]
- Updated dependencies [005683b]
- Updated dependencies [946a631]
- Updated dependencies [d1fdea1]
- Updated dependencies [584ab32]
- Updated dependencies [edb3a55]
- Updated dependencies [6320424]
- Updated dependencies [262b4d2]
- Updated dependencies [4aba47d]
- Updated dependencies [f4d8651]
- Updated dependencies [7393fd9]
- Updated dependencies [03c937e]
- Updated dependencies [0cafa7c]
- Updated dependencies [ccb865a]
- Updated dependencies [801ddb8]
- Updated dependencies [81d29aa]
- Updated dependencies [ed5599e]
- Updated dependencies [5f67c5e]
- Updated dependencies [b5f3da5]
- Updated dependencies [523032d]
- Updated dependencies [e7792d3]
- Updated dependencies [91bd144]
- Updated dependencies [9df97e2]
- Updated dependencies [98fe7b0]
- Updated dependencies [041fa86]
- Updated dependencies [61ee54b]
- Updated dependencies [2489e19]
- Updated dependencies [7ce3a50]
- Updated dependencies [d5d87e4]
- Updated dependencies [731d13e]
- Updated dependencies [f81e11e]
- Updated dependencies [6d8dba0]
- Updated dependencies [6b69068]
- Updated dependencies [ef90254]
- Updated dependencies [e09d43d]
- Updated dependencies [afc457b]
- Updated dependencies [defb15d]
- Updated dependencies [af9691f]
- Updated dependencies [17b4df4]
- Updated dependencies [4d8daee]
  - @cotal-ai/cli@0.172.2
  - @cotal-ai/workspace@0.172.2
  - @cotal-ai/connector-core@0.172.2
  - @cotal-ai/manager@0.172.2
  - @cotal-ai/auth@0.172.2
  - @cotal-ai/delivery@0.172.2
  - @cotal-ai/runtime@0.172.2
  - @cotal-ai/registry@0.172.2
  - @cotal-ai/core@0.172.2
  - @cotal-ai/seat@0.172.2

## 0.172.1

### Patch Changes

- a3c88a2: If a restore is interrupted after it commits but before the broker starts, Cotal prints the attempt ID and the command to continue it.
- 287ae11: When `cotal daemon connect-check` finds the selected daemon stopped, its foreground startup command now preserves `--daemon-home`.
- 6c8ba21: Daemon status shows that automatic updates are on while native service verification is pending.
- 41170d0: Document the update status and reconciliation fields returned by `cotal version --json`.
- 0e3eb09: Stop the live stack manager even when an older standalone manager is saved, and show how to configure a separate manager when the stack cannot use the requested options.
- 5a18517: Report the correct file position for duplicate YAML keys in `cotal personas list` without printing the persona's frontmatter values.
- e65240d: `cotal daemon service-connect` points open and static-auth spaces to `cotal up` instead of asking you to register a daemon they cannot accept.
- 2002099: `cotal manager status --instance` now refuses an unmatched instance ID instead of reporting a manager known only by its PID.
- 6e98cc0: When an endpoint invocation times out before sending the command, the CLI tells you to change only `--timeout` on the original command without displaying its argument values.
- af34160: The shell installer's dry run now reports the same launcher conflicts as a normal install. It stops if a directory occupies the launcher path, or if the launcher belongs to a different npm installation and a daemon service is recorded.
- fc1eef9: Daemon service commands report invalid space names even when the daemon is stopped.
- fb1ed28: Point `cotal daemon setup` to `cotal up` for a stopped local static-auth or open space, even when a foreground machine daemon is running.
- aa88e1f: The shell installer rejects empty or whitespace-only `--version` values before changing any files.
- 9a06339: Let `cotal ext seed --repair` replace an unreadable connector selection while keeping the original record for recovery.
- 62a9859: When the Linux daemon socket path is too long, point to a shorter private `XDG_RUNTIME_DIR` shared by the daemon and its clients.
- 6d9e144: Self-updates no longer report a deferred machine daemon restart when no daemon or service exists and the runtime directory is missing.
- 4547b70: Report successful writes to your defaults even when an unreadable space record prevents `cotal config` from showing the effective value.
- Updated dependencies [714b325]
- Updated dependencies [46f5a7a]
- Updated dependencies [8cf5da8]
- Updated dependencies [e9d7585]
- Updated dependencies [bc697eb]
- Updated dependencies [9e757ef]
- Updated dependencies [d5365ab]
- Updated dependencies [ddf3386]
- Updated dependencies [dc1bad8]
- Updated dependencies [fc569ee]
- Updated dependencies [d1d8aaa]
- Updated dependencies [a3c88a2]
- Updated dependencies [bbb333c]
- Updated dependencies [3ba92f9]
- Updated dependencies [a79718b]
- Updated dependencies [b921290]
- Updated dependencies [280840a]
- Updated dependencies [4e5a58c]
- Updated dependencies [0e3eb09]
- Updated dependencies [2ec9a4d]
- Updated dependencies [e921676]
- Updated dependencies [79d2574]
- Updated dependencies [4363588]
- Updated dependencies [a880a09]
- Updated dependencies [5a18517]
- Updated dependencies [347027f]
- Updated dependencies [6f05bd5]
- Updated dependencies [ee3a15c]
- Updated dependencies [2d4f340]
- Updated dependencies [be5e46d]
- Updated dependencies [856cf75]
- Updated dependencies [bde81d3]
- Updated dependencies [d8fe52e]
- Updated dependencies [2dd82c8]
- Updated dependencies [7b6d652]
- Updated dependencies [c3d0a38]
- Updated dependencies [50696a6]
- Updated dependencies [1078e3a]
- Updated dependencies [2002099]
- Updated dependencies [f346cde]
- Updated dependencies [6e98cc0]
- Updated dependencies [6078a57]
- Updated dependencies [ed535b3]
- Updated dependencies [af34160]
- Updated dependencies [807e6fd]
- Updated dependencies [1670fbe]
- Updated dependencies [cceb29a]
- Updated dependencies [cf67c96]
- Updated dependencies [b825bde]
- Updated dependencies [6a6a4e4]
- Updated dependencies [a214ad7]
- Updated dependencies [9a06339]
- Updated dependencies [92a6ab4]
- Updated dependencies [8fcbc43]
- Updated dependencies [2c7d939]
- Updated dependencies [fb6c87f]
- Updated dependencies [39840df]
- Updated dependencies [59b4842]
- Updated dependencies [dd65534]
- Updated dependencies [728bde0]
- Updated dependencies [4ebd6da]
- Updated dependencies [e7d4605]
- Updated dependencies [1adcf3f]
- Updated dependencies [c65336e]
- Updated dependencies [2037c77]
- Updated dependencies [c95b329]
- Updated dependencies [4547b70]
- Updated dependencies [fc3d455]
  - @cotal-ai/auth@0.172.1
  - @cotal-ai/cli@0.172.1
  - @cotal-ai/workspace@0.172.1
  - @cotal-ai/connector-core@0.172.1
  - @cotal-ai/core@0.172.1
  - @cotal-ai/manager@0.172.1
  - @cotal-ai/runtime@0.172.1
  - @cotal-ai/delivery@0.172.1
  - @cotal-ai/registry@0.172.1
  - @cotal-ai/seat@0.172.1

## 0.172.0

### Patch Changes

- 4f02fa7: Stop stalled self-update downloads without changing the installed version or counting an automatic update failure.
- 7b4f3dd: Fix global updates from pnpm projects with Corepack and report npm refusals instead of a false registry outage.
- d5aa368: Connection instructions now recommend only the Cotal tools that the connection can call.
- 32241b7: Fix self-update in a separate Cotal home and npm prefix when another home's daemon is already listening at the shared endpoint.
- 1e9c863: Keep npm downgrades compatible with idle retained connector sets and let installation and stack maintenance report unreadable connector selections without losing access to built-in commands.
- 30cba2e: Update Cotal without stopping a selected local stack whose Manager belongs to a separate installation.
- ce44345: Point `cotal daemon setup` and `cotal daemon connect-check` to `cotal up` for stopped local static-auth and open spaces instead of asking users to sign in or register the space again.
- 90ce950: Show the restore attempt and a cleanup command you can copy when `cotal up --foreground --restore` completes the restore.
- ae98f87: Fix `cotal` after Volta or another npm package manager moves the installed package out of its staging directory.
- 3a433d1: The uninstall guide now shows how to remove the machine daemon before deleting the Cotal CLI.
- 87283e8: Linux updates use the validated per-user runtime when `XDG_RUNTIME_DIR` is unset and report a partial self-update with a recovery command if the systemd user manager cannot activate the daemon.
- 1910f21: Report missing or corrupt extension package metadata in `cotal ext list` without loading or repairing packages.
- Updated dependencies [7e28b82]
- Updated dependencies [a0f1ea2]
- Updated dependencies [3067fc5]
- Updated dependencies [80ad491]
- Updated dependencies [6b7dd18]
- Updated dependencies [10b740a]
- Updated dependencies [4f02fa7]
- Updated dependencies [de93c7e]
- Updated dependencies [13090da]
- Updated dependencies [87c15fd]
- Updated dependencies [14b556d]
- Updated dependencies [f166a78]
- Updated dependencies [8aa6645]
- Updated dependencies [7b4f3dd]
- Updated dependencies [d5aa368]
- Updated dependencies [1e9c863]
- Updated dependencies [30cba2e]
- Updated dependencies [f133e87]
- Updated dependencies [807e3e7]
- Updated dependencies [2df89cb]
- Updated dependencies [90ce950]
- Updated dependencies [351daaf]
- Updated dependencies [ae98f87]
- Updated dependencies [3a433d1]
- Updated dependencies [a901ab2]
- Updated dependencies [87283e8]
- Updated dependencies [1910f21]
  - @cotal-ai/cli@0.172.0
  - @cotal-ai/auth@0.172.0
  - @cotal-ai/core@0.172.0
  - @cotal-ai/workspace@0.172.0
  - @cotal-ai/connector-core@0.172.0
  - @cotal-ai/manager@0.172.0
  - @cotal-ai/delivery@0.172.0
  - @cotal-ai/registry@0.172.0
  - @cotal-ai/runtime@0.172.0
  - @cotal-ai/seat@0.172.0

## 0.171.5

### Patch Changes

- 3b5ce0c: Repeating a loopback dashboard start refreshes the private single-use link even without a display or with `--no-open`, while existing browser sessions stay signed in.
- fb2bff5: The shell installer keeps the previous Cotal release when a downgrade is incompatible with its connector state or fails during reconciliation.
- 3d6a37f: The launch watcher reclaims temporary files without spinning when the agent's `PATH` does not include `sleep` or `rm`.
- 6291f81: `cotal manager status` now reports the running stack manager instead of a previously stopped manager service.
- 88313a0: Wait a full hour before automatically installing a newly seen npm release, even if npm changes the latest version during another release's hold.
- 8281e1d: Repair writable connector paths before self-update, identify missing or interrupted npm, and make interrupted connector seeds and updates safe to retry.
- dda2455: Repair a verified Linux background service whose recorded program is missing, without starting it if it was disabled.
- 2f532c1: Stop the shell installer before it changes anything if a directory occupies the launcher path, and explain how to choose another location.
- 2fdf963: Restore reliable smoke coverage for foreground launches, authorization refusals, and roster diagnostics without changing CLI behavior.
- 6ad5fee: Self-update writes journals atomically and names damaged journals while cleaning abandoned staging without removing journals needed for recovery.
- e3563bc: Self-update checks extension peers against the selected Cotal release so a missing archive from a newer release cannot block the update.
- 8708701: A session on a websocket mesh now reconnects after its connection dies without a reset, such as during a laptop sleep, and `cotal_disconnect` no longer hangs while the mesh is unreachable. When the ping check finds such a connection stale, the client stops waiting for the unanswered closing handshake after 5 seconds and reconnects. A failed websocket dial now names the URL it dialed, whether the socket had opened, how long it had been trying or open, and any reason given, where it used to say only `ConnectionError`. A Claude Code disconnect waits at most 3 seconds for the event plane before it stops the connection, so `cotal_connect` can connect the conversation again. A failed `cotal_reconnect` now advises calling it again, where it used to name `/reconnect`, a command Claude Code does not have.
- Updated dependencies [3e30fce]
- Updated dependencies [77d17ea]
- Updated dependencies [ae52379]
- Updated dependencies [bcb2f8e]
- Updated dependencies [07f89b7]
- Updated dependencies [6ba51a8]
- Updated dependencies [dbc7fc8]
- Updated dependencies [d0affc2]
- Updated dependencies [13fbb58]
- Updated dependencies [24daff4]
- Updated dependencies [3ea52d4]
- Updated dependencies [7b216e3]
- Updated dependencies [11081d7]
- Updated dependencies [2f6ff7a]
- Updated dependencies [3b5ce0c]
- Updated dependencies [6f94063]
- Updated dependencies [3accd52]
- Updated dependencies [3d6a37f]
- Updated dependencies [cf8aa51]
- Updated dependencies [4471d1c]
- Updated dependencies [56b1500]
- Updated dependencies [87ae094]
- Updated dependencies [59bee02]
- Updated dependencies [6291f81]
- Updated dependencies [88313a0]
- Updated dependencies [8281e1d]
- Updated dependencies [2f532c1]
- Updated dependencies [2fdf963]
- Updated dependencies [41108ac]
- Updated dependencies [0e46c2b]
- Updated dependencies [e3563bc]
- Updated dependencies [9f948a3]
- Updated dependencies [c2b0250]
- Updated dependencies [8671af5]
- Updated dependencies [8708701]
  - @cotal-ai/auth@0.171.5
  - @cotal-ai/cli@0.171.5
  - @cotal-ai/connector-core@0.171.5
  - @cotal-ai/delivery@0.171.5
  - @cotal-ai/core@0.171.5
  - @cotal-ai/workspace@0.171.5
  - @cotal-ai/manager@0.171.5
  - @cotal-ai/runtime@0.171.5
  - @cotal-ai/registry@0.171.5
  - @cotal-ai/seat@0.171.5

## 0.171.4

### Patch Changes

- 06a66f2: Local MCP clients get direct connection instructions, `input --json` reports an unregistered space as a structured refusal, and removing an absent extension succeeds without changing the installation.
- 635053e: Self-update no longer asks you to retry while it can wait for a previous install, and it tells you to free temporary disk space when npm runs out during dependency checks.
- 0224885: Let an already-current `cotal update --self` succeed even when a running Manager from another installation has an unreadable launch entry.
- d96fc46: When npm runs on an unsupported Node.js version, Cotal stops installation and explains how to upgrade Node.js or use the official installer.
- 0622282: Keep desktop daemon status responsive while starting a Manager for an enabled account space.
- cb8692a: Cotal update explains how to refresh the standalone pi extension without overwriting your copy.
- a58d5bf: Wait for a self-update that is still renewing its npm reservation, then recheck the installed version instead of asking you to retry.
- Updated dependencies [bd46d72]
- Updated dependencies [06a66f2]
- Updated dependencies [635053e]
- Updated dependencies [0df8319]
- Updated dependencies [0224885]
- Updated dependencies [38a233e]
- Updated dependencies [7f6cda9]
- Updated dependencies [8c2d0c9]
- Updated dependencies [a4c17c8]
- Updated dependencies [930d522]
- Updated dependencies [4dd2f49]
- Updated dependencies [1c6566a]
- Updated dependencies [28853bf]
- Updated dependencies [32f3687]
- Updated dependencies [79cc63c]
- Updated dependencies [d96fc46]
- Updated dependencies [29564fe]
- Updated dependencies [58eb0ee]
- Updated dependencies [d44bae8]
- Updated dependencies [cb8692a]
- Updated dependencies [a58d5bf]
- Updated dependencies [4734631]
- Updated dependencies [8e3024e]
- Updated dependencies [b393c16]
- Updated dependencies [85c0a50]
  - @cotal-ai/auth@0.171.4
  - @cotal-ai/cli@0.171.4
  - @cotal-ai/connector-core@0.171.4
  - @cotal-ai/core@0.171.4
  - @cotal-ai/workspace@0.171.4
  - @cotal-ai/manager@0.171.4
  - @cotal-ai/runtime@0.171.4
  - @cotal-ai/delivery@0.171.4
  - @cotal-ai/registry@0.171.4
  - @cotal-ai/seat@0.171.4

## 0.171.3

### Patch Changes

- 0d30c48: Explain the platform requirements before starting the built-in PTY manager on musl or installing the Linux daemon service without systemd.
- 19b5bce: Report missing Hermes models alongside missing `uv` in foreground spawn, and explain how to choose Cloud in interactive setup.
- 9cfba61: Fix npm reinstall after a Cotal self-update so the reinstalled CLI starts normally.
- e514d98: Print `cotal --version` and `cotal -V` without loading the command runtime or installed extensions.
- 0c4b5c0: Fix `cotal mcp` shutdown so closing a stdio client retires its local identity without waiting for another CLI process or expired shutdown timers.
- 01f280f: Fix CLI smoke coverage for signed-out login guidance, private stack cleanup, and broker-only startup.
- 03af687: The uninstall instructions now show where Cotal keeps settings and connectors and when it is safe to remove them.
- b647c12: Make legacy shutdown retries succeed after confirmed agent retirement and show runnable setup guidance in headless status.
- 1a76a35: Keep complete option names, requested JSON, and subcommand help in argument refusals, show seed usage for invalid `ext seed` arguments, and list only supported persona inputs in public `spawn` help.
- eb7fd6a: Validate spawn agent names, channel flags, foreground working directories, structured detached pre-send refusals, and empty `--cwd` and `--root` flags before provisioning or writing records.
- 25a644e: Refuse daemon setup for local static-auth or open spaces before turning them on, and point operators to `cotal up` instead of daemon setup or registration.
- 4a26cd5: Self-update no longer refuses a shared address when the selected stack and its broker are stopped, and `cotal status` asks you to wait for an active update before reconciling extension versions.
- Updated dependencies [0d30c48]
- Updated dependencies [291b1a3]
- Updated dependencies [d4b3949]
- Updated dependencies [632460f]
- Updated dependencies [cb72a76]
- Updated dependencies [19b5bce]
- Updated dependencies [f900d77]
- Updated dependencies [fdac103]
- Updated dependencies [5f67adc]
- Updated dependencies [6a68aab]
- Updated dependencies [072f467]
- Updated dependencies [9aca8fe]
- Updated dependencies [bc32f2b]
- Updated dependencies [342d8af]
- Updated dependencies [e514d98]
- Updated dependencies [0c4b5c0]
- Updated dependencies [01f280f]
- Updated dependencies [a5db381]
- Updated dependencies [504cbb3]
- Updated dependencies [03af687]
- Updated dependencies [f11c18c]
- Updated dependencies [b647c12]
- Updated dependencies [1a76a35]
- Updated dependencies [14ee1ad]
- Updated dependencies [eb7fd6a]
- Updated dependencies [3d6f145]
- Updated dependencies [2463109]
- Updated dependencies [7da2bcd]
- Updated dependencies [4a26cd5]
  - @cotal-ai/manager@0.171.3
  - @cotal-ai/cli@0.171.3
  - @cotal-ai/core@0.171.3
  - @cotal-ai/workspace@0.171.3
  - @cotal-ai/connector-core@0.171.3
  - @cotal-ai/auth@0.171.3
  - @cotal-ai/delivery@0.171.3
  - @cotal-ai/registry@0.171.3
  - @cotal-ai/runtime@0.171.3
  - @cotal-ai/seat@0.171.3

## 0.171.2

### Patch Changes

- d283195: Backup commands now explain symbolic-link loops, `up` rejects an empty `--restore` path before starting anything, and setup help labels the self-hosted example as interactive while the installation guide shows the full scripted command.
- 7a433a6: Report self-update registry connection failures with npm's error code and the scoped registry setting to check instead of asking users to wait for publication.
- 19cc4d2: Fix the CLI setup smoke tests so their Codex stand-ins report the plugin version they installed.
- 31dc8ae: Keep the requested space in broker preset retries and preserve the saved manager settings when a console host override or stack start is rejected.
- 7a433a6: Show the correct foreground start command for an explicit daemon home and report saved automatic update preferences even when another daemon owns the socket.
- 66aef17: Shutdown preserves the requested agent teardown in its confirmation commands, setup points stopped projects to startup, and spawn offers compatible launch and manager restart commands.
- 7a433a6: Wait for a simultaneous self-update of the same npm installation and recheck its installed CLI before replacing packages again.
- 0a5fe42: Quote the folder path in the `backup create` permission error so the suggested `chmod` command works for paths with spaces.
- 00be9bc: Retry the startup scan after a broker interruption so eligible workflow runs can resume without another manager restart.
- 7a433a6: Continue self-update from the restored version, show when an update is still running, and remove abandoned release archive caches without disturbing active checks.
- 4c5ba54: Keep npm-installed Cotal usable when Node is off PATH, leave recovery files untouched on offline updates, and preserve the npm launcher when the shell installer finds a recorded daemon service.
- 7a433a6: Self-update reports when a signal stops npm's dependency check, and `cotal update` accepts the recorded broker URL of a stopped local stack without restarting it.
- Updated dependencies [d283195]
- Updated dependencies [7a433a6]
- Updated dependencies [08ac896]
- Updated dependencies [87b8626]
- Updated dependencies [d388cfe]
- Updated dependencies [da8cb2b]
- Updated dependencies [576ce19]
- Updated dependencies [bf9f8a8]
- Updated dependencies [ae7fa49]
- Updated dependencies [31dc8ae]
- Updated dependencies [2af222f]
- Updated dependencies [6eea486]
- Updated dependencies [66aef17]
- Updated dependencies [7a433a6]
- Updated dependencies [7a433a6]
- Updated dependencies [0a5fe42]
- Updated dependencies [112c892]
- Updated dependencies [00be9bc]
- Updated dependencies [7a433a6]
- Updated dependencies [eb18727]
- Updated dependencies [a45b7bd]
- Updated dependencies [a55bdb0]
- Updated dependencies [4c5ba54]
- Updated dependencies [7a433a6]
- Updated dependencies [549b02c]
- Updated dependencies [7fbd856]
- Updated dependencies [5ce3bda]
  - @cotal-ai/cli@0.171.2
  - @cotal-ai/core@0.171.2
  - @cotal-ai/connector-core@0.171.2
  - @cotal-ai/manager@0.171.2
  - @cotal-ai/workspace@0.171.2
  - @cotal-ai/auth@0.171.2
  - @cotal-ai/delivery@0.171.2
  - @cotal-ai/registry@0.171.2
  - @cotal-ai/runtime@0.171.2
  - @cotal-ai/seat@0.171.2

## 0.171.1

### Patch Changes

- d22042f: The shell installer now configures PATH even when a startup file already contains a comment about Cotal. It preserves existing comments and shows the export command when matching PATH lines may not have run.
- Updated dependencies [0eed499]
- Updated dependencies [a9ac959]
- Updated dependencies [6f43df3]
- Updated dependencies [1a98542]
  - @cotal-ai/connector-core@0.171.1
  - @cotal-ai/cli@0.171.1
  - @cotal-ai/manager@0.171.1
  - @cotal-ai/auth@0.171.1
  - @cotal-ai/delivery@0.171.1
  - @cotal-ai/registry@0.171.1
  - @cotal-ai/runtime@0.171.1
  - @cotal-ai/core@0.171.1
  - @cotal-ai/seat@0.171.1
  - @cotal-ai/workspace@0.171.1

## 0.171.0

### Patch Changes

- 7e9479a: Clarify how to identify the broker executable, answer or resume a workflow, preview a team without its applications, and interpret the dashboard credential in `doctor auth`.
- cd3abfe: Reject malformed space names in daemon status, report unregistered spaces when connecting, and keep nonexistent Managers out of status after disconnect.
- 7c08ef8: Keep shell installs working when the system Node executable is upgraded, explain how to reinstall npm copies after a Node upgrade, and document curl-free and noncolliding install options.
- 93f3e6f: Let manual self-updates on Linux restart a prepared machine daemon, and let future daemons give a slow version probe more time on retry.
- 11555a1: Fix Linux daemon installation when an owned group-writable systemd unit directory sits below a private directory that other accounts cannot traverse.
- 45df48a: On Windows, daemon installation now gives the initial Task Scheduler lookup up to 60 seconds to finish before refusing.
- Updated dependencies [a75caff]
- Updated dependencies [c0b8868]
- Updated dependencies [edd19cc]
- Updated dependencies [7e9479a]
- Updated dependencies [4926192]
- Updated dependencies [185310f]
- Updated dependencies [7ff146c]
- Updated dependencies [3b8a019]
- Updated dependencies [725bd24]
- Updated dependencies [bbea1c9]
- Updated dependencies [3a01e61]
- Updated dependencies [7c08ef8]
- Updated dependencies [b6dcffa]
- Updated dependencies [93dc933]
- Updated dependencies [16a50e3]
- Updated dependencies [096501f]
- Updated dependencies [a4fa66d]
- Updated dependencies [62ee06a]
- Updated dependencies [2aec2ee]
- Updated dependencies [5e915d4]
- Updated dependencies [00fcd05]
- Updated dependencies [11555a1]
- Updated dependencies [67a59e9]
- Updated dependencies [1a51b71]
- Updated dependencies [4303dc5]
- Updated dependencies [f2f8058]
- Updated dependencies [95f1f36]
- Updated dependencies [18044e7]
- Updated dependencies [1303e3f]
- Updated dependencies [f976f2f]
- Updated dependencies [58dcdc6]
- Updated dependencies [3cae462]
  - @cotal-ai/cli@0.171.0
  - @cotal-ai/core@0.171.0
  - @cotal-ai/connector-core@0.171.0
  - @cotal-ai/manager@0.171.0
  - @cotal-ai/delivery@0.171.0
  - @cotal-ai/workspace@0.171.0
  - @cotal-ai/runtime@0.171.0
  - @cotal-ai/auth@0.171.0
  - @cotal-ai/registry@0.171.0
  - @cotal-ai/seat@0.171.0

## 0.170.0

### Patch Changes

- ed8d22c: When self-update refuses a root-owned npm installation, show an administrator command that uses sudo, doas, or a root shell according to what is available.
- d75d210: Make the Linux shell installer put `cotal` on PATH in new Bash login and non-login terminals.
- ad6d984: Show why persona definitions are unreadable, return exit 4 for an incomplete legacy catalog, and reject invalid roles and null launch options before starting an application.
- 0ba92fc: Document how to export Markdown without the source and version line and how to restore a missing default persona.
- cd71f3b: Allow cold hosted Manager connector preparation to finish, report its failure cause on one line, and clear superseded refusals after the Manager answers.
- 49f387d: Quote option values in CLI corrections so they can be pasted into a shell, and show the required status and handoff destination when `cotal run yield` is missing a turn ID.
- e98e136: The desktop app keeps one local daemon status stream open instead of starting a new Node process for every idle status check.
- 6961b8c: Report a conflict when desktop installation finds a running daemon with no install receipt or service unit. Check for a surviving Linux unit before rendering its expected contents.
- 7e7f28a: Daemon-hosted Managers register the Claude Code wake channel before offering Claude Code installed after startup.
- 7a075ae: Retry interrupted daemon status requests so the shell installer can finish reconciliation while the daemon restarts itself.
- 2211285: Keep the private Jcode startup log path readable in detached launch failures, even in deeply nested workspaces.
- 07978b3: On Linux, retrying `cotal update --self` recovers from an interrupted install or reconcile child once its recorded processes are gone.
- b3fd752: Keep running desktop app Managers able to launch agents through installed connectors after the app's runtime path disappears.
- 6bd46bd: Show runnable commands on the CLI entry card and in status when using npx or pnpm dlx, including with a custom pnpm cache.
- 20ff353: Hosted workflows resume from their journals when JetStream returns after a broker outage interrupts a journal write.
- 9ea3082: `cotal up` starts again on a host with no machine identity, such as a container image with no `/etc/machine-id`. Release 0.169.0 refused there after starting the broker, because it recorded process pins that need that identity. Such a host now records no pins and its stack is stopped as it was before 0.169.0.
- 6d5f727: On Windows, Open at login registers Cotal only for the current user, even when the app runs as an administrator.
- Updated dependencies [a9e235f]
- Updated dependencies [13d4130]
- Updated dependencies [d75d210]
- Updated dependencies [b0d9d94]
- Updated dependencies [c701881]
- Updated dependencies [ad6d984]
- Updated dependencies [0ba92fc]
- Updated dependencies [49f387d]
- Updated dependencies [3afefa8]
- Updated dependencies [0e42b19]
- Updated dependencies [dd478d4]
- Updated dependencies [6170fc9]
- Updated dependencies [8c965ac]
- Updated dependencies [b73a8de]
- Updated dependencies [0798da9]
- Updated dependencies [7e7f28a]
- Updated dependencies [111f861]
- Updated dependencies [4a210ef]
- Updated dependencies [bbf57d4]
- Updated dependencies [df23df2]
- Updated dependencies [f797b4c]
- Updated dependencies [b4d4cc1]
- Updated dependencies [a171c3e]
- Updated dependencies [2c0d279]
- Updated dependencies [e824b50]
- Updated dependencies [2b1659e]
- Updated dependencies [07978b3]
- Updated dependencies [6bd46bd]
- Updated dependencies [ee44b80]
- Updated dependencies [78b79b8]
- Updated dependencies [6b1d82d]
- Updated dependencies [fd4bed7]
- Updated dependencies [12cc4ce]
- Updated dependencies [20ff353]
- Updated dependencies [3874152]
- Updated dependencies [9ea3082]
  - @cotal-ai/runtime@0.170.0
  - @cotal-ai/auth@0.170.0
  - @cotal-ai/cli@0.170.0
  - @cotal-ai/workspace@0.170.0
  - @cotal-ai/core@0.170.0
  - @cotal-ai/connector-core@0.170.0
  - @cotal-ai/manager@0.170.0
  - @cotal-ai/delivery@0.170.0
  - @cotal-ai/registry@0.170.0
  - @cotal-ai/seat@0.170.0

## 0.169.0

### Patch Changes

- 58e8073: Explain when no space uses a connected computer and show the terminal command and provider-specific dashboard guidance in setup text and JSON.
- 9e52bd9: Stop self-update immediately when npm's min-release-age or before setting excludes the release, and name the date filter instead of waiting for registry propagation.
- 3f04b38: Scope CLI subcommand help and flag validation across `config`, `run`, `daemon`, `manager`, `service`, `service-endpoint`, and `ext`, and emit JSON envelopes for `daemon --json` usage refusals.
- a9cb553: Support `--json` and `--plain` on `cotal update --auto` and `--notify`, allow `cotal persona edit --json` and `cotal endpoint describe --refresh`, reject impossible calendar dates in `cotal history --since`, refuse `cotal ps --slots` cleanly on open and user-auth spaces, and report `TARGET_NOT_FOUND` when `cotal attach <name> --on <instance>` names an absent agent.
- 893267b: Correct the references for OpenCode 2.x model catalogs, explicit space selection, and service log deletion.
- a3d78c7: Daemon-hosted Managers install and register the Claude Code wake channel without preparing a local space and report Claude Code as unavailable if setup fails.
- 9b7aef2: Keep desktop connection refusals visible with their exact reason and provide recent background service output in Settings.
- 58c16f7: Preserve pnpm dlx command hints and connector state across dlx cache refreshes, quote shell installer lock and PATH remedies, document npm generation store removal, and eliminate the Node 22.10 JSON module experimental warning.
- 9ecacd7: Repair a recorded macOS background service when its application executable has been removed.
  
  The CLI verifies the original LaunchAgent and receipt before moving the service to the current installation. Interrupted source and receipt publication retain a bounded repair record, disabled services stay disabled, and updater output no longer claims that an untouched foreign service was stopped.
- ae78e21: Restore owner write permission on user-owned self-update directories and check npm's global node_modules directory before downloading release archives.
- 08ae3e1: Restore interrupted update snapshots from the original config folder after a newer release selects retained connectors.
- df69317: Concurrent MCP-only hosts using the same local account now receive distinct agent names.
  Local identity provisioning reserves each name before presence starts and keeps it reserved until retirement, so the next host can report the next free suffix and name-based messages remain unambiguous.
- 6fca291: Allow updates from copied or renamed stack folders and use private writable temporary scratch when the configured temporary directory is unavailable.
- 67d9a30: Recover workflow runs after an activation stops before recording its status, reject unsupported check and resume flags before connecting, and keep missing-run remedies on the selected space and manager.
- cadeb7f: List each account computer once and show which sign-in address holds a local space connection when another account is refused.
- eee44d8: Keep completion remedies safe for paths with spaces, leave clean uninstalls untouched, report the installed extension root before seeding, and preserve a working shell installation when a requested release cannot start.
- 1d56740: Let plain `cotal update` reconcile a running standalone space while the background daemon is available, without stopping its agents.
- 8cde363: Report recovery steps in `cotal status` and `cotal ps` when a default stack's Manager stops or hangs or when no agent application is set up, validate named-agent `cotal status` flags before querying Managers, and refresh the recorded store identity when adopting a copied or moved project folder.
- 3e4862f: Keep update smoke tests reliable on busy machines by timing lock holds from child readiness and allowing daemon startup and recovery up to a minute.
- 1dbbfbd: Use disposable npm caches during self-update so a configured cache that is not writable does not prevent upgrading.
- 320fd05: Report application startup failures truthfully, retain actionable diagnostics, leave unsupported event planes off by default, and distinguish unavailable applications from missing executables during setup.
- 1a968ba: Recover unpublished connector copies and abandoned update staging directories so interrupted updates do not block later reconciliation or cleanup.
- cd9b2f7: Fix `cotal update --self` on 0.165.4 through 0.168.0 refusing a newer release with "target pre-install checks returned invalid evidence". After an update with no daemon running, start the recorded service or report why it stays stopped, and name Managers outside the machine daemon again.
- 339d6ee: Verify Linux automatic daemon activation before completing updates and repair abandoned global update markers during manual self-update.
- a6496a5: Let a verified staged update target decide its pre-install checks, retaining running work when daemon activation cannot be authorized.
- de57e89: Wait for a killed updater's surviving install child and finish the requested self-update on the first retry.
- Updated dependencies [ec01e0a]
- Updated dependencies [f5aee20]
- Updated dependencies [b0b7708]
- Updated dependencies [018f2b2]
- Updated dependencies [d5b9887]
- Updated dependencies [9e52bd9]
- Updated dependencies [3f04b38]
- Updated dependencies [a9cb553]
- Updated dependencies [417fabf]
- Updated dependencies [a59864f]
- Updated dependencies [893267b]
- Updated dependencies [a3d78c7]
- Updated dependencies [aa86f45]
- Updated dependencies [f25d7ff]
- Updated dependencies [4fb5779]
- Updated dependencies [e9bee41]
- Updated dependencies [58c16f7]
- Updated dependencies [55e3e40]
- Updated dependencies [f7ff11a]
- Updated dependencies [37a700f]
- Updated dependencies [9ecacd7]
- Updated dependencies [0a67fab]
- Updated dependencies [c7e68ef]
- Updated dependencies [db1f5b4]
- Updated dependencies [e1ae6bc]
- Updated dependencies [c2f9729]
- Updated dependencies [2c48ce6]
- Updated dependencies [a103e1e]
- Updated dependencies [c4ca691]
- Updated dependencies [4c83a17]
- Updated dependencies [08ae3e1]
- Updated dependencies [50573a4]
- Updated dependencies [df69317]
- Updated dependencies [6fca291]
- Updated dependencies [71088a6]
- Updated dependencies [1fa14fd]
- Updated dependencies [67d9a30]
- Updated dependencies [e7fa3bf]
- Updated dependencies [cadeb7f]
- Updated dependencies [d4a5242]
- Updated dependencies [14ee8cd]
- Updated dependencies [173799b]
- Updated dependencies [5b63d96]
- Updated dependencies [eee44d8]
- Updated dependencies [519ad70]
- Updated dependencies [1360657]
- Updated dependencies [5338176]
- Updated dependencies [a487faa]
- Updated dependencies [8cde363]
- Updated dependencies [f5aee20]
- Updated dependencies [3e4862f]
- Updated dependencies [e09252c]
- Updated dependencies [4362eb1]
- Updated dependencies [963db93]
- Updated dependencies [f5aee20]
- Updated dependencies [4050457]
- Updated dependencies [7775e33]
- Updated dependencies [a8d75ff]
- Updated dependencies [63724bb]
- Updated dependencies [1dbbfbd]
- Updated dependencies [320fd05]
- Updated dependencies [1a968ba]
- Updated dependencies [c28b783]
- Updated dependencies [339d6ee]
- Updated dependencies [a6496a5]
- Updated dependencies [de57e89]
- Updated dependencies [2a71cc3]
- Updated dependencies [2f36c2d]
  - @cotal-ai/core@0.169.0
  - @cotal-ai/connector-core@0.169.0
  - @cotal-ai/workspace@0.169.0
  - @cotal-ai/cli@0.169.0
  - @cotal-ai/auth@0.169.0
  - @cotal-ai/runtime@0.169.0
  - @cotal-ai/manager@0.169.0
  - @cotal-ai/seat@0.169.0
  - @cotal-ai/delivery@0.169.0
  - @cotal-ai/registry@0.169.0

## 0.168.0

### Patch Changes

- 52e6c81: Install host-compatible optional dependencies despite npm's omit=optional setting so repeated updates do not reinstall every built-in connector.
- 34667b0: Print only the Node.js version requirement and upgrade instructions when Cotal starts on an older Node runtime.
- 077325c: Updates leave Claude configuration untouched when no Cotal integration is installed.
  The refresh checks installation records before taking mutation locks, so a read-only unused Claude directory no longer blocks reconciliation or its rollback.
- 5409ab0: Keep the background service idle after an automatic update. Its replacement poll reads execution metadata without rehashing the retained package every second. Command startup, replacement verification and hosted Manager admission still validate the complete inventory.
- cfd5730: Keep daemon services on the invoked Node path so distribution Node upgrades do not strand them on a removed versioned executable. Retain only a same-directory alias of the running runtime, avoiding version managers' transient shell directories. Provide explicit service inspection and replacement guidance for older units without hiding an absent daemon endpoint behind a service lookup failure.
- f769fff: Explain how to install with npm as a normal user when distribution Node has a root-owned global prefix.
- Updated dependencies [296ea4d]
- Updated dependencies [d164a59]
- Updated dependencies [4ad482d]
- Updated dependencies [5c54061]
- Updated dependencies [818992b]
- Updated dependencies [52e6c81]
- Updated dependencies [6546892]
- Updated dependencies [f60af89]
- Updated dependencies [bd5b41b]
- Updated dependencies [97a8f1a]
- Updated dependencies [d443ef1]
- Updated dependencies [cfd5730]
- Updated dependencies [b0e70a5]
- Updated dependencies [f769fff]
- Updated dependencies [5723f51]
- Updated dependencies [b31e1e8]
- Updated dependencies [9d5a50b]
  - @cotal-ai/connector-core@0.168.0
  - @cotal-ai/auth@0.168.0
  - @cotal-ai/core@0.168.0
  - @cotal-ai/manager@0.168.0
  - @cotal-ai/cli@0.168.0
  - @cotal-ai/seat@0.168.0
  - @cotal-ai/delivery@0.168.0
  - @cotal-ai/registry@0.168.0
  - @cotal-ai/runtime@0.168.0
  - @cotal-ai/workspace@0.168.0

## 0.167.0

### Patch Changes

- ba558e0: Fail the shell installation with the startup error when the installed Cotal cannot run.
- f287b21: Document the tar prerequisite for minimal Linux images before the install command and show the Rocky Linux package command when tar is missing.
- 6f3c77d: Software updates leave Managers owned by another home running without requiring that home's continuity or credentials.
  
  The update names the proven Manager coordinates and leaves its loaded version running until it is restarted from its own home. For a Manager registered in the calling home, only missing credentials become nonblocking. Other failures remain refusals. Connector sets stay until the authenticated update collector can prove they are unused.
- c1cf22c: Recover damaged update preferences with a private backup and documented defaults when reading or changing them through the CLI.
- dfa8b78: Shared CLI installations now distinguish home-local connector reconciliation from updating the CLI itself.
  Keep ordinary per-home reconciliation and name `cotal update` for stale local inventories. Automatic generation migration leaves a shared canonical connector graph used by an older recorded local Manager unchanged, reports that its connectors stay at their version until restart, and lets the ordinary command continue. Explicit reconciliation stays strict. A validated separate release selection can reconcile without changing that Manager's graph.
- Updated dependencies [085280b]
- Updated dependencies [10f1d98]
- Updated dependencies [20a6ea6]
- Updated dependencies [437418e]
- Updated dependencies [186fc68]
- Updated dependencies [c394c2c]
- Updated dependencies [dc22997]
- Updated dependencies [3227911]
- Updated dependencies [ded2be1]
- Updated dependencies [dbf310b]
- Updated dependencies [ba558e0]
- Updated dependencies [7ba7ff5]
- Updated dependencies [8d3ef2f]
- Updated dependencies [211142b]
- Updated dependencies [ad38504]
- Updated dependencies [6f3c77d]
- Updated dependencies [eead187]
- Updated dependencies [41d7ae9]
- Updated dependencies [735dcd2]
- Updated dependencies [5b5d19e]
- Updated dependencies [b7b152b]
- Updated dependencies [6f4c67b]
- Updated dependencies [c1cf22c]
- Updated dependencies [6c2c27f]
- Updated dependencies [afa5f97]
- Updated dependencies [7bf5e73]
- Updated dependencies [70842a1]
- Updated dependencies [d8caff5]
- Updated dependencies [dfa8b78]
- Updated dependencies [d97f549]
- Updated dependencies [61416ac]
- Updated dependencies [3705c35]
  - @cotal-ai/cli@0.167.0
  - @cotal-ai/auth@0.167.0
  - @cotal-ai/workspace@0.167.0
  - @cotal-ai/connector-core@0.167.0
  - @cotal-ai/core@0.167.0
  - @cotal-ai/manager@0.167.0
  - @cotal-ai/runtime@0.167.0
  - @cotal-ai/delivery@0.167.0
  - @cotal-ai/registry@0.167.0
  - @cotal-ai/seat@0.167.0

## 0.166.3

### Patch Changes

- 5b96741: Name commands in backticks in the selection notes, the sign-in hints, the update refusals and the Manager restart line, so a wrapped line keeps each command whole. `cotal mcp --help` now shows examples.
- ef2247a: Correct desktop install smoke expectations for the service identity checks performed before a fresh installation.
- 5217b90: Recover invalid desktop preferences with a preserved copy and a visible notice without changing Open at login.
- 1a623d6: Explain how to stop hosted workflows on a default local stack.
  
  The workflow guide and issue-orchestrator example now name `cotal down --yes` for a manager started without a saved service and state its whole-stack impact. A retained manager addressed as `stack-manager` refuses stop and restart with the supported stop path instead of suggesting a service definition. Prepared controller stacks keep their manager stop followed by `cotal up` path.
- 784144e: Allow slow entry version verification during self-update and report timeouts distinctly from version mismatches.
- Updated dependencies [5b96741]
- Updated dependencies [c1734e0]
- Updated dependencies [fb871f5]
- Updated dependencies [3eeb06f]
- Updated dependencies [efa97b0]
- Updated dependencies [ec9b5cb]
- Updated dependencies [1a623d6]
- Updated dependencies [9bd3a9c]
- Updated dependencies [de1995a]
- Updated dependencies [f4c46bb]
  - @cotal-ai/cli@0.166.3
  - @cotal-ai/auth@0.166.3
  - @cotal-ai/workspace@0.166.3
  - @cotal-ai/core@0.166.3
  - @cotal-ai/connector-core@0.166.3
  - @cotal-ai/manager@0.166.3
  - @cotal-ai/delivery@0.166.3
  - @cotal-ai/runtime@0.166.3
  - @cotal-ai/registry@0.166.3
  - @cotal-ai/seat@0.166.3

## 0.166.2

### Patch Changes

- 2361917: Let pre-install checks briefly observe a seatless preserving Manager while its daemon releases a dead updater's hold.
  
  The read-only check stays bound to the same daemon and Manager and refuses live, unknown, occupied or changed custody without releasing holds or restarting services.
- fb7041c: Release a Manager's update preservation when the requesting updater has exited.
  
  The daemon checks the authenticated updater's process lifetime and releases its exact preservation attempt. Live or unknown owners keep their fences, and update admission and service ownership behavior remain unchanged.
- e7f9ee0: Remove unused retained connector release sets after publication while keeping releases used by local Managers, the daemon and surviving seats, and preserving older sets with unknown seat provenance.
- e73eb92: Keep a local conversation's requested name when reconnecting after its previous host was killed.
- 56b8180: Show the daemon generation wait line when a quiet update reconciliation refuses, while keeping successful updates to one wait line.
- e97754f: Restore capability census ownership for dashboard launch flags and the waiting update parent marker, with references to their existing smoke coverage.
- Updated dependencies [e7f9ee0]
- Updated dependencies [e73eb92]
- Updated dependencies [99afd1d]
- Updated dependencies [f85c802]
  - @cotal-ai/workspace@0.166.2
  - @cotal-ai/manager@0.166.2
  - @cotal-ai/cli@0.166.2
  - @cotal-ai/auth@0.166.2
  - @cotal-ai/connector-core@0.166.2
  - @cotal-ai/delivery@0.166.2
  - @cotal-ai/runtime@0.166.2
  - @cotal-ai/registry@0.166.2
  - @cotal-ai/core@0.166.2
  - @cotal-ai/seat@0.166.2

## 0.166.1

### Patch Changes

- 5d4ffaf: Daemon uninstall waits through a macOS peer disconnect during shutdown.
  
  The bounded shutdown check reobserves a connection closed before its kernel identity could be read. It still requires the daemon process and endpoint to be gone before removing the recorded installation.
- 6cacf74: Recover an unchanged Linux daemon service after its local Cotal home was deleted. Install and uninstall verify the surviving protected service source and native unit before restoring its receipt or removing it, and refuse modified or overridden units.
- 41f261a: Repeating daemon installation on Linux succeeds when the recorded service is unchanged and belongs to this installation. It verifies the existing unit without rewriting it or restarting the daemon.
- ae73950: Self-update reports a stopped service owned by another installation once.
  
  The reconcile child honors the updater's existing reporting marker for this fact. A child started by an older updater without that marker still reports it. Service ownership checks and stopped-service behavior are unchanged.
- b0ae04c: Keep the installer launcher on the updated CLI when reconciliation repairs installation permissions, and verify the selected version before reporting success.
- 85608df: Applications without a native Cotal connector can serve the gateway tools with `cotal mcp`. The stdio host keeps one local mesh identity until disconnect, uses the existing terminal-seat lifetime on static spaces, and retires that identity on shutdown. Signed-in spaces still require a native or hosted connector.
- 646122b: Remove unused internal CLI exports and an uncalled manager cleanup helper without changing command behavior.
- 8b0c336: Bound Linux daemon service startup to 60 seconds so systemd restarts a hung daemon even after its updater stops observing readiness.
- 927e317: Reconcile retained shell-installed daemon services when reinstalling after removal of their Node runtime.
- 3fb9ae2: Reconcile a POSIX installation after a manual upgrade without stopping its standalone Manager or seats.
  
  Authenticate the Manager and seat inventory, then reconcile connectors in a separate installation-and-release prefix while retaining the previous prefix at its original paths. Initial installed reconciliation also preserves the shared prefix so a Manager started from another copy can keep launching its loaded connector generation until restart. Windows, source checkouts and version-changing admission are unchanged.
- 45fcbb8: Retry transient package download failures during self-update with a short bounded backoff.
- b434656: Let Linux daemon commands reach the existing private runtime directory and user manager from non-login sessions without runtime environment variables.
- Updated dependencies [8acd8b7]
- Updated dependencies [5d4ffaf]
- Updated dependencies [04338d1]
- Updated dependencies [1eed7a4]
- Updated dependencies [43cbc00]
- Updated dependencies [b0ae04c]
- Updated dependencies [eaffa0a]
- Updated dependencies [85608df]
- Updated dependencies [ad4775c]
- Updated dependencies [ef7e5c4]
- Updated dependencies [d4eee72]
- Updated dependencies [927e317]
- Updated dependencies [2708bfd]
- Updated dependencies [3fb9ae2]
- Updated dependencies [7debbae]
- Updated dependencies [45fcbb8]
- Updated dependencies [512ad63]
- Updated dependencies [88d8b80]
- Updated dependencies [ec18250]
  - @cotal-ai/cli@0.166.1
  - @cotal-ai/seat@0.166.1
  - @cotal-ai/workspace@0.166.1
  - @cotal-ai/core@0.166.1
  - @cotal-ai/manager@0.166.1
  - @cotal-ai/connector-core@0.166.1
  - @cotal-ai/auth@0.166.1
  - @cotal-ai/delivery@0.166.1
  - @cotal-ai/runtime@0.166.1
  - @cotal-ai/registry@0.166.1

## 0.166.0

### Minor Changes

- eb012be: Withdraw harness permission requests, released in 0.165.0. A Claude Code connector no longer holds a permission prompt for its owner to answer from another session, so Claude Code's own dialog is the only way to answer one. This removes the `perm` answer subject, the `cotal_permissions_<space>` bucket and its readers, the `@cotal-ai/core/permissions` export, the `request` field on a presence condition and `permissionRequests` on a Manager `status.connectors` row. The Manager cluster advances to revision 51. A space set up on 0.165 keeps the bucket, which this release neither reads nor writes.

### Patch Changes

- ac3c362: Fix the daemon generation smoke fixture to verify a replacement whose CLI reports the new version.
- 7fddf2e: Reject extra persona names in legacy `personas` commands before reading or changing the catalog.
- cc7a9af: Remove an unused auth smoke probe that still expected Mesh manifests to deploy through spawn --file, keeping the maintained user-mode teardown suite as coverage.
- 172b44b: Linux daemon installation now accepts home and config directories containing spaces.
  Decode systemd's quoted environment values without evaluating shell text, while retaining directory validation and refusal of malformed values.
- af715ee: Self-updates without a machine daemon now finish successfully after reconciliation.
  Keep the no-daemon return even when the version-changing updater has already waited for its installed generation.
- b4ae407: `cotal update --self` from a release before 0.166.0 prints the daemon wait line again. The reconcile step of the new version stayed quiet whenever an updater had started it, on the assumption that the updater prints `machine daemon: waiting up to 120s for Cotal <version> and its hosted Managers before the continuity check` afterwards. An updater from 0.164.10 does not wait there, so the update waited up to two minutes without saying why. The updater now tells its reconcile step that it waits, and the step stays quiet only then.
- 417ad60: Windows setup now waits for the matching service reply when recovering from a timed-out preparation request.
  
  The installer keeps partial replies across reads and discards only replies to requests that timed out. Malformed or unknown replies refuse the connection, and a missing abort reply remains unconfirmed. This also works when setup talks to an older installed runtime.
- Updated dependencies [3bebc51]
- Updated dependencies [126e7e5]
- Updated dependencies [af1cfe4]
- Updated dependencies [764846a]
- Updated dependencies [0bc52e5]
- Updated dependencies [6eea404]
- Updated dependencies [18b3348]
- Updated dependencies [5c46721]
- Updated dependencies [38ce17f]
- Updated dependencies [a5e152a]
- Updated dependencies [2947faa]
- Updated dependencies [09fcc8a]
- Updated dependencies [7fddf2e]
- Updated dependencies [c2d9d90]
- Updated dependencies [a1093f9]
- Updated dependencies [cb88e19]
- Updated dependencies [6faefbd]
- Updated dependencies [3d2ef16]
- Updated dependencies [0ee3034]
- Updated dependencies [7a97e03]
- Updated dependencies [459d5be]
- Updated dependencies [cc7a9af]
- Updated dependencies [2e6753b]
- Updated dependencies [c6fdddb]
- Updated dependencies [bab5d96]
- Updated dependencies [3b09cff]
- Updated dependencies [6446895]
- Updated dependencies [b70b433]
- Updated dependencies [8a17372]
- Updated dependencies [172b44b]
- Updated dependencies [69a37b7]
- Updated dependencies [98466e7]
- Updated dependencies [f18740d]
- Updated dependencies [dd50061]
- Updated dependencies [b4ae407]
- Updated dependencies [501c465]
- Updated dependencies [eb012be]
- Updated dependencies [c826ae0]
  - @cotal-ai/cli@0.166.0
  - @cotal-ai/workspace@0.166.0
  - @cotal-ai/core@0.166.0
  - @cotal-ai/manager@0.166.0
  - @cotal-ai/auth@0.166.0
  - @cotal-ai/connector-core@0.166.0
  - @cotal-ai/delivery@0.166.0
  - @cotal-ai/runtime@0.166.0
  - @cotal-ai/registry@0.166.0
  - @cotal-ai/seat@0.166.0

## 0.165.4

### Patch Changes

- e50f5af: Refresh local computer vitals while the daemon is signed out.
- Updated dependencies [62a04ab]
- Updated dependencies [e7d413b]
- Updated dependencies [16d0381]
- Updated dependencies [20ed7a7]
- Updated dependencies [e61f1d5]
- Updated dependencies [5413861]
- Updated dependencies [b1c2fb9]
- Updated dependencies [d2923ec]
- Updated dependencies [5d9c40b]
- Updated dependencies [d5ecb99]
- Updated dependencies [0ba9fe1]
- Updated dependencies [ff2dc46]
  - @cotal-ai/cli@0.165.4
  - @cotal-ai/core@0.165.4
  - @cotal-ai/connector-core@0.165.4
  - @cotal-ai/workspace@0.165.4
  - @cotal-ai/manager@0.165.4
  - @cotal-ai/auth@0.165.4
  - @cotal-ai/delivery@0.165.4
  - @cotal-ai/registry@0.165.4
  - @cotal-ai/runtime@0.165.4
  - @cotal-ai/seat@0.165.4

## 0.165.3

### Patch Changes

- 1c0b96f: A leading flag typed with a typographic dash, such as `cotal ––json status` or `cotal −−version`, is now refused naming the flag to type with hyphens, as the same word after the command word already was. It was reported as an unknown command, and `−−version` was offered the `version` command.
- c6a9c64: Explain the required administrator privileges for updating a non-writable npm installation and the separate normal-account reconciliation step.
- 9620b5b: Keep the selected release and working Node runtime links when rerunning the shell installer.
- 91b3067: Output redirected to a file that a file-size limit or a full disk cuts short now reports `✗ could not write to stdout` on stderr and exits 3. Before, Node's file stream counted a partial write as done, so `cotal docs cli-usage --json > report.json` under `ulimit -f 1` left 1024 bytes of invalid JSON and exited 0.
- a4dd00e: `cotal update --self` no longer stops when a Manager for the selected hosted space runs on this machine from another Cotal installation. That Manager keeps its own files, so the update installs, reconciles and exits 0. Before, the update installed the new version, refused on that Manager and rolled back.
- Updated dependencies [ac95cec]
- Updated dependencies [070a882]
- Updated dependencies [e67578a]
- Updated dependencies [5d57737]
- Updated dependencies [1c0b96f]
- Updated dependencies [2072e00]
- Updated dependencies [21f46ae]
- Updated dependencies [4f52a07]
- Updated dependencies [9620b5b]
- Updated dependencies [91b3067]
- Updated dependencies [a4dd00e]
- Updated dependencies [3b68b85]
  - @cotal-ai/cli@0.165.3
  - @cotal-ai/runtime@0.165.3
  - @cotal-ai/auth@0.165.3
  - @cotal-ai/manager@0.165.3
  - @cotal-ai/connector-core@0.165.3
  - @cotal-ai/delivery@0.165.3
  - @cotal-ai/registry@0.165.3
  - @cotal-ai/core@0.165.3
  - @cotal-ai/seat@0.165.3
  - @cotal-ai/workspace@0.165.3

## 0.165.2

### Patch Changes

- ef35bc2: An already-current Linux self-update no longer asks you to stop a standalone Manager that keeps its loaded generation. It reports the same retention policy as a staged update, while hosted daemon checks and in-place updates stay unchanged.
- Updated dependencies [f419ba9]
- Updated dependencies [e36b376]
- Updated dependencies [f57b717]
- Updated dependencies [9c47f34]
- Updated dependencies [575d7c6]
- Updated dependencies [4767c1d]
- Updated dependencies [9edbf60]
- Updated dependencies [3d3b1dd]
- Updated dependencies [c040eec]
- Updated dependencies [614bd86]
- Updated dependencies [88919a2]
  - @cotal-ai/core@0.165.2
  - @cotal-ai/cli@0.165.2
  - @cotal-ai/connector-core@0.165.2
  - @cotal-ai/workspace@0.165.2
  - @cotal-ai/auth@0.165.2
  - @cotal-ai/delivery@0.165.2
  - @cotal-ai/manager@0.165.2
  - @cotal-ai/registry@0.165.2
  - @cotal-ai/runtime@0.165.2
  - @cotal-ai/seat@0.165.2

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.
- Updated dependencies [78aa32d]
- Updated dependencies [467f84b]
  - @cotal-ai/auth@0.165.1
  - @cotal-ai/cli@0.165.1
  - @cotal-ai/connector-core@0.165.1
  - @cotal-ai/core@0.165.1
  - @cotal-ai/delivery@0.165.1
  - @cotal-ai/manager@0.165.1
  - @cotal-ai/registry@0.165.1
  - @cotal-ai/runtime@0.165.1
  - @cotal-ai/workspace@0.165.1
  - @cotal-ai/seat@0.165.1

## 0.165.0

### Patch Changes

- 6703b26: Retain and verify a Linux migration's Node executable beside the existing native package generation, binding both in the maintenance resume document under the root and installation locks. This adds no public migration or activation command; controller preservation remains unsupported until its complete custody integration is available.
- 8cddd39: Staged updates now remove abandoned staging folders and finished transactions while keeping all execution generations.
  Cleanup runs under the installation's update lock when an update starts, after it succeeds, and when the daemon starts. It skips another account's store and reports removal failures without failing the update.
- 7d0e4f8: Daemon login and setup now report invalid provider URLs as usage refusals without echoing or recording the rejected URL. Validation runs before account selection or native setup effects, and help consistently describes auth URLs and discovery hostnames.
- 85e8596: Keep a manually reinstalled CLI usable when another account's old generation store is unreadable.
  
  A plain start leaves inaccessible retired descriptors untouched and runs the installed version.
- Updated dependencies [1b5a7ed]
- Updated dependencies [6c77c15]
- Updated dependencies [8325513]
- Updated dependencies [e3777e8]
- Updated dependencies [0fa02a8]
- Updated dependencies [71c39a3]
- Updated dependencies [afd22be]
- Updated dependencies [18d2cda]
- Updated dependencies [6703b26]
- Updated dependencies [155234c]
- Updated dependencies [100ea17]
- Updated dependencies [9eb591d]
- Updated dependencies [ab8290f]
- Updated dependencies [8cddd39]
- Updated dependencies [7ecfa90]
- Updated dependencies [2896d81]
- Updated dependencies [5cd2046]
  - @cotal-ai/manager@0.165.0
  - @cotal-ai/core@0.165.0
  - @cotal-ai/auth@0.165.0
  - @cotal-ai/cli@0.165.0
  - @cotal-ai/workspace@0.165.0
  - @cotal-ai/connector-core@0.165.0
  - @cotal-ai/delivery@0.165.0
  - @cotal-ai/registry@0.165.0
  - @cotal-ai/runtime@0.165.0
  - @cotal-ai/seat@0.165.0

## 0.164.18

### Patch Changes

- 9b42da0: `cotal update --self` and the daemon's automatic update now work where the package manager's folders are group-writable, as the Homebrew Node's `lib` is and as npm under a umask of 0002 leaves the package, and where Node before 24.22 copied the new version with group-writable folders. 0.164.16 and 0.164.17 refused there with `unprotected execution entry`, and each automatic attempt left a 66 MB folder behind. Those two versions cannot update themselves on such a machine: run the installer again or `npm install -g cotal-ai@latest` once. Their automatic attempts now print that instruction and remove the leftover folders. Staging folders are removed after every update. Connector reconciliation no longer refuses its own staging folder under a umask of 0002 on a machine without `getfacl`. The daemon's automatic update now works after an earlier staged update: a 0.164.16 or 0.164.17 daemon that had updated itself once ended every later attempt with `staged update requires an installed npm or pnpm package` and kept showing `updating to <version>`; install the new version once by hand on such a machine, with the installer or `npm install -g cotal-ai@latest`. An updater that ends without recording an outcome is now counted as a failure and its last lines are shown in `cotal daemon status`. `cotal update --self` works again in a Linux session without `XDG_RUNTIME_DIR` when no daemon is running, and a refused staged update no longer leaves its copy of the new version behind. On a system-wide installation that root owns, an update by root, or only an attempt, left the generation store and the command private to root, so every other account got a permission error from `cotal`; the store is now as readable as the package beside it, its owner opens an older private one at the next start, and root repairs such a machine with `npm install -g cotal-ai@latest`.
- Updated dependencies [9b42da0]
  - @cotal-ai/cli@0.164.18
  - @cotal-ai/connector-core@0.164.18
  - @cotal-ai/auth@0.164.18
  - @cotal-ai/delivery@0.164.18
  - @cotal-ai/manager@0.164.18
  - @cotal-ai/registry@0.164.18
  - @cotal-ai/runtime@0.164.18
  - @cotal-ai/core@0.164.18
  - @cotal-ai/seat@0.164.18
  - @cotal-ai/workspace@0.164.18

## 0.164.17

### Patch Changes

- 997d973: Configured Windows desktop apps can download and apply verified updates while hidden in the system tray or when **Restart to update** is chosen. The Windows updater launches the guarded NSIS setup in update mode, reconciles its setup result into the post-relaunch session receipt, and restores the pre-update window state.
- ba5e806: Desktop service installation and setup now allow up to 30 seconds to read the account's application PATH and report when that read timed out. On Windows, timed-out PATH reads advise waiting a moment and choosing Try again, and non-timeout PATH read failures point to retrying or running `cotal daemon install` rather than checking a login shell.
- @cotal-ai/connector-core@0.164.17
  - @cotal-ai/auth@0.164.17
  - @cotal-ai/cli@0.164.17
  - @cotal-ai/delivery@0.164.17
  - @cotal-ai/manager@0.164.17
  - @cotal-ai/registry@0.164.17
  - @cotal-ai/runtime@0.164.17
  - @cotal-ai/core@0.164.17
  - @cotal-ai/seat@0.164.17
  - @cotal-ai/workspace@0.164.17

## 0.164.16

### Patch Changes

- 9c68b92: The desktop app now checks background service status every 60 seconds while its window is hidden instead of every second, and refreshes immediately when the window is shown. Tray icon click events also request an immediate refresh where the platform delivers them, while on Linux the system panel renders the tray menu from `dbusmenu` without emitting tray icon click events, so the hidden tray menu can reflect state up to 60 seconds old until the window is opened.
- e433bee: Reconcile installed extensions automatically after a manual `npm install -g` upgrade. When automatic updates are on, the background service's scheduled check finishes any pending extension reconciliation even when the CLI is already at the latest release, and the CLI launch gate brings operator-installed official extensions current alongside the built-in connectors or refuses with `cotal update --self` if it cannot.
- f305af8: Stage complete execution generations before switching the installed CLI during updates.
  
  The updater checks the retained target before publication, keeps the original execution graph intact for running commands, refuses staged generation retention inside bundled desktop runtimes, normalizes execution identity paths with native realpaths across platforms, retires superseded active descriptors when an in-place global install takes over, and reports retained-generation provenance under `cotal status --verbose` and `--json`. Retained execution journals restore the previous selection without reinstalling the live package, while interrupted records from earlier releases keep their existing recovery path.
- ae15dac: Start a stopped owned daemon service during manual `cotal update --self` across Linux, macOS, and Windows and require the daemon to answer at the target version before completing the update. When no daemon is running before a manual update, the updater checks that the recorded service belongs to this installation and is enabled before starting the systemd user service, LaunchAgent, or Windows scheduled task, leaving disabled or foreign-owned services stopped and waiting for readiness on enabled owned services instead of accepting a reconciliation child exit code alone.
- Updated dependencies [e433bee]
- Updated dependencies [f305af8]
- Updated dependencies [ae15dac]
  - @cotal-ai/cli@0.164.16
  - @cotal-ai/manager@0.164.16
  - @cotal-ai/workspace@0.164.16
  - @cotal-ai/auth@0.164.16
  - @cotal-ai/delivery@0.164.16
  - @cotal-ai/runtime@0.164.16
  - @cotal-ai/connector-core@0.164.16
  - @cotal-ai/registry@0.164.16
  - @cotal-ai/core@0.164.16
  - @cotal-ai/seat@0.164.16

## 0.164.15

### Patch Changes

- 1047b80: Windows setup no longer refuses an upgrade when an exiting, elevated, or another account's process on the computer has an empty WMI executable path. During setup preparation and interrupted-setup recovery, the census identifies every process matching an installed executable name through its own limited-query kernel handle, ignores processes that have already exited, records another account's unopenable processes in the setup result without blocking the upgrade, and keeps refusing when a live process runs from the installation folder or cannot be identified.
- @cotal-ai/connector-core@0.164.15
  - @cotal-ai/auth@0.164.15
  - @cotal-ai/cli@0.164.15
  - @cotal-ai/delivery@0.164.15
  - @cotal-ai/manager@0.164.15
  - @cotal-ai/registry@0.164.15
  - @cotal-ai/runtime@0.164.15
  - @cotal-ai/core@0.164.15
  - @cotal-ai/seat@0.164.15
  - @cotal-ai/workspace@0.164.15

## 0.164.14

### Patch Changes

- 7917eec: On macOS and Linux, the desktop app now leaves relative entries out of the login shell PATH when starting the background service or connecting a computer, instead of refusing the whole step. Left-out entries are named in the setup progress lines, the service receipt, the operation result, and any failure message, while `cotal daemon install` in a terminal continues to refuse relative PATH entries.
- 6cc4068: When the desktop app asks the background service on this computer to start and it does not answer within 15 seconds, the app now reports that the background service has not started, shows any startup refusal from that launch in Details, and offers Check status in the app instead of blaming the network or directing you to a terminal command. While that screen is shown, a stopped-service status check keeps it on screen and a ready answer clears it.
- 0d7b571: Configured macOS desktop builds can install verified app updates while hidden or after Restart to update is pressed. App operations hold replacement back, the shared automatic-update preference is checked again before replacement, and the app relaunches without adding a daemon restart path. The app reports success only after the target background service and ready inventories are observed. Builds without an updater key keep their existing installer and notification controls. Windows and Linux remain installer-only.
- 517000a: Keep Windows CLI installations current through a separate Task Scheduler update helper.
  
  The helper holds a no-breakaway native job until its accounting and full process list confirm it is empty. It then restarts the verified daemon service under one activation deadline and records activation separately from the installed release. Interrupted helpers pause automatic installation in the same boot and show a restart or manual-update remedy. A successful manual update or a later verified boot clears that pause. Desktop runtimes still use their signed installer.
- Updated dependencies [517000a]
  - @cotal-ai/workspace@0.164.14
  - @cotal-ai/cli@0.164.14
  - @cotal-ai/auth@0.164.14
  - @cotal-ai/delivery@0.164.14
  - @cotal-ai/manager@0.164.14
  - @cotal-ai/runtime@0.164.14
  - @cotal-ai/connector-core@0.164.14
  - @cotal-ai/registry@0.164.14
  - @cotal-ai/core@0.164.14
  - @cotal-ai/seat@0.164.14

## 0.164.13

### Patch Changes

- 75cdde2: Keep daemon-hosted Manager status checks within the CLI connect rate limit during updates.
  
  The daemon now retains one instance-pinned control session per live hosted Manager, coalesces concurrent status refreshes for the same space, and backs off for five seconds after a failed control exchange. If a status probe is still rate-limited, the daemon preserves any earlier observation of that child instead of resetting an answering Manager to starting.
- a4c9747: Windows desktop setup preserves the background service across newer-version upgrades and refuses to interrupt hosted agents.
  
  Setup holds hosted launch admission before gracefully stopping the verified service, disables its scheduled task while replacing files, and restores its previous running or stopped state. Interrupted setup blocks service startup until the installer completes recovery. Silent refusals and unconfirmed startup write a persistent result for callers.
- Updated dependencies [e2c838e]
  - @cotal-ai/workspace@0.164.13
  - @cotal-ai/manager@0.164.13
  - @cotal-ai/auth@0.164.13
  - @cotal-ai/cli@0.164.13
  - @cotal-ai/delivery@0.164.13
  - @cotal-ai/runtime@0.164.13
  - @cotal-ai/connector-core@0.164.13
  - @cotal-ai/registry@0.164.13
  - @cotal-ai/core@0.164.13
  - @cotal-ai/seat@0.164.13

## 0.164.12

### Patch Changes

- 959b278: Fix the Windows desktop app's first screen. In 0.164.10 and 0.164.11 the bundled CLI did nothing when Node was given its script through an extended-length (`\\?\`) path, which is how the app starts it, so every request from the app ended in "This operation could not finish". Installing the 0.164.12 app repairs it; the `cotal` command installed with npm was not affected.
- Updated dependencies [9ac390d]
- Updated dependencies [4bc2211]
- Updated dependencies [152dceb]
- Updated dependencies [201785c]
  - @cotal-ai/delivery@0.164.12
  - @cotal-ai/workspace@0.164.12
  - @cotal-ai/connector-core@0.164.12
  - @cotal-ai/cli@0.164.12
  - @cotal-ai/manager@0.164.12
  - @cotal-ai/auth@0.164.12
  - @cotal-ai/runtime@0.164.12
  - @cotal-ai/registry@0.164.12
  - @cotal-ai/core@0.164.12
  - @cotal-ai/seat@0.164.12

## 0.164.11

### Patch Changes

- 5fce3ef: Fix the closing step of `cotal update --self` on a machine with the service installed. Since 0.164.10 that step compared the restarted daemon with the release that started the update instead of the release now installed. On Windows the update ended with exit 3 and "Outcome unconfirmed" although the new release was installed and reconciled. The closing step compares the daemon with the installed release again, as it did up to 0.164.9. Scheduled updates were not affected.
- Updated dependencies [5fce3ef]
  - @cotal-ai/cli@0.164.11
  - @cotal-ai/connector-core@0.164.11
  - @cotal-ai/auth@0.164.11
  - @cotal-ai/delivery@0.164.11
  - @cotal-ai/manager@0.164.11
  - @cotal-ai/registry@0.164.11
  - @cotal-ai/runtime@0.164.11
  - @cotal-ai/core@0.164.11
  - @cotal-ai/seat@0.164.11
  - @cotal-ai/workspace@0.164.11

## 0.164.10

### Patch Changes

- 4359750: The desktop app's Details no longer tells you to install the background service when it is already installed and stopped. It now says the service is stopped and that Start service starts it. A computer with no installed service keeps the install sentence.
- 44ce7f5: Add verified execution generations to the CLI entry without changing the update transaction.
  
  The built-ins-only bootstrap accepts an artifact-bound descriptor, validates the retained package inventory and runs the selected generation. Fresh installations run their installed tree without copying it or writing startup state. Invalid matching descriptors refuse with reinstall guidance.
- 1ad9989: Keep the installed Windows background service running after a manual update.
  
  The replacement updater starts only its verified enabled scheduled task after the old daemon exits, and checks target readiness under the existing deadline. Windows updater ownership uses retained process creation identity, including guarded compatibility with published records that lack a start token.
- Updated dependencies [44ce7f5]
- Updated dependencies [2a4d8fa]
- Updated dependencies [1ad9989]
  - @cotal-ai/cli@0.164.10
  - @cotal-ai/core@0.164.10
  - @cotal-ai/workspace@0.164.10
  - @cotal-ai/connector-core@0.164.10
  - @cotal-ai/auth@0.164.10
  - @cotal-ai/delivery@0.164.10
  - @cotal-ai/manager@0.164.10
  - @cotal-ai/registry@0.164.10
  - @cotal-ai/runtime@0.164.10
  - @cotal-ai/seat@0.164.10

## 0.164.9

### Patch Changes

- 322ce33: The desktop app shares the command line's automatic-update preference and can verify signed update downloads when its build has an updater key. Builds without a key keep their release summary, notification preference and platform installer path. Configured builds check the manifest again when Check now is pressed, while automatic checks stay daily. Release preparation stays in Settings without a main-view error. This change does not install downloaded updates or add automatic rollback.
- 35db3ae: Keep the machine service responsive during manual updates.
  
  Daemon startup checks the updater's full closure identity before taking restoration ownership, so it can answer readiness without waiting on the updater's installation lock. If that updater ends without finishing, the running daemon performs the existing guarded recovery or reports why recovery remains paused. A paused installation whose rollback completed can reconcile through the newly installed CLI after acquiring fresh hosted-Manager admission, without reinstalling the older defective updater.
- 483e348: Windows daemon uninstall and restart wait for the daemon they stopped to finish shutting down.
  
  A probe that reaches the same kernel process lifetime after its record becomes empty remains pending without sending a request. Other ownership refusals stay unchanged, and completion still requires endpoint absence and process exit.
- Updated dependencies [cf93466]
- Updated dependencies [3664f96]
- Updated dependencies [35db3ae]
- Updated dependencies [082d0e6]
- Updated dependencies [0bf357b]
- Updated dependencies [a926514]
  - @cotal-ai/auth@0.164.9
  - @cotal-ai/core@0.164.9
  - @cotal-ai/delivery@0.164.9
  - @cotal-ai/cli@0.164.9
  - @cotal-ai/workspace@0.164.9
  - @cotal-ai/connector-core@0.164.9
  - @cotal-ai/manager@0.164.9
  - @cotal-ai/registry@0.164.9
  - @cotal-ai/runtime@0.164.9
  - @cotal-ai/seat@0.164.9

## 0.164.8

### Patch Changes

- c2db3ac: Updates can continue after an interrupted update leaves an unusable snapshot record.
  
  Keep abandoned records in a timestamped folder without touching their snapshots. Fence live or unreadable owners, wait one hour for records without a valid owner, and report the same recovery guidance in status, notices and unattended updates.
- Updated dependencies [8d27412]
- Updated dependencies [57aaed2]
- Updated dependencies [c2db3ac]
  - @cotal-ai/cli@0.164.8
  - @cotal-ai/workspace@0.164.8
  - @cotal-ai/auth@0.164.8
  - @cotal-ai/delivery@0.164.8
  - @cotal-ai/manager@0.164.8
  - @cotal-ai/runtime@0.164.8
  - @cotal-ai/connector-core@0.164.8
  - @cotal-ai/registry@0.164.8
  - @cotal-ai/core@0.164.8
  - @cotal-ai/seat@0.164.8

## 0.164.7

### Patch Changes

- 38947c4: Windows daemon ownership checks load fewer modules before reading the scheduled task.
  
  The observer uses the installer's shared receipt, source, action and principal checks through a small read-only entry. Native command and observation budgets stay unchanged, and each observation reads fresh ownership facts.
- Updated dependencies [38947c4]
- Updated dependencies [1c18181]
- Updated dependencies [84f1298]
- Updated dependencies [ddf8ced]
- Updated dependencies [d826322]
  - @cotal-ai/workspace@0.164.7
  - @cotal-ai/core@0.164.7
  - @cotal-ai/auth@0.164.7
  - @cotal-ai/manager@0.164.7
  - @cotal-ai/cli@0.164.7
  - @cotal-ai/delivery@0.164.7
  - @cotal-ai/runtime@0.164.7
  - @cotal-ai/connector-core@0.164.7
  - @cotal-ai/registry@0.164.7
  - @cotal-ai/seat@0.164.7

## 0.164.6

### Patch Changes

- 9905ad2: Sign in through an issuer-authorized product discovery name.
  
  `cotal login <name>` and daemon sign-in or setup with `--idp <name>` resolve the provider's HTTPS root document and require the issuer's own root to endorse the name with `discoveryNames`. The roots must agree on issuer and audience. The typed root may use its own HTTPS auth origin or the issuer root's complete IdP URL, and other third-origin URLs are refused before approval. Login proofs retain the typed root's pins. Saved accounts and catalog origin checks keep using the resolved IdP URL. Cloud defaults and explicit account migration keep their current behavior.
- 50d24a9: Updates wait for a newly announced release that npm does not serve yet instead of reporting a failed installation.
  
  When npm returns ETARGET for the selected latest cotal-ai version, the updater leaves installed packages unchanged and reports that the release is still arriving. Manual updates exit successfully with a deferred message. Automatic updates retry on the next scheduled attempt without consuming the version's failure budget. Other npm resolution errors retain their existing failure handling.
- b4f3020: Installer reruns now reconcile installed extensions after updating the CLI. If reconciliation fails, the installer exits with an error and prints the command to finish the update.
- e09456f: The macOS background service now installs updates automatically when automatic updates are on. It hands the existing guarded updater to a separate one-shot launchd job so restarting the service does not stop installation or extension reconciliation. Failed handoffs report their reason and the manual update command. A Mac on a version before this one needs one `cotal update --self`, and updates itself from then on.
- Updated dependencies [9905ad2]
- Updated dependencies [50d24a9]
- Updated dependencies [e09456f]
- Updated dependencies [b86b5c5]
  - @cotal-ai/workspace@0.164.6
  - @cotal-ai/auth@0.164.6
  - @cotal-ai/cli@0.164.6
  - @cotal-ai/core@0.164.6
  - @cotal-ai/delivery@0.164.6
  - @cotal-ai/manager@0.164.6
  - @cotal-ai/runtime@0.164.6
  - @cotal-ai/connector-core@0.164.6
  - @cotal-ai/registry@0.164.6
  - @cotal-ai/seat@0.164.6

## 0.164.5

### Patch Changes

- Updated dependencies [fab6162]
- Updated dependencies [3ed7f12]
- Updated dependencies [250cff2]
- Updated dependencies [14e9268]
  - @cotal-ai/connector-core@0.164.5
  - @cotal-ai/auth@0.164.5
  - @cotal-ai/runtime@0.164.5
  - @cotal-ai/manager@0.164.5
  - @cotal-ai/cli@0.164.5
  - @cotal-ai/delivery@0.164.5
  - @cotal-ai/registry@0.164.5
  - @cotal-ai/core@0.164.5
  - @cotal-ai/seat@0.164.5
  - @cotal-ai/workspace@0.164.5

## 0.164.4

### Patch Changes

- d779cec: Move fresh Cloud sign-ins to cotal.cloud and support deliberate migration of existing account registrations with fresh approval.
  
  The old issuer must endorse the new native origin. Migration checks the same issuer, subject, audience and catalog spaces before replacing registrations. Existing service sessions and native authority records retain their saved endpoints, and upgrading alone leaves legacy registrations unchanged.
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [7b4f4b4]
- Updated dependencies [d779cec]
- Updated dependencies [1013fed]
  - @cotal-ai/core@0.164.4
  - @cotal-ai/cli@0.164.4
  - @cotal-ai/connector-core@0.164.4
  - @cotal-ai/workspace@0.164.4
  - @cotal-ai/auth@0.164.4
  - @cotal-ai/delivery@0.164.4
  - @cotal-ai/manager@0.164.4
  - @cotal-ai/registry@0.164.4
  - @cotal-ai/runtime@0.164.4
  - @cotal-ai/seat@0.164.4

## 0.164.3

### Patch Changes

- 688601b: The desktop app no longer shows a blank where a label is missing or only whitespace: a space shows its id, a space kind shows Space, the settings account line shows the account subject, and a running agent with no name shows (unnamed).
- 1a73aea: The desktop app recovers when its background service restarts or stops. An error that a background status check raised clears on the next check that succeeds, and a stopped service offers Start service, which starts it and returns to the view the person was on.
- Updated dependencies [31efd24]
- Updated dependencies [688601b]
- Updated dependencies [f775e30]
  - @cotal-ai/manager@0.164.3
  - @cotal-ai/connector-core@0.164.3
  - @cotal-ai/cli@0.164.3
  - @cotal-ai/auth@0.164.3
  - @cotal-ai/delivery@0.164.3
  - @cotal-ai/registry@0.164.3
  - @cotal-ai/runtime@0.164.3
  - @cotal-ai/core@0.164.3
  - @cotal-ai/seat@0.164.3
  - @cotal-ai/workspace@0.164.3

## 0.164.2

### Patch Changes

- Updated dependencies [ad89bcd]
  - @cotal-ai/cli@0.164.2
  - @cotal-ai/workspace@0.164.2
  - @cotal-ai/auth@0.164.2
  - @cotal-ai/delivery@0.164.2
  - @cotal-ai/manager@0.164.2
  - @cotal-ai/runtime@0.164.2
  - @cotal-ai/connector-core@0.164.2
  - @cotal-ai/registry@0.164.2
  - @cotal-ai/core@0.164.2
  - @cotal-ai/seat@0.164.2

## 0.164.1

### Patch Changes

- e13f910: Finish manual updates after stopping agents with explicit consent, and show when installation reconciliation is pending.
  
  Terminal updates list affected agents and ask once before stopping them. Scripts can use `cotal update --self --stop-agents`. Automatic updates continue to defer without stopping agents.
- Updated dependencies [30c1f57]
- Updated dependencies [45a4655]
- Updated dependencies [85da7da]
- Updated dependencies [653ca96]
- Updated dependencies [e13f910]
  - @cotal-ai/cli@0.164.1
  - @cotal-ai/connector-core@0.164.1
  - @cotal-ai/core@0.164.1
  - @cotal-ai/delivery@0.164.1
  - @cotal-ai/manager@0.164.1
  - @cotal-ai/workspace@0.164.1
  - @cotal-ai/auth@0.164.1
  - @cotal-ai/registry@0.164.1
  - @cotal-ai/runtime@0.164.1
  - @cotal-ai/seat@0.164.1

## 0.164.0

### Patch Changes

- bc02107: A desktop space that was refused, ended, disconnected, or otherwise failed names that state. It no longer says Starting, and the window and tray say Needs attention for it and for a space with a saved refusal. A space that was just turned on still says Starting.
- Updated dependencies [471b464]
- Updated dependencies [f1376f1]
- Updated dependencies [f01f90a]
- Updated dependencies [7d62677]
- Updated dependencies [471b464]
- Updated dependencies [b16460a]
- Updated dependencies [91c9136]
  - @cotal-ai/core@0.164.0
  - @cotal-ai/workspace@0.164.0
  - @cotal-ai/connector-core@0.164.0
  - @cotal-ai/auth@0.164.0
  - @cotal-ai/cli@0.164.0
  - @cotal-ai/manager@0.164.0
  - @cotal-ai/delivery@0.164.0
  - @cotal-ai/registry@0.164.0
  - @cotal-ai/runtime@0.164.0
  - @cotal-ai/seat@0.164.0

## 0.163.5

### Patch Changes

- Updated dependencies [a1cef07]
- Updated dependencies [5dcfb75]
- Updated dependencies [9f933ce]
- Updated dependencies [d8607d7]
- Updated dependencies [0aa6f6a]
- Updated dependencies [23e3171]
- Updated dependencies [aa9d3c8]
  - @cotal-ai/core@0.163.5
  - @cotal-ai/connector-core@0.163.5
  - @cotal-ai/cli@0.163.5
  - @cotal-ai/manager@0.163.5
  - @cotal-ai/delivery@0.163.5
  - @cotal-ai/workspace@0.163.5
  - @cotal-ai/auth@0.163.5
  - @cotal-ai/registry@0.163.5
  - @cotal-ai/runtime@0.163.5
  - @cotal-ai/seat@0.163.5

## 0.163.4

### Patch Changes

- 4f982d6: A sign-out whose discovered-space cleanup fails after the cached login was removed reports the login as cleared again. It had started to report that local cleanup was not confirmed. The daemon also declares the skipped Manager services list that its sign-out result already carries.
- 035b4de: Desktop onboarding links work in WebViews that do not parse custom URL schemes as hierarchical URLs. Validate the route before parsing its public coordinates with a standard HTTPS URL parser, retaining strict refusals and explicit sign-in and connection consent.
- 742e5b9: Windows background task checks import their PowerShell utility commands explicitly. Task lookup imports Microsoft.PowerShell.Utility alongside ScheduledTasks before using New-Object or ConvertTo-Json, retaining the existing ownership checks and 30-second native tool budget.
- Updated dependencies [9222e04]
- Updated dependencies [6ee44bb]
- Updated dependencies [4f982d6]
- Updated dependencies [4548c30]
- Updated dependencies [08befed]
- Updated dependencies [d127034]
- Updated dependencies [6903567]
- Updated dependencies [7ca7580]
- Updated dependencies [a8775ea]
- Updated dependencies [d9a44bd]
  - @cotal-ai/core@0.163.4
  - @cotal-ai/connector-core@0.163.4
  - @cotal-ai/cli@0.163.4
  - @cotal-ai/auth@0.163.4
  - @cotal-ai/workspace@0.163.4
  - @cotal-ai/manager@0.163.4
  - @cotal-ai/delivery@0.163.4
  - @cotal-ai/registry@0.163.4
  - @cotal-ai/runtime@0.163.4
  - @cotal-ai/seat@0.163.4

## 0.163.3

### Patch Changes

- 0d10441: The issued-profile census models the anycast records bucket and treats a publish of one key as not covering that stream. The smoke runs in the CI suite.
- b486b50: Manual self-updates fence empty hosted Managers before replacing packages. The updater acquires the daemon's caller-owned preparation claim, refuses seats admitted after its custody report, and holds admission through reconciliation and the installed-generation handoff.
- cc11f40: A serving endpoint can keep command dispatch across a planned credential swap. With overlapOnConnectionRenewal, the endpoint subscribes on a second connection and flushes it before reconnecting the resident connection. The daemon's machine-status serve uses this. Endpoints that do not set the option still reconnect in place.
- Updated dependencies [ec3de95]
- Updated dependencies [b41c7e0]
- Updated dependencies [0d10441]
- Updated dependencies [68a9227]
- Updated dependencies [7c950c1]
- Updated dependencies [cc11f40]
- Updated dependencies [4cef4bb]
  - @cotal-ai/cli@0.163.3
  - @cotal-ai/auth@0.163.3
  - @cotal-ai/core@0.163.3
  - @cotal-ai/connector-core@0.163.3
  - @cotal-ai/manager@0.163.3
  - @cotal-ai/runtime@0.163.3
  - @cotal-ai/delivery@0.163.3
  - @cotal-ai/registry@0.163.3
  - @cotal-ai/workspace@0.163.3
  - @cotal-ai/seat@0.163.3

## 0.163.2

### Patch Changes

- 4e65a2a: Fresh CLI guidance points to Cotal Cloud sign-in when no space is known.
  Correct sign-in help and empty-space guidance, avoid connector installation during login, and point status at the shipped default launch without warnings about nonexistent folder personas. Keep multiline seed refusals readable while preserving permission checks and local broker alternatives.
- 4f19d7c: Keep concrete recovery commands when a manually registered space cannot connect this computer. Manual service requests use their registration flow without requiring account-catalog intent, preserving the selected daemon and space in JSON and plain refusals.
- 869bc76: Keep Manager restart preparation held until every preparing caller releases it. Local requests are attributed to their authenticated process identity, so another updater cannot release a caller's admission fence.
- 5d54679: Updates refuse unreadable seed journals and invalid installed daemon receipts before replacing packages or reconciling connectors.
- Updated dependencies [7c965d7]
- Updated dependencies [4e65a2a]
- Updated dependencies [5712551]
- Updated dependencies [5d54679]
- Updated dependencies [7c965d7]
- Updated dependencies [7c11c40]
- Updated dependencies [0c372d5]
- Updated dependencies [5d54679]
  - @cotal-ai/auth@0.163.2
  - @cotal-ai/cli@0.163.2
  - @cotal-ai/workspace@0.163.2
  - @cotal-ai/core@0.163.2
  - @cotal-ai/connector-core@0.163.2
  - @cotal-ai/manager@0.163.2
  - @cotal-ai/delivery@0.163.2
  - @cotal-ai/runtime@0.163.2
  - @cotal-ai/registry@0.163.2
  - @cotal-ai/seat@0.163.2

## 0.163.1

### Patch Changes

- ed58f6f: The daemon update smoke suite covers fresh Cloud setup before exercising updates.
  Separate supported bare setup from invalid usage and verify service refusal writes no connector or daemon state.
- 7d4973c: Linux self-updates check every local Manager sharing the installation before replacing packages.
  
  Continuity reads use each local instance identity and no longer follow only the selected space or ask the authority to choose a Manager on another computer. When no newer version exists and the installed package closure is current, Linux self-updates report custody without repairing connector integrations or restarting the daemon. Plain `cotal update` still repairs integrations. macOS and Windows keep their existing behavior.
- Updated dependencies [18905f9]
- Updated dependencies [3b0377e]
- Updated dependencies [7d4973c]
  - @cotal-ai/cli@0.163.1
  - @cotal-ai/connector-core@0.163.1
  - @cotal-ai/auth@0.163.1
  - @cotal-ai/delivery@0.163.1
  - @cotal-ai/manager@0.163.1
  - @cotal-ai/registry@0.163.1
  - @cotal-ai/runtime@0.163.1
  - @cotal-ai/core@0.163.1
  - @cotal-ai/seat@0.163.1
  - @cotal-ai/workspace@0.163.1

## 0.163.0

### Patch Changes

- ef6651a: Signing in as a different account at the same provider now deletes the previous account's discovered-space credential files along with their registrations.
  This applies to `cotal login` and to the default daemon's `cotal daemon login` and `setup`. Only the sentinel file each discovered registration kept in its catalog folder is deleted, and never one reached through a symbolic link below the account's catalog folder; manual registrations and their files stay. A file that cannot be deleted is named and the run exits 4 (`OPERATION_PARTIAL`) after signing in; `daemon login` JSON lists such files in `credentialsKept`, and the desktop app keeps the new sign-in while showing the same files and cleanup. A separate `--daemon-home` still never changes the shared registry or its credentials.
- fcdcfdd: Reject invalid daemon sign-in provider URLs with a typed usage refusal before selecting a provider.
  
  Keep fresh daemon setup and login checks aligned with the Cotal Cloud default, while preserving explicit providers and refusing before service changes when the user service manager is unavailable.
- 56ab4ea: Keep daemon command discovery from loading the Manager implementation before an operation needs it. Load the vitals sampler and registration cleanup helper at their existing asynchronous operation boundaries.
- f8801fc: Sign in to Cotal Cloud from the terminal without knowing its provider URL.
  
  Default fresh sign-in to Cotal Cloud, add the same --cloud shorthand to account and daemon sign-in, select a personal or sole space after approval, and open approval in a browser when a desktop terminal supports it. Keep custom providers and printed approval instructions available.
- Updated dependencies [ef6651a]
- Updated dependencies [2040519]
- Updated dependencies [85a09e4]
- Updated dependencies [4c53a5c]
- Updated dependencies [f8801fc]
- Updated dependencies [94985e3]
- Updated dependencies [d1b321c]
- Updated dependencies [4d2d755]
- Updated dependencies [9da8da8]
  - @cotal-ai/auth@0.163.0
  - @cotal-ai/workspace@0.163.0
  - @cotal-ai/cli@0.163.0
  - @cotal-ai/manager@0.163.0
  - @cotal-ai/connector-core@0.163.0
  - @cotal-ai/delivery@0.163.0
  - @cotal-ai/runtime@0.163.0
  - @cotal-ai/registry@0.163.0
  - @cotal-ai/core@0.163.0
  - @cotal-ai/seat@0.163.0

## 0.162.0

### Patch Changes

- Updated dependencies [28ac475]
- Updated dependencies [1207cf2]
- Updated dependencies [21f573f]
- Updated dependencies [03b2e19]
- Updated dependencies [967dfb7]
- Updated dependencies [74e192c]
- Updated dependencies [55a5cc8]
  - @cotal-ai/runtime@0.162.0
  - @cotal-ai/auth@0.162.0
  - @cotal-ai/manager@0.162.0
  - @cotal-ai/core@0.162.0
  - @cotal-ai/connector-core@0.162.0
  - @cotal-ai/workspace@0.162.0
  - @cotal-ai/cli@0.162.0
  - @cotal-ai/delivery@0.162.0
  - @cotal-ai/registry@0.162.0
  - @cotal-ai/seat@0.162.0

## 0.161.1

### Patch Changes

- 5879d1c: Explain when a saved automatic-update preference has no active daemon schedule.
  Enabling or reading the Linux preference now checks the daemon and names the service installation and status commands when needed, without installing or starting anything.
- 522c4b7: Approved machine services reconnect after a daemon restart without a human sign-in while their stored service renewal proof remains valid.
  Recover the original registration witness from that proof, retain the pinned account and request identities, and let the stock service authority validate renewal before serving.
- c732226: Keep hosted Manager registration cleanup recoverable after a local space is removed. Save the original authority and instance identity without copying credentials, retain pending and unknown outcomes across restarts and uninstall, and never automatically repeat an unconfirmed removal.
- Updated dependencies [5879d1c]
- Updated dependencies [fa2aece]
- Updated dependencies [c732226]
  - @cotal-ai/cli@0.161.1
  - @cotal-ai/core@0.161.1
  - @cotal-ai/auth@0.161.1
  - @cotal-ai/connector-core@0.161.1
  - @cotal-ai/delivery@0.161.1
  - @cotal-ai/manager@0.161.1
  - @cotal-ai/registry@0.161.1
  - @cotal-ai/runtime@0.161.1
  - @cotal-ai/workspace@0.161.1
  - @cotal-ai/seat@0.161.1

## 0.161.0

### Minor Changes

- b003fb5: Disconnecting or uninstalling the daemon now removes its local service credentials and identity records.
  
  Disconnect removes the selected connection's resume intent, private service store, registration request and identity after closing the responder and renewal source. Uninstall removes those records for every space under lifetime exclusion. Removal failures exit non-zero and keep the installation receipt for retry. These commands do not revoke remote authority, and their output names dashboard removal for that action.
  
  Sign-out output now explains that an already connected daemon continues on its own service proof and names local disconnect and dashboard removal as the ways to end it. Reconnecting after explicit disconnect requires a new registration and approval.

### Patch Changes

- a8373df: Computers report CPU, memory, home-volume storage and uptime through the daemon's account heartbeat and local status.
- Updated dependencies [b003fb5]
- Updated dependencies [c24b2e8]
- Updated dependencies [29810d2]
- Updated dependencies [a8373df]
  - @cotal-ai/auth@0.161.0
  - @cotal-ai/cli@0.161.0
  - @cotal-ai/manager@0.161.0
  - @cotal-ai/connector-core@0.161.0
  - @cotal-ai/delivery@0.161.0
  - @cotal-ai/registry@0.161.0
  - @cotal-ai/runtime@0.161.0
  - @cotal-ai/core@0.161.0
  - @cotal-ai/seat@0.161.0
  - @cotal-ai/workspace@0.161.0

## 0.160.8

### Patch Changes

- 771a25d: Manage update preferences and see available desktop releases in Cotal Settings.
  
  The daemon exposes closed preference and cached-check requests shared with the update CLI. The desktop announces newer versions and opens a matching published installer without replacing itself.
- 4cda366: Daemon sign-in now names the replaced account in human and plain output when you switch accounts at the same provider. First sign-ins, same-account repeats and JSON output are unchanged.
- 68a9ac5: Add confirmed sign-out and disconnect controls to desktop Settings.
  
  Sign-out shares the CLI's provider-session revocation and local sign-in cleanup while leaving existing computer connections running. Disconnect uses the existing per-space operations and reports incomplete outcomes without claiming credential erasure or remote revocation.
- ea02ceb: Shrink the Cotal desktop app bundle by over 80 MB across macOS, Linux and Windows. Desktop runtime staging now prunes build-only source maps, TypeScript declarations, Windows PDB symbols, package test trees, duplicate non-runtime package outputs and the local `nats-server` binary before sealing `desktop-runtime.json`, strips debug and local symbols from the bundled Node and Tauri binaries, verifies every `@cotal-ai/*` package import, CLI command `--help`, `daemon status` and native `.node` addon in `check-runtime.mjs`, and enforces installed and installer size budgets in the desktop build workflow.
- a0b9202: Keep desktop navigation reachable when many spaces use this computer.
  
  Long space lists scroll inside a keyboard-accessible region while the header and connection controls stay visible.
- bb849c8: Keep desktop Settings name editing and installer feedback beside their controls.
  
  Settings shows catalog space names when available, and approval guidance consistently calls the device a computer.
- c4c4d34: Show the agents running on this computer in daemon status and the desktop app. Read bounded public seat facts from each hosted Manager over its parent channel and report spaces whose inventory could not be read.
- c7c509c: Browse directories on your computer when choosing where to launch an agent.
  The Manager serves a bounded directory-only listing through the same authorized control path as working-directory validation, without opening another host service.
- Updated dependencies [68a9ac5]
- Updated dependencies [a331933]
- Updated dependencies [3d20eda]
- Updated dependencies [c4c4d34]
- Updated dependencies [c7c509c]
  - @cotal-ai/auth@0.160.8
  - @cotal-ai/cli@0.160.8
  - @cotal-ai/connector-core@0.160.8
  - @cotal-ai/manager@0.160.8
  - @cotal-ai/core@0.160.8
  - @cotal-ai/delivery@0.160.8
  - @cotal-ai/registry@0.160.8
  - @cotal-ai/runtime@0.160.8
  - @cotal-ai/workspace@0.160.8
  - @cotal-ai/seat@0.160.8

## 0.160.7

### Patch Changes

- 7551eb9: The daemon's account computer registration now lists the Managers the computer hosts, so the account host can show a Manager under the name you gave the computer.
- 8e68a95: `cotal daemon status` no longer keeps saying "account computer request failed" after the account host answers again with nothing changed.
- c0f7b08: Keep authenticated automatic updater processes outside the Linux daemon service during replacement.
  
  The reconcile child moves itself and its waiting parent into a systemd user scope before reconciliation. This requires cgroup v2, systemctl, busctl, and user-manager permission to adopt existing PIDs. Migration denial fails visibly after package replacement, leaving existing parent retry and restoration behavior unchanged. Restart and startup verification behavior are unchanged.
  
  The custody inspector accepts group-writable owned paths when bounded local account records prove the caller's primary group has no other member or account. Unknown account sources fail closed. This inspector does not examine extended ACLs.
- Updated dependencies [7551eb9]
- Updated dependencies [c0f7b08]
  - @cotal-ai/auth@0.160.7
  - @cotal-ai/cli@0.160.7
  - @cotal-ai/workspace@0.160.7
  - @cotal-ai/connector-core@0.160.7
  - @cotal-ai/manager@0.160.7
  - @cotal-ai/delivery@0.160.7
  - @cotal-ai/runtime@0.160.7
  - @cotal-ai/registry@0.160.7
  - @cotal-ai/core@0.160.7
  - @cotal-ai/seat@0.160.7

## 0.160.6

### Patch Changes

- 0d40691: A space turned on for an account computer now reads as connected as soon as its hosted Manager answers. On spaces that also host service endpoints, the daemon and the app used to show `approval-required` and "This computer is starting" until the space owner approved the machine status service, although agent applications could already be launched. That approval is now reported apart, as `machineService` in `cotal daemon status --json` and one clause in the text view, and it is no longer a refusal.
- @cotal-ai/connector-core@0.160.6
  - @cotal-ai/auth@0.160.6
  - @cotal-ai/cli@0.160.6
  - @cotal-ai/delivery@0.160.6
  - @cotal-ai/manager@0.160.6
  - @cotal-ai/registry@0.160.6
  - @cotal-ai/runtime@0.160.6
  - @cotal-ai/core@0.160.6
  - @cotal-ai/seat@0.160.6
  - @cotal-ai/workspace@0.160.6

## 0.160.5

### Patch Changes

- 2a5fdcc: The macOS desktop app starts its bundled runtime again. Installers built from 0.159.1 to 0.160.4 were signed without the entitlements Node needs under the hardened runtime, so on macOS 26 every action in the app ended in "This operation could not finish". Install the app from this release to replace an affected copy.
- @cotal-ai/connector-core@0.160.5
  - @cotal-ai/auth@0.160.5
  - @cotal-ai/cli@0.160.5
  - @cotal-ai/delivery@0.160.5
  - @cotal-ai/manager@0.160.5
  - @cotal-ai/registry@0.160.5
  - @cotal-ai/runtime@0.160.5
  - @cotal-ai/core@0.160.5
  - @cotal-ai/seat@0.160.5
  - @cotal-ai/workspace@0.160.5

## 0.160.4

### Patch Changes

- 3e77cc9: Fix the unattended update on Linux, which could leave the daemon restarting in a loop.
  
  The daemon restarted into the new version while its own update was still running. The service restart stopped the update midway, and the daemon then refused to start. The update now finishes and exits before the daemon restarts, the daemon never restarts for a new version while its own update runs, and a daemon that finds a paused update starts and names `cotal update --self` in its status.
  
  If a computer is already affected: stop the daemon service, check that no `cotal update` is running, remove `.cotal-update-child` from npm's global `node_modules` directory, and run `cotal update --self`.
- Updated dependencies [3e77cc9]
  - @cotal-ai/cli@0.160.4
  - @cotal-ai/connector-core@0.160.4
  - @cotal-ai/auth@0.160.4
  - @cotal-ai/delivery@0.160.4
  - @cotal-ai/manager@0.160.4
  - @cotal-ai/registry@0.160.4
  - @cotal-ai/runtime@0.160.4
  - @cotal-ai/core@0.160.4
  - @cotal-ai/seat@0.160.4
  - @cotal-ai/workspace@0.160.4

## 0.160.3

### Patch Changes

- 94313d0: Keep recovery commands copyable in narrow terminals and command help examples concise.
  
  Mark embedded commands as code spans in daemon diagnostics, update notices, and operator guidance so the terminal renderer keeps each command together.
- 89f3296: The unreadable computer name warning now writes its repair command as a command, so the terminal keeps it on one line.
- 30bca7e: Refuse daemon setup with --no-manager on account-managed computers before changing any space.
  The refusal directs operators to the account dashboard without registering a machine service or starting an agent host. Per-space hosts retain service-only registration and approval waiting, without agent-host startup progress.
- Updated dependencies [0cbf6e4]
- Updated dependencies [94313d0]
  - @cotal-ai/core@0.160.3
  - @cotal-ai/workspace@0.160.3
  - @cotal-ai/cli@0.160.3
  - @cotal-ai/manager@0.160.3
  - @cotal-ai/auth@0.160.3
  - @cotal-ai/delivery@0.160.3
  - @cotal-ai/runtime@0.160.3
  - @cotal-ai/connector-core@0.160.3
  - @cotal-ai/registry@0.160.3
  - @cotal-ai/seat@0.160.3

## 0.160.2

### Patch Changes

- a526258: You can name this computer before connecting and change its saved name later from Settings or the command line.
- 98469c6: Disconnect per-space services promptly while their registration or connection is waiting on a network response.
  
  Cancel network work before joining the reconciliation queue and avoid another account-host poll when that host has already reported per-space operation.
- b748f06: Keep the daemon available when its saved computer name is unreadable. Status reports the repair command, and setting a name replaces the damaged record.
- 65cc576: Preserve a hosted Manager's last observation timestamp when it stops. Entering retirement no longer replaces that timestamp, while bounded seat retirement waits remain unchanged.
- Updated dependencies [4c9c2a1]
- Updated dependencies [eebfd4f]
- Updated dependencies [7acdf93]
  - @cotal-ai/connector-core@0.160.2
  - @cotal-ai/cli@0.160.2
  - @cotal-ai/manager@0.160.2
  - @cotal-ai/auth@0.160.2
  - @cotal-ai/delivery@0.160.2
  - @cotal-ai/registry@0.160.2
  - @cotal-ai/runtime@0.160.2
  - @cotal-ai/core@0.160.2
  - @cotal-ai/seat@0.160.2
  - @cotal-ai/workspace@0.160.2

## 0.160.1

### Patch Changes

- 8c95a0d: Updating a computer that hosts a Manager no longer fails while the daemon restarts. `cotal daemon status` keeps answering while a hosted Manager starts or stops, and the update waits through that restart.
- @cotal-ai/manager@0.160.1
  - @cotal-ai/connector-core@0.160.1
  - @cotal-ai/auth@0.160.1
  - @cotal-ai/cli@0.160.1
  - @cotal-ai/delivery@0.160.1
  - @cotal-ai/registry@0.160.1
  - @cotal-ai/runtime@0.160.1
  - @cotal-ai/core@0.160.1
  - @cotal-ai/seat@0.160.1
  - @cotal-ai/workspace@0.160.1

## 0.160.0

### Patch Changes

- 7986d0e: `cotal --version` prints an update line only when a newer version is known or an update needs repair. It no longer prints "update status unknown" or "up to date" under the version.
- d347fa7: Updating from a version before 0.159.1 on a computer that hosts a Manager no longer fails its first run at the continuity check. The update waits for the restarted daemon before it checks, as it did before 0.159.1.
- Updated dependencies [98f6f43]
- Updated dependencies [7986d0e]
- Updated dependencies [d347fa7]
- Updated dependencies [27135c6]
- Updated dependencies [409fbe8]
  - @cotal-ai/connector-core@0.160.0
  - @cotal-ai/cli@0.160.0
  - @cotal-ai/workspace@0.160.0
  - @cotal-ai/manager@0.160.0
  - @cotal-ai/auth@0.160.0
  - @cotal-ai/delivery@0.160.0
  - @cotal-ai/runtime@0.160.0
  - @cotal-ai/registry@0.160.0
  - @cotal-ai/core@0.160.0
  - @cotal-ai/seat@0.160.0

## 0.159.1

### Patch Changes

- d2f4b32: Signing in to a working host no longer fails because another saved host is unavailable.
- c43b597: Cotal checks for updates on every platform and can keep a Linux machine daemon current through the guarded updater, with independent controls for automatic installation and notices. Automatic installation is available only on Linux in this release. Manual updates remain available on every platform.
- 0494fec: Remove abandoned Manager registrations when a computer returns after its space was removed.
  The daemon uses the governing authority's ownership and broker-liveness guard after stopping
  its child. Unsupported, refused or unconfirmed cleanup remains visible in daemon status with
  the recorded instance and a recovery command, without hosting the removed space again.
  Explicit disconnection still closes the machine service and forgets its connection intent when
  Manager registration cleanup cannot complete.
  Failed attempts to re-enable hosting retain an unconfirmed cleanup fence across restarts, so they
  cannot cause another registration removal request before a successor Manager answers.
- Updated dependencies [c43b597]
- Updated dependencies [0494fec]
  - @cotal-ai/workspace@0.159.1
  - @cotal-ai/cli@0.159.1
  - @cotal-ai/manager@0.159.1
  - @cotal-ai/auth@0.159.1
  - @cotal-ai/delivery@0.159.1
  - @cotal-ai/runtime@0.159.1
  - @cotal-ai/connector-core@0.159.1
  - @cotal-ai/registry@0.159.1
  - @cotal-ai/core@0.159.1
  - @cotal-ai/seat@0.159.1

## 0.159.0

### Patch Changes

- 61f6f77: Windows daemon restart failures now include the daemon's refusal code and message.
  The restart handshake validates the response version, request ID and response shape before retaining the refusal in the command's native cause.
- 61f6f77: Retry native daemon ownership checks before restart and uninstall when startup could not verify ownership. Distinguish missing provenance from an unknown observation, keep checks bounded and cache only verified ownership.
- 61f6f77: Confirm Windows daemon restarts replace the running process before setup or update reports success.
  
  Pause the recorded scheduled task around a pinned two-phase daemon shutdown, then verify a fresh daemon lifetime and the expected version. Application refresh and version updates share this restart path. Preserve restart fences and installation evidence when a native operation has an uncertain outcome.
- 61f6f77: Recover owned disabled Windows daemon tasks during setup and show progress while restarting.
  
  Failed restarts restore autostart only after verifying the pinned old listener or unchanged installation with no running daemon. Unresolved native End operations retain the disabled task and restart fence for inspection.
- Updated dependencies [b6abf6c]
  - @cotal-ai/core@0.159.0
  - @cotal-ai/connector-core@0.159.0
  - @cotal-ai/auth@0.159.0
  - @cotal-ai/cli@0.159.0
  - @cotal-ai/delivery@0.159.0
  - @cotal-ai/manager@0.159.0
  - @cotal-ai/registry@0.159.0
  - @cotal-ai/runtime@0.159.0
  - @cotal-ai/workspace@0.159.0
  - @cotal-ai/seat@0.159.0

## 0.158.1

### Patch Changes

- Updated dependencies [884b619]
  - @cotal-ai/core@0.158.1
  - @cotal-ai/manager@0.158.1
  - @cotal-ai/connector-core@0.158.1
  - @cotal-ai/auth@0.158.1
  - @cotal-ai/cli@0.158.1
  - @cotal-ai/delivery@0.158.1
  - @cotal-ai/registry@0.158.1
  - @cotal-ai/runtime@0.158.1
  - @cotal-ai/workspace@0.158.1
  - @cotal-ai/seat@0.158.1

## 0.158.0

### Patch Changes

- 278d279: Prevent a restarted computer from briefly hosting a space it was removed from while offline.
  Read current account intent before resuming saved Managers and service connections, while preserving saved-intent recovery when the account request fails.
- Updated dependencies [8962134]
- Updated dependencies [f7f5cc6]
  - @cotal-ai/workspace@0.158.0
  - @cotal-ai/core@0.158.0
  - @cotal-ai/auth@0.158.0
  - @cotal-ai/cli@0.158.0
  - @cotal-ai/manager@0.158.0
  - @cotal-ai/delivery@0.158.0
  - @cotal-ai/runtime@0.158.0
  - @cotal-ai/connector-core@0.158.0
  - @cotal-ai/registry@0.158.0
  - @cotal-ai/seat@0.158.0

## 0.157.9

### Patch Changes

- Updated dependencies [e3438f8]
  - @cotal-ai/auth@0.157.9
  - @cotal-ai/connector-core@0.157.9
  - @cotal-ai/cli@0.157.9
  - @cotal-ai/manager@0.157.9
  - @cotal-ai/delivery@0.157.9
  - @cotal-ai/registry@0.157.9
  - @cotal-ai/runtime@0.157.9
  - @cotal-ai/core@0.157.9
  - @cotal-ai/seat@0.157.9
  - @cotal-ai/workspace@0.157.9

## 0.157.8

### Patch Changes

- 3515b97: Update the native CI smoke to recognize verified artifact reuse and require source verification before downloading the selected native artifacts.
- 7092c62: Confirm the daemon has stopped before reporting a successful uninstall.
  
  Uninstall keeps a kernel-authenticated connection to the recorded daemon across native service removal, asks a verified native launch to close its own resources, and waits for both its process and endpoint to disappear. Uncertain shutdown retains the source and receipt for inspection instead of leaving an answering orphan behind a successful removal result.
- a21d285: Run daemon setup without arguments to refresh applications for its signed-in account and see the spaces using this computer.
- @cotal-ai/connector-core@0.157.8
  - @cotal-ai/auth@0.157.8
  - @cotal-ai/cli@0.157.8
  - @cotal-ai/delivery@0.157.8
  - @cotal-ai/manager@0.157.8
  - @cotal-ai/registry@0.157.8
  - @cotal-ai/runtime@0.157.8
  - @cotal-ai/core@0.157.8
  - @cotal-ai/seat@0.157.8
  - @cotal-ai/workspace@0.157.8

## 0.157.7

### Patch Changes

- 43a8973: Cotal update waits through short hosting outages before checking running Manager continuity.
  Remote credential exchanges retry timeouts and HTTP 5xx responses within a shared two-minute budget, while HTTP 4xx denials still fail without retry. An exhausted wait names the host and asks you to run the update again without re-registering the space.
- 4246cca: Connect a headless computer to your account with one setup command, refresh its agent applications on rerun, and show recovery guidance when none are available.
- Updated dependencies [43a8973]
- Updated dependencies [f93e549]
- Updated dependencies [4246cca]
  - @cotal-ai/auth@0.157.7
  - @cotal-ai/manager@0.157.7
  - @cotal-ai/connector-core@0.157.7
  - @cotal-ai/cli@0.157.7
  - @cotal-ai/delivery@0.157.7
  - @cotal-ai/registry@0.157.7
  - @cotal-ai/runtime@0.157.7
  - @cotal-ai/core@0.157.7
  - @cotal-ai/seat@0.157.7
  - @cotal-ai/workspace@0.157.7

## 0.157.6

### Patch Changes

- cff5c31: Exercise account reconciliation with service endpoints disabled and wait for Manager shutdown before grading local removal in the account smoke suite.
- 4b072d8: Hosted Managers retire running agents without crashing when the machine daemon stops them, with a bounded shutdown window that grows with the seat count and account removal guidance that points back to the dashboard.
- a580039: Keep the Windows daemon responsive while its native service ownership is verified.
  
  Run the exact recorded-service checks off the serving event loop once and reuse their result for generation activation. Pending or failed verification does not grant activation authority.
- Updated dependencies [041941a]
- Updated dependencies [4ad09f7]
- Updated dependencies [ca6f40b]
  - @cotal-ai/connector-core@0.157.6
  - @cotal-ai/core@0.157.6
  - @cotal-ai/manager@0.157.6
  - @cotal-ai/auth@0.157.6
  - @cotal-ai/cli@0.157.6
  - @cotal-ai/delivery@0.157.6
  - @cotal-ai/registry@0.157.6
  - @cotal-ai/runtime@0.157.6
  - @cotal-ai/workspace@0.157.6
  - @cotal-ai/seat@0.157.6

## 0.157.5

### Patch Changes

- 53c4fea: Account computer spaces can run agents when their space does not host machine-service endpoints.
- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.
- 53c4fea: Keep this computer's space connections synchronized with account dashboard choices.
- Updated dependencies [a722365]
- Updated dependencies [53c4fea]
  - @cotal-ai/core@0.157.5
  - @cotal-ai/workspace@0.157.5
  - @cotal-ai/seat@0.157.5
  - @cotal-ai/runtime@0.157.5
  - @cotal-ai/cli@0.157.5
  - @cotal-ai/manager@0.157.5
  - @cotal-ai/delivery@0.157.5
  - @cotal-ai/connector-core@0.157.5
  - @cotal-ai/auth@0.157.5
  - @cotal-ai/registry@0.157.5

## 0.157.4

### Patch Changes

- 4865117: Connect the desktop app through your account and manage the spaces using this computer from its Ready screen.
- 560f0b3: Connect computers to signed-in accounts and reconcile dashboard space bindings through the machine daemon.
- 45beca4: Windows background service installation avoids slow PowerShell command discovery on a new user profile. Task lookup imports ScheduledTasks directly, retaining the existing ownership checks and 30-second budget. Native failures also distinguish timeout, startup errors, output overflow and terminating signals with elapsed time and the native error code.
- Updated dependencies [560f0b3]
- Updated dependencies [db0aac7]
  - @cotal-ai/auth@0.157.4
  - @cotal-ai/cli@0.157.4
  - @cotal-ai/connector-core@0.157.4
  - @cotal-ai/manager@0.157.4
  - @cotal-ai/delivery@0.157.4
  - @cotal-ai/registry@0.157.4
  - @cotal-ai/runtime@0.157.4
  - @cotal-ai/core@0.157.4
  - @cotal-ai/seat@0.157.4
  - @cotal-ai/workspace@0.157.4

## 0.157.3

### Patch Changes

- 8ad8b1b: Retry a rate-limited IdP token read once when its advertised delay fits the original timeout. Honor Retry-After and X-Retry-After without replaying Manager startup, authority preparation or any other operation that consumes the proof.
- Updated dependencies [8ad8b1b]
- Updated dependencies [2772665]
  - @cotal-ai/auth@0.157.3
  - @cotal-ai/cli@0.157.3
  - @cotal-ai/connector-core@0.157.3
  - @cotal-ai/manager@0.157.3
  - @cotal-ai/delivery@0.157.3
  - @cotal-ai/registry@0.157.3
  - @cotal-ai/runtime@0.157.3
  - @cotal-ai/core@0.157.3
  - @cotal-ai/seat@0.157.3
  - @cotal-ai/workspace@0.157.3

## 0.157.2

### Patch Changes

- 5072833: Hosted Managers return sooner after a daemon restart without exhausting readiness authentication attempts.
  Publish independent contract artifacts concurrently while retaining native create-only acknowledgements and digest verification. Probe the pinned endpoint after child initialization and report startup stages.
- Updated dependencies [5072833]
  - @cotal-ai/manager@0.157.2
  - @cotal-ai/connector-core@0.157.2
  - @cotal-ai/auth@0.157.2
  - @cotal-ai/cli@0.157.2
  - @cotal-ai/delivery@0.157.2
  - @cotal-ai/registry@0.157.2
  - @cotal-ai/runtime@0.157.2
  - @cotal-ai/core@0.157.2
  - @cotal-ai/seat@0.157.2
  - @cotal-ai/workspace@0.157.2

## 0.157.1

### Patch Changes

- b90b527: Desktop and update checks keep answering hosted Managers available on slower connections.
  Allow the complete credential exchange and endpoint observation to finish, and verify retained Manager custody before refusing an update.
- @cotal-ai/connector-core@0.157.1
  - @cotal-ai/auth@0.157.1
  - @cotal-ai/cli@0.157.1
  - @cotal-ai/delivery@0.157.1
  - @cotal-ai/manager@0.157.1
  - @cotal-ai/registry@0.157.1
  - @cotal-ai/runtime@0.157.1
  - @cotal-ai/core@0.157.1
  - @cotal-ai/seat@0.157.1
  - @cotal-ai/workspace@0.157.1

## 0.157.0

### Minor Changes

- c854ece: Guide new desktop users through connecting their computer and open the dashboard from a clear connected screen.
  
  The private `@cotal-ai/desktop` app defaults to Cotal Cloud, keeps custom hosts available, and shows only the current welcome, browser approval, space or connection step. Carry structured setup progress beside unchanged terminal diagnostics, preserve refusals under Details, and keep later opens focused on the verified connection and its secondary controls.

### Patch Changes

- Updated dependencies [5494fa8]
- Updated dependencies [9989f22]
- Updated dependencies [196314c]
- Updated dependencies [df601ae]
- Updated dependencies [3bd9391]
  - @cotal-ai/cli@0.157.0
  - @cotal-ai/core@0.157.0
  - @cotal-ai/workspace@0.157.0
  - @cotal-ai/connector-core@0.157.0
  - @cotal-ai/auth@0.157.0
  - @cotal-ai/delivery@0.157.0
  - @cotal-ai/manager@0.157.0
  - @cotal-ai/registry@0.157.0
  - @cotal-ai/runtime@0.157.0
  - @cotal-ai/seat@0.157.0

## 0.156.0

### Minor Changes

- 0ff6bca: Connect a computer for Cloud agent launches from the desktop app.
  
  The app runs stock daemon setup with streamed progress, reports hosted Manager launch-readiness,
  and lets users check again after installing an agent application. Application discovery reads the
  account PATH outside the renderer and preserves the daemon's guarded service refresh.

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
- c68579c: Include the Windows daemon startup entry in CLI builds so an installed scheduled task can start the daemon.
- ca34053: Daemon setup rejects invalid space names before installing a service and stops on failed connection prerequisites.
  
  Service-only setup reports the original refusal without a misleading sign-in message or a duplicate registration check. Manager setup still reports unsupported machine services independently of agent launch readiness.
- d2c020e: Windows daemon services now start with the native entry included in the CLI build. Native launches retain bounded private output, unavailable status names the log and Task Scheduler diagnostics, and the real-service smoke reports the task state and last result on failure.
- Updated dependencies [24bf62a]
- Updated dependencies [80b1c38]
- Updated dependencies [f167bea]
- Updated dependencies [ccc9d7e]
- Updated dependencies [33f22ee]
- Updated dependencies [8b0bdf7]
- Updated dependencies [b814b95]
  - @cotal-ai/core@0.156.0
  - @cotal-ai/auth@0.156.0
  - @cotal-ai/workspace@0.156.0
  - @cotal-ai/cli@0.156.0
  - @cotal-ai/runtime@0.156.0
  - @cotal-ai/connector-core@0.156.0
  - @cotal-ai/delivery@0.156.0
  - @cotal-ai/manager@0.156.0
  - @cotal-ai/registry@0.156.0
  - @cotal-ai/seat@0.156.0

## 0.155.2

### Patch Changes

- 16e601f: Daemon setup now reports connection progress on stderr in every output format.
  The service-only setup reports its final connection state after waiting, on the first successful
  attempt, and when the approval wait expires. JSON output remains one document on stdout.
- 6bfa747: The desktop app reports a startup timeout when its installed background service does not answer, instead of asking you to install it again.
  
  The readiness timeout is distinct from a missing daemon, whether the app just installed the service or started its recorded installation.
- ded3180: Self-updates wait for the daemon and its hosted Managers to return on the new version before reconciling connectors.
  
  The verified replacement allows up to 120 seconds for automatic activation and retains the continuity check before connector writes. A timeout names the last observed state and the recovery command.
- 4bf8b26: Daemon setup rejects a different sign-in provider before asking for device approval.
  For a locally registered space that needs sign-in, both setup modes check the supplied provider
  against the space's pinned provider and name the corrected setup command on refusal.
- a1b0ee1: Show recovery commands when running agents block an update, without suggesting another update that would also be refused.
  
  The daemon-hosted Manager refusal explains the restart impact and names how to list and stop the agents on that Manager and space. Update keeps classified recovery guidance and offers a CLI upgrade only after successful reconciliation.
- 5c5831c: Daemon setup rechecks a temporarily unobserved Manager before refusing an application PATH refresh.
  
  Readiness reobservation has a 15-second bound. Refusals retain their actual cause, give a retry step and record the cause in the daemon journal without bypassing the idle-seat fence.
- Updated dependencies [12fb034]
- Updated dependencies [ded3180]
- Updated dependencies [f06e8cc]
- Updated dependencies [a1b0ee1]
  - @cotal-ai/cli@0.155.2
  - @cotal-ai/connector-core@0.155.2
  - @cotal-ai/auth@0.155.2
  - @cotal-ai/delivery@0.155.2
  - @cotal-ai/manager@0.155.2
  - @cotal-ai/registry@0.155.2
  - @cotal-ai/runtime@0.155.2
  - @cotal-ai/core@0.155.2
  - @cotal-ai/seat@0.155.2
  - @cotal-ai/workspace@0.155.2

## 0.155.1

### Patch Changes

- 297fbcc: Daemon service status consistently identifies spaces without a registration request, including after a restart.
- cda961a: Daemon space listings report names its scoped requests cannot address as unreadable instead of offering them for selection.
- 6fb9f63: Daemon sign-in now reports an initial device-authorization refusal without suggesting a session was saved.
  It exits 2 with guidance to check the provider auth base URL and client ID. Failures that may occur after persistence keep their warning.
- bf6e552: Daemon help and setup follow-up commands now show the required space argument.
  Scoped help includes usage and examples, and setup's provider options no longer carry a login-only label.
  Setup attaches the space value to its option so follow-up commands also work for names beginning with a hyphen.
- 49d919d: Daemon peer refusals now explain how to select the default daemon's Cotal home as well as an explicit daemon home.
  The plain and JSON recovery advice retains operating-system listener inspection and makes clear that no process was stopped.
- e694188: Remembered daemon service connections recover automatically after a startup dependency outage.
  The daemon retries unavailable connections with bounded backoff and cancels retries on disconnect or shutdown.
- 435b339: Daemon recovery commands retain the selected daemon home, space and known sign-in provider.
  Refusals expose actionable remedies in terminal and JSON output, and service-only setup retries
  keep their mode.
  Recovery commands also preserve space names beginning with a hyphen when copied into a shell.
  Plain terminal output preserves literal command punctuation instead of changing quoted paths.
- 6af46a5: Linux daemon installation refuses unsafe unit directories during dry runs and before changing linger.
  The installer checks existing directory ancestors without creating them, then publishes the unit and its receipt before enabling linger so a later refusal remains recoverable with uninstall. It verifies the published source and directory protection again after the linger calls before requesting service registration.
- c43bcd9: Local write failures now name the file, explain the storage limit and give a next step.
  Space preparation, preferences and local persona saves report storage failures separately from
  invalid input and unknown outcomes. A failed default-persona seed reports the prepared record
  that was already saved and warns that the persona file may be incomplete. Initial project
  directory creation failures carry the same storage diagnosis and retry guidance.
  Native POSIX quota errors are recognized even when Node lacks their symbolic error name.
- 976620f: Daemon setup now asks for a new sign-in when the provider rejects a cached session. Connection checks validate the session through the existing bounded token cache, and provider outages or unusable JWT proofs stop setup without starting another device sign-in. Caller deadlines allow for the sequential token exchange and authority reads.
- Updated dependencies [6fb9f63]
- Updated dependencies [435b339]
- Updated dependencies [6af46a5]
- Updated dependencies [ac8d4c5]
- Updated dependencies [c43bcd9]
- Updated dependencies [bfa37d3]
- Updated dependencies [13a8a8b]
  - @cotal-ai/auth@0.155.1
  - @cotal-ai/workspace@0.155.1
  - @cotal-ai/cli@0.155.1
  - @cotal-ai/manager@0.155.1
  - @cotal-ai/connector-core@0.155.1
  - @cotal-ai/delivery@0.155.1
  - @cotal-ai/runtime@0.155.1
  - @cotal-ai/registry@0.155.1
  - @cotal-ai/core@0.155.1
  - @cotal-ai/seat@0.155.1

## 0.155.0

### Patch Changes

- be80749: Daemon service connections now report when a space's account differs from the pinned identity.
  
  `service-connect` and `service-status` preserve the `ACCOUNT_MISMATCH` diagnosis and recovery guidance instead of reporting a generic registration conflict. The daemon leaves its identity and registration request unchanged.
- a9260af: The machine daemon now reports a malformed IdP timeout setting before it starts.
  It uses the same timeout validation as direct sign-in, so an invalid
  `COTAL_IDP_TIMEOUT_MS` no longer appears as a provider refusal during daemon sign-in.
  The setting accepts whole milliseconds from 1 to 2147483647, preventing fractional
  values from failing inside a request and oversized delays from becoming a 1ms timeout.
- 83fe543: Linux daemon installation now explains how to recover when loginctl is unavailable, including during a dry run.
  The process guide documents the linger read and its prerequisites.
- a925dcb: Cancelling daemon sign-in no longer prints command help, and SIGTERM cancels it cleanly.
  Both setup sign-in paths use the same cancellation handling as daemon login, including structured output.
- c787def: Refreshing daemon spaces continues when an unrelated local registration is damaged.
  Healthy catalog entries update while the damaged file stays untouched and the listing reports
  the unreadable count with a partial outcome.
  Failure reporting and catalog removal also preserve damaged canonical registrations when a usable
  legacy duplicate exists.
- 9c93075: Running daemon setup again now finds agent applications installed after the service was first set up. On Linux and macOS, setup keeps existing PATH directories, adds the invoking terminal's directories first, and reloads the recorded service only when no hosted seats are running. The no-connector remedy names applications and asks you to run them in the setup terminal.
- 21d2938: Linux daemon installation now refuses an existing unrecorded unit path before changing linger or starting a service. Dry runs report the same conflict, and an uninspectable path refuses instead of being treated as absent.
- e1f7def: Report when space catalogs cannot be refreshed because the daemon has no signed-in provider. The CLI returns AUTH_REQUIRED with a sign-in step while retaining saved spaces, and the desktop prompts for sign-in instead of treating the refresh as complete.
- 3029762: Keep pending machine approval visible in the desktop app and disable connection requests for an already connected space. The daemon retains registration outcomes for offline status without replacing an existing live connection.
- 53dd69c: Daemon sign-in and space refresh now identify damaged local caches and explain how to recover.
  Sign-in checks both caches before requesting device approval or saving a replacement session.
  Malformed provider keys and session records receive the same cache recovery guidance.
- Updated dependencies [fb752e3]
- Updated dependencies [c179f8f]
- Updated dependencies [a9260af]
- Updated dependencies [c787def]
- Updated dependencies [1847f14]
- Updated dependencies [b0bfafa]
- Updated dependencies [43cbaa0]
- Updated dependencies [53dd69c]
- Updated dependencies [f35b309]
- Updated dependencies [d0186cf]
  - @cotal-ai/core@0.155.0
  - @cotal-ai/connector-core@0.155.0
  - @cotal-ai/cli@0.155.0
  - @cotal-ai/auth@0.155.0
  - @cotal-ai/workspace@0.155.0
  - @cotal-ai/delivery@0.155.0
  - @cotal-ai/manager@0.155.0
  - @cotal-ai/registry@0.155.0
  - @cotal-ai/runtime@0.155.0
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

### Patch Changes

- 71dbfad: Expose an optional non-secret store-failure classification in service renewal state. Report damaged daemon ready and renewal records as local-state conflicts rather than remote outages, preserving records and request IDs for deliberate recovery.
- 72b307b: Daemon setup recovers when no agent application was available.
  After one is installed, running setup again restarts an idle hosted Manager under its seat-preservation fence and reads application availability again. A Manager with active seats stays running and reports the seat cause. Missing-application remedies name the applications to install.
  
  Updating Cotal succeeds when a running machine daemon has no recorded user service. The update reports its PID and version and leaves it running.
- ac1afc9: Keep machine-daemon commands available when preferences are malformed or the invoking project folder is missing or has a conflicting .cotal file. Preserve machine-home validation and safety checks for ordinary project commands.
- ed8962e: Hosted Managers refuse new launches when first-party connector generations differ from their running generation.
  
  The daemon checks for a replaced installation before trusting the seed stamp. Refusals name the cause and the restart step for the recorded service or foreground daemon. Existing seats and stock Manager connector loading remain unchanged.
- Updated dependencies [221cab0]
- Updated dependencies [488646a]
- Updated dependencies [71dbfad]
- Updated dependencies [ac1afc9]
- Updated dependencies [ed8962e]
- Updated dependencies [27c1356]
- Updated dependencies [f579412]
- Updated dependencies [05bb3d3]
- Updated dependencies [f45357d]
  - @cotal-ai/runtime@0.154.0
  - @cotal-ai/auth@0.154.0
  - @cotal-ai/cli@0.154.0
  - @cotal-ai/manager@0.154.0
  - @cotal-ai/core@0.154.0
  - @cotal-ai/workspace@0.154.0
  - @cotal-ai/connector-core@0.154.0
  - @cotal-ai/delivery@0.154.0
  - @cotal-ai/registry@0.154.0
  - @cotal-ai/seat@0.154.0

## 0.153.1

### Patch Changes

- 058a3e6: Run checks now identify unchanged programs, show both hashes for edits, and name terminal runs.
  The read-only comparison no longer implies that it moves a run to another program or makes a completed or failed run resumable.
- Updated dependencies [058a3e6]
  - @cotal-ai/runtime@0.153.1
  - @cotal-ai/manager@0.153.1
  - @cotal-ai/connector-core@0.153.1
  - @cotal-ai/auth@0.153.1
  - @cotal-ai/cli@0.153.1
  - @cotal-ai/delivery@0.153.1
  - @cotal-ai/registry@0.153.1
  - @cotal-ai/core@0.153.1
  - @cotal-ai/seat@0.153.1
  - @cotal-ai/workspace@0.153.1

## 0.153.0

### Patch Changes

- 5a54686: Clear the previous account's cached catalog and discovered registrations when the default daemon signs in as a different account. Separate daemon homes clean only their own cache. Credential files are retained.
- 05bfec0: Enable shell path completion for the daemon's `--daemon-home` option.
- 63f38d9: Distinguish unreadable or unwritable daemon identity and registration records from remote outages. Report a local-state conflict without replacing records or exposing their contents, and stop setup rather than waiting for approval.
- 33995bb: Enforce the daemon request-line byte limit before buffering each fragment, including unfinished tails after valid requests. Close oversized connections consistently while accepting multiple valid lines independently.
- 0224fc9: Read desktop host metadata without requiring a daemon runtime directory. Return daemon-path failures through the bounded desktop JSON protocol instead of unframed CLI errors.
- 9bdc7f4: Failed preference and prepared-space writes now clean up their temporary files.
  Exclusive private-record writes also remove a newly created partial file on failure without
  removing a file that already belonged to another writer.
- Updated dependencies [f98799a]
- Updated dependencies [be11326]
- Updated dependencies [ba1d826]
- Updated dependencies [b2f7b0b]
- Updated dependencies [05bfec0]
- Updated dependencies [c967868]
- Updated dependencies [bd1008e]
- Updated dependencies [e8b4a5f]
- Updated dependencies [b4eba66]
- Updated dependencies [8d15e70]
- Updated dependencies [3646835]
- Updated dependencies [d7888be]
- Updated dependencies [853378d]
- Updated dependencies [3d2e1f4]
- Updated dependencies [7aaa5bf]
- Updated dependencies [9bdc7f4]
  - @cotal-ai/cli@0.153.0
  - @cotal-ai/manager@0.153.0
  - @cotal-ai/workspace@0.153.0
  - @cotal-ai/delivery@0.153.0
  - @cotal-ai/runtime@0.153.0
  - @cotal-ai/core@0.153.0
  - @cotal-ai/auth@0.153.0
  - @cotal-ai/connector-core@0.153.0
  - @cotal-ai/registry@0.153.0
  - @cotal-ai/seat@0.153.0

## 0.152.0

### Patch Changes

- c7b64d4: Keep a separate daemon's catalog refresh from changing shared registrations, sentinel files or the default selected space.
- 3b0dae8: Preserve a dead daemon's socket recovery record when a startup preflight refuses, so correcting the runtime directory lets the next start recover normally. Rejected socket claims and clean shutdown still clear the record.
- 1f4700a: Use the selected daemon home's sign-in for service registration and activation. Authority and renewal calls carry an explicit provider-session directory, so a separate daemon cannot borrow the default home's account; callers that omit the directory keep their existing behavior.
- 362c59b: Refuse Linux daemon service receipts whose home, unit name or path differs from the selected daemon and the user manager's unit directory before starting or removing a service.
- Updated dependencies [d6e7b75]
- Updated dependencies [4bd669c]
- Updated dependencies [c7b64d4]
- Updated dependencies [1f4700a]
- Updated dependencies [1fec76f]
- Updated dependencies [e044ab0]
- Updated dependencies [4b75e8b]
- Updated dependencies [f40b049]
- Updated dependencies [d26134d]
  - @cotal-ai/cli@0.152.0
  - @cotal-ai/core@0.152.0
  - @cotal-ai/runtime@0.152.0
  - @cotal-ai/manager@0.152.0
  - @cotal-ai/auth@0.152.0
  - @cotal-ai/workspace@0.152.0
  - @cotal-ai/connector-core@0.152.0
  - @cotal-ai/delivery@0.152.0
  - @cotal-ai/registry@0.152.0
  - @cotal-ai/seat@0.152.0

## 0.151.3

### Patch Changes

- 35ddf95: A connected chat session ends and says its inbox is gone when a manager restart removes that inbox.
  
  The endpoint warns as soon as the broker reports that DM consumer deleted, and the session closes with that reason instead of staying connected with no record. The process exits 5 when the connection close is confirmed, including when the old manager does not answer the retirement. A later send to the old name is refused rather than stored (#6017).
- 97e0466: Keep the daemon mode and accepted target in JSON failure reports. The shared operation scope carries this context to the existing error renderer without changing outcomes, exit codes or credential handling.
- 635d9d2: Refuse daemon flags that do not belong to the selected mode before performing any action. The missing-mode error now lists the declared modes, including desktop, and points to help that works without a running daemon.
- d948e5e: A membership follow stays running through a broker outage that lasts longer than the connection's own reconnect.
  
  When the watch closes, the follow reports the lost connection once and reads the feed again once the endpoint re-establishes it. The gap and the current census follow, and the follow ends on an interrupt or a credential that can no longer connect (#6041).
- Updated dependencies [6b64880]
- Updated dependencies [35ddf95]
- Updated dependencies [15b04d7]
- Updated dependencies [97e0466]
- Updated dependencies [a0eaa04]
- Updated dependencies [d948e5e]
- Updated dependencies [de5f4e4]
- Updated dependencies [1ed400a]
  - @cotal-ai/workspace@0.151.3
  - @cotal-ai/cli@0.151.3
  - @cotal-ai/core@0.151.3
  - @cotal-ai/auth@0.151.3
  - @cotal-ai/delivery@0.151.3
  - @cotal-ai/manager@0.151.3
  - @cotal-ai/runtime@0.151.3
  - @cotal-ai/connector-core@0.151.3
  - @cotal-ai/registry@0.151.3
  - @cotal-ai/seat@0.151.3

## 0.151.2

### Patch Changes

- 3b551a1: Fix start and uninstall for newly installed macOS daemons.
  
  New LaunchAgents bind their working directory through the verified argument vector and set it before the CLI loads. Existing plists with a WorkingDirectory property keep their original native verification requirement; this does not migrate or force-remove them.
- f2f0a2b: Guided service and endpoint forms validate answers at each question so invalid input can be corrected without losing earlier answers.
  
  Preset answers use the option schema and path checks, including the broker server's existing address restrictions. Imports and endpoint references are checked before the form advances, and whole-definition validation remains in place before saving.
- 014d1d3: Let a file-form teardown dry-run inspect the recorded stack when no additive ledger exists, with consistent text and structured output. Keep explicit run selection and legacy ledger previews on their existing teardown path without requiring launch-time persona files. When file-form apply finds a recorded stack without an additive ledger, name the bare stack stop instead of suggesting an unknown run ID.
- 9d727ad: `cotal pending <agent>` now exits 0 when its bounded candidate read finishes and the temporary reader is deleted.
  
  The read uses one of the admin credential's own history readers and deletes only the reader it created. A reader already under one of those names is left in place, and a read that cannot find a free name stays partial. A fetch that returns fewer messages than it requested, including one that expires, also stays partial.
- Updated dependencies [1d47635]
- Updated dependencies [0adb23c]
- Updated dependencies [f2f0a2b]
- Updated dependencies [b709d87]
- Updated dependencies [014d1d3]
- Updated dependencies [9d727ad]
  - @cotal-ai/cli@0.151.2
  - @cotal-ai/workspace@0.151.2
  - @cotal-ai/delivery@0.151.2
  - @cotal-ai/auth@0.151.2
  - @cotal-ai/manager@0.151.2
  - @cotal-ai/runtime@0.151.2
  - @cotal-ai/connector-core@0.151.2
  - @cotal-ai/registry@0.151.2
  - @cotal-ai/core@0.151.2
  - @cotal-ai/seat@0.151.2

## 0.151.1

### Patch Changes

- ee5e222: Make `cotal config` read the space a launch in the current folder uses when another space is selected. Write receipts and missing-persona warnings use the same space, while explicit `--space` and `--user` reads keep their scopes.
- e4d9ba9: Finish the `--daemon-home` help sentence on every daemon page. Omitting the flag runs or reaches the default daemon, whose state lives in the Cotal home.
- faf7c80: `cotal service` now points a stopped controller stack member at bare `cotal up`, and refuses to start or restart one by itself.
  
  Starting `stack-broker`, `stack-delivery` or `stack-manager` on its own, or the preset name that reaches it, launches the process and leaves the space unregistered, so later commands fail until `cotal down`. The start now stops before anything launches and tells you to run `cotal up`. The guard checks the saved adapter and controller journal, so a direct-process service with the same name still starts and restarts normally.
- Updated dependencies [ee5e222]
- Updated dependencies [1f0e175]
- Updated dependencies [35d1c85]
- Updated dependencies [acc85cf]
- Updated dependencies [dd3d984]
- Updated dependencies [faf7c80]
- Updated dependencies [f84069e]
  - @cotal-ai/cli@0.151.1
  - @cotal-ai/workspace@0.151.1
  - @cotal-ai/runtime@0.151.1
  - @cotal-ai/core@0.151.1
  - @cotal-ai/auth@0.151.1
  - @cotal-ai/connector-core@0.151.1
  - @cotal-ai/delivery@0.151.1
  - @cotal-ai/manager@0.151.1
  - @cotal-ai/registry@0.151.1
  - @cotal-ai/seat@0.151.1

## 0.151.0

### Patch Changes

- c986cc1: Host permission-scoped endpoint discovery inside the auth service with explicit registry opt-in.
  
  The builtin auth-service preset accepts `--registry`; multi-space auth manifests enable it per entry. Embedders supply `registryService` through the same auth lifecycle. Signing authority stays in auth, reader and serving credentials stay separate, serving renewal uses the native issuance fence, and restart recovery retains the original instance and native gate operation. The registry is disabled by default and stops with its auth plane.
- Updated dependencies [c986cc1]
- Updated dependencies [dacb515]
- Updated dependencies [143a69e]
- Updated dependencies [a50683c]
- Updated dependencies [38f5bb2]
- Updated dependencies [7350dcc]
- Updated dependencies [9803e8d]
- Updated dependencies [87e1810]
- Updated dependencies [af1b5da]
- Updated dependencies [2dc2c93]
- Updated dependencies [e70e96d]
- Updated dependencies [e7cb990]
- Updated dependencies [b6ea792]
- Updated dependencies [6661f53]
  - @cotal-ai/core@0.151.0
  - @cotal-ai/auth@0.151.0
  - @cotal-ai/registry@0.151.0
  - @cotal-ai/workspace@0.151.0
  - @cotal-ai/cli@0.151.0
  - @cotal-ai/connector-core@0.151.0
  - @cotal-ai/manager@0.151.0
  - @cotal-ai/delivery@0.151.0
  - @cotal-ai/runtime@0.151.0
  - @cotal-ai/seat@0.151.0

## 0.150.0

### Patch Changes

- Updated dependencies [b5925be]
- Updated dependencies [c9d5969]
- Updated dependencies [6249b27]
- Updated dependencies [8e2ba65]
- Updated dependencies [a6fb97f]
  - @cotal-ai/manager@0.150.0
  - @cotal-ai/connector-core@0.150.0
  - @cotal-ai/cli@0.150.0
  - @cotal-ai/core@0.150.0
  - @cotal-ai/auth@0.150.0
  - @cotal-ai/delivery@0.150.0
  - @cotal-ai/runtime@0.150.0
  - @cotal-ai/workspace@0.150.0
  - @cotal-ai/seat@0.150.0

## 0.149.0

### Patch Changes

- Updated dependencies [7068f2b]
- Updated dependencies [93794d5]
- Updated dependencies [2d497ad]
- Updated dependencies [441ed3b]
- Updated dependencies [81b38de]
- Updated dependencies [f3bfdea]
- Updated dependencies [fd5e4b9]
- Updated dependencies [dd76ef4]
- Updated dependencies [8c27399]
  - @cotal-ai/core@0.149.0
  - @cotal-ai/runtime@0.149.0
  - @cotal-ai/auth@0.149.0
  - @cotal-ai/connector-core@0.149.0
  - @cotal-ai/workspace@0.149.0
  - @cotal-ai/manager@0.149.0
  - @cotal-ai/cli@0.149.0
  - @cotal-ai/delivery@0.149.0
  - @cotal-ai/seat@0.149.0

## 0.148.2

### Patch Changes

- Updated dependencies [4c6505c]
  - @cotal-ai/cli@0.148.2
  - @cotal-ai/connector-core@0.148.2
  - @cotal-ai/auth@0.148.2
  - @cotal-ai/delivery@0.148.2
  - @cotal-ai/manager@0.148.2
  - @cotal-ai/runtime@0.148.2
  - @cotal-ai/core@0.148.2
  - @cotal-ai/seat@0.148.2
  - @cotal-ai/workspace@0.148.2

## 0.148.1

### Patch Changes

- @cotal-ai/manager@0.148.1
  - @cotal-ai/connector-core@0.148.1
  - @cotal-ai/auth@0.148.1
  - @cotal-ai/cli@0.148.1
  - @cotal-ai/delivery@0.148.1
  - @cotal-ai/runtime@0.148.1
  - @cotal-ai/core@0.148.1
  - @cotal-ai/seat@0.148.1
  - @cotal-ai/workspace@0.148.1

## 0.148.0

### Patch Changes

- Updated dependencies [c8cf718]
- Updated dependencies [c8cf718]
- Updated dependencies [c8cf718]
  - @cotal-ai/connector-core@0.148.0
  - @cotal-ai/cli@0.148.0
  - @cotal-ai/core@0.148.0
  - @cotal-ai/manager@0.148.0
  - @cotal-ai/auth@0.148.0
  - @cotal-ai/delivery@0.148.0
  - @cotal-ai/runtime@0.148.0
  - @cotal-ai/workspace@0.148.0
  - @cotal-ai/seat@0.148.0

## 0.147.8

### Patch Changes

- Updated dependencies [99cb97d]
  - @cotal-ai/cli@0.147.8
  - @cotal-ai/connector-core@0.147.8
  - @cotal-ai/auth@0.147.8
  - @cotal-ai/delivery@0.147.8
  - @cotal-ai/manager@0.147.8
  - @cotal-ai/runtime@0.147.8
  - @cotal-ai/core@0.147.8
  - @cotal-ai/seat@0.147.8
  - @cotal-ai/workspace@0.147.8

## 0.147.7

### Patch Changes

- Updated dependencies [05465ae]
  - @cotal-ai/cli@0.147.7
  - @cotal-ai/connector-core@0.147.7
  - @cotal-ai/auth@0.147.7
  - @cotal-ai/delivery@0.147.7
  - @cotal-ai/manager@0.147.7
  - @cotal-ai/runtime@0.147.7
  - @cotal-ai/core@0.147.7
  - @cotal-ai/seat@0.147.7
  - @cotal-ai/workspace@0.147.7

## 0.147.6

### Patch Changes

- Updated dependencies [ea56030]
  - @cotal-ai/cli@0.147.6
  - @cotal-ai/connector-core@0.147.6
  - @cotal-ai/auth@0.147.6
  - @cotal-ai/delivery@0.147.6
  - @cotal-ai/manager@0.147.6
  - @cotal-ai/runtime@0.147.6
  - @cotal-ai/core@0.147.6
  - @cotal-ai/seat@0.147.6
  - @cotal-ai/workspace@0.147.6

## 0.147.5

### Patch Changes

- Updated dependencies [3f8da10]
  - @cotal-ai/cli@0.147.5
  - @cotal-ai/connector-core@0.147.5
  - @cotal-ai/auth@0.147.5
  - @cotal-ai/delivery@0.147.5
  - @cotal-ai/manager@0.147.5
  - @cotal-ai/runtime@0.147.5
  - @cotal-ai/core@0.147.5
  - @cotal-ai/seat@0.147.5
  - @cotal-ai/workspace@0.147.5

## 0.147.4

### Patch Changes

- Updated dependencies [49e8694]
- Updated dependencies [1d3edea]
- Updated dependencies [c733b63]
- Updated dependencies [9973a9a]
- Updated dependencies [c579bc5]
  - @cotal-ai/core@0.147.4
  - @cotal-ai/connector-core@0.147.4
  - @cotal-ai/auth@0.147.4
  - @cotal-ai/cli@0.147.4
  - @cotal-ai/delivery@0.147.4
  - @cotal-ai/manager@0.147.4
  - @cotal-ai/runtime@0.147.4
  - @cotal-ai/workspace@0.147.4
  - @cotal-ai/seat@0.147.4

## 0.147.3

### Patch Changes

- @cotal-ai/connector-core@0.147.3
  - @cotal-ai/auth@0.147.3
  - @cotal-ai/cli@0.147.3
  - @cotal-ai/delivery@0.147.3
  - @cotal-ai/manager@0.147.3
  - @cotal-ai/runtime@0.147.3
  - @cotal-ai/core@0.147.3
  - @cotal-ai/seat@0.147.3
  - @cotal-ai/workspace@0.147.3

## 0.147.2

### Patch Changes

- Updated dependencies [30d8538]
- Updated dependencies [ecd837e]
  - @cotal-ai/core@0.147.2
  - @cotal-ai/workspace@0.147.2
  - @cotal-ai/auth@0.147.2
  - @cotal-ai/connector-core@0.147.2
  - @cotal-ai/cli@0.147.2
  - @cotal-ai/delivery@0.147.2
  - @cotal-ai/manager@0.147.2
  - @cotal-ai/runtime@0.147.2
  - @cotal-ai/seat@0.147.2

## 0.147.1

### Patch Changes

- Updated dependencies [f65ebc2]
  - @cotal-ai/manager@0.147.1
  - @cotal-ai/connector-core@0.147.1
  - @cotal-ai/auth@0.147.1
  - @cotal-ai/cli@0.147.1
  - @cotal-ai/delivery@0.147.1
  - @cotal-ai/runtime@0.147.1
  - @cotal-ai/core@0.147.1
  - @cotal-ai/seat@0.147.1
  - @cotal-ai/workspace@0.147.1

## 0.147.0

### Patch Changes

- Updated dependencies [b8b0ff4]
- Updated dependencies [f3cc268]
  - @cotal-ai/core@0.147.0
  - @cotal-ai/auth@0.147.0
  - @cotal-ai/workspace@0.147.0
  - @cotal-ai/cli@0.147.0
  - @cotal-ai/manager@0.147.0
  - @cotal-ai/connector-core@0.147.0
  - @cotal-ai/delivery@0.147.0
  - @cotal-ai/runtime@0.147.0
  - @cotal-ai/seat@0.147.0

## 0.146.0

### Patch Changes

- Updated dependencies [d312807]
- Updated dependencies [4536cfe]
- Updated dependencies [6cd9b65]
- Updated dependencies [e3cfcdb]
  - @cotal-ai/workspace@0.146.0
  - @cotal-ai/cli@0.146.0
  - @cotal-ai/manager@0.146.0
  - @cotal-ai/core@0.146.0
  - @cotal-ai/connector-core@0.146.0
  - @cotal-ai/auth@0.146.0
  - @cotal-ai/delivery@0.146.0
  - @cotal-ai/runtime@0.146.0
  - @cotal-ai/seat@0.146.0

## 0.145.1

### Patch Changes

- Updated dependencies [4887f2e]
  - @cotal-ai/auth@0.145.1
  - @cotal-ai/connector-core@0.145.1
  - @cotal-ai/cli@0.145.1
  - @cotal-ai/manager@0.145.1
  - @cotal-ai/delivery@0.145.1
  - @cotal-ai/runtime@0.145.1
  - @cotal-ai/core@0.145.1
  - @cotal-ai/seat@0.145.1
  - @cotal-ai/workspace@0.145.1

## 0.145.0

### Minor Changes

- 20f8ff2: A managed Claude Code seat wakes on peer messages again. Claude Code binds the `server:cotal` wake channel only to a server its own configuration declares, the user config or the project's `.mcp.json`, and never to the launch's `--mcp-config` entry alone; a seat launched without one joined the mesh, reported idle and let every turn and direct message expire. `cotal setup` and `cotal update` now register the plugin's server as the user-scope MCP entry `cotal` (`claude mcp add --scope user`, the same command and arguments as the plugin's own server, so a plain session runs one process), a carried seat's private home declares it, `cotal status` reports it under `Claude wake channel`, and a managed launch whose user config and project `.mcp.json` declare no `cotal` server is refused with a message naming `cotal setup`. Run `cotal update` on each machine that spawns Claude seats; `docs/UPGRADING.md` has the details.

### Patch Changes

- Updated dependencies [d7b0be0]
  - @cotal-ai/core@0.145.0
  - @cotal-ai/workspace@0.145.0
  - @cotal-ai/cli@0.145.0
  - @cotal-ai/manager@0.145.0
  - @cotal-ai/connector-core@0.145.0
  - @cotal-ai/auth@0.145.0
  - @cotal-ai/delivery@0.145.0
  - @cotal-ai/runtime@0.145.0
  - @cotal-ai/seat@0.145.0

## 0.144.0

### Patch Changes

- Updated dependencies [f792696]
  - @cotal-ai/connector-core@0.144.0
  - @cotal-ai/manager@0.144.0
  - @cotal-ai/auth@0.144.0
  - @cotal-ai/cli@0.144.0
  - @cotal-ai/delivery@0.144.0
  - @cotal-ai/runtime@0.144.0
  - @cotal-ai/core@0.144.0
  - @cotal-ai/seat@0.144.0
  - @cotal-ai/workspace@0.144.0

## 0.143.0

### Patch Changes

- Updated dependencies [3651b42]
  - @cotal-ai/core@0.143.0
  - @cotal-ai/workspace@0.143.0
  - @cotal-ai/cli@0.143.0
  - @cotal-ai/connector-core@0.143.0
  - @cotal-ai/auth@0.143.0
  - @cotal-ai/delivery@0.143.0
  - @cotal-ai/manager@0.143.0
  - @cotal-ai/runtime@0.143.0
  - @cotal-ai/seat@0.143.0

## 0.142.0

### Patch Changes

- Updated dependencies [3ad82f7]
- Updated dependencies [e16b8d9]
- Updated dependencies [32f93ed]
  - @cotal-ai/workspace@0.142.0
  - @cotal-ai/cli@0.142.0
  - @cotal-ai/core@0.142.0
  - @cotal-ai/runtime@0.142.0
  - @cotal-ai/connector-core@0.142.0
  - @cotal-ai/auth@0.142.0
  - @cotal-ai/delivery@0.142.0
  - @cotal-ai/manager@0.142.0
  - @cotal-ai/seat@0.142.0

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- Updated dependencies [d389b22]
- Updated dependencies [28b2628]
  - @cotal-ai/core@0.141.11
  - @cotal-ai/workspace@0.141.11
  - @cotal-ai/seat@0.141.11
  - @cotal-ai/runtime@0.141.11
  - @cotal-ai/cli@0.141.11
  - @cotal-ai/manager@0.141.11
  - @cotal-ai/delivery@0.141.11
  - @cotal-ai/connector-core@0.141.11
  - @cotal-ai/auth@0.141.11

## 0.141.10

### Patch Changes

- Updated dependencies [392b738]
  - @cotal-ai/workspace@0.141.10
  - @cotal-ai/cli@0.141.10
  - @cotal-ai/auth@0.141.10
  - @cotal-ai/delivery@0.141.10
  - @cotal-ai/manager@0.141.10
  - @cotal-ai/runtime@0.141.10
  - @cotal-ai/connector-core@0.141.10
  - @cotal-ai/core@0.141.10
  - @cotal-ai/seat@0.141.10

## 0.141.9

### Patch Changes

- Updated dependencies [8d5f0d5]
- Updated dependencies [f6ec096]
  - @cotal-ai/core@0.141.9
  - @cotal-ai/workspace@0.141.9
  - @cotal-ai/connector-core@0.141.9
  - @cotal-ai/auth@0.141.9
  - @cotal-ai/cli@0.141.9
  - @cotal-ai/delivery@0.141.9
  - @cotal-ai/manager@0.141.9
  - @cotal-ai/runtime@0.141.9
  - @cotal-ai/seat@0.141.9

## 0.141.8

### Patch Changes

- Updated dependencies [29b229c]
  - @cotal-ai/core@0.141.8
  - @cotal-ai/connector-core@0.141.8
  - @cotal-ai/manager@0.141.8
  - @cotal-ai/auth@0.141.8
  - @cotal-ai/cli@0.141.8
  - @cotal-ai/delivery@0.141.8
  - @cotal-ai/runtime@0.141.8
  - @cotal-ai/workspace@0.141.8
  - @cotal-ai/seat@0.141.8

## 0.141.7

### Patch Changes

- Updated dependencies [03044bd]
  - @cotal-ai/cli@0.141.7
  - @cotal-ai/connector-core@0.141.7
  - @cotal-ai/auth@0.141.7
  - @cotal-ai/delivery@0.141.7
  - @cotal-ai/manager@0.141.7
  - @cotal-ai/runtime@0.141.7
  - @cotal-ai/core@0.141.7
  - @cotal-ai/seat@0.141.7
  - @cotal-ai/workspace@0.141.7

## 0.141.6

### Patch Changes

- Updated dependencies [75d9182]
  - @cotal-ai/cli@0.141.6
  - @cotal-ai/connector-core@0.141.6
  - @cotal-ai/auth@0.141.6
  - @cotal-ai/delivery@0.141.6
  - @cotal-ai/manager@0.141.6
  - @cotal-ai/runtime@0.141.6
  - @cotal-ai/core@0.141.6
  - @cotal-ai/seat@0.141.6
  - @cotal-ai/workspace@0.141.6

## 0.141.5

### Patch Changes

- Updated dependencies [e527ea8]
  - @cotal-ai/delivery@0.141.5
  - @cotal-ai/manager@0.141.5
  - @cotal-ai/connector-core@0.141.5
  - @cotal-ai/auth@0.141.5
  - @cotal-ai/cli@0.141.5
  - @cotal-ai/runtime@0.141.5
  - @cotal-ai/core@0.141.5
  - @cotal-ai/seat@0.141.5
  - @cotal-ai/workspace@0.141.5

## 0.141.4

### Patch Changes

- Updated dependencies [d53d362]
  - @cotal-ai/workspace@0.141.4
  - @cotal-ai/cli@0.141.4
  - @cotal-ai/auth@0.141.4
  - @cotal-ai/delivery@0.141.4
  - @cotal-ai/manager@0.141.4
  - @cotal-ai/runtime@0.141.4
  - @cotal-ai/connector-core@0.141.4
  - @cotal-ai/core@0.141.4
  - @cotal-ai/seat@0.141.4

## 0.141.3

### Patch Changes

- Updated dependencies [a77ee62]
  - @cotal-ai/core@0.141.3
  - @cotal-ai/connector-core@0.141.3
  - @cotal-ai/auth@0.141.3
  - @cotal-ai/cli@0.141.3
  - @cotal-ai/delivery@0.141.3
  - @cotal-ai/manager@0.141.3
  - @cotal-ai/runtime@0.141.3
  - @cotal-ai/workspace@0.141.3
  - @cotal-ai/seat@0.141.3

## 0.141.2

### Patch Changes

- Updated dependencies [2eee225]
  - @cotal-ai/auth@0.141.2
  - @cotal-ai/connector-core@0.141.2
  - @cotal-ai/cli@0.141.2
  - @cotal-ai/manager@0.141.2
  - @cotal-ai/delivery@0.141.2
  - @cotal-ai/runtime@0.141.2
  - @cotal-ai/core@0.141.2
  - @cotal-ai/seat@0.141.2
  - @cotal-ai/workspace@0.141.2

## 0.141.1

### Patch Changes

- Updated dependencies [b7471d0]
  - @cotal-ai/manager@0.141.1
  - @cotal-ai/connector-core@0.141.1
  - @cotal-ai/auth@0.141.1
  - @cotal-ai/cli@0.141.1
  - @cotal-ai/delivery@0.141.1
  - @cotal-ai/runtime@0.141.1
  - @cotal-ai/core@0.141.1
  - @cotal-ai/seat@0.141.1
  - @cotal-ai/workspace@0.141.1

## 0.141.0

### Patch Changes

- Updated dependencies [bacabd0]
  - @cotal-ai/core@0.141.0
  - @cotal-ai/runtime@0.141.0
  - @cotal-ai/manager@0.141.0
  - @cotal-ai/auth@0.141.0
  - @cotal-ai/cli@0.141.0
  - @cotal-ai/workspace@0.141.0
  - @cotal-ai/connector-core@0.141.0
  - @cotal-ai/delivery@0.141.0
  - @cotal-ai/seat@0.141.0

## 0.140.8

### Patch Changes

- Updated dependencies [e477c34]
  - @cotal-ai/core@0.140.8
  - @cotal-ai/connector-core@0.140.8
  - @cotal-ai/auth@0.140.8
  - @cotal-ai/cli@0.140.8
  - @cotal-ai/delivery@0.140.8
  - @cotal-ai/manager@0.140.8
  - @cotal-ai/runtime@0.140.8
  - @cotal-ai/workspace@0.140.8
  - @cotal-ai/seat@0.140.8

## 0.140.7

### Patch Changes

- Updated dependencies [ee13146]
  - @cotal-ai/core@0.140.7
  - @cotal-ai/connector-core@0.140.7
  - @cotal-ai/auth@0.140.7
  - @cotal-ai/cli@0.140.7
  - @cotal-ai/delivery@0.140.7
  - @cotal-ai/manager@0.140.7
  - @cotal-ai/runtime@0.140.7
  - @cotal-ai/workspace@0.140.7
  - @cotal-ai/seat@0.140.7

## 0.140.6

### Patch Changes

- Updated dependencies [b415c78]
  - @cotal-ai/core@0.140.6
  - @cotal-ai/connector-core@0.140.6
  - @cotal-ai/auth@0.140.6
  - @cotal-ai/cli@0.140.6
  - @cotal-ai/delivery@0.140.6
  - @cotal-ai/manager@0.140.6
  - @cotal-ai/runtime@0.140.6
  - @cotal-ai/workspace@0.140.6
  - @cotal-ai/seat@0.140.6

## 0.140.5

### Patch Changes

- Updated dependencies [bcdf7b6]
  - @cotal-ai/core@0.140.5
  - @cotal-ai/workspace@0.140.5
  - @cotal-ai/connector-core@0.140.5
  - @cotal-ai/auth@0.140.5
  - @cotal-ai/cli@0.140.5
  - @cotal-ai/delivery@0.140.5
  - @cotal-ai/manager@0.140.5
  - @cotal-ai/runtime@0.140.5
  - @cotal-ai/seat@0.140.5

## 0.140.4

### Patch Changes

- Updated dependencies [293f937]
  - @cotal-ai/core@0.140.4
  - @cotal-ai/connector-core@0.140.4
  - @cotal-ai/auth@0.140.4
  - @cotal-ai/cli@0.140.4
  - @cotal-ai/delivery@0.140.4
  - @cotal-ai/manager@0.140.4
  - @cotal-ai/runtime@0.140.4
  - @cotal-ai/workspace@0.140.4
  - @cotal-ai/seat@0.140.4

## 0.140.3

### Patch Changes

- Updated dependencies [9cdbfc7]
  - @cotal-ai/delivery@0.140.3
  - @cotal-ai/manager@0.140.3
  - @cotal-ai/connector-core@0.140.3
  - @cotal-ai/auth@0.140.3
  - @cotal-ai/cli@0.140.3
  - @cotal-ai/runtime@0.140.3
  - @cotal-ai/core@0.140.3
  - @cotal-ai/seat@0.140.3
  - @cotal-ai/workspace@0.140.3

## 0.140.2

### Patch Changes

- Updated dependencies [4343432]
  - @cotal-ai/manager@0.140.2
  - @cotal-ai/connector-core@0.140.2
  - @cotal-ai/auth@0.140.2
  - @cotal-ai/cli@0.140.2
  - @cotal-ai/delivery@0.140.2
  - @cotal-ai/runtime@0.140.2
  - @cotal-ai/core@0.140.2
  - @cotal-ai/seat@0.140.2
  - @cotal-ai/workspace@0.140.2

## 0.140.1

### Patch Changes

- Updated dependencies [94c1948]
  - @cotal-ai/auth@0.140.1
  - @cotal-ai/connector-core@0.140.1
  - @cotal-ai/cli@0.140.1
  - @cotal-ai/manager@0.140.1
  - @cotal-ai/delivery@0.140.1
  - @cotal-ai/runtime@0.140.1
  - @cotal-ai/core@0.140.1
  - @cotal-ai/seat@0.140.1
  - @cotal-ai/workspace@0.140.1

## 0.140.0

### Patch Changes

- Updated dependencies [63a7621]
- Updated dependencies [485bbfe]
- Updated dependencies [4da6cf5]
  - @cotal-ai/auth@0.140.0
  - @cotal-ai/core@0.140.0
  - @cotal-ai/cli@0.140.0
  - @cotal-ai/connector-core@0.140.0
  - @cotal-ai/manager@0.140.0
  - @cotal-ai/delivery@0.140.0
  - @cotal-ai/runtime@0.140.0
  - @cotal-ai/workspace@0.140.0
  - @cotal-ai/seat@0.140.0

## 0.139.1

### Patch Changes

- Updated dependencies [bf1ce04]
- Updated dependencies [644f6eb]
- Updated dependencies [053f5b3]
  - @cotal-ai/cli@0.139.1
  - @cotal-ai/core@0.139.1
  - @cotal-ai/seat@0.139.1
  - @cotal-ai/manager@0.139.1
  - @cotal-ai/connector-core@0.139.1
  - @cotal-ai/auth@0.139.1
  - @cotal-ai/delivery@0.139.1
  - @cotal-ai/runtime@0.139.1
  - @cotal-ai/workspace@0.139.1

## 0.139.0

### Patch Changes

- Updated dependencies [6454ee0]
- Updated dependencies [c3d4af4]
  - @cotal-ai/connector-core@0.139.0
  - @cotal-ai/core@0.139.0
  - @cotal-ai/manager@0.139.0
  - @cotal-ai/auth@0.139.0
  - @cotal-ai/cli@0.139.0
  - @cotal-ai/delivery@0.139.0
  - @cotal-ai/runtime@0.139.0
  - @cotal-ai/workspace@0.139.0
  - @cotal-ai/seat@0.139.0

## 0.138.2

### Patch Changes

- Updated dependencies [a2fba68]
- Updated dependencies [cb3cc0e]
  - @cotal-ai/workspace@0.138.2
  - @cotal-ai/manager@0.138.2
  - @cotal-ai/auth@0.138.2
  - @cotal-ai/cli@0.138.2
  - @cotal-ai/delivery@0.138.2
  - @cotal-ai/runtime@0.138.2
  - @cotal-ai/connector-core@0.138.2
  - @cotal-ai/core@0.138.2
  - @cotal-ai/seat@0.138.2

## 0.138.1

### Patch Changes

- Updated dependencies [647defe]
  - @cotal-ai/manager@0.138.1
  - @cotal-ai/connector-core@0.138.1
  - @cotal-ai/auth@0.138.1
  - @cotal-ai/cli@0.138.1
  - @cotal-ai/delivery@0.138.1
  - @cotal-ai/runtime@0.138.1
  - @cotal-ai/core@0.138.1
  - @cotal-ai/seat@0.138.1
  - @cotal-ai/workspace@0.138.1

## 0.138.0

### Patch Changes

- Updated dependencies [534382c]
- Updated dependencies [85f288b]
- Updated dependencies [3473992]
- Updated dependencies [789c904]
  - @cotal-ai/connector-core@0.138.0
  - @cotal-ai/core@0.138.0
  - @cotal-ai/workspace@0.138.0
  - @cotal-ai/cli@0.138.0
  - @cotal-ai/manager@0.138.0
  - @cotal-ai/auth@0.138.0
  - @cotal-ai/delivery@0.138.0
  - @cotal-ai/runtime@0.138.0
  - @cotal-ai/seat@0.138.0

## 0.137.0

### Minor Changes

- d02b40c: Add the desktop daemon app with a tray, device-approval onboarding, daemon-owned space discovery and connection controls. Package the stock CLI with the app, keep login credentials out of the renderer, and refuse npm self-update of a bundled runtime. Add native desktop service and local-control support while preserving Linux ownership and lifetime checks.

### Patch Changes

- Updated dependencies [d02b40c]
  - @cotal-ai/cli@0.137.0
  - @cotal-ai/seat@0.137.0
  - @cotal-ai/manager@0.137.0
  - @cotal-ai/connector-core@0.137.0
  - @cotal-ai/auth@0.137.0
  - @cotal-ai/delivery@0.137.0
  - @cotal-ai/runtime@0.137.0
  - @cotal-ai/core@0.137.0
  - @cotal-ai/workspace@0.137.0

## 0.136.8

### Patch Changes

- @cotal-ai/connector-core@0.136.8
  - @cotal-ai/auth@0.136.8
  - @cotal-ai/cli@0.136.8
  - @cotal-ai/delivery@0.136.8
  - @cotal-ai/manager@0.136.8
  - @cotal-ai/runtime@0.136.8
  - @cotal-ai/core@0.136.8
  - @cotal-ai/seat@0.136.8
  - @cotal-ai/workspace@0.136.8

## 0.136.7

### Patch Changes

- @cotal-ai/manager@0.136.7
  - @cotal-ai/connector-core@0.136.7
  - @cotal-ai/auth@0.136.7
  - @cotal-ai/cli@0.136.7
  - @cotal-ai/delivery@0.136.7
  - @cotal-ai/runtime@0.136.7
  - @cotal-ai/core@0.136.7
  - @cotal-ai/seat@0.136.7
  - @cotal-ai/workspace@0.136.7

## 0.136.6

### Patch Changes

- 2bf3b97: A bare `cotal spawn` in this terminal whose catalog has no default persona, as a Cloud space's has before anything prepared it, now writes the shipped default persona there and launches it, instead of refusing with `TARGET_NOT_FOUND` and naming a `persona create` that rejects that same template. The write is create-only and private; an existing or edited default is launched as it stands, a named or preferred persona that is missing is still refused, and `--dry-run` writes nothing and says the launch would.
- Updated dependencies [2bf3b97]
  - @cotal-ai/cli@0.136.6
  - @cotal-ai/connector-core@0.136.6
  - @cotal-ai/auth@0.136.6
  - @cotal-ai/delivery@0.136.6
  - @cotal-ai/manager@0.136.6
  - @cotal-ai/runtime@0.136.6
  - @cotal-ai/core@0.136.6
  - @cotal-ai/seat@0.136.6
  - @cotal-ai/workspace@0.136.6

## 0.136.5

### Patch Changes

- Updated dependencies [e8003ed]
  - @cotal-ai/core@0.136.5
  - @cotal-ai/connector-core@0.136.5
  - @cotal-ai/auth@0.136.5
  - @cotal-ai/cli@0.136.5
  - @cotal-ai/delivery@0.136.5
  - @cotal-ai/manager@0.136.5
  - @cotal-ai/runtime@0.136.5
  - @cotal-ai/workspace@0.136.5
  - @cotal-ai/seat@0.136.5

## 0.136.4

### Patch Changes

- Updated dependencies [5da69bf]
  - @cotal-ai/auth@0.136.4
  - @cotal-ai/connector-core@0.136.4
  - @cotal-ai/cli@0.136.4
  - @cotal-ai/manager@0.136.4
  - @cotal-ai/delivery@0.136.4
  - @cotal-ai/runtime@0.136.4
  - @cotal-ai/core@0.136.4
  - @cotal-ai/seat@0.136.4
  - @cotal-ai/workspace@0.136.4

## 0.136.3

### Patch Changes

- Updated dependencies [3bbf33c]
  - @cotal-ai/auth@0.136.3
  - @cotal-ai/connector-core@0.136.3
  - @cotal-ai/cli@0.136.3
  - @cotal-ai/manager@0.136.3
  - @cotal-ai/delivery@0.136.3
  - @cotal-ai/runtime@0.136.3
  - @cotal-ai/core@0.136.3
  - @cotal-ai/seat@0.136.3
  - @cotal-ai/workspace@0.136.3

## 0.136.2

### Patch Changes

- Updated dependencies [e0e6506]
  - @cotal-ai/manager@0.136.2
  - @cotal-ai/connector-core@0.136.2
  - @cotal-ai/auth@0.136.2
  - @cotal-ai/cli@0.136.2
  - @cotal-ai/delivery@0.136.2
  - @cotal-ai/runtime@0.136.2
  - @cotal-ai/core@0.136.2
  - @cotal-ai/seat@0.136.2
  - @cotal-ai/workspace@0.136.2

## 0.136.1

### Patch Changes

- @cotal-ai/auth@0.136.1
  - @cotal-ai/runtime@0.136.1
  - @cotal-ai/connector-core@0.136.1
  - @cotal-ai/cli@0.136.1
  - @cotal-ai/manager@0.136.1
  - @cotal-ai/delivery@0.136.1
  - @cotal-ai/core@0.136.1
  - @cotal-ai/seat@0.136.1
  - @cotal-ai/workspace@0.136.1

## 0.136.0

### Patch Changes

- Updated dependencies [f5251ae]
  - @cotal-ai/core@0.136.0
  - @cotal-ai/manager@0.136.0
  - @cotal-ai/connector-core@0.136.0
  - @cotal-ai/auth@0.136.0
  - @cotal-ai/cli@0.136.0
  - @cotal-ai/delivery@0.136.0
  - @cotal-ai/runtime@0.136.0
  - @cotal-ai/workspace@0.136.0
  - @cotal-ai/seat@0.136.0

## 0.135.21

### Patch Changes

- Updated dependencies [a259571]
  - @cotal-ai/core@0.135.21
  - @cotal-ai/connector-core@0.135.21
  - @cotal-ai/auth@0.135.21
  - @cotal-ai/cli@0.135.21
  - @cotal-ai/delivery@0.135.21
  - @cotal-ai/manager@0.135.21
  - @cotal-ai/runtime@0.135.21
  - @cotal-ai/workspace@0.135.21
  - @cotal-ai/seat@0.135.21

## 0.135.20

### Patch Changes

- @cotal-ai/auth@0.135.20
  - @cotal-ai/runtime@0.135.20
  - @cotal-ai/connector-core@0.135.20
  - @cotal-ai/cli@0.135.20
  - @cotal-ai/manager@0.135.20
  - @cotal-ai/delivery@0.135.20
  - @cotal-ai/core@0.135.20
  - @cotal-ai/seat@0.135.20
  - @cotal-ai/workspace@0.135.20

## 0.135.19

### Patch Changes

- @cotal-ai/auth@0.135.19
  - @cotal-ai/runtime@0.135.19
  - @cotal-ai/connector-core@0.135.19
  - @cotal-ai/cli@0.135.19
  - @cotal-ai/manager@0.135.19
  - @cotal-ai/delivery@0.135.19
  - @cotal-ai/core@0.135.19
  - @cotal-ai/seat@0.135.19
  - @cotal-ai/workspace@0.135.19

## 0.135.18

### Patch Changes

- Updated dependencies [f609a37]
  - @cotal-ai/manager@0.135.18
  - @cotal-ai/connector-core@0.135.18
  - @cotal-ai/auth@0.135.18
  - @cotal-ai/cli@0.135.18
  - @cotal-ai/delivery@0.135.18
  - @cotal-ai/runtime@0.135.18
  - @cotal-ai/core@0.135.18
  - @cotal-ai/seat@0.135.18
  - @cotal-ai/workspace@0.135.18

## 0.135.17

### Patch Changes

- Updated dependencies [55e8d0b]
  - @cotal-ai/workspace@0.135.17
  - @cotal-ai/runtime@0.135.17
  - @cotal-ai/auth@0.135.17
  - @cotal-ai/cli@0.135.17
  - @cotal-ai/delivery@0.135.17
  - @cotal-ai/manager@0.135.17
  - @cotal-ai/connector-core@0.135.17
  - @cotal-ai/core@0.135.17
  - @cotal-ai/seat@0.135.17

## 0.135.16

### Patch Changes

- Updated dependencies [9513479]
  - @cotal-ai/cli@0.135.16
  - @cotal-ai/connector-core@0.135.16
  - @cotal-ai/auth@0.135.16
  - @cotal-ai/delivery@0.135.16
  - @cotal-ai/manager@0.135.16
  - @cotal-ai/runtime@0.135.16
  - @cotal-ai/core@0.135.16
  - @cotal-ai/seat@0.135.16
  - @cotal-ai/workspace@0.135.16

## 0.135.15

### Patch Changes

- Updated dependencies [100eb59]
  - @cotal-ai/manager@0.135.15
  - @cotal-ai/connector-core@0.135.15
  - @cotal-ai/auth@0.135.15
  - @cotal-ai/cli@0.135.15
  - @cotal-ai/delivery@0.135.15
  - @cotal-ai/runtime@0.135.15
  - @cotal-ai/core@0.135.15
  - @cotal-ai/seat@0.135.15
  - @cotal-ai/workspace@0.135.15

## 0.135.14

### Patch Changes

- Updated dependencies [e3d3c6e]
  - @cotal-ai/manager@0.135.14
  - @cotal-ai/connector-core@0.135.14
  - @cotal-ai/auth@0.135.14
  - @cotal-ai/cli@0.135.14
  - @cotal-ai/delivery@0.135.14
  - @cotal-ai/runtime@0.135.14
  - @cotal-ai/core@0.135.14
  - @cotal-ai/seat@0.135.14
  - @cotal-ai/workspace@0.135.14

## 0.135.13

### Patch Changes

- Updated dependencies [6eed69f]
  - @cotal-ai/auth@0.135.13
  - @cotal-ai/connector-core@0.135.13
  - @cotal-ai/cli@0.135.13
  - @cotal-ai/manager@0.135.13
  - @cotal-ai/delivery@0.135.13
  - @cotal-ai/runtime@0.135.13
  - @cotal-ai/core@0.135.13
  - @cotal-ai/seat@0.135.13
  - @cotal-ai/workspace@0.135.13

## 0.135.12

### Patch Changes

- @cotal-ai/connector-core@0.135.12
  - @cotal-ai/auth@0.135.12
  - @cotal-ai/cli@0.135.12
  - @cotal-ai/delivery@0.135.12
  - @cotal-ai/manager@0.135.12
  - @cotal-ai/runtime@0.135.12
  - @cotal-ai/core@0.135.12
  - @cotal-ai/seat@0.135.12
  - @cotal-ai/workspace@0.135.12

## 0.135.11

### Patch Changes

- @cotal-ai/connector-core@0.135.11
  - @cotal-ai/auth@0.135.11
  - @cotal-ai/cli@0.135.11
  - @cotal-ai/delivery@0.135.11
  - @cotal-ai/manager@0.135.11
  - @cotal-ai/runtime@0.135.11
  - @cotal-ai/core@0.135.11
  - @cotal-ai/seat@0.135.11
  - @cotal-ai/workspace@0.135.11

## 0.135.10

### Patch Changes

- Updated dependencies [985dbc5]
  - @cotal-ai/core@0.135.10
  - @cotal-ai/auth@0.135.10
  - @cotal-ai/connector-core@0.135.10
  - @cotal-ai/cli@0.135.10
  - @cotal-ai/delivery@0.135.10
  - @cotal-ai/manager@0.135.10
  - @cotal-ai/runtime@0.135.10
  - @cotal-ai/workspace@0.135.10
  - @cotal-ai/seat@0.135.10

## 0.135.9

### Patch Changes

- Updated dependencies [8e12fe0]
  - @cotal-ai/connector-core@0.135.9
  - @cotal-ai/manager@0.135.9
  - @cotal-ai/auth@0.135.9
  - @cotal-ai/cli@0.135.9
  - @cotal-ai/delivery@0.135.9
  - @cotal-ai/runtime@0.135.9
  - @cotal-ai/core@0.135.9
  - @cotal-ai/seat@0.135.9
  - @cotal-ai/workspace@0.135.9

## 0.135.8

### Patch Changes

- Updated dependencies [0c09e47]
  - @cotal-ai/core@0.135.8
  - @cotal-ai/connector-core@0.135.8
  - @cotal-ai/auth@0.135.8
  - @cotal-ai/cli@0.135.8
  - @cotal-ai/delivery@0.135.8
  - @cotal-ai/manager@0.135.8
  - @cotal-ai/runtime@0.135.8
  - @cotal-ai/workspace@0.135.8
  - @cotal-ai/seat@0.135.8

## 0.135.7

### Patch Changes

- Updated dependencies [7b513e1]
- Updated dependencies [bb263b1]
  - @cotal-ai/auth@0.135.7
  - @cotal-ai/core@0.135.7
  - @cotal-ai/connector-core@0.135.7
  - @cotal-ai/cli@0.135.7
  - @cotal-ai/manager@0.135.7
  - @cotal-ai/delivery@0.135.7
  - @cotal-ai/runtime@0.135.7
  - @cotal-ai/workspace@0.135.7
  - @cotal-ai/seat@0.135.7

## 0.135.6

### Patch Changes

- Updated dependencies [65311dd]
  - @cotal-ai/core@0.135.6
  - @cotal-ai/connector-core@0.135.6
  - @cotal-ai/auth@0.135.6
  - @cotal-ai/cli@0.135.6
  - @cotal-ai/delivery@0.135.6
  - @cotal-ai/manager@0.135.6
  - @cotal-ai/runtime@0.135.6
  - @cotal-ai/workspace@0.135.6
  - @cotal-ai/seat@0.135.6

## 0.135.5

### Patch Changes

- @cotal-ai/manager@0.135.5
  - @cotal-ai/connector-core@0.135.5
  - @cotal-ai/auth@0.135.5
  - @cotal-ai/cli@0.135.5
  - @cotal-ai/delivery@0.135.5
  - @cotal-ai/runtime@0.135.5
  - @cotal-ai/core@0.135.5
  - @cotal-ai/seat@0.135.5
  - @cotal-ai/workspace@0.135.5

## 0.135.4

### Patch Changes

- @cotal-ai/manager@0.135.4
  - @cotal-ai/connector-core@0.135.4
  - @cotal-ai/auth@0.135.4
  - @cotal-ai/cli@0.135.4
  - @cotal-ai/delivery@0.135.4
  - @cotal-ai/runtime@0.135.4
  - @cotal-ai/core@0.135.4
  - @cotal-ai/seat@0.135.4
  - @cotal-ai/workspace@0.135.4

## 0.135.3

### Patch Changes

- acf4453: The full `cotal run` list answers from a manager that reaches its broker over a slow link. Before, the manager read every run's record, revocation marker and program one broker round trip at a time. With about 90 runs and 60 ms round trips, that ran past the 25 s budget, and the list failed with `deadline-exceeded`. Rows are now read eight at a time, and each run's marker and program are read together. The same list answers in about 9 s and carries the same rows.
- Updated dependencies [acf4453]
  - @cotal-ai/runtime@0.135.3
  - @cotal-ai/manager@0.135.3
  - @cotal-ai/connector-core@0.135.3
  - @cotal-ai/auth@0.135.3
  - @cotal-ai/cli@0.135.3
  - @cotal-ai/delivery@0.135.3
  - @cotal-ai/core@0.135.3
  - @cotal-ai/seat@0.135.3
  - @cotal-ai/workspace@0.135.3

## 0.135.2

### Patch Changes

- 8eebff8: `cotal ext add` no longer fails with `EEXIST` on `node_modules/.bin` when the new extension installs a bin link that the extensions prefix already has, for example a dependency shared with a seeded connector. Node's `fs.cpSync` refuses to copy a symlink onto an existing one, so the add now removes each link it is about to replace before it promotes the staged install.
- Updated dependencies [8eebff8]
  - @cotal-ai/cli@0.135.2
  - @cotal-ai/connector-core@0.135.2
  - @cotal-ai/auth@0.135.2
  - @cotal-ai/delivery@0.135.2
  - @cotal-ai/manager@0.135.2
  - @cotal-ai/runtime@0.135.2
  - @cotal-ai/core@0.135.2
  - @cotal-ai/seat@0.135.2
  - @cotal-ai/workspace@0.135.2

## 0.135.1

### Patch Changes

- ec531ec: A space catalog entry can now say a space is temporarily unavailable, with `"unavailable": "<reason>"` in place of its registration. The CLI keeps the registration it already holds for that space, and commands for the other spaces in the catalog keep working. A command that targets the unavailable space refuses with `DEPENDENCY_UNAVAILABLE` and the catalog's reason, and `cotal sync` lists it under `unavailable`. Before this, a catalog had to fail as a whole, which stopped commands for every space in it.
- b3b4bf1: The `cotal-ai` package ships the connectors' docs data once instead of once per connector, which cuts the packed tarball from 16.8 MB to 6.7 MB. The seed puts a copy back in every installed connector, and `cotal update` verifies those copies against the shipped one.
- Updated dependencies [ec531ec]
- Updated dependencies [b3b4bf1]
  - @cotal-ai/cli@0.135.1
  - @cotal-ai/workspace@0.135.1
  - @cotal-ai/auth@0.135.1
  - @cotal-ai/delivery@0.135.1
  - @cotal-ai/manager@0.135.1
  - @cotal-ai/runtime@0.135.1
  - @cotal-ai/connector-core@0.135.1
  - @cotal-ai/core@0.135.1
  - @cotal-ai/seat@0.135.1

## 0.135.0

### Patch Changes

- Updated dependencies [a35249d]
- Updated dependencies [21f937e]
- Updated dependencies [67e439b]
- Updated dependencies [e56dc31]
- Updated dependencies [1d8d6c5]
- Updated dependencies [a26360f]
- Updated dependencies [a1e7bc6]
- Updated dependencies [1279537]
- Updated dependencies [b1462d3]
- Updated dependencies [e7fbeb8]
  - @cotal-ai/core@0.135.0
  - @cotal-ai/connector-core@0.135.0
  - @cotal-ai/cli@0.135.0
  - @cotal-ai/manager@0.135.0
  - @cotal-ai/workspace@0.135.0
  - @cotal-ai/seat@0.135.0
  - @cotal-ai/auth@0.135.0
  - @cotal-ai/delivery@0.135.0
  - @cotal-ai/runtime@0.135.0

## 0.134.0

### Patch Changes

- Updated dependencies [8b80ca6]
- Updated dependencies [3b69c52]
- Updated dependencies [4ee7ede]
- Updated dependencies [86de17e]
- Updated dependencies [4272b2e]
- Updated dependencies [136a640]
  - @cotal-ai/connector-core@0.134.0
  - @cotal-ai/auth@0.134.0
  - @cotal-ai/core@0.134.0
  - @cotal-ai/cli@0.134.0
  - @cotal-ai/manager@0.134.0
  - @cotal-ai/delivery@0.134.0
  - @cotal-ai/runtime@0.134.0
  - @cotal-ai/workspace@0.134.0
  - @cotal-ai/seat@0.134.0

## 0.133.13

### Patch Changes

- 67f15b1: Show internal documentation link destinations in terminal output so readers can follow the CLI reference hub. Piped, plain and JSON pages keep their Markdown.
- Updated dependencies [8c15963]
- Updated dependencies [c21c940]
- Updated dependencies [67f15b1]
- Updated dependencies [6fcac9f]
- Updated dependencies [ddd3253]
- Updated dependencies [331f050]
  - @cotal-ai/connector-core@0.133.13
  - @cotal-ai/workspace@0.133.13
  - @cotal-ai/cli@0.133.13
  - @cotal-ai/manager@0.133.13
  - @cotal-ai/auth@0.133.13
  - @cotal-ai/delivery@0.133.13
  - @cotal-ai/runtime@0.133.13
  - @cotal-ai/core@0.133.13
  - @cotal-ai/seat@0.133.13

## 0.133.12

### Patch Changes

- 13499c0: Preserve documentation bookmarks and offline HTTP reference navigation after the MDX migration. Keep executable documentation checks aligned with the split references, validate generated HTTP content on root builds, preserve complete Card destinations, and improve light-mode navigation contrast.
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [e7f6b09]
- Updated dependencies [13499c0]
  - @cotal-ai/connector-core@0.133.12
  - @cotal-ai/cli@0.133.12
  - @cotal-ai/auth@0.133.12
  - @cotal-ai/manager@0.133.12
  - @cotal-ai/delivery@0.133.12
  - @cotal-ai/core@0.133.12
  - @cotal-ai/runtime@0.133.12
  - @cotal-ai/seat@0.133.12
  - @cotal-ai/workspace@0.133.12

## 0.133.11

### Patch Changes

- Updated dependencies [9182cfc]
  - @cotal-ai/connector-core@0.133.11
  - @cotal-ai/manager@0.133.11
  - @cotal-ai/auth@0.133.11
  - @cotal-ai/cli@0.133.11
  - @cotal-ai/delivery@0.133.11
  - @cotal-ai/runtime@0.133.11
  - @cotal-ai/core@0.133.11
  - @cotal-ai/seat@0.133.11
  - @cotal-ai/workspace@0.133.11

## 0.133.10

### Patch Changes

- @cotal-ai/manager@0.133.10
  - @cotal-ai/connector-core@0.133.10
  - @cotal-ai/auth@0.133.10
  - @cotal-ai/cli@0.133.10
  - @cotal-ai/delivery@0.133.10
  - @cotal-ai/runtime@0.133.10
  - @cotal-ai/core@0.133.10
  - @cotal-ai/seat@0.133.10
  - @cotal-ai/workspace@0.133.10

## 0.133.9

### Patch Changes

- Updated dependencies [4bb984c]
- Updated dependencies [2c9a28d]
- Updated dependencies [46d7550]
- Updated dependencies [2e16657]
  - @cotal-ai/cli@0.133.9
  - @cotal-ai/core@0.133.9
  - @cotal-ai/connector-core@0.133.9
  - @cotal-ai/manager@0.133.9
  - @cotal-ai/auth@0.133.9
  - @cotal-ai/delivery@0.133.9
  - @cotal-ai/runtime@0.133.9
  - @cotal-ai/workspace@0.133.9
  - @cotal-ai/seat@0.133.9

## 0.133.8

### Patch Changes

- @cotal-ai/manager@0.133.8
  - @cotal-ai/connector-core@0.133.8
  - @cotal-ai/auth@0.133.8
  - @cotal-ai/cli@0.133.8
  - @cotal-ai/delivery@0.133.8
  - @cotal-ai/runtime@0.133.8
  - @cotal-ai/core@0.133.8
  - @cotal-ai/seat@0.133.8
  - @cotal-ai/workspace@0.133.8

## 0.133.7

### Patch Changes

- Updated dependencies [dd729aa]
- Updated dependencies [55a7597]
  - @cotal-ai/core@0.133.7
  - @cotal-ai/auth@0.133.7
  - @cotal-ai/connector-core@0.133.7
  - @cotal-ai/cli@0.133.7
  - @cotal-ai/delivery@0.133.7
  - @cotal-ai/manager@0.133.7
  - @cotal-ai/runtime@0.133.7
  - @cotal-ai/workspace@0.133.7
  - @cotal-ai/seat@0.133.7

## 0.133.6

### Patch Changes

- Updated dependencies
  - @cotal-ai/connector-core@0.133.6
  - @cotal-ai/manager@0.133.6
  - @cotal-ai/auth@0.133.6
  - @cotal-ai/cli@0.133.6
  - @cotal-ai/delivery@0.133.6
  - @cotal-ai/runtime@0.133.6
  - @cotal-ai/core@0.133.6
  - @cotal-ai/seat@0.133.6
  - @cotal-ai/workspace@0.133.6

## 0.133.5

### Patch Changes

- Updated dependencies [f1f4add]
- Updated dependencies [cb6c6c4]
- Updated dependencies [b7053ec]
- Updated dependencies [42713d5]
- Updated dependencies [18c204c]
- Updated dependencies [9dd94c6]
  - @cotal-ai/manager@0.133.5
  - @cotal-ai/auth@0.133.5
  - @cotal-ai/delivery@0.133.5
  - @cotal-ai/runtime@0.133.5
  - @cotal-ai/core@0.133.5
  - @cotal-ai/connector-core@0.133.5
  - @cotal-ai/cli@0.133.5
  - @cotal-ai/workspace@0.133.5
  - @cotal-ai/seat@0.133.5

## 0.133.4

### Patch Changes

- Updated dependencies [4b483de]
- Updated dependencies [f20091d]
  - @cotal-ai/core@0.133.4
  - @cotal-ai/manager@0.133.4
  - @cotal-ai/auth@0.133.4
  - @cotal-ai/runtime@0.133.4
  - @cotal-ai/connector-core@0.133.4
  - @cotal-ai/cli@0.133.4
  - @cotal-ai/delivery@0.133.4
  - @cotal-ai/workspace@0.133.4
  - @cotal-ai/seat@0.133.4

## 0.133.3

### Patch Changes

- Updated dependencies
- Updated dependencies [ebca602]
- Updated dependencies [22bf7bf]
  - @cotal-ai/connector-core@0.133.3
  - @cotal-ai/cli@0.133.3
  - @cotal-ai/workspace@0.133.3
  - @cotal-ai/manager@0.133.3
  - @cotal-ai/auth@0.133.3
  - @cotal-ai/delivery@0.133.3
  - @cotal-ai/runtime@0.133.3
  - @cotal-ai/core@0.133.3
  - @cotal-ai/seat@0.133.3

## 0.133.2

### Patch Changes

- Updated dependencies [3f005b8]
- Updated dependencies [cb0da93]
- Updated dependencies [6ba609a]
  - @cotal-ai/core@0.133.2
  - @cotal-ai/cli@0.133.2
  - @cotal-ai/connector-core@0.133.2
  - @cotal-ai/workspace@0.133.2
  - @cotal-ai/auth@0.133.2
  - @cotal-ai/delivery@0.133.2
  - @cotal-ai/manager@0.133.2
  - @cotal-ai/runtime@0.133.2
  - @cotal-ai/seat@0.133.2

## 0.133.1

### Patch Changes

- Updated dependencies [ee1b7d4]
- Updated dependencies [a8f140c]
- Updated dependencies [58d76e2]
- Updated dependencies [852ebed]
- Updated dependencies [1804a8a]
- Updated dependencies [b786ccd]
  - @cotal-ai/core@0.133.1
  - @cotal-ai/cli@0.133.1
  - @cotal-ai/manager@0.133.1
  - @cotal-ai/workspace@0.133.1
  - @cotal-ai/connector-core@0.133.1
  - @cotal-ai/auth@0.133.1
  - @cotal-ai/delivery@0.133.1
  - @cotal-ai/runtime@0.133.1
  - @cotal-ai/seat@0.133.1

## 0.133.0

### Patch Changes

- Updated dependencies [1e554e4]
  - @cotal-ai/connector-core@0.133.0
  - @cotal-ai/manager@0.133.0
  - @cotal-ai/auth@0.133.0
  - @cotal-ai/cli@0.133.0
  - @cotal-ai/delivery@0.133.0
  - @cotal-ai/runtime@0.133.0
  - @cotal-ai/core@0.133.0
  - @cotal-ai/seat@0.133.0
  - @cotal-ai/workspace@0.133.0

## 0.132.7

### Patch Changes

- 5a0ac4d: On Node 24, a `cotal` command could print its result and then never exit. This came from a Node bug (nodejs/node#64274): `process.exit()` waits for V8's background compiler threads, and a Maglev or background Sparkplug compile waiting for a garbage collection never finishes. The CLI entry now turns Maglev and background Sparkplug off before anything else loads, as Node 22 does by default. This covers every command and every daemon the binary starts.
- Updated dependencies [ad4a37e]
  - @cotal-ai/core@0.132.7
  - @cotal-ai/connector-core@0.132.7
  - @cotal-ai/auth@0.132.7
  - @cotal-ai/cli@0.132.7
  - @cotal-ai/delivery@0.132.7
  - @cotal-ai/manager@0.132.7
  - @cotal-ai/runtime@0.132.7
  - @cotal-ai/workspace@0.132.7
  - @cotal-ai/seat@0.132.7

## 0.132.6

### Patch Changes

- Updated dependencies [85fdb96]
- Updated dependencies [ade39ed]
  - @cotal-ai/connector-core@0.132.6
  - @cotal-ai/cli@0.132.6
  - @cotal-ai/manager@0.132.6
  - @cotal-ai/auth@0.132.6
  - @cotal-ai/delivery@0.132.6
  - @cotal-ai/runtime@0.132.6
  - @cotal-ai/core@0.132.6
  - @cotal-ai/seat@0.132.6
  - @cotal-ai/workspace@0.132.6

## 0.132.5

### Patch Changes

- Updated dependencies [75e5b4f]
- Updated dependencies [3b7d3d2]
- Updated dependencies [5153a53]
- Updated dependencies [f719f72]
  - @cotal-ai/auth@0.132.5
  - @cotal-ai/cli@0.132.5
  - @cotal-ai/manager@0.132.5
  - @cotal-ai/connector-core@0.132.5
  - @cotal-ai/delivery@0.132.5
  - @cotal-ai/runtime@0.132.5
  - @cotal-ai/core@0.132.5
  - @cotal-ai/seat@0.132.5
  - @cotal-ai/workspace@0.132.5

## 0.132.4

### Patch Changes

- Updated dependencies [c0e9b6f]
- Updated dependencies [e6f80e9]
  - @cotal-ai/workspace@0.132.4
  - @cotal-ai/cli@0.132.4
  - @cotal-ai/auth@0.132.4
  - @cotal-ai/delivery@0.132.4
  - @cotal-ai/manager@0.132.4
  - @cotal-ai/runtime@0.132.4
  - @cotal-ai/connector-core@0.132.4
  - @cotal-ai/core@0.132.4
  - @cotal-ai/seat@0.132.4

## 0.132.3

### Patch Changes

- Updated dependencies [9ef07e1]
- Updated dependencies [5992e23]
- Updated dependencies [35eb67a]
  - @cotal-ai/connector-core@0.132.3
  - @cotal-ai/cli@0.132.3
  - @cotal-ai/core@0.132.3
  - @cotal-ai/manager@0.132.3
  - @cotal-ai/auth@0.132.3
  - @cotal-ai/delivery@0.132.3
  - @cotal-ai/runtime@0.132.3
  - @cotal-ai/workspace@0.132.3
  - @cotal-ai/seat@0.132.3

## 0.132.2

### Patch Changes

- Updated dependencies [c595436]
- Updated dependencies [ebabb1e]
- Updated dependencies [6e0f8d1]
  - @cotal-ai/connector-core@0.132.2
  - @cotal-ai/core@0.132.2
  - @cotal-ai/auth@0.132.2
  - @cotal-ai/manager@0.132.2
  - @cotal-ai/workspace@0.132.2
  - @cotal-ai/cli@0.132.2
  - @cotal-ai/delivery@0.132.2
  - @cotal-ai/runtime@0.132.2
  - @cotal-ai/seat@0.132.2

## 0.132.1

### Patch Changes

- Updated dependencies [4f50669]
  - @cotal-ai/cli@0.132.1
  - @cotal-ai/connector-core@0.132.1
  - @cotal-ai/auth@0.132.1
  - @cotal-ai/delivery@0.132.1
  - @cotal-ai/manager@0.132.1
  - @cotal-ai/runtime@0.132.1
  - @cotal-ai/core@0.132.1
  - @cotal-ai/seat@0.132.1
  - @cotal-ai/workspace@0.132.1

## 0.132.0

### Patch Changes

- Updated dependencies [5b197c0]
- Updated dependencies [7613605]
- Updated dependencies [2f0e7c8]
  - @cotal-ai/workspace@0.132.0
  - @cotal-ai/cli@0.132.0
  - @cotal-ai/auth@0.132.0
  - @cotal-ai/delivery@0.132.0
  - @cotal-ai/manager@0.132.0
  - @cotal-ai/runtime@0.132.0
  - @cotal-ai/connector-core@0.132.0
  - @cotal-ai/core@0.132.0
  - @cotal-ai/seat@0.132.0

## 0.131.6

### Patch Changes

- Updated dependencies [672f4a8]
- Updated dependencies [9de91fb]
  - @cotal-ai/cli@0.131.6
  - @cotal-ai/connector-core@0.131.6
  - @cotal-ai/auth@0.131.6
  - @cotal-ai/delivery@0.131.6
  - @cotal-ai/manager@0.131.6
  - @cotal-ai/runtime@0.131.6
  - @cotal-ai/core@0.131.6
  - @cotal-ai/seat@0.131.6
  - @cotal-ai/workspace@0.131.6

## 0.131.5

### Patch Changes

- Updated dependencies [e78de30]
  - @cotal-ai/core@0.131.5
  - @cotal-ai/connector-core@0.131.5
  - @cotal-ai/auth@0.131.5
  - @cotal-ai/cli@0.131.5
  - @cotal-ai/delivery@0.131.5
  - @cotal-ai/manager@0.131.5
  - @cotal-ai/runtime@0.131.5
  - @cotal-ai/workspace@0.131.5
  - @cotal-ai/seat@0.131.5

## 0.131.4

### Patch Changes

- Updated dependencies [7420d83]
- Updated dependencies [7ec2cd7]
  - @cotal-ai/cli@0.131.4
  - @cotal-ai/connector-core@0.131.4
  - @cotal-ai/auth@0.131.4
  - @cotal-ai/delivery@0.131.4
  - @cotal-ai/manager@0.131.4
  - @cotal-ai/runtime@0.131.4
  - @cotal-ai/core@0.131.4
  - @cotal-ai/seat@0.131.4
  - @cotal-ai/workspace@0.131.4

## 0.131.3

### Patch Changes

- Updated dependencies [d5fbd2f]
- Updated dependencies [087f45c]
  - @cotal-ai/cli@0.131.3
  - @cotal-ai/connector-core@0.131.3
  - @cotal-ai/auth@0.131.3
  - @cotal-ai/delivery@0.131.3
  - @cotal-ai/manager@0.131.3
  - @cotal-ai/runtime@0.131.3
  - @cotal-ai/core@0.131.3
  - @cotal-ai/seat@0.131.3
  - @cotal-ai/workspace@0.131.3

## 0.131.2

### Patch Changes

- Updated dependencies [48f1646]
  - @cotal-ai/delivery@0.131.2
  - @cotal-ai/manager@0.131.2
  - @cotal-ai/connector-core@0.131.2
  - @cotal-ai/auth@0.131.2
  - @cotal-ai/cli@0.131.2
  - @cotal-ai/runtime@0.131.2
  - @cotal-ai/core@0.131.2
  - @cotal-ai/seat@0.131.2
  - @cotal-ai/workspace@0.131.2

## 0.131.1

### Patch Changes

- Updated dependencies [ec53685]
  - @cotal-ai/delivery@0.131.1
  - @cotal-ai/manager@0.131.1
  - @cotal-ai/connector-core@0.131.1
  - @cotal-ai/auth@0.131.1
  - @cotal-ai/cli@0.131.1
  - @cotal-ai/runtime@0.131.1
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
  - @cotal-ai/cli@0.131.0
  - @cotal-ai/connector-core@0.131.0
  - @cotal-ai/auth@0.131.0
  - @cotal-ai/delivery@0.131.0
  - @cotal-ai/manager@0.131.0
  - @cotal-ai/runtime@0.131.0
  - @cotal-ai/seat@0.131.0

## 0.130.2

### Patch Changes

- Updated dependencies [75721a2]
- Updated dependencies [3c422e0]
  - @cotal-ai/cli@0.130.2
  - @cotal-ai/manager@0.130.2
  - @cotal-ai/connector-core@0.130.2
  - @cotal-ai/auth@0.130.2
  - @cotal-ai/delivery@0.130.2
  - @cotal-ai/runtime@0.130.2
  - @cotal-ai/core@0.130.2
  - @cotal-ai/seat@0.130.2
  - @cotal-ai/workspace@0.130.2

## 0.130.1

### Patch Changes

- Updated dependencies [3e057b0]
  - @cotal-ai/connector-core@0.130.1
  - @cotal-ai/manager@0.130.1
  - @cotal-ai/auth@0.130.1
  - @cotal-ai/runtime@0.130.1
  - @cotal-ai/cli@0.130.1
  - @cotal-ai/delivery@0.130.1
  - @cotal-ai/core@0.130.1
  - @cotal-ai/seat@0.130.1
  - @cotal-ai/workspace@0.130.1

## 0.130.0

### Patch Changes

- Updated dependencies [025d175]
- Updated dependencies [27250e3]
  - @cotal-ai/core@0.130.0
  - @cotal-ai/auth@0.130.0
  - @cotal-ai/connector-core@0.130.0
  - @cotal-ai/cli@0.130.0
  - @cotal-ai/delivery@0.130.0
  - @cotal-ai/manager@0.130.0
  - @cotal-ai/runtime@0.130.0
  - @cotal-ai/workspace@0.130.0
  - @cotal-ai/seat@0.130.0

## 0.129.9

### Patch Changes

- Updated dependencies [1a59b0a]
- Updated dependencies [b94f83a]
  - @cotal-ai/core@0.129.9
  - @cotal-ai/workspace@0.129.9
  - @cotal-ai/connector-core@0.129.9
  - @cotal-ai/auth@0.129.9
  - @cotal-ai/cli@0.129.9
  - @cotal-ai/delivery@0.129.9
  - @cotal-ai/manager@0.129.9
  - @cotal-ai/runtime@0.129.9
  - @cotal-ai/seat@0.129.9

## 0.129.8

### Patch Changes

- Updated dependencies [43b7cb9]
  - @cotal-ai/workspace@0.129.8
  - @cotal-ai/auth@0.129.8
  - @cotal-ai/cli@0.129.8
  - @cotal-ai/delivery@0.129.8
  - @cotal-ai/manager@0.129.8
  - @cotal-ai/runtime@0.129.8
  - @cotal-ai/connector-core@0.129.8
  - @cotal-ai/core@0.129.8
  - @cotal-ai/seat@0.129.8

## 0.129.7

### Patch Changes

- Updated dependencies [af7b921]
- Updated dependencies [853005f]
  - @cotal-ai/cli@0.129.7
  - @cotal-ai/workspace@0.129.7
  - @cotal-ai/auth@0.129.7
  - @cotal-ai/delivery@0.129.7
  - @cotal-ai/manager@0.129.7
  - @cotal-ai/runtime@0.129.7
  - @cotal-ai/connector-core@0.129.7
  - @cotal-ai/core@0.129.7
  - @cotal-ai/seat@0.129.7

## 0.129.6

### Patch Changes

- Updated dependencies [e517d72]
  - @cotal-ai/cli@0.129.6
  - @cotal-ai/connector-core@0.129.6
  - @cotal-ai/auth@0.129.6
  - @cotal-ai/delivery@0.129.6
  - @cotal-ai/manager@0.129.6
  - @cotal-ai/runtime@0.129.6
  - @cotal-ai/core@0.129.6
  - @cotal-ai/seat@0.129.6
  - @cotal-ai/workspace@0.129.6

## 0.129.5

### Patch Changes

- Updated dependencies [33bb63f]
- Updated dependencies [1f8b7e8]
  - @cotal-ai/cli@0.129.5
  - @cotal-ai/connector-core@0.129.5
  - @cotal-ai/auth@0.129.5
  - @cotal-ai/delivery@0.129.5
  - @cotal-ai/manager@0.129.5
  - @cotal-ai/runtime@0.129.5
  - @cotal-ai/core@0.129.5
  - @cotal-ai/seat@0.129.5
  - @cotal-ai/workspace@0.129.5

## 0.129.4

### Patch Changes

- Updated dependencies [e48dc5c]
  - @cotal-ai/cli@0.129.4
  - @cotal-ai/connector-core@0.129.4
  - @cotal-ai/auth@0.129.4
  - @cotal-ai/delivery@0.129.4
  - @cotal-ai/manager@0.129.4
  - @cotal-ai/runtime@0.129.4
  - @cotal-ai/core@0.129.4
  - @cotal-ai/seat@0.129.4
  - @cotal-ai/workspace@0.129.4

## 0.129.3

### Patch Changes

- Updated dependencies [d968671]
- Updated dependencies [c6ddccc]
- Updated dependencies [565f465]
  - @cotal-ai/cli@0.129.3
  - @cotal-ai/core@0.129.3
  - @cotal-ai/connector-core@0.129.3
  - @cotal-ai/auth@0.129.3
  - @cotal-ai/delivery@0.129.3
  - @cotal-ai/manager@0.129.3
  - @cotal-ai/runtime@0.129.3
  - @cotal-ai/workspace@0.129.3
  - @cotal-ai/seat@0.129.3

## 0.129.2

### Patch Changes

- Updated dependencies [a407c63]
- Updated dependencies [244387e]
  - @cotal-ai/auth@0.129.2
  - @cotal-ai/cli@0.129.2
  - @cotal-ai/connector-core@0.129.2
  - @cotal-ai/manager@0.129.2
  - @cotal-ai/delivery@0.129.2
  - @cotal-ai/runtime@0.129.2
  - @cotal-ai/core@0.129.2
  - @cotal-ai/seat@0.129.2
  - @cotal-ai/workspace@0.129.2

## 0.129.1

### Patch Changes

- Updated dependencies [4bf8933]
- Updated dependencies [8c3d77f]
  - @cotal-ai/cli@0.129.1
  - @cotal-ai/connector-core@0.129.1
  - @cotal-ai/auth@0.129.1
  - @cotal-ai/delivery@0.129.1
  - @cotal-ai/manager@0.129.1
  - @cotal-ai/runtime@0.129.1
  - @cotal-ai/core@0.129.1
  - @cotal-ai/seat@0.129.1
  - @cotal-ai/workspace@0.129.1

## 0.129.0

### Patch Changes

- Updated dependencies [de421cd]
  - @cotal-ai/cli@0.129.0
  - @cotal-ai/workspace@0.129.0
  - @cotal-ai/auth@0.129.0
  - @cotal-ai/delivery@0.129.0
  - @cotal-ai/manager@0.129.0
  - @cotal-ai/runtime@0.129.0
  - @cotal-ai/connector-core@0.129.0
  - @cotal-ai/core@0.129.0
  - @cotal-ai/seat@0.129.0

## 0.128.7

### Patch Changes

- @cotal-ai/manager@0.128.7
  - @cotal-ai/connector-core@0.128.7
  - @cotal-ai/auth@0.128.7
  - @cotal-ai/cli@0.128.7
  - @cotal-ai/delivery@0.128.7
  - @cotal-ai/runtime@0.128.7
  - @cotal-ai/core@0.128.7
  - @cotal-ai/seat@0.128.7
  - @cotal-ai/workspace@0.128.7

## 0.128.6

### Patch Changes

- Updated dependencies [56b84af]
  - @cotal-ai/manager@0.128.6
  - @cotal-ai/connector-core@0.128.6
  - @cotal-ai/auth@0.128.6
  - @cotal-ai/cli@0.128.6
  - @cotal-ai/delivery@0.128.6
  - @cotal-ai/runtime@0.128.6
  - @cotal-ai/core@0.128.6
  - @cotal-ai/seat@0.128.6
  - @cotal-ai/workspace@0.128.6

## 0.128.5

### Patch Changes

- Updated dependencies [1c86343]
  - @cotal-ai/core@0.128.5
  - @cotal-ai/connector-core@0.128.5
  - @cotal-ai/cli@0.128.5
  - @cotal-ai/auth@0.128.5
  - @cotal-ai/delivery@0.128.5
  - @cotal-ai/manager@0.128.5
  - @cotal-ai/runtime@0.128.5
  - @cotal-ai/workspace@0.128.5
  - @cotal-ai/seat@0.128.5

## 0.128.4

### Patch Changes

- Updated dependencies [4bfbede]
  - @cotal-ai/core@0.128.4
  - @cotal-ai/connector-core@0.128.4
  - @cotal-ai/auth@0.128.4
  - @cotal-ai/cli@0.128.4
  - @cotal-ai/delivery@0.128.4
  - @cotal-ai/manager@0.128.4
  - @cotal-ai/runtime@0.128.4
  - @cotal-ai/workspace@0.128.4
  - @cotal-ai/seat@0.128.4

## 0.128.3

### Patch Changes

- Updated dependencies [76fcf89]
- Updated dependencies [5e19e96]
  - @cotal-ai/workspace@0.128.3
  - @cotal-ai/auth@0.128.3
  - @cotal-ai/delivery@0.128.3
  - @cotal-ai/manager@0.128.3
  - @cotal-ai/cli@0.128.3
  - @cotal-ai/runtime@0.128.3
  - @cotal-ai/connector-core@0.128.3
  - @cotal-ai/core@0.128.3
  - @cotal-ai/seat@0.128.3

## 0.128.2

### Patch Changes

- Updated dependencies [653c0cd]
- Updated dependencies [26a6668]
- Updated dependencies [c8c7f68]
- Updated dependencies [13de45e]
  - @cotal-ai/connector-core@0.128.2
  - @cotal-ai/manager@0.128.2
  - @cotal-ai/auth@0.128.2
  - @cotal-ai/cli@0.128.2
  - @cotal-ai/delivery@0.128.2
  - @cotal-ai/runtime@0.128.2
  - @cotal-ai/core@0.128.2
  - @cotal-ai/seat@0.128.2
  - @cotal-ai/workspace@0.128.2

## 0.128.1

### Patch Changes

- Updated dependencies [00d85b7]
- Updated dependencies [20a5c96]
- Updated dependencies [985519f]
- Updated dependencies [2d4e188]
- Updated dependencies [7b54f38]
  - @cotal-ai/cli@0.128.1
  - @cotal-ai/core@0.128.1
  - @cotal-ai/manager@0.128.1
  - @cotal-ai/connector-core@0.128.1
  - @cotal-ai/auth@0.128.1
  - @cotal-ai/delivery@0.128.1
  - @cotal-ai/runtime@0.128.1
  - @cotal-ai/workspace@0.128.1
  - @cotal-ai/seat@0.128.1

## 0.128.0

### Patch Changes

- Updated dependencies [6f945a2]
- Updated dependencies [75e06da]
- Updated dependencies [1f8bfe5]
- Updated dependencies [1090d9b]
  - @cotal-ai/connector-core@0.128.0
  - @cotal-ai/cli@0.128.0
  - @cotal-ai/workspace@0.128.0
  - @cotal-ai/manager@0.128.0
  - @cotal-ai/auth@0.128.0
  - @cotal-ai/delivery@0.128.0
  - @cotal-ai/runtime@0.128.0
  - @cotal-ai/core@0.128.0
  - @cotal-ai/seat@0.128.0

## 0.127.5

### Patch Changes

- Updated dependencies [6e9e9c0]
- Updated dependencies [ad0e5a1]
- Updated dependencies [580afa4]
  - @cotal-ai/cli@0.127.5
  - @cotal-ai/connector-core@0.127.5
  - @cotal-ai/manager@0.127.5
  - @cotal-ai/auth@0.127.5
  - @cotal-ai/delivery@0.127.5
  - @cotal-ai/runtime@0.127.5
  - @cotal-ai/core@0.127.5
  - @cotal-ai/seat@0.127.5
  - @cotal-ai/workspace@0.127.5

## 0.127.4

### Patch Changes

- Updated dependencies [dd13059]
- Updated dependencies [9d69969]
- Updated dependencies [9dc9bc4]
  - @cotal-ai/cli@0.127.4
  - @cotal-ai/connector-core@0.127.4
  - @cotal-ai/workspace@0.127.4
  - @cotal-ai/manager@0.127.4
  - @cotal-ai/auth@0.127.4
  - @cotal-ai/delivery@0.127.4
  - @cotal-ai/runtime@0.127.4
  - @cotal-ai/core@0.127.4
  - @cotal-ai/seat@0.127.4

## 0.127.3

### Patch Changes

- Updated dependencies [aaa07ab]
- Updated dependencies [5ad71cb]
  - @cotal-ai/cli@0.127.3
  - @cotal-ai/core@0.127.3
  - @cotal-ai/workspace@0.127.3
  - @cotal-ai/delivery@0.127.3
  - @cotal-ai/connector-core@0.127.3
  - @cotal-ai/auth@0.127.3
  - @cotal-ai/manager@0.127.3
  - @cotal-ai/runtime@0.127.3
  - @cotal-ai/seat@0.127.3

## 0.127.2

### Patch Changes

- Updated dependencies [373d479]
- Updated dependencies [f97b910]
  - @cotal-ai/cli@0.127.2
  - @cotal-ai/manager@0.127.2
  - @cotal-ai/connector-core@0.127.2
  - @cotal-ai/auth@0.127.2
  - @cotal-ai/delivery@0.127.2
  - @cotal-ai/runtime@0.127.2
  - @cotal-ai/core@0.127.2
  - @cotal-ai/seat@0.127.2
  - @cotal-ai/workspace@0.127.2

## 0.127.1

### Patch Changes

- Updated dependencies [b6c79ff]
- Updated dependencies [388ba4d]
- Updated dependencies [beade82]
  - @cotal-ai/cli@0.127.1
  - @cotal-ai/connector-core@0.127.1
  - @cotal-ai/core@0.127.1
  - @cotal-ai/manager@0.127.1
  - @cotal-ai/auth@0.127.1
  - @cotal-ai/delivery@0.127.1
  - @cotal-ai/runtime@0.127.1
  - @cotal-ai/workspace@0.127.1
  - @cotal-ai/seat@0.127.1

## 0.127.0

### Patch Changes

- Updated dependencies [e72bd0d]
- Updated dependencies [53fbd95]
  - @cotal-ai/cli@0.127.0
  - @cotal-ai/connector-core@0.127.0
  - @cotal-ai/core@0.127.0
  - @cotal-ai/runtime@0.127.0
  - @cotal-ai/manager@0.127.0
  - @cotal-ai/auth@0.127.0
  - @cotal-ai/delivery@0.127.0
  - @cotal-ai/workspace@0.127.0
  - @cotal-ai/seat@0.127.0

## 0.126.3

### Patch Changes

- Updated dependencies [2fc0acc]
  - @cotal-ai/cli@0.126.3
  - @cotal-ai/connector-core@0.126.3
  - @cotal-ai/auth@0.126.3
  - @cotal-ai/delivery@0.126.3
  - @cotal-ai/manager@0.126.3
  - @cotal-ai/runtime@0.126.3
  - @cotal-ai/core@0.126.3
  - @cotal-ai/seat@0.126.3
  - @cotal-ai/workspace@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies [96b964f]
- Updated dependencies [566b08f]
  - @cotal-ai/connector-core@0.126.2
  - @cotal-ai/workspace@0.126.2
  - @cotal-ai/cli@0.126.2
  - @cotal-ai/manager@0.126.2
  - @cotal-ai/auth@0.126.2
  - @cotal-ai/delivery@0.126.2
  - @cotal-ai/runtime@0.126.2
  - @cotal-ai/core@0.126.2
  - @cotal-ai/seat@0.126.2

## 0.126.1

### Patch Changes

- Updated dependencies [0457fab]
- Updated dependencies [efcfaff]
  - @cotal-ai/cli@0.126.1
  - @cotal-ai/connector-core@0.126.1
  - @cotal-ai/auth@0.126.1
  - @cotal-ai/delivery@0.126.1
  - @cotal-ai/manager@0.126.1
  - @cotal-ai/runtime@0.126.1
  - @cotal-ai/core@0.126.1
  - @cotal-ai/seat@0.126.1
  - @cotal-ai/workspace@0.126.1

## 0.126.0

### Patch Changes

- Updated dependencies [6481f8b]
  - @cotal-ai/workspace@0.126.0
  - @cotal-ai/manager@0.126.0
  - @cotal-ai/auth@0.126.0
  - @cotal-ai/cli@0.126.0
  - @cotal-ai/delivery@0.126.0
  - @cotal-ai/runtime@0.126.0
  - @cotal-ai/connector-core@0.126.0
  - @cotal-ai/core@0.126.0
  - @cotal-ai/seat@0.126.0

## 0.125.0

### Patch Changes

- Updated dependencies [bd39e93]
- Updated dependencies [b2413e2]
  - @cotal-ai/manager@0.125.0
  - @cotal-ai/core@0.125.0
  - @cotal-ai/connector-core@0.125.0
  - @cotal-ai/auth@0.125.0
  - @cotal-ai/cli@0.125.0
  - @cotal-ai/delivery@0.125.0
  - @cotal-ai/runtime@0.125.0
  - @cotal-ai/workspace@0.125.0
  - @cotal-ai/seat@0.125.0

## 0.124.3

### Patch Changes

- Updated dependencies [c071b0f]
- Updated dependencies [29db3c3]
- Updated dependencies [30ef8cb]
- Updated dependencies [3f408a6]
  - @cotal-ai/cli@0.124.3
  - @cotal-ai/connector-core@0.124.3
  - @cotal-ai/auth@0.124.3
  - @cotal-ai/delivery@0.124.3
  - @cotal-ai/manager@0.124.3
  - @cotal-ai/runtime@0.124.3
  - @cotal-ai/core@0.124.3
  - @cotal-ai/seat@0.124.3
  - @cotal-ai/workspace@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies [05eba85]
- Updated dependencies [6006c39]
- Updated dependencies [8293bb2]
  - @cotal-ai/workspace@0.124.2
  - @cotal-ai/cli@0.124.2
  - @cotal-ai/auth@0.124.2
  - @cotal-ai/delivery@0.124.2
  - @cotal-ai/manager@0.124.2
  - @cotal-ai/runtime@0.124.2
  - @cotal-ai/connector-core@0.124.2
  - @cotal-ai/core@0.124.2
  - @cotal-ai/seat@0.124.2

## 0.124.1

### Patch Changes

- Updated dependencies [54e7a3b]
  - @cotal-ai/cli@0.124.1
  - @cotal-ai/connector-core@0.124.1
  - @cotal-ai/auth@0.124.1
  - @cotal-ai/delivery@0.124.1
  - @cotal-ai/manager@0.124.1
  - @cotal-ai/runtime@0.124.1
  - @cotal-ai/core@0.124.1
  - @cotal-ai/seat@0.124.1
  - @cotal-ai/workspace@0.124.1

## 0.124.0

### Patch Changes

- Updated dependencies [4529529]
- Updated dependencies [d85b6df]
  - @cotal-ai/connector-core@0.124.0
  - @cotal-ai/cli@0.124.0
  - @cotal-ai/manager@0.124.0
  - @cotal-ai/auth@0.124.0
  - @cotal-ai/delivery@0.124.0
  - @cotal-ai/runtime@0.124.0
  - @cotal-ai/core@0.124.0
  - @cotal-ai/seat@0.124.0
  - @cotal-ai/workspace@0.124.0

## 0.123.0

### Patch Changes

- Updated dependencies [f23cb6f]
  - @cotal-ai/auth@0.123.0
  - @cotal-ai/connector-core@0.123.0
  - @cotal-ai/cli@0.123.0
  - @cotal-ai/manager@0.123.0
  - @cotal-ai/delivery@0.123.0
  - @cotal-ai/runtime@0.123.0
  - @cotal-ai/core@0.123.0
  - @cotal-ai/seat@0.123.0
  - @cotal-ai/workspace@0.123.0

## 0.122.0

### Patch Changes

- Updated dependencies [b318ddd]
- Updated dependencies [2d853b3]
  - @cotal-ai/core@0.122.0
  - @cotal-ai/auth@0.122.0
  - @cotal-ai/cli@0.122.0
  - @cotal-ai/connector-core@0.122.0
  - @cotal-ai/delivery@0.122.0
  - @cotal-ai/manager@0.122.0
  - @cotal-ai/runtime@0.122.0
  - @cotal-ai/workspace@0.122.0
  - @cotal-ai/seat@0.122.0

## 0.121.7

### Patch Changes

- Updated dependencies [bfa1f40]
- Updated dependencies [05ecb0d]
- Updated dependencies [b06f3c8]
- Updated dependencies [912de5d]
  - @cotal-ai/cli@0.121.7
  - @cotal-ai/core@0.121.7
  - @cotal-ai/auth@0.121.7
  - @cotal-ai/manager@0.121.7
  - @cotal-ai/delivery@0.121.7
  - @cotal-ai/connector-core@0.121.7
  - @cotal-ai/runtime@0.121.7
  - @cotal-ai/workspace@0.121.7
  - @cotal-ai/seat@0.121.7

## 0.121.6

### Patch Changes

- Updated dependencies [b74d18e]
  - @cotal-ai/connector-core@0.121.6
  - @cotal-ai/manager@0.121.6
  - @cotal-ai/auth@0.121.6
  - @cotal-ai/cli@0.121.6
  - @cotal-ai/delivery@0.121.6
  - @cotal-ai/runtime@0.121.6
  - @cotal-ai/core@0.121.6
  - @cotal-ai/seat@0.121.6
  - @cotal-ai/workspace@0.121.6

## 0.121.5

### Patch Changes

- Updated dependencies [d8ad20c]
- Updated dependencies [459e998]
- Updated dependencies [339a92e]
- Updated dependencies [9aec92a]
- Updated dependencies [f21caf2]
  - @cotal-ai/auth@0.121.5
  - @cotal-ai/delivery@0.121.5
  - @cotal-ai/connector-core@0.121.5
  - @cotal-ai/runtime@0.121.5
  - @cotal-ai/cli@0.121.5
  - @cotal-ai/manager@0.121.5
  - @cotal-ai/core@0.121.5
  - @cotal-ai/seat@0.121.5
  - @cotal-ai/workspace@0.121.5

## 0.121.4

### Patch Changes

- Updated dependencies [429586a]
- Updated dependencies [672725a]
  - @cotal-ai/delivery@0.121.4
  - @cotal-ai/workspace@0.121.4
  - @cotal-ai/cli@0.121.4
  - @cotal-ai/auth@0.121.4
  - @cotal-ai/manager@0.121.4
  - @cotal-ai/runtime@0.121.4
  - @cotal-ai/connector-core@0.121.4
  - @cotal-ai/core@0.121.4
  - @cotal-ai/seat@0.121.4

## 0.121.3

### Patch Changes

- 36f7d62: Keep a broker that an earlier release started stoppable after an upgrade. Each instance record pins its adapter's declaration, and every control path compared that digest exactly, so a release that changed the built-in broker's declaration, even one option description as 0.121.1 did, left brokers started by 0.121.0 or 0.120.2 refusing `cotal service stop`, `cotal service logs` and `cotal down` (CONFLICT, "the selected broker pins another definition, adapter revision or stop policy") while they kept running. `cotal up` then refused to start such a stack again. A built-in or `@cotal-ai/*` adapter's instance now stays controllable while it names the same provider and runs under the stop policy that adapter declares now. A third-party adapter's instances still need their recorded version and declaration.
- Updated dependencies [a90d7ba]
- Updated dependencies [fe38cbd]
- Updated dependencies [9732c12]
- Updated dependencies [479895c]
- Updated dependencies [baf9576]
- Updated dependencies [98c69c7]
- Updated dependencies [6990d29]
- Updated dependencies [9c09cc5]
- Updated dependencies [a77ac87]
- Updated dependencies [0744bd0]
- Updated dependencies [43e67ec]
- Updated dependencies [a8404e4]
- Updated dependencies [36f7d62]
- Updated dependencies [d189272]
- Updated dependencies [0c44f1a]
  - @cotal-ai/cli@0.121.3
  - @cotal-ai/workspace@0.121.3
  - @cotal-ai/core@0.121.3
  - @cotal-ai/connector-core@0.121.3
  - @cotal-ai/auth@0.121.3
  - @cotal-ai/manager@0.121.3
  - @cotal-ai/seat@0.121.3
  - @cotal-ai/delivery@0.121.3
  - @cotal-ai/runtime@0.121.3

## 0.121.2

### Patch Changes

- 1446ee9: Report a remote signed-in user's current read, post, direct-message and capability grant in `cotal whoami`. The stock issuer returns the authoritative grant beside each fresh bearer, while unavailable, refused and older issuers remain unknown instead of being inferred from the token or a successful exchange.
- Updated dependencies [9ff8f5a]
- Updated dependencies [c30a662]
- Updated dependencies [9ff8f5a]
- Updated dependencies [af4b631]
- Updated dependencies [3d07896]
- Updated dependencies [b02da28]
- Updated dependencies [1446ee9]
- Updated dependencies [069204b]
- Updated dependencies [7401742]
- Updated dependencies [d98674a]
- Updated dependencies [f450bfe]
- Updated dependencies [ee93749]
  - @cotal-ai/cli@0.121.2
  - @cotal-ai/manager@0.121.2
  - @cotal-ai/connector-core@0.121.2
  - @cotal-ai/core@0.121.2
  - @cotal-ai/auth@0.121.2
  - @cotal-ai/workspace@0.121.2
  - @cotal-ai/runtime@0.121.2
  - @cotal-ai/delivery@0.121.2
  - @cotal-ai/seat@0.121.2

## 0.121.1

### Patch Changes

- Updated dependencies [44ff795]
- Updated dependencies [44ff795]
- Updated dependencies [44ff795]
  - @cotal-ai/cli@0.121.1
  - @cotal-ai/workspace@0.121.1
  - @cotal-ai/auth@0.121.1
  - @cotal-ai/delivery@0.121.1
  - @cotal-ai/manager@0.121.1
  - @cotal-ai/runtime@0.121.1
  - @cotal-ai/connector-core@0.121.1
  - @cotal-ai/core@0.121.1
  - @cotal-ai/seat@0.121.1

## 0.121.0

### Patch Changes

- 6d557ce: A help usage whose bracketed group is wider than the terminal starts that group on the line before it when its opening piece fits there, so `cotal help daemon` starts `cotal daemon <setup|status|...` and `cotal help service-endpoint` starts `cotal service-endpoint <approve <proposalId> |`, where `cotal` sat alone on the first usage line. The same applies to `auth`, `run`, `team`, `manager`, `service`, `endpoint`, `channel`, `send` and `watch` at the widths where their group wraps. The `service-endpoint callers` example's note is now "list who may call it", so each `service-endpoint` example fits one 80-column line with its note.
- Updated dependencies [539997b]
- Updated dependencies [5d01ea1]
- Updated dependencies [6d557ce]
  - @cotal-ai/cli@0.121.0
  - @cotal-ai/core@0.121.0
  - @cotal-ai/workspace@0.121.0
  - @cotal-ai/auth@0.121.0
  - @cotal-ai/connector-core@0.121.0
  - @cotal-ai/delivery@0.121.0
  - @cotal-ai/manager@0.121.0
  - @cotal-ai/runtime@0.121.0
  - @cotal-ai/seat@0.121.0

## 0.120.2

### Patch Changes

- d6bf008: `cotal docs --search` on a terminal now draws each hit as `cotal docs <page>` draws its page: a paragraph is joined before it wraps, so a span in backticks that crosses a line break in the page's source stays whole, and lines are no longer ragged. A code block keeps its lines without its fence marks, a list item or table keeps its own lines, and the hit's heading is its title. `--plain` wraps the same text. At 80 columns `cotal docs --search manager` broke `` `cotal service show manager` `` after `cotal`, at 120 columns too.
- Updated dependencies [8b12675]
- Updated dependencies [0bb0ef4]
- Updated dependencies [bf946f3]
  - @cotal-ai/auth@0.120.2
  - @cotal-ai/connector-core@0.120.2
  - @cotal-ai/cli@0.120.2
  - @cotal-ai/manager@0.120.2
  - @cotal-ai/delivery@0.120.2
  - @cotal-ai/runtime@0.120.2
  - @cotal-ai/core@0.120.2
  - @cotal-ai/seat@0.120.2
  - @cotal-ai/workspace@0.120.2

## 0.120.1

### Patch Changes

- bba020c: `cotal daemon serve` refused for a socket with the recorded device and inode numbers that another process answers on now says that process is listening at that path and the daemon does not start until it releases it, and Next names `ss -xlp` and `fuser <path>` to find it. Next used to say to run `cotal daemon status`, which gives neither outcome it described. The same `serve` run again now says the lock record names no socket because a clean stop or a refused `serve` clears it, instead of calling the socket one this daemon home never published. `cotal daemon status` refused `PEER_NOT_LOCK_OWNER` or `SOCKET_WRONG_MODE` now gives a step to take: find the process listening at the socket with `ss -xlp`, and run the command with that daemon's `COTAL_HOME` or stop the process and start the daemon with `cotal daemon serve`.
- Updated dependencies [a49bee6]
- Updated dependencies [56e4520]
- Updated dependencies [e2f30c6]
- Updated dependencies [bba020c]
  - @cotal-ai/connector-core@0.120.1
  - @cotal-ai/manager@0.120.1
  - @cotal-ai/cli@0.120.1
  - @cotal-ai/auth@0.120.1
  - @cotal-ai/delivery@0.120.1
  - @cotal-ai/runtime@0.120.1
  - @cotal-ai/core@0.120.1
  - @cotal-ai/seat@0.120.1
  - @cotal-ai/workspace@0.120.1

## 0.120.0

### Patch Changes

- Updated dependencies [6783b9c]
  - @cotal-ai/auth@0.120.0
  - @cotal-ai/connector-core@0.120.0
  - @cotal-ai/cli@0.120.0
  - @cotal-ai/manager@0.120.0
  - @cotal-ai/delivery@0.120.0
  - @cotal-ai/runtime@0.120.0
  - @cotal-ai/core@0.120.0
  - @cotal-ai/seat@0.120.0
  - @cotal-ai/workspace@0.120.0

## 0.119.5

### Patch Changes

- Updated dependencies [8f7d6dd]
  - @cotal-ai/core@0.119.5
  - @cotal-ai/connector-core@0.119.5
  - @cotal-ai/auth@0.119.5
  - @cotal-ai/cli@0.119.5
  - @cotal-ai/delivery@0.119.5
  - @cotal-ai/manager@0.119.5
  - @cotal-ai/runtime@0.119.5
  - @cotal-ai/workspace@0.119.5
  - @cotal-ai/seat@0.119.5

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.
- Updated dependencies [ed5c23f]
- Updated dependencies [ed5c23f]
  - @cotal-ai/workspace@0.119.4
  - @cotal-ai/auth@0.119.4
  - @cotal-ai/cli@0.119.4
  - @cotal-ai/connector-core@0.119.4
  - @cotal-ai/core@0.119.4
  - @cotal-ai/delivery@0.119.4
  - @cotal-ai/manager@0.119.4
  - @cotal-ai/runtime@0.119.4
  - @cotal-ai/seat@0.119.4

## 0.119.3

### Patch Changes

- Updated dependencies [8866e1e]
  - @cotal-ai/core@0.119.3
  - @cotal-ai/connector-core@0.119.3
  - @cotal-ai/cli@0.119.3
  - @cotal-ai/auth@0.119.3
  - @cotal-ai/manager@0.119.3
  - @cotal-ai/runtime@0.119.3
  - @cotal-ai/delivery@0.119.3
  - @cotal-ai/workspace@0.119.3
  - @cotal-ai/seat@0.119.3

## 0.119.2

### Patch Changes

- b02acfc: `cotal daemon serve` no longer removes a live socket that another process bound at its path after a crash. A filesystem such as ext4 can give that socket the dead daemon's inode number, which the recovery matched alone. `serve` now removes the dead daemon's socket only when a connect to it is refused, and otherwise refuses `CONFLICT` (`ALREADY_RUNNING`) and leaves the socket in place.
- Updated dependencies [4c61283]
- Updated dependencies [c7f80a1]
- Updated dependencies [068cecc]
  - @cotal-ai/workspace@0.119.2
  - @cotal-ai/cli@0.119.2
  - @cotal-ai/manager@0.119.2
  - @cotal-ai/delivery@0.119.2
  - @cotal-ai/auth@0.119.2
  - @cotal-ai/runtime@0.119.2
  - @cotal-ai/connector-core@0.119.2
  - @cotal-ai/core@0.119.2
  - @cotal-ai/seat@0.119.2

## 0.119.1

### Patch Changes

- 846d91e: `cotal daemon` lines now name commands in backticks, so a Next or message wraps each command whole and `--json` carries the same text. `cotal daemon serve` prints one ready line, `daemon ready at <socket>`, on stdout; the duplicate `daemon: ready at` line on stderr is gone. `cotal daemon install`, `--dry-run` included, names what it read when it refuses outside a logged-in session: `USER` and `LOGNAME` when neither names a user, and `systemctl --user show-environment` when the user manager does not answer. Each refusal now has a Next. `cotal service install` gives the same user-manager refusal.
- f57bc1f: Redirecting stderr no longer leaves ANSI color in the file. Color under `auto` was decided by stdout alone, so `cotal spawn 2>err.txt` on a terminal wrote `Mesh:` headings and `✗` refusals to `err.txt` with their color codes, and `cotal spawn >out.txt` left the refusal on the terminal uncolored. Each stream is now colored only when it is a terminal, so a pipe or redirect of either stream is plain text. Reports, help, warnings and failure reports take their color from the stream they are written to, as do most error lines. Some other lines a command writes directly, such as progress notes, are colored only when stdout and stderr are both terminals. `always`, `never`, `--no-color`, `NO_COLOR`, `FORCE_COLOR` and `TERM=dumb` keep their meaning for both streams.
- Updated dependencies [846d91e]
- Updated dependencies [7c52767]
- Updated dependencies [f57bc1f]
- Updated dependencies [a3b8311]
- Updated dependencies [9f32677]
- Updated dependencies [3431be6]
  - @cotal-ai/cli@0.119.1
  - @cotal-ai/workspace@0.119.1
  - @cotal-ai/runtime@0.119.1
  - @cotal-ai/manager@0.119.1
  - @cotal-ai/auth@0.119.1
  - @cotal-ai/core@0.119.1
  - @cotal-ai/connector-core@0.119.1
  - @cotal-ai/delivery@0.119.1
  - @cotal-ai/seat@0.119.1

## 0.119.0

### Minor Changes

- b51b4e1: Add `cotal daemon setup`, one command that connects a headless machine to a space.
  
  It installs the daemon as a systemd user service, waits for it to answer, signs it in by device code when it is not signed in already, asks the space to register it, and connects it once the space owner approves. No local browser is needed anywhere on that path: the sign-in prints an approval link and code to open on another device. It prints one plain line per stage to stderr, so `--json` still writes one document on stdout.
  
  Every stage is skipped when it is already done, so running it again after an interruption continues rather than starting over. `--wait <seconds>` bounds the wait for the owner's approval, 900 by default, and `--wait 0` reports what it reached. A wait that runs out is a partial that says the service is installed and the registration is sent, so a rerun continues. An answer that cannot improve is a refusal carrying the space's own reason, and the connection stage is never reached. Only a connected machine exits 0.
  
  A daemon already answering while no installed unit is recorded for it refuses `CONFLICT` (`RUNNING_WITHOUT_UNIT`), because installing then would start a second daemon that the lifetime lock refuses and the running one is not a persistent service. Pausing, renaming and disconnecting stay their own commands.

### Patch Changes

- Updated dependencies [ba731fe]
  - @cotal-ai/workspace@0.119.0
  - @cotal-ai/cli@0.119.0
  - @cotal-ai/manager@0.119.0
  - @cotal-ai/auth@0.119.0
  - @cotal-ai/delivery@0.119.0
  - @cotal-ai/runtime@0.119.0
  - @cotal-ai/connector-core@0.119.0
  - @cotal-ai/core@0.119.0
  - @cotal-ai/seat@0.119.0

## 0.118.3

### Patch Changes

- Updated dependencies [5f3bfd8]
- Updated dependencies [e9b85f5]
  - @cotal-ai/cli@0.118.3
  - @cotal-ai/auth@0.118.3
  - @cotal-ai/manager@0.118.3
  - @cotal-ai/connector-core@0.118.3
  - @cotal-ai/delivery@0.118.3
  - @cotal-ai/runtime@0.118.3
  - @cotal-ai/core@0.118.3
  - @cotal-ai/seat@0.118.3
  - @cotal-ai/workspace@0.118.3

## 0.118.2

### Patch Changes

- Updated dependencies [02b7703]
  - @cotal-ai/manager@0.118.2
  - @cotal-ai/cli@0.118.2
  - @cotal-ai/connector-core@0.118.2
  - @cotal-ai/auth@0.118.2
  - @cotal-ai/delivery@0.118.2
  - @cotal-ai/runtime@0.118.2
  - @cotal-ai/core@0.118.2
  - @cotal-ai/seat@0.118.2
  - @cotal-ai/workspace@0.118.2

## 0.118.1

### Patch Changes

- Updated dependencies [6a634a6]
  - @cotal-ai/connector-core@0.118.1
  - @cotal-ai/manager@0.118.1
  - @cotal-ai/auth@0.118.1
  - @cotal-ai/cli@0.118.1
  - @cotal-ai/delivery@0.118.1
  - @cotal-ai/runtime@0.118.1
  - @cotal-ai/core@0.118.1
  - @cotal-ai/seat@0.118.1
  - @cotal-ai/workspace@0.118.1

## 0.118.0

### Minor Changes

- 6b262cf: Install the Linux machine daemon as a systemd user service, and let a restarted daemon come back by itself.
  
  `cotal daemon install` writes one systemd user unit, enables linger for the invoking user and starts it. The unit starts at login and restarts the daemon when it dies. `cotal daemon uninstall` stops it, disables autostart and removes the unit it recorded. Both take `--dry-run`, and a linger that cannot be enabled fails the install rather than leaving a service that stops at logout.
  
  Both daemon forms now hold one kernel `flock` lifetime lock, the default daemon's at `<COTAL_HOME>/daemon/daemon.lock`. The kernel releases it when the holder dies, so a start knows its predecessor is gone without judging a recorded pid. The lock record names the socket its holder published by device and inode, and a start removes that socket and no other: a socket the record does not name, or one that appears after a clean shutdown, is refused and left in place. A crashed daemon no longer needs an operator to remove its socket before it can start again.
  
  A service connection the space accepted is recorded per space, and a starting daemon connects every space it holds a record for, so the connections a daemon held before a crash come back with nothing to run. `service-disconnect` removes that record, so an explicit disconnect outlives a restart.
  
  `@cotal-ai/seat` exports `flockExclusiveNb`, an exclusive non-blocking `flock(2)` added to the Linux native helper it already ships. `@cotal-ai/cli` exports the owned systemd user-unit primitives the daemon's install reuses, so there is one mechanism for writing and registering this CLI's units.

### Patch Changes

- Updated dependencies [6b262cf]
  - @cotal-ai/cli@0.118.0
  - @cotal-ai/seat@0.118.0
  - @cotal-ai/manager@0.118.0
  - @cotal-ai/connector-core@0.118.0
  - @cotal-ai/auth@0.118.0
  - @cotal-ai/delivery@0.118.0
  - @cotal-ai/runtime@0.118.0
  - @cotal-ai/core@0.118.0
  - @cotal-ai/workspace@0.118.0

## 0.117.1

### Patch Changes

- Updated dependencies [9da7566]
  - @cotal-ai/manager@0.117.1
  - @cotal-ai/connector-core@0.117.1
  - @cotal-ai/auth@0.117.1
  - @cotal-ai/cli@0.117.1
  - @cotal-ai/delivery@0.117.1
  - @cotal-ai/runtime@0.117.1
  - @cotal-ai/core@0.117.1
  - @cotal-ai/seat@0.117.1
  - @cotal-ai/workspace@0.117.1

## 0.117.0

### Patch Changes

- Updated dependencies [c93dded]
- Updated dependencies [ebb59ca]
  - @cotal-ai/core@0.117.0
  - @cotal-ai/connector-core@0.117.0
  - @cotal-ai/cli@0.117.0
  - @cotal-ai/auth@0.117.0
  - @cotal-ai/delivery@0.117.0
  - @cotal-ai/manager@0.117.0
  - @cotal-ai/runtime@0.117.0
  - @cotal-ai/workspace@0.117.0
  - @cotal-ai/seat@0.117.0

## 0.116.5

### Patch Changes

- Updated dependencies [e9edf03]
  - @cotal-ai/workspace@0.116.5
  - @cotal-ai/manager@0.116.5
  - @cotal-ai/auth@0.116.5
  - @cotal-ai/cli@0.116.5
  - @cotal-ai/delivery@0.116.5
  - @cotal-ai/runtime@0.116.5
  - @cotal-ai/connector-core@0.116.5
  - @cotal-ai/core@0.116.5
  - @cotal-ai/seat@0.116.5

## 0.116.4

### Patch Changes

- Updated dependencies [afe50e7]
- Updated dependencies [afcfc54]
  - @cotal-ai/manager@0.116.4
  - @cotal-ai/cli@0.116.4
  - @cotal-ai/workspace@0.116.4
  - @cotal-ai/auth@0.116.4
  - @cotal-ai/delivery@0.116.4
  - @cotal-ai/runtime@0.116.4
  - @cotal-ai/connector-core@0.116.4
  - @cotal-ai/core@0.116.4
  - @cotal-ai/seat@0.116.4

## 0.116.3

### Patch Changes

- Updated dependencies [ed72118]
- Updated dependencies [1819877]
  - @cotal-ai/workspace@0.116.3
  - @cotal-ai/core@0.116.3
  - @cotal-ai/connector-core@0.116.3
  - @cotal-ai/auth@0.116.3
  - @cotal-ai/cli@0.116.3
  - @cotal-ai/delivery@0.116.3
  - @cotal-ai/manager@0.116.3
  - @cotal-ai/runtime@0.116.3
  - @cotal-ai/seat@0.116.3

## 0.116.2

### Patch Changes

- Updated dependencies [6309047]
- Updated dependencies [64add96]
  - @cotal-ai/connector-core@0.116.2
  - @cotal-ai/workspace@0.116.2
  - @cotal-ai/manager@0.116.2
  - @cotal-ai/auth@0.116.2
  - @cotal-ai/cli@0.116.2
  - @cotal-ai/delivery@0.116.2
  - @cotal-ai/runtime@0.116.2
  - @cotal-ai/core@0.116.2
  - @cotal-ai/seat@0.116.2

## 0.116.1

### Patch Changes

- Updated dependencies [31cb8e5]
- Updated dependencies [c6be6dd]
- Updated dependencies [b175702]
- Updated dependencies [331ea96]
- Updated dependencies [8f64e53]
- Updated dependencies [fa4b6ab]
- Updated dependencies [643ae80]
- Updated dependencies [211c572]
- Updated dependencies [a65cad5]
- Updated dependencies [638e86b]
- Updated dependencies [b695d8a]
- Updated dependencies [f561850]
  - @cotal-ai/core@0.116.1
  - @cotal-ai/auth@0.116.1
  - @cotal-ai/delivery@0.116.1
  - @cotal-ai/cli@0.116.1
  - @cotal-ai/manager@0.116.1
  - @cotal-ai/workspace@0.116.1
  - @cotal-ai/connector-core@0.116.1
  - @cotal-ai/runtime@0.116.1
  - @cotal-ai/seat@0.116.1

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

### Patch Changes

- Updated dependencies [3c60b76]
- Updated dependencies [2e7cdfd]
- Updated dependencies [5b85487]
- Updated dependencies [ff23d2d]
- Updated dependencies [c19eaf9]
- Updated dependencies [e61594c]
- Updated dependencies [c8072d6]
- Updated dependencies [726cd81]
- Updated dependencies [352ee27]
- Updated dependencies [cf3218f]
- Updated dependencies [3a68499]
- Updated dependencies [55f7dda]
- Updated dependencies [81a6062]
- Updated dependencies [0ff3688]
- Updated dependencies [ff12daa]
- Updated dependencies [50ee624]
- Updated dependencies [fee5f39]
- Updated dependencies [a8a49b7]
  - @cotal-ai/core@0.116.0
  - @cotal-ai/cli@0.116.0
  - @cotal-ai/runtime@0.116.0
  - @cotal-ai/connector-core@0.116.0
  - @cotal-ai/auth@0.116.0
  - @cotal-ai/workspace@0.116.0
  - @cotal-ai/delivery@0.116.0
  - @cotal-ai/manager@0.116.0
  - @cotal-ai/seat@0.116.0

## 0.115.4

### Patch Changes

- Updated dependencies [352d94d]
- Updated dependencies [445e3b6]
  - @cotal-ai/workspace@0.115.4
  - @cotal-ai/auth@0.115.4
  - @cotal-ai/delivery@0.115.4
  - @cotal-ai/cli@0.115.4
  - @cotal-ai/manager@0.115.4
  - @cotal-ai/runtime@0.115.4
  - @cotal-ai/connector-core@0.115.4
  - @cotal-ai/core@0.115.4
  - @cotal-ai/seat@0.115.4

## 0.115.3

### Patch Changes

- Updated dependencies [4e84742]
- Updated dependencies [7e8126b]
  - @cotal-ai/workspace@0.115.3
  - @cotal-ai/cli@0.115.3
  - @cotal-ai/auth@0.115.3
  - @cotal-ai/delivery@0.115.3
  - @cotal-ai/manager@0.115.3
  - @cotal-ai/runtime@0.115.3
  - @cotal-ai/connector-core@0.115.3
  - @cotal-ai/core@0.115.3
  - @cotal-ai/seat@0.115.3

## 0.115.2

### Patch Changes

- Updated dependencies [33e6bf0]
- Updated dependencies [33e6bf0]
- Updated dependencies [fe37cb4]
  - @cotal-ai/cli@0.115.2
  - @cotal-ai/core@0.115.2
  - @cotal-ai/connector-core@0.115.2
  - @cotal-ai/auth@0.115.2
  - @cotal-ai/delivery@0.115.2
  - @cotal-ai/manager@0.115.2
  - @cotal-ai/runtime@0.115.2
  - @cotal-ai/workspace@0.115.2
  - @cotal-ai/seat@0.115.2

## 0.115.1

### Patch Changes

- Updated dependencies [05eed2f]
- Updated dependencies [f187ea2]
  - @cotal-ai/connector-core@0.115.1
  - @cotal-ai/cli@0.115.1
  - @cotal-ai/manager@0.115.1
  - @cotal-ai/auth@0.115.1
  - @cotal-ai/delivery@0.115.1
  - @cotal-ai/runtime@0.115.1
  - @cotal-ai/core@0.115.1
  - @cotal-ai/seat@0.115.1
  - @cotal-ai/workspace@0.115.1

## 0.115.0

### Patch Changes

- Updated dependencies [1bc251b]
  - @cotal-ai/auth@0.115.0
  - @cotal-ai/connector-core@0.115.0
  - @cotal-ai/cli@0.115.0
  - @cotal-ai/manager@0.115.0
  - @cotal-ai/delivery@0.115.0
  - @cotal-ai/runtime@0.115.0
  - @cotal-ai/core@0.115.0
  - @cotal-ai/seat@0.115.0
  - @cotal-ai/workspace@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies [12f2b47]
  - @cotal-ai/cli@0.114.1
  - @cotal-ai/workspace@0.114.1
  - @cotal-ai/auth@0.114.1
  - @cotal-ai/delivery@0.114.1
  - @cotal-ai/manager@0.114.1
  - @cotal-ai/runtime@0.114.1
  - @cotal-ai/connector-core@0.114.1
  - @cotal-ai/core@0.114.1
  - @cotal-ai/seat@0.114.1

## 0.114.0

### Patch Changes

- Updated dependencies [d22e0fd]
- Updated dependencies [36cf00b]
  - @cotal-ai/auth@0.114.0
  - @cotal-ai/cli@0.114.0
  - @cotal-ai/connector-core@0.114.0
  - @cotal-ai/manager@0.114.0
  - @cotal-ai/delivery@0.114.0
  - @cotal-ai/runtime@0.114.0
  - @cotal-ai/core@0.114.0
  - @cotal-ai/seat@0.114.0
  - @cotal-ai/workspace@0.114.0

## 0.113.3

### Patch Changes

- Updated dependencies [256f51b]
- Updated dependencies [d4a9361]
  - @cotal-ai/cli@0.113.3
  - @cotal-ai/core@0.113.3
  - @cotal-ai/manager@0.113.3
  - @cotal-ai/connector-core@0.113.3
  - @cotal-ai/auth@0.113.3
  - @cotal-ai/delivery@0.113.3
  - @cotal-ai/runtime@0.113.3
  - @cotal-ai/workspace@0.113.3
  - @cotal-ai/seat@0.113.3

## 0.113.2

### Patch Changes

- Updated dependencies [09f2707]
  - @cotal-ai/workspace@0.113.2
  - @cotal-ai/auth@0.113.2
  - @cotal-ai/cli@0.113.2
  - @cotal-ai/delivery@0.113.2
  - @cotal-ai/manager@0.113.2
  - @cotal-ai/runtime@0.113.2
  - @cotal-ai/connector-core@0.113.2
  - @cotal-ai/core@0.113.2
  - @cotal-ai/seat@0.113.2

## 0.113.1

### Patch Changes

- Updated dependencies [14c4333]
- Updated dependencies [51d8642]
  - @cotal-ai/core@0.113.1
  - @cotal-ai/cli@0.113.1
  - @cotal-ai/workspace@0.113.1
  - @cotal-ai/connector-core@0.113.1
  - @cotal-ai/auth@0.113.1
  - @cotal-ai/delivery@0.113.1
  - @cotal-ai/manager@0.113.1
  - @cotal-ai/runtime@0.113.1
  - @cotal-ai/seat@0.113.1

## 0.113.0

### Patch Changes

- Updated dependencies [74f9058]
- Updated dependencies [5c4a1f8]
- Updated dependencies [38fc031]
- Updated dependencies [c1ff7d8]
- Updated dependencies [29c67fe]
- Updated dependencies [a9cd2f5]
- Updated dependencies [41fb2de]
- Updated dependencies [f3460b3]
  - @cotal-ai/cli@0.113.0
  - @cotal-ai/core@0.113.0
  - @cotal-ai/manager@0.113.0
  - @cotal-ai/runtime@0.113.0
  - @cotal-ai/delivery@0.113.0
  - @cotal-ai/workspace@0.113.0
  - @cotal-ai/connector-core@0.113.0
  - @cotal-ai/auth@0.113.0
  - @cotal-ai/seat@0.113.0

## 0.112.0

### Patch Changes

- Updated dependencies [0b1b245]
- Updated dependencies [352c4d8]
- Updated dependencies [e2dc37a]
- Updated dependencies [1924ecd]
- Updated dependencies [fba2d23]
  - @cotal-ai/auth@0.112.0
  - @cotal-ai/cli@0.112.0
  - @cotal-ai/delivery@0.112.0
  - @cotal-ai/workspace@0.112.0
  - @cotal-ai/connector-core@0.112.0
  - @cotal-ai/manager@0.112.0
  - @cotal-ai/runtime@0.112.0
  - @cotal-ai/core@0.112.0
  - @cotal-ai/seat@0.112.0

## 0.111.1

### Patch Changes

- Updated dependencies [60cb0de]
- Updated dependencies [23ac8a6]
- Updated dependencies [23ac8a6]
  - @cotal-ai/cli@0.111.1
  - @cotal-ai/connector-core@0.111.1
  - @cotal-ai/auth@0.111.1
  - @cotal-ai/delivery@0.111.1
  - @cotal-ai/manager@0.111.1
  - @cotal-ai/runtime@0.111.1
  - @cotal-ai/core@0.111.1
  - @cotal-ai/seat@0.111.1
  - @cotal-ai/workspace@0.111.1

## 0.111.0

### Patch Changes

- Updated dependencies [d367269]
- Updated dependencies [b5b0960]
  - @cotal-ai/core@0.111.0
  - @cotal-ai/auth@0.111.0
  - @cotal-ai/manager@0.111.0
  - @cotal-ai/workspace@0.111.0
  - @cotal-ai/cli@0.111.0
  - @cotal-ai/connector-core@0.111.0
  - @cotal-ai/delivery@0.111.0
  - @cotal-ai/runtime@0.111.0
  - @cotal-ai/seat@0.111.0

## 0.110.0

### Patch Changes

- Updated dependencies [8f00cfc]
- Updated dependencies [927e512]
  - @cotal-ai/cli@0.110.0
  - @cotal-ai/delivery@0.110.0
  - @cotal-ai/workspace@0.110.0
  - @cotal-ai/auth@0.110.0
  - @cotal-ai/manager@0.110.0
  - @cotal-ai/runtime@0.110.0
  - @cotal-ai/connector-core@0.110.0
  - @cotal-ai/core@0.110.0
  - @cotal-ai/seat@0.110.0

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.
- Updated dependencies [dbfc90b]
  - @cotal-ai/core@0.109.25
  - @cotal-ai/workspace@0.109.25
  - @cotal-ai/cli@0.109.25
  - @cotal-ai/manager@0.109.25
  - @cotal-ai/delivery@0.109.25
  - @cotal-ai/runtime@0.109.25
  - @cotal-ai/auth@0.109.25
  - @cotal-ai/connector-core@0.109.25
  - @cotal-ai/seat@0.109.25

## 0.109.24

### Patch Changes

- Updated dependencies [0bffcb0]
  - @cotal-ai/cli@0.109.24
  - @cotal-ai/workspace@0.109.24
  - @cotal-ai/auth@0.109.24
  - @cotal-ai/delivery@0.109.24
  - @cotal-ai/manager@0.109.24
  - @cotal-ai/runtime@0.109.24
  - @cotal-ai/connector-core@0.109.24
  - @cotal-ai/core@0.109.24
  - @cotal-ai/seat@0.109.24

## 0.109.23

### Patch Changes

- Updated dependencies [de2ff92]
  - @cotal-ai/manager@0.109.23
  - @cotal-ai/connector-core@0.109.23
  - @cotal-ai/auth@0.109.23
  - @cotal-ai/cli@0.109.23
  - @cotal-ai/delivery@0.109.23
  - @cotal-ai/runtime@0.109.23
  - @cotal-ai/core@0.109.23
  - @cotal-ai/seat@0.109.23
  - @cotal-ai/workspace@0.109.23

## 0.109.22

### Patch Changes

- Updated dependencies [d3a29f8]
- Updated dependencies [1622722]
  - @cotal-ai/connector-core@0.109.22
  - @cotal-ai/manager@0.109.22
  - @cotal-ai/auth@0.109.22
  - @cotal-ai/cli@0.109.22
  - @cotal-ai/delivery@0.109.22
  - @cotal-ai/runtime@0.109.22
  - @cotal-ai/core@0.109.22
  - @cotal-ai/seat@0.109.22
  - @cotal-ai/workspace@0.109.22

## 0.109.21

### Patch Changes

- Updated dependencies [d9ec395]
  - @cotal-ai/cli@0.109.21
  - @cotal-ai/connector-core@0.109.21
  - @cotal-ai/auth@0.109.21
  - @cotal-ai/delivery@0.109.21
  - @cotal-ai/manager@0.109.21
  - @cotal-ai/runtime@0.109.21
  - @cotal-ai/core@0.109.21
  - @cotal-ai/seat@0.109.21
  - @cotal-ai/workspace@0.109.21

## 0.109.20

### Patch Changes

- ffeaa32: `cotal manager start` on a user-auth space with no sign-in no longer launches a manager it cannot confirm. On a space the folder hosts, `manager start` and `manager restart` without a signed-in, granted login refuse `AUTH_REQUIRED` (exit 2) under a `Mesh: <space>` heading before anything is saved or launched, and Next names `cotal login`, then the command again. A manager left running without a sign-in stops: in the folder that hosts the space, `cotal manager stop` and `cotal down` read the manager's stop impact from its own local receipt, so the folder's owner needs no sign-in.
  
  `cotal supervise` refuses before it connects with exit 2, a `Mesh:` heading and a code, and writes nothing in the folder. A space whose own stack in this folder is stopped names `cotal up` there and, with `--server`, the folder whose `cotal up` started that broker. A user-auth space that another folder hosts names the folder that hosts it.
  
  The deprecation notice of `supervise` and the other deprecated daemon entries wraps at the terminal width with each command kept whole. The manager prints its boot inventory once it is up, so a refused start prints no boot line, and the line for no available connector is in plain words.
- Updated dependencies [ffeaa32]
  - @cotal-ai/auth@0.109.20
  - @cotal-ai/cli@0.109.20
  - @cotal-ai/manager@0.109.20
  - @cotal-ai/workspace@0.109.20
  - @cotal-ai/connector-core@0.109.20
  - @cotal-ai/delivery@0.109.20
  - @cotal-ai/runtime@0.109.20
  - @cotal-ai/core@0.109.20
  - @cotal-ai/seat@0.109.20

## 0.109.19

### Patch Changes

- Updated dependencies [29a824d]
  - @cotal-ai/cli@0.109.19
  - @cotal-ai/connector-core@0.109.19
  - @cotal-ai/auth@0.109.19
  - @cotal-ai/delivery@0.109.19
  - @cotal-ai/manager@0.109.19
  - @cotal-ai/runtime@0.109.19
  - @cotal-ai/core@0.109.19
  - @cotal-ai/seat@0.109.19
  - @cotal-ai/workspace@0.109.19

## 0.109.18

### Patch Changes

- Updated dependencies [d7b0539]
  - @cotal-ai/cli@0.109.18
  - @cotal-ai/manager@0.109.18
  - @cotal-ai/connector-core@0.109.18
  - @cotal-ai/auth@0.109.18
  - @cotal-ai/delivery@0.109.18
  - @cotal-ai/runtime@0.109.18
  - @cotal-ai/core@0.109.18
  - @cotal-ai/seat@0.109.18
  - @cotal-ai/workspace@0.109.18

## 0.109.17

### Patch Changes

- Updated dependencies [dc382c0]
  - @cotal-ai/core@0.109.17
  - @cotal-ai/connector-core@0.109.17
  - @cotal-ai/auth@0.109.17
  - @cotal-ai/cli@0.109.17
  - @cotal-ai/delivery@0.109.17
  - @cotal-ai/manager@0.109.17
  - @cotal-ai/runtime@0.109.17
  - @cotal-ai/workspace@0.109.17
  - @cotal-ai/seat@0.109.17

## 0.109.16

### Patch Changes

- Updated dependencies [01c21ab]
  - @cotal-ai/cli@0.109.16
  - @cotal-ai/connector-core@0.109.16
  - @cotal-ai/auth@0.109.16
  - @cotal-ai/delivery@0.109.16
  - @cotal-ai/manager@0.109.16
  - @cotal-ai/runtime@0.109.16
  - @cotal-ai/core@0.109.16
  - @cotal-ai/seat@0.109.16
  - @cotal-ai/workspace@0.109.16

## 0.109.15

### Patch Changes

- Updated dependencies [3f8ed22]
  - @cotal-ai/cli@0.109.15
  - @cotal-ai/connector-core@0.109.15
  - @cotal-ai/auth@0.109.15
  - @cotal-ai/delivery@0.109.15
  - @cotal-ai/manager@0.109.15
  - @cotal-ai/runtime@0.109.15
  - @cotal-ai/core@0.109.15
  - @cotal-ai/seat@0.109.15
  - @cotal-ai/workspace@0.109.15

## 0.109.14

### Patch Changes

- Updated dependencies [60e6671]
  - @cotal-ai/core@0.109.14
  - @cotal-ai/seat@0.109.14
  - @cotal-ai/manager@0.109.14
  - @cotal-ai/cli@0.109.14
  - @cotal-ai/connector-core@0.109.14
  - @cotal-ai/auth@0.109.14
  - @cotal-ai/delivery@0.109.14
  - @cotal-ai/runtime@0.109.14
  - @cotal-ai/workspace@0.109.14

## 0.109.13

### Patch Changes

- Updated dependencies [a8137ed]
  - @cotal-ai/cli@0.109.13
  - @cotal-ai/connector-core@0.109.13
  - @cotal-ai/auth@0.109.13
  - @cotal-ai/delivery@0.109.13
  - @cotal-ai/manager@0.109.13
  - @cotal-ai/runtime@0.109.13
  - @cotal-ai/core@0.109.13
  - @cotal-ai/seat@0.109.13
  - @cotal-ai/workspace@0.109.13

## 0.109.12

### Patch Changes

- Updated dependencies [268c2ba]
  - @cotal-ai/manager@0.109.12
  - @cotal-ai/auth@0.109.12
  - @cotal-ai/connector-core@0.109.12
  - @cotal-ai/cli@0.109.12
  - @cotal-ai/delivery@0.109.12
  - @cotal-ai/runtime@0.109.12
  - @cotal-ai/core@0.109.12
  - @cotal-ai/seat@0.109.12
  - @cotal-ai/workspace@0.109.12

## 0.109.11

### Patch Changes

- Updated dependencies [e85774c]
  - @cotal-ai/cli@0.109.11
  - @cotal-ai/workspace@0.109.11
  - @cotal-ai/auth@0.109.11
  - @cotal-ai/delivery@0.109.11
  - @cotal-ai/manager@0.109.11
  - @cotal-ai/runtime@0.109.11
  - @cotal-ai/connector-core@0.109.11
  - @cotal-ai/core@0.109.11
  - @cotal-ai/seat@0.109.11

## 0.109.10

### Patch Changes

- Updated dependencies [e9f4793]
  - @cotal-ai/workspace@0.109.10
  - @cotal-ai/cli@0.109.10
  - @cotal-ai/auth@0.109.10
  - @cotal-ai/delivery@0.109.10
  - @cotal-ai/manager@0.109.10
  - @cotal-ai/runtime@0.109.10
  - @cotal-ai/connector-core@0.109.10
  - @cotal-ai/core@0.109.10
  - @cotal-ai/seat@0.109.10

## 0.109.9

### Patch Changes

- Updated dependencies [841d980]
  - @cotal-ai/workspace@0.109.9
  - @cotal-ai/cli@0.109.9
  - @cotal-ai/auth@0.109.9
  - @cotal-ai/delivery@0.109.9
  - @cotal-ai/manager@0.109.9
  - @cotal-ai/runtime@0.109.9
  - @cotal-ai/connector-core@0.109.9
  - @cotal-ai/core@0.109.9
  - @cotal-ai/seat@0.109.9

## 0.109.8

### Patch Changes

- Updated dependencies [36b0c06]
- Updated dependencies [c592eb8]
- Updated dependencies [ac47a88]
- Updated dependencies [51cb73b]
  - @cotal-ai/workspace@0.109.8
  - @cotal-ai/cli@0.109.8
  - @cotal-ai/core@0.109.8
  - @cotal-ai/auth@0.109.8
  - @cotal-ai/delivery@0.109.8
  - @cotal-ai/manager@0.109.8
  - @cotal-ai/runtime@0.109.8
  - @cotal-ai/connector-core@0.109.8
  - @cotal-ai/seat@0.109.8

## 0.109.7

### Patch Changes

- Updated dependencies [18b73d2]
  - @cotal-ai/cli@0.109.7
  - @cotal-ai/connector-core@0.109.7
  - @cotal-ai/auth@0.109.7
  - @cotal-ai/delivery@0.109.7
  - @cotal-ai/manager@0.109.7
  - @cotal-ai/runtime@0.109.7
  - @cotal-ai/core@0.109.7
  - @cotal-ai/seat@0.109.7
  - @cotal-ai/workspace@0.109.7

## 0.109.6

### Patch Changes

- Updated dependencies [2fb2c19]
  - @cotal-ai/cli@0.109.6
  - @cotal-ai/connector-core@0.109.6
  - @cotal-ai/auth@0.109.6
  - @cotal-ai/delivery@0.109.6
  - @cotal-ai/manager@0.109.6
  - @cotal-ai/runtime@0.109.6
  - @cotal-ai/core@0.109.6
  - @cotal-ai/seat@0.109.6
  - @cotal-ai/workspace@0.109.6

## 0.109.5

### Patch Changes

- Updated dependencies [a32425e]
  - @cotal-ai/workspace@0.109.5
  - @cotal-ai/cli@0.109.5
  - @cotal-ai/auth@0.109.5
  - @cotal-ai/delivery@0.109.5
  - @cotal-ai/manager@0.109.5
  - @cotal-ai/runtime@0.109.5
  - @cotal-ai/connector-core@0.109.5
  - @cotal-ai/core@0.109.5
  - @cotal-ai/seat@0.109.5

## 0.109.4

### Patch Changes

- Updated dependencies [92ac24d]
  - @cotal-ai/connector-core@0.109.4
  - @cotal-ai/cli@0.109.4
  - @cotal-ai/manager@0.109.4
  - @cotal-ai/auth@0.109.4
  - @cotal-ai/delivery@0.109.4
  - @cotal-ai/runtime@0.109.4
  - @cotal-ai/core@0.109.4
  - @cotal-ai/seat@0.109.4
  - @cotal-ai/workspace@0.109.4

## 0.109.3

### Patch Changes

- Updated dependencies [e098386]
  - @cotal-ai/cli@0.109.3
  - @cotal-ai/connector-core@0.109.3
  - @cotal-ai/auth@0.109.3
  - @cotal-ai/delivery@0.109.3
  - @cotal-ai/manager@0.109.3
  - @cotal-ai/runtime@0.109.3
  - @cotal-ai/core@0.109.3
  - @cotal-ai/seat@0.109.3
  - @cotal-ai/workspace@0.109.3

## 0.109.2

### Patch Changes

- Updated dependencies [4f6f406]
  - @cotal-ai/manager@0.109.2
  - @cotal-ai/workspace@0.109.2
  - @cotal-ai/cli@0.109.2
  - @cotal-ai/auth@0.109.2
  - @cotal-ai/delivery@0.109.2
  - @cotal-ai/runtime@0.109.2
  - @cotal-ai/connector-core@0.109.2
  - @cotal-ai/core@0.109.2
  - @cotal-ai/seat@0.109.2

## 0.109.1

### Patch Changes

- Updated dependencies [323609a]
  - @cotal-ai/cli@0.109.1
  - @cotal-ai/connector-core@0.109.1
  - @cotal-ai/auth@0.109.1
  - @cotal-ai/delivery@0.109.1
  - @cotal-ai/manager@0.109.1
  - @cotal-ai/runtime@0.109.1
  - @cotal-ai/core@0.109.1
  - @cotal-ai/seat@0.109.1
  - @cotal-ai/workspace@0.109.1

## 0.109.0

### Patch Changes

- Updated dependencies [82cb60d]
  - @cotal-ai/core@0.109.0
  - @cotal-ai/cli@0.109.0
  - @cotal-ai/connector-core@0.109.0
  - @cotal-ai/auth@0.109.0
  - @cotal-ai/delivery@0.109.0
  - @cotal-ai/manager@0.109.0
  - @cotal-ai/runtime@0.109.0
  - @cotal-ai/workspace@0.109.0
  - @cotal-ai/seat@0.109.0

## 0.108.1

### Patch Changes

- Updated dependencies [c5d23cf]
- Updated dependencies [25e980f]
- Updated dependencies [91cc1d8]
  - @cotal-ai/cli@0.108.1
  - @cotal-ai/workspace@0.108.1
  - @cotal-ai/auth@0.108.1
  - @cotal-ai/delivery@0.108.1
  - @cotal-ai/manager@0.108.1
  - @cotal-ai/runtime@0.108.1
  - @cotal-ai/connector-core@0.108.1
  - @cotal-ai/core@0.108.1
  - @cotal-ai/seat@0.108.1

## 0.108.0

### Patch Changes

- Updated dependencies [7657395]
  - @cotal-ai/workspace@0.108.0
  - @cotal-ai/cli@0.108.0
  - @cotal-ai/manager@0.108.0
  - @cotal-ai/auth@0.108.0
  - @cotal-ai/delivery@0.108.0
  - @cotal-ai/runtime@0.108.0
  - @cotal-ai/connector-core@0.108.0
  - @cotal-ai/core@0.108.0
  - @cotal-ai/seat@0.108.0

## 0.107.0

### Patch Changes

- Updated dependencies [c883f4a]
- Updated dependencies [0ae11a6]
  - @cotal-ai/cli@0.107.0
  - @cotal-ai/manager@0.107.0
  - @cotal-ai/runtime@0.107.0
  - @cotal-ai/connector-core@0.107.0
  - @cotal-ai/auth@0.107.0
  - @cotal-ai/delivery@0.107.0
  - @cotal-ai/core@0.107.0
  - @cotal-ai/seat@0.107.0
  - @cotal-ai/workspace@0.107.0

## 0.106.1

### Patch Changes

- Updated dependencies [fb43711]
  - @cotal-ai/cli@0.106.1
  - @cotal-ai/connector-core@0.106.1
  - @cotal-ai/auth@0.106.1
  - @cotal-ai/delivery@0.106.1
  - @cotal-ai/manager@0.106.1
  - @cotal-ai/runtime@0.106.1
  - @cotal-ai/core@0.106.1
  - @cotal-ai/seat@0.106.1
  - @cotal-ai/workspace@0.106.1

## 0.106.0

### Patch Changes

- Updated dependencies [dd1f8d6]
- Updated dependencies [ba25fb6]
- Updated dependencies [dd1f8d6]
- Updated dependencies [54a2996]
  - @cotal-ai/workspace@0.106.0
  - @cotal-ai/cli@0.106.0
  - @cotal-ai/core@0.106.0
  - @cotal-ai/connector-core@0.106.0
  - @cotal-ai/auth@0.106.0
  - @cotal-ai/delivery@0.106.0
  - @cotal-ai/manager@0.106.0
  - @cotal-ai/runtime@0.106.0
  - @cotal-ai/seat@0.106.0

## 0.105.1

### Patch Changes

- Updated dependencies [2d269dd]
  - @cotal-ai/cli@0.105.1
  - @cotal-ai/auth@0.105.1
  - @cotal-ai/manager@0.105.1
  - @cotal-ai/connector-core@0.105.1
  - @cotal-ai/delivery@0.105.1
  - @cotal-ai/runtime@0.105.1
  - @cotal-ai/core@0.105.1
  - @cotal-ai/seat@0.105.1
  - @cotal-ai/workspace@0.105.1

## 0.105.0

### Patch Changes

- Updated dependencies [c49bced]
- Updated dependencies [8958031]
- Updated dependencies [6e16f06]
- Updated dependencies [7b6fa0b]
- Updated dependencies [7b6fa0b]
- Updated dependencies [7b6fa0b]
  - @cotal-ai/workspace@0.105.0
  - @cotal-ai/cli@0.105.0
  - @cotal-ai/auth@0.105.0
  - @cotal-ai/manager@0.105.0
  - @cotal-ai/core@0.105.0
  - @cotal-ai/delivery@0.105.0
  - @cotal-ai/runtime@0.105.0
  - @cotal-ai/connector-core@0.105.0
  - @cotal-ai/seat@0.105.0

## 0.104.2

### Patch Changes

- 6150d08: Keep all replayed channel messages, including mentions, pull-only so joining a channel cannot revive old requests as new agent turns. Frame historical content separately without the action-oriented footer, while preserving wakes for new mentions and direct messages.
- Updated dependencies [6150d08]
  - @cotal-ai/connector-core@0.104.2
  - @cotal-ai/manager@0.104.2
  - @cotal-ai/auth@0.104.2
  - @cotal-ai/cli@0.104.2
  - @cotal-ai/delivery@0.104.2
  - @cotal-ai/runtime@0.104.2
  - @cotal-ai/core@0.104.2
  - @cotal-ai/seat@0.104.2
  - @cotal-ai/workspace@0.104.2

## 0.104.1

### Patch Changes

- @cotal-ai/auth@0.104.1
  - @cotal-ai/runtime@0.104.1
  - @cotal-ai/connector-core@0.104.1
  - @cotal-ai/cli@0.104.1
  - @cotal-ai/manager@0.104.1
  - @cotal-ai/delivery@0.104.1
  - @cotal-ai/core@0.104.1
  - @cotal-ai/seat@0.104.1
  - @cotal-ai/workspace@0.104.1

## 0.104.0

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.
- Updated dependencies [e101048]
- Updated dependencies [a4bbb26]
- Updated dependencies [e0c4e6e]
- Updated dependencies [b7d4f22]
  - @cotal-ai/cli@0.104.0
  - @cotal-ai/auth@0.104.0
  - @cotal-ai/connector-core@0.104.0
  - @cotal-ai/core@0.104.0
  - @cotal-ai/delivery@0.104.0
  - @cotal-ai/manager@0.104.0
  - @cotal-ai/runtime@0.104.0
  - @cotal-ai/seat@0.104.0
  - @cotal-ai/workspace@0.104.0

## 0.103.4

### Patch Changes

- c05e0e3: Let personal Claude Code conversations choose a registered mesh with `cotal_connect`'s optional `space` argument, without changing project configuration. Keep hosted grants space-bound, require disconnect before replacing a live connection, and retire a previous space's pending identity before requesting another.
- Updated dependencies [e6af269]
- Updated dependencies [0199170]
- Updated dependencies [e6af269]
- Updated dependencies [c05e0e3]
  - @cotal-ai/cli@0.103.4
  - @cotal-ai/manager@0.103.4
  - @cotal-ai/workspace@0.103.4
  - @cotal-ai/connector-core@0.103.4
  - @cotal-ai/auth@0.103.4
  - @cotal-ai/delivery@0.103.4
  - @cotal-ai/runtime@0.103.4
  - @cotal-ai/core@0.103.4
  - @cotal-ai/seat@0.103.4

## 0.103.3

### Patch Changes

- Updated dependencies [2b59b43]
- Updated dependencies [eae18f8]
  - @cotal-ai/core@0.103.3
  - @cotal-ai/manager@0.103.3
  - @cotal-ai/runtime@0.103.3
  - @cotal-ai/cli@0.103.3
  - @cotal-ai/connector-core@0.103.3
  - @cotal-ai/auth@0.103.3
  - @cotal-ai/delivery@0.103.3
  - @cotal-ai/workspace@0.103.3
  - @cotal-ai/seat@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies [462366f]
- Updated dependencies [2f74981]
- Updated dependencies [2f74981]
- Updated dependencies [2f74981]
  - @cotal-ai/cli@0.103.2
  - @cotal-ai/workspace@0.103.2
  - @cotal-ai/connector-core@0.103.2
  - @cotal-ai/auth@0.103.2
  - @cotal-ai/delivery@0.103.2
  - @cotal-ai/manager@0.103.2
  - @cotal-ai/runtime@0.103.2
  - @cotal-ai/core@0.103.2
  - @cotal-ai/seat@0.103.2

## 0.103.1

### Patch Changes

- Updated dependencies [68377b0]
- Updated dependencies [1608ae7]
  - @cotal-ai/core@0.103.1
  - @cotal-ai/workspace@0.103.1
  - @cotal-ai/manager@0.103.1
  - @cotal-ai/cli@0.103.1
  - @cotal-ai/connector-core@0.103.1
  - @cotal-ai/auth@0.103.1
  - @cotal-ai/delivery@0.103.1
  - @cotal-ai/runtime@0.103.1
  - @cotal-ai/seat@0.103.1

## 0.103.0

### Patch Changes

- Updated dependencies [9ce052f]
- Updated dependencies [187220f]
- Updated dependencies [c13edb9]
  - @cotal-ai/auth@0.103.0
  - @cotal-ai/cli@0.103.0
  - @cotal-ai/manager@0.103.0
  - @cotal-ai/connector-core@0.103.0
  - @cotal-ai/delivery@0.103.0
  - @cotal-ai/runtime@0.103.0
  - @cotal-ai/core@0.103.0
  - @cotal-ai/seat@0.103.0
  - @cotal-ai/workspace@0.103.0

## 0.102.0

### Patch Changes

- Updated dependencies [9a75f1b]
- Updated dependencies [bf8978b]
- Updated dependencies [30fb90c]
- Updated dependencies [f149d6a]
- Updated dependencies [f149d6a]
- Updated dependencies [10ad6d3]
- Updated dependencies [d0d9e66]
- Updated dependencies [bc290bd]
  - @cotal-ai/core@0.102.0
  - @cotal-ai/workspace@0.102.0
  - @cotal-ai/auth@0.102.0
  - @cotal-ai/cli@0.102.0
  - @cotal-ai/connector-core@0.102.0
  - @cotal-ai/delivery@0.102.0
  - @cotal-ai/manager@0.102.0
  - @cotal-ai/runtime@0.102.0
  - @cotal-ai/seat@0.102.0

## 0.101.7

### Patch Changes

- 668ef6a: `cotal agent-bearer` now runs before the rest of the CLI loads. A spawned seat execs it at the spawn preflight, at its first connect, at every bearer renewal and for every manager call, and loading the whole command surface made each run take about 400 ms. It now takes about 60 ms, close to the 50 ms of a bare exchange. It reads none of the CLI's preferences, extensions or config folder. A command line it cannot parse still goes to the full CLI, which refuses it with the command's help as before. The command lives in `@cotal-ai/auth/agent-bearer`, and `@cotal-ai/core/command`, `@cotal-ai/core/loopback`, `@cotal-ai/core/subjects` and `@cotal-ai/workspace/liveness` export the parser and checks it uses without loading either package root.
- Updated dependencies [668ef6a]
- Updated dependencies [ae43b58]
- Updated dependencies [2459c19]
- Updated dependencies [ae43b58]
- Updated dependencies [0e7d42e]
- Updated dependencies [9bc17b2]
- Updated dependencies [acc1ce4]
  - @cotal-ai/auth@0.101.7
  - @cotal-ai/core@0.101.7
  - @cotal-ai/workspace@0.101.7
  - @cotal-ai/connector-core@0.101.7
  - @cotal-ai/cli@0.101.7
  - @cotal-ai/manager@0.101.7
  - @cotal-ai/delivery@0.101.7
  - @cotal-ai/runtime@0.101.7
  - @cotal-ai/seat@0.101.7

## 0.101.6

### Patch Changes

- Updated dependencies [3556124]
- Updated dependencies [6789330]
- Updated dependencies [809ee8d]
- Updated dependencies [1e22e06]
- Updated dependencies [52832dc]
- Updated dependencies [49cf781]
  - @cotal-ai/auth@0.101.6
  - @cotal-ai/workspace@0.101.6
  - @cotal-ai/cli@0.101.6
  - @cotal-ai/core@0.101.6
  - @cotal-ai/connector-core@0.101.6
  - @cotal-ai/manager@0.101.6
  - @cotal-ai/delivery@0.101.6
  - @cotal-ai/runtime@0.101.6
  - @cotal-ai/seat@0.101.6

## 0.101.5

### Patch Changes

- Updated dependencies [e6f1f4d]
- Updated dependencies [a9ece42]
  - @cotal-ai/core@0.101.5
  - @cotal-ai/auth@0.101.5
  - @cotal-ai/cli@0.101.5
  - @cotal-ai/connector-core@0.101.5
  - @cotal-ai/delivery@0.101.5
  - @cotal-ai/manager@0.101.5
  - @cotal-ai/runtime@0.101.5
  - @cotal-ai/workspace@0.101.5
  - @cotal-ai/seat@0.101.5

## 0.101.4

### Patch Changes

- Updated dependencies [5af980d]
- Updated dependencies [0642c8f]
  - @cotal-ai/auth@0.101.4
  - @cotal-ai/core@0.101.4
  - @cotal-ai/manager@0.101.4
  - @cotal-ai/cli@0.101.4
  - @cotal-ai/connector-core@0.101.4
  - @cotal-ai/delivery@0.101.4
  - @cotal-ai/runtime@0.101.4
  - @cotal-ai/workspace@0.101.4
  - @cotal-ai/seat@0.101.4

## 0.101.3

### Patch Changes

- Updated dependencies [883c555]
- Updated dependencies [c54a604]
- Updated dependencies [6bcb8b6]
- Updated dependencies [620d7ff]
- Updated dependencies [a677726]
- Updated dependencies [330127a]
  - @cotal-ai/connector-core@0.101.3
  - @cotal-ai/cli@0.101.3
  - @cotal-ai/workspace@0.101.3
  - @cotal-ai/auth@0.101.3
  - @cotal-ai/core@0.101.3
  - @cotal-ai/manager@0.101.3
  - @cotal-ai/delivery@0.101.3
  - @cotal-ai/runtime@0.101.3
  - @cotal-ai/seat@0.101.3

## 0.101.2

### Patch Changes

- Updated dependencies [9acfc57]
- Updated dependencies [d57e596]
- Updated dependencies [427f28b]
- Updated dependencies [e4c73d5]
- Updated dependencies [427f28b]
- Updated dependencies [427f28b]
  - @cotal-ai/core@0.101.2
  - @cotal-ai/workspace@0.101.2
  - @cotal-ai/cli@0.101.2
  - @cotal-ai/connector-core@0.101.2
  - @cotal-ai/auth@0.101.2
  - @cotal-ai/delivery@0.101.2
  - @cotal-ai/manager@0.101.2
  - @cotal-ai/runtime@0.101.2
  - @cotal-ai/seat@0.101.2

## 0.101.1

### Patch Changes

- Updated dependencies [119562e]
- Updated dependencies [3252512]
- Updated dependencies [91909b5]
- Updated dependencies [091498f]
- Updated dependencies [446fd91]
- Updated dependencies [bdafbf9]
- Updated dependencies [0379e03]
  - @cotal-ai/manager@0.101.1
  - @cotal-ai/cli@0.101.1
  - @cotal-ai/connector-core@0.101.1
  - @cotal-ai/workspace@0.101.1
  - @cotal-ai/auth@0.101.1
  - @cotal-ai/delivery@0.101.1
  - @cotal-ai/runtime@0.101.1
  - @cotal-ai/core@0.101.1
  - @cotal-ai/seat@0.101.1

## 0.101.0

### Patch Changes

- b926504: A checkpoint that expires under `onExpiry: "fail"` now says in its L4007 whether the deadline came
  from its own `timeout` or from the run's default, and its last option matches: raise the
  checkpoint's timeout, or give it one or start the run with a longer default. The two used to print
  the same text.
- dbbd7f5: Shell completion now offers the values the CLI knows without contacting the mesh. Every `--space` offers the spaces registered or prepared on this machine, as `cotal use` does. `config get`, `set` and `unset` offer the keys, and `config set color` and `config set harness` offer the values a write accepts. `docs` offers its pages, `watch --view` its views and `space add --mode` its modes. `history` and `channel show`, `members`, `set` and `remove` offer the channels the target space's personas declare, as `send -c` does.
- 7d489d2: Shell completion offers values the CLI already knows offline. `config get`, `set` and `unset`
  complete the preference keys, and `config set color` and `config set harness` their values.
  `docs` completes page names. `watch --view` and `space add --mode` complete their values, and a
  `--space` value completes from the registered and prepared spaces on every command.
- ab63464: The CLI reference's command table links `channel` and `auth mint` at their real sections and adds
  rows for `help`, `version`, `watch`, `team`, `endpoint`, `personas`, `manager`, `app-identity`,
  `auth` and `service-endpoint`. `pnpm check:docs-site` now
  fails on a link whose `#anchor` names no heading or
  `<a id>` on its page.
- 483564c: The docs index lists every page under its category, in the docs index's order: Start here, Guide,
  Concept, Reference and Project. `docs --json` gives each page a `category` with that heading and keeps
  `kind` as its classification line's text, the telemetry page is listed under Reference, and the docs
  bundle refuses to build a page with no classification line.
- 2982309: `cotal docs <page>` on a terminal draws the page for reading. Each heading is a title, paragraphs and
  lists wrap to the terminal, a table is text that becomes one record per row when its columns do not
  fit, and a code block keeps its lines. On an 80-column terminal `docs cli` now fits 80 columns,
  except a line that is one word. To a pipe or a file, and with `--plain` or `--json`, the page stays
  Markdown.
- b525b50: The CLI reference now says that Ctrl-C ends `watch`, `history --follow`, `console` and
  `channel members --follow` with exit 130 after their reader closed, as they do, instead of naming
  exit 0 for the last three.
- 3d0af14: With both `FORCE_COLOR` and `NO_COLOR` set, the CLI no longer prints Node's raw warning that
  `NO_COLOR` is ignored. `FORCE_COLOR` still wins, as `cotal config` shows, and every other runtime
  warning still prints.
- b7c1cef: A command interrupted by SIGINT, SIGTERM or SIGHUP while the CLI is still loading now says it did
  nothing and exits 130, 143 or 129. It used to exit with no output, even for a `down` whose members
  kept running. A detached `up` and a bare `down` now install their own notice before they take the
  stack's lock, so an interrupt right after the lock is taken is reported too.
- 7867e47: The cotal-lang card and the CLI reference now say that `cotal run validate` warns about a `fanOut`
  with no stable key (L3021) only for a list written in the call. A list held in a variable gets no
  warning and the run refuses it when it reaches it, so its items need an `id` or the call a `key`.
- 87c852d: Only `cotal spawn` reads `COTAL_MANAGED_HANDOFF_FILE`. Every other command, `--help` and `version` included, drops the variable and leaves the file, where before each one failed with a bare "the managed handoff file does not exist" or silently deleted the file. A file spawn cannot take is refused `USAGE_INVALID`, naming the variable and the path, with `unset COTAL_MANAGED_HANDOFF_FILE` as Next, and under `--json` as an envelope.
- 71ec484: A managed `cotal spawn` and `cotal attach --on` name the mesh once, in the `Mesh:` heading of the
  report that answers. The launch and attach blocks name the space as a field, and the `→ using mesh`
  line is gone. The waiting line now says the manager answers when it refuses the launch, or when the
  agent joins or exits, within about 30 seconds, and wraps to the terminal.
- b432707: A step that a race cancelled in a losing branch now says so. `run show` labels its row
  `cancelled, <branch> won <race>`, and `run answer` at that step is refused with `that step was
  cancelled because branch <branch> won the race <race>` instead of `that step has already settled`.
- cf606e8: The workflows guide now says what `random()`, `randomInt(n)` and `pick(xs)` return, and that a
  builtin ignores arguments past the ones it takes, so `randomInt(1, 1000)` is `randomInt(1)` and
  always 0. `1 + randomInt(1000)` draws from 1 to 1000.
- 598e00f: A hosted `cotal run` command whose `--on` names none of the space's running managers is now refused
  `TARGET_NOT_FOUND` at once, naming the pin and the managers that run, with nothing sent. It used to
  wait out the ten-second describe deadline and then refuse `TARGET_UNAVAILABLE`, saying the registered
  manager did not answer on the versioned rail.
- d7bacb1: The CLI reference now says what a settings file that does not validate does. It refuses
  `SCHEMA_INVALID` on `cotal telemetry` and on every command that reports usage, and under
  `DO_NOT_TRACK`, `COTAL_TELEMETRY_DISABLED` or `COTAL_TELEMETRY=off` nothing reads it, so it stops
  no command.
- 09dd488: A command can declare `keepsStartupNotice`. The published CLI then keeps its notice for an interrupt
  before the command begins until the command's own notice takes it over, instead of ending it as the
  command starts. `up` declares it, so an `up` interrupted during its recovery check, before it reaches
  the stack, now says so and exits 130, 143 or 129. It used to exit with no output.
- 78538c7: `cotal up` on a broker port that nothing listens on, but that a connection's local end still holds,
  such as one in TIME-WAIT after an outbound connection closed, now says so on Linux. It used to say
  another process holds the address and tell you to stop the process listening there. For TIME-WAIT
  its next step is to wait up to a minute and run `cotal up` again, or to pick another address.
- 22e7127: A refusal of a value that names its own fix no longer prints the command's whole help after it. An
  `--on` that is empty, a principal id or not an instance id, a `spawn --on` that needs a terminal or
  `-d`, `attach` with no name and no terminal, and a `run` command given no run id now print the
  refusal and its next step only. The `run` refusal names `cotal run ps`, or `cotal run turns` for
  `yield`.
- Updated dependencies [58523bb]
- Updated dependencies [8d5ba31]
- Updated dependencies [cc959d8]
- Updated dependencies [cbb91e8]
- Updated dependencies [d7b905d]
- Updated dependencies [ff99364]
- Updated dependencies [2faaf50]
- Updated dependencies [402c84c]
- Updated dependencies [71e8b88]
- Updated dependencies [b3738e8]
- Updated dependencies [c22bcff]
- Updated dependencies [9d6d515]
- Updated dependencies [6d8d964]
- Updated dependencies [39e0c7a]
- Updated dependencies [fc17f8f]
- Updated dependencies [e7cb03f]
- Updated dependencies [a824544]
- Updated dependencies [0d1dfc3]
- Updated dependencies [d0c3cd7]
- Updated dependencies [fd3131e]
- Updated dependencies [e67c925]
- Updated dependencies [c74a853]
- Updated dependencies [afb8c3d]
- Updated dependencies [fff2909]
- Updated dependencies [900126a]
- Updated dependencies [db055f9]
- Updated dependencies [c354f1d]
- Updated dependencies [3453959]
- Updated dependencies [99096c5]
- Updated dependencies [8084ce9]
- Updated dependencies [3699f69]
- Updated dependencies [46206aa]
- Updated dependencies [5658367]
- Updated dependencies [4031785]
- Updated dependencies [d75adb5]
- Updated dependencies [7dbfedb]
- Updated dependencies [50e2f37]
- Updated dependencies [b0257f2]
- Updated dependencies [4a5d53d]
- Updated dependencies [0c9e498]
- Updated dependencies [9e2159f]
- Updated dependencies [9599a4f]
- Updated dependencies [da20082]
- Updated dependencies [68703fa]
- Updated dependencies [1e75421]
- Updated dependencies [7a55775]
- Updated dependencies [802ca50]
- Updated dependencies [2889928]
- Updated dependencies [425a420]
- Updated dependencies [4e37dcf]
- Updated dependencies [30e470b]
- Updated dependencies [b58bf37]
- Updated dependencies [53d6bc5]
- Updated dependencies [0af0377]
- Updated dependencies [b8dab7e]
- Updated dependencies [cc550f9]
- Updated dependencies [431273b]
- Updated dependencies [b8cac74]
- Updated dependencies [11b6fca]
- Updated dependencies [db56f9b]
- Updated dependencies [e899508]
- Updated dependencies [7dab105]
- Updated dependencies [4bccc29]
- Updated dependencies [2b45f3b]
- Updated dependencies [eddbfb2]
- Updated dependencies [adbc4d0]
- Updated dependencies [39817ec]
- Updated dependencies [eca0324]
- Updated dependencies [f170317]
- Updated dependencies [e549fa3]
- Updated dependencies [c86562e]
- Updated dependencies [57ee1ec]
- Updated dependencies [d27276f]
- Updated dependencies [b670a73]
- Updated dependencies [5b41e13]
- Updated dependencies [fd4afc3]
- Updated dependencies [46886e9]
- Updated dependencies [dedb739]
- Updated dependencies [b99a8b7]
- Updated dependencies [d09c93e]
- Updated dependencies [fec0c77]
- Updated dependencies [b480f1d]
- Updated dependencies [69f06b0]
- Updated dependencies [764f39a]
- Updated dependencies [412b0b3]
- Updated dependencies [8d6bc93]
- Updated dependencies [3750ec2]
- Updated dependencies [0700ea1]
- Updated dependencies [1228001]
- Updated dependencies [ea76a77]
- Updated dependencies [968d99e]
- Updated dependencies [a2fbb5e]
- Updated dependencies [9736397]
- Updated dependencies [011734b]
- Updated dependencies [16b0100]
- Updated dependencies [0282994]
- Updated dependencies [351d213]
- Updated dependencies [dbbd7f5]
- Updated dependencies [7d489d2]
- Updated dependencies [cfeaddd]
- Updated dependencies [472af1c]
- Updated dependencies [07c9bbf]
- Updated dependencies [ac717a2]
- Updated dependencies [eb524ed]
- Updated dependencies [4a6b4d9]
- Updated dependencies [afec9b6]
- Updated dependencies [5b85d02]
- Updated dependencies [a0dbd6d]
- Updated dependencies [4ce35fe]
- Updated dependencies [53071c0]
- Updated dependencies [4abb222]
- Updated dependencies [670bfa4]
- Updated dependencies [7c8564e]
- Updated dependencies [66d2f93]
- Updated dependencies [79b59a7]
- Updated dependencies [5cc55a7]
- Updated dependencies [3a12438]
- Updated dependencies [daf52b9]
- Updated dependencies [a856d97]
- Updated dependencies [c2503db]
- Updated dependencies [60cb005]
- Updated dependencies [54f044f]
- Updated dependencies [f0d97cd]
- Updated dependencies [b8fa243]
- Updated dependencies [09d905f]
- Updated dependencies [286bccd]
- Updated dependencies [4b2eb30]
- Updated dependencies [855e595]
- Updated dependencies [403027c]
- Updated dependencies [1c978f9]
- Updated dependencies [f0d3143]
- Updated dependencies [5703dfb]
- Updated dependencies [a62d32d]
- Updated dependencies [5f312f7]
- Updated dependencies [057e96d]
- Updated dependencies [41db374]
- Updated dependencies [700695c]
- Updated dependencies [1b0b5ca]
- Updated dependencies [04112e9]
- Updated dependencies [55f6d70]
- Updated dependencies [30f0900]
- Updated dependencies [9f86cca]
- Updated dependencies [2ed3641]
- Updated dependencies [628aaa5]
- Updated dependencies [b15b6d7]
- Updated dependencies [4319f8d]
- Updated dependencies [85e1f8e]
- Updated dependencies [e572615]
- Updated dependencies [64f6c42]
- Updated dependencies [4140c10]
- Updated dependencies [89d5637]
- Updated dependencies [bf94e29]
- Updated dependencies [ab63464]
- Updated dependencies [483564c]
- Updated dependencies [6dab23e]
- Updated dependencies [9aa4be8]
- Updated dependencies [2f76fd7]
- Updated dependencies [2e35fda]
- Updated dependencies [906c5ba]
- Updated dependencies [63cfad9]
- Updated dependencies [49d81ba]
- Updated dependencies [35ec68e]
- Updated dependencies [bb6e1f6]
- Updated dependencies [813ce6d]
- Updated dependencies [0ee4172]
- Updated dependencies [c0cefb6]
- Updated dependencies [840a1d5]
- Updated dependencies [cdd9b8a]
- Updated dependencies [75be9e9]
- Updated dependencies [dfe79bd]
- Updated dependencies [0914206]
- Updated dependencies [8ceb4ae]
- Updated dependencies [0344990]
- Updated dependencies [e493c0d]
- Updated dependencies [f99dca8]
- Updated dependencies [9678c9d]
- Updated dependencies [9e0b1c5]
- Updated dependencies [1330641]
- Updated dependencies [e4028e4]
- Updated dependencies [cacb5cf]
- Updated dependencies [b866287]
- Updated dependencies [8253aef]
- Updated dependencies [e5ea994]
- Updated dependencies [b18b9e1]
- Updated dependencies [2c5ce3f]
- Updated dependencies [8ce5ca8]
- Updated dependencies [67ee2d0]
- Updated dependencies [bdc9f7b]
- Updated dependencies [7b0fd05]
- Updated dependencies [0b638b8]
- Updated dependencies [817f353]
- Updated dependencies [f77bfd0]
- Updated dependencies [7ddb2e7]
- Updated dependencies [b7d985d]
- Updated dependencies [e124c5a]
- Updated dependencies [957b8d8]
- Updated dependencies [fde8a58]
- Updated dependencies [77c915a]
- Updated dependencies [b42c0c6]
- Updated dependencies [2dcc119]
- Updated dependencies [8727696]
- Updated dependencies [2721ee3]
- Updated dependencies [b198527]
- Updated dependencies [0eb60a1]
- Updated dependencies [f997587]
- Updated dependencies [7594451]
- Updated dependencies [bd4f7e4]
- Updated dependencies [0d3af83]
- Updated dependencies [58144d0]
- Updated dependencies [9f2eba1]
- Updated dependencies [931810c]
- Updated dependencies [cf4ed0f]
- Updated dependencies [75476c5]
- Updated dependencies [5dbe713]
- Updated dependencies [71e91d8]
- Updated dependencies [b982770]
- Updated dependencies [5521d3f]
- Updated dependencies [542d735]
- Updated dependencies [267aad5]
- Updated dependencies [81bcf31]
- Updated dependencies [0d09b6d]
- Updated dependencies [d78a199]
- Updated dependencies [afe6f33]
- Updated dependencies [d4afe89]
- Updated dependencies [5ad384d]
- Updated dependencies [8e549a7]
- Updated dependencies [062eb54]
- Updated dependencies [58e879b]
- Updated dependencies [b6cfff1]
- Updated dependencies [79ccdbe]
- Updated dependencies [0e43782]
- Updated dependencies [50e13e5]
- Updated dependencies [82d32cd]
- Updated dependencies [43ea28a]
- Updated dependencies [b7c1cef]
- Updated dependencies [a33e13a]
- Updated dependencies [332d20e]
- Updated dependencies [b2ba679]
- Updated dependencies [fddf777]
- Updated dependencies [3281b89]
- Updated dependencies [b12e55c]
- Updated dependencies [8ae4d3b]
- Updated dependencies [6c2513c]
- Updated dependencies [b8c3d16]
- Updated dependencies [9901303]
- Updated dependencies [2fef607]
- Updated dependencies [7867e47]
- Updated dependencies [b8304ce]
- Updated dependencies [c4f67fa]
- Updated dependencies [1953565]
- Updated dependencies [a11eb89]
- Updated dependencies [dd8c812]
- Updated dependencies [575b01e]
- Updated dependencies [e264d3c]
- Updated dependencies [3739adc]
- Updated dependencies [af0a0bc]
- Updated dependencies [216829d]
- Updated dependencies [44193ff]
- Updated dependencies [e4516c7]
- Updated dependencies [72b2dc2]
- Updated dependencies [87c852d]
- Updated dependencies [71ec484]
- Updated dependencies [abc7d20]
- Updated dependencies [71eeb1c]
- Updated dependencies [3f19a67]
- Updated dependencies [223024b]
- Updated dependencies [608f2d0]
- Updated dependencies [00db0a6]
- Updated dependencies [7f718a4]
- Updated dependencies [348aa96]
- Updated dependencies [9c59f98]
- Updated dependencies [dd7fa93]
- Updated dependencies [19ba709]
- Updated dependencies [e2917ba]
- Updated dependencies [60b912d]
- Updated dependencies [3924665]
- Updated dependencies [d865176]
- Updated dependencies [a2b5eeb]
- Updated dependencies [c3f7724]
- Updated dependencies [8e2438e]
- Updated dependencies [bf13c83]
- Updated dependencies [a9a887d]
- Updated dependencies [f53085c]
- Updated dependencies [2df3f6c]
- Updated dependencies [57a8888]
- Updated dependencies [d594f26]
- Updated dependencies [32f1340]
- Updated dependencies [e5b9613]
- Updated dependencies [8cd715e]
- Updated dependencies [0decd7a]
- Updated dependencies [6ca060e]
- Updated dependencies [4fe8f9c]
- Updated dependencies [b6e1ce0]
- Updated dependencies [17d7fb4]
- Updated dependencies [d53c294]
- Updated dependencies [3aa2667]
- Updated dependencies [240dbf4]
- Updated dependencies [54a9514]
- Updated dependencies [1de8abb]
- Updated dependencies [2343ae8]
- Updated dependencies [d77b1a7]
- Updated dependencies [0c7e317]
- Updated dependencies [62c4874]
- Updated dependencies [0f0a6f0]
- Updated dependencies [a8613e5]
- Updated dependencies [c204b4d]
- Updated dependencies [b3f0edd]
- Updated dependencies [b8ef19b]
- Updated dependencies [f2523c8]
- Updated dependencies [6fbd64e]
- Updated dependencies [3a8d39c]
- Updated dependencies [ef9cdb8]
- Updated dependencies [ed15d75]
- Updated dependencies [788bf15]
- Updated dependencies [279f668]
- Updated dependencies [2093a48]
- Updated dependencies [7b97877]
- Updated dependencies [c7f55b1]
- Updated dependencies [2f7657c]
- Updated dependencies [9323110]
- Updated dependencies [2bb203a]
- Updated dependencies [d785801]
- Updated dependencies [ec82202]
- Updated dependencies [2f1809d]
- Updated dependencies [f59c1fb]
- Updated dependencies [af43487]
- Updated dependencies [6b1fd59]
- Updated dependencies [4b769cf]
- Updated dependencies [daec68c]
- Updated dependencies [e30bffc]
- Updated dependencies [16242a4]
- Updated dependencies [085c03a]
- Updated dependencies [4305004]
- Updated dependencies [a911c35]
- Updated dependencies [31c5511]
- Updated dependencies [57b51b4]
- Updated dependencies [ac0b3f8]
- Updated dependencies [101e4f1]
- Updated dependencies [6b94a74]
- Updated dependencies [75f6cf6]
- Updated dependencies [ff0c2e6]
- Updated dependencies [b4d30dd]
- Updated dependencies [70e9a65]
- Updated dependencies [50ec277]
- Updated dependencies [84e1dda]
- Updated dependencies [4124c51]
- Updated dependencies [ea1b582]
- Updated dependencies [ec4172b]
- Updated dependencies [998477a]
- Updated dependencies [062cdfd]
- Updated dependencies [e3979fe]
- Updated dependencies [b5017a7]
- Updated dependencies [b1397f4]
- Updated dependencies [3282f56]
- Updated dependencies [57e7b1b]
- Updated dependencies [3a4483a]
- Updated dependencies [c66ac7c]
- Updated dependencies [61d4cd1]
- Updated dependencies [47bde6e]
- Updated dependencies [9cb1a00]
- Updated dependencies [3a3d489]
- Updated dependencies [357fa7c]
- Updated dependencies [4f1ade7]
- Updated dependencies [9097cf5]
- Updated dependencies [62d85dd]
- Updated dependencies [51b709e]
- Updated dependencies [d38a3e0]
- Updated dependencies [3868da3]
- Updated dependencies [b432707]
- Updated dependencies [66af07b]
- Updated dependencies [cf606e8]
- Updated dependencies [b77865a]
- Updated dependencies [c8372a5]
- Updated dependencies [8c019ae]
- Updated dependencies [985f634]
- Updated dependencies [904c8c2]
- Updated dependencies [1218c62]
- Updated dependencies [2f4f747]
- Updated dependencies [d92c955]
- Updated dependencies [2865836]
- Updated dependencies [6084f21]
- Updated dependencies [e4d4384]
- Updated dependencies [f2c345c]
- Updated dependencies [fce91e7]
- Updated dependencies [0ce7197]
- Updated dependencies [7ec0717]
- Updated dependencies [9adf65a]
- Updated dependencies [1964019]
- Updated dependencies [7000a04]
- Updated dependencies [dc12188]
- Updated dependencies [537cb8d]
- Updated dependencies [04b4275]
- Updated dependencies [1f6723d]
- Updated dependencies [0abbc55]
- Updated dependencies [948877c]
- Updated dependencies [14e3dae]
- Updated dependencies [303bf29]
- Updated dependencies [be10c87]
- Updated dependencies [9042ea2]
- Updated dependencies [5e02acd]
- Updated dependencies [3fc0d8e]
- Updated dependencies [e93ff4c]
- Updated dependencies [4725a7f]
- Updated dependencies [583d267]
- Updated dependencies [deaccaf]
- Updated dependencies [fcf2dba]
- Updated dependencies [4dcdc62]
- Updated dependencies [cbb6cc7]
- Updated dependencies [e6a8ff4]
- Updated dependencies [5bc69c1]
- Updated dependencies [1e71fd3]
- Updated dependencies [6f1bdce]
- Updated dependencies [ce09dfc]
- Updated dependencies [c3f6d9b]
- Updated dependencies [64e45c8]
- Updated dependencies [55ceab6]
- Updated dependencies [5961162]
- Updated dependencies [d5e1e1f]
- Updated dependencies [16dd187]
- Updated dependencies [e5ddaed]
- Updated dependencies [1d2da78]
- Updated dependencies [5a4267c]
- Updated dependencies [8722113]
- Updated dependencies [cc3ec77]
- Updated dependencies [a57e4d0]
- Updated dependencies [2538025]
- Updated dependencies [1533e53]
- Updated dependencies [8554325]
- Updated dependencies [720c959]
- Updated dependencies [acac7de]
- Updated dependencies [5fc1af5]
- Updated dependencies [b3426bb]
- Updated dependencies [c4fc7f7]
- Updated dependencies [b928dfa]
- Updated dependencies [80e389f]
- Updated dependencies [0ba68ef]
- Updated dependencies [e2f5e0d]
- Updated dependencies [cc023f7]
- Updated dependencies [d2ecd4a]
- Updated dependencies [fc38933]
- Updated dependencies [598e00f]
- Updated dependencies [45e73eb]
- Updated dependencies [cebc2c9]
- Updated dependencies [d69fea2]
- Updated dependencies [3e09d27]
- Updated dependencies [01defbe]
- Updated dependencies [ec3da5d]
- Updated dependencies [8d8c6e7]
- Updated dependencies [ba9b70e]
- Updated dependencies [571fe68]
- Updated dependencies [e382f0c]
- Updated dependencies [90ed4a4]
- Updated dependencies [efe931a]
- Updated dependencies [86bfcdb]
- Updated dependencies [789de43]
- Updated dependencies [9f009b4]
- Updated dependencies [7e56bcd]
- Updated dependencies [7b0e5f2]
- Updated dependencies [d12f4bc]
- Updated dependencies [186ed2c]
- Updated dependencies [55a5c60]
- Updated dependencies [e8bd4fe]
- Updated dependencies [6a9b881]
- Updated dependencies [f538f97]
- Updated dependencies [4d577e6]
- Updated dependencies [1253d61]
- Updated dependencies [981c6d0]
- Updated dependencies [c3efa4f]
- Updated dependencies [59f7628]
- Updated dependencies [f7b15da]
- Updated dependencies [c8aee2c]
- Updated dependencies [df1abff]
- Updated dependencies [70641aa]
- Updated dependencies [93f029a]
- Updated dependencies [9e538e7]
- Updated dependencies [eabc54d]
- Updated dependencies [a98c065]
- Updated dependencies [50561fb]
- Updated dependencies [1a6cd03]
- Updated dependencies [3ae7d67]
- Updated dependencies [cd8dbeb]
- Updated dependencies [178b537]
- Updated dependencies [22028f2]
- Updated dependencies [8cfcf38]
- Updated dependencies [1d4a53f]
- Updated dependencies [ae51a90]
- Updated dependencies [94a5354]
- Updated dependencies [cc980ed]
- Updated dependencies [d7bb55f]
- Updated dependencies [8704be1]
- Updated dependencies [e9dd1de]
- Updated dependencies [9fbfe6e]
- Updated dependencies [d530831]
- Updated dependencies [f8c506f]
- Updated dependencies [1e6d789]
- Updated dependencies [351fc27]
- Updated dependencies [440ce81]
- Updated dependencies [aa3ff60]
- Updated dependencies [52bf576]
- Updated dependencies [63cf84c]
- Updated dependencies [f31f796]
- Updated dependencies [71bbae4]
- Updated dependencies [81f9522]
- Updated dependencies [4763411]
- Updated dependencies [9c86a40]
- Updated dependencies [02c327b]
- Updated dependencies [761c861]
- Updated dependencies [4041d91]
- Updated dependencies [9ef5dca]
- Updated dependencies [f2e0c06]
- Updated dependencies [73930b2]
- Updated dependencies [1e5423f]
- Updated dependencies [c63f6d8]
- Updated dependencies [6682bcb]
- Updated dependencies [d166dc7]
- Updated dependencies [d205ad2]
- Updated dependencies [1b7678a]
- Updated dependencies [c9c8868]
- Updated dependencies [1e254be]
- Updated dependencies [7aa9d14]
- Updated dependencies [99853a8]
- Updated dependencies [09d7263]
- Updated dependencies [531b374]
- Updated dependencies [71218f2]
- Updated dependencies [1799e25]
- Updated dependencies [81f82e3]
- Updated dependencies [03e3777]
- Updated dependencies [88c64a0]
- Updated dependencies [8be664d]
- Updated dependencies [6a39b4d]
- Updated dependencies [a2f00f6]
- Updated dependencies [acf7aea]
- Updated dependencies [48431ca]
- Updated dependencies [bfb6d80]
- Updated dependencies [dab2d83]
- Updated dependencies [b3f2369]
- Updated dependencies [232db41]
- Updated dependencies [2885924]
- Updated dependencies [83c2b1b]
- Updated dependencies [7fb38be]
- Updated dependencies [dcf3ad6]
- Updated dependencies [2a4d99e]
- Updated dependencies [79deef5]
- Updated dependencies [207a291]
- Updated dependencies [bec3778]
- Updated dependencies [4de7f7a]
- Updated dependencies [f208d04]
- Updated dependencies [73f1e59]
- Updated dependencies [4ce7a3d]
- Updated dependencies [0aee903]
- Updated dependencies [e61399c]
- Updated dependencies [83b08a3]
- Updated dependencies [cb3b967]
- Updated dependencies [51ee7a4]
- Updated dependencies [8d59280]
- Updated dependencies [1de1f58]
- Updated dependencies [aef1cf1]
- Updated dependencies [26f407a]
- Updated dependencies [9e9fcab]
- Updated dependencies [a87c0fb]
- Updated dependencies [02e1ae5]
- Updated dependencies [a054adc]
- Updated dependencies [3caf13f]
- Updated dependencies [5a96028]
- Updated dependencies [567073e]
- Updated dependencies [b7916c6]
- Updated dependencies [fe808a2]
- Updated dependencies [1402dd2]
- Updated dependencies [0c53a6d]
- Updated dependencies [4bdffc8]
- Updated dependencies [ff650ba]
- Updated dependencies [9195e4e]
- Updated dependencies [5795d6f]
- Updated dependencies [3be9acc]
- Updated dependencies [68b7557]
- Updated dependencies [cc3872d]
- Updated dependencies [81e50d7]
- Updated dependencies [5f1e773]
- Updated dependencies [5cbbd6f]
- Updated dependencies [a8c3461]
- Updated dependencies [8365955]
- Updated dependencies [cee533e]
- Updated dependencies [a923eaa]
- Updated dependencies [b505ad6]
- Updated dependencies [457d771]
- Updated dependencies [9b9ded2]
- Updated dependencies [05e8906]
- Updated dependencies [2f99b5a]
- Updated dependencies [cf7dc5c]
- Updated dependencies [d08c387]
- Updated dependencies [7fcc25d]
- Updated dependencies [620d06b]
- Updated dependencies [3999c9d]
- Updated dependencies [5c8c99a]
- Updated dependencies [e05dc21]
- Updated dependencies [58b025c]
- Updated dependencies [e16a6a5]
- Updated dependencies [b0edb0a]
- Updated dependencies [d6f9f7a]
- Updated dependencies [03858ae]
- Updated dependencies [c6eab6e]
- Updated dependencies [2354557]
- Updated dependencies [306e8a2]
- Updated dependencies [2168647]
- Updated dependencies [7c271ce]
- Updated dependencies [ae92c25]
- Updated dependencies [5b6316e]
- Updated dependencies [737ca24]
- Updated dependencies [543354a]
- Updated dependencies [fe757a8]
- Updated dependencies [2b28311]
- Updated dependencies [645d6a3]
- Updated dependencies [df9116b]
- Updated dependencies [5e08575]
- Updated dependencies [a42556b]
- Updated dependencies [c4eeeee]
- Updated dependencies [d0d885a]
- Updated dependencies [92cdc27]
- Updated dependencies [212b4be]
- Updated dependencies [73d6301]
- Updated dependencies [b33c321]
- Updated dependencies [447b7eb]
- Updated dependencies [bd52202]
- Updated dependencies [7a09919]
- Updated dependencies [1590fdb]
- Updated dependencies [b12b86b]
- Updated dependencies [722ebe0]
- Updated dependencies [260ff6d]
- Updated dependencies [8e35b7c]
- Updated dependencies [5cb1819]
- Updated dependencies [595aa8e]
- Updated dependencies [72ed932]
- Updated dependencies [3f47717]
- Updated dependencies [9f655c1]
- Updated dependencies [1e6a324]
- Updated dependencies [6bdc4e5]
- Updated dependencies [821e6a6]
- Updated dependencies [0a94945]
- Updated dependencies [672e982]
- Updated dependencies [92ae21e]
- Updated dependencies [98f32fd]
- Updated dependencies [bd84d60]
- Updated dependencies [a3e2776]
- Updated dependencies [3fe1408]
- Updated dependencies [c939674]
- Updated dependencies [c6ca36a]
- Updated dependencies [a843156]
- Updated dependencies [cc1fb41]
- Updated dependencies [b8b5d3f]
- Updated dependencies [c78b4be]
- Updated dependencies [09dd488]
- Updated dependencies [69c70ff]
- Updated dependencies [1d55856]
- Updated dependencies [78538c7]
- Updated dependencies [08a9fe6]
- Updated dependencies [7a30e2f]
- Updated dependencies [3e9a00f]
- Updated dependencies [3a0aed9]
- Updated dependencies [0eebdbb]
- Updated dependencies [12bdf0f]
- Updated dependencies [6b46d92]
- Updated dependencies [8617731]
- Updated dependencies [b99492f]
- Updated dependencies [5122f54]
- Updated dependencies [1a7f71c]
- Updated dependencies [4abc6bf]
- Updated dependencies [28da173]
- Updated dependencies [8d24462]
- Updated dependencies [a7dadf4]
- Updated dependencies [53d2702]
- Updated dependencies [a323edf]
- Updated dependencies [f9e7432]
- Updated dependencies [ec15906]
- Updated dependencies [32a0c58]
- Updated dependencies [90168db]
- Updated dependencies [c0c49fa]
- Updated dependencies [d74686f]
- Updated dependencies [24769e9]
- Updated dependencies [8294fdb]
- Updated dependencies [22e7127]
- Updated dependencies [d407e4b]
- Updated dependencies [89f14f2]
- Updated dependencies [377b0e0]
- Updated dependencies [914b1f1]
- Updated dependencies [b3b6d12]
- Updated dependencies [0af63ec]
- Updated dependencies [b6681bc]
- Updated dependencies [fe231cd]
- Updated dependencies [f111104]
- Updated dependencies [dd91362]
- Updated dependencies [6f40c5a]
- Updated dependencies [78a2035]
- Updated dependencies [5110a44]
- Updated dependencies [6e18c29]
  - @cotal-ai/auth@0.101.0
  - @cotal-ai/workspace@0.101.0
  - @cotal-ai/cli@0.101.0
  - @cotal-ai/connector-core@0.101.0
  - @cotal-ai/runtime@0.101.0
  - @cotal-ai/core@0.101.0
  - @cotal-ai/manager@0.101.0
  - @cotal-ai/delivery@0.101.0
  - @cotal-ai/seat@0.101.0

## 0.100.2

### Patch Changes

- Updated dependencies [7c055cf]
- Updated dependencies [6b27db6]
- Updated dependencies [c771bd9]
- Updated dependencies [678a8c6]
- Updated dependencies [8d81c12]
- Updated dependencies [713a9a9]
- Updated dependencies [48240a5]
- Updated dependencies [c91e708]
- Updated dependencies [f6d6e2a]
- Updated dependencies [bb4145f]
  - @cotal-ai/cli@0.100.2
  - @cotal-ai/auth@0.100.2
  - @cotal-ai/connector-core@0.100.2
  - @cotal-ai/core@0.100.2
  - @cotal-ai/manager@0.100.2
  - @cotal-ai/workspace@0.100.2
  - @cotal-ai/delivery@0.100.2
  - @cotal-ai/runtime@0.100.2
  - @cotal-ai/seat@0.100.2

## 0.100.1

### Patch Changes

- Updated dependencies [ced5b4e]
- Updated dependencies [8bb8900]
- Updated dependencies [546b661]
- Updated dependencies [624396e]
- Updated dependencies [b1d2cb5]
- Updated dependencies [7082ed8]
- Updated dependencies [4bce73e]
  - @cotal-ai/auth@0.100.1
  - @cotal-ai/core@0.100.1
  - @cotal-ai/cli@0.100.1
  - @cotal-ai/delivery@0.100.1
  - @cotal-ai/manager@0.100.1
  - @cotal-ai/connector-core@0.100.1
  - @cotal-ai/runtime@0.100.1
  - @cotal-ai/workspace@0.100.1
  - @cotal-ai/seat@0.100.1

## 0.100.0

### Patch Changes

- Updated dependencies [7e62dcf]
- Updated dependencies [0aa2ca7]
- Updated dependencies [bd797cd]
- Updated dependencies [4e6bc19]
- Updated dependencies [8c4894e]
- Updated dependencies [776eb6c]
- Updated dependencies [769c5d2]
- Updated dependencies [a78af23]
- Updated dependencies [762a9eb]
- Updated dependencies [da15900]
- Updated dependencies [1089733]
- Updated dependencies [6c415a0]
- Updated dependencies [e026868]
- Updated dependencies [53f688c]
- Updated dependencies [5b73632]
- Updated dependencies [117a998]
- Updated dependencies [4b8ac08]
- Updated dependencies [bd17d7e]
- Updated dependencies [9eed6bc]
- Updated dependencies [ec3e499]
- Updated dependencies [a464a24]
- Updated dependencies [9cbcf51]
- Updated dependencies [c8b8f7e]
- Updated dependencies [f615bbb]
- Updated dependencies [4964459]
- Updated dependencies [532ba71]
- Updated dependencies [02ad0fb]
- Updated dependencies [f5424e1]
- Updated dependencies [3ec07a5]
- Updated dependencies [a4e37f4]
- Updated dependencies [cd60efb]
- Updated dependencies [72c4595]
- Updated dependencies [918d0e5]
- Updated dependencies [fb51349]
- Updated dependencies [869d26f]
- Updated dependencies [2c21df1]
- Updated dependencies [3bb7510]
- Updated dependencies [83f8e0a]
- Updated dependencies [31d6f87]
- Updated dependencies [b77a47a]
- Updated dependencies [ba5a685]
- Updated dependencies [f2367fb]
- Updated dependencies [f55ff3a]
- Updated dependencies [c8550cc]
- Updated dependencies [ba23d00]
- Updated dependencies [4a2a2fc]
- Updated dependencies [4c07737]
- Updated dependencies [9466591]
- Updated dependencies [cff6115]
- Updated dependencies [ac5a105]
- Updated dependencies [d235fb0]
- Updated dependencies [0e729b5]
- Updated dependencies [d224f3a]
- Updated dependencies [37f4a75]
- Updated dependencies [5d89494]
- Updated dependencies [28f3ca0]
- Updated dependencies [73cd25b]
- Updated dependencies [3f4c6ae]
- Updated dependencies [0934f70]
- Updated dependencies [2f64d94]
- Updated dependencies [b926b5c]
- Updated dependencies [cdceff6]
- Updated dependencies [773e6d3]
- Updated dependencies [2af4161]
- Updated dependencies [42d9ea1]
- Updated dependencies [1950421]
- Updated dependencies [8500c51]
- Updated dependencies [51170cb]
- Updated dependencies [8360fbf]
- Updated dependencies [f0aebea]
- Updated dependencies [047b289]
- Updated dependencies [944be3c]
- Updated dependencies [f9c0ae6]
- Updated dependencies [346bb62]
- Updated dependencies [63aa48a]
- Updated dependencies [e47a4ab]
- Updated dependencies [9b21dcc]
- Updated dependencies [96cc9c8]
- Updated dependencies [152e236]
- Updated dependencies [5242839]
- Updated dependencies [7359625]
- Updated dependencies [1fb2b06]
- Updated dependencies [49d88b5]
- Updated dependencies [afb587c]
- Updated dependencies [ca4ce70]
- Updated dependencies [b9ddce8]
- Updated dependencies [f89fb86]
- Updated dependencies [ec23461]
- Updated dependencies [b24190d]
- Updated dependencies [e0d1edf]
- Updated dependencies [fe0bad6]
- Updated dependencies [393e0a0]
- Updated dependencies [74315ea]
- Updated dependencies [b5bb4e1]
- Updated dependencies [4ebface]
- Updated dependencies [043939b]
- Updated dependencies [72272d6]
- Updated dependencies [4a8f6b6]
- Updated dependencies [183fa2a]
- Updated dependencies [19f64b8]
- Updated dependencies [2f8b98b]
- Updated dependencies [6471d27]
- Updated dependencies [c807eeb]
- Updated dependencies [41e50de]
- Updated dependencies [a80904f]
- Updated dependencies [af26abf]
- Updated dependencies [b079d7d]
- Updated dependencies [0b4597a]
- Updated dependencies [fd4218e]
- Updated dependencies [d666ad3]
- Updated dependencies [8f5b9b1]
- Updated dependencies [2288d6b]
- Updated dependencies [9e5b8a7]
- Updated dependencies [c20ed79]
- Updated dependencies [dfd4bf6]
- Updated dependencies [25d7780]
- Updated dependencies [b0bf2e1]
- Updated dependencies [85213b4]
- Updated dependencies [f8d928a]
- Updated dependencies [4f58a3c]
- Updated dependencies [2812cd4]
- Updated dependencies [844a07e]
- Updated dependencies [0caaa99]
- Updated dependencies [a1f38cd]
- Updated dependencies [0284080]
- Updated dependencies [b1919f5]
- Updated dependencies [38723ac]
- Updated dependencies [0132531]
- Updated dependencies [91160f5]
- Updated dependencies [d29311b]
- Updated dependencies [9011309]
- Updated dependencies [2842576]
- Updated dependencies [8998adc]
- Updated dependencies [679e2e3]
- Updated dependencies [c650dfc]
- Updated dependencies [28a9e11]
- Updated dependencies [1e9c0f4]
- Updated dependencies [60e0cee]
- Updated dependencies [88a07bc]
- Updated dependencies [e674ef3]
- Updated dependencies [f4d074b]
- Updated dependencies [a4ecc63]
- Updated dependencies [86061e2]
- Updated dependencies [9ce709c]
- Updated dependencies [ba6354e]
- Updated dependencies [e091aa8]
- Updated dependencies [e54b869]
- Updated dependencies [9234229]
  - @cotal-ai/workspace@0.100.0
  - @cotal-ai/cli@0.100.0
  - @cotal-ai/auth@0.100.0
  - @cotal-ai/core@0.100.0
  - @cotal-ai/delivery@0.100.0
  - @cotal-ai/manager@0.100.0
  - @cotal-ai/connector-core@0.100.0
  - @cotal-ai/runtime@0.100.0
  - @cotal-ai/seat@0.100.0

## 0.99.3

### Patch Changes

- Updated dependencies [96325dc]
- Updated dependencies [965af11]
- Updated dependencies [15effd7]
- Updated dependencies [0da5225]
- Updated dependencies [4da7b78]
- Updated dependencies [d91e746]
  - @cotal-ai/core@0.99.3
  - @cotal-ai/cli@0.99.3
  - @cotal-ai/workspace@0.99.3
  - @cotal-ai/connector-core@0.99.3
  - @cotal-ai/auth@0.99.3
  - @cotal-ai/delivery@0.99.3
  - @cotal-ai/manager@0.99.3
  - @cotal-ai/runtime@0.99.3
  - @cotal-ai/seat@0.99.3

## 0.99.2

### Patch Changes

- Updated dependencies [74a688d]
- Updated dependencies [8b7d625]
  - @cotal-ai/core@0.99.2
  - @cotal-ai/workspace@0.99.2
  - @cotal-ai/auth@0.99.2
  - @cotal-ai/cli@0.99.2
  - @cotal-ai/connector-core@0.99.2
  - @cotal-ai/delivery@0.99.2
  - @cotal-ai/manager@0.99.2
  - @cotal-ai/runtime@0.99.2
  - @cotal-ai/seat@0.99.2

## 0.99.1

### Patch Changes

- Updated dependencies [1708ce5]
- Updated dependencies [50de78d]
- Updated dependencies [636cb2c]
- Updated dependencies [e96ca39]
- Updated dependencies [6661221]
- Updated dependencies [cce57c1]
- Updated dependencies [bcc22a2]
  - @cotal-ai/core@0.99.1
  - @cotal-ai/workspace@0.99.1
  - @cotal-ai/cli@0.99.1
  - @cotal-ai/auth@0.99.1
  - @cotal-ai/connector-core@0.99.1
  - @cotal-ai/delivery@0.99.1
  - @cotal-ai/manager@0.99.1
  - @cotal-ai/runtime@0.99.1
  - @cotal-ai/seat@0.99.1

## 0.99.0

### Patch Changes

- Updated dependencies [8aac50d]
- Updated dependencies [6999190]
  - @cotal-ai/workspace@0.99.0
  - @cotal-ai/cli@0.99.0
  - @cotal-ai/auth@0.99.0
  - @cotal-ai/delivery@0.99.0
  - @cotal-ai/manager@0.99.0
  - @cotal-ai/runtime@0.99.0
  - @cotal-ai/connector-core@0.99.0
  - @cotal-ai/core@0.99.0
  - @cotal-ai/seat@0.99.0

## 0.98.0

### Minor Changes

- 92f44b7: `cotal daemon … --daemon-home <dir>` runs and reaches a separate daemon whose state lives in that directory: its own sign-in session, per-space identity, register request and service store, its own socket under `$XDG_RUNTIME_DIR/cotal/home-<hash>/daemon.sock`, and a lifetime lock at `<dir>/daemon.lock` that `serve` holds while it runs. The directory must already exist as an absolute 0700 directory you own, and cannot be the Cotal home. It runs beside the default daemon and copies nothing from it, so it needs its own `login`, `register` and owner approval. Spaces are still read from the shared Cotal home's mesh registry. Clients send nothing unless the process at that socket is the lock's live owner. A second `serve` for the same home refuses `CONFLICT` (`LOCK_HELD`), and a socket left by a killed daemon is still refused and never removed. Without the flag nothing changes.

### Patch Changes

- Updated dependencies [b6e3fba]
- Updated dependencies [d4c13db]
- Updated dependencies [c445511]
  - @cotal-ai/core@0.98.0
  - @cotal-ai/connector-core@0.98.0
  - @cotal-ai/auth@0.98.0
  - @cotal-ai/cli@0.98.0
  - @cotal-ai/delivery@0.98.0
  - @cotal-ai/manager@0.98.0
  - @cotal-ai/runtime@0.98.0
  - @cotal-ai/workspace@0.98.0
  - @cotal-ai/seat@0.98.0

## 0.97.1

### Patch Changes

- Updated dependencies [0c858f4]
- Updated dependencies [68ab046]
- Updated dependencies [aa8d11e]
  - @cotal-ai/auth@0.97.1
  - @cotal-ai/core@0.97.1
  - @cotal-ai/cli@0.97.1
  - @cotal-ai/manager@0.97.1
  - @cotal-ai/connector-core@0.97.1
  - @cotal-ai/delivery@0.97.1
  - @cotal-ai/runtime@0.97.1
  - @cotal-ai/workspace@0.97.1
  - @cotal-ai/seat@0.97.1

## 0.97.0

### Minor Changes

- f4529ef: Bind the daemon's existing void machine-status responder using the stock verified guest serve grant. Each serving credential is checked against the registered authority's issuer identity and the unchanged embedded contract. Flush the responder before ready, bind replacement connections, and stop responders on disconnect. Callers still need explicit exact-instance grants; the public descriptor identifies the endpoint and derived owner token and includes protocol and command schemas. No hostname, machine metadata or vitals are returned.

### Patch Changes

- Updated dependencies [624e71f]
- Updated dependencies [ec7dbfc]
- Updated dependencies [352bbe7]
- Updated dependencies [030fba8]
- Updated dependencies [9c193e5]
- Updated dependencies [d03c223]
- Updated dependencies [a5b5731]
- Updated dependencies [e2fc5e1]
- Updated dependencies [1321eb8]
  - @cotal-ai/core@0.97.0
  - @cotal-ai/auth@0.97.0
  - @cotal-ai/cli@0.97.0
  - @cotal-ai/workspace@0.97.0
  - @cotal-ai/connector-core@0.97.0
  - @cotal-ai/delivery@0.97.0
  - @cotal-ai/manager@0.97.0
  - @cotal-ai/runtime@0.97.0
  - @cotal-ai/seat@0.97.0

## 0.96.1

### Patch Changes

- 2c7fd83: Add `cotal daemon service-connect`, `service-disconnect` and `service-status` on Linux. The running daemon connects to a space as its own approved service, using the stock service renewal, and reports `connected` only when the broker accepted the connection and the space accepted it as ready. Approval pending, a refusal, an unreachable space, a lost broker connection and a revocation are each reported as not connected. While the daemon runs, the connection renews and reconnects on its own; a restarted daemon starts disconnected until `service-connect` runs again, and stopping the daemon closes it.
- @cotal-ai/connector-core@0.96.1
  - @cotal-ai/auth@0.96.1
  - @cotal-ai/cli@0.96.1
  - @cotal-ai/delivery@0.96.1
  - @cotal-ai/manager@0.96.1
  - @cotal-ai/runtime@0.96.1
  - @cotal-ai/core@0.96.1
  - @cotal-ai/seat@0.96.1
  - @cotal-ai/workspace@0.96.1

## 0.96.0

### Patch Changes

- Updated dependencies [083205e]
  - @cotal-ai/core@0.96.0
  - @cotal-ai/auth@0.96.0
  - @cotal-ai/connector-core@0.96.0
  - @cotal-ai/cli@0.96.0
  - @cotal-ai/delivery@0.96.0
  - @cotal-ai/manager@0.96.0
  - @cotal-ai/runtime@0.96.0
  - @cotal-ai/workspace@0.96.0
  - @cotal-ai/seat@0.96.0

## 0.95.2

### Patch Changes

- 393870a: Usage telemetry at `regular` now carries a failure's error text: `errorMessage` with quoted values, URLs, email addresses, IP addresses, paths and token-shaped runs masked, and `errorStack` with at most 12 frames whose paths are cut down to their part inside `node_modules`. docs/telemetry.md lists the masking rules and notes that the intake derives a country from the request address without storing it.
- Updated dependencies [393870a]
  - @cotal-ai/cli@0.95.2
  - @cotal-ai/connector-core@0.95.2
  - @cotal-ai/auth@0.95.2
  - @cotal-ai/delivery@0.95.2
  - @cotal-ai/manager@0.95.2
  - @cotal-ai/runtime@0.95.2
  - @cotal-ai/core@0.95.2
  - @cotal-ai/seat@0.95.2
  - @cotal-ai/workspace@0.95.2

## 0.95.1

### Patch Changes

- 3571fdf: `cotal daemon register` reports what actually happened when nothing reached the space. A sign-in the provider rejected is `AUTH_REQUIRED` with the sign-in step, and any other failure before sending is `DEPENDENCY_UNAVAILABLE`; only an answer that may have reached the space is `OPERATION_UNKNOWN`. A space refusal reason or pending phase the daemon does not recognize is reported as `UNRECOGNIZED`, and the space's own text is never shown.
- 047d68f: Add `cotal daemon register --space <s>` on Linux. The running daemon requests its own service registration with a space through the space's stock service authority, signed in as this machine, and reports the answer: `approval-required`, `pending` or `registered`. Registration is not activation or serving, so the machine is not connected yet. The request ID is saved before the first send and replayed unchanged on every later call, including after a restart. A space without service endpoints, and every other readiness failure from `connect-check`, refuses without sending anything. A refusal by the space owner is reported with the space's reason. The daemon never approves itself, binds its own name, or touches a Manager.
- @cotal-ai/connector-core@0.95.1
  - @cotal-ai/auth@0.95.1
  - @cotal-ai/cli@0.95.1
  - @cotal-ai/delivery@0.95.1
  - @cotal-ai/manager@0.95.1
  - @cotal-ai/runtime@0.95.1
  - @cotal-ai/core@0.95.1
  - @cotal-ai/seat@0.95.1
  - @cotal-ai/workspace@0.95.1

## 0.95.0

### Patch Changes

- Updated dependencies [b7acdcc]
  - @cotal-ai/cli@0.95.0
  - @cotal-ai/workspace@0.95.0
  - @cotal-ai/auth@0.95.0
  - @cotal-ai/delivery@0.95.0
  - @cotal-ai/manager@0.95.0
  - @cotal-ai/runtime@0.95.0
  - @cotal-ai/connector-core@0.95.0
  - @cotal-ai/core@0.95.0
  - @cotal-ai/seat@0.95.0

## 0.94.7

### Patch Changes

- a1c9a19: Add `cotal daemon connect-check --space <s>` on Linux. The running daemon checks whether it could register with a space as its own service, separate from any Manager. It reads the space's registration on this machine, its own sign-in, and the space's public account identity from the auth service. It registers nothing and holds no credential. A space that does not host service endpoints, an unregistered space, a space without user sign-in, a machine that is not signed in, and an unreachable or unusable auth service each refuse with a typed code. The daemon does not fall back to anything else. The first success creates the daemon's own per-space identity (an instance ID and the pinned account, no credential). A later different account refuses and changes nothing.
- @cotal-ai/connector-core@0.94.7
  - @cotal-ai/auth@0.94.7
  - @cotal-ai/cli@0.94.7
  - @cotal-ai/delivery@0.94.7
  - @cotal-ai/manager@0.94.7
  - @cotal-ai/runtime@0.94.7
  - @cotal-ai/core@0.94.7
  - @cotal-ai/seat@0.94.7
  - @cotal-ai/workspace@0.94.7

## 0.94.6

### Patch Changes

- Updated dependencies [ba9155a]
- Updated dependencies [520c66b]
- Updated dependencies [dd16ed8]
  - @cotal-ai/workspace@0.94.6
  - @cotal-ai/manager@0.94.6
  - @cotal-ai/cli@0.94.6
  - @cotal-ai/core@0.94.6
  - @cotal-ai/auth@0.94.6
  - @cotal-ai/delivery@0.94.6
  - @cotal-ai/runtime@0.94.6
  - @cotal-ai/connector-core@0.94.6
  - @cotal-ai/seat@0.94.6

## 0.94.5

### Patch Changes

- 56c1062: Add `cotal daemon login` on Linux. The running daemon signs in with device approval through the same flow as `cotal login` and keeps the session in the machine's Cotal home. The command shows only the approval link, code and expiry, then the signed-in account. No session token crosses the local endpoint. One sign-in runs at a time. Ctrl-C or a dropped connection requests cancellation. If it takes effect before persistence, nothing is saved, even if device approval already happened. An already-completed attempt remains completed; cancellation revokes nothing at the provider. A failed sign-in is reported with a fixed sentence per reason and never relays the provider's error text. A denial, an expired code or an unreachable provider saves nothing. Any other failure may come after the session was saved, and the command says so. `status` keeps answering during a sign-in. Each connection may send at most 64 requests.
- Updated dependencies [2ff5fc8]
- Updated dependencies [4b64fe7]
  - @cotal-ai/cli@0.94.5
  - @cotal-ai/workspace@0.94.5
  - @cotal-ai/manager@0.94.5
  - @cotal-ai/auth@0.94.5
  - @cotal-ai/delivery@0.94.5
  - @cotal-ai/runtime@0.94.5
  - @cotal-ai/connector-core@0.94.5
  - @cotal-ai/core@0.94.5
  - @cotal-ai/seat@0.94.5

## 0.94.4

### Patch Changes

- Updated dependencies [489e9c6]
- Updated dependencies [464413c]
  - @cotal-ai/connector-core@0.94.4
  - @cotal-ai/workspace@0.94.4
  - @cotal-ai/manager@0.94.4
  - @cotal-ai/cli@0.94.4
  - @cotal-ai/auth@0.94.4
  - @cotal-ai/delivery@0.94.4
  - @cotal-ai/runtime@0.94.4
  - @cotal-ai/core@0.94.4
  - @cotal-ai/seat@0.94.4

## 0.94.3

### Patch Changes

- Updated dependencies [606059c]
  - @cotal-ai/auth@0.94.3
  - @cotal-ai/cli@0.94.3
  - @cotal-ai/manager@0.94.3
  - @cotal-ai/connector-core@0.94.3
  - @cotal-ai/delivery@0.94.3
  - @cotal-ai/runtime@0.94.3
  - @cotal-ai/core@0.94.3
  - @cotal-ai/seat@0.94.3
  - @cotal-ai/workspace@0.94.3

## 0.94.2

### Patch Changes

- Updated dependencies [454cb0e]
  - @cotal-ai/connector-core@0.94.2
  - @cotal-ai/auth@0.94.2
  - @cotal-ai/manager@0.94.2
  - @cotal-ai/cli@0.94.2
  - @cotal-ai/delivery@0.94.2
  - @cotal-ai/runtime@0.94.2
  - @cotal-ai/core@0.94.2
  - @cotal-ai/seat@0.94.2
  - @cotal-ai/workspace@0.94.2

## 0.94.1

### Patch Changes

- bb95f28: Add `cotal daemon serve` and `cotal daemon status` on Linux. `serve` runs the local machine daemon in the foreground and serves an owner-only status endpoint at `$XDG_RUNTIME_DIR/cotal/daemon.sock`. `status` reads its state, version, process ID and uptime over that endpoint. Both commands refuse a runtime directory that is not owned by the current user or is not mode 0700. The status client also checks socket ownership and mode 0600. The server never removes a pre-existing socket-path entry and drops connections from other users. A socket left by a killed daemon makes the next `serve` refuse with `CONFLICT` and a manual recovery. This release does not sign in, start a Manager or install a system service.
- Updated dependencies [bb95f28]
  - @cotal-ai/cli@0.94.1
  - @cotal-ai/connector-core@0.94.1
  - @cotal-ai/auth@0.94.1
  - @cotal-ai/delivery@0.94.1
  - @cotal-ai/manager@0.94.1
  - @cotal-ai/runtime@0.94.1
  - @cotal-ai/core@0.94.1
  - @cotal-ai/seat@0.94.1
  - @cotal-ai/workspace@0.94.1

## 0.94.0

### Patch Changes

- Updated dependencies [a7aa9e0]
- Updated dependencies [1caaf63]
- Updated dependencies [311a26e]
- Updated dependencies [a0db172]
  - @cotal-ai/auth@0.94.0
  - @cotal-ai/core@0.94.0
  - @cotal-ai/cli@0.94.0
  - @cotal-ai/manager@0.94.0
  - @cotal-ai/connector-core@0.94.0
  - @cotal-ai/delivery@0.94.0
  - @cotal-ai/runtime@0.94.0
  - @cotal-ai/workspace@0.94.0

## 0.93.0

### Patch Changes

- Updated dependencies [92f0b8c]
- Updated dependencies [e27c44c]
- Updated dependencies [69b0538]
- Updated dependencies [2a56547]
- Updated dependencies [42fe091]
- Updated dependencies [6e44a02]
- Updated dependencies [6703917]
- Updated dependencies [babeb0c]
  - @cotal-ai/connector-core@0.93.0
  - @cotal-ai/core@0.93.0
  - @cotal-ai/cli@0.93.0
  - @cotal-ai/auth@0.93.0
  - @cotal-ai/manager@0.93.0
  - @cotal-ai/delivery@0.93.0
  - @cotal-ai/runtime@0.93.0
  - @cotal-ai/workspace@0.93.0

## 0.92.2

### Patch Changes

- Updated dependencies [d454988]
- Updated dependencies [43a5715]
- Updated dependencies [736207e]
  - @cotal-ai/cli@0.92.2
  - @cotal-ai/manager@0.92.2
  - @cotal-ai/core@0.92.2
  - @cotal-ai/auth@0.92.2
  - @cotal-ai/connector-core@0.92.2
  - @cotal-ai/delivery@0.92.2
  - @cotal-ai/runtime@0.92.2
  - @cotal-ai/workspace@0.92.2

## 0.92.1

### Patch Changes

- Updated dependencies [5a0b741]
  - @cotal-ai/core@0.92.1
  - @cotal-ai/workspace@0.92.1
  - @cotal-ai/cli@0.92.1
  - @cotal-ai/manager@0.92.1
  - @cotal-ai/connector-core@0.92.1
  - @cotal-ai/auth@0.92.1
  - @cotal-ai/delivery@0.92.1
  - @cotal-ai/runtime@0.92.1

## 0.92.0

### Minor Changes

- 88cc5a1: Fix the backup and restore journey. A full restore now starts: the delivery daemon binds the fanout and reader durables a restore recreates at their recorded start sequence, and still refuses a durable that differs in any other setting. When a delivery daemon that `up` launched exits, the error quotes the failure the daemon logged and no longer blames a lost lease, and a failure on a root that holds a restore or preserved cut never suggests `clean store`. A restore with no preserved cut refuses before it takes the maintenance lock and leaves no state, and `up --restore` refuses the same way instead of reporting an unknown outcome. `up` refuses to take over a space name whose root holds a maintenance journal, whose root or journal cannot be read, or whose recorded root is not an absolute path, and says when it takes over another root's dead registration. A recorded root matches only by the folder it resolves to on disk, so a path that names this root only as text, through a link behind an unreadable folder, keeps its name. A root counts as gone only when it no longer exists or is not a directory, and a readable root with no maintenance journal also gives up its name. These refusals end `refused` with exit 2 on both the controller stack and the retained launcher, with the reason and the next step, where they used to end as an unknown outcome with exit 3. Restore failures, `cotal status` and the recover and cleanup refusals show the `restore-<uuid>` attempt id and the next step for its state. A detached `up` from the machine home names `cotal down --preserve-state`, which is the stop that works there. `backup create` refuses before any claim with the reason and next step, and a destination that already exists is a `CONFLICT` refusal. `backup verify` names the file that is missing, undeclared or does not match its declared size and SHA-256.
- 88cc5a1: `cotal chat` answers by principal. `/reply` answers the latest direct message or role task the session received: it addresses the sender's principal and quotes the message id, with no name lookup, and after the reply is stored the recipient stays that principal. A transcript sender, a `/who` row, an `/inbox` or `/history` line and a recipient choice show the principal beside a display name that another principal in the session carries; `--plain` names those principals once when a name becomes shared. A typed DM target that parses as a principal `<owner>.<actor>`, from `@` or a `--stdio` `dm`, goes to that principal whether or not it is present or was heard from, and is never matched against display names, so no display name can capture it. A peer whose display name parses as a principal is reached by its principal or `/reply`, and typing the session's own principal refuses with `USAGE_INVALID`. A display name that more than one principal carries among the present peers and the heard senders now refuses and lists them, where before a present peer with that name took the message.

### Patch Changes

- 88cc5a1: Name the next step when an auth command has no space to act on or a grant cannot apply there.

  - On a static or open space, `cotal auth grants`, `grant` and `revoke` and their `cotal actor` spellings refuse with `UNSUPPORTED` and say that actor grants apply only to a space started with `cotal up --user-auth`. On any other space the refusal still points to the machine and root that hold its ledger, and a refused revoke says nothing was revoked instead of "no inert grant was written".
  - With no space to resolve, the auth grant commands and `cotal auth mint` refuse with a next step, such as `cotal up`. `cotal doctor auth` in a folder whose root holds no space adds a remedy to its partial result: run it in a space's root, which `cotal space` lists.
  - Bare `cotal auth` fills its Next lines with the `--space` you gave or the space it resolves, and points to `cotal space` when there is none, instead of printing an unfilled `--space <space>`.
  - The `cotal doctor` help line describes the report it prints, instead of promising it ends in `healthy` or a next command.

- 88cc5a1: When the reader of `cotal chat --plain` or `--stdio` output closes it, input ends, the session closes and the command exits with that close's status instead of the closed-pipe exit 0. `cotal watch`, `service logs --follow` and the service journal follow now run their own shutdown on a closed output before the process exits. Elsewhere a closed stdout still exits quietly, and it now keeps an exit status the command already set. `--plain` prints its close line once. A send, join or channel mode outside the session's grant refuses with `PERMISSION_DENIED` before anything reaches the broker, so a `--stdio` join outside the read list is a refusal instead of an unknown outcome, and a session opened on no channel says to open a new session on the channel instead of showing a broker subject. A channel sender now counts as a heard sender: a DM to a name only a channel sender carries reaches that principal, and a name a channel sender shares with another principal refuses and lists them. Chat message times show in local time, with the date when it is not today, as `history` shows them. The chat header opens with `Mesh:`. The `--stdio` requests and records are documented.
- 97e3bf9: A bare `cotal down` of a running legacy stack reads each process record it stops in place, as the stopped-stack check does. A record that check leaves unread, such as one behind a link, a directory or an oversized file, now refuses `LIFECYCLE_BLOCKED` before the first stop and names where reading stopped. Before, the stop read a record through a link into another root and signalled that root's process.
- 957b2a8: `cotal help --all` fits a 40-column terminal again. The `doctor` summary lists the credential states as separate words, so the line wraps between them.
- e893458: `cotal down --preserve-state` on a stack with no manager, such as one started with `--no-manager`, now refuses `TARGET_UNAVAILABLE` (exit 2) before it stops anything, and names `cotal up` to start the manager first. It used to stop the delivery daemon, wait about 20 seconds on a manager that never ran, end with an unknown outcome and leave the broker running. A machine-home `up --no-manager` summary names both steps.
- Updated dependencies [88cc5a1]
- Updated dependencies [719ac35]
- Updated dependencies [e242d82]
- Updated dependencies [c0f79e7]
- Updated dependencies [eb9aef9]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [97e3bf9]
- Updated dependencies [88cc5a1]
- Updated dependencies [957b2a8]
- Updated dependencies [e893458]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [ab2acc8]
- Updated dependencies [465fbd1]
- Updated dependencies [1db940e]
- Updated dependencies [239d1c7]
- Updated dependencies [36800cf]
- Updated dependencies [f276a46]
- Updated dependencies [c935e28]
- Updated dependencies [588a5a7]
- Updated dependencies [3cefc75]
- Updated dependencies [64fe35a]
- Updated dependencies [edf54df]
- Updated dependencies [b3441b1]
- Updated dependencies [a27663e]
- Updated dependencies [07c0c26]
- Updated dependencies [03d9e7b]
  - @cotal-ai/auth@0.92.0
  - @cotal-ai/cli@0.92.0
  - @cotal-ai/connector-core@0.92.0
  - @cotal-ai/core@0.92.0
  - @cotal-ai/workspace@0.92.0
  - @cotal-ai/manager@0.92.0
  - @cotal-ai/runtime@0.92.0
  - @cotal-ai/delivery@0.92.0

## 0.91.0

### Minor Changes

- 5c85ef3: Add canonical backup restore through the existing guarded restoration and activation path. Return one finite rich, plain or JSON receipt, keep checkpoint progress off JSON stdout, and reconcile connectors as startup does. Restore follows the artifact's selection or an explicit registry-only narrowing, preserves native trust and stopped-cut guards, and never claims per-seat joins. Controller-owned stacks still require their preservation route before they can be restored.
- 5c85ef3: Add `cotal chat [<channel>]`, a live session under its own identity in the terminal view, as `--plain` lines, or as the `--stdio` NDJSON participant protocol. The command resolves the mesh once and admits the session by that target's recorded auth mode only: a routing identity on an open mesh, a manager-admitted session on a static-auth mesh, and an auth-service session under the signed-in person's `cli` grant on a user-auth mesh. It never falls back to another mode. A named channel is the session's initial channel, and on an authenticated mesh its whole read and post list. Before admission the command reads the channel registry on the resolved mesh through the one-shot connection and read `cotal send` uses, and says whether the channel is registered, unregistered or could not be read; it never creates the channel. `--name` sets the display label, which defaults to the OS login and host with a short suffix. The terminal view refuses without a terminal and names `--plain` and `--stdio`; `--stdio` refuses with `--plain`, and the command declares no `--json`. `--kind endpoint` is accepted and changes nothing, since every admission presents the session as an endpoint; `--kind agent` and any other kind refuse as a usage error. `--role`, `--link`, `--token`, `--creds` and `--lifecycle-uid` are declared and refuse as unsupported until an admission supports them. Signals are held from before admission until the front end handles them, so a session admitted during an interrupt is closed at once and keeps the signal's exit status. A session that ends exits 0 when its close was confirmed, 4 when its retirement was requested and not confirmed, and 3 when the outcome is unknown. Completion offers registered spaces and the target mesh's declared channels. The workspace exports `connectTargetOrThrow`, the connect half of `connectOrThrow` for a target the caller already resolved. The flag inventory and the capability census gain the command's rows and the manager's two chat-session commands.
- 5c85ef3: The command line resolves, validates and explains a command before it does anything. A usage error (an unknown command, an unknown flag, a missing value, or a first word a command does not declare as a subcommand) now exits 1 before the built-in connectors are seeded or any configuration is written. Before, every command but help reconciled the connector store first, so a mistyped flag installed the connectors and only then printed the refusal.

  - Bare `cotal` names the selected space, lists the common commands and points a machine with no selected space to `cotal setup`. It starts nothing.
  - `cotal help [command] [subcommand] [--all]` prints the command list or one command's or subcommand's help; `--help` and `-h` print the same. `cotal version` prints the version, as do `--version` and `-V`. Breaking: `-v` no longer prints the version and is refused; it is reserved for `--verbose`.
  - Commands can declare aliases, subcommands with their own aliases, structured outputs and examples. This release adds `sp` (spawn), `a` (attach), `s` (status), `r` (run), `x` (ext), `h` (history) and `cotal ext rm`. A word is never matched by prefix. The registry refuses a name or alias another command already claims, and `cotal ext add` refuses an extension whose name or alias an installed extension claims, naming both.
  - Completion resolves an alias as dispatch does.

- 5c85ef3: `cotal completion` reports which shells have the completion stub: for each shell, whether the stub is installed, whether it matches the script this version prints, the stub file, and where `completion install` wired it in (the startup file holding its install line, or fish's completions directory). `--json` writes the report as one document and `--plain` as plain text. A stub or startup file it cannot read is reported with a warning, and the run is `partial` and exits 4. `cotal completion script <shell>` prints the stub as raw shell code.

  Breaking: `cotal completion <shell>` is replaced by `cotal completion script <shell>`. The old form exits 1 with nothing on stdout, so a hand-written `source <(cotal completion bash)` loads nothing, and names its replacement on stderr. Stubs installed by `cotal completion install` keep working unchanged. See the upgrade notes for the line to write instead.

  A usage error now prints the command's help on stderr with the reason, so a refused command writes nothing on stdout. `completion install` reads an install line only when it is a line of its own, not one that ends in a carriage return, ignores a relative `XDG_CONFIG_HOME`, and refuses PowerShell and unknown shells as usage errors. It reads the startup file before writing anything, so an unreadable one, a missing directory for it or a relative `ZDOTDIR` is refused with nothing changed, and a line it cannot add after writing the stub fails with exit 5, naming the stub. `writeResult` in `@cotal-ai/workspace` can report a partial read.

- 5c85ef3: Add `cotal config` for personal preferences: `harness`, `persona`, `detach-key`, `color` and `editor`. Bare `config` and `config get <key>` show the value each key resolves to, where it came from and the values it outranks; `config set` and `config unset` change your defaults, or your values for one space with `--space` (`harness` and `persona` only). All four forms take `--json` and `--plain`.

  - One resolver decides each key: an explicit flag, the persona's pin, the named variable (`COTAL_DEFAULT_AGENT`, `COTAL_DEFAULT_PERSONA`, `COTAL_DETACH_KEY`, `FORCE_COLOR` then `NO_COLOR`, `VISUAL` then `EDITOR`), your value for the space, your own value, then the default. `spawn` (both paths), `attach`, `personas edit` and color all read through it, so a saved harness reaches a detached spawn as the caller's default and still yields to a persona pin.
  - Preferences are saved in `preferences.json` in the configuration directory, private to their owner and versioned. A write holds a lock, refuses with `CONFLICT` when the file changed after it was read, and replaces the file atomically. A file that does not validate stops every command except help and completion, naming the file; nothing resets it.
  - `@cotal-ai/workspace` exports the preferences store and resolver, and `writeResult` can report a `no-op`.

- 9e5f904: On a controller-owned stack, `down --preserve-state`, `backup create`, `backup restore` and `up --restore` now refuse `UNSUPPORTED` (exit 2) while validating, before the confirmation, the connector seed, any write or any manager request, in every stack mode. The remedy names plain `cotal down`, which keeps the stack's store, channels and history for the next `cotal up`. Preserve, backup and restore of a controller-owned stack return in a later release. A root without a stack journal keeps its preserve, backup and restore.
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

- 5c85ef3: `cotal setup` takes four inputs: the destination (`--destination local|self-hosted`), the application (`--harness`), the project folder (`--project`) and the space (`--space`). On a terminal it asks for each one no flag gave, shows the answers before it writes, and offers Save, Change and Cancel; Cloud is listed as in development and cannot be chosen. Without a terminal, or with `--yes`, `--no-input` or `--json`, every input is a flag and a missing one is `USAGE_INVALID` before anything is written; `--destination cloud` is `UNSUPPORTED`. A local space is prepared as `cotal space create` prepares it; a self-hosted space is one registered here whose root is the project, or one `--connection-file` registers. Setup seeds the default persona into the project's `.cotal/agents`, records the application as the space's `harness` preference, runs that application's own setup actions, and writes one envelope with `--json` listing every file it wrote. A rerun with the same answers is a no-op. An application whose executable is not on PATH leaves the rest saved and exits 4. `--configure-only` is accepted and is the default. `recordPreparedSpace` in `@cotal-ai/workspace` returns the file it wrote, and `meshFile` names a space's registry file.

  Breaking: `cotal setup --yes` without the four inputs is refused, setup sets up one application rather than every detected connector, and a repeat setup no longer prints a status card (`cotal status` reports the same state). See the upgrade notes.

- 5c85ef3: `cotal setup` sets up the runtimes your agents run in. On a terminal it asks which runtimes to set up after the application question: `pty` is built in and always set up, and each official runtime (`tmux`, `cmux`, `orca`, `herdr`) and each installed third-party runtime shows whether it is set up and whether its host tool is on PATH. Installed ones and ones whose tool was found start selected. A script names each runtime with `--runtime <name>`, repeatable; without it a script sets up no runtime beyond `pty`. An unknown name is `USAGE_INVALID` and an official runtime whose host tool is not on PATH is `DEPENDENCY_UNAVAILABLE`, both before anything is written.

  Setup installs each chosen runtime as `cotal ext add` does, at the running cotal's version, then asks its provider whether it answers, as `cotal runtimes` reports. A chosen runtime whose host tool is missing is not installed, and one that does not install or answer leaves the rest saved and the result `partial` (exit 4). Setup never removes a runtime left out; `cotal ext remove` does. `result.runtimes` lists each runtime with its package, its host tool, whether it was chosen and whether setup found it set up, added it or left it out. With `--json` or `--plain` the install progress goes to stderr.

  `cotal ext add` of a `@cotal-ai/*` package named without a version now installs the running cotal's version instead of the registry's newest, which could be a release the binary does not match. A version or tag you name is installed as given.

- 5c85ef3: `cotal space add` and `cotal space forget` register and forget spaces on the structured output contract.

  - `cotal space add <name> --server <url>` registers a space that runs elsewhere, with the trust under `--root`. `cotal space add --file <bundle.json>` registers a user-auth space from a connection bundle, and `--from <https url>` fetches its discovery document on a terminal. Every check runs before anything is written, and each refusal carries its code: `CONFLICT` for a registered name or a broker that enforces another mode, `TARGET_UNAVAILABLE` for a broker that does not answer, `DEPENDENCY_UNAVAILABLE` for missing trust, `UNSUPPORTED` for an address credentials may not cross. On a terminal it shows what it will trust and asks; `--yes` skips that question. It never changes the selection. `--force` replaces only a registration added by hand. With no `--root`, a home folder reached through a symlink is refused like the home folder itself instead of being recorded as the root.
  - `cotal space forget <name>` removes a registration this machine keeps, and keeps the root's files. It refuses a space this machine is running, including one whose controller stack has a member that may still run, and a space a catalog lists. A stack member that is gone without its stop receipt does not block, and the result warns that it was never stopped cleanly. Forgetting the selected space clears the selection.
  - A registration check from `@cotal-ai/workspace` can carry its refusal code, and `preflightCode` is exported.

- 5c85ef3: `cotal space create <name> [--root <dir>]` prepares a space to start on this machine.

  - It records the name and root, and makes `<root>/.cotal/`, so `cotal up` in that root starts the space under that name and drops the prepared record. It starts nothing and keeps the selection. It refuses with `CONFLICT` a name that is registered or prepared, a folder that is already a space's root, and the home folder.
  - `cotal space` lists prepared spaces under their own heading, and `cotal space show`, `cotal use` and `cotal space forget` accept one. `cotal space add` refuses a prepared name.
  - A command that targets a prepared space refuses with `TARGET_UNAVAILABLE`, naming the root to start it in, before anything dials an address. `cotal up --space <name>` from another folder refuses before it writes anything.
  - `@cotal-ai/workspace` keeps prepared spaces in their own store under `~/.cotal/prepared`, apart from the mesh registry, and target resolution reports one with the `not-started` code.

- 5c85ef3: Add `cotal space` and `cotal space show [<name>]`, and put `cotal use` on the structured output contract. `space` lists the registered spaces with each broker's state, server, mode, origin and root, and never dials a discovered space; `space show` gives one in full, the selected one by default, without its credential paths. Both take `--json` and `--plain`, and their rows match `cotal status --json`.

  - `cotal use <space>` selects any registered space without checking its broker, refuses a name that is not registered with `TARGET_NOT_FOUND` (exit 2), reports a repeat as a `no-op`, and bare `cotal use` reports the selection. A selection that names no registration is reported with a `SELECTION_NOT_REGISTERED` warning.
  - A command run without `--space` targets the selection: when its broker is down it refuses with `TARGET_UNAVAILABLE`, and a selection that names a space no longer registered refuses with `TARGET_NOT_FOUND`. Neither falls back to another mesh.
  - `@cotal-ai/workspace` exports `brokerAnswers`, and a `MeshTargetError` for a dangling selection carries `selected: true`.

- 5c85ef3: `cotal status` writes one structured document with `--json` and a plain report with `--plain`, and exits by the structured outcome table. The report keeps its order (this machine, extensions, this folder, the recorded meshes, the selected mesh) and ends with the hints. Only the selected mesh is checked unless `--all` asks for every recorded one, and a part status cannot read is named on its row and makes the run `partial`. That includes a persona catalog, the current-mesh pointer (an empty one included), the mesh registry directory and each of its records: the readable records are still listed. `@cotal-ai/workspace` adds `readMeshRegistry`, `readCurrent` and `MeshRegistryError` for those reads.

  Breaking: bare `status` exits 4 when it could not read part of what it reports, instead of 0. The recorded meshes other than the selected one read `not checked` without `--all`. The report lists no roster, and `--components` is refused with `--json`, `--plain` or `--all`. See the upgrade notes.

- 5c85ef3: Commands share one structured output contract, and every command takes `--no-color` and `--no-input`.

  - `cotal version --json` (or `-j`) writes one JSON document on stdout: `schemaVersion` 1, the command, a `null` target, the outcome, completeness, the result (the version and each installed extension's), and warnings. A usage error under `--json` is one `refused` document with code `USAGE_INVALID` and a remedy, and the help it names stays off stdout. A command with no JSON output refuses `--json` as an unknown option.
  - A command that declares a JSON output exits by its outcome: 0 for ok or no-op, 1 for a usage refusal, 2 for a refusal at a known boundary, 3 when the outcome is unknown, 4 for partial, 5 for failed. An error such a command does not classify is unknown. Other commands keep exiting 1 on any failure.
  - `@cotal-ai/workspace` exports the envelope and NDJSON record types, the stable error codes, the outcome-to-exit table, and `CommandFailure`, which keeps an endpoint's own code and outcome under `error.cause`.
  - `--no-color` turns color off for that run, including the setup prompts and the console, whatever `FORCE_COLOR` says; the programs it starts are no longer forced into color by `FORCE_COLOR`. `--no-input` means no prompt, editor or browser: a prompt behaves as it does without a terminal, `cotal web` prints its link without opening it, and `cotal personas edit` is refused. `--json` implies `--no-input`. Both flags work before the command word, and after it on any command that does not take its words raw. No command may declare either name: an installed extension command that does is an internal error, and `cotal` exits 1 before running any command.
  - `cotal console` now follows a non-empty `NO_COLOR`, as the rest of the CLI does.

- 5c85ef3: A command picks its space the same way in every surface, and says what to do when it cannot.

  - With no `--space`, `--server` or `--creds`, nothing selected and no project in the folder, a command that several running spaces could serve asks which one on a terminal. The answer targets that one run and leaves the selection alone; cancelling exits 0. A script, `--json` and `--no-input` still refuse with `TARGET_AMBIGUOUS`.
  - A refused target, a broker that does not answer and refused credentials carry what to run next in `error.remedy`, apart from `error.message`. The one-line wording elsewhere is unchanged apart from punctuation.
  - `cotal up -f` and `cotal spawn -f` refuse a `--space` that names another space than the manifest's, before anything is written. Before, `--space` replaced the manifest's space.
  - `cotal sync` writes one envelope with `--json` and a plain report with `--plain`. An account whose catalog could not be refreshed is named in a `CATALOG_UNAVAILABLE` warning and makes the result partial (exit 4); when none could be refreshed it refuses with `DEPENDENCY_UNAVAILABLE`.
  - `@cotal-ai/workspace` exports `workspaceErrorParts`, and a `ConnectRefusal` can carry its message and remedy apart.

- 5c85ef3: Add `cotal who` and `cotal whoami`. `who` lists the live roster of the selected space with each participant's status, condition, activity, attention, harness, model and host, and whether a manager runs the seat; `--waiting` keeps rows that are waiting or report a condition and `--all` adds infrastructure endpoints. `whoami` reports the identity the CLI acts under in the selected space and what it may read, post and do, without connecting. Both write one structured document with `--json` and a plain report with `--plain`; a part they could not read makes the run `partial` (exit 4), and a roster the identity may not read is refused with `PERMISSION_DENIED`. `who` watches the roster on every mesh so it can report an unfinished snapshot, a stale roster and a watch error. On a static-auth or user-auth mesh each run's watch consumers stay on the broker for five minutes after it exits. A manager census the identity's grant does not reach, such as a user-auth user's, is labeled with a warning and leaves the run complete.

  For a remote user-auth registration, a cached login remains a login even when the owner and grant cannot be derived on this machine. `whoami` reports the grant as unknown and partial, leaves the owner and principal null, and does not tell that user to sign in again. Human output labels the cached login and its advisory expiry.

  `whoami` also skips dispatcher catalog refresh, so a cached login and an uncached catalog do not make this local identity read contact the IdP.

  Broker addresses in identity reports and shared connection-failure messages omit URL user information, query strings and fragments. Stored connection values and connection behavior are unchanged. An unparseable address is refused by `whoami` without printing it.

  Use a URL placeholder in auth-mismatch recovery instructions rather than a display address with connection data removed.

  Validate display addresses as broker addresses before returning an unchanged value, and escape terminal controls. Preserve bare hosts, IPv6, TLS and WebSocket routes without changing stored or dialed values.

  Classify malformed local registry data as `SCHEMA_INVALID` before any read request, without printing its stored field values. Include the roster suite in the Linux, macOS and Windows platform matrix.

### Patch Changes

- 5c85ef3: Report `cotal actor grant` and `cotal actor revoke` honestly when the actor row changes or disappears while the predecessor's lifecycle retires. When the auth service reports that the command retired the lifecycle, the command now ends `partial` (exit 4) with the retired lifecycle under `changed` and a remedy to re-read `cotal actor list`, instead of `unknown` (exit 3). When the service reports that the lifecycle never started or was already retired, or the row has no lifecycle, the command retired nothing, so the same race refuses with `CONFLICT`, as does a first grant that finds another grant landed while it waited for the ledger lock. A retirement answer without a readable result now ends `unknown` before anything is written, instead of letting the grant or revoke continue.
- 5c85ef3: Make the auth commands agree with each other and classify their refusals.

  - `cotal actor list`, `grant` and `revoke` now resolve their space and root as `cotal auth grants`, `grant` and `revoke` do. With no space to resolve they refuse with `TARGET_NOT_FOUND` instead of assuming `main`, and on a root without the space's user-auth ledger `actor list` refuses with `UNSUPPORTED` instead of reporting no rows.
  - Grant usage is checked before any space or authority is read, under both spellings. A grant or revoke missing `--sub` or `--owner`, or a grant missing an ACL flag without `--full`, refuses with `USAGE_INVALID` (exit 1) and names every missing input in one refusal, where `actor grant` used to end with exit 5 and `auth grant` named one input per run. `actor` also refuses a flag that does not belong to its verb, as `auth` does.
  - `cotal login` against a provider that cannot be reached or stops answering refuses with `DEPENDENCY_UNAVAILABLE` (exit 2) and a `--idp` remedy, instead of printing the raw transport error with exit 1. No session is cached.
  - `cotal doctor auth` reports every credential with no expiry claim as a finding, including an agent credential that `cotal auth mint` wrote without `--expires-in` or `--expires-at`, so that root no longer reads as having no findings. The mint default is unchanged.

- 19ce005: Refuse `cotal actor grant` and `cotal actor revoke` plainly when the predecessor's lifecycle retirement did not run. When the auth service is not running, refuses the connection, or answers that the retirement did not run, the command now refuses (exit 2) with `DEPENDENCY_UNAVAILABLE`, `PERMISSION_DENIED`, `CONFLICT` or `UNSUPPORTED`, says the actor row was not changed, and names the recovery, usually `cotal up`. It used to report every such failure as `unknown` (exit 3). The auth service's `/interactive-lifecycle/retire` door now answers every refusal it makes before the retirement barrier, its token checks and authority head read included, with `outcome: "not-executed"`. A retirement request that may have reached the barrier, such as a timeout or an error answered without that outcome, stays `unknown`, now with its own reason.
- 5c85ef3: Attribute stream initialization and registration failures to the already-started broker instead of the next unstarted member. Preserve typed JetStream numeric API codes and status without exposing arbitrary broker error descriptions, retrying effects or treating an unknown startup as complete.
- 5c85ef3: Start every npm child of `cotal update`, `cotal ext add` and setup's global install with 022 added to the process umask, and create a missing extension prefix with mode 0755 and its package.json with mode 0644. Under a umask of 0002, npm made group-writable directories, files and bin targets, and its own `--umask` setting still left package directories and bin targets group-writable. A stricter umask keeps its bits, and the previous umask is restored as soon as each spawn call returns.
- 5c85ef3: Add static-mode chat session admission. A static manager serves `chat-session-open` and `chat-session-retire` (cluster revision 34): it draws a `chat_` alias and a fresh nkey identity, provisions the session over the native static activation with a spawn's three channel lists under a spawn's rules, and mints an agent-profile leaf with no role, capabilities, endpoint rows or issuance, expiring within 900 seconds with no renewal. The manager writes the leaf's credential ledger row itself before it leaves the process. The reply carries no credential in the clear: the leaf is sealed to a one-time curve key the caller sends as `sealTo`, bound to the space, the admitting instance and the reply's fields, so a generic invoke, an agent or a browser sees only ciphertext. Retirement runs the static terminal and refuses any alias, instance, uid or actor it did not admit. It marks the credential's ledger row revoked and verifies that the session's principal has no live connection, but a static mesh cannot revoke the leaf itself, so a copy of it still connects until its expiry. The admitting manager retires each session it admitted at that expiry when nothing retired it sooner, retires every session it still holds when it stops without preserving its state, and its startup sweep leaves alone a session it is admitting or holds. Only operator instruments carry the two command rows. An ordinary spawn now refuses names that start with `chat_`. The workspace exports `mintControlInstrument`, which mints a control-caller instrument for a target the caller already resolved. Core adds `sealJson`, `SealRecipient` and `isCurvePublicKey`, one-time sealing over the existing NATS curve keys. The CLI gains the static chat adapter, which opens the sealed reply once and checks every bound field, keeps the leaf in memory, mints every manager call from the target it was opened on, and retires at the admitting manager instance. The CI suite list gains the two new smokes.
- 5c85ef3: Allow ordinary shutdown of a legacy stack after its restore has reached the validated active state for the registered space. Keep pending maintenance transitions, mismatched spaces and all existing root, ownership, sharing and native process guards blocked. Shutdown preserves the restore journal and fallback store.
- 5c85ef3: Terminal output reads cleanly at any width.

  - On a terminal, long report values and lines, warnings and failures wrap at spaces, each continuation line under the text it continues; a word wider than the line, such as a path, is never split. Output to a pipe or a file is not wrapped.
  - Help, the command list and the entry screen wrap the same way. A usage line breaks only between options, and when the flag names leave their descriptions fewer than 30 columns, each description goes on the lines under its flag.
  - `--plain` writes punctuation in ASCII: `·` and long dashes as `-`, `…` as `...`, `→` and `↳` as `->`, and `§` as `section`. A partial result's line starts with `!`.
  - A table too narrow for the terminal becomes one record per row whose labels are lowercase like every other report's, and a field the row leaves empty is left out. `ps --wide` labels its records the same way.
  - `history --follow` wraps each new message to the terminal, as the window above it is.
  - The `status` membership feed row says how long ago the feed was updated instead of printing its ISO time; `--json` keeps the time.
  - `cotal completion` fills every cell: a shell with no install line says `not wired in`, and PowerShell's file says `none`.
  - The help for `--on` and `ps --slots` says what they do in plain words.

- 5c85ef3: Record managed-grant custody and serialize ledger reads, decisions and writes in one synchronous transaction. Bind conditional revocation to the lifecycle and custodian, preserve legacy row reads without adopting them, and define the lease-first optional retirement-only composition. Full recovery authority is not enabled.
- 5c85ef3: Accept group write on a protected directory, or on a declared service adapter path, when the account database proves the group is the caller's user private group, the Debian and Ubuntu default under umask 0002. On Linux, `getent` must show that the group is the caller's primary group, lists no other member and is no other account's primary group, and `getfacl` must show no extended ACL on the entry. The account list counts only when `/etc/nsswitch.conf` names `files` and `systemd` alone for passwd and group, so a directory source such as LDAP or SSSD refuses. Each read is bounded, and only a proven group is remembered for the life of the process. World write, a foreign owner, a symlink, an extended ACL and an unavailable proof still refuse, and a credential file stays owner-only. A refusal now names the offending path, the reason and a `chmod` remedy, and says what kind of path was checked instead of calling every path a credential reference. The installer sets `umask 022` before it creates anything.
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [19ce005]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [e9dabc7]
- Updated dependencies [c03f592]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [130ae27]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [9e5f904]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [a0d0b89]
- Updated dependencies [01ee17e]
- Updated dependencies [b4f985a]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [d079080]
- Updated dependencies [5c85ef3]
- Updated dependencies [e0f1384]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [3deea9d]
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
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [0f1a8b6]
- Updated dependencies [5c85ef3]
- Updated dependencies [3beedb8]
- Updated dependencies [de08d27]
- Updated dependencies [5d5a2ab]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [cb1b5d5]
- Updated dependencies [ef78ab0]
- Updated dependencies [a263632]
- Updated dependencies [b30c66b]
- Updated dependencies [9b320fe]
- Updated dependencies [28ae779]
- Updated dependencies [a9a78ec]
- Updated dependencies [a9a78ec]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [7d0a080]
- Updated dependencies [cddf871]
- Updated dependencies [5c85ef3]
- Updated dependencies [28ae779]
- Updated dependencies [bb14d28]
- Updated dependencies [15c96da]
- Updated dependencies [0e7734e]
- Updated dependencies [5263954]
- Updated dependencies [5c85ef3]
- Updated dependencies [33a40d5]
- Updated dependencies [e95cca8]
- Updated dependencies [964aaea]
- Updated dependencies [c550cf3]
- Updated dependencies [1eacf50]
- Updated dependencies [5c85ef3]
  - @cotal-ai/auth@0.91.0
  - @cotal-ai/cli@0.91.0
  - @cotal-ai/core@0.91.0
  - @cotal-ai/workspace@0.91.0
  - @cotal-ai/manager@0.91.0
  - @cotal-ai/runtime@0.91.0
  - @cotal-ai/delivery@0.91.0
  - @cotal-ai/connector-core@0.91.0

## 0.90.1

### Patch Changes

- Updated dependencies [2087c68]
  - @cotal-ai/auth@0.90.1
  - @cotal-ai/cli@0.90.1
  - @cotal-ai/manager@0.90.1
  - @cotal-ai/core@0.90.1
  - @cotal-ai/workspace@0.90.1
  - @cotal-ai/runtime@0.90.1
  - @cotal-ai/delivery@0.90.1
  - @cotal-ai/connector-core@0.90.1

## 0.90.0

### Minor Changes

- b928aaa: Add immutable local scoped-Describe receive context and complete-envelope fingerprints, plus an explicit bounded read-only service Describe client contract. Define closed service-authority contracts, provider HTTP client hooks, host control types, registration-bound access and renewal primitives, native service gate approval guards and credential-root access checks, native caller-policy storage, create-only application-service name bindings and caller-capability policy checks. Add focused transport and structural checks and document the read-only serving-grant reader. Native service registration remains unavailable until host lifecycle support is implemented.

  Keep create-only native authority writes closed over deleted key history, including concurrent caller-policy creation and pending service gates.

  Bind service serving-issuance evidence to broker connection coordinates and verify it after the native gate CAS.

  Add a host-only service-callout mint seam with principal attribution, a separate client inbox nonce and an original fixed expiry.

  Bind native service issuance receipts to the registered witness and epcred connection, and retain expired evidence until qualified retirement.

  Compose an optional sealed native service callout with current root authorization, registered serving grants, connection-bound receipts and fixed-expiry encrypted responses. Production registration and lifecycle wiring remain unavailable.

### Patch Changes

- Updated dependencies [a793730]
- Updated dependencies [88ab21e]
- Updated dependencies [7b94728]
- Updated dependencies [06e9515]
- Updated dependencies [7657577]
- Updated dependencies [b928aaa]
  - @cotal-ai/auth@0.90.0
  - @cotal-ai/core@0.90.0
  - @cotal-ai/manager@0.90.0
  - @cotal-ai/connector-core@0.90.0
  - @cotal-ai/cli@0.90.0
  - @cotal-ai/delivery@0.90.0
  - @cotal-ai/runtime@0.90.0
  - @cotal-ai/workspace@0.90.0

## 0.89.0

### Minor Changes

- dc458a4: Add a host-only, short-lived account census credential and a bounded pinned-server connection reader. The credential grants only one account's CONNZ request and account-qualified replies. Incomplete observations remain unknown; the reader does not grant eviction or prove terminal retirement.
- bab4ca8: Add explicit bounded diagnostic pages for native run inventory, preserving legacy list requests and existing permissions. CLI and MCP callers can continue a pinned scan without a full-list reply or an absence claim.

### Patch Changes

- Updated dependencies [dc458a4]
- Updated dependencies [15bc2d7]
- Updated dependencies [bab4ca8]
- Updated dependencies [504be1d]
- Updated dependencies [ae7154e]
- Updated dependencies [2905ae9]
  - @cotal-ai/core@0.89.0
  - @cotal-ai/auth@0.89.0
  - @cotal-ai/connector-core@0.89.0
  - @cotal-ai/runtime@0.89.0
  - @cotal-ai/manager@0.89.0
  - @cotal-ai/cli@0.89.0
  - @cotal-ai/workspace@0.89.0
  - @cotal-ai/delivery@0.89.0

## 0.88.0

### Patch Changes

- Updated dependencies [25d9e94]
- Updated dependencies [f2d461b]
- Updated dependencies [592d07b]
- Updated dependencies [fc923a5]
- Updated dependencies [cb09213]
- Updated dependencies [8e7a71c]
- Updated dependencies [a3ae00f]
  - @cotal-ai/manager@0.88.0
  - @cotal-ai/auth@0.88.0
  - @cotal-ai/workspace@0.88.0
  - @cotal-ai/core@0.88.0
  - @cotal-ai/cli@0.88.0
  - @cotal-ai/delivery@0.88.0
  - @cotal-ai/runtime@0.88.0
  - @cotal-ai/connector-core@0.88.0

## 0.87.0

### Patch Changes

- Updated dependencies [e84b6c6]
- Updated dependencies [d83f478]
- Updated dependencies [c06cf5b]
- Updated dependencies [6b1e309]
- Updated dependencies [af82e8d]
- Updated dependencies [0f92fa4]
- Updated dependencies [e84b6c6]
- Updated dependencies [5d686ff]
- Updated dependencies [970bf2d]
- Updated dependencies [9755079]
- Updated dependencies [70aa27b]
- Updated dependencies [e6bb48f]
- Updated dependencies [aae54dd]
- Updated dependencies [8fc9dca]
- Updated dependencies [8d513aa]
  - @cotal-ai/core@0.87.0
  - @cotal-ai/cli@0.87.0
  - @cotal-ai/auth@0.87.0
  - @cotal-ai/connector-core@0.87.0
  - @cotal-ai/manager@0.87.0
  - @cotal-ai/delivery@0.87.0
  - @cotal-ai/runtime@0.87.0
  - @cotal-ai/workspace@0.87.0

## 0.86.0

### Patch Changes

- Updated dependencies [f1c80e4]
- Updated dependencies [598d0dd]
- Updated dependencies [9f12f90]
- Updated dependencies [be2c0d8]
- Updated dependencies [140c0d4]
- Updated dependencies [1d92ef7]
- Updated dependencies [91663dc]
- Updated dependencies [6bec40e]
- Updated dependencies [31dccc4]
- Updated dependencies [e31affd]
- Updated dependencies [af26dda]
- Updated dependencies [15043fa]
- Updated dependencies [1aad363]
- Updated dependencies [1dd5baf]
- Updated dependencies [1fd3cb4]
- Updated dependencies [fba88b0]
- Updated dependencies [b62ddda]
- Updated dependencies [69d3a0d]
- Updated dependencies [b7f4af7]
- Updated dependencies [990148a]
- Updated dependencies [7e50978]
- Updated dependencies [7a2c574]
- Updated dependencies [21fc39f]
- Updated dependencies [21fc39f]
- Updated dependencies [24212bc]
- Updated dependencies [720a01d]
- Updated dependencies [664e9df]
- Updated dependencies [56fbdb4]
- Updated dependencies [425a5e9]
- Updated dependencies [8d97d8a]
- Updated dependencies [88dcd93]
- Updated dependencies [830d66b]
- Updated dependencies [516c8f6]
- Updated dependencies [600783b]
- Updated dependencies [00f631a]
- Updated dependencies [ab30526]
- Updated dependencies [df063ef]
- Updated dependencies [958e6cb]
- Updated dependencies [8c8a99c]
- Updated dependencies [ee42687]
- Updated dependencies [d4a745f]
- Updated dependencies [3c0a830]
- Updated dependencies [4f49cea]
- Updated dependencies [a65de85]
- Updated dependencies [6d5462d]
- Updated dependencies [c2e7648]
- Updated dependencies [74cb04f]
- Updated dependencies [c39d2a7]
- Updated dependencies [12344fb]
- Updated dependencies [d5103e3]
- Updated dependencies [1eaf6e3]
- Updated dependencies [3b93aa2]
  - @cotal-ai/auth@0.86.0
  - @cotal-ai/connector-core@0.86.0
  - @cotal-ai/core@0.86.0
  - @cotal-ai/manager@0.86.0
  - @cotal-ai/cli@0.86.0
  - @cotal-ai/workspace@0.86.0
  - @cotal-ai/delivery@0.86.0
  - @cotal-ai/runtime@0.86.0

## 0.85.0

### Patch Changes

- Updated dependencies [662d6e3]
- Updated dependencies [6e10d50]
- Updated dependencies [ff09b5c]
- Updated dependencies [64d877d]
- Updated dependencies [7840cea]
- Updated dependencies [aff52d8]
- Updated dependencies [d5e7a87]
- Updated dependencies [f03a436]
  - @cotal-ai/connector-core@0.85.0
  - @cotal-ai/core@0.85.0
  - @cotal-ai/manager@0.85.0
  - @cotal-ai/workspace@0.85.0
  - @cotal-ai/runtime@0.85.0
  - @cotal-ai/auth@0.85.0
  - @cotal-ai/cli@0.85.0
  - @cotal-ai/delivery@0.85.0

## 0.84.0

### Patch Changes

- Updated dependencies [6d48a0b]
- Updated dependencies [4f16c65]
- Updated dependencies [b4c8812]
- Updated dependencies [9229264]
  - @cotal-ai/core@0.84.0
  - @cotal-ai/cli@0.84.0
  - @cotal-ai/manager@0.84.0
  - @cotal-ai/workspace@0.84.0
  - @cotal-ai/connector-core@0.84.0
  - @cotal-ai/auth@0.84.0
  - @cotal-ai/delivery@0.84.0
  - @cotal-ai/runtime@0.84.0

## 0.83.0

### Patch Changes

- Updated dependencies [d663fa4]
  - @cotal-ai/cli@0.83.0
  - @cotal-ai/core@0.83.0
  - @cotal-ai/auth@0.83.0
  - @cotal-ai/connector-core@0.83.0
  - @cotal-ai/delivery@0.83.0
  - @cotal-ai/manager@0.83.0
  - @cotal-ai/runtime@0.83.0
  - @cotal-ai/workspace@0.83.0

## 0.82.2

### Patch Changes

- Updated dependencies [135ea80]
  - @cotal-ai/cli@0.82.2
  - @cotal-ai/core@0.82.2
  - @cotal-ai/workspace@0.82.2
  - @cotal-ai/runtime@0.82.2
  - @cotal-ai/manager@0.82.2
  - @cotal-ai/delivery@0.82.2
  - @cotal-ai/connector-core@0.82.2
  - @cotal-ai/auth@0.82.2

## 0.82.1

### Patch Changes

- Updated dependencies [9061234]
- Updated dependencies [423d250]
- Updated dependencies [b526a5e]
  - @cotal-ai/workspace@0.82.1
  - @cotal-ai/cli@0.82.1
  - @cotal-ai/manager@0.82.1
  - @cotal-ai/delivery@0.82.1
  - @cotal-ai/auth@0.82.1
  - @cotal-ai/runtime@0.82.1
  - @cotal-ai/core@0.82.1
  - @cotal-ai/connector-core@0.82.1

## 0.82.0

### Patch Changes

- Updated dependencies [4f52881]
- Updated dependencies [6afa12f]
- Updated dependencies [7c6c109]
- Updated dependencies [fa8f7da]
- Updated dependencies [8fd9427]
- Updated dependencies [d06b27e]
- Updated dependencies [136f366]
- Updated dependencies [ddbe799]
- Updated dependencies [49cb75f]
- Updated dependencies [2df06bd]
- Updated dependencies [11690b1]
- Updated dependencies [9a93a58]
  - @cotal-ai/core@0.82.0
  - @cotal-ai/auth@0.82.0
  - @cotal-ai/connector-core@0.82.0
  - @cotal-ai/runtime@0.82.0
  - @cotal-ai/cli@0.82.0
  - @cotal-ai/workspace@0.82.0
  - @cotal-ai/delivery@0.82.0
  - @cotal-ai/manager@0.82.0

## 0.81.1

### Patch Changes

- Updated dependencies [f2b3553]
- Updated dependencies [aa1e223]
  - @cotal-ai/manager@0.81.1
  - @cotal-ai/cli@0.81.1
  - @cotal-ai/core@0.81.1
  - @cotal-ai/workspace@0.81.1
  - @cotal-ai/runtime@0.81.1
  - @cotal-ai/delivery@0.81.1
  - @cotal-ai/connector-core@0.81.1
  - @cotal-ai/auth@0.81.1

## 0.81.0

### Patch Changes

- Updated dependencies [8f7bd97]
- Updated dependencies [bc6d2b5]
- Updated dependencies [0c1c75f]
- Updated dependencies [400b8b8]
- Updated dependencies [c166107]
- Updated dependencies [21fe24c]
  - @cotal-ai/auth@0.81.0
  - @cotal-ai/manager@0.81.0
  - @cotal-ai/cli@0.81.0
  - @cotal-ai/core@0.81.0
  - @cotal-ai/connector-core@0.81.0
  - @cotal-ai/delivery@0.81.0
  - @cotal-ai/runtime@0.81.0
  - @cotal-ai/workspace@0.81.0

## 0.80.0

### Patch Changes

- Updated dependencies [5417401]
- Updated dependencies [5799f17]
- Updated dependencies [6946457]
- Updated dependencies [200d74c]
- Updated dependencies [71e6311]
- Updated dependencies [3614fdd]
- Updated dependencies [cf25442]
- Updated dependencies [fe13981]
- Updated dependencies [a64403e]
- Updated dependencies [06bd47c]
- Updated dependencies [e00402f]
- Updated dependencies [d4f711a]
- Updated dependencies [6488bc7]
- Updated dependencies [fded3ab]
- Updated dependencies [80f66fd]
- Updated dependencies [99c74fe]
- Updated dependencies [fded3ab]
- Updated dependencies [0835254]
  - @cotal-ai/core@0.80.0
  - @cotal-ai/manager@0.80.0
  - @cotal-ai/cli@0.80.0
  - @cotal-ai/auth@0.80.0
  - @cotal-ai/connector-core@0.80.0
  - @cotal-ai/runtime@0.80.0
  - @cotal-ai/workspace@0.80.0
  - @cotal-ai/delivery@0.80.0

## 0.79.0

### Patch Changes

- Updated dependencies [a09253b]
- Updated dependencies [e8d37a4]
- Updated dependencies [d242385]
- Updated dependencies [7e72329]
- Updated dependencies [fdab89a]
- Updated dependencies [d5947c2]
- Updated dependencies [4c2379d]
- Updated dependencies [5500c71]
- Updated dependencies [92bd2ed]
- Updated dependencies [9c9569e]
- Updated dependencies [50747b1]
- Updated dependencies [c9983e0]
- Updated dependencies [fbc3e2d]
- Updated dependencies [c535d98]
- Updated dependencies [36b03b0]
- Updated dependencies [2bd492c]
- Updated dependencies [5e9a618]
- Updated dependencies [7cb89f9]
- Updated dependencies [94c034b]
- Updated dependencies [818fd97]
- Updated dependencies [db962ae]
- Updated dependencies [4aafb0d]
- Updated dependencies [92590e8]
- Updated dependencies [c03f2af]
- Updated dependencies [79ace0f]
  - @cotal-ai/connector-core@0.79.0
  - @cotal-ai/auth@0.79.0
  - @cotal-ai/cli@0.79.0
  - @cotal-ai/workspace@0.79.0
  - @cotal-ai/core@0.79.0
  - @cotal-ai/runtime@0.79.0
  - @cotal-ai/delivery@0.79.0
  - @cotal-ai/manager@0.79.0

## 0.78.1

### Patch Changes

- Updated dependencies [aa8c947]
  - @cotal-ai/auth@0.78.1
  - @cotal-ai/cli@0.78.1
  - @cotal-ai/manager@0.78.1
  - @cotal-ai/core@0.78.1
  - @cotal-ai/workspace@0.78.1
  - @cotal-ai/runtime@0.78.1
  - @cotal-ai/delivery@0.78.1
  - @cotal-ai/connector-core@0.78.1

## 0.78.0

### Patch Changes

- Updated dependencies [c4cd8dc]
- Updated dependencies [af7fd7a]
- Updated dependencies [1bda7c1]
- Updated dependencies [a7f39aa]
- Updated dependencies [56f1d7f]
- Updated dependencies [f26e86f]
- Updated dependencies [1d8a7d4]
- Updated dependencies [05b7166]
- Updated dependencies [40283af]
- Updated dependencies [bea10f9]
- Updated dependencies [e98c2ae]
- Updated dependencies [799fd8d]
- Updated dependencies [69de981]
- Updated dependencies [981b567]
- Updated dependencies [87ef6f3]
- Updated dependencies [ae36bb5]
- Updated dependencies [bd84363]
- Updated dependencies [005b47a]
- Updated dependencies [f7a0484]
- Updated dependencies [8344353]
- Updated dependencies [1f2b07c]
- Updated dependencies [196a575]
- Updated dependencies [f9a71ce]
- Updated dependencies [b9499b3]
- Updated dependencies [c2d8362]
- Updated dependencies [fdb35c4]
- Updated dependencies [6db45e5]
- Updated dependencies [87fa2c3]
- Updated dependencies [c164c80]
- Updated dependencies [70fb24e]
- Updated dependencies [de3c0f7]
- Updated dependencies [a32e955]
- Updated dependencies [7d13389]
  - @cotal-ai/auth@0.78.0
  - @cotal-ai/connector-core@0.78.0
  - @cotal-ai/workspace@0.78.0
  - @cotal-ai/cli@0.78.0
  - @cotal-ai/core@0.78.0
  - @cotal-ai/delivery@0.78.0
  - @cotal-ai/manager@0.78.0
  - @cotal-ai/runtime@0.78.0

## 0.77.1

### Patch Changes

- Updated dependencies [a1948eb]
- Updated dependencies [b411064]
- Updated dependencies [2d6a78f]
  - @cotal-ai/connector-core@0.77.1
  - @cotal-ai/manager@0.77.1
  - @cotal-ai/core@0.77.1
  - @cotal-ai/workspace@0.77.1
  - @cotal-ai/runtime@0.77.1
  - @cotal-ai/cli@0.77.1
  - @cotal-ai/delivery@0.77.1
  - @cotal-ai/auth@0.77.1

## 0.77.0

### Patch Changes

- Updated dependencies [6979e05]
- Updated dependencies [6861390]
- Updated dependencies [7d1b600]
  - @cotal-ai/auth@0.77.0
  - @cotal-ai/core@0.77.0
  - @cotal-ai/workspace@0.77.0
  - @cotal-ai/cli@0.77.0
  - @cotal-ai/manager@0.77.0
  - @cotal-ai/connector-core@0.77.0
  - @cotal-ai/delivery@0.77.0
  - @cotal-ai/runtime@0.77.0

## 0.76.0

### Patch Changes

- Updated dependencies [0cd1f60]
- Updated dependencies [97f953f]
- Updated dependencies [b8a41c5]
- Updated dependencies [19fac82]
- Updated dependencies [a5c18a0]
- Updated dependencies [a96b21e]
- Updated dependencies [58a725f]
- Updated dependencies [8845edd]
- Updated dependencies [df7bec5]
- Updated dependencies [bb3cfa1]
- Updated dependencies [aa60e40]
- Updated dependencies [dec97c3]
- Updated dependencies [3a9cb31]
- Updated dependencies [7829cbb]
- Updated dependencies [8e0876b]
- Updated dependencies [d85ca1a]
- Updated dependencies [20c93a1]
- Updated dependencies [715928c]
- Updated dependencies [a4b0467]
- Updated dependencies [08d92b7]
- Updated dependencies [e1c317e]
- Updated dependencies [4a7271e]
- Updated dependencies [35fdda8]
- Updated dependencies [7b34e9a]
- Updated dependencies [620d72e]
- Updated dependencies [9a7aec4]
- Updated dependencies [5f17642]
- Updated dependencies [d153172]
- Updated dependencies [15d10c9]
- Updated dependencies [7be3295]
- Updated dependencies [31b22ae]
- Updated dependencies [0eb8eff]
- Updated dependencies [cca3fec]
- Updated dependencies [ae57f73]
- Updated dependencies [82fff16]
- Updated dependencies [dad26ef]
- Updated dependencies [35a8b8f]
- Updated dependencies [ba76f78]
- Updated dependencies [3d0a5f9]
- Updated dependencies [e65de9e]
- Updated dependencies [f2a4bde]
- Updated dependencies [8be669e]
- Updated dependencies [42b28aa]
- Updated dependencies [720dbc3]
  - @cotal-ai/runtime@0.76.0
  - @cotal-ai/manager@0.76.0
  - @cotal-ai/auth@0.76.0
  - @cotal-ai/cli@0.76.0
  - @cotal-ai/core@0.76.0
  - @cotal-ai/workspace@0.76.0
  - @cotal-ai/connector-core@0.76.0
  - @cotal-ai/delivery@0.76.0

## 0.75.0

### Patch Changes

- Updated dependencies [5a537d6]
- Updated dependencies [6286d29]
- Updated dependencies [bcec75b]
- Updated dependencies [5865d2e]
- Updated dependencies [ed0785d]
- Updated dependencies [625659e]
- Updated dependencies [0c924f4]
- Updated dependencies [b48a740]
- Updated dependencies [597fa25]
- Updated dependencies [e619255]
- Updated dependencies [cb3a177]
- Updated dependencies [35cdf94]
- Updated dependencies [08828ac]
- Updated dependencies [5f5196f]
- Updated dependencies [d269d1d]
- Updated dependencies [de17bdb]
- Updated dependencies [e3612f1]
- Updated dependencies [b1bfe6a]
  - @cotal-ai/cli@0.75.0
  - @cotal-ai/core@0.75.0
  - @cotal-ai/connector-core@0.75.0
  - @cotal-ai/auth@0.75.0
  - @cotal-ai/delivery@0.75.0
  - @cotal-ai/workspace@0.75.0
  - @cotal-ai/manager@0.75.0
  - @cotal-ai/runtime@0.75.0

## 0.74.0

### Patch Changes

- Updated dependencies [05fc104]
- Updated dependencies [ad81083]
- Updated dependencies [f3e6f95]
- Updated dependencies [8370a22]
- Updated dependencies [328d59b]
- Updated dependencies [4eec7ad]
- Updated dependencies [ac251fd]
- Updated dependencies [e3498d9]
- Updated dependencies [5443012]
  - @cotal-ai/cli@0.74.0
  - @cotal-ai/connector-core@0.74.0
  - @cotal-ai/core@0.74.0
  - @cotal-ai/manager@0.74.0
  - @cotal-ai/runtime@0.74.0
  - @cotal-ai/auth@0.74.0
  - @cotal-ai/delivery@0.74.0
  - @cotal-ai/workspace@0.74.0

## 0.73.0

### Patch Changes

- Updated dependencies [3bcc701]
- Updated dependencies [6b3f7b0]
- Updated dependencies [8182b64]
- Updated dependencies [9873985]
- Updated dependencies [49fe22d]
- Updated dependencies [cbf640a]
- Updated dependencies [5269df1]
- Updated dependencies [d1cb0ed]
  - @cotal-ai/delivery@0.73.0
  - @cotal-ai/cli@0.73.0
  - @cotal-ai/auth@0.73.0
  - @cotal-ai/core@0.73.0
  - @cotal-ai/manager@0.73.0
  - @cotal-ai/connector-core@0.73.0
  - @cotal-ai/runtime@0.73.0
  - @cotal-ai/workspace@0.73.0

## 0.72.1

### Patch Changes

- Updated dependencies [07fe6b3]
- Updated dependencies [b851d8b]
- Updated dependencies [a06cf42]
  - @cotal-ai/core@0.72.1
  - @cotal-ai/connector-core@0.72.1
  - @cotal-ai/manager@0.72.1
  - @cotal-ai/auth@0.72.1
  - @cotal-ai/cli@0.72.1
  - @cotal-ai/delivery@0.72.1
  - @cotal-ai/runtime@0.72.1
  - @cotal-ai/workspace@0.72.1

## 0.72.0

### Patch Changes

- Updated dependencies [c5a45ab]
- Updated dependencies [7aa94be]
- Updated dependencies [00defcd]
- Updated dependencies [3d0b46c]
- Updated dependencies [18e7e91]
- Updated dependencies [80e54e4]
  - @cotal-ai/auth@0.72.0
  - @cotal-ai/core@0.72.0
  - @cotal-ai/delivery@0.72.0
  - @cotal-ai/manager@0.72.0
  - @cotal-ai/cli@0.72.0
  - @cotal-ai/connector-core@0.72.0
  - @cotal-ai/runtime@0.72.0
  - @cotal-ai/workspace@0.72.0

## 0.71.0

### Patch Changes

- Updated dependencies [ac59932]
- Updated dependencies [976fe67]
- Updated dependencies [b9daf53]
- Updated dependencies [3e8b00e]
- Updated dependencies [03af9ed]
- Updated dependencies [272e72f]
- Updated dependencies [3518435]
- Updated dependencies [726a750]
- Updated dependencies [50bc2fc]
- Updated dependencies [518351a]
  - @cotal-ai/cli@0.71.0
  - @cotal-ai/auth@0.71.0
  - @cotal-ai/core@0.71.0
  - @cotal-ai/manager@0.71.0
  - @cotal-ai/connector-core@0.71.0
  - @cotal-ai/runtime@0.71.0
  - @cotal-ai/delivery@0.71.0
  - @cotal-ai/workspace@0.71.0

## 0.70.2

### Patch Changes

- Updated dependencies [d873500]
- Updated dependencies [e70a7e9]
- Updated dependencies [9f8b184]
  - @cotal-ai/auth@0.70.2
  - @cotal-ai/manager@0.70.2
  - @cotal-ai/cli@0.70.2
  - @cotal-ai/core@0.70.2
  - @cotal-ai/workspace@0.70.2
  - @cotal-ai/runtime@0.70.2
  - @cotal-ai/delivery@0.70.2
  - @cotal-ai/connector-core@0.70.2

## 0.70.1

### Patch Changes

- Updated dependencies [cd3c155]
- Updated dependencies [9c99ee5]
- Updated dependencies [aca82ef]
- Updated dependencies [da6dba0]
- Updated dependencies [032522a]
- Updated dependencies [b4b352f]
- Updated dependencies [2cec5c6]
- Updated dependencies [5c6c92d]
- Updated dependencies [6d81d61]
- Updated dependencies [0a21b56]
- Updated dependencies [b83ec25]
- Updated dependencies [30a99ad]
- Updated dependencies [66a0f19]
- Updated dependencies [2be1384]
- Updated dependencies [25237f0]
- Updated dependencies [923937f]
- Updated dependencies [6bd6099]
- Updated dependencies [ed1e171]
- Updated dependencies [3c1e15d]
- Updated dependencies [8ffb5f5]
  - @cotal-ai/auth@0.70.1
  - @cotal-ai/core@0.70.1
  - @cotal-ai/cli@0.70.1
  - @cotal-ai/manager@0.70.1
  - @cotal-ai/connector-core@0.70.1
  - @cotal-ai/runtime@0.70.1
  - @cotal-ai/workspace@0.70.1
  - @cotal-ai/delivery@0.70.1

## 0.70.0

### Patch Changes

- Updated dependencies [76113ce]
- Updated dependencies [392bfeb]
- Updated dependencies [b543926]
- Updated dependencies [8c8bae8]
- Updated dependencies [f4d4b8a]
- Updated dependencies [7254e32]
- Updated dependencies [8249f3f]
- Updated dependencies [5a2a370]
- Updated dependencies [c8d6114]
- Updated dependencies [66df6c0]
- Updated dependencies [60328b2]
- Updated dependencies [0ec35c2]
- Updated dependencies [015f805]
- Updated dependencies [2cbfe9c]
- Updated dependencies [95788eb]
- Updated dependencies [723eb53]
- Updated dependencies [70191ff]
- Updated dependencies [06dd61b]
- Updated dependencies [1b11c4e]
- Updated dependencies [c088c5c]
- Updated dependencies [9e97536]
- Updated dependencies [b413e2a]
- Updated dependencies [7986785]
- Updated dependencies [f5420cf]
- Updated dependencies [12bfc34]
- Updated dependencies [4dcfa0b]
- Updated dependencies [fd07b1e]
- Updated dependencies [729bc56]
- Updated dependencies [8dc360c]
- Updated dependencies [cce8dad]
- Updated dependencies [c7e0c0a]
- Updated dependencies [2639a13]
- Updated dependencies [b01ab5d]
- Updated dependencies [668f6b0]
- Updated dependencies [83a6352]
- Updated dependencies [15b7920]
  - @cotal-ai/connector-core@0.70.0
  - @cotal-ai/workspace@0.70.0
  - @cotal-ai/auth@0.70.0
  - @cotal-ai/cli@0.70.0
  - @cotal-ai/core@0.70.0
  - @cotal-ai/manager@0.70.0
  - @cotal-ai/runtime@0.70.0
  - @cotal-ai/delivery@0.70.0

## 0.69.0

### Patch Changes

- Updated dependencies [fa83b25]
- Updated dependencies [6efcb8a]
- Updated dependencies [d8adc43]
- Updated dependencies [259f570]
- Updated dependencies [a4e4015]
- Updated dependencies [39efad7]
- Updated dependencies [c55b463]
- Updated dependencies [9e59f0a]
- Updated dependencies [f5cb8e1]
- Updated dependencies [2d45766]
- Updated dependencies [ca0923f]
- Updated dependencies [03a7405]
- Updated dependencies [a256e2f]
- Updated dependencies [cd45352]
- Updated dependencies [5aa48ce]
- Updated dependencies [809a594]
- Updated dependencies [3f3d04a]
- Updated dependencies [c4bfba2]
- Updated dependencies [4500563]
- Updated dependencies [94996e5]
- Updated dependencies [886c3e5]
- Updated dependencies [6295b1a]
- Updated dependencies [189cb2a]
- Updated dependencies [b9d2902]
- Updated dependencies [8e16774]
- Updated dependencies [5eb1e24]
- Updated dependencies [0b47df3]
- Updated dependencies [69232cd]
- Updated dependencies [02c0a2d]
- Updated dependencies [426d72e]
- Updated dependencies [93716c3]
- Updated dependencies [3a1716d]
- Updated dependencies [9772fd4]
- Updated dependencies [06429be]
- Updated dependencies [adab793]
- Updated dependencies [d29d4d3]
- Updated dependencies [561232d]
- Updated dependencies [e0ad25c]
- Updated dependencies [539266a]
- Updated dependencies [b584718]
- Updated dependencies [0c5b205]
- Updated dependencies [848497f]
- Updated dependencies [8c01391]
- Updated dependencies [64110e0]
- Updated dependencies [98d2b41]
- Updated dependencies [6540a32]
- Updated dependencies [5195d74]
- Updated dependencies [1e093df]
- Updated dependencies [cbbde1d]
- Updated dependencies [02a989a]
- Updated dependencies [f409b46]
  - @cotal-ai/connector-core@0.69.0
  - @cotal-ai/auth@0.69.0
  - @cotal-ai/cli@0.69.0
  - @cotal-ai/workspace@0.69.0
  - @cotal-ai/core@0.69.0
  - @cotal-ai/delivery@0.69.0
  - @cotal-ai/manager@0.69.0
  - @cotal-ai/runtime@0.69.0

## 0.68.0

### Patch Changes

- Updated dependencies [6141e7b]
- Updated dependencies [4120c97]
- Updated dependencies [218006f]
- Updated dependencies [a31363d]
- Updated dependencies [33be936]
- Updated dependencies [681c5b0]
- Updated dependencies [2dfb9b9]
- Updated dependencies [585fdb2]
- Updated dependencies [a5256fd]
- Updated dependencies [79e81bd]
- Updated dependencies [0d806ae]
- Updated dependencies [52290f4]
- Updated dependencies [171a177]
- Updated dependencies [9b439e8]
- Updated dependencies [f81a132]
- Updated dependencies [41a7e66]
- Updated dependencies [58dde48]
- Updated dependencies [2638235]
- Updated dependencies [61025a8]
- Updated dependencies [f018376]
- Updated dependencies [2014b03]
- Updated dependencies [6a1789b]
- Updated dependencies [237c813]
- Updated dependencies [e6b48bf]
- Updated dependencies [1820d96]
  - @cotal-ai/core@0.68.0
  - @cotal-ai/runtime@0.68.0
  - @cotal-ai/auth@0.68.0
  - @cotal-ai/manager@0.68.0
  - @cotal-ai/connector-core@0.68.0
  - @cotal-ai/cli@0.68.0
  - @cotal-ai/workspace@0.68.0
  - @cotal-ai/delivery@0.68.0

## 0.67.0

### Patch Changes

- Updated dependencies [7f909a1]
- Updated dependencies [48f18d0]
- Updated dependencies [a0a5b75]
- Updated dependencies [e85e1fd]
- Updated dependencies [55061ff]
- Updated dependencies [5b0da88]
- Updated dependencies [cd59891]
- Updated dependencies [e65ec69]
- Updated dependencies [73567e2]
- Updated dependencies [79e5268]
- Updated dependencies [bb0b14e]
- Updated dependencies [3069425]
- Updated dependencies [ae5b3cd]
- Updated dependencies [954a78b]
- Updated dependencies [f389576]
- Updated dependencies [1de24fc]
- Updated dependencies [c3601f9]
- Updated dependencies [562a56b]
- Updated dependencies [8e0c2a3]
  - @cotal-ai/connector-core@0.67.0
  - @cotal-ai/core@0.67.0
  - @cotal-ai/cli@0.67.0
  - @cotal-ai/manager@0.67.0
  - @cotal-ai/workspace@0.67.0
  - @cotal-ai/auth@0.67.0
  - @cotal-ai/runtime@0.67.0
  - @cotal-ai/delivery@0.67.0

## 0.66.1

### Patch Changes

- Updated dependencies [568f718]
- Updated dependencies [ec2f68a]
  - @cotal-ai/workspace@0.66.1
  - @cotal-ai/cli@0.66.1
  - @cotal-ai/manager@0.66.1
  - @cotal-ai/auth@0.66.1
  - @cotal-ai/delivery@0.66.1
  - @cotal-ai/runtime@0.66.1
  - @cotal-ai/core@0.66.1
  - @cotal-ai/connector-core@0.66.1

## 0.66.0

### Patch Changes

- Updated dependencies [032ce83]
- Updated dependencies [a9be586]
- Updated dependencies [a07f732]
- Updated dependencies [be53e2d]
- Updated dependencies [658c1b8]
- Updated dependencies [84cead6]
- Updated dependencies [af779f9]
- Updated dependencies [611b71f]
- Updated dependencies [3808751]
  - @cotal-ai/connector-core@0.66.0
  - @cotal-ai/runtime@0.66.0
  - @cotal-ai/core@0.66.0
  - @cotal-ai/auth@0.66.0
  - @cotal-ai/manager@0.66.0
  - @cotal-ai/cli@0.66.0
  - @cotal-ai/delivery@0.66.0
  - @cotal-ai/workspace@0.66.0

## 0.65.0

### Patch Changes

- Updated dependencies [b09131c]
- Updated dependencies [a87a66c]
- Updated dependencies [ba5468d]
- Updated dependencies [8577576]
- Updated dependencies [451ffee]
- Updated dependencies [f01aa7c]
- Updated dependencies [2cef9e6]
- Updated dependencies [7782419]
  - @cotal-ai/connector-core@0.65.0
  - @cotal-ai/cli@0.65.0
  - @cotal-ai/core@0.65.0
  - @cotal-ai/auth@0.65.0
  - @cotal-ai/runtime@0.65.0
  - @cotal-ai/manager@0.65.0
  - @cotal-ai/delivery@0.65.0
  - @cotal-ai/workspace@0.65.0

## 0.64.0

### Patch Changes

- Updated dependencies [6c79419]
- Updated dependencies [d121d21]
  - @cotal-ai/core@0.64.0
  - @cotal-ai/manager@0.64.0
  - @cotal-ai/cli@0.64.0
  - @cotal-ai/runtime@0.64.0
  - @cotal-ai/connector-core@0.64.0
  - @cotal-ai/auth@0.64.0
  - @cotal-ai/delivery@0.64.0
  - @cotal-ai/workspace@0.64.0

## 0.63.0

### Minor Changes

- 22e210a: Start an already-enrolled managed agent in a child outside the manager's filesystem (SPEC §13.17). A runtime may offer `Runtime.spawnDelegated(launch, handoff)`. A manager whose runtime does enrolls through `enrollManagedAgent` once, refuses `--resume`, a manifest agent's `continuity: exact`, `--cwd`, shared MCP servers and non-string launch options before enrolling, never builds a local launch for the seat, and hands the lifecycle off at most once as one closed `cotal-managed-handoff/v1` value carrying the issued owner, actor, host-chosen lifecycle UID, sentinel, pinned exchange base and the raw actor token, which the host never receives. `delegatedSeatCommand` builds the child's `cotal spawn --expect-owner <owner> --expect-lifecycle-uid <uid>` command with `COTAL_MANAGED_HANDOFF_FILE` naming the handoff file. The `cotal` entry takes and deletes that file and drops the variable under any letter case before it parses flags, prints help or loads extensions, including when it refuses an older Node, and refuses spellings that name different files after deleting each of them. The spawn refuses a foreign space, owner, actor or lifecycle UID, an unknown field, a wrong kind and a file that is not a private regular file before any broker connection or exchange request, then runs the enrollment-redeem consumer without redeeming or minting, and exchanges through `agent-bearer --exchange-url` unchanged. No refusal on that path echoes a value from the handoff: the registration's server, exchange and enforcement checks, the local state this machine keeps for the space (its mesh record, user-auth state and agent secret files), target resolution, the policy refresh, the broker preflight, the agent auth preflight and the event-plane policy each refuse with a fixed sentence naming the field and the phase, whether a check fails or a filesystem, exchange or broker error is thrown under it, and an actor that is not a single token or a space that cannot name local state is refused as malformed before any plane. Readiness stays presence-observed, so a lost create acknowledgement settles uncertain and stays held. Every stop of a delegated seat, the reap of a child whose parent exited and a destructive manager shutdown included, runs prepare-retirement, then the handle's fenced close by `managedRuntimeKey`, then the terminal barrier. A preservation cut refuses a delegated seat at prepare time, and a manager stop after a refused cut retires it the same way. A provider resource is bound to that key only by the provider's authenticated answer to its create. The design record, the embedding guide, the CLI and configuration references and SPEC §13.17 describe the shipped shape.

### Patch Changes

- Updated dependencies [da45107]
- Updated dependencies [62ebc6b]
- Updated dependencies [22e210a]
- Updated dependencies [cb6a0bf]
- Updated dependencies [5738154]
- Updated dependencies [101c9b0]
- Updated dependencies [9d5cc09]
- Updated dependencies [22ed4c4]
- Updated dependencies [a2fe3a2]
- Updated dependencies [42d89b6]
- Updated dependencies [c975258]
  - @cotal-ai/manager@0.63.0
  - @cotal-ai/core@0.63.0
  - @cotal-ai/cli@0.63.0
  - @cotal-ai/connector-core@0.63.0
  - @cotal-ai/workspace@0.63.0
  - @cotal-ai/auth@0.63.0
  - @cotal-ai/runtime@0.63.0
  - @cotal-ai/delivery@0.63.0

## 0.62.0

### Patch Changes

- Updated dependencies [df6c53f]
- Updated dependencies [bcf66d6]
- Updated dependencies [4c70af0]
- Updated dependencies [1fd4ca2]
- Updated dependencies [25ef833]
- Updated dependencies [ad13f77]
- Updated dependencies [5fff122]
- Updated dependencies [cc90060]
- Updated dependencies [fcbf8e4]
- Updated dependencies [dd35543]
- Updated dependencies [97a2382]
- Updated dependencies [231d226]
- Updated dependencies [877909b]
- Updated dependencies [5ef9a67]
- Updated dependencies [565036c]
- Updated dependencies [eeb898e]
- Updated dependencies [9236a12]
- Updated dependencies [b36bebf]
  - @cotal-ai/cli@0.62.0
  - @cotal-ai/core@0.62.0
  - @cotal-ai/auth@0.62.0
  - @cotal-ai/connector-core@0.62.0
  - @cotal-ai/manager@0.62.0
  - @cotal-ai/workspace@0.62.0
  - @cotal-ai/runtime@0.62.0
  - @cotal-ai/delivery@0.62.0

## 0.61.0

### Patch Changes

- Updated dependencies [1eca3e0]
  - @cotal-ai/auth@0.61.0
  - @cotal-ai/manager@0.61.0
  - @cotal-ai/cli@0.61.0
  - @cotal-ai/core@0.61.0
  - @cotal-ai/workspace@0.61.0
  - @cotal-ai/runtime@0.61.0
  - @cotal-ai/delivery@0.61.0
  - @cotal-ai/connector-core@0.61.0

## 0.60.0

### Patch Changes

- Updated dependencies [3b616a2]
- Updated dependencies [6ca4d8e]
- Updated dependencies [9f22cf0]
  - @cotal-ai/cli@0.60.0
  - @cotal-ai/core@0.60.0
  - @cotal-ai/manager@0.60.0
  - @cotal-ai/auth@0.60.0
  - @cotal-ai/connector-core@0.60.0
  - @cotal-ai/delivery@0.60.0
  - @cotal-ai/runtime@0.60.0
  - @cotal-ai/workspace@0.60.0

## 0.59.0

### Patch Changes

- 8f1a441: The comment on the release workflow's `install-probe` job now says that the probe packs each runtime sibling of `cotal-ai` and checks each tarball's declared entry points. It used to say the siblings were not packed. The release docs describe the probe too. Behaviour is unchanged.
- ba16b69: A failed `smoke:manager-stop-reap` run now prints the state of the delivery daemon it started: whether it exited, with its exit code and signal, or is still running, read again after the rail request so a daemon that dies during it is not reported as running, what one fresh request on its `ctl.delivery-admin` rail returns, and the tail of its output. A rail timeout alone read the same for a dead, a stalled and a slow daemon, so every red run had to be investigated from scratch.
- 6bc9e7b: Gate the GitHub Release on installing `cotal-ai@<version>` from the registry and running the binary, polled until a deadline with every failure before it treated as unknown and retried, so a version that passes the presence check but cannot install is no longer announced.
- 06a8bca: Tag the GitHub Release at the commit that first carried the version, which is the tree the packages were published from. A publishing run whose closure gate ended `UNSETTLED` left the Release to the next push that saw closure, and that push tagged itself, so the Release named a commit carrying changes absent from the published tarballs. The step resolves the oldest commit on `main` that carries the version, so a version that was reverted and carried again keeps its first commit, and it fails when it cannot read that history or cannot resolve that commit.
- Updated dependencies [70bcfe3]
- Updated dependencies [1cf7f72]
- Updated dependencies [fe90b42]
- Updated dependencies [5bec8b2]
- Updated dependencies [6c01470]
- Updated dependencies [904f4b2]
- Updated dependencies [cfc3b95]
- Updated dependencies [b669a73]
- Updated dependencies [972a76d]
- Updated dependencies [350c87b]
- Updated dependencies [608f5f4]
- Updated dependencies [99eda4b]
- Updated dependencies [43c4179]
- Updated dependencies [0d267ab]
- Updated dependencies [8316efb]
- Updated dependencies [4a12111]
- Updated dependencies [6662337]
- Updated dependencies [569cb6f]
- Updated dependencies [b4c69bf]
- Updated dependencies [f485c49]
- Updated dependencies [7b39a0b]
- Updated dependencies [5f13124]
- Updated dependencies [fb1bc26]
- Updated dependencies [fb1bc26]
- Updated dependencies [c389563]
- Updated dependencies [efe37a9]
- Updated dependencies [4d2dcae]
- Updated dependencies [57d77ab]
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
- Updated dependencies [b84dd9a]
- Updated dependencies [569cb6f]
- Updated dependencies [ffdb45c]
- Updated dependencies [d0b1da3]
- Updated dependencies [b5c3619]
- Updated dependencies [37075a2]
- Updated dependencies [8d8d69a]
- Updated dependencies [add9984]
- Updated dependencies [62b004b]
- Updated dependencies [6cf0ca1]
- Updated dependencies [bd8ad18]
- Updated dependencies [88f5128]
- Updated dependencies [c7bfc2d]
- Updated dependencies [63b8bb7]
- Updated dependencies [6145abc]
  - @cotal-ai/auth@0.59.0
  - @cotal-ai/cli@0.59.0
  - @cotal-ai/manager@0.59.0
  - @cotal-ai/workspace@0.59.0
  - @cotal-ai/core@0.59.0
  - @cotal-ai/runtime@0.59.0
  - @cotal-ai/delivery@0.59.0
  - @cotal-ai/connector-core@0.59.0

## 0.58.0

### Patch Changes

- f5b723f: Allocate accepted-goal test homes as unique children of the selected temporary root. The prior concatenation attempted sibling paths such as `/tmpa` and hid permission failures as exhausted names on CI. Cover ordinary and pooled native paths with a root-containment assertion and mutation proof. Product runtime behavior is unchanged.
- 7e1bc61: Wait for the observed post-join kickoff turn boundary in the provider-disconnect smoke fixture. Presence alone can precede that boundary, routing the test marker through a soft interrupt instead of the intended ordinary-turn disconnect trigger. Add a delayed-turn mutation and restored native checks. Connector behavior is unchanged.
- f758cd5: Expose the canonical manager activation document and closure manifest through `managerClusterArtifacts`. Public-only embeddings can complete prepare, registration and activation without importing private contract modules. Exercise the public Manager constructor and activation artifacts in the native continuity fixture; host validation, issuance policy and wire grants are unchanged.
- 66ef843: Export the existing Linux socket peer-credentials reader and its type from the seat package root so embedders can apply their own UID policy without importing private native-helper paths. Verify the public API with real separate-process Unix sockets and explicit unsupported-platform refusal.
- 5758877: Expose the stock remote manager request builders and response validators through the public `remoteManagerClient` namespace, along with native registration and its identity-state type. Embeddings can compose closed remote-authority callbacks without private imports or copied CLI policy. Add a package-root export gate and exercise the real native continuity path with public registration and client helpers; issuance policy and wire grants are unchanged.
- a726a3d: Register the hosted service and renewal checks with stable CI suite fragments, mark the restart fixture's broker for owned teardown, and verify unsupported seat reaping on other platforms without claiming Linux process-group coverage. Let the continuity fixture observe an already-started transport reconnect before preparing its recovery command.
- 59672dd: Register the remaining hosted-runtime smoke entrypoints in stable CI fragments and report native assertion counts through canonical completion markers. Refresh the explicit-TLS call-site census. Make the resume fixture retain its first successful held-slot observation or require durable completion with a new epoch, and exercise completion before the probe as a separate regression gate.
- 1721738: Support signerless manager run hosting through typed host admission, initial-attempt and renewal operations. Renew the complete standing credential family while preserving held identities, serve epochs and last-good credentials on refusal. Keep pooled managers off local PTY launch paths and enforce the execution host boundary. Update the native lifecycle and mutation checks for these paths.
- Updated dependencies [f5b723f]
- Updated dependencies [274c783]
- Updated dependencies [4aa8cf1]
- Updated dependencies [0589316]
- Updated dependencies [a058bf9]
- Updated dependencies [2cb1d72]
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
- Updated dependencies [f758cd5]
- Updated dependencies [5758877]
- Updated dependencies [7687fef]
- Updated dependencies [d4bb1f3]
- Updated dependencies [397bc60]
- Updated dependencies [417b5f0]
- Updated dependencies [7b3924c]
- Updated dependencies [a726a3d]
- Updated dependencies [59672dd]
- Updated dependencies [fd0cf70]
- Updated dependencies [1721738]
  - @cotal-ai/manager@0.58.0
  - @cotal-ai/auth@0.58.0
  - @cotal-ai/delivery@0.58.0
  - @cotal-ai/core@0.58.0
  - @cotal-ai/connector-core@0.58.0
  - @cotal-ai/workspace@0.58.0
  - @cotal-ai/cli@0.58.0
  - @cotal-ai/runtime@0.58.0

## 0.57.0

### Patch Changes

- Updated dependencies [15b4664]
- Updated dependencies [93b98e9]
- Updated dependencies [e7c702a]
- Updated dependencies [6f64bcc]
- Updated dependencies [42448fa]
- Updated dependencies [8b64d64]
- Updated dependencies [33357d9]
- Updated dependencies [ad809a2]
  - @cotal-ai/delivery@0.57.0
  - @cotal-ai/connector-core@0.57.0
  - @cotal-ai/core@0.57.0
  - @cotal-ai/manager@0.57.0
  - @cotal-ai/cli@0.57.0
  - @cotal-ai/workspace@0.57.0
  - @cotal-ai/auth@0.57.0
  - @cotal-ai/runtime@0.57.0

## 0.56.1

### Patch Changes

- Updated dependencies [6b76946]
- Updated dependencies [a4c5ffa]
- Updated dependencies [8137d83]
  - @cotal-ai/core@0.56.1
  - @cotal-ai/manager@0.56.1
  - @cotal-ai/connector-core@0.56.1
  - @cotal-ai/cli@0.56.1
  - @cotal-ai/auth@0.56.1
  - @cotal-ai/delivery@0.56.1
  - @cotal-ai/runtime@0.56.1
  - @cotal-ai/workspace@0.56.1

## 0.56.0

### Patch Changes

- Updated dependencies [ccf3d5f]
- Updated dependencies [a42a5e8]
- Updated dependencies [e506040]
- Updated dependencies [0cf1cf3]
- Updated dependencies [0d7649d]
- Updated dependencies [ac53a09]
- Updated dependencies [4e1c8f5]
- Updated dependencies [8dc7c92]
- Updated dependencies [101f4ce]
- Updated dependencies [99cad7b]
- Updated dependencies [b2453f4]
- Updated dependencies [3c40736]
- Updated dependencies [1218786]
- Updated dependencies [ef8889d]
- Updated dependencies [00257cf]
- Updated dependencies [5cf0861]
  - @cotal-ai/cli@0.56.0
  - @cotal-ai/core@0.56.0
  - @cotal-ai/manager@0.56.0
  - @cotal-ai/auth@0.56.0
  - @cotal-ai/workspace@0.56.0
  - @cotal-ai/connector-core@0.56.0
  - @cotal-ai/delivery@0.56.0
  - @cotal-ai/runtime@0.56.0

## 0.55.0

### Patch Changes

- a83dd80: Preflight reports a probe that ran out of its budget as a slow link instead of a trust failure: `probeConnect` now returns a distinct `timeout` reason, `preflightTarget` routes it to a new `slow-link` verdict without consulting the INFO greeting, and the rendered sentence names the connect budget and says the registry entry was kept, never a CA. A real certificate failure against a TLS-required mesh still renders the `tls-trust` guidance.
- 565a92f: Refuse an unmintable spawn name client-side before the manager round trip: `cotal spawn` now applies the core name door (the same predicate the manager applies) to the effective identity on both the foreground and `--detach` paths, keyed on the target mesh's auth mode, so a hyphenated name on a user-auth mesh fails immediately with the actor-token explanation and the `_` remedy instead of after the provisioning call.
- Updated dependencies [888e9bc]
- Updated dependencies [a13c8bb]
- Updated dependencies [065717c]
- Updated dependencies [e1351c2]
- Updated dependencies [810814b]
- Updated dependencies [427a848]
- Updated dependencies [7c7c853]
- Updated dependencies [8472dc3]
- Updated dependencies [f272f71]
- Updated dependencies [391af1d]
- Updated dependencies [d5ef965]
- Updated dependencies [84e0175]
- Updated dependencies [8120e34]
- Updated dependencies [67bbcc5]
- Updated dependencies [64ec80e]
- Updated dependencies [3e95455]
- Updated dependencies [e4f1d2d]
- Updated dependencies [92ae52c]
- Updated dependencies [4918b65]
- Updated dependencies [17d066f]
- Updated dependencies [a83dd80]
- Updated dependencies [eddc5f0]
- Updated dependencies [eddc5f0]
- Updated dependencies [db9a969]
- Updated dependencies [d284ee6]
- Updated dependencies [4f48629]
- Updated dependencies [f7f23d3]
- Updated dependencies [2e13607]
- Updated dependencies [5418d1f]
- Updated dependencies [d3d6742]
- Updated dependencies [4de65c9]
- Updated dependencies [fd58782]
- Updated dependencies [357af9f]
- Updated dependencies [cbb7087]
  - @cotal-ai/core@0.55.0
  - @cotal-ai/connector-core@0.55.0
  - @cotal-ai/delivery@0.55.0
  - @cotal-ai/cli@0.55.0
  - @cotal-ai/manager@0.55.0
  - @cotal-ai/auth@0.55.0
  - @cotal-ai/workspace@0.55.0
  - @cotal-ai/runtime@0.55.0

## 0.54.0

### Patch Changes

- Updated dependencies [e6badb8]
- Updated dependencies [34beea1]
- Updated dependencies [b4317fd]
  - @cotal-ai/core@0.54.0
  - @cotal-ai/manager@0.54.0
  - @cotal-ai/connector-core@0.54.0
  - @cotal-ai/workspace@0.54.0
  - @cotal-ai/cli@0.54.0
  - @cotal-ai/runtime@0.54.0
  - @cotal-ai/auth@0.54.0
  - @cotal-ai/delivery@0.54.0

## 0.53.0

### Patch Changes

- Updated dependencies [d1f9703]
- Updated dependencies [104921c]
- Updated dependencies [83617ab]
  - @cotal-ai/manager@0.53.0
  - @cotal-ai/workspace@0.53.0
  - @cotal-ai/core@0.53.0
  - @cotal-ai/auth@0.53.0
  - @cotal-ai/cli@0.53.0
  - @cotal-ai/delivery@0.53.0
  - @cotal-ai/runtime@0.53.0
  - @cotal-ai/connector-core@0.53.0

## 0.52.1

### Patch Changes

- Updated dependencies [5784ec9]
- Updated dependencies [78d10d2]
- Updated dependencies [3b97cd1]
- Updated dependencies [f17791d]
  - @cotal-ai/core@0.52.1
  - @cotal-ai/auth@0.52.1
  - @cotal-ai/cli@0.52.1
  - @cotal-ai/workspace@0.52.1
  - @cotal-ai/connector-core@0.52.1
  - @cotal-ai/delivery@0.52.1
  - @cotal-ai/manager@0.52.1
  - @cotal-ai/runtime@0.52.1

## 0.52.0

### Patch Changes

- Updated dependencies [5ee8eef]
- Updated dependencies [a08528a]
- Updated dependencies [6595c48]
- Updated dependencies [794acb1]
- Updated dependencies [1d2daa6]
- Updated dependencies [2e7558d]
- Updated dependencies [5b2c19f]
- Updated dependencies [9269fc2]
- Updated dependencies [d69aefd]
- Updated dependencies [c902af4]
- Updated dependencies [b3db3a2]
- Updated dependencies [c44aaf8]
- Updated dependencies [fe81419]
- Updated dependencies [e064fa2]
- Updated dependencies [93b42cd]
- Updated dependencies [600216a]
- Updated dependencies [a069948]
- Updated dependencies [cf5a5cb]
- Updated dependencies [8bd4279]
- Updated dependencies [7940589]
- Updated dependencies [ab0808c]
- Updated dependencies [4a41fd5]
- Updated dependencies [09fa8d8]
- Updated dependencies [6b375c8]
- Updated dependencies [50998a8]
  - @cotal-ai/core@0.52.0
  - @cotal-ai/manager@0.52.0
  - @cotal-ai/runtime@0.52.0
  - @cotal-ai/connector-core@0.52.0
  - @cotal-ai/cli@0.52.0
  - @cotal-ai/delivery@0.52.0
  - @cotal-ai/workspace@0.52.0
  - @cotal-ai/auth@0.52.0

## 0.51.0

### Patch Changes

- Updated dependencies [db18070]
- Updated dependencies [64d723e]
- Updated dependencies [ade42d5]
- Updated dependencies [4f153ab]
- Updated dependencies [eb65c9b]
- Updated dependencies [7bd1ce8]
- Updated dependencies [314a12c]
- Updated dependencies [b4de8ff]
- Updated dependencies [491e923]
- Updated dependencies [4dd4b90]
- Updated dependencies [c36baf7]
- Updated dependencies [92a8938]
- Updated dependencies [ec8649b]
- Updated dependencies [949d4d1]
- Updated dependencies [949d4d1]
- Updated dependencies [949d4d1]
- Updated dependencies [f50e20d]
- Updated dependencies [a1c7737]
- Updated dependencies [a0c8a59]
- Updated dependencies [c18c055]
- Updated dependencies [f178611]
- Updated dependencies [21407fd]
- Updated dependencies [26d864b]
  - @cotal-ai/core@0.51.0
  - @cotal-ai/auth@0.51.0
  - @cotal-ai/cli@0.51.0
  - @cotal-ai/workspace@0.51.0
  - @cotal-ai/manager@0.51.0
  - @cotal-ai/connector-core@0.51.0
  - @cotal-ai/delivery@0.51.0
  - @cotal-ai/runtime@0.51.0

## 0.50.1

### Patch Changes

- Updated dependencies [c499a85]
  - @cotal-ai/core@0.50.1
  - @cotal-ai/runtime@0.50.1
  - @cotal-ai/connector-core@0.50.1
  - @cotal-ai/auth@0.50.1
  - @cotal-ai/cli@0.50.1
  - @cotal-ai/delivery@0.50.1
  - @cotal-ai/manager@0.50.1
  - @cotal-ai/workspace@0.50.1

## 0.50.0

### Minor Changes

- 840e641: Stop the delivery daemon from removing itself when the host is busy. The daemon is coupled to the broker and exits when the broker is gone, but it decided that from elapsed wall-clock time alone, and a clock cannot tell "the broker is gone" from "this process did not get scheduled". Under local CPU starvation the two are indistinguishable: the poll's interval does not fire, so the window ages with no probe having failed; and when a probe does run, a process that cannot get scheduled cannot complete a handshake, so a live server reads as a dead one. Plane-3 therefore went away exactly when load was highest, which is when messages queue up and operators are coordinating.

  The exit predicate now depends only on evidence the daemon actually gathered. It measures the gap between consecutive firings of its own timer and credits the excess back as local scheduler lag rather than counting it against the broker; it counts probes that ran to completion and refused within the time the server was actually given, instead of time that merely passed; it reads its own still-open connection to that broker as positive evidence WITHIN the hard backstop, since a fresh handshake that cannot complete to an address it is currently connected to says nothing about the server, but that socket is cached client state that can stay open for minutes after a broker dies silently, so it defers nothing once the bound is reached; and a probe that rejects is recorded as an unanswered question rather than swallowed. On a starvation diagnosis the daemon reports degraded, keeps serving, and clears the state when the broker answers again.

  Judging a probe needed two rules, because starvation reaches a probe in two shapes. The loud one is an answer so far past its own deadline that the deadline plainly was not enforced against the server, which is what the incident captured directly: a refusal at 2554ms against a 1000ms budget, with the broker answering immediately either side of it. The quiet one is the shape a busy host actually produces most of the time, and it is invisible to a clock: the process issues a connect, is taken off the CPU, and its deadline timer fires the instant it is scheduled again, so the elapsed time looks like an ordinary prompt timeout while the server was given a fraction of its second. Each probe therefore watches a short timer's own lateness for its duration and subtracts the time this process spent off the runqueue before the refusal is judged, because a refusal is only evidence about the server if the server had the time the deadline promised it.

  That subtraction is bounded so it cannot become a blanket excuse. A dead port answers in about a millisecond, so it never reaches its budget at all and stays a plain negative however starved the host is. The two readings differ only in whether the answer beat the budget, which is what keeps "this host is busy" from turning into "no refusal counts".

  The guarantees that made the exit worth having are unchanged. A genuinely dead broker still ends the daemon on the same window and just as fast, because a dead port refuses immediately and the daemon's own connection to it closes. The starvation credit is bounded by a hard backstop that is consulted first and cannot be deferred by any other signal, so the repair can never become a daemon that outlives its broker.

  A failed lease renewal is likewise a question rather than a verdict now. The daemon re-reads the key: another daemon's row means it exits, a missing row is repaired by an atomic create that arbitrates on its own terms, and its own row means it carries on. What it does NOT do is keep serving while it works that out. Whether the process should live and whether it may serve are separate questions with different answers, and conflating them would replace an availability bug with a worse one: a compare-and-swap keeps one lease row, not one server, so a daemon still consuming the fan-out durable and answering `ctl.delivery` across that arbitration can share both with the replacement that just won the shard. It therefore unbinds fan-out, the inbox reader and both control responders BEFORE asking, withdraws its readiness claim while it is quiet, and re-arms only on proof, its own row on a re-read, or a won create. A broker that cannot be asked leaves it alive and silent, because not being able to ask is not permission to keep acting. Those quiet periods are recoverable under the daemon's own power: the evidence that ends them is the same evidence that proves they were unnecessary.

  Two smaller defects were found while grading that path rather than by reading it. A re-acquired lease was never flipped back to ready, so a daemon that had recovered served correctly while every readiness waiter in the space timed out against a permanently not-ready row. And the ownership re-read reported the daemon's cached revision rather than the broker's, under a comment asserting the record carries none; it does, and a renew whose write landed with only its reply lost left that token permanently one behind, refusing every later compare-and-swap over a sequence the daemon had moved itself.

  A daemon could not prove its own lease row was its own. The ownership test compared the row against the bare connection key while the endpoint rewrites the card id to its principal dot-form and stamps THAT, so the "this row is mine" answer was unreachable: a daemon re-reading after a failed renew did not recognise its own record, exited naming itself as the thief, and since that path drops the revision the release freed nothing. Comparing principals instead is also wrong, and the suite caught it where reading did not: the daemon's cred is a file every restart re-reads, so a replacement presents the SAME principal as the process it replaced, and a displaced daemon would read its successor's row as its own, keep serving a shard it had lost, and release the live holder's row on the way out. A row is now proven ours by holder AND a per-run incarnation, so a successor's row is never adopted.

  An ordinary stop could strand the shard, with no starvation and no broker fault involved. The daemon creates its lease row early in start-up and used to register its signal handlers only after binding Plane-3, flipping the row ready, and awaiting the membership feed and timer writer. A stop signal in between took the default action: immediate death, no release, the row claiming the shard with no process behind it until the bucket TTL expired, after which the next `cotal up` was refused outright and the shard was unservable by anyone. This was previously masked by a readiness wait that did not name whose readiness it was waiting for; correcting that wait made `cotal up` return the instant the row appears, and exposed it. Handlers are now armed the statement after the shard becomes the daemon's, a start-up fault in the same window releases the shard while still reporting the error and a non-zero exit, and shutdown releases against the broker's revision rather than the token the process happened to be holding, which a readiness write is enough to leave one step behind.

  `smoke:delivery-broker-coupling` was carried as untriaged debt and was grading nothing. It spawned the daemon without a `$SYS` observer cred and from a working directory whose root walk climbed out of the repo, so the daemon refused during startup, and that refusal satisfied the suite's own "exits when the broker is gone" assertion. It is now provisioned, pinned to a scratch workspace, required to name the reason it exited rather than merely to exit, and gated in CI.

### Patch Changes

- 1112755: Give fresh setup defaults the run capability alongside spawn. Document workflow tool setup, credential refresh for existing personas, and supported authentication modes.
- cd9c8dd: Grade the frozen-body egress guard against the predicate it actually replaced, instead of a pinned historical floor. The differential resolved its base as a fixed sha, so a guard could become stricter than that floor, be weakened back toward it, and still report zero weaker rows. The base is now resolved from history: the newest ancestor whose `agui.ts` differs from the source under test and still carries a classifier role, with the working tree as the head so an uncommitted weakening is graded, and an on-demand deepen so the pair exists in a depth-1 CI checkout. `COTAL_EGRESS_DIFF_BASE` adds a pair against an explicit PR base and never replaces one. Two holes the resolved run exposed are closed with it: the loader folded an unrecognised verdict into a throw, which would have read a new publishing verdict as withheld, and the closed-schema branch had no row naming it.
- c59d96d: Stop a parked step from dying on one slow pause-plane reply. A workflow `ask` that waited long enough settled `failed` with `{code: "L4000", kind: "handler-fault", message: "timeout"}` while most of its deadline was still unspent, the seat was alive, and nothing in the program threw. Measured on the reporting run: the two asks under 4.5 minutes settled `ok` and the two over 7.5 minutes failed with that exact record, with 11 minutes of deadline left.

  The cause is how long a parked step reads for. While a pause is parked the run host polls the plane for the life of the step, once for the settle fact and once for the broker's fire, each read riding a NATS API request with its own 5s client-side deadline. A reply that arrives after that deadline raises the client's bare `TimeoutError: timeout`, and the interpreter records any non-`EffectError` throw as `L4000 handler-fault` verbatim. So the step issued roughly one unretried request per second for its whole duration and one late reply ended it, which is why the exposure grew with how long the step waited rather than with anything about the program.

  A late reply is a fact about that one request and not about the pause behind it. The pause is a durable record on the plane, its timer is armed, and it is still answerable, so the read is now re-issued rather than raised, and the step settles on the answer it was waiting for. Re-reading is safe for the same reason the starvation repair's re-entry is: the plane's operations are idempotent by construction, and reading a one-use settle fact again observes the same world.

  It is the second half of a distinction the host already drew for #1508 and it reuses that machinery rather than adding its own. A client deadline has two causes that produce the identical error, and the host can tell them apart by measuring whether its own event loop ran: off the CPU is the host's own starvation (`L4025`), and on it is a plane that answered late. The case that moves is only the second, which the classifier previously answered "fault" and handed to the program as its own failure.

  Neither retry is unbounded and neither is merged into the other. A run that cannot be served must fail rather than hang, so the two conditions carry separate counts that are never reset, which bounds the call however they interleave; a host that stays starved still fails under `L4025`, and a plane that never answers now fails under the new `L4026` naming the measurement rather than the effect. The two are kept apart because the remedies differ: one says give this host capacity, the other says the broker is behind. Every failure that is not a client deadline is still raised on the first attempt, unretried and unwrapped, and still recorded as `L4000`.

  A recorded handler fault also carries the stack of the value that was thrown, in a new optional `error.stack` on the journal entry. A handler fault is the one failure class whose cause is in neither the program nor the language, so `message` alone ("timeout") is the symptom with no origin, and the durable entry is usually the only look anyone gets at it. The field is written only when the thrown value carried a non-empty string `stack`: a handler may throw a primitive, and a recorder that trusted the field would replace the handler's failure with its own.

- Updated dependencies [58f0e2d]
- Updated dependencies [0a52594]
- Updated dependencies [ba91ad5]
- Updated dependencies [06eccc3]
- Updated dependencies [6f248ac]
- Updated dependencies [5e23b1d]
- Updated dependencies [1112755]
- Updated dependencies [44cdcc2]
- Updated dependencies [6cc504b]
- Updated dependencies [840e641]
- Updated dependencies [504e78f]
- Updated dependencies [87dda9f]
- Updated dependencies [cd9c8dd]
- Updated dependencies [fc6f0b1]
- Updated dependencies [b7e5942]
- Updated dependencies [7875182]
- Updated dependencies [aaedc42]
- Updated dependencies [43a4281]
- Updated dependencies [4ab8b4b]
- Updated dependencies [fe813fe]
- Updated dependencies [55dae63]
- Updated dependencies [7df3498]
- Updated dependencies [c59d96d]
- Updated dependencies [83ab007]
- Updated dependencies [f4ddd02]
- Updated dependencies [438c629]
- Updated dependencies [5a34b2b]
- Updated dependencies [a211c52]
- Updated dependencies [254f5da]
- Updated dependencies [56afdaf]
- Updated dependencies [baed5d1]
- Updated dependencies [da119c6]
- Updated dependencies [0fdca5b]
  - @cotal-ai/manager@0.50.0
  - @cotal-ai/connector-core@0.50.0
  - @cotal-ai/cli@0.50.0
  - @cotal-ai/workspace@0.50.0
  - @cotal-ai/core@0.50.0
  - @cotal-ai/runtime@0.50.0
  - @cotal-ai/delivery@0.50.0
  - @cotal-ai/auth@0.50.0

## 0.49.0

### Minor Changes

- 6a03ccf: Stop republishing tool-call arguments and results onto `events.<owner>.<actor>`. The durable emitter drops `TOOL_CALL_ARGS` and `TOOL_CALL_RESULT` before the write-ahead log, and refuses to republish a frozen pre-fix frame that still carries them. A frozen frame whose event list cannot be read is withheld too, and the emitter halts by name rather than publishing bytes it could not inspect onto a channel with a different read ACL. An empty event list counts as unreadable rather than as nothing to object to, since no shipped writer can produce one, and so does a frame whose envelope does not parse: a wrong protocol version, or a missing or malformed `threadId`, `runId`, `epoch` or `seq`, is withheld rather than published. A body the policy cannot iterate at all is withheld on the same grounds, so the classifier answers for every input its signature accepts instead of throwing on some of them. Observers lose that tool output; that is the boundary. Tool start and end, text, and reasoning still go out.
- cf6ced5: Make `cotal input` wait for the target runtime to acknowledge the PTY write before printing its byte receipt. Custodial and in-process PTY writes now return the accepted UTF-8 byte count or reject, and the manager refuses missing, partial, or failed acknowledgements with an error that names the seat. A dropped write therefore exits non-zero without a `sent` receipt instead of claiming delivery from the intended buffer.
- 36d1779: Issued authority and run admission (SPEC 13.15, 14.8). A static credential is now an issuance: the issuer records its permission ceiling as evidence under a fresh generation before the material exists, its endpoint rows ride the versioned `ep.v1` rail with that generation pinned beside the caller triple, and a connected client reads its generation from an issuer-written accepted row. A hosted workflow run is admitted under the starting caller's resolved ceiling, recorded once per run in a dedicated admission store the driver cannot write, checked before every channel effect (wait open, fetch, recorded re-read, conclave writes), and revoked by an independent create-only marker that ends open waits at their next poll and refuses resume, takeover and reconcile. `run-start` on the legacy rail is refused with `permission-denied` and the `ai.cotal.ep.unbound-caller-authority` detail. `cotal run start --local` takes `--admit-read` and `--admit-publish` (required) and `cotal run revoke <runId> --local --by <who> --reason <text>` writes the marker. Three new per-space stores (`cotal_issued_`, `cotal_accepted_`, `cotal_admission_`), immutable at the broker: the admission and accepted stores are write-once per key, the evidence store is append-only and read first-on-key, and all three refuse rollup headers, message deletes and purges, so a holder of its own key row can neither widen nor erase what was recorded. Two new one-shot profiles (`issuer`, `run-admitter`), an admission read on the run mediator and operator profiles, and `COTAL_ACCEPTED_TOKEN` on every connector's spawn environment. Breaking pre-1.0 authority change.
- 6fd855f: Add a target-pinned hosted manager retirement phase that preserves host release ordering, uses the existing crash-resumable auth barrier, bounds activation to the canonical contract artifacts, and keeps remote manager maintenance on fresh host-owned admin authorization without copying host ledger state to participants.

### Patch Changes

- c8fe5a8: Make aggregate mutation coverage examine the full selected corpus, report every skipped or ungraded config with the checkout identity, and recognize declared repository entrypoints executed through subprocesses.
- 438d03a: Reject dmHistory / channelHistory / multiChannelHistory rows whose payload `from.id` disagrees with the forge-locked subject sender (SPEC §5). Fail closed on non-object payloads so one poisoned row cannot throw the whole page. Surviving DMs still take recipient from the subject. Trustworthiness here is `from.id` versus the subject sender; payload `from.name` / `from.role` remain advisory. History drain does not require a full CotalMessage shape.
- 0e58bac: Grade a replacement frozen-body egress guard against the predicate it replaced, on one corpus, both directions. The export name and shape both change; the loader binds the classifier by role. A boolean arm is never coerced from a three-way verdict. Also correct the agui-tool-result mutation why-block: the rebuilds stay because command poisons dist, not because this suite reads dist.
- 9a334ae: Honor connector-declared startup confirmation prompts in PTY seats by matching normalized terminal output, pressing Enter only when the prompt appears, and failing with a named bounded error when it does not.
- 9ff5c22: Make the first manager identity on a fresh root an exclusive create. Of N concurrent starts, exactly one process mints the instance file and the others adopt that identity or refuse with a named error, so they cannot take two leases.
- 159c5f0: Merge a complete agent file passed as a cotal_persona prompt into one frontmatter block. Authored channel grants, role, and agent survive load, explicit tool arguments win, and a malformed leading fence is refused rather than wrapped.
- 5b2281c: Compile the seat JavaScript and type entrypoints during pack and publish after validating both native helpers. A new installed-distribution smoke packs the full CLI closure from an assembled seat tree and proves a fresh npm install imports seat, imports the manager, and prints the packaged CLI help banner.
- 6836dd3: Allow `cotal send dm`, `msg`, and `ask` from an operator shell outside a managed seat. The transient
  sender now uses a fixed advisory display name while its wire principal continues to come from the
  resolved credential or user bearer.
- 86f0bb8: Resume an interrupted built-in connector refresh automatically when the durable seed stamp proves
  that the running CLI is advancing the store to a newer generation and no reconcile or seed child is
  still live. The manager now reaches readiness after that safe upgrade repair, while same-generation
  and unattributable interruption markers still fail closed and report the recorded package, phase,
  store generation, running generation, and absence of a live writer.
- 13f29e1: Pin Windows teardowns to process creation time. A launch writes a sibling identity file from the UTC FILETIME of `Get-Process StartTime`, and a stop refuses when that pin no longer matches. Records with no sibling pin stay on the upgrade-only legacy path.
- Updated dependencies [6a03ccf]
- Updated dependencies [0680a3f]
- Updated dependencies [a9c9849]
- Updated dependencies [b0aeca4]
- Updated dependencies [1469d18]
- Updated dependencies [0e58bac]
- Updated dependencies [348b8b7]
- Updated dependencies [9a334ae]
- Updated dependencies [18f3df0]
- Updated dependencies [9ff5c22]
- Updated dependencies [cf6ced5]
- Updated dependencies [36d1779]
- Updated dependencies [cd74517]
- Updated dependencies [61d08ab]
- Updated dependencies [e3f2d21]
- Updated dependencies [0a3e58a]
- Updated dependencies [062881a]
- Updated dependencies [159c5f0]
- Updated dependencies [c9ea091]
- Updated dependencies [5079c89]
- Updated dependencies [5395c7c]
- Updated dependencies [6fd855f]
- Updated dependencies [186fc62]
- Updated dependencies [1636927]
- Updated dependencies [5b2281c]
- Updated dependencies [dd6fea0]
- Updated dependencies [6836dd3]
- Updated dependencies [4b3881f]
- Updated dependencies [6fb1d64]
- Updated dependencies [b00f3c1]
- Updated dependencies [13f29e1]
  - @cotal-ai/connector-core@0.49.0
  - @cotal-ai/cli@0.49.0
  - @cotal-ai/core@0.49.0
  - @cotal-ai/manager@0.49.0
  - @cotal-ai/workspace@0.49.0
  - @cotal-ai/runtime@0.49.0
  - @cotal-ai/auth@0.49.0
  - @cotal-ai/delivery@0.49.0

## 0.48.2

### Patch Changes

- @cotal-ai/core@0.48.2
- @cotal-ai/workspace@0.48.2
- @cotal-ai/runtime@0.48.2
- @cotal-ai/cli@0.48.2
- @cotal-ai/manager@0.48.2
- @cotal-ai/delivery@0.48.2
- @cotal-ai/connector-core@0.48.2
- @cotal-ai/auth@0.48.2

## 0.48.1

### Patch Changes

- Updated dependencies [9c101cc]
- Updated dependencies [9a8a2a6]
  - @cotal-ai/manager@0.48.1
  - @cotal-ai/cli@0.48.1
  - @cotal-ai/connector-core@0.48.1
  - @cotal-ai/runtime@0.48.1
  - @cotal-ai/core@0.48.1
  - @cotal-ai/workspace@0.48.1
  - @cotal-ai/delivery@0.48.1
  - @cotal-ai/auth@0.48.1

## 0.48.0

### Patch Changes

- Updated dependencies [26af599]
- Updated dependencies [b6c843f]
  - @cotal-ai/cli@0.48.0
  - @cotal-ai/core@0.48.0
  - @cotal-ai/workspace@0.48.0
  - @cotal-ai/runtime@0.48.0
  - @cotal-ai/manager@0.48.0
  - @cotal-ai/connector-core@0.48.0
  - @cotal-ai/auth@0.48.0
  - @cotal-ai/delivery@0.48.0

## 0.47.1

### Patch Changes

- @cotal-ai/manager@0.47.1
- @cotal-ai/core@0.47.1
- @cotal-ai/workspace@0.47.1
- @cotal-ai/runtime@0.47.1
- @cotal-ai/cli@0.47.1
- @cotal-ai/delivery@0.47.1
- @cotal-ai/connector-core@0.47.1
- @cotal-ai/auth@0.47.1

## 0.47.0

### Minor Changes

- e6d3c96: Split Linux PTY ownership out of the manager worker: a one-shot launcher starts one detached custodian process per seat, and `Runtime.adopt` returns a live proxy over a permissioned Unix socket. Off Linux, pty spawn stays in-process and `adopt` throws a named custody-transport error.
- 30cf300: Ship linux-x64 and linux-arm64 SO_PEERCRED helpers from native builder jobs, assembled before pack and publish. `waitForExit` drops the controller socket so a manager worker can exit after the child is gone.

### Patch Changes

- 0855cb7: Grade each ambient `process.env` spread on its own, and strip `COTAL_` from the user-spawn auth-service child.
- f3103b3: Refresh an explicitly named local space from its matching same-server registry record instead of a record chosen by registry order.
- 4ea4257: Gate `@cotal-ai/seat` pack with `prepack` (not `prepare`) so a host-only tree cannot pack, and assert the native linux-x64/arm64 builder wiring in CI and Changesets from the workflow files.
- cf294e7: Settle pending wait-exit after a real child exit, drop the redundant handle catch, keep launch-failed when backlog throws on a closed attach stream, bound manager control-rail disconnects after a broker exit, refresh the bundled custody docs, and grade ci-ok as the sole always-running aggregate plus both pack polarities.
- Updated dependencies [0855cb7]
- Updated dependencies [8ec22cb]
- Updated dependencies [f3103b3]
- Updated dependencies [e6d3c96]
- Updated dependencies [cf294e7]
- Updated dependencies [8ec22cb]
- Updated dependencies [8aee1c0]
  - @cotal-ai/auth@0.47.0
  - @cotal-ai/cli@0.47.0
  - @cotal-ai/manager@0.47.0
  - @cotal-ai/connector-core@0.47.0
  - @cotal-ai/runtime@0.47.0
  - @cotal-ai/core@0.47.0
  - @cotal-ai/workspace@0.47.0
  - @cotal-ai/delivery@0.47.0

## 0.46.0

### Minor Changes

- 9d745af: Add the local durable runtime adoption seam and report legacy manager continuity before a running update can be described as hot. `Runtime.adopt` is optional: runtimes without durable custody omit it, and the manager refuses by name rather than requiring a throwing stub on every adapter. `cotal update --self` reports the selected manager before a global install and hands `--space` / `--server` / `--creds` to the replacement child.

### Patch Changes

- Updated dependencies [9d745af]
- Updated dependencies [18a0024]
- Updated dependencies [e986173]
  - @cotal-ai/core@0.46.0
  - @cotal-ai/cli@0.46.0
  - @cotal-ai/manager@0.46.0
  - @cotal-ai/connector-core@0.46.0
  - @cotal-ai/workspace@0.46.0
  - @cotal-ai/runtime@0.46.0
  - @cotal-ai/auth@0.46.0
  - @cotal-ai/delivery@0.46.0

## 0.45.0

### Patch Changes

- Updated dependencies [299a353]
- Updated dependencies [2a34295]
- Updated dependencies [38d7bb7]
  - @cotal-ai/core@0.45.0
  - @cotal-ai/cli@0.45.0
  - @cotal-ai/connector-core@0.45.0
  - @cotal-ai/manager@0.45.0
  - @cotal-ai/auth@0.45.0
  - @cotal-ai/delivery@0.45.0
  - @cotal-ai/runtime@0.45.0
  - @cotal-ai/workspace@0.45.0

## 0.44.0

### Patch Changes

- 2850a5a: Count a smoke suite as gated only when a CI job actually runs it. join-external live coverage now rides its own live-job step; a duplicate connect classifier that only `pnpm check` reached is gone. Backup live suites stay UNGATED as already-red (#643 / #1285).
- Updated dependencies [2850a5a]
- Updated dependencies [ba9af19]
  - @cotal-ai/cli@0.44.0
  - @cotal-ai/connector-core@0.44.0
  - @cotal-ai/manager@0.44.0
  - @cotal-ai/core@0.44.0
  - @cotal-ai/workspace@0.44.0
  - @cotal-ai/runtime@0.44.0
  - @cotal-ai/delivery@0.44.0
  - @cotal-ai/auth@0.44.0

## 0.43.0

### Patch Changes

- 6dd4dfb: Fail a commit that adds a suite line to the frozen `ci-suites.txt` list.

  The freeze has been a comment since #1052. A tail append is shard-stable and inventory-green, then conflicts the next PR. GitHub will not build a CONFLICTING PR, so that branch also gets zero CI. New suites go under `ci-suites.d/<sha256(name)>.txt`.

- acacca4: Run the sandbox-down adoption scan in CI, and require the three remaining live `down` wrappers to prove the sandbox held before the destructive verb.
- Updated dependencies [42b1fce]
- Updated dependencies [5038519]
- Updated dependencies [42635d2]
- Updated dependencies [64d6131]
- Updated dependencies [d967f76]
- Updated dependencies [890d08a]
- Updated dependencies [e5412a1]
- Updated dependencies [7ff0c21]
  - @cotal-ai/manager@0.43.0
  - @cotal-ai/cli@0.43.0
  - @cotal-ai/connector-core@0.43.0
  - @cotal-ai/core@0.43.0
  - @cotal-ai/auth@0.43.0
  - @cotal-ai/delivery@0.43.0
  - @cotal-ai/runtime@0.43.0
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
  - @cotal-ai/runtime@0.42.0
  - @cotal-ai/manager@0.42.0
  - @cotal-ai/delivery@0.42.0
  - @cotal-ai/connector-core@0.42.0
  - @cotal-ai/auth@0.42.0
  - @cotal-ai/cli@0.42.0
  - @cotal-ai/workspace@0.42.0

## 0.41.4

### Patch Changes

- @cotal-ai/core@0.41.4
- @cotal-ai/workspace@0.41.4
- @cotal-ai/runtime@0.41.4
- @cotal-ai/cli@0.41.4
- @cotal-ai/manager@0.41.4
- @cotal-ai/delivery@0.41.4
- @cotal-ai/connector-core@0.41.4
- @cotal-ai/auth@0.41.4

## 0.41.3

### Patch Changes

- Updated dependencies [436f7d4]
  - @cotal-ai/core@0.41.3
  - @cotal-ai/connector-core@0.41.3
  - @cotal-ai/auth@0.41.3
  - @cotal-ai/cli@0.41.3
  - @cotal-ai/delivery@0.41.3
  - @cotal-ai/manager@0.41.3
  - @cotal-ai/runtime@0.41.3
  - @cotal-ai/workspace@0.41.3

## 0.41.2

### Patch Changes

- @cotal-ai/manager@0.41.2
- @cotal-ai/core@0.41.2
- @cotal-ai/workspace@0.41.2
- @cotal-ai/runtime@0.41.2
- @cotal-ai/cli@0.41.2
- @cotal-ai/delivery@0.41.2
- @cotal-ai/connector-core@0.41.2
- @cotal-ai/auth@0.41.2

## 0.41.1

### Patch Changes

- a2687ed: Smoke suites launch the CLI through the workspace `node_modules/.bin/tsx` instead of `npx tsx`. From a scratch working directory `npx` resolves `tsx` from the npm cache or the registry rather than the workspace, and the registry install banner lands in the output the suites parse. A guard reddens on any suite that reintroduces the `npx tsx` form.
- 1eb94b8: The `ps-operator-path` and `presence-ttl-refresh-cli` smoke suites opt their CLI out of the connector seed reconcile, as fifteen sibling suites already do and as `up` does for the daemons it launches. Neither suite exercises the seeder, and on a cold npm cache the reconcile can consume the whole `cotal up` budget the fixtures allow.
- Updated dependencies [e7687e7]
- Updated dependencies [80ddc41]
  - @cotal-ai/manager@0.41.1
  - @cotal-ai/connector-core@0.41.1
  - @cotal-ai/core@0.41.1
  - @cotal-ai/workspace@0.41.1
  - @cotal-ai/runtime@0.41.1
  - @cotal-ai/cli@0.41.1
  - @cotal-ai/delivery@0.41.1
  - @cotal-ai/auth@0.41.1

## 0.41.0

### Patch Changes

- Updated dependencies [de258fb]
- Updated dependencies [42d80da]
- Updated dependencies [dbd7d98]
- Updated dependencies [96e1d54]
- Updated dependencies [bac1e00]
- Updated dependencies [5ec7feb]
- Updated dependencies [bc2f328]
- Updated dependencies [7dab05c]
  - @cotal-ai/core@0.41.0
  - @cotal-ai/connector-core@0.41.0
  - @cotal-ai/cli@0.41.0
  - @cotal-ai/workspace@0.41.0
  - @cotal-ai/auth@0.41.0
  - @cotal-ai/delivery@0.41.0
  - @cotal-ai/manager@0.41.0
  - @cotal-ai/runtime@0.41.0

## 0.40.0

### Patch Changes

- @cotal-ai/core@0.40.0
- @cotal-ai/workspace@0.40.0
- @cotal-ai/runtime@0.40.0
- @cotal-ai/cli@0.40.0
- @cotal-ai/manager@0.40.0
- @cotal-ai/delivery@0.40.0
- @cotal-ai/connector-core@0.40.0
- @cotal-ai/auth@0.40.0

## 0.39.1

### Patch Changes

- Updated dependencies [3f10a7b]
  - @cotal-ai/cli@0.39.1
  - @cotal-ai/core@0.39.1
  - @cotal-ai/workspace@0.39.1
  - @cotal-ai/runtime@0.39.1
  - @cotal-ai/manager@0.39.1
  - @cotal-ai/delivery@0.39.1
  - @cotal-ai/connector-core@0.39.1
  - @cotal-ai/auth@0.39.1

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

### Patch Changes

- Updated dependencies [2277e28]
- Updated dependencies [43e1f7d]
- Updated dependencies [34ff272]
  - @cotal-ai/core@0.39.0
  - @cotal-ai/runtime@0.39.0
  - @cotal-ai/connector-core@0.39.0
  - @cotal-ai/auth@0.39.0
  - @cotal-ai/cli@0.39.0
  - @cotal-ai/delivery@0.39.0
  - @cotal-ai/manager@0.39.0
  - @cotal-ai/workspace@0.39.0

## 0.38.0

### Patch Changes

- Updated dependencies [1a330c7]
- Updated dependencies [21d9552]
  - @cotal-ai/connector-core@0.38.0
  - @cotal-ai/workspace@0.38.0
  - @cotal-ai/manager@0.38.0
  - @cotal-ai/auth@0.38.0
  - @cotal-ai/cli@0.38.0
  - @cotal-ai/delivery@0.38.0
  - @cotal-ai/core@0.38.0

## 0.37.0

### Minor Changes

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

- 283de1c: Identify the running CLI artifact in `cotal status` and show the compared versions for stale Claude skills.
- 31443f1: Make package-filtered test commands run counted assertions instead of succeeding without tests.
- 959b596: Validate workstation and injected scan credentials against the delivery daemon's account before endpoint construction or singleton lease admission.
- 715df20: Add a read-only pull request guard that fails closed unless every named workflow expected for the exact head exists and succeeds.
- e5624fc: Split future CI smoke registrations into merge-safe per-suite fragments with stable shard assignment.
- 3cc980d: Resume an interrupted frozen endpoint-gate repair without repeating holder evictions that were
  already verified. Progress is durably bound to the registration operation, frozen-gate revision,
  and sorted holder set, while every retry still rechecks freeze-holder liveness. A mismatch restarts
  from zero, each completion is persisted before the next verification, and the gate reopens only
  after every current holder verifies. The endpoint executor can write only its exact repair key, and
  post-reopen cleanup failure cannot authorize a later freeze.
- 602d9b1: Parse pull request workflow declarations with the repository YAML parser so valid comments and flow forms cannot silently remove required exact-head checks.
- Updated dependencies [e5e68ed]
- Updated dependencies [283de1c]
- Updated dependencies [31443f1]
- Updated dependencies [1cd9e6b]
- Updated dependencies [a304a89]
- Updated dependencies [4e80261]
- Updated dependencies [c31de91]
- Updated dependencies [d4779db]
- Updated dependencies [959b596]
- Updated dependencies [1cb7042]
- Updated dependencies [6926b34]
- Updated dependencies [11be292]
- Updated dependencies [05d534b]
- Updated dependencies [d2c0fd3]
- Updated dependencies [9b6073f]
- Updated dependencies [7e45495]
- Updated dependencies [135ddaf]
- Updated dependencies [0660504]
- Updated dependencies [e703873]
- Updated dependencies [6b9525e]
- Updated dependencies [6c1cefe]
- Updated dependencies [c4094cb]
- Updated dependencies [00ac9d9]
- Updated dependencies [4feb60d]
- Updated dependencies [c09d750]
- Updated dependencies [b20644b]
- Updated dependencies [74c9a1b]
- Updated dependencies [bfd650c]
- Updated dependencies [e6c6947]
- Updated dependencies [b36bf50]
- Updated dependencies [3cc980d]
- Updated dependencies [9ff2363]
- Updated dependencies [9021896]
- Updated dependencies [42af545]
- Updated dependencies [0d45f44]
- Updated dependencies [d94b617]
- Updated dependencies [eb3b429]
- Updated dependencies [17046ac]
- Updated dependencies [d8b6e63]
- Updated dependencies [b7b932e]
- Updated dependencies [b323861]
- Updated dependencies [8eff985]
- Updated dependencies [b88edd9]
- Updated dependencies [063151b]
  - @cotal-ai/core@0.37.0
  - @cotal-ai/manager@0.37.0
  - @cotal-ai/connector-core@0.37.0
  - @cotal-ai/cli@0.37.0
  - @cotal-ai/delivery@0.37.0
  - @cotal-ai/workspace@0.37.0
  - @cotal-ai/auth@0.37.0

## 0.36.0

### Patch Changes

- Updated dependencies [7c5995b]
  - @cotal-ai/core@0.36.0
  - @cotal-ai/workspace@0.36.0
  - @cotal-ai/delivery@0.36.0
  - @cotal-ai/cli@0.36.0
  - @cotal-ai/manager@0.36.0
  - @cotal-ai/connector-core@0.36.0
  - @cotal-ai/auth@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [c5948e6]
- Updated dependencies [d457d7f]
- Updated dependencies [4919a53]
  - @cotal-ai/cli@0.35.0
  - @cotal-ai/connector-core@0.35.0
  - @cotal-ai/workspace@0.35.0
  - @cotal-ai/manager@0.35.0
  - @cotal-ai/auth@0.35.0
  - @cotal-ai/delivery@0.35.0
  - @cotal-ai/core@0.35.0

## 0.34.0

### Patch Changes

- Updated dependencies [9e4e4ed]
- Updated dependencies [53b70cc]
- Updated dependencies [22c3182]
- Updated dependencies [de00f4a]
  - @cotal-ai/cli@0.34.0
  - @cotal-ai/manager@0.34.0
  - @cotal-ai/core@0.34.0
  - @cotal-ai/connector-core@0.34.0
  - @cotal-ai/auth@0.34.0
  - @cotal-ai/delivery@0.34.0
  - @cotal-ai/workspace@0.34.0

## 0.33.9

### Patch Changes

- Updated dependencies [a497dfc]
  - @cotal-ai/connector-core@0.33.9
  - @cotal-ai/manager@0.33.9
  - @cotal-ai/core@0.33.9
  - @cotal-ai/workspace@0.33.9
  - @cotal-ai/cli@0.33.9
  - @cotal-ai/delivery@0.33.9
  - @cotal-ai/auth@0.33.9

## 0.33.8

### Patch Changes

- Updated dependencies [4ca18bb]
  - @cotal-ai/manager@0.33.8
  - @cotal-ai/core@0.33.8
  - @cotal-ai/workspace@0.33.8
  - @cotal-ai/cli@0.33.8
  - @cotal-ai/delivery@0.33.8
  - @cotal-ai/connector-core@0.33.8
  - @cotal-ai/auth@0.33.8

## 0.33.7

### Patch Changes

- Updated dependencies [576ac7d]
- Updated dependencies [7119b4c]
  - @cotal-ai/core@0.33.7
  - @cotal-ai/cli@0.33.7
  - @cotal-ai/workspace@0.33.7
  - @cotal-ai/connector-core@0.33.7
  - @cotal-ai/auth@0.33.7
  - @cotal-ai/delivery@0.33.7
  - @cotal-ai/manager@0.33.7

## 0.33.6

### Patch Changes

- Updated dependencies [7e250a3]
  - @cotal-ai/connector-core@0.33.6
  - @cotal-ai/manager@0.33.6
  - @cotal-ai/core@0.33.6
  - @cotal-ai/workspace@0.33.6
  - @cotal-ai/cli@0.33.6
  - @cotal-ai/delivery@0.33.6
  - @cotal-ai/auth@0.33.6

## 0.33.5

### Patch Changes

- @cotal-ai/core@0.33.5
- @cotal-ai/workspace@0.33.5
- @cotal-ai/cli@0.33.5
- @cotal-ai/manager@0.33.5
- @cotal-ai/delivery@0.33.5
- @cotal-ai/connector-core@0.33.5
- @cotal-ai/auth@0.33.5

## 0.33.4

### Patch Changes

- 1858932: The manager no longer ends its own process over its liveness lease. A renew that fails is re-read; a key still its own is adopted, a gone key is re-acquired, a key held by another process is reported and served through, and a broker that cannot be asked is retried for as long as it takes. Each change of state is one line in `manager.log`. The fail-close that took a manager and every pty seat it held down one tick past the lease TTL is removed, together with the detach-on-lease-loss path it needed. The endpoint also drops its manager-lease KV handle when it rebuilds a closed connection; before, every renew after a reconnect ran on the dead handle and timed out for good.
- Updated dependencies [2151b4a]
- Updated dependencies [5aa8a56]
- Updated dependencies [1858932]
  - @cotal-ai/connector-core@0.33.4
  - @cotal-ai/manager@0.33.4
  - @cotal-ai/core@0.33.4
  - @cotal-ai/auth@0.33.4
  - @cotal-ai/cli@0.33.4
  - @cotal-ai/delivery@0.33.4
  - @cotal-ai/workspace@0.33.4

## 0.33.3

### Patch Changes

- Updated dependencies [9e86dcc]
  - @cotal-ai/connector-core@0.33.3
  - @cotal-ai/manager@0.33.3
  - @cotal-ai/core@0.33.3
  - @cotal-ai/workspace@0.33.3
  - @cotal-ai/cli@0.33.3
  - @cotal-ai/delivery@0.33.3
  - @cotal-ai/auth@0.33.3

## 0.33.2

### Patch Changes

- Updated dependencies [8e212a6]
- Updated dependencies [ffdde4d]
  - @cotal-ai/connector-core@0.33.2
  - @cotal-ai/core@0.33.2
  - @cotal-ai/manager@0.33.2
  - @cotal-ai/auth@0.33.2
  - @cotal-ai/cli@0.33.2
  - @cotal-ai/delivery@0.33.2
  - @cotal-ai/workspace@0.33.2

## 0.33.1

### Patch Changes

- @cotal-ai/core@0.33.1
- @cotal-ai/workspace@0.33.1
- @cotal-ai/cli@0.33.1
- @cotal-ai/manager@0.33.1
- @cotal-ai/delivery@0.33.1
- @cotal-ai/connector-core@0.33.1
- @cotal-ai/auth@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [ba74c84]
  - @cotal-ai/core@0.33.0
  - @cotal-ai/connector-core@0.33.0
  - @cotal-ai/manager@0.33.0
  - @cotal-ai/cli@0.33.0
  - @cotal-ai/auth@0.33.0
  - @cotal-ai/delivery@0.33.0
  - @cotal-ai/workspace@0.33.0

## 0.32.0

### Patch Changes

- @cotal-ai/core@0.32.0
- @cotal-ai/workspace@0.32.0
- @cotal-ai/cli@0.32.0
- @cotal-ai/manager@0.32.0
- @cotal-ai/delivery@0.32.0
- @cotal-ai/connector-core@0.32.0
- @cotal-ai/auth@0.32.0

## 0.31.0

### Patch Changes

- Updated dependencies [4ef59c3]
  - @cotal-ai/connector-core@0.31.0
  - @cotal-ai/core@0.31.0
  - @cotal-ai/manager@0.31.0
  - @cotal-ai/cli@0.31.0
  - @cotal-ai/auth@0.31.0
  - @cotal-ai/delivery@0.31.0
  - @cotal-ai/workspace@0.31.0

## 0.30.2

### Patch Changes

- Updated dependencies [2395efd]
  - @cotal-ai/manager@0.30.2
  - @cotal-ai/connector-core@0.30.2
  - @cotal-ai/core@0.30.2
  - @cotal-ai/workspace@0.30.2
  - @cotal-ai/cli@0.30.2
  - @cotal-ai/delivery@0.30.2
  - @cotal-ai/auth@0.30.2

## 0.30.1

### Patch Changes

- Updated dependencies [1b4b386]
- Updated dependencies [aea08f9]
  - @cotal-ai/cli@0.30.1
  - @cotal-ai/core@0.30.1
  - @cotal-ai/connector-core@0.30.1
  - @cotal-ai/auth@0.30.1
  - @cotal-ai/delivery@0.30.1
  - @cotal-ai/manager@0.30.1
  - @cotal-ai/workspace@0.30.1

## 0.30.0

### Minor Changes

- ef01887: Add closed, host-issued remote manager-service authority for registered user-auth participants. It requires the dedicated `supervise` scope, restricts manager registration and credentials to one owner and opaque instance, and uses a lifecycle-bound prepare, activate, and renew flow with fail-closed renewal and same-owner descendant provisioning.

### Patch Changes

- 0def128: Report the host-authority requirement when a registered user-auth participant tries to supervise a remote mesh, and derive the registered broker address without accepting a mismatched override.
- Updated dependencies [6d03de0]
- Updated dependencies [68a8041]
- Updated dependencies [cc1f2e2]
- Updated dependencies [656921b]
- Updated dependencies [0e673ff]
- Updated dependencies [c6db901]
- Updated dependencies [569f4d3]
- Updated dependencies [b282f70]
- Updated dependencies [3443c57]
- Updated dependencies [97dea94]
- Updated dependencies [0323f5b]
- Updated dependencies [ef01887]
- Updated dependencies [196dddb]
- Updated dependencies [0def128]
  - @cotal-ai/auth@0.30.0
  - @cotal-ai/connector-core@0.30.0
  - @cotal-ai/cli@0.30.0
  - @cotal-ai/manager@0.30.0
  - @cotal-ai/core@0.30.0
  - @cotal-ai/delivery@0.30.0
  - @cotal-ai/workspace@0.30.0

## 0.29.2

### Patch Changes

- Updated dependencies [8531c13]
  - @cotal-ai/core@0.29.2
  - @cotal-ai/connector-core@0.29.2
  - @cotal-ai/auth@0.29.2
  - @cotal-ai/cli@0.29.2
  - @cotal-ai/delivery@0.29.2
  - @cotal-ai/manager@0.29.2
  - @cotal-ai/workspace@0.29.2

## 0.29.1

### Patch Changes

- Updated dependencies [9570a57]
  - @cotal-ai/cli@0.29.1
  - @cotal-ai/core@0.29.1
  - @cotal-ai/workspace@0.29.1
  - @cotal-ai/manager@0.29.1
  - @cotal-ai/delivery@0.29.1
  - @cotal-ai/connector-core@0.29.1
  - @cotal-ai/auth@0.29.1

## 0.29.0

### Patch Changes

- Updated dependencies [1f025c3]
  - @cotal-ai/core@0.29.0
  - @cotal-ai/auth@0.29.0
  - @cotal-ai/workspace@0.29.0
  - @cotal-ai/cli@0.29.0
  - @cotal-ai/connector-core@0.29.0
  - @cotal-ai/delivery@0.29.0
  - @cotal-ai/manager@0.29.0

## 0.28.2

### Patch Changes

- Updated dependencies [53f66c2]
- Updated dependencies [53f66c2]
  - @cotal-ai/cli@0.28.2
  - @cotal-ai/core@0.28.2
  - @cotal-ai/connector-core@0.28.2
  - @cotal-ai/auth@0.28.2
  - @cotal-ai/delivery@0.28.2
  - @cotal-ai/manager@0.28.2
  - @cotal-ai/workspace@0.28.2

## 0.28.1

### Patch Changes

- Updated dependencies [2a383fe]
  - @cotal-ai/core@0.28.1
  - @cotal-ai/connector-core@0.28.1
  - @cotal-ai/auth@0.28.1
  - @cotal-ai/cli@0.28.1
  - @cotal-ai/delivery@0.28.1
  - @cotal-ai/manager@0.28.1
  - @cotal-ai/workspace@0.28.1

## 0.28.0

### Minor Changes

- 716f97c: The public exchange face's /.well-known/cotal-mesh bundle is now actually consumable by
  `cotal meshes add --from`: the trust pins ride a `userAuth` arm (provider "cotal", idp pins,
  pinned exchange endpoint) exactly as `checkUserBundle` records them, instead of the flat
  idp/endpoints shape the consumer refused. New `--advertised-server <url>` on `cotal up` /
  `auth-service` (with `--exchange-public-port`) sets the broker address the bundle advertises —
  what participants dial through the reverse proxy (e.g. wss://…/mesh-ws) — instead of the
  loopback/LAN address the callout itself dials.

### Patch Changes

- Updated dependencies [a71fbd3]
- Updated dependencies [29c5268]
- Updated dependencies [09b6a3b]
- Updated dependencies [b8ee849]
- Updated dependencies [1f44ca6]
- Updated dependencies [4f7747f]
- Updated dependencies [9216d21]
- Updated dependencies [86f6b10]
- Updated dependencies [7bc71ab]
- Updated dependencies [a84cb62]
- Updated dependencies [716f97c]
- Updated dependencies [e26f4d1]
- Updated dependencies [45db9f8]
- Updated dependencies [200a93f]
- Updated dependencies [e377c7b]
- Updated dependencies [44738b2]
- Updated dependencies [a999a98]
- Updated dependencies [5db8641]
- Updated dependencies [316f84d]
- Updated dependencies [653c6cd]
  - @cotal-ai/connector-core@0.28.0
  - @cotal-ai/core@0.28.0
  - @cotal-ai/cli@0.28.0
  - @cotal-ai/workspace@0.28.0
  - @cotal-ai/auth@0.28.0
  - @cotal-ai/manager@0.28.0
  - @cotal-ai/delivery@0.28.0

## 0.27.0

### Patch Changes

- 900f630: Add the Jcode Harness API connector with a private managed session, Cotal MCP bridge, and operator documentation.
- Updated dependencies [0aed7fa]
- Updated dependencies [900f630]
- Updated dependencies [08a9cb8]
  - @cotal-ai/connector-core@0.27.0
  - @cotal-ai/workspace@0.27.0
  - @cotal-ai/manager@0.27.0
  - @cotal-ai/auth@0.27.0
  - @cotal-ai/cli@0.27.0
  - @cotal-ai/delivery@0.27.0
  - @cotal-ai/core@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies [aa1fe5f]
- Updated dependencies [3866fdc]
- Updated dependencies [f339690]
  - @cotal-ai/cli@0.26.0
  - @cotal-ai/workspace@0.26.0
  - @cotal-ai/manager@0.26.0
  - @cotal-ai/connector-core@0.26.0
  - @cotal-ai/auth@0.26.0
  - @cotal-ai/delivery@0.26.0
  - @cotal-ai/core@0.26.0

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

- 34caaf4: Agent seats no longer export their connection material into the environment every descendant
  process inherits. The broker URL, the creds path, the auth token, the user-mode identity and the
  local control token now ride a private 0600 launch-material file whose path is the only thing in the
  seat's environment; pi, codex and OpenCode drop even that path once they have read it (for OpenCode
  that happens in the `opencode serve` process its seat shim starts, which is also what runs the
  session's tool calls), while claude and hermes keep the reference because their readers are
  short-lived children that start later. A session driven by hand still sets `COTAL_CREDS` / `COTAL_SERVERS` itself, and a
  launch that carries both carriers is refused rather than resolved by precedence.

### Patch Changes

- Updated dependencies [636b4b8]
- Updated dependencies [3f1ee2f]
- Updated dependencies [17f8c57]
- Updated dependencies [aa6c63d]
- Updated dependencies [a4e4c49]
- Updated dependencies [b31d2af]
- Updated dependencies [c83e600]
- Updated dependencies [b501ec5]
- Updated dependencies [838c01e]
- Updated dependencies [a087c2b]
- Updated dependencies [0b602e4]
- Updated dependencies [b33ba93]
- Updated dependencies [34caaf4]
- Updated dependencies [a7742a7]
- Updated dependencies [8e38835]
- Updated dependencies [6959679]
  - @cotal-ai/core@0.25.0
  - @cotal-ai/manager@0.25.0
  - @cotal-ai/cli@0.25.0
  - @cotal-ai/connector-core@0.25.0
  - @cotal-ai/auth@0.25.0
  - @cotal-ai/delivery@0.25.0
  - @cotal-ai/workspace@0.25.0

## 0.24.0

### Patch Changes

- Updated dependencies [b7cc4fa]
- Updated dependencies [5b0642e]
  - @cotal-ai/core@0.24.0
  - @cotal-ai/connector-core@0.24.0
  - @cotal-ai/auth@0.24.0
  - @cotal-ai/cli@0.24.0
  - @cotal-ai/delivery@0.24.0
  - @cotal-ai/manager@0.24.0
  - @cotal-ai/workspace@0.24.0

## 0.23.0

### Minor Changes

- 5e3951a: events: an agent's second session publishes again, and the halt names the causes that can actually produce it

  Only an agent's first session ever published AG-UI events. Every session after it halted the emitter
  permanently. The write-ahead log is keyed per session and the event channel is keyed per principal,
  so a new session opened with an expectation that its channel was empty, while its own previous
  session had already filled it. The broker refused the publish and the emitter stopped for good. On a
  mesh with user authentication the agent name is the actor, and a restart forks the session id, so
  the first restart of any agent spawned with the event plane armed was enough to take its event
  stream dark. An agent on a static credential is reached the same way through preserve and resume,
  which relaunches the recorded identity while the session under it is new. Reproduced against a real
  broker across three sessions, and it did not recover on its own.

  Alongside the per-session logs the connector now keeps one record per principal, holding the last
  sequence the broker assigned on that channel, so a new session continues the stream instead of
  starting again from nothing. An installation upgrading from a release without that record recovers
  the sequence from the session logs already on disk, so the fix applies to agents that have already
  run rather than only to ones starting fresh. That recovery reads the sequence a log took an
  acknowledgement for but did not fold, which is where the real number sits when a session died in
  that window, and it refuses a log it cannot account for rather than taking the largest number it can
  find. An abandonment after a channel purge clears the record with the logs, and a record that reads
  zero is never re-seeded, because that is what abandonment writes.

  The halt message previously offered three causes, another writer, a restored stream, or a filtered
  purge, and the real one was not among them, so an operator went looking for a rogue writer. It now
  names what a moved tip can actually mean, including a concurrent session under the same principal
  and a frontier record that disagrees with the stream. It also names the one cause that is not
  another writer at all: a crash between the shared record's advance and the log's own record of the
  ack leaves the record ahead of the expectation the log is still holding, so the retry publishes a
  sequence the subject has already passed and the halt looks exactly like a foreign write. The
  message says what that state looks like on disk. It also states the real gap in the per-principal
  lock rather than claiming the lock prevents the case the halt fires on: the lock file lives under a
  workspace root, so a second emitter started against a different root meets no lock, while another
  host or a stale pid refuse the start instead of slipping past. And where it used to name an
  abandonment as the remedy, it now says no command performs one, names the directory that has to go,
  and says removing less leaves a mixed state the next start refuses. Clearing that state is valid
  only once the channel itself is back to empty, which of the causes above is true of a filtered
  purge alone; on any other cause the tip stays where it is, so removing the directory returns the
  same halt with the logs a tip could have been rebuilt from now gone, and the channel purge is the
  half that comes first.

  The scan that recovers a tip from the session logs refuses a linked entry and refuses a linked log,
  matching the directory chain that creates this state and already refused a symlinked component.
  Without that, a link planted where a session directory belongs took the scan to a log in another
  tree. What it does not close is a session directory swapped for a link in the moment between the
  check and the open: the non-following open flag covers the final name only, and closing that window
  would take a per-component walk the scan does not do. A log reachable under more than one name is
  refused too, and the ordinary way to produce one is copying a workspace with hard links, which makes
  the recovery refuse every log rather than half-trust them.

  The record itself is now graded on the file rather than on the writer's view of it. A second view of
  one record could take the tip backwards with no error at all, because the comparison was against
  memory while the rule was written about the value on disk. Nothing shipped reaches that today, and
  that is measured rather than assumed: a stale view publishes a stale expectation and the broker
  refuses it before an acknowledgement exists to record. It is guarded anyway, because an assumption
  recorded in prose where a guard belongs is what produced this defect in the first place. A record
  that goes corrupt underneath a live writer is now refused before the write instead of being
  overwritten, and an abandonment refuses outright when it cannot reach the shared record, rather than
  clearing the log's half and reporting a completed abandonment.

  MIGRATION: `AguiEmitter.start` now requires a `subjectFrontier`, and refuses at runtime without one
  rather than falling back to the per-session number, because that fallback is the defect. `EventWal`
  refuses the same way: a log with no record bound has no publish expectation and says so instead of
  offering its own last acknowledged sequence, and an abandonment on an unbound log now refuses rather
  than clearing half of the state, so anyone driving a log outside the emitter must bind one first.
  Anyone embedding the emitter directly must open a `FileSubjectFrontier` at the `subjectPath` that
  `ensureEventWalDir` now returns and pass it. Connectors in this repository are updated. No wire
  bytes move and no grant changes: the channel grammar is unchanged.

### Patch Changes

- Updated dependencies [401f0d6]
- Updated dependencies [5634356]
- Updated dependencies [5e3951a]
  - @cotal-ai/cli@0.23.0
  - @cotal-ai/workspace@0.23.0
  - @cotal-ai/connector-core@0.23.0
  - @cotal-ai/auth@0.23.0
  - @cotal-ai/delivery@0.23.0
  - @cotal-ai/manager@0.23.0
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

- Updated dependencies [dfad94f]
- Updated dependencies [57d3a57]
  - @cotal-ai/auth@0.22.0
  - @cotal-ai/connector-core@0.22.0
  - @cotal-ai/manager@0.22.0
  - @cotal-ai/workspace@0.22.0
  - @cotal-ai/core@0.22.0
  - @cotal-ai/cli@0.22.0
  - @cotal-ai/delivery@0.22.0

## 0.21.0

### Patch Changes

- Updated dependencies [4cf5f72]
- Updated dependencies [219d33c]
- Updated dependencies [9c2412c]
  - @cotal-ai/core@0.21.0
  - @cotal-ai/connector-core@0.21.0
  - @cotal-ai/workspace@0.21.0
  - @cotal-ai/cli@0.21.0
  - @cotal-ai/manager@0.21.0
  - @cotal-ai/auth@0.21.0
  - @cotal-ai/delivery@0.21.0

## 0.20.1

### Patch Changes

- Updated dependencies [2752fe7]
  - @cotal-ai/core@0.20.1
  - @cotal-ai/workspace@0.20.1
  - @cotal-ai/cli@0.20.1
  - @cotal-ai/manager@0.20.1
  - @cotal-ai/connector-core@0.20.1
  - @cotal-ai/auth@0.20.1
  - @cotal-ai/delivery@0.20.1

## 0.20.0

### Patch Changes

- Updated dependencies [4743594]
  - @cotal-ai/cli@0.20.0
  - @cotal-ai/core@0.20.0
  - @cotal-ai/workspace@0.20.0
  - @cotal-ai/manager@0.20.0
  - @cotal-ai/delivery@0.20.0
  - @cotal-ai/connector-core@0.20.0
  - @cotal-ai/auth@0.20.0

## 0.19.0

### Minor Changes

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

### Patch Changes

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

- c3dd6a5: fix(web): route on the channel the broker policed, not the one the publisher claimed

  The browser dashboard decided which channel a message belonged to by reading `msg.channel` off the
  payload. That field is written by the publisher, and the broker polices **subjects**, not payload
  fields, so a sender could put any channel name in a message body and have the dashboard file it
  into that channel's transcript, including a channel the sender had no permission to publish to.

  The verified channel was already available and was being discarded: the observer parses the subject
  to recover the authenticated sender, then dropped the rest of it. Routing now uses the channel
  derived from the subject the broker actually enforced. Where no authoritative channel exists
  (direct messages and anycast carry none), the publisher's claim is cleared rather than trusted, so a
  forged value cannot survive into a transcript, a channel list, or an unread badge.

  Two rendering fixes ride along, because a message whose content vanishes is the same class of defect
  one surface over. A part kind the surface has no renderer for previously produced an empty body, so
  a message with content displayed as a blank line; it now renders a marker naming the kind, and a
  part carrying data keeps that data instead of having it replaced by the marker. A surface that
  prints a marker while dropping the content looks like successful rendering, which is precisely the
  failure being removed. The two dashboard surfaces now share one parts renderer so they cannot drift
  apart on what a part looks like; that drift is how the original defect reached both of them.

  **Limits worth stating.** The new suites drive the served JavaScript directly: they execute the
  shipped handler and backfill functions and assert message content and destination, but no cell opens
  a browser or asserts rendered HTML, so this proves the routing and the renderer's return value, not
  that either survives to the pixels. Rendering of external observer/UI event frames, and the filter
  that selects them, are separate work and are untouched here. The dashboard's loopback HTTP surface
  is unauthenticated and this change does not alter that; a failed membership read still renders as a
  successful empty result, so a viewer cannot distinguish "nobody is subscribed" from "the read
  failed". Both predate this change and are named so the routing fix is not mistaken for making that
  surface safe.

- 0e44e37: fix(web): tell the browser a membership read failed instead of serving it as empty

  The dashboard's `/api/membership` route answered a failed read with `{asOf: undefined, members: []}`
  and a 200. `JSON.stringify` drops a key whose value is `undefined`, so those bytes are
  `{"members":[]}`, byte-identical to a successful read of a space where nobody is subscribed. The
  graph then reported the feed as `membership: traffic-only`, which asserts that the mesh publishes no
  membership feed, when the truth was that the read did not answer.

  A failed read now carries a 503 and names its condition; the two server-sent-event paths emit a
  named event instead of swallowing the rejection; and the page stops manufacturing an empty snapshot
  from a failed fetch or a non-200. The freshness pill gains an `unreadable` state, tested before
  `traffic-only` so a refusal cannot borrow that phrase.

- Updated dependencies [48c6631]
- Updated dependencies [ae2f31b]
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
- Updated dependencies [007a17b]
- Updated dependencies [eae512e]
- Updated dependencies [7f83b8c]
- Updated dependencies [82dd701]
- Updated dependencies [758e1e3]
- Updated dependencies [be624af]
- Updated dependencies [12f2df8]
- Updated dependencies [8572a5d]
- Updated dependencies [4e8d776]
  - @cotal-ai/core@0.19.0
  - @cotal-ai/connector-core@0.19.0
  - @cotal-ai/cli@0.19.0
  - @cotal-ai/workspace@0.19.0
  - @cotal-ai/manager@0.19.0
  - @cotal-ai/delivery@0.19.0
  - @cotal-ai/auth@0.19.0

## 0.18.0

### Minor Changes

- 665b378: Gate which broker addresses a mesh may be registered at, and make the unsafe one an explicit choice.

  Registering a mesh is how a machine starts sending agent credentials to a broker it does not run,
  and nothing here can require an encrypted connection yet. NATS announces itself in plaintext
  before anyone authenticates, so an attacker on the path can pose as the broker and read the
  credential straight out of the connect; a `tls://` URL does not prevent it, because it is the
  connect options rather than the scheme that make the client insist on TLS.

  `cotal meshes add` therefore gates on the address. Loopback literals (`127.0.0.0/8`, `::1`) are
  permitted because nothing leaves the machine. Private-overlay literals (`100.64.0.0/10`,
  `fd7a:115c:a1e0::/48`) require `--allow-unencrypted-overlay`, an explicit acceptance that is
  recorded on the mesh entry: they ride an encrypted tunnel only while that tunnel is actually up,
  and with it down the range is ordinary carrier-grade NAT that hostile routing can answer. A
  printed warning was not enough — stderr is not read by scripts, and it was not persisted, so
  nothing repeated it at the dials that followed. Everything else is refused, including ordinary
  private ranges such as `10.x` and `192.168.x` — a café network is private too, and private is not
  the same as yours.

  Registering an authenticated mesh also copies that mesh's `.cotal/auth`, which carries the space's
  account **signing seed**: a machine holding it can mint any identity in the space until the signing
  key is rotated and every credential re-minted. The docs and the guided form now say so where the
  operator reads them, and `cotal mint` alone does not substitute (registration needs signing
  material that composes).

  **Scope, stated precisely so this is not read as more.** This gates NEW REGISTRATIONS, and only
  those. It is not a client-side dial fence: a record written before this change, or a `--server`
  override, reaches the broker through the ordinary connect path without consulting it. Calling the
  join path "protected" or "made safe" would be wrong. Fencing the credential-bearing dial itself
  is separate work.

  Hostnames are refused as well, even ones that resolve somewhere permitted, because otherwise
  whoever answers the lookup decides which machine receives the credentials. The check runs before
  `--force`, which exists for a mesh that is temporarily down and never waives it.

### Patch Changes

- Updated dependencies [0ab9b4d]
- Updated dependencies [208ad1f]
- Updated dependencies [b519e73]
- Updated dependencies [665b378]
- Updated dependencies [4d14037]
- Updated dependencies [f6b8b27]
- Updated dependencies [d361951]
  - @cotal-ai/core@0.18.0
  - @cotal-ai/auth@0.18.0
  - @cotal-ai/manager@0.18.0
  - @cotal-ai/connector-core@0.18.0
  - @cotal-ai/delivery@0.18.0
  - @cotal-ai/cli@0.18.0
  - @cotal-ai/workspace@0.18.0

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

- a306df0: Never consume a Claude Code peer's message without delivering it.

  An unattended agent could go permanently silent after a direct message. The connector's lifecycle
  hook acked the message and marked it handled while it was still only _formatting_ the hook reply
  that carries it, but that reply has to reach the runtime through the hook relay, which abandons the
  exchange after two seconds. When it did not land, the agent's model never saw the message while the
  connector had already committed it — and because the message was recorded as handled, its own
  JetStream redelivery was acked and discarded on arrival, so nothing could bring it back. The peer
  simply stopped answering, and only a human noticed.

  A message is now committed only once the reply carrying it has cleared both legs of its journey, not
  just the first. The hook relay confirms back to the connector only after its own write to the
  runtime has completed cleanly, and the connector waits for that receipt
  (`startControlServer` gains an additive `onReply(event, delivered)`, and a client opts in with
  `handoff: true`); anything less leaves the message un-acked, so it redelivers and the agent is woken
  again. Binding to the connector's own socket write was not enough: a large injection that the
  relay's one-second flush backstop kills mid-write reaches nothing, and the batch was still
  committed. The verdict is tracked per hook event rather than in one slot, because hook frames are
  separate connections that can overlap and would otherwise let one frame's outcome commit another
  frame's messages. This errs toward delivering twice rather than losing one: a re-surfaced batch is
  flagged as a possible repeat.

  Two further ways the same path could go quiet are closed. Presence updates no longer gate delivery —
  a failed presence write used to skip both the message injection and the end-of-turn flush of
  anything held while the agent was busy. And a rejected wake notification is now retried with a
  bounded backoff, since for an idle agent it is the only thing that can wake it.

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

- a74a768: Sandbox the temp root in the smokes that mint a mesh fixture there, so a `.cotal` left above the temp base (`/tmp/.cotal` on Linux CI runners) can no longer capture the fixture and make a suite grade a live mesh. One shared implementation in `bin/smoke/_scratch.ts`, used by `spawn-from-anywhere`, `down-target`, and both `ps` suites. The dead-manager cells now assert that the manager was found, was alive, and is dead, instead of skipping their own kill when the pid file is missing.
- Updated dependencies [975cad1]
- Updated dependencies [c76a49d]
- Updated dependencies [fd361fe]
- Updated dependencies [a306df0]
- Updated dependencies [2768f5b]
- Updated dependencies [a26e5f2]
- Updated dependencies [019afc3]
- Updated dependencies [91b75e3]
- Updated dependencies [3539f20]
- Updated dependencies [463d597]
- Updated dependencies [9093440]
- Updated dependencies [d49f505]
- Updated dependencies [f85ffbf]
- Updated dependencies [141c4dd]
- Updated dependencies [14ff831]
- Updated dependencies [11cd652]
- Updated dependencies [a74a768]
- Updated dependencies [9e13648]
- Updated dependencies [185e721]
  - @cotal-ai/core@0.17.0
  - @cotal-ai/cli@0.17.0
  - @cotal-ai/connector-core@0.17.0
  - @cotal-ai/workspace@0.17.0
  - @cotal-ai/manager@0.17.0
  - @cotal-ai/auth@0.17.0
  - @cotal-ai/delivery@0.17.0

## 0.16.0

### Minor Changes

- 531d37d: Register, list and unregister meshes from the CLI.

  `cotal meshes add <space> --server <url> [--root <dir>] [--mode auth|open]` records a mesh this
  machine did not start — one running on another machine, a shared broker, a hosted space — so
  `--space`, `cotal use` and a bare `cotal spawn` can reach it from any directory. The broker is
  probed before anything is written, so a wrong address or credentials that mesh will not accept fail
  at registration instead of at the first spawn; `--force` records without verifying and replaces an existing
  record. `cotal meshes rm <space> …` drops records (never stopping a mesh: a mesh running here is
  refused in favour of `cotal down`) and releases the `current` pointer when it pointed at one.

  Registry records now carry an origin, and an automatic prune only ever deletes records that
  `cotal up` wrote. A record added by hand cannot be reconstructed by this machine, so an unreachable
  broker under one is reported — `offline` in `cotal meshes`, and a preflight failure that names
  `cotal meshes rm` rather than `cotal up` — instead of silently unregistering a mesh that was live
  all along.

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

### Patch Changes

- Updated dependencies [531d37d]
- Updated dependencies [498055c]
  - @cotal-ai/workspace@0.16.0
  - @cotal-ai/cli@0.16.0
  - @cotal-ai/core@0.16.0
  - @cotal-ai/auth@0.16.0
  - @cotal-ai/delivery@0.16.0
  - @cotal-ai/manager@0.16.0
  - @cotal-ai/connector-core@0.16.0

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

### Patch Changes

- Updated dependencies [f89560a]
  - @cotal-ai/connector-core@0.15.0
  - @cotal-ai/core@0.15.0
  - @cotal-ai/workspace@0.15.0
  - @cotal-ai/cli@0.15.0
  - @cotal-ai/manager@0.15.0
  - @cotal-ai/auth@0.15.0
  - @cotal-ai/delivery@0.15.0

## 0.14.11

### Patch Changes

- Updated dependencies [ca962f7]
  - @cotal-ai/cli@0.14.11
  - @cotal-ai/core@0.14.11
  - @cotal-ai/workspace@0.14.11
  - @cotal-ai/manager@0.14.11
  - @cotal-ai/delivery@0.14.11
  - @cotal-ai/connector-core@0.14.11
  - @cotal-ai/auth@0.14.11

## 0.14.10

### Patch Changes

- dcde8df: Node-version preflight now gives the remedy that matches how cotal was installed. When the
  launcher written by `curl -fsSL https://get.cotal.ai | sh` is in use (it sets
  `COTAL_LAUNCHER=1`), a pinned runtime that has been replaced by an older Node points at
  re-running the installer, or at `--vendor-node` to stop depending on the system Node
  entirely, rather than at generic nvm advice. Installs that did not come from the installer
  keep the nvm guidance and now also mention the installer as an option.
  - @cotal-ai/core@0.14.10
  - @cotal-ai/workspace@0.14.10
  - @cotal-ai/cli@0.14.10
  - @cotal-ai/manager@0.14.10
  - @cotal-ai/delivery@0.14.10
  - @cotal-ai/connector-core@0.14.10
  - @cotal-ai/auth@0.14.10

## 0.14.9

### Patch Changes

- Updated dependencies [a4c082a]
- Updated dependencies [c88ef4c]
  - @cotal-ai/workspace@0.14.9
  - @cotal-ai/cli@0.14.9
  - @cotal-ai/manager@0.14.9
  - @cotal-ai/auth@0.14.9
  - @cotal-ai/delivery@0.14.9
  - @cotal-ai/core@0.14.9
  - @cotal-ai/connector-core@0.14.9

## 0.14.8

### Patch Changes

- Updated dependencies [84f6200]
  - @cotal-ai/core@0.14.8
  - @cotal-ai/cli@0.14.8
  - @cotal-ai/manager@0.14.8
  - @cotal-ai/connector-core@0.14.8
  - @cotal-ai/auth@0.14.8
  - @cotal-ai/delivery@0.14.8
  - @cotal-ai/workspace@0.14.8

## 0.14.7

### Patch Changes

- Updated dependencies [12ad5e3]
  - @cotal-ai/manager@0.14.7
  - @cotal-ai/cli@0.14.7
  - @cotal-ai/workspace@0.14.7
  - @cotal-ai/auth@0.14.7
  - @cotal-ai/delivery@0.14.7
  - @cotal-ai/core@0.14.7
  - @cotal-ai/connector-core@0.14.7

## 0.14.6

### Patch Changes

- Updated dependencies [ed62069]
  - @cotal-ai/workspace@0.14.6
  - @cotal-ai/auth@0.14.6
  - @cotal-ai/cli@0.14.6
  - @cotal-ai/delivery@0.14.6
  - @cotal-ai/manager@0.14.6
  - @cotal-ai/core@0.14.6
  - @cotal-ai/connector-core@0.14.6

## 0.14.5

### Patch Changes

- Updated dependencies [1a1c4e1]
  - @cotal-ai/manager@0.14.5
  - @cotal-ai/core@0.14.5
  - @cotal-ai/workspace@0.14.5
  - @cotal-ai/cli@0.14.5
  - @cotal-ai/delivery@0.14.5
  - @cotal-ai/connector-core@0.14.5
  - @cotal-ai/auth@0.14.5

## 0.14.4

### Patch Changes

- Updated dependencies [eccf48c]
  - @cotal-ai/manager@0.14.4
  - @cotal-ai/cli@0.14.4
  - @cotal-ai/core@0.14.4
  - @cotal-ai/workspace@0.14.4
  - @cotal-ai/delivery@0.14.4
  - @cotal-ai/connector-core@0.14.4
  - @cotal-ai/auth@0.14.4

## 0.14.3

### Patch Changes

- Updated dependencies [fce3199]
  - @cotal-ai/connector-core@0.14.3
  - @cotal-ai/workspace@0.14.3
  - @cotal-ai/cli@0.14.3
  - @cotal-ai/manager@0.14.3
  - @cotal-ai/auth@0.14.3
  - @cotal-ai/delivery@0.14.3
  - @cotal-ai/core@0.14.3

## 0.14.2

### Patch Changes

- 5457b55: Require Node >= 22 and fail fast with a clear message on older Node.

  The bundled `nats-server` broker (`@eplightning/nats-server-*`) declares `engines.node >= 22`, and
  npm silently skips an optional dependency whose engine the running Node doesn't satisfy — so on any
  Node older than 22 the broker binary was never installed, surfacing later as a misleading
  "nats-server not found". Older Node also crashed the CLI outright on a Node-20+ regex in a transitive
  dependency, and only a non-fatal engine warning was emitted rather than a hard stop.

  The executable entry is now a thin Node-version preflight (`bin/cotal.ts`) that checks the running
  Node before any heavy import is parsed and hands off to the real composition root (`bin/run.ts`) only
  when it passes; on Node < 22 it prints an actionable message (upgrade Node; clear the npx cache if a
  stale install is being reused) and exits non-zero. The declared `engines.node` floor is corrected from
  `>=20` to `>=22` to match the broker's real requirement (Node 20/21 satisfied the old floor but
  never got the bundled broker), and the `nats-server` resolution error now names the root cause and
  the fix instead of a generic PATH hint.

- Updated dependencies [5457b55]
  - @cotal-ai/cli@0.14.2
  - @cotal-ai/core@0.14.2
  - @cotal-ai/workspace@0.14.2
  - @cotal-ai/manager@0.14.2
  - @cotal-ai/delivery@0.14.2
  - @cotal-ai/connector-core@0.14.2
  - @cotal-ai/auth@0.14.2

## 0.14.1

### Patch Changes

- Updated dependencies [cf6b82f]
  - @cotal-ai/cli@0.14.1
  - @cotal-ai/core@0.14.1
  - @cotal-ai/workspace@0.14.1
  - @cotal-ai/manager@0.14.1
  - @cotal-ai/delivery@0.14.1
  - @cotal-ai/connector-core@0.14.1
  - @cotal-ai/auth@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies [ffbb43f]
- Updated dependencies [8aee34e]
- Updated dependencies [02b3243]
- Updated dependencies [7a46ce5]
  - @cotal-ai/cli@0.14.0
  - @cotal-ai/connector-core@0.14.0
  - @cotal-ai/core@0.14.0
  - @cotal-ai/workspace@0.14.0
  - @cotal-ai/manager@0.14.0
  - @cotal-ai/auth@0.14.0
  - @cotal-ai/delivery@0.14.0

## 0.13.2

### Patch Changes

- 6960658: The web dashboard now ships and versions with the `cotal-ai` binary. Previously `@cotal-ai/web` was fetched separately on its own version line, so upgrading the CLI (`npm i -g cotal-ai@new`) left the dashboard stale, and the documented `cotal ext add @cotal-ai/web` could not cross the 0.x caret to reach the new release, leaving customers on an old dashboard with no clean way forward.

  web is now a bundled first-party extension alongside the connectors: it is carried inside the `cotal-ai` package and the boot reconcile installs and version-refreshes it from that bundled payload at the binary's own version. So `npm i -g cotal-ai@X` brings the dashboard to X automatically and offline on the normal upgrade path, exactly like the connectors (a deliberate operator pin or a rollback is the operator's choice, same as any connector). To make this possible, web is repackaged to be self-contained — its marked/DOMPurify browser builds are copied into its own `dist` and served from there instead of resolving `node_modules` at runtime — so it seeds with no runtime dependencies.

  The bundle path is hardened so the update stays clean and verifiable: the prepack asserts every seeded payload's `name` and `version` match the umbrella (the `fixed` group keeps them lockstep), the reconcile verifies each (re)installed extension is recorded, on disk, and at the generation version before it stamps success (a version-skewed payload fails loud), and web publishes a `vendor-manifest.json` (name/version/license/sha512) of its bundled marked/DOMPurify so the shipped browser libs stay auditable.

- Updated dependencies [c3afdaa]
- Updated dependencies [9e3fdd6]
- Updated dependencies [666a1a1]
- Updated dependencies [2ed747d]
- Updated dependencies [9625ec6]
- Updated dependencies [6960658]
  - @cotal-ai/core@0.13.2
  - @cotal-ai/workspace@0.13.2
  - @cotal-ai/delivery@0.13.2
  - @cotal-ai/manager@0.13.2
  - @cotal-ai/cli@0.13.2
  - @cotal-ai/connector-core@0.13.2
  - @cotal-ai/auth@0.13.2

## 0.13.1

### Patch Changes

- Updated dependencies [5fb7b23]
  - @cotal-ai/cli@0.13.1
  - @cotal-ai/connector-core@0.13.1
  - @cotal-ai/manager@0.13.1
  - @cotal-ai/core@0.13.1
  - @cotal-ai/workspace@0.13.1
  - @cotal-ai/delivery@0.13.1
  - @cotal-ai/auth@0.13.1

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
  - @cotal-ai/auth@0.13.0
  - @cotal-ai/manager@0.13.0
  - @cotal-ai/cli@0.13.0
  - @cotal-ai/delivery@0.13.0
  - @cotal-ai/connector-core@0.13.0
  - @cotal-ai/workspace@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies [be66729]
- Updated dependencies [046f485]
- Updated dependencies [47d2584]
- Updated dependencies [4e0e641]
  - @cotal-ai/cli@0.12.0
  - @cotal-ai/core@0.12.0
  - @cotal-ai/workspace@0.12.0
  - @cotal-ai/manager@0.12.0
  - @cotal-ai/connector-core@0.12.0
  - @cotal-ai/auth@0.12.0
  - @cotal-ai/delivery@0.12.0

## 0.11.6

### Patch Changes

- 7b24953: Rebind extension peer links to the current Cotal host before lazy import, allowing global installs and source worktrees to share one extension prefix. Keep the Hermes launcher self-contained so it does not resolve a mutable host peer after launch.
- Updated dependencies [7b24953]
  - @cotal-ai/workspace@0.11.6
  - @cotal-ai/cli@0.11.6
  - @cotal-ai/auth@0.11.6
  - @cotal-ai/delivery@0.11.6
  - @cotal-ai/manager@0.11.6
  - @cotal-ai/core@0.11.6
  - @cotal-ai/connector-core@0.11.6

## 0.11.5

### Patch Changes

- 446ccc4: Resolve package-manager bin symlinks before locating the connector seed generation and bundled payloads.
- Updated dependencies [446ccc4]
  - @cotal-ai/cli@0.11.5
  - @cotal-ai/core@0.11.5
  - @cotal-ai/workspace@0.11.5
  - @cotal-ai/manager@0.11.5
  - @cotal-ai/delivery@0.11.5
  - @cotal-ai/connector-core@0.11.5
  - @cotal-ai/auth@0.11.5

## 0.11.4

### Patch Changes

- 1935221: Ship the built-in agent connectors (claude, opencode, hermes, pi) as removable `cotal ext` plugins. They are seeded on first run through the same `ext add` path a third party uses, resolved lazily per spawn, and deletable with `cotal ext remove`; they are no longer hardcoded imports or dependencies of `cotal-ai`.
- Updated dependencies [1935221]
- Updated dependencies [5634ae4]
  - @cotal-ai/core@0.11.4
  - @cotal-ai/workspace@0.11.4
  - @cotal-ai/cli@0.11.4
  - @cotal-ai/manager@0.11.4
  - @cotal-ai/connector-core@0.11.4
  - @cotal-ai/auth@0.11.4
  - @cotal-ai/delivery@0.11.4

## 0.11.3

### Patch Changes

- 1a954e8: Add the Pi host-native connector with confirmed custom-message delivery, cooperative shutdown, and a standalone extension artifact.
- Updated dependencies [1a954e8]
  - @cotal-ai/pi@0.11.3
  - @cotal-ai/core@0.11.3
  - @cotal-ai/workspace@0.11.3
  - @cotal-ai/cli@0.11.3
  - @cotal-ai/manager@0.11.3
  - @cotal-ai/delivery@0.11.3
  - @cotal-ai/connector-core@0.11.3
  - @cotal-ai/connector-claude-code@0.11.3
  - @cotal-ai/connector-hermes@0.11.3
  - @cotal-ai/connector-opencode@0.11.3
  - @cotal-ai/auth@0.11.3

## 0.11.2

### Patch Changes

- 93fd521: Add the installable Orca runtime, registry-driven extension providers and local-process lifecycle,
  selective shutdown, and `cotal endpoints` for the complete live presence roster.
  - @cotal-ai/core@0.11.2
  - @cotal-ai/workspace@0.11.2
  - @cotal-ai/cli@0.11.2
  - @cotal-ai/manager@0.11.2
  - @cotal-ai/delivery@0.11.2
  - @cotal-ai/connector-core@0.11.2
  - @cotal-ai/connector-claude-code@0.11.2
  - @cotal-ai/connector-hermes@0.11.2
  - @cotal-ai/connector-opencode@0.11.2
  - @cotal-ai/auth@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [5b2863a]
  - @cotal-ai/cli@0.11.1
  - @cotal-ai/workspace@0.11.1
  - @cotal-ai/connector-core@0.11.1
  - @cotal-ai/auth@0.11.1
  - @cotal-ai/delivery@0.11.1
  - @cotal-ai/manager@0.11.1
  - @cotal-ai/connector-claude-code@0.11.1
  - @cotal-ai/connector-hermes@0.11.1
  - @cotal-ai/connector-opencode@0.11.1
  - @cotal-ai/core@0.11.1
  - @cotal-ai/cmux@0.11.1
  - @cotal-ai/tmux@0.11.1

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
  - @cotal-ai/cli@0.11.0
  - @cotal-ai/manager@0.11.0
  - @cotal-ai/delivery@0.11.0
  - @cotal-ai/auth@0.11.0
  - @cotal-ai/connector-core@0.11.0
  - @cotal-ai/connector-claude-code@0.11.0
  - @cotal-ai/connector-opencode@0.11.0
  - @cotal-ai/connector-hermes@0.11.0
  - @cotal-ai/cmux@0.11.0
  - @cotal-ai/tmux@0.11.0

## 0.10.1

### Patch Changes

- Updated dependencies [e3a53e3]
  - @cotal-ai/core@0.10.1
  - @cotal-ai/workspace@0.10.1
  - @cotal-ai/cli@0.10.1
  - @cotal-ai/manager@0.10.1
  - @cotal-ai/connector-core@0.10.1
  - @cotal-ai/connector-claude-code@0.10.1
  - @cotal-ai/connector-opencode@0.10.1
  - @cotal-ai/connector-hermes@0.10.1
  - @cotal-ai/cmux@0.10.1
  - @cotal-ai/tmux@0.10.1
  - @cotal-ai/delivery@0.10.1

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
  - @cotal-ai/cli@0.10.0
  - @cotal-ai/manager@0.10.0
  - @cotal-ai/delivery@0.10.0
  - @cotal-ai/cmux@0.10.0
  - @cotal-ai/tmux@0.10.0
  - @cotal-ai/connector-core@0.10.0
  - @cotal-ai/connector-claude-code@0.10.0
  - @cotal-ai/connector-hermes@0.10.0
  - @cotal-ai/connector-opencode@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [14510c3]
  - @cotal-ai/core@0.9.1
  - @cotal-ai/manager@0.9.1
  - @cotal-ai/cmux@0.9.1
  - @cotal-ai/connector-claude-code@0.9.1
  - @cotal-ai/connector-hermes@0.9.1
  - @cotal-ai/connector-opencode@0.9.1
  - @cotal-ai/tmux@0.9.1
  - @cotal-ai/cli@0.9.1
  - @cotal-ai/delivery@0.9.1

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
  - @cotal-ai/cli@0.9.0
  - @cotal-ai/manager@0.9.0
  - @cotal-ai/delivery@0.9.0
  - @cotal-ai/cmux@0.9.0
  - @cotal-ai/tmux@0.9.0
  - @cotal-ai/connector-claude-code@0.9.0
  - @cotal-ai/connector-hermes@0.9.0
  - @cotal-ai/connector-opencode@0.9.0

## 0.8.3

### Patch Changes

- Updated dependencies [a10ed79]
  - @cotal-ai/connector-opencode@0.8.3
  - @cotal-ai/connector-claude-code@0.8.3
  - @cotal-ai/core@0.8.3
  - @cotal-ai/manager@0.8.3
  - @cotal-ai/connector-hermes@0.8.3
  - @cotal-ai/cmux@0.8.3
  - @cotal-ai/tmux@0.8.3
  - @cotal-ai/cli@0.8.3
  - @cotal-ai/delivery@0.8.3

## 0.8.2

### Patch Changes

- Updated dependencies [58b673a]
  - @cotal-ai/connector-opencode@0.8.2
  - @cotal-ai/core@0.8.2
  - @cotal-ai/cli@0.8.2
  - @cotal-ai/manager@0.8.2
  - @cotal-ai/delivery@0.8.2
  - @cotal-ai/cmux@0.8.2
  - @cotal-ai/tmux@0.8.2
  - @cotal-ai/connector-claude-code@0.8.2
  - @cotal-ai/connector-hermes@0.8.2

## 0.8.1

### Patch Changes

- Updated dependencies [15fb826]
  - @cotal-ai/core@0.8.1
  - @cotal-ai/cmux@0.8.1
  - @cotal-ai/connector-claude-code@0.8.1
  - @cotal-ai/connector-hermes@0.8.1
  - @cotal-ai/connector-opencode@0.8.1
  - @cotal-ai/tmux@0.8.1
  - @cotal-ai/cli@0.8.1
  - @cotal-ai/delivery@0.8.1
  - @cotal-ai/manager@0.8.1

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
  - @cotal-ai/cli@0.8.0
  - @cotal-ai/manager@0.8.0
  - @cotal-ai/delivery@0.8.0
  - @cotal-ai/cmux@0.8.0
  - @cotal-ai/tmux@0.8.0
  - @cotal-ai/connector-claude-code@0.8.0
  - @cotal-ai/connector-hermes@0.8.0
  - @cotal-ai/connector-opencode@0.8.0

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
  - @cotal-ai/cli@0.7.0
  - @cotal-ai/manager@0.7.0
  - @cotal-ai/delivery@0.7.0
  - @cotal-ai/cmux@0.7.0
  - @cotal-ai/connector-claude-code@0.7.0
  - @cotal-ai/connector-hermes@0.7.0
  - @cotal-ai/connector-opencode@0.7.0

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
  - @cotal-ai/delivery@0.6.0
  - @cotal-ai/cli@0.6.0
  - @cotal-ai/manager@0.6.0
  - @cotal-ai/cmux@0.6.0
  - @cotal-ai/connector-claude-code@0.6.0
  - @cotal-ai/connector-hermes@0.6.0
  - @cotal-ai/connector-opencode@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [58f2d41]
  - @cotal-ai/core@0.5.0
  - @cotal-ai/cli@0.5.0
  - @cotal-ai/manager@0.5.0
  - @cotal-ai/cmux@0.5.0
  - @cotal-ai/connector-claude-code@0.5.0
  - @cotal-ai/connector-hermes@0.5.0
  - @cotal-ai/connector-opencode@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [878f406]
- Updated dependencies [878f406]
- Updated dependencies [878f406]
- Updated dependencies [878f406]
  - @cotal-ai/cli@0.4.0
  - @cotal-ai/core@0.4.0
  - @cotal-ai/manager@0.4.0
  - @cotal-ai/connector-opencode@0.4.0
  - @cotal-ai/connector-claude-code@0.4.0
  - @cotal-ai/connector-hermes@0.4.0
  - @cotal-ai/cmux@0.4.0

## 0.3.2

### Patch Changes

- Updated dependencies [34c2cb7]
  - @cotal-ai/manager@0.3.2
  - @cotal-ai/core@0.3.2
  - @cotal-ai/cli@0.3.2
  - @cotal-ai/cmux@0.3.2
  - @cotal-ai/connector-claude-code@0.3.2
  - @cotal-ai/connector-hermes@0.3.2
  - @cotal-ai/connector-opencode@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [c74007a]
  - @cotal-ai/connector-hermes@0.3.1
  - @cotal-ai/core@0.3.1
  - @cotal-ai/cli@0.3.1
  - @cotal-ai/manager@0.3.1
  - @cotal-ai/cmux@0.3.1
  - @cotal-ai/connector-claude-code@0.3.1
  - @cotal-ai/connector-opencode@0.3.1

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
  - @cotal-ai/cli@0.3.0
  - @cotal-ai/manager@0.3.0
  - @cotal-ai/core@0.3.0
  - @cotal-ai/cmux@0.3.0
  - @cotal-ai/connector-claude-code@0.3.0
  - @cotal-ai/connector-hermes@0.3.0
  - @cotal-ai/connector-opencode@0.3.0
