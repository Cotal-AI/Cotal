import { readFileSync, readdirSync } from 'node:fs';

const target = '0.255.1';
const state = '/var/lib/cotal-package-update';
const settings = '#settings-update-summary';

/** Use the seat label and the released connector's Node entry to identify the agent host. */
export function agentProcesses(agent) {
  const found = [];
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      if (!env.includes(`COTAL_NAME=${agent}`)) continue;
      const [, script] = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!script || !/[/\\]connector-codex[/\\]dist[/\\]host\.js$/.test(script)) continue;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
      if (stat[0] !== 'Z' && /^\d+$/.test(stat[19])) found.push({ pid, start: stat[19], parent: stat[1] });
    } catch { /* A process exited or belongs to another user. */ }
  }
  return found.filter(({ parent }) => !found.some(({ pid }) => pid === parent)).map(({ pid, start }) => ({ pid, start }));
}

function runPointer(name) {
  try { return JSON.parse(readFileSync(`${state}/${name}`, 'utf8')).run; } catch { return undefined; }
}

function verifiedInstall(invocation, mode) {
  const run = runPointer('last-installed.json');
  if (!run || run !== runPointer('last-install.json') || !/^[0-9a-f]{32}$/.test(run)) return false;
  if (invocation && run !== invocation) return false;
  try {
    const record = JSON.parse(readFileSync(`${state}/runs/${run}.json`, 'utf8'));
    return record.run === run && record.mode === mode && record.state === 'ended' && record.outcome === 'installed'
      && record.installedBefore === '0.254.0' && record.installedAfter === target;
  } catch { return false; }
}

async function windowSession(execute, env, rpm) {
  const command = async args => (await execute('loginctl', args, { env, timeout: 8_000 })).stdout;
  try {
    const sessions = (await command(['list-sessions', '--no-legend', '--no-pager'])).trim().split('\n').filter(Boolean);
    console.log(`logind session count: ${sessions.length}`);
    const output = await command(['show-session', env.XDG_SESSION_ID || 'auto', '--property=Active,Remote,Seat']);
    const data = Object.fromEntries(output.trim().split('\n').map(line => line.split('=')));
    const active = data.Active === 'yes', remote = data.Remote === 'yes';
    const seat = /^seat[0-9]+$/.test(data.Seat ?? '') ? data.Seat : 'none';
    console.log(`window session: Active=${active ? 'yes' : 'no'} Remote=${data.Remote === undefined ? 'unknown' : remote ? 'yes' : 'no'} Seat=${seat}`);
    return !rpm && active && data.Remote === 'no' && seat === 'seat0';
  } catch {
    console.log('window session: no readable logind session');
    return false;
  }
}

async function updateJournal(execute, env) {
  try {
    const { stdout } = await execute('sudo', ['-n', 'journalctl', '--no-pager', '-o', 'cat', '-n', '16',
      '-u', 'polkit', '-u', 'cotal-package-update@*'], { env, timeout: 10_000, maxBuffer: 128 * 1024 });
    console.log(`polkit and package updater journal:\n${stdout.trim().slice(-3000) || '(no entries)'}`);
  } catch { console.log('polkit and package updater journal: unavailable'); }
}

/** Test the installed package's stock update source and native install unit, without editing its policy or repository. */
export async function packageUpdate(options) {
  const { rpm, getPage, cli, ask, step, until, check, execute, env, processes, agent, reopen, observedVersion, secondReply } = options;
  const page = getPage();
  const windowRoute = await windowSession(execute, env, rpm) && Boolean(page);
  const routeReason = rpm ? 'the Fedora container has no local seat' : env.TRIAL_SEAT_REASON || 'the window has no active local seat0 session';
  const codes = (await ask('state')).codes;
  const packageVersion = async () => {
    const [program, args] = rpm ? ['rpm', ['-q', '--queryformat', '%{VERSION}', 'cotal']]
      : ['dpkg-query', ['-W', '-f=${Version}', 'cotal']];
    return (await execute(program, args, { env, timeout: 8_000 })).stdout.trim();
  };
  const sourceReady = await step('update-source', true, async () => {
    const file = rpm ? '/usr/lib/Cotal/cotal.repo' : '/usr/lib/Cotal/cotal.sources';
    const source = readFileSync(file, 'utf8');
    const trusted = rpm ? /^baseurl=https:\/\/packages\.cotal\.ai\/rpm\//m.test(source) : /^URIs:\s+https:\/\/packages\.cotal\.ai\/apt\/?\s*$/m.test(source);
    check(trusted && await packageVersion() === '0.254.0', 'The published source package and stock signed repository are required.');
    check(processes.length === 1, `Expected one Codex agent host before updating; found ${processes.length}.`);
    console.log('STAND-IN: enable automatic package updates | starting the installed enable unit as root.');
    await execute('sudo', ['-n', 'systemctl', 'start', 'cotal-package-update@enable.service'], { env, timeout: 45_000 });
    await execute('sudo', ['-n', 'test', '!', '-e', `${state}/automatic-off`], { env, timeout: 8_000 });
    return 'published 0.254.0, official repository, automatic installs on';
  });
  await step('update-offer', sourceReady && windowRoute, async () => {
    try {
      await page.locator('#view-settings').click({ timeout: 10_000 });
      await page.locator('#check-updates').click({ timeout: 15_000 });
      await until(async () => {
        const text = await page.locator(settings).innerText({ timeout: 2_000 }).catch(() => '');
        check(!/couldn.t check for updates/i.test(text), text);
        return text.includes(`Cotal ${target} is available.`);
      }, 120_000,
        'The released window did not offer exactly Cotal 0.255.1.');
      return 'pressed Check now in Settings with automatic updates on';
    } catch (error) { await updateJournal(execute, env); throw error; }
  }, windowRoute ? undefined : routeReason);
  let onDisk = false;
  await step('install-update', sourceReady, async () => {
    const previous = runPointer('last-install.json');
    let invocation;
    console.log('STAND-IN: package updater timer | starting the installed scheduled unit as root.');
    // Every sentence that the open window shows about the update, with the time since the package was replaced.
    let replaced, watching = true, last = '';
    const watch = (async () => {
      if (!page) return;
      await page.locator('#view-settings').click({ timeout: 10_000 }).catch(() => {});
      while (watching) {
        if (!replaced && await packageVersion().catch(() => '') === target) { replaced = Date.now(); console.log('WINDOW: the package manager names the new version now'); }
        const text = (await page.locator(settings).innerText({ timeout: 2_000 }).catch(() => last)).replace(/\s+/g, ' ');
        if (text !== last) console.log(`WINDOW ${replaced ? `${((Date.now() - replaced) / 1000).toFixed(1)} s after` : 'before'}: ${text}`);
        last = text; await new Promise(done => setTimeout(done, 250));
      }
    })();
    await execute('sudo', ['-n', 'systemctl', 'start', 'cotal-package-update@scheduled.service'], { env, timeout: 590_000 });
    await until(async () => {
      const current = runPointer('last-install.json');
      if (current && current !== previous) invocation ??= current;
      return invocation && await packageVersion().catch(() => '') === target && verifiedInstall(invocation, 'scheduled');
    }, 590_000,
      'The package updater did not commit the requested install.');
    onDisk = true;
    if (page) {
      await page.locator('#view-settings').click({ timeout: 10_000 });
      await until(async () => (await page.locator(settings).innerText({ timeout: 2_000 }).catch(() => '')).includes(`Cotal ${target} is installed.`), 90_000,
        'The open window did not say Cotal 0.255.1 is installed.');
      await new Promise(done => setTimeout(done, 20_000)); watching = false; await watch;
      check(last.includes(`Cotal ${target} is installed. Quit and open this app again to use the new version.`), `The open window did not name the next step: ${last}`);
      // What does the window of the old version say about itself, and what does it answer to a press?
      const words = async view => { await page.locator(view).click({ timeout: 10_000 }).catch(() => {}); await new Promise(done => setTimeout(done, 4_000)); return (await page.locator('main').innerText({ timeout: 5_000 }).catch(error => String(error))).replace(/\s+/g, ' ').slice(0, 1_500); };
      console.log('old window, Settings:', await words('#view-settings'));
      console.log('old window, Home:', await words('#view-connection'));
      await page.getByRole('switch', { name: 'Use Rocket on this computer' }).click({ timeout: 10_000 }).catch(error => console.log('old window, no switch:', String(error).slice(0, 200)));
      console.log('old window, Home after a press on the switch of Rocket:', await words('#view-connection'));
      const rocket = page.getByRole('switch', { name: 'Use Rocket on this computer' });
      if (await rocket.isChecked({ timeout: 5_000 }).catch(() => undefined) === false) { console.log('old window: the press turned Rocket off; pressing again'); await rocket.click({ timeout: 10_000 }).catch(() => {}); console.log('old window, Home after the second press:', await words('#view-connection')); }
      console.log('old window, Apps:', await words('#view-apps'));
      return 'the scheduled unit committed Cotal 0.255.1; the open window confirmed it';
    }
    return 'the scheduled unit committed Cotal 0.255.1';
  });
  const reopened = await step('reopen-updated-window', onDisk && Boolean(page), async () => {
    await reopen();
    const newPage = getPage();
    await newPage.locator('#view-settings').click({ timeout: 30_000 });
    await until(async () => (await newPage.locator('main').innerText({ timeout: 2_000 })).includes(`Cotal ${target}`), 60_000,
      'The reopened Settings did not show the new app version.');
    observedVersion(target);
    return 'reopened the app and read Cotal 0.255.1 in Settings';
  }, !page ? 'no driven window; the new service version is checked below' : undefined);
  await step('dismiss-update-line', reopened, async () => {
    const newPage = getPage(), line = newPage.locator('#applied-update');
    await newPage.locator('#view-connection').click({ timeout: 15_000 });
    await until(async () => (await line.innerText({ timeout: 2_000 }).catch(() => '')).includes(`Updated to Cotal ${target}`), 60_000, 'Home did not say how the update ended.');
    await newPage.getByRole('button', { name: 'Dismiss' }).click({ timeout: 10_000 });
    await until(async () => await line.count() === 0, 10_000, 'Dismiss did not remove the line.');
    return 'one press on Dismiss removed the line about the last update';
  }, !page ? 'no driven window' : undefined);
  await step('space-after-update', onDisk && (reopened || !page), async () => {
    if (getPage()) {
      const newPage = getPage();
      await newPage.locator('#view-connection').click({ timeout: 15_000 });
      await until(() => newPage.getByRole('switch', { name: 'Use Rocket on this computer' }).isChecked({ timeout: 1_000 }).catch(() => false), 30_000,
        'Rocket did not return enabled in the reopened window.');
    }
    const status = await until(async () => {
      const output = await cli(['daemon', 'status', '--json'], 5_000).catch(() => undefined);
      if (!output) return undefined;
      const raw = JSON.parse(output).result;
      return raw?.version === target && raw.managers?.some(manager => manager.space === 'rocket-trial' && manager.state === 'answering') && raw;
    }, 90_000, 'The new service did not report Rocket answering.');
    const seen = await ask('state');
    check(seen.desired.includes('rocket-trial') && seen.codes === codes, 'Rocket was turned off or asked for a new sign-in.');
    if (!page) observedVersion(status.version);
    return page ? 'Rocket was enabled and answering without signing in again' : 'through the command line; Rocket was enabled and answering without signing in again';
  });
  const same = await step('same-agent', onDisk, async () => {
    const after = agentProcesses(agent);
    check(after.length === 1 && after[0].pid === processes[0].pid && after[0].start === processes[0].start, 'The original Codex agent host did not survive.');
    return 'the Codex agent host PID and kernel start time are unchanged';
  });
  await step('second-reply', same, secondReply);
  // What the command line says about the extensions after an update of the app alone.
  for (const [when, args] of [['right after the update', ['--version']], ['an ordinary command', ['ps', '--json']], ['after it', ['--version']]])
    console.log(`COMMAND LINE, ${when}:\n${String(await cli(args, 120_000).catch(error => `${error.message}\n${error.stdout ?? ''}`)).slice(0, 1200)}`);
}
