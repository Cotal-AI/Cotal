import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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

/** The drive root the cell stays on must be owned by Network Service, or the product has nothing to refuse. */
export function foreignRootApplicability(path, read = target => execFileSync(...powershell(ownerScript, target)).trim()) {
  const drive = win32.parse(path).root;
  const owner = read(drive);
  return { drive, owner, applicable: owner === NETWORK_SERVICE };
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

/** The update's private copy of the identity helper lives in `<TEMP>\cotal-update-*\cotal-update-npm-*\.binding-*`.
 *  Walk `temp` for such a folder and record, per folder, when it was first and last seen, the file name, size and
 *  sha256 of what it holds, and its access list as `icacls` prints it. The folder is removed with the update, so
 *  the last reading and the first missing reading are what show creation and removal. Names and hashes only. */
export function startBindingCopyProbe(temp, { list = bindingFolders, hash = file => createHash('sha256').update(readFileSync(file)).digest('hex'), acl = aclOf } = {}) {
  const seen = new Map();
  let stopped = false, ticks = 0;
  const loop = (async () => {
    while (!stopped) {
      const at = new Date().toISOString();
      const now = new Set();
      for (const folder of list(temp)) {
        now.add(folder);
        let row = seen.get(folder);
        if (!row) { row = { folder: relative(temp, folder), firstSeen: at, files: [] }; seen.set(folder, row); }
        row.lastSeen = at;
        try {
          row.files = readdirSync(folder).map(name => { const file = join(folder, name); return { name, size: statSync(file).size, sha256: hash(file) }; });
          row.acl ??= acl(folder);
        } catch (error) { row.unreadable = String(error.code ?? error.message).slice(0, 60); }
      }
      for (const [folder, row] of seen) if (!now.has(folder) && row.removedSeen === undefined) row.removedSeen = at;
      ticks += 1;
      await new Promise(done => setTimeout(done, 50));
    }
  })();
  return { async stop() { stopped = true; await loop; return { ticks, folders: [...seen.values()] }; } };
}

function bindingFolders(temp) {
  const found = [];
  const names = dir => { try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };
  for (const scratch of names(temp).filter(name => name.startsWith('cotal-update-')))
    for (const cache of names(join(temp, scratch)).filter(name => name.startsWith('cotal-update-npm-')))
      for (const binding of names(join(temp, scratch, cache)).filter(name => name.startsWith('.binding-'))) found.push(join(temp, scratch, cache, binding));
  return found;
}

function aclOf(folder) {
  // icacls prints the first entry on the folder's own line, so keep that line with the path replaced.
  try { return execFileSync('icacls.exe', [folder], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).map(line => line.replace(folder, '<folder>').trim()).filter(line => line && !/^Successfully processed/i.test(line)).slice(0, 12); }
  catch (error) { return `unreadable: ${String(error.message).slice(0, 80)}`; }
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
    update, source: report.source, owner: report.windowsRollback.owner, selected: inspectInstalledUpdateRoute(pkg).selectedCliVersion,
    extensionsBefore: report.extensionsBefore, extensionsAfter: extensionsAfter.extensions, status,
    recovery: recoveryRecord(cotalHome), leftovers: observations.leftoverTempFolders,
  });
  for (const row of rows) check(row.name, row.passed, row.observed);
  report.windowsRollback.observations = observations;
  writeFileSync(join(output, `${id}-windows-rollback-observations.json`), `${JSON.stringify(observations, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ cell: id, windowsRollback: observations }));
  report.result = report.assertions.every(row => row.passed) ? 'passed' : 'failed';
  report.refusal = report.assertions.filter(row => !row.passed).map(row => row.name).join('\n') || undefined;
  return report;
}

/** The graded result of a refused and rolled-back update. The mapped-file and leftover readings are not graded. */
export function rollbackAssertions({ update, source, owner, selected, extensionsBefore, extensionsAfter, status, recovery, leftovers }) {
  const text = `${update.stdout}${update.stderr}`;
  const refusal = new RegExp(`connector retention path is not private: ${escapeRegExp(owner.drive)} is owned by another account`, 'i').exec(text)?.[0];
  return [
    { name: 'drive root owned by another account', passed: owner.applicable, observed: owner },
    { name: 'update refused for the foreign drive root', passed: update.exit === 1 && refusal !== undefined, observed: { exit: update.exit, refusal } },
    { name: 'previous version restored and reconciled', passed: text.includes(`cotal-ai@${source} was restored and reconciled`), observed: source },
    { name: 'selected CLI is the source version', passed: selected === source, observed: selected },
    { name: 'every extension is at the source version', passed: extensionsAfter.length > 0 && extensionsAfter.length === extensionsBefore.length && extensionsAfter.every(entry => entry.version === source), observed: extensionsAfter.map(({ pkg, version }) => ({ pkg, version })) },
    { name: 'cotal status exits zero after rollback', passed: status.exit === 0, observed: status.exit },
    { name: 'no paused recovery record after rollback', passed: recovery === null, observed: recovery },
    { name: 'no temporary package folder left in the prefix', passed: leftovers.length === 0, observed: leftovers.map(row => row.folder) },
  ];
}
