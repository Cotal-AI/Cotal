import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const version = '0.197.1';
const root = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP, 'app-request-')));
const home = join(root, 'home');
const daemonHome = join(root, 'daemon');
const prefix = join(root, 'npm');
const output = join(process.env.RUNNER_TEMP, 'app-request-timing.json');
const report = { version, platform: process.platform, node: process.version, samples: {}, warmup: {}, result: 'pending' };
const save = () => writeFileSync(output, JSON.stringify(report, null, 2));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('COTAL_')));
Object.assign(env, { DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off', COTAL_HOME: home, XDG_CONFIG_HOME: join(root, 'config'), npm_config_cache: join(root, 'cache') });
for (const dir of [home, daemonHome, prefix, env.XDG_CONFIG_HOME]) mkdirSync(dir, { mode: 0o700 });
const execute = promisify(execFile);
const run = (file, args, options = {}) => execute(file, args, { env, cwd: root, windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options });
const npmCandidates = [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
const npm = npmCandidates.find(existsSync);
assert.ok(npm, 'The setup-node installation must include npm');
const packageRoot = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'cotal-ai');
const cli = join(packageRoot, 'dist', 'cotal.js');
const args = ['daemon', 'desktop', '--daemon-home', daemonHome];
const runtimeUrl = pathToFileURL(join(packageRoot, 'dist', 'daemon') + '/').href;

function request(body) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let firstByte, resultAt, result;
    let partial = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Desktop request timed out')); }, 150_000);
    child.stdout.on('data', bytes => {
      firstByte ??= performance.now();
      partial += bytes.toString('utf8');
      if (partial.length > 256 * 1024) { child.kill(); reject(new Error('Desktop frame exceeded timing limit')); return; }
      let newline;
      while ((newline = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, newline);
        partial = partial.slice(newline + 1);
        try {
          const frame = JSON.parse(line);
          if (frame.event === 'result') { resultAt = performance.now(); result = frame; }
        } catch (error) { child.kill(); reject(error); }
      }
    });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString('utf8')).slice(-2000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !result || firstByte === undefined || resultAt === undefined) { reject(new Error(`Bridge exited ${code}: ${stderr}`)); return; }
      resolve({ firstByteMs: firstByte - started, firstByteToResultMs: resultAt - firstByte, resultToExitMs: performance.now() - resultAt, totalMs: performance.now() - started, result });
    });
    child.stdin.on('error', reject);
    // The app writes one newline-delimited request and leaves stdin open until the helper exits.
    child.stdin.write(JSON.stringify(body) + '\n');
  });
}

function summary(samples, field) {
  const sorted = samples.map(sample => sample[field]).sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(q => Math.round(sorted[Math.ceil(q * sorted.length) - 1] * 10) / 10);
}
function observe(body, frame) {
  assert.equal(frame.v, 1);
  assert.equal(frame.ok, true, JSON.stringify(frame.error));
  if (body.op === 'status') {
    assert.equal(frame.result.state, 'ready');
    assert.equal(frame.result.version, version);
    return { state: frame.result.state, version: frame.result.version, managers: frame.result.managers?.length ?? 0, account: frame.result.account?.mode };
  }
  if (body.op === 'spaces') {
    assert.ok(Array.isArray(frame.result.spaces));
    return { spaces: frame.result.spaces.length };
  }
  assert.equal(frame.result.space, body.space);
  return { state: frame.result.state };
}

async function measureCommand(label, argv) {
  const samples = [];
  await run(process.execPath, argv);
  for (let i = 0; i < 30; i++) {
    const started = performance.now();
    await run(process.execPath, argv);
    samples.push({ totalMs: performance.now() - started });
  }
  report.samples[label] = samples;
}

// The released CLI bridge reads exactly one request. Instead, import its released stock
// client in one process and repeatedly use its authenticated socket functions. No product
// code or peer verification is replaced. This measures a warm client with fresh sockets.
const warmClient = (runtimeUrl, entry, statusOnly = false) => `
import { randomUUID } from 'node:crypto';
// Match the CLI entry identity used by the bridge's native ownership comparison.
const { queryDaemon, openVerified, readLine } = await import(new URL('client.js', ${JSON.stringify(runtimeUrl)}));
const { daemonPathsFor } = await import(new URL('endpoint.js', ${JSON.stringify(runtimeUrl)}));
const { runDesktopBridge } = await import(new URL('desktop.js', ${JSON.stringify(runtimeUrl)}));
const { Readable, Writable } = await import('node:stream');
process.argv[1]=${JSON.stringify(entry)};
// The probe was launched with -e, not with the CLI's durable invocation. The native
// identity reader rejects transient loader options, so use the real entry's empty options.
process.execArgv=[];
const paths = daemonPathsFor(${JSON.stringify(daemonHome)});
const { installedDaemonIdentity } = await import(new URL('install.js', ${JSON.stringify(runtimeUrl)}));
const responses = {};
for (const body of ${JSON.stringify(statusOnly ? [{op:'status'}] : [{op:'status'},{op:'spaces',refresh:false},{op:'service-status',space:'timing-unregistered'}])}) {
  for (const lane of ${JSON.stringify(statusOnly ? ['bridge'] : ['socket','bridge'])}) {
    const samples = responses[lane+'-'+body.op] = [];
    for (let i=-1;i<30;i++) {
      const start=performance.now();
      let frame;
      if (lane==='socket') {
        if (body.op==='status') frame=await queryDaemon({paths});
        else {
          const socket=await openVerified({paths});
          try {
            const id=randomUUID();
            socket.write(JSON.stringify({v:1,id,...body})+'\\n');
            frame=JSON.parse(await readLine(socket,20000));
            if(frame.id!==id) throw new Error('Mismatched response');
          } finally { socket.destroy(); }
        }
      } else {
        let output='';
        await runDesktopBridge({version:${JSON.stringify(version)},resolveTarget:()=>({paths,home:${JSON.stringify(daemonHome)}}),input:Readable.from([JSON.stringify(body)+'\\n']),output:new Writable({write(chunk,encoding,done){output+=chunk;done();}})});
        frame=JSON.parse(output.trim());
      }
      if(!frame.ok) throw new Error(JSON.stringify(frame.error));
      if(i>=0) samples.push({totalMs:performance.now()-start, ...(body.op==='status' ? {observation:{owner:frame.result.recovery?.owner?.kind??'same-or-unavailable',version:frame.result.version}} : {})});
    }
  }
}
if (${JSON.stringify(statusOnly)}) {
  try { const value=installedDaemonIdentity(paths,${JSON.stringify(daemonHome)}); process.stdout.write('COTAL_TIMING_IDENTITY '+JSON.stringify({same:value.same})+'\\n'); }
  catch(error) { process.stdout.write('COTAL_TIMING_IDENTITY '+JSON.stringify({error:error.message})+'\\n'); }
}
process.stdout.write('COTAL_TIMING_RESULT '+JSON.stringify(responses)+'\\n');
`;

async function warmSamples(label, source) {
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', source]);
    const identity = stdout.split(/\r?\n/).find(value => value.startsWith('COTAL_TIMING_IDENTITY '));
    if (identity) {
      report.checkoutIdentity = JSON.parse(identity.slice('COTAL_TIMING_IDENTITY '.length));
      console.log('Checkout identity observation:', JSON.stringify(report.checkoutIdentity));
    }
    const line = stdout.split(/\r?\n/).findLast(value => value.startsWith('COTAL_TIMING_RESULT '));
    if (!line) throw new Error(`No timing result: ${stdout.slice(0, 300)}`);
    const result = JSON.parse(line.slice('COTAL_TIMING_RESULT '.length));
    assert.ok(result && Object.values(result).every(samples => Array.isArray(samples) && samples.length === 30));
    return result;
  } catch (error) {
    report.measurementFailures ??= {};
    report.measurementFailures[label] = error.message;
    console.log(`${label} measurement failed: ${error.message}`);
    return undefined;
  }
}

let installed = false;
try {
  await run(process.execPath, [npm, 'install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', `cotal-ai@${version}`]);
  assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, version);
  if (process.platform === 'win32') {
    const user = (await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'])).stdout.trim().split(',').at(-1).replaceAll('"', '');
    assert.match(user, /^S-1-[\d-]+$/);
    await run('icacls.exe', [daemonHome, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  }
  await run(process.execPath, [cli, 'daemon', 'install', '--daemon-home', daemonHome, '--json']);
  installed = true;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const ready = await request({ op: 'status' });
    if (ready.result.ok && ready.result.result?.state === 'ready') { report.firstReadyMs = ready.totalMs; break; }
    if (Date.now() >= deadline) throw new Error('Installed background service did not answer');
    await delay(500);
  }
  for (const body of [{ op: 'status' }, { op: 'spaces', refresh: false }, { op: 'service-status', space: 'timing-unregistered' }]) {
    const warm = await request(body);
    report.warmup[body.op] = warm.totalMs;
    const samples = report.samples[body.op] = [];
    for (let i = 0; i < 30; i++) {
      const { result, ...timings } = await request(body);
      samples.push({ ...timings, observation: observe(body, result) });
      save();
    }
  }
  await measureCommand('bare-node', ['-e', '0']);
  await measureCommand('cli-version', [cli, '--version']);
  const warm = await warmSamples('released-warm', warmClient(runtimeUrl, cli));
  if (warm) Object.assign(report.samples, warm);
  if (process.env.APP_REQUEST_CHECKOUT === 'true') {
    const checkoutUrl = pathToFileURL(resolve('bin/dist/daemon') + '/').href;
    const candidate = await warmSamples('checkout-warm', warmClient(checkoutUrl, resolve('bin/dist/cotal.js'), true));
    if (candidate) report.samples['checkout-bridge-status'] = candidate['bridge-status'];
    report.checkoutNote = 'Same released daemon and native receipt; the checkout bridge is a different installation.';
  }
  const fixture = `
    const { recordMesh }=await import('@cotal-ai/workspace');
    recordMesh({space:'timing-registered',server:'nats://127.0.0.1:1',root:${JSON.stringify(root)},mode:'user',origin:'manual',ts:new Date().toISOString(),userAuth:{provider:'cotal',remote:true,idp:{url:'https://example.invalid',issuer:'https://example.invalid',audience:'https://example.invalid'},endpoints:{url:'https://example.invalid'}}});
  `;
  try {
    await run(process.execPath, ['--input-type=module', '-e', fixture], { cwd: packageRoot, env: { ...env, COTAL_HOME: daemonHome } });
    const registered = await request({ op: 'spaces', refresh: false });
    assert.ok(registered.result.ok && registered.result.result.spaces.some(space => space.space === 'timing-registered'), 'Registered fixture must be visible to service');
    const samples = report.samples['status-registered-signed-out'] = [];
    for (let i = 0; i < 30; i++) {
      const { result, ...timings } = await request({ op: 'status' });
      samples.push({ ...timings, observation: observe({ op: 'status' }, result) });
    }
    report.registeredFixture = 'confirmed';
  } catch (error) { report.registeredFixture = `unavailable: ${error.message}`; }
  const table = Object.entries(report.samples).filter(([, samples]) => samples.length).map(([op, samples]) => ({ op, count: samples.length, 'start→first p50/p95/max ms': samples[0].firstByteMs === undefined ? '-' : summary(samples, 'firstByteMs').join('/'), 'first→result p50/p95/max ms': samples[0].firstByteToResultMs === undefined ? '-' : summary(samples, 'firstByteToResultMs').join('/'), 'result→exit p50/p95/max ms': samples[0].resultToExitMs === undefined ? '-' : summary(samples, 'resultToExitMs').join('/'), 'total p50/p95/max ms': summary(samples, 'totalMs').join('/'), result: JSON.stringify(samples[0].observation) }));
  console.log(`${process.platform}: released ${version}, one fresh process per request, no GUI`);
  console.table(table);
  report.table = table;
  if (process.env.APP_REQUEST_CHECKOUT === 'true') {
    assert.ok(report.samples['bridge-status'] && report.samples['checkout-bridge-status'], 'Both paired Windows warm measurements are required');
    assert.equal(report.samples['checkout-bridge-status'][0].observation.owner, 'cli', 'Checkout bridge must identify the released service as another installation');
  }
  report.result = 'passed';
} catch (error) {
  report.result = 'failed';
  report.error = error.message;
  throw error;
} finally {
  try {
    if (installed || existsSync(join(daemonHome, 'service-unit.json'))) await run(process.execPath, [cli, 'daemon', 'uninstall', '--daemon-home', daemonHome, '--yes', '--json']);
    report.cleanup = 'confirmed';
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) { report.cleanup = error.message; throw error; }
  finally { save(); }
}
