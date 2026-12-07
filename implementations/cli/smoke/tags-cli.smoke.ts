/** The built tags command with a local IdP and a real Auth service and broker. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mintCreds, mintLifecycleUid, newIdentity, seedChannelRegistry, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { recordMesh, userAuthStateDir } from "@cotal-ai/workspace";
import { startHostedAuthFixture, type HostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, startAuthService } from "../../auth/src/index.js";
import { saveIdpSession } from "../../auth/src/login.js";

const suite = createSuite();
const channel = "labels.shared";
const refusal = "You are not authorized to use display labels on that channel.";
const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
const require = createRequire(new URL("../../auth/package.json", import.meta.url));
const { exportJWK, generateKeyPair, SignJWT } = await import(require.resolve("jose")) as typeof import("../../auth/node_modules/jose/dist/types/index.d.ts");
const key = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(key.publicKey), alg: "EdDSA", kid: "tags-cli", use: "sig" };
const tokens = new Map<string, string>();
let tokenRequests = 0;
const idp = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/jwks") { res.end(JSON.stringify({ keys: [jwk] })); return; }
  const token = tokens.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
  if (req.url === "/api/auth/token" && token) { tokenRequests++; res.end(JSON.stringify({ token })); return; }
  res.writeHead(404).end("{}");
});
await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
const idpUrl = `${origin}/api/auth`;

try {
  const fixture = await startHostedAuthFixture("cli-tag-errors", 1, { idpUrl });
  try { await checkRefusals(fixture); }
  finally { await fixture.close(); }
} finally { await new Promise<void>(resolve => idp.close(() => resolve())); }
assert.equal(suite.passed() + suite.failed(), 6);
suite.finish();

async function checkRefusals(fixture: HostedAuthFixture) {
  const { space, stateDir, store, accountPublicKey, auth, sentinelCreds } = fixture.accounts[0]!;
  const home = join(fixture.dir, "home"), root = join(fixture.dir, "project");
  mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" };
  process.env.COTAL_HOME = home;
  const state = userAuthStateDir(root, space);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const sentinelCredsPath = join(state, "sentinel.creds");
  writeFileSync(sentinelCredsPath, sentinelCreds, { mode: 0o600 });
  const broker = { servers: fixture.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") };
  await setupSpaceStreams(broker);
  await seedChannelRegistry({ ...broker, file: { channels: { [channel]: {} } } });
  const ownerSecret = await loadOwnerSecret(store, space);
  assert.ok(ownerSecret);
  for (const [person, scope, allowSubscribe] of [["no-tags", [], [channel]], ["no-read", ["tags"], []]] as const) {
    grantActor(stateDir, { owner: deriveOwnerForIdpSubject(ownerSecret, origin, person), actor: "cli", lifecycleUid: mintLifecycleUid(),
      scope: [...scope], allowSubscribe: [...allowSubscribe], allowPublish: [] });
    tokens.set(person, await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
      .setAudience(origin).setSubject(person).setIssuedAt().setExpirationTime("10m").sign(key.privateKey));
  }
  const service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
    servers: fixture.servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false } });
  try {
    assert.ok(service.publicUrl);
    recordMesh({ space, server: fixture.servers, root, mode: "user", origin: "manual", ts: new Date().toISOString(),
      userAuth: { provider: "cotal", remote: true, sentinelCredsPath, idp: { url: idpUrl, issuer: origin, audience: origin }, endpoints: { url: service.publicUrl } } });
    await gradeRefusals(space, root, env);
  } finally { await service.close(); }
}

async function gradeRefusals(space: string, root: string, env: NodeJS.ProcessEnv) {
  const cli = (format: string) => new Promise<{ code: number; text: string }>((resolve, reject) => {
    execFile(process.execPath, [bin, "tags", "list", channel, "--space", space, format], { cwd: root, env, timeout: 45_000 }, (error, stdout, stderr) => {
      const code = error?.code ?? 0;
      if (typeof code !== "number") { reject(error); return; }
      resolve({ code, text: stdout + stderr });
    });
  });
  const signedOut = await cli("--json");
  const error = JSON.parse(signedOut.text).error;
  suite.check("the signed-out CLI preserves the local sign-in remedy and never talks to the IdP", signedOut.code === 2 &&
    error?.code === "AUTH_REQUIRED" && /cotal login --idp/.test(`${error.message} ${error.remedy}`) && tokenRequests === 0, signedOut);
  const denied = new Map<string, { plain: string; json: string }>();
  for (const person of ["no-tags", "no-read"]) {
    saveIdpSession(env.COTAL_HOME!, idpUrl, { token: person, expiresAt: Math.floor(Date.now() / 1000) + 600, sub: person });
    const before = tokenRequests;
    const plain = await cli("--plain");
    const json = await cli("--json");
    const receipt = JSON.parse(json.text);
    suite.check(`${person}: exit 2 with the same plain refusal`, plain.code === 2 && plain.text.includes(refusal) &&
      !/REFUSED BY THE BROKER|supported auth service/.test(plain.text), plain);
    suite.check(`${person}: exit 2 with only the common JSON refusal and not-executed outcome`, json.code === 2 &&
      receipt.result === null && receipt.error?.code === "PERMISSION_DENIED" && receipt.error.message === refusal &&
      receipt.error.remedy === undefined && receipt.error.cause?.outcome === "not-executed" && tokenRequests === before + 2, json);
    denied.set(person, { plain: plain.text, json: json.text });
  }
  suite.check("the two mesh refusals are indistinguishable in both formats",
    JSON.stringify(denied.get("no-read")) === JSON.stringify(denied.get("no-tags")), [...denied]);
}
