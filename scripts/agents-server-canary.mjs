/** One OpenCode seat on published 0.175.3, updated to the published release by one route a person has.
 *  Disposable hosted Linux only. The receipt holds fixed words and counts; ids stay in a private file. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { register } from 'tsx/esm/api';
import { countEvidenceSecrets } from './evidence-secret-count.mjs';
import { readAdmission } from './transition-0206-cell.mjs';
import { chatWord, licenseLine, receiptLine, sessionIds, stopsHere } from './agents-server-canary-words.mjs';

const SOURCE = '0.175.3', TARGET = '0.206.0', SEAT = 'canary_seat', UNIT = 'cotal-daemon.service', READ_MS = 300_000;
const routes = new Set(['deferred', 'restart', 'stop-resume']);
const route = process.env.ROUTE, opencodeVersion = process.env.OPENCODE_VERSION;
const temp = process.env.RUNNER_TEMP;
const evidence = join(temp, 'canary-evidence'), secret = join(temp, 'canary-private');
let captures = 0, unreached = 0;

const line = (name, value) => appendFileSync(join(evidence, 'receipt.txt'), `${receiptLine(name, value)}\n`);
const keep = (name, value) => appendFileSync(join(secret, 'ids.txt'), `${name} ${value}\n`);

/** Run a child with its output kept in the private folder, screened for secrets before it is read. */
function run(file, argv, env, { cwd, timeout = 300_000 } = {}) {
  const result = spawnSync(file, argv, { env, cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  const dir = join(secret, 'captures', String(++captures));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'out.txt'), `${result.stdout ?? ''}\n${result.stderr ?? ''}`, { mode: 0o600 });
  const screened = countEvidenceSecrets(dir);
  if (screened.seed || screened.jwt || screened.compressed) throw new Error('a capture held a secret-shaped string; it was not read');
  return { exit: result.status, stdout: result.stdout ?? '' };
}
const json = text => { try { return JSON.parse(text); } catch { return undefined; } };

/** A loopback model. It counts each request whose newest user text carries a marker, and can hold one. */
function standInModel() {
  const seen = new Map();
  let release, held = 'none';
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url.endsWith('/chat/completions')) { response.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = json(raw) ?? {};
    const user = JSON.stringify((body.messages ?? []).findLast?.(message => message.role === 'user') ?? {});
    const marker = /CANARY_[A-Z_]+/.exec(user)?.[0];
    if (marker && body.messages?.at(-1)?.role === 'user') seen.set(marker, (seen.get(marker) ?? 0) + 1);
    if (marker === 'CANARY_HOLD') {
      held = 'holding';
      response.on('close', () => { if (held === 'holding') held = 'lost'; });
      await new Promise(resolve => { release = resolve; });
      if (held === 'holding') held = 'released';
    }
    const frame = (delta, finish) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(frame({ role: 'assistant', content: 'done' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
  });
  return { server, count: marker => seen.get(marker) ?? 0, release: () => release?.(), held: () => held };
}

async function waitFor(read, ms, step = 2000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() + step > deadline) return undefined;
    await delay(step);
  }
}

function cellEnvironment() {
  const home = homedir(), root = join(temp, 'canary-root');
  const prefix = join(root, 'prefix'), opencode = join(root, 'opencode'), project = join(root, 'project');
  for (const dir of [prefix, opencode, project, join(root, 'tmp'), join(project, '.cotal')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, COTAL_HOME: join(home, '.cotal'), XDG_CONFIG_HOME: join(home, '.config'), TMPDIR: join(root, 'tmp'),
    npm_config_prefix: prefix, DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off', NO_COLOR: '1',
    PATH: [join(prefix, 'bin'), join(opencode, 'bin'), process.env.PATH].join(':') };
  for (const key of Object.keys(env)) if (key.startsWith('COTAL_') && !['COTAL_HOME', 'COTAL_TELEMETRY'].includes(key)) delete env[key];
  return { env, home, root, prefix, opencode, project, cli: join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js') };
}

function install(cell) {
  assert.equal(run('npm', ['install', '-g', '--prefix', cell.opencode, `@opencode/cli@${opencodeVersion}`, '--no-audit', '--no-fund'], cell.env).exit, 0, 'opencode install');
  const version = run('opencode', ['--version'], cell.env).stdout.trim().replace(/^(?:opencode\s+)?v?/i, '');
  line('opencode', version);
  assert.equal(run('npm', ['install', '-g', '--prefix', cell.prefix, `cotal-ai@${SOURCE}`, '--no-audit', '--no-fund'], cell.env).exit, 0, 'source install');
  line('starting-shape', 'differs-from-server-entry');
  line('first-move', 'not-applicable');
  const latest = json(run('npm', ['view', 'cotal-ai@latest', 'version', '--json'], cell.env).stdout);
  line('public-latest', latest === TARGET ? TARGET : 'moved');
  return latest === TARGET;
}

const cotal = (cell, argv, options) => run(process.execPath, [cell.cli, ...argv], cell.env, { cwd: cell.project, ...options });

async function hostedVersions(cell, space) {
  const status = json(cotal(cell, ['daemon', 'status', '--space', space, '--json']).stdout)?.result;
  const manager = status?.managers?.find?.(row => row.space === space);
  const word = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : 'unread';
  return { daemon: word(status?.version), manager: word(manager?.managerVersion), instance: manager?.instanceId };
}

function connectorVersion(cell) {
  const rows = json(cotal(cell, ['ext', 'list', '--json']).stdout)?.result;
  const list = Array.isArray(rows) ? rows : rows?.extensions ?? rows?.items;
  const version = list?.find?.(row => row.pkg === '@cotal-ai/connector-opencode')?.version;
  return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : 'unread';
}

function seatRow(cell, space, instance) {
  const listed = json(cotal(cell, ['ps', ...(instance ? ['--on', instance] : []), '--space', space, '--json']).stdout)?.result;
  return listed?.items?.find?.(row => row.name === SEAT);
}

/** The seat's own OpenCode DB, found under the home. */
function seatDatabase(root) {
  const walk = (dir, depth) => {
    if (depth > 6) return undefined;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name === SEAT && dir.endsWith(join('.cotal', 'opencode'))) {
        const db = join(path, 'opencode.db');
        if (existsSync(db) && statSync(db).isFile()) return db;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== 'node_modules') {
        const found = walk(path, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(root, 0);
}

/** The seat's root session id, read through a private OpenCode server over the seat's DB. */
async function chatId(cell, label) {
  const db = seatDatabase(cell.home) ?? seatDatabase(cell.root);
  if (!db) return undefined;
  const port = 40000 + Math.floor(Math.random() * 20000), password = `canary-${process.pid}-${Date.now()}`;
  const server = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
    { env: { ...cell.env, OPENCODE_DB: db, OPENCODE_SERVER_PASSWORD: password }, stdio: 'ignore' });
  try {
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const ids = await waitFor(async () => {
      try {
        const page = await fetch(`http://127.0.0.1:${port}/api/session?parentID=null`, { headers: { authorization: auth }, signal: AbortSignal.timeout(5000) });
        return page.ok ? sessionIds(await page.text()) : undefined;
      } catch { return undefined; }
    }, 60_000);
    const id = ids?.length === 1 ? ids[0] : undefined;
    if (id) keep(`chat-${label}`, id);
    return id;
  } finally { server.kill('SIGTERM'); }
}

async function send(peer, seatId, marker) {
  try { await peer.unicast(seatId, `${marker}: please reply done`); return 'sent'; } catch { return 'refused'; }
}

async function startParticipant(cell) {
  register();
  const { prepareUpdateParticipant } = await import(pathToFileURL(join(process.cwd(), 'implementations/auth/smoke/update-participant.fixture.ts')).href);
  let peer;
  const report = {};
  const close = await prepareUpdateParticipant({ env: cell.env, project: cell.project, cotalHome: cell.env.COTAL_HOME, report,
    observeHostedManager: (_reader, mesh) => { peer = mesh; } });
  return { close, peer, space: report.participant?.space };
}

/** The model goes in OpenCode's global config, which the seat reads wherever its Manager starts it. */
function writeModelConfig(cell, port) {
  const dir = join(cell.home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({
    provider: { canary: { npm: '@ai-sdk/openai-compatible', name: 'Canary', options: { baseURL: `http://127.0.0.1:${port}/v1` },
      models: { echo: { name: 'Echo', tool_call: true, limit: { context: 16384, output: 2048 } } } } },
    small_model: 'canary/echo', model: 'canary/echo',
  }));
}

async function setUp(cell, space) {
  const setup = json(cotal(cell, ['daemon', 'setup', '--space', space, '--json']).stdout)?.result;
  const instance = setup?.manager?.instanceId;
  assert(instance, 'the source daemon hosts a Manager');
  assert.equal(cotal(cell, ['spawn', '--agent', 'opencode', '--on', instance, '--name', SEAT, '--detach', '--no-events', '--space', space]).exit, 0, 'seat spawn');
  const seat = await waitFor(() => { const row = seatRow(cell, space, instance); return row?.status === 'running' ? row : undefined; }, READ_MS);
  assert(seat, 'the seat runs');
  keep('seat-before', `${seat.id} ${seat.lifecycleUid}`);
  return { instance, seat };
}

async function before(cell, mesh, model, seat) {
  const versions = await hostedVersions(cell, mesh.space);
  line('daemon-before', versions.daemon);
  line('manager-before', versions.manager);
  const connector = connectorVersion(cell);
  line('connector-before', connector);
  line('license', licenseLine({ source: versions.daemon === SOURCE ? SOURCE : versions.daemon, connector: 'opencode', connectorVersion: connector }).replace(/ /g, '-'));
  line('seat-before', 'running');
  await send(mesh.peer, seat.id, 'CANARY_BEFORE');
  line('turn-before', await waitFor(() => model.count('CANARY_BEFORE') > 0, 120_000) ? 'answered' : 'unanswered');
  const chat = await chatId(cell, 'before');
  line('chat-primary-before', 'unread');
  line('chat-crosscheck-before', chat ? 'recorded' : 'unread');
  return chat;
}

async function takeRoute(cell, mesh, model, seat) {
  await send(mesh.peer, seat.id, 'CANARY_HOLD');
  await waitFor(() => model.held() === 'holding', 120_000);
  const update = cotal(cell, ['update', '--self'], { timeout: 900_000 });
  line('update-exit', update.exit ?? 'signal');
  line('admission', readAdmission({ cotalHome: cell.env.COTAL_HOME, target: TARGET, updateStdout: update.stdout, space: mesh.space, seatName: SEAT }));
  const started = Date.now();
  if (route === 'restart') {
    run('systemctl', ['--user', 'stop', UNIT], cell.env);
    line('queued-send', await send(mesh.peer, seat.id, 'CANARY_QUEUED'));
    run('systemctl', ['--user', 'start', UNIT], cell.env);
  } else if (route === 'stop-resume') {
    line('stop-agents-exit', cotal(cell, ['update', '--self', '--stop-agents'], { timeout: 900_000 }).exit ?? 'signal');
    line('queued-send', await send(mesh.peer, seat.id, 'CANARY_QUEUED'));
    const instance = (await waitFor(async () => (await hostedVersions(cell, mesh.space)).instance, READ_MS));
    line('respawn-exit', instance ? cotal(cell, ['spawn', '--agent', 'opencode', '--on', instance, '--name', SEAT, '--detach', '--no-events', '--space', mesh.space]).exit ?? 'signal' : 'not-reached');
  } else {
    line('queued-send', await send(mesh.peer, seat.id, 'CANARY_QUEUED'));
  }
  model.release();
  line('turn-in-flight', model.held());
  return started;
}

async function after(cell, mesh, model, seat, chatBefore, started) {
  const back = await waitFor(async () => {
    const row = seatRow(cell, mesh.space);
    if (row?.status !== 'running') return undefined;
    await send(mesh.peer, row.id, 'CANARY_PROBE');
    return model.count('CANARY_PROBE') > 0 ? row : undefined;
  }, READ_MS, 10_000);
  line('unreachable-seconds', back ? Math.round((Date.now() - started) / 1000) : 'unbounded');
  line('seat-after', !back ? 'not-back' : back.id === seat.id && back.lifecycleUid === seat.lifecycleUid ? 'same-seat' : 'new-seat');
  if (back) keep('seat-after', `${back.id} ${back.lifecycleUid}`);
  const versions = await hostedVersions(cell, mesh.space);
  line('daemon-after', versions.daemon);
  line('manager-after', versions.manager);
  line('connector-after', connectorVersion(cell));
  // The real run may learn a seat's chat only from the Manager asking the seat. A 0.175.3 OpenCode
  // seat runs no control server that answers, and no command asks, so nothing is called here.
  const primary = 'unread';
  const delivered = model.count('CANARY_QUEUED');
  line('chat-primary', primary);
  line('chat-crosscheck', chatWord(chatBefore, await chatId(cell, 'after')));
  appendFileSync(join(evidence, 'receipt.txt'), 'crosscheck unverified licenses-nothing\n');
  line('delivered', delivered);
  line('stop-rule', stopsHere({ chat: primary, delivered }) ? 'stops' : 'continues');
}

async function main() {
  assert(routes.has(route), 'ROUTE is deferred, restart or stop-resume');
  assert(/^2\.\d+\.\d+$/.test(opencodeVersion ?? ''), 'OPENCODE_VERSION is a 2.x release');
  assert(process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.platform === 'linux', 'a disposable hosted Linux runner only');
  for (const dir of [evidence, secret]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  line('route', route);
  const cell = cellEnvironment();
  const model = standInModel();
  await new Promise(resolve => model.server.listen(0, '127.0.0.1', resolve));
  writeModelConfig(cell, model.server.address().port);
  let mesh, step = 'install';
  try {
    if (!install(cell)) { unreached++; return; }
    step = 'participant';
    mesh = await startParticipant(cell).catch(() => undefined);
    line('participant', mesh?.peer && mesh.space ? 'ready' : 'refused');
    if (!mesh?.peer) { unreached++; return; }
    step = 'seat';
    const { seat } = await setUp(cell, mesh.space);
    step = 'before';
    const chatBefore = await before(cell, mesh, model, seat);
    step = 'route';
    const started = await takeRoute(cell, mesh, model, seat);
    step = 'after';
    await after(cell, mesh, model, seat, chatBefore, started);
    step = 'done';
  } catch {
    // The failure's own text can carry ids or paths, so only the step it stopped in is written.
    unreached++;
    process.exitCode = 1;
  } finally {
    line('stopped-in', step);
    model.release();
    try { cotal(cell, ['daemon', 'uninstall', '--yes', '--json']); } catch { /* the runner is discarded */ }
    await mesh?.close?.().catch(() => {});
    model.server.close();
    line('not-reached', unreached);
    line('screened-captures', captures);
  }
}

await main();
