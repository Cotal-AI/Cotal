/** The pre-install hook of the npm package (bin/scripts/desktop-command.cjs): a computer that has the Cotal app is told once that the app brings the
 *  cotal command, a package that npm replaces is no first install, and what can't be told refuses nothing. Runs on every system with real folders. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const script = fileURLToPath(new URL("../scripts/desktop-command.cjs", import.meta.url));
const { refusal } = createRequire(import.meta.url)(script) as { refusal: (input?: Record<string, unknown>) => string | undefined };
const root = mkdtempSync(join(tmpdir(), "dch-"));
let cells = 0;
const failed: string[] = [];
function cell(name: string, run: () => void): void {
  cells++;
  try { run(); console.log(`PASS ${name}`); } catch (error) { failed.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}

const WORDS = "The cotal command already comes from the Cotal app. Nothing else is needed.";
const canCheckPermissions = process.platform !== "win32" && process.getuid?.() !== 0;
const fixture = (name: string, { runtime = true, command = true } = {}) => {
  const app = join(root, name, "Cotal");
  mkdirSync(join(app, "runtime"), { recursive: true }); mkdirSync(join(app, "bin"), { recursive: true });
  if (runtime) writeFileSync(join(app, "runtime", "desktop-runtime.json"), "{}");
  if (command) writeFileSync(join(app, "bin", "cotal"), "#!/bin/sh\n", { mode: 0o755 });
  return app;
};
/** Where npm unpacks the package: <prefix>/lib/node_modules/cotal-ai. `beside` are the entries npm leaves in that folder. */
const modules = (name: string, beside: readonly string[] = []) => {
  const holder = join(root, name, "prefix", "lib", "node_modules");
  mkdirSync(join(holder, "cotal-ai"), { recursive: true });
  for (const entry of beside) mkdirSync(join(holder, entry));
  return join(holder, "cotal-ai");
};
const linux = (appRoot: string, packageRoot: string, more: Record<string, unknown> = {}) => refusal({ platform: "linux", global: true, appRoot, packageRoot, ...more });

cell("the app is there, and this is a first global install: it is told", () => {
  assert.equal(linux(fixture("there"), modules("there")), WORDS);
});

cell("the app is not there: nothing is said", () => {
  assert.equal(linux(join(root, "no-app", "Cotal"), modules("no-app")), undefined);
  assert.equal(linux(fixture("half-a", { command: false }), modules("half-a")), undefined, "a runtime marker without the command is not the app");
  assert.equal(linux(fixture("half-b", { runtime: false }), modules("half-b")), undefined, "a command without the runtime marker is not the app");
});

if (canCheckPermissions) cell("the app's folder can't be read: nothing is said, because can't be read is not installed", () => {
  const app = fixture("locked");
  chmodSync(join(app, ".."), 0o000);
  try { assert.equal(linux(app, modules("locked-modules")), undefined); } finally { chmodSync(join(app, ".."), 0o700); }
});
else console.log("NOT RUN unreadable app folder: requires an ordinary user on a system with POSIX permissions");

cell("an older npm copy that npm put aside means a replacement, which is let through", () => {
  const app = fixture("replacing");
  assert.equal(linux(app, modules("replacing", [".cotal-ai-RFM14Axh"])), undefined, "the old copy stands beside the new folder");
  assert.equal(linux(app, modules("first", [".another-AAAAAAAA"])), WORDS, "a hidden folder of another package is not the old copy of this one");
  assert.equal(linux(app, modules("short", [".cotal-ai-AAAAAAA"])), WORDS, "npm's suffix is eight characters");
  assert.equal(linux(app, modules("punctuation", [".cotal-ai-AAAAAAA_"])), WORDS, "npm's suffix contains only letters and digits");
});

cell("a hidden folder of cotal-ai-foo does not allow a first install", () => {
  assert.equal(linux(fixture("similar"), modules("similar", [".cotal-ai-foo-AAAAAAAA"])), WORDS);
});

cell("a file with the retired package name does not allow a first install", () => {
  const packageRoot = modules("file");
  writeFileSync(join(dirname(packageRoot), ".cotal-ai-RFM14Axh"), "");
  assert.equal(linux(fixture("file"), packageRoot), WORDS);
});

if (canCheckPermissions) cell("the folder that holds the package can't be read: nothing is said", () => {
  const app = fixture("holder"), packageRoot = modules("holder");
  const holder = join(packageRoot, "..");
  chmodSync(holder, 0o000);
  try { assert.equal(linux(app, packageRoot), undefined); } finally { chmodSync(holder, 0o700); }
});
else console.log("NOT RUN unreadable package folder: requires an ordinary user on a system with POSIX permissions");

cell("not a global install: nothing is said, whether the app is there or not", () => {
  const app = fixture("local");
  assert.equal(refusal({ platform: "linux", global: false, appRoot: app, packageRoot: modules("local") }), undefined);
});

cell("a system that has no app of this kind is let through", () => {
  assert.equal(refusal({ platform: "darwin", global: true, appRoot: fixture("mac"), packageRoot: modules("mac") }), undefined);
  assert.equal(refusal({ platform: "freebsd", global: true, appRoot: fixture("bsd"), packageRoot: modules("bsd") }), undefined);
});

cell("Windows keeps its words and its rule: refused where the app is installed, let through where it is not", () => {
  const said = "The cotal command already comes from the Cotal app. Nothing else is needed. If you meant to update it, the Cotal app updates it.";
  assert.equal(refusal({ platform: "win32", global: true, windowsAppInstalled: () => true }), said);
  assert.equal(refusal({ platform: "win32", global: true, windowsAppInstalled: () => false }), undefined);
  assert.equal(refusal({ platform: "win32", global: false, windowsAppInstalled: () => true }), undefined);
});

cell("run as npm runs it: the script ends as its own rule says for this computer, and a local install always goes on", () => {
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const local = spawnSync(process.execPath, [script], { env: { ...ambient, npm_config_global: "false" }, encoding: "utf8", windowsHide: true });
  assert.equal(local.status, 0); assert.equal(local.stderr, "");
  const global = spawnSync(process.execPath, [script], { env: { ...ambient, npm_config_global: "true" }, encoding: "utf8", windowsHide: true });
  const expected = refusal({ global: true });
  assert.equal(global.status, expected === undefined ? 0 : 1);
  assert.equal(global.stderr.replace(/\r\n/g, "\n"), expected === undefined ? "" : `${expected}\n`);
});

rmSync(root, { recursive: true, force: true });
if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
emitSentinel({ passed: cells, failed: 0 });
