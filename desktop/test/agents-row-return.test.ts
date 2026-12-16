import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { JSDOM } = createRequire(import.meta.url)("jsdom");
import { renderAgents } from "../src/agents.js";

const markup = '<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>';
const agent = { name: "writer", lifecycleUid: "lc-1", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" };
const read = (agents: unknown[], space = "team") => ({ space, state: "read", agents });
const live = { agents: [read([agent])], agentTerminal: true };
const replaced = { agents: [read([{ ...agent, lifecycleUid: "lc-2" }])], agentTerminal: true };
const ops = ["agent-stop", "agent-terminal"] as const;

const missing: [string, Record<string, unknown>, string | RegExp][] = [
  ["agents omitted", { agentTerminal: true }, /could not read/],
  ["agents empty", { agents: [], agentTerminal: true }, "(0)"],
  ["agents unreadable", { agents: [{ space: "team", state: "unreadable" }], agentTerminal: true }, /could not read/],
];

function install(name: string, value: unknown): unknown {
  const prior = Reflect.get(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return prior;
}
function restore(name: string, prior: unknown): void {
  if (prior === undefined) Reflect.deleteProperty(globalThis, name);
  else install(name, prior);
}

// jsdom has neither Element.animate nor matchMedia. The fake fade ends only when the test says so.
function mount(reduced = false) {
  const dom = new JSDOM(markup);
  const fades: { onfinish: (() => void) | null }[] = [];
  dom.window.Element.prototype.animate = () => { const fade = { onfinish: null }; fades.push(fade); return fade; };
  const priorDocument = install("document", dom.window.document);
  const priorMedia = install("matchMedia", (query: string) => ({ matches: reduced, media: query }));
  const controls = { pending: new Map(), act: () => {} };
  const root = dom.window.document.getElementById("running-agents") as HTMLElement;
  return {
    root, fades, document: dom.window.document as Document,
    render: (status: Record<string, unknown>) => renderAgents(status, root, controls),
    finishFades: () => { for (const fade of fades.splice(0)) fade.onfinish?.(); },
    done: () => { restore("document", priorDocument); restore("matchMedia", priorMedia); dom.window.close(); },
  };
}
type View = ReturnType<typeof mount>;

const rows = (view: View) => view.root.querySelectorAll(".agent-row").length;
const buttons = (view: View) => view.root.querySelectorAll("#agent-list button").length;
const enabled = (view: View) => Array.from(view.root.querySelectorAll<HTMLButtonElement>("#agent-list button")).filter(button => !button.hidden && !button.disabled);
const count = (view: View) => view.root.querySelector(".agent-count")!.textContent!;
const names = (view: View) => Array.from(view.root.querySelectorAll(".agent-name"), name => name.textContent);
const holder = (view: View) => { const active = view.document.activeElement as HTMLElement | null; return active?.id || active?.dataset.op || active?.tagName; };

function focusOn(view: View, op: string): HTMLButtonElement {
  const button = view.root.querySelector<HTMLButtonElement>(`button[data-op="${op}"]`)!;
  button.focus();
  assert.equal(holder(view), op, "precondition: the button has focus");
  return button;
}
function expectBack(view: View, label: string): void {
  assert.equal(rows(view), 1, `${label}: rows`);
  assert.equal(enabled(view).length, 2, `${label}: enabled buttons`);
  assert.equal(count(view), "(1)", `${label}: count`);
}

for (const [name, gone, shown] of missing) {
  test(`[bug] ${name}, then the same agent within the fade: the row and both controls stay`, () => {
    const view = mount();
    try {
      view.render(live);
      focusOn(view, "agent-stop");
      view.render(gone);
      view.render(live);
      view.finishFades();
      expectBack(view, "after the fade ended");
    } finally { view.done(); }
  });
  for (const op of ops) {
    test(`[design] ${name}, focus on ${op}: no row while missing, then back with the heading focused`, () => {
      const view = mount();
      try {
        view.render(live);
        focusOn(view, op);
        view.render(gone);
        assert.equal(rows(view), 0, "rows while the agent is missing");
        assert.equal(buttons(view), 0, "buttons while the agent is missing");
        assert.equal(holder(view), "agents-heading", "focus while the agent is missing");
        if (typeof shown === "string") assert.equal(count(view), shown, "count while the agent is missing");
        else assert.match(count(view), shown, "count while the agent is missing");
        view.render(live);
        view.finishFades();
        assert.equal(holder(view), "agents-heading", "focus after the return");
        expectBack(view, "after the return");
      } finally { view.done(); }
    });
  }
}

for (const op of ops) {
  test(`[design] same name, new lifecycle, focus on ${op}: the old button is detached at once`, () => {
    const view = mount();
    try {
      view.render(live);
      const old = focusOn(view, op);
      view.render(replaced);
      assert.equal(old.isConnected, false, "the old button is detached");
      assert.equal(rows(view), 1, "rows");
      assert.equal(enabled(view).length, 2, "enabled buttons");
      assert.equal(holder(view), "agents-heading", "focus");
    } finally { view.done(); }
  });
  test(`[design] exited only, focus on ${op}: says Exited, counts 0, offers nothing`, () => {
    const view = mount();
    try {
      view.render(live);
      focusOn(view, op);
      view.render({ agents: [read([{ ...agent, state: "exited" }])], agentTerminal: true });
      assert.equal(view.root.querySelector(".agent-time")!.textContent, "Exited", "status word");
      assert.equal(count(view), "(0)", "count");
      assert.equal(enabled(view).length, 0, "enabled buttons");
      assert.equal(holder(view), "agents-heading", "focus");
    } finally { view.done(); }
  });
  test(`[${op === "agent-stop" ? "control" : "design"}] terminal lost, focus on ${op}: only Stop is offered`, () => {
    const view = mount();
    try {
      view.render(live);
      focusOn(view, op);
      view.render({ agents: live.agents });
      assert.deepEqual(enabled(view).map(button => button.dataset.op), ["agent-stop"], "enabled buttons");
      // jsdom keeps focus on a button that becomes hidden, so only a render that moves focus passes for Terminal.
      assert.equal(holder(view), op === "agent-stop" ? "agent-stop" : "agents-heading", "focus");
    } finally { view.done(); }
  });
  test(`[control] an earlier live sibling is inserted and removed, focus on ${op}: the focused button keeps focus`, () => {
    const view = mount();
    try {
      view.render(live);
      const pressed = focusOn(view, op);
      view.render({ agents: [read([{ ...agent, name: "alpha", lifecycleUid: "lc-0" }, agent])], agentTerminal: true });
      assert.equal(rows(view), 2, "rows after the insert");
      assert.equal(view.document.activeElement === pressed, true, "focus after the insert");
      view.render(live);
      view.finishFades();
      assert.equal(rows(view), 1, "rows after the removal");
      assert.equal(view.document.activeElement === pressed, true, "focus after the removal");
    } finally { view.done(); }
  });
}

test("[design] an earlier exited agent is added: the live one stays first and is the only one counted", () => {
  const view = mount();
  try {
    view.render(live);
    view.render({ agents: [read([{ ...agent, name: "alpha", lifecycleUid: "lc-0", state: "exited" }, agent])], agentTerminal: true });
    assert.equal(rows(view), 2, "rows");
    assert.deepEqual(names(view), ["writer", "alpha"], "order");
    assert.equal(count(view), "(1)", "count");
    assert.equal(enabled(view).length, 2, "enabled buttons");
  } finally { view.done(); }
});

test("[control] another space is unreadable: the warning shows and no total is claimed", () => {
  const view = mount();
  try {
    view.render(live);
    view.render({ agents: [read([agent]), { space: "other", state: "unreadable" }], agentTerminal: true });
    assert.equal(view.root.querySelector<HTMLElement>("#agents-unavailable")!.hidden, false, "warning shown");
    assert.match(view.root.querySelector("#agents-unavailable")!.textContent!, /Could not read agents in other/, "warning text");
    assert.match(count(view), /could not read/, "count");
    assert.equal(rows(view), 1, "rows");
    assert.equal(enabled(view).length, 2, "enabled buttons");
  } finally { view.done(); }
});

test("[design] the same identity observed twice: one row, counted once", () => {
  const view = mount();
  try {
    view.render({ agents: [read([agent, agent])], agentTerminal: true });
    assert.equal(rows(view), 1, "rows");
    assert.equal(count(view), "(1)", "count");
    assert.equal(enabled(view).length, 2, "enabled buttons");
  } finally { view.done(); }
});

test("[control] a different lifecycle: after the fade there is one row with both controls", () => {
  const view = mount();
  try {
    view.render(live);
    view.render(replaced);
    view.finishFades();
    expectBack(view, "after the fade ended");
  } finally { view.done(); }
});

test("[control] the same agent returns after the fade ended: a new row with both controls", () => {
  const view = mount();
  try {
    view.render(live);
    view.render({ agentTerminal: true });
    view.finishFades();
    assert.equal(rows(view), 0, "rows while the agent is missing");
    view.render(live);
    expectBack(view, "after the return");
  } finally { view.done(); }
});

test("[control] reduced motion: the row is removed at once and returns with both controls", () => {
  const view = mount(true);
  try {
    view.render(live);
    view.render({ agentTerminal: true });
    assert.equal(rows(view), 0, "rows while the agent is missing");
    assert.equal(view.fades.length, 0, "no fade started");
    view.render(live);
    expectBack(view, "after the return");
  } finally { view.done(); }
});
