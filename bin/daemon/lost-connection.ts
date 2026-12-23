/** Why a hosted Manager lost its connection to its space. */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ManagerConnection } from "./protocol.js";
import { DESKTOP_FEED } from "./desktop-latest.js";

const LOOKUP_MS = 3000;
const FEED_HOST = new URL(DESKTOP_FEED).hostname;
// A system lookup that outlives LOOKUP_MS still holds a libuv worker thread until it returns, so a
// host never has more than one in flight. Later checks wait on the same one.
const pending = new Map<string, Promise<unknown>>();

/** If all broker names fail, use the desktop release feed as a second DNS observation within the same budget. */
export async function lostConnection(servers: string, resolve: (host: string) => Promise<unknown> = lookup): Promise<ManagerConnection> {
  const deadline = performance.now() + LOOKUP_MS;
  const hosts = [...new Set(servers.split(",").map((server) => new URL(server.trim()).hostname.replace(/^\[(.*)\]$/, "$1")))];
  const address = hosts.find((host) => isIP(host) !== 0);
  if (address !== undefined) return { state: "unreachable", reason: `${address} is not answering` };
  const failures = await Promise.all(hosts.map(host => lookupFailure(host, resolve, deadline)));
  const found = hosts.find((_, i) => failures[i] === undefined);
  if (found !== undefined) return { state: "unreachable", reason: `${found} is not answering` };
  const reason = `this computer cannot look up ${hosts[0]}${failures[0] ? ` (${failures[0]})` : ""}`;
  if (!hosts.some(host => host.toLowerCase().replace(/\.$/, "") === FEED_HOST)
    && await lookupFailure(FEED_HOST, resolve, deadline) === undefined) return { state: "unreachable", reason };
  return { state: "offline", reason };
}

/** Undefined when `host` looks up; otherwise the failure's code, or "" when it has none. */
async function lookupFailure(host: string, resolve: (host: string) => Promise<unknown>, deadline: number): Promise<string | undefined> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) return "ETIMEOUT";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.get(host) ?? (() => {
        const attempt = resolve(host).finally(() => pending.delete(host));
        pending.set(host, attempt);
        return attempt;
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("lookup did not finish"), { code: "ETIMEOUT" })), remaining); }),
    ]);
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "";
  } finally {
    if (timer) clearTimeout(timer);
  }
}
