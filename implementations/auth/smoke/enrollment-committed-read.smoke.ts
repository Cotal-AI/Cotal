/**
 * The auth service enrolls a Manager's agent, and the agent's grant is edited while the enrollment provisions it.
 * The read record then holds what the committed grant holds, and never a channel the edit took away. Real
 * operator-mode nats-server and the real authority plane. The edit lands at the enrollment's own provisioner
 * connection: after the enrollment decided on the grant and before it writes the record.
 *
 * Run: pnpm smoke:enrollment-committed-read:auth   (needs nats-server on PATH)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  CotalEndpoint, createEndpointStreams, createSpaceAuth, ensureAuthorityStores, epAuthBucket, epgateKey, isReachable, mintCreds, mintLifecycleUid, newIdentity,
  principalKey, remoteManagerActors, serverConfig, setupSpaceStreams, type EvictionResult,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { deriveOwnerToken, findManagedActor, grantManagedActor, newActorToken, remoteManagerCurrentRegistrationProof, revokeManagedActor } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import type { EvictPrincipal } from "../src/credential-ledger.js";
import { grantActor } from "../src/ledger.js";
import { openAuthAuthorityPlaneWithCustody } from "../src/service.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";

const EXPECTED_CELLS = 11;
const { check, finish, passed, failed } = createSuite();
const same = (a: readonly string[] | undefined, b: readonly string[]) => JSON.stringify([...(a ?? ["no record"])].sort()) === JSON.stringify([...b].sort());

const port = await pickFreePort(), servers = `nats://127.0.0.1:${port}`, space = `ecr${randomUUID().slice(0, 6)}`;
const auth = await createSpaceAuth(space);
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)), dir = join(tmp, "state");
mkdirSync(dir, { recursive: true });
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, host: "127.0.0.1", storeDir: join(tmp, "js") }));
const broker = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, tmp);
const owner = deriveOwnerToken("s".repeat(32), "better-auth|human-1");
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
const noOneToEvict: EvictPrincipal = async (principal) => ({ principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true } satisfies EvictionResult);
const closers: (() => Promise<unknown>)[] = [];

try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await new Promise((r) => setTimeout(r, 100));
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const writer = await openAuthorityClient({ server: servers, space, dataAccount, label: `cotal:auth-mint:${space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  closers.push(() => writer.close());
  await ensureAuthorityStores(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);
  await createEndpointStreams(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);

  /** Runs once, at the next enrollment's provisioner connection. */
  let meanwhile: (() => void) | undefined;
  const plane = await openAuthAuthorityPlaneWithCustody({ server: servers, space, dir, identityRoot: dir, dataAccount, log: () => {}, probeEvictor: noOneToEvict }, (_nc, label) => {
    if (label !== `cotal:provisioner:${space}`) return;
    const edit = meanwhile;
    meanwhile = undefined;
    edit?.();
  });
  closers.push(() => plane.close());
  const host = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false, card: { name: "host", role: "provisioner", kind: "endpoint" } });
  await host.start();
  closers.push(() => host.stop());

  grantActor(dir, { owner, actor: "cli", scope: ["spawn", "supervise"], allowSubscribe: [">"], allowPublish: [], lifecycleUid: mintLifecycleUid() });
  const instanceId = mintLifecycleUid(), managerLifecycleUid = mintLifecycleUid(), serveEpoch = 4, registrationRevision = 9;
  const id = () => ({ id: newIdentity().id });
  const identities = { supervisor: id(), executor: id(), serve: id(), goalWriter: id(), sessionLedger: id() };
  await (await new Kvm(writer.nc).open(epAuthBucket(space))).put(epgateKey("manager", instanceId), new TextEncoder().encode(JSON.stringify({
    state: "open", principal: `${owner}.${remoteManagerActors(instanceId).serve}`, processEpoch: serveEpoch, registrationRevision, generation: 1, nameAuthorityRevision: 0,
  })));
  const registrationProof = remoteManagerCurrentRegistrationProof(dataAccount.signingSeed, owner, { space, actor: "cli", instanceId, managerLifecycleUid, identities }, { registrationRevision, processEpoch: serveEpoch });
  const enroll = async (actor: string, tokenHash: string, read: string[], subscribe: string[] = []) => (await plane.enrollManagedAgent({
    owner, scope: ["supervise"], sentinelCreds: "unused", agentBearerExchangeUrl: "http://127.0.0.1:9/unused",
    request: { v: 1, kind: "manager-managed-agent-enrollment", space, actor: "cli", instanceId, managerLifecycleUid, registrationProof, serveEpoch, identities,
      requestId: `enroll${mintLifecycleUid()}`, target: { actor, tokenHash, subscribe, allowSubscribe: read, allowPublish: [] } },
  })).material;
  const recorded = (actor: string, uid: string) => host.aclForOwner(principalKey(owner, actor).key, uid);
  /** An access edit: the same row, lifecycle and secret, with another read list. */
  const edit = (actor: string, read: string[]) => {
    const { kind: _kind, ...row } = findManagedActor(dir, owner, actor)! as ReturnType<typeof findManagedActor> & { kind?: string };
    grantManagedActor(dir, { ...row, allowSubscribe: read } as Parameters<typeof grantManagedActor>[1]);
  };
  const refusal = (p: Promise<unknown>) => p.then(() => "enrolled", (e: Error) => e.message);

  const plain = await enroll("plain", newActorToken().tokenHash, ["work.kept", "work.other"]);
  check("control: an enrollment nobody edits records what it asked for", same(await recorded("plain", plain.lifecycleUid), ["work.kept", "work.other"]), await recorded("plain", plain.lifecycleUid));
  check("control: its answer names the same list", same(plain.allowSubscribe, ["work.kept", "work.other"]), plain.allowSubscribe);
  const spelled = await enroll("spelled", newActorToken().tokenHash, ["work.>", "work.kept"]);
  check("control: a request that names a channel twice over gets its own spelling back", same(spelled.allowSubscribe, ["work.>", "work.kept"]), spelled.allowSubscribe);

  meanwhile = () => edit("first", ["work.kept"]);
  const first = await enroll("first", newActorToken().tokenHash, ["work.kept", "work.taken"]);
  check("a channel taken while a first enrollment provisions is not in the record", same(await recorded("first", first.lifecycleUid), ["work.kept"]), await recorded("first", first.lifecycleUid));
  check("the answer says what the agent got", same(first.allowSubscribe, ["work.kept"]), first.allowSubscribe);

  const { tokenHash } = newActorToken();
  const before = await enroll("again", tokenHash, ["work.kept", "work.taken"]);
  meanwhile = () => edit("again", ["work.kept"]);
  const again = await enroll("again", tokenHash, ["work.kept", "work.taken"]);
  check("the rig: the repeated enrollment answers for the same lifecycle", again.lifecycleUid === before.lifecycleUid, [before.lifecycleUid, again.lifecycleUid]);
  check("a channel taken while a repeated enrollment provisions is not written back", same(await recorded("again", again.lifecycleUid), ["work.kept"]), await recorded("again", again.lifecycleUid));
  const later = await refusal(enroll("again", tokenHash, ["work.kept", "work.taken"]));
  check("a repeat that starts after the edit is refused and leaves the record alone", later.includes("is enrolled at lifecycle") && same(await recorded("again", again.lifecycleUid), ["work.kept"]), later);

  meanwhile = () => edit("boot", ["work.kept"]);
  const boot = await refusal(enroll("boot", newActorToken().tokenHash, ["work.kept", "work.taken"], ["work.taken"]));
  check("an enrollment whose boot channel is taken meanwhile is refused and leaves no grant", boot !== "enrolled" && findManagedActor(dir, owner, "boot") === undefined, boot);

  let goneUid = "";
  meanwhile = () => { goneUid = findManagedActor(dir, owner, "gone")!.lifecycleUid!; revokeManagedActor(dir, owner, "gone"); };
  const gone = await refusal(enroll("gone", newActorToken().tokenHash, ["work.kept"]));
  check("an enrollment whose grant is revoked meanwhile is refused", gone.includes("lost its grant"), gone);
  check("and leaves no read record", goneUid !== "" && await recorded("gone", goneUid) === undefined, await recorded("gone", goneUid));
} catch (e) {
  check("the suite ran to its end", false, e instanceof Error ? e.stack : e);
} finally {
  for (const close of closers.reverse()) await close().catch(() => {});
  broker.kill("SIGKILL");
  releaseBroker();
  rmSync(tmp, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
process.exit();
