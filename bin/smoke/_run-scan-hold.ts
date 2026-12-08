import { connect, createServer, type Socket } from "node:net";

/** Hold the boot scan's real batched Direct Get without delaying the Manager's other connections. */
export async function holdRunScan(server: string, space: string) {
  const sockets = new Set<Socket>();
  const target = `$JS.API.DIRECT.GET.KV_cotal_records_${space} `;
  let release: (() => void) | undefined;
  let resolveHeld!: (held: { at: number; closed: Promise<void> }) => void;
  const held = new Promise<{ at: number; closed: Promise<void> }>((resolve) => { resolveHeld = resolve; });
  const relay = createServer((client) => {
    const upstream = connect(Number(new URL(server).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    let buffered: Buffer[] | undefined;
    let tail = "";
    client.on("data", (bytes: Buffer) => {
      if (buffered) { buffered.push(bytes); return; }
      const text = tail + bytes.toString("latin1");
      tail = text.slice(-target.length);
      if (!release && text.includes(target)) {
        buffered = [bytes];
        const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
        release = () => {
          if (buffered && !upstream.destroyed) upstream.write(Buffer.concat(buffered));
          buffered = undefined;
        };
        resolveHeld({ at: performance.now(), closed });
        return;
      }
      upstream.write(bytes);
    });
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", resolve);
  });
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("relay has no TCP address");
  return {
    servers: `nats://127.0.0.1:${address.port}`,
    held,
    release: () => release?.(),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    },
  };
}
