/**
 * A start that is repeated after its answer was lost (SPEC 13.1), at the auth service: a real broker, the shipped
 * enrollment, its real ledger, handoff store and issuer session. The Manager's half is in repeated-start.smoke.ts, and
 * a real workflow run's helper is in managed-run-issuance.smoke.ts.
 *
 *   A. the repeated start is answered at the same lifecycle, and nothing is recorded for it.
 *   B. what stays refused, with nothing changed.
 *   C. rights that were taken away since the first answer.
 *   D. a workflow run's helper.
 *
 * Run: pnpm smoke:enrollment-repeat:auth   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import {
  CotalEndpoint, contractDigest, createEndpointStreams, createSpaceAuth, ensureAuthorityStores, EpEnvelopeError, isReachable, mintCreds, mintLifecycleUid,
  newIdentity, parseEpSubject, principalKey, remoteManagerServePrincipal, serverConfig, type RemoteManagedAgentEnrollmentRequest,
} from "@cotal-ai/core";
import { createSuite, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { openAuthorityClient } from "../src/authority-client.js";
import { findManagedActor, grantActor, narrowManagedActor, newActorToken } from "../src/ledger.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { authorizeChildHandoff } from "../src/managed-child-handoff.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { buildRig, INSTANCE, PARENT_ACL, PARENT_SCOPE, type Rig, type Started } from "./managed-attested-write.cells.js";

const { check, finish } = createSuite();
type Request = RemoteManagedAgentEnrollmentRequest;
const port = await pickFreePort(), servers = `nats://127.0.0.1:${port}`, space = `rep${randomUUID().slice(0, 6)}`;
const auth = await createSpaceAuth(space);
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)), dir = join(tmp, "state");
mkdirSync(dir, { recursive: true });
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, host: "127.0.0.1", storeDir: join(tmp, "js") }));
const broker = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, tmp);
const closers: (() => Promise<unknown>)[] = [];

try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await new Promise((r) => setTimeout(r, 100));
  const writer = await openAuthorityClient({ server: servers, space, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: `repeat:${space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: () => {} });
  closers.push(() => writer.close());
  await ensureAuthorityStores(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);
  await createEndpointStreams(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);
  const registry = await openLifecycleRegistry(writer.nc, space, makeLedgerScannerOverConnection(writer.nc, space));
  const rig: Rig = await buildRig(writer.nc, space, dir, registry, { servers, auth });

  const enroll = async (request: Request, over?: Parameters<Rig["enroll"]>[1], as?: string) => {
    try { const { material } = await rig.enroll(request, over, as); return { uid: material.lifecycleUid, material, message: "" }; }
    catch (e) { return { code: e instanceof EpEnvelopeError ? e.code : (e as Error).name, message: (e as Error).message }; }
  };
  const row = (actor: string) => findManagedActor(dir, rig.owner, actor);
  /** Every file of the host's ledger with its content, and every key of the store that holds the handoffs with its revision. */
  const records = async () => {
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().filter((f) => statSync(join(dir, f)).isFile()).map((f) => `${f} ${readFileSync(join(dir, f), "utf8")}`);
    const keys: string[] = [];
    for await (const key of await rig.handoffs.keys(">")) keys.push(key);
    const store = await Promise.all(keys.sort().map(async (key) => `${key} ${(await rig.handoffs.get(key))?.revision}`));
    return JSON.stringify([files, store]);
  };
  const handoffsOf = async (s: Started) => (await Promise.all(["prepared", "admitted", "released", "consumed"]
    .map((step) => rig.handoffs.get(`agentlinkchild${step}.${contractDigest([space, s.subject]).slice(7)}`)))).filter(Boolean).length;
  /** The enrollment of `first` under the start `s`, as the Manager sends it when the agent is started again. */
  const under = (s: Started, first: Started, over: Partial<Request> = {}): Request =>
    ({ ...s.request, requestId: first.request.requestId, target: first.request.target, ...over });
  /** An agent whose enrollment the host recorded. Its answer counts as lost. */
  const lost = async (parent = rig.parent()) => {
    const first = await rig.start(parent), answer = await enroll(first.request);
    return { parent, first, answer, uid: answer.uid };
  };
  const refused = async (what: string, actor: string, request: Request, code: string, text: RegExp, over?: Parameters<Rig["enroll"]>[1]) => {
    const before = await records(), uid = row(actor)?.lifecycleUid, answer = await enroll(request, over);
    check(`${what} is refused, and nothing changes`, answer.code === code && text.test(answer.message) && (uid === undefined || !("uid" in answer)) && await records() === before, answer);
  };
  const HANDOFF = /does not match the admitted child handoff/, NOT_SERVED = /must name a manager spawn request served on this instance/,
    NOT_OWNED = /asked for by a caller of the manager's own owner/, NOT_THE_RUNS = /was not sent by run \S+ driver/;
  /** What the host reads about the Manager `instanceId` of `owner`. */
  const gateOf = (owner: string, instanceId: string): Parameters<Rig["enroll"]>[1] =>
    ({ observeManagerGate: async (id) => ({ ...(await rig.observeManagerGate(id))!, principal: remoteManagerServePrincipal(owner, instanceId) }) });

  console.log("A. a start repeated after a lost answer");
  {
    const { parent, first, answer, uid } = await lost();
    const origin = row(first.actor)?.originalDelegation?.occurrence;
    check("control: the first start is enrolled, and its grant records the start it came from",
      uid !== undefined && row(first.actor)?.lifecycleUid === uid && origin?.kind === "issued-spawn" && origin.subject === first.subject && await handoffsOf(first) === 4, answer);
    const second = await rig.start(parent, { actor: first.actor }), before = await records();
    const again = await enroll(under(second, first));
    check("the same enrollment under a start of its own is answered at the same lifecycle", uid !== undefined && again.uid === uid, again);
    check("the host's ledger and its handoff store are the same byte for byte", await records() === before && await handoffsOf(second) === 0);
    const other = newActorToken().tokenHash, taken = await enroll(rig.requestFor("another", other, second.subject));
    check("that start then enrolls no second agent", taken.code === "permission-denied" && /taken by another enrollment/.test(taken.message) && row("another") === undefined, taken);
    check("and it answers the same enrollment again", (await enroll(under(second, first))).uid === uid);
    check("the first start still answers too", (await enroll(first.request)).uid === uid);
  }

  console.log("B. what stays refused");
  {
    const { parent, first, uid } = await lost();
    const next = () => rig.start(parent, { actor: first.actor });
    const { spawn: _none, ...bare } = under(await next(), first);
    await refused("a repeat that names no start", first.actor, bare, "conflict", HANDOFF);
    const used = await rig.start(parent);
    check("control: another start enrolls its own agent", (await enroll(used.request)).uid !== undefined);
    await refused("a repeat under a start that enrolled another agent", first.actor, under(used, first), "conflict", HANDOFF);
    await refused("a repeat under a start of another agent with the same rights", first.actor, under(await rig.start(rig.parent(), { actor: first.actor }), first), "conflict", HANDOFF);
    const begun = await next();
    await authorizeChildHandoff(rig.handoffs, space, begun.subject, { another: "child" }, async () => false);
    check("control: a handoff that never finished is on record", await handoffsOf(begun) === 1);
    await refused("a repeat under a start with an unfinished handoff", first.actor, under(begun, first), "conflict", HANDOFF);
    const target = first.request.target;
    await refused("the first start with another role", first.actor, { ...first.request, target: { ...target, role: "other" } }, "conflict", HANDOFF);
    await refused("the first start with other capabilities", first.actor, { ...first.request, target: { ...target, capabilities: [] } }, "conflict", HANDOFF);
    await refused("the first start with less to post to", first.actor, { ...first.request, target: { ...target, allowPublish: ["general"] } }, "conflict", HANDOFF);
    await refused("the first start from another life of the Manager", first.actor,
      { ...rig.requestFor(first.actor, first.tokenHash, first.subject, target, { managerLifecycleUid: mintLifecycleUid() }) }, "conflict", HANDOFF);
    await refused("the first start as a workflow run's", first.actor, { ...first.request, spawn: { served: first.subject, runId: `run-${mintLifecycleUid()}` } }, "permission-denied", NOT_THE_RUNS);
    const grant = JSON.stringify(row(first.actor)), secret = await enroll((await next()).request);
    check("a start with another secret is refused while the agent holds its grant", secret.code === "conflict" && /is enrolled at lifecycle/.test(secret.message) && JSON.stringify(row(first.actor)) === grant, secret);
    const elsewhere = mintLifecycleUid(), own = await rig.start(parent, { actor: first.actor, instanceId: elsewhere }), gate = gateOf(rig.owner, elsewhere);
    await refused("a repeat by another Manager that knows the digest", first.actor,
      rig.requestFor(first.actor, first.tokenHash, own.subject, target, { instanceId: elsewhere }), "conflict", /under another custody/, gate);
    const unread = new Proxy(rig.handoffs, { get: (kv, member) => {
      if (member === "get") return async () => { throw new Error("the store did not answer"); };
      const value = Reflect.get(kv, member, kv) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(kv) : value;
    } }) as KV;
    await refused("a repeat while the handoffs cannot be read", first.actor, under(await next(), first), "unavailable", /could not be read, so nothing was changed; try again/, { parentHandoffKv: unread });
    // The host sees the starts of every Manager and every owner. A start that is not this Manager's stays free for its own agent.
    const other = `u_${"w".repeat(26)}`, naming = (s: Started): Request => ({ ...first.request, spawn: { served: s.subject } });
    const sibling = await rig.start(parent, { instanceId: elsewhere });
    await refused("a repeat under a start that another Manager serves", first.actor, naming(sibling), "permission-denied", NOT_SERVED);
    const siblings = await enroll(sibling.request, gate);
    check("that start then enrolls its own agent", siblings.uid !== undefined && row(sibling.actor)?.lifecycleUid === siblings.uid, siblings);
    const stranger = await rig.start(rig.parent({ owner: other }));
    await refused("a repeat under a start of another owner", first.actor, naming(stranger), "permission-denied", NOT_OWNED);
    const strangers = await enroll(stranger.request, gateOf(other, INSTANCE), other);
    check("that start then enrolls its own agent, for its own owner", strangers.uid !== undefined && findManagedActor(dir, other, stranger.actor)?.lifecycleUid === strangers.uid, strangers);
    const foreign = await rig.start(rig.parent({ owner: other }));
    await refused("a first enrollment under a start of another owner", "newcomer", rig.requestFor("newcomer", newActorToken().tokenHash, foreign.subject), "permission-denied", NOT_OWNED);
    const foreigners = await enroll(foreign.request, gateOf(other, INSTANCE), other);
    check("and it leaves that start to its own agent too", foreigners.uid !== undefined && row("newcomer") === undefined, foreigners);
    // Live rights admit a start on the dedicated ingress. A repeat reads none, so it can't use such a start.
    const admitted: Parameters<Rig["enroll"]>[1] = { liveAdmission: async (_command, subject) => {
      const asked = parseEpSubject(subject);
      if (asked?.plane !== "request") throw new Error(`${subject} is no request`);
      return { caller: asked.caller, request: {} as never, recheck: async () => {}, claim: async () => {} };
    } };
    const dedicated = await rig.start(parent, { dedicated: true });
    await refused("a repeat under a new start on the dedicated ingress", first.actor, naming(dedicated), "conflict", HANDOFF, admitted);
    const dedicateds = await enroll(dedicated.request, admitted), more = await enroll(rig.requestFor("twice", newActorToken().tokenHash, dedicated.subject), admitted);
    check("that start then enrolls its own agent, once", dedicateds.uid !== undefined && row(dedicated.actor)?.lifecycleUid === dedicateds.uid && more.code === "conflict" && row("twice") === undefined, { dedicateds, more });
    check("after all that the repeated start is still answered", (await enroll(under(await next(), first))).uid === uid);
  }

  console.log("C. rights taken away since the first answer");
  {
    const host = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), channels: [], consume: false, registerPresence: false,
      watchPresence: false, card: { name: "host", role: "provisioner", kind: "endpoint" } });
    await host.start();
    closers.push(() => host.stop());
    const reads = async (actor: string, uid: string) => JSON.stringify(await host.aclForOwner(principalKey(rig.owner, actor).key, uid));
    const cut = (first: Started, uid: string, restriction: Parameters<typeof narrowManagedActor>[3]) =>
      narrowManagedActor(dir, { owner: rig.owner, actor: first.actor, lifecycleUid: uid }, row(first.actor)!, restriction);

    const post = await lost();
    check("control: the first answer may post to both channels", JSON.stringify(post.answer.material?.allowPublish) === JSON.stringify(["general", "chan.a"]), post.answer);
    cut(post.first, post.uid!, { allowPublish: ["general"] });
    const next = await rig.start(post.parent, { actor: post.first.actor }), before = await records(), again = await enroll(under(next, post.first));
    check("a channel the agent may no longer post to is not in the repeated answer, and stays out of its grant",
      again.uid === post.uid && JSON.stringify(again.material?.allowPublish) === JSON.stringify(["general"]) && await records() === before, again);

    const read = await lost(), had = await reads(read.first.actor, read.uid!);
    check("control: the broker's read record has both channels", had.includes("general") && had.includes("chan.a"), had);
    await host.commitAcl(principalKey(rig.owner, read.first.actor).key, read.uid!, ["general"]);
    cut(read.first, read.uid!, { allowSubscribe: ["general"] });
    await refused("a repeat after a channel was taken from what the agent reads", read.first.actor, under(await rig.start(read.parent, { actor: read.first.actor }), read.first), "conflict", /and this retry reads/);
    const left = await reads(read.first.actor, read.uid!);
    check("and the broker's read record does not get it back", left.includes("general") && !left.includes("chan.a"), left);

    const starter = rig.parent(), held = await lost(starter), after = await rig.start(starter, { actor: held.first.actor });
    grantActor(dir, { owner: rig.owner, actor: starter.actor, lifecycleUid: starter.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: ["general"], allowPublish: ["general"] });
    await refused("a repeat after its starter lost a channel", held.first.actor, under(after, held.first), "Error", /would exceed its spawner's grant/);
    const gone = rig.parent(), orphan = await lost(gone), late = await rig.start(gone, { actor: orphan.first.actor });
    grantActor(dir, { owner: rig.owner, actor: gone.actor, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
    await refused("a repeat after its starter was granted anew", orphan.first.actor, under(late, orphan.first), "permission-denied", /no longer names the original parent grant/);
  }

  console.log("D. a workflow run's helper");
  {
    const starter = rig.parent(), run = rig.admitRun(starter), first = rig.startRun(run), answer = await enroll(first.request);
    check("control: the run's helper is enrolled, and its grant records the run",
      answer.uid !== undefined && row(first.actor)?.originalDelegation?.occurrence.kind === "run-admission", answer);
    const next = (admission = run) => under(rig.startRun(admission, { actor: first.actor }), first), before = await records();
    const again = await enroll(next());
    check("the run's own next start of that helper is answered at the same lifecycle, and nothing is recorded", answer.uid !== undefined && again.uid === answer.uid && await records() === before, again);
    const person = await lost(starter);
    await refused("a repeat under a start that a person made", first.actor, under(await rig.start(starter, { actor: first.actor }), first), "conflict", HANDOFF);
    const theirs = await rig.start(starter);
    await refused("a repeat that calls a person's start the run's", first.actor, { ...first.request, spawn: { served: theirs.subject, runId: run.runId } }, "permission-denied", NOT_THE_RUNS);
    const own = await enroll(theirs.request);
    check("that start then enrolls the person's agent", own.uid !== undefined && row(theirs.actor)?.lifecycleUid === own.uid, own);
    await refused("a repeat under another run's start", first.actor, next(rig.admitRun(starter)), "conflict", HANDOFF);
    await refused("a person's start repeated under a run's start", person.first.actor, under(rig.startRun(run, { actor: person.first.actor }), person.first), "conflict", HANDOFF);
    await refused("a repeat of a run the host has no admission for", first.actor, next(), "conflict", HANDOFF, { readRunStarterAdmission: async () => undefined });
    await refused("a repeat of a run that was admitted anew", first.actor, next(), "conflict", HANDOFF, { readRunStarterAdmission: async () => ({ ...run, admittedAt: run.admittedAt + 1 }) });
    await refused("a repeat while the run cannot be read", first.actor, next(), "unavailable", /could not be read/, { readRunStarterAdmission: async () => { throw new Error("no answer"); } });
  }
} catch (e) {
  check("the suite ran to its end", false, e instanceof Error ? e.stack : e);
} finally {
  for (const close of closers.reverse()) await close().catch(() => {});
  broker.kill("SIGKILL");
  releaseBroker();
  rmSync(tmp, { recursive: true, force: true });
}
finish();
process.exit();
