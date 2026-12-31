import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { scenes } from "./scenes.mjs";

const baseline = process.env.BASELINE_ACTION_FOCUS === "1";
const working = scenes.find(scene => scene.name === "apps").native;
const offered = scenes.find(scene => scene.name === "update-offered").native;
const { browser, address, close } = await openRenderer();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const count = page => page.evaluate(() => window.__asked.length);
const sent = (page, since, names) => page.evaluate(({ since, names }) => window.__asked.slice(since)
  .map(({ command, op }) => command ?? op).filter(name => names.includes(name)), { since, names });

async function changed(page, row, before, after, transition, request) {
  const previous = row.getByRole("button", { name: before, exact: true });
  await previous.focus();
  await transition();
  const replacement = row.getByRole("button", { name: after, exact: true });
  await replacement.waitFor();
  const since = await count(page);
  const requests = () => sent(page, since, ["agent-app-install", "agent-app-sign-in", "agent-app-setup", "manager-start", "repair-plan", "app_update_download", "app_update_apply"]);
  await page.keyboard.press("Enter");
  if (baseline) {
    await page.waitForFunction(({ since, request }) => window.__asked.slice(since).some(item => (item.command ?? item.op) === request), { since, request });
    assert.deepEqual(await requests(), [request]);
    console.log(`baseline ${before} → ${after}: Enter sent ${request}`);
    return;
  }
  assert.ok(await row.evaluate(el => el.querySelector('div[tabindex="-1"]') === document.activeElement), "focus went to the row title");
  assert.deepEqual(await requests(), [], "Enter doesn't start the replacement action");
  await replacement.click();
  await page.waitForFunction(({ since, request }) => window.__asked.slice(since).some(item => (item.command ?? item.op) === request), { since, request });
  assert.deepEqual(await requests(), [request], "a deliberate new press still works");
  console.log(`ok ${before} → ${after}: focus moved and the new action still works`);
}

async function scene(native, run) {
  const { page, context } = await openScene(browser, address, { native: structuredClone(native) });
  try { await run(page); } finally { await context.close(); }
}

try {
  const claude = working.apps[0];
  const unknown = { ...claude, state: "auth-unknown" };
  for (const [next, label, request] of [
    [{ ...claude, state: "missing" }, "Install: Claude Code", "agent-app-install"],
    [{ ...claude, state: "signed-out" }, "Sign in: Claude Code", "agent-app-sign-in"],
    [{ ...claude, chats: { title: "Chats", setup: true, rows: [{ action: "connector", state: "off", label: "Chats", text: "Not set up" }] } }, "Set up chats: Claude Code", "agent-app-setup"],
  ]) await scene({ ...working, apps: [unknown], hold: [request] }, async page => {
    await page.getByRole("button", { name: /^Agent apps/ }).click();
    const row = page.locator("#app-claude");
    await changed(page, row, "Check again: Claude Code", label, () => page.evaluate(app => {
      window.__scene.apps = [app];
      window.dispatchEvent(new Event("focus"));
    }, next), request);
  });

  const host = { ...working.status.managers[0], connectors: undefined };
  await scene({ ...working, status: { ...working.status, managers: [host] }, hold: ["manager-start"] }, async page => {
    const row = page.locator('[data-row="Acme Research"]');
    await changed(page, row, "Check again: Acme Research", "Try again: Acme Research", () => page.evaluate(manager => {
      window.__status({ managers: [{ ...manager, state: "stopped", hostingIntent: true }] });
    }, host), "manager-start");
  });

  await scene({ ...working, status: { ...working.status, managers: [{ space: host.space, state: "refused", hostingIntent: true, startupFailure: "manager-cleanup-repair-required" }] }, hold: ["repair-plan"] }, async page => {
    const row = page.locator('[data-row="Acme Research"]');
    await changed(page, row, "Remove old registration: Acme Research", "Finish turning it off: Acme Research", () => page.evaluate(space => {
      const account = JSON.parse(JSON.stringify(window.__scene.status.account), (_, value) => value?.space === space ? { ...value, desired: false, removal: { state: "failed" } } : value);
      window.__status({ account, managers: [] });
    }, host.space), "repair-plan");
  });

  // Both of its actions are called "Try again", so the other row says when the download is there.
  const receipt = { taken: "startup", attempt: "1", result: { schema: 1, from: "0.229.0", target: "0.230.0", phase: "failed", reopen: true, reason: "Permission denied" } };
  await scene({ ...offered, receipt, hold: ["app_update_apply"] }, async page => {
    await changed(page, page.locator('[data-row="The last update"]'), "Try again", "Try again", async () => {
      await page.evaluate(() => window.__tell("desktop-update", { ...window.__scene.update, phase: "ready" }));
      await button(page, "Restart to update").waitFor();
    }, "app_update_apply");
  });

  for (const view of ["Home", "Settings"]) await scene({ ...offered, hold: ["app_update_apply"] }, async page => {
    if (view === "Settings") await page.getByRole("button", { name: /^Settings/ }).click();
    const row = page.locator(`[data-row="${view === "Home" ? "The update" : "Updates"}"]`);
    await changed(page, row, "Download update", "Restart to update", () => page.evaluate(() => {
      window.__tell("desktop-update", { ...window.__scene.update, phase: "ready" });
    }), "app_update_apply");
  });

  await scene({ ...working, status: { ...working.status, managers: [{ ...host, state: "restarting", nextTryAt: new Date(Date.now() + 60_000).toISOString() }] }, hold: ["manager-start"] }, async page => {
    await button(page, "Try now: Acme Research").focus();
    await page.evaluate(manager => window.__status({ managers: [{ ...manager, state: "stopped", hostingIntent: true }] }), host);
    const next = button(page, "Try again: Acme Research");
    await next.waitFor();
    assert.ok(await next.evaluate(el => el === document.activeElement), "words changed but the start action kept focus");
    const since = await count(page);
    await page.keyboard.press("Enter");
    await page.waitForFunction(at => window.__asked.slice(at).some(item => item.op === "manager-start"), since);
    assert.deepEqual(await sent(page, since, ["manager-start"]), ["manager-start"]);
    console.log("control Try now → Try again: focus stayed and Enter sent manager-start");
  });

  if (!baseline) await scene({ ...working, apps: [unknown] }, async page => {
    await page.getByRole("button", { name: /^Agent apps/ }).click();
    await button(page, "Check again: Claude Code").focus();
    await page.evaluate(() => {
      window.__scene.apps = [];
      window.dispatchEvent(new Event("focus"));
    });
    await page.locator("#app-claude").waitFor({ state: "detached" });
    assert.ok(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Agent apps"), "focus moved to the named group when its row disappeared");
    console.log("ok removing a focused row moves focus to the group");
  });

  // The page is opened with the question already in its row, so the row, its group and the focus appear together.
  if (!baseline) await scene(scenes.find(scene => scene.name === "apps-windows-setting-asks").native, async page => {
    const open = name => page.getByRole("button", { name }).first().click();
    await open(/^Agent apps/);
    await button(page, "Set up chats: Codex").click();
    const question = page.locator('#app-codex [role="group"]');
    await question.waitFor();
    await open(/^Settings/);
    await question.waitFor({ state: "detached" });
    await open(/^Agent apps/);
    await question.waitFor();
    assert.ok(await question.evaluate(el => el === document.activeElement), "the question has the focus when its page opens");
    await page.evaluate(() => {
      window.__scene.apps = window.__scene.apps.filter(app => app.name !== "codex");
      window.dispatchEvent(new Event("focus"));
    });
    await page.locator("#app-codex").waitFor({ state: "detached" });
    assert.ok(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Agent apps"), "focus moved to the group when the row went that had the focus from the start");
    console.log("ok a row that appeared with the focus passes it on to its group");
  });

  const lab = { ...working.status.managers[0], space: "lab", instanceId: "host-lab", hostingIntent: true };
  if (!baseline) for (const pressed of [false, true]) await scene({ ...working, status: { ...working.status, managers: [...working.status.managers, lab] } }, async page => {
    const row = name => page.locator(`#spaces [data-row="${name}"]`);
    await row("lab").getByRole("switch").focus();
    if (pressed) await row("Acme Research").click({ position: { x: 4, y: 4 } });
    await page.evaluate(managers => window.__status({ managers }), working.status.managers);
    await row("lab").waitFor({ state: "detached" });
    const taken = await page.evaluate(() => document.activeElement === document.querySelector("#spaces h2"));
    assert.equal(taken, !pressed, pressed ? "a press on another row had ended the focus on this one" : "the group takes the focus of the row that went");
    console.log(pressed ? "ok a row that lost the focus to a press takes none along" : "control the group's heading takes the focus of the row that went");
  });

  const holder = page => page.evaluate(() => {
    const at = document.activeElement;
    return at === document.body ? "nothing" : at.matches("h1") ? "the page's title" : at.matches("h2") ? at.textContent : at.getAttribute("aria-label") ?? `the title of ${at.closest("[data-row]")?.dataset.row}`;
  });
  const enter = page => page.keyboard.press("Enter");
  // What had the focus goes together with what stood around it: the control, the part of the page that goes, and what has the focus then.
  const gone = [
    ["Not now on the only update", offered, page => button(page, "Not now"), enter, '[aria-label="Updates"]', "Spaces"],
    ["the button at the top of Home", { ...scenes.find(scene => scene.name === "service-stopped").native, hold: ["start"] }, page => page.locator("#recover"), enter, "#recover", "the page's title"],
    ["Check again on Agent apps", working, async page => {
      await page.getByRole("button", { name: /^Agent apps/ }).click();
      await page.evaluate(() => window.__hold("agent-apps"));
      return page.locator("#check-apps");
    }, enter, "#check-apps", "the page's title"],
    ["the last agent of the computer", working, page => button(page, "Stop reviewer"), page => page.evaluate(() => window.__status({ agents: [{ space: "acme", state: "read", agents: [] }] })), "#agents", "Spaces"],
  ];
  // A press on an empty place in the row ends the focus there. The row changes afterwards, and doesn't take the focus back.
  const beside = [[false, "Use lab on this computer"], [true, "nothing"]];
  const wrong = [];
  const holds = async (what, page, expected) => {
    const now = await holder(page);
    console.log(`${now === expected ? "ok " : "BAD"} ${what}: ${now} has the focus${now === expected ? "" : `, not ${expected}`}`);
    if (now !== expected) wrong.push(what);
  };
  if (!baseline) {
    for (const [what, native, find, go, part, expected] of gone) await scene(native, async page => {
      const control = await find(page);
      await control.focus();
      await go(page);
      await page.locator(part).waitFor({ state: "detached" });
      await holds(what, page, expected);
    });
    for (const [pressed, expected] of beside) await scene({ ...working, status: { ...working.status, managers: [...working.status.managers, lab] } }, async page => {
      const row = page.locator('#spaces [data-row="lab"]');
      await row.getByRole("switch").focus();
      if (pressed) await row.click({ position: { x: 4, y: 4 } });
      const before = await row.innerText();
      await page.evaluate(managers => window.__status({ managers }), [...working.status.managers, { ...lab, state: "restarting" }]);
      await page.waitForFunction(before => document.querySelector('#spaces [data-row="lab"]').innerText !== before, before);
      await holds(pressed ? "a press on an empty place in the row" : "control: no press", page, expected);
    });
    assert.deepEqual(wrong, [], "what has the focus");
    console.log(`${gone.length + beside.length} cells about a focus that was left`);
  }
} finally { await close(); }
