/** Presses the button on the drawn row of a change whose end nobody saw. The press only reads or asks, and the change is sent again only
 *  after a new yes, for what the new question says. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { scenes } from "./scenes.mjs";

const UNSEEN = { code: "OPERATION_UNKNOWN", message: "No answer." };
const scene = name => scenes.find(item => item.name === name);
const open = name => page => page.getByRole("button", { name }).first().click();
const settings = open(/^Settings/), apps = open(/^Agent apps/);
/** The requests that change nothing, as the app itself sorts them, and what the window asks the app for by itself at any time. */
const { reads: READS } = JSON.parse(readFileSync(new URL("../window-stops.json", import.meta.url), "utf8"));
const OWN = ["desktop_presence", "app_update_receipt", "app_update_service_record", "set_update_notice"];
const isRead = ({ command, ...body }) => command ? OWN.includes(command)
  : READS.some(form => form.op === body.op && Object.entries(body).every(([key, value]) => key in form && (typeof form[key] !== "boolean" || form[key] === value)));
const NEW = { holder: "https://newer.example/api/auth", candidate: "c".repeat(64) }, OLD = { holder: "https://old.example/api/auth", candidate: "b".repeat(64) };
const custody = custodyRecovery => ({ spaces: [{ space: "acme", desired: true, observed: "not-requested", custodyRecovery }] });
/** Runs in the page. */
const holds = candidate => { const { account } = window.__scene.status; window.__status({ account: { ...account, ...candidate } }); };
const runs = { asks: true, changed: page => page.evaluate(() => { const { service } = window.__scene.replies; service.agents.push("writer (Codex)"); service.lines.push({ id: "b", label: "writer (Codex)", kind: "agent" }); }), says: /writer/, reply: { state: "stopped" }, sends: body => body.confirm === true };
const writer = { id: "a2", name: "writer", application: "codex" };

/** `asks`: the button leads to a question again. `changed` is what differs by then, and `says` where the question shows it. `reply` is what
 *  the service answers once the change is done. `press` starts what has no question of its own. */
const CASES = {
  "Remove a space": { from: "removing-asks", op: "service-disconnect", asks: true, changed: page => page.evaluate(agent => window.__scene.replies["service-disconnect-review"].agents.push(agent), writer), says: /writer/, reply: { state: "disconnected" }, sends: body => JSON.stringify(body.reviewed).includes("a2") },
  "Move a space to this account": { from: "moving-asks", op: "space-recover", asks: true, changed: page => page.evaluate(holds, custody(NEW)), says: /to your account at Cotal Cloud\?.*newer\.example/, sends: body => body.holder === NEW.holder && body.candidate === NEW.candidate },
  "Repair, two changes": { from: "fix-several-asks", op: "repair-apply", asks: true, changed: page => page.evaluate(() => { const plan = window.__scene.replies["repair-plan"]; plan.digest = "2".repeat(64); plan.steps.reverse(); }), says: /This makes 2 changes/, reply: { steps: [], repaired: true, remaining: [] }, sends: body => JSON.stringify(body).includes("2".repeat(64)) },
  "Sign out": { from: "settings-sign-out-asks", op: "logout", asks: true, changed: page => page.evaluate(agent => window.__scene.replies["logout-review"].spaces[0].agents.push(agent), writer), says: /writer/, reply: { localLoginCleared: true }, sends: body => JSON.stringify(body.reviewed).includes("a2") },
  "Stop an agent": { from: "stopping-agent-asks", op: "agent-stop" },
  "Stop the background service": { from: "settings-stop-asks", op: "stop", ...runs },
  "Restart the background service": { from: "settings-stop-asks", op: "restart", act: async page => { await settings(page); await page.getByRole("button", { name: "Restart the background service" }).click(); } },
  "Remove the background service": { from: "settings-remove-asks", op: "remove-service" },
  "Install an agent app": { from: "app-install-failed", op: "agent-app-install", act: apps, press: open("Install: Claude Code") },
};

const { browser, address, close } = await openRenderer(), failed = [];
const question = page => page.locator('main [role="group"]').first();
const yes = page => question(page).getByRole("button").first(), cancel = page => question(page).getByRole("button", { name: "Cancel" });
const asked = (page, op) => page.evaluate(name => window.__asked.filter(body => body.op === name), op);

async function toFailedRow({ from, op, act, press }) {
  const { native, act: first, expect } = scene(from), copy = structuredClone(native);
  const opened = await openScene(browser, address, { native: { ...copy, refusals: { ...copy.refusals, [op]: UNSEEN } }, act: act ?? first, expect: act ? undefined : expect }), { page } = opened;
  if (!press) await question(page).waitFor();
  const before = (await asked(page, op)).length;
  await (press ? press(page) : yes(page).click());
  const button = page.locator("main div.bg-muted").getByRole("button", { name: /^(Check|Try) again/ });
  await button.waitFor();
  return { ...opened, before, button, label: await button.textContent() };
}
/** Everything the page asked for since then. */
const since = (page, from) => page.evaluate(at => window.__asked.slice(at), from);

try {
  for (const [name, item] of Object.entries(CASES)) try {
    const { op, asks, changed, says, reply, sends } = item, counts = [];
    const one = await toFailedRow(item), { page } = one;
    counts.push(`${one.before} before the yes`, `${(await asked(page, op)).length} after it`);
    assert.equal(one.before, 0, "sent before the yes"); assert.equal((await asked(page, op)).length, 1, "sent by the yes");
    const at = await page.evaluate(() => window.__asked.length);
    await one.button.click();
    if (asks) await question(page).waitFor(); else await page.waitForTimeout(600);
    const looked = await since(page, at), names = [...new Set(looked.map(body => body.op ?? body.command))];
    counts.push(`${(await asked(page, op)).length} after "${one.label}" (it asked for ${names.join(", ") || "nothing"}${asks ? ", and a question is open" : ""})`);
    assert.equal((await asked(page, op)).length, 1, "sent by the failed row's button");
    assert.deepEqual(looked.filter(body => !isRead(body)), [], "everything the button asks for changes nothing"); assert.ok(looked.some(body => body.op), "it reads");
    if (asks) {
      await cancel(page).click(); await page.waitForTimeout(400);
      counts.push(`${(await asked(page, op)).length} after Cancel`);
      assert.equal((await asked(page, op)).length, 1, "sent by Cancel"); assert.equal(await question(page).count(), 0, "questions left after Cancel");
    } else assert.equal(await question(page).count(), 0, "questions after the failed row's button");
    await one.context.close();
    if (asks) {
      const two = await toFailedRow(item);
      await changed(two.page); await two.button.click(); await question(two.page).waitFor();
      assert.match(await question(two.page).textContent(), says, "the new question says what changed");
      assert.equal((await asked(two.page, op)).length, 1, "sent before the new yes");
      await two.page.evaluate(([key, value]) => { delete window.__scene.refusals[key]; window.__scene.replies = { ...window.__scene.replies, [key]: value }; }, [op, reply ?? {}]);
      await yes(two.page).click(); await two.page.waitForTimeout(400);
      const sent = await asked(two.page, op);
      assert.equal(sent.length, 2, "sent after the new yes"); assert.ok(sends(sent[1]), `the second one carries what the new question said: ${JSON.stringify(sent[1])}`);
      assert.equal(await two.page.locator("main").getByRole("alert").count(), 0, "failures left once the service says that it is done");
      counts.push(`${sent.length} after a new yes to what had changed meanwhile, sent as ${JSON.stringify(sent[1])}`);
      await two.context.close();
    }
    console.log(`ok   ${name} (${op}): ${counts.join("; ")}`);
  } catch (error) { failed.push(name); console.log(`BAD  ${name}: ${error.message}`); }

  // Who holds the space changes while the first question is open: another holder, then only another candidate of the same one.
  for (const [what, now] of [["another holder", { ...OLD, holder: NEW.holder }], ["another candidate of the same holder", { ...OLD, candidate: NEW.candidate }]]) try {
    const { native, act, expect } = scene("moving-asks"), { page, context } = await openScene(browser, address, { native: structuredClone(native), act, expect });
    await page.evaluate(holds, custody(now)); await page.waitForTimeout(200);
    await yes(page).click(); await page.waitForTimeout(400);
    assert.equal((await asked(page, "space-recover")).length, 0);
    assert.match(await question(page).textContent(), /to your account at Cotal Cloud\?.*changed in the meantime/);
    await page.evaluate(() => { window.__scene.replies = { ...window.__scene.replies, "space-recover": {} }; });
    await yes(page).click(); await page.waitForTimeout(400);
    assert.deepEqual((await asked(page, "space-recover")).map(({ holder, candidate }) => ({ holder, candidate })), [now]);
    console.log(`ok   Move, with ${what} while the question is open: 0 after the first yes, which asks again; 1 after the second, for what is true by then`);
    await context.close();
  } catch (error) { failed.push(what); console.log(`BAD  ${what}: ${error.message}`); }
} finally { await close(); }
assert.deepEqual(failed, [], "these rows failed");
console.log(`${Object.keys(CASES).length + 2} of ${Object.keys(CASES).length + 2} passed`);
