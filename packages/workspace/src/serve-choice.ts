import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { dirname } from "node:path";
import { DAEMON_ENDPOINT_BOOTSTRAPS } from "./daemon-endpoint-bootstrap.js";
import { canonicalLocalProcessPath, type LocalProcessContext } from "./local-process.js";
import { CommandFailure } from "./output.js";
import { localRecordObject, readLocalRecordSource } from "./protected-records.js";

/** Where a root keeps the endpoints that were chosen for one space with `cotal up --serve`. `cotal down`
 *  can remove the mesh's entry. This record stays, so a choice of none also holds for the start after it. */
export const SERVE_CHOICE_RECORD = "delivery.{space}.serve.json";

/** The chosen endpoints, which can be none, or undefined when nobody chose. A record that does not hold
 *  a choice is refused naming its path and the step that clears it. */
export function readServeChoice(context: LocalProcessContext): string[] | undefined {
  const path = canonicalLocalProcessPath(SERVE_CHOICE_RECORD, context);
  const bytes = readLocalRecordSource(path, 4096, true);
  if (bytes === undefined) return undefined;
  const corrupt = (what: string) => new CommandFailure("refused", "SCHEMA_INVALID", `the record of served endpoints ${path} ${what}`, { target: { path }, remedy: "remove or repair that record, then run `cotal up` again" });
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw corrupt("is not valid JSON"); }
  let record: Record<string, unknown>;
  try { record = localRecordObject(value, ["version", "serve"]); }
  catch { throw corrupt("is not an object of version and serve"); }
  if (record.version !== 1) throw corrupt("has an unsupported version");
  const serve = record.serve;
  if (!Array.isArray(serve) || serve.some((name) => typeof name !== "string" || !Object.hasOwn(DAEMON_ENDPOINT_BOOTSTRAPS, name)))
    throw corrupt("names an endpoint that the delivery daemon does not serve");
  return serve as string[];
}

/** Record `serve` as the choice for this root's space. */
export function recordServeChoice(context: LocalProcessContext, serve: readonly string[]): void {
  const path = canonicalLocalProcessPath(SERVE_CHOICE_RECORD, context);
  mkSecretDir(dirname(path));
  writeSecretFileAtomic(path, JSON.stringify({ version: 1, serve }));
}
