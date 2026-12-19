/** Exercise the installed package through Pi's own discovery path in a disposable home. */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "pi-setup-"));
async function exercise(): Promise<void> {
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") || key.startsWith("PI_")) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = root;
  const agentDir = process.env.PI_CODING_AGENT_DIR = join(root, "my agent");
  const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
  const dist = resolve("extensions/pi/dist");
  const { piConnector, piSetupProvider: provider } = await import(pathToFileURL(join(dist, "index.js")).href) as typeof import("../src/index.js");
  const extensions = join(agentDir, "extensions");
  const dir = join(extensions, "cotal");
  const input = { cotal: [process.execPath, join(root, "cotal.js")] };
  const version = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8")).version;
  const status = { version, skillsRemedy: "" };
  const install = () => provider.connector!.run(input);
  const refresh = () => provider.refresh!.run(input);
  check("connector names its registered setup provider", piConnector.setup?.name === provider.name);
  await refresh();
  await provider.connector!.run({ ...input, machineHost: true });
  check("automatic refresh and machine setup do not opt in", !existsSync(agentDir) && provider.refreshOwed!(status) === false);
  if (!process.getuid) {
    assert.throws(install, /ownership/);
    check("setup declines platforms without ownership verification", provider.available?.() === false && !existsSync(agentDir));
    return;
  }
  mkdirSync(extensions, { recursive: true });
  const manual = join(extensions, "cotal.js");
  copyFileSync(join(dist, "standalone.js"), manual);
  assert.throws(install, /standalone Cotal copy/);
  check("manual copy remains the only installation", existsSync(manual) && !existsSync(dir));
  rmSync(manual);
  await install();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "cli.json"), "utf8")), { argv: input.cotal });
  check("installed entry and docs match this package", ["index.js", "docs-index.bin", "docs-bundle.bin"].every(name =>
    readFileSync(join(dir, name)).equals(readFileSync(join(dist, name === "index.js" ? "standalone.js" : name)))));
  const loader = new DefaultResourceLoader({ cwd: root, agentDir });
  await loader.reload();
  const { errors, extensions: discovered } = loader.getExtensions();
  check("native Pi discovers one installed extension without errors", errors.length === 0 && discovered.length === 1, errors);
  check("repeat setup is current", /already current/.test(await install()) && provider.status!(status)[0]?.state === "ok");
  check("different CLI generation owes a refresh", provider.refreshOwed!({ ...status, version: "0.0.0" }) === true);
  rmSync(join(dir, "cli.json"));
  check("missing CLI record owes a repair", provider.refreshOwed!(status) === true);
  const next = [process.execPath, join(root, "next.js")];
  await provider.refresh!.run({ cotal: next });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "cli.json"), "utf8")), { argv: next });
  check("refresh repairs the whole generation", provider.refreshOwed!(status) === false);
  writeFileSync(join(dir, "index.js"), "// user change");
  assert.throws(refresh, /modified files/);
  check("refresh never replaces a modified extension", readFileSync(join(dir, "index.js"), "utf8") === "// user change");
}
try { await exercise(); } finally { rmSync(root, { recursive: true, force: true }); }
finish();
