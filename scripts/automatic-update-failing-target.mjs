#!/usr/bin/env node
// Update an installed native service to a release that cannot start it, then record what the user is left with.
//   COTAL_TEST_UPGRADE_FIXTURE_BREAK=<mode> COTAL_TEST_UPGRADE_FIXTURE_SCOPE=true \
//     node bin/smoke/build-daemon-upgrade-fixture.mjs <fixture-dir> --workspace-source
//   node scripts/automatic-update-failing-target.mjs <fixture-dir> <output-dir> <daemon|owner|later|healthy|second|newer|retry> <manual|automatic> [<extra-fixture-dir>]
// later: the fixture is built with COTAL_TEST_UPGRADE_FIXTURE_BREAK=owner-later. The update finishes on 0.151.3 as `updated to`, then the file
//   break-owner is created in the Cotal home and the service is restarted, so the start guard alone sees the three failed starts.
// healthy is the control: a fixture built without a break must be selected, answer and be confirmed.
// second: 0.151.2 -> 0.151.3 (starts, confirmed) -> 0.151.4, whose owner cannot start, so the fallback goes to the retained 0.151.3.
//   The main fixture pair is healthy (0.151.2, 0.151.3); the extra pair (0.151.3, 0.151.4) is built with the owner break.
// retry (manual): the owner break on 0.151.3 as in owner, then exactly the command the sentence names, `cotal update --self`,
//   with the broken release still the registry's latest: it must end on the previous release again, serving, with the same sentence
//   and nothing left behind. Then the fixed release (the extra pair's 0.151.3, no break) is the latest and the same command must
//   install it and have it confirmed after the unit restart.
// newer: the owner break on 0.151.3 as in owner (main fixture), then a healthy 0.151.4 from the extra pair (0.151.3, 0.151.4,
//   no break) is published: the automatic update must not install 0.151.3 again by itself, and must take 0.151.4.
// It installs and removes a real background service: run it only in a disposable account.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { configureCandidateRegistry } from './automatic-update-platform-baseline.mjs';

const [packages, output, brokenMode, method, extra] = process.argv.slice(2);
assert(packages && output && ['daemon', 'owner', 'later', 'healthy', 'second', 'newer', 'retry'].includes(brokenMode) && ['manual', 'automatic'].includes(method),
  'usage: automatic-update-failing-target.mjs <fixture-dir> <output-dir> <daemon|owner|later|healthy|second|newer|retry> <manual|automatic> [<extra-fixture-dir>]');
assert(['second', 'newer', 'retry'].includes(brokenMode) === Boolean(extra), 'second, newer and retry need the extra fixture, the others none');
assert(brokenMode !== 'retry' || method === 'manual', 'retry runs the command the manual sentence names');
assert(brokenMode !== 'newer' || method === 'automatic', 'newer observes the automatic update');
assert(['linux', 'darwin'].includes(process.platform), 'this cell runs on Linux and macOS');
// A normal Ubuntu or Debian user has umask 0002, so npm leaves files 664 and folders 775. Every cell runs that way.
process.umask(0o002);
const modesOf = path => {
  const count = { files: 0, groupWritableFiles: 0, folders: 0, groupWritableFolders: 0 };
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      const mode = lstatSync(full).mode;
      if (entry.isDirectory()) { count.folders++; if (mode & 0o020) count.groupWritableFolders++; walk(full); }
      else { count.files++; if (mode & 0o020) count.groupWritableFiles++; }
    }
  };
  walk(path);
  return count;
};
const repo = new URL('../', import.meta.url);
const { managerStartupSilenceMs } = await import(new URL('bin/dist/daemon/manager-start-progress.js', repo).href);
const home = homedir();
const cotalHome = join(home, '.cotal');
assert(!existsSync(cotalHome), 'requires a clean disposable account');
const [A, B, C] = ['0.151.2', '0.151.3', '0.151.4'];
const root = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()), 'failing-target-'));
const prefix = join(root, 'prefix');
const entry = join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js');
mkdirSync(prefix, { mode: 0o700 });
mkdirSync(output, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
Object.assign(env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(home, '.config'), npm_config_prefix: prefix,
  npm_config_cache: join(root, 'cache'), PATH: `${join(prefix, 'bin')}:${env.PATH}`, DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off' });

const exec = promisify(execFile);
const report = { method, brokenMode, source: A, target: B, calls: [], samples: [], checks: {}, archiveRequests: [] };
async function run(file, args, timeout = 420_000) {
  const startedAt = Date.now();
  const row = await exec(file, args, { env, timeout, maxBuffer: 8 * 1024 ** 2 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
  report.calls.push({ args: args[0] === entry ? args.slice(1) : args, ...row, elapsedMs: Date.now() - startedAt });
  return row;
}
const cli = (...args) => run(process.execPath, [entry, ...args]);
const ok = row => { assert.equal(row.code, 0, JSON.stringify(row)); return row.stdout; };
const read = file => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
const attemptFile = join(cotalHome, 'update-attempt.json');
const recoveryFile = join(cotalHome, 'update-recovery.json');

function native(unit) {
  if (process.platform === 'linux') {
    const show = spawnSync('systemctl', ['--user', '--no-pager', 'show', unit, '-p', 'ActiveState,SubState,Result,NRestarts,MainPID,ExecMainStatus'], { encoding: 'utf8' });
    return Object.fromEntries(show.stdout.trim().split('\n').filter(Boolean).map(line => line.split('=')));
  }
  return { list: spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout.split('\n').find(line => line.endsWith(`\t${unit}`)) ?? 'absent' };
}

async function sample(unit) {
  const status = await run(process.execPath, [entry, 'daemon', 'status', '--json'], 30_000);
  let daemon;
  try { const value = JSON.parse(status.stdout).result; daemon = { version: value.version, state: value.state, pid: value.pid, update: value.update?.lastResult, managers: value.managers?.map(({ space, state, restarts }) => ({ space, state, restarts })) }; }
  catch { daemon = { exit: status.code, error: status.stderr.split('\n')[0] }; }
  const attempt = read(attemptFile);
  const row = { at: Date.now(), attempt: attempt?.result, failures: attempt?.failures, recovery: existsSync(recoveryFile) ? read(recoveryFile)?.phase ?? 'cleared' : 'absent', daemon, native: native(unit) };
  report.samples.push(row);
  return row;
}

// Progress is a change in what the user can see; a restart counter or a new pid is not.
const progressKey = row => JSON.stringify([row.attempt, row.failures, row.recovery, row.daemon.version, row.daemon.state, row.daemon.error]);
async function observeUntilQuiet(unit, finished, capMs = 20 * 60_000) {
  const started = Date.now();
  let key, changed = Date.now(), row;
  do {
    row = await sample(unit);
    if (progressKey(row) !== key) { key = progressKey(row); changed = Date.now(); }
    await delay(3000);
  } while (!(finished(row) && Date.now() - changed >= managerStartupSilenceMs) && Date.now() - started < capMs);
  report.observation = { quiet: finished(row) && Date.now() - changed >= managerStartupSilenceMs, observedMs: Date.now() - started, silenceMs: managerStartupSilenceMs };
}

const channel = { latest: B, fixed: false };
async function registry() {
  const archives = new Map(), packuments = new Map();
  const seen = new Set();
  for (const directory of [packages, extra].filter(Boolean)) {
    for (const version of [A, B, C]) {
      const scope = join(directory, `scoped-${version}`);
      const key = `${directory === extra && brokenMode === 'retry' ? 'fixed-' : ''}${version}`;
      if (seen.has(key) || !existsSync(scope)) continue;
      seen.add(key);
      for (const [folder, filename] of [[join(directory, `hoisted-fix2-${version}`), `cotal-ai-${version}.tgz`], ...readdirSync(scope).map(name => [join(scope, name), `cotal-ai-${name}-${version}.tgz`])]) {
        const archive = join(directory, filename);
        const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
        const path = `/__fixture/${directory === extra && brokenMode === 'retry' ? 'fixed-' : ''}${version}/${filename}`;
        archives.set(path, archive);
        if (!packuments.has(manifest.name)) packuments.set(manifest.name, []);
        packuments.get(manifest.name).push({ manifest, path, integrity: `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}` });
      }
    }
  }
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (archives.has(pathname)) { report.archiveRequests.push(pathname); createReadStream(archives.get(pathname)).pipe(response); return; }
    const parts = decodeURIComponent(pathname).slice(1).split('/');
    const name = parts[0].startsWith('@') ? parts.splice(0, 2).join('/') : parts.shift();
    const local = packuments.get(name);
    if (!local) {
      const upstream = await fetch(new URL(pathname, 'https://registry.npmjs.org'), { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      response.writeHead(upstream?.status ?? 502, { 'content-type': upstream?.headers.get('content-type') ?? 'text/plain' });
      response.end(upstream ? Buffer.from(await upstream.arrayBuffer()) : '');
      return;
    }
    const fixedPath = ({ path }) => path.includes('/fixed-');
    const published = local.filter(entry => (entry.manifest.version === A || [A, B, C].indexOf(entry.manifest.version) <= [A, B, C].indexOf(channel.latest)) && (brokenMode !== 'retry' || fixedPath(entry) === channel.fixed || entry.manifest.version === A));
    const versions = Object.fromEntries(published.map(({ manifest, integrity, path }) => [manifest.version, { ...manifest, dist: { tarball: `${url}${path}`, integrity } }]));
    const selected = parts[0] === 'latest' ? versions[channel.latest] : versions[parts[0]];
    response.setHeader('content-type', 'application/json');
    if (parts.length && !selected) { response.writeHead(404).end('{}'); return; }
    response.end(JSON.stringify(parts.length ? selected : { name, 'dist-tags': { latest: channel.latest }, versions }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => server.close(resolve)) };
}

async function startScheduler(unit, target = B) {
  channel.latest = target;
  writeFileSync(attemptFile, JSON.stringify({ version: target, next: Date.now() + 3_600_000, result: 'fixture held', failures: 0 }), { mode: 0o600 });
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
  for (let i = 0; i < 90; i++) {
    const row = await sample(unit);
    if (row.daemon.update !== undefined && !/verifying native service ownership/.test(row.daemon.update)) break;
    await delay(1000);
  }
  const now = Date.now();
  writeFileSync(join(cotalHome, 'update-check.json'), JSON.stringify({ v: 1, latest: target, checkedAt: now, attemptedAt: now, firstSeenAt: now - 3_601_000 }), { mode: 0o600 });
  writeFileSync(attemptFile, JSON.stringify({ version: target, next: 0, result: 'fixture due', failures: 0 }), { mode: 0o600 });
}

const readStarts = () => {
  const store = join(prefix, 'lib/.cotal-generations');
  return existsSync(store) ? readdirSync(store).filter(name => name.startsWith('.start-')).map(name => read(join(store, name))) : [];
};
const npm = await registry();
const restoreRegistry = configureCandidateRegistry(home, npm.url);
env.npm_config_registry = npm.url;
let unit, installed = false;
try {
  ok(await run('npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', join(packages, `cotal-ai-${A}.tgz`)]));
  report.umask = (process.umask(0o002) & 0o777).toString(8).padStart(4, '0');
  report.modesAfterInstall = modesOf(join(prefix, 'lib/node_modules/cotal-ai'));
  ok(await cli('telemetry', 'off', '--json'));
  ok(await cli('ext', 'seed'));
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
  const plan = JSON.parse(ok(await cli('daemon', 'install', '--dry-run', '--json'))).result;
  assert.equal(plan.state, 'would-install');
  unit = plan.unit;
  installed = true;
  ok(await cli('daemon', 'install', '--json'));
  for (let i = 0; i < 60 && !report.before; i++) {
    const row = await sample(unit);
    if (row.daemon.state === 'ready') report.before = row; else await delay(1000);
  }
  assert(report.before, 'the source daemon must answer before the update');
  assert.equal(report.before.daemon.version, A);

  // An update is over only when the record names an outcome. A record that has not changed for a while is a slow step, not an outcome.
  const isDone = row => /^(updated to |update failed|repaired and updated|Cotal \S+ did not start|version \S+ failed twice)/.test(row.attempt ?? '');
  const updateTo = async target => {
    if (method === 'manual') { channel.latest = target; await cli('update', '--self'); await observeUntilQuiet(unit, () => true, 10 * 60_000); }
    else { await startScheduler(unit, target); await observeUntilQuiet(unit, isDone); }
  };
  const controlUnit = verb => process.platform === 'linux'
    ? spawnSync('systemctl', ['--user', '--no-ask-password', verb, unit], { encoding: 'utf8', timeout: 150_000 })
    : verb === 'restart' ? spawnSync('/bin/launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${unit}`], { encoding: 'utf8', timeout: 150_000 })
      : spawnSync(process.execPath, [entry, 'daemon', verb, ...(verb === 'stop' ? ['--yes'] : []), '--json'], { encoding: 'utf8', timeout: 150_000, env });
  const restartUnit = async accepted => {
    if (brokenMode === 'later') writeFileSync(join(cotalHome, 'break-owner'), '', { mode: 0o600 });
    // The update was accepted. A broken owner shows up when the unit next starts, as after a reboot.
    const restarted = process.platform === 'linux'
      ? spawnSync('systemctl', ['--user', '--no-ask-password', 'restart', unit], { encoding: 'utf8', timeout: 150_000 })
      : spawnSync('/bin/launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${unit}`], { encoding: 'utf8', timeout: 150_000 });
    (report.restartRequests ??= []).push({ status: restarted.status, stderr: restarted.stderr.trim().slice(-300) });
    await observeUntilQuiet(unit, row => row.daemon.state === 'ready' || row.attempt !== accepted, 10 * 60_000);
  };
  const generationStore = join(prefix, 'lib/.cotal-generations');
  const storeNames = () => existsSync(generationStore) ? readdirSync(generationStore) : [];
  const waitReady = async (version, ms = 5 * 60_000) => {
    const until = Date.now() + ms;
    let row;
    while (Date.now() < until) { row = await sample(unit); if (row.daemon.state === 'ready' && row.daemon.version === version) return row; await delay(3000); }
    return row;
  };
  // After the safety net ran and retirement has removed what it removes: the service must start, again and again, and cold.
  const afterFallback = async (back, generationsLeft) => {
    const until = Date.now() + 4 * 60_000;
    while (Date.now() < until && storeNames().filter(name => /^[a-f0-9]{32}$/.test(name)).length !== generationsLeft) await delay(5000);
    const names = storeNames();
    const descriptor = names.find(name => /^\.active-[a-f0-9]{64}\.json$/.test(name));
    report.retirement = { generations: names.filter(name => /^[a-f0-9]{32}$/.test(name)), marks: names.filter(name => /^\.(left|confirmed)-/.test(name)), descriptor: descriptor ? read(join(generationStore, descriptor)) : undefined };
    const restarts = [];
    for (let i = 0; i < 3; i++) {
      controlUnit('restart');
      const row = await waitReady(back);
      restarts.push({ version: row?.daemon.version, state: row?.daemon.state, error: row?.daemon.error });
    }
    controlUnit('stop');
    const down = await sample(unit);
    controlUnit('start');
    const cold = await waitReady(back);
    report.afterRetirement = { restarts, whileStopped: { state: down.daemon.state, error: down.daemon.error }, cold: { version: cold?.daemon.version, state: cold?.daemon.state, error: cold?.daemon.error }, nrestarts: native(unit).NRestarts };
  };
  const touchAttempt = patch => writeFileSync(attemptFile, `${JSON.stringify({ ...read(attemptFile), ...patch })}\n`, { mode: 0o600 });
  const announce = latest => writeFileSync(join(cotalHome, 'update-check.json'), JSON.stringify({ v: 1, latest, checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() - 7_200_000 }), { mode: 0o600 });
  const requested = version => report.archiveRequests.filter(path => path.endsWith(`/cotal-ai-${version}.tgz`)).length;

  const accepted = target => report.samples.at(-1).attempt === `updated to ${target}`;
  let first = B;
  if (brokenMode === 'second') {
    await updateTo(B);
    await observeUntilQuiet(unit, row => row.daemon.version === B && row.daemon.state === 'ready', 10 * 60_000);
    report.afterFirstUpdate = { version: report.samples.at(-1).daemon.version, startRecords: readStarts() };
    first = C;
  }
  await updateTo(first);
  if (brokenMode !== 'daemon' && brokenMode !== 'healthy' && accepted(first)) {
    report.updateAccepted = report.samples.at(-1);
    await restartUnit(`updated to ${first}`);
    if (brokenMode === 'later' || process.platform === 'linux' && ['owner', 'second'].includes(brokenMode)) await afterFallback(brokenMode === 'second' ? B : A, brokenMode === 'second' ? 1 : 0);
  }
  if (brokenMode === 'retry') {
    const sentence = read(attemptFile)?.result;
    report.sentenceAfterFallback = sentence;
    const gone = () => { const names = existsSync(join(prefix, 'lib/.cotal-generations')) ? readdirSync(join(prefix, 'lib/.cotal-generations')) : []; return { generations: names.filter(name => /^[a-f0-9]{32}$/.test(name)).length, left: names.filter(name => /^\.(left|confirmed|start)-/.test(name)) }; };
    const again = Date.now();
    const retried = await cli('update', '--self');
    const afterFirstRetry = report.samples.length;
    await restartUnit(sentence ?? '');
    await observeUntilQuiet(unit, row => row.daemon.state === 'ready', 10 * 60_000);
    report.retry = { exit: retried.code, ms: Date.now() - again, tail: (retried.stdout + retried.stderr).split('\n').filter(Boolean).slice(-4), record: read(attemptFile), store: gone(), startRecords: readStarts(), version: report.samples.at(-1).daemon.version, restarts: report.samples.slice(afterFirstRetry).map(row => row.native.NRestarts).at(-1) };
    // Now the fixed release: the same command, the registry's latest is the fixed 0.151.3.
    channel.fixed = true;
    const fixed = await cli('update', '--self');
    await restartUnit(`updated to ${B}`);
    await observeUntilQuiet(unit, row => row.daemon.version === B && row.daemon.state === 'ready', 10 * 60_000);
    const marksUntil = Date.now() + 4 * 60_000;
    while (Date.now() < marksUntil && storeNames().some(name => name.startsWith('.left-'))) await delay(5000);
    const kept = storeNames().find(name => /^\.active-[a-f0-9]{64}\.json$/.test(name));
    report.fixed = { exit: fixed.code, record: read(attemptFile), version: report.samples.at(-1).daemon.version, startRecords: readStarts(), store: gone(), descriptor: kept ? read(join(generationStore, kept)) : undefined };
  }
  if (brokenMode === 'newer') {
    // A day later the automatic update must not install the release that did not start, by itself.
    const before = { archives: requested(B), result: read(attemptFile)?.result };
    touchAttempt({ next: 0 }); announce(B);
    await delay(75_000);
    await sample(unit);
    report.dayLater = { installedAgain: requested(B) > before.archives, resultUnchanged: read(attemptFile)?.result === before.result, version: report.samples.at(-1).daemon.version };
    channel.latest = C; announce(C); touchAttempt({ next: 0 });
    await observeUntilQuiet(unit, row => row.daemon.version === C && row.daemon.state === 'ready' && row.attempt === `updated to ${C}`, 15 * 60_000);
    // The owner is not restarted by an update: start it, as after a reboot, so its own start is counted and confirmed.
    await restartUnit(`updated to ${C}`);
    await observeUntilQuiet(unit, row => row.daemon.version === C && row.daemon.state === 'ready', 10 * 60_000);
  } else if (brokenMode === 'healthy' && accepted(B)) {
    report.updateAccepted = report.samples.at(-1);
    await restartUnit(`updated to ${B}`);
    await observeUntilQuiet(unit, row => row.daemon.version === B && row.daemon.state === 'ready', 10 * 60_000);
  }
  const final = report.samples.at(-1);
  const attempt = read(attemptFile);
  const version = await cli('--version');
  const store = join(prefix, 'lib/.cotal-generations');
  const names = existsSync(store) ? readdirSync(store) : [];
  const startRecords = readStarts();
  report.startRecords = startRecords;
  report.store = { generations: names.filter(name => /^[a-f0-9]{32}$/.test(name)).length, marks: names.filter(name => /^\.(confirmed|left)-/.test(name)) };
  report.anotherAccountLine = report.calls.some(call => /a Cotal process is running under another account/.test(call.stdout + call.stderr))
    || /a Cotal process is running under another account/.test(existsSync(join(cotalHome, 'update-attempt.log')) ? readFileSync(join(cotalHome, 'update-attempt.log'), 'utf8') : '');
  const running = row => ({ selected: version.code === 0 && version.stdout.split('\n')[0] === `cotal-ai ${row}`, answering: final.daemon.state === 'ready' && final.daemon.version === row });
  const sentence0 = report.sentenceAfterFallback;
  const forward = brokenMode === 'healthy' ? B : brokenMode === 'newer' ? C : undefined;
  if (brokenMode === 'retry') {
    Object.assign(report.checks, {
      retryEndedOnPrevious: report.retry.version === A && report.retry.exit === 0,
      retryBounded: report.retry.ms < 15 * 60_000,
      retrySameSentence: report.retry.record?.result === sentence0 && report.retry.record?.fallback?.version === B,
      // What stays is the left mark (with the descriptor): it keeps selection on the installed tree. No generation, no start record.
      retryNothingLeft: report.retry.store.generations === 0 && report.retry.store.left.every(name => name.startsWith('.left-')) && report.retry.startRecords.length === 0,
      fixedInstalled: report.fixed.version === B && report.fixed.record?.result === `updated to ${B}` && report.fixed.record?.fallback === undefined,
      fixedConfirmed: report.fixed.startRecords.some(record => record.version === B && record.state === 'confirmed'),
      // (d) the leftover mark is gone and the descriptor names the newly installed generation, which is the one still on disk
      fixedReplacedMarkAndDescriptor: report.fixed.store.left.every(name => !name.startsWith('.left-')) && report.fixed.store.generations === 1 && report.fixed.descriptor?.generation.id === storeNames().find(name => /^[a-f0-9]{32}$/.test(name)),
    });
  }
  if (brokenMode !== 'retry') Object.assign(report.checks, forward ? {
    targetSelected: running(forward).selected,
    targetDaemonAnswering: running(forward).answering,
    recordedAsUpdated: attempt?.result === `updated to ${forward}`,
    startConfirmed: startRecords.some(record => record.version === forward && record.state === 'confirmed'),
    recoveryClosed: final.recovery === 'absent' || final.recovery === 'cleared',
    ...(brokenMode === 'newer' ? {
      failedVersionNotInstalledAgain: report.dayLater.installedAgain === false && report.dayLater.resultUnchanged && report.dayLater.version === A,
      newerVersionTaken: requested(C) > 0,
      fallbackFactCleared: attempt?.fallback === undefined && attempt?.failures === 0,
    } : {}),
  } : {
    ...(() => { const back = brokenMode === 'second' ? B : A; return {
      previousVersionSelected: running(back).selected,
      previousDaemonAnswering: running(back).answering,
      ...(brokenMode === 'daemon' ? {} : { fallbackRecorded: attempt?.fallback?.version === first && attempt?.fallback?.to === back && /did not start/.test(attempt?.result ?? ''), failedVersionNotRetried: (attempt?.failures ?? 0) >= 2 }),
    }; })(),
    notRecordedAsUpdated: attempt?.result !== `updated to ${first}`,
    failureCounted: method === 'manual' || (attempt?.failures ?? 0) >= 1,
    recoveryClosed: final.recovery === 'absent' || final.recovery === 'cleared',
    ...(brokenMode === 'daemon' ? {} : {
      failedGenerationRemoved: report.store.generations === (brokenMode === 'second' ? 1 : 0),
      // The mark of a generation the guard left stays, with the descriptor: it keeps selection on the installed tree.
      ...(report.afterRetirement ? (() => {
        const back = brokenMode === 'second' ? B : A, after = report.afterRetirement, kept = report.retirement;
        return {
          // (a) three restarts after the fallback and after retirement: each starts and the daemon answers as the version Cotal went back to
          restartsAfterRetirementAnswer: after.restarts.length === 3 && after.restarts.every(row => row.version === back && row.state === 'ready'),
          // (b) a cold start: the unit stopped, nothing answering, then started again
          coldStartAfterRetirementAnswers: after.whileStopped.state === undefined && after.cold.version === back && after.cold.state === 'ready',
          // the descriptor stays; with a retained predecessor (c) it now names that generation and the next start works from it
          descriptorStaysAfterRetirement: Boolean(kept.descriptor) && (brokenMode === 'second' ? kept.generations.length === 1 && kept.descriptor.generation.id === kept.generations[0] : kept.generations.length === 0),
        };
      })() : {}),
      noMarkOutlivesItsGeneration: report.store.marks.every(name => name.startsWith('.left-') || names.includes(/-([a-f0-9]{32})\.json$/.exec(name)[1])),
      descriptorKept: names.some(name => /^\.active-[a-f0-9]{64}\.json$/.test(name)),
    }),
  });
  report.finalNative = native(unit);
  report.modesFinal = modesOf(join(prefix, 'lib/node_modules/cotal-ai'));
  report.checks.previousInstalledUnderUmask0002 = report.umask === '0002' && report.modesAfterInstall.groupWritableFiles > 0 && report.modesAfterInstall.groupWritableFolders > 0;
  report.records = { attempt, recovery: read(recoveryFile), activation: readdirSync(cotalHome).filter(name => name.startsWith('update-activation')).map(name => [name, read(join(cotalHome, name))]) };
} catch (error) {
  report.failure = String(error?.stack ?? error);
  throw error;
} finally {
  try {
    if (installed) report.uninstall = await cli('daemon', 'uninstall', '--yes', '--json');
    if (unit && process.platform === 'linux') report.journal = spawnSync('journalctl', ['--user', '-u', unit, '--no-pager', '-n', '80', '-o', 'short-iso'], { encoding: 'utf8' }).stdout;
    const log = join(cotalHome, 'daemon', 'daemon.log');
    if (existsSync(log)) copyFileSync(log, join(output, `${brokenMode}-${method}-daemon.log`));
  } finally {
    writeFileSync(join(output, `${brokenMode}-${method}.json`), `${JSON.stringify(report, null, 2)}\n`);
    restoreRegistry();
    await npm.close();
  }
}
console.log(JSON.stringify({ method, brokenMode, observation: report.observation, checks: report.checks, attempt: report.records?.attempt }, null, 2));
process.exitCode = Object.values(report.checks).every(Boolean) ? 0 : 1;
