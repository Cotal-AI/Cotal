import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { forceUnsafeRetentionFolder, foreignRootApplicability, refusalVerdict, nativeFilesIn, packageVersionIn, prefixLeftovers, readMappedNatives, recoveryRecord, rollbackAssertions, skipReason, startMappingSampler, tempPackageFolders } from './windows-rollback-cell.mjs';

const owner = { drive: 'D:\\', owner: 'S-1-5-20', applicable: true };
const good = () => ({
  update: { exit: 1, stdout: '', stderr: 'connector retention path is not private: D:\\ is owned by another account\nUpdate failed; cotal-ai@0.182.1 was restored and reconciled.' },
  source: '0.182.1', owner, selected: '0.182.1', status: { exit: 0 }, recovery: null, leftovers: [],
  extensionsBefore: [{ pkg: '@cotal-ai/web', version: '0.182.1' }], extensionsAfter: [{ pkg: '@cotal-ai/web', version: '0.182.1' }],
});
const failed = rows => rows.filter(row => !row.passed).map(row => row.name);

test('a drive root owned by anything but Network Service is not applicable', () => {
  assert.equal(foreignRootApplicability('D:\\a\\_temp\\cell-1', () => 'S-1-5-20').applicable, true);
  assert.deepEqual(foreignRootApplicability('D:\\a\\_temp\\cell-1', path => { assert.equal(path, 'D:\\'); return 'S-1-5-32-544'; }), { drive: 'D:\\', owner: 'S-1-5-32-544', applicable: false });
});

test('the skip reason names the drive and owner and says it is the runner, not the product', () => {
  const text = skipReason({ drive: 'D:\\', owner: 'S-1-5-32-544' });
  assert.match(text, /^drive root D:\\ owned by S-1-5-32-544, not by Network Service; refusal case not applicable\./);
  assert.match(text, /runner image, not a product fault/);
  assert.match(skipReason({ drive: 'D:\\', owner: '' }), /unreadable owner/);
});

test('the cell passes only for the refusal, the restore and a working source install', () => {
  assert.deepEqual(failed(rollbackAssertions(good())), []);
  const cases = [
    [{ owner: { ...owner, applicable: false } }, 'drive root owned by another account'],
    [{ update: { exit: 0, stdout: '', stderr: '' } }, 'update refused for the foreign drive root'],
    [{ update: { exit: 1, stdout: '', stderr: 'connector retention path is not private: C:\\x is not private' } }, 'update refused for the foreign drive root'],
    [{ update: { exit: 1, stdout: '', stderr: 'connector retention path is not private: D:\\ is owned by another account' } }, 'previous version restored and reconciled'],
    [{ selected: '0.196.0' }, 'selected CLI is the source version'],
    [{ extensionsAfter: [{ pkg: '@cotal-ai/web', version: '0.196.0' }] }, 'every extension is at the source version'],
    [{ extensionsAfter: [] }, 'every extension is at the source version'],
    [{ status: { exit: 1 } }, 'cotal status exits zero after rollback'],
    [{ recovery: { v: 1, phase: 'paused' } }, 'no paused recovery record after rollback'],
    [{ recovery: 'unreadable' }, 'no paused recovery record after rollback'],
    [{ leftovers: [{ folder: 'node_modules/.cotal-ai-AbCd1234', package: 'unreadable', natives: [] }] }, 'no temporary package folder left in the prefix'],
  ];
  for (const [change, name] of cases) assert.ok(failed(rollbackAssertions({ ...good(), ...change })).includes(name), name);
});

test('leftover folders are dot-prefixed siblings in the global node_modules, its scopes and nested node_modules', () => {
  const prefix = mkdtempSync(join(tmpdir(), 'rollback-cell-'));
  try {
    const modules = join(prefix, 'node_modules');
    for (const dir of ['cotal-ai/node_modules/@cotal-ai/workspace', '.bin', '.cotal-ai-AbCd1234', '@cotal-ai/.workspace-XyZ98765/build/Release/win32-x64', '@cotal-ai/seat', 'cotal-ai/node_modules/.nested-QqQ']) mkdirSync(join(modules, dir), { recursive: true });
    writeFileSync(join(modules, '@cotal-ai/.workspace-XyZ98765/build/Release/win32-x64/creation.node'), 'x');
    assert.deepEqual(tempPackageFolders(prefix).map(path => path.slice(modules.length + 1).replaceAll('\\', '/')),
      ['.cotal-ai-AbCd1234', '@cotal-ai/.workspace-XyZ98765', 'cotal-ai/node_modules/.nested-QqQ']);
    assert.deepEqual(nativeFilesIn(join(modules, '@cotal-ai/.workspace-XyZ98765')).map(path => path.split(/[\\/]/).pop()), ['creation.node']);
    assert.deepEqual(tempPackageFolders(join(prefix, 'missing')), []);
    const leftover = join(modules, '@cotal-ai/.workspace-XyZ98765');
    assert.equal(packageVersionIn(leftover), 'unreadable');
    writeFileSync(join(leftover, 'package.json'), '{"name":"@cotal-ai/workspace","version":"0.196.0"}');
    assert.deepEqual(packageVersionIn(leftover), { name: '@cotal-ai/workspace', version: '0.196.0' });
    writeFileSync(join(leftover, 'package.json'), '{not json');
    assert.equal(packageVersionIn(leftover), 'unreadable');
    writeFileSync(join(leftover, 'package.json'), '{"name":"x"}');
    assert.equal(packageVersionIn(leftover), 'unreadable');
    assert.equal(packageVersionIn(join(prefix, 'missing')), 'unreadable');
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});

test('a reading names each process that maps a native file, with its parent chain and no command line', () => {
  const reading = JSON.stringify({
    procs: [{ pid: 10, ppid: 1, name: 'node.exe' }, { pid: 20, ppid: 10, name: 'node.exe' }, { pid: 30, ppid: 20, name: 'node.exe' }],
    mapped: { pid: 30, image: 'C:\\node.exe', module: 'D:\\p\\node_modules\\@cotal-ai\\workspace\\build\\Release\\win32-x64\\creation.node' },
  });
  const [row] = readMappedNatives(reading);
  assert.deepEqual(Object.keys(row).sort(), ['ancestry', 'image', 'module', 'name', 'pid', 'ppid']);
  assert.deepEqual(row.ancestry, ['30:node.exe', '20:node.exe', '10:node.exe']);
  assert.deepEqual(readMappedNatives(JSON.stringify({ procs: [], mapped: [] })), []);
});

test('the sampler keeps one row per process and module and stops cleanly', async () => {
  const prefix = mkdtempSync(join(tmpdir(), 'rollback-cell-'));
  try {
    const row = { pid: 5, ppid: 1, name: 'node.exe', image: 'C:\\node.exe', module: 'D:\\p\\a.node', ancestry: ['5:node.exe'] };
    let reads = 0;
    const sampler = startMappingSampler(prefix, async () => { reads += 1; if (reads === 3) throw new Error('read failed'); await new Promise(done => setTimeout(done, 5)); return [row]; });
    await new Promise(done => setTimeout(done, 60));
    const result = await sampler.stop();
    assert.equal(result.mappings.length, 1);
    assert.ok(result.mappings[0].samples > 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.samples + 1, reads);
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});

test('a cleared recovery record is the literal null, which is no record, while a real or damaged one is', () => {
  const home = mkdtempSync(join(tmpdir(), 'rollback-recovery-'));
  try {
    assert.equal(recoveryRecord(home), null);
    writeFileSync(join(home, 'update-recovery.json'), 'null\n');
    assert.equal(recoveryRecord(home), null);
    writeFileSync(join(home, 'update-recovery.json'), '{"v":1,"phase":"paused"}\n');
    assert.deepEqual(recoveryRecord(home), { v: 1, phase: 'paused' });
    writeFileSync(join(home, 'update-recovery.json'), '{not json');
    assert.equal(recoveryRecord(home), 'unreadable');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('prefix leftovers list each temporary folder below the prefix with its package version and native files', () => {
  const prefix = mkdtempSync(join(tmpdir(), 'rollback-leftovers-'));
  try {
    assert.deepEqual(prefixLeftovers(prefix), []);
    const modules = join(prefix, 'node_modules');
    const leftover = join(modules, '.cotal-ai-AbCd1234', 'node_modules', '@cotal-ai', 'workspace', 'build', 'Release', 'win32-x64');
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'creation.node'), 'x');
    mkdirSync(join(modules, '@cotal-ai', 'seat'), { recursive: true });
    writeFileSync(join(modules, '.cotal-ai-AbCd1234', 'package.json'), '{"name":"cotal-ai","version":"0.182.1"}');
    const [row, ...rest] = prefixLeftovers(prefix);
    assert.equal(rest.length, 0);
    assert.equal(row.folder.replaceAll('\\', '/'), 'node_modules/.cotal-ai-AbCd1234');
    assert.deepEqual(row.package, { name: 'cotal-ai', version: '0.182.1' });
    assert.deepEqual(row.natives.map(file => file.replaceAll('\\', '/')), ['node_modules/.cotal-ai-AbCd1234/node_modules/@cotal-ai/workspace/build/Release/win32-x64/creation.node']);
    assert.ok(!row.folder.startsWith(prefix), 'paths are relative to the prefix, so no runner path is recorded');
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});

test('the sampler splits what it saw into the restore window taken from the recovery record', async () => {
  const prefix = mkdtempSync(join(tmpdir(), 'rollback-window-'));
  try {
    const row = module => ({ pid: 5, ppid: 1, name: 'node.exe', image: 'C:\\node.exe', module, ancestry: ['5:node.exe'] });
    const phases = [undefined, 'replacing', 'replacing', 'restoring', 'restoring', undefined, undefined];
    let tick = -1;
    // phase() is read once at the start of each tick, then read() maps a file named for that same tick.
    const sampler = startMappingSampler(prefix, async () => { await new Promise(done => setTimeout(done, 5)); return [row(`D:\\p\\tick-${tick}.node`)]; },
      () => phases[Math.min(++tick, phases.length - 1)]);
    await new Promise(done => setTimeout(done, 120));
    const { restoreWindow, mappings } = await sampler.stop();
    assert.ok(restoreWindow.from && restoreWindow.to && restoreWindow.from <= restoreWindow.to, JSON.stringify(restoreWindow));
    assert.ok(restoreWindow.mapped.length > 0 && restoreWindow.mapped.length < mappings.length, 'only what was mapped while restoring is in the window');
    assert.ok(restoreWindow.mapped.every(entry => /tick-[34]\.node$/.test(entry.module)), JSON.stringify(restoreWindow.mapped));
    const quiet = startMappingSampler(prefix, async () => { await new Promise(done => setTimeout(done, 5)); return []; }, () => undefined);
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual((await quiet.stop()).restoreWindow, { from: undefined, to: undefined, mapped: [] });
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});

const forced = { folder: 'installs', acl: ['<folder> BUILTIN\\Users:(DC)', 'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)'] };
const aclRun = () => ({ ...good(), owner: undefined, forced,
  update: { exit: 1, stdout: '\u2717 cotal-ai@0.197.2 installed globally, but its reconcile failed: process exited 1', stderr: '\u2717 connector retention path is not private: C:\\cfg\\Cotal\\installs lets another account delete its contents\nUpdate failed; cotal-ai@0.182.1 was restored and reconciled.' } });

test('the ACL mode grades the folder it made, the product refusal on it, and that the package was replaced before it', () => {
  assert.deepEqual(failed(rollbackAssertions(aclRun())), []);
  const names = rollbackAssertions(aclRun()).map(row => row.name);
  assert.ok(names.includes('unsafe retention folder made') && names.includes('update refused for the unsafe retention folder') && names.includes('refusal came after the package was replaced'));
  assert.ok(!names.includes('drive root owned by another account'), 'no drive-root row in ACL mode');
});

test('the ACL mode fails with the reason when the folder was not made, nothing refused, or the update stopped before the switch', () => {
  assert.ok(failed(rollbackAssertions({ ...aclRun(), forced: { folder: 'installs', acl: ['<folder> NT AUTHORITY\\SYSTEM:(OI)(CI)(F)'] } })).includes('unsafe retention folder made'));
  const okay = { exit: 1, stdout: '', stderr: 'cotal-ai@0.182.1 was restored and reconciled' };
  assert.ok(failed(rollbackAssertions({ ...aclRun(), update: { ...okay, exit: 0 } })).includes('update refused for the unsafe retention folder'));
  const early = { exit: 1, stdout: '', stderr: '\u2717 connector retention path is not private: C:\\cfg\\Cotal\\installs lets another account delete its contents\nThis installation cannot update itself from this account; no changes were made' };
  const rows = rollbackAssertions({ ...aclRun(), update: early });
  assert.ok(failed(rows).includes('refusal came after the package was replaced'));
  assert.equal(rows.find(row => row.name === 'refusal came after the package was replaced').observed.beforeSwitch, true, 'the row says the refusal came before the switch');
  const driveSentence = { exit: 1, stdout: '', stderr: '\u2717 connector retention path is not private: D:\\ is owned by another account\ncotal-ai@0.182.1 was restored and reconciled' };
  assert.ok(failed(rollbackAssertions({ ...aclRun(), update: driveSentence })).includes('update refused for the unsafe retention folder'), 'the drive-root sentence does not satisfy the ACL cell');
});

test('the unsafe folder is made inside the config and its access list is read back with the path hidden', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-acl-'));
  try {
    const calls = [];
    const icacls = args => { calls.push(args); return args.length === 1 ? `${args[0]} BUILTIN\\Users:(DC)\n  NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n` : ''; };
    const made = forceUnsafeRetentionFolder(dir, { icacls });
    assert.deepEqual(calls[0].slice(1), ['/grant', '*S-1-5-32-545:(DC)']);
    assert.equal(calls[0][0], join(dir, 'installs'));
    assert.deepEqual(made, { folder: 'installs', acl: ['<folder> BUILTIN\\Users:(DC)', 'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)'] });
    assert.ok(!JSON.stringify(made).includes(dir), 'no runner path in the record');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the forced-refusal cell says plainly when it refused, whether the rollback ran, and that the drive-root branch is a unit test', () => {
  const tail = '; drive-root-owner branch: unit test only';
  assert.equal(refusalVerdict({ refused: true, afterSwitch: true, beforeSwitch: false }), 'refused after replacement, rollback exercised' + tail);
  assert.equal(refusalVerdict({ refused: true, afterSwitch: false, beforeSwitch: true }), 'refused before replacement, no rollback exercised' + tail);
  assert.match(refusalVerdict({ refused: false, afterSwitch: false, beforeSwitch: false }), /^not refused/);
  assert.match(refusalVerdict({ refused: true, afterSwitch: false, beforeSwitch: false }), /does not show the package was replaced first/);
  for (const state of [{ refused: true, afterSwitch: true }, { refused: true, beforeSwitch: true }, { refused: false }]) assert.ok(refusalVerdict(state).endsWith(tail));
});

test('a forced-refusal cell that refused before replacement fails and carries the plain sentence in its refusal text', async () => {
  const early = { exit: 1, stdout: '', stderr: '\u2717 connector retention path is not private: C:\\cfg\\Cotal\\installs lets another account delete its contents\nThis installation cannot update itself from this account; no changes were made' };
  const rows = rollbackAssertions({ ...aclRun(), update: early });
  const switchRow = rows.find(row => row.name === 'refusal came after the package was replaced');
  assert.equal(switchRow.passed, false, 'the cell does not pass');
  assert.equal(refusalVerdict({ refused: rows.find(row => row.name === 'update refused for the unsafe retention folder').passed, afterSwitch: switchRow.passed, beforeSwitch: switchRow.observed.beforeSwitch }),
    'refused before replacement, no rollback exercised; drive-root-owner branch: unit test only');
});
