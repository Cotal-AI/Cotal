# Run the upgrade matrix

> **Project** (non-normative maintainer notes) · **For:** maintainers qualifying Cotal releases

Cotal's upgrade matrix uses the same native harness for release checks and operator diagnostics.
A passing cell requires the target CLI and every recorded extension, status exit 0, no paused
recovery record, a preserved ready service when present, and no required repair step. Missing
artifacts, skipped required cells and unsupported states are not passes.

Source bootstrap installs before 0.165.0 use npm's `before=2026-11-16T19:38:00.000Z`
cutoff to reconstruct dependencies from before the incompatible nkeys release. It applies only
while installing and preparing that old source. Target metadata and upgrade commands have no cutoff.
Each recorded command includes `npmBefore` so the boundary can be checked in its transcript report.

Each cell summary shows the update command's recorded `elapsedMs`, not the whole cell's duration.
Scheduler cells say they are not direct update calls. A cell that fails before updating says no
update call was recorded. Only Windows manual update commands, including a chain's second hop, have a temporary 300000 ms
bound for the slowness tracked in #6817. Restore its 180000 ms bound when that issue is fixed.
Other commands and platforms keep their existing bounds.

## Release triggers

The `Upgrade matrix` workflow starts on every opened, synchronized or reopened pull request.
Only a same-repository `changeset-release/main` version PR runs the packed-head phase. It freezes
`pull_request.head.sha` and that head's package version, never the merge ref. Ordinary and fork
PRs record a non-applicable result without running product cells. Head code receives read-only
permissions and no publisher credentials.

After npm promotion, a separate `upgrade-publication` job records and uploads the receipt.
It needs only the completed publish job and runs only when its output says packages were published.
The publish job remains strict. No job depends on the receipt job, so a receipt failure cannot fail
or shorten publication, or delay installation verification and release work.
A separate `workflow_run` consumes the receipt even if a later release-note or installation job
makes the Changesets run red. It verifies the completed run's workflow path rather than its display
name, which can be `Publish packages`. It binds the receipt to the repository, main SHA, run and exact
version, then runs the published phase. GitHub Release creation is not the trigger. A missing
receipt is reported as publication not confirmed, so no published-phase run starts. The publish
job does not retry receipt recording or upload.

The matrix is advisory, not a required check or a merge gate. Maintainers review a version PR's
result when available; a harness fault does not hold a release.

`workflow_dispatch` takes `phase`, `source_sha`, `target_version` and `profile`. Use an immutable
40-character SHA whose package version matches the target. `bounded` is the supported profile.
`extended` refuses explicitly instead of silently running a smaller set. A new push to a pull
request cancels the matrix of the head it replaces. A publication and a manual run are never
cancelled by a later run.

## Required release set

The separate Linux Corepack check runs the frozen release's own `cotal update --self` against a
loopback registry with no newer version. The npm launcher's recorded Node can run Corepack but not
the npm it selects. The update must reach the registry through a later Node on `PATH` twice and
leave the Node running Cotal unchanged. The check uploads its own transcript.

At plan time both phases read public npm metadata and freeze the newest stable published version
strictly below the target. The plan records that source and its registry observation. Missing registry
metadata or a missing predecessor fails without a fixed-version fallback. Each phase runs isolated
product coordinates:

| Coordinates | Count |
| --- | ---: |
| npm fresh, configured and stale-extension self-update on Ubuntu 24.04, macOS 15 and Windows 2022 | 9 |
| POSIX configured installer rerun and native daemon scheduler | 4 |
| Native service installed, manual self-update through npm on all three platforms and POSIX installer layouts | 5 |
| Linux stand-in agent with public stop consent, separately daemon-hosted and standalone | 2 |
| Linux paused record pointing to a real snapshot under another config home | 1 |
| Linux host update with a foreign-UID container's bare `cotal supervise` | 1 |
| Linux npm upgrade followed by interruption during a connector snapshot copy and two self-update retries | 1 |
| Existing project `.cotal` trust across `status`, foreground `spawn`, background Manager `spawn --detach`, prepared spaces, symlinks and untrusted-project refusals on all three platforms, from the frozen predecessor and from pinned 0.182.1 | 6 |
| Windows npm self-update from pinned source 0.182.1 on a drive root another account owns, refused and rolled back | 1 |
| Windows npm self-update from pinned source 0.182.1 with a config folder the Users group may delete from, refused and rolled back | 1 |
| The target release's own manual updater to a synthetic next version, with the service installed, on all three platforms | 3 |
| The target release's own manual updater to a synthetic next version after stopping the installed native service, on all three platforms | 3 |
| POSIX manual updater to a synthetic next version with the recorded user service disabled (`systemctl --user disable --now` on Linux, `launchctl disable` + `launchctl bootout` on macOS), staying stopped and reporting `service is disabled; not started` | 2 |
| Linux manual updater to a synthetic next version with a stopped desktop-owned user service beside the npm CLI, staying stopped and naming the desktop service owner | 1 |
| POSIX post-update follow-on actions (second self-update, manual `npm i -g`, and installer rerun) to a second synthetic version | 6 |
| Permanently pinned source 0.164.10 manual-service escape chains through the target to the synthetic next version | 3 |
| POSIX target-owned updater stopped at its real snapshot, then killed, followed by an unassisted self-update to the synthetic next version | 2 |

The Linux hosted stop-consent cell also puts a Claude Code executable fixture on the service's
PATH. It checks that the hosted Manager resolves the official Claude Code connector before and after
the update. It does not launch a Claude Code seat.

The project-trust cells prepare real `.cotal` project configurations with MCP servers,
`spawn.env` names and persona `launchOptions` on the published source release, verify pre-update
launches, and run `cotal update --self`. The predecessor cell follows the frozen published source.
A second cell on each platform pins source 0.182.1, the last release without project trust. The cell
names which case it ran. A source without project trust has no trust seed before the update and gains
one from the first post-update command. A source with project trust records each prepared folder with
`cotal trust` before the first launch, and that record survives the update unchanged. After the update
both cases verify `status`-first migration, `spawn`-first migration without a prior `status`, a
foreground launch and a background Manager launch from `cotal up --detach` (no native service is
installed), a prepared space that was never started before the update, canonical root seeding through
a symbolic link or Windows junction, and refusals for unregistered pre-existing `.cotal` folders and
projects created after the update. The refusal prints `cotal.cmd trust` on Windows and `cotal trust`
elsewhere. A failure during preparation still stops every stack the cell started.

The Windows rollback cell stays on the runner's own drive instead of the runner profile. Its root is
owned by another account, which the published CLI refuses for connector retention after npm has
replaced the package. The cell requires exit code 1, that refusal, the message that the source
release was restored and reconciled, the source version selected, every extension at the source
version, a working `status` and no recovery record. It also records the folders npm left in the
prefix, with the version each one declares, and every process that mapped a native file under the
prefix while the update ran. Those two records are not graded, so a leftover folder or a mapped file
does not fail the cell. The cell proves that a refused update restores the source and leaves it
working. It does not prove that the prefix is clean afterwards, and it does not show which process
held a native file. If the runner's drive root is not owned by another account, the cell does not
run. It reports a skip with the drive and owner as its reason. The summary counts the skip and names
it in its first lines, a skip does not fail the summary, and it never counts as a full upgrade
acceptance. Only this cell may report a skip, and only the cell itself sets it.

Every Windows npm cell that runs an update also records the temporary package folders npm left in the
prefix after its last update call, with the version each declares and the native files inside. The
record is in the cell's report and log, is not graded, and cannot fail a cell.

A second Windows rollback cell does not depend on the runner image. Before the update it makes a folder in
the config that the Users group may delete from, with `icacls` on a folder the account owns, which needs no
administrator right. The published CLI refuses that folder through the same access check as the drive root,
and the cell requires that refusal, that it came after the package was replaced, and the same restore results
as the drive-root cell. Its report says when the product refused: after replacement with the rollback run, or
before replacement with no rollback run, which fails the cell. It also states that the drive-root owner case is a
unit test only. It never skips. It proves the refusal and the restore for an unsafe folder inside the
config. The drive-root owner case is covered by the unit test of the access check and by the first cell
when the runner's drive root is owned by Network Service.

The killed-updater cells use the installed target's public updater and native service. They hold the
snapshot owner alive with `SIGSTOP`, verify that custody remains held, then kill that owner.
The public `ps` command must recover and the hosted Manager must answer without a repair command.
A subsequent ordinary `update --self` must reach the synthetic next version on its own. Windows
killed-updater coverage is not claimed.

The manual native-service cells disable automatic updates, install the real service without a Manager
or agent, verify it is ready at the source version, then run `cotal update --self`. Their final daemon
status, installed version, socket and pause/lock records
are sampled independently before cleanup. Each cell records `selectedCliVersion`,
`packageManagerRecordVersion` and `updateRoute` (`in-place` or `staged`). An in-place route requires
both versions to match the target. A staged route requires the active generation descriptor, inventory
hash and staged entry to match `selectedCliVersion` at the target while `packageManagerRecordVersion`
matches the package manager's installed source. Mixed or unverified generation state fails closed.
The census verifies the archived observation hashes and
rechecks the final state rather than trusting the updater's success output. A missing recovery record
or its hash-verified JSON-null clear is healthy; a paused, unreadable or unobserved record is not.
These are separate from unattended scheduler cells. A failed manual service update stays red until fixed.

The Linux `aged-state` cell seeds the published 0.192.0 CLI and the legacy desktop connector
folder before seeding the published 0.194.0 desktop runtime. The native CLI scheduler installs the
target on its normal tick. The cell ages the release hold and next-attempt times to make that tick
due, as in the other scheduler cells. If the scheduler succeeds but leaves a source-generation
Manager running, the cell records that handoff and waits up to 330 seconds for a Manager that hosts
nothing to move to the target by itself. For a Manager that still hosts something after that, it runs
`cotal daemon stop --yes` and `cotal daemon start` in the same home. This exercises the target with
the existing broker records.
A failed scheduler attempt stays red. On a published phase the cell first reads the desktop package digest
from the release. The desktop build attaches that package after the release is cut, so the step reads the
release every 30 seconds, up to 70 times, and fails with the missing-digest message and the time it waited
if the digest is still not listed. A failed read is never skipped and no unchecked package is used. The job
limit for this cell is 60 minutes, 30 more than the other Linux cells. The cell also replaces the separate desktop runtime. For a candidate, the verified npm
closure is arranged in the desktop runtime layout. Both services use the runner's systemd user
manager. The desktop control space makes its connector result observable even when the aged
space cannot start.

| Parameter | Default | Reason |
|---|---:|---|
| `--history-revisions` | 524,000 | Match the reported records-bucket sequence. Keep distinct live keys so a full scan must read the history. |
| `--workflow-runs` | 240 | About ten runs a day across three weeks. |
| `--running-workflows` | 8 | Include a small set of interrupted runs for take-back to inspect. |
| `--registered-managers` | 6 | The real hosted Manager and five peer registration records in the aged space. |
| `--cli-hosted-spaces` | 2 | Keep a smaller signed-in space on the same CLI service. |
| `--broker-rtt-ms` | 220 | Reproduce the upper part of the reported range with a fixture-only TCP proxy. |
| `--retained-credential-rows` | 480 | Reproduce the registration barrier's historical renewal work in batches of 16. |
| `--predecessor-goals` | 55 | Reproduce about 12 seconds of serial goal status reads at the fixture RTT. |
| `--ready-ms` | 220,000 | Allow the evidence to include two missed 90-second starts and a retry. |
| `--stable-ms` | 180,000 | Require three minutes of successful Manager status and inventory replies with unchanged PIDs and restart counts. |

The fixture uses the stock issuer's 60-second run-operator credential from
`implementations/auth/src/service-manager-runs.ts`. There is no renewal during a scan.
The report includes the measured round trip, startup status with restart counts, Manager logs,
and the result of launching and observing a seat through the installed CLI. Failed observations
remain release-matrix failures.

The next-hop cells install the same candidate artifact as the ordinary packed cells, then invoke that
installed candidate's public manual updater. The synthetic target comes from the same immutable source,
with the patch number increased by 1000 before its distributions and seed payloads are built. Six POSIX
follow-on cells continue from that updated native-service state to a second synthetic closure built with
the patch number increased by 2000: two run a second `cotal update --self`, two run manual
`npm i -g cotal-ai@<version>`, and two rerun the receipt-bound
installer script on the installer layout. The manual npm cell records two observation points: first,
after `npm i -g` and a plain `cotal --version` with no update command (requiring the CLI at the second
synthetic version with exit 0, the in-place route, the daemon at the second synthetic version after its
restart bound, no recovery record, every extension either at the second synthetic version or named by
the CLI with its reconciliation remedy so a silently stale extension fails, the launch gate refusing
with `cotal update --self` when an operator-installed official extension cannot be fetched, and the
launch gate bringing all installed extensions current when it can); second, after the daemon's
scheduled check finishes a pending extension reconciliation at the second synthetic version and
`cotal update --self` completes, requiring everything at the second synthetic version. The manual npm and
installer follow-on cells must finish on
the in-place route at the second synthetic version. All
complete 25-package closures stay readable through a paired registry. The source entry and package
hashes, archive receipts, actual command and native before/after state are bound to the result.
A target daemon that answers while its updater exits non-zero or times out is not a passing next hop.

The synthetic packer logs the start and elapsed time of each phase: verifying A, native guards,
the stamped build, packing, output verification and the final unchanged-A check. A failed phase
is named before the error is rethrown. Archive inspection hashes every member in one traversal
per archive, without a `tar` subprocess per file. Both synthetic versions still build separately.
Archive hashes, the complete 25-package closure, member hashes and native guards remain required.

Source 0.164.10 has the closing-step defect tracked in [#6842](https://github.com/Cotal-AI/Cotal/issues/6842).
Its five manual-service layouts and daemon-hosted consent cell preserve the first hop's raw refusal
and match only the measured platform-specific contract. On macOS, that contract records either
the measured exit 2 `LIFECYCLE_BLOCKED` trailer after target reconciliation or the measured 180 s
SIGTERM timeout. Before cleanup they must independently prove that the installed target and daemon
agree, recovery is clear, updates are not paused and the
generation fence is clear. The same machine must then complete a second manual update to the
synthetic next version without a repair, restart or reinstallation between hops. Three pinned npm
chains retain this source after a newer predecessor becomes the default. Unknown refusal text or a
blocked second hop fails.
The consent chain also binds public daemon status and seat inventory to its prepared space and
answering Manager before and after the second hop. A status question refused by the measured CLI
actor connection limit is retried after its stated delay within the same 180 s observation bound.
Every question is retained. Other STARTING reasons fail. Both captures require the consented seats to
have ended. The second hop must restore the Manager without setup or repair between hops.
The explicitly owned local connector fixture keeps its recorded version, local path and immutable
package and launcher bytes. Every first-party recorded extension must reach the target version.

The daemon-hosted consent cell uses the signed-in participant fixture and the public daemon setup
route. Its endpoint receives the existing user-mode sentinel path and bearer argv from the connector
launch contract. The participant stack includes the real delivery-admin endpoint for retirement.
It must complete the update. Its test-only launcher retains the child's full stdout, stderr and
exit result, plus the Manager's launch request and owned log, before cleanup. Missing or unreadable
diagnostics are recorded explicitly. Console bearer tokens and JWTs are redacted in uploaded logs.
Before any cell uploads its evidence, a step counts whole nkey seeds, PEM blocks and JWTs in it and
prints only the counts. It recognises gzip, zip, xz and zstd files by their first bytes and counts
them without reading them. The evidence is uploaded only when all three counts are 0. A seed cut
short in a log is not counted. `-----BEGIN` counts a whole creds file.
Launch failure remains a failed cell, not a consent result.
For Linux sources that support hosted Manager retention, stop consent does not stop the owned seat.
The cell checks that the same principal and lifecycle remain running on an answering Manager after
the update. The stand-in answers one request before the update. After the service and the Manager
both report the target, a second request must be answered once by the same seat and lifecycle. The
receipt records each step and the four versions before and after as fixed words. The stand-in is
not a connector the live mover moves, so the receipt states that no live worker move was reached.
The cell reads for up to 300 seconds, a budget for the background service to replace a retained
Manager. A read that ends without the target fails the cell as not reached, and the second request
is not sent.
The pinned 0.164.10 consent chain continues to require the earlier seat to have ended.

A separate dispatch-only workflow, `0.206.0 transition reading`, runs the same cell from source
0.206.0 to a dispatched candidate twice: once with a sleeping workflow run on the hosted Manager and
once without. It takes the commit and the Upgrade matrix run that packed its candidate, and checks
that the downloaded candidate names that commit. Each run records fixed words: how the update was
admitted, what the background service did to the Manager as read from its own log lines, the
Manager version and the workflow and seat state before and after. The control passes when the
Manager moved and the seat answered once. The workflow run is a measurement of what main does and is
never graded as an update pass. It is not part of the release matrix.

A second dispatch-only workflow, `Agents server canary`, starts one real OpenCode seat on published
0.175.3, against a loopback stand-in model, and updates it to the published release by one route
per job: the update left waiting for the seat, a stop and start of the user service, and an update
that stops the seat and starts it again. Each job writes one receipt of fixed words and counts: the
daemon, Manager and connector versions before and after, how many times a message sent during the
route reached the model, how long the seat could not be reached and what happened to a turn in
flight. The chat is read two ways. The primary reading is the Manager asking the seat for its
session, the only source a run on a real machine may use. A 0.175.3 OpenCode seat does not answer
that question, so the primary reading is `unread` and the run stops there. A cross-check opens the
stand-in seat's own disposable session store through a second OpenCode server, and the receipt
states that this reading licenses nothing. Chat and seat ids stay on the runner. The secret
count runs over every captured output before the job reads it and again before the receipt is
uploaded. The receipt names the source and connector it read, and licenses nothing for another
version or connector. It is a measurement and is never graded as an update pass.

Every cell that installs a native daemon collects evidence before updating and again before any
cleanup, including when the update fails or times out. It retains the service's own log, and on
Linux the cell-scoped user journal and selected `systemctl --user show` properties. The final
reading records public daemon status, socket metadata, installed version, update pause records
and lock observations independently of the updater's output. The macOS socket observer accepts the
native `/var/folders` alias only when it resolves to the matching `/private/var/folders` parent,
then checks ownership, the socket leaf and its recorded inode without following a leaf symlink.
The launchd disabled observer accepts native boolean or `enabled`/`disabled` states for the selected
unit. Unknown or duplicate entries remain errors. The after-update public `cotal daemon status --json`
capture on macOS has a 15-second deadline to allow for slow CLI startup on a busy runner. Its
artifact records the start and finish times. A timeout still fails the independent final-state check.
Missing, unreadable, timed-out or truncated observations remain explicit. Diagnostics never turn an
update failure into a pass.

When a recorded call prints `waiting for another cotal command (pid <id>) to finish changing this
installation`, or is five seconds from its timeout, the cell also records who holds the closure
lock while the call is still running. On Linux the call's `lockHolder` entry holds the named
process and its parents up to pid 1, each with its parent pid, start time and command line, and
one extra daemon snapshot named `during-wait-<n>` or `at-timeout-<n>` that includes
`.update-closure.lock` and the daemon log as they are at that moment. A command line is recorded
by shape: program and path arguments by file name, flag names without their values, short
lowercase words that do not follow a flag, and `<arg>` for anything else. No environment or working
directory is recorded. On macOS and Windows the record says that nothing was captured on that
platform. A part that cannot be read is recorded as a failed capture, with the reason. The capture
never changes a call's result, exit code, timeout or elapsed time. After the call ends the cell
waits at most five seconds for a capture, and a part that has not finished by then is recorded as
failed next to the parts that did.

The daemon-hosted consent failure tracked in [#6822](https://github.com/Cotal-AI/Cotal/issues/6822)
is a product failure, not a known refusal.
The standalone cell starts with `up --detach` and records its
separate consent contract. Container shutdown uses `down --with-agents --yes`. When the bare supervisor is PID 1, its clean exit
can terminate the sibling `docker exec` with 137. Only that observed case is accepted: the same
container must exit 0 between the command's start and the immediately following inspect call's
start, without an OOM, with no process left. Both clocks are compared at millisecond precision.
Other non-zero outcomes and unknown end states fail. Raw exit 137 remains in the transcript. Owned Docker shutdown
and its final stopped-state check still run.

The foreign snapshot cell keeps completed rename entries, a freshly recorded paused journal and
an old attempt clock. Its foreign directory and sentinel must remain untouched. The container
fixture uses a real published CLI, open broker and selected space inside its own container. It
waits for `manager up`, records only that owned container's host PID/UID, and checks the foreign
Manager survives the host upgrade. It stops the stock stack and its owned container before
reporting. Before the container starts, a loopback signed-JWT IdP, broker and auth service prepare
a selected remote user-sign-in mesh for the host updater, with no local Manager. That fixture's
readiness and complete teardown are checked separately. Its owned loopback discovery front declares
the test broker's plaintext transport. Registration consumes that fetched, validated document and
asserts the stock trust-policy refresh before a daemon-hosted Manager starts. The production trust
guard is unchanged. The composed hosted container upgrade
still needs its own original result before it can be called a reproduction or a passing fix.

The packed phase builds the exact PR head's six native targets, assembles all 25 fixed-group
packages and retains native, prepublish and prepack guards. Its read-only loopback registry serves
the hash-verified candidate closure and installed-version metadata. Candidate version must be newer
than public latest. Installer reruns use the candidate source's receipt-bound script.
The ordinary published routes use public npm and `https://get.cotal.ai` itself, with no script override.
Both public latest resolutions must match the frozen target. The published next-hop routes use an
explicit paired synthetic target while retaining the public source bytes. If a newer release supersedes
the frozen public target, the cell fails rather than certifying the wrong version.

Each cell runs in a fresh disposable hosted runner. The release matrix has 56 required product
cells in two jobs with the same steps. The cells that run on an arm64 Mac form their own job, which
runs at most four at a time, because hosted arm64 Mac machines are short and the release's own
Mac jobs need two of them as well. The other 38 cells are admitted concurrently. The summary job
waits for both jobs and requires every cell. GitHub runner availability still controls when a job
starts. The five native builders off arm64 Mac retain their separate concurrency limit. The arm64 Mac
builder is a job of its own, because the host sometimes gives it no machine and ends it after about 15
minutes with no step run. Its first step records that it got a machine. When that record is missing,
and the run was not cancelled, one retry runs on the same label with the same steps in the same run.
The candidate is packed from whichever of the two succeeded. A builder that ran and failed is not
retried. The summary records what both jobs reported. After a retry that succeeded, the run's
conclusion still reads cancelled or failure, because the first builder stays a cancelled job. Read the
result of the `release-summary` job and its census of required, passed and failed cells instead.
Artifact timestamps record
actual durations; neither the workflow limit nor the per-job timeout is a publication-time guarantee.

## Exclusions

There is no Windows shell installer, so its installer-layout manual-service coordinate is explicitly
excluded. Windows npm manual-service update is required. Windows scheduler upgrade remains excluded until its product
implementation has native acceptance; native task or job-object facts do not establish that.
The optional candidate-A reverse path, all historical source versions, concurrent replacement,
missing-snapshot recovery and wider agent combinations remain diagnostic coverage rather than
claims in the bounded release set. Existing red artifacts are retained when a later fix passes.
Six native package builders prove closure, not six platform upgrade paths.

The summary compares the complete expected coordinate to its evidence, checks exact layout,
state, method, source, phase, target and candidate origin, and rejects duplicate or absent results.
Configured states require a real prior extension inventory. A fresh report cannot be relabelled as
a configured pass. Every required cell needs its own positive assertions, not an aggregate job exit.

## Known refusals

`scripts/upgrade-matrix-refusals.mjs` binds each listed coordinate and source range to a public issue,
command exit, complete refusal transcript and failed-assertion set. Only typed fixture identifiers may
vary. Source, artifact, safety and cleanup guards run before matching. Unknown refusals, changed text,
extra failures and listed cells that turn green fail the summary. A green listed cell requires retiring
the entry. Raw reports stay failed. The census reports expected refusals separately from genuine
upgrade passes, with separate summary acceptance and full upgrade acceptance.

The original 40 required cells have no active known refusal on current releases. The two killed-updater cells require their own evidence. The standalone consent entry
for [#6802](https://github.com/Cotal-AI/Cotal/issues/6802) is retired now that the staged updater
preserves a running standalone Manager's loaded execution generation across the update. The container
entry names [#6785](https://github.com/Cotal-AI/Cotal/issues/6785) and applies only to source 0.164.6;
source 0.164.7 and later must pass. The recovery entry names [#6747](https://github.com/Cotal-AI/Cotal/issues/6747)
and is capped at `fixedIn: "0.164.8"`.
Entries with no released fix use `fixedIn: null`. Set the cutoff only when a release carries the fix,
then remove stale entries when their listed source turns green. A packed target fix does not change
which installed source executes the first update attempt.

## Run a published cell

Use Node >= 22.10. Native service and agent cells require a disposable hosted runner. On a persistent
Linux host the harness refuses them and places other cells in private mode 700 homes under
`/var/tmp/upgrade-matrix-<uid>`, where `<uid>` is the account's numeric user ID. The account must
own that directory and its mode must be 700. Without `--output` or `RUNNER_TEMP`, the harness writes
evidence to `upgrade-evidence` under that directory. It never uses the operator's Cotal state.
Require 20 GiB free before installation or build. Do not run the container fixture on a workstation.

```sh
node scripts/automatic-update-platform-baseline.mjs --list linux
node scripts/automatic-update-platform-baseline.mjs --source <source-version> --layout npm --state configured --method self --expected-target <version> --output ./upgrade-evidence
node scripts/automatic-update-platform-baseline.mjs --summary ./upgrade-evidence
```

Run the aged cell on a disposable Linux account with a real systemd user manager, a private
`TMPDIR`, Node 24, NATS Server on `PATH`, and built dependencies for `@cotal-ai/auth`:

```sh
node --import tsx scripts/automatic-update-platform-baseline.mjs --state aged-state --real-systemd true --source 0.192.0 --expected-target 0.195.0 --output ./aged-evidence
```

For a version PR candidate, pass `--candidate <packed-closure>` and set `--expected-target` to its
version. The cell uses the same isolated registry as other candidate updates.

You can also pass a symlink to the matrix driver in these commands. Leave
`--preserve-symlinks-main` off when the symlink is outside `scripts/`, so Node can resolve the
driver's imports from the script directory.

`--expected-target` freezes public latest at both resolutions. Omit it only for an explicitly
runtime-latest diagnostic. A same-version result is not a version-changing upgrade. Optional shell
completion and pre-existing PATH guidance stay in the transcript, while actual restoration,
unknown outcomes and required repair commands remain red.

Historical diagnostics can pass `--expect-policy-refusal legacy-seat`, `unsupported-scheduler` or
`missing-config` only on their reproduced source, layout, platform and state. These controls retain
the refused or unsupported upgrade result and report policy acceptance separately. The missing-config
control records the 0.160.7 refusal, then reruns the public installer into the original prefix and
checks its target version, seeded connectors, status and recovery state. None of these controls
accepts the newest-version repair hint or turns an unsupported scheduler into upgrade acceptance.

## Pack a candidate

Use the existing guarded packer through the harness, with the complete source-matched native
inputs already assembled:

```sh
node scripts/automatic-update-platform-baseline.mjs --pack ./candidate --version <candidate-version> --source-root <clean-git-root>
node scripts/automatic-update-platform-baseline.mjs --candidate ./candidate --direction B --source <source-version> --layout npm --state configured --method self --expected-target <candidate-version> --output ./upgrade-evidence
```

An explicit source root must be a clean actual Git root. Its own packer is imported. Version-only
rewrites are restored in `finally`; tracked edits and untracked product inputs refuse admission.
Direction B upgrades published source to a newer packed target. Direction A installs a below-public
candidate and takes a newer public version, serving metadata for the installed candidate too.
Never relabel an older archive or patch installed product bytes to manufacture a transition.

## Observe native custody

Mac scheduler transition cells require a stable source at least 0.164.6 and a newer explicit target.
They use `--published-launchd true --launchd-proof transition` for a published target and the same
transition observer for candidate B. Snapshots retain receipt, plist bytes
and digest, loaded job, runner creation identity, completion, exit, job/source retirement and daemon
generation. A terminal success alone does not establish custody cleanup. Unknown custody retains
the service for disposable-runner teardown. Off-before-tick and killed-before-result modes remain
available in the scoped candidate-A diagnostic campaign.

The macOS hosted Manager check installs the stock LaunchAgent into a disposable runner's GUI
domain and hosts a PTY agent in a signed-in test mesh. It records kernel start times for the
daemon, Manager and agent, observes the Manager lease at the broker and exchanges sequenced
messages with the agent during the update. The published-source checks use the released 0.192.0
and 0.193.1 npm packages and let the fixture task finish before verifying the first activation. A
separate retained-source check requires activation with the same Manager and agent processes while
the task is still running, then verifies adoption after launchd restarts a crashed daemon.

The scheduler cells observe automatic-update eligibility for at most 90 seconds after the daemon
answers, on Linux and macOS, before aging any clock or starting the upgrade observation. Readiness
alone does not establish native ownership. The eligibility samples and deadline remain in the report;
a deadline failure remains red and does not become an updater result.

Each candidate cell starts its own registry. After confirmed native removal, it restores unchanged
owned npm configuration before stopping the registry. A changed configuration is retained. Native
Windows baseline probes separately record policy ticks, demand task lifetime and inherited lock
facts. An inherited handle was observed not to retain its owner's LockFileEx lock after owner
death, so that fact is not accepted as a mutator-lifetime barrier. Job-object ordering probes must
report any grant while a descendant lives, without adding a wait that hides the interval.

## Extend a composition

A program importing `matrixCell` may supply an in-process `prepare` callback. After source setup,
it receives the private environment, project, installed package, call recorder and report. It may
return an async disposer, which runs in `finally` before reporting. A prepare failure must clean
anything it started before throwing. This composes stock IdP, broker or remote-user fixtures over
the same updater path; it does not add a second installer harness. Never pass callback text through
CLI arguments. Tests run with `pnpm smoke:upgrade-matrix` in ordinary CI.
