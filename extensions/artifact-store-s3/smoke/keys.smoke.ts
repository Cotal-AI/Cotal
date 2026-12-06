/**
 * The `s3` store's pure parts, with no server: key building refuses anything that is not one token,
 * checksums decode only to 32 bytes, the config refuses what it does not know and never echoes a
 * value, and the role rows confine each role.
 */
import assert from "node:assert/strict";
import {
  checksumToDigest, copySource, digestToChecksum, durableKey, parseDurableKey, parseStageKey, proofStageKey, spaceSegment, stageKey,
  stagingPrefix, objectsPrefix,
} from "../src/keys.js";
import { inspectS3Credentials, parseS3Config, parseS3Credentials } from "../src/config.js";
import { roleRows } from "../src/clients.js";
import { s3ArtifactStore } from "../src/index.js";

let passed = 0;
const cell = (name: string, fn: () => void) => { fn(); passed++; console.log(`  ✓ ${name}`); };
const throws = (fn: () => unknown, re: RegExp) => assert.throws(fn, re);

const d = `sha256:${"ab".repeat(32)}`;
const u = "0123456789abcdef0123456789abcdef";
const g = "0123456789abcdef";
const seg = spaceSegment("my space/with odd:chars");

cell("a space becomes one fixed-length hex segment, distinct per name", () => {
  assert.match(seg, /^[0-9a-f]{64}$/);
  assert.notEqual(seg, spaceSegment("my space"));
});
cell("keys are built only from single tokens, under the space and generation", () => {
  assert.equal(stageKey(seg, g, u), `staging/${seg}/${g}/${u}`);
  assert.equal(durableKey(seg, g, d, u), `objects/${seg}/${g}/${"ab".repeat(32)}/${u}`);
  throws(() => stageKey(seg, g, "../x"), /upload id/);
  throws(() => stageKey(seg, "nothex!", u), /generation/);
  throws(() => durableKey(seg, g, "sha256:AB", u), /digest/);
  throws(() => stageKey("not-a-segment", g, u), /space segment/);
});
cell("listed keys parse back only when they are exactly one upload or one (digest, upload)", () => {
  assert.equal(parseStageKey(stagingPrefix(seg, g), stageKey(seg, g, u)), u);
  assert.equal(parseStageKey(stagingPrefix(seg, g), `${stagingPrefix(seg, g)}${u}/extra`), undefined);
  assert.deepEqual(parseDurableKey(objectsPrefix(seg, g), durableKey(seg, g, d, u)), { digest: d, uploadId: u });
  assert.equal(parseDurableKey(objectsPrefix(seg, g), proofStageKey(seg, `proof-${u}`)), undefined);
});
cell("proof keys sit under =proof, which no generation's prefix contains", () => {
  assert.ok(proofStageKey(seg, `proof-${u}`).startsWith(`staging/${seg}/=proof/`));
  assert.ok(!proofStageKey(seg, `proof-${u}`).startsWith(stagingPrefix(seg, g)));
});
cell("checksums: a digest round-trips, and only a 32-byte value decodes", () => {
  assert.equal(checksumToDigest(digestToChecksum(d)), d);
  assert.equal(checksumToDigest(Buffer.alloc(31).toString("base64")), undefined);
  assert.equal(checksumToDigest("not base64"), undefined);
});
cell("a copy source URI-encodes every segment", () => {
  assert.equal(copySource("b", "staging/a b/c"), "b/staging/a%20b/c");
});
cell("the config refuses unknown keys, a bad bucket, a link lifetime past 300 s, and echoes no value", () => {
  const ok = parseS3Config(JSON.stringify({ region: "us-east-1", bucket: "my-bucket" }));
  assert.equal(ok.linkTtlSeconds, 300);
  assert.match(ok.configId, /^[0-9a-f]{64}$/);
  throws(() => parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", extra: 1 })), /1 unknown key;/);
  try { parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", "AKIAsecretname": 1 })); assert.fail("accepted"); }
  catch (e) { assert.doesNotMatch(String((e as Error).message), /AKIAsecretname/); }
  throws(() => parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", endpoint: "http://host:9000/sub" })), /more than a host/);
  assert.equal(parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", endpoint: "http://host:9000/" })).endpoint, "http://host:9000");
  throws(() => parseS3Config(JSON.stringify({ region: "r", bucket: "Bad_Bucket" })), /bucket name/);
  throws(() => parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", linkTtlSeconds: 301 })), /1 to 300/);
  throws(() => parseS3Config(JSON.stringify({ region: "r", bucket: "my-bucket", endpoint: "http://u:p@host" })), /more than a host/);
  throws(() => parseS3Config(undefined), /has no s3-config.json/);
});
cell("credentials need every role, and a refusal never contains a secret", () => {
  const role = { accessKeyId: "AKIA", secretAccessKey: "s3cr3t-value" };
  const all = Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, role]));
  assert.equal(parseS3Credentials(JSON.stringify(all)).sweeper.secretAccessKey, "s3cr3t-value");
  const { sweeper: _drop, ...missing } = all;
  try { parseS3Credentials(JSON.stringify({ ...missing, verifier: { accessKeyId: "AKIA" } })); assert.fail("accepted"); }
  catch (e) { assert.doesNotMatch(String((e as Error).message), /s3cr3t-value|AKIA/); }
  try { parseS3Credentials(JSON.stringify({ ...all, "s3cr3t-role-name": role })); assert.fail("accepted"); }
  catch (e) { assert.doesNotMatch(String((e as Error).message), /s3cr3t-role-name/); }
});
cell("inspecting credentials reports each role without throwing and names no key", () => {
  const role = { accessKeyId: "AKIA", secretAccessKey: "s3cr3t-value" };
  const all = Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, role]));
  assert.deepEqual(inspectS3Credentials(JSON.stringify(all)), { roles: { uploadSigner: "present", downloadSigner: "present", verifier: "present", promoter: "present", sweeper: "present" } });
  const { sweeper: _s, ...noSweeper } = all;
  const r = inspectS3Credentials(JSON.stringify({ ...noSweeper, verifier: { accessKeyId: "AKIA" } }));
  assert.equal(r.roles.sweeper, "absent"); assert.equal(r.roles.verifier, "does not parse"); assert.equal(r.roles.promoter, "present"); assert.equal(r.credentials, undefined);
  assert.equal(inspectS3Credentials(undefined).credentials, "absent");
  assert.equal(inspectS3Credentials("{not json").credentials, "does not parse");
  const extra = inspectS3Credentials(JSON.stringify({ ...all, other: role }));
  assert.equal(extra.credentials, "does not parse");
  assert.doesNotMatch(JSON.stringify([r, extra]), /AKIA|s3cr3t/);
});
cell("role rows: the signers sign one namespace each, the sweeper lists and deletes, nobody else deletes", () => {
  const rows = roleRows(seg);
  assert.deepEqual(rows.uploadSigner.prefixes, [`staging/${seg}/`]);
  assert.deepEqual(rows.downloadSigner.prefixes, [`objects/${seg}/`]);
  for (const [name, row] of Object.entries(rows)) if (name !== "sweeper") assert.ok(!row.ops.includes("DeleteObject"), name);
  assert.deepEqual(rows.promoter.source, [`staging/${seg}/`]);
});
cell("the store declares the direct path and opens only over a material reader", () => {
  assert.equal(s3ArtifactStore.direct, true);
  throws(() => s3ArtifactStore.open("x", {}), /needs its "material" handle/);
});

console.log(`artifact-store-s3 keys: ${passed} passed, 0 failed`);
