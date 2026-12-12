/**
 * A static chat whose control credential ran out before the connection that carries chat-session-open
 * opened. The instrument's expiry is fixed when its issuance starts (`mintControlInstrument`), five
 * minutes out. When it has passed by the time the instrument is dialed, the broker refuses every
 * connect attempt, so no chat-open request reaches the Manager; the chat fails although a fresh
 * instrument, issued under the same authority and checks as the first, would open it.
 *
 * This covers that narrower case only: an issuance that finished, and a credential that ran out before
 * its connection opened. It is not a reproduction of a refusal raised inside the issuance itself.
 *
 * No machine sleeps here. While an instrument is issued, Date.now reads 400 s earlier (see the clock
 * hook below), so the issuance completes and records an expiry that the broker, on its own clock,
 * already sees as past. The Manager, the broker and the issuance are real, and no product code is
 * changed for the test.
 *
 *  1. Control: no clock shift; the chat opens with one instrument.
 *  2. The first instrument ran out before its connection opened: the chat opens with one fresh
 *     instrument.
 *  3. The Manager admitted at most one session for that open (one chat_ slot), so no chat-open
 *     request was sent twice.
 *  4. When the fresh instrument has run out as well, the chat is refused with "The connection did not
 *     open, and the credential has now expired. No chat-open request was sent.", the broker's own
 *     diagnostic stays in the refusal's native detail without credential data, and no third
 *     instrument is issued.
 *  5. A connect refused as unauthorized, not expired (credentials signed by another account's key,
 *     refused when the issuer connects), starts no second issuance and keeps its own refusal.
 *
 * Runs against a detached static stack in a sandboxed COTAL_HOME. Needs `nats-server` on PATH and
 * the built workspace.
 * Run: pnpm smoke:chat-open-after-wake
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const PORT = await freePort();
const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
const home = mkdtempSync(join(tmpdir(), "cotal-chatwake-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-chatwake-root-"));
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
const { createSpaceAuth } = await import("@cotal-ai/core");

/** The clock shift a sleep leaves behind, as this process sees it while an instrument is issued. */
const SHIFT_MS = 400_000;
const words = { reopen: (channel: string) => `open a session on ${channel}`, answerOne: "answer one message" };
const control = { versionSkew: (detail: string) => detail, roster: async () => [] };

/**
 * The clock hook. No product code is changed: this process's Date.now reads SHIFT_MS earlier while
 * it is called from inside a control instrument's issuance, for the first `shiftCalls` issuances of
 * an open. An issuance is recognised by its frames in the built code: its first read (the expiry it
 * fixes) is made directly by `mintControlInstrument`, and every later read of that issuance has it on
 * its awaited stack. The issuer connection's own credential (`openIssuerSession`) keeps the real
 * clock, so the issuer dials normally. The broker judges the instrument on its own clock, so an
 * instrument issued while the hook shifts is already expired when it is dialed: the state a computer
 * that slept between the issuance and the dial leaves.
 */
const realNow = Date.now;
let calls = 0;
let shiftCalls = 0;
let shiftThisCall = false;
Error.stackTraceLimit = 100;
Date.now = () => {
  const stack = new Error().stack ?? "";
  const frames = stack.split("\n");
  if (/^\s*at mintControlInstrument \(/.test(frames[2] ?? "")) {
    calls++;
    shiftThisCall = calls <= shiftCalls;
  }
  const inIssuance = /\bmintControlInstrument\b/.test(stack) && !/\bopenIssuerSession\b/.test(stack);
  return realNow.call(Date) - (inIssuance && shiftThisCall ? SHIFT_MS : 0);
};

/** Open one static chat on `space`, shifting the clock for its first `shifted` issuances. Returns the
 *  outcome and how many instruments the open issued. */
async function openChat(space: string, shifted: number, foreignAccount = false): Promise<{ ok: boolean; issued: number; error?: Error & { code?: string }; close?: () => Promise<unknown> }> {
  const resolved = workspace.resolveMeshTarget(root, { space });
  // The broker trusts only this space's own account, so credentials signed by another account's key
  // are refused at connect as unauthorized, not as expired. The issuance signs with the same key, so
  // this refusal comes at the issuer's connect, before any instrument exists.
  const target = foreignAccount && resolved.auth ? { ...resolved, auth: { ...resolved.auth, account: (await createSpaceAuth(space)).account } } : resolved;
  calls = 0;
  shiftCalls = shifted;
  shiftThisCall = false;
  try {
    const session = await openChatSession(target, { mode: "auth", label: "wake-probe", subscribe: ["general"], allowPublish: ["general"] }, { words, control });
    const issued = calls;
    shiftCalls = 0;
    return { ok: true, issued, close: () => session.close() };
  } catch (e) {
    const issued = calls;
    shiftCalls = 0;
    return { ok: false, issued, error: e as Error & { code?: string } };
  }
}

/** The chat_ slots the space's Manager lists. */
function chatSlots(space: string): string[] {
  const ps = cli("ps", "--slots", "--space", space, "--json");
  if (ps.status !== 0) return [];
  const items = (JSON.parse(ps.stdout) as { result?: { items?: { name: string; slotPhase: string }[] } }).result?.items ?? [];
  return items.filter((row) => row.name.startsWith("chat_") && row.slotPhase !== "retired").map((row) => row.name);
}

try {
  const space = "chat-wake";
  check("the fixture space is prepared", cli("space", "create", space, "--json").status === 0);
  const up = cli("up", "--space", space, "--detach", "--server", `nats://127.0.0.1:${PORT}`);
  check("up --detach starts the static stack", up.status === 0, `${up.stdout}${up.stderr}`.slice(-800));
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    answered = cli("ps").status === 0;
    if (!answered) await sleep(2000);
  }
  check("the detached manager answers", answered);

  const plainOpen = await openChat(space, 0);
  check("control: with no clock shift the chat opens with one instrument", plainOpen.ok && plainOpen.issued === 1, { error: plainOpen.error?.message, issued: plainOpen.issued });
  await plainOpen.close?.();

  const slotsBefore = chatSlots(space);
  const woke = await openChat(space, 1);
  console.log(`expired instrument: ${woke.ok ? "opened" : `refused (${woke.error?.code}): ${woke.error?.message}`}; ${woke.issued} instrument(s) issued`);
  check("a chat whose instrument expired before chat-session-open was sent opens with one fresh instrument", woke.ok && woke.issued === 2,
    { ok: woke.ok, code: woke.error?.code, error: woke.error?.message, issued: woke.issued });
  const slotsAfter = chatSlots(space).filter((name) => !slotsBefore.includes(name));
  check("the Manager admitted at most one session for that open", slotsAfter.length <= 1 && (!woke.ok || slotsAfter.length === 1), slotsAfter);
  await woke.close?.();

  const twice = await openChat(space, 2);
  console.log(`expired twice: ${twice.ok ? "opened" : `refused (${twice.error?.code}): ${twice.error?.message}`}; ${twice.issued} instrument(s) issued`);
  const twiceNative = JSON.stringify((twice.error as { native?: unknown } | undefined)?.native ?? null);
  check("when the fresh instrument has run out too, the chat is refused as no chat-open request sent and no third instrument is issued",
    !twice.ok && twice.issued === 2 && twice.error?.message === "The connection did not open, and the credential has now expired. No chat-open request was sent."
      && /no chat-open request was sent/.test((twice.error as { remedy?: string } | undefined)?.remedy ?? ""),
    { ok: twice.ok, code: twice.error?.code, error: twice.error?.message, remedy: (twice.error as { remedy?: string } | undefined)?.remedy, issued: twice.issued });
  check("...its native detail keeps the broker's diagnostic and carries no credential data",
    /authorization violation|authentication expired/i.test(twiceNative) && !/-----BEGIN|SUAN|\beyJ/.test(twiceNative), twiceNative.slice(0, 400));
  await twice.close?.();

  const foreign = await openChat(space, 0, true);
  console.log(`refused as unauthorized: ${foreign.ok ? "opened" : `refused (${foreign.error?.code}): ${foreign.error?.message}`}; ${foreign.issued} issuance(s) started`);
  check("a connect refused as unauthorized, not expired, starts no second issuance and keeps its refusal",
    !foreign.ok && foreign.issued === 1 && !/credential has now expired/.test(foreign.error?.message ?? ""),
    { ok: foreign.ok, code: foreign.error?.code, error: foreign.error?.message, issued: foreign.issued });
} finally {
  Date.now = realNow;
  const down = cli("down", "--yes");
  check("down stops the stack", down.status === 0, `${down.stdout}${down.stderr}`.slice(-600));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
