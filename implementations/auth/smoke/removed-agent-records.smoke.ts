/**
 * What a host records about a removed agent and answers to it at the exchange (SPEC §10, "Removed agent"),
 * against a real broker and the stock auth service.
 *
 *   off      nothing is recorded, and every refusal is the uniform one
 *   on       only the caller that still holds the removed agent's secret is told, and a living agent signs in
 *   failure  a record that can't be written, read or deleted
 *   time     a record that is due, or that a wrong clock dated ahead, counts as absent
 *   erase    one owner, and the whole space
 *   budget   both answers spend the refused-exchange budget
 *
 * Run: pnpm smoke:removed-agent-records:auth  (needs nats-server on PATH, and not as root: it takes rights off a folder)
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { exportJWK, generateKeyPair } from "jose";
import { mintCreds, mintLifecycleUid, newIdentity, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, eraseRemovedAgents, grantActor, grantManagedActor, loadOwnerSecret, newActorToken, revokeManagedActor, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { findManagedActor, rollbackManagedActorIf } from "../src/ledger.js";
import { openRemovedAgents, recordRemovedAgent, removedAgentAnswer } from "../src/removed-agents.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

if (process.getuid?.() === 0) throw new Error("removed-agent-records: run it as an ordinary user, since root ignores a folder's rights");
const { check, finish } = createSuite();
const HOUR = 3_600_000, DAY = 24 * HOUR;
const UNIFORM = JSON.stringify({ status: 401, body: { error: "agent exchange refused: unknown agent or wrong secret - if this agent should exist, respawn it (`cotal spawn`) to rotate its grant" } });
/** Everything the service and the ledger log in this process. */
const lines: string[] = [];
const stderr = console.error;
console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };

const fx = await startHostedAuthFixture("records", 1);
const a = fx.accounts[0]!, folder = join(a.stateDir, "removed-agents");
let service: AuthServiceHandle | undefined;
const { publicKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "records-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${issuer}/api/auth`, issuer, audience: issuer, jwksUri: `${issuer}/jwks` }), { mode: 0o600 });
  const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
  const [owner, other] = ["person", "somebody-else"].map((sub) => deriveOwnerForIdpSubject(ownerSecret, issuer, sub)) as [string, string];
  const channels = { allowSubscribe: ["general"], allowPublish: ["general"] }, custody = { kind: "foreground" } as const;
  for (const o of [owner, other]) grantActor(a.stateDir, { owner: o, actor: "cli", scope: [], ...channels });

  const start = async (removedAgentAnswers?: boolean) => {
    await service?.close();
    service = await startAuthService({
      context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir,
      store: a.store, storeIdentity: a.store.identity, log: (line) => { lines.push(line); }, removedAgentAnswers,
    });
  };
  type Agent = { owner: string; actor: string; actorToken: string; digest: string; lifecycleUid: string; file: string };
  const agents: Agent[] = [];
  const grant = (actor: string, of = owner): Agent => {
    const { actorToken, tokenHash } = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(a.stateDir, { custody, owner: of, actor, scope: [], ...channels, parent: `${of}.cli`, tokenHash, lifecycleUid });
    const agent = { owner: of, actor, actorToken, digest: tokenHash, lifecycleUid, file: join(folder, `${tokenHash}.json`) };
    agents.push(agent);
    return agent;
  };
  const remove = (agent: Agent) => revokeManagedActor(a.stateDir, agent.owner, agent.actor);
  const removed = (actor: string, of = owner): Agent => { const agent = grant(actor, of); remove(agent); return agent; };
  const exchange = async (agent: Agent, as: Partial<Pick<Agent, "owner" | "actor" | "actorToken">> = {}) => {
    const { owner: o, actor, actorToken } = { ...agent, ...as };
    const res = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify({ owner: o, actor, actorToken }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  type Answer = Awaited<ReturnType<typeof exchange>>;
  const uniform = (r: Answer) => JSON.stringify(r) === UNIFORM;
  const told = (r: Answer, agent: Agent) => r.status === 401 && r.body.code === "AGENT_REMOVED" && r.body.lifecycleUid === agent.lifecycleUid
    && Object.keys(r.body).sort().join(",") === "code,error,lifecycleUid,removedAt" && r.body.removedAt === JSON.parse(readFileSync(agent.file, "utf8")).removedAt;
  const unknown = (r: Answer) => r.status === 503 && r.body.code === "AGENT_STATE_UNAVAILABLE" && Object.keys(r.body).sort().join(",") === "code,error";
  const signedIn = (r: Answer) => r.status === 200 && typeof r.body.token === "string";
  const date = (agent: Agent, at: number) => writeFileSync(agent.file, JSON.stringify({ ...JSON.parse(readFileSync(agent.file, "utf8")), removedAt: new Date(at).toISOString() }));

  // ---- off ----
  await start();
  const before = removed("before");
  let r = await exchange(before);
  check("off: a removal is not recorded, and the removed agent gets the uniform refusal", !existsSync(folder) && uniform(r), r);

  // ---- on ----
  await start(true);
  r = await exchange(before);
  check("on: an agent removed before that gets the uniform refusal, since nothing was recorded", uniform(r), r);
  const living = grant("living"), gone = grant("gone");
  r = await exchange(gone);
  check("on: an agent signs in while its grant stands", signedIn(r), r);
  const from = Date.now();
  remove(gone);
  r = await exchange(gone);
  const at = Date.parse(String(r.body.removedAt));
  check("on: once removed, it is told so with its own lifecycle and the time", told(r, gone) && at >= from && at <= Date.now(), r);
  const others = await Promise.all([
    exchange(living, { actorToken: "a-wrong-secret" }), exchange(gone, { actor: "nobody" }), exchange(gone, { actorToken: "a-wrong-secret" }),
    exchange(gone, { actor: "living" }), exchange(gone, { owner: other }), exchange(living, { actor: "gone" }),
  ]);
  check("on: a wrong secret, an unknown name, and the secret under another name or owner all get the one uniform refusal", others.every(uniform), others);
  const text = readFileSync(gone.file, "utf8");
  check("on: the record is private, is named by the secret's digest and does not hold the secret",
    (statSync(gone.file).mode & 0o777) === 0o600 && !text.includes(gone.actorToken) && Object.keys(JSON.parse(text)).sort().join(",") === "actor,lifecycleUid,owner,removedAt,v", text);
  const earlier = removed("reused"), successor = grant("reused");
  const pair = [await exchange(successor), await exchange(earlier)] as const;
  check("on: a new agent under the name signs in, and the old secret still names the old agent's removal", signedIn(pair[0]) && told(pair[1], earlier), pair);
  const undone = grant("undone");
  rollbackManagedActorIf(a.stateDir, owner, "undone", { lifecycleUid: undone.lifecycleUid, custody });
  r = await exchange(undone);
  check("on: a start that was undone is not recorded as a removal", !existsSync(undone.file) && uniform(r), r);

  // ---- failure ----
  chmodSync(folder, 0o500);
  const unwritten = grant("unwritten"), revoked = remove(unwritten);
  chmodSync(folder, 0o700);
  r = await exchange(unwritten);
  check("failure: a record that can't be written keeps no grant, and the answer is the uniform one",
    revoked && findManagedActor(a.stateDir, owner, "unwritten") === undefined && !existsSync(unwritten.file) && uniform(r), r);
  check("failure: that is logged", lines.some((l) => l.includes("the removal of an agent could not be recorded (EACCES)")), lines);
  const damaged = removed("damaged");
  writeFileSync(damaged.file, "{");
  const [d1, d2, d3] = [await exchange(damaged), await exchange(gone), await exchange(living)];
  check("failure: a damaged record says that it can't be checked now, to its own agent only", unknown(d1) && told(d2, gone) && signedIn(d3), { d1, d2, d3: d3.status });
  chmodSync(folder, 0);
  const [f1, f2, f3] = [await exchange(gone), await exchange(living, { actorToken: "a-wrong-secret" }), await exchange(living)];
  chmodSync(folder, 0o700);
  check("failure: with the folder unreadable every caller without a live grant is told that, and a living agent signs in",
    unknown(f1) && JSON.stringify(f1) === JSON.stringify(f2) && signedIn(f3), { f1, f2, f3: f3.status });

  // ---- time ----
  await start(true); // A new minute's budget.
  const due = removed("due"), ahead = removed("ahead"), dueDamaged = removed("due_damaged"), stuck = removed("stuck"), recent = removed("recent");
  date(due, Date.now() - 29 * DAY);
  date(ahead, Date.now() + HOUR);
  date(recent, Date.now() - 29 * DAY + HOUR);
  const monthAgo = new Date(Date.now() - 30 * DAY), locked = join(stuck.file, "locked");
  writeFileSync(dueDamaged.file, "{");
  // The service gives the folder its rights back, so what it can't delete is a folder without them inside.
  rmSync(stuck.file);
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "x"), "");
  chmodSync(locked, 0o500);
  for (const x of [dueDamaged, stuck]) utimesSync(x.file, monthAgo, monthAgo);
  const absent = [due, ahead, dueDamaged, stuck];
  let answers = await Promise.all(absent.map((x) => exchange(x)));
  r = await exchange(recent);
  check("time: a record that is due, one dated ahead of the clock and damaged ones that are due count as absent, a younger one does not", answers.every(uniform) && told(r, recent), { answers, r });
  await start(true);
  answers = await Promise.all(absent.map((x) => exchange(x)));
  r = await exchange(recent);
  check("time: the next start deletes them, keeps the younger one, and logs the one it can't delete, which stays absent",
    absent.map((x) => existsSync(x.file)).join() === "false,false,false,true" && answers.every(uniform) && told(r, recent)
      && lines.some((l) => l.includes("the records of removed agents could not be kept up (EACCES)")), { answers, r });
  chmodSync(locked, 0o700);

  const alone = mkdtempSync(join(tmpdir(), "removed-agents-"));
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  try {
    const stop = openRemovedAgents(alone, true, (l) => lines.push(l)), secret = newActorToken();
    const caller = { owner, actor: "aged", digest: secret.tokenHash }, file = join(alone, "removed-agents", `${secret.tokenHash}.json`);
    recordRemovedAgent(alone, { owner, actor: "aged", lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash });
    let hours = 0, last = 0;
    for (; existsSync(file) && hours < 40 * 24; hours++) { if (removedAgentAnswer(alone, caller)?.status === 401) last = hours; mock.timers.tick(HOUR); }
    check("time: a service that keeps running answers for 29 days and has deleted the record by day 30", last === 29 * 24 - 1 && hours >= 29 * 24 && hours <= 30 * 24, { last, hours });
    stop();
    recordRemovedAgent(alone, { owner, actor: "aged", lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash });
    mock.timers.tick(40 * DAY);
    check("time: a stopped service deletes nothing, and the record that is due still counts as absent", existsSync(file) && removedAgentAnswer(alone, caller) === undefined);
  } finally { mock.timers.reset(); rmSync(alone, { recursive: true, force: true }); }

  // ---- erase ----
  const theirs = removed("theirs", other), mine = removed("mine"), broken = removed("broken");
  writeFileSync(broken.file, "{");
  chmodSync(folder, 0o500);
  let refused = "";
  try { eraseRemovedAgents(a.stateDir, { owner }); } catch (e) { refused = (e as Error).message; }
  chmodSync(folder, 0o700);
  check("erase: a record that can't be deleted makes it throw", refused === "a record of a removed agent could not be deleted (EACCES)" && existsSync(mine.file), refused);
  eraseRemovedAgents(a.stateDir, { owner });
  const left = [await exchange(mine), await exchange(broken), await exchange(theirs)];
  check("erase: one owner's records and the unreadable one are gone, another owner's stays",
    readdirSync(folder).filter((name) => name !== "on").join() === `${theirs.digest}.json` && uniform(left[0]!) && uniform(left[1]!) && told(left[2]!, theirs), left);
  eraseRemovedAgents(a.stateDir, "space");
  check("erase: a space's records go with their folder", !existsSync(folder));

  // ---- budget ----
  await start(true);
  const counted = removed("counted");
  let same = 0;
  for (let i = 0; i < 30; i++) if (told(await exchange(counted), counted)) same++;
  let over = await exchange(counted);
  check("budget: thirty answers of a removal spend it, and the next one is 429 without a word about the agent", same === 30 && over.status === 429 && Object.keys(over.body).join() === "error", { same, over });
  await start(true);
  writeFileSync(counted.file, "{");
  same = 0;
  for (let i = 0; i < 30; i++) if (unknown(await exchange(counted))) same++;
  over = await exchange(counted);
  r = await exchange(living);
  check("budget: thirty answers that it can't be checked spend it too, and a living agent still signs in", same === 30 && over.status === 429 && signedIn(r), { same, over, living: r.status });

  // ---- off again ----
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "x"), "");
  chmodSync(locked, 0o500);
  await start();
  const beside = removed("beside");
  r = await exchange(beside);
  check("off again: where an old record can't be deleted, that is logged and nothing new is recorded",
    existsSync(stuck.file) && !existsSync(beside.file) && uniform(r) && lines.some((l) => l.includes("the records of removed agents could not be deleted (EACCES)")), r);
  chmodSync(locked, 0o700);
  await start();
  r = await exchange(theirs);
  const later = removed("later");
  check("off again: a start without the option deletes the records, and nothing new is recorded", !existsSync(folder) && uniform(r) && uniform(await exchange(later)), r);
  const off = mkdtempSync(join(tmpdir(), "removed-agents-")), kept = join(off, "removed-agents", "kept");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "x"), "");
  chmodSync(kept, 0o500);
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const stop = openRemovedAgents(off, false, (l) => lines.push(l)), first = existsSync(kept);
    chmodSync(kept, 0o700);
    mock.timers.tick(12 * HOUR);
    check("off again: what could not be deleted is tried again after 12 hours", first && !existsSync(join(off, "removed-agents")));
    // A switch that could not be deleted is still there.
    const secret = newActorToken(), row = { owner, actor: "switched", lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash };
    const inOff = () => readdirSync(join(off, "removed-agents")).sort().join();
    mkdirSync(join(off, "removed-agents"));
    writeFileSync(join(off, "removed-agents", "on"), "");
    recordRemovedAgent(off, row);
    const still = inOff();
    openRemovedAgents(off, true, (l) => lines.push(l))();
    recordRemovedAgent(off, row);
    check("off again: a switch that can't be deleted turns nothing on, until a service is started with the option", still === "on" && inOff() === [`${secret.tokenHash}.json`, "on"].sort().join(), { still, now: inOff().length });
    stop();
  } finally { mock.timers.reset(); rmSync(off, { recursive: true, force: true }); }
  const leaked = lines.filter((l) => agents.some((x) => l.includes(x.actorToken) || l.includes(x.digest)));
  check("no log line holds a secret or its digest", lines.length > 0 && leaked.length === 0, leaked.length);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? String(e)}`, false);
} finally {
  console.error = stderr;
  if (existsSync(folder)) chmodSync(folder, 0o700);
  await service?.close().catch(() => {});
  idp.close();
  await fx.close();
}
finish();
