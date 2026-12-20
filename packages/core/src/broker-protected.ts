/**
 * Whether a broker connection keeps what it carries on this computer or under TLS (SPEC 13.22). A
 * sealed command such as `mcp-change` carries secrets in its body, so both the agent that serves it
 * and the caller that sends it use this before the body moves.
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
