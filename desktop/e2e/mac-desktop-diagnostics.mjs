import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Disposable native fixture only. The controller and its observations are required; see the adjacent contract.
export async function proveDesktopDiagnostics({ app, driver, output, fixture, screenshot }) {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.ok(process.env.RUNNER_TEMP?.startsWith('/') && app.startsWith(process.env.RUNNER_TEMP + '/'));
  assert.ok(realpathSync(app).startsWith(realpathSync(process.env.RUNNER_TEMP) + '/'), 'only an isolated runner-owned app is allowed');
  mkdirSync(output, { recursive: true });
  const env = { RUNNER_ENVIRONMENT: process.env.RUNNER_ENVIRONMENT, RUNNER_TEMP: process.env.RUNNER_TEMP };
  const call = (...args) => JSON.parse(execFileSync(driver, [app, ...args], { env, encoding: 'utf8', timeout: 30_000 }));
  await fixture('ready');
  const pid = call('describe').pid;
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  env.FIXTURE_APP_PID = String(pid);
  const click = id => assert.equal(call('click', id).pid, pid, `same app for ${id}`);
  // Observe the result of one press, never repeat the press to wait for a reply.
  async function visible(id, pattern, enabled) {
    const deadline = Date.now() + 10_000;
    do {
      const snapshot = call('dump');
      assert.equal(snapshot.pid, pid);
      const matches = snapshot.nodes.filter(node => node.id === id);
      assert.ok(matches.length <= 1, `ambiguous ${id}`);
      if (matches.length && pattern.test(matches[0].text) && (enabled === undefined || call('enabled', id) === enabled)) return;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`expected ${id} in the app accessibility tree`);
  }

  click('view-running');
  await visible('agents-heading', /^Running in visible spaces\s*\(0\)$/);
  await visible('agents-empty', /Agents are started from the dashboard/);
  click('view-connection');
  await visible('another-space', /^Add to another space$/);
  click('another-space');
  await visible('space', /Choose a space/, true);
  assert.equal(call('enabled', 'connect'), false, 'no implicit selection');
  const held = await fixture('hold-status');
  let released;
  try {
    assert.deepEqual(held, { bridgeOps: ['status'], pending: 1 });
    assert.equal(call('open-space-picker').pid, pid);
    await screenshot(join(output, 'native-space-picker.png'));
    const selection = call('select-research');
    assert.equal(selection.pid, pid);
    const options = selection.options;
    assert.equal(typeof options['Choose a space'], 'boolean');
    assert.equal(options.Research, true);
    if (Object.hasOwn(options, 'Acme team')) assert.equal(options['Acme team'], false);
    writeFileSync(join(output, 'native-space-picker.json'), JSON.stringify(options), { mode: 0o600, flag: 'wx' });
    await visible('connect', /^Add to Research$/);
    assert.equal(call('enabled', 'connect'), true, 'a known Add target does not wait for the background read');
  } finally { released = await fixture('release-status'); }
  assert.deepEqual(released, { bridgeOps: ['status'], pending: 0, delivered: 1 });
  await visible('connect', /^Add to Research$/);
  assert.equal(call('enabled', 'connect'), true);
  click('change-space');
  await visible('another-space', /^Add to another space$/);

  await fixture('unknown-refusal-after-ready');
  await visible('refusal-detail', /NEW_SERVICE_REFUSAL/);
  assert.ok(call('dump').nodes.some(node => node.text === 'Details'));
  await screenshot(join(output, 'unknown-refusal.png'));
  click('connection-status');
  await visible('refusal-detail', /NEW_SERVICE_REFUSAL/);
  await screenshot(join(output, 'attention-reason.png'));
  await fixture('ready');
  click('view-settings');
  await visible('settings-title', /^Settings$/);
  click('service-log-toggle');
  await visible('service-log-text', /fixture service log reason/);
  await screenshot(join(output, 'service-log.png'));
}
