import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

/** Ask until the limit at most. A server that never answers then counts as one that refused. */
export function within<T>(limit: AbortSignal | undefined, ask: () => Promise<T>): Promise<T> {
  if (!limit) return ask();
  return new Promise((resolve, reject) => {
    const end = () => reject(limit.reason);
    if (limit.aborted) return end();
    limit.addEventListener("abort", end, { once: true });
    ask().then(resolve, reject).finally(() => limit.removeEventListener("abort", end));
  });
}

export const daemonManagerIntentFile = (space: string, home: string) => join(home, "daemon", spaceSegment(space), "manager-host.json");
export const withdrawalFile = (intent: string) => `${intent}.withdrawn`;

export type ManagerBinding = { owner: string; id: string; revision: number; session: string };
export type ManagerInvocation = { unit: string; invocation: string; launch: string; binding: ManagerBinding };
type Withdrawal = ManagerInvocation & { v: 2; space: string; local: boolean; completed: boolean };

export function managerLogin(idp: string, sub: string, token: string) {
  return {
    owner: createHash("sha256").update(`${new URL(idp).origin}\0${sub}`).digest("hex"),
    session: createHash("sha256").update(token).digest("hex"),
  };
}

function readPrivate(file: string): string {
  checkDir(dirname(file));
  const stat = lstatSync(file);
  if (!stat.isFile() || (process.platform !== "win32" && (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0)) || stat.size > 8192) throw new Error("Unsafe Manager withdrawal file");
  return readFileSync(file, "utf8");
}

function withdrawalKey(home: string, create: boolean): Buffer {
  const file = join(home, "daemon", "manager-withdrawal.key");
  if (create && !existsSync(file)) {
    checkDir(dirname(file));
    writeSecretFileCreateOnly(file, randomBytes(32).toString("hex"));
  }
  const key = readPrivate(file);
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid Manager withdrawal key");
  return Buffer.from(key, "hex");
}

export function readManagerWithdrawal(home: string, space: string): Withdrawal | undefined {
  const file = withdrawalFile(daemonManagerIntentFile(space, home));
  if (!existsSync(file)) return;
  try {
    const { body, mac } = JSON.parse(readPrivate(file));
    if (typeof body !== "string" || typeof mac !== "string" || !/^[a-f0-9]{64}$/.test(mac) ||
        !timingSafeEqual(Buffer.from(mac, "hex"), createHmac("sha256", withdrawalKey(home, false)).update(body).digest())) throw new Error();
    const row = JSON.parse(body) as Withdrawal;
    if (row.v !== 2 || row.space !== space || typeof row.local !== "boolean" || typeof row.completed !== "boolean" ||
        !/^(?:cotal-manager-[a-f0-9-]+(?:\.service)?|ai\.cotal\.manager\.[a-f0-9]{64})$/.test(row.unit) || !/^[a-f0-9]{32}$/.test(row.invocation) ||
        !/^[a-f0-9]{64}$/.test(row.launch) || !/^[a-f0-9]{64}$/.test(row.binding?.owner) ||
        !/^[a-f0-9]{64}$/.test(row.binding?.session) || typeof row.binding.id !== "string" ||
        !Number.isSafeInteger(row.binding.revision) || row.binding.revision < 0) throw new Error();
    return row;
  } catch {
    console.error(`daemon: ignored an invalid Manager withdrawal for ${space}`);
  }
}

export function matchesManagerInvocation(row: ManagerInvocation, target: ManagerInvocation): boolean {
  const a = row.binding, b = target.binding;
  return row.unit === target.unit && row.invocation === target.invocation && row.launch === target.launch &&
    a.owner === b.owner && a.id === b.id && a.revision === b.revision && a.session === b.session;
}

export function writeManagerWithdrawal(home: string, space: string, target: ManagerInvocation, local: boolean, completed = false): void {
  const body = JSON.stringify({ ...target, v: 2, space, local, completed });
  const mac = createHmac("sha256", withdrawalKey(home, true)).update(body).digest("hex");
  writeSecretFileAtomic(withdrawalFile(daemonManagerIntentFile(space, home)), JSON.stringify({ body, mac }));
}

/** Why this launch of the space's Manager stops for good: its removal is recorded and has not finished. */
export function withdrawalFor(home: string, space: string, target: ManagerInvocation): "space" | "local" | undefined {
  const row = readManagerWithdrawal(home, space);
  if (row && !row.completed && matchesManagerInvocation(row, target)) return row.local ? "local" : "space";
}

/** The space is on again, so no later stop of its Manager is a removal. `unfinishedOnly` keeps a finished local one, which holds off
 *  every start that nobody asked for. */
export function clearWithdrawal(home: string, space: string, unfinishedOnly = false): void {
  if (unfinishedOnly && readManagerWithdrawal(home, space)?.completed !== false) return;
  rmSync(withdrawalFile(daemonManagerIntentFile(space, home)), { force: true });
}
