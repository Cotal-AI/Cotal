// Exercise the real archive cache writer and cleaner. Only the npm response is a stand-in.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { collectUpdateCaches } from '../dist/commands/update-caches.js';
import { checkReleaseArchives } from '../dist/commands/update-release.js';
import { enterUpdateFolder } from '../dist/commands/update-services.js';

assert.equal(process.platform, 'darwin');
process.umask(0o077);
const version = '0.165.4';
const action = process.argv[2];
if (action) {
  const root = realpathSync.native(tmpdir());
  assert.match(basename(root), /^cache-owner-[a-zA-Z0-9]{6}$/);
  assert.equal(root, process.env.HOME);
  if (action === 'clean') collectUpdateCaches(root);
  else if (action === 'leave') {
    enterUpdateFolder(mkdtempSync(join(root, 'cotal-update-')), [process.env]);
    await checkReleaseArchives(version, { npmAsync: async () => process.exit(0) }, false);
    throw new Error('archive writer not reached');
  } else throw new Error('unknown action');
} else {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cache-owner-')));
  const child = (mode, TZ) => {
    const result = spawnSync(process.execPath, [import.meta.filename, mode], {
      env: { HOME: root, TMPDIR: root, PATH: process.env.PATH, LC_ALL: 'C', TZ }, timeout: 30000, stdio: 'inherit',
    });
    assert.equal(result.status, 0, `${mode} failed`);
    return result.pid;
  };
  try {
    const ended = child('leave', 'UTC');
    const dir = join(root, readdirSync(root).find(name => name.startsWith('cotal-update-')));
    const gone = join(dir, readdirSync(dir).find(name => name.startsWith('cotal-release-check-')));
    assert.equal(Number(readFileSync(join(gone, '.owner'), 'utf8').split('\n')[0]), ended);
    child('clean', 'UTC');
    assert.ok(!existsSync(gone));
    console.log('PASS exited writer cache removed');
    const scratch = mkdtempSync(join(root, 'cotal-update-'));
    const leave = enterUpdateFolder(scratch, [process.env]);
    let cache, same, across;
    try {
      await checkReleaseArchives(version, { npmAsync: async (args, path) => {
        if (args[0] === 'view') {
          cache = path;
          assert.equal(dirname(cache), scratch);
          const owner = join(cache, '.owner'), bytes = readFileSync(owner);
          assert.equal(Number(bytes.toString().split('\n')[0]), process.pid);
          assert.ok(!readdirSync(cache).some(n => n.startsWith('.worker-')));
          const retained = () => existsSync(owner) && readFileSync(owner).equals(bytes);
          child('clean', 'UTC'); same = retained();
          child('clean', 'Asia/Beirut'); across = retained();
        }
        return { status: 0, stderr: '', stdout: JSON.stringify({ name: 'cotal-ai', version, dist: { tarball: 'https://example.invalid/a.tgz', integrity: 'fixture' } }) };
      } }, false);
    } finally { leave(); }
    assert.ok(cache && !existsSync(cache), 'writer removes its own cache');
    console.log(`live archive owner: same zone retained=${same}, different zone retained=${across}`);
    assert.equal(same, true);
    assert.equal(across, true, 'another time zone must not remove the live archive cache');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
