/** A full disk reaches the app as DISK_FULL (its "Your disk is full" screen), not a generic failure. */
import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { CommandFailure } from "@cotal-ai/workspace";
import { runDesktopBridge } from "../daemon/desktop.js";

const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, mkdir '/home/ada/.cotal/daemon'"), { code: "ENOSPC", errno: -28, syscall: "mkdir" });
const wrapped = () => new CommandFailure("failed", "OPERATION_FAILED", "could not write the receipt", { native: { code: "ENOSPC" }, cause: enospc() });

async function ask(request: object, failure: () => Error): Promise<Record<string, unknown>> {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  await runDesktopBridge({ version: "0.0.0", resolveTarget: () => { throw failure(); }, input: Readable.from([`${JSON.stringify(request)}\n`]), output });
  const frames = text.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(frames.length, 1, "one reply");
  return frames[0]!;
}

let cases = 0;
for (const [request, failure] of [[{ op: "install" }, enospc], [{ op: "setup", space: "team", idp: "https://cloud.cotal.ai/api/auth" }, enospc], [{ op: "status" }, wrapped], [{ op: "stop" }, enospc]] as const) {
  const reply = await ask(request, failure);
  assert.equal(reply.ok, false);
  const error = reply.error as { code: string; native?: unknown };
  assert.equal(error.code, "DISK_FULL", `${request.op} on a full disk`);
  assert.equal(error.native, undefined, "no native code overrides DISK_FULL in the app");
  cases++;
}
{
  const reply = await ask({ op: "install" }, () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
  assert.notEqual((reply.error as { code: string }).code, "DISK_FULL", "another write failure is not called a full disk");
  cases++;
}
assert.equal(cases, 5);
console.log(`desktop-disk-full smoke: ${cases} cases passed`);
