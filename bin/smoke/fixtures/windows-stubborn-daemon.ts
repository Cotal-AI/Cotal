/** Windows: a background service that never ends by itself. It answers, or takes the connection and says nothing. With a file named
 *  instead of `true` or `false` it says nothing until that file is there. */
import { existsSync } from "node:fs";
import { listenPipe } from "@cotal-ai/seat";
import { adoptPipe, daemonPathsFor, DAEMON_PROTOCOL_VERSION } from "../../daemon/endpoint.js";
import { holdLifetime } from "../../daemon/lifetime.js";

const paths = daemonPathsFor(process.argv[2]!);
const answers = () => process.argv[3] === "true" || process.argv[3] !== "false" && existsSync(process.argv[3]!);
const startedAt = new Date().toISOString();
holdLifetime(paths.lock);
const listener = listenPipe(paths.socket);
process.stdout.write("ready\n");
for (;;) {
  const peer = await listener.accept();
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
      if (answers()) socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, ...(op === "status-watch" ? { event: "status" } : {}), result })}\n`);
    }
  });
}
