/**
 * The `cotal_artifact_fetch` tool, with no broker: the agent's endpoint call is a stand-in that answers
 * `fetch-begin` and `fetch-chunk` as the daemon would, so every cell drives the real tool and the real
 * `fetchArtifact` beneath it.
 *
 * New surface: on main there is no `cotal_artifact_fetch`, no `attachmentFileName` and no image field on a
 * tool result, so every cell here is new. The tool also reads a file addressed to the agent alone, by the
 * attempt id an `ai.cotal.attachment` part names.
 *
 * Run: pnpm smoke:artifact-fetch-tool
 */
import nodeAssert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { ARTIFACTS_CAPABILITY } from "@cotal-ai/core";
// RELATIVE, not the package specifier, so the bytes graded are the bytes in this tree.
import { cotalToolSpecs, type AgentConfig, type MeshAgent, type ToolResult } from "../src/index.js";
import { ARTIFACT_FETCH_IMAGE_MAX_BYTES, attachmentFileName, attachmentPath } from "../src/tool-specs-artifacts.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const scratch = mkdtempSync(join(tmpdir(), "cotal-artifact-fetch-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const base: AgentConfig = {
  space: "main", name: "reader", servers: "nats://127.0.0.1:4222", tls: false, kind: "agent",
  subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], creds: "creds",
};
const holder: AgentConfig = { ...base, capabilities: [ARTIFACTS_CAPABILITY] };

const digestOf = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const hexOf = (digest: string) => digest.slice("sha256:".length);

/** A stand-in agent whose endpoint answers the artifacts reads with `stored`. */
function agentServing(stored: { bytes: Uint8Array; name: string; mediaType: string }, onChunk?: () => void): MeshAgent {
  const reply = (data: unknown) => ({ reply: { ok: true, data } });
  return {
    invokeEndpoint: async (_endpoint: string, command: string, args?: Record<string, unknown>) => {
      if (command === "fetch-begin") return reply({ name: stored.name, mediaType: stored.mediaType, size: stored.bytes.byteLength });
      if (command === "fetch-chunk") {
        onChunk?.();
        const offset = args!.offset as number;
        const chunk = stored.bytes.subarray(offset, offset + 64 * 1024);
        return reply({ data: Buffer.from(chunk).toString("base64"), complete: offset + chunk.byteLength >= stored.bytes.byteLength });
      }
      throw new Error(`unexpected command ${command}`);
    },
  } as unknown as MeshAgent;
}

async function fetchWith(env: NodeJS.ProcessEnv, agent: MeshAgent, args: { digest?: string; channel?: string; attemptId?: string }, config = holder): Promise<ToolResult> {
  const tool = cotalToolSpecs(config, "smoke", env).find((s) => s.name === "cotal_artifact_fetch");
  assert.ok(tool, "cotal_artifact_fetch is offered to an agent holding the artifacts capability");
  return tool!.run(agent, config, args);
}

const freshRoot = (label: string) => {
  const root = join(scratch, label);
  mkdirSync(root);
  return root;
};

// ---- Offered only with the capability ------------------------------------------------------------
{
  const names = (config: AgentConfig) => new Set(cotalToolSpecs(config, "smoke", {}).map((s) => s.name));
  assert.ok(names(holder).has("cotal_artifact_fetch"), "listed with the artifacts capability");
  assert.ok(!names(base).has("cotal_artifact_fetch"), "not listed without the artifacts capability");
  assert.ok(!names({ ...base, creds: undefined }).has("cotal_artifact_fetch"), "not listed in open mode either: open mode serves no artifacts endpoint");
}

// ---- A fetch saves the verified bytes privately, with an ignore file -----------------------------
{
  const root = freshRoot("ok");
  const bytes = new TextEncoder().encode("hello artifacts\n");
  const digest = digestOf(bytes);
  const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes, name: "notes.txt", mediaType: "text/plain" }), { digest, channel: "general" });
  const path = join(root, ".cotal", "attachments", hexOf(digest), "notes.txt");
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(r.structured, { path, name: "notes.txt", mediaType: "text/plain", size: bytes.byteLength }, "the reply gives path, name, media type and size");
  assert.deepEqual(new Uint8Array(readFileSync(path)), bytes, "the saved file holds the verified bytes");
  if (process.platform !== "win32") {
    assert.equal(lstatSync(path).mode & 0o777, 0o600, "the saved file is private (0600)");
    for (const dir of [join(root, ".cotal"), join(root, ".cotal", "attachments"), join(root, ".cotal", "attachments", hexOf(digest))])
      assert.equal(lstatSync(dir).mode & 0o777, 0o700, `${dir} is private (0700)`);
  }
  assert.equal(readFileSync(join(root, ".cotal", "attachments", ".gitignore"), "utf8"), "*\n", "the attachments folder ignores everything in it");
  assert.equal(r.images, undefined, "a text artifact is never returned as an image");
  // A second fetch leaves an existing ignore file as it is.
  writeFileSync(join(root, ".cotal", "attachments", ".gitignore"), "kept\n");
  await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes, name: "notes.txt", mediaType: "text/plain" }), { digest, channel: "general" });
  assert.equal(readFileSync(join(root, ".cotal", "attachments", ".gitignore"), "utf8"), "kept\n", "an existing ignore file is left as it is");
}

// ---- No workspace root: refuses, writes nothing ---------------------------------------------------
{
  const bytes = new TextEncoder().encode("x");
  for (const env of [{}, { COTAL_WORKSPACE_ROOT: "" }, { COTAL_WORKSPACE_ROOT: "  " }, { COTAL_WORKSPACE_ROOT: "relative/root" }] as NodeJS.ProcessEnv[]) {
    const before = readdirSync(scratch).length;
    const r = await fetchWith(env, agentServing({ bytes, name: "x", mediaType: "text/plain" }), { digest: digestOf(bytes), channel: "general" });
    assert.equal(r.isError, true, "a session with no workspace root refuses");
    assert.match(r.text, /started outside a manager, so it has no workspace root to save attachments to/);
    assert.equal(readdirSync(scratch).length, before, "and writes nothing");
  }
}

// ---- A digest mismatch writes nothing --------------------------------------------------------------
{
  const root = freshRoot("mismatch");
  const bytes = new TextEncoder().encode("the bytes served");
  const asked = digestOf(new TextEncoder().encode("the bytes asked for"));
  const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes, name: "a.txt", mediaType: "text/plain" }), { digest: asked, channel: "general" });
  assert.equal(r.isError, true, "bytes that do not hash to the digest refuse");
  assert.match(r.text, /hash to/);
  assert.equal(existsSync(join(root, ".cotal")), false, "and nothing is written, not even a folder");
}

// ---- Links on the way, and at the target, refuse ----------------------------------------------------
if (process.platform !== "win32") {
  const bytes = new TextEncoder().encode("linked");
  const digest = digestOf(bytes);
  const serving = agentServing({ bytes, name: "f.txt", mediaType: "text/plain" });
  const elsewhere = freshRoot("elsewhere");
  for (const [label, link] of [
    [".cotal", (root: string) => join(root, ".cotal")],
    ["attachments", (root: string) => join(root, ".cotal", "attachments")],
    ["<hex>", (root: string) => join(root, ".cotal", "attachments", hexOf(digest))],
  ] as const) {
    const root = freshRoot(`link-${label.replace(/[<>]/g, "")}`);
    const at = link(root);
    mkdirSync(join(at, ".."), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, at);
    const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, serving, { digest, channel: "general" });
    assert.equal(r.isError, true, `a symbolic link at ${label} refuses`);
    assert.deepEqual(readdirSync(elsewhere), [], `and nothing is written through the ${label} link`);
  }
  // A link swapped in while the bytes are arriving, before the folders are made: ensureDirNoSymlink
  // refuses it on the way.
  {
    const root = freshRoot("link-swapped-early");
    const outside = freshRoot("swapped-early-outside");
    let swapped = false;
    const swapping = agentServing({ bytes, name: "f.txt", mediaType: "text/plain" }, () => {
      if (swapped) return;
      swapped = true;
      mkdirSync(join(root, ".cotal"), { mode: 0o700 });
      symlinkSync(outside, join(root, ".cotal", "attachments"));
    });
    const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, swapping, { digest, channel: "general" });
    assert.ok(swapped && r.isError === true, "a link swapped in for the attachments folder while the bytes arrive refuses");
    assert.deepEqual(readdirSync(outside), [], "and nothing is written in the link's target");
  }
  // A link swapped in after the folders are made and checked, before the write: only the containment
  // check right before the write sees it. Driven through attachmentPath and its beforeWrite, the two
  // steps the tool runs back to back, so the swap lands between them.
  {
    const root = freshRoot("link-swapped-late");
    const outside = freshRoot("swapped-late-outside");
    const target = attachmentPath(root, digest, "f.txt");
    const attachments = join(root, ".cotal", "attachments");
    renameSync(attachments, join(root, ".cotal", "attachments-real"));
    mkdirSync(join(outside, hexOf(digest)), { mode: 0o700 });
    symlinkSync(outside, attachments);
    assert.throws(() => target.beforeWrite(), /no longer resolves inside the workspace/, "a link swapped in after the folders were made refuses before the write");
    assert.deepEqual(readdirSync(join(outside, hexOf(digest))), [], "and nothing is written in the link's target");
    // The same check guards the ignore file: a fresh call over the link refuses before creating it.
    assert.throws(() => attachmentPath(root, digest, "f.txt"), /symlink|no longer resolves inside the workspace/, "the ignore file is not created through the link either");
    assert.equal(existsSync(join(outside, ".gitignore")), false, "no ignore file in the link's target");
  }
  // A link at the target file itself.
  const root = freshRoot("link-target");
  const dir = join(root, ".cotal", "attachments", hexOf(digest));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const victim = join(elsewhere, "victim.txt");
  writeFileSync(victim, "untouched");
  symlinkSync(victim, join(dir, "f.txt"));
  const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, serving, { digest, channel: "general" });
  assert.equal(r.isError, true, "a symbolic link at the target file refuses");
  assert.equal(readFileSync(victim, "utf8"), "untouched", "and the file it points at is not written");
}

// ---- Names map to one safe segment -------------------------------------------------------------------
{
  assert.equal(attachmentFileName(".."), "attachment", "'..' names no file");
  assert.equal(attachmentFileName("."), "attachment", "'.' names no file");
  assert.equal(attachmentFileName("../x"), "x", "'../x' keeps only its last segment");
  assert.equal(attachmentFileName("a/b"), "b", "'a/b' keeps only its last segment");
  assert.equal(attachmentFileName("a\\b"), "b", "a backslash separates segments too");
  assert.equal(attachmentFileName("bad\u0001name"), "bad_name", "a control character is replaced");
  assert.equal(attachmentFileName("x".repeat(500)).length, 200, "a long name is cut to 200");
  // Windows device names and trailing dots and spaces.
  assert.equal(attachmentFileName("CON"), "_CON", "a Windows device name is prefixed");
  assert.equal(attachmentFileName("nul.txt"), "_nul.txt", "a device name with an extension is prefixed, whatever its case");
  assert.equal(attachmentFileName("COM\u00b9.log"), "_COM\u00b9.log", "a superscript-digit device name is prefixed");
  assert.equal(attachmentFileName("console.txt"), "console.txt", "a name that only starts like a device name is kept");
  assert.equal(attachmentFileName("a. "), "a", "trailing dots and spaces are dropped");
  assert.equal(attachmentFileName("a..."), "a", "trailing dots are dropped");
  assert.equal(attachmentFileName(". . ."), "attachment", "a name of dots and spaces names no file");
  // A cut keeps whole code points and a short extension.
  const long = "a".repeat(195) + "\u{1F600}".repeat(10) + ".png";
  const cut = attachmentFileName(long);
  assert.equal(Array.from(cut).length, 200, "a long name is cut to 200 code points");
  assert.ok(cut.endsWith(".png"), "and keeps its extension");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), "and splits no surrogate pair");
  // And through the tool: a '../' name lands inside the digest's folder.
  const root = freshRoot("names");
  const bytes = new TextEncoder().encode("escape?");
  const digest = digestOf(bytes);
  const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes, name: "../../escape.txt", mediaType: "text/plain" }), { digest, channel: "general" });
  assert.equal((r.structured as { path: string }).path, join(root, ".cotal", "attachments", hexOf(digest), "escape.txt"), "a '../' name is saved inside the digest's folder");
  assert.equal(existsSync(join(root, "escape.txt")) || existsSync(join(root, ".cotal", "escape.txt")), false, "and nothing lands above it");
}

// ---- Images: returned only for an allowed type within the cap ---------------------------------------
{
  const root = freshRoot("images");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const small = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes: png, name: "a.png", mediaType: "image/png" }), { digest: digestOf(png), channel: "general" });
  assert.deepEqual(small.images, [{ data: Buffer.from(png).toString("base64"), mimeType: "image/png" }], "a small PNG also comes back as an image");
  const big = new Uint8Array(ARTIFACT_FETCH_IMAGE_MAX_BYTES + 1);
  const over = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes: big, name: "big.png", mediaType: "image/png" }), { digest: digestOf(big), channel: "general" });
  assert.equal(over.isError, undefined, over.text);
  assert.equal(over.images, undefined, "an image over the cap is not returned as an image");
  assert.ok(existsSync((over.structured as { path: string }).path), "but it is saved");
  const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
  const other = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agentServing({ bytes: svg, name: "a.svg", mediaType: "image/svg+xml" }), { digest: digestOf(svg), channel: "general" });
  assert.equal(other.images, undefined, "a type outside png, jpeg, gif and webp is never returned as an image");
}

// ---- By attempt: a file sent in a direct message or a turn ------------------------------------------
{
  const root = freshRoot("attempt");
  const bytes = new TextEncoder().encode("sent to you alone\n");
  const digest = digestOf(bytes);
  const attemptId = "A".repeat(22);
  const asked: Record<string, unknown>[] = [];
  const reply = (data: unknown) => ({ reply: { ok: true, data } });
  const agent = {
    invokeEndpoint: async (_endpoint: string, command: string, args?: Record<string, unknown>) => {
      asked.push({ command, ...args });
      if (command === "fetch-begin") return reply({ name: "for-you.txt", mediaType: "text/plain", size: bytes.byteLength, digest });
      if (command === "fetch-chunk") return reply({ data: Buffer.from(bytes).toString("base64"), complete: true });
      throw new Error(`unexpected command ${command}`);
    },
  } as unknown as MeshAgent;
  const r = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agent, { attemptId });
  const path = join(root, ".cotal", "attachments", hexOf(digest), "for-you.txt");
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(new Uint8Array(readFileSync(path)), bytes, "a file read by attempt is saved under the digest the daemon named, after the bytes are checked against it");
  assert.ok(asked.every((a) => a.attempt === attemptId && a.digest === undefined && a.channel === undefined), "every call names the attempt and no channel");
  const mixed = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agent, { attemptId, digest, channel: "general" });
  assert.equal(mixed.isError, true, "an attempt given with a digest or a channel refuses");
  const neither = await fetchWith({ COTAL_WORKSPACE_ROOT: root }, agent, { digest });
  assert.equal(neither.isError, true, "a digest without its channel refuses");
}

emitSentinel({ passed: counted.cells(), failed: 0 });
