import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { modelServer } from './released-agent-model.mjs';
import { ubuntuWindow } from './released-ubuntu-window.mjs';
import { agentProcesses, packageUpdate } from './released-signed-in-update.mjs';

const version = process.argv[3] ?? '0.249.2', space = 'rocket-trial';
const windows = process.platform === 'win32';
const update = process.argv[5] === 'signed-in-update';
const rpm = update && process.argv[4] === 'fedora';
const system = windows ? 'windows' : rpm ? 'fedora' : 'ubuntu';
const appName = process.argv[2] ?? 'claude';
const codex = appName === 'codex';
const title = codex ? 'Codex' : 'Claude Code';
const agent = `onboarding_${appName}`;
const hostPort = 18080, hostAddress = `http://127.0.0.1:${hostPort}`;
const markers = { persona: 'onboarding prompt', dm: 'Onboarding direct message', reply: 'Onboarding reply received' };
const execute = promisify(execFile);
const results = new Map();
const labels = ['download-done', 'installer-ended', 'window-there', 'first-words', 'sign-in', 'turn-on-space', `install-${appName}`,
  'cancel-agent-sign-in', 'start-signed-out', 'start-agent', 'first-reply'];
if (update) labels.push('update-source', 'update-offer', 'install-update', 'reopen-updated-window', 'dismiss-update-line', 'space-after-update', 'same-agent', 'second-reply');
let page, host, model, artifacts, launched, answeredAt, closeWindow, bridgeText, actualVersion = 'unverified';
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|ANTHROPIC_|OPENAI_|CODEX_HOME$|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CONFIG_DIR$)/i.test(name)));
const need = (condition, message) => { if (!condition) throw new Error(message); };
const seconds = ms => (ms / 1000).toFixed(2);
const ask = async (name, code) => {
  const url = new URL(`/__trial/${name}`, hostAddress);
  if (code !== undefined) url.searchParams.set('code', code);
  const reply = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  need(reply.ok, 'The fixture host did not answer.');
  return reply.json();
};
async function until(observe, ms, message) {
  const deadline = Date.now() + ms;
  do {
    const answer = await observe();
    if (answer) return answer;
    await delay(350);
  } while (Date.now() < deadline);
  throw fail(message);
}
const safeText = text => text.replace(/TRIAL-\d+/g, '[sign-in code]').replace(/https?:\/\/[^\s]+/g, '[address]');
const startReason = reply => safeText(String(reply.error?.message ?? reply.error?.cause?.message ?? reply.result?.reason ?? '(no refusal text)'))
  .replace(/\s+/g, ' ').slice(0, 400);
async function windowText() {
  if (!page) return bridgeText ?? '(no app window)';
  const text = await page.locator('main').innerText({ timeout: 1_500 }).catch(() => '');
  return safeText(text).trim() || '(no window text)';
}
async function step(label, available, action, unavailableReason) {
  const from = Date.now();
  let state = available ? 'PASS' : 'NOT RUN', detail = available ? '' : unavailableReason ?? 'prerequisite did not complete';
  if (available) {
    try { detail = await action() ?? ''; }
    catch (error) { state = 'FAIL'; detail = error.trial ?? (error.code === 'ETIMEDOUT' || error.killed ? 'time limit reached' : 'operation failed'); }
  }
  const elapsed = available ? Date.now() - from : 0;
  results.set(label, !available && unavailableReason ? 'expected-not-run' : state);
  const text = await windowText();
  if (state === 'FAIL' && artifacts) {
    writeFileSync(join(artifacts, `${label}.txt`), `${detail}\n${text}\n`);
    await page?.screenshot({ path: join(artifacts, `${label}.png`), timeout: 4_000 }).catch(() => {});
  }
  console.log(`${state} ${label} ${seconds(elapsed)}s ${detail} | ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  return state === 'PASS';
}
const fail = trial => Object.assign(new Error(trial), { trial });
const check = (condition, trial) => { if (!condition) throw fail(trial); };
const click = (locator, ms = 10_000) => locator.click({ timeout: ms });
const row = name => page.locator(`li[data-row="${name}"]`).first();

async function signIn() {
  const before = await ask('state');
  const another = page.getByRole('button', { name: 'Use another server' });
  if (await another.count()) await click(another);
  else {
    await click(page.locator('#view-settings'));
    await click(page.getByRole('button', { name: 'Add account' }).first());
    await page.waitForTimeout(500);
    if (await another.count()) await click(another);
  }
  await page.getByLabel('Web address').fill(hostAddress, { timeout: 10_000 });
  await click(page.locator('form').getByRole('button', { name: 'Sign in' }));
  if (windows) {
    await until(async () => {
      const seen = await ask('state');
      return seen.codes === before.codes + 1 && seen.pagesOpened > before.pagesOpened;
    }, 45_000, 'The sign-in approval page did not open.');
    await ask('approve');
  } else {
    const code = await until(async () => {
      const text = await page.locator('main').innerText({ timeout: 1_500 }).catch(() => '');
      const match = /\bTRIAL-\d+\b/.exec(text);
      return match && (await ask('state')).codes === before.codes + 1 && match[0];
    }, 45_000, 'The app window did not show a sign-in code.');
    await ask('approve', code);
  }
  await click(page.locator('#view-connection'));
  await row('Rocket').waitFor({ timeout: 90_000 });
  return windows ? 'pressed Sign in; approved in the stand-in host' : 'pressed Sign in; approved the code shown in the window';
}

async function signInClient(cli, root) {
  const clientEnv = { ...env, COTAL_HOME: join(root, 'dashboard-client'), XDG_CONFIG_HOME: join(root, 'dashboard-config') };
  const before = await ask('state');
  const login = cli(['login', '--idp', `${hostAddress}/api/auth`, '--no-browser', '--plain'], 60_000, clientEnv).then(() => true, () => false);
  await until(async () => (await ask('state')).codes === before.codes + 1, 25_000, 'No approval code for the second client.');
  await ask('approve');
  check(await login, 'The second client did not sign in.');
  return clientEnv;
}

async function startFromClient(cli, client, managerId) {
  try {
    return JSON.parse(await cli(['spawn', '--space', space, '--on', managerId, '--harness', appName, '--name', agent,
      '--detach', '--json', '--prompt', markers.persona], 90_000, client));
  } catch (error) {
    if (!error.stdout) throw error;
    return JSON.parse(error.stdout);
  }
}

async function installWindows(setup, launchEnv) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  const options = { env: { ...launchEnv, TRIAL_SETUP: setup }, timeout: 255_000, windowsHide: true };
  try {
    await execute('powershell.exe', [...args, '-File', 'probe/released-installer.ps1', setup], options);
    return 'pressed the installer buttons';
  } catch (error) {
    if (error.code !== 42) throw error;
    await execute('powershell.exe', [...args, '-Command', "$p=Start-Process -FilePath $env:TRIAL_SETUP -ArgumentList '/S' -PassThru; if (!$p.WaitForExit(240000)) {$p.Kill(); exit 2}; exit $p.ExitCode"], options);
    return 'silent installer';
  }
}

async function claudeSignIn(settings) {
  const prior = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : {};
  check(!prior.env?.ANTHROPIC_BASE_URL && !prior.env?.ANTHROPIC_AUTH_TOKEN, 'Claude already has a model address or token.');
  model = await modelServer('anthropic', markers, { app: 'claude', model: 'claude-sonnet-5-5' });
  mkdirSync(join(homedir(), '.claude'), { recursive: true });
  writeFileSync(settings, JSON.stringify({ ...prior, env: { ...prior.env, ANTHROPIC_BASE_URL: model.address, ANTHROPIC_AUTH_TOKEN: 'local-trial-only' } }));
  console.log('STAND-IN: Claude sign-in | ~/.claude/settings.json env contains the loopback ANTHROPIC_BASE_URL and a dummy ANTHROPIC_AUTH_TOKEN.');
}

async function codexSignIn(machineHome) {
  const operator = join(homedir(), '.codex');
  const auth = join(operator, 'auth.json');
  check(!existsSync(auth), 'The runner already has a Codex sign-in.');
  model = await modelServer('responses', markers, { app: 'codex', model: 'trial' });
  const key = createHash('sha256').update(`${space}\0${agent}`).digest('hex').slice(0, 12);
  const dataRoot = join(machineHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager');
  check(existsSync(dataRoot), 'The answering Manager has no expected managed workspace.');
  const seat = join(dataRoot, '.cotal', 'codex', `${space}-${agent}-${key}`);
  const config = `model = "trial"\nmodel_provider = "trial"\n[model_providers.trial]\nname = "Trial"\nbase_url = "${model.address}/v1"\nwire_api = "responses"\nsupports_websockets = false\nrequires_openai_auth = false\n`;
  mkdirSync(operator, { recursive: true });
  mkdirSync(seat, { recursive: true });
  writeFileSync(auth, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'local-trial-only' }), { flag: 'wx' });
  for (const dir of [operator, seat]) {
    const file = join(dir, 'config.toml');
    const prior = existsSync(file) ? readFileSync(file, 'utf8') : '';
    check(!prior.trim(), 'Codex already has a nonempty configuration; the trial will not replace it.');
    writeFileSync(file, config);
  }
  console.log('STAND-IN: Codex sign-in | dummy file-backed auth.json in ~/.codex; loopback Responses provider in ~/.codex/config.toml and the named agent’s isolated config.toml.');
}

function bridgeCall(node, entry, request, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [entry, 'daemon', 'desktop'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(fail('The released bridge did not answer in time.')); }, timeout);
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 4 * 1024 * 1024) child.kill();
      const end = output.lastIndexOf('\n');
      if (end < 0) return;
      for (const line of output.slice(0, end).split('\n')) {
        try {
          const frame = JSON.parse(line);
          if (frame.event === 'result') { clearTimeout(timer); child.stdin.end(); resolve(frame); return; }
        } catch { /* Ignore non-frame output. */ }
      }
      output = output.slice(end + 1);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', () => { clearTimeout(timer); reject(fail('The released bridge closed without a result.')); });
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/** Use the released participant protocol: the identity that sends the DM also receives its own delivery. */
async function firstReply(node, entry, client, received) {
  const child = spawn(node, [entry, 'chat', '--stdio', '--space', space, '--name', 'onboarding-person'], {
    env: client, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  const frames = [];
  let ended = false, diagnostic = '';
  child.once('error', () => { ended = true; });
  child.once('close', () => { ended = true; });
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-600); });
  child.stdin.on('error', () => {});
  lines.on('line', line => {
    try { if (frames.length < 4096) frames.push(JSON.parse(line)); else child.kill(); } catch { /* Not a released chat record. */ }
  });
  const wait = (select, max, message) => until(() => {
    const value = select();
    if (value) return value;
    if (ended || frames.some(frame => frame.type === 'end')) {
      throw fail(`${message} ${safeText(diagnostic).replace(/\s+/g, ' ').trim()}`.trim());
    }
    return undefined;
  }, max, message);
  const request = async (id, body, outcome) => {
    child.stdin.write(`${JSON.stringify({ schemaVersion: 1, id, ...body })}\n`);
    const frame = await wait(() => frames.find(frame => frame.type === 'result' && frame.id === id), 25_000, `Chat ${id} did not answer.`);
    check(frame.outcome === outcome, `Chat ${id}: ${startReason(frame)}`);
    return frame.result;
  };
  try {
    const deliveredBefore = model.seen.filter(item => item.dm).length;
    const identity = await request('connection', { type: 'connection' }, 'ok');
    check(identity?.state === 'connected' && identity.identity?.mode === 'user' && identity.identity.space === space && identity.identity.principal,
      'The released chat did not establish the signed-in user session.');
    model.sender(identity.identity.principal);
    const sent = await request('dm', { type: 'dm', to: agent, text: markers.dm }, 'stored');
    check(sent?.messageId && sent.recipient?.id, 'Chat did not confirm the stored DM and its recipient.');
    const replies = () => frames.filter(({ type, message }) => type === 'message' && message.kind === 'dm' &&
      message.from?.id === sent.recipient.id && message.text === markers.reply);
    await wait(() => replies().length, 60_000, 'No live answer arrived in the sending chat session.');
    received();
    await delay(2_000);
    check(replies().length === 1 && model.seen.filter(item => item.dm).length === deliveredBefore + 1, 'Expected one model delivery and one live answer.');
  } finally {
    child.stdin.end();
    lines.close();
    const deadline = Date.now() + 5_000;
    while (!ended && Date.now() < deadline) await delay(100);
    if (!ended) child.kill();
  }
  return 'the signed-in chat client received one live DM from the agent it messaged';
}

try {
  need((windows || process.platform === 'linux') && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.RUNNER_TEMP, 'Use a fresh hosted Windows or Ubuntu runner.');
  need(['claude', 'codex'].includes(appName), 'Select claude or codex.');
  need(/^\d+\.\d+\.\d+$/.test(version) && (process.argv[4] ?? system) === system, 'Select a release version and the runner system.');
  need(!update || !windows && codex && version === '0.249.1', 'The signed-in update starts with the published 0.249.1 Linux package and Codex.');
  const temp = process.env.RUNNER_TEMP;
  const root = mkdtempSync(join(temp, 'cotal-onboarding-'));
  const clientRoot = mkdtempSync(join(homedir(), '.cotal-onboarding-client-'));
  artifacts = join(temp, 'onboarding-evidence');
  mkdirSync(artifacts, { recursive: true });
  const app = windows ? join(process.env.LOCALAPPDATA, 'Cotal') : '/usr/lib/Cotal';
  const machineHome = windows ? app : join(homedir(), '.cotal');
  const settings = join(homedir(), '.claude', 'settings.json');
  need(!existsSync(app), 'The runner already has Cotal installed.');
  need(!existsSync(join(homedir(), codex ? '.codex' : '.claude')), 'The runner already has a profile for the agent app.');
  host = spawn(process.execPath, ['--import', 'tsx', 'bin/smoke/probe-host.ts', join(root, 'host'), String(hostPort)], { env, stdio: 'ignore', windowsHide: true });
  host.on('error', () => {});
  await until(() => existsSync(join(root, 'host', 'ready')), 90_000, 'The fixture host did not start.');

  const exe = windows ? join(app, 'cotal-desktop.exe') : '/usr/bin/cotal-desktop';
  const runtime = join(app, 'runtime'), node = windows ? join(app, 'node.exe') : '/usr/bin/cotal-node', entry = join(runtime, 'dist', 'cotal.js');
  const bridge = (request, timeout = 40_000) => bridgeCall(node, entry, request, timeout);
  const cli = async (args, timeout, childEnv = env) => (await execute(node, [entry, ...args], {
    env: childEnv, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
  const setup = windows ? join(temp, `Cotal_${version}_x64-setup.exe`) : rpm ? process.env.RELEASED_RPM : process.env.RELEASED_DEB;
  const downloaded = await step('download-done', true, async () => {
    check(setup && existsSync(setup), 'The downloaded release installer is missing.');
    return 'installer already downloaded by the workflow; download time not measured here';
  });
  const setupFinished = await step('installer-ended', downloaded, async () => {
    launched = Date.now();
    const installRoute = windows ? await installWindows(setup, { ...env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' })
      : await execute('sudo', ['-n', rpm ? 'dnf' : 'apt-get', '-y', 'install', setup], { env, timeout: 240_000 })
        .then(() => `package manager installed the downloaded ${rpm ? '.rpm' : '.deb'}`);
    actualVersion = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
    check(actualVersion === version, 'The installed app version differs from the release under trial.');
    return installRoute;
  });
  const installed = await step('window-there', setupFinished, async () => {
    if (!windows) {
      try {
        ({ page, close: closeWindow } = await ubuntuWindow(exe, env));
        return 'opened the WebKitGTK window with WebDriver';
      } catch {
        if (update && !rpm && !env.TRIAL_SEAT_REASON) throw fail('WebKitGTK could not be driven in the active local session.');
        if (update) console.log('WebDriver could not open the released window; using the app bridge for setup and the scheduled unit for the install.');
        const reply = await bridge({ op: 'about' });
        check(reply.ok, 'Neither WebDriver nor the released app bridge answered.');
        bridgeText = 'The released app bridge answered; the WebKitGTK window could not be driven.';
        return 'through the bridge after WebDriver failed';
      }
    }
    const { chromium } = await import(pathToFileURL(join(temp, 'released-agent-tools', 'node_modules', 'playwright-core', 'index.mjs')).href);
    let browser;
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:9333', { timeout: 2_000 }); }
    catch {
      const child = spawn(exe, [], { env: { ...env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' }, stdio: 'ignore' });
      child.on('error', () => {});
    }
    browser ??= await until(() => chromium.connectOverCDP('http://127.0.0.1:9333', { timeout: 1_500 }).catch(() => undefined), 60_000, 'The released window did not open.');
    page = await until(() => browser.contexts().flatMap(context => context.pages()).find(tab => !tab.url().startsWith('about:')), 30_000, 'The webview did not display a page.');
    await page.locator('main').waitFor({ timeout: 45_000 });
    return 'opened the installed app';
  });
  await step('first-words', installed, async () => {
    if (!page) return 'through the bridge; no window words observed';
    await until(async () => {
      const text = await page.locator('#connection-title').innerText({ timeout: 1_000 }).catch(() => '');
      return text.trim() && !/Checking this computer/i.test(text);
    }, 75_000, 'The window did not move past Checking this computer.');
    return 'first heading after Checking this computer';
  });
  const signedIn = await step('sign-in', installed, async () => {
    if (page) return signIn();
    const before = await ask('state');
    const set = await bridge({ op: 'install' }, 180_000); console.log('info install', JSON.stringify(set).slice(0, 500));
    const login = bridge({ op: 'login', idp: `${hostAddress}/api/auth` }, 120_000).then(reply => { console.log('info login', JSON.stringify(reply).slice(0, 900)); return reply.ok; }, error => { console.log('info login', error.message); return false; });
    void delay(30_000).then(() => execute('sh', ['-c', 'systemctl --user is-system-running; systemctl --user --no-pager status cotal-daemon.service | head -12; journalctl --user -u cotal-daemon.service --no-pager -o cat | tail -25; ls -ld $HOME $HOME/.config $HOME/.cotal; getent passwd $(id -u) | cut -d: -f1,3,4,6,7; command -v getfacl; grep -E "^(passwd|group)" /etc/nsswitch.conf'], { env, timeout: 15_000 })).then(({ stdout, stderr }) => (stdout + stderr).split('\n').forEach(line => console.log('info  ', line.slice(0, 300))), error => console.log('info  ', String(error.stdout ?? error).slice(0, 3000)));
    await until(async () => (await ask('state')).codes === before.codes + 1, 45_000, 'The bridge did not request a sign-in code.');
    await ask('approve');
    check(await login, 'Sign-in through the released bridge did not complete.');
    bridgeText = 'The released bridge confirmed sign-in.';
    return 'through the bridge; approved in the stand-in host';
  });
  const turnedOn = await step('turn-on-space', signedIn, async () => {
    if (!page) {
      // The window offers the switch only once the service lists the space.
      const reply = await until(async () => {
        await bridge({ op: 'spaces', refresh: true });
        const said = await bridge({ op: 'space-intent', space, enabled: true });
        if (!said.ok) console.log('info space-intent', JSON.stringify(said).slice(0, 500));
        return said.ok ? said : undefined;
      }, 60_000, 'The released bridge did not turn Rocket on.');
      await until(async () => (await ask('state')).desired.includes(space), 30_000, `The account has no Rocket on this computer: ${JSON.stringify(reply).slice(0, 300)}`);
      bridgeText = 'The released bridge confirmed that Rocket is on.';
      return 'through the bridge';
    }
    const toggle = page.getByRole('switch', { name: 'Use Rocket on this computer' });
    check(!await toggle.isChecked({ timeout: 5_000 }), 'Rocket was already turned on.');
    await click(toggle);
    await until(async () => await toggle.isChecked({ timeout: 5_000 }) && (await ask('state')).desired.includes(space), 60_000, 'Rocket did not stay on.');
    return 'pressed the Rocket switch';
  });
  const card = () => page.locator(`#app-${appName}`);
  let autoSignIn = false;
  const appInstalled = await step(`install-${appName}`, installed, async () => {
    if (!page) {
      const before = await bridge({ op: 'agent-apps' });
      check(before.ok && before.result?.apps?.some(app => app.name === appName && app.state === 'missing'), 'The bridge did not show a missing agent app.');
      const after = await bridge({ op: 'agent-app-install', name: appName }, 420_000);
      const listed = await bridge({ op: 'agent-apps' });
      check(after.ok && listed.result?.apps?.some(app => app.name === appName && app.state !== 'missing'), 'The released bridge did not confirm the agent app install.');
      bridgeText = `The released bridge listed ${title} as installed.`;
      return 'through the bridge';
    }
    await click(page.locator('#view-apps'));
    const appCard = card();
    await click(appCard.getByRole('button', { name: new RegExp(`^Install: ${title}`, 'i') }), 30_000);
    await until(async () => {
      const text = await appCard.innerText({ timeout: 2_000 });
      if (/couldn.t install/i.test(text)) throw fail('The window reported an installation failure.');
      autoSignIn = /Signing in to/i.test(text);
      return autoSignIn || /\bInstalled\b/i.test(text) && !/installing/i.test(text);
    }, 420_000, 'The agent app installation did not finish in the window.');
    return autoSignIn ? `${title} installed; its browser sign-in began` : `pressed Install on the ${title} row`;
  });
  const signedOutGuidance = async () => {
    if (page) {
      const appCard = card();
      const text = await appCard.innerText({ timeout: 2_000 });
      return /installed/i.test(text) && /not signed in/i.test(text) && await appCard.getByRole('button', { name: /^Sign in:/ }).isVisible();
    }
    const apps = await bridge({ op: 'agent-apps' });
    return apps.result?.apps?.some(app => app.name === appName && app.state === 'signed-out');
  };
  await step('cancel-agent-sign-in', appInstalled, async () => {
    if (page && autoSignIn) await click(card().getByRole('button', { name: /^Cancel(?::|$)/i }));
    await until(signedOutGuidance, 40_000, 'The installed agent app did not show signed-out guidance.');
    if (!page) bridgeText = `The released bridge reported ${title} signed out.`;
    return page ? autoSignIn ? `pressed Cancel; ${title} is installed and offers Sign in` : `${title} already offered Sign in` : 'signed out through the bridge; no browser sign-in to cancel';
  });
  let client, managerId;
  await step('start-signed-out', turnedOn && appInstalled, async () => {
    const manager = await until(async () => {
      const status = JSON.parse(await cli(['daemon', 'status', '--json'], 12_000)).result;
      return status?.managers?.find(item => item.space === space && item.state === 'answering' && item.instanceId);
    }, 90_000, 'Rocket did not report an answering Manager.');
    managerId = manager.instanceId;
    client = await signInClient(cli, clientRoot);
    const reply = await startFromClient(cli, client, managerId);
    const refusal = startReason(reply);
    const guidance = await signedOutGuidance();
    const signInRefusal = /not signed in|sign.in required|not logged in|no credentials|no configured provider credential|unauthenticated|run [`'"]?(?:claude|codex) (?:auth login|login)/i.test(refusal);
    check(['refused', 'failed'].includes(reply.outcome) && signInRefusal && guidance, `Expected an authentication refusal and sign-in guidance. Start said: ${refusal}`);
    return `refused start: ${refusal}; ${page ? `${title} row offers Sign in` : 'signed out through the bridge'}`;
  });
  const started = await step('start-agent', turnedOn && appInstalled && Boolean(client && managerId), async () => {
    if (codex) await codexSignIn(machineHome);
    else await claudeSignIn(settings);
    if (page) await click(page.locator('#check-apps'), 5_000).catch(() => console.log('The window did not offer Check again after stand-in sign-in.'));
    else await bridge({ op: 'agent-apps', refresh: true }).catch(() => undefined);
    const reply = await startFromClient(cli, client, managerId);
    const reason = startReason(reply);
    check(reply.result?.readiness === 'joined', `The same space Manager did not report a joined agent after sign-in. Start said: ${reason}`);
    const stillOut = await signedOutGuidance().catch(() => false);
    return `started over the space Manager from a second signed-in client of the same account${stillOut ? '; the agent app still reads as signed out' : ''}`;
  });
  const first = await step('first-reply', started, () => firstReply(node, entry, client, () => { answeredAt = Date.now(); }));
  if (update && first) {
    const processes = agentProcesses(agent);
    await packageUpdate({
      rpm, getPage: () => page, cli, bridge, ask, step, until, check, execute, env, processes, agent,
      reopen: async () => { await closeWindow?.(); ({ page, close: closeWindow } = await ubuntuWindow(exe, env)); },
      observedVersion: installedVersion => { actualVersion = installedVersion; },
      secondReply: () => {
        markers.dm = 'Onboarding direct message after the update';
        markers.reply = 'Onboarding reply received after the update';
        return firstReply(node, entry, client, () => {});
      },
    });
  }
} catch { /* Missing setup or fixture prerequisites are named below without dumping process details. */ }
finally { model?.close(); host?.kill(); await closeWindow?.().catch(() => {}); }
for (const label of labels) if (!results.has(label)) await step(label, false, () => {});
const ok = labels.every(label => ['PASS', 'expected-not-run'].includes(results.get(label)));
console.log(`RESULT ${update ? 'signed-in-update ' : ''}${system}-${appName} app=${actualVersion} installer-to-first-answer=${launched && answeredAt ? `${seconds(answeredAt - launched)}s` : 'not reached'} ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
