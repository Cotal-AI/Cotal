import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { inspectInstalledUpdateRoute } from './daemon-cell-diagnostics.mjs';
import { pathOwner, prefixLeftovers, recoveryRecord } from './windows-rollback-cell.mjs';

const ADMINISTRATORS = 'S-1-5-32-544';
const NETWORK_SERVICE = 'S-1-5-20';
const USERS = 'S-1-5-32-545';
const selfSidScript = '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value';
const approvedRefusal = /Cotal couldn't update because one of its folders belongs to another account on this computer\. Someone who manages this computer needs to make that folder yours again\./;
const ownerRepairLine = /Made your account the owner of [^\r\n]*\\installs/i;

const icaclsRun = args => execFileSync('icacls.exe', args, { encoding: 'utf8', windowsHide: true });
const selfSid = () => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', selfSidScript], { encoding: 'utf8', windowsHide: true }).trim();
const lines = update => `${update.stdout}${update.stderr}`.split(/\r?\n/).filter(line => /^\u2717|retention path|couldn't update|made your account|was restored|Update failed|updated to/i.test(line)).slice(0, 8);

/** The access list `icacls` reads back, one line per entry, with the path hidden. */
export function readAcl(folder, icacls = icaclsRun) {
  return icacls([folder]).split(/\r?\n/).map(line => line.replace(folder, '<folder>').trim()).filter(line => line && !/^Successfully processed/i.test(line));
}

/** Make the folder the product keeps connector sets in, in the config the update reads, as one case requires:
 *  `repair` is owned by Administrators, as a folder made from an elevated shell is; `other-owner` by Network Service,
 *  another account; `write-acl` by Administrators with Users allowed to modify it. The source release does not create
 *  this folder on Windows, so the cell does. Every step is read back, and a step that failed is recorded for the first row. */
export function makeOwnerCase(config, mode, { icacls = icaclsRun, owner = pathOwner } = {}) {
  const installs = join(config, 'installs');
  const wanted = mode === 'other-owner' ? NETWORK_SERVICE : ADMINISTRATORS;
  try {
    mkdirSync(installs, { recursive: true });
    const ownerBefore = owner(installs);
    if (mode === 'write-acl') icacls([installs, '/grant', `*${USERS}:(M)`]);
    icacls([installs, '/setowner', `*${wanted}`]);
    return { mode, folder: relative(config, installs), ownerBefore, wanted, ownerSet: owner(installs), acl: readAcl(installs, icacls) };
  } catch (error) { return { mode, folder: relative(config, installs), wanted, error: String(error.message).slice(0, 300) }; }
}

/** The installed release, the recovery record and whether `status` runs, read without changing anything. */
export async function observeMachine({ cotal, label, pkg, cotalHome }) {
  const status = await cotal(`status ${label}`, ['status']);
  let selected;
  try { selected = inspectInstalledUpdateRoute(pkg).selectedCliVersion; } catch (error) { selected = `unreadable: ${error.message}`; }
  return { recovery: recoveryRecord(cotalHome), selected, statusExit: status.exit };
}

/** Read the folder after the update: its owner and access list, against the account's SID. */
export function readFolderAfter(config, { icacls = icaclsRun, owner = pathOwner, self = selfSid } = {}) {
  const installs = join(config, 'installs');
  try { return { owner: owner(installs), acl: readAcl(installs, icacls), self: self() }; }
  catch (error) { return { error: String(error.message).slice(0, 300) }; }
}

/** The graded rows. The repair case requires the update to complete with the owner made the account's; the negative
 *  cases require a refusal with the approved sentence, with the owner and the access list exactly as the cell left them. */
export function ownerRepairAssertions({ mode, source, target, made, update, machine, folder }) {
  const text = `${update.stdout}${update.stderr}`;
  const made_ = made.error === undefined && made.ownerSet === made.wanted && (mode !== 'write-acl' || made.acl.some(line => /Users:\(M\)/i.test(line)));
  const unchanged = folder.error === undefined && folder.owner === made.ownerSet && JSON.stringify(folder.acl) === JSON.stringify(made.acl);
  const restored = machine.recovery === null && machine.selected === source && machine.statusExit === 0;
  const first = { name: 'folder made as the case requires', passed: made_, observed: made };
  if (mode === 'repair') return [
    first,
    { name: 'update completed', passed: update.exit === 0, observed: { exit: update.exit, lines: lines(update) } },
    { name: 'selected CLI is the target', passed: machine.selected === target, observed: { selected: machine.selected, target } },
    { name: 'no paused recovery record and status exits zero', passed: machine.recovery === null && machine.statusExit === 0, observed: machine },
    { name: 'folder owner is now the account', passed: folder.error === undefined && folder.owner === folder.self, observed: { owner: folder.owner, self: folder.self, error: folder.error } },
    { name: 'access list unchanged', passed: folder.error === undefined && JSON.stringify(folder.acl) === JSON.stringify(made.acl), observed: { before: made.acl, after: folder.acl } },
    { name: 'owner change reported', passed: ownerRepairLine.test(text), observed: lines(update) },
  ];
  return [
    first,
    { name: 'update refused with the approved sentence', passed: update.exit !== 0 && approvedRefusal.test(text), observed: { exit: update.exit, refusal: approvedRefusal.exec(text)?.[0], lines: lines(update) } },
    { name: 'owner and access list unchanged', passed: unchanged, observed: { before: { owner: made.ownerSet, acl: made.acl }, after: { owner: folder.owner, acl: folder.acl }, error: folder.error } },
    { name: 'previous version restored and reconciled', passed: restored, observed: machine },
    { name: 'no owner change reported', passed: !ownerRepairLine.test(text), observed: lines(update) },
  ];
}

/** What a reader sees without opening the rows. */
export function ownerRepairVerdict({ mode, rows }) {
  const failed = rows.filter(row => !row.passed).map(row => row.name);
  if (!failed.length) return mode === 'repair' ? 'the update repaired the folder owner and completed' : 'the update refused with the approved sentence and changed nothing';
  if (failed[0] === 'folder made as the case requires') return 'the cell could not set up its case: a fixture fault, not a product result';
  return mode === 'repair' ? `the update did not repair the folder owner: ${failed.join('; ')}` : `the refusal case did not hold: ${failed.join('; ')}`;
}

export async function windowsOwnerRepairResult({ report, prefix, id, output, check }) {
  const w = report.windowsOwnerRepair;
  const rows = ownerRepairAssertions({ mode: w.mode, source: report.source, target: report.target, made: w.made, update: w.update, machine: w.machine, folder: w.folder });
  for (const row of rows) check(row.name, row.passed, row.observed);
  w.verdict = ownerRepairVerdict({ mode: w.mode, rows });
  w.observations = { leftoverTempFolders: prefixLeftovers(prefix) };
  writeFileSync(join(output, `${id}-windows-owner-repair-observations.json`), `${JSON.stringify({ verdict: w.verdict, ...w.observations }, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ cell: id, verdict: w.verdict, machine: w.machine }));
  report.result = report.assertions.every(row => row.passed) ? 'passed' : 'failed';
  report.refusal = report.result === 'failed' ? [...report.assertions.filter(row => !row.passed).map(row => row.name), w.verdict].join('\n') : undefined;
  return report;
}
