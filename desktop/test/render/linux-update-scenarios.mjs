import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const resultWords = JSON.parse(
  readFileSync(new URL("../../src-tauri/installers/linux-update/test/result-cases.json", import.meta.url), "utf8"),
);
const sentence = key => {
  const value = resultWords.sentences[key];
  assert.equal(typeof value, "string", `result-cases.json holds sentences.${key}`);
  return value;
};
const failureSentence = key => {
  const value = resultWords.failureSentences[key];
  assert.equal(typeof value, "string", `result-cases.json holds failureSentences.${key}`);
  return value;
};

const unsupportedSentence = key => {
  const value = resultWords.unsupportedSentences[key];
  assert.equal(typeof value, "string", `result-cases.json holds unsupportedSentences.${key}`);
  return value;
};

const OFF_PRECLICK = "Updating now requires administrator approval. Automatic updates will stay off.";
const UNCONFIRMED_START = "Cotal couldn’t confirm whether the update started.";
const UNCONFIRMED_SWITCH = "Cotal couldn’t confirm whether automatic updates are on.";
const UNCONFIRMED_CHECK = "Cotal couldn’t check for updates.";

const linuxManaged = (extra = {}) => ({
  installed: true,
  signedIn: true,
  connected: true,
  platform: "linux",
  arch: "x64",
  linuxPackage: "deb",
  linuxPolicyResponse: true,
  linuxPolicy: "on",
  linuxSchedule: "scheduled",
  ...extra,
});

const openSettings = async page => {
  await page.click("#view-settings");
  await page.locator("#settings-panel:visible").waitFor();
};

const openHome = async page => {
  await page.click("#view-connection");
  await page.locator("#connection-view:visible").waitFor();
};

const counters = page => page.evaluate(() => ({
  applies: window.__renderState.appApplies ?? [],
  downloads: window.__renderState.appDownloads ?? 0,
  browserOpens: window.__renderState.browserOpens ?? 0,
  releaseChecks: window.__renderState.releaseChecks ?? 0,
  policyReads: window.__renderState.policyReads ?? 0,
  policyWrites: window.__renderState.policyWrites ?? 0,
  resolves: window.__renderState.appResolves ?? 0,
  manualChecks: (window.__renderState.appChecks ?? []).filter(check => check.manual).length,
}));

export const linuxUpdateScenarios = [
  // An earlier install whose result is unresolved pauses installs. In every setting, Settings says so and offers
  // the one way out: Install as administrator, which asks the system updater for the administrator install through its own
  // command, never through the Update button's apply.
  {
    name: "linux-unresolved-paused",
    state: linuxManaged({ appUpdate: { phase: "unconfirmed", unresolved: true, policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), resultWords.pausedSentences.on);
      const button = page.locator("#resolve-update");
      assert.equal(await button.isVisible(), true, "Install as administrator is offered");
      assert.equal(await button.textContent(), "Install as administrator");
      await button.click();
      await page.waitForFunction(() => (window.__renderState.appResolves ?? 0) > 0);
      const got = await counters(page);
      assert.equal(got.resolves, 1, "the button asks for the administrator install once");
      assert.deepEqual(got.applies, [], "it never goes through the Update button's apply");
      // invoke("app_update_resolve") from @tauri-apps/api/core sends its default {}: one call, carrying no arguments.
      assert.deepEqual(await page.evaluate(() => window.__renderState.appResolveArgs), [{}], "the administrator install takes no arguments");
    },
  },
  {
    name: "linux-unresolved-paused-off",
    state: linuxManaged({ linuxPolicy: "off", appUpdate: { phase: "unconfirmed", unresolved: true, policy: "off" } }),
    act: openSettings,
    expect: async page => {
      assert.equal(await page.locator("#settings-update-summary").textContent(), resultWords.pausedSentences.off);
      assert.equal(await page.locator("#resolve-update").isVisible(), true, "Install as administrator is offered");
      assert.equal(await page.locator("#update-preference").isChecked(), false, "the switch stays Off");
      const got = await counters(page);
      assert.equal(got.resolves, 0, "nothing starts before a press");
      assert.equal(got.policyWrites, 0);
    },
  },
  {
    name: "linux-unconfirmed-not-unresolved",
    state: linuxManaged({ appUpdate: { phase: "unconfirmed", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      assert.equal(await page.locator("#resolve-update").isVisible(), false, "no administrator install without unresolved");
      assert.equal((await counters(page)).resolves, 0);
    },
  },
  {
    name: "linux-unconfirmed-run",
    state: linuxManaged({ appUpdate: { phase: "unconfirmed", policy: "on" }, appUpdateAfterCheck: { phase: "current", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), sentence("unconfirmed"));
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");
      await page.click("#check-updates");
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      assert.equal(await summary.textContent(), sentence("current"));
      const got = await counters(page);
      assert.equal(got.manualChecks, 1);
      assert.deepEqual(got.applies, []);
      assert.equal(got.downloads, 0);
      assert.equal(got.releaseChecks, 0);
    },
  },
  {
    name: "linux-running-before-version",
    state: linuxManaged({ appUpdate: { phase: "installing", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), "Checking for updates…");
      assert.equal(await summary.getAttribute("data-update-state"), "installing");
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.deepEqual((await counters(page)).applies, []);
    },
  },
  // R1: Closed unsupported reason word maps to its own sentence, never painting raw word or offering install/download.
  {
    name: "linux-unsupported-closed-words",
    state: linuxManaged({ appUpdate: { phase: "unsupported", reason: "no-polkit" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), unsupportedSentence("no-polkit"));
      assert.equal(await summary.getAttribute("data-update-state"), "unsupported");
      assert.doesNotMatch(await summary.textContent(), /no-polkit|undefined/);
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      const got = await counters(page);
      assert.deepEqual(got.applies, []);
      assert.equal(got.downloads, 0);
      assert.equal(got.browserOpens, 0);
    },
  },

  // R2: failed + unreadable-result shows check-updater sentence with Check again routing to 1 manual native check, 0 feed, 0 apply.
  {
    name: "linux-unreadable-result-check-again",
    state: linuxManaged({
      appUpdate: { phase: "failed", reason: "unreadable-result", policy: "on" },
      appUpdateAfterCheck: { phase: "current", policy: "on" },
    }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), failureSentence("unreadable-result"));
      assert.equal(await summary.getAttribute("data-update-state"), "failed");
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      // The app cannot read the updater's record, so it can say neither paused nor not paused: Install as administrator is
      // offered, and asks for the administrator install once, with no arguments, never through the Update button's apply.
      const resolve = page.locator("#resolve-update");
      assert.equal(await resolve.isVisible(), true, "Install as administrator is offered");
      await resolve.click();
      await page.waitForFunction(() => (window.__renderState.appResolves ?? 0) > 0);
      await resolve.waitFor();
      const resolved = await counters(page);
      assert.equal(resolved.resolves, 1, "the button asks for the administrator install once");
      assert.deepEqual(resolved.applies, [], "it never goes through the Update button's apply");
      assert.deepEqual(await page.evaluate(() => window.__renderState.appResolveArgs), [{}], "the administrator install takes no arguments");
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");
      await page.click("#check-updates");
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      const got = await counters(page);
      assert.equal(got.manualChecks, 1, "Check again invokes one manual native check");
      assert.equal(got.releaseChecks, 0, "Check again never reads the installer feed");
      assert.deepEqual(got.applies, [], "Check again starts no install");
      assert.equal(got.downloads, 0);
      assert.equal(await summary.textContent(), sentence("current"));
    },
  },

  // R3: failed + interrupted reads as unconfirmed finish, distinct from unknown start, with no retry suffix.
  {
    name: "linux-unconfirmed-failed-interrupted",
    state: linuxManaged({ appUpdate: { phase: "failed", reason: "interrupted", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), sentence("unconfirmed"));
      assert.notEqual(await summary.textContent(), UNCONFIRMED_START);
      assert.doesNotMatch(await summary.textContent(), /retry|next check|Desktop update failed/i);
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");
      const got = await counters(page);
      assert.deepEqual(got.applies, []);
      assert.equal(got.downloads, 0);
    },
  },

  // R4a: Managed Linux available under policy on: passive sends 0 applies, Update sends one explicit apply, second press while installing sends 0.
  {
    name: "linux-available-explicit-update-on",
    state: linuxManaged({
      linuxPolicy: "on",
      appUpdate: { phase: "available", version: "0.161.0", policy: "on" },
      applyHold: true,
      applyResult: { phase: "installing", version: "0.161.0", policy: "on" },
    }),
    expect: async page => {
      const expected = sentence("available").replace("{version}", "0.161.0");
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), expected);
      assert.equal(await page.locator("#update-restart").isVisible(), true);
      assert.equal(await page.locator("#update-restart").textContent(), "Update");
      assert.equal(await page.locator("#update-download").isVisible(), false);
      assert.doesNotMatch(await page.locator("#update-banner").innerText(), /Download update|Restart to update|close the window|administrator approval/i);
      assert.deepEqual((await counters(page)).applies, [], "passive display sends zero applies");

      await openSettings(page);
      assert.equal(await page.locator("#settings-update-summary").textContent(), expected);
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), "Update");
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);

      await page.click("#restart-update");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      // Second press while apply is in flight sends nothing.
      await page.evaluate(() => document.querySelector("#restart-update")?.click());
      await page.evaluate(() => window.__releaseApply());
      await page.waitForFunction(() => document.querySelector("#settings-update-summary")?.textContent === "Installing Cotal 0.161.0…");
      // Second press once installing sends nothing.
      await page.evaluate(() => document.querySelector("#restart-update")?.click());

      const got = await counters(page);
      assert.deepEqual(got.applies, [{ explicit: true }], "one explicit apply only");
      assert.equal(got.downloads, 0, "never invokes app_update_download");
      assert.equal(got.browserOpens, 0, "never opens browser installer fallback");
      assert.equal(await page.locator("#restart-update").isVisible(), false);
    },
  },

  // R4b: Managed Linux available under known policy off: shows Off pre-click line + Update, keeps Off unchanged, confirmed hold wins.
  {
    name: "linux-available-explicit-update-off",
    state: linuxManaged({
      linuxPolicy: "off",
      appUpdate: { phase: "available", version: "0.161.0", policy: "off" },
      applyResult: { phase: "installing", version: "0.161.0", policy: "off" },
    }),
    act: openSettings,
    expect: async page => {
      const expected = `${sentence("available").replace("{version}", "0.161.0")} ${OFF_PRECLICK}`;
      assert.equal(await page.locator("#update-preference-switch").isVisible(), true);
      assert.equal(await page.locator("#update-preference").isChecked(), false);
      assert.equal(await page.locator("#settings-update-summary").textContent(), expected);
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), "Update");
      assert.deepEqual((await counters(page)).applies, []);

      await page.click("#restart-update");
      await page.waitForFunction(expected => (window.__renderState.appApplies ?? []).length === 1 && document.querySelector("#settings-update-summary")?.textContent === expected, sentence("installing").replace("{version}", "0.161.0"));
      const got = await counters(page);
      assert.deepEqual(got.applies, [{ explicit: true }]);
      assert.equal(got.downloads, 0);
      assert.equal(got.policyWrites, 0, "Off stays Off");
      assert.equal(await page.locator("#update-preference").isChecked(), false);

      // A confirmed package hold wins over any prior offer.
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "failed", reason: "held", policy: "off" }));
      await page.waitForFunction(expected => document.querySelector("#settings-update-summary")?.textContent === expected, failureSentence("held"));
      assert.equal(await page.locator("#restart-update").isVisible(), false);
    },
  },

  // R4c: Managed Linux available under policy unknown: hides switch, omits Off pre-click line, explicit Update sends 0 applies and offers read-only Check again.
  {
    name: "linux-available-explicit-update-policy-unknown",
    state: linuxManaged({
      linuxPolicy: "unknown",
      linuxSchedule: "unread",
      appUpdate: { phase: "available", version: "0.161.0", policy: "unknown" },
    }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await page.locator("#update-preference-switch").isVisible(), false, "unknown policy shows no switch position");
      assert.equal(await summary.textContent(), sentence("available").replace("{version}", "0.161.0"));
      assert.doesNotMatch(await summary.textContent(), /administrator approval|Automatic updates will stay off/i);
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), "Update");

      await page.click("#restart-update");
      await page.waitForFunction(expected => document.querySelector("#settings-message")?.textContent === expected, UNCONFIRMED_SWITCH);
      const afterClick = await counters(page);
      assert.deepEqual(afterClick.applies, [], "policy unknown sends zero install requests");
      assert.equal(afterClick.downloads, 0);
      assert.equal(afterClick.policyWrites, 0);
      assert.equal(await summary.textContent(), sentence("available").replace("{version}", "0.161.0"), "view stays unchanged");
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");

      await page.click("#check-updates");
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      const afterCheck = await counters(page);
      assert.equal(afterCheck.manualChecks, 1);
      assert.deepEqual(afterCheck.applies, [], "Check again reads only");
      assert.equal(afterCheck.policyWrites, 0, "Check again never writes policy");
    },
  },

  // R5: installing and ready show lead sentences with no restart/relaunch/downloaded-and-verified wording and no apply button on ready.
  {
    name: "linux-installing-and-ready",
    state: linuxManaged({ appUpdate: { phase: "installing", version: "0.161.0", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), sentence("installing").replace("{version}", "0.161.0"));
      assert.doesNotMatch(await summary.textContent(), /restart|relaunch|close the window|Download update/i);
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);

      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "ready", version: "0.161.0", policy: "on" }));
      await page.waitForFunction(expected => document.querySelector("#settings-update-summary")?.textContent === expected, sentence("ready").replace("{version}", "0.161.0"));
      assert.doesNotMatch(await summary.textContent(), /Restart to update|downloaded and verified|restarting|close the window|\bUpdated\b/i);
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      const got = await counters(page);
      assert.deepEqual(got.applies, []);
      assert.equal(got.downloads, 0);
    },
  },

  // R6: Packaged Linux update-policy parses policy + schedule without auto; schedule is shown separately and never sets switch position.
  {
    name: "linux-policy-schedule-separation",
    state: linuxManaged({
      linuxPolicy: "on",
      linuxSchedule: "not-scheduled",
      appUpdate: { phase: "current", policy: "on" },
    }),
    act: openSettings,
    expect: async page => {
      assert.equal(await page.locator("#settings-update-summary").textContent(), sentence("current"));
      assert.equal(await page.locator("#update-preference-switch").isVisible(), true);
      assert.equal(await page.locator("#update-preference").isChecked(), true, "not-scheduled does not turn policy on into off");
      const notScheduledCopy = await page.locator("#update-policy").textContent();
      assert.ok(notScheduledCopy.trim().length > 0);

      let reads = (await counters(page)).policyReads;
      await page.evaluate(() => {
        window.__renderState.linuxSchedule = "scheduled";
      });
      await page.click("#check-updates");
      await page.waitForFunction(before => (window.__renderState.policyReads ?? 0) > before && !document.querySelector("#check-updates").disabled, reads);
      const scheduledCopy = await page.locator("#update-policy").textContent();
      assert.notEqual(scheduledCopy, notScheduledCopy, "schedule state is shown separately");
      assert.equal(await page.locator("#update-preference").isChecked(), true);

      reads = (await counters(page)).policyReads;
      await page.evaluate(() => {
        window.__renderState.linuxPolicy = "unknown";
        window.__renderState.linuxSchedule = "scheduled";
        window.__renderState.appUpdate = { phase: "current", policy: "unknown" };
      });
      await page.click("#check-updates");
      await page.waitForFunction(before => (window.__renderState.policyReads ?? 0) > before && !document.querySelector("#check-updates").disabled, reads);
      assert.equal(await page.locator("#update-preference-switch").isVisible(), false, "scheduled timer never turns unknown policy into On or Off");
    },
  },

  // R7: Closed failure reason words render exact failureSentences with no retry suffix and no raw word.
  {
    name: "linux-failed-closed-reasons",
    state: linuxManaged({ appUpdate: { phase: "failed", reason: "signature", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      assert.equal(await summary.textContent(), failureSentence("signature"));
      assert.doesNotMatch(await summary.textContent(), /retry|next check|Desktop update failed|signature/i);
      assert.equal(await page.locator("#restart-update").isVisible(), false);

      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "failed", reason: "unsupported", policy: "on" }));
      await page.waitForFunction(expected => document.querySelector("#settings-update-summary")?.textContent === expected, failureSentence("unsupported"));
      assert.doesNotMatch(await summary.textContent(), /retry|next check|Desktop update failed|unsupported/i);
    },
  },

  // R8: Prior valid available + genuine prior install, then malformed event: clears stale button, real explicit click sends 0 (counters outside conditionals), preserves prior install, valid control applies once.
  {
    name: "linux-malformed-after-valid-available",
    state: linuxManaged({
      appUpdate: { phase: "available", version: "0.161.0", policy: "on" },
      appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: false, reason: "" },
      applyResult: { phase: "installing", version: "0.161.0", policy: "on" },
    }),
    act: openSettings,
    expect: async page => {
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), "Update");

      // Malformed/non-Linux phase arrives after prior valid available.
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "downloading", version: "0.161.0", downloaded: 1, total: 2 }));
      await page.waitForFunction(expected => document.querySelector("#settings-update-summary")?.textContent === expected, failureSentence("unreadable-result"));
      assert.equal(await page.locator("#restart-update").isVisible(), false, "no stale Update button after rejection");
      // A refused view says nothing about the updater's record: the same words, and no administrator install.
      assert.equal(await page.locator("#resolve-update").isVisible(), false, "a refused view offers no administrator install");
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");

      // Explicit click attempt + passive hide after rejection; counters checked outside any conditional.
      await page.evaluate(() => {
        document.querySelector("#restart-update")?.click();
        window.__emitTauri("desktop-hidden", {});
      });
      await page.waitForTimeout(100);
      const afterRejection = await counters(page);
      assert.deepEqual(afterRejection.applies, [], "zero applies after malformed rejection");
      assert.equal(afterRejection.downloads, 0, "zero downloads after malformed rejection");
      assert.equal(afterRejection.browserOpens, 0);

      // Genuine prior install history on Home is preserved.
      await openHome(page);
      assert.equal(await page.locator("#applied-update").isVisible(), true);
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");

      // Matching valid control: valid available arrives, real explicit click sends one apply.
      await openSettings(page);
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "available", version: "0.161.0", policy: "on" }));
      await page.locator("#restart-update:visible").waitFor();
      await page.click("#restart-update");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      const afterValid = await counters(page);
      assert.deepEqual(afterValid.applies, [{ explicit: true }], "matching valid control applies once");
      assert.equal(afterValid.downloads, 0);

      // Control: only the native side reports an unreadable record, and then Install as administrator is offered.
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "failed", reason: "unreadable-result", policy: "on" }));
      await page.waitForFunction(expected => document.querySelector("#settings-update-summary")?.textContent === expected, failureSentence("unreadable-result"));
      assert.equal(await page.locator("#resolve-update").isVisible(), true, "a native unreadable result offers Install as administrator");
    },
  },

  // R9: Managed Linux Check now routes to manual native app_update_check across available/ready/current, never update-latest or apply.
  {
    name: "linux-check-now-routing-managed",
    state: linuxManaged({ appUpdate: { phase: "available", version: "0.161.0", policy: "on" } }),
    act: openSettings,
    expect: async page => {
      let expectedManual = 0;
      for (const view of [
        { phase: "available", version: "0.161.0", policy: "on" },
        { phase: "ready", version: "0.161.0", policy: "on" },
        { phase: "current", policy: "on" },
      ]) {
        const before = await counters(page);
        await page.evaluate(next => {
          window.__renderState.appUpdate = next;
          window.__emitTauri("desktop-update", next);
        }, view);
        await page.click("#check-updates");
        expectedManual += 1;
        await page.waitForFunction(
          prev => {
            const s = window.__renderState;
            const manual = (s.appChecks ?? []).filter(c => c.manual).length;
            const release = s.releaseChecks ?? 0;
            return (manual > prev.manualChecks || release > prev.releaseChecks) && !document.querySelector("#check-updates").disabled;
          },
          before,
        );
        const step = await counters(page);
        assert.equal(step.releaseChecks, 0, `managed Linux Check now (${view.phase}) never hits update-latest`);
        assert.equal(step.manualChecks, expectedManual, `managed Linux Check now (${view.phase}) invokes manual app_update_check`);
      }
      const got = await counters(page);
      assert.equal(got.manualChecks, 3);
      assert.equal(got.releaseChecks, 0, "managed Linux Check now never hits update-latest");
      assert.deepEqual(got.applies, [], "Check now starts no install");
    },
  },

  // R10 (control): Non-package unconfigured Linux keeps checkRelease / update-latest routing and zero manual native check.
  {
    name: "linux-check-now-routing-unconfigured-control",
    state: {
      installed: true,
      signedIn: true,
      connected: true,
      platform: "linux",
      arch: "x64",
      linuxPackage: "deb",
      appUpdate: { phase: "unconfigured", reason: "This Linux build cannot update itself because installing a deb or rpm requires administrator rights. Use the matching package installer." },
      feedVersion: "0.156.0",
    },
    act: async page => {
      await openSettings(page);
      await page.click("#check-updates");
    },
    expect: async page => {
      await page.waitForFunction(() => window.__renderState.releaseChecks === 1 && !document.querySelector("#check-updates").disabled);
      const got = await counters(page);
      assert.equal(got.releaseChecks, 1, "unconfigured Linux keeps checkRelease");
      assert.equal(got.manualChecks, 0, "unconfigured Linux does not call manual app_update_check");
      assert.deepEqual(got.applies, []);
      assert.equal(await page.locator("#settings-update-summary").textContent(), "You are up to date.");
    },
  },

  // R11: Paired Home + Settings on older window A with installed B in applied.json: not an error, no Try again/Download installer, 0 external opens during installing C.
  {
    name: "linux-paired-home-settings-installed-older-window",
    state: linuxManaged({
      appReceipt: { schema: 1, from: "0.155.0", target: "0.160.0", phase: "installed", reopen: false, reason: "" },
      appUpdate: { phase: "ready", version: "0.160.0", policy: "on" },
    }),
    expect: async page => {
      const installedB = sentence("ready").replace("{version}", "0.160.0");
      for (const view of [
        { phase: "ready", version: "0.160.0", policy: "on" },
        { phase: "available", version: "0.161.0", policy: "on" },
        { phase: "installing", version: "0.161.0", policy: "on" },
        { phase: "failed", reason: "signature", policy: "on" },
      ]) {
        await page.evaluate(next => window.__emitTauri("desktop-update", next), view);
        await openHome(page);
        if (view.phase !== "installing") {
          assert.equal(await page.locator("#applied-update").isVisible(), true, `Home shows installed B during ${view.phase}`);
          assert.equal(await page.locator("#applied-update").textContent(), installedB, `Home treats installed B as history during ${view.phase}`);
        }
        assert.equal(await page.locator("#applied-update-retry").isVisible(), false, `no stale Try again or Download installer during ${view.phase}`);
        if (view.phase === "available") {
          assert.equal(await page.locator("#update-restart").isVisible(), true);
          assert.equal(await page.locator("#update-restart").textContent(), "Update");
          assert.equal(await page.locator("#update-download").isVisible(), false);
        }
        await openSettings(page);
        const expectedSettings = view.phase === "failed"
          ? failureSentence("signature")
          : sentence(view.phase).replace("{version}", view.version);
        assert.equal(await page.locator("#settings-update-summary").textContent(), expectedSettings, `Settings reflects current ${view.phase}`);
        assert.equal(await page.locator("#restart-update").isVisible(), view.phase === "available");
      }
      const got = await counters(page);
      assert.equal(got.browserOpens, 0, "zero external opens across ready/available/installing/failed");
      assert.deepEqual(got.applies, []);
    },
  },

  // R12: Live-window bare receipt changes on Linux: B -> inconclusive read -> B preserves verified history with 0 replays; B -> installed C updates history without overwriting current actionable appUpdate.
  {
    name: "linux-live-window-bare-receipt-change",
    state: linuxManaged({
      keepLongTimers: true,
      appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: false, reason: "" },
      appUpdate: { phase: "current", policy: "on" },
    }),
    expect: async page => {
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");

      // Window B + installed B + failed signature C keeps Updated to B history while Settings shows failure.
      await page.evaluate(() => {
        const failed = { phase: "failed", reason: "signature", policy: "on" };
        window.__renderState.appUpdate = failed;
        window.__emitTauri("desktop-update", failed);
      });
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");
      assert.equal(await page.locator("#applied-update-retry").isVisible(), false);

      // B -> inconclusive read -> B: neither erases verified history nor replays any action.
      let reads = await page.evaluate(() => window.__renderState.receiptReads ?? 0);
      await page.evaluate(() => { window.__renderState.bareReceiptError = "read failed"; });
      await page.evaluate(() => window.__runTimers());
      await page.waitForFunction(before => (window.__renderState.receiptReads ?? 0) > before, reads);
      await page.waitForTimeout(100);
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");

      reads = await page.evaluate(() => window.__renderState.receiptReads ?? 0);
      await page.evaluate(() => { delete window.__renderState.bareReceiptError; });
      await page.evaluate(() => window.__runTimers());
      await page.waitForFunction(before => (window.__renderState.receiptReads ?? 0) > before, reads);
      await page.waitForTimeout(100);
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");

      // B -> installed C during live window updates history, without overwriting current actionable available 0.162.0.
      const offer = { phase: "available", version: "0.162.0", policy: "on" };
      await page.evaluate(next => {
        window.__renderState.appUpdate = next;
        window.__emitTauri("desktop-update", next);
        window.__renderState.appReceipt = { schema: 1, from: "0.156.0", target: "0.161.0", phase: "installed", reopen: false, reason: "" };
      }, offer);
      reads = await page.evaluate(() => window.__renderState.receiptReads ?? 0);
      await page.evaluate(() => window.__runTimers());
      await page.waitForFunction(before => (window.__renderState.receiptReads ?? 0) > before, reads);
      await page.waitForTimeout(150);
      assert.equal(await page.locator("#applied-update").textContent(), sentence("ready").replace("{version}", "0.161.0"));

      assert.equal(await page.locator("#applied-update-retry").isVisible(), false);
      assert.doesNotMatch(await page.locator("#applied-update").textContent(), /downloaded|Restart to update|Updated to Cotal 0\.156\.0/i);
      await openSettings(page);
      assert.equal(await page.locator("#settings-update-summary").textContent(), sentence("available").replace("{version}", "0.162.0"), "history change does not overwrite current action evidence");
      const got = await counters(page);
      assert.deepEqual(got.applies, [], "zero actions replayed");
      assert.equal(got.downloads, 0);
      assert.equal(got.browserOpens, 0);
    },
  },

  // R12b: Live-window bare receipt changes on Linux from null -> installed C on later poll (not dropped by bareResultSeen).
  {
    name: "linux-live-window-bare-receipt-from-null",
    state: linuxManaged({
      keepLongTimers: true,
      appReceipt: null,
      appUpdate: { phase: "current", policy: "on" },
    }),
    expect: async page => {
      assert.equal(await page.locator("#applied-update").isVisible(), false);
      const reads = await page.evaluate(() => window.__renderState.receiptReads ?? 0);
      await page.evaluate(() => {
        window.__renderState.appReceipt = { schema: 1, from: "0.156.0", target: "0.161.0", phase: "installed", reopen: false, reason: "" };
      });
      await page.evaluate(() => window.__runTimers());
      await page.waitForFunction(before => (window.__renderState.receiptReads ?? 0) > before, reads);
      await page.waitForTimeout(150);
      assert.equal(await page.locator("#applied-update").isVisible(), true);
      assert.equal(await page.locator("#applied-update").textContent(), sentence("ready").replace("{version}", "0.161.0"));
      assert.equal(await page.locator("#applied-update-retry").isVisible(), false);
      assert.doesNotMatch(await page.locator("#applied-update").textContent(), /downloaded|Restart to update/i);
      const got = await counters(page);
      assert.deepEqual(got.applies, [], "zero actions replayed");
      assert.equal(got.downloads, 0);
      assert.equal(got.browserOpens, 0);
    },
  },

  // R13: request-unconfirmed maps by initiating action (install, switch, check), never flips switch optimistically, and offers one read-only Check again.
  {
    name: "linux-request-unconfirmed-by-action",
    state: linuxManaged({
      linuxPolicy: "on",
      appUpdate: { phase: "available", version: "0.161.0", policy: "on" },
      applyError: "request-unconfirmed",
      policyWriteError: "request-unconfirmed",
    }),
    act: openSettings,
    expect: async page => {
      // Install -> unconfirmed start (distinct from unconfirmed finish and never denial).
      assert.equal(await page.locator("#restart-update").isVisible(), true, "Update button is visible on available");
      await page.click("#restart-update");
      await page.waitForFunction(expected => document.querySelector("#settings-message")?.textContent === expected, UNCONFIRMED_START);
      assert.doesNotMatch(await page.locator("#settings-message").textContent(), /Administrator approval|finished|request-unconfirmed/i);
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");

      // Switch -> unconfirmed switch, switch reverts to confirmed On (no optimistic flip).
      await page.locator("#update-preference-switch").click();
      await page.waitForFunction(expected => document.querySelector("#settings-message")?.textContent === expected, UNCONFIRMED_SWITCH);
      assert.equal(await page.locator("#update-preference").isChecked(), true, "no optimistic switch flip");
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");

      // Check -> unconfirmed check.
      await page.evaluate(() => { window.__renderState.nativeCheckError = "request-unconfirmed"; });
      await page.click("#check-updates");
      await page.waitForFunction(expected => document.querySelector("#settings-message")?.textContent === expected && !document.querySelector("#check-updates").disabled, UNCONFIRMED_CHECK);
      assert.equal(await page.locator("#check-updates").textContent(), "Check again");

      // Read-only Check again never repeats a write or starts an install.
      const before = await counters(page);
      await page.evaluate(() => { delete window.__renderState.nativeCheckError; });
      await page.click("#check-updates");
      await page.waitForFunction(want => (window.__renderState.appChecks ?? []).filter(c => c.manual).length > want && !document.querySelector("#check-updates").disabled, before.manualChecks);
      const after = await counters(page);
      assert.equal(after.applies.length, before.applies.length, "Check again starts no install");
      assert.equal(after.policyWrites, before.policyWrites, "Check again never writes policy");
    },
  },

  // R14: unsupported:* closed request words map to closed sentences with no raw word leaked.
  {
    name: "linux-request-unsupported-closed-words",
    state: linuxManaged({
      linuxPolicy: "on",
      appUpdate: { phase: "available", version: "0.161.0", policy: "on" },
      applyError: "unsupported:no-polkit",
    }),
    act: openSettings,
    expect: async page => {
      assert.equal(await page.locator("#restart-update").isVisible(), true, "Update button is visible on available");
      await page.click("#restart-update");
      await page.waitForFunction(expected => document.querySelector("#settings-message")?.textContent === expected, unsupportedSentence("no-polkit"));
      assert.doesNotMatch(await page.locator("#settings-message").textContent(), /unsupported:no-polkit/);

      await page.evaluate(() => { window.__renderState.applyError = "unsupported:unpackaged"; });
      await page.click("#restart-update");
      await page.waitForFunction(() => /cannot update itself/i.test(document.querySelector("#settings-message")?.textContent ?? ""));
      assert.doesNotMatch(await page.locator("#settings-message").textContent(), /unsupported:unpackaged/);
    },
  },
];
