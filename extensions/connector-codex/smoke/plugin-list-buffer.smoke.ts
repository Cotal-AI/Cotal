import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { codexSetupProvider } from "../src/setup.js";

const root = mkdtempSync(join(tmpdir(), "cotal-codex-enobufs-"));
const bin = join(root, "bin");
mkdirSync(bin);
const previous = process.env.PATH;
const previousCodex = process.env.CODEX_HOME;
const previousLargeList = process.env.FAKE_CODEX_LARGE_PLUGIN_LIST;
process.env.CODEX_HOME = join(root, "codex");
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${previous ?? ""}`;
try {
  const status = () => codexSetupProvider.status!({ version: "0.164.0", skillsRemedy: "cotal setup --skills" });
  delete process.env.FAKE_CODEX_LARGE_PLUGIN_LIST;
  const fresh = status()[0]!;
  assert.equal(fresh.state, "off", fresh.text);
  assert.match(fresh.text, /^not installed/);

  process.env.FAKE_CODEX_LARGE_PLUGIN_LIST = "1";
  const rows = status();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.label, "Codex plugin");
  assert.equal(rows[0]!.state, "ok", rows[0]!.text);
  assert.equal(rows[0]!.text, "current");
  assert.equal(rows[0]!.text.includes("ENOBUFS"), false);
  console.log("codex plugin list: 2 checks passed");
  emitSentinel({ passed: 2, failed: 0 });
} finally {
  if (previous === undefined) delete process.env.PATH;
  else process.env.PATH = previous;
  if (previousCodex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodex;
  if (previousLargeList === undefined) delete process.env.FAKE_CODEX_LARGE_PLUGIN_LIST;
  else process.env.FAKE_CODEX_LARGE_PLUGIN_LIST = previousLargeList;
  rmSync(root, { recursive: true, force: true });
}
