import assert from "node:assert/strict";

const row = '[data-app="codex"]';
const open = `${row} .app-open`;
const cases = [
  ["list", "#apps-refresh", "#apps-title", "same"],
  ["row", `${row} .app-action button`, open, "same"],
  ["detail", "#app-detail-body button", "#app-detail-title", "same"],
  ["read-only", "#apps-refresh", "#app-detail-title", "same"],
  ["removed-row", `${row} .app-action button`, open, "removed"],
  ["removed-detail", "#app-detail-body button", "#app-detail-title", "removed"],
  ["empty-detail", "#app-detail-body button", "#app-detail-title", "empty"],
  ["moved", "#app-detail-body button", "#app-detail-title", "moved"],
];

async function checkFocus(page, selector) {
  const actual = await page.evaluate(selector => {
    const el = document.querySelector(selector);
    if (!el || el !== document.activeElement) return "not focused";
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height || box.top < 0 || box.bottom > innerHeight) return "outside view";
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return el.contains(hit) ? "visible" : "covered";
  }, selector);
  assert.equal(actual, "visible", selector);
}

export function appsFocusCases(appState, openApps) {
  return cases.flatMap(([name, button, pending, result]) => ["Enter", "Space"].map(key => ({
    name: `apps-focus-${name}-${key.toLowerCase()}`,
    feedbackTarget: { selector: button, op: "agent-apps" },
    state: { installed: true, connected: true, signedIn: true, platform: "linux",
      appManagement: name === "read-only" ? "no-user-services" : "service",
      agentApps: [appState("claude", "signed-in"), appState("codex", "auth-unknown")] },
    act: async page => {
      await openApps(page);
      if (pending === "#app-detail-title") await page.click(open);
    },
    expect: async page => {
      const trigger = page.locator(button);
      assert.equal(await trigger.innerText(), "Check again");
      await trigger.focus();
      const start = await page.evaluate(pending => {
        const state = window.__renderState, pressed = document.activeElement;
        state.holdNextApps = true;
        document.addEventListener("focusin", event => {
          state.beforeDisable = event.target.matches(pending) && pressed.isConnected && !pressed.disabled && !pressed.closest("[hidden]");
        }, { once: true });
        return { reads: state.appsRequests.length, ops: state.daemonOps.length };
      }, pending);
      await page.keyboard.press(key);
      await page.waitForFunction(() => window.__finishApps && document.querySelector("#app-list").getAttribute("aria-busy") === "true");
      assert.equal(await page.evaluate(() => window.__renderState.beforeDisable), true, "focus moves before disabling or replacing the button");
      await checkFocus(page, pending);
      if (result === "moved") await page.locator("#view-running").focus();
      await page.evaluate(result => {
        const state = window.__renderState;
        if (result === "empty") state.agentApps = [];
        if (result === "removed" || result === "moved") state.agentApps = state.agentApps.filter(app => app.name !== "codex");
        window.__finishApps();
      }, result);
      await page.waitForFunction(() => document.querySelector("#app-list").getAttribute("aria-busy") === "false");
      await checkFocus(page, result === "same" ? pending : result === "moved" ? "#view-running" : "#apps-title");
      if (result === "removed" || result === "empty") {
        await page.keyboard.press("Tab");
        await checkFocus(page, "#apps-refresh");
      }
      const sent = await page.evaluate(start => ({ reads: window.__renderState.appsRequests.slice(start.reads),
        changes: window.__renderState.daemonOps.slice(start.ops).filter(op => ["agent-app-install", "agent-app-sign-in", "setup", "install", "restart", "space-intent"].includes(op)) }), start);
      assert.deepEqual(sent, { reads: [true], changes: [] });
    },
  })));
}
