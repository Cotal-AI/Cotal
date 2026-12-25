/** Windows: a background service that never ends by itself. It answers its stop, or takes the connection and says nothing. */
import { listenPipe } from "@cotal-ai/seat";
import { adoptPipe, daemonPathsFor, DAEMON_PROTOCOL_VERSION } from "../../daemon/endpoint.js";
import { holdLifetime } from "../../daemon/lifetime.js";

const paths = daemonPathsFor(process.argv[2]!);
const answers = process.argv[3] === "true";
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
      const { id } = JSON.parse(input.slice(0, nl)) as { id: string };
      input = input.slice(nl + 1);
      if (answers) socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: { version: "0.0.1" } })}\n`);
    }
  });
}
