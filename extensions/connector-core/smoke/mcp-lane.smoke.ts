/**
 * The MCP change lane (SPEC 13.22, revision 17) against a fake connector, the consent a seat reads
 * from its launch, and the redacting wrapper, with no broker. Every case runs with its control in
 * the same run. Secret-shaped values are canaries, and no reply, record or log line may carry one.
 *
 * Run: pnpm smoke:mcp-lane
 */
import { inspect } from "node:util";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CONTRACTS, AGENT_MCP_RECORDS_MAX, AGENT_MCP_STUCK_MS, type McpChangeInput, type McpConsent, type McpEvidence } from "@cotal-ai/core";
import { Confidential } from "../src/confidential.js";
import { keptSignInKey, protectedBroker, protectedConnection } from "@cotal-ai/core";
import { MCP_CONSENT_ENV, launchConsent, mcpOffNow } from "../src/mcp-consent.js";
import { launchEnv } from "../src/launch.js";
import { McpLane, McpRefused, type McpApplyRequest, type McpDispatcher } from "../src/mcp-lane.js";
import { mcpLaneFor } from "../src/agent-native.js";
import { openAgentEndpoint } from "../src/agent-endpoint.js";
import { NativeLane } from "../src/native-lane.js";

const { check, finish } = createSuite();
const RID = "r".repeat(36);
const RT = { id: RID, startedAt: 1 };
const OWNER = `u_${"a".repeat(26)}.web.${"w".repeat(26)}`;
let envelopes = 0;
const caller = (extra: Partial<{ self: boolean; runtimeId: string; envelopeId: string }> = {}) =>
  ({ self: false, caller: OWNER, envelopeId: `env${++envelopes}`, runtimeId: RID, ...extra });
const budget = (deadlineMs = 25_000) => ({ deadlineMs, receivedAt: performance.now() });
const ROW = "m".repeat(16);
const logs: string[] = [];
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (over: Record<string, unknown> = {}) => ({
  name: "docs", server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});
const leaks = (v: unknown) => JSON.stringify(v ?? null).includes(CANARY) || logs.some((l) => l.includes(CANARY));

{
  const c = new Confidential({ value: CANARY });
  check("a Confidential prints, inspects and serializes as [redacted]; reveal returns the value",
    `${c}` === "[redacted]" && JSON.stringify({ c }) === '{"c":"[redacted]"}' && !inspect(c).includes(CANARY) && c.reveal().value === CANARY);
}

// ── the consent (the computer's user lets Cloud run MCP servers here) ──
console.log("\nconsent");
{
  check("a launch the Manager pinned with consent on reads allowed; consent off, no key and any other value read off",
    launchConsent({ [MCP_CONSENT_ENV]: "1" }) === "allowed" && launchConsent({ [MCP_CONSENT_ENV]: "0" }) === "off"
    && launchConsent({}) === "off" && launchConsent({ [MCP_CONSENT_ENV]: "yes" }) === "off");
  check("the seat key is a COTAL_ name, which spawn.env cannot list: a persona cannot set it",
    MCP_CONSENT_ENV.startsWith("COTAL_")
    && (() => { try { launchEnv({ envAllow: [MCP_CONSENT_ENV] }, { [MCP_CONSENT_ENV]: "1" }); return false; } catch { return true; } })());
}

{
  // The lane reads no env: a process whose env carries the key, as a seat's shell passes it on, still
  // gets only what its connector hands over. A personal or linked connect hands over nothing (off).
  const prior = process.env[MCP_CONSENT_ENV];
  process.env[MCP_CONSENT_ENV] = "1";
  const native = new NativeLane({ warn: () => {} });
  const personal = mcpLaneFor("p".repeat(36), native, { warn: () => {}, consent: "off" });
  const launched = mcpLaneFor("q".repeat(36), native, { warn: () => {}, consent: launchConsent({ [MCP_CONSENT_ENV]: "1" }) });
  const cellsOf = (lane: McpLane, id: string) => {
    lane.bindRuntime({ id, startedAt: 1 });
    lane.attach(fake(), () => true);
    const a = lane.templates({ runtimeId: id }, caller({ runtimeId: id }));
    if (!a.ok) throw new Error(a.reason);
    return a.data;
  };
  const p = cellsOf(personal, "p".repeat(36));
  const m = cellsOf(launched, "q".repeat(36));
  if (prior === undefined) delete process.env[MCP_CONSENT_ENV]; else process.env[MCP_CONSENT_ENV] = prior;
  check("a personal connect whose env carries COTAL_MCP_FROM_CLOUD=1 offers no create (control: a launched seat whose launch carries the consent serves one)",
    p.consent === "off" && p.templates.every((t) => typeof t.availability === "object")
    && m.consent === "allowed" && m.templates.some((t) => t.availability === "enabled"), { p: p.consent, m: m.consent });
}

// ── the broker connection ──
console.log("\nbroker connection");
{
  check("plaintext to a remote broker is not protected; the same broker with TLS is",
    !protectedBroker("nats://broker.example.test:4222", false) && protectedBroker("nats://broker.example.test:4222", true));
  check("a loopback broker is protected without TLS: localhost, 127.x, ::1 and a bare host:port",
    protectedBroker("nats://127.0.0.1:4222", false) && protectedBroker("nats://localhost:4222", false) && protectedBroker("nats://[::1]:4222", false)
    && protectedBroker("127.0.0.2:4222", false) && protectedBroker("wss://broker.example.test", false));
  check("a list with one remote plaintext server is not protected; an empty or broken list is not either",
    !protectedBroker("nats://127.0.0.1:4222,nats://10.0.0.5:4222", false) && !protectedBroker("", false) && !protectedBroker("nats://[bad", false)
    && !protectedBroker("nats://127.0.0.1.example.test:4222", false));
}

// ── the lane ──
console.log("\nlane");
interface Fake extends McpDispatcher { calls: McpApplyRequest[]; next?: (r: McpApplyRequest) => Promise<McpEvidence> }
function fake(): Fake {
  const f: Fake = {
    calls: [],
    cells: () => ({
      templates: [
        { transport: "stdio", persistence: [{ value: "session", effect: "now" }], fields: { cwd: false, env: true, headers: false, ref: ["session"] }, availability: "enabled" },
        { transport: "http", persistence: [{ value: "session", effect: "now" }, { value: "saved", effect: "next-start" }], fields: { cwd: false, env: false, headers: true, ref: ["saved"] }, availability: "enabled" },
      ],
      changes: [
        { op: "enable", persistence: [{ value: "session", effect: "now" }], availability: "enabled" },
        { op: "disable", persistence: [{ value: "session", effect: "now" }], availability: "enabled" },
        { op: "remove", persistence: [{ value: "session", effect: "now" }], availability: "enabled" },
      ],
    }),
    apply(r) {
      f.calls.push(r);
      if (f.next) return f.next(r);
      // A connector calls the fence right before its native write.
      r.fence();
      return Promise.resolve({ durable: "not-applicable", live: "proved" });
    },
  };
  return f;
}
function open(o: { consent?: McpConsent; denied?: () => boolean; sealed?: boolean; d?: Fake; asleep?: () => boolean } = {}) {
  let consent: McpConsent = o.consent ?? "allowed";
  const rows = { mcpRow: (revision: string, id: string) => (revision !== "v".repeat(16) ? "stale" as const : id === ROW ? "ok" as const : "not-found" as const) };
  const d = o.d ?? fake();
  const l = new McpLane(rows, { consent: () => consent, denied: o.denied, warn: (m) => logs.push(m) });
  l.bindRuntime(RT);
  const sealed = o.sealed ?? true;
  const detach = l.attach(d, () => sealed, () => o.asleep?.() === true);
  const tpl = () => { const a = l.templates({ runtimeId: RID }, caller()); if (!a.ok) throw new Error(a.reason); return a.data; };
  return { l, d, detach, tpl, setConsent: (a: McpConsent) => { consent = a; } };
}
const create = (templates: string, k: number, over: Partial<McpChangeInput> & Record<string, unknown> = {}) =>
  ({ runtimeId: RID, key: key(k), templates, op: "create", persistence: "session", definition: defn(), ...over }) as McpChangeInput;
const change = (templates: string, k: number, op: "enable" | "disable" | "remove", resourceId = ROW) =>
  ({ runtimeId: RID, key: key(k), templates, op, persistence: "session", revision: "v".repeat(16), resourceId }) as McpChangeInput;
const verdict = (a: { ok: boolean; reason?: string; code?: string; data?: { state: { status: string } } }) =>
  a.ok ? a.data!.state.status : `${a.code}/${a.reason}`;

{
  let asleep = true;
  const { l, d, tpl } = open({ asleep: () => asleep });
  const late = verdict(await l.change(create(tpl().revision, 900), budget(), caller()) as never);
  check("a change after the agent agreed to sleep is unavailable, stopping, and reaches no harness", late === "unavailable/stopping" && d.calls.length === 0, late);
  const both = verdict(await l.change(create(tpl().revision + 1, 901), budget(), caller()) as never);
  check("the sleep comes before a stale page in the order of the refusals", both === "unavailable/stopping", both);
  const during = tpl();
  asleep = false;
  const after = tpl();
  const off = open({ asleep: () => true, consent: "off" }).tpl();
  check("a cell that stays locked after the sleep keeps its own reason",
    off.templates.every((c) => typeof c.availability === "object" && !c.availability.locked.includes("about to sleep")), off.templates);
  check("the page shows every cell locked while the agent is about to sleep, under a revision of its own",
    [...during.templates, ...during.changes].every((c) => typeof c.availability === "object")
    && [...after.templates, ...after.changes].some((c) => c.availability === "enabled") && during.revision !== after.revision, { during, after });
  const taken = verdict(await l.change(create(tpl().revision, 900), budget(), caller()) as never);
  check("control: the same key is taken once the agent goes on", taken === "applied" && d.calls.length === 1 && !l.changing, taken);
  d.next = async (r) => { asleep = true; r.fence(); return { durable: "not-applicable", live: "proved" }; };
  const caught = await l.change(create(tpl().revision, 902, { definition: defn({ name: "late" }) }), budget(), caller());
  check("a sleep agreed after admission is caught by the fence before the write: refused stopping, not executed",
    JSON.stringify(caught).includes('"reason":"stopping","executed":false'), caught);
}

{
  // The agent endpoint asks the live connection on each request (Z2): an encrypted remote transport
  // serves, a reconnect to a plaintext remote stops serving and a request is refused transport, and
  // loopback serves.
  let live = { server: "broker.example.test:443", encrypted: true as boolean | undefined };
  const nc = { getServer: () => live.server, get protocol() { return { transport: live.encrypted === undefined ? {} : { isEncrypted: () => live.encrypted } }; } };
  let handlers: { command: string; handler: (ctx: unknown) => unknown }[] = [];
  const ep = {
    maxPayload: 1 << 20, on() {}, off() {}, nextPromptsSeq: () => 0,
    setPromptsPresence: async () => {}, setSentPresence: async () => {}, setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {},
    nextSentSeqStart: () => 0, noteSentSeq: () => {}, setAgentEndpointPresence: async () => {},
    runtimeId: "z".repeat(36),
    connectionProtected: () => protectedConnection(nc),
    servePrincipal: (spec: { handlers: typeof handlers }) => { handlers = spec.handlers; return { ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} }; },
  };
  const d = fake();
  const served = await openAgentEndpoint(ep as never, { warn: () => {}, authed: true, mcpConsent: "allowed", dispatcher: { targets: new Set(["command"]), list: async () => [], dispatch: async () => {}, mcp: d } });
  const lane = mcpLaneFor("z".repeat(36), new NativeLane({ warn: () => {} }), { warn: () => {}, consent: "allowed" });
  const tplNow = () => lane.templates({ runtimeId: "z".repeat(36) }, caller({ runtimeId: "z".repeat(36) }));
  const encryptedRemote = tplNow();
  live = { server: "10.1.2.3:4222", encrypted: false };
  const plainRemote = tplNow();
  const refused = await lane.change({ ...create("r".repeat(16), 77), runtimeId: "z".repeat(36) }, budget(), caller({ runtimeId: "z".repeat(36) }));
  live = { server: "127.0.0.1:4222", encrypted: false };
  const loopback = tplNow();
  await served.close();
  check("the agent's MCP lane follows the live connection: an encrypted remote serves, a reconnect to a plaintext remote is refused transport, loopback serves (control)",
    encryptedRemote.ok && !plainRemote.ok && plainRemote.reason === "transport" && verdict(refused as never) === "unimplemented/transport" && loopback.ok,
    { plainRemote, refused });
}

{
  const plain = open({ sealed: false });
  check("on a connection without verified TLS every MCP command is unimplemented; on a TLS one it is served",
    verdict(plain.l.templates({ runtimeId: RID }, caller()) as never) === "unimplemented/transport" && open().tpl().templates.length === 2);
  const { l, d, tpl } = open();
  const t = tpl();
  check("templates carry no definition and validate", AGENT_CONTRACTS["mcp-templates"].output.validate(t) && t.consent === "allowed");
  const a = await l.change(create(t.revision, 1), budget(), caller());
  check("a session http create with a header value is applied with live proof", verdict(a as never) === "applied" && a.ok && a.data.evidence?.live === "proved", a);
  check("the connector got the definition wrapped, and the reply, the record and the logs hold no canary",
    d.calls[0]?.definition instanceof Confidential && !leaks(a) && !leaks(l.state({ runtimeId: RID, key: key(1) }, caller())));
  check("the reply validates against the output schema", a.ok && AGENT_CONTRACTS["mcp-change"].output.validate(a.data));
  const bad = await l.change(create(t.revision, 2, { definition: defn({ server: { transport: "http", url: "https://a.test", headers: { Host: { value: CANARY } } } }) }), budget(), caller());
  check("a forbidden header name is refused bad-request definition, binds no key, and holds no canary",
    verdict(bad as never) === "bad-request/definition" && !leaks(bad) && !l.state({ runtimeId: RID, key: key(2) }, caller()).ok);
  const stdioCwd = await l.change(create(t.revision, 3, { definition: { name: "fs", server: { transport: "stdio", command: "srv", cwd: "/tmp" } } }), budget(), caller());
  check("a field the cell does not carry is refused field-unsupported; the same server without it applies",
    verdict(stdioCwd as never) === "failed-precondition/field-unsupported"
    && verdict(await l.change(create(t.revision, 4, { definition: { name: "fs", server: { transport: "stdio", command: "srv" } } }), budget(), caller()) as never) === "applied");
  check("a persistence the cell does not offer is locked; one it offers applies",
    verdict(await l.change(change(t.revision, 5, "remove") as never, budget(), caller()) as never) === "applied"
    && verdict(await l.change({ ...change(t.revision, 6, "remove"), persistence: "saved" } as McpChangeInput, budget(), caller()) as never) === "failed-precondition/locked");
  check("a stale templates revision and a stale row revision are refused; a gone row is not-found",
    verdict(await l.change(create("s".repeat(16), 7), budget(), caller()) as never) === "failed-precondition/stale"
    && verdict(await l.change({ ...change(t.revision, 8, "disable"), revision: "x".repeat(16) } as McpChangeInput, budget(), caller()) as never) === "failed-precondition/stale"
    && verdict(await l.change(change(t.revision, 9, "disable", "n".repeat(16)), budget(), caller()) as never) === "not-found/not-found");
  check("a replace naming a gone row is stale-replace",
    verdict(await l.change(create(t.revision, 10, { replace: { revision: "v".repeat(16), resourceId: "n".repeat(16) } }), budget(), caller()) as never) === "failed-precondition/stale-replace");
  const same = caller();
  const r1 = await l.change(create(t.revision, 11), budget(), same);
  const r2 = await l.change(create(t.revision, 11), budget(), same);
  const other = await l.change(create(t.revision, 11, { definition: defn({ name: "other" }) }), budget(), caller());
  check("a replay answers the record; the same key with another body is bad-request", verdict(r1 as never) === "applied" && verdict(r2 as never) === "applied" && d.calls.length === 4 && verdict(other as never) === "bad-request/schema");
  const refHttp = (persistence: "session" | "saved", k: number) => create(t.revision, k, { persistence,
    definition: defn({ name: `r${k}`, server: { transport: "http", url: "https://a.test", headers: { Authorization: { ref: "MY_TOKEN" } } } }) });
  // A saved change is proved by its saved write, so the fake answers the saved control as a connector
  // with a saved store would.
  d.next = async (r) => { r.fence(); return r.persistence === "saved" ? { durable: "proved", live: "next-start" } : { durable: "not-applicable", live: "proved" }; };
  const refSession = verdict(await l.change(refHttp("session", 43), budget(), caller()) as never);
  const refSaved = verdict(await l.change(refHttp("saved", 44), budget(), caller()) as never);
  d.next = undefined;
  check("fields.ref lists the persistence values that take a reference: an http session create with a ref is field-unsupported where ref is [saved]; control: the saved one applies",
    refSession === "failed-precondition/field-unsupported" && refSaved === "applied", { refSession, refSaved });
  check("a create named cotal or cotal-x is refused locked, not definition; control: docs is created",
    verdict(await l.change(create(t.revision, 40, { definition: defn({ name: "cotal" }) }), budget(), caller()) as never) === "failed-precondition/locked"
    && verdict(await l.change(create(t.revision, 41, { definition: defn({ name: "cotal-x" }) }), budget(), caller()) as never) === "failed-precondition/locked"
    && verdict(await l.change(create(t.revision, 42, { definition: defn({ name: "docs2" }) }), budget(), caller()) as never) === "applied");
  check("the agent itself and another runtime are refused",
    verdict(await l.change(create(t.revision, 12), budget(), caller({ self: true })) as never) === "permission-denied/self"
    && verdict(await l.change(create(t.revision, 13), budget(), caller({ runtimeId: "z" })) as never) === "failed-precondition/runtime");
  check("mcp-change-state answers only MCP records: an unknown key is not-found", verdict(l.state({ runtimeId: RID, key: key(99) }, caller()) as never) === "not-found/not-found");
}
{
  const { l, d, tpl, setConsent } = open({ consent: "off" });
  const t = tpl();
  check("with the consent off create and enable are locked in the templates, disable and remove are not",
    t.consent === "off" && t.templates.every((x) => typeof x.availability === "object")
    && t.changes.map((c) => `${c.op}:${typeof c.availability === "object" ? "locked" : "on"}`).join() === "enable:locked,disable:on,remove:on");
  check("with the consent off create and enable are refused consent, and disable still runs",
    verdict(await l.change(create(t.revision, 1), budget(), caller()) as never) === "failed-precondition/consent"
    && verdict(await l.change(change(t.revision, 2, "enable"), budget(), caller()) as never) === "failed-precondition/consent"
    && verdict(await l.change(change(t.revision, 3, "disable"), budget(), caller()) as never) === "applied" && d.calls.length === 1);
  setConsent("off");
  const u = tpl();
  const before = d.calls.length;
  const unknown = verdict(await l.change(create(u.revision, 4), budget(), caller()) as never);
  const offDispatched = d.calls.length !== before;
  setConsent("allowed");
  check("consent off (or no Manager) refuses a create before dispatch, naming `cotal host mcp`; consent on, the same create runs",
    unknown === "failed-precondition/consent" && !offDispatched
    && u.templates.every((x) => typeof x.availability === "object" && /`cotal host mcp`/.test(x.availability.locked))
    && verdict(await l.change(create(tpl().revision, 5), budget(), caller()) as never) === "applied");
}
{
  // The computer's user switches them off, or another account signs in, while the agent runs. The files
  // are the ones a Manager names.
  const dir = mkdtempSync(join(tmpdir(), "mcp-setting-")), files = [join(dir, "own.json"), join(dir, "user.json")];
  const signIns = join(dir, "sign-ins.json"), ME = "https://identity.example.test/api/auth", OTHER = "https://other.example.test/api/auth";
  const named = JSON.stringify({ settings: files, signIns: [signIns], known: [keptSignInKey(ME, "me"), keptSignInKey(ME, undefined)] });
  const whole = (session: { sub?: string }) => ({ token: "t", expiresAt: 1, ...session });
  const keep = (sessions: Record<string, { sub?: string }>) => writeFileSync(signIns, JSON.stringify({ ver: 1, sessions: Object.fromEntries(Object.entries(sessions).map(([idp, session]) => [idp, whole(session)])) }));
  const { l, d, tpl } = open({ denied: () => mcpOffNow(named) });
  check("no saved setting leaves a running agent as it was started", verdict(await l.change(create(tpl().revision, 1), budget(), caller()) as never) === "applied");
  const old = tpl().revision;
  writeFileSync(files[1]!, '{"v":1,"allow":false}');
  const off = tpl(), sent = d.calls.length;
  check("a deny locks create and enable at once, and disable and remove stay (control: they were open before)",
    off.consent === "off" && off.templates.every((x) => typeof x.availability === "object") && off.changes.map((c) => `${c.op}:${typeof c.availability === "object" ? "locked" : "on"}`).join() === "enable:locked,disable:on,remove:on", off);
  const refused = [await l.change(create(off.revision, 2), budget(), caller()), await l.change(change(off.revision, 3, "enable"), budget(), caller()), await l.change(create(old, 4), budget(), caller())].map((a) => verdict(a as never));
  check("a create and an enable are refused and reach no harness, from a page read before the deny too",
    refused.join() === "failed-precondition/consent,failed-precondition/consent,failed-precondition/stale" && d.calls.length === sent, refused);
  d.next = async (r) => { r.fence({ runs: true }); return { durable: "not-applicable", live: "proved" }; };
  check("a remove that restarts the servers beside it still runs", verdict(await l.change(change(off.revision, 5, "remove"), budget(), caller()) as never) === "applied");
  rmSync(files[1]!);
  d.next = async (r) => { writeFileSync(files[0]!, "{"); r.fence(); return { durable: "not-applicable", live: "proved" }; };
  const late = await l.change(create(tpl().revision, 6), budget(), caller());
  check("a setting that turns unreadable between the page and the write stops the write", JSON.stringify(late).includes('"reason":"consent","executed":false'), late);
  writeFileSync(files[0]!, '{"v":1,"allow":true}'); d.next = undefined;
  check("after allow the agent adds again (control for the two before)", verdict(await l.change(create(tpl().revision, 7), budget(), caller()) as never) === "applied");
  const { l: never, tpl: shown } = open({ consent: "off", denied: () => mcpOffNow(named) });
  check("but an agent started with it off stays off", verdict(await never.change(create(shown().revision, 8), budget(), caller()) as never) === "failed-precondition/consent");
  keep({ [ME]: { sub: "me" } });
  check("the sign-in of the launch changes nothing", verdict(await l.change(create(tpl().revision, 9), budget(), caller()) as never) === "applied");
  keep({ [ME]: { sub: "me" }, [OTHER]: { sub: "you" } });
  const second = tpl();
  check("another account that signs in while the agent runs refuses a create and an enable (control: they ran)", second.consent === "off"
    && verdict(await l.change(create(second.revision, 10), budget(), caller()) as never) === "failed-precondition/consent"
    && verdict(await l.change(change(second.revision, 11, "enable"), budget(), caller()) as never) === "failed-precondition/consent");
  check("and leaves a remove", verdict(await l.change(change(second.revision, 12, "remove"), budget(), caller()) as never) === "applied");
  keep({ [ME]: { sub: "you" } });
  check("so does one that replaced the sign-in at the same server", tpl().consent === "off");
  keep({ [ME]: { sub: "me" } });
  check("after that the agent adds again", verdict(await l.change(create(tpl().revision, 13), budget(), caller()) as never) === "applied");
  d.next = async (r) => { keep({ [ME]: { sub: "me" }, [OTHER]: { sub: "you" } }); r.fence(); return { durable: "not-applicable", live: "proved" }; };
  const between = await l.change(create(tpl().revision, 14), budget(), caller());
  check("a sign-in between the page and the write stops the write", JSON.stringify(between).includes('"reason":"consent","executed":false'), between);
  rmSync(signIns); d.next = undefined;
  check("signed out altogether is nobody else", tpl().consent === "allowed");
  const look = (sessions: unknown) => { writeFileSync(signIns, typeof sessions === "string" ? sessions : JSON.stringify(sessions)); return mcpOffNow(named); };
  check("a sign-in without an account counts only when it was not there at the launch", !look({ ver: 1, sessions: { [ME]: whole({}) } }) && look({ ver: 1, sessions: { [OTHER]: whole({}) } }));
  check("a sign-in file that cannot be read counts as another account", ["{", "null", "{}", { ver: 2, sessions: {} }, { ver: 1 }, { ver: 1, sessions: { [ME]: null } },
    ...[5, true, "", [], { sub: "me" }, { ...whole({ sub: "me" }), token: "" }, { ...whole({ sub: "me" }), token: 5 }, { ...whole({ sub: "me" }), expiresAt: "soon" }].map((session) => ({ ver: 1, sessions: { [ME]: session } })),
    { ver: 1, sessions: [] }, { ver: 1, sessions: 5 }, { ver: 1, sessions: true }, { ver: 1, sessions: "" }].every(look) && !look({ ver: 1, sessions: { [ME]: whole({ sub: "me" }) } }) && !look({ ver: 1, sessions: {} }));
  check("so does a launch value whose list of known sign-ins is no list", [undefined, null, 1, "", keptSignInKey(ME, "me"), {}].every((known) => mcpOffNow(JSON.stringify({ settings: files, signIns: [signIns], known })))
    && !mcpOffNow(JSON.stringify({ settings: files, signIns: [signIns], known: [] })));
  {
    // A sign-in file also holds session tokens. None may leave the look: not in a page, an answer, a
    // record, what the harness gets or what the process prints, also when the file is damaged.
    const TOKEN = "not-a-real-token-7f3a", seen: unknown[] = [], saved = JSON.stringify({ ver: 1, sessions: { [ME]: { ...whole({ sub: "me" }), token: TOKEN }, [OTHER]: { ...whole({ sub: "you" }), token: TOKEN } } });
    const streams = [process.stdout, process.stderr] as const, writes = streams.map((stream) => stream.write);
    streams.forEach((stream) => { stream.write = ((text: unknown) => { seen.push(String(text)); return true; }) as typeof stream.write; });
    let refusals: string[];
    try {
      refusals = [];
      for (const [i, text] of [saved, saved.slice(0, -4), `${TOKEN}`].entries()) {
        writeFileSync(signIns, text);
        const page = tpl(), answer = await l.change(create(page.revision, 20 + i), budget(), caller());
        seen.push(page, answer, l.state({ runtimeId: RID, key: key(20 + i) }, caller())); refusals.push(verdict(answer as never));
      }
    } finally { streams.forEach((stream, i) => { stream.write = writes[i]!; }); }
    check("no token of a sign-in file leaves the look, also from a damaged file (control: the file holds it)",
      saved.includes(TOKEN) && refusals.every((v) => v === "failed-precondition/consent") && !JSON.stringify([seen, d.calls, named]).includes(TOKEN), refusals);
  }
  check("an agent whose Manager named nothing looks at nothing", !mcpOffNow(undefined) && !mcpOffNow('{"settings":[],"signIns":[],"known":[]}'));
  check("what cannot be read counts as a deny and stops nothing", ["{", "{}", "[]", '{"settings":[1],"signIns":[],"known":[]}', '{"settings":[""],"signIns":[],"known":[]}', '{"settings":[],"signIns":[""],"known":[]}'].every(mcpOffNow));
  rmSync(dir, { recursive: true });
}
{
  const { l, d, tpl } = open();
  const t = tpl();
  d.next = (r) => r.op === "create" ? Promise.reject(new McpRefused("exists")) : Promise.resolve({ durable: "not-applicable", live: "proved" });
  const exists = await l.change(create(t.revision, 1), budget(), caller());
  check("a name that exists without replace settles refused exists, not executed; a disable still applies",
    JSON.stringify(exists).includes('"reason":"exists","executed":false') && verdict(await l.change(change(t.revision, 9, "disable"), budget(), caller()) as never) === "applied", exists);
  d.next = () => Promise.reject(new Error(`native failure ${CANARY}`));
  const u = await l.change(create(t.revision, 2), budget(), caller());
  d.next = undefined;
  const after = verdict(await l.change(create(t.revision, 3), budget(), caller()) as never);
  check("a native error without proof settles a final unknown, and frees the slot for the next change",
    JSON.stringify(u).includes('"final":true') && !leaks(u) && after === "applied", { u, after });
}
{
  mock.timers.enable({ apis: ["setTimeout"] });
  const { l, d, tpl } = open();
  const t = tpl();
  // The change passes its fence, then its own write never returns.
  d.next = (r) => { r.fence(); return new Promise(() => {}); };
  const first = l.change(create(t.revision, 1), budget(), caller());
  mock.timers.tick(10_000); await flush();
  const a = await first;
  check("a call past the hand-over bound answers applying", JSON.stringify(a).includes('"applying"'));
  const held = l.changing;
  check("while it is with the harness a second change is busy",
    verdict(await l.change(create(t.revision, 2, { definition: defn({ name: "two" }) }), budget(), caller()) as never) === "unavailable/busy");
  const before = JSON.stringify(l.state({ runtimeId: RID, key: key(1) }, caller()));
  mock.timers.tick(AGENT_MCP_STUCK_MS); await flush();
  check("after 60 s every cell is locked with the restart reason", tpl().templates.every((x) => typeof x.availability === "object" && /restart/.test(x.availability.locked)));
  const after = JSON.stringify(l.state({ runtimeId: RID, key: key(1) }, caller()));
  check("only a restart helps then, so the change no longer keeps the agent from sleeping", held && !l.changing);
  check("the watchdog ends a hung change past its fence as a final unknown (control: it read applying before the watchdog)",
    before.includes('"applying"') && after.includes('"status":"unknown","final":true'), { before, after });
  mock.timers.reset();
}
{
  // A change still waiting for the writer (a sign-in OpenCode answers after 70 s) is refused busy at
  // 60 s, not executed, locks nothing and frees the lane's slot at once. A fresh change is admitted
  // then, waits for the writer and applies; the expired one makes no native call.
  mock.timers.enable({ apis: ["setTimeout"] });
  const { l, d, tpl } = open();
  const t = tpl();
  let release!: () => void;
  let tail: Promise<unknown> = new Promise<void>((r) => { release = r; });
  /** The connector's one writer: changes run one after another, behind the held sign-in. */
  const writer = <T>(run: () => Promise<T>): Promise<T> => { const next = tail.then(run, run); tail = next.then(() => undefined, () => undefined); return next; };
  const native: string[] = [];
  d.next = (r) => writer(async () => {
    if (r.expired()) throw new McpRefused("busy");
    native.push(`read:${r.key}`);
    r.fence();
    native.push(`write:${r.key}`);
    return { durable: "not-applicable", live: "proved" };
  });
  const queued = l.change(create(t.revision, 1), budget(600_000), caller());
  mock.timers.tick(AGENT_MCP_STUCK_MS); await flush();
  const at60 = JSON.stringify(l.state({ runtimeId: RID, key: key(1) }, caller()));
  const fresh = l.change(create(tpl().revision, 2, { definition: defn({ name: "after" }) }), budget(600_000), caller());
  await flush();
  const admitted = !JSON.stringify(l.state({ runtimeId: RID, key: key(2) }, caller())).includes('"busy"') && l.state({ runtimeId: RID, key: key(2) }, caller()).ok;
  mock.timers.tick(10_000); release(); await flush(); await queued; await fresh; await flush();
  const second = JSON.stringify(l.state({ runtimeId: RID, key: key(2) }, caller()));
  const unlocked = tpl().templates.every((x) => x.availability === "enabled");
  check("a change still waiting for the writer after 60 s is refused busy and frees the slot at once; a fresh change is admitted, waits for the writer and applies; the expired one makes no native call",
    at60.includes('"status":"refused","reason":"busy","executed":false') && admitted && second.includes('"status":"applied"')
    && native.join() === `read:${key(2)},write:${key(2)}` && unlocked, { at60, second, native });
  mock.timers.reset();
}
{
  // Control: a change past its fence keeps the slot until it settles.
  const { l, d, tpl } = open();
  const t = tpl();
  let finish!: () => void;
  d.next = (r) => { r.fence(); return new Promise((resolve) => { finish = () => resolve({ durable: "not-applicable", live: "proved" }); }); };
  const first = l.change(create(t.revision, 1), budget(), caller());
  await flush();
  const meanwhile = verdict(await l.change(create(t.revision, 2, { definition: defn({ name: "two" }) }), budget(), caller()) as never);
  finish(); await first; await flush();
  check("(control) a change past its fence keeps the slot until it settles: a second change meanwhile is busy", meanwhile === "unavailable/busy", meanwhile);
}
{
  const { l, d, tpl, setConsent } = open();
  const t = tpl();
  d.next = async (r) => { setConsent("off"); r.fence(); return { durable: "not-applicable", live: "proved" }; };
  const late = await l.change(create(t.revision, 1), budget(), caller());
  check("a consent turned off after admission is caught by the fence before the write: refused consent, not executed",
    JSON.stringify(late).includes('"reason":"consent","executed":false'), late);
  setConsent("allowed");
  d.next = undefined;
  check("(control) with the consent allowed the fence passes and the change applies", verdict(await l.change(create(tpl().revision, 2), budget(), caller()) as never) === "applied");
}
{
  const { l, tpl } = open();
  const t = tpl();
  for (let i = 0; i < AGENT_MCP_RECORDS_MAX; i++) await l.change(create(t.revision, 1000 + i, { definition: defn({ name: `s${i}` }) }), budget(), caller());
  check(`after ${AGENT_MCP_RECORDS_MAX} records a new change is resource-exhausted`,
    verdict(await l.change(create(t.revision, 5000), budget(), caller()) as never) === "resource-exhausted/records");
}

check("no log line carries the canary", !logs.some((l) => l.includes(CANARY)), logs);
finish();
