import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { parse } = createRequire(import.meta.url)("yaml");

const { msiVersion } = await import(new URL("../scripts/msi-version.mjs", import.meta.url).href) as { msiVersion(version: string): string };
const text = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("a version that Windows Installer can hold stays as it is, and a later one goes on in the third place", () => {
  const numbers = { "0.251.0": "0.251.0", "0.255.1": "0.255.1", "0.256.0": "0.255.100", "0.256.1": "0.255.101", "0.257.3": "0.255.203", "0.910.35": "0.255.65535", "1.0.0": "1.0.0", "1.300.2": "1.255.4502" };
  assert.deepEqual(Object.fromEntries(Object.keys(numbers).map(version => [version, msiVersion(version)])), numbers);
});

test("every Windows Installer version is in its limits and higher than the one before", () => {
  const releases = ["0.254.0", "0.255.0", "0.255.1", "0.255.99", "0.256.0", "0.256.1", "0.256.99", "0.257.0", "0.300.0", "0.910.0", "1.0.0", "1.255.99", "1.256.0", "2.0.0"];
  const places = releases.map(version => msiVersion(version).split(".").map(Number) as [number, number, number]);
  for (const [major, minor, third] of places) assert.ok(major <= 255 && minor <= 255 && third <= 65_535, `${major}.${minor}.${third}`);
  const order = places.map(([major, minor, third]) => (major * 256 + minor) * 65_536 + third);
  for (let at = 1; at < order.length; at++) assert.ok(order[at]! > order[at - 1]!, `${releases[at]} is higher than ${releases[at - 1]}`);
});

test("a version without a number that keeps the order stops the build", () => {
  for (const version of ["0.256.100", "0.911.0"]) assert.throws(() => msiVersion(version), { message: `Windows Installer has no number for ${version} that keeps versions in order.` });
  for (const version of ["0.256.0-1", "0.256", "", "latest"]) assert.throws(() => msiVersion(version), /needs a version of three numbers/);
});

test("this version has a number, and both ways to build the .msi use it", () => {
  assert.doesNotThrow(() => msiVersion(JSON.parse(text("bin/package.json")).version));
  assert.equal(JSON.parse(text("desktop/package.json")).scripts["app:build"], "node scripts/msi-version.mjs && tauri build --config src-tauri/msi-version.json");
  const steps = parse(text(".github/workflows/desktop.yml")).jobs["native-build"].steps as { name?: string; run?: string }[];
  const run = steps.find(step => step.name === "Build desktop packages")?.run ?? "";
  const windows = /if \(\$env:RUNNER_OS -eq 'Windows'\) \{\s+& node desktop\/scripts\/msi-version\.mjs\s+if \(\$LASTEXITCODE -ne 0\) \{ throw '[^']+' \}\s+\$args \+= @\('--config', 'src-tauri\/msi-version\.json'\)\s+\}/.exec(run);
  assert.ok(windows && windows.index < run.indexOf("& pnpm @args"), "the Windows build passes the number before it builds");
});
