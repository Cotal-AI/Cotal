import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptedBucket, acceptedKey, buildClusterArtifacts, ChannelLabelPurgeError, contractArtifactCanonicalBytes, contractStoreContext,
  createSpaceAuth, ensureContractStore, epInstanceServeFilter, epReplySubject, isReachable, listingAcceptedToken, mintCreds, mintGeneration, mintLifecycleUid, newIdentity, parseEpSubject,
  publishContractArtifact, purgeDisplayLabelsOnAuth, spacePrefix } from "@cotal-ai/core";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { authClusterArtifacts, authContractArtifactValues } from "../src/auth-service-contract.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;

const space = "purge-contract";
const channel = "purge.contract";
const enc = new TextEncoder(), dec = new TextDecoder();
const bearerOf = (claims: object) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;

/** The purge call resolves its command as every label call does: a responder whose registered document differs is never asked. */
async function checkPurgeContract(check: Check) {
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const identity = newIdentity();
  const sentinelCreds = await mintCreds(await createSpaceAuth(space), identity, "observer");
  writeFileSync(join(dir, "server.conf"), `host: 127.0.0.1\nport: ${port}\nmax_control_line: 65536\njetstream { store_dir: ${JSON.stringify(dir)} }\nauthorization { users: [{ nkey: ${identity.id} }] }\n`);
  const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  let nc: NatsConnection | undefined;
  try {
    await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
    nc = await connect({ servers: server, authenticator: credsAuthenticator(enc.encode(sentinelCreds)) });
    const current = authClusterArtifacts();
    const divergent = buildClusterArtifacts({ ...current.document, commands: current.document.commands.map(row =>
      row.name === "label-purge" ? { ...row, capability: "fixture.admin" } : row) });
    const jsm = await jetstreamManager(nc);
    await ensureContractStore(jsm, space);
    const store = await contractStoreContext(nc, space);
    for (const artifact of [...authContractArtifactValues(), current.document, current.manifest, divergent.document, divergent.manifest])
      await publishContractArtifact(store, contractArtifactCanonicalBytes(artifact));
    await jsm.streams.add({ name: `KV_${acceptedBucket(space)}`, subjects: [`$KV.${acceptedBucket(space)}.>`], allow_direct: true });
    const exp = Math.floor(Date.now() / 1000) + 600;
    const caller = (actor: string) => ({ owner: "local", actor, uid: mintLifecycleUid() });
    const accept = async (who: ReturnType<typeof caller>) => {
      const connId = `purge-contract-${who.actor}`;
      await nc!.request(`$KV.${acceptedBucket(space)}.${acceptedKey(listingAcceptedToken(connId, exp))}`,
        enc.encode(JSON.stringify({ version: 1, ref: { ...who, space, generation: mintGeneration(exp) } })));
      return { connId, bearer: bearerOf({ sub: who.owner, exp, act: { actor: who.actor, lifecycleUid: who.uid } }) };
    };
    const instanceId = mintLifecycleUid();
    const seen: string[] = [];
    const prefix = spacePrefix(space);
    const document = (actor: string) => actor === "divergent" ? divergent : current;
    for (const subject of [`${prefix}.ep.one.auth.describe.>`, `${prefix}.ep.v1.one.auth.>`, epInstanceServeFilter(space, "auth", instanceId)]) nc.subscribe(subject, {
      callback: (error, msg) => {
        if (error) throw error;
        const req = parseEpSubject(msg.subject);
        if (!req || req.plane !== "request") return;
        seen.push(`${req.caller.actor}:${req.command}`);
        const { id } = JSON.parse(dec.decode(msg.data));
        const { document: doc, closureDigest } = document(req.caller.actor);
        const data = req.command === "describe"
          ? { public: true, descriptor: { endpoint: "auth", owner: "local", clusters: [{ digest: closureDigest, commands: doc.commands.map(row => row.name), document: doc }] } }
          : { channel, result: "cleared" };
        nc!.publish(epReplySubject(space, { endpoint: "auth", instanceId, epoch: 1, caller: req.caller, nonce: req.nonce }),
          enc.encode(JSON.stringify({ v: 1, id, ok: true, data })));
      },
    });
    await nc.flush();
    const purge = async (actor: string) => {
      const who = caller(actor);
      const { connId, bearer } = await accept(who);
      return purgeDisplayLabelsOnAuth(nc!, { servers: server, space, channel, bearer, sentinelCreds, labelDiscoveryBearer: bearer }, connId).then(result => result, (error: unknown) => error);
    };
    const same = await purge("same");
    check("a responder serving the client's registered auth document is asked to purge and its result is returned", same === "cleared" &&
      seen.filter(call => call === "same:label-purge").length === 1, { same, seen });
    const refused = await purge("divergent");
    check("a responder whose registered document differs is refused with the unsupported contract refusal and nothing is sent",
      refused instanceof ChannelLabelPurgeError && refused.outcome === "not-executed" && refused.code === "failed-precondition" &&
      refused.message.includes("unsupported display label contract") && seen.includes("divergent:describe") && !seen.includes("divergent:label-purge"), { refused, seen });
  } finally {
    try { await nc?.close(); } finally { await killAndAwaitExit(broker, "SIGTERM"); release(); }
  }
}

export async function checkDisplayLabelClientRefusals(check: Check) {
  await checkPurgeContract(check);
}
