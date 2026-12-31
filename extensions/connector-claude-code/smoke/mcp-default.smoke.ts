/** Native MCP discovery is the default; explicit selections and carried homes stay isolated.
 *  This calls the source adapter. The separate native-client fixture proves real MCP handshakes.
 *  Run: pnpm smoke:claude-mcp-default
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, discardLaunchMaterial, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { claudeConnector } from "../src/extension.js";

const root = mkdtempSync(join(tmpdir(), "cotal-mcp-default-"));
const profile = join(root, "profile");
const cwd = join(root, "project");
mkdirSync(profile); mkdirSync(cwd);
const osHome = join(root, "os-home"); mkdirSync(osHome);
const values = {
  HOME: osHome,
  USERPROFILE: osHome,
  CLAUDE_CONFIG_DIR: profile,
  COTAL_HOME: join(root, "cotal-home"),
  COTAL_ROLE: "parent-role",
  COTAL_MODEL: "parent-model",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  ENABLE_TOOL_SEARCH: "auto:5",
  MCP_TIMEOUT: "10000",
  MCP_CONNECTION_NONBLOCKING: "0",
  CLAUDE_CODE_OAUTH_TOKEN: "fixture-setup-token",
  USER_MCP_SECRET: "fixture-native-secret",
  SHARED_MCP_SECRET: "fixture-shared-secret",
  UNRELATED_PRIVATE_SECRET: "fixture-must-stay-out",
};
const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
const specs: LaunchSpec[] = [];
let passed = 0;
const check = (name: string, value: boolean) => { assert.ok(value, name); passed++; console.log(`  ✓ ${name}`); };
const build = (extra: Partial<LaunchOpts> = {}) => {
  const spec = claudeConnector.buildLaunch({ space: "mcp_smoke", name: "native", events: false, cwd, ...extra });
  specs.push(spec); return spec;
};
const config = (spec: LaunchSpec) => {
  const value = spec.args[spec.args.indexOf("--mcp-config") + 1];
  return JSON.parse(value.startsWith("{") ? value : readFileSync(value, "utf8")) as { mcpServers: Record<string, { command: string; args?: string[] }> };
};
try {
  Object.assign(process.env, values);
  const personal = { command: "node", args: ["fixture.mjs"], env: { TOKEN: "${USER_MCP_SECRET}" } };
  const profileFile = join(profile, ".claude.json");
  writeFileSync(profileFile, JSON.stringify({ mcpServers: { personal } }));
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { repository: { command: "node", env: { TOKEN: "${UNRELATED_PRIVATE_SECRET}" } } } }));
  // Claude Code binds the server:cotal wake channel only to a server its own configuration declares.
  assert.throws(() => build(), /cotal setup/);
  check("a managed launch with no declared cotal server is refused, not started as a seat that never wakes", true);
  const declaring = join(root, "declaring"); mkdirSync(declaring);
  writeFileSync(join(declaring, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["elsewhere.cjs"] } } }));
  check("a project .mcp.json declaring cotal satisfies the launch", Object.keys(config(build({ cwd: declaring })).mcpServers).join() === "cotal");
  const native = { mcpServers: { personal, cotal: { command: "node", args: ["registered-elsewhere.cjs"] } } };
  const original = JSON.stringify(native);
  writeFileSync(profileFile, original);
  const ordinary = build();
  check("default launch retains native MCP discovery", !ordinary.args.includes("--strict-mcp-config"));
  check("default launch retains the selected Claude config directory", ordinary.env?.CLAUDE_CONFIG_DIR === profile);
  for (const key of ["ENABLE_CLAUDEAI_MCP_SERVERS", "ENABLE_TOOL_SEARCH", "MCP_TIMEOUT", "MCP_CONNECTION_NONBLOCKING"] as const)
    check(`native MCP switch ${key} keeps its explicit value`, ordinary.env?.[key] === values[key]);
  check("current user MCP references receive only their declared environment names", ordinary.env?.USER_MCP_SECRET === values.USER_MCP_SECRET && ordinary.env?.UNRELATED_PRIVATE_SECRET === undefined);
  check("native user config is not copied into the explicit MCP configuration", Object.keys(config(ordinary).mcpServers).join() === "cotal");
  check("native configuration is never rewritten", readFileSync(profileFile, "utf8") === original);
  check("Cotal keeps its explicit mesh seat entry and plugin hook loader", config(ordinary).mcpServers.cotal.args?.some((arg) => arg.endsWith("seat.cjs")) === true && ordinary.args.includes("--plugin-dir"));

  const none = build({ mcpServersExclusive: true, mcpServers: {} });
  check("an explicit empty selection isolates native MCP sources", none.args.includes("--strict-mcp-config") && Object.keys(config(none).mcpServers).join() === "cotal");
  check("only an exclusive selection turns Claude's own browser tools off", none.args.includes("--no-chrome") && !ordinary.args.includes("--no-chrome"));
  const browser = build({ mcpServersExclusive: true, mcpServers: {}, launchOptions: { chrome: "" } }).args;
  check("browser tools asked for by name come after that and win", browser.lastIndexOf("--chrome") > browser.lastIndexOf("--no-chrome"));
  check("an exclusive selection does not forward native user MCP secrets", none.env?.USER_MCP_SECRET === undefined);
  const shared = { declared: { command: "node", env: { TOKEN: "${SHARED_MCP_SECRET}" } } };
  const selected = build({ mcpServersExclusive: true, mcpServers: shared });
  check("an explicit named selection stays exclusive", selected.args.includes("--strict-mcp-config") && Object.keys(config(selected).mcpServers).sort().join() === "cotal,declared");
  check("selected shared references still reach the child without unrelated secrets", selected.env?.SHARED_MCP_SECRET === values.SHARED_MCP_SECRET && selected.env?.USER_MCP_SECRET === undefined && selected.env?.UNRELATED_PRIVATE_SECRET === undefined);
  check("the private shared configuration keeps references rather than resolved secrets", !JSON.stringify(config(selected)).includes(values.SHARED_MCP_SECRET));
  check("declared overrides do not implicitly disable native discovery", !build({ mcpServers: shared }).args.includes("--strict-mcp-config"));
  const shadowed = build({ mcpServers: { cotal: { command: "wrong-server" } } });
  check("a declared server cannot replace Cotal's own bridge", config(shadowed).mcpServers.cotal.command === "node");

  check("a launch without shared seat variables omits the parent's role and model", ordinary.env?.COTAL_ROLE === undefined && ordinary.env?.COTAL_MODEL === undefined);
  check("an explicit role does not inherit the parent's model", build({ role: "worker" }).env?.COTAL_MODEL === undefined);
  const machine = build({ mcpServers: { machine: { command: "node", env: { ROOT: "${COTAL_HOME}" } } } });
  check("shared references retain allowed machine-wide COTAL names", machine.env?.COTAL_HOME === values.COTAL_HOME);
  for (const [field, server] of [
    ["command", { command: "${COTAL_ROLE}" }],
    ["args", { command: "node", args: ["${COTAL_MODEL}"] }],
    ["env", { command: "node", env: { INPUT: "${cotal_model:-default}" } }],
    ["url", { url: "https://example.invalid/${COTAL_ROLE}" }],
    ["headers", { url: "https://example.invalid", headers: { INPUT: "${COTAL_MODEL}" } }],
  ] satisfies Array<[string, NonNullable<LaunchOpts["mcpServers"]>[string]]>) {
    assert.throws(() => build({ mcpServers: { reserved: server } }), /MCP environment references cannot list "(?:COTAL_ROLE|COTAL_MODEL|cotal_model)"/);
    check(`shared ${field} references refuse per-seat COTAL names`, true);
  }
  assert.throws(() => build({ mcpServers: { unset: { command: "node", env: { INPUT: "${COTAL_UNSET_SEAT_INPUT:-default}" } } } }), /MCP environment references cannot list "COTAL_UNSET_SEAT_INPUT"/);
  check("reserved references are refused even when the parent has no value", true);
  writeFileSync(profileFile, JSON.stringify({ mcpServers: { cotal: { command: "node" }, reserved: { command: "node", env: { INPUT: "${COTAL_ROLE}" } } } }));
  assert.throws(() => build(), /MCP environment references cannot list "COTAL_ROLE"/);
  check("native user MCP references cannot add per-seat COTAL names", true);
  check("an exclusive selection ignores unselected native reserved references", build({ mcpServersExclusive: true }).env?.COTAL_ROLE === undefined);
  writeFileSync(profileFile, original);

  const other = join(root, "other-profile"); mkdirSync(other);
  writeFileSync(join(other, ".claude.json"), JSON.stringify({ mcpServers: { cotal: { command: "node" } } }));
  process.env.CLAUDE_CONFIG_DIR = other;
  check("changing the selected profile does not reuse the previous profile's secret references", build().env?.USER_MCP_SECRET === undefined);
  process.env.CLAUDE_CONFIG_DIR = profile;
  const carriedHome = join(root, "carried"); mkdirSync(carriedHome);
  // Node is only a --version command double here; this does not launch a Claude session.
  // The terminal's own way, which a Windows launch has to name.
  const inTerminal = { resolvedBinaries: { claude: process.execPath }, launchOptions: { "seat-mode": "interactive" } };
  const carried = build({ ...inTerminal, carried: { home: carriedHome, transcript: join(root, "unused.jsonl"), cwd } });
  check("carried private homes remain isolated from native MCP sources", carried.args.includes("--strict-mcp-config") && carried.env?.USER_MCP_SECRET === undefined);
  const carriedConfig = JSON.parse(readFileSync(join(carriedHome, ".claude.json"), "utf8")) as { mcpServers?: Record<string, { args?: string[] }> };
  check("carried private homes do not copy the operator's MCP configuration", carried.env?.CLAUDE_CONFIG_DIR === carriedHome && Object.keys(carriedConfig.mcpServers ?? {}).join() === "cotal");
  check("a carried home declares the launch's own mesh server so its wake channel binds", carriedConfig.mcpServers?.cotal.args?.some((arg) => arg.endsWith("seat.cjs")) === true);
  const signedIn = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"], kept = signedIn.map((key) => process.env[key]);
  for (const key of signedIn) delete process.env[key];
  assert.throws(() => build({ ...inTerminal, carried: { home: carriedHome, transcript: join(root, "unused.jsonl"), cwd } }), /set CLAUDE_CODE_OAUTH_TOKEN where that manager is started and list the name under spawn\.env/);
  signedIn.forEach((key, at) => { if (kept[at] !== undefined) process.env[key] = kept[at]; });
  check("a carried launch without a sign-in names the variable and the setting that lets a started manager have it", true);
  console.log(`CLAUDE MCP DEFAULT OK (${passed} passed)`);
} finally {
  for (const spec of specs) {
    discardLaunchArtifacts(spec.artifacts);
    if (spec.env?.COTAL_LAUNCH_MATERIAL) discardLaunchMaterial(spec.env.COTAL_LAUNCH_MATERIAL);
  }
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(root, { recursive: true, force: true });
}
