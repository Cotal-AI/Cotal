import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const env = { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot };
const result = spawnSync(process.execPath, [entry], {
  env,
  stdio: "ignore", timeout: 30_000,
});
check("the built Hermes package entry loads under plain Node", result.status === 0, { exit: result.status, signal: result.signal });
const dir = mkdtempSync(join(tmpdir(), "hermes-bundle-"));
try {
  const record = join(dir, "setup.json");
  const connected = fileURLToPath(new URL("../dist/connected.mjs", import.meta.url));
  const start = (release: string) => {
    writeFileSync(record, JSON.stringify({ argv: [process.execPath, "unused-fixture-cli"], release }));
    return spawnSync(process.execPath, [connected, record, dir, dir], {
      env: { ...env, HOME: dir }, input: "", encoding: "utf8", timeout: 30_000,
    });
  };
  const stale = start("fixture");
  check("a mismatched setup record is refused before the handshake",
    stale.status === 1 && !stale.stdout && stale.stderr.includes("The Hermes plugin and setup record differ."));
  const child = start(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  let ready = false;
  try {
    const handshake = JSON.parse(child.stdout.trim()) as { tools?: { name?: string }[] };
    ready = Array.isArray(handshake.tools) && handshake.tools.some((tool) => tool.name === "cotal_connect");
  } catch { /* Missing or malformed startup handshake. */ }
  check("the built connected host emits its tool handshake and exits cleanly on stdin EOF",
    child.status === 0 && ready, { exit: child.status, signal: child.signal, ready });
} finally { rmSync(dir, { recursive: true, force: true }); }
finish();
