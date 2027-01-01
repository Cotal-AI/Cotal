/**
 * What a signed-in account sees of this computer's agents, and its orders to stop one: this computer's own key and the proofs made with
 * it, the list that goes with the heartbeat, and Stop, which runs once or not at all.
 *
 * The account's host is a local server that checks each proof, and the Managers are stand-in processes. The polls, the key, the list
 * and the Stop route are the service's own.
 *
 * Run: pnpm smoke:daemon-account-restart (one of its suites)
 */
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { decodeProtectedHeader, EmbeddedJWK, jwtVerify } from "jose";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { requestAccountMachine, saveIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { computerProof, COMPUTER_KEY_RECORD } from "../daemon/computer-key.js";
import { accountRecordDir } from "../daemon/account-identity.js";

const OWNER = "owner";
if (process.argv[2] === "--make-key") {
  const [, , , home, issuer] = process.argv;
  process.once("message", () => { void computerProof(home!, { issuer: issuer!, sub: OWNER })("PUT", issuer!).then(proof => process.send!(decodeProtectedHeader(proof).jwk!.x!, () => process.exit(0))); });
  process.send!("ready");
  await new Promise(() => {});
}

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), "account-agents-"));
privateUserHome();
process.env.COTAL_HOME = join(root, "cotal");
mkdirSync(process.env.COTAL_HOME, { mode: 0o700 });
const { createAccountComputer } = await import("../daemon/account.js");
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { pollAccountComputer } = await import("../daemon/account-retry.js");
const { serviceAccountAgents } = await import("../daemon/account-agents.js");
const { createHostedManagers, hostedAgentActions } = await import("../daemon/manager.js");
const { hostedProcesses } = await import("../daemon/manager-hosted-ops.js");
const { processReport } = await import("../daemon/process-report.js");
const { createServiceConnections } = await import("../daemon/service.js");
const { AGENT_STOPS_RECORD, lastLook } = await import("../daemon/agent-stops.js");
const { check, finish } = createSuite();

type Body = Record<string, unknown> & { processes?: { completeness: string; items: Record<string, unknown>[] }; capabilities?: string[]; stopAcks?: { orderId: string; outcome: string }[] };
interface Seen { method: string; body?: Body; headers: IncomingMessage["headers"]; proof?: { good: boolean; id: string; key: string } }
const host: { echo: boolean; word?: string; wait: number; put?: unknown; get?: unknown; removed: boolean } = { echo: true, word: "enrolled", wait: 0, removed: false };
const seen: Seen[] = [], proofs = new Set<string>();
async function proofOf(req: IncomingMessage): Promise<Seen["proof"]> {
  const token = req.headers.dpop;
  if (typeof token !== "string") return undefined;
  const { payload, protectedHeader: { jwk } } = await jwtVerify(token, EmbeddedJWK, { typ: "dpop+jwt", algorithms: ["EdDSA"] }), id = payload.jti!, fresh = !proofs.has(id);
  proofs.add(id);
  return { id, key: jwk!.x!, good: fresh && payload.htm === req.method && payload.htu === `${issuer}${req.url}` && Number.isInteger(payload.iat) && Math.abs(Date.now() / 1_000 - payload.iat!) < 60 && Object.keys(jwk!).sort().join() === "crv,kty,x" };
}
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  void (async () => {
    let text = ""; for await (const chunk of req) text += String(chunk);
    const one: Seen = { method: req.method!, headers: req.headers, proof: await proofOf(req), ...(text ? { body: JSON.parse(text) as Body } : {}) }, id = req.url!.split("/")[4]!;
    seen.push(one);
    if (host.wait) await delay(host.wait);
    if (host.removed) { res.writeHead(401).end(JSON.stringify({ error: "computer-removed" })); return; }
    if (one.method === "GET") { res.end(JSON.stringify({ v: 1, machineId: id, revision: 1, bindingRevisions: {}, account: { idpUrl, issuer, sub: OWNER }, spaces: [], ...(host.get === undefined ? {} : { stopOrders: host.get }) })); return; }
    if (host.echo && req.headers["cotal-computer-assertion"] === "v1") {
      res.setHeader("Cotal-Computer-Assertion", "v1");
      if (one.proof && host.word) res.setHeader("Cotal-Computer-Key", host.word);
    }
    res.end(JSON.stringify({ v: 1, machine: { id, lastSeenAt: new Date().toISOString(), revision: 1 }, ...(host.put === undefined ? {} : { stopOrders: host.put }) }));
  })();
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${issuer}/api/auth`;
const puts = () => seen.filter(one => one.method === "PUT"), gets = () => seen.filter(one => one.method === "GET");
const until = async (test: () => boolean, ms: number) => { for (const end = performance.now() + ms; !test() && performance.now() < end;) await delay(20); return test(); };

// A Manager that answers from a file, and writes down each Stop that it gets.
const fixture = join(root, "manager.cjs");
writeFileSync(fixture, `const { appendFileSync, readFileSync } = require("node:fs");
const [, , file, stops] = process.argv;
process.on("message", ({ kind, attemptId, target }) => {
  const says = () => JSON.parse(readFileSync(file, "utf8")), { agents, ended, takingBack, wait = 0, stop } = says(), answer = { kind: kind + "-result", attemptId };
  if (kind === "machine-agents") setTimeout(() => process.send({ ...answer, ok: agents !== null, agents, ended, takingBack }), wait);
  if (kind !== "machine-agent-stop") return;
  appendFileSync(stops, JSON.stringify(target) + "\\n");
  if (stop === "lost") process.exit(0);
  const done = () => stop === "held" && !says().released ? setTimeout(done, 50) : process.send({ ...answer, ok: true, stopped: true });
  done();
});`);

const SPACE = "lab", SPACE_ID = "space-1", AWAY = "away", AWAY_ID = "space-2", startedAt = "2026-12-31T10:00:00.000Z";
const agent = (name: string, more = {}) => ({ name, id: `${OWNER}.${name}`, lifecycleUid: `uid_${name}`, application: "codex", model: "secret-model", cwd: "/secret/folder", startedAt, state: "running", ...more });
const children: ChildProcess[] = [];

/** One computer: its home with the sign-in, the Managers it hosts, and the service's polls. */
class Computer {
  readonly home: string;
  readonly lines: string[] = [];
  readonly live: Parameters<typeof hostedAgentActions>[1] & Map<string, unknown> = new Map();
  readonly machineId = crypto.randomUUID();
  /** This computer's own list of spaces can't be read. */
  unread = false;
  context = this.signIn();
  agents: ReturnType<typeof serviceAccountAgents>;
  constructor(readonly name: string) {
    this.home = join(root, name); mkdirSync(this.home, { mode: 0o700 });
    saveIdpSession(this.home, idpUrl, { token: "fixture-session", sub: OWNER, expiresAt: Date.now() / 1_000 + 3_600 });
    this.agents = this.service();
  }
  get account() { return signedInMachineAccounts(this.home)[0]!; }
  get records() { return accountRecordDir(this.home, this.account); }
  get keyFile() { return join(this.records, COMPUTER_KEY_RECORD); }
  signIn() { return { state: {}, keyUse: {}, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 } as unknown as Parameters<typeof pollAccountComputer>[8]; }
  /** What the service sets up at its start. */
  service() {
    const managers = { ...hostedAgentActions(this.home, this.live), processes: () => hostedProcesses(this.home, undefined, this.live, new Map()), status: () => ({}) };
    return serviceAccountAgents(this.home, managers as never, { custody: () => { if (this.unread) throw new Error("unreadable"); return new Map([[SPACE, SPACE_ID], [AWAY, AWAY_ID]]); } } as never, line => { this.lines.push(line); });
  }
  says(space: string, answer: object): void { writeFileSync(join(this.home, `${space}.json`), JSON.stringify(answer)); }
  /** Host a space whose Manager gives this answer. */
  hosts(space: string, answer: object): void {
    this.says(space, answer);
    const child = fork(fixture, [join(this.home, `${space}.json`), join(this.home, `${space}.stops`)], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    children.push(child);
    this.live.set(space, { view: { space, state: "answering", restarts: 0, instanceId: "manager-1" }, child, stopping: false, failures: 0 } as never);
  }
  stops(space = SPACE): Record<string, unknown>[] {
    try { return readFileSync(join(this.home, `${space}.stops`), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>); } catch { return []; }
  }
  /** One poll. It sends a heartbeat only when one is due. */
  async poll(): Promise<void> {
    const wrong = () => { throw new Error("the host answered"); };
    await pollAccountComputer(this.home, this.account, this.machineId, this.name, "test", undefined, undefined, { hostedManagers: () => [], managerStartFailures: () => [], apply: async () => {} } as never,
      this.context, new AbortController().signal, { beginRetry: wrong, requireSignIn: wrong, finishRetry: () => {}, log: line => { this.lines.push(line); } }, undefined, this.agents);
  }
  /** One poll with the heartbeat of the minute. */
  async beat(): Promise<Seen> { this.context.lastHeartbeat = 0; await this.poll(); return puts().at(-1)!; }
  /** The polls until the host has taken the key and the first list. */
  async enroll(): Promise<this> { for (let i = 0; i < 3; i++) await this.poll(); return this; }
  /** Poll as the service does until the host has the answer to this order. */
  async answer(orderId: string, ms = 5_000): Promise<string | undefined> {
    const said = () => puts().at(-1)?.body?.stopAcks?.find(ack => ack.orderId === orderId)?.outcome;
    for (const end = performance.now() + ms; performance.now() < end; await delay(50)) { await this.poll(); if (said()) return said(); }
    return undefined;
  }
}
const carriesNothing = ({ body, headers }: Seen) => headers.dpop === undefined && !["processes", "capabilities", "computerAssertion", "stopAcks"].some(key => key in body!);

try {
  // The key.
  {
    const home = join(root, "services"); mkdirSync(home, { mode: 0o700 });
    const services = Array.from({ length: 4 }, () => fork(fileURLToPath(import.meta.url), ["--make-key", home, issuer], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
    children.push(...services);
    await Promise.all(services.map(service => once(service, "message")));
    const made = services.map(service => once(service, "message"));
    for (const service of services) service.send("go");
    const keys = (await Promise.all(made)).map(([key]) => key as string), dir = accountRecordDir(home, { issuer, sub: OWNER }), file = join(dir, COMPUTER_KEY_RECORD);
    check("services that start at the same moment end with one key", keys.length === 4 && new Set(keys).size === 1 && readdirSync(dir).join() === COMPUTER_KEY_RECORD, { keys, files: readdirSync(dir) });
    check("only this person can read its file", process.platform === "win32" || (statSync(file).mode & 0o777) === 0o600 && (statSync(dir).mode & 0o777) === 0o700, statSync(file).mode.toString(8));
    writeFileSync(file, "{ damaged", { mode: 0o600 });
    let said = "";
    try { computerProof(home, { issuer, sub: OWNER }); } catch (error) { said = String(error); }
    check("a damaged key is refused and stays as it is", said !== "" && readFileSync(file, "utf8") === "{ damaged", said);
  }

  // A host from before.
  {
    host.echo = false;
    const old = new Computer("old"); old.hosts(SPACE, { agents: [agent("writer")] });
    const first = await old.beat(), second = await old.beat();
    check("with a host that doesn't take a key the heartbeat is today's, and no key is made", [first, second].every(carriesNothing) && !seenKey(old) && gets().every(one => one.proof === undefined)
      && Object.keys(second.body!).filter(key => key !== "host").sort().join() === "daemonVersion,managerStartFailures,managers,name,platform", second.body);
    host.echo = true;
  }

  // The first heartbeats, and the list.
  {
    seen.length = 0;
    const own = new Computer("own");
    own.hosts(SPACE, { agents: [agent("writer"), agent("gone", { state: "exited" })], ended: [
      { name: "builder", lifecycleUid: "uid_builder", startedAt, endedAt: "2026-12-31T11:00:00.000Z", reason: "killed" }, { name: "tester", lifecycleUid: "uid_tester", startedAt, endedAt: "2026-12-31T11:00:00.000Z" }] });
    own.hosts("strange", { agents: [agent("foreign")] });
    await own.poll(); await own.poll(); await own.poll(); await own.poll();
    const [ask, prove, list, ...more] = puts();
    check("it asks first, proves its key next and sends the list only after the host's word, each at the next poll", more.length === 0 && carriesNothing(ask!) && ask!.headers["cotal-computer-assertion"] === "v1"
      && prove!.proof?.good === true && JSON.stringify(prove!.body!.computerAssertion) === `{"spaces":[]}` && !("processes" in prove!.body!) && list!.proof?.good === true && "processes" in list!.body!, puts().map(one => ({ proof: one.proof, keys: Object.keys(one.body!) })));
    check("each proof is a new one for its own request, all with one key", new Set([prove!, list!].map(one => one.proof!.id)).size === 2 && prove!.proof!.key === list!.proof!.key);
    const rows = list!.body!.processes!;
    check("the list names the account's agents with their start, and an end with its reason only where one is known", rows.completeness === "complete" && JSON.stringify(rows.items) === JSON.stringify([
      { lifecycleUid: "uid_writer", spaceId: SPACE_ID, name: "writer", startedAt, state: "running" },
      { lifecycleUid: "uid_gone", spaceId: SPACE_ID, name: "gone", startedAt, state: "exited" },
      { lifecycleUid: "uid_builder", spaceId: SPACE_ID, name: "builder", startedAt, state: "exited", exitedAt: "2026-12-31T11:00:00.000Z", reason: "killed" },
      { lifecycleUid: "uid_tester", spaceId: SPACE_ID, name: "tester", startedAt, state: "exited", exitedAt: "2026-12-31T11:00:00.000Z" }]), rows);
    const text = JSON.stringify(list!.body);
    check("it has no folder, model or app, and no agent of another space", !["/secret", "secret-model", "codex", "foreign"].some(word => text.includes(word)), text);
    own.says(SPACE, { agents: null });
    const silent = (await own.beat()).body!.processes!;
    check("a Manager that doesn't answer makes the list partial, never empty and complete", silent.completeness === "partial" && silent.items.length === 0, silent);
    own.says(SPACE, { agents: [agent("writer")], takingBack: true });
    const early = (await own.beat()).body!.processes!;
    check("so does one that still takes running agents back", early.completeness === "partial" && early.items.length === 1, early);
    const many = (count: number, space: string) => ({ space, agents: Array.from({ length: count }, (_, i) => agent(`a${i}`, { lifecycleUid: `${space}_${i}`, state: i < count - 1 ? "exited" : "running" })) as never[] });
    const spaces = new Map(["one", "two", "three"].map(space => [space, space])), one = processReport(spaces, [many(33, "one")]), all = processReport(spaces, [many(32, "one"), many(32, "two"), many(1, "three")]);
    check("at most 32 rows of a space and 64 in all go out, running agents first, and the list says that it is cut", one.items.length === 32 && one.completeness === "truncated" && one.items[0]!.state === "running"
      && all.items.length === 64 && all.completeness === "truncated" && all.items.slice(0, 3).every(row => row.state === "running") && processReport(spaces, [many(33, "one"), { space: "two" }]).completeness === "partial");

    // The list gives way when the whole report is too long.
    const managers = Array.from({ length: 90 }, (_, i) => ({ spaceId: `space-${i}-`.padEnd(40, "m"), instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    await requestAccountMachine({ dir: own.home, idpUrl, machineId: own.machineId, method: "PUT", proof: computerProof(own.home, own.account), metadata: { name: "n", platform: "linux", daemonVersion: "test", managers, processes: processReport(spaces, [many(32, "one"), many(32, "two")]) } });
    const long = puts().at(-1)!.body!;
    check("a report that is too long carries fewer rows and says so, with the rest whole", Buffer.byteLength(JSON.stringify(long)) <= 16_384 && long.processes!.completeness === "truncated" && long.processes!.items.length > 0 && long.processes!.items.length < 64 && (long.managers as unknown[]).length === 90, long.processes?.items.length);

    // The host's word about the key.
    own.says(SPACE, { agents: [agent("writer")] });
    const said: Record<string, boolean> = {};
    for (const word of ["not-enrolled", "proof-refused", "proof-refused", "another word", undefined]) {
      host.word = word; await own.beat();
      const next = await own.beat();
      said[String(word)] = next.proof?.good === true && !("processes" in next.body!) && !("capabilities" in next.body!);
      host.word = "enrolled"; await own.beat();
      said[`after ${word}`] = "processes" in (await own.beat()).body!;
    }
    check("without the word that the key is this computer's nothing but the proof goes out, and the next good answer brings the list back", Object.values(said).every(Boolean), said);
    check("a refused proof is one line in the log until one is accepted", own.lines.filter(line => line.includes("did not accept this computer's proof")).length === 2 && own.lines.length === 2, own.lines);
    own.lines.length = 0; host.word = "other-key"; await own.beat(); host.word = "enrolled";
    const after = [await own.beat(), await own.beat()];
    check("when the account knows this computer by another key, nothing is asked or sent any more, and one line names the way out", after.every(one => carriesNothing(one) && one.headers["cotal-computer-assertion"] === undefined)
      && own.lines.length === 1 && own.lines[0]!.includes("remove this computer from the account and sign in again"), own.lines);
    own.context = own.signIn(); seen.length = 0; await own.enroll();
    check("a new sign-in tries again, with the same key", "processes" in puts().at(-1)!.body! && puts().at(-1)!.proof!.key === prove!.proof!.key);
    const hidden = (JSON.parse(readFileSync(own.keyFile, "utf8")) as { jwk: { d: string } }).jwk.d;
    check("the private half is in no request and no line of the log", hidden.length > 40 && !JSON.stringify(seen).includes(hidden) && !own.lines.join().includes(hidden));
    writeFileSync(own.keyFile, "{ damaged", { mode: 0o600 });
    own.lines.length = 0; own.context = own.signIn(); await own.enroll(); const without = await own.beat();
    check("with a damaged key the computer reports as before, says so once and leaves the file", carriesNothing(without) && own.lines.length === 1 && readFileSync(own.keyFile, "utf8") === "{ damaged", own.lines);
  }

  // Stop.
  const order = (name: string, more = {}) => ({ orderId: crypto.randomUUID(), spaceId: SPACE_ID, lifecycleUid: `uid_${name}`, startedAt, expiresAt: new Date(Date.now() + 180_000).toISOString(), remainingSeconds: 180, ...more });
  const offers = (orders: unknown) => { host.put = host.get = orders; };
  {
    const own = new Computer("stops"); own.hosts(SPACE, { agents: [agent("writer"), agent("reader"), agent("far", { networkStop: true })] });
    const early = order("writer");
    host.word = "not-enrolled"; offers([early]); await own.enroll(); host.word = "enrolled";
    check("an order that comes before the host's word about the key does nothing", own.stops().length === 0);
    offers(undefined); await own.beat(); await own.poll();
    check("once it has that word the computer says that it takes orders", puts().at(-1)!.body!.capabilities?.join() === "agent-stop-v1" && gets().at(-1)!.proof?.good === true, puts().at(-1)!.body);

    const right = order("writer"), before = puts().length;
    offers([right]); const outcome = await own.answer(right.orderId); await own.beat(); await own.poll(); await own.beat();
    check("an order stops its agent once, also when every answer brings it again", outcome === "stopped" && JSON.stringify(own.stops()) === JSON.stringify([{ instanceId: "manager-1", id: `${OWNER}.writer`, lifecycleUid: "uid_writer", startedAt }]), { outcome, stops: own.stops() });
    check("the answer goes with the next poll and with each heartbeat after it", puts().length >= before + 3 && puts().slice(-2).every(({ body }) => body!.stopAcks?.some(ack => ack.orderId === right.orderId && ack.outcome === "stopped")), puts().slice(-2).map(one => one.body!.stopAcks));

    const stopsNow = own.stops().length;
    const later = order("reader", { startedAt: "2026-12-31T10:00:01.000Z" }), foreign = order("reader", { spaceId: "space-9" }), silent = order("reader", { spaceId: AWAY_ID }), far = order("far");
    offers([later, foreign, silent, far]);
    const outcomes = [await own.answer(later.orderId), await own.answer(foreign.orderId), await own.answer(silent.orderId), await own.answer(far.orderId)];
    check("the same agent with another start is not the one that is meant", outcomes[0] === "not-found", outcomes);
    check("an order for a space of somebody else is refused", outcomes[1] === "refused", outcomes);
    check("an order for a space whose Manager doesn't run here says so", outcomes[2] === "manager-not-running", outcomes);
    check("an agent that only the mesh can stop never gets the local request instead", outcomes[3] === "refused" || outcomes[3] === "not-confirmed", outcomes);
    check("none of the four stopped anything", own.stops().length === stopsNow, own.stops());

    const bad = [null, "order", { ...order("reader"), orderId: "1" }, { ...order("reader"), lifecycleUid: "a\nb" }, { ...order("reader"), lifecycleUid: "u".repeat(129) }, { ...order("reader"), startedAt: "today" }, ...[0, 601, 1.5, "60", undefined].map(remainingSeconds => order("reader", { remainingSeconds }))];
    for (const orders of [bad, "orders", { 0: order("reader") }]) { offers(orders); await own.beat(); await own.poll(); }
    await delay(200);
    check("an order that can't be read is left alone, and the heartbeat goes on", own.stops().length === stopsNow && puts().at(-1)!.body!.stopAcks?.length === 5, puts().at(-1)!.body!.stopAcks);

    const late = order("reader", { remainingSeconds: 1 });
    host.wait = 1_200; offers([late]); await own.beat(); host.wait = 0; offers(undefined);
    check("an order whose time was over when its answer arrived does nothing", own.stops().length === stopsNow && await own.answer(late.orderId, 300) === undefined);
    const slow = order("reader", { remainingSeconds: 1 });
    own.says(SPACE, { agents: [agent("reader")], wait: 1_200 }); offers([slow]); await own.poll(); offers(undefined); await delay(1_600);
    check("nothing is sent when the time ends while the Manager is still looking", own.stops().length === stopsNow, own.stops());
    own.says(SPACE, { agents: [agent("reader")] });

    const blind = order("reader"); own.unread = true; offers([blind]);
    const heard = await own.beat(); await own.poll(); own.unread = false; offers(undefined);
    check("while the computer can't read its own list of spaces the heartbeat goes on and no order runs", !("processes" in heard.body!) && heard.proof?.good === true && own.stops().length === stopsNow);

    // A record that can't be written.
    const record = join(own.records, AGENT_STOPS_RECORD), kept = readFileSync(record), unsaved = order("reader");
    check("only this person can read the record of orders", process.platform === "win32" || (statSync(record).mode & 0o777) === 0o600);
    rmSync(record); mkdirSync(join(record, "in-the-way"), { recursive: true });
    offers([unsaved]); await own.beat(); await own.poll(); await own.poll();
    check("an order that can't be saved first does not run, and one line says so", own.stops().length === stopsNow && own.lines.filter(line => line.includes("could not save a Stop order")).length === 1, own.lines);
    rmSync(record, { recursive: true }); writeFileSync(record, kept, { mode: 0o600 });
    check("it runs once it can be saved", await own.answer(unsaved.orderId) === "stopped" && own.stops().length === stopsNow + 1);
    const orders = [early, right, later, foreign, silent, far, late, slow, unsaved], log = own.lines.join("\n");
    check("the log has the space and the outcome, and nothing that the order said", log.includes(`daemon: the account asked to stop an agent in ${SPACE}: stopped`) && !orders.some(one => log.includes(one.orderId) || log.includes(one.lifecycleUid)) && !log.includes("space-9"), own.lines);
  }
  {
    // An answer that never comes.
    const own = new Computer("lost"); own.hosts(SPACE, { agents: [agent("writer")], stop: "lost" }); offers(undefined); await own.enroll();
    const lost = order("writer"); offers([lost]);
    const outcome = await own.answer(lost.orderId); own.hosts(SPACE, { agents: [agent("writer")] }); await own.beat(); await own.beat(); await delay(200);
    check("a Stop whose answer is lost is not confirmed, and never sent again", outcome === "not-confirmed" && own.stops().length === 1, { outcome, stops: own.stops() });

    // The service is replaced in between.
    own.says(SPACE, { agents: [agent("writer")], stop: "held" });
    const record = join(own.records, AGENT_STOPS_RECORD), filed = () => readFileSync(record, "utf8"), ended = () => own.lines.filter(line => line.includes("asked to stop an agent")).length;
    const cut = order("writer"); offers([cut]); await own.poll(); await until(() => own.stops().length === 2, 3_000);
    const old = own.agents; old.pause();
    own.agents = own.service(); own.context = own.signIn(); own.says(SPACE, { agents: [agent("writer")] });
    const again = await own.answer(cut.orderId); await own.beat(); await delay(200);
    check("a service that starts again between the order and its answer says that it isn't confirmed, and sends nothing", again === "not-confirmed" && own.stops().length === 2, { again, stops: own.stops() });
    const next = order("writer"); offers([next]);
    const ran = await own.answer(next.orderId), before = filed(), count = ended();
    own.says(SPACE, { agents: [agent("writer")], released: true }); await until(() => ended() > count, 3_000);
    check("when the Stop of the replaced service ends, the record stays as the new service wrote it", ran === "stopped" && ended() === count + 1 && filed() === before && before.includes(next.orderId) && own.stops().length === 3, { ran, lines: own.lines, before, after: filed() });

    // The new service did not hold, and the one from before goes on.
    own.agents.pause(); own.agents = old; old.resume(); own.context = own.signIn();
    const both = JSON.parse(filed()) as { orders: { orderId: string; outcome?: string }[] }, saved = (id: string) => both.orders.find(one => one.orderId === id)?.outcome;
    offers([cut, next]); await own.answer(next.orderId); await own.beat(); await delay(200);
    check("a service that goes on after all saves how its Stop ended, keeps the other one's orders and repeats none", saved(cut.orderId) === "stopped" && saved(next.orderId) === "stopped" && saved(lost.orderId) === "not-confirmed" && own.stops().length === 3, { both, stops: own.stops() });
    const held = order("writer"), unheard = order("writer");
    own.says(SPACE, { agents: [agent("writer")], wait: 600 }); offers([held]); await own.poll(); old.pause(); offers([unheard]); await own.poll(); await delay(900);
    check("from the handover on no Stop leaves and no order is taken", own.stops().length === 3 && filed().includes(held.orderId) && !filed().includes(unheard.orderId), { stops: own.stops(), record: filed() });
    own.says(SPACE, { agents: [agent("writer")] }); old.resume();
    check("the order comes again, and then it runs", await own.answer(unheard.orderId) === "stopped" && await own.answer(held.orderId) === "refused" && own.stops().length === 4, own.stops());

    // Nobody knows any more which orders ran.
    writeFileSync(record, "{ damaged", { mode: 0o600 }); own.lines.length = 0;
    own.agents = own.service(); own.context = own.signIn();
    const unsure = order("writer"); offers([unsure]);
    const answer = await own.answer(unsure.orderId); await own.beat();
    check("with a damaged record no order runs, each is answered as not confirmed, and the file stays", answer === "not-confirmed" && own.stops().length === 4 && readFileSync(record, "utf8") === "{ damaged" && own.lines.length === 1, { answer, lines: own.lines });
    offers(undefined);
  }
  {
    // The last look before a request leaves for the mesh.
    const changed = new Error("changed"), refusing = lastLook(async () => { throw changed; }), passing = lastLook(async () => {});
    const refused = await refusing.journal.beforeSubmit().then(() => undefined, (error: unknown) => error);
    await passing.journal.beforeSubmit();
    check("a last look that refuses keeps the request from leaving and says why", refused === changed && refusing.found() === changed && passing.found() === undefined);
  }

  // The background service's own account computer: a sign-out keeps the key, and a removal ends it.
  {
    seen.length = 0;
    const own = new Computer("service"), lines: string[] = [], managers = createHostedManagers(own.home), reconciler = createAccountReconciler(own.home, createServiceConnections(own.home), managers);
    const agents = serviceAccountAgents(own.home, managers, reconciler, line => { lines.push(line); });
    const orders: string[] = [], { pause, resume } = agents;
    Object.assign(agents, { pause() { orders.push("pause"); pause(); }, resume() { orders.push("resume"); resume(); } });
    const computer = createAccountComputer(own.home, "test", reconciler, undefined, undefined, undefined, line => { lines.push(line); }, agents);
    try {
      await computer.start();
      check("the service's own polls bring the account to its list", await until(() => puts().some(one => "processes" in one.body!), 20_000) && puts().every(one => one.proof === undefined || one.proof.good), puts().map(one => Object.keys(one.body!)));
      const key = readFileSync(own.keyFile, "utf8"), { d, x } = (JSON.parse(key) as { jwk: { d: string; x: string } }).jwk;
      const shown = JSON.stringify(computer.status());
      check("the service's status shows neither half of the key", !shown.includes(d) && !shown.includes(x));
      await computer.pause(); computer.resume();
      computer.signedIn(idpUrl, true);
      await until(() => puts().at(-1)?.proof !== undefined && gets().length > 3, 15_000);
      check("a sign-out keeps the key for the next sign-in", readFileSync(own.keyFile, "utf8") === key);
      host.removed = true;
      check("once the account says that the computer was removed, its key is gone", await until(() => !seenKey(own), 15_000) && lines.length > 0 && !lines.join().includes(d), lines);
    } finally { await computer.close(); await managers.close(); }
    check("the service gives its orders away at each handover and at its end, and takes them back when it goes on", orders.join() === "pause,resume,pause", orders);
  }
} finally {
  for (const child of children) child.kill();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
finish();

function seenKey(computer: Computer): boolean { try { statSync(computer.keyFile); return true; } catch { return false; } }
