import assert from 'node:assert/strict';
import { closeStatusWatch, scenarios, showDesktop } from './fixtures.mjs';

export function regressionCases() {
  const heldAdd = scenarios.find(item => item.name === 'add-space-held-status');
  assert.ok(heldAdd);
  const cases = [
    ...['intent', 'refresh'].map(held => ({ name: `row-add-held-${held}`, state: {
      installed: true, signedIn: true, holdRestore: true, delayRestoreStatus: true,
      account: { mode: 'account', hostSupport: 'supported', spaces: [{ space: 'acme-team', desired: true, observed: 'removed on this computer' }] },
    }, act: async page => {
      await page.waitForFunction(() => document.documentElement.dataset.watchMode === 'push');
      await page.click('#other-spaces summary');
      await page.getByRole('button', { name: 'Add Acme team', exact: true }).click();
      await page.waitForFunction(() => typeof window.__releaseRestore === 'function');
      if (held === 'refresh') {
        await page.evaluate(() => { window.__renderState.holdSelectionStatus = true; window.__releaseRestore(); });
        await page.waitForFunction(() => typeof window.__releaseSelectionStatus === 'function');
      }
    }, expect: async page => {
      assert.equal(await page.locator('#view-settings').isDisabled(), false);
      assert.equal(await page.getByRole('status').filter({ hasText: 'Adding Acme team…' }).isVisible(), true);
      assert.equal(await page.getByTestId('other-space-row').getAttribute('aria-busy'), 'true');
      assert.equal(await page.locator('#connection-status').isEnabled(), true);
      await page.click('#view-settings');
      assert.equal(await page.locator('#settings-panel').isVisible(), true);
      await page.click('#view-connection');
      const review = page.getByTestId('review-space-row');
      await review.waitFor({ timeout: 20000 });
      assert.match(await review.innerText(), /couldn’t confirm whether this space was added/);
      assert.deepEqual(await review.locator('button').allTextContents(), ['Check again']);
      assert.equal(await review.locator('button').isEnabled(), true);
      const effects = await page.evaluate(() => ({
        requests: window.__renderState.accountRequests,
        writes: window.__renderState.daemonOps.filter(op => ['space-intent', 'setup', 'service-disconnect'].includes(op)),
      }));
      assert.deepEqual(effects, { requests: [{ op: 'space-intent', space: 'acme-team', enabled: true }], writes: ['space-intent'] });
    } })),
    ...['content', 'empty', 'error'].map(mode => ({ name: `service-log-${mode}`, state: { installed: true, signedIn: true, connected: true, logText: mode === 'content' ? 'daemon startup refused: local test reason\n' : '', logTruncated: mode === 'content', logError: mode === 'error' }, act: async page => {
      await page.click('#view-settings'); await page.click('#service-log-toggle');
    }, expect: async page => {
      const status = page.locator('#service-log-status');
      const output = page.locator('#service-log-text');
      assert.equal(await status.isVisible(), true);
      assert.equal(await page.evaluate(() => window.__renderState.logReads), 1);
      assert.match(await status.innerText(), mode === 'content' ? /Older lines were omitted/ : mode === 'empty' ? /No background service log/ : /could not be read/);
      assert.equal((await output.textContent()).trim(), mode === 'content' ? 'daemon startup refused: local test reason' : '');
      await page.evaluate(() => { Object.assign(window.__renderState, { logError: false, logTruncated: false, logText: 'new test output' }); });
      await page.click('#refresh-log');
      await output.filter({ hasText: 'new test output' }).waitFor();
      assert.equal(await page.evaluate(() => window.__renderState.logReads), 2);
      assert.equal((await output.innerText()).trim(), 'new test output');
      assert.equal(await status.innerText(), 'Recent background service output.');
    } })),
    { name: 'unknown-refusal-after-ready', state: { installed: true, signedIn: true, connected: true, keepLongTimers: true }, act: async page => {
      await page.locator('#connected-panel:visible').waitFor();
      await page.click('#view-settings'); await page.click('#view-connection');
      await closeStatusWatch(page);
      const start = await page.evaluate(() => {
        const state = window.__renderState;
        state.offline = true; state.offlineCode = 'NEW_SERVICE_REFUSAL';
        return state.daemonOps.length;
      });
      await showDesktop(page);
      await page.locator('#recovery-panel:visible').waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(start => window.__renderState.daemonOps.slice(start).filter(op => op === 'status').length, start), 1);
    }, expect: async page => {
      assert.equal(await page.locator('#details').isVisible(), true, 'refusal must retain visible Details after Ready');
      assert.match(await page.locator('#refusal-detail').textContent(), /NEW_SERVICE_REFUSAL\nThe background service did not answer/);
      await page.click('#connection-status');
      assert.equal(await page.locator('#details').evaluate(el => el.open), true);
    } },
    { name: 'connected-picker-status-race', state: heldAdd.state, act: async page => {
      await heldAdd.act(page);
      assert.equal(await page.locator('#connect').isEnabled(), true, 'a new space is selectable during the held poll');
      assert.equal(await page.locator('#space option[value="acme-team"]').isDisabled(), true);
      await page.evaluate(() => {
        const select = document.querySelector('#space'); select.value = 'acme-team'; select.dispatchEvent(new Event('change'));
      });
    }, expect: async page => {
      assert.equal(await page.locator('#connect').isDisabled(), true, 'a connected space is not an Add target');
      await page.evaluate(() => { window.__renderState.holdSelectionStatus = false; window.__releaseSelectionStatus(); });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.equal(await page.locator('#space').inputValue(), '');
      assert.equal(await page.locator('#connect').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ['setup', 'space-intent'].includes(op))), []);
    } },
    // First setup checks a changed selection. The Add picker intentionally uses the catalog without a second read.
    { name: 'selection-superseded-by-poll', state: { installed: true, signedIn: true, multiple: true, keepLongTimers: true }, act: async page => {
      await page.locator('#space:enabled').waitFor();
      await closeStatusWatch(page);
      await page.evaluate(() => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__heldStatus = [];
        window.__TAURI_INTERNALS__.invoke = (command, args) => command === 'daemon_request' && args.request.op === 'status' ? new Promise(resolve => { window.__heldStatus.push(() => resolve(invoke(command, args))); }) : invoke(command, args);
      });
      await page.selectOption('#space', 'research');
      await page.waitForFunction(() => window.__heldStatus.length === 1, null, { timeout: 5000 });
      assert.equal(await page.locator('#connect').innerText(), 'Checking Research…');
      await showDesktop(page);
      await page.waitForFunction(() => window.__heldStatus.length === 2, null, { timeout: 5000 });
      await page.evaluate(() => window.__heldStatus[0]());
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.equal(await page.locator('#connect').isDisabled(), true, 'the stale reply cannot unlock Connect');
      await page.evaluate(() => window.__heldStatus[1]());
      await page.locator('#connect:enabled').waitFor({ timeout: 5000 });
    }, expect: async page => {
      assert.equal(await page.locator('#space').inputValue(), 'research');
      assert.equal(await page.locator('#connect').innerText(), 'Connect this computer');
      assert.equal(await page.evaluate(() => window.__heldStatus.length), 2);
      assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ['setup', 'space-intent'].includes(op))), []);
    } },
    { name: 'account-manager-reason', state: { installed: true, signedIn: true, account: { mode: 'account', hostSupport: 'supported', spaces: [{ space: 'acme-team', desired: true, observed: 'not-requested', lastRefusal: 'Manager is not answering' }] }, managers: [{ space: 'acme-team', state: 'refused', restarts: 0, reason: 'local test Manager reason', next: 'run `cotal daemon status --space acme-team`' }] }, expect: async page => {
      const row = page.getByTestId('connected-space-row');
      assert.match(await row.locator('.space-state').innerText(), /^Starting this space\./);
      assert.doesNotMatch(await row.innerText(), /local test Manager reason|cotal daemon status/);
      // A plain connection reason is visible. A raw Manager startup diagnostic is not.
      await page.evaluate(() => {
        const state = window.__renderState;
        state.account.spaces[0] = { space: 'acme-team', desired: true, observed: 'unreachable' };
        state.managers[0].connection = { state: 'unreachable', reason: 'The test network is unavailable.' };
        window.__pushStatus();
      });
      await row.filter({ hasText: 'The test network is unavailable.' }).waitFor({ timeout: 5000 });
      assert.doesNotMatch(await row.innerText(), /local test Manager reason|cotal daemon status/);
    } },
    { name: 'account-manager-access-unconfirmed', state: { installed: true, signedIn: true, account: { mode: 'account', hostSupport: 'supported', spaces: [{ space: 'acme-team', desired: true, observed: 'starting', lastRefusal: 'space-access-unconfirmed' }] }, managers: [{ space: 'acme-team', state: 'starting', restarts: 0, accessObservation: 'space-access-unconfirmed', observedAt: '2020-01-01T00:00:00Z' }] }, expect: async page => {
      const row = page.getByTestId('connected-space-row');
      assert.equal(await row.locator('.space-state').innerText(), "Cotal couldn't confirm this computer's access to this space. Your agents there keep running. Cotal keeps trying.");
      assert.equal(await page.locator('#sidebar-status-word').innerText(), 'Reconnecting');
      assert.equal(await row.getByRole('button', { name: /Sign in|Repair/ }).count(), 0);
      await page.evaluate(() => {
        window.__renderState.account.spaces[0].lastRefusal = 'Manager is not answering';
        delete window.__renderState.managers[0].accessObservation;
        delete window.__renderState.managers[0].observedAt;
        window.__pushStatus();
      });
      await row.getByText('Starting this space. Cotal keeps trying by itself.', { exact: true }).waitFor();
    } },
    { name: 'all-spaces-connected', state: { installed: true, signedIn: true, connected: true }, act: page => page.click('#another-space'), expect: async page => {
      assert.equal(await page.locator('#no-other-spaces').textContent(), 'No spaces are available to add.');
      assert.equal(await page.locator('#connect').isDisabled(), true);
    } },
    { name: 'connected-picker-choice', state: { installed: true, signedIn: true, connected: true, multiple: true }, act: async page => { await page.click('#another-space'); }, expect: async page => {
      assert.equal(await page.locator('#space option[value="acme-team"]').evaluate(el => el.disabled), true, 'native picker must disable connected spaces instead of relying on hidden');
    } },
  ];
  assert.equal(cases.length, 12);
  return cases;
}
