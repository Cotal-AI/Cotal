import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const manifest = path => JSON.parse(readFileSync(join(path, "package.json"), "utf8"));

export async function fixtureNpm(args, options) {
  const windows = process.platform === "win32";
  const npm = windows ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : "npm";
  return exec(windows ? process.execPath : npm, windows ? [npm, ...args] : args, {
    ...options, windowsHide: true, timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
  });
}

/** Use the fixture's real npm archives and publish only to this loopback server. */
export async function connectorCopyRegistry(fixture, scratch, env, publishedRecovery = false) {
  const packs = join(scratch, "packs");
  mkdirSync(packs);
  const releases = new Map(), tarballs = new Map();
  const upstreamMetadata = new Map();
  const publicMetadata = name => {
    let pending = upstreamMetadata.get(name);
    if (!pending) {
      pending = fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(10_000) })
        .then(response => response.ok ? response.json() : undefined);
      upstreamMetadata.set(name, pending);
    }
    return pending;
  };
  let firstPackageNames;
  const versions = readdirSync(fixture).filter(name => /^cotal-ai-\d+\.\d+\.\d+\.tgz$/.test(name))
    .map(name => name.slice("cotal-ai-".length, -4)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  assert.equal(versions.length, 2, "expected two versions from build-daemon-upgrade-fixture.mjs");
  const [before, after] = versions;
  const add = async (meta, archive) => {
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const key = String(tarballs.size);
    tarballs.set(key, archive);
    const entries = releases.get(meta.name) ?? {};
    entries[meta.version] = { meta, key, integrity: `sha512-${hash.digest("base64")}` };
    releases.set(meta.name, entries);
  };
  for (const version of versions) {
    const built = join(fixture, `hoisted-fix2-${version}`);
    const cli = manifest(built);
    assert.equal(cli.version, version);
    await add(cli, join(fixture, `cotal-ai-${version}.tgz`));
    const scoped = join(built, "node_modules/@cotal-ai"), seeded = join(built, "seeded-connectors");
    const packages = new Map();
    for (const path of [scoped, seeded]) for (const entry of readdirSync(path)) {
      const folder = join(path, entry);
      if (existsSync(join(folder, "package.json"))) packages.set(manifest(folder).name, folder);
    }
    const names = [...packages.keys()].sort();
    if (firstPackageNames) assert.deepEqual(names, firstPackageNames, "both fixture releases must contain the same first-party packages");
    else firstPackageNames = names;
    for (const [name, folder] of packages) {
      const meta = manifest(folder);
      assert.equal(meta.version, version, name);
      const { stdout } = await fixtureNpm(["pack", "--silent", "--ignore-scripts", "--pack-destination", packs, resolve(folder)], { cwd: packs, env });
      await add(meta, join(packs, stdout.trim()));
    }
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const name = decodeURIComponent(url.pathname.slice(1));
    if (publishedRecovery && /^(?:cotal-ai|@cotal-ai\/[a-z0-9-]+)\/-\/[a-z0-9.-]+\.tgz$/.test(name)) {
      response.writeHead(302, { location: `https://registry.npmjs.org${url.pathname}${url.search}` }).end();
      return;
    }
    const archive = tarballs.get(name.replace(/^archive\//, ""));
    if (name.startsWith("archive/") && archive) {
      response.writeHead(200, { "content-length": statSync(archive).size });
      const body = createReadStream(archive);
      response.on("close", () => body.destroy());
      body.on("error", error => response.destroy(error));
      return body.pipe(response);
    }
    const releasesForName = releases.get(name);
    if (!releasesForName) {
      if (name === "cotal-ai" || name.startsWith("@cotal-ai/") || name.startsWith("archive/")) return response.writeHead(404).end();
      return response.writeHead(302, { location: `https://registry.npmjs.org${url.pathname}${url.search}` }).end();
    }
    let published;
    if (publishedRecovery) {
      try { published = await publicMetadata(name); }
      catch { response.writeHead(502).end(); return; }
    }
    const versions = { ...published?.versions, ...Object.fromEntries(Object.entries(releasesForName).map(([v, { meta, integrity, key }]) => [v, {
      ...meta, dist: { integrity, tarball: `${registry}archive/${key}` },
    }])) };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ name, versions, "dist-tags": { latest: after }, time: { ...published?.time, ...Object.fromEntries(Object.keys(releasesForName).map(v => [v, "2020-01-01T00:00:00Z"])) } }));
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const registry = `http://127.0.0.1:${server.address().port}/`;
  return { before, after, registry, close: () => new Promise(ok => server.close(ok)) };
}
