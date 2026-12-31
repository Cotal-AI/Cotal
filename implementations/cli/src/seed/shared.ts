import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, posix } from "node:path";
import { SEEDED_SHARED_DIR, SEEDED_SHARED_FILES } from "@cotal-ai/workspace";

/** One file a published payload ships in the shared directory instead of its own: `rel` is its path
 *  inside the payload (`/`-separated), `source` the one shipped copy and `bytes` what was read from it and
 *  checked against the recorded digest. Stage `bytes`, not a second read of `source`. */
export interface SharedPlacement {
  readonly rel: string;
  readonly source: string;
  readonly bytes: Buffer;
}

interface Placements {
  readonly v: 1 | 2;
  readonly files: Record<string, string>;
  readonly placements: Record<string, string[]>;
}

/**
 * The shared files the payload of built-in `name` at `payloadDir` is missing, and where each belongs.
 * A published payload (`<cotal-ai>/seeded-connectors/<name>`) had its docs data removed by the prepack,
 * which listed every removed path in `seeded-connectors/_shared/placements.json`. A version 1 manifest
 * has its one copy of each file in `_shared`; a version 2 manifest reads it from the `@cotal-ai/connector-core`
 * export of the same name, resolved by Node from the `cotal-ai` package that owns the payload. Whatever file that
 * resolves to is used only if its bytes match the recorded digest, and those bytes are what staging writes. A source checkout's
 * payload holds its own copies and has none. Throws when a published layout's manifest is missing or
 * malformed, names a path outside the payload or a file that is not shared, or when the one copy is
 * missing or is not the bytes the manifest records.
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
  const owner = manifest.v === 2 && rels.length > 0 ? createRequire(join(realpathSync(dirname(root)), "package.json")) : undefined;
  const sourceOf = (file: string): string => {
    if (!owner) return join(dir, file);
    try {
      return owner.resolve(`@cotal-ai/connector-core/${file}`);
    } catch (e) {
      throw bad(`needs ${file} from @cotal-ai/connector-core, which cotal-ai cannot resolve (${(e as Error).message})`);
    }
  };
  const verified = new Map<string, Buffer>();
  return rels.map((rel) => {
    const file = typeof rel === "string" ? posix.basename(rel) : "";
    if (typeof rel !== "string" || posix.isAbsolute(rel) || posix.normalize(rel) !== rel || rel.split("/").includes(".."))
      throw bad(`places ${JSON.stringify(rel)} outside the ${name} payload`);
    if (!SEEDED_SHARED_FILES.includes(file)) throw bad(`places ${rel}, which is not a shared file`);
    const source = sourceOf(file);
    if (!verified.has(file)) {
      const bytes = readFileSync(source);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== manifest.files[file]) throw bad(`records ${file} as ${String(manifest.files[file])}, but the shipped copy is ${digest}`);
      verified.set(file, bytes);
    }
    return { rel, source, bytes: verified.get(file)! };
  });
}

/** Write each placement's verified bytes under `staging`, where the prepack took the file from. */
export function restoreShared(staging: string, name: string, shared: readonly SharedPlacement[]): void {
  for (const { rel, bytes } of shared) {
    const to = join(staging, ...rel.split("/"));
    if (existsSync(to)) throw new Error(`the shipped payload for "${name}" holds ${rel} and also ships it shared - reinstall cotal-ai`);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes, { mode: 0o644 });
  }
}
