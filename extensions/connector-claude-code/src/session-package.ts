import { createRequire } from "node:module";

/** Whether the package that reads Claude's saved chats is there for `reader`, which loads it. It is optional: npm leaves it out where it
 *  can't reach a registry, and everything else of this connector works without it. */
export function hasSessionPackage(reader: string): boolean {
  try { createRequire(reader).resolve("claude-agent-sdk-files"); return true; } catch { return false; }
}
