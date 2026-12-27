import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";

/** The packages whose third-party dependencies a self-update reconcile installs from the registry. */
const EXTENSION_DIRS = ["extensions/connector-claude-code", "extensions/connector-opencode", "extensions/connector-codex", "extensions/connector-hermes",
  "extensions/connector-jcode", "extensions/pi", "implementations/web", "extensions/tmux"];

// Native binaries per platform run to hundreds of MiB. The fixture drops them from what it serves, so no entry is ever loaded from one.
const platformPackage = /-(?:linux|darwin|win32)-(?:x64|arm64)(?:-musl)?$/;

interface Pinned { readonly version: string; readonly dir: string; manifest: Record<string, unknown> }

function locate(from: string, name: string): string | undefined {
  for (let dir = realpathSync(from); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) return realpathSync(dirname(candidate));
    if (dirname(dir) === dir) return undefined;
  }
}

/** Third-party packages the connector closure needs, taken from this checkout's own installed copies. Throws naming any that are not installed. */
function pinClosure(repo: string): Map<string, Pinned> {
  const pinned = new Map<string, Pinned>(), missing: string[] = [];
  const visit = (dir: string): void => {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | string | undefined>;
    for (const field of ["dependencies", "optionalDependencies"] as const) {
      for (const name of Object.keys((manifest[field] as Record<string, string> | undefined) ?? {})) {
        if (name.startsWith("@cotal-ai/") || platformPackage.test(name)) continue;
        const found = locate(dir, name);
        if (!found) { if (field === "dependencies") missing.push(`${name} (needed by ${String(manifest.name)})`); continue; }
        // An aliased dependency (`npm:<package>@<version>`) is requested under the package's own name.
        const { name: served, version } = JSON.parse(readFileSync(join(found, "package.json"), "utf8")) as { name: string; version: string };
        if (pinned.has(`${served}@${version}`)) continue;
        pinned.set(`${served}@${version}`, { version, dir: found, manifest: {} });
        visit(found);
      }
    }
  };
  for (const dir of EXTENSION_DIRS) visit(join(repo, dir));
  if (missing.length) throw new Error(`the update fixture cannot pin its third-party closure; run pnpm install. Not installed here: ${missing.join(", ")}`);
  return pinned;
}

/**
 * Answers the registry requests of a reconcile for third-party packages from copies already installed in this checkout, with no
 * network. Its caller owns the 404 branch, so it can name any request that nothing answered.
 */
export function thirdPartyRoutes(repo: string, scratch: string, origin: () => string) {
  const pinned = pinClosure(repo);
  const byName = new Map<string, Pinned[]>();
  for (const [key, entry] of pinned) {
    const name = key.slice(0, key.lastIndexOf("@"));
    byName.set(name, [...(byName.get(name) ?? []), entry]);
  }
  const archives = new Map<string, Buffer>();
  const archiveOf = (name: string, entry: Pinned): Buffer => {
    const key = `${name}@${entry.version}`;
    let bytes = archives.get(key);
    if (!bytes) {
      const stage = join(scratch, `closure-${archives.size}`);
      mkdirSync(stage, { recursive: true });
      symlinkSync(entry.dir, join(stage, "package"));
      const file = join(stage, "archive.tgz");
      const packed = spawnSync("tar", ["-czhf", file, "-C", stage, "package"]);
      if (packed.status !== 0) throw new Error(`could not pack ${key}: ${String(packed.stderr)}`);
      archives.set(key, bytes = readFileSync(file));
    }
    return bytes;
  };
  const versionManifest = (name: string, entry: Pinned): Record<string, unknown> => {
    const manifest = JSON.parse(readFileSync(join(entry.dir, "package.json"), "utf8")) as Record<string, unknown>;
    const optional = Object.fromEntries(Object.entries((manifest.optionalDependencies as Record<string, string> | undefined) ?? {}).filter(([dependency]) => !platformPackage.test(dependency)));
    const { optionalDependencies: _dropped, ...rest } = manifest;
    const bytes = archiveOf(name, entry);
    return { ...rest, ...(Object.keys(optional).length ? { optionalDependencies: optional } : {}),
      dist: { tarball: `${origin()}/-third-party/${encodeURIComponent(name)}/${entry.version}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } };
  };
  return {
    /** True when the request was answered. */
    handle(request: IncomingMessage, response: ServerResponse): boolean {
      const path = decodeURIComponent(request.url?.split("?")[0] ?? "");
      const tarball = /^\/-third-party\/(.+)\/([^/]+)\.tgz$/.exec(path);
      if (tarball) {
        const entry = (byName.get(decodeURIComponent(tarball[1]!)) ?? []).find(candidate => candidate.version === tarball[2]);
        if (!entry) return false;
        response.end(archiveOf(decodeURIComponent(tarball[1]!), entry));
        return true;
      }
      const name = path.slice(1);
      const entries = byName.get(name);
      if (!entries) return false;
      response.setHeader("content-type", request.headers.accept?.includes("install-v1") ? "application/vnd.npm.install-v1+json" : "application/json");
      response.setHeader("vary", "Accept");
      const newest = entries.at(-1)!;
      response.end(JSON.stringify({ name, "dist-tags": { latest: newest.version }, versions: Object.fromEntries(entries.map(entry => [entry.version, versionManifest(name, entry)])) }));
      return true;
    },
  };
}
