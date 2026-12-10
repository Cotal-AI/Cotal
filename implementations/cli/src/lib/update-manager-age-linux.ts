import { readFileSync } from "node:fs";
import { endianness } from "node:os";

/** When a Linux process began, from its start token (clock ticks since boot), the kernel's clock
 *  frequency and the boot time. Throws when any of them cannot be read. */
export function processStartTime(token: string): Date {
  const aux = readFileSync("/proc/self/auxv");
  const width = process.arch === "ia32" || process.arch === "arm" ? 4 : 8;
  const word = (offset: number): number => width === 8
    ? Number(endianness() === "LE" ? aux.readBigUInt64LE(offset) : aux.readBigUInt64BE(offset))
    : endianness() === "LE" ? aux.readUInt32LE(offset) : aux.readUInt32BE(offset);
  let ticksPerSecond: number | undefined;
  for (let offset = 0; offset + 2 * width <= aux.length; offset += 2 * width) {
    if (word(offset) === 17) { ticksPerSecond = word(offset + width); break; } // AT_CLKTCK
  }
  const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
  if (!boot || !ticksPerSecond || !Number.isSafeInteger(ticksPerSecond) || !/^\d+$/.test(token)) throw new Error("unreadable kernel clock");
  return new Date((Number(boot) + Number(token) / ticksPerSecond) * 1000);
}

/** How long ago a process started, as "N seconds", "N minutes", "N hours" or "N days"; undefined when
 *  the start cannot be computed or lies in the future. */
export function startedAgo(token: string, now = Date.now()): string | undefined {
  let started: Date;
  try { started = processStartTime(token); } catch { return undefined; }
  const seconds = Math.floor((now - started.getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  const [unit, size] = seconds >= 86_400 ? ["day", 86_400] as const : seconds >= 3_600 ? ["hour", 3_600] as const : seconds >= 60 ? ["minute", 60] as const : ["second", 1] as const;
  const count = Math.floor(seconds / size);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
