import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { countEvidenceSecrets } from './evidence-secret-count.mjs';

const script = fileURLToPath(new URL('./evidence-secret-count.mjs', import.meta.url));
const seed = 'SU' + 'A'.repeat(56);
const jwt = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJlZDI1NTE5In0.eyJzdWIiOiJ1In0.c2ln';

test('evidence count finds seeds, PEM blocks and JWTs in every regular file, not through symlinks', t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'report.json'), JSON.stringify({ stdout: `creds ${seed}\n-----BEGIN NATS USER JWT-----\n${jwt}` }));
  writeFileSync(join(root, 'nested', 'cell.log'), `token ${jwt} and ${jwt}`);
  const outside = mkdtempSync(join(tmpdir(), 'evidence-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret'), seed);
  symlinkSync(join(outside, 'secret'), join(root, 'link'));
  assert.deepEqual(countEvidenceSecrets(root), { files: 2, seed: 2, jwt: 3, compressed: 0 });
  assert.deepEqual(countEvidenceSecrets(join(root, 'absent')), { files: 0, seed: 0, jwt: 0, compressed: 0 });
});

test('evidence count prints counts only and fails unless both are zero', t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'clean.json'), JSON.stringify({ outcome: 'reached', owner: 'u_owner' }));
  const clean = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout, 'evidence files: 1\nseed/BEGIN matches: 0\nJWT matches: 0\ncompressed files: 0\n');
  writeFileSync(join(root, 'leak.log'), `${seed} ${jwt}`);
  const leak = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  assert.equal(leak.status, 1);
  assert.equal(leak.stdout, 'evidence files: 2\nseed/BEGIN matches: 1\nJWT matches: 1\ncompressed files: 0\n');
  assert(!`${leak.stdout}${leak.stderr}`.includes(seed) && !`${leak.stdout}${leak.stderr}`.includes('eyJ'), 'no matching text is printed');
});

// Planted values come from a fixed base32 alphabet, never from a real key.
const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const body = length => Array.from({ length }, (_, i) => base32[i % base32.length]).join('');

test('a whole seed of each type Cotal holds counts once, and a 56-character public key never counts', () => {
  const seeds = ['U', 'O', 'A', 'N', 'C', 'X'].map(type => `S${type}${body(56)}`);
  const publicKeys = ['U', 'N', 'A'].map(type => `${type}${body(10)}SA${body(43)}`);
  const cutShort = `SU${body(40)}`;
  const inLongerRun = `AB${seeds[0]}`;
  const root = mkdtempSync(join(tmpdir(), 'evidence-count-'));
  try {
    writeFileSync(join(root, 'seeds.log'), seeds.map(seed => `seed=${seed}\n`).join(''));
    assert.deepEqual(countEvidenceSecrets(root), { files: 1, seed: 6, jwt: 0, compressed: 0 });
    writeFileSync(join(root, 'seeds.log'), [...publicKeys.map(key => `req=${key}`), cutShort, inLongerRun].join('\n'));
    assert.deepEqual(countEvidenceSecrets(root), { files: 1, seed: 0, jwt: 0, compressed: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a compressed file of any kind stops the upload with one fixed sentence', t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'journal.gz'), gzipSync(Buffer.from(`seed=${seed}\n`)));
  const planted = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  assert.equal(planted.status, 1);
  assert.equal(planted.stdout, 'evidence files: 1\nseed/BEGIN matches: 0\nJWT matches: 0\ncompressed files: 1\n');
  assert.equal(planted.stderr, 'compressed files are not read for secret-shaped strings; the evidence is not uploaded\n');
  rmSync(join(root, 'journal.gz'));
  const magic = { zip: [0x50, 0x4b, 0x03, 0x04], xz: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], zstd: [0x28, 0xb5, 0x2f, 0xfd] };
  for (const [name, bytes] of Object.entries(magic)) writeFileSync(join(root, `planted.${name}`), Buffer.concat([Buffer.from(bytes), Buffer.from('payload')]));
  assert.deepEqual(countEvidenceSecrets(root), { files: 3, seed: 0, jwt: 0, compressed: 3 });
});

test('a file named .gz that holds plain text is scanned, not counted as compressed', t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'named-only.gz'), `seed=${seed}\n`);
  assert.deepEqual(countEvidenceSecrets(root), { files: 1, seed: 1, jwt: 0, compressed: 0 });
});
