import { assertInboxConnId, ensureTransferStore, EpEnvelopeError, objectStoreStream, transferBucket, TransferStoreConfigurationError } from "@cotal-ai/core";
import { openAuthorityClient, type AuthorityClientOpts } from "./authority-client.js";

const BROKER_TIMEOUT_MS = 2_000;

export function managerTransferUnavailable(): EpEnvelopeError {
  return new EpEnvelopeError("unavailable", "The Manager's transfer store could not be verified. Check the broker and retry.", undefined, "not-executed");
}

export function managerTransferStoreGrants(space: string, instanceId: string, id: string, create: boolean) {
  const stream = objectStoreStream(transferBucket(space, instanceId));
  return { publish: [`$JS.API.STREAM.INFO.${stream}`, ...(create ? [`$JS.API.STREAM.CREATE.${stream}`] : [])], subscribe: [`_INBOX_${assertInboxConnId(id)}.>`] };
}

export async function provisionManagerTransferStore(
  opts: Pick<AuthorityClientOpts, "server" | "space" | "dataAccount" | "log" | "onConnection">,
  instanceId: string,
  beforeCreate?: () => Promise<void>,
): Promise<void> {
  const stream = objectStoreStream(transferBucket(opts.space, instanceId));
  try {
    const client = await openAuthorityClient({
      server: opts.server, space: opts.space, dataAccount: opts.dataAccount, log: opts.log, onConnection: opts.onConnection,
      label: `cotal:transfer-store-create:${opts.space}`, noReconnect: true, connectTimeoutMs: BROKER_TIMEOUT_MS,
      grants: id => managerTransferStoreGrants(opts.space, instanceId, id, Boolean(beforeCreate)),
    });
    try { await ensureTransferStore(client.nc, opts.space, instanceId, { timeoutMs: BROKER_TIMEOUT_MS, beforeCreate: beforeCreate ?? (async () => {
      throw new EpEnvelopeError("failed-precondition", "The transfer store has not been prepared. Restart the Manager so it can activate again.", undefined, "not-executed");
    }) }); }
    finally { await client.close(); }
  } catch (error) {
    if (error instanceof EpEnvelopeError) throw error;
    if (error instanceof TransferStoreConfigurationError) {
      opts.log(`transfer store ${stream}: ${error.cause instanceof Error ? error.cause.message : error.message}`);
      throw new EpEnvelopeError("failed-precondition", error.message, undefined, "not-executed");
    }
    opts.log(`transfer store ${stream}: verification unavailable (${error instanceof Error ? error.message : String(error)})`);
    throw managerTransferUnavailable();
  }
}
