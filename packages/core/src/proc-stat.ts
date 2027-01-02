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

/** Whether a process with these {@link processStatFields} still runs. Linux lists one as a zombie as soon as its main
 *  thread has ended, also while another of its threads goes on. With one thread left, or none, it only waits for its
 *  parent to collect it. */
export function statRuns(fields: readonly string[]): boolean {
  return !/^[ZX]$/.test(fields[0] ?? "") || Number(fields[17]) > 1;
}
