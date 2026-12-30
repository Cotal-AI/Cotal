/**
 * Every workflow that can be pushed to `main` must QUEUE its runs, never evict them.
 *
 * #976 measured the defect: a concurrency group holds ONE pending run by default, so with a run in
 * flight and a run queued, a third push CANCELS the queued one rather than making it wait. Thirteen
 * of twenty-nine consecutive main runs finished with zero jobs. `cancel-in-progress: false` does not
 * prevent that and is what made it look intended. `queue: max` is the part that makes them wait.
 *
 * #980 fixed `ci.yml`. This file exists because that was not enough and could not have been noticed
 * by reading `ci.yml`: `windows.yml` carried the identical shape while its own comment claimed to
 * follow ci.yml's rule, and `changesets.yml` and `installer.yml` carried it in a DIFFERENT shape,
 * the short `concurrency: <string>` form, which silently selects the evicting defaults. The release
 * workflow was one of them. Three identical defects in two spellings, one fixed, is a state a
 * comment cannot hold and a check can.
 *
 * WHAT THIS DOES NOT CLAIM. It reads the workflow text and evaluates the two expression forms this
 * repo uses. It does not run GitHub's expression engine, does not talk to the API, and cannot tell
 * you a queued run actually waited. That property is only observable on `main` after a merge, which
 * is exactly why it needs a static guard: the behaviour it protects cannot be tested on the pull
 * request that changes it.
 *
 * TWO DELIBERATE EXCEPTIONS, both named in `MAIN_SINGLE` with their reason. `docs.yml` keeps a
 * single pending slot on a push to main and queues only a release. A docs deploy publishes the
 * whole site at its commit, so the newest waiting deploy covers every push before it, while a queue
 * of one deploy per push cannot keep up on a day with many merges. A release of that workflow must
 * still queue. `ci.yml` keeps a single pending slot on a push to main as well: its group runs about
 * 15 runs a day, main took 100 to 145 merges a day, and at 100 waiting runs GitHub refused every
 * further run. For both, the run in progress is never cancelled on a push, so main still completes
 * a run between pushes.
 *
 * It also refuses rather than guesses. An expression it does not recognise is a FAILURE, not a skip,
 * because a skip is how a reader turns into a green that means nothing.
 *
 * TWO HOLES, NAMED because an unnamed limit gets rediscovered as a surprise. Neither can produce a
 * pass while a workflow is broken, which is the property that matters, and both fail in the safe
 * direction:
 *
 *   - `on:` detection is indentation-driven, so a workflow writing its triggers in a shape this
 *     reader does not follow is misclassified. That moves the population counts in section A rather
 *     than passing quietly, so the failure is loud and lands on the count cell.
 *   - The PR half of the rule is unasserted. Section B requires `max` on push and says nothing about
 *     whether a pull_request supersedes, so a workflow could stop superseding without reddening
 *     anything here. That is a scope limit of this test, not a defect in the workflows.
 *
 * Run: pnpm smoke:workflow-concurrency
 * Prove: pnpm mutation-proof --config bin/smoke/mutations/workflow-concurrency.json
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = join(ROOT, ".github", "workflows");

const { check, finish, passed, failed } = createSuite();

/** The population this file is asserting over. A count that drifts is a workflow added or removed,
 *  and either deserves a human deciding whether it needs the queue rule, so the numbers are exact
 *  rather than floors. Without them a rename makes every check below vacuously true.
 *
 *  Bumped for `mutation-reproof.yml` (#1272, closing #1217): the mutation-reproof gate that re-proves
 *  fixtures whose guarded source changed. It is the 7th workflow and is push-to-main startable (its
 *  `changed` job runs on push to main), so both the total and the push-to-main count move by one.
 *  It declares NO concurrency group, so EXPECTED_GROUPED is unchanged — see the note below for why a
 *  group was considered and deliberately not added here.
 *
 *  Bumped for `attribution.yml` (the 8th): it runs on pull_request only, so it is not push-to-main
 *  startable and neither of the other two counts moves. Its group keys on the PR ref and cancels
 *  in progress, which is the only policy a PR-only workflow needs.
 *
 *  Bumped for four more (the 9th to 12th). `cold-setup.yml` starts on a pull request, a dispatch or
 *  a call from `changesets.yml`, and `workspace-native.yml` only on a call, so neither is
 *  push-to-main startable and neither declares a group of its own. `custody-lifetime.yml` starts on a
 *  schedule or a dispatch, and its group already queues. `windows-identity.yml` IS push-to-main
 *  startable, so the push-to-main count moves by one, and it declares no group, so it cannot evict
 *  and EXPECTED_GROUPED is unchanged.
 *
 *  Lowered to 11 when `attribution.yml` was removed (9cc9117c6). It was pull_request only, so it
 *  never counted toward push-to-main or EXPECTED_GROUPED, and only the total moves.
 *
 *  Bumped to 12 for `cli-startup.yml` (a649d6eae): it starts on a dispatch only, so it is not
 *  push-to-main startable and declares no group; only the total moves.
 *
 *  Bumped to 13, and push-to-main to 8, for `remotion.yml` (760f39c3c): a path-filtered push to main
 *  starts its typecheck, and it declares no group, so EXPECTED_GROUPED is unchanged.
 *
 *  `changesets.yml` moved its group from the workflow to its `version-pr` and `publish` jobs
 *  (5046e8632), so a publication waits only for the previous upload and not for its install check.
 *  It still counts as grouped: a job's own group evicts its pending job the same way. */
// desktop.yml, desktop-mac-updater.yml and native-cell.yml run on pull requests,
// workflow_call or dispatch only, so neither push-to-main population changes.
// Upgrade matrix adds one PR/workflow-run/manual workflow, not a main-push workflow.
// windows-setup-proof.yml runs on pull requests or dispatch only.
// control-exchange-windows.yml also runs on a push to main that touches the exchange core, and
// declares a concurrency group, so it adds one to each of the three counts.
// mac-app-deleted-daemon.yml starts on a dispatch or a push to its own measurement branches, so
// only the total moves.
// macos-hosted-manager-update.yml starts on a dispatch only, and windows-hosted-update-proof.yml on
// a dispatch or a push to its own proof branch, so only the total counts them.
// windows-setup-proof.yml declares a group so that a newer pull-request head replaces the run of
// the older one. It is not push-to-main startable, so EXPECTED_GROUPED does not count it.
// deb-over-running-service.yml starts on a dispatch only and declares no group, so only the total
// counts it.
// linux-cell.yml starts on a dispatch only, so only the total counts it.
// macos-service-pickup.yml starts on a dispatch only and declares no group, so only the total counts it.
// claude-load.yml starts only when a Changesets run completes, and declares no group, so only the
// total counts it.
// first-hop-0.206.0.yml starts on a dispatch only and declares no group, so only the total counts it.
// agents-server-canary.yml (#13127) starts on a dispatch only and declares no group, so only the
// total counts it.
// linux-repository-refresh.yml (#13353) starts on a schedule or a dispatch only. Its one job declares
// a group that queues, and it is not push-to-main startable, so only the total counts it.
// desktop-release-rerun.yml (#13530) starts only when a Desktop apps run completes, and declares no
// group, so only the total counts it.
// Published desktop clean-computer checks start on Desktop apps completion or by dispatch.
const EXPECTED_WORKFLOWS = 31;
const EXPECTED_PUSH_TO_MAIN = 9;
/** Of those, the ones that declare a concurrency group and therefore CAN evict. Every push-to-main
 *  workflow but `windows-identity.yml` and `remotion.yml` carries one: `docs.yml` and `mutation-reproof.yml` were groupless until 2026-09-10,
 *  when every pushed pull-request head kept its own 12-shard reproof matrix and its own docs build
 *  queued against the org's 20 concurrent-job cap. Both now use the CI policy: a pull-request push
 *  supersedes the run already going for that ref, a merge to main queues (`queue: max`) instead of
 *  evicting, which the checks below hold them to. The scheduled reproof sweep keys its group on
 *  `refs/heads/main` like a merge, so a sweep and a merge queue behind each other rather than
 *  running side by side; a manual `workflow_dispatch` sweep joins the same queue. */
const EXPECTED_GROUPED = 7;

/** Workflows whose push to main deliberately keeps the single pending slot, with the reason. Every
 *  other grouped workflow must resolve to `max` there. One that a release can start must still
 *  resolve to `max` on that release. */
const MAIN_SINGLE: Record<string, { reason: string; queuesRelease: boolean }> = {
  "docs.yml": {
    reason: "a deploy publishes the whole site at its commit, so the newest waiting deploy covers every earlier push",
    queuesRelease: true,
  },
  "ci.yml": {
    reason: "one run at a time cannot keep up with a day's merges, and the newest waiting push contains every earlier one",
    queuesRelease: false,
  },
};

/** The events that reach these workflows and the GitHub name each resolves against. */
const EVENTS = [
  { label: "pull_request", name: "pull_request" },
  { label: "push", name: "push" },
  { label: "release", name: "release" },
] as const;

/** What a concurrency key can be: absent, a literal, or one of the expressions this repo uses.
 *  `unknown` is deliberately terminal. */
type Resolved =
  | { kind: "literal"; value: string }
  | { kind: "byEvent"; event: string; then: string; otherwise: string }
  | { kind: "unknown"; raw: string };

/** The value a resolved key takes for one GitHub event name. Not defined for `unknown`. */
function valueOn(r: Exclude<Resolved, { kind: "unknown" }>, eventName: string): string {
  if (r.kind === "literal") return r.value;
  return eventName === r.event ? r.then : r.otherwise;
}

/**
 * Evaluate a concurrency value for the events that reach these workflows: a pull request, a push
 * and a release.
 *
 * Only the forms actually present are understood. Anything else returns `unknown` and fails its
 * cell, which is the point: a future edit that introduces a third form gets a red here instead of
 * quietly falling outside the guard.
 */
function resolve(raw: string): Resolved {
  const v = raw.trim();
  if (!v.startsWith("${{")) return { kind: "literal", value: v };
  // `${{ github.event_name == 'E' }}` -> true on event E, false on every other.
  const bare = v.match(/^\$\{\{\s*github\.event_name\s*==\s*'([a-z_]+)'\s*\}\}$/);
  if (bare) return { kind: "byEvent", event: bare[1], then: "true", otherwise: "false" };
  // `${{ github.event_name == 'E' && 'a' || 'b' }}` -> 'a' on event E, 'b' on every other.
  const m = v.match(/^\$\{\{\s*github\.event_name\s*==\s*'([a-z_]+)'\s*&&\s*'([^']+)'\s*\|\|\s*'([^']+)'\s*\}\}$/);
  if (m) return { kind: "byEvent", event: m[1], then: m[2], otherwise: m[3] };
  return { kind: "unknown", raw: v };
}

/** One `concurrency:` block: the workflow's own, or one job's. */
interface Group {
  /** `ci.yml` for the workflow's own group, `changesets.yml job publish` for a job's. */
  where: string;
  /** True for the short `concurrency: <string>` form, which cannot carry `queue`. */
  shortForm: boolean;
  cancel?: string;
  queue?: string;
}

interface Wf {
  file: string;
  /** True when a push to `main` can start this workflow. */
  pushesMain: boolean;
  /** The workflow's own group, then each job's, in file order. */
  groups: Group[];
}

/** Read the mapping of the `concurrency:` key at `lines[at]`, whose key sits at `indent`. */
function readGroup(lines: string[], at: number, indent: string, where: string): Group {
  const g: Group = { where, shortForm: false };
  const head = lines[at].slice(indent.length + "concurrency:".length).trim();
  if (head !== "") {
    g.shortForm = true; // `concurrency: <string>` cannot carry cancel-in-progress or queue
    return g;
  }
  const member = new RegExp(`^${indent} {2}\\S`);
  const kvRe = new RegExp(`^${indent} {2}([a-z-]+):\\s*(.*)$`);
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "" || /^\s*#/.test(l)) continue;
    if (!member.test(l)) break; // dedent ends the mapping
    const kv = l.match(kvRe);
    if (!kv) continue;
    if (kv[1] === "cancel-in-progress") g.cancel = kv[2].trim();
    if (kv[1] === "queue") g.queue = kv[2].trim();
  }
  return g;
}

/** Read the workflow's `concurrency:` block, each job's, and whether `push:` names `main`.
 *
 *  Indentation-driven rather than a YAML parse: `bin/` declares no YAML dependency and reaching for
 *  a transitive one would make this guard's own resolution a thing that can break silently. The
 *  shapes here are small and fixed, and anything this reader cannot resolve fails loudly above. */
function parse(file: string): Wf {
  const text = readFileSync(join(DIR, file), "utf8");
  const lines = text.split("\n");

  const wf: Wf = { file, pushesMain: false, groups: [] };

  // `on:` block, to the next top-level key.
  const onIdx = lines.findIndex((l) => /^on:\s*$/.test(l) || /^on:\s*\S/.test(l));
  if (onIdx >= 0) {
    let inPush = false;
    for (let i = onIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/^\S/.test(l) && l.trim() !== "") break; // dedent to a new top-level key
      if (/^\s{2}push:/.test(l)) inPush = true;
      else if (/^\s{2}\S/.test(l)) inPush = false;
      if (inPush && /^\s+-\s*main\s*$/.test(l)) wf.pushesMain = true;
      if (inPush && /branches:\s*\[.*\bmain\b.*\]/.test(l)) wf.pushesMain = true;
    }
  }

  // The workflow's own `concurrency:` sits at column 0. A job's sits at column 4, under the job's
  // key at column 2 of `jobs:`.
  let inJobs = false;
  let job: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "" || /^\s*#/.test(l)) continue;
    if (/^\S/.test(l)) {
      inJobs = /^jobs:\s*$/.test(l);
      job = undefined;
      if (/^concurrency:/.test(l)) wf.groups.push(readGroup(lines, i, "", file));
      continue;
    }
    if (!inJobs) continue;
    const key = l.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (key) job = key[1];
    else if (job && /^ {4}concurrency:/.test(l)) wf.groups.push(readGroup(lines, i, "    ", `${file} job ${job}`));
  }
  return wf;
}

const files = readdirSync(DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).sort();
const all = files.map(parse);
const pushers = all.filter((w) => w.pushesMain);

console.log("A. the population, so no check below can pass by finding nothing");
check(`exactly ${EXPECTED_WORKFLOWS} workflow files (update deliberately if you added one)`,
  files.length === EXPECTED_WORKFLOWS, { found: files.length, files });
check(`exactly ${EXPECTED_PUSH_TO_MAIN} of them can be started by a push to main`,
  pushers.length === EXPECTED_PUSH_TO_MAIN, { found: pushers.map((w) => w.file) });

const grouped = pushers.filter((w) => w.groups.length > 0);
check(`exactly ${EXPECTED_GROUPED} of those declare a concurrency group, so only those can evict`,
  grouped.length === EXPECTED_GROUPED, { found: grouped.map((w) => w.file) });

console.log("\nB. every push-to-main workflow that HAS a group queues rather than evicts");
// A workflow with no group cannot evict: nothing is grouped, so nothing is ever pending behind
// anything. It is checked above by count rather than waived silently here, so removing a group
// somewhere else shows up as a moved number rather than as one fewer cell.
for (const g of grouped.flatMap((w) => w.groups)) {
  // The short form is the trap `changesets.yml` and `installer.yml` sat in. It reads as a
  // deliberate minimal choice and silently selects `queue: single`, the evicting default.
  check(`${g.where}: uses the mapping form, so it can carry \`queue\``, !g.shortForm, { shortForm: g.shortForm });
  if (g.shortForm) continue;

  const q = g.queue === undefined ? undefined : resolve(g.queue);
  check(`${g.where}: declares \`queue\``, q !== undefined);
  if (!q) continue;
  check(`${g.where}: \`queue\` is a form this check understands`, q.kind !== "unknown", { raw: g.queue });
  const onPush = q.kind === "unknown" ? undefined : valueOn(q, "push");
  const single = MAIN_SINGLE[g.where];
  if (single !== undefined) {
    // A named exception: the push keeps one pending slot, and a release still queues in order.
    check(`${g.where}: resolves to \`single\` on a push to main, by design: ${single.reason} (got ${onPush ?? "unresolvable"})`, onPush === "single");
    if (single.queuesRelease) {
      const onRelease = q.kind === "unknown" ? undefined : valueOn(q, "release");
      check(`${g.where}: resolves to \`max\` on a release (got ${onRelease ?? "unresolvable"})`, onRelease === "max");
    }
    const cancel = g.cancel === undefined ? undefined : resolve(g.cancel);
    const cancelOnPush = g.cancel === undefined ? "false" : cancel?.kind === "unknown" ? undefined : cancel && valueOn(cancel, "push");
    check(`${g.where}: does not cancel the run in progress on a push to main (got ${cancelOnPush ?? "unresolvable"})`, cancelOnPush === "false");
    continue;
  }
  check(`${g.where}: resolves to \`max\` on a push to main (got ${onPush ?? "unresolvable"})`, onPush === "max");
}

console.log("\nC. nothing can resolve to the forbidden pairing");
// `queue: max` together with `cancel-in-progress: true` is a workflow VALIDATION error, so a file
// that can reach that combination for any event does not merely misbehave, it fails to parse and
// the workflow stops running at all. Checked per event rather than per file, because both keys are
// event-conditional and a per-file glance cannot see the combination.
for (const g of all.flatMap((w) => w.groups)) {
  if (g.shortForm) continue;
  const q = g.queue === undefined ? { kind: "literal", value: "single" } as Resolved : resolve(g.queue);
  const c = g.cancel === undefined ? { kind: "literal", value: "false" } as Resolved : resolve(g.cancel);
  if (q.kind === "unknown" || c.kind === "unknown") {
    check(`${g.where}: both concurrency keys are resolvable`, false, { queue: g.queue, cancel: g.cancel });
    continue;
  }
  for (const ev of EVENTS) {
    const qv = valueOn(q, ev.name);
    const cv = valueOn(c, ev.name);
    check(`${g.where}: on ${ev.label}, not (queue=max AND cancel-in-progress=true)`,
      !(qv === "max" && cv === "true"), { queue: qv, cancel: cv });
  }
}

console.log(`\n${failed() === 0 ? "WORKFLOW CONCURRENCY SMOKE OK ✅" : "WORKFLOW CONCURRENCY SMOKE FAILED ❌"}  (${passed()} passed, ${failed()} failed)`);
// Printed on BOTH outcomes, deliberately, and this is not cosmetic. The marker means the suite
// REACHED ITS END, not that it passed, which is what lets mutation-proof tell a real named red from
// a run that died in the middle and reddened for an unrelated reason. Gating it on success graded
// all three mutations INCONCLUSIVE: each was red and correctly named, and each was refused for
// having stopped early, because the only evidence it had not was the line this print withheld.
console.log(`SUITE COMPLETE: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
