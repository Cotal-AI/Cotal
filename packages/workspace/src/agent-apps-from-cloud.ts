/** Installing, updating and removing agent apps from Cotal Cloud, signing them in and out, and their API keys (SPEC 13.22): this computer's own switch, and
 *  what was done that way. */
import { join } from "node:path";
import { ensureDirNoSymlink, writeSecretFileAtomic } from "@cotal-ai/core";
import { cloudSwitch } from "./cloud-switch.js";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";

export const agentAppsFromCloud = cloudSwitch("agent-apps-from-cloud.json");

const ACTIONS = ["install", "update", "remove", "sign-in", "sign-out", "set-key"] as const;
/** `started` stays where nobody saw the end. `not-changed` says that it was refused before it did anything, and `incomplete` that a sign-in
 *  was left on this computer. */
const RESULTS = ["started", "done", "incomplete", "failed", "not-changed", "unconfirmed"] as const;
export interface CloudAppChange {
  readonly id: string;
  readonly at: string;
  readonly app: string;
  readonly action: typeof ACTIONS[number];
  readonly result: typeof RESULTS[number];
  readonly version?: string;
}

const KEPT = 100;
const changesFile = () => join(homeCotalDir(), "daemon", "agent-app-changes.json");

function isChange(value: unknown): value is CloudAppChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return ["id", "at", "app", "action", "result"].every((key) => typeof row[key] === "string") && Number.isFinite(Date.parse(row.at as string)) &&
    (ACTIONS as readonly unknown[]).includes(row.action) && (RESULTS as readonly unknown[]).includes(row.result) &&
    (row.version === undefined || typeof row.version === "string");
}

/** The changes, newest last. `undefined` where the list is there and cannot be read. */
export function cloudAppChanges(): readonly CloudAppChange[] | undefined {
  try {
    const bytes = readLocalRecordSource(changesFile(), 256 * 1024, true);
    if (bytes === undefined) return [];
    const saved = JSON.parse(bytes.toString("utf8"));
    return saved?.v === 1 && Array.isArray(saved.changes) && saved.changes.every(isChange) ? saved.changes : undefined;
  } catch { return undefined; }
}

/** Keep a change, or say how it ended. A list that cannot be read is begun again. */
export function recordCloudAppChange(change: CloudAppChange): void {
  ensureDirNoSymlink(homeCotalDir(), "daemon");
  const changes = [...(cloudAppChanges() ?? []).filter((row) => row.id !== change.id), change].slice(-KEPT);
  writeSecretFileAtomic(changesFile(), `${JSON.stringify({ v: 1, changes })}\n`);
}

export const cloudAppChangesPath = (): string => changesFile();
