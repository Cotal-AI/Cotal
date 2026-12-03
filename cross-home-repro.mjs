import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cross-home-holder-')));
try {
  const entry = join(root, 'node_modules', 'cotal-ai', 'dist', 'cotal.js');
  fs.mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
  fs.writeFileSync(entry, '');
  fs.writeFileSync(join(dirname(dirname(entry)), 'package.json'), '{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
  const url = pathToFileURL(join(process.cwd(), 'packages/workspace/src/connector-retention.ts')).href;
  for (const key of Object.keys(process.env)) if (key.startsWith('COTAL_')) delete process.env[key];
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.COTAL_HOME = join(root, 'manager-home');
  Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
  const workspace = await import(url);
  const original = workspace.retainConnectorConfig();
  const write = fs.writeFileSync;
  fs.writeFileSync = (path, ...args) => {
    if (typeof path === 'string' && relative(join(dirname(original), 'holders'), path).split(sep).length === 1 && dirname(path) === join(dirname(original), 'holders')) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_UPDATE_CLOSURE_')));
      env.COTAL_HOME = join(root, 'repair-home');
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        const entry = ${JSON.stringify(entry)};
        Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
        const w = await import(${JSON.stringify(url)});
        await w.withConnectorWrite(async () => {});
      `], { env, encoding: 'utf8', timeout: 15_000 });
      assert.equal(child.status, 0, child.stderr);
    }
    return write(path, ...args);
  };
  syncBuiltinESMExports();
  try { assert.equal(workspace.pinConnectorConfig(), original); }
  finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  assert.ok(fs.existsSync(original), 'a Manager pin must refer to a root still on disk');
} finally { fs.rmSync(root, { force: true, recursive: true }); }
