import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

interface ProcessEntry {
  pid: number;
  parentPid: number;
  name: string;
  path: string | null;
  startedAt: number;
}

interface Snapshot { at: number; processes: ProcessEntry[] }

const scan = String.raw`
$ErrorActionPreference = 'Stop'
while ($true) {
  $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $processes = @(Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object {
    @{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath;
       startedAt = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
  })
  [Console]::WriteLine((@{ at = $at; processes = $processes } | ConvertTo-Json -Compress -Depth 4))
  Start-Sleep -Milliseconds 250
}`;

const identity = (entry: ProcessEntry) => `${entry.pid}:${entry.startedAt}`;
const consoleHost = (entry: ProcessEntry) => /^(?:OpenConsole|conhost)\.exe$/i.test(entry.name);
const bundledHost = (entry: ProcessEntry) => /[\\/]node_modules[\\/].*[\\/]conpty[\\/]OpenConsole\.exe$/i.test(entry.path ?? "");

export function assertNoBridgeSurvivors(label: string, survivors: ProcessEntry[], bridgePid: number, bridgeExited: boolean): void {
  // Windows can still list the exited process while its image path is already gone.
  const live = survivors.filter(entry => !(bridgeExited && entry.pid === bridgePid && entry.path === null));
  assert.deepEqual(live, [], `${label} left processes running after the bridge exited`);
}

/** Record process ancestry while the bridge is open; parent PIDs survive in Windows after exit. */
export async function watchCodexProcesses(powershell: string) {
  const observer = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(scan, "utf16le").toString("base64")],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: observer.stdout });
  const stream = lines[Symbol.asyncIterator]();
  const closed = once(observer, "close").catch(() => undefined);
  const next = async () => {
    const snapshot = await stream.next();
    assert.ok(!snapshot.done, "Windows process census stopped before returning a snapshot");
    return JSON.parse(snapshot.value) as Snapshot;
  };
  const close = async () => {
    observer.kill();
    lines.close();
    await closed;
  };
  try {
    const baseline = new Set((await next()).processes.map(identity));
    const inspect = async (label: string, pid: number, startedAt: number, exited: Promise<unknown[]>, expectedHost?: "required" | "absent", onHost?: () => void, bridgeExited = () => true) => {
      const observed = new Map<number, ProcessEntry[]>();
      let bridgeExitedAt: number | undefined;
      let exitObserved = false;
      void exited.then(() => { exitObserved = true; bridgeExitedAt = Date.now(); }, () => { bridgeExitedAt = Date.now(); });
      for (;;) {
        const snapshot = await next();
        const fresh = snapshot.processes.filter(entry => !baseline.has(identity(entry)) && entry.startedAt >= startedAt);
        for (const entry of fresh) {
          const history = observed.get(entry.pid) ?? [];
          if (history.at(-1)?.startedAt !== entry.startedAt) history.push(entry);
          observed.set(entry.pid, history);
        }
        const belongs = (entry: ProcessEntry): boolean => {
          // The bundled console may be started outside the PowerShell tree.
          if (bundledHost(entry)) return true;
          const seen = new Set<number>();
          for (let child = entry; !seen.has(child.pid);) {
            seen.add(child.pid);
            if (child.pid === pid || child.parentPid === pid) return true;
            const parent = observed.get(child.parentPid)?.findLast(candidate => candidate.startedAt <= child.startedAt);
            if (!parent) break;
            child = parent;
          }
          return false;
        };
        if (bridgeExitedAt === undefined && fresh.some(bundledHost)) onHost?.();
        if (bridgeExitedAt === undefined || snapshot.at < bridgeExitedAt) continue;
        const hosts = [...observed.values()].flat().filter(entry => consoleHost(entry) && belongs(entry));
        const survivors = fresh.filter(belongs);
        const helpers = fresh.filter(entry => /^(?:OpenConsole|rundll32)\.exe$/i.test(entry.name));
        console.log(`[Codex smoke] ${label}: console hosts observed: ${JSON.stringify(hosts)}`);
        console.log(`[Codex smoke] ${label}: live bridge descendants and console helpers: ${JSON.stringify(survivors)}`);
        console.log(`[Codex smoke] ${label}: new OpenConsole and rundll32 processes: ${JSON.stringify(helpers)}`);
        assertNoBridgeSurvivors(label, survivors, pid, exitObserved && bridgeExited());
        assert.deepEqual(helpers, [], `${label} left a new OpenConsole or rundll32 process`);
        if (expectedHost === "required") assert.ok(hosts.some(bundledHost), `${label} did not observe the bundled OpenConsole host while the installer ran`);
        if (expectedHost === "absent") assert.ok(!hosts.some(bundledHost), `${label} unexpectedly started the bundled OpenConsole host`);
        return;
      }
    };
    return { inspect, close };
  } catch (error) {
    await close();
    throw error;
  }
}
