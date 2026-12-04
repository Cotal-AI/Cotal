import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { win32ProcessBinding } from "../../packages/workspace/src/win32-process.js";

if (process.platform !== "win32") process.exit(0);
const temp = process.env.RUNNER_TEMP!;
const drive = parse(temp).root;
const repo = resolve(import.meta.dirname, "../..");
const binding = win32ProcessBinding();
const ps = (script: string) => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
console.log(JSON.stringify({ runner: binding.userSid(), drive, ...binding.securityInfo(drive) }));
console.log(ps(`$acl = Get-Acl -LiteralPath '${drive}'; $acl | Select-Object Owner, Sddl, AccessToString | ConvertTo-Json`));
for (let folder = temp; folder !== drive; folder = dirname(folder)) {
  console.log(JSON.stringify({ folder, ...binding.securityInfo(folder) }));
}

// The published cell exercises the same CLI and npm package paths as the upgrade matrix.
const { matrixCell } = await import(pathToFileURL(join(repo, "scripts/automatic-update-platform-baseline.mjs")).href);
const { proofRegistry } = await import(pathToFileURL(join(import.meta.dirname, "fixtures/windows-update-proof-registry.mjs")).href);
const ownerRefusal = /connector retention path is not private: [A-Z]:\\ is owned by another account/i;
const busy = /Windows could not replace a file in the npm installation because it is in use/;
const output = join(temp, "windows-npm-update-refusal");
mkdirSync(output, { recursive: true });
const fixed = !process.env.GITHUB_REF_NAME?.endsWith("-red");
const registry = await proofRegistry(output, repo, fixed);
process.env.npm_config_registry = registry.url;
const results = [];
const rollbackHome = mkdtempSync(join(homedir(), "cotal-rollback-"));
assert.notEqual(parse(rollbackHome).root, drive, "rollback must use a separate drive with an accepted owner");
async function runCell(forceRefusal: boolean) {
  const nativeLoads = join(output, `native-loads-${forceRefusal}.jsonl`);
  const report = await matrixCell({
    source: "0.193.1", layout: "npm", state: "fresh", method: "self", "expected-target": "0.194.0",
    // Keep only the test configuration on C:. The workspace volume is faster for npm replacement.
    ...(forceRefusal && { configHome: rollbackHome }),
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
  return { update, report };
}
try {
  for (const forceRefusal of [false, true]) results.push(await runCell(forceRefusal));
} finally {
  await registry.close();
  rmSync(rollbackHome, { recursive: true, force: true, maxRetries: 3 });
}
const upgrade = results[0]!;
const rollback = results[1]!;
assert.ok(upgrade.update, "drive-root case reached the update");
assert.ok(rollback.update, "explicit ACL case reached the update");
if (!fixed) {
  assert.match(upgrade.update.stderr, ownerRefusal);
  assert.match(rollback.update.stderr, /connector retention path is not private: .*installs lets another account delete its contents/);
  assert.match(rollback.update.stderr, busy);
  assert.fail("published Windows npm upgrade failed the drive-root and rollback checks");
}
assert.ok(!ownerRefusal.test(upgrade.update.stderr), upgrade.update.stderr);
assert.equal(upgrade.report.result, "passed", upgrade.report.refusal);
assert.match(rollback.update.stderr, /connector retention path is not private: .*installs lets another account delete its contents/);
assert.ok(!busy.test(rollback.update.stderr), rollback.update.stderr);
assert.match(rollback.update.stderr, /cotal-ai@0\.193\.1 was restored and reconciled/);
assert.equal(rollback.report.selectedCliVersion, "0.193.1");
assert.ok(rollback.report.assertions.some((row: { name: string; passed: boolean }) => row.name === "no paused recovery record" && row.passed));
