import { AUTH_PROVIDER_NAME } from "./store.js";

/** Compose the user bundle the public face serves at /.well-known/cotal-mesh. ONE producer,
 *  exported so the consumer contract (`checkUserBundle` in the CLI) can be asserted against the
 *  real composition rather than a copy. The trust pins ride a `userAuth` arm because that is the
 *  shape the consumer records: registration passes it through `assertUserAuthInfo` and lands it
 *  in the registry entry (plus `remote: true` and the sentinel PATH). `endpoints.url` starts
 *  empty — the daemon finalizes it with {@link finalizeUserBundleEndpoint} after the public
 *  listener binds. */
export function composeUserBundle(args: {
  eventPayloadsWithheld?: boolean;
  space: string;
  server: string;
  idp: { url: string; issuer: string; audience: string };
  sentinelCreds: string;
  /** The deployment's remote agent-provisioning endpoint (U6): where `cotal spawn` POSTs the
   *  login bearer to mint a managed agent in the owner's envelope. Optional — a mesh without one
   *  simply has no self-service remote spawn, and the client refuses with a named message. */
  agentProvisioningUrl?: string;
}): Record<string, unknown> {
  return {
    space: args.space,
    server: args.server,
    tlsRequired: true,
    cloudCapabilities: { conversationResume: { version: 1 } },
    ...(args.eventPayloadsWithheld === true ? { policy: { eventPayloads: "withheld" } } : {}),
    userAuth: {
      // The same provider name the LOCAL arm records — one exported constant rather than a
      // literal repeated here and in provider.ts, so a remote entry cannot come to name a
      // different provider than the one that serves it.
      provider: AUTH_PROVIDER_NAME,
      idp: args.idp,
      endpoints: {
        url: "",
        managerAuthorityUrl: "",
        ...(args.agentProvisioningUrl ? { agentProvisioningUrl: args.agentProvisioningUrl } : {}),
      },
    },
    sentinelCreds: args.sentinelCreds,
  };
}

/** Pin the bundle's exchange endpoint once the public listener is bound (with `--port 0` the
 *  pre-bind port would advertise an address nothing listens on). Mutates `url` IN PLACE rather
 *  than replacing the endpoints object — replacement once silently dropped every sibling field
 *  the composer had set (agentProvisioningUrl). */
export function finalizeUserBundleEndpoint(bundle: Record<string, unknown>, publicUrl: string): void {
  const endpoints = (bundle.userAuth as { endpoints: { url: string; managerAuthorityUrl: string } }).endpoints;
  endpoints.url = publicUrl;
  endpoints.managerAuthorityUrl = `${publicUrl.replace(/\/$/, "")}/manager-service-authority`;
}
