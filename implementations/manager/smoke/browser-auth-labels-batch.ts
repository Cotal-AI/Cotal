import assert from "node:assert/strict";
import { channelBucket, displayLabelBucket } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/nats-core";
import type { HostedAuthAccount } from "../../auth/smoke/_hosted-auth-fixture.js";
import { openAuthorityClient } from "../../auth/src/authority-client.js";

export const HIDDEN = "labels.hidden";
export const LARGE = Array.from({ length: 8 }, (_, i) => `batch.large-${i}`);
export const MAX_PAYLOAD = 65_536;

export async function seedBatchRows(account: HostedAuthAccount, server: string, caller: { owner: string; actor: string; uid: string; generation: string }) {
  const { space } = account;
  const registry = `$KV.${channelBucket(space)}.`;
  const labels = `$KV.${displayLabelBucket(space)}.channel.`;
  const client = await openAuthorityClient({ server, space, log: console.error, label: "smoke:browser-label-batch",
    dataAccount: { pub: account.auth.account.pub, signingSeed: account.auth.account.signingSeed! },
    grants: id => ({ publish: [registry + HIDDEN, ...LARGE.map(name => labels + name)], subscribe: [`_INBOX_${id}.>`] }) });
  const values = Array.from({ length: 64 }, (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(62)}:${"b".repeat(64)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(values)) * LARGE.length > client.nc.info!.max_payload);
  const put = async (subject: string, data: unknown) => {
    const ack = (await client.nc.request(subject, JSON.stringify(data), { timeout: 3000 })).json<{ seq?: number; error?: unknown }>();
    assert.ok(ack.seq && !ack.error, JSON.stringify(ack));
  };
  try {
    await put(registry + HIDDEN, {});
    for (const channel of LARGE) await put(labels + channel, { kind: "channel-display-labels", v: 1, space, channel,
      version: 1, labels: values, audit: { operation: "add", tag: values.at(-1), principal: { kind: "person", ...caller } } });
  } finally { await client.close(); }
}

export function watchBatchReads(nc: NatsConnection, space: string, seen: string[]) {
  const request = nc.request;
  nc.request = (subject, data, opts) => {
    if (subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}` ||
        subject === `$JS.API.STREAM.MSG.GET.KV_${displayLabelBucket(space)}` || subject.startsWith("$JS.API.STREAM.INFO.CHAT_")) {
      const body = typeof data === "string" ? data : new TextDecoder().decode(data ?? new Uint8Array());
      seen.push(`${subject} ${body}`);
    }
    return request.call(nc, subject, data, opts);
  };
}
