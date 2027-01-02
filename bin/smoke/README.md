# Running the smoke gate

`pnpm smoke:ci` builds the workspace and runs the full gate. CI builds first and calls
`shard.mjs` for its assigned partition. The platform job builds once and disables pnpm's
pre- and post-scripts only for the suite step. Keep platform pre-scripts limited to builds
and put cleanup in the suite itself. Standalone commands such as `pnpm smoke:who-roster`
use pnpm's default pre-scripts to build their dependencies first.

The platform matrix waits for the Windows helpers. Linux and macOS build their own helpers
in the test job. The hosted smoke and package jobs wait for all native builds.

The gate needs the native helpers for every platform assembled into `@cotal-ai/seat` and
`@cotal-ai/workspace` by `scripts/seat-assemble-natives.mjs` and `scripts/workspace-assemble-natives.mjs`.
A one-machine build has only its own, so `smoke:post-publish-install-probe` and
`smoke:seat-installed-dist` fail there. `--offline` does not exclude them.

Both serial and pooled suites invoke pnpm with `--silent`. Dependency verification still runs,
but pnpm's own progress banners stay out of the output graded as test cells. Suite output and
nonzero exit status remain part of the result. The legacy per-row sentinel format is unchanged.
`pnpm smoke:shard-launcher:live` checks this with a locked registry fixture and real pnpm pre-run
installation. It needs registry access and runs on Linux. Run shard tests on an isolated CI host
or in a PID namespace: the shard's initial orphan-process sweep is not limited to its own suite.

## Live broker suites

`pnpm smoke:local-write-quota` drives the built CLI with native quota errors injected at
directory creation and filesystem publication. It checks saved prepared records and retry,
and keeps missing-path errors separate from quota failures. It needs Linux and `strace` on
PATH and reports a skip otherwise.
It retains its private fixtures and syscall traces under the temporary directory it prints.

The Linux live job runs `smoke:no-manager-credential-warning:live` with its usual NATS 2.12.12
binary. `smoke:broker-logging:live` requires NATS 2.15.1 and receives a separately downloaded,
checksum-verified binary through `COTAL_BROKER_LOG_NATS`. This does not replace the broker on
PATH for other suites. To run the logging suite locally, set that variable to the absolute path
of a NATS 2.15.1 binary after building the workspace.

## Fixture registry homes

`pnpm smoke:fixture-space-home` checks the desktop space helper with a real loopback broker,
auth and delivery. The caller selects its machine home before entering the helper. A mismatch
with `machineHome` refuses before creating fixture state. The check covers a private override
and the platform default under a private home, without starting a manager or native service.

`prepareUpdateParticipant` selects its supplied private `COTAL_HOME` until its close callback
restores the previous environment. Its standalone smoke selects a private home before its own
registry calls and keeps temporary files under `TMPDIR`.

## Daemon entry checks

After building the workspace and the platform's daemon host primitives, run
`pnpm smoke:daemon-install-native`. It checks native service definitions and starts the built
native-service entry and ordinary CLI in separate private profiles. It never installs a host
service. The entry checks retain their private fixtures and print the path; use a short `TMPDIR`
so temporary Unix bind sockets fit the platform's path limit.

## Inventory command resolution

The inventory uses one reader for direct `pnpm [run] smoke:*` commands and package-filtered
commands using `-F` or `--filter`, including quoted selectors and `--filter=<package>`. A filtered
smoke target must exist in its package; it does not make a same-named root script reachable.
Build-only filtered commands do not name smoke targets. `pnpm smoke:gate-invocations` checks these
cases against isolated manifests without executing the audited scripts.

## Hosted list

The `smoke` job of the CI workflow runs the suites in `hosted-suites.txt`, in one job and without
shards: checks of the repository and suites that need a clean machine. The whole gate takes hours,
so no hosted job of that workflow runs it. Run the gate on an isolated test machine with
`pnpm smoke:ci`, and set `BASE` and `HEAD` to the two commits `smoke:ci-suites-freeze` compares.
`smoke:gate-inventory` counts a suite as reached when a list or a workflow names it, so it does not
say which machine runs it.

The workflow checks the lists itself, so an edit of a list cannot drop the check: `unit` runs
`smoke:ci-suites-freeze`, and `smoke` runs `smoke:ci-suites` before it uses the list.

A new suite goes into `ci-suites.d/`. Add it to the hosted list too only when it is one of the two kinds
above. `pnpm smoke:ci-suites` checks that every suite of the hosted list is in the gate, named once and
not one the runner skips by policy.

## Shard assignment

`node bin/smoke/shard.mjs <i> <n>` runs one of `n` parts of the whole gate, as the Windows workflow does.
`ci-suite-costs.json` records each suite's measured CI duration and pins it to a shard. A suite
with no entry keeps its old rule: its index in the frozen `ci-suites.txt`, or a hash of its name
for a fragment. Pins apply only under the shard count the table records.

Once a suite is pinned, only an edit to the table moves it. A new suite has no cost yet, so it
lands on its hash shard unless the same change pins it. When the shards drift apart, download the
logs of the four `smoke` jobs of the Windows workflow and rebalance:

```bash
gh api repos/Cotal-AI/Cotal/actions/jobs/<job-id>/logs > shard-0.log   # one per Windows shard job
node bin/smoke/rebalance-shards.mjs shard-*.log
```

The script takes each suite's median duration across the logs. While the heaviest shard holds a
suite smaller than its gap to the lightest shard, it moves the suite closest to half that gap.
Commit the table. A shard stops at its first failing suite, so its log measures only the suites
before that one. The others keep their recorded cost or get an estimate. The script refuses the log
of the hosted `smoke` job, which times the short list only.

## Pooled suites

On Linux, the runner can first overlap `smoke:attach-stdin`, `smoke:opencode` and
`smoke:delivery-starvation` when at least two of them belong to the partition and the worker
budget allows it. The default uses up to three workers and leaves at least one CPU outside
that budget when more than one is available.
Other suites, including `smoke:attach-reconnect`, run serially after the pool.

Set `SMOKE_CI_JOBS=1` to retain the original serial order. Values from 1 to 3 are accepted;
other values throw. Other platforms use serial execution. A caller-pinned `COTAL_HOME`
or `COTAL_SEAT_ROOT` also keeps execution serial so the runner does not replace that pin.
Requesting multiple workers with either restriction throws and names the restriction.

Each pooled suite receives private home, configuration, cache, custody and temporary
paths. Its broker scope, custodian marker and process group are separate from its
siblings. The caller's effective Corepack cache is retained. Other environment values,
including test pins and budgets, remain inherited.

This is not a filesystem or network sandbox. The cohort is a reviewed set of suites
that use their own state and loopback brokers. Admission of another suite requires
checking its resource use and exercising it with the cohort. Matching a script path
alone does not establish isolation of its imports.

Within the pool, output is retained per suite and printed in declared order, with progress
notices while it runs. Each suite has a 32 MiB output limit. Nonzero exits, invalid sentinels
and output overflow stop admission and stop in-flight siblings. Their reports distinguish
stopped work from suites that never ran.
SIGINT, SIGTERM and SIGHUP also stop the pool and return a nonzero status. The starvation
suite stops its detached daemon groups on exit and on those signals, including paused groups.
Broker and custodian leaks remain failures. Existing suite watchdogs and the CI job timeout
remain in force.

## Native dashboard journey

`pnpm smoke:dogfood:live` installs the real web extension and starts its service on an owned
static-auth mesh. It reads the private bootstrap file and checks the bound host and port directly,
without extracting the retired legacy writer into a VM. The journey also verifies that a running
saved service blocks `down`, leaves the service and broker alive, and names the explicit service
stop required before stack shutdown. It does not test a browser's cookie enforcement.

## Platform skips

A suite that cannot run on the current platform ends through `skipSuite(reason)` from
`@cotal-ai/smoke-kit`, which prints `COTAL_SMOKE_SENTINEL skipped=<reason>` and exits 0. The
shard adds no cell for it, counts it as skipped in the completion line, and lists each skipped
suite with its reason under that line. A skip that printed a cell count would be reported as a
covered pass.
`skipSuite` throws when the reason would not read back as that one skip line, such as a reason
with a line break. Structured count and skip records take precedence over legacy tallies,
regardless of their position. The last structured record wins; without one, the last legacy
tally wins. Per-row counting is used only when neither is present.

Serial and pooled runners refuse a tally followed by more assertion-result rows unless a later
final tally covers them. These rows are indented check/cross marks, TAP `ok`/`not ok` lines and
`FAIL` rows. An unindented check mark in a product notice is not an assertion record. Diagnostic
output after the tally is allowed. This checks premature tally acceptance, not omitted assertions,
assertions that print no result row, or unmarked output.

## Shared hosts

`pnpm smoke:up-stack:live` checks that `up` moves off the default address when it is taken. With
127.0.0.1:4222 free, it starts an open broker there for a few seconds, and any client on the host
can join it. On a host other stacks share, set `COTAL_SMOKE_SHARED_HOST=1`: those cells then skip
and print why.

`pnpm smoke:orphan-seat-succession` keeps its manager hosts and detached seats inside a
recorded private sandbox. It records each seat at spawn, including seats created after manager
readiness, and waits for the successor to launch before normal teardown. On Linux the smoke-kit
watchdog removes remaining sandbox processes when the suite exits, including after a signal.
The predecessor stays alive during the succession assertions; this cleanup is test ownership,
not a change to production orphan custody.

## Failure reports

Pass caught values directly as a separate console argument, such as `console.error(prefix, e)`.
Reading `.stack` or `.message` assumes an Error and can replace a null or undefined failure with
a logging exception. Node prints an Error with its stack and preserves other thrown values.
`pnpm smoke:scenario-diagnostics` executes the 35 reported catch logging statements in isolated
Node children with Error, string, null and undefined inputs. It checks diagnostic behavior only;
it does not run those scenarios or establish their teardown and exit-status behavior.

A shard stops at its first failing suite. It names that suite, lists the planned suites that
never started, and prints how many of its planned suites started. Under GitHub Actions it also
emits an error annotation with the failing suite and that count. The platform jobs run the
separate `platform-suites.txt` inventory through the same runner. Those steps do not use
`continue-on-error`: a failing shard fails its job.

`pnpm smoke:ci:offline` keeps its existing live-suite exclusions and reports them. It is
not the full gate or a replacement name for a smaller testing tier.

`node bin/smoke/shard.mjs <i> <n> --keep-going` runs every planned suite of the shard even after a
red one, then prints one block listing each failed suite with its reason, and the totals. The
banner says KEEP-GOING and the exit status is 20 when any suite failed, so a run that read the
whole list is never mistaken for the stop-at-first-red gate. It combines with `--offline`.

## Workspace commands

`pnpm smoke:presence-render-census` puts each synthetic probe in a fresh private temporary
directory under the scanned source roots and removes only that directory. Selected-probe mode
uses the same ownership rule. Probe inputs are test scratch, not CLI source to commit or publish;
the full suite checks that an existing file at the old fixed probe name survives both modes.

Honest-text smoke proofs must cite a unique output assertion with reviewed coverage of the
entry's module in `packages/workspace/smoke/presence-render-proofs.ts`. Review the assertion's
rendered route or shared renderer before adding a binding. Importing a module does not prove
that an assertion reads its output. `pnpm smoke:presence-render-proofs` checks all manifest
smoke proofs and rejects unrelated assertions without creating source probes. It does not run
the cited suites or replace the AST census.

`pnpm smoke:required-arg-seam --census` prints the actual classified call sites. Review each
added or removed site before updating its count in `required-arg-sites.json`. The census
derives the total and smoke counts from the reviewed file counts.
The per-file counts detect a hidden site replaced by a call in another file, but not a
replacement within one file. Each built Hermes sidecar adds the reviewed non-smoke calls
from `extensions/connector-core/src/manager-call.ts` to the expected total.

Use the repository's pinned pnpm version. Recursive package tasks start when their
own declared prerequisites finish, within pnpm's worker limit. They need not wait
for unrelated packages in the same dependency group. Nested test workers have
separate budgets; the package limit is not a limit on every child process.

Declare test imports from another workspace package as development dependencies.
This keeps a test that rebuilds a bundle ahead of dependent tests that import it.
Do not discard dependency ordering to increase concurrency.

`pnpm typecheck` builds before checking source and smoke types. `pnpm build` runs
the declared package builds. Build a fresh checkout before running `pnpm test`;
some package tests also rebuild their own outputs.

`pnpm test` includes deterministic unit checks and integration checks using files,
sockets, processes, PTYs, native modules and bundles. It needs no `nats-server` on
PATH. Broker-backed suites belong in `smoke:ci`, with root scripts and CI fragments.
Both the Linux smoke job and the Windows shards install the broker first.

## Packing seat from a checkout

`pnpm build` compiles the `@cotal-ai/seat` helper for the host arch only, and seat's `prepack`
refuses a tree without both `linux-x64` and `linux-arm64`. A suite that packs the closure from a
checkout, such as `smoke:seed-tarball:live`, packs seat from a clone in its own temporary root and
writes a 20-byte ELF header there for each arch the host build did not make. It never writes
`packages/seat/build/Release`, where a stand-in helper would ship on a later real pack.
