/**
 * `shard.mjs` breaks at its first red, and the plan it prints at startup does not say which of
 * itself never got a banner. `neverRanBlock` is the computation shard.mjs calls at the break
 * point to say so explicitly - see bin/smoke/shard-never-ran.mjs for why that has to be the
 * shard's own statement rather than something reconstructed later from its two other statements.
 *
 * The helper cells below prove the census text. The shipped-runner cells spawn `bin/smoke/shard.mjs`
 * itself: a mutation that no-ops the emission line must redden those, not only the helper.
 *
 * Run: pnpm smoke:shard-never-ran
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error - plain .mjs helper, imported by bin/smoke/shard.mjs.
import { neverRanBlock } from "./shard-never-ran.mjs";
import { createSuite } from "@cotal-ai/smoke-kit";

const SHARD = fileURLToPath(new URL("./shard.mjs", import.meta.url));
const { packageManager } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
if (typeof packageManager !== "string") throw new Error("repository package-manager pin is missing");

/** Drive the shipped shard runner over a four-suite fixture. Never the repo registry. */
function runShippedShard(scripts: Record<string, string>, args: string[] = ["0", "1"], files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cotal-shard-never-ran-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const names = Object.keys(scripts);
    const entries: Record<string, string> = {
      "smoke:attach-stdin": "implementations/manager/smoke/attach-stdin.smoke.ts",
      "smoke:opencode": "extensions/connector-opencode/smoke/turn-wedge.smoke.ts",
    };
    for (const name of names) {
      const entry = entries[name];
      if (!entry) continue;
      const body: string = JSON.parse(scripts[name]!.slice("node -e ".length));
      mkdirSync(dirname(join(dir, entry)), { recursive: true });
      writeFileSync(join(dir, entry), body);
      scripts[name] = `tsx ${entry}`;
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, packageManager, scripts }));
    const listPath = join(dir, "ci-suites.txt");
    writeFileSync(listPath, `${names.join("\n")}\n`);
    // The shipped shard runner reads exactly one COTAL_ name, COTAL_CI_SUITES, which is set on top
    // of the copy below. Everything else the ambient environment carries under that prefix is
    // connection material this fixture has no use for.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
    const r = spawnSync(process.execPath, [SHARD, ...args], {
      cwd: dir,
      env: { ...env, COTAL_CI_SUITES: listPath, SMOKE_CI_JOBS: process.platform === "linux" ? "2" : "1" },
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    return {
      status: r.status,
      timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal === "SIGTERM",
      out,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const { check, finish, passed, failed } = createSuite();

console.log("shard-never-ran: the never-ran census a shard prints at its break point");

const mine = ["pnpm smoke:a", "pnpm smoke:b", "pnpm smoke:c", "pnpm smoke:d", "pnpm smoke:e"];

// ---- Failure mid-partition: everything after it is named, nothing before it is ------------------
const midBlock = neverRanBlock(mine, 1);
check("a mid-partition failure reports a non-empty block", midBlock !== "");
check("the block names the exact count that never ran", /\b3 of 5\b/.test(midBlock), midBlock);
check("every suite after the failure is named", ["smoke:c", "smoke:d", "smoke:e"].every((s) => midBlock.includes(s)), midBlock);
check("the failed suite itself is not named as never-ran", !midBlock.includes("smoke:b"), midBlock);
check("a suite before the failure is not named as never-ran", !midBlock.includes("smoke:a"), midBlock);
check(
  "the never-ran suites stay in their original execution order",
  midBlock.indexOf("smoke:c") < midBlock.indexOf("smoke:d") && midBlock.indexOf("smoke:d") < midBlock.indexOf("smoke:e"),
  midBlock,
);

// ---- Failure on the partition's LAST entry: nothing was left, so there is nothing to say --------
const lastBlock = neverRanBlock(mine, mine.length - 1);
check("a failure on the last entry of the partition reports nothing (there is nothing behind it)", lastBlock === "", lastBlock);

// ---- Failure on the FIRST entry: everything else in the partition never ran ----------------------
const firstBlock = neverRanBlock(mine, 0);
check(
  "a failure on the first entry reports every other suite in the partition as never-ran",
  /\b4 of 5\b/.test(firstBlock) && ["smoke:b", "smoke:c", "smoke:d", "smoke:e"].every((s) => firstBlock.includes(s)),
  firstBlock,
);

// ---- A partition of one: a failure there has nothing after it, same as the last-entry case -------
check("a single-suite partition's only failure reports nothing", neverRanBlock(["pnpm smoke:solo"], 0) === "");

// Predicted kill set for no-oping `if (never) console.error(never);` in shard.mjs:
//   red: "a mid-partition break through shard.mjs reports NEVER RAN — 2 of 4"
//   red: "the shipped never-ran block names only the two suites that never started"
//   still green: helper isolation cells, and "a fully green shard reports nothing as never-ran"
const green = runShippedShard({
  "smoke:a": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"",
  "smoke:b": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"",
  "smoke:c": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"",
  "smoke:d": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"",
});
check("the green fixture planned exactly 4 suites and did not time out", !green.timedOut && /shard 0\/1 — 4 of 4 smokes/.test(green.out), green.out.slice(0, 400));
check(
  "a fully green shard reports nothing as never-ran",
  !green.timedOut && green.status === 0 && !/NEVER RAN/.test(green.out),
  green.out.slice(-400),
);
check(
  "a fully green shard started every planned suite",
  !green.timedOut && ["smoke:a", "smoke:b", "smoke:c", "smoke:d"].every((s) => green.out.includes(`===== pnpm ${s} =====`)),
  green.out,
);

const broken = runShippedShard({
  "smoke:attach-stdin": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"",
  "smoke:opencode": "node -e \"process.exit(7)\"",
  "smoke:c": "node -e \"process.exit(0)\"",
  "smoke:d": "node -e \"process.exit(0)\"",
});
const banners = (broken.out.match(/^===== pnpm smoke:/gm) ?? []).length;
check("the broken fixture planned exactly 4 suites and did not time out", !broken.timedOut && /shard 0\/1 — 4 of 4 smokes/.test(broken.out), broken.out.slice(0, 400));
check("a mid-partition break through shard.mjs exits 7", !broken.timedOut && broken.status === 7, { status: broken.status, timedOut: broken.timedOut });
check("a mid-partition break through shard.mjs started exactly 2 suites", banners === 2, banners);
check(
  "a mid-partition break through shard.mjs reports NEVER RAN — 2 of 4",
  /NEVER RAN — 2 of 4/.test(broken.out),
  broken.out.slice(-500),
);
check(
  "the shipped never-ran block names only the two suites that never started",
  /NEVER RAN — 2 of 4/.test(broken.out) &&
    broken.out.includes("pnpm smoke:c") &&
    broken.out.includes("pnpm smoke:d") &&
    !/NEVER RAN[\s\S]*pnpm smoke:attach-stdin/.test(broken.out) &&
    !/NEVER RAN[\s\S]*pnpm smoke:opencode/.test(broken.out),
  broken.out.slice(-500),
);

// ---- --keep-going: every suite starts, one closing block names each red one ----------------------
const OK = "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0')\"";
const exitWith = (code: number) => `node -e "process.exit(${code})"`;
const KEEP = ["--keep-going", "0", "1"];
const countBanners = (out: string) => (out.match(/^===== pnpm smoke:/gm) ?? []).length;
/** The failures the closing block lists, as [suite, reason] pairs in the order printed. */
function listedFailures(out: string): string[][] {
  const block = out.match(/KEEP-GOING shard 0\/1: \d+ suite\(s\) FAILED[^\n]*\n([\s\S]*?)\n {2}totals: [^\n]*/);
  return [...(block?.[1] ?? "").matchAll(/^ {2}(pnpm \S+) \((.*)\)$/gm)].map((m) => [m[1]!, m[2]!]);
}

const keepMid = runShippedShard({ "smoke:a": OK, "smoke:b": exitWith(7), "smoke:c": OK, "smoke:d": OK }, KEEP);
check(
  "keep-going over a list with a red suite in the middle starts every suite and exits 20",
  !keepMid.timedOut && keepMid.status === 20 && countBanners(keepMid.out) === 4 && /KEEP-GOING shard 0\/1 — 4 of 4 smokes/.test(keepMid.out),
  { status: keepMid.status, out: keepMid.out.slice(-500) },
);
check(
  "the keep-going end block names exactly the red suite, with its exit code, and the totals",
  JSON.stringify(listedFailures(keepMid.out)) === JSON.stringify([["pnpm smoke:b", "exit 7"]])
    && /totals: 4 planned, 4 started, 3 passed, 1 failed, 0 skipped, 3 cells/.test(keepMid.out),
  keepMid.out.slice(-500),
);
check(
  "a keep-going run prints no NEVER RAN block and no stop-at-first-red line",
  !/NEVER RAN/.test(keepMid.out) && !/FAILED at:/.test(keepMid.out),
  keepMid.out.slice(-500),
);

const keepTwo = runShippedShard({ "smoke:a": exitWith(3), "smoke:b": OK, "smoke:c": exitWith(7), "smoke:d": OK }, KEEP);
check(
  "two red suites are both listed with their own exit codes, and the green ones are not",
  !keepTwo.timedOut && keepTwo.status === 20 && countBanners(keepTwo.out) === 4
    && JSON.stringify(listedFailures(keepTwo.out)) === JSON.stringify([["pnpm smoke:a", "exit 3"], ["pnpm smoke:c", "exit 7"]]),
  keepTwo.out.slice(-500),
);

const keepGreen = runShippedShard({ "smoke:a": OK, "smoke:b": OK, "smoke:c": OK, "smoke:d": OK }, KEEP);
check(
  "an all-green keep-going list exits 0 and the pass banner names KEEP-GOING",
  !keepGreen.timedOut && keepGreen.status === 0
    && /✓ smoke:ci KEEP-GOING shard 0\/1 passed \(4 planned, 4 started, 4 passed, 0 failed, 0 skipped, 4 cells\)/.test(keepGreen.out)
    && !/FAILED/.test(keepGreen.out),
  keepGreen.out.slice(-500),
);

const keepSentinel = runShippedShard(
  { "smoke:a": exitWith(0), "smoke:b": "node -e \"console.log('COTAL_SMOKE_SENTINEL cells=0 passed=0 failed=0')\"", "smoke:c": OK },
  KEEP,
);
check(
  "a missing sentinel and a zero-cell run are listed with their reasons and do not stop the run",
  !keepSentinel.timedOut && keepSentinel.status === 20 && countBanners(keepSentinel.out) === 3
    && JSON.stringify(listedFailures(keepSentinel.out)) === JSON.stringify([["pnpm smoke:a", "no sentinel"], ["pnpm smoke:b", "zero cells"]]),
  keepSentinel.out.slice(-500),
);

const stopMid = runShippedShard({ "smoke:a": OK, "smoke:b": exitWith(7), "smoke:c": OK, "smoke:d": OK });
check(
  "the default mode on the same list still breaks at the first red with exit 7 and the NEVER RAN block",
  !stopMid.timedOut && stopMid.status === 7 && countBanners(stopMid.out) === 2 && /NEVER RAN — 2 of 4/.test(stopMid.out)
    && /✗ shard 0\/1 FAILED at: pnpm smoke:b \(exit 7\)/.test(stopMid.out),
  stopMid.out.slice(-500),
);
check("the default mode names no keep-going mode anywhere in its output", !/KEEP-GOING/i.test(stopMid.out), stopMid.out.slice(0, 300));
const defaultTail =
  "\n✗ shard 0/1 FAILED at: pnpm smoke:b (exit 7)\n" +
  "\nNEVER RAN — 2 of 4 planned smoke(s) in this shard's partition did not start, because the shard stopped at the failure above:\n" +
  "  pnpm smoke:c\n  pnpm smoke:d\n" +
  "  shard 0/1 started 2 of 4 planned smoke(s)\n";
check(
  "the default break path prints exactly the stop-at-first-red block and nothing after it",
  !stopMid.timedOut && stopMid.out.endsWith(defaultTail) && !stopMid.out.includes("===== pnpm smoke:c ====="),
  stopMid.out.slice(-500),
);

const keepPooled = runShippedShard({
  "smoke:attach-stdin": OK,
  "smoke:opencode": exitWith(7),
  "smoke:c": exitWith(0),
  "smoke:d": exitWith(0),
}, KEEP);
check(
  "keep-going over the concurrent cohort and the serial part starts all four and lists all three reds",
  !keepPooled.timedOut && keepPooled.status === 20 && countBanners(keepPooled.out) === 4
    && JSON.stringify(listedFailures(keepPooled.out)) === JSON.stringify([
      ["pnpm smoke:opencode", "exit 7"], ["pnpm smoke:c", "no sentinel"], ["pnpm smoke:d", "no sentinel"],
    ]),
  keepPooled.out.slice(-600),
);

// The offline classifier reads suite SOURCE files, so these fixtures launch real files: a `node -e`
// body names no source and would itself be excluded as one that does not resolve to a suite source.
const GREEN_FILE = { "green.mjs": "console.log('COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0');\n" };
const keepOffline = runShippedShard(
  { "smoke:a": "node green.mjs", "smoke:fixture:live": "node green.mjs" },
  ["--keep-going", "--offline", "0", "1"],
  GREEN_FILE,
);
check(
  "the flag combines with --offline, in any position, and every banner names both",
  !keepOffline.timedOut && keepOffline.status === 0
    && /smoke:ci OFFLINE KEEP-GOING shard 0\/1 — excluding 1 live-shaped suite\(s\):/.test(keepOffline.out)
    && /pnpm smoke:fixture:live \(smoke:fixture:live is live-named\)/.test(keepOffline.out)
    && /smoke:ci OFFLINE KEEP-GOING shard 0\/1 — 1 of 2 smokes/.test(keepOffline.out)
    && /✓ smoke:ci OFFLINE KEEP-GOING shard 0\/1 passed \(1 planned, 1 started, 1 passed, 0 failed, 0 skipped, 1 cells; 1 live-shaped suite\(s\) excluded\)/.test(keepOffline.out),
  keepOffline.out.slice(-600),
);
const keepOfflineEmpty = runShippedShard({ "smoke:a": "node green.mjs" }, ["0", "1", "--offline", "--keep-going"], GREEN_FILE);
check(
  "an offline keep-going run that excludes nothing is still refused with exit 2",
  !keepOfflineEmpty.timedOut && keepOfflineEmpty.status === 2 && keepOfflineEmpty.out.includes("--offline refused"),
  keepOfflineEmpty.out.slice(-300),
);
const keepBadArgs = runShippedShard({ "smoke:a": OK }, ["--keep-going", "0"]);
check(
  "bad positionals with the flag are refused with the usage line and exit 2",
  !keepBadArgs.timedOut && keepBadArgs.status === 2 && /usage: node bin\/smoke\/shard\.mjs/.test(keepBadArgs.out),
  keepBadArgs.out.slice(-300),
);

const EXPECTED = 30;
check(
  `every cell ran - ${EXPECTED} expected, so a cell that stops existing is not mistaken for one that passed`,
  passed() + failed() === EXPECTED,
  `${passed() + failed()} cells reported`,
);

console.log(`SUITE COMPLETE: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
