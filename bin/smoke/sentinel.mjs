/**
 * Machine-readable terminal sentinel a smoke suite prints with its cell counts.
 *
 * `shard.mjs` used to grade a suite on exit status alone, so `process.exit(0)` with zero cells
 * was indistinguishable from a full pass. The shard now parses this sentinel from the suite's
 * own output and refuses a missing line or a zero-cell run.
 *
 * Suites should print the canonical line through {@link emitSentinel} (or `createSuite().finish()`)
 * as their last output. A handful of older tally banners are still accepted so a suite that already
 * names its counts is not rewritten just to change the spelling. A suite that cannot run on this
 * platform ends through {@link skipSuite}, so the shard can list it as skipped instead of reading a
 * pass or a missing sentinel.
 */
export const SENTINEL_PREFIX = "COTAL_SMOKE_SENTINEL";

/**
 * @param {{ passed: number, failed: number, cells?: number }} counts
 * @returns {string}
 */
export function formatSentinel({ passed, failed, cells }) {
  const p = Number(passed);
  const f = Number(failed);
  const c = cells === undefined ? p + f : Number(cells);
  return `${SENTINEL_PREFIX} cells=${c} passed=${p} failed=${f}`;
}

/**
 * @param {{ passed: number, failed: number, cells?: number }} counts
 */
export function emitSentinel(counts) {
  console.log(formatSentinel(counts));
}

/**
 * A skip is not a cell: the shard lists the suite with `reason` and adds nothing to its total.
 *
 * @param {string} reason
 * @returns {never}
 */
export function skipSuite(reason) {
  const line = `${SENTINEL_PREFIX} skipped=${reason}`;
  // Read back the whole reason so a line break cannot add a terminal record or discard text.
  const read = parseSentinel(line);
  if (read?.kind !== "skipped" || read.reason !== reason) {
    throw new Error(`skipSuite reason must read back as one skip line: ${JSON.stringify(reason)}`);
  }
  console.log(line);
  process.exit(0);
}

/**
 * Last structured count or skip record, otherwise the last legacy tally, or null.
 * Structured records win over legacy tallies; later lines win within either group.
 * A skip carries zero cells, so a grader that does not read `kind` still refuses it.
 *
 * @param {string} text
 * @param {{ rows?: boolean }} [options]
 * @returns {{ cells: number, passed: number, failed: number, kind: "canonical" | "legacy" }
 *   | { cells: 0, passed: 0, failed: 0, kind: "skipped", reason: string } | null}
 */
export function parseSentinel(text, { rows = true } = {}) {
  let last = null;
  let structured = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const canonical = line.match(/^COTAL_SMOKE_SENTINEL cells=(\d+) passed=(\d+) failed=(\d+)$/);
    if (canonical) {
      const cells = Number(canonical[1]);
      const passed = Number(canonical[2]);
      const failed = Number(canonical[3]);
      structured = { cells, passed, failed, kind: "canonical" };
      continue;
    }
    const skipped = line.match(/^COTAL_SMOKE_SENTINEL skipped=(\S.*)$/);
    if (skipped) {
      structured = { cells: 0, passed: 0, failed: 0, kind: "skipped", reason: skipped[1] };
      continue;
    }
    // A legacy banner must own the whole line. Trailing `;…` or a double-space
    // annotation is extra, not a new clause. A single space then words is prose
    // and must not mint a tally. Optional `label:` is the suite name, not English
    // wrapping the number.
    const pair = line.match(/^.*\((\d+) passed, (\d+) failed(?:;[^)]*)?\)(?:(?:;|\s{2}).*)?$/);
    if (pair) {
      const passed = Number(pair[1]);
      const failed = Number(pair[2]);
      last = { cells: passed + failed, passed, failed, kind: "legacy" };
      continue;
    }
    // `, N not reached` is a THIRD COUNT, not prose, and it is admitted by name rather than by
    // widening the trailing group. A suite that ends `7 passed, 0 failed, 0 not reached` used to
    // match nothing here, mint no tally, and be recorded by the runner as having no sentinel at
    // all, which reads as a failure and names no cause. Measured on `smoke:seat-hold`, green on
    // every assertion. The count is carried rather than folded into `failed`, because an unreached
    // cell is not a failed one and the runner says which it saw.
    const suiteComplete = line.match(/^(?:SUITE COMPLETE:\s*)?(?:.*?:\s*)?(\d+) passed, (\d+) failed(?:, (\d+) not reached)?(?:(?:;|\s{2}).*)?$/);
    if (suiteComplete) {
      const passed = Number(suiteComplete[1]);
      const failed = Number(suiteComplete[2]);
      // Absent when the banner states no such count, which is not the same as a banner stating
      // zero: only the second one promises the suite reached every cell it has.
      const notReached = suiteComplete[3] === undefined ? undefined : Number(suiteComplete[3]);
      last = { cells: passed + failed + (notReached ?? 0), passed, failed, kind: "legacy",
        ...(notReached === undefined ? {} : { notReached }) };
      continue;
    }
    const cellsGreen = line.match(/^(\d+) cells green$/);
    if (cellsGreen) {
      const cells = Number(cellsGreen[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const cellsOk = line.match(/^(?:.*?:\s*)?(\d+) cells OK(?:, \d+ failed)?(?:(?:;|\s{2}).*)?$/);
    if (cellsOk) {
      const cells = Number(cellsOk[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const testsExecuted = line.match(/^(?:.*?:\s*)?(\d+) tests executed(?:(?:;|\s{2}).*)?$/);
    if (testsExecuted) {
      const cells = Number(testsExecuted[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const parenTests = line.match(/^.*\((\d+) tests\)(?:(?:;|\s{2}).*)?$/);
    if (parenTests) {
      const cells = Number(parenTests[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const slash = line.match(/^(\d+)\/(\d+) passed$/);
    if (slash) {
      const passed = Number(slash[1]);
      const cells = Number(slash[2]);
      last = { cells, passed, failed: cells - passed, kind: "legacy" };
      continue;
    }
    const checksOnly = line.match(/^.*\((\d+) checks(?: passed)?\)(?:(?:;|\s{2}).*)?$/);
    if (checksOnly) {
      const cells = Number(checksOnly[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const suiteCells = line.match(/^SUITE COMPLETE:\s*(\d+) cells$/);
    if (suiteCells) {
      const cells = Number(suiteCells[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const scanned = line.match(/^(?:.*?:\s*)?(\d+) (?:documents checked|source files scanned|files scanned)(?:, .*)?$/);
    if (scanned) {
      const cells = Number(scanned[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const names = line.match(/^(?:.*?:\s*)?(\d+) names across (\d+) imports(?:(?:;|\s{2}).*)?$/);
    if (names) {
      const cells = Number(names[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const named = line.match(/^(?:.*?:\s*)?(\d+) named registrations(?: across \d+.*)?$/);
    if (named) {
      const cells = Number(named[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const filesDecls = line.match(/^(?:.*?:\s*)?(\d+) files, (\d+) declarations(?:, .*)?$/);
    if (filesDecls) {
      const cells = Number(filesDecls[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const checksPassed = line.match(/^(?:.*?:\s*)?(\d+) checks passed(?:(?:;|\s{2}).*)?$/);
    if (checksPassed) {
      const cells = Number(checksPassed[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const cellsPassed = line.match(/^(?:.*?:\s*)?(\d+) cells passed(?:(?:;|\s{2}).*)?$/);
    if (cellsPassed) {
      const cells = Number(cellsPassed[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const cellsDash = line.match(/^(?:.*?:\s*)?(\d+) cells - \S.*$/);
    if (cellsDash) {
      const cells = Number(cellsDash[1]);
      last = { cells, passed: cells, failed: 0, kind: "legacy" };
      continue;
    }
    const okFailed = line.match(/^(?:.*?:\s*)?(\d+) ok, (\d+) failed(?:(?:;|\s{2}).*)?$/);
    if (okFailed) {
      const passed = Number(okFailed[1]);
      const failed = Number(okFailed[2]);
      last = { cells: passed + failed, passed, failed, kind: "legacy" };
      continue;
    }
  }
  if (structured) return structured;
  if (last) return last;
  if (!rows) return null;
  // Suites that already print one row per cell but never a tally still named their work. A no-op
  // prints neither, so this cannot turn exit-0-with-nothing into a pass.
  const passed =
    (String(text).match(/^\s*✓/gm) ?? []).length +
    (String(text).match(/^\s*ok(?: -)? /gm) ?? []).length;
  const failed =
    (String(text).match(/^\s*✗/gm) ?? []).length +
    (String(text).match(/^not ok - /gm) ?? []).length +
    (String(text).match(/^\s*FAIL {2}/gm) ?? []).length;
  if (passed + failed > 0) return { cells: passed + failed, passed, failed, kind: "legacy" };
  return null;
}

/** Assertion-result rows after the selected tally need a later final tally.
 * This observes output ordering, not assertions that produce no result row.
 * @param {string} text
 * @returns {boolean}
 */
export function hasPostTallyAssertions(text) {
  let tally = false, structured = false, trailing = false;
  const result = /^(?:\s+(?:✓|✗)|\s*(?:ok(?: -)? |not ok - |FAIL {2}))/;
  for (const line of String(text).split(/\r?\n/)) {
    if (result.test(line)) {
      if (tally) trailing = true;
      continue;
    }
    // A diagnostic or assertion's prose is not an independently printed tally.
    const parsed = parseSentinel(line, { rows: false });
    if (parsed) {
      if (structured && parsed.kind === "legacy") continue;
      structured = parsed.kind !== "legacy";
      tally = true;
      trailing = false;
    }
  }
  return trailing;
}

/**
 * Wrap a `node:assert` namespace so each assertion increments a cell count the suite can emit.
 *
 * @param {object} ns
 * @returns {{ assert: object, cells: () => number }}
 */
export function countedAssert(ns) {
  let cells = 0;
  const assert = new Proxy(ns, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args) => {
        cells += 1;
        return value.apply(target, args);
      };
    },
  });
  return { assert, cells: () => cells };
}

/**
 * Local `check` + terminal sentinel. Prefer this over a per-file counter so a forgotten banner
 * is a missing helper call, not a missing string someone has to remember to type.
 *
 * @returns {{
 *   check: (name: string, cond: boolean, extra?: unknown) => void,
 *   finish: () => void,
 *   passed: () => number,
 *   failed: () => number,
 * }}
 */
export function createSuite() {
  let passed = 0;
  let failed = 0;
  const check = (name, cond, extra) => {
    if (cond) {
      passed++;
      console.log(`  ✓ ${name}`);
    } else {
      failed++;
      console.log(`  ✗ FAIL: ${name}`, extra ?? "");
    }
  };
  const finish = () => {
    emitSentinel({ passed, failed });
    if (failed) process.exitCode = 1;
  };
  return {
    check,
    finish,
    passed: () => passed,
    failed: () => failed,
  };
}
