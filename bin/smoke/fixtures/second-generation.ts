/** Reads for the second service generation cells: which native services this account has besides the
 *  default one, and the daemon home each was started with. Read from the system's own service records
 *  (systemd user units, launchd agents, scheduled tasks), never from a Cotal record, so a cell can tell
 *  what is running whatever the update wrote. Test-only. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processBirth } from "../../daemon/lifetime.js";
import type { Rig } from "./old-release-update.js";

export interface SecondService { unit: string; home: string }

const tag = (home: string) => createHash("sha256").update(home).digest("hex").slice(0, 16);

/** The unit, label or task name the service install derives for an explicit daemon home
 *  (bin/daemon/install.ts:78, install-darwin.ts:37, install-win32.ts:51). */
export function expectedUnit(home: string): RegExp {
  if (process.platform === "linux") return new RegExp(`^cotal-daemon-${tag(home)}\\.service$`);
  if (process.platform === "darwin") return new RegExp(`^ai\\.cotal\\.daemon\\.${tag(home)}$`);
  return new RegExp(`^cotal-daemon-${tag(home)}-S-`);
}

function tokens(line: string): string[] {
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map(match => match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : match[2]!);
}

function homeAfterFlag(parts: string[]): string | undefined {
  const at = parts.indexOf("--daemon-home");
  return at >= 0 ? parts[at + 1] : undefined;
}

/** Every service of this account started with `--daemon-home`, with that home. */
export function secondServices(): SecondService[] {
  const found: SecondService[] = [];
  if (process.platform === "linux") {
    const list = spawnSync("systemctl", ["--user", "list-unit-files", "cotal-daemon-*.service", "--no-legend", "--plain"], { encoding: "utf8" });
    for (const unit of list.stdout.split("\n").map(line => line.trim().split(/\s+/)[0]).filter((name): name is string => !!name && name !== "cotal-daemon.service")) {
      const text = spawnSync("systemctl", ["--user", "cat", unit], { encoding: "utf8" }).stdout;
      const exec = text.split("\n").find(line => line.startsWith("ExecStart="));
      const home = exec ? homeAfterFlag(tokens(exec.slice("ExecStart=".length))) : undefined;
      if (home) found.push({ unit, home });
    }
  } else if (process.platform === "darwin") {
    const agents = join(homedir(), "Library", "LaunchAgents");
    for (const file of existsSync(agents) ? readdirSync(agents) : []) {
      if (!/^ai\.cotal\.daemon\..+\.plist$/.test(file)) continue;
      const strings = [...readFileSync(join(agents, file), "utf8").matchAll(/<string>([^<]*)<\/string>/g)].map(match => match[1]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      const home = homeAfterFlag(strings);
      if (home) found.push({ unit: file.slice(0, -".plist".length), home });
    }
  } else {
    const script = "Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -like 'cotal-daemon-*' } | ForEach-Object { $_.TaskName + \"`t\" + (($_.Actions | ForEach-Object { $_.Arguments }) -join ' ') }";
    const list = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
    for (const line of list.stdout.split(/\r?\n/).filter(Boolean)) {
      const [unit, args = ""] = line.split("\t");
      const home = homeAfterFlag(tokens(args));
      if (unit && home) found.push({ unit, home });
    }
  }
  return found;
}

/** The default service's own process as the system's service manager holds it, where it says. */
export function defaultUnitPid(): number | undefined {
  if (process.platform !== "linux") return undefined;
  const shown = spawnSync("systemctl", ["--user", "show", "cotal-daemon.service", "-p", "MainPID", "--value"], { encoding: "utf8" }).stdout.trim();
  const pid = Number(shown);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export interface ServiceRow { pid?: number; start?: string; version?: string; alive: boolean; managers: Array<{ space: string; instanceId?: string; pid?: number; managerVersion?: string; state?: string }> }

function jsonLine(text: string): any {
  try { return JSON.parse(text.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null"); } catch { return null; }
}

/** `cotal daemon status`, of the default service or of the one at `home`. */
export async function serviceRow(rig: Rig, label: string, home?: string): Promise<{ row?: ServiceRow; text: string }> {
  const call = await rig.cotal(label, ["daemon", "status", ...(home ? ["--daemon-home", home] : []), "--json"]);
  const text = call.stdout + call.stderr;
  const result = call.exit === 0 ? jsonLine(call.stdout)?.result : undefined;
  if (!result) return { text };
  const pid = typeof result.pid === "number" ? result.pid : undefined;
  const start = pid ? processBirth(pid) : undefined;
  return { text, row: { pid, start, version: result.version, alive: start !== undefined, managers: Array.isArray(result.managers) ? result.managers : [] } };
}
