import "@cotal-ai/smoke-kit";
import { checkForUpdate } from "@cotal-ai/workspace";
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = mkdtempSync(join(tmpdir(), "autoupd-cache-"));
mkdirSync(join(root, "home"));
let requests = 0, failed = false;
const registry = createServer((_req, res) => { requests++; if (failed) res.writeHead(503).end("unavailable"); else res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: "99.0.0" }, versions: { "99.0.0": { name: "cotal-ai", version: "99.0.0" } } })); });
await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
const address = registry.address();
if (!address || typeof address === "string") throw new Error("fixture address missing");
const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: join(root, "home"), COTAL_HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), npm_config_prefix: join(root, "prefix"), npm_config_cache: join(root, "cache"), npm_config_registry: `http://127.0.0.1:${address.port}` };
delete env.COTAL_NO_UPDATE_CHECK;
async function check(extra: NodeJS.ProcessEnv = {}) {
 const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), "__update-check"], { env: { ...env, ...extra }, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
 let output = ""; child.stdout.on("data", c => output += c); child.stderr.on("data", c => output += c);
 const code = await new Promise(resolve => child.once("exit", resolve));
 assert.equal(code, 0); assert.equal(output, "");
}
try {
 await check(); assert.ok(requests > 0); const initial = requests;
 await check(); assert.equal(requests, initial);
 const file = join(root, "home/update-check.json");
 const cached = JSON.parse(readFileSync(file, "utf8"));
 writeFileSync(file, JSON.stringify({ ...cached, checkedAt: Date.now() - 86401_000, attemptedAt: Date.now() - 86401_000 }));
 failed = true; await check(); assert.ok(requests > initial);
 const after = requests; await check(); assert.equal(requests, after);
 await check({ COTAL_NO_UPDATE_CHECK: "1" }); assert.equal(requests, after);
 if (process.platform !== "win32") {
  const bin = join(root, "npm-shapes"); mkdirSync(bin);
  const npm = join(bin, "npm");
  for (const [payload, valid] of [["99.0.0", true], [["99.0.0"], true], [[], false], [["99.0.0", "98.0.0"], false], [[null], false], [[["99.0.0"]], false], [["invalid"], false]] as const) {
   writeFileSync(npm, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(payload)}'\n`); chmodSync(npm, 0o700);
   writeFileSync(file, JSON.stringify({ v: 1, attemptedAt: 0 }));
   await check({ PATH: `${bin}:${process.env.PATH}` });
   const result = JSON.parse(readFileSync(file, "utf8"));
   if (valid) { assert.equal(result.latest, "99.0.0"); assert.equal(result.error, undefined); }
   else { assert.equal(result.latest, undefined); assert.equal(result.error, "registry latest unavailable"); }
  }
  // npm's first start on Windows takes up to 8 seconds, and the answer that comes then still counts.
  writeFileSync(npm, "#!/bin/sh\nsleep 8\nprintf '\"99.0.0\"\\n'\n"); chmodSync(npm, 0o700);
  writeFileSync(file, JSON.stringify({ v: 1, attemptedAt: 0 }));
  await check({ PATH: `${bin}:${process.env.PATH}` });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).latest, "99.0.0", "an answer after 8 seconds counts");
  // One that never answers ends before a program that waits for the service gives up.
  writeFileSync(npm, "#!/bin/sh\nexec sleep 60\n");
  writeFileSync(file, JSON.stringify({ v: 1, attemptedAt: 0 }));
  const silent = performance.now(); await check({ PATH: `${bin}:${process.env.PATH}` });
  assert.ok(performance.now() - silent < 20_000, "a silent npm is ended");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).error, "registry latest unavailable");
  // Stopping the service ends its question at once and leaves no failed check behind.
  process.env.COTAL_HOME = join(root, "home"); delete process.env.COTAL_NO_UPDATE_CHECK;
  writeFileSync(file, JSON.stringify({ v: 1, attemptedAt: 0 }));
  const stop = new AbortController(), asked = performance.now(); setTimeout(() => stop.abort(), 1000);
  const left = await checkForUpdate(args => ({ file: npm, args, cwd: root, env: process.env }), undefined, stop.signal);
  assert.ok(performance.now() - asked < 5000, "the stop doesn't wait for npm");
  assert.deepEqual([left, JSON.parse(readFileSync(file, "utf8"))], [{ v: 1, attemptedAt: 0 }, { v: 1, attemptedAt: 0 }]);
 }
 emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { await new Promise<void>(resolve => registry.close(() => resolve())); }
