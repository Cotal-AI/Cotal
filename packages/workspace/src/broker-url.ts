import { brokerUrlCredentialProblem, brokerUrlHasUserinfo } from "./broker-display.js";
import { brokerUrlKey, findMesh } from "./mesh-registry.js";
import type { Check } from "./registration-policy.js";

/** Check a broker address before it is probed, printed or persisted. The input may contain a secret,
 *  so refusals name only its source, such as `--server` or a bundle's server. WebSocket paths address
 *  proxy routes. TCP paths, queries and fragments have no broker meaning and are refused. */
export function checkServer(raw: string, what: string): Check<string> {
  const bad = (message: string): Check<never> => ({ ok: false, message: `✗ ${message}`, code: "USAGE_INVALID" });
  if (brokerUrlHasUserinfo(raw)) {
    const { message, remedy } = brokerUrlCredentialProblem(what);
    return { ok: false, message: `✗ ${message}`, code: "USAGE_INVALID", remedy };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad(`${what} is not a valid URL (expected something like nats://127.0.0.1:4222)`);
  }
  if (!["nats:", "tls:", "ws:", "wss:"].includes(u.protocol))
    return bad(`${what} scheme "${u.protocol.replace(":", "")}" is not a broker scheme - use nats://, tls://, ws:// or wss://`);
  if (u.search || u.hash)
    return bad(`${what} must be a bare broker URL - drop its ${u.search ? "query string" : "fragment"}`);
  if (u.pathname && u.pathname !== "/" && u.protocol !== "ws:" && u.protocol !== "wss:")
    return bad(`${what} must be a bare broker URL - drop its path`);
  if (!u.hostname) return bad(`${what} names no host - a broker URL needs one (e.g. nats://127.0.0.1:4222)`);
  return { ok: true, value: raw };
}

/** A dial address that a first local `up` can use without bind or TLS options. Never echo other addresses in startup advice. */
export function firstStartServer(server?: string): string | undefined {
  const port = /^nats:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/i.exec(server ?? "")?.[1];
  return server !== undefined && server === server.trim() && port !== undefined && Number(port) <= 65535 ? server : undefined;
}

/** Required TLS from the flag, the broker URL's scheme, or a matching registration for `space`. */
export function tlsIntent(server: string, tlsFlag: boolean, space?: string): boolean {
  if (tlsFlag || /^(tls|wss):\/\//i.test(server.trim())) return true;
  if (space === undefined) return false;
  const recorded = findMesh(space);
  return recorded?.tlsRequired === true && brokerUrlKey(recorded.server) === brokerUrlKey(server);
}
