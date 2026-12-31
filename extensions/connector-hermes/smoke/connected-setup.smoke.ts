/** Run the built provider against a disposable gateway profile. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry, type ConnectorSetupProvider } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "hermes-setup-"));
try {
  process.env.HERMES_HOME = home;
  await import(new URL("../dist/index.js", import.meta.url).href);
  const provider = registry.resolve<ConnectorSetupProvider>("connector-setup", "hermes");
  const input = { cotal: [process.execPath, join(home, "cli.js")] };
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const status = { version, skillsRemedy: "" };
  const dir = join(home, "plugins", "cotal-connected");
  const config = join(home, "config.yaml");
  const record = join(dir, "setup.json");
  const settings = () => JSON.parse(readFileSync(record, "utf8"));
  const state = () => provider.status!(status)[0]!.state;
  const original = "# keep me\nplugins:\n  enabled: [other]\n";
  writeFileSync(config, original);
  await provider.refresh!.run(input);
  await provider.connector!.run({ ...input, machineHost: true });
  check("no implicit installation", !existsSync(dir) && state() === "off");
  check("personal setup is unavailable on Windows", provider.available!() === (process.platform !== "win32"));
  if (process.platform !== "win32") {
    await provider.connector!.run(input);
    check("setup installed the selected CLI and enabled the plugin", settings().argv[1] === input.cotal[1] && state() === "ok");
    check("a new generation owes refresh", provider.refreshOwed!({ ...status, version: "0.0.0" }) === true);
    writeFileSync(config, original);
    const moved = { cotal: [process.execPath, join(home, "updated.js")] };
    await provider.refresh!.run(moved);
    check("the CLI follows an update without re-enabling the plugin", settings().argv[1] === moved.cotal[1] && state() === "off" && readFileSync(config, "utf8") === original);
    await provider.connector!.run(moved);
    check("explicit setup can enable the updated copy", state() === "ok" && provider.refreshOwed!(status) === false);
    const entry = join(dir, "connected.mjs");
    writeFileSync(entry, "// modified");
    assert.throws(() => provider.refresh!.run(input), /modified Hermes plugin/);
    check("modified files are neither current nor overwritten", state() === "warn" && readFileSync(entry, "utf8") === "// modified");
  }
} finally { rmSync(home, { recursive: true, force: true }); }
finish();
