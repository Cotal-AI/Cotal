/**
 * MCP servers from Cloud, on a computer registered for one owner (SPEC 13.22, Consent): a real space, the
 * stock daemon and its Manager, `cotal host mcp`, and what each started agent finds in its own process.
 * Linux only, because the agent's environment is read from /proc.
 *
 * Run: pnpm smoke:mcp-from-cloud-default
 */
import '../../packages/smoke-kit/src/telemetry-env.mjs';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSuite } from '@cotal-ai/smoke-kit';
import { createFixtureSpace } from './_fixture-space.mjs';
import { installFixtureSeat } from './_fixture-seat.mjs';

const { check, finish } = createSuite();
if (process.platform !== 'linux') { console.log('SKIP: the agent\'s environment is read from /proc'); process.exit(0); }
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-default-')));
const user = join(root, 'user'), userHome = join(user, '.cotal'), home = join(root, 'home');
for (const key of Object.keys(process.env)) if (key.startsWith('COTAL_')) delete process.env[key];
Object.assign(process.env, { HOME: user, COTAL_HOME: home, XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: join(root, 'run') });
for (const dir of [user, userHome, home, join(root, 'config'), join(root, 'run')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const runtime = resolve('bin'), env = { ...process.env, COTAL_SKIP_CONNECTOR_SEED: '1', NO_COLOR: '1' };
const { FROM_CLOUD_NOTICE } = await import('../../packages/workspace/dist/index.js');
const { reportUpdateNotices } = await import('../../implementations/cli/dist/commands/update-notices.js');
const { mcpOffNow } = await import('../../extensions/connector-core/dist/mcp-consent.js');
const { deleteIdpSession, listIdpAccounts, loadIdpSession, saveIdpSession } = await import('../../implementations/auth/dist/index.js');
const cotal = (args, more = {}) => new Promise((done) => execFile(process.execPath, [join(runtime, 'dist/cotal.js'), ...args], { env: { ...env, ...more }, cwd: root, timeout: 120_000 }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr })));
const OTHER = 'https://other.example.test/api/auth';
const other = (dir) => saveIdpSession(dir, OTHER, { token: 'not-a-token', expiresAt: 4_000_000_000, sub: 'another-person' });
const file = (dir) => join(dir, 'daemon', 'mcp-from-cloud.json');

/** How many lines an update from `previous` to `current` that ended with `code` says about it. */
const lines = (previous, current, code = 0) => { let said = 0; reportUpdateNotices({ env: previous === undefined ? {} : { COTAL_UPDATE_PREVIOUS_VERSION: previous }, out: (line) => { if (line === FROM_CLOUD_NOTICE) said++; } }, current, code); return said; };
check('an update that crosses the last release without the default says it once', lines('0.242.0', '0.245.0') === 1 && lines('0.244.0', '0.245.0') === 1);
check('one from a version nobody knows or can read says it too', lines(undefined, '0.245.0') === 1 && lines('unknown', '0.245.0') === 1);
check('a later update and a failed one say nothing', lines('0.245.0', '0.246.0') + lines('0.244.0', '0.245.0', 1) === 0);

const fixture = await createFixtureSpace({ root, machineHome: home, runtime, node: process.execPath, env });
let daemon, seat, manager, log = '', n = 0;
/** Start one agent through the Manager and read the answer it was started with. `later` gets the agent's own later look. */
async function started(later) {
  rmSync(seat.ready, { force: true });
  const name = `mcp_${++n}`;
  const run = await cotal(['spawn', '--on', manager.instanceId, '--space', fixture.space, '--harness', 'fixture-seat', '--name', name, '--no-events', '--detach', '--json']);
  for (const end = Date.now() + 30_000; !existsSync(seat.ready) && Date.now() < end;) await delay(100);
  if (run.code !== 0 || !existsSync(seat.ready)) throw new Error(`${name} did not start: ${run.stdout}${run.stderr}\n${log.slice(-4000)}`);
  const { pid } = JSON.parse(readFileSync(seat.ready, 'utf8'));
  const lines = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'), found = lines.filter((line) => line.startsWith('COTAL_MCP_FROM_CLOUD='));
  await later?.(() => mcpOffNow(lines.find((line) => line.startsWith('COTAL_MCP_LOOK_AGAIN='))?.slice('COTAL_MCP_LOOK_AGAIN='.length)));
  await cotal(['stop', name, '--on', manager.instanceId, '--space', fixture.space, '--json']);
  return found.join(' ').replace('COTAL_MCP_FROM_CLOUD=', '');
}
const host = async (...args) => { const run = await cotal(['host', 'mcp', ...args]); return { ...run, json: JSON.parse((await cotal(['host', 'mcp', '--json'])).stdout).result }; };
try {
  seat = await installFixtureSeat({ root, runtime, node: process.execPath, env, cwd: fixture.participant, space: fixture.space });
  daemon = spawn(process.execPath, [join(runtime, 'dist/cotal.js'), 'daemon', 'serve'], { env, cwd: fixture.participant, stdio: ['ignore', 'pipe', 'pipe'] });
  daemon.stderr.on('data', (bytes) => { log += bytes; });
  for (const end = Date.now() + 60_000; !manager;) try { manager = await fixture.startManager(); } catch (error) { if (Date.now() >= end) throw new Error(`${error.message}\n${log}`); await delay(500); }

  let said = await host();
  check('nobody chose anything: `cotal host mcp` says it is on for your own agents', said.json.setting === 'none' && said.json.allow === true && /for your own agents/.test(said.stdout), said);
  check('and the owner\'s own agent starts with it on', await started() === '1');
  said = await host('deny');
  check('after `deny` an agent starts with it off (control: the one before was on)', said.json.setting === 'deny' && await started() === '0', said);
  check('and the command names `reset` before `allow` as the way back', /`cotal host mcp reset`.*`allow`/s.test(said.stdout), said);
  said = await host('reset');
  check('after `reset` the owner\'s own agent starts with it on again, with no choice saved', said.json.setting === 'none' && said.json.allow === true && await started() === '1', said);
  said = await host('allow');
  check('after `allow` it is on again', said.json.setting === 'allow' && await started() === '1', said);

  other(home); said = await host();
  check('another account signed in: `cotal host mcp` says so', said.json.severalAccounts === true && said.json.allow === false && /^\W*Off\. More than one account is signed in/m.test(said.stdout), said);
  check('and an agent starts with it off, although `allow` is saved', await started() === '0');
  said = await host('deny');
  check('with a saved `deny` the command names both reasons', /`cotal host mcp reset`/.test(said.stdout) && /More than one account is signed in/.test(said.stdout), said);
  rmSync(file(home));
  check('without a saved choice it is off as well', await started() === '0');
  deleteIdpSession(home, OTHER);
  check('after that sign-out it is on again', await started() === '1');

  const seen = [];
  const on = await started(async (off) => {
    const [{ idp }] = listIdpAccounts(home), session = loadIdpSession(home, idp);
    seen.push(off()); other(home); seen.push(off()); deleteIdpSession(home, OTHER); seen.push(off());
    saveIdpSession(home, idp, { ...session, sub: 'another-person' }); seen.push(off()); saveIdpSession(home, idp, session); seen.push(off());
    await host('deny'); seen.push(off()); await host('reset'); seen.push(off());
    writeFileSync(join(userHome, 'idp-sessions.json'), '{', { mode: 0o600 }); seen.push(off()); rmSync(join(userHome, 'idp-sessions.json')); seen.push(off());
  });
  check('an agent that was started with it on finds a second account, a replaced sign-in, a `deny` and a damaged sign-in file while it runs, and each of them gone again', on === '1' && seen.join() === 'false,true,false,true,false,true,false,true,false', { on, seen });

  other(userHome);
  check('another account in the user\'s own home, which this Manager does not use, turns it off', await started() === '0');
  deleteIdpSession(userHome, OTHER);
  const inUserHome = await cotal(['host', 'mcp', 'deny'], { COTAL_HOME: '' });
  check('a plain `cotal host mcp deny` writes to the user\'s own home', inUserHome.code === 0 && existsSync(file(userHome)) && !existsSync(file(home)), inUserHome);
  check('and reaches this Manager', await started() === '0');
  said = await host();
  check('under this Manager\'s home the command names that file and only the way back that works there', said.json.allow === false && said.stdout.includes(file(userHome)) && /`cotal host mcp reset` without COTAL_HOME to take it back/.test(said.stdout) && !/every agent/.test(said.stdout), said);
  said = await host('deny');
  check('with a `deny` in both homes `--json` names both files too', said.json.blockedBy.map((choice) => choice.path).join() === [file(home), file(userHome)].join() && said.json.blockedBy.every((choice) => choice.unreadable === false) && /Your saved choice/.test(said.stdout) && said.stdout.includes(file(userHome)), said);
  said = await host('allow');
  check('and `allow` there does not claim to help', said.json.allow === false && said.stdout.includes(file(userHome)) && !/until you restart them/.test(said.stdout), said);
  rmSync(file(home));
  rmSync(file(userHome));
  check('control: without that file it is on', await started() === '1');

  saveIdpSession(userHome, listIdpAccounts(home)[0].idp, { token: 'secret-nameless', expiresAt: 1 }); said = await host('deny');
  check('beside a saved `deny` the command also says that a sign-in without an account keeps it off', said.json.allow === false && said.json.unreadableSignIns.length === 0 && [/Your saved choice/, /can't tell who else is signed in/].every((reason) => reason.test(said.stdout)), said);
  said = await host('reset');
  check('and after `reset` that is the one reason left', said.json.allow === false && /^\W*Off\. Cotal can't tell who else/m.test(said.stdout) && await started() === '0', said);
  said = await host('allow');
  check('and `allow` turns it on', said.json.allow === true && !/can't tell/.test(said.stdout) && await started() === '1', said);
  rmSync(file(home)); rmSync(join(userHome, 'idp-sessions.json'));

  mkdirSync(join(home, 'daemon'), { recursive: true }); writeFileSync(file(home), '{', { mode: 0o600 }); said = await host();
  check('a saved choice that cannot be read counts as off, and the command says so', said.json.setting === 'unreadable' && said.json.allow === false && /can't be read/.test(said.stdout) && await started() === '0', said);
  rmSync(file(home));

  const signIns = join(userHome, 'idp-sessions.json'); writeFileSync(signIns, '{', { mode: 0o600 }); said = await host('allow');
  check('saved sign-ins that cannot be read keep it off after `allow` too, and the command names the file', said.json.setting === 'allow' && said.json.allow === false && said.stdout.includes(signIns), said);
  check('and an agent starts with it off', await started() === '0');
  other(home); said = await host('deny');
  check('beside a saved `deny` and a second account the command names that file too', said.json.unreadableSignIns.join() === signIns && [/Your saved choice/, /More than one account/].every((reason) => reason.test(said.stdout)) && said.stdout.includes(signIns), said);
  deleteIdpSession(home, OTHER); await host('allow');
  const ownSignIns = join(home, 'idp-sessions.json'), bytes = readFileSync(ownSignIns); writeFileSync(ownSignIns, '{', { mode: 0o600 }); said = await host(); writeFileSync(ownSignIns, bytes, { mode: 0o600 });
  check('and it names both files when two cannot be read', [signIns, ownSignIns].every((name) => said.json.unreadableSignIns.includes(name) && said.stdout.includes(name)), said);
  rmSync(signIns);
  check('control: with that file gone it starts with it on', await started() === '1');
  rmSync(file(home));

  const [{ idp }] = listIdpAccounts(home), session = loadIdpSession(home, idp);
  saveIdpSession(home, idp, { ...session, sub: 'another-person' });
  check('a second person whose sign-in replaced the owner\'s at the same server turns it off', await started() === '0');
  await host('allow');
  check('also when `allow` is saved, so the Manager knows it is another person', await started() === '0');
  rmSync(file(home));
  saveIdpSession(home, idp, session);
  check('control: with the owner\'s sign-in back it is on', await started() === '1');
} finally {
  if (daemon?.exitCode === null) { const ended = new Promise((done) => daemon.once('exit', done)); daemon.kill('SIGTERM'); await ended; }
  await fixture.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
