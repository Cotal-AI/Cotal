# Smoke kit

Private helpers for the repository's smoke suites. Shipped code must not import this package.

`withDeadline(promise, ms, label)` logs a timeout and returns `undefined`; it never counts an
assertion. Rejections propagate. Check the result at the call site, including waits used only to
drain work. For a void promise, pass `promise.then(() => true)` and check for `true`, so successful
completion cannot be mistaken for a timeout. Include any added assertions in the suite's expected
cell count. The helper does not cancel the underlying work.

Use `freePort()` when a suite or its child needs a loopback port. Ports come from 20000-26383,
below the kernel's ephemeral range, so no bind of port 0 and no outgoing connection on the host can
be given one. A lock listener held until the process exits keeps every other caller of the kit, in
this process or another, from getting the same port, so an address a suite keeps as dead stays
dead. A call that throws closes its lock and leaves nothing listening. On Linux the kit reads the
ephemeral range and throws when it overlaps 20000-32767. macOS and Windows default to 49152-65535.

The probe listener is closed before the number is returned, so a process that binds the number
itself, without asking the kit, can still take the port first. Start the listener with
`onFreePort(start)` so that loss starts it again on a new port, up to five times. `start` rejects
with `EADDRINUSE`: `listenOn` does for a listener in the suite's own process, and a child that
reports the collision in its output is rejected with a `PortInUseError`. Ask for every port this
way; a number derived from another port was never checked by the OS.

Use `SMOKE_BROKER_TOKEN` as the prefix for a broker's temporary directory and register the child
with `teardownOnSignal`. The token records its owning process. Normal-path cleanup still belongs
to the suite. Use `await killAndAwaitExit(child)` before removing the broker store, then release
its ownership registration. A fixed delay after SIGTERM does not establish that the broker exited.
`pnpm smoke:broker-stop-order` observes this order through the real manager smoke helper on Linux,
including a native broker briefly paused before shutdown.

`pnpm smoke:broker-migration` checks broker adoption in test-shaped paths and in direct Node/tsx
entrypoints declared by root `smoke` and `smoke:*` scripts. A declared smoke stays in scope even
when its filename is unconventional. A source path passed as an argument is not an entrypoint.

Suites spawn the bare `nats-server` name, so the server under test is whichever one the spawn's
PATH reaches first. `teardownOnSignal` names it: it reads each running child's binary from
`/proc/<pid>/exe`, runs that link with `--version`, and for a nats-server prints
`smoke broker: nats-server <version> at <path>` to stderr. Every broker gets its own line, so a
server started under another name, or from a binary replaced since the last broker, is still
recorded. A binary unlinked or replaced while its broker runs still answers through the link, and
its path prints with the kernel's ` (deleted)` suffix. A child whose binary cannot be run or does
not answer `--version` within ten seconds, or that was started under a name beginning with
`nats-server` and whose binary reports no nats-server version, makes `teardownOnSignal` throw, so
a run cannot pass without saying which server it ran on. The probe runs in its own process group,
which is killed when the probe returns, so a process it forks dies with it unless it leaves the
group. A wrapper script named `nats-server` that has not yet started the server is still its
interpreter, so it throws too. Off Linux there is no `/proc/<pid>/exe`, and each child started
under a `nats-server` name prints
`smoke broker: nats-server binary not recorded: <platform> has no /proc/<pid>/exe` instead.

`recordSmokeSandbox` creates the root's `.cotal`, Cotal home and XDG config folders with mode 0700,
including under umask 002. Existing folders keep their permissions; suites that create them first
must make them private themselves. The helper also owns every process that works inside the recorded root. The first
record starts a small `sh` watchdog that outlives the suite. When the suite's process ends, however
it ends, SIGKILL included, the watchdog kills whatever still works in a recorded root, including the
broker, manager and delivery daemon that `cotal up --detach` starts detached. A stack the suite
already stopped leaves nothing to kill. A hook inside the suite cannot do this: tsx turns a signal
the suite does not acknowledge within a few tens of milliseconds into SIGKILL, and a suite waiting
in `spawnSync` cannot acknowledge one. The watchdog finds processes through Linux procfs, so
nothing is watched on other platforms. It first waits up to ten seconds for the suite itself to end,
which may still be shutting down inside its own root. It reads one root per line, so on Linux a root
whose path contains a newline is refused.

`assertSmokeSandboxDown` checks a `cotal down` call before the suite spawns it. It parses the call
with every flag the CLI's `down` declares, such as `--yes`, `--json`, `--plain` and `-s`, after
dropping the kernel's `--no-color` and `--no-input` as the CLI does. It then requires the spawn's
working directory, `COTAL_HOME` and `XDG_CONFIG_HOME` to be the recorded sandbox. A flag `down` does
not declare refuses the call.

`assertSmokeSandboxLinkedDown` checks a `cotal down` run in a folder whose `.cotal` is a link, which
the CLI refuses before any effect. The folder must sit below the recorded root, whose `.cotal` is still
the recorded one, and the link must lead nowhere or below that root. `COTAL_HOME` and
`XDG_CONFIG_HOME` must be the recorded ones.

The CI shard runner also assigns each suite a `SMOKE_BROKER_SCOPE`. This non-secret test marker
is separate from `COTAL_*` connection settings, so their normal scrub leaves it intact. The token
carries a compact digest of the scope; Linux descendants can also recover it from ancestor
environments if their own environment was cleared. The post-suite reaper checks only that scope and still refuses to kill a broker whose
owner is alive. A foreign owner exiting during a suite does not make its broker that suite's leak.
Standalone suites without a scope retain the unscoped token. The pre-run sweep remains global.

This does not enable concurrent scheduling or change seat custodian markers. Ancestor recovery
uses Linux procfs. On other platforms, the broker-owning process must inherit the scope in its
environment. The reaper reports when its platform cannot enumerate brokers.

The serial shard runner sets the scope before launching each suite. Existing environment
inheritance stays unchanged, including caller-supplied test pins, budgets and private paths.
Each suite remains responsible for isolating the environments of its own children.

Use `backdateMessages(streamMsgsDir(storeDir, stream), stream, ages)` to give a suite messages older
than the broker it runs on. The broker dates a message by its own clock, so this rewrites the
timestamps in a stopped broker's file store and writes each changed record's checksum again
(HighwayHash-64, checked against minio's vectors in the package test). Start the broker afterwards
and read the messages back: a record with a wrong checksum is dropped with every record after it.
It does not handle an encrypted or compressed store.

Call `privateUserHome()` in a suite that signs in. `COTAL_HOME` moves the Cotal home but not the OS
user's own Cotal folder, which follows `HOME`, `USERPROFILE` and `LOCALAPPDATA`. The helper points
all three at a temp folder for this process, or for an environment object you pass, and removes the
folder at `restore()` or exit. A child that inherits the private home keeps it.

`pnpm smoke:user-home-census` requires that import in every smoke or test file that names a session
writer or runs `login --idp`. A file that overrides `HOME` itself passes, and so does a helper
marked `USER_HOME_CALLER_SELECTED: <reason>` because its caller selects the home. The shard runner
fails a suite that changes `telemetry.json` or `conversation-device` in the real folder, which it
finds from `os.userInfo().homedir`. The census is the early warning and the runner's check is the
acceptance.
