/**
 * Two processes that need the same new folder at the same moment.
 *
 * `ensureDirNoSymlink` looks at each folder of a path and creates the missing ones. Another process
 * can create one between the look and the create. The suite puts something at the name in that moment,
 * by wrapping node's own `mkdirSync` before the helper is loaded. The wrapper then calls the real
 * function, and the helper itself is not replaced.
 *
 * Run: pnpm smoke:new-folder-at-once
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "new-folder-")));
const real = fs.mkdirSync;
let first: ((path: string) => void) | undefined;
let met = 0;
fs.mkdirSync = ((path: string, options?: fs.MakeDirectoryOptions) => {
  if (first) { met++; first(path); }
  return real(path, options);
}) as typeof fs.mkdirSync;
syncBuiltinESMExports();
const { ensureDirNoSymlink } = await import("../src/fs-safe.js");

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
/** Asks for `<name>/a/b` under the root while `other` puts something at each missing name first. */
const ask = (name: string, other?: (path: string) => void): { path?: string; error?: string } => {
  first = other;
  met = 0;
  try { return { path: ensureDirNoSymlink(root, name, "a", "b") }; }
  catch (e) { return { error: (e as Error).message }; }
  finally { first = undefined; }
};

try {
  const alone = ask("alone");
  check("a missing path is created", alone.path === join(root, "alone", "a", "b") && fs.statSync(alone.path).isDirectory(), alone);

  const both = ask("both", (path) => real(path, { mode: 0o700 }));
  check("a folder another process created in that moment is used", met === 3 && both.path === join(root, "both", "a", "b") && fs.statSync(both.path).isDirectory(), { met, ...both });

  const target = join(root, "elsewhere");
  real(target);
  const link = ask("link", (path) => fs.symlinkSync(target, path, "dir"));
  check("a link that appeared in that moment is refused, and nothing is created behind it",
    met === 1 && link.error?.endsWith("it is a symlink") === true && fs.readdirSync(target).length === 0, { met, ...link });

  const file = ask("file", (path) => fs.writeFileSync(path, ""));
  check("a file that appeared in that moment is refused", met === 1 && file.error?.endsWith("not a directory") === true, { met, ...file });

  const denied = ask("denied", () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); });
  check("any other failure to create is thrown as it is", denied.error === "no space left", denied);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\nnew-folder-at-once.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exitCode = failed === 0 && passed === 5 ? 0 : 1;
