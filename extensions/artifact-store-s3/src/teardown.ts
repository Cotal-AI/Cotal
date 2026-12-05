/**
 * The operator's teardown of an old storage generation. It
 * fails closed: it removes a generation only after a successful read of the space's index shows that
 * generation is not the one in use, or shows the space's index is gone. It records each run in a local
 * file under the workspace root, never in the bucket, so the sweeper role stays LIST and DELETE only.
 *
 * What it proves, and no more: the generation's prefixes were seen empty twice, the second time after
 * every link issued under it had expired. A request the store already accepted may still land later;
 * run it again if one does.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_LINK_MAX_TTL_SECONDS } from "@cotal-ai/core";
import { parseS3Config, parseS3Credentials, S3_CONFIG_KIND, S3_CREDENTIALS_KIND, type S3MaterialReader } from "./config.js";
import { generationToken, isGeneration, objectsPrefix, spaceSegment, stagingPrefix } from "./keys.js";
import { S3DirectStore } from "./store.js";

/** What the index says about the generation in use, read by the caller with the daemon's own GC
 *  authority. `{ kind: "gone" }` only on a positive "stream not found"; any read failure is thrown by
 *  the reader and refuses the teardown. */
export type CurrentGeneration = { kind: "current"; generation: string } | { kind: "none" } | { kind: "gone" };

export interface TeardownOptions {
  material: S3MaterialReader;
  space: string;
  generation: string;
  /** Reads `=g.current` (or proves the space's index is gone). Throws on anything ambiguous. */
  readCurrent: () => Promise<CurrentGeneration>;
  /** The workspace root whose `.cotal/` holds the teardown record. */
  root: string;
  /** How long to wait between the two empty passes. Defaults to the link lifetime plus 5 minutes. */
  settleMs?: number;
  log?: (line: string) => void;
}

async function open(material: S3MaterialReader, space: string): Promise<S3DirectStore> {
  return new S3DirectStore(parseS3Config(await material(S3_CONFIG_KIND)), parseS3Credentials(await material(S3_CREDENTIALS_KIND)), space);
}

/** Every generation found under either namespace, including one that holds only staged uploads. */
export async function listArtifactGenerations(material: S3MaterialReader, space: string): Promise<string[]> {
  const store = await open(material, space);
  try {
    const seg = spaceSegment(space);
    const found = new Set<string>();
    for (const ns of ["staging", "objects"]) {
      for (const o of await store.list(`${ns}/${seg}/`)) {
        const g = o.key.slice(`${ns}/${seg}/`.length).split("/")[0]!;
        if (isGeneration(g)) found.add(g);
      }
    }
    return [...found].sort();
  } finally {
    store.clients.destroy();
  }
}

/** Remove one old generation's objects. Returns how many objects each pass removed. */
export async function removeArtifactGeneration(opts: TeardownOptions): Promise<{ passes: number[] }> {
  const generation = generationToken(opts.generation);
  const current = await opts.readCurrent();
  if (current.kind === "current" && current.generation === generation)
    throw new Error("artifact-store-s3: that generation is the one in use; nothing was removed");
  const store = await open(opts.material, opts.space);
  const recordDir = join(opts.root, ".cotal", "artifact-teardown", spaceSegment(opts.space));
  const recordPath = join(recordDir, `${generation}.json`);
  mkdirSync(recordDir, { recursive: true, mode: 0o700 });
  let record: { startedAt: string; passes: number[] };
  try { record = JSON.parse(readFileSync(recordPath, "utf8")) as typeof record; }
  catch { record = { startedAt: new Date().toISOString(), passes: [] }; }
  const save = () => writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  save();
  const settle = opts.settleMs ?? (ARTIFACT_LINK_MAX_TTL_SECONDS + 300) * 1000;
  const prefixes = [stagingPrefix(spaceSegment(opts.space), generation), objectsPrefix(spaceSegment(opts.space), generation)];
  const passes: number[] = [];
  let emptyInARow = 0;
  try {
    while (emptyInARow < 2) {
      let removed = 0;
      for (const prefix of prefixes) for (const o of await store.list(prefix)) { await store.remove(o.key, () => {}); removed++; }
      passes.push(removed);
      record.passes.push(removed);
      save();
      opts.log?.(`artifact-store-s3: pass ${passes.length} removed ${removed} objects of generation ${generation}`);
      emptyInARow = removed === 0 ? emptyInARow + 1 : 0;
      if (emptyInARow < 2) await new Promise((r) => setTimeout(r, removed === 0 ? settle : 0));
    }
  } finally {
    store.clients.destroy();
  }
  return { passes };
}
