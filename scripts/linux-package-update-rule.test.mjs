// The polkit rule the Linux package carries, run under a stand-in for polkit's rule engine: which unit a local user may
// start without a password, and which one needs an administrator.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../desktop/src-tauri/installers/linux-update/49-cotal-package-update.rules', import.meta.url), 'utf8');
const Result = { YES: 'yes', AUTH_ADMIN_KEEP: 'auth_admin_keep' };
const rules = [];
vm.runInNewContext(source, { polkit: { Result, addRule: rule => rules.push(rule) } });

function answer(unit, { local = true, active = true, verb = 'start', id = 'org.freedesktop.systemd1.manage-units' } = {}) {
  const action = { id, lookup: key => ({ unit, verb })[key] };
  for (const rule of rules) {
    const result = rule(action, { local, active });
    if (result !== undefined) return result;
  }
  return undefined;
}

const unit = mode => `cotal-package-update@${mode}.service`;
// What a local active user gets per unit. Making @enable need an administrator is this one row.
const expected = {
  check: Result.YES,
  install: Result.YES,
  enable: Result.YES,
  disable: Result.YES,
  'admin-install': Result.AUTH_ADMIN_KEEP,
};

test('the rule file adds one rule', () => assert.equal(rules.length, 1));

test('an install while automatic installs are off needs an administrator', () => {
  assert.equal(answer(unit('admin-install')), expected['admin-install']);
});

for (const mode of ['check', 'install', 'enable', 'disable']) {
  test(`a local active user starts ${mode} as the table says`, () => assert.equal(answer(unit(mode)), expected[mode]));
}

test('the rule answers nothing for any other unit, so polkit keeps its default', () => {
  for (const name of [unit('scheduled'), unit('other'), 'cotal-package-update.timer', 'ssh.service']) assert.equal(answer(name), undefined, name);
});

test('a session that is not local and active, another verb or another action gets no answer for any unit', () => {
  for (const mode of Object.keys(expected)) {
    for (const context of [{ local: false }, { active: false }, { verb: 'stop' }, { id: 'org.freedesktop.login1.reboot' }]) {
      assert.equal(answer(unit(mode), context), undefined, `${mode} ${JSON.stringify(context)}`);
    }
  }
});
