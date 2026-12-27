import assert from "node:assert/strict";
import test from "node:test";
import { installerLink, installerName, lastChecked, newerVersion, releaseUpdateRow, releaseUrl } from "../src/updates.ts";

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

test("a version is newer only when it is a plain higher version", () => {
  assert.equal(newerVersion("0.10.0", "0.9.9"), true);
  for (const [latest, current] of [["0.9.9", "0.9.9"], ["0.9.8", "0.9.9"], [undefined, "0.9.9"], ["1.0.0-beta", "0.9.9"], ["1.0.0", "unknown"]] as const) assert.equal(newerVersion(latest, current), false, `${latest} over ${current}`);
});

test("a failed check is said beside the version that is already known", () => {
  const at = Date.UTC(2026, 11, 25);
  assert.equal(releaseUpdateRow({ version: "0.161.0", checkedAt: at }, "0.160.5", "0.161.0").summary, "Version 0.161.0 is available.");
  assert.deepEqual(releaseUpdateRow({ version: "0.161.0", failure: "Cotal could not check for updates.", checkedAt: at }, "0.160.5", "0.161.0"), { summary: "Version 0.161.0 is available.", lastCheck: "Cotal could not check for updates." });
  assert.equal(releaseUpdateRow({ failure: "x", checkedAt: at }, "0.160.5", undefined).summary, "The update check failed.");
  assert.equal(releaseUpdateRow({ version: "0.160.5", checkedAt: at }, "0.160.5", "0.160.5").summary, "You are up to date.");
  assert.equal(lastChecked(undefined), "Not checked yet");
});
