/** Run with pnpm smoke:artifact-send-tool. Uses a throwaway broker and the delivery daemon. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_SHARE_COMMAND,
  CotalEndpoint, EP_UNANSWERED, EpEnvelopeError, createRequestAccount, createSpaceAuth, importRequestAccount, isReachable, listArtifacts, mintConnectionEvictorCreds, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgent, serverConfig, setupSpaceStreams,
  type Presence, type SecretStore,
  OfflineAddressChanged,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey,
  membershipObserverCredsKey, membershipRwCredsKey, saveRequestAccount,
} from "../../../packages/workspace/dist/index.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../../implementations/delivery/dist/index.js";
import {
  GATEWAY_FILE_TOOLS, GATEWAY_TOOLS, MeshAgent, NATIVE_GATEWAY_TOOLS, cotalToolSpecs, endFileShare, registerCotalGatewayTools, sendFile,
  type AgentConfig, type AttachmentFolders, type FileTarget, type GatewayConnection, type GatewayHost, type GatewayHostTool, type GatewayOptions,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

const { check, finish } = createSuite();
const space = "artifact-send";
const channel = "work.files.reports";
const deniedChannel = "work.readonly";
const chatChannel = "work.files.chat";
const seatChannel = "work.files.seat";
const hostedChannel = "work.files.hosted";
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
const requests = await createRequestAccount(auth, space, [ARTIFACTS_ENDPOINT]);
auth.account.jwt = await importRequestAccount(auth, auth.account.jwt, requests);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const configPath = join(dir, "server.conf");
writeFileSync(configPath, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts: [requests.account] }));
const broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const agents: MeshAgent[] = [];
let daemon: DeliveryServiceHandle | undefined;
let provisioner: CotalEndpoint | undefined;

async function serveDelivery(endpoints: string[]): Promise<DeliveryServiceHandle> {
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
  await saveRequestAccount(store, requests);
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  const handle = await startDeliveryService({
    context: { accountPublicKey: auth.account.pub, lifecycleUid: "artifact-send" },
    space, servers, store, storeIdentity: identity, stateDir: join(dir, "state"), endpoints,
  });
  try {
    for (const endpoint of endpoints) await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[endpoint]!());
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function startAgent(prov: CotalEndpoint, name: string, allowPublish: string[], root: string): Promise<MeshAgent> {
  const identity = newIdentity();
  const grant = {
    lifecycleUid: mintLifecycleUid(), subscribe: [], allowSubscribe: [channel, deniedChannel, chatChannel, seatChannel, hostedChannel],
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

/** The delivery daemon runs and serves no files, as in a space where files are off. */
async function filesOff(agent: MeshAgent, workspace: string): Promise<void> {
  writeFileSync(join(workspace, "off.txt"), "off");
  const env = { COTAL_WORKSPACE_ROOT: workspace };
  const says = "no file service answered in this space, so this request did not run. Files may be off here, or the service may be restarting.";
  const [sent, fetched] = await Promise.all([
    toolFor(agent, env, "cotal_artifact_send")({ channel, path: "off.txt" }),
    toolFor(agent, env, "cotal_artifact_fetch")({ channel, digest: `sha256:${"0".repeat(64)}` }),
  ]);
  check("where files are off, a send says that no file service answered and that nothing was posted",
    sent.isError === true && sent.text.startsWith(`cotal_artifact_send: no post attempted: ${says}`), sent.text);
  check("where files are off, a fetch says that no file service answered",
    fetched.isError === true && fetched.text.startsWith(`cotal_artifact_fetch: ${says}`), fetched.text);
  const list = await listArtifacts(agent.ep, { channel }).then(() => undefined, (e: unknown) => e);
  check("the error keeps its code and its unanswered-describe detail, and its outcome is not-executed",
    list instanceof EpEnvelopeError && list.code === "deadline-exceeded" && list.outcome === "not-executed" && list.message.startsWith(says) &&
    !!list.details?.some((d) => d.kind === EP_UNANSWERED && d.command === "describe"), list);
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

  const last = await typesByName(send, reader, workspace, receipt.seq);
  await checkRefusals(sender, reader, workspace, args, last);
}

/** The type a file gets whose sender names none. Answers with the sequence of the last post. */
async function typesByName(send: ReturnType<typeof toolFor>, reader: MeshAgent, workspace: string, since: number): Promise<number> {
  writeFileSync(join(workspace, "Shot.PNG"), Buffer.from("89504e470d0a1a0a", "hex"));
  const sent = [{ path: "Shot.PNG" }, { path: "Shot.PNG", name: "notes.md" }, { path: "Shot.PNG", name: "shot" }, { path: "Shot.PNG", mediaType: "application/x-own" }];
  let last = since;
  for (const one of sent) {
    const result = await send({ channel, ...one });
    assert.ok(!result.isError, result.text);
    last = (result.structured as { seq: number }).seq;
  }
  const posted = await reader.ep.recallChannel(channel, since);
  const types = posted.messages.map(({ parts }) => parts.map((part) => part.kind === "artifact" ? part.mediaType : part.kind).join());
  check("without a type the ending of the attachment name decides, any other ending gets the general type, and a named type wins", !posted.unanswered &&
    JSON.stringify(types) === JSON.stringify(["image/png", "text/markdown", "application/octet-stream", "application/x-own"]), types);
  return last;
}

async function checkRefusals(sender: MeshAgent, reader: MeshAgent, workspace: string, args: { channel: string; path: string }, since: number): Promise<void> {
  let puts = 0, posts = 0, confirms = 0;
  let refuseConfirm = false, stopBeforeConfirm = false;
  const invoke = sender.invokeEndpoint.bind(sender);
  sender.invokeEndpoint = (endpoint, command, input, opts) => {
    if (endpoint === ARTIFACTS_ENDPOINT && command === ARTIFACTS_PUT_BEGIN_COMMAND) puts++;
    if (endpoint === ARTIFACTS_ENDPOINT && command === ARTIFACTS_CONFIRM_ATTACH_COMMAND) {
      confirms++;
      if (refuseConfirm) return Promise.reject(new Error("confirmation interrupted"));
      if (stopBeforeConfirm) return daemon!.close().then(() => invoke(endpoint, command, input, opts));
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

  refuseConfirm = false;
  stopBeforeConfirm = true;
  const silent = await send(args);
  daemon = await serveDelivery([ARTIFACTS_ENDPOINT]); // It also answers history.
  const once = await reader.ep.recallChannel(channel, posted.seqs[0]!);
  check("when the file service stops after the post, the answer names the post and says not to send again", silent.isError === true &&
    silent.text.startsWith(`Posted ${silent.structured?.digest} to #${channel} at seq ${once.seqs[0]}. Do not send it again, that would create another post. Attachment confirmation failed: no file service answered`) &&
    !/try (once more|again)/i.test(silent.text) && !once.unanswered && once.messages.length === 1 && posts === 3 && confirms === 2, { silent, once });
}

/** What an agent may send: files of the workspace root and of the folder its Manager started it in, wherever the
 *  one lies to the other, and nothing from a `.cotal` folder but the attachments it fetched. */
async function sendFolders(sender: MeshAgent, reader: MeshAgent, workspace: string, readerRoot: string): Promise<void> {
  const folder = join(dir, "checkout"), outside = join(dir, "other.bin"), signIn = join(".cotal", "auth", "session.json");
  const put = (root: string, path: string, bytes: number[]) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), Buffer.from(bytes)); };
  const chart = join("out", "chart.bin"), inner = join(workspace, "team", "seat");
  put(folder, chart, [1, 0, 255, 13]);
  put(workspace, "root-only.bin", [5]);
  put(inner, "inner.bin", [6]);
  for (const root of [folder, workspace, inner, dir]) put(root, signIn, [9, 9]);
  writeFileSync(outside, Buffer.from([42]));
  const fetch = toolFor(reader, { COTAL_WORKSPACE_ROOT: readerRoot }, "cotal_artifact_fetch");
  const sendFrom = (root: string, seat?: string) => toolFor(sender, { COTAL_WORKSPACE_ROOT: root, ...(seat ? { COTAL_SEAT_CWD: seat } : {}) }, "cotal_artifact_send");
  const attached = async () => (await listArtifacts(reader.ep, { channel: seatChannel })).rows.length;
  let count = 0;
  const sends = async (what: string, send: ReturnType<typeof sendFrom>, path: string, bytes: number[], added = 1) => {
    const sent = await send({ channel: seatChannel, path });
    const got = sent.isError ? sent : await fetch({ channel: seatChannel, digest: (sent.structured as { digest: string }).digest });
    count += added;
    check(what, !got.isError && readFileSync((got.structured as { path: string }).path).equals(Buffer.from(bytes)) && await attached() === count, got.text);
    return sent;
  };
  const refuses = async (what: string, send: ReturnType<typeof sendFrom>, path: string, why: RegExp) => {
    const result = await send({ channel: seatChannel, path });
    check(what, result.isError === true && why.test(result.text) && await attached() === count, result.text);
  };
  const elsewhere = /inside your workspace or the folder you were started in/, cotal = /in a \.cotal folder/;

  const apart = sendFrom(workspace, folder);
  await sends("an agent sends a file from the folder it was started in, by its path there", apart, chart, [1, 0, 255, 13]);
  await sends("and by its absolute path", apart, join(folder, chart), [1, 0, 255, 13], 0);
  const own = await sends("it still sends a file of the workspace by its absolute path", apart, join(workspace, "root-only.bin"), [5]);
  await refuses("a relative path means that folder, not the workspace root", apart, "root-only.bin", /no such file/);
  await refuses("a file outside both is refused", apart, outside, elsewhere);
  await refuses("nothing is sent from a .cotal folder in the start folder", apart, signIn, cotal);
  await refuses("nor from the one in the workspace", apart, join(workspace, signIn), cotal);
  await refuses("nor from it when no start folder is named", sendFrom(workspace), signIn, cotal);
  await refuses("nor when the start folder is the workspace", sendFrom(workspace, workspace), signIn, cotal);
  await sends("a start folder inside the workspace sends its files", sendFrom(workspace, inner), "inner.bin", [6]);
  await refuses("but nothing from its .cotal folder", sendFrom(workspace, inner), signIn, cotal);
  await refuses("nor from the workspace's", sendFrom(workspace, inner), join(workspace, signIn), cotal);
  await sends("a start folder around the workspace sends its files", sendFrom(workspace, dir), "other.bin", [42]);
  await refuses("but nothing from its .cotal folder", sendFrom(workspace, dir), signIn, cotal);
  await refuses("nor from the workspace's", sendFrom(workspace, dir), join(workspace, signIn), cotal);
  await refuses("nothing is sent when the start folder is itself a .cotal folder", sendFrom(workspace, join(folder, ".cotal")), join("auth", "session.json"), cotal);
  await refuses("nor when the workspace is", sendFrom(join(folder, ".cotal")), join("auth", "session.json"), cotal);

  const saved = await toolFor(sender, { COTAL_WORKSPACE_ROOT: workspace }, "cotal_artifact_fetch")({ channel: seatChannel, digest: (own.structured as { digest: string }).digest });
  await sends("an attachment it fetched is sent again", apart, (saved.structured as { path: string }).path, [5], 0);
  if (process.platform !== "win32") {
    symlinkSync(outside, join(folder, "outside.bin"));
    symlinkSync(join(folder, signIn), join(folder, "notes.json"));
    symlinkSync(join(workspace, signIn), join(workspace, "notes.json"));
    symlinkSync(join(workspace, signIn), join(workspace, ".cotal", "attachments", "notes.json"));
    await refuses("a link that leads out is refused", apart, "outside.bin", elsewhere);
    await refuses("so is one into the start folder's .cotal folder", apart, "notes.json", cotal);
    await refuses("and one into the workspace's", sendFrom(workspace), "notes.json", cotal);
    await refuses("also from among the fetched attachments", apart, join(workspace, ".cotal", "attachments", "notes.json"), cotal);
  }
  // Below a .cotal folder that only holds the root, as a Cotal home can, the root's own files are sent.
  const held = join(dir, "person-home", ".cotal", "space");
  put(held, "made.bin", [7]);
  put(held, signIn, [9, 9]);
  await sends("a workspace that lies in a Cotal home sends its files", sendFrom(held), "made.bin", [7]);
  await refuses("but nothing from its own .cotal folder", sendFrom(held), signIn, cotal);
}

/** Run `send` while presence shows `change` of the peer it picks. A send picks through the agent's messaging object. */
async function pickedAs<T>(sender: MeshAgent, change: Partial<Presence>, send: () => T | Promise<T>): Promise<T> {
  const { messaging } = sender as unknown as { messaging: { resolvePeer?: MeshAgent["resolvePeer"] } };
  const pick = messaging.resolvePeer!.bind(messaging);
  let picked = 0;
  messaging.resolvePeer = (target) => { const p = pick(target); if (p) picked++; return p && { ...p, ...change }; };
  try { return await send(); } finally { delete messaging.resolvePeer; assert.equal(picked, 1); }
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
  const noPeer = await send({ path: "private.bin", to: "nobody-here" });
  check("a file goes to a channel or to one peer; for an unknown peer nothing is uploaded",
    [both, neither, noPeer].every((r) => r.isError === true) && /exactly one of channel and to/.test(both.text) && both.text === neither.text && puts === 0, { both, neither, noPeer, puts });

  const sent = await send({ path: "private.bin", to: "reader", text: "For you." });
  assert.ok(!sent.isError, sent.text);
  const { digest, ref } = sent.structured as { digest: string; ref: string };
  let mail = "";
  for (let i = 0; i < 50 && !mail.includes(ref); i++) { mail += (await inbox({})).text; await new Promise((r) => setTimeout(r, 100)); }
  const got = await fetch({ digest, ref });
  check("the peer reads the text, the digest and the ref in the direct message, and fetches the same bytes with them",
    mail.includes("For you.") && mail.includes(`${digest} ref ${ref}`) && !got.isError && readFileSync((got.structured as { path: string }).path).equals(bytes), { mail, got });
  const elsewhere = await toolFor(stranger, readerEnv, "cotal_artifact_fetch")({ digest, ref }), unclear = await fetch({ digest, ref, channel });
  check("another agent that holds the digest and the ref cannot fetch it, and a fetch that names a channel and a ref is refused",
    elsewhere.isError === true && /nothing is shared with you under that ref/.test(elsewhere.text) && unclear.isError === true && /give a channel or a ref, not both/.test(unclear.text), { elsewhere, unclear });

  const seat = join(dir, "started-in");
  mkdirSync(seat, { recursive: true });
  writeFileSync(join(seat, "private.bin"), Buffer.from([7, 7]));
  const fromSeat = await toolFor(sender, { ...env, COTAL_SEAT_CWD: seat }, "cotal_artifact_send")({ path: "private.bin", to: "reader" });
  const its = fromSeat.structured as { digest: string; ref: string }, seatFile = await fetch({ digest: its.digest, ref: its.ref });
  check("a path for a peer starts at the folder the agent was started in, as one for a channel does, also when the workspace has a file of that name",
    !fromSeat.isError && !seatFile.isError && readFileSync((seatFile.structured as { path: string }).path).equals(Buffer.from([7, 7])), { fromSeat, seatFile });

  const unicast = sender.ep.unicastAttributed.bind(sender.ep);
  sender.ep.unicastAttributed = () => Promise.reject(new Error("the message was not acknowledged"));
  const unsent = await send({ path: "private.bin", to: "reader" });
  sender.ep.unicastAttributed = () => Promise.reject(new OfflineAddressChanged(new Error("wrong last sequence")));
  const notStored = await send({ path: "private.bin", to: "reader" }), itsShare = notStored.structured as { digest: string; ref: string };
  sender.ep.unicastAttributed = unicast;
  check("when the broker did not take the message for a peer that is away, the reply says that no message was sent, and gives the share that stands",
    notStored.isError === true && /but no message was sent\. The share stands\. End it/.test(notStored.text) && !/no receipt|the run that/.test(notStored.text) && !(await unshare({ digest: itsShare.digest, ref: itsShare.ref })).isError, notStored);
  const left = unsent.structured as { digest: string; ref: string };
  const stands = await fetch({ digest: left.digest, ref: left.ref }), ended = await unshare({ digest: left.digest, ref: left.ref }), after = await fetch({ digest: left.digest, ref: left.ref }), first = await fetch({ digest, ref });
  check("when the message has no receipt the reply says the share stands and gives its ref; taking it back ends that share and no other",
    unsent.isError === true && /The share stands/.test(unsent.text) && unsent.text.includes(left.ref) && !stands.isError && !ended.isError && after.isError === true && /nothing is shared with you/.test(after.text) && !first.isError, { unsent, stands, ended, after });

  // Both answers to the share are lost, though the server made it.
  lostShares = 2;
  const unknown = await send({ path: "private.bin", to: "reader", text: "Never sent." }), open = unknown.structured as { digest: string; ref: string };
  const made = await fetch({ digest, ref: open.ref }), closed = await unshare(open), afterwards = await fetch({ digest, ref: open.ref });
  const anew = await send({ path: "private.bin", to: "reader" }), anewRef = (anew.structured as { ref: string }).ref, nothing = await unshare({ digest, ref: "5".repeat(32) });
  check("when the share's answer is lost no message goes out and the reply gives the ref that ends the share; sending the file again makes another share, and a ref that names none says so",
    unknown.isError === true && /no message was sent, and it is not known whether/.test(unknown.text) && unknown.text.includes(open.ref) && open.digest === digest && !(await inbox({})).text.includes("Never sent.") && !made.isError && !closed.isError && afterwards.isError === true
      && !anew.isError && anewRef !== open.ref && !(await fetch({ digest, ref: anewRef })).isError && nothing.isError === true && /nothing is shared with you under that ref/.test(nothing.text), { unknown, made, closed, afterwards, anew, nothing });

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
  check("a peer that was started again before the message goes out gets no message, and the reply says so and gives the share that stands",
    moved.isError === true && /but no message was sent\. The share stands/.test(moved.text) && !/no receipt/.test(moved.text) && moved.text.includes((moved.structured as { ref: string }).ref) && /was started again in the meantime, so the message was not sent/.test(moved.text) && !later.includes("Not for a later run."), { moved, later });

  // The peer wrote, went away and shows no presence: its running lifecycle is the server's to name.
  const away = await pickedAs(sender, { lifecycleUid: undefined }, () => send({ path: "private.bin", to: "reader" }));
  const { ref: awayRef } = away.structured as { ref: string };
  check("a peer that shows no lifecycle still gets the file, as it runs when the file is shared", !away.isError && !(await fetch({ digest, ref: awayRef })).isError, away);

  const dm = sender.dm.bind(sender);
  sender.dm = async (...args) => { const got = await dm(...args); return { ...got, recipient: { ...got.recipient, name: "reader\nref: other" } }; };
  const broken = await send({ path: "private.bin", to: "reader" });
  sender.dm = dm;
  check("a peer's name with a line break stays on the reply's one line", !broken.isError && broken.text.includes(" to reader ref: other (ref ") && !broken.text.includes("\n"), broken);
  sender.invokeEndpoint = invoke;
}

/** A file for a peer that is offline: the reply says about delivery what a direct message to it says. */
async function toAnOfflinePeer(sender: MeshAgent, gone: MeshAgent, workspace: string): Promise<void> {
  const env = { COTAL_WORKSPACE_ROOT: workspace };
  writeFileSync(join(workspace, "later.bin"), Buffer.from([1, 2, 3]));
  const send = toolFor(sender, env, "cotal_artifact_send"), invoke = sender.invokeEndpoint.bind(sender);
  const status = async () => (await sender.readRoster()).roster.find((p) => p.card.name === "gone")?.status;
  // It is there when the file is picked up, and stops once the file is shared with it.
  sender.invokeEndpoint = async (endpoint, command, input, opts) => {
    const answer = await invoke(endpoint, command, input, opts);
    if (command !== ARTIFACTS_SHARE_COMMAND) return answer;
    assert.notEqual(await status(), "offline");
    await gone.stop();
    for (let i = 0; i < 100 && await status() !== "offline"; i++) await new Promise((r) => setTimeout(r, 100));
    return answer;
  };
  const stopped = await send({ to: "gone", path: "later.bin" });
  sender.invokeEndpoint = invoke;
  assert.equal(await status(), "offline");
  const message = await toolFor(sender, env, "cotal_dm")({ to: "gone", text: "Read this later." });
  const file = await send({ to: "gone", path: "later.bin" });
  const there = await send({ to: "reader", path: "later.bin" });
  const notice = /gone is offline\. The message is stored, but delivery is not confirmed\./;
  const told = (result: { structured?: Record<string, unknown> }) => String(result.structured?.notice ?? "");
  check("a file sent to a peer that is offline says so, as a direct message to it does",
    !message.isError && notice.test(message.text) && !file.isError && notice.test(file.text) && notice.test(told(file)), { message, file });
  check("a file sent to a peer that is there says nothing about delivery",
    !there.isError && !/delivery is not confirmed/.test(there.text) && told(there) === "", there);
  check("a peer that stops while the file is uploaded counts as offline",
    !stopped.isError && notice.test(stopped.text) && notice.test(told(stopped)), stopped);

  // Presence as it was when the peer was picked, and as it is when the message goes out.
  const read = sender.readRoster.bind(sender);
  const sendWhile = async (picked: Partial<Presence>, later: (now: Awaited<ReturnType<typeof read>>) => Awaited<ReturnType<typeof read>>) => {
    let reads = 0;
    sender.readRoster = async () => { const now = await read(); return ++reads === 1 ? now : later(now); };
    try { return await pickedAs(sender, picked, () => send({ to: "reader", path: "later.bin" })); } finally { sender.readRoster = read; }
  };
  const asleep = await sendWhile({ status: "asleep" }, (now) => ({ ...now, roster: now.roster.map((p) => p.card.name === "reader" ? { ...p, status: "asleep" } : p) }));
  const woken = await sendWhile({ status: "asleep" }, (now) => now);
  check("a peer that wakes while the file is uploaded gets no notice, and one that sleeps on does",
    !asleep.isError && /asleep\. Delivery is not confirmed\./.test(told(asleep)) && !woken.isError && told(woken) === "" && !/not confirmed/.test(woken.text), { asleep, woken });
  const unread = await sendWhile({}, (now) => ({ ...now, failure: new Error("no answer") }));
  const left = await sendWhile({}, (now) => ({ ...now, roster: now.roster.filter((p) => p.card.name !== "reader") }));
  check("when presence can't be read after the upload, or no longer shows the peer, the reply says that delivery is not confirmed",
    [unread, left].every((r) => !r.isError && told(r) === "The message is stored; delivery is not confirmed."), { unread, left });
}

/** A real MCP client of the gateway, over the connections of one person. */
async function gatewayClient(connections: ReadonlyMap<string, GatewayConnection>, options: GatewayOptions) {
  const host: GatewayHost = {
    account: () => "person",
    open: () => Promise.reject(new Error("no connect in this cell")),
    find: async (_account, id) => connections.get(id),
    close: async () => false,
  };
  const server = new McpServer({ name: "smoke", version: "0.0.0" }), client = new Client({ name: "smoke", version: "0.0.0" });
  registerCotalGatewayTools(server, host, "smoke", options);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  return {
    client,
    async call(name: string, id: string, args: Record<string, unknown>) {
      const r = await client.callTool({ name, arguments: { connection_id: id, ...args } }) as { content: { text?: string }[]; isError?: boolean };
      return { text: r.content.map((part) => part.text ?? "").join("\n"), isError: r.isError === true };
    },
    async close() { await client.close(); await server.close(); },
  };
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
  const chats = await gatewayClient(connections, { tools: NATIVE_GATEWAY_TOOLS });
  const call = (name: string, id: string, args: Record<string, unknown>) => chats.call(name, id, { channel: chatChannel, ...args });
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
    await chats.close();
  }
}

/** A service without a disk for its callers sends bytes that it holds itself, with tools of its own beside Cotal's. */
async function hostedService(chat: MeshAgent, reader: MeshAgent, readerRoot: string): Promise<void> {
  const bytes = Buffer.from([137, 80, 0, 255, 26]), secret = "https://app.example/file?signature=must-not-be-seen";
  let puts = 0;
  const invoke = chat.invokeEndpoint.bind(chat);
  chat.invokeEndpoint = (endpoint, command, input, opts) => { if (command === ARTIFACTS_PUT_BEGIN_COMMAND) puts++; return invoke(endpoint, command, input, opts); };
  const stop = new AbortController();
  const read: Record<string, (offset: number, length: number) => Promise<Uint8Array>> = {
    whole: async (offset, length) => bytes.subarray(offset, offset + length),
    asking: async (offset, length) => bytes.subarray(offset, offset + length),
    broken: () => Promise.reject(new Error(`no answer from ${secret}`)),
    stopped: async (offset, length) => { stop.abort(); return bytes.subarray(offset, offset + length); },
  };
  const own: readonly GatewayHostTool[] = [
    {
      name: "files_send", title: "Send a file", description: "Send a file.", annotations: { readOnlyHint: false }, meta: { "app/fileParams": ["file"] }, schema: {},
      run: (from, { channel, to, how }, { signal }) => sendFile(from, { size: bytes.length, read: read[String(how)]! }, { channel, to } as FileTarget,
        { name: "picture.png", mediaType: "image/png", text: "A picture." }, { send: "files_send", unshare: "files_unshare", ...(how === "asking" ? { ask: "cotal_ask_right" } : {}) }, AbortSignal.any([signal, stop.signal])),
    },
    { name: "files_unshare", title: "End a share", description: "End a share.", annotations: { readOnlyHint: false }, schema: {}, run: (from, share) => endFileShare(from, share as { digest: string; ref: string }, "files_unshare") },
  ];
  const connections = new Map<string, GatewayConnection>([["hosted", { id: "hosted", agent: chat, config: chat.config, tools: new Set([...GATEWAY_TOOLS, "files_send", "files_unshare"]) }]]);
  const service = await gatewayClient(connections, { hostTools: (zod) => own.map((tool): GatewayHostTool => ({ ...tool, schema: tool.name === "files_send"
    ? { channel: zod.string().optional(), to: zod.string().optional(), how: zod.string() } : { digest: zod.string(), ref: zod.string() } })) });
  const fetch = toolFor(reader, { COTAL_WORKSPACE_ROOT: readerRoot }, "cotal_artifact_fetch");
  const same = async (args: Record<string, unknown>) => { const got = await fetch(args); return !got.isError && readFileSync((got.structured as { path: string }).path).equals(bytes); };
  const posts = async () => (await reader.ep.recallChannel(hostedChannel, 0)).messages;
  try {
    const listed = (await service.client.listTools()).tools;
    check("a tool's _meta reaches the client, and a tool without one has none",
      JSON.stringify(listed.find((tool) => tool.name === "files_send")?._meta) === '{"app/fileParams":["file"]}' && listed.find((tool) => tool.name === "files_unshare")?._meta === undefined, listed.map((tool) => [tool.name, tool._meta]));

    const posted = await service.call("files_send", "hosted", { channel: hostedChannel, how: "whole" });
    const digest = /sha256:[0-9a-f]{64}/.exec(posted.text)?.[0] ?? "", [post] = await posts();
    check("bytes that the service holds are posted in a channel as a file, with its name, type and text, and a reader fetches the same bytes",
      !posted.isError && posted.text.startsWith(`Attached ${digest} to #${hostedChannel} at seq `) && JSON.stringify(post?.parts) === JSON.stringify([{ kind: "text", text: "A picture." }, { kind: "artifact", name: "picture.png", mediaType: "image/png", digest, size: bytes.length }])
        && await same({ channel: hostedChannel, digest }), { posted, post });

    for (let i = 0; i < 50 && chat.resolvePeer("reader") === undefined; i++) await new Promise((r) => setTimeout(r, 100));
    const refused = async (target: Record<string, unknown>) => {
      const earlier = puts, { text, isError } = await service.call("files_send", "hosted", { ...target, how: "whole" });
      return { text, uploads: puts - earlier, posts: (await posts()).length, right: isError && text.startsWith("files_send: give exactly one of channel and to; nothing was sent") };
    };
    const both = await refused({ channel: hostedChannel, to: "reader" }), neither = await refused({});
    const given = await service.call("files_send", "hosted", { to: "reader", how: "whole" }), ref = /\(ref ([0-9a-f]{32}),/.exec(given.text)?.[1] ?? "";
    // Messages to one peer arrive in order, so one from the two refused calls would be read before this one.
    const inbox = toolFor(reader, { COTAL_WORKSPACE_ROOT: readerRoot }, "cotal_inbox");
    let mail = "";
    for (let i = 0; i < 50 && !mail.includes(ref); i++) { mail += (await inbox({})).text; await new Promise((r) => setTimeout(r, 100)); }
    const files = mail.split(`${digest} ref `).length - 1;
    for (const [what, r] of [["a channel and a peer together", both], ["neither a channel nor a peer", neither]] as const)
      check(`${what}: the send is refused as for Cotal's own tool, and nothing is uploaded, posted or sent to the peer`, r.right && r.uploads === 0 && r.posts === 1 && files === 1, { r, files, mail });
    const opened = await same({ digest, ref }), ended = await service.call("files_unshare", "hosted", { digest, ref }), after = await fetch({ digest, ref });
    check("they go to one peer under a ref, and the service's own tool ends that share",
      !given.isError && opened && !ended.isError && ended.text.startsWith(`Ended the share of ${digest} (ref ${ref}).`) && after.isError === true && /nothing is shared with you under that ref/.test(after.text), { given, opened, ended, after });

    const before = puts, none = await service.call("files_unshare", "hosted", { digest, ref: "5".repeat(32) });
    const denied = await service.call("files_send", "hosted", { channel: deniedChannel, how: "whole" }), nobody = await service.call("files_send", "hosted", { to: "nobody-here", how: "whole" });
    check("a refusal is worded as for Cotal's own tool and names the service's tools; nothing is uploaded",
      denied.isError && denied.text.startsWith(`files_send: no post attempted: you may not post to #${deniedChannel}`) && nobody.isError && nobody.text.startsWith("files_send: no message was sent: ") && none.isError && none.text.startsWith("files_unshare: ")
        && ![denied, nobody, none].some((r) => r.text.includes("cotal_artifact")) && puts === before, { denied, nobody, none });

    // As on a signed-in connection, whose person can be asked for a right.
    const session = Symbol.for("cotal.session-capabilities"), signedIn = chat as unknown as Record<symbol, unknown>, was = signedIn[session];
    signedIn[session] = { mediatedArtifacts: true };
    const [silent, asking] = [await service.call("files_send", "hosted", { channel: deniedChannel, how: "whole" }), await service.call("files_send", "hosted", { channel: deniedChannel, how: "asking" })];
    signedIn[session] = was;
    check("a refused post points to cotal_ask_right only where the service says that the agent has it",
      silent.isError && silent.text.startsWith(`files_send: no post attempted: you may not post to #${deniedChannel}`) && !silent.text.includes("cotal_ask_right")
        && asking.isError && asking.text.includes(`Ask for the post right on #${deniedChannel} with cotal_ask_right, or ask your signed-in owner.`) && puts === before, { silent, asking });

    const broken = await service.call("files_send", "hosted", { channel: hostedChannel, how: "broken" });
    const stopped = await service.call("files_send", "hosted", { channel: hostedChannel, how: "stopped" });
    check("what the service's file throws is not shown, and a stopped call ends while the file is read; neither posts anything",
      broken.isError && broken.text.startsWith("files_send: no post attempted: the file could not be read") && !broken.text.includes("app.example")
        && stopped.isError && stopped.text.startsWith("files_send: no post attempted: the call was stopped while the file was read") && (await posts()).length === 1, { broken, stopped });
  } finally {
    chat.invokeEndpoint = invoke;
    await service.close();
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
  const workspace = join(dir, "writer"), readerRoot = join(dir, "reader"), offRoot = join(dir, "off");
  for (const root of [workspace, readerRoot, offRoot]) mkdirSync(root);
  daemon = await serveDelivery([]);
  await filesOff(await startAgent(provisioner, "early", ["work.files.>"], offRoot), offRoot);
  await daemon.close();
  daemon = await serveDelivery([ARTIFACTS_ENDPOINT]);
  const writer = await startAgent(provisioner, "writer", ["work.files.>"], workspace);
  const reader = await startAgent(provisioner, "reader", [], readerRoot);
  await personalChat(writer, reader);
  await sendFolders(writer, reader, workspace, readerRoot);
  await toOnePeer(writer, reader, await startAgent(provisioner, "stranger", [], readerRoot), workspace, readerRoot);
  await toAnOfflinePeer(writer, await startAgent(provisioner, "gone", [], readerRoot), workspace);
  await hostedService(writer, reader, readerRoot);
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
