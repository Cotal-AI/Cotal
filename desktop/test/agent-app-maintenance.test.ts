import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { maintenanceButtons, maintenanceConfirm, renderMaintenanceActions, type MaintenanceRow } from "../src/agent-app-maintenance.ts";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

const row = (extra: Partial<MaintenanceRow> = {}): MaintenanceRow => ({ name: "claude", title: "Claude Code", update: { state: "unknown" }, actions: [], ...extra });

function withDom<T>(run: (container: HTMLElement) => T): T {
  const dom = new JSDOM("<div id=c></div>");
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try { return run(dom.window.document.getElementById("c")); } finally { globalThis.document = prior; dom.window.close(); }
}
const labels = (container: HTMLElement) => [...container.querySelectorAll("button")].map(button => button.textContent);

test("D1 Update shows only for an offered version, and nothing shows for unknown or current", () => {
  assert.deepEqual(maintenanceButtons(row({ update: { state: "available", version: "2.1.332" }, actions: ["update"] })), [{ op: "update", label: "Update" }]);
  assert.deepEqual(maintenanceButtons(row({ update: { state: "unknown" }, actions: ["update"] })), []);
  assert.deepEqual(maintenanceButtons(row({ update: { state: "current" }, actions: [] })), []);
  assert.deepEqual(maintenanceButtons(row({ update: { state: "available", version: "2.1.332" }, actions: [] })), [], "a version without the offered action shows no button");
  assert.deepEqual(maintenanceButtons(row({ actions: ["remove"] })), [{ op: "remove", label: "Remove" }]);
  withDom(container => {
    renderMaintenanceActions(container, row(), { disabled: false, request: () => assert.fail("nothing to send") });
    assert.equal(container.childElementCount, 0);
  });
});

test("D2 Update and Remove confirm first and say what stays", () => {
  const update = maintenanceConfirm(row({ update: { state: "available", version: "2.1.332" }, actions: ["update"] }), "update");
  assert.equal(update.confirm, "Update");
  assert.equal(update.sentence, "Version 2.1.332 of Claude Code is available. Update now? This runs Claude Code's own update, which installs the newest version on its update channel.");
  assert.ok(!/to version 2\.1\.332/.test(update.sentence), "the confirmation does not promise one exact version; the maker installs its channel's newest");
  assert.ok(!/keep working|running/i.test(update.sentence), "no promise about running agents before real continuity is proven");
  const remove = maintenanceConfirm(row({ actions: ["remove"] }), "remove");
  assert.equal(remove.confirm, "Remove");
  assert.equal(remove.sentence, "Remove Claude Code from this computer? Your Claude Code sign-in and settings stay on this computer.");
});

test("R4b a Remove with running agents names them and offers one button that stops them first", () => {
  const view = maintenanceConfirm(row({ actions: ["remove"] }), "remove", ["reviewer", "builder"]);
  assert.deepEqual(view.agents, ["reviewer", "builder"]);
  assert.equal(view.confirm, "Stop these agents and remove");
  assert.equal(view.sentence, "These agents use Claude Code. Removing it stops them first. Your Claude Code sign-in and settings stay on this computer.");
  withDom(container => {
    const sent: unknown[][] = [];
    const opts = { disabled: false, agentsUsing: ["reviewer", "builder"], removeConsent: "challenge-1", request: (...args: unknown[]) => sent.push(args) };
    renderMaintenanceActions(container, row({ actions: ["remove"] }), opts);
    container.querySelector("button")!.click();
    assert.deepEqual([...container.querySelectorAll("li")].map(item => item.textContent), ["reviewer", "builder"]);
    assert.deepEqual(labels(container), ["Stop these agents and remove", "Cancel"]);
    container.querySelector("button")!.click();
    assert.deepEqual(sent, [["remove", "claude", "challenge-1"]], "the host's consent for exactly the listed agents goes with the confirmation");
  });
  withDom(container => {
    const sent: unknown[][] = [];
    renderMaintenanceActions(container, row({ actions: ["remove"] }), { disabled: false, agentsUsing: ["reviewer"], request: (...args: unknown[]) => sent.push(args) });
    container.querySelector("button")!.click();
    const stop = container.querySelector("button") as HTMLButtonElement;
    assert.equal(stop.textContent, "Stop these agents and remove");
    assert.ok(stop.disabled, "names listed without a live review token leave the stop button disabled");
    stop.click();
    assert.deepEqual(sent, [], "nothing is sent without the host's token");
  });
  withDom(container => {
    const sent: unknown[][] = [];
    renderMaintenanceActions(container, row({ actions: ["remove"] }), { disabled: false, request: (...args: unknown[]) => sent.push(args) });
    container.querySelector("button")!.click();
    container.querySelector("button")!.click();
    assert.deepEqual(sent, [["remove", "claude"]], "with no agents listed only {op, app} is sent, which starts the host's review");
  });
});

test("D3 buttons are disabled while another change runs", () => {
  withDom(container => {
    const offered = row({ update: { state: "available", version: "2.1.332" }, actions: ["update", "remove"] });
    renderMaintenanceActions(container, offered, { disabled: true, request: () => assert.fail("disabled") });
    assert.deepEqual(labels(container), ["Update", "Remove"]);
    assert.ok([...container.querySelectorAll("button")].every(button => button.disabled));
  });
});

test("D4 only {op, app} is sent, and only after the confirmation; Cancel sends nothing", () => {
  withDom(container => {
    const sent: unknown[][] = [];
    const offered = row({ update: { state: "available", version: "2.1.332" }, actions: ["update", "remove"] });
    const opts = { disabled: false, request: (...args: unknown[]) => sent.push(args) };
    renderMaintenanceActions(container, offered, opts);
    (container.querySelector("button") as HTMLButtonElement).click();
    assert.equal(sent.length, 0, "the first press only opens the confirmation");
    assert.equal(container.style.gridColumn, "2 / -1", "the confirmation spans the row under the app's name");
    assert.deepEqual(labels(container), ["Update", "Cancel"]);
    (container.querySelectorAll("button")[1] as HTMLButtonElement).click();
    assert.equal(sent.length, 0, "Cancel sends nothing");
    assert.equal(container.style.gridColumn, "", "the buttons return to the action column");
    assert.deepEqual(labels(container), ["Update", "Remove"]);
    (container.querySelectorAll("button")[1] as HTMLButtonElement).click();
    (container.querySelector("button") as HTMLButtonElement).click();
    assert.deepEqual(sent, [["remove", "claude"]]);
    // A confirmation for an action the service no longer offers closes on the next render.
    renderMaintenanceActions(container, offered, opts);
    (container.querySelector("button") as HTMLButtonElement).click();
    renderMaintenanceActions(container, row(), opts);
    assert.equal(container.childElementCount, 0);
  });
});
