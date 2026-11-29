// Rule 0 render sweep: every state in desktop/test/rule-zero-cases.ts, rendered through the production
// renderer at both widths. Each one must show a title and, where the state has a fix, exactly one enabled
// action, and nothing a person reads may be terminal text, a web address or a file path. Status-field
// states also assert the shared word in the pill and the approved title.
//
// Run: pnpm --dir desktop build && node --import tsx desktop/test/render/rule-zero-sweep.mjs
// Narrow it with CASES=rule0-disk-full,rule0-code-CONFLICT,rule0-stop-LOCK_HELD (names below).
import assert from "node:assert/strict";
import { scenarios } from "./fixtures.mjs";
import { ADDRESS_TEXT, COMMAND_TEXT, REFUSAL_CODES, STATUS_FIELD_CASES, STOP_SCREEN_CODES, STOP_TERMINAL_SENTENCES, STOP_UNCONFIRMED } from "../rule-zero-cases.ts";

const visibleText = page => page.evaluate(() => {
  const read = id => document.getElementById(id)?.textContent ?? "";
  const rows = [...document.querySelectorAll('[data-testid="connected-space-row"]')].map(row => row.textContent ?? "").join("\n");
  return { title: read("connection-title"), description: read("connection-description"), details: read("refusal-detail"), rows, pill: read("sidebar-status-word") };
});
const enabledActions = page => page.evaluate(() => {
  const panel = document.getElementById("recovery-panel");
  if (!panel || panel.hidden) return [];
  return [...panel.querySelectorAll("button, a")].filter(el => !el.hidden && !el.disabled).map(el => el.textContent?.trim() ?? "");
});
const noTerminalOrAddress = (name, text) => {
  for (const [part, value] of Object.entries(text)) {
    if (part === "pill") continue;
    assert.doesNotMatch(value, COMMAND_TEXT, `${name}: ${part} carries terminal text`);
    assert.doesNotMatch(value, ADDRESS_TEXT, `${name}: ${part} names a web address or path`);
  }
};

// Codes whose single button the owner has named. NO_AVAILABLE_CONNECTOR (decided 2026-11-28): the
// window re-reads by itself when the person comes back from Agent apps, so there is no Check again.
const DECIDED_LABEL = { NO_AVAILABLE_CONNECTOR: "Set up agent apps" };

const refusalCases = Object.entries(REFUSAL_CODES).map(([code, action]) => ({
  name: `rule0-code-${code}`,
  // A bare NOT_RUNNING means nothing is set up yet, and the welcome steps show by design; its error
  // screen is the installed-but-stopped service, which the stub serves through serviceStopped.
  state: code === "NOT_RUNNING" ? { installed: true, serviceStopped: true } : { installed: true, offline: true, offlineCode: code },
  expect: async page => {
    const text = await visibleText(page);
    assert.ok(text.title.trim(), `${code}: the screen has a title`);
    const actions = await enabledActions(page);
    if (action === "none") assert.deepEqual(actions, [], `${code}: no button is offered`);
    else if (DECIDED_LABEL[code]) assert.deepEqual(actions, [DECIDED_LABEL[code]], `${code}: the one action`);
    else assert.equal(actions.length, 1, `${code}: exactly one enabled action, got ${JSON.stringify(actions)}`);
    noTerminalOrAddress(code, text);
  },
}));

const statusCases = STATUS_FIELD_CASES.map(item => ({
  name: `rule0-${item.name}`,
  state: item.state,
  expect: async page => {
    const text = await visibleText(page);
    console.log(`RULE0 ${item.name}: ${JSON.stringify({ pill: text.pill, title: text.title })}`);
    assert.equal(text.pill, item.word, `${item.name}: pill word`);
    assert.equal(text.title, item.title, `${item.name}: title`);
    const actions = await enabledActions(page);
    if (item.action) assert.deepEqual(actions, [item.action], `${item.name}: the one action`);
    noTerminalOrAddress(item.name, text);
  },
}));

// The Stop screen, driven through Settings' real Stop button and the stub's answer to {op:"stop"}.
// Every refusal carries terminal text and a path in its message, so the screen must show its own
// sentence instead. powerRequests and powerStatusReads count what the window actually sent.
const STOP_STATE = { installed: true, connected: true, signedIn: true };
const TERMINAL_MESSAGE = "Run `cotal daemon stop` for /Users/ada/Library/LaunchAgents/ai.cotal.daemon.plist";
const stopRefusalFor = code => code === "STOP_NOT_SENT"
  ? { code: "OPERATION_UNKNOWN", native: { code: "STOP_NOT_SENT" }, message: TERMINAL_MESSAGE }
  : { code, message: TERMINAL_MESSAGE };
const pressStop = async page => { await page.click("#view-settings"); await page.click("#stop-service"); };
const settingsText = page => page.locator("#settings-panel").innerText();
const noTerminalInSettings = async (name, page) => {
  const text = await settingsText(page);
  assert.doesNotMatch(text, COMMAND_TEXT, `${name}: Settings carries terminal text`);
  assert.doesNotMatch(text, ADDRESS_TEXT, `${name}: Settings names a web address or path`);
};

const stopCodeCases = Object.entries(STOP_SCREEN_CODES).map(([code, action]) => ({
  name: `rule0-stop-${code}`,
  state: { ...STOP_STATE, stopRefusal: stopRefusalFor(code) },
  act: pressStop,
  expect: async page => {
    const again = page.getByRole("button", { name: "Stop again", exact: true });
    if (action === "stop") {
      await again.waitFor({ timeout: 3500 });
      assert.deepEqual(await page.locator("#service-controls").getByRole("button").allTextContents(), ["Stop again"], `${code}: one Stop again`);
      assert.ok((await page.locator("#service-stop-refusal-copy").textContent())?.trim(), `${code}: the Stop screen has a sentence`);
      await noTerminalInSettings(code, page);
    } else {
      // Handed to the shared table: a second Stop can't clear this cause, so it must not be offered.
      await page.waitForTimeout(1500);
      assert.equal(await again.count(), 0, `${code}: offers Stop again, which can't fix it`);
      const actions = await enabledActions(page);
      if (action === "none") assert.deepEqual(actions, [], `${code}: no button is offered`);
      else assert.equal(actions.length, 1, `${code}: exactly one enabled action, got ${JSON.stringify(actions)}`);
      noTerminalOrAddress(code, await visibleText(page));
    }
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0, `${code}: a coded refusal is not re-read`);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }], `${code}: one Stop sent`);
  },
}));

// Answers that don't say whether the service stopped: the window re-reads status until it sees the
// service stop or 10 s pass (#11231 item 18), then ends on what it saw. A stop that settles is seen on
// the first read; one still running is read again until the bound. Never a second Stop.
const unconfirmedAnswers = [
  ...STOP_UNCONFIRMED.map(kind => ({ kind, state: kind === "no-reply" ? { stopNoReply: true } : { stopRefusal: { code: kind } } })),
  ...STOP_TERMINAL_SENTENCES.map((message, index) => ({ kind: `OPERATION_UNKNOWN-sentence${index + 1}`, state: { stopRefusal: { code: "OPERATION_UNKNOWN", message } } })),
];
const stopUnconfirmedCases = unconfirmedAnswers.flatMap(({ kind, state }) => ["running", "stopped", "unreadable"].map(ending => ({
  name: `rule0-stop-${kind}-${ending}`,
  state: { ...STOP_STATE, ...state },
  act: async page => {
    await pressStop(page);
    await page.locator("#service-stop-result").waitFor({ timeout: 3500 });
    await page.evaluate(value => {
      if (value === "stopped") Object.assign(window.__renderState, { serviceStopped: true, stoppedByYou: true });
      if (value === "unreadable") window.__renderState.powerStatusUnavailable = true;
    }, ending);
    await page.locator("#service-stop-result").waitFor({ state: "hidden", timeout: ending === "running" ? 15000 : 6000 });
  },
  expect: async page => {
    const name = `${kind}-${ending}`;
    if (ending === "running") {
      assert.equal(await page.locator("#service-stop-refusal-copy").textContent(), "The background service is still running. It wasn't stopped.", `${name}: the ending says what it saw`);
      assert.deepEqual(await page.locator("#service-controls").getByRole("button").allTextContents(), ["Stop again"], `${name}: one Stop again`);
      await noTerminalInSettings(name, page);
    } else {
      const label = ending === "stopped" ? "Start service" : "Repair";
      await page.getByRole("button", { name: label, exact: true }).first().waitFor({ timeout: 3500 });
      assert.deepEqual(await enabledActions(page), [label], `${name}: the one action`);
    }
    noTerminalOrAddress(name, await visibleText(page));
    const reads = await page.evaluate(() => window.__renderState.powerStatusReads);
    if (ending === "running") assert.ok(reads > 1, `${name}: still running is read again before it says so, got ${reads}`);
    else assert.equal(reads, 1, `${name}: a stop that settles is seen on the first read`);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }], `${name}: no second Stop`);
  },
})));

// Start keeps the shared table: a coded refusal of Start is that code's own screen.
const startCases = ["CONFLICT"].map(code => ({
  name: `rule0-start-${code}`,
  state: { installed: true, serviceStopped: true, stoppedByYou: true, connected: true, signedIn: true, startRefusal: { code, message: TERMINAL_MESSAGE } },
  act: page => page.click("#recover"),
  expect: async page => {
    await page.locator("#service-start-result").waitFor({ state: "hidden", timeout: 3500 });
    await page.waitForTimeout(500);
    const actions = await enabledActions(page);
    if (REFUSAL_CODES[code] === "none") assert.deepEqual(actions, [], `start ${code}: no button is offered`);
    else assert.equal(actions.length, 1, `start ${code}: exactly one enabled action, got ${JSON.stringify(actions)}`);
    noTerminalOrAddress(`start ${code}`, await visibleText(page));
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "start" }], `start ${code}: one Start sent`);
  },
}));

scenarios.splice(0, scenarios.length, ...refusalCases, ...statusCases, ...stopCodeCases, ...stopUnconfirmedCases, ...startCases);
await import("./run.mjs");
