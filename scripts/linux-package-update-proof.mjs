// Moves an installed Linux .deb or .rpm, as PROOF_FORMAT names, from N to N+1 through the package's own system worker on a
// disposable hosted runner (the .rpm inside a Fedora or an Enterprise Linux container whose PID 1 is systemd),
// with the desktop's user service and a hosted Manager running and the app closed, and writes one receipt in three
// parts: who started the install, which versions then run, and whether the seat and its conversation carried across.
// Each receipt line is appended as it is said, so a run that is cancelled or killed leaves every line said before it.
// The timer route also runs one stand-in seat and one queued message. Everything printed is a fixed word, a count or a
// stage label.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { hostedManagerCommand, observedExtensions, runDiagnosticCommand } from './automatic-update-platform-baseline.mjs';
import {
  unit, cli, harness, firstSeat, parseJson, assertRehearsal, enumValue, uid, version, pid, errorNames, errorCodes,
  readStatus, waitFor, desktopRequest, RehearsalCommandError, commandFailure, requireCall, readPid,
  processIdentity, processStillPresent,
} from './deb-package-helpers.mjs';
import { writeHostedSeatRecorder } from './hosted-consent-diagnostics.mjs';
import { askSeat, turnAnswer, versionWord } from './hosted-consent-seat.mjs';
import { authorityWord, bearerFailures, callerPlacesSource, cotalRouteFamiliesSource, generationWord, gradeReceipt, laterTurnWord, managerLogCounts, framePlacesSource, managerReapCauses, consumerOpWord, consumerStreamWord, readerNameWord, receiptFails, receiptReasonWord, refusalWords, requestMessageWord, seatStatusCounter, seatCrashFrame, seatEvents, seatExitWord, seatFaults, seatPinWord, switchWatch, seatWord, timerFired } from './linux-package-update-grade.mjs';

const routes = ['timer', 'cli', 'app'];
const readingTimes = [0, 5, 15, 30, 60, 120, 300];
const port = 18395;
const timer = 'cotal-package-update.timer';
const scheduled = 'cotal-package-update@scheduled.service';
const queuedText = 'update-proof:queued';
const laterText = 'upgrade-proof:after';
const replyWindowSeconds = 10;
// What differs between the two package formats; every step below reads it and none is written twice.
const formats = {
  deb: {
    sourceList: '/usr/lib/Cotal/cotal.sources',
    file: v => `Cotal_${v}_amd64.deb`,
    install: file => ['dpkg', '--install', file],
    query: ['dpkg-query', ['-W', '-f=${db:Status-Status} ${Version}', 'cotal']],
    installed: ({ stdout }) => { const [status, value] = stdout.trim().split(' '); return status === 'installed' ? value : undefined; },
    served: 'apt/dists/stable/InRelease',
  },
  rpm: {
    sourceList: '/usr/lib/Cotal/cotal.repo',
    file: v => `Cotal-${v}-1.x86_64.rpm`,
    install: file => ['dnf', '-y', 'install', file],
    // The worker's own read of the installed version (package-update :180).
    query: ['rpm', ['-q', '--queryformat', '%{VERSION}', 'cotal']],
    installed: ({ exit, stdout }) => exit === 0 ? stdout.trim() : undefined,
    served: 'rpm/x86_64/repodata/repomd.xml.asc',
  },
};
// No format is assumed: main() refuses a run whose PROOF_FORMAT names neither, before anything reads `packaged`.
const format = enumValue(process.env.PROOF_FORMAT, Object.keys(formats));
const packaged = formats[format];
const hookFile = '/usr/lib/Cotal/package-update-pre-invoke';
const updaterFiles = () => ['/usr/lib/Cotal/package-update', hookFile, packaged.sourceList, '/usr/share/keyrings/cotal-archive.asc',
  '/usr/lib/systemd/system/cotal-package-update@.service', `/usr/lib/systemd/system/${timer}`,
  '/usr/share/polkit-1/rules.d/49-cotal-package-update.rules'];
// Each counted line is the daemon's own, matched by a fixed part of its text.
const journalLines = [
  ['generation changed', /installed CLI generation changed to /],
  ['activation deferred', / activation deferred: /],
  ['activation pending: waiting for seats', / activation pending: waiting for \d+ seat\(s\)/],
  ['activation pending: other reason', / activation pending: (?!waiting for \d+ seat\(s\))/],
  ['no verified native launch marker', /no verified native launch marker/],
  ['update still finishing', /this daemon's update is still finishing/],
  ['private runtime copy refused', /Private runtime copy refused/],
  ['hosted Managers retained', /restarting native service with hosted Managers retained/],
  ['stopping owned children', /stopping owned children for native service restart/],
  ['activated worker', /daemon: activated worker \S+ with machine connections retained/],
  ['adopted the seat', /: adopted the seat its previous manager left /],
];
// The journal is read per unit, so each counted line names where it came from.
const journalUnits = ['cotal-daemon.service', 'cotal-daemon-worker-*', 'cotal-manager-*'];

function ask(socket, body) {
  return new Promise(resolve => {
    const client = createConnection(socket);
    const id = randomUUID().replaceAll('-', '');
    let response = '';
    const finish = reply => { client.destroy(); resolve(reply); };
    client.setTimeout(15_000, () => finish(undefined));
    client.once('error', () => finish(undefined));
    client.once('close', () => finish(undefined));
    client.once('connect', () => client.write(`${JSON.stringify({ v: 1, id, ...body })}\n`));
    client.setEncoding('utf8').on('data', chunk => {
      response += chunk;
      const end = response.indexOf('\n');
      if (end !== -1) finish(parseJson(response.slice(0, end)));
    });
  });
}

async function hostedWorkflows(socket) {
  const reply = await ask(socket, { op: 'managers-prepare-restart', checkWorkflowsOnly: true });
  if (reply?.ok === true) return 'none';
  return reply?.error?.code === 'GENERATION_PENDING' ? 'active' : 'unread';
}

async function installedVersion(call) {
  const result = await call(...packaged.query);
  return version(packaged.installed(result)) ?? null;
}

/** The DNF the rpm worker requires (package-update's rpm_dnf): `dnf` resolves to dnf5 and reports a DNF5 version, or to dnf-3 from
 *  a package of 4.20 or newer. */
async function dnfVersion(call) {
  const resolved = await call('readlink', ['-f', '/usr/bin/dnf']);
  const binary = resolved.exit === 0 ? resolved.stdout.trim() : '';
  if (basename(binary) === 'dnf-3') {
    const { exit, stdout } = await call('rpm', ['-qf', '--queryformat', '%{VERSION}', binary]);
    const minor = exit === 0 ? /^4\.(\d+)\.\d+$/.exec(stdout.trim())?.[1] : undefined;
    return Number(minor) >= 20 ? `dnf-3 ${stdout.trim()}` : null;
  }
  if (basename(binary) !== 'dnf5') return null;
  const report = await call(binary, ['--version'], 30_000);
  const reported = report.exit === 0 ? /^dnf5 version (5\.\d+\.\d+\.\d+)$/.exec(report.stdout.split('\n', 1)[0])?.[1] : undefined;
  return reported ? `dnf5 ${reported}` : null;
}

function readReceipt(name) {
  try { return parseJson(readFileSync(join('/var/lib/cotal-package-update', name), 'utf8')); } catch { return undefined; }
}

function readReceiptText(name) {
  try { return readFileSync(join('/var/lib/cotal-package-update', name), 'utf8'); } catch { return ''; }
}

/** One systemd read. It is complete only when the call succeeded and named every property asked for. */
async function systemUnit(call, name, properties) {
  const result = await call('systemctl', ['show', name, ...properties.map(property => `--property=${property}`)]);
  const values = Object.fromEntries(result.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  return { ...values, complete: result.exit === 0 && !result.timeout && properties.every(property => property in values) };
}

// The stand-in seat is main's hosted consent seat (automatic-update-platform-baseline.mjs), which answers a request
// once with its lifecycle and loaded core. Before it starts its endpoint it waits for a release file, so a message sent
// before the install sits undelivered in its inbox across the install.
function installSeatConnector(root, env, sourceVersion) {
  const fixture = join(root, 'connector');
  mkdirSync(fixture, { mode: 0o700 });
  const release = join(root, 'seat-release');
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-package-update-fixture', version: sourceVersion, type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  const core = pathToFileURL(join(import.meta.dirname, '../packages/core/dist/index.js')).href;
  const seat = join(fixture, 'seat.mjs');
  const events = join(root, 'seat-events.json');
  // The bearer command's fixed failure texts, as an expression in the seat: the matching word, or null. Only the word is kept.
  const bearerMatch = `(${JSON.stringify(bearerFailures)}.find(([,prefix])=>text.startsWith(prefix))?.[0]??null)`;
  // Main's hosted consent seat, which also records, as counts only, each request it took and each reply it finished
  // sending. The record is replaced whole, so a reader never sees half of it.
  writeFileSync(seat, `import {CotalEndpoint,partsToText,historyReaderConsumer,calloutReaderId,HISTORY_READERS,dmDurable,dlvDurable,chatHistDurable,dmStream,dlvStream,chatStream,taskStream,taskDurable} from ${JSON.stringify(core)};import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';import {execFile} from 'node:child_process';import {setTimeout as delay} from 'node:timers/promises';const e=process.env;const loaded=JSON.parse(readFileSync(new URL('../package.json',${JSON.stringify(core)}),'utf8')).version;const record={received:{queued:0,later:0},replied:{queued:0,later:0},publishing:{queued:0,later:0},publishFailed:0,connection:{connections:0,disconnect:0,reconnect:0,reconnecting:0,error:0,other:0},connectionTypes:{ping:0,staleConnection:0,ldm:0,update:0,slowConsumer:0,forceReconnect:0,close:0,other:0},connectionOrder:{before:{},refusal:{},after:{}}};const readerConnections=[];const save=()=>{writeFileSync(${JSON.stringify(`${events}.new`)},JSON.stringify(record),{mode:0o600});renameSync(${JSON.stringify(`${events}.new`)},${JSON.stringify(events)});};save();process.on('uncaughtExceptionMonitor',(error,origin)=>{const text=String(error?.message??'');record.crash={origin,name:typeof error?.name==='string'?error.name:null,code:typeof error?.code==='string'?error.code:null,bearer:${bearerMatch},cause:typeof error?.cause?.name==='string'?error.cause.name:null,frame:(${seatCrashFrame.toString()})(error?.stack,${framePlacesSource}),caller:(${seatCrashFrame.toString()})(error?.stack,${callerPlacesSource}),message:(${requestMessageWord.toString()})(error),refusal:(()=>{const refusal=(${refusalWords.toString()})(error?.cause,${cotalRouteFamiliesSource});return refusal&&{...refusal,op:(${consumerOpWord.toString()})(error?.cause?.subject),stream:(${consumerStreamWord.toString()})(error?.cause?.subject,{dmStream,dlvStream,chatStream,taskStream},e.COTAL_SPACE),reader:(${readerNameWord.toString()})({family:refusal?.family,subject:error?.cause?.subject},readerConnections,{historyReaderConsumer,calloutReaderId,HISTORY_READERS,dmDurable,dlvDurable,chatHistDurable,taskDurable},{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,uid:e.COTAL_LIFECYCLE_UID,role:e.COTAL_ROLE||undefined})};})()};try{save();}catch{}});writeFileSync(${JSON.stringify(join(root, `${firstSeat}.pid`))},String(process.pid),{mode:0o600});while(!existsSync(${JSON.stringify(release)}))await delay(500);const cmd=JSON.parse(e.COTAL_BEARER_CMD);const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,stdout)=>error?reject(error):resolve(stdout.trim())));const ep=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,...(e.COTAL_ROLE?{role:e.COTAL_ROLE}:{}),kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:true,registerPresence:true,onConnection:nc=>{record.connection.connections++;save();void (async()=>{for(let i=0;i<200&&!nc.info;i++)await delay(50);if(nc.info)readerConnections.push({server_id:nc.info.server_id,client_id:nc.info.client_id});})().catch(()=>{});void (async()=>{const count=(${seatStatusCounter.toString()})(record.connection,record.connectionTypes,record.connectionOrder);for await(const s of nc.status()){count(s);save();}})().catch(()=>{});}});record.cardRole=e.COTAL_ROLE?(ep.card.role===e.COTAL_ROLE?"card role matches the spawn's":'mismatch'):(ep.card.role?'mismatch':'no role (bind skipped)');save();ep.on('error',console.error);ep.on('error',error=>{const name=typeof error?.name==='string'?error.name:'other';record.emitted??={};record.emitted[name]=(record.emitted[name]??0)+1;save();});ep.on('message',(message,delivery)=>{const text=partsToText(message.parts);if(!text.startsWith('upgrade-proof:')&&!text.startsWith('update-proof:')){delivery.ack();return;}const kind=text.startsWith(${JSON.stringify(queuedText)})?'queued':text.startsWith(${JSON.stringify(laterText)})?'later':undefined;if(kind){record.received[kind]++;record.publishing[kind]++;save();}void ep.unicast(message.from.id,text+':'+e.COTAL_LIFECYCLE_UID+':'+loaded,{replyTo:message.id}).then(()=>{if(kind){record.publishing[kind]--;record.replied[kind]++;save();}delivery.ack();},()=>{if(kind){record.publishing[kind]--;record.publishFailed++;save();}});});await ep.start().then(()=>{record.start='started';save();},error=>{record.start='start refused';try{save();}catch{}throw error;});setInterval(()=>{},1000);for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>ep.stop().finally(()=>process.exit(0)));`, { mode: 0o600 });
  const recorder = writeHostedSeatRecorder(fixture, seat);
  writeFileSync(join(fixture, 'index.js'), `import {registry} from '@cotal-ai/core';
registry.register({ kind: 'connector', name: ${JSON.stringify(harness)}, requires: ['node'],
  listModels: () => ({ source: 'package update fixture', models: [{ id: 'package-update-model' }] }),
  buildLaunch: o => ({ command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(recorder.launcher)}], env: {
    PATH: ${JSON.stringify(env.PATH)}, HOME: ${JSON.stringify(env.HOME)}, DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off',
    COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor,
    COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath, COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd),
    COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
    // The role the spawn was granted, as product connectors pass it (connector-opencode extension.ts :382).
    ...(o.role ? { COTAL_ROLE: o.role } : {}),
  } }),
});
`);
  return { fixture, release, events, exit: recorder.paths.exit };
}

async function reading(call, socket, space, lifecycle) {
  const [native, live, workers] = await Promise.all([
    call('systemctl', ['--user', 'show', unit, '--property=MainPID', '--property=ExecMainStartTimestampMonotonic']),
    readStatus(socket, 'status'),
    call('systemctl', ['--user', 'list-units', '--plain', '--no-legend', '--all', 'cotal-daemon-worker-*.service']),
  ]);
  const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  const manager = live.status?.managers?.find(row => row.space === space);
  return {
    service: { pid: pid(properties.MainPID), start: /^\d+$/.test(properties.ExecMainStartTimestampMonotonic ?? '') ? properties.ExecMainStartTimestampMonotonic : null },
    serviceVersion: version(live.status?.version), managerPresent: Boolean(manager), managerVersion: version(manager?.managerVersion),
    managerInstance: uid(manager?.instanceId), manager: processIdentity(pid(manager?.pid)) ?? null,
    seat: lifecycle ? seatWord(live.status, { space, name: firstSeat, lifecycle }) : 'none', generation: generationWord(live.status),
    workerUnits: workers.stdout.split('\n').filter(line => /^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service\s+loaded\s+active\s/.test(line)).length,
  };
}

function words(versions, before, now, withSeat) {
  const word = value => ({ source: 'old', target: 'new', other: 'other', unread: 'absent' })[versionWord(value, versions)];
  const managerAlive = processStillPresent(before.manager);
  const seatAlive = withSeat ? processStillPresent(before.seat) : null;
  return {
    service: word(now.serviceVersion),
    serviceRestarted: now.service.pid === null ? 'unknown' : now.service.pid !== before.service.pid || now.service.start !== before.service.start ? 'yes' : 'no',
    manager: !now.managerPresent ? 'absent' : now.managerVersion ? word(now.managerVersion) : 'unreported',
    managerRestarted: managerAlive === false || (now.managerInstance && now.managerInstance !== before.managerInstance) ? 'yes' : managerAlive ? 'no' : 'unknown',
    managerProcess: managerAlive === false ? 'new' : managerAlive ? 'same' : 'unread',
    managerInstance: !now.managerInstance ? 'unread' : now.managerInstance === before.managerInstance ? 'same' : 'new',
    seatLifecycle: withSeat ? now.seat : 'none', generation: now.generation,
    seatAlive: !withSeat ? 'none' : seatAlive === true ? 'yes' : seatAlive === false ? 'no' : 'unknown',
    // The seat's pid and start ticks against the pin taken before the move: the one identity a status without agents leaves.
    seatPin: !withSeat ? 'none' : seatPinWord(before.seat, before.seat ? processIdentity(before.seat.pid) : undefined),
    daemonPath: now.workerUnits > 0 ? 'worker' : 'plain',
  };
}

// One status-watch over the switch (switchWatch in the grade module). Each push is the service's own cached snapshot, mapped to
// the same words as a fixed reading; its seat pin is read when the push lands. Resolves once the first push arrived, so the
// move starts only with the watch open; a watch that never answers leaves the word unread.
async function openSwitchWatch(socket, { space, lifecycle, before, versions, movedAt }) {
  const watch = switchWatch(() => (movedAt() ?? Date.now()) / 1000);
  const client = createConnection(socket);
  const id = randomUUID().replaceAll('-', '');
  let buffer = '', first;
  const opened = new Promise(resolve => { first = resolve; });
  const word = value => ({ source: 'old', target: 'new', other: 'other', unread: 'absent' })[versionWord(value, versions)];
  const take = status => {
    const alive = processStillPresent(before.seat);
    watch.push({ at: Date.now() / 1000, service: word(version(status?.version)), generation: generationWord(status),
      seatLifecycle: seatWord(status, { space, name: firstSeat, lifecycle }), seatAlive: alive === true ? 'yes' : alive === false ? 'no' : 'unknown',
      seatPin: seatPinWord(before.seat, before.seat ? processIdentity(before.seat.pid) : undefined) });
  };
  client.once('connect', () => client.write(`${JSON.stringify({ v: 1, id, op: 'status-watch' })}\n`));
  client.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const reply = parseJson(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (reply?.id !== id || !reply.ok || reply.event !== 'status') continue;
      take(reply.result);
      first();
    }
    if (buffer.length > 4 * 1024 * 1024) client.destroy();
  });
  client.once('error', () => {});
  client.once('close', () => { watch.closed(); first(); });
  setTimeout(first, 30_000).unref();
  await opened;
  return { result: watch.result, stop: () => { watch.stop(); client.destroy(); } };
}

const line = (label, w) => `${label}: service ${w.service}, restarted ${w.serviceRestarted}; manager ${w.manager}, process ${w.managerProcess}, `
  + `instance ${w.managerInstance}; connector loaded ${w.connectorLoaded}, set on disk ${w.connectorSet}; seat lifecycle ${w.seatLifecycle}, `
  + `process ${w.seatAlive === 'yes' ? 'alive' : w.seatAlive === 'no' ? 'gone' : w.seatAlive}; generation waiting ${w.generation}; daemon path ${w.daemonPath}`;

async function shortenTimer(call) {
  // Only when the timer fires changes: systemd's own timer starts the unchanged unit, and the job never starts it.
  const dropIn = '/run/systemd/system/cotal-package-update.timer.d/proof.conf';
  const text = '[Timer]\nOnCalendar=\nOnActiveSec=30s\nRandomizedDelaySec=0\nAccuracySec=1s\n';
  await requireCall('write the timer drop-in', call('sudo', ['-n', 'sh', '-c', 'install -d -m 755 "${1%/*}" && printf %s "$2" > "$1" && chmod 644 "$1"', 'drop-in', dropIn, text]));
  await requireCall('reload systemd', call('sudo', ['-n', 'systemctl', 'daemon-reload']));
  await requireCall('restart the timer', call('sudo', ['-n', 'systemctl', 'restart', timer]));
}

async function move(route, call, say, context = {}) {
  if (route === 'timer') {
    const app = await call('pgrep', ['-x', 'cotal-desktop']);
    say(`app: ${app.exit === 1 ? 'closed' : 'open'}`);
    assertRehearsal(app.exit === 1, 'the timer route needs the app closed');
    const read = async () => {
      const [job, schedule] = [await systemUnit(call, scheduled, ['InvocationID', 'ActiveState', 'Result']), await systemUnit(call, timer, ['LastTriggerUSecMonotonic'])];
      return { ...job, LastTriggerUSecMonotonic: schedule.LastTriggerUSecMonotonic, complete: job.complete && schedule.complete };
    };
    const before = await read();
    await shortenTimer(call);
    const deadline = Date.now() + 1_900_000;
    // A read that never shows the ended job by the deadline is not observed; the last value read is never used instead.
    let after;
    do { after = await read(); if (timerFired(before, after)) break; await delay(1000); } while (Date.now() < deadline);
    const fired = timerFired(before, after);
    say(`timer fired: ${fired ? 'yes' : 'not observed'}; scheduled unit result: ${fired ? enumValue(after.Result, ['success', 'exit-code', 'timeout', 'signal', 'core-dump']) ?? 'unread' : 'unread'}`);
    // The run the timer started, by the scheduled unit's own invocation id; never another unit's.
    if (fired && /^[0-9a-f]{32}$/.test(after.InvocationID ?? '')) context.ownRun = after.InvocationID;
    return authorityWord({ route, timerFired: fired, jobStartedUnit: false });
  }
  context.noAgent = await noAgentStarts(call, say);
  // The app starts the install unit itself; the CLI is run as a person would run it and starts the unit it selects.
  const start = route === 'app'
    ? asRoot => call(asRoot ? 'sudo' : 'systemctl', [...(asRoot ? ['-n', 'systemctl'] : []), '--system', '--no-ask-password', 'start', installUnit], 1_900_000)
    : asRoot => asRoot ? call('sudo', ['-n', 'env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off', cli, 'update', '--self'], 1_900_000)
      : call(cli, ['update', '--self'], 1_900_000);
  const watch = await watchInvocation(call);
  const asUser = await start(false);
  // The CLI exits non-zero for a run that started and failed, so a unit run seen during its call also counts as started.
  const userCall = asUser.exit === 0 || (route === 'cli' && watch.seen()) ? 'started' : 'refused';
  say(`user call: ${userCall}`);
  if (route === 'app') say(`app start as the user: exit ${asUser.timeout ? 'unread' : exitWord(asUser)}`);
  if (route === 'cli') say(`cli as the user: ${cliResult(asUser, context.versions)}`);
  const asRoot = userCall === 'started' ? undefined : await start(true);
  if (route === 'cli' && asRoot) say(`cli as root: ${cliResult(asRoot, context.versions)}`);
  context.ownRun = await watch.stop();
  say(`own run: ${context.ownRun ? 'seen while the unit ran' : 'not seen'}`);
  if (userCall === 'started') return authorityWord({ route, userCall });
  say('polkit rule: not exercised (no local active session on a hosted runner)');
  return authorityWord({ route, userCall, rootCall: asRoot.exit === 0 ? 'started' : 'refused' });
}

const installUnit = 'cotal-package-update@install.service';

/**
 * The install unit's own invocation id, read while it runs. A oneshot instance can be unloaded once it ends, after which systemd
 * reports no id, so the id is read during the start rather than after it returns. Only an id that differs from the one before
 * the start, read while the unit was active, is this route's run.
 */
async function watchInvocation(call) {
  const read = () => systemUnit(call, installUnit, ['ActiveState', 'InvocationID']);
  const before = (await read()).InvocationID ?? '';
  let seen, stopped = false;
  const loop = (async () => {
    while (!stopped && !seen) {
      const unit = await read();
      if (unit.complete && ['activating', 'active', 'deactivating'].includes(unit.ActiveState)
        && /^[0-9a-f]{32}$/.test(unit.InvocationID ?? '') && unit.InvocationID !== before) seen = unit.InvocationID;
      else await delay(200);
    }
  })();
  return { seen: () => seen, stop: async () => { stopped = true; await loop; return seen; } };
}

const cliSentences = [
  [/^Cotal (\S+) is installed\.$/, 'installed'], [/^You are up to date\.$/, 'current'], [/^Cotal (\S+) is available\.$/, 'available'],
  [/^Cotal couldn\u2019t confirm whether the update finished\.$/, 'unconfirmed'],
];

/** The CLI's exit and its printed result line as closed words; its text never leaves the runner. */
const exitWord = result => Number.isSafeInteger(result.exit) ? result.exit : 'unread';

function cliResult(result, versions) {
  if (result.timeout) return 'exit unread, said unread';
  const lines = result.stdout.split('\n').map(text => text.trim()).filter(Boolean);
  const errors = (result.stderr ?? '').split('\n').map(text => text.trim()).filter(Boolean);
  const match = lines.length === 1 ? cliSentences.map(([pattern, word]) => [pattern.exec(lines[0]), word]).find(([found]) => found) : undefined;
  const value = match?.[0][1];
  const mark = value === undefined ? '' : value === versions.source ? ' N' : value === versions.target ? ' N+1' : ' other';
  // The counts say whether "nothing" means no output at all, or output that is not one known sentence.
  return `exit ${exitWord(result)}, said ${match ? `${match[1]}${mark}` : lines.length === 0 ? 'nothing' : 'other'}; stdout ${lines.length} lines, stderr ${errors.length} lines`;
}

/** Count the fixed lines per unit. A unit whose read failed is left out and named, never counted as zero. */
async function countJournal(call, since, say) {
  const counts = Object.fromEntries(journalLines.map(([name]) => [name, 0]));
  for (const pattern of journalUnits) {
    const result = await call('journalctl', ['--user', '--user-unit', pattern, '--since', `@${Math.floor(since / 1000)}`, '-o', 'cat', '--no-pager'], 60_000);
    if (result.exit !== 0 || result.truncated || result.timeout) { say(`journal ${pattern}: unread`); continue; }
    const text = result.stdout.split('\n');
    for (const [name, line] of journalLines) {
      const found = text.filter(row => line.test(row)).length;
      if (found) say(`journal ${pattern} ${name}: ${found}`);
      counts[name] += found;
    }
  }
  return counts;
}

/**
 * The hosted Manager's own log for this space, as the daemon keeps it (bin/daemon/manager-root.ts, manager-unit-log.ts), read on
 * the runner and reduced to counts. A rotated log that is absent is empty; one that exists and cannot be read is unread.
 */
function countManagerLog(cotalHome, space) {
  const file = join(cotalHome, 'daemon', `space.${Buffer.from(space, 'utf8').toString('hex')}`, 'manager', 'manager.log');
  const read = path => { try { return readFileSync(path, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? null : undefined; } };
  const current = read(file), rotated = read(`${file}.1`);
  const logs = { current: current ?? undefined, rotated };
  return { counts: managerLogCounts(logs), reapCauses: managerReapCauses(logs) };
}

/** The administrator install and the switch started as the runner's user with no polkit agent. Neither may change anything. */
async function noAgentStarts(call, say) {
  const marker = () => existsSync('/var/lib/cotal-package-update/automatic-off');
  const before = { installed: await installedVersion(call), off: marker() };
  // No --no-ask-password: the app drops it for these units, and a runner has no agent to ask.
  const install = await call('systemctl', ['--system', 'start', 'cotal-package-update@admin-install.service'], 120_000);
  const afterInstall = await installedVersion(call);
  const disable = await call('systemctl', ['--system', 'start', 'cotal-package-update@disable.service'], 120_000);
  const word = result => result.timeout ? 'unread' : result.exit === 0 ? 'started' : 'refused';
  const noAgent = { adminInstall: word(install), packageAfter: afterInstall === before.installed ? 'N' : afterInstall ? 'N+1' : 'unread',
    disable: word(disable), automaticOff: marker() === before.off ? 'unchanged' : 'changed' };
  say(`no polkit agent: administrator install ${noAgent.adminInstall}, package ${noAgent.packageAfter}; switch off ${noAgent.disable}, setting ${noAgent.automaticOff}`);
  return noAgent;
}

/** Collect every reply the seat sends to the participant from now on. */
function collectReplies(peer, seatId) {
  const replies = [];
  const hear = (message, delivery) => {
    if (message.from?.id === seatId && message.replyTo) replies.push({ replyTo: message.replyTo, text: (message.parts ?? []).filter(part => part.kind === 'text').map(part => part.text).join(' ') });
    delivery.ack();
  };
  peer.on('message', hear);
  return { replies, stop: () => peer.off('message', hear) };
}

async function queueMessage(peer, seat, say) {
  const listener = collectReplies(peer, seat.id);
  const id = (await peer.unicast(seat.id, queuedText)).id;
  await delay(5000);
  const beforeInstall = listener.replies.filter(reply => reply.replyTo === id).length;
  say(`queued message: sent before the install; replies before the install: ${beforeInstall}`);
  return { listener, id, beforeInstall };
}

function readOwned(file) {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
}

function readEvents(file) {
  try { return seatEvents(readFileSync(file, 'utf8')); } catch (error) { return error.code === 'ENOENT' ? seatEvents(undefined) : { state: 'partial' }; }
}

async function receiveQueued({ peer, seat, sent, connector, releasedAfterTarget, seatProcess, say }) {
  writeFileSync(connector.release, 'release', { mode: 0o600 });
  const mine = () => sent.listener.replies.filter(reply => reply.replyTo === sent.id).map(reply => reply.text);
  // Counted from the first receipt plus a fixed wait.
  if ((await waitFor(mine, texts => texts.length > 0, 60_000)).length > 0) await delay(replyWindowSeconds * 1000);
  const texts = mine();
  const seatProcessAtReply = seatProcess();
  // How the seat ended, by its launcher's record: only the fixed word, never the record's text.
  const seatExit = seatExitWord(readOwned(connector.exit));
  // One participant listener at a time: the queued count is taken before the later turn listens.
  sent.listener.stop();
  const answer = turnAnswer(texts, queuedText, seat.lifecycleUid);
  const later = await askSeat(peer, seat.id, laterText);
  const events = readEvents(connector.events);
  const laterWord = later.length === 1 ? (turnAnswer(later, laterText, seat.lifecycleUid).word === 'answered' ? 'answered' : 'other-lifecycle') : laterTurnWord(events, later.length);
  const queued = { beforeInstall: sent.beforeInstall, replies: texts.length, releasedAfterTarget, seatProcessAtReply, seatExit, windowSeconds: replyWindowSeconds,
    lifecycle: answer.word === 'answered' ? 'same' : answer.word === 'other-lifecycle' ? 'other' : texts.length === 0 ? 'none' : 'unread', later: laterWord };
  say(`queued message: replies ${queued.replies}, lifecycle ${queued.lifecycle}, seat process ${seatProcessAtReply}, seat exit ${seatExit}; a later turn: ${queued.later}, replies seen ${later.length}`);
  say(events.state === 'read'
    ? `seat record: received queued ${events.received.queued}, later ${events.received.later}; replied queued ${events.replied.queued}, later ${events.replied.later}; `
      + `publishing queued ${events.publishing.queued}, later ${events.publishing.later}; publish failed ${events.publishFailed}`
    : `seat record: ${events.state}`);
  return queued;
}

async function setUp({ route, versions, root, project, env, call, invoke, say, setStage, socket, participant }) {
  setStage('check unused user unit');
  const initial = await requireCall('read unit load state', call('systemctl', ['--user', 'show', unit, '--property=LoadState']));
  assertRehearsal(/^LoadState=not-found$/m.test(initial.stdout), 'the proof requires an unused user unit');
  if (format === 'rpm') {
    setStage('check dnf');
    const dnf = await dnfVersion(call);
    say(`dnf: ${dnf ?? 'not supported'}`);
    assertRehearsal(dnf, 'the updater does not support this dnf');
  }
  setStage('install N');
  const packages = join(process.env.RUNNER_TEMP, 'proof/packages');
  await requireCall('install N', call('sudo', ['-n', 'env', 'DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off', ...packaged.install(join(packages, packaged.file(versions.source)))], 300_000));
  const installedBefore = await installedVersion(call);
  say(`package before: ${installedBefore === versions.source ? 'N' : 'other'}`);
  const missing = updaterFiles().filter(file => !existsSync(file));
  say(`updater files: ${missing.length === 0 ? 'present' : `${missing.length} missing`}`);
  assertRehearsal(installedBefore === versions.source && missing.length === 0, 'N or its updater files are not installed');
  // apt runs the hook as root before dpkg. The check reads the path itself, never followed: a regular file, uid 0, gid 0, mode
  // 0644. Then every folder from its parent up to / must be a real folder, not a symlink, owned by uid 0, with no group or other
  // write bit, since a user who can write a folder above the hook can rename it away and put another in its place. Anything else
  // is refused. Controls: a symlink to the real hook in this proof's own folder, and a root-owned 0644 copy in a root-owned 0777
  // folder, whose own file reading is printed beside it, so its refusal can only come from the folder walk. That folder is under
  // /var/lib, not the proof's temp folder: /tmp is writable by every user, so a copy there would be refused because of /tmp, not
  // because of its own folder.
  const fileReading = path => {
    const hook = lstatSync(path);
    if (!hook.isFile()) return 'refused';
    return hook.uid === 0 && hook.gid === 0 && (hook.mode & 0o7777) === 0o644 ? 'root:root 644' : 'other';
  };
  const folderReading = path => {
    for (let folder = dirname(path); ; folder = dirname(folder)) {
      const entry = lstatSync(folder);
      if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return 'refused';
      if (folder === '/') return 'root-only';
    }
  };
  // The whole check: the file, then its folders.
  const hookReading = path => {
    const file = fileReading(path);
    return file === 'root:root 644' && folderReading(path) === 'root-only' ? file : file === 'other' ? 'other' : 'refused';
  };
  const hookLink = join(root, 'hook-link');
  symlinkSync(hookFile, hookLink);
  const controlFolder = '/var/lib/cotal-proof-hook-control';
  // mkdir without -p: a folder already there is refused, never reused.
  await requireCall('make the hook control folder', call('sudo', ['-n', 'mkdir', '--', controlFolder]));
  let hookCopy, hookWritable;
  try {
    await requireCall('open the hook control folder', call('sudo', ['-n', 'chmod', '0777', '--', controlFolder]));
    await requireCall('copy the hook into the control folder', call('sudo', ['-n', 'install', '-o', 'root', '-g', 'root', '-m', '644', '--', hookFile, join(controlFolder, 'package-update-pre-invoke')]));
    hookCopy = fileReading(join(controlFolder, 'package-update-pre-invoke'));
    hookWritable = hookReading(join(controlFolder, 'package-update-pre-invoke'));
  } finally {
    await call('sudo', ['-n', 'rm', '-rf', '--', controlFolder]);
  }
  // Read after the finally, so a removal that failed shows without masking an earlier error.
  const controlRemoved = !existsSync(controlFolder);
  const hookReal = fileReading(hookFile), parents = folderReading(hookFile), hookLinked = hookReading(hookLink);
  say(`hook file: real=${hookReal} parents=${parents} symlink=${hookLinked} copy=${hookCopy} writable_parent=${hookWritable} control_removed=${controlRemoved ? 1 : 0}`);
  assertRehearsal(hookReading(hookFile) === 'root:root 644' && hookReal === 'root:root 644' && parents === 'root-only' && hookLinked === 'refused' &&
    hookCopy === 'root:root 644' && hookWritable === 'refused' && controlRemoved,
    'the install hook is not a root:root 0644 file in root-only folders, or the check follows a symlink or accepts a writable folder, or the control folder was not removed');
  // The route moves the package; a timer run during the setup would move it too early.
  await requireCall('stop the updater timer', call('sudo', ['-n', 'systemctl', 'stop', timer]));
  setStage('serve the loopback repository');
  participant.server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', join(process.env.RUNNER_TEMP, 'proof/repository')], { stdio: 'ignore' });
  const served = await waitFor(() => fetch(`http://127.0.0.1:${port}/${packaged.served}`).then(response => response.ok, () => false), Boolean, 20_000);
  assertRehearsal(served, 'the loopback repository did not answer');
  setStage('prepare loopback participant');
  const fixtureReport = {};
  participant.close = await prepareUpdateParticipant({ env, project, cotalHome: env.COTAL_HOME, report: fixtureReport, label: 'package-update-proof',
    ...(route === 'timer' ? { observeHostedManager: (_reader, messaging) => { participant.peer = messaging; } } : {}) });
  const { space } = fixtureReport.participant;
  assert.match(space, /^[A-Za-z0-9_-]{1,64}$/);
  setStage('register fixture connector');
  const connector = installSeatConnector(root, env, versions.source);
  await requireCall('register fixture connector', invoke(['ext', 'add', connector.fixture]));
  await requireCall('disable telemetry in the service profile', invoke(['telemetry', 'off', '--json']));
  setStage('plan desktop native unit');
  const plan = parseJson((await requireCall('plan desktop native unit', invoke(['daemon', 'install', '--dry-run', '--json']))).stdout)?.result;
  assertRehearsal(plan?.unit === unit && plan.state === 'would-install', 'unexpected desktop unit plan');
  mkdirSync(`${plan.unitPath}.d`, { mode: 0o700, recursive: true });
  writeFileSync(join(`${plan.unitPath}.d`, 'proof.conf'), '[Service]\nEnvironment=DO_NOT_TRACK=1 COTAL_TELEMETRY=off\n', { flag: 'wx' });
  setStage('install desktop native unit');
  const installed = await desktopRequest(call, { op: 'install' });
  if (installed.command.exit !== 0 || installed.command.timeout || installed.reply?.ok !== true) throw commandFailure('desktop bridge install request', installed.command);
  setStage('start hosted Manager');
  const setup = parseJson((await requireCall('start hosted Manager', invoke(hostedManagerCommand(space)))).stdout)?.result;
  const instanceId = uid(setup?.manager?.instanceId);
  assertRehearsal(setup?.manager?.state === 'answering' && instanceId, 'the hosted Manager did not answer');
  if (route !== 'timer') return { space, connector };
  assertRehearsal(participant.peer, 'the participant gave no messaging peer');
  setStage('start the stand-in seat, not yet pulling');
  await requireCall('start the stand-in seat', invoke(['spawn', '--harness', harness, '--on', instanceId, '--name', firstSeat, '--detach', '--no-events', '--space', space, '--json']));
  const listed = observed => observed.status?.agents?.find(row => row.space === space)?.agents?.find(row => row.name === firstSeat && row.state === 'running');
  const found = listed(await waitFor(() => readStatus(socket, 'status'), listed, 60_000));
  assertRehearsal(found?.id && uid(found.lifecycleUid), 'the stand-in seat is not listed as running');
  assertRehearsal(await waitFor(() => readPid(join(root, `${firstSeat}.pid`)), Boolean, 60_000), 'the stand-in seat did not start');
  return { space, connector, seat: { id: found.id, lifecycleUid: found.lifecycleUid } };
}

/**
 * The install as the worker recorded it: the run last-installed.json names, and whether that run is the one this route
 * started. `ownRun` is the invocation id the route saw, or undefined when the route does not know it.
 */
function readRunRecord(versions, ownRun) {
  const mark = value => value === versions.source ? 'N' : value === versions.target ? 'N+1' : value ? 'other' : 'unread';
  const exists = name => existsSync(join('/var/lib/cotal-package-update', name));
  const pointer = readReceipt('last-installed.json');
  const named = pointer?.kind === 'cotal-linux-package-update-pointer' && pointer.schema === 1 && /^[0-9a-f]{32}$/.test(pointer.run ?? '') ? pointer.run : undefined;
  const lastInstalled = !exists('last-installed.json') ? 'absent' : !named ? 'unreadable' : ownRun && named === ownRun ? 'this-run' : ownRun ? 'other' : 'unread';
  const run = named ? readReceipt(`runs/${named}.json`) : undefined;
  return {
    lastInstalled,
    runOutcome: enumValue(run?.outcome, ['none', 'newer-available', 'installed', 'refused', 'failed', 'interrupted']) ?? 'unread',
    runBefore: mark(run?.installedBefore), runAfter: mark(run?.installedAfter),
  };
}

async function readInstall(call, versions, say, ownRun) {
  const mark = value => value === versions.source ? 'N' : value === versions.target ? 'N+1' : value ? 'other' : 'unread';
  const receipt = readReceipt('receipt.json');
  const applied = readReceipt('applied.json');
  const install = {
    packageAfter: mark(await installedVersion(call)), ...readRunRecord(versions, ownRun),
    receiptPhase: enumValue(receipt?.phase, ['installing', 'installed', 'failed']) ?? 'unread',
    receiptFrom: mark(receipt?.from), receiptTo: mark(receipt?.target),
    applied: !applied ? 'absent' : JSON.stringify(applied) === JSON.stringify(receipt) ? 'equal to the receipt' : 'different',
  };
  say(`package after: ${install.packageAfter}`);
  say(`run record: outcome ${install.runOutcome}, before ${install.runBefore}, after ${install.runAfter}, last installed ${install.lastInstalled}`);
  say(`receipt: phase ${install.receiptPhase}, reason ${receiptReasonWord(readReceiptText('receipt.json'))}, from ${install.receiptFrom}, to ${install.receiptTo}`);
  say(`applied record: ${install.applied}`);
  return install;
}

async function prove(context) {
  const { route, versions, env, call, invoke, say, setStage } = context;
  const socket = join(env.XDG_RUNTIME_DIR, 'cotal/daemon.sock');
  const participant = {};
  let sent;
  try {
    const { space, connector, seat } = await setUp({ ...context, socket, participant });
    const withSeat = route === 'timer';
    if (withSeat) {
      setStage('queue one message to the seat before the install');
      sent = await queueMessage(participant.peer, seat, say);
    }
    setStage('read hosted workflows');
    const workflows = await hostedWorkflows(socket);
    say(`hosted workflows: ${workflows}`);
    assertRehearsal(workflows !== 'active', 'a hosted workflow would hold the move by design');
    setStage('read before');
    const lifecycle = seat?.lifecycleUid;
    const before = await reading(call, socket, space, lifecycle);
    before.seat = withSeat ? processIdentity(readPid(join(context.root, `${firstSeat}.pid`))) ?? null : null;
    assertRehearsal(before.serviceVersion === versions.source && before.service.pid && before.managerPresent, 'the service or Manager baseline is unavailable');
    // Opened before the move, so the timer cannot fire before the watch is listening.
    let movedAt;
    const switchSeen = await openSwitchWatch(socket, { space, lifecycle, before, versions, movedAt: () => movedAt });
    setStage(`move N to N+1 by the ${route} route`);
    const since = Date.now();
    const moved = {};
    const authority = await move(route, call, say, Object.assign(moved, { versions }));
    say(`first-hop authority: ${authority}`);
    movedAt = Date.now();
    const install = await readInstall(call, versions, say, moved.ownRun);
    setStage('read after the move');
    const config = join(env.XDG_CONFIG_HOME, 'cotal');
    const connectorSet = async () => {
      try {
        const seeded = (await observedExtensions({ config, run: invoke })).extensions.filter(entry => entry.source === 'seeded').map(entry => versionWord(entry.version, versions));
        return seeded.length === 0 ? 'unread' : new Set(seeded).size > 1 ? 'mixed' : ({ source: 'old', target: 'new' })[seeded[0]] ?? 'other';
      } catch { return 'unread'; }
    };
    const rows = [];
    for (const seconds of readingTimes) {
      await delay(Math.max(0, movedAt + seconds * 1000 - Date.now()));
      // The stand-in loads its core from the job's checkout, which no package install changes, so it reads N.
      const w = { ...words(versions, before, await reading(call, socket, space, lifecycle), withSeat), connectorLoaded: withSeat ? 'old' : 'none', connectorSet: await connectorSet() };
      rows.push({ at: seconds, ...w });
      say(line(`at ${seconds} s`, w));
    }
    // The fixed grid ends at 300 s, past the switch; the watch's held word needs its last push on N+1 with nothing waiting.
    switchSeen.stop();
    let queued = null;
    if (withSeat) {
      setStage('release the seat and count the queued message');
      const last = rows.at(-1);
      const seatProcess = () => { const alive = processStillPresent(before.seat); return alive === true ? 'alive' : alive === false ? 'gone' : 'unread'; };
      queued = await receiveQueued({ peer: participant.peer, seat, sent, connector, releasedAfterTarget: last?.service === 'new' && last?.manager === 'new', seatProcess, say });
    }
    setStage('count the daemon journal');
    const journal = await countJournal(call, since, say);
    const { counts: managerLog, reapCauses } = countManagerLog(env.COTAL_HOME, space);
    // Read after the later turn, so a crash at any point up to now is in the seat's record.
    const faults = withSeat ? seatFaults(readOwned(connector.events)) : undefined;
    say('branch 2 (activation blocked): not observable from the log');
    const graded = gradeReceipt({ route, authority, install, rows, queued, journal, managerLog, ...(withSeat ? { reapCauses, seatFaults: faults, watch: switchSeen.result() } : {}), ...(moved.noAgent ? { noAgent: moved.noAgent } : {}) });
    for (const text of graded) say(text);
    if (receiptFails(graded)) process.exitCode = 1;
  } finally {
    sent?.listener.stop();
    participant.server?.kill();
    await participant.close?.();
  }
}

async function main() {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && process.arch === 'x64' && process.getuid() > 0, 'use only the disposable hosted Linux dispatch');
  assert(process.env.DO_NOT_TRACK === '1' && process.env.COTAL_TELEMETRY === 'off');
  const route = enumValue(process.env.PROOF_ROUTE, routes);
  const versions = { source: version(process.env.PROOF_SOURCE), target: version(process.env.PROOF_TARGET) };
  assert(route && versions.source && versions.target && versions.source !== versions.target, 'select a route and the two versions');
  assert(format, 'select the package format');
  const output = join(process.env.RUNNER_TEMP, 'package-update-evidence');
  mkdirSync(output, { mode: 0o700, recursive: true });
  const receipt = join(output, 'receipt.md');
  writeFileSync(receipt, '', { mode: 0o600 });
  const say = text => { appendFileSync(receipt, `- ${text}\n`); console.log(text); };
  let stage = 'initialize the proof';
  const setStage = name => { stage = name; };
  say(`route ${route}`);
  say(`format ${format}`);
  try {
    const root = mkdtempSync('/tmp/cotal-update-proof-');
    const project = join(root, 'project');
    const env = { ...process.env, COTAL_HOME: join(process.env.HOME, '.cotal'), XDG_CONFIG_HOME: join(process.env.HOME, '.config'), TMPDIR: root };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    mkdirSync(join(project, '.cotal'), { mode: 0o700, recursive: true });
    const call = async (file, argv, timeoutMs = 20_000) => ({ ...await runDiagnosticCommand(file, argv, { cwd: project, env, timeoutMs }), program: basename(file) });
    await prove({ route, versions, root, project, env, call, invoke: argv => call(cli, argv, 175_000), say, setStage });
  } catch (error) {
    // Only fixed stage labels and typed codes leave the runner; exception text and process output do not.
    const command = error instanceof RehearsalCommandError ? error.command : undefined;
    say(`stopped at: ${stage}`);
    say(`error: ${command?.errorName ?? enumValue(error?.name, errorNames) ?? 'Error'}, code ${enumValue(error?.code, errorCodes) ?? command?.code ?? 'none'}`
      + (error instanceof RehearsalCommandError ? `, reason ${error.message}` : ''));
    process.exitCode = 1;
  }
}

await main();
