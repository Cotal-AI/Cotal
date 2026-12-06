import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, win32 } from 'node:path';
import { promisify } from 'node:util';
import { inspectInstalledUpdateRoute } from './daemon-cell-diagnostics.mjs';

const NETWORK_SERVICE = 'S-1-5-20';
const run = promisify(execFile);

const ownerScript = '(Get-Acl -LiteralPath $env:COTAL_PROBE_PATH).GetOwner([System.Security.Principal.SecurityIdentifier]).Value';
// Process ids, names and module paths only: a command line could carry a token.
const mappedScript = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$prefix = $env:COTAL_PROBE_PATH',
  '$all = Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name } }',
  "$mapped = foreach ($p in Get-Process -Name node) { try { foreach ($m in $p.Modules) { if ($m.FileName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and $m.FileName.EndsWith('.node', [StringComparison]::OrdinalIgnoreCase)) { [pscustomobject]@{ pid = $p.Id; image = $p.Path; module = $m.FileName } } } } catch {} }",
  '[pscustomobject]@{ procs = @($all); mapped = @($mapped) } | ConvertTo-Json -Compress -Depth 4',
].join('; ');
const powershell = (script, path) => ['powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, COTAL_PROBE_PATH: path } }];
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The owner SID of a path, as the product's access check reads it. */
export const pathOwner = target => execFileSync(...powershell(ownerScript, target)).trim();

/** The drive root the cell stays on must be owned by Network Service, or the product has nothing to refuse. */
export function foreignRootApplicability(path, read = pathOwner) {
  const drive = win32.parse(path).root;
  const owner = read(drive);
  return { drive, owner, applicable: owner === NETWORK_SERVICE };
}

/** Make the layout the product's own check refuses without depending on the runner image: a folder inside the
 *  config that the Users group may delete from. The account owns the folder it makes, so it can grant that right
 *  to itself without administrator rights. Returns the folder and the access list `icacls` reads back. */
export function forceUnsafeRetentionFolder(config, { icacls = args => execFileSync('icacls.exe', args, { encoding: 'utf8', windowsHide: true }) } = {}) {
  const installs = join(config, 'installs');
  mkdirSync(installs, { recursive: true });
  icacls([installs, '/grant', '*S-1-5-32-545:(DC)']);
  const acl = icacls([installs]).split(/\r?\n/).map(line => line.replace(installs, '<folder>').trim()).filter(line => line && !/^Successfully processed/i.test(line));
  return { folder: relative(config, installs), acl };
}

/** Why the cell did not run, for a release reader: the runner no longer has the drive root it needs. */
export function skipReason({ drive, owner }) {
  return `drive root ${drive} owned by ${owner || 'an unreadable owner'}, not by Network Service; refusal case not applicable. This is the runner image, not a product fault, and the cell needs updating for the new layout.`;
}

function directories(path) {
  try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch (error) { if (['ENOENT', 'ENOTDIR', 'EPERM', 'EBUSY'].includes(error.code)) return []; throw error; }
}

function collect(path, found) {
  for (const name of directories(path)) {
    const child = join(path, name);
    if (name === '.bin') continue;
    if (name.startsWith('.')) found.push(child);
    else if (name.startsWith('@')) collect(child, found);
    else if (existsSync(join(child, 'node_modules'))) collect(join(child, 'node_modules'), found);
  }
}

/** Folders npm leaves beside a package it replaced or restored: dot-prefixed directories in the global
 *  node_modules, its scopes, and the node_modules nested under each installed package. */
export function tempPackageFolders(prefix) {
  const found = [];
  collect(join(prefix, 'node_modules'), found);
  return found.sort();
}

/** The native files inside one folder, to tell whether a leftover still carries a mapped addon's file. */
export function nativeFilesIn(folder, depth = 8) {
  const found = [];
  const walk = (path, left) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { if (left > 0) walk(child, left - 1); }
      else if (entry.name.endsWith('.node')) found.push(child);
    }
  };
  walk(folder, depth);
  return found.sort();
}

/** The version a leftover folder's package declares, so a leftover of the source can be told from one of the target. */
export function packageVersionIn(folder) {
  try {
    const { name, version } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    return typeof version === 'string' ? { name: typeof name === 'string' ? name : undefined, version } : 'unreadable';
  } catch { return 'unreadable'; }
}

/** Every temporary package folder npm left in the prefix, by path below it, with the version its package
 *  declares and the native files it still holds. Recorded after an update and never graded. */
export function prefixLeftovers(prefix) {
  return tempPackageFolders(prefix).map(folder => ({
    folder: relative(prefix, folder), package: packageVersionIn(folder), natives: nativeFilesIn(folder).map(file => relative(prefix, file)),
  }));
}

function ancestry(procs, pid) {
  const byPid = new Map(procs.map(row => [row.pid, row]));
  const chain = [];
  for (let row = byPid.get(pid); row && chain.length < 12; row = byPid.get(row.ppid)) chain.push(`${row.pid}:${row.name}`);
  return chain;
}

/** One reading: each process that maps a native file under the prefix, with its parent chain. */
export function readMappedNatives(text) {
  const reading = JSON.parse(text);
  const list = value => (Array.isArray(value) ? value : value ? [value] : []);
  const procs = list(reading.procs);
  return list(reading.mapped).map(row => {
    const proc = procs.find(candidate => candidate.pid === row.pid);
    return { pid: row.pid, ppid: proc?.ppid, name: proc?.name, image: row.image, module: row.module, ancestry: ancestry(procs, row.pid) };
  });
}

/** Sample until stopped: what each process maps under the prefix, and when the leftover folders change. */
export function startMappingSampler(prefix, read = async () => readMappedNatives((await run(...powershell(mappedScript, prefix))).stdout), phase = () => undefined) {
  const mappings = new Map();
  const folderChanges = [];
  const failures = [];
  const restore = {};
  let stopped = false, samples = 0, last;
  const loop = (async () => {
    while (!stopped) {
      const at = new Date().toISOString();
      const restoring = phase() === 'restoring';
      if (restoring && restore.from === undefined) restore.from = at;
      if (!restoring && restore.from !== undefined && restore.to === undefined) restore.to = at;
      try {
        for (const row of await read()) {
          const key = `${row.pid}\0${row.module}`;
          const seen = mappings.get(key);
          if (seen) { seen.lastSeen = at; seen.samples += 1; } else mappings.set(key, { ...row, firstSeen: at, lastSeen: at, samples: 1 });
          if (restoring) (restore.mapped ??= {})[key] = { pid: row.pid, name: row.name, module: row.module };
        }
        samples += 1;
      } catch (error) { failures.push(String(error.message).slice(0, 200)); }
      const folders = tempPackageFolders(prefix);
      if (JSON.stringify(folders) !== JSON.stringify(last)) { folderChanges.push({ at, folders }); last = folders; }
    }
  })();
  return { async stop() { stopped = true; await loop; return { samples, mappings: [...mappings.values()], restoreWindow: { from: restore.from, to: restore.to, mapped: Object.values(restore.mapped ?? {}) }, folderChanges, failures: failures.slice(0, 10) }; } };
}

/** The update recovery record, or null when there is none. A finished update clears it by writing the
 *  literal null into the file, so the file's existence says nothing. */
export function recoveryRecord(cotalHome) {
  const file = join(cotalHome, 'update-recovery.json');
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return 'unreadable'; }
}

/** Grade the rollback and record, without grading, what npm left behind and what mapped a native file. */
export async function windowsRollbackResult({ report, update, extensionsAfter, pkg, prefix, cotalHome, id, output, cotal, check }) {
  const observations = { leftoverTempFolders: prefixLeftovers(prefix), mapping: report.windowsRollback.mapping };
  const status = await cotal('status assertion', ['status']);
  const rows = rollbackAssertions({
    update, source: report.source, owner: report.windowsRollback.owner, forced: report.windowsRollback.forced, selected: inspectInstalledUpdateRoute(pkg).selectedCliVersion,
    extensionsBefore: report.extensionsBefore, extensionsAfter: extensionsAfter.extensions, status,
    recovery: recoveryRecord(cotalHome), leftovers: observations.leftoverTempFolders,
  });
  for (const row of rows) check(row.name, row.passed, row.observed);
  if (report.windowsRollback.forced) {
    const refusalRow = rows.find(row => row.name === 'update refused for the unsafe retention folder');
    const switchRow = rows.find(row => row.name === 'refusal came after the package was replaced');
    report.windowsRollback.driveRootOwnerBranch = 'unit test only';
    report.windowsRollback.verdict = refusalVerdict({ refused: refusalRow.passed, afterSwitch: switchRow.passed, beforeSwitch: switchRow.observed.beforeSwitch });
  }
  report.windowsRollback.observations = observations;
  writeFileSync(join(output, `${id}-windows-rollback-observations.json`), `${JSON.stringify(observations, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ cell: id, windowsRollback: observations, verdict: report.windowsRollback.verdict }));
  report.result = report.assertions.every(row => row.passed) ? 'passed' : 'failed';
  report.refusal = [...report.assertions.filter(row => !row.passed).map(row => row.name), ...(report.result === 'failed' && report.windowsRollback.verdict ? [report.windowsRollback.verdict] : [])].join('\n') || undefined;
  return report;
}

/** What the forced-refusal cell tells a reader about when the product refused. The drive-root owner branch of the
 *  access check is not exercised by this cell. */
export function refusalVerdict({ refused, afterSwitch, beforeSwitch }) {
  if (!refused) return 'not refused: the product did not refuse the unsafe retention folder; drive-root-owner branch: unit test only';
  if (beforeSwitch) return 'refused before replacement, no rollback exercised; drive-root-owner branch: unit test only';
  if (!afterSwitch) return 'refused, but the output does not show the package was replaced first; drive-root-owner branch: unit test only';
  return 'refused after replacement, rollback exercised; drive-root-owner branch: unit test only';
}

/** The graded result of a refused and rolled-back update. The mapped-file and leftover readings are not graded. */
export function rollbackAssertions({ update, source, owner, forced, selected, extensionsBefore, extensionsAfter, status, recovery, leftovers }) {
  const text = `${update.stdout}${update.stderr}`;
  const refused = text.split(/\r?\n/).filter(line => line.startsWith('\u2717')).slice(0, 3);
  const refusal = forced
    ? /connector retention path is not private: .*\\installs lets another account delete its contents/i.exec(text)?.[0]
    : new RegExp(`connector retention path is not private: ${escapeRegExp(owner?.drive ?? '')} is owned by another account`, 'i').exec(text)?.[0];
  return [
    ...(forced ? [
      { name: 'unsafe retention folder made', passed: forced.acl.some(line => /\\Users:\(DC\)/i.test(line)), observed: forced },
      { name: 'update refused for the unsafe retention folder', passed: update.exit === 1 && refusal !== undefined, observed: { exit: update.exit, refusal, refusalLines: refused } },
      { name: 'refusal came after the package was replaced', passed: text.includes('installed globally, but its reconcile failed'), observed: { beforeSwitch: /no changes were made/.test(text), refusalLines: refused } },
    ] : [
      { name: 'drive root owned by another account', passed: owner.applicable, observed: owner },
      { name: 'update refused for the foreign drive root', passed: update.exit === 1 && refusal !== undefined, observed: { exit: update.exit, refusal } },
    ]),
    { name: 'previous version restored and reconciled', passed: text.includes(`cotal-ai@${source} was restored and reconciled`), observed: source },
    { name: 'selected CLI is the source version', passed: selected === source, observed: selected },
    { name: 'every extension is at the source version', passed: extensionsAfter.length > 0 && extensionsAfter.length === extensionsBefore.length && extensionsAfter.every(entry => entry.version === source), observed: extensionsAfter.map(({ pkg, version }) => ({ pkg, version })) },
    { name: 'cotal status exits zero after rollback', passed: status.exit === 0, observed: status.exit },
    { name: 'no paused recovery record after rollback', passed: recovery === null, observed: recovery },
    { name: 'no temporary package folder left in the prefix', passed: leftovers.length === 0, observed: leftovers.map(row => row.folder) },
  ];
}
