/**
 * Whether a broker connection keeps what it carries on this computer or under TLS (SPEC 13.22). A
 * sealed command such as `mcp-change` carries secrets in its body, so both the agent that serves it
 * and the caller that sends it check the live connection before the body moves. The configured list
 * is not enough: NATS adds the cluster's advertised addresses to the reconnect pool, so the server a
 * connection uses now can be one nobody configured. This protects each hop to the broker; the broker
 * itself sees the body.
 */
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)";
/** An IPv4 literal in 127.0.0.0/8, spelled as `net.isIP` accepts it. The browser entry carries this
 *  module, so it imports no Node built-in. */
const LOOPBACK_V4 = new RegExp(`^127(?:\\.${OCTET}){3}$`);

/** Whether `host`, with or without a port or IPv6 brackets, is a loopback address. */
function loopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_NAMES.has(name) || LOOPBACK_V4.test(name);
}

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
    return loopbackHost(url.hostname);
  });
}

/** What a live connection says about itself: the server it uses now (`host:port`, no scheme), and its
 *  protocol handler, whose transport reports whether the socket it holds is encrypted. */
export interface LiveConnection {
  getServer(): string;
}

/** The live transport's own report: true on a Node `TLSSocket` or an opened `wss` WebSocket. Undefined
 *  when it cannot be read. */
function encrypted(nc: LiveConnection): boolean | undefined {
  try {
    const transport = (nc as { protocol?: { transport?: { isEncrypted?: () => unknown } } }).protocol?.transport;
    if (typeof transport?.isEncrypted !== "function") return undefined;
    const value = transport.isEncrypted();
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the live connection protects what it carries now: its transport reports an encrypted
 *  socket, or the server it uses is a loopback address. INFO and the configured list do not count, and
 *  anything that cannot be read is not protected. */
export function protectedConnection(nc: LiveConnection | undefined): boolean {
  if (!nc) return false;
  if (encrypted(nc) === true) return true;
  let server: string;
  try { server = nc.getServer(); } catch { return false; }
  if (typeof server !== "string" || server === "" || server.includes("/")) return false;
  let url: URL;
  try { url = new URL(`nats://${server}`); } catch { return false; }
  return loopbackHost(url.hostname);
}
