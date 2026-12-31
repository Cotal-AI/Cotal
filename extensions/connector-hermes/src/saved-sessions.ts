import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SavedSessionInfo, SavedSessionList, SavedSessionListOpts } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";

const exec = promisify(execFile);
const PROJECT = fileURLToPath(new URL("..", import.meta.url));
const READER = join(PROJECT, "plugin", "cotal", "resume.py");
const HEX = /^[a-f0-9]{64}$/;
const ID = /^\d{8}_\d{6}_[a-f0-9]{6}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const unsupported = (): SavedSessionList => ({ supported: false, reason: "Hermes needs an installed Linux 0.19.0 CLI profile and the managed launcher" });

/** The same operator profile that the explicit fork opens. */
export const hermesSourceHome = (): string => process.env.HERMES_HOME?.trim() || join(homedir(), ".hermes");

function project(value: unknown): SavedSessionList {
  const listing = value as { supported?: unknown; store?: unknown; sessions?: unknown } | null;
  if (listing?.supported !== true || typeof listing.store !== "string" || !HEX.test(listing.store) ||
      !Array.isArray(listing.sessions) || listing.sessions.length > 16)
    throw new Error("Hermes returned an invalid saved-session listing");
  const sessions: SavedSessionInfo[] = [];
  for (const row of listing.sessions as Record<string, unknown>[]) {
    if (!row || typeof row.id !== "string" || !ID.test(row.id) || typeof row.revision !== "string" ||
        !HEX.test(row.revision) || row.state !== "saved" || typeof row.title !== "string") continue;
    const title = /[\\/]|\d{8}_\d{6}_[a-f0-9]{6}/i.test(row.title) ? "Untitled session" : row.title.slice(0, 120);
    const updatedAt = typeof row.updatedAt === "string" && TIME.test(row.updatedAt) ? row.updatedAt : undefined;
    sessions.push({ id: row.id, revision: row.revision, state: "saved", title: title || "Untitled session", ...(updatedAt ? { updatedAt } : {}) });
  }
  return { supported: true, store: listing.store, sessions };
}

/** Read only the operator's installed source. Discovery never installs a harness or starts a model. */
export async function listHermesSavedSessions(opts: SavedSessionListOpts): Promise<SavedSessionList> {
  const uv = opts.resolvedBinaries?.uv;
  const home = hermesSourceHome();
  if (process.platform !== "linux" || process.env.COTAL_HERMES_ADOPT_HOME?.trim() || !uv || !isAbsolute(uv) ||
      !isAbsolute(opts.cwd) || !isAbsolute(home) || !existsSync(join(home, "state.db"))) return unsupported();
  const env = launchEnv({ envAllow: opts.envAllow, path: opts.resolvedPath });
  if (!existsSync(join(resolve(PROJECT, env.UV_PROJECT_ENVIRONMENT || ".venv"), "bin", "python"))) return unsupported();
  try {
    const { stdout } = await exec(uv, ["run", "--no-sync", "--project", PROJECT, "--quiet", "python", "-P", READER, "list-bound", home, opts.cwd], {
      cwd: opts.cwd, env: { ...env, UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never" }, timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true,
    });
    return project(JSON.parse(stdout.trim().split("\n").at(-1) ?? ""));
  } catch (error) {
    if ((error as { code?: unknown }).code === 3) return unsupported();
    throw new Error("Hermes did not provide a usable saved-session listing");
  }
}
