/** Windows: a process that ends while it waits for a caller on its pipe is gone at once. Node joins its worker threads at the end, and
 *  the wait for a caller holds one of them. */
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connectPipe, listenPipe } from "@cotal-ai/seat";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "win32") skipSuite("Windows named pipes are required");

const [, , role, name] = process.argv;
if (role === "closed" || role === "waiting") {
  const listener = listenPipe(name!);
  void listener.accept().catch(() => {});
  process.once("message", () => {
    if (role === "closed") listener.close();
    process.exit(7);
  });
  process.send!("ready");
} else {
  const { check, finish } = createSuite();
  const pipe = () => `\\\\.\\pipe\\cotal-exit-${randomBytes(8).toString("hex")}`;

  /** End a process of this role. Answers its exit code, which is null when it had to be killed after 15 seconds. */
  async function ended(role: "closed" | "waiting"): Promise<number | null> {
    const child = fork(fileURLToPath(import.meta.url), [role, pipe()]);
    const gone = once(child, "exit") as Promise<[number | null]>;
    await once(child, "message");
    const limit = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.send("end");
    const [code] = await gone;
    clearTimeout(limit);
    return code;
  }

  const closed = await ended("closed");
  check("a process that closed its pipe first ends with its own code", closed === 7, closed);
  const waiting = await ended("waiting");
  check("a process that still waits for a caller ends with its own code", waiting === 7, waiting);

  const at = pipe(), listener = listenPipe(at), next = listener.accept();
  const caller = await connectPipe(at, 1000), peer = await next;
  check("a caller is still taken, and says who it is", !("refused" in peer) && peer.pid === process.pid && caller.pid === process.pid, peer);
  if (!("refused" in peer)) closeSync(peer.fd);
  closeSync(caller.fd);
  listener.close();
  finish();
}
