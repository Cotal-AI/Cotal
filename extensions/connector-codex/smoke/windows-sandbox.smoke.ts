import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { configOverrides } from "../src/codex-config.js";
import { codexConnector } from "../src/extension.js";
import { checkWindowsSandboxPolicy } from "../src/windows-sandbox-preflight.js";
import { setWindowsSeatTemp, WINDOWS_HOME_REFUSAL, WINDOWS_POLICY_REFUSAL, WINDOWS_SANDBOX, windowsSandboxPolicyRefusal } from "../src/windows-sandbox.js";

const { check, finish } = createSuite();
function cell(name: string, verify: () => void): void {
  try { verify(); check(name, true); }
  catch (error) { check(name, false, error); }
}

const home = mkdtempSync(join(tmpdir(), "codex-windows-config-"));
const cwd = "C:\\work\\project";
const windows = { platform: "win32" as const, home, codexHome: join(home, ".codex"), cwd, realpath: (path: string) => path === home ? "C:\\Users\\Person" : path };
const render = (options = {}, launch = windows, asks = false) => Object.fromEntries(configOverrides(undefined, undefined, asks, undefined,
  { COTAL_CODEX_CONFIG: JSON.stringify(options) }, launch));
try {
  cell("an unattended Windows launch defaults to unelevated", () => assert.equal(render()[WINDOWS_SANDBOX], '"unelevated"'));
  mkdirSync(join(home, ".codex"));
  const file = join(home, ".codex", "config.toml");
  writeFileSync(file, '[windows]\nsandbox = "mxc"\n[features]\nprefer_mxc = true\n');
  const homeLaunch = { ...windows, cwd: "C:\\Users\\Person" };
  cell("the personal selector wins even at home and other settings do not cross", () => {
    assert.equal(render({}, homeLaunch)[WINDOWS_SANDBOX], '"mxc"');
    assert.equal(render()["features.prefer_mxc"], undefined);
  });
  const options = { [WINDOWS_SANDBOX]: '"unelevated"' };
  const spec = codexConnector.buildLaunch({ space: "s", name: "seat", validateOnly: true, events: false, launchOptions: options });
  cell("the explicit launch option wins even at home", () => {
    assert.equal(spec.command, "");
    assert.equal(render(options, homeLaunch)[WINDOWS_SANDBOX], '"unelevated"');
  });
  writeFileSync(file, "[windows\n");
  cell("a malformed preference is ignored", () => assert.equal(render()[WINDOWS_SANDBOX], '"unelevated"'));
  rmSync(file);
  mkdirSync(file);
  cell("an unreadable preference is ignored", () => assert.equal(render()[WINDOWS_SANDBOX], '"unelevated"'));
  for (const resolved of ["\\\\?\\c:\\USERS\\PERSON", "\\\\?\\C:\\", "\\\\?\\UNC\\server\\share\\"])
    cell(`the default refuses the real folder ${resolved}`, () =>
      assert.throws(() => render({}, { ...windows, realpath: path => path === cwd ? resolved : windows.realpath(path) }), { message: WINDOWS_HOME_REFUSAL }));
  cell("asking launches are unchanged", () => assert.equal(render({}, windows, true)[WINDOWS_SANDBOX], undefined));
  cell("full-access launches are unchanged", () => assert.equal(render({ sandbox_mode: "danger-full-access" })[WINDOWS_SANDBOX], undefined));
  const delegated = codexConnector.buildLaunch({ space: "s", name: "seat", cwd, events: false, managerInstanceId: "manager", id: "delegated-seat" });
  try {
    const config = configOverrides(undefined, undefined, false, undefined, delegated.env, windows);
    cell("a seat started through a Manager gets the same default", () => assert.equal(Object.fromEntries(config)[WINDOWS_SANDBOX], '"unelevated"'));
  } finally { discardLaunchArtifacts(delegated.artifacts); }
  cell("a clear organization policy rejects the backend", () =>
    assert.equal(windowsSandboxPolicyRefusal({ requirements: { allowedWindowsSandboxImplementations: ["elevated"] } }, "unelevated"), WINDOWS_POLICY_REFUSAL));
  cell("no requirements leaves the start alone", () => assert.equal(windowsSandboxPolicyRefusal({ requirements: null }, "unelevated"), undefined));
  cell("the default keeps only the working folder and its private TEMP writable", () => {
    assert.equal(render().sandbox_workspace_write, "{network_access=true,writable_roots=[],exclude_tmpdir_env_var=false,exclude_slash_tmp=true}");
    const env: Record<string, string> = { Temp: 'operator-temp', tmp: 'operator-temp' };
    setWindowsSeatTemp(env, home);
    assert.deepEqual(env, { TEMP: join(home, "tmp"), TMP: join(home, "tmp") });
  });
  const fake = join(home, "app-server");
  writeFileSync(fake, `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id } = JSON.parse(line);
    if (id === 1) console.log(JSON.stringify({ id, result: {} }));
    if (id === 2 && process.env.TRIAL_POLICY === 'unknown') console.log(JSON.stringify({ id, error: { code: -32601, message: 'Method not found' } }));
  });`);
  const query = (mode: string, ms: number) => checkWindowsSandboxPolicy({ bin: process.execPath, cwd: home,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), TRIAL_POLICY: mode } }, "unelevated", ms);
  const unsupported = await query("unknown", 2_000);
  check("an unknown policy method lets startup continue", !unsupported.answered && unsupported.refusal === undefined, unsupported);
  const from = performance.now();
  const timedOut = await query("silent", 300);
  check("a policy query timeout lets startup continue", !timedOut.answered && timedOut.refusal === undefined && performance.now() - from >= 250, timedOut);
} finally { rmSync(home, { recursive: true, force: true }); }
finish();
