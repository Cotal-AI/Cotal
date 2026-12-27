# Setup internals (maintainer notes)

> **Project** (non-normative maintainer notes) · **For:** maintainers changing how setup works

How `cotal setup` works, and the cross-repo couplings it depends on. If you change one of
the things in the **Invariants** table, update the listed siblings in the same change, or
setup silently breaks for npx users.

## Setup prepares a space before any start

By default, `cotal setup` saves configuration and starts nothing. It checks prerequisites, sets up
the chosen application and runtimes, and seeds persona files.

The command lives in
[`implementations/cli/src/commands/setup.ts`](../implementations/cli/src/commands/setup.ts).
Startup is a separate step. A terminal prompt offers it, and `--start` requests it. A script that
passes `--start` must also pass `--detach`. The dashboard remains a separately configured `web`
service preset.

Setup announces recorded writes with a `→ wrote …` line from `provenance.wrote`. The line goes
to stderr, or to stdout with the error when a stderr write fails. Each announcement is one line. A
control character or Unicode line separator in a path, such as a newline in `HOME`, prints as a
`\uXXXX` escape.

### Every run takes the same inputs

Every run takes the same inputs: destination, application, runtimes, project, and space.

With a terminal, `askInputs` asks for each input that no flag gave, and shows the answers before it
writes anything. **Change an answer** asks every question again with the answers so far, and
**Cancel** saves nothing.

Without a terminal, or with `--yes`, `--no-input`, or `--json`, `scriptedInputs` takes the inputs
from the flags and refuses a missing one. That refusal (`MissingFlags`) names the options to add to the original command, using the value placeholders from `setupFlags`.

On a terminal the destination question also offers Cloud. `askCloud` lists the registered spaces
whose catalog came from the Cotal Cloud sign-in. With none it runs the registered `login` command
with `--cloud` and reads the list again. It asks which space when there are several, and it asks for
the project folder when the space is not bound to one. The answer is saved as a self-hosted
destination, so the rest of setup is the same as for any registered space.

Setup refuses the flag value `--destination cloud` before anything else, because a script cannot
approve a sign-in. The refusal directs the operator to sign in if the space is not registered, then change the destination to `self-hosted` in the original command. The other setup options still apply.

`runtimeChoices` lists `pty`, every official runtime with its host tools from
`OFFICIAL_RUNTIME_TOOLS`, and each installed third-party runtime. A script's runtimes are its
`--runtime` names. `runtimeFlags` checks them before any write. It refuses an unknown name and an
official runtime whose tool is not on PATH.

### Setup checks everything before it writes

`validateSetupArguments` runs before connector seeding and before any preparation write. It rejects
conflicting startup flags, a scripted startup that does not detach, and any explicit harness name
absent from both the official connector list and the available connector metadata.

`planSetup` checks the preparation before it writes: the space name, the application against the
setup connector surface, and the space at its destination.

A local space goes through `checkLocalSpace` in
[`space-registration.ts`](../implementations/cli/src/commands/space-registration.ts), which makes the
checks `space create` makes. Setup passes it `again`, so it reports a space already prepared or
started at that root instead of refusing it. A local space also needs a `nats-server` that setup can
locate.

A self-hosted space goes through `checkSelfHostedSpace`, which accepts one of these:

- A hand-added registration whose root is the project.
- A signed-in catalog registration that is already bound there, or that can bind there without
  moving its catalog credential custody.
- A connection file that `addFromBundle` will register.

Connections created before the binding can still renew through the catalog credential context.

### `prepare` writes in a fixed order

`prepare` then writes, in this order:

1. The prepared space, the space registration, or the signed-in catalog project binding.
2. The `default` persona in `<project>/.cotal/agents`, plus the demo personas with `--demo`.
3. The space's `harness` preference, and your own when you have none.
4. The application's `connector` and `mcpServers` actions.
5. Every present connector's `skills` action.
6. `~/.agents/skills`, when it is not current.
7. The chosen runtimes.
8. The onboarded stamp.

The default persona comes from `seedDefaultPersona` in
[`lib/default-persona.ts`](../implementations/cli/src/lib/default-persona.ts). `space create` and a
local `up` call it too.

`setUpRuntimes` adds each chosen official runtime that is not installed. It installs the runtime
through `addExtension` at the CLI's version, the spec that `cotal update` replays. It then asks every
chosen provider's `available()`. A missing tool, a failed install, or a provider that does not
answer makes the result `partial`. `setUpRuntimes` never removes a runtime.

An application whose `requires` is not on PATH runs none of its actions. The result is then
`partial`, with the rest saved.

`prepare` records setup writes in the result's `written` list. A connector's install action can
report writes to the same list through `ConnectorSetupInput.wrote`. The result is a `no-op` only
when the list is empty, no connector action ran, and no startup was requested.

The rich presentation narrates actions through `runSteps`. `--json` and `--plain` run them quietly
and keep stdout for the result. The old `--auth` and `--open` flags are gone, and
`cotal up [--open]` sets the mesh mode.

### The default persona starts with no subscriptions

The seeded `default` persona has an empty active `subscribe` set and wildcard `allowSubscribe` and
`allowPublish` ACLs. A fresh agent receives no channel traffic until it joins a channel. It can join,
create, read, and post to channels on demand. The guided demo personas keep their existing `welcome`
read and post scope.

Repeat setup replaces the prior default template only when its bytes still match the shipped legacy
body with `allowPublish: []`. Any user edit makes the file ineligible, and setup leaves it
byte-identical.

With `--demo`, setup also writes two experts, david (the engineer) and sven (the guide), and the
operator's own driving session, `me`. `me` is the persona that `cotal spawn me` drives.

### Connectors own their setup actions

The application question offers the setup connector surface (`setupConnectorSurface`). The surface
is every connector name that the live registry or the installed extension manifest advertises.
`setupConnectorSurface` materializes each one through the same loader the rest of the CLI uses.
`setup.ts` names no connector.

If no connector is installed, setup names `cotal ext add <package>` for the requested official
harness. Without a selected harness, it names `cotal ext seed --reset` and explains that this
restores all built-in extensions, including deliberate removals. Ordinary seeding preserves removals.
A source checkout still needs an installed CLI or an explicit sandboxed seed opt-in.

`setupConnectorCandidates` turns the surface into choices. It reads each hint from the connector's
own declarations:

- `requires` names the executables a candidate still needs on PATH.
- `setup` says whether the connector owns setup actions at all.
- `pluginRoot` says whether those actions install plugin assets.

The chosen candidate runs its connector-owned `connector` action as a narrated step that
`actionStep` builds. `actionStep` takes the action with the input its type declares, so the compiler
checks each pairing. The compiler checks the provider side too. Each action's `run`, `assist.run`,
and `status` are function-typed properties, which TypeScript checks strictly. A provider whose
callback narrows the input the CLI hands it does not compile.

A candidate that declares no provider counts as ready. OpenCode declares none. It wires itself in at
spawn, where `buildLaunch` injects its plugin, and it never writes the user's config.

The chosen candidate's `mcpServers` action runs next, the same way. The Claude provider reads the
user-scope servers from Claude Code's config and records them through the `seed` input the CLI hands
it. That input is workspace's `seedConnectorServers`. It writes the operator-level cotal config under
a lock, and only when that config declares no list for the connector. With the lock, two setups that
run at once record one list.

The `skills` action runs for every present connector that declares one, selected or not, because
Cotal's authored skills are independent of mesh membership. An upgrade also supplies the current
authored skills to each connector's `refresh` action. That action updates an existing skills
installation and does not add one that was removed.

### `runSteps` runs each action as a step

Steps run in-process through `runSteps` ([`lib/steps.ts`](../implementations/cli/src/lib/steps.ts)).
A step can be `optional`, which asks Y/n first. It can carry a `confirm` consent prompt. It can be
`live`, which means it draws its own pane through
[`lib/live-window.ts`](../implementations/cli/src/lib/live-window.ts).

When a step fails, an interactive run offers a debug handoff
([`lib/assist.ts`](../implementations/cli/src/lib/assist.ts)). It offers one for each connector whose
setup provider declares an `assist` and whose executables are on PATH. The provider owns the harness
binary and its flags, and the CLI only builds the prompt. When no connector can host a handoff, the
menu says so in one line.

A provider may also declare `status`, which returns read-only rows about what it installed.
`cotal status` prints those rows. The CLI passes the provider its own version and the
`cotal setup --skills` remedy, plus the selected signed-in space when there is one. The extensions
manifest caches each connector's setup ref, so `cotal status` imports only the connectors that
declare a provider. The seed reconcile refreshes a seeded entry whose cache predates that ref.

### `--start` reuses `cotal up`

`cotal up` owns native local stack startup. Setup's opt-in start runs that same entry in a child
process, through the hidden `__setup-start` command. The child checks the prepared root, the space,
and the current CLI version before it has any effect. It passes the root to native `up --root`. It
does not rely on an ambient workspace-root environment variable or on a search up the parent
folders.

The child runs without prompts, and setup does not treat its output as evidence. Setup never reads a
nonzero or unconfirmed return as a start with no effect, so the outcome stays uncertain. A timeout
or an interruption sends no process signal. A successful return supplies only two facts:
the command completed, and the root's recorded manager selector.

Setup then calls `launchManagedPersona`. The agent counts as ready only on that call's original
native join receipt. The shared observer (`ManagedLaunchObserver`) lets setup keep one finite JSON
receipt in its own result, without embedding a second spawn envelope.

A self-hosted setup starts no local replacement stack. Setup validates an explicit `--on` before
preparation and refuses it for local startup. The `--on` value reaches the selected manager's
credential issuance and native launch. Preparation failures and startup failures remain separate.
The `__setup-start` composition does not complete the new whole-stack controller or the privileged
schema writer.

### `--yes` asks nothing

`--yes` asks nothing, even on a TTY, so every input must be a flag. Optional and `confirm` steps
run, the global install takes its default, and a failed action makes the result `partial`. Without
`--start`, it launches nothing, and the control plane comes up with `cotal up --detach`. The
scripted form is the contract that agents and CI rely on, so a change must keep it working.

### `--skills` writes skills only

`--skills` asks each installed connector with a declared skills setup hook to reconcile its own
harness, then reconciles `~/.agents/skills`. The base CLI passes only the vendor-neutral skills
directory, the version, and the state directory. Connector packages own their native assets and
commands.

`--skills` does not seed personas, install the mesh connector, offer a global install, or write the
onboarded stamp. Setup refuses `--skills` combined with another setup input, `--full`, or `--demo`.

## Invariants

Each row names a thing, every place that must stay in sync on it, and why.

| Thing | Must stay in sync across | Why |
|---|---|---|
| Marketplace name `cotal-mesh` | `MARKETPLACE` in the claude connector's [`src/setup.ts`](../extensions/connector-claude-code/src/setup.ts) (the materialized `marketplace.json`), and the repo's [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | Setup installs and verifies the plugin as `cotal@cotal-mesh`. The wake channel does not use this name. Its `CHANNEL_REF` in [`extension.ts`](../extensions/connector-claude-code/src/extension.ts) is `server:cotal`. |
| Plugin assets | The copy list `COTAL_ASSETS` in the claude connector's own [`src/setup.ts`](../extensions/connector-claude-code/src/setup.ts), its `package.json` `files` field, and the release tree's list in [`scripts/materialize-claude-plugin.mjs`](../scripts/materialize-claude-plugin.mjs) | The connector materializes its own plugin and writes `dist/cli.json`. On Windows it copies the process identity binding for the running Node architecture. The Git marketplace includes both Windows bindings and refuses assembly if either is missing or fails verification. The release script also checks files referenced by `.mcp.json` and the hooks. |
| `cotal` plugin copy | `materializeCotal` and `refresh` in the claude connector's `src/setup.ts`. `pluginVersion` stamps the release, then `+`, then a digest of every file setup copies, `cli.json` included. | A repeat `cotal setup` and `cotal update` replace the materialized payload. They update existing registrations with Claude's own plugin command. Refresh keeps disabled settings and verifies the recorded version and the resolved files. Status checks the same payload rather than trusting the marketplace alone. Running sessions need a plugin reload or a restart. |
| Claude Desktop entry | `desktopConfigPath`, `desktopRunning`, and the `cotal` server name in the claude connector's `src/desktop-config.ts`, and `desktopEntry` in its `src/setup.ts` | Desktop reads its config only when it starts, and writes that copy back during ordinary use. So on macOS, `writeDesktopEntry` writes nothing while a process runs whose `ps -A -o comm=` path ends in `/Claude.app/Contents/MacOS/Claude`. On Windows, setup writes the entry even while Desktop runs. The entry runs the materialized `dist/seat.cjs` with `--desktop`, so the materialize path and the entry must agree. |
| `Connector.pluginRoot` | The contract in [`packages/core/src/connector.ts`](../packages/core/src/connector.ts), and the value the claude connector's `extension.ts` sets | It declares that a connector ships installable plugin assets. The application picker phrases its hint from it. |
| `BUNDLED_PKG_PREFIX` | [`lib/nats-bin.ts`](../implementations/cli/src/lib/nats-bin.ts), and the `@eplightning/nats-server-*` `optionalDependencies` in [`implementations/cli/package.json`](../implementations/cli/package.json) | The CLI resolves the bundled NATS binary as `${prefix}-${platform}-${arch}`. A planned change swaps the prefix to our own `@cotal-ai/nats-server-*`. |
| Onboard marker and `ONBOARD_VERSION` | `~/.cotal/onboarded.json` in [`lib/onboard.ts`](../implementations/cli/src/lib/onboard.ts), and the version constant in `setup.ts` | Setup shows the splash until the marker is written. |
| Demo-agent format | `DEMO_AGENTS` in `setup.ts`, and the frontmatter shape that [`packages/core/src/agent-file.ts`](../packages/core/src/agent-file.ts) reads (the same shape as `examples/01-lateral-coordination/agents/`) | `cotal spawn <name>` loads these files. |
| Managed personas | Each `DEMO_AGENTS` body carries a `# managed by cotal-setup` frontmatter marker. `writeDemoAgent` refreshes the file when the body changes. It first backs up a file without the marker, which is a user-edited file, to `<name>.md.bak`. | Editing `DEMO_AGENTS` and running setup again updates david, sven, and me. Deleting the marker line takes ownership of the file. |
| `DEFAULT_SERVER` | [`packages/core/src/endpoint.ts`](../packages/core/src/endpoint.ts) | It is the address `cotal up` starts. |

## `cotal up` starts the background processes

`cotal up` starts the detached processes below, and `cotal down` stops all of them.

### The control plane starts in cutover order

`ensureControlPlane` ([`lib/delivery-proc.ts`](../implementations/cli/src/lib/delivery-proc.ts))
brings the control plane up in cutover order:

1. The old-manager preflight.
2. The delivery daemon, in auth mode only.
3. The manager.

The preflight reads the manager record once and judges that one process. It stops a live manager
whose `manager.<key>.delivery-aware` marker does not hold its pid. It leaves a manager whose marker
holds its pid, and one that exited while the preflight looked. The stop signals only that pid.

If the judged record changes or disappears before the stop, cutover refuses to start the daemon. It
preserves any successor's records, including leftover artifacts or an emptied pidfile. Clearing an
empty pidfile (a husk) or finding an artifact does not confirm that the judged manager stopped. The
recovery is to retry after the manager restart completes. A successor's marker does not prove that
the predecessor released Plane 3.

### The broker records its pid as soon as it spawns

`startMeshDetached` ([`commands/up.ts`](../implementations/cli/src/commands/up.ts)) boots the
background nats-server for `up --detach` and `up -f`, and writes `.cotal/nats.pid` and
`.cotal/nats.log`. Foreground `up` runs the broker as its own child.

Both modes write `.cotal/nats.pid` as soon as the broker spawns. `cotal down` can then stop the
broker when `up` dies before the broker is ready. When that write fails, `up` stops the broker,
leaves whatever is at `.cotal/nats.pid` in place, and exits with the write error.

Both modes then run one spawn-to-ready sequence: readiness, the broker version read, and the server
name check of a resumed or restored listener. Then they run one listener-ready sequence: space
setup, the user-auth service, the mesh record, the transport policy, and the control plane.

`up` stops the listener before it exits when any of these happens:

- The listener never answers.
- Its broker is below the version floor.
- The space setup of a fresh boot fails.

It sends SIGKILL when SIGTERM does not stop the listener. It removes `.cotal/nats.pid` only once the
listener has exited.

With no explicit `--server`, `cotal up` picks a free local port when another root or an unrecorded
broker already holds the default broker address. An explicit `--server` still fails loud on a
collision.

### The delivery daemon runs in auth mode only

`startDeliveryDetached` and `ensureDelivery`
([`lib/delivery-proc.ts`](../implementations/cli/src/lib/delivery-proc.ts)) start the delivery
daemon, the durable backstop, in auth mode only. Open mode has none. They re-exec this CLI's hidden
`__daemon-deliver` entry, which is `cotal deliver` without its deprecation warning. The daemon runs
detached with a pre-minted scoped `delivery.creds`.

The starter writes `.cotal/delivery.<key>.pid` and `.cotal/delivery.<key>.log`, where `<key>` is
the space key ([Config](config-reference.mdx#project-files)). Because the names carry the key, one root can run
one daemon per space.

### The manager writes its own pidfile

`startManagerDetached` and `ensureManager`
([`lib/manager-proc.ts`](../implementations/cli/src/lib/manager-proc.ts)) re-exec this CLI's hidden
`__daemon-manager` entry, the same entry as `cotal supervise`. The manager runs detached, with the
pty runtime, and answers the control plane (`cotal_spawn`, `cotal_despawn`, `cotal_persona`).

The starter writes `.cotal/manager.<key>.log`, and `managerUp(space)` checks that space's pid
record. The manager itself writes `.cotal/manager.<key>.pid`. That way, a supervisor started by a
container entrypoint, by cron, or by hand is recorded the same way as a detached `cotal up`. Readers
verify that the recorded pid is alive and is a supervisor before they trust it
([Config](config-reference.mdx#project-files)).

### The web dashboard is not started by `cotal up`

The web dashboard ships inside `cotal-ai` as the `@cotal-ai/web` extension. The boot reconcile
seeds it automatically, on the same durable, version-locked path as the built-in connectors
(`SEEDED_EXTENSIONS`). It always matches the CLI version and needs no separate install. A static
`up` also mints the dashboard's read-only credential, the space's `web.creds`, when it is absent.
The provisioning notice wraps to stdout's terminal width with indented continuation lines and
keeps `service start web` together. Outside a terminal it stays on one line.

`cotal service start web` saves the dashboard's service definition from the preset's defaults, with
that credential unless `--creds` names another. The native child owns its PID claim and its private
full-launch bootstrap record. The preset is explicitly read-only and retains the registered TLS requirement.
Its initialization phase does not prove a new authenticated health response. User-auth caller
handoff and OS installation remain unsupported. See [dashboard setup](watch-a-mesh.mdx#web-dashboard).

### `cotal down` stops every recorded process

Every recorded local process self-registers a `local-process` descriptor. Bare `cotal down`
resolves the full set and stops it in dependency order. No command selects a single descriptor. A
named `cotal down <name>` stops a saved service definition. Installed extensions cache the registry
keys they contribute, so the base CLI hardcodes no optional package's pidfile.

### Each pidfile carries an identity pin

Each recorded pidfile has a sibling `<pidfile>.identity` pin. The pin holds the pid and, where the
OS reports one, the process start token. It proves that the live process is still the recorded one.
Cotal refuses a reused pid. It also refuses a pin that is torn or unreadable. In both cases it
preserves the record.

On Windows, manager and delivery stops use a private, process-bound local capability to reach their
cleanup handlers. A daemon without that capability must be stopped through its original supervisor
before a relaunch. Components that use signals warn on a pre-pin record, and the next launch writes
a pin. A record clears only once the process's death is confirmed.

Local cooperative control files live under `.cotal/local-stop/`, with generation-specific names and
private file permissions. Injected hosted delivery services do not create these files.

### Re-execs run this CLI's own entry

Every re-exec resolves this CLI through `selfArgv()` or `selfCotal()`
([`lib/self-exec.ts`](../implementations/cli/src/lib/self-exec.ts)) as
`[node, ...loaderFlags, entry]`. The loader flags carry tsx in dev, and in prod the entry is compiled
JS. Re-execs never need `cotal` on PATH, and the stack comes up the same way through `npx`,
`npm i -g`, and a dev clone.

`selfArgv()` throws unless `process.argv[1]` resolves, through any symlink, to one of two files. One
is the bin the `cotal-ai` package declares (`dist/cotal.js`). The other is the `cotal.ts` beside that
package's manifest (a checkout's `bin/cotal.ts`). From any other file, such as a smoke suite under
tsx, a re-exec would run that file again with a subcommand it ignores. A file that reaches a starter
on load would then spawn its own successor (#1629).

The auth, manager, and delivery starters call `selfArgv()` before they touch a pidfile or a log.
The connector seed calls it before it writes its cursor or stages a payload. A refusal on those paths
then leaves none of them behind.

### An npx run offers a global install

For ergonomics only, an `npx` or `pnpm dlx` run with no global `cotal` offers to run `npm i -g cotal-ai`
(`offerGlobalInstall`), pinned to the running version. The offer is gated on `isNpx()` or `isPnpmDlx()` and a PATH
scan (`cotalOnPath()`). `displayCmd()` runs the same scan for every user-facing hint, so the scan
resolves files and never runs them. The `cotal --version` exec probe stays in
`verifiedCotalExecutables()`. The refusal of an older cotal
([below](#a-cotal-older-than-the-store-refuses)) uses that probe to name a newer executable.

The interactive prompt defaults to yes. The non-interactive path (`--yes` or no TTY) takes the
default. A failed install does not fail setup. Setup warns and prints the manual command. The offer
appears only in the rich presentation, so `--json` and `--plain` keep stdout for the result.

The same `self-exec.ts` exposes `displayCmd()`. It returns the prefix that setup's next command
uses, which is `cotal`, `npx cotal-ai`, `pnpm dlx cotal-ai`, or `pnpm cotal`, so the command matches how you ran setup.

## Built-in connectors are seeded extensions

The binary does not static-import the first-party connectors (`claude`, `opencode`, `codex`,
`hermes`, `jcode`, `pi`). The composition root (`bin/cotal.ts`) registers no connector. A connector
self-registers only when imported, and the CLI imports it only once it is installed.

The CLI seeds the connectors before the first command of each boot that is not a read. It installs
them through the same code as `cotal ext add`, so the connectors are ordinary extensions you can
`cotal ext remove`. The first `cotal ext remove` on a machine that has not seeded still seeds,
because that command is what installs the built-ins. Once a seed has failed and no installer is
still writing, `cotal ext remove` leaves that seed alone, so taking the recorded extension out is
not refused before it runs. Ordinary startup still refuses an interrupted seed or a recovery journal.
A child that may still be installing also refuses removal under the extension writer lock, even if
startup seeding was skipped. A command or subcommand that declares `reads` installs and refreshes nothing.
`cotal chat`, `send`, `join` and `invoke` also seed nothing, because they neither install, launch nor
load a connector, so they start at once while another Cotal command is changing the installation.
The CLI never imports a built-in whose installed version differs from the binary's. Its error names
the package and the `cotal ext seed` remedy instead.

The code lives in [`implementations/cli/src/seed/`](../implementations/cli/src/seed/). The boot
entry is `reconcileSeededConnectors()`. `runCli` handles `ext seed` before it reads the manifest
overlay, so `ext seed --repair` survives a corrupt manifest.

### `cotal-ai` ships each payload

The connectors are `devDependencies` of `cotal-ai`, and none is a runtime dependency. A `prepack`
step ([`bin/scripts/copy-seeded-connectors.mjs`](../bin/scripts/copy-seeded-connectors.mjs)) packs
each one with `npm pack` into `bin/seeded-connectors/<name>/`, which honors each connector's own
`files`. The `files` field of `cotal-ai` includes that folder.

The copied-install daemon upgrade fixture builder runs this same staging step before copying
either source mode. After `pnpm build`, `tsx bin/smoke/daemon-generation-live.smoke.ts` needs no
separate staging command and refreshes any existing generated payload from the current build.

`SEEDED_EXTENSIONS` (`@cotal-ai/workspace`) is the shared list: the connectors plus `web`. The
prepack asserts that every bundled payload's `name` and `version` match the umbrella package. The
`fixed` changeset group keeps them in lockstep, so a version-skewed payload can never be published.

`web` also emits `dist/web/vendor/vendor-manifest.json`, the auditable inventory of its vendored
browser libraries, with each one's name, version, license, and sha512. Those libraries, marked and
DOMPurify, ship as opaque `dist` bytes and are not runtime dependencies.

Every connector bundle reads the same `cotal_docs` data (`docs-bundle.bin`, `docs-index.bin`,
`SEEDED_SHARED_FILES`) from beside itself. `cotal-ai` already ships those files in the
`@cotal-ai/connector-core` it depends on, so the prepack removes the per-connector copies and refuses
any that differ from that one. `seeded-connectors/_shared/placements.json` (version 2) records each
file's sha256 and every path the prepack removed it from, and the seed store reads the bytes from
connector-core's `docs-bundle.bin` and `docs-index.bin` exports, resolved from the `cotal-ai` folder that
owns the payload, checks the bytes against the recorded digest and writes those same bytes. The digest
proves the bytes and says nothing about where the file was found. A version 1 manifest, from an earlier
release, has the files beside it in `_shared` and is read the same way.

`seed/paths.ts:shippedSourceDir` resolves each payload. In a source checkout it is the live source
directory, `extensions/<pkg>` for a connector and `implementations/web` for `web`. In a published
install it is `<cotal-ai>/seeded-connectors/<name>`.

The reconcile copies that payload into the durable store, `seed/store/<version>/<name>`. It makes
its private copy's directories owner-writable, so read-only package installs can seed and repair
without changing the shipped files. It puts the shared files back at every recorded path
(`seed/shared.ts`). It refuses a missing or malformed
manifest, a path outside the payload, and a shared file whose bytes are not the recorded ones. It
validates the version as one safe path segment, and checks that the destination stays inside the
store before it writes anything. `cotal update` compares each installed copy of the shared files
with the shared one.

After reconciliation, garbage collection removes older generations only when no installed extension
references them. It makes those generations' directories owner-writable before removal, including
read-only staging trees left by an older failed seed.

The seed passes the physical paths of the seed payloads and the extensions folder to npm with
`--install-links`. This keeps the lock valid when the config folder is a symlink and a later write
replaces the selected copy. It then junction-links each `@cotal-ai/*` peer to the binary's own
copy, and relinks the peers of every other installed package. It skips a recorded package whose
directory is gone, with a warning.

Before the first lazy import in each process, materialization rechecks those links by realpath and
rebinds stale links under the extension lock. The recheck lets the registry-facing imports of a
global install, npx, and source worktrees share the machine prefix. Each process still gets its
host's single `@cotal-ai/core` registry instance. Launcher artifacts are self-contained and do not
resolve those mutable links later.

### The reconcile treats each built-in by its record

The generation is the `cotal-ai` version. On each run, the reconcile handles each built-in by its
record:

- It seeds a built-in that was never seeded.
- It refreshes a still-installed built-in when the version bumps (a semver compare), when its
  manifest entry has a different version or no `seeded` marker, when its cached connector metadata
  predates the setup ref, or under `--force`.
- It brings any still-installed first-party operator extension (`@cotal-ai/*`) to the running
  generation through the staged prefix installer, and refuses with `cotal update --self` if that
  install cannot complete.
- It leaves a deliberately removed built-in removed.

`cotal update` runs the verify mode instead of `--force`:

- It compares a seeded entry at the running generation byte for byte with the shipped payload and
  with the seed-store copy (`seed/verify.ts`).
- It compares the prefix tree with its lock once. An optional entry can leave this host out through
  its `os`, `cpu`, or `libc` list, under npm's own `checkPlatform` rule with negations and `any`
  included. Such an entry is absent by design, and verify mode does not count it as missing.
  npm 10 checks `libc` during installation but leaves it out of the lock. When that field is absent,
  Cotal uses the release's `libc` list only if the package name, version and integrity hash all match.
- Extension installs and removals explicitly include optional dependencies and enable the prefix
  lockfile, even when npm configuration sets `omit=optional` or `package-lock=false`. Host-compatible
  native packages are installed, npm still excludes packages for other platforms, and
  `package-lock.json` stays current in the extensions prefix. The operator's npm configuration is
  not rewritten.
- The Claude connector reads saved sessions with the Claude Agent SDK, which brings a copy of the
  Claude Code program of about 400 MB. The connector never starts that copy, so Cotal adds npm
  `overrides` to the prefix that put an empty package from the prefix, `unused-program.tgz`, in its
  place. npm then never asks the registry for the program. Another extension that needs the same SDK
  still gets the program.
- The built-ins come with the program, so installing them needs a registry for one package only: the
  SDK above, which is optional. Where only built-ins are to be installed, Cotal first asks the
  registry for it once, for up to 15 seconds. Where that fails, npm works from its cache. Every
  built-in is installed either way, and a warning names the package if npm couldn't get it. Saved
  Claude chats, the history of structured Claude agents and forks of Claude sessions are then not
  available. The next release or `cotal ext seed --repair` tries again.
- It reinstalls a built-in only when something differs, so a current install pays no reinstall. An
  operator-managed entry always counts as a difference.

The `ever-seeded` authority (`seed/authority.json`) is the only record that tells a removed built-in
from a never-seeded one. The reconcile mirrors it to a monotonic backup, `seed/authority.bak.json`,
and unions the two on read, so a truncated authority never resurrects a removal.

Before the reconcile writes the generation stamp, `verifyInstalled` checks every extension it
installed or reinstalled. Each one must be recorded in the manifest, present on disk with a
resolvable entry file, and at the generation version. A version-skewed payload fails loud and names
`ext seed --repair`. The reconcile never stamps it as current.

### A cotal older than the store refuses

A cotal older than the store's stamped generation refuses before it writes anything. Without the
refusal, it would stamp the store back down to its own version while it refreshes nothing. Every
mode refuses this backward migration, `--force` and `--reset` included. The refusal leaves two ways
out. One is a cotal at least as new as the store. The other is to restore the store and the
extensions folder from a backup taken before the store moved. Outside this refusal, `--reset`
discards the ever-seeded authority and resurrects deliberately removed connectors.

The refusal names a concrete cotal executable only after a bounded `--version` probe proves that
executable is at least the store generation. Otherwise it keeps the generic instruction.

A generation advance records the realpath-resolved CLI entry and an ISO timestamp in
`seed/stamp.json`, then announces the migration after that stamp commits. An older CLI includes
those fields in its refusal when they are present. Legacy stamps that hold only the generation stay
valid and keep the shorter refusal.

### A source checkout never migrates the store

A CLI whose package root is the repo `bin/` is a source checkout, including a suite child of
`bin/cotal.ts`. It refuses to copy payloads, stamp a generation, or garbage-collect an installed
generation, so it never migrates the operator-global store. The refusal names
`COTAL_SKIP_CONNECTOR_SEED=1` as the way to run other commands from a checkout. An isolated
`$XDG_CONFIG_HOME` alone does not lift the refusal, and `COTAL_HOME` does not relocate this store.

Isolated in-tree seed smokes set `COTAL_ALLOW_CHECKOUT_SEED=1` after they point `$XDG_CONFIG_HOME`
at a scratch directory. An unproven CLI entry meets the same refusal. A missing identity answer never
counts as a released install.

### An upgrade also refreshes harness copies

Before an upgraded generation commits, the reconcile also refreshes the harness copies already
installed, through each connector's setup provider. The first ordinary command after an npm upgrade
therefore takes the same harness-refresh path as `cotal update`.

The provider runs even when its native executable is unavailable. If neither `claude` on `PATH`
nor Desktop's bundled Code executable is available, the Claude provider reports the deferral and
leaves the installed plugins unchanged. The next `cotal update` checks them again. An executable
that fails to run still produces an error. A refresh failure leaves the older stamp and the
recovery cursor intact.

When Claude's update does not reach a plugin installation at local or project scope, the refresh
warns and lets the generation commit. That way, one project's record cannot block every command.
The Claude Code and Codex refresh providers also defer when a file occupies the marketplace path.
They leave the file untouched and tell the user to move it aside. Explicit setup still fails at that path.
Other failures to refresh a Claude user-scope installation prevent the generation from committing
unless the provider defers the refresh.

The reconcile lock stays held while the reconcile releases the extension writer lock for provider
loading and native refresh. The reconcile then reacquires the writer lock. A manifest change during
that interval refuses the generation commit.

Claude's generated MCP entry and classic hook commands use the recorded Node executable. Those
generated bytes, the hooks module (`hooks/index.js` and the files it imports), and the CLI
record all contribute to the plugin version digest.

For the desktop app on Windows, a chat's own server and helpers run on a private copy of the app's
Node (`chatNode` in `packages/workspace/src/chat-node.ts`). Windows cannot replace a running program,
so a chat on the app's own `node.exe` would stop every update. Claude's record then holds both: `argv`
runs the installed CLI, and `node` runs the server, the hook commands and the helpers. Codex's
generated MCP entry names the same copy. A copy is keyed by its content and is never changed or
removed, because an open chat may still run it. When the copy can't be made or trusted, setup fails and
a refresh of that integration is deferred. Both name the cause, and neither uses the app's own Node instead.

### Readiness comes from the provider

Connector import and registration do not probe Claude. Setup discovers readiness through the
provider, including Desktop's bundled executable, rather than through the managed launch
requirements. Claude's version probes have a five-second kill timeout. Setup skips an unavailable
unrelated harness.

Refresh reads Cotal's native plugin records first. With no installed integration, it runs no native
probe. An installed integration with an unusable executable still refuses.

Selected setup actions recheck readiness inside the recorded step. Losing readiness after discovery
produces a partial result, and setup reports no skipped native action as completed.

### The reconcile survives a crash

One shared advisory lock
([`packages/workspace/src/advisory-lock.ts`](../packages/workspace/src/advisory-lock.ts)) guards the
whole reconcile and every `cotal ext` mutation. The lock publishes atomically through a hard link
and judges liveness by the PID and the process start token. It waits a bounded time and reclaims a
dead owner's lock. A second reconcile waits on a live one and never mistakes it for a crash.
A symbolic link with an unreadable target at the lock path or its reclaim sentinel is left unchanged
and refused immediately.

On Linux, inspection reads the owner's process state and start token from one `/proc/<pid>/stat`
snapshot. When that identity is unavailable, a live PID stays active under the bounded wait, and
inspection does not invoke `ps`. Each inspection reads the owner record once and keeps its verdict
with the observed inode. Reclaim checks both again under its sentinel before it removes the lock
file it judged.

The reconcile journals a crash cursor before it stages a payload and before it installs. The cursor names
every package of the set, so a repair after a crash refreshes all of them, also when an earlier repair
stopped partway. Every mode
installs the built-ins it has to replace as one set: one npm run into a stage beside the installed
extensions, then one process that runs this CLI again and checks each built-in in turn. For each it
checks the package npm recorded, its version, its entry file, its peer dependencies and shared peer
links, what it registers, and that no other installed extension provides the same name. The stage
replaces the installed extensions only when every built-in passed. A verify pass adds the optional
extensions to the same set and checks each of them in a process of its own.
A missing first-party operator package does not void the proof of a built-in that is already
identical. The check still includes hoisted dependencies. If only the operator reinstall fails,
`cotal update` names the package, exits non-zero and leaves no seed cursor. If the same update
also needs to reinstall a built-in, an in-place failure leaves its cursor. When the CLI works on
[a separate copy](cli-installation.mdx), a failed update leaves the selected copy and any existing
cursor unchanged.

For automatic operator reconciliation, npm uses its configured request timeout (five minutes per
request by default) and fetch retries. If
the stopped installer reports no route, a DNS failure, a refused connection or an offline cache miss,
the CLI warns and runs the command without advancing the seed stamp. It defers another automatic
attempt for 60 seconds using the `seed/operator-fetch.retry` file. Each command that defers an attempt
prints a one-line reminder on stderr. If npm times out or exhausts its retries on a transient registry
error, the CLI warns and continues without creating a retry hint. `cotal update` retries immediately.
Explicit `cotal ext seed` still reports the failure and exits non-zero. When npm is offline with an
empty cache, Cotal refuses to remove a missing optional extension from a packed install if a required
registry dependency of a retained built-in is missing from disk. The refusal runs no npm command and
prints the command to retry online. On a setup retry, reconcile checks the staged add and the seed
records under both locks. When those records identify an interrupted first install and no
installer is active or ambiguous, setup uses the same verified reinstall as `cotal ext seed
--repair`. A missing generation stamp alone is not enough.
When reconcile cannot establish safe recovery, it keeps the cursor and reports the repair command.
A SIGINT or SIGTERM before the seed replaces the built-ins leaves the installed extensions as they
were. On Linux it also stops npm. A signal that reaches only the seed while the
check runs is handled when the check ends. An ordinary seed then clears its cursor, so a plain retry can
finish seeding. A command that seeds first ends the same way and does not start.
`cotal up` seeds within its start. It gets the signal once the seed has stopped, and then stops as it does
at any other moment of the start.

Earlier releases installed each connector in a child process, which recorded a liveness marker.
The seed no longer starts such a child, but it still reads the marker, because one of an older release
can still be installing. A pending marker belongs to a running reconcile only while the
process-pinned reconcile lock matches its parent PID and nonce. Once that custody ends, recovery
waits out a ten-second publication grace from the marker's timestamp, then reads the marker again.
The next update, repair, or startup clears a stale pending marker, reports recovery in one line,
and repairs the interrupted connector, without inspecting unrelated processes. A live child still
blocks by PID and process start token. A corrupt marker still refuses.
`ext seed --reset` quarantines corrupt manifest and authority state, then
rebuilds. See [`cotal ext` in the CLI reference](cli-installation.mdx#ext) for the operator-facing flags.
