/**
 * The freeze on `bin/smoke/ci-suites.txt` is a sentence in a comment. Since it landed, main has
 * appended to that list anyway. A tail append looks correct, is shard-stable, and passes every
 * existing gate. The cost is a CONFLICTING PR for someone else, which GitHub will not build, so
 * that branch also gets zero CI.
 *
 * This suite grades the scan in `ci-suites.mjs`, not a copy of the rule. The positive control
 * appends a suite line onto the real file and asserts the SET of names the scan returns.
 *
 * The committed-list cell always runs. BASE and HEAD select the two revisions. When they are
 * absent the cell is red by name; it is not omitted, and the inventory count does not shrink to
 * match the omission.
 *
 * Run: pnpm smoke:ci-suites-freeze
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { addedLegacySuites, fragmentFileName, parseCiSuites, CI_SUITES_PATH } from "./ci-suites.mjs";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish, passed, failed } = createSuite();

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

console.log("ci-suites-freeze: added names on the frozen list");

const real = readFileSync(CI_SUITES_PATH, "utf8");
const control = "smoke:ci-suites-freeze-control";
if (real.split("\n").some((line) => line.trim() === control)) {
  throw new Error(`${CI_SUITES_PATH} already names ${control}; pick another control suite`);
}
const withNewline = real.endsWith("\n") ? real : `${real}\n`;

check(
  "identical frozen files add no suite names",
  same(addedLegacySuites(real, real), []),
  addedLegacySuites(real, real),
);

check(
  "a comment-only edit of the frozen file adds no suite names",
  same(addedLegacySuites(real, `${withNewline}# freeze note only\n`), []),
  addedLegacySuites(real, `${withNewline}# freeze note only\n`),
);

const legacy = parseCiSuites(real) as string[];
if (legacy.length < 2) throw new Error(`${CI_SUITES_PATH} parsed to fewer than two suites`);
const last = legacy[legacy.length - 1];
const deleted = withNewline
  .split("\n")
  .filter((line) => line.trim() !== last)
  .join("\n");
check(
  "deleting a frozen suite adds no suite names",
  same(addedLegacySuites(real, deleted), []),
  addedLegacySuites(real, deleted),
);

const appended = `${withNewline}${control}\n`;
check(
  "an appended suite is named as the set of offenders",
  same(addedLegacySuites(real, appended), [control]),
  addedLegacySuites(real, appended),
);

const firstSuite = legacy[0];
const inserted = withNewline.replace(`${firstSuite}\n`, `${firstSuite}\n${control}\n`);
check(
  "a mid-file insert is named as the set of offenders",
  same(addedLegacySuites(real, inserted), [control]),
  addedLegacySuites(real, inserted),
);

const second = "smoke:ci-suites-freeze-control-b";
check(
  "two appended suites are both named",
  same(addedLegacySuites(real, `${appended}${second}\n`), [control, second]),
  addedLegacySuites(real, `${appended}${second}\n`),
);

const expectedFragment = fragmentFileName(control);
check(
  "the named fragment for an added suite is a 64-hex digest of the public script name",
  /^[0-9a-f]{64}\.txt$/.test(expectedFragment),
  expectedFragment,
);
check(
  "two different suite names cannot share a fragment path",
  fragmentFileName("smoke:other") !== expectedFragment,
);

const COMMITTED_LIST_CELL = "the committed frozen list added no suite names versus base";
const zero = "0000000000000000000000000000000000000000";
const git = (...args: string[]): string => execFileSync("git", ["--no-replace-objects", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const head = process.env.HEAD;
let base = process.env.BASE;
if (head && base !== undefined) {
  // A push that creates the branch names no commit before it, and one that rewrites it can name a commit this checkout
  // does not have. Both are compared with the first parent.
  try { if (!base || base === zero) throw new Error("no commit"); git("cat-file", "-e", `${base}^{commit}`); }
  catch {
    try { base = git("rev-parse", "--verify", `${head}^1`).trim(); console.log(`  .. BASE names no commit here, so the list is compared with the first parent ${base}`); }
    catch { /* no first parent either, so the cell below is red */ }
  }
}
if (!base || !head || base === zero || head === zero) {
  check(
    COMMITTED_LIST_CELL,
    false,
    "BASE and HEAD name no two commits, so the committed frozen list was not compared",
  );
} else {
  const show = (sha: string): string => git("show", `${sha}:bin/smoke/ci-suites.txt`);
  let live: string[] | string;
  try {
    live = addedLegacySuites(show(base), show(head), `ci-suites.txt@${base}`, `ci-suites.txt@${head}`);
  } catch (error) {
    live = `THREW: ${(error as Error).message}`;
  }
  const offenders = Array.isArray(live) ? live : [];
  check(
    COMMITTED_LIST_CELL,
    Array.isArray(live) && offenders.length === 0,
    Array.isArray(live)
      ? offenders.map((suite) => `${suite} -> bin/smoke/ci-suites.d/${fragmentFileName(suite)}`).join(", ")
      : live,
  );
}

const EXPECTED = 9;
check(
  `every cell ran - ${EXPECTED} expected, so a cell that stops existing is not mistaken for one that passed`,
  passed() + failed() === EXPECTED,
  `${passed() + failed()} cells reported`,
);

console.log(`CI SUITES FREEZE SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
