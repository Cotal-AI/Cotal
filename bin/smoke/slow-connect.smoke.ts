/**
 * Node gives each address of a host 250 ms to connect and then cancels that attempt. On a line where connecting takes
 * longer, or in a process that is held up that long, a host whose last address has no route cannot be reached at all.
 * Cotal gives each address 2.5 seconds.
 *
 * Each cell runs in a process of its own, in which `localhost` has an address that answers and one that refuses, and the
 * process is held up for 600 ms as soon as Node has begun to connect. So the first attempt loses its 250 ms on every
 * platform, without a slow network. The first cell shows that a plain request fails there.
 *
 * Needs `openssl` on PATH and a build. Run: pnpm smoke:slow-connect
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Server, Socket } from "node:net";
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
  socket.write(frame('INFO {"server_id":"x","version":"2.12.0","max_payload":1048576,"headers":true}\r\n'));
});
const cert = join(root, "cert.pem"), key = join(root, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
const exchange = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: TOKEN })));
});
const [port, exchangePort] = [await listen(messages), await listen(exchange)];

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
  COTAL_HOME: join(root, "home", ".cotal"), COTAL_NO_PROMPT: "1", NODE_EXTRA_CA_CERTS: cert, ...smokeTelemetryOff };

async function run(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(held).href, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (data) => { out += data; });
  child.stderr.on("data", (data) => { err += data; });
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out: out.trim(), err: err.trim() };
}
const evaluate = (source: string, ...flags: string[]) => run([...flags, "--input-type=module", "--eval", source]);
const core = JSON.stringify(pathToFileURL(join(repo, "packages/core/dist/index.js")).href);
const dial = `import net from "node:net"; import { dialerFor } from ${core};
const servers = "ws://localhost:${port}";
const nc = await dialerFor(servers)({ servers, maxReconnectAttempts: 0, timeout: 10_000 }).catch((e) => e);
console.log(nc instanceof Error ? nc.message : "connected", net.getDefaultAutoSelectFamilyAttemptTimeout()); process.exit(0);`;

try {
  const plain = await evaluate(`await fetch("http://localhost:${port}/").then((r) => console.log(r.status), (e) => console.log(e.message, e.cause?.code)); process.exit(0);`);
  check("a plain request of a process that is held up while it connects fails", plain.out === "fetch failed ETIMEDOUT", plain);

  const bearer = await run([join(repo, "bin/cotal.ts"), "agent-bearer", "--exchange-url", `https://localhost:${exchangePort}`, "--space", "slow", "--owner", `u_${"a".repeat(26)}`, "--actor", "probe", "--token-file", tokenFile]);
  check("cotal agent-bearer gets its credential there", bearer.code === 0 && bearer.out === TOKEN, { code: bearer.code, length: bearer.out.length, err: bearer.err });

  const connected = await evaluate(dial);
  check("a WebSocket connection to a message server opens there", connected.out === "connected 2500", connected);

  const probed = await evaluate(`import { probeConnect } from ${core}; console.log(JSON.stringify(await probeConnect("ws://localhost:${port}", { timeoutMs: 10_000 }))); process.exit(0);`);
  check("the question whether the server is reachable is answered there with yes", probed.out === '{"ok":true}', probed);

  const own = await evaluate(dial, "--network-family-autoselection-attempt-timeout=300");
  check("another limit that a person has set stays", own.out.startsWith("could not open a websocket to ws://localhost") && own.out.endsWith(" 300"), own);
} finally {
  for (const server of [messages, exchange]) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(root, { recursive: true, force: true });
}
finish();
