// Stamps one version on every published workspace package, so the Linux package update proof can build N+1 from the
// same source as N. Run it only on the disposable hosted runner that builds the proof's packages.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || process.platform !== 'linux') {
  throw new Error('Stamp the proof version only on a disposable hosted Linux runner.');
}
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Give the version as major.minor.patch.');
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Run the version stamp with pnpm exec node.');
const rows = JSON.parse(execFileSync(process.execPath, [pnpm, 'list', '-r', '--depth', '-1', '--json'], { encoding: 'utf8' }));
let stamped = 0;
for (const row of rows) {
  const path = join(row.path, 'package.json');
  const pkg = JSON.parse(readFileSync(path, 'utf8'));
  if (pkg.name === 'cotal-ai' || pkg.name?.startsWith('@cotal-ai/') && !pkg.private) {
    pkg.version = version;
    writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
    stamped += 1;
  }
}
if (stamped === 0) throw new Error('No published workspace package was found.');
console.log(`Stamped ${stamped} packages with ${version}.`);
