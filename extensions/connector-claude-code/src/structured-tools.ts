import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { writeSecretFile } from "@cotal-ai/core";
import { DOCS_VERSION, registerCotalTools, type AgentConfig, type MeshAgent } from "@cotal-ai/connector-core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { StructuredLaunchPlan } from "./structured-launch.js";

const TOKEN_BYTES = 32;
const SOCKETS_MAX = 8;

function authenticate(socket: Socket, key: Buffer, verified: () => void): void {
  let bytes = Buffer.alloc(0);
  const timer = setTimeout(() => socket.destroy(), 3_000);
  socket.once("close", () => clearTimeout(timer));
  const data = (chunk: Buffer): void => {
    const need = TOKEN_BYTES - bytes.length;
    bytes = Buffer.concat([bytes, chunk.subarray(0, need)]);
    if (bytes.length !== TOKEN_BYTES) return;
    clearTimeout(timer);
    socket.pause();
    socket.off("data", data);
    if (!timingSafeEqual(bytes, key)) { socket.destroy(); return; }
    if (chunk.length > need) socket.unshift(chunk.subarray(need));
    verified();
  };
  socket.on("data", data);
}

/** Serve only the existing seat tools. The native process can reach this socket, not the Manager's control socket. */
export async function startStructuredTools(agent: MeshAgent, config: AgentConfig, dir: string, plan: StructuredLaunchPlan): Promise<{ path: string; close(): void }> {
  const key = randomBytes(TOKEN_BYTES);
  const path = join(dir, "mcp.json");
  // Keep the socket beside the existing short Manager control socket, in its private directory. A
  // Windows pipe has no directory: its random name is in the private credential file, and the key
  // is what admits a caller.
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\cotal-tools-${randomBytes(16).toString("hex")}`
    : join(dirname(process.env.COTAL_CONTROL_SOCKET!), "mcp");
  const credential = join(dir, "mcp-key.json");
  writeSecretFile(credential, JSON.stringify({ socketPath, key: key.toString("base64") }));
  writeSecretFile(path, JSON.stringify({ mcpServers: {
    ...plan.sharedServers,
    cotal: { command: process.execPath, args: [process.argv[1], "--tool-bridge", credential] },
  } }));
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (sockets.size >= SOCKETS_MAX) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    authenticate(socket, key, () => {
      const server = new McpServer({ name: "cotal", version: DOCS_VERSION });
      registerCotalTools(server, agent, config, "claude-code", process.env, undefined, "pull-only");
      socket.once("close", () => void server.close().catch(() => {}));
      void server.connect(new StdioServerTransport(socket, socket)).then(() => socket.resume(), () => socket.destroy());
    });
  });
  listener.listen(socketPath);
  await once(listener, "listening");
  return { path, close: () => { for (const socket of sockets) socket.destroy(); listener.close(); } };
}

export async function runStructuredToolsProxy(path: string): Promise<void> {
  const credential = JSON.parse(readFileSync(path, "utf8")) as { socketPath: string; key: string };
  const key = Buffer.from(credential.key, "base64");
  if (key.length !== TOKEN_BYTES) throw new Error("Invalid structured tool bridge credential.");
  const socket = createConnection(credential.socketPath);
  const ended = once(socket, "close");
  void ended.catch(() => {});
  await once(socket, "connect");
  socket.write(key);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout, { end: false });
  try { await ended; }
  finally { process.stdin.unpipe(socket); process.stdin.pause(); socket.destroy(); }
}
