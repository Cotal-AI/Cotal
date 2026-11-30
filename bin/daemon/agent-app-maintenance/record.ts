/** Cotal's record of an agent app it installed itself. Removal is offered only while the files on
 *  disk are exactly the ones recorded here, so Cotal never removes a copy someone else installed. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileIdentity } from "./artifact.js";

/** One installation Cotal made. `link` is the launcher's link text, `target` the file it names. */
export interface InstallRecord {
  readonly v: 1;
  readonly app: string;
  readonly method: string;
  readonly launcher: string;
  readonly link: string;
  readonly target: string;
  readonly version: string;
  readonly identity: Required<FileIdentity>;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function folder(stateDir: string): string { return join(stateDir, "agent-apps", "installed"); }
function file(stateDir: string, app: string): string {
  if (!NAME.test(app)) throw new Error("not an app name");
  return join(folder(stateDir), `${app}.json`);
}

const text = (value: unknown, max = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/u.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The record for `app`, or undefined when there is none or it is not exactly the shape written. */
export function readRecord(stateDir: string, app: string): InstallRecord | undefined {
  let data: unknown;
  try { data = JSON.parse(readFileSync(file(stateDir, app), "utf8")); } catch { return undefined; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const r = data as Record<string, unknown>;
  const id = r.identity as Record<string, unknown> | undefined;
  if (r.v !== 1 || r.app !== app || !text(r.method, 64) || !text(r.launcher) || !text(r.link) || !text(r.target) || !text(r.version, 64)) return undefined;
  if (!id || typeof id !== "object" || !count(id.dev) || !count(id.ino) || !count(id.size) || !count(id.mtimeMs) || typeof id.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(id.sha256)) return undefined;
  return {
    v: 1, app, method: r.method, launcher: r.launcher, link: r.link, target: r.target, version: r.version,
    identity: { dev: id.dev, ino: id.ino, size: id.size, mtimeMs: id.mtimeMs, sha256: id.sha256 },
  };
}

/** Write the record whole, readable by this account only. */
export function writeRecord(stateDir: string, record: InstallRecord): void {
  const path = file(stateDir, record.app);
  mkdirSync(folder(stateDir), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(temporary, path); } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/** Forget an installation once its files are gone, or when they differ from the record. */
export function deleteRecord(stateDir: string, app: string): void {
  rmSync(file(stateDir, app), { force: true });
}
