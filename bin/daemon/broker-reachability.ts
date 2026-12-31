import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { slowConnectWithin } from "@cotal-ai/core";

export const BROKER_PROBE_MS = 3000;
const NETWORK_FAILURE = /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ENOTFOUND|EAI_AGAIN)$/;
const networkFailure = (error: NodeJS.ErrnoException) => NETWORK_FAILURE.test(error.code ?? "");
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

// A response or an indeterminate failure leaves continuity pending. A candidate may have
// broken its own dial, so its reported error alone cannot establish that the network is down.
export async function brokerUnavailable(servers: string, tlsRequired: boolean): Promise<boolean> {
  // A direct probe cannot establish whether the Manager's proxy route works. Do not use the
  // proxy here: the probe must not send proxy credentials or follow a redirect.
  if (PROXY_ENV.some(key => process.env[key])) return false;
  const results = await Promise.all(servers.split(",").map(async raw => {
    try {
      const address = raw.trim();
      const url = new URL(address.includes("://") ? address : `nats://${address}`);
      if (!url.hostname) return false;
      url.username = ""; url.password = ""; url.search = ""; url.hash = "";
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
    const address = { host, port, ...slowConnectWithin(BROKER_PROBE_MS) };
    const socket = tls ? tlsConnect({ ...address, servername: isIP(host) ? undefined : host }) : createConnection(address);
    let connected = false;
    const finish = (down: boolean) => { clearTimeout(timer); resolve(down); socket.destroy(); };
    const timer = setTimeout(() => finish(!connected), BROKER_PROBE_MS);
    socket.once("connect", () => { connected = true; });
    // INFO proves the broker is up. Other bytes are indeterminate, not proof it is down.
    socket.once("data", () => finish(false));
    socket.on("secureConnect", () => finish(false));
    socket.on("end", () => finish(false));
    socket.on("error", error => finish(!connected && networkFailure(error)));
  });
}

/** Ask the recorded path to upgrade, without query parameters, credentials, or redirects. */
function webSocketUnavailable(url: URL): Promise<boolean> {
  const secure = url.protocol === "wss:";
  url.protocol = secure ? "https:" : "http:";
  return new Promise(resolve => {
    const request = (secure ? httpsRequest : httpRequest)(url, { agent: false, ...slowConnectWithin(BROKER_PROBE_MS), headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"),
    } });
    let connected = false;
    const finish = (down: boolean) => { clearTimeout(timer); resolve(down); request.destroy(); };
    const timer = setTimeout(() => finish(!connected), BROKER_PROBE_MS);
    request.on("socket", socket => socket.once("connect", () => { connected = true; }));
    request.on("upgrade", (_response, socket) => { socket.destroy(); finish(false); });
    request.on("response", response => { response.destroy(); finish(false); });
    request.on("error", error => finish(!connected && networkFailure(error)));
    request.end();
  });
}
