/** Run only on a disposable Windows runner. The source and target are real npm installations. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve, toNamespacedPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { globalConfigDir, mkSecretDir, writeSecretFileAtomic } from '@cotal-ai/core';
import { homeCotalDir, readMeshRegistry, removeMesh, spaceSegment, win32ProcessBinding } from '@cotal-ai/workspace';
import { createFixtureSpace } from './_fixture-space.mjs';
import { installFixtureSeat } from './_fixture-seat.mjs';
import { connectorCopyRegistry, fixtureNpm } from './connector-copy-registry.mjs';

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(!process.env.COTAL_HOME && !process.env.XDG_CONFIG_HOME, 'The scheduled task uses the actual profile');
const exec = promisify(execFile);
const archives = resolve(process.argv[2]);
const verdict = process.argv[3];
assert.ok(['defer', 'live'].includes(verdict));
const reportFile = resolve(process.argv[4]);
const published = process.argv[5] === 'fixture' ? undefined : process.argv[5];
const method = process.argv[6] ?? 'manual';
assert.ok(['manual', 'automatic', 'renewal-control'].includes(method));
// The native release can take several minutes. Its first stock renewal would confound the update observation.
const seatBearerSeconds = verdict === 'live' && method !== 'renewal-control' ? 900 : undefined;
const releasePath = process.env.PROOF_RELEASE_PATH && process.env.PROOF_RELEASE_PATH !== 'none' ? process.env.PROOF_RELEASE_PATH : undefined;
assert.ok(!releasePath || ['update-self', 'automatic', 'reinstall'].includes(releasePath));
const settingsState = process.env.PROOF_SETTINGS_STATE && process.env.PROOF_SETTINGS_STATE !== 'no-set' ? process.env.PROOF_SETTINGS_STATE : undefined;
assert.ok(!settingsState || ['set-then-admin', 'legacy-set'].includes(settingsState) && releasePath, 'a settings state applies to a release path run');
const legacySet = settingsState === 'legacy-set';
assert.ok(!published || verdict === 'defer' && (['0.192.0', '0.193.1'].includes(published) || published === '0.198.0' && releasePath && !legacySet || published === '0.195.0' && legacySet));
// The fixture source runs this checkout's build as the installed release, so only the automatic route applies to it: the service runs
// the update with the code under test, which is the point of that run.
const fixtureRoute = published === undefined && releasePath === 'automatic' && !settingsState;
assert.ok(!releasePath || fixtureRoute || (legacySet ? published === '0.195.0' : published === '0.198.0'), 'a release path run starts from published 0.198.0, from 0.195.0 for legacy-set, or is the automatic route on the fixture source');
const meshRecord = process.env.PROOF_MESH_RECORD === 'none' ? 'none' : 'keep';
assert.ok(meshRecord === 'keep' || releasePath, 'dropping the mesh record applies to a release path run');
const scratch = mkdtempSync(join(process.env.LOCALAPPDATA, 'cu-'));
const machineHome = homeCotalDir();
const taskReceipt = join(machineHome, 'daemon', 'service-unit.json');
assert.ok(!existsSync(taskReceipt), 'Use a disposable profile with no installed background service');
mkSecretDir(machineHome);
writeFileSync(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false }), { flag: 'wx' });
const prefix = join(scratch, 'p');
const runtime = join(prefix, 'node_modules', 'cotal-ai');
const node = process.execPath;
const cli = join(runtime, 'dist', 'cotal.js');
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.toUpperCase().startsWith('COTAL_')) delete cleanEnv[key];
const env = { ...cleanEnv, PATH: `${prefix}${delimiter}${process.env.PATH}`, npm_config_prefix: prefix,
  npm_config_cache: join(scratch, 'cache'), npm_config_fetch_retries: '0', DO_NOT_TRACK: '1' };
if (process.env.COTAL_TELEMETRY !== undefined) env.COTAL_TELEMETRY = process.env.COTAL_TELEMETRY;
const report = { head: process.env.GITHUB_SHA, verdict, published };
const note = (key, value) => {
  report[key] = value;
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`${key}: ${JSON.stringify(value)}`);
};
const options = { cwd: scratch, env, windowsHide: true, timeout: 420_000, maxBuffer: 8 * 1024 * 1024 };
const run = async (args, cwd = scratch) => {
  try { return { code: 0, ...await exec(node, [cli, ...args], { ...options, cwd }) }; }
  catch (error) { return { code: error.code ?? null, stdout: error.stdout, stderr: error.stderr }; }
};
const daemon = async (verb, ...args) => {
  const result = await run(['daemon', verb, '--json', ...args]);
  assert.equal(result.code, 0, `${verb}: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout).result;
};
const settings = { cwd: scratch, env };
const registry = await connectorCopyRegistry(archives, scratch, env, Boolean(published));
const sourceVersion = published ?? registry.before;
const publishedEnv = { ...env, npm_config_registry: 'https://registry.npmjs.org/' };
env.npm_config_registry = registry.registry;
Object.assign(process.env, env);
const native = win32ProcessBinding();
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const birth = pid => {
  assert.ok(Number.isInteger(pid) && pid > 0);
  const pin = native.pinProcess(pid);
  try { assert.ok(!pin.exited()); return pin.token; }
  finally { pin.close(); }
};
const HIGH_INTEGRITY = 'S-1-16-12288';
const tokenFacts = async () => {
  const { stdout } = await exec('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], { windowsHide: true });
  return { user: native.userSid(), elevated: stdout.includes(HIGH_INTEGRITY) };
};
// Read only. The access list icacls prints for a folder, one line per entry, with the folder's own path hidden.
const readAcl = folder => {
  try {
    return execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [folder], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).map(line => line.split(folder).join('<folder>').trim()).filter(line => line && !/^Successfully processed/i.test(line));
  } catch (error) { return `unreadable: ${String(error.message).slice(0, 120)}`; }
};
// Read only. The account's Cotal config folder and every folder above it up to the profile folder, as the system reports
// them: each owner and access list, against the account's SID. Paths are given relative to the profile folder.
const configFolderFacts = () => {
  const profile = resolve(process.env.USERPROFILE);
  try {
    const self = native.userSid();
    const folders = [];
    for (let folder = resolve(globalConfigDir()); folder.startsWith(profile) ; folder = dirname(folder)) {
      const label = folder === profile ? '<profile>' : `<profile>${folder.slice(profile.length)}`;
      try { folders.push({ folder: label, owner: native.securityInfo(toNamespacedPath(folder)).owner, acl: readAcl(folder) }); }
      catch (error) { folders.push({ folder: label, error: String(error.message).slice(0, 120) }); }
      if (folder === profile) break;
    }
    return { self, folders };
  } catch (error) { return { error: String(error.message).slice(0, 200) }; }
};
// Send one request to `<node> <cotal.js> daemon desktop` as the app does (desktop/src-tauri/src/app.rs:167): one JSON line on
// stdin, one JSON frame per line on stdout. The result frame is kept whole with drive paths and URLs hidden; the other frames
// are only counted by event name, because a login prompt can carry a code. The proof's own environment is used, not the app's
// cleared one, and the service this proof installs later is not running yet, so the frame is whatever the bridge gives.
const inConfig = text => String(text).split(globalConfigDir()).join('<config>');
const scrub = text => String(text).replace(/[A-Za-z]:\\[^\s"',;]+/g, '<path>').replace(/https?:\/\/[^\s"',;]+/g, '<url>');
const desktopRequest = (request, timeoutMs) => new Promise(resolve => {
  const child = spawn(node, [cli, 'daemon', 'desktop'], { cwd: scratch, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '', timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => {
    clearTimeout(timer);
    const frames = [];
    for (const line of out.split(/\r?\n/).filter(Boolean)) { try { frames.push(JSON.parse(line)); } catch { frames.push({ unparsed: scrub(line).slice(0, 200) }); } }
    const result = frames.findLast(frame => frame.event === 'result');
    const events = {};
    for (const frame of frames) events[frame.event ?? 'unparsed'] = (events[frame.event ?? 'unparsed'] ?? 0) + 1;
    resolve({ request: request.op, exit: code, timedOut, events, result: result ? JSON.parse(scrub(JSON.stringify(result))) : null, stderr: scrub(err).slice(0, 600) });
  });
  child.stdin.end(`${JSON.stringify(request)}\n`);
});
// The owner of the config folder and of its seed and extensions folders when they exist, by name.
const roots = () => {
  const facts = configFolderFacts();
  const owners = { config: facts.folders?.[0]?.owner ?? null };
  for (const name of ['seed', 'extensions']) {
    const folder = join(globalConfigDir(), name);
    try { owners[name] = existsSync(folder) ? native.securityInfo(toNamespacedPath(folder)).owner : null; }
    catch (error) { owners[name] = `unreadable: ${String(error.message).slice(0, 80)}`; }
  }
  return owners;
};
// The two desktop requests and the stub-app setup, each with the owners of the config, seed and extensions folders before and
// after. Used by the cell that runs after a failure and by the pair of runs that compares the settings folder's owner.
const desktopRows = async () => {
  const desktop = [];
  for (const [request, timeoutMs] of [
    // `setup` installs the background service and signs in against the fixture's identity provider; the proof's cleanup
    // removes the service when it ends. OpenCode has no Windows installer, so its install is refused before any download.
    [{ op: 'setup', space: fixture.space, idp: fixture.idpUrl }, 150_000],
    [{ op: 'agent-app-install', name: 'opencode' }, 60_000],
  ]) {
    const before = roots();
    const frame = await desktopRequest(request, timeoutMs);
    desktop.push({ ...frame, ownersBefore: before, ownersAfter: roots() });
  }
  // The same setup with one agent app present. On Windows the Manager reads its application PATH from the Machine and User Path
  // values and the node folder (bin/daemon/desktop-path.ts), so the stub folder is added to the User Path for this request only
  // and the value is put back exactly as it was. The stub answers a version probe and installs nothing. It is OpenCode's name
  // because that connector needs no wake channel; the availability check only looks for the program on PATH.
  const userPathValue = async () => (await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', "$v=[Environment]::GetEnvironmentVariable('Path','User'); if ($null -eq $v) { '<unset>' } else { $v }"], { windowsHide: true })).stdout.replace(/\r?\n$/, '');
  const setUserPath = value => exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', "if ($env:PROOF_USER_PATH -eq '<unset>') { [Environment]::SetEnvironmentVariable('Path',$null,'User') } else { [Environment]::SetEnvironmentVariable('Path',$env:PROOF_USER_PATH,'User') }"], { windowsHide: true, env: { ...process.env, PROOF_USER_PATH: value } });
  const stubDir = mkdtempSync(join(scratch, 'agent-stub-'));
  const stub = join(stubDir, 'opencode.cmd');
  writeFileSync(stub, '@echo off\r\necho opencode 0.0.0\r\n');
  const originalUserPath = await userPathValue();
  const withStub = { request: 'setup with a stub agent app', stubName: 'opencode.cmd', userPathBefore: originalUserPath === '<unset>' ? originalUserPath : '<kept, length ' + originalUserPath.length + '>' };
  try {
    await setUserPath(originalUserPath === '<unset>' ? stubDir : `${originalUserPath.replace(/;+$/, '')};${stubDir}`);
    const before = roots();
    const frame = await desktopRequest({ op: 'setup', space: fixture.space, idp: fixture.idpUrl }, 180_000);
    desktop.push({ ...withStub, ...frame, ownersBefore: before, ownersAfter: roots() });
  } catch (error) { desktop.push({ ...withStub, error: scrub(error.message).slice(0, 300) }); }
  finally {
    try { await setUserPath(originalUserPath); } catch (error) { note('userPathRestoreFailed', scrub(error.message).slice(0, 300)); }
    try { unlinkSync(stub); } catch { /* the stub folder is in the runner's scratch */ }
    note('userPathRestored', (await userPathValue().catch(() => 'unreadable')) === originalUserPath);
  }
  return desktop;
};
// No assertion. What each command does once the proof has failed, while the config folder is owned by someone other than the
// account, which is the case an elevated first run leaves: its exit code, its first stderr line and the owner of the config
// folder and of its seed and extensions folders when they exist, before and after. It runs after the failure has been
// recorded, so the proof's own failure is what it would have been without it. `ext seed --repair` is last, because it is the
// one row that changes the machine. Left out: `ext add` (the fixture's own is recorded as failedCommand), starting an agent
// (it needs the installed service, which this proof installs later) and anything that needs a model or a signed-in app.
const commandCell = async () => {
  const wanted = [
    ['status', ['status', '--plain']],
    ['ext list', ['ext', 'list', '--plain']],
    ['update --check', ['update', '--check', '--plain']],
    ['ext seed --repair', ['ext', 'seed', '--repair']],
  ];
  const rows = [];
  for (const [name, args] of wanted) {
    const before = roots();
    const result = await run(args, fixture.participant);
    const first = String(result.stderr ?? '').split(/\r?\n/).find(line => line.trim());
    rows.push({ command: name, exit: result.code, firstStderrLine: first ? first.replace(/[A-Za-z]:\\[^\s"']+/g, '<path>').slice(0, 200) : null, ownersBefore: before, ownersAfter: roots() });
  }
  const desktop = await desktopRows();
  note('commandCell', { self: native.userSid(), rows, desktop, left_out: ['ext add: recorded as failedCommand', 'agent start: needs the installed service, which comes later in the proof', 'anything that needs a model or a signed-in agent app'] });
};
// The settings owner run. It makes the Cotal settings folder, and the seed and extensions folders under it, owned by the account
// ('account') or leaves them as the elevated fixture made them, owned by Administrators ('administrators'), then adds the
// fixture's connector the way the proof always does and records what the common commands and the desktop requests do, with a stub
// agent app on the path. It runs against whatever code this checkout holds, so the same two inputs on a checkout with and without
// the owner change are the control and the comparison. It stops before the update and does not assert.
const settingsOwnerRun = async mode => {
  const self = native.userSid();
  note('settingsOwnerRun', { mode, self, before: roots() });
  if (mode === 'account') {
    const changed = [];
    for (const name of ['', 'seed', 'extensions']) {
      const folder = name ? join(globalConfigDir(), name) : globalConfigDir();
      if (!existsSync(folder)) { changed.push({ folder: name || 'config', skipped: 'does not exist' }); continue; }
      try { execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [folder, '/setowner', `*${self}`], { windowsHide: true, stdio: 'pipe' }); changed.push({ folder: name || 'config', ok: true }); }
      catch (error) { changed.push({ folder: name || 'config', error: scrub(error.message).slice(0, 200) }); }
    }
    note('settingsOwnerSet', { changed, after: roots() });
  }
  try {
    seat = await installFixtureSeat({ root: join(scratch, 'f'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: verdict === 'live', seatBearerUrl: fixture.seatBearerUrl });
    note('settingsOwnerExtAdd', { completed: true, owners: roots() });
  } catch (error) {
    const seen = error.observation;
    note('settingsOwnerExtAdd', { completed: false, code: seen?.code ?? null, stderr: scrub(String(seen?.stderr ?? error.message)).slice(0, 1200), owners: roots() });
  }
  await commandCell();
  throw pairComplete;
};
// How an installation on an Administrators-owned settings folder gets a fixed build, from published 0.198.0 and with no agent and
// no fixture seat. The checkout's build is served by the fixture registry as the newest release, so the fixed code is what the
// route installs. Each dispatch runs ONE route, because the routes change the same machine: update-self runs `cotal update --self`;
// automatic makes one automatic update due and watches the service; reinstall runs the global install of the first fixed build a
// person would run, then `ext seed --repair` and `status`, then a later update to the second fixed build. Every step records its exit code, the first error line, the installed version afterwards and the owners
// of the settings folders. It asserts nothing and ends without an error.
const installedRelease = () => { try { return JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version; } catch (error) { return `unreadable: ${error.code ?? error.message}`; } };
const shownLines = (text, count) => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).filter(line => line.trim()).slice(0, count)
  .map(line => commandLike(line) ? '<line withheld: command line>' : placeholders(line).slice(0, 300));
const releaseStep = async (name, args) => {
  const before = { version: installedRelease(), owners: roots() };
  const result = await run(args, fixture.participant);
  const first = String(result.stderr ?? '').split(/\r?\n/).find(line => line.trim());
  const row = { step: name, exit: result.code, firstStderrLine: first ? scrub(inConfig(first)).slice(0, 300) : null, stderrLines: shownLines(result.stderr, 8), stdoutTail: scrub(String(result.stdout ?? '').trim().split(/\r?\n/).slice(-3).join(' | ')).slice(0, 300), versionBefore: before.version, versionAfter: installedRelease(), ownersBefore: before.owners, ownersAfter: roots() };
  const fresh = await run(['--version'], fixture.participant);
  row.newProcessVersion = scrub(String(fresh.stdout ?? '').trim()).slice(0, 80);
  row.newProcessVersionLines = shownLines(fresh.stdout, 8);
  return row;
};
// The case where a connector set already exists under an Administrators-owned settings folder. The folders are made the account's
// own, the installed release runs `ext seed` so it can make the set, and the folders are given back to Administrators. The set is
// then checked on disk. If it does not exist the run says so and stops without an error: it never reports a run with no set as
// one with a set. `ext seed --repair` is tried only if the plain `ext seed` made no set. Test set-up only.
const BUILTIN_ADMINISTRATORS = 'S-1-5-32-544';
const setOwner = (folder, sid, recursive = false) => {
  try { execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [folder, '/setowner', `*${sid}`, ...(recursive ? ['/T', '/C'] : [])], { windowsHide: true, stdio: 'pipe' }); return { ok: true }; }
  catch (error) { return { error: scrub(error.message).slice(0, 200) }; }
};
const setFolders = () => setOwners().sets.filter(row => row.selection !== null);
const constructSet = async () => {
  const self = native.userSid();
  const record = { owners: { start: roots() } };
  const config = globalConfigDir();
  record.account = ['', 'seed', 'extensions'].filter(name => existsSync(name ? join(config, name) : config)).map(name => ({ folder: name || 'config', ...setOwner(name ? join(config, name) : config, self) }));
  record.owners.afterAccount = roots();
  for (const [step, args] of [['ext seed', ['ext', 'seed']], ['ext seed --repair', ['ext', 'seed', '--repair']]]) {
    if (setFolders().length) break;
    const result = await run(args, fixture.participant);
    const first = String(result.stderr ?? '').split(/\r?\n/).find(line => line.trim());
    (record.seeds ??= []).push({ step, exit: result.code, firstStderrLine: first ? scrub(first).slice(0, 300) : null });
  }
  record.setsAfterSeed = setOwners();
  record.setExists = setFolders().length > 0;
  if (record.setExists) {
    const installs = join(config, 'installs');
    record.administrators = [{ folder: 'config', ...setOwner(config, BUILTIN_ADMINISTRATORS) }, { folder: 'installs (and below)', ...setOwner(installs, BUILTIN_ADMINISTRATORS, true) }];
  }
  record.owners.afterAdministrators = roots();
  record.setsAfterAdministrators = setOwners();
  return record;
};
// The population a release that had Windows retention and no owner rule leaves behind: 0.195.0 run from this elevated session makes the
// connector set and its selection file, and the token's default owner makes them Administrators-owned. The proof then installs
// published 0.198.0 over it with the global install a person would run, and the route goes on from there. Nothing here changes an
// owner. If the set, its selection file or the Administrators owner is missing, or 0.198.0 does not install, the run says so and
// ends without an error before any route.
const constructLegacySet = async () => {
  const record = { start: { version: installedRelease(), owners: roots() } };
  const seed = await run(['ext', 'seed'], fixture.participant);
  const first = String(seed.stderr ?? '').split(/\r?\n/).find(line => line.trim());
  record.seed = { exit: seed.code, firstStderrLine: first ? scrub(inConfig(first)).slice(0, 300) : null };
  record.setsAfterSeed = setOwners();
  const made = record.setsAfterSeed.sets.filter(row => row.selection !== null);
  record.setExists = made.length > 0;
  record.administratorsOwned = record.setExists && made.every(row => row.owner === 'S-1-5-32-544' && row.selection === 'S-1-5-32-544') && record.setsAfterSeed.config === 'S-1-5-32-544';
  if (!record.administratorsOwned) return record;
  const install = { step: 'npm install -g cotal-ai@0.198.0', versionBefore: installedRelease() };
  try { await fixtureNpm(['install', '-g', 'cotal-ai@0.198.0'], { cwd: scratch, env: publishedEnv }); install.exit = 0; }
  catch (error) { install.exit = error.code ?? null; install.error = scrub(String(error.stderr ?? error.message)).slice(0, 600); }
  install.versionAfter = installedRelease();
  record.install = install;
  record.setsAfterInstall = setOwners();
  record.ready = install.versionAfter === '0.198.0';
  return record;
};
const attemptLog = () => {
  try {
    const lines = readFileSync(join(machineHome, 'update-attempt.log'), 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).filter(line => line.trim());
    const shown = line => scrub(inConfig(line)).slice(0, 300);
    return { lines: lines.length, refusals: lines.filter(line => /✗|refus|owned by|not private|continuity|failed|error/i.test(line)).slice(0, 12).map(shown), tail: lines.slice(-2).map(shown) };
  } catch (error) { return { unreadable: error.code ?? error.message }; }
};
// What an automatic attempt left behind, read right after the attempt is seen to end and before any retry can start over: the last
// 40 lines of the updater's log, the attempt record's plain fields (its result carries the updater's exit code), the receipt's flags,
// and the owner of every folder one level under the config folder plus installs/<key> and installs/<key>/sets. The account name, host
// name and the account's SID are replaced by placeholders. A log line that looks like a command line is withheld and counted, and the
// receipt's command and environment are never read into the record. The updater's own output goes to that log: the service does
// not keep a separate stream.
const placeholders = text => {
  let out = inConfig(text).replace(/S-1-5-21-[\d-]+/g, '<account sid>');
  for (const [value, label] of [[native.userSid(), '<account sid>'], [process.env.USERNAME, '<account>'], [process.env.USERDOMAIN, '<host>'], [process.env.COMPUTERNAME, '<host>']])
    if (value && value.length >= 3) out = out.split(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join(label);
  return scrub(out);
};
const commandLike = line => /\bcommand\b|\bargv\b|\bcmd\.exe\b|\bnode\.exe\b|\bnpm\.cmd\b|\/d \/s \/c/i.test(line);
const afterAttempt = () => {
  const record = {};
  try {
    const lines = readFileSync(join(machineHome, 'update-attempt.log'), 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).filter(line => line.trim());
    const last = lines.slice(-40);
    record.log = { totalLines: lines.length, withheldAsCommandLines: last.filter(commandLike).length, last: last.map(line => commandLike(line) ? '<line withheld: command line>' : placeholders(line).slice(0, 300)) };
  } catch (error) { record.log = { unreadable: error.code ?? error.message }; }
  const plain = path => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return Object.fromEntries(Object.entries(parsed).filter(([key, value]) => !/argv|env|command/i.test(key) && ['string', 'number', 'boolean'].includes(typeof value)).map(([key, value]) => [key, typeof value === 'string' ? placeholders(value).slice(0, 300) : value]));
    } catch (error) { return { unreadable: error.code ?? error.message }; }
  };
  record.attempt = plain(join(machineHome, 'update-attempt.json'));
  try {
    const refusal = JSON.parse(readFileSync(join(machineHome, 'update-attempt.json'), 'utf8')).refusal;
    if (refusal !== undefined) record.attempt.refusal = { step: placeholders(String(refusal.step)).slice(0, 100), ...(refusal.code === undefined ? {} : { code: placeholders(String(refusal.code)).slice(0, 60) }), extraKeys: Object.keys(refusal).filter(key => !['step', 'code'].includes(key)) };
  } catch { /* the plain read above already says why the record cannot be read */ }
  record.updaterExit = /exited with (\S+?);/.exec(String(record.attempt.result ?? ''))?.[1] ?? null;
  const receipt = plain(join(machineHome, 'update-windows.json'));
  record.receipt = Object.fromEntries(Object.entries(receipt).filter(([key]) => ['failures', 'revoked', 'done', 'drained', 'unreadable'].includes(key)));
  const ownerOf = path => { try { return placeholders(native.securityInfo(toNamespacedPath(path)).owner); } catch (error) { return `unreadable: ${String(error.message).slice(0, 80)}`; } };
  const folders = path => { try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { return []; } };
  const config = globalConfigDir();
  record.configFolders = { config: ownerOf(config), children: Object.fromEntries(folders(config).map(name => [name, ownerOf(join(config, name))])) };
  const installs = join(config, 'installs');
  record.installs = Object.fromEntries(folders(installs).map(key => [key, { owner: ownerOf(join(installs, key)), sets: existsSync(join(installs, key, 'sets')) ? { owner: ownerOf(join(installs, key, 'sets')), versions: Object.fromEntries(folders(join(installs, key, 'sets')).map(name => [name, ownerOf(join(installs, key, 'sets', name))])) } : null }]));
  return record;
};
const releasePathRun = async mode => {
  if (legacySet) {
    const built = await constructLegacySet();
    note('settingsStateSetup', { state: settingsState, ...built });
    if (!built.ready) { note('releasePathResult', { mode, state: settingsState, outcome: 'P2 not constructed: ' + (!built.setExists ? 'the published 0.195.0 made no connector set with a selection file' : !built.administratorsOwned ? 'the set it made is not owned by Administrators' : '0.198.0 did not install') + ', so no route was run' }); throw pairComplete; }
  } else if (settingsState) {
    const built = await constructSet();
    note('settingsStateSetup', { state: settingsState, ...built });
    if (!built.setExists) { note('releasePathResult', { mode, state: settingsState, outcome: 'P2 not constructed: ext seed made no connector set, so no route was run' }); throw pairComplete; }
  }
  // The fixture records a signed-in mesh whose Manager is not running. On Windows the update's Manager check then asks the auth
  // service for a Manager, finds none and refuses before any owner rule is reached. `none` removes that one record, so the
  // machine is as one that never joined a mesh; the check then reports no Manager and the route runs.
  const meshes = () => readMeshRegistry().entries.map(entry => ({ space: entry.space === fixture.space ? '<fixture space>' : '<other>', mode: entry.mode ?? null }));
  const meshBefore = meshes();
  if (meshRecord === 'none') removeMesh(fixture.space);
  note('releasePathMesh', { meshRecord, before: meshBefore, after: meshes() });
  note('releasePathRun', { mode, state: settingsState ?? 'no-set', meshRecord, source: published, fixedRelease: registry.after, before: { version: installedRelease(), owners: roots() } });
  const rows = [];
  if (mode === 'update-self') rows.push(await releaseStep('update --self', ['update', '--self', '--plain']));
  if (mode === 'reinstall') {
    const install = { step: `npm install -g cotal-ai@${registry.before}`, versionBefore: installedRelease() };
    try { await fixtureNpm(['install', '-g', `cotal-ai@${registry.before}`], settings); install.exit = 0; }
    catch (error) { install.exit = error.code ?? null; install.error = scrub(String(error.stderr ?? error.message)).slice(0, 600); }
    install.versionAfter = installedRelease(); install.ownersAfter = roots();
    rows.push(install);
    rows.push(await releaseStep('ext seed --repair', ['ext', 'seed', '--repair']));
    rows.push(await releaseStep('status', ['status', '--plain']));
    // The registry's newest release is the later fixed build, so this is the update a person runs after the reinstall, from the
    // fixed version, on the same Administrators-owned settings folder.
    rows.push(await releaseStep('a later update from the fixed version', ['update', '--self', '--plain']));
  }
  if (mode === 'automatic') {
    const automatic = { step: 'one automatic update attempt', versionBefore: installedRelease(), stamps: [] };
    const config = join(process.env.USERPROFILE, '.npmrc');
    const original = existsSync(config) ? readFileSync(config) : undefined;
    try {
      try { automatic.install = scrub(JSON.stringify(await daemon('install'))).slice(0, 400); }
      catch (error) { automatic.installRefused = scrub(error.message).slice(0, 600); }
      writeFileSync(config, Buffer.concat([original ?? Buffer.alloc(0), Buffer.from(`\nregistry=${registry.registry}\n`)]));
      makeAutomaticUpdateDue(registry.after);
      const deadline = Date.now() + 300_000;
      let last;
      while (Date.now() < deadline) {
        const status = await run(['daemon', 'status', '--json']);
        let seen;
        try { const result = JSON.parse(status.stdout).result; seen = { version: result.version, pid: result.pid, lastResult: scrub(result.update?.lastResult ?? '').slice(0, 300), failures: result.update?.failures, automatic: result.update?.automatic }; }
        catch { seen = { answers: false, exit: status.code }; }
        if (JSON.stringify(seen) !== last) { last = JSON.stringify(seen); automatic.stamps.push({ at: new Date().toISOString().slice(11, 19), ...seen }); }
        if (seen.version === registry.after || /paused|refus|not private|owned by another/i.test(seen.lastResult ?? '')) break;
        await delay(3000);
      }
      automatic.afterAttempt = afterAttempt();
    } catch (error) { automatic.error = scrub(error.message).slice(0, 400); }
    finally {
      writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false }));
      if (original) writeFileSync(config, original); else if (existsSync(config)) unlinkSync(config);
    }
    automatic.attemptLog = attemptLog();
    automatic.versionAfter = installedRelease(); automatic.ownersAfter = roots();
    // Where the Manager continuity check refused the attempt, as the log says, the record names that step and its reason and does
    // not say agents are running. Checked only for the fixture source, whose build carries the change; published 0.198.0 still says agents.
    const refused = (automatic.afterAttempt?.log?.last ?? []).some(line => /running manager continuity check/.test(line));
    const attempt = automatic.afterAttempt?.attempt ?? {};
    automatic.recordNamesRefusal = refused ? { deferredNamesStep: String(attempt.deferred ?? '') === 'running manager continuity check refused; see update-attempt.log for the detail', refusalStep: attempt.refusal?.step ?? null, refusalCode: attempt.refusal?.code ?? null, refusalHasNoText: (attempt.refusal?.extraKeys ?? []).length === 0,
      saysAgents: /agents/i.test(String(attempt.deferred ?? '')) || /agents/i.test(String(attempt.result ?? '')) } : 'the log shows no continuity refusal, so nothing to check';
    if (fixtureRoute && refused && !(automatic.recordNamesRefusal.deferredNamesStep && automatic.recordNamesRefusal.refusalStep === 'running-manager-continuity-check' && !automatic.recordNamesRefusal.saysAgents && automatic.recordNamesRefusal.refusalHasNoText)) process.exitCode = 1;
    rows.push(automatic);
  }
  note('releasePathResult', { mode, rows });
  throw pairComplete;
};
// Read only. Polls the config folder while the update runs and records the owner of each update snapshot folder the
// moment it appears, as the system reports it, so who made the folder is measured and not inferred.
const watchSnapshotOwners = () => {
  const config = globalConfigDir();
  const seen = [];
  const names = new Set();
  const poll = () => {
    try {
      for (const name of readdirSync(config)) {
        if (!/^\.update-snapshot-/.test(name) || names.has(name)) continue;
        names.add(name);
        const folder = join(config, name);
        seen.push({ owner: native.securityInfo(toNamespacedPath(folder)).owner, acl: readAcl(folder), at: new Date().toISOString() });
      }
    } catch { /* The folder may not exist yet, or may be going away. */ }
  };
  const timer = setInterval(poll, 50);
  return () => { clearInterval(timer); poll(); return seen; };
};
// Read only. Which processes have conpty.node loaded: the process image path, pid, creation token and the path of the
// loaded conpty.node, so a file under the npm prefix reads differently from one under the retained runtime.
const conptyScript = "$ErrorActionPreference='SilentlyContinue';" +
  "$rows=foreach($p in Get-Process){$m=$p.Modules|Where-Object{$_.ModuleName -eq 'conpty.node'};if($m){[pscustomobject]@{pid=$p.Id;image=$p.Path;conpty=$m.FileName}}};" +
  "ConvertTo-Json -Compress -InputObject @($rows)";
const conptyHolders = async () => {
  try {
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', conptyScript], { windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 });
    const rows = JSON.parse(stdout.trim() || '[]');
    return (Array.isArray(rows) ? rows : [rows]).map(row => {
      try { return { ...row, birth: birth(row.pid) }; } catch { return { ...row, birth: null }; }
    });
  } catch (error) { return { error: String(error.message).slice(0, 200) }; }
};
const noteConptyHolders = async key => note(key, await conptyHolders());
// Read only. What the paused state shows: the service's own status reply and the update's records, as they are on disk.
const failedState = async () => {
  const records = {};
  for (const name of ['update-recovery.json', 'update-attempt.json', 'update-windows.json', 'update-windows-paused.json'])
    try { records[name] = JSON.parse(readFileSync(join(machineHome, name), 'utf8')); } catch (error) { records[name] = error.code === 'ENOENT' ? null : `unreadable: ${error.code ?? error.message}`; }
  const status = await run(['daemon', 'status', '--json']);
  return { status: { code: status.code, stdout: status.stdout?.slice(0, 6000), stderr: status.stderr?.slice(0, 2000) }, records };
};
const observedUpdate = async (label, args, cwd) => {
  await noteConptyHolders(`${label}ConptyHoldersBefore`);
  const stop = watchSnapshotOwners();
  const result = await run(args, cwd);
  note(`${label}SnapshotOwners`, stop());
  if (/EBUSY/.test(`${result.stdout}${result.stderr}`)) await noteConptyHolders(`${label}ConptyHolders`);
  if (result.code !== 0) note(`${label}FailedState`, await failedState());
  return result;
};

let fixture, seat, seatProcess, originalManager;
// What the proof records when it fails: the failing command, the config folder, the common commands and the desktop rows, and
// the diagnostics of the service and the agent host.
const recordFailure = async error => {
  if (error.observation) note('failedCommand', { args: error.observation.args, code: error.observation.code, stdout: String(error.observation.stdout ?? '').slice(0, 2000), stderr: String(error.observation.stderr ?? '').slice(0, 4000) });
  if (fixture) {
    const atFailure = configFolderFacts();
    note('configFolderAtFailure', atFailure);
    if (atFailure.folders?.[0]?.owner && atFailure.folders[0].owner !== atFailure.self) {
      try { await commandCell(); } catch (cellError) { note('commandCellError', String(cellError.message).slice(0, 300)); }
    }
    const space = join(machineHome, 'daemon', spaceSegment(fixture.space));
    const manager = join(space, 'manager');
    const diagnostics = [join(machineHome, 'daemon', 'daemon.log'), join(space, 'manager-task.json.failure'), join(space, 'manager-task.json.startup.log'),
      ...(existsSync(manager) ? readdirSync(manager).filter(name => /^manager(?:-[a-f0-9]+)?\.log$/.test(name)).map(name => join(manager, name)) : [])];
    for (const file of diagnostics) if (existsSync(file)) note(`diagnostic ${file}`, readFileSync(file, 'utf8').slice(-4000));
    const ticketFile = join(space, 'manager-task.json');
    if (existsSync(ticketFile)) {
      const { name, argv, cwd } = JSON.parse(readFileSync(ticketFile, 'utf8')).native.task;
      const command = `$task=Get-ScheduledTask -TaskName $env:PROOF_TASK -ErrorAction Stop; $info=$task | Get-ScheduledTaskInfo; @{state=[string]$task.State;result=$info.LastTaskResult;lastRun=$info.LastRunTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`;
      try {
        const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { ...options, env: { ...env, PROOF_TASK: name }, timeout: 15_000 });
        note('managerTaskFailure', { name, argv, cwd, task: JSON.parse(stdout) });
      } catch (taskError) { note('managerTaskFailure', { name, argv, cwd, error: taskError.message }); }
      try { await compareRetainedNodeNames(argv, cwd); }
      catch (probeError) { note('retainedNodeNamesError', probeError.message); }
    }
  }
};
// Thrown to leave the proof's try block when a settings owner run has recorded what it was asked to, so it is not an error.
const pairComplete = new Error('settings owner run complete');
async function observeTask(unit, pid) {
  const command = `
    $ErrorActionPreference='Stop'
    $scheduler=New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $task=$scheduler.GetFolder('\\').GetTask($env:PROOF_TASK)
    $instances=@($task.GetInstances(0) | ForEach-Object {
      @{ instance=$_.InstanceGuid; enginePid=$_.EnginePID; state=$_.State }
    })
    $action=Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $env:PROOF_PID)
    if (!$action) { throw 'Scheduled action process does not exist' }
    @{ enabled=$task.Enabled; logonType=$task.Definition.Principal.LogonType; runLevel=$task.Definition.Principal.RunLevel;
       instances=$instances; actionPid=$action.ProcessId; parentPid=$action.ParentProcessId; session=$action.SessionId } | ConvertTo-Json -Compress
  `;
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    ...options, env: { ...env, PROOF_TASK: unit, PROOF_PID: String(pid) }, timeout: 20_000,
  });
  const task = JSON.parse(stdout);
  assert.equal(task.enabled, true);
  assert.equal(task.logonType, 3);
  assert.equal(task.runLevel, 0);
  assert.equal(task.instances.length, 1);
  assert.equal(task.actionPid, pid);
  return task;
}

async function observe() {
  const status = await daemon('status');
  const manager = status.managers.find(row => row.space === fixture.space);
  assert.equal(manager.state, 'answering');
  assert.equal(manager.instanceId, originalManager.instanceId);
  const agents = status.agents.find(row => row.space === fixture.space);
  assert.equal(agents.state, 'read');
  assert.equal(agents.agents.length, 1);
  assert.equal(agents.agents[0].name, seatProcess.name);
  assert.equal(agents.agents[0].state, 'running');
  const { holder, instanceId, pid, root } = await fixture.readManagerLease(manager.instanceId);
  assert.ok(holder);
  assert.equal(instanceId, manager.instanceId);
  assert.equal(pid, manager.pid);
  return { service: { pid: status.pid, birth: birth(status.pid), version: status.version },
    manager: { pid, birth: birth(pid), instanceId }, seat: { pid: seatProcess.pid, birth: birth(seatProcess.pid), id: agents.agents[0].id, lifecycleUid: agents.agents[0].lifecycleUid },
    lease: { holder, instanceId, pid, root } };
}

async function observeManagerJob(identities) {
  const tool = `
    import { pathToFileURL } from 'node:url';
    import { join } from 'node:path';
    const [runtime, home, space] = process.argv.slice(1);
    const load = name => import(pathToFileURL(join(runtime, 'dist', 'daemon', name)));
    const { daemonPaths } = await load('endpoint.js');
    const { windowsManagerHost: host, custodianRequest } = await load('manager-host-win32.js');
    const ticket = host.readRecord(host.location(home, space, daemonPaths()).file);
    const where = host.location(home, space, daemonPaths(), ticket);
    const manager = host.readRecord(where.identity);
    await host.verify(where, manager, ticket);
    const { members } = await custodianRequest(where, manager, ticket, 'verify');
    process.stdout.write(JSON.stringify({ unit: where.unit, invocation: manager.invocation, custodian: manager.native, members }));
  `;
  const { stdout } = await exec(node, ['--input-type=module', '-e', tool, runtime, machineHome, fixture.space], options);
  const job = JSON.parse(stdout);
  assert.ok(job.members.includes(identities.manager.pid));
  assert.ok(job.members.includes(identities.seat.pid));
  assert.ok(!job.members.includes(identities.service.pid));
  assert.ok(!job.members.includes(job.custodian.pid));
  assert.equal(birth(job.custodian.pid), job.custodian.birth);
  return job;
}

async function compareRetainedNodeNames(argv, cwd) {
  const [renamed, entry] = argv;
  const stock = join(dirname(renamed), 'node.exe');
  if (renamed.toLowerCase() === stock.toLowerCase()) return;
  copyFileSync(renamed, stock, 1);
  const modules = join(dirname(entry), '..', '..', 'node_modules', '@cotal-ai');
  const inputs = [
    ['node startup', 'process.stdout.write(process.execPath)', []],
    ['workspace process addon', 'require(process.argv[1])', [join(modules, 'workspace', 'build', 'Release', `win32-${process.arch}`, 'creation.node')]],
    ['seat peer addon', 'require(process.argv[1])', [join(modules, 'seat', 'build', 'Release', `win32-${process.arch}`, 'peercred.node')]],
  ];
  try {
    const observations = [];
    for (const [label, script, args] of inputs) for (const executable of [renamed, stock]) {
      try {
        const answer = await exec(executable, ['-e', script, ...args], { ...options, cwd, timeout: 15_000 });
        observations.push({ label, executable, code: 0, stdout: answer.stdout });
      } catch (error) {
        observations.push({ label, executable, code: error.code, stderr: error.stderr });
      }
    }
    note('retainedNodeNames', observations);
  } finally { unlinkSync(stock); }
}

async function exchangeAcrossUpdate(seatId, update) {
  const { exchangeMessage, transport } = await fixture.openPeer();
  const exchanges = [];
  async function exchange() {
    const text = `hosted-update:${exchanges.length + 1}`;
    const started = Date.now();
    assert.equal(await exchangeMessage(seatId, text), `${seatProcess.pid}:${text}`);
    exchanges.push({ sequence: exchanges.length + 1, started, answered: Date.now() });
  }
  await exchange();
  let settled = false;
  const updating = update().finally(() => { settled = true; });
  try {
    while (!settled) { await exchange(); await delay(350); }
  } finally {
    note('probeTransport', transport);
    if (existsSync(seat.transport)) note('seatTransport', readFileSync(seat.transport, 'utf8'));
    await updating;
  }
  await exchange();
  assert.ok(exchanges.length >= 3, 'A mesh exchange must occur during the update attempt');
  note('meshExchanges', { first: exchanges[0], last: exchanges.at(-1), count: exchanges.length,
    longestMs: Math.max(...exchanges.map(row => row.answered - row.started)) });
  if (existsSync(seat.transport)) note('seatTransport', readFileSync(seat.transport, 'utf8'));
  return updating;
}

function makeAutomaticUpdateDue(version) {
  const now = Date.now();
  writeSecretFileAtomic(join(machineHome, 'update-check.json'), JSON.stringify({
    v: 1, latest: version, attemptedAt: now, checkedAt: now, firstSeenAt: now - 7_200_000,
  }));
  writeSecretFileAtomic(join(machineHome, 'update-attempt.json'), JSON.stringify({
    version, failures: 0, result: 'due fixture release', next: 0,
  }));
  writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: true, notify: true }));
}

async function waitForAutomaticDeferral(version) {
  makeAutomaticUpdateDue(version);
  const deadline = Date.now() + 90_000;
  for (;;) {
    const status = await daemon('status');
    if (/waiting for idle Managers: running agents remain/i.test(status.update?.lastResult ?? '')) return status.update;
    assert.ok(Date.now() < deadline, `Automatic admission did not defer: ${JSON.stringify(status.update)}`);
    await delay(1000);
  }
}

async function automaticUpdate() {
  const config = join(process.env.USERPROFILE, '.npmrc');
  const original = existsSync(config) ? readFileSync(config) : undefined;
  writeFileSync(config, Buffer.concat([original ?? Buffer.alloc(0), Buffer.from(`\nregistry=${registry.registry}\n`)]));
  makeAutomaticUpdateDue(registry.after);
  try {
    const deadline = Date.now() + 420_000;
    let previous;
    for (;;) {
      const current = await daemon('status').catch(() => undefined);
      const stamp = { pid: current?.pid ?? null, version: current?.version ?? null,
        startedAt: current?.startedAt ?? null, activation: current?.generation?.waiting ?? null };
      if (JSON.stringify(stamp) !== previous) {
        previous = JSON.stringify(stamp);
        note(`automaticServiceAt${Date.now()}`, stamp);
      }
      if (current?.version === registry.after && current.managers?.some(row => row.instanceId === originalManager.instanceId && row.state === 'answering')) {
        return { code: 0, stdout: current.update?.lastResult ?? '' };
      }
      assert.ok(Date.now() < deadline, `Automatic update did not activate: ${JSON.stringify(current?.update)}`);
      await delay(800);
    }
  } finally {
    writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false }));
    if (original) writeFileSync(config, original); else unlinkSync(config);
  }
}

async function crashService(service) {
  const tree = native.processTree(service.pid, service.birth);
  try {
    const root = tree.find(row => row.pid === service.pid);
    assert.ok(root && root.token === service.birth && !root.exited());
    root.terminate();
    const deadline = Date.now() + 10_000;
    while (!root.exited() && Date.now() < deadline) await delay(50);
    assert.ok(root.exited(), 'Only the recorded background service was terminated');
  } finally { for (const row of tree) row.close(); }
}

// Read only apart from one restart of the fixture's own service. After a failed update it ends the service and the agent host
// the way a reboot does and starts the scheduled task again, then records whether the service answers, which release
// answers, what it says under Updates and whether the agent host returns.
async function restartAfterFailure(before, unit) {
  const schtasks = join(process.env.SystemRoot, 'System32', 'schtasks.exe');
  const statusNow = async () => {
    const reply = await run(['daemon', 'status', '--json']);
    try {
      const result = JSON.parse(reply.stdout).result;
      return { answers: true, version: result.version, pid: result.pid, state: result.state, update: result.update,
        managers: result.managers?.map(row => ({ space: row.space, state: row.state, pid: row.pid, instanceId: row.instanceId })) };
    } catch { return { answers: false, code: reply.code, stdout: String(reply.stdout ?? '').slice(0, 400), stderr: String(reply.stderr ?? '').slice(0, 400) }; }
  };
  const ending = [];
  for (const row of [before.manager, before.service]) {
    try {
      const tree = native.processTree(row.pid, row.birth);
      try { tree.find(entry => entry.pid === row.pid)?.terminate(); } finally { for (const entry of tree) entry.close(); }
      ending.push({ pid: row.pid, ended: true });
    } catch (error) { ending.push({ pid: row.pid, ended: false, error: String(error.message).slice(0, 120) }); }
  }
  await delay(2_000);
  const task = [];
  for (const verb of ['/End', '/Run']) {
    try { await exec(schtasks, [verb, '/TN', unit], options); task.push({ verb, ok: true }); }
    catch (error) { task.push({ verb, ok: false, error: String(error.stderr ?? error.message).slice(0, 160) }); }
  }
  const deadline = Date.now() + 150_000;
  let after = await statusNow();
  while (!(after.answers && after.state === 'ready') && Date.now() < deadline) { await delay(1_000); after = await statusNow(); }
  await delay(10_000);
  after = await statusNow();
  note('restartAfterFailure', { how: 'terminated the service and the agent host by identity, then schtasks /End and /Run on the service task', ending, task, after });
  await noteConptyHolders('restartConptyHolders');
  try { await agentStartAfterRestart(after); } catch (error) { note('agentStartAfterRestartError', scrub(error.message).slice(0, 300)); }
}

// Read only. The owner of the config folder, of each connector set folder under it (installs/<key>/sets/<version>) and of that
// set's selection file, by name relative to the config folder, so a set an earlier release made can be told from the folders
// above it. Paths are hidden; the install key is kept because it is a digest, not a path.
const setOwners = () => {
  const config = globalConfigDir();
  const ownerOf = path => { try { return existsSync(path) ? native.securityInfo(toNamespacedPath(path)).owner : null; } catch (error) { return `unreadable: ${String(error.message).slice(0, 80)}`; } };
  const rows = { config: ownerOf(config), sets: [] };
  try {
    const installs = join(config, 'installs');
    for (const key of existsSync(installs) ? readdirSync(installs) : []) {
      const sets = join(installs, key, 'sets');
      for (const version of existsSync(sets) ? readdirSync(sets) : []) {
        const set = join(sets, version);
        rows.sets.push({ set: `installs/${key}/sets/${version}`, owner: ownerOf(set), selection: ownerOf(join(set, 'selection.json')) });
      }
    }
  } catch (error) { rows.error = String(error.message).slice(0, 120); }
  return rows;
};
// Read only apart from the one agent it starts. After the restart, ask the agent host for one more fixture agent, the way the
// proof started the first, and record what comes back whole with paths and addresses hidden, with the set owners before and
// after. This is the agent start a retained connector set can refuse (connector-retention.ts, retainConnectorSeat). It runs in
// its own try, so a failure here is recorded and cannot replace the probe's own error.
async function agentStartAfterRestart(after) {
  const instance = after?.managers?.find(row => row.space === fixture.space)?.instanceId;
  const record = { instance: instance ? 'present' : 'none', ownersBefore: setOwners() };
  try {
    if (!after?.answers) record.skipped = 'the service did not answer after the restart';
    else if (!instance) record.skipped = 'no agent host for the fixture space after the restart';
    else {
      try { record.started = JSON.parse(scrub(JSON.stringify(await seat.spawn(instance)))); }
      catch (error) { record.refused = scrub(error.message).slice(0, 1500); }
    }
  } catch (error) { record.error = scrub(error.message).slice(0, 300); }
  record.ownersAfter = setOwners();
  note('agentStartAfterRestart', record);
}

async function reAdoptAfterCrash(before) {
  await crashService(before.service);
  const deadline = Date.now() + 150_000;
  for (;;) {
    const current = await daemon('status').catch(() => undefined);
    const manager = current?.managers?.find(row => row.space === fixture.space);
    if (current?.pid !== before.service.pid && manager?.state === 'answering') {
      const after = await observe();
      assert.deepEqual(after.manager, before.manager);
      assert.deepEqual(after.seat, before.seat);
      assert.deepEqual(after.lease, before.lease);
      note('afterCrash', after);
      return after;
    }
    assert.ok(Date.now() < deadline, 'The scheduled service did not recover and adopt its Manager');
    await delay(500);
  }
}

async function offlineOperation(before, task, operation) {
  const schtasks = join(process.env.SystemRoot, 'System32', 'schtasks.exe');
  await exec(schtasks, ['/Change', '/TN', task, '/DISABLE'], options);
  await crashService(before.service);
  assert.equal(birth(before.manager.pid), before.manager.birth);
  assert.equal(birth(before.seat.pid), before.seat.birth);
  const managerPin = native.pinProcess(before.manager.pid);
  const seatPin = native.pinProcess(before.seat.pid);
  const unrelated = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  try {
    const unrelatedBirth = birth(unrelated.pid);
    const result = await operation();
    assert.ok(managerPin.exited() && seatPin.exited());
    assert.equal(birth(unrelated.pid), unrelatedBirth);
    seatProcess = undefined;
    return { result, unrelatedPid: unrelated.pid, unrelatedBirth, manager: before.manager, seat: before.seat };
  } finally { managerPin.close(); seatPin.close(); unrelated.kill(); }
}

async function hostAgain() {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const status = await daemon('status').catch(() => undefined);
    if (status?.state === 'ready') break;
    assert.ok(Date.now() < deadline, 'The scheduled service did not publish its authenticated endpoint');
    await delay(500);
  }
  originalManager = await fixture.startManager();
  seatProcess = await seat.spawn(originalManager.instanceId);
  return observe();
}

try {
  if (published) await fixtureNpm(['install', '-g', `cotal-ai@${sourceVersion}`], { cwd: scratch, env: publishedEnv });
  else await fixtureNpm(['install', '-g', '--ignore-scripts', `cotal-ai@${sourceVersion}`], settings);
  const { DO_NOT_TRACK: _doNotTrack, COTAL_TELEMETRY: _telemetry, ...trackingEnv } = env;
  const optOut = await exec(node, [cli, 'telemetry', 'off', '--json'], { ...options, env: trackingEnv });
  assert.equal(JSON.parse(optOut.stdout).result.source, 'file');
  fixture = await createFixtureSpace({ root: join(scratch, 'f'), machineHome, runtime, node, env, seatBearerSeconds });
  note('configFolder', configFolderFacts());
  if (process.env.PROOF_SETTINGS_OWNER && process.env.PROOF_SETTINGS_OWNER !== 'none') await settingsOwnerRun(process.env.PROOF_SETTINGS_OWNER);
  if (releasePath) await releasePathRun(releasePath);
  seat = await installFixtureSeat({ root: join(scratch, 'f'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: verdict === 'live', seatBearerUrl: fixture.seatBearerUrl });
  const installed = await daemon('install');
  const receipt = JSON.parse(readFileSync(taskReceipt, 'utf8'));
  assert.equal(receipt.mechanism, 'scheduled-task');
  assert.equal(installed.unit, receipt.unit);
  note('nativeTask', { unit: receipt.unit, mechanism: receipt.mechanism });
  const deadline = Date.now() + 90_000;
  for (;;) {
    try { assert.equal((await daemon('status')).version, sourceVersion); break; }
    catch (error) { if (Date.now() >= deadline) throw error; await delay(500); }
  }
  originalManager = await fixture.startManager();
  seatProcess = await seat.spawn(originalManager.instanceId);
  const before = await observe();
  note('before', before);
  await noteConptyHolders('conptyHoldersAfterAgentHostStart');
  note('beforeTask', await observeTask(receipt.unit, before.service.pid));
  const beforeJob = verdict === 'live' ? await observeManagerJob(before) : undefined;
  if (beforeJob) note('beforeManagerJob', beforeJob);
  if (method === 'renewal-control') {
    await delay(250_000);
    const after = await observe();
    assert.deepEqual(after, before);
    const events = readFileSync(seat.transport, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    note('renewalControl', { before, after, events });
    const first = events.find(event => event.connected === true);
    const drop = events.find(event => event.connected === false);
    const fresh = events.filter(event => event.bearerExpires).at(1);
    assert.ok(first && drop && fresh && fresh.at <= drop.at, 'The no-update seat did not record renewal before the transport edge');
    assert.ok(events.some(event => event.connected === true && event.at > drop.at), 'The seat did not reconnect');
    process.exitCode = 0;
  } else {
  note('updaterToken', await tokenFacts());
  let updates = 0;
  const apply = () => observedUpdate(`update${++updates}`, ['update', '--self', '--plain'], fixture.participant);
  const update = verdict === 'live' ? await exchangeAcrossUpdate(before.seat.id, method === 'automatic' ? automaticUpdate : apply) : await apply();
  note('update', update);
  const after = await observe();
  note('after', after);
  note('afterTask', await observeTask(receipt.unit, after.service.pid));
  assert.deepEqual(after.manager, before.manager);
  assert.deepEqual(after.seat, before.seat);
  assert.deepEqual(after.lease, before.lease);
  if (verdict === 'defer') {
    assert.ok(update.code === 1 || update.code === 2, 'The old installation must refuse or defer');
    assert.match(`${update.stdout}\n${update.stderr}`, /cannot preserve running agents|waiting for agents to stop|legacy manager custody/i);
    assert.deepEqual(after.service, before.service);
    assert.equal(JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version, sourceVersion);
    note('result', 'custody deferral; original service, Manager, agent and lease verified live');
    try { note('automaticDeferral', await waitForAutomaticDeferral(registry.after)); }
    finally { writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false })); }
    const afterAutomatic = await observe();
    assert.deepEqual(afterAutomatic, before);
    note('afterAutomatic', afterAutomatic);
    if (published) {
      // This fixture process completes its own work after the occupied case has been established.
      // The update request does not stop or signal it.
      seat.release();
      const pin = native.pinProcess(before.seat.pid);
      try {
        assert.equal(pin.token, before.seat.birth);
        const deadline = Date.now() + 30_000;
        while (!pin.exited() && Date.now() < deadline) await delay(250);
        assert.ok(pin.exited(), 'Legacy fixture work must finish before the separate idle update');
      } finally { pin.close(); }
      seatProcess = undefined;
      const idle = await apply();
      note('idleUpdate', idle);
      if (idle.code !== 0) await restartAfterFailure(before, receipt.unit);
      assert.equal(idle.code, 0);
      const current = await daemon('status');
      assert.equal(current.version, registry.after);
      assert.notEqual(current.pid, before.service.pid);
      note('idleActivation', { version: current.version, pid: current.pid, birth: birth(current.pid) });
    }
  } else {
    assert.equal(update.code, 0);
    assert.equal(after.service.version, registry.after);
    assert.notEqual(after.service.pid, before.service.pid);
    assert.notEqual(after.service.birth, before.service.birth);
    const afterJob = await observeManagerJob(after);
    const identityOf = ({ unit, invocation, custodian }) => ({ unit, invocation, custodian });
    assert.deepEqual(identityOf(afterJob), identityOf(beforeJob));
    note('afterManagerJob', afterJob);
    const transport = existsSync(seat.transport) ? readFileSync(seat.transport, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    assert.ok(transport.every(event => event.connected !== false), 'The seat transport disconnected during the update attempt');
    const bearers = transport.filter(event => event.bearerExpires);
    assert.equal(bearers.length, 1, 'No seat bearer renewal may occur during the update measurement');
    const [{ bearerIssued, bearerExpires }] = bearers;
    assert.equal(bearerExpires - bearerIssued, seatBearerSeconds);
    assert.ok(Date.now() < (bearerIssued + seatBearerSeconds / 2) * 1000, 'Update finished outside the renewal-free window');
    note('seatBearerLifetimeSeconds', seatBearerSeconds);
    note('result', 'live activation; original Manager, agent and lease verified live');
    const recovered = await reAdoptAfterCrash(after);
    const identity = join(machineHome, 'daemon', spaceSegment(fixture.space), 'manager-task.json.pid');
    const saved = readFileSync(identity);
    const unrelated = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    try {
      const otherBirth = birth(unrelated.pid);
      assert.notEqual(otherBirth, recovered.manager.birth);
      await crashService(recovered.service);
      writeSecretFileAtomic(identity, JSON.stringify({ ...JSON.parse(saved), pid: unrelated.pid }));
      await daemon('start');
      const result = await daemon('status');
      assert.ok(!result.managers?.some(row => row.pid === unrelated.pid));
      assert.equal(birth(unrelated.pid), otherBirth);
      note('pidReuseRejected', { pid: unrelated.pid, oldBirth: recovered.manager.birth, actualBirth: otherBirth });
    } finally { writeSecretFileAtomic(identity, saved); unrelated.kill(); }
    const deadline = Date.now() + 45_000;
    for (;;) {
      const current = await observe().catch(() => undefined);
      if (current) {
        const stopped = await offlineOperation(current, receipt.unit, () => daemon('stop', '--yes'));
        assert.ok(stopped.result.agents.includes(current.seat.id.split('.').at(-1)));
        note('offlineStop', stopped);
        break;
      }
      assert.ok(Date.now() < deadline, 'Manager did not reattach after restoring the true record');
      await delay(500);
    }
    await daemon('start');
    const beforeRemove = await hostAgain();
    note('offlineRemove', await offlineOperation(beforeRemove, receipt.unit, () => daemon('uninstall', '--yes')));
    assert.ok(!existsSync(taskReceipt));
    await daemon('install');
    const beforeSignOut = await hostAgain();
    const signedOut = await offlineOperation(beforeSignOut, receipt.unit, async () => {
      const reply = await run(['logout', '--idp', fixture.idpUrl, '--local', '--stop-agents', '--json']);
      assert.equal(reply.code, 0, `${reply.stdout}\n${reply.stderr}`);
      return JSON.parse(reply.stdout).result;
    });
    assert.equal(signedOut.result.localLoginCleared, true);
    assert.equal(signedOut.result.serverRevoked, false);
    note('offlineSignOut', signedOut);
  }
  }
} catch (error) {
  if (error !== pairComplete) {
    await recordFailure(error);
    throw error;
  }
} finally {
  try {
    // Cleanup occurs only after the update has returned and all continuity observations were made.
    if (seatProcess) await seat.stop(originalManager.instanceId);
  } finally {
    try { if (existsSync(taskReceipt)) await daemon('uninstall', '--yes'); }
    finally { await fixture?.close(); await registry.close(); }
  }
}
