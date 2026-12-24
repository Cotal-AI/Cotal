// Trial, not for merge. A Mac that never set up the background service updates from one published release to the newest through the
// app's own updater and its public feed. Home and Settings must say the update is installed, and never that a background service has not answered.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'darwin');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const [FROM, TO, archive] = process.argv.slice(2);
const PREDICTED = `Cotal ${TO} is installed, but its background service has not answered. Repair starts it.`;
const execute = promisify(execFile);
const app = '/Applications/Cotal.app';
const node = join(app, 'Contents/MacOS/cotal-node');
const runtime = join(app, 'Contents/Resources/runtime');
const driver = fileURLToPath(new URL('desktop/test/mac-updater-driver.swift', import.meta.url));
const out = join(process.env.RUNNER_TEMP, 'mac-no-service-result');
mkdirSync(out, { recursive: true, mode: 0o700 });
const env = { ...process.env, PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`, DO_NOT_TRACK: '1' };
for (const key of Object.keys(env)) if (key.startsWith('COTAL_')) delete env[key];

const records = [];
const record = (name, value) => {
  records.push({ name, at: new Date().toISOString(), value });
  writeFileSync(join(out, 'observations.json'), JSON.stringify(records, null, 2));
  console.log(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
};
const run = async (command, args, options = {}) => (await execute(command, args, { env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024, ...options })).stdout;
const ax = async (operation, ...args) => JSON.parse(await run('/usr/bin/swift', [driver, app, operation, ...args], { timeout: 60_000 }));
async function until(name, observe, accept, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { last = await observe(); if (accept(last)) { record(name, last); return last; } }
    catch (error) { last = { error: String(error.message).split('\n')[0] }; }
    await delay(500);
  } while (Date.now() < deadline);
  record(`${name}: not reached`, last ?? null);
  throw new Error(`${name} did not complete: ${JSON.stringify(last)}`);
}
const installed = () => JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
/** What says a background service exists: the CLI's own status, a launchd job and a LaunchAgent file. */
async function service() {
  let raw;
  try { raw = await run(node, [join(runtime, 'dist/cotal.js'), 'daemon', 'status', '--json']); }
  catch (error) { raw = error.stdout; }
  const reply = JSON.parse(raw);
  const jobs = (await run('/bin/launchctl', ['list'])).split('\n').map(line => line.split('\t').at(-1)).filter(label => /cotal/i.test(label ?? '') && !label.startsWith('application.ai.cotal.desktop'));
  const agents = join(homedir(), 'Library/LaunchAgents');
  const files = existsSync(agents) ? readdirSync(agents).filter(name => /cotal/i.test(name)) : [];
  return { outcome: reply.outcome, code: reply.error?.code, cause: reply.error?.cause?.code, jobs, files };
}
const IDS = ['connection-status', 'connection-title', 'connection-description', 'applied-update', 'settings-update-summary', 'update-repair', 'update-banner-copy', 'service-portrait'];
const shown = async () => {
  const { pid, nodes } = await ax('dump');
  return { pid, texts: Object.fromEntries(IDS.map(id => [id, nodes.find(item => item.id === id)?.text]).filter(([, text]) => text)), predicted: nodes.some(item => (item.text ?? '').includes(PREDICTED)),
    waits: nodes.map(item => item.text ?? '').filter(text => /Restarting the background service|has not answered|finish updating|is updating/.test(text)) };
};
/** Sample the window until `ms` has passed, one record per change. */
async function sample(view, ms, from) {
  const seen = [];
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const now = await shown().catch(error => ({ error: String(error.message).split('\n')[0] }));
    const last = seen.at(-1);
    if (JSON.stringify(last?.now) !== JSON.stringify(now)) { seen.push({ after: Math.round((Date.now() - from) / 1000), now }); record(`${view} after ${seen.at(-1).after} s`, now); }
    await delay(1000);
  }
  return seen;
}

await run('/bin/launchctl', ['setenv', 'DO_NOT_TRACK', '1']);
assert.equal(existsSync(app), false, 'the app must be absent');
await run('/usr/bin/tar', ['-xzf', archive, '-C', '/Applications']);
assert.equal(installed(), FROM);
const before = await service();
record('service before', before);
assert.deepEqual([before.cause, before.jobs, before.files], ['NOT_RUNNING', [], []], 'no service may be set up');

await run('/usr/bin/open', ['-n', app]);
const first = await until('app visible', () => ax('describe'), value => value.visible);
await until('settings opened', async () => { await ax('settings'); return ax('text', 'settings-update-summary'); }, text => typeof text === 'string' && text.length > 0);
await until('update offered', async () => {
  const text = await ax('text', 'settings-update-summary');
  if (!text.includes(TO)) await ax('click', 'check-updates').catch(() => {});
  return text;
}, text => text.includes(TO) && text.includes('Download update'));
await ax('click', 'restart-update');
await until('update downloaded', () => ax('text', 'settings-update-summary'), text => text.includes('downloaded and verified'), 600_000);
await ax('click', 'restart-update');
await until('app replaced', async () => installed(), version => version === TO, 300_000);
const replaced = Date.now();
await until('updated app visible', () => ax('describe'), value => value.visible && value.pid !== first.pid, 120_000);

const home = await sample('Home', 100_000, replaced);
await run('/usr/sbin/screencapture', ['-x', join(out, 'home.png')]).catch(() => {});
await until('settings opened after the update', async () => { await ax('settings'); return ax('text', 'settings-update-summary'); }, text => typeof text === 'string' && text.length > 0, 60_000);
const settings = await sample('Settings', 20_000, replaced);
await run('/usr/sbin/screencapture', ['-x', join(out, 'settings.png')]).catch(() => {});
const after = await service();
record('service after', after);
assert.deepEqual([after.cause, after.jobs, after.files], ['NOT_RUNNING', [], []], 'still no service: the update set none up');

const read = [...home, ...settings].filter(item => item.now.texts);
assert.ok(home.some(item => item.now.texts) && settings.some(item => item.now.texts), 'both views were read');
record('RESULT', { reads: read.length, waitTexts: read.filter(item => item.now.waits.length).map(item => ({ after: item.after, texts: item.now.waits })),
  updated: read.filter(item => JSON.stringify(item.now.texts).includes(`Updated to Cotal ${TO}.`)).map(item => item.after) });
assert.equal(read.some(item => item.now.predicted), false, 'the app never reports a service that has not answered');
assert.deepEqual(read.filter(item => item.after > 20 && item.now.waits.length), [], 'no wait for a service is shown after 20 seconds');
assert.ok(read.some(item => JSON.stringify(item.now.texts).includes(`Updated to Cotal ${TO}.`)), 'the update is reported as installed');
await ax('quit').catch(() => {});
console.log('PASS');
