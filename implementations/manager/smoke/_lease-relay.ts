/**
 * A relay in front of a disposable broker for the lease diagnosis suites. It records, per
 * connection, the credential presented, whether it is still open, and the record reads and rail
 * queries published on it. It can delay or drop the plugin channel record's leader read, delay the
 * read of the delivery lease, and hold back what a chosen connection sends after its CONNECT.
 */
import { createServer, connect as connectTcp, type Socket } from "node:net";
import { deliveryBucket, recordsBucket } from "@cotal-ai/core";

/** `alongside` is how many connections of the same name were open when this one connected, itself
 *  included; `railOpen` how many rail query connections were. */
export type Seen = { name: string; jwt: string; open: boolean; alongside: number; railOpen: number; recordReads: number; railQueries: number };

export async function startLeaseRelay(servers: string, space: string) {
  const seen: Seen[] = [];
  const sockets = new Set<Socket>();
  const control: {
    /** Asked once per record read: `undefined` forwards it, a number delays it that long, `"drop"` never forwards it. */
    recordRead?: () => number | "drop" | undefined;
    leaseRead?: number;
    /** Asked once per connection: a held one sends only its CONNECT, so it never completes. */
    hold?: (name: string) => boolean;
  } = {};
  /** When each record read was dropped. */
  const dropped: number[] = [];
  const recordReadSubject = `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`;
  const isLeaseRead = (subject: string) => subject.startsWith("$JS.API.") && subject.includes(".GET.") && subject.includes(`KV_${deliveryBucket(space)}`);
  const relay = createServer((client) => {
    const upstream = connectTcp(Number(new URL(servers).port), "127.0.0.1");
    const row: Seen = { name: "", jwt: "", open: true, alongside: 0, railOpen: 0, recordReads: 0, railQueries: 0 };
    sockets.add(client).add(upstream);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => { row.open = false; upstream.destroy(); });
    upstream.on("close", () => client.destroy());
    upstream.pipe(client);
    const forward = (frame: Buffer, delayMs?: number) => {
      if (delayMs === undefined) upstream.write(frame);
      else setTimeout(() => { if (!upstream.destroyed) upstream.write(frame); }, delayMs);
    };
    let pending = Buffer.alloc(0);
    let held = false;
    client.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const line = pending.subarray(0, end).toString();
        const [verb, subject, ...rest] = line.split(" ");
        const publish = verb === "PUB" || verb === "HPUB";
        const length = end + 2 + (publish ? Number(rest.at(-1)) + 2 : 0);
        if (pending.length < length) return;
        const frame = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (verb === "CONNECT") {
          const hello = JSON.parse(line.slice(verb.length + 1)) as { name?: string; jwt?: string };
          Object.assign(row, { name: hello.name ?? "", jwt: hello.jwt ?? "" });
          seen.push(row);
          row.alongside = seen.filter((other) => other.open && other.name === row.name).length;
          row.railOpen = seen.filter((other) => other.open && other.name.includes("manager-holder-liveness")).length;
          held = control.hold?.(row.name) ?? false;
        }
        if (verb !== "CONNECT" && held) continue;
        if (publish && subject!.includes(".ctl.delivery-admin.")) row.railQueries++;
        if (publish && subject === recordReadSubject && row.name.includes("plugin-channel-state")) {
          row.recordReads++;
          const action = control.recordRead?.();
          if (action === "drop") dropped.push(performance.now());
          else forward(frame, action);
          continue;
        }
        forward(frame, publish && isLeaseRead(subject!) ? control.leaseRead : undefined);
      }
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  return {
    servers: `nats://127.0.0.1:${(relay.address() as { port: number }).port}`,
    seen, dropped, control,
    close: () => {
      relay.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
