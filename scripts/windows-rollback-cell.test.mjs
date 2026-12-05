import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { foreignRootApplicability, nativeFilesIn, packageVersionIn, prefixLeftovers, readMappedNatives, recoveryRecord, startBindingCopyProbe, rollbackAssertions, skipReason, startMappingSampler, tempPackageFolders } from './windows-rollback-cell.mjs';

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

test('the binding copy probe records when the update made its private copy, what it held and when it was gone', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'binding-probe-'));
  try {
    const folder = join(temp, 'cotal-update-AbCdEf', 'cotal-update-npm-GhIjKl', '.binding-MnOpQr');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'creation.node'), 'native bytes');
    const probe = startBindingCopyProbe(temp, { hash: () => 'f'.repeat(64), acl: () => ['<folder> OWNER:(OI)(CI)(F)'] });
    await new Promise(done => setTimeout(done, 200));
    rmSync(join(temp, 'cotal-update-AbCdEf'), { recursive: true, force: true });
    await new Promise(done => setTimeout(done, 200));
    const { folders, ticks } = await probe.stop();
    assert.ok(ticks > 2);
    assert.equal(folders.length, 1);
    const [row] = folders;
    assert.equal(row.folder.replaceAll('\\', '/'), 'cotal-update-AbCdEf/cotal-update-npm-GhIjKl/.binding-MnOpQr');
    assert.deepEqual(row.files, [{ name: 'creation.node', size: 12, sha256: 'f'.repeat(64) }]);
    assert.deepEqual(row.acl, ['<folder> OWNER:(OI)(CI)(F)']);
    assert.ok(row.firstSeen <= row.lastSeen && row.lastSeen <= row.removedSeen, JSON.stringify(row));
    assert.ok(!JSON.stringify(row).includes(temp), 'paths are relative to the temp folder');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('the binding copy probe records nothing when no update makes a copy, and ignores other temp folders', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'binding-probe-'));
  try {
    mkdirSync(join(temp, 'cotal-update-AbCdEf', 'cotal-update-npm-GhIjKl', 'cache'), { recursive: true });
    mkdirSync(join(temp, 'unrelated', '.binding-X'), { recursive: true });
    const probe = startBindingCopyProbe(temp, { hash: () => 'x', acl: () => [] });
    await new Promise(done => setTimeout(done, 120));
    assert.deepEqual((await probe.stop()).folders, []);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
