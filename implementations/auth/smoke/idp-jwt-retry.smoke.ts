/** Real HTTP proof reads: one advertised 429 retry shares the original timeout and cancellation.
 * No exchange or manager mutation is represented by this fixture. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError } from "@cotal-ai/core";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { cotalAuthProvider, fetchIdpJwt, IdpLoginCancelled, IdpRateLimitedError, IdpSessionRejectedError, IdpUnreachableError, saveIdpSession } from "@cotal-ai/auth";
import { homeCotalDir, recordMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
privateUserHome();

const { check, finish } = createSuite();
const priorTimeout = process.env.COTAL_IDP_TIMEOUT_MS;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: "fixture", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.fixture`;
const send = (res: ServerResponse, status: number, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(status === 200 ? { token: jwt } : { error: "test-local refusal" }));
};
async function fixture(run: (url: string, times: number[]) => Promise<void>, response: (res: ServerResponse, count: number) => void, timeout = 5000) {
  process.env.COTAL_IDP_TIMEOUT_MS = String(timeout);
  const times: number[] = [];
  const server = createServer((_req, res) => { times.push(Date.now()); response(res, times.length); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test IdP did not bind");
  try { await run(`http://127.0.0.1:${address.port}/api/auth`, times); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}
async function failure(work: Promise<unknown>): Promise<unknown> {
  try { await work; return undefined; } catch (e) { return e; }
}
try {
  for (const [label, headers, minimum] of [
    ["standard seconds", { "retry-after": "1" }, 1000],
    ["native seconds", { "x-retry-after": "1" }, 1000],
    ["later of both", { "retry-after": "1", "x-retry-after": "2" }, 2000],
    ["valid native despite malformed standard", { "retry-after": "bad", "x-retry-after": "1" }, 1000],
    ["zero is bounded", { "x-retry-after": "0" }, 1000],
  ] as const) {
    await fixture(async (url, times) => {
      check(`${label}: the proof succeeds`, await fetchIdpJwt(url, label) === jwt);
      check(`${label}: exactly one retry`, times.length === 2, times.length);
      check(`${label}: no early retry`, times[1]! - times[0]! >= minimum - 40, times);
      check(`${label}: the successful proof is held`, await fetchIdpJwt(url, label) === jwt && times.length === 2);
    }, (res, count) => send(res, count === 1 ? 429 : 200, count === 1 ? headers : {}));
  }
  let advertised = 0;
  await fixture(async (url, times) => {
    check("HTTP date succeeds", await fetchIdpJwt(url, "date") === jwt);
    check("HTTP date waits until the advertised instant", times.length === 2 && times[1]! >= advertised - 40, times);
  }, (res, count) => {
    advertised ||= Math.ceil((Date.now() + 1500) / 1000) * 1000;
    send(res, count === 1 ? 429 : 200, count === 1 ? { "retry-after": new Date(advertised).toUTCString() } : {});
  });
  for (const [label, headers, seconds] of [
    ["missing hint", {}, undefined],
    ["malformed hints", { "retry-after": "bad", "x-retry-after": "soon" }, undefined],
    ["negative native hint", { "x-retry-after": "-1" }, undefined],
    ["nonfinite native hint", { "x-retry-after": "9".repeat(400) }, undefined],
    ["outside budget", { "x-retry-after": "30" }, 30],
    ["standard outside budget", { "retry-after": "30" }, 30],
    ["later terminal hint", { "retry-after": "40", "x-retry-after": "30" }, 40],
    ["valid terminal native", { "retry-after": "bad", "x-retry-after": "30" }, 30],
  ] as const) {
    await fixture(async (url, times) => {
      const error = await failure(fetchIdpJwt(url, label));
      check(`${label}: keeps the HTTP refusal`, error instanceof Error && error.message.includes("HTTP 429"), String(error));
      check(`${label}: public typed status`, error instanceof IdpRateLimitedError && error.status === 429, error);
      check(`${label}: provider delay only`, error instanceof IdpRateLimitedError && error.retryAfterSeconds === seconds, error);
      check(`${label}: no speculative retry`, times.length === 1, times.length);
    }, (res) => send(res, 429, headers), 1200);
  }
  for (const [label, headers] of [
    ["zero terminal hint", { "retry-after": "0" }],
    ["past terminal date", { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }],
  ] as const) {
    await fixture(async (url, times) => {
      const error = await failure(fetchIdpJwt(url, label));
      check(`${label}: no invented retry floor`, error instanceof IdpRateLimitedError && error.status === 429 && error.retryAfterSeconds === 0, error);
      check(`${label}: wait does not fit`, times.length === 1, times.length);
    }, (res) => send(res, 429, headers), 500);
  }
  let terminalDate = 0;
  await fixture(async (url, times) => {
    const before = Date.now();
    const error = await failure(fetchIdpJwt(url, "terminal date"));
    const after = Date.now();
    check("terminal date: typed status", error instanceof IdpRateLimitedError && error.status === 429, error);
    check("terminal date: minimum remaining seconds", error instanceof IdpRateLimitedError && typeof error.retryAfterSeconds === "number" && error.retryAfterSeconds >= (terminalDate - after) / 1000 && error.retryAfterSeconds <= (terminalDate - before) / 1000, error);
    check("terminal date: no over-budget retry", times.length === 1, times.length);
  }, (res) => {
    terminalDate = Math.ceil((Date.now() + 30_000) / 1000) * 1000;
    send(res, 429, { "retry-after": new Date(terminalDate).toUTCString(), "x-retry-after": "2" });
  }, 1200);
  for (const status of [401, 403, 503]) {
    await fixture(async (url, times) => {
      const error = await failure(fetchIdpJwt(url, String(status)));
      check(`${status}: remains a refusal`, error instanceof Error);
      check(`${status}: not a rate limit`, !(error instanceof IdpRateLimitedError));
      if (status === 401) check("401: the provider distinguishes a rejected session from a missing one", error instanceof IdpSessionRejectedError && error.code === "session-rejected");
      check(`${status}: never retried`, times.length === 1, times.length);
    }, (res) => send(res, status, { "retry-after": "1" }));
  }
  await fixture(async (url, times) => {
    const error = await failure(fetchIdpJwt(url, "repeated"));
    check("repeated 429 remains a refusal", error instanceof Error && error.message.includes("HTTP 429"));
    check("repeated 429 uses final response timing", error instanceof IdpRateLimitedError && error.status === 429 && error.retryAfterSeconds === 30, error);
    check("repeated 429 stops after two requests", times.length === 2, times.length);
    check("a failed proof is not held", await fetchIdpJwt(url, "repeated") === jwt && times.length === 3);
  }, (res, count) => send(res, count <= 2 ? 429 : 200, { "x-retry-after": count === 1 ? "1" : "30" }));
  await fixture(async (url, times) => {
    const errors = await Promise.all(Array.from({ length: 8 }, () => failure(fetchIdpJwt(url, "shared refusal"))));
    check("concurrent refusal: same typed failure", errors[0] instanceof IdpRateLimitedError && errors.every((error) => error === errors[0]), errors);
    check("concurrent refusal: no invented hint on final response", errors[0] instanceof IdpRateLimitedError && errors[0].retryAfterSeconds === undefined, errors[0]);
    check("concurrent refusal: one shared retry", times.length === 2, times.length);
    check("concurrent refusal: failure is not cached", await fetchIdpJwt(url, "shared refusal") === jwt && times.length === 3);
  }, (res, count) => send(res, count <= 2 ? 429 : 200, count === 1 ? { "x-retry-after": "1" } : {}));
  await fixture(async (url, times) => {
    const controller = new AbortController();
    const pending = failure(fetchIdpJwt(url, "cancel", controller.signal));
    await pause(120); controller.abort();
    check("cancel during advertised wait stays caller cancellation", await pending instanceof IdpLoginCancelled);
    await pause(1050);
    check("cancelled wait never retries later", times.length === 1, times.length);
  }, (res) => send(res, 429, { "x-retry-after": "1" }));
  for (const body of [false, true]) {
    await fixture(async (url, times) => {
      const start = Date.now();
      const error = await failure(fetchIdpJwt(url, body ? "body" : "headers"));
      const elapsed = Date.now() - start;
      check(`${body ? "body" : "headers"}: retry shares one timeout`, elapsed >= 1200 && elapsed < 2500, elapsed);
      check(`${body ? "body" : "headers"}: timeout is not caller cancellation`, error instanceof IdpUnreachableError && !(error instanceof IdpLoginCancelled), String(error));
      check(`${body ? "body" : "headers"}: proof outage carries a retry remedy`, error instanceof IdpUnreachableError &&
        error.code === "unavailable" && error.remedy.includes("reach the identity provider") && error.remedy.includes("retry the original command"));
      check(`${body ? "body" : "headers"}: exactly two requests`, times.length === 2, times.length);
    }, (res, count) => {
      if (count === 1) send(res, 429, { "x-retry-after": "1" });
      else if (body) { res.writeHead(200, { "content-type": "application/json" }); res.flushHeaders(); }
    }, 1400);
  }
  await fixture(async (url, times) => {
    const values = await Promise.all(Array.from({ length: 8 }, () => fetchIdpJwt(url, "shared")));
    check("concurrent uncancelled callers share the retry", values.every((value) => value === jwt) && times.length === 2, times.length);
  }, (res, count) => send(res, count === 1 ? 429 : 200, { "x-retry-after": "1" }));
} catch (e) {
  check("HTTP proof fixture completes", false, String(e));
} finally {
  if (priorTimeout === undefined) delete process.env.COTAL_IDP_TIMEOUT_MS;
  else process.env.COTAL_IDP_TIMEOUT_MS = priorTimeout;
}

const previousHome = process.env.COTAL_HOME;
const home = mkdtempSync(join(tmpdir(), "reply-codes-"));
process.env.COTAL_HOME = home;
process.env.COTAL_IDP_TIMEOUT_MS = "8000";
let idpMode: "deny" | "token" | "slow" = "deny";
const proofReads = new Map<string | undefined, number>();
let authorityStatus = 429;
const idpServer = createServer((req, res) => {
  proofReads.set(req.headers.authorization, (proofReads.get(req.headers.authorization) ?? 0) + 1);
  if (idpMode === "deny") {
    res.writeHead(429, { "retry-after": "0" }).end("plain");
    return;
  }
  const answer = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: jwt }));
  if (idpMode === "slow") setTimeout(answer, 32_000).unref();
  else answer();
});
const authority = createServer((_req, res) => {
  res.writeHead(authorityStatus, { "content-type": "application/json", ...(authorityStatus === 429 ? { "retry-after": "2" } : {}) });
  res.end(JSON.stringify({ error: authorityStatus === 429 ? "too many requests" : "not implemented" }));
});
const wireCode = (error: unknown): string => error instanceof EpEnvelopeError ? error.code : "internal";
try {
  await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => authority.listen(0, "127.0.0.1", resolve));
  const idpPort = (idpServer.address() as { port: number }).port;
  const authorityPort = (authority.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${idpPort}`;
  const root = join(home, "project");
  const space = "reply-codes";
  const dir = userAuthStateDir(root, space);
  mkdirSync(dir, { recursive: true });
  const sentinel = join(dir, "sentinel.creds");
  writeFileSync(sentinel, "sentinel\n", { mode: 0o600 });
  const store = workspaceSecretStore(root);
  void store.identity;
  recordMesh({
    space, server: "nats://127.0.0.1:1", root, mode: "user", origin: "manual",
    userAuth: { provider: "cotal", remote: true, idp: { url: `${origin}/api/auth`, issuer: origin, audience: origin }, endpoints: { url: `http://127.0.0.1:${authorityPort}` }, sentinelCredsPath: sentinel },
    ts: new Date().toISOString(),
  });
  saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: "fixture-session", expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "person" });
  const attempt = { v: 1, kind: "manager-run-attempt", space, actor: "cli", instanceId: "instance", managerLifecycleUid: "life", requestId: "request", registrationProof: "proof", accountPublicKey: "account", processEpoch: 1, identities: {}, attempt: { runId: "run-1", takeoverId: "take", epoch: 1, fencingToken: 1, driverId: "driver", mediatorId: "mediator" } };
  const refused = async (request: object) => {
    try {
      await cotalAuthProvider.requestRemoteRunAttempt!({ store, dir, request: request as never });
      return undefined;
    } catch (error) { return error; }
  };
  const rate = await refused(attempt);
  check("an identity-provider HTTP 429 keeps main's code", rate instanceof IdpRateLimitedError && wireCode(rate) === "internal", String(rate));
  idpMode = "token";
  for (const [label, status, request] of [
    ["an authority HTTP 429", 429, attempt],
    ["an authority HTTP 501", 501, attempt],
    ["an authority HTTP 429 on a read", 429, { ...attempt, attempt: undefined, operator: { id: "op", takeoverId: "take", runId: "run-1" } }],
    ["an authority HTTP 501 on a read", 501, { ...attempt, attempt: undefined, operator: { id: "op", takeoverId: "take", runId: "run-1" } }],
  ] as const) {
    authorityStatus = status;
    const error = await refused(request);
    check(`${label} keeps main's code`, wireCode(error) === "internal" && (error as { status?: number }).status === status, String(error));
  }

  // Every proof answers after 32 s here, with no COTAL_IDP_TIMEOUT_MS set: past the ordinary 30 s and within a start's 50 s.
  delete process.env.COTAL_IDP_TIMEOUT_MS;
  idpMode = "slow";
  authorityStatus = 501;
  const signIn = (session: string) => saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: session, expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "person" });
  const authorityCall = (operation: string, starting?: boolean) => failure(cotalAuthProvider.managerServiceAuthority!({ store, dir, request: { space, operation } as never, starting }));
  const maintenanceCall = (starting?: boolean) => failure(cotalAuthProvider.maintainRemoteManager!({ store, dir, request: { space, operation: "evict-family-principal" } as never, starting }));
  // Each group signs in as its own session, so only the calls inside one group can share a proof read.
  const groups: [name: string, reaches: boolean, calls: (() => Promise<unknown>)[]][] = [
    ["a start's prepare", true, [() => authorityCall("prepare", true)]],
    ["a start's activate", true, [() => authorityCall("activate", true)]],
    ["a start's maintenance", true, [() => maintenanceCall(true)]],
    ["a renewal", false, [() => authorityCall("renew")]],
    ["the running Manager's maintenance", false, [() => maintenanceCall()]],
    ["a renewal that joins a start's proof read", true, [() => authorityCall("prepare", true), () => authorityCall("renew")]],
    ["a start that joins a renewal's proof read", false, [() => authorityCall("renew"), () => authorityCall("prepare", true)]],
  ];
  const outcomes: Promise<unknown>[][] = [];
  for (const [name, , calls] of groups) {
    signIn(name.replaceAll(" ", "-"));
    const started = [calls[0]!()];
    for (let i = 0; i < 100 && !proofReads.has(`Bearer ${name.replaceAll(" ", "-")}`); i++) await pause(50);
    for (const call of calls.slice(1)) { started.push(call()); await pause(500); }
    outcomes.push(started);
  }
  for (const [index, [name, reaches]] of groups.entries()) {
    const errors = await Promise.all(outcomes[index]!);
    check(`${name} ${reaches ? "outlasts a 32 s proof and reaches the authority" : "stops at 30 s"}`, errors.every((error) => reaches
      ? (error as { status?: number } | undefined)?.status === 501
      : error instanceof IdpUnreachableError && /timed out after (?:30000|29[89]\d\d)ms/.test(String(error))), errors.map(String));
    check(`${name}: one proof read`, proofReads.get(`Bearer ${name.replaceAll(" ", "-")}`) === 1, proofReads.get(`Bearer ${name.replaceAll(" ", "-")}`));
  }
} catch (error) {
  check("reply codes match main", false, String(error));
} finally {
  idpServer.closeAllConnections();
  authority.closeAllConnections();
  await new Promise<void>((resolve) => idpServer.close(() => resolve()));
  await new Promise<void>((resolve) => authority.close(() => resolve()));
  if (previousHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previousHome;
  if (priorTimeout === undefined) delete process.env.COTAL_IDP_TIMEOUT_MS;
  else process.env.COTAL_IDP_TIMEOUT_MS = priorTimeout;
}
finish();
