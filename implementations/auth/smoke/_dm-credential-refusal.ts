import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connect } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  CotalEndpoint, createSpaceAuth, dmStream, isReachable, mintCreds, mintLifecycleUid, nativeNkeySigner, newIdentity,
  permissionsFor, principalKey, principalTags, provisionAgent, serverConfig, setupSpaceStreams, standaloneConnectOpts, unicastSubject,
} from "@cotal-ai/core";
import { cotalToolSpecs } from "../../../extensions/connector-core/src/tool-specs.js";
import { MeshAgent } from "../../../extensions/connector-core/src/agent.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

const exec = promisify(execFile);
const version = execFileSync("nats-server", ["--version"], { encoding: "utf8" }).trim().match(/\d+\.\d+\.\d+/)?.[0];
assert(version === "2.14.0" || version === "2.12.12", `expected a repository pin, got ${version}`);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const space = "dm-publish";
const auth = await createSpaceAuth(space);
const config = join(dir, "nats.conf");
writeFileSync(config, serverConfig(auth, [auth], { port, host: "127.0.0.1", storeDir: join(dir, "js"), brokerVersion: version, transport: { kind: "plaintext" } }));
const proc = spawn("nats-server", ["-c", config], { stdio: ["ignore", "ignore", "inherit"] });
const exited = new Promise(resolve => proc.once("exit", resolve));
const releaseBroker = teardownOnSignal(proc, dir);
const cleanup: Array<() => Promise<unknown>> = [];
const enc = new TextEncoder(), dec = new TextDecoder();

try {
  for (let i = 0; i < 80 && !await isReachable(servers); i++) await sleep(50);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const admin = new CotalEndpoint({ servers, space, creds: provisioner, card: { name: "dm-fixture", kind: "endpoint" },
    consume: false, watchPresence: false, registerPresence: false });
  admin.on("error", e => console.error(String(e)));
  cleanup.push(() => admin.stop());
  await admin.start();

  const recipientIdentity = newIdentity();
  const recipient = { owner: "local", actor: recipientIdentity.id, lifecycleUid: mintLifecycleUid() };
  const recipientKey = principalKey(recipient.owner, recipient.actor).key;
  const recipientCreds = await provisionAgent(admin, auth, recipientIdentity, { principal: recipient, lifecycleUid: recipient.lifecycleUid });
  const peer = new CotalEndpoint({ servers, space, creds: recipientCreds, lifecycleUid: recipient.lifecycleUid,
    card: { id: recipientIdentity.id, name: "Recipient", kind: "agent" } });
  peer.on("error", e => console.error(String(e)));
  cleanup.push(() => peer.stop());
  await peer.start();

  for (const mode of ["allowed", "explicit-deny", "missing-allow"] as const) {
    const identity = newIdentity();
    const sender = { owner: "local", actor: identity.id, lifecycleUid: mintLifecycleUid() };
    const target = unicastSubject(space, recipient.owner, recipient.actor, sender.owner, sender.actor);
    const wildcard = unicastSubject(space, "*", "*", sender.owner, sender.actor);
    await admin.provisionDmInbox(sender.owner, sender.actor, sender.lifecycleUid);
    const base = permissionsFor("agent", space, { ...sender, connId: identity.id }, {});
    const pub = base.pub as { allow: string[]; deny: string[] };
    assert(pub.allow.includes(wildcard));
    const perms = { ...base, pub: mode === "explicit-deny" ? { ...pub, deny: [...pub.deny, target] }
      : mode === "missing-allow" ? { ...pub, allow: pub.allow.filter(r => r !== wildcard) } : pub };
    const jwt = await encodeUser("agent", fromPublic(identity.id), fromPublic(auth.account.pub),
      { ...perms, tags: principalTags(sender.owner, sender.actor) },
      { signer: nativeNkeySigner(enc.encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 600 });
    const creds = dec.decode(fmtCreds(jwt, fromSeed(enc.encode(identity.seed))));
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
    try {
      const client = jetstream(nc, { checkAPI: false });
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const id = `fixture-${mode}-${i}`;
        const msg = { id, ts: Date.now(), space, from: { id: principalKey(sender.owner, sender.actor).key, name: "Sender" }, to: recipientKey,
          parts: [{ kind: "text", text: "harmless direct-message test" }] };
        const start = performance.now();
        let result;
        try {
          const ack = await client.publish(target, JSON.stringify(msg), { msgID: id });
          result = { stream: ack.stream, seq: ack.seq, duplicate: ack.duplicate };
        } catch (e) {
          const error = e as Error & { code?: string };
          result = { class: error.constructor.name, code: error.code, message: error.message };
        }
        samples.push({ ms: +(performance.now() - start).toFixed(2), ...result });
      }
      assert(samples.every(s => mode === "allowed" ? s.stream === dmStream(space) : /permission/i.test(s.message ?? "")));
      await nc.flush();
      assert(!nc.isClosed());
      console.log(JSON.stringify({ kind: "raw-js-publish", mode, samples, stillConnected: true }));
    } finally { await nc.close(); }

    const agentConfig = { space, servers, creds, owner: sender.owner, actor: sender.actor, lifecycleUid: sender.lifecycleUid,
      id: identity.id, tls: false, name: "Sender", kind: "agent" as const, subscribe: [], allowSubscribe: [], allowPublish: [] };
    const agent = new MeshAgent(agentConfig, {});
    agent.on("error", e => console.error(String(e)));
    try {
      void agent.start();
      await agent.waitUntilConnected();
      const tool = cotalToolSpecs(agentConfig).find(spec => spec.name === "cotal_dm");
      assert(tool);
      const start = performance.now();
      const result = await tool.run(agent, agentConfig, { to: recipientKey, text: "harmless tool test" });
      assert.equal(Boolean(result.isError), mode !== "allowed");
      assert(agent.connected);
      console.log(JSON.stringify({ kind: "dm-tool", mode, result, ms: +(performance.now() - start).toFixed(2), stillConnected: agent.connected }));
    } finally { await agent.stop(); }

    const localCreds = join(dir, `${mode}.creds`);
    writeFileSync(localCreds, creds, { mode: 0o600 });
    for (const format of ["--plain", "--json"]) {
      const start = performance.now();
      const result = await exec(process.execPath, ["bin/dist/cotal.js", "send", "--to", recipientKey, "harmless CLI test", "--space", space,
        "--server", servers, "--creds", localCreds, format], { timeout: 15_000, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" } }).then(
        r => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
        e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
      );
      console.log(JSON.stringify({ kind: "cli", mode, format, ...result, ms: +(performance.now() - start).toFixed(2) }));
      assert.equal(result.code, mode === "allowed" ? 0 : 2);
      if (mode !== "allowed") assert.match(result.stdout + result.stderr, /PERMISSION_DENIED/);
    }
  }
} finally {
  for (const release of cleanup.reverse()) await release().catch(e => console.error(String(e)));
  proc.kill("SIGTERM");
  await exited;
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}
