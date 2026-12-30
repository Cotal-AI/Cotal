import assert from "node:assert/strict";
import { Algorithms, encodeAuthorizationResponse, encodeUser, type AuthorizationRequest } from "@nats-io/jwt";
import { fromCurveSeed, fromPublic } from "@nats-io/nkeys";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { accountHoldsConnection, decodeNatsJwt, MEMBERSHIP_INBOX_PREFIX, mintMembershipObserverCreds, nativeNkeySigner,
  newIdentity, principalKey, standaloneConnectOpts, type KickTarget } from "@cotal-ai/core";
import { AUTH_CALLOUT_SUBJECT } from "../src/callout.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { loadCalloutAuth } from "../src/store.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

const enc = (value: string) => new TextEncoder().encode(value);

export async function brokerRejectsExpiredAnswer(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const material = await loadCalloutAuth(account.store, account.space);
  assert(material);
  const nc = await connect({ servers: broker.servers, authenticator: credsAuthenticator(enc(material.calloutCreds)) });
  try {
    assert.equal(nc.info?.version, "2.15.1");
    const observer = await connect({ servers: broker.servers, inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
      authenticator: credsAuthenticator(enc(await mintMembershipObserverCreds(account.auth, newIdentity()))) });
    try {
      const owner = `u_${"a".repeat(26)}`, actor = "deadline_fixture";
      const issuer = createUserTokenIssuer({ issuer: "callout-deadline-fixture", key: await generateSigningKey() });
      const bearer = await issuer.issue({ owner, actor, space: account.space });
      const key = fromCurveSeed(enc(material.xkey.seed));
      const authSigner = nativeNkeySigner(enc(material.account.signingSeed)), userSigner = nativeNkeySigner(enc(account.auth.account.signingSeed!));
      let offset = -2;
      const sent: { target: KickTarget; offset: number }[] = [], failures: unknown[] = [];
      const sub = nc.subscribe(AUTH_CALLOUT_SUBJECT);
      const responder = (async () => { for await (const msg of sub) {
        const peer = msg.headers?.get("Nats-Server-Xkey");
        assert(peer);
        const plain = key.open(msg.data, peer);
        assert(plain);
        const { nats: req } = decodeNatsJwt<{ nats: AuthorizationRequest }>(new TextDecoder().decode(plain));
        const cid = req.client_info?.id;
        assert(typeof cid === "number" && cid > 0);
        const user = fromPublic(req.user_nkey);
        const jwt = await encodeUser(principalKey(owner, actor).name, user, fromPublic(account.accountPublicKey), {}, { signer: userSigner });
        const answer = await encodeAuthorizationResponse(user, fromPublic(req.server_id.id), authSigner,
          { jwt, issuer_account: material.account.pub }, { algorithm: Algorithms.v2, exp: Math.floor(Date.now() / 1000) + offset });
        assert(msg.respond(key.seal(enc(answer), peer)));
        sent.push({ target: { serverId: req.server_id.id, cid }, offset });
      } })().catch(error => failures.push(error));
      try {
        await nc.flush();
        const dial = () => connect({ servers: broker.servers,
          ...standaloneConnectOpts({ bearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
        await assert.rejects(dial(), /authorization/i);
        assert.deepEqual(failures, []);
        assert.deepEqual(sent.map(row => row.offset), [-2]);
        assert.equal(await accountHoldsConnection(observer, account.accountPublicKey, sent[0]!.target), "absent");
        offset = 30;
        const client = await dial();
        try {
          await client.flush();
          assert.deepEqual(sent.map(row => row.offset), [-2, 30]);
          assert.equal(await accountHoldsConnection(observer, account.accountPublicKey, sent[1]!.target), "present");
        } finally { await client.close(); }
        assert.deepEqual(failures, []);
      } finally { sub.unsubscribe(); await responder; }
    } finally { await observer.close(); }
  } finally { await nc.close(); }
}
