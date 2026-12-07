import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {logManagerUnit} from '../daemon/manager-unit-log.ts';

const source = readFileSync(new URL('../../implementations/manager/src/hosted-executor.ts', import.meta.url), 'utf8');
assert.match(source, /stdio:\s*\[\s*"ignore",\s*"pipe",\s*"pipe",\s*"ipc"\s*\]/,
  'executor output must reach the serving Manager log filter instead of inheriting native descriptors');
const root = mkdtempSync(join(tmpdir(), 'executor-logs-'));
const {write: stdout} = process.stdout, {write: stderr} = process.stderr;
try {
  const log = logManagerUnit(root, () => assert.fail('executor output cannot claim front startup progress'));
  log.executor.stderr('manager startup: ' + 'ey');
  log.executor.stdout('ordinary output\n');
  log.executor.stderr('Jfake-test-value\n');
  log.executor.stdout('http://localhost/#t=');
  log.executor.stdout('fake-link-value', true);
  assert.equal(log.flush(), '');
  assert.equal(readFileSync(join(root, 'manager.log'), 'utf8'),
    'executor stdout: ordinary output\nexecutor stderr: manager startup: <redacted>\nexecutor stdout: http://localhost/#t=<redacted>');
} finally {
  process.stdout.write = stdout;
  process.stderr.write = stderr;
  rmSync(root, {recursive: true, force: true});
}
console.log('Executor output uses independent, redacted log lines');
