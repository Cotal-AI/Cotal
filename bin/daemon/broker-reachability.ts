import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

const PROBE_MS = 3000;
const NETWORK_FAILURE = /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ENOTFOUND|EAI_AGAIN)$/;
const networkFailure = (error: NodeJS.ErrnoException) => NETWORK_FAILURE.test(error.code ?? "");

// A response or an indeterminate failure leaves continuity pending. A candidate may have
// broken its own dial, so its reported error alone cannot establish that the network is down.
export async function brokerUnavailable(servers: string, tlsRequired: boolean): Promise<boolean> {
  const results = await Promise.all(servers.split(",").map(async raw => {
    try {
      const address = raw.trim();
      const url = new URL(address.includes("://") ? address : `nats://${address}`);
      if (!url.hostname || url.username || url.password || url.search || url.hash) return false;
      if (url.protocol === "wss:" || url.protocol === "ws:") return (!tlsRequired || url.protocol === "wss:") && await webSocketUnavailable(url);
      if (url.protocol !== "nats:" && url.protocol !== "tls:") return false;
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      const port = Number(url.port || 4222);
      const plain = tcpUnavailable(host, port, false);
      return tlsRequired || url.protocol === "tls:" ? (await Promise.all([plain, tcpUnavailable(host, port, true)])).every(Boolean) : await plain;
    } catch { return false; }
  }));
  return results.every(Boolean);
}

/** Read the unsolicited NATS greeting, never a CONNECT frame. Also try TLS-first when required. */
function tcpUnavailable(host: string, port: number, tls: boolean): Promise<boolean> {
  return new Promise(resolve => {
    const socket = tls ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host }) : createConnection({ host, port });
    const finish = (down: boolean) => { clearTimeout(timer); resolve(down); socket.destroy(); };
    const timer = setTimeout(() => finish(true), PROBE_MS);
    // INFO proves the broker is up. Other bytes are indeterminate, not proof it is down.
    socket.once("data", () => finish(false));
    socket.on("secureConnect", () => finish(false));
    socket.on("end", () => finish(true));
    socket.on("error", error => finish(networkFailure(error)));
  });
}

/** Ask the recorded path to upgrade, without cookies, authorization, redirects, or NATS CONNECT. */
function webSocketUnavailable(url: URL): Promise<boolean> {
  const secure = url.protocol === "wss:";
  url.protocol = secure ? "https:" : "http:";
  return new Promise(resolve => {
    const request = (secure ? httpsRequest : httpRequest)(url, { agent: false, headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"),
    } });
    const finish = (down: boolean) => { clearTimeout(timer); resolve(down); request.destroy(); };
    const timer = setTimeout(() => finish(true), PROBE_MS);
    request.on("upgrade", (_response, socket) => { socket.destroy(); finish(false); });
    request.on("response", response => { response.destroy(); finish(false); });
    request.on("error", error => finish(networkFailure(error)));
    request.end();
  });
}
