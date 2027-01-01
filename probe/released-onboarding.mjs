import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { modelServer } from './released-agent-model.mjs';
import { ubuntuWindow } from './released-ubuntu-window.mjs';

const version = process.env.VERSION, space = 'rocket-trial';
const windows = process.platform === 'win32';
const appName = process.argv[2] ?? 'claude';
const codex = appName === 'codex';
const title = codex ? 'Codex' : 'Claude Code';
const agent = `onboarding_${appName}`;
const hostPort = 18080, hostAddress = `http://127.0.0.1:${hostPort}`;
const markers = { persona: 'onboarding prompt', dm: 'Onboarding direct message', reply: 'Onboarding reply received' };
const execute = promisify(execFile);
const results = new Map();
const labels = ['download-done', 'installer-ended', 'window-there', 'first-words', 'sign-in', 'turn-on-space', `install-${appName}`,
  'cancel-agent-sign-in', 'start-signed-out', 'start-agent', 'first-reply', 'update-with-a-running-agent', 'same-agent-after-the-update', 'answers-after-the-update'];
const linuxLeft = [];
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
async function step(label, available, action) {
  const from = Date.now();
  let state = available ? 'PASS' : 'NOT RUN', detail = available ? '' : 'prerequisite did not complete';
  if (available) {
    try { detail = await action() ?? ''; }
    catch (error) { state = 'FAIL'; detail = error.trial ?? (error.code === 'ETIMEDOUT' || error.killed ? 'time limit reached' : 'operation failed'); }
  }
  const elapsed = available ? Date.now() - from : 0;
  results.set(label, state);
  const text = await windowText();
  if (state === 'FAIL' && artifacts) {
    writeFileSync(join(artifacts, `${label}.txt`), `${detail}\n${text}\n`);
    await page?.screenshot({ path: join(artifacts, `${label}.png`), timeout: 4_000 }).catch(() => {});
  }
  console.log(`${state} ${label} ${seconds(elapsed)}s ${detail} | ${text.replace(/\s+/g, ' ').slice(0, 1000)}`);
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
    await delay(500);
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

/** The list of programs, wherever the command's answer holds it. */
function findApps(value) {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value.apps) && value.apps.every(app => typeof app?.name === 'string' && typeof app.state === 'string')) return value.apps;
  for (const inner of Object.values(value)) { const found = findApps(inner); if (found) return found; }
  return undefined;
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
    const { stdout } = await execute('powershell.exe', [...args, '-File', 'probe/released-installer.ps1', setup], options);
    console.log(stdout.trim());
    return 'pressed the installer buttons';
  } catch (error) {
    console.log(`the click-through ended with ${error.code}: ${String(error.stdout ?? '').trim().slice(-1500)} ${String(error.stderr ?? '').trim().slice(-600)}`);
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

async function codexSignIn(machineHome, who = agent) {
  const operator = join(homedir(), '.codex');
  const auth = join(operator, 'auth.json');
  check(!existsSync(auth), 'The runner already has a Codex sign-in.');
  model = await modelServer('responses', markers, { app: 'codex', model: 'trial' });
  const key = createHash('sha256').update(`${space}\0${who}`).digest('hex').slice(0, 12);
  const dataRoot = join(machineHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager');
  check(existsSync(dataRoot), 'The answering Manager has no expected managed workspace.');
  const seat = join(dataRoot, '.cotal', 'codex', `${space}-${who}-${key}`);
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
    check(replies().length === 1 && model.seen.filter(item => item.dm).length === 1, 'Expected one model delivery and one live answer.');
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
  const setup = windows ? join(temp, `Cotal_${version}_x64-setup.exe`) : process.env.RELEASED_DEB;
  const downloaded = await step('download-done', true, async () => {
    check(setup && existsSync(setup), 'The downloaded release installer is missing.');
    return 'installer already downloaded by the workflow; download time not measured here';
  });
  const setupFinished = await step('installer-ended', downloaded, async () => {
    launched = Date.now();
    const installRoute = windows ? await installWindows(setup, { ...env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' })
      : await execute('sudo', ['-n', 'apt-get', '-y', 'install', setup], { env, timeout: 240_000 }).then(() => 'package manager installed the downloaded .deb');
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
    const login = bridge({ op: 'login', idp: `${hostAddress}/api/auth` }, 120_000).then(reply => reply.ok, () => false);
    await until(async () => (await ask('state')).codes === before.codes + 1, 45_000, 'The bridge did not request a sign-in code.');
    await ask('approve');
    check(await login, 'Sign-in through the released bridge did not complete.');
    bridgeText = 'The released bridge confirmed sign-in.';
    return 'through the bridge; approved in the stand-in host';
  });
  const turnedOn = await step('turn-on-space', signedIn, async () => {
    if (!page) {
      const reply = await bridge({ op: 'space-intent', space, enabled: true });
      check(reply.ok && (await ask('state')).desired.includes(space), 'The released bridge did not turn Rocket on.');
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
    else {
      const from = Date.now(); let words = '';
      await click(page.locator('#view-connection'));
      const gone = await until(async () => { words = (await windowText()).replace(/\s+/g, ' '); return !/Install an agent app/i.test(words); }, 20_000, '').then(() => true, () => false);
      console.log(`info first-app Home ${gone ? `stopped asking for an agent app after ${seconds(Date.now() - from)}s` : 'STILL ASKS FOR AN AGENT APP'}: ${words.slice(0, 700)}`); await page.screenshot({ path: join(artifacts, 'first-app-home.png'), timeout: 4_000 }).catch(() => {});
      await delay(6_000); console.log(`info first-app Home a little later: ${(await windowText()).replace(/\s+/g, ' ').slice(0, 700)}`);
      await click(page.locator('#view-apps'));
      check(gone, 'Home still asks for an agent app after the first one was installed.');
    }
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
    let reply = await startFromClient(cli, client, managerId), reason = startReason(reply);
    // The refused start before gives its name back a moment later. The sentence says to wait and try again, so this does.
    const held = Date.now(); let tries = 1;
    while (/reserved pending retirement/.test(reason) && Date.now() - held < 90_000) { await new Promise(done => setTimeout(done, 3_000)); tries++; reply = await startFromClient(cli, client, managerId); reason = startReason(reply); }
    console.log(`info tries to start after sign-in: ${tries}, ${((Date.now() - held) / 1000).toFixed(1)} s after the first`);
    check(reply.result?.readiness === 'joined', `The same space Manager did not report a joined agent after sign-in. Start said: ${reason}`);
    const stillOut = await signedOutGuidance().catch(() => false);
    return `started over the space Manager from a second signed-in client of the same account${stillOut ? '; the agent app still reads as signed out' : ''}`;
  });
  await step('first-reply', started, () => firstReply(node, entry, client, () => { answeredAt = Date.now(); }));
  // The app's own update while the agent runs: the same setup, started with the same words, after the window has closed.
  const next = process.env.NEXT, newSetup = join(temp, `Cotal_${next}_x64-setup.exe`);
  const where = path => (path ?? '(no path)').replace(process.env.LOCALAPPDATA ?? '\0', '%LOCALAPPDATA%').replace(homedir(), '~');
  /** Every program's number, parent, start, name and file. What is on a command line is never read. */
  const everything = async () => JSON.parse((await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; parent=$_.ParentProcessId; born=$_.CreationDate.ToUniversalTime().ToString('o'); name=$_.Name; file=$_.ExecutablePath } } | ConvertTo-Json -Compress"],
  { windowsHide: true, timeout: 90_000, maxBuffer: 16e6 })).stdout);
  /** The agent's program, everything it started and what started it. */
  const tree = async () => {
    const all = await everything(), by = new Map(all.map(one => [one.pid, one])), heads = all.filter(one => /^claude\.exe$/i.test(one.name));
    const under = one => { for (let at = one, i = 0; at && i < 12; at = by.get(at.parent), i++) if (heads.some(head => head.pid === at.pid)) return true; return false; };
    const host = heads.map(head => by.get(head.parent)).filter(Boolean);
    return { heads, mine: all.filter(under), host };
  };
  const line = one => `${one.pid} parent ${one.parent} ${one.name} ${where(one.file)} since ${one.born.slice(11, 19)}`;
  /** A file that setup replaces. Copies for running agents lie in folders of their own. */
  const replaced = one => { const file = (one.file ?? '').toLowerCase(), root = app.toLowerCase(); return file === `${root}\\node.exe` || file === `${root}\\cotal-desktop.exe` || file.startsWith(`${root}\\runtime\\`); };
  let before;
  const updated = await step('update-with-a-running-agent', results.get('first-reply') === 'PASS', async () => {
    before = await tree();
    for (const one of [...before.host, ...before.mine]) console.log(`info before: ${line(one)}`);
    check(before.heads.length > 0, 'No running Claude Code program was found.');
    console.log(`info before: of the agent's programs ${before.mine.filter(replaced).length} run from a file that setup replaces`);
    await execute('taskkill', ['/IM', 'cotal-desktop.exe', '/F'], { windowsHide: true }).catch(() => undefined); page = undefined; bridgeText = '(the window is closed)';
    const from = Date.now(), code = await new Promise((resolve, reject) => {
      const child = spawn(newSetup, ['/P', '/UPDATE'], { env, stdio: 'ignore' }), timer = setTimeout(() => { child.kill(); resolve('no end after 10 minutes'); }, 600_000);
      child.once('error', reject); child.once('exit', value => { clearTimeout(timer); resolve(value); });
    });
    const now = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
    console.log(`info setup of ${next} ended with ${code} after ${seconds(Date.now() - from)}s; installed is ${now}`);
    check(code === 0 && now === next, `Setup ended with ${code}, and ${now} is installed.`);
    let last = '';
    const ready = await until(async () => {
      const read = JSON.parse(await cli(['daemon', 'status', '--json'], 20_000).catch(error => error.stdout || '{}')).result, host = read?.managers?.find(one => one.space === space);
      const words = `service ${read?.version} ${read?.state}; agent host ${host?.state}`;
      if (words !== last) { last = words; console.log(`info +${seconds(Date.now() - from)}s ${words}`); }
      return read?.version === next && read.state === 'ready' && host?.state === 'answering' && host;
    }, 300_000, 'The background service of the new version has no answering agent host.');
    return `${version} -> ${next} in ${seconds(Date.now() - from)}s; agent host ${ready.state}`;
  });
  await step('same-agent-after-the-update', updated, async () => {
    const after = await tree();
    for (const one of [...after.host, ...after.mine]) console.log(`info after: ${line(one)}`);
    const same = one => after.mine.some(other => other.pid === one.pid && other.born === one.born), gone = before.mine.filter(one => !same(one));
    for (const one of gone) console.log(`info gone: ${line(one)}`);
    check(before.heads.every(same), 'The agent\'s program is another one than before the update.');
    check(!after.mine.some(replaced), 'A program of the agent runs from a file that setup replaces.');
    return `${before.heads.length} Claude Code program(s) and ${before.mine.length - before.heads.length - gone.filter(one => !before.heads.includes(one)).length} of ${before.mine.length - before.heads.length} helpers are the same programs as before`;
  });
  await step('answers-after-the-update', updated, async () => {
    markers.dm = 'Second message after the update'; markers.reply = 'Second reply after the update'; model.seen.length = 0;
    // Hooks are short, so one loop beside the turn notes every program that starts.
    const stop = join(root, 'watched-enough'), known = await everything(); let noted = '';
    const watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$seen=@{}; while (!(Test-Path $env:TRIAL_STOP)) { foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate) { $key=\"$($p.ProcessId) $($p.CreationDate.Ticks)\"; if (!$seen[$key]) { $seen[$key]=1; [pscustomobject]@{ pid=$p.ProcessId; parent=$p.ParentProcessId; born=$p.CreationDate.ToUniversalTime().ToString('o'); name=$p.Name; file=$p.ExecutablePath } | ConvertTo-Json -Compress } } }"],
    { env: { ...env, TRIAL_STOP: stop }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    watcher.stdout.on('data', chunk => { noted += chunk; });
    const closed = new Promise(done => watcher.once('close', done));
    await until(() => noted.includes('\n'), 30_000, 'The list of programs did not start.');
    const said = await firstReply(node, entry, client, () => {}).finally(async () => { writeFileSync(stop, ''); await Promise.race([closed, delay(20_000)]); watcher.kill(); });
    const all = new Map([...known, ...noted.split(/\r?\n/).filter(Boolean).map(text => JSON.parse(text))].map(one => [one.pid, one])), old = new Set(known.map(one => one.pid));
    const ofAgent = one => { for (let at = one, i = 0; at && i < 12; at = all.get(at.parent), i++) if (/^claude\.exe$/i.test(at.name)) return true; return false; };
    const caught = new Map([...all].filter(([pid, one]) => !old.has(pid) && ofAgent(one)));
    for (const one of caught.values()) console.log(`info started in this turn: ${line(one)}`);
    check(![...caught.values()].some(replaced), 'The agent started a program from a file that setup replaces.');
    return `${said}; ${caught.size} programs seen starting in this turn`;
  });
  if (process.env.WAY !== 'update') {
  // What Cloud's computer page asks for: the programs and versions, from the installed background service.
  await step('versions-for-cloud', started, async () => {
    const from = Date.now();
    const output = await cli(['endpoint', 'invoke', 'manager', 'agent-apps', '--space', space, '--on', managerId, '--args', '{"op":"list"}', '--json'], 45_000, client).catch(error => { if (!error.stdout) throw error; return error.stdout; });
    const text = output.trim(), took = seconds(Date.now() - from), apps = findApps(JSON.parse(text));
    check(apps, `No list of programs. ${safeText(text).replace(/\s+/g, ' ').slice(0, 500)}`);
    const own = apps.find(app => app.name === appName);
    check(own?.state === 'installed' && /^\d+\.\d+\.\d+/.test(own.version ?? ''), `The program under test reads as ${own?.state} ${own?.version ?? ''}`);
    return `answered in ${took} s: ${apps.map(app => `${app.name}=${app.state}${app.version ? ` ${app.version}` : ''}`).join(', ')}`;
  });
  // Cotal's own packages in the installed app, and a running agent that gets skills from one of them.
  await step('library', started, async () => {
    const packages = JSON.parse(await cli(['library', '--json'], 60_000)).result.packages;
    const named = packages.map(({ package: one }) => `${one.name}@${one.version} (${one.skills.length})`).join(', ');
    check(packages.length === 6, `The library lists ${packages.length} packages: ${named}`);
    return named;
  });
  await step('skills', started, async () => {
    // From the folder the space's own process runs in, too: the command looks there first.
    const daemonHome = join(homedir(), '.cotal', 'daemon'), local = windows ? join(process.env.LOCALAPPDATA, 'Cotal', 'daemon') : daemonHome;
    const inside = join(local, readdirSync(local).find(name => name === `space.${Buffer.from(space).toString('hex')}`), 'manager');
    const inFolder = async (args, timeout) => (await execute(node, [entry, ...args], { cwd: inside, env, timeout, maxBuffer: 8e6, windowsHide: true })).stdout;
    const outside = await cli(['agent', 'selection', agent, '--json'], 60_000).then(() => 'found it', error => JSON.parse(error.stdout).error?.message);
    console.log(`info skills: from any other folder the command says: ${outside}`);
    const read = async more => { const { selection, report } = JSON.parse(await inFolder(['agent', 'selection', agent, ...more, '--json'], 60_000).catch(error => { console.log(`info skills: the command said ${safeText(`${error.stdout ?? ''} ${error.stderr ?? ''}`).replace(/\s+/g, ' ').slice(0, 900)}`); throw error; })).result; return { revision: selection.revision, state: report?.state, applied: report?.applied, skills: (report?.skills ?? []).map(skill => `${skill.name} (${skill.from})`) }; };
    const before = await read([]); console.log(`info skills before: ${JSON.stringify(before)}`);
    let after = await read(['--add', 'general-skills']); console.log(`info skills after the change: ${JSON.stringify(after)}`);
    after = await until(async () => { const now = await read([]); return now.state === 'listed' && now.applied === now.revision ? now : undefined; }, 60_000, `The agent did not list its skills: ${JSON.stringify(after)}`);
    const managed = after.skills.filter(name => name.endsWith('(managed)'));
    check(managed.length === 5, `The agent lists ${managed.length} of the 5 skills: ${JSON.stringify(after)}`);
    return `before ${before.skills.filter(name => name.endsWith('(managed)')).length}, after ${managed.join(', ')}`;
  });
  // The account's server is gone, and the person signs out in Settings: with a running agent, then once more without one.
  const picture = async name => { await page.screenshot({ path: join(artifacts, `${name}.png`), timeout: 4_000 }).catch(() => {}); };
  const status = async () => { const text = await cli(['daemon', 'status', '--json'], 20_000).catch(error => error.stdout ?? '{}'); return JSON.parse(text).result ?? {}; };
  const name = new URL(hostAddress).host, account = () => row(name);
  const broker = async () => { await execute(windows ? 'taskkill' : 'pkill', windows ? ['/IM', 'nats-server.exe', '/F'] : ['-x', 'nats-server']).catch(() => undefined); };
  /** Every process of the agent app: number, parent, age, the systemd unit it lies in and where its program lies. Never what is on its command line. */
  const linuxPrograms = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
    try {
      const exe = readlinkSync(`/proc/${pid}/exe`); if (!(codex ? /\/\.codex\// : /\/claude\//).test(exe)) return [];
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '), parent = fields[1];
      const age = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) - Number(fields[19]) / 100, unit = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('/').at(-1);
      let by = 'gone'; try { by = readFileSync(`/proc/${parent}/comm`, 'utf8').trim(); } catch {}
      return [`${pid} parent ${parent} (${by}) state ${fields[0]} age ${age.toFixed(0)}s unit ${unit} program ${exe.replace(homedir(), '~')}`];
    } catch { return []; }
  });
  const programs = async () => windows
    ? (await execute('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 4e6 })).stdout.split(/\r?\n/).filter(line => new RegExp(`^"${appName}\\.exe"`, 'i').test(line)).length
    : linuxPrograms().length;
  const RAW = /trial-owner|trial-session|\bu_[a-z0-9]{12,}|\bpa_[a-z0-9]{12,}/;
  const noRawId = async where => { const text = await page.locator('body').innerText({ timeout: 5_000 }); check(!RAW.test(text), `${where} shows a raw id: ${RAW.exec(text)?.[0]}`); };
  const signOut = async (what, away) => {
    const before = await programs();
    if (!windows) for (const line of linuxPrograms()) console.log(`info ${what}: before ${line}`);
    await away();
    await delay(8_000);
    await click(page.locator('#view-connection')); await picture(`${what}-home-server-gone`); await noRawId('Home, with the server gone,');
    console.log(`info ${what}: Home says: ${(await windowText()).replace(/\s+/g, ' ').slice(0, 700)}`);
    await click(page.locator('#view-settings'));
    await account().waitFor({ timeout: 10_000 });
    await picture(`${what}-settings-server-gone`);
    const from = Date.now();
    await click(page.getByRole('button', { name: `Sign out of ${name}` }));
    const confirm = account().getByRole('button', { name: 'Sign out' });
    await confirm.waitFor({ timeout: 60_000 });
    const asked = (await account().innerText({ timeout: 5_000 })).replace(/\s+/g, ' '), askedAfter = seconds(Date.now() - from);
    await picture(`${what}-question`); await noRawId('The question');
    const pressed = Date.now(); let last = '', said = [];
    await click(confirm);
    const end = await until(async () => {
      const text = (await account().innerText({ timeout: 600 }).catch(() => '')).replace(/\s+/g, ' ');
      if (text.replace(/\d+:\d\d/g, '') !== last.replace(/\d+:\d\d/g, '')) { last = text; said.push(`+${seconds(Date.now() - pressed)}s ${text || '(no row)'}`); }
      const signOutLeft = await page.getByRole('button', { name: `Sign out of ${name}` }).count(), dismiss = await page.getByRole('button', { name: 'Dismiss' }).count();
      return !await confirm.count() && !/so far|Signing out/i.test(text) && (dismiss || !text) ? { signOutLeft, text } : undefined;
    }, 240_000, 'The sign-out gave no answer.').catch(error => { console.log(`info ${what}: ${said.join(' || ')}`); throw error; });
    const took = seconds(Date.now() - pressed);
    console.log(`info ${what}: ${said.join(' || ')}`);
    await picture(`${what}-after`); await noRawId('The answer');
    const whole = (await windowText()).replace(/\s+/g, ' ');
    console.log(`info ${what}: Settings says: ${whole.slice(0, 1200)}`);
    check(!end.signOutLeft, `The account still offers Sign out. It said: ${end.text}`);
    if (await page.getByRole('button', { name: 'Dismiss' }).count()) await click(page.getByRole('button', { name: 'Dismiss' }).first());
    await until(async () => !await account().count(), 8_000, `The account's row stayed: ${end.text}`);
    await click(page.locator('#view-connection')); await delay(2_000); await picture(`${what}-home-after`); await noRawId('Home afterwards');
    check(!await row('Rocket').count(), 'Rocket is still on Home.');
    const now = await status(), managers = (now.managers ?? []).map(({ space, state }) => `${space} ${state}`);
    check(managers.every(one => one.endsWith(' stopped')), `An agent host still runs: ${managers.join(', ')}`);
    check(!JSON.stringify(now).includes(agent), 'The agent is still listed on this computer.');
    if (!windows) for (const line of linuxPrograms()) { linuxLeft.push(line.split(' ')[0], line.split(' ')[2]); console.log(`info ${what}: afterwards ${line}`); }
    const since = Date.now(), left = await until(async () => { const count = await programs(); return count === 0 ? `none ${seconds(Date.now() - since)} s later` : undefined; }, 90_000, `The agent's program still runs (${before} before).`)
      .catch(error => { if (!windows) for (const line of linuxPrograms()) console.log(`info ${what}: 90 s later ${line}`); throw error; });
    return `asked after ${askedAfter} s: ${asked.slice(0, 700)} -> done ${took} s after the one confirmation: ${end.text.slice(0, 700)}; row gone; programs of the agent app before ${before}, afterwards ${left}; Home: ${(await windowText()).replace(/\s+/g, ' ').slice(0, 300)}`;
  };
  // The server answers, and the person turns the space off on Home while an agent runs in it.
  const spaceOff = async () => {
    const what = 'space-off', before = await programs();
    for (const line of linuxPrograms()) console.log(`info ${what}: before ${line}`);
    await click(page.locator('#view-connection'));
    await click(page.getByRole('switch', { name: 'Use Rocket on this computer' }));
    const confirm = row('Rocket').getByRole('button', { name: 'Turn off' });
    await confirm.waitFor({ timeout: 60_000 });
    const asked = (await row('Rocket').innerText({ timeout: 5_000 })).replace(/\s+/g, ' '); await picture(`${what}-question`);
    const pressed = Date.now(); await click(confirm);
    let said = '';
    await until(async () => { said = (await row('Rocket').innerText({ timeout: 600 }).catch(() => '')).replace(/\s+/g, ' '); return !await confirm.count() && !await page.getByRole('switch', { name: 'Use Rocket on this computer' }).isChecked().catch(() => true) && !/so far|Turning off|Removing|Disconnecting/i.test(said); }, 120_000, 'The space did not turn off.').catch(error => { console.log(`info ${what}: the row says ${said}`); throw error; });
    const took = seconds(Date.now() - pressed); await picture(`${what}-after`);
    console.log(`info ${what}: asked ${asked} | after ${took} s the row says ${said}`);
    const now = await status(); console.log(`info ${what}: agent hosts ${(now.managers ?? []).map(({ space, state }) => `${space} ${state}`).join(', ') || 'none'}; the agent is ${JSON.stringify(now).includes(agent) ? 'still' : 'not'} listed`);
    for (const line of linuxPrograms()) { linuxLeft.push(line.split(' ')[0], line.split(' ')[2]); console.log(`info ${what}: afterwards ${line}`); }
    const since = Date.now(), left = await until(async () => await programs() === 0 ? `none ${seconds(Date.now() - since)} s later` : undefined, 90_000, `The agent's program still runs (${before} before) after the space was turned off.`)
      .catch(error => { for (const line of linuxPrograms()) console.log(`info ${what}: 90 s later ${line}`); throw error; });
    return `asked: ${asked} -> off after ${took} s; programs before ${before}, afterwards ${left}`;
  };
  // Another agent app is installed while an agent runs, in the window or by hand in a folder of the person's own. Does this computer
  // use it at once, does anything restart, and what does the window say?
  const newApp = async (byHand, slow = false) => {
    const what = slow ? 'own-slow' : byHand ? 'own-folder' : 'new-app', from = Date.now(), at = () => `+${seconds(Date.now() - from)}s`;
    const other = byHand ? 'opencode' : codex ? 'claude' : 'codex', named = byHand ? 'OpenCode' : codex ? 'Claude Code' : 'Codex', second = `second_${other}`;
    const WAITS = /once the running agents finish|when the running agents finish|while agents are running/i;
    const read = async when => {
      const now = await status(), host = now.managers?.find(one => one.space === space), row = host?.connectors?.find(one => one.agent === other);
      const got = { service: now.pid, host: host?.pid, listed: JSON.stringify(now).includes(agent), state: row?.state };
      console.log(`info ${what} ${at()} ${when}: service ${got.service}; agent host ${got.host} ${host?.state}; first agent ${got.listed ? 'listed' : 'gone'}; ${named} here: ${row ? `${row.state} ${row.reason ?? ''}` : 'no row'}`);
      return got;
    };
    const page2 = async (when, name) => {
      const words = (await windowText()).replace(/\s+/g, ' ');
      console.log(`info ${what} ${at()} ${when} the window ${WAITS.test(words) ? 'SAYS TO WAIT' : 'does not say to wait'}: ${words.slice(0, 1100)}`); await picture(`${what}-${name}`);
      return WAITS.test(words);
    };
    const before = await read('before'), card = page.locator(`#app-${other}`); let waited = false;
    await click(page.locator('#view-apps'));
    if (byHand) {
      const folder = join(homedir(), 'own-tools');
      await execute('npm', ['install', '--global', '--no-audit', '--no-fund', '--prefix', folder, 'opencode-ai'], { timeout: 240_000, maxBuffer: 8e6 });
      writeFileSync(join(homedir(), '.bashrc'), `${slow ? 'sleep 3\n' : ''}export PATH="$PATH:${folder}/bin"\n${existsSync(join(homedir(), '.bashrc')) ? readFileSync(join(homedir(), '.bashrc'), 'utf8') : ''}`);
      console.log(`info ${what} ${at()} installed by hand in a folder that only .bashrc names${slow ? ', and .bashrc takes 3 seconds' : ''}`);
      for (const go of ['first', 'second']) { const began = Date.now(); await execute(join(folder, 'bin', 'opencode'), ['--version'], { timeout: 180_000 }).catch(error => console.log(`info ${what} opencode --version: ${error.code ?? error.message}`)); console.log(`info ${what} ${at()} its ${go} "--version" took ${seconds(Date.now() - began)}s`); }
      await click(page.locator('#check-apps')); await delay(15_000);
    } else {
      await click(card.getByRole('button', { name: new RegExp(`^Install: ${named}`, 'i') }), 30_000);
      let last = '';
      await until(async () => {
        const text = (await card.innerText({ timeout: 2_000 })).replace(/\s+/g, ' ');
        if (text !== last) { last = text; console.log(`info ${what} ${at()} the row says: ${text.slice(0, 400)}`); }
        return /\bInstalled\b/i.test(text) && !/installing/i.test(text) || /Signing in to/i.test(text);
      }, 420_000, `${named} was not installed in the window.`);
      const cancel = card.getByRole('button', { name: /^Cancel(?::|$)/i });
      if (await cancel.count()) await click(cancel);
      await delay(4_000);
    }
    waited = await page2('after the installation', 'installed') || waited; const installed = await read('installed');
    const answer = await bridge({ op: 'agent-apps', refresh: true }, 120_000);
    console.log(`info ${what} ${at()} the service's answer: ${JSON.stringify({ ok: answer.ok, error: answer.error?.code, serviceRefresh: answer.result?.serviceRefresh, app: answer.result?.apps?.find(app => app.name === other)?.state })}`);
    await click(page.locator('#check-apps')); await delay(15_000);
    waited = await page2('after Check again', 'checked') || waited;
    const first = model;
    try {
      let extra = [];
      if (byHand) {
        model = await modelServer('chat', markers, { app: 'opencode', model: 'trial' }); extra = ['--model', 'trial/trial'];
        mkdirSync(join(homedir(), '.config', 'opencode'), { recursive: true });
        writeFileSync(join(homedir(), '.config', 'opencode', 'opencode.json'), JSON.stringify({ enabled_providers: ['trial'], model: 'trial/trial', small_model: 'trial/trial', provider: {
          trial: { npm: '@ai-sdk/openai-compatible', name: 'Trial', options: { baseURL: `${model.address}/v1`, apiKey: 'local-trial-only' }, models: { trial: { name: 'Trial', tool_call: true, limit: { context: 128_000, output: 4096 } } } } } }));
      } else if (other === 'codex') await codexSignIn(machineHome, second); else await claudeSignIn(settings);
      console.log(`info ${what} ${at()} the start begins`);
      const reply = JSON.parse(await cli(['spawn', '--space', space, '--on', managerId, '--harness', other, '--name', second, ...extra, '--detach', '--json'], 240_000, client).catch(error => { if (!error.stdout) throw error; return error.stdout; }));
      console.log(`info ${what} ${at()} the start of an agent of ${named}: ${reply.outcome} ${reply.result?.readiness ?? ''} ${reply.outcome === 'ok' ? '' : startReason(reply)}`);
      if (byHand && !windows) {
        const { stdout } = await execute('find', [homedir(), '-path', '*opencode/log/*.log', '-size', '+0'], { maxBuffer: 8e6 }).catch(error => ({ stdout: error.stdout ?? '' }));
        for (const log of stdout.split('\n').filter(Boolean)) {
          const lines = readFileSync(log, 'utf8').split('\n');
          console.log(`info opencode log ${log.replace(homedir(), '~')}: ${lines.length} lines, first ${lines[0].slice(0, 160)}`);
          for (const line of lines.slice(0, 60)) if (line) console.log(`info opencode log | ${line.replaceAll(homedir(), '~').slice(0, 300)}`);
        }
      }
      if (byHand) {
        // The same once more, to tell a first start from every start.
        const began = Date.now(), third = JSON.parse(await cli(['spawn', '--space', space, '--on', managerId, '--harness', other, '--name', 'third_opencode', ...extra, '--detach', '--json'], 240_000, client).catch(error => { if (!error.stdout) throw error; return error.stdout; }));
        console.log(`info ${what} ${at()} another agent of ${named} took ${seconds(Date.now() - began)}s: ${third.outcome} ${third.result?.readiness ?? ''}`);
      }
      const after = await read('after the start'), quiet = after.service === before.service && after.host === before.host && after.listed;
      await click(page.locator('#view-connection')); await delay(1_500); await click(page.locator('#view-apps')); await delay(4_000);
      waited = await page2('at the end', 'end') || waited;
      check(reply.result?.readiness === 'joined', 'The new app could not be used while the first agent ran.');
      check(quiet, 'Something restarted, or the first agent ended.');
      check(!waited, 'The new app works at once, and the window says to wait until the running agents finish.');
      return `${named} was ${installed.state} for the agent host right after the installation, an agent of it started beside the first one, and the window did not say to wait`;
    } finally { if (model !== first) await model?.close(); model = first; }
  };
  await step('sign-out-with-an-agent', started && Boolean(page), async () => {
    check((await status()).managers?.length && JSON.stringify(await status()).includes(agent), 'The agent is not listed before the sign-out.');
    if (process.env.WAY === 'skills') return 'not part of this trial';
    if (process.env.WAY === 'new-app') return newApp(false);
    if (process.env.WAY === 'own-folder') return newApp(true);
    if (process.env.WAY === 'own-slow') return newApp(true, true);
    if (process.env.WAY === 'off') return spaceOff();
    if (process.env.WAY === 'up') return signOut('with-an-agent', async () => {});
    return signOut('with-an-agent', process.env.WAY === 'down' ? () => ask('down') : async () => { host.kill('SIGKILL'); await broker(); });
  });
  }
} catch (error) { console.log(`info stopped: ${String(error?.message ?? error).slice(0, 300)}`); /* Missing setup or fixture prerequisites are named below without dumping process details. */ }
finally {
  // What the background service and the space's agent host wrote, without anything secret in it: these are a made-up account's own logs.
  const daemon = join(homedir(), '.cotal', 'daemon');
  if (!windows && existsSync(daemon)) for (const file of readdirSync(daemon, { recursive: true })) if (/(daemon|manager)\.log$/.test(file) && !/runtimes/.test(file)) {
    const text = readFileSync(join(daemon, file), 'utf8'); writeFileSync(join(artifacts, file.replace(/[\\/]/g, '_')), text);
    for (const line of text.split('\n').slice(-45)) console.log(`log ${file.split('/').at(-1)} ${line.slice(0, 420)}`);
  }
  if (!windows) { const { stdout } = await execute('ss', ['-tnpH', 'state', 'established']).catch(() => ({ stdout: '' })); console.log(`info connections of what is left: ${stdout.split('\n').filter(line => linuxLeft.some(pid => line.includes(`pid=${pid},`))).length}`); }
  model?.close(); host?.kill(); await closeWindow?.().catch(() => {}); }
for (const label of labels) if (!results.has(label)) await step(label, false, () => {});
const ok = labels.every(label => results.get(label) === 'PASS');
console.log(`RESULT ${windows ? 'windows' : 'ubuntu'}-${appName} app=${actualVersion} installer-to-first-answer=${launched && answeredAt ? `${seconds(answeredAt - launched)}s` : 'not reached'} ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
