// How the Linux repository scripts name the signing subkey and check signatures, read from the scripts themselves. Their
// behaviour runs in desktop.yml's "Verify Linux package repository signatures" and "Verify the published Linux package
// repository" steps (check-linux-repository.sh, check-linux-repository-site.sh), which have gpg and rpm.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const script = name => readFileSync(new URL(`../desktop/scripts/${name}`, import.meta.url), 'utf8');
const lines = (text, pattern) => text.split('\n').filter(line => pattern.test(line));

test('every gpg signature and rpmsign names the signing subkey exactly, with the ! suffix', () => {
  for (const name of ['build-linux-repository.sh', 'refresh-linux-repository.sh']) {
    const signing = lines(script(name), /--local-user|_gpg_name/);
    assert.ok(signing.length > 0, `${name} signs`);
    for (const line of signing) assert.match(line, /(--local-user "\$\{fingerprint\}!"|_gpg_name \$\{fingerprint\}!)/, `${name}: ${line.trim()}`);
  }
});

test('the refresh verifies both new APT signatures with the pinned key before they enter the site', () => {
  const extend = script('refresh-linux-repository.sh').split('\nextend() {')[1].split('\n}\n')[0];
  const moved = extend.indexOf('mv -- "$out/$name" "$dists/$name"');
  assert.ok(moved > 0);
  const before = extend.slice(0, moved);
  assert.match(before, /gpgv --keyring "\$work\/pinned\.gpg" "\$out\/InRelease"/);
  assert.match(before, /gpgv --keyring "\$work\/pinned\.gpg" "\$out\/Release\.gpg" "\$out\/Release"/);
});

test('every rpmkeys signature check asks for the signature level', () => {
  for (const name of ['refresh-linux-repository.sh', 'check-linux-repository.sh']) {
    for (const line of lines(script(name), /rpmkeys .*--checksig "\$(work\/pool\.rpm|root\/(good|bad)\/rpm)/))
      assert.match(line, /--define '_pkgverify_level signature'/, `${name}: ${line.trim()}`);
  }
});

test('the subkey check counts every key record, not the first', () => {
  const check = script('check-linux-signing-subkey.sh');
  assert.doesNotMatch(check, /\$1 == "fpr" \{ print \$10; exit \}/, 'no read stops at the first fingerprint');
  assert.doesNotMatch(check, /\$1 == "sec" \{ exit /, 'no read stops at the first secret key');
});
