import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, readdirSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';

export async function registryFromUpgradeFixtures(packages, A, B) {
  const builds = new Map(), packuments = new Map();
  for (const filename of readdirSync(packages).filter(name => /^cotal-ai(?:-[a-z0-9-]+)?-\d+\.\d+\.\d+\.tgz$/.test(name))) {
    const archive = join(packages, filename);
    const entry = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json'], {encoding: 'utf8'}));
    const path = `/__fixture/${filename}`;
    const integrity = `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
    assert([A, B].includes(entry.version));
    builds.set(path, archive);
    if (!packuments.has(entry.name)) packuments.set(entry.name, []);
    packuments.get(entry.name).push({ entry, path, integrity });
  }
  assert(packuments.get('cotal-ai')?.some(row => row.entry.version === A));
  assert(packuments.get('cotal-ai')?.some(row => row.entry.version === B));
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const archive = builds.get(pathname);
    if (archive) { createReadStream(archive).pipe(response); return; }
    const parts = decodeURIComponent(pathname).slice(1).split('/');
    const name = parts[0].startsWith('@') ? parts.splice(0, 2).join('/') : parts.shift();
    const local = packuments.get(name);
    if (!local) {
      if (name === 'cotal-ai' || name.startsWith('@cotal-ai/')) return response.writeHead(404).end('{}');
      try {
        assert.equal(request.method, 'GET');
        const upstream = new URL(pathname, 'https://registry.npmjs.org');
        assert.equal(upstream.origin, 'https://registry.npmjs.org');
        const result = await fetch(upstream, { signal: AbortSignal.timeout(30_000) });
        response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/octet-stream' });
        response.end(Buffer.from(await result.arrayBuffer()));
      } catch (error) {
        if (!response.headersSent) response.writeHead(502);
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    const versions = Object.fromEntries(local.map(({ entry, integrity, path }) => [entry.version, { ...entry, dist: { tarball: `${url}${path}`, integrity } }]));
    const selected = parts[0] === 'latest' ? versions[B] : versions[parts[0]];
    response.setHeader('content-type', 'application/json');
    if (parts.length && !selected) { response.writeHead(404).end('{}'); return; }
    response.end(JSON.stringify(parts.length ? selected : { name, 'dist-tags': { latest: B }, versions,
      time: Object.fromEntries(Object.keys(versions).map(version => [version, '2020-01-01T00:00:00Z'])) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => server.close(resolve)) };
}
