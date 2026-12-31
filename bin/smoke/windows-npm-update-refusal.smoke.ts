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
const driveSecurity = binding.securityInfo(drive);
assert.equal(driveSecurity.owner, "S-1-5-20", `${drive} must be owned by Network Service for the root refusal`);
const ps = (script: string) => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
console.log(JSON.stringify({ runner: binding.userSid(), drive, ...driveSecurity }));
console.log(ps(`$acl = Get-Acl -LiteralPath '${drive}'; $acl | Select-Object Owner, Sddl, AccessToString | ConvertTo-Json`));
for (let folder = temp; folder !== drive; folder = dirname(folder)) {
  console.log(JSON.stringify({ folder, ...binding.securityInfo(folder) }));
}

// The published cell exercises the same CLI and npm package paths as the upgrade matrix.
const { matrixCell } = await import(pathToFileURL(join(repo, "scripts/automatic-update-platform-baseline.mjs")).href);
const { proofRegistry } = await import(pathToFileURL(join(import.meta.dirname, "fixtures/windows-update-proof-registry.mjs")).href);
const ownerRefusal = /connector retention path is not private: [A-Z]:\\ is owned by another account/i;
const aclRefusal = /connector retention path is not private: .*installs lets another account delete its contents/;
const busy = /Windows could not replace a file in the npm installation because it is in use/;
const output = join(temp, "windows-npm-update-refusal");
mkdirSync(output, { recursive: true });
const fixed = !process.env.GITHUB_REF_NAME?.endsWith("-red");
const registry = await proofRegistry(output, repo, fixed);
process.env.npm_config_registry = registry.url;
const privateHome = mkdtempSync(join(homedir(), "cotal-update-proof-"));
type Cell = "private-config" | "drive-root" | "acl-refusal";
async function runCell(cell: Cell) {
  const nativeLoads = join(output, `native-loads-${cell}.jsonl`);
  const report = await matrixCell({
    source: "0.193.1", layout: "npm", state: "fresh", method: "self", "expected-target": "0.194.0",
    // Keep npm replacement on the workspace volume and put the regular config under the user profile.
    ...(cell !== "drive-root" && { configHome: join(privateHome, cell) }),
    output: join(output, cell),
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
      if (cell === "acl-refusal") {
        const installs = join(config, "installs");
        mkdirSync(installs, { recursive: true });
        execFileSync("icacls", [installs, "/grant", "*S-1-5-32-545:(DC)"]);
      }
    },
  });
  const update = report.calls.find((row: { label: string }) => row.label === "upgrade under test");
  const nativeLog = existsSync(nativeLoads) ? readFileSync(nativeLoads, "utf8").trim() : "";
  if (nativeLog) console.log(nativeLog);
  console.log(JSON.stringify({ cell, result: report.result, update, assertions: report.assertions, error: report.error }));
  assert.ok(update, `${cell} reached the update`);
  return { update, report, nativeLog };
}

function assertRestored({ update, report, nativeLog }: Awaited<ReturnType<typeof runCell>>, reason: RegExp): void {
  assert.match(update.stderr, reason);
  assert.equal(update.exit, 1, update.stderr);
  assert.ok(!busy.test(update.stderr), update.stderr);
  assert.match(update.stderr, /cotal-ai@0\.193\.1 was restored and reconciled/);
  assert.equal(report.selectedCliVersion, "0.193.1", report.error);
  const rollbackLoads = nativeLog.split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(row => typeof row.rollbackNpmPid === "number");
  assert.ok(rollbackLoads.length > 0, "rollback npm checked for mapped seat DLLs");
  for (const row of rollbackLoads) assert.equal(row.mappedPeercred, "", "no seat DLL was mapped at rollback npm entry");
  for (const name of ["cotal status exits zero", "no paused recovery record"]) {
    assert.ok(report.assertions.some((row: { name: string; passed: boolean }) => row.name === name && row.passed), name);
  }
  assert.ok(!report.cleanupFailure && !report.error, report.cleanupFailure ?? report.error);
}

try {
  assert.notEqual(parse(privateHome).root, drive, "private config must use a different drive with an accepted owner");
  const driveRoot = await runCell("drive-root");
  const acl = await runCell("acl-refusal");
  if (!fixed) {
    assert.match(driveRoot.update.stderr, ownerRefusal);
    assert.match(acl.update.stderr, aclRefusal);
    assert.match(acl.update.stderr, busy);
    assert.fail("published Windows npm upgrade failed the drive-root and rollback checks");
  }
  assertRestored(driveRoot, ownerRefusal);
  assertRestored(acl, aclRefusal);
  const upgrade = await runCell("private-config");
  assert.equal(upgrade.update.exit, 0, upgrade.update.stderr);
  assert.equal(upgrade.report.result, "passed", upgrade.report.refusal);
} finally {
  await registry.close();
  rmSync(privateHome, { recursive: true, force: true, maxRetries: 3 });
}
