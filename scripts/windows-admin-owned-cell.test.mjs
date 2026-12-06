import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminOwnedAssertions, adminOwnedVerdict, makeAdministratorsOwnedFolder } from './windows-admin-owned-cell.mjs';

const ADMIN = 'S-1-5-32-544', ME = 'S-1-5-21-1-2-3-1001';
const made = { folder: 'installs', ownerBefore: ME, ownerAfter: ADMIN };
const clean = { recovery: null, selected: '0.183.0', statusExit: 0, statusLines: [] };
const stuck = { recovery: { phase: 'paused' }, selected: '0.197.1', statusExit: 1, statusLines: [] };
const refused = { exit: 1, stdout: '', stderr: '\u2717 connector retention path is not private: C:\\cfg\\Cotal\\installs is owned by another account' };
const ok = { exit: 0, stdout: '', stderr: '' };
const graded = input => Object.fromEntries(adminOwnedAssertions({ source: '0.183.0', ...input }).map(row => [row.name, row.passed]));

test('the folder is made in the config and its owner is set to Administrators by SID, and read back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-owned-'));
  try {
    const calls = [], owners = [ME, ADMIN];
    const result = makeAdministratorsOwnedFolder(dir, { icacls: args => { calls.push(args); return ''; }, owner: () => owners.shift() });
    assert.deepEqual(calls, [[join(dir, 'installs'), '/setowner', '*S-1-5-32-544']]);
    assert.deepEqual(result, made);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a folder that could not be made is recorded, so the first row fails and the fault is the fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-owned-'));
  try {
    const result = makeAdministratorsOwnedFolder(dir, { icacls: () => { throw new Error('Access is denied.'); }, owner: () => ME });
    assert.match(result.error, /Access is denied/);
    assert.equal(graded({ made: result, first: refused, afterFirst: clean })['retention folder owned by Administrators'], false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('red for the product fault: the refused state is stuck and the update it names does not restore it', () => {
  const rows = graded({ made, first: refused, afterFirst: stuck, second: refused, afterSecond: stuck });
  assert.deepEqual(rows, { 'retention folder owned by Administrators': true, 'first update did not complete': true, 'command the refusal names works from the refused state': false });
});

test('green: the update from the refused state restores the source, or the first update left nothing to repair', () => {
  assert.equal(graded({ made, first: refused, afterFirst: stuck, second: ok, afterSecond: clean })['command the refusal names works from the refused state'], true);
  assert.equal(graded({ made, first: refused, afterFirst: clean })['command the refusal names works from the refused state'], true);
});

test('a restored machine on the wrong release, or one whose status fails, is not restored', () => {
  const wrong = { ...clean, selected: '0.197.1' };
  assert.equal(graded({ made, first: refused, afterFirst: stuck, second: ok, afterSecond: wrong })['command the refusal names works from the refused state'], false);
  assert.equal(graded({ made, first: refused, afterFirst: stuck, second: ok, afterSecond: { ...clean, statusExit: 1 } })['command the refusal names works from the refused state'], false);
});

test('a first update that completed means the trigger was not reached, and the cell fails on that row, not on the product', () => {
  assert.equal(graded({ made, first: ok, afterFirst: clean })['first update did not complete'], false);
  assert.match(adminOwnedVerdict({ firstFailed: false, stuck: false, restored: true }), /not reproduced \(trigger not reached\)/);
});

test('the verdict names what the first update left and what the second did', () => {
  assert.match(adminOwnedVerdict({ firstFailed: true, stuck: true, restored: false }), /did not restore the source from that state/);
  assert.match(adminOwnedVerdict({ firstFailed: true, stuck: true, restored: true }), /restored the source from that state/);
  assert.match(adminOwnedVerdict({ firstFailed: true, stuck: false, restored: true }), /left no recovery record/);
});

test('the tree variant sets the owner of the whole config with its contents, and the first row needs the config owned too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-owned-'));
  try {
    const calls = [], owners = [ME, ADMIN, ADMIN];
    const result = makeAdministratorsOwnedFolder(dir, { tree: true, icacls: args => { calls.push(args); return ''; }, owner: () => owners.shift() });
    assert.deepEqual(calls, [[dir, '/setowner', '*S-1-5-32-544', '/t', '/c']]);
    assert.deepEqual(result, { ...made, tree: true, configOwnerAfter: ADMIN });
    assert.equal(graded({ made: result, first: refused, afterFirst: clean })['retention folder owned by Administrators'], true);
    assert.equal(graded({ made: { ...result, configOwnerAfter: ME }, first: refused, afterFirst: clean })['retention folder owned by Administrators'], false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
