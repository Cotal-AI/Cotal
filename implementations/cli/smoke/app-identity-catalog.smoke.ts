/** Run the built CLI as a native connector would, against a changing loopback account catalog. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveIdpSession } from "@cotal-ai/auth";
import { findMesh } from "@cotal-ai/workspace";

const bin = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
const home = mkdtempSync(join(tmpdir(), "native-space-catalog-"));
const old = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;
// No host sign-in, native session, or caller's target flags reach the child. Discovery must
// reach the missing-session refusal; it must never ask for approval or issue an identity.
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
  XDG_CONFIG_HOME: home, COTAL_HOME: home, COTAL_NO_PROMPT: "1", DO_NOT_TRACK: "1" };
let origin = "", reads = 0, writes = 0, failed = false;
const names = ["first"];
const server = createServer((req, res) => {
  if (req.method !== "GET") { writes++; res.writeHead(405).end(); return; }
  if (req.url === "/api/auth/token") {
    const payload = Buffer.from(JSON.stringify({ iss: origin, sub: "reader" })).toString("base64url");
    res.writeHead(200, { "content-type": "application/json", link: `<${origin}/spaces>; rel="https://cotal.ai/relations/space-catalog"` });
    res.end(JSON.stringify({ token: `eyJhbGciOiJub25lIn0.${payload}.` }));
  } else if (req.url === "/spaces") {
    reads++;
    if (failed) { res.writeHead(503).end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ v: 1, account: { idpUrl: `${origin}/api/auth`, issuer: origin, sub: "reader" }, spaces: names.map(space => ({
      id: `id-${space}`, slug: space, name: space, kind: "team", role: "member", registration: { space, server: "nats://127.0.0.1:1", tlsRequired: false,
        userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: "catalog" }, endpoints: { url: `${origin}/exchange` } }, sentinelCreds: "test-only" },
    })) }));
  } else { res.writeHead(404).end(); }
});
function cli(args: string[], expectedExit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, ...args], { cwd: home, env, timeout: 30_000 }, (err, stdout, stderr) => {
      try { assert.equal(err?.code ?? 0, expectedExit, stderr); resolve(stdout); } catch (e) { reject(e); }
    });
  });
}
async function lookup(space: string): Promise<string> {
  const reply = JSON.parse(await cli(["app-identity", "provision", "--name", "reader", "--space", space], 1));
  assert.equal(reply.ok, false);
  assert.equal(typeof reply.error, "string");
  return reply.error;
}
try {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  saveIdpSession(home, `${origin}/api/auth`, { token: "test-only", sub: "reader", expiresAt: Math.floor(Date.now() / 1000) + 300 });
  await cli(["sync", "--json"], 0);
  assert.equal(reads, 1); assert.ok(findMesh("first"));
  names.push("new-team");
  assert.equal(findMesh("new-team"), undefined);
  const added = await lookup("new-team");
  assert.equal(reads, 2, "an explicit registry miss forces one catalog read");
  assert.ok(findMesh("new-team")); assert.match(added, /needs its native session identity/);
  assert.match(await lookup("new-team"), /needs its native session identity/); assert.equal(reads, 2, "known names need no retry");
  assert.match(await lookup("absent"), /no space named "absent" is registered here/); assert.equal(reads, 3);
  failed = true;
  assert.match(await lookup("not-checked"), /catalog.*(failed|refresh)|refresh.*catalog/i); assert.equal(reads, 4);
  assert.equal(writes, 0, "catalog discovery made no approval or exchange request");
  console.log("4 native named-space CLI cases passed: new, known, absent, refresh failed; no approval or exchange");
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (old === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = old;
  rmSync(home, { recursive: true, force: true });
}
