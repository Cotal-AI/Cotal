/**
 * The MCP change lane (SPEC 13.22, revision 17) against a fake connector, the account rule over a
 * temporary Cotal home, and the redacting wrapper, with no broker. Every case runs with its control in
 * the same run. Secret-shaped values are canaries, and no reply, record or log line may carry one.
 *
 * Run: pnpm smoke:mcp-lane
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CONTRACTS, AGENT_MCP_RECORDS_MAX, AGENT_MCP_STUCK_MS, type HostAccount, type McpChangeInput, type McpEvidence } from "@cotal-ai/core";
import { Confidential } from "../src/confidential.js";
import { protectedBroker } from "@cotal-ai/core";
import { SESSION_DIRECTORY_ENV, accountKey, hostAccount, signInDirectory, spaceOwnerKey } from "../src/host-account.js";
import { McpLane, McpRefused, type McpApplyRequest, type McpDispatcher } from "../src/mcp-lane.js";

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

// ── the account rule ──
console.log("\naccount");
{
  const OWNER = accountKey("https://idp.example.test", "sub-alice");
  const home = (sessions: Record<string, unknown> | undefined, retained: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), "cotal-mcp-acct-"));
    if (sessions) writeFileSync(join(dir, "idp-sessions.json"), JSON.stringify({ ver: 1, sessions }));
    for (const r of retained) mkdirSync(join(dir, "daemon", "accounts", r), { recursive: true });
    return dir;
  };
  const alice = { "https://idp.example.test/api/auth": { token: CANARY, sub: "sub-alice" } };
  const bob = { "https://idp2.example.test/api/auth": { token: CANARY, sub: "sub-bob" } };
  check("one sign-in that matches the caller's space owner serves", hostAccount(OWNER, home(alice)) === "single-owner");
  check("two sign-ins refuse", hostAccount(OWNER, home({ ...alice, ...bob })) === "shared");
  check("one sign-in for another owner refuses", hostAccount(OWNER, home(bob)) === "unknown");
  check("no registry refuses, and an empty one refuses", hostAccount(OWNER, home(undefined)) === "unknown" && hostAccount(OWNER, home({})) === "unknown");
  check("a space with no recorded owner refuses even with one sign-in", hostAccount(undefined, home(alice)) === "unknown");
  check("a retained account directory with no sign-in does not block the one signed-in owner",
    hostAccount(OWNER, home(alice, ["b".repeat(64), "c".repeat(64)])) === "single-owner");
  const separate = home(alice);
  check("a separate state home is read through COTAL_SESSION_DIRECTORY; without it the Cotal home is read",
    signInDirectory({ [SESSION_DIRECTORY_ENV]: separate, COTAL_HOME: "/nowhere" }) === separate && signInDirectory({ COTAL_HOME: "/h" }) === "/h"
    && hostAccount(OWNER, signInDirectory({ [SESSION_DIRECTORY_ENV]: separate })) === "single-owner");
  const reg = mkdtempSync(join(tmpdir(), "cotal-mcp-reg-"));
  mkdirSync(join(reg, "meshes"));
  writeFileSync(join(reg, "meshes", `space.${Buffer.from("team", "utf8").toString("hex")}.json`), JSON.stringify({ space: "team", catalogOwner: OWNER }));
  check("the space owner comes from the space record's catalogOwner; another space has none",
    spaceOwnerKey("team", reg) === OWNER && spaceOwnerKey("other", reg) === undefined);
  check("no account value reaches a log", !logs.some((l) => l.includes(CANARY)));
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
        { transport: "stdio", persistence: [{ value: "session", effect: "now" }], fields: { cwd: false, env: true, headers: false, ref: true }, availability: "enabled" },
        { transport: "http", persistence: [{ value: "session", effect: "now" }, { value: "saved", effect: "next-start" }], fields: { cwd: false, env: false, headers: true, ref: true }, availability: "enabled" },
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
function open(o: { account?: HostAccount; sealed?: boolean; d?: Fake } = {}) {
  let account: HostAccount = o.account ?? "single-owner";
  const rows = { mcpRow: (revision: string, id: string) => (revision !== "v".repeat(16) ? "stale" as const : id === ROW ? "ok" as const : "not-found" as const) };
  const d = o.d ?? fake();
  const l = new McpLane(rows, { account: () => account, warn: (m) => logs.push(m) });
  l.bindRuntime(RT);
  const detach = l.attach(d, o.sealed ?? true);
  const tpl = () => { const a = l.templates({ runtimeId: RID }, caller()); if (!a.ok) throw new Error(a.reason); return a.data; };
  return { l, d, detach, tpl, setAccount: (a: HostAccount) => { account = a; } };
}
const create = (templates: string, k: number, over: Partial<McpChangeInput> & Record<string, unknown> = {}) =>
  ({ runtimeId: RID, key: key(k), templates, op: "create", persistence: "session", definition: defn(), ...over }) as McpChangeInput;
const change = (templates: string, k: number, op: "enable" | "disable" | "remove", resourceId = ROW) =>
  ({ runtimeId: RID, key: key(k), templates, op, persistence: "session", revision: "v".repeat(16), resourceId }) as McpChangeInput;
const verdict = (a: { ok: boolean; reason?: string; code?: string; data?: { state: { status: string } } }) =>
  a.ok ? a.data!.state.status : `${a.code}/${a.reason}`;

{
  const plain = open({ sealed: false });
  check("on a connection without verified TLS every MCP command is unimplemented; on a TLS one it is served",
    verdict(plain.l.templates({ runtimeId: RID }, caller()) as never) === "unimplemented/transport" && open().tpl().templates.length === 2);
  const { l, d, tpl } = open();
  const t = tpl();
  check("templates carry no definition and validate", AGENT_CONTRACTS["mcp-templates"].output.validate(t) && t.hostAccount === "single-owner");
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
  check("the agent itself and another runtime are refused",
    verdict(await l.change(create(t.revision, 12), budget(), caller({ self: true })) as never) === "permission-denied/self"
    && verdict(await l.change(create(t.revision, 13), budget(), caller({ runtimeId: "z" })) as never) === "failed-precondition/runtime");
  check("mcp-change-state answers only MCP records: an unknown key is not-found", verdict(l.state({ runtimeId: RID, key: key(99) }, caller()) as never) === "not-found/not-found");
}
{
  const { l, d, tpl, setAccount } = open({ account: "shared" });
  const t = tpl();
  check("on a shared account create and enable are locked in the templates, disable and remove are not",
    t.hostAccount === "shared" && t.templates.every((x) => typeof x.availability === "object")
    && t.changes.map((c) => `${c.op}:${typeof c.availability === "object" ? "locked" : "on"}`).join() === "enable:locked,disable:on,remove:on");
  check("a shared account refuses create and enable with shared-account, and still runs disable",
    verdict(await l.change(create(t.revision, 1), budget(), caller()) as never) === "failed-precondition/shared-account"
    && verdict(await l.change(change(t.revision, 2, "enable"), budget(), caller()) as never) === "failed-precondition/shared-account"
    && verdict(await l.change(change(t.revision, 3, "disable"), budget(), caller()) as never) === "applied" && d.calls.length === 1);
  setAccount("unknown");
  const u = tpl();
  const unknown = verdict(await l.change(create(u.revision, 4), budget(), caller()) as never);
  setAccount("single-owner");
  check("an unknown account refuses create; the same create on a single-owner account applies",
    unknown === "failed-precondition/shared-account" && verdict(await l.change(create(tpl().revision, 5), budget(), caller()) as never) === "applied");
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
  d.next = () => new Promise(() => {});
  const first = l.change(create(t.revision, 1), budget(), caller());
  mock.timers.tick(10_000); await flush();
  const a = await first;
  check("a call past the hand-over bound answers applying", JSON.stringify(a).includes('"applying"'));
  check("while it is with the harness a second change is busy",
    verdict(await l.change(create(t.revision, 2, { definition: defn({ name: "two" }) }), budget(), caller()) as never) === "unavailable/busy");
  const before = JSON.stringify(l.state({ runtimeId: RID, key: key(1) }, caller()));
  mock.timers.tick(AGENT_MCP_STUCK_MS); await flush();
  check("after 60 s every cell is locked with the restart reason", tpl().templates.every((x) => typeof x.availability === "object" && /restart/.test(x.availability.locked)));
  const after = JSON.stringify(l.state({ runtimeId: RID, key: key(1) }, caller()));
  check("the watchdog ends a hung change as a final unknown (control: it read applying before the watchdog)",
    before.includes('"applying"') && after.includes('"status":"unknown","final":true'), { before, after });
  mock.timers.reset();
}
{
  const { l, d, tpl, setAccount } = open();
  const t = tpl();
  d.next = async (r) => { setAccount("shared"); r.fence(); return { durable: "not-applicable", live: "proved" }; };
  const late = await l.change(create(t.revision, 1), budget(), caller());
  check("an account that becomes shared after admission is caught by the fence before the write: refused shared-account, not executed",
    JSON.stringify(late).includes('"reason":"shared-account","executed":false'), late);
  setAccount("single-owner");
  d.next = undefined;
  check("(control) on a single-owner account the fence passes and the change applies", verdict(await l.change(create(tpl().revision, 2), budget(), caller()) as never) === "applied");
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
