import type { HeldIssuerSession } from "@cotal-ai/core";
import { checkedEndpointAuthority } from "./checked-endpoint-authority.js";
import { checkedEndpointCallerAuthority } from "./checked-endpoint-caller.js";
import { checkedClaimHistory, checkedEndpointClaims } from "./checked-endpoint-claims.js";
import { serveCheckedEndpointIngress } from "./checked-endpoint-ingress.js";
import { checkedEndpointRegistration } from "./checked-endpoint-registration.js";
import type { ConnectReader } from "./connect-reader.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import type { OpenAuthAuthorityPlaneOptions } from "./service.js";
import type { ServiceHostOperations } from "./service-host-ops.js";

export async function openCheckedEndpointIngress(
  opts: Pick<OpenAuthAuthorityPlaneOptions, "space" | "dir" | "dataAccount" | "checkedEndpointIngress" | "log" | "probeServiceHost">,
  { registry, reader, issuer, engine, readContractArtifact, refuseIfFenced, unwind }: {
    registry: LifecycleRegistry;
    reader: () => ConnectReader;
    issuer: HeldIssuerSession;
    engine: ServiceHostOperations;
    readContractArtifact(digest: string, label?: string): Promise<unknown>;
    refuseIfFenced(): void;
    unwind: (() => Promise<unknown>)[];
  },
) {
  const { checkedEndpointIngress: config, space, dir, dataAccount: { pub: account }, log } = opts;
  if (!config) return undefined;
  const transport = await config.open();
  unwind.push(async () => { await Promise.allSettled([transport.requests.close(), transport.replies.close()]); });
  const history = checkedClaimHistory(transport.claims, space, config.claimHistory);
  await history();
  const claims = checkedEndpointClaims(transport.claims, config.claimHistory.bucket, history);
  const readers = { registry, reader };
  const callers = checkedEndpointCallerAuthority({ ...readers, space, account, dir,
    issuer, serverIdFor: config.serverIdFor, assertOpen: refuseIfFenced });
  const registration = checkedEndpointRegistration({ ...readers, engine, readArtifact: readContractArtifact });
  const checkedEndpoint = checkedEndpointAuthority({ registry, dir, account, now: Date.now, callers, registration, claims,
    ...(opts.probeServiceHost?.admitLedgerRead ? { onRead: opts.probeServiceHost.admitLedgerRead } : {}) });
  const ingress = await serveCheckedEndpointIngress(space, account, config, callers, checkedEndpoint, transport, log);
  unwind.push(ingress.close);
  return { checkedEndpoint, checkedEndpointReady: ingress.ready };
}
