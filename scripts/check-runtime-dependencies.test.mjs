import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { auditPackage, packageName, runtimeDependencyExemption, runtimeImports } from './check-runtime-dependencies.mjs';

test('emitted runtime imports include import, re-export, dynamic import and require', () => {
  const js = ts.transpileModule(`import type { A } from 'type-only';
import { createRequire } from 'node:module';
import { B } from '@scope/runtime/subpath';
export { B as C } from 're-export';
void import('late/subpath');
const x = require('common');
const ownReq = createRequire(import.meta.url);
const y = createRequire(import.meta.url)('inline-created');
const z = ownReq('aliased-created');
ownReq.resolve('aliased-resolved');
createRequire(__filename).resolve('inline-resolved');
require.resolve('resolved');
import.meta.resolve('esm-resolved');
console.log(B, x, y, z);`, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  assert.deepEqual(runtimeImports(js).map(row => row.specifier), [
    'node:module', '@scope/runtime/subpath', 're-export', 'late/subpath', 'common',
    'inline-created', 'aliased-created', 'aliased-resolved', 'inline-resolved', 'resolved', 'esm-resolved',
  ]);
});

test('source-launch loader classification matches only its published Jcode file and specifier', () => {
  assert.match(runtimeDependencyExemption('@cotal-ai/connector-jcode', 'dist/index.js', 'tsx'), /source-launch branch/);
  for (const [name, file, specifier] of [
    ['@cotal-ai/connector-core', 'dist/index.js', 'tsx'],
    ['@cotal-ai/connector-jcode', 'dist/host.js', 'tsx'],
    ['@cotal-ai/connector-jcode', 'dist/index.js', 'tsx/cli'],
  ]) assert.equal(runtimeDependencyExemption(name, file, specifier), undefined);
});

test('only the two readers of the Claude connector may load its optional package', () => {
  const sdk = 'claude-agent-sdk-files', connector = '@cotal-ai/connector-claude-code';
  for (const file of ['dist/saved-session-reader.mjs', 'dist/structured-session-reader.mjs']) assert.match(runtimeDependencyExemption(connector, file, sdk), /optional package/);
  for (const [name, file, specifier] of [
    [connector, 'dist/index.js', sdk],
    [connector, 'dist/saved-session-reader.mjs', '@anthropic-ai/claude-agent-sdk'],
    ['@cotal-ai/connector-codex', 'dist/saved-session-reader.mjs', sdk],
  ]) assert.equal(runtimeDependencyExemption(name, file, specifier), undefined);
});

test('built-ins, file URLs, relative paths and self imports are not npm dependencies', () => {
  for (const specifier of ['node:fs', 'fs/promises', './local.js', '../local.js', '/absolute/file.js', 'file:///module.js', '#local']) assert.equal(packageName(specifier), undefined);
  assert.equal(packageName('@scope/name/entry'), '@scope/name');
  assert.equal(packageName('name/entry'), 'name');
});

test('auditor rejects dev-only, optional-only and unknown computed loads in built output', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-deps-'));
  try {
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@test/package', dependencies: { declared: '1' }, peerDependencies: { peer: '*' }, devDependencies: { missing: '1' }, optionalDependencies: { optional: '1' } }));
    writeFileSync(join(root, 'dist', 'entry.js'), `import 'declared'; export * from 'peer/entry'; import '@test/package'; import 'missing'; import 'optional'; import(supplied);`);
    assert.deepEqual(auditPackage(root).violations.map(row => row.dependency), ['missing', 'optional', '<computed load requires classification>']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Guard: on main the numbered-6 and unnumbered assertions fail, the first printing the expression
// (0,import_node_path6.join)(__dirname,"..",win32CreationAsset) where [] is expected; the 7, other-asset and other-module ones pass.
test('guard: a bundler alias number does not change a computed-load classification', () => {
  const audit = expression => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-deps-'));
    try {
      mkdirSync(join(root, 'dist'));
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@cotal-ai/connector-claude-code' }));
      writeFileSync(join(root, 'dist', 'hook.cjs'), `require(${expression});`);
      return auditPackage(root).violations.map(row => row.expression);
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const load = (alias, asset) => `(0,${alias}.join)(__dirname,"..",${asset})`;
  assert.deepEqual(audit(load('import_node_path6', 'win32CreationAsset')), []);
  assert.deepEqual(audit(load('import_node_path7', 'win32CreationAsset')), []);
  assert.deepEqual(audit(load('import_node_path', 'win32CreationAsset')), []);
  const otherAsset = load('import_node_path6', 'otherAsset');
  assert.deepEqual(audit(otherAsset), [otherAsset]);
  const otherModule = load('import_node_fs6', 'win32CreationAsset');
  assert.deepEqual(audit(otherModule), [otherModule]);
});

test('connector file loads are classified only in their own bundle', () => {
  for (const [name, file, expression, other] of [
    ['@cotal-ai/connector-codex', 'host.js', 'pathToFileURL(privateCopy).href', 'pathToFileURL(otherCopy).href'],
    ['@cotal-ai/connector-codex', 'host.js', 'devUrl', 'otherUrl'],
    ['@cotal-ai/connector-opencode', 'personal/index.js', 'pathToFileURL(join(dir,"current","plugin.js")).href', 'pathToFileURL(join(dir,"next","plugin.js")).href'],
    ['@cotal-ai/connector-opencode', 'plugin/shared-seat.mjs', 'new URL("./index.js",import.meta.url).href', 'new URL("../plugin/index.js",import.meta.url).href'],
    ['@cotal-ai/connector-opencode', 'shared/index.js', 'new URL("../plugin/index.js",import.meta.url).href', 'new URL("./index.js",import.meta.url).href'],
    ['@cotal-ai/pi', 'spawn-discovery.js', 'api.href', 'other.href'],
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'runtime-deps-'));
    try {
      mkdirSync(dirname(join(root, 'dist', file)), { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name }));
      writeFileSync(join(root, 'dist', file), `import(${expression}); import(${other});`);
      writeFileSync(join(root, 'dist', 'other.js'), `import(${expression});`);
      const rejected = () => auditPackage(root).violations.map(row => `${row.file}:${row.expression}`).sort();
      const expected = [`dist/${file}:${other}`, `dist/other.js:${expression}`];
      assert.deepEqual(rejected(), expected.sort());
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@test/other' }));
      assert.deepEqual(rejected(), [...expected, `dist/${file}:${expression}`].sort());
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('missing or unparsable built output refuses instead of an empty audit', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-deps-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@test/package' }));
    assert.throws(() => auditPackage(root), /dist is missing/);
    mkdirSync(join(root, 'dist'));
    assert.throws(() => auditPackage(root), /no emitted JavaScript/);
    writeFileSync(join(root, 'dist', 'entry.js'), 'import {');
    assert.throws(() => auditPackage(root), /did not parse/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
