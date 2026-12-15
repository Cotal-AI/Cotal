import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopPayload } from "./aged-desktop-payload.mjs";

const version = "0.195.0";
const bytes = Buffer.from("fixture desktop package bytes");
const sha = createHash("sha256").update(bytes).digest("hex");
const metadataLabel = "read published desktop release digest";

// No request leaves the process: the call double answers the metadata read from memory and fakes the extraction.
function harness(t, options) {
  const root = mkdtempSync(join(tmpdir(), "aged-payload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, `Cotal_${version}_amd64.deb`);
  writeFileSync(archive, bytes);
  const calls = [];
  const call = async (label, command, args) => {
    calls.push({ label, command });
    if (label === metadataLabel) return { exit: 0, stdout: JSON.stringify({ assets: [{ name: `Cotal_${version}_amd64.deb`, digest: `sha256:${sha}` }] }), stderr: "" };
    if (command === "dpkg-deb") {
      mkdirSync(join(args[2], "usr/lib/Cotal/runtime"), { recursive: true });
      writeFileSync(join(args[2], "usr/lib/Cotal/runtime/desktop-runtime.json"), JSON.stringify({ version }));
      return { exit: 0, stdout: "", stderr: "" };
    }
    assert.fail(`unexpected call: ${label}`);
  };
  const ctx = { call, root, options: { [`desktop-${version}-deb`]: archive, ...options } };
  return { ctx, calls, destination: join(root, "app") };
}
const metadataReads = calls => calls.filter(row => row.label === metadataLabel).length;

test("a handed-in desktop digest is used without any release metadata request", async t => {
  const { ctx, calls, destination } = harness(t, { [`desktop-${version}-digest`]: sha });
  const payload = await desktopPayload(ctx, version, destination, undefined);
  assert.deepEqual(payload, { version, sha256: sha });
  assert.equal(metadataReads(calls), 0);
  assert.deepEqual(calls.map(row => row.command), ["dpkg-deb"]);
});

test("a handed-in digest that does not match the package fails before extraction", async t => {
  const { ctx, calls, destination } = harness(t, { [`desktop-${version}-digest`]: "f".repeat(64) });
  await assert.rejects(desktopPayload(ctx, version, destination, undefined), /different release digest/);
  assert.equal(metadataReads(calls), 0);
  assert(!calls.some(row => row.command === "dpkg-deb"));
});

test("a malformed or empty handed-in digest fails and never falls back to the metadata read", async t => {
  for (const handed of ["", "sha256:" + sha, sha.toUpperCase(), "abc"]) {
    const { ctx, calls, destination } = harness(t, { [`desktop-${version}-digest`]: handed });
    await assert.rejects(desktopPayload(ctx, version, destination, undefined), /released desktop archive digest is required/);
    assert.equal(metadataReads(calls), 0);
  }
});

test("a digest option present with no value fails and never falls back to the metadata read", async t => {
  const { ctx, calls, destination } = harness(t, { [`desktop-${version}-digest`]: undefined });
  await assert.rejects(desktopPayload(ctx, version, destination, undefined), /released desktop archive digest is required/);
  assert.equal(metadataReads(calls), 0);
});

test("without a handed-in digest the release metadata is read once, as in a hand run", async t => {
  const { ctx, calls, destination } = harness(t, {});
  const payload = await desktopPayload(ctx, version, destination, undefined);
  assert.equal(payload.sha256, sha);
  assert.equal(metadataReads(calls), 1);
});

test("a pinned source digest never reads release metadata", async t => {
  const { ctx, calls, destination } = harness(t, {});
  await desktopPayload(ctx, version, destination, sha);
  assert.equal(metadataReads(calls), 0);
});
