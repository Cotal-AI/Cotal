/** Run the same real-service acceptance as the Desktop apps workflow on native-cell hosts. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "darwin" && process.platform !== "win32") {
  skipSuite("desktop native service controls: Linux needs the disposable user manager prepared by the Desktop apps workflow");
}
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  skipSuite("desktop native service controls require a disposable GitHub-hosted runner");
}

const file = fileURLToPath(new URL("daemon-install-real.smoke.mjs", import.meta.url));
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
const child = spawnSync(process.execPath, [file], {
  stdio: "inherit",
  env: { ...cleanEnv, COTAL_TEST_REAL_SERVICE: "1" },
  timeout: 14 * 60_000,
});
if (child.error) throw child.error;
assert.equal(child.status, 0, `real service acceptance exited ${child.status ?? child.signal}`);
