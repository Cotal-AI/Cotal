/**
 * The manager's `make-dir` command (SPEC §9): a launcher makes the empty folder a new project
 * starts in, under a parent directory on this host, and then spawns there.
 */
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { EpEnvelopeError, rejectionText } from "@cotal-ai/core";
import type { SeatLaunch } from "./seat-launch.js";

type ParentResolver = Pick<SeatLaunch, "resolveSpawnCwd">;

const refuse = (code: "bad-request" | "already-exists" | "failed-precondition", message: string): never => {
  throw new EpEnvelopeError(code, message, undefined, "not-executed");
};

/** Whether `name` names one folder: not empty, `.` or `..`, and with no path separator. */
export function isFolderName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

function folderName(value: unknown): string {
  const name = String(value);
  if (!isFolderName(name))
    refuse("bad-request", `${JSON.stringify(name)} is not one folder name: it must not be . or .. or contain a path separator`);
  return name;
}

/** Create the empty folder `name` under `parent`. An existing folder is refused, never reused. */
export async function makeProjectDirectory(args: Record<string, unknown>, launch: ParentResolver): Promise<{ path: string }> {
  const { cwd: parent } = launch.resolveSpawnCwd(args.parent);
  const target = join(parent, folderName(args.name));
  try {
    await mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") refuse("already-exists", `${JSON.stringify(target)} already exists`);
    refuse("failed-precondition", `folder cannot be created on this host: ${JSON.stringify(target)} (${rejectionText(error)})`);
  }
  return { path: await realpath(target) };
}
