/**
 * An agent started from a file is listed by its name. The manager and its start are the shipped ones; the host
 * only records the enrollment it is sent and refuses it. Run with: pnpm smoke:agent-file-label
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnrollmentLabel, EpEnvelopeError, mintLifecycleUid, patternInAllow, principalKey, registry, type Connector, type RemoteManagedAgentEnrollmentRequest } from "@cotal-ai/core";
import { credentialFailure, recordMesh } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { resolveSeatChannels } from "../src/starter-channel-access.js";

const root = mkdtempSync(join(tmpdir(), "agent-file-label-")), agents = join(root, ".cotal", "agents"), outside = join(root, "elsewhere");
for (const dir of [agents, outside]) mkdirSync(dir, { recursive: true });
const persona = (path: string, name: string) => writeFileSync(path, `---\nname: ${name}\nsubscribe: [general]\nallowSubscribe: [general]\n---\nbody\n`);
persona(join(outside, "notes.md"), "ada");
persona(join(agents, "critic.md"), "socrates");
persona(join(agents, "review.md.md"), "grace");

const connector: Connector = { kind: "connector", name: "label-smoke", requires: ["node"], buildLaunch: () => ({ command: "true", args: [], env: {} }) };
registry.register(connector);
let exchangeFailure: Error | undefined;
let adminFailure: Error | undefined;
registry.register({ kind: "auth-provider", name: "label-smoke", agentBearerCommand: "bearer",
  actorGrant: async () => ({ scope: ["run"], allowSubscribe: ["general", "newly_granted"], allowPublish: ["general", "newly_granted"] }),
  userCredentials: async () => { throw exchangeFailure ?? new Error("unexpected interactive exchange"); },
} as never);
const owner = "u_smokeownersmokeownersmokeo";
const agentBearerExchangeUrl = "http://127.0.0.1:12345";
type Sent = { target: RemoteManagedAgentEnrollmentRequest["target"]; requestId?: string };
const sent: Sent[] = [];
const manager = new Manager({ space: "labels", runtime: "pty", workspaceRoot: root });
const inner = manager as unknown as { userMode: boolean; managerInstanceId: string; ep: unknown; runtime: unknown; config: { remoteAuthority?: unknown } };
Object.assign(inner, { userMode: true, managerInstanceId: mintLifecycleUid(),
  runtime: { kind: "pty", supportsWorkClosure: true, spawn: () => { throw new Error("no seat may start"); } },
  ep: { ref: () => ({ id: `${owner}.manager` }), on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {}, getRoster: () => [] } });
inner.config.remoteAuthority = { owner, agentBearerExchangeUrl, lifecycleUid: mintLifecycleUid(), authorizeAdmin: async () => { if (adminFailure) throw adminFailure; return false; }, enrollManagedAgent: async (request: Sent) => {
  sent.push(structuredClone(request));
  if ([...(request.target.allowSubscribe ?? []), ...(request.target.allowPublish ?? [])].some(ch => !patternInAllow(["general"], ch)))
    throw new EpEnvelopeError("permission-denied", "fixture parent grant refused a channel outside general", undefined, "not-executed");
  throw new EpEnvelopeError("unavailable", "the smoke host enrolls nobody", undefined, "not-executed");
} };
const start = (name: string, config?: string) => manager.startAgent({ name, agent: "label-smoke", events: false, ...(config !== undefined ? { config } : {}) }, principalKey(owner, "cli").key);

let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { cells++; console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
try {
  const file = join(outside, "notes.md");
  const byPath = await start(file, file);
  assert.equal(sent.length, 1, JSON.stringify(byPath));
  check("an agent started from a file is enrolled under its name", sent[0]!.target.actor === "ada" && sent[0]!.target.label === "ada", sent[0]);
  check("and the enrollment names the agent only", !/elsewhere|notes/.test(JSON.stringify(sent[0])), sent[0]);
  const labelled = async (name: string, config?: string) => { sent.length = 0; await start(name, config); return `${sent[0]?.target.actor} ${sent[0]?.target.label}`; };
  // The file that was read decides, however the start is named.
  const cases = { "a file under another name": [await labelled("helper", file), "ada ada"], "a catalog persona": [await labelled("critic"), "socrates critic"],
    "a catalog persona whose own name ends in .md": [await labelled("review.md"), "grace review.md"], "a catalog persona under a name like a file's": [await labelled("notes.md", "critic"), "socrates critic"],
    "a catalog persona given by its path": [await labelled("helper", join(agents, "critic.md")), "socrates critic"], "a catalog persona with an empty config": [await labelled("critic", ""), "socrates critic"] };
  for (const [name, [got, wanted]] of Object.entries(cases)) check(`${name} is enrolled as ${wanted}`, got === wanted, got);
  // The foreground start reads the same two sources: a file, and a catalog entry.
  check("a file and a catalog entry of one name are told apart", agentEnrollmentLabel(root, join(root, "review.md"), "grace") === "grace"
    && agentEnrollmentLabel(root, join(agents, "review.md.md"), "grace") === "review.md", root);
  // The same catalog folder, written another way or reached through a link.
  const cwd = process.cwd(), linked = join(root, "linked");
  symlinkSync(root, linked, "junction");
  process.chdir(root);
  const spellings = { "a dot": [root, `${agents}/./critic.md`], "two slashes": [root, `${root}//.cotal/agents/critic.md`], "a way back": [root, `${agents}/../agents/critic.md`],
    "a relative root": [".", join(".cotal", "agents", "critic.md")], "a relative root and a full path": [".", join(agents, "critic.md")],
    "a linked root": [linked, join(agents, "critic.md")], "a link in the path": [root, join(linked, ".cotal", "agents", "critic.md")] };
  const read = Object.fromEntries(Object.entries(spellings).map(([name, [from, path]]) => [name, agentEnrollmentLabel(from!, path!, "socrates")]));
  process.chdir(join(linked, ".cotal", "agents"));
  read["the bare name, from inside the linked catalog"] = agentEnrollmentLabel(root, "critic.md", "socrates");
  process.chdir(root);
  const outsiders = [join(outside, "critic.md"), join("elsewhere", "critic.md"), join(linked, "elsewhere", "critic.md")].flatMap((path) => [root, ".", linked].map((from) => agentEnrollmentLabel(from, path, "ada")));
  process.chdir(cwd);
  check("a catalog persona is found however its path is written", Object.values(read).every((label) => label === "critic"), read);
  check("a file of the same name outside the catalog never is", outsiders.every((label) => label === "ada"), outsiders);
  symlinkSync(join(outside, "notes.md"), join(agents, "pointer.md"));
  check("a link in the catalog is an entry of it, wherever it points", await labelled("pointer") === "ada pointer", sent[0]);
  check("a catalog persona given by a path with a dot is enrolled as socrates critic", await labelled("helper", `${agents}/./critic.md`) === "socrates critic", sent[0]);
  // Windows drops `no-such-folder/..` before it opens a path, so there that path is the catalog file.
  const missing = join(root, "no-such-root");
  check("a folder that isn't there is not the catalog", agentEnrollmentLabel(missing, join(missing, ".cotal", "agents", "critic.md"), "ada") === "ada", missing);
  const others = [join(agents, "sub", "critic.md"), ...(process.platform === "win32" ? [] : [`${agents}/no-such-folder/../critic.md`]), join(root, ".cotal", "critic.md"), join(agents, "critic"), join(agents, ".md"), join(agents, "   .md")].map((path) => agentEnrollmentLabel(root, path, "ada"));
  check("a file that is no catalog entry never names the agent", others.every((label) => label === "ada"), others);
  writeFileSync(join(agents, "starter.md"), "---\nname: starter\nsubscribe: []\nchannelAccess: starter\n---\n");
  writeFileSync(join(agents, "empty.md"), "---\nname: empty\n---\n");
  sent.length = 0;
  const noReport = await start("starter");
  check("a hosted launch without the starter's channel report refuses before enrolling", sent.length === 0 && noReport.error?.includes("could not read the starter's channel grant") === true, noReport);
  await start("empty");
  check("the Manager's channel-less custom file still enrolls no read or post for a CLI caller", sent[0]?.target.allowSubscribe?.length === 0 && sent[0]?.target.allowPublish === undefined, sent[0]);
  const peer = { owner, actor: "peer", uid: mintLifecycleUid() };
  await manager.startAgent({ name: "starter", agent: "label-smoke", events: false, served: "fixture served spawn",
    callerAcl: { allowSubscribe: ["general"], allowPublish: [] } }, principalKey(owner, peer.actor).key, undefined, peer);
  check("the hosted enrollment receives explicit channel lists, including an empty report and empty joins", JSON.stringify([sent[1]?.target.subscribe, sent[1]?.target.allowSubscribe, sent[1]?.target.allowPublish]) === '[[],["general"],[]]', sent[1]);
  const wider = await manager.startAgent({ name: "starter", agent: "label-smoke", events: false, served: "fixture served spawn",
    callerAcl: { allowSubscribe: [">"], allowPublish: [] } }, principalKey(owner, peer.actor).key, undefined, peer);
  check("a caller report cannot overrule the hosted parent's refusal", wider.code === "permission-denied" && wider.error?.includes("fixture parent grant refused") === true, wider);
  const runChannels = (delegated: boolean) => resolveSeatChannels({ name: "starter", subscribe: [], channelAccess: "starter" }, { name: "starter" }, {
    userMode: true, root, space: "labels", bound: { kind: "exempt" }, pluginChannelsEnabled: false, adminReach: async () => false,
    admission: {
      version: 1, space: "labels", endpoint: "manager", runId: "run", instanceId: mintLifecycleUid(), caller: peer,
      ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
      provenance: { kind: "operator", by: `${owner}.cli`, reason: "fixture" }, admittedAt: Date.now(),
      ...(delegated ? { delegation: { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] } } : {}),
    },
  });
  const run = await runChannels(true);
  check("a run cannot inherit a channel added after its admission", JSON.stringify([run.subscribe, run.allowSubscribe, run.allowPublish]) === '[[],["general"],["general"]]', run);
  const legacyRun = await runChannels(false);
  check("a run admitted without delegation inherits no channels", JSON.stringify([legacyRun.subscribe, legacyRun.allowSubscribe, legacyRun.allowPublish]) === '[[],[],[]]', legacyRun);

  const savedHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = root;
  try {
    recordMesh({ space: "labels", server: "nats://127.0.0.1:12346", root, mode: "user", tlsRequired: false, ts: new Date().toISOString(), userAuth: {
      provider: "label-smoke", remote: true, idp: { url: agentBearerExchangeUrl, issuer: agentBearerExchangeUrl, audience: agentBearerExchangeUrl },
      endpoints: { url: agentBearerExchangeUrl },
    } });
    const human = { owner, actor: "cli", uid: mintLifecycleUid() };
    const count = sent.length;
    for (const [failure, code, remedy] of [
      [credentialFailure("signed-out", "the Manager's login expired", "sign in again with cotal login"), "unauthenticated", "sign in again with cotal login"],
      [credentialFailure("session-rejected", "the cached session was rejected; run cotal login"), "unauthenticated", "run cotal login"],
      [credentialFailure("rate-limited", "the starter hit its connect limit", "only actor cli is limited", { retryAfterSeconds: 7, limit: "actor" }), "unavailable", "Retry in 7s (only actor cli is limited)"],
      [Object.assign(credentialFailure("refused", "the exchange refused the starter without its limit"), { status: 429, retryAfterSeconds: 7 }), "unavailable", "Retry in 7s"],
      [Object.assign(new Error("the starter was limited"), { status: 429, retryAfterSeconds: true }), "unavailable", "Wait for the rate limit to clear, then retry"],
      [Object.assign(new Error("the starter was limited"), { status: 429, retryAfterSeconds: Infinity }), "unavailable", "Wait for the rate limit to clear, then retry"],
      [Object.assign(new Error("the identity provider is rate limited"), { status: 429, retryAfterSeconds: 0 }), "unavailable", "Wait for the rate limit to clear, then retry"],
      [credentialFailure("unavailable", "the host exchange did not answer", "restore the host connection and retry"), "unavailable", "restore the host connection and retry"],
    ] as const) {
      exchangeFailure = failure;
      const reply = await manager.startAgent({ name: "starter", agent: "label-smoke", events: false, served: "fixture served spawn" }, principalKey(owner, "cli").key, undefined, human);
      check(`a starter exchange failure keeps its refusal and remedy: ${failure.message}`, !reply.ok && reply.code === code
        && reply.outcome === "not-executed" && reply.error?.includes(remedy) === true && sent.length === count, reply);
      adminFailure = failure;
      const peerReply = await manager.startAgent({ name: "starter", agent: "label-smoke", events: false, served: "fixture served spawn",
        callerAcl: { allowSubscribe: ["general"], allowPublish: [] } }, principalKey(owner, peer.actor).key, undefined, peer);
      check(`a hosted peer's admin check keeps its refusal and remedy: ${failure.message}`, !peerReply.ok && peerReply.code === code
        && peerReply.outcome === "not-executed" && peerReply.error?.includes(remedy) === true && sent.length === count, peerReply);
    }
  } finally {
    if (savedHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = savedHome;
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
