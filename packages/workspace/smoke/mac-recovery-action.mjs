import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

assert.equal(process.platform, 'darwin');
process.umask(0o077);
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mac-recovery-')));
const env = { HOME: root, PATH: process.env.PATH, COTAL_HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), TMPDIR: root, LC_ALL: 'C', TZ: 'UTC' };
Object.assign(process.env, env);
const api = new URL('../dist/index.js', import.meta.url).href;
const w = await import(api);
try {
  const snapshot = join(env.XDG_CONFIG_HOME, 'cotal', '.update-snapshot-local');
  mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  const release = w.claimUpdateClosureAccess();
  try {
    const owner = w.updateClosureOwner();
    assert.ok(owner.start);
    w.writeUpdateRecovery({ previous: '0.165.4', target: '0.165.5', installed: '0.165.4', phase: 'replacing', reason: 'fixture', owner, snapshot });
    const actions = [];
    for (const TZ of ['UTC', 'Asia/Beirut']) {
      const read = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { readUpdateRecovery, recoveryDisposition, installationWriter } from ${JSON.stringify(api)};
        const record = readUpdateRecovery();
        assert.equal(record.owner.pid, process.ppid);
        assert.equal(installationWriter()?.pid, process.ppid);
        const result = recoveryDisposition(record);
        assert.equal(result.problem, undefined);
        console.log(result.action);
      `], { env: { ...env, TZ }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 15000 });
      assert.equal(read.status, 0);
      const action = read.stdout.trim();
      console.log(`${TZ} with live closure and intact snapshot: ${action}`);
      actions.push(action);
    }
    assert.deepEqual(actions, ['active', 'active']);
  } finally { release(); }
} finally { rmSync(root, { force: true, recursive: true }); }
