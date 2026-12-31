import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function openedEntries(trace, entries) {
  return entries.filter(entry => trace.split('\n').some(line => {
    const open = /\bopenat2?\([^,]+, ("[^"\\]+"), .*\)\s+=\s+\d+$/.exec(line);
    return open && JSON.parse(open[1]) === entry;
  }));
}

// Run from the disposable account's fresh login shell, after the real package installs.
// This observes the packaged terminal launcher, not a request owned by the native app.
function prove(expected, appEntry, cliEntry, appVersion, cliVersion) {
  assert.ok(expected === 'shared' || expected === 'split', 'specify shared or split');
  assert.ok(process.platform === 'linux' && process.getuid() !== 0, 'use an ordinary account in the disposable Linux guest');
  assert.ok(!process.env.NODE_OPTIONS, 'use an unmodified Node environment');
  const versions = [appVersion, cliVersion];
  assert.ok(versions.every(value => /^\d+\.\d+\.\d+$/.test(value)), 'pin both expected release versions');
  assert.ok([appEntry, cliEntry].every(value => value && isAbsolute(value)), 'supply two absolute installed entry paths');
  const [app, standalone] = [appEntry, cliEntry].map(value => realpathSync(value));
  const candidates = [...new Set([app, standalone])];
  for (const path of candidates) {
    assert.ok(/^[A-Za-z0-9_@+./ -]+\/dist\/cotal\.js$/.test(path), 'unrecognized fixture entry shape');
    assert.ok(statSync(path).isFile(), 'expected an installed entry file');
  }
  const fileId = path => {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  };
  const scratch = mkdtempSync(join(tmpdir(), 'cotal-installed-runtime-'));
  try {
    function witness(command, version, name) {
      const output = join(scratch, name);
      const before = new Map(candidates.map(path => [path, fileId(path)]));
      const result = spawnSync('/usr/bin/strace', [
        '-f', '-qq', '-s', '4096', '-e', 'trace=openat,openat2', '--status=successful',
        ...candidates.flatMap(path => ['-P', path]), '-o', output, '--', command, '--version',
      ], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024, env: { ...process.env, DO_NOT_TRACK: '1' } });
      assert.equal(result.status, 0, `${name}: package command did not exit successfully`);
      assert.ok(result.stdout.trim() === `cotal-ai ${version}`, `${name}: unexpected version`);
      const matches = openedEntries(readFileSync(output, 'utf8'), candidates);
      assert.equal(matches.length, 1, `${name}: expected exactly one observed Cotal entry`);
      const path = matches[0];
      const identity = fileId(path);
      assert.ok(before.get(path) === identity, `${name}: the entry changed during the observation`);
      return { path, identity };
    }
    const viaPackage = witness('/usr/lib/Cotal/bin/cotal', appVersion, 'desktop-package-launcher');
    const viaShell = witness('cotal', cliVersion, 'ordinary-cotal-command');
    assert.ok(viaPackage.path === app, 'the packaged launcher did not load the packaged entry');
    assert.ok(viaShell.path === (expected === 'shared' ? app : standalone), 'the shell command did not load the expected installation');
    const same = viaShell.path === viaPackage.path && viaShell.identity === viaPackage.identity;
    assert.equal(same, expected === 'shared', 'unexpected loaded runtime identity');
    console.log(`PASS: two observed entries; installed runtime is ${expected}. Native app not tested.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prove(...process.argv.slice(2));
}
