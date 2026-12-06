/** The update snapshot folder is owned by the account that runs the update, as the system reports it, however the update
 *  was started. Run on a Windows runner, whose shell is elevated: an elevated token's default owner is Administrators,
 *  so a folder made without taking the owner into account reads back as owned by Administrators. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "win32") skipSuite("requires a native Windows runner");
const HIGH_INTEGRITY = "S-1-16-12288";

const root = mkdtempSync(join(homedir(), "snapshot-created-owner-"));
const entry = join(realpathSync.native(root), "node_modules", "cotal-ai", "dist", "cotal.js");
let passed = 0;
let failed = 0;
try {
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "// installed fixture\n");
  writeFileSync(join(dirname(dirname(entry)), "package.json"), '{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  for (const name of ["seed", "extensions"]) mkdirSync(join(root, "config", "cotal", name), { recursive: true });
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
  const { win32ProcessBinding } = await import("../src/win32-process.js");
  const { snapshotUpdateClosure } = await import("../../../implementations/cli/src/lib/update-snapshot.js");
  const binding = win32ProcessBinding();
  const elevated = execFileSync("whoami.exe", ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).includes(HIGH_INTEGRITY);
  const snapshot = snapshotUpdateClosure();
  try {
    const owner = binding.securityInfo(snapshot.path).owner, self = binding.userSid();
    console.log(JSON.stringify({ folder: basename(snapshot.path), owner, self, elevated }));
    try {
      assert.equal(owner, self, "the snapshot folder is owned by the account that made it");
      console.log("PASS the update snapshot folder is owned by the updating account"); passed++;
    } catch (error) { console.error(`FAIL the update snapshot folder is owned by the updating account: ${(error as Error).message}`); failed++; }
  } finally { snapshot.discard(); }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
