/**
 * Connect limits (SPEC §10): the callout's per-actor, per-owner and per-host token buckets, the
 * signed `RATE_LIMITED` denial it journals, and the exchange's typed 429, against a REAL
 * operator-mode nats-server.
 *
 *   L1  the limiter alone, on an injected clock: burst, refill, an owner across its actors, a
 *       refusal spends nothing, `check` spends nothing, hosts apart, and bad limits refused.
 *   L2  the callout with counting hooks: an actor's connects pass up to its limit, and the next is a
 *       prompt Authorization Violation journaled as `RATE_LIMITED` with its retry-after, actor and
 *       owner, after no ledger or issuance work. The owner limit names the owner and the actor. An
 *       expired bearer is charged to its actor, and a bearer that does not verify to its host.
 *   L3  the shipped auth service started in this process with small limits: once the callout has
 *       limited an actor, its human exchange and its managed-agent exchange answer 429 with
 *       `{code, retryAfterSeconds, error}` and `Retry-After`, while another actor still mints.
 *   L4  the clients: the 429 becomes a `rate-limited` failure with its seconds, the bearer command's
 *       `retry-after` line rides its error, an endpoint whose bearer the broker refuses says so and
 *       retries inside its first backoff step, and a bearer source's `retryAfterSeconds` is waited out
 *       by the refresh timer and by a rebuild inside the wait.
 *
 * Run: pnpm smoke:connect-limit:auth  (needs nats-server on PATH)
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { CotalEndpoint, bearerCommandFailure, mintCreds, mintLifecycleUid, newIdentity, runAgentBearer, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  ConnectLimiter, ConnectRateLimited, USER_TOKEN_VER, actorLedgerDir, calloutPermissions, deriveOwnerForIdpSubject, deriveOwnerToken, grantActor,
  grantManagedActor, ledgerRowFilename, loadCalloutAuth, loadOwnerSecret, managedActorLedgerDir, newActorToken, startAuthCallout, startAuthService, type AuthServiceHandle,
} from "../src/index.js";
import { credentialFailure } from "@cotal-ai/workspace";
import { exchangeRateLimit } from "../src/response-json.js";
import { scrapeManagedExchangeRefusals } from "./_exchange-refusal-scraper.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const { check, finish } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const now = () => Math.floor(Date.now() / 1000);
/** The principal and reason of each `outcome=denied` line the callout writes. */
const denials = (lines: string[]) => lines.flatMap((l) => {
  const m = /^auth callout: level=\w+ outcome=denied .* owner=(\S+) actor=(\S+) .* reason=("(?:[^"\\]|\\.)*")$/.exec(l);
  return m ? [{ owner: m[1]!, actor: m[2]!, reason: JSON.parse(m[3]!) as string }] : [];
});
const refusal = (fn: () => void): ConnectRateLimited | undefined => {
  try { fn(); return undefined; } catch (e) { if (e instanceof ConnectRateLimited) return e; throw e; }
};

// ---- L1: the limiter alone ------------------------------------------------------------------------
console.log("L1) the limiter on an injected clock");
{
  const t0 = 1_000_000;
  const lim = new ConnectLimiter({ actorPerMinute: 3, ownerPerMinute: 5, hostPerMinute: 2 });
  const a = { owner: "u_owner", actor: "a" }, b = { owner: "u_owner", actor: "b" };
  for (let i = 0; i < 3; i++) lim.take(a, t0);
  const r = refusal(() => lim.take(a, t0));
  check("an actor's burst is its per-minute limit, and the next connect is refused", r?.code === "RATE_LIMITED", r);
  check("the refusal waits one refill: 60s / 3 = 20s", r?.retryAfterSeconds === 20, r?.retryAfterSeconds);
  check("the refusal names the actor and the owner, and its limit is the actor's", r?.message === "actor a of owner u_owner is over its limit of 3 connects a minute" && r.limit === "actor", r);
  check("refusals spend nothing: the owner still has 2 of 5 for another actor", refusal(() => { lim.take(b, t0); lim.take(b, t0); }) === undefined);
  const o = refusal(() => lim.take(b, t0));
  check("the owner's limit holds across its actors and names both, and its limit is the owner's", o?.message === "owner u_owner is over its limit of 5 connects a minute (actor b)" && o.limit === "owner", o);
  check("a bucket refills at its rate: one connect for the actor after 20s", refusal(() => lim.check(a, t0 + 20_000)) === undefined);
  check("the longer wait wins when both buckets are short", refusal(() => lim.check(a, t0 + 5_000))?.retryAfterSeconds === 15);
  const lim2 = new ConnectLimiter({ actorPerMinute: 1 });
  lim2.check({ owner: "u_x", actor: "c" }, t0);
  lim2.check({ owner: "u_x", actor: "c" }, t0);
  check("check spends nothing", refusal(() => lim2.take({ owner: "u_x", actor: "c" }, t0)) === undefined);
  lim.take({ host: "10.0.0.1" }, t0); lim.take({ host: "10.0.0.1" }, t0);
  const h = refusal(() => lim.take({ host: "10.0.0.1" }, t0));
  check("a host's bucket refuses a bearer that does not verify", h?.message === "host 10.0.0.1 is over its limit of 2 connects a minute with a bearer that does not verify" && h.limit === "host", h);
  check("another host has its own bucket", refusal(() => lim.take({ host: "10.0.0.2" }, t0)) === undefined);
  check("the defaults are 60, 600 and 60 a minute", JSON.stringify(new ConnectLimiter().limits) === JSON.stringify({ actorPerMinute: 60, ownerPerMinute: 600, hostPerMinute: 60 }));
  let bad: unknown;
  try { new ConnectLimiter({ ownerPerMinute: 0 }); } catch (e) { bad = e; }
  check("a limit that is not a positive integer is refused at construction", /ownerPerMinute must be a positive integer/.test(String(bad)), bad);
}

const fx = await startHostedAuthFixture("connlimit", 1);
const a = fx.accounts[0]!;
let calloutNc: NatsConnection | undefined;
let service: AuthServiceHandle | undefined;
let idpServer: Server | undefined;
const realConsoleError = console.error;
try {
  /** One user-mode connect: ok, or the client's error message. */
  const dial = async (bearer: string): Promise<{ ok: boolean; msg: string; ms: number }> => {
    const nonce = `ibx${randomUUID().replace(/-/g, "")}`, t = Date.now();
    try {
      const nc = await connect({ servers: fx.servers, authenticator: [credsAuthenticator(enc(a.sentinelCreds)), tokenAuthenticator(bearer)],
        name: nonce, inboxPrefix: `_INBOX_${nonce}`, timeout: 15_000, maxReconnectAttempts: 0 });
      await nc.close();
      return { ok: true, msg: "connected", ms: Date.now() - t };
    } catch (e) {
      return { ok: false, msg: (e as Error).message, ms: Date.now() - t };
    }
  };

  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });

  // ---- L2: the callout with counting hooks --------------------------------------------------------
  console.log("L2) the callout charges each connect before any ledger or issuance work");
  const calloutAuth = (await loadCalloutAuth(a.store, a.space))!;
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const ISS = "https://auth.cotal.test";
  const uid = mintLifecycleUid();
  const ownerOf = (who: string) => deriveOwnerToken("c".repeat(32), `better-auth|${who}`);
  const sign = (owner: string, actor: string, key: CryptoKey, exp = now() + 300) =>
    new SignJWT({ sub: owner, ver: USER_TOKEN_VER, act: { owner, actor, scope: [], lifecycleUid: uid } }).setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(ISS).setAudience(a.space).setSubject(owner).setIssuedAt(exp - 360).setNotBefore(exp - 360).setExpirationTime(exp).sign(key);
  let authorized = 0, recorded = 0;
  const journal: string[] = [];
  calloutNc = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(calloutAuth.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    xkeySeed: calloutAuth.xkey.seed,
    authAccount: { pub: calloutAuth.account.pub, signingSeed: calloutAuth.account.signingSeed },
    dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! },
    space: a.space,
    token: { key: publicKey as never, issuer: ISS },
    authorizeActor: () => { authorized++; },
    recordIssuance: async () => { recorded++; },
    permissionsFor: calloutPermissions(() => ({ allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: uid, scope: [] })),
    connectLimiter: new ConnectLimiter({ actorPerMinute: 3, ownerPerMinute: 5, hostPerMinute: 2 }),
    log: (l) => journal.push(l),
  });
  await calloutNc.flush();
  const lastDenial = () => denials(journal).at(-1) ?? { owner: "", actor: "", reason: "" };

  const owner = ownerOf("limit-human");
  const loop = await sign(owner, "loop", privateKey as CryptoKey);
  const first = [await dial(loop), await dial(loop), await dial(loop)];
  check("an actor's connects up to its limit are minted", first.every((r) => r.ok) && authorized === 3 && recorded === 3, { first, authorized, recorded, journal });
  const limited = await dial(loop);
  check("the next connect is a prompt Authorization Violation", !limited.ok && /authorization violation/i.test(limited.msg) && limited.ms < 7_500, limited);
  const line = lastDenial();
  const m = new RegExp(`^RATE_LIMITED retry-after (\\d+)s: actor loop of owner ${owner} is over its limit of 3 connects a minute$`).exec(line.reason);
  check("its journal line names RATE_LIMITED, the retry-after, the actor and the owner", m !== null && line.owner === owner && line.actor === "loop", line);
  check("the retry-after is the time to one refill", Number(m?.[1]) >= 18 && Number(m?.[1]) <= 20, m?.[1]);
  check("the limited connect did no ledger read and no issuance write", authorized === 3 && recorded === 3, { authorized, recorded });

  const other = await sign(owner, "other", privateKey as CryptoKey);
  const second = [await dial(other), await dial(other)];
  const ownerLimited = await dial(other);
  check("another actor of the owner connects until the owner's limit", second.every((r) => r.ok), second);
  check("then the owner's limit refuses it, naming the owner and the actor",
    !ownerLimited.ok && new RegExp(`^RATE_LIMITED retry-after \\d+s: owner ${owner} is over its limit of 5 connects a minute \\(actor other\\)$`).test(lastDenial().reason), lastDenial());

  const lateOwner = ownerOf("late-human");
  const expired = await sign(lateOwner, "late", privateKey as CryptoKey, now() - 60);
  const exp3 = [await dial(expired), await dial(expired), await dial(expired)];
  const expDenials = denials(journal).filter((d) => d.reason.includes('"exp" claim timestamp check failed')).length;
  check("an expired bearer is refused for its expiry while its actor has connects left", exp3.every((r) => !r.ok) && expDenials === 3, { exp3, expDenials });
  await dial(expired);
  check("then its retries are charged to the actor its signature names",
    new RegExp(`^RATE_LIMITED retry-after \\d+s: actor late of owner ${lateOwner} is over its limit of 3 connects a minute$`).test(lastDenial().reason) &&
      lastDenial().owner === lateOwner && lastDenial().actor === "late", lastDenial());
  check("an expired bearer reaches no ledger read", authorized === 5, authorized);

  const { privateKey: foreign } = await generateKeyPair("EdDSA");
  const forged = await sign(ownerOf("forger"), "x", foreign as CryptoKey);
  await dial(forged); await dial(forged);
  const hostDenials = denials(journal).filter((d) => /signature verification failed/.test(d.reason)).length;
  await dial(forged);
  check("a bearer that does not verify is refused for its signature, then charged to its client host",
    hostDenials === 2 && /^RATE_LIMITED retry-after \d+s: host 127\.0\.0\.1 is over its limit of 2 connects a minute with a bearer that does not verify$/.test(lastDenial().reason), { hostDenials, last: lastDenial() });

  // ---- L4: the clients ------------------------------------------------------------------------------
  console.log("L4) the clients wait out a rate limit and name a refused bearer");
  const typed = exchangeRateLimit(429, { code: "RATE_LIMITED", retryAfterSeconds: 7, limit: "actor", error: "actor a of owner u_x is over its limit of 60 connects a minute - retry in 7s" }, "a");
  check("the exchange's 429 is a rate limit with its sentence, seconds and bucket",
    typed?.message.endsWith("retry in 7s") === true && typed.retryAfterSeconds === 7 && typed.limit === "actor", typed);
  check("an actor's limit says only that actor is limited",
    typed?.remedy === `only actor "a" is limited, not the account's other actors`, typed?.remedy);
  const ownerTyped = exchangeRateLimit(429, { code: "RATE_LIMITED", retryAfterSeconds: 1, limit: "owner", error: "owner u_x is over its limit of 600 connects a minute (actor a) - retry in 1s" }, "a");
  check("an owner's limit says the whole account is limited",
    ownerTyped?.remedy === "the account is limited, so every one of its actors is" && ownerTyped.limit === "owner", ownerTyped);
  check("a 429 without the typed body or bucket, or another status, is not read as a rate limit",
    exchangeRateLimit(429, { error: "too many refused exchanges" }, "a") === undefined && exchangeRateLimit(429, { code: "RATE_LIMITED", retryAfterSeconds: 7 }, "a") === undefined &&
    exchangeRateLimit(401, { code: "RATE_LIMITED", retryAfterSeconds: 7, limit: "actor" }, "a") === undefined);
  const failure = credentialFailure("rate-limited", typed!.message, typed!.remedy, { retryAfterSeconds: 7, limit: "actor" }) as Error & { code?: unknown; retryAfterSeconds?: unknown; rateLimit?: unknown };
  check("the provider's rate-limited failure carries the seconds where an endpoint reads them, and the bucket",
    failure.code === "rate-limited" && failure.retryAfterSeconds === 7 && JSON.stringify(failure.rateLimit) === JSON.stringify({ retryAfterSeconds: 7, limit: "actor" }), failure);
  const sentence = "agent-bearer: actor seat of owner u_x is over its limit of 60 connects a minute - retry in 7s";
  const ran = await runAgentBearer([process.execPath, "-e", `process.stdout.write("retry-after 7\\n"); process.stderr.write(${JSON.stringify(sentence)}); process.exit(2)`])
    .then(() => undefined, (e: Error & { retryAfterSeconds?: unknown }) => e);
  check("the bearer command's retry-after line rides its error beside its one sentence", ran?.message === sentence && ran.retryAfterSeconds === 7, ran);
  // Optional machine-readable `refusal` field on HTTP 401/403 exchange error bodies (reader-first):
  // end-to-end through `cotal agent-bearer` + `runAgentBearer` across all 4 cases ("definitive",
  // "transient", absent, unknown), plus 503 and timeout non-refusal checks.
  {
    let stubStatus = 401;
    let stubBody: Record<string, unknown> = {};
    const stubExchange = createServer((_req, res) => {
      res.writeHead(stubStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(stubBody));
    });
    await new Promise<void>((r) => stubExchange.listen(0, "127.0.0.1", r));
    const stubOrigin = `http://127.0.0.1:${(stubExchange.address() as AddressInfo).port}`;
    const stubTokenFile = join(a.stateDir, "refusal-probe-token");
    writeFileSync(stubTokenFile, "probe-secret", { mode: 0o600 });
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    type RefusalError = Error & { bearerRefused?: boolean; bearerRefusalNeedsConfirmation?: boolean };
    const probeExchangeFailure = async (httpStatus: number, body: Record<string, unknown>) => {
      stubStatus = httpStatus;
      stubBody = body;
      return await runAgentBearer([
        process.execPath, "--import", join(repoRoot, "node_modules/tsx/dist/loader.mjs"), join(repoRoot, "bin/cotal.ts"),
        "agent-bearer", "--exchange-url", stubOrigin, "--space", a.space, "--owner", ownerOf("refusal-probe"),
        "--actor", "seat", "--token-file", stubTokenFile,
      ]).then(() => undefined, (e: RefusalError) => e);
    };
    const probeExchangeRefusal = async (status: number, body: Record<string, unknown>) => (await probeExchangeFailure(status, body))?.bearerRefused === true;
    const hasStderrRefusal = async (text: string) => (await runAgentBearer([
      process.execPath, "-e", `console.error(${JSON.stringify(text)}); process.exit(1)`,
    ]).then(() => undefined, (e: Error & { bearerRefused?: boolean }) => e))?.bearerRefused === true;
    try {
      const definitiveProse = 'actor "seat" has no lifecycleUid on its ledger row';
      const ambiguousProse = "agent exchange refused: unknown agent or wrong secret";
      const restartProse = "the auth service is momentarily unavailable (it detected a fault and is restarting); retry shortly";
      const unrecognisedProse = "future definitive wording not matched by the fallback regex";
      check("the same identity refusal is definitive on HTTP 401 and 403",
        await probeExchangeRefusal(401, { error: definitiveProse }) &&
        await probeExchangeRefusal(403, { error: definitiveProse }));
      const ambiguous = await probeExchangeFailure(401, { error: ambiguousProse });
      check("the legacy pre-secret 401 requires confirmation instead of ordering an immediate close",
        ambiguous?.bearerRefusalNeedsConfirmation === true && ambiguous.bearerRefused === undefined);
      for (const status of [401, 403]) {
        const definitive = await probeExchangeFailure(status, { refusal: "definitive" });
        const transient = await probeExchangeFailure(status, { refusal: "transient" });
        check(`exchange ${status} honours both refusal values without an error field`,
          definitive?.bearerRefused === true && definitive.bearerRefusalNeedsConfirmation === undefined &&
          transient?.message === `agent-bearer: exchange refused: HTTP ${status}` &&
          transient.bearerRefused === undefined && transient.bearerRefusalNeedsConfirmation === undefined);
      }
      check("a restart response, a 5xx, or no exchange response is not a definitive identity refusal",
        !(await probeExchangeRefusal(401, { error: restartProse })) &&
        !(await probeExchangeRefusal(503, { error: definitiveProse })) &&
        !(await hasStderrRefusal("agent-bearer: the pinned exchange did not answer (TimeoutError)")));
      check('exchange 401/403 with refusal: "definitive" marks bearerRefused even when error prose is unrecognised, and 5xx ignores it',
        await probeExchangeRefusal(401, { error: unrecognisedProse, refusal: "definitive" }) &&
        await probeExchangeRefusal(403, { error: unrecognisedProse, refusal: "definitive" }) &&
        !(await probeExchangeRefusal(503, { error: definitiveProse, refusal: "definitive" })));
      check('exchange 401/403 with refusal: "transient" retries without bearerRefused even when error prose matches the definitive fallback',
        !(await probeExchangeRefusal(401, { error: definitiveProse, refusal: "transient" })) &&
        !(await probeExchangeRefusal(403, { error: definitiveProse, refusal: "transient" })));
      check("exchange 401/403 with refusal absent falls back to matching the error prose",
        await probeExchangeRefusal(401, { error: definitiveProse }) &&
        !(await probeExchangeRefusal(401, { error: restartProse })));
      check("exchange 401/403 with an unknown refusal value falls back to matching the error prose",
        await probeExchangeRefusal(401, { error: definitiveProse, refusal: "future_code" }) &&
        !(await probeExchangeRefusal(401, { error: restartProse, refusal: "future_code" })) &&
        await probeExchangeRefusal(403, { error: definitiveProse, refusal: 1 }));
    } finally {
      await new Promise<void>((r) => stubExchange.close(() => r()));
    }
  }

  // Exhaustive source-scraped sentence classification across every throw and 401/403 send reachable
  // from the managed agent exchange handler: fails on any unrendered expression, any unclassified
  // sentence, any mismatch against bearerCommandFailure, or any drift from the exact scraped set.
  {
    const { sentences, unrendered, visitedFunctions } = scrapeManagedExchangeRefusals();
    const expectedDefinitive = [
      'actor "seat" has no lifecycleUid on its ledger row - respawn it (bearers are lifecycle-bound from v0.4)',
      'agent "seat" exceeds its spawner\'s CURRENT grant (narrowed since spawn): a, b - the mesh operator widens the spawner with `cotal actor grant cli --allow-publish general`, or respawn within it',
      'agent "seat": its ancestor "u_owner.mid" exceeds its spawner\'s CURRENT grant (narrowed since spawn): a, b - the mesh operator widens the spawner with `cotal actor grant cli --allow-publish general`, or respawn within it',
      'agent "seat": its delegation chain contains a cycle at "u_owner.cli" - a broken ledger denies; repair the parent links (`cotal actor list`)',
      'agent "seat": spawner "u_owner.cli" (an ancestor) is no longer granted. Renewal requires that spawner\'s grant.',
      'agent "seat": spawner "u_owner.cli" is no longer granted. Renewal requires that spawner\'s grant.',
      'agent "u_owner.mid" cannot be delegated by spawner "u_owner.cli" of a different owner - cross-owner spawns are operator (admin) launches only',
      'lifecycle "u_owner/seat" is active at uid uid00000000000000000000002, not this grant\'s uid00000000000000000000001; retiring a live predecessor is the takeover barrier\'s job and production issuance does not run it (R1) - despawn/retire the predecessor first, or grant a fresh actor name (SPEC 13.1)',
      'lifecycle "u_owner/seat" is retiring (op op000000000000000000000002); a retiring alias is not replaceable until its barrier completes (SPEC 13.1)',
      "lifecycle head cred.uid.cid carries service custody; ordinary lifecycle operations are refused",
      "lifecycle uid00000000000000000000001 has immutable service custody; ordinary lifecycle operations are refused; service coordination remains unavailable",
      "the credential row cred.uid.cid carries a DEL marker; a deletion is never absence (corruption, SPEC 13.12)",
      'the root credential for "u_owner/seat" (cred0000000000000000000001) is revoked; rotating a root credential is the family-revoke barrier\'s job, never a re-mint - re-grant (respawn) the actor for a fresh incarnation (SPEC 13.1)',
      'The root credential for "u_owner/seat" expired at 2023-11-14T22:13:20.000Z (UTC). Ask the operator who granted this identity to provision a fresh lifecycle with the same access.',
      "uid uid00000000000000000000001 has a terminally retired issuance gate; a burned uid never re-activates - re-grant the actor for a fresh incarnation (SPEC 13.1)",
      "uid uid00000000000000000000001 has immutable service custody; an ordinary gate cannot be born",
      "uid uid00000000000000000000001 has immutable service custody; it is not an ordinary reservation",
      'uid uid00000000000000000000001 is reserved by "u_other/other", not "u_owner/seat"; a grant\'s uid is never adopted across aliases (SPEC 13.1)',
      'uid uid00000000000000000000001 is reserved by an unreadable reservation, not "u_owner/seat"; a grant\'s uid is never adopted across aliases (SPEC 13.1)',
    ].sort();
    const expectedAmbiguous = "agent exchange refused: unknown agent or wrong secret - if this agent should exist, respawn it (`cotal spawn`) to rotate its grant";
    let ambiguousCount = 0;
    const expectedDefinitiveSet = new Set(expectedDefinitive);
    const actualDefinitive: string[] = [];
    const actualRetryable: string[] = [];
    const mismatched: Array<{ sentence: string; expected: string; actual: string }> = [];
    for (const text of sentences) {
      const expected = expectedDefinitiveSet.has(text);
      const ambiguous = text === expectedAmbiguous;
      if (expected) actualDefinitive.push(text);
      else if (ambiguous) ambiguousCount++;
      else actualRetryable.push(text);
      const err = bearerCommandFailure({ name: "Error", message: "exit 1", code: 1 } as never, `agent-bearer: exchange refused: ${text}\n`, 15_000) as Error & { bearerRefused?: boolean; bearerRefusalNeedsConfirmation?: boolean };
      const expectedClass = expected ? "definitive" : ambiguous ? "confirmation" : "retryable";
      const actual = err.bearerRefused === true ? "definitive" : err.bearerRefusalNeedsConfirmation === true ? "confirmation" : "retryable";
      if (actual !== expectedClass) mismatched.push({ sentence: text, expected: expectedClass, actual });
    }
    const expectedRetryable = [
      "/tmp/ledger/u_owner.seat.json: actor grant is missing explicit scope/allowSubscribe/allowPublish lists",
      '/tmp/ledger/u_owner.seat.json: actor grant principal "u_other.other" does not match requested canonical principal "u_owner.seat" - refusing to authenticate one row as another',
      "/tmp/ledger/u_owner.seat.json: actor row space must be a real directory, not a symlink or non-directory",
      "/tmp/ledger/u_owner.seat.json: an interactive grant must not carry an agent token hash - it was written by the wrong path; remove the row and re-grant (`cotal actor grant`)",
      "/tmp/ledger/u_owner.seat.json: an interactive grant must not carry managed custody - it was written by the wrong path; remove the row and re-grant (`cotal actor grant`)",
      "/tmp/ledger/u_owner.seat.json: eventPayloads restriction must be false",
      "/tmp/ledger/u_owner.seat.json: managed-agent grant has a malformed custody record (sample-error) - respawn the agent to rewrite it",
      "/tmp/ledger/u_owner.seat.json: managed-agent grant has a missing/corrupted secret hash - respawn the agent (`cotal spawn`) to rewrite it",
      "/tmp/ledger/u_owner.seat.json: sample-error",
      "/tmp/ledger/u_owner.seat.json: the chat-session row space must be a real directory, not a symlink or non-directory",
      "/tmp/ledger/u_owner.seat.json: unknown actor-grant version sample (expected 1 or 2) - refusing to guess at an authorization row",
      "/tmp/ledger/u_owner.seat.json: unreadable actor grant (sample-error) - fix or remove the row; a broken row denies its actor and fails ledger listings",
      "HTTP 401",
      'activation for "u_owner/seat" at uid uid00000000000000000000001 keeps losing its gate/head CASes to concurrent movement; re-read and re-decide (SPEC 13.1)',
      'activation for "u_owner/seat" at uid uid00000000000000000000001 lost the head CAS to a foreign movement (now absent); re-grant raced this exchange - re-exchange (SPEC 13.1)',
      'activation for "u_owner/seat" at uid uid00000000000000000000001 lost the head CAS to a foreign movement (now retired at uid00000000000000000000002); re-grant raced this exchange - re-exchange (SPEC 13.1)',
      "activateLifecycleAtUid requires a managerInstance (the minting authority)",
      "actor grant must be a regular non-symlink file",
      'actor "seat" is granted in BOTH the interactive and managed row spaces - a broken ledger denies; remove one of /tmp/ledger/u_owner.seat.json / /tmp/ledger/u_owner.seat.json',
      'actor "seat" is present in BOTH the chat-session row space and a grant row space - a broken ledger denies; a chat alias is never an interactive or managed grant',
      "agentUid and linkOperationId require a version 2 managed-agent grant",
      'an issuance gate is born only under an activation intent, not "sample" (SPEC 13.1: other operations freeze an existing open gate)',
      "browser-origin requests are not served here",
      "chat actor seat is not chat_<26 lowercase base32>",
      "elevated views are a loopback operator surface - the public exchange never serves them",
      "exp 1700000000 is not a non-negative safe integer (SPEC 13.1)",
      "invalid linked managed-agent grant",
      'issue: managerInstanceId is valid only with view "manager-caller"',
      "issue: no active signing key",
      "issue: notAfter must be an integer unix time when present",
      'issue: parent "u_owner.cli" is not a principal (<owner>.<actor>)',
      "issue: parent must be a string principal (<owner>.<actor>)",
      "issue: scope must be a string list when present",
      "issue: service-endpoint requires the dedicated service authority issuer",
      "issue: space (aud) must be a non-empty string",
      "issue: the expiry ceiling 1700000000 has passed - refusing to sign a bearer that would outlive its proof",
      "issue: ttlSec 301 out of range (0, 300] - the cap is the revocation lever",
      'issue: view "manager-caller" requires managerInstanceId',
      'issue: view "sample" is not a known view (a, b) - the enum is closed on the mint side too',
      'issue: view "session-caller" and a session claim come together or not at all',
      'issue: view "transfer-writer" and a transferWriter claim come together or not at all',
      "lifecycle uid00000000000000000000001 has no issuance gate; a never-activated or foreign lifecycle mints nothing (SPEC 13.1)",
      "lifecycle uid00000000000000000000001 has no uid reservation; a mint binds its holderPrincipal to the reserved identity (SPEC 13.1)",
      "manager instance inst0000000000000000000001 is not open",
      "manager-caller selection found 2 live remote manager candidates for owner u_owner (a, b); exactly one is required, so pin one with --manager-instance <id>",
      "manager-caller selection found no manager candidate for owner u_owner",
      "missing/invalid exchange capability - read it from the space's auth-service.json",
      "native UID custody for uid00000000000000000000001 carries a DEL marker; reconcile the authority stores",
      "native UID custody for uid00000000000000000000001 is not JSON; reconcile the authority stores",
      "native UID custody for uid00000000000000000000001 is not an object; reconcile the authority stores",
      "native UID custody head cred.uid.cid carries a DEL marker; reconcile the authority stores",
      "native UID custody head cred.uid.cid has no UID; reconcile the authority stores",
      "native UID custody head cred.uid.cid is not JSON; reconcile the authority stores",
      "native UID custody ordinary reservation does not match its closed schema; reconcile the authority stores",
      "native UID custody ordinary reservation for uid00000000000000000000001 has no valid owner/actor audit; reconcile the authority stores",
      "native UID custody service reservation for uid00000000000000000000001 has a different derived actor; reconcile the authority stores",
      "native UID custody service reservation for uid00000000000000000000001 has invalid coordinates; reconcile the authority stores",
      "native UID custody service reservation for uid00000000000000000000001 has malformed identity: sample-error; reconcile the authority stores",
      "no uid reservation exists for uid00000000000000000000001; the reservation is won BEFORE any gate or head write (SPEC 13.1)",
      "setCurrentRootCredential requires a credentialId",
      'stamping the root credential for "u_owner/seat" requires an ACTIVE head at uid uid00000000000000000000001; found no head (SPEC 13.1)',
      'stamping the root credential for "u_owner/seat" requires an ACTIVE head at uid uid00000000000000000000001; found retired at uid00000000000000000000002 (SPEC 13.1)',
      'the auth service for space "sp" is momentarily unavailable (it detected a fault and is restarting); retry shortly',
      "the gate gate.uid was observed at two revisions (1 vs 2); one observation feeds the pinned touch (SPEC 13.1)",
      "the gate touch for cred.uid.cid is ambiguous; the mint fails closed (SPEC 13.1): sample-error",
      'the head for "u_owner/seat" already names root credential cred0000000000000000000002; rotating it takes the full family-revoke barrier, never a bare head flip (the old root\'s descendants would stay connectable under the leaf check, SPEC 13.1)',
      'the head for "u_owner/seat" names root credential cred0000000000000000000001 but cred.uid00000000000000000000001.cred0000000000000000000001 is absent; the row is durable BEFORE the head stamp, so this is corruption (SPEC 13.1)',
      "the issuance gate CAS for key.sample lost (expected revision 2); re-read and re-decide (SPEC 13.8)",
      "the issuance gate cred.uid.cid carries a DEL marker; a gate is never deleted (a deletion is corruption, not absence, SPEC 13.12)",
      'the issuance gate for uid00000000000000000000001 does not exist (SPEC 13.1)',
      'the issuance gate for uid00000000000000000000001 is "frozen"; only an open gate mints (a frozen gate is a barrier in flight, a retired one is terminal, SPEC 13.1)',
      'the issuance gate for uid00000000000000000000001 is "open", not frozen; there is no freeze to reopen (SPEC 13.1)',
      "the issuance gate for uid00000000000000000000001 is frozen by a RETIREMENT; a retirement freeze never reopens (SPEC 13.1: its only exit is the terminal)",
      "the issuance gate for uid00000000000000000000001 is frozen by a retirement (op op000000000000000000000002); a barrier is in flight - issuance activation neither adopts nor overrides it (SPEC 13.1)",
      "the issuance gate for uid00000000000000000000001 is frozen by operation op000000000000000000000002, not op000000000000000000000001; only the completing operation reopens its own freeze (SPEC 13.1)",
      'the issuance gate for uid00000000000000000000001 is open but the head for "u_owner/seat" is absent; an activation reopens only AFTER its head CAS - this is foreign movement or corruption, refuse (SPEC 13.1/13.12)',
      'the issuance gate for uid00000000000000000000001 is open but the head for "u_owner/seat" is retired at uid00000000000000000000002; an activation reopens only AFTER its head CAS - this is foreign movement or corruption, refuse (SPEC 13.1/13.12)',
      "the lifecycle head cred.uid.cid carries a DEL marker; an authority head is never deleted (a deletion is corruption, not absence, SPEC 13.12)",
      "the lifecycle registry was not constructed by openLifecycleRegistry(); a hand-assembled context never authorizes (SPEC 13.12)",
      "the manager gate scan returned the malformed key epgate.bad",
      "the mint for cred.uid.cid lost its fence on cred.uid.cid (conflict); its row is revoked and nothing releases (SPEC 13.1)",
      'the mint\'s holderPrincipal "u_owner.seat" is not the reserved identity "u_other.seat" for uid uid00000000000000000000001; the eviction target is derived from the reservation, never free-standing (SPEC 13.1)',
      "the presented handle ik1.hid1 has no source gate; an unprovisioned or revoked-and-collapsed handle mints nothing (SPEC 13.1)",
      "the remote manager for owner u_owner is unavailable (1 gate, none live). On the computer that hosts it, start the Cotal background service or run `cotal manager start` if you manage it manually. Then retry.",
      "the remote manager for owner u_owner is unavailable (1 gates, none live). On the computer that hosts it, start the Cotal background service or run `cotal manager start` if you manage it manually. Then retry.",
      'the root credential row for "u_owner/seat" binds "u_other.seat"/uid00000000000000000000002, not this incarnation; garbled trusted-path state never authorizes (SPEC 13.1)',
      'the root-credential ensure for "u_owner/seat" at uid uid00000000000000000000001 keeps losing its head stamp to concurrent movement; re-exchange (SPEC 13.1)',
      "the source gate cred.uid.cid carries a DEL marker; a gate is never deleted (corruption, not absence, SPEC 13.12)",
      'the source gate cred.uid.cid carries the unknown field "extra" (closed schema, SPEC 13.1)',
      "the source gate cred.uid.cid does not validate (key binding/state); a garbled gate never authorizes (SPEC 13.1)",
      "the source gate cred.uid.cid is not JSON (SPEC 13.1)",
      "the source gate cred.uid.cid is not an object",
      "the source gate for handle ik1.hid1 is frozen; a revoked handle mints nothing (SPEC 13.1)",
      "the staged mint for cred.uid.cid carries no gate pins; a finalize proves at least the lifecycle gate (SPEC 13.1)",
      "the staged mint was not produced by stageAgentMint(); a hand-assembled StagedAgentMint never authorizes a finalize (SPEC 13.12)",
      "the uid reservation for uid00000000000000000000001 carries a DEL marker; a reservation is never deleted (corruption, SPEC 13.12)",
      "the uid reservation for uid00000000000000000000001 carries a DEL marker; a reservation is never deleted (corruption, not absence, SPEC 13.12)",
      "user token: act.credentialId bad is not a bounded dotted KV-safe credential id",
      'user token: act.session carries the unknown field "extra"',
      "user token: act.session must be an object",
      "user token: act.session.endpoint is not an endpoint token",
      "user token: act.session.extra is not an unsigned integer",
      "user token: act.session.sessionId is not a session id",
      'user token: act.transferWriter carries the unknown field "extra"',
      "user token: act.transferWriter must be an object",
      "user token: act.transferWriter.hex is not a sha256 hex digest",
      "user token: act.transferWriter.instanceId must be a string token",
    ].sort();
    const missingDefinitive = expectedDefinitive.filter((s) => !actualDefinitive.includes(s));
    const unexpectedDefinitive = actualDefinitive.filter((s) => !expectedDefinitive.includes(s));
    const missingRetryable = expectedRetryable.filter((s) => !actualRetryable.includes(s));
    const unexpectedRetryable = actualRetryable.filter((s) => !expectedRetryable.includes(s));
    check("source-scraped exchange refusal inventory renders every reachable throw and 401/403 send with zero unrendered expressions",
      unrendered.length === 0 && ambiguousCount === 1 && sentences.length === expectedDefinitive.length + expectedRetryable.length + 1,
      { unrendered, scrapedCount: sentences.length, visitedCount: visitedFunctions.length });
    check("source-scraped exchange refusal inventory matches definitive, retryable and pre-secret confirmation classes",
      mismatched.length === 0 && missingDefinitive.length === 0 && unexpectedDefinitive.length === 0 &&
      missingRetryable.length === 0 && unexpectedRetryable.length === 0,
      { mismatched, missingDefinitive, unexpectedDefinitive, missingRetryable, unexpectedRetryable });
  }

  const epOwner = ownerOf("endpoint-human");
  const endpointOf = (owner: string, actor: string, source: () => Promise<string>) => new CotalEndpoint({
    space: a.space, servers: fx.servers, sentinelCreds: a.sentinelCreds, bearer: source,
    card: { owner, actor, name: actor, kind: "agent" }, channels: ["general"],
    registerPresence: false, watchPresence: false, watchChannels: false, consume: false,
  });
  const refusedEp = endpointOf(epOwner, "ep", () => sign(epOwner, "ep", privateKey as CryptoKey));
  const warnings: Array<{ at: number; msg: string }> = [];
  refusedEp.on("warning", (e: Error) => warnings.push({ at: Date.now(), msg: e.message }));
  refusedEp.on("error", () => {});
  await refusedEp.start();
  const epBearer = await sign(epOwner, "ep", privateKey as CryptoKey);
  await dial(epBearer); await dial(epBearer); // the actor's other two connects this minute
  const kicked = Date.now();
  await refusedEp.reconnect().catch(() => {});
  const refusedLine = new RegExp(`^the broker refused this endpoint's bearer for ${epOwner}\\.ep - retrying in (\\d+)s; the space's auth service logs why$`);
  for (let i = 0; i < 100 && !warnings.some((w) => refusedLine.test(w.msg)); i++) await new Promise((r) => setTimeout(r, 100));
  const said = warnings.find((w) => refusedLine.test(w.msg));
  check("an endpoint whose bearer the broker refuses says so, and where the reason is", said !== undefined, warnings);
  const firstWait = Number(refusedLine.exec(said?.msg ?? "")?.[1]);
  check("its first retry waits a random point in the upper half of the 3s step", firstWait >= 2 && firstWait <= 3, { firstWait, after: (said?.at ?? 0) - kicked });
  await refusedEp.stop();

  const calls: number[] = [];
  const pacedOwner = ownerOf("endpoint-paced");
  const pacedEp = endpointOf(pacedOwner, "rf", async () => {
    calls.push(Date.now());
    if (calls.length === 2) throw Object.assign(new Error("actor rf is over its limit of 3 connects a minute - retry in 7s"), { retryAfterSeconds: 7 });
    return sign(pacedOwner, "rf", privateKey as CryptoKey, now() + 10); // past its renewal window at once, so renewed at the 5s floor
  });
  pacedEp.on("warning", () => {});
  pacedEp.on("error", () => {});
  await pacedEp.start();
  for (let i = 0; i < 100 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const rebuilt = await pacedEp.reconnect().then(() => true, () => false);
  check("a rebuild inside that wait dials on the held bearer without asking the source", calls.length === 2 && rebuilt, { calls: calls.length, rebuilt });
  for (let i = 0; i < 400 && calls.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  const gap = (calls[2] ?? Infinity) - (calls[1] ?? 0);
  // Its tokens are born past their renewal window, so the rebuild after the third call may renew at
  // once: the cell grades the gap the wait set, not how many calls followed it.
  check("a bearer source's retryAfterSeconds is kept exactly: asked again after 7s, not on the 2.5-5s backoff", calls.length >= 3 && gap >= 7_000 && gap < 9_000, { calls: calls.length, gap });
  await pacedEp.stop();

  await calloutNc.close();
  calloutNc = undefined;

  // ---- L3: the shipped service, its callout and its exchange share one limiter ---------------------
  console.log("L3) the exchange refuses an actor the callout has limited");
  const idpKeys = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(idpKeys.publicKey), kid: "limit-idp", alg: "EdDSA" };
  idpServer = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise<void>((r) => idpServer!.listen(0, "127.0.0.1", r));
  const IDP = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
  writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${IDP}/api/auth`, issuer: IDP, audience: IDP, jwksUri: `${IDP}/jwks` }), { mode: 0o600 });
  const human = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, IDP, "limit-human");
  for (const actor of ["cli", "loop", "other"]) grantActor(a.stateDir, { owner: human, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"] });
  const secret = newActorToken();
  grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner: human, actor: "seat", scope: [], allowSubscribe: ["general"], allowPublish: ["general"],
    parent: `${human}.cli`, tokenHash: secret.tokenHash, lifecycleUid: mintLifecycleUid() });
  const serviceJournal: string[] = [];
  console.error = (...args: unknown[]) => { serviceJournal.push(args.map(String).join(" ")); };
  service = await startAuthService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity,
    connectLimits: { actorPerMinute: 2 },
  });
  const proof = () => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "limit-idp" }).setSubject("limit-human").setIssuer(IDP)
    .setAudience(IDP).setIssuedAt(now()).setExpirationTime(now() + 600).sign(idpKeys.privateKey);
  const exchange = async (body: Record<string, unknown>) => {
    const res = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() as Record<string, unknown> };
  };
  const human1 = await exchange({ idpToken: await proof(), actor: "loop" });
  const agent1 = await exchange({ owner: human, actor: "seat", actorToken: secret.actorToken });
  check("before any connect, the human and agent exchanges mint", human1.status === 200 && agent1.status === 200, { human1, agent1 });
  const hb = String(human1.body.token), ab = String(agent1.body.token);
  const minted = [await dial(hb), await dial(hb), await dial(ab), await dial(ab)];
  const over = [await dial(hb), await dial(ab)];
  check("the service's callout mints each actor up to its limit and then refuses it", minted.every((r) => r.ok) && over.every((r) => !r.ok), { minted, over });
  check("the service journals each limited connect with its owner and actor",
    denials(serviceJournal).filter((d) => d.owner === human && /^RATE_LIMITED retry-after \d+s: actor (loop|seat) of owner /.test(d.reason)).length === 2, serviceJournal.slice(-4));
  const human2 = await exchange({ idpToken: await proof(), actor: "loop" });
  check("the human exchange for the limited actor answers 429 RATE_LIMITED naming the actor's limit", human2.status === 429 && human2.body.code === "RATE_LIMITED" && human2.body.limit === "actor", human2);
  const secs = human2.body.retryAfterSeconds;
  check("its retryAfterSeconds is a whole number of seconds, sent again as Retry-After", Number.isSafeInteger(secs) && (secs as number) >= 1 && (secs as number) <= 30 && human2.retryAfter === String(secs), human2);
  check("its error is one sentence naming the actor, the owner, the limit and the wait",
    human2.body.error === `actor loop of owner ${human} is over its limit of 2 connects a minute - retry in ${secs}s`, human2.body.error);
  const agent2 = await exchange({ owner: human, actor: "seat", actorToken: secret.actorToken });
  check("the managed-agent exchange for its limited actor answers the same 429", agent2.status === 429 && agent2.body.code === "RATE_LIMITED" && agent2.retryAfter === String(agent2.body.retryAfterSeconds), agent2);
  const other2 = await exchange({ idpToken: await proof(), actor: "other" });
  check("another actor of the same owner still mints", other2.status === 200 && typeof other2.body.token === "string", other2.status);
  check("the 429 is journaled as an exchange refusal", serviceJournal.some((l) => /auth-service: refused an exchange: RATE_LIMITED retry-after \d+s: actor loop of owner /.test(l)), serviceJournal.slice(-4));
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
    console.warn(`SKIP: connect-limit EACCES row-fault cells skipped (platform=${process.platform}, uid=${typeof process.getuid === "function" ? process.getuid() : "n/a"})`);
  } else {
    const faultSecret = newActorToken();
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner: human, actor: "fault_seat", scope: [], allowSubscribe: ["general"],
      allowPublish: ["general"], parent: `${human}.cli`, tokenHash: faultSecret.tokenHash, lifecycleUid: mintLifecycleUid() });
    const cliRow = join(actorLedgerDir(a.stateDir), ledgerRowFilename(human, "cli"));
    const seatRow = join(managedActorLedgerDir(a.stateDir), ledgerRowFilename(human, "fault_seat"));
    const folder = managedActorLedgerDir(a.stateDir);
    const sanitized503 = { error: "the authority could not read its grant store; retry shortly" };
    chmodSync(folder, 0);
    try {
      const replies = await Promise.all(["fault_seat", "absent_seat"].map((actor) =>
        exchange({ owner: human, actor, actorToken: "wrong-secret" })));
      check("public row-space faults return the same sanitized 503 for existing and absent actors",
        replies.every(({ status, retryAfter, body }) => status === 503 && retryAfter === "5" &&
          JSON.stringify(body) === JSON.stringify(sanitized503)), replies);
    } finally { chmodSync(folder, 0o700); }
    chmodSync(cliRow, 0);
    try {
      const wrongOnSpawnerFault = await exchange({ owner: human, actor: "fault_seat", actorToken: "wrong-secret" });
      const absentOnSpawnerFault = await exchange({ owner: human, actor: "absent_seat", actorToken: "wrong-secret" });
      check("with spawner row unreadable, a caller without the secret gets the exact same 401 as an absent actor",
        wrongOnSpawnerFault.status === 401 && absentOnSpawnerFault.status === 401 &&
        JSON.stringify(wrongOnSpawnerFault) === JSON.stringify(absentOnSpawnerFault), { wrongOnSpawnerFault, absentOnSpawnerFault });
      const provenSpawnerFault = await exchange({ owner: human, actor: "fault_seat", actorToken: faultSecret.actorToken });
      check("once the caller proves the secret, a spawner row fault answers with the sanitized 503 and Retry-After",
        provenSpawnerFault.status === 503 && provenSpawnerFault.retryAfter === "5" &&
        JSON.stringify(provenSpawnerFault.body) === JSON.stringify(sanitized503), provenSpawnerFault);
    } finally { chmodSync(cliRow, 0o600); }
    chmodSync(seatRow, 0);
    try {
      const unreadableWrong = await exchange({ owner: human, actor: "fault_seat", actorToken: "wrong-secret" });
      const unreadableRight = await exchange({ owner: human, actor: "fault_seat", actorToken: faultSecret.actorToken });
      const absentProbe = await exchange({ owner: human, actor: "absent_seat", actorToken: "wrong-secret" });
      check("a row-level fault before the secret check is indistinguishable from an absent actor",
        unreadableWrong.status === 401 && JSON.stringify(unreadableWrong) === JSON.stringify(absentProbe) &&
        JSON.stringify(unreadableRight) === JSON.stringify(absentProbe), { unreadableWrong, unreadableRight, absentProbe });
      // Prior refused exchanges in this 60s loopback window: wrongOnSpawnerFault(1) + absentOnSpawnerFault(2) +
      // unreadableWrong(3) + unreadableRight(4) + absentProbe(5) = 5; the three preceding 503s charged 0.
      let statusAt30 = 0;
      for (let n = 6; n <= 30; n++) statusAt30 = (await exchange({ owner: human, actor: "fault_seat", actorToken: "wrong-secret" })).status;
      const at31 = await exchange({ owner: human, actor: "fault_seat", actorToken: "wrong-secret" });
      check("pre-secret row faults charge once, but row-space and post-secret 503s charge zero against the 30/min peer budget",
        statusAt30 === 401 && at31.status === 429 && at31.retryAfter === "60" &&
        at31.body.error === "too many refused exchanges - wait a minute and retry", { statusAt30, at31 });
    } finally { chmodSync(seatRow, 0o600); }
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? String(e)}`, false);
} finally {
  console.error = realConsoleError;
  await service?.close().catch(() => {});
  await calloutNc?.close().catch(() => {});
  idpServer?.close();
  await fx.close();
}
finish();
