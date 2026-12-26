/** Windows: a background service that never ends by itself. It answers, or takes the connection and says nothing. With a file named
 *  instead of `true` or `false` it says nothing until that file is there. With `refuses` it answers everything but how it is: it refuses
 *  that, and a watch of it hears nothing. Once the file named after it is there, the next question how it
 *  is changes the record it keeps, still without an answer: where the file says `unreadable` it leaves one that nobody can read and lives
 *  on, otherwise it gives up its place and ends at the next connection. */
import { existsSync, readFileSync } from "node:fs";
import { listenPipe } from "@cotal-ai/seat";
import { adoptPipe, daemonPathsFor, DAEMON_PROTOCOL_VERSION } from "../../daemon/endpoint.js";
import { holdLifetime } from "../../daemon/lifetime.js";

const paths = daemonPathsFor(process.argv[2]!);
const refuses = process.argv[3] === "refuses";
const answers = () => process.argv[3] === "true" || process.argv[3] !== "false" && existsSync(process.argv[3]!);
const startedAt = new Date().toISOString();
const held = holdLifetime(paths.lock);
let left = false;
const listener = listenPipe(paths.socket);
process.stdout.write("ready\n");
for (;;) {
  const peer = await listener.accept();
  if (left) process.exit(0);
  if ("refused" in peer) throw new Error(peer.refused);
  const socket = adoptPipe(peer.fd);
  socket.on("error", () => {});
  let input = "";
  socket.setEncoding("utf8").on("data", (text: string) => {
    input += text;
    for (let nl; (nl = input.indexOf("\n")) !== -1;) {
      const { id, op } = JSON.parse(input.slice(0, nl)) as { id: string; op: string };
      input = input.slice(nl + 1);
      const result = { state: "ready", protocol: DAEMON_PROTOCOL_VERSION, version: "0.0.1", pid: process.pid, startedAt, uptimeMs: 1, managers: [], agents: [] };
      if (op === "status" && process.argv[4] && existsSync(process.argv[4])) {
        if (readFileSync(process.argv[4], "utf8") === "unreadable") held.publishing({ path: 1 } as never);
        else { held.release(); left = true; }
      }
      if (refuses && op === "status") socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: "The space registrations could not be read." } })}\n`);
      if (refuses ? !op.startsWith("status") : answers()) socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, ...(op === "status-watch" ? { event: "status" } : {}), result })}\n`);
    }
  });
}
