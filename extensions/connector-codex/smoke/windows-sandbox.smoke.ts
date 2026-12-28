import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { seatCompileCacheDir } from "@cotal-ai/connector-core/seat-cache";
import { createSuite } from "@cotal-ai/smoke-kit";
import { configOverrides, seatOverrides } from "../src/codex-config.js";
import { codexConnector } from "../src/extension.js";
import { codexSeatHome } from "../src/session.js";
import { checkWindowsSandboxPolicy } from "../src/windows-sandbox-preflight.js";
import { selectedWindowsSandbox, setWindowsSeatTemp, WINDOWS_CHOICE_REFUSAL, WINDOWS_HOME_REFUSAL, WINDOWS_POLICY_REFUSAL, WINDOWS_SANDBOX, windowsSandboxPolicyRefusal } from "../src/windows-sandbox.js";

const { check, finish } = createSuite();
function cell(name: string, verify: () => void): void {
  try { verify(); check(name, true); }
  catch (error) { check(name, false, error); }
}

const home = mkdtempSync(join(tmpdir(), "codex-windows-config-"));
const cwd = "C:\\work\\project";
const LIMITS = "{network_access=true,writable_roots=[],exclude_tmpdir_env_var=false,exclude_slash_tmp=true}";
const windows = { platform: "win32" as const, home, codexHome: join(home, ".codex"), cwd, realpath: (path: string) => path === home ? "C:\\Users\\Person" : path };
const render = (options = {}, launch = windows, asks = false) => Object.fromEntries(configOverrides(undefined, undefined, asks, undefined,
  { COTAL_CODEX_CONFIG: JSON.stringify(options) }, launch));
try {
  cell("an unattended Windows launch defaults to unelevated", () => assert.equal(render()[WINDOWS_SANDBOX], '"unelevated"'));
  mkdirSync(join(home, ".codex"));
  const file = join(home, ".codex", "config.toml");
  writeFileSync(file, '[windows]\nsandbox = "mxc"\n[features]\nprefer_mxc = true\n');
  const homeLaunch = { ...windows, cwd: "C:\\Users\\Person" };
  cell("the personal backend is used with the same limits, and other settings do not cross", () => {
    let limited = 0;
    const config = render({}, { ...windows, onDefault: () => { limited++; } } as typeof windows);
    assert.equal(config[WINDOWS_SANDBOX], '"mxc"');
    assert.equal(config.sandbox_workspace_write, LIMITS);
    assert.equal(limited, 1);
    assert.equal(config["features.prefer_mxc"], undefined);
  });
  cell("a personal backend does not open the home folder", () => assert.throws(() => render({}, homeLaunch), { message: WINDOWS_HOME_REFUSAL }));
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
    assert.equal(render().sandbox_workspace_write, LIMITS);
    const env: Record<string, string> = { Temp: 'operator-temp', tmp: 'operator-temp', TmpDir: 'operator-temp' };
    setWindowsSeatTemp(env, home);
    assert.deepEqual(env, { TEMP: join(home, "tmp"), TMP: join(home, "tmp") });
  });
  // Compiled code in there runs later without a sandbox (bin/compile-cache.ts).
  cell("no folder that Cotal opens to a sandboxed agent is or holds the folder of compiled code", () => {
    assert.equal(Object.fromEntries(configOverrides(undefined, undefined, false, undefined, {})).sandbox_workspace_write, "{network_access=true}", "Linux and macOS: none is named");
    assert.equal(render().sandbox_workspace_write, LIMITS, "Windows: none is named");
    const cotal = join(home, ".cotal"), env: Record<string, string> = {}, seat = codexSeatHome(home, "s", "seat");
    mkdirSync(seat, { recursive: true });
    setWindowsSeatTemp(env, seat);
    assert.match(relative(env.TEMP!, join(cotal, basename(seatCompileCacheDir()))), /^\.\./, "nor does its temporary folder hold it");
    assert.match(relative(join(cotal, basename(seatCompileCacheDir())), env.TEMP!), /^\.\./, "nor lie in it");
  });
  cell("a seat gets its own temporary folder only with a sandbox nobody chose", () => {
    const seat = (options: object, asks = false) => {
      const env: NodeJS.ProcessEnv = { COTAL_CODEX_CONFIG: JSON.stringify(options), TEMP: "operator-temp" };
      const config = Object.fromEntries(seatOverrides({ askPermissions: asks }, "priority", home, env, windows));
      assert.equal(config.service_tier, '"priority"');
      return [config[WINDOWS_SANDBOX], env.TEMP];
    };
    assert.deepEqual(seat({}), ['"unelevated"', join(home, "tmp")]);
    assert.deepEqual(seat({ [WINDOWS_SANDBOX]: '"elevated"' }), ['"elevated"', "operator-temp"]);
    assert.deepEqual(seat({}, true), [undefined, "operator-temp"]);
  });
  cell("the default takes network access only and refuses limits it would drop", () => {
    assert.equal(render({ sandbox_workspace_write: "{network_access=false}" }).sandbox_workspace_write, LIMITS.replace("true", "false"));
    for (const more of ["exclude_tmpdir_env_var=true", "exclude_slash_tmp=false", 'writable_roots=["C:\\\\other"]'])
      assert.throws(() => render({ sandbox_workspace_write: `{network_access=true,${more}}` }), /takes only network_access/, more);
  });
  cell("the policy is asked about the backend this launch names", () => {
    for (const [key, text, backend] of [[WINDOWS_SANDBOX, '"legacy"', "legacy"], [WINDOWS_SANDBOX, "unelevated", "unelevated"], [WINDOWS_SANDBOX, " 'elevated' ", "elevated"],
      ["windows", '{sandbox="legacy"}', "legacy"], ["windows", "{ sandbox = 'mxc' }", "mxc"]] as const) {
      assert.equal(selectedWindowsSandbox([[key, text]]), backend, text);
      assert.equal(render({ [key]: text })[key], text);
    }
    assert.equal(selectedWindowsSandbox([["sandbox_mode", '"read-only"']]), undefined);
  });
  cell("any other way to write the backend refuses the start", () => {
    for (const [key, ...texts] of [[WINDOWS_SANDBOX, '["elevated"]', "{ toString = 1 }", '"elevated', "\"elevated'", '""elevated""', '"""elevated"""', "", '"elevated"\nwindows.other = 1'],
      ["windows", "{other=true}", "{}", "{sandbox=elevated}", '{sandbox=["elevated"]}', '{sandbox="elevated",other=true}', '{ sandbox = "unelevated" }\nvalue = 1', "1979-05-27T07:32:00Z", '"elevated"']] as const)
      for (const text of texts) assert.throws(() => render({ [key]: text }), { message: WINDOWS_CHOICE_REFUSAL }, `${key} = ${text}`);
    assert.throws(() => render({ [WINDOWS_SANDBOX]: '"elevated"', windows: '{sandbox="unelevated"}' }), { message: WINDOWS_CHOICE_REFUSAL });
  });
  const fake = join(home, "app-server"), asked = join(home, "asked.jsonl");
  writeFileSync(fake, `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id } = JSON.parse(line);
    require('node:fs').appendFileSync(process.env.TRIAL_ASKED, line + '\\n');
    if (id === 1) console.log(JSON.stringify({ id, result: {} }));
    if (id === 2 && process.env.TRIAL_POLICY === 'unknown') console.log(JSON.stringify({ id, error: { code: -32601, message: 'Method not found' } }));
    if (id === 2 && process.env.TRIAL_POLICY === 'refuses') console.log(JSON.stringify({ id, result: { requirements: { allowedWindowsSandboxImplementations: ['elevated'] } } }));
  });`);
  const query = (mode: string, ms: number) => checkWindowsSandboxPolicy({ bin: process.execPath, cwd: home,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), TRIAL_POLICY: mode, TRIAL_ASKED: asked } }, "unelevated", ms);
  const started = performance.now(), unsupported = await query("unknown", 60_000), took = performance.now() - started;
  const requests = existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  check("the policy question reaches Codex in the experimental API", requests[0]?.method === "initialize" && requests[0].params?.capabilities?.experimentalApi === true
    && requests.some((request) => request.id === 2 && request.method === "configRequirements/read"), requests);
  check("an unknown policy method lets startup continue at once", !unsupported.answered && unsupported.refusal === undefined && took < 30_000, { unsupported, took });
  const refused = await query("refuses", 60_000);
  check("a policy that forbids the backend refuses it", refused.answered && refused.refusal === WINDOWS_POLICY_REFUSAL, refused);
  const from = performance.now();
  const timedOut = await query("silent", 300);
  check("a policy query timeout lets startup continue", !timedOut.answered && timedOut.refusal === undefined && performance.now() - from >= 250, timedOut);
} finally { rmSync(home, { recursive: true, force: true }); }
finish();
