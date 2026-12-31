import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function restampRetainedWorkerVersion(langRoot, version) {
  const worker = join(langRoot, 'dist/engine/worker-entry.retained.js');
  const bytes = readFileSync(worker);
  const newline = bytes.indexOf(0x0a);
  if (newline < 0 || newline === bytes.length - 1) throw new Error(`Missing header or body in ${worker}`);
  const header = bytes.subarray(0, newline).toString('utf8');
  // Match captureWorkerEntry in implementations/runtime/src/engine-host.ts, preserving the build's digest and payload.
  const fields = /^(\/\/ retained worker )"(?:[^"\\]|\\.)*" ([0-9a-f]{64})$/.exec(header);
  if (!fields) throw new Error(`Invalid retained worker header in ${worker}`);
  const updated = `${fields[1]}${JSON.stringify(version)} ${fields[2]}`;
  if (updated !== header) writeFileSync(worker, Buffer.concat([Buffer.from(updated), bytes.subarray(newline)]));
}
