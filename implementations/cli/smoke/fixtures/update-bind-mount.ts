import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { supervisorMayServe } from "../../src/lib/manager-proc.js";

const [source, alias, project, space, server, prefix, entry, otherEntry, addon] = process.argv.slice(2) as
  [string, string, string, string, string, string, string, string, string];
const child = spawn(process.execPath, [entry, "supervise", "--space", space, "--server", server], {
  cwd: project, stdio: ["ignore", "pipe", "pipe"],
});
const release = teardownOnSignal(child);
let output = "";
for (const pipe of [child.stdout, child.stderr]) pipe.on("data", chunk => { output += chunk; });
try {
  const deadline = Date.now() + 20_000;
  while (!(output.includes("manager up") && readFileSync(`/proc/${child.pid}/maps`, "utf8").includes(addon))) {
    assert.ok(child.exitCode === null && Date.now() < deadline, output);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const moved = `${prefix}.moved`;
  renameSync(prefix, moved);
  try {
    const aliasPrefix = join(alias, relative(source, moved));
    const identity = (path: string) => { const stat = statSync(path, { bigint: true }); return [stat.dev, stat.ino]; };
    assert.notEqual(realpathSync(aliasPrefix), realpathSync(moved));
    assert.deepEqual(identity(aliasPrefix), identity(moved));
    assert.ok(readFileSync(`/proc/${child.pid}/maps`, "utf8").includes(join(moved, relative(prefix, addon))));
    assert.equal(supervisorMayServe(space, join(aliasPrefix, relative(prefix, otherEntry))), true);
    console.log("bind alias retains Manager custody");
  } finally { renameSync(moved, prefix); }
} finally { await killAndAwaitExit(child); release(); }
