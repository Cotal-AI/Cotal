// Trial, not for merge: a Codex sign-in for one agent, on a Windows account that can't link the person's own. Cotal, its background service and Codex are real.
// The account of Cotal, the space's host, the model and Codex's sign-in page are stand-ins on this machine, and every key is made up.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const folder = 'C:\\trial', home = homedir(), local = process.env.LOCALAPPDATA, app = join(local, 'Cotal'), runtime = join(app, 'runtime'), node = join(app, 'node.exe'), entry = join(runtime, 'dist', 'cotal.js');
const space = 'rocket-trial', second = 'harbor-trial', host = 'http://127.0.0.1:18080', idp = `${host}/api/auth`, calls = join(folder, 'calls.txt'), begun = Date.now(), AUTH = 'auth.json';
let bad = 0, checked = 0;
const say = (...all) => console.log(`${((Date.now() - begun) / 1000).toFixed(1)}s`, ...all), mark = (ok, text, detail = '') => { checked++; if (!ok) bad++; say(ok ? 'ok  ' : 'BAD ', text, ok ? '' : detail); return ok; }, need = (ok, text, detail) => { if (!mark(ok, text, detail)) throw new Error("the trial can't go on"); };
const plain = text => String(text).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, ' ').replace(/\x1b./g, '');
const one = text => plain(text).replace(/made-up-[0-9a-f-]{20,}/g, '<a made-up key>').replaceAll(local, '%LOCALAPPDATA%').replaceAll(home, '~').replace(/\s+/g, ' ').trim(), json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const until = async (look, ms, every = 400) => { for (const end = Date.now() + ms; ;) { const got = await look(); if (got || Date.now() > end) return got; await delay(every); } };

// The model: what each request held, and with which key it came.
const requests = [], wanted = new Set();
const model = createServer((req, res) => {
  let raw = ''; req.setEncoding('utf8'); req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    if (req.method !== 'POST' || !/\/responses$/.test(req.url)) { res.writeHead(404, { 'content-type': 'application/json' }).end('{}'); return; }
    requests.push({ held: new Set([...wanted].filter(text => raw.includes(text))), key: String(req.headers.authorization ?? '').replace(/^Bearer /, '') });
    const item = { type: 'message', role: 'assistant', id: `msg_${requests.length}`, status: 'completed', content: [{ type: 'output_text', text: 'The local model answered.', annotations: [] }] }, id = `resp_${requests.length}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id, output: [item], usage: { input_tokens: 5, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 10 } } }]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
});
await new Promise(done => model.listen(0, '127.0.0.1', done));

// OpenAI's address at which Codex ends a sign-in, as a stand-in on this machine. Every Codex here is told to use it, so nothing reaches OpenAI.
const toMaker = [], maker = createServer((req, res) => { req.resume(); toMaker.push(req.url); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
await new Promise(done => maker.listen(0, '127.0.0.1', done));
const makerAddress = { CODEX_REVOKE_TOKEN_URL_OVERRIDE: `http://127.0.0.1:${maker.address().port}/oauth/revoke`, CODEX_REFRESH_TOKEN_URL_OVERRIDE: `http://127.0.0.1:${maker.address().port}/oauth/token` }, revoked = () => toMaker.filter(url => /revoke/.test(url)).length;
/** A made-up sign-in of the kind that Codex ends at OpenAI when it signs out. One with an API key it only deletes. */
const word = value => Buffer.from(JSON.stringify(value)).toString('base64url'), ofAccount = () => JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: `${word({ alg: 'none', typ: 'JWT' })}.${word({ email: 'made-up@example.invalid', 'https://api.openai.com/auth': { chatgpt_account_id: 'made-up', chatgpt_plan_type: 'plus' } })}.bWFkZS11cA`, access_token: 'made-up-token-of-access', refresh_token: 'made-up-token-of-refresh', account_id: 'made-up' }, last_refresh: new Date().toISOString() });
const asAccount = path => { if (signedIn(path)) writeFileSync(join(path, AUTH), ofAccount()); };

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|CODEX_|OPENAI_|NPM_CONFIG_|NODE_OPTIONS$|PSModulePath$)/i.test(name))), codexFolder = join(process.env.APPDATA, 'npm');
const codexProgram = join(codexFolder, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'), pathName = Object.keys(env).find(name => /^path$/i.test(name)); env[pathName] = `${codexFolder};${env[pathName]}`; env.COTAL_TELEMETRY = 'off'; env.DO_NOT_TRACK = '1'; Object.assign(env, makerAddress);
const run = async (file, args, more = {}) => { try { return { code: 0, ...(await promisify(execFile)(file, args, { env, cwd: home, timeout: 300_000, maxBuffer: 32e6, windowsHide: true, ...more })) }; } catch (error) { return { code: error.code ?? error.signal ?? 'none', stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }; } };
const words = got => one(`${got.stdout} ${got.stderr}`);
let step = 0;
/** What it prints goes to files, so that a program it leaves running holds no pipe of this one. */
async function cotal(args, { timeout = 240_000 } = {}) {
  const base = join(tmpdir(), `said-${++step}`), out = openSync(`${base}.out`, 'w'), err = openSync(`${base}.err`, 'w');
  const code = await new Promise((resolve, reject) => {
    const child = spawn(node, [entry, ...args], { cwd: home, env, stdio: ['ignore', out, err], windowsHide: true }), timer = setTimeout(() => { child.kill(); resolve(`no end after ${timeout / 1000} s`); }, timeout);
    child.once('error', reject); child.once('exit', value => { clearTimeout(timer); resolve(value); });
  });
  closeSync(out); closeSync(err);
  return { code, stdout: readFileSync(`${base}.out`, 'utf8'), stderr: readFileSync(`${base}.err`, 'utf8') };
}
const mine = async (args, options, where = space) => { const got = await cotal([...args, '--space', where, '--json'], options); return { ...got, answer: json(got.stdout) }; };
const status = async () => json((await cotal(['daemon', 'status', '--json'], { timeout: 90_000 })).stdout)?.result;
const ask = async what => (await fetch(`${host}/__trial/${what}`, { signal: AbortSignal.timeout(10_000) })).json();
async function approved(start) { const before = await ask('state'), going = start(); await until(async () => (await ask('state')).codes > before.codes, 60_000); await ask('approve'); return going; }
/** One request of the app's window. */
const bridge = (request, ms = 240_000) => new Promise((resolve, reject) => {
  const child = spawn(node, [entry, 'daemon', 'desktop'], { cwd: home, env: { ...env, COTAL_DESKTOP_MAIN_WINDOW: '1' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }), timer = setTimeout(() => { child.kill(); reject(new Error(`the app's bridge didn't answer ${request.op}`)); }, ms); let rest = '';
  child.stdin.on('error', () => {}); child.once('error', reject); child.once('close', () => { clearTimeout(timer); reject(new Error(`the app's bridge ended without a result for ${request.op}`)); });
  child.stdout.on('data', chunk => { rest += chunk; const lines = rest.split('\n'); rest = lines.pop(); for (const line of lines) { const frame = json(line); if (frame?.event === 'result') { clearTimeout(timer); child.stdin.end(); resolve(frame); } } });
  child.stdin.write(`${JSON.stringify(request)}\n`);
});
const managerRow = async where => (await status())?.managers?.find(item => item.space === where);
const answering = where => until(async () => { const row = await managerRow(where); return row?.state === 'answering' && row.instanceId ? row : undefined; }, 240_000, 2_000);
const codexRow = async () => { const got = await bridge({ op: 'agent-apps', refresh: true }); return got.result?.apps?.find(item => item.name === 'codex') ?? { missing: one(JSON.stringify(got)).slice(0, 400) }; };
/** A switch that only an administrator of the computer has. */
async function admin(what) { const file = join(folder, 'ask.txt'); writeFileSync(file, what); if (!await until(() => !existsSync(file), 30_000)) throw new Error(`nobody did ${what}`); }
const signInCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

// Where the agents of the background service have their Codex folders.
const managerFolder = where => join(app, 'daemon', `space.${Buffer.from(where).toString('hex')}`, 'manager');
const homes = (where = space) => { const at = join(managerFolder(where), '.cotal', 'codex'); return existsSync(at) ? readdirSync(at).map(name => join(at, name)) : []; };
const homeOf = (name, where = space) => homes(where).find(path => path.endsWith(`-${createHash('sha256').update(`${where}\0${name}`).digest('hex').slice(0, 12)}`));
const marks = path => { const at = path && join(path, '.cotal-own-sign-in'); return at && existsSync(at) ? readdirSync(at).filter(name => name !== 'holder.json') : []; };
const kind = path => marks(path).map(name => name.split(/[-.]/)[0]).join('+') || 'none';
const fileOf = path => path && lstatSync(join(path, AUTH), { throwIfNoEntry: false }), signedIn = path => fileOf(path)?.isFile() === true, keyIn = path => json(readFileSync(join(path, AUTH), 'utf8'))?.OPENAI_API_KEY;
const state = path => path ? `${basename(path)}: mark ${kind(path)}, ${signedIn(path) ? 'a file' : fileOf(path) ? 'a link' : 'no sign-in'}` : 'no folder';
const clean = path => !fileOf(path) && marks(path).length === 0;

const pty = () => createRequire(join(runtime, 'node_modules', '@cotal-ai', 'manager', 'package.json'))('@lydell/node-pty');
/** A person's terminal with this command in it. An access token in its environment must reach nobody. */
function terminal(args, where = space) {
  const child = pty().spawn(node, [entry, ...args, '--space', where], { name: 'xterm-256color', cols: 160, rows: 45, cwd: home, env: { ...env, COTAL_CODEX_BIN: join(folder, 'node.exe'), NODE_OPTIONS: `--require "${join(folder, 'stand-in.cjs').replaceAll('\\', '/')}"`, STAND_IN_CALLS: calls, CODEX_ACCESS_TOKEN: 'made-up-token-of-the-terminal' } });
  const it = { text: '', code: undefined, says: (pattern, ms = 120_000) => until(() => pattern.test(plain(it.text).replace(/\s+/g, ' ')) || (it.code !== undefined && 'ended'), ms).then(got => got === true), ends: ms => until(() => it.code !== undefined, ms), type: text => child.write(text), close: () => { try { child.kill(); } catch {} } };
  child.onData(data => { it.text += data; }); child.onExit(({ exitCode }) => { it.code = exitCode; });
  return it;
}
const ASKS = /STAND-IN FOR CODEX: link MADE-UP-LINK/, shown = it => one(it.text).slice(-900);
const spawnOwn = (name, ...more) => ['spawn', '--harness', 'codex', '--name', name, '--own-sign-in', ...more];
const told = new Map();
const came = (markers, key, ms = 120_000) => until(() => requests.some(({ held, key: with_ }) => markers.every(text => held.has(text)) && with_ === key), ms);
/** Everything that this agent was told before is in the same conversation, and it uses its own key. */
async function tell(name, when, where = space) {
  const text = `note-${randomUUID()}`, key = keyIn(homeOf(name, where)), all = [...told.get(name), text]; wanted.add(text);
  const sent = await cotal(['send', '--space', where, '--to', name, `Say hello ${text}`], { timeout: 90_000 }), got = await came(all, key); told.set(name, all);
  return mark(got, `${when}: ${name} answers with its own sign-in, in the same conversation`, `send ${sent.code}: ${words(sent).slice(0, 300)} | ${requests.filter(({ held }) => held.has(text)).map(({ held, key: with_ }) => `${held.size} texts, ${with_ === key ? 'own key' : 'another key'}`).join('; ') || 'nothing came'}`);
}
const list = async (where = space) => (await mine(['ps'], { timeout: 90_000 }, where)).stdout;
const lifeOf = path => marks(path).map(name => /^life-([a-z0-9]+)\.json$/.exec(name)?.[1]).find(Boolean);
/** Signs in for an agent and starts it without opening its terminal. */
async function begin(name, where = space) {
  const first = `first-${randomUUID()}`; wanted.add(first); told.set(name, [first]);
  const it = terminal([...spawnOwn(name), '--detach', '--prompt', `Say hello ${first}`], where);
  if (!mark(await it.says(ASKS), `${name}: Codex's sign-in opens in the terminal`, shown(it))) { it.close(); return false; }
  it.type('\r'); await it.ends(200_000); const path = homeOf(name, where);
  const ok = mark(it.code === 0 && signedIn(path) && kind(path) === 'life', `${name} starts with it`, `exit ${it.code}, ${state(path)}: ${shown(it)}`) && mark(await came([first], keyIn(path)), `${name}: its first message goes out with its own sign-in`, `${requests.length} requests`);
  it.close(); return ok;
}
async function sleeps(name, where = space) { const got = await mine(['sleep', name], {}, where), path = homeOf(name, where); return mark(got.code === 0 && await until(async () => /asleep/.test(await list(where)), 60_000, 2_000) && signedIn(path) && kind(path) === 'life', `${name} sleeps and keeps its sign-in`, `${got.code}: ${words(got).slice(0, 500)} | ${state(path)}`); }

const person = join(home, '.codex'), personFile = join(person, AUTH), personText = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'made-up-key-of-the-person' });
try {
  say('account', userInfo().username); let got = await run(process.env.ComSpec, ['/d', '/c', 'npm', 'install', '--global', '--prefix', codexFolder, '--no-audit', '--no-fund', '@openai/codex@0.180.0'], { timeout: 600_000 });
  say('npm install of Codex:', got.code, words(got).slice(-200), '|', words(await run(codexProgram, ['--version'])).slice(0, 80));
  let link; try { symlinkSync(folder, join(home, 'a-link')); link = 'made'; } catch (error) { link = error.code; } need(link === 'EPERM', 'this account may make no link', link);
  mkdirSync(person, { recursive: true }); writeFileSync(personFile, personText); const before = statSync(personFile).mtimeMs;
  // An organization's settings for every Codex on this computer: the local model, and a sign-in that belongs into the system's store.
  writeFileSync('C:\\ProgramData\\OpenAI\\Codex\\config.toml', `openai_base_url = "http://127.0.0.1:${model.address().port}/v1"\ncli_auth_credentials_store = "keyring"\n`);
  // What a person set for the whole account. The background service gets it too.
  got = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p=[Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', '${codexFolder};' + $p, 'User'); [Environment]::SetEnvironmentVariable('CODEX_ACCESS_TOKEN', 'made-up-token-of-the-account', 'User'); ${Object.entries(makerAddress).map(([name, value]) => `[Environment]::SetEnvironmentVariable('${name}', '${value}', 'User')`).join('; ')}`]); need(got.code === 0, 'the account has Codex on its Path and an access token in its environment', words(got));
  const setup = readdirSync(folder).find(name => /setup.*\.exe$/i.test(name)); got = await run(join(folder, setup), ['/S'], { timeout: 900_000 }); need(got.code === 0 && existsSync(entry), `the app is installed: ${json(readFileSync(join(runtime, 'package.json'), 'utf8'))?.version}`, `exit ${got.code}`);
  need(await until(async () => await ask('state').catch(() => undefined), 240_000), 'the stand-in for Cotal Cloud is up');
  got = await cotal(['daemon', 'install', '--json']); need(got.code === 0 && await until(async () => (await status())?.state === 'ready', 180_000, 2_000), 'the background service is ready', words(got).slice(0, 700));
  await cotal(['update', '--auto', 'off']);
  got = await approved(() => cotal(['daemon', 'login', '--idp', idp, '--no-browser', '--json'], { timeout: 120_000 })); need(got.code === 0, 'the computer is signed in', words(got).slice(0, 500));
  const on = await bridge({ op: 'setup', space, idp }); const row = await answering(space); need(row, 'the background service runs agents in the space', one(JSON.stringify(on)).slice(0, 600));
  got = await mine(['ps'], { timeout: 90_000 }); if (got.code !== 0) { say('info the command line has no sign-in yet:', words(got).slice(0, 300)); got = await approved(() => cotal(['login', '--idp', idp, '--no-browser', '--plain'], { timeout: 120_000 })); need(got.code === 0, 'the command line is signed in', words(got).slice(0, 500)); got = await mine(['ps'], { timeout: 90_000 }); }
  need(got.code === 0, 'the command line reads the agents of the space', words(got).slice(0, 500));

  say('== without it');
  got = await mine(['spawn', '--harness', 'codex', '--name', 'plain', '--detach']); mark(got.code !== 0 && /connect-codex\/?#own-sign-in/.test(words(got)), 'an ordinary Codex agent is refused, and the refusal names the way', `${got.code}: ${words(got).slice(0, 700)}`); say('   it says:', words(got).slice(0, 600));
  got = await cotal([...spawnOwn('writer'), '--space', space]); mark(got.code !== 0 && /needs a terminal/.test(words(got)) && !signInCalls().length, 'without a terminal nobody is asked', `${got.code}: ${words(got).slice(0, 400)}`);

  say('== a sign-in that is broken off'); let it = terminal(spawnOwn('writer'));
  if (mark(await it.says(ASKS), "Codex's sign-in opens in the terminal", shown(it))) { mark(kind(homeOf('writer')) === 'signing', 'while it is open, the folder says so', state(homeOf('writer'))); say('   the terminal says:', shown(it)); mark(/Cotal deletes it from this computer\. It stays valid at OpenAI, and Cotal can't end it there\./.test(plain(it.text).replace(/\s+/g, ' ')), 'before the sign-in the terminal says that it stays valid at OpenAI', shown(it)); it.type('\x03'); }
  mark(await it.ends(40_000) && it.code !== 0 && /wasn't finished/.test(plain(it.text).replace(/\s+/g, ' ')), 'Ctrl+C ends it, and the command says so', `exit ${it.code}: ${shown(it)}`); mark(clean(homeOf('writer')) && !/"writer"/.test(await list()), 'nothing is left of it, and no agent started', state(homeOf('writer'))); it.close();

  say('== an agent with its own sign-in'); const first = `first-${randomUUID()}`; wanted.add(first); told.set('writer', [first]);
  it = terminal([...spawnOwn('writer'), '--prompt', `Say hello ${first}`]); need(await it.says(ASKS), 'the next try asks again', shown(it));
  got = await mine(['spawn', '--harness', 'codex', '--name', 'writer', '--detach']); mark(got.answer?.result?.readiness !== 'joined' && kind(homeOf('writer')) === 'signing', 'another start with this name in between gets nothing', `${got.code}: ${words(got).slice(0, 500)} | ${state(homeOf('writer'))}`); say('   it says:', words(got).slice(0, 500));
  await until(async () => !/"writer"/.test(await list()), 60_000, 2_000); it.type('\r');
  const wrote = await until(() => signedIn(homeOf('writer')) && kind(homeOf('writer')) === 'life', 200_000); need(wrote, 'signed in, the agent starts and the sign-in is tied to its life', `${state(homeOf('writer'))} | ${shown(it)}`);
  const writer = homeOf('writer'), key = keyIn(writer); mark(await came([first], key), 'its first message goes out with its own sign-in', `${requests.length} requests, ${requests.at(-1)?.key === key ? 'own key' : 'another key'} | ${shown(it)}`);
  mark(await it.says(/The local model answered/, 60_000) && it.code === undefined, "the same terminal shows the agent's screen", shown(it)); it.close();
  const logins = signInCalls(); mark(logins.length === 2 && logins.every(({ last, file, terminal: real, given, home: at }) => last === 'login' && file && real && !given.length && at === writer), "Codex got the terminal itself, the agent's folder and no token from the environment", JSON.stringify(logins.map(({ home: at, ...rest }) => ({ ...rest, own: at === writer }))));
  mark(!requests.some(({ key: with_ }) => with_ !== key), 'no request came with another key', `${requests.filter(({ key: with_ }) => with_ !== key).length}`);
  await delay(5_000); await tell('writer', 'with its terminal closed');
  const asked = signInCalls().length; it = terminal(spawnOwn('writer')); mark(await it.ends(90_000) && it.code !== 0 && /already running/.test(plain(it.text).replace(/\s+/g, ' ')) && signInCalls().length === asked, 'for a name in use nobody is asked to sign in', `exit ${it.code}: ${shown(it)}`); it.close();

  say('== restart, sleep and wake');
  if (await sleeps('writer')) { got = await mine(['wake', 'writer']); mark(got.code === 0 && got.answer?.result?.conversation !== 'fresh', 'it wakes', `${got.code}: ${words(got).slice(0, 700)}`); await tell('writer', 'after the wake'); }
  const programs = json((await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='codex.exe'\" | ForEach-Object { $_.ProcessId })"])).stdout) ?? [];
  for (const pid of programs) try { process.kill(pid, 'SIGKILL'); } catch {} say(`info ${programs.length} program(s) of Codex ended by force`);
  let now = ''; await until(async () => { now = await list(); return /asleep|exited|stopped/.test(now); }, 60_000, 2_000); say('info the list says:', one(now).slice(0, 700)); got = await mine(['wake', 'writer']); mark(programs.length > 0 && (got.code === 0 || /already (?:running|awake)/.test(words(got))), 'it comes back after its program was ended', `${got.code}: ${words(got).slice(0, 700)}`); await tell('writer', 'after its program was ended');

  say('== a fork'); const threads = existsSync(join(writer, 'sessions')) ? readdirSync(join(writer, 'sessions'), { recursive: true }).map(name => /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl/.exec(String(name))?.[1]).filter(Boolean) : []; say('info conversations of writer:', threads.length);
  got = await mine(['spawn', '--harness', 'codex', '--name', 'copy', '--resume', threads[0] ?? randomUUID(), '--detach']); mark(threads.length > 0 && got.code !== 0 && clean(homeOf('copy')), "a fork doesn't get the sign-in", `${got.code}: ${words(got).slice(0, 900)} | ${state(homeOf('copy'))}`); say('   it says:', got.answer?.error?.code, one(got.answer?.error?.message ?? '').slice(0, 500));

  say("== the app's list and Sign out"); let codex = await codexRow(); const own = codex.ownSignIns?.find(({ agent }) => agent === 'writer');
  mark(codex.ownSignIns?.length === 1 && own?.space === space && own.lifecycleUid === lifeOf(writer), 'Agent apps lists it', one(JSON.stringify(codex)).slice(0, 700)); let from = Date.now(); asAccount(writer); got = await bridge({ op: 'agent-app-sign-out', name: 'codex', own: own?.id ?? basename(writer) });
  mark(got.ok === true && clean(writer) && !/"writer"/.test(await list()), `Sign out ends the agent and removes it (${((Date.now() - from) / 1000).toFixed(1)} s)`, `${one(JSON.stringify(got)).slice(0, 500)} | ${state(writer)}`); codex = await codexRow(); mark(codex.name === 'codex' && !codex.ownSignIns, 'and it is gone from the list', one(JSON.stringify(codex)).slice(0, 400));

  say('== asleep, signed out, and links allowed afterwards');
  if (await begin('sleeper')) { const path = homeOf('sleeper'); await tell('sleeper', 'awake'); await sleeps('sleeper'); asAccount(path); got = await bridge({ op: 'agent-app-sign-out', name: 'codex', own: basename(path) }); mark(got.ok === true && clean(path), 'Sign out takes it from a sleeping agent', `${one(JSON.stringify(got)).slice(0, 500)} | ${state(path)}`);
    await admin('links-on'); got = await mine(['wake', 'sleeper']); mark(got.code !== 0 && /own Codex sign-in is gone/.test(words(got)) && clean(path), "it isn't woken with the person's own sign-in", `${got.code}: ${words(got).slice(0, 700)} | ${state(path)}`); say('   it says:', words(got).slice(0, 500));
    const count = signInCalls().length; it = terminal(spawnOwn('other')); mark(await it.ends(90_000) && it.code !== 0 && /don't need one of their own/.test(plain(it.text).replace(/\s+/g, ' ')) && signInCalls().length === count, "where links are allowed, nobody is asked to sign in for one agent", `exit ${it.code}: ${shown(it)}`); it.close(); await admin('links-off'); await cotal(['stop', 'sleeper', '--space', space]); }

  say('== a new agent with the old name');
  if (await begin('writer')) { mark(keyIn(writer) !== key, 'it has a sign-in of its own, not the old one'); await sleeps('writer'); const file = join(writer, '.cotal-own-sign-in', marks(writer)[0]), text = readFileSync(file); writeFileSync(file, '{');
    codex = await codexRow(); mark(codex.unreadSignIns?.some(path => path.toLowerCase() === writer.toLowerCase()) && !codex.ownSignIns, "a mark that can't be read is listed with its folder", one(JSON.stringify(codex)).slice(0, 600));
    got = await mine(['wake', 'writer']); mark((got.code !== 0 || got.answer?.result?.readiness !== 'joined') && signedIn(writer) && readFileSync(file, 'utf8') === '{', 'with it nothing starts and nothing is deleted', `${got.code}: ${words(got).slice(0, 500)} | ${state(writer)}`); say('   it says:', words(got).slice(0, 500));
    writeFileSync(file, text); got = await until(async () => { const woke = await mine(['wake', 'writer']); return woke.code === 0 ? woke : undefined; }, 60_000, 5_000); if (mark(got, 'readable again, it wakes', one(await list()).slice(0, 500))) await tell('writer', 'after that');
    asAccount(writer); from = Date.now(); got = await cotal(['stop', 'writer', '--space', space]); const quick = ((Date.now() - from) / 1000).toFixed(1); mark(got.code === 0 && await until(() => clean(writer), 40_000), `ended for good, its sign-in goes (the command took ${quick} s)`, `${got.code}: ${words(got).slice(0, 400)} | ${state(writer)}`); }

  say('== the space is removed from this computer'); await bridge({ op: 'setup', space: second, idp });
  if (mark(await answering(second), 'the second space runs agents here') && await begin('guest', second)) { const path = homeOf('guest', second), review = await bridge({ op: 'service-disconnect-review', space: second }); const reviewed = { agents: review.result?.agents?.map(({ id }) => id) ?? null, ...(review.result?.custody ? { custody: review.result.custody } : {}) };
    asAccount(path); got = await bridge({ op: 'service-disconnect', space: second, reviewed }); mark(got.ok === true && await until(() => clean(path), 120_000, 2_000), 'its sign-in goes with the space', `${one(JSON.stringify(got)).slice(0, 500)} | ${state(path)}`); }

  say('== nobody was signed out at OpenAI'); mark(revoked() === 0 && !signInCalls().some(({ last }) => last === 'logout'), "nothing went to OpenAI's address for ending a sign-in, when an agent ended, was signed out or lost its space", `${revoked()} requests`); say('info other requests to the maker:', toMaker.length - revoked());
  // The control: the address answers, and Codex does use it for such a sign-in.
  const apart = join(tmpdir(), 'codex-apart'); mkdirSync(apart); writeFileSync(join(apart, AUTH), ofAccount()); got = await run(codexProgram, ['-c', 'cli_auth_credentials_store="file"', 'logout'], { env: { ...env, CODEX_HOME: apart }, timeout: 60_000 }); mark(got.code === 0 && revoked() === 1 && !existsSync(join(apart, AUTH)), "a sign-out by Codex itself, in a folder of this trial, does go there", `${got.code}, ${revoked()} requests: ${words(got).slice(0, 300)}`);

  say('== what is left'); mark(readFileSync(personFile, 'utf8') === personText && statSync(personFile).mtimeMs === before && readdirSync(person).filter(name => /auth/.test(name)).length === 1, "the person's own sign-in is what it was");
  let looked = 0, gone = 0; const found = []; const walk = at => { let items = []; try { items = readdirSync(at, { withFileTypes: true }); } catch { gone++; } for (const item of items) { const path = join(at, item.name); if (item.isDirectory()) { if (!/^(?:mr|runtime|node_modules|daemon-runtimes)$/.test(item.name)) walk(path); } else if (item.isFile()) { let text = ''; try { text = statSync(path).size < 20e6 ? readFileSync(path, 'latin1') : ''; } catch { continue; } looked++; if (/MADE-UP-LINK|made-up-(?:[0-9a-f]{8}-|key-of|token-of)/.test(text)) found.push(path); } } };
  for (const at of [join(app, 'daemon'), join(process.env.APPDATA, 'Cotal')]) if (existsSync(at)) walk(at); mark(looked > 20 && !found.length, `no key, token or link in any of Cotal's files (${looked} read, ${gone} folders gone meanwhile)`, found.map(path => one(path)).join(', ').slice(0, 900));
} catch (error) { bad++; say('BAD ', one(error.stack).slice(0, 700)); say('info the service says:', one(JSON.stringify(await status().catch(() => 'nothing'))).slice(0, 1_500)); }
finally { for (const server of [model, maker]) { server.close(); server.closeAllConnections(); } }
if (bad) for (const at of [join(app, 'daemon')]) if (existsSync(at)) for (const name of readdirSync(at, { recursive: true }).map(String)) if (/\.log$/.test(name) && !/^mr\\|runtime/.test(name)) for (const line of readFileSync(join(at, name), 'utf8').split('\n').filter(text => text.trim() && !/console|#t=|https?:/i.test(text)).slice(-25)) console.log('   log', name, one(line).slice(0, 400));
await cotal(['daemon', 'stop', '--yes'], { timeout: 120_000 }).catch(() => {});
say('RESULT', `${checked} checks, ${bad} bad`); process.exit(bad ? 1 : 0);
