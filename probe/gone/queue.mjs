// Trial, not for merge: a role request whose agent goes away, is cut off, or takes long. Who has it, when the next agent gets it, what that one reads and what the sender is told.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { modelServer } from './model.mjs';

const { OLD, MESH, PART = 'gone', RUNNER_TEMP: temp } = process.env, home = homedir(), signed = MESH === 'signed-in', space = signed ? 'rocket-trial' : 'queue-trial', port = 18080, hostAddress = `http://127.0.0.1:${port}`;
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
/** The Claude Code processes of one agent, by the name in their environment. Their command lines are never read. */
const programsOf = name => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return (/^claude/.test(readFileSync(`/proc/${pid}/comm`, 'utf8')) || /claude/.test(readlinkSync(`/proc/${pid}/exe`))) && readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`COTAL_NAME=${name}`); } catch { return false; } }).map(Number);
const settle = async name => { await until(() => shown(name)?.status === 'idle', 30_000); await delay(10_000); };
const cotal = (...args) => run('cotal', [...args, '--space', space, ...target, '--json'], { cwd: folder, env: client, timeout: 120_000 });
/** Every process of one agent, by the name in its environment: how many, and what the programs are called. Command lines are never read. */
const processesOf = name => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`COTAL_NAME=${name}`) ? [readFileSync(`/proc/${pid}/comm`, 'utf8').trim()] : []; } catch { return []; } });
const sudo = async (...args) => { const got = await run('sudo', args, { timeout: 60_000 }); return { ...got, text: one(got.stdout + got.stderr).slice(0, 300) }; };
/** Every process of one agent, by the name in its environment. Command lines are never read. */
const pidsOf = name => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`COTAL_NAME=${name}`); } catch { return false; } }).map(Number);
/** How often Claude Code wrote its interrupt line into the conversations that hold this marker. */
const interruptLines = mark => { const base = join(home, '.claude', 'projects'); return (existsSync(base) ? readdirSync(base, { recursive: true }) : []).map(String).filter(file => file.endsWith('.jsonl')).flatMap(file => { const text = readFileSync(join(base, file), 'utf8'); return text.includes(mark) ? [text.split('\n').filter(line => line.includes('[Request interrupted by user')).length] : []; }); };
const setup = async () => { say('a request is this agent\'s for', (await queueLook('default').catch(() => ({}))).ackWaitSeconds ?? 'unknown', 'seconds at a time'); };

/** Agents of one role, idle, and one request that the first of them begins with. `plans`: what the model does with each turn that begins with the request. */
async function begin(cell, { seats = 2, plans, more = [] }) {
  const role = signed ? 'default' : `role_${cell}`, names = ['a', 'b'].slice(0, seats).map(end => `${cell}_${end}`), mark = `REQUEST-${cell}`; open = names;
  for (const name of names) { const problem = await startSeat(name, role, more); need(!problem, `${name} did not start: ${problem}`); }
  await until(() => names.every(name => shown(name)?.status === 'idle'), 30_000); await delay(15_000); model.plan(mark, ...plans);
  const from = texts().length, sent = Date.now(), got = await me.request({ type: 'anycast', role, text: `${mark}: please answer me.` }); need(got?.outcome === 'stored', `${cell}: not sent: ${one(JSON.stringify(got)).slice(0, 300)}`);
  const turns = () => model.seen.filter(({ at, marks, begins }) => at >= sent && begins && marks.includes(mark)), said = () => texts().slice(from).map(({ at, message }) => `${clock(at)} ${one(message.text.replace(/\{"cotalAnycastNotice.*/s, '')).slice(0, 420)}`), done = text => texts().slice(from).filter(({ message }) => message.text === text);
  need(await until(() => turns().length, 60_000), `${cell}: no agent began: ${JSON.stringify(said())}`); await delay(5_000);
  const holder = names.find(name => !['idle', undefined].includes(shown(name)?.status)) ?? names[0]; say(cell, 'the turn of', holder, 'began', `${((turns()[0].at - sent) / 1000).toFixed(1)} s after the request; told so far:`, JSON.stringify(said()));
  return { cell, role, names, mark, sent, turns, said, done, holder, other: names.find(name => name !== holder) };
}
let open = [];
/** A person's own keys: the agent's terminal in a window of its own, as `cotal attach` shows it. */
async function atTheTerminal(name, sees, ...keys) {
  const window = `at_${name}`, screen = () => tmux('capture-pane', '-p', '-t', window);
  tmux('new-session', '-d', '-s', window, '-x', '180', '-y', '50', '-c', folder, `cotal attach ${name} --space ${space} ${target.join(' ')}; echo "It ended with $?"; sleep 300`);
  const seen = await until(() => sees.test(screen()), 40_000); say('   the terminal', seen ? 'shows' : 'does NOT show', String(sees), 'last lines:', one(screen()).slice(-400)); const at = Date.now();
  for (const key of keys) { tmux('send-keys', '-t', window, key); await delay(500); }
  await delay(3_000); say('   after the keys:', one(screen()).slice(-400)); tmux('kill-session', '-t', window); return at;
}
/** One case. A fault of the trial in it ends its agents and leaves the next case alone. */
const tried = async going => { try { await going(); } catch (error) { bad++; say('BAD ', error.message); for (const name of open) await end(name); } };
const looks = async (it, label) => { const look = await queueLook(it.role); say('   queue', label, JSON.stringify(look)); return look; };
/** What came of one case. `wrong` names what is not as wanted. */
async function close(it, more, wrong) {
  const after = await queueLook(it.role), all = it.turns(), row = { cell: it.cell, holder: it.holder, turns: all.map(({ at, note }) => `${clock(at)}${note ? ` reads "${note}"` : ''}`), ...more, told: it.said(), interruptLines: interruptLines(it.mark), queueAfter: after, wrong: wrong.filter(([ok]) => !ok).map(([, text]) => text) };
  rows.push(row); say(row.wrong.length ? 'RED ' : 'ok  ', JSON.stringify(row)); for (const name of it.names) await end(name); await delay(2_000);
}
const seconds = (at, from) => at ? `${((at - from) / 1000).toFixed(1)} s` : 'NEVER';
/** The first agent goes away in the middle of its turn by `act`. The other one must get the request, be told, and answer. */
async function gone(cell, what, act) {
  const it = await begin(cell, { plans: ['stand'] }), at = Date.now(), said = await act(it); say(what, it.holder, said ?? ''); await delay(3_000); say('   programs of the first agent 3 s later:', processesOf(it.holder).join(', ') || 'none'); await looks(it, '3 s later');
  const second = await until(() => it.turns()[1], 150_000), who = second && (await delay(1_000), it.names.find(name => shown(name)?.status === 'working')); await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(5_000);
  await close(it, { what, secondTurn: `${seconds(second?.at, at)} after it`, by: who ?? 'unclear' }, [[second, 'no second turn'], [second?.note, 'the second agent is not told'], [it.done(`DONE-${cell}`).length === 1, 'not one answer'], [it.turns().length === 2, 'not two turns']]);
}
/** One agent alone: ended in its turn, and woken. */
async function alone(cell) {
  const it = await begin(cell, { seats: 1, plans: ['stand'] }), at = Date.now(), slept = await cotal('sleep', it.holder, '--now'); say('sleep --now:', slept.code, one(slept.stdout + slept.stderr).slice(0, 300)); await until(() => !programsOf(it.holder).length, 30_000); await delay(3_000); await looks(it, 'while it sleeps');
  const woke = await cotal('wake', it.holder); say('wake:', woke.code, one(woke.stdout + woke.stderr).slice(0, 300)); const told = () => it.turns().slice(1).find(({ note }) => note), second = await until(told, 150_000); await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(5_000);
  await close(it, { what: 'one agent alone, sleep --now in its turn, then wake', secondTurn: `${seconds(second?.at, at)} after the sleep` }, [[second, 'no later turn reads that it was handed out before'], [it.done(`DONE-${cell}`).length === 1, 'not one answer']]);
}
/** Nothing happens to the agent for `ms`: the request stays its own, and one answer comes. */
async function stays(cell, what, ms, act, plans = ['stand'], more) {
  const it = await begin(cell, { plans, more }); if (act) say(what, await act(it) ?? ''); const from = Date.now(), counts = [];
  while (Date.now() - from < ms) { await delay(Math.min(55_000, ms)); counts.push((await looks(it, `after ${seconds(Date.now(), from)}`)).handedOutInAll); }
  const early = it.turns().length, finished = Date.now(); if (plans[0] === 'stand') model.answer(it.mark, 0, `DONE-${cell}`); else await atTheTerminal(it.holder, /1\. Yes/, '1');
  await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(70_000);
  await close(it, { what, handedOutInAll: counts, answer: `${seconds(it.done(`DONE-${cell}`)[0]?.at, finished)} after its turn could end`, programs: processesOf(it.holder).length }, [[early === 1 && it.turns().length === 1, 'another turn began with it'], [new Set(counts).size === 1 && counts[0] !== undefined, 'handed out again meanwhile, or not counted'], [(it.done(`DONE-${cell}`)[0]?.at ?? 0) >= finished, 'the answer came before it could'], [it.done(`DONE-${cell}`).length === 1, 'not one answer']]);
}
/** Escape in the agent's terminal. The person ended the work, so nobody else takes it. */
async function escape(cell) {
  const it = await begin(cell, { plans: ['stand'] }), at = await atTheTerminal(it.holder, /esc to interrupt|REQUEST-/, 'Escape');
  await until(() => shown(it.holder)?.status === 'idle', 20_000); say('   idle', seconds(Date.now(), at), 'later'); await delay(3_000); const look = await looks(it, 'after it'); await delay(80_000);
  await close(it, { what: 'a person stops the turn with Escape' }, [[it.turns().length === 1, 'another turn began with it'], [look.waiting === 0 && look.handedOutUnacked === 0, 'the queue still has it'], [interruptLines(it.mark).some(n => n > 0), 'Claude Code wrote no interrupt line']]);
}
/** The model refuses the first turn. The queue hands the request out again. */
async function fails(cell) {
  const it = await begin(cell, { plans: ['fail'] }), at = it.turns()[0].at; await looks(it, 'after the failed turn'); const second = await until(() => it.turns().slice(1).find(({ note }) => note), 150_000); await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(5_000);
  await close(it, { what: 'the turn fails', secondTurn: `${seconds(second?.at, at)} after the first` }, [[second, 'no later turn reads that it was handed out before'], [second?.at - at > 20_000, 'the later turn came while the model still refused'], [it.done(`DONE-${cell}`).length === 1, 'not one answer']]);
}
/** Only the first agent loses the broker. It goes on working, the other one takes the request, the connection comes back, and the first one finishes before the second. */
async function cut(cell) {
  const it = await begin(cell, { plans: ['stand', 'stand'] }), pids = pidsOf(it.holder), listens = (await sudo('ss', '-tlnpH')).stdout.split('\n').filter(line => line.includes('nats-server')).map(line => line.trim().split(/\s+/)[3].split(':').at(-1));
  const links = async () => (await sudo('ss', '-tnpH', 'state', 'established')).stdout.split('\n').filter(line => pids.some(pid => line.includes(`pid=${pid},`))).map(line => line.trim().split(/\s+/)).filter(parts => listens.includes(parts[3].split(':').at(-1))).map(parts => ({ from: parts[2].split(':').at(-1), to: parts[3].split(':').at(-1) }));
  const before = await links(); need(before.length, `${cell}: no connection of ${it.holder} to the broker among ports ${listens}`); const broker = before[0].to, rule = ['OUTPUT', '-p', 'tcp', '--dport', broker, '-m', 'cgroup', '--path', 'cut', '-j', 'REJECT', '--reject-with', 'tcp-reset'];
  await sudo('mkdir', '-p', '/sys/fs/cgroup/cut'); for (const pid of pids) await sudo('sh', '-c', `echo ${pid} > /sys/fs/cgroup/cut/cgroup.procs`); let got = await sudo('iptables', '-I', ...rule); need(got.code === 0, `${cell}: no rule: ${got.text}`);
  for (const { from } of before) { got = await sudo('ss', '-K', 'sport', '=', `:${from}`); if (got.code) say('note ss -K:', got.code, got.text); } let at = Date.now(); await delay(2_000);
  if ((await links()).length) { say('note the connection stands, so its packets are refused'); for (const { from } of before) await sudo('iptables', '-I', 'OUTPUT', '-p', 'tcp', '--sport', from, '--dport', broker, '-j', 'REJECT', '--reject-with', 'tcp-reset'); need(await until(async () => !(await links()).length, 60_000), `${cell}: it is still connected`); at = Date.now(); } say('cut', it.holder, 'off the broker; its programs:', processesOf(it.holder).length);
  await looks(it, 'after the cut'); const second = await until(() => it.turns()[1], 150_000); need(second, `${cell}: no second turn in 150 s: ${JSON.stringify(it.said())}`); await delay(10_000); await looks(it, 'while both work');
  got = await sudo('iptables', '-D', ...rule); const back = Date.now(); need(await until(async () => (await links()).length, 90_000), `${cell}: it does not come back`); say('back', seconds(Date.now(), back), 'after the way was free'); await delay(10_000); await looks(it, 'while both work and both are connected');
  model.answer(it.mark, 0, `LATE-${cell}`); const late = await until(() => it.done(`LATE-${cell}`).length, 60_000); await until(() => shown(it.holder)?.status === 'idle', 30_000); await delay(5_000); const between = await looks(it, 'after the first one finished');
  model.answer(it.mark, 1, `DONE-${cell}`); await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(75_000);
  await close(it, { what: 'the first agent is cut off, works on, and finishes before the second', secondTurn: `${seconds(second.at, at)} after the cut`, queueAfterTheFirstFinished: between }, [[second.note, 'the second agent is not told'], [late, 'the first agent\'s answer did not come'], [it.done(`DONE-${cell}`).length === 1, 'not one answer of the second'], [it.turns().length === 2, 'not two turns']]);
}
/** The Manager's process is killed. Where its agents end with it, the next Manager's next agent gets the request. */
async function managerGone(cell) {
  if (signed) return stays(cell, 'the Manager is killed, its agents go on', 170_000, managerKilled);
  const it = await begin(cell, { plans: ['stand'] }), at = Date.now(); say(await managerKilled(it)); for (const name of it.names) say('   programs of', name, '3 s later:', programsOf(name).length);
  need(it.names.every(name => !programsOf(name).length), `${cell}: an agent lives on without its Manager`); await looks(it, 'with no agent'); await delay(70_000); await looks(it, 'with no agent, later than the wait');
  let got = await run('cotal', ['up', '--root', '.', '--space', space, '--detach'], { cwd: folder }); say('cotal up:', got.code, got.code ? one(got.stderr + got.stdout).slice(-500) : ''); const name = `${cell}_c`; open = it.names = [...it.names, name];
  const problem = await startSeat(name, it.role), joined = Date.now(); need(!problem, `${name} did not start: ${problem}`); const second = await until(() => it.turns()[1], 150_000); await until(() => it.done(`DONE-${cell}`).length, 60_000); await delay(5_000);
  await close(it, { what: 'the Manager is killed and its agents end with it, then a new Manager and a new agent', secondTurn: `${seconds(second?.at, at)} after it, ${seconds(second?.at, joined)} after the new agent was there` }, [[second, 'no second turn'], [second?.note, 'the new agent is not told'], [it.done(`DONE-${cell}`).length === 1, 'not one answer'], [it.turns().length === 2, 'not two turns']]);
}
/** The Manager's process is killed. */
async function managerKilled(it) {
  let pid; if (signed) pid = json((await run('cotal', ['daemon', 'status', '--json'], { timeout: 60_000 })).stdout)?.result?.managers?.find(item => item.space === space)?.pid;
  else { const base = join(folder, '.cotal'), file = readdirSync(base).find(name => /^manager\.([^.]+\.)?pid$/.test(name)); pid = file && Number(/\d+/.exec(readFileSync(join(base, file), 'utf8'))?.[0]); }
  need(pid, 'No process number of the Manager.'); process.kill(pid, 'SIGKILL'); await delay(3_000); return `killed the Manager's process; programs of ${it.holder}: ${processesOf(it.holder).length}`;
}
const parts = {
  gone: async () => {
    await tried(() => gone('killed', 'its Claude Code is killed', async it => { const pids = programsOf(it.holder); need(pids.length, 'no program to kill'); for (const pid of pids) process.kill(pid, 'SIGKILL'); }));
    await tried(() => gone('stopped', 'cotal stop', async it => { const got = await cotal('stop', it.holder); return `${got.code} ${one(got.stdout + got.stderr).slice(0, 300)}`; }));
    await tried(() => gone('sleptnow', 'cotal sleep --now', async it => { const got = await cotal('sleep', it.holder, '--now'); return `${got.code} ${one(got.stdout + got.stderr).slice(0, 300)}`; }));
    await tried(() => alone('alone'));
  },
  apart: async () => { await tried(() => cut('cutoff')); await tried(() => managerGone('mankill')); },
  turn: async () => { await tried(() => stays('longturn', 'a turn of five and a half minutes', 330_000)); await tried(() => escape('escaped')); await tried(() => fails('failing')); await tried(() => stays('asking', 'a permission question that waits for a person', 165_000, undefined, ['ask'], ['--opt', 'permission-mode=default'])); },
};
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
  me = person(); const known = await me.request({ type: 'connection' }), principal = known?.result?.identity?.principal ?? known?.result?.principal ?? known?.result?.id; say('the person is', principal ? 'connected' : `unclear: ${one(JSON.stringify(known)).slice(0, 500)}`); need(principal, 'No principal for the person.'); await setup(); model.requester(principal);
  await parts[PART]();
} catch (error) { bad++; say('BAD ', error.message); }
finally { me?.close(); model?.close(); host?.kill(); }
if (bad) for (const base of [join(home, '.cotal'), join(home, 'mesh')]) if (existsSync(base)) for (const file of readdirSync(base, { recursive: true }).map(String)) if (/(daemon|manager|delivery)[^/]*\.log$/.test(file) && !/runtimes/.test(file)) for (const line of readFileSync(join(base, file), 'utf8').split('\n').slice(-25)) console.log(`log ${file.split('/').at(-1)} ${line.slice(0, 400)}`);
const red = rows.filter(({ wrong }) => wrong?.length);
say('RESULT', PART, OLD, MESH, `${rows.length} cases, ${red.length} not as wanted${red.length ? `: ${red.map(({ cell, wrong }) => `${cell} (${wrong.join('; ')})`).join(', ')}` : ''}, ${bad} trial faults`); process.exit(red.length || bad ? 1 : 0);
