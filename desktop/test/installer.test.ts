import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = new URL('../src-tauri/installers/', import.meta.url);
const readText = (path: string) => readFileSync(new URL(path, base), 'utf8').replace(/\r\n/g, '\n');
test('runtime staging bounds only Windows EBUSY after the Node probe', () => {
  const source = readText('../../../desktop/scripts/prepare-runtime.mjs');
  const start = source.indexOf('function renameProbedBinary(');
  const end = source.indexOf('\nrenameProbedBinary(stagedBinary, binary);', start);
  assert.ok(start > source.indexOf('const probe = spawnSync(') && end > start);
  assert.match(source.slice(end), /renameProbedBinary\(stagedBinary, binary\);\nrenameSync\(deploy, output\);/);
  function exercise(platform: string, code: string, failures: number) {
    let now = 0, attempts = 0, sleeps = 0;
    const failure = Object.assign(new Error('rename refused'), { code });
    const rename = runInNewContext(`${source.slice(start, end)}\nrenameProbedBinary;`, {
      process: { platform }, performance: { now: () => now },
      renameSync: (from: string, to: string) => {
        assert.equal(from, 'stage'); assert.equal(to, 'binary');
        if (++attempts <= failures) throw failure;
      },
      Atomics: { wait: (_array: unknown, _index: number, _value: number, duration: number) => { now += duration; sleeps++; } },
    }) as (from: string, to: string) => void;
    let thrown: unknown;
    try { rename('stage', 'binary'); } catch (error) { thrown = error; }
    return { attempts, sleeps, now, thrown, failure };
  }
  const released = exercise('win32', 'EBUSY', 3);
  assert.equal(released.attempts, 4);
  assert.equal(released.sleeps, 3);
  assert.equal(released.now, 150);
  assert.equal(released.thrown, undefined);
  const immediate = exercise('win32', 'EBUSY', 0);
  assert.equal(immediate.attempts, 1);
  assert.equal(immediate.sleeps, 0);
  assert.equal(immediate.thrown, undefined);
  const exhausted = exercise('win32', 'EBUSY', Infinity);
  assert.equal(exhausted.attempts, 101);
  assert.equal(exhausted.sleeps, 100);
  assert.equal(exhausted.now, 5_000);
  assert.equal(exhausted.thrown, exhausted.failure);
  for (const [platform, code] of [['linux', 'EBUSY'], ['darwin', 'EBUSY'], ['win32', 'EACCES'], ['win32', 'ENOENT']]) {
    const refused = exercise(platform, code, Infinity);
    assert.equal(refused.attempts, 1);
    assert.equal(refused.sleeps, 0);
    assert.equal(refused.thrown, refused.failure);
  }
});

test('foreign service bootstraps historical dependencies without shielding the candidate', () => {
  const workflow = readText('../../../.github/workflows/windows-setup-proof.yml');
  const start = workflow.indexOf('      - name: Prepare independent published CLI service');
  const end = workflow.indexOf('      - name: Verify published installers and fixture broker', start);
  assert.ok(start >= 0 && end > start);
  const bootstrap = workflow.slice(start, end);
  assert.match(bootstrap, /if: matrix\.cell == 'foreign'/);
  assert.match(bootstrap, /npm install --before=2026-11-16T19:38:00\.000Z --prefix "\$env:RUNNER_TEMP\/cli-service" cotal-ai@0\.164\.7/);
  assert.equal((workflow.match(/--before=/g) ?? []).length, 1);
  assert.doesNotMatch(workflow, /npm_config_before|NPM_CONFIG_BEFORE/i);
  assert.doesNotMatch(workflow, /GITHUB_ENV[^\n]*before|before[^\n]*GITHUB_ENV/i);
});

test('welcome page comes forward when the app window is already open', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/prepare-installer.mjs', import.meta.url))]);
  const source = readText('installer.nsi');
  const show = source.indexOf('!define MUI_PAGE_CUSTOMFUNCTION_SHOW WelcomeShow');
  const welcome = source.indexOf('!insertmacro MUI_PAGE_WELCOME');
  assert.ok(show > 0 && show < welcome);
  const body = source.slice(source.indexOf('Function WelcomePlace'), source.indexOf('FunctionEnd', source.indexOf('Function WelcomeShow')));
  const place = body.indexOf('Function WelcomePlace');
  const kill = body.indexOf('nsDialogs::KillTimer $0');
  const above = body.indexOf('SetWindowPos(p $HWNDPARENT, p -1, i 0, i 0, i 0, i 0, i 0x13)');
  const clear = body.indexOf('SetWindowPos(p $HWNDPARENT, p -2, i 0, i 0, i 0, i 0, i 0x13)');
  const guard = body.indexOf('${If} $PassiveMode <> 1');
  const quiet = body.indexOf('${AndIfNot} ${Silent}');
  const shown = body.indexOf('Function WelcomeShow');
  const timer = body.indexOf('nsDialogs::CreateTimer $0 1');
  assert.ok(place >= 0 && kill > place && guard > kill && quiet > guard && above > quiet && clear > above && shown > clear && timer > shown);
  assert.equal(body.indexOf('FindWindow'), -1);
  assert.equal(body.indexOf('AttachThreadInput'), -1);
  assert.equal(body.indexOf('RunAsUser'), -1);
  const confirm = source.indexOf('Function un.ConfirmShow');
  const confirmBody = source.slice(confirm, source.indexOf('FunctionEnd', confirm));
  const confirmGuard = confirmBody.indexOf('${If} $PassiveMode <> 1');
  const confirmQuiet = confirmBody.indexOf('${AndIfNot} ${Silent}');
  const confirmRaise = confirmBody.indexOf('SetWindowPos(p $HWNDPARENT, p -1, i 0, i 0, i 0, i 0, i 0x13)');
  const confirmClear = confirmBody.indexOf('SetWindowPos(p $HWNDPARENT, p -2, i 0, i 0, i 0, i 0, i 0x13)');
  assert.ok(confirmGuard > 0 && confirmQuiet > confirmGuard && confirmRaise > confirmQuiet && confirmClear > confirmRaise);
  assert.equal(source.split('SetWindowPos(p $HWNDPARENT, p -1').length, 3);
  const laterShow = source.indexOf('MUI_PAGE_CUSTOMFUNCTION_SHOW', welcome + 1);
  const later = source.slice(laterShow).split('\n', 1)[0];
  assert.equal(later, 'MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow');
  assert.equal(source.split('MUI_PAGE_CUSTOMFUNCTION_SHOW').length, 3);
});

test('setup says in Cotal\'s own words that the app is running, and every text the pinned template reads is there', () => {
  const texts = new Map([...readText('English.nsh').matchAll(/^LangString (\w+) \$\{LANG_ENGLISH\} "(.+)"$/gm)].map(([, name, text]) => [name, text]));
  // Tauri's utils.nsh reads the three about the running app. The template itself sets the empty one with the old spelling.
  const read = new Set([...readText('tauri-2.12.4.nsi').matchAll(/\$\((\w+)\)/g)].map(([, name]) => name!).filter(name => !/^\^|^MUI_|^choow/.test(name)));
  assert.ok(read.size > 15, `the template reads ${read.size} texts`);
  assert.deepEqual([...read, 'appRunning', 'appRunningOkKill', 'failedToKillApp'].filter(name => !texts.has(name)), []);
  assert.equal(texts.get('appRunningOkKill'), '{{product_name}} is running.$\\nChoose OK to quit it and continue.');
  assert.deepEqual([...texts.values()].filter(text => /\bkill\b/i.test(text)), []);
  const { nsis } = JSON.parse(readText('../tauri.conf.json')).bundle.windows;
  assert.deepEqual([nsis.languages, nsis.customLanguageFiles], [['English'], { English: 'installers/English.nsh' }]);
});

test('pinned installer guard precedes the old uninstaller without changing update mode', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/prepare-installer.mjs', import.meta.url))]);
  const source = readText('installer.nsi');
  assert.ok(source.indexOf('; A newer installer owns service preparation') < source.indexOf('  reinst_uninstall:'));
  assert.match(source, /\$WixMode <> 1\n  \$\{AndIf\} \$R0 = 1\n    Abort/);
  const upstream = readText('tauri-2.12.4.nsi');
  assert.equal((source.match(/StrCpy \$UpdateMode 1/g) ?? []).length, (upstream.match(/StrCpy \$UpdateMode 1/g) ?? []).length);
  const pre = source.indexOf('!insertmacro NSIS_HOOK_PREINSTALL');
  assert.ok(source.indexOf('!addplugindir "${ADDITIONALPLUGINSPATH}"') < source.indexOf('!include "{{installer_hooks}}"'));
  assert.ok(pre < source.indexOf('!insertmacro CheckIfAppIsRunning', pre));
  assert.ok(source.indexOf('StrCpy $CotalCopying 1') > source.indexOf('!insertmacro CheckIfAppIsRunning', pre));
  assert.ok(pre < source.indexOf('File "${MAINBINARYSRCPATH}"'));
});
test('the installed app carries the last step of setup, and gives it the time that it needs without going back', () => {
  const { resources } = JSON.parse(readText('../tauri.windows.conf.json')).bundle;
  assert.equal(resources['installers/service-update.mjs'], 'setup/service-update.mjs');
  for (const name of ['service-task.ps1', 'previous-version.mjs']) assert.equal(resources[`installers/${name}`], `setup/${name}`, 'the helper looks for it beside itself');
  const finish = readText('../src/setup_finish.rs');
  assert.match(finish, /directory\.join\("setup"\)\.join\("service-update\.mjs"\)\)\n\s*\.args\(\[mode, folder, version\]\)/);
  assert.ok(finish.includes('step(directory, "finish", folder, version, LIMIT)') && finish.includes('step(&before, "resume", &handover.folder, target, RESUME_LIMIT)'));
  // Windows runs this line after a restart, and the program knows it.
  assert.ok(readText('service-update.mjs').includes("join(root, previous.FOLDER, 'cotal-desktop.exe')}\" --finish-setup") && readText('../src/main.rs').includes('Some("--finish-setup")'));
  const limit = /const LIMIT: Duration = Duration::from_secs\((\d+)\)/.exec(finish);
  const setups = /TIMEOUT=(\d+) '"\$PLUGINSDIR\\node\.exe" "\$PLUGINSDIR\\service-update\.mjs" finish/.exec(readText('hooks.nsh'));
  assert.ok(limit && setups, 'both limits are found');
  // The check of the files, the wait for the service, and a few looks at the task of thirty seconds at most each.
  assert.ok(Number(limit[1]) * 1000 >= 120_000 + 60_000 + 5 * 30_000 && Number(limit[1]) * 1000 < Number(setups[1]));
  assert.equal(Number(/const RESUME_LIMIT: Duration = Duration::from_secs\((\d+)\)/.exec(finish)?.[1]) * 1000, Number(setups[1]), 'the version before gets as long as setup');
  assert.match(readText('service-update.mjs'), /const byApp = dirname\(script\)\.toLowerCase\(\) === join\(root, 'setup'\)\.toLowerCase\(\);[\s\S]*const kept = rollback \|\| byApp \|\| /);
  assert.ok(finish.includes('w!("Local\\\\CotalDesktopSetup")') && readText('hooks.nsh').includes('w "Local\\CotalDesktopSetup"'), 'both hold the same mutex');
  const app = readText('../src/app.rs'), setup = app.indexOf('.setup(|app| {'), begin = app.indexOf('crate::setup_finish::begin(', setup);
  assert.ok(setup > 0 && begin > setup && begin < app.indexOf('crate::updater::load(', setup), 'before the updater reads the result');
  const taken = finish.indexOf('SetupMutex::take()'), away = finish.indexOf('std::thread::spawn(');
  assert.ok(taken > 0 && away > taken, 'the mutex is held before the window goes on');
  const helper = readText('service-update.mjs'), body = helper.slice(helper.indexOf('async function finish('), helper.indexOf("\ntry {\n  if (mode === 'drain')"));
  const reopened = body.indexOf("if (!rollback) { state.phase = 'copying'; state.copied ||= mode === 'finish'; write(stateFile, state); }"), looked = body.search(/task\(|join\(root/);
  assert.ok(reopened > 0 && looked > reopened, 'files that an earlier run checked are closed again before anything about them is read');
});
test('setup owns task suppression without task termination and persists caller-readable results', () => {
  const hooks = readText('hooks.nsh');
  const task = readText('service-task.ps1');
  const helper = readText('service-update.mjs');
  assert.match(task, /finally \{ Write-SetupStep 'exit' \}/);
  assert.match(task, /Process\]::GetCurrentProcess\(\)\.StartTime\.ToUniversalTime\(\)/);
  assert.match(task, /AppendAllText/);
  assert.match(task, /\$lines\.Length -gt 200/);
  assert.ok(task.indexOf("Write-SetupStep 'start'") < task.indexOf("$ErrorActionPreference = 'Stop'"));
  assert.ok(task.indexOf("Write-SetupStep 'scheduler-connect'") < task.indexOf('$scheduler.Connect()'));
  assert.ok(task.indexOf("Write-SetupStep 'module-management'") < task.indexOf('  Import-Module'));
  const start = task.slice(0, task.indexOf("Write-SetupStep 'module-management'")).replace(/^function [\s\S]*?^\}/gm, '').replace(/^#.*$/gm, '');
  assert.deepEqual([...new Set(start.match(/\b[A-Z][a-z]+-[A-Z]\w+/g))], ['Write-SetupStep'], 'PowerShell searches every module for a command that runs before its module is loaded');
  assert.match(hooks, /TIMEOUT=120000[^\n]*-Action recover/);
  assert.match(hooks, /Function CotalSetupMessage\n  ClearErrors\n  FileOpen/);
  assert.match(task, /parent \$\(\$row\.ParentProcessId\), created \$created/);
  assert.match(hooks, /MB_RETRYCANCEL/);
  assert.match(hooks, /SetErrorLevel \$CotalCode/);
  assert.match(hooks, /File \/oname=node\.exe/);
  assert.doesNotMatch(hooks, /setup-node\.exe/);
  assert.doesNotMatch(task, /Stop-Process|Stop-ScheduledTask|\/End|\.Stop\(/i);
  assert.match(task, /Import-Module "\$PSHOME\\Modules\\Microsoft.PowerShell.Management/);
  assert.match(task, /Import-Module "\$PSHOME\\Modules\\Microsoft.PowerShell.Utility/);
  assert.match(task, /Import-Module "\$PSHOME\\Modules\\CimCmdlets/);
  assert.ok(task.indexOf('Import-Module') > task.indexOf('\ntry {'));
  assert.doesNotMatch(task, /Get-FileHash/);
  assert.match(task, /Security.Cryptography.SHA256/);
  assert.match(helper, /key.toLowerCase\(\) !== 'psmodulepath'/);
  assert.match(hooks, /SetEnvironmentVariable\(t "PSModulePath", p 0\)/);
  assert.match(task, /\$task\.Enabled = \$false/);
  assert.match(task, /GetInstances\(0\)\.Count/);
  assert.ok(helper.indexOf('prepared = true;') < helper.indexOf("await request('managers-prepare-restart')"));
  assert.ok(helper.indexOf("await request('managers-prepare-restart')") < helper.indexOf('census(status.pid)'));
  // One stop request serves both paths: the plain stop, and the one that keeps live seats' Managers running.
  const stop = "await request(retaining ? 'daemon-retain-stop' : 'daemon-stop')";
  assert.ok(helper.indexOf('census(status.pid)') < helper.indexOf(stop));
  // The pause for the copy stands below the last step, which pauses the service only to go back to the version before.
  const paused = helper.lastIndexOf("task('disable')");
  assert.equal(helper.split("task('disable')").length, 3);
  assert.ok(helper.indexOf("await request('managers-prepare-restart')") < paused);
  assert.match(helper, /if \(prepared && !committed && socket && !keeping\) await request\('managers-abort-restart'\)/);
  const commit = "await request(retaining ? 'daemon-retain-stop' : 'daemon-stop', true)";
  assert.ok(paused < helper.indexOf(commit));
  // Both places that leave the new version without a confirmed service end the handover first.
  for (const place of ['async function goBack(', 'async function finish(']) {
    const from = helper.indexOf(place), ended = helper.indexOf('rmSync(stateFile);', from), told = helper.indexOf('outcome(23', from);
    assert.ok(from > 0 && ended > from && told > ended && told < helper.indexOf('\n}\n', from), place);
  }
  assert.doesNotMatch(helper, /outcome\(0,.*'prepared'/);
  const app = readText('../src/app.rs');
  const closed = app.indexOf('setup_state::closed(');
  assert.ok(closed > 0 && closed < app.indexOf('.sidecar(NODE_SIDECAR)'), 'an unfinished setup is looked for before the runtime starts');
  const roots = helper.indexOf('// GUI launchers and their bounded bridge children');
  assert.ok(roots < helper.indexOf('  let changed;', roots));
  assert.match(task, /\$state.targetVersion=\$env:COTAL_SETUP_VERSION/);
  assert.match(task, /foreign.*true/);
  assert.match(hooks, /\$CotalCode == "23"/);
  assert.doesNotMatch(hooks, /\$CotalCode (?:<>|=) \d/);
  for (const code of [0, 20, 21, 22, 23]) assert.ok(hooks.includes(`$CotalCode != "${code}"`));
  assert.match(hooks, /Delete "\$LOCALAPPDATA\\CotalSetup\\result.json"/);
  assert.match(hooks, /Delete "\$LOCALAPPDATA\\CotalSetup\\message.txt"/);
  assert.match(hooks, /Call CotalHelperExit/);
  for (const phase of ['recover', 'prepare', 'finish', 'abort']) assert.ok(hooks.includes(`StrCpy $CotalPhase "${phase}"`));
  for (const field of ['helperExit', 'phase']) assert.ok(hooks.includes(field));
  assert.match(hooks, /TIMEOUT=960000[^\n]*finish/);
  // Each of the two long steps says what it does right before it begins.
  assert.match(hooks, /DetailPrint "Waiting for Cotal to close before replacing its files\."\n(?: *;.*\n)* *nsExec::ExecToLog [^\n]* drain /);
  assert.match(hooks, /DetailPrint "Checking the new files and the background service\."\n(?: *;.*\n)* *nsExec::ExecToLog [^\n]* finish /);
  // An exit code of 0 counts only with the result that the helper leaves. Without one the last step runs once more, and then setup refuses.
  assert.match(hooks, /finish "\$INSTDIR" "\$\{VERSION\}"'\n *Pop \$CotalCode\n(?: *;.*\n)* *\$\{IfNot\} \$\{FileExists\} "\$LOCALAPPDATA\\CotalSetup\\result\.json"\n *\$\{If\} \$CotalFinishRun < 2\n[^\n]*"timeout"\n *Goto cotal_finish\n *\$\{EndIf\}\n *\$\{If\} \$CotalCode == "0"\n *StrCpy \$CotalCode "0 without a result"\n *\$\{EndIf\}\n *\$\{EndIf\}\n *Call CotalHelperExit\n/);
  assert.match(task, /'preparing','copying','ready'/);
  assert.match(task, /An unreadable or invalid setup handover was repaired/);
  assert.match(task, /installation folder that no longer exists/);
  assert.match(task, /handover named another installation/);
  assert.match(hooks, /MB_ICONINFORMATION/);
  assert.match(hooks, /\$CotalFresh/);
  assert.match(hooks, /StrCpy \$CotalUpdateMode \$UpdateMode/);
  assert.match(hooks, /Another Cotal setup is running\.[\s\S]*Call CotalSetupRefused/);
  assert.match(hooks, /\$\{If\} \$CotalUpdateMode = 1[\s\S]*nsis_tauri_utils::RunAsUser "\$INSTDIR\\cotal-desktop\.exe" "\$R0"/);
  assert.doesNotMatch(hooks.slice(0, hooks.indexOf('Function CotalSetupAbort')), /\$CotalCopying/);
  assert.match(helper, /'started-unconfirmed'/);
  for (const field of ['schema', 'outcome', 'code', 'message', 'activeAgents', 'fromVersion', 'toVersion', 'completedAt']) assert.ok(helper.includes(field));
});

test('setup never starts the app again with the argument that begins an update', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/prepare-installer.mjs', import.meta.url))]);
  const hooks = readText('hooks.nsh'), source = readText('installer.nsi');
  const start = hooks.indexOf('Function CotalRelaunchArguments');
  assert.match(hooks.slice(start, hooks.indexOf('FunctionEnd', start)), /\$\{GetOptions\} \$CMDLINE "\/ARGS" \$R0\n  \$\{If\} \$R0 S== "--update"\n    StrCpy \$R0 "--background"\n  \$\{EndIf\}/);
  assert.equal((hooks + source).split('"/ARGS"').length, 2, 'only that function reads the arguments the app had');
  assert.equal((hooks + source).split('Call CotalRelaunchArguments\n').length, 3, 'a refusal and a finished setup both use it');
  assert.match(source, /Call CotalRelaunchArguments\n      Call CotalCloseSetupMutex\n      nsis_tauri_utils::RunAsUser "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe" "\$R0"/);
});

test('helper exit diagnostics retain only 200 private-safe run summaries and preserve exit status', () => {
  const source = readText('service-update.mjs');
  const start = source.indexOf("process.on('exit', code => {");
  const end = source.indexOf('\nconst stateFile', start);
  assert.ok(start > 0 && end > start);
  let exit: ((code: number) => void) | undefined;
  let log = Array.from({ length: 250 }, (_, i) => JSON.stringify({ mode: 'prepare', code: i, step: 'entry' })).join('\n') + '\n';
  let writes = 0;
  let failWrite = false;
  runInNewContext(source.slice(start, end), {
    process: { on: (event: string, handler: (code: number) => void) => { assert.equal(event, 'exit'); exit = handler; } },
    directory: 'handover', mode: 'finish', lastStep: 'outcome:0', checkedMs: 1234, performance: { now: () => 5678.9 },
    join: (directory: string, name: string) => `${directory}/${name}`,
    existsSync: () => true, readFileSync: () => log,
    writeFileSync: (path: string, text: string) => { if (failWrite) throw new Error('read-only diagnostic file'); assert.equal(path, 'handover/helper.log'); log = text; writes++; },
  });
  assert.ok(exit);
  exit(13);
  const rows = log.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 200);
  assert.equal(rows[0].code, 51);
  assert.deepEqual(rows.at(-1), { mode: 'finish', code: 13, step: 'outcome:0', ms: 5679, checkedMs: 1234 });
  assert.equal(writes, 1);
  failWrite = true;
  assert.doesNotThrow(() => exit!(13));
});

test('setup compares every new file with the list, four at a time, and the first problem ends it', async () => {
  const source = readText('service-update.mjs');
  const start = source.indexOf('async function checkFiles('), end = source.indexOf('async function bringUp(', start);
  assert.ok(start > 0 && end > start);
  assert.match(source.slice(end), /\n    await checkFiles\(manifest\.files\);\n/, 'the last step uses it');
  const sha256 = (path: string) => createHash('sha256').update(path).digest('hex');
  const list = Array.from({ length: 40 }, (_, i) => ({ path: `dist/${i}.js`, sha256: sha256(`dist/${i}.js`) }));
  /** Runs the shipped function. A file holds its own path, except where `content` says something else. */
  async function run(files: unknown[], content: Record<string, string> = {}, clock = () => 0) {
    const read: string[] = [];
    let open = 0, most = 0;
    const checkFiles = runInNewContext(`let checkedMs;\n${source.slice(start, end)}\ncheckFiles;`, {
      createHash, Date: { now: clock }, root: 'C:/Cotal', join: (...parts: string[]) => parts.join('/'),
      readFile: async (path: string) => {
        const name = path.slice('C:/Cotal/runtime/'.length);
        read.push(name); most = Math.max(most, ++open);
        await new Promise(resolve => setTimeout(resolve, 1));
        open--;
        return Buffer.from(content[name] ?? name);
      },
    }) as (files: unknown[]) => Promise<void>;
    const problem = await checkFiles(files).then(() => undefined, (error: Error) => error.message);
    // Reads that had begun may end; no other one may begin.
    const began = read.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(read.length, began, 'nothing is read after the answer');
    return { problem, read, most };
  }
  const all = await run(list);
  assert.deepEqual([all.problem, all.most, [...all.read].sort()], [undefined, 4, list.map(file => file.path).sort()]);
  assert.deepEqual((await run(list.slice(0, 2))).read, ['dist/0.js', 'dist/1.js'], 'a list shorter than four');
  const last = await run(list, { 'dist/39.js': 'cut off' });
  assert.equal(last.problem, 'The replacement runtime is incomplete at dist/39.js. Run the installer again.');
  const early = await run(list, { 'dist/3.js': 'cut off' });
  assert.equal(early.problem, 'The replacement runtime is incomplete at dist/3.js. Run the installer again.');
  assert.ok(early.read.length <= 8, `${early.read.length} files were read`);
  for (const wrong of [{ path: '../cotal.js', sha256: sha256('a') }, { path: 'dist\\..\\..\\a.js', sha256: sha256('a') }, { path: 5, sha256: sha256('a') }, { path: 'a.js', sha256: 'short' }]) {
    const refused = await run([wrong]);
    assert.deepEqual([refused.problem, refused.read], ['The replacement runtime inventory contains an invalid path or digest.', []]);
  }
  let now = 0;
  const slow = await run(list, {}, () => now += 5_000);
  assert.equal(slow.problem, 'Checking the new files took longer than 2 minutes. Run the installer again.');
  assert.ok(slow.read.length > 4 && slow.read.length < list.length, `${slow.read.length} files were read`);
});

test('setup inventory skips service bookkeeping and names any other file that disappears', () => {
  const source = readFileSync(new URL('./setup-proof.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const serviceState = new Set([');
  const end = source.indexOf('\nfunction compare(', start);
  assert.ok(start > 0 && end > start);
  const tree = new Map<string, 'dir' | 'file' | 'link'>([
    ['install', 'dir'],
    ['install/node.exe', 'file'],
    ['install/runtime', 'dir'],
    ['install/runtime/cotal.js', 'file'],
    ['install/runtime/update-check.lock', 'file'],
    ['install/daemon', 'dir'],
    ['install/daemon/daemon.log', 'file'],
    ['install/update-check.lock', 'file'],
    ['install/update-check.json', 'file'],
    ['install/update-check.lock.0123456789abcdef.tmp', 'file'],
    ['install/update-check.123.tmp', 'file'],
    ['install/meshes', 'dir'],
    ['install/meshes/space.json', 'file'],
    ['install/trusted-projects-seed.json', 'file'],
    ['install/idp-sessions.json', 'file'],
    ['install/acp', 'dir'],
    ['install/acp/session.json', 'file'],
    ['install/agent-skills.json', 'file'],
    ['install/app-identities', 'dir'],
    ['install/catalog', 'dir'],
    ['install/chat-sessions', 'dir'],
    ['install/current-mesh', 'file'],
    ['install/linear', 'dir'],
    ['install/onboarded.json', 'file'],
    ['install/prepared', 'dir'],
    ['install/service-launchd', 'dir'],
    ['install/services', 'dir'],
    ['install/update-example.json', 'file'],
  ]);
  const gone = new Set<string>();
  const read = new Set<string>();
  const inventory = runInNewContext(`${source.slice(start, end)}\ninventory`, {
    root: 'install',
    createHash: () => ({ update: (bytes: Buffer) => ({ digest: () => bytes.toString() }) }),
    join: (...parts: string[]) => parts.join('/'),
    readdirSync: (directory: string) => [...tree].filter(([path]) => path.startsWith(`${directory}/`) && !path.slice(directory.length + 1).includes('/')).map(([path]) => {
      const name = path.slice(directory.length + 1);
      const kind = tree.get(path);
      return { name, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' };
    }),
    readFileSync: (path: string) => {
      if (gone.has(path)) { const error = new Error('gone') as NodeJS.ErrnoException; error.code = 'ENOENT'; throw error; }
      read.add(path);
      return Buffer.from(path);
    },
  }) as () => { file: string; sha256: string }[];
  assert.equal(inventory().map(row => row.file).join('\n'), 'node.exe\nruntime/cotal.js\nruntime/update-check.lock\nupdate-example.json');
  assert.equal(read.has('install/daemon/daemon.log'), false);
  assert.equal(read.has('install/update-check.lock'), false);
  assert.equal(read.has('install/meshes/space.json'), false);
  assert.equal(read.has('install/trusted-projects-seed.json'), false);
  assert.equal(read.has('install/acp/session.json'), false);
  assert.equal(read.has('install/current-mesh'), false);
  gone.add('install/runtime/cotal.js');
  assert.throws(() => inventory(), { message: 'Installed file disappeared during inventory: runtime/cotal.js' });
  gone.delete('install/runtime/cotal.js');
  tree.set('install/shortcut', 'link');
  assert.throws(() => inventory(), { message: 'Unexpected non-file in owned installation' });
});
test('nothing from the installation runs when setup replaces files, and a copy error never waits on a dialog', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/prepare-installer.mjs', import.meta.url))]);
  const source = readText('installer.nsi');
  const hooks = readText('hooks.nsh');
  const helper = readText('service-update.mjs');
  // Drain runs after the running-app check has ended the app and before the first file is written.
  const install = source.indexOf('Section Install');
  const appCheck = source.indexOf('!insertmacro CheckIfAppIsRunning', install);
  const drain = source.indexOf('Call CotalDrain', install);
  const copying = source.indexOf('StrCpy $CotalCopying 1', install);
  const loop = source.indexOf('cotal_copy:', install);
  const closeApp = source.indexOf('Call CotalCloseReopenedApp', install);
  const firstResource = source.indexOf('File /a', install);
  const runtimeChecked = source.indexOf('Call CotalCopied', install);
  const appFile = source.indexOf('File "${MAINBINARYSRCPATH}"', install);
  const appChecked = source.indexOf('Call CotalCopied', appFile);
  const associations = source.indexOf('; Create file associations', install);
  // Drain, then the runtime, then a check, then the app executable last, then a check: a stop partway
  // leaves the previous app in place, which reports the previous version and offers the update again.
  assert.ok(appCheck > install && drain > appCheck && copying > drain && loop > copying && closeApp > loop && firstResource > closeApp && runtimeChecked > source.lastIndexOf('File /a', appFile) && appFile > runtimeChecked && appChecked > appFile && associations > appChecked);
  // B2: every pass, retries included, first ends app windows reopened since the running-app check.
  assert.equal(source.split('Call CotalCloseReopenedApp').length, 2);
  // B1: the first check is not the last, so silence stays on for the app executable and for every retry.
  assert.ok(source.slice(0, runtimeChecked).endsWith('  Push 0\n  '), 'the runtime check is not the last one');
  assert.ok(source.slice(0, appChecked).endsWith('  Push 1\n  '), 'the check after the app executable is the last one');
  assert.equal(source.split('File "${MAINBINARYSRCPATH}"').length, 2, 'the app executable is written once, after the runtime');
  assert.equal(source.split('Call CotalDrain').length, 2);
  assert.equal(source.split('Call CotalCopied').length, 3);
  assert.equal(source.split('Goto cotal_copy').length, 3);
  // In passive or update mode the copy runs silent, so its error box answers itself instead of waiting.
  const body = hooks.slice(hooks.indexOf('Function CotalDrain'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function CotalDrain')));
  assert.match(body, /drain "\$INSTDIR" "\$CotalVersion"/);
  assert.match(body, /\$\{If\} \$CotalPassiveMode = 1\n  \$\{OrIf\} \$CotalUpdateMode = 1\n    \$\{IfNot\} \$\{Silent\}\n      StrCpy \$CotalSilenced 1\n      SetSilent silent/);
  assert.ok(body.indexOf('SetSilent silent') > body.indexOf('Call CotalSetupRefused'));
  assert.ok(body.lastIndexOf('ClearErrors') > body.indexOf('SetSilent silent'));
  // The hooks are included before the template declares $PassiveMode, so they keep their own copy.
  assert.ok(source.indexOf('!include "{{installer_hooks}}"') < source.indexOf('Var PassiveMode'));
  assert.match(hooks, /StrCpy \$CotalPassiveMode \$PassiveMode/);
  // A skipped file is retried by copying again, a bounded number of times, then stops with code 25
  // before the service starts. The error flag is read once, since testing it clears it.
  const done = hooks.slice(hooks.indexOf('Function CotalCopied'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function CotalCopied')));
  assert.match(done, /\$\{If\} \$\{Errors\}\n    StrCpy \$CotalSkipped 1\n  \$\{EndIf\}/);
  assert.equal(done.split('${Errors}').length, 2);
  assert.match(done, /\$\{If\} \$CotalSkipped = 1\n  \$\{AndIf\} \$CotalCopyAttempt < 5\n    IntOp \$CotalCopyAttempt \$CotalCopyAttempt \+ 1\n[\s\S]*Sleep 3000\n    StrCpy \$CotalCopyRetry 1\n    Return/);
  assert.match(done, /\$\{If\} \$CotalSkipped = 1\n    StrCpy \$CotalPrepared 0[\s\S]*\$\\"code\$\\":25[\s\S]*StrCpy \$CotalCode "25"\n[\s\S]*service-update\.mjs" held [\s\S]*\n    Call CotalStoppedPartway\n  \$\{EndIf\}/);
  // B1: silence ends only after the last check, the one after the app executable.
  assert.match(done, /^  Pop \$CotalLastCheck$/m);
  assert.match(done, /\$\{If\} \$CotalLastCheck = 1\n  \$\{AndIf\} \$CotalSilenced = 1\n    SetSilent normal/);
  assert.equal(done.split('SetSilent').length, 2, 'CotalCopied only ever turns silence off, and only there');
  // B4: code 25 opens the app visibly, whatever the update was started by, and the manual window says why.
  const stopped = hooks.slice(hooks.indexOf('Function CotalStoppedPartway'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function CotalStoppedPartway')));
  assert.match(stopped, /nsis_tauri_utils::RunAsUser "\$INSTDIR\\cotal-desktop\.exe" ""/);
  assert.doesNotMatch(stopped, /\/ARGS/, 'never relaunched with --background');
  assert.match(stopped, /MessageBox MB_ICONSTOP\|MB_OK "\$CotalMessage"/);
  assert.doesNotMatch(hooks, /AllowSkipFiles/);
  assert.match(hooks, /\$\{AndIf\} \$CotalCode != "24"/);
  // Drain waits for the app tree prepare recorded, ends only those same lifetimes, and restores the service on refusal.
  assert.match(helper, /\['prepare', 'drain', 'close-app', 'held', 'finish', 'resume', 'abort'\]/);
  assert.match(helper, /state\.appBridges = appBridges\(rows, launcher\?\.pid\)/);
  assert.match(helper, /recorded\.get\(row\.pid\) === row\.birth/);
  assert.match(helper, /error\.code === 'STILL_RUNNING' \? 24 : 21/);
  // B5: drain rolls back only a handover this same setup process prepared; a recovered one stays open.
  assert.match(helper, /state\.preparedHere = true;\n    state\.preparedBy = process\.ppid;/);
  assert.match(helper, /if \(state\?\.preparedHere !== true \|\| state\.preparedBy !== process\.ppid\) \{/);
  assert.match(readText('service-task.ps1'), /\$state\.phase='copying'\n      # [^\n]*\n      \$state\.PSObject\.Properties\.Remove\('preparedHere'\)/);
  assert.match(helper, /rollbackSentence\(await finish\(true, true\)\)/);
  // B6: drain's bound covers its wait, one census pass, and a full rollback (task calls plus readiness).
  const drainBound = Number(/\/TIMEOUT=(\d+) '"\$PLUGINSDIR\\node\.exe" "\$PLUGINSDIR\\service-update\.mjs" drain/.exec(hooks)?.[1]);
  const drainLimit = Number(/DRAIN_LIMIT_MS = (\d+)_000/.exec(helper)?.[1]) * 1000;
  const census = 30_000, rollbackTasks = 3 * 30_000, readiness = 60_000;
  assert.ok(drainLimit + census + rollbackTasks + readiness < drainBound, `${drainBound} ms covers drain and its rollback`);
});
test('the app ends its bridges with it on Windows', () => {
  const app = readText('../src/app.rs');
  // The program behind the question about Full access is given to the same job. This holds the order in the source, not that Windows takes it.
  assert.match(readText('../src/full_access.rs'), /\.spawn\(\)[^\n]*\n[^\n]*map_err[^\n]*\n *#\[cfg\(windows\)\]\n *app::bridge_job::adopt\(program\.pid\(\)\);\n[\s\S]*frame\(&mut says\)/);
  // The program that gets the request: one that was loaded before, or one that starts now.
  const spawn = app.indexOf('let Bridge { mut events, mut child } = match waiting {');
  const adopt = app.indexOf('bridge_job::adopt(watch_pid);', spawn);
  const started = app.indexOf('command.args(bridge_words(&runtime)).spawn()', spawn);
  assert.ok(started > spawn && started < adopt);
  const contained = app.indexOf('let (read, cancelled)', spawn);
  const installerBinding = app.indexOf('let _installer_job = {', contained);
  const installer = app.indexOf('bridge_job::installer(watch_pid)', installerBinding);
  const input = app.indexOf('child.write(&input)', spawn);
  assert.ok(spawn > 0 && adopt > spawn && adopt < app.indexOf('child.write(&input)', spawn));
  assert.ok(installer > spawn && installer < app.indexOf('child.write(&input)', spawn));
  assert.ok(contained > spawn && contained < installerBinding && installerBinding < input);
  const readAdmission = app.slice(contained, installerBinding);
  assert.match(readAdmission, /cancellable_read\(&request\)[\s\S]*let Some\(job\) = bridge_job::installer\(watch_pid\)[\s\S]*child\.kill\(\)[\s\S]*return Err[\s\S]*promote_read\(Box::new\(job\)/);
  assert.match(app.slice(installerBinding, installer), /let _installer_job = \{[\s\S]*let Some\(job\) = $/);
  assert.match(app.slice(installer, input), /if read\.is_none\(\) \{ bridge_job::adopt\(watch_pid\)/);
  assert.match(app.slice(installer, input + 19), /read\.while_live\(\|\| child\.write\(&input\)/);
  assert.match(app.slice(installer, adopt), /child\.kill\(\)[\s\S]*return Ok\(serde_json::json!\([\s\S]*"ok":false[\s\S]*"message":"Cotal couldn’t start a Windows process group for the Codex installer\. Choose Check again\."[\s\S]*"native":\{"code":"CODEX_REPLACE_FAILED","detail":\{"recovery":"check-again"\}\}[\s\S]*Some\(job\)/);
  const job = app.slice(app.indexOf('mod bridge_job'), app.indexOf('pub(crate) fn end_own_programs'));
  assert.match(job, /LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
  assert.match(job, /if allow_breakaway \{[^}]*JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK/);
  assert.match(job, /BRIDGE_JOB\.get_or_init\(\|\| new_job\(true\)\)/);
  assert.match(job, /fn installer[^\n]*\n\s*let job = new_job\(false\)/);
  assert.match(job, /impl Drop for Job[\s\S]*CloseHandle\(self\.0\)/);
  assert.match(job, /OnceLock/);
});
test('drain may end only the app window\'s own bridge children, never the service, a Manager, an agent or anything else', () => {
  const helper = readText('service-update.mjs');
  const start = helper.indexOf('function appBridges(');
  const end = helper.indexOf('\n}\n', start) + 2;
  assert.ok(start > 0 && end > start);
  const root = 'C:\\Users\\person\\AppData\\Local\\Cotal';
  const join = (...parts: string[]) => parts.join('\\');
  const appBridges = runInNewContext(`${helper.slice(start, end)}\nappBridges;`, { root, join }) as (rows: unknown[], launcher?: number) => { pid: number; birth: string }[];
  const at = (file: string) => join(root, file);
  const rows = [
    { pid: 10, parentPid: 1, name: 'cotal-desktop.exe', path: at('cotal-desktop.exe'), birth: 'app' },
    { pid: 11, parentPid: 10, name: 'node.exe', path: at('node.exe'), birth: 'bridge-a' },
    { pid: 12, parentPid: 10, name: 'node.exe', path: at('node.exe'), birth: 'bridge-b' },
    // The service: its launcher is also cotal-desktop.exe, and the service runs the installed Node.
    { pid: 20, parentPid: 1, name: 'cotal-desktop.exe', path: at('cotal-desktop.exe'), birth: 'launcher' },
    { pid: 21, parentPid: 20, name: 'node.exe', path: at('node.exe'), birth: 'service' },
    // A Manager the service hosts, and an agent under it.
    { pid: 22, parentPid: 21, name: 'node.exe', path: at('node.exe'), birth: 'manager' },
    { pid: 23, parentPid: 22, name: 'node.exe', path: at('node.exe'), birth: 'agent' },
    // A bridge's own child, and an unrelated program started from the installation's Node.
    { pid: 13, parentPid: 11, name: 'node.exe', path: at('node.exe'), birth: 'grandchild' },
    { pid: 30, parentPid: 2, name: 'node.exe', path: at('node.exe'), birth: 'unrelated' },
    // Something else the app window started that is not the installation's Node.
    { pid: 14, parentPid: 10, name: 'msedgewebview2.exe', path: 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\msedgewebview2.exe', birth: 'webview' },
  ];
  // The helper runs in its own realm, so results are compared as plain JSON.
  assert.equal(JSON.stringify(appBridges(rows, 20)), JSON.stringify([{ pid: 11, birth: 'bridge-a' }, { pid: 12, birth: 'bridge-b' }]));
  // With no service launcher found, its node.exe is still not a bridge: only children of an app window count.
  assert.equal(JSON.stringify(appBridges(rows.filter(row => row.pid !== 20), undefined).map(row => row.pid)), '[11,12]');
  // The launcher row present but not identified (no service socket): its node.exe child would then count
  // as a bridge. That branch refuses before recording whenever a native instance exists, and with none
  // the service is not running, so no service node can be in the census to be recorded.
  assert.equal(JSON.stringify(appBridges(rows, undefined).map(row => row.pid)), '[11,12,21]');
  assert.match(helper, /census\(\)\);\n        if \(native\.instances !== 0\) throw new Error/);
  // Reopened app windows: every installed cotal-desktop.exe except the launcher recorded by lifetime.
  const reopenedStart = helper.indexOf('function reopenedApps(');
  const reopenedApps = runInNewContext(`${helper.slice(reopenedStart, helper.indexOf('\n}\n', reopenedStart) + 2)}\nreopenedApps;`, { root, join }) as (rows: unknown[], launcher?: { pid: number; birth: string }) => { pid: number }[];
  assert.equal(JSON.stringify(reopenedApps(rows, { pid: 20, birth: 'launcher' }).map(row => row.pid)), '[10]');
  // A reused process id with another start time is not the launcher, so it is a window to end.
  assert.equal(JSON.stringify(reopenedApps(rows, { pid: 20, birth: 'earlier-launcher' }).map(row => row.pid)), '[10,20]');
  // Unless the census saw its --daemon argument: a launcher setup did not record is never ended either.
  assert.equal(JSON.stringify(reopenedApps(rows.map(row => row.pid === 20 ? { ...row, daemon: true } : row), undefined).map(row => row.pid)), '[10]');
  assert.match(readText('service-task.ps1'), /\$daemonLauncher = \[bool\]\(\[string\]\$row\.CommandLine -match '\(\^\|\\s\)--daemon\(\\s\|\$\)'\)/);
  assert.match(helper, /if \(state && launcher\) state\.launcher = \{ pid: launcher\.pid, birth: launcher\.birth \};/);
  // Drain ends a process only when both its pid and its start time match what prepare recorded.
  assert.match(helper, /try \{ endOwned\(running\.filter\(row => recorded\.get\(row\.pid\) === row\.birth\)\); \}/);
  // Setup ends processes in three places only, all through the owned task's end action: recorded bridges in drain,
  // reopened app windows, and what the new version started when setup goes back to the one before. The helper never
  // ends a process by id itself.
  assert.equal(helper.split('process.kill(').length, 1);
  assert.equal(helper.split("task('end'").length, 2);
  assert.equal(helper.split('endOwned(').length, 5, 'defined once, called for windows, for recorded bridges and on the way back');
  assert.match(helper, /function endReopenedApps\(rows\) \{\n  return endOwned\(reopenedApps\(rows, state\.launcher\)\);\n\}/);
  // The end action checks and ends through one handle, as the uninstaller's pass in main.rs does: opened
  // once with query, terminate and synchronize rights, the same handle confirms the start time and the
  // program, then terminates and waits. No second open, so no gap between the check and the end.
  const task = readText('service-task.ps1');
  const endStart = task.indexOf('function Stop-OwnedProcesses');
  const endBody = task.slice(endStart, task.indexOf("\n  if ($Action -eq 'census')", endStart));
  assert.equal(endBody.split('OpenProcess(').length, 2, 'one handle per process');
  assert.match(endBody, /OpenProcess\(0x00101001, \$false, \[int\]\$target\.pid\)/);
  const order = ['GetExitCodeProcess($handle', 'GetProcessTimes($handle', 'QueryFullProcessImageNameW($handle', 'TerminateProcess($handle', 'WaitForSingleObject($handle', 'CloseHandle($handle)'].map(call => endBody.indexOf(call));
  assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > order[index - 1])), `checks, then end, then wait, on one handle: ${order}`);
  assert.match(endBody, /\$creationTime\.ToString\(\) -cne \[string\]\$target\.birth\) \{ \$left \+= \[int\]\$target\.pid; continue \}/);
  assert.match(task, /ValidateSet\('inspect','disable','enable','start','census','end','held','watch','recover'\)/);
});

test('setup goes on when either the service record or its task is gone', () => {
  const task = readText('service-task.ps1');
  const owned = task.slice(task.indexOf('function Get-OwnedTask'), task.indexOf('\ntry {'));
  const deletedTask = owned.indexOf('if ($tasks.Count -eq 0) { return $null }', owned.indexOf("Write-SetupStep 'receipt-read'"));
  // The record is checked before the missing task is accepted, so a changed record still refuses.
  assert.ok(owned.indexOf("throw 'The recorded task source changed.'") < deletedTask && deletedTask < owned.indexOf('$task = $tasks[0]'));
  // A task of another program was set apart before, so an unrecorded one here starts this installation's app.
  assert.ok(owned.indexOf('return @{foreign=$true') < owned.indexOf('if (!$recorded) { return Get-UnrecordedTask $tasks[0] }'));
  const unrecorded = task.slice(task.indexOf('function Get-UnrecordedTask'), task.indexOf('function Get-OwnedTask'));
  for (const check of ["Arguments -cne '--daemon'", '-cne $sid', 'LogonType -ne 3', 'RunLevel -ne 0']) assert.ok(unrecorded.includes(check), check);
});

test('close-app never refuses the update: a census or end failure is reported and the copy goes on', () => {
  const helper = readText('service-update.mjs');
  const start = helper.indexOf('function reopenedApps(');
  const end = helper.indexOf('\n/**\n * Runs after setup has closed the app', start);
  const root = 'C:\\Users\\a\\AppData\\Local\\Cotal';
  const join = (...parts: string[]) => parts.join('\\');
  const window = { pid: 10, parentPid: 1, name: 'cotal-desktop.exe', path: `${root}\\cotal-desktop.exe`, birth: 'window' };
  const launcher = { pid: 20, parentPid: 4, name: 'cotal-desktop.exe', path: `${root}\\cotal-desktop.exe`, birth: 'launcher', daemon: true };
  function exercise(task: (action: string, extra?: Record<string, string>) => unknown) {
    const calls: { action: string; targets?: unknown }[] = [];
    const close = runInNewContext(`let lastStep;\n${helper.slice(start, end)}\ncloseReopenedApps;`, {
      root, join, state: { launcher: { pid: 20, birth: 'launcher' } },
      task: (action: string, extra?: Record<string, string>) => { calls.push({ action, targets: extra?.COTAL_SETUP_END && JSON.parse(extra.COTAL_SETUP_END).targets }); return task(action, extra); },
    }) as () => string;
    return { message: close(), calls: JSON.parse(JSON.stringify(calls)) as { action: string; targets?: unknown }[] };
  }
  // The census fails: nothing is ended, nothing throws, and the message says setup continues.
  const failed = exercise(() => { throw new Error('The owned task could not complete census: timed out'); });
  assert.equal(failed.message, 'Cotal windows opened during the update could not be checked (The owned task could not complete census: timed out). Setup continues.');
  assert.deepEqual(failed.calls.map(call => call.action), ['census']);
  // An invalid census answer is the same.
  assert.match(exercise(() => ({})).message, /could not be checked \(The owned task returned an invalid census response\.\)\. Setup continues\./);
  // The census works and the end fails: still no throw.
  const endFailed = exercise(action => { if (action === 'census') return { processes: [window, launcher] }; throw new Error('end refused'); });
  assert.match(endFailed.message, /could not be checked \(end refused\)\. Setup continues\./);
  // A working pass ends only the reopened window, by pid, start time and path, never the launcher.
  const ok = exercise(action => action === 'census' ? { processes: [window, launcher] } : { ended: [10], left: [] });
  assert.equal(ok.message, 'Closed 1 Cotal window(s) opened during the update.');
  assert.deepEqual(ok.calls, [{ action: 'census' }, { action: 'end', targets: [{ pid: 10, birth: 'window', path: `${root}\\cotal-desktop.exe` }] }]);
  // Nothing reopened: no end call at all.
  const none = exercise(() => ({ processes: [launcher] }));
  assert.equal(none.message, 'No Cotal window was opened during the update.');
  assert.deepEqual(none.calls.map(call => call.action), ['census']);
  // close-app writes no result and never exits with a refusal: its mode only prints the pass's sentence.
  assert.match(helper, /\} else if \(mode === 'close-app'\) \{\n(?:.*\n){3}    process\.stdout\.write\(`\$\{closeReopenedApps\(\)\}\\n`\);\n  \} else if/);
});

test('a stop partway (code 25) records which files were held and by what, and never changes the result', () => {
  const hooks = readText('hooks.nsh');
  const helper = readText('service-update.mjs');
  const task = readText('service-task.ps1');
  // Setup runs the held step after writing its code-25 result and before the app opens, and clears the
  // record with its other results when any setup starts.
  const copied = hooks.slice(hooks.indexOf('Function CotalCopied'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function CotalCopied')));
  const code25 = copied.indexOf('StrCpy $CotalCode "25"');
  const held = copied.indexOf('service-update.mjs" held "$INSTDIR" "$CotalVersion"');
  assert.ok(copied.indexOf('$\\"code$\\":25') < code25 && code25 < held && held < copied.indexOf('Call CotalStoppedPartway'));
  assert.equal(hooks.split('service-update.mjs" held ').length, 2, 'only at code 25');
  const clear = hooks.slice(hooks.indexOf('Function CotalClearPhaseResult'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function CotalClearPhaseResult')));
  assert.match(clear, /Delete "\$LOCALAPPDATA\\CotalSetup\\stopped-partway\.txt"/);
  // The helper's held mode leaves setup's result in place: only the other modes clear it on start.
  assert.match(helper, /\['prepare', 'drain', 'close-app', 'held', 'finish', 'resume', 'abort'\]/);
  assert.match(helper, /if \(mode !== 'held'\) \{\n  rmSync\(resultFile, \{ force: true \}\);\n  rmSync\(messageFile, \{ force: true \}\);\n\}/);
  assert.doesNotMatch(helper.slice(helper.indexOf('function recordHeld'), helper.indexOf('\n}\n', helper.indexOf('function recordHeld'))), /outcome\(|messageFile/);
  // The record's lines, run in isolation: one per held file, or one that says none or why it could not be read.
  const start = helper.indexOf('function heldLines(');
  const end = helper.indexOf('\n/**\n * Runs after setup has closed the app', start);
  const stoppedResult = JSON.stringify({ schema: 1, outcome: 'refused', code: 25, message: 'Setup could not replace a file and stopped partway. Cotal opens so you can finish the update.', activeAgents: 0, fromVersion: null, toVersion: '0.191.2000', phase: 'copy' });
  const handover = JSON.stringify({ schema: 1, phase: 'copying', executableNames: ['cotal-desktop.exe', 'node.exe', 'OpenConsole.exe', 'uninstall.exe'], skippedProcesses: [] });
  function run(answer: (action: string) => unknown, files: Record<string, string> = { 'result.json': stoppedResult, 'service-update.json': handover }) {
    const written: string[] = [], printed: string[] = [], results: Record<string, unknown>[] = [];
    const proc = { exitCode: undefined as number | undefined, stdout: { write: (text: string) => { printed.push(text); } } };
    const record = runInNewContext(`let lastStep;\n${helper.slice(start, end)}\nrecordHeld;`, {
      heldFile: 'held.txt', resultFile: 'result.json', stateFile: 'service-update.json', task: answer,
      writeFileSync: (_path: string, text: string) => { written.push(text); },
      readFileSync: (path: string) => { if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }); return files[path]; },
      write: (_path: string, value: Record<string, unknown>) => { results.push(JSON.parse(JSON.stringify(value))); },
      process: proc,
    }) as () => void;
    record();
    assert.equal(written.length, 1);
    return { text: written[0], results, exitCode: proc.exitCode };
  }
  const exercise = (answer: (action: string) => unknown) => run(answer).text;
  assert.equal(exercise(() => ({ held: [{ file: 'runtime\\node_modules\\@cotal-ai\\seat\\build\\Release\\win32-x64\\peercred.node', pid: 6500, name: 'Node.js JavaScript Runtime' }] })),
    'runtime\\node_modules\\@cotal-ai\\seat\\build\\Release\\win32-x64\\peercred.node: Node.js JavaScript Runtime (6500)\r\n');
  assert.equal(exercise(() => ({ held: [{ file: 'runtime\\package.json', pid: 12, name: '' }] })), 'runtime\\package.json: a program (12)\r\n');
  assert.equal(exercise(() => ({ held: [] })), 'No file of the installation was held open when setup looked.\r\n');
  assert.equal(exercise(() => { throw new Error('The owned task could not complete held: timed out'); }), 'The files held open could not be listed (The owned task could not complete held: timed out).\r\n');
  assert.equal(exercise(() => ({})), 'The files held open could not be listed (The owned task returned an invalid held-files response.).\r\n');
  // Setup's code-25 result is always completed with the census prepare recorded in the handover, and
  // nothing else in it changes. Without a census in the handover, or without a code-25 result, the step
  // refuses by name, writes no result, and exits 1; the held-file lines are still recorded.
  const census = ['cotal-desktop.exe', 'node.exe', 'OpenConsole.exe', 'uninstall.exe'];
  const completed = run(() => ({ held: [] }));
  assert.deepEqual(completed.results, [{ ...JSON.parse(stoppedResult), skippedProcesses: [], executableNames: census }]);
  assert.equal(completed.exitCode, undefined);
  assert.equal(completed.text, 'No file of the installation was held open when setup looked.\r\n');
  // A result that already carries a census is overwritten with the handover's, never kept by chance.
  assert.deepEqual(run(() => ({ held: [] }), { 'result.json': JSON.stringify({ ...JSON.parse(stoppedResult), executableNames: ['x.exe'], skippedProcesses: [{ pid: 1 }] }), 'service-update.json': handover }).results,
    [{ ...JSON.parse(stoppedResult), skippedProcesses: [], executableNames: census }]);
  const refusals: [string, Record<string, string>, string][] = [
    ['no census in the handover', { 'result.json': stoppedResult, 'service-update.json': JSON.stringify({ schema: 1, phase: 'copying' }) }, 'the setup handover has no process census'],
    ['no handover', { 'result.json': stoppedResult }, 'ENOENT: service-update.json'],
    ['another result', { 'result.json': JSON.stringify({ ...JSON.parse(stoppedResult), code: 24 }), 'service-update.json': handover }, 'setup has not stopped partway (no code-25 result)'],
    ['no result', { 'service-update.json': handover }, 'ENOENT: result.json'],
  ];
  for (const [why, files, reason] of refusals) {
    const refused = run(() => ({ held: [{ file: 'runtime\\package.json', pid: 12, name: 'Windows PowerShell' }] }), files);
    assert.deepEqual(refused.results, [], `${why}: no result is written`);
    assert.equal(refused.exitCode, 1, `${why}: the step fails`);
    assert.equal(refused.text, `runtime\\package.json: Windows PowerShell (12)\r\nThe code-25 result could not be completed with the process census: ${reason}.\r\n`, why);
  }
  // The installer goes on to its stop either way: the held step's own exit code never changes setup's 25.
  assert.match(copied, /service-update\.mjs" held "\$INSTDIR" "\$CotalVersion"'\n    Pop \$0\n    Call CotalStoppedPartway/);
  // The task's held action reads only: Restart Manager's list, one session per batch and per narrowed file,
  // and nothing that ends, restarts or changes a process.
  const action = task.slice(task.indexOf("if ($Action -eq 'held')"), task.indexOf('$owned = Get-OwnedTask'));
  assert.match(task, /ValidateSet\('inspect','disable','enable','start','census','end','held','watch','recover'\)/);
  assert.match(action, /RmGetList/);
  assert.doesNotMatch(action, /RmShutdown|RmRestart|TerminateProcess|Stop-Process|\.Kill\(/);
  assert.match(action, /function Get-HeldInSession\(\[string\[\]\]\$paths\) \{\n      \$session = \[uint32\]0\n      if \(\[HeldFiles\]::RmStartSession/);
  assert.equal(action.split('RmStartSession(').length - 1, 2, 'declared once, called once per session');
});

test('an uninstall refusal records which step refused and the line it printed, and a later pass removes the record', () => {
  const hooks = readText('hooks.nsh');
  const start = hooks.indexOf('!macro NSIS_HOOK_PREUNINSTALL');
  const body = hooks.slice(start, hooks.indexOf('!macroend', start));
  const steps = [['--remove-service', 'remove-service'], ['--close-app', 'close-app'], ['--remove-command-line', 'remove-command-line']];
  // Each step: the command, then on a non-zero exit the record, then the dialog (interactive only), then code 21.
  for (const [flag, name] of steps) {
    const call = body.indexOf(`cotal-desktop.exe" ${flag}'`);
    const record = body.indexOf(`Push "${name}"\n      Call un.CotalUninstallRefused`, call);
    const refusal = body.indexOf('SetErrorLevel 21', call);
    assert.ok(call > 0 && record > call && refusal > record, `${name}: recorded before code 21`);
    assert.ok(record < body.indexOf('MessageBox', call), `${name}: recorded before the dialog`);
  }
  assert.equal(body.split('SetErrorLevel 21').length, 4, 'what the uninstaller refuses is unchanged: three refusals');
  assert.equal(body.split('Call un.CotalUninstallRefused').length, 4);
  // Past all three steps, the record of an earlier refusal goes, inside the same not-update branch.
  const clear = body.indexOf('Delete "$LOCALAPPDATA\\CotalSetup\\uninstall-message.txt"');
  assert.ok(clear > body.lastIndexOf('SetErrorLevel 21') && clear < body.lastIndexOf('${EndIf}'));
  // The record: one plain line, "<step>: <the command's line>", in its own file beside setup's results.
  const fn = hooks.slice(hooks.indexOf('Function un.CotalUninstallRefused'), hooks.indexOf('FunctionEnd', hooks.indexOf('Function un.CotalUninstallRefused')));
  assert.match(fn, /FileOpen \$3 "\$LOCALAPPDATA\\CotalSetup\\uninstall-message\.txt" w/);
  assert.match(fn, /FileWrite \$3 "\$2: \$1\$\\r\$\\n"/);
  assert.ok(fn.indexOf('Push $3') < fn.indexOf('FileOpen') && fn.lastIndexOf('Pop $3') > fn.indexOf('FileClose'), 'restores the register it uses');
  assert.doesNotMatch(fn, /CotalSetup\\(?:result\.json|message\.txt)"/, 'setup\'s own result files are left alone');
  // The presence check puts the record in its failure, for the NSIS uninstall only: the record is the NSIS
  // uninstaller's, and the msi pass runs after the nsis one, so a record left by an NSIS refusal must
  // never be shown as the reason an msi uninstall failed.
  const presence = readFileSync(new URL('../scripts/check-presence-windows.ps1', import.meta.url), 'utf8');
  const exitCheck = presence.slice(presence.indexOf('if ($p.ExitCode -notin @(0, 3010)) {'), presence.indexOf('throw "$kind uninstall exited'));
  assert.match(exitCheck, /\$reason = if \(\$kind -eq 'nsis' -and \(Test-Path -LiteralPath \$why\)\)/);
  assert.equal(presence.split('uninstall-message.txt').length, 2, 'read in one place');
  assert.match(presence, /CotalSetup\\uninstall-message\.txt'[\s\S]{0,200}throw "\$kind uninstall exited \$\(\$p\.ExitCode\)\$reason"/);
});
