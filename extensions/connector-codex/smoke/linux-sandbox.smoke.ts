import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, EP_LAUNCH_DEPENDENCY, EpEnvelopeError, type LaunchOpts } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/extension.js";

if (process.platform !== "linux") skipSuite("Codex Linux sandbox preflight runs only on Linux");

const root = mkdtempSync(join(tmpdir(), "codex-sandbox-smoke-"));
const bin = join(root, "codex");
const called = join(root, "called");
const opts = { space: "s", name: "seat", workspaceRoot: root, cwd: root, resolvedBinaries: { codex: bin }, events: false };
const before = process.env.COTAL_CODEX_BIN;
delete process.env.COTAL_CODEX_BIN;

try {
  const check = async (extra: Partial<LaunchOpts> = {}) => {
    const launch = { ...opts, ...extra };
    const spec = codexConnector.buildLaunch(launch);
    try { await codexConnector.preflightLaunch?.(launch, root, spec); }
    finally { discardLaunchArtifacts(spec.artifacts); }
  };
  const command = (body: string) => writeFileSync(bin,
    `#!/bin/sh\n[ "$PWD" = '${root}' ] && [ -d "$CODEX_HOME" ] && [ "$1" = sandbox ] || exit 99\nwhile [ "$1" != -- ] && [ "$#" -gt 0 ]; do shift; done\n[ "$2" = /usr/bin/true ] || exit 99\nprintf ran > '${called}'\n${body}\n`,
    { mode: 0o700 });
  command("exit 0");
  await check();
  assert.equal(readFileSync(called, "utf8"), "ran", "the launch must run the selected Codex sandbox");

  command("echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1");
  await assert.rejects(check, (error: unknown) => error instanceof EpEnvelopeError && error.code === "unavailable"
    && error.outcome === "not-executed" && error.details?.some(detail => detail.kind === EP_LAUNCH_DEPENDENCY) === true
    && /user namespaces.*bubblewrap.*bwrap-userns-restrict/.test(error.message));

  rmSync(called);
  command("echo 'unrelated error' >&2; exit 17");
  await check();
  assert.equal(readFileSync(called, "utf8"), "ran", "an answer that isn't about user namespaces lets the launch go on");
  command("echo 'bwrap: setting up uid map: Permission denied' >&2; exit 0");
  await check();

  rmSync(called);
  await check({ launchOptions: { sandbox_mode: "danger-full-access" } });
  await check({ askPermissions: true });
  assert.throws(() => readFileSync(called), { code: "ENOENT" });

  command("exec /bin/sleep 60");
  const from = performance.now();
  await check();
  assert.ok(performance.now() - from >= 9_500 && performance.now() - from < 15_000, "a silent sandbox times out and lets launch continue");
  rmSync(bin);
  await check();
  console.log("COTAL_SMOKE_SENTINEL cells=7 passed=7 failed=0");
} finally {
  if (before !== undefined) process.env.COTAL_CODEX_BIN = before;
  rmSync(root, { recursive: true, force: true });
}
