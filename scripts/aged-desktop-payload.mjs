import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));

export function requireSuccess(call) {
  assert.equal(call.exit, 0, call.stderr + call.stdout);
  return call;
}

export async function desktopPayload(ctx, version, path, sha) {
  const { call, options, root } = ctx;
  const archive = resolve(options[`desktop-${version}-deb`] ?? join(root, `Cotal_${version}_amd64.deb`));
  if (!options[`desktop-${version}-deb`]) requireSuccess(await call('download published desktop package', 'curl', ['-fsSL', '--retry', '2', `https://github.com/Cotal-AI/Cotal/releases/download/v${version}/Cotal_${version}_amd64.deb`, '-o', archive]));
  const handed = `desktop-${version}-digest`;
  if (sha === undefined && Object.hasOwn(options, handed)) sha = options[handed] ?? '';
  if (sha === undefined) {
    const metadata = requireSuccess(await call('read published desktop release digest', 'curl', ['-fsSL', `https://api.github.com/repos/Cotal-AI/Cotal/releases/tags/v${version}`]));
    sha = JSON.parse(metadata.stdout).assets.find(asset => asset.name === `Cotal_${version}_amd64.deb`)?.digest?.replace(/^sha256:/, '');
  }
  assert.match(sha ?? '', /^[a-f0-9]{64}$/, 'released desktop archive digest is required');
  assert.equal(digest(readFileSync(archive)), sha, `desktop package ${version} has a different release digest`);
  requireSuccess(await call('extract released desktop package', 'dpkg-deb', ['-x', archive, path]));
  assert.equal(json(join(path, 'usr/lib/Cotal/runtime/desktop-runtime.json')).version, version);
  return { version, sha256: sha };
}
