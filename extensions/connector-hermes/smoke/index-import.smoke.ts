import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const result = spawnSync(process.execPath, [entry], {
  env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot },
  stdio: "ignore", timeout: 30_000,
});
check("the built Hermes package entry loads under plain Node", result.status === 0, { exit: result.status, signal: result.signal });
finish();
