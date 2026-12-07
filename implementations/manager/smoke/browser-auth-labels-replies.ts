import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acceptedBucket, acceptedKey, buildClusterArtifacts, contractArtifactCanonicalBytes, contractStoreContext, ensureContractStore, epInstanceServeFilter, epReplySubject,
  isReachable, listingAcceptedToken, mintGeneration, mintLifecycleUid, parseEpSubject, publishContractArtifact,
  resolveDisplayLabelCall, spacePrefix } from "@cotal-ai/core";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { authClusterArtifacts, authContractArtifactValues } from "../../auth/src/auth-service-contract.js";

const space = "labels-replies";
const caller = { owner: "local", actor: "browser", uid: mintLifecycleUid() };
const connId = "labels-fixture";
const enc = new TextEncoder(), dec = new TextDecoder();
export const restoredReply = { restored: true, readOnly: true, history: "snapshot", cut: "2026-10-12T10:20:30.456Z" } as const;

export function overlappingLabelCluster(current: ReturnType<typeof authClusterArtifacts>) {
  return buildClusterArtifacts({ ...current.document, urn: "ai.cotal.fixture", commands: current.document.commands.map(row =>
    row.name === "label-list" ? { ...row, capability: "fixture.tags" } : row) });
}

export async function startLabelReplyFixture(channel: string) {
  const [port, wsPort] = await Promise.all([freePort(), freePort()]);
  const server = `nats://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const config = join(dir, "server.conf");
  writeFileSync(config, `host: 127.0.0.1\nport: ${port}\njetstream { store_dir: ${JSON.stringify(dir)} }\nwebsocket { host: 127.0.0.1, port: ${wsPort}, no_tls: true }\n`);
  const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  const close = async () => { await killAndAwaitExit(broker, "SIGTERM"); release(); };
  try {
    await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
    const nc = await connect({ servers: server });
    try {
      const current = authClusterArtifacts();
      const jsm = await jetstreamManager(nc);
      await ensureContractStore(jsm, space);
      const store = await contractStoreContext(nc, space);
      for (const artifact of [...authContractArtifactValues(), current.document, current.manifest])
        await publishContractArtifact(store, contractArtifactCanonicalBytes(artifact));
      const exp = Math.floor(Date.now() / 1000) + 600;
      const bucket = `KV_${acceptedBucket(space)}`;
      await jsm.streams.add({ name: bucket, subjects: [`$KV.${acceptedBucket(space)}.>`], allow_direct: true });
      const ref = { ...caller, space, generation: mintGeneration(exp) };
      await nc.request(`$KV.${acceptedBucket(space)}.${acceptedKey(listingAcceptedToken(connId, exp))}`, enc.encode(JSON.stringify({ version: 1, ref })));
      const seen: string[] = [];
      const old = buildClusterArtifacts({ ...current.document, revision: 1, commands: current.document.commands.filter(row => row.name === "retire-lifecycle") });
      const instanceId = serveReplies(nc, current, old, channel, seen);
      await nc.flush();
      return { nc, seen, close: async () => { try { await nc.close(); } finally { await close(); } },
        browser: { wsServers: `ws://127.0.0.1:${wsPort}`, space, caller, instanceId, listing: { connId, exp } } };
    } catch (error) { await nc.close(); throw error; }
  } catch (error) { await close(); throw error; }
}

function serveReplies(nc: Awaited<ReturnType<typeof connect>>, current: ReturnType<typeof authClusterArtifacts>, old: typeof current, channel: string, seen: string[]) {
  const instanceId = mintLifecycleUid();
  const overlap = overlappingLabelCluster(current);
  const describe = ({ document, closureDigest }: typeof current) => ({ public: true, descriptor: { endpoint: "auth", owner: "local",
    clusters: [{ digest: closureDigest, commands: document.commands.map(row => row.name), document }] } });
  const scoped = (actor: string) => ({ public: false, descriptor: { endpoint: "auth", owner: "local", clusters: [
    { digest: current.closureDigest, commands: [actor === "partial" ? "label-absent" : "label-list"] },
    ...(actor === "overlap" ? [{ digest: overlap.closureDigest, commands: ["retire-lifecycle"] }] : []),
  ] } });
  const row = (name: string) => ({ channel: name, labelVersion: 1, labels: [] });
  const replyData = (command: string, args: { channel?: string; channels?: string[] }) => {
    if (command === "label-add") return { channel: "unrequested", labelVersion: 1, status: "stored" };
    if (command === "label-list") return args.channel === "restored" ? { ...row("restored"), restore: restoredReply } : row("unrequested");
    const [first, second] = args.channels!;
    const rows = first === "unrequested-case" ? ["unrequested"] : first === "repeated-case" ? [first, first] :
      first === "reordered-case" ? [second!, first] : [channel];
    return first === "restored" ? { channels: [row("restored")], restore: restoredReply } : { channels: rows.map(row) };
  };
  const prefix = spacePrefix(space);
  for (const subject of [`${prefix}.ep.one.auth.describe.>`, `${prefix}.ep.v1.one.auth.>`, epInstanceServeFilter(space, "auth", instanceId)]) nc.subscribe(subject, {
    callback: (error, msg) => {
      if (error) throw error;
      const req = parseEpSubject(msg.subject);
      assert.equal(req?.plane, "request");
      if (!req || req.plane !== "request") return;
      const { id, args } = JSON.parse(dec.decode(msg.data));
      const older = req.caller.actor === "older_auth";
      seen.push(older ? `older:${req.command}` : req.command);
      if (req.command === "label-add" && args.tag === "missing-reply") return;
      const subject = epReplySubject(space, { endpoint: "auth", instanceId, epoch: 1, caller: req.caller, nonce: req.nonce });
      const { actor } = req.caller;
      const data = req.command !== "describe" ? replyData(req.command, args)
        : actor === "partial" || actor === "overlap" ? scoped(actor) : describe(older ? old : current);
      const publish = () => nc.publish(subject, enc.encode(JSON.stringify({ v: 1, id, ok: true, data })));
      if (actor === "slow" && req.command === "describe") void delay(600).then(() => { if (!nc.isClosed()) publish(); });
      else publish();
    },
  });
  return instanceId;
}

export async function nodeLabelBudget(fixture: Awaited<ReturnType<typeof startLabelReplyFixture>>) {
  const { nc, browser: { listing: { exp } } } = fixture;
  const bearer = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.fixture`;
  const request = nc.request;
  const sink = nc.subscribe("fixture.held-accepted-row");
  await nc.flush();
  let readCount = 0;
  let timeout: number | undefined;
  const deadlineMs = 1000;
  const started = performance.now();
  nc.request = (subject, data, opts) => {
    if (!subject.startsWith("$JS.API.DIRECT.GET.KV_cotal_accepted_")) return request.call(nc, subject, data, opts);
    readCount++;
    timeout = opts?.timeout;
    return request.call(nc, sink.getSubject(), data, opts);
  };
  try {
    const result = await resolveDisplayLabelCall(nc, space, { bearer, caller: { ...caller, actor: "slow" }, connId }, "list", deadlineMs)
      .then(() => "opened", (error: unknown) => error);
    return { result, readCount, timeout, elapsedMs: performance.now() - started, deadlineMs };
  } finally { nc.request = request; sink.unsubscribe(); }
}

export async function nodeLabelReplies(fixture: Awaited<ReturnType<typeof startLabelReplyFixture>>, channel: string) {
  const { exp } = fixture.browser.listing;
  const bearer = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.fixture`;
  const results = [];
  for (const action of ["list", "add"] as const) {
    const call = await resolveDisplayLabelCall(fixture.nc, space, { bearer, caller, connId }, action);
    try { results.push(await call(action === "list" ? { channel } : { channel, tag: "triage" })); }
    catch (error) { results.push(error); }
  }
  return results;
}
