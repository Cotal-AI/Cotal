import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logicalExecutionEntry } from "@cotal-ai/workspace";
import { installationRoot } from "./install-identity.js";

/** The version an installation's `package.json` names. */
export function packageVersion(entry: string): string | undefined {
  try {
    const version = (JSON.parse(readFileSync(join(installationRoot(entry), "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : undefined;
  } catch { return undefined; }
}

/** Order two release versions; undefined when either is not one. A prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number | undefined {
  const parse = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(value);
  const left = parse(a), right = parse(b);
  if (!left || !right) return undefined;
  for (let i = 1; i <= 3; i++) if (Number(left[i]) !== Number(right[i])) return Number(left[i]) - Number(right[i]);
  if (!left[4] || !right[4]) return left[4] ? -1 : right[4] ? 1 : 0;
  const l = left[4].split("."), r = right[4].split(".");
  for (let i = 0; i < Math.max(l.length, r.length); i++) {
    if (l[i] === undefined || r[i] === undefined) return l[i] === undefined ? -1 : 1;
    if (l[i] === r[i]) continue;
    const ln = /^\d+$/.test(l[i]!), rn = /^\d+$/.test(r[i]!);
    if (ln && rn) return Number(l[i]) - Number(r[i]);
    return ln ? -1 : rn ? 1 : l[i]! < r[i]! ? -1 : 1;
  }
  return 0;
}

/** Whether `cotal daemon repair` moves the service from the installation of `entry` to this one: it never takes one from a newer copy, or from one whose version can't be read. */
export function repairMovesFrom(entry: string, own = logicalExecutionEntry()): boolean {
  const theirs = packageVersion(entry), ours = own === undefined ? undefined : packageVersion(own);
  return theirs !== undefined && ours !== undefined && (compareVersions(theirs, ours) ?? 1) <= 0;
}

/** Whether an installation is the one the desktop app brought. */
export function appInstallation(entry: string): boolean {
  return existsSync(join(installationRoot(entry), "desktop-runtime.json"));
}
