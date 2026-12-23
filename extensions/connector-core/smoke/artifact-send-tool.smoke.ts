/** Run with pnpm smoke:artifact-send-tool. Uses a throwaway broker and the delivery daemon. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_SHARE_COMMAND,
  CotalEndpoint, createSpaceAuth, isReachable, listArtifacts, mintConnectionEvictorCreds, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgent, serverConfig, setupSpaceStreams,
  type SecretStore,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey,
  membershipObserverCredsKey, membershipRwCredsKey,
} from "../../../packages/workspace/dist/index.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../../implementations/delivery/dist/index.js";
import {
  GATEWAY_FILE_TOOLS, GATEWAY_TOOLS, MeshAgent, NATIVE_GATEWAY_TOOLS, cotalToolSpecs, registerCotalGatewayTools,
  type AgentConfig, type AttachmentFolders, type GatewayConnection, type GatewayHost,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

const { check, finish } = createSuite();
const space = "artifact-send";
const channel = "work.files.reports";
const deniedChannel = "work.readonly";
const chatChannel = "work.files.chat";
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const configPath = join(dir, "server.conf");
writeFileSync(configPath, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const agents: MeshAgent[] = [];
let daemon: DeliveryServiceHandle | undefined;
let provisioner: CotalEndpoint | undefined;

async function serveArtifacts(): Promise<DeliveryServiceHandle> {
  const identity = { kind: "injected" as const, coordinate: `memory:${space}` };
  const rows = new Map<string, string>();
  const store: SecretStore = {
    identity,
    async get(key) { return rows.get(key); },
    async put(key, value) { rows.set(key, value); },
    async create(key, value) { if (rows.has(key)) return false; rows.set(key, value); return true; },
    async delete(key) { rows.delete(key); },
  };
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  const handle = await startDeliveryService({
    context: { accountPublicKey: auth.account.pub, lifecycleUid: "artifact-send" },
    space, servers, store, storeIdentity: identity, stateDir: join(dir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
  });
  try {
    await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function startAgent(prov: CotalEndpoint, name: string, allowPublish: string[], root: string): Promise<MeshAgent> {
  const identity = newIdentity();
  const grant = {
    lifecycleUid: mintLifecycleUid(), subscribe: [], allowSubscribe: [channel, deniedChannel, chatChannel],
    allowPublish, capabilities: [ARTIFACTS_CAPABILITY],
  };
  const creds = await provisionAgent(prov, auth, identity, grant);
  const config: AgentConfig = { ...grant, space, servers, name, creds, id: identity.id, tls: false, kind: "agent" };
  const agent = new MeshAgent(config, { COTAL_WORKSPACE_ROOT: root });
  agents.push(agent);
  agent.on("error", () => {});
  void agent.start().catch(() => {});
  await agent.waitUntilConnected();
  return agent;
}

function toolFor(agent: MeshAgent, env: NodeJS.ProcessEnv, name: string) {
  const tool = cotalToolSpecs(agent.config, "smoke", env).find((spec) => spec.name === name);
  assert.ok(tool, `${name} is offered to a holder of the artifacts capability`);
  return (args: Record<string, unknown>) => tool.run(agent, agent.config, tool.schema.parse(args));
}

async function exercise(sender: MeshAgent, reader: MeshAgent, workspace: string, readerRoot: string): Promise<void> {
  const bytes = Buffer.from([0, 10, 70, 255]);
  writeFileSync(join(workspace, "report.bin"), bytes);
  const env = { COTAL_WORKSPACE_ROOT: workspace };
  const send = toolFor(sender, env, "cotal_artifact_send");
  const fetch = toolFor(reader, { COTAL_WORKSPACE_ROOT: readerRoot }, "cotal_artifact_fetch");
  const args = { channel, path: "report.bin" };
  const result = await send({ ...args, name: "data.bin", mediaType: "application/x-test", text: "Here is the report." });
  assert.ok(!result.isError, result.text);
  const receipt = result.structured as { digest: string; channel: string; seq: number };
  const fetched = await fetch({ channel, digest: receipt.digest });
  check("another reader fetches identical bytes through the tool", !fetched.isError &&
    readFileSync((fetched.structured as { path: string }).path).equals(bytes), fetched.text);

  const chat = await reader.ep.recallChannel(channel, 0);
  const attachments = await listArtifacts(reader.ep, { channel });
  const post = chat.messages[0];
  check("one channel post has one artifact part and its acknowledged sequence was confirmed",
    !chat.unanswered && chat.messages.length === 1 && chat.seqs[0] === receipt.seq && receipt.channel === channel &&
    post?.from.id === sender.ep.card.id && JSON.stringify(post.parts) === JSON.stringify([
      { kind: "text", text: "Here is the report." },
      { kind: "artifact", name: "data.bin", mediaType: "application/x-test", digest: receipt.digest, size: bytes.length },
    ]) && attachments.rows.length === 1 && attachments.rows[0]?.digest === receipt.digest, { chat, attachments });

  await checkRefusals(sender, reader, workspace, args, receipt.seq);
}

async function checkRefusals(sender: MeshAgent, reader: MeshAgent, workspace: string, args: { channel: string; path: string }, since: number): Promise<void> {
  let puts = 0, posts = 0, confirms = 0;
  let refuseConfirm = false;
  const invoke = sender.invokeEndpoint.bind(sender);
  sender.invokeEndpoint = (endpoint, command, input, opts) => {
    if (endpoint === ARTIFACTS_ENDPOINT && command === ARTIFACTS_PUT_BEGIN_COMMAND) puts++;
    if (endpoint === ARTIFACTS_ENDPOINT && command === ARTIFACTS_CONFIRM_ATTACH_COMMAND) {
      confirms++;
      if (refuseConfirm) return Promise.reject(new Error("confirmation interrupted"));
    }
    return invoke(endpoint, command, input, opts);
  };
  const publish = sender.ep.multicastWithAck.bind(sender.ep);
  sender.ep.multicastWithAck = (text, opts) => { posts++; return publish(text, opts); };
  const send = toolFor(sender, { COTAL_WORKSPACE_ROOT: workspace }, "cotal_artifact_send");
  const outside = join(dir, "outside.bin");
  writeFileSync(outside, Buffer.from([42]));
  const escaped = await send({ ...args, path: outside });
  check("an absolute path outside the workspace is refused before put", escaped.isError === true && puts === 0, escaped.text);
  if (process.platform !== "win32") {
    symlinkSync(outside, join(workspace, "link.bin"));
    const linked = await send({ ...args, path: "link.bin" });
    check("a symlink escape is refused before put", linked.isError === true && puts === 0, linked.text);
  }
  const noRoot = await toolFor(sender, {}, "cotal_artifact_send")(args);
  check("a missing workspace root is refused before put", noRoot.isError === true && /workspace root/.test(noRoot.text) && puts === 0, noRoot.text);
  check("the tool is absent without the artifacts capability",
    !cotalToolSpecs({ ...sender.config, capabilities: [] }, "smoke", {}).some((spec) => spec.name === "cotal_artifact_send"));

  const denied = await send({ ...args, channel: deniedChannel });
  const deniedChat = await reader.ep.recallChannel(deniedChannel, 0);
  check("a channel outside the post ACL is refused before put or post",
    denied.isError === true && !deniedChat.unanswered && deniedChat.messages.length === 0 && puts === 0 && posts === 0, denied.text);

  const failed = await send({ ...args, text: "x".repeat(sender.ep.maxPayload) });
  const failedChat = await reader.ep.recallChannel(channel, since);
  check("a failed post after put is attempted once and never confirmed", failed.isError === true && /post/.test(failed.text) &&
    puts === 1 && posts === 1 && confirms === 0 && !failedChat.unanswered && failedChat.messages.length === 0, failed.text);

  refuseConfirm = true;
  const unconfirmed = await send(args);
  const posted = await reader.ep.recallChannel(channel, since);
  check("a failed confirmation reports the stored sequence without reposting", unconfirmed.isError === true &&
    /confirmation interrupted/.test(unconfirmed.text) && (unconfirmed.structured as { seq?: number })?.seq === posted.seqs[0] &&
    !posted.unanswered && posted.messages.length === 1 && posts === 2 && confirms === 1, { unconfirmed, posted });
  assert.deepEqual(posted.messages[0]?.parts, [{ kind: "artifact", name: "report.bin", mediaType: "application/octet-stream",
    digest: unconfirmed.structured?.digest, size: 4 }], "an omitted text produces only the artifact part and uses the defaults");
}

/** A file for one peer: shared with it, then named in a direct message. */
async function toOnePeer(sender: MeshAgent, reader: MeshAgent, stranger: MeshAgent, workspace: string, readerRoot: string): Promise<void> {
  const env = { COTAL_WORKSPACE_ROOT: workspace }, readerEnv = { COTAL_WORKSPACE_ROOT: readerRoot };
  const send = toolFor(sender, env, "cotal_artifact_send"), unshare = toolFor(sender, env, "cotal_artifact_unshare");
  const fetch = toolFor(reader, readerEnv, "cotal_artifact_fetch"), inbox = toolFor(reader, readerEnv, "cotal_inbox");
  const bytes = Buffer.from([4, 0, 200, 9, 9]);
  writeFileSync(join(workspace, "private.bin"), bytes);
  let puts = 0, lostShares = 0;
  const invoke = sender.invokeEndpoint.bind(sender);
  sender.invokeEndpoint = async (endpoint, command, input, opts) => {
    if (command === ARTIFACTS_PUT_BEGIN_COMMAND) puts++;
    const answer = await invoke(endpoint, command, input, opts);
    if (command === ARTIFACTS_SHARE_COMMAND && lostShares > 0) { lostShares--; throw new Error("the answer was lost"); }
    return answer;
  };
  for (let i = 0; i < 50 && sender.resolvePeer("reader") === undefined; i++) await new Promise((r) => setTimeout(r, 100));

  const both = await send({ path: "private.bin", channel, to: "reader" }), neither = await send({ path: "private.bin" });
  const loose = await send({ path: "private.bin", channel, ref: "0".repeat(32) }), noPeer = await send({ path: "private.bin", to: "nobody-here" });
  check("a file goes to a channel or to one peer; for an unknown peer nothing is uploaded",
    [both, neither, loose, noPeer].every((r) => r.isError === true) && /exactly one of channel and to/.test(both.text) && both.text === neither.text && /a ref goes with to/.test(loose.text) && puts === 0, { both, neither, loose, noPeer, puts });

  const sent = await send({ path: "private.bin", to: "reader", text: "For you." });
  assert.ok(!sent.isError, sent.text);
  const { digest, ref } = sent.structured as { digest: string; ref: string };
  let mail = "";
  for (let i = 0; i < 50 && !mail.includes(ref); i++) { mail += (await inbox({})).text; await new Promise((r) => setTimeout(r, 100)); }
  const got = await fetch({ digest, ref });
  check("the peer reads the text, the digest and the ref in the direct message, and fetches the same bytes with them",
    mail.includes("For you.") && mail.includes(`${digest} ref ${ref}`) && !got.isError && readFileSync((got.structured as { path: string }).path).equals(bytes), { mail, got });
  const elsewhere = await toolFor(stranger, readerEnv, "cotal_artifact_fetch")({ digest, ref }), unclear = await fetch({ digest, ref, channel });
  check("another agent that holds the digest and the ref cannot fetch it, and a fetch names a channel or a ref",
    elsewhere.isError === true && /nothing is shared with you under that ref/.test(elsewhere.text) && unclear.isError === true && /exactly one of channel and ref/.test(unclear.text), { elsewhere, unclear });

  const unicast = sender.ep.unicastAttributed.bind(sender.ep);
  sender.ep.unicastAttributed = () => Promise.reject(new Error("the message was not acknowledged"));
  const unsent = await send({ path: "private.bin", to: "reader" });
  sender.ep.unicastAttributed = unicast;
  const left = unsent.structured as { digest: string; ref: string };
  const putsLeft = puts, resent = await send({ path: "private.bin", to: "reader", ref: left.ref, text: "Once more." });
  let second = "";
  for (let i = 0; i < 50 && !second.includes("Once more."); i++) { second += (await inbox({})).text; await new Promise((r) => setTimeout(r, 100)); }
  check("sent again with that ref, the message goes out for the same share and nothing is uploaded",
    !resent.isError && (resent.structured as { ref: string }).ref === left.ref && puts === putsLeft && second.includes(`${left.digest} ref ${left.ref}`), { resent, second });
  const stands = await fetch({ digest: left.digest, ref: left.ref }), ended = await unshare({ digest: left.digest, ref: left.ref }), after = await fetch({ digest: left.digest, ref: left.ref }), first = await fetch({ digest, ref });
  check("when the message has no receipt the reply says the share stands and gives its ref; taking it back ends that share and no other",
    unsent.isError === true && /The share stands/.test(unsent.text) && unsent.text.includes(left.ref) && !stands.isError && !ended.isError && after.isError === true && /nothing is shared with you/.test(after.text) && !first.isError, { unsent, stands, ended, after });

  // Both answers to the share are lost, then the same file is sent again with the ref the error gave.
  lostShares = 2;
  const unknown = await send({ path: "private.bin", to: "reader" }), putsThen = puts, open = unknown.structured as { digest: string; ref: string };
  const settled = await send({ path: "private.bin", to: "reader", ref: open.ref });
  check("when the share's answer is lost the reply says that it may stand and gives its ref; sent again with that ref, the file goes out under the same share without another upload",
    unknown.isError === true && /no message was sent, and it is not known whether/.test(unknown.text) && unknown.text.includes(open.ref) && open.digest === digest && !settled.isError && puts === putsThen
      && (settled.structured as { ref: string }).ref === open.ref && !(await fetch({ digest, ref: open.ref })).isError, { unknown, settled, puts, putsThen });
  const spent = await send({ path: "private.bin", to: "reader", ref: left.ref });
  check("with the ref of a share that has ended nothing is sent, and the reply says to use a new one",
    spent.isError === true && /no message was sent, and this did not finish the share with ref/.test(spent.text) && /has ended; use a new ref/.test(spent.text) && puts === putsThen, spent);
  writeFileSync(join(workspace, "later.bin"), Buffer.from([1, 2, 3, 200]));
  const early = await send({ path: "later.bin", to: "reader", ref: "5".repeat(32) }), sentEarly = early.structured as { digest: string; ref: string };
  check("with a ref whose share was never made, because the file is not held yet, the file is uploaded and shared under it",
    !early.isError && sentEarly.ref === "5".repeat(32) && puts === putsThen + 1 && !(await fetch({ digest: sentEarly.digest, ref: sentEarly.ref })).isError, early);

  // Presence shows another run of the peer once the file is shared.
  const read = sender.readRoster.bind(sender);
  let reads = 0;
  sender.readRoster = async () => {
    const r = await read();
    return ++reads === 1 ? r : { ...r, roster: r.roster.map((p) => p.card.name === "reader" ? { ...p, lifecycleUid: mintLifecycleUid() } : p) };
  };
  const moved = await send({ path: "private.bin", to: "reader", text: "Not for a later run." });
  sender.readRoster = read;
  const later = (await inbox({})).text;
  check("a peer that was started again before the message goes out gets no message, and the reply gives the share that stands",
    moved.isError === true && /The share stands/.test(moved.text) && /was started again in the meantime, so the message was not sent/.test(moved.text) && !later.includes("Not for a later run."), { moved, later });

  // The peer wrote, went away and shows no presence: its running lifecycle is the server's to name.
  const resolve = sender.resolvePeer.bind(sender);
  sender.resolvePeer = (target) => { const p = resolve(target); return p && { ...p, lifecycleUid: undefined }; };
  const away = await send({ path: "private.bin", to: "reader" });
  sender.resolvePeer = resolve;
  const { ref: awayRef } = away.structured as { ref: string };
  check("a peer that shows no lifecycle still gets the file, as it runs when the file is shared", !away.isError && !(await fetch({ digest, ref: awayRef })).isError, away);
  sender.invokeEndpoint = invoke;
}

/** An app conversation's own route: a real MCP client calls the gateway, which runs the tool on the
 *  connection it names. The host stands in for the app's, whose folders its own suite checks. */
async function personalChat(chat: MeshAgent, reader: MeshAgent): Promise<void> {
  // The person started the chat in their home folder, so its folder contains the Cotal home.
  const project = join(dir, "person"), home = join(project, ".cotal"), readerHome = join(dir, "reader-home");
  for (const path of [join(home, "auth"), readerHome]) mkdirSync(path, { recursive: true });
  const secret = join(home, "auth", "session.json");
  writeFileSync(secret, "sign-in");
  const bytes = Buffer.from([7, 0, 255, 10]);
  writeFileSync(join(project, "notes.bin"), bytes);
  const connections = new Map<string, GatewayConnection>();
  const connection = (id: string, agent: MeshAgent, files?: AttachmentFolders) => connections.set(id, {
    id, agent, config: agent.config, tools: new Set([...GATEWAY_TOOLS, ...GATEWAY_FILE_TOOLS]), ...(files ? { files } : {}) });
  connection("chat", chat, { save: home, send: project });
  connection("reader", reader, { save: readerHome, send: readerHome });
  connection("hosted", chat);
  const host: GatewayHost = {
    account: () => "person",
    open: () => Promise.reject(new Error("no connect in this cell")),
    find: async (_account, id) => connections.get(id),
    close: async () => false,
  };
  const server = new McpServer({ name: "smoke", version: "0.0.0" }), client = new Client({ name: "smoke", version: "0.0.0" });
  registerCotalGatewayTools(server, host, "smoke", { tools: NATIVE_GATEWAY_TOOLS });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const call = async (name: string, id: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: { connection_id: id, channel: chatChannel, ...args } }) as { content: { text?: string }[]; isError?: boolean };
    return { text: r.content.map((part) => part.text ?? "").join("\n"), isError: r.isError === true };
  };
  const posts = async () => {
    const read = await reader.ep.recallChannel(chatChannel, 0);
    assert.ok(!read.unanswered, "the channel answered");
    return read.messages.length;
  };
  try {
    const hosted = await call("cotal_artifact_send", "hosted", { path: "notes.bin" });
    check("a connection whose host names no folders is not offered the file tools",
      hosted.isError && hosted.text.includes("cotal_artifact_send is not available on this connection.") && await posts() === 0, hosted);

    const sent = await call("cotal_artifact_send", "chat", { path: "notes.bin", text: "Notes attached." });
    const attached = (await listArtifacts(reader.ep, { channel: chatChannel })).rows;
    check("a chat sends a file from the folder it works in", !sent.isError && attached.length === 1 && await posts() === 1, { sent, attached });
    const digest = attached[0]!.digest;
    const saved = (root: string) => join(root, ".cotal", "attachments", digest.slice("sha256:".length), "notes.bin");
    const fetched = await call("cotal_artifact_fetch", "reader", { digest });
    check("another chat fetches the same bytes into its Cotal home", !fetched.isError && readFileSync(saved(readerHome)).equals(bytes), fetched);

    const signIn = await call("cotal_artifact_send", "chat", { path: ".cotal/auth/session.json" });
    check("a chat whose folder contains the Cotal home cannot send the sign-in from it",
      signIn.isError && signIn.text.includes("holds the sign-in for this computer") && await posts() === 1, signIn);

    const own = await call("cotal_artifact_fetch", "chat", { digest });
    const forwarded = await call("cotal_artifact_send", "chat", { path: saved(home), name: "again.bin" });
    check("a chat forwards an attachment it fetched", !own.isError && !forwarded.isError && await posts() === 2, { own, forwarded });
    if (process.platform !== "win32") {
      symlinkSync(secret, join(home, ".cotal", "attachments", "link.json"));
      const linked = await call("cotal_artifact_send", "chat", { path: join(home, ".cotal", "attachments", "link.json") });
      check("a link in the attachments folder does not lead to the sign-in",
        linked.isError && linked.text.includes("holds the sign-in for this computer") && await posts() === 2, linked);
    }
  } finally {
    await client.close();
    await server.close();
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: identity.id, name: "provisioner", kind: "endpoint" } });
  provisioner.on("error", () => {});
  await provisioner.start();
  daemon = await serveArtifacts();
  const workspace = join(dir, "writer"), readerRoot = join(dir, "reader");
  mkdirSync(workspace);
  mkdirSync(readerRoot);
  const writer = await startAgent(provisioner, "writer", ["work.files.>"], workspace);
  const reader = await startAgent(provisioner, "reader", [], readerRoot);
  await personalChat(writer, reader);
  await toOnePeer(writer, reader, await startAgent(provisioner, "stranger", [], readerRoot), workspace, readerRoot);
  await exercise(writer, reader, workspace, readerRoot);
} catch (error) {
  check("the artifact send flow ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await Promise.all(agents.map((agent) => agent.stop().catch(() => {})));
  await provisioner?.stop().catch(() => {});
  await daemon?.close().catch(() => {});
  await release();
}
finish();
