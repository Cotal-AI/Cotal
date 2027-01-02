import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Satisfy the Manager's PATH check without allowing a refusal test to launch OpenCode. */
export function installUnlaunchableOpenCode(root: string) {
  const dir = mkdtempSync(join(root, "opencode-harness-"));
  const marker = join(dir, "launched");
  const calls = join(dir, "calls.jsonl");
  const windows = process.platform === "win32";
  const entry = join(dir, windows ? "opencode.cjs" : "opencode");
  const bin = windows ? join(dir, "opencode.cmd") : entry;
  writeFileSync(entry, `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args.length === 1 && args[0] === "--version") {
  console.log("opencode v2.4.3");
} else {
  writeFileSync(${JSON.stringify(marker)}, "launched");
  process.exitCode = 1;
}
`, { mode: 0o700 });
  if (windows) writeFileSync(bin, '@echo off\r\nnode "%~dp0opencode.cjs" %*\r\n');

  const path = process.env.PATH;
  const pin = process.env.COTAL_OPENCODE_BIN;
  process.env.PATH = path ? `${dir}${delimiter}${path}` : dir;
  process.env.COTAL_OPENCODE_BIN = bin;
  return {
    launched: () => existsSync(marker),
    recordedArgs: () => existsSync(calls) ? readFileSync(calls, "utf8").trim() : "",
    dispose() {
      if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
      if (pin === undefined) delete process.env.COTAL_OPENCODE_BIN; else process.env.COTAL_OPENCODE_BIN = pin;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
