/**
 * Node gives each address of a host 250 ms to connect and then cancels that attempt. On a line where connecting takes
 * longer, or in a process that is held up that long, a host whose last address has no route cannot be reached at all.
 * Cotal gives each address one second.
 *
 * Each cell runs in a process of its own, in which `localhost` has an address that answers and one that refuses, and the
 * process is held up for 600 ms as soon as Node has begun to connect. So the first attempt loses its 250 ms on every
 * platform, without a slow network. The first cell shows that a plain request fails there.
 *
 * In the last cells the first address never answers, as on a line whose IPv6 is broken: a listener there leaves every
 * connection in its full queue. Only Linux drops the packets then, so they run there. A question that has half a second or
 * one second in all must still reach the second address.
 *
 * Needs `openssl` on PATH and a build. Run: pnpm smoke:slow-connect
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect, createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = mkdtempSync(join(tmpdir(), "cotal-slow-connect-"));
const TOKEN = "b".repeat(40);

const frame = (text: string): Buffer => Buffer.concat([Buffer.from([0x82, text.length]), Buffer.from(text)]);
/** The text of the client's short masked frames. */
const unmasked = (data: Buffer): string => {
  let text = "";
  for (let at = 0; at + 2 <= data.length;) {
    let length = data[at + 1]! & 127, key = at + 2;
    if (length === 126) { length = data.readUInt16BE(key); key += 2; }
    text += Buffer.from(data.subarray(key + 4, key + 4 + length).map((byte, i) => byte ^ data[key + (i % 4)]!)).toString();
    at = key + 4 + length;
  }
  return text;
};
const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
};
/** Says what a message server says first. */
const messages = createServer((_req, res) => { res.end(); }).on("upgrade", (req: IncomingMessage, socket: Socket) => {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.on("error", () => {}).on("data", (data) => { if (unmasked(data).includes("PING")) socket.write(frame("PONG\r\n")); });
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(frame(INFO));
});
const INFO = 'INFO {"server_id":"x","version":"2.12.0","max_payload":1048576,"headers":true}\r\n';
/** The same over plain TCP. */
const plainMessages = createNetServer((socket) => {
  socket.on("error", () => {}).on("data", (data) => { if (String(data).includes("PING")) socket.write("PONG\r\n"); });
  socket.write(INFO);
});
const cert = join(root, "cert.pem"), key = join(root, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
const exchange = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: TOKEN })));
});
const [port, exchangePort, plainPort] = [await listen(messages), await listen(exchange), await listen(plainMessages)];

const deadFirst = join(root, "dead-first.mjs");
writeFileSync(deadFirst, `import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
dns.lookup = (host, options, done) => void setImmediate(() => done(null, [{ address: "127.0.0.2", family: 4 }, { address: "127.0.0.1", family: 4 }]));
syncBuiltinESMExports();
`);
/** Takes `ports` of 127.0.0.2 and accepts nothing. A few connections fill each queue, and every later one gets no answer. */
async function neverAnswering(ports: number[]): Promise<() => void> {
  const child = spawn(process.execPath, ["-e", `const net = require("node:net"); let left = ${ports.length};
    for (const port of ${JSON.stringify(ports)}) net.createServer().listen({ port, host: "127.0.0.2", backlog: 1 }, () => {
      if (--left === 0) { require("node:fs").writeSync(1, "listening"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } });`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((done) => child.stdout.once("data", done));
  const queued = ports.flatMap((port) => Array.from({ length: 4 }, () => connect(port, "127.0.0.2").on("error", () => {})));
  await new Promise((done) => setTimeout(done, 300));
  return () => { for (const socket of queued) socket.destroy(); child.kill("SIGKILL"); };
}
const held = join(root, "held-up.mjs"), tokenFile = join(root, "actor-token");
writeFileSync(held, `import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
dns.lookup = (host, options, done) => void setImmediate(() => {
  if (host !== "localhost") throw new Error("unexpected lookup of " + host);
  done(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
});
syncBuiltinESMExports();
`);
writeFileSync(tokenFile, "fixture-actor-secret", { mode: 0o600 });
mkdirSync(join(root, "home"));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: join(root, "home"), USERPROFILE: join(root, "home"),
  COTAL_HOME: join(root, "home", ".cotal"), COTAL_NO_PROMPT: "1", COTAL_SKIP_CONNECTOR_SEED: "1", NODE_EXTRA_CA_CERTS: cert, ...smokeTelemetryOff };

async function run(args: string[], lookup = held): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(lookup).href, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (data) => { out += data; });
  child.stderr.on("data", (data) => { err += data; });
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out: out.trim(), err: err.trim() };
}
const evaluate = (source: string, ...flags: string[]) => run([...flags, "--input-type=module", "--eval", source]);
const built = (file: string) => JSON.stringify(pathToFileURL(join(repo, file)).href);
const core = built("packages/core/dist/index.js"), workspace = built("packages/workspace/dist/index.js"), endpointCut = built("implementations/cli/dist/lib/endpoint-cut.js");
const dial = `import net from "node:net"; import { dialerFor } from ${core};
const servers = SERVERS;
const nc = await dialerFor(servers)({ servers, maxReconnectAttempts: 0, timeout: 10_000 }).catch((e) => e);
console.log(nc instanceof Error ? nc.message : "connected", net.getDefaultAutoSelectFamilyAttemptTimeout()); process.exit(0);`.replace("SERVERS", JSON.stringify(`ws://localhost:${port}`));
const ask = (question: string) => `import { isReachable, probeConnect } from ${core}; console.log(JSON.stringify(await ${question})); process.exit(0);`;

try {
  const plain = await evaluate(`await fetch("http://localhost:${port}/").then((r) => console.log(r.status), (e) => console.log(e.message, e.cause?.code)); process.exit(0);`);
  check("a plain request of a process that is held up while it connects fails", plain.out === "fetch failed ETIMEDOUT", plain);

  const bearer = await run([join(repo, "bin/cotal.ts"), "agent-bearer", "--exchange-url", `https://localhost:${exchangePort}`, "--space", "slow", "--owner", `u_${"a".repeat(26)}`, "--actor", "probe", "--token-file", tokenFile]);
  check("cotal agent-bearer gets its credential there", bearer.code === 0 && bearer.out === TOKEN, { code: bearer.code, length: bearer.out.length, err: bearer.err });

  const connected = await evaluate(dial);
  check("a WebSocket connection to a message server opens there", connected.out === "connected 1000", connected);

  const probed = await evaluate(ask(`probeConnect("ws://localhost:${port}")`));
  check("the question whether the server is reachable is answered there with yes", probed.out === '{"ok":true}', probed);

  const plainTcp = await evaluate(dial.replace("ws://localhost:" + port, "nats://localhost:" + plainPort));
  check("a connection over plain TCP gives the later requests of its process one second too", plainTcp.out === "connected 1000", plainTcp);

  const own = await evaluate(dial, "--network-family-autoselection-attempt-timeout=300");
  check("another limit that a person has set stays", own.out.startsWith("could not open a websocket to ws://localhost") && own.out.endsWith(" 300"), own);

  if (process.platform === "linux") {
    const stop = await neverAnswering([port, plainPort]);
    try {
      const answers = [`probeConnect("ws://localhost:${port}")`, `isReachable("nats://localhost:${plainPort}")`].map((question) => run(["--input-type=module", "--eval", ask(question)], deadFirst));
      const [webSocket, tcp] = await Promise.all(answers);
      check("a first address that never answers leaves time for the second, for a WebSocket server", webSocket!.out === '{"ok":true}', webSocket);
      check("and for a server on plain TCP, where the question has one second in all", tcp!.out === "true", tcp);

      const server = `nats://localhost:${plainPort}`;
      const short = await run(["--input-type=module", "--eval", `import net from "node:net";
        import { readNatsInfoGreeting, recordMesh } from ${workspace}; import { assertEndpointUnreachable } from ${endpointCut};
        net.setDefaultAutoSelectFamilyAttemptTimeout(1000); // as the \`cotal\` command does
        recordMesh({ space: "gone", server: ${JSON.stringify(server)}, root: ${JSON.stringify(join(root, "deleted"))}, mode: "open", origin: "up", ts: new Date(0).toISOString() });
        const cut = await assertEndpointUnreachable(${JSON.stringify(server)}).then(() => "unreachable", (e) => e.message);
        console.log(JSON.stringify([(await readNatsInfoGreeting(${JSON.stringify(server)}))?.version, cut])); process.exit(0);`], deadFirst);
      check("the greeting of a server at the second address is read within one second", short.out.startsWith('["2.12.0",'), short);
      check("a listener at the second address is found within half a second", short.out.endsWith('to have no listener"]'), short);
      const forget = await run([join(repo, "bin/cotal.ts"), "space", "forget", "gone", "--json"], deadFirst);
      check("cotal space forget keeps a space whose server still listens at the second address", forget.code !== 0 && forget.out.includes("LIFECYCLE_BLOCKED") && forget.out.includes("something still listens"), forget);
    } finally { stop(); }
  } else console.log(`not run on ${process.platform}: the cells whose first address never answers`);
} finally {
  for (const server of [messages, exchange]) {
    server.closeAllConnections();
    server.close();
  }
  plainMessages.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
