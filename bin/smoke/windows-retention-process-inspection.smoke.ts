import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { supervisorMayServe } from "../../implementations/cli/src/lib/manager-proc.js";

assert.equal(process.platform, "win32");
const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const script = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine | Select-Object ProcessId,Name,CommandLine)";
const fixture = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(?:SystemRoot|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|HOMEDRIVE|HOMEPATH|USERDOMAIN|USERNAME|LOGONSERVER|PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|COTAL_HOME|XDG_CONFIG_HOME|XDG_RUNTIME_DIR|XDG_STATE_HOME|XDG_CACHE_HOME|npm_config_cache|npm_config_userconfig|npm_config_globalconfig|npm_config_registry|npm_config_prefix|npm_config_audit|npm_config_fund|DO_NOT_TRACK|COTAL_NO_UPDATE_CHECK|NO_COLOR)$/i.test(name)));

for (const [label, env] of [["wrapper", process.env], ["live fixture allowlist", fixture]] as const) {
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env, encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  let rows: { ProcessId: number; Name: string; CommandLine: string | null }[] | undefined;
  try { const json = JSON.parse(result.stdout ?? ""); if (Array.isArray(json)) rows = json; } catch { /* Report only format, never the command lines. */ }
  console.log(JSON.stringify({ label, systemRoot: Boolean(env.SystemRoot), path: Boolean(env.PATH), code: result.status, error: result.error?.code,
    bom: result.stdout?.charCodeAt(0) === 0xfeff, rows: rows?.length, selfVisible: !!rows?.some(row => row.ProcessId === process.pid && row.CommandLine),
    unreadableNodeRows: rows?.filter(row => row.Name.toLowerCase() === "node.exe" && !row.CommandLine).length,
    accessDenied: /access (?:is )?denied|0x80041003/i.test(result.stderr ?? ""),
    errorIds: (result.stderr ?? "").split(/\r?\n/).flatMap(line => /FullyQualifiedErrorId\s*:\s*([\w,.-]+)/.exec(line)?.[1] ?? []) }));
}
try { console.log(`Production supervisor census returned ${supervisorMayServe("isolated-fixture-probe")}`); }
catch (error) { console.log(`Production supervisor census refused: ${(error as Error).message}`); }
