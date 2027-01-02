/** How a one-attempt dial ends when the broker never answers its sign-in, over TCP and over a
 *  websocket, and what a websocket dial that ran out of time says. Every listener here is a stand-in
 *  that stops or ends the connection at one point; no broker runs. Run: pnpm smoke:unanswered-dial */
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createSuite } from "@cotal-ai/smoke-kit";
import { dialerFor, isAuthRejection, unansweredDial } from "../src/index.js";

const { check, finish } = createSuite();
const GREETING = 'INFO {"server_id":"stand-in","version":"2.14.0","proto":1,"headers":true,"max_payload":1048576,"auth_required":true}\r\n';
const DIAL_MS = 2_000;
type End = (socket: Duplex) => void;

const servers: Server[] = [];
const connections: Socket[] = [];
async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.on("connection", (socket: Socket) => connections.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}
const overTcp = async (end: End) => `nats://127.0.0.1:${await listen(createServer((socket) => {
  socket.on("error", () => {});
  socket.write(GREETING);
  socket.once("data", () => end(socket));
}))}`;
/** One unmasked binary websocket frame, as a server sends it. */
const frame = (text: string) => Buffer.concat([Buffer.from([0x82, 126, text.length >> 8, text.length & 255]), Buffer.from(text)]);
const overWebSocket = async (end: End | "refused" | "not opened" | "no greeting") => `ws://127.0.0.1:${await listen(createHttpServer().on("upgrade", (request, socket: Duplex) => {
  socket.on("error", () => {});
  if (end === "refused") { socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"); return; }
  if (end === "not opened") return;
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  if (end === "no greeting") return;
  socket.write(frame(GREETING));
  socket.once("data", () => end(socket));
}))}`;

async function dial(server: string): Promise<{ error: unknown; ms: number }> {
  const started = Date.now();
  try {
    const nc = await dialerFor(server)({ servers: server, user: "u", pass: "p", timeout: DIAL_MS, maxReconnectAttempts: 0 });
    await nc.close();
    return { error: undefined, ms: Date.now() - started };
  } catch (error) { return { error, ms: Date.now() - started }; }
}

const closes: End = (socket) => socket.end();
const resets: End = (socket) => (socket as Socket).resetAndDestroy();
for (const [label, server] of [
  ["TCP connection that closes", await overTcp(closes)],
  ["TCP connection that resets", await overTcp(resets)],
  ["websocket that closes", await overWebSocket(closes)],
  ["websocket that resets", await overWebSocket(resets)],
] as const) {
  const { error, ms } = await dial(server);
  check(`a ${label} before the broker answers is an unanswered dial, known before the dial's own limit`,
    unansweredDial(error) === "closed" && ms < DIAL_MS, { error: String(error), ms });
}

const silent = await dial(await overTcp(() => {}));
check("a broker that never answers is a timeout", unansweredDial(silent.error) === "timeout", { error: String(silent.error) });

for (const [label, end, says] of [
  ["that never opens", "not opened", /^(\S+) gave no answer within \d+\.\d s: the websocket did not open$/],
  ["that opens and then stays silent", "no greeting", /^(\S+) gave no answer within \d+\.\d s: the websocket opened, but nothing came$/],
  ["whose sign-in gets no answer", () => {}, /^(\S+) did not finish the sign-in within \d+\.\d s$/],
] as const) {
  const server = await overWebSocket(end);
  const { error } = await dial(`${server}/mesh-ws?ticket=hidden`);
  const message = error instanceof Error ? error.message : "";
  check(`a websocket ${label} is a timeout that names the address and how far it got`,
    unansweredDial(error) === "timeout" && says.exec(message)?.[1] === `${server}/mesh-ws`, { error: String(error) });
}

const refused = await dial(await overTcp((socket) => { socket.end("-ERR 'Authorization Violation'\r\n"); }));
check("a refused sign-in is an answer", isAuthRejection(refused.error) && unansweredDial(refused.error) === undefined, { error: String(refused.error) });

const notOpened = await dial(await overWebSocket("refused"));
check("a websocket that never opened is not an unanswered sign-in",
  notOpened.error instanceof Error && unansweredDial(notOpened.error) === undefined, { error: String(notOpened.error) });

const gone = createServer();
const free = await listen(gone);
await new Promise((resolve) => gone.close(resolve));
const nobody = await dial(`nats://127.0.0.1:${free}`);
check("an address nobody listens on is not an unanswered sign-in",
  nobody.error instanceof Error && unansweredDial(nobody.error) === undefined, { error: String(nobody.error) });

for (const server of servers) server.close();
// A stand-in that never answers the websocket closing handshake would keep this process open.
for (const connection of connections) connection.destroy();
finish();
