// Trial, not for merge: does an agent start in a space made with `cotal space create`, with the released app, and what does its Manager know?
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { modelServer } from './model.mjs';


const { VERSION, CLAUDE, RUNNER_TEMP: temp, LOCALAPPDATA: local, APPDATA: roaming } = process.env, home = homedir();
const app = join(local, 'Cotal'), runtime = join(app, 'runtime'), command = join(app, 'bin', 'cotal.cmd'), node = join(app, 'node.exe'), entry = join(runtime, 'dist', 'cotal.js');
let space = 'made', folder = join(home, space), step = 0, model; const plain = join(home, 'plain'), execute = promisify(execFile);
const begun = Date.now(), say = (...all) => console.log(`${((Date.now() - begun) / 1000).toFixed(1)}s`, ...all), took = from => `${((Date.now() - from) / 1000).toFixed(1)} s`;
const one = text => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim(), json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|ANTHROPIC_|OPENAI_|CLAUDE|VERSION$|XDG_|PSModulePath$)/i.test(name)));
const pathName = Object.keys(env).find(name => /^path$/i.test(name)); env[pathName] = `${join(home, '.local', 'bin')};${env[pathName]}`;
let bad = 0, checked = 0;
const ok = (good, text, detail = '') => { checked++; if (!good) bad++; say(good ? 'ok  ' : 'BAD ', text, detail); return good; };
const need = (good, text) => { if (!good) throw new Error(text); };
async function until(observe, ms, every = 300) { const end = Date.now() + ms; do { const got = await observe(); if (got) return got; await delay(every); } while (Date.now() < end); return undefined; }

/** The app's own command, as a person types it. What it prints goes to files, so that a program it leaves running holds no pipe of this one. */
async function cotal(args, { cwd = folder, ms = 240_000 } = {}) {
  const base = join(temp, `said-${++step}`), out = openSync(`${base}.out`, 'w'), err = openSync(`${base}.err`, 'w'), from = Date.now();
  const words = [command, ...args].map(word => `"${word}"`).join(' ');
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.env.ComSpec, ['/d', '/s', '/c', `"${words}"`], { cwd, env, stdio: ['ignore', out, err], windowsHide: true, windowsVerbatimArguments: true });
    const timer = setTimeout(() => { child.kill(); resolve(`no end after ${ms / 1000} s`); }, ms);
    child.once('error', reject); child.once('exit', value => { clearTimeout(timer); resolve(value); });
  });
  closeSync(out); closeSync(err);
  return { code, out: readFileSync(`${base}.out`, 'utf8'), err: readFileSync(`${base}.err`, 'utf8'), took: took(from) };
}
const words = got => one(`${got.out} ${got.err}`);

/** A person writes to the agent and reads its answer, in a chat that ends again. */
async function asks(name, mark) {
  markers.dm = `Message ${mark}`; markers.reply = `Answer ${mark}`; model.seen.length = 0;
  const child = spawn(node, [entry, 'chat', '--stdio', '--space', space, '--name', 'person'], { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }), frames = [], from = Date.now(); let told = '', ended = false, next = 0;
  child.stdin.on('error', () => {}); child.stderr.on('data', chunk => { told = (told + chunk).slice(-600); }); child.once('close', () => { ended = true; });
  createInterface({ input: child.stdout }).on('line', text => { const frame = json(text); if (frame) frames.push(frame); });
  const request = async body => { const id = `r${++next}`; child.stdin.write(`${JSON.stringify({ schemaVersion: 1, id, ...body })}\n`); return until(() => ended ? { outcome: 'ended', error: told } : frames.find(frame => frame.type === 'result' && frame.id === id), 40_000); };
  const answers = () => frames.filter(({ type, message }) => type === 'message' && message?.text === markers.reply);
  const known = await request({ type: 'connection' }), person = known?.result?.identity?.principal ?? known?.result?.principal ?? known?.result?.id;
  if (!person) ok(false, `${name}: the person is not connected`, one(JSON.stringify(known)).slice(0, 500));
  else {
    model.sender(person);
    const sent = await request({ type: 'dm', to: name, text: markers.dm });
    if (sent?.outcome !== 'stored') ok(false, `${name}: the message was not sent`, one(JSON.stringify(sent)).slice(0, 500));
    else { await until(() => answers().length, 90_000); await delay(2_000); ok(answers().length === 1, `${name} answers ${mark}`, `${answers().length} answer(s), ${model.seen.filter(({ dm }) => dm).length} turn(s) with the message, ${took(from)}`); }
  }
  child.stdin.end(); await until(() => ended, 15_000); if (!ended) child.kill();
}
const markers = { persona: 'no prompt', dm: '', reply: '' };
/** The Manager's own log, without the address of its console. */
function log(when) {
  const at = join(app, 'services'), files = existsSync(at) ? readdirSync(at, { recursive: true }).map(String).filter(name => /\.log$/.test(name)) : [];
  for (const file of files) { const text = readFileSync(join(at, file), 'utf8'); if (!/manager/i.test(text)) continue; for (const row of text.split(/\r?\n/).filter(row => row && !/console|#t=|https?:/i.test(row)).slice(-25)) say(`   log ${when}:`, one(row).slice(0, 300)); }
  if (!files.length) say(`   log ${when}: none under services`);
}
async function look(when) {
  let got = await cotal(['status', '--space', space, '--plain'], { ms: 60_000 }); say(`info ${when}: cotal status: ${got.code}`, words(got).slice(0, 900));
  got = await cotal(['ps', '--space', space, '--json'], { ms: 60_000 }); say(`info ${when}: cotal ps: ${got.code}`, words(got).slice(0, 1800));
}
async function starts(name) {
  const got = await cotal(['spawn', '--space', space, '--harness', 'claude', '--name', name, '--detach', '--json']), joined = json(got.out)?.result?.readiness === 'joined';
  say(joined ? 'SHOWN  ' : 'REFUSED', `${space}: ${name}`, got.took, joined ? '' : `exit ${got.code}: ${words(got).slice(0, 1100)}`); return joined;
}
const manifest = [['%APPDATA%\\Cotal', join(roaming, 'Cotal')], ['~\\.config\\cotal', join(home, '.config', 'cotal')]];
const folders = when => { for (const [name, path] of manifest) say(`info ${when}: ${name}:`, existsSync(path) ? readdirSync(path).sort().join(', ') : 'not there'); };
/** One space: up, its Manager's own words, one agent, its answer, down. */
async function round(when) {
  let got = await cotal(['up']); ok(got.code === 0, `${when}: cotal up`, `exit ${got.code} after ${got.took}${got.code ? `: ${words(got).slice(0, 900)}` : ''}`); if (got.code) return undefined;
  const joined = await starts('helper'); await look(when); log(when); folders(when);
  if (joined) await asks('helper', when);
  got = await cotal(['down', '--yes']); if (got.code) got = await cotal(['down', '--with-agents', '--yes']); ok(got.code === 0, `${when}: cotal down`, `exit ${got.code}${got.code ? `: ${words(got).slice(0, 600)}` : ''}`);
  return joined;
}

try {
  need(process.env.RUNNER_ENVIRONMENT === 'github-hosted' && !existsSync(app), 'Use a fresh hosted machine.');
  const setup = spawn(join(temp, 'setup.exe'), ['/S'], { env, stdio: 'ignore' }), code = await new Promise((done, fail) => { setup.once('error', fail); setup.once('exit', done); });
  const now = json(readFileSync(join(runtime, 'package.json'), 'utf8'))?.version; need(ok(code === 0 && now === VERSION, `setup of ${VERSION}`, `exit ${code}; installed is ${now}`), 'The app is not installed.');
  let got = await execute(join(home, '.local', 'bin', 'claude.exe'), ['--version'], { env, timeout: 60_000, windowsHide: true }).catch(error => error); say('info Claude Code', one(got.stdout ?? got.message)); need(got.stdout, 'Claude Code is not installed.');
  model = await modelServer('anthropic', markers, { app: 'claude', model: 'claude-sonnet-5-5' });
  const prepared = join(home, 'prepared'); for (const path of [prepared, folder, plain]) mkdirSync(path);
  got = await cotal(['setup', '--destination', 'local', '--harness', 'claude', '--project', prepared, '--space', 'prepared', '--no-input'], { cwd: prepared }); say('info cotal setup for Claude Code:', got.code, words(got).slice(0, 300));
  const own = join(home, '.claude.json'), had = existsSync(own) ? json(readFileSync(own, 'utf8')) : {}, trust = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  writeFileSync(own, JSON.stringify({ ...had, hasCompletedOnboarding: true, lastOnboardingVersion: CLAUDE, theme: 'dark', projects: { ...had.projects, ...Object.fromEntries([folder, plain].flatMap(path => [[path, trust], [path.replaceAll('\\', '/'), trust]])) } }));
  const settings = join(home, '.claude', 'settings.json'), kept = existsSync(settings) ? json(readFileSync(settings, 'utf8')) : {}; mkdirSync(dirname(settings), { recursive: true });
  const tools = ['mcp__cotal__', 'mcp__plugin_cotal_cotal__'].flatMap(name => ['cotal_dm', 'cotal_connect', 'cotal_inbox'].map(tool => name + tool));
  writeFileSync(settings, JSON.stringify({ ...kept, env: { ...kept.env, ANTHROPIC_BASE_URL: model.address, ANTHROPIC_AUTH_TOKEN: 'local-trial-only' }, permissions: { ...kept.permissions, allow: [...kept.permissions?.allow ?? [], ...tools] } }));
  say("STAND-IN: a model on this computer, a dummy sign-in, Claude Code's first questions answered, the agent's answering tool allowed");

  got = await cotal(['space', 'create', space, '--root', folder], { cwd: home }); need(ok(got.code === 0, 'cotal space create', `exit ${got.code}: ${words(got).slice(0, 300)}`), 'The space was not made.');
  const first = await round('created space'); say('ANSWER 1: an agent starts in a created space:', first === undefined ? 'not reached' : first ? 'yes' : 'no');
  // The same space again, with the settings folder named by a variable that its Manager does get.
  env.XDG_CONFIG_HOME = roaming; const second = await round('created space, settings folder named'); delete env.XDG_CONFIG_HOME;
  say('ANSWER 2: the same with the settings folder named for the Manager:', second === undefined ? 'not reached' : second ? 'yes' : 'no');
  space = 'plain'; folder = plain; const third = await round('plain folder'); say('ANSWER 3: an agent starts in a plain folder on the same computer:', third === undefined ? 'not reached' : third ? 'yes' : 'no');
} catch (error) { ok(false, 'the trial ended early:', error.message); }
finally { model?.close(); }
say('RESULT', VERSION, `${checked} checks, ${bad} bad`); process.exit(bad ? 1 : 0);
