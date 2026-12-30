import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { actionContext, mintCreds, mintLifecycleUid, mkSecretDir, newIdentity, newTakeoverId, setupSpaceStreams, standaloneConnectOpts, writeSecretFileAtomic, type ActionContext, type RunHostPlanes } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, saveIdpSession, startAuthService } from "@cotal-ai/auth";
import { recordMesh, userAuthStateDir, type MeshEntry } from "@cotal-ai/workspace";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { bootDeliveryDaemon } from "../../../implementations/manager/smoke/_boot-delivery.js";
import { hostTimerWriter } from "../../../implementations/manager/smoke/_timer-writer.js";

export interface InstalledServiceSpace {
  owner: string;
  withRunJournal<T>(runId: string, read: (planes: RunHostPlanes, takeoverId: string) => Promise<T>): Promise<T>;
  withGoals<T>(read: (ctx: ActionContext) => Promise<T>): Promise<T>;
}

/** A loopback participant space with the stock auth service and an in-memory test identity. */
export async function withInstalledServiceSpace(label: string, home: string, root: string, scope: string[], run: (space: string, fixture: InstalledServiceSpace) => Promise<void>, registryHome: string, seatCliHome?: string, workflowTimers = false): Promise<void> {
  assert.ok(registryHome, "the fixture requires a private CLI registry home");
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = registryHome;
  const userHome = privateUserHome();
  try { await runInstalledServiceSpaces(label, home, root, scope, 1, (spaces, fixtures) => run(spaces[0]!, fixtures[0]!), seatCliHome, workflowTimers); }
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

async function runInstalledServiceSpaces(label: string, home: string, root: string, scope: string[], count: number, run: (spaces: string[], fixtures: InstalledServiceSpace[]) => Promise<void>, seatCliHome?: string, workflowTimers = false): Promise<void> {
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
      const serve = async (index: number, spaces: string[], fixtures: InstalledServiceSpace[]): Promise<void> => {
        if (index === broker.accounts.length) return run(spaces, fixtures);
        const { space, auth, store, stateDir, accountPublicKey } = broker.accounts[index]!;
        await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
        const channels = seatCliHome ? [">"] : [];
        const actorScope = seatCliHome ? [...scope, "run", "role:default"] : scope;
        const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, origin, subject);
        grantActor(stateDir, { owner, actor: "cli", scope: actorScope, allowSubscribe: channels, allowPublish: channels });
        const dial = async (profile: Parameters<typeof mintCreds>[2], opts?: Parameters<typeof mintCreds>[3]) => connect({ servers: broker.servers,
          ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), profile, opts), tls: false }), maxReconnectAttempts: 0 });
        const fixture: InstalledServiceSpace = {
          owner,
          async withRunJournal(runId, read) {
            const takeoverId = newTakeoverId();
            const nc = await dial("run-operator", { runOperator: { endpoint: "manager", runId, takeoverId } });
            try { return await read({ nc, ...await actionContext(nc, space) }, takeoverId); }
            finally { await nc.close(); }
          },
          async withGoals(read) {
            const nc = await dial("goal-writer", { goalWriter: { endpoint: "manager" } });
            try { return await read(await actionContext(nc, space)); }
            finally { await nc.close(); }
          },
        };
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
            const timerNc = workflowTimers ? await connect({ servers: broker.servers,
              ...standaloneConnectOpts({ creds: delivery.ep.wireCreds(), tls: false }), maxReconnectAttempts: 0 }) : undefined;
            try {
              const timer = timerNc && await hostTimerWriter(timerNc, space);
              try { await serve(index + 1, [...spaces, space], [...fixtures, fixture]); }
              finally { await timer?.stop(); }
            } finally { await timerNc?.close(); }
          } finally { await delivery.stop(); }
        } finally { await service.close(); }
      };
      await serve(0, [], []);
    } finally { await broker.close(); }
  } finally { await new Promise<void>(resolve => idp.close(() => resolve())); }
}
