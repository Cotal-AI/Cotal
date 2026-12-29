/** Exercise the installed package through Pi's own discovery path in a disposable home. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "pi-setup-"));
async function exercise(): Promise<void> {
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") || key.startsWith("PI_")) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = root;
  // Pi's loader keeps what it translated under the temporary folder.
  process.env.TMPDIR = root;
  const translated = () => readdirSync(join(root, "jiti")).map(name => statSync(join(root, "jiti", name)).size);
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
  const source = { "index.js": "personal-entry.js", "cotal.mjs": "standalone.js", "docs-index.bin": "docs-index.bin", "docs-bundle.bin": "docs-bundle.bin" };
  const matches = () => Object.entries(source).every(([name, from]) => readFileSync(join(dir, name)).equals(readFileSync(join(dist, from))));
  check("installed entry, program and docs match this package", matches());
  const loader = new DefaultResourceLoader({ cwd: root, agentDir });
  await loader.reload();
  const { errors, extensions: discovered } = loader.getExtensions();
  check("native Pi discovers one installed extension without errors", errors.length === 0 && discovered.length === 1, errors);
  const sizes = translated();
  check("Pi's loader translates Cotal's small entry only, not its whole program", sizes.length > 0 && sizes.every(size => size < 64 * 1024), sizes);
  check("repeat setup is current", /already current/.test(await install()) && provider.status!(status)[0]?.state === "ok");
  check("different CLI generation owes a refresh", provider.refreshOwed!({ ...status, version: "0.0.0" }) === true);
  rmSync(join(dir, "cli.json"));
  check("missing CLI record owes a repair", provider.refreshOwed!(status) === true);
  const next = [process.execPath, join(root, "next.js")];
  await provider.refresh!.run({ cotal: next });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "cli.json"), "utf8")), { argv: next });
  check("refresh repairs the whole generation", provider.refreshOwed!(status) === false);
  rmSync(join(dir, "cotal.mjs"));
  check("missing program owes a repair", provider.refreshOwed!(status) === true);
  await refresh();
  check("...and gets it", matches() && provider.refreshOwed!(status) === false);
  // What setup installed up to 0.247.0: the whole program as index.js, and a record of five files.
  const record = join(dir, "cotal-setup.json");
  rmSync(join(dir, "cotal.mjs"));
  copyFileSync(join(dist, "standalone.js"), join(dir, "index.js"));
  writeFileSync(join(dir, "release"), "0.247.0\n");
  const older = Object.fromEntries(readdirSync(dir).filter(name => name !== "cotal-setup.json").map(name => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
  writeFileSync(record, JSON.stringify(older));
  check("an installation of an older version owes a refresh", Object.keys(older).length === 5 && provider.refreshOwed!({ ...status, version: "0.0.0" }) === true);
  check("...which replaces it", /installed/.test(await refresh()) && matches() && provider.refreshOwed!(status) === false);
  writeFileSync(join(dir, "index.js"), "// user change");
  assert.throws(refresh, /modified files/);
  check("refresh never replaces a modified extension", readFileSync(join(dir, "index.js"), "utf8") === "// user change");
}
try { await exercise(); } finally { rmSync(root, { recursive: true, force: true }); }
finish();
