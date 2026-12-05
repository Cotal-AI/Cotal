import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const dependencyFields = ["dependencies", "optionalDependencies", "peerDependencies"] as const;
type Manifest = { name: string; version: string; private?: boolean } & Partial<Record<typeof dependencyFields[number], Record<string, string>>>;
type Pack = { manifest: Manifest; archive: string; integrity: string };

/** Pack the normal publish file sets without modifying checkout manifests or requiring all release architectures. */
export async function packInstalledServiceBuilds(repo: string, root: string, env: NodeJS.ProcessEnv, versions: string[]): Promise<Pack[]> {
  const command = async (file: string, args: string[], cwd = repo) => {
    const result = await exec(file, args, { cwd, env, timeout: 120_000 });
    return result.stdout.trim();
  };
  const rows = JSON.parse(await command("pnpm", ["--filter", "cotal-ai...", "list", "-r", "--depth", "-1", "--json"])) as { path: string }[];
  await command(process.execPath, ["bin/scripts/copy-seeded-connectors.mjs"]);
  const originals = join(root, "originals");
  mkdirSync(originals);
  async function packPackage({ path }: { path: string }): Promise<Pack[]> {
    const original = JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as Manifest;
    if (original.private) return [];
    const packs: Pack[] = [];
    const folder = original.name.replace("@", "").replace("/", "-");
    const originalArchive = await command("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", originals], path);
    for (const version of versions) {
      const staged = join(root, version, folder, "package");
      mkdirSync(staged, { recursive: true });
      await command("tar", ["-xzf", join(originals, originalArchive), "--strip-components=1", "-C", staged]);
      const manifest = JSON.parse(readFileSync(join(staged, "package.json"), "utf8")) as Manifest;
      manifest.version = version;
      for (const field of dependencyFields) {
        const deps = original[field];
        if (deps) manifest[field] = Object.fromEntries(Object.entries(deps).map(([name, range]) => {
          assert.ok(!range.startsWith("workspace:") || range === "workspace:*", `unexpected workspace range for ${name}`);
          return [name, range === "workspace:*" ? version : range];
        }));
      }
      writeFileSync(join(staged, "package.json"), JSON.stringify(manifest));
      if (manifest.name === "cotal-ai") {
        const seeded = join(staged, "seeded-connectors");
        for (const name of readdirSync(seeded)) {
          const file = join(seeded, name, "package.json");
          if (existsSync(file)) {
            writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }));
          }
        }
      }
      if (manifest.name === "@cotal-ai/lang") {
        await command(process.execPath, ["--input-type=module", "-e", 'import { buildRetainedWorker } from "./packages/lang/scripts/build-retained-worker.mjs"; await buildRetainedWorker(...process.argv.slice(1));',
          version, join(staged, "dist/engine/worker-entry.retained.js")]);
      }
      const archive = join(root, `${folder}-${version}.tgz`);
      await command("tar", ["-I", "gzip -1", "-cf", archive, "-C", dirname(staged), "package"]);
      packs.push({ manifest, archive, integrity: `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}` });
    }
    return packs;
  }
  const packs: Pack[] = [];
  for (let index = 0; index < rows.length; index += 3) {
    const batch = await Promise.allSettled(rows.slice(index, index + 3).map(packPackage));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      packs.push(...result.value);
    }
  }
  return packs;
}

/** All first-party requests stay on loopback; public dependencies are resolved by the installer. */
export async function installedServiceRegistry(packs: Pack[]) {
  let url: string;
  const server = createServer((request, response) => {
    if (request.method !== "GET") return void response.writeHead(405).end();
    const path = new URL(request.url!, "http://127.0.0.1").pathname;
    let name: string;
    try { name = decodeURIComponent(path.slice(1)); }
    catch { return void response.writeHead(400).end(); }
    const archive = /^archive\/(\d+)$/.exec(name);
    const pack = archive && packs[Number(archive[1])];
    if (pack) {
      const stream = createReadStream(pack.archive);
      response.on("close", () => stream.destroy());
      stream.on("error", () => response.destroy());
      stream.pipe(response);
      return;
    }
    const versions = packs.flatMap(({ manifest, integrity }, index) => manifest.name === name ? [[manifest.version, {
      ...manifest, dist: { integrity, tarball: `${url}/archive/${index}` },
    }]] as const : []);
    if (versions.length) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ name, versions: Object.fromEntries(versions), "dist-tags": { latest: versions.at(-1)![0] },
        time: Object.fromEntries(versions.map(([version]) => [version, "2020-01-01T00:00:00Z"])) }));
    } else if (name === "cotal-ai" || name.startsWith("@cotal-ai/") || name.startsWith("archive/")) {
      response.writeHead(404).end();
    } else {
      response.writeHead(307, { location: `https://registry.npmjs.org${path}` }).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  url = `http://127.0.0.1:${address.port}`;
  return { url, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
