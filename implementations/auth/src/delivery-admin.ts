/**
 * How the auth package reaches the delivery daemon's privileged `ctl.delivery-admin` rail: the
 * revoke-time eviction, the barrier evictors and the liveness oracles each open one short-lived,
 * non-participating endpoint per call through {@link withDeliveryAdminEndpoint}, so the credential
 * lifetime and the endpoint options are decided once.
 */
import { CotalEndpoint, mintCreds, newIdentity } from "@cotal-ai/core";
import type { AuthorityClientOpts } from "./authority-client.js";
import { dataAccountAuth, type ServiceKeys } from "./store.js";

/** Request timeout (`15_000` ms) passed to `requestDeliveryAdmin` by `makeDeliveryAdminEvictor`
 *  and `makeDeliveryAdminHolderEvictor`, and combined with one broker-request connect allowance
 *  in `V5-evict`. */
export const DELIVERY_ADMIN_REQUEST_TIMEOUT_MS = 15_000;

/** One delivery-admin call runs a 15 s request inside a short-lived endpoint; 60 s covers
 *  connect, the call and teardown with margin, and bounds a copied credential to a minute where
 *  the `supervisor` default is a standing 24 h. */
const DELIVERY_ADMIN_CRED_TTL_SECONDS = 60;

/** Run `work` on a short-lived, non-participating endpoint holding one `profile` credential minted
 *  from the data account's signing seed. A failed stop never replaces the outcome. */
export async function withDeliveryAdminEndpoint<T>(
  opts: { space: string; server: string; tlsRequired?: boolean; dataAccount: ServiceKeys["dataAccount"]; onConnection?: AuthorityClientOpts["onConnection"] },
  profile: "supervisor" | "endpoint-evictor",
  name: string,
  work: (ep: CotalEndpoint) => Promise<T>,
): Promise<T> {
  const id = newIdentity();
  let ep: CotalEndpoint | undefined;
  try {
    ep = new CotalEndpoint({
      onConnection: (nc) => opts.onConnection?.(nc, `cotal:${name}:${opts.space}`),
      space: opts.space,
      servers: opts.server,
      tls: opts.tlsRequired,
      creds: await mintCreds(dataAccountAuth(opts.space, opts.dataAccount), id, profile, { expiresInSeconds: DELIVERY_ADMIN_CRED_TTL_SECONDS }),
      card: { id: id.id, name, kind: "endpoint" },
      channels: [],
      consume: false,
      watchChannels: false,
      watchPresence: false,
      registerPresence: false,
    });
    ep.on("error", () => {});
    await ep.start();
    return await work(ep);
  } finally {
    await ep?.stop().catch(() => {});
  }
}
