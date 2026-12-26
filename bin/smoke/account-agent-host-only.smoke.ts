/** A space that an account turns on needs its agent host here and nothing else: no identity of this computer is made for a service
 *  registration, and nothing is asked of the space's owner. What an earlier version, or a person, registered there stays as it is: an
 *  open request, a saved connection that comes back after a restart, and one that was made by hand. The stand-in space offers service
 *  registrations and counts what it is asked for. The service connections are the real ones, except the one that is connected. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveIdpSession } from "@cotal-ai/auth";
import { privateUserHome } from "@cotal-ai/smoke-kit";

privateUserHome();
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-host-only-"));
const home = join(root, "cotal");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The account each space answers with. Nothing signs with it. */
const FIRST = `A${"B".repeat(55)}`, OTHER = `A${"C".repeat(55)}`, answers: Record<string, string> = {};
/** The spaces that were asked for a registration, one entry for each request. */
const asked: string[] = [];
/** The spaces that were asked which account they are, and the ones that don't say. */
const looked: string[] = [], silent = new Set<string>();
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` })); return; }
  const space = /^\/exchange\/([a-z-]+)\/service-endpoint-authority$/.exec(req.url ?? "")?.[1];
  if (space && req.method === "GET") { looked.push(space); if (silent.has(space)) { res.writeHead(503); res.end("{}"); return; } res.end(JSON.stringify({ v: 1, kind: "service-endpoint-authority-info", space, accountPublicKey: answers[space] ?? FIRST })); return; }
  // It takes the request and doesn't say how it stands, as while its owner has not decided.
  if (space && req.method === "POST") { asked.push(space); req.resume(); res.writeHead(503); res.end("{}"); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${origin}/api/auth`;
const account = { idpUrl, issuer: origin, sub: "person", ownerKey: createHash("sha256").update(`${origin}\0person`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
const row = (slug: string) => ({ id: `id-${slug}`, slug, name: slug, kind: "team", role: "member", registration: {
  space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange/${slug}` } },
} });
const answering = new Set<string>(), started: string[] = [], stopped: string[] = [];
const host = (space: string) => ({ space, state: answering.has(space) ? "answering" : "stopped", restarts: 0, ...(answering.has(space) ? { instanceId: "fixture", hostingIntent: true } : {}) });
const hosts = {
  agents: async () => [], status: host, serviceStatus: async (space: string) => host(space), refresh: async (space: string) => host(space), startupFailure: () => undefined, hasLiveChild: (space: string) => answering.has(space), endStart: async () => {},
  start: async (space: string) => { started.push(space); answering.add(space); return host(space); },
  disconnect: async (space: string) => { stopped.push(space); answering.delete(space); return {}; },
};
const managers = hosts as never;

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok   ${name}`); };
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { createServiceConnections } = await import("../daemon/service.js");
const { connectCheck, hostingCheck } = await import("../daemon/connect.js");
const { daemonIdentityFile, daemonRegisterFile } = await import("../daemon/service-records.js");
const { serviceDisconnectReview, serviceRequest } = await import("../daemon/service-request.js");
const { createDiskFullState } = await import("../daemon/disk-state.js");
const { DAEMON_PROTOCOL_VERSION } = await import("../daemon/endpoint.js");
const { createHostedManagers } = await import("../daemon/manager.js");
const { createDaemonWorker } = await import("../daemon/worker.js");
const { DAEMON_OWNER_PROTOCOLS } = await import("../daemon/worker-protocol.js");
/** The records of a registration, by name and content. */
const records = (space: string): Record<string, string> => {
  const folder = join(daemonIdentityFile(space, home), "..");
  return existsSync(folder) ? Object.fromEntries(readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [entry.name, readFileSync(join(folder, entry.name), "utf8")])) : {};
};
type Services = ReturnType<typeof createServiceConnections>;
type Reconciler = ReturnType<typeof createAccountReconciler>;
/** The service as it is after a start: nothing of what the last one knew, only what it saved. */
const running: Services[] = [];
const start = (services: Services = createServiceConnections(home)): { services: Services; reconciler: Reconciler } => { running.push(services); return { services, reconciler: createAccountReconciler(home, services, managers) }; };
let revision = 0;
const apply = (reconciler: Reconciler, ...slugs: string[]) => {
  const spaces = slugs.map(row); revision++;
  return reconciler.apply(account as never, { v: 1, account, spaces } as never, revision, Object.fromEntries(spaces.map(item => [item.id, revision])));
};
const seen = (reconciler: Reconciler, space: string) => { const found = reconciler.view().find(item => item.space === space); return [found?.observed, found?.machineService, found?.lastRefusal]; };
/** The start that Try again, a repair and an update ask the service for, sent to the service's own worker. */
const directStart = async (space: string): Promise<{ state?: string; reason?: string }> => {
  const services = createServiceConnections(home), nothing = () => {};
  running.push(services);
  const counters = { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0,
    connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0 };
  const worker = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, { machineHome: home, services, counters, diskFull: createDiskFullState(nothing), notifyStatusWatchers: nothing,
    opts: { paths: { socket: join(home, "daemon.sock"), lock: join(home, "daemon.lock"), state: home }, sessionDir: home, version: "1.0.0" },
    createManagers: (...args) => ({ ...createHostedManagers(...args), ...hosts }) as never });
  try {
    return await new Promise<{ state?: string; reason?: string }>((done, failed) => worker.handle({ v: DAEMON_PROTOCOL_VERSION, id: "start", op: "manager-start", space }, {
      write: async frame => { if (frame.ok && "result" in frame) done(frame.result as unknown as { state?: string; reason?: string }); else failed(new Error(JSON.stringify(frame))); },
      replyTask: nothing, loginStarted: nothing, loginFinished: nothing, restartOwner: () => "" }));
  } finally { await worker.close(() => false); }
};
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const first = start();

  await apply(first.reconciler, "fresh");
  assert.deepEqual([started, asked, records("fresh"), seen(first.reconciler, "fresh")], [["fresh"], [], {}, ["connected", undefined, undefined]]);
  await apply(first.reconciler, "fresh");
  assert.deepEqual([started, asked, records("fresh")], [["fresh"], [], {}], "a later look asks for nothing either");
  ok("a space that is turned on starts its agent host, makes no identity and asks the space's owner for nothing");

  // As an earlier version left it: the request was sent, and nobody has decided.
  await apply(first.reconciler, "fresh", "waits");
  assert.equal((await first.services.register("waits")).outcome, "unconfirmed");
  const open = records("waits");
  assert.deepEqual([asked, Object.keys(open).sort()], [["waits"], ["register-request.json", "service-identity.json"]]);
  const second = start();
  await apply(second.reconciler, "fresh", "waits");
  assert.deepEqual([asked, records("waits"), seen(second.reconciler, "waits")], [["waits"], open, ["connected", "disconnected", undefined]]);
  ok("an open request is not sent again, stays as it is, and is shown beside the space");

  // As an earlier version left it: the space accepted the connection, and the service remembers that.
  const intent = join(daemonRegisterFile("waits", home), "..", "service-connect.json");
  writeFileSync(intent, JSON.stringify({ v: 1, space: "waits" }), { mode: 0o600 });
  const saved = records("waits"), third = start();
  await third.services.resume();
  assert.deepEqual(asked, ["waits", "waits"], "the service itself connects it again, as before");
  await apply(third.reconciler, "fresh", "waits");
  assert.deepEqual([asked, records("waits")], [["waits", "waits"], saved]);
  assert.deepEqual([seen(third.reconciler, "waits")[0], typeof seen(third.reconciler, "waits")[1]], ["connected", "string"], "and it is shown beside the space");
  ok("a saved connection comes back after a restart, and the account neither asks for it nor removes it");

  assert.equal((await connectCheck("fresh", home)).outcome, "ready-to-register");
  assert.deepEqual(Object.keys(records("fresh")), ["service-identity.json"], "only the check for a registration makes the identity");
  answers.fresh = OTHER; answering.delete("fresh");
  const fourth = start(), before = started.length;
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual([started.length, seen(fourth.reconciler, "fresh").slice(1)], [before, ["not-requested" === fourth.services.status("fresh").state ? undefined : "disconnected", "account-mismatch"]]);
  ok("a space that answers with another account than this computer knew gets no agent host");

  const refused = await directStart("fresh");
  assert.deepEqual([started.length, refused.state], [before, "stopped"]);
  assert.match(refused.reason ?? "", /^This space isn't the one that this computer knew before\./);
  silent.add("fresh");
  assert.equal((await directStart("fresh")).state, "answering", "a space that doesn't say which one it is shows that in the start, as before");
  silent.delete("fresh"); answering.delete("fresh"); started.pop();
  const count = looked.length;
  assert.deepEqual([(await directStart("never-registered")).state, looked.length], ["answering", count], "where this computer knew nothing, nothing is asked");
  assert.equal(started.pop(), "never-registered");
  ok("a start that a person, a repair or an update asks for doesn't start agents in that other space either");

  // What the window and setup say to do when the owner set the space up again.
  const { agents } = await serviceDisconnectReview("fresh", managers, fourth.reconciler);
  const off = await serviceRequest({ v: 1, id: "ask", op: "service-disconnect", space: "fresh", reviewed: { agents: agents && agents.map(agent => agent.id) } } as never,
    { home, services: fourth.services, managers, reconciler: fourth.reconciler, account: { intent: async () => true } as never, observeDiskFull: () => {} });
  assert.deepEqual([off.state, records("fresh")], ["disconnected", {}]);
  fourth.reconciler.localAddition("fresh", account.ownerKey);
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual([started.slice(before), seen(fourth.reconciler, "fresh")[0]], [["fresh"], "connected"]);
  ok("turning that space off and on again connects it as the one it is now");

  // The same in the dashboard. This computer made its identity for the space there, and never asked for a registration.
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.equal((await connectCheck("again", home)).outcome, "ready-to-register");
  answers.again = OTHER; answering.delete("again");
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.deepEqual([seen(fourth.reconciler, "again")[2], fourth.services.status("again").state], ["account-mismatch", "not-requested"]);
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual(records("again"), {}, "off leaves nothing of what this computer knew of it");
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.deepEqual([answering.has("again"), seen(fourth.reconciler, "again")[2]], [true, undefined]);
  await apply(fourth.reconciler, "fresh", "waits");
  ok("turning it off and on again in the dashboard does the same");

  // The file is there and can't be read, so it may name any account.
  answers.fresh = FIRST;
  assert.equal((await connectCheck("fresh", home)).outcome, "ready-to-register");
  const identity = daemonIdentityFile("fresh", home), read = fs.readFileSync, unreadable = (code: string) => {
    replaced((path: unknown, ...rest: unknown[]) => { if (String(path) === identity) throw Object.assign(new Error(code), { code }); return Reflect.apply(read, fs, [path, ...rest]); });
  };
  const replaced = (value: unknown) => { Object.defineProperty(fs, "readFileSync", { value, configurable: true, writable: true, enumerable: true }); syncBuiltinESMExports(); };
  answering.delete("fresh");
  const untold = started.length;
  try {
    for (const code of ["EIO", "EACCES"]) {
      unreadable(code);
      const found = await hostingCheck("fresh", home);
      assert.deepEqual([found.outcome, "reason" in found && found.reason], ["local-state-error", "saved-service-request"], code);
      const unread = start();
      await apply(unread.reconciler, "fresh", "waits");
      assert.deepEqual([started.length, seen(unread.reconciler, "fresh")[2]], [untold, "local-state-error"], code);
      const again = await directStart("fresh");
      assert.deepEqual([started.length, again.state], [untold, "stopped"], code);
      assert.match(again.reason ?? "", /can't tell whether this is still the same space/, code);
    }
    unreadable("ENOENT");
    assert.equal((await hostingCheck("fresh", home)).outcome, "ready-to-host", "a file that went away in the meantime names no account");
  } finally { replaced(read); }
  ok("a registration that can't be read is no lost one: the space gets no agent host, and the reason is its own");

  answers.fresh = FIRST; writeFileSync(daemonIdentityFile("waits", home), "{", { mode: 0o600 }); answering.delete("waits");
  const fifth = start();
  await apply(fifth.reconciler, "fresh", "waits");
  assert.deepEqual([seen(fifth.reconciler, "fresh")[0], seen(fifth.reconciler, "waits")[0], records("waits")["service-identity.json"]], ["connected", "connected", "{"]);
  ok("a damaged identity holds up no agent and is not replaced");

  const request = (op: "service-connect" | "service-disconnect", more: object = {}) => serviceRequest({ v: 1, id: "ask", op, space: "waits", ...more } as never,
    { home, services: fifth.services, managers, reconciler: fifth.reconciler, account: { intent: async () => true } as never, observeDiskFull: () => {} });
  rmSync(daemonIdentityFile("waits", home)); rmSync(daemonRegisterFile("waits", home)); rmSync(intent);
  assert.equal((await fifth.services.register("waits")).outcome, "unconfirmed");
  const sent = asked.length;
  await request("service-connect");
  assert.deepEqual(asked.slice(sent), ["waits"], "the connection is asked for, with the same request");
  ok("a person can still connect a registration of their own, also in a space that an account turned on");

  const turnedOff = await request("service-disconnect", { reviewed: { agents: null } });
  assert.equal(turnedOff.state, "disconnected", JSON.stringify(turnedOff));
  assert.deepEqual([stopped, records("waits")["service-connect.json"], records("waits")["register-request.json"], seen(fifth.reconciler, "waits")[0]], [["fresh", "again", "again", "waits"], undefined, undefined, "removed on this computer"]);
  ok("turning the space off closes the registration that was left there too");

  // The one that a person connected by hand, in a space that no account has turned on here.
  const byHand = { ...createServiceConnections(home), status: (space: string) => ({ space, state: space === "by-hand" ? "connected" : "not-requested", message: "" }),
    register: async () => { throw new Error("asked for a registration"); }, disconnect: async () => { throw new Error("closed the connection"); } } as unknown as Services;
  const closed = stopped.length;
  for (const time of ["when the account lists the space", "after a restart"]) {
    const { reconciler } = start(byHand);
    await apply(reconciler, "fresh", "waits", "by-hand");
    assert.deepEqual([started.includes("by-hand"), stopped.length, seen(reconciler, "by-hand")[1]], [false, closed, "connected"], time);
  }
  ok("a connection made by hand is left alone, also after a restart");
  assert.deepEqual([...new Set(asked)], ["waits"], "no other space was asked for anything");
} finally {
  for (const services of running) await services.close().catch(() => {});
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
