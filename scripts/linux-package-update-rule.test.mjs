// The polkit rule the Linux package carries, run under a stand-in for polkit's rule engine: which unit a local user may
// start without a password, and which one needs an administrator.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../desktop/src-tauri/installers/linux-update/49-cotal-package-update.rules', import.meta.url), 'utf8');
const Result = { YES: 'yes', AUTH_ADMIN: 'auth_admin', AUTH_ADMIN_KEEP: 'auth_admin_keep' };
const rules = [];
vm.runInNewContext(source, { polkit: { Result, addRule: rule => rules.push(rule) } });

function answer(unit, { local = true, active = true, session = '2', groups = ['staff'], verb = 'start', id = 'org.freedesktop.systemd1.manage-units' } = {}) {
  const action = { id, lookup: key => ({ unit, verb })[key] };
  for (const rule of rules) {
    const result = rule(action, { local, active, session, isInGroup: group => groups.includes(group) });
    if (result !== undefined) return result;
  }
  return undefined;
}

const unit = mode => `cotal-package-update@${mode}.service`;
// The units that need an administrator, shared with the window, which lets only these prompt.
const cases = JSON.parse(readFileSync(new URL('../desktop/src-tauri/installers/linux-update/test/result-cases.json', import.meta.url), 'utf8'));
const administrator = cases.administratorUnits;
const expected = Object.fromEntries(['check', 'install', 'enable', 'disable', 'admin-install']
  .map(mode => [mode, administrator.includes(mode) ? Result.AUTH_ADMIN : Result.YES]));

// The app starts these instead of the administrator units, because the system's question for the password names the unit.
const named = { 'admin-install': 'cotal-install-the-update.service', enable: 'cotal-turn-on-automatic-updates.service', disable: 'cotal-turn-off-automatic-updates.service' };

test('a unit with a name for people gets the same answer as the administrator unit it starts, for everybody and every verb', () => {
  assert.deepEqual(Object.keys(named).sort(), [...administrator].sort());
  assert.equal(answer(named.disable), Result.AUTH_ADMIN);
  for (const [mode, name] of Object.entries(named)) {
    for (const context of [{}, { verb: 'stop' }, { verb: 'restart' }, { id: 'org.freedesktop.systemd1.manage-unit-files' }, { local: false }, { active: false },
      { local: false, groups: ['sudo'] }, { active: false, groups: ['wheel'] }, { local: false, active: false, session: null, groups: ['sudo'] }]) {
      assert.equal(answer(name, context), answer(unit(mode), context), `${mode} ${JSON.stringify(context)}`);
    }
  }
  for (const name of ['cotal-install-the-update.timer', 'cotal-turn-off-automatic-updates@x.service', 'cotal-install-the-update.service.d']) assert.equal(answer(name), undefined, name);
});

test('a unit with a name for people starts its administrator unit, takes nothing from the caller and is in the package', () => {
  const prepare = readFileSync(new URL('../desktop/scripts/prepare-linux-repository.mjs', import.meta.url), 'utf8');
  for (const [mode, name] of Object.entries(named)) {
    const lines = readFileSync(new URL(`../desktop/src-tauri/installers/linux-update/${name}`, import.meta.url), 'utf8').split('\n').filter(line => line && !line.startsWith('#'));
    assert.deepEqual(lines.filter(line => !line.startsWith('Description=')), ['[Unit]', '[Service]', 'Type=oneshot', `ExecStart=/usr/bin/systemctl start ${unit(mode)}`]);
    assert.ok(prepare.includes(`'/usr/lib/systemd/system/${name}': \`\${source}/${name}\``), name);
  }
});

test('the rule file adds one rule', () => assert.equal(rules.length, 1));

test('the rule file answers no administrator or self authentication that is kept', () => {
  assert.doesNotMatch(source, /_KEEP\b/);
});

test('the administrator units are the install while automatic installs are off and both directions of the switch', () => {
  assert.deepEqual([...administrator].sort(), ['admin-install', 'disable', 'enable']);
});

test('an install while automatic installs are off needs an administrator', () => {
  assert.equal(answer(unit('admin-install')), expected['admin-install']);
});

for (const mode of ['check', 'install', 'enable', 'disable']) {
  test(`a local active user starts ${mode} as the table says`, () => assert.equal(answer(unit(mode)), expected[mode]));
}

test('the rule answers nothing for any other unit, so polkit keeps its default', () => {
  for (const name of [unit('scheduled'), unit('other'), 'cotal-package-update.timer', 'ssh.service']) assert.equal(answer(name), undefined, name);
});

test('another verb or another action gets no answer for any unit', () => {
  for (const mode of Object.keys(expected)) {
    for (const context of [{ verb: 'stop' }, { id: 'org.freedesktop.login1.reboot' }]) {
      assert.equal(answer(unit(mode), context), undefined, `${mode} ${JSON.stringify(context)}`);
    }
  }
});

const away = [{ local: false }, { active: false }, { local: false, active: false }];
test('an administrator over SSH or in a session behind another starts the check and the install, and polkit keeps its default for the rest', () => {
  for (const mode of Object.keys(expected)) for (const context of away) for (const group of ['sudo', 'wheel']) {
    assert.equal(answer(unit(mode), { ...context, groups: ['staff', group] }), administrator.includes(mode) ? undefined : Result.YES, `${mode} ${group} ${JSON.stringify(context)}`);
  }
});

test('an ordinary account over SSH or in a session behind another gets no answer for any unit', () => {
  for (const mode of Object.keys(expected)) for (const context of away) assert.equal(answer(unit(mode), context), undefined, `${mode} ${JSON.stringify(context)}`);
});

test("a service or a job, which has no session, gets no answer for any unit, also under an administrator's account", () => {
  for (const mode of Object.keys(expected)) for (const session of ['', null]) {
    assert.equal(answer(unit(mode), { local: false, active: false, session, groups: ['sudo', 'wheel'] }), undefined, `${mode} ${session}`);
  }
});

// Package removal stops every unit the worker can run as. The modes come from the worker's own mode check, so a mode added there
// and left out of either removal hook fails here.
const installers = new URL('../desktop/src-tauri/installers/', import.meta.url);
const worker = readFileSync(new URL('linux-update/package-update', installers), 'utf8');
const workerModes = worker.match(/^case \$mode in ([a-z|-]+)\) ;; \*\) exit 2 ;; esac$/m)?.[1].split('|') ?? [];

test('the worker names its modes in one case line', () => assert.ok(workerModes.length > 0));

test('package removal stops the unit of every mode the worker accepts', () => {
  const prerm = readFileSync(new URL('command-line/linux-prerm', installers), 'utf8');
  const postrm = readFileSync(new URL('command-line/linux-postrm', installers), 'utf8');
  const prermModes = prerm.match(/^ *for mode in ([a-z -]+); do$/m)?.[1].split(' ') ?? [];
  const postrmStop = postrm.match(/systemctl stop (cotal-package-update@[\s\S]*?) 2>\/dev\/null/)?.[1] ?? '';
  const postrmModes = [...postrmStop.matchAll(/cotal-package-update@([a-z-]+)\.service/g)].map(match => match[1]);
  assert.deepEqual(workerModes.filter(mode => !prermModes.includes(mode)), [], 'missing from the prerm stop loop');
  assert.deepEqual(workerModes.filter(mode => !postrmModes.includes(mode)), [], 'missing from the postrm stop list');
});

// The package's maintainer scripts run as root while a package manager holds its lock: each fixes its own PATH and locale, and
// none works inside the updater's state folder through a symlink. Setup refuses one; removal leaves it in place and still runs.
// The behaviour itself, with a real symlink, is shown by the rootless reproduction recorded with the change.
const hook = name => readFileSync(new URL(`command-line/linux-${name}`, installers), 'utf8');
const SYMLINK_GUARD = 'if [ -L "$state" ]; then';

test('each package hook fixes its PATH and locale before it runs anything', () => {
  for (const name of ['postinst', 'prerm', 'postrm']) {
    const body = hook(name).split('\n').filter(line => line !== '' && !line.startsWith('#'));
    assert.deepEqual(body.slice(0, 2), ['PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH', 'LC_ALL=C; export LC_ALL'], name);
  }
});

/** The text of the `if [ -L "$state" ]; then ... fi` block, and every use of the state folder before it. */
function guarded(name) {
  const text = hook(name);
  const at = text.indexOf(SYMLINK_GUARD);
  const block = at < 0 ? '' : text.slice(at, text.indexOf('\nfi\n', at));
  const usesBefore = [...text.slice(0, Math.max(at, 0)).matchAll(/"\$state(\/[^"]*)?"/g)].map(match => match[0]);
  return { at, block, usesBefore };
}

test('setup refuses a state folder that is a symlink, loudly, before it uses the folder', () => {
  const { at, block, usesBefore } = guarded('postinst');
  assert.ok(at > 0, 'the guard exists');
  assert.match(block, />&2/, 'it names the symlink on stderr');
  assert.match(block, /\bexit 1\b/, 'and fails');
  assert.deepEqual(usesBefore, [], 'nothing uses the state folder before the guard');
});

test('removal leaves a state folder symlink in place with one warning, and still stops the units', () => {
  for (const name of ['prerm', 'postrm']) {
    const { at, block, usesBefore } = guarded(name);
    assert.ok(at > 0, `${name}: the guard exists`);
    assert.match(block, />&2/, `${name}: a warning on stderr`);
    assert.doesNotMatch(block, /\bexit 1\b/, `${name}: removal is not refused`);
    assert.deepEqual(usesBefore, [], `${name}: nothing uses the state folder before the guard`);
    assert.match(hook(name), /systemctl stop/, `${name}: the units are still stopped`);
  }
});

