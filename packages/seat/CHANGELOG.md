# @cotal-ai/seat

## 0.256.0

### Patch Changes

- d23ab25: The restart recovery code distinguishes a launch reservation from a running agent that proved its conversation. A confirmed Stop must stay in effect after a restart. Automatic recovery remains off.
- c110988: On Linux, `journalctl --user --unit cotal-daemon.service` shows what the background service writes for as long as it runs. The service moves to its own copy of the program when it starts, and its lines stopped there. The journal gets the same text as the service's own log, with the time in front and sign-in tokens replaced.
- bfb3a68: `cotal manager seats` no longer says that a seat runs in another container when the seat's socket gave no clear answer. It says that the seat may run there, and keeps it as before.

## 0.255.1

### Patch Changes

- c23b18b: A Manager that restarts keeps control of a running agent when the file that notes how the agent's run ended is missing or damaged. In 0.254.0 and 0.255.0 such an agent was still listed, but its terminal did not open, a stop that keeps the conversation could not end it, and it ended by itself ten minutes later. A readable note that asks for a stop still ends the agent.

## 0.255.0

### Patch Changes

- 912e63b: Containers that share the seats folder no longer take each other's agents for ended. A Linux seat's record
  names its processes by number, and each container counts its own, so `cotal manager seats --drain` in one
  container removed the record of an agent that still ran in another one, and a Manager could retire such an
  agent when it started. Cotal now asks the seat's socket first, and keeps the seat while its custodian answers.

## 0.254.0

### Minor Changes

- d4fcc32: Manager revision 83 lets callers request the restart decision for agents they can see with `ps` and `inspect`. The reference Manager does not yet start agents automatically after a computer restart, so its replies omit `recovery`.

### Patch Changes

- 93ceb03: A custodian that stopped a seat retries the stop record at exit if the record was locked before the signal. It no longer classifies that stop as an unexpected exit.
- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- d5a1247: When a Manager drops an agent's record after a host restart, an authorized `cotal wake` caller can see why the agent could not be kept.
- 8ea2553: Separate seat diagnostics from child supervision and name the expected sign-in request fields. The host shutdown check still runs only on Linux.

## 0.253.0

No changes in this release.

## 0.252.0

### Patch Changes

- 83ca5d8: On Linux, an agent whose program goes on in another thread after its main thread has ended now counts as running. Until now Cotal took it for ended: its name became free, and a stop reported success while the program still worked.

## 0.251.0

No changes in this release.

## 0.250.2

No changes in this release.

## 0.250.1

### Patch Changes

- faa92c8: Add groundwork for access rules in the auth service. It is not switched on, and nothing changes for existing spaces. The checks on the local service's folder and socket moved to `@cotal-ai/seat` and are the same.

## 0.250.0

No changes in this release.

## 0.249.2

No changes in this release.

## 0.249.1

No changes in this release.

## 0.249.0

No changes in this release.

## 0.248.0

### Patch Changes

- 101b73a: On Linux, turning a space off and signing out now stop every agent that runs from that space, as Cotal says before you confirm. Before, an agent with a terminal, such as Codex, could go on running in the background after Cotal had left the space. When an agent can't be stopped, Cotal says so and lets you try again.

## 0.247.0

No changes in this release.

## 0.246.0

No changes in this release.

## 0.245.0

No changes in this release.

## 0.244.0

No changes in this release.

## 0.243.1

No changes in this release.

## 0.243.0

No changes in this release.

## 0.242.0

No changes in this release.

## 0.241.0

### Patch Changes

- 3b6f5d7: Turning a space off right after it began to start takes effect at once. Before, it could take more than a minute, or fail and start the space's agent host again later.

## 0.240.0

### Patch Changes

- 4978eb8: An agent start that fails after the runtime returned its process ends that process before the agent's credentials are retired, and the Manager's log names the reason and the lifecycle. The process could stay without an agent in the list. A hard stop of a seat with a custodian also ends the helpers in the program's process group and reports the end once they are gone, after three seconds at most. When the broker does not confirm the agent's slot on a static mesh, the start tries once more before it fails.
- d7fb508: An agent start on Linux is refused with a reason when `systemd-run` gives no readable answer about its options.
- 8761db6: Stopping an agent on Linux no longer fails now and then because one of its processes ended while Cotal was reading it.

## 0.239.1

### Patch Changes

- 7a3131e: Agents start again on Linux computers with systemd 258 or newer, such as Ubuntu 26.04. In 0.239.0 an agent there could stop during its start, and an argument with a dollar sign could reach it changed.

## 0.239.0

### Patch Changes

- 013ec99: A stopped agent can be started again in the same conversation without restarting the computer. Each run of an agent gets a systemd scope on Linux, a launchd job on macOS or a job object on Windows of its own. Before the agent starts again, the Manager ends what earlier runs left there and checks that nothing is left. If it cannot check, the agent stays stopped and the refusal says what is missing. Work handed to another service on the computer may still be running.
- 013ec99: A supported managed agent keeps its identity and conversation after an unexpected stop. An explicit restart reopens the saved conversation without replaying interrupted workflow turns.

## 0.238.0

No changes in this release.

## 0.237.0

No changes in this release.

## 0.236.1

No changes in this release.

## 0.236.0

No changes in this release.

## 0.235.0

No changes in this release.

## 0.234.0

No changes in this release.

## 0.233.0

No changes in this release.

## 0.232.1

No changes in this release.

## 0.232.0

No changes in this release.

## 0.231.0

No changes in this release.

## 0.230.0

No changes in this release.

## 0.229.1

### Patch Changes

- 6b2d7bc: An attach to a seat whose program has already exited now gets the saved output before the exit is reported, also on a busy computer. Two attaches that start at the same moment each get their own output, and an attach that is ended early gets nothing more.
- 66d4bb2: An attach to an agent's terminal no longer shows the oldest saved output again on top of the current screen. When an agent had printed a lot, that also cost live output and showed a false "bytes dropped" notice.

## 0.229.0

### Patch Changes

- e6a4673: On Linux with Node 22, an agent program that printed more than 4 KB and exited at once could lose the end of its output, which is usually the error message. The Linux seat custodian now keeps that output.

## 0.228.1

No changes in this release.

## 0.228.0

No changes in this release.

## 0.227.1

No changes in this release.

## 0.227.0

No changes in this release.

## 0.226.0

No changes in this release.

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

### Patch Changes

- fea3f61: Building Cotal from source on macOS or Windows now retries the Node download when nodejs.org doesn't answer. The native builds try up to three times, two seconds apart. An error answer or a wrong checksum still stops the build at once.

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

No changes in this release.

## 0.216.0

No changes in this release.

## 0.215.0

No changes in this release.

## 0.214.0

No changes in this release.

## 0.213.2

No changes in this release.

## 0.213.1

No changes in this release.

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

No changes in this release.

## 0.210.0

No changes in this release.

## 0.209.0

No changes in this release.

## 0.208.0

No changes in this release.

## 0.207.0

### Minor Changes

- 1f4d102: On Linux, agents that a background-service Manager hands over when it stops on its own now keep running until the next Manager of the same instance takes them back, instead of stopping ten minutes later. A Manager that crashes or is killed still leaves its agents to stop after ten minutes.
- 1f4d102: A Manager's normal stop now confirms, for each agent kept running under its custodian, whether the custodian holds it for the next Manager, and reports the counts when it exits.

### Patch Changes

- 1f4d102: On Linux, `cotal manager seats --stop-held <seat-id>` ends one agent that a background-service Manager handed to its custodian. A Manager that starts after an owner revoked or retired an agent's lifecycle ends that agent at start.
  
  `--stop-held` asks for confirmation, or takes `--yes`. It ends the agent's process only and leaves its credentials and authority for that Manager's next start to retire. Until then `cotal manager seats` lists the agent as ended, and its JSON rows carry `instanceId`, `lifecycleUid` and `releasedAt`. `cotal doctor auth` lists held and ended agents and says when it cannot read the custody store.
- 84257aa: A stopped background service reports how many agents a custodian holds for it, and Remove asks before it removes a service that holds any.
  
  The count comes from a bounded, read-only look at the custody store, and it reads unknown, never a lower number, when anything cannot be read or the count passes 120.

## 0.206.0

### Minor Changes

- f17d698: A Manager the machine daemon runs as its own service unit on Linux starts its terminal agents under custodians outside its own process. Each agent runs under a custodian in a systemd user scope of its own. An agent that cannot be held that way runs in the Manager's process as before, and `cotal manager seats` and `cotal doctor auth` now list every agent a Manager's next stop ends. `@cotal-ai/workspace/control` exports `seatsOutsideCustodyLines` and `readLocalManagerStatuses`, and `launchSeat` in `@cotal-ai/seat` takes a `wrapper` for the program that starts the custodian.

## 0.205.2

No changes in this release.

## 0.205.1

No changes in this release.

## 0.205.0

No changes in this release.

## 0.204.0

No changes in this release.

## 0.203.6

No changes in this release.

## 0.203.5

No changes in this release.

## 0.203.4

### Patch Changes

- 9e47591: A seat keeps its current controller when the previous controller's process status cannot be verified.

## 0.203.3

No changes in this release.

## 0.203.2

No changes in this release.

## 0.203.1

No changes in this release.

## 0.203.0

### Minor Changes

- 818f7d0: The Manager's connection to a custodial seat now claims the seat under protocol 2, so a Manager that lost a seat to its successor stops using it at once instead of writing to it. When the seat record names a space and Manager instance, `adoptSeat` says `hello` with them, claims the next generation before any other request, and sends `release` on a clean stop. A custodian that answers without a generation is protocol 1: nothing is claimed and `custody()` reports protocol 1. A refused claim or a `superseded` event fires `onSuperseded` once and refuses every later request, with no second claim. A custodian now closes a protocol 2 connection that has not claimed within five seconds of its `hello`. `CustodialPtyRuntime` takes an optional assignment and passes it to the launch.
- 818f7d0: A seat custodian now accepts one controller at a time, so a stopped Manager can no longer send input to an agent after another Manager has taken it over. A controller names the seat, its space and its Manager instance in `hello`, then claims the next generation with `claim`, and gives it up with `release`. A claim is refused while the current holder's process still runs. Once a claim is granted, every other connection is closed with a `superseded` event, and any request from a connection that does not hold the current generation is refused. `launchSeat` takes an optional `space` and `managerInstanceId` and writes them to the seat record. A Manager that speaks protocol 1 keeps working until the first claim. `PROTOCOL_VERSION` is now 2.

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

No changes in this release.

## 0.196.0

### Patch Changes

- 5b11c07: Linux background service updates keep local status watches and machine endpoint connections open. The service keeps those connections while systemd replaces its worker. An update from 0.192.0 or 0.193.1 keeps the machine registration and re-establishes the connections once.
- b16c75e: Windows npm updates can restore the previous version when connector reconciliation refuses. The updater avoids loading the installed seat DLL when no background service needs it. Connector retention still requires a private config folder, and the shared Windows path check rejects Network Service-owned drive roots for both retention and CLI extension staging.

## 0.195.0

No changes in this release.

## 0.194.0

No changes in this release.

## 0.193.1

No changes in this release.

## 0.193.0

No changes in this release.

## 0.192.0

### Patch Changes

- 1cc5c76: Keep seat locks, hosted Manager cleanup, and computer vitals working when an update removes the previous release files.

## 0.191.0

No changes in this release.

## 0.190.0

No changes in this release.

## 0.189.0

No changes in this release.

## 0.188.0

No changes in this release.

## 0.187.0

No changes in this release.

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

- 57b3b2d: When a Claude Code launch times out waiting for its startup prompt in a PTY, the error shows the last visible screen lines or says that no text was visible.

## 0.182.0

No changes in this release.

## 0.181.0

No changes in this release.

## 0.180.0

No changes in this release.

## 0.179.0

No changes in this release.

## 0.178.0

No changes in this release.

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

No changes in this release.

## 0.174.0

No changes in this release.

## 0.173.0

### Patch Changes

- f79e065: Jcode startup failures report the full path to the private log, so you can open it from any directory on the host that ran Jcode.

## 0.172.2

No changes in this release.

## 0.172.1

No changes in this release.

## 0.172.0

No changes in this release.

## 0.171.5

No changes in this release.

## 0.171.4

No changes in this release.

## 0.171.3

No changes in this release.

## 0.171.2

No changes in this release.

## 0.171.1

No changes in this release.

## 0.171.0

No changes in this release.

## 0.170.0

No changes in this release.

## 0.169.0

### Patch Changes

- 9ecacd7: Repair a recorded macOS background service when its application executable has been removed.
  
  The CLI verifies the original LaunchAgent and receipt before moving the service to the current installation. Interrupted source and receipt publication retain a bounded repair record, disabled services stay disabled, and updater output no longer claims that an untouched foreign service was stopped.

## 0.168.0

### Patch Changes

- 97a8f1a: Show the exit status, signal, stderr and any process error when a Windows native build cannot download the Node SDK.

## 0.167.0

No changes in this release.

## 0.166.3

No changes in this release.

## 0.166.2

No changes in this release.

## 0.166.1

### Patch Changes

- 5d4ffaf: Daemon uninstall waits through a macOS peer disconnect during shutdown.
  
  The bounded shutdown check reobserves a connection closed before its kernel identity could be read. It still requires the daemon process and endpoint to be gone before removing the recorded installation.

## 0.166.0

No changes in this release.

## 0.165.4

No changes in this release.

## 0.165.3

No changes in this release.

## 0.165.2

No changes in this release.

## 0.165.1

No changes in this release.

## 0.165.0

No changes in this release.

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

No changes in this release.

## 0.163.5

No changes in this release.

## 0.163.4

No changes in this release.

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

No changes in this release.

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

### Patch Changes

- e70e96d: Adopting a seat whose custodian recorded its child's exit, or whose custodian process is gone, now throws instead of returning a handle that reports the seat running for ever; a seat client rejects a request whose write fails instead of throwing out of the process.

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

### Patch Changes

- 053f5b3: The manager's in-process pty runtime now takes its terminal size, attach scrollback and stop grace window from `@cotal-ai/seat`, which exports `DEFAULT_COLS`, `DEFAULT_ROWS`, `SCROLLBACK_ROWS` and `GRACE_MS`. It used to keep its own copies, so a change to the seat's values left in-process seats on the old size and grace while custodian seats moved. The values themselves do not change.

## 0.139.0

No changes in this release.

## 0.138.2

No changes in this release.

## 0.138.1

No changes in this release.

## 0.138.0

No changes in this release.

## 0.137.0

### Minor Changes

- d02b40c: Add the desktop daemon app with a tray, device-approval onboarding, daemon-owned space discovery and connection controls. Package the stock CLI with the app, keep login credentials out of the renderer, and refuse npm self-update of a bundled runtime. Add native desktop service and local-control support while preserving Linux ownership and lifetime checks.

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

No changes in this release.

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

No changes in this release.

## 0.133.13

No changes in this release.

## 0.133.12

### Patch Changes

- 13499c0: Rewrite Security and Agent coordination as focused MDX explanations with complete supporting references. Preserve documentation URLs, Markdown downloads, and offline documentation tools, and update source links and documentation checks for the renamed pages.

## 0.133.11

No changes in this release.

## 0.133.10

No changes in this release.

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

No changes in this release.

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

### Patch Changes

- a8404e4: Share one validated `/proc/<pid>/stat` parser across seat record, reap, launcher, and custodian readers so a malformed stat line is rejected consistently instead of slicing from an unguarded offset.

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

### Minor Changes

- 6b262cf: Install the Linux machine daemon as a systemd user service, and let a restarted daemon come back by itself.
  
  `cotal daemon install` writes one systemd user unit, enables linger for the invoking user and starts it. The unit starts at login and restarts the daemon when it dies. `cotal daemon uninstall` stops it, disables autostart and removes the unit it recorded. Both take `--dry-run`, and a linger that cannot be enabled fails the install rather than leaving a service that stops at logout.
  
  Both daemon forms now hold one kernel `flock` lifetime lock, the default daemon's at `<COTAL_HOME>/daemon/daemon.lock`. The kernel releases it when the holder dies, so a start knows its predecessor is gone without judging a recorded pid. The lock record names the socket its holder published by device and inode, and a start removes that socket and no other: a socket the record does not name, or one that appears after a clean shutdown, is refused and left in place. A crashed daemon no longer needs an operator to remove its socket before it can start again.
  
  A service connection the space accepted is recorded per space, and a starting daemon connects every space it holds a record for, so the connections a daemon held before a crash come back with nothing to run. `service-disconnect` removes that record, so an explicit disconnect outlives a restart.
  
  `@cotal-ai/seat` exports `flockExclusiveNb`, an exclusive non-blocking `flock(2)` added to the Linux native helper it already ships. `@cotal-ai/cli` exports the owned systemd user-unit primitives the daemon's install reuses, so there is one mechanism for writing and registering this CLI's units.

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

No changes in this release.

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

- 7b0e5f2: Stop accepting startup confirmation input before a timeout stops the child, so shutdown output cannot receive an automatic Enter.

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

## 0.91.0

### Patch Changes

- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.

## 0.90.1

## 0.90.0

## 0.89.0

## 0.88.0

## 0.87.0

## 0.86.0

## 0.85.0

### Patch Changes

- 6e10d50: A detached Claude Code spawn no longer fails its startup confirmation when Claude skips the development-channels warning and opens its input screen. Claude 2.1.301 does that when channels are off for the session, for example under a Team or Enterprise organization that has not set `channelsEnabled: true` in managed settings. Such a seat now stays up, and gets mesh messages through its hooks only, so a message does not wake it while it is idle. When the warning appears it is still answered with one Enter, and an unknown startup dialog still gets no key and fails within 15 seconds. A launch recipe can now declare `LaunchSpec.confirmReady`, texts that show the harness reached its input screen. Seeing one on two screen reads in a row ends the startup watch with no key. The PTY, tmux, cmux, Orca and Herdr runtimes honour it; a custom runtime that ignores it keeps failing such a launch as before.
- ff09b5c: A detached Claude Code spawn into a folder Claude has not trusted no longer fails its startup confirmation when Claude draws the trust dialog as a numbered list with Yes first and selected. The managed launch now confirms that layout with Enter, and still answers the layout with No first by moving to Yes before confirming. It never confirms while No is selected. A startup choice can now be marked `optional`, so a choice that never appears does not block the next one. A custom runtime that answers `LaunchSpec.confirmBefore` with its own matcher must honour that flag; runtimes that use the core or seat startup sequence get it already.

## 0.84.0

## 0.83.0

## 0.82.2

## 0.82.1

## 0.82.0

## 0.81.1

## 0.81.0

## 0.80.0

### Minor Changes

- 5417401: Authorized managed Claude launches now accept the selected workspace through the native trust dialog. Startup choices are matched against the current screen and answered once before the existing development-channel confirmation. Foreground trust prompts are unchanged. No tool-permission bypass flag is added; accepting trust enables the checkout's own hooks and settings. Upgrade the connector, core and runtime together; older runtimes do not implement the new startup choices.

## 0.79.0

## 0.78.1

## 0.78.0

### Patch Changes

- fdb35c4: A pty seat whose declared startup confirmation never appears is now stopped the way a graceful stop ends it, so a child that ignores SIGTERM is killed 3 seconds later. The in-process pty runtime, which `createRuntime("pty")` uses for every launch, sent SIGTERM once and never escalated, so such a child kept running behind a failed gate and the launch resolved as uncertain instead of failing. Both pty runtimes now share one `StartupConfirmGate` from `@cotal-ai/seat`, which owns the prompt match, the 15-second window, the failure message and the exit diagnostic.

## 0.77.1

## 0.77.0

## 0.76.0

## 0.75.0

### Patch Changes

- 5f5196f: When a seat's declared startup confirmation never appears, the pty runtime now records its own reason, `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.`, as the exit's diagnostic. Before, it only painted that line into the seat's screen, so the reap line carried no diagnostic and the launch failure named whatever row the screen ended on, such as a dialog's footer. The launch failure now names the exit diagnostic beside the last output when the two differ, or says the runtime's exit detail was unreadable when its reader throws, and the reap lines label it `diagnostic` because it is no longer only a connector's line. A connector diagnostic over 240 characters is now cut on a code point, so it never carries half a surrogate pair into a launch terminal, and a lone surrogate in a runtime's exit diagnostic or reader error is replaced with U+FFFD, so the failed terminal still commits.

## 0.74.0

## 0.73.0

## 0.72.1

## 0.72.0

## 0.71.0

### Patch Changes

- 726a750: The tmux, cmux, Orca and Herdr runtimes now honour `LaunchSpec.confirm` as the PTY runtime does. Each reads its pane, presses Enter once when the declared prompt is on screen, and ends the seat with `Cotal startup confirmation failed: prompt "<prompt>" did not appear within 15000ms.` in the manager's log when it never appears. They used to press Enter five times on a one-second timer whatever the screen showed, so a dialog shown before the declared prompt was answered with its default. Core exports the shared `confirmWatch` they use.

  Each backend call the watch makes times out after one second: the screen read, the terminal lookup, the Enter, and the close that ends a failed seat. A call that times out is killed with SIGKILL, because Node waits for a timed-out child to exit and a CLI that handles SIGTERM would keep the manager blocked past the timeout. The status probes and other CLI calls that share those helpers are killed the same way when they time out. No read starts once the 15 seconds are up, so a backend CLI that hangs fails the seat instead of stalling the manager. The tmux watch ends a failed seat by closing the seat's pane in whichever window holds it now, so a pane swapped into the seat's first window survives. It reads, presses Enter and closes only on the tmux server that opened the seat's window, so after a tmux restart it never types into or closes a new pane that reuses the seat's pane id.

  A `confirm` prompt that is empty once ANSI codes and whitespace are removed, `""` included, is now refused before anything starts, and its launch files are removed. The PTY runtime used to start the child first and then throw, which left the child running with no handle to stop it and its launch files on disk, and every runtime treated `""` as no prompt.

## 0.70.2

## 0.70.1

## 0.70.0

### Patch Changes

- d949bc8: The seat reaper now refuses a custody record when this host's boot identity cannot be read, instead of comparing start tokens as if the record came from this boot. A start token is unique only within one boot, so with no boot to compare against, `cotal seats` reported a record stamped by another boot as `live-child`, and `cotal seats --drain` or a manager reap could signal an unrelated process that held the recorded pid and start tick. Such a record is now `refused` with "this host publishes no boot identity", nothing is signalled, and the record stays on disk.

## 0.69.0

## 0.68.0

### Patch Changes

- 2638235: A static retirement interrupted after its lifecycle audit was written now completes when a later manager process retries it. The retry compared the stored audit against its own manager process uid and broker eviction counts, so every process after the first, and any retry that found the connections already kicked, failed with `records different evidence` and left the slot `terminalizing`. The comparison now keys on the stable retirement identity: the principal, alias, lifecycle uid, manager instance and retirement op. The pty reaper also treats a custody record from an earlier boot as a seat that is gone. It used to refuse such a record, which held the name after a reboot on every attempt; it now removes the record without signalling anything, since no process outlives a reboot, and `cotal seats` reports it as `childless`.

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

- 5f13124: Private launch files now have an owner. The Claude persona file, the Claude shared-server MCP config file and the pi persona file are listed on the new `LaunchSpec.artifacts`, and the launcher removes them once it has proved the agent process gone. On the default pty runtime the manager removes them when it sees the agent exit; on tmux, cmux, orca and herdr the manager removes them by polling the seat's status and waiting for the runtime's exit proof; the foreground `cotal spawn` removes them when its child exits. Every one of those launches also starts its child through the new core `reclaimWithChild`: a watcher started beside the child removes the files once the child's process is gone, and tries a failed removal again every five seconds until it succeeds, so a killed manager or foreground `cotal spawn` no longer strands them (POSIX; Windows has no shell for the watcher). Each directory name carries a random per-launch identity, so a stale path can never name a later launch's directory. The tmux, cmux, orca and herdr runtimes now throw the new core `SpawnRefused` for an unsafe name, an unreachable backend, (herdr) a missing working directory or an unknown layout, (orca) a working directory that is missing or outside any Orca worktree, and a launcher script they cannot write or (tmux, herdr) a session or server that will not start, all before the agent's command is handed to the backend, and the manager removes the files at once. A removal that fails, after an exit or after a refusal, is tried again until it succeeds. A batch resume removes the files of specs it built and never launched. Both connectors now refuse a bad model, prompt or launch option before writing anything. Any other spawn that throws is not proof that nothing started, so its files stay for the child's watcher, or for the OS temp reaper when no child started, as do a killed launcher's on Windows. A seat started under a custodian with `launchSeat` from `@cotal-ai/seat`, which the manager no longer does for a new launch, hands them to that custodian: a launch it refuses before any process started removes them at once, the custodian removes them when it sees the agent exit, a removal that fails stays on the custody record, and a reap that proves the seat gone removes what the record still lists from the temp dir the launch wrote to, so a successor with a different `TMPDIR` still removes them. Losing a custodian's connection no longer counts as the agent's exit. The docs now say that owner-private means any process running as the same user can read the file while it exists.
- 61d6365: Stop starting a detached seat custodian for every default `pty` spawn on Linux. The built-in `pty` runtime now spawns in-process on every platform, the same as macOS and Windows, and reports `legacy` custody. On Linux it still adopts and reaps seats that an earlier manager left under a custodian, so existing seats drain under the new manager. Because the pty runtime can no longer spare its seats, a bare `cotal down` on Linux now asks for `cotal down --with-agents` while pty agents are running, as it already did on other platforms. The in-process pty runtime gives no hot-update guarantee. `cotal seats` lists the custody records an earlier Linux manager left, and `cotal seats --drain` retires each seat whose agent has exited. A seat whose agent still runs is never signalled, and a record that cannot be proved safe is refused and kept. A record with no start or boot identity, or one from an earlier boot, is refused by the read-only listing too, rather than reported as running or exited. The seat package exports the same inventory as `drainSeats`.
- 8d8d69a: A pty seat whose process exits on its own is logged as `seat reaped: ... exit code <n>[, signal <s>]` followed by the last line the child printed that starts with a connector's `[cotal-<name>]` or `[cotal-<name>/<part>]` prefix, cut to 240 characters, such as `[cotal-jcode] AG-UI emitter stopped: ...` or `[cotal-hermes/bridge] ...`. This holds for a seat the manager spawned in-process and for one a seat custodian holds. The custodian now sends the child's exit code, signal and that diagnostic with its exit event, and the seat handle reports them through `exitInfo()`, so a custodial seat no longer reads `exit detail unavailable from runtime "pty"`. `@cotal-ai/seat` exports the shared `ConnectorDiagnosticReader`. The custodian writes the same record beside the custody record, so a reap of the seat by reference reports how the child ended. When that record cannot be written, the custodian logs why, and the reap of a child that ended on its own says the record is missing or unreadable.
- 62b004b: Record the two accepted residuals of the seat reap in the security model. The reap kills the seat child's process group by membership with no per-member start identity check, and it trusts the pids and start tokens its custody record names, so a same-uid process that rewrites `record.json` chooses what the next reap signals. The `reapSeat` doc comment and the design note on signer isolation no longer claim that the reap signals only identity-matched pids.

## 0.58.0

### Patch Changes

- 5831ef8: Pty seats are marked more killable than the broker (`oom_score_adj` 500 on the seat's PTY child), with a logged reason when the kernel refuses and an explicit unavailable line off Linux.
- 66ef843: Export the existing Linux socket peer-credentials reader and its type from the seat package root so embedders can apply their own UID policy without importing private native-helper paths. Verify the public API with real separate-process Unix sockets and explicit unsupported-platform refusal.
- a726a3d: Register the hosted service and renewal checks with stable CI suite fragments, mark the restart fixture's broker for owned teardown, and verify unsupported seat reaping on other platforms without claiming Linux process-group coverage. Let the continuity fixture observe an already-started transport reconnect before preparing its recovery command.
- fd0cf70: Retain custody records on disk across seat exit until verified reaping confirms kernel process identities and purges the directory, enabling manager process restart reconciliation. Refuse reaping when a dead leader leaves a nonempty group whose generation cannot be proved, retaining the custody record without signalling that group.

## 0.57.0

## 0.56.1

## 0.56.0

## 0.55.0

## 0.54.0

### Minor Changes

- 34beea1: Route user-auth manager calls through a short-lived, instance-bound control credential. Discovery and invocation address the same authorized manager while the agent's standing connection, credentials and conversation remain unchanged. Managed launches retain their manager selection across launch and resume. Static and open mesh routing is unchanged. Confirm the standing goal-progress subscription at the broker before submitting on the separate control connection, so fast terminal events cannot outrun the subscription. Recover accepted goal results through the manager's caller-scoped `goal-result` command after connection replacement, without repeating the mutation or granting clients raw JetStream reads. Followed calls now require a compatible manager before submission; update the issuer, participant manager and client together. Stopping a caller cancels its observation without cancelling the accepted goal. Retain Linux custody records across clean child exit so retirement can prove process identity and finish cleanup even after the custodian removes its file; socket loss alone never frees the alias.

## 0.53.0

## 0.52.1

## 0.52.0

## 0.51.0

## 0.50.1

## 0.50.0

### Minor Changes

- e72dd07: Bound the life of an unattended seat custodian, and make a census of them cheap.

  A custodian whose manager crashed or whose suite returned without reaping it waited forever for a
  controller that no longer existed, holding roughly 65 MB each. A full smoke shard left about
  eighteen behind per run, and they accumulated across runs until the host was under memory pressure.
  They were also hard to find: the only thing tying one to its worktree was its cwd, so a census had
  to walk `/proc/*/cwd`, which needs the owner's uid for every pid it inspects.

  A custodian with no authenticated controller now stops its child and exits after `UNATTENDED_MS`
  (ten minutes; `COTAL_SEAT_UNATTENDED_MS` overrides it at launch, and a malformed or non-positive
  value throws rather than restoring the default). The window restarts at each disconnect, so a
  manager that detaches and re-adopts keeps its seats.

  Every custodian now carries `--cotal-run <marker>` on its argv and `COTAL_RUN` in its environment,
  and `censusCustodians(run?)` reads that marker back out of `/proc/<pid>/cmdline`. The smoke shard
  runner names each run and kills the custodians carrying that marker after every suite, failing the
  shard for a suite that passed but leaked one, and leaving other runs' custodians alone.

  The transport also refuses a socket path the kernel would truncate. `sun_path` holds 108 bytes
  including its NUL; past that libuv copies into the fixed buffer, truncates, and `listen` succeeds on
  the shortened name, so the custodian cleaned up a socket it never created and died without writing
  its log. `launchSeat` now refuses an oversized path by name, the custodian verifies the path it
  bound and logs any startup failure instead of dying uncaught, and `@cotal-ai/smoke-kit` gains
  `makeSeatRoot` so a suite's custody root stays short whatever `TMPDIR` says.

  `runMarker` recovers `COTAL_RUN` from the nearest ancestor that still carries it, so a suite that
  scrubs `COTAL_` from a child environment does not make its custodians unattributable.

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
- cf6ced5: Make `cotal input` wait for the target runtime to acknowledge the PTY write before printing its byte receipt. Custodial and in-process PTY writes now return the accepted UTF-8 byte count or reject, and the manager refuses missing, partial, or failed acknowledgements with an error that names the seat. A dropped write therefore exits non-zero without a `sent` receipt instead of claiming delivery from the intended buffer.
- dd6fea0: The seat record pins the custodian's and the child's process start identity, and a new `reapSeat` signals only a process whose identity matches. It also pins the boot those pids belong to: a start token counts ticks since boot, so a record that outlived a reboot names pids that now belong to other processes, and such a record is refused rather than signalled. The manager records each seat's custody reference on its static slot and, when a successor terminalizes a crashed manager's lifecycle, reaps the orphaned seat process through the runtime's custody `reap` before retiring the lifecycle. A runtime without it refuses by name and the lifecycle stays held. The custody reference is reserved before the seat is launched and rides the slot's first durable row, so a manager that dies between the launch and the slot activation still leaves a seat its successor can address; `Runtime.spawn` takes that reserved reference and must honour it. The same reference rides the rollback object a failed spawn hands its `finally`, so a manager that launched a seat and then threw reaps it in-process instead of retiring the lifecycle and freeing the alias over a running seat. Every seat id is checked against the shape `seatId` mints before it is joined to the custody root, so a forged reference is refused rather than resolved to a path outside it.

  `reserve` and `reap` are NOT on the core `Runtime` contract. They live on a manager-local `CustodialRuntime` that the built-in pty runtime implements, because a backend that delegates to an external surface (`tmux`, `cmux`, `orca`, `herdr`) owns no process to signal and no custody record to pre-mint against, so the methods would have no meaning for it rather than merely no implementation. `adopt` stays on the generic contract.

  The two crash scenarios and the in-process rollback are three suites, `smoke:orphan-seat-reap`, `smoke:orphan-seat-spawn-window` and `smoke:orphan-seat-rollback`, because one command carrying them crossed the mutation-proof command timeout.

### Patch Changes

- 9a334ae: Honor connector-declared startup confirmation prompts in PTY seats by matching normalized terminal output, pressing Enter only when the prompt appears, and failing with a named bounded error when it does not.
- 5b2281c: Compile the seat JavaScript and type entrypoints during pack and publish after validating both native helpers. A new installed-distribution smoke packs the full CLI closure from an assembled seat tree and proves a fresh npm install imports seat, imports the manager, and prints the packaged CLI help banner.
- 3ad688e: Close the custodian Unix server, socket, durable record, and process after the PTY child exits and the last client disconnects.

## 0.48.2

## 0.48.1

## 0.48.0

## 0.47.1

### Patch Changes

- d633e2d: Republish `@cotal-ai/seat` with its compiled `dist/`.

  The 0.47.0 tarball was produced by the emergency bootstrap path before the workspace build had
  run, so it shipped `package.json`, the README, the licence and the two native helpers, and no
  `dist/`. Its export map targets `./dist/index.js`, so `@cotal-ai/manager` fails at load and the
  `cotal` binary does not start. npm does not allow replacing a published version, so the working
  distribution ships as a new one.

  This carries no source change. `ci:publish` builds the workspace before packing, so the
  republished tarball contains the declared entrypoints.

## 0.47.0

### Minor Changes

- e6d3c96: Split Linux PTY ownership out of the manager worker: a one-shot launcher starts one detached custodian process per seat, and `Runtime.adopt` returns a live proxy over a permissioned Unix socket. Off Linux, pty spawn stays in-process and `adopt` throws a named custody-transport error.
- 30cf300: Ship linux-x64 and linux-arm64 SO_PEERCRED helpers from native builder jobs, assembled before pack and publish. `waitForExit` drops the controller socket so a manager worker can exit after the child is gone.
- f43d842: Ship the Linux SO_PEERCRED helper as a prebuilt binary instead of compiling it on every customer install. Source builds compile against the Node headers next to the running binary, not a hardcoded `/usr/include/node`, and there is no `binding.gyp` for install to infer `node-gyp rebuild` from. Bound length-prefixed frames by claimed size at the header and by residual after draining complete frames, with an 8 MiB body cap so a 1000-row coloured snapshot still encodes.

### Patch Changes

- 4ea4257: Gate `@cotal-ai/seat` pack with `prepack` (not `prepare`) so a host-only tree cannot pack, and assert the native linux-x64/arm64 builder wiring in CI and Changesets from the workflow files.
- cf294e7: Settle pending wait-exit after a real child exit, drop the redundant handle catch, keep launch-failed when backlog throws on a closed attach stream, bound manager control-rail disconnects after a broker exit, refresh the bundled custody docs, and grade ci-ok as the sole always-running aggregate plus both pack polarities.
