// One cell on a fresh computer: the version N works, and the update to the next one does what the cell says.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [cell, first, next] = process.argv.slice(2);
const local = process.env.LOCALAPPDATA, root = join(local, 'Cotal'), setup = join(local, 'CotalSetup'), node = join(root, 'node.exe'), cli = join(root, 'runtime', 'dist', 'cotal.js');
const began = Date.now(), say = text => console.log(`${((Date.now() - began) / 1000).toFixed(1)}s ${text}`);
let bad = 0;
const check = (name, ok, got) => { say(`${ok ? 'PASS' : 'BAD'} ${name}${ok ? '' : `: ${JSON.stringify(got)?.slice(0, 600)}`}`); if (!ok) bad++; };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_') && !['NODE_OPTIONS', 'NODE_PATH', 'PSModulePath'].includes(key)));
Object.assign(env, { COTAL_TELEMETRY: 'off', DO_NOT_TRACK: '1' });
const run = (file, args, ms) => new Promise(resolve => {
  const at = Date.now(), child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { out += data; });
  const timer = setTimeout(() => { out += ' [time limit]'; child.kill(); }, ms);
  child.on('error', error => { clearTimeout(timer); resolve({ code: null, out: String(error), ms: Date.now() - at }); });
  child.on('exit', code => { clearTimeout(timer); setTimeout(() => resolve({ code, out, ms: Date.now() - at }), 200); });
});
const read = file => { try { return readFileSync(file, 'utf8').trim(); } catch { return undefined; } };
const json = file => { try { return JSON.parse(read(file)); } catch { return undefined; } };
const versionOf = file => /_(\d+\.\d+\.\d+)_/.exec(file)[1];
const N = versionOf(first), M = versionOf(next);
const listed = () => { try { return /DisplayVersion\s+REG_SZ\s+(\S+)/.exec(execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Cotal', '/v', 'DisplayVersion'], { encoding: 'utf8', windowsHide: true }))?.[1]; } catch { return undefined; } };
const installed = () => json(join(root, 'runtime', 'package.json'))?.version;
const status = async () => { const answer = await run(node, [cli, 'daemon', 'status', '--json'], 30_000); try { return JSON.parse(answer.out).result ?? {}; } catch { return { none: answer.out.slice(0, 200), code: answer.code }; } };
const until = async (look, seconds) => { const end = Date.now() + seconds * 1000; for (;;) { const got = await look(); if (got || Date.now() > end) return got; await delay(1000); } };
const answers = async version => until(async () => (await status()).version === version, 90);
const task = () => { try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$s=New-Object -ComObject Schedule.Service;$s.Connect();$s.GetFolder('\\').GetTasks(1)|?{$_.Name -like 'cotal-daemon-*'}|%{\"enabled=$($_.Enabled) instances=$($_.GetInstances(0).Count)\"}"], { encoding: 'utf8', windowsHide: true, env }).trim(); } catch (error) { return String(error).slice(0, 200); } };
const trial = how => how ? writeFileSync(join(local, 'cotal-trial.txt'), how) : rmSync(join(local, 'cotal-trial.txt'), { force: true });
const update = async (file, ...how) => {
  rmSync(join(setup, 'helper.log'), { force: true });
  say(`setup ${versionOf(file)} ${how.join(' ')} starts`);
  return outcome('setup', await run(file, how, 900_000));
};
const outcome = (what, ran) => {
  const result = json(join(setup, 'result.json'));
  say(`${what} ended with ${ran.code} after ${Math.round(ran.ms / 1000)} s: ${JSON.stringify(result && { outcome: result.outcome, code: result.code, message: result.message, from: result.fromVersion, to: result.toVersion })}`);
  for (const line of (read(join(setup, 'helper.log')) ?? '').split('\n').filter(line => line.includes('"mode"'))) say(`  ${line}`);
  say(`  installed ${installed()}, Windows lists ${listed()}, task ${task()}, kept ${existsSync(join(root, 'cotal-previous'))}, handover ${existsSync(join(setup, 'service-update.json'))}, left out ${read(join(setup, 'left-out.json'))}`);
  say(`  starts of the new version: ${(read(join(local, 'cotal-trial.log')) ?? 'none').split('\n').map(line => line.slice(11)).join(' | ')}`);
  return { ...ran, result };
};
const files = folder => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;

process.on('uncaughtException', error => { say(`BAD the trial itself failed: ${error.stack}`); process.exit(1); });
// What this account's own settings of Windows give to every program that Task Scheduler starts.
const account = (name, value) => execFileSync('reg', value ? ['add', 'HKCU\\Environment', '/v', name, '/t', 'REG_SZ', '/d', value, '/f'] : ['delete', 'HKCU\\Environment', '/v', name, '/f'], { windowsHide: true, stdio: 'ignore' });
const chosen = join(local, 'chosen settings'), otherHome = join(local, 'another home'), stampOf = folder => join(folder, 'seed', 'stamp.json');
const saw = () => (read(join(local, 'cotal-trial-folders.log')) ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line));
if (cell.startsWith('settings')) { account('XDG_CONFIG_HOME', chosen); env.XDG_CONFIG_HOME = chosen; }
const fresh = await run(first, ['/S'], 300_000);
check(`${N} installs`, fresh.code === 0 && installed() === N, { fresh, installed: installed() });
if (cell === 'homes') {
  account('COTAL_HOME', otherHome);
  const asked = await run(node, [cli, 'daemon', 'install', '--json'], 180_000);
  say(`info setting up while the account names another Cotal home, asked as the app asks: ${asked.code} ${asked.out.replace(/\s+/g, ' ').slice(0, 700)}`);
  account('COTAL_HOME');
}
const service = await run(node, [cli, 'daemon', 'install', '--json'], 180_000);
check(`the background service of ${N} answers`, await answers(N), service);
// A folder of the person's own, in the installation folder.
const mine = join(root, 'previous', 'mine.txt');
mkdirSync(join(root, 'previous')); writeFileSync(mine, 'mine');
const before = { files: files(join(root, 'runtime')), listed: listed() };
say(`before: ${JSON.stringify(before)}, task ${task()}`);
const back = async (ran, why, listedAs = N) => {
  check('setup says that it went back', ran.code === 26 && ran.result?.code === 26 && ran.result.outcome === 'went-back', ran);
  check('and why', why.test(ran.result?.message ?? ''), ran.result?.message);
  check(`${N} is installed again, all of it`, installed() === N && files(join(root, 'runtime')) === before.files, [installed(), files(join(root, 'runtime')), before.files]);
  check('Windows lists that version', listed() === listedAs, listed());
  check('its background service runs', await answers(N), await status());
  check('the service starts by itself again', /enabled=True/i.test(task()), task());
  check('the version that failed is left out', json(join(setup, 'left-out.json'))?.version === M, read(join(setup, 'left-out.json')));
  check('no handover is left', !existsSync(join(setup, 'service-update.json')) && !existsSync(join(setup, 'previous.json')), readdirSync(setup));
  check('nothing of the failed version is left', await until(() => !existsSync(join(root, 'cotal-previous')), 90), existsSync(join(root, 'cotal-previous')) && readdirSync(join(root, 'cotal-previous')));
};
const forward = async ran => {
  check('the update goes through', ran.code === 0 && ran.result?.code === 0 && installed() === M && listed() === M, [ran.code, ran.result, installed(), listed()]);
  check(`the background service of ${M} runs`, await answers(M), await status());
  check('the version before is deleted', await until(() => !existsSync(join(root, 'cotal-previous')), 90), existsSync(join(root, 'cotal-previous')) && readdirSync(join(root, 'cotal-previous')));
  check('no version is left out', !existsSync(join(setup, 'left-out.json')), read(join(setup, 'left-out.json')));
};
const forwardAfter = async ran => {
  check('the update is finished', ran.result?.code === 0 && ran.result.outcome === 'updated' && installed() === M && listed() === M, [ran.result, installed(), listed()]);
  check(`the background service of ${M} runs`, await answers(M), await status());
  check('no version is left out, and nothing is open any more', !existsSync(join(setup, 'left-out.json')) && !existsSync(join(setup, 'service-update.json')) && !existsSync(join(setup, 'previous.json')) && !existsSync(join(root, 'cotal-previous', 'runtime')), readdirSync(setup));
};
if (cell === 'works') {
  await forward(await update(next, '/S', '/UPDATE'));
  check("the person's own folder is still there after the update", read(mine) === 'mine', readdirSync(root));
  // What a cut-off update can leave, and then the uninstall.
  mkdirSync(join(root, 'cotal-previous', 'runtime'), { recursive: true }); writeFileSync(join(root, 'cotal-previous', 'runtime', 'left.txt'), 'left');
  const gone = await run(join(root, 'uninstall.exe'), ['/S'], 600_000);
  check('the uninstall is done', await until(() => !listed() && !existsSync(join(root, 'cotal-desktop.exe')), 180), [gone, listed(), readdirSync(root)]);
  await delay(3_000);
  say(`info left in the installation folder: ${existsSync(root) ? readdirSync(root).join(', ') : 'nothing'}`);
  check('nothing of the version before is left', !existsSync(join(root, 'cotal-previous')), existsSync(join(root, 'cotal-previous')) && readdirSync(join(root, 'cotal-previous')));
}
else if (cell === 'ends') {
  trial('ends');
  await back(await update(next, '/S', '/UPDATE'), /ended twice right after its start/);
  trial();
  const again = await update(next, '/S', '/UPDATE');
  check('an automatic update leaves that version out', again.code === 21 && /did not work on this computer before/.test(again.result?.message ?? '') && installed() === N && await answers(N), [again.code, again.result, installed()]);
  const by = await update(next, '/S');
  await forward(by);
} else if (cell === 'window') {
  // As the app does it: the setup with its bar, and the app opened again at the end.
  trial('ends');
  await back(await update(next, '/P', '/UPDATE', '/R', '/ARGS', '--background'), /ended twice right after its start/);
} else if (cell === 'hangs') { trial('hangs'); await back(await update(next, '/S', '/UPDATE'), /did nothing for 2 minutes/); }
else if (cell === 'by-hand') { trial('ends'); await back(await update(next, '/S'), /ended twice right after its start/); }
else if (cell === 'slow') {
  trial('slow');
  const ran = await update(next, '/S', '/UPDATE');
  check('a version that is only slow stays', [0, 23].includes(ran.code) && installed() === M && listed() === M, [ran.code, ran.result, installed()]);
  check(`the background service of ${M} runs`, await answers(M), await status());
  check('no version is left out', !existsSync(join(setup, 'left-out.json')), read(join(setup, 'left-out.json')));
} else if (cell === 'strict') {
  trial('strict');
  const ran = await update(next, '/S', '/UPDATE');
  check('setup stays with the new version and says why', ran.code === 23 && /Going back to Cotal \S+ was not possible: Cotal \S+ saved something that Cotal \S+ may not be able to read/.test(ran.result?.message ?? '') && installed() === M && listed() === M, [ran.code, ran.result, installed(), listed()]);
  trial();
  check('its service starts by itself once it can', await until(async () => (await status()).version === M, 150), await status());
} else if (cell === 'settings') {
  say(`info settings: chosen ${existsSync(stampOf(join(chosen, 'cotal')))}, usual ${existsSync(stampOf(join(process.env.APPDATA, 'Cotal')))}`);
  trial('settings');
  const ran = await update(next, '/S', '/UPDATE');
  check('the service keeps its settings where the account says', saw().length > 0 && saw().every(({ settings }) => settings === join(chosen, 'cotal')), saw());
  check('the new version changed a file there', read(stampOf(join(chosen, 'cotal'))) !== undefined);
  check('setup stays with the new version and says why', ran.code === 23 && /saved something that Cotal \S+ may not be able to read/.test(ran.result?.message ?? '') && installed() === M, [ran.code, ran.result, installed()]);
} else if (cell === 'settings-back') {
  trial('ends');
  await back(await update(next, '/S', '/UPDATE'), /ended twice right after its start/);
} else if (cell === 'homes') {
  account('COTAL_HOME', otherHome); account('XDG_CONFIG_HOME', chosen);
  trial('strict');
  const ran = await update(next, '/S', '/UPDATE');
  check('what the account says reaches the service', saw().length > 0 && saw().every(({ settings }) => settings === join(chosen, 'cotal')), saw());
  check('but no other Cotal home does', saw().every(({ home, given }) => home === join(local, 'Cotal') && given === null) && !existsSync(otherHome), [saw(), existsSync(otherHome)]);
  check('so setup sees the changed file and stays with the new version', ran.code === 23 && /saved something that Cotal \S+ may not be able to read/.test(ran.result?.message ?? '') && installed() === M, [ran.code, ran.result, installed()]);
} else if (cell === 'damaged') {
  trial('hangs');
  const spoil = setInterval(() => { const file = join(root, 'cotal-previous', 'runtime', 'dist', 'cotal.js'); if (existsSync(file) && existsSync(join(local, 'cotal-trial.log'))) { clearInterval(spoil); appendFileSync(file, '\n// changed\n'); say('the kept version was changed'); } }, 500);
  const ran = await update(next, '/S', '/UPDATE');
  check('a kept version that changed is not used', ran.code === 23 && /Going back to Cotal \S+ was not possible/.test(ran.result?.message ?? '') && installed() === M, [ran.code, ran.result, installed()]);
} else if (cell === 'stopped') {
  const stop = await run(node, [cli, 'daemon', 'stop', '--yes', '--json'], 120_000);
  say(`stop: ${stop.code} ${stop.out.slice(0, 200)}, task ${task()}`);
  trial('ends');
  const ran = await update(next, '/S', '/UPDATE');
  check('a service that the person had stopped stays stopped', ran.code === 0 && installed() === M && !existsSync(join(local, 'cotal-trial.log')), [ran.code, ran.result, installed(), read(join(local, 'cotal-trial.log'))]);
  await delay(75_000);
  check('and a minute later too', !existsSync(join(local, 'cotal-trial.log')), read(join(local, 'cotal-trial.log')));
} else if (cell === 'first-hop') {
  // A released version that doesn't know this yet.
  trial('ends');
  const ran = await update(next, '/S', '/UPDATE');
  check('from a version without this, setup says as before that the service has not answered', ran.code !== 0 && ran.code !== 26 && installed() === M && !existsSync(join(root, 'cotal-previous')), [ran.code, ran.result, installed()]);
}
// The computer goes off in the middle ----------------------------------------------------------------------------------------------
const before26 = join(root, 'cotal-previous', 'cotal-desktop.exe'), system = join(process.env.SystemRoot, 'System32'), RUN_ONCE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const entry = () => { try { return /!CotalSetup\s+REG_SZ\s+(.+?)\s*\r?\n/.exec(execFileSync('reg', ['query', RUN_ONCE, '/v', '!CotalSetup'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }))?.[1]; } catch { return undefined; } };
const processes = () => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, env, maxBuffer: 16 * 1024 * 1024 }));
const inside = path => path?.toLowerCase().startsWith(`${root.toLowerCase()}\\`);
const end = pid => { try { process.kill(pid); } catch { /* it has ended */ } };
/** The process, and all that it started. */
const family = (rows, pid) => { const all = [pid]; for (const one of all) for (const row of rows) if (row.ParentProcessId === one && !all.includes(row.ProcessId)) all.push(row.ProcessId); return all; };
const off = async (first, known) => {
  for (const pid of known ?? family(processes(), first)) end(pid);
  for (const row of processes()) if (inside(row.ExecutablePath) || row.Name === 'runonce.exe') end(row.ProcessId);
  await delay(1_000);
  say(`the computer went off: installed ${installed()}, phase ${json(join(setup, 'service-update.json'))?.phase}, all files copied ${json(join(setup, 'service-update.json'))?.copied}, left ${processes().filter(row => inside(row.ExecutablePath)).length} programs`);
};
const resumes = () => processes().some(row => row.ExecutablePath?.toLowerCase() === before26.toLowerCase());
const resumed = () => (read(join(setup, 'helper.log')) ?? '').includes('"mode":"resume"');
/** The next sign-in: Windows runs what the entry says. */
const signIn = async (wait = true) => {
  const at = Date.now(), line = entry();
  check('Windows has the entry', line === `"${before26}" --finish-setup`, line);
  rmSync(join(setup, 'helper.log'), { force: true });
  spawn(join(system, 'runonce.exe'), ['/AlternateShellStartup'], { env, stdio: 'ignore' }).on('error', error => say(`info ${error}`));
  if (await until(() => resumes() || resumed(), 30)) say('info Windows ran its entries');
  else {
    say('info Windows did not run its entries here, so the line itself runs');
    spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { env, stdio: 'ignore', windowsVerbatimArguments: true });
    check('it starts', await until(() => resumes() || resumed(), 30));
  }
  if (!wait) return undefined;
  await until(() => !resumes() && resumed(), 600);
  const ran = outcome('the version before', { code: null, ms: Date.now() - at });
  check('the entry is gone', await until(() => !entry(), 20), entry());
  return ran;
};
const start = (...how) => { rmSync(join(setup, 'helper.log'), { force: true }); say(`setup ${M} ${how.join(' ')} starts`); return spawn(next, how, { env, stdio: 'ignore' }); };
const soon = async (look, ms) => { const end = Date.now() + ms; while (!look()) { if (Date.now() > end) return false; await delay(5); } return true; };
const newRuns = () => existsSync(join(local, 'cotal-trial.log'));
const cutBack = async (ran, why, leftOut) => {
  check('it went back', ran.result?.code === 26 && ran.result.outcome === 'went-back' && ran.result.message.startsWith(`The update to Cotal ${M} did not work, so Cotal ${N} is installed again`), ran);
  check('and says why', why.test(ran.result?.message ?? ''), ran.result?.message);
  check(`${N} is installed again, all of it`, installed() === N && files(join(root, 'runtime')) === before.files, [installed(), files(join(root, 'runtime')), before.files]);
  check('Windows lists that version', listed() === N, listed());
  check('its background service runs', await answers(N), await status());
  check('the service starts by itself again', /enabled=True/i.test(task()), task());
  check(leftOut ? 'the version that failed is left out' : 'the version is no failed one', (json(join(setup, 'left-out.json'))?.version === M) === leftOut, read(join(setup, 'left-out.json')));
  check('nothing is open any more', !existsSync(join(setup, 'service-update.json')) && !existsSync(join(setup, 'previous.json')) && !existsSync(join(root, 'cotal-previous', 'runtime')), [readdirSync(setup), existsSync(join(root, 'cotal-previous')) && readdirSync(join(root, 'cotal-previous'))]);
  say(`info left in cotal-previous: ${existsSync(join(root, 'cotal-previous')) ? readdirSync(join(root, 'cotal-previous')).join(', ') : 'nothing'}`);
};
const copying = async () => {
  const child = start('/S', '/UPDATE');
  check('the version before is set aside', await soon(() => existsSync(join(root, 'cotal-previous', 'runtime')), 120_000));
  await soon(() => existsSync(join(root, 'runtime', 'package.json')) || existsSync(join(root, 'runtime', 'dist')), 60_000);
  await off(child.pid);
};
const finishing = async how => {
  trial(how);
  const child = start('/S', '/UPDATE');
  check('the new version was started', await soon(newRuns, 300_000));
  return child;
};
if (cell === 'cut-copy') { await copying(); await cutBack(await signIn(), /What happened: Setup was cut off before it had checked the new files\.$/, false); }
else if (cell === 'cut-works') { const child = await finishing('hangs'); await off(child.pid); trial(); await forwardAfter(await signIn()); }
else if (cell === 'cut-hangs') { const child = await finishing('hangs'); await off(child.pid); await cutBack(await signIn(), /did nothing for 2 minutes\.$/, true); }
else if (cell === 'cut-twice') {
  const child = await finishing('hangs');
  await off(child.pid);
  const starts = read(join(local, 'cotal-trial.log')).split('\n').length;
  await signIn(false);
  check('the new version has one more try', await until(() => json(join(setup, 'previous.json'))?.resumed === true && read(join(local, 'cotal-trial.log')).split('\n').length > starts, 90));
  for (const row of processes()) if (row.Name === 'runonce.exe') end(row.ProcessId);
  await off(processes().find(row => row.ExecutablePath?.toLowerCase() === before26.toLowerCase())?.ProcessId ?? -1);
  await cutBack(await signIn(), new RegExp(`What happened: The computer went off before Cotal ${M.replaceAll('.', '\\.')} had shown that it works\\.$`), true);
} else if (cell === 'cut-swap') {
  const child = await finishing('ends'), known = family(processes(), child.pid);
  check('the swap begins', await soon(() => existsSync(join(root, 'cotal-previous', 'replaced', 'runtime')), 120_000));
  await off(child.pid, known);
  say(`info the swap was cut off: mark ${json(join(setup, 'previous.json'))?.swapping}, in replaced ${readdirSync(join(root, 'cotal-previous', 'replaced')).join(', ')}`);
  await cutBack(await signIn(), /What happened: The computer went off before/, true);
} else if (cell === 'cut-open') {
  // Nobody signs in again: the person opens the app.
  for (const hive of ['HKCU', 'HKLM']) execFileSync('reg', ['add', `${hive}\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments`, '/v', 'cotal-desktop.exe', '/t', 'REG_SZ', '/d', '--remote-debugging-port=9333', '/f']);
  await copying();
  rmSync(join(setup, 'helper.log'), { force: true });
  const at = Date.now();
  say('the app is opened');
  spawn(join(root, 'cotal-desktop.exe'), [], { env, stdio: 'ignore' }).on('error', error => say(`BAD ${error}`));
  check('the version before takes over', await until(() => resumes() || resumed(), 30));
  await until(() => !resumes() && resumed(), 600);
  await cutBack(outcome('the version before', { code: null, ms: Date.now() - at }), /What happened: Setup was cut off before it had checked the new files\.$/, false);
  check('the entry is gone', !entry(), entry());
  // The background service runs in the same program, with an argument of its own.
  const apps = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='cotal-desktop.exe'\" | ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; \"$($_.ProcessId) window=$($p.MainWindowHandle) title=$($p.MainWindowTitle) $($_.CommandLine)\" }"], { encoding: 'utf8', windowsHide: true, env }).trim().split(/\r?\n/);
  check('the app is open again', await until(() => apps().some(line => / --setup-finished/.test(line)), 30), apps());
  await delay(5_000);
  for (const line of apps()) say(`info ${line}`);
  say(`info WebView programs: ${processes().filter(row => row.Name === 'msedgewebview2.exe').length}`);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${join(local, 'cotal-trial-screen.png')}')`], { windowsHide: true, env });
  const page = await until(async () => { try { return (await (await fetch('http://127.0.0.1:9333/json')).json()).find(target => target.type === 'page'); } catch { return undefined; } }, 60);
  check('its window can be read', Boolean(page), page);
  if (page) {
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const ask = (method, params) => new Promise(resolve => { const mine = ++id, timer = setTimeout(() => resolve(undefined), 10_000), heard = event => { const reply = JSON.parse(event.data); if (reply.id === mine) { clearTimeout(timer); socket.removeEventListener('message', heard); resolve(reply.result); } }; socket.addEventListener('message', heard); socket.send(JSON.stringify({ id: mine, method, params })); });
    const text = async css => (await ask('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(css)})?.innerText ?? ''`, returnByValue: true }))?.result?.value ?? '';
    const row = await until(async () => { const found = await text('#applied-update'); return found.includes(M) ? found : undefined; }, 90);
    check('the window says which version runs now', row?.includes(`The update to Cotal ${M} didn't work, so Cotal went back to ${N}.`), row ?? await text('body'));
    say(`info the row: ${JSON.stringify(row)}`);
    const picture = await ask('Page.captureScreenshot', { format: 'png' });
    if (picture) writeFileSync(join(local, 'cotal-trial-window.png'), Buffer.from(picture.data, 'base64'));
  }
}
if (cell === 'held') {
  // Another program holds a file of the new version, so the copy ends partway. The app that opens is the version before, beside an incomplete runtime.
  for (const hive of ['HKCU', 'HKLM']) execFileSync('reg', ['add', `${hive}\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments`, '/v', 'cotal-desktop.exe', '/t', 'REG_SZ', '/d', '--remote-debugging-port=9333', '/f']);
  // The update server can't be reached, so the app can't put it right by itself, and its message stands.
  appendFileSync(join(process.env.SystemRoot, 'System32', 'drivers', 'etc', 'hosts'), '\r\n127.0.0.1 github.com\r\n'); execFileSync('ipconfig', ['/flushdns'], { stdio: 'ignore' });
  // As the app writes it before it starts setup.
  const record = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-apply.json');
  mkdirSync(join(record, '..'), { recursive: true });
  writeFileSync(record, JSON.stringify({ schema: 1, from: N, target: M, phase: 'installing', reopen: true, relaunchPending: true, reason: null }));
  const release = join(local, 'cotal-trial-release.txt'), heldFile = join(root, 'runtime', 'dist', 'cotal.js');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $kept='${join(root, 'cotal-previous', 'runtime')}'; $file='${heldFile}'; $end=(Get-Date).AddMinutes(3)
    while(-not (Test-Path $kept) -and (Get-Date) -lt $end){ Start-Sleep -Milliseconds 5 }
    New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
    $stream=$null; while(-not $stream -and (Get-Date) -lt $end){ try { $stream=[IO.File]::Open($file,'OpenOrCreate','Read','Read') } catch { Start-Sleep -Milliseconds 5 } }
    "holds $((Get-Date).ToString('o')), it has $($stream.Length) bytes"
    while(-not (Test-Path '${release}')){ Start-Sleep -Milliseconds 200 }
    $stream.Dispose(); 'let go'`], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let held = ''; holder.stdout.on('data', data => { held += data; say(`info holder: ${String(data).trim()}`); }); holder.stderr.on('data', data => say(`info holder: ${String(data).trim()}`));
  await delay(2_000);
  const ran = await update(next, '/P', '/UPDATE', '/R', '/ARGS', '--background');
  check('setup says that it stopped partway', ran.code === 25 && ran.result?.code === 25, [ran.code, ran.result]);
  say(`info stopped-partway.txt: ${read(join(setup, 'stopped-partway.txt'))}`);
  const now = existsSync(join(root, 'runtime')) ? files(join(root, 'runtime')) : 0, size = file => { try { return readFileSync(file).length; } catch { return -1; } };
  say(`info runtime now: ${now} files (before ${before.files}), version ${installed()}, cotal.js ${size(heldFile)} bytes; kept: ${readdirSync(join(root, 'cotal-previous')).join(', ')}; record ${read(record)}`);
  check('the version before is still set aside, all of it', existsSync(join(root, 'cotal-previous', 'runtime')) && files(join(root, 'cotal-previous', 'runtime')) === before.files);
  const page = await until(async () => { try { return (await (await fetch('http://127.0.0.1:9333/json')).json()).find(target => target.type === 'page'); } catch { return undefined; } }, 90);
  check('the app opened by itself, and its window can be read', Boolean(page), page);
  if (page) {
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const ask = (method, params) => new Promise(resolve => { const mine = ++id, timer = setTimeout(() => resolve(undefined), 10_000), heard = event => { const reply = JSON.parse(event.data); if (reply.id === mine) { clearTimeout(timer); socket.removeEventListener('message', heard); resolve(reply.result); } }; socket.addEventListener('message', heard); socket.send(JSON.stringify({ id: mine, method, params })); });
    const evaluate = async expression => (await ask('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value;
    let last;
    const text = async () => { const now = (await evaluate("document.body?.innerText ?? ''") ?? '').replace(/\s+/g, ' ').trim(); if (now !== last) { last = now; say(`info window: ${now.slice(0, 700)}`); } return now; };
    const button = "[...document.querySelectorAll('button')].find(one => one.innerText.trim() === 'Install again')", idle = async () => { const seen = await text(); return seen.includes("Cotal didn't finish updating") && await evaluate(`Boolean(${button}) && !${button}.disabled`) === true; };
    const shoot = async name => { const picture = await ask('Page.captureScreenshot', { format: 'png' }); if (picture) writeFileSync(join(local, `cotal-trial-${name}.png`), Buffer.from(picture.data, 'base64')); };
    check('the window says that Cotal did not finish updating, with a button that can be pressed', await until(idle, 180), last);
    await shoot('held');
    await evaluate(`${button}?.click()`); await delay(100); await shoot('pressed'); await text();
    say('info the button was pressed');
    check('without the update server the button comes back', await until(async () => { await delay(1_500); return idle(); }, 180), last);
    await shoot('again');
    socket.close();
  }
  const mode = read(join(setup, 'helper.log')) ?? '';
  check('the version before did not start to take it back: setup had left its result', !/"mode":"resume"/.test(mode), mode);
  // The other program lets go, and the same update runs again, as the button does it once the update server answers.
  writeFileSync(release, 'go'); await until(() => /let go/.test(held), 20);
  const again = await update(next, '/P', '/UPDATE', '/R', '/ARGS', '--background');
  check('the same update again goes through', again.code === 0 && installed() === M && listed() === M && files(join(root, 'runtime')) >= before.files, [again.code, again.result, installed(), listed(), files(join(root, 'runtime'))]);
  check(`the background service of ${M} runs`, await answers(M), await status());
  check('the service starts by itself again', /enabled=True/i.test(task()), task());
  check('nothing is open any more', await until(() => !existsSync(join(setup, 'service-update.json')) && !existsSync(join(setup, 'previous.json')) && !existsSync(join(root, 'cotal-previous', 'runtime')), 90), [readdirSync(setup), existsSync(join(root, 'cotal-previous')) && readdirSync(join(root, 'cotal-previous'))]);
}
check("the person's own folder is as it was", read(mine) === 'mine' && readdirSync(join(root, 'previous')).length === 1, existsSync(root) && readdirSync(root));
say(`RESULT ${cell}: ${bad ? `${bad} BAD` : 'all right'}`);
process.exit(bad ? 1 : 0);
