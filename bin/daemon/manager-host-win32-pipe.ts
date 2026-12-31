import { closeSync } from "node:fs";
import type { Socket } from "node:net";
import { connectPipe, listenPipe, windowsUserSid } from "@cotal-ai/seat";
import { adoptPipe } from "./endpoint.js";
import type { ManagerPeer } from "./manager-host.js";

export async function openManagerPipe(name: string, expected: Required<ManagerPeer>): Promise<Socket> {
  const own = windowsUserSid();
  const peer = await connectPipe(name, 1000);
  if (peer.user !== own || peer.pid !== expected.pid || peer.birth !== expected.birth) {
    closeSync(peer.fd);
    throw new Error("Hosted Manager pipe does not match its process record");
  }
  return adoptPipe(peer.fd);
}

export function listenManagerPipe(name: string, receive: (socket: Socket, peer: Required<ManagerPeer>) => void): () => void {
  const own = windowsUserSid();
  const listener = listenPipe(name);
  let closed = false;
  void (async () => {
    while (!closed) {
      const peer = await listener.accept();
      if ("refused" in peer) continue;
      if (closed || peer.user !== own) { closeSync(peer.fd); continue; }
      receive(adoptPipe(peer.fd), peer);
    }
  })().catch(error => { if (!closed) { listener.close(); process.emitWarning(error); } });
  return () => { closed = true; listener.close(); };
}
