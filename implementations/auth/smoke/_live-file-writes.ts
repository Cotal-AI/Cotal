import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { EndpointReply, IssuedCaller } from "@cotal-ai/core";
import type { LiveRightsEditResult } from "../src/live-rights.js";

interface Fixture {
  check(name: string, value: boolean, extra?: unknown): void;
  edit(body: Record<string, unknown>, revision: number): Promise<LiveRightsEditResult>;
  revision: number;
  caller: IssuedCaller;
  channel: string;
  call(command: string, args: Record<string, unknown>): Promise<EndpointReply>;
  hold(hook?: () => Promise<void>): void;
  publish(part: { digest: string; name: string; mediaType: string; size: number }): Promise<number>;
  publishForeign(part: { digest: string; name: string; mediaType: string; size: number }): Promise<number>;
  peer: { owner: string; actor: string; lifecycleUid: string };
  connectionId(): number | undefined;
}

export async function exerciseLiveFileWrites(fx: Fixture): Promise<number> {
  const { call, check, channel, edit } = fx;
  let revision = fx.revision;
  const add = async (right: unknown) => {
    const result = await edit({ kind: "add", rights: [right], expiresAt: Date.now() + 60_000 }, revision);
    revision = result.revision;
    assert.ok(result.grantId);
    return result.grantId;
  };
  const remove = async (grantId: string) => { revision = (await edit({ kind: "remove", grantId }, revision)).revision; };
  const full = () => add({ kind: "capability", capability: "artifacts" });
  const post = () => add({ kind: "channel", action: "post", channel });
  const read = () => add({ kind: "channel", action: "read", channel });
  const original = fx.connectionId();
  const bytes = randomBytes(256);
  const meta = { digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, name: "sent.bin", mediaType: "application/octet-stream", size: bytes.length };
  const begin = () => call("put-begin", meta);
  const deny = (reply: EndpointReply) => !reply.ok && reply.error?.code === "permission-denied" && reply.error.outcome === "not-executed";
  check("an agent without a current full file right cannot begin sending", deny(await begin()));
  const upload = async () => {
    const start = await begin();
    assert.ok(start.ok, JSON.stringify(start));
    const { uploadId } = start.data as { uploadId: string };
    const chunk = await call("put-chunk", { uploadId, seq: 0, data: bytes.toString("base64") });
    assert.ok(chunk.ok, JSON.stringify(chunk));
    return uploadId;
  };
  let fullId = await full();
  const staged = await upload();
  await remove(fullId);
  check("removal stops the next upload chunk and commit on the same connection", deny(await call("put-chunk", { uploadId: staged, seq: 1, data: "YQ==" })) &&
    deny(await call("put-commit", { uploadId: staged })) && fx.connectionId() === original);

  fullId = await full();
  let postId = await post();
  const readId = await read();
  const committed = await call("put-commit", { uploadId: await upload() });
  assert.ok(committed.ok, JSON.stringify(committed));
  const attach = { channel, digest: meta.digest, seq: await fx.publish(meta) };
  check("live confirmation refuses another principal's stored post for the same digest",
    deny(await call("confirm-attach", { ...attach, seq: await fx.publishForeign(meta) })));
  const cutBeforeWrite = async (command: string, args: Record<string, unknown>, cut: () => Promise<void>) => {
    let reads = 0;
    fx.hold(async () => { if (++reads === 2) await cut(); });
    try { return deny(await call(command, args)) && reads >= 2; }
    finally { fx.hold(); }
  };
  check("confirm-attach rechecks after entry and refuses removal before the first write", await cutBeforeWrite("confirm-attach", attach, () => remove(postId)));
  assert.equal((await call("fetch-begin", { channel, digest: meta.digest })).error?.code, "not-found");
  postId = await post();
  const attached = await call("confirm-attach", attach);
  const listed = await call("list", { channel });
  const fetched = await call("fetch-chunk", { channel, digest: meta.digest, offset: 0 });
  check("the same issued session sends, lists and opens the attached file", attached.ok && listed.ok && fetched.ok &&
    (fetched.data as { data?: string }).data === bytes.toString("base64") && fx.connectionId() === original && !!fx.caller.uid);

  const share = { digest: meta.digest, ref: randomBytes(16).toString("hex"), to: fx.peer };
  check("share rechecks after entry and refuses removal before the first write", await cutBeforeWrite("share", share, () => remove(fullId)));
  fullId = await full();
  assert.equal((await call("fetch-begin", { digest: share.digest, ref: share.ref })).error?.code, "not-found");
  const shared = await call("share", share);
  const opened = await call("fetch-begin", { digest: share.digest, ref: share.ref }), alone = await call("fetch-begin", { digest: share.digest });
  const cutAlone = await cutBeforeWrite("fetch-begin", { digest: share.digest }, () => remove(fullId));
  const revoked = await call("fetch-begin", { digest: share.digest, ref: share.ref }), aloneRevoked = await call("fetch-begin", { digest: share.digest });
  check("the digest alone opens the share for its participant; a file right that goes before the answer, or before the request, refuses it",
    alone.ok && (alone.data as { ref?: string }).ref === share.ref && cutAlone && deny(aloneRevoked));
  const ended = await call("unshare", { digest: share.digest, ref: share.ref });
  fullId = await full();
  check("an exact share participant can end the share after losing the file right", shared.ok && opened.ok && deny(revoked) && ended.ok &&
    (await call("fetch-begin", { digest: share.digest, ref: share.ref })).error?.code === "not-found");
  const pin = { channel, digest: meta.digest };
  const pinned = async () => {
    const reply = await call("list", { channel });
    assert.ok(reply.ok);
    return (reply.data as { rows: { digest: string; pinned: boolean }[] }).rows.find(row => row.digest === meta.digest)?.pinned;
  };
  const cut = await cutBeforeWrite("pin", pin, () => remove(postId));
  const beforePin = await pinned();
  postId = await post();
  const afterPin = await call("pin", pin);
  check("pin rechecks after entry and refuses removal before the first write", cut && beforePin === false && afterPin.ok && await pinned() === true);
  await remove(postId);
  await remove(fullId);
  await remove(readId);
  return revision;
}
