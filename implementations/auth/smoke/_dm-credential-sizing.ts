import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Algorithms, encodeAuthorizationResponse, encodeUser } from "@nats-io/jwt";
import { createServer, createUser, fromPublic } from "@nats-io/nkeys";
import { generateKeyPair, SignJWT } from "jose";
import {
  calloutReaderId, createSpaceAuth, isReachable, MAX_MINTED_JWT_BYTES, mintCreds, nativeNkeySigner,
  newIdentity, permissionsFor, principalKey, principalTags, serverConfig,
  standaloneConnectOpts, unicastSubject, userInboxConnId,
} from "@cotal-ai/core";
import { calloutPermissions } from "../src/permissions.js";
import { CALLOUT_RESPONSE_MAX_BYTES, createCalloutAuth, startAuthCallout } from "../src/callout.js";
import { USER_TOKEN_VER } from "../src/token.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

type Shape = "recipient-allow" | "owner-allow" | "recipient-deny";
type Pub = { allow: string[]; deny?: string[] };
type Sample = { shape: Shape; n: number; narrow?: boolean };
const shapes: Shape[] = ["recipient-allow", "owner-allow", "recipient-deny"];
const references = { policy: 16 * 1024, mint: MAX_MINTED_JWT_BYTES };
const space = "dm-size";
const owner = `u_${"z".repeat(26)}`;
const actor = "s".repeat(64);
const uid = "m".repeat(32);
const staticId = newIdentity();
const opts = { lifecycleUid: uid, principal: { owner, actor } };
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const issuer = "https://identity.invalid";
const expiry = Math.floor(Date.now() / 1000) + 600;
const bearer = await new SignJWT({ sub: owner, ver: USER_TOKEN_VER, act: { owner, actor, lifecycleUid: uid } })
  .setProtectedHeader({ alg: "EdDSA" }).setIssuer(issuer).setAudience(space).setIssuedAt().setNotBefore("0s")
  .setExpirationTime(expiry).sign(privateKey);
const buildUser = calloutPermissions(() => ({ scope: [], lifecycleUid: uid, kind: "managed-agent" }));
const broad = unicastSubject(space, "*", "*", owner, actor);
const enc = new TextEncoder();

function base32(n: number) {
  return n.toString(32).replace(/./g, c => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(c, 32)]).padStart(26, "a");
}
function row(shape: Shape, i: number) {
  return unicastSubject(space, `u_${base32(i)}`, shape === "owner-allow" ? "*" : "r".repeat(64), owner, actor);
}
function withRows(base: Record<string, unknown>, sample: Sample) {
  const pub = base.pub as Pub;
  assert(pub.allow.includes(broad));
  const rows = Array.from({ length: sample.n }, (_, i) => row(sample.shape, i));
  const allow = sample.narrow ? pub.allow.filter(r => r !== broad) : pub.allow;
  return { ...base, pub: sample.shape === "recipient-deny"
    ? { ...pub, allow, ...(rows.length ? { deny: [...(pub.deny ?? []), ...rows] } : {}) }
    : { ...pub, allow: [...allow, ...rows] } };
}

const holder = createUser();
const server = createServer();
const dataSigner = nativeNkeySigner(enc.encode(auth.account.signingSeed));
const calloutSigner = nativeNkeySigner(enc.encode(callout.account.signingSeed));
const staticBase = permissionsFor("agent", space, { owner, actor, lifecycleUid: uid, connId: staticId.id }, {});
const calloutBase = buildUser({ owner, space, ver: USER_TOKEN_VER, exp: expiry, scope: [], act: { owner, actor, lifecycleUid: uid } }, userInboxConnId(owner, actor, "n".repeat(25)), calloutReaderId(server.getPublicKey(), 10));
const defaultStaticCreds = await mintCreds(auth, staticId, "agent", { lifecycleUid: uid, expiresAt: expiry });
const permanentStaticCreds = await mintCreds(auth, staticId, "agent", opts);
const staticCreds = await mintCreds(auth, staticId, "agent", { ...opts, expiresAt: expiry });
const staticJwt = staticCreds.match(/BEGIN NATS USER JWT-----\s+(\S+)/)?.[1];
assert(staticJwt);

async function measure(sample: Sample) {
  const signedStatic = await encodeUser("agent", fromPublic(staticId.id), fromPublic(auth.account.pub),
    { ...withRows(staticBase, sample), tags: principalTags(owner, actor) }, { signer: dataSigner, exp: expiry });
  const signedUser = await encodeUser(principalKey(owner, actor).name, fromPublic(holder.getPublicKey()), fromPublic(auth.account.pub),
    { ...withRows(calloutBase, sample), tags: principalTags(owner, actor) }, { signer: dataSigner, exp: expiry });
  const signedResponse = await encodeAuthorizationResponse(fromPublic(holder.getPublicKey()), fromPublic(server.getPublicKey()), calloutSigner,
    { jwt: signedUser, issuer_account: callout.account.pub }, { algorithm: Algorithms.v2 });
  const sealed = enc.encode(signedResponse).byteLength + 44; // xkv1 tag, nonce, and authentication code; cross-checked against the live response
  return { staticJwt: Buffer.byteLength(signedStatic), userJwt: Buffer.byteLength(signedUser), sealed };
}

type SizeKey = keyof Awaited<ReturnType<typeof measure>>;
async function boundary(sample: Omit<Sample, "n">, field: SizeKey, cap: number) {
  let lo = 0;
  let hi = 1;
  const at = (n: number) => measure({ ...sample, n });
  while ((await at(hi))[field] <= cap) hi *= 2;
  while (hi > lo + 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await at(mid))[field] <= cap) lo = mid;
    else hi = mid;
  }
  return { ...sample, field, cap, last: { n: lo, ...(await at(lo)) }, firstOver: { n: hi, ...(await at(hi)) } };
}

const version = execFileSync("nats-server", ["--version"], { encoding: "utf8" }).trim().match(/\d+\.\d+\.\d+/)?.[0];
assert(version === "2.14.0" || version === "2.12.12", `expected a repository pin, got ${version}`);
console.log(JSON.stringify({ kind: "setup", node: process.version, version, space, ownerLength: owner.length, actorLength: actor.length, uidLength: uid.length, references, staticProtocol: "CONNECT; no sealed callout response" }));

async function liveStack(expandedLimit: boolean) {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const conf = join(dir, "nats.conf");
  writeFileSync(conf, serverConfig(auth, [auth], { port, host: "127.0.0.1", storeDir: join(dir, "js"), brokerVersion: version,
    transport: { kind: "plaintext" }, extraAccounts: [callout.account] }));
  const proc = spawn("nats-server", ["-c", conf], { stdio: ["ignore", "ignore", "inherit"] });
  const exited = new Promise(resolve => proc.once("exit", resolve));
  const release = teardownOnSignal(proc, dir);
  let service: NatsConnection | undefined;
  let sample: Sample = { shape: "recipient-allow", n: 0 };
  let response = 0;
  let jwtBytes = 0;
  let recorded = false;
  let outcome = "";
  try {
    for (let i = 0; i < 80 && !await isReachable(servers); i++) await sleep(50);
    service = await connect({ servers, ...standaloneConnectOpts({ creds: callout.calloutCreds, tls: false }), reconnect: false });
    const nc = service;
    const maxPayload = nc.info?.max_payload;
    assert(maxPayload);
    const cap = expandedLimit ? maxPayload : Math.min(maxPayload, CALLOUT_RESPONSE_MAX_BYTES);
    startAuthCallout({ info: nc.info, async *subscribe(subject, subOpts) {
      for await (const m of nc.subscribe(subject, subOpts)) yield { data: m.data, headers: m.headers, respond(data) {
        response = data.length;
        return m.respond(data);
      } };
    } }, {
      space, xkeySeed: callout.xkey.seed, authAccount: callout.account, dataAccount: auth.account,
      token: { key: publicKey, issuer }, expectedServerIds: [nc.info!.server_id],
      authorizeActor: async t => { assert.equal(t.owner, owner); assert.equal(t.act.actor, actor); assert.equal(t.act.lifecycleUid, uid); },
      recordIssuance: async () => { recorded = true; },
      permissionsFor: (t, id, reader) => {
        assert.match(reader, /_\d{2}$/);
        return withRows(buildUser(t, id, reader), sample);
      },
      onMint: ({ jwt }) => { jwtBytes = Buffer.byteLength(jwt); },
      limits: expandedLimit ? { maxResponseBytes: cap } : undefined,
      log: line => { outcome = [line.match(/\boutcome=(\w+)/)?.[1], line.match(/\breason=(.*)$/)?.[1]].filter(Boolean).join(" "); },
    });
    await nc.flush();
    // Payload-reader rows embed the broker-assigned client id. Keep every observed id two digits
    // so the model and both independent broker runs have the same baseline.
    for (let i = 0; i < 10; i++) {
      const client = await connect({ servers, ...standaloneConnectOpts({ creds: staticCreds, tls: false }), reconnect: false });
      await client.close();
    }
    console.log(JSON.stringify({ kind: "broker-budget", expandedLimit, maxPayload, cap }));
    if (!expandedLimit) {
      const client = await connect({ servers, ...standaloneConnectOpts({ creds: staticCreds, tls: false }), reconnect: false });
      await client.flush();
      await client.close();
      const stock = await connect({ servers, ...standaloneConnectOpts({ creds: defaultStaticCreds, tls: false }), reconnect: false });
      await stock.flush();
      await stock.close();
      console.log(JSON.stringify({ kind: "static-baseline-live", jwt: Buffer.byteLength(staticJwt!), stockLocalJwt: defaultStaticCreds.match(/BEGIN NATS USER JWT-----\s+(\S+)/)?.[1].length, sealed: null }));
    }
    async function dial(test: Sample) {
      sample = test;
      response = jwtBytes = 0;
      recorded = false;
      outcome = "";
      const start = performance.now();
      let clientError: string | null = null;
      let client: NatsConnection | undefined;
      try {
        client = await connect({ servers, ...standaloneConnectOpts({ bearer, sentinelCreds: callout.sentinelCreds, tls: false }), reconnect: false, timeout: 5000 });
        await client.flush();
      } catch (e) {
        clientError = String(e);
      } finally { await client?.close(); }
      assert(response > 0);
      const expected = await measure(test);
      assert.equal(clientError === null, expected.sealed <= cap);
      if (clientError === null) {
        assert.equal(jwtBytes, expected.userJwt);
        assert.equal(response, expected.sealed);
      } else {
        assert(response < cap && outcome.startsWith("denied"));
      }
      console.log(JSON.stringify({ kind: "live-callout", expandedLimit, ...test, modeledMint: expected, response, jwtBytes, recorded, outcome, clientError, ms: Math.round(performance.now() - start) }));
    }
    if (!expandedLimit) {
      await dial({ shape: "recipient-allow", n: 0 });
      for (const shape of shapes) await dial({ shape, n: 1 });
    }
    for (const shape of shapes) {
      for (const narrow of shape === "recipient-deny" ? [false] : [false, true]) {
        const shapeOpts = { shape, narrow };
        const point = await boundary(shapeOpts, "sealed", cap);
        console.log(JSON.stringify({ kind: "threshold", ...point }));
        await dial({ ...shapeOpts, n: point.last.n });
        await dial({ ...shapeOpts, n: point.firstOver.n });
      }
    }
  } finally {
    await service?.close();
    proc.kill("SIGTERM");
    await exited;
    release();
    rmSync(dir, { recursive: true, force: true });
  }
}

const baseline = await measure({ shape: "recipient-allow", n: 0 });
assert.equal(baseline.staticJwt, Buffer.byteLength(staticJwt));
console.log(JSON.stringify({ kind: "baseline-codec", ...baseline, permanentStaticJwt: permanentStaticCreds.match(/BEGIN NATS USER JWT-----\s+(\S+)/)?.[1].length }));
for (const shape of shapes) {
  for (const n of [1, 100]) {
    const measured = await measure({ shape, n });
    console.log(JSON.stringify({ kind: "increment", shape, n, subjectBytes: Buffer.byteLength(row(shape, 0)), ...measured,
      deltaStatic: measured.staticJwt - baseline.staticJwt, deltaUser: measured.userJwt - baseline.userJwt, deltaSealed: measured.sealed - baseline.sealed }));
  }
  for (const narrow of shape === "recipient-deny" ? [false] : [false, true]) {
    for (const [field, cap] of [["staticJwt", references.policy], ["userJwt", references.policy], ["staticJwt", references.mint]] as const) {
      const point = await boundary({ shape, narrow }, field, cap);
      console.log(JSON.stringify({ kind: "threshold", ...point }));
    }
  }
}
await liveStack(false);
await liveStack(true);
