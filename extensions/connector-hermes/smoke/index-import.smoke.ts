import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(record, JSON.stringify({ argv: [process.execPath, "unused-fixture-cli"], release: "fixture" }));
  const connected = fileURLToPath(new URL("../dist/connected.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [connected, record, dir, dir], {
    env: { ...env, HOME: dir }, input: "", stdio: ["pipe", "pipe", "ignore"], encoding: "utf8", timeout: 30_000,
  });
  let ready = false;
  try {
    const handshake = JSON.parse(child.stdout.trim()) as { tools?: { name?: string }[] };
    ready = Array.isArray(handshake.tools) && handshake.tools.some((tool) => tool.name === "cotal_connect");
  } catch { /* Missing or malformed startup handshake. */ }
  check("the built connected host emits its tool handshake and exits cleanly on stdin EOF",
    child.status === 0 && ready, { exit: child.status, signal: child.signal, ready });
} finally { rmSync(dir, { recursive: true, force: true }); }
finish();
