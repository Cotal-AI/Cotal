import type { JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { assertGeneration, connectionRecordKey, epAuthBucket, type CheckedEndpointCaller, type KickTarget } from "@cotal-ai/core";
import { CLOCK_TOLERANCE_SEC, type ValidatedUserToken } from "./token.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function checkedConnectionKey(lifecycleUid: string, credentialId: string, { serverId, cid }: KickTarget): string {
  return `checked-ingress.${connectionRecordKey(lifecycleUid, credentialId, serverId, cid).slice("conn.".length)}`;
}

export async function recordCheckedEndpointConnection(kv: KV, space: string, account: string, token: ValidatedUserToken,
  connection: KickTarget, generation: string, expiresAt: number): Promise<void> {
  const { lifecycleUid, credentialId } = token.act;
  if (token.space !== space || !lifecycleUid || !credentialId || token.credentialId !== credentialId)
    throw new Error("Checked ingress requires the current lifecycle and root credential.");
  const remaining = expiresAt - Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new Error("The checked ingress credential expired before mint.");
  const row = { v: 1, space, account, generation: assertGeneration(generation) };
  await kv.create(checkedConnectionKey(lifecycleUid, credentialId, connection), encoder.encode(JSON.stringify(row)), `${remaining + CLOCK_TOLERANCE_SEC}s`);
}

export async function hasCheckedEndpointConnection(jsm: JetStreamManager, claim: CheckedEndpointCaller): Promise<boolean> {
  const { space, account, caller, credentialId, serverId, cid } = claim;
  const key = checkedConnectionKey(caller.uid, credentialId, { serverId, cid });
  const bucket = epAuthBucket(space);
  try {
    const stored = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
    if (!stored || stored.header?.get("KV-Operation") || stored.header?.get("Nats-Marker-Reason")) return false;
    const row = JSON.parse(decoder.decode(stored.data));
    return row !== null && typeof row === "object" && Object.keys(row).sort().join() === "account,generation,space,v" &&
      row.v === 1 && row.space === space && row.account === account && row.generation === assertGeneration(caller.generation);
  } catch { return false; }
}
