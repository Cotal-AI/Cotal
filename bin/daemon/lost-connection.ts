/** Why a hosted Manager lost its connection to its space. */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { ManagerConnection } from "./protocol.js";

const LOOKUP_MS = 3000;
// A system lookup that outlives LOOKUP_MS still holds a libuv worker thread until it returns, so a
// host never has more than one in flight. Later checks wait on the same one.
const pending = new Map<string, Promise<unknown>>();

/** Whether this computer has a network interface that could reach anything: one that is not
 *  internal and holds an address. Read from the interface table, so it sends nothing anywhere. */
export function hasUsableNetwork(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): boolean {
  return Object.values(interfaces).some((addresses) => addresses?.some((address) => !address.internal));
}

/** Say why the brokers in `servers` (one URL, or a comma-separated list) cannot be reached. A
 *  computer with no usable network interface is offline. Otherwise the space is unreachable, whether
 *  a broker's name does not resolve, does not answer, or is an address: one host's lookup is no
 *  evidence about the rest of the network, and nothing outside the space's own hosts is asked. */
export async function lostConnection(
  servers: string,
  resolve: (host: string) => Promise<unknown> = lookup,
  networkUsable: () => boolean = hasUsableNetwork,
): Promise<ManagerConnection> {
  const hosts = [...new Set(servers.split(",").map((server) => new URL(server.trim()).hostname.replace(/^\[(.*)\]$/, "$1")))];
  if (!networkUsable()) return { state: "offline", reason: "this computer has no network connection" };
  const address = hosts.find((host) => isIP(host) !== 0);
  if (address !== undefined) return { state: "unreachable", reason: `${address} is not answering` };
  const failures = await Promise.all(hosts.map((host) => lookupFailure(host, resolve)));
  const found = hosts.find((_, i) => failures[i] === undefined);
  if (found !== undefined) return { state: "unreachable", reason: `${found} is not answering` };
  return { state: "unreachable", reason: `${hosts[0]} did not resolve${failures[0] ? ` (${failures[0]})` : ""}` };
}

/** Undefined when `host` looks up; otherwise the failure's code, or "" when it has none. */
async function lookupFailure(host: string, resolve: (host: string) => Promise<unknown>): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.get(host) ?? (() => {
        const attempt = resolve(host).finally(() => pending.delete(host));
        pending.set(host, attempt);
        return attempt;
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("lookup did not finish"), { code: "ETIMEOUT" })), LOOKUP_MS); }),
    ]);
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "";
  } finally {
    if (timer) clearTimeout(timer);
  }
}
