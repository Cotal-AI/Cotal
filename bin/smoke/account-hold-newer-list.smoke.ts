/** A failed attempt to start a space's Manager holds that space for 30 s. A newer wanted list that carries the space served ends
 *  the hold, a list that has not changed does not, and each failed attempt leaves one line in the service log. Every cell that says a hold was kept also shows, in the same run, that an attempt is counted when the hold
 *  ends, so a run that reads nothing cannot pass. A cell that cannot reach its step prints NOT REACHED with a fixed reason. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveIdpSession } from "@cotal-ai/auth";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { meshesDir, recordMesh, removeMesh } from "@cotal-ai/workspace";
import type { createAccountReconciler } from "../daemon/account-reconcile.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { managerStatusScopeRefusal } from "../daemon/manager-start-failure.js";
import { serveDaemon } from "../daemon/server.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];

let status = 0;
let passed = 0;
let failed = 0;
const report = (cell: string, outcome: "PASS" | "FAIL" | "NOT REACHED", reason: string) => {
  console.log(`${outcome} ${cell}: ${reason}`);
  if (outcome === "PASS") passed += 1;
  if (outcome === "FAIL") failed += 1;
  if (outcome === "FAIL") status = Math.max(status, 1);
  if (outcome === "NOT REACHED") status = Math.max(status, 2);
};

const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const jwt = (sub: string) => `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}`;
const keyOf = (origin: string, sub: string) => createHash("sha256").update(`${origin}\0${sub}`).digest("hex");
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!test() && Date.now() < end) await sleep(50);
  return test();
}
async function listen(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
const stop = async (server: Server) => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };

const ready = (origin: string, slug: string) => ({
  id: `id-${slug}`, slug, name: slug, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
    userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange` } },
  },
});
const unavailable = (slug: string) => ({ id: `id-${slug}`, slug, name: slug, kind: "team", role: "member", unavailable: "the space is not served right now" });
const sentence = (name: string, reason: string) => `daemon: the Manager for ${name} did not start; trying again when the list changes or in 30 seconds. Reason: ${reason}`;

const changed = (row: ReturnType<typeof ready>, change?: "registration") =>
  change === "registration" ? { ...row, registration: { ...row.registration, server: "nats://127.0.0.1:2" } } : row;

type Reconciler = ReturnType<typeof createAccountReconciler>;
/** One wanted list: how it shows the space ("none" leaves it out), what it changes in a ready row, the binding revision it carries,
 *  whether a second signed-in account sends it, whether the account's host had nothing new, so that it is the last list again or, for "other list", one
 *  the reconciler has not seen, and what happens just before it is applied. */
type Step = { row: "ready" | "unavailable" | "none"; revision: number; change?: "registration"; as?: "other"; cached?: true | "other list";
  before?: (reconciler: Reconciler, ownerKey: string, otherKey: string) => void };
/** After each list: how many Manager starts were asked for, and how many log lines were written; and every line. */
type Run = { starts: number[]; logged: number[]; lines: string[] };

// Phase one drives the real reconciler, with the real hosting check reaching a fixture that answers like a space without
// service endpoints, so the only stubs are the Manager, which counts how often a start is asked for and then does not answer, and
// the log, which collects every line. Every failed attempt, whatever its cause, writes one line, so the lines count attempts.
async function reconcile(steps: Step[], slug = "alpha", scopeRefused = false): Promise<Run | undefined> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-hold-list-"));
  const previous = process.env.COTAL_HOME;
  const home = join(root, "cotal"), clock = Date.now;
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  process.env.COTAL_HOME = home;
  const { server, origin } = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: jwt("person-1") })); return; }
    res.writeHead(404); res.end("{}");
  });
  try {
    const idpUrl = `${origin}/api/auth`;
    saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person-1", expiresAt: Date.now() / 1000 + 3600 });
    const account = { idpUrl, issuer: origin, sub: "person-1", ownerKey: keyOf(origin, "person-1"), catalogUrl: `${origin}/api/spaces` };
    const other = { ...account, sub: "person-2", ownerKey: keyOf(origin, "person-2") };
    const starts: string[] = [];
    const lines: string[] = [];
    const services = {
      register: async () => ({ outcome: "refused" }), connect: async () => ({ state: "not-requested" }),
      disconnect: async () => ({ state: "not-requested" }), status: () => ({ state: "not-requested" }),
      resume: async () => [], close: async () => {},
    };
    const managers = {
      status: () => ({ space: "", state: "stopped" }), startupFailure: () => undefined, hasLiveChild: () => false,
      refresh: async () => ({ space: "", state: "stopped" }),
      start: async (space: string) => { starts.push(space); return scopeRefused ? { space, state: "refused", lastRefusal: managerStatusScopeRefusal } : { space, state: "stopped" }; },
      disconnect: async () => ({}),
    };
    const { createAccountReconciler: create } = await import("../daemon/account-reconcile.js");
    const reconciler = create(home, services as never, managers as never, undefined, undefined, line => { lines.push(line); });
    const run: Run = { starts: [], logged: [], lines };
    let last: unknown;
    for (const step of steps) {
      step.before?.(reconciler, account.ownerKey, other.ownerKey);
      const sender = step.as === "other" ? other : account;
      const row = step.row === "unavailable" ? unavailable(slug) : changed(ready(origin, slug), step.change);
      const listed = step.row === "none" ? [] : [row];
      if (step.cached !== true) last = { v: 1, account: sender, spaces: listed };
      await reconciler.apply(sender as never, last as never, step.revision, step.row === "none" ? {} : { [row.id]: step.revision }, !step.cached);
      await reconciler.settled();
      run.starts.push(starts.length);
      run.logged.push(lines.length);
    }
    return run;
  } catch { return undefined; }
  finally {
    Date.now = clock;
    await stop(server);
    if (previous === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

// Phase two runs a real daemon against a fixture account host and reads the lines the service writes to its log.
async function newLines(): Promise<string[] | undefined> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-hold-log-"));
  const previous = { home: process.env.HOME, config: process.env.XDG_CONFIG_HOME, cotal: process.env.COTAL_HOME };
  const machineHome = join(root, "cotal");
  mkdirSync(join(root, "home"), { mode: 0o700 });
  mkdirSync(machineHome, { mode: 0o700 });
  const runtime = join(root, "rt");
  mkdirSync(runtime, { mode: 0o700 });
  process.env.HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.COTAL_HOME = machineHome;
  let revision = 1;
  let spaces: object[] = [];
  const { server, origin } = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: "fixture-jwt" })); return; }
    const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
    if (!machine) { res.writeHead(404); res.end("{}"); return; }
    if (req.method === "PUT") {
      req.resume();
      res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString(), revision } }));
      return;
    }
    const etag = `"r${revision}"`;
    if (req.headers["if-none-match"] === etag) { res.writeHead(304); res.end(); return; }
    res.setHeader("etag", etag);
    res.end(JSON.stringify({ v: 1, machineId: machine[1], revision, bindingRevisions: Object.fromEntries(spaces.map(row => [(row as { id: string }).id, 1])),
      account: { idpUrl: `${origin}/api/auth`, issuer: origin, sub: "owner" }, spaces }));
  });
  const lines: string[] = [];
  let daemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
  try {
    saveIdpSession(machineHome, `${origin}/api/auth`, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
    daemon = await serveDaemon({ paths: daemonPathsFor(machineHome, { XDG_RUNTIME_DIR: runtime }), version: "0.157.2", sessionDir: machineHome, log: line => { lines.push(line); } });
    if (!await until(() => daemon!.status().account?.desiredRevision === 1, 20_000)) return undefined;
    await sleep(1_500);
    const before = lines.length;
    revision = 2; spaces = [unavailable("alpha")];
    const rows = () => (daemon!.status().account?.spaces ?? []) as unknown as { space: string; lastRefusal?: string }[];
    if (!await until(() => rows().some(row => row.space === "alpha" && row.lastRefusal !== undefined), 30_000)) return undefined;
    await sleep(500);
    return lines.slice(before).filter(line => line.includes("alpha"));
  } catch { return undefined; }
  finally {
    await daemon?.close();
    await stop(server);
    for (const [name, value] of [["HOME", previous.home], ["XDG_CONFIG_HOME", previous.config], ["COTAL_HOME", previous.cotal]] as const)
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

const control = await reconcile([{ row: "ready", revision: 1 }]);
if (control?.starts[0] === 1) report("control: a ready space with no earlier failure starts its Manager at once", "PASS", "one start was asked for");
else report("control: a ready space with no earlier failure starts its Manager at once", "NOT REACHED", "the start step was not reached by a ready space with no earlier failure");
const controlled = control?.starts[0] === 1;

/** Prints one cell from one run. `counted` is the run's own control: where a start or an attempt must have been counted for the cell to mean anything. */
function cell(name: string, run: Run | undefined, counted: (run: Run) => boolean, verdict: (run: Run) => { pass: string } | { fail: string }): void {
  if (!controlled) return report(name, "NOT REACHED", "the control did not reach the start step");
  if (run === undefined) return report(name, "NOT REACHED", "the reconciler run did not finish");
  if (!counted(run)) return report(name, "NOT REACHED", "the run did not count the attempt its own control needs");
  const result = verdict(run);
  if ("pass" in result) report(name, "PASS", result.pass); else report(name, "FAIL", result.fail);
}

const held = await reconcile([{ row: "unavailable", revision: 1 }, { row: "ready", revision: 2 }]);
cell("hold: a newer list that carries the space ready starts its Manager at that poll", held, () => true,
  run => run.starts[1] === 1 ? { pass: "one start was asked for at the second list" } : { fail: `${run.starts[1]} starts were asked for at the second list, expected 1` });

// Guards. On main the hold kept every list, so those that expect the hold to be kept pass there too, and say so. They fail only if a
// later change lets a list that has not changed start a second attempt inside the hold.
const unchangedReady = await reconcile([{ row: "ready", revision: 1 }, { row: "ready", revision: 1 }]);
cell("guard: an unchanged list that fails to start the space is not tried again inside the hold", unchangedReady, run => run.starts[0] === 1,
  run => run.starts[1] === 1 && run.logged[1] === 1 ? { pass: "one start and one attempt across the two identical lists" }
    : { fail: `${run.starts[1]} starts and ${run.logged[1]} attempts across the two identical lists, expected 1 and 1` });

// Never red at the head that introduced it: the list that ends the hold is the run's own control, so an empty read cannot pass.
const unchangedUnavailable = await reconcile([{ row: "unavailable", revision: 1 }, { row: "unavailable", revision: 1 }, { row: "ready", revision: 1 }]);
cell("guard: an unchanged list that marks the space unavailable is not tried again, and a list that shows it ready is", unchangedUnavailable, run => run.starts[2] === 1,
  run => run.logged[1] === 1 && run.starts[1] === 0 ? { pass: "no second attempt at the unchanged list, one start at the list that shows it ready" }
    : { fail: `${run.logged[1]} attempts and ${run.starts[1]} starts at the unchanged list, expected 1 and 0` });

// Never red at the head that introduced it. A newer binding revision whose row is still unavailable keeps the hold; the third list is the control.
const bumpedUnavailable = await reconcile([{ row: "unavailable", revision: 1 }, { row: "unavailable", revision: 2 }, { row: "ready", revision: 3 }]);
cell("guard: a newer binding revision whose row is still unavailable keeps the hold", bumpedUnavailable, run => run.starts[2] === 1,
  run => run.logged[1] === 1 && run.starts[1] === 0 ? { pass: "no second attempt at the newer unavailable row, one start at the list that shows it ready" }
    : { fail: `${run.logged[1]} attempts and ${run.starts[1]} starts at the newer unavailable row, expected 1 and 0` });

// A space that was unavailable never reached the saved list, so nothing saved can clear its hold. Each of these ends the hold by
// another route; the list that follows is the same unchanged list, so only a cleared hold lets it be tried again.
const signedOut = await reconcile([{ row: "unavailable", revision: 1 }, { row: "unavailable", revision: 1, before: (reconciler, owner) => reconciler.logoutOwner(owner) }]);
cell("signing the account out ends the hold on its spaces", signedOut, run => run.logged[0] === 1,
  run => run.logged[1] === 2 ? { pass: "the space was tried at the first list after the account signed out" }
    : { fail: `${run.logged[1]} attempts after the account signed out, expected 2` });

const unretained = await reconcile([{ row: "unavailable", revision: 1 }, { row: "unavailable", revision: 1, before: reconciler => reconciler.retainAccounts([]) }]);
cell("an account that is no longer signed in loses its holds", unretained, run => run.logged[0] === 1,
  run => run.logged[1] === 2 ? { pass: "the space was tried at the first list after the account was dropped" }
    : { fail: `${run.logged[1]} attempts after the account was dropped, expected 2` });

// A second signed-in account lists the space the first account holds, and then signs out. The first account's hold stands. The last
// list ends the hold by a newer binding revision: it is the run's own control that an attempt is counted.
const crossAccount = await reconcile([
  { row: "ready", revision: 1 }, { row: "ready", revision: 1, as: "other" },
  { row: "ready", revision: 1, before: (reconciler, _owner, other) => reconciler.logoutOwner(other) }, { row: "ready", revision: 2 }]);
cell("signing out an account that also lists a held space leaves the holder's hold standing", crossAccount, run => run.logged[0] === 1 && run.logged[3] > run.logged[2],
  run => run.logged[1] === 1 && run.logged[2] === 1 ? { pass: "no second attempt at the holder's unchanged list after the other account signed out" }
    : { fail: `${run.logged[2]} attempts after the other account signed out, expected 1` });

// Two signed-in accounts list a space whose name a registration made here by hand already has, so neither can save it. Their rows differ,
// as the rows of two accounts do. The list after the hold is the run's own control that an attempt is counted.
const byHand = () => recordMesh({ space: "alpha", server: "nats://127.0.0.1:9", root: process.env.COTAL_HOME!, mode: "auth", origin: "manual", ts: new Date().toISOString() });
const later = () => { const now = Date.now; Date.now = () => now() + 31_000; };
const twoAccounts = await reconcile([
  { row: "ready", revision: 1, before: byHand }, { row: "ready", revision: 7, as: "other" }, { row: "ready", revision: 1 }, { row: "ready", revision: 7, as: "other" },
  { row: "ready", revision: 1, before: later }, { row: "ready", revision: 7, as: "other" }]);
cell("two accounts whose lists both fail on one space are tried once each inside the hold", twoAccounts, run => run.logged[0] === 1 && run.logged[5] > run.logged[3],
  run => run.logged[1] === 2 && run.logged[3] === 2 && run.logged[5] === 4 ? { pass: "two attempts across four unchanged lists, two more after the hold" }
    : { fail: `${run.logged[3]} attempts across four unchanged lists and ${run.logged[5]} after the hold, expected 2 and 4` });

// The second account takes the space off its list and puts it back while the first account still waits. That is a new request of its own.
const putBack = await reconcile([
  { row: "ready", revision: 1, before: byHand }, { row: "ready", revision: 7, as: "other" }, { row: "none", revision: 7, as: "other" }, { row: "ready", revision: 7, as: "other" },
  { row: "ready", revision: 1 }]);
cell("a space that one of two accounts took away and brought back is tried for that account only", putBack, run => run.logged[0] === 1 && run.logged[1] === 2,
  run => run.logged[3] === 3 && run.logged[4] === 3 ? { pass: "one more attempt for the account that brought it back, none for the other" }
    : { fail: `${run.logged[3]} attempts after it was brought back and ${run.logged[4]} after the other account's list, expected 3 and 3` });

// A space that was never saved, taken out of the list and put back unchanged, is a new request for it.
const dropped = await reconcile([{ row: "unavailable", revision: 1 }, { row: "none", revision: 1 }, { row: "unavailable", revision: 1 }]);
cell("a space the list took away and brought back is tried at the list that brings it back", dropped, run => run.logged[0] === 1,
  run => run.logged[2] === 2 ? { pass: "the space was tried at the list that brought it back" }
    : { fail: `${run.logged[2]} attempts after the space was taken out and put back, expected 2` });

// The same binding revision, with a registration the failed attempt did not see.
const registrationChanged = await reconcile([{ row: "ready", revision: 1 }, { row: "ready", revision: 1, change: "registration" }]);
cell("a list that gives the held space another registration at the same revision ends the hold", registrationChanged, run => run.logged[0] === 1,
  run => run.logged[1] === 2 ? { pass: "the space was tried at the list with the other registration" }
    : { fail: `${run.logged[1]} attempts after the registration changed, expected 2` });

// A space removed on this computer and turned on again in the account's list, while the folder of registered spaces can't be written.
const removedHere = (reconciler: Reconciler) => reconciler.localRemoval("alpha");
const turnedOnAgain: Step = { row: "ready", revision: 2, before: reconciler => { removedHere(reconciler); renameSync(meshesDir(), `${meshesDir()}.aside`); writeFileSync(meshesDir(), ""); } };
const afterTheHold = () => { rmSync(meshesDir()); renameSync(`${meshesDir()}.aside`, meshesDir()); const now = Date.now; Date.now = () => now() + 31_000; };
const failedOnce = (run: Run) => run.starts[0] === 1 && run.starts[1] === 1 && run.logged[1] === 2;
const retried = await reconcile([{ row: "ready", revision: 1 }, turnedOnAgain, { row: "ready", revision: 2, cached: true, before: afterTheHold }]);
cell("a space turned on again whose registration failed is tried again when the account's host has nothing new", retried, failedOnce,
  run => run.starts[2] === 2 ? { pass: "one more start after the hold, from the same list" } : { fail: `${run.starts[2]} starts after the hold, expected 2` });
const removedAgain = await reconcile([{ row: "ready", revision: 1 }, turnedOnAgain, { row: "ready", revision: 2, cached: true, before: reconciler => { removedHere(reconciler); afterTheHold(); } }]);
cell("guard: a space removed here after that failure stays removed when the account's host has nothing new", removedAgain, failedOnce,
  run => run.starts[2] === 1 ? { pass: "no start from the same list" } : { fail: `${run.starts[2]} starts from the same list, expected 1` });
const otherList = await reconcile([{ row: "ready", revision: 1 }, turnedOnAgain, { row: "ready", revision: 2, cached: "other list", before: afterTheHold }]);
cell("guard: another list with the same revision doesn't bring the space back after that failure", otherList, failedOnce,
  run => run.starts[2] === 1 ? { pass: "no start from the other list" } : { fail: `${run.starts[2]} starts from the other list, expected 1` });
// The space is turned on here, and before the next list its registration is deleted by hand, which counts as a removal here.
const deletedByHand = await reconcile([{ row: "ready", revision: 1 }, turnedOnAgain,
  { row: "ready", revision: 2, cached: true, before: (reconciler, owner) => { afterTheHold(); reconciler.localAddition("alpha", owner); removeMesh("alpha"); } }, { row: "ready", revision: 2, cached: true }]);
cell("guard: a space whose registration is deleted here after that failure stays removed when the account's host has nothing new", deletedByHand, failedOnce,
  run => run.starts[3] === 1 ? { pass: "no start from the same list" } : { fail: `${run.starts[3]} starts from the same list, expected 1` });
const cachedOnly = await reconcile([{ row: "ready", revision: 1 }, { row: "ready", revision: 2, cached: true, before: removedHere }, { row: "ready", revision: 2 }]);
cell("guard: a list from before the removal doesn't bring the space back, and a new one does", cachedOnly, run => run.starts[2] === 2,
  run => run.starts[1] === 1 ? { pass: "no start from the earlier list, one from the new one" } : { fail: `${run.starts[1]} starts from the earlier list, expected 1` });

const scoped = await reconcile([{ row: "ready", revision: 1 }], "alpha", true);
cell("log: a start the broker refuses for the spawn scope leaves exactly one line, with the fixed text", scoped, run => run.starts[0] === 1,
  run => run.lines.length === 1 && run.lines[0] === sentence("alpha", "the broker refused the Manager status request") ? { pass: "one line, the fixed text with the space's name" }
    : { fail: `${run.lines.length} lines for one refused start, or a line that is not the fixed text` });

const written = await newLines();
if (written === undefined) report("log: one failed attempt leaves exactly one line, with the fixed text", "NOT REACHED", "the daemon did not reach the failed attempt");
else report("log: one failed attempt leaves exactly one line, with the fixed text", written.length === 1 && written[0] === sentence("alpha", "account space is currently unavailable") ? "PASS" : "FAIL",
  written.length === 1 && written[0] === sentence("alpha", "account space is currently unavailable") ? "one line, the fixed text with the space's name" : `${written.length} lines for one failed attempt, or a line that is not the fixed text`);

cell("log: a space that a registration made here by hand holds is named as the reason", twoAccounts, run => run.lines.length > 0,
  run => run.lines[0] === sentence("alpha", "a different local registration owns this space name") ? { pass: "the line says what holds the name" } : { fail: "the line does not say what holds the name" });

// The slug is the account host's text. A name that is not a space name must not reach the log line.
const unsafe = await reconcile([{ row: "unavailable", revision: 1 }], "al\npha");
cell("log: a slug with a line break gives one line that does not name it", unsafe, run => run.lines.length > 0,
  run => run.lines.length === 1 && run.lines[0] === sentence("a space", "account space is currently unavailable") ? { pass: "one line, the fixed text for an unnamed space" }
    : { fail: `${run.lines.length} lines, or a line that is not the fixed text for an unnamed space` });

emitSentinel({ passed, failed });
process.exitCode = status;
