import { readFileSync } from "node:fs";

/** Read one Linux process snapshot. The remainder starts at field 3 (state). */
export function processStatFields(pid: number): string[] | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm can contain spaces and parentheses, so only its final terminator is structural.
    const after = stat.lastIndexOf(") ");
    if (after < 0 || stat.slice(0, stat.indexOf(" ")) !== String(pid)) return undefined;
    return stat.slice(after + 2).trim().split(/\s+/);
  } catch {
    // An absent or unreadable identity is not evidence of death.
    return undefined;
  }
}
