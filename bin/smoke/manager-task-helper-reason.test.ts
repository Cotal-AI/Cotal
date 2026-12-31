import assert from "node:assert/strict";
import { test } from "node:test";
import { runManagerTaskHelper } from "../daemon/manager-host-win32-task.js";

test("a failed Manager task helper reports its exit and stderr without the encoded command", async () => {
  const failure = Object.assign(new Error(`Command failed: powershell.exe -EncodedCommand ${"A".repeat(2000)}`), {
    code: 1, stderr: "\r\nManager task definition changed\r\n",
  });
  await assert.rejects(runManagerTaskHelper("inspect", async () => { throw failure; }), {
    message: "Windows Manager task inspect failed (exit 1): Manager task definition changed",
  });
});

test("a helper with no stderr reports its exit without the command", async () => {
  await assert.rejects(runManagerTaskHelper("start", async () => {
    throw Object.assign(new Error("Command failed: powershell.exe -EncodedCommand"), { signal: "SIGTERM", killed: true, stderr: "" });
  }), { message: "Windows Manager task start failed (signal SIGTERM): The helper did not finish." });
});

test("successful helper output is unchanged", async () => {
  assert.equal(await runManagerTaskHelper("inspect", async () => ({ stdout: "null\r\n" })), "null\r\n");
});
