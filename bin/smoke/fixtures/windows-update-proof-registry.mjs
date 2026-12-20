import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { create, extract } from 'tar';

const upstream = 'https://registry.npmjs.org';
const hash = (bytes, algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding);

export async function proofRegistry(output, repo, fixed) {
  const metadata = new Map(), archives = new Map();
  if (fixed) {
    for (const [name, version, files] of [
      ['@cotal-ai/seat', '0.193.1', { 'dist/peercred.js': 'packages/seat/dist/peercred.js' }],
      ['cotal-ai', '0.193.1', { 'dist/daemon/update-generation.js': 'bin/dist/daemon/update-generation.js' }],
      ['@cotal-ai/workspace', '0.194.0', Object.fromEntries(
        ['windows-writer-gap', 'windows-writer-check', 'connector-retention', 'connector-holder-identity', 'connector-holder-file']
          .map(file => [`dist/${file}.js`, `packages/workspace/dist/${file}.js`]),
      )],
    ]) {
      const packument = await fetch(`${upstream}/${encodeURIComponent(name)}`).then(response => response.json());
      const dist = packument.versions[version].dist;
      assert.equal(new URL(dist.tarball).origin, upstream);
      const bytes = Buffer.from(await fetch(dist.tarball).then(response => response.arrayBuffer()));
      assert.equal(`sha512-${hash(bytes, 'sha512', 'base64')}`, dist.integrity);
      const staging = join(output, name.replace('/', '-'));
      mkdirSync(staging, { recursive: true });
      const archive = join(staging, 'package.tgz');
      writeFileSync(archive, bytes);
      await extract({ file: archive, cwd: staging, strict: true });
      for (const [destination, source] of Object.entries(files)) copyFileSync(join(repo, source), join(staging, 'package', destination));
      await create({ gzip: true, cwd: staging, file: archive }, ['package']);
      const id = String(archives.size), patched = readFileSync(archive);
      archives.set(id, patched);
      metadata.set(name, { packument, version, id });
      console.log(JSON.stringify({ patchedPackage: name, version, files, sha256: hash(patched, 'sha256', 'hex') }));
    }
  }
  const server = createServer(async (request, response) => {
    try {
      const raw = new URL(request.url, upstream).pathname;
      const name = decodeURIComponent(raw.slice(1));
      if (name.startsWith('__proof/')) {
        const bytes = archives.get(name.slice('__proof/'.length));
        if (bytes) response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
        else response.writeHead(404).end();
        return;
      }
      const custom = metadata.get(name);
      if (custom || name === 'cotal-ai') {
        const data = structuredClone(custom?.packument ?? await fetch(`${upstream}/${raw.slice(1)}`).then(result => result.json()));
        if (name === 'cotal-ai') data['dist-tags'].latest = '0.194.0';
        if (custom) {
          const bytes = archives.get(custom.id);
          data.versions[custom.version].dist = {
            tarball: `${url}/__proof/${custom.id}`, integrity: `sha512-${hash(bytes, 'sha512', 'base64')}`, shasum: hash(bytes, 'sha1', 'hex'),
          };
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      } else response.writeHead(307, { location: `${upstream}${raw}` }).end();
    } catch (error) { response.writeHead(502).end(String(error)); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => server.close(resolve)) };
}
