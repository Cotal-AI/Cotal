import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { win32ProcessBinding } from "../../packages/workspace/src/win32-process.js";

if (process.platform !== "win32") process.exit(0);
const temp = process.env.RUNNER_TEMP!;
const drive = parse(temp).root;
const binding = win32ProcessBinding();
const ps = (script: string) => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
console.log(JSON.stringify({ runner: binding.userSid(), drive, ...binding.securityInfo(drive) }));
console.log(ps(`$acl = Get-Acl -LiteralPath '${drive}'; $acl | Select-Object Owner, Sddl, AccessToString | ConvertTo-Json`));

// The published cell exercises the same CLI and npm package paths as the upgrade matrix.
const { matrixCell } = await import(pathToFileURL(join(import.meta.dirname, "../../scripts/automatic-update-platform-baseline.mjs")).href);
const ownerRefusal = /connector retention path is not private: [A-Z]:\\ is owned by another account/i;
const busy = /Windows could not replace a file in the npm installation because it is in use/;
const output = join(temp, "windows-npm-update-refusal");
mkdirSync(output, { recursive: true });
const results = [];
for (const forceRefusal of [false, true]) {
  const nativeLoads = join(output, `native-loads-${forceRefusal}.jsonl`);
  const report = await matrixCell({
    source: "0.193.1", layout: "npm", state: "fresh", method: "self", "expected-target": "0.194.0",
    output: join(output, forceRefusal ? "acl-refusal" : "drive-root"),
    prepare({ env, config, root }: { env: NodeJS.ProcessEnv; config: string; root: string }) {
      const preload = join(root, "record-native-loads.mjs");
      writeFileSync(preload, `import { appendFileSync } from 'node:fs';
const path = ${JSON.stringify(nativeLoads)};
const load = process.dlopen;
process.dlopen = function (module, filename, ...args) {
  const result = load.call(this, module, filename, ...args);
  if (/peercred\.node$/i.test(filename)) appendFileSync(path, JSON.stringify({pid: process.pid, ppid: process.ppid, argv: process.argv, filename, stack: new Error().stack}) + '\\n');
  return result;
};
if (process.argv.includes('install') && process.argv.includes('cotal-ai@0.193.1')) {
  const {execFileSync} = await import('node:child_process');
  const live = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process node -ErrorAction SilentlyContinue | ForEach-Object { $p = $_; $p.Modules | Where-Object ModuleName -eq peercred.node | ForEach-Object { [pscustomobject]@{ PID=$p.Id; FileName=$_.FileName } } } | ConvertTo-Json -Compress'], {encoding:'utf8'});
  appendFileSync(path, JSON.stringify({ rollbackNpmPid: process.pid, mappedPeercred: live.trim() }) + '\\n');
}
`);
      env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
      if (forceRefusal) {
        const installs = join(config, "installs");
        mkdirSync(installs, { recursive: true });
        execFileSync("icacls", [installs, "/grant", "*S-1-5-32-545:(DC)"]);
      }
    },
  });
  const update = report.calls.find((row: { label: string }) => row.label === "upgrade under test");
  if (existsSync(nativeLoads)) console.log(readFileSync(nativeLoads, "utf8"));
  console.log(JSON.stringify({ forceRefusal, result: report.result, update, assertions: report.assertions, error: report.error }));
  results.push(update);
}
assert.ok(results[0], "drive-root case reached the update");
assert.ok(results[1], "explicit ACL case reached the update");
assert.ok(!ownerRefusal.test(results[0].stderr), results[0].stderr);
assert.ok(!busy.test(results[1].stderr), results[1].stderr);
