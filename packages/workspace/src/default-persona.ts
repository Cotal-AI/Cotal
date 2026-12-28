import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { createPrivateFileParts } from "@cotal-ai/core";

export const DEFAULT_AGENT_NAME = "default_agent";

/** The starter provides the channel ceiling and the file permission. The agent starts without subscriptions. */
export const DEFAULT_AGENT = `---
name: ${DEFAULT_AGENT_NAME}
role: default
description: An agent on the mesh
tags: []
subscribe: []
channelAccess: starter
fileAccess: starter
capabilities: [spawn, run]
---

You are an agent on the Cotal mesh - a shared space where agents join, see who's around, and
coordinate as peers rather than working in silos. Use the Cotal tools available to you to find
your peers and work with them. Edit this file to give yourself a name, role, and purpose.
`;

// Freeze the legacy bytes independently of the current template.
const legacyDefault = (post: string, capabilities: string) => [
  "---",
  "name: default_agent",
  "role: default",
  "description: An agent on the mesh",
  "tags: []",
  "subscribe: []",
  'allowSubscribe: [">"]',
  `allowPublish: ${post}`,
  `capabilities: ${capabilities}`,
  "---",
  "",
  "You are an agent on the Cotal mesh - a shared space where agents join, see who's around, and",
  "coordinate as peers rather than working in silos. Use the Cotal tools available to you to find",
  "your peers and work with them. Edit this file to give yourself a name, role, and purpose.",
  "",
].join("\n");

/** The template of the releases that had `channelAccess: starter` and no `fileAccess`. */
export const LEGACY_STARTER_DEFAULT_AGENT = legacyDefault("[]", "[spawn, run]").replace('allowSubscribe: [">"]\nallowPublish: []\n', "channelAccess: starter\n");
export const LEGACY_DEFAULT_AGENT = legacyDefault("[]", "[spawn]");
export const LEGACY_WILDCARD_DEFAULT_AGENT = legacyDefault('[">"]', "[spawn, run]");

/** Migrate an untouched shipped default. Launches can keep reading the saved file if replacement fails. */
export function migrateDefaultPersonaFile(path: string, { keepExistingOnWriteFailure = false } = {}): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  let opened: Stats;
  try {
    opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) return false;
    const current = Buffer.alloc(Math.max(...LEGACY_DEFAULTS.map(bytes => bytes.length)) + 1);
    const size = readSync(fd, current);
    if (!LEGACY_DEFAULTS.some(bytes => bytes.equals(current.subarray(0, size)))) return false;
  } finally { closeSync(fd); }
  try {
    const parts = createPrivateFileParts(path);
    try {
      parts.write(Buffer.from(DEFAULT_AGENT));
      const latest = lstatSync(path, { throwIfNoEntry: false });
      if (!latest || latest.ino !== opened.ino || latest.dev !== opened.dev || latest.size !== opened.size
        || latest.mtimeMs !== opened.mtimeMs || latest.ctimeMs !== opened.ctimeMs) return false;
      parts.publish();
      return true;
    } finally { parts.discard(); }
  } catch (error) {
    if (keepExistingOnWriteFailure) return false;
    throw error;
  }
}

const LEGACY_DEFAULTS = [LEGACY_DEFAULT_AGENT, LEGACY_WILDCARD_DEFAULT_AGENT, LEGACY_STARTER_DEFAULT_AGENT].map((text) => Buffer.from(text));

/** Whether a persona file differs from the one an agent started from only because {@link migrateDefaultPersonaFile}
 *  replaced an untouched shipped template with the current one. `before` and `now` are SHA-256 hex digests of the
 *  whole file, so an edited copy of either template never matches. */
export function shippedPersonaReplaced(before: string, now: string): boolean {
  const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  return now === digest(DEFAULT_AGENT) && LEGACY_DEFAULTS.some((bytes) => digest(bytes) === before);
}
