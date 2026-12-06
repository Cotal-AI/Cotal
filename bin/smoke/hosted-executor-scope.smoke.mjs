import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const docs = readFileSync(new URL('../../docs/cli-processes.mdx', import.meta.url), 'utf8');
const scope = docs.split('\n').find(line => line.startsWith('On Linux,') && line.includes('newly started'));
assert.match(scope ?? '', /independent systemd user unit/, 'the Linux executor documentation must identify its native-unit requirement');
console.log('The Linux hosted executor documentation names its native-unit scope');
