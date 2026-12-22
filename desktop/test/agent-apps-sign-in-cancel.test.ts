import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// Once the background service names a sign-in's attempt, its row and its own page offer Cancel, which keeps its place while the
// sign-in is waiting; a second press does nothing. A press reacts in the same frame and sends one cancel naming that attempt. The
// sign-in's own refusal settles first and removes Cancel with the activity. Only a cancelled answer naming the attempt, while no
// newer attempt for the app has started, says the sign-in was cancelled. An attempt followed by any line terminator offers no
// Cancel. These cells drive the real panel class, bundled for a jsdom window, with every request and announcement recorded.
// The predictions are in agent-apps-sign-in-cancel.predictions.md, written before the change.
let bundled: Promise<string> | undefined;
function panelBundle(): Promise<string> {
  return bundled ??= (async () => {
    const output = await build({ logLevel: "silent", configFile: false, build: { write: false, lib: { entry: fileURLToPath(new URL("../src/agent-apps.ts", import.meta.url)), formats: ["iife"], name: "agentApps" }, minify: false } });
    const result = Array.isArray(output) ? output[0] : output;
    assert.ok("output" in result);
    const chunk = result.output.find(file => file.type === "chunk");
    assert.ok(chunk && "code" in chunk);
    return chunk.code;
  })();
}

const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const A1 = "aaaaaaaaaaaaaaaaaaaaaa", B2 = "bbbbbbbbbbbbbbbbbbbbbb";
const URL_1 = "https://claude.ai/oauth/authorize?client_id=one&state=b";
const CANCELLING = "Cancelling the sign-in.";
const CANCELLED = "The sign-in was cancelled. Nothing was signed in.";
const NOT_FOUND = "Cotal couldn't find that sign-in to cancel. It may already have finished.";
const UNSUPPORTED = "This background service can't cancel a sign-in. The sign-in ends when you finish it in your browser, or when it times out.";
const UNCONFIRMED = "Cotal couldn't confirm the cancel. If the sign-in is still waiting, it ends when you finish it in your browser, or when it times out.";

const claude: AgentApp = { name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-out", version: "1.0.0", install: { source: "claude.ai" }, signIn: true } as AgentApp;

const ok = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
const refused = (code: string, message: string, native?: string) => ({ v: 1, event: "result", ok: false, error: { code, message, ...(native ? { native: { code: native } } : {}) } });

type Pending = { resolve: (frame: unknown) => void; progress: (line: string, attempt?: string) => void };

/** A stand-in service whose sign-ins and cancels each wait until the cell answers them. */
async function openPanel() {
  const requests: string[] = [], announced: string[] = [];
  const signIns: Pending[] = [], cancels: Pending[] = [];
  const host = {
    platform: () => "linux",
    announce: (text: string) => { announced.push(text); },
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; attempt?: string }, events?: { onmessage?: (frame: unknown) => void }) {
      if (request.op === "agent-apps") { requests.push("agent-apps"); return ok({ apps: [claude], management: "service" }); }
      requests.push(`${request.op}:${request.name ?? request.attempt}`);
      const progress = (line: string, attempt?: string) => events?.onmessage?.({ v: 1, event: "agent-app-progress", line, ...(attempt ? { attempt } : {}) });
      const queue = request.op === "agent-app-sign-in-cancel" ? cancels : signIns;
      return await new Promise(resolve => queue.push({ resolve, progress }));
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  const render = () => panel.renderPanel(list, message, refresh, detail, listParts);
  await panel.load(); panel.open("claude"); render();
  const row = () => list.querySelector<HTMLElement>(`[data-app="claude"]`)!;
  const labels = (root: Element) => [...root.querySelectorAll<HTMLButtonElement>(".app-action button")].map(button => button.textContent);
  const cancel = () => row().querySelector<HTMLButtonElement>(".app-cancel");
  const line = () => row().querySelector<HTMLElement>(".app-extra .app-line");
  /** Sign in, held, and send its first frame: with the service's attempt, or none. */
  const signIn = async (attempt?: string) => {
    row().querySelector<HTMLButtonElement>(".app-action button")!.click(); await settle();
    signIns.at(-1)!.progress("Waiting for the browser", attempt); await settle(); render();
  };
  return { dom, panel, render, row, labels, cancel, line, signIn, requests, announced, signIns, cancels, detail };
}

type Panel = Awaited<ReturnType<typeof openPanel>>;
const rows: [string, boolean][] = [];
const row = (label: string, ok: boolean) => { rows.push([label, ok]); return ok; };
const close = (...panels: Panel[]) => panels.forEach(a => a.dom.window.close());
const cancelled = (a: Panel) => a.announced.includes(CANCELLED);

test("C1: Cancel appears on the row and the page once the service names the attempt, and keeps its place beside Open sign-in page", async () => {
  const a = await openPanel(), c = await openPanel();
  try {
    await a.signIn(A1);
    const first = JSON.stringify(a.labels(a.row())) === JSON.stringify(["Cancel"]) && JSON.stringify(a.labels(a.detail.body)) === JSON.stringify(["Cancel"]);
    a.signIns[0]!.progress(`Open ${URL_1}`); await settle(); a.render();
    const both = JSON.stringify(a.labels(a.row())) === JSON.stringify(["Cancel", "Open sign-in page"]) && JSON.stringify(a.labels(a.detail.body)) === JSON.stringify(["Cancel", "Open sign-in page"]);
    await c.signIn();
    const control = !c.cancel() && !c.detail.body.querySelector(".app-cancel");
    assert.ok(row("C1", first && both && control), `C1: first=${first} both=${both} control=${control}`);
    a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); c.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
  } finally { close(a, c); }
});

/** Press Cancel, end the sign-in with `signIn`, then answer the cancel with `answer`. */
async function cancelWith(a: Panel, signIn: unknown, answer: unknown) {
  a.cancel()!.click(); await settle();
  a.signIns[0]!.resolve(signIn); await settle();
  a.cancels[0]!.resolve(answer); await settle(); a.render();
}

test("C2: a cancelled answer naming the attempt ends the sign-in with no failure and says so", async () => {
  const a = await openPanel(), c = await openPanel();
  try {
    await a.signIn(A1);
    // The sign-in's own refusal settles first and removes Cancel with the activity, before the cancel answers.
    a.cancel()!.click(); await settle();
    a.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle(); a.render();
    const between = a.labels(a.row()).includes("Sign in") && !a.cancel();
    a.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle(); a.render();
    const ok2 = between && a.requests.at(-1) === `agent-app-sign-in-cancel:${A1}` && a.labels(a.row()).includes("Sign in") && !/Couldn/.test(a.row().textContent ?? "")
      && a.panel.busy === false && a.announced.at(-1) === CANCELLED;
    await c.signIn(A1);
    await cancelWith(c, refused("USAGE_INVALID", CANCELLED, "CANCELLED"), ok({ outcome: "not-found", attempt: A1 }));
    assert.ok(row("C2", ok2 && !cancelled(c)), `C2: between=${between} ok=${ok2} control=${!cancelled(c)}`);
  } finally { close(a, c); }
});

test("C3: a completed answer shows the normal signed-in result", async () => {
  const a = await openPanel();
  try {
    await a.signIn(A1);
    await cancelWith(a, ok({ app: { ...claude, state: "signed-in" } }), ok({ outcome: "completed", attempt: A1 }));
    assert.ok(row("C3", /Signed in/.test(a.row().textContent ?? "") && a.announced.some(text => /signed in/i.test(text)) && !cancelled(a)), "C3");
  } finally { close(a); }
});

test("C4: a not-found answer keeps the sign-in's own result and says it found nothing to cancel", async () => {
  const a = await openPanel();
  try {
    await a.signIn(A1);
    await cancelWith(a, refused("OPERATION_FAILED", "it stopped"), ok({ outcome: "not-found", attempt: A1 }));
    assert.ok(row("C4", /Couldn’t sign in/.test(a.row().textContent ?? "") && a.announced.at(-1) === NOT_FOUND && !cancelled(a)), "C4");
  } finally { close(a); }
});

test("C5: an older service that can't cancel leaves the sign-in waiting, and says so", async () => {
  const a = await openPanel();
  try {
    await a.signIn(A1);
    a.cancel()!.click(); await settle();
    a.cancels[0]!.resolve(refused("UNKNOWN_OP", "The running background service does not support this action.")); await settle(); a.render();
    const before = a.requests.length;
    a.cancel()?.click(); await settle();
    const ok2 = /Finish signing in/.test(a.row().textContent ?? "") && !!a.cancel() && a.announced.at(-1) === UNSUPPORTED && !cancelled(a) && a.requests.length === before;
    assert.ok(row("C5", ok2), "C5");
    a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
  } finally { close(a); }
});

test("C6: an unconfirmed cancel leaves the sign-in waiting, and says so", async () => {
  const a = await openPanel();
  try {
    await a.signIn(A1);
    a.cancel()!.click(); await settle();
    a.cancels[0]!.resolve(refused("OPERATION_UNKNOWN", "The background service did not confirm the cancel.")); await settle(); a.render();
    assert.ok(row("C6", /Finish signing in/.test(a.row().textContent ?? "") && a.announced.at(-1) === UNCONFIRMED && !cancelled(a)), "C6");
    a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
  } finally { close(a); }
});

test("C7: an earlier attempt's cancel answer, arriving after a retry, changes nothing", async () => {
  const a = await openPanel(), c = await openPanel();
  try {
    await a.signIn(A1);
    a.cancel()!.click(); await settle();
    a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle(); a.render();
    await a.signIn(B2);
    const quiet = a.announced.length;
    a.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle(); a.render();
    a.cancel()!.click(); await settle();
    const ok2 = /Finish signing in/.test(a.row().textContent ?? "") && !a.announced.slice(quiet).includes(CANCELLED) && a.requests.at(-1) === `agent-app-sign-in-cancel:${B2}`;
    await c.signIn(A1);
    c.cancel()!.click(); await settle();
    c.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle();
    assert.ok(row("C7", ok2 && cancelled(c)), `C7: ok=${ok2} control=${cancelled(c)}`);
    a.signIns[1]!.resolve(refused("OPERATION_FAILED", "it stopped")); c.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle();
  } finally { close(a, c); }
});

test("C7b: an earlier attempt's cancel answer, arriving after a retry that already signed in, says nothing", async () => {
  const a = await openPanel(), c = await openPanel();
  try {
    await a.signIn(A1);
    a.cancel()!.click(); await settle();
    a.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle(); a.render();
    await a.signIn(B2);
    a.signIns[1]!.resolve(ok({ app: { ...claude, state: "signed-in" } })); await settle(); a.render();
    const quiet = a.announced.length;
    a.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle(); a.render();
    const ok2 = /Signed in/.test(a.row().textContent ?? "") && a.announced.length === quiet;
    // The control: C7's ordering, the retry still held when the earlier answer arrives.
    await c.signIn(A1);
    c.cancel()!.click(); await settle();
    c.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle(); c.render();
    await c.signIn(B2);
    const quietC = c.announced.length;
    c.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle(); c.render();
    const control = /Finish signing in/.test(c.row().textContent ?? "") && c.announced.length === quietC;
    assert.ok(row("C7b", ok2 && control), `C7b: ok=${ok2} control=${control}`);
    c.signIns[1]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
  } finally { close(a, c); }
});

test("C8: a press reacts in the same frame, and a second press sends nothing", async () => {
  const a = await openPanel(), c = await openPanel();
  try {
    await a.signIn(A1);
    const sent = a.requests.length, said = a.announced.length;
    a.cancel()!.click(); a.render(); a.cancel()?.click(); a.render();
    const ok2 = a.line()!.hasAttribute("data-pressed") && JSON.stringify(a.announced.slice(said)) === JSON.stringify([CANCELLING])
      && JSON.stringify(a.requests.slice(sent)) === JSON.stringify([`agent-app-sign-in-cancel:${A1}`]) && a.cancels.length === 1;
    await c.signIn(A1);
    const sentC = c.announced.length;
    c.cancel()!.click();
    const sameFrame = c.announced.at(-1) === CANCELLING;
    c.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle();
    assert.ok(row("C8", ok2 && sameFrame && JSON.stringify(c.announced.slice(sentC)) === JSON.stringify([CANCELLING, CANCELLED])), `C8: ok=${ok2} sameFrame=${sameFrame}`);
    a.cancels[0]!.resolve(ok({ outcome: "not-found", attempt: A1 })); a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped"));
    c.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle();
  } finally { close(a, c); }
});

test("C9: with the cancel waiting for a request slot, the press still reacts at once and says nothing more until it answers", async () => {
  const a = await openPanel();
  try {
    await a.signIn(A1);
    const said = a.announced.length;
    a.cancel()!.click();
    const now = a.announced.at(-1) === CANCELLING;
    await settle(); a.render();
    const waiting = a.cancels.length === 1 && JSON.stringify(a.announced.slice(said)) === JSON.stringify([CANCELLING]) && /Finish signing in/.test(a.row().textContent ?? "")
      && a.line()!.hasAttribute("data-pressed");
    a.signIns[0]!.resolve(refused("USAGE_INVALID", CANCELLED, "CANCELLED")); await settle();
    a.cancels[0]!.resolve(ok({ outcome: "cancelled", attempt: A1 })); await settle();
    const control = a.announced.filter(text => text === CANCELLED).length === 1;
    assert.ok(row("C9", now && waiting && control), `C9: now=${now} waiting=${waiting} control=${control}`);
  } finally { close(a); }
});

test("C10: an attempt followed by any line terminator offers no Cancel, and a press sends nothing", async () => {
  const suffixes: [string, string][] = [["LF", "\n"], ["CR", "\r"], ["CRLF", "\r\n"], ["LS", "\u2028"], ["PS", "\u2029"]];
  const results: string[] = [];
  let refusedAll = true;
  for (const [label, suffix] of suffixes) {
    const a = await openPanel();
    try {
      await a.signIn(`${A1}${suffix}`);
      const offered = !!a.cancel() || !!a.detail.body.querySelector(".app-cancel");
      a.cancel()?.click(); a.detail.body.querySelector<HTMLButtonElement>(".app-cancel")?.click(); await settle();
      const sent = a.requests.some(request => request.startsWith("agent-app-sign-in-cancel"));
      results.push(`${label}=${!offered && !sent ? "refused" : `offered${sent ? "+sent" : ""}`}`);
      refusedAll &&= !offered && !sent;
      a.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
    } finally { close(a); }
  }
  const c = await openPanel();
  try {
    await c.signIn(A1);
    const control = !!c.cancel() && !!c.detail.body.querySelector(".app-cancel");
    console.log(`  C10 suffixes ${results.join(" ")} control=${control ? "offered" : "none"}`);
    assert.ok(row("C10", refusedAll && control), `C10: ${results.join(" ")} control=${control}`);
    c.signIns[0]!.resolve(refused("OPERATION_FAILED", "it stopped")); await settle();
  } finally { close(c); }
});

test("COUNT: every row and its control", () => {
  const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
  console.log(`  COUNT sign_in_cancel rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 11, wrong: [] });
});
