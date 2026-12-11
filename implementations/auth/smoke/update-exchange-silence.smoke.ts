/**
 * Which failed continuity exchanges count as "no answer". A no-answer failure lets `cotal update` leave a
 * hosted Manager unread and go on; everything else is an answer and keeps its own handling. Only a typed
 * no-response counts: no headers before the deadline, a refused, reset or unreachable connection, or the
 * sign-in service's own request timeout. Any status, a body that stalls after its headers, a TLS failure,
 * and a refusal that wraps a no-answer error are answers.
 *
 * Every cell runs `postRemoteExchange` inside the updater's retry scope against loopback servers. The
 * three cells that run the whole 120-second budget take about six minutes together; the sign-in cells use
 * the documented COTAL_IDP_TIMEOUT_MS. The sign-in token is a fixed fake with a far expiry; cells report
 * booleans and statuses, never a token.
 *
 * Run: pnpm smoke:update-exchange-silence:auth  (needs openssl on PATH for the TLS cell)
 */
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { credentialFailure } from "@cotal-ai/workspace";
import { postRemoteExchange, unansweredUpdateExchange } from "../src/remote-exchange.js";
import { withRemoteExchangeRetry } from "../src/session-context.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "update-silence-"));
process.env.COTAL_IDP_TIMEOUT_MS = "1500";

const fakeJwt = (): string => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`;
};
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
async function listen(handler: Handler): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createHttpServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
/** A sign-in service that answers every token read. */
const idp = await listen((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ token: fakeJwt() })); });

async function exchange(url: string, idpUrl = idp.url): Promise<{ tag: string | undefined; error: unknown; ms: number }> {
  const started = Date.now();
  try {
    await withRemoteExchangeRetry(() => postRemoteExchange({ space: "silence", actor: "cli" } as never, `${url}/exchange`, idpUrl, "fixture-session"));
    return { tag: undefined, error: undefined, ms: Date.now() - started };
  } catch (error) {
    return { tag: unansweredUpdateExchange(error), error, ms: Date.now() - started };
  }
}
const evidence = (r: { tag: string | undefined; error: unknown; ms: number }) => ({ tag: r.tag ?? null, ms: r.ms, code: (r.error as { code?: unknown })?.code ?? null });

try {
  // (a) A server that answers 503 for the whole budget answered: it is an outage, not silence.
  {
    const host = await listen((_req, res) => { res.writeHead(503).end("restarting"); });
    const r = await exchange(host.url);
    check("(a) persistent 503: not counted as no answer", r.tag === undefined, evidence(r));
    await host.close();
  }
  // (b) A server that takes the request and never writes headers gave no answer.
  {
    const host = await listen(() => { /* never answers */ });
    const r = await exchange(host.url);
    check("(b) no headers before the deadline: counted as no answer, at the exchange address", r.tag === `${host.url}/exchange`, evidence(r));
    await host.close();
  }
  // (c) Headers then a stalled body: the server answered.
  {
    const host = await listen((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); });
    const r = await exchange(host.url);
    check("(c) a 200 whose body stalls after its headers: not counted as no answer", r.tag === undefined, evidence(r));
    await host.close();
  }
  // (d) A TLS failure is a configuration problem, not silence.
  {
    const pki = join(root, "pki");
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${pki}.key`, "-out", `${pki}.crt`, "-days", "1", "-subj", "/CN=localhost"], { encoding: "utf8" });
    if (made.status !== 0) check("(d) TLS refusal: openssl made a certificate", false, made.stderr.slice(-400));
    else {
      const server = createHttpsServer({ key: readFileSync(`${pki}.key`), cert: readFileSync(`${pki}.crt`) }, (_req, res) => { res.end("{}"); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const r = await exchange(`https://127.0.0.1:${(server.address() as AddressInfo).port}`);
      check("(d) an untrusted TLS certificate: not counted as no answer", r.tag === undefined, evidence(r));
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
  // (e) A refused connection gave no answer.
  {
    const probe = createNetServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const r = await exchange(`http://127.0.0.1:${port}`);
    check("(e) a refused connection: counted as no answer", r.tag === `http://127.0.0.1:${port}/exchange`, evidence(r));
  }
  // (f) A refusal stays a refusal even when something it wraps was a no-answer failure.
  {
    const host = await listen(() => { /* never answers */ });
    const inner = await exchange(host.url);
    await host.close();
    const refusal = Object.assign(credentialFailure("refused", "the exchange refused this actor"), { cause: inner.error });
    check("(f) a refusal wrapping a no-answer failure: not counted as no answer", unansweredUpdateExchange(refusal) === undefined, { innerTag: inner.tag ?? null });
    const status = Object.assign(new Error("answered HTTP 403"), { httpStatus: 403, cause: inner.error });
    check("(f) an error carrying a status and wrapping a no-answer failure: not counted as no answer", unansweredUpdateExchange(status) === undefined);
  }
  // (g) The sign-in service: no headers is no answer; a body that stalls after its headers is an answer.
  {
    const host = await listen((_req, res) => { res.setHeader("content-type", "application/json"); res.end("{}"); });
    const silent = await listen(() => { /* never answers */ });
    const r1 = await exchange(host.url, silent.url);
    check("(g) a sign-in service that sends no headers: counted as no answer, at the sign-in address", r1.tag === silent.url, evidence(r1));
    const stalled = await listen((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{\"tok"); });
    const r2 = await exchange(host.url, stalled.url);
    check("(g) a sign-in service whose body stalls after its headers: not counted as no answer", r2.tag === undefined, evidence(r2));
    await Promise.all([host.close(), silent.close(), stalled.close()]);
  }
} finally {
  await idp.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
