import assert from "node:assert/strict";

const idp = "https://cloud.cotal.ai/api/auth";
const intent = { op: "space-intent", space: "research", enabled: true };
const state = () => ({
  installed: true, signedIn: true, connected: true, holdRestore: true,
  account: { mode: "account", idpUrl: idp, sub: "member-one", machineId: "11111111-1111-4111-8111-111111111111", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "connected" },
    { space: "research", desired: true, observed: "removed on this computer" },
  ] },
  managers: [{ space: "acme-team", instanceId: "working", state: "answering", connectors: [{ agent: "codex", state: "available" }] }],
  catalogSpaces: [
    { space: "acme-team", label: "Acme team", mode: "user", idp, catalogId: "sp_acme" },
    { space: "research", label: "Research", mode: "user", idp, catalogId: "sp_research", kind: "personal" },
  ],
});
async function effects(page, expected = []) {
  const observed = await page.evaluate(() => ({
    ops: window.__renderState.daemonOps.filter(op => ["space-intent", "setup", "service-disconnect", "manager-start", "repair-apply"].includes(op)),
    requests: window.__renderState.accountRequests,
  }));
  assert.deepEqual(observed, { ops: expected.map(item => item.op), requests: expected });
}
async function open(page) {
  await page.waitForFunction(() => window.__pushStatus && document.documentElement.dataset.watchMode === "push");
  const select = page.locator("#space");
  assert.notEqual(await select.inputValue(), "research", "a removed personal space is never the default");
  await page.click("#another-space");
  await page.locator("#space:enabled").waitFor();
  assert.equal(await select.inputValue(), "");
  assert.equal(await select.evaluate(el => document.activeElement === el), true);
  assert.equal(await select.locator('[value="acme-team"]').isDisabled(), true);
  assert.equal(await select.locator('[value="research"]').isEnabled(), true);
  await select.selectOption("research");
  assert.match(await page.locator("#selected-space").innerText(), /People authorized in Research/);
  assert.equal(await page.locator("#connect").innerText(), "Add to Research");
  assert.equal(await page.locator("#connect").isEnabled(), true);
  await effects(page);
}

const review = '#review-spaces [data-space="research"]';
async function unconfirmed(page) {
  const row = page.locator(review);
  await row.waitFor({ timeout: 20_000 });
  assert.equal(await row.locator('.space-state').innerText(), 'Cotal couldn’t confirm whether this space was added to this computer.');
  assert.deepEqual(await row.locator('button').allTextContents(), ['Check again']);
  assert.equal(await page.locator('#other-spaces-list [data-space="research"]').count(), 0);
  assert.equal(await page.locator('#recovery-panel').isVisible(), false);
  await effects(page, [intent]);
}
async function checkOnly(page) {
  await unconfirmed(page);
  const start = await page.evaluate(() => window.__renderState.daemonOps.length);
  await page.locator(`${review} button`).click();
  await page.locator(`${review} button:enabled`).waitFor();
  assert.deepEqual(await page.evaluate(start => window.__renderState.daemonOps.slice(start), start), ['status']);
  await unconfirmed(page);
  await page.click('#another-space');
  await page.locator('#space:enabled').waitFor();
  assert.equal(await page.locator('#space option[value="research"]').isDisabled(), true);
  assert.equal(await page.locator('#connect').isDisabled(), true);
  await page.click('#change-space');
  await effects(page, [intent]);
}
async function beginRestore(page, source) {
  await page.waitForFunction(() => window.__pushStatus && document.documentElement.dataset.watchMode === 'push');
  if (source === 'row') {
    await page.click('#other-spaces summary');
    await page.getByRole('button', { name: 'Add Research', exact: true }).click();
  } else {
    await open(page);
    await page.click('#connect');
  }
  await page.waitForFunction(() => typeof window.__releaseRestore === 'function');
  await effects(page, [intent]);
}

export const restoreCases = [
  ...['row', 'picker'].flatMap(source => ['refused', 'stale', 'absent', 'timeout'].map(outcome => ({
    name: `restore-${source}-${outcome}`,
    state: { ...state(), refuseRestore: outcome === 'refused' ? 'MANAGER_UNAVAILABLE' : undefined, delayRestoreStatus: true },
    expect: async page => {
      await beginRestore(page, source);
      if (outcome === 'stale') await page.evaluate(() => window.__pushStatus());
      if (outcome !== 'timeout') await page.evaluate(() => window.__releaseRestore());
      await checkOnly(page);
      if (outcome === 'refused') return;
      if (outcome === 'timeout') {
        await page.evaluate(() => window.__releaseRestore());
        await page.waitForFunction(() => !!window.__applyRestore);
        await unconfirmed(page);
      }
      await page.evaluate(() => window.__applyRestore());
      await page.locator('#connected-spaces [data-space="research"]').waitFor();
      assert.equal(await page.locator(review).count(), 0);
      await effects(page, [intent]);
    },
  }))),
  { name: 'restore-check-refused', state: { ...state(), refuseRestore: 'RETRY' },
    feedbackTarget: { selector: `${review} button`, op: 'status' }, prepare: async page => {
    await beginRestore(page, 'row');
    await page.evaluate(() => window.__releaseRestore());
    await unconfirmed(page);
  }, expect: async page => {
    const start = await page.evaluate(() => {
      window.__renderState.statusRefusal = { code: 'MANAGER_UNAVAILABLE', message: 'Status unavailable.' };
      return window.__renderState.daemonOps.length;
    });
    await page.locator(`${review} button`).click();
    await page.locator('#details[open]').waitFor();
    assert.deepEqual(await page.evaluate(start => window.__renderState.daemonOps.slice(start), start), ['status']);
    await unconfirmed(page);
    await page.evaluate(() => { delete window.__renderState.statusRefusal; });
    await checkOnly(page);
  } },
  ...['sub', 'machineId', 'catalog', 'missing-row', 'not-ready'].map(change => ({
    name: `restore-pending-${change}`, state: { ...state(), refuseRestore: 'RETRY' },
    expect: async page => {
      await beginRestore(page, 'picker');
      await page.evaluate(() => window.__releaseRestore());
      await unconfirmed(page);
      if (change === 'catalog') {
        await page.evaluate(() => { window.__renderState.catalogSpaces[1].catalogId = 'sp_other'; });
        await page.click('#another-space');
        await page.locator('#space:enabled').waitFor();
        assert.equal(await page.locator(review).count(), 0);
        await page.evaluate(() => { window.__renderState.catalogSpaces[1].catalogId = 'sp_research'; });
        await page.click('#sync');
        await page.locator('#space:enabled').waitFor();
        await page.click('#change-space');
      } else {
        await page.evaluate(change => {
          const s = window.__renderState;
          window.__beforeChange = structuredClone({ account: s.account, managers: s.managers });
          if (change === 'missing-row') s.account.spaces.pop();
          else {
            s.account.spaces[1].observed = 'connected';
            if (change !== 'not-ready') {
              s.account[change] = change === 'sub' ? 'member-two' : '22222222-2222-4222-8222-222222222222';
              s.managers.push({ ...s.managers[0], space: 'research' });
            }
          }
          window.__pushStatus();
        }, change);
        if (change === 'sub' || change === 'machineId') await page.locator('#connected-spaces [data-space="research"]').waitFor();
        else if (change === 'not-ready') {
          await unconfirmed(page);
          assert.equal(await page.locator('#another-space').isHidden(), true);
        } else await checkOnly(page);
        await page.evaluate(() => { Object.assign(window.__renderState, window.__beforeChange); window.__pushStatus(); });
      }
      await checkOnly(page);
    },
  })),
  { name: "picker-reopen-removed", state: state(), expect: async page => {
    await open(page);
    await page.reload();
    await page.waitForFunction(() => window.__renderState.paintReports === 1 && window.__pushStatus);
    assert.equal(await page.locator("#space-panel").isVisible(), false);
    assert.equal(await page.getByTestId("other-space-row").count(), 1);
    await open(page);
    await page.click("#change-space");
    await effects(page);
  } },
  { name: "picker-account-return-during-refresh", state: state(), expect: async page => {
    await open(page);
    await page.evaluate(() => { window.__renderState.holdCatalog = true; });
    await page.click("#sync");
    await page.waitForFunction(() => typeof window.__releaseCatalog === "function");
    for (const sub of ["member-two", "member-one"]) await page.evaluate(sub => {
      window.__renderState.account = { ...window.__renderState.account, sub };
      window.__pushStatus();
    }, sub);
    await page.evaluate(() => { window.__renderState.holdCatalog = false; window.__releaseCatalog(); });
    await page.locator("#space:enabled").waitFor();
    assert.match(await page.locator("#no-other-spaces").innerText(), /account changed/i);
    assert.equal(await page.locator('#space option[value="research"]').count(), 0);
    assert.equal(await page.locator("#connect").isDisabled(), true);
    await page.click("#sync");
    await page.locator("#space:enabled").waitFor();
    assert.equal(await page.locator('#space option[value="research"]').isEnabled(), true);
    assert.equal(await page.locator("#space").inputValue(), "");
    await effects(page);
  } },
  ...["pointer", "enter", "refused"].map(method => ({
    name: `picker-restore-${method}`, state: { ...state(), refuseRestore: method === "refused" ? "OPERATION_UNKNOWN" : undefined },
    prepare: open,
    feedbackTarget: { selector: '#connect', op: 'space-intent' },
    expect: async page => {
      const add = page.locator("#connect");
      await add.evaluate(button => button.click());
      await effects(page);
      if (method === "enter") await add.press("Enter"); else await add.click();
      await page.waitForFunction(() => typeof window.__releaseRestore === "function");
      assert.equal(await add.isDisabled(), true);
      assert.equal(await page.locator("#space").isDisabled(), true);
      assert.equal(await page.getByRole("status").filter({ hasText: "Adding Research…" }).isVisible(), true);
      await add.evaluate(button => button.click());
      await effects(page, [intent]);
      await page.evaluate(() => window.__releaseRestore());
      if (method === "refused") {
        await unconfirmed(page);
        assert.equal(await page.locator("#space-panel").isVisible(), false);
        assert.equal(await page.locator("#space").inputValue(), "");
        await checkOnly(page);
      } else {
        await page.locator('#connected-spaces [data-space="research"]').waitFor();
        assert.equal(await page.getByTestId("other-space-row").count(), 0);
        assert.equal(await page.locator("#space-panel").isVisible(), false);
        assert.equal(await page.locator("#another-space").evaluate(el => el === document.activeElement), true);
      }
      await effects(page, [intent]);
    },
  })),
  ...["account", "machine", "host", "cleanup", "pending", "failed", "local-error", "new", "active", "catalog", "provider", "cancel"].map(change => ({
    name: `picker-invalidate-${change}`, state: state(),
    expect: async page => {
      await open(page);
      if (change === "cancel") {
        await page.click("#change-space");
        assert.equal(await page.locator("#another-space").evaluate(el => document.activeElement === el), true);
        await page.click("#another-space");
      } else if (change === "catalog" || change === "provider") {
        await page.evaluate(change => {
          const item = window.__renderState.catalogSpaces[1];
          if (change === "catalog") item.catalogId = "sp_replacement"; else item.idp = "https://other.example/api/auth";
        }, change);
        await page.click("#sync");
      } else await page.evaluate(change => {
        const { account, managers } = window.__renderState;
        const row = account.spaces[1];
        if (change === "account") account.sub = "member-two";
        if (change === "machine") account.machineId = "22222222-2222-4222-8222-222222222222";
        if (change === "host") managers.push({ space: row.space, state: "answering" });
        if (change === "cleanup") managers.push({ space: row.space, state: "stopped", registrationCleanup: { state: "pending" } });
        if (change === "pending" || change === "failed") Object.assign(row, { desired: false, removal: { state: change === "pending" ? "running" : "failed" } });
        if (change === "local-error") row.machineService = "local-state-error";
        if (change === "new") account.spaces.pop();
        if (change === "active") row.observed = "connected";
        window.__pushStatus();
      }, change);
      await page.waitForFunction(() => !document.querySelector("#space").disabled && !document.querySelector("#space").value);
      assert.equal(await page.locator("#connect").isDisabled(), true);
      if (change === "account") assert.match(await page.locator("#no-other-spaces").innerText(), /account changed/i);
      if (!["new", "cancel", "catalog"].includes(change)) assert.equal(await page.locator('#space option[value="research"]:enabled').count(), 0);
      if (["host", "cleanup", "pending", "failed", "local-error"].includes(change)) {
        assert.equal(await page.getByTestId("review-space-row").count(), 1);
        assert.equal(await page.getByTestId("other-space-row").count(), 0);
        assert.doesNotMatch(await page.locator("#no-other-spaces").innerText(), /already connected/);
      }
      await page.locator("#connect").evaluate(button => button.click());
      await effects(page);
    },
  })),
];
