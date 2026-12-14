// One press of a space row's Remove in the real packaged app on a disposable macOS runner must show a warning before
// anything is removed. Run by desktop.yml with remove_warning_native set, after the app is built into
// $RUNNER_TEMP/remove-warning-build/Cotal.app.
//
// The fixture is one disposable user-auth space (bin/smoke/_fixture-space.mjs) whose Manager an isolated daemon service
// hosts. Through the accessibility driver the cell presses the one enabled button named "Remove <fixture space>", then
// on the question in the window: Cancel, then Escape, then Remove. After each it reads whether the question is shown,
// where focus is, whether the space's hosting intent file is still there, and the space's Manager in `daemon status`.
// It reads effects only: nothing in the app or the daemon counts requests, so the count of removal requests is the
// desktop unit tests' to prove.
//
// An arm that cannot open the question is NOT REACHED, never a pass. A setup that did not hold prints NOT REACHED with
// a closed label and is neither a pass nor a fail. Prints closed labels and numbers only.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
const WARNING = (space) => `Remove ${space} from this computer?`;
let passed = 0, failed = 0, unreached = 0;
const label = (name, value) => console.log(`${name}: ${value}`);
const graded = new Set();
const check = (name, ok) => { graded.add(name); if (ok) passed++; else failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const notReached = (name, why) => { graded.add(name); unreached++; console.log(`NOT REACHED ${name}: ${why}`); };
const NAMES = {
  warning: 'one press of Remove shows a warning naming the space before anything is removed',
  untouched: 'the press alone leaves the space\'s Manager hosted',
  cancel: 'Cancel on the warning leaves the space\'s Manager hosted',
  escape: 'Escape on the warning leaves the space\'s Manager hosted',
  remove: 'Remove on the warning removes the space and shows it gone',
};

if (process.platform !== 'darwin' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || !process.env.RUNNER_TEMP) {
  for (const name of Object.values(NAMES)) notReached(name, 'not a disposable hosted macOS runner');
  finish();
}
const root = join(process.env.RUNNER_TEMP, 'remove-warning-build');
const out = join(process.env.RUNNER_TEMP, 'remove-warning-result');
mkdirSync(out, { recursive: true, mode: 0o700 });
const builtApp = join(root, 'Cotal.app');
const driver = fileURLToPath(new URL('mac-updater-driver.swift', import.meta.url));
const app = '/Applications/Cotal.app';
const node = join(app, 'Contents/MacOS/cotal-node');
const runtime = join(app, 'Contents/Resources/runtime');
const cli = join(runtime, 'dist/cotal.js');
// The service unit pins the caller's PATH and refuses a relative entry (bin/daemon/desktop-path.ts pinnedPath), so only
// absolute entries are kept, as mac-updater-proof.mjs does. The count of dropped entries is printed, never the entries.
const rawPath = (process.env.PATH ?? '').split(delimiter).filter(entry => entry !== '');
const env = { ...process.env, PATH: [dirname(node), ...rawPath.filter(entry => isAbsolute(entry))].join(delimiter), DO_NOT_TRACK: '1' };
for (const key of Object.keys(env)) if (key.startsWith('COTAL_') || key.startsWith('TAURI_SIGNING_')) delete env[key];
label('setup.path-relative-omitted', String(rawPath.filter(entry => !isAbsolute(entry)).length));
const run = async (command, args, options = {}) => (await execute(command, args, { env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options })).stdout;
/** A CLI call's outcome as closed words: ok, or refused or failed with the envelope's error code, or a process or parse
 *  failure when no envelope came back. Nothing the process printed is kept. */
const call = async (...args) => {
  let raw;
  try { raw = await run(node, [cli, ...args, '--json']); }
  catch (error) {
    if (typeof error.stdout === 'string' && error.stdout.trim()) raw = error.stdout;
    else return { ok: false, kind: error.killed ? 'process-timeout' : 'process-failure' };
  }
  let envelope;
  try { envelope = JSON.parse(raw); } catch { return { ok: false, kind: 'parse-failure' }; }
  const ok = envelope.outcome === 'ok';
  return { ...envelope, ok, kind: ok ? 'ok' : `${envelope.outcome ?? 'unknown'}:${envelope.error?.code ?? 'no-code'}` };
};
const closedKind = (reply) => /^[a-z-]+(?::[A-Z_]+)?$/.test(reply?.kind ?? '') ? reply.kind : 'unclassified';
/** The envelope's native cause code (error.cause.code), which tells apart states that share one error code. */
const nativeCode = (reply) => { const code = reply?.error?.cause?.code; return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'none'; };
const ax = async (operation, ...args) => JSON.parse(await run('/usr/bin/swift', [driver, app, operation, ...args], { timeout: 30_000 }));
async function until(observe, accept, timeout) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { last = await observe(); if (accept(last)) return last; } catch { last = undefined; }
    await delay(500);
  } while (Date.now() < deadline);
  return undefined;
}

let fixture, serviceInstalled = false;
/** The step the cell is in, printed with any error so a stop is never silent. */
let stage = 'setup';
try {
  if (!existsSync(builtApp)) { for (const name of Object.values(NAMES)) notReached(name, 'the built app is missing'); finish(); }
  if (existsSync(app)) { for (const name of Object.values(NAMES)) notReached(name, 'an app is already installed on this runner'); finish(); }
  await run('/usr/bin/ditto', [builtApp, app]);
  const installed = await call('daemon', 'install');
  serviceInstalled = installed.ok;
  label('setup.service', serviceInstalled ? 'installed' : `failed ${closedKind(installed)}`);
  if (!serviceInstalled) { for (const name of Object.values(NAMES)) notReached(name, 'the isolated daemon service did not install'); finish(); }
  // As mac-updater-proof.mjs does: the installed service answers status at the app's own version before anything else.
  const version = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
  const answering = await until(() => call('daemon', 'status'), reply => reply.ok && reply.result?.version === version, 60_000);
  label('setup.service-answering', answering ? 'yes' : 'no');
  if (!answering) { for (const name of Object.values(NAMES)) notReached(name, 'the installed service did not answer at the app\'s version'); finish(); }
  const fixtureRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const workspace = await import(pathToFileURL(join(runtime, 'node_modules/@cotal-ai/workspace/dist/index.js')).href);
  const { createFixtureSpace } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-space.mjs')).href);
  const { installFixtureSeat } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-seat.mjs')).href);
  const home = workspace.homeCotalDir();
  fixture = await createFixtureSpace({ root: join(root, 'fixture'), machineHome: home, runtime, node, env });
  const space = fixture.space;
  // The window lists a space without an account only while its Manager has an agent program it can start
  // (launchReady, desktop/src/model.ts). The shared fixture's own connector needs only node, which the app's runtime has.
  await installFixtureSeat({ root: join(root, 'fixture'), runtime, node, env, cwd: fixture.participant, space });
  await fixture.startManager();
  // The window's own rule for listing the row (launchReady, desktop/src/model.ts): answering, no connection problem, an
  // instance id and at least one available connector, for this exact space.
  const launchReady = (item) => item.space === space && item.state === 'answering' && item.connection === undefined
    && typeof item.instanceId === 'string' && Array.isArray(item.connectors) && item.connectors.some(connector => connector?.state === 'available');
  const ready = await until(() => call('daemon', 'status'), reply => reply.ok && reply.result.managers?.some(launchReady), 120_000);
  label('setup.connector-available', ready ? 'yes' : 'no');
  if (!ready) { for (const name of Object.values(NAMES)) notReached(name, 'the fixture space\'s Manager has no available agent program'); finish(); }
  // The daemon writes the hosting intent when the Manager answers, and a removal withdraws it (bin/daemon/manager.ts disconnect).
  const intent = join(home, 'daemon', workspace.spaceSegment(space), 'manager-host.json');
  const hosted = ready.result.managers.find(launchReady);
  label('setup.hosting-intent-before', existsSync(intent) ? 'present' : 'absent');
  if (!existsSync(intent)) { for (const name of Object.values(NAMES)) notReached(name, 'the fixture space\'s Manager has no hosting intent to withdraw'); finish(); }
  /** The space's Manager in daemon status as a closed word. After a finished removal the daemon keeps the same
   *  instance as a stopped row with no hosting intent, no pid and no registration cleanup (manager.ts disconnect), or
   *  lists none: both read "removed". A pending or unconfirmed cleanup can also be stopped, so it reads apart. */
  const managerNow = async () => {
    const reply = await call('daemon', 'status');
    if (!reply.ok) return `unreadable ${closedKind(reply)} ${nativeCode(reply)}`;
    if (!Array.isArray(reply.result?.managers)) return 'malformed';
    const rows = reply.result.managers.filter(entry => entry?.space === space);
    if (rows.length === 0) return 'removed';
    if (rows.length > 1) return 'several';
    const item = rows[0];
    if (item.instanceId !== hosted.instanceId) return 'other-instance';
    if (item.state === 'answering' && item.connection === undefined) return 'same-answering';
    if (item.state === 'stopped') {
      if (item.registrationCleanup !== undefined) return /^[a-z-]{1,32}$/.test(item.registrationCleanup) ? `stopped-cleanup-${item.registrationCleanup}` : 'stopped-cleanup-unclassified';
      return item.hostingIntent === false && item.pid === undefined ? 'removed' : 'stopped-still-hosted';
    }
    return /^[a-z-]{1,32}$/.test(item.state ?? '') ? item.state : 'unclassified';
  };

  await run('/usr/bin/open', ['-n', app]);
  const shown = await until(() => ax('describe'), value => value.visible, 120_000);
  label('setup.app', shown ? 'visible' : 'not-visible');
  if (!shown) { for (const name of Object.values(NAMES)) notReached(name, 'the app did not come up'); finish(); }
  const name = `Remove ${space}`;
  const counted = await until(() => ax('count-named', 'AXButton', name), value => value.count === 1, 120_000);
  label('setup.remove-buttons', counted ? '1' : 'not-1');
  if (!counted) {
    // A missing row and a button the accessibility tree does not expose are different setup failures.
    const tree = await ax('dump').catch(() => undefined);
    label('setup.space-row', tree?.nodes.some(node => node.text === space) ? 'present' : 'absent');
    for (const n of Object.values(NAMES)) notReached(n, `${name} is not exposed as exactly one enabled button`);
    finish();
  }

  // Home, read in one accessibility snapshot. The texts are the app's (desktop/src/surface-copy.ts "not-set-up" title and
  // main.ts #another-space, which reads "Add a space" with no space left); this fixture has no account and one Manager.
  const HOME = { connected: 'This computer is connected', removed: 'This computer is not set up', add: 'Add a space' };
  const readHome = async () => {
    const read = await ax('home', 'connection-title', 'another-space');
    // The title marks part of itself in its own element, so its text can arrive in parts; spacing is not compared.
    const words = (value) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : undefined;
    const title = { text: words(read.ids['connection-title']?.text) }, add = { ...read.ids['another-space'], text: words(read.ids['another-space']?.text) };
    return {
      visible: read.visible === true,
      title: title.text === HOME.connected ? 'connected' : title.text === HOME.removed ? 'not-set-up' : title.text === undefined ? 'absent' : 'other',
      add: add.text === undefined ? 'absent' : add.text === HOME.add && add.enabled === true ? 'add-a-space-enabled' : 'other',
      listed: read.texts.some(text => text === space),
      progress: read.texts.some(text => text === `Removing ${space} from this computer…`),
    };
  };
  const before = await readHome();
  label('setup.home-title', before.title);
  label('setup.space-listed', before.listed ? 'yes' : 'no');
  if (!before.visible || before.title !== 'connected' || !before.listed) { for (const n of Object.values(NAMES)) notReached(n, 'Home did not show this space as connected before the press'); finish(); }

  const question = async () => (await ax('dump')).nodes.some(node => node.text.includes(WARNING(space)));
  /** Where focus is, as a closed word: the row's Remove, the question's Cancel or Remove, another button, a non-button, or none. */
  const focusWord = async () => {
    const focused = await ax('focused').catch(() => undefined);
    if (!focused) return 'unreadable';
    if (!focused.role) return 'none';
    if (focused.role !== 'AXButton') return 'not-a-button';
    return focused.name === name ? 'row-remove' : focused.name === 'Cancel' ? 'cancel' : focused.name === 'Remove' ? 'question-remove' : focused.name ? 'another-button' : 'unnamed-button';
  };
  /** Press one enabled button by its exact accessible name, and print the step with its match counts. */
  const pressStep = async (step, label_) => {
    const result = await ax('press-named', 'AXButton', label_).catch(() => undefined);
    const word = !result ? 'unreadable' : result.pressed ? 'pressed' : result.matches === 0 ? 'no-match' : result.enabled === 0 ? 'disabled' : 'several';
    label(`${step}.press`, `${word} matches=${result?.matches ?? 'n/a'} enabled=${result?.enabled ?? 'n/a'}`);
    return word === 'pressed';
  };
  const unchanged = async () => existsSync(intent) && await managerNow() === 'same-answering';
  /** Press the row's Remove and wait for the question. Any arm that cannot open it is NOT REACHED, never a pass. */
  const open = async (step) => await pressStep(step, name) && await until(question, Boolean, 10_000) !== undefined;

  stage = 'open';
  const warned = await open('open');
  const after = await ax('dump');
  writeFileSync(join(out, 'after-press.json'), JSON.stringify(after.nodes.map(node => ({ role: node.role, text: node.text })), null, 2));
  const manager = await managerNow();
  label('press.warning', warned ? 'shown' : 'none');
  label('press.hosting-intent', existsSync(intent) ? 'present' : 'absent');
  label('press.manager', manager);
  check(NAMES.warning, warned);
  if (!warned) {
    label('press.unchanged', existsSync(intent) && manager === 'same-answering' ? 'yes' : 'no');
    notReached(NAMES.untouched, 'no warning appeared, so the press did nothing a person could see');
    for (const n of [NAMES.cancel, NAMES.escape, NAMES.remove]) notReached(n, 'no warning appeared, so there was no Cancel or Remove to press');
    finish();
  }
  const initialFocus = await focusWord();
  label('press.focus', initialFocus);
  check(NAMES.untouched, existsSync(intent) && manager === 'same-answering' && initialFocus === 'cancel');

  // Cancel, then Escape: each closes the question, leaves the Manager hosted and returns focus to the row's Remove.
  for (const arm of ['cancel', 'escape']) {
    stage = arm;
    if (arm === 'escape') {
      if (!(await open('escape.open'))) { notReached(NAMES.escape, 'the question did not open again'); continue; }
      const reopened = await focusWord();
      label('escape.focus-before', reopened);
      if (reopened !== 'cancel') { notReached(NAMES.escape, 'Escape goes to the focused control, and Cancel did not have focus'); continue; }
      await ax('escape');
    } else if (!(await pressStep('cancel', 'Cancel'))) { notReached(NAMES.cancel, 'there was not one enabled Cancel to press'); continue; }
    const closed = await until(question, shown => !shown, 10_000) !== undefined;
    const focus = await focusWord();
    const kept = await unchanged();
    label(`${arm}.question`, closed ? 'closed' : 'open');
    label(`${arm}.focus`, focus);
    label(`${arm}.manager`, await managerNow());
    check(NAMES[arm], closed && kept && focus === 'row-remove');
  }

  // The question's own Remove: the space's Manager is withdrawn and its cleanup finishes, and the row goes.
  stage = 'remove';
  if (!(await open('remove.open'))) notReached(NAMES.remove, 'the question did not open again');
  else if (!(await pressStep('remove', 'Remove'))) notReached(NAMES.remove, 'there was not one enabled Remove on the question to press');
  else {
    const progress = await until(async () => (await ax('dump')).nodes.some(node => node.text === `Removing ${space} from this computer…`), Boolean, 5_000);
    label('remove.progress', progress ? 'seen' : 'not-seen');
    // A pending, unknown or refused cleanup reads as its own word and fails; only "removed" is the finished removal.
    const gone = await until(managerNow, word => word === 'removed', 60_000);
    // A busy row's Remove is disabled, so no enabled Remove is not evidence the row left. Home must show the removed state
    // itself, in one read: its title and its Add a space, the space's name gone and no removal still in progress.
    stage = 'home';
    const settled = await until(readHome, read => read.visible && read.title === 'not-set-up' && read.add === 'add-a-space-enabled' && !read.listed && !read.progress, 30_000);
    const after = settled ?? await readHome().catch(() => undefined);
    label('remove.manager', gone ?? await managerNow());
    label('remove.hosting-intent', existsSync(intent) ? 'present' : 'absent');
    label('remove.home', !after ? 'unreadable' : !after.visible ? 'not-visible' : after.title);
    label('remove.add', after?.add ?? 'unreadable');
    label('remove.space-listed', after ? (after.listed ? 'yes' : 'no') : 'unreadable');
    label('remove.progress-pending', after ? (after.progress ? 'yes' : 'no') : 'unreadable');
    check(NAMES.remove, gone === 'removed' && !existsSync(intent) && settled !== undefined);
  }
} catch (error) {
  label('setup.error', `${error instanceof Error ? error.name : 'thrown'} stage=${stage}`);
  for (const name of Object.values(NAMES)) if (!graded.has(name)) notReached(name, 'the cell stopped before it could read the app');
} finally {
  try { await ax('quit'); } catch { /* the app may not have started */ }
  try { if (serviceInstalled) await call('daemon', 'uninstall', '--yes'); } catch { /* reported by the runner's own teardown */ }
  try { await fixture?.close(); } catch { /* the runner is disposable */ }
}
finish();

function finish() {
  if (unreached) console.log(`NOT REACHED: ${unreached} check(s); this run proves nothing about them`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
  process.exit(failed || unreached ? 1 : 0);
}
