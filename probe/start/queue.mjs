// Trial, not for merge: work that waits while a Claude Code agent starts, wakes or can't be woken. Which turn shows it, how many turns start, and what the queue counts.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { modelServer } from './model.mjs';

const { OLD, MESH, PART = 'start', RUNNER_TEMP: temp } = process.env, home = homedir(), signed = MESH === 'signed-in', space = signed ? 'rocket-trial' : 'queue-trial', port = 18080, hostAddress = `http://127.0.0.1:${port}`;
const QUIET = 90_000, execute = promisify(execFile), begun = Date.now(), clock = at => `${((at - begun) / 1000).toFixed(1)}s`, say = (...all) => console.log(clock(Date.now()), ...all);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|ANTHROPIC_|OPENAI_|CLAUDE_|NPM_CONFIG_)/i.test(name)));
const one = text => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim(), json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const need = (ok, text) => { if (!ok) throw new Error(text); };
const run = async (file, args, more = {}) => { try { return { code: 0, ...(await execute(file, args, { env, cwd: home, timeout: 300_000, maxBuffer: 16e6, ...more })) }; } catch (error) { return { code: error.code ?? 'none', stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }; } };
async function until(observe, ms) { const end = Date.now() + ms; do { const got = await observe(); if (got) return got; await delay(50); } while (Date.now() < end); return undefined; }
const ask = async name => (await fetch(new URL(`/__trial/${name}`, hostAddress), { signal: AbortSignal.timeout(5_000) })).json();
async function approved(start) { const before = await ask('state'), going = start(); need(await until(async () => (await ask('state').catch(() => before)).codes === before.codes + 1, 60_000), 'No code to approve.'); await ask('approve'); return going; }
const rows = []; let model, host, client = env, folder, target = [], bad = 0;

/** The person: one chat client that stays open, so nothing has to start when a message is due. */
function person() {
  const child = spawn('cotal', ['chat', '--stdio', '--space', space, '--name', 'requester'], { cwd: folder, env: client, stdio: ['pipe', 'pipe', 'pipe'] }), frames = []; let told = '', ended = false, next = 0;
  child.stdin.on('error', () => {}); child.stderr.on('data', chunk => { told = (told + chunk).slice(-600); }); child.once('close', () => { ended = true; });
  createInterface({ input: child.stdout }).on('line', line => { const frame = json(line); if (frame) frames.push({ at: Date.now(), ...frame }); });
  const request = async body => { const id = `r${++next}`; child.stdin.write(`${JSON.stringify({ schemaVersion: 1, id, ...body })}\n`); return until(() => ended ? { outcome: 'ended', error: told } : frames.find(frame => frame.type === 'result' && frame.id === id), 40_000); };
  return { request, frames, close: () => child.stdin.end() };
}
let me;
const texts = () => me.frames.filter(({ type, message }) => type === 'message' && typeof message?.text === 'string');
const present = name => me.frames.find(({ type, row }) => type === 'presence' && row?.name === name);
const shown = name => me.frames.filter(({ type, row }) => type === 'presence' && row?.name === name).at(-1)?.row;

const startSeat = (name, role, more = []) => run('cotal', ['spawn', '--space', space, ...target, '--harness', 'claude', '--name', name, '--role', role, ...more, '--detach', '--json'], { cwd: folder, env: client, timeout: 150_000 }).then(got => { const said = json(got.stdout); return said?.result?.readiness === 'joined' ? undefined : one(said?.error?.message ?? got.stderr + got.stdout).slice(0, 500); });
const tmux = (...args) => { try { return execFileSync('tmux', args, { env: client, encoding: 'utf8' }); } catch (error) { return `tmux: ${one(error.stderr ?? error.message)}`; } };
/** The same start in the person's own terminal, without a Manager. The person answers Claude Code's channel question with Enter. */
async function startTerminal(name, role, more = []) {
  tmux('new-session', '-d', '-s', name, '-x', '180', '-y', '50', '-c', folder, `${more.length ? `PATH="${more[0]}:$PATH" ` : ''}cotal spawn --space ${space} --harness claude --name ${name} --role ${role}; echo "It ended with $?"; sleep 300`);
  let pressed = 0;
  await until(async () => { const screen = tmux('capture-pane', '-p', '-t', name); if (/development channels|I am using this for local/i.test(screen) && pressed < 3) { pressed++; tmux('send-keys', '-t', name, 'Enter'); await delay(700); } return present(name) || /It ended with/.test(screen); }, 120_000);
  return present(name) ? undefined : `the terminal shows: ${one(tmux('capture-pane', '-p', '-S', '-200', '-t', name)).slice(-1500)}`;
}
/** The turns that began since `from`, in the order the model got them, and what each one showed first. */
function turnsSince(from, mark) {
  const all = model.seen.filter(({ at }) => at >= from), starts = all.map((entry, at) => entry.begins ? at : -1).filter(at => at >= 0), first = all.findIndex(({ marks }) => marks.includes(mark));
  return starts.map((at, n) => { const { last } = all[at], end = starts[n + 1] ?? all.length; return `${clock(all[at].at)} ${[/PROMPT-/.test(last) && 'the prompt', /📨|Cotal (?:messages are|work is) waiting/.test(last) && 'a wake notice', first >= at && first < end && 'SHOWS THE REQUEST'].filter(Boolean).join(' + ') || `something else: ${one(last).slice(-160)}`}`; });
}
const queueLook = async role => signed ? ask(`queue?role=${role}`).catch(error => ({ error: error.message })) : json((await run(process.execPath, ['--import', 'tsx', 'bin/smoke/probe-look.ts', folder, space, role], { cwd: process.env.GITHUB_WORKSPACE, timeout: 60_000 })).stdout.trim().split('\n').at(-1)) ?? { error: 'no answer' };
/** End one agent and see it end, so that no earlier agent holds the role in the next case. */
async function end(name) {
  const alive = () => programsOf(name).length, got = await run('cotal', ['stop', name, '--space', space, ...target, '--json'], { cwd: folder, env: client, timeout: 60_000 });
  if (await until(() => !alive(), 30_000)) return;
  say('note', name, 'still runs 30 s after stop, which said:', got.code, one(got.stdout + got.stderr).slice(0, 400));
  for (const pid of programsOf(name)) process.kill(pid, 'SIGKILL');
  await delay(5_000); if (alive()) { bad++; say('BAD ', name, 'can not be ended'); }
}
/** One case. `early` sends before the agent exists, `atJoin` the moment its row appears, `later` once it has been idle for 15 seconds. */
async function meet(cell, { start, when, how, prompt }) {
  const name = cell, role = signed ? 'default' : `role_${cell}`, mark = `REQUEST-${cell}`, text = `${mark}: please answer me.`;
  const send = async () => { const at = Date.now(), got = await me.request(how === 'role' ? { type: 'anycast', role, text } : { type: 'dm', to: name, text }); need(got?.outcome === 'stored', `${cell}: not sent: ${one(JSON.stringify(got)).slice(0, 400)}`); return at; };
  let sent; if (when === 'early') { sent = await send(); await delay(2_000); }
  const began = Date.now(), going = start(name, role, prompt ? ['--prompt', `PROMPT-${cell}: say hello.`] : []); going.catch(() => {});
  if (when === 'atJoin') { await until(() => present(name), 120_000); if (present(name)) sent = await send(); }
  const problem = await going; if (problem) { bad++; rows.push({ cell, result: `NOT STARTED: ${problem}` }); say('BAD ', cell, 'did not start:', problem); return; }
  if (when === 'later') { await until(() => shown(name)?.status === 'idle', 30_000); await delay(15_000); sent = await send(); }
  const joined = present(name)?.at, answer = () => texts().find(({ message }) => message.text === `DONE-${cell}`), turn = () => model.seen.find(({ marks }) => marks.includes(mark));
  const notice = () => texts().find(({ at, message }) => at >= sent && /took your|taken|picked up|role_/.test(message.text) && message.text.includes(role) && !message.text.startsWith('DONE'));
  await until(answer, QUIET); await delay(25_000);
  const row = { cell, start: start === startSeat ? 'Manager' : 'own terminal', what: how === 'role' ? 'role request' : 'direct message', when, sent: clock(sent), began: clock(began), joined: joined ? clock(joined) : 'not seen', taken: notice() ? clock(notice().at) : 'no notice', turn: turn() ? clock(turn().at) : 'NONE', answer: answer() ? clock(answer().at) : 'NONE', status: shown(name)?.status, turns: turnsSince(began, mark), copies: Math.max(0, ...model.seen.filter(({ at }) => at >= began).map(({ copies }) => copies)) };
  if (prompt) row.what += ', the agent starts with a prompt';
  if (notice()) row.notice = one(notice().message.text).slice(0, 160);
  if (!answer()) {
    // What the customer did: one more message.
    const poked = Date.now(); await me.request({ type: 'dm', to: name, text: 'Are you there?' }); const after = await until(answer, 60_000);
    row.afterAnotherMessage = after ? `answered ${((after.at - poked) / 1000).toFixed(1)}s later` : 'still nothing';
    row.contextOfThatTurn = turn() ? 'the request stands in what the model got' : 'the request is missing';
  }
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row));
  if (start !== startSeat) { tmux('kill-session', '-t', name); await delay(3_000); } else await end(name);
  await delay(2_000);
}
/** The Claude Code processes of one agent, by the name in their environment. Their command lines are never read. */
const programsOf = name => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return (/^claude/.test(readFileSync(`/proc/${pid}/comm`, 'utf8')) || /claude/.test(readlinkSync(`/proc/${pid}/exe`))) && readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`COTAL_NAME=${name}`); } catch { return false; } }).map(Number);
const settle = async name => { await until(() => shown(name)?.status === 'idle', 30_000); await delay(10_000); };
const cotal = (...args) => run('cotal', [...args, '--space', space, ...target, '--json'], { cwd: folder, env: client, timeout: 120_000 });
/** An agent that slept with a message waiting. The message must start one turn, and only one. */
async function sleeper(cell) {
  const problem = await startSeat(cell, signed ? 'default' : `role_${cell}`); if (problem) { bad++; say('BAD ', cell, 'did not start:', problem); return; }
  await settle(cell); let got = await me.request({ type: 'dm', to: cell, text: `REQUEST-${cell}_first: please answer me.` }); need(got?.outcome === 'stored', `${cell}: not sent`);
  const said = mark => texts().find(({ message }) => message.text === `DONE-${mark}`); need(await until(() => said(`${cell}_first`), QUIET), `${cell}: no first answer`); await settle(cell);
  got = await cotal('sleep', cell); say('sleep:', got.code, one(got.stdout + got.stderr).slice(0, 300)); await until(() => !programsOf(cell).length, 30_000);
  const from = Date.now(); got = await me.request({ type: 'dm', to: cell, text: `REQUEST-${cell}_asleep: please answer me.` }); say('sent to the sleeping agent:', one(JSON.stringify(got)).slice(0, 300)); await delay(8_000);
  const early = turnsSince(from, `REQUEST-${cell}_asleep`).length, woke = Date.now(); got = await cotal('wake', cell); say('wake:', got.code, one(got.stdout + got.stderr).slice(0, 300));
  await until(() => said(`${cell}_asleep`), QUIET); await delay(25_000);
  const answer = said(`${cell}_asleep`), row = { cell, what: 'a direct message to a sleeping agent, then a wake', wake: clock(woke), turnsBeforeTheWake: early, turns: turnsSince(woke, `REQUEST-${cell}_asleep`), answer: answer ? clock(answer.at) : 'NONE' };
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row)); await end(cell);
}
/** The first step of a workflow: the run starts the agent and gives it a turn at once. */
async function step(cell) {
  const file = join(folder, 'first-step.js'), mark = `REQUEST-${cell}`, from = Date.now();
  writeFileSync(file, `const helper = await spawn({ name: "${cell}", prompt: "${mark}: please answer me." })\nawait turn(helper, { name: "first-step", deadline: "2m" })\n`);
  let got = await run('cotal', ['run', 'start', file, '--space', space, ...target, '--json'], { cwd: folder, env: client, timeout: 200_000 }); const id = /"run(?:Id|_id)?"\s*:\s*"([^"]+)"/.exec(got.stdout)?.[1]; say('run start:', got.code, one(got.stdout + got.stderr).slice(0, 500));
  const answer = () => texts().find(({ message }) => message.text === `DONE-${cell}`); await until(answer, 150_000); await delay(25_000);
  if (id) { got = await run('cotal', ['run', 'show', id, '--space', space, ...target, '--plain'], { cwd: folder, env: client, timeout: 60_000 }); say('run show:', one(got.stdout + got.stderr).slice(0, 900)); }
  const row = { cell, what: 'the first step of a workflow', began: clock(from), joined: present(cell) ? clock(present(cell).at) : 'not seen', turns: turnsSince(from, mark), answer: answer() ? clock(answer().at) : 'NONE' };
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row)); await end(cell);
}
/** A session that nothing can wake: the connector gets no channel, and this Claude Code (2.1.327) is too old for the command reader. A role request waits for longer than the queue's acknowledgement time, then the person types. */
async function quiet(cell, watch) {
  const shim = join(home, 'no-channel'), role = signed ? 'default' : `role_${cell}`, mark = `REQUEST-${cell}`; mkdirSync(shim, { mode: 0o700 });
  writeFileSync(join(shim, 'claude'), `#!/bin/sh\nCOTAL_CHANNEL=0 exec "${home}/.claude-old/bin/claude" "$@"\n`); chmodSync(join(shim, 'claude'), 0o700);
  const got = await me.request({ type: 'anycast', role, text: `${mark}: please answer me.` }); need(got?.outcome === 'stored', `${cell}: not sent: ${one(JSON.stringify(got)).slice(0, 300)}`); const sent = Date.now(), from = texts().length;
  await delay(2_000); say('the queue before the agent:', JSON.stringify(await queueLook(role)));
  const problem = await startTerminal(cell, role, [shim]); if (problem) { bad++; say('BAD ', cell, 'did not start:', problem); return; }
  const joined = Date.now(), looks = [], notices = () => texts().slice(from).filter(({ message }) => !message.text.startsWith('DONE')).map(({ at, message }) => `${clock(at)} ${one(message.text).slice(0, 200)}`);
  while (Date.now() - joined < watch) { await delay(20_000); looks.push(`+${Math.round((Date.now() - joined) / 1000)}s ${JSON.stringify(await queueLook(role))}`); }
  for (const look of looks) say('   queue', look);
  say('   the sender was told meanwhile:', JSON.stringify(notices())); say('   status of the agent:', JSON.stringify(shown(cell)).slice(0, 500));
  const byItself = turnsSince(sent, mark), typed = Date.now(); tmux('send-keys', '-t', cell, '-l', `PROMPT-${cell}: say hello.`); await delay(1_000); tmux('send-keys', '-t', cell, 'Enter');
  const answer = () => texts().find(({ message }) => message.text === `DONE-${cell}`); await until(answer, QUIET); await delay(25_000);
  const row = { cell, what: 'a role request for a session that nothing can wake', sent: clock(sent), joined: clock(joined), turnsByThemselves: byItself, typed: clock(typed), turns: turnsSince(typed, mark), copies: Math.max(0, ...model.seen.filter(({ at }) => at >= sent).map(({ copies }) => copies)), answer: answer() ? clock(answer().at) : 'NONE', told: notices(), queueAfter: await queueLook(role) };
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row)); if (row.answer === 'NONE') say('   the terminal shows:', one(tmux('capture-pane', '-p', '-t', cell)).slice(-600)); tmux('kill-session', '-t', cell);
}
/** A chat the person opened, connected through the Cotal plugin with a role. The request waits before the chat connects. */
async function chat(cell) {
  const persona = join(folder, '.cotal', 'agents', 'default.md'), text = readFileSync(persona, 'utf8'); let role = /^role:\s*(\S+)/m.exec(text)?.[1];
  if (!role) { role = `role_${cell}`; writeFileSync(persona, text.replace(/^---\n/, `---\nrole: ${role}\n`)); } say('the default persona\'s role is', role);
  const mark = `REQUEST-${cell}`, got = await me.request({ type: 'anycast', role, text: `${mark}: please answer me.` }); need(got?.outcome === 'stored', `${cell}: not sent: ${one(JSON.stringify(got)).slice(0, 300)}`); const sent = Date.now(), from = texts().length;
  model.connects({ name: cell, space, role }); tmux('new-session', '-d', '-s', cell, '-x', '180', '-y', '50', '-c', folder, 'claude');
  const screen = () => tmux('capture-pane', '-p', '-t', cell); await until(async () => { await delay(1_000); return /shift\+tab|for shortcuts/i.test(screen()); }, 60_000); await delay(8_000);
  tmux('send-keys', '-t', cell, '-l', `CONNECT-${cell}: connect this chat to Cotal.`); await delay(1_000); tmux('send-keys', '-t', cell, 'Enter'); const typed = Date.now();
  await until(() => present(cell), 90_000); const joined = present(cell)?.at, answer = () => texts().find(({ message }) => message.text === `DONE-${cell}`); await until(answer, QUIET); await delay(25_000);
  const back = model.seen.map(({ last }) => last).filter(last => /connection_id|not connected|refused|reader/i.test(last)).map(last => one(last).slice(0, 900));
  const row = { cell, what: 'a chat connected through the plugin, with a role', sent: clock(sent), typed: clock(typed), joined: joined ? clock(joined) : 'not seen', turns: turnsSince(typed, mark), copies: Math.max(0, ...model.seen.filter(({ at }) => at >= sent).map(({ copies }) => copies)), answer: answer() ? clock(answer().at) : 'NONE', told: texts().slice(from).filter(({ message }) => !message.text.startsWith('DONE')).map(({ at, message }) => `${clock(at)} ${one(message.text).slice(0, 200)}`) };
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row)); say('   the connect tool said:', back[0] ?? 'nothing'); if (row.answer === 'NONE') say('   the terminal shows:', one(screen()).slice(-900)); tmux('kill-session', '-t', cell);
}
/** Every process of one agent, by the name in its environment: how many, and what the programs are called. Command lines are never read. */
const processesOf = name => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`COTAL_NAME=${name}`) ? [readFileSync(`/proc/${pid}/comm`, 'utf8').trim()] : []; } catch { return []; } });
/** Two free agents with one role. The first takes the request and is killed in the middle of its turn. Does the other one get it, and when? */
async function dies(cell, watch) {
  const role = signed ? 'default' : `role_${cell}`, names = [`${cell}_a`, `${cell}_b`], mark = `REQUEST-hold_${cell}`;
  for (const name of names) { const problem = await startSeat(name, role); if (problem) { bad++; say('BAD ', name, 'did not start:', problem); return; } }
  await until(() => names.every(name => shown(name)?.status === 'idle'), 30_000); await delay(15_000);
  const from = texts().length, sent = Date.now(), got = await me.request({ type: 'anycast', role, text: `${mark}: please answer me.` }); need(got?.outcome === 'stored', `${cell}: not sent: ${one(JSON.stringify(got)).slice(0, 400)}`);
  const turns = () => model.seen.filter(({ marks }) => marks.includes(mark)), answers = () => texts().filter(({ message }) => message.text === `DONE-hold_${cell}`), said = () => texts().slice(from).filter(({ message }) => !message.text.startsWith('DONE')).map(({ at, message }) => `${clock(at)} ${one(message.text).slice(0, 200)}`);
  if (!await until(() => turns().length, 60_000)) { rows.push({ cell, answer: 'NONE' }); say('BAD ', cell, 'no agent began', JSON.stringify(said())); bad++; return; }
  await delay(5_000);
  const holder = names.find(name => shown(name)?.status === 'working'), pids = holder ? programsOf(holder) : []; need(holder && pids.length, `${cell}: no working agent: ${JSON.stringify(names.map(name => [name, shown(name)?.status, programsOf(name).length]))}`);
  for (const pid of pids) process.kill(pid, 'SIGKILL'); const killed = Date.now(); say('killed', holder, pids.length, 'process(es) in the middle of its turn; notices so far:', JSON.stringify(said()));
  void (async () => { for (const after of [1, 5, 30, 120, 600]) { await delay(Math.max(0, killed + after * 1000 - Date.now())); const left = processesOf(holder); say(`   ${after} s after the kill: ${left.length} process(es) of the holder${left.length ? `: ${left.join(', ')}` : ''}; queue ${JSON.stringify(await queueLook(role))}`); } })().catch(error => say('note', error.message));
  await until(() => answers().length, watch);
  const second = turns().find(({ at }) => at > killed), row = { cell, what: 'the holder is killed', sent: clock(sent), firstTurn: clock(turns()[0].at), killed: clock(killed), secondTurn: second ? `${((second.at - killed) / 1000).toFixed(0)} s after the kill` : `NONE in ${watch / 60_000} minutes`, answer: answers().length ? clock(answers()[0].at) : 'NONE', completions: answers().length, holder, other: shown(names.find(name => name !== holder))?.status, notices: said() };
  rows.push(row); say(row.answer === 'NONE' ? 'RED ' : 'ok  ', JSON.stringify(row));
  if (row.answer === 'NONE') { const other = names.find(name => name !== holder), before = model.seen.length; await me.request({ type: 'dm', to: other, text: 'Are you there?' }); say('control: the other agent', await until(() => model.seen.length > before, 60_000) ? 'takes a turn for a direct message' : 'takes no turn at all'); }
  for (const name of names) await run('cotal', ['stop', name, '--space', space, ...target, '--json'], { cwd: folder, env: client, timeout: 60_000 });
}
try {
  need(process.env.RUNNER_ENVIRONMENT === 'github-hosted' && !existsSync(join(home, '.cotal')), 'Use a fresh hosted machine.');
  const next = OLD === 'this' ? JSON.parse(readFileSync(join(temp, 'registry.json'), 'utf8')) : undefined, version = next?.version ?? OLD;
  if (next) writeFileSync(join(home, '.npmrc'), `prefix=${join(home, '.npm-own')}\nregistry=${next.url}/\n`);
  let got = await run('npm', ['install', '--global', `cotal-ai@${version}`]); need(got.code === 0, `npm: ${one(got.stderr).slice(-400)}`);
  say(`Cotal ${one((await run('cotal', ['--version'])).stdout)} | Claude Code ${one((await run('claude', ['--version'])).stdout)} | ${one((await run('nats-server', ['--version'])).stdout)} | mesh: ${MESH}`);
  model = await modelServer(); mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 });
  if (signed) {
    host = spawn(process.execPath, ['--import', 'tsx', 'bin/smoke/probe-host.ts', join(temp, 'host'), String(port)], { cwd: process.env.GITHUB_WORKSPACE, env, stdio: 'ignore' });
    need(await until(() => ask('state').catch(() => undefined), 180_000), 'The stand-in host did not start.');
    got = await run('cotal', ['daemon', 'install', '--json']); need(got.code === 0, `daemon install: ${one(got.stdout + got.stderr).slice(0, 700)}`); await run('cotal', ['update', '--auto', 'off']);
    got = await approved(() => run('cotal', ['daemon', 'login', '--idp', `${hostAddress}/api/auth`, '--no-browser', '--json'], { timeout: 120_000 })); need(got.code === 0, `daemon login: ${one(got.stdout + got.stderr).slice(0, 400)}`);
    const bridge = spawn('cotal', ['daemon', 'desktop'], { env, stdio: ['pipe', 'ignore', 'ignore'] }); bridge.stdin.write(`${JSON.stringify({ op: 'setup', space, idp: `${hostAddress}/api/auth` })}\n`);
    const row = await until(async () => { await delay(1_000); return json((await run('cotal', ['daemon', 'status', '--json'], { timeout: 60_000 })).stdout)?.result?.managers?.find(item => item.space === space && item.state === 'answering' && item.instanceId); }, 240_000); bridge.kill(); need(row, 'No answering agent host.');
    target = ['--on', row.instanceId]; folder = join(home, '.cotal', 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager');
    const root = mkdtempSync(join(home, '.trial-client-')); client = { ...env, COTAL_HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config') };
    got = await approved(() => run('cotal', ['login', '--idp', `${hostAddress}/api/auth`, '--no-browser', '--plain'], { env: client, timeout: 90_000 })); need(got.code === 0, 'The second client did not sign in.');
  } else {
    folder = join(home, 'mesh'); mkdirSync(folder, { mode: 0o700 });
    got = await run('cotal', ['setup', '--destination', 'local', '--harness', 'claude', '--project', '.', '--space', space, '--no-input'], { cwd: folder }); say('setup', got.code, got.code ? one(got.stderr + got.stdout).slice(-500) : '');
    got = await run('cotal', ['up', '--root', '.', '--space', space, '--detach'], { cwd: folder }); need(got.code === 0, `up: ${one(got.stderr + got.stdout).slice(-700)}`);
  }
  const own = join(home, '.claude.json'), had = existsSync(own) ? JSON.parse(readFileSync(own, 'utf8')) : {}, trust = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  writeFileSync(own, JSON.stringify({ ...had, hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.358', theme: 'dark', projects: { ...had.projects, [folder]: { ...had.projects?.[folder], ...trust } } }));
  const settings = join(home, '.claude', 'settings.json'), kept = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : {}; say('kept from setup in the settings of Claude Code:', Object.keys(kept).join(', ') || 'nothing');
  writeFileSync(settings, JSON.stringify({ ...kept, env: { ...kept.env, ANTHROPIC_BASE_URL: model.address, ANTHROPIC_AUTH_TOKEN: 'local-trial-only' }, permissions: { ...kept.permissions, allow: ['mcp__cotal__cotal_dm', 'mcp__cotal__cotal_connect', 'mcp__cotal__cotal_inbox', 'mcp__plugin_cotal_cotal__cotal_inbox', 'mcp__plugin_cotal_cotal__cotal_dm', 'mcp__plugin_cotal_cotal__cotal_connect'] } }));
  say("STAND-IN: a model on this computer, a dummy sign-in, Claude Code's first setup finished, the tool cotal_dm allowed");
  me = person(); const known = await me.request({ type: 'connection' }), principal = known?.result?.identity?.principal ?? known?.result?.principal ?? known?.result?.id; say('the person is', principal ? 'connected' : `unclear: ${one(JSON.stringify(known)).slice(0, 500)}`); need(principal, 'No principal for the person.'); model.requester(principal);
  if (PART === 'dies') await dies('killed', 13 * 60_000);
  else if (PART === 'more') {
    await meet('prompt_role', { start: startSeat, when: 'early', how: 'role', prompt: true });
    await meet('prompt_dm', { start: startSeat, when: 'atJoin', how: 'dm', prompt: true });
    await meet('prompt_role_2', { start: startSeat, when: 'early', how: 'role', prompt: true });
    await sleeper('sleeper'); await step('stepper');
  } else if (PART === 'terms') { await meet('term_early_role', { start: startTerminal, when: 'early', how: 'role' }); await meet('term_join_dm', { start: startTerminal, when: 'atJoin', how: 'dm' });
  } else if (PART === 'quiet') await quiet('quiet', 200_000);
  else if (PART === 'chat') await chat('chatter');
  else {
    await meet('early_role_1', { start: startSeat, when: 'early', how: 'role' });
    await meet('early_role_2', { start: startSeat, when: 'early', how: 'role' });
    for (const n of [1, 2, 3]) await meet(`join_dm_${n}`, { start: startSeat, when: 'atJoin', how: 'dm' });
    await meet('later_role', { start: startSeat, when: 'later', how: 'role' });
    await meet('term_early_role', { start: startTerminal, when: 'early', how: 'role' }); await meet('term_join_dm', { start: startTerminal, when: 'atJoin', how: 'dm' });
  }
} catch (error) { bad++; say('BAD ', error.message); }
finally { me?.close(); model?.close(); host?.kill(); }
if (bad) for (const base of [join(home, '.cotal'), join(home, 'mesh')]) if (existsSync(base)) for (const file of readdirSync(base, { recursive: true }).map(String)) if (/(daemon|manager|delivery)[^/]*\.log$/.test(file) && !/runtimes/.test(file)) for (const line of readFileSync(join(base, file), 'utf8').split('\n').slice(-25)) console.log(`log ${file.split('/').at(-1)} ${line.slice(0, 400)}`);
const red = rows.filter(({ answer }) => answer === 'NONE');
say('RESULT', PART, OLD, MESH, `${rows.length} cases, ${red.length} without a turn by themselves${red.length ? `: ${red.map(({ cell }) => cell).join(', ')}` : ''}, ${bad} trial faults`); process.exit(red.length || bad ? 1 : 0);
