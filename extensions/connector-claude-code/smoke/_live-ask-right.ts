import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { discardLaunchArtifacts, type LiveRight } from "@cotal-ai/core";
import { controlEndpoint, materialEnv } from "@cotal-ai/connector-core";

interface Fixture {
  dir: string;
  space: string;
  servers: string;
  channel: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
  sentinelCreds: string;
  bearer: string;
  review(): Promise<{ revision: number; pending: { id: string; requested: LiveRight[]; reason?: string }[] }>;
  edit(edit: Record<string, unknown>, revision: number): Promise<{ revision: number; grantId?: string }>;
  connections(): Promise<{ serverId: string; cid: number }[]>;
  check(name: string, value: boolean, details?: unknown): void;
  unreadablePost(value: boolean): void;
  beforeAttach(hook?: () => Promise<void>): void;
  fileChecks(): number;
  checkWrites(markers: { post: string; file: string; refusedPost: string; refusedFile: string; unconfirmed: string }): Promise<void>;
}

async function until<T>(probe: () => Promise<T | undefined>, label: string): Promise<T> {
  const end = Date.now() + 8_000;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(label);
}

export async function proveClaudeAskRight(fixture: Fixture): Promise<void> {
  const { dir, actor, owner, space, servers, lifecycleUid } = fixture;
  const artifacts: string[] = [];
  const sentinelCredsPath = join(dir, "ask-sentinel.creds"), file = join(dir, "brief.txt");
  writeFileSync(sentinelCredsPath, fixture.sentinelCreds, { mode: 0o600 });
  writeFileSync(file, "Synthetic file for the access request proof.\n");
  const control = controlEndpoint(space, actor, artifacts);
  const material = materialEnv({ servers, control, userAuth: { owner, actor, sentinelCredsPath,
    bearerCmd: [process.execPath, "-e", "console.log(process.env.FIXTURE_BEARER)"], mediatedManagerIngress: true, mediatedArtifacts: true } }, artifacts);
  const client = new Client({ name: "ask-right-proof", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, cwd: dir, stderr: "inherit",
      args: [fileURLToPath(new URL("../dist/mcp.cjs", import.meta.url))],
      env: { ...material, COTAL_NAME: actor, COTAL_SPACE: space, COTAL_LIFECYCLE_UID: lifecycleUid, COTAL_WORKSPACE_ROOT: dir,
        COTAL_CONTROL_SOCKET: control.path, FIXTURE_BEARER: fixture.bearer, HOME: dir, COTAL_HOME: join(dir, ".cotal") } }));
    await exercise(client, fixture, file);
  } finally {
    try { await client.close(); }
    finally { discardLaunchArtifacts(artifacts); }
  }
}

async function exercise(client: Client, fixture: Fixture, path: string): Promise<void> {
  const { channel, check } = fixture;
  const names = async () => (await client.listTools()).tools.map(tool => tool.name);
  const tool = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const hasTool = async (name: string, present = true) => until(async () => (await names()).includes(name) === present ? true : undefined,
    `${name} did not ${present ? "appear" : "disappear"}`);
  const connection = await until(async () => { const seen = await fixture.connections(); return seen.length === 1 ? seen[0] : undefined; }, "Claude did not join the broker");
  const sameConnection = async () => assert.deepEqual(await fixture.connections(), [connection]);
  const approve = async (right: LiveRight) => {
    const reason = "Synthetic access request from the Claude connector";
    const asked = await tool("cotal_ask_right", { right, reason });
    assert.notEqual(asked.isError, true, JSON.stringify(asked));
    const { id, state } = (asked.structuredContent ?? {}) as { id?: string; state?: string };
    assert.ok(id && state === "pending", JSON.stringify(asked));
    const view = await fixture.review();
    const pending = view.pending.find(row => row.id === id);
    assert.deepEqual(pending?.requested, [right]);
    assert.equal(pending?.reason, reason);
    const result = await fixture.edit({ kind: "decide", askId: id, decision: "approve", rights: [right], expiresAt: Date.now() + 60_000 }, view.revision);
    assert.ok(result.grantId);
    await until(async () => {
      const status = await tool("cotal_ask_right", { askId: id });
      return (status.structuredContent as { state?: string } | undefined)?.state === "approved" ? true : undefined;
    }, "Claude did not see the owner's approval in its current rights view");
    await sameConnection();
    return result.grantId;
  };
  const remove = async (grantId: string) => fixture.edit({ kind: "remove", grantId }, (await fixture.review()).revision);
  const postRight = { kind: "channel", action: "post", channel } as const;
  const marker = () => randomBytes(8).toString("hex");
  const markers = { post: marker(), file: marker(), refusedPost: marker(), refusedFile: marker(), unconfirmed: marker() };
  const post = (text: string) => tool("cotal_send", { channel, text });
  const file = (text: string) => tool("cotal_artifact_send", { channel, path, text });
  await hasTool("cotal_ask_right");
  const deniedPost = await post(markers.refusedPost);
  assert.equal(deniedPost.isError, true, JSON.stringify(deniedPost));
  assert.match(JSON.stringify(deniedPost), /does not permit/i);
  const postGrant = await approve(postRight);
  const posted = await post(markers.post);
  assert.notEqual(posted.isError, true, JSON.stringify(posted));
  await remove(postGrant);
  const revokedPost = await post(markers.refusedPost);
  assert.equal(revokedPost.isError, true, JSON.stringify(revokedPost));
  assert.match(JSON.stringify(revokedPost), /does not permit/i);
  await sameConnection();
  check("Claude asks to post, posts after the signed owner approves, then is refused on the same connection", true);

  const fileGrant = await approve({ kind: "capability", capability: "artifacts" });
  await hasTool("cotal_artifact_send");
  const beforeRefusals = fixture.fileChecks();
  const fileOnly = await file(markers.refusedFile);
  assert.equal(fileOnly.isError, true, JSON.stringify(fileOnly));
  assert.match(JSON.stringify(fileOnly), /no post attempted.*outside your post ACL.*cotal_ask_right/);
  assert.equal(fixture.fileChecks(), beforeRefusals);
  check("file right alone refuses before upload and names how to ask for post access", true);

  const channelGrant = await approve(postRight);
  fixture.unreadablePost(true);
  try {
    const unknown = await file(markers.refusedFile);
    assert.equal(unknown.isError, true, JSON.stringify(unknown));
    assert.match(JSON.stringify(unknown), /no post attempted.*outside your post ACL.*cotal_ask_right/);
    assert.equal(fixture.fileChecks(), beforeRefusals);
    check("an unreadable live post decision refuses the file before upload", true);
  } finally { fixture.unreadablePost(false); }
  const sent = await file(markers.file);
  assert.notEqual(sent.isError, true, JSON.stringify(sent));
  assert.match(JSON.stringify(sent), /Attached sha256:/);
  await remove(fileGrant);
  await hasTool("cotal_artifact_send", false);
  const beforeMissingFile = fixture.fileChecks();
  await expectMissingFileTool(file(markers.refusedFile));
  assert.equal(fixture.fileChecks(), beforeMissingFile);
  await sameConnection();
  check("Claude asks to send a file, attaches it after approval, then loses access without reconnecting", true);
  check("channel right alone does not offer or run the file send tool", true);

  await approve({ kind: "capability", capability: "artifacts" });
  await hasTool("cotal_artifact_send");
  const unconfirmed = join(fixture.dir, "unconfirmed.txt");
  writeFileSync(unconfirmed, "A different file whose post survives but whose attachment is refused.\n");
  fixture.beforeAttach(async () => { fixture.beforeAttach(); await remove(channelGrant); });
  const cut = await tool("cotal_artifact_send", { channel, path: unconfirmed, text: markers.unconfirmed });
  assert.equal(cut.isError, true, JSON.stringify(cut));
  assert.match(JSON.stringify(cut), /Attachment confirmation failed:.*current file or channel right does not permit/);
  await fixture.checkWrites(markers);
  await sameConnection();
  check("removing post access between the tool check and attachment leaves the post but does not open its file", true);
}

async function expectMissingFileTool(request: ReturnType<Client["callTool"]>): Promise<void> {
  const answer = await request.catch((error: unknown) => ({ isError: true, content: String(error) }));
  assert.equal(answer.isError, true, JSON.stringify(answer));
  assert.match(JSON.stringify(answer), /not found|unknown tool|not include artifacts/i);
}
