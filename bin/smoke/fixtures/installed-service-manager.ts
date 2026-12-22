import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { mintCreds, mintLifecycleUid, mkSecretDir, newIdentity, setupSpaceStreams, writeSecretFileAtomic } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, saveIdpSession, startAuthService } from "@cotal-ai/auth";
import { recordMesh, userAuthStateDir, type MeshEntry } from "@cotal-ai/workspace";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { bootDeliveryDaemon } from "../../../implementations/manager/smoke/_boot-delivery.js";

/** A loopback participant space with the stock auth service and an in-memory test identity. */
export async function withInstalledServiceSpace(label: string, home: string, root: string, scope: string[], run: (space: string) => Promise<void>, registryHome: string, seatCliHome?: string): Promise<void> {
  assert.ok(registryHome, "the fixture requires a private CLI registry home");
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = registryHome;
  const userHome = privateUserHome();
  try { await runInstalledServiceSpaces(label, home, root, scope, 1, spaces => run(spaces[0]!), seatCliHome); }
  finally {
    userHome.restore();
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
  }
}

/** {@link withInstalledServiceSpace} for `count` spaces on one broker, each with its own auth service
 *  and delivery daemon, signed in through the same test identity. */
export async function withInstalledServiceSpaces(label: string, home: string, root: string, scope: string[], count: number, run: (spaces: string[]) => Promise<void>, registryHome: string): Promise<void> {
  assert.ok(registryHome, "the fixture requires a private CLI registry home");
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = registryHome;
  const userHome = privateUserHome();
  try { await runInstalledServiceSpaces(label, home, root, scope, count, run); }
  finally {
    userHome.restore();
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
  }
}

async function runInstalledServiceSpaces(label: string, home: string, root: string, scope: string[], count: number, run: (spaces: string[]) => Promise<void>, seatCliHome?: string): Promise<void> {
  const keys = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(keys.publicKey), alg: "EdDSA", kid: "fixture", use: "sig" };
  const session = randomUUID(), subject = "fixture-owner";
  let origin: string;
  const idp = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url !== "/api/auth/token" || req.headers.authorization !== `Bearer ${session}`) return void res.writeHead(404).end("{}");
    const token = await new SignJWT({ email: "fixture@example.test" }).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
      .setAudience(origin).setSubject(subject).setIssuedAt().setExpirationTime("10m").sign(keys.privateKey);
    res.end(JSON.stringify({ token }));
  });
  await new Promise<void>((resolve, reject) => {
    idp.once("error", reject);
    idp.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = idp.address();
    assert(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
    const idpUrl = `${origin}/api/auth`;
    const broker = await startHostedAuthFixture(label, count, { idpUrl });
    try {
      const serve = async (index: number, spaces: string[]): Promise<void> => {
        if (index === broker.accounts.length) return run(spaces);
        const { space, auth, store, stateDir, accountPublicKey } = broker.accounts[index]!;
        await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
        const channels = seatCliHome ? [">"] : [];
        const actorScope = seatCliHome ? [...scope, "run", "role:default"] : scope;
        grantActor(stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, origin, subject), actor: "cli", scope: actorScope, allowSubscribe: channels, allowPublish: channels });
        const service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
          servers: broker.servers, store, storeIdentity: store.identity, stateDir, publicFace: { port: 0, trustedProxy: false } });
        try {
          const delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: store.identity });
          try {
            assert.ok(service.publicUrl, "the fixture auth service has a public face");
            const reply = await fetch(new URL("/.well-known/cotal-mesh", service.publicUrl));
            assert.ok(reply.ok, `fixture mesh export HTTP ${reply.status}`);
            const bundle = await reply.json() as { server: string; userAuth: NonNullable<MeshEntry["userAuth"]>; sentinelCreds: string };
            const dir = userAuthStateDir(root, space);
            mkSecretDir(dir);
            const sentinelCredsPath = join(dir, "sentinel.creds");
            writeSecretFileAtomic(sentinelCredsPath, bundle.sentinelCreds);
            const ts = new Date().toISOString();
            recordMesh({ space, server: bundle.server, root, mode: "user", origin: "manual", tlsRequired: false,
              // The stock export advertises production TLS; the fixture broker is loopback plaintext.
              policyCheckedAt: new Date(Date.now() + 3600_000).toISOString(),
              userAuth: { ...bundle.userAuth, remote: true, sentinelCredsPath }, ts });
            const signIn = { token: session, sub: subject, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
            saveIdpSession(home, idpUrl, signIn);
            if (seatCliHome && seatCliHome !== home) saveIdpSession(seatCliHome, idpUrl, signIn);
            await serve(index + 1, [...spaces, space]);
          } finally { await delivery.stop(); }
        } finally { await service.close(); }
      };
      await serve(0, []);
    } finally { await broker.close(); }
  } finally { await new Promise<void>(resolve => idp.close(() => resolve())); }
}
