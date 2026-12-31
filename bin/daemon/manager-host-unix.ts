import { once } from "node:events";
import { chmodSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { localPeerCredentials } from "@cotal-ai/seat";
import { checkDir, checkSocket } from "./endpoint.js";
import { processBirth } from "./lifetime.js";

export function readUnixManagerRecord(file: string, limit: number): unknown {
  checkDir(dirname(file));
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.geteuid!() || (stat.mode & 0o077) !== 0 || stat.size > limit) {
    throw new Error("Unsafe hosted Manager unit record");
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

export function reapUnixManagerSocket(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  checkSocket(path);
  rmSync(path);
}

export async function connectUnixManager(path: string, pid: number, alive: () => boolean): Promise<Socket> {
  checkDir(dirname(path));
  checkSocket(path);
  const socket = connect(path);
  const timeout = setTimeout(() => socket.destroy(), 1000);
  try {
    await Promise.race([once(socket, "connect"), once(socket, "close").then(() => { throw new Error("Hosted Manager control did not connect"); })]);
    const peer = localPeerCredentials(socket);
    if (peer.uid !== process.geteuid!() || peer.pid !== pid || !alive()) {
      throw new Error("Hosted Manager socket does not match its process record");
    }
    return socket;
  } catch (error) { socket.destroy(); throw error; }
  finally { clearTimeout(timeout); }
}

/** Serves a Unix control socket. Each connection's peer is read when it is accepted, before anything
 *  else runs for it: its pid, and that process's start token at that moment when it can be read. */
export async function listenUnixManager(path: string, receive: (socket: Socket, peer: () => { pid: number; birth?: string } | undefined) => void): Promise<() => void> {
  checkDir(dirname(path));
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("A hosted Manager already owns this control socket");
  const server = createServer(socket => {
    let peer: { pid: number; birth?: string } | undefined;
    try {
      const credentials = localPeerCredentials(socket);
      if (credentials.uid === process.geteuid!()) {
        const birth = processBirth(credentials.pid);
        peer = birth === undefined ? { pid: credentials.pid } : { pid: credentials.pid, birth };
      }
    } catch { peer = undefined; }
    receive(socket, () => peer);
  });
  try {
    server.listen(path);
    await once(server, "listening");
    chmodSync(path, 0o600);
    server.unref();
  } catch (error) { server.close(); throw error; }
  return () => { server.close(); };
}
