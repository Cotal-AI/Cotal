import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeOwnerCase, ownerRepairAssertions, ownerRepairVerdict, readAcl, readFolderAfter } from './windows-owner-repair-cell.mjs';

const ADMIN = 'S-1-5-32-544', NS = 'S-1-5-20', ME = 'S-1-5-21-1-2-3-500';
const ACL = ['<folder> NT AUTHORITY\\SYSTEM:(OI)(CI)(F)', 'BUILTIN\\Administrators:(OI)(CI)(F)', 'runner\\me:(OI)(CI)(F)'];
const ACL_USERS = [...ACL, 'BUILTIN\\Users:(M)'];
const update = (exit, text = '') => ({ exit, stdout: '', stderr: text });
const today = '\u2717 connector retention path is not private: C:\\Users\\me\\Cotal\\installs is owned by another account';
const refusal = "\u2717 Cotal couldn't update because one of its folders belongs to another account on this computer. Someone who manages this computer needs to make that folder yours again.";
const repaired = 'Made your account the owner of C:\\Users\\me\\Cotal\\installs';
const good = { selected: '0.198.0', recovery: null, statusExit: 0 };
const rows = (mode, input) => Object.fromEntries(ownerRepairAssertions({ mode, source: '0.183.0', target: '0.198.0', ...input }).map(row => [row.name, row.passed]));
const made = (mode, over = {}) => ({ mode, folder: 'installs', ownerBefore: ME, wanted: mode === 'other-owner' ? NS : ADMIN, ownerSet: mode === 'other-owner' ? NS : ADMIN, acl: mode === 'write-acl' ? ACL_USERS : ACL, ...over });

test('each case makes the folder with the right owner and access list, by SID, and reads it back with the path hidden', () => {
  for (const [mode, owner, grants] of [['repair', ADMIN, 0], ['other-owner', NS, 0], ['write-acl', ADMIN, 1]]) {
    const dir = mkdtempSync(join(tmpdir(), 'owner-repair-'));
    try {
      const calls = [], owners = [ME, owner];
      const result = makeOwnerCase(dir, mode, { icacls: args => { calls.push(args); return args.length === 1 ? `${args[0]} SYSTEM:(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n` : ''; }, owner: () => owners.shift() });
      const installs = join(dir, 'installs');
      assert.equal(calls.filter(args => args[1] === '/grant').length, grants);
      if (grants) assert.deepEqual(calls[0], [installs, '/grant', '*S-1-5-32-545:(M)']);
      assert.deepEqual(calls.find(args => args[1] === '/setowner'), [installs, '/setowner', `*${owner}`]);
      assert.equal(result.ownerSet, owner);
      assert.ok(!JSON.stringify(result).includes(dir), 'no runner path in the record');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a case that could not be made is recorded and fails the first row, so it is a fixture fault', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-repair-'));
  try {
    const result = makeOwnerCase(dir, 'repair', { icacls: () => { throw new Error('Access is denied.'); }, owner: () => ME });
    assert.match(result.error, /Access is denied/);
    assert.equal(rows('repair', { made: result, update: update(0, repaired), machine: good, folder: { owner: ME, self: ME, acl: ACL } })['folder made as the case requires'], false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('repair case: red as today (refused, rolled back) and green with the owner repaired and the update completed', () => {
  const m = made('repair');
  const red = rows('repair', { made: m, update: update(1, refusal), machine: { selected: '0.183.0', recovery: null, statusExit: 0 }, folder: { owner: ADMIN, self: ME, acl: ACL } });
  assert.deepEqual(Object.entries(red).filter(([, passed]) => !passed).map(([name]) => name), ['update completed', 'selected CLI is the target', 'folder owner is now the account', 'owner change reported']);
  const green = rows('repair', { made: m, update: update(0, repaired), machine: good, folder: { owner: ME, self: ME, acl: ACL } });
  assert.ok(Object.values(green).every(Boolean), JSON.stringify(green));
});

test('repair case: a changed access list, a wrong owner or a missing report each fail', () => {
  const m = made('repair'), base = { made: m, update: update(0, repaired), machine: good, folder: { owner: ME, self: ME, acl: ACL } };
  assert.equal(rows('repair', { ...base, folder: { ...base.folder, acl: ACL_USERS } })['access list unchanged'], false);
  assert.equal(rows('repair', { ...base, folder: { ...base.folder, owner: ADMIN } })['folder owner is now the account'], false);
  assert.equal(rows('repair', { ...base, update: update(0, '') })['owner change reported'], false);
  assert.equal(rows('repair', { ...base, folder: { error: 'icacls failed' } })['folder owner is now the account'], false);
});

test('negative cases: refuse with the approved sentence, owner and access list untouched, source restored, no owner change reported', () => {
  for (const mode of ['other-owner', 'write-acl']) {
    const m = made(mode), owner = m.ownerSet;
    const ok = rows(mode, { made: m, update: update(1, refusal), machine: { selected: '0.183.0', recovery: null, statusExit: 0 }, folder: { owner, self: ME, acl: m.acl } });
    assert.ok(Object.values(ok).every(Boolean), `${mode}: ${JSON.stringify(ok)}`);
    assert.equal(rows(mode, { made: m, update: update(1, `${refusal}\n${repaired}`), machine: { selected: '0.183.0', recovery: null, statusExit: 0 }, folder: { owner, self: ME, acl: m.acl } })['no owner change reported'], false);
    assert.equal(rows(mode, { made: m, update: update(1, refusal), machine: { selected: '0.183.0', recovery: null, statusExit: 0 }, folder: { owner: ME, self: ME, acl: m.acl } })['owner and access list unchanged'], false, 'a changed owner is a failure');
    assert.equal(rows(mode, { made: m, update: update(1, refusal), machine: { selected: '0.183.0', recovery: null, statusExit: 0 }, folder: { owner, self: ME, acl: ACL } })['owner and access list unchanged'], mode === 'write-acl' ? false : true);
    assert.equal(rows(mode, { made: m, update: update(0, ''), machine: good, folder: { owner, self: ME, acl: m.acl } })['update refused with the approved sentence'], false, 'an update that completed on a refusal case is a failure');
  }
});

test('the verdict separates a fixture fault from a product result', () => {
  const grade = (mode, input) => ownerRepairVerdict({ mode, rows: ownerRepairAssertions({ mode, source: '0.183.0', target: '0.198.0', ...input }) });
  assert.match(grade('repair', { made: made('repair', { ownerSet: ME }), update: update(0, repaired), machine: good, folder: { owner: ME, self: ME, acl: ACL } }), /fixture fault/);
  assert.match(grade('repair', { made: made('repair'), update: update(1, refusal), machine: good, folder: { owner: ADMIN, self: ME, acl: ACL } }), /^the update did not repair the folder owner: /);
  assert.equal(grade('repair', { made: made('repair'), update: update(0, repaired), machine: good, folder: { owner: ME, self: ME, acl: ACL } }), 'the update repaired the folder owner and completed');
});

test('readFolderAfter reads the owner, the access list and the account SID, and records a failure', () => {
  const folder = join('cfg', 'installs');
  const result = readFolderAfter('cfg', { icacls: () => `${folder} SYSTEM:(F)\n`, owner: () => ME, self: () => ME });
  assert.deepEqual(result, { owner: ME, acl: ['<folder> SYSTEM:(F)'], self: ME });
  assert.match(readFolderAfter('cfg', { icacls: () => { throw new Error('gone'); }, owner: () => ME, self: () => ME }).error, /gone/);
  assert.deepEqual(readAcl('X', () => 'X a\nSuccessfully processed 1 files\n'), ['<folder> a']);
});
