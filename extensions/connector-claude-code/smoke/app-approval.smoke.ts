/** Drive the native host's real CLI subprocess boundary. The isolated authority transport tests live
 * in CLI; this adapter must not create a connection or read a transcript while approval is pending. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalRequired, inProcessGatewayTools, MeshAgent } from "@cotal-ai/connector-core";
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
  // A host that may stop an idle session marks a session while its request is followed
  // (`sdk-hold.ts`), so the adapter says when that starts and ends, and whose request it is.
  const decided = join(root, "decided");
  const followCli = join(root, "follow-fixture.cjs");
  writeFileSync(followCli, `
const fs = require('node:fs');
console.log(JSON.stringify(fs.existsSync(${JSON.stringify(decided)})
  ? {ok:false,refused:"denied",error:"the person denied this connection"}
  : {ok:false,pending:true,...${JSON.stringify(pending)}}));
process.exitCode = 1;
`);
  const followed: [string, boolean][] = [];
  const told: string[] = [];
  const following = createAppHost({ cotal: () => [process.execPath, followCli], cwd: root, env: {}, watch: { pollMs: 50, graceMs: 0 },
    following: (s, on) => void followed.push([s, on]), notify: (_s, notice) => { told.push(notice.status); return true; } });
  try {
    const waiting = "native-following-session";
    await following.nativeEvent({ session_id: waiting, hook_event_name: "SessionStart", transcript_path: join(root, `${waiting}.jsonl`) });
    for (let n = 0; n < 2; n++) await assert.rejects(following.open("local", "follow_probe", waiting), (error: unknown) => error instanceof ApprovalRequired);
    assert.deepEqual(followed, [[waiting, true]], "a pending request is followed once, however often the conversation asks");
    assert.equal(following.awaiting(pending.approval.id), waiting);
    assert.equal(following.awaiting("c".repeat(26)), undefined);
    writeFileSync(decided, "");
    for (const end = Date.now() + 10_000; told.length === 0 && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(told, ["denied"]);
    assert.deepEqual(followed, [[waiting, true], [waiting, false]], "a decided request is no longer followed");
    assert.equal(following.awaiting(pending.approval.id), undefined);
    console.log("  ✓ a bound session's pending request is reported as followed once, by its approval, until the person's decision ends it");
  } finally { await following.closeAll(); }
  // The person interrupts `cotal_connect`: Claude Code drops its answer, and the connection exists all the same.
  // Joining needs a broker, so the agent's own calls are stood in for.
  const issuedCli = join(root, "issued-fixture.cjs");
  writeFileSync(issuedCli, `console.log(JSON.stringify({ok:true,env:{COTAL_NAME:"interrupted_probe",COTAL_SPACE:"demo"},retire:{dir:"/identities/interrupted_probe"}}));`);
  const interrupted = createAppHost({ cotal: () => [process.execPath, issuedCli], cwd: root, env: {} });
  const agent = MeshAgent.prototype, { start, stop, waitUntilConnected } = agent;
  Object.assign(agent, { start: async () => {}, waitUntilConnected: async () => {}, stop: async () => {} });
  try {
    const session = "native-interrupted-session", transcript = join(root, `${session}.jsonl`), gone = new AbortController();
    writeFileSync(transcript, "");
    await interrupted.nativeEvent({ session_id: session, hook_event_name: "SessionStart", transcript_path: transcript });
    const tools = new Map(inProcessGatewayTools(interrupted, "claude").map((tool) => [tool.name, tool]));
    const connecting = tools.get("cotal_connect")!.call({ name: "interrupted_probe" }, {}, gone.signal);
    gone.abort();
    await connecting; // nobody reads this answer
    const again = await tools.get("cotal_connect")!.call({ name: "interrupted_probe" }, {});
    assert.ok(again.isError && again.text.includes('already has a connection as "interrupted_probe" in space "demo"'), again.text);
    const id = /connection_id ([0-9a-f-]{36})/.exec(again.text)?.[1];
    assert.equal(interrupted.sessionFor(id ?? ""), session, "the refusal names this conversation's own connection");
    // A person renames the agent: the refusal says the name others see now.
    const { agent: connected } = (await interrupted.find("local", id!))!;
    await (connected as unknown as { ep: { setCardName(name: string): Promise<void> } }).ep.setCardName("reviewer");
    const renamed = await tools.get("cotal_connect")!.call({ name: "interrupted_probe" }, {});
    assert.ok(renamed.isError && renamed.text.includes('already has a connection as "reviewer" in space "demo"'), renamed.text);
    console.log("  ✓ after a rename the refusal says the agent's current name");
    // With a second conversation bound, `context` is only what the caller says.
    const other = "native-second-session", otherTranscript = join(root, `${other}.jsonl`);
    writeFileSync(otherTranscript, "");
    await interrupted.nativeEvent({ session_id: other, hook_event_name: "SessionStart", transcript_path: otherTranscript });
    await assert.rejects(interrupted.open("local", "second_probe", session),
      { message: "this native conversation already has a connection. Use that one. Only to connect under another name, space or permissions, pass it to cotal_disconnect first: that gives up any approval the person gave for it." });
    console.log("  ✓ with two conversations bound the refusal names no connection");
    const left = await tools.get("cotal_disconnect")!.call({ connection_id: id }, {});
    assert.ok(!left.isError && left.text.includes(`Disconnected ${id}`), left.text);
    console.log("  ✓ after an interrupted cotal_connect the next call names the connection, and the conversation can disconnect it");
  } finally {
    await interrupted.closeAll().catch(() => {});
    Object.assign(agent, { start, stop, waitUntilConnected });
  }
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
