import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { announceIn } from "../src/announcer.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// While one app's change runs, another app's row says why it waits. Its action stays a real, enabled button, and each click on it
// asks the window to say the reason, by the press path that is heard again, and sends nothing. A progress frame from an earlier
// attempt can't change a retry. These cells drive the real panel class, bundled for a jsdom window, with every request and
// announcement recorded. B2k, B2r and R1 drive the real announcer module on a live region, where presses before the next animation
// frame are said once. jsdom turns no key into a click, so Enter and Space are checked on the real window. The predictions are in
// agent-apps-busy-reason.predictions.md, written before the change.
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
const REASON = "Waiting for Claude Code's sign-in to finish.";
const URL_1 = "https://claude.ai/oauth/authorize?client_id=one&response_type=code&code_challenge_method=S256&code_challenge=a&state=b&redirect_uri=https%3A%2F%2Fclaude.ai%2Foauth%2Fcode%2Fcallback";

const app = (name: "claude" | "codex", state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title: name === "codex" ? "Codex" : "Claude Code", maker: name === "codex" ? "OpenAI" : "Anthropic", state, version: "1.0.0",
  install: { source: name === "codex" ? "chatgpt.com" : "claude.ai" }, signIn: true, ...(state === "missing" ? { missing: [name] } : {}), ...extra,
});

type Held = { op: string; name?: string; resolve: (frame: unknown) => void; progress: (line: string) => void };

/** A stand-in service: an action named in `hold` waits until the cell releases it, and keeps its progress channel. */
async function openPanel(listed: AgentApp[], hold: string[] = [], answer?: (request: { op: string; name?: string }) => unknown) {
  const requests: string[] = [];
  const announced: string[] = [];
  /** Each announcement's sentence, and whether it took the press path that is heard again. */
  const said: Array<{ text: string; again: boolean }> = [];
  const held: Held[] = [];
  let holdList = false;
  const heldLists: Array<() => void> = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  /** Where announcements also go, once a cell sets it: the real announcer on a live region. */
  let speak: ((text: string, options?: { again?: boolean }) => void) | undefined;
  const host = {
    platform: () => "linux",
    announce: (text: string, options?: { again?: boolean }) => { announced.push(text); said.push({ text, again: options?.again === true }); speak?.(text, options); },
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }, events?: { onmessage?: (frame: unknown) => void }) {
      if (request.op === "agent-apps") {
        requests.push("agent-apps");
        if (holdList) { holdList = false; await new Promise<void>(resolve => heldLists.push(resolve)); }
        return reply({ apps: listed, management: "local" });
      }
      requests.push(`${request.op}:${request.name}`);
      const answered = answer?.(request);
      if (answered) return answered;
      const found = listed.find(item => item.name === request.name)!;
      const progress = (line: string) => events?.onmessage?.({ v: 1, event: "agent-app-progress", line });
      if (hold.includes(request.op)) return await new Promise(resolve => held.push({ op: request.op, name: request.name, resolve, progress }));
      if (request.op === "agent-app-install") return reply({ app: { ...found, state: request.name === "claude" ? "signed-out" : "installed", missing: [] } });
      return reply({ app: { ...found, state: "signed-in" } });
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  // Opening the Codex folder is held until the cell releases it, so a case can see the row while it opens and still end it cleanly.
  const opening: Array<() => void> = [];
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke(cmd: string) { if (cmd === "open_codex_recovery") return await new Promise<void>(resolve => opening.push(resolve)); throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  const render = () => panel.renderPanel(list, message, refresh, detail, listParts);
  await panel.load();
  render();
  const row = (name: string) => list.querySelector<HTMLElement>(`[data-app="${name}"]`)!;
  const button = (name: string) => row(name).querySelector<HTMLButtonElement>(".app-action button")!;
  const line = (name: string) => row(name).querySelector<HTMLElement>(".app-extra .app-line");
  /** A focused control activated by a click: the button must be focused and not disabled, then `click()` runs on it. Undefined
   *  when it could not be focused or is disabled. */
  const focusedClick = (target: HTMLButtonElement): true | undefined => {
    target.focus();
    if (doc.activeElement !== target || target.disabled) return undefined;
    target.click();
    return true;
  };
  return { dom, doc, panel, render, row, button, line, focusedClick, requests, announced, said, held, list, detail, opening,
    speakInto: (to: typeof speak) => { speak = to; },
    holdNextList: () => { holdList = true; }, releaseList: () => heldLists.shift()!() };
}

type Panel = Awaited<ReturnType<typeof openPanel>>;

/** Claude Code's install goes on to sign in, and the sign-in is held: the state B1-B3 start from. */
async function signInHeld(): Promise<Panel> {
  const a = await openPanel([app("claude", "missing"), app("codex", "missing")], ["agent-app-sign-in"]);
  a.button("claude").click(); await settle(); a.render();
  assert.equal(a.held.length, 1, "Claude Code's sign-in is held");
  return a;
}

/** The control: the same panel with nothing running. */
const idle = () => openPanel([app("claude", "missing"), app("codex", "missing")], ["agent-app-install"]);

/** Whether `button` is blocked as rule 2 says: pressable, marked aria-disabled, described by `lineId`. */
const blocked = (button: HTMLButtonElement, lineId: string | undefined) =>
  !button.disabled && button.getAttribute("aria-disabled") === "true" && !!lineId && (button.getAttribute("aria-describedby") ?? "").split(" ").includes(lineId);
const plain = (button: HTMLButtonElement) => !button.disabled && !button.hasAttribute("aria-disabled");

const rows: [string, boolean][] = [];
const row = (label: string, ok: boolean) => { rows.push([label, ok]); return ok; };

test("B1: during Claude Code's held sign-in, Codex's row says why it waits and its Install stays pressable", async () => {
  const a = await signInHeld();
  try {
    const codexLine = a.line("codex");
    const ok = codexLine?.textContent === REASON && blocked(a.button("codex"), codexLine?.id)
      && a.row("claude").querySelector(".app-status")?.textContent === "Finish signing in in your browser"
      && !(a.line("claude")?.textContent ?? "").startsWith("Waiting for");
    const c = await idle();
    try { assert.ok(row("B1", ok && c.line("codex") === null && plain(c.button("codex"))), "B1 and its control"); }
    finally { c.dom.window.close(); }
  } finally { a.dom.window.close(); }
});

for (const [id, label, press] of [
  ["B2a", "a pointer click", (a: Panel) => { a.button("codex").click(); }],
  ["B2f", "a click on the focused button", (a: Panel) => { assert.ok(a.focusedClick(a.button("codex")), "the button is focused and enabled"); }],
] as const) {
  test(`${id}: ${label} on the blocked Codex Install asks the window to say the reason once, in the same frame, and sends nothing`, async () => {
    const a = await signInHeld();
    try {
      assert.equal(a.button("codex").disabled, false, "the button is not natively disabled");
      const requests = a.requests.length, announced = a.announced.length;
      press(a);
      // The same frame: nothing has been awaited since the press.
      const sameFrame = a.requests.slice(requests).length === 0 && JSON.stringify(a.announced.slice(announced)) === JSON.stringify([REASON]);
      a.render();
      const ok = sameFrame && a.line("codex")?.textContent === REASON && a.line("codex")!.hasAttribute("data-pressed")
        && !/Installing/.test(a.row("codex").querySelector(".app-status")?.textContent ?? "");
      const c = await idle();
      try {
        const before = c.requests.length;
        press(c); await settle();
        const control = JSON.stringify(c.requests.slice(before)) === JSON.stringify(["agent-app-install:codex"]) && c.announced.includes("Installing Codex.");
        assert.ok(row(id, ok && control), `${id} and its control`);
      } finally { c.dom.window.close(); }
    } finally { a.dom.window.close(); }
  });
}

/** A live region holding `initial`, in a window with animation frames, whose changes to the reason are counted. The panel's
 *  announcements reach it through the real `announceIn`, as the window's do. */
function liveRegion(initial = REASON) {
  const dom = new JSDOM(`<div id="announcer" role="status" aria-live="polite" aria-atomic="true">${initial}</div>`, { pretendToBeVisual: true });
  const region = dom.window.document.getElementById("announcer") as HTMLElement;
  let became = 0;
  const observer = new dom.window.MutationObserver(() => { if (region.textContent === REASON) became++; });
  observer.observe(region, { childList: true, characterData: true, subtree: true });
  const frame = () => new Promise<void>(resolve => dom.window.requestAnimationFrame(() => setImmediate(resolve)));
  const speak = (text: string, options?: { again?: boolean }) => announceIn(region, text, options);
  return { region, frame, speak, became: () => became, close: () => { observer.disconnect(); dom.window.close(); },
    bind: () => {
      const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
      globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
      globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
      return () => { globalThis.requestAnimationFrame = saved.raf; globalThis.cancelAnimationFrame = saved.caf; };
    } };
}

/** Frames the cell fires itself: `announceIn`'s requestAnimationFrame calls wait in a queue until `fire()` runs them. */
function manualFrames() {
  const queue = new Map<number, () => void>();
  let next = 0;
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = ((callback: () => void) => { queue.set(++next, callback); return next; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (id: number) => { queue.delete(id); };
  return {
    fire: () => { const due = [...queue.values()]; queue.clear(); due.forEach(callback => callback()); },
    restore: () => { globalThis.requestAnimationFrame = saved.raf; globalThis.cancelAnimationFrame = saved.caf; },
  };
}

const task = () => new Promise<void>(resolve => setImmediate(resolve));

test("B2k: from another sentence, two presses in separate tasks before the next frame are said once, and a press after it again", async () => {
  const a = await signInHeld();
  const live = liveRegion("Sign in to Claude Code in your browser.");
  const frames = manualFrames();
  try {
    await settle();
    a.speakInto(live.speak);
    const requests = a.requests.length;
    const reached = [!!a.focusedClick(a.button("codex"))];
    await task();
    reached.push(!!a.focusedClick(a.button("codex")));
    await task();
    const close = live.became();
    frames.fire(); await task();
    const afterFrame = live.became();
    // The control: one more press after the frame is heard again, so the counter sees a repeat.
    reached.push(!!a.focusedClick(a.button("codex")));
    await task(); frames.fire(); await task();
    const again = live.became();
    const sent = a.requests.length - requests;
    const ends = live.region.textContent === REASON;
    const c = await idle();
    try {
      const before = c.requests.length;
      const reachedIdle = !!c.focusedClick(c.button("codex"));
      await settle();
      const control = reachedIdle && c.requests.slice(before)[0] === "agent-app-install:codex";
      const ok = reached.every(Boolean) && close === 1 && afterFrame === 1 && again === 2 && ends && sent === 0;
      assert.ok(row("B2k", ok && control), `B2k and its controls: close=${close} afterFrame=${afterFrame} again=${again} sent=${sent}`);
    } finally { c.dom.window.close(); }
  } finally { frames.restore(); live.close(); a.dom.window.close(); }
});

/** Two focused clicks on the blocked Codex Install, with a frame between them or not, through the real announcer. */
async function twoPresses(apart: boolean): Promise<{ became: number; emptyBetween: boolean; ends: boolean; sent: number }> {
  const a = await signInHeld();
  const live = liveRegion();
  const unbind = live.bind();
  try {
    await settle();
    a.speakInto(live.speak);
    const requests = a.requests.length, before = live.became();
    const first = !!a.focusedClick(a.button("codex"));
    if (apart) { await live.frame(); await settle(); }
    const second = !!a.focusedClick(a.button("codex"));
    const emptyBetween = live.region.textContent === "";
    await live.frame(); await settle();
    return { became: first && second ? live.became() - before : -1, emptyBetween, ends: live.region.textContent === REASON, sent: a.requests.length - requests };
  } finally { unbind(); live.close(); a.dom.window.close(); }
}

test("B2r: from the reason already shown, two presses before the next frame are said once, with a frame between them twice, and neither sends anything", async () => {
  const close = await twoPresses(false);
  const apart = await twoPresses(true);
  const c = await idle();
  try {
    const before = c.requests.length;
    const reachedIdle = !!c.focusedClick(c.button("codex"));
    await settle();
    const control = reachedIdle && c.requests.slice(before)[0] === "agent-app-install:codex";
    const ok = close.became === 1 && close.emptyBetween && close.ends && apart.became === 2 && apart.ends && close.sent + apart.sent === 0;
    assert.ok(row("B2r", ok && control), `B2r and its controls: close=${close.became} emptyBetween=${close.emptyBetween} apart=${apart.became} sent=${close.sent + apart.sent}`);
  } finally { c.dom.window.close(); }
});

test("B3: Codex's own detail says the same, and each of three focused clicks asks the window to say the reason and sends nothing", async () => {
  const a = await signInHeld();
  try {
    a.panel.open("codex"); a.render();
    const action = () => a.detail.body.querySelector<HTMLButtonElement>(".app-action button")!;
    const reason = a.detail.body.querySelector<HTMLElement>(".app-reason");
    const shown = reason?.textContent === REASON && blocked(action(), reason?.id);
    const requests = a.requests.length, announced = a.announced.length;
    const clicks = [!!a.focusedClick(action())];
    a.render(); clicks.push(!!a.focusedClick(action()));
    a.render(); clicks.push(!!a.focusedClick(action()));
    await settle();
    const pressed = clicks.every(Boolean) && a.requests.slice(requests).length === 0 && JSON.stringify(a.announced.slice(announced)) === JSON.stringify([REASON, REASON, REASON]);
    const c = await idle();
    try {
      c.panel.open("codex"); c.render();
      const install = c.detail.body.querySelector<HTMLButtonElement>(".app-action button")!;
      const before = c.requests.length;
      const control = plain(install) && !c.detail.body.querySelector(".app-reason");
      install.click(); await settle();
      assert.ok(row("B3", shown && pressed && control && c.requests.slice(before)[0] === "agent-app-install:codex"), "B3 and its control");
    } finally { c.dom.window.close(); }
  } finally { a.dom.window.close(); }
});

test("B4: each kind of running change gives the other row its own sentence, and none once it ends", async () => {
  const cases: [string, string, (a: Panel) => void, AgentApp[], string][] = [
    ["installing", "agent-app-install", a => { a.button("claude").click(); }, [app("claude", "missing"), app("codex", "missing")], "Waiting for Claude Code to finish installing."],
    ["signing-in", "agent-app-sign-in", a => { a.button("claude").click(); }, [app("claude", "signed-out"), app("codex", "missing")], REASON],
    ["setting-up", "agent-app-setup", a => { void a.panel.setUpChats("claude"); }, [app("claude", "signed-in", { chats: { title: "Chats", setup: true, rows: [{ action: "connector", state: "off", label: "x", text: "y" }] } } as Partial<AgentApp>), app("codex", "missing")], "Waiting for Claude Code's chat setup to finish."],
    ["updating", "agent-app-install", a => { void a.panel.install("codex", true); }, [app("claude", "missing"), app("codex", "signed-in", { pendingCodexUpdate: "C:\\\\Codex" } as Partial<AgentApp>)], "Waiting for the Codex update to finish."],
  ];
  const wrong: string[] = [];
  for (const [kind, op, start, listed, sentence] of cases) {
    const a = await openPanel(listed, [op]);
    try {
      start(a); await settle(); a.render();
      const other = kind === "updating" ? "claude" : "codex";
      if (a.line(other)?.textContent !== sentence) wrong.push(`${kind}:${a.line(other)?.textContent ?? "none"}`);
      a.held.forEach(h => h.resolve({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } })); await settle(); a.render();
      if ((a.line(other)?.textContent ?? "").startsWith("Waiting for")) wrong.push(`${kind}:still waiting after release`);
    } finally { a.dom.window.close(); }
  }
  // opening-recovery comes from the Codex update failing with a folder to open, and the Open folder press.
  const recovery = { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "Move any unrelated files out of the older Codex folder before updating it.", native: { code: "CODEX_REPLACE_FAILED", detail: { recovery: "folder" } } } };
  const a = await openPanel([app("claude", "missing"), app("codex", "signed-in", { pendingCodexUpdate: "C:\\\\Codex" } as Partial<AgentApp>)], [],
    request => request.op === "agent-app-install" && request.name === "codex" ? recovery : undefined);
  try {
    await a.panel.install("codex", true); a.render();
    a.row("codex").querySelector<HTMLButtonElement>(".app-action button")!.click(); await settle(); a.render();
    if (a.line("claude")?.textContent !== "Waiting for Windows to open the Codex folder.") wrong.push(`opening-recovery:${a.line("claude")?.textContent ?? "none"}`);
    // Let the folder open, so its progress ends before the window closes, and the waiting reason goes.
    a.opening.forEach(release => release()); await settle(); a.render();
    if ((a.line("claude")?.textContent ?? "").startsWith("Waiting for")) wrong.push("opening-recovery:still waiting after release");
  } finally { a.dom.window.close(); }
  console.log(`  COUNT busy_reason_kinds rows=5 wrong=${wrong.length}${wrong.map(w => ` ${w}`).join("")}`);
  assert.ok(row("B4", wrong.length === 0), `B4: ${wrong.join(", ")}`);
});

test("B5: while Check again reads the list, every action is truly disabled, with no reason line", async () => {
  const a = await openPanel([app("claude", "missing"), app("codex", "missing")]);
  try {
    a.holdNextList();
    const read = a.panel.load(true); await settle(); a.render();
    const ok = ["claude", "codex"].every(name => a.button(name).disabled && !a.button(name).hasAttribute("aria-disabled") && a.line(name) === null);
    a.releaseList(); await read;
    const b = await signInHeld();
    try { assert.ok(row("B5", ok && blocked(b.button("codex"), b.line("codex")?.id)), "B5 and its control"); }
    finally { b.dom.window.close(); }
  } finally { a.dom.window.close(); }
});

test("T1: a late progress frame from an earlier sign-in can't change the retry, and the same frame applies while it is current", async () => {
  const a = await openPanel([app("claude", "signed-out"), app("codex", "missing")], ["agent-app-sign-in"]);
  try {
    a.button("claude").click(); await settle();
    const first = a.held.shift()!;
    // Control: the frame while #1 is still the current attempt.
    first.progress(`#1 late line ${URL_1}`); await settle(); a.render();
    const control = a.line("claude")?.textContent === "If the page didn’t open, choose Open sign-in page." && !!a.row("claude").querySelector(".app-action button.text-button");
    first.resolve({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } }); await settle(); a.render();
    a.button("claude").click(); await settle();
    const second = a.held.shift()!;
    second.progress("#2 line"); await settle();
    const announced = a.announced.length;
    first.progress(`#1 late line ${URL_1}`); await settle(); a.render();
    const ok = a.row("claude").querySelector(".app-status")?.textContent === "Finish signing in in your browser"
      && a.line("claude")?.textContent === "#2 line" && !a.row("claude").querySelector(".app-action button.text-button")
      && a.announced.length === announced;
    assert.ok(row("T1", ok && control), "T1 and its control");
    second.resolve({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } }); await settle();
  } finally { a.dom.window.close(); }
});

test("P1: the pressed mark goes when the reason it was pressed for changes", async () => {
  const a = await openPanel([app("claude", "missing"), app("codex", "missing")], ["agent-app-install", "agent-app-sign-in"]);
  try {
    a.button("claude").click(); await settle(); a.render();
    a.button("codex").click(); a.render();
    const before = a.line("codex")?.textContent === "Waiting for Claude Code to finish installing." && a.line("codex")!.hasAttribute("data-pressed");
    // Claude Code's install answers signed out, so the window goes on to its sign-in, which is held.
    const install = a.held.shift()!;
    install.resolve({ v: 1, event: "result", ok: true, result: { app: { ...app("claude", "signed-out"), missing: [] } } }); await settle(); a.render();
    const after = a.held.length === 1 && a.held[0]!.op === "agent-app-sign-in"
      && a.line("codex")?.textContent === REASON && !a.line("codex")!.hasAttribute("data-pressed");
    assert.ok(row("P1", before && after), `P1 and its control: before=${before} after=${after}`);
    // Let the held sign-in end, so its progress ends before the window closes.
    a.held.forEach(h => h.resolve({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } })); await settle();
  } finally { a.dom.window.close(); }
});

test("R1: the press path makes the live region say the same reason again, and the plain path does not", async () => {
  const dom = new JSDOM(`<div id="announcer" role="status" aria-live="polite" aria-atomic="true">Installing Claude Code.</div>`, { pretendToBeVisual: true });
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
  try {
    const region = dom.window.document.getElementById("announcer") as HTMLElement;
    let became = 0;
    const observer = new dom.window.MutationObserver(() => { if (region.textContent === REASON) became++; });
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    const frame = () => new Promise<void>(resolve => dom.window.requestAnimationFrame(() => setImmediate(resolve)));
    for (let press = 0; press < 3; press++) { announceIn(region, REASON, { again: true }); await frame(); await settle(); }
    const pressed = became;
    announceIn(region, REASON); await frame(); await settle();
    const plain = became - pressed;
    observer.disconnect();
    assert.ok(row("R1", pressed === 3 && plain === 0 && region.textContent === REASON), `R1: pressed=${pressed} plain=${plain}`);
  } finally {
    globalThis.requestAnimationFrame = saved.raf; globalThis.cancelAnimationFrame = saved.caf;
    dom.window.close();
  }
});

test("COUNT: every row and its control", () => {
  const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
  console.log(`  COUNT busy_reason rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 11, wrong: [] });
});
