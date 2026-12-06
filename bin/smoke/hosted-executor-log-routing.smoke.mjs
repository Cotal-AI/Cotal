import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../../implementations/manager/src/hosted-executor.ts', import.meta.url), 'utf8');
assert.match(source, /stdio:\s*\[\s*"ignore",\s*"pipe",\s*"pipe",\s*"ipc"\s*\]/,
  'executor output must reach the serving Manager log filter instead of inheriting native descriptors');
console.log('Executor standard output and error are routed through the Manager process');
