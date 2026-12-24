import assert from "node:assert/strict";
import test from "node:test";
import { accountHost, installerLink, installerName, newerVersion, releaseUrl, updateNotice, updatePolicy, updateSummary, type UpdateStatus } from "../src/updates";

test("account labels recognize both Cloud auth URLs without branding custom providers", () => {
  assert.equal(accountHost("https://cotal.cloud/api/auth"), "Cotal Cloud, cotal.cloud");
  assert.equal(accountHost("https://cloud.cotal.ai/api/auth"), "Cotal Cloud, cloud.cotal.ai");
  assert.equal(accountHost("https://example.com/api/auth"), "example.com");
  assert.equal(accountHost("https://cotal.cloud/other"), "cotal.cloud");
  assert.equal(accountHost(undefined), "No account selected");
});

const status: UpdateStatus = { channel: "desktop", current: "0.160.5", latest: "0.161.0", automatic: true, notify: true, lastCheck: "2026-11-11T22:00:00Z", lastResult: "available" };

for (const [result, current, summary] of [
  ["version 0.161.0 failed twice; waiting for a newer version or manual update", "0.160.5", "Cotal couldn't install version 0.161.0 automatically and won't try this version again. Open the release page to install it yourself."],
  ["automatic updates paused: installed 0.161.0; reconcile failed: diagnostic", "0.161.0", "Cotal 0.161.0 is installed, but setup didn't finish. Choose Repair to check the background service."],
  ["Windows automatic update refused: updater exited with 1; inspect update-attempt.log; retrying automatically", "0.160.5", "Cotal couldn't install version 0.161.0 automatically. It will try again."],
  // The person installed it another way since.
  ["version 0.161.0 failed twice; waiting for a newer version or manual update", "0.161.0", "You are up to date."],
  ["registry latest unavailable", "0.161.0", "The update check failed. Try again."],
]) test(`daemon update summary on ${current}: ${result.split(";")[0]}`, () => {
  assert.equal(updateSummary({ ...status, channel: "npm", current, lastResult: result }, current), summary);
});
test("desktop notice tracks app version and Later hides only that release", () => {
  assert.equal(updateNotice(status, "0.160.5"), "0.161.0");
  assert.equal(updateNotice(status, "0.160.5", "0.161.0"), undefined);
  assert.equal(updateNotice({ ...status, latest: "0.161.1" }, "0.160.5", "0.161.0"), "0.161.1");
  assert.equal(updateNotice(status, "0.161.0"), undefined);
  assert.equal(updateNotice({ ...status, notify: false }, "0.160.5"), undefined);
  assert.equal(updateNotice({ ...status, channel: "npm" }, "0.160.5"), undefined);
});
test("update summary covers available current unchecked and failed", () => {
  assert.equal(updateSummary(status, "0.160.5"), "Version 0.161.0 is available.");
  assert.equal(updateSummary({ ...status, latest: "0.160.5" }, "0.160.5"), "You are up to date.");
  assert.equal(updateSummary({ ...status, latest: undefined, lastResult: "check failed" }, "0.160.5"), "The update check failed. Try again.");
  assert.equal(newerVersion("0.9.0", "0.10.0"), false);
  assert.equal(newerVersion("0.10.1", "0.10.0"), true);
});
test("each platform explains the control that can actually work", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.equal(updatePolicy("desktop", platform).label, "Notify me about updates");
    assert.equal(updatePolicy("desktop", platform, true).label, "Install updates automatically");
    assert.match(updatePolicy("desktop", platform, true).description, /downloads verified desktop updates/);
  }
  assert.equal(updatePolicy("npm", "linux").label, "Install updates automatically");
  for (const platform of ["darwin", "win32"]) assert.equal(updatePolicy("npm", platform).label, "Notify me about updates");
  for (const automatic of [true, false]) {
    const observed = { ...status, automatic };
    assert.equal(updateNotice(observed, "0.160.5"), status.latest);
  }
});
test("installer links require an observed matching release asset", () => {
  for (const [platform, arch, name, linuxPackage] of [["darwin", "arm64", "Cotal_0.161.0_aarch64.dmg"], ["darwin", "x64", "Cotal_0.161.0_x64.dmg"], ["win32", "x64", "Cotal_0.161.0_x64-setup.exe"], ["linux", "x64", "Cotal_0.161.0_amd64.deb", "deb"], ["linux", "x64", "Cotal-0.161.0-1.x86_64.rpm", "rpm"]] as const) {
    const url = `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}`;
    assert.equal(installerName("0.161.0", platform, arch, linuxPackage), name);
    assert.equal(installerLink("0.161.0", platform, arch, [{ name, url }], linuxPackage).url, url);
    assert.equal(installerLink("0.161.0", platform, arch, [{ name, url: "https://evil.example/file" }], linuxPackage).available, false);
  }
  // A Linux install with no package marker is never offered a guessed file.
  assert.equal(installerName("0.161.0", "linux", "x64"), undefined);
  const both = ["Cotal_0.161.0_amd64.deb", "Cotal-0.161.0-1.x86_64.rpm"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` }));
  assert.deepEqual(installerLink("0.161.0", "linux", "x64", both), { url: releaseUrl("0.161.0"), label: "Open release page", available: false });
  assert.equal(installerLink("0.161.0", "linux", "x64", both, "rpm").url.endsWith(".rpm"), true, "an rpm install is offered the rpm, never the deb");
  assert.equal(installerLink("0.161.0", "linux", "arm64", []).url, releaseUrl("0.161.0"));
  assert.equal(installerLink("0.161.0", "win32", "arm64", []).label, "Open release page");
  assert.throws(() => releaseUrl("../latest"));
});
