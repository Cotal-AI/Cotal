import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { SEEDED_SHARED_DIR, SEEDED_SHARED_FILES } from "@cotal-ai/workspace";

/** One file a published payload ships in the shared directory instead of its own: `rel` is its path
 *  inside the payload (`/`-separated), `source` the one shipped copy. */
export interface SharedPlacement {
  readonly rel: string;
  readonly source: string;
}

interface Placements {
  readonly v: 1 | 2;
  readonly files: Record<string, string>;
  readonly placements: Record<string, string[]>;
}

/** Where a version 2 manifest's one copy of each shared file is: the `dist` of the `@cotal-ai/connector-core`
 *  that the `cotal-ai` package owning the payload depends on, found in the `node_modules` folders that hold
 *  or enclose that package's real folder and nowhere else: not NODE_PATH, the working directory or a global folder. */
function connectorCoreDist(packageRoot: string, bad: (why: string) => Error): string {
  for (let dir = realpathSync(packageRoot); ; dir = dirname(dir)) {
    const modules = basename(dir) === "node_modules" ? dir : join(dir, "node_modules");
    const dist = join(modules, "@cotal-ai", "connector-core", "dist");
    if (SEEDED_SHARED_FILES.every((file) => existsSync(join(dist, file)))) return dist;
    if (dirname(dir) === dir) throw bad("needs the docs data of @cotal-ai/connector-core, which is not installed beside cotal-ai");
  }
}

/**
 * The shared files the payload of built-in `name` at `payloadDir` is missing, and where each belongs.
 * A published payload (`<cotal-ai>/seeded-connectors/<name>`) had its docs data removed by the prepack,
 * which listed every removed path in `seeded-connectors/_shared/placements.json`. A version 1 manifest
 * has its one copy of each file in `_shared`; a version 2 manifest reads it from the connector-core that
 * `cotal-ai` depends on. A source checkout's payload holds its own copies and has none. Throws when a
 * published layout's manifest is missing or malformed, names a path outside the payload or a file that
 * is not shared, or when the one copy is missing or is not the bytes the manifest records.
 */
export function sharedPlacements(name: string, payloadDir: string): SharedPlacement[] {
  const root = dirname(payloadDir);
  if (basename(root) !== "seeded-connectors") return [];
  const dir = join(root, SEEDED_SHARED_DIR);
  const path = join(dir, "placements.json");
  let manifest: Placements;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as Placements;
  } catch (e) {
    throw new Error(`the shared-file manifest ${path} is unreadable (${(e as Error).message}) - reinstall cotal-ai`);
  }
  const bad = (why: string) => new Error(`the shared-file manifest ${path} ${why} - reinstall cotal-ai`);
  if ((manifest?.v !== 1 && manifest?.v !== 2) || typeof manifest.files !== "object" || typeof manifest.placements !== "object") throw bad("is not a version 1 or 2 manifest");
  const rels = manifest.placements[name] ?? [];
  if (!Array.isArray(rels)) throw bad(`lists no paths for ${name}`);
  const sources = manifest.v === 1 || rels.length === 0 ? dir : connectorCoreDist(dirname(root), bad);
  const checked = new Set<string>();
  return rels.map((rel) => {
    const file = typeof rel === "string" ? posix.basename(rel) : "";
    if (typeof rel !== "string" || posix.isAbsolute(rel) || posix.normalize(rel) !== rel || rel.split("/").includes(".."))
      throw bad(`places ${JSON.stringify(rel)} outside the ${name} payload`);
    if (!SEEDED_SHARED_FILES.includes(file)) throw bad(`places ${rel}, which is not a shared file`);
    const source = join(sources, file);
    if (!checked.has(file)) {
      const digest = createHash("sha256").update(readFileSync(source)).digest("hex");
      if (digest !== manifest.files[file]) throw bad(`records ${file} as ${String(manifest.files[file])}, but the shipped copy is ${digest}`);
      checked.add(file);
    }
    return { rel, source };
  });
}
