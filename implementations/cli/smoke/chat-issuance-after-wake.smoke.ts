/**
 * A static chat whose control instrument's issuance meets its own horizon. `mintControlInstrument`
 * fixes the instrument's expiry, which is its generation's horizon, five minutes out, before it awaits
 * anything; then it opens an issuer connection and stages the generation's evidence. When the clock
 * moves past that horizon between the two, as when the computer slept during the issuer connection,
 * the evidence store refuses the generation at its first check, before it writes anything:
 * "generation <g> expired at <h> (SPEC 13.15)". Nothing reaches the Manager, and today the chat is
 * refused with that sentence.
 *
 * No machine sleeps here. This process's Date.now moves only inside an issuance, never in the issuer
 * connection's own credential, and never outside the issuance. The broker, the Manager and the issuance
 * are real, and no product code is changed for the test. The moment is chosen by the frames on the
 * stack in the built code:
 *  - entry: the evidence store's own horizon check (`nowSec`, not inside `rowTtl`) and after it;
 *  - after-write: the second row's time-to-live (`rowTtl`), so the generation's evidence row is
 *    written and its attempt row is refused, which leaves the issuance uncertain.
 * A failed issuer teardown is made by failing `close()` on the issuer connection, after it closed.
 *
 * An open issues at most two instruments. Each issuance of an open gets its own clock mode: `entry`
 * (the store's entry check refuses the generation, nothing written), `after-write` (the generation's
 * evidence row is written, then a row write refuses), `dial-expired` (the issuance completes under a
 * clock 400 s early, so the broker sees the instrument as expired when it is dialed), or none.
 *
 *  1. Control: no clock jump; the chat opens with one issuance.
 *  2. entry: the chat opens with one fresh issuance, which starts only after the refused issuance's
 *     issuer connection has closed; the Manager admitted at most one session for that open.
 *  3. after-write: the issuance is uncertain; no second issuance, the refusal is kept.
 *  4. entry, entry: refused after two issuances with "The credential expired before this issuance
 *     recorded it. No chat-open request was sent."
 *  5. entry, dial-expired: refused after two issuances with "The connection did not open, and the
 *     credential has now expired. No chat-open request was sent."
 *  6. dial-expired, entry: refused after two issuances with the entry sentence of cell 4, which speaks
 *     of this issuance only, since the first one did write.
 *  7. entry, and the refused issuance's issuer connection fails to close: no second issuance.
 *
 * Runs against a detached static stack in a sandboxed COTAL_HOME. Needs `nats-server` on PATH and the
 * built workspace.
 * Run: pnpm smoke:chat-issuance-after-wake
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const PORT = await freePort();
const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
const home = mkdtempSync(join(tmpdir(), "cotal-chatissue-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-chatissue-root-"));
const configDir = join(home, "xdg");
const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" };
const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cli = (...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(process.execPath, [BIN, ...args], options);
};

for (const [key, value] of Object.entries(env)) process.env[key] = value;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !(key in env)) delete process.env[key];
process.chdir(root);
const workspace = await import("@cotal-ai/workspace");
const { openChatSession } = await import("@cotal-ai/workspace/chat");
const { dialerFor, mintCreds, newIdentity, standaloneConnectOpts } = await import("@cotal-ai/core");

const JUMP_MS = 400_000;
const ENTRY_SENTENCE = "The credential expired before this issuance recorded it. No chat-open request was sent.";
const DIAL_SENTENCE = "The connection did not open, and the credential has now expired. No chat-open request was sent.";
const words = { reopen: (channel: string) => `open a session on ${channel}`, answerOne: "answer one message" };
const control = { versionSkew: (detail: string) => detail, roster: async () => [] };

/**
 * The clock hook. An issuance is counted at its first read, the one `mintControlInstrument` makes itself
 * to fix the horizon; its mode is the open's next one. `dial-expired` reads SHIFT_MS early for the
 * whole issuance, the horizon read included. `entry` and `after-write` read JUMP_MS late from their
 * chosen read to the end of that issuance. The issuer connection's own credential (`openIssuerSession`)
 * and every read outside an issuance keep the real clock.
 */
type Mode = "none" | "dial-expired" | "entry" | "after-write";
const SHIFT_MS = 400_000;
const realNow = Date.now;
let modes: readonly Mode[] = [];
let mode: Mode = "none";
let issuances = 0;
let jumped = false;
let rowTtlReads = 0;
/** What happened, in order: each issuance's start and each issuer connection's close. */
let order: string[] = [];
Error.stackTraceLimit = 100;
Date.now = () => {
  const stack = new Error().stack ?? "";
  const frames = stack.split("\n");
  if (/^\s*at mintControlInstrument \(/.test(frames[2] ?? "")) {
    issuances++;
    order.push("issuance");
    mode = modes[issuances - 1] ?? "none";
    jumped = false;
    rowTtlReads = 0;
    return realNow.call(Date) - (mode === "dial-expired" ? SHIFT_MS : 0);
  }
  if (!/\bmintControlInstrument\b/.test(stack) || /\bopenIssuerSession\b/.test(stack)) return realNow.call(Date);
  if (mode === "dial-expired") return realNow.call(Date) - SHIFT_MS;
  const inRowTtl = /\browTtl\b/.test(stack);
  if (inRowTtl) rowTtlReads++;
  if (!jumped && mode === "entry" && /\bnowSec\b/.test(stack) && !inRowTtl) jumped = true;
  if (!jumped && mode === "after-write" && inRowTtl && rowTtlReads >= 2) jumped = true;
  return realNow.call(Date) + (jumped ? JUMP_MS : 0);
};

/** Fails the next issuer teardown, after the connection has closed. */
let failTeardown = false;

/** Open one static chat on `space` with `at` as its issuances' modes. Returns the outcome, how many
 *  issuances the open started, and the order of issuances and issuer closes. */
async function openChat(space: string, at: readonly Mode[]): Promise<{ ok: boolean; issued: number; order: string[]; error?: Error & { code?: string }; close?: () => Promise<unknown> }> {
  const target = workspace.resolveMeshTarget(root, { space });
  issuances = 0;
  modes = at;
  mode = "none";
  order = [];
  try {
    const session = await openChatSession(target, { mode: "auth", label: "issue-probe", subscribe: ["general"], allowPublish: ["general"] }, { words, control });
    const issued = issuances;
    modes = []; mode = "none";
    return { ok: true, issued, order: [...order], close: () => session.close() };
  } catch (e) {
    const issued = issuances;
    modes = []; mode = "none"; failTeardown = false;
    return { ok: false, issued, order: [...order], error: e as Error & { code?: string } };
  }
}

/** The chat_ slots the space's Manager lists. */
function chatSlots(space: string): string[] {
  const ps = cli("ps", "--slots", "--space", space, "--json");
  if (ps.status !== 0) return [];
  const items = (JSON.parse(ps.stdout) as { result?: { items?: { name: string; slotPhase: string }[] } }).result?.items ?? [];
  return items.filter((row) => row.name.startsWith("chat_") && row.slotPhase !== "retired").map((row) => row.name);
}

const show = (r: { ok: boolean; issued: number; error?: Error & { code?: string } }) => r.ok ? `opened; ${r.issued} issuance(s)` : `refused (${r.error?.code}): ${r.error?.message}; ${r.issued} issuance(s)`;
const horizonRefusal = /generation [0-9a-f]+ expired at \d+ \(SPEC 13\.15\)/;

try {
  const space = "chat-issue";
  check("the fixture space is prepared", cli("space", "create", space, "--json").status === 0);
  const up = cli("up", "--space", space, "--detach", "--server", `nats://127.0.0.1:${PORT}`);
  check("up --detach starts the static stack", up.status === 0, `${up.stdout}${up.stderr}`.slice(-800));
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    answered = cli("ps").status === 0;
    if (!answered) await sleep(2000);
  }
  check("the detached manager answers", answered);

  // The issuer connection's close, watched on the class every connection here shares: one probe
  // connection, on a credential this suite mints, names its prototype.
  {
    const target = workspace.resolveMeshTarget(root, { space });
    const creds = await mintCreds(target.auth!, newIdentity(), "issuer");
    const probe = await dialerFor(target.server)({ servers: target.server, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    let proto = Object.getPrototypeOf(probe) as { close: (...a: unknown[]) => Promise<void> };
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "close")) proto = Object.getPrototypeOf(proto);
    const realClose = proto.close;
    proto.close = async function (this: unknown, ...a: unknown[]) {
      const issuer = /\bwithIssuerSession\b/.test(new Error().stack ?? "");
      await realClose.apply(this, a);
      if (!issuer) return;
      order.push("issuer-closed");
      if (failTeardown) { failTeardown = false; throw new Error("fixture: the issuer connection failed to close"); }
    };
    await probe.close();
  }

  const plainOpen = await openChat(space, []);
  console.log(`no jump: ${show(plainOpen)}`);
  check("control: with no clock jump the chat opens with one issuance", plainOpen.ok && plainOpen.issued === 1, { error: plainOpen.error?.message, issued: plainOpen.issued });
  await plainOpen.close?.();

  const slotsBefore = chatSlots(space);
  const early = await openChat(space, ["entry"]);
  console.log(`entry: ${show(early)}; order ${early.order.join(" > ")}`);
  check("entry: the chat opens with one fresh issuance", early.ok && early.issued === 2, { ok: early.ok, code: early.error?.code, error: early.error?.message, issued: early.issued });
  check("entry: the fresh issuance starts only after the refused issuance's issuer connection closed",
    early.order.slice(0, 3).join(",") === "issuance,issuer-closed,issuance", early.order);
  const slotsAfter = chatSlots(space).filter((name) => !slotsBefore.includes(name));
  check("entry: the Manager admitted at most one session for that open", slotsAfter.length <= 1 && (!early.ok || slotsAfter.length === 1), slotsAfter);
  await early.close?.();

  const late = await openChat(space, ["after-write"]);
  console.log(`after-write: ${show(late)}`);
  check("after-write: the uncertain issuance starts no second issuance and keeps its refusal",
    !late.ok && late.issued === 1 && horizonRefusal.test(late.error?.message ?? ""), { ok: late.ok, code: late.error?.code, error: late.error?.message, issued: late.issued });

  for (const [at, sentence] of [[["entry", "entry"], ENTRY_SENTENCE], [["entry", "dial-expired"], DIAL_SENTENCE], [["dial-expired", "entry"], ENTRY_SENTENCE]] as const) {
    const r = await openChat(space, at);
    console.log(`${at.join(", ")}: ${show(r)}`);
    check(`${at.join(", ")}: refused after two issuances with the sentence for what is known`,
      !r.ok && r.issued === 2 && r.error?.message === sentence, { ok: r.ok, code: r.error?.code, error: r.error?.message, issued: r.issued });
    await r.close?.();
  }

  failTeardown = true;
  const torn = await openChat(space, ["entry"]);
  failTeardown = false;
  console.log(`entry with a failed issuer teardown: ${show(torn)}`);
  check("entry with a failed issuer teardown: no second issuance", !torn.ok && torn.issued === 1, { ok: torn.ok, code: torn.error?.code, error: torn.error?.message, issued: torn.issued });
} finally {
  Date.now = realNow;
  const down = cli("down", "--yes");
  check("down stops the stack", down.status === 0, `${down.stdout}${down.stderr}`.slice(-600));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
