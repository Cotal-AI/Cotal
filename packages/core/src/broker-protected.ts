/**
 * Whether a broker connection keeps what it carries on this computer or under TLS (SPEC 13.22). A
 * sealed command such as `mcp-change` carries secrets in its body, so both the agent that serves it
 * and the caller that sends it check the live connection before the body moves. The configured list
 * is not enough: NATS adds the cluster's advertised addresses to the reconnect pool, so the server a
 * connection uses now can be one nobody configured. This protects each hop to the broker; the broker
 * itself sees the body.
 */
import { isIP } from "node:net";

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** Whether a broker connection protects what it carries: it requires TLS, or every server it may dial
 *  is a loopback address, so the traffic never leaves this computer. A `wss://` or `tls://` server is TLS.
 *  Plaintext to any other address is not protected. A server list that does not parse is not protected. */
export function protectedBroker(servers: string, tls: boolean): boolean {
  if (tls) return true;
  const list = servers.split(",").map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return false;
  return list.every((entry) => {
    let url: URL;
    try {
      url = new URL(entry.includes("://") ? entry : `nats://${entry}`);
    } catch {
      return false;
    }
    if (url.protocol === "wss:" || url.protocol === "tls:") return true;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (LOOPBACK_NAMES.has(host)) return true;
    return isIP(host) === 4 && host.startsWith("127.");
  });
}

/** What a live connection says about itself: the server it is connected to now, and that server's
 *  INFO. The NATS transport refuses a plaintext socket to a server that requires TLS. */
export interface LiveConnection {
  getServer(): string;
  readonly info?: { readonly tls_required?: boolean } | undefined;
}

/** Whether the live connection protects what it carries now: the server it uses requires TLS, or it
 *  is a loopback address. Anything that cannot be read is not protected. */
export function protectedConnection(nc: LiveConnection | undefined): boolean {
  if (!nc) return false;
  if (nc.info?.tls_required === true) return true;
  let server: string;
  try { server = nc.getServer(); } catch { return false; }
  return typeof server === "string" && server !== "" && protectedBroker(server, false) && !/^(?:wss|tls):/i.test(server);
}
