/**
 * The callout's response-size bound (SPEC 13.9). A minted authorization response larger than the
 * bound gets a prompt signed denial, never a response the broker drops while the client waits to its
 * connect timeout. A response under the bound connects. The bound is the callout's `maxResponseBytes`
 * limit, set here below a normal response for the one case and left at its default for the other.
 * The maximum-capability fixture's sealed size against the default is priced in core's
 * principal-route smoke.
 *
 * Run: pnpm smoke:callout-response-size:auth   (needs nats-server on PATH; operator-mode callout, local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import { createSpaceAuth, isReachable, serverConfig, mintLifecycleUid } from "@cotal-ai/core";
import { CALLOUT_RESPONSE_MAX_BYTES, calloutLimits, createCalloutAuth, calloutPermissions, deriveOwnerToken, startAuthCallout, USER_TOKEN_VER } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const smokeUid = mintLifecycleUid();
const CONNECT_TIMEOUT_MS = 15000;
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };

check("the default bound is 263,168 bytes", CALLOUT_RESPONSE_MAX_BYTES === 263168 && calloutLimits().maxResponseBytes === 263168);
let threw = false;
try { calloutLimits({ maxResponseBytes: 0 }); } catch { threw = true; }
check("a bound below one byte is refused at startup", threw);


async function scenario(maxResponseBytes: number | undefined): Promise<{ rejected: boolean; elapsed: number; msg: string; log: string[] }> {
  const PORT = await pickFreePort();
  const SERVERS = `nats://127.0.0.1:${PORT}`;
  const space = `size-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(srv, dir);
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const ISS = "https://auth.cotal.test";
  const OWNER = deriveOwnerToken("d".repeat(32), "better-auth|human-size");
  const log: string[] = [];
  let calloutNc: NatsConnection | undefined;
  try {
    let up = false;
    for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
    if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
    calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
    startAuthCallout(calloutNc as never, {
      xkeySeed: callout.xkey.seed,
      authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
      dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
      space,
      token: { key: publicKey as never, issuer: ISS },
      recordIssuance: async () => {},
      authorizeActor: () => {},
      permissionsFor: calloutPermissions(() => ({ allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: smokeUid, scope: [] })),
      log: (l) => log.push(l),
      ...(maxResponseBytes !== undefined ? { limits: { maxResponseBytes } } : {}),
    });
    await calloutNc.flush();
    const now = Math.floor(Date.now() / 1000);
    const b = await new SignJWT({ sub: OWNER, ver: USER_TOKEN_VER, act: { owner: OWNER, actor: "agentx", scope: [], lifecycleUid: smokeUid } })
      .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(OWNER)
      .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 300).sign(privateKey as CryptoKey);
    const nonce = `ibx${randomUUID().replace(/-/g, "")}`;
    const t0 = Date.now();
    try {
      const nc = await connect({
        servers: SERVERS, authenticator: [credsAuthenticator(enc(callout.sentinelCreds)), tokenAuthenticator(b)],
        name: nonce, inboxPrefix: `_INBOX_${nonce}`, timeout: CONNECT_TIMEOUT_MS, maxReconnectAttempts: 0,
      });
      await nc.close();
      return { rejected: false, elapsed: Date.now() - t0, msg: "connected", log };
    } catch (e) {
      return { rejected: true, elapsed: Date.now() - t0, msg: (e as Error).message, log };
    }
  } finally {
    try { await calloutNc?.close(); } catch { /* */ }
    srv.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    releaseBroker();
  }
}

try {
  const over = await scenario(256);
  check("a response over the bound is refused promptly as an authorization violation", over.rejected && over.elapsed < CONNECT_TIMEOUT_MS / 2 && /authorization violation/i.test(over.msg), over);
  check("the callout logs it as a denial naming the size", over.log.some((l) => /outcome=denied/.test(l) && /over the 256/.test(l)), over.log);
  const under = await scenario(undefined);
  check("a normal response under the default bound connects", !under.rejected, under);
} catch (e) {
  fail++;
  console.error("  ✗ scenario threw:", e);
}
console.log(`\nCALLOUT-RESPONSE-SIZE SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
