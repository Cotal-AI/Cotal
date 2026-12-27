/** Windows: a background service that is ending. It accepts one client, confirms its stop, and then keeps its pipe busy for a while
 *  before it exits, so every further connect times out. */
import { connectPipe, listenPipe } from "@cotal-ai/seat";
import { adoptPipe, daemonPathsFor, DAEMON_PROTOCOL_VERSION } from "../../daemon/endpoint.js";
import { holdLifetime } from "../../daemon/lifetime.js";

const paths = daemonPathsFor(process.argv[2]!);
holdLifetime(paths.lock);
const listener = listenPipe(paths.socket);
process.stdout.write("ready\n");
const peer = await listener.accept();
if ("refused" in peer) throw new Error(peer.refused);
const socket = adoptPipe(peer.fd);
socket.on("error", () => {});
let input = "";
socket.setEncoding("utf8").on("data", (text: string) => {
  input += text;
  for (let nl; (nl = input.indexOf("\n")) !== -1;) {
    const { id, commit } = JSON.parse(input.slice(0, nl)) as { id: string; commit?: boolean };
    input = input.slice(nl + 1);
    void answer(id, commit === true);
  }
});

async function answer(id: string, commit: boolean): Promise<void> {
  // This client takes the only waiting instance, and nobody accepts it.
  if (commit) {
    await connectPipe(paths.socket, 1000);
    process.stdout.write("busy\n");
  }
  socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: {} })}\n`);
  if (commit) setTimeout(() => process.exit(0), 3000);
}
