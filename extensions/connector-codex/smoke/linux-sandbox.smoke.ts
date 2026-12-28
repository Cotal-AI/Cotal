import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, type LaunchOpts } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/extension.js";

if (process.platform !== "linux") skipSuite("Codex Linux sandbox preflight runs only on Linux");

const root = mkdtempSync(join(tmpdir(), "codex-sandbox-smoke-"));
const bin = join(root, "codex");
const called = join(root, "called"), homes = join(root, "homes");
const opts = { space: "s", name: "seat", workspaceRoot: root, cwd: root, resolvedBinaries: { codex: bin }, events: false };
const before = process.env.COTAL_CODEX_BIN;
delete process.env.COTAL_CODEX_BIN;

try {
  const check = async (extra: Partial<LaunchOpts> = {}) => codexConnector.preflightLaunch!({ ...opts, ...extra }, root);
  const command = (body: string) => writeFileSync(bin,
    `#!/bin/sh\n[ "$PWD" = '${root}' ] && [ -d "$CODEX_HOME" ] && [ "$1" = sandbox ] || exit 99\nwhile [ "$1" != -- ] && [ "$#" -gt 0 ]; do shift; done\n[ "$2" = /usr/bin/true ] || exit 99\nprintf ran > '${called}'\nprintf '%s' "$CODEX_HOME" > '${homes}'\n${body}\n`,
    { mode: 0o700 });
  command("exit 0");
  await check();
  assert.equal(readFileSync(called, "utf8"), "ran", "the launch must run the selected Codex sandbox");
  const nothingLeft = () => { assert.equal(existsSync(readFileSync(homes, "utf8")), false, "the home of the question is gone"); assert.equal(existsSync(join(root, ".cotal")), false, "nothing is written for the agent"); };
  nothingLeft();

  for (const body of ["echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1", "echo 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' >&2; exit 1",
    "for part in 'bwrap: setting up uid map' ': ' 'Permission denied'; do printf '%s' \"$part\" >&2; /bin/sleep 0.2; done; exit 1"]) {
    command(body);
    await assert.rejects(check, (error: unknown) => error instanceof EpEnvelopeError && error.code === "unavailable"
      && error.outcome === "not-executed" && error.details?.some(detail => detail.kind === EP_LAUNCH_DEPENDENCY) === true
      && /user namespaces.*bubblewrap.*bwrap-userns-restrict/.test(error.message), body);
    nothingLeft();
  }
  // Someone's yes to Full access changes nothing about the sandbox Codex runs in.
  await assert.rejects(() => check({ fullAccess: true }), /user namespaces/);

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
  console.log("COTAL_SMOKE_SENTINEL cells=11 passed=11 failed=0");
} finally {
  if (before !== undefined) process.env.COTAL_CODEX_BIN = before;
  rmSync(root, { recursive: true, force: true });
}
