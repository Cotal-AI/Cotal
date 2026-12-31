/**
 * `cotal login` client smoke — the device-authorization flow proven against a REAL Better Auth
 * instance (jwt + deviceAuthorization + bearer plugins), end-to-end into the C2a bridge: device
 * sign-in → cached session → fresh IdP JWT over `Authorization: Bearer` → bridge exchange →
 * validated Cotal bearer. Plus the reject matrix a real operator hits: pinned client id, a deny
 * at the verification page, an expired device code, a revoked session (the 401 → "run `cotal
 * login` again" path — the revocation lever this client exists to preserve), and the session
 * cache's hygiene (0600, session token only — never a JWT, version-guarded). The first-enable JWKS
 * check refuses a redirect, and the place it points to gets no request.
 *
 * Deliberately NOT covered live: `slow_down` back-off (+5s per RFC 8628 §3.5) — Better Auth only
 * emits it on a faster-than-interval poll this client never sends; the handling is code-reviewed.
 * Loopback HTTP only; broker-free. Run: pnpm smoke:auth-login
 */
import "@cotal-ai/smoke-kit";
import { exec, execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { checkBusyCatalog } from "./_catalog-busy.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { acquireLock, AGENT_LIFECYCLE_HELD, mintLifecycleUid } from "@cotal-ai/core";
import { exportJWK, generateKeyPair, jwtVerify } from "jose";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins/jwt";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { bearer } from "better-auth/plugins/bearer";
import { toNodeHandler } from "better-auth/node";
import {
  createIdpBridge,
  createUserTokenIssuer,
  deleteIdpSession,
  deleteIdpSpaceCatalog,
  deriveOwnerToken,
  deviceLogin,
  establishIdpSession,
  fetchIdpJwt,
  generateSigningKey,
  IdpDeviceAuthorizationRefusedError,
  isNotCotal,
  IdpLoginCancelled,
  IdpTokenServerError,
  IdpUnreachableError,
  loadIdpSession,
  normalizeIdpUrl,
  prepareIdpSpaceCatalogs,
  pinnedJwksResolver,
  cotalAuthProvider,
  requireIdpSession,
  revokeIdpSession,
  saveIdpSession,
  validateUserToken,
  type DeviceLoginPrompt,
} from "../src/index.js";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
async function rejects(name: string, fn: () => Promise<unknown> | unknown, needle?: string) {
  try { await fn(); check(`${name} (expected rejection)`, false); }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    check(needle && !msg.includes(needle) ? `${name} (wrong reason: ${msg})` : name, !needle || msg.includes(needle));
  }
}

const SPACE = "demo";
const SECRET = "s".repeat(32);
const CLIENT_ID = "cotal-cli";

// ---------- remote enrollment redeem ----------
console.log("A) one-shot remote enrollment client");
{
  let requests = 0;
  let authorization: string | undefined;
  let method: string | undefined;
  const enrollmentHome = mkdtempSync(join(tmpdir(), "cotal-enrollment-home-"));
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = enrollmentHome;
  const enrollment = createServer((req, res) => {
    requests++;
    method = req.method;
    authorization = req.headers.authorization;
    res.setHeader("content-type", "application/json");
    if (req.url === "/redirect") {
      res.statusCode = 302;
      res.setHeader("location", "/fresh");
      return void res.end();
    }
    if (req.url === "/refused") {
      res.statusCode = 404;
      return void res.end(JSON.stringify({ error: "unknown, expired, or already-used enrollment" }));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => enrollment.listen(0, "127.0.0.1", r));
  const enrollmentBase = `http://127.0.0.1:${(enrollment.address() as AddressInfo).port}`;
  saveIdpSession(enrollmentHome, `${enrollmentBase}/idp`, { token: "cached-login", expiresAt: Date.now() / 1000 + 600 });
  await rejects("a cached login conflicts before the one-time enrollment GET", () => cotalAuthProvider.postAgentEnrollment!({ url: `${enrollmentBase}/fresh` }), "refusing before redeeming");
  check("the login conflict made no request", requests === 0);
  deleteIdpSession(enrollmentHome, `${enrollmentBase}/idp`);
  const ok = await cotalAuthProvider.postAgentEnrollment!({ url: `${enrollmentBase}/fresh` });
  check("enrollment redeem GETs once with no Authorization header", requests === 1 && method === "GET" && authorization === undefined && (ok as { ok?: boolean }).ok === true);
  await rejects("an enrollment redirect is refused without following it", () => cotalAuthProvider.postAgentEnrollment!({ url: `${enrollmentBase}/redirect` }), "redirect");
  check("the redirect consumed exactly one request", requests === 2);
  await rejects("all enrollment refusals use the one closed message", () => cotalAuthProvider.postAgentEnrollment!({ url: `${enrollmentBase}/refused` }), "enrollment refused: unknown, expired, or already-used; ask the owner for a fresh one");
  check("the refusal is never retried", requests === 3);
  await rejects("a non-loopback HTTP enrollment is refused before fetch", () => cotalAuthProvider.postAgentEnrollment!({ url: "http://example.com/secret" }), "loopback HTTP literal");
  check("the non-loopback refusal made no request", requests === 3);
  // The class, not one instance: every form a URL parser would rewrite must be refused before fetch.
  const port = (enrollment.address() as AddressInfo).port;
  for (const [label, url, reason] of [
    ["empty userinfo", `http://@127.0.0.1:${port}/fresh`, "must not contain userinfo"],
    ["a bare query marker", `${enrollmentBase}/fresh?`, "must not contain a query"],
    ["a backslash authority", `http:\\\\@127.0.0.1:${port}/fresh`, "must begin with https:// or http:// in lowercase"],
    ["a mixed slash authority", `http:/\\@127.0.0.1:${port}/fresh`, "must begin with https:// or http:// in lowercase"],
    ["an uppercase scheme", `HTTP://127.0.0.1:${port}/fresh`, "must begin with https:// or http:// in lowercase"],
    ["a trailing space", `${enrollmentBase}/fresh `, "must not contain whitespace or control characters"],
    ["an encoded newline", `${enrollmentBase}/fresh%0a`, "must not contain whitespace or control characters"],
    ["a short host form", `http://127.1:${port}/fresh`, "is not in canonical form"],
    ["a dot segment", `http://127.0.0.1:${port}/enroll/../fresh`, "is not in canonical form"],
    ["a default port", "http://127.0.0.1:80/fresh", "is not in canonical form"],
  ] as const) {
    await rejects(`an enrollment URL with ${label} is refused`, () => cotalAuthProvider.postAgentEnrollment!({ url }), reason);
    check(`the ${label} refusal made no request`, requests === 3);
  }
  enrollment.close();
  delete process.env.COTAL_HOME;
  if (priorHome !== undefined) process.env.COTAL_HOME = priorHome;
}

// ---------- remote agent provisioning ----------
console.log("A2) remote agent-provisioning client");
{
  let requests = 0;
  const provisioningHome = mkdtempSync(join(tmpdir(), "cotal-provisioning-home-"));
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = provisioningHome;
  // The path names the status the endpoint answers.
  const provisioning = createServer((req, res) => {
    requests++;
    const status = Number(req.url?.slice(1));
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(status === 200 ? { ok: true } : { error: `fixture_${status}` }));
  });
  await new Promise<void>((r) => provisioning.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(provisioning.address() as AddressInfo).port}`;
  const idpUrl = `${base}/idp`;
  const answer = async (status: number) => {
    try {
      await cotalAuthProvider.postAgentProvisioning!({ url: `${base}/${status}`, idpUrl, actor: "agent" });
      return { code: "resolved", message: "" };
    } catch (e) {
      return { code: (e as { code?: unknown }).code, message: (e as Error).message };
    }
  };
  const signedOut = await answer(403);
  check("no sign-in is signed-out before any request", signedOut.code === "signed-out" && requests === 0 && signedOut.message.includes("cotal login --idp"));
  saveIdpSession(provisioningHome, idpUrl, { token: "cached-login", expiresAt: Date.now() / 1000 + 600 });
  const expired = await answer(401);
  // The endpoint is the deployment's, and nothing pins what its refusal left behind.
  check("an endpoint 401 carries no code and names the login", expired.code === undefined && expired.message.includes("fixture_401") && expired.message.includes("cotal login --idp"));
  const denied = await answer(403);
  check("an endpoint 403 carries no code and gives the endpoint's reason", denied.code === undefined && denied.message.includes("fixture_403"));
  const failing = await answer(503);
  check("an endpoint 503 carries no code", failing.code === undefined && failing.message.includes("fixture_503"));
  check("a 200 answer resolves", (await answer(200)).code === "resolved");
  check("each signed-in call sent one request", requests === 4);
  check("an endpoint 503 says whether the agent was provisioned is unknown, not that it was refused",
    failing.message === `the mesh's agent-provisioning endpoint answered HTTP 503: fixture_503; whether "agent" was provisioned is unknown`, failing.message);
  provisioning.close();
  delete process.env.COTAL_HOME;
  if (priorHome !== undefined) process.env.COTAL_HOME = priorHome;
}

// ---------- a held agent name, and the release of one exact lifecycle ----------
console.log("A3) a held name's typed 409, and the release of one exact lifecycle");
{
  const home = mkdtempSync(join(tmpdir(), "cotal-release-home-"));
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  const staleUid = mintLifecycleUid(), revokedUid = mintLifecycleUid(), unconfirmedUid = mintLifecycleUid(), twiceUid = mintLifecycleUid();
  const held = { agentId: "agt_1", lifecycleUid: staleUid, custody: { state: "absent" }, presence: "offline" };
  const rows = [
    { id: "agt_1", lifecycleUid: staleUid, actor: "worker", revoked: false, connection: "offline" },
    { id: "agt_2", lifecycleUid: revokedUid, actor: "worker", revoked: true, connection: "offline" },
    { id: "agt_3", lifecycleUid: unconfirmedUid, actor: "worker", revoked: false, connection: "offline" },
    { id: "agt_4", lifecycleUid: twiceUid, actor: "worker", revoked: false, connection: "offline" },
    { id: "agt_5", lifecycleUid: twiceUid, actor: "worker", revoked: false, connection: "offline" },
  ];
  const seen: string[] = [];
  const endpoint = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? "-"}`);
    const send = (status: number, body: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.method === "POST") {
        const actor = (JSON.parse(raw) as { actor: string }).actor;
        if (actor === "typed") return send(409, { error: "held", code: "AGENT_LIFECYCLE_HELD", held });
        return send(409, { error: "that agent name is still retiring; retry in a few minutes" });
      }
      if (req.method === "GET") return send(200, { health: "live", stockRegistration: "available", scope: "own", agents: rows });
      const row = rows.find((r) => req.url === `/agents/${r.id}`);
      if (!row) return send(404, { error: "no such agent" });
      if (row.id === "agt_3") return send(503, { error: "retirement unconfirmed" });
      if (row.revoked) return send(200, { ok: true, removed: false, alreadyRevoked: true });
      row.revoked = true;
      return send(200, { ok: true, removed: true });
    });
  });
  await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/agents`;
  const idpUrl = `${url}/idp`;
  saveIdpSession(home, idpUrl, { token: "cached-login", expiresAt: Date.now() / 1000 + 600 });
  const failure = async (actor: string) => {
    try { await cotalAuthProvider.postAgentProvisioning!({ url, idpUrl, actor }); return undefined; }
    catch (e) { return e as { code?: unknown; outcome?: unknown; details?: unknown; message: string; reason?: unknown }; }
  };
  const typed = await failure("typed");
  check("a typed 409 is a conflict that executed nothing", typed?.code === "conflict" && typed.outcome === "not-executed", typed);
  check("its held answer rides verbatim, with the actor it was about", JSON.stringify(typed?.details) === JSON.stringify([{ kind: AGENT_LIFECYCLE_HELD, code: "AGENT_LIFECYCLE_HELD", actor: "typed", held }]), typed?.details);
  const retiring = await failure("other");
  check("a 409 without the typed answer carries no code and the endpoint's reason", retiring?.code === undefined && retiring?.reason === "that agent name is still retiring; retry in a few minutes", retiring);
  const release = (lifecycleUid: string) => cotalAuthProvider.releaseAgentLifecycle!({ url, idpUrl, lifecycleUid, actor: "worker" });
  const revoked = await release(staleUid);
  check("a release revokes the unrevoked registration at that exact lifecycle", revoked.outcome === "revoked" && revoked.agentId === "agt_1" && rows[0]!.revoked, revoked);
  check("it listed with the login bearer, then deleted by the registration id", seen.slice(-2).join(" | ") === `GET /agents Bearer cached-login | DELETE /agents/agt_1 Bearer cached-login`, seen);
  check("a lifecycle whose registration is revoked is already revoked, with no delete", (await release(revokedUid)).outcome === "already-revoked" && !seen.at(-1)!.startsWith("DELETE"), seen.at(-1));
  check("a lifecycle the mesh does not list is not found", (await release(mintLifecycleUid())).outcome === "not-found");
  const unconfirmed = await release(unconfirmedUid);
  check("a 503 delete is unknown, with the status and reason", unconfirmed.outcome === "unknown" && unconfirmed.status === 503 && unconfirmed.reason === "retirement unconfirmed", unconfirmed);
  await rejects("two unrevoked registrations at one lifecycle release neither", () => release(twiceUid), "2 unrevoked registrations");
  check("and neither was deleted", rows[3]!.revoked === false && rows[4]!.revoked === false);
  endpoint.close();
  delete process.env.COTAL_HOME;
  if (priorHome !== undefined) process.env.COTAL_HOME = priorHome;
}

// ---------- the real Better Auth IdP ----------
console.log("B) real Better Auth (jwt + deviceAuthorization + bearer), the happy chain");

let handler: ReturnType<typeof toNodeHandler> | undefined;
const server = createServer((req, res) => handler!(req, res));
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;

const auth = betterAuth({
  baseURL: origin,
  secret: "smoke-only-better-auth-secret-0123456789",
  // The memory adapter throws on any missing model: BA's base four + the jwt plugin's `jwks` +
  // the device plugin's `deviceCode`.
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [
    jwt({ jwt: { issuer: origin, audience: origin } }),
    // The operator PINS the client id — a wrong one must fail loud at /device/code.
    deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === CLIENT_ID }),
    // bearer() is what lets a CLI present the cached session token as `Authorization: Bearer`
    // instead of juggling cookies — the login client's /token + /sign-out calls depend on it.
    bearer(),
  ],
});
handler = toNodeHandler(auth);

// The approving browser: a real signed-up user with a real session cookie.
const signup = await auth.api.signUpEmail({
  body: { email: "human@example.test", password: "correct-horse-battery", name: "Human 42" },
  returnHeaders: true,
});
const cookie = signup.headers.get("set-cookie")!.split(";")[0];
const userId = signup.response.user.id;

// Approve/deny the way the real verification page does, with the session cookie: first
// `GET /device?user_code=…` (claims the code for the signed-in session), then the decision.
async function decide(userCode: string, verb: "approve" | "deny") {
  const claim = await fetch(`${base}/device?user_code=${encodeURIComponent(userCode)}`, { headers: { cookie, origin } });
  if (!claim.ok) throw new Error(`device claim failed: HTTP ${claim.status} ${await claim.text()}`);
  const res = await fetch(`${base}/device/${verb}`, {
    method: "POST",
    // `origin` included: BA's CSRF guard requires it on cookie-authenticated state changes —
    // exactly what the real verification page sends.
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ userCode }),
  });
  if (!res.ok) throw new Error(`device/${verb} failed: HTTP ${res.status} ${await res.text()}`);
}

// Run one full device login, deciding as soon as the prompt appears.
async function loginDeciding(verb: "approve" | "deny", clientId = CLIENT_ID) {
  let prompt: DeviceLoginPrompt | undefined;
  let prompts = 0;
  const session = deviceLogin({
    idpUrl: base,
    clientId,
    onPrompt: (p) => { prompt = p; prompts++; void decide(p.userCode, verb); },
  });
  return { session: await session, prompt: prompt!, prompts };
}

// ---- the happy chain ----
const { session, prompt, prompts } = await loginDeciding("approve");
check("prompt fired exactly once with the verification URL + user code",
  prompts === 1 && prompt.verificationUri.startsWith(origin) &&
  prompt.verificationUriComplete.includes(prompt.userCode) && prompt.userCode.length > 0 && prompt.expiresInSec > 0);
check("device login returns an IdP session (opaque token, future expiry)",
  session.token.length > 0 && !session.token.includes(".") && session.expiresAt > Math.floor(Date.now() / 1000));

const idpJwt = await fetchIdpJwt(base, session.token);
{
  // The JWT is a real, verifiable IdP token for OUR user — checked against BA's live JWKS.
  const { payload } = await jwtVerify(idpJwt, pinnedJwksResolver(`${base}/jwks`), {
    issuer: origin, audience: origin,
  });
  check("cached session mints a fresh IdP JWT for the signed-in user (verified vs live JWKS)", payload.sub === userId);
}

{
  // End-to-end into C2a: the login client's JWT is exactly what the bridge exchanges.
  const issuer = createUserTokenIssuer({ issuer: "https://auth.cotal.test", key: await generateSigningKey() });
  const bridge = createIdpBridge({
    idp: { issuer: origin, audience: origin, key: pinnedJwksResolver(`${base}/jwks`) },
    space: SPACE, spaceSecret: SECRET, issuer,
    authorizeActor: () => ({ scope: ["chat"], lifecycleUid: mintLifecycleUid() }),
    mintConnectCredential: async () => "root0001", // R1: the v0.4 bridge requires the mint hook
  });
  const { token, owner } = await bridge.exchange(idpJwt, { actor: "agent_1" });
  const v = await validateUserToken(token, { key: issuer.localKeySet(), issuer: "https://auth.cotal.test", audience: SPACE });
  check("device-login JWT exchanges into a validated Cotal bearer (login → session → JWT → bridge → bearer)",
    v.owner === owner && v.owner === deriveOwnerToken(SECRET, JSON.stringify([origin, userId])) && v.act.actor === "agent_1");
}

{
  // The whole login op in its safe order against the REAL IdP: prove via /token, then persist.
  const estDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-est-"));
  const est = await establishIdpSession({
    dir: estDir, idpUrl: base, clientId: CLIENT_ID,
    onPrompt: (p) => void decide(p.userCode, "approve"),
  });
  check("establishIdpSession: proves the session mints a JWT, THEN persists; sub is the signed-in user",
    est.sub === userId && loadIdpSession(estDir, base)?.token === est.session.token);
}

// ---- the session cache ----
console.log("C) the machine-local session cache");
const dir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-"));
saveIdpSession(dir, `${base}/`, session); // trailing slash — must land on the normalized key
{
  const loaded = loadIdpSession(dir, base);
  check("save/load round-trips (URL normalized: trailing slash is the same IdP)",
    loaded?.token === session.token && loaded?.expiresAt === session.expiresAt);
  const raw = readFileSync(join(dir, "idp-sessions.json"), "utf8");
  check("cache holds the SESSION token only — no JWT ever lands on disk", !raw.includes("eyJ") && raw.includes(session.token));
  if (process.platform !== "win32")
    check("cache file is 0600", (statSync(join(dir, "idp-sessions.json")).mode & 0o777) === 0o600);
  check("requireIdpSession returns the cached session", requireIdpSession(dir, base).token === session.token);
  await rejects("requireIdpSession on a never-logged-in IdP is a legible no-fallback throw",
    () => requireIdpSession(dir, "https://other.example.com"), "no anonymous fallback");
  check("deleteIdpSession removes it (and says so)", deleteIdpSession(dir, base) === true && loadIdpSession(dir, base) === undefined);
  check("deleting again reports nothing-to-do", deleteIdpSession(dir, base) === false);
  saveIdpSession(dir, base, session); // restore for the logout leg below
}
{
  const verDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-ver-"));
  saveIdpSession(verDir, base, session);
  const f = join(verDir, "idp-sessions.json");
  const bumped = JSON.parse(readFileSync(f, "utf8"));
  bumped.ver = 99;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(f, JSON.stringify(bumped));
  await rejects("an unknown cache version refuses to guess (no silent migration)", () => loadIdpSession(verDir, base), "version");
}
{
  // A torn write / hand-edit must reach the no-fallback gate as a legible sentence, never jose/JSON raw.
  const badDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-bad-"));
  saveIdpSession(badDir, base, session);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(badDir, "idp-sessions.json"), "{ this is not json");
  await rejects("a corrupt (non-JSON) cache is a legible throw, not a raw SyntaxError",
    () => requireIdpSession(badDir, base), "not valid JSON");
}
await rejects("a non-loopback http IdP url is refused", () => normalizeIdpUrl("http://auth.example.com/api/auth"), "https");
await rejects("a garbage IdP url is refused", () => normalizeIdpUrl("not a url"), "not a valid URL");
check("bracketed IPv6 loopback http is accepted (WHATWG hostname is \"[::1]\")",
  normalizeIdpUrl("http://[::1]:4599/api/auth") === "http://[::1]:4599/api/auth");
await rejects("a query on the IdP url is refused, not silently dropped",
  () => normalizeIdpUrl("http://127.0.0.1/api/auth?tenant=a"), "query or fragment");
await rejects("a fragment on the IdP url is refused, not silently dropped",
  () => normalizeIdpUrl("http://127.0.0.1/api/auth#frag"), "query or fragment");
await rejects("an IdP url with embedded credentials (@-confusion host spoof) is refused",
  () => normalizeIdpUrl("https://real-idp.example@evil.example/api/auth"), "embed credentials");

// ---- advertised space catalog: provider owns bearer, cache, ETag and lock ----
console.log("C2) advertised space catalog cache");
{
  let tokenRequests = 0;
  let catalogRequests = 0;
  let credentialRequests = 0;
  let conditional = 0;
  let failCatalog = false;
  let rejectSession = false;
  let invalidCatalog = false;
  let foreignTrust: "idp" | "issuer" | "endpoint" | undefined;
  let advertiseCatalog = true;
  let legacyProofRequests = 0;
  let invalidLegacyProof = false;
  let duringOldProof: (() => void) | undefined;
  const oldProofTokens: string[] = [];
  const catalogDir = mkdtempSync(join(tmpdir(), "cotal-login-catalog-"));
  let catalogBase = "";
  const catalog = createServer((req, res) => {
    if (req.url === "/a-legacy/auth/token") {
      legacyProofRequests++;
      if (invalidLegacyProof) return void res.end(JSON.stringify({ token: "not-a-jwt" }));
      return void res.writeHead(401).end();
    }
    if (req.url === "/z-old/auth/token") {
      // The sign-in each request came with: a proof has to ask with the sign-in it had read.
      oldProofTokens.push(String(req.headers.authorization).replace(/^Bearer /, ""));
      duringOldProof?.();
      duringOldProof = undefined;
      // A sign-in saved during the request belongs to a third person, so its proof can be told from the one before it.
      if (req.headers.authorization === "Bearer newer-old-session")
        return void res.end(JSON.stringify({ token: "eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xIiwic3ViIjoibmV3ZXItdXNlciJ9." }));
      // Another person than the account beside it: the saved lists are kept by origin and person, and both sign-ins share the origin.
      return void res.end(JSON.stringify({ token: "eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xIiwic3ViIjoib2xkLXVzZXIifQ." }));
    }
    if (req.url === "/api/auth/token") {
      tokenRequests++;
      res.writeHead(200, {
        "content-type": "application/json",
        ...(advertiseCatalog ? { link: `<${catalogBase}/spaces>; rel="https://cotal.ai/relations/space-catalog"` } : {}),
      });
      return void res.end(JSON.stringify({ token: "eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xIiwic3ViIjoiY2F0LXVzZXIifQ." }));
    }
    if (req.url === "/exchange/exchange") {
      credentialRequests++;
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ token: "catalog-fixture-bearer" }));
    }
    if (req.url === "/spaces") {
      catalogRequests++;
      if (req.headers["if-none-match"] === '"v1"') conditional++;
      if (rejectSession) return void res.writeHead(401).end();
      if (failCatalog) return void res.writeHead(503).end();
      if (invalidCatalog) {
        res.writeHead(200, { "content-type": "application/json", etag: '"bad"' });
        return void res.end(JSON.stringify({ v: 2 }));
      }
      if (req.headers["if-none-match"] === '"v1"' && foreignTrust === undefined) return void res.writeHead(304).end();
      res.writeHead(200, { "content-type": "application/json", etag: '"v1"' });
      const spaces = Array.from({ length: 100 }, (_, i) => ({
        id: `space-${i}`,
        slug: i === 0 ? "shared_project" : `space_${i}`,
        name: i === 0 ? "Shared project" : `Space ${i}`,
        kind: i === 0 ? "team" : "personal",
        role: "owner",
        registration: {
          space: i === 0 ? "shared_project" : `space_${i}`,
          server: `nats://127.0.0.1:${54991 + i}`,
          tlsRequired: false,
          userAuth: {
            provider: "cotal",
            idp: foreignTrust === "idp" && i === 0
              ? { url: "https://foreign.example/api/auth", issuer: "https://foreign.example", audience: "catalog" }
              : { url: `${catalogBase}/api/auth`, issuer: foreignTrust === "issuer" && i === 0 ? "http://127.0.0.1/" : "http://127.0.0.1", audience: "catalog" },
            endpoints: { url: foreignTrust === "endpoint" && i === 0 ? "https://foreign.example/exchange" : `${catalogBase}/exchange` },
          },
          policy: i === 0 ? { events: "required" } : undefined,
          sentinelCreds: `catalog-sentinel-${i}`,
        },
      }));
      return void res.end(JSON.stringify({
        v: 1,
        account: { idpUrl: `${catalogBase}/api/auth`, issuer: "http://127.0.0.1", sub: "cat-user" },
        spaces,
      }));
    }
    res.writeHead(404).end();
  });
  // The forced 100-space refresh below can block this process's event loop for longer than the
  // default 5 s keep-alive timeout on a loaded machine. The next request then reuses a pooled socket
  // just as the server's overdue timer closes it (ECONNRESET). This fixture keeps idle sockets open;
  // `close()` still closes them.
  catalog.keepAliveTimeout = 0;
  await new Promise<void>((r) => catalog.listen(0, "127.0.0.1", r));
  catalogBase = `http://127.0.0.1:${(catalog.address() as AddressInfo).port}`;
  const catalogIdp = `${catalogBase}/api/auth`;
  saveIdpSession(catalogDir, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "cat-user" });
  const syncMod = await import("../../cli/src/commands/sync.js");
  const { prepareCatalogTargets } = syncMod;
  const validateCatalogSnapshot: typeof syncMod.validateCatalogSnapshot = syncMod.validateCatalogSnapshot;
  let validateCalls = 0;
  const validate = (snapshot: unknown, account: Parameters<typeof validateCatalogSnapshot>[1]) => {
    validateCalls++;
    validateCatalogSnapshot(snapshot, account);
  };
  // The consumer the provider drives under its lock. These provider-level cells record what was
  // handed to it; the registry consequences are graded through prepareCatalogTargets below.
  const applied: Awaited<ReturnType<typeof prepareIdpSpaceCatalogs>> = [];
  const apply = (result: (typeof applied)[number]) => void applied.push(result);
  const first = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply });
  check("first preparation learns the Link relation and publishes one validated snapshot",
    first[0]?.state === "updated" && tokenRequests === 1 && catalogRequests === 1, first);
  const warm = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("a snapshot younger than five seconds makes zero requests", warm[0]?.state === "fresh" && tokenRequests === 1 && catalogRequests === 1, warm);
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = catalogDir;
  rejectSession = true;
  const cliEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), HOME: catalogDir, USERPROFILE: catalogDir, XDG_CONFIG_HOME: join(catalogDir, "config"), COTAL_HOME: catalogDir, DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" };
  const options = { cwd: catalogDir, env: cliEnv, timeout: 30_000 };
  const entry = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
  const rejected = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), entry, "sync", "--idp", catalogIdp, "--json"], options)
    .then(() => undefined, (e: { code?: number; stdout?: string }) => e.code === 2 ? JSON.parse(e.stdout ?? "{}").error : undefined);
  const retry = /then run `([^`]+)` again$/.exec(rejected?.remedy ?? "")?.[1];
  check("sync classifies a real catalog 401 as a rejected sign-in, with a scoped retry", rejected?.code === "AUTH_REQUIRED" && retry?.endsWith(` sync --idp ${catalogIdp} --json`) === true);
  rejectSession = false;
  if (!retry) throw new Error("catalog refusal did not provide a retry");
  const requestsBeforeRetry = catalogRequests;
  const refreshed = JSON.parse((await promisify(exec)(retry, options)).stdout);
  check("the complete printed retry refreshes the same account and returns JSON", catalogRequests === requestsBeforeRetry + 1 && refreshed.outcome === "ok" && refreshed.target?.idp === catalogIdp && refreshed.result?.accounts?.length === 1);
  const discoveredRequired = (await import("@cotal-ai/workspace")).findMesh("shared_project");
  check("catalog reconciliation preserves registration.policy.events required",
    discoveredRequired?.policy?.events === "required", discoveredRequired);
  const boundProject = join(catalogDir, "bound-project");
  const originalCatalogRoot = discoveredRequired!.root;
  const { userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
  const cachedContext = { store: workspaceSecretStore(originalCatalogRoot), dir: userAuthStateDir(originalCatalogRoot, "shared_project"), space: "shared_project", actor: "cli" };
  const beforeBinding = await cotalAuthProvider.userCredentials(cachedContext);
  check("the original catalog credential context is usable before binding", beforeBinding.bearer === "catalog-fixture-bearer" && credentialRequests === 1);
  mkdirSync(boundProject);
  (await import("@cotal-ai/workspace")).recordMesh({ ...discoveredRequired!, root: boundProject, catalogRoot: originalCatalogRoot });
  await prepareCatalogTargets({ idpUrl: catalogIdp, force: true });
  const refreshedBinding = (await import("@cotal-ai/workspace")).findMesh("shared_project");
  check("catalog refresh preserves a bound project root and its separate catalog credential custody",
    refreshedBinding?.root === boundProject && refreshedBinding.catalogRoot === originalCatalogRoot &&
      refreshedBinding.userAuth?.sentinelCredsPath?.startsWith(originalCatalogRoot) === true, refreshedBinding);
  const projectCredentials = await cotalAuthProvider.userCredentials({ ...cachedContext, store: workspaceSecretStore(boundProject), dir: userAuthStateDir(boundProject, "shared_project") });
  check("the bound project mints with the retained catalog sentinel", projectCredentials.bearer === "catalog-fixture-bearer" && projectCredentials.sentinelCreds === beforeBinding.sentinelCreds && credentialRequests === 2);
  const cachedStillWorks = await cotalAuthProvider.userCredentials(cachedContext).then((value) => value.bearer === "catalog-fixture-bearer", () => false);
  check("an existing catalog credential context renews after project binding", cachedStillWorks && credentialRequests === 3);
  const beforeForeign = credentialRequests;
  const foreignRoot = join(catalogDir, "unrelated-project");
  await rejects("an unrelated credential context cannot borrow the bound catalog entry", () => cotalAuthProvider.userCredentials({ ...cachedContext, store: workspaceSecretStore(foreignRoot), dir: userAuthStateDir(foreignRoot, "shared_project") }), "no user-auth material");
  check("the unrelated context refusal precedes the exchange", credentialRequests === beforeForeign);
  const meshDir = join(catalogDir, "meshes");
  const meshTimes = new Map(readdirSync(meshDir).map((file) => [file, statSync(join(meshDir, file)).mtimeMs]));
  const warmTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const before = process.cpuUsage();
    await prepareCatalogTargets({ idpUrl: catalogIdp });
    const { user, system } = process.cpuUsage(before);
    warmTimes.push((user + system) / 1000);
  }
  if (priorHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = priorHome;
  warmTimes.sort((a, b) => a - b);
  const writes = readdirSync(meshDir).filter((file) => statSync(join(meshDir, file)).mtimeMs !== meshTimes.get(file));
  check("100-space warm preparation makes zero registry writes", writes.length === 0, writes);
  // Its own processor time: on a busy machine the clock mostly counts the waiting for other programs.
  check("the fastest of 20 warm preparations of 100 spaces uses under 10 ms of processor time", warmTimes[0] < 10, warmTimes);
  console.log(`  warm catalog preparation: ${warmTimes[0].toFixed(3)} ms of processor time, median ${warmTimes[10].toFixed(3)} ms, max ${warmTimes.at(-1)!.toFixed(3)} ms (20 runs, 100 spaces)`);
  const cacheFile = join(catalogDir, "space-catalogs.json");
  const makeStale = () => {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    Object.values(cached.accounts as Record<string, { fetchedAt?: string }>)[0].fetchedAt = new Date(0).toISOString();
    writeFileSync(cacheFile, JSON.stringify(cached));
  };
  const staleTokenBase = tokenRequests;
  const staleCatalogBase = catalogRequests;
  makeStale();
  const refresh = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("a stale snapshot makes one conditional request and accepts 304 only with prior bytes",
    refresh[0]?.state === "not-modified" && tokenRequests === staleTokenBase && catalogRequests === staleCatalogBase + 1 && conditional >= 1, refresh);
  makeStale();
  const holder = acquireLock(join(catalogDir, "space-catalogs.lock"));
  // The holder can release only if the waiting preparation lets the event loop run.
  const released = new Promise<void>((resolve) => setImmediate(() => {
    holder.release();
    resolve();
  }));
  const beforeConcurrent = catalogRequests;
  const [firstWaiting, secondWaiting] = await Promise.all([
    prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply }),
    prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply }),
    released,
  ]);
  check("two preparations wait without blocking the lock holder and make one catalog request",
    firstWaiting[0]?.state === "not-modified" && secondWaiting[0]?.state === "not-modified" && catalogRequests === beforeConcurrent + 1,
    catalogRequests);
  await checkBusyCatalog(cacheFile, () => prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply }), () => catalogRequests, () => applied.length);
  check("a busy catalog save retries only the local file and preserves the application checkpoint", true);
  // An application that never finished. The provider commits a fetched candidate as `applied: false`
  // before the consumer's first registry write and marks it applied after the last, so a process
  // that dies or is paused mid-way leaves exactly this cache. The next preparation must apply that
  // snapshot again before it can answer fresh or not-modified.
  const cachedAccount = () => Object.values(JSON.parse(readFileSync(cacheFile, "utf8")).accounts as Record<string, { applied?: boolean; etag?: string }>)[0];
  const markUnapplied = () => {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    Object.values(cached.accounts as Record<string, { applied?: boolean }>)[0].applied = false;
    writeFileSync(cacheFile, JSON.stringify(cached));
  };
  applied.length = 0;
  const repairTokenBase = tokenRequests;
  const repairCatalogBase = catalogRequests;
  markUnapplied();
  const repaired = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("a cached snapshot whose application never finished is applied again inside the freshness window with zero requests",
    applied.length === 1 && applied[0].state === "updated" && applied[0].snapshot !== undefined && repaired[0]?.state === "updated" &&
      tokenRequests === repairTokenBase && catalogRequests === repairCatalogBase && cachedAccount().applied === true,
    { applied: applied.map((r) => r.state), repaired: repaired[0]?.state, tokenRequests, catalogRequests, cached: cachedAccount() });
  applied.length = 0;
  const settled = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("an applied snapshot inside the window is reported fresh and handed to the consumer no more",
    settled[0]?.state === "fresh" && applied.length === 0, { settled: settled[0]?.state, applied: applied.map((r) => r.state) });
  makeStale();
  markUnapplied();
  applied.length = 0;
  const staleRepairBase = catalogRequests;
  const repairedStale = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("an interrupted application older than the window is applied again before its conditional 304 is accepted",
    applied.map((r) => r.state).join(",") === "updated,not-modified" && repairedStale[0]?.state === "not-modified" &&
      catalogRequests === staleRepairBase + 1 && cachedAccount().applied === true,
    { applied: applied.map((r) => r.state), result: repairedStale[0]?.state, catalogRequests, cached: cachedAccount() });
  // The commit order itself: while the consumer applies a fetched candidate, the cache on disk
  // already names that candidate and says it is not applied; after the consumer returns, it is.
  const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
  Object.values(cached.accounts as Record<string, { etag?: string; fetchedAt?: string }>)[0].etag = '"v0"';
  Object.values(cached.accounts as Record<string, { etag?: string; fetchedAt?: string }>)[0].fetchedAt = new Date(0).toISOString();
  writeFileSync(cacheFile, JSON.stringify(cached));
  let duringApply: { applied?: boolean; etag?: string } | undefined;
  const observing = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply: (result) => {
    applied.push(result);
    duringApply = cachedAccount();
  } });
  check("a fetched candidate is committed as not applied before the consumer's first write and as applied after its last",
    observing[0]?.state === "updated" && duringApply?.applied === false && duringApply?.etag === '"v1"' && cachedAccount().applied === true,
    { result: observing[0]?.state, duringApply, after: cachedAccount() });
  // A selection naming a space the snapshot no longer carries is cleared BEFORE the first registry
  // write. The consumer's first write here is the removal itself, so the cell reads the selection
  // from inside the shipped registry removal: a death right after that removal would otherwise
  // leave the selection pointing at nothing, and a later application could no longer tell the
  // name had been this account's.
  const workspaceMod = await import("@cotal-ai/workspace");
  const stalePrior = JSON.parse(readFileSync(cacheFile, "utf8"));
  const staleAccount = Object.values(stalePrior.accounts as Record<string, { snapshot: { spaces: { slug: string }[] } }>)[0];
  process.env.COTAL_HOME = catalogDir;
  workspaceMod.recordMesh({ ...workspaceMod.findMesh("space_1")!, space: "vanishing", catalogSlug: "vanishing", root: join(catalogDir, "catalog", "vanishing") });
  workspaceMod.setCurrent("vanishing");
  let selectionAtRemoval: string | undefined = "unread";
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const originalRm = fs.rmSync;
  const meshesPrefix = join(catalogDir, "meshes") + "/";
  fs.rmSync = ((target: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (selectionAtRemoval === "unread" && String(target).startsWith(meshesPrefix)) selectionAtRemoval = workspaceMod.getCurrent();
    return originalRm(target, options);
  }) as typeof fs.rmSync;
  syncBuiltinESMExports();
  try {
    await prepareCatalogTargets({ idpUrl: catalogIdp, force: true });
  } finally {
    fs.rmSync = originalRm;
    syncBuiltinESMExports();
  }
  check("a selection the snapshot no longer carries is cleared before the first registry write",
    selectionAtRemoval === undefined && workspaceMod.getCurrent() === undefined && workspaceMod.findMesh("vanishing") === undefined,
    { selectionAtRemoval, current: workspaceMod.getCurrent(), staleSnapshot: staleAccount.snapshot.spaces.length });
  if (priorHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = priorHome;
  makeStale();
  failCatalog = true;
  const failed = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("a failed refresh reports failure while retaining the previous snapshot", failed[0]?.state === "failed" && failed[0].snapshot !== undefined && failed[0].ongoing !== true, failed);
  const failedAgain = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, validate, apply });
  check("the next failed refresh is marked as the same outage", failedAgain[0]?.state === "failed" && failedAgain[0].ongoing === true, failedAgain);
  failCatalog = false;
  invalidCatalog = true;
  const invalid = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply });
  check("an invalid candidate refuses the whole update and retains the prior snapshot", invalid[0]?.state === "failed" && invalid[0].snapshot !== undefined, invalid);
  invalidCatalog = false;
  // A saved record that doesn't say which account it is: the refresh fails as before, and says which account and what to do.
  {
    const healthyCache = readFileSync(cacheFile, "utf8");
    type Row = Record<string, unknown>;
    const [ownKey, { failing: _failing, ...own }] = Object.entries((JSON.parse(healthyCache) as { accounts: Record<string, Row> }).accounts)[0]!;
    const others = { earlier: { idpUrl: "https://earlier.example/api/auth", sub: "earlier" }, empty: null };
    const registrations = () => workspaceMod.loadMeshes().map(({ ts: _ts, catalogFetchedAt: _fetched, catalogError: _error, ...entry }) => entry);
    process.env.COTAL_HOME = catalogDir;
    const registered = registrations();
    for (const [lost, row, requests] of [
      ["everything", {}, [0, 0]], ["its address", { ...own, idpUrl: undefined }, [0, 1]],
      ["its issuer", { ...own, issuer: "" }, [0, 1]], ["its subject", { ...own, sub: undefined }, [0, 1]],
    ] as [string, Row, number[]][]) {
      const saved = JSON.parse(JSON.stringify(row)) as Row;
      writeFileSync(cacheFile, JSON.stringify({ ver: 1, accounts: { ...others, [ownKey]: saved } }));
      const before = [tokenRequests, catalogRequests], started = Date.now();
      const { results } = await prepareCatalogTargets({ idpUrl: catalogIdp, force: true });
      const { fetchedAt, ...kept } = (JSON.parse(readFileSync(cacheFile, "utf8")) as { accounts: Record<string, Row> }).accounts[ownKey]!;
      const { fetchedAt: _was, ...expected } = { ...saved, failing: true } as Row;
      // The provider's "nothing new" is stamped before the list is applied, so the record gets that time although the refresh fails.
      const stamped = requests[1] === 1 ? Date.parse(String(fetchedAt)) >= started : fetchedAt === undefined;
      const [failure] = results;
      check(`a record that lost ${lost}: the failed refresh names the account, the file and the sign-in`,
        results.length === 1 && failure?.state === "failed" && isDeepStrictEqual(failure.account, { idpUrl: catalogIdp, issuer: catalogBase, sub: "cat-user", ownerKey: ownKey }) &&
          failure.error?.includes(`${cacheFile} is damaged (`) === true && failure.error.includes(`run \`cotal login --idp ${catalogIdp}\` to sign in again, with COTAL_HOME set to the file's folder if that isn't your own Cotal folder`), { account: failure?.account, error: failure?.error });
      check(`a record that lost ${lost}: it gets only the mark of the failure${requests[1] === 1 ? " and the time of the provider's answer" : ""}, and the other records and the registrations stay`,
        isDeepStrictEqual(kept, expected) && stamped && isDeepStrictEqual([tokenRequests - before[0]!, catalogRequests - before[1]!], requests) &&
          isDeepStrictEqual(registrations(), registered) &&
          isDeepStrictEqual({ ...(JSON.parse(readFileSync(cacheFile, "utf8")) as { accounts: Row }).accounts, [ownKey]: 0 }, { ...others, [ownKey]: 0 }), { kept: Object.keys(kept), fetchedAt, requests: [tokenRequests - before[0]!, catalogRequests - before[1]!], registrations: registrations().length });
    }
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    writeFileSync(cacheFile, healthyCache);
  }
  const cacheBeforeTrustProbe = readFileSync(cacheFile, "utf8");
  const registryBeforeTrustProbe = new Map(readdirSync(meshDir).map((file) => [file, readFileSync(join(meshDir, file), "utf8")]));
  for (const trustCase of ["idp", "issuer", "endpoint"] as const) {
    foreignTrust = trustCase;
    const refused = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply });
    const trustLabel = trustCase === "idp" ? "IdP pin" : trustCase === "issuer" ? "exact issuer pin" : "exchange endpoint";
    check(`a foreign ${trustLabel} refuses the whole snapshot and preserves prior state`,
      refused[0]?.state === "failed" && refused[0].snapshot !== undefined &&
        readFileSync(cacheFile, "utf8") === cacheBeforeTrustProbe &&
        readdirSync(meshDir).every((file) => readFileSync(join(meshDir, file), "utf8") === registryBeforeTrustProbe.get(file)),
      refused);
  }
  foreignTrust = undefined;
  const recovered = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply });
  failCatalog = true;
  const nextOutage = await prepareIdpSpaceCatalogs({ dir: catalogDir, idpUrl: catalogIdp, force: true, validate, apply });
  failCatalog = false;
  check("a successful refresh ends the outage, so the next failure starts a new one",
    recovered[0]?.state === "not-modified" && nextOutage[0]?.state === "failed" && nextOutage[0].ongoing !== true, { recovered, nextOutage });
  if (process.platform !== "win32") {
    check("catalog cache file is 0600", (statSync(cacheFile).mode & 0o777) === 0o600);
    check("catalog state directory is 0700", (statSync(catalogDir).mode & 0o777) === 0o700);
  }
  const legacyDir = mkdtempSync(join(tmpdir(), "cotal-login-catalog-legacy-"));
  saveIdpSession(legacyDir, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600 });
  const beforeLegacyToken = tokenRequests;
  const beforeLegacyCatalog = catalogRequests;
  invalidCatalog = false;
  const legacy = await prepareIdpSpaceCatalogs({ dir: legacyDir, idpUrl: catalogIdp, force: true, validate, apply });
  check("a valid legacy cached login learns sub lazily and discovers the catalog without re-login",
    legacy[0]?.state === "updated" && tokenRequests === beforeLegacyToken + 1 && catalogRequests === beforeLegacyCatalog + 1 && loadIdpSession(legacyDir, catalogIdp)?.sub === "cat-user",
    { legacy, tokenRequests, catalogRequests, session: loadIdpSession(legacyDir, catalogIdp) });
  const mixedDir = mkdtempSync(join(tmpdir(), "cotal-login-catalog-mixed-"));
  try {
    const oldIdp = `${catalogBase}/a-legacy/auth`;
    saveIdpSession(mixedDir, oldIdp, { token: "rejected-legacy-session", expiresAt: Date.now() / 1000 + 600 });
    saveIdpSession(mixedDir, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "cat-user" });
    const signIns = join(mixedDir, "idp-sessions.json"), before = readFileSync(signIns);
    const appliedHere: string[] = [];
    const mixed = await prepareIdpSpaceCatalogs({ dir: mixedDir, force: true, validate, apply: result => { appliedHere.push(result.account.idpUrl); } })
      .catch(error => ({ aborted: error instanceof Error ? error.message : String(error) }));
    const [old, good] = Array.isArray(mixed) ? mixed : [];
    check("a rejected legacy sign-in can't stop another account's space list",
      old?.account.idpUrl === oldIdp && old.state === "failed" && old.sessionRejected === true && old.error?.includes("rejected the cached session") === true && old.snapshot === undefined
      && good?.account.idpUrl === catalogIdp && good.state === "updated" && good.snapshot !== undefined && isDeepStrictEqual(appliedHere, [catalogIdp])
      && legacyProofRequests === 1 && readFileSync(signIns).equals(before), { failure: Array.isArray(mixed) ? old?.error : mixed.aborted, states: [old?.state, good?.state], appliedHere });
    invalidLegacyProof = true;
    const [invalid, healthy] = await prepareIdpSpaceCatalogs({ dir: mixedDir, force: true, validate, apply: () => {} });
    check("a malformed legacy token names its provider without exposing the token",
      invalid?.state === "failed" && invalid.error?.includes(oldIdp) === true && !invalid.error.includes("not-a-jwt")
      && healthy?.state === "not-modified" && readFileSync(signIns).equals(before), invalid?.error);
  } finally { rmSync(mixedDir, { recursive: true, force: true }); }
  const oldIdp = `${catalogBase}/z-old/auth`;
  type SavedAccount = { idpUrl: string; sub: string; applied?: boolean };
  for (const [name, meanwhile, holds, ownEntry] of [
    ["stays as it was proved", () => {}, (dir: string) => loadIdpSession(dir, oldIdp)?.sub === "old-user" && loadIdpSession(dir, oldIdp)?.token === "old-session", true],
    ["isn't written back after a sign-out that came meanwhile", (dir: string) => { deleteIdpSession(dir, oldIdp); }, (dir: string) => loadIdpSession(dir, oldIdp) === undefined, false],
    ["doesn't replace a newer sign-in that came meanwhile", (dir: string) => { saveIdpSession(dir, oldIdp, { token: "newer-session", expiresAt: Date.now() / 1000 + 600, sub: "someone-else" }); },
      (dir: string) => loadIdpSession(dir, oldIdp)?.sub === "someone-else" && loadIdpSession(dir, oldIdp)?.token === "newer-session", false],
    ["gets its own person when a newer sign-in without one came meanwhile", (dir: string) => { saveIdpSession(dir, oldIdp, { token: "newer-old-session", expiresAt: Date.now() / 1000 + 600 }); },
      (dir: string) => loadIdpSession(dir, oldIdp)?.sub === "newer-user" && loadIdpSession(dir, oldIdp)?.token === "newer-old-session" && oldProofTokens.join() === "old-session,newer-old-session,newer-old-session", false],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "cotal-login-catalog-old-"));
    try {
      saveIdpSession(dir, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "cat-user" });
      saveIdpSession(dir, oldIdp, { token: "old-session", expiresAt: Date.now() / 1000 + 600 });
      let asked = false;
      duringOldProof = () => { asked = true; meanwhile(dir); };
      oldProofTokens.length = 0;
      const prepared = await prepareIdpSpaceCatalogs({ dir, force: true, validate, apply: () => {} })
        .catch(error => ({ aborted: error instanceof Error ? error.message : String(error) }));
      const [before] = Array.isArray(prepared) ? prepared : [];
      check(`an old sign-in without its person ${name}`, asked && holds(dir),
        { asked, oldProofTokens: [...oldProofTokens], session: loadIdpSession(dir, oldIdp), ...(Array.isArray(prepared) ? {} : prepared) });
      const saved = Object.values((JSON.parse(readFileSync(join(dir, "space-catalogs.json"), "utf8")) as { accounts: Record<string, SavedAccount> }).accounts);
      check("and the account refreshed before it keeps what that brought", before?.state === "updated" && saved.find(({ idpUrl }) => idpUrl === catalogIdp)?.applied === true
        && saved.some(({ idpUrl, sub }) => idpUrl === oldIdp && sub === "old-user") === ownEntry, saved.map(({ idpUrl, sub, applied }) => ({ idpUrl, sub, applied })));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const lateDir = mkdtempSync(join(tmpdir(), "cotal-login-catalog-late-"));
  saveIdpSession(lateDir, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "cat-user" });
  advertiseCatalog = false;
  const absent = await prepareIdpSpaceCatalogs({ dir: lateDir, idpUrl: catalogIdp, force: true, validate, apply });
  check("an IdP without the Link records no catalog", absent[0]?.state === "no-catalog", absent);
  advertiseCatalog = true;
  const lateTokenBase = tokenRequests;
  const lateCatalogBase = catalogRequests;
  const enabled = await prepareIdpSpaceCatalogs({ dir: lateDir, idpUrl: catalogIdp, force: true, validate, apply });
  check("explicit sync discovers a Link enabled after login with one token and one catalog request",
    enabled[0]?.state === "updated" && tokenRequests === lateTokenBase + 1 && catalogRequests === lateCatalogBase + 1,
    { enabled, tokenRequests, catalogRequests });
  const lateWarmToken = tokenRequests;
  const lateWarmCatalog = catalogRequests;
  const enabledWarm = await prepareIdpSpaceCatalogs({ dir: lateDir, idpUrl: catalogIdp, validate, apply });
  check("a warm repeat after late discovery makes no requests",
    enabledWarm[0]?.state === "fresh" && tokenRequests === lateWarmToken && catalogRequests === lateWarmCatalog,
    enabledWarm);
  const { recordMesh, findMesh, getCurrent, removeCatalogMeshes, setCurrent } = await import("@cotal-ai/workspace");
  const switchedHome = mkdtempSync(join(tmpdir(), "cotal-login-catalog-switch-"));
  process.env.COTAL_HOME = switchedHome;
  saveIdpSession(switchedHome, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "account-a" });
  const ownerA = deleteIdpSpaceCatalog(switchedHome, catalogIdp, "account-a");
  writeFileSync(join(switchedHome, "space-catalogs.json"), JSON.stringify({ ver: 1, accounts: {
    [ownerA]: { idpUrl: catalogIdp, issuer: "http://127.0.0.1", sub: "account-a", ownerKey: ownerA, advertised: true, catalogUrl: `${catalogBase}/catalog` },
  } }));
  recordMesh({ space: "a_one", server: "nats://127.0.0.1:55101", root: switchedHome, mode: "user", origin: "catalog", catalogOwner: ownerA, ts: new Date().toISOString() });
  recordMesh({ space: "a_two", server: "nats://127.0.0.1:55102", root: switchedHome, mode: "user", origin: "catalog", catalogOwner: ownerA, ts: new Date().toISOString() });
  recordMesh({ space: "manual_keep", server: "nats://127.0.0.1:55103", root: switchedHome, mode: "open", origin: "manual", ts: new Date().toISOString() });
  setCurrent("a_one");
  const removed = removeCatalogMeshes(deleteIdpSpaceCatalog(switchedHome, catalogIdp, "account-a"));
  saveIdpSession(switchedHome, catalogIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "account-b" });
  check("switching accounts removes only the previous account's discovered spaces and invalidates its selection",
    removed.join(",") === "a_one,a_two" && findMesh("manual_keep")?.origin === "manual" && findMesh("a_one") === undefined && getCurrent() === undefined,
    { removed, manual: findMesh("manual_keep"), current: getCurrent() });
  const switched = JSON.parse(readFileSync(join(switchedHome, "space-catalogs.json"), "utf8"));
  check("the previous account's catalog state is gone after switching", Object.keys(switched.accounts).length === 0, switched);

  // An account switch deletes the previous account's discovered-space credential files with their
  // registrations. Only a regular file in the entry's own catalog custody folder is deleted.
  const { keptCatalogCredentials, removeCatalogAccount } = await import("@cotal-ai/workspace");
  const custodyRoot = (owner: string, space: string) => join(switchedHome, "catalog", owner, space);
  const sentinelIn = (root: string, space: string): string => {
    const dir = userAuthStateDir(root, space);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "sentinel.creds");
    writeFileSync(path, `fixture-sentinel-${space}`, { mode: 0o600 });
    return path;
  };
  const userAuth = (sentinelCredsPath: string) => ({ provider: "cotal", idp: { url: catalogIdp, issuer: "http://127.0.0.1", audience: "http://127.0.0.1" }, endpoints: { url: "http://127.0.0.1/exchange" }, remote: true as const, sentinelCredsPath });
  const discovered = (space: string, owner: string, sentinelCredsPath: string, root = custodyRoot(owner, space)) =>
    recordMesh({ space, server: "nats://127.0.0.1:55110", root, catalogRoot: custodyRoot(owner, space), mode: "user", origin: "catalog", catalogOwner: owner, userAuth: userAuth(sentinelCredsPath), ts: new Date().toISOString() });
  const project = mkdtempSync(join(tmpdir(), "cotal-login-catalog-project-"));
  const owned = sentinelIn(custodyRoot("account-c", "c_one"), "c_one");
  discovered("c_one", "account-c", owned);
  // A discovered space bound to a project keeps its sentinel under the custody root; the project stays.
  const bound = sentinelIn(custodyRoot("account-c", "c_bound"), "c_bound");
  discovered("c_bound", "account-c", bound, project);
  discovered("c_gone", "account-c", join(userAuthStateDir(custodyRoot("account-c", "c_gone"), "c_gone"), "sentinel.creds"));
  const outside = join(project, "not-a-catalog-credential");
  writeFileSync(outside, "operator file", { mode: 0o600 });
  discovered("c_escape", "account-c", outside);
  const otherAccount = sentinelIn(custodyRoot("account-d", "d_one"), "d_one");
  discovered("d_one", "account-d", otherAccount);
  const manualRoot = mkdtempSync(join(tmpdir(), "cotal-login-catalog-manual-"));
  const manualSentinel = sentinelIn(manualRoot, "manual_creds");
  recordMesh({ space: "manual_creds", server: "nats://127.0.0.1:55111", root: manualRoot, mode: "user", origin: "manual", userAuth: userAuth(manualSentinel), ts: new Date().toISOString() });
  setCurrent("c_one");
  const cleared = removeCatalogAccount("account-c");
  check("an account switch deletes the previous account's discovered-space credential files",
    !existsSync(owned) && !existsSync(bound), { owned: existsSync(owned), bound: existsSync(bound) });
  check("an account switch removes every one of that account's registrations and its selection",
    cleared.removed.join(",") === "c_bound,c_escape,c_gone,c_one" && ["c_one", "c_bound", "c_gone", "c_escape"].every((s) => findMesh(s) === undefined) && getCurrent() === undefined,
    { cleared, current: getCurrent() });
  check("an already absent credential file is not reported", !cleared.credentialsKept.some((k) => k.space === "c_gone"), cleared.credentialsKept);
  check("a credential path outside the entry's custody folder is reported and left alone",
    cleared.credentialsKept.length === 1 && cleared.credentialsKept[0]?.space === "c_escape" && cleared.credentialsKept[0].path === outside &&
    readFileSync(outside, "utf8") === "operator file" && existsSync(project), cleared.credentialsKept);
  check("another account's and a manual registration's credentials and records stay",
    existsSync(otherAccount) && findMesh("d_one") !== undefined && existsSync(manualSentinel) && findMesh("manual_creds")?.origin === "manual");
  const firstOwner = "1".repeat(64);
  const movedRoot = custodyRoot(firstOwner, "moved");
  const movedSentinel = sentinelIn(movedRoot, "moved");
  const moved = { space: "moved", server: "nats://127.0.0.1:55110", root: project, catalogRoot: movedRoot, mode: "user", origin: "catalog", catalogOwner: "next-owner", userAuth: userAuth(movedSentinel), ts: new Date().toISOString() } as const;
  recordMesh(moved);
  recordMesh({ ...moved, space: "shared", catalogRoot: undefined, origin: "manual" });
  const shared = removeCatalogAccount("next-owner");
  check("account cleanup leaves a sentinel referenced by a retained registration", shared.credentialsKept.length === 0 && existsSync(movedSentinel) && findMesh("shared") !== undefined && findMesh("moved") === undefined, shared);
  if (process.platform !== "win32") {
    const alias = join(project, "shared-sentinel");
    symlinkSync(movedSentinel, alias);
    recordMesh({ ...findMesh("shared")!, userAuth: userAuth(alias) });
    recordMesh(moved);
    const linkedShare = removeCatalogAccount("next-owner");
    check("account cleanup leaves a sentinel reached through a retained registration's link", linkedShare.credentialsKept.length === 0 && existsSync(alias) && existsSync(movedSentinel) && findMesh("moved") === undefined, linkedShare);
  }
  recordMesh({ ...findMesh("shared")!, userAuth: userAuth(manualSentinel) });
  recordMesh(moved);
  const unshared = removeCatalogAccount("next-owner");
  check("a project-bound registration may remove its unshared sentinel under the original owner", unshared.credentialsKept.length === 0 && !existsSync(movedSentinel) && existsSync(project), unshared);
  const told = keptCatalogCredentials(cleared.credentialsKept);
  check("the kept-file report names each path and why", told.message.includes(outside) && told.message.includes("outside the space's catalog credential folder") && told.remedy.length > 0, told);
  if (process.platform !== "win32") {
    const link = sentinelIn(custodyRoot("account-e", "e_link"), "e_link");
    const target = join(project, "symlink-target");
    writeFileSync(target, "target bytes", { mode: 0o600 });
    rmSync(link);
    symlinkSync(target, link);
    discovered("e_link", "account-e", link);
    const linked = removeCatalogAccount("account-e");
    check("a symbolic link in place of the credential is reported, and its target is not followed",
      linked.credentialsKept[0]?.reason === "it is a symbolic link" && readFileSync(target, "utf8") === "target bytes" && findMesh("e_link") === undefined, linked);
    const otherRoot = join(project, "moved-custody");
    rmSync(movedRoot, { recursive: true });
    sentinelIn(otherRoot, "moved");
    symlinkSync(otherRoot, movedRoot);
    recordMesh(moved);
    const movedLink = removeCatalogAccount("next-owner");
    check("account cleanup refuses symlinked custody after an owner move", movedLink.credentialsKept[0]?.reason === "a folder above it is a symbolic link" && existsSync(movedSentinel) && findMesh("moved") === undefined, movedLink);
    // A symbolic link above the file passes a lexical containment check and a leaf lstat. The file it
    // reaches lies outside the catalog, so it stays, both for the credential's own folder and for a
    // folder higher up, and the registration still goes.
    for (const [space, linkAt] of [["g_parent", (root: string) => userAuthStateDir(root, "g_parent")], ["g_ancestor", (root: string) => root]] as const) {
      const root = custodyRoot("account-g", space);
      const elsewhere = mkdtempSync(join(tmpdir(), `cotal-login-catalog-${space}-`));
      const linked = linkAt(root);
      const credential = join(userAuthStateDir(root, space), "sentinel.creds");
      const reached = join(elsewhere, relative(linked, credential));
      mkdirSync(dirname(reached), { recursive: true, mode: 0o700 });
      writeFileSync(reached, "outside bytes", { mode: 0o600 });
      mkdirSync(dirname(linked), { recursive: true, mode: 0o700 });
      symlinkSync(elsewhere, linked);
      discovered(space, "account-g", credential);
      const through = removeCatalogAccount("account-g");
      check(`a symbolic link at ${space === "g_parent" ? "the credential's folder" : "the space's custody folder"} is reported, and the file it reaches outside the catalog stays`,
        existsSync(reached) && readFileSync(reached, "utf8") === "outside bytes" && through.credentialsKept.length === 1 && through.credentialsKept[0]?.space === space && findMesh(space) === undefined, { through, reached: existsSync(reached) });
    }
    check("a manual registration's credential stays through every switch above", existsSync(manualSentinel) && findMesh("manual_creds")?.origin === "manual");
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = sentinelIn(custodyRoot("account-f", "f_locked"), "f_locked");
    discovered("f_locked", "account-f", locked);
    chmodSync(dirname(locked), 0o500);
    try {
      const refused = removeCatalogAccount("account-f");
      check("a credential file that cannot be deleted is reported with its errno and its registration still goes",
        refused.credentialsKept.length === 1 && refused.credentialsKept[0]?.path === locked && refused.credentialsKept[0].reason === "EACCES" && existsSync(locked) && findMesh("f_locked") === undefined,
        refused);
    } finally { chmodSync(dirname(locked), 0o700); }
  }
  process.env.COTAL_HOME = priorHome;
  catalog.close();
}

// ---- one listed space the catalog cannot serve: its siblings keep serving ----
console.log("C3) a catalog entry marked unavailable");
{
  const REASON = "space \"held\" is unavailable: journal-held; an operator must release it";
  let held: "registered" | "unavailable" | "both" | "empty" = "registered";
  let heldBase = "";
  const heldHome = mkdtempSync(join(tmpdir(), "cotal-login-catalog-held-"));
  const registration = (slug: string, i: number) => ({
    space: slug,
    server: `nats://127.0.0.1:${55201 + i}`,
    tlsRequired: false,
    userAuth: { provider: "cotal", idp: { url: `${heldBase}/api/auth`, issuer: "http://127.0.0.1", audience: "catalog" }, endpoints: { url: `${heldBase}/exchange` } },
    sentinelCreds: `held-sentinel-${slug}`,
  });
  const row = (slug: string) => ({ id: `id-${slug}`, slug, name: `Space ${slug}`, kind: "team", role: "member" });
  const server = createServer((req, res) => {
    if (req.url === "/api/auth/token") {
      res.writeHead(200, { "content-type": "application/json", link: `<${heldBase}/spaces>; rel="https://cotal.ai/relations/space-catalog"` });
      return void res.end(JSON.stringify({ token: "eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xIiwic3ViIjoiY2F0LXVzZXIifQ." }));
    }
    if (req.url === "/spaces") {
      const spaces: Record<string, unknown>[] = [{ ...row("sibling"), registration: registration("sibling", 0) }];
      if (held === "registered") spaces.push({ ...row("held"), registration: registration("held", 1) });
      else if (held === "both") spaces.push({ ...row("held"), registration: registration("held", 1), unavailable: REASON });
      else spaces.push({ ...row("held"), unavailable: held === "empty" ? "" : REASON }, { ...row("never_seen"), unavailable: REASON });
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ v: 1, account: { idpUrl: `${heldBase}/api/auth`, issuer: "http://127.0.0.1", sub: "cat-user" }, spaces }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  heldBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const heldIdp = `${heldBase}/api/auth`;
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = heldHome;
  saveIdpSession(heldHome, heldIdp, { token: "catalog-session", expiresAt: Date.now() / 1000 + 600, sub: "cat-user" });
  const { prepareCatalogCommand, prepareCatalogTargets } = await import("../../cli/src/commands/sync.js");
  const { findMesh, getCurrent, setCurrent } = await import("@cotal-ai/workspace");
  const cacheFile = join(heldHome, "space-catalogs.json");
  // The lazy path refetches only once the five-second window has passed, as a command run a little
  // later does; ageing the cached fetch is that later command without the wait.
  const makeStale = () => {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    for (const account of Object.values(cached.accounts as Record<string, { fetchedAt?: string }>)) account.fetchedAt = new Date(0).toISOString();
    writeFileSync(cacheFile, JSON.stringify(cached));
  };
  const outcome = (run: Promise<unknown>) => run.then(() => undefined, (e: Error & { code?: string }) => ({ message: e.message, code: e.code }));
  const seeded = await prepareCatalogTargets({ idpUrl: heldIdp, force: true });
  const heldBefore = findMesh("held");
  const heldCreds = heldBefore?.userAuth?.sentinelCredsPath ? readFileSync(heldBefore.userAuth.sentinelCredsPath, "utf8") : undefined;
  check("both listed spaces are recorded while each is registered",
    seeded.diffs[0]?.added.join(",") === "held,sibling" && heldCreds === "held-sentinel-held" && findMesh("sibling") !== undefined, seeded);

  held = "unavailable";
  setCurrent("sibling");
  makeStale();
  const sibling = await outcome(prepareCatalogCommand({ positionals: [], values: {}, raw: [] }));
  const heldAfter = findMesh("held");
  check("a sibling of an unavailable space refreshes its account and serves", sibling === undefined && getCurrent() === "sibling", sibling);
  check("the unavailable space keeps its registration and credential, and carries the catalog's reason",
    heldAfter?.server === heldBefore?.server && heldAfter?.catalogError === REASON && heldAfter?.userAuth?.sentinelCredsPath !== undefined &&
      readFileSync(heldAfter.userAuth.sentinelCredsPath, "utf8") === heldCreds,
    heldAfter);
  check("an unavailable space this machine never held is not recorded", findMesh("never_seen") === undefined, findMesh("never_seen"));
  const targeted = await outcome(prepareCatalogCommand({ positionals: [], values: { space: "held" }, raw: [] }));
  check("a command targeting the unavailable space refuses with the catalog's reason inside the freshness window",
    targeted?.code === "DEPENDENCY_UNAVAILABLE" && targeted.message.includes(REASON), targeted);
  const unseen = await outcome(prepareCatalogCommand({ positionals: [], values: { space: "never_seen" }, raw: [] }));
  check("a command naming an unavailable space it never held refuses with the reason, not as unknown",
    unseen?.code === "DEPENDENCY_UNAVAILABLE" && unseen.message.includes(REASON), unseen);
  const synced = await prepareCatalogTargets({ idpUrl: heldIdp, force: true });
  check("sync lists both as unavailable, keeps the held registration unchanged and removes nothing",
    synced.diffs[0]?.unavailable.join(",") === "held,never_seen" && synced.diffs[0]?.unchanged.join(",") === "held,sibling" &&
      synced.diffs[0]?.removed.length === 0 && synced.diffs[0]?.added.length === 0,
    synced.diffs[0]);

  for (const malformed of ["both", "empty"] as const) {
    held = malformed;
    const refused = await prepareCatalogTargets({ idpUrl: heldIdp, force: true });
    check(`an entry ${malformed === "both" ? "both registered and unavailable" : "with an empty reason"} refuses the whole snapshot`,
      refused.results[0]?.state === "failed" && findMesh("held")?.server === heldBefore?.server, refused.results[0]);
  }

  held = "registered";
  const restored = await prepareCatalogTargets({ idpUrl: heldIdp, force: true });
  check("the space serving again clears its reason and keeps its credential",
    restored.results[0]?.state === "updated" && findMesh("held")?.catalogError === undefined && restored.diffs[0]?.unavailable.length === 0 &&
      readFileSync(findMesh("held")!.userAuth!.sentinelCredsPath!, "utf8") === heldCreds,
    { result: restored.results[0], held: findMesh("held") });
  if (priorHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = priorHome;
  server.close();
}

// ---- the reject matrix ----
console.log("D) denies, expiry, revocation");
await rejects("a client id the operator didn't pin is refused at /device/code",
  () => loginDeciding("approve", "evil-cli"), "refused the device authorization");
await rejects("a deny at the verification page is a legible throw, not a retry loop",
  () => loginDeciding("deny"), "denied");

{
  // A second, short-fuse IdP instance: the device code dies before anyone approves.
  let h2: ReturnType<typeof toNodeHandler> | undefined;
  const s2 = createServer((req, res) => h2!(req, res));
  await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
  const origin2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
  const auth2 = betterAuth({
    baseURL: origin2,
    secret: "smoke-only-better-auth-secret-0123456789",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], deviceCode: [] }),
    plugins: [deviceAuthorization({ expiresIn: "1s", interval: "1s" })],
  });
  h2 = toNodeHandler(auth2);
  await rejects("an unapproved device code expires into a legible throw",
    () => deviceLogin({ idpUrl: `${origin2}/api/auth`, clientId: CLIENT_ID, onPrompt: () => {} }), "expired");
  s2.close();
}

console.log("D2) a poll the provider could not answer waits for the next one, until the code's own expiry");
{
  // A scripted IdP whose second /device/token poll fails the way a restarting edge does, then approves.
  // `http502` fails every poll after the first; the two stalls leave the first poll open.
  let polls = 0;
  let failure: "html521" | "drop" | "http502" | "headers" | "body" | "timeout" | "refusal" | "plain" = "plain";
  const pollStartedAt: number[] = [], pollClosedAt: number[] = [];
  const jwtFor = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub, iss: "x" })).toString("base64url")}.sig`;
  const idp = createServer((req, res) => {
    const route = new URL(req.url!, "http://x").pathname;
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    if (route === "/api/auth/device/code") {
      const lifetime = failure === "http502" ? 4 : failure === "headers" || failure === "body" ? 3.0005 : 30;
      return send(200, { device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: lifetime, interval: 1 });
    }
    if (route === "/api/auth/device/token") {
      polls++;
      if (failure === "timeout") {
        const index = polls - 1;
        pollStartedAt[index] = performance.now();
        if (polls <= 2) {
          res.once("close", () => { pollClosedAt[index] = performance.now(); });
          req.resume();
          return;
        }
      }
      if (failure === "headers") return;
      if (failure === "body") return void res.writeHead(200, { "content-type": "application/json" }).write("{");
      if (polls >= 2 && failure === "http502") return void res.writeHead(502, { "content-type": "text/html" }).end("<html>Bad gateway</html>");
      if (polls === 2 && failure === "html521") return void res.writeHead(521, { "content-type": "text/html" }).end("<html>Web server is down</html>");
      if (polls === 1 && failure === "refusal") return void res.writeHead(400, { "content-type": "application/json" }).write('{"error":');
      if (polls === 2 && failure === "drop") return void req.socket.destroy();
      return polls >= 3 ? send(200, { access_token: "opaque-unanswered-session", expires_in: 3600 }) : send(400, { error: "authorization_pending" });
    }
    if (route === "/api/auth/token") return send(200, { token: jwtFor("unanswered-user") });
    send(404, {});
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const uBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;
  for (const kind of ["html521", "drop"] as const) {
    polls = 0; failure = kind;
    const session = await deviceLogin({ idpUrl: uBase, clientId: CLIENT_ID, onPrompt: () => {} }).then((r) => r, (e) => e);
    check(`a ${kind === "html521" ? "proxy's HTTP 521 page" : "dropped connection"} on one poll does not end the sign-in, the next poll completes it`,
      !(session instanceof Error) && session.token === "opaque-unanswered-session" && polls === 3, { session: String(session?.message ?? session?.token), polls });
  }
  polls = 0; failure = "http502";
  const unavailable = await deviceLogin({ idpUrl: uBase, clientId: CLIENT_ID, onPrompt: () => {} }).then(() => undefined, (e) => e);
  check("a provider still unanswered when the code expires is refused as unreachable, not as an expiry the person caused",
    unavailable instanceof IdpUnreachableError && /HTTP 502 while waiting for approval/.test(unavailable.message) && polls >= 2, { err: String(unavailable), polls });
  const previousTimeout = process.env.COTAL_IDP_TIMEOUT_MS;
  process.env.COTAL_IDP_TIMEOUT_MS = "12000";
  try {
    for (const kind of ["headers", "body"] as const) {
      polls = 0; failure = kind;
      let grantedAt = 0;
      const error = await deviceLogin({ idpUrl: uBase, clientId: CLIENT_ID, onPrompt: () => { grantedAt = performance.now(); } }).then(() => undefined, (e) => e);
      const elapsed = performance.now() - grantedAt;
      check(`a device poll stalled at ${kind} is cut off by the grant lifetime`, grantedAt > 0 && elapsed < 8_000 && polls === 1 &&
        error instanceof IdpUnreachableError && /timed out/.test(error.message), { elapsed, polls, err: String(error) });
    }
    process.env.COTAL_IDP_TIMEOUT_MS = "1200";
    polls = 0; failure = "timeout";
    const session = await deviceLogin({ idpUrl: uBase, clientId: CLIENT_ID, onPrompt: () => {} }).then((r) => r, (e) => e);
    const firstWait = (pollStartedAt[1] ?? 0) - (pollClosedAt[0] ?? Infinity);
    const secondWait = (pollStartedAt[2] ?? 0) - (pollClosedAt[1] ?? Infinity);
    check("two device poll timeouts double the waits before retry and approval still works", polls === 3 && firstWait >= 1_800 && secondWait >= 3_800 &&
      !(session instanceof Error) && session.token === "opaque-unanswered-session", { polls, firstWait, secondWait });
    polls = 0; failure = "refusal";
    const after = await deviceLogin({ idpUrl: uBase, clientId: CLIENT_ID, onPrompt: () => {} }).then((r) => r, (e) => e);
    check("a refusal that stalls mid-body on one poll does not end the sign-in", polls === 3 && !(after instanceof Error) && after.token === "opaque-unanswered-session", { polls, after: String(after?.message ?? after?.token) });
  } finally {
    if (previousTimeout === undefined) delete process.env.COTAL_IDP_TIMEOUT_MS;
    else process.env.COTAL_IDP_TIMEOUT_MS = previousTimeout;
    idp.closeAllConnections();
    idp.close();
  }
}

console.log("D3) an approval shortly before the code expires is still found");
await Promise.all([
  // At a steady interval the last poll is at 6 s, before the approval.
  { lifetime: 8.5, interval: 3, approvedAt: 6_300, name: "an approval 2.2 s before the expiry signs in, and no poll comes before the interval" },
  // The regular polls at 5 s and 10 s both fit, and the second one finds the approval.
  { lifetime: 11, interval: 5, approvedAt: 9_500, name: "an approval 1.5 s before the expiry is found by the regular poll after it" },
].map(async ({ lifetime, interval, approvedAt, name }) => {
  const polledAt: number[] = [];
  let grantedAt = 0;
  const idp = createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    const route = new URL(req.url!, "http://x").pathname;
    if (route === "/api/auth/device/code") {
      grantedAt = performance.now();
      return send(200, { device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: lifetime, interval });
    }
    const at = performance.now() - grantedAt;
    polledAt.push(at);
    return at >= approvedAt ? send(200, { access_token: "opaque-late-session", expires_in: 3600 }) : send(400, { error: "authorization_pending" });
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const session = await deviceLogin({ idpUrl: `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`, clientId: CLIENT_ID, onPrompt: () => {} })
    .then((r) => r, (e) => e);
  check(name, !(session instanceof Error) && session.token === "opaque-late-session" && polledAt.every((at, i) => at - (polledAt[i - 1] ?? 0) >= interval * 1000 - 50),
    { session: String(session?.message ?? session?.token), polledAt: polledAt.map(Math.round) });
  idp.closeAllConnections();
  idp.close();
}));

// ---- a hostile / broken IdP: the client must refuse, never spin or cache ----
console.log("E) hostile-IdP responses");
{
  // A minimal fake IdP whose responses the smoke scripts per-path — the surface a MALICIOUS
  // (not merely misconfigured) IdP controls.
  let script: Record<string, { status: number; body: unknown }> = {};
  const fake = createServer((req, res) => {
    const route = new URL(req.url!, "http://x").pathname;
    const r = script[route] ?? { status: 404, body: {} };
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(JSON.stringify(r.body));
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/auth`;
  const grantBody = (over: Record<string, unknown>) => ({
    device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc",
    expires_in: 60, interval: 1, ...over,
  });

  script = { "/api/auth/device/code": { status: 200, body: grantBody({ interval: "abc" }) } };
  await rejects("a non-numeric poll interval is refused before any poll (no ~1ms tight loop)",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed device grant");
  script = { "/api/auth/device/code": { status: 200, body: grantBody({ interval: 1e9 }) } };
  await rejects("an absurd poll interval is refused, not obeyed as a silent hang",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed device grant");
  script = { "/api/auth/device/code": { status: 200, body: grantBody({ expires_in: 1e12 }) } };
  await rejects("an absurd device-code lifetime is refused (no unbounded poll loop)",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed device grant");
  script = { "/api/auth/device/code": { status: 200, body: grantBody({ user_code: "" }) } };
  await rejects("an empty user code is refused before the human is prompted with it",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed device grant");
  script = {
    "/api/auth/device/code": { status: 200, body: grantBody({}) },
    "/api/auth/device/token": { status: 200, body: { access_token: "tok", expires_in: Number.POSITIVE_INFINITY } },
  };
  await rejects("a non-finite session lifetime in the token response is refused",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed token response");
  script = {
    "/api/auth/device/code": { status: 200, body: grantBody({}) },
    "/api/auth/device/token": { status: 200, body: { access_token: "opaque-session", expires_in: 1e12 } },
  };
  await rejects("an absurd (finite but unbounded) session lifetime is refused, not echoed as 'until year 33000'",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed token response");

  script = { "/api/auth/device/code": { status: 200, body: grantBody({}) }, "/api/auth/device/token": { status: 200, body: null } };
  await rejects("a token response of null is refused in words",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "malformed token response");

  // Prove-then-save: a device flow that "succeeds" but whose session can't mint a JWT must
  // leave NO cache entry — otherwise requireIdpSession would pass the no-fallback gate on a dud.
  const dudDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-dud-"));
  script = {
    "/api/auth/device/code": { status: 200, body: grantBody({}) },
    "/api/auth/device/token": { status: 200, body: { access_token: "dud-session", expires_in: 3600 } },
    "/api/auth/token": { status: 401, body: {} },
  };
  await rejects("establishIdpSession: a session that can't mint a JWT fails the login legibly",
    () => establishIdpSession({ dir: dudDir, idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "run `cotal login");
  check("… and leaves NO cache entry behind (prove-then-save)", loadIdpSession(dudDir, fakeBase) === undefined);

  // A JWT handed back as the device access token breaks the revocation model — refuse it (DiD).
  const jwtish = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  script = {
    "/api/auth/device/code": { status: 200, body: grantBody({}) },
    "/api/auth/device/token": { status: 200, body: { access_token: jwtish, expires_in: 3600 } },
  };
  await rejects("a JWT returned as the device access token is refused (revocation-model DiD)",
    () => deviceLogin({ idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "opaque revocable handle");

  // /token 200 with a non-JWT body must be a legible refusal, not jose's raw "Invalid JWT".
  const garbageDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-garbage-"));
  script = {
    "/api/auth/device/code": { status: 200, body: grantBody({}) },
    "/api/auth/device/token": { status: 200, body: { access_token: "opaque-session", expires_in: 3600 } },
    "/api/auth/token": { status: 200, body: { token: "not-a-jwt" } },
  };
  await rejects("a /token value that isn't a JWT is refused legibly (not a raw jose error)",
    () => establishIdpSession({ dir: garbageDir, idpUrl: fakeBase, clientId: CLIENT_ID, onPrompt: () => {} }), "not a decodable JWT");
  check("… and the garbage /token session leaves no cache entry", loadIdpSession(garbageDir, fakeBase) === undefined);
  fake.close();
}

// ---- a hung IdP: the per-request timeout is what makes "never a silent hang" true ----
{
  const hang = createServer(() => { /* accept the connection, never respond */ });
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
  const hangBase = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/api/auth`;
  const prev = process.env.COTAL_IDP_TIMEOUT_MS;
  process.env.COTAL_IDP_TIMEOUT_MS = "300";
  await rejects("a hung IdP times out instead of stalling fetchIdpJwt forever (the non-interactive gate)",
    () => fetchIdpJwt(hangBase, "sess"), "timed out");
  if (prev === undefined) delete process.env.COTAL_IDP_TIMEOUT_MS;
  else process.env.COTAL_IDP_TIMEOUT_MS = prev;
  hang.closeAllConnections();
  hang.close();
}
{
  // A subtler hang: headers flushed, then the BODY stalls — the abort fires inside res.json(),
  // outside idpFetch's catch. It must still surface the legible "idp request to …" sentence.
  const stall = createServer((req, res) => {
    if (req.url?.endsWith("/device/code")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.write('{"error":');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"token":"eyJ'); // partial JSON, deliberately never ended
  });
  await new Promise<void>((r) => stall.listen(0, "127.0.0.1", r));
  const stallBase = `http://127.0.0.1:${(stall.address() as AddressInfo).port}/api/auth`;
  const prev = process.env.COTAL_IDP_TIMEOUT_MS;
  process.env.COTAL_IDP_TIMEOUT_MS = "300";
  await rejects("an IdP that stalls mid-body is a legible timeout, not a raw body-read error",
    () => fetchIdpJwt(stallBase, "sess"), "idp request to");
  const cut = await deviceLogin({ idpUrl: stallBase, clientId: CLIENT_ID, onPrompt: () => {} }).catch((error: unknown) => error);
  check("a refusal that stalls mid-body is no answer", cut instanceof IdpUnreachableError && !isNotCotal(cut) && /timed out reading the response body/.test(cut.message), String(cut));
  if (prev === undefined) delete process.env.COTAL_IDP_TIMEOUT_MS;
  else process.env.COTAL_IDP_TIMEOUT_MS = prev;
  stall.closeAllConnections();
  stall.close();
}

// ---- revocation: the whole point of caching the session, not the JWT ----
{
  await revokeIdpSession(base, session.token);
  await rejects("a revoked session can no longer mint JWTs — the 401 says exactly how to recover",
    () => fetchIdpJwt(base, session.token), "run `cotal login");
  check("revoking an already-dead session is idempotent (goal state reached)",
    await revokeIdpSession(base, session.token).then(() => true));
  await rejects("garbage bearer is the same legible 401 path", () => fetchIdpJwt(base, "not-a-session"), "run `cotal login");
}
{
  // A non-401 sign-out failure is NOT the goal state (the server-side session may still be alive),
  // so revokeIdpSession must throw loudly — this is the signal `cotal logout` keys off to KEEP the
  // local session for a retry rather than silently dropping the handle.
  let signOuts = 0;
  let redirect = false;
  let maintenance = 0;
  const so = createServer((req, res) => {
    if (req.url === "/maintenance") { maintenance++; res.writeHead(200).end("Maintenance"); return; }
    if (redirect) { res.writeHead(302, { location: "/maintenance" }).end(); return; }
    signOuts++; res.writeHead(503, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => so.listen(0, "127.0.0.1", r));
  const soBase = `http://127.0.0.1:${(so.address() as AddressInfo).port}/api/auth`;
  redirect = true;
  await rejects("sign-out refuses a redirect to a successful response", () => revokeIdpSession(soBase, "sess"), "HTTP 302");
  check("the redirect target received nothing", maintenance === 0);
  redirect = false;
  await rejects("a non-401 sign-out failure is a loud throw (server-side session may still be alive)",
    () => revokeIdpSession(soBase, "sess"), "may still be alive");
  // The command keeps the login on that failure and names `--local`, which clears it here without
  // contacting the provider.
  const logoutHome = mkdtempSync(join(tmpdir(), "cotal-logout-"));
  saveIdpSession(logoutHome, soBase, { token: "cached-login", expiresAt: Date.now() / 1000 + 600 });
  // Asynchronous, so this process's sign-out server can answer the child.
  // Its own runtime folder keeps the command off a Cotal service that runs on this computer.
  const cli = (...args: string[]) => new Promise<{ status: number | null; stdout: string; envelope?: { outcome?: string; noOp?: boolean; result?: { serverRevoked?: boolean; localLoginCleared?: boolean; localLogin?: string; daemonNotice?: string } | null; error?: { code?: string; remedy?: string } }; stderr: string }>((done) => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts"), "logout", "--idp", soBase, ...(args.includes("--plain") ? [] : ["--json"]), ...args],
      { env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: logoutHome, COTAL_HOME: logoutHome, XDG_CONFIG_HOME: join(logoutHome, "xdg"), XDG_RUNTIME_DIR: logoutHome, COTAL_SKIP_CONNECTOR_SEED: "1" }, encoding: "utf8", timeout: 60_000 },
      (error, stdout, stderr) => {
        let envelope;
        try { envelope = JSON.parse(stdout); } catch { envelope = undefined; }
        done({ status: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, envelope, stderr: stderr.slice(0, 400) });
      });
  });
  const before = signOuts;
  const kept = await cli();
  check("logout on an unconfirmed sign-out exits 3, keeps the login and names --local",
    kept.status === 3 && kept.envelope?.error?.code === "OPERATION_UNKNOWN" && (kept.envelope.error.remedy ?? "").includes(`cotal logout --idp ${soBase} --local`) && loadIdpSession(logoutHome, soBase) !== undefined, kept);
  const local = await cli("--local");
  check("logout --local clears the login without contacting the provider",
    local.status === 0 && local.envelope?.result?.serverRevoked === false && local.envelope.result.localLoginCleared === true && loadIdpSession(logoutHome, soBase) === undefined && signOuts === before + 1, { local, signOuts, before });
  const absent = await cli("--local");
  check("logout cleared omits stale daemonNotice", local.status === 0 && local.envelope?.result?.daemonNotice === undefined, local);
  check("logout already absent reports no-op without stale daemonNotice", absent.status === 0 && absent.envelope?.outcome === "no-op" && absent.envelope.result?.localLogin === "absent" && absent.envelope.result.daemonNotice === undefined, absent);
  saveIdpSession(logoutHome, soBase, { token: "cached-login-2", expiresAt: Date.now() / 1000 + 600 });
  const plainLocal = await cli("--local", "--plain");
  check("logout --local --plain prints computer sign-out guidance without service-disconnect step", plainLocal.status === 0 && plainLocal.stdout.includes("Signed out on this computer") && plainLocal.stdout.includes("Sign in again to use this computer from your spaces.") && !plainLocal.stdout.includes("service-disconnect"), plainLocal);
  so.close();
}

server.close();

// ---- caller cancellation ----
console.log("G) caller cancellation (AbortSignal): stops this local sign-in, revokes nothing remotely");
{
  // A scripted IdP that counts every request per route, can hold /token open, and approves only
  // when told. Cancellation is asserted on what the client SENDS and what it WRITES, not on timing.
  const hits: Record<string, number> = {};
  let approved = false;
  let tokenGate: Promise<void> | undefined;
  const jwtFor = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub, iss: "x" })).toString("base64url")}.sig`;
  const idp = createServer(async (req, res) => {
    const route = new URL(req.url!, "http://x").pathname;
    hits[route] = (hits[route] ?? 0) + 1;
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    if (route === "/api/auth/device/code")
      return send(200, { device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: 60, interval: 1 });
    if (route === "/api/auth/device/token")
      return approved ? send(200, { access_token: "opaque-cancel-session", expires_in: 3600 }) : send(400, { error: "authorization_pending" });
    if (route === "/api/auth/token") {
      if (tokenGate) await tokenGate;
      return send(200, { token: jwtFor("cancel-user") });
    }
    send(404, {});
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const cBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;
  const reset = () => { for (const k of Object.keys(hits)) delete hits[k]; approved = false; tokenGate = undefined; };
  const isCancel = (e: unknown) => e instanceof IdpLoginCancelled && !(e instanceof IdpUnreachableError);

  // 1. Aborted before start: nothing is sent.
  reset();
  {
    const ac = new AbortController();
    ac.abort();
    const err = await deviceLogin({ idpUrl: cBase, clientId: CLIENT_ID, onPrompt: () => {}, signal: ac.signal }).then(() => undefined, (e) => e);
    check("an already-aborted signal is refused as a cancellation before any IdP request", isCancel(err) && Object.keys(hits).length === 0, { err: String(err), hits });
  }

  // 2. Aborted during the poll wait: settles within the interval, and no further poll is sent.
  reset();
  {
    const ac = new AbortController();
    const t0 = performance.now();
    const p = deviceLogin({ idpUrl: cBase, clientId: CLIENT_ID, onPrompt: () => {}, signal: ac.signal }).then(() => undefined, (e) => e);
    await new Promise((r) => setTimeout(r, 1300)); // after the first poll, inside the second wait
    const pollsAtAbort = hits["/api/auth/device/token"] ?? 0;
    ac.abort();
    const err = await p;
    const settledMs = performance.now() - t0 - 1300;
    await new Promise((r) => setTimeout(r, 1500)); // a missed abort would poll again here
    check("abort during the poll wait rejects as a cancellation, not as unreachable or expired", isCancel(err), String(err));
    check("… settles promptly (well under one poll interval)", settledMs < 500, { settledMs });
    check("… and sends no poll after the abort", pollsAtAbort >= 1 && (hits["/api/auth/device/token"] ?? 0) === pollsAtAbort, { pollsAtAbort, hits });
  }

  // 3. Aborted while the prompt is still open: the prompt race honours it and no poll starts.
  reset();
  {
    const ac = new AbortController();
    const p = deviceLogin({ idpUrl: cBase, clientId: CLIENT_ID, onPrompt: () => new Promise<void>(() => { setTimeout(() => ac.abort(), 50); }), signal: ac.signal }).then(() => undefined, (e) => e);
    const err = await p;
    check("abort while the prompt is unsettled rejects as a cancellation and never polls", isCancel(err) && (hits["/api/auth/device/token"] ?? 0) === 0, { err: String(err), hits });
  }

  // 4. Approved, then aborted while the session's JWT proof is in flight: nothing is persisted.
  reset();
  {
    const cDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-cancel-"));
    const ac = new AbortController();
    let release!: () => void;
    tokenGate = new Promise<void>((r) => { release = r; });
    approved = true;
    const p = establishIdpSession({ dir: cDir, idpUrl: cBase, clientId: CLIENT_ID, onPrompt: () => {}, signal: ac.signal }).then(() => undefined, (e) => e);
    while ((hits["/api/auth/token"] ?? 0) === 0) await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    release();
    const err = await p;
    check("abort after approval, before persistence, rejects as a cancellation", isCancel(err), String(err));
    check("… and persists nothing: no session file, no catalog file", readdirSync(cDir).length === 0, readdirSync(cDir));
  }

  // 5. With no signal, behaviour is unchanged: the same flow completes and persists.
  reset();
  {
    const okDir = mkdtempSync(join(tmpdir(), "cotal-login-smoke-nosignal-"));
    approved = true;
    const est = await establishIdpSession({ dir: okDir, idpUrl: cBase, clientId: CLIENT_ID, onPrompt: () => {} });
    check("without a signal the same flow completes and persists (existing callers unchanged)",
      est.sub === "cancel-user" && loadIdpSession(okDir, cBase)?.token === "opaque-cancel-session");
    const catalogs = join(okDir, "space-catalogs.json");
    const accounts = () => (JSON.parse(readFileSync(catalogs, "utf8")) as { accounts: Record<string, Record<string, unknown> | null> }).accounts;
    const [[key, written]] = Object.entries(accounts()) as [[string, Record<string, unknown>]];
    writeFileSync(catalogs, JSON.stringify({ ver: 1, accounts: { earlier: null, [key]: { failing: true } } }));
    const [failure] = await prepareIdpSpaceCatalogs({ dir: okDir, idpUrl: cBase, force: true, validate: () => {}, apply: () => {} });
    const command = /run `cotal ([^`]+)` to sign in again, with COTAL_HOME set to the file's folder /.exec(failure?.error ?? "")?.[1];
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), HOME: okDir, USERPROFILE: okDir, XDG_CONFIG_HOME: join(okDir, "config"), COTAL_HOME: okDir, DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" };
    reset();
    approved = true;
    await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts"), ...(command ?? "").split(" ")], { cwd: okDir, env, timeout: 60_000 });
    const { earlier, [key]: again } = accounts();
    check("the command printed for a damaged record, run with COTAL_HOME set to its folder, writes a new record and leaves the others",
      command === `login --idp ${cBase}` && earlier === null &&
        isDeepStrictEqual({ ...again, advertisementCheckedAt: 0 }, { ...written, advertisementCheckedAt: 0 }), { command, earlier, again });
  }
  idp.close();
}
{
  // 6 and 7. An error response whose body stalls: the IdP flushes non-OK headers, then never sends
  // the body. A caller abort during that body read is a cancellation, on the first request and on
  // a poll alike, never a generic error or an "unreachable".
  let stallOn: "code" | "token" = "code";
  const held = new Set<import("node:http").ServerResponse>();
  const hits: Record<string, number> = {};
  const stall = createServer((req, res) => {
    const route = new URL(req.url!, "http://x").pathname;
    hits[route] = (hits[route] ?? 0) + 1;
    if (route === "/api/auth/device/code" && stallOn === "token") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: 60, interval: 1 }));
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.flushHeaders();
    held.add(res); // the body never comes
  });
  await new Promise<void>((r) => stall.listen(0, "127.0.0.1", r));
  const sBase = `http://127.0.0.1:${(stall.address() as AddressInfo).port}/api/auth`;
  const abortAfterHeaders = async (route: string): Promise<unknown> => {
    const ac = new AbortController();
    const p = deviceLogin({ idpUrl: sBase, clientId: CLIENT_ID, onPrompt: () => {}, signal: ac.signal }).then(() => undefined, (e) => e);
    while ((hits[route] ?? 0) === 0) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    return p;
  };
  const cancelledClass = (e: unknown) => e instanceof IdpLoginCancelled;

  stallOn = "code";
  const codeErr = await abortAfterHeaders("/api/auth/device/code");
  check("abort while a /device/code error body stalls rejects as a cancellation", cancelledClass(codeErr), String(codeErr));

  stallOn = "token";
  const pollErr = await abortAfterHeaders("/api/auth/device/token");
  check("abort while a /device/token error body stalls rejects as a cancellation", cancelledClass(pollErr), String(pollErr));

  for (const r of held) r.destroy();
  stall.close();
}

// ---- the in-process JWT hold ----
console.log("H) /token is posted once per (IdP, session) within the hold, never for a failure");
{
  // A loopback IdP that counts /token hits per session and mints whatever `exp` the cell asks for.
  const hits: Record<string, number> = {};
  let expIn = 900; // seconds from now; Better Auth's default JWT lifetime is 15 minutes
  let status = 200;
  let body: unknown;
  const mint = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub, iss: "x", exp: Math.floor(Date.now() / 1000) + expIn })).toString("base64url")}.sig`;
  let tokenGate: Promise<void> | undefined;
  const idp = createServer(async (req, res) => {
    const route = new URL(req.url!, "http://x").pathname;
    const send = (s: number, b: unknown) => { res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b)); };
    if (route === "/api/auth/device/code")
      return send(200, { device_code: "d", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: 60, interval: 1 });
    if (route === "/api/auth/device/token") return send(200, { access_token: "hold-cancel", expires_in: 3600 });
    const session = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    hits[session] = (hits[session] ?? 0) + 1;
    if (tokenGate) await tokenGate;
    send(status, body ?? { token: mint(`user-${session}`) });
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const hBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;

  const a1 = await fetchIdpJwt(hBase, "hold-a");
  const a2 = await fetchIdpJwt(hBase, "hold-a");
  const a3 = await fetchIdpJwt(`${hBase}/`, "hold-a"); // the key normalizes the IdP URL
  check("three sequential calls for one session post /token once and hand back the same JWT", hits["hold-a"] === 1 && a1 === a2 && a2 === a3, hits);
  await fetchIdpJwt(hBase, "hold-b");
  check("another session is its own entry", hits["hold-b"] === 1 && hits["hold-a"] === 1, hits);

  const burst = await Promise.all(Array.from({ length: 8 }, () => fetchIdpJwt(hBase, "hold-c")));
  check("eight concurrent callers share one request", hits["hold-c"] === 1 && new Set(burst).size === 1, hits);

  expIn = 31; // held for exp minus the 30 s margin: about one second
  await fetchIdpJwt(hBase, "hold-short");
  await fetchIdpJwt(hBase, "hold-short");
  check("a JWT is held no longer than its exp minus the margin", hits["hold-short"] === 1, hits);
  await new Promise((r) => setTimeout(r, 1300));
  await fetchIdpJwt(hBase, "hold-short");
  check("… and is fetched again once that passes", hits["hold-short"] === 2, hits);

  expIn = 20; // inside the margin: nothing to hold
  await fetchIdpJwt(hBase, "hold-none");
  await fetchIdpJwt(hBase, "hold-none");
  check("a JWT expiring inside the margin is never held", hits["hold-none"] === 2, hits);
  expIn = 900;

  body = { token: "not-a-jwt" };
  await fetchIdpJwt(hBase, "hold-opaque");
  await fetchIdpJwt(hBase, "hold-opaque");
  check("a /token value with no decodable exp is never held", hits["hold-opaque"] === 2, hits);
  body = undefined;

  status = 429;
  await rejects("a rate-limited /token is the same HTTP error as before", () => fetchIdpJwt(hBase, "hold-429"), "/token failed (HTTP 429)");
  await rejects("… and is not held: the next call posts again", () => fetchIdpJwt(hBase, "hold-429"), "HTTP 429");
  status = 200;
  await fetchIdpJwt(hBase, "hold-429");
  check("… and succeeds as soon as the IdP does", hits["hold-429"] === 3, hits);

  status = 401;
  await rejects("a 401 keeps its recovery message", () => fetchIdpJwt(hBase, "hold-401"), "run `cotal login --idp");
  status = 200;

  // One caller's abort rejects nobody else: a cancellable call (the login proof) makes its own
  // request instead of sharing one with a concurrent caller that has no signal.
  {
    let release!: () => void;
    tokenGate = new Promise<void>((r) => { release = r; });
    const ac = new AbortController();
    const cancellable = establishIdpSession({ dir: mkdtempSync(join(tmpdir(), "cotal-login-smoke-hold-")), idpUrl: hBase, clientId: CLIENT_ID, onPrompt: () => {}, signal: ac.signal }).then(() => undefined, (e) => e);
    while ((hits["hold-cancel"] ?? 0) === 0) await new Promise((r) => setTimeout(r, 20));
    const plain = fetchIdpJwt(hBase, "hold-cancel").then((jwt) => ({ jwt }), (e) => ({ err: String(e) }));
    while ((hits["hold-cancel"] ?? 0) < 2) await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const cancelled = await cancellable;
    release();
    const plainResult = await plain;
    check("a cancellable call makes its own request, so its abort rejects nobody else", cancelled instanceof IdpLoginCancelled && "jwt" in plainResult && hits["hold-cancel"] === 2, { cancelled: String(cancelled), plainResult, hits });
    tokenGate = undefined;
  }
  idp.close();
}

// The first-enable JWKS check, through the provider's read-only preflight that `up --user-auth`
// and preparation call, refuses a redirect to another origin or the same one, and the place it
// points to gets no request. A key set served at <base>/jwks itself still passes.
{
  const hits: string[] = [];
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const key = await exportJWK(pair.publicKey), privateKey = await exportJWK(pair.privateKey);
  const other = await exportJWK((await generateKeyPair("ES256")).publicKey);
  const keys: Record<string, unknown[]> = {
    "/d/jwks": [other, key], "/empty/jwks": [], "/wrong-alg/jwks": [other, { ...key, alg: "ES256" }],
    "/malformed/jwks": [{ ...key, x: "bad" }], "/private/jwks": [privateKey], "/encryption/jwks": [{ ...key, use: "enc" }],
    "/missing-verify/jwks": [{ ...key, key_ops: ["sign"] }],
  };
  const elsewhere = createServer((req, res) => { hits.push(`elsewhere ${req.url}`); res.writeHead(200, { "content-type": "application/json" }).end('{"keys":[]}'); });
  await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
  const elsewhereBase = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
  const pinned = createServer((req, res) => {
    hits.push(`pinned ${req.url}`);
    if (req.url === "/x/jwks") res.writeHead(302, { location: `${elsewhereBase}/jwks` }).end();
    else if (req.url === "/s/jwks") res.writeHead(302, { location: "/real/jwks" }).end();
    else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: keys[req.url ?? ""] ?? [] }));
  });
  await new Promise<void>((r) => pinned.listen(0, "127.0.0.1", r));
  const pinnedBase = `http://127.0.0.1:${(pinned.address() as AddressInfo).port}`;
  const preflight = (path: string) => cotalAuthProvider.preflightServer!({ space: "jwks", dir: mkdtempSync(join(tmpdir(), "cotal-login-smoke-jwks-")), idpUrl: `${pinnedBase}${path}` });
  const cross = await preflight("/x");
  check("a first enable refuses a JWKS redirect to another origin, and that origin gets no request",
    !cross.ok && cross.reason === "unavailable" && cross.message.includes(`answered ${pinnedBase}/x/jwks with HTTP 302, a redirect; redirects are refused`) && !hits.some((hit) => hit.startsWith("elsewhere")), { cross, hits });
  const same = await preflight("/s");
  check("  and one to the same origin, whose target gets no request",
    !same.ok && same.reason === "unavailable" && same.message.includes("HTTP 302, a redirect; redirects are refused") && !hits.includes("pinned /real/jwks"), { same, hits });
  check("  a key set with an Ed25519 verification key and other algorithms passes", (await preflight("/d")).ok, hits);
  for (const path of ["/empty", "/wrong-alg", "/malformed", "/private", "/encryption", "/missing-verify"]) {
    const verdict = await preflight(path);
    check(`  ${path} refuses when its set has no usable Ed25519 key`, !verdict.ok && verdict.reason === "unavailable"
      && verdict.message.includes("did not return a usable Ed25519 signing key"), verdict);
  }
  pinned.close();
  elsewhere.close();
}

// The provider's token and device routes carry the saved session token, the client id and the
// device code, so none of them follows a redirect, and the place a redirect points to gets no request.
// Each site is its own block of cells, so a failure at one does not hide the others.
console.log("Z) the token and device routes refuse a redirect");
{
  type Route = "token" | "code" | "poll";
  const first: Record<Route, number> = { token: 0, code: 0, poll: 0 };
  const second = { hits: 0, methods: [] as string[], bytes: [] as number[], withDeviceCode: 0, withClientId: 0, withAuthorization: 0 };
  let redirect: { route: Route; status: number } | undefined;
  const elsewhere = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    second.hits++; second.methods.push(req.method ?? ""); second.bytes.push(raw.length);
    if (raw.includes("fixture-device-code")) second.withDeviceCode++;
    if (raw.includes(CLIENT_ID)) second.withClientId++;
    if (req.headers.authorization !== undefined) second.withAuthorization++;
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
  const elsewhereBase = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
  const paths: Record<string, Route> = { "/api/auth/token": "token", "/api/auth/device/code": "code", "/api/auth/device/token": "poll" };
  const idp = createServer((req, res) => {
    req.resume();
    const path = new URL(req.url!, "http://x").pathname;
    const route = paths[path];
    if (!route) return void res.writeHead(404).end();
    first[route]++;
    if (redirect?.route === route) return void res.writeHead(redirect.status, { location: `${elsewhereBase}${path}` }).end();
    const json = (body: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (route === "token") return json({ token: "fixture-redirect-proof" });
    if (route === "code") return json({ device_code: "fixture-device-code", user_code: "u", verification_uri: "v", verification_uri_complete: "vc", expires_in: 30, interval: 1 });
    json({ access_token: "opaque-redirect-session", expires_in: 3600 });
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;
  const attempt = async (site: string, route: Route, status: number | undefined, act: () => Promise<unknown>) => {
    first.token = first.code = first.poll = 0;
    second.hits = 0; second.methods = []; second.bytes = []; second.withDeviceCode = 0; second.withClientId = 0; second.withAuthorization = 0;
    redirect = status === undefined ? undefined : { route, status };
    const outcome = await act().then((value) => ({ value, error: undefined as unknown }), (error: unknown) => ({ value: undefined as unknown, error }));
    redirect = undefined;
    console.log(`  ${site} answered ${status ?? 200}: first listener ${first[route]} request(s), second listener ${second.hits} request(s) (methods ${second.methods.join(",") || "-"}, body bytes ${second.bytes.join(",") || "-"}, bodies carrying the device code ${second.withDeviceCode}, the client id ${second.withClientId}, requests with an authorization header ${second.withAuthorization})`);
    return outcome;
  };
  const refusal = (error: unknown, status: number, path: string): error is Error =>
    error instanceof Error && error.message.includes(`${path} answered ${status} with redirect Location`) && error.message.includes("redirects are refused");

  const proof = await attempt("session token route", "token", undefined, () => fetchIdpJwt(base, "sess-control"));
  check("the token route control still returns the proof and reaches nothing else", proof.value === "fixture-redirect-proof" && first.token === 1 && second.hits === 0, { first, second });
  const signIn = await attempt("device sign-in", "poll", undefined, () => deviceLogin({ idpUrl: base, clientId: CLIENT_ID, onPrompt: () => {} }));
  check("the device sign-in control still returns the session and reaches nothing else",
    (signIn.value as { token?: string } | undefined)?.token === "opaque-redirect-session" && first.code === 1 && first.poll === 1 && second.hits === 0, { first, second });

  for (const status of [307, 308, 302]) {
    const token = await attempt("session token route", "token", status, () => fetchIdpJwt(base, `sess-${status}`));
    check(`token route ${status}: the route is reached once`, first.token === 1, first);
    check(`token route ${status}: the redirect's target gets no request`, second.hits === 0, second);
    check(`token route ${status}: refused by name, as neither an outage nor a retry`, refusal(token.error, status, "/token") &&
      !(token.error instanceof IdpTokenServerError) && !(token.error instanceof IdpUnreachableError) && (token.error as { httpStatus?: number }).httpStatus === status, String(token.error));
  }
  for (const status of [307, 308, 302]) {
    const code = await attempt("device code route", "code", status, () => deviceLogin({ idpUrl: base, clientId: CLIENT_ID, onPrompt: () => {} }));
    check(`device code route ${status}: the route is reached once`, first.code === 1, first);
    check(`device code route ${status}: the redirect's target gets no request`, second.hits === 0, second);
    check(`device code route ${status}: refused by name, as a refused device authorization`, refusal(code.error, status, "/device/code") &&
      code.error instanceof IdpDeviceAuthorizationRefusedError && first.poll === 0, String(code.error));
    check(`device code route ${status}: known as an answer that isn't Cotal's`, isNotCotal(code.error), String(code.error));
  }
  for (const status of [307, 308, 302]) {
    const poll = await attempt("device token route", "poll", status, () => deviceLogin({ idpUrl: base, clientId: CLIENT_ID, onPrompt: () => {} }));
    check(`device token route ${status}: the route is reached once, and the poll stops there`, first.poll === 1 && first.code === 1, first);
    check(`device token route ${status}: the redirect's target gets no request`, second.hits === 0, second);
    check(`device token route ${status}: refused by name`, refusal(poll.error, status, "/device/token") && !(poll.error instanceof IdpUnreachableError), String(poll.error));
  }
  idp.close();
  elsewhere.close();
}

console.log(`\nlogin smoke: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
