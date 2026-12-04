/** Drive the native host's real CLI subprocess boundary. The isolated authority transport tests live
 * in CLI; this adapter must not create a connection or read a transcript while approval is pending. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalRequired } from "@cotal-ai/connector-core";
import { createAppHost } from "../src/app-host.js";

const root = mkdtempSync(join(tmpdir(), "cotal-app-approval-"));
const log = join(root, "calls.jsonl");
const cli = join(root, "identity-fixture.cjs");
const pending = {
  requestId: "request-approval-012345678901234567",
  approval: { id: "a".repeat(26), url: `https://authority.example/approve/${"a".repeat(26)}`, expiresAt: "2099-01-01T00:00:00.000Z" },
  proposed: null,
};
writeFileSync(cli, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ok:false,pending:true,...${JSON.stringify(pending)}}));
process.exitCode = 1;
`);
const host = createAppHost({ cotal: () => [process.execPath, cli], cwd: root, env: {} });
try {
  // Deliberately absent: provisioning must return pending before transcript capture.
  const session = "native-approval-session";
  await host.nativeEvent({ session_id: session, hook_event_name: "SessionStart", transcript_path: join(root, `${session}.jsonl`) });
  for (let n = 0; n < 2; n++) {
    await assert.rejects(host.open("local", "approval_probe", session), (error: unknown) => {
      assert(error instanceof ApprovalRequired);
      assert.deepEqual(error.pending, pending);
      return true;
    });
  }
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["app-identity", "provision", "--require-approval", "--name", "approval_probe", "--session", session, "--events"]);
  assert.deepEqual(calls[1], calls[0], "an approval retry preserves the native session and proposal");
  const implied = join(root, "implied.jsonl");
  writeFileSync(cli, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(implied)}, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ok:false,pending:true,...${JSON.stringify(pending)}}));
process.exitCode = 1;
`);
  await assert.rejects(host.open("local", "approval_probe"), (error: unknown) => error instanceof ApprovalRequired);
  const impliedCall = JSON.parse(readFileSync(implied, "utf8").trim()) as string[];
  assert.deepEqual(impliedCall, ["app-identity", "provision", "--require-approval", "--name", "approval_probe", "--session", session, "--events"],
    "a connect that names no session uses the one bound native session");
  assert.equal(await host.find("local", "not-a-connection"), undefined);
  assert.equal(await host.close("local", "not-a-connection"), false);
  assert.equal(host.sessionFor("not-a-connection"), undefined);
  await host.closeAll();
  console.log("  ✓ pending native approval survives CLI exit1 without a connection, transcript read, event source or retirement");
  const oldCli = join(root, "old-identity-fixture.cjs");
  writeFileSync(oldCli, `process.stderr.write("Unknown option '--require-approval'\\n"); process.exitCode = 1;`);
  const oldHost = createAppHost({ cotal: () => [process.execPath, oldCli], cwd: root, env: {} });
  try {
    await assert.rejects(oldHost.open("local", "old_cli"), /Update Cotal.*cotal setup/);
    console.log("  ✓ an older recorded CLI is refused with an upgrade remedy, not a permission fallback");
  } finally { await oldHost.closeAll(); }
  const refusal = "the connector config folder is not protected against other local writers";
  try {
    writeFileSync(cli, `process.stderr.write(${JSON.stringify(`earlier note\n\x1b[31m✗ ${refusal}\x1b[0m\r\n`)}); process.exitCode = 1;`);
    await assert.rejects(host.open("local", "startup_refusal"), (e: unknown) => e instanceof Error && e.message === refusal);
    writeFileSync(cli, `console.error("unrelated stderr"); console.log(JSON.stringify({ok:false,error:"structured refusal"})); process.exitCode = 1;`);
    await assert.rejects(host.open("local", "startup_refusal"), (e: unknown) => e instanceof Error && e.message === "structured refusal");
    writeFileSync(cli, "process.exitCode = 1;");
    await assert.rejects(host.open("local", "startup_refusal"), /did not return an identity result/);
    console.log("  ✓ startup failure reports the final CLI diagnostic, while JSON and empty-stderr failures keep their own results");
  } finally { await host.closeAll(); }
} finally {
  await host.closeAll();
  rmSync(root, { recursive: true, force: true });
}
console.log("APP APPROVAL ADAPTER TESTS PASSED");
