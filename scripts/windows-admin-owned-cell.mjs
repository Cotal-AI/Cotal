import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { inspectInstalledUpdateRoute } from './daemon-cell-diagnostics.mjs';
import { pathOwner, prefixLeftovers, recoveryRecord } from './windows-rollback-cell.mjs';

const ADMINISTRATORS = 'S-1-5-32-544';
const ownerRefusal = /connector retention path is not private: .*is owned by another account/i;
const lines = update => `${update.stdout}${update.stderr}`.split(/\r?\n/).filter(line => /^\u2717|connector retention path|interrupted update|was restored/.test(line)).slice(0, 6);

/** Leave the folder the product keeps connector sets in owned by the Administrators group, as a folder made from an
 *  elevated shell is. The source release does not create it on Windows, so the cell does, in the config the update reads. */
export function makeAdministratorsOwnedFolder(config, { tree = false, icacls = args => execFileSync('icacls.exe', args, { encoding: 'utf8', windowsHide: true }), owner = pathOwner } = {}) {
  const installs = join(config, 'installs');
  try {
    mkdirSync(installs, { recursive: true });
    const ownerBefore = owner(installs);
    // The tree variant is what an elevated shell leaves when it created the whole config folder.
    icacls(tree ? [config, '/setowner', `*${ADMINISTRATORS}`, '/t', '/c'] : [installs, '/setowner', `*${ADMINISTRATORS}`]);
    return { folder: relative(config, installs), ownerBefore, ownerAfter: owner(installs), ...(tree ? { tree: true, configOwnerAfter: owner(config) } : {}) };
  } catch (error) { return { folder: relative(config, installs), ...(tree ? { tree: true } : {}), error: String(error.message).slice(0, 300) }; }
}

/** The installed release, the recovery record and whether `status` runs, read without changing anything. */
export async function observeMachine({ cotal, label, pkg, cotalHome }) {
  const status = await cotal(`status ${label}`, ['status']);
  let selected;
  try { selected = inspectInstalledUpdateRoute(pkg).selectedCliVersion; } catch (error) { selected = `unreadable: ${error.message}`; }
  return { recovery: recoveryRecord(cotalHome), selected, statusExit: status.exit, statusLines: lines(status) };
}

/** What the cell tells a reader about the state the first update left and what the second update did with it. */
export function adminOwnedVerdict({ firstFailed, stuck, restored }) {
  if (!firstFailed) return 'the first update completed, so the folder owner did not stop it: the stuck state was not reproduced (trigger not reached)';
  if (!stuck && restored) return 'the first update restored the source and left no recovery record: the stuck state was not reproduced';
  if (!stuck) return 'the first update failed without a recovery record and the source is not restored';
  if (restored) return 'stuck after the first update; update restored the source from that state';
  return 'stuck after the first update; update did not restore the source from that state';
}

/** The owner's rule for a refusal: the command it names works from the refused state. Graded on the machine, not on
 *  the text of the first update, because the source release prints only that its reconcile failed. */
export function adminOwnedAssertions({ source, made, first, afterFirst, second, afterSecond }) {
  const stuck = afterFirst.recovery !== null;
  const final = stuck ? afterSecond : afterFirst;
  const restored = !!final && final.recovery === null && final.selected === source && final.statusExit === 0;
  return [
    { name: 'retention folder owned by Administrators', passed: made.ownerAfter === ADMINISTRATORS && (!made.tree || made.configOwnerAfter === ADMINISTRATORS) && made.error === undefined, observed: made },
    { name: 'first update did not complete', passed: first.exit !== 0, observed: { exit: first.exit, lines: lines(first), ownerRefusalInOutput: ownerRefusal.test(`${first.stdout}${first.stderr}`) } },
    { name: 'command the refusal names works from the refused state', passed: restored, observed: { stuck, afterFirst, ...(second ? { second: { exit: second.exit, lines: lines(second) } } : {}), final, expectedSource: source } },
  ];
}

export async function windowsAdminOwnedResult({ report, prefix, id, output, check }) {
  const w = report.windowsAdminOwned;
  const rows = adminOwnedAssertions({ source: report.source, made: w.made, first: w.first, afterFirst: w.afterFirst, second: w.second, afterSecond: w.afterSecond });
  for (const row of rows) check(row.name, row.passed, row.observed);
  const stuck = w.afterFirst.recovery !== null, final = stuck ? w.afterSecond : w.afterFirst;
  w.verdict = adminOwnedVerdict({ firstFailed: w.first.exit !== 0, stuck, restored: rows[2].passed });
  w.observations = { leftoverTempFolders: prefixLeftovers(prefix), finalSelected: final?.selected };
  writeFileSync(join(output, `${id}-windows-admin-owned-observations.json`), `${JSON.stringify({ verdict: w.verdict, ...w.observations }, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ cell: id, verdict: w.verdict, afterFirst: w.afterFirst, afterSecond: w.afterSecond }));
  report.result = report.assertions.every(row => row.passed) ? 'passed' : 'failed';
  report.refusal = report.result === 'failed' ? [...report.assertions.filter(row => !row.passed).map(row => row.name), w.verdict].join('\n') : undefined;
  return report;
}
