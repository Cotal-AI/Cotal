import assert from "node:assert/strict";

const catalog = "https://cloud.cotal.ai/api/auth";
const matched = kind => !["none", "out", "u", "v"].includes(kind);
const row = space => ({ space, desired: true, observed: "connected" });
function account(kind, tag) {
  if (kind === "none") return null;
  if (kind === "out") return { mode: "signed-out", hostSupport: "unknown", spaces: [] };
  const common = { mode: "account", hostSupport: "supported" };
  const first = { ...common, idpUrl: "https://first.invalid/api/auth", sub: kind === "decoy" ? "first-b" : "first-a", label: "First", spaces: [row(`probe-first-${tag}`)] };
  const second = { ...common, idpUrl: matched(kind) ? catalog : "https://second.invalid/api/auth", sub: ["b", "v"].includes(kind) ? "second-b" : "second-a",
    label: kind === "label" ? "Changed" : "Second", spaces: [row("acme-team"), row(`probe-second-${tag}`)] };
  return { ...first, accounts: [first, second] };
}

const probe = '#connected-spaces [data-testid="connected-space-row"]';
async function push(page, kind, tag) {
  const expected = account(kind, tag);
  const delivered = await page.evaluate(({ expected, tag }) => {
    const state = window.__renderState;
    state.account = expected;
    state.agents[0].agents[0].model = tag;
    window.__pushStatus();
    return window.__deliveredAccount;
  }, { expected, tag });
  assert.deepEqual(delivered, expected, `actual status frame: ${kind}`);
  await page.locator("#agent-list .agent-meta").filter({ hasText: `· ${tag}` }).waitFor();
  if (matched(kind)) await page.locator(`${probe}[data-space="probe-second-${tag}"]`).waitFor({ state: "attached", timeout: 5000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const fresh = await page.locator(`${probe}[data-space$="-${tag}"]`).evaluateAll(rows => rows.map(el => el.dataset.space));
  assert.deepEqual(fresh, matched(kind) ? [`probe-second-${tag}`] : [], `fresh selected rows: ${kind}`);
}

const control = '#agent-list button[data-op="agent-terminal"]';
async function checkFeedback(page, phase, held, reply, retired) {
  const message = page.locator("#running-message");
  assert.ok(await page.locator("#running-panel").isVisible(), phase);
  assert.equal(await page.locator("#running-panel [data-action-progress]:visible").count(), Number(held && !retired), phase);
  assert.equal(await page.locator(control).isDisabled(), held, `${phase}: command reservation`);
  if (held || retired) assert.equal(await message.textContent(), "", phase);
  else assert.match(await message.innerText(), reply === "success" ? /Terminal opened for writer\./ : /The selected local agent is no longer running\./, phase);
}

const transitions = [
  ["subject", "a", "b", true], ["return", "a", "a", true], ["tabs", "a", "a", false],
  ["label", "a", "label", false], ["decoy", "a", "decoy", false], ["unresolved", "u", "v", true],
  ["legacy", "none", "none", false], ["lost", "a", "u", true],
  ["legacy-to-unresolved", "none", "u", true], ["unresolved-to-legacy", "u", "none", true],
];

export function runningAccountCases(state, prepare) {
  const cases = [];
  for (const [change, from, to, retired] of transitions) for (const held of [false, true]) for (const reply of ["success", "refusal"]) {
    const name = `running-account-${change}-${held ? "held" : "settled"}-${reply}`;
    cases.push({ name, state: { ...state, observeRunningFrame: true, signedInProviders: [catalog] }, act: prepare,
      expect: async page => {
        await push(page, from, "initial");
        const button = page.locator(control);
        await button.click();
        await page.waitForFunction(() => window.__agentRequests.length === 1);
        const release = async () => {
          await page.evaluate(success => window.__releaseAgent(success), reply === "success");
          await page.locator(`${control}:enabled`).waitFor({ timeout: 5000 });
        };
        if (!held) await release();
        await checkFeedback(page, `${name}: before`, held, reply, false);
        if (change === "return") {
          await push(page, "out", "signedout");
          await checkFeedback(page, `${name}: signed out`, held, reply, true);
        }
        if (change === "tabs") {
          await page.click("#view-settings");
          await page.click("#view-running");
        }
        await push(page, to, "changed");
        await checkFeedback(page, `${name}: changed`, held, reply, retired);
        if (held) {
          await button.evaluate(node => node.click());
          await release();
          await checkFeedback(page, `${name}: late reply`, false, reply, retired);
        }
        if (!matched(from) || !matched(to)) await push(page, "a", "witness");
        assert.deepEqual(await page.evaluate(() => window.__agentRequests), [{ op: "agent-terminal", space: "acme-team", lifecycleUid: "lc-writer" }]);
      } });
  }
  assert.equal(cases.length, 40);
  return cases;
}
