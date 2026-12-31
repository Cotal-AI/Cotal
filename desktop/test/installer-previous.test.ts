import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

// How setup keeps the version that an update replaces, and goes back to it when the new one doesn't come up. The files are real ones in a
// folder of the test's own. What asks Windows, and what starts a program, is scripted.
const installers = new URL('../src-tauri/installers/', import.meta.url);
const text = (name: string) => fs.readFileSync(new URL(name, installers), 'utf8').replace(/\r\n/g, '\n');
interface Place { root: string; directory: string }
interface Kept { version: string; programs: Record<string, string>; records: Record<string, string>; swapping?: boolean; resumed?: boolean }
const previous = await import(new URL('previous-version.mjs', installers).href) as {
  PROGRAMS: string[];
  FOLDER: string;
  strictRecords(local: string, settings: string): Record<string, string>;
  keep(given: Place & { version: string; records: Record<string, string>; ready?: () => void }): Promise<void>;
  recorded(given: Place & { version: string }): Kept | undefined;
  kept(given: Place & { version: string }): Kept | undefined;
  check(given: Place & { record: Kept; files: (files: { path: string; sha256: string }[], runtime: string) => Promise<void> }): Promise<void>;
  changedRecords(record: Kept, now: Record<string, string>): string[];
  putBack(given: Place & { record: Kept }): Promise<void>;
  forget(place: Place): string | undefined;
  leaveOut(directory: string, version: string, from: string): void;
  leftOut(directory: string): { version: string; from: string } | undefined;
  stopLeavingOut(directory: string): void;
};
const OLD = '1.0.0', NEW = '1.1.0';
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const put = (file: string, content: string) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, content); };

/** The files of one version, as its installer writes them. */
function install(root: string, version: string, without: string[] = []) {
  for (const name of previous.PROGRAMS) if (!without.includes(name)) put(join(root, name), `${name} of ${version}`);
  const files = ['package.json', 'dist/cotal.js', `dist/only-${version}.js`].map(path => {
    put(join(root, 'runtime', path), path === 'package.json' ? JSON.stringify({ version }) : `${path} of ${version}`);
    return { path, sha256: sha256(join(root, 'runtime', path)) };
  });
  put(join(root, 'runtime/desktop-runtime.json'), JSON.stringify({ version, files }));
}
/** Every file below a folder, with its content. */
const contents = (folder: string): Record<string, string> => Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => { const file = join(entry.parentPath, entry.name); return [file.slice(folder.length + 1).replaceAll('\\', '/'), fs.readFileSync(file, 'utf8')] as const; }).sort(([a], [b]) => a < b ? -1 : 1));

function place(context: TestContext) {
  const home = fs.mkdtempSync(join(tmpdir(), 'cotal-previous-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = join(home, 'local'), roaming = join(home, 'roaming'), root = join(local, 'Cotal'), directory = join(local, 'CotalSetup');
  fs.mkdirSync(directory, { recursive: true });
  install(root, OLD);
  // The person's own data lies in the same folder.
  put(join(root, 'daemon/space.a/manager.json'), 'theirs');
  put(join(root, 'previous/mine.txt'), 'theirs');
  put(join(root, 'daemon/space.a/service-identity.json'), 'identity');
  put(join(roaming, 'Cotal/seed/stamp.json'), 'stamp');
  return { home, local, roaming, root, directory, records: () => previous.strictRecords(local, join(roaming, 'Cotal')) };
}
const sameFiles = async (files: { path: string; sha256: string }[], runtime: string) => { for (const file of files) if (sha256(join(runtime, file.path)) !== file.sha256) throw new Error(`${file.path} differs`); };

test('the kept version comes back exactly as it was, with nothing of the new one left', async context => {
  const at = place(context), before = contents(at.root);
  fs.rmSync(join(at.root, 'setup/previous-version.mjs'));
  delete before['setup/previous-version.mjs'];
  await previous.keep({ ...at, version: OLD, records: at.records() });
  assert.deepEqual([fs.existsSync(join(at.root, 'runtime')), fs.existsSync(join(at.root, 'cotal-desktop.exe'))], [false, true], 'the app itself stays where it is');
  install(at.root, NEW);
  assert.equal(previous.kept({ ...at, version: NEW }), undefined, 'it is kept for the version that ran');
  assert.equal(previous.kept({ ...at, root: `${at.root}2`, version: OLD }), undefined, 'and for this installation');
  const record = previous.kept({ ...at, version: OLD });
  assert.ok(record);
  await previous.check({ ...at, record, files: sameFiles });
  await previous.putBack({ ...at, record });
  const folder = previous.forget(at);
  assert.equal(folder, join(at.root, previous.FOLDER));
  assert.equal(previous.kept({ ...at, version: OLD }), undefined);
  fs.rmSync(folder!, { recursive: true });
  assert.deepEqual(contents(at.root), before);
  assert.equal(previous.forget(at), undefined);
});

test('what was kept is only used when it is still what was there before', async context => {
  for (const [name, damage, says] of [
    ['a program', 'node.exe', /node\.exe of Cotal 1\.0\.0 changed/], ['the list of files', 'runtime/desktop-runtime.json', /file list of Cotal 1\.0\.0 changed/],
    ['a file of the runtime', 'runtime/dist/cotal.js', /dist\/cotal\.js differs/],
  ] as const) {
    const at = place(context);
    await previous.keep({ ...at, version: OLD, records: {} });
    const record = previous.kept({ ...at, version: OLD })!;
    put(join(at.root, previous.FOLDER, damage), 'something else');
    await assert.rejects(previous.check({ ...at, record, files: sameFiles }), says, name);
  }
});

test('a version that can\'t be kept stays where it is', async context => {
  const at = place(context);
  fs.rmSync(join(at.root, 'runtime/desktop-runtime.json'));
  const before = contents(at.root);
  await assert.rejects(previous.keep({ ...at, version: OLD, records: {} }));
  assert.deepEqual([contents(at.root), fs.readdirSync(at.directory)], [before, []]);
});

test('a swap that can\'t be finished is undone', async context => {
  const at = place(context);
  await previous.keep({ ...at, version: OLD, records: {} });
  install(at.root, NEW);
  const before = contents(at.root);
  // Nothing can take the place of a folder that isn't empty.
  put(join(at.root, `${previous.FOLDER}/replaced/uninstall.exe/in-the-way`), 'x');
  const record = previous.kept({ ...at, version: OLD })!;
  const error = await previous.putBack({ ...at, record }).then(() => undefined, (error: Error & { torn?: boolean }) => error);
  assert.ok(error && error.torn === false);
  assert.equal(previous.kept({ ...at, version: OLD })?.swapping, undefined, 'the next run checks everything again');
  fs.rmSync(join(at.root, `${previous.FOLDER}/replaced`), { recursive: true });
  delete before[`${previous.FOLDER}/replaced/uninstall.exe/in-the-way`];
  assert.deepEqual(contents(at.root), before);
  // Where that doesn't work either, the error says so.
  let renames = 0;
  const torn = await cutOff(() => { if (++renames >= 3) throw new Error('held'); }, { root: 'root', directory: '', record: { version: OLD, programs: {}, records: {} } }).then(() => undefined, (error: Error & { torn?: boolean }) => error);
  assert.deepEqual([torn?.message, torn?.torn, renames], ['held', true, 4]);
});

/** The shipped swap with a `move` of the test's own. Without real files every name exists on both sides. */
function cutOff(move: (from: string, to: string) => Promise<void> | void, given: Place & { record: Kept }, files?: object) {
  const module = text('previous-version.mjs'), body = module.slice(module.indexOf('export async function putBack'), module.indexOf('/** The kept version is not needed'));
  return (runInNewContext(`${body.replace('export ', '')}
putBack`, { PROGRAMS: ['a', 'b'], folder: (root: string) => join(root, previous.FOLDER), join, dirname, Object, Error,
    existsSync: () => true, mkdirSync: () => {}, rmSync: () => {}, copyFileSync: () => {}, digest: () => 'other', note: () => {}, move: async (from: string, to: string) => move(from, to), ...files }) as (given: object) => Promise<void>)(given);
}

test('a swap that was cut off by a restart is finished by the next run, wherever it stopped', async context => {
  let stops = 0;
  for (let stop = 0; ; stop++) {
    const at = place(context), before = contents(at.root);
    await previous.keep({ ...at, version: OLD, records: {} });
    install(at.root, NEW);
    const record = previous.kept({ ...at, version: OLD })!;
    // The computer goes off right before this rename or in the middle of this copy. Nothing after it happens, the undoing neither.
    let steps = 0, off = false;
    const never = new Promise<void>(() => {});
    const done = await new Promise<boolean>(resolve => {
      const goesOff = () => { if (off || steps++ === stop) off = true; if (off) resolve(false); return off; };
      void cutOff((from, to) => { if (goesOff()) return never; fs.renameSync(from, to); }, { ...at, record }, {
        PROGRAMS: previous.PROGRAMS, existsSync: fs.existsSync, mkdirSync: fs.mkdirSync, digest: sha256, rmSync: () => { assert.ok(off); },
        copyFileSync: (from: string, to: string) => { if (goesOff()) { fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 5)); throw new Error('off'); } fs.copyFileSync(from, to); },
        note: (directory: string, record: Kept, more: object) => { if (!off) { Object.assign(record, more); fs.writeFileSync(join(directory, 'previous.json'), JSON.stringify(record)); } },
      }).then(() => resolve(true));
    });
    for (const name of previous.PROGRAMS) assert.equal(fs.readFileSync(join(at.root, previous.FOLDER, name), 'utf8'), `${name} of ${OLD}`, 'the version before can still run');
    if (!done) {
      const found = previous.kept({ ...at, version: OLD });
      assert.equal(found?.swapping, true, `stopped at step ${stop + 1}`);
      await previous.putBack({ ...at, record: found! });
      stops++;
    }
    fs.rmSync(previous.forget(at)!, { recursive: true });
    assert.deepEqual(contents(at.root), before, `stopped at step ${stop + 1}`);
    if (done) break;
  }
  assert.equal(stops, 2 * (1 + previous.PROGRAMS.length), 'every rename and every copy was a place to stop');
});

test('a file that the version before may not be able to read is noticed', context => {
  const at = place(context), record = { version: OLD, programs: {}, records: at.records() };
  assert.equal(Object.keys(record.records).length, 2);
  assert.deepEqual(previous.changedRecords(record, at.records()), []);
  put(join(at.root, 'daemon/space.a/manager.json'), 'an older version reads this one all the same');
  assert.deepEqual(previous.changedRecords(record, at.records()), []);
  for (const file of [join(at.root, 'daemon/space.a/service-identity.json'), join(at.root, 'daemon/space.b/manager-cleanup.json'), join(at.root, 'daemon/accounts/a1/computer.json'),
    join(at.root, 'daemon/space.a/manager/.cotal/auth/space.a/manager-authority-route.json'), join(at.root, 'daemon/space.a/manager/.cotal/manager-execution.a.1.json'), join(at.roaming, 'Cotal/seed/stamp.json')]) {
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    put(file, 'new');
    assert.deepEqual(previous.changedRecords(record, at.records()), [file]);
    if (old === undefined) fs.rmSync(file); else put(file, old);
  }
  fs.rmSync(join(at.root, 'daemon/space.a/service-identity.json'));
  assert.deepEqual(previous.changedRecords(record, at.records()), [], 'one that is gone is nothing to read');
});

test('a folder of the person\'s own is still there after an update, a way back and an uninstall', async context => {
  const works = await copied(context), theirs = (at: At) => fs.readFileSync(join(at.root, 'previous/mine.txt'), 'utf8');
  const went = await helper(works, { answers: () => 'ready' });
  assert.deepEqual([went.result?.code, went.version, went.dropped.length, theirs(works)], [0, NEW, 1, 'theirs']);
  const fails = await copied(context), back = await helper(fails, { program: still, running: service(fails) });
  assert.deepEqual([back.result?.code, back.version, back.dropped.length, theirs(fails)], [26, OLD, 1, 'theirs']);
  // What is deleted with all that is in it, and where the app looks for it.
  const removed = [...text('hooks.nsh').matchAll(/RMDir \/r "\$INSTDIR\\([^"]*)"/g)].map(match => match[1]);
  assert.deepEqual([previous.FOLDER, removed, /const KEPT: &str = "([^"]*)";/.exec(text('../src/setup_finish.rs'))?.[1]], ['cotal-previous', ['cotal-previous'], 'cotal-previous']);
});

test('setup keeps every program that it installs', () => {
  const { bundle } = JSON.parse(fs.readFileSync(new URL('../tauri.windows.conf.json', installers), 'utf8')) as { bundle: { externalBin: string[]; resources: Record<string, string> } };
  const installed = [...bundle.externalBin.map(name => `${name.split('/').at(-1)}.exe`), ...Object.values(bundle.resources).filter(name => name !== 'runtime/'), 'cotal-desktop.exe', 'uninstall.exe'];
  assert.deepEqual([...previous.PROGRAMS].sort(), installed.sort());
});

// The whole helper ------------------------------------------------------------------------------------------------------------------

interface Row { pid: number; parentPid: number; name: string; path: string; birth: string; daemon?: boolean }
interface Look { instances: number; run: string | null; cpuMs: number; bytes: number }
type At = ReturnType<typeof place>;
interface Script {
  mode?: string;
  env?: Record<string, string>;
  /** What the service answers, by the seconds since it was asked first. */
  answers?: (seconds: number) => 'ready' | 'starting' | 'late' | 'nobody' | 'refuses';
  /** What the program does, by the seconds since then. */
  program?: (seconds: number) => Look | Error;
  running?: Row[];
  receipt?: () => string;
  /** How the step that starts the version before ends. */
  abort?: number | null;
  byApp?: boolean;
}
const service = (at: At): Row[] => [
  { pid: 20, parentPid: 4, name: 'cotal-desktop.exe', path: join(at.root, 'cotal-desktop.exe'), birth: 'b20', daemon: true },
  { pid: 21, parentPid: 20, name: 'node.exe', path: join(at.root, 'node.exe'), birth: 'b21' },
  { pid: 22, parentPid: 21, name: 'node.exe', path: join(at.root, 'node.exe'), birth: 'b22' },
];

let lastRegistry: string[][] = [];
/** Runs the shipped helper as a whole, with the shipped module that keeps the version before. */
async function helper(at: At, { mode = 'finish', env = {}, answers = () => 'nobody', program = () => ({ instances: 1, run: 'a', cpuMs: 0, bytes: 0 }), running = [], receipt = () => 'r', abort = 0, byApp = false }: Script = {}) {
  const source = text('service-update.mjs');
  let now = 1_000_000, asked: number | undefined, rows = [...running];
  class Clock extends Date { constructor() { super(now); } static override now() { return now; } }
  class EndpointRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }
  const tasks: string[] = [], started: unknown[][] = [], ended: number[] = [], registry: string[][] = [];
  lastRegistry = registry;
  let enabled = false, watched = 0;
  const seconds = () => (now - (asked ?? now)) / 1000;
  const folder = byApp ? join(at.root, 'setup') : join(at.home, 'plugins');
  const process = { argv: ['node', 'service-update.mjs', mode, at.root, NEW], env: { LOCALAPPDATA: at.local, APPDATA: at.roaming, SystemRoot: 'C:\\Windows', ...env } as Record<string, string>,
    platform: 'win32', pid: 7, ppid: 6, execPath: 'node.exe', execArgv: [], exitCode: undefined as number | undefined, on: () => {}, stdout: { write: () => true } };
  const child = { on: () => child, unref: () => {} };
  const sandbox = {
    console, Buffer, JSON, Number, String, Object, Array, Set, Map, Error, Date: Clock, Math, RegExp, Promise, setTimeout, clearTimeout, performance, process, previous,
    createHash, readFile, join, dirname, resolve, isAbsolute, pathToFileURL, fileURLToPath: () => join(folder, 'service-task.ps1'),
    execFileSync: (program: string, args: string[]) => { assert.equal(program, join('C:\\Windows', 'System32', 'reg.exe')); registry.push([...args]); },
    existsSync: fs.existsSync, mkdirSync: fs.mkdirSync, readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, rmdirSync: fs.rmdirSync, renameSync: fs.renameSync, rmSync: fs.rmSync, writeFileSync: fs.writeFileSync,
    delay: async (ms: number) => { now += ms; },
    spawn: (...call: unknown[]) => { started.push(call); return child; },
    spawnSync: (...call: unknown[]) => { started.push(call); return { status: abort }; },
    taskStub: (action: string, extra?: { COTAL_SETUP_END?: string }) => {
      tasks.push(action);
      now += 1_000;
      if (action === 'enable') enabled = true;
      if (action === 'disable') enabled = false;
      if (action === 'start' && !enabled) throw new Error('The owned task is disabled.');
      if (action === 'watch') { watched++; const look = program(seconds()); if (look instanceof Error) throw look; return look; }
      if (action === 'census') return { processes: rows, skipped: [], executableNames: [] };
      if (action === 'end') {
        const targets = (JSON.parse(extra!.COTAL_SETUP_END!) as { targets: Row[] }).targets.map(({ pid }) => pid);
        ended.push(...targets);
        rows = rows.filter(row => !targets.includes(row.pid));
        return { ended: targets };
      }
      return { installed: true, enabled, instances: rows.some(row => row.daemon) ? 1 : 0, receiptDigest: receipt() };
    },
    loadStub: () => ({
      paths: {}, endpoint: { EndpointRefusal }, lifetime: {},
      client: { queryDaemon: async () => {
        asked ??= now;
        switch (answers(seconds())) {
          case 'ready': return { ok: true, result: { version: (JSON.parse(fs.readFileSync(join(at.root, 'runtime/package.json'), 'utf8')) as { version: string }).version, state: 'ready' } };
          case 'starting': return { ok: true, result: { version: NEW, state: 'starting' } };
          case 'late': now += 1_000; throw new Error("timed out waiting for the daemon's reply");
          case 'refuses': throw new EndpointRefusal('DIR_WRONG_MODE', 'The folder is open to others');
          default: throw new EndpointRefusal('NOT_RUNNING', 'no daemon answers');
        }
      } },
    }),
  };
  const wrapped = source.slice(source.indexOf('\nconst [mode, rawRoot, targetVersion]'))
    .replace("new URL('service-task.ps1', import.meta.url)", "'service-task.ps1'")
    .replace(/\nconst task = \(action, extra = \{\}\) => \{[\s\S]*?\n\};\n/, '\nconst task = (action, extra) => taskStub(action, extra);\n')
    .replace(/\nasync function load\(\) \{[\s\S]*?\n\}\n/, '\nasync function load() { return modules = loadStub(); }\n');
  assert.ok(wrapped.includes('taskStub(action, extra)') && wrapped.includes('loadStub()') && !wrapped.includes('import.meta'), 'the task and load seams were found');
  await runInNewContext(`(async () => {${wrapped}\n})()`, sandbox);
  const file = join(at.directory, 'result.json'), result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { code: number; outcome: string; message: string; fromVersion: string | null } : undefined;
  return { result, tasks, started, ended, registry, seconds: seconds(), watched, exitCode: process.exitCode, version: (JSON.parse(fs.readFileSync(join(at.root, 'runtime/package.json'), 'utf8')) as { version: string }).version,
    open: fs.existsSync(join(at.directory, 'service-update.json')) ? (JSON.parse(fs.readFileSync(join(at.directory, 'service-update.json'), 'utf8')) as { phase: string }).phase : undefined, dropped: started.filter(([program]) => String(program).endsWith('cmd.exe')) };
}
const handover = (at: At, more: Record<string, unknown> = {}) => put(join(at.directory, 'service-update.json'), JSON.stringify({ schema: 1, installPath: at.root, targetVersion: NEW, oldVersion: OLD, installed: true, foreign: false, receiptDigest: 'r', taskEnabled: true, settings: '', running: true, phase: 'copying', preparedHere: true, preparedBy: 6, ...more }));
/** An installation as setup leaves it for its last step: the version before is kept, and the new one is in place. */
async function copied(context: TestContext, more: Record<string, unknown> | ((at: At) => Record<string, unknown>) = {}) {
  const at = place(context);
  handover(at, typeof more === 'function' ? more(at) : more);
  const drained = await helper(at, { mode: 'drain' }).catch(error => { if (!/ENOENT/.test(String(error))) throw error; return undefined; });
  assert.equal(drained, undefined, 'the runtime was set aside');
  assert.deepEqual(lastRegistry, [runOnceOn(at)], 'a restart from here on starts the version before');
  assert.ok(previous.kept({ ...at, version: OLD }));
  install(at.root, NEW);
  return at;
}
const WINDOWS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
const listedAs = (version: string) => ['add', `${WINDOWS}\\Uninstall\\Cotal`, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', version, '/f'];
const runOnceOn = (at: At) => ['add', `${WINDOWS}\\RunOnce`, '/v', '!CotalSetup', '/t', 'REG_SZ', '/d', `"${join(at.root, previous.FOLDER, 'cotal-desktop.exe')}" --finish-setup`, '/f'];
const RUN_ONCE_OFF = ['delete', `${WINDOWS}\\RunOnce`, '/v', '!CotalSetup', '/f'];
const still = (): Look => ({ instances: 1, run: 'a', cpuMs: 500, bytes: 1_000_000 });

test('a new version that answers stays, and the one before is deleted without setup waiting for it', async context => {
  const at = await copied(context);
  previous.leaveOut(at.directory, '1.0.9', '1.0.8');
  const run = await helper(at, { answers: seconds => seconds > 20 ? 'ready' : 'nobody', program: seconds => ({ ...still(), cpuMs: seconds * 100 }) });
  assert.deepEqual([run.result?.code, run.result?.outcome, run.version, run.open], [0, 'updated', NEW, undefined]);
  assert.deepEqual([previous.kept({ ...at, version: OLD }), previous.leftOut(at.directory)], [undefined, undefined]);
  assert.equal(run.started.length, 1);
  const [program, args, options] = run.dropped[0] as [string, string[], Record<string, unknown>];
  assert.equal(program, join('C:\\Windows', 'System32', 'cmd.exe'));
  assert.deepEqual([...args], ['/d', '/s', '/c', `"rmdir /s /q "\\\\?\\${join(at.root, previous.FOLDER)}""`]);
  assert.deepEqual([options.detached, options.windowsHide, options.windowsVerbatimArguments, options.stdio], [true, true, true, 'ignore']);
});

test('a new version that doesn\'t come up makes room for the one before', async context => {
  const cases: [string, Script & { damage?: (at: At) => void }, RegExp, (run: Awaited<ReturnType<typeof helper>>) => void][] = [
    ['a file isn\'t complete', { damage: at => put(join(at.root, 'runtime/dist/cotal.js'), 'cut off') }, /incomplete at dist\/cotal\.js\.$/, run => assert.deepEqual([run.tasks.includes('start'), run.watched], [false, 0], 'nothing of it was started')],
    ['it ends twice', { program: () => ({ instances: 0, run: null, cpuMs: 0, bytes: 0 }) }, /ended twice right after its start\.$/, run => assert.ok(run.tasks.filter(action => action === 'start').length === 2 && run.seconds < 60, `after ${run.seconds} s`)],
    ['Task Scheduler starts it again and again', { program: seconds => ({ ...still(), run: `run ${Math.floor(seconds / 15)}` }) }, /ended twice/, run => assert.equal(run.tasks.filter(action => action === 'start').length, 1)],
    ['it does nothing', { program: still }, /did nothing for 2 minutes\.$/, run => assert.ok(run.seconds >= 120 && run.seconds < 200, `after ${run.seconds} s`)],
    ['it stands still after a while', { program: seconds => ({ ...still(), cpuMs: Math.min(seconds, 40) * 100 }) }, /did nothing for 2 minutes\.$/, run => assert.ok(run.seconds >= 155, `after ${run.seconds} s`)],
    ['it refuses every question', { answers: () => 'refuses' }, /The folder is open to others\.$/, run => assert.ok(run.seconds >= 60)],
  ];
  for (const [name, { damage, ...script }, why, more] of cases) {
    const at = await copied(context);
    damage?.(at);
    const run = await helper(at, { ...script, running: name.startsWith('a file') ? [] : service(at) });
    assert.deepEqual([run.result?.code, run.result?.outcome, run.exitCode, run.result?.fromVersion, run.version], [26, 'went-back', 26, OLD, OLD], `${name}: ${run.result?.message}`);
    assert.match(run.result!.message, /^The update to Cotal 1\.1\.0 did not work, so Cotal 1\.0\.0 is installed again and its background service is running\. What happened: /);
    assert.match(run.result!.message, why, name);
    assert.deepEqual([run.started[0][0], ...run.started[0][1] as string[]], [join(at.root, 'node.exe'), join(at.root, 'setup', 'service-update.mjs'), 'abort', at.root, NEW], 'the version before starts its service itself');
    assert.deepEqual(run.registry, [listedAs(OLD), RUN_ONCE_OFF], 'Windows names that version, and starts nothing after a restart');
    assert.equal(run.dropped.length, 1);
    assert.deepEqual([previous.leftOut(at.directory)?.version, previous.leftOut(at.directory)?.from], [NEW, OLD]);
    assert.equal(run.open, 'ready', 'its files are all there, and only the service has to start');
    assert.equal(fs.readFileSync(join(at.root, 'cotal-desktop.exe'), 'utf8'), `cotal-desktop.exe of ${OLD}`);
    assert.equal(fs.existsSync(join(at.root, 'runtime/dist/only-1.1.0.js')), false);
    more(run);
  }
  assert.equal(cases.length, 6);
});

test('a new version that is only slow stays', async context => {
  const cases: [string, Script][] = [
    ['it works', { program: seconds => ({ ...still(), cpuMs: seconds * 100 }) }], ['it reads', { program: seconds => ({ ...still(), bytes: seconds * 100_000 }) }],
    ['it rests, then works on', { program: seconds => ({ ...still(), cpuMs: seconds > 90 ? seconds * 100 : 500 }) }], ['it takes the question', { answers: () => 'late', program: still }], ['it says that it starts', { answers: () => 'starting', program: still }],
    ['nobody can look', { program: () => new Error('timed out') }], ['its program isn\'t found', { program: () => ({ instances: 1, run: null, cpuMs: 0, bytes: 0 }) }], ['it ended once', { program: seconds => seconds < 12 ? { instances: 0, run: null, cpuMs: 0, bytes: 0 } : { ...still(), cpuMs: seconds * 100 } }],
  ];
  for (const [name, script] of cases) {
    const at = await copied(context), run = await helper(at, { ...script, running: service(at) });
    assert.deepEqual([run.result?.code, run.result?.outcome, run.version, run.open], [23, 'started-unconfirmed', NEW, undefined], `${name}: ${run.result?.message}`);
    assert.deepEqual([run.ended, previous.leftOut(at.directory), run.dropped.length], [[], undefined, 1], name);
    assert.equal(run.result!.message, 'Cotal 1.1.0 is installed. Its background service is still starting. Open Cotal to see when it is ready.');
  }
  assert.equal(cases.length, 8);
});

test('setup goes back only where nothing speaks against it', async context => {
  const cases: [string, Script & { damage?: (at: At) => void }, RegExp][] = [
    ['the new version saved something', { damage: at => put(join(at.root, 'daemon/space.a/manager-cleanup.json'), 'new') }, /1\.1\.0 saved something that Cotal 1\.0\.0 may not be able to read\.$/],
    ['the kept version changed', { damage: at => put(join(at.root, `${previous.FOLDER}/runtime/dist/cotal.js`), 'changed') }, /incomplete at dist\/cotal\.js\.$/],
    ['a kept program changed', { damage: at => put(join(at.root, `${previous.FOLDER}/node.exe`), 'changed') }, /node\.exe of Cotal 1\.0\.0 changed\.$/],
    ['another program runs from the installation', { running: [{ pid: 90, parentPid: 1, name: 'node.exe', path: 'node.exe', birth: 'b90' }] }, /still run from the installation: node\.exe \(90\)\.$/],
  ];
  for (const [name, { damage, running = [], ...script }, why] of cases) {
    const at = await copied(context);
    damage?.(at);
    const run = await helper(at, { ...script, program: still, running: [...service(at), ...running] });
    assert.deepEqual([run.result?.code, run.result?.outcome, run.version, run.open], [23, 'started-unconfirmed', NEW, undefined], `${name}: ${run.result?.message}`);
    assert.match(run.result!.message, /^Cotal 1\.1\.0 is installed\. Its background service has not answered yet\. Open Cotal to see when it is ready\. Its background service did nothing for 2 minutes\. Going back to Cotal 1\.0\.0 was not possible: /);
    assert.match(run.result!.message, why, name);
    assert.deepEqual(run.tasks.slice(-2), ['enable', 'start'], 'the new one runs again');
    assert.deepEqual([previous.leftOut(at.directory), run.ended.includes(90)], [undefined, false], name);
  }
  assert.equal(cases.length, 4);
  // The registration belongs to the service that the new version changed.
  const at = await copied(context);
  let looks = 0;
  const run = await helper(at, { program: still, receipt: () => ++looks === 1 ? 'r' : 'another' });
  assert.match(run.result!.message, /not possible: the record of the background service changed\.$/);
});

test('setup looks where the service keeps its settings, and keeps nothing where it doesn\'t know', async context => {
  const stamp = (at: At) => join(at.home, 'chosen/cotal/seed/stamp.json'), unused = (at: At) => join(at.roaming, 'Cotal/seed/stamp.json');
  for (const [name, changed, code, version] of [['its own folder', stamp, 23, NEW], ['the usual one, which it doesn\'t use', unused, 26, OLD]] as const) {
    const at = await copied(context, at => { put(stamp(at), 'stamp'); return { settings: ` ${join(at.home, 'chosen')}` }; });
    put(changed(at), 'new');
    const run = await helper(at, { program: still, running: service(at) });
    assert.deepEqual([run.result?.code, run.version], [code, version], `${name}: ${run.result?.message}`);
  }
  for (const settings of [null, undefined, 'only/a/part']) {
    const at = place(context);
    handover(at, { settings });
    await helper(at, { mode: 'drain' });
    assert.deepEqual([previous.recorded({ ...at, version: OLD }), fs.existsSync(join(at.root, 'runtime')), lastRegistry], [undefined, true, [RUN_ONCE_OFF]], String(settings));
  }
});

test('where the new files aren\'t complete either, nothing starts, and the next setup can still go back', async context => {
  const at = await copied(context);
  put(join(at.root, 'runtime/dist/cotal.js'), 'cut off');
  put(join(at.root, 'daemon/space.a/manager-cleanup.json'), 'new');
  const run = await helper(at);
  assert.deepEqual([run.result?.code, run.version, run.open, run.tasks.includes('start'), run.started], [21, NEW, 'copying', false, []]);
  assert.match(run.result!.message, /^The replacement runtime is incomplete at dist\/cotal\.js\. Going back to Cotal 1\.0\.0 was not possible: .* Run the installer again\.$/);
  assert.ok(previous.kept({ ...at, version: OLD }));
});

test('what the version before does after setup went back to it is said', async context => {
  for (const [abort, says] of [[23, 'is installed again. Its background service is still starting.'], [21, 'is installed again. Its background service was not confirmed. Open Cotal to start it.'], [null, 'was not confirmed. Open Cotal to start it.']] as const) {
    const at = await copied(context), run = await helper(at, { program: still, running: service(at), abort });
    assert.deepEqual([run.result?.code, run.version], [26, OLD]);
    assert.ok(run.result!.message.includes(says), run.result!.message);
  }
});

test('setup ends what the new version started, and nothing else', async context => {
  const at = await copied(context), other = { pid: 30, parentPid: 21, name: 'node.exe', path: join(at.root, 'node.exe'), birth: 'b30' };
  const run = await helper(at, { program: still, running: [...service(at), other, { pid: 40, parentPid: 1, name: 'cotal-desktop.exe', path: join(at.root, 'cotal-desktop.exe'), birth: 'b40' }] });
  assert.equal(run.result?.code, 26);
  assert.deepEqual([...run.ended].sort(), [20, 21, 22, 30, 40]);
  assert.ok(run.tasks.indexOf('disable') < run.tasks.indexOf('census') && run.tasks.includes('disable'), 'Task Scheduler doesn\'t start it again meanwhile');
});

test('without a kept version the last step waits a minute, as it did before', async context => {
  for (const [name, more, byApp] of [['nothing was kept', {}, false], ['the app finishes the setup itself', {}, true]] as const) {
    const at = byApp ? await copied(context, more) : place(context);
    if (!byApp) { handover(at, more); install(at.root, NEW); }
    const run = await helper(at, { program: still, byApp });
    assert.deepEqual([run.result?.code, run.watched, run.version, run.open], [23, 0, NEW, undefined], name);
    assert.ok(run.seconds >= 60 && run.seconds < 62, `${name}: ${run.seconds} s`);
    assert.deepEqual([fs.existsSync(join(at.root, previous.FOLDER)), run.started], [false, []], 'the app deletes it itself, because what it starts ends with it');
  }
});

test('a service that the person had stopped stays stopped', async context => {
  const at = place(context);
  handover(at, { running: false });
  await helper(at, { mode: 'drain' });
  assert.equal(previous.kept({ ...at, version: OLD }), undefined, 'nothing could show whether the new version works');
  install(at.root, NEW);
  const run = await helper(at);
  assert.deepEqual([run.result?.code, run.result?.message, run.tasks.includes('start')], [0, 'Cotal 1.1.0 is installed. The background service remains stopped.', false]);
});

test('setup keeps a version only where it can say what it was', async context => {
  for (const [name, more, change] of [
    ['an earlier setup had begun to replace it', { preparedHere: undefined }], ['another run of setup did', { preparedBy: 5 }], ['the same version is installed again', { oldVersion: NEW }],
    ['the service ran another version than the files', { oldVersion: '0.9.0' }],
    ['it doesn\'t know which version to leave out', {}, (at: At) => fs.rmSync(join(at.root, 'setup/previous-version.mjs'))],
  ] as [string, Record<string, unknown>, ((at: At) => void)?][]) {
    const at = place(context);
    handover(at, more);
    change?.(at);
    const run = await helper(at, { mode: 'drain' });
    assert.deepEqual([run.exitCode, run.version, fs.existsSync(join(at.root, previous.FOLDER))], [undefined, OLD, false], name);
  }
});

test('an update leaves out the version that didn\'t work, and a setup that somebody starts doesn\'t', async context => {
  const at = place(context), update = { COTAL_SETUP_UPDATE: '1' };
  previous.leaveOut(at.directory, NEW, OLD);
  const run = await helper(at, { mode: 'prepare', env: update });
  assert.deepEqual([run.result?.code, run.tasks, run.open], [21, [], undefined], 'nothing was looked at or changed');
  assert.equal(run.result!.message, 'Cotal 1.1.0 did not work on this computer before, so this update leaves it out. The next version installs as usual. To install this one all the same, run its setup file.');
  for (const [name, env, version] of [['by hand', { COTAL_SETUP_UPDATE: '0' }, NEW], ['another version', update, '1.0.9']] as const) {
    previous.leaveOut(at.directory, version, OLD);
    const run = await helper(at, { mode: 'prepare', env });
    assert.equal(run.tasks[0], 'inspect', name);
    assert.doesNotMatch(run.result?.message ?? '', /leaves it out/, name);
  }
  for (const damaged of ['', '{', '{"schema":2,"version":"1.1.0"}']) {
    fs.writeFileSync(join(at.directory, 'left-out.json'), damaged);
    assert.equal(previous.leftOut(at.directory), undefined, damaged);
  }
  previous.stopLeavingOut(at.directory);
  assert.deepEqual(fs.readdirSync(at.directory).includes('left-out.json'), false);
});

test('the last step says which version Windows lists, and the installer gives the last step the time to go back', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/prepare-installer.mjs', installers))]);
  const hooks = text('hooks.nsh'), template = text('installer.nsi'), helper = text('service-update.mjs'), task = text('service-task.ps1');
  const pre = hooks.slice(hooks.indexOf('!macro NSIS_HOOK_PREINSTALL'), hooks.indexOf('!macro NSIS_HOOK_POSTINSTALL')), post = hooks.slice(hooks.indexOf('!macro NSIS_HOOK_POSTINSTALL'), hooks.indexOf('Function un.'));
  assert.match(pre, /File \/oname=previous-version\.mjs "\$\{COTAL_HOOK_DIR\}\\previous-version\.mjs"/);
  assert.match(pre, /"COTAL_SETUP_UPDATE", t "\$CotalUpdateMode"/);
  const install = template.indexOf('Section Install');
  assert.ok(template.indexOf('"DisplayVersion" "${VERSION}"', install) > install && template.indexOf('"DisplayVersion" "${VERSION}"', install) < template.indexOf('!insertmacro NSIS_HOOK_POSTINSTALL', install), 'the last step writes it after setup did');
  assert.match(template, /!define UNINSTKEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\\$\{PRODUCTNAME\}"/);
  assert.match(post, /TIMEOUT=960000/);
  assert.ok(hooks.includes('$CotalCode != "26"'));
  const bound = Number(/TIMEOUT=(\d+) [^\n]*service-update\.mjs" finish/.exec(hooks)?.[1]), of = (name: string) => Number(new RegExp(`const ${name} = (\\d+)_000;`).exec(helper)?.[1]) * 1000;
  // Both checks of the files, the wait, the end of the service, the start of the version before, and ten short steps in between.
  assert.ok(2 * 120_000 + of('READY_MS') + of('STILL_MS') + 60_000 + 150_000 + 10 * 30_000 <= bound, `${bound} ms`);
  assert.match(task, /ValidateSet\([^)]*'watch'[^)]*\)/);
  const watch = task.slice(task.indexOf("if ($Action -eq 'watch')"), task.indexOf("Write-SetupStep 'task-action'"));
  assert.doesNotMatch(watch, /Enabled|\.Run\(|Terminate/, 'it only looks');
  const removed = hooks.slice(hooks.indexOf('!macro NSIS_HOOK_PREUNINSTALL'));
  for (const left of ['RMDir /r "$INSTDIR\\cotal-previous"', 'Delete "$LOCALAPPDATA\\CotalSetup\\previous.json"', 'Delete "$LOCALAPPDATA\\CotalSetup\\left-out.json"', 'DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce" "!CotalSetup"']) assert.ok(removed.includes(left), left);
});

// After a restart of the computer in the middle -------------------------------------------------------------------------------------

test('Windows starts the version before at the next sign-in only where that line is short enough', () => {
  const source = text('service-update.mjs'), from = source.indexOf('const WINDOWS ='), body = source.slice(from, source.indexOf('\n}\n', source.indexOf('function runAfterRestart(')) + 2);
  assert.ok(from > 0);
  const room = 260 - `"${join('', previous.FOLDER, 'cotal-desktop.exe')}" --finish-setup`.length - 1;
  for (const [length, added] of [[room, 1], [room + 1, 0]] as const) {
    const entries: string[][] = [];
    runInNewContext(`${body}\nrunAfterRestart(true);`, { system: 'S', root: 'C'.repeat(length), join, previous, execFileSync: (_: string, args: string[]) => entries.push([...args]) });
    assert.equal(entries.length, added, `${length} characters`);
    if (added) assert.equal(entries[0][7].length, 260);
  }
});

test('after a restart the version before finishes the update or takes it back', async context => {
  const ready = { copied: true, phase: 'ready' };
  const works = await copied(context, {});
  handover(works, ready);
  const went = await helper(works, { mode: 'resume', answers: () => 'ready' });
  assert.deepEqual([went.result?.code, went.result?.outcome, went.version, went.open], [0, 'updated', NEW, undefined]);
  assert.deepEqual([fs.existsSync(join(works.root, previous.FOLDER)), previous.leftOut(works.directory), went.started, went.registry], [false, undefined, [], [runOnceOn(works), runOnceOn(works), RUN_ONCE_OFF]], 'Windows took its entry away at the start, so the step writes it again until it is over');

  const fails = await copied(context);
  handover(fails, ready);
  const back = await helper(fails, { mode: 'resume', program: still, running: service(fails) });
  assert.deepEqual([back.result?.code, back.version, back.open, previous.leftOut(fails.directory)?.version, back.registry], [26, OLD, 'ready', NEW, [runOnceOn(fails), runOnceOn(fails), listedAs(OLD), RUN_ONCE_OFF]]);
  assert.match(back.result!.message, /did nothing for 2 minutes\.$/);

  // It had its one more try already, and the computer went off again.
  const again = await copied(context);
  handover(again, ready);
  const record = previous.kept({ ...again, version: OLD })!;
  fs.writeFileSync(join(again.directory, 'previous.json'), JSON.stringify({ ...record, resumed: true }));
  const at = await helper(again, { mode: 'resume', answers: () => 'ready' });
  assert.deepEqual([at.result?.code, at.version, at.tasks.includes('start'), previous.leftOut(again.directory)?.version], [26, OLD, false, NEW]);
  assert.match(at.result!.message, /What happened: The computer went off before Cotal 1\.1\.0 had shown that it works\.$/);
});

test('an update that was cut off while its files were copied is taken back, and the version is no failed one', async context => {
  const at = await copied(context);
  fs.rmSync(join(at.root, 'runtime/package.json'));
  put(join(at.root, 'cotal-desktop.exe'), `cotal-desktop.exe of ${OLD}`);
  const run = await helper(at, { mode: 'resume' });
  assert.deepEqual([run.result?.code, run.version, run.tasks.includes('start'), previous.leftOut(at.directory)], [26, OLD, false, undefined]);
  assert.match(run.result!.message, /^The update to Cotal 1\.1\.0 did not work, so Cotal 1\.0\.0 is installed again and .* What happened: Setup was cut off before it had checked the new files\.$/);
  assert.equal(fs.existsSync(join(at.root, 'runtime/dist/only-1.1.0.js')), false);
  // The kept version changed: it does nothing, and the installer has to run.
  const damaged = await copied(context);
  put(join(damaged.root, `${previous.FOLDER}/node.exe`), 'changed');
  const no = await helper(damaged, { mode: 'resume' });
  assert.deepEqual([no.result?.code, no.version, no.open, no.tasks.includes('start')], [21, NEW, 'copying', false]);
  assert.deepEqual([no.result!.message, no.registry], ['node.exe of Cotal 1.0.0 changed. Run the installer again.', [RUN_ONCE_OFF]]);
  assert.ok(previous.recorded({ ...damaged, version: OLD }));
});

test('an update that was cut off before the first file was replaced only starts the version before again', async context => {
  const at = place(context), before = contents(at.root);
  handover(at);
  // Everything is recorded, and the runtime still lies in its place.
  await assert.rejects(previous.keep({ ...at, version: OLD, records: {}, ready: () => {
    fs.cpSync(at.directory, join(at.home, 'setup'), { recursive: true });
    fs.cpSync(join(at.root, previous.FOLDER), join(at.home, 'aside'), { recursive: true });
    throw new Error('the computer goes off');
  } }));
  fs.cpSync(join(at.home, 'setup'), at.directory, { recursive: true });
  fs.cpSync(join(at.home, 'aside'), join(at.root, previous.FOLDER), { recursive: true });
  const run = await helper(at, { mode: 'resume', answers: () => 'ready' });
  assert.deepEqual([run.result?.code, run.result?.outcome, run.version, run.open, run.registry], [0, 'cancelled', OLD, undefined, [runOnceOn(at), runOnceOn(at), RUN_ONCE_OFF]], run.result?.message);
  assert.deepEqual(contents(at.root), before);
});

test('a swap that was cut off is finished without another check', async context => {
  const at = await copied(context);
  handover(at, { copied: true, phase: 'copying' });
  const record = previous.kept({ ...at, version: OLD })!;
  fs.writeFileSync(join(at.directory, 'previous.json'), JSON.stringify({ ...record, swapping: true }));
  // Its runtime had come back already.
  fs.mkdirSync(join(at.root, `${previous.FOLDER}/replaced`));
  fs.renameSync(join(at.root, 'runtime'), join(at.root, `${previous.FOLDER}/replaced/runtime`));
  fs.renameSync(join(at.root, `${previous.FOLDER}/runtime`), join(at.root, 'runtime'));
  const run = await helper(at, { mode: 'resume' });
  assert.deepEqual([run.result?.code, run.version, previous.leftOut(at.directory)?.version, fs.existsSync(join(at.root, previous.FOLDER))], [26, OLD, NEW, false], run.result?.message);
  for (const name of previous.PROGRAMS) assert.equal(fs.readFileSync(join(at.root, name), 'utf8'), `${name} of ${OLD}`);
});

test('a second setup after one that was cut off copies all files again, and can still go back', async context => {
  const again = async (swap: 'none' | 'begun' | 'runtime back') => {
    const at = await copied(context);
    handover(at, { copied: true, preparedHere: undefined, preparedBy: undefined });
    if (swap !== 'none') fs.writeFileSync(join(at.directory, 'previous.json'), JSON.stringify({ ...previous.kept({ ...at, version: OLD }), swapping: true }));
    if (swap === 'runtime back') {
      fs.rmSync(join(at.root, 'runtime'), { recursive: true });
      fs.renameSync(join(at.root, `${previous.FOLDER}/runtime`), join(at.root, 'runtime'));
    }
    const run = await helper(at, { mode: 'drain' });
    return { at, run, state: JSON.parse(fs.readFileSync(join(at.directory, 'service-update.json'), 'utf8')) as { copied: boolean }, record: previous.kept({ ...at, version: OLD }) };
  };
  for (const swap of ['none', 'begun'] as const) {
    const { at, run, state, record } = await again(swap);
    assert.deepEqual([run.result, state.copied, record?.version, record?.swapping, run.registry], [undefined, false, OLD, undefined, [runOnceOn(at)]], swap);
    install(at.root, NEW);
    const back = await helper(at, { program: still, running: service(at) });
    assert.deepEqual([back.result?.code, back.version], [26, OLD], swap);
  }
  // Its runtime is the one that the new files replace now, so nothing is kept any more.
  const { at, run, state, record } = await again('runtime back');
  assert.deepEqual([run.result, state.copied, record, fs.existsSync(join(at.directory, 'previous.json')), run.registry, run.dropped.length], [undefined, false, undefined, false, [RUN_ONCE_OFF], 1]);
});

test('a restart that finds no open update changes nothing', async context => {
  const at = place(context), before = contents(at.root), run = await helper(at, { mode: 'resume' });
  assert.deepEqual([run.tasks, run.started, run.result, run.registry, contents(at.root)], [[], [], undefined, [RUN_ONCE_OFF], before]);
});

test('what runs from the kept version is never ended as a leftover, and holds nothing up', async context => {
  const at = await copied(context);
  handover(at, { copied: true, phase: 'ready' });
  const own = [7, 6, 5].map(pid => ({ pid, parentPid: 6, name: 'cotal-desktop.exe', path: join(at.root, previous.FOLDER, pid === 7 ? 'node.exe' : 'cotal-desktop.exe'), birth: `b${pid}` }));
  const run = await helper(at, { mode: 'resume', program: still, running: [...service(at), ...own] });
  assert.equal(run.result?.code, 26, run.result?.message);
  assert.deepEqual([...run.ended].sort(), [20, 21, 22]);
});
