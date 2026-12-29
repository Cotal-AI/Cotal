import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ARTIFACT_MAX_BYTES, type ArtifactStoreGuard, type EndpointReply } from "@cotal-ai/core";
import { ARTIFACT_STORE_CHUNK_BYTES, jetstreamArtifactStore } from "../../delivery/src/stores/jetstream-store.js";
import type { LiveRightsEditResult } from "../src/live-rights.js";

/** Observe what the real store receives without intercepting a failure in the daemon. */
export function observeJetStreamGuards() {
  const open = jetstreamArtifactStore.open;
  let beforeBlock: (() => Promise<void>) | undefined;
  let seen = 0, promised = 0;
  const observe = (guard: ArtifactStoreGuard): ArtifactStoreGuard => what => {
    seen++;
    const result = (guard as (step: string) => void | Promise<void>)(what);
    if (result !== undefined) promised++;
    return result;
  };
  jetstreamArtifactStore.open = (space, handles) => {
    const objects = open(space, handles), uploads = objects.uploads!;
    const block = uploads.putBlock.bind(uploads), keep = uploads.keep.bind(uploads), put = objects.put.bind(objects);
    uploads.putBlock = async (digest, id, index, bytes, guard) => {
      const before = beforeBlock;
      beforeBlock = undefined;
      if (before) await before();
      await block(digest, id, index, bytes, observe(guard));
    };
    uploads.keep = (record, id, guard) => keep(record, id, observe(guard));
    objects.put = (record, blocks, guard) => put(record, blocks, observe(guard));
    return objects;
  };
  return {
    beforeBlock(hook?: () => Promise<void>) { beforeBlock = hook; },
    counts: () => ({ seen, promised }),
    restore() { jetstreamArtifactStore.open = open; },
  };
}

interface Fixture {
  check(name: string, ok: boolean, detail?: unknown): void;
  edit(body: Record<string, unknown>, revision: number): Promise<LiveRightsEditResult>;
  revision: number;
  streamGuards: ReturnType<typeof observeJetStreamGuards>;
  hold(hook?: () => Promise<void>): void;
  call(command: string, args: Record<string, unknown>): Promise<EndpointReply>;
  anotherUpload(): Promise<boolean>;
}

export async function exerciseStreamedFileGuards(fx: Fixture): Promise<number> {
  const { check, call, edit, streamGuards } = fx;
  let revision = fx.revision;
  const add = async () => {
    const result = await edit({ kind: "add", rights: [{ kind: "capability", capability: "artifacts" }], expiresAt: Date.now() + 60_000 }, revision);
    revision = result.revision;
    assert.ok(result.grantId);
    return result.grantId;
  };
  const remove = async (grantId: string) => { revision = (await edit({ kind: "remove", grantId }, revision)).revision; };
  const bytes = randomBytes(ARTIFACT_STORE_CHUNK_BYTES), data = bytes.toString("base64");
  const begin = async () => {
    // Only send the first block. A second declaration fits within the streamed-upload count.
    const digest = `sha256:${createHash("sha256").update(randomBytes(32)).digest("hex")}`;
    const answer = await call("put-begin", { digest, size: ARTIFACT_MAX_BYTES, name: "stream.bin", mediaType: "application/octet-stream" });
    assert.ok(answer.ok, JSON.stringify(answer));
    return (answer.data as { uploadId: string }).uploadId;
  };
  const chunk = (uploadId: string, seq: number) => call("put-chunk", { uploadId, seq, data });
  const deny = (reply: EndpointReply) => reply.error?.code === "permission-denied" && reply.error.outcome === "not-executed";
  const grant = await add();
  // One complete-size declaration keeps the next upload on the streamed path without allocating its bytes.
  await begin();
  const cutUpload = await begin();
  const beforeCut = streamGuards.counts().seen;
  let cut = false;
  streamGuards.beforeBlock(async () => { await remove(grant); cut = true; });
  const first = await chunk(cutUpload, 0);
  const next = await chunk(cutUpload, 1), afterCut = streamGuards.counts();
  const healthyAfterCut = await fx.anotherUpload();
  check("the authorized streamed chunk answers, the next is refused after the cut, and delivery keeps serving",
    cut && first.ok && deny(next) && afterCut.promised === 0 && healthyAfterCut, { cut, first, next, afterCut, healthyAfterCut });

  const nextGrant = await add();
  let checks = 0;
  const beforeTimeout = streamGuards.counts().seen;
  fx.hold(async () => { if (++checks === 2) await wait(2_500); });
  try {
    const reply = await chunk(cutUpload, 1);
    check("an unanswered handler check is unavailable before any block goes to the store",
      checks === 2 && reply.error?.code === "unavailable" && reply.error.outcome === "not-executed" &&
      streamGuards.counts().seen === beforeTimeout && await fx.anotherUpload(), { checks, reply });
  } finally { fx.hold(); await remove(nextGrant); }
  const guardCounts = streamGuards.counts();
  check("live broker store guards always return synchronously", guardCounts.seen > beforeCut && guardCounts.promised === 0, guardCounts);
  return revision;
}
