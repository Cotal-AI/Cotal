import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An install that finds another copy of Cotal now runs the background service says the app is installed but can't be used
// yet. That sentence stands while a list Cotal accepts still shows the same app installed; once a newer list shows it missing,
// absent or a different package, only the other copy's own sentence remains, with Fix in Connection. These cases drive the
// real panel class, bundled for a jsdom window, against a stand-in service that records every request.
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

const TITLES = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "pi", jcode: "Jcode", hermes: "Hermes" } as const;
type Name = keyof typeof TITLES;
const NAMES = Object.keys(TITLES) as Name[];
const row = (name: Name, state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title: TITLES[name], maker: "Maker", state, install: { source: `${name}.example` },
  ...(name === "claude" || name === "codex" ? { signIn: true } : {}),
  ...(state === "missing" ? { missing: [name === "hermes" ? "uv" : name] } : { version: "1.0.0" }), ...extra,
} as AgentApp);
const missingApps = () => NAMES.map(name => row(name, "missing"));

const OTHER_COPY = "Another copy of Cotal runs the background service (the Cotal app). This copy can show your agent apps but can't change them.";
const installedThere = (name: Name) => name === "hermes"
  ? "uv is installed. Another copy of Cotal runs the background service (the Cotal app), so this copy can't finish setting up Hermes."
  : `${TITLES[name]} is installed. Another copy of Cotal runs the background service (the Cotal app), so ${TITLES[name]} can't be used yet.`;
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

/** The panel over a service that lists six missing apps on this copy. An install succeeds and answers that another copy of
 *  Cotal now runs the background service; from then on each list says so. A list read can be held until the case releases it. */
async function openPanel() {
  let listed = missingApps();
  let management = "local";
  let hold = false;
  const held: (() => void)[] = [];
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "darwin",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: Name; refresh?: boolean }) {
      requests.push(request.op === "agent-apps" ? `agent-apps${request.refresh ? ":refresh" : ""}` : `${request.op}:${request.name}`);
      if (request.op === "agent-apps") {
        const answer = reply({ apps: listed, management, ...(management === "other-copy" ? { serviceOwner: { kind: "app" } } : {}) });
        if (!hold) return answer;
        hold = false;
        return new Promise(resolve => held.push(() => resolve(answer)));
      }
      if (request.op === "agent-app-install") {
        const app = row(request.name!, "installed");
        listed = listed.map(item => item.name === app.name ? app : item);
        management = "other-copy";
        return reply({ app, serviceOwner: { kind: "app" } });
      }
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
  /** What a person sees of the service: the owner sentence, whether Fix in Connection is offered, and whether apps can change. */
  const owner = () => {
    panel.renderPanel(list, message, refresh, detail, listParts);
    return { text: panel.ownerMessage as string, fix: panel.showFixConnection as boolean, readOnly: panel.readOnly as boolean };
  };
  /** Whether the panel's Check again button is offered to a person. */
  const refreshShown = () => { panel.renderPanel(list, message, refresh, detail, listParts); return !refresh.hidden; };
  return {
    dom, panel, owner, refreshShown,
    list: (apps: AgentApp[]) => { listed = apps; },
    setManagement: (value: string) => { management = value; },
    holdNextRead: () => { hold = true; },
    releaseRead: () => held.shift()!(),
    sent: () => [...requests],
  };
}

/** The later lists: the same app still installed, listed missing, gone from the list, or listed as a different package. */
const LATER = {
  kept: (name: Name) => missingApps().map(item => item.name === name ? row(name, "installed") : item),
  missing: (name: Name) => missingApps(),
  absent: (name: Name) => missingApps().filter(item => item.name !== name),
  "another package": (name: Name) => missingApps().map(item => item.name === name ? row(name, "installed", { package: "example-replacement" }) : item),
} as const;

for (const name of NAMES) {
  for (const [later, apps] of Object.entries(LATER) as [keyof typeof LATER, (name: Name) => AgentApp[]][]) {
    const kept = later === "kept";
    // Window focus, reopening the tab and focus on an open detail all send this plain read.
    test(`${kept ? "control: " : ""}after installing ${TITLES[name]} hands the service to another copy, a plain read listing it ${later} ${kept ? "keeps" : "drops"} the installed sentence and keeps Fix in Connection`, async () => {
      const { dom, panel, owner, list, sent } = await openPanel();
      try {
        await panel.install(name);
        assert.deepEqual(owner(), { text: installedThere(name), fix: true, readOnly: true }, "the install's sentence shows at once");
        list(apps(name));
        const before = sent().length;
        await panel.load();
        await settle();
        assert.deepEqual(sent().slice(before), ["agent-apps"], "exactly one plain read, and nothing else");
        assert.deepEqual(owner(), { text: kept ? installedThere(name) : OTHER_COPY, fix: true, readOnly: true });
      } finally { dom.window.close(); }
    });
  }
}

// While another copy runs the service the panel hides its Check again button, so no person can press it here. This case
// calls the explicit refresh read directly, which other code paths use, and checks it reads the list the same way.
test("after installing Codex hands the service to another copy, an explicit refresh read listing it missing drops the installed sentence, with Check again hidden", async () => {
  const { dom, panel, owner, list, sent, refreshShown } = await openPanel();
  try {
    await panel.install("codex");
    assert.equal(refreshShown(), false, "no Check again is offered while another copy runs the service");
    list(LATER.missing("codex"));
    const before = sent().length;
    await panel.load(true);
    await settle();
    assert.deepEqual(sent().slice(before), ["agent-apps:refresh"]);
    assert.deepEqual(owner(), { text: OTHER_COPY, fix: true, readOnly: true });
    assert.equal(refreshShown(), false, "Check again stays hidden");
  } finally { dom.window.close(); }
});

// Controls, green before the change.
test("control: a list that says this copy runs the service again drops the other copy's sentences", async () => {
  const { dom, panel, owner, list, setManagement } = await openPanel();
  try {
    await panel.install("pi");
    list(LATER.kept("pi"));
    setManagement("local");
    await panel.load();
    assert.equal(owner().text, "");
  } finally { dom.window.close(); }
});

test("control: a read that started before the install and arrives after it does not change the installed sentence", async () => {
  const { dom, panel, owner, list, holdNextRead, releaseRead } = await openPanel();
  try {
    holdNextRead();
    const read = panel.load();
    await settle();
    await panel.install("jcode");
    list(LATER.missing("jcode"));
    releaseRead();
    await read;
    await settle();
    assert.deepEqual(owner(), { text: installedThere("jcode"), fix: true, readOnly: true }, "the earlier read is ignored");
  } finally { dom.window.close(); }
});

test("control: another app going missing leaves the installed app's sentence", async () => {
  const { dom, panel, owner, list } = await openPanel();
  try {
    await panel.install("opencode");
    list(LATER.kept("opencode").filter(item => item.name !== "pi"));
    await panel.load();
    assert.equal(owner().text, installedThere("opencode"));
  } finally { dom.window.close(); }
});
