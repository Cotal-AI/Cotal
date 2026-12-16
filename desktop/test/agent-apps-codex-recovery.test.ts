import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// On Windows, a replace prompt or a failed Codex update stands until a list Cotal accepts shows the update's own verified copy,
// or a verification that the previous list did not have pending. Then the row reads that list, and a press can no longer send a
// replace it no longer needs. These cases drive the real panel class, bundled for a jsdom window, against a stand-in service
// that records every request.
let bundled: Promise<string> | undefined;
function panelBundle(): Promise<string> {
  return bundled ??= (async () => {
    const output = await build({ logLevel: "silent", configFile: false, build: { write: false, lib: { entry: fileURLToPath(new URL("../src/agent-apps.ts", import.meta.url)), formats: ["iife"], name: "agentApps" } } });
    const result = Array.isArray(output) ? output[0] : output;
    assert.ok("output" in result);
    const chunk = result.output.find(file => file.type === "chunk");
    assert.ok(chunk && "code" in chunk);
    return chunk.code;
  })();
}

const FOLDER = "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
const codex = (state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "codex", title: "Codex", maker: "OpenAI", state, signIn: true, install: { source: "chatgpt.com" },
  ...(state === "missing" ? { missing: ["codex"] } : { version: "0.174.0" }), ...extra,
} as AgentApp);
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

/** Where the row stands before the next list: Install met the older Codex; or then Update Codex was refused because another
 *  change was running; or then Update Codex was refused with Check again as the only way on. */
type Start = "prompt" | "locked" | "job-refused";
const STARTS: Record<Start, { status: string; actions: string[] }> = {
  prompt: { status: "Update Codex lets OpenAI’s installer replace your older standalone Codex installation.", actions: ["Update Codex"] },
  locked: { status: "Wait for the current change to finish, then try again.", actions: ["Try again"] },
  "job-refused": { status: "Cotal couldn’t start a Windows process group for the Codex installer. Choose Check again.", actions: [] },
};

/** The Windows panel over a service that lists `initial` until a case changes it. Install answers that an older standalone
 *  Codex blocks it; a replace answers as the case's `replace` says; a sign-in succeeds. A list read can be held or cancelled,
 *  and can report another copy running the service. */
async function openPanel(initial: AgentApp[]) {
  let listed = initial;
  let management = "local";
  let replace: "locked" | "job-refused" | "folder" | "verified" = "verified";
  let next: "hold" | "cancel" | undefined;
  const held: (() => void)[] = [];
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const refusal = (code: string, message: string, native?: Record<string, unknown>) => ({ v: 1, event: "result", ok: false, error: { code, message, ...(native ? { native } : {}) } });
  const host = {
    platform: () => "win32",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; replace?: boolean; refresh?: boolean }) {
      requests.push(request.op === "agent-apps" ? `agent-apps${request.refresh ? ":refresh" : ""}` : `${request.op}:${request.name}${request.replace ? ":replace" : ""}`);
      if (request.op === "agent-apps") {
        const answer = reply({ apps: listed, management, ...(management === "other-copy" ? { serviceOwner: { kind: "app" } } : {}) });
        const how = next; next = undefined;
        if (how === "cancel") return refusal("APP_READ_CANCELLED", "The read was cancelled.");
        if (how === "hold") return new Promise(resolve => held.push(() => resolve(answer)));
        return answer;
      }
      if (request.op === "agent-app-install" && request.replace) {
        if (replace === "locked") return refusal("LIFECYCLE_BLOCKED", "Wait for the current change to finish, then try again.");
        if (replace === "job-refused") return refusal("OPERATION_FAILED", "Cotal couldn’t start a Windows process group for the Codex installer. Choose Check again.", { code: "CODEX_REPLACE_FAILED", detail: { recovery: "check-again" } });
        if (replace === "folder") return refusal("OPERATION_FAILED", "Move any unrelated files out of the older Codex folder before updating it.", { code: "CODEX_REPLACE_FAILED", detail: { recovery: "folder", output: "Refusing to replace non-empty directory" } });
        return reply({ app: codex("signed-out", { selectedByUpdate: true }) });
      }
      if (request.op === "agent-app-install") return refusal("OPERATION_FAILED", "An older standalone Codex installation blocks setup.", { code: "CODEX_REPLACE_REQUIRED", detail: { folder: FOLDER } });
      if (request.op === "agent-app-sign-in") return reply({ app: codex("signed-in", { selectedByUpdate: true }) });
      throw new Error(`unexpected request ${request.op}`);
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  await panel.load();
  /** The Codex row as a person sees it: its status sentence and its enabled action buttons. */
  const view = () => {
    panel.renderPanel(list, message, refresh, detail, listParts);
    const li = list.querySelector('[data-app="codex"]')!;
    const buttons = [...li.querySelectorAll<HTMLButtonElement>(".app-action button")].filter(button => !button.disabled);
    return { status: li.querySelector(".app-status")?.textContent ?? "", actions: buttons.map(button => button.textContent) };
  };
  /** The folder line under the Codex row's status. */
  const line = () => { view(); return list.querySelector('[data-app="codex"] .app-line')?.textContent ?? ""; };
  /** Press the row's action button with this text, as a person does, and let what it starts finish. */
  const press = async (label: string) => {
    view();
    const button = [...list.querySelectorAll<HTMLButtonElement>('[data-app="codex"] .app-action button')].find(item => item.textContent === label && !item.disabled);
    assert.ok(button, `${label} is offered`);
    button.click();
    await settle();
  };
  /** Bring the row to `start` from a missing Codex, then let any later replace succeed. */
  const reach = async (start: Start) => {
    await panel.install("codex");
    if (start !== "prompt") { replace = start; await press("Update Codex"); }
    replace = "verified";
    assert.deepEqual(view(), STARTS[start], `the ${start} row shows`);
  };
  return {
    dom, panel, view, line, press, reach,
    list: (apps: AgentApp[]) => { listed = apps; },
    manage: (value: string) => { management = value; },
    replaceAnswers: (value: typeof replace) => { replace = value; },
    holdNextRead: () => { next = "hold"; },
    cancelNextRead: () => { next = "cancel"; },
    releaseRead: () => held.shift()!(),
    sent: () => [...requests],
  };
}

/** The fresh lists: three with the update's verified copy, an unchanged one, and a verification newly pending in the same
 *  folder the prompt named. Each says what the row reads afterwards and which press, if any, a person makes. */
type Row = { status: string; actions: string[] };
type Fresh = { apps: AgentApp[]; row?: Row; press?: [label: string, request: string] };
const LISTS: Record<string, Fresh> = {
  "verified, signed in": { apps: [codex("signed-in", { selectedByUpdate: true })], row: { status: "Signed in · version 0.174.0", actions: [] } },
  "verified, signed out": { apps: [codex("signed-out", { selectedByUpdate: true })], row: { status: "Installed · version 0.174.0, not signed in", actions: ["Sign in"] }, press: ["Sign in", "agent-app-sign-in:codex"] },
  "verified, sign-in unknown": { apps: [codex("auth-unknown", { selectedByUpdate: true })], row: { status: "Cotal couldn't check whether you're signed in.", actions: ["Check again"] } },
  "unchanged, missing": { apps: [codex("missing")] },
  "newly pending verification": { apps: [codex("signed-out", { pendingCodexUpdate: FOLDER })], row: { status: "Finish verifying the Codex update.", actions: ["Try again"] }, press: ["Try again", "agent-app-install:codex:replace"] },
};
const INSTALL = { status: "Not installed · installs from chatgpt.com", actions: ["Install"] };

for (const start of ["prompt", "locked", "job-refused"] as const) {
  for (const [name, fresh] of Object.entries(LISTS)) {
    // Window focus and reopening the tab both send this plain read.
    const plain = fresh.row ?? STARTS[start];
    const { press: pressed } = fresh;
    test(`on Windows after ${start}, a plain read listing ${name} ${fresh.row ? "shows that list" : "keeps the recovery"}, sends nothing by itself${pressed ? `, and ${pressed[0]} sends ${pressed[1]} only` : ""}`, async () => {
      const { dom, panel, view, press, reach, list, sent } = await openPanel([codex("missing")]);
      try {
        await reach(start);
        list([...fresh.apps]);
        const before = sent().length;
        await panel.load();
        await settle();
        assert.deepEqual(sent().slice(before), ["agent-apps"], "the read sends nothing more");
        assert.deepEqual(view(), plain);
        if (pressed) {
          await press(pressed[0]);
          assert.deepEqual(sent().slice(before + 1), [pressed[1]], "one press, one request");
        }
      } finally { dom.window.close(); }
    });

    // Check again already clears the recovery; these stay green.
    test(`control: on Windows after ${start}, Check again listing ${name} shows that list`, async () => {
      const { dom, panel, view, reach, list, sent } = await openPanel([codex("missing")]);
      try {
        await reach(start);
        list([...fresh.apps]);
        const before = sent().length;
        await panel.load(true);
        await settle();
        assert.deepEqual(sent().slice(before), ["agent-apps:refresh"]);
        assert.deepEqual(view(), fresh.row ?? INSTALL);
      } finally { dom.window.close(); }
    });
  }

  for (const [label, next] of [
    ["the update's copy is listed as missing", codex("missing", { selectedByUpdate: true })],
    ["a signed-in Codex was not chosen by the update", codex("signed-in")],
  ] as const) {
    test(`control: on Windows after ${start}, a plain read where ${label} keeps the recovery`, async () => {
      const { dom, panel, view, reach, list, sent } = await openPanel([codex("missing")]);
      try {
        await reach(start);
        list([next]);
        const before = sent().length;
        await panel.load();
        await settle();
        assert.deepEqual(view(), STARTS[start]);
        assert.deepEqual(sent().slice(before), ["agent-apps"]);
      } finally { dom.window.close(); }
    });
  }

  test(`control: on Windows after ${start}, a cancelled read keeps the recovery`, async () => {
    const { dom, panel, view, reach, list, cancelNextRead } = await openPanel([codex("missing")]);
    try {
      await reach(start);
      list([codex("signed-out", { selectedByUpdate: true })]);
      cancelNextRead();
      await panel.load();
      assert.deepEqual(view(), STARTS[start]);
    } finally { dom.window.close(); }
  });

  test(`control: on Windows after ${start}, a read that started before it and arrives after it keeps the recovery`, async () => {
    const { dom, panel, view, reach, list, holdNextRead, releaseRead } = await openPanel([codex("missing")]);
    try {
      holdNextRead();
      list([codex("signed-out", { selectedByUpdate: true })]);
      const read = panel.load();
      await settle();
      list([codex("missing")]);
      await reach(start);
      releaseRead();
      await read;
      assert.deepEqual(view(), STARTS[start], "the earlier read is ignored");
    } finally { dom.window.close(); }
  });
}

test("control: on Windows, a failed update of a verification that was already pending keeps its Try again while it stays pending", async () => {
  const { dom, panel, view, press, replaceAnswers, sent } = await openPanel([codex("signed-out", { pendingCodexUpdate: FOLDER })]);
  try {
    replaceAnswers("locked");
    await press("Try again");
    assert.deepEqual(view(), STARTS.locked);
    const before = sent().length;
    await panel.load();
    await settle();
    assert.deepEqual(view(), STARTS.locked, "the same pending verification keeps the failure's recovery");
    assert.deepEqual(sent().slice(before), ["agent-apps"]);
  } finally { dom.window.close(); }
});

// The service can resume a verification in the standalone folder or in Cotal's own alternate folder, and Windows compares
// folders without regard to letter case. A verification pending in another folder is a new one; the same folder written
// with other capitals is the same one.
const ALTERNATE = "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\cotal-standalone-Ab12Cd\\bin";
test("on Windows, a failed verification gives way on a plain read to a verification pending in another folder, and nothing runs by itself", async () => {
  const { dom, panel, view, line, press, list, replaceAnswers, sent } = await openPanel([codex("signed-out", { pendingCodexUpdate: FOLDER })]);
  try {
    replaceAnswers("locked");
    await press("Try again");
    assert.deepEqual(view(), STARTS.locked);
    assert.equal(line(), FOLDER, "the failure names the folder it was verifying");
    list([codex("signed-out", { pendingCodexUpdate: ALTERNATE })]);
    const before = sent().length;
    await panel.load();
    await settle();
    assert.deepEqual(sent().slice(before), ["agent-apps"], "no replace runs by itself");
    assert.deepEqual(view(), { status: "Finish verifying the Codex update.", actions: ["Try again"] });
    assert.equal(line(), ALTERNATE, "the row names the folder now pending");
  } finally { dom.window.close(); }
});

test("control: on Windows, a failed verification keeps its recovery when the same folder is listed pending with other capitals", async () => {
  const { dom, panel, view, line, press, list, replaceAnswers, sent } = await openPanel([codex("signed-out", { pendingCodexUpdate: FOLDER })]);
  try {
    replaceAnswers("locked");
    await press("Try again");
    list([codex("signed-out", { pendingCodexUpdate: FOLDER.toLowerCase() })]);
    const before = sent().length;
    await panel.load();
    await settle();
    assert.deepEqual(view(), STARTS.locked, "the same folder in other capitals is the same verification");
    assert.equal(line(), FOLDER);
    assert.deepEqual(sent().slice(before), ["agent-apps"]);
  } finally { dom.window.close(); }
});

test("control: on Windows, a failed update that offers Open folder keeps it on a plain read of an unchanged list", async () => {
  const { dom, panel, view, press, reach, replaceAnswers, sent } = await openPanel([codex("missing")]);
  try {
    await reach("prompt");
    replaceAnswers("folder");
    await press("Update Codex");
    const folder = { status: "Move any unrelated files out of the older Codex folder before updating it.", actions: ["Open folder"] };
    assert.deepEqual(view(), folder);
    const before = sent().length;
    await panel.load();
    await settle();
    assert.deepEqual(view(), folder);
    assert.deepEqual(sent().slice(before), ["agent-apps"]);
  } finally { dom.window.close(); }
});

test("control: on Windows, a verified copy read while another copy runs the service offers no action and sends nothing", async () => {
  const { dom, panel, view, reach, list, manage, sent } = await openPanel([codex("missing")]);
  try {
    await reach("locked");
    list([codex("signed-out", { selectedByUpdate: true })]);
    manage("other-copy");
    const before = sent().length;
    await panel.load();
    await settle();
    assert.deepEqual(view().actions, []);
    assert.deepEqual(sent().slice(before), ["agent-apps"]);
  } finally { dom.window.close(); }
});

test("control: on Windows, a plain read that Check again superseded has no effect when it arrives", async () => {
  const { dom, panel, view, reach, list, holdNextRead, releaseRead } = await openPanel([codex("missing")]);
  try {
    await reach("locked");
    holdNextRead();
    list([codex("signed-out", { selectedByUpdate: true })]);
    const read = panel.load();
    await settle();
    list([codex("missing")]);
    // Check again waits for the plain read in flight, so the plain read is released after Check again has started.
    const checked = panel.load(true);
    releaseRead();
    await read;
    await checked;
    await settle();
    assert.deepEqual(view(), INSTALL, "the row keeps what Check again read");
  } finally { dom.window.close(); }
});
