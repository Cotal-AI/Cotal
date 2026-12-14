/**
 * Every `smoke:*` script must be RUN by something, or be listed here with a reason.
 *
 * This exists because the same defect kept arriving by different routes: a suite that proves
 * something real, is never executed by any automated path, and therefore proves nothing until
 * somebody runs it by hand. `smoke:manager-coexist` was the case that finally got it named — it
 * existed, passed 4/0, and had never been in `smoke:ci`. It was found by accident.
 *
 * A one-off diff someone remembers to run has exactly the failure mode it is checking for, so the
 * inventory is a gated suite: anything ungated and not on {@link UNGATED} fails here, immediately,
 * in the same run that added it.
 *
 * WHAT THIS DOES NOT CATCH, so nobody mistakes it for full coverage: a suite can be gated and still
 * prove nothing. `smoke:sibling-mint-fence` and `smoke:secret-store-seam` sat inside `smoke:ci`
 * while dying in their own setup on a stale `serverConfig` signature — present, named after the
 * thing they claimed to prove, and vacuous. This checks that a suite is REACHED, never that it
 * asserts anything once reached. The two halves need different instruments.
 *
 * Run: pnpm smoke:gate-inventory
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readCiSuites, ciChainBody } from "./ci-suites.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Suites deliberately not run by any automated path, each with the reason it is excluded.
 *
 * BE HONEST ABOUT WHAT THIS LIST IS. The entries below were the state of the repo when this check
 * was introduced; they are GRANDFATHERED DEBT, not forty-two individually justified decisions. The
 * reasons are grouped by inspection and several deserve a closer look than they have had. Recording
 * them as inventory is the point: the set stops growing silently, and shrinking it is ordinary work
 * against a written list rather than an archaeology exercise.
 *
 * ADDING A LINE HERE IS A DECISION, NOT A FIX. If a suite proves shipped behaviour, gate it.
 *
 * TWO KINDS OF EXCLUSION LIVE HERE AND THEY ARE NOT THE SAME KIND OF THING.
 *
 *   A STANDING DECISION - "no CI runner has this tooling", "this needs a real broker and an
 *   install tree". Nothing is expected to change. The entry is permanent and correct.
 *
 *   DEBT WITH A FUSE - "this suite is red" or "this suite is flaky". Something IS wrong, someone
 *   is expected to fix it, and the entry is supposed to disappear.
 *
 * Until now both were written the same way: a key and a sentence. So a red suite parked here was
 * indistinguishable from one that legitimately does not belong in CI, and the list could not tell
 * you how much debt it was carrying. That is how `smoke:auth` sat here for six weeks with its
 * cause correctly diagnosed in its own reason string - the note was accurate, and nothing counted
 * it or expected it to end.
 *
 * So the second kind carries a {@link BROKEN} prefix and is counted separately, the way UNTRIAGED
 * already is. The count is not a failure and is not enforced: it is a number that is supposed to
 * go down, printed where the person adding the next entry will see it.
 */

/** Reason prefix for the debt-with-a-fuse class: the suite is red, flaky, or otherwise not
 *  working, and the entry is expected to be removed once it is fixed. Distinct from a standing
 *  decision, which needs no fuse and is written as a plain reason. */
const BROKEN = "BROKEN:";

type UngatedExemption = { reason: string; recheckBy: string };
// 26 → 25: `smoke:delivery-broker-coupling` left the untriaged set by being gated, not by being
// re-explained. It had been exempt as debt while silently grading nothing, the daemon it spawned
// refused at startup, and the refusal satisfied its own "exits when the broker is gone" assertion.
// 25 → 15: the whole remaining untriaged set went the same way on 2026-10-01, ten suites run and
// then gated. What is left is standing decisions plus the five BROKEN backup suites below.
// 15 → 16 on 2026-10-19: the Claude plugin refresh suite drives a real claude CLI, as the user-mode
// manifest suite does.
// 16 → 17 on 2026-11-01: the auth-oracle-order suite takes an installed npm prefix and an evidence
// directory as arguments, which no CI job supplies.
// The personal Codex native suite also needs an installed Codex CLI; its model is local and scripted.
// The personal Codex local-mesh suite needs the same Codex CLI.
// 20 → 21 on 2026-11-13: the deleted-manager-entry fixture runs a self-contained installed cotal-ai
// directory and an approved nats-server named by two variables, which no CI job supplies.
// 21 → 22 on 2026-11-17: the seed-child suite takes two packed closures and a new private root as
// arguments, which no CI job supplies.
// 22 → 23 on 2026-11-17: the retained-reads suite takes three packed closures and a new private root.
// 23 → 24 on 2026-11-20: the Claude permission prompts suite drives a real, signed-in claude CLI.
// 24 → 25 on 2026-11-23: the Claude command mod cells need Claude Code 2.1.330 for `claude plugin
// test`, until a CI step installs it.
// 25 → 26 on 2026-11-24: the first-command live suite drives the real harnesses on PATH under the
// operator's own Claude, OpenCode, pi and Codex logins.
// 26 → 27 on 2026-11-24: the Claude effort suite reads its catalog from a real, signed-in claude CLI.
// 27 → 28 on 2026-11-30: the live conformance suite drives every installed harness CLI.
// 28 → 24 on 2026-12-01: backup-usermode, backup-perms, backup-conservation and manager-singleton were
// run alone in a private home, passed, and were gated through `ci-suites.d` fragments.
// 25 → 34 on 2026-12-05: nine suites that need an installed harness CLI, a uv, or a vendor API key
// file joined the list; the fixture arms of the same forks and saved sessions were gated instead.
// 34 → 35 on 2026-12-05: the Linux updater timeout suite starts real transient systemd user units and
// refuses to run without --real-systemd, which no CI job passes.
// 35 → 34 on 2026-12-06: a live suite that called a vendor API left with the package it tested.
// 34 → 35 on 2026-12-10: the chat install-lock wait suite is a red reproduction, held out of the gate
// until chat stops waiting on the installation before it opens.
// 35 → 36 on 2026-12-10: the unstarted-update suite had no script, so nothing ran it; it has one now
// and is held out until it is run alone and gated.
// 36 → 35 on 2026-12-11: the chat install-lock wait suite passed alone (13 of 13 in 166 s) once chat,
// send, join and invoke stopped waiting on the installation, and is gated through a fragment.
// 35 → 36 on 2026-12-11: the chat catalog sync wait suite is a red reproduction, held out of the gate
// until a chat to a local mesh stops waiting on the space catalog sync.
// 36 → 35 on 2026-12-11: the chat catalog sync wait suite passes once a command aimed at a local mesh
// skips the catalog refresh, and is gated through a fragment.
// 35 → 36 on 2026-12-11: the lock wake suite is a red reproduction, held out of the gate until a lock
// wait no longer spends its budget while the computer sleeps.
// 36 → 38 on 2026-12-11: the installation, extension and daemon lock wake suites are red reproductions,
// held out of the gate until those waits count only the time they spent waiting.
// 38 → 35 on 2026-12-11: the three lock wake suites pass once every one of those waits counts only the
// time it spent waiting, and are gated through `ci-suites.d` fragments.
// 35 → 36 on 2026-12-11: the interrupted-run lock wake suite is a red reproduction, held out of the gate
// until that lock judges its holder by whether the holder still runs, not by the age of its file.
// 36 → 35 on 2026-12-11: the interrupted-run lock wake suite passes once that lock is removed only for a
// holder that no longer runs, and is gated through a fragment.
// 35 → 36 on 2026-12-11: the hosted Manager supervisor suite starts a throwaway user service and real
// transient Manager units under the runner's systemd user manager, which no CI job provides.
// 36 → 37 on 2026-12-11: the chat open after wake suite is a red reproduction, held out of the gate
// until a chat whose control instrument expired before it was sent issues one fresh instrument.
// 37 → 36 on 2026-12-11: the chat open after wake suite passes once such an open issues one fresh
// instrument and sends its request once, and is gated through a fragment.
// 36 → 37 on 2026-12-11: the chat issuance after wake suite is a red reproduction, held out of the
// gate until a chat open whose instrument issuance refused its generation before writing anything
// issues one fresh instrument.
// 37 → 36 on 2026-12-11: the chat issuance after wake suite passes once such an open issues one fresh
// instrument within its shared budget, and is gated through a fragment.
// 36 → 37 on 2026-12-11: the models missing-application suite is a red reproduction, held out of the
// gate until an application that is not installed no longer makes `cotal models` partial.
// 37 → 36 on 2026-12-11: the models missing-application suite passes once an application whose program
// is not on PATH reads as unavailable, and is gated through a fragment.
// 36 → 37 on 2026-12-11: the supervisor worker environment suite is a red reproduction, held out of the
// gate until a daemon worker started by the real serve entry reads its hosted Manager launch pins.
// 37 → 38 on 2026-12-11: the concurrent Manager launch suite is a red reproduction, held out of the gate
// until two hosted Manager starts at the same moment both launch.
// 38 → 36 on 2026-12-11: the supervisor worker environment and concurrent Manager launch suites pass
// once a rolling worker reads its launch pins and a synchronous launch releases the admission, and are
// gated through fragments.
// 36 → 37 on 2026-12-11: the refused rollback suite is a red reproduction, held out of the gate until a
// hosted Manager that refused one rollback is still observed by later health checks.
// 37 → 38 on 2026-12-11: the refused rollback pending suite is a red reproduction, held out of the gate
// until one refused rollback no longer leaves the whole service in a pending transition.
// 38 → 39 on 2026-12-11: the lost rollback suite is a red reproduction, held out of the gate until a
// hosted Manager whose rollback was lost is rolled back by a later health check.
// 39 → 40 on 2026-12-11: the rollback retry suite is a red reproduction, held out of the gate until a lost
// rollback is retried on its own schedule and only an update's transition blocks other spaces.
// 40 → 36 on 2026-12-11: the refused abort, refused rollback, lost abort and rollback retry suites pass
// once an unconfirmed rollback is retried on its own backoff and health checks read under a pending
// transition, and are gated through fragments.
// 36 → 37 on 2026-12-12: the rollback settlement suite is a red reproduction, held out of the gate until
// a kept rollback ends with its Manager's exit and an ended owner's rollback stays service-wide until
// it is confirmed.
// 37 → 36 on 2026-12-12: the rollback settlement suite passes once a Manager's exit ends its kept
// rollback and a prepared restart holds starts until its last owner releases it or ends, and is gated
// through a fragment.
// 36 → 38 on 2026-12-12: the running timer and update limits freeze suites are red reproductions, held out
// of the gate until the update's time limits count only the time the update ran.
// 38 → 36 on 2026-12-12: the running timer and update limits freeze suites pass once those limits count a
// pause for at most two seconds, and are gated through fragments.
// 36 → 37 on 2026-12-12: the update waits freeze suite is a red reproduction, held out of the gate until the
// pre-install check and the daemon client's reply wait count only the time the update ran.
// 37 → 36 on 2026-12-12: the update waits freeze suite passes once those waits count a pause for at most two
// seconds, and is gated through a fragment.
// 36 → 37 on 2026-12-12: the Claude held chat suite is a red reproduction, held out of the gate until the
// plugin's hooks module keeps a conversation under an app host held with no model turn.
// 37 → 36 on 2026-12-12: the Claude held chat suite passes once the hooks module starts and renews the
// hold, and is gated through a fragment.
// 36 → 37 on 2026-12-12: the automatic update hand-off time limit suite is a red reproduction, held out of the gate until the macOS
// and Windows hand-off jobs have a time limit and a deadline the daemon settles by.
// 37 → 36 on 2026-12-13: the automatic update hand-off time limit suite passes once both jobs end at the
// hand-off limit and the daemon settles a stale hand-off as a counted failure, and is gated through a fragment.
// 36 → 37 on 2026-12-13: the describe republish suite is a red reproduction, held out of the gate until
// an unanswered describe backs off between its re-publishes.
// 37 → 36 on 2026-12-13: the describe republish suite passes once the gap between re-publishes doubles
// from 250 ms to 2 s, and is gated through a fragment.
// 36 → 37 on 2026-12-13: the opencode models and launch environment suite is a red reproduction, held out of the gate until
// the model listing builds its environment the way the launch does.
// 37 → 36 on 2026-12-13: the opencode models and launch environment suite passes once the model listing is read with the
// environment a seat is launched with, and is gated through a fragment.
// 36 → 37 on 2026-12-13: the enable during back-off suite is held out of the gate until two runs of it are
// green, and is then gated through a fragment.
// 37 → 36 on 2026-12-13: the enable during back-off suite passed twice at the head that carries its fix, and is
// gated through a fragment.
// 36 on 2026-12-13: the models-during-boot suite was gated through a fragment when it landed with its fix.
// 36 → 37 on 2026-12-13: the damaged update record suite is a red reproduction, held out of the gate until a damaged update recovery
// record is read by one bounded classification and every discretionary write waits for it.
// 37 → 36 on 2026-12-13: the damaged update record suite has no failing cell and no cell that is not reached once the admission cell grades the
// largest admission the pre-install receipt can carry, and is gated through a fragment.
// 36 → 37 on 2026-12-13: the failed worker swap suite is a red reproduction, held out of the gate until a
// swap that fails leaves the old worker fenced until it has answered, and reports the failure that began it.
// 37 → 36 on 2026-12-14: the failed worker swap suite read 41 of 41 at the head that carries its fix, and is gated through a fragment.
// 36 → 37 on 2026-12-13: the turn readiness suite is a red reproduction, held out of the gate until a seat whose harness has not
// said hello shows no agentEndpoint, and shows its card once when the harness has spoken or the wait has ended.
// 37 → 38 on 2026-12-13: the Claude command awaiting suite is a red reproduction held out of the gate with it, until the command feed says
// whether its mod is still expected to say hello.
// 38 → 36 on 2026-12-14: the turn readiness suite and the Claude command awaiting suite read green at the commit that carries their fix,
// and are gated through fragments.
// 36 → 37 on 2026-12-13: the ACP await-served suite is a red reproduction, held out of the gate until a model switch and a seat
// setting wait a bounded time for a seat's card before they read it.
// 37 → 36 on 2026-12-14: the ACP await-served suite read 8 of 8 at the head that carries its fix, and is gated through a fragment.
// 36 → 39 on 2026-12-14: the hosted custody scope suite starts real systemd user scopes and runs only on a
// disposable hosted runner, which no CI job provides. The seat record overwrite and seats-outside-custody
// suites are held out until a measured pass at this branch's head moves them to fragments.
// 39 → 40 on 2026-12-14: the retained-manager refusal suite is a red reproduction, held out of the gate until
// retained-agent validation answers closed typed refusals instead of collapsing every denial into one sentence.
// 40 → 41 on 2026-12-14: the revoke tombstone suite is a red reproduction, held out of the gate until
// managed-agent revoke writes a create-only tombstone in the ledger transaction and validation reads it.
// 41 → 40 on 2026-12-14: the retained-manager refusal suite passes its three typed-refusal cells (retired,
// superseded, unknown-lifecycle) and untyped invariants, and is gated through a fragment.
// 40 → 39 on 2026-12-14: the revoke tombstone suite passes all six cells once managed-agent revoke writes a
// create-only tombstone and retained validation reads it, and is gated through a fragment.
// 39 → 40 on 2026-12-14: the hosted custody long-home suite reads the login's user service manager, which no CI job
// provides.
// 40 → 38 on 2026-12-14: the seat record overwrite suite read 4 of 4 and the seats-outside-custody suite 5 of 5 at
// the head that carries them, and both are gated through fragments.
const EXPECTED_EXEMPTIONS = 38;
// Reviewed 2026-12-01, when every date below fell due and reddened this gate. The entries written with
// `standing` each name a tool, a login or an argument that no CI job supplies: the workflows install
// no codex, pi, orca, jcode, opencode or hermes CLI and hold no model login, and none passes an
// installed prefix or packed closures to a suite. Those facts are unchanged, so they are re-dated.
const standing = (reason: string): UngatedExemption => ({ reason, recheckBy: "2027-01-15" });
/** An entry whose stated reason this review could not confirm, on a short date: it is run by then and
 *  either gated through a `ci-suites.d` fragment or given a reason that was measured. */
// Reviewed 2026-12-08, the date these fell due. `smoke:down-manifest-usermode:live` was run with a
// Claude Code CLI on PATH and is red, so it moved to a BROKEN entry of its own. `smoke:seed-tarball:live`
// was not rerun: it needs a machine with no other Manager visible, and none was free that day.
const rerunOwed = (reason: string): UngatedExemption => ({ reason, recheckBy: "2026-12-15" });

const UNGATED: Record<string, UngatedExemption> = {
  // Need external tooling no CI runner has.
  "smoke:orca:live": standing("drives the public orca CLI"),
  "smoke:orca-e2e:live": standing("drives the public orca CLI"), "smoke:pi": standing("needs a pi install"), "smoke:codex-live": standing("needs a logged-in codex CLI"),
  "smoke:codex-tui-live": standing("needs a codex TUI session"),
  "smoke:personal-codex-native:live": standing("needs an installed codex CLI with native plugins and thread queue APIs; uses an isolated home and a local scripted model"),
  "smoke:personal-codex-local:live": standing("needs an installed codex CLI with native plugins and thread queue APIs; uses an isolated home, local meshes and a local scripted model"),
  "smoke:jcode-live": standing("needs an installed, authenticated jcode CLI (COTAL_E2E_JCODE=1)"),
  "smoke:opencode2-idle:live": standing("needs a qualified OpenCode CLI; uses a private mesh and loopback model"),
  "smoke:opencode2-saved-sessions": standing("needs a qualified OpenCode CLI (COTAL_OPENCODE_BIN) and its background service; uses a private home and a local mock model"),
  "smoke:claude-live-fork-host": standing("drives two real claude CLIs (COTAL_CLAUDE_FORK_BIN) in terminals on a local broker with a mock Messages endpoint; the fixture arm is gated as smoke:claude-live-fork"),
  "smoke:codex-live-fork": standing("drives the installed codex app-server (COTAL_CODEX_FORK_BIN) against a mock Responses endpoint; the saved-session arm is gated as smoke:codex-saved-sessions"),
  "smoke:codex-live-fork-host": standing("drives two real codex hosts (COTAL_CODEX_FORK_BIN) on a local broker against a mock Responses endpoint"),
  "smoke:hermes-live-fork-host": standing("drives two real Hermes gateways through an installed uv (COTAL_HERMES_FORK_UV) on a local broker; the fixture arm is gated as smoke:hermes-live-fork"),
  "smoke:jcode-live-fork-host": standing("drives two real jcode seats (COTAL_JCODE_FORK_BIN) on a local broker with a mock provider; the fixture arm is gated as smoke:jcode-live-fork"),
  "smoke:jcode-saved-sessions-live": standing("drives an installed jcode (COTAL_JCODE_FORK_BIN) against a mock model; the fixture arm is gated as smoke:jcode-saved-sessions"),
  "smoke:pi-live-fork-host": standing("drives two real pi seats (COTAL_PI_FORK_BIN) in terminals on a local broker with a mock provider; the fixture arm is gated as smoke:pi-live-fork"),
  "smoke:down-manifest-usermode:live": { reason: BROKEN + " run on 2026-12-08 with Claude Code 2.1.332 on PATH, not signed in: `spawn --detach` is refused because the fixture declares no cotal server in Claude's configuration, and the steps after it fail with it (#12657); it boots a real claude connector child, so a claude CLI must be on PATH, which the CI live job supplies for its smoke:claude-presence:live step only", recheckBy: "2026-12-22" },
  "smoke:claude-plugin-refresh:live": standing("drives the real claude CLI on PATH against a scratch Claude config"),
  "smoke:claude-registration-home:live": standing("drives the real claude CLI against isolated profiles and Cotal homes"),
  "smoke:manager-hosted-custody-scope:live": standing("starts real systemd user scopes, so it runs only under a real user service manager on a disposable hosted runner, which no CI job provides"),
  "smoke:manager-hosted-custody-long-home": standing("reads this login's user service manager to show a hosted Manager starts a seat whose socket path would be 109 bytes in its own process, which no CI job provides"),
  "smoke:claude-command-mod": { reason: BROKEN + " run on 2026-12-08 with Claude Code 2.1.330 and with 2.1.332 on PATH: 80 of 83 cells pass and three steer cells fail (#12656); it needs a Claude Code CLI on PATH for `claude plugin test`, which no CI job installs for it", recheckBy: "2026-12-22" },
  "smoke:first-command:live": standing("drives the real claude, opencode, pi and codex CLIs on PATH with the operator's own logins; the broker-free arms are gated as smoke:first-command and smoke:command-catalogs"),
  "smoke:live-conformance:live": standing("drives every installed harness CLI (codex, opencode, pi, hermes, claude, jcode) through real seats; run by packages/workspace/smoke/live-conformance/run.sh on a machine that has them"),
  "smoke:claude-permission-prompts:live": standing("drives a real claude CLI under a PTY with the operator's Claude login and a model; the offline arm is gated as smoke:claude-permission-prompts"),
  "smoke:claude-effort:live": standing("needs a real claude CLI with the operator's Claude login to read its model catalog; the fixture arms are gated as smoke:claude-models and smoke:claude-launch-model"),
  "smoke:auth-oracle-order:live": standing("takes an installed npm prefix and a new evidence directory as arguments"),
  "smoke:seed-child:live": standing("takes a source pack, a target pack and a new private root as arguments"),
  "smoke:retained-reads:live": standing("takes three normal packed closures and a new private root as arguments"),
  "smoke:manager-unit-supervisor:live": standing("starts a throwaway systemd user service and real transient hosted Manager units, and needs a systemd user manager on cgroup v2 and python3, which no CI job provides"),
  "smoke:auto-update-linux-timeout": standing("starts real transient systemd user units and needs --real-systemd in a disposable account with a systemd user manager"),
  "smoke:deleted-manager-entry": standing("needs an installed cotal-ai directory and an approved nats-server (COTAL_DELETED_MANAGER_INSTALL, COTAL_DELETED_MANAGER_BROKER)"),
  "smoke:backup-restore:live": { reason: "passes every assertion it reaches but ran 3600 s alone in a private home without finishing, still in a scenario that starts a mesh in open mode; the CI smoke shards already carry 42 to 44 of their 60 minutes by their recorded costs", recheckBy: "2027-01-15" },
  "smoke:backup-faults:live": { reason: "passes, in 1289 s alone in a private home; the CI smoke shards already carry 42 to 44 of their 60 minutes by their recorded costs, so it does not fit one", recheckBy: "2027-01-15" },
  // A STANDING DECISION, and only for the REAL-SESSION arm. The same suite is GATED as
  // `smoke:agui-map`, pointed at a fixture DERIVED from a real session by
  // `scripts/redact-claude-session.mjs` (whitelist by construction, identifiers pseudonymised
  // stably, free text collapsed), so every cell runs in CI. This arm names an operator's actual
  // session file, which cannot be committed, and it buys two things the fixture cannot: it sees
  // TODAY's harness rather than a snapshot, so a new `origin.kind` shows up here as a throw before
  // it shows up in production; and it shares no assumption with the redactor, which itself encodes
  // a belief about which fields matter and could be wrong in the same direction as the mapper.
  "smoke:agui-map:real": standing("names an operator's own uncommittable session JSONL (COTAL_AGUI_SESSION); the fixture arm is gated as smoke:agui-map"),
  "smoke:update-unstarted": rerunOwed("had no script until 2026-12-10, so nothing ran it and its last recorded pass is by hand; it runs real built-CLI updates and a live stack, and is gated through a `ci-suites.d` fragment once it passes alone"),
  "smoke:seed-tarball:live": rerunOwed("failed in both runs alone in a private home: the first ran 2501 s and its `update --self` from published 0.183.0 hit the suite's 300 s limit while the machine was loaded, the second ran 1403 s and an `update` refused because another process's Manager was visible; every check before those passed"),
  // `smoke:user-spawn:live` left this list when it was gated: it had thrown at section B1e on a
  // missing explicit `tls` and stopped after 14 of its 66 cells, and being ungated is why nobody
  // heard about it. "Too slow for the gate" was 105 seconds.
  // Untriaged debt. These are the ones that should shrink, and on 2026-10-01 they shrank to none.
  // All ten entries whose reason read only "UNTRIAGED" hit their recheckBy date and reddened this
  // gate. Each was run: attention 14 checks, attention:auth 14, delivery-boot-retry:auth 4/0,
  // delivery-old-manager 5/0, feedback 12 checks, lifecycle-files OK, manager-console OK,
  // plane3-activation:auth 6/0, plane3-gate:auth 3/0, self-serve-join-coverage:auth 17/0. All ten
  // passed, so all ten were GATED through `bin/smoke/ci-suites.d/` fragments rather than
  // re-explained, which is the exit this gate asks for and the one that takes the count down instead
  // of resetting its clock.
};

/**
 * Suites the working plan record cites BY PASS COUNT as proof of shipped behaviour, which nothing
 * runs. This is the worst cell of the table: an ungated suite is merely unverified, but a CITED
 * ungated suite is actively misleading, because a reader of the plan sees "37/37" next to a claim
 * and reasonably concludes something checks it. Nothing does.
 *
 * HAND-MAINTAINED ON PURPOSE. The citations live in the private `.internal` submodule, and a suite
 * in the public gate must not depend on a private one — it would fail for anyone without it, which
 * is a worse defect than the one this catches. So the list is copied here rather than computed, and
 * that is a real limitation: it goes stale silently if the plan adds a citation. Derived
 * 2026-08-09 by intersecting `smoke:*` mentions in the plan record with the unreached set.
 */
const CITED_IN_PLAN = new Set([
  "smoke:auth", "smoke:channel-attention", "smoke:channel-attention:auth", "smoke:channels",
  "smoke:doctor-auth", "smoke:install", "smoke:ledger",
  "smoke:manifest-launch", "smoke:members", "smoke:membership-feed:auth", "smoke:presence-scrub",
  "smoke:start-model", "smoke:static-lifecycle",
  "smoke:user-spawn:live",
]);

const packagePath = join(ROOT, "package.json");
const packageText = readFileSync(packagePath, "utf8");
const packageSource = ts.parseJsonText(packagePath, packageText);

/** JSON.parse silently keeps the final value of a duplicate object key. Walk TypeScript's JSON AST,
 *  which preserves every property, so a duplicate script cannot hide behind the same parsed map the
 *  inventory is auditing. Recurse through every object: the invariant belongs to the manifest, not
 *  only today's `scripts` shape. */
function duplicateObjectKeys(node: ts.Node, path = "$"): string[] {
  if (ts.isArrayLiteralExpression(node))
    return node.elements.flatMap((element, index) => duplicateObjectKeys(element, `${path}[${index}]`));
  if (!ts.isObjectLiteralExpression(node)) return [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name =
      ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)
        ? property.name.text
        : property.name.getText(packageSource);
    const next = `${path}.${name}`;
    if (seen.has(name)) duplicates.push(next);
    else seen.add(name);
    duplicates.push(...duplicateObjectKeys(property.initializer, next));
  }
  return duplicates;
}

const rootExpression = (packageSource.statements[0] as ts.ExpressionStatement | undefined)?.expression;
const duplicatePackageKeys = rootExpression ? duplicateObjectKeys(rootExpression) : [];
const pkg = JSON.parse(packageText) as { scripts: Record<string, string> };
// THE AUDITED SET INCLUDES THE BARE `smoke` SCRIPT. An earlier version filtered on `smoke:` and so
// could not see `"smoke": "tsx packages/core/smoke.ts"` — a real suite that nothing runs, invisible
// to the audit BY CONSTRUCTION. Found by a second, independent derivation, not by this file.
// `smoke:ci` is the gate, not a suite, and `smoke:ci:offline` is the same gate run without its
// live-shaped suites (`bin/smoke/shard.mjs --offline`). Neither is a suite the gate could run, so
// neither is audited; the offline script is named here rather than exempted in UNGATED because an
// exemption is a suite the gate leaves out, and this is the gate leaving suites out.
const GATE_SCRIPTS = new Set(["smoke:ci", "smoke:ci:offline"]);
const all = new Set(Object.keys(pkg.scripts).filter((k) => (k === "smoke" || k.startsWith("smoke:")) && !GATE_SCRIPTS.has(k)));

type SmokeInvocation = { script: string; selector?: string };
const invocationCache = new Map<string, SmokeInvocation[]>();

/** One interpretation for direct and package-filtered pnpm smoke invocations. */
function smokeInvocations(body: string): SmokeInvocation[] {
  const cached = invocationCache.get(body);
  if (cached) return cached;
  const pattern = /\bpnpm\s+(?:(?:-F|--filter)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s+)?(?:run\s+)?(smoke(?::[A-Za-z0-9:_-]+)?)(?![A-Za-z0-9:_/.-])/g;
  const invocations = [...body.matchAll(pattern)].map((match) => {
    const selector = match[1] ?? match[2] ?? match[3];
    return { script: match[4]!, ...(selector === undefined ? {} : { selector }) };
  });
  invocationCache.set(body, invocations);
  return invocations;
}

/** Package-local invocations do not make same-named root scripts reachable. */
function suitesIn(body: string): string[] {
  return smokeInvocations(body).filter((call) => call.selector === undefined).map((call) => call.script);
}

/** The body to GRADE for a script. `smoke:ci` runs a list file rather than naming its suites inline
 *  (`node bin/smoke/shard.mjs 0 1`), so its literal body names nothing and both directions below
 *  would go quiet on 228 suites at once — the reachability walk would call every one of them
 *  ungated, and the resolver would stop checking that any of them exists. Grading the synthesized
 *  chain keeps both directions pointed at the same suites they were pointed at when the chain was a
 *  string; the file is the source. This is the projection of it that the existing checks can read. */
const bodyOf = (name: string): string => (name === "smoke:ci" ? ciChainBody() : pkg.scripts[name] ?? "");

// REACHED MEANS REACHABLE FROM A ROOT THAT ACTUALLY RUNS, transitively — not "mentioned somewhere".
// The two relations agree on today's graph, which is why the weaker one survived: an allowlisted
// UNREACHABLE parent naming a child marks the child reached under "mentioned by", though nothing
// runs either. Roots are what CI actually invokes. `check` is a developer convenience
// chain; no workflow runs it, so it is not a root.
const ROOTS = ["smoke:ci", "test"];
const wfDir = join(ROOT, ".github", "workflows");
const roots = new Set<string>(ROOTS.filter((r) => r in pkg.scripts));
// A workflow can also run a list file through the shard runner (`COTAL_CI_SUITES: <file>` beside
// `node bin/smoke/shard.mjs`), as the platforms job does. Every suite such a list names is a root.
const listFiles = new Set<string>();
for (const f of readdirSync(wfDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
  const text = readFileSync(join(wfDir, f), "utf8");
  for (const s of suitesIn(text)) if (s in pkg.scripts) roots.add(s);
  for (const m of text.matchAll(/\bCOTAL_CI_SUITES\s*[:=]\s*["']?([^\s"']+)/g)) listFiles.add(m[1]);
}
const workflowLists = [...listFiles].sort().map((file) => ({ file, suites: readCiSuites(join(ROOT, file)) as string[] }));
for (const { suites } of workflowLists) for (const s of suites) if (s in pkg.scripts) roots.add(s);

const reached = new Set<string>();
const frontier = [...roots];
while (frontier.length) {
  const cur = frontier.pop() as string;
  if (reached.has(cur)) continue;
  reached.add(cur);
  for (const s of suitesIn(bodyOf(cur))) if (s !== cur && s in pkg.scripts) frontier.push(s);
}

const ungated = [...all].filter((s) => !reached.has(s)).sort();
// A REASON IS TESTED FOR CONTENT, NOT PRESENCE. `s in UNGATED` passed on `""`, so this file could
// print "every ungated suite is listed with a reason" while an entry carried nothing at all. An
// exclusion with a stated reason is a decision; one without is the bug, and a key test cannot tell
// them apart. `UNTRIAGED` is a legitimate value — it is honest debt — but it is counted separately
// below rather than being allowed to read as a justification.
const MIN_REASON = 8;
const unexplained = ungated.filter((s) => !(s in UNGATED) || (UNGATED[s]?.reason ?? "").trim().length < MIN_REASON);
const staleAllowlist = Object.keys(UNGATED).filter((s) => !all.has(s) || reached.has(s)).sort();

const reviewDate = (value: string): string | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
};
const reviewExemptions = (
  entries: Record<string, UngatedExemption>,
  today: string,
): { examined: number; invalid: string[]; expired: string[] } => {
  const invalid: string[] = [];
  const expired: string[] = [];
  for (const [name, entry] of Object.entries(entries)) {
    const date = reviewDate(entry.recheckBy);
    if (date === null) invalid.push(name);
    else if (date < today) expired.push(name);
  }
  return { examined: Object.keys(entries).length, invalid, expired };
};
const today = new Date().toISOString().slice(0, 10);
const exemptionReviews = reviewExemptions(UNGATED, today);
const expiryControl = reviewExemptions({ control: { reason: "control", recheckBy: "2000-01-01" } }, "2026-08-30");

let fail = 0;
console.log(`gate inventory: ${all.size} smoke scripts, ${all.size - ungated.length} reached, ${ungated.length} not run by anything\n`);

if (duplicatePackageKeys.length) {
  fail++;
  console.log(`  ✗ FAIL: root package JSON has ${duplicatePackageKeys.length} duplicate object key(s):`);
  for (const key of duplicatePackageKeys) console.log(`      ${key}`);
  console.log(`    JSON.parse keeps only the last value, so every downstream inventory sees a false unique map.`);
} else {
  console.log(`  ✓ root package JSON has no duplicate object keys`);
}

if (unexplained.length) {
  fail++;
  console.log(`  ✗ FAIL: ${unexplained.length} suite(s) exist but nothing runs them, and they are not in UNGATED:`);
  for (const s of unexplained) console.log(`      ${s}`);
  console.log(`    Gate it in smoke:ci, or add it to UNGATED with the reason it is excluded.`);
} else {
  console.log(`  ✓ every ungated suite is listed with a reason`);
}

console.log(`  exemption freshness examined: ${exemptionReviews.examined} of ${EXPECTED_EXEMPTIONS}`);
if (exemptionReviews.examined !== EXPECTED_EXEMPTIONS) {
  fail++;
  console.log(`  ✗ FAIL: exemption freshness did not examine every UNGATED entry`);
} else if (expiryControl.examined !== 1 || expiryControl.expired.length !== 1) {
  fail++;
  console.log(`  ✗ FAIL: exemption expiry control did not expire its one past-due entry`);
} else if (exemptionReviews.invalid.length || exemptionReviews.expired.length) {
  fail++;
  if (exemptionReviews.invalid.length) {
    console.log(`  ✗ FAIL: ${exemptionReviews.invalid.length} UNGATED exemption(s) have an invalid recheckBy date:`);
    for (const s of exemptionReviews.invalid) console.log(`      ${s}`);
  }
  if (exemptionReviews.expired.length) {
    console.log(`  ✗ FAIL: ${exemptionReviews.expired.length} UNGATED exemption(s) are past their recheckBy date ${today}:`);
    for (const s of exemptionReviews.expired) console.log(`      ${s}`);
    console.log(`    Re-verify the premise, gate the suite, or set a new review date with the decision.`);
  }
} else {
  console.log(`  ✓ all ${exemptionReviews.examined} UNGATED exemptions have a current recheckBy date`);
}

// THE REVERSE DIRECTION, and the gate needs both. Everything above asks "is this script reached?".
// This asks "does this chain entry resolve?" — a composite naming a script that does not exist.
// pnpm fails loudly on it, so it is not silent like the others, but it is the same family and it
// costs nothing to pin: a rename that updates the definition and not the chain, or updates the
// chain and not the definition, breaks the gate at the point of the rename rather than later. It
// came out of a real three-way merge where one side's chain named two scripts the other side had
// renamed away.
// A segment carrying `-F`/`--filter <pkg>` resolves its script in THAT PACKAGE's manifest, so
// `smoke:backup-perms:live` delegating to `smoke:backup:live` is correct even though no root script
// has that name. An earlier version flagged it (a phantom), and the repair SKIPPED every delegating
// segment — which silenced the branch instead of teaching it where to look, so
// `pnpm -F @cotal-ai/core smoke:not-real` produced no finding and passed. A check that cannot
// resolve a target must say so, not say nothing: SKIPPING IS "I COULD NOT CHECK THIS AND KEPT QUIET".
// It now reads the named package's manifest and resolves there; an unreadable or unknown package is
// itself reported rather than exempted.
const workspaceManifest = (pkgName: string): Record<string, string> | null => {
  for (const dir of ["packages", "implementations", "extensions", "bin", "tools"]) {
    const base = join(ROOT, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const pj = join(base, entry, "package.json");
      if (!existsSync(pj)) continue;
      try {
        const d = JSON.parse(readFileSync(pj, "utf8")) as { name?: string; scripts?: Record<string, string> };
        if (d.name === pkgName) return d.scripts ?? {};
      } catch { /* unparseable manifest is reported by the caller, not swallowed here */ }
    }
  }
  return null;
};
const dangling: Array<[string, string]> = [];
for (const name of Object.keys(pkg.scripts))
  for (const { script: target, selector } of smokeInvocations(bodyOf(name))) {
    if (selector !== undefined) {
      const pkgName = selector.replace(/\.\.\.$/, "");
      const scripts = workspaceManifest(pkgName);
      if (scripts === null) dangling.push([name, `${target} (in unresolvable package ${pkgName})`]);
      else if (!(target in scripts)) dangling.push([name, `${target} (absent from ${pkgName})`]);
    } else if (target !== name && !(target in pkg.scripts)) dangling.push([name, target]);
  }
if (dangling.length) {
  fail++;
  console.log(`  ✗ FAIL: ${dangling.length} composite entr(ies) name a script that does not exist:`);
  for (const [host, missing] of dangling) console.log(`      ${host} -> ${missing}`);
} else {
  console.log(`  ✓ every composite entry resolves to a defined script`);
}

// THE CHAIN FILE'S OWN TWO PROPERTIES, neither of which the checks above can see. Resolution is
// covered — `bodyOf` feeds the chain into both directions — but those checks are satisfied by a
// chain of one entry and by a chain that names the same suite twice, and both of those are the
// gate quietly running less than it says. An empty chain is the sharp one: `smoke:ci` would exit 0
// in seconds and every branch would read green.
const chain = readCiSuites() as string[];
const missingChainEntries = chain.filter((suite) => !(suite in pkg.scripts));
const dupes = [...new Set(chain.filter((s, i) => chain.indexOf(s) !== i))].sort();
if (missingChainEntries.length) {
  fail++;
  console.log(`  ✗ FAIL: bin/smoke/ci-suites.txt names ${missingChainEntries.length} missing script(s): ${missingChainEntries.join(", ")}`);
} else if (chain.length < 2) {
  fail++;
  console.log(`  ✗ FAIL: bin/smoke/ci-suites.txt holds ${chain.length} suite(s) — a chain that runs nothing exits 0`);
} else if (dupes.length) {
  fail++;
  console.log(`  ✗ FAIL: bin/smoke/ci-suites.txt names ${dupes.length} suite(s) twice: ${dupes.join(", ")}`);
  console.log(`    A duplicate costs a full run of that suite and hides which copy a merge added.`);
} else {
  console.log(`  ✓ the smoke:ci chain file holds ${chain.length} suites, no duplicates`);
}

// A list a workflow runs is a chain too, so a name it holds must be a defined script.
for (const { file, suites } of workflowLists) {
  const missing = suites.filter((suite) => !(suite in pkg.scripts));
  if (missing.length) {
    fail++;
    console.log(`  ✗ FAIL: ${file}, which a workflow runs, names ${missing.length} missing script(s): ${missing.join(", ")}`);
  } else {
    console.log(`  ✓ ${file}, which a workflow runs, names ${suites.length} defined script(s)`);
  }
}

// An allowlist that outlives its entries rots into a place where gating a suite goes unnoticed.
if (staleAllowlist.length) {
  fail++;
  console.log(`  ✗ FAIL: UNGATED lists ${staleAllowlist.length} suite(s) that no longer need listing (gated now, or gone):`);
  for (const s of staleAllowlist) console.log(`      ${s}`);
  console.log(`    Remove them, so the list keeps meaning what it says.`);
} else {
  console.log(`  ✓ no stale UNGATED entries`);
}

const untriaged = ungated.filter((s) => UNGATED[s]?.reason === "UNTRIAGED");
console.log(`\n  ${untriaged.length} of the ungated set are UNTRIAGED debt (not a failure; the number should go down).`);

// The debt-with-a-fuse class, named so the list can say how much of itself is broken rather than
// merely excluded. Reported, not enforced, for the same reason as UNTRIAGED: every entry here is
// an exclusion someone already accepted, and failing the gate on it would block CI on debt that
// was consciously taken. What was missing was never enforcement — it was the COUNT. `smoke:auth`
// sat in this list for six weeks with its cause correctly written in its own reason string, and
// nothing anywhere said "one suite here is broken and is supposed to stop being broken".
const broken = ungated.filter((s) => (UNGATED[s]?.reason ?? "").startsWith(BROKEN)).sort();
console.log(`  ${broken.length} are BROKEN — red or flaky, and expected to be fixed and removed, not kept:`);
for (const s of broken) console.log(`      ${s} — ${(UNGATED[s]?.reason ?? "").slice(BROKEN.length).trim()}`);

// Reported, not enforced: every entry here is already an accepted exclusion, so failing on them
// would just block the gate on debt that was consciously taken. The number is the point.
const citedUnrun = ungated.filter((s) => CITED_IN_PLAN.has(s)).sort();
console.log(`  ${citedUnrun.length} are CITED IN THE PLAN RECORD BY PASS COUNT and run by nothing —`);
console.log(`    a reader of the plan sees a number and concludes something checks it. Nothing does:`);
for (const s of citedUnrun) console.log(`      ${s}`);
// A citation for a suite that IS reached needs no listing; a stale one here hides a real gap.
const staleCited = [...CITED_IN_PLAN].filter((s) => !all.has(s)).sort();
if (staleCited.length) console.log(`    (CITED_IN_PLAN names ${staleCited.length} script(s) that no longer exist: ${staleCited.join(", ")})`);

console.log(`\nGATE INVENTORY ${fail === 0 ? "OK ✅" : "FAILED ❌"}`);
process.exit(fail === 0 ? 0 : 1);
