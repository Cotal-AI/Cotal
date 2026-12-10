import { credsAuthenticator, tokenAuthenticator, wsconnect } from "@nats-io/nats-core";
import { openBrowserEndpointCaller } from "@cotal-ai/core/browser-control";

export async function openWithDefaultInbox(cfg, { options, auth }, contracts) {
  const nc = await wsconnect({ servers: cfg.wsServers, name: options.listing.connId,
    authenticator: [credsAuthenticator(new TextEncoder().encode(cfg.sentinelCreds)), tokenAuthenticator(auth)], maxReconnectAttempts: 0 });
  try {
    const status = nc.status();
    const violation = (async () => {
      for await (const event of status) {
        const error = event.error;
        if (event.type === "error" && error?.operation === "subscription") return error.subject;
      }
    })();
    const opened = await openBrowserEndpointCaller({ ...options, nc, contracts, deadlineMs: 2000 }).then(() => true, () => false);
    await nc.flush();
    return { opened, violation: await Promise.race([violation, new Promise(resolve => setTimeout(resolve, 250))]) };
  } finally { await nc.close(); }
}
